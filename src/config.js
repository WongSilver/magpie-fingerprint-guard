import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_PORT = 3489;
export const DEFAULT_FINGERPRINT_PORT = 3488;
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
      intervalMinutes: 120, // 默认每 2 小时巡检一轮
      onlyWorkHours: false, // 是否仅在指定时段巡检
      workStartHour: 8,
      workEndHour: 22,
      workDaysOnly: false, // 是否仅工作日（周一~周五）
      delayBetweenTargetsSec: 5, // 账号之间间隔秒数，避免瞬间打满上游
    },
    // 检测与判定规则
    detection: {
      confidenceThreshold: 70, // 置信度 >= 70% 判定疑似降智
      sampleParallel: 3,
      deadlineSeconds: 300,
      api: "auto",
      effort: "",
      serviceTier: "default",
      strict: false,
      onlyEnabledAccounts: true, // 默认仅巡检启用中的账号
      maxFingerprintHistory: 120, // 自动清理 page-fingerprint 历史上限（硬限制 200）
      autoCleanFingerprintHistory: true,
    },
    // 监控目标列表：不硬编码未来模型，由页面从已安装的模型指纹插件动态读取与勾选
    targets: [
      // 示例结构:
      // {
      //   id: "rule-codex-main",
      //   enabled: true,
      //   provider: "codex",
      //   model: "codex/gpt-6.3-astra",
      //   accountScope: "all_enabled", // "all_enabled" | "selected"
      //   accounts: [],
      //   allowedPredictions: [] // 可选等价/别名模型白名单
      // }
    ],
    // 二次确认策略
    recheck: {
      enabled: true,
      delayMinutes: 3, // 二次确认默认间隔 3 分钟
    },
    // 自动熔断策略
    fuse: {
      enabled: true,
      minActiveAccounts: 1, // 保底：池中最少保留 1 个启用中的账号
      durationHours: 0, // 0 = 停用直到手动恢复；>0 = 冷却 N 小时后 Magpie 自动恢复
      alertCooldownMinutes: 60, // 同一账号同一模型告警去重冷却时间
    },
    // 连接设置（留空即全自动发现本机已安装服务）
    connection: {
      fingerprintUrl: "", // 留空自动读取 page-fingerprint 插件端口 (默认 http://127.0.0.1:3488)
      magpieWebUrl: "", // 留空自动发现本机 Magpie Web 地址 (如 http://127.0.0.1:20800)
      magpieWebKey: "", // 留空自动继承 MAGPIE_WEB_KEY 环境变量
    },
    // 通知渠道
    notifications: {
      notifyOnSuspect: false, // 首次疑似降智是否先发预警（默认仅二次确认后发正式告警）
      notifyOnFalsePositive: false, // 复测恢复正常时是否发通知
      notifyOnError: false, // 采样网络失败/超时时是否发通知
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
  const prev = existing || def;
  const src = input && typeof input === "object" ? input : {};

  const s = src.schedule || {};
  const d = src.detection || {};
  const r = src.recheck || {};
  const f = src.fuse || {};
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
      deadlineSeconds: clampInt(d.deadlineSeconds ?? prev.detection.deadlineSeconds, 30, 900, def.detection.deadlineSeconds),
      api: ["auto", "chat_completions", "responses", "anthropic", "gemini"].includes(d.api)
        ? d.api
        : prev.detection.api || "auto",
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
    connection: {
      fingerprintUrl:
        c.fingerprintUrl !== undefined ? String(c.fingerprintUrl).trim().replace(/\/+$/, "") : prev.connection.fingerprintUrl,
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
      // Windows does not enforce POSIX chmod
    }
    return this.config;
  }
}
