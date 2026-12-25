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

function fmtTime(iso) {
  try {
    const d = new Date(iso || Date.now());
    const parts = new Intl.DateTimeFormat("zh-CN", {
      timeZone: process.env.MAGPIE_GUARD_TZ || "Asia/Shanghai",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).formatToParts(d);
    const get = (t) => parts.find((p) => p.type === t)?.value || "00";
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

export function buildNotificationContent(event) {
  const level = event.level || "critical";
  const timeStr = fmtTime(event.at);

  if (event.type === "test") {
    const title = "✅ 指纹哨兵通知已连通";
    const lines = [`**状态**：推送通道配置正常`, `**时间**：${timeStr}`];
    return { title, level: "info", lines, markdown: `### ${title}\n\n${lines.map((l) => `- ${l}`).join("\n")}` };
  }

  const icon = level === "critical" ? "🚨" : level === "warning" ? "⚠️" : level === "success" ? "✅" : "ℹ️";
  const title = event.title || `${icon} 模型指纹异常`;
  const lines = [];

  // 1. 账号 + 供应商合并为一行
  const who = event.account
    ? event.providerName && event.providerName !== event.account
      ? `${event.account}（${event.providerName}）`
      : event.account
    : event.providerName || event.provider || "";
  if (who) lines.push(`**账号**：${who}`);

  // 2. 检测结果合并为一行：预期 -> 实际（置信度 / 两次复测置信度）
  const expected = stripPrefix(event.model);
  if (event.prediction) {
    let confText = fmtPct(event.probability);
    if (event.firstCheck && event.secondCheck) {
      confText = `复测 ${fmtPct(event.firstCheck.probability)} / ${fmtPct(event.secondCheck.probability)}`;
    }
    if (event.type === "recheck_recovered") {
      lines.push(`**结果**：${expected} 恢复一致（${fmtPct(event.probability)}）`);
    } else {
      lines.push(`**降智**：${expected} → **${event.prediction}**（${confText}）`);
    }
  } else if (expected) {
    lines.push(`**模型**：${expected}`);
  }

  // 3. 处置动作（简短直白）
  if (event.shortAction) {
    lines.push(`**处置**：${event.shortAction}`);
  } else if (event.fuseSummary) {
    lines.push(`**处置**：${event.fuseSummary}`);
  } else if (event.detail) {
    lines.push(`**说明**：${event.detail}`);
  }

  // 4. 北京时间
  lines.push(`**时间**：${timeStr}`);

  return {
    title,
    level,
    lines,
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
    case "webhook":
      return sendGenericWebhook(notificationsCfg?.webhook, event, fetchImpl);
    default:
      throw new Error(`未知的通知渠道: ${channel}`);
  }
}
