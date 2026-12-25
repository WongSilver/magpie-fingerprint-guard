import crypto from "node:crypto";

export function signDingTalk(secret, timestamp = Date.now()) {
  const stringToSign = `${timestamp}\n${secret}`;
  const hmac = crypto.createHmac("sha256", secret).update(stringToSign).digest("base64");
  return { timestamp, sign: encodeURIComponent(hmac) };
}

export function signFeishu(secret, timestamp = String(Math.floor(Date.now() / 1000))) {
  const stringToSign = `${timestamp}\n${secret}`;
  const sign = crypto.createHmac("sha256", stringToSign).update("").digest("base64");
  return { timestamp, sign };
}

export function signWebhookBody(secret, rawBody) {
  return "sha256=" + crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
}

function fmtPct(prob) {
  if (prob === null || prob === undefined || !Number.isFinite(Number(prob))) return "-";
  return `${(Number(prob) * 100).toFixed(1)}%`;
}

export function fmtBeijingTime(iso, { dateOnly = false } = {}) {
  try {
    const d = new Date(iso || Date.now());
    const parts = new Intl.DateTimeFormat("zh-CN", {
      timeZone: process.env.MAGPIE_GUARD_TZ || "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).formatToParts(d);
    const get = (t) => parts.find((p) => p.type === t)?.value || "00";
    if (dateOnly) return `${get("year")}-${get("month")}-${get("day")}`;
    return `${get("month")}-${get("day")} ${get("hour")}:${get("minute")}:${get("second")}`;
  } catch {
    return String(iso || "");
  }
}

function stripPrefix(model) {
  const s = String(model || "");
  const i = s.indexOf("/");
  return i >= 0 ? s.slice(i + 1) : s;
}

function escapeHtml(s) {
  return String(s || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function stripMdBold(line) {
  return String(line || "").replaceAll("**", "");
}

export function buildNotificationContent(event) {
  const level = event.level || "critical";
  const timeStr = fmtBeijingTime(event.at);

  if (event.type === "test") {
    const title = "✅ 指纹哨兵通知已连通";
    const lines = [`**状态**：推送通道配置正常`, `**时间**：${timeStr}`];
    return {
      title,
      level: "info",
      lines,
      plainLines: lines.map(stripMdBold),
      markdown: `### ${title}\n\n${lines.map((l) => `- ${l}`).join("\n")}`,
    };
  }

  // 每日极简巡检日报或自定义行消息
  if (event.type === "daily_digest" && Array.isArray(event.customLines)) {
    const title = event.title || "📊 指纹哨兵每日简报";
    const lines = [...event.customLines, `**时间**：${timeStr}`];
    return {
      title,
      level: event.level || "info",
      lines,
      plainLines: lines.map(stripMdBold),
      markdown: `### ${title}\n\n${lines.map((l) => `- ${l}`).join("\n")}`,
    };
  }

  const icon = level === "critical" ? "🚨" : level === "warning" ? "⚠️" : level === "success" ? "✅" : "ℹ️";
  const title = event.title || `${icon} 模型指纹异常`;
  const lines = [];

  // 1. 账号 + 供应商
  const who = event.account
    ? event.providerName && event.providerName !== event.account
      ? `${event.account}（${event.providerName}）`
      : event.account
    : event.providerName || event.provider || "";
  if (who) lines.push(`**账号**：${who}`);

  // 2. 模型结果
  const expected = stripPrefix(event.model);
  if (event.prediction) {
    let confText = fmtPct(event.probability);
    if (event.firstCheck && event.secondCheck) {
      confText = `复测 ${fmtPct(event.firstCheck.probability)} / ${fmtPct(event.secondCheck.probability)}`;
    }
    if (event.type === "recheck_recovered" || event.type === "cooldown_recovered") {
      lines.push(`**结果**：${expected} 已恢复一致（${fmtPct(event.probability)}）`);
    } else {
      lines.push(`**降智**：${expected} → **${event.prediction}**（${confText}）`);
    }
  } else if (expected) {
    lines.push(`**模型**：${expected}`);
  }

  // 3. 处置动作
  if (event.shortAction) {
    lines.push(`**处置**：${event.shortAction}`);
  } else if (event.fuseSummary) {
    lines.push(`**处置**：${event.fuseSummary}`);
  } else if (event.detail) {
    lines.push(`**说明**：${event.detail}`);
  }

  // 3b. 多号并发降智 → 代理/IP 风控提示（仅在触发时附加 1 行）
  if (event.proxyRiskHint) {
    lines.push(`**风控**：${event.proxyRiskHint}`);
  }

  // 4. 北京时间
  lines.push(`**时间**：${timeStr}`);

  return {
    title,
    level,
    lines,
    plainLines: lines.map(stripMdBold),
    markdown: `### ${title}\n\n${lines.map((l) => `- ${l}`).join("\n")}`,
  };
}

export async function sendDingTalk(cfg, event, fetchImpl = globalThis.fetch) {
  if (!cfg?.webhook) throw new Error("钉钉 Webhook URL 未配置");
  let url = cfg.webhook.trim();
  if (cfg.secret) {
    const { timestamp, sign } = signDingTalk(cfg.secret.trim());
    const sep = url.includes("?") ? "&" : "?";
    url = `${url}${sep}timestamp=${timestamp}&sign=${sign}`;
  }

  const content = buildNotificationContent(event);
  const mobiles = String(cfg.atMobiles || "")
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const atText = mobiles.length ? `\n\n${mobiles.map((m) => `@${m}`).join(" ")}` : "";
  const body = {
    msgtype: "markdown",
    markdown: {
      title: content.title,
      text: `${content.markdown}${atText}`,
    },
    at: {
      isAtAll: Boolean(cfg.atAll),
      atMobiles: mobiles,
    },
  };

  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || (data.errcode !== undefined && data.errcode !== 0)) {
    throw new Error(`钉钉推送失败：${data.errmsg || `HTTP ${res.status}`}`);
  }
  return { ok: true, channel: "dingtalk" };
}

export async function sendWeCom(cfg, event, fetchImpl = globalThis.fetch) {
  if (!cfg?.webhook) throw new Error("企业微信 Webhook URL 未配置");
  const content = buildNotificationContent(event);
  const colorTag = content.level === "critical" ? "warning" : content.level === "success" ? "info" : "comment";
  const text = `<font color="${colorTag}">**${content.title}**</font>\n${content.lines.map((l) => `> ${l}`).join("\n")}`;

  const res = await fetchImpl(cfg.webhook.trim(), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      msgtype: "markdown",
      markdown: { content: text },
    }),
    signal: AbortSignal.timeout(12000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || (data.errcode !== undefined && data.errcode !== 0)) {
    throw new Error(`企业微信推送失败：${data.errmsg || `HTTP ${res.status}`}`);
  }
  return { ok: true, channel: "wecom" };
}

export async function sendFeishu(cfg, event, fetchImpl = globalThis.fetch) {
  if (!cfg?.webhook) throw new Error("飞书 Webhook URL 未配置");
  const content = buildNotificationContent(event);
  const template =
    content.level === "critical" ? "red" : content.level === "warning" ? "orange" : content.level === "success" ? "green" : "blue";

  const payload = {
    msg_type: "interactive",
    card: {
      header: {
        template,
        title: { tag: "plain_text", content: content.title },
      },
      elements: [
        {
          tag: "markdown",
          content: content.lines.join("\n"),
        },
      ],
    },
  };

  if (cfg.secret) {
    const { timestamp, sign } = signFeishu(cfg.secret.trim());
    payload.timestamp = timestamp;
    payload.sign = sign;
  }

  const res = await fetchImpl(cfg.webhook.trim(), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(12000),
  });
  const data = await res.json().catch(() => ({}));
  const code = data.code ?? data.StatusCode ?? 0;
  if (!res.ok || code !== 0) {
    throw new Error(`飞书推送失败：${data.msg || data.StatusMessage || `HTTP ${res.status}`}`);
  }
  return { ok: true, channel: "feishu" };
}

export async function sendTelegram(cfg, event, fetchImpl = globalThis.fetch) {
  if (!cfg?.botToken || !cfg?.chatId) throw new Error("Telegram Bot Token 或 Chat ID 未配置");
  const apiBase = (cfg.apiBase || "https://api.telegram.org").replace(/\/+$/, "");
  const url = `${apiBase}/bot${encodeURIComponent(cfg.botToken.trim())}/sendMessage`;
  const content = buildNotificationContent(event);

  const htmlLines = content.lines.map((l) =>
    "• " + escapeHtml(l).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>"),
  );
  const text = `<b>${escapeHtml(content.title)}</b>\n\n${htmlLines.join("\n")}`;

  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: cfg.chatId.trim(),
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    }),
    signal: AbortSignal.timeout(12000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(`Telegram 推送失败：${data.description || `HTTP ${res.status}`}`);
  }
  return { ok: true, channel: "telegram" };
}

export async function sendDiscord(cfg, event, fetchImpl = globalThis.fetch) {
  if (!cfg?.webhook) throw new Error("Discord Webhook URL 未配置");
  const content = buildNotificationContent(event);
  const colorMap = {
    critical: 0xdc2626,
    warning: 0xd97706,
    success: 0x16a34a,
    info: 0x16877d,
  };
  const body = {
    username: "Fingerprint Guard",
    embeds: [
      {
        title: content.title,
        description: content.lines.join("\n"),
        color: colorMap[content.level] ?? 0x16877d,
        timestamp: new Date(event.at || Date.now()).toISOString(),
      },
    ],
  };

  const res = await fetchImpl(cfg.webhook.trim(), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`Discord 推送失败：HTTP ${res.status}${txt ? ` (${txt.slice(0, 100)})` : ""}`);
  }
  return { ok: true, channel: "discord" };
}

export async function sendBark(cfg, event, fetchImpl = globalThis.fetch) {
  if (!cfg?.deviceKey) throw new Error("Bark Device Key 未配置");
  const server = (cfg.server || "https://api.day.app").replace(/\/+$/, "");
  const content = buildNotificationContent(event);

  const res = await fetchImpl(`${server}/push`, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      device_key: cfg.deviceKey.trim(),
      title: content.title,
      body: content.plainLines.join("\n"),
      group: cfg.group || "FingerprintGuard",
      level: content.level === "critical" ? "timeSensitive" : "active",
    }),
    signal: AbortSignal.timeout(12000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || (data.code !== undefined && data.code !== 200)) {
    throw new Error(`Bark 推送失败：${data.message || `HTTP ${res.status}`}`);
  }
  return { ok: true, channel: "bark" };
}

export async function sendGenericWebhook(cfg, event, fetchImpl = globalThis.fetch) {
  if (!cfg?.url) throw new Error("通用 Webhook URL 未配置");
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

  const headers = { "Content-Type": "application/json" };
  if (cfg.headersJson) {
    try {
      const extra = JSON.parse(cfg.headersJson);
      if (extra && typeof extra === "object") {
        for (const [k, v] of Object.entries(extra)) {
          if (typeof k === "string" && v !== undefined && v !== null) {
            headers[k] = String(v);
          }
        }
      }
    } catch (err) {
      throw new Error(`通用 Webhook 自定义 Headers JSON 格式错误：${err.message}`);
    }
  }
  if (cfg.secret) {
    headers["X-Guard-Signature-256"] = signWebhookBody(cfg.secret.trim(), rawBody);
  }

  const res = await fetchImpl(cfg.url.trim(), {
    method: "POST",
    headers,
    body: rawBody,
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`通用 Webhook 推送失败：HTTP ${res.status}${txt ? ` (${txt.slice(0, 120)})` : ""}`);
  }
  return { ok: true, channel: "webhook" };
}

export async function dispatchNotifications(notificationsCfg, event, fetchImpl = globalThis.fetch) {
  const results = [];
  const tasks = [];

  if (notificationsCfg?.dingtalk?.enabled && notificationsCfg.dingtalk.webhook) {
    tasks.push(["dingtalk", () => sendDingTalk(notificationsCfg.dingtalk, event, fetchImpl)]);
  }
  if (notificationsCfg?.wecom?.enabled && notificationsCfg.wecom.webhook) {
    tasks.push(["wecom", () => sendWeCom(notificationsCfg.wecom, event, fetchImpl)]);
  }
  if (notificationsCfg?.feishu?.enabled && notificationsCfg.feishu.webhook) {
    tasks.push(["feishu", () => sendFeishu(notificationsCfg.feishu, event, fetchImpl)]);
  }
  if (notificationsCfg?.telegram?.enabled && notificationsCfg.telegram.botToken && notificationsCfg.telegram.chatId) {
    tasks.push(["telegram", () => sendTelegram(notificationsCfg.telegram, event, fetchImpl)]);
  }
  if (notificationsCfg?.discord?.enabled && notificationsCfg.discord.webhook) {
    tasks.push(["discord", () => sendDiscord(notificationsCfg.discord, event, fetchImpl)]);
  }
  if (notificationsCfg?.bark?.enabled && notificationsCfg.bark.deviceKey) {
    tasks.push(["bark", () => sendBark(notificationsCfg.bark, event, fetchImpl)]);
  }
  if (notificationsCfg?.webhook?.enabled && notificationsCfg.webhook.url) {
    tasks.push(["webhook", () => sendGenericWebhook(notificationsCfg.webhook, event, fetchImpl)]);
  }

  for (const [channel, fn] of tasks) {
    try {
      await fn();
      results.push({ channel, ok: true });
    } catch (err) {
      results.push({ channel, ok: false, error: err?.message || String(err) });
    }
  }
  return results;
}

export async function testNotificationChannel(notificationsCfg, channel, fetchImpl = globalThis.fetch) {
  const event = { type: "test", level: "info", at: new Date().toISOString() };
  switch (channel) {
    case "dingtalk":
      return sendDingTalk(notificationsCfg?.dingtalk, event, fetchImpl);
    case "wecom":
      return sendWeCom(notificationsCfg?.wecom, event, fetchImpl);
    case "feishu":
      return sendFeishu(notificationsCfg?.feishu, event, fetchImpl);
    case "telegram":
      return sendTelegram(notificationsCfg?.telegram, event, fetchImpl);
    case "discord":
      return sendDiscord(notificationsCfg?.discord, event, fetchImpl);
    case "bark":
      return sendBark(notificationsCfg?.bark, event, fetchImpl);
    case "webhook":
      return sendGenericWebhook(notificationsCfg?.webhook, event, fetchImpl);
    default:
      throw new Error(`未知的通知渠道: ${channel}`);
  }
}
