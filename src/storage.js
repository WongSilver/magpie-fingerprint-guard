import fs from "node:fs";
import path from "node:path";
import { getDataDir, writeFileAtomic } from "./config.js";

const MAX_EVENTS = 500;
const MAX_PROBES = 10;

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
  constructor(dataDir) {
    this.dataDir = getDataDir(dataDir);
    this.filePath = path.join(this.dataDir, "state.json");
    this.state = this.load();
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
          probeHistory: Array.isArray(parsed.probeHistory) ? parsed.probeHistory.slice(0, MAX_PROBES) : [],
          events: Array.isArray(parsed.events) ? parsed.events.slice(0, MAX_EVENTS) : [],
        };
      }
    } catch (err) {
      console.warn(`[fingerprint-guard] Failed to load state: ${err?.message || err}`);
    }
    return createInitialState();
  }

  save() {
    if (this.state.events.length > MAX_EVENTS) {
      this.state.events = this.state.events.slice(0, MAX_EVENTS);
    }
    if (Array.isArray(this.state.probeHistory) && this.state.probeHistory.length > MAX_PROBES) {
      this.state.probeHistory = this.state.probeHistory.slice(0, MAX_PROBES);
    }
    writeFileAtomic(this.filePath, JSON.stringify(this.state, null, 2) + "\n");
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
