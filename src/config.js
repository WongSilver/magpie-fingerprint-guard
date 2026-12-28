import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_PORT = 3489;
export const MASKED_PLACEHOLDER = "••••••••";

const VALID_APIS = ["auto", "chat_completions", "responses", "messages"];
const VALID_TIERS = ["default", "flex", "fast", "ultrafast"];

export function getDataDir(customDir) {
  if (customDir) return customDir;
  if (process.env.MAGPIE_GUARD_DATA_DIR) return process.env.MAGPIE_GUARD_DATA_DIR;
  return path.join(os.homedir(), ".config", "magpie", "fingerprint-guard");
}

export function stripProviderPrefix(modelId) {
  const s = String(modelId || "").trim();
  const idx = s.indexOf("/");
  return idx >= 0 ? s.slice(idx + 1) : s;
}

let atomicTmpSeq = 0;

export function writeFileAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${++atomicTmpSeq}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // chmod is a no-op on Windows
    }
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function createDefaultConfig() {
  return {
    schedule: {
      enabled: true,
      intervalMinutes: 120,
      onlyWorkHours: false,
      workStartHour: 8,
      workEndHour: 22,
      workDaysOnly: false,
      delayBetweenTargetsSec: 5,
    },
    detection: {
      confidenceThreshold: 85,
      sampleParallel: 1,
      retryOnError: 1,
      deadlineSeconds: 300,
      api: "auto",
      effort: "",
      serviceTier: "default",
      strict: false,
    },
    targets: [],
    accountOrder: [],
    maskAccounts: false,
    recheck: {
      enabled: true,
      delayMinutes: 3,
    },
    fuse: {
      enabled: true,
      minActiveAccounts: 1,
      durationHours: 0,
      alertCooldownMinutes: 60,
    },
    cooldownRecheck: {
      enabled: true,
      intervalHours: 12,
      autoRestore: false,
    },
    speedWatch: {
      enabled: true,
      intervalMinutes: 20,
      spikePercent: 25,
      minRecentSamples: 8,
      cooldownMinutes: 60,
    },
    digest: {
      enabled: false,
      hour: 9,
    },
    bank: {
      autoCheck: true,
    },
    connection: {
      gatewayUrl: "",
      gatewayApiKey: "",
      bankSource: "",
      magpieWebUrl: "",
      magpieWebKey: "",
    },
    notifications: {
      notifyOnDegraded: true,
      notifyOnSuspect: false,
      notifyOnFalsePositive: false,
      notifyOnError: false,
      dingtalk: {
        enabled: false,
        webhook: "",
        secret: "",
        atAll: false,
        atMobiles: "",
      },
      wecom: {
        enabled: false,
        webhook: "",
      },
      feishu: {
        enabled: false,
        webhook: "",
        secret: "",
      },
      telegram: {
        enabled: false,
        botToken: "",
        chatId: "",
        apiBase: "",
      },
      discord: {
        enabled: false,
        webhook: "",
      },
      bark: {
        enabled: false,
        server: "https://api.day.app",
        deviceKey: "",
        group: "FingerprintGuard",
      },
      webhook: {
        enabled: false,
        url: "",
        secret: "",
        headersJson: "",
      },
    },
  };
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
}

function clampNum(val, min, max, fallback) {
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

function pickBool(incoming, fallback) {
  return incoming !== undefined ? Boolean(incoming) : Boolean(fallback);
}

function pickStr(incoming, fallback) {
  return incoming !== undefined ? String(incoming).trim() : String(fallback || "");
}

function mergeSecret(incoming, existing) {
  if (incoming === undefined || incoming === null) return existing || "";
  const s = String(incoming).trim();
  return s === MASKED_PLACEHOLDER ? existing || "" : s;
}

function mergeDefaults(def, existing) {
  if (!existing || typeof existing !== "object") return def;
  const out = {};
  for (const [k, v] of Object.entries(def)) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = mergeDefaults(v, existing[k]);
    } else {
      out[k] = existing[k] !== undefined ? existing[k] : v;
    }
  }
  return out;
}

function normalizeApi(raw, fallback) {
  const mapped = raw === "anthropic" ? "messages" : raw;
  if (VALID_APIS.includes(mapped)) return mapped;
  const fb = fallback === "anthropic" ? "messages" : fallback;
  return VALID_APIS.includes(fb) ? fb : "auto";
}

export function normalizeConfig(input, existing = null) {
  const def = createDefaultConfig();
  const prev = mergeDefaults(def, existing);
  const src = input && typeof input === "object" ? input : {};

  const s = src.schedule || {};
  const d = src.detection || {};
  const r = src.recheck || {};
  const f = src.fuse || {};
  const cr = src.cooldownRecheck || {};
  const sw = src.speedWatch || {};
  const dg = src.digest || {};
  const bk = src.bank || {};
  const c = src.connection || {};
  const n = src.notifications || {};
  const pn = prev.notifications;

  const targets = Array.isArray(src.targets)
    ? src.targets
        .filter((t) => t && typeof t === "object" && typeof t.model === "string" && t.model.trim())
        .map((t, idx) => {
          const model = t.model.trim();
          const provider = String(t.provider || (model.includes("/") ? model.split("/")[0] : "")).trim();
          return {
            id: String(t.id || `rule-${idx + 1}-${Date.now().toString(36)}`).slice(0, 80),
            enabled: t.enabled !== false,
            provider,
            model,
            accountScope: t.accountScope === "selected" ? "selected" : "all_enabled",
            accounts: Array.isArray(t.accounts)
              ? [...new Set(t.accounts.map((x) => String(x || "").trim()).filter(Boolean))]
              : [],
            allowedPredictions: Array.isArray(t.allowedPredictions)
              ? [...new Set(t.allowedPredictions.map((x) => String(x || "").trim()).filter(Boolean))]
              : [],
          };
        })
    : prev.targets || [];

  const accountOrder = Array.isArray(src.accountOrder)
    ? [...new Set(src.accountOrder.map((x) => String(x || "").trim().slice(0, 200)).filter(Boolean))].slice(0, 500)
    : Array.isArray(prev.accountOrder)
      ? prev.accountOrder
      : [];

  return {
    schedule: {
      enabled: pickBool(s.enabled, prev.schedule.enabled),
      intervalMinutes: clampInt(s.intervalMinutes ?? prev.schedule.intervalMinutes, 5, 10080, def.schedule.intervalMinutes),
      onlyWorkHours: pickBool(s.onlyWorkHours, prev.schedule.onlyWorkHours),
      workStartHour: clampInt(s.workStartHour ?? prev.schedule.workStartHour, 0, 23, def.schedule.workStartHour),
      workEndHour: clampInt(s.workEndHour ?? prev.schedule.workEndHour, 1, 24, def.schedule.workEndHour),
      workDaysOnly: pickBool(s.workDaysOnly, prev.schedule.workDaysOnly),
      delayBetweenTargetsSec: clampInt(
        s.delayBetweenTargetsSec ?? prev.schedule.delayBetweenTargetsSec,
        0,
        120,
        def.schedule.delayBetweenTargetsSec,
      ),
    },
    detection: {
      confidenceThreshold: clampNum(
        d.confidenceThreshold ?? prev.detection.confidenceThreshold,
        1,
        100,
        def.detection.confidenceThreshold,
      ),
      sampleParallel: clampInt(d.sampleParallel ?? prev.detection.sampleParallel, 1, 3, def.detection.sampleParallel),
      retryOnError: clampInt(d.retryOnError ?? prev.detection.retryOnError, 0, 3, def.detection.retryOnError),
      deadlineSeconds: clampInt(d.deadlineSeconds ?? prev.detection.deadlineSeconds, 30, 900, def.detection.deadlineSeconds),
      api: normalizeApi(d.api, prev.detection.api),
      effort: typeof d.effort === "string" ? d.effort.slice(0, 64) : prev.detection.effort || "",
      serviceTier: VALID_TIERS.includes(d.serviceTier) ? d.serviceTier : prev.detection.serviceTier || "default",
      strict: pickBool(d.strict, prev.detection.strict),
    },
    targets,
    accountOrder,
    maskAccounts: pickBool(src.maskAccounts, prev.maskAccounts),
    recheck: {
      enabled: pickBool(r.enabled, prev.recheck.enabled),
      delayMinutes: clampNum(r.delayMinutes ?? prev.recheck.delayMinutes, 0.1, 60, def.recheck.delayMinutes),
    },
    fuse: {
      enabled: pickBool(f.enabled, prev.fuse.enabled),
      minActiveAccounts: clampInt(f.minActiveAccounts ?? prev.fuse.minActiveAccounts, 0, 50, def.fuse.minActiveAccounts),
      durationHours: clampInt(f.durationHours ?? prev.fuse.durationHours, 0, 720, def.fuse.durationHours),
      alertCooldownMinutes: clampInt(
        f.alertCooldownMinutes ?? prev.fuse.alertCooldownMinutes,
        1,
        10080,
        def.fuse.alertCooldownMinutes,
      ),
    },
    cooldownRecheck: {
      enabled: pickBool(cr.enabled, prev.cooldownRecheck.enabled),
      intervalHours: clampNum(cr.intervalHours ?? prev.cooldownRecheck.intervalHours, 1, 168, def.cooldownRecheck.intervalHours),
      autoRestore: pickBool(cr.autoRestore, prev.cooldownRecheck.autoRestore),
    },
    speedWatch: {
      enabled: pickBool(sw.enabled, prev.speedWatch.enabled),
      intervalMinutes: clampInt(sw.intervalMinutes ?? prev.speedWatch.intervalMinutes, 5, 240, def.speedWatch.intervalMinutes),
      spikePercent: clampInt(sw.spikePercent ?? prev.speedWatch.spikePercent, 10, 200, def.speedWatch.spikePercent),
      minRecentSamples: clampInt(sw.minRecentSamples ?? prev.speedWatch.minRecentSamples, 3, 100, def.speedWatch.minRecentSamples),
      cooldownMinutes: clampInt(sw.cooldownMinutes ?? prev.speedWatch.cooldownMinutes, 10, 1440, def.speedWatch.cooldownMinutes),
    },
    digest: {
      enabled: pickBool(dg.enabled, prev.digest.enabled),
      hour: clampInt(dg.hour ?? prev.digest.hour, 0, 23, def.digest.hour),
    },
    bank: {
      autoCheck: pickBool(bk.autoCheck, prev.bank.autoCheck),
    },
    connection: {
      gatewayUrl: pickStr(c.gatewayUrl, prev.connection.gatewayUrl).replace(/\/+$/, ""),
      gatewayApiKey: mergeSecret(c.gatewayApiKey, prev.connection.gatewayApiKey),
      bankSource: pickStr(c.bankSource, prev.connection.bankSource),
      magpieWebUrl: pickStr(c.magpieWebUrl, prev.connection.magpieWebUrl).replace(/\/+$/, ""),
      magpieWebKey: mergeSecret(c.magpieWebKey, prev.connection.magpieWebKey),
    },
    notifications: {
      notifyOnDegraded: pickBool(n.notifyOnDegraded, pn.notifyOnDegraded),
      notifyOnSuspect: pickBool(n.notifyOnSuspect, pn.notifyOnSuspect),
      notifyOnFalsePositive: pickBool(n.notifyOnFalsePositive, pn.notifyOnFalsePositive),
      notifyOnError: pickBool(n.notifyOnError, pn.notifyOnError),
      dingtalk: {
        enabled: pickBool(n.dingtalk?.enabled, pn.dingtalk.enabled),
        webhook: mergeSecret(n.dingtalk?.webhook, pn.dingtalk.webhook),
        secret: mergeSecret(n.dingtalk?.secret, pn.dingtalk.secret),
        atAll: pickBool(n.dingtalk?.atAll, pn.dingtalk.atAll),
        atMobiles: pickStr(n.dingtalk?.atMobiles, pn.dingtalk.atMobiles),
      },
      wecom: {
        enabled: pickBool(n.wecom?.enabled, pn.wecom.enabled),
        webhook: mergeSecret(n.wecom?.webhook, pn.wecom.webhook),
      },
      feishu: {
        enabled: pickBool(n.feishu?.enabled, pn.feishu.enabled),
        webhook: mergeSecret(n.feishu?.webhook, pn.feishu.webhook),
        secret: mergeSecret(n.feishu?.secret, pn.feishu.secret),
      },
      telegram: {
        enabled: pickBool(n.telegram?.enabled, pn.telegram.enabled),
        botToken: mergeSecret(n.telegram?.botToken, pn.telegram.botToken),
        chatId: pickStr(n.telegram?.chatId, pn.telegram.chatId),
        apiBase: pickStr(n.telegram?.apiBase, pn.telegram.apiBase).replace(/\/+$/, ""),
      },
      discord: {
        enabled: pickBool(n.discord?.enabled, pn.discord.enabled),
        webhook: mergeSecret(n.discord?.webhook, pn.discord.webhook),
      },
      bark: {
        enabled: pickBool(n.bark?.enabled, pn.bark.enabled),
        server: pickStr(n.bark?.server, pn.bark.server).replace(/\/+$/, "") || "https://api.day.app",
        deviceKey: mergeSecret(n.bark?.deviceKey, pn.bark.deviceKey),
        group: pickStr(n.bark?.group, pn.bark.group),
      },
      webhook: {
        enabled: pickBool(n.webhook?.enabled, pn.webhook.enabled),
        url: mergeSecret(n.webhook?.url, pn.webhook.url),
        secret: mergeSecret(n.webhook?.secret, pn.webhook.secret),
        headersJson: pickStr(n.webhook?.headersJson, pn.webhook.headersJson),
      },
    },
  };
}

export function sanitizeConfigForUI(cfg) {
  const clone = structuredClone(cfg);
  const mask = (v) => (v ? MASKED_PLACEHOLDER : "");

  clone.connection.gatewayApiKey = mask(clone.connection.gatewayApiKey);
  clone.connection.magpieWebKey = mask(clone.connection.magpieWebKey);

  const n = clone.notifications;
  const rn = cfg.notifications;
  n.dingtalk.webhook = mask(n.dingtalk.webhook);
  n.dingtalk.secret = mask(n.dingtalk.secret);
  n.dingtalk._configured = Boolean(rn.dingtalk.webhook);

  n.wecom.webhook = mask(n.wecom.webhook);
  n.wecom._configured = Boolean(rn.wecom.webhook);

  n.feishu.webhook = mask(n.feishu.webhook);
  n.feishu.secret = mask(n.feishu.secret);
  n.feishu._configured = Boolean(rn.feishu.webhook);

  n.telegram.botToken = mask(n.telegram.botToken);
  n.telegram._configured = Boolean(rn.telegram.botToken && rn.telegram.chatId);

  n.discord.webhook = mask(n.discord.webhook);
  n.discord._configured = Boolean(rn.discord.webhook);

  n.bark.deviceKey = mask(n.bark.deviceKey);
  n.bark._configured = Boolean(rn.bark.deviceKey);

  n.webhook.url = mask(n.webhook.url);
  n.webhook.secret = mask(n.webhook.secret);
  n.webhook._configured = Boolean(rn.webhook.url);

  return clone;
}

export class ConfigStore {
  constructor(dataDir) {
    this.dataDir = getDataDir(dataDir);
    this.filePath = path.join(this.dataDir, "config.json");
    this.config = this.load();
  }

  existsOnDisk() {
    return fs.existsSync(this.filePath);
  }

  load() {
    try {
      if (fs.existsSync(this.filePath)) {
        return normalizeConfig(JSON.parse(fs.readFileSync(this.filePath, "utf8")));
      }
    } catch (err) {
      console.warn(`[fingerprint-guard] Failed to load config: ${err?.message || err}`);
    }
    return createDefaultConfig();
  }

  get() {
    return this.config;
  }

  save(patch) {
    this.config = normalizeConfig(patch, this.config);
    writeFileAtomic(this.filePath, JSON.stringify(this.config, null, 2) + "\n");
    return this.config;
  }
}
