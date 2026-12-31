import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_DATA_URLS,
  generateChallenges,
  loadDetector,
  requestSample,
} from "../vendor/lmfpd-sdk/index.js";
import { getDataDir, stripProviderPrefix } from "./config.js";
import { resolveRequestHeaders } from "./headers.js";

export const SDK_VERSION = "0.4.0";
export const BANK_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MANIFEST_LIMIT = 1024 * 1024;
const MAX_PROXY_BODY_BYTES = 2 * 1024 * 1024;
const PROXY_BODY_TIMEOUT_MS = 15000;
const VALID_APIS = ["responses", "chat_completions", "messages"];

function raceWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(new Error("Aborted"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error("Aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export function checkProvenanceMismatch(requestedModel, respProvider, respModel) {
  const reqFull = String(requestedModel || "").trim().toLowerCase();
  if (!reqFull) return false;
  const sep = reqFull.indexOf("/");
  const expectedProv = sep > 0 ? reqFull.slice(0, sep) : "";
  const expectedBare = sep >= 0 ? reqFull.slice(sep + 1) : reqFull;

  const provLow = String(respProvider || "").trim().toLowerCase();
  if (expectedProv && provLow && provLow !== expectedProv) return true;

  const modelLow = String(respModel || "").trim().toLowerCase();
  if (modelLow) {
    const mSep = modelLow.indexOf("/");
    const respModelProv = mSep > 0 ? modelLow.slice(0, mSep) : "";
    const respModelBare = mSep >= 0 ? modelLow.slice(mSep + 1) : modelLow;
    if (expectedProv && respModelProv && respModelProv !== expectedProv) return true;
    if (respModelBare !== expectedBare) return true;
  }
  return false;
}

export function isNonRetryableSampleError(error) {
  return /\b(401|403|404|429)\b|usage_limit|insufficient_quota|quota.*exceeded|rate.?limit|invalid_api_key|token.*expired|token_revoked|invalidated oauth|account.*deactivat|billing_hard_limit|permission_denied|model_not_found|unknown model/i.test(
    String(error || ""),
  );
}

export function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Aborted"));
    if (ms <= 0) return resolve();
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function normalizeGatewayAddr(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) return s.replace(/\/+$/, "");
  return `http://${s.replace(/^(0\.0\.0\.0|\[::\]|::):/, "127.0.0.1:")}`.replace(/\/+$/, "");
}

export function discoverGatewayUrl(configuredUrl = "") {
  if (configuredUrl) return normalizeGatewayAddr(configuredUrl);
  if (process.env.MAGPIE_GUARD_GATEWAY) return normalizeGatewayAddr(process.env.MAGPIE_GUARD_GATEWAY);
  if (process.env.MAGPIE_ADDR) return normalizeGatewayAddr(process.env.MAGPIE_ADDR);

  try {
    const gwFile = path.join(os.homedir(), ".config", "magpie", "gateway.json");
    if (fs.existsSync(gwFile)) {
      const gw = JSON.parse(fs.readFileSync(gwFile, "utf8"));
      if (gw?.addr) return normalizeGatewayAddr(gw.addr);
    }
  } catch {
    // ignore
  }
  return "http://127.0.0.1:3425";
}

// ASCII account names go raw; non-ASCII names are percent-encoded for HTTP header safety.
export function encodeAccountHeader(account) {
  const s = String(account || "");
  return /^[\x20-\x7e]*$/.test(s) ? s : encodeURIComponent(s);
}

const utf8Fatal = new TextDecoder("utf-8", { fatal: true });

export function decodeHeaderValue(value) {
  if (!value || /^[\x00-\x7f]*$/.test(value)) return value || undefined;
  const bytes = new Uint8Array(value.length);
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code > 0xff) return value;
    bytes[i] = code;
  }
  try {
    return utf8Fatal.decode(bytes);
  } catch {
    return value;
  }
}

export function normalizeApiChoice(api) {
  const s = String(api || "auto").trim().toLowerCase();
  if (s === "anthropic") return "messages";
  return s === "auto" || VALID_APIS.includes(s) ? s : "auto";
}

export function chooseApi(configuredApi, modelInfo) {
  const normApi = normalizeApiChoice(configuredApi);
  if (normApi !== "auto") return normApi;
  const endpoints = (modelInfo?.nativeEndpoints || []).map((v) => String(v || "").toLowerCase());
  for (const api of VALID_APIS) {
    const suffix = api === "chat_completions" ? "chat/completions" : api;
    if (endpoints.some((ep) => ep === api || ep.includes(`/${suffix}`) || ep.includes(api))) {
      return api;
    }
  }
  return "chat_completions";
}

export function filterCatalogModels(rawItems) {
  const seen = new Set();
  const models = [];

  for (const m of Array.isArray(rawItems) ? rawItems : []) {
    const id = m?.id;
    if (typeof id !== "string" || id.startsWith("group/") || seen.has(id)) continue;
    const sep = id.indexOf("/");
    if (sep < 1 || sep === id.length - 1) continue;

    if (Array.isArray(m.magpie_cards)) continue;
    if (
      m.magpie_by === "routing group" &&
      ((id.startsWith("auto/") && m.owned_by !== "auto") || id.includes("/group/") || id.includes("/auto/"))
    ) {
      continue;
    }

    if (m.kind === "image" || /^(embedding|image|audio)(_|$)/.test(m.type || "")) continue;
    if (Array.isArray(m.modalities?.output) && m.modalities.output.length > 0 && !m.modalities.output.includes("text")) {
      continue;
    }
    const native = Array.isArray(m.native_endpoints) ? m.native_endpoints : [];
    if (native.length > 0 && native.every((ep) => typeof ep === "string" && /\/(images|embeddings|audio)\b/.test(ep))) {
      continue;
    }

    seen.add(id);
    models.push({
      id,
      name: String(m.display_name || m.name || id),
      provider: id.slice(0, sep),
      efforts: (Array.isArray(m.reasoning_levels)
        ? m.reasoning_levels
        : Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels.map((v) => (typeof v === "string" ? v : v?.effort))
          : []
      ).filter((v) => typeof v === "string"),
      nativeEndpoints: native.filter((v) => typeof v === "string"),
    });
  }
  return models;
}

// Cache format: [uint32LE bundleLen][bundle.json UTF-8][shared_detector.bin]
export async function readBankManifest(filePath) {
  const fh = await fsp.open(filePath, "r");
  try {
    const header = Buffer.alloc(4);
    if ((await fh.read(header, 0, 4, 0)).bytesRead !== 4) throw new Error("Missing reference cache header");
    const length = header.readUInt32LE(0);
    if (length <= 0 || length > MANIFEST_LIMIT) throw new Error("Invalid reference cache manifest length");
    const bytes = Buffer.alloc(length);
    if ((await fh.read(bytes, 0, length, 4)).bytesRead !== length) throw new Error("Truncated reference cache manifest");
    const manifest = JSON.parse(bytes.toString("utf8"));
    const stat = await fh.stat();
    const version = manifest?.files?.["shared_detector.bin"]?.sha256 || "";
    return {
      length,
      schema: manifest?.schema || "",
      detectorSchema: manifest?.detector_schema || "",
      builtAt: manifest?.built_at || null,
      modelCount: Array.isArray(manifest?.models) ? manifest.models.length : 0,
      version: typeof version === "string" ? version.toLowerCase() : "",
      checkedAtMs: stat.mtimeMs,
      sizeBytes: stat.size,
    };
  } finally {
    await fh.close();
  }
}

export async function verifyBankFileChecksum(filePath, expectedVersion = "") {
  const manifest = await readBankManifest(filePath);
  if (manifest.schema !== "lmfpd-data-v1" || manifest.detectorSchema !== "shared-detector-v2") {
    throw new Error(`Incompatible reference bank schema: ${manifest.schema}/${manifest.detectorSchema}`);
  }
  const targetHash = (expectedVersion || manifest.version || "").toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(targetHash)) throw new Error("Missing or invalid reference bank sha256");

  const hash = crypto.createHash("sha256");
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath, { start: 4 + manifest.length });
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", resolve);
    stream.on("error", reject);
  });
  if (hash.digest("hex") !== targetHash) throw new Error("Reference data checksum mismatch");
  return manifest;
}

export async function probeRemoteBankSource(source, fetchImpl = globalThis.fetch) {
  const base = String(source || "").replace(/\/+$/, "") + "/";
  const res = await fetchImpl(`${base}bundle.json`, {
    headers: { Accept: "application/json", "Cache-Control": "no-cache" },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    await res.body?.cancel?.().catch(() => {});
    throw new Error(`HTTP ${res.status}`);
  }
  const text = await res.text();
  if (text.length > MANIFEST_LIMIT) throw new Error("Remote bundle.json too large");
  const manifest = JSON.parse(text);
  if (manifest?.schema !== "lmfpd-data-v1" || manifest?.detector_schema !== "shared-detector-v2") {
    throw new Error(`Incompatible remote data format (${manifest?.schema}/${manifest?.detector_schema})`);
  }
  const version = String(manifest?.files?.["shared_detector.bin"]?.sha256 || "").toLowerCase();
  const builtAt = String(manifest?.built_at || "");
  if (!/^[a-f0-9]{64}$/.test(version) || !builtAt) throw new Error("Missing remote reference version or built_at");
  return {
    source: base,
    version,
    builtAt,
    modelCount: Array.isArray(manifest?.models) ? manifest.models.length : 0,
  };
}

class ScopedGatewayProxy {
  constructor({ getGatewayInfo, fetchImpl = globalThis.fetch }) {
    this.getGatewayInfo = getGatewayInfo;
    this.fetch = fetchImpl;
    this.server = null;
    this.port = 0;
    this.startPromise = null;
    this.routes = new Map();
  }

  async ensureStarted() {
    if (this.server && this.port) return this.port;
    if (this.startPromise) return this.startPromise;
    const task = (async () => {
      const server = http.createServer((req, res) => {
        this.handleRequest(req, res).catch((err) => {
          if (!res.headersSent) {
            res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: { message: err?.message || String(err) } }));
          } else {
            try {
              res.destroy(err instanceof Error ? err : undefined);
            } catch {
              // ignore
            }
          }
        });
      });

      server.keepAliveTimeout = 65000;
      server.headersTimeout = 70000;
      server.on("close", () => {
        if (this.server === server) {
          this.server = null;
          this.port = 0;
        }
      });
      server.on("error", (err) => {
        console.warn(`[fingerprint-guard] Scoped proxy error: ${err?.message || err}`);
      });

      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });

      const addr = server.address();
      this.server = server;
      this.port = typeof addr === "object" && addr ? addr.port : 0;
      return this.port;
    })();
    this.startPromise = task;
    try {
      return await task;
    } finally {
      if (this.startPromise === task) this.startPromise = null;
    }
  }

  registerRoute({ model, account, session, api, extraHeaders, signal }) {
    const token = `fg-${crypto.randomBytes(18).toString("hex")}`;
    const entry = {
      token,
      model,
      account: account || "",
      session,
      api,
      extraHeaders: extraHeaders && typeof extraHeaders === "object" ? { ...extraHeaders } : {},
      signal,
      provenance: { session, requestedModel: model, provider: undefined, model: undefined, account: undefined, mismatch: false },
    };
    this.routes.set(token, entry);
    return entry;
  }

  unregisterRoute(token) {
    this.routes.delete(token);
  }

  async handleRequest(req, res) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Method not allowed" } }));
      return;
    }

    const pathname = new URL(req.url || "/", `http://127.0.0.1:${this.port}`).pathname;
    if (!["/v1/responses", "/v1/chat/completions", "/v1/messages"].includes(pathname)) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: `Unsupported endpoint ${pathname}` } }));
      return;
    }

    const auth = String(req.headers.authorization || "");
    const token = (auth.startsWith("Bearer ") ? auth.slice(7) : String(req.headers["x-api-key"] || "")).trim();
    const entry = this.routes.get(token);
    if (!entry) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid scoped sample token" } }));
      return;
    }

    const chunks = [];
    let totalBytes = 0;
    let bodyTimedOut = false;
    const bodyTimer = setTimeout(() => {
      bodyTimedOut = true;
      req.destroy(new Error("Sample request body timeout"));
    }, PROXY_BODY_TIMEOUT_MS);
    if (typeof bodyTimer.unref === "function") bodyTimer.unref();
    try {
      for await (const chunk of req) {
        totalBytes += chunk.length;
        if (totalBytes > MAX_PROXY_BODY_BYTES) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Sample request body too large" } }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      }
    } catch (err) {
      if (bodyTimedOut && !res.headersSent) {
        res.writeHead(408, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Sample request body timeout" } }));
        return;
      }
      throw err;
    } finally {
      clearTimeout(bodyTimer);
    }

    const { url: gwUrl, apiKey: gwKey } = this.getGatewayInfo();
    const outHeaders = {
      ...(entry.extraHeaders || {}),
      "Content-Type": String(req.headers["content-type"] || "application/json"),
      Accept: String(req.headers.accept || "text/event-stream"),
      "X-Magpie-Session": entry.session,
    };
    if (gwKey) outHeaders.Authorization = `Bearer ${gwKey}`;
    if (entry.account) outHeaders["X-Magpie-Account"] = encodeAccountHeader(entry.account);
    for (const h of ["anthropic-version", "anthropic-beta"]) {
      if (req.headers[h]) outHeaders[h] = String(req.headers[h]);
    }

    const upstreamAbort = new AbortController();
    const onParentAbort = () => {
      upstreamAbort.abort();
      if (res.headersSent && !res.writableEnded) {
        try {
          res.destroy();
        } catch {
          // ignore
        }
      }
    };
    const onResClose = () => {
      if (!res.writableEnded) upstreamAbort.abort();
    };
    if (entry.signal?.aborted) upstreamAbort.abort();
    else entry.signal?.addEventListener("abort", onParentAbort, { once: true });
    res.on("close", onResClose);

    try {
      const upstreamRes = await this.fetch(`${gwUrl}${pathname}`, {
        method: "POST",
        headers: outHeaders,
        body: Buffer.concat(chunks),
        signal: upstreamAbort.signal,
        redirect: "error",
      });

      const respProvider = decodeHeaderValue(upstreamRes.headers.get("x-magpie-provider"));
      const respModel = decodeHeaderValue(upstreamRes.headers.get("x-magpie-model"));
      const respAccount = decodeHeaderValue(upstreamRes.headers.get("x-magpie-account"));
      if (respProvider) entry.provenance.provider = respProvider;
      if (respModel) entry.provenance.model = respModel;
      if (respAccount) entry.provenance.account = respAccount;
      if (checkProvenanceMismatch(entry.model, respProvider, respModel)) {
        entry.provenance.mismatch = true;
      }

      const ct = upstreamRes.headers.get("content-type");
      res.writeHead(upstreamRes.status, ct ? { "Content-Type": ct } : {});

      if (upstreamRes.body) {
        const reader = upstreamRes.body.getReader();
        const streamIdleMs = 45000;
        let idleTimer = null;
        let idleTimedOut = false;
        const armIdle = () => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            idleTimedOut = true;
            upstreamAbort.abort(new Error("上游流式响应空闲超时 (45s)"));
            if (!res.destroyed) {
              try {
                res.destroy(new Error("上游流式响应空闲超时 (45s)"));
              } catch {
                // ignore
              }
            }
          }, streamIdleMs);
          if (typeof idleTimer.unref === "function") idleTimer.unref();
        };
        let endedNormally = false;
        try {
          armIdle();
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              endedNormally = true;
              break;
            }
            armIdle();
            if (res.destroyed || res.writableEnded) break;
            if (!res.write(value)) {
              await new Promise((resolve) => {
                const doneDrain = () => {
                  res.off("drain", doneDrain);
                  res.off("close", doneDrain);
                  res.off("error", doneDrain);
                  resolve();
                };
                res.once("drain", doneDrain);
                res.once("close", doneDrain);
                res.once("error", doneDrain);
              });
            }
          }
        } catch (err) {
          // Expected when lmfpd-sdk closes the stream early after collecting enough numbers.
          if (!res.destroyed && !res.writableEnded && !upstreamAbort.signal.aborted) throw err;
        } finally {
          if (idleTimer) clearTimeout(idleTimer);
          if (!endedNormally) {
            await reader.cancel().catch(() => {});
          }
          reader.releaseLock();
        }
        if (idleTimedOut) return;
      }
      if (!res.destroyed && !res.writableEnded) res.end();
    } finally {
      entry.signal?.removeEventListener("abort", onParentAbort);
      res.off("close", onResClose);
    }
  }

  async close() {
    this.routes.clear();
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.port = 0;
    await new Promise((resolve) => {
      srv.close(() => resolve());
      srv.closeAllConnections?.();
    });
  }
}

export class LocalFingerprintDetector {
  constructor({
    getConfig,
    dataDir,
    fetchImpl = globalThis.fetch,
    loadDetectorImpl = loadDetector,
    requestSampleImpl = requestSample,
    generateChallengesImpl = generateChallenges,
    onBankUpdated = null,
  } = {}) {
    this.getConfig = getConfig;
    this.dataDir = getDataDir(dataDir);
    this.cachePath = path.join(this.dataDir, "reference.bin");
    this.fetch = fetchImpl;
    this.loadDetector = loadDetectorImpl;
    this.requestSample = requestSampleImpl;
    this.generateChallenges = generateChallengesImpl;
    this.onBankUpdated = onBankUpdated;
    this.handlesSampleRetries = true;

    this.detector = null;
    this.bankMeta = null;
    this.bankStatus = {
      ready: false,
      updating: false,
      builtAt: null,
      version: null,
      modelCount: 0,
      source: null,
      lastCheckedAt: null,
      updateAvailable: false,
      remoteBuiltAt: null,
      error: null,
      sdkVersion: SDK_VERSION,
    };
    this.bankUpdatePromise = null;
    this.ensureDetectorPromise = null;
    this.lastBankSourceKey = "";
    this.catalogCache = { at: 0, url: "", apiKey: "", models: [], accounts: [] };
    this.catalogPromise = null;

    this.proxy = new ScopedGatewayProxy({
      getGatewayInfo: () => this.getGatewayInfo(),
      fetchImpl: this.fetch,
    });
  }

  getGatewayInfo() {
    const cfg = this.getConfig?.();
    return {
      url: discoverGatewayUrl(cfg?.connection?.gatewayUrl),
      apiKey: (cfg?.connection?.gatewayApiKey || process.env.MAGPIE_GUARD_API_KEY || "").trim(),
    };
  }

  getBankSources() {
    const cfg = this.getConfig?.();
    const custom = (cfg?.connection?.bankSource || process.env.MAGPIE_GUARD_BANK_SOURCE || "").trim();
    if (custom) {
      return /^https?:\/\//i.test(custom)
        ? { localDir: "", urls: [custom.replace(/\/+$/, "") + "/"] }
        : { localDir: custom, urls: [] };
    }
    return { localDir: "", urls: [...DEFAULT_DATA_URLS] };
  }

  getBankSourceKey() {
    const { localDir, urls } = this.getBankSources();
    return localDir ? `local:${localDir}` : `remote:${urls.join(",")}`;
  }

  invalidateCaches({ clearDetector = true } = {}) {
    this.catalogCache = { at: 0, url: "", apiKey: "", models: [], accounts: [] };
    if (clearDetector) {
      this.detector = null;
      this.bankMeta = null;
      this.lastBankSourceKey = "";
      this.bankStatus = { ...this.bankStatus, ready: false, updateAvailable: false, error: null };
    }
  }

  gatewayHeaders(extra = {}) {
    const { apiKey } = this.getGatewayInfo();
    return {
      "Content-Type": "application/json",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      ...extra,
    };
  }

  async maybeSeedFromLegacyCache() {
    if (fs.existsSync(this.cachePath)) return false;
    const legacyPath = path.join(os.homedir(), ".config", "magpie", "fingerprint", "reference.bin");
    if (legacyPath === this.cachePath || !fs.existsSync(legacyPath)) return false;
    const tmp = `${this.cachePath}.seed-${process.pid}.tmp`;
    try {
      const m = await readBankManifest(legacyPath);
      if (m.schema !== "lmfpd-data-v1" || m.detectorSchema !== "shared-detector-v2" || !m.version) return false;
      await fsp.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
      await fsp.copyFile(legacyPath, tmp);
      await fsp.rename(tmp, this.cachePath);
      return true;
    } catch {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      return false;
    }
  }

  async cleanupStaleTempFiles(maxAgeMs = 10 * 60 * 1000) {
    try {
      const entries = await fsp.readdir(this.dataDir);
      const cutoff = Date.now() - maxAgeMs;
      for (const name of entries) {
        if (!name.endsWith(".tmp") && !/^reference\.staging-[a-f0-9]+\.bin$/i.test(name)) continue;
        const full = path.join(this.dataDir, name);
        const st = await fsp.stat(full).catch(() => null);
        if (st?.isFile() && st.mtimeMs < cutoff) {
          await fsp.rm(full, { force: true }).catch(() => {});
        }
      }
    } catch {
      // ignore
    }
  }

  async refreshLocalBankMeta() {
    const { localDir } = this.getBankSources();
    if (localDir) {
      this.bankStatus = { ...this.bankStatus, ready: Boolean(this.detector), source: localDir, sdkVersion: SDK_VERSION };
      return this.bankMeta;
    }
    await this.maybeSeedFromLegacyCache();
    if (!fs.existsSync(this.cachePath)) {
      this.bankMeta = null;
      this.bankStatus = { ...this.bankStatus, ready: false, builtAt: null, version: null, modelCount: 0, sdkVersion: SDK_VERSION };
      return null;
    }
    try {
      const m = await readBankManifest(this.cachePath);
      this.bankMeta = m;
      this.bankStatus = {
        ...this.bankStatus,
        ready: true,
        builtAt: m.builtAt,
        version: m.version,
        modelCount: m.modelCount,
        lastCheckedAt: this.bankStatus.lastCheckedAt || new Date(m.checkedAtMs).toISOString(),
        error: null,
        sdkVersion: SDK_VERSION,
      };
      return m;
    } catch (err) {
      this.bankMeta = null;
      this.bankStatus = { ...this.bankStatus, ready: false, error: err?.message || String(err), sdkVersion: SDK_VERSION };
      return null;
    }
  }

  async probeSources(urls) {
    const errors = [];
    for (const src of urls) {
      try {
        return await probeRemoteBankSource(src, this.fetch);
      } catch (err) {
        errors.push(`${src} (${err?.message || err})`);
      }
    }
    throw new Error(`无法连接云端指纹库：${errors.join("；")}`);
  }

  async checkBankUpdate({ apply = true, forceDownload = false } = {}) {
    if (this.bankUpdatePromise) return this.bankUpdatePromise;

    const task = (async () => {
      const { localDir, urls } = this.getBankSources();
      if (localDir) {
        const det = await this.loadDetector({ source: localDir });
        this.detector = det;
        this.lastBankSourceKey = this.getBankSourceKey();
        this.bankStatus = {
          ...this.bankStatus,
          ready: true,
          updating: false,
          builtAt: det.builtAt || null,
          source: localDir,
          lastCheckedAt: new Date().toISOString(),
          updateAvailable: false,
          error: null,
        };
        return { ok: true, updated: false, upToDate: true, builtAt: det.builtAt, source: localDir };
      }

      this.bankStatus = { ...this.bankStatus, updating: true, error: null };
      try {
        const local = await this.refreshLocalBankMeta();
        const remote = await this.probeSources(urls);
        const nowIso = new Date().toISOString();

        if (local?.version && local.version === remote.version && !forceDownload) {
          const now = new Date();
          await fsp.utimes(this.cachePath, now, now).catch(() => {});
          if (this.bankMeta) this.bankMeta.checkedAtMs = now.getTime();
          this.bankStatus = {
            ...this.bankStatus,
            ready: true,
            updating: false,
            builtAt: local.builtAt,
            version: local.version,
            modelCount: local.modelCount,
            source: remote.source,
            lastCheckedAt: nowIso,
            updateAvailable: false,
            remoteBuiltAt: remote.builtAt,
            error: null,
          };
          this.onBankUpdated?.(this.bankStatus);
          return { ok: true, updated: false, upToDate: true, builtAt: local.builtAt, modelCount: local.modelCount, source: remote.source };
        }

        if (!apply) {
          this.bankStatus = {
            ...this.bankStatus,
            updating: false,
            lastCheckedAt: nowIso,
            updateAvailable: true,
            remoteBuiltAt: remote.builtAt,
            source: remote.source,
            error: null,
          };
          return {
            ok: true,
            updated: false,
            upToDate: false,
            updateAvailable: true,
            builtAt: local?.builtAt || null,
            remoteBuiltAt: remote.builtAt,
            modelCount: remote.modelCount,
            source: remote.source,
          };
        }

        await fsp.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
        const stagingPath = path.join(this.dataDir, `reference.staging-${crypto.randomBytes(6).toString("hex")}.bin`);
        try {
          const det = await this.loadDetector({
            source: [remote.source, ...urls.filter((u) => u !== remote.source)],
            cache: stagingPath,
            ttl: 365 * 86400,
          });
          const verified = await verifyBankFileChecksum(stagingPath, remote.version);
          await fsp.rename(stagingPath, this.cachePath);

          this.detector = det;
          this.bankMeta = verified;
          this.lastBankSourceKey = this.getBankSourceKey();
          this.bankStatus = {
            ...this.bankStatus,
            ready: true,
            updating: false,
            builtAt: verified.builtAt || det.builtAt,
            version: verified.version,
            modelCount: verified.modelCount,
            source: remote.source,
            lastCheckedAt: nowIso,
            updateAvailable: false,
            remoteBuiltAt: verified.builtAt || remote.builtAt,
            error: null,
            sdkVersion: SDK_VERSION,
          };
          this.onBankUpdated?.(this.bankStatus);
          return {
            ok: true,
            updated: true,
            upToDate: true,
            previousBuiltAt: local?.builtAt || null,
            builtAt: this.bankStatus.builtAt,
            modelCount: verified.modelCount,
            source: remote.source,
          };
        } catch (err) {
          await fsp.rm(stagingPath, { force: true }).catch(() => {});
          throw err;
        }
      } catch (err) {
        this.bankStatus = { ...this.bankStatus, updating: false, error: err?.message || String(err) };
        throw err;
      } finally {
        this.bankUpdatePromise = null;
      }
    })();

    this.bankUpdatePromise = task;
    return task;
  }

  async ensureDetector() {
    const autoCheck = this.getConfig?.()?.bank?.autoCheck !== false;
    const { localDir, urls } = this.getBankSources();
    const sourceKey = this.getBankSourceKey();

    if (this.lastBankSourceKey && this.lastBankSourceKey !== sourceKey) {
      this.invalidateCaches({ clearDetector: true });
    }

    if (this.detector && (localDir || this.bankMeta)) {
      if (!localDir && autoCheck && Date.now() - (this.bankMeta.checkedAtMs || 0) >= BANK_CHECK_INTERVAL_MS) {
        this.checkBankUpdate({ apply: true }).catch(() => {});
      }
      return this.detector;
    }

    if (this.ensureDetectorPromise) return this.ensureDetectorPromise;

    const loadTask = (async () => {
      if (localDir) {
        this.detector = await this.loadDetector({ source: localDir });
        this.lastBankSourceKey = sourceKey;
        this.bankStatus = { ...this.bankStatus, ready: true, builtAt: this.detector.builtAt || null, source: localDir, error: null };
        return this.detector;
      }

      const meta = await this.refreshLocalBankMeta();
      if (meta && fs.existsSync(this.cachePath)) {
        try {
          this.detector = await this.loadDetector({ source: urls, cache: this.cachePath, ttl: 365 * 86400 });
          this.lastBankSourceKey = sourceKey;
          this.bankStatus = {
            ...this.bankStatus,
            ready: true,
            builtAt: meta.builtAt || this.detector.builtAt,
            version: meta.version,
            modelCount: meta.modelCount,
            error: null,
          };
          if (autoCheck && Date.now() - (meta.checkedAtMs || 0) >= BANK_CHECK_INTERVAL_MS) {
            this.checkBankUpdate({ apply: true }).catch(() => {});
          }
          return this.detector;
        } catch {
          // cache corrupted -> fall through to re-download
        }
      }

      await this.checkBankUpdate({ apply: true, forceDownload: true });
      this.lastBankSourceKey = sourceKey;
      if (!this.detector) throw new Error("指纹参考库初始化失败，请检查网络连接后点击检查并更新");
      return this.detector;
    })();

    this.ensureDetectorPromise = loadTask;
    try {
      return await loadTask;
    } finally {
      if (this.ensureDetectorPromise === loadTask) this.ensureDetectorPromise = null;
    }
  }

  ensureBankFreshInBackground() {
    const autoCheck = this.getConfig?.()?.bank?.autoCheck !== false;
    this.cleanupStaleTempFiles()
      .then(() => this.refreshLocalBankMeta())
      .then((meta) => {
        if (!meta) return this.checkBankUpdate({ apply: true, forceDownload: true });
        if (autoCheck && Date.now() - (meta.checkedAtMs || 0) >= BANK_CHECK_INTERVAL_MS) {
          return this.checkBankUpdate({ apply: true });
        }
        return null;
      })
      .catch(() => {});
  }

  getBankStatus() {
    return { ...this.bankStatus };
  }

  async checkHealth() {
    const { url } = this.getGatewayInfo();
    await this.refreshLocalBankMeta().catch(() => {});

    let gatewayReachable = false;
    let gatewayError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 200));
      try {
        const res = await this.fetch(`${url}/v1/models`, {
          method: "GET",
          headers: this.gatewayHeaders({ "X-Magpie-Drawers": "1", "User-Agent": "magpie" }),
          signal: AbortSignal.timeout(4000),
          redirect: "error",
        });
        gatewayReachable = res.ok;
        gatewayError = res.ok ? null : `HTTP ${res.status}`;
        await res.body?.cancel?.().catch(() => {});
        if (gatewayReachable) break;
      } catch (err) {
        gatewayError = err?.message || String(err);
      }
    }

    return {
      ok: gatewayReachable,
      mode: "builtin",
      url,
      version: SDK_VERSION,
      sdkVersion: SDK_VERSION,
      gatewayReachable,
      bankBuiltAt: this.bankStatus.builtAt,
      bank: this.getBankStatus(),
      error: gatewayReachable ? null : `无法连接 Magpie 本地网关 (${url})：${gatewayError || "连接失败"}`,
    };
  }

  async getModelsAndAccounts({ force = false, allowStaleFallback = true } = {}) {
    const { url, apiKey } = this.getGatewayInfo();
    if (
      !force &&
      this.catalogCache.models.length > 0 &&
      this.catalogCache.url === url &&
      this.catalogCache.apiKey === apiKey &&
      Date.now() - this.catalogCache.at < 30000
    ) {
      return { models: this.catalogCache.models, accounts: this.catalogCache.accounts };
    }
    if (!force && this.catalogPromise && this.catalogPromise.url === url && this.catalogPromise.apiKey === apiKey) {
      return this.catalogPromise.task;
    }

    const task = (async () => {
      let res;
      let fetchErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) await new Promise((r) => setTimeout(r, 250));
        try {
          res = await this.fetch(`${url}/v1/models`, {
            method: "GET",
            headers: this.gatewayHeaders({ "X-Magpie-Drawers": "1", "User-Agent": "magpie" }),
            signal: AbortSignal.timeout(6000),
            redirect: "error",
          });
          if (res.ok) {
            fetchErr = null;
            break;
          }
          fetchErr = new Error(`Magpie 网关模型目录返回 HTTP ${res.status}`);
          await res.body?.cancel?.().catch(() => {});
        } catch (err) {
          fetchErr = err;
        }
      }
      if (fetchErr || !res?.ok) {
        if (allowStaleFallback && this.catalogCache.models.length > 0 && this.catalogCache.url === url) {
          return { models: this.catalogCache.models, accounts: this.catalogCache.accounts };
        }
        throw fetchErr || new Error("无法获取 Magpie 网关模型目录");
      }
      const models = filterCatalogModels((await res.json())?.data);

      const accounts = [];
      try {
        const qRes = await this.fetch(`${url}/v1/magpie/quotas?kept=1`, {
          method: "GET",
          headers: this.gatewayHeaders(),
          signal: AbortSignal.timeout(2500),
          redirect: "error",
        });
        if (qRes.ok) {
          for (const item of (await qRes.json())?.data || []) {
            if (
              typeof item?.provider === "string" &&
              typeof item?.user === "string" &&
              item.user &&
              (!item.kind || item.kind === "subscription") &&
              !accounts.some((a) => a.provider === item.provider && a.id === item.user)
            ) {
              accounts.push({ id: item.user, name: String(item.alias || item.user), provider: item.provider });
            }
          }
        } else {
          await qRes.body?.cancel?.().catch(() => {});
        }
      } catch {
        // optional
      }

      this.catalogCache = { at: Date.now(), url, apiKey, models, accounts };
      return { models, accounts };
    })();

    const slot = { url, apiKey, task };
    this.catalogPromise = slot;
    try {
      return await task;
    } finally {
      if (this.catalogPromise === slot) this.catalogPromise = null;
    }
  }

  async getHealthAndCatalog() {
    const { url } = this.getGatewayInfo();
    await this.refreshLocalBankMeta().catch(() => {});
    try {
      const catalog = await this.getModelsAndAccounts({ force: true, allowStaleFallback: false });
      return {
        health: {
          ok: true,
          mode: "builtin",
          url,
          version: SDK_VERSION,
          sdkVersion: SDK_VERSION,
          gatewayReachable: true,
          bankBuiltAt: this.bankStatus.builtAt,
          bank: this.getBankStatus(),
          error: null,
        },
        catalog,
      };
    } catch (err) {
      const stale = this.catalogCache.url === url ? this.catalogCache : { models: [], accounts: [] };
      return {
        health: {
          ok: false,
          mode: "builtin",
          url,
          version: SDK_VERSION,
          sdkVersion: SDK_VERSION,
          gatewayReachable: false,
          bankBuiltAt: this.bankStatus.builtAt,
          bank: this.getBankStatus(),
          error: `无法连接 Magpie 本地网关 (${url})：${err?.message || String(err)}`,
        },
        catalog: { models: stale.models || [], accounts: stale.accounts || [] },
      };
    }
  }

  async lookupRouteProvenance(provenance) {
    const { url } = this.getGatewayInfo();
    try {
      const res = await this.fetch(`${url}/v1/magpie/route?session=${encodeURIComponent(provenance.session)}`, {
        method: "GET",
        headers: this.gatewayHeaders(),
        signal: AbortSignal.timeout(2500),
        redirect: "error",
      });
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        return;
      }
      const routeData = await res.json();
      provenance.route = routeData;
      const route = routeData?.route ?? routeData;
      if (typeof route?.provider === "string" && route.provider) {
        provenance.provider ??= route.provider;
      }
      if (typeof route?.model === "string" && route.model) {
        provenance.model ??= route.model;
      }
      if (typeof route?.account === "string" && route.account) {
        provenance.account ??= route.account;
      }
      if (checkProvenanceMismatch(provenance.requestedModel, route?.provider || provenance.provider, route?.model || provenance.model)) {
        provenance.mismatch = true;
      }
    } catch {
      // best-effort
    }
  }

  generateSharedChallenges(count = 3) {
    return this.generateChallenges(count);
  }

  async runSingleDetection(
    {
      model,
      account,
      api = "auto",
      effort = "",
      serviceTier = "default",
      strict = false,
      sampleParallel = 1,
      deadlineSeconds = 300,
      retryOnError = 1,
      headerPreset = "none",
      customHeaders = "",
      challenges: presetChallenges = null,
    },
    { signal, sampleRetryDelayMs = 5000, onProgress } = {},
  ) {
    const resolvedHeaders = resolveRequestHeaders({ headerPreset, customHeaders });
    if (resolvedHeaders.error) throw new Error(resolvedHeaders.error);

    const detector = await this.ensureDetector();
    const proxyPort = await this.proxy.ensureStarted();

    let modelInfo = this.catalogCache.models.find((m) => m.id === model) || null;
    if (!modelInfo && normalizeApiChoice(api) === "auto") {
      try {
        modelInfo = (await this.getModelsAndAccounts({ force: true })).models.find((m) => m.id === model) || null;
      } catch {
        // fallback to default protocol
      }
    }

    const resolvedApi = chooseApi(api, modelInfo);
    const lockedChallenges = Array.isArray(presetChallenges) && presetChallenges.length > 0;
    const challenges = lockedChallenges ? presetChallenges.map((c) => ({ ...c })) : this.generateChallenges(3);
    const usedLengths = challenges.map((c) => c.expected_count).filter(Number.isFinite);
    const jobId = `fg-${crypto.randomUUID()}`;
    const createdAt = new Date().toISOString();
    const deadlineMs = Date.now() + Math.max(30, Number(deadlineSeconds) || 300) * 1000;
    const perSampleMaxRetries = Math.max(0, Math.min(3, Number(retryOnError ?? 1)));
    const concurrency = Math.max(1, Math.min(3, Number(sampleParallel) || 1));

    const samples = challenges.map((ch) => ({
      state: "queued",
      challenge_id: ch.id || null,
      prompt: ch.prompt || "",
      text: "",
      raw_text: "",
      count: 0,
      expected_count: ch.expected_count,
      first_byte_ms: null,
      response_model: null,
      response_id: null,
      error: null,
    }));
    const provenanceList = challenges.map(() => ({ session: "", requestedModel: model, mismatch: false }));

    const deadlineController = new AbortController();
    const fatalController = new AbortController();
    const deadlineTimer = setTimeout(() => deadlineController.abort(new Error("检测超时")), Math.max(1000, deadlineMs - Date.now()));
    if (typeof deadlineTimer.unref === "function") deadlineTimer.unref();

    const signals = [deadlineController.signal, fatalController.signal];
    if (signal) signals.push(signal);
    const combinedSignal = AbortSignal.any(signals);
    let completedSamples = 0;
    let fatalError = null;
    let routeDrifted = false;
    const triggerFatal = (msg) => {
      if (!fatalError) fatalError = msg;
      if (!fatalController.signal.aborted) fatalController.abort(new Error(msg));
    };

    const emitProgress = (sampleIndex, attempt, state) => {
      onProgress?.({
        sampleIndex,
        totalSamples: challenges.length,
        completedSamples,
        attempt,
        maxAttempts: perSampleMaxRetries + 1,
        state,
      });
    };

    const runOneSample = async (idx) => {
      let ch = challenges[idx];
      let lastSample = null;
      let lastProv = provenanceList[idx];

      for (let attempt = 0; attempt <= perSampleMaxRetries; attempt++) {
        if (routeDrifted) {
          samples[idx] = { ...samples[idx], state: "cancelled", error: "路由漂移，已跳过后续样本" };
          return;
        }
        if (fatalError) {
          samples[idx] = { ...samples[idx], state: "failed", error: fatalError };
          return;
        }
        if (combinedSignal.aborted || Date.now() >= deadlineMs) {
          const isUserCancel = Boolean(signal?.aborted);
          samples[idx] = {
            ...samples[idx],
            state: isUserCancel ? "cancelled" : "failed",
            error: isUserCancel ? "已取消" : "检测超过设定时限",
          };
          return;
        }
        if (attempt > 0) {
          // Regenerate a fresh challenge on retry unless shared challenges are locked for apples-to-apples comparison.
          if (!lockedChallenges) {
            try {
              const fresh = this.generateChallenges(1, usedLengths)?.[0];
              if (fresh?.prompt) {
                ch = fresh;
                challenges[idx] = fresh;
                if (Number.isFinite(fresh.expected_count)) usedLengths.push(fresh.expected_count);
              }
            } catch {
              // keep existing challenge if custom generator doesn't accept usedLengths
            }
          }
          emitProgress(idx + 1, attempt + 1, "retrying");
          try {
            await sleepAbortable(sampleRetryDelayMs, combinedSignal);
          } catch {
            const isUserCancel = Boolean(signal?.aborted);
            samples[idx] = {
              ...samples[idx],
              state: isUserCancel ? "cancelled" : "failed",
              error: isUserCancel ? "已取消" : "检测超过设定时限",
            };
            return;
          }
          if (fatalError) {
            samples[idx] = { ...samples[idx], state: "failed", error: fatalError };
            return;
          }
        }

        emitProgress(idx + 1, attempt + 1, "sampling");
        const session = `fp-guard-${crypto.randomUUID()}`;
        const routeEntry = this.proxy.registerRoute({
          model,
          account,
          session,
          api: resolvedApi,
          extraHeaders: resolvedHeaders.headers,
          signal: combinedSignal,
        });
        const remainSec = Math.max(10, Math.min(120, Math.floor((deadlineMs - Date.now()) / 1000)));
        try {
          const sample = await raceWithSignal(
            this.requestSample(
              {
                baseUrl: `http://127.0.0.1:${proxyPort}/v1`,
                apiKey: routeEntry.token,
                model,
                api: resolvedApi,
                effort: effort || "",
                serviceTier: serviceTier || "default",
                stream: true,
                strict: Boolean(strict),
                count: 3,
                parallel: 1,
                timeout: remainSec,
              },
              ch,
            ),
            combinedSignal,
          );
          if (!combinedSignal.aborted && (sample.state === "complete" || sample.state === "truncated")) {
            await this.lookupRouteProvenance(routeEntry.provenance);
          }
          lastSample = {
            ...sample,
            challenge_id: ch.id || null,
            prompt: ch.prompt || "",
          };
          lastProv = { ...routeEntry.provenance };
          if (lastProv.mismatch) {
            routeDrifted = true;
            break;
          }
          if (sample.state === "complete" || (!strict && sample.state === "truncated")) break;
          if (sample.error && isNonRetryableSampleError(sample.error)) {
            triggerFatal(sample.error);
            break;
          }
        } catch (err) {
          const isUserCancel = Boolean(signal?.aborted);
          const isTimeout = !isUserCancel && (deadlineController.signal.aborted || Date.now() >= deadlineMs);
          const errMsg = isUserCancel ? "已取消" : fatalError || (isTimeout ? "检测超过设定时限" : err?.message || String(err));
          lastSample = {
            state: isUserCancel ? "cancelled" : "failed",
            challenge_id: ch.id || null,
            prompt: ch.prompt || "",
            text: "",
            raw_text: "",
            count: 0,
            expected_count: ch.expected_count,
            first_byte_ms: null,
            response_model: null,
            response_id: null,
            error: errMsg,
          };
          lastProv = { ...routeEntry.provenance };
          if (!isUserCancel && !isTimeout && isNonRetryableSampleError(errMsg)) {
            triggerFatal(errMsg);
            break;
          }
        } finally {
          this.proxy.unregisterRoute(routeEntry.token);
        }
      }

      samples[idx] = {
        ...(lastSample || samples[idx]),
        challenge_id: ch.id || null,
        prompt: ch.prompt || "",
      };
      provenanceList[idx] = lastProv;
      completedSamples++;
      emitProgress(idx + 1, perSampleMaxRetries + 1, samples[idx].state || "done");
    };

    try {
      let cursor = 0;
      const worker = async () => {
        while (true) {
          const idx = cursor++;
          if (idx >= challenges.length) return;
          await runOneSample(idx);
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, challenges.length) }, worker));
    } finally {
      clearTimeout(deadlineTimer);
    }

    const cancelled = Boolean(signal?.aborted);
    const timedOut = !cancelled && deadlineController.signal.aborted;
    const mismatch = provenanceList.some((p) => p?.mismatch);
    const scoreable = samples.filter((s) => s.state === "complete" || (!strict && s.state === "truncated"));
    const strictInvalid = Boolean(strict) && (samples.length !== 3 || samples.some((s) => s.state !== "complete"));

    const driftedProv = provenanceList.find((p) => p?.mismatch) || null;
    const driftedRoute = driftedProv
      ? driftedProv.provider && driftedProv.model && !String(driftedProv.model).includes("/")
        ? `${driftedProv.provider}/${driftedProv.model}`
        : driftedProv.model || driftedProv.provider || "unknown"
      : "";

    let analysis = null;
    let targetError = null;
    if (!cancelled && !timedOut && !mismatch && !strictInvalid && scoreable.length > 0) {
      analysis = detector.analyze(
        scoreable.map((s) => ({ text: s.text, expected_count: s.expected_count })),
        { strict: Boolean(strict) },
      );
    } else if (cancelled) targetError = "检测已取消";
    else if (timedOut) targetError = "检测超过设定时限";
    else if (mismatch) targetError = `路由漂移：请求 ${model} 实际路由至 ${driftedRoute}，未纳入评分`;
    else if (strictInvalid) targetError = "严格模式要求 3 条样本全部完整无截断";

    const targetState = cancelled
      ? "cancelled"
      : timedOut || mismatch || samples.some((s) => s.state === "failed") || strictInvalid
        ? "failed"
        : "completed";

    return {
      id: jobId,
      createdAt,
      finishedAt: new Date().toISOString(),
      state: targetState,
      headerPreset: resolvedHeaders.presetId,
      requestHeaders: resolvedHeaders.headers,
      bank: { builtAt: this.bankStatus.builtAt || detector.builtAt || null, sdk: SDK_VERSION },
      results: [{
        id: `target-1-${jobId}`,
        target: account ? { model, account } : { model },
        api: resolvedApi,
        headerPreset: resolvedHeaders.presetId,
        requestHeaders: resolvedHeaders.headers,
        state: targetState,
        challenges,
        samples,
        provenance: provenanceList,
        analysis,
        error: targetError,
      }],
    };
  }

  async close() {
    await this.proxy.close();
  }
}
