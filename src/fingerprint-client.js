import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_FINGERPRINT_PORT } from "./config.js";

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Aborted"));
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

export function discoverFingerprintUrl(configuredUrl, fallbackPort) {
  if (configuredUrl) return configuredUrl.replace(/\/+$/, "");
  if (process.env.MAGPIE_FINGERPRINT_URL) return process.env.MAGPIE_FINGERPRINT_URL.replace(/\/+$/, "");

  // 尝试从 ~/.config/magpie/plugins.json 读取已安装指纹插件的自定义端口
  try {
    const pluginsFile = path.join(os.homedir(), ".config", "magpie", "plugins.json");
    if (fs.existsSync(pluginsFile)) {
      const data = JSON.parse(fs.readFileSync(pluginsFile, "utf8"));
      const fp = (data.plugins || []).find((p) => String(p.spec || "").includes("page-fingerprint"));
      const pPort = Number(fp?.options?.port);
      if (Number.isInteger(pPort) && pPort > 0 && pPort <= 65535) {
        return `http://127.0.0.1:${pPort}`;
      }
    }
  } catch {
    // ignore and use default
  }

  const port = Number(fallbackPort) || DEFAULT_FINGERPRINT_PORT;
  return `http://127.0.0.1:${port}`;
}

export class FingerprintPluginClient {
  constructor({ getConfig, defaultPort = DEFAULT_FINGERPRINT_PORT, fetchImpl = globalThis.fetch } = {}) {
    this.getConfig = getConfig;
    this.defaultPort = defaultPort;
    this.fetch = fetchImpl;
    this.cachedToken = null;
    this.cachedUrl = null;
  }

  getBaseUrl() {
    const cfg = this.getConfig?.();
    return discoverFingerprintUrl(cfg?.connection?.fingerprintUrl, this.defaultPort);
  }

  async fetchToken(forceRefresh = false) {
    const baseUrl = this.getBaseUrl();
    if (!forceRefresh && this.cachedToken && this.cachedUrl === baseUrl) {
      return this.cachedToken;
    }

    const res = await this.fetch(`${baseUrl}/`, {
      method: "GET",
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      throw new Error(`无法连接已安装的模型指纹插件 (${baseUrl})：HTTP ${res.status}`);
    }
    const html = await res.text();
    const match = html.match(/window\.__FINGERPRINT__\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/);
    if (!match) {
      throw new Error(`模型指纹插件页面 (${baseUrl}) 未找到认证信息，请确认已启用 @magpie-community/page-fingerprint`);
    }
    const parsed = JSON.parse(match[1]);
    if (!parsed?.token) {
      throw new Error(`模型指纹插件 (${baseUrl}) 未返回有效 token`);
    }
    this.cachedToken = parsed.token;
    this.cachedUrl = baseUrl;
    return this.cachedToken;
  }

  async request(method, pathname, { body, timeoutMs = 20000, retryAuth = true } = {}) {
    const baseUrl = this.getBaseUrl();
    const token = await this.fetchToken(false);
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    };
    let payload;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }

    const res = await this.fetch(`${baseUrl}${pathname}`, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status === 401 && retryAuth) {
      this.cachedToken = null;
      return this.request(method, pathname, { body, timeoutMs, retryAuth: false });
    }

    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }

    if (!res.ok) {
      const err = new Error(json?.error || `Fingerprint API ${method} ${pathname} HTTP ${res.status}`);
      err.status = res.status;
      err.body = json;
      throw err;
    }
    return json;
  }

  async checkHealth() {
    const baseUrl = this.getBaseUrl();
    try {
      const res = await this.fetch(`${baseUrl}/_fingerprint/health`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) {
        return { ok: false, url: baseUrl, error: `HTTP ${res.status}` };
      }
      const health = await res.json();
      const boot = await this.request("GET", "/api/bootstrap", { timeoutMs: 8000 });
      return {
        ok: true,
        url: baseUrl,
        version: boot?.version || health?.version || "unknown",
        bankBuiltAt: boot?.bank?.builtAt || null,
        jobsCount: Array.isArray(boot?.jobs) ? boot.jobs.length : 0,
        gatewayReachable: Boolean(boot?.gateway?.reachable),
      };
    } catch (err) {
      return {
        ok: false,
        url: baseUrl,
        error: err?.message || String(err),
      };
    }
  }

  async getModelsAndAccounts() {
    return this.request("GET", "/api/models", { timeoutMs: 12000 });
  }

  async listJobs() {
    return this.request("GET", "/api/jobs", { timeoutMs: 12000 });
  }

  async getJob(jobId) {
    return this.request("GET", `/api/jobs/${encodeURIComponent(jobId)}`, { timeoutMs: 12000 });
  }

  async deleteJob(jobId) {
    return this.request("DELETE", `/api/jobs/${encodeURIComponent(jobId)}`, { timeoutMs: 10000 });
  }

  /**
   * 滚动清理 page-fingerprint 插件历史记录，避免触及 200 条硬上限。
   * 优先删除哨兵发起且结果为正常(ok)的最老记录；尽量保留异常降智证据和用户手动检测记录。
   */
  async cleanupHistory({ maxKeep = 120, stateStore, forceFreeSlots = 0 } = {}) {
    const jobs = await this.listJobs();
    if (!Array.isArray(jobs)) return { deleted: 0, total: 0 };

    const targetLimit = forceFreeSlots > 0 ? Math.min(maxKeep, Math.max(10, jobs.length - forceFreeSlots)) : maxKeep;
    if (jobs.length <= targetLimit) {
      return { deleted: 0, total: jobs.length };
    }

    const needDelete = jobs.length - targetLimit;
    const managed = stateStore?.state?.managedJobs || {};
    const finished = jobs.filter((j) => !["queued", "running"].includes(j.state));

    // 按时间从旧到新排序
    finished.sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));

    // 优先级队列：
    // 1. 哨兵发起且判定为正常的旧记录
    // 2. 哨兵发起且为 error/uncertain 的旧记录
    // 3. 当总数非常接近 200（>175）或强制腾空间时，才清理最老的非异常记录
    // 4. 仅在被迫腾出空间且无其他可删时，才删最老的已完成记录
    const bucket1 = [];
    const bucket2 = [];
    const bucket3 = [];
    const bucket4 = [];

    for (const j of finished) {
      const m = managed[j.id];
      if (m?.outcome === "ok") {
        bucket1.push(j);
      } else if (m && m.outcome !== "degraded") {
        bucket2.push(j);
      } else if (m?.outcome === "degraded") {
        bucket4.push(j);
      } else {
        bucket3.push(j);
      }
    }

    const candidates = [...bucket1, ...bucket2];
    if (jobs.length >= 175 || forceFreeSlots > 0) {
      candidates.push(...bucket3);
    }
    if (jobs.length >= 190 || forceFreeSlots > 0) {
      candidates.push(...bucket4);
    }

    let deleted = 0;
    for (const job of candidates) {
      if (deleted >= needDelete) break;
      try {
        await this.deleteJob(job.id);
        stateStore?.removeManagedJob(job.id);
        deleted++;
      } catch {
        // ignore single delete error
      }
    }
    return { deleted, total: jobs.length - deleted };
  }

  /**
   * 发起单目标指纹检测并等待完成。
   * 若模型指纹插件正在运行其他任务（如用户手动检测），自动礼貌排队等待；
   * 若遇 200 条历史上限，自动清理旧正常记录后重试。
   */
  async runSingleDetection(
    { model, account, api = "auto", effort = "", serviceTier = "default", strict = false, sampleParallel = 3, deadlineSeconds = 300 },
    { stateStore, signal, pollIntervalMs = 2000, maxWaitBusyMs = 360000 } = {},
  ) {
    const payload = {
      targets: [account ? { model, account } : { model }],
      api,
      effort,
      serviceTier,
      strict,
      targetParallel: 1,
      sampleParallel,
      deadlineSeconds,
    };

    const busyDeadline = Date.now() + maxWaitBusyMs;
    let created = null;
    let cleanedForLimit = false;

    while (!created) {
      if (signal?.aborted) throw new Error("Aborted");
      try {
        created = await this.request("POST", "/api/jobs", { body: payload, timeoutMs: 25000 });
      } catch (err) {
        const msg = String(err?.message || "");
        if (err?.status === 409 && /already running/i.test(msg)) {
          if (Date.now() >= busyDeadline) {
            throw new Error("模型指纹插件持续忙碌（可能正在执行手动检测），本次等待超时");
          }
          await sleep(5000, signal);
          continue;
        }
        if (err?.status === 409 && /history limit/i.test(msg) && !cleanedForLimit) {
          cleanedForLimit = true;
          const res = await this.cleanupHistory({ maxKeep: 120, stateStore, forceFreeSlots: 20 });
          if (res.deleted > 0) continue;
        }
        throw err;
      }
    }

    const jobId = created.id;
    stateStore?.recordManagedJob(jobId, { outcome: "pending", account: account || "", model });

    const waitDeadline = Date.now() + (deadlineSeconds + 60) * 1000;
    let latest = created;
    while (["queued", "running"].includes(latest.state)) {
      if (signal?.aborted) throw new Error("Aborted");
      if (Date.now() > waitDeadline) {
        throw new Error(`等待指纹任务 ${jobId} 完成超时`);
      }
      await sleep(pollIntervalMs, signal);
      latest = await this.getJob(jobId);
    }

    return latest;
  }
}
