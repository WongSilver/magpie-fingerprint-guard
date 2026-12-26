import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "./config.js";

const MAX_EVENTS = 500;
const MAX_MANAGED_JOBS = 600;

export function createInitialState() {
  return {
    lastPatrolAt: null,
    lastPatrolDurationMs: null,
    lastPatrolSummary: null,
    lastDigestDate: null, // YYYY-MM-DD (Asia/Shanghai)
    lastSpeedScanAt: null,
    // key: `${provider}::${account}::${model}`
    accountStates: {},
    // key: `${provider}::${account}`
    fusedAccounts: {},
    // key: provider -> { at, count, accounts, hint }
    proxyRiskAlerts: {},
    // key: `${provider}::${account}::${model}` -> last triggered ISO
    speedTriggerCooldowns: {},
    // key: `${provider}::${account}::${model}` -> 持久化的待二次确认队列（重启自动续跑）
    pendingRechecks: {},
    // 最近检测/告警/熔断记录（倒序，最新在前）
    events: [],
    // 哨兵创建的 page-fingerprint job ID 记录
    managedJobs: {},
  };
}

export class StateStore {
  constructor(dataDir) {
    this.dataDir = getDataDir(dataDir);
    this.filePath = path.join(this.dataDir, "state.json");
    this.state = this.load();
  }

  ensureDir() {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
  }

  load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
        return {
          ...createInitialState(),
          ...parsed,
          accountStates: parsed.accountStates || {},
          fusedAccounts: parsed.fusedAccounts || {},
          proxyRiskAlerts: parsed.proxyRiskAlerts || {},
          speedTriggerCooldowns: parsed.speedTriggerCooldowns || {},
          pendingRechecks: parsed.pendingRechecks || {},
          events: Array.isArray(parsed.events) ? parsed.events.slice(0, MAX_EVENTS) : [],
          managedJobs: parsed.managedJobs || {},
        };
      }
    } catch (err) {
      console.warn(`[fingerprint-guard] Failed to load state: ${err?.message || err}`);
    }
    return createInitialState();
  }

  save() {
    this.ensureDir();
    if (this.state.events.length > MAX_EVENTS) {
      this.state.events = this.state.events.slice(0, MAX_EVENTS);
    }
    const jobEntries = Object.entries(this.state.managedJobs);
    if (jobEntries.length > MAX_MANAGED_JOBS) {
      jobEntries.sort((a, b) => String(b[1]?.createdAt || "").localeCompare(String(a[1]?.createdAt || "")));
      this.state.managedJobs = Object.fromEntries(jobEntries.slice(0, MAX_MANAGED_JOBS));
    }

    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
    try {
      fs.chmodSync(this.filePath, 0o600);
    } catch {
      // ignore on Windows
    }
  }

  addEvent(event) {
    const entry = {
      id: `evt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      at: new Date().toISOString(),
      ...event,
    };
    this.state.events.unshift(entry);
    if (this.state.events.length > MAX_EVENTS) {
      this.state.events.length = MAX_EVENTS;
    }
    this.save();
    return entry;
  }

  recordManagedJob(jobId, meta) {
    if (!jobId) return;
    this.state.managedJobs[jobId] = {
      createdAt: new Date().toISOString(),
      ...meta,
    };
    this.save();
  }

  removeManagedJob(jobId) {
    if (jobId && this.state.managedJobs[jobId]) {
      delete this.state.managedJobs[jobId];
      this.save();
    }
  }
}
