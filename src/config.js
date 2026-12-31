import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeHeaderPresetId, parseCustomHeaders } from "./headers.js";

export const DEFAULT_PORT = 3489;
export const MASKED_PLACEHOLDER = "••••••••";

const VALID_APIS = ["auto", "chat_completions", "responses", "messages"];
const VALID_TIERS = ["default", "flex", "fast", "ultrafast"];

export function getDataDir(customDir) {
  if (customDir) return customDir;
  if (process.env.MAGPIE_GUARD_DATA_DIR) return process.env.MAGPIE_GUARD_DATA_DIR;
  return path.join(os.homedir(), ".config", "magpie", "fingerprint-guard");
}

export function norm(s) {
  return String(s || "").trim().toLowerCase();
}

export function stripProviderPrefix(modelId) {
  const s = String(modelId || "").trim();
  const idx = s.indexOf("/");
  return idx >= 0 ? s.slice(idx + 1) : s;
}

let atomicTmpSeq = 0;

export function writeFileAtomic(filePath, content, { backup = false } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (backup && fs.existsSync(filePath)) {
    try {
      const prev = fs.readFileSync(filePath);
      if (prev.length > 0) {
        const bakTmp = `${filePath}.bak.${process.pid}.${++atomicTmpSeq}.tmp`;
        try {
          fs.writeFileSync(bakTmp, prev, { mode: 0o600 });
          fs.renameSync(bakTmp, `${filePath}.bak`);
        } catch {
          try {
            fs.rmSync(bakTmp, { force: true });
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // best-effort backup before overwrite
    }
  }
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

function quarantineCorruptFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return;
    const dir = path.dirname(filePath);
    const base = path.basename(filePath);
    const dest = path.join(dir, `${base}.corrupt-${Date.now()}`);
    fs.copyFileSync(filePath, dest);
    const prefix = `${base}.corrupt-`;
    const olds = fs
      .readdirSync(dir)
      .filter((n) => n.startsWith(prefix))
      .sort();
    for (const stale of olds.slice(0, Math.max(0, olds.length - 3))) {
      try {
        fs.rmSync(path.join(dir, stale), { force: true });
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore quarantine failures
  }
}

export function readJsonWithBackup(filePath, label = "file") {
  if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { data: parsed, recoveredFromBackup: false };
      }
      throw new Error("root value is not a JSON object");
    } catch (err) {
      console.warn(`[fingerprint-guard] Failed to load ${label}: ${err?.message || err}`);
      quarantineCorruptFile(filePath);
    }
  }

  const bakPath = `${filePath}.bak`;
  if (fs.existsSync(bakPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(bakPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        console.warn(`[fingerprint-guard] Recovered ${label} from backup: ${bakPath}`);
        return { data: parsed, recoveredFromBackup: true };
      }
    } catch (err) {
      console.warn(`[fingerprint-guard] Failed to load ${label} backup: ${err?.message || err}`);
    }
  }
  return { data: null, recoveredFromBackup: false };
}

function isValidOptionalHttpUrl(raw) {
  const s = String(raw ?? "").trim();
  if (!s || s === MASKED_PLACEHOLDER) return true;
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export function validateConfigPatch(patch, existing = null) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return "配置格式无效，应为 JSON 对象";
  }

  if (patch.schedule && typeof patch.schedule === "object") {
    const prev = existing?.schedule || createDefaultConfig().schedule;
    const onlyWorkHours = patch.schedule.onlyWorkHours !== undefined ? Boolean(patch.schedule.onlyWorkHours) : Boolean(prev.onlyWorkHours);
    const start = patch.schedule.workStartHour !== undefined ? Number(patch.schedule.workStartHour) : Number(prev.workStartHour);
    const end = patch.schedule.workEndHour !== undefined ? Number(patch.schedule.workEndHour) : Number(prev.workEndHour);
    if (onlyWorkHours && Number.isFinite(start) && Number.isFinite(end) && Math.round(start) === Math.round(end)) {
      return "指定巡检时段的开始小时与结束小时不能相同";
    }
  }

  if (patch.fuse && typeof patch.fuse === "object" && patch.fuse.minActiveAccounts !== undefined) {
    const minKeep = Number(patch.fuse.minActiveAccounts);
    if (!Number.isFinite(minKeep) || Math.round(minKeep) < 1) {
      return "保底保留账号数至少为 1（Magpie 同供应商至少需保留 1 个启用账号）";
    }
  }

  const d = patch.detection;
  if (d && typeof d === "object") {
    const prevDet = existing?.detection || createDefaultConfig().detection;
    const nextPreset = d.headerPreset !== undefined ? normalizeHeaderPresetId(d.headerPreset, "none") : prevDet.headerPreset || "none";
    const nextCustom = d.customHeaders !== undefined ? d.customHeaders : prevDet.customHeaders || "";
    if (nextPreset === "custom" || (d.customHeaders !== undefined && String(d.customHeaders || "").trim())) {
      const parsed = parseCustomHeaders(nextCustom);
      if (parsed.error) return parsed.error;
    }
  }

  const c = patch.connection;
  if (c && typeof c === "object") {
    if (c.gatewayUrl !== undefined && !isValidOptionalHttpUrl(c.gatewayUrl)) {
      return "Magpie 网关地址格式无效，请填写 http:// 或 https:// 开头的完整地址";
    }
    if (c.magpieWebUrl !== undefined && !isValidOptionalHttpUrl(c.magpieWebUrl)) {
      return "Magpie Web 地址格式无效，请填写 http:// 或 https:// 开头的完整地址";
    }
  }

  const n = patch.notifications;
  if (n && typeof n === "object") {
    if (n.telegram?.apiBase !== undefined && !isValidOptionalHttpUrl(n.telegram.apiBase)) {
      return "Telegram API 反代地址格式无效，请填写 http:// 或 https:// 开头的完整地址";
    }
    if (n.bark?.server !== undefined && !isValidOptionalHttpUrl(n.bark.server)) {
      return "Bark 服务器地址格式无效，请填写 http:// 或 https:// 开头的完整地址";
    }
    if (n.webhook?.headersJson !== undefined) {
      const rawHeaders = String(n.webhook.headersJson || "").trim();
      if (rawHeaders) {
        try {
          const parsed = JSON.parse(rawHeaders);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return '通用 Webhook 自定义 Headers 必须为 JSON 对象，例如 {"Authorization":"Bearer xxx"}';
          }
          for (const [k, v] of Object.entries(parsed)) {
            if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(String(k || ""))) {
              return `通用 Webhook 自定义 Header 名称无效：${k || "(空)"}`;
            }
            if (/[\r\n\0]/.test(String(v ?? ""))) {
              return `通用 Webhook 自定义 Header "${k}" 的值包含非法换行符`;
            }
          }
        } catch (err) {
          return `通用 Webhook 自定义 Headers JSON 格式错误：${err?.message || err}`;
        }
      }
    }
  }

  return null;
}

export function createDefaultConfig() {
  return {
    enabled: true,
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
      headerPreset: "none",
      customHeaders: "",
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
      autoDisableAuthInvalid: false,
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
      notifyOnAuthInvalid: true,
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

export function getFuseRecoveryMode(cfg) {
  const hours = Number(cfg?.fuse?.durationHours || 0);
  if (hours > 0) return "timed";
  if (cfg?.cooldownRecheck?.enabled) {
    return cfg?.cooldownRecheck?.autoRestore ? "recheck_auto" : "recheck_notify";
  }
  return "manual";
}

function normalizeFuseRecovery(f, cr, prev, def) {
  const intervalHours = clampNum(cr.intervalHours ?? prev.cooldownRecheck.intervalHours, 1, 168, def.cooldownRecheck.intervalHours);
  let durationHours = clampInt(f.durationHours ?? prev.fuse.durationHours, 0, 720, def.fuse.durationHours);
  let cooldownEnabled = pickBool(cr.enabled, prev.cooldownRecheck.enabled);
  let autoRestore = pickBool(cr.autoRestore, prev.cooldownRecheck.autoRestore);

  // Enforce a single mutually exclusive recovery mode so timed auto-resume and cooldown recheck never conflict.
  const explicitDuration = f.durationHours !== undefined;
  const explicitCooldown = cr.enabled !== undefined;
  if (explicitDuration && durationHours > 0 && !explicitCooldown) {
    cooldownEnabled = false;
    autoRestore = false;
  } else if (explicitCooldown && cooldownEnabled && !explicitDuration) {
    durationHours = 0;
  } else if (durationHours > 0 && cooldownEnabled) {
    cooldownEnabled = false;
    autoRestore = false;
  }
  if (!cooldownEnabled) autoRestore = false;

  return {
    durationHours,
    cooldownRecheck: { enabled: cooldownEnabled, intervalHours, autoRestore },
  };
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

  const recovery = normalizeFuseRecovery(f, cr, prev, def);

  return {
    enabled: pickBool(src.enabled, prev.enabled),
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
      headerPreset: normalizeHeaderPresetId(d.headerPreset, prev.detection.headerPreset || "none"),
      customHeaders:
        d.customHeaders !== undefined
          ? String(d.customHeaders ?? "").slice(0, 4096)
          : String(prev.detection.customHeaders || "").slice(0, 4096),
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
      minActiveAccounts: clampInt(f.minActiveAccounts ?? prev.fuse.minActiveAccounts, 1, 50, def.fuse.minActiveAccounts),
      durationHours: recovery.durationHours,
      alertCooldownMinutes: clampInt(
        f.alertCooldownMinutes ?? prev.fuse.alertCooldownMinutes,
        1,
        10080,
        def.fuse.alertCooldownMinutes,
      ),
      autoDisableAuthInvalid: pickBool(f.autoDisableAuthInvalid, prev.fuse.autoDisableAuthInvalid),
    },
    cooldownRecheck: recovery.cooldownRecheck,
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
      notifyOnAuthInvalid: pickBool(n.notifyOnAuthInvalid, pn.notifyOnAuthInvalid),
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
    const { data } = readJsonWithBackup(this.filePath, "config");
    return data ? normalizeConfig(data) : createDefaultConfig();
  }

  get() {
    return this.config;
  }

  save(patch) {
    this.config = normalizeConfig(patch, this.config);
    writeFileAtomic(this.filePath, JSON.stringify(this.config, null, 2) + "\n", { backup: true });
    return this.config;
  }
}
