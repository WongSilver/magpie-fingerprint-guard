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
import { getDataDir } from "./config.js";

export const SDK_VERSION = "0.4.0";
export const BANK_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MANIFEST_LIMIT = 1024 * 1024;
const MAX_PROXY_BODY_BYTES = 2 * 1024 * 1024;
const VALID_APIS = ["responses", "chat_completions", "messages"];

function sleepAbortable(ms, signal) {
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
  if (/^https?:\/\//i.test(s)) {
    return s.replace(/\/+$/, "");
  }
  const normalizedHost = s.replace(/^(0\.0\.0\.0|\[::\]|::):/, "127.0.0.1:");
  return `http://${normalizedHost}`.replace(/\/+$/, "");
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

/**
 * X-Magpie-Account header value: ASCII goes as-is; non-ASCII (e.g. CJK) goes percent-encoded.
 */
export function encodeAccountHeader(account) {
  const s = String(account || "");
  return /^[\x20-\x7e]*$/.test(s) ? s : encodeURIComponent(s);
}

const utf8Fatal = new TextDecoder("utf-8", { fatal: true });

export function decodeHeaderValue(value) {
  if (!value) return undefined;
  if (/^[\x00-\x7f]*$/.test(value)) return value;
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
  if (s === "auto" || VALID_APIS.includes(s)) return s;
  return "auto";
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
  const raw = Array.isArray(rawItems) ? rawItems : [];
  const seen = new Set();
  const models = [];

  for (const m of raw) {
    const id = m?.id;
    if (typeof id !== "string" || id.startsWith("group/") || seen.has(id)) continue;
    const sep = id.indexOf("/");
    if (sep < 1 || sep === id.length - 1) continue;

    // Exclude Magpie routing groups (local and remote-forwarded)
    if (Array.isArray(m.magpie_cards)) continue;
    if (
      m.magpie_by === "routing group" &&
      ((id.startsWith("auto/") && m.owned_by !== "auto") || id.includes("/group/") || id.includes("/auto/"))
    ) {
      continue;
    }

    // Exclude image / embedding / audio models
    if (m.kind === "image") continue;
    if (/^(embedding|image|audio)(_|$)/.test(m.type || "")) continue;
    if (Array.isArray(m.modalities?.output) && m.modalities.output.length > 0 && !m.modalities.output.includes("text")) {
      continue;
    }
    const native = Array.isArray(m.native_endpoints) ? m.native_endpoints : [];
    if (
      native.length > 0 &&
      native.every((ep) => typeof ep === "string" && /\/(images|embeddings|audio)\b/.test(ep))
    ) {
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

/**
 * Fast header-only read of cached reference.bin (4-byte uint32LE length + bundle.json).
 */
export async function readBankManifest(filePath) {
  const fh = await fsp.open(filePath, "r");
  try {
    const header = Buffer.alloc(4);
    const hRead = await fh.read(header, 0, 4, 0);
    if (hRead.bytesRead !== 4) throw new Error("Missing reference cache header");
    const length = header.readUInt32LE(0);
    if (length <= 0 || length > MANIFEST_LIMIT) throw new Error("Invalid reference cache manifest length");
    const bytes = Buffer.alloc(length);
    const bRead = await fh.read(bytes, 0, length, 4);
    if (bRead.bytesRead !== length) throw new Error("Truncated reference cache manifest");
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
  if (!/^[a-f0-9]{64}$/.test(targetHash)) {
    throw new Error("Missing or invalid reference bank sha256");
  }
  const hash = crypto.createHash("sha256");
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath, { start: 4 + manifest.length });
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", resolve);
    stream.on("error", reject);
  });
  const digest = hash.digest("hex");
  if (digest !== targetHash) {
    throw new Error("Reference data checksum mismatch");
  }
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
  if (!/^[a-f0-9]{64}$/.test(version) || !builtAt) {
    throw new Error("Missing remote reference version or built_at");
  }
  return {
    source: base,
    version,
    builtAt,
    modelCount: Array.isArray(manifest?.models) ? manifest.models.length : 0,
  };
}

/**
 * Ephemeral loopback proxy (127.0.0.1:0) that lets lmfpd-sdk requestSample()
 * target a specific Magpie account & session via X-Magpie-Account / X-Magpie-Session
 * while supporting immediate abort cancellation and provenance header inspection.
 */
class ScopedGatewayProxy {
  constructor({ getGatewayInfo, fetchImpl = globalThis.fetch }) {
    this.getGatewayInfo = getGatewayInfo;
    this.fetch = fetchImpl;
    this.server = null;
    this.port = 0;
    this.routes = new Map();
  }

  async ensureStarted() {
    if (this.server && this.port) return this.port;
    const server = http.createServer((req, res) => {
      this.handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: { message: err?.message || String(err) } }));
        } else {
          try {
            res.end();
          } catch {
            // ignore
          }
        }
      });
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
  }

  registerRoute({ model, account, session, api, signal }) {
    const token = `fg-${crypto.randomBytes(18).toString("hex")}`;
    const entry = {
      token,
      model,
      account: account || "",
      session,
      api,
      signal,
      provenance: {
        session,
        requestedModel: model,
        provider: undefined,
        model: undefined,
        mismatch: false,
      },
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

    const url = new URL(req.url || "/", `http://127.0.0.1:${this.port}`);
    const pathname = url.pathname;
    if (!["/v1/responses", "/v1/chat/completions", "/v1/messages"].includes(pathname)) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: `Unsupported endpoint ${pathname}` } }));
      return;
    }

    const auth = String(req.headers.authorization || "");
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    const token = bearer || String(req.headers["x-api-key"] || "").trim();
    const entry = this.routes.get(token);
    if (!entry) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid scoped sample token" } }));
      return;
    }

    const chunks = [];
    let totalBytes = 0;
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
    const bodyBuf = Buffer.concat(chunks);

    const { url: gwUrl, apiKey: gwKey } = this.getGatewayInfo();
    const outHeaders = {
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
    const onParentAbort = () => upstreamAbort.abort();
    const onResClose = () => {
      if (!res.writableEnded) upstreamAbort.abort();
    };
    if (entry.signal?.aborted) {
      upstreamAbort.abort();
    } else {
      entry.signal?.addEventListener("abort", onParentAbort, { once: true });
    }
    res.on("close", onResClose);

    try {
      const upstreamRes = await this.fetch(`${gwUrl}${pathname}`, {
        method: "POST",
        headers: outHeaders,
        body: bodyBuf,
        signal: upstreamAbort.signal,
        redirect: "error",
      });

      const respProvider = decodeHeaderValue(upstreamRes.headers.get("x-magpie-provider"));
      const respModel = decodeHeaderValue(upstreamRes.headers.get("x-magpie-model"));
      if (respProvider) entry.provenance.provider = respProvider;
      if (respModel) {
        entry.provenance.model = respModel;
        const expectedProv = entry.model.includes("/") ? entry.model.split("/")[0] : "";
        const expectedBare = entry.model.includes("/") ? entry.model.slice(entry.model.indexOf("/") + 1) : entry.model;
        const fullFromHeaders = respProvider && !respModel.includes("/") ? `${respProvider}/${respModel}` : respModel;
        if (
          respModel !== entry.model &&
          respModel !== expectedBare &&
          fullFromHeaders !== entry.model &&
          !(expectedProv && respProvider && expectedProv === respProvider && respModel === expectedBare)
        ) {
          entry.provenance.mismatch = true;
        }
      }

      const passHeaders = {};
      const ct = upstreamRes.headers.get("content-type");
      if (ct) passHeaders["Content-Type"] = ct;
      res.writeHead(upstreamRes.status, passHeaders);

      if (upstreamRes.body) {
        const reader = upstreamRes.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!res.destroyed) res.write(value);
          }
        } finally {
          reader.releaseLock();
        }
      }
      if (!res.writableEnded) res.end();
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
    await new Promise((resolve) => srv.close(() => resolve()));
  }
}

/**
 * Built-in standalone fingerprint detector engine (zero external plugin dependency).
 * Directly embeds MIT lmfpd-sdk@0.4.0, auto-updates cloud reference banks from
 * lm.ikale.io/data/ and China mirror cdn.jsdmirror.com/npm/lmfpd-data@latest/,
 * and routes per-account probes directly through Magpie's local gateway.
 */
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
    this.lastBankSourceKey = "";
    this.catalogCache = { at: 0, url: "", apiKey: "", models: [], accounts: [] };

    this.proxy = new ScopedGatewayProxy({
      getGatewayInfo: () => this.getGatewayInfo(),
      fetchImpl: this.fetch,
    });
  }

  getBankSourceKey() {
    const { localDir, urls } = this.getBankSources();
    return localDir ? `local:${localDir}` : `remote:${urls.join(",")}`;
  }

  /**
   * Clear in-memory catalog and/or detector caches when gateway or bankSource config changes.
   */
  invalidateCaches({ clearDetector = true } = {}) {
    this.catalogCache = { at: 0, url: "", apiKey: "", models: [], accounts: [] };
    if (clearDetector) {
      this.detector = null;
      this.bankMeta = null;
      this.lastBankSourceKey = "";
      this.bankStatus = {
        ...this.bankStatus,
        ready: false,
        updateAvailable: false,
        error: null,
      };
    }
  }

  getGatewayInfo() {
    const cfg = this.getConfig?.();
    const url = discoverGatewayUrl(cfg?.connection?.gatewayUrl);
    const apiKey = (cfg?.connection?.gatewayApiKey || process.env.MAGPIE_GUARD_API_KEY || "").trim();
    return { url, apiKey };
  }

  getBankSources() {
    const cfg = this.getConfig?.();
    const custom = (cfg?.connection?.bankSource || process.env.MAGPIE_GUARD_BANK_SOURCE || "").trim();
    if (custom) {
      if (!/^https?:\/\//i.test(custom)) {
        return { localDir: custom, urls: [] };
      }
      return { localDir: "", urls: [custom.replace(/\/+$/, "") + "/"] };
    }
    return { localDir: "", urls: [...DEFAULT_DATA_URLS] };
  }

  gatewayHeaders(extra = {}) {
    const { apiKey } = this.getGatewayInfo();
    return {
      "Content-Type": "application/json",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      ...extra,
    };
  }

  /**
   * Warm-seed local cache from ~/.config/magpie/fingerprint/reference.bin if present
   * and valid, so users migrating from page-fingerprint get instant zero-download startup.
   */
  async maybeSeedFromLegacyCache() {
    if (fs.existsSync(this.cachePath)) return false;
    const legacyPath = path.join(os.homedir(), ".config", "magpie", "fingerprint", "reference.bin");
    if (legacyPath === this.cachePath || !fs.existsSync(legacyPath)) return false;
    try {
      const manifest = await readBankManifest(legacyPath);
      if (manifest.schema !== "lmfpd-data-v1" || manifest.detectorSchema !== "shared-detector-v2" || !manifest.version) {
        return false;
      }
      await fsp.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
      const tmp = `${this.cachePath}.seed-${process.pid}.tmp`;
      await fsp.copyFile(legacyPath, tmp);
      await fsp.rename(tmp, this.cachePath);
      return true;
    } catch {
      return false;
    }
  }

  async refreshLocalBankMeta() {
    const { localDir } = this.getBankSources();
    if (localDir) {
      this.bankStatus = {
        ...this.bankStatus,
        ready: Boolean(this.detector),
        source: localDir,
        sdkVersion: SDK_VERSION,
      };
      return this.bankMeta;
    }
    await this.maybeSeedFromLegacyCache();
    if (!fs.existsSync(this.cachePath)) {
      this.bankMeta = null;
      this.bankStatus = {
        ...this.bankStatus,
        ready: false,
        builtAt: null,
        version: null,
        modelCount: 0,
        sdkVersion: SDK_VERSION,
      };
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
      this.bankStatus = {
        ...this.bankStatus,
        ready: false,
        error: err?.message || String(err),
        sdkVersion: SDK_VERSION,
      };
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

  /**
   * Check remote reference bank sources and atomically download+verify if newer or missing.
   */
  async checkBankUpdate({ apply = true, forceDownload = false } = {}) {
    if (this.bankUpdatePromise) return this.bankUpdatePromise;

    const task = (async () => {
      const { localDir, urls } = this.getBankSources();
      if (localDir) {
        const det = await this.loadDetector({ source: localDir });
        this.detector = det;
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

        const isSame = Boolean(local && local.version && local.version === remote.version);
        if (isSame && !forceDownload) {
          const now = new Date();
          await fsp.utimes(this.cachePath, now, now).catch(() => {});
          if (this.bankMeta) {
            this.bankMeta.checkedAtMs = now.getTime();
          }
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
          return {
            ok: true,
            updated: false,
            upToDate: true,
            builtAt: local.builtAt,
            modelCount: local.modelCount,
            source: remote.source,
          };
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
          // Using a fresh staging path forces lmfpd-sdk to synchronously download, decompress, verify schema, and write cache
          const det = await this.loadDetector({
            source: [remote.source, ...urls.filter((u) => u !== remote.source)],
            cache: stagingPath,
            ttl: 365 * 86400,
          });
          const verified = await verifyBankFileChecksum(stagingPath, remote.version);
          await fsp.rename(stagingPath, this.cachePath);

          const previousBuiltAt = local?.builtAt || null;
          this.detector = det;
          this.bankMeta = verified;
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
            previousBuiltAt,
            builtAt: this.bankStatus.builtAt,
            modelCount: verified.modelCount,
            source: remote.source,
          };
        } catch (err) {
          await fsp.rm(stagingPath, { force: true }).catch(() => {});
          throw err;
        }
      } catch (err) {
        const msg = err?.message || String(err);
        this.bankStatus = {
          ...this.bankStatus,
          updating: false,
          error: msg,
        };
        throw err;
      } finally {
        this.bankUpdatePromise = null;
      }
    })();

    this.bankUpdatePromise = task;
    return task;
  }

  /**
   * Ensure the in-memory Detector is ready. Uses cached reference.bin immediately if present,
   * and kicks off a non-blocking background update if > 24h stale (when autoCheck is enabled).
   */
  async ensureDetector() {
    const cfg = this.getConfig?.();
    const autoCheck = cfg?.bank?.autoCheck !== false;
    const { localDir, urls } = this.getBankSources();
    const sourceKey = this.getBankSourceKey();

    if (this.lastBankSourceKey && this.lastBankSourceKey !== sourceKey) {
      this.invalidateCaches({ clearDetector: true });
    }

    if (localDir) {
      if (!this.detector) {
        this.detector = await this.loadDetector({ source: localDir });
        this.lastBankSourceKey = sourceKey;
        this.bankStatus = {
          ...this.bankStatus,
          ready: true,
          builtAt: this.detector.builtAt || null,
          source: localDir,
          error: null,
        };
      }
      return this.detector;
    }

    if (this.detector && this.bankMeta) {
      if (autoCheck && Date.now() - (this.bankMeta.checkedAtMs || 0) >= BANK_CHECK_INTERVAL_MS) {
        this.checkBankUpdate({ apply: true }).catch(() => {});
      }
      return this.detector;
    }

    const meta = await this.refreshLocalBankMeta();
    if (meta && fs.existsSync(this.cachePath)) {
      try {
        // Huge TTL so lmfpd-sdk doesn't race with our atomic updater
        this.detector = await this.loadDetector({
          source: urls,
          cache: this.cachePath,
          ttl: 365 * 86400,
        });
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
        // Cache corrupted -> re-download cleanly
      }
    }

    await this.checkBankUpdate({ apply: true, forceDownload: true });
    this.lastBankSourceKey = sourceKey;
    if (!this.detector) {
      throw new Error("指纹参考库初始化失败，请检查网络连接后点击更新指纹库");
    }
    return this.detector;
  }

  /**
   * Non-blocking startup warm-up: inspects local cache metadata and triggers
   * download/refresh in background if missing or older than 24h.
   */
  ensureBankFreshInBackground() {
    const cfg = this.getConfig?.();
    const autoCheck = cfg?.bank?.autoCheck !== false;
    this.refreshLocalBankMeta()
      .then((meta) => {
        if (!meta) {
          return this.checkBankUpdate({ apply: true, forceDownload: true });
        }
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
    try {
      const res = await this.fetch(`${url}/v1/models`, {
        method: "GET",
        headers: this.gatewayHeaders({ "X-Magpie-Drawers": "1", "User-Agent": "magpie" }),
        signal: AbortSignal.timeout(4000),
        redirect: "error",
      });
      if (res.ok) {
        gatewayReachable = true;
        await res.body?.cancel?.().catch(() => {});
      } else {
        gatewayError = `HTTP ${res.status}`;
        await res.body?.cancel?.().catch(() => {});
      }
    } catch (err) {
      gatewayError = err?.message || String(err);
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

  async getModelsAndAccounts({ force = false } = {}) {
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

    const res = await this.fetch(`${url}/v1/models`, {
      method: "GET",
      headers: this.gatewayHeaders({ "X-Magpie-Drawers": "1", "User-Agent": "magpie" }),
      signal: AbortSignal.timeout(6000),
      redirect: "error",
    });
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`Magpie 网关模型目录返回 HTTP ${res.status}`);
    }
    const data = await res.json();
    const models = filterCatalogModels(data?.data);

    const accounts = [];
    try {
      const qRes = await this.fetch(`${url}/v1/magpie/quotas?kept=1`, {
        method: "GET",
        headers: this.gatewayHeaders(),
        signal: AbortSignal.timeout(2500),
        redirect: "error",
      });
      if (qRes.ok) {
        const report = await qRes.json();
        for (const item of report?.data || []) {
          if (
            typeof item?.provider === "string" &&
            typeof item?.user === "string" &&
            item.user &&
            (!item.kind || item.kind === "subscription")
          ) {
            if (!accounts.some((a) => a.provider === item.provider && a.id === item.user)) {
              accounts.push({
                id: item.user,
                name: String(item.alias || item.user),
                provider: item.provider,
              });
            }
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
  }

  async lookupRouteProvenance(provenance) {
    const { url } = this.getGatewayInfo();
    try {
      const res = await this.fetch(
        `${url}/v1/magpie/route?session=${encodeURIComponent(provenance.session)}`,
        {
          method: "GET",
          headers: this.gatewayHeaders(),
          signal: AbortSignal.timeout(2500),
          redirect: "error",
        },
      );
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        return;
      }
      const routeData = await res.json();
      provenance.route = routeData;
      const route = routeData?.route ?? routeData;
      if (route?.model && typeof route.model === "string") {
        provenance.model ??= route.model;
        if (route.model !== provenance.requestedModel) {
          const reqBare = provenance.requestedModel.includes("/")
            ? provenance.requestedModel.slice(provenance.requestedModel.indexOf("/") + 1)
            : provenance.requestedModel;
          if (route.model !== reqBare) {
            provenance.mismatch = true;
          }
        }
      }
    } catch {
      // provenance route lookup is best-effort
    }
  }

  /**
   * Built-in no-op compatibility helper (standalone engine has no 200-job history cap).
   */
  async cleanupHistory() {
    return { deleted: 0, total: 0 };
  }

  /**
   * Run a complete 3-challenge fingerprint round directly against Magpie gateway using
   * built-in lmfpd-sdk@0.4.0, with per-sample transient error retries so a single 502 EOF
   * only re-samples that 1 challenge instead of wasting the whole round.
   */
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
    },
    { signal, sampleRetryDelayMs = 5000 } = {},
  ) {
    const detector = await this.ensureDetector();
    const proxyPort = await this.proxy.ensureStarted();

    let modelInfo = this.catalogCache.models.find((m) => m.id === model) || null;
    if (!modelInfo) {
      try {
        const cat = await this.getModelsAndAccounts({ force: true });
        modelInfo = cat.models.find((m) => m.id === model) || null;
      } catch {
        // proceed with default API
      }
    }

    const resolvedApi = chooseApi(api, modelInfo);
    const challenges = this.generateChallenges(3);
    const jobId = `fg-${crypto.randomUUID()}`;
    const createdAt = new Date().toISOString();
    const deadlineMs = Date.now() + Math.max(30, Number(deadlineSeconds) || 300) * 1000;
    const perSampleMaxRetries = Math.max(0, Math.min(3, Number(retryOnError ?? 1)));
    const concurrency = Math.max(1, Math.min(3, Number(sampleParallel) || 1));

    const samples = challenges.map((ch) => ({
      state: "queued",
      text: "",
      raw_text: "",
      count: 0,
      expected_count: ch.expected_count,
      first_byte_ms: null,
      response_model: null,
      response_id: null,
      error: null,
    }));
    const provenanceList = challenges.map(() => ({
      session: "",
      requestedModel: model,
      mismatch: false,
    }));

    const deadlineController = new AbortController();
    const remainingTotalMs = Math.max(1000, deadlineMs - Date.now());
    const deadlineTimer = setTimeout(() => deadlineController.abort(new Error("检测超时")), remainingTotalMs);
    if (typeof deadlineTimer.unref === "function") deadlineTimer.unref();

    const combinedSignal = signal
      ? AbortSignal.any([signal, deadlineController.signal])
      : deadlineController.signal;

    const runOneSample = async (idx) => {
      const ch = challenges[idx];
      let lastSample = null;
      let lastProv = provenanceList[idx];

      for (let attempt = 0; attempt <= perSampleMaxRetries; attempt++) {
        if (combinedSignal.aborted) {
          samples[idx] = {
            ...samples[idx],
            state: "cancelled",
            error: deadlineController.signal.aborted ? "检测超过设定时限" : "已取消",
          };
          return;
        }
        if (attempt > 0) {
          try {
            await sleepAbortable(sampleRetryDelayMs, combinedSignal);
          } catch {
            samples[idx] = { ...samples[idx], state: "cancelled", error: "已取消" };
            return;
          }
        }

        const session = `fp-guard-${crypto.randomUUID()}`;
        const routeEntry = this.proxy.registerRoute({
          model,
          account,
          session,
          api: resolvedApi,
          signal: combinedSignal,
        });

        const remainSec = Math.max(10, Math.min(180, Math.floor((deadlineMs - Date.now()) / 1000)));
        try {
          const sample = await this.requestSample(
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
          );
          await this.lookupRouteProvenance(routeEntry.provenance);
          lastSample = sample;
          lastProv = { ...routeEntry.provenance };

          const acceptable = sample.state === "complete" || (!strict && sample.state === "truncated");
          if (acceptable) break;
        } catch (err) {
          lastSample = {
            state: combinedSignal.aborted ? "cancelled" : "failed",
            text: "",
            raw_text: "",
            count: 0,
            expected_count: ch.expected_count,
            first_byte_ms: null,
            response_model: null,
            response_id: null,
            error: err?.message || String(err),
          };
          lastProv = { ...routeEntry.provenance };
        } finally {
          this.proxy.unregisterRoute(routeEntry.token);
        }
      }

      samples[idx] = lastSample || samples[idx];
      provenanceList[idx] = lastProv;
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

    const cancelled = signal?.aborted || samples.some((s) => s.state === "cancelled");
    const timedOut = deadlineController.signal.aborted && !signal?.aborted;
    const mismatch = provenanceList.some((p) => p?.mismatch);
    const scoreable = samples.filter((s) => s.state === "complete" || (!strict && s.state === "truncated"));
    const strictInvalid = Boolean(strict) && (samples.length !== 3 || samples.some((s) => s.state !== "complete"));

    let analysis = null;
    let targetError = null;
    if (!cancelled && !timedOut && !mismatch && !strictInvalid && scoreable.length > 0) {
      analysis = detector.analyze(
        scoreable.map((s) => ({ text: s.text, expected_count: s.expected_count })),
        { strict: Boolean(strict) },
      );
    } else if (cancelled) {
      targetError = "检测已取消";
    } else if (timedOut) {
      targetError = "检测超过设定时限";
    } else if (mismatch) {
      targetError = "网关返回模型与请求目标不一致，未纳入评分";
    } else if (strictInvalid) {
      targetError = "严格模式要求 3 条样本全部完整无截断";
    }

    const hasFailed = samples.some((s) => s.state === "failed");
    const targetState = cancelled
      ? "cancelled"
      : timedOut || mismatch || hasFailed || strictInvalid
        ? "failed"
        : "completed";

    return {
      id: jobId,
      createdAt,
      finishedAt: new Date().toISOString(),
      state: targetState,
      bank: {
        builtAt: this.bankStatus.builtAt || detector.builtAt || null,
        sdk: SDK_VERSION,
      },
      results: [
        {
          id: `target-1-${jobId}`,
          target: account ? { model, account } : { model },
          api: resolvedApi,
          state: targetState,
          samples,
          provenance: provenanceList,
          analysis,
          error: targetError,
        },
      ],
    };
  }

  async close() {
    await this.proxy.close();
  }
}
