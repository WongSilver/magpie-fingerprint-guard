import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PORT, MASKED_PLACEHOLDER, sanitizeConfigForUI, validateConfigPatch, writeFileAtomic } from "./config.js";
import { HEADER_PRESETS, resolveRequestHeaders } from "./headers.js";
import { NOTIFICATION_CHANNELS, testNotificationChannel } from "./notifier.js";
import { isValidJobId } from "./storage.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, "..", "ui");
const PKG_PATH = path.resolve(__dirname, "..", "package.json");
const MAX_SSE_CLIENTS = 12;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

function getPkgVersion() {
  try {
    return JSON.parse(fs.readFileSync(PKG_PATH, "utf8")).version || "0.1.0";
  } catch {
    return "0.1.0";
  }
}

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function readJsonBody(req, maxBytes = 128 * 1024, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => {
      done(Object.assign(new Error("Request body timeout"), { status: 408 }));
      req.destroy();
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    req.on("data", (c) => {
      total += c.length;
      if (total > maxBytes) {
        done(Object.assign(new Error("Request body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return done(null, {});
      try {
        done(null, JSON.parse(raw));
      } catch {
        done(Object.assign(new Error("Invalid JSON body"), { status: 400 }));
      }
    });
    req.on("error", (err) => done(err));
  });
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function sanitizeThemeParam(v) {
  return v === "dark" || v === "light" ? v : "";
}

function sanitizeLangParam(v) {
  const s = String(v || "").trim();
  return /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(s) ? s : "";
}

function sanitizeProviderParam(v) {
  const s = String(v || "").trim();
  return /^[a-zA-Z0-9._-]{1,64}$/.test(s) ? s : "";
}

function isAllowedOrigin(origin, allowedOrigins) {
  if (!origin || origin === "null") return true;
  try {
    const u = new URL(origin);
    if (!["http:", "https:"].includes(u.protocol)) return false;
    const host = u.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || allowedOrigins.has(u.origin);
  } catch {
    return false;
  }
}

function buildCsp(port, uiOrigin) {
  const sources = [`'self'`, `http://127.0.0.1:${port}`, `http://localhost:${port}`];
  if (uiOrigin) {
    try {
      const u = new URL(uiOrigin);
      if (["http:", "https:"].includes(u.protocol)) sources.push(u.origin);
    } catch {
      // ignore
    }
  }
  const src = [...new Set(sources)].join(" ");
  return [
    `default-src ${src}`,
    `script-src ${src} 'unsafe-inline'`,
    `style-src ${src} 'unsafe-inline'`,
    `img-src ${src} data:`,
    `connect-src ${src}`,
    `font-src ${src} data:`,
  ].join("; ");
}

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

function loadOrCreateAuthToken(dataDir) {
  const tokenPath = dataDir ? path.join(dataDir, ".auth-token") : "";
  if (tokenPath) {
    try {
      if (fs.existsSync(tokenPath)) {
        const existing = fs.readFileSync(tokenPath, "utf8").trim();
        if (/^[a-f0-9]{64}$/i.test(existing)) return existing;
      }
    } catch {
      // fall through to regenerate
    }
  }
  const fresh = crypto.randomBytes(32).toString("hex");
  if (tokenPath) {
    try {
      writeFileAtomic(tokenPath, `${fresh}\n`);
    } catch {
      // non-fatal; use in-memory token
    }
  }
  return fresh;
}

const MAX_KNOWN_UI_ORIGINS = 8;
const SSE_COALESCE_REASONS = new Set(["sample_progress", "patrol_progress"]);
const MAX_SSE_BACKLOG_BYTES = 512 * 1024;
const uiAssetCache = new Map();

function readUiAsset(filePath, asUtf8 = false) {
  const st = fs.statSync(filePath);
  if (!st.isFile()) return null;
  const cached = uiAssetCache.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return asUtf8 ? cached.text : cached.buf;
  }
  const buf = fs.readFileSync(filePath);
  const text = asUtf8 ? buf.toString("utf8") : null;
  uiAssetCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, buf, text: text ?? buf.toString("utf8") });
  return asUtf8 ? uiAssetCache.get(filePath).text : buf;
}

export async function startGuardServer({
  port = DEFAULT_PORT,
  configStore,
  stateStore,
  fpClient,
  magpieClient,
  engine,
}) {
  const version = getPkgVersion();
  const token = loadOrCreateAuthToken(configStore?.dataDir || stateStore?.dataDir || "");
  const sseClients = new Set();
  const knownUiOrigins = new Set();
  let draining = false;

  const addKnownUiOrigin = (originStr) => {
    if (knownUiOrigins.has(originStr)) {
      knownUiOrigins.delete(originStr);
    } else if (knownUiOrigins.size >= MAX_KNOWN_UI_ORIGINS) {
      const oldest = knownUiOrigins.values().next().value;
      if (oldest) knownUiOrigins.delete(oldest);
    }
    knownUiOrigins.add(originStr);
  };

  let sseFlushTimer = null;
  let pendingSseReason = "";

  const flushSse = (reason) => {
    if (sseFlushTimer) {
      clearTimeout(sseFlushTimer);
      sseFlushTimer = null;
    }
    pendingSseReason = "";
    if (sseClients.size === 0) return;
    const msg = `data: ${JSON.stringify({ type: "update", reason, runtime: engine.getRuntimeSnapshot() })}\n\n`;
    for (const res of [...sseClients]) {
      if (res.destroyed || res.writableEnded || (res.writableLength || 0) > MAX_SSE_BACKLOG_BYTES) {
        sseClients.delete(res);
        try {
          res.destroy();
        } catch {
          // ignore
        }
        continue;
      }
      try {
        res.write(msg);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  const onEngineUpdate = (evt) => {
    if (sseClients.size === 0) return;
    const reason = evt?.reason || "state";
    if (SSE_COALESCE_REASONS.has(reason)) {
      pendingSseReason = reason;
      if (!sseFlushTimer) {
        sseFlushTimer = setTimeout(() => {
          flushSse(pendingSseReason || reason);
        }, 80);
        if (typeof sseFlushTimer.unref === "function") sseFlushTimer.unref();
      }
      return;
    }
    flushSse(reason);
  };
  engine.on("update", onEngineUpdate);

  let launchPending = false;
  const withTaskStartLock = async (res, corsHeaders, launchFn) => {
    if (engine.isBusy?.() || engine.runningTask || launchPending) {
      sendJson(res, 409, { error: "当前已有任务正在执行中，请稍候" }, corsHeaders);
      return;
    }
    launchPending = true;
    try {
      const fpHealth = await fpClient.checkHealth();
      if (!fpHealth?.ok) {
        sendJson(res, 503, { error: fpHealth?.error || "无法连接 Magpie 本地网关，请检查网关状态" }, corsHeaders);
        return;
      }
      if (engine.isBusy?.() || engine.runningTask) {
        sendJson(res, 409, { error: "当前已有任务正在执行中，请稍候" }, corsHeaders);
        return;
      }
      await launchFn();
    } finally {
      launchPending = false;
    }
  };

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    const corsHeaders = {
      Vary: "Origin",
      ...(origin && isAllowedOrigin(origin, knownUiOrigins)
        ? {
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Headers": "Authorization, Content-Type",
            "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
          }
        : {}),
    };
    try {
      const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const pathname = url.pathname;

      if (req.method === "OPTIONS") {
        res.writeHead(204, corsHeaders);
        res.end();
        return;
      }

      if (pathname === "/_guard/health" && req.method === "GET") {
        if (draining) {
          sendJson(res, 503, { ok: false, draining: true, app: "magpie-fingerprint-guard", protocol: 1, version, port, pid: process.pid }, corsHeaders);
          return;
        }
        sendJson(res, 200, { ok: true, app: "magpie-fingerprint-guard", protocol: 1, version, port, pid: process.pid }, corsHeaders);
        return;
      }

      if ((pathname === "/" || pathname === "/index.html") && req.method === "GET") {
        const uiOrigin = url.searchParams.get("uiOrigin") || "";
        if (uiOrigin) {
          try {
            const u = new URL(uiOrigin);
            if (["http:", "https:"].includes(u.protocol)) addKnownUiOrigin(u.origin);
          } catch {
            // ignore
          }
        }
        const theme = sanitizeThemeParam(url.searchParams.get("theme") || "");
        const lang = sanitizeLangParam(url.searchParams.get("lang") || "");
        const provider = sanitizeProviderParam(url.searchParams.get("provider") || "");
        const wall = url.searchParams.get("wall") === "1";
        const rawHtml = readUiAsset(path.join(UI_DIR, "index.html"), true);
        const bootScript = `<script>window.__GUARD_BOOT__=${safeJsonForScript({ token, version, theme, lang, provider, wall })};</script>`;
        const html = rawHtml.replace("__GUARD_VERSION__", `v${version}`).replace("</head>", `${bootScript}</head>`);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": buildCsp(port, uiOrigin),
          ...corsHeaders,
        });
        res.end(html);
        return;
      }

      if (req.method === "GET" && /^\/[a-zA-Z0-9._-]+$/.test(pathname)) {
        const name = pathname.slice(1);
        const filePath = path.join(UI_DIR, name);
        if (filePath.startsWith(UI_DIR + path.sep) && fs.existsSync(filePath)) {
          const buf = readUiAsset(filePath, false);
          if (buf) {
            const ext = path.extname(name).toLowerCase();
            res.writeHead(200, {
              "Content-Type": MIME[ext] || "application/octet-stream",
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
              ...corsHeaders,
            });
            res.end(buf);
            return;
          }
        }
      }

      if (pathname.startsWith("/api/")) {
        const authHeader = String(req.headers.authorization || "");
        const provided = authHeader.startsWith("Bearer ")
          ? authHeader.slice(7).trim()
          : pathname === "/api/events"
            ? String(url.searchParams.get("token") || "")
            : "";
        if (!timingSafeEqualStr(provided, token)) {
          sendJson(res, 401, { error: "Unauthorized" }, corsHeaders);
          return;
        }

        if (pathname === "/api/events" && req.method === "GET") {
          while (sseClients.size >= MAX_SSE_CLIENTS) {
            const oldest = sseClients.values().next().value;
            if (!oldest) break;
            sseClients.delete(oldest);
            try {
              oldest.end();
            } catch {
              // ignore
            }
          }
          req.setTimeout?.(0);
          res.setTimeout?.(0);
          req.socket?.setKeepAlive?.(true, 30000);
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-store",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
            ...corsHeaders,
          });
          res.write(`data: ${JSON.stringify({ type: "hello", runtime: engine.getRuntimeSnapshot() })}\n\n`);
          sseClients.add(res);
          const ping = setInterval(() => {
            try {
              if (res.destroyed || res.writableEnded) {
                cleanup();
                return;
              }
              res.write(": ping\n\n");
            } catch {
              cleanup();
            }
          }, 15000);
          const cleanup = () => {
            clearInterval(ping);
            sseClients.delete(res);
          };
          if (typeof ping.unref === "function") ping.unref();
          req.on("close", cleanup);
          res.on("close", cleanup);
          res.on("error", cleanup);
          return;
        }

        if (pathname === "/api/bootstrap" && req.method === "GET") {
          const [magpieBundle, detectorBundle] = await Promise.all([
            typeof magpieClient.getHealthAndProviders === "function"
              ? magpieClient.getHealthAndProviders()
              : Promise.all([
                  magpieClient.checkHealth(),
                  magpieClient.getSubscriptionProviders().catch(() => []),
                ]).then(([health, subscriptionProviders]) => ({ health, subscriptionProviders })),
            typeof fpClient.getHealthAndCatalog === "function"
              ? fpClient.getHealthAndCatalog()
              : Promise.all([
                  fpClient.checkHealth(),
                  fpClient.getModelsAndAccounts().catch(() => ({ models: [] })),
                ]).then(([health, catalog]) => ({ health, catalog })),
          ]);
          if (magpieBundle.health?.ok) {
            engine.reconcileFusedAccounts?.(magpieBundle.subscriptionProviders);
          }
          sendJson(
            res,
            200,
            {
              version,
              config: sanitizeConfigForUI(configStore.get()),
              runtime: engine.getRuntimeSnapshot(),
              health: { detector: detectorBundle.health, magpie: magpieBundle.health },
              catalog: {
                subscriptionProviders: magpieBundle.subscriptionProviders,
                models: Array.isArray(detectorBundle.catalog?.models) ? detectorBundle.catalog.models : [],
                headerPresets: HEADER_PRESETS,
              },
            },
            corsHeaders,
          );
          return;
        }

        if (pathname === "/api/status" && req.method === "GET") {
          sendJson(res, 200, { runtime: engine.getRuntimeSnapshot() }, corsHeaders);
          return;
        }

        if (pathname === "/api/config" && req.method === "GET") {
          sendJson(res, 200, sanitizeConfigForUI(configStore.get()), corsHeaders);
          return;
        }

        if (pathname === "/api/config" && req.method === "PUT") {
          const prevCfg = configStore.get() || {};
          const prevConn = prevCfg.connection || {};
          const patch = await readJsonBody(req);
          const validationErr = validateConfigPatch(patch, prevCfg);
          if (validationErr) {
            sendJson(res, 400, { error: validationErr }, corsHeaders);
            return;
          }
          const saved = configStore.save(patch);
          const nextConn = saved.connection || {};
          const gatewayChanged = prevConn.gatewayUrl !== nextConn.gatewayUrl || prevConn.gatewayApiKey !== nextConn.gatewayApiKey;
          const bankSourceChanged = prevConn.bankSource !== nextConn.bankSource;
          const magpieWebChanged = prevConn.magpieWebUrl !== nextConn.magpieWebUrl || prevConn.magpieWebKey !== nextConn.magpieWebKey;
          if (gatewayChanged || bankSourceChanged) {
            fpClient.invalidateCaches?.({ clearDetector: bankSourceChanged });
          }
          if (magpieWebChanged) {
            magpieClient.invalidateAuth?.();
          }
          const masterChanged = Boolean(prevCfg.enabled !== false) !== Boolean(saved.enabled !== false);
          const scheduleChanged = masterChanged || JSON.stringify(prevCfg.schedule) !== JSON.stringify(saved.schedule);
          const targetsChanged = JSON.stringify(prevCfg.targets) !== JSON.stringify(saved.targets);
          const auxChanged =
            scheduleChanged ||
            JSON.stringify(prevCfg.cooldownRecheck) !== JSON.stringify(saved.cooldownRecheck) ||
            JSON.stringify(prevCfg.speedWatch) !== JSON.stringify(saved.speedWatch) ||
            JSON.stringify(prevCfg.digest) !== JSON.stringify(saved.digest) ||
            JSON.stringify(prevCfg.bank) !== JSON.stringify(saved.bank);
          if (targetsChanged) {
            engine.pruneRechecksForRemovedRules?.(saved.targets);
          }
          if (masterChanged && saved.enabled === false) {
            engine.pauseAutomation?.();
          } else {
            if (scheduleChanged) {
              engine.reschedulePatrol?.();
            }
            if (auxChanged) {
              engine.rescheduleAuxTimers?.();
            }
          }
          sendJson(res, 200, { ok: true, config: sanitizeConfigForUI(saved), nextPatrolAt: engine.nextPatrolAt }, corsHeaders);
          return;
        }

        if (pathname === "/api/digest/send" && req.method === "POST") {
          sendJson(res, 200, await engine.sendDailyDigest({ trigger: "manual" }), corsHeaders);
          return;
        }

        if (pathname === "/api/speed-watch/scan" && req.method === "POST") {
          sendJson(res, 200, { ok: true, ...(await engine.runSpeedWatchScan({ manual: true })) }, corsHeaders);
          return;
        }

        if (pathname === "/api/proxy-risk/dismiss" && req.method === "POST") {
          engine.dismissProxyRisk(String((await readJsonBody(req))?.provider || ""));
          sendJson(res, 200, { ok: true }, corsHeaders);
          return;
        }

        if (pathname === "/api/bank/check" && req.method === "POST") {
          const body = await readJsonBody(req).catch(() => ({}));
          if (typeof fpClient?.checkBankUpdate !== "function") {
            sendJson(res, 400, { error: "当前检测后端不支持手动更新指纹库" }, corsHeaders);
            return;
          }
          const result = await fpClient.checkBankUpdate({
            apply: body?.apply !== false,
            forceDownload: Boolean(body?.forceDownload),
          });
          if (result?.updated) {
            stateStore.addEvent({
              type: "bank_updated",
              level: "info",
              title: `模型指纹库已更新（${result.modelCount || "?"} 个模型）`,
              detail: `构建时间：${result.builtAt || "-"} · 来源：${result.source || "-"}`,
            });
            engine.emitUpdate("bank_updated");
          }
          sendJson(res, 200, { ...result, bank: fpClient.getBankStatus?.() || null }, corsHeaders);
          return;
        }

        if (pathname === "/api/patrol/run" && req.method === "POST") {
          const cfg = configStore.get();
          const enabledRules = (cfg.targets || []).filter((r) => r.enabled);
          if (enabledRules.length === 0) {
            sendJson(res, 400, { error: "请先在「监控规则」中添加并启用至少 1 条监控模型" }, corsHeaders);
            return;
          }
          await withTaskStartLock(res, corsHeaders, async () => {
            let preResolvedItems = null;
            if (typeof engine.resolvePatrolItems === "function") {
              preResolvedItems = await engine.resolvePatrolItems(cfg);
              if (preResolvedItems.length === 0) {
                sendJson(res, 400, { error: "当前监控规则下暂无可用在线账号（已熔断或额度耗尽账号会自动跳过）" }, corsHeaders);
                return;
              }
            }
            engine
              .runPatrol({ trigger: "manual", skipHealthCheck: true, preResolvedItems })
              .catch((e) => console.warn(`[fingerprint-guard] Manual patrol error: ${e?.message || e}`));
            sendJson(res, 202, { ok: true, started: true }, corsHeaders);
          });
          return;
        }

        if (pathname === "/api/patrol/cancel" && req.method === "POST") {
          sendJson(res, 200, { ok: true, cancelled: engine.cancelRunning() }, corsHeaders);
          return;
        }

        if (pathname === "/api/probe" && req.method === "POST") {
          const body = await readJsonBody(req);
          const targets = Array.isArray(body?.targets)
            ? body.targets
                .filter((t) => t && typeof t.model === "string" && t.model.trim())
                .map((t) => ({ model: t.model.trim(), account: t.account ? String(t.account).trim() : "" }))
                .slice(0, 8)
            : [];
          const singleModel = typeof body?.model === "string" ? body.model.trim() : "";
          if (targets.length === 0 && !singleModel) {
            sendJson(res, 400, { error: "缺少 model 或 targets 参数" }, corsHeaders);
            return;
          }
          const headerPreset = body?.headerPreset ? String(body.headerPreset).trim() : "inherit";
          const customHeaders = body?.customHeaders !== undefined ? String(body.customHeaders ?? "") : "";
          if (headerPreset !== "inherit") {
            const check = resolveRequestHeaders({ headerPreset, customHeaders });
            if (check.error) {
              sendJson(res, 400, { error: check.error }, corsHeaders);
              return;
            }
          }
          await withTaskStartLock(res, corsHeaders, () => {
            engine
              .runProbeOnly({
                model: singleModel,
                account: body?.account ? String(body.account).trim() : "",
                targets: targets.length > 0 ? targets : null,
                api: body?.api ? String(body.api).trim() : "auto",
                headerPreset,
                customHeaders,
                skipHealthCheck: true,
              })
              .catch((e) => console.warn(`[fingerprint-guard] Quick probe error: ${e?.message || e}`));
            sendJson(res, 202, { ok: true, started: true, count: targets.length || 1 }, corsHeaders);
          });
          return;
        }

        if (pathname === "/api/probe/retry-failed" && req.method === "POST") {
          const body = await readJsonBody(req);
          const batchId = String(body?.batchId || "").trim();
          if (!batchId) {
            sendJson(res, 400, { error: "缺少 batchId 参数" }, corsHeaders);
            return;
          }
          const hist = Array.isArray(stateStore?.state?.probeHistory) ? stateStore.state.probeHistory : [];
          const targetBatch = hist.find((p) => p && p.kind === "compare" && p.id === batchId);
          if (!targetBatch) {
            sendJson(res, 404, { error: "未找到对应的同题对比记录" }, corsHeaders);
            return;
          }
          const retryable = new Set(["error", "cancelled", "route_drift", "auth_invalid"]);
          const failedCount = (targetBatch.items || []).filter((it) => retryable.has(it?.verdict)).length;
          if (failedCount === 0) {
            sendJson(res, 400, { error: "该对比批次没有需要重试的失败项" }, corsHeaders);
            return;
          }
          await withTaskStartLock(res, corsHeaders, () => {
            engine
              .retryFailedProbeBatch({ batchId, skipHealthCheck: true })
              .catch((e) => console.warn(`[fingerprint-guard] Retry compare probe error: ${e?.message || e}`));
            sendJson(res, 202, { ok: true, started: true, count: failedCount }, corsHeaders);
          });
          return;
        }

        if (pathname === "/api/probe/clear" && req.method === "POST") {
          engine.clearLastProbe();
          sendJson(res, 200, { ok: true }, corsHeaders);
          return;
        }

        if (pathname === "/api/check-one" && req.method === "POST") {
          const body = await readJsonBody(req);
          if (!body?.model) {
            sendJson(res, 400, { error: "缺少 model 参数" }, corsHeaders);
            return;
          }
          await withTaskStartLock(res, corsHeaders, () => {
            const provider = body.provider || (String(body.model).includes("/") ? String(body.model).split("/")[0] : "");
            engine
              .runSingleCheckNow({
                provider,
                account: body.account || "",
                model: String(body.model),
                allowFuse: body.allowFuse !== false,
                skipHealthCheck: true,
              })
              .catch((e) => console.warn(`[fingerprint-guard] Single check error: ${e?.message || e}`));
            sendJson(res, 202, { ok: true, started: true }, corsHeaders);
          });
          return;
        }

        if (pathname === "/api/accounts/restore" && req.method === "POST") {
          const body = await readJsonBody(req);
          if (!body?.provider || !body?.account) {
            sendJson(res, 400, { error: "缺少 provider 或 account 参数" }, corsHeaders);
            return;
          }
          sendJson(
            res,
            200,
            await engine.restoreAccount({
              provider: String(body.provider),
              agent: body.agent ? String(body.agent) : undefined,
              account: String(body.account),
            }),
            corsHeaders,
          );
          return;
        }

        if (pathname === "/api/accounts/pause" && req.method === "POST") {
          const body = await readJsonBody(req);
          if (!body?.provider || !body?.account) {
            sendJson(res, 400, { error: "缺少 provider 或 account 参数" }, corsHeaders);
            return;
          }
          sendJson(
            res,
            200,
            await engine.pauseAccountManual({
              provider: String(body.provider),
              agent: body.agent ? String(body.agent) : undefined,
              account: String(body.account),
              hours: Number(body.hours || 0),
            }),
            corsHeaders,
          );
          return;
        }

        if (pathname === "/api/notify/test" && req.method === "POST") {
          const body = await readJsonBody(req);
          const channel = String(body?.channel || "");
          if (!NOTIFICATION_CHANNELS.includes(channel)) {
            sendJson(res, 400, { error: `未知的通知渠道: ${channel}` }, corsHeaders);
            return;
          }
          const savedNotif = configStore.get().notifications;
          const draft = body?.notifications?.[channel];
          const mergedCfg = draft && typeof draft === "object"
            ? {
                ...savedNotif,
                [channel]: {
                  ...(savedNotif[channel] || {}),
                  ...Object.fromEntries(Object.entries(draft).filter(([, v]) => v !== MASKED_PLACEHOLDER)),
                },
              }
            : savedNotif;

          const result = await testNotificationChannel(mergedCfg, channel);
          stateStore.addEvent({ type: "notify_test", level: "info", title: `测试推送成功（${channel}）` });
          sendJson(res, 200, result, corsHeaders);
          return;
        }

        if (pathname === "/api/events/clear" && req.method === "POST") {
          stateStore.state.events = [];
          stateStore.save();
          engine.emitUpdate("events_cleared");
          sendJson(res, 200, { ok: true }, corsHeaders);
          return;
        }

        if (pathname.startsWith("/api/jobs/") && req.method === "GET") {
          const rawId = pathname.slice("/api/jobs/".length);
          let jobId = "";
          try {
            jobId = decodeURIComponent(rawId);
          } catch {
            sendJson(res, 400, { error: "无效的 jobId" }, corsHeaders);
            return;
          }
          if (!isValidJobId(jobId)) {
            sendJson(res, 400, { error: "无效的 jobId" }, corsHeaders);
            return;
          }
          const detail = stateStore?.getJobDetail?.(jobId) || null;
          if (!detail) {
            sendJson(res, 404, { error: "未找到该次检测的题目与回复详情（可能为旧版本记录或已被自动清理）" }, corsHeaders);
            return;
          }
          sendJson(res, 200, { ok: true, job: detail }, corsHeaders);
          return;
        }

        sendJson(res, 404, { error: "Not found" }, corsHeaders);
        return;
      }

      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", ...corsHeaders });
      res.end("Not found");
    } catch (err) {
      if (!res.headersSent) {
        const rawStatus = Number(err?.status);
        const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
        sendJson(res, status, { error: err?.message || String(err) }, corsHeaders);
      }
    }
  });

  server.keepAliveTimeout = 65000;
  server.headersTimeout = 70000;
  server.requestTimeout = 0;

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  return {
    port: typeof addr === "object" && addr ? addr.port : port,
    token,
    server,
    async close() {
      draining = true;
      engine.off("update", onEngineUpdate);
      if (sseFlushTimer) {
        clearTimeout(sseFlushTimer);
        sseFlushTimer = null;
      }
      for (const r of sseClients) {
        try {
          r.destroy();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
