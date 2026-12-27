import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "./config.js";

const MAX_EVENTS = 500;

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
    events: [],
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
        };
      }
    } catch (err) {
      console.warn(`[fingerprint-guard] Failed to load state: ${err?.message || err}`);
      try {
        if (fs.existsSync(this.filePath)) {
          fs.copyFileSync(this.filePath, `${this.filePath}.corrupt-${Date.now()}`);
        }
      } catch {
        // ignore backup errors
      }
    }
    return createInitialState();
  }

  save() {
    if (this.state.events.length > MAX_EVENTS) {
      this.state.events = this.state.events.slice(0, MAX_EVENTS);
    }

    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
    try {
      this.ensureDir();
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
      try {
        fs.chmodSync(this.filePath, 0o600);
      } catch {
        // chmod is a no-op on Windows
      }
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
      console.warn(`[fingerprint-guard] Failed to persist state: ${err?.message || err}`);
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
}
