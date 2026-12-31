import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function readSystemdUnit() {
  try {
    const unit = path.join(os.homedir(), ".config", "systemd", "user", "magpie.service");
    return fs.existsSync(unit) ? fs.readFileSync(unit, "utf8") : "";
  } catch {
    return "";
  }
}

function parseWebPortFromSystemd() {
  const m = readSystemdUnit().match(/--web=(?:[^\s"]*:)?(\d+)/);
  return m ? Number(m[1]) : null;
}

function parseWebKeyFromSystemd() {
  const m = readSystemdUnit().match(/MAGPIE_WEB_KEY=([^\s"\r\n]+)/);
  return m ? m[1].trim() : "";
}

function parseGatewayPort() {
  try {
    const m1 = (process.env.MAGPIE_ADDR || "").match(/:(\d+)$/);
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
  if (!login || !login.on || login.paused || login.signedOut || login.expired) return false;
  if (login.offUntil) {
    const t = Date.parse(login.offUntil);
    if (Number.isFinite(t) && t > Date.now()) return false;
  }
  return !offPickSet.has(String(login.user || "").toLowerCase());
}

export function isQuotaExhausted(account, nowMs = Date.now()) {
  for (const w of account?.quotas || []) {
    if (w?.remaining === null || w?.remaining === undefined || !Number.isFinite(Number(w.remaining))) continue;
    if (Number(w.remaining) > 0) continue;
    const resetMs = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
    if (!Number.isFinite(resetMs) || resetMs > nowMs) return true;
  }
  return false;
}

export function isMagpieQuotaCapError(error) {
  return /usage cap reached|held at the usage cap|allowance used up|usage_limit_reached/i.test(String(error || ""));
}

export class MagpieClient {
  constructor({ getConfig, fetchImpl = globalThis.fetch, quotaCacheTtlMs = 15000 } = {}) {
    this.getConfig = getConfig;
    this.fetch = fetchImpl;
    this.cookie = "";
    this.resolvedUrl = "";
    this.authenticated = false;
    this.authPromise = null;
    this.quotaCacheTtlMs = quotaCacheTtlMs;
    this.quotaCache = null;
    this.quotaPromise = null;
  }

  invalidateAuth() {
    this.cookie = "";
    this.resolvedUrl = "";
    this.authenticated = false;
    this.authPromise = null;
    this.quotaCache = null;
    this.quotaPromise = null;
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
    const setCookies =
      typeof res.headers.getSetCookie === "function"
        ? res.headers.getSetCookie()
        : res.headers.get("set-cookie")
          ? [res.headers.get("set-cookie")]
          : [];
    return setCookies
      .map((sc) => String(sc || "").split(";")[0].trim())
      .filter(Boolean)
      .join("; ");
  }

  async authenticate(force = false) {
    if (!force && this.authenticated && this.resolvedUrl) {
      return { url: this.resolvedUrl, cookie: this.cookie };
    }
    if (!force && this.authPromise) {
      return this.authPromise;
    }

    const task = (async () => {
      const key = this.getWebKey();
      let lastError = null;

      for (const baseUrl of this.getCandidateUrls()) {
        try {
          const authUrl = key ? `${baseUrl}/?k=${encodeURIComponent(key)}` : `${baseUrl}/api/providers`;
          const res = await this.fetch(authUrl, {
            method: "GET",
            redirect: "manual",
            signal: AbortSignal.timeout(4000),
          });

          const cookie = this.extractCookie(res);
          await res.body?.cancel?.().catch(() => {});
          if (cookie) {
            this.resolvedUrl = baseUrl;
            this.cookie = cookie;
            this.authenticated = true;
            return { url: baseUrl, cookie };
          }
          if (res.status === 200 && !key) {
            this.resolvedUrl = baseUrl;
            this.cookie = "";
            this.authenticated = true;
            return { url: baseUrl, cookie: "" };
          }
          lastError = new Error(`${baseUrl} 认证失败 (HTTP ${res.status})`);
        } catch (err) {
          lastError = err;
        }
      }

      throw new Error(
        `无法连接本机 Magpie Web 管理接口${lastError ? `：${lastError.message}` : ""}。请在「高级连接设置」检查 Magpie Web 地址与密钥。`,
      );
    })();

    this.authPromise = task;
    try {
      return await task;
    } finally {
      if (this.authPromise === task) this.authPromise = null;
    }
  }

  async api(method, pathname, { body, retryAuth = true, retryTransient = method === "GET", timeoutMs = 10000 } = {}) {
    const { url, cookie } = await this.authenticate(false);
    const headers = { Accept: "application/json" };
    if (cookie) headers.Cookie = cookie;
    let payload;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }

    let res;
    try {
      res = await this.fetch(`${url}${pathname}`, {
        method,
        headers,
        body: payload,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (retryTransient) {
        this.cookie = "";
        this.resolvedUrl = "";
        this.authenticated = false;
        await new Promise((r) => setTimeout(r, 250));
        return this.api(method, pathname, { body, retryAuth, retryTransient: false, timeoutMs });
      }
      throw err;
    }

    if (res.status === 401 && retryAuth) {
      await res.body?.cancel?.().catch(() => {});
      this.cookie = "";
      this.authenticated = false;
      await this.authenticate(true);
      return this.api(method, pathname, { body, retryAuth: false, retryTransient, timeoutMs });
    }

    if ((res.status === 502 || res.status === 503) && retryTransient) {
      await res.body?.cancel?.().catch(() => {});
      await new Promise((r) => setTimeout(r, 250));
      return this.api(method, pathname, { body, retryAuth, retryTransient: false, timeoutMs });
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

  makeHealth(data, err = null) {
    const hasKey = Boolean(this.getWebKey());
    return err
      ? { ok: false, url: this.resolvedUrl || this.getCandidateUrls()[0] || "", error: err?.message || String(err), hasKey }
      : { ok: true, url: this.resolvedUrl, providerCount: Array.isArray(data?.providers) ? data.providers.length : 0, hasKey };
  }

  async checkHealth() {
    try {
      return this.makeHealth(await this.api("GET", "/api/providers", { timeoutMs: 5000 }));
    } catch (err) {
      return this.makeHealth(null, err);
    }
  }

  async getQuotasMap({ force = false } = {}) {
    if (!force && this.quotaCache && Date.now() - this.quotaCache.at < this.quotaCacheTtlMs) {
      return this.quotaCache.map;
    }
    if (!force && this.quotaPromise) {
      return this.quotaPromise;
    }

    const task = (async () => {
      const map = new Map();
      const ingest = (entry) => {
        if (!entry?.provider || !entry?.user) return;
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
        if (this.quotaCache?.map?.size > 0) {
          return this.quotaCache.map;
        }
        // fallback to local quotas.json on cold start
      }

      try {
        const qFile = path.join(os.homedir(), ".config", "magpie", "quotas.json");
        if (fs.existsSync(qFile)) {
          const raw = JSON.parse(fs.readFileSync(qFile, "utf8"));
          for (const val of Object.values(raw || {})) ingest(val?.quota || val);
        }
      } catch {
        // ignore
      }
      if (map.size === 0 && this.quotaCache?.map?.size > 0) {
        return this.quotaCache.map;
      }
      if (map.size > 0) {
        this.quotaCache = { at: Date.now(), map };
      }
      return map;
    })();

    this.quotaPromise = task;
    try {
      return await task;
    } finally {
      if (this.quotaPromise === task) this.quotaPromise = null;
    }
  }

  parseSubscriptionProviders(data, quotasMap) {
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
      const accounts = logins.map((l) => ({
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
        seen: l.seen || null,
        enabled: isLoginEnabled(l, offPickSet),
        quotas: quotasMap.get(`${p.id}::${String(l.user || "").toLowerCase()}`) || [],
      }));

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

  async getSubscriptionProviders({ forceQuotas = false } = {}) {
    const [data, quotasMap] = await Promise.all([
      this.api("GET", "/api/providers", { timeoutMs: 10000 }),
      this.getQuotasMap({ force: forceQuotas }).catch(() => new Map()),
    ]);
    return this.parseSubscriptionProviders(data, quotasMap);
  }

  async getHealthAndProviders() {
    try {
      const [data, quotasMap] = await Promise.all([
        this.api("GET", "/api/providers", { timeoutMs: 8000 }),
        this.getQuotasMap().catch(() => new Map()),
      ]);
      return {
        health: this.makeHealth(data),
        subscriptionProviders: this.parseSubscriptionProviders(data, quotasMap),
      };
    } catch (err) {
      return {
        health: this.makeHealth(null, err),
        subscriptionProviders: [],
      };
    }
  }

  async disableAccount({ agent, user, hours = 0 }) {
    try {
      return await this.api("POST", "/api/login/off", {
        body: { agent, user, hours: Math.max(0, Math.round(Number(hours) || 0)) },
        timeoutMs: 12000,
      });
    } catch (err) {
      if (err?.status === 400 && /is the only .+ account in use/i.test(String(err?.message || ""))) {
        const friendly = new Error(
          `Magpie 限制：${user} 是当前唯一启用中的账号，无法单独暂停（如需停用全部账号，请到 Magpie「供应商」页停用整个渠道，或先启用其他账号）`,
        );
        friendly.status = 400;
        throw friendly;
      }
      throw err;
    }
  }

  async enableAccount({ agent, user }) {
    return this.api("POST", "/api/login/on", {
      body: { agent, user },
      timeoutMs: 12000,
    });
  }
}
