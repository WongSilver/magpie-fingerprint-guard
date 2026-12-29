import fs from "node:fs";
import path from "node:path";
import { getDataDir, readJsonWithBackup, writeFileAtomic } from "./config.js";

const MAX_EVENTS = 500;
const MAX_PROBES = 10;
const DEFAULT_MAX_JOB_FILES = 80;
const STALE_RECORD_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export function isValidJobId(jobId) {
  const s = String(jobId || "");
  return /^[a-zA-Z0-9._-]{1,120}$/.test(s) && s !== "." && s !== ".." && !s.includes("..");
}

export function createInitialState() {
  return {
    lastPatrolAt: null,
    lastPatrolDurationMs: null,
    lastPatrolSummary: null,
    lastDigestDate: null,
    lastSpeedScanAt: null,
    accountStates: {},
    fusedAccounts: {},
    proxyRiskAlerts: {},
    speedTriggerCooldowns: {},
    pendingRechecks: {},
    probeHistory: [],
    events: [],
  };
}

export class StateStore {
  constructor(dataDir, { maxJobFiles = DEFAULT_MAX_JOB_FILES } = {}) {
    this.dataDir = getDataDir(dataDir);
    this.filePath = path.join(this.dataDir, "state.json");
    this.jobsDir = path.join(this.dataDir, "jobs");
    this.maxJobFiles = Math.max(1, Number(maxJobFiles) || DEFAULT_MAX_JOB_FILES);
    this.state = this.load();
  }

  load() {
    const { data: parsed } = readJsonWithBackup(this.filePath, "state");
    if (parsed) {
      return {
        ...createInitialState(),
        ...parsed,
        accountStates: parsed.accountStates && typeof parsed.accountStates === "object" ? parsed.accountStates : {},
        fusedAccounts: parsed.fusedAccounts && typeof parsed.fusedAccounts === "object" ? parsed.fusedAccounts : {},
        proxyRiskAlerts: parsed.proxyRiskAlerts && typeof parsed.proxyRiskAlerts === "object" ? parsed.proxyRiskAlerts : {},
        speedTriggerCooldowns:
          parsed.speedTriggerCooldowns && typeof parsed.speedTriggerCooldowns === "object" ? parsed.speedTriggerCooldowns : {},
        pendingRechecks: parsed.pendingRechecks && typeof parsed.pendingRechecks === "object" ? parsed.pendingRechecks : {},
        probeHistory: Array.isArray(parsed.probeHistory) ? parsed.probeHistory.slice(0, MAX_PROBES) : [],
        events: Array.isArray(parsed.events) ? parsed.events.slice(0, MAX_EVENTS) : [],
      };
    }
    return createInitialState();
  }

  pruneExpired() {
    const now = Date.now();
    const riskCutoff = now - 24 * 60 * 60 * 1000;
    for (const [k, v] of Object.entries(this.state.proxyRiskAlerts || {})) {
      const t = Date.parse(v?.at || "");
      if (!Number.isFinite(t) || t < riskCutoff) delete this.state.proxyRiskAlerts[k];
    }
    const speedCutoff = now - 48 * 60 * 60 * 1000;
    for (const [k, iso] of Object.entries(this.state.speedTriggerCooldowns || {})) {
      const t = Date.parse(iso || "");
      if (!Number.isFinite(t) || t < speedCutoff) delete this.state.speedTriggerCooldowns[k];
    }
    const staleCutoff = now - STALE_RECORD_MAX_AGE_MS;
    for (const [k, rec] of Object.entries(this.state.fusedAccounts || {})) {
      if (!rec?.restoredAt) continue;
      const t = Date.parse(rec.restoredAt);
      if (Number.isFinite(t) && t < staleCutoff) delete this.state.fusedAccounts[k];
    }
    for (const [k, st] of Object.entries(this.state.accountStates || {})) {
      if (!st || ["degraded", "suspect", "recovered_ready", "auth_invalid"].includes(st.status)) continue;
      const t = Date.parse(st.lastCheckedAt || "");
      if (Number.isFinite(t) && t < staleCutoff) delete this.state.accountStates[k];
    }
  }

  save() {
    if (this.state.events.length > MAX_EVENTS) {
      this.state.events = this.state.events.slice(0, MAX_EVENTS);
    }
    if (Array.isArray(this.state.probeHistory) && this.state.probeHistory.length > MAX_PROBES) {
      this.state.probeHistory = this.state.probeHistory.slice(0, MAX_PROBES);
    }
    this.pruneExpired();
    try {
      writeFileAtomic(this.filePath, JSON.stringify(this.state, null, 2) + "\n", { backup: true });
      return true;
    } catch (err) {
      console.warn(`[fingerprint-guard] Failed to save state: ${err?.message || err}`);
      return false;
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

  jobFilePath(jobId) {
    if (!isValidJobId(jobId)) return "";
    const resolved = path.resolve(this.jobsDir, `${jobId}.json`);
    const prefix = path.resolve(this.jobsDir) + path.sep;
    return resolved.startsWith(prefix) ? resolved : "";
  }

  saveJobDetail(record) {
    if (!record || typeof record !== "object" || !isValidJobId(record.id)) return false;
    const filePath = this.jobFilePath(record.id);
    if (!filePath) return false;
    try {
      writeFileAtomic(filePath, JSON.stringify(record, null, 2) + "\n");
      this.pruneJobDetails();
      return true;
    } catch (err) {
      console.warn(`[fingerprint-guard] Failed to save job detail ${record.id}: ${err?.message || err}`);
      return false;
    }
  }

  getJobDetail(jobId) {
    const filePath = this.jobFilePath(jobId);
    if (!filePath) return null;
    try {
      if (!fs.existsSync(filePath)) return null;
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch (err) {
      console.warn(`[fingerprint-guard] Failed to read job detail ${jobId}: ${err?.message || err}`);
      return null;
    }
  }

  pruneJobDetails() {
    try {
      if (!fs.existsSync(this.jobsDir)) return;
      const entries = [];
      for (const name of fs.readdirSync(this.jobsDir)) {
        if (!name.endsWith(".json")) continue;
        const full = path.join(this.jobsDir, name);
        try {
          const st = fs.statSync(full);
          if (st.isFile()) entries.push({ full, mtimeMs: st.mtimeMs, name });
        } catch {
          // ignore
        }
      }
      if (entries.length <= this.maxJobFiles) return;
      entries.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
      for (const old of entries.slice(this.maxJobFiles)) {
        try {
          fs.rmSync(old.full, { force: true });
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }
}
