import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_PORT = 3489;
export const MASKED_PLACEHOLDER = "••••••••";

export function getDataDir(customDir) {
  if (customDir) return customDir;
  if (process.env.MAGPIE_GUARD_DATA_DIR) return process.env.MAGPIE_GUARD_DATA_DIR;
  return path.join(os.homedir(), ".config", "magpie", "fingerprint-guard");
}

export function createDefaultConfig() {
  return {
    // 巡检调度
    schedule: {
      enabled: true,
      intervalMinutes: 120,
      onlyWorkHours: false,
      workStartHour: 8,
      workEndHour: 22,
      workDaysOnly: false,
      delayBetweenTargetsSec: 5,
    },
    // 检测与判定规则
    detection: {
      confidenceThreshold: 85,
      sampleParallel: 1, // 默认串行采样，显著降低并发撞上游过载的概率
      retryOnError: 1, // 采样出错时自动退避重试次数（0~3）
      deadlineSeconds: 300,
      api: "auto",
      effort: "",
      serviceTier: "default",
      strict: false,
      onlyEnabledAccounts: true,
      maxFingerprintHistory: 120,
      autoCleanFingerprintHistory: true,
    },
    // 监控目标列表
    targets: [],
    // 二次确认策略
    recheck: {
      enabled: true,
      delayMinutes: 3,
    },
    // 自动熔断策略
    fuse: {
      enabled: true,
      minActiveAccounts: 1,
      durationHours: 0,
      alertCooldownMinutes: 60,
    },
    // 熔断账号冷却自动复测
    cooldownRecheck: {
      enabled: true,
      intervalHours: 12, // 默认每 12 小时复测一次已熔断账号
      autoRestore: false, // 默认测出恢复后仅发通知让你手动点恢复；开启则自动重新启用
    },
    // 零额度速度/模型突变预检（提前触发指纹精测）
    speedWatch: {
      enabled: true,
      intervalMinutes: 20, // 每 20 分钟扫描一次 usage.jsonl 尾部流量
      spikePercent: 25, // 吐字速度较基线飙升 >= 25% 触发精测
      minRecentSamples: 8, // 近期 45 分钟至少 8 条有效回复才计算
      cooldownMinutes: 60, // 同一账号 60 分钟内最多提前触发一次
    },
    // 每日巡检简报
    digest: {
      enabled: false,
      hour: 9, // 默认北京时间 09:00 推送前 24 小时简报
    },
    // 内置云端模型指纹库自动更新
    bank: {
      autoCheck: true, // 默认每 24 小时从 lm.ikale.io / 国内镜像自动热更新模型指纹库
    },
    // 连接设置（留空即自动发现）
    connection: {
      gatewayUrl: "",
      gatewayApiKey: "",
      bankSource: "",
      magpieWebUrl: "",
      magpieWebKey: "",
    },
    // 通知渠道
    notifications: {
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
        apiBase: "", // 可选反代，留空默认 https://api.telegram.org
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
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function clampNum(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function mergeSecret(incoming, existing) {
  if (incoming === undefined || incoming === null) return existing || "";
  const s = String(incoming).trim();
  if (s === MASKED_PLACEHOLDER) return existing || "";
  return s;
}

export function normalizeConfig(input, existing = null) {
  const def = createDefaultConfig();
  const prev = existing
    ? {
        ...def,
        ...existing,
        cooldownRecheck: { ...def.cooldownRecheck, ...(existing.cooldownRecheck || {}) },
        speedWatch: { ...def.speedWatch, ...(existing.speedWatch || {}) },
        digest: { ...def.digest, ...(existing.digest || {}) },
        bank: { ...def.bank, ...(existing.bank || {}) },
        connection: { ...def.connection, ...(existing.connection || {}) },
        notifications: {
          ...def.notifications,
          ...(existing.notifications || {}),
          dingtalk: { ...def.notifications.dingtalk, ...(existing.notifications?.dingtalk || {}) },
          wecom: { ...def.notifications.wecom, ...(existing.notifications?.wecom || {}) },
          feishu: { ...def.notifications.feishu, ...(existing.notifications?.feishu || {}) },
          telegram: { ...def.notifications.telegram, ...(existing.notifications?.telegram || {}) },
          discord: { ...def.notifications.discord, ...(existing.notifications?.discord || {}) },
          bark: { ...def.notifications.bark, ...(existing.notifications?.bark || {}) },
          webhook: { ...def.notifications.webhook, ...(existing.notifications?.webhook || {}) },
        },
      }
    : def;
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

  return {
    schedule: {
      enabled: s.enabled !== undefined ? Boolean(s.enabled) : prev.schedule.enabled,
      intervalMinutes: clampInt(s.intervalMinutes ?? prev.schedule.intervalMinutes, 5, 10080, def.schedule.intervalMinutes),
      onlyWorkHours: s.onlyWorkHours !== undefined ? Boolean(s.onlyWorkHours) : prev.schedule.onlyWorkHours,
      workStartHour: clampInt(s.workStartHour ?? prev.schedule.workStartHour, 0, 23, def.schedule.workStartHour),
      workEndHour: clampInt(s.workEndHour ?? prev.schedule.workEndHour, 1, 24, def.schedule.workEndHour),
      workDaysOnly: s.workDaysOnly !== undefined ? Boolean(s.workDaysOnly) : prev.schedule.workDaysOnly,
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
      api: (() => {
        const raw = d.api === "anthropic" ? "messages" : d.api;
        if (["auto", "chat_completions", "responses", "messages"].includes(raw)) return raw;
        const prevApi = prev.detection.api === "anthropic" ? "messages" : prev.detection.api;
        return ["auto", "chat_completions", "responses", "messages"].includes(prevApi) ? prevApi : "auto";
      })(),
      effort: typeof d.effort === "string" ? d.effort.slice(0, 64) : prev.detection.effort || "",
      serviceTier: ["default", "flex", "fast", "ultrafast"].includes(d.serviceTier)
        ? d.serviceTier
        : prev.detection.serviceTier || "default",
      strict: d.strict !== undefined ? Boolean(d.strict) : prev.detection.strict,
      onlyEnabledAccounts:
        d.onlyEnabledAccounts !== undefined ? Boolean(d.onlyEnabledAccounts) : prev.detection.onlyEnabledAccounts,
      maxFingerprintHistory: clampInt(
        d.maxFingerprintHistory ?? prev.detection.maxFingerprintHistory,
        20,
        180,
        def.detection.maxFingerprintHistory,
      ),
      autoCleanFingerprintHistory:
        d.autoCleanFingerprintHistory !== undefined
          ? Boolean(d.autoCleanFingerprintHistory)
          : prev.detection.autoCleanFingerprintHistory,
    },
    targets,
    recheck: {
      enabled: r.enabled !== undefined ? Boolean(r.enabled) : prev.recheck.enabled,
      delayMinutes: clampNum(r.delayMinutes ?? prev.recheck.delayMinutes, 0.1, 60, def.recheck.delayMinutes),
    },
    fuse: {
      enabled: f.enabled !== undefined ? Boolean(f.enabled) : prev.fuse.enabled,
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
      enabled: cr.enabled !== undefined ? Boolean(cr.enabled) : prev.cooldownRecheck.enabled,
      intervalHours: clampNum(cr.intervalHours ?? prev.cooldownRecheck.intervalHours, 1, 168, def.cooldownRecheck.intervalHours),
      autoRestore: cr.autoRestore !== undefined ? Boolean(cr.autoRestore) : prev.cooldownRecheck.autoRestore,
    },
    speedWatch: {
      enabled: sw.enabled !== undefined ? Boolean(sw.enabled) : prev.speedWatch.enabled,
      intervalMinutes: clampInt(sw.intervalMinutes ?? prev.speedWatch.intervalMinutes, 5, 240, def.speedWatch.intervalMinutes),
      spikePercent: clampInt(sw.spikePercent ?? prev.speedWatch.spikePercent, 10, 200, def.speedWatch.spikePercent),
      minRecentSamples: clampInt(sw.minRecentSamples ?? prev.speedWatch.minRecentSamples, 3, 100, def.speedWatch.minRecentSamples),
      cooldownMinutes: clampInt(sw.cooldownMinutes ?? prev.speedWatch.cooldownMinutes, 10, 1440, def.speedWatch.cooldownMinutes),
    },
    digest: {
      enabled: dg.enabled !== undefined ? Boolean(dg.enabled) : prev.digest.enabled,
      hour: clampInt(dg.hour ?? prev.digest.hour, 0, 23, def.digest.hour),
    },
    bank: {
      autoCheck: bk.autoCheck !== undefined ? Boolean(bk.autoCheck) : prev.bank.autoCheck,
    },
    connection: {
      gatewayUrl:
        c.gatewayUrl !== undefined ? String(c.gatewayUrl).trim().replace(/\/+$/, "") : prev.connection.gatewayUrl || "",
      gatewayApiKey: mergeSecret(c.gatewayApiKey, prev.connection.gatewayApiKey),
      bankSource: c.bankSource !== undefined ? String(c.bankSource).trim() : prev.connection.bankSource || "",
      magpieWebUrl:
        c.magpieWebUrl !== undefined ? String(c.magpieWebUrl).trim().replace(/\/+$/, "") : prev.connection.magpieWebUrl,
      magpieWebKey: mergeSecret(c.magpieWebKey, prev.connection.magpieWebKey),
    },
    notifications: {
      notifyOnSuspect:
        n.notifyOnSuspect !== undefined ? Boolean(n.notifyOnSuspect) : prev.notifications.notifyOnSuspect,
      notifyOnFalsePositive:
        n.notifyOnFalsePositive !== undefined
          ? Boolean(n.notifyOnFalsePositive)
          : prev.notifications.notifyOnFalsePositive,
      notifyOnError: n.notifyOnError !== undefined ? Boolean(n.notifyOnError) : prev.notifications.notifyOnError,
      dingtalk: {
        enabled:
          n.dingtalk?.enabled !== undefined ? Boolean(n.dingtalk.enabled) : prev.notifications.dingtalk.enabled,
        webhook: mergeSecret(n.dingtalk?.webhook, prev.notifications.dingtalk.webhook),
        secret: mergeSecret(n.dingtalk?.secret, prev.notifications.dingtalk.secret),
        atAll: n.dingtalk?.atAll !== undefined ? Boolean(n.dingtalk.atAll) : prev.notifications.dingtalk.atAll,
        atMobiles:
          n.dingtalk?.atMobiles !== undefined
            ? String(n.dingtalk.atMobiles).trim()
            : prev.notifications.dingtalk.atMobiles,
      },
      wecom: {
        enabled: n.wecom?.enabled !== undefined ? Boolean(n.wecom.enabled) : prev.notifications.wecom.enabled,
        webhook: mergeSecret(n.wecom?.webhook, prev.notifications.wecom.webhook),
      },
      feishu: {
        enabled: n.feishu?.enabled !== undefined ? Boolean(n.feishu.enabled) : prev.notifications.feishu.enabled,
        webhook: mergeSecret(n.feishu?.webhook, prev.notifications.feishu.webhook),
        secret: mergeSecret(n.feishu?.secret, prev.notifications.feishu.secret),
      },
      telegram: {
        enabled:
          n.telegram?.enabled !== undefined ? Boolean(n.telegram.enabled) : prev.notifications.telegram.enabled,
        botToken: mergeSecret(n.telegram?.botToken, prev.notifications.telegram.botToken),
        chatId:
          n.telegram?.chatId !== undefined ? String(n.telegram.chatId).trim() : prev.notifications.telegram.chatId,
        apiBase:
          n.telegram?.apiBase !== undefined
            ? String(n.telegram.apiBase).trim().replace(/\/+$/, "")
            : prev.notifications.telegram.apiBase,
      },
      discord: {
        enabled: n.discord?.enabled !== undefined ? Boolean(n.discord.enabled) : prev.notifications.discord.enabled,
        webhook: mergeSecret(n.discord?.webhook, prev.notifications.discord.webhook),
      },
      bark: {
        enabled: n.bark?.enabled !== undefined ? Boolean(n.bark.enabled) : prev.notifications.bark.enabled,
        server:
          n.bark?.server !== undefined
            ? String(n.bark.server).trim().replace(/\/+$/, "") || "https://api.day.app"
            : prev.notifications.bark.server,
        deviceKey: mergeSecret(n.bark?.deviceKey, prev.notifications.bark.deviceKey),
        group:
          n.bark?.group !== undefined ? String(n.bark.group).trim() : prev.notifications.bark.group,
      },
      webhook: {
        enabled: n.webhook?.enabled !== undefined ? Boolean(n.webhook.enabled) : prev.notifications.webhook.enabled,
        url: mergeSecret(n.webhook?.url, prev.notifications.webhook.url),
        secret: mergeSecret(n.webhook?.secret, prev.notifications.webhook.secret),
        headersJson:
          n.webhook?.headersJson !== undefined
            ? String(n.webhook.headersJson).trim()
            : prev.notifications.webhook.headersJson,
      },
    },
  };
}

export function sanitizeConfigForUI(cfg) {
  const clone = structuredClone(cfg);
  const mask = (v) => (v ? MASKED_PLACEHOLDER : "");
  clone.connection.gatewayApiKey = mask(clone.connection.gatewayApiKey);
  clone.connection._hasGatewayApiKey = Boolean(cfg.connection.gatewayApiKey);
  clone.connection.magpieWebKey = mask(clone.connection.magpieWebKey);
  clone.connection._hasMagpieWebKey = Boolean(cfg.connection.magpieWebKey);

  clone.notifications.dingtalk.webhook = mask(clone.notifications.dingtalk.webhook);
  clone.notifications.dingtalk.secret = mask(clone.notifications.dingtalk.secret);
  clone.notifications.dingtalk._configured = Boolean(cfg.notifications.dingtalk.webhook);

  clone.notifications.wecom.webhook = mask(clone.notifications.wecom.webhook);
  clone.notifications.wecom._configured = Boolean(cfg.notifications.wecom.webhook);

  clone.notifications.feishu.webhook = mask(clone.notifications.feishu.webhook);
  clone.notifications.feishu.secret = mask(clone.notifications.feishu.secret);
  clone.notifications.feishu._configured = Boolean(cfg.notifications.feishu.webhook);

  clone.notifications.telegram.botToken = mask(clone.notifications.telegram.botToken);
  clone.notifications.telegram._configured = Boolean(
    cfg.notifications.telegram.botToken && cfg.notifications.telegram.chatId,
  );

  clone.notifications.discord.webhook = mask(clone.notifications.discord.webhook);
  clone.notifications.discord._configured = Boolean(cfg.notifications.discord.webhook);

  clone.notifications.bark.deviceKey = mask(clone.notifications.bark.deviceKey);
  clone.notifications.bark._configured = Boolean(cfg.notifications.bark.deviceKey);

  clone.notifications.webhook.url = mask(clone.notifications.webhook.url);
  clone.notifications.webhook.secret = mask(clone.notifications.webhook.secret);
  clone.notifications.webhook._configured = Boolean(cfg.notifications.webhook.url);

  return clone;
}

export class ConfigStore {
  constructor(dataDir) {
    this.dataDir = getDataDir(dataDir);
    this.filePath = path.join(this.dataDir, "config.json");
    this.config = this.load();
  }

  ensureDir() {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
  }

  existsOnDisk() {
    return fs.existsSync(this.filePath);
  }

  load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
        return normalizeConfig(raw);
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
    this.ensureDir();
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.config, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
    try {
      fs.chmodSync(this.filePath, 0o600);
    } catch {
      // ignore on Windows
    }
    return this.config;
  }
}
