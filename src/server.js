import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PORT, sanitizeConfigForUI } from "./config.js";
import { testNotificationChannel } from "./notifier.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, "..", "ui");
const PKG_PATH = path.resolve(__dirname, "..", "package.json");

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
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function readJsonBody(req, maxBytes = 128 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("Request body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { status: 400 }));
      }
    });
    req.on("error", reject);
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

function isAllowedOrigin(origin, port, allowedOrigins = null) {
  if (!origin || origin === "null") return true;
  try {
    const u = new URL(origin);
    if (!["http:", "https:"].includes(u.protocol)) return false;
    const host = u.hostname.toLowerCase();
    if (host === "127.0.0.1" || host === "localhost" || host === "[::1]") return true;
    if (allowedOrigins && allowedOrigins.has(u.origin)) return true;
    return false;
  } catch {
    return false;
  }
}

function buildCsp(port, uiOrigin) {
  const sources = [`'self'`, `http://127.0.0.1:${port}`, `http://localhost:${port}`];
  if (uiOrigin) {
    try {
      const u = new URL(uiOrigin);
      if (["http:", "https:"].includes(u.protocol)) {
        sources.push(u.origin);
      }
    } catch {
      // ignore invalid uiOrigin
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
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

export async function startGuardServer({
  port = DEFAULT_PORT,
  configStore,
  stateStore,
  fpClient,
  magpieClient,
  engine,
}) {
  const version = getPkgVersion();
  const token = crypto.randomBytes(32).toString("hex");
  const sseClients = new Set();
  const MAX_SSE_CLIENTS = 12;
  const knownUiOrigins = new Set();

  const broadcast = (payload) => {
    const msg = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(msg);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  const onEngineUpdate = (evt) => {
    broadcast({ type: "update", reason: evt.reason, runtime: engine.getRuntimeSnapshot() });
  };
  engine.on("update", onEngineUpdate);

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const pathname = url.pathname;
      const origin = req.headers.origin;
      const corsHeaders = {
        Vary: "Origin",
        ...(origin && isAllowedOrigin(origin, port, knownUiOrigins)
          ? {
              "Access-Control-Allow-Origin": origin,
              "Access-Control-Allow-Headers": "Authorization, Content-Type",
              "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
            }
          : {}),
      };

      if (req.method === "OPTIONS") {
        res.writeHead(204, corsHeaders);
        res.end();
        return;
      }

      // 1. 无鉴权健康检查（供 boot.js 和多实例协调使用）
      if (pathname === "/_guard/health" && req.method === "GET") {
        sendJson(
          res,
          200,
          { ok: true, app: "magpie-fingerprint-guard", protocol: 1, version, port },
          corsHeaders,
        );
        return;
      }

      // 2. 首页 HTML（安全注入随机 Bearer Token 与当前版本号，防 XSS 与首屏版本闪烁）
      if ((pathname === "/" || pathname === "/index.html") && req.method === "GET") {
        const uiOrigin = url.searchParams.get("uiOrigin") || "";
        if (uiOrigin) {
          try {
            const u = new URL(uiOrigin);
            if (["http:", "https:"].includes(u.protocol)) knownUiOrigins.add(u.origin);
          } catch {
            // ignore invalid uiOrigin
          }
        }
        const theme = sanitizeThemeParam(url.searchParams.get("theme") || "");
        const lang = sanitizeLangParam(url.searchParams.get("lang") || "");
        const rawHtml = fs.readFileSync(path.join(UI_DIR, "index.html"), "utf8");
        const bootScript = `<script>window.__GUARD_BOOT__=${safeJsonForScript({ token, version, theme, lang })};</script>`;
        const html = rawHtml
          .replace("__GUARD_VERSION__", `v${version}`)
          .replace("</head>", `${bootScript}</head>`);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": buildCsp(port, uiOrigin),
          ...corsHeaders,
        });
        res.end(html);
        return;
      }

      // 3. 静态资源 (ui/app.js, ui/app.css, ui/bridge.js, ui/icon.svg)
      if (req.method === "GET" && /^\/[a-zA-Z0-9._-]+$/.test(pathname)) {
        const name = pathname.slice(1);
        const filePath = path.join(UI_DIR, name);
        if (filePath.startsWith(UI_DIR) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const ext = path.extname(name).toLowerCase();
          res.writeHead(200, {
            "Content-Type": MIME[ext] || "application/octet-stream",
            "Cache-Control": "no-store",
            ...corsHeaders,
          });
          res.end(fs.readFileSync(filePath));
          return;
        }
      }

      // 4. 所有 /api/* 强制 Bearer Token 鉴权（SSE 允许通过 query ?token= 传递）
      if (pathname.startsWith("/api/")) {
        const authHeader = String(req.headers.authorization || "");
        const headerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
        const queryToken = pathname === "/api/events" ? String(url.searchParams.get("token") || "") : "";
        const provided = headerToken || queryToken;
        if (!timingSafeEqualStr(provided, token)) {
          sendJson(res, 401, { error: "Unauthorized" }, corsHeaders);
          return;
        }

        // SSE 实时推送（带最大并发连接数上限，超出时自动淘汰最老连接防句柄泄漏）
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
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-store",
            Connection: "keep-alive",
            ...corsHeaders,
          });
          res.write(`data: ${JSON.stringify({ type: "hello", runtime: engine.getRuntimeSnapshot() })}\n\n`);
          sseClients.add(res);
          const ping = setInterval(() => {
            try {
              res.write(": ping\n\n");
            } catch {
              clearInterval(ping);
              sseClients.delete(res);
            }
          }, 25000);
          if (typeof ping.unref === "function") ping.unref();
          req.on("close", () => {
            clearInterval(ping);
            sseClients.delete(res);
          });
          return;
        }

        // 综合初始化状态（配置 + 运行态 + 指纹插件健康 + Magpie 账号/模型列表）
        if (pathname === "/api/bootstrap" && req.method === "GET") {
          const [fpHealth, magpieHealth, subProviders, fpCatalog] = await Promise.all([
            fpClient.checkHealth(),
            magpieClient.checkHealth(),
            magpieClient.getSubscriptionProviders().catch(() => []),
            fpClient.getModelsAndAccounts().catch(() => ({ models: [], accounts: [] })),
          ]);
          sendJson(
            res,
            200,
            {
              version,
              config: sanitizeConfigForUI(configStore.get()),
              runtime: engine.getRuntimeSnapshot(),
              health: {
                fingerprint: fpHealth,
                detector: fpHealth,
                magpie: magpieHealth,
              },
              catalog: {
                subscriptionProviders: subProviders,
                models: Array.isArray(fpCatalog?.models) ? fpCatalog.models : [],
                fpAccounts: Array.isArray(fpCatalog?.accounts) ? fpCatalog.accounts : [],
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
          const prevConn = configStore.get()?.connection || {};
          const body = await readJsonBody(req);
          const saved = configStore.save(body);
          const nextConn = saved.connection || {};
          const gatewayChanged =
            prevConn.gatewayUrl !== nextConn.gatewayUrl || prevConn.gatewayApiKey !== nextConn.gatewayApiKey;
          const bankSourceChanged = prevConn.bankSource !== nextConn.bankSource;
          if (gatewayChanged || bankSourceChanged) {
            fpClient.invalidateCaches?.({ clearDetector: bankSourceChanged });
          }
          engine.rescheduleAll();
          sendJson(res, 200, { ok: true, config: sanitizeConfigForUI(saved), nextPatrolAt: engine.nextPatrolAt }, corsHeaders);
          return;
        }

        // 手动触发一次每日巡检简报推送
        if (pathname === "/api/digest/send" && req.method === "POST") {
          const result = await engine.sendDailyDigest({ trigger: "manual" });
          sendJson(res, 200, result, corsHeaders);
          return;
        }

        // 手动触发一次零额度速度/漂移扫描
        if (pathname === "/api/speed-watch/scan" && req.method === "POST") {
          const result = await engine.runSpeedWatchScan();
          sendJson(res, 200, { ok: true, ...result }, corsHeaders);
          return;
        }

        // 关闭代理风控提示条
        if (pathname === "/api/proxy-risk/dismiss" && req.method === "POST") {
          const body = await readJsonBody(req);
          engine.dismissProxyRisk(String(body?.provider || ""));
          sendJson(res, 200, { ok: true }, corsHeaders);
          return;
        }

        // 手动检查并更新云端模型指纹库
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

        // 立即执行完整巡检
        if (pathname === "/api/patrol/run" && req.method === "POST") {
          if (engine.runningTask) {
            sendJson(res, 409, { error: "当前已有巡检或复测任务正在执行中，请稍候" }, corsHeaders);
            return;
          }
          const fpHealth = await fpClient.checkHealth();
          if (!fpHealth?.ok) {
            sendJson(res, 503, { error: fpHealth?.error || "无法连接 Magpie 本地网关，请检查网关状态" }, corsHeaders);
            return;
          }
          // 异步启动，立刻返回 202，前端通过 SSE 实时追踪进度
          engine.runPatrol({ trigger: "manual" }).catch((e) => {
            console.warn(`[fingerprint-guard] Manual patrol error: ${e?.message || e}`);
          });
          sendJson(res, 202, { ok: true, started: true }, corsHeaders);
          return;
        }

        if (pathname === "/api/patrol/cancel" && req.method === "POST") {
          const cancelled = engine.cancelRunning();
          sendJson(res, 200, { ok: true, cancelled }, corsHeaders);
          return;
        }

        // 单账号单模型立即检测
        if (pathname === "/api/check-one" && req.method === "POST") {
          const body = await readJsonBody(req);
          if (!body?.model) {
            sendJson(res, 400, { error: "缺少 model 参数" }, corsHeaders);
            return;
          }
          if (engine.runningTask) {
            sendJson(res, 409, { error: "当前已有任务正在执行中，请稍候" }, corsHeaders);
            return;
          }
          const fpHealth = await fpClient.checkHealth();
          if (!fpHealth?.ok) {
            sendJson(res, 503, { error: fpHealth?.error || "无法连接 Magpie 本地网关，请检查网关状态" }, corsHeaders);
            return;
          }
          const provider = body.provider || (String(body.model).includes("/") ? String(body.model).split("/")[0] : "");
          engine
            .runSingleCheckNow({
              provider,
              account: body.account || "",
              model: String(body.model),
              allowFuse: body.allowFuse !== false,
            })
            .catch((e) => {
              console.warn(`[fingerprint-guard] Single check error: ${e?.message || e}`);
            });
          sendJson(res, 202, { ok: true, started: true }, corsHeaders);
          return;
        }

        // 恢复已熔断/暂停账号
        if (pathname === "/api/accounts/restore" && req.method === "POST") {
          const body = await readJsonBody(req);
          if (!body?.provider || !body?.account) {
            sendJson(res, 400, { error: "缺少 provider 或 account 参数" }, corsHeaders);
            return;
          }
          const result = await engine.restoreAccount({
            provider: String(body.provider),
            agent: body.agent ? String(body.agent) : undefined,
            account: String(body.account),
          });
          sendJson(res, 200, result, corsHeaders);
          return;
        }

        // 手动暂停账号
        if (pathname === "/api/accounts/pause" && req.method === "POST") {
          const body = await readJsonBody(req);
          if (!body?.provider || !body?.account) {
            sendJson(res, 400, { error: "缺少 provider 或 account 参数" }, corsHeaders);
            return;
          }
          const result = await engine.pauseAccountManual({
            provider: String(body.provider),
            agent: body.agent ? String(body.agent) : undefined,
            account: String(body.account),
            hours: Number(body.hours || 0),
          });
          sendJson(res, 200, result, corsHeaders);
          return;
        }

        // 测试通知渠道
        if (pathname === "/api/notify/test" && req.method === "POST") {
          const body = await readJsonBody(req);
          const channel = String(body?.channel || "");
          // 允许前端传入尚未保存的草稿或直接用已保存配置
          const mergedCfg = body?.notifications
            ? {
                ...configStore.get().notifications,
                [channel]: {
                  ...(configStore.get().notifications[channel] || {}),
                  ...Object.fromEntries(
                    Object.entries(body.notifications[channel] || {}).filter(([, v]) => v !== "••••••••"),
                  ),
                },
              }
            : configStore.get().notifications;

          const result = await testNotificationChannel(mergedCfg, channel);
          stateStore.addEvent({
            type: "notify_test",
            level: "info",
            title: `测试推送成功（${channel}）`,
          });
          sendJson(res, 200, result, corsHeaders);
          return;
        }

        // 手动清理指纹插件历史
        if (pathname === "/api/fingerprint/cleanup" && req.method === "POST") {
          const cfg = configStore.get();
          const resClean = await fpClient.cleanupHistory({
            maxKeep: cfg.detection.maxFingerprintHistory,
            stateStore,
          });
          sendJson(res, 200, { ok: true, ...resClean }, corsHeaders);
          return;
        }

        // 清空哨兵日志
        if (pathname === "/api/events/clear" && req.method === "POST") {
          stateStore.state.events = [];
          stateStore.save();
          engine.emitUpdate("events_cleared");
          sendJson(res, 200, { ok: true }, corsHeaders);
          return;
        }

        sendJson(res, 404, { error: "Not found" }, corsHeaders);
        return;
      }

      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
    } catch (err) {
      const status = Number(err?.status) || 500;
      sendJson(res, status, { error: err?.message || String(err) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;

  return {
    port: actualPort,
    token,
    server,
    async close() {
      engine.off("update", onEngineUpdate);
      for (const r of sseClients) {
        try {
          r.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
