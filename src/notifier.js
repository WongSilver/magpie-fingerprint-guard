import crypto from "node:crypto";
import { stripProviderPrefix } from "./config.js";

export const NOTIFICATION_CHANNELS = ["dingtalk", "wecom", "feishu", "telegram", "discord", "bark", "webhook"];

export function signDingTalk(secret, timestamp = Date.now()) {
  const hmac = crypto.createHmac("sha256", secret).update(`${timestamp}\n${secret}`).digest("base64");
  return { timestamp, sign: encodeURIComponent(hmac) };
}

export function signFeishu(secret, timestamp = String(Math.floor(Date.now() / 1000))) {
  const sign = crypto.createHmac("sha256", `${timestamp}\n${secret}`).update("").digest("base64");
  return { timestamp, sign };
}

export function signWebhookBody(secret, rawBody) {
  return "sha256=" + crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
}

function fmtPct(prob) {
  if (prob === null || prob === undefined || !Number.isFinite(Number(prob))) return "-";
  const pct = Number(prob) * 100;
  return `${pct.toFixed(1).replace(/\.0$/, "")}%`;
}

export function fmtBeijingTime(iso, { dateOnly = false } = {}) {
  try {
    const parts = new Intl.DateTimeFormat("zh-CN", {
      timeZone: process.env.MAGPIE_GUARD_TZ || "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      hourCycle: "h23",
    }).formatToParts(new Date(iso || Date.now()));
    const get = (t) => parts.find((p) => p.type === t)?.value || "00";
    const hourNum = Number(get("hour"));
    const hour = Number.isFinite(hourNum) ? String(hourNum % 24).padStart(2, "0") : get("hour");
    return dateOnly
      ? `${get("year")}-${get("month")}-${get("day")}`
      : `${get("month")}-${get("day")} ${hour}:${get("minute")}`;
  } catch {
    return String(iso || "");
  }
}

function escapeHtml(s) {
  return String(s || "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function stripMdBold(line) {
  return String(line || "").replaceAll("**", "");
}

function assertHttpUrl(raw, label) {
  const s = String(raw || "").trim();
  if (!s) throw new Error(`${label}未配置`);
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`${label}格式无效（请填写完整的 http:// 或 https:// 地址）`);
  }
  if (!["http:", "https:"].includes(u.protocol)) {
    throw new Error(`${label}必须以 http:// 或 https:// 开头`);
  }
  return s;
}

async function postJson(url, payload, { headers = {}, fetchImpl = globalThis.fetch, retries = 2 } = {}) {
  const rawBody = typeof payload === "string" ? payload : JSON.stringify(payload);
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, attempt === 1 ? 500 : 1500));
    }
    let res;
    try {
      res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
        body: rawBody,
        signal: AbortSignal.timeout(12000),
      });
    } catch (err) {
      lastErr = err;
      if (attempt < retries) continue;
      throw new Error(`网络请求失败（已重试 ${retries} 次）：${err?.message || err}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      await res.body?.cancel?.().catch(() => {});
      continue;
    }
    const text = await res.text().catch(() => "");
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = {};
    }
    return { res, data, text };
  }
  throw lastErr || new Error("网络请求失败");
}

function renderMarkdown(title, lines) {
  return `#### ${title}\n\n${lines.join("  \n")}`;
}

export function buildNotificationContent(event) {
  const level = event.level || "critical";
  const timeStr = fmtBeijingTime(event.at);

  if (event.type === "test") {
    const title = "✅ 指纹哨兵通知已连通";
    const lines = [`**状态**：推送配置正常`, `**时间**：${timeStr}`];
    return { title, level: "info", lines, plainLines: lines.map(stripMdBold), markdown: renderMarkdown(title, lines) };
  }

  if (event.type === "daily_digest" && Array.isArray(event.customLines)) {
    const title = event.title || "📊 每日巡检简报";
    const lines = [...event.customLines, `**时间**：${timeStr}`];
    return { title, level: event.level || "info", lines, plainLines: lines.map(stripMdBold), markdown: renderMarkdown(title, lines) };
  }

  if (Array.isArray(event.batchItems) && event.batchItems.length > 0) {
    const icon = level === "critical" ? "🚨" : level === "warning" ? "⚠️" : level === "success" ? "✅" : "ℹ️";
    const title = event.title || `${icon} 本轮巡检告警汇总`;
    const lines = [];
    event.batchItems.forEach((it, idx) => {
      const who = it.account || it.providerName || it.provider || "-";
      const expected = stripProviderPrefix(it.model);
      lines.push(`**${idx + 1}. ${who}**`);
      if (it.prediction) {
        if (it.type === "recheck_recovered" || it.type === "cooldown_recovered") {
          lines.push(`${expected}（一致 ${fmtPct(it.probability)}）`);
        } else {
          const conf =
            it.firstCheck && it.secondCheck
              ? `${fmtPct(it.firstCheck.probability)}/${fmtPct(it.secondCheck.probability)}`
              : fmtPct(it.probability);
          const act = it.shortAction ? ` · ${it.shortAction}` : "";
          lines.push(`${expected} → **${it.prediction}** (${conf})${act}`);
        }
      } else {
        const reason = it.shortAction || it.detail || "";
        lines.push(`${expected}${reason ? ` · ${reason}` : ""}`);
      }
    });
    if (event.poolSummary) lines.push(`**池内**：${event.poolSummary}`);
    if (event.proxyRiskHint) lines.push(`**风控**：${event.proxyRiskHint}`);
    lines.push(`**时间**：${timeStr}`);
    return {
      title,
      level,
      lines,
      plainLines: lines.map(stripMdBold),
      markdown: renderMarkdown(title, lines),
    };
  }

  const icon = level === "critical" ? "🚨" : level === "warning" ? "⚠️" : level === "success" ? "✅" : "ℹ️";
  const title = event.title || `${icon} 模型指纹异常`;
  const lines = [];

  const who = event.account || event.providerName || event.provider || "";
  if (who) lines.push(`**账号**：${who}`);

  const expected = stripProviderPrefix(event.model);
  if (event.prediction) {
    if (event.type === "recheck_recovered" || event.type === "cooldown_recovered") {
      lines.push(`**模型**：${expected}（一致 ${fmtPct(event.probability)}）`);
    } else {
      lines.push(`**模型**：${expected} → **${event.prediction}**`);
      const confText =
        event.firstCheck && event.secondCheck
          ? `${fmtPct(event.firstCheck.probability)} / ${fmtPct(event.secondCheck.probability)}`
          : fmtPct(event.probability);
      lines.push(`**置信**：${confText}`);
    }
  } else if (expected) {
    lines.push(`**模型**：${expected}`);
  }

  if (event.shortAction) lines.push(`**处置**：${event.shortAction}`);
  else if (event.fuseSummary) lines.push(`**处置**：${event.fuseSummary}`);
  else if (event.detail) lines.push(`**说明**：${event.detail}`);

  if (event.proxyRiskHint) lines.push(`**风控**：${event.proxyRiskHint}`);
  lines.push(`**时间**：${timeStr}`);

  return {
    title,
    level,
    lines,
    plainLines: lines.map(stripMdBold),
    markdown: renderMarkdown(title, lines),
  };
}

export async function sendDingTalk(cfg, event, fetchImpl = globalThis.fetch) {
  let url = assertHttpUrl(cfg?.webhook, "钉钉 Webhook URL");
  if (cfg.secret) {
    const { timestamp, sign } = signDingTalk(cfg.secret.trim());
    url = `${url}${url.includes("?") ? "&" : "?"}timestamp=${timestamp}&sign=${sign}`;
  }

  const content = buildNotificationContent(event);
  const mobiles = String(cfg.atMobiles || "").split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
  const atText = mobiles.length ? `\n\n${mobiles.map((m) => `@${m}`).join(" ")}` : "";

  const { res, data } = await postJson(
    url,
    {
      msgtype: "markdown",
      markdown: { title: content.title, text: `${content.markdown}${atText}` },
      at: { isAtAll: Boolean(cfg.atAll), atMobiles: mobiles },
    },
    { fetchImpl },
  );
  if (!res.ok || (data.errcode !== undefined && data.errcode !== 0)) {
    throw new Error(`钉钉推送失败：${data.errmsg || `HTTP ${res.status}`}`);
  }
  return { ok: true, channel: "dingtalk" };
}

export async function sendWeCom(cfg, event, fetchImpl = globalThis.fetch) {
  const url = assertHttpUrl(cfg?.webhook, "企业微信 Webhook URL");
  const content = buildNotificationContent(event);
  const colorTag = content.level === "critical" ? "warning" : content.level === "success" ? "info" : "comment";
  const text = `<font color="${colorTag}">**${content.title}**</font>\n${content.lines.map((l) => `> ${l}`).join("\n")}`;

  const { res, data } = await postJson(url, { msgtype: "markdown", markdown: { content: text } }, { fetchImpl });
  if (!res.ok || (data.errcode !== undefined && data.errcode !== 0)) {
    throw new Error(`企业微信推送失败：${data.errmsg || `HTTP ${res.status}`}`);
  }
  return { ok: true, channel: "wecom" };
}

export async function sendFeishu(cfg, event, fetchImpl = globalThis.fetch) {
  const url = assertHttpUrl(cfg?.webhook, "飞书 Webhook URL");
  const content = buildNotificationContent(event);
  const template =
    content.level === "critical" ? "red" : content.level === "warning" ? "orange" : content.level === "success" ? "green" : "blue";

  const payload = {
    msg_type: "interactive",
    card: {
      header: { template, title: { tag: "plain_text", content: content.title } },
      elements: [{ tag: "markdown", content: content.lines.join("\n") }],
    },
  };
  if (cfg.secret) {
    Object.assign(payload, signFeishu(cfg.secret.trim()));
  }

  const { res, data } = await postJson(url, payload, { fetchImpl });
  const code = data.code ?? data.StatusCode ?? 0;
  if (!res.ok || code !== 0) {
    throw new Error(`飞书推送失败：${data.msg || data.StatusMessage || `HTTP ${res.status}`}`);
  }
  return { ok: true, channel: "feishu" };
}

export async function sendTelegram(cfg, event, fetchImpl = globalThis.fetch) {
  if (!cfg?.botToken || !cfg?.chatId) throw new Error("Telegram Bot Token 或 Chat ID 未配置");
  const apiBase = assertHttpUrl(cfg.apiBase || "https://api.telegram.org", "Telegram API 地址").replace(/\/+$/, "");
  const url = `${apiBase}/bot${encodeURIComponent(cfg.botToken.trim())}/sendMessage`;
  const content = buildNotificationContent(event);
  const htmlLines = content.lines.map((l) => "• " + escapeHtml(l).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>"));

  const { res, data } = await postJson(
    url,
    {
      chat_id: cfg.chatId.trim(),
      text: `<b>${escapeHtml(content.title)}</b>\n\n${htmlLines.join("\n")}`,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    },
    { fetchImpl },
  );
  if (!res.ok || data.ok === false) {
    throw new Error(`Telegram 推送失败：${data.description || `HTTP ${res.status}`}`);
  }
  return { ok: true, channel: "telegram" };
}

export async function sendDiscord(cfg, event, fetchImpl = globalThis.fetch) {
  const url = assertHttpUrl(cfg?.webhook, "Discord Webhook URL");
  const content = buildNotificationContent(event);
  const colorMap = { critical: 0xdc2626, warning: 0xd97706, success: 0x16a34a, info: 0x16877d };

  const { res, text } = await postJson(
    url,
    {
      username: "Fingerprint Guard",
      embeds: [{
        title: content.title,
        description: content.lines.join("\n"),
        color: colorMap[content.level] ?? 0x16877d,
        timestamp: new Date(event.at || Date.now()).toISOString(),
      }],
    },
    { fetchImpl },
  );
  if (!res.ok) {
    throw new Error(`Discord 推送失败：HTTP ${res.status}${text ? ` (${text.slice(0, 100)})` : ""}`);
  }
  return { ok: true, channel: "discord" };
}

export async function sendBark(cfg, event, fetchImpl = globalThis.fetch) {
  if (!cfg?.deviceKey) throw new Error("Bark Device Key 未配置");
  const server = assertHttpUrl(cfg.server || "https://api.day.app", "Bark 服务器地址").replace(/\/+$/, "");
  const content = buildNotificationContent(event);

  const { res, data } = await postJson(
    `${server}/push`,
    {
      device_key: cfg.deviceKey.trim(),
      title: content.title,
      body: content.plainLines.join("\n"),
      group: cfg.group || "FingerprintGuard",
      level: content.level === "critical" ? "timeSensitive" : "active",
    },
    { fetchImpl },
  );
  if (!res.ok || (data.code !== undefined && data.code !== 200)) {
    throw new Error(`Bark 推送失败：${data.message || `HTTP ${res.status}`}`);
  }
  return { ok: true, channel: "bark" };
}

export async function sendGenericWebhook(cfg, event, fetchImpl = globalThis.fetch) {
  const url = assertHttpUrl(cfg?.url, "通用 Webhook URL");
  const content = buildNotificationContent(event);
  const rawBody = JSON.stringify({
    source: "magpie-fingerprint-guard",
    event: event.type || "alert",
    level: content.level,
    title: content.title,
    markdown: content.markdown,
    data: event,
    timestamp: new Date().toISOString(),
  });

  const headers = {};
  if (cfg.headersJson) {
    try {
      const extra = JSON.parse(cfg.headersJson);
      if (!extra || typeof extra !== "object" || Array.isArray(extra)) {
        throw new Error("必须为 JSON 对象（例如 {\"Authorization\":\"Bearer xxx\"}）");
      }
      for (const [k, v] of Object.entries(extra)) {
        if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
        if (typeof k === "string" && k.trim() && v !== undefined && v !== null) headers[k] = String(v);
      }
    } catch (err) {
      throw new Error(`通用 Webhook 自定义 Headers JSON 格式错误：${err.message}`);
    }
  }
  if (cfg.secret) {
    headers["X-Guard-Signature-256"] = signWebhookBody(cfg.secret.trim(), rawBody);
  }

  const { res, text } = await postJson(url, rawBody, { headers, fetchImpl });
  if (!res.ok) {
    throw new Error(`通用 Webhook 推送失败：HTTP ${res.status}${text ? ` (${text.slice(0, 120)})` : ""}`);
  }
  return { ok: true, channel: "webhook" };
}

const CHANNEL_SENDERS = {
  dingtalk: { ready: (c) => Boolean(c?.webhook), send: sendDingTalk },
  wecom: { ready: (c) => Boolean(c?.webhook), send: sendWeCom },
  feishu: { ready: (c) => Boolean(c?.webhook), send: sendFeishu },
  telegram: { ready: (c) => Boolean(c?.botToken && c?.chatId), send: sendTelegram },
  discord: { ready: (c) => Boolean(c?.webhook), send: sendDiscord },
  bark: { ready: (c) => Boolean(c?.deviceKey), send: sendBark },
  webhook: { ready: (c) => Boolean(c?.url), send: sendGenericWebhook },
};

export async function dispatchNotifications(notificationsCfg, event, fetchImpl = globalThis.fetch) {
  const jobs = [];
  for (const channel of NOTIFICATION_CHANNELS) {
    const chCfg = notificationsCfg?.[channel];
    const handler = CHANNEL_SENDERS[channel];
    if (!chCfg?.enabled || !handler.ready(chCfg)) continue;
    jobs.push(
      handler
        .send(chCfg, event, fetchImpl)
        .then(() => ({ channel, ok: true }))
        .catch((err) => ({ channel, ok: false, error: err?.message || String(err) })),
    );
  }
  return Promise.all(jobs);
}

export async function testNotificationChannel(notificationsCfg, channel, fetchImpl = globalThis.fetch) {
  const handler = Object.hasOwn(CHANNEL_SENDERS, channel) ? CHANNEL_SENDERS[channel] : null;
  if (!handler) throw new Error(`未知的通知渠道: ${channel}`);
  return handler.send(notificationsCfg?.[channel], { type: "test", level: "info", at: new Date().toISOString() }, fetchImpl);
}
