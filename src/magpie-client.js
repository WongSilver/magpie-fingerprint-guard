import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function parseWebPortFromSystemd() {
  try {
    const unit = path.join(os.homedir(), ".config", "systemd", "user", "magpie.service");
    if (!fs.existsSync(unit)) return null;
    const text = fs.readFileSync(unit, "utf8");
    const m = text.match(/--web=(?:[^\s"]*:)?(\d+)/);
    if (m) return Number(m[1]);
  } catch {
    // ignore
  }
  return null;
}

function parseWebKeyFromSystemd() {
  try {
    const unit = path.join(os.homedir(), ".config", "systemd", "user", "magpie.service");
    if (!fs.existsSync(unit)) return "";
    const text = fs.readFileSync(unit, "utf8");
    const m = text.match(/MAGPIE_WEB_KEY=([^\s"\r\n]+)/);
    if (m) return m[1].trim();
  } catch {
    // ignore
  }
  return "";
}

function parseGatewayPort() {
  try {
    const envAddr = process.env.MAGPIE_ADDR || "";
    const m1 = envAddr.match(/:(\d+)$/);
    if (m1) return Number(m1[1]);
    const gwFile = path.join(os.homedir(), ".config", "magpie", "gateway.json");
    if (fs.existsSync(gwFile)) {
      const gw = JSON.parse(fs.readFileSync(gwFile, "utf8"));
      const m2 = String(gw.addr || "").match(/:(\d+)$/);
      if (m2) return Number(m2[1]);
    }
  } catch {
    // ignore
  }
  return null;
}

export function isLoginEnabled(login, offPickSet = new Set()) {
  if (!login) return false;
  if (!login.on) return false;
  if (login.paused) return false;
  if (login.signedOut || login.expired) return false;
  if (login.offUntil) {
    const t = Date.parse(login.offUntil);
    if (Number.isFinite(t) && t > Date.now()) return false;
  }
  if (offPickSet.has(String(login.user || "").toLowerCase())) return false;
  return true;
}

export class MagpieClient {
  constructor({ getConfig, fetchImpl = globalThis.fetch, quotaCacheTtlMs = 15000 } = {}) {
    this.getConfig = getConfig;
    this.fetch = fetchImpl;
    this.cookie = "";
    this.resolvedUrl = "";
    this.quotaCacheTtlMs = quotaCacheTtlMs;
    this.quotaCache = null; // { at, map }
  }

  getWebKey() {
    const cfg = this.getConfig?.();
    return (
      cfg?.connection?.magpieWebKey ||
      process.env.MAGPIE_WEB_KEY ||
      parseWebKeyFromSystemd() ||
      ""
    ).trim();
  }

  getCandidateUrls() {
    const cfg = this.getConfig?.();
    const list = [];
    const add = (u) => {
      if (!u) return;
      const clean = u.replace(/\/+$/, "");
      if (!list.includes(clean)) list.push(clean);
    };

    if (cfg?.connection?.magpieWebUrl) {
      add(cfg.connection.magpieWebUrl);
      return list;
    }

    if (this.resolvedUrl) add(this.resolvedUrl);

    if (process.env.MAGPIE_WEB_URL && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):/i.test(process.env.MAGPIE_WEB_URL)) {
      add(process.env.MAGPIE_WEB_URL);
    }

    const systemdPort = parseWebPortFromSystemd();
    if (systemdPort) add(`http://127.0.0.1:${systemdPort}`);

    const gwPort = parseGatewayPort();
    if (gwPort && gwPort > 1) add(`http://127.0.0.1:${gwPort - 1}`);

    add("http://127.0.0.1:3430");
    add("http://127.0.0.1:20800");
    return list;
  }

  extractCookie(res) {
    // Bun/Node Fetch getSetCookie() 或 header set-cookie
    const setCookies =
      typeof res.headers.getSetCookie === "function"
        ? res.headers.getSetCookie()
        : res.headers.get("set-cookie")
          ? [res.headers.get("set-cookie")]
          : [];
    const parts = [];
    for (const sc of setCookies) {
      const kv = String(sc || "").split(";")[0].trim();
      if (kv) parts.push(kv);
    }
    return parts.join("; ");
  }

  async authenticate(force = false) {
    if (!force && this.cookie && this.resolvedUrl) {
      return { url: this.resolvedUrl, cookie: this.cookie };
    }

    const key = this.getWebKey();
    const candidates = this.getCandidateUrls();
    let lastError = null;

    for (const baseUrl of candidates) {
      try {
        const authUrl = key ? `${baseUrl}/?k=${encodeURIComponent(key)}` : `${baseUrl}/api/providers`;
        const res = await this.fetch(authUrl, {
          method: "GET",
          redirect: "manual",
          signal: AbortSignal.timeout(4000),
        });

        const cookie = this.extractCookie(res);
        if (cookie) {
          this.resolvedUrl = baseUrl;
          this.cookie = cookie;
          return { url: baseUrl, cookie };
        }

        // 无密钥本地模式（或直接 200）
        if (res.status === 200 && !key) {
          this.resolvedUrl = baseUrl;
          this.cookie = "";
          return { url: baseUrl, cookie: "" };
        }
        lastError = new Error(`${baseUrl} 认证失败 (HTTP ${res.status})`);
      } catch (err) {
        lastError = err;
      }
    }

    throw new Error(
      `无法连接本机 Magpie Web 管理接口${lastError ? `：${lastError.message}` : ""}。请在「连接设置」检查 Magpie Web 地址与密钥。`,
    );
  }

  async api(method, pathname, { body, retryAuth = true, timeoutMs = 10000 } = {}) {
    const { url, cookie } = await this.authenticate(false);
    const headers = { Accept: "application/json" };
    if (cookie) headers.Cookie = cookie;
    let payload;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }

    const res = await this.fetch(`${url}${pathname}`, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status === 401 && retryAuth) {
      this.cookie = "";
      return this.api(method, pathname, { body, retryAuth: false, timeoutMs });
    }

    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }

    if (!res.ok) {
      const err = new Error(json?.error || `Magpie API ${method} ${pathname} HTTP ${res.status}`);
      err.status = res.status;
      err.body = json;
      throw err;
    }
    return json;
  }

  async checkHealth() {
    try {
      const data = await this.api("GET", "/api/providers", { timeoutMs: 5000 });
      const providers = Array.isArray(data?.providers) ? data.providers : [];
      return {
        ok: true,
        url: this.resolvedUrl,
        providerCount: providers.length,
        hasKey: Boolean(this.getWebKey()),
      };
    } catch (err) {
      return {
        ok: false,
        url: this.resolvedUrl || this.getCandidateUrls()[0] || "",
        error: err?.message || String(err),
        hasKey: Boolean(this.getWebKey()),
      };
    }
  }

  /**
   * 读取各订阅账号的额度窗口（优先从 Magpie Web /api/usage/quotas，失败回退 ~/.config/magpie/quotas.json）
   * 返回 Map<`${provider}::${userLower}`, Array<{ name, used, remaining, resetsAt }>>
   */
  async getQuotasMap({ force = false } = {}) {
    if (!force && this.quotaCache && Date.now() - this.quotaCache.at < this.quotaCacheTtlMs) {
      return this.quotaCache.map;
    }
    const map = new Map();
    const ingest = (entry) => {
      if (!entry || !entry.provider || !entry.user) return;
      const key = `${entry.provider}::${String(entry.user).toLowerCase()}`;
      const windows = (entry.windows || []).map((w) => {
        const used = Number.isFinite(Number(w.used)) ? Number(w.used) : null;
        const remaining = Number.isFinite(Number(w.remaining))
          ? Number(w.remaining)
          : used !== null
            ? Math.max(0, 100 - used)
            : null;
        return {
          name: w.name || "",
          used: used !== null ? Math.round(used) : null,
          remaining: remaining !== null ? Math.round(remaining) : null,
          resetsAt: w.resetsAt || null,
        };
      });
      if (windows.length > 0) map.set(key, windows);
    };

    try {
      const data = await this.api("GET", "/api/usage/quotas", { timeoutMs: 8000 });
      const items = Array.isArray(data) ? data : Array.isArray(data?.quotas) ? data.quotas : [];
      for (const item of items) ingest(item?.quota || item);
      if (map.size > 0) {
        this.quotaCache = { at: Date.now(), map };
        return map;
      }
    } catch {
      // fallback to local quotas.json
    }

    try {
      const qFile = path.join(os.homedir(), ".config", "magpie", "quotas.json");
      if (fs.existsSync(qFile)) {
        const raw = JSON.parse(fs.readFileSync(qFile, "utf8"));
        for (const val of Object.values(raw || {})) {
          ingest(val?.quota || val);
        }
      }
    } catch {
      // ignore
    }
    this.quotaCache = { at: Date.now(), map };
    return map;
  }

  /**
   * 获取指定供应商的 /api/served/stats 统计
   */
  async getServedStats(provider) {
    return this.api("POST", "/api/served/stats", {
      body: { provider },
      timeoutMs: 8000,
    });
  }

  /**
   * 获取所有带订阅账号的供应商及账号启停状态（附带剩余额度）
   */
  async getSubscriptionProviders() {
    const [data, quotasMap] = await Promise.all([
      this.api("GET", "/api/providers", { timeoutMs: 10000 }),
      this.getQuotasMap().catch(() => new Map()),
    ]);
    const list = [];
    for (const p of data?.providers || []) {
      const logins = p?.account?.logins;
      if (!Array.isArray(logins) || logins.length === 0) continue;

      const offPickSet = new Set(
        (p.testPicks || [])
          .filter((x) => String(x?.note || "").toLowerCase() === "off")
          .map((x) => String(x.id || "").toLowerCase()),
      );

      const agent = p.account.agent || p.id;
      const accounts = logins.map((l) => {
        const enabled = isLoginEnabled(l, offPickSet);
        const qKey = `${p.id}::${String(l.user || "").toLowerCase()}`;
        return {
          provider: p.id,
          providerName: p.name || p.id,
          agent,
          user: l.user,
          plan: l.plan || "",
          active: Boolean(l.active),
          on: Boolean(l.on),
          paused: Boolean(l.paused),
          offUntil: l.offUntil || null,
          until: l.until || null,
          enabled,
          quotas: quotasMap.get(qKey) || [],
        };
      });

      list.push({
        id: p.id,
        name: p.name || p.id,
        agent,
        chosenModels: Array.isArray(p.chosen) ? p.chosen : [],
        accounts,
      });
    }
    return list;
  }

  /**
   * 停用/熔断指定订阅账号
   * @param {object} params
   * @param {string} params.agent - 例如 "codex", "claude"
   * @param {string} params.user - 账号邮箱/标识
   * @param {number} params.hours - 0 = 停用直到手动恢复；>0 = 停用 N 小时自动恢复
   */
  async disableAccount({ agent, user, hours = 0 }) {
    return this.api("POST", "/api/login/off", {
      body: { agent, user, hours: Math.max(0, Math.round(Number(hours) || 0)) },
      timeoutMs: 12000,
    });
  }

  /**
   * 恢复/启用指定订阅账号
   */
  async enableAccount({ agent, user }) {
    return this.api("POST", "/api/login/on", {
      body: { agent, user },
      timeoutMs: 12000,
    });
  }
}
