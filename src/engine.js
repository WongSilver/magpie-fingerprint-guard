import { EventEmitter } from "node:events";
import { getFuseRecoveryMode, norm, stripProviderPrefix } from "./config.js";
import { buildJobDetailRecord, evaluateFingerprintJob, isAuthCredentialError, isModelMatch, makeErrorEvaluation } from "./evaluator.js";
import { resolveRequestHeaders } from "./headers.js";
import { sleepAbortable } from "./local-detector.js";
import { isMagpieQuotaCapError, isQuotaExhausted } from "./magpie-client.js";
import { dispatchNotifications, fmtBeijingTime } from "./notifier.js";
import { computeNextPatrolTimeMs, getBeijingHour, isWithinScheduleWindow } from "./scheduler.js";
import { scanUsageSpeedAsync } from "./speed-watch.js";

export { computeNextPatrolTimeMs, evaluateFingerprintJob, isAuthCredentialError, isModelMatch, isWithinScheduleWindow, stripProviderPrefix };

const RETRYABLE_COMPARE_VERDICTS = new Set(["error", "cancelled", "route_drift", "auth_invalid"]);

function stateKey(provider, account, model) {
  return `${provider}::${account || "_default"}::${model}`;
}

function canonicalRecheckKey(provider, account, model) {
  return `${norm(provider)}::${norm(account || "_default")}::${norm(model)}`;
}

function fuseKey(provider, account) {
  return `${provider}::${account}`;
}

function hasFreshCredentials(currentSeen, record) {
  const curMs = Date.parse(currentSeen || "");
  if (!Number.isFinite(curMs)) return false;
  const prevMs = Date.parse(record?.authInvalidSeenAt || "");
  if (Number.isFinite(prevMs)) return curMs > prevMs;
  const checkedMs = Date.parse(record?.lastCheckedAt || record?.fusedAt || "");
  return Number.isFinite(checkedMs) && curMs > checkedMs;
}

export class GuardEngine extends EventEmitter {
  constructor({
    configStore,
    stateStore,
    fpClient,
    magpieClient,
    notifyFn = dispatchNotifications,
    scanSpeedFn = scanUsageSpeedAsync,
  }) {
    super();
    this.configStore = configStore;
    this.stateStore = stateStore;
    this.fpClient = fpClient;
    this.magpieClient = magpieClient;
    this.notifyFn = notifyFn;
    this.scanSpeedFn = scanSpeedFn;

    this.patrolTimer = null;
    this.nextPatrolAt = null;
    this.gatewayOfflineStreak = 0;
    this.cooldownTimer = null;
    this.cooldownBootTimer = null;
    this.speedTimer = null;
    this.digestTimer = null;
    this.bankTimer = null;

    this.latestSpeedMetrics = {};
    this.lastProbeResult = stateStore?.state?.probeHistory?.[0] || null;
    this.lastCompletion = null;
    this.cooldownScanInFlight = false;
    this.reloginCheckedSeen = new Map();
    this.pendingRechecks = new Map();
    this.notificationBatches = new Map();
    this.activeRecheckBatchId = null;
    this.runningTask = null;
    this.pendingTaskCount = 0;
    this.queue = Promise.resolve();
    this.stopped = false;
  }

  isBusy() {
    return Boolean(this.runningTask) || this.pendingTaskCount > 0;
  }

  resolveStateKey(provider, account, model) {
    const exact = stateKey(provider, account, model);
    if (Object.hasOwn(this.stateStore.state.accountStates, exact)) return exact;
    const accLow = norm(account || "_default");
    const modLow = norm(model);
    for (const k of Object.keys(this.stateStore.state.accountStates)) {
      const st = this.stateStore.state.accountStates[k];
      if (st && st.provider === provider && norm(st.account || "_default") === accLow && norm(st.model) === modLow) {
        return k;
      }
    }
    return exact;
  }

  resolveFuseKey(provider, account) {
    const exact = fuseKey(provider, account);
    if (Object.hasOwn(this.stateStore.state.fusedAccounts, exact)) return exact;
    const accLow = norm(account);
    for (const k of Object.keys(this.stateStore.state.fusedAccounts)) {
      const rec = this.stateStore.state.fusedAccounts[k];
      if (rec && rec.provider === provider && norm(rec.account) === accLow) {
        return k;
      }
    }
    return exact;
  }

  recordCompletion({ type, level = "info", message }) {
    this.lastCompletion = {
      id: `done-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      at: new Date().toISOString(),
      type,
      level,
      message,
    };
  }

  emitUpdate(reason = "state") {
    this.emit("update", { reason, at: new Date().toISOString() });
  }

  updateAccountState(key, item, patch) {
    this.stateStore.state.accountStates[key] = {
      ...(this.stateStore.state.accountStates[key] || {}),
      provider: item.provider,
      providerName: item.providerName,
      agent: item.agent,
      account: item.account,
      model: item.model,
      ...patch,
    };
  }

  async ensureInitialRuleIfFirstRun() {
    if (this.configStore.get().targets.length > 0 || this.configStore.existsOnDisk()) return;
    try {
      const providers = await this.magpieClient.getSubscriptionProviders();
      const fpData = await this.fpClient.getModelsAndAccounts().catch(() => null);
      const fpModelIds = new Set((fpData?.models || []).map((m) => m.id));
      const autoTargets = [];

      for (const p of providers) {
        if (!p.accounts.length) continue;
        const firstChosen = p.chosenModels?.[0];
        const candidateId = firstChosen
          ? firstChosen.includes("/")
            ? firstChosen
            : `${p.id}/${firstChosen}`
          : (fpData?.models || []).find((m) => m.provider === p.id)?.id;

        if (candidateId && (fpModelIds.size === 0 || fpModelIds.has(candidateId))) {
          autoTargets.push({
            id: `rule-${p.id}-auto`,
            enabled: true,
            provider: p.id,
            model: candidateId,
            accountScope: "all_enabled",
            accounts: [],
            allowedPredictions: [],
          });
        }
      }
      if (autoTargets.length > 0) this.configStore.save({ targets: autoTargets });
    } catch {
      // ignore
    }
  }

  start() {
    this.stopped = false;
    this.ensureInitialRuleIfFirstRun()
      .catch(() => {})
      .finally(() => {
        if (this.stopped) return;
        this.restorePendingRechecks();
        this.rescheduleAll();
        this.fpClient?.ensureBankFreshInBackground?.();
        this.refreshSpeedMetricsOnly();
      });
  }

  isAutoGuardEnabled() {
    return this.configStore.get().enabled !== false;
  }

  restorePendingRechecks() {
    const saved = this.stateStore.state.pendingRechecks || {};
    if (!this.isAutoGuardEnabled()) {
      if (Object.keys(saved).length > 0) {
        this.stateStore.state.pendingRechecks = {};
        this.stateStore.save();
      }
      return;
    }
    const now = Date.now();
    const maxStaleMs = 30 * 60 * 1000;
    const normalized = {};
    let changed = false;

    for (const [rawKey, entry] of Object.entries(saved)) {
      const dueMs = Date.parse(entry?.dueAt || "");
      if (!entry?.model || !Number.isFinite(dueMs) || now - dueMs > maxStaleMs) {
        if (entry?.model) {
          const sk = this.resolveStateKey(entry.provider, entry.account, entry.model);
          if (this.stateStore.state.accountStates[sk]?.recheckDueAt) {
            this.stateStore.state.accountStates[sk].recheckDueAt = null;
          }
        }
        changed = true;
        continue;
      }
      const key = canonicalRecheckKey(entry.provider, entry.account, entry.model);
      if (key !== rawKey) changed = true;
      normalized[key] = entry;
      this.armRecheckTimer(key, entry, Math.max(5000, dueMs - now));
    }

    if (changed) {
      this.stateStore.state.pendingRechecks = normalized;
      this.stateStore.save();
    }
  }

  clearAuxTimers() {
    if (this.cooldownBootTimer) {
      clearTimeout(this.cooldownBootTimer);
      this.cooldownBootTimer = null;
    }
    for (const key of ["cooldownTimer", "speedTimer", "digestTimer", "bankTimer"]) {
      if (this[key]) {
        clearInterval(this[key]);
        this[key] = null;
      }
    }
  }

  stop() {
    this.stopped = true;
    if (this.patrolTimer) {
      clearTimeout(this.patrolTimer);
      this.patrolTimer = null;
    }
    this.clearAuxTimers();
    this.nextPatrolAt = null;
    for (const item of this.pendingRechecks.values()) {
      if (item.timer) clearTimeout(item.timer);
    }
    this.pendingRechecks.clear();
    this.notificationBatches.clear();
    this.runningTask?.abortController?.abort();
  }

  pauseAutomation() {
    if (this.patrolTimer) {
      clearTimeout(this.patrolTimer);
      this.patrolTimer = null;
    }
    this.nextPatrolAt = null;
    this.clearAuxTimers();
    for (const item of this.pendingRechecks.values()) {
      if (item.timer) clearTimeout(item.timer);
    }
    this.pendingRechecks.clear();
    let stateDirty = false;
    if (Object.keys(this.stateStore.state.pendingRechecks || {}).length > 0) {
      this.stateStore.state.pendingRechecks = {};
      stateDirty = true;
    }
    for (const st of Object.values(this.stateStore.state.accountStates || {})) {
      if (st && st.recheckDueAt) {
        st.recheckDueAt = null;
        stateDirty = true;
      }
    }
    if (stateDirty) this.stateStore.save();
    for (const k of [...this.notificationBatches.keys()]) {
      if (k.startsWith("recheck:")) this.notificationBatches.delete(k);
    }
    const autoTaskTypes = new Set(["scheduled_patrol", "recheck", "cooldown_recheck", "speed_triggered_check"]);
    if (this.runningTask && autoTaskTypes.has(this.runningTask.type)) {
      this.runningTask.cancelling = true;
      this.runningTask.abortController?.abort();
    }
    this.rescheduleAuxTimers();
    this.emitUpdate("guard_paused");
  }

  rescheduleAll() {
    this.reschedulePatrol();
    this.rescheduleAuxTimers();
  }

  reschedulePatrol({ overrideDelayMs = null } = {}) {
    if (this.patrolTimer) {
      clearTimeout(this.patrolTimer);
      this.patrolTimer = null;
    }
    const cfg = this.configStore.get();
    if (this.stopped || !this.isAutoGuardEnabled() || !cfg.schedule.enabled) {
      this.nextPatrolAt = null;
      this.emitUpdate("schedule");
      return;
    }

    // Do not arm a duplicate timer while a patrol is actively running; its finally block will reschedule cleanly.
    if (this.runningTask && (this.runningTask.type === "manual_patrol" || this.runningTask.type === "scheduled_patrol")) {
      this.nextPatrolAt = null;
      this.emitUpdate("schedule");
      return;
    }

    const nowMs = Date.now();
    const targetMs = computeNextPatrolTimeMs(cfg.schedule, this.stateStore.state.lastPatrolAt, nowMs, { overrideDelayMs });
    this.nextPatrolAt = new Date(targetMs).toISOString();

    const maxStepMs = 6 * 60 * 60 * 1000;
    const armDelayMs = Math.min(Math.max(1000, targetMs - nowMs), maxStepMs);
    this.patrolTimer = setTimeout(() => {
      this.patrolTimer = null;
      if (this.stopped) return;
      if (Date.now() + 5000 < targetMs) {
        this.reschedulePatrol({ overrideDelayMs });
        return;
      }
      this.runScheduledPatrol().catch((err) => console.warn(`[fingerprint-guard] Scheduled patrol error: ${err?.message || err}`));
    }, armDelayMs);
    if (typeof this.patrolTimer.unref === "function") this.patrolTimer.unref();
    this.emitUpdate("schedule");
  }

  hasAuthInvalidAccounts() {
    for (const st of Object.values(this.stateStore.state.accountStates || {})) {
      if (st?.status === "auth_invalid" && st.account) return true;
    }
    for (const rec of Object.values(this.stateStore.state.fusedAccounts || {})) {
      if (rec && !rec.restoredAt && rec.reasonType === "auth_invalid") return true;
    }
    return false;
  }

  rescheduleAuxTimers() {
    this.clearAuxTimers();
    if (this.stopped) return;
    const cfg = this.configStore.get();
    const autoOn = this.isAutoGuardEnabled();

    const startInterval = (fn, ms) => {
      const t = setInterval(fn, ms);
      if (typeof t.unref === "function") t.unref();
      return t;
    };

    if (autoOn && (cfg.cooldownRecheck?.enabled || cfg.schedule?.enabled)) {
      this.cooldownTimer = startInterval(
        () => this.runDueCooldownRechecks().catch((e) => console.warn(`[fingerprint-guard] Cooldown recheck error: ${e?.message || e}`)),
        15 * 60 * 1000,
      );
      // Run an initial due-check shortly after startup so periodic host restarts cannot starve cooldown probes or re-login checks.
      const hasFused = Object.values(this.stateStore.state.fusedAccounts || {}).some((rec) => rec && !rec.restoredAt);
      if ((cfg.cooldownRecheck?.enabled && hasFused) || this.hasAuthInvalidAccounts()) {
        this.cooldownBootTimer = setTimeout(() => {
          this.cooldownBootTimer = null;
          if (!this.stopped) {
            this.runDueCooldownRechecks().catch((e) => console.warn(`[fingerprint-guard] Cooldown recheck error: ${e?.message || e}`));
          }
        }, 45 * 1000);
        if (typeof this.cooldownBootTimer.unref === "function") this.cooldownBootTimer.unref();
      }
    }
    if (autoOn && cfg.speedWatch?.enabled) {
      this.speedTimer = startInterval(
        () => this.runSpeedWatchScan().catch((e) => console.warn(`[fingerprint-guard] Speed watch error: ${e?.message || e}`)),
        Math.max(5, cfg.speedWatch.intervalMinutes || 20) * 60 * 1000,
      );
    }
    if (autoOn && cfg.digest?.enabled) {
      this.digestTimer = startInterval(
        () => this.maybeSendDailyDigest().catch((e) => console.warn(`[fingerprint-guard] Daily digest error: ${e?.message || e}`)),
        5 * 60 * 1000,
      );
    }
    if (cfg.bank?.autoCheck !== false && typeof this.fpClient?.ensureBankFreshInBackground === "function") {
      this.bankTimer = startInterval(() => this.fpClient.ensureBankFreshInBackground(), 6 * 60 * 60 * 1000);
    }
  }

  async refreshSpeedMetricsOnly() {
    try {
      const cfg = this.configStore.get();
      const res = await Promise.resolve(
        this.scanSpeedFn({
          spikePercent: cfg.speedWatch?.spikePercent ?? 25,
          minRecentSamples: cfg.speedWatch?.minRecentSamples ?? 8,
        }),
      );
      this.latestSpeedMetrics = res?.metrics || {};
    } catch {
      // ignore
    }
  }

  async runSpeedWatchScan({ manual = false } = {}) {
    const cfg = this.configStore.get();
    if (!manual && (!this.isAutoGuardEnabled() || !cfg.speedWatch?.enabled)) {
      return { scanned: false, logFound: false, metricsCount: 0, triggered: [] };
    }
    const scanRes = await Promise.resolve(
      this.scanSpeedFn({
        spikePercent: cfg.speedWatch?.spikePercent ?? 25,
        minRecentSamples: cfg.speedWatch?.minRecentSamples ?? 8,
      }),
    );
    const metrics = scanRes?.metrics || {};
    const anomalies = scanRes?.anomalies || [];
    const logFound = scanRes?.logFound !== false;
    const metricsCount = Object.keys(metrics).length;

    this.latestSpeedMetrics = metrics;
    this.stateStore.state.lastSpeedScanAt = new Date().toISOString();
    this.stateStore.save();

    if (!anomalies.length) {
      this.emitUpdate("speed_scan");
      return { scanned: true, logFound, metricsCount, triggered: [] };
    }

    const enabledRules = (cfg.targets || []).filter((r) => r.enabled);
    if (!enabledRules.length) return { scanned: true, logFound, metricsCount, triggered: [] };

    const subProviders = await this.magpieClient.getSubscriptionProviders().catch(() => []);
    const enabledAccountSet = new Set();
    for (const p of subProviders) {
      for (const a of p.accounts || []) {
        if (a.enabled && !isQuotaExhausted(a)) enabledAccountSet.add(`${p.id}::${norm(a.user)}`);
      }
    }

    const cooldownMs = (cfg.speedWatch?.cooldownMinutes || 60) * 60 * 1000;
    const triggered = [];

    for (const anom of anomalies) {
      if (this.stopped || (!manual && !this.isAutoGuardEnabled())) break;
      const rule = enabledRules.find(
        (r) => r.provider === anom.provider && norm(stripProviderPrefix(r.model)) === norm(anom.modelBase),
      );
      if (!rule) continue;
      if (anom.anomaly === "model_moved" && isModelMatch(rule.model, anom.movedTo, "", rule.allowedPredictions)) continue;
      if (subProviders.length > 0 && !enabledAccountSet.has(`${anom.provider}::${norm(anom.account)}`)) continue;
      if (rule.accountScope === "selected" && rule.accounts.length > 0 && !rule.accounts.some((x) => norm(x) === norm(anom.account))) {
        continue;
      }

      const key = this.resolveStateKey(anom.provider, anom.account, rule.model);
      const rkey = canonicalRecheckKey(anom.provider, anom.account, rule.model);
      const stStatus = this.stateStore.state.accountStates[key]?.status;
      if (this.pendingRechecks.has(rkey) || stStatus === "degraded" || stStatus === "auth_invalid") continue;

      const lastTrig = this.stateStore.state.speedTriggerCooldowns[key] ? Date.parse(this.stateStore.state.speedTriggerCooldowns[key]) : 0;
      if (Date.now() - lastTrig < cooldownMs) continue;

      this.stateStore.state.speedTriggerCooldowns[key] = new Date().toISOString();
      this.stateStore.addEvent({
        type: "speed_anomaly_triggered",
        level: "warning",
        provider: anom.provider,
        account: anom.account,
        model: rule.model,
        title: `速度/模型异常，提前触发指纹精测：${anom.account}`,
        detail: anom.reason,
      });
      triggered.push({ provider: anom.provider, account: anom.account, model: rule.model, reason: anom.reason });

      this.runSingleCheckNow({
        provider: anom.provider,
        account: anom.account,
        model: rule.model,
        allowFuse: true,
        trigger: "speed_watch",
      }).catch(() => {});
    }

    this.emitUpdate("speed_scan");
    return { scanned: true, logFound, metricsCount, triggered };
  }

  async runDueCooldownRechecks({ force = false } = {}) {
    const cfg = this.configStore.get();
    if (!force && (!this.isAutoGuardEnabled() || (!cfg.cooldownRecheck?.enabled && !this.hasAuthInvalidAccounts()))) return [];
    if (this.cooldownScanInFlight) return [];
    this.cooldownScanInFlight = true;
    try {
      if (typeof this.fpClient?.checkHealth === "function" && !(await this.fpClient.checkHealth())?.ok) return [];

      const subProviders = await this.magpieClient.getSubscriptionProviders({ forceQuotas: true }).catch(() => []);
      if (!subProviders.length) return [];

      this.reconcileFusedAccounts(subProviders);

      const checked = [];
      const cooldownBatchKey = `cooldown:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

      try {
        for (const [fk, rec] of Object.entries(this.stateStore.state.fusedAccounts || {})) {
          const liveCfg = this.configStore.get();
          if (this.stopped || (!force && !this.isAutoGuardEnabled())) break;
          if (!rec || rec.restoredAt) continue;

          const pInfo = subProviders.find((p) => p.id === rec.provider);
          const accInfo = pInfo?.accounts?.find((a) => norm(a.user) === norm(rec.account));
          if (!accInfo || accInfo.enabled) {
            rec.restoredAt = new Date().toISOString();
            rec.recoveredReady = false;
            this.stateStore.state.fusedAccounts[fk] = rec;
            this.stateStore.save();
            continue;
          }
          if (isQuotaExhausted(accInfo)) continue;

          const isAuthFused = rec.reasonType === "auth_invalid";
          const reloginFresh = isAuthFused && hasFreshCredentials(accInfo.seen, rec);
          if (!force && isAuthFused && !reloginFresh) continue;
          if (!force && !isAuthFused && !liveCfg.cooldownRecheck?.enabled) continue;

          const intervalMs = Math.max(1, Number(liveCfg.cooldownRecheck?.intervalHours || 12)) * 3600 * 1000;
          const lastTs = Date.parse(rec.lastCooldownCheckAt || rec.fusedAt || "");
          if (!force && !reloginFresh && Number.isFinite(lastTs) && Date.now() - lastTs < intervalMs) continue;

          const outcome = await this.enqueue(async () => {
            const curCfg = this.configStore.get();
            if (this.stopped || (!force && (!this.isAutoGuardEnabled() || (!reloginFresh && !curCfg.cooldownRecheck?.enabled)))) {
              return { status: "cancelled" };
            }
            const abortController = new AbortController();
            this.runningTask = {
              type: "cooldown_recheck",
              startedAt: new Date().toISOString(),
              total: 1,
              progress: 0,
              current: { provider: rec.provider, account: rec.account, model: rec.model },
              cancelling: false,
              abortController,
            };
            this.emitUpdate("cooldown_start");
            try {
              const rule = (curCfg.targets || []).find((r) => r.model === rec.model && r.provider === rec.provider) || {
                provider: rec.provider,
                model: rec.model,
                allowedPredictions: [],
              };
              return await this.executeCooldownCheck(
                {
                  rule,
                  provider: rec.provider,
                  providerName: rec.providerName || pInfo?.name || rec.provider,
                  agent: rec.agent || pInfo?.agent || rec.provider,
                  account: rec.account,
                  seen: accInfo.seen || null,
                  model: rec.model,
                },
                fk,
                abortController.signal,
                { notifyBatchKey: cooldownBatchKey },
              );
            } finally {
              this.runningTask = null;
              this.emitUpdate("cooldown_done");
            }
          });

          checked.push({ account: rec.account, ...outcome });
        }
      } finally {
        await this.flushNotificationBatch(cooldownBatchKey);
      }
      return checked;
    } finally {
      this.cooldownScanInFlight = false;
    }
  }

  async detectAndEvaluateWithRetry(item, { signal, retryDelayMs = 8000, kind = "patrol" } = {}) {
    const cfg = this.configStore.get();
    const configuredRetries = Math.max(0, Math.min(3, Number(cfg.detection?.retryOnError ?? 1)));
    const outerRetries = this.fpClient?.handlesSampleRetries ? 0 : configuredRetries;
    let lastEval = null;
    let lastJob = null;
    let lastDurationMs = null;

    const onProgress = (progress) => {
      if (this.runningTask) {
        this.runningTask.sampleProgress = progress;
        this.emitUpdate("sample_progress");
      }
    };

    const persistLastJob = () => {
      if (!lastJob || !lastEval?.jobId || typeof this.stateStore?.saveJobDetail !== "function") return;
      const detail = buildJobDetailRecord(lastJob, lastEval, {
        kind,
        provider: item.provider || "",
        account: item.account || "",
        model: item.model,
        api: cfg.detection.api || "auto",
        durationMs: lastDurationMs,
      });
      if (detail) this.stateStore.saveJobDetail(detail);
    };

    for (let attempt = 0; attempt <= outerRetries; attempt++) {
      if (signal?.aborted) throw new Error("Aborted");
      if (attempt > 0 && retryDelayMs > 0) await sleepAbortable(retryDelayMs, signal);

      const attemptStartedAt = Date.now();
      try {
        const job = await this.fpClient.runSingleDetection(
          {
            model: item.model,
            account: item.account || undefined,
            api: cfg.detection.api,
            effort: cfg.detection.effort,
            serviceTier: cfg.detection.serviceTier,
            strict: cfg.detection.strict,
            sampleParallel: cfg.detection.sampleParallel,
            deadlineSeconds: cfg.detection.deadlineSeconds,
            retryOnError: configuredRetries,
            headerPreset: cfg.detection.headerPreset || "none",
            customHeaders: cfg.detection.customHeaders || "",
          },
          { signal, onProgress },
        );
        const evaluation = evaluateFingerprintJob(job, item.model, {
          confidenceThreshold: cfg.detection.confidenceThreshold,
          allowedPredictions: item.rule?.allowedPredictions || [],
        });
        lastEval = evaluation;
        lastJob = job;
        lastDurationMs = Date.now() - attemptStartedAt;
        if (evaluation.verdict !== "error") {
          persistLastJob();
          return evaluation;
        }
      } catch (err) {
        if (signal?.aborted) throw err;
        lastEval = makeErrorEvaluation(item.model, err?.message || String(err));
        lastJob = null;
        lastDurationMs = Date.now() - attemptStartedAt;
      }
    }

    persistLastJob();
    return lastEval;
  }

  async executeCooldownCheck(item, fk, signal, { notifyBatchKey = null } = {}) {
    const cfg = this.configStore.get();
    const rec = this.stateStore.state.fusedAccounts[fk];
    if (!rec) return { status: "skipped" };

    let evaluation;
    try {
      evaluation = await this.detectAndEvaluateWithRetry(item, { signal, kind: "cooldown" });
    } catch (err) {
      if (signal?.aborted) return { status: "cancelled" };
      rec.lastCooldownCheckAt = new Date().toISOString();
      this.stateStore.save();
      return { status: "error", error: err?.message || String(err) };
    }
    if (signal?.aborted) return { status: "cancelled" };

    const nowIso = new Date().toISOString();
    rec.lastCooldownCheckAt = nowIso;
    const key = this.resolveStateKey(item.provider, item.account, item.model);

    if (evaluation.verdict === "ok") {
      const autoRestore = Boolean(cfg.cooldownRecheck?.autoRestore);
      let restored = false;
      let actionText = "可前往面板恢复启用";

      if (autoRestore) {
        try {
          await this.magpieClient.enableAccount({ agent: item.agent, user: item.account });
          rec.restoredAt = nowIso;
          rec.recoveredReady = false;
          restored = true;
          actionText = "已自动重新启用";
        } catch (err) {
          rec.recoveredReady = true;
          actionText = `自动启用失败，请手动恢复`;
        }
      } else {
        rec.recoveredReady = true;
        rec.recoveredAt = nowIso;
      }

      this.reloginCheckedSeen.delete(key);
      this.reloginCheckedSeen.delete(`fused::${fk}`);
      rec.authInvalidSeenAt = null;
      if (rec.reasonType === "auth_invalid") rec.reasonType = "degraded";
      this.updateAccountState(key, item, {
        status: restored ? "healthy" : "recovered_ready",
        lastCheckedAt: nowIso,
        lastPrediction: evaluation.prediction,
        lastProbability: evaluation.probability,
        lastJobId: evaluation.jobId,
        lastReason: evaluation.reason,
        lastCheckError: null,
        authInvalidSeenAt: null,
        lastAuthAlertAt: null,
        consecutiveDegraded: 0,
        lastFuseAction: null,
        lastFuseSummary: null,
      });

      let notifyResults = [];
      if (restored || !rec.recoveryNotifiedAt) {
        rec.recoveryNotifiedAt = nowIso;
        notifyResults = await this.sendOrBufferNotification(
          cfg,
          {
            type: "cooldown_recovered",
            level: "success",
            at: nowIso,
            provider: item.provider,
            providerName: item.providerName,
            account: item.account,
            model: item.model,
            prediction: evaluation.prediction,
            probability: evaluation.probability,
            jobId: evaluation.jobId,
            restored,
            title: restored ? "✅ 账号已恢复并启用" : "✅ 熔断账号已恢复",
            shortAction: actionText,
          },
          notifyBatchKey,
        );
      }

      this.stateStore.addEvent({
        type: restored ? "cooldown_auto_restored" : "cooldown_recovered",
        level: "success",
        provider: item.provider,
        providerName: item.providerName,
        account: item.account,
        model: item.model,
        prediction: evaluation.prediction,
        probability: evaluation.probability,
        jobId: evaluation.jobId,
        notifyResults,
        title: restored ? `冷却复测恢复并已自动启用：${item.account}` : `冷却复测已恢复真模型：${item.account}`,
        detail: `${evaluation.reason}；${actionText}`,
      });
      return { status: "recovered", restored, evaluation };
    }

    rec.recoveredReady = false;
    const prevState = this.stateStore.state.accountStates[key] || {};
    if (evaluation.verdict === "route_drift") {
      if (prevState.status === "degraded") {
        this.updateAccountState(key, item, {
          lastCheckedAt: nowIso,
          lastCheckError: evaluation.reason,
        });
      } else {
        this.updateAccountState(key, item, {
          status: "route_drift",
          lastCheckedAt: nowIso,
          lastJobId: evaluation.jobId,
          lastReason: evaluation.reason,
        });
      }
      this.stateStore.addEvent({
        type: "check_route_drift",
        level: "warning",
        provider: item.provider,
        providerName: item.providerName,
        account: item.account,
        model: item.model,
        jobId: evaluation.jobId,
        title: `冷却复测路由漂移（未命中目标通道）：${item.account}`,
        detail: evaluation.reason,
      });
      return { status: "route_drift", evaluation };
    }
    if (evaluation.verdict === "auth_invalid") {
      rec.reasonType = "auth_invalid";
      rec.authInvalidSeenAt = item.seen || rec.authInvalidSeenAt || null;
      this.updateAccountState(key, item, {
        status: "auth_invalid",
        lastCheckedAt: nowIso,
        lastJobId: evaluation.jobId,
        lastReason: evaluation.reason,
        lastCheckError: evaluation.reason,
        authInvalidSeenAt: item.seen || prevState.authInvalidSeenAt || null,
      });
      this.stateStore.addEvent({
        type: "auth_invalid",
        level: "critical",
        provider: item.provider,
        providerName: item.providerName,
        account: item.account,
        model: item.model,
        jobId: evaluation.jobId,
        title: `冷却复测发现账号凭证失效（需重新登录）：${item.account}`,
        detail: evaluation.reason,
      });
      return { status: "auth_invalid", evaluation };
    }
    if (evaluation.verdict === "degraded" && rec.reasonType === "auth_invalid") {
      rec.reasonType = "degraded";
      rec.authInvalidSeenAt = null;
    }
    if (evaluation.verdict === "error" && (prevState.status === "degraded" || prevState.status === "auth_invalid")) {
      this.updateAccountState(key, item, {
        lastCheckedAt: nowIso,
        lastCheckError: evaluation.reason,
      });
    } else {
      this.updateAccountState(key, item, {
        status: evaluation.verdict,
        lastCheckedAt: nowIso,
        lastPrediction: evaluation.prediction,
        lastProbability: evaluation.probability,
        lastJobId: evaluation.jobId,
        lastReason: evaluation.reason,
        ...(evaluation.verdict === "degraded" ? { lastCheckError: null, authInvalidSeenAt: null } : {}),
      });
    }
    this.stateStore.addEvent({
      type: evaluation.verdict === "error" ? "cooldown_check_error" : "cooldown_still_degraded",
      level: evaluation.verdict === "error" ? "warning" : "info",
      provider: item.provider,
      providerName: item.providerName,
      account: item.account,
      model: item.model,
      prediction: evaluation.prediction,
      probability: evaluation.probability,
      jobId: evaluation.jobId,
      title:
        evaluation.verdict === "error"
          ? `冷却复测采样出错（下周期再试）：${item.account}`
          : `冷却复测仍处于降智（继续静置）：${item.account}`,
      detail: evaluation.reason,
    });
    return { status: evaluation.verdict, evaluation };
  }

  detectConcurrentProxyRisk(provider, currentAccount, nowMs = Date.now(), windowMs = 60 * 60 * 1000) {
    const affected = new Set();
    if (currentAccount) affected.add(norm(currentAccount));
    for (const st of Object.values(this.stateStore.state.accountStates || {})) {
      if (!st || st.provider !== provider || !st.account || !["degraded", "suspect"].includes(st.status)) continue;
      const t = Date.parse(st.lastCheckedAt || "");
      if (Number.isFinite(t) && nowMs - t <= windowMs) affected.add(norm(st.account));
    }
    if (affected.size < 2) return null;

    const accounts = [...affected];
    const hint = `同组 ${accounts.length} 号并发降智，请排查代理`;
    this.stateStore.state.proxyRiskAlerts[provider] = {
      at: new Date(nowMs).toISOString(),
      provider,
      count: accounts.length,
      accounts,
      hint,
    };
    this.stateStore.save();
    return { count: accounts.length, accounts, hint };
  }

  async sendDailyDigest({ trigger = "schedule", now = new Date() } = {}) {
    const cfg = this.configStore.get();
    const nowIso = now.toISOString();
    const cutoff = now.getTime() - 24 * 60 * 60 * 1000;
    const recentEvents = (this.stateStore.state.events || []).filter((e) => Date.parse(e.at || "") >= cutoff);

    let okCount = 0;
    let degradedCount = 0;
    let fusedCount = 0;
    let recoveredCount = 0;
    for (const e of recentEvents) {
      if (e.type === "check_ok" || e.type === "recheck_recovered") okCount++;
      else if (e.type === "account_fused") {
        degradedCount++;
        fusedCount++;
      } else if (e.type === "confirmed_degraded") degradedCount++;
      else if (
        e.type === "cooldown_recovered" ||
        e.type === "cooldown_auto_restored" ||
        e.type === "degraded_recovered" ||
        e.type === "auth_relogin_recovered"
      ) {
        recoveredCount++;
      }
    }

    let enabledTotal = 0;
    let pausedTotal = 0;
    let lowestQuota = null;
    for (const p of await this.magpieClient.getSubscriptionProviders().catch(() => [])) {
      for (const a of p.accounts || []) {
        if (a.enabled) {
          enabledTotal++;
          for (const w of a.quotas || []) {
            if (w.remaining !== null && (!lowestQuota || w.remaining < lowestQuota.remaining)) {
              lowestQuota = { account: a.user, window: w.name, remaining: w.remaining };
            }
          }
        } else {
          pausedTotal++;
        }
      }
    }

    const activeFused = Object.values(this.stateStore.state.fusedAccounts || {}).filter((x) => !x.restoredAt).length;
    const statsParts = [`正常 ${okCount}`, `降智 ${degradedCount}`];
    if (fusedCount) statsParts.push(`熔断 ${fusedCount}`);
    if (recoveredCount) statsParts.push(`恢复 ${recoveredCount}`);
    const customLines = [
      `**24h 巡检**：${okCount + degradedCount} 次（${statsParts.join(" · ")}）`,
      `**账号池**：在线 ${enabledTotal} · 熔断 ${activeFused}${pausedTotal > activeFused ? ` · 暂停 ${pausedTotal - activeFused}` : ""}`,
    ];
    if (lowestQuota) {
      const win = lowestQuota.window === "7 days" ? "7d" : lowestQuota.window === "5 hours" ? "5h" : lowestQuota.window || "";
      customLines.push(`**最低额度**：${lowestQuota.account}（${win ? `${win} ` : ""}剩 ${lowestQuota.remaining}%）`);
    }

    const notifyResults = await this.notifyFn(cfg.notifications, {
      type: "daily_digest",
      level: activeFused > 0 ? "warning" : "info",
      at: nowIso,
      title: "📊 每日巡检简报",
      customLines,
    }).catch((e) => [{ channel: "dispatch", ok: false, error: e?.message || String(e) }]);

    if (trigger === "schedule") {
      this.stateStore.state.lastDigestDate = fmtBeijingTime(nowIso, { dateOnly: true });
    }
    this.stateStore.addEvent({
      type: "daily_digest",
      level: "info",
      trigger,
      notifyResults,
      title: "已发送每日巡检简报",
      detail: customLines.map((l) => l.replaceAll("**", "")).join("；"),
    });
    this.emitUpdate("digest_sent");
    return { ok: true, lines: customLines, notifyResults };
  }

  async maybeSendDailyDigest(now = new Date()) {
    const cfg = this.configStore.get();
    if (!this.isAutoGuardEnabled() || !cfg.digest?.enabled) return false;
    if (this.stateStore.state.lastDigestDate === fmtBeijingTime(now.toISOString(), { dateOnly: true })) return false;
    if (getBeijingHour(now) < Number(cfg.digest.hour ?? 9)) return false;
    await this.sendDailyDigest({ trigger: "schedule", now });
    return true;
  }

  async runScheduledPatrol() {
    const cfg = this.configStore.get();
    if (!this.isAutoGuardEnabled() || !cfg.schedule.enabled || this.stopped) return;
    let overrideDelayMs = null;
    try {
      if (!isWithinScheduleWindow(cfg.schedule, new Date())) {
        this.gatewayOfflineStreak = 0;
        if (this.stateStore.state.events[0]?.type !== "patrol_skipped") {
          this.stateStore.addEvent({ type: "patrol_skipped", level: "info", title: "定时巡检跳过（不在工作时段内）" });
        }
        return;
      }
      const res = await this.runPatrol({ trigger: "schedule" });
      if (res?.skipped === "gateway_unavailable") {
        this.gatewayOfflineStreak = Math.min(this.gatewayOfflineStreak + 1, 3);
        overrideDelayMs = this.gatewayOfflineStreak * 5 * 60 * 1000;
      } else {
        this.gatewayOfflineStreak = 0;
      }
    } finally {
      this.reschedulePatrol({ overrideDelayMs });
    }
  }

  enqueue(fn) {
    this.pendingTaskCount++;
    const run = async () => {
      try {
        return await fn();
      } finally {
        this.pendingTaskCount = Math.max(0, this.pendingTaskCount - 1);
      }
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  async resolvePatrolItems(cfg) {
    const enabledRules = (cfg.targets || []).filter((r) => r.enabled);
    if (!enabledRules.length) return [];

    const subProviders = await this.magpieClient.getSubscriptionProviders({ forceQuotas: true }).catch(() => []);
    const providerMap = new Map(subProviders.map((p) => [p.id, p]));
    const fpAccounts = subProviders.length === 0
      ? (await this.fpClient.getModelsAndAccounts().catch(() => null))?.accounts || []
      : [];

    const items = [];
    for (const rule of enabledRules) {
      const pInfo = providerMap.get(rule.provider);
      if (pInfo?.accounts.length) {
        let candidates = pInfo.accounts;
        if (rule.accountScope === "selected" && rule.accounts.length > 0) {
          const wanted = new Set(rule.accounts.map(norm));
          candidates = candidates.filter((a) => wanted.has(norm(a.user)));
        }
        const activePoolCount = pInfo.accounts.filter((a) => a.enabled && !isQuotaExhausted(a)).length;
        candidates = candidates.filter((a) => a.enabled && !isQuotaExhausted(a));
        for (const acc of candidates) {
          items.push({
            rule,
            provider: pInfo.id,
            providerName: pInfo.name,
            agent: pInfo.agent,
            account: acc.user,
            accountEnabled: acc.enabled,
            activePoolCount,
            seen: acc.seen || null,
            model: rule.model,
          });
        }
      } else {
        let matched = fpAccounts.filter((a) => a.provider === rule.provider);
        if (rule.accountScope === "selected" && rule.accounts.length > 0) {
          const wanted = new Set(rule.accounts.map(norm));
          matched = matched.filter((a) => wanted.has(norm(a.id)));
        }
        if (matched.length > 0) {
          for (const acc of matched) {
            items.push({ rule, provider: rule.provider, providerName: rule.provider, agent: rule.provider, account: acc.id, accountEnabled: true, model: rule.model });
          }
        } else {
          items.push({ rule, provider: rule.provider, providerName: rule.provider, agent: rule.provider, account: "", accountEnabled: true, model: rule.model });
        }
      }
    }
    if (Array.isArray(cfg.accountOrder) && cfg.accountOrder.length > 0 && items.length > 1) {
      const orderMap = new Map(cfg.accountOrder.map((k, i) => [norm(k), i]));
      items.sort((a, b) => {
        const ka = a.account ? `${a.provider}::${norm(a.account)}` : `api::${a.provider}::${norm(a.model)}`;
        const kb = b.account ? `${b.provider}::${norm(b.account)}` : `api::${b.provider}::${norm(b.model)}`;
        const ia = orderMap.has(ka) ? orderMap.get(ka) : Number.MAX_SAFE_INTEGER;
        const ib = orderMap.has(kb) ? orderMap.get(kb) : Number.MAX_SAFE_INTEGER;
        return ia - ib;
      });
    }
    return items;
  }

  shouldSkipScheduledItem(item, cfg, nowMs = Date.now()) {
    const key = this.resolveStateKey(item.provider, item.account, item.model);
    const st = this.stateStore.state.accountStates[key];
    if (!st) return null;
    if (st.status === "auth_invalid") {
      if (item.account) {
        return hasFreshCredentials(item.seen, st) ? null : "auth_invalid";
      }
      if (!cfg.cooldownRecheck?.enabled) return "auth_invalid";
      const intervalMs = Math.max(1, Number(cfg.cooldownRecheck.intervalHours || 12)) * 3600 * 1000;
      const lastTs = Date.parse(st.lastCheckedAt || "");
      return Number.isFinite(lastTs) && nowMs - lastTs < intervalMs ? "auth_invalid" : null;
    }
    if (st.status !== "degraded") return null;

    if (
      cfg.fuse?.enabled &&
      item.account &&
      st.lastFuseAction === "protected_last_account" &&
      Number.isFinite(item.activePoolCount) &&
      item.activePoolCount - 1 >= cfg.fuse.minActiveAccounts
    ) {
      return null;
    }

    if (!cfg.cooldownRecheck?.enabled) return "degraded_resting";
    const intervalMs = Math.max(1, Number(cfg.cooldownRecheck.intervalHours || 12)) * 3600 * 1000;
    const lastTs = Date.parse(st.lastCheckedAt || "");
    if (Number.isFinite(lastTs) && nowMs - lastTs < intervalMs) return "degraded_resting";
    return null;
  }

  async runPatrol({ trigger = "manual", skipHealthCheck = false, preResolvedItems = null } = {}) {
    return this.enqueue(async () => {
      const cfg = this.configStore.get();
      const emptySummary = (skipped) => ({ trigger, skipped, total: 0, ok: 0, suspect: 0, degraded: 0, uncertain: 0, error: 0 });
      if (this.stopped) return emptySummary("stopped");
      if (trigger === "schedule") {
        if (!this.isAutoGuardEnabled() || !cfg.schedule.enabled) return emptySummary("disabled");
        const intervalMs = Math.max(5, Number(cfg.schedule.intervalMinutes || 120)) * 60 * 1000;
        const last = this.stateStore.state.lastPatrolAt ? Date.parse(this.stateStore.state.lastPatrolAt) : NaN;
        if (Number.isFinite(last) && Date.now() - last < Math.min(intervalMs * 0.5, 5 * 60 * 1000)) {
          return emptySummary("recent");
        }
      }
      const startedAt = Date.now();

      if (!skipHealthCheck && typeof this.fpClient?.checkHealth === "function") {
        const fpHealth = await this.fpClient.checkHealth();
        if (!fpHealth?.ok) {
          const summary = emptySummary("gateway_unavailable");
          if (this.stateStore.state.events[0]?.type !== "patrol_skipped_gateway") {
            this.stateStore.addEvent({
              type: "patrol_skipped_gateway",
              level: "warning",
              trigger,
              title: "巡检跳过：Magpie 本地网关未就绪",
              detail: `${fpHealth?.error || "无法连接 Magpie 本地网关"}。未触发任何熔断。`,
            });
          }
          this.emitUpdate("patrol_skipped");
          return summary;
        }
      }

      const allItems = Array.isArray(preResolvedItems) ? preResolvedItems : await this.resolvePatrolItems(cfg);
      const items = [];
      let skippedResting = 0;
      if (trigger === "schedule") {
        for (const item of allItems) {
          if (this.shouldSkipScheduledItem(item, cfg, startedAt)) skippedResting++;
          else items.push(item);
        }
      } else {
        items.push(...allItems);
      }
      const summary = {
        trigger,
        total: items.length,
        ok: 0,
        suspect: 0,
        degraded: 0,
        uncertain: 0,
        authInvalid: 0,
        routeDrift: 0,
        error: 0,
        skippedQuota: 0,
        skippedResting,
      };
      if (!items.length) {
        this.stateStore.state.lastPatrolAt = new Date().toISOString();
        this.stateStore.state.lastPatrolDurationMs = Date.now() - startedAt;
        this.stateStore.state.lastPatrolSummary = summary;
        this.stateStore.save();
        this.emitUpdate("patrol_done");
        return summary;
      }

      const batchId = `patrol-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const primaryBatchKey = `primary:${batchId}`;
      const abortController = new AbortController();
      this.runningTask = {
        type: trigger === "schedule" ? "scheduled_patrol" : "manual_patrol",
        startedAt: new Date(startedAt).toISOString(),
        total: items.length,
        progress: 0,
        current: null,
        cancelling: false,
        abortController,
      };
      this.emitUpdate("patrol_start");

      try {
        for (let i = 0; i < items.length; i++) {
          if (abortController.signal.aborted || this.stopped) break;
          const item = items[i];
          if (this.pendingRechecks.has(canonicalRecheckKey(item.provider, item.account, item.model))) {
            summary.suspect++;
            this.runningTask.progress = i + 1;
            this.emitUpdate("patrol_progress");
            continue;
          }

          this.runningTask.current = { provider: item.provider, account: item.account, model: item.model };
          this.runningTask.sampleProgress = null;
          this.emitUpdate("patrol_progress");

          const outcome = await this.executeCheck(item, {
            phase: "primary",
            trigger,
            batchId,
            notifyBatchKey: primaryBatchKey,
            signal: abortController.signal,
          });
          if (outcome.status === "cancelled" || abortController.signal.aborted) break;
          if (outcome.status === "skipped") summary.skippedQuota++;
          else if (outcome.status === "auth_invalid") summary.authInvalid++;
          else if (outcome.status === "route_drift") summary.routeDrift++;
          else if (outcome.status in summary) summary[outcome.status]++;
          else summary.error++;

          this.runningTask.progress = i + 1;
          this.emitUpdate("patrol_progress");

          const delaySec = cfg.schedule.delayBetweenTargetsSec || 0;
          if (delaySec > 0 && i < items.length - 1 && !abortController.signal.aborted) {
            await sleepAbortable(delaySec * 1000, abortController.signal).catch(() => {});
          }
        }
      } finally {
        await this.flushNotificationBatch(primaryBatchKey);
        const wasCancelled = abortController.signal.aborted;
        const completedCount =
          summary.ok +
          summary.suspect +
          summary.degraded +
          summary.uncertain +
          summary.authInvalid +
          summary.routeDrift +
          summary.error;
        this.runningTask = null;
        if (!wasCancelled || completedCount > 0) {
          this.stateStore.state.lastPatrolAt = new Date().toISOString();
          this.stateStore.state.lastPatrolDurationMs = Date.now() - startedAt;
          this.stateStore.state.lastPatrolSummary = summary;
          this.stateStore.save();
        }
        if (wasCancelled) {
          this.recordCompletion({ type: "patrol", level: "info", message: "巡检任务已取消" });
        } else {
          const level =
            summary.degraded > 0 || summary.suspect > 0 || summary.authInvalid > 0 || summary.error > 0
              ? "warning"
              : "success";
          this.recordCompletion({
            type: "patrol",
            level,
            message: `巡检完成（共 ${summary.total} 项）：正常 ${summary.ok} · 疑似 ${summary.suspect} · 降智 ${summary.degraded}${summary.authInvalid ? ` · 失效 ${summary.authInvalid}` : ""}${summary.routeDrift ? ` · 漂移 ${summary.routeDrift}` : ""}${summary.skippedQuota ? ` · 跳过 ${summary.skippedQuota}` : ""}${summary.skippedResting ? ` · 静置跳过 ${summary.skippedResting}` : ""}${summary.error ? ` · 出错 ${summary.error}` : ""}`,
          });
        }
        this.emitUpdate("patrol_done");
        if (trigger !== "schedule" && !this.stopped) {
          this.gatewayOfflineStreak = 0;
          this.reschedulePatrol();
        }
      }
      return summary;
    });
  }

  async runSingleCheckNow({ provider, account, model, allowFuse = true, trigger = "manual_single", skipHealthCheck = false }) {
    return this.enqueue(async () => {
      if (this.stopped || (trigger === "speed_watch" && !this.isAutoGuardEnabled())) {
        return { status: "cancelled" };
      }
      if (!skipHealthCheck && typeof this.fpClient?.checkHealth === "function") {
        const fpHealth = await this.fpClient.checkHealth();
        if (!fpHealth?.ok) throw new Error(fpHealth?.error || "Magpie 本地网关未就绪，请检查网关连接");
      }
      const cfg = this.configStore.get();
      const subs = await this.magpieClient.getSubscriptionProviders().catch(() => []);
      const pInfo = subs.find((p) => p.id === provider) || null;
      const accInfo = pInfo?.accounts?.find((a) => norm(a.user) === norm(account)) || null;
      const rule = (cfg.targets || []).find((r) => r.model === model && r.provider === provider) || {
        provider,
        model,
        allowedPredictions: [],
      };

      const abortController = new AbortController();
      this.runningTask = {
        type: trigger === "speed_watch" ? "speed_triggered_check" : "single_check",
        startedAt: new Date().toISOString(),
        total: 1,
        progress: 0,
        current: { provider, account, model },
        cancelling: false,
        abortController,
      };
      this.emitUpdate("single_start");

      let outcome = null;
      try {
        outcome = await this.executeCheck(
          {
            rule,
            provider,
            providerName: pInfo?.name || provider,
            agent: pInfo?.agent || provider,
            account: account || "",
            accountEnabled: accInfo ? accInfo.enabled : true,
            seen: accInfo?.seen || null,
            model,
          },
          { phase: "primary", trigger, allowFuse, signal: abortController.signal },
        );
        return outcome;
      } finally {
        const wasCancelled = abortController.signal.aborted;
        this.runningTask = null;
        const targetLabel = account || model;
        if (wasCancelled) {
          this.recordCompletion({ type: "single_check", level: "info", message: `已取消检测：${targetLabel}` });
        } else if (outcome) {
          const ev = outcome.evaluation;
          const pct = Number.isFinite(ev?.probability) ? ` (${(ev.probability * 100).toFixed(1)}%)` : "";
          const msgMap = {
            ok: { level: "success", message: `检测正常：${targetLabel} → ${ev?.prediction || model}${pct}` },
            suspect: { level: "warning", message: `疑似降智：${targetLabel} → ${ev?.prediction || "?"}${pct}，已排程二次确认` },
            degraded: { level: "warning", message: `确认降智：${targetLabel} → ${ev?.prediction || "?"}${pct}` },
            auth_invalid: { level: "error", message: `账号凭证失效（需重登）：${targetLabel}` },
            route_drift: { level: "warning", message: `路由漂移（未命中目标通道）：${targetLabel}` },
            uncertain: { level: "info", message: `置信度不足：${targetLabel}（暂不判定降智）` },
            error: { level: "error", message: `检测出错：${targetLabel}（${ev?.reason || "采样未完成"}）` },
          };
          const rec = msgMap[outcome.status] || { level: "info", message: `检测完成：${targetLabel}` };
          this.recordCompletion({ type: "single_check", ...rec });
        }
        this.emitUpdate("single_done");
      }
    });
  }

  resolveProbeHeaders(cfg, headerPreset, customHeaders) {
    if (!headerPreset || headerPreset === "inherit") {
      return resolveRequestHeaders({
        headerPreset: cfg.detection?.headerPreset || "none",
        customHeaders: cfg.detection?.customHeaders || "",
      });
    }
    return resolveRequestHeaders({
      headerPreset,
      customHeaders: customHeaders ?? "",
    });
  }

  async executeSingleProbeTarget(
    { model, account = "", api = "auto", headerPreset = "none", customHeaders = "", sharedChallenges = null },
    { cfg, signal, onProgress, kind = "probe" },
  ) {
    const provider = model.includes("/") ? model.split("/")[0] : "";
    const startedAt = Date.now();
    try {
      const job = await this.fpClient.runSingleDetection(
        {
          model,
          account: account || undefined,
          api: api || cfg.detection.api || "auto",
          effort: cfg.detection.effort,
          serviceTier: cfg.detection.serviceTier,
          strict: cfg.detection.strict,
          sampleParallel: cfg.detection.sampleParallel,
          deadlineSeconds: cfg.detection.deadlineSeconds,
          retryOnError: cfg.detection.retryOnError ?? 1,
          headerPreset,
          customHeaders,
          challenges: sharedChallenges || undefined,
        },
        { signal, onProgress },
      );

      const wasCancelled = signal?.aborted || job?.state === "cancelled";
      const evaluation = evaluateFingerprintJob(job, model, {
        confidenceThreshold: cfg.detection.confidenceThreshold,
      });
      const targetRes = Array.isArray(job?.results) ? job.results[0] : null;
      const probe = {
        id: job?.id || `probe-${Date.now().toString(36)}`,
        at: new Date().toISOString(),
        durationMs: Date.now() - startedAt,
        provider,
        account: account || "",
        model,
        api: targetRes?.api || api || "auto",
        headerPreset: targetRes?.headerPreset || job?.headerPreset || headerPreset || "none",
        requestHeaders: targetRes?.requestHeaders || job?.requestHeaders || {},
        actualProvider: evaluation.actualProvider || null,
        actualModel: evaluation.actualModel || null,
        actualAccount: evaluation.actualAccount || null,
        provenanceMismatch: Boolean(evaluation.provenanceMismatch),
        bankBuiltAt: job?.bank?.builtAt || null,
        sdkVersion: job?.bank?.sdk || null,
        verdict: wasCancelled ? "cancelled" : evaluation.verdict,
        prediction: evaluation.prediction,
        predictionName: evaluation.predictionName,
        probability: evaluation.probability,
        reason: wasCancelled ? "已手动取消本次单次校验" : evaluation.reason,
        topCandidates: evaluation.topCandidates || [],
        samples: (targetRes?.samples || []).map((s, idx) => ({
          index: idx + 1,
          state: s.state,
          count: s.count,
          expected: s.expected_count,
          firstByteMs: s.first_byte_ms ?? null,
          responseModel: s.response_model || null,
          error: s.error || null,
        })),
      };
      if (!wasCancelled && typeof this.stateStore?.saveJobDetail === "function") {
        const detail = buildJobDetailRecord(job, evaluation, {
          id: probe.id,
          at: probe.at,
          durationMs: probe.durationMs,
          kind,
          provider,
          account: account || "",
          model,
          api: probe.api,
          headerPreset: probe.headerPreset,
          requestHeaders: probe.requestHeaders,
          verdict: probe.verdict,
          reason: probe.reason,
        });
        if (detail) this.stateStore.saveJobDetail(detail);
      }
      return probe;
    } catch (err) {
      const wasCancelled = Boolean(signal?.aborted);
      const errMsg = err?.message || String(err);
      const isAuth = !wasCancelled && isAuthCredentialError(errMsg);
      return {
        id: `probe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        at: new Date().toISOString(),
        durationMs: Date.now() - startedAt,
        provider,
        account: account || "",
        model,
        api: api || "auto",
        headerPreset: headerPreset || "none",
        requestHeaders: {},
        actualProvider: null,
        actualModel: null,
        actualAccount: null,
        provenanceMismatch: false,
        bankBuiltAt: null,
        sdkVersion: null,
        verdict: wasCancelled ? "cancelled" : isAuth ? "auth_invalid" : "error",
        prediction: null,
        predictionName: null,
        probability: null,
        reason: wasCancelled
          ? "已手动取消本次单次校验"
          : isAuth
            ? `账号凭证失效（需重新登录）：${errMsg}`
            : errMsg,
        topCandidates: [],
        samples: [],
      };
    }
  }

  summarizeCompareVerdict(items, wasCancelled = false) {
    if (!Array.isArray(items) || items.length === 0) return wasCancelled ? "cancelled" : "error";
    if (items.every((it) => it.verdict === "cancelled")) return "cancelled";
    if (items.some((it) => it.verdict === "degraded")) return "degraded";
    if (items.some((it) => it.verdict === "auth_invalid")) return "auth_invalid";
    if (items.some((it) => it.verdict === "route_drift")) return "route_drift";
    if (items.some((it) => it.verdict === "error")) return "error";
    if (items.some((it) => it.verdict === "uncertain")) return "uncertain";
    if (items.every((it) => it.verdict === "ok")) return "ok";
    return "uncertain";
  }

  async runProbeSequence({ targets, mode, api, headerPreset, customHeaders, requestHeaders, sharedChallenges = null, cfg, kind = "probe" }) {
    const startedAt = Date.now();
    const abortController = new AbortController();
    const first = targets[0];
    const firstProv = first?.model?.includes("/") ? first.model.split("/")[0] : "";
    this.runningTask = {
      type: "probe_only",
      mode,
      startedAt: new Date(startedAt).toISOString(),
      total: targets.length,
      progress: 0,
      current: targets.length === 1 && first ? { provider: firstProv, account: first.account || "", model: first.model } : null,
      cancelling: false,
      abortController,
    };
    this.emitUpdate("probe_start");

    const onProgress = (progress) => {
      if (this.runningTask) {
        this.runningTask.sampleProgress = progress;
        this.emitUpdate("sample_progress");
      }
    };

    const results = [];
    try {
      for (let i = 0; i < targets.length; i++) {
        const t = targets[i];
        const provider = t.model.includes("/") ? t.model.split("/")[0] : "";
        if (abortController.signal.aborted || this.stopped) {
          results.push({
            id: `probe-cancel-${i}-${Date.now().toString(36)}`,
            at: new Date().toISOString(),
            durationMs: 0,
            provider,
            account: t.account || "",
            model: t.model,
            api,
            headerPreset,
            requestHeaders: requestHeaders || {},
            actualProvider: null,
            actualModel: null,
            actualAccount: null,
            provenanceMismatch: false,
            verdict: "cancelled",
            prediction: null,
            predictionName: null,
            probability: null,
            reason: targets.length > 1 ? "已手动取消本次对比校验" : "已手动取消本次单次校验",
            topCandidates: [],
            samples: [],
          });
          continue;
        }
        if (targets.length > 1) {
          this.runningTask.current = { provider, account: t.account || "", model: t.model };
          this.runningTask.sampleProgress = null;
          this.emitUpdate("patrol_progress");
        }
        const res = await this.executeSingleProbeTarget(
          {
            model: t.model,
            account: t.account || "",
            api,
            headerPreset,
            customHeaders,
            sharedChallenges,
          },
          { cfg, signal: abortController.signal, onProgress, kind },
        );
        results.push(res);
        this.runningTask.progress = i + 1;
        if (targets.length > 1) this.emitUpdate("patrol_progress");
      }
      return { results, startedAt, durationMs: Date.now() - startedAt, wasCancelled: abortController.signal.aborted };
    } finally {
      this.runningTask = null;
    }
  }

  async runProbeOnly({
    model = "",
    account = "",
    targets = null,
    api = "auto",
    headerPreset = "inherit",
    customHeaders = "",
    skipHealthCheck = false,
  }) {
    return this.enqueue(async () => {
      if (!skipHealthCheck && typeof this.fpClient?.checkHealth === "function") {
        const fpHealth = await this.fpClient.checkHealth();
        if (!fpHealth?.ok) throw new Error(fpHealth?.error || "Magpie 本地网关未就绪，请检查网关连接");
      }

      const cfg = this.configStore.get();
      const resolvedHeaders = this.resolveProbeHeaders(cfg, headerPreset, customHeaders);
      if (resolvedHeaders.error) throw new Error(resolvedHeaders.error);

      const rawTargets = Array.isArray(targets) && targets.length > 0 ? targets : model ? [{ model, account }] : [];
      const seenKeys = new Set();
      const targetList = [];
      for (const t of rawTargets) {
        const m = String(t?.model || "").trim();
        const a = String(t?.account || "").trim();
        if (!m) continue;
        const k = `${norm(m)}::${norm(a)}`;
        if (seenKeys.has(k)) continue;
        seenKeys.add(k);
        targetList.push({ model: m, account: a });
        if (targetList.length >= 8) break;
      }
      if (targetList.length === 0) throw new Error("缺少校验目标模型");

      const effectiveApi = api || cfg.detection.api || "auto";
      const effectiveCustomHeaders =
        resolvedHeaders.presetId === "custom"
          ? headerPreset === "inherit"
            ? cfg.detection?.customHeaders || ""
            : customHeaders
          : "";

      const isCompare = targetList.length >= 2;
      const sharedChallenges =
        isCompare && typeof this.fpClient?.generateSharedChallenges === "function"
          ? this.fpClient.generateSharedChallenges(3)
          : null;

      const { results, durationMs, wasCancelled } = await this.runProbeSequence({
        targets: targetList,
        mode: isCompare ? "compare" : "single",
        api: effectiveApi,
        headerPreset: resolvedHeaders.presetId,
        customHeaders: effectiveCustomHeaders,
        requestHeaders: resolvedHeaders.headers,
        sharedChallenges,
        cfg,
        kind: isCompare ? "compare" : "probe",
      });

      if (!isCompare) {
        const finalProbe = results[0];
        this.saveProbeResult(finalProbe);
        const pct = Number.isFinite(finalProbe.probability) ? ` (${(finalProbe.probability * 100).toFixed(1)}%)` : "";
        const map = {
          ok: { level: "success", message: `单次校验完成：${finalProbe.model} → 指纹一致 ${finalProbe.prediction || ""}${pct}` },
          degraded: { level: "warning", message: `单次校验完成：${finalProbe.model} → 疑似降智 ${finalProbe.prediction || ""}${pct}` },
          auth_invalid: { level: "error", message: `单次校验发现凭证失效：${finalProbe.account || finalProbe.model}` },
          route_drift: { level: "warning", message: `单次校验路由漂移：${finalProbe.reason}` },
          uncertain: { level: "info", message: `单次校验完成：${finalProbe.model} → 置信度不足` },
          cancelled: { level: "info", message: `已取消单次校验：${finalProbe.model}` },
          error: { level: "error", message: `单次校验出错：${finalProbe.reason}` },
        };
        this.recordCompletion({ type: "probe_only", ...(map[finalProbe.verdict] || map.error) });
        this.emitUpdate("probe_done");
        return finalProbe;
      }

      const firstBank = results.find((x) => x.bankBuiltAt || x.sdkVersion) || null;
      const batch = {
        id: `cmp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        kind: "compare",
        at: new Date().toISOString(),
        durationMs,
        api: effectiveApi,
        headerPreset: resolvedHeaders.presetId,
        requestHeaders: resolvedHeaders.headers,
        bankBuiltAt: firstBank?.bankBuiltAt || this.fpClient?.getBankStatus?.()?.builtAt || null,
        sdkVersion: firstBank?.sdkVersion || this.fpClient?.getBankStatus?.()?.sdkVersion || null,
        sharedChallenges: Array.isArray(sharedChallenges)
          ? sharedChallenges.map((c, idx) => ({
              index: idx + 1,
              id: c.id || null,
              prompt: c.prompt || "",
              expected_count: c.expected_count,
            }))
          : [],
        verdict: this.summarizeCompareVerdict(results, wasCancelled),
        items: results,
      };
      this.saveProbeResult(batch);
      const okCount = results.filter((x) => x.verdict === "ok").length;
      const degCount = results.filter((x) => x.verdict === "degraded").length;
      const failCount = results.filter((x) => RETRYABLE_COMPARE_VERDICTS.has(x.verdict)).length;
      this.recordCompletion(
        wasCancelled
          ? { type: "probe_only", level: "info", message: `已取消同题对比（已完成 ${okCount + degCount}/${targetList.length}）` }
          : {
              type: "probe_only",
              level: degCount > 0 || failCount > 0 ? "warning" : "success",
              message: `同题对比完成（${results.length} 项）：一致 ${okCount} · 疑似降智 ${degCount}${failCount ? ` · 异常 ${failCount}` : ""}`,
            },
      );
      this.emitUpdate("probe_done");
      return batch;
    });
  }

  async retryFailedProbeBatch({ batchId, skipHealthCheck = false }) {
    return this.enqueue(async () => {
      const hist = Array.isArray(this.stateStore.state.probeHistory) ? this.stateStore.state.probeHistory : [];
      const foundIdx = hist.findIndex((p) => p && p.kind === "compare" && p.id === batchId);
      const batch = foundIdx >= 0 ? hist[foundIdx] : this.lastProbeResult?.id === batchId ? this.lastProbeResult : null;
      if (!batch || batch.kind !== "compare" || !Array.isArray(batch.items)) {
        throw new Error("未找到对应的同题对比记录");
      }

      const failedIndices = [];
      batch.items.forEach((it, idx) => {
        if (RETRYABLE_COMPARE_VERDICTS.has(it?.verdict)) failedIndices.push(idx);
      });
      if (failedIndices.length === 0) throw new Error("该对比批次没有需要重试的失败项");

      if (!skipHealthCheck && typeof this.fpClient?.checkHealth === "function") {
        const fpHealth = await this.fpClient.checkHealth();
        if (!fpHealth?.ok) throw new Error(fpHealth?.error || "Magpie 本地网关未就绪，请检查网关连接");
      }

      const cfg = this.configStore.get();
      const sharedChallenges =
        Array.isArray(batch.sharedChallenges) && batch.sharedChallenges.length > 0
          ? batch.sharedChallenges.map((c) => ({ id: c.id || null, prompt: c.prompt || "", expected_count: c.expected_count }))
          : null;
      const customHeadersStr =
        batch.headerPreset === "custom" && batch.requestHeaders && Object.keys(batch.requestHeaders).length > 0
          ? JSON.stringify(batch.requestHeaders)
          : "";

      const retryTargets = failedIndices.map((idx) => ({ model: batch.items[idx].model, account: batch.items[idx].account || "" }));
      const { results, wasCancelled } = await this.runProbeSequence({
        targets: retryTargets,
        mode: "compare_retry",
        api: batch.api || cfg.detection.api || "auto",
        headerPreset: batch.headerPreset || "none",
        customHeaders: customHeadersStr,
        requestHeaders: batch.requestHeaders || {},
        sharedChallenges,
        cfg,
        kind: "compare",
      });

      const nextItems = [...batch.items];
      let retriedOk = 0;
      failedIndices.forEach((idx, step) => {
        const res = results[step];
        if (res && res.verdict !== "cancelled") {
          nextItems[idx] = res;
          if (res.verdict === "ok" || res.verdict === "degraded" || res.verdict === "uncertain") retriedOk++;
        }
      });

      const updatedBatch = {
        ...batch,
        at: new Date().toISOString(),
        items: nextItems,
        verdict: this.summarizeCompareVerdict(nextItems, wasCancelled),
      };
      if (foundIdx >= 0) {
        this.stateStore.state.probeHistory[foundIdx] = updatedBatch;
        this.stateStore.save();
      }
      if (this.lastProbeResult?.id === updatedBatch.id || !this.lastProbeResult) {
        this.lastProbeResult = updatedBatch;
      }
      this.recordCompletion({
        type: "probe_only",
        level: wasCancelled ? "info" : retriedOk === failedIndices.length ? "success" : "warning",
        message: wasCancelled ? "已取消重测失败项" : `已重测 ${failedIndices.length} 个失败项（成功恢复 ${retriedOk} 项）`,
      });
      this.emitUpdate("probe_done");
      return updatedBatch;
    });
  }

  saveProbeResult(probe) {
    this.lastProbeResult = probe;
    const shouldPersist =
      probe.kind === "compare"
        ? Array.isArray(probe.items) && probe.items.some((it) => it.verdict !== "cancelled")
        : probe.verdict !== "cancelled";
    if (shouldPersist) {
      const hist = Array.isArray(this.stateStore.state.probeHistory) ? this.stateStore.state.probeHistory : [];
      this.stateStore.state.probeHistory = [probe, ...hist.filter((p) => p?.id !== probe.id)].slice(0, 10);
      this.stateStore.save();
    }
  }

  clearLastProbe() {
    this.lastProbeResult = null;
    this.stateStore.state.probeHistory = [];
    this.stateStore.save();
    this.emitUpdate("probe_cleared");
  }

  cancelRunning() {
    if (!this.runningTask?.abortController) return false;
    this.runningTask.cancelling = true;
    this.runningTask.abortController.abort();
    this.emitUpdate("cancelling");
    return true;
  }

  hasPendingRechecksForBatch(batchId) {
    if (!batchId) return false;
    if (this.activeRecheckBatchId === batchId) return true;
    for (const item of this.pendingRechecks.values()) {
      if (item.batchId === batchId) return true;
    }
    return false;
  }

  pruneStaleNotificationBatches() {
    const cutoff = Date.now() - 2 * 60 * 60 * 1000;
    for (const [k, bucket] of this.notificationBatches.entries()) {
      if ((bucket?.createdAt || 0) < cutoff) this.notificationBatches.delete(k);
    }
  }

  async sendOrBufferNotification(cfg, alertEvent, notifyBatchKey = null) {
    if (!notifyBatchKey) {
      return this.notifyFn(cfg.notifications, alertEvent).catch((e) => [
        { channel: "dispatch", ok: false, error: e?.message || String(e) },
      ]);
    }
    this.pruneStaleNotificationBatches();
    const bucket = this.notificationBatches.get(notifyBatchKey) || { createdAt: Date.now(), items: [] };
    bucket.items.push(alertEvent);
    this.notificationBatches.set(notifyBatchKey, bucket);
    return [];
  }

  async flushNotificationBatch(notifyBatchKey) {
    if (!notifyBatchKey) return [];
    const bucket = this.notificationBatches.get(notifyBatchKey);
    this.notificationBatches.delete(notifyBatchKey);
    const items = bucket?.items;
    if (!items || items.length === 0) return [];

    const cfg = this.configStore.get();
    const groups = new Map();
    for (const ev of items) {
      const k = ev.type || "alert";
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(ev);
    }

    const allResults = [];
    for (const [type, group] of groups.entries()) {
      let payload;
      if (group.length === 1) {
        payload = group[0];
      } else {
        const n = group.length;
        const last = group[group.length - 1];
        const fusedCount = group.filter((x) => x.fuseAction === "fused").length;
        let title;
        let level = last.level || "warning";
        if (type === "confirmed_degraded") {
          level = "critical";
          title =
            fusedCount === n
              ? `🚨 本轮 ${n} 个账号降智已熔断`
              : fusedCount > 0
                ? `🚨 本轮 ${n} 个账号降智（${fusedCount} 已熔断）`
                : `🚨 本轮 ${n} 个账号确认降智`;
        } else if (type === "suspect_degraded") {
          title = `⚠️ 本轮 ${n} 个账号疑似降智`;
        } else if (type === "recheck_recovered") {
          level = "success";
          title = `✅ 本轮 ${n} 个账号复测恢复`;
        } else if (type === "cooldown_recovered") {
          level = "success";
          const restoredCount = group.filter((x) => x.restored).length;
          title =
            restoredCount === n
              ? `✅ 本轮 ${n} 个账号已恢复并启用`
              : restoredCount > 0
                ? `✅ 本轮 ${n} 个降智账号已恢复（${restoredCount} 已启用）`
                : `✅ 本轮 ${n} 个降智账号已恢复`;
        } else if (type === "auth_invalid") {
          level = "critical";
          title =
            fusedCount === n
              ? `🔑 本轮 ${n} 个账号掉线已停用`
              : fusedCount > 0
                ? `🔑 本轮 ${n} 个账号凭证失效（${fusedCount} 已停用）`
                : `🔑 本轮 ${n} 个账号凭证失效（需重登）`;
        } else if (type === "check_error") {
          title = `⚠️ 本轮 ${n} 个账号巡检出错`;
        } else {
          title = last.title || `ℹ️ 本轮巡检通知（${n} 项）`;
        }

        const lastRemaining = [...group].reverse().find((x) => Number.isFinite(x.remainingActive))?.remainingActive;
        const proxyRiskHint = [...group].reverse().find((x) => x.proxyRiskHint)?.proxyRiskHint || null;
        const batchItems = group.map((x) => ({
          ...x,
          shortAction:
            x.fuseAction === "fused" && x.shortAction
              ? x.shortAction.replace(/\s*·\s*剩\s*\d+\s*个可用$/, "")
              : x.shortAction,
        }));
        payload = {
          type,
          level,
          at: last.at || new Date().toISOString(),
          title,
          batchItems,
          poolSummary: Number.isFinite(lastRemaining) ? `剩 ${lastRemaining} 个可用` : null,
          proxyRiskHint,
        };
      }
      const res = await this.notifyFn(cfg.notifications, payload).catch((e) => [
        { channel: "dispatch", ok: false, error: e?.message || String(e) },
      ]);
      if (Array.isArray(res)) allResults.push(...res);
    }

    if (allResults.length > 0 && items.length >= 1) {
      const latestEvt = this.stateStore.state.events[0];
      if (latestEvt && (!latestEvt.notifyResults || latestEvt.notifyResults.length === 0)) {
        latestEvt.notifyResults = allResults;
        this.stateStore.save();
      }
    }
    return allResults;
  }

  armRecheckTimer(key, entry, delayMs) {
    if (this.pendingRechecks.has(key)) {
      const prev = this.pendingRechecks.get(key);
      if (prev.timer) clearTimeout(prev.timer);
      this.pendingRechecks.delete(key);
    }

    const batchId = entry.batchId || null;
    const recheckBatchKey = batchId ? `recheck:${batchId}` : null;

    const timer = setTimeout(() => {
      const cur = this.pendingRechecks.get(key);
      if (!cur || this.stopped) return;
      cur.timer = null;
      cur.queued = true;
      this.emitUpdate("recheck_queued");

      this.enqueue(async () => {
        const activeEntry = this.pendingRechecks.get(key);
        if (this.stopped || !activeEntry) {
          if (recheckBatchKey && !this.hasPendingRechecksForBatch(batchId)) {
            await this.flushNotificationBatch(recheckBatchKey);
          }
          return;
        }
        // Keep state.pendingRechecks[key] persisted on disk until a terminal result or explicit cancel so a host restart mid-recheck resumes cleanly.
        activeEntry.running = true;

        const clearPersistedRecheck = () => {
          this.pendingRechecks.delete(key);
          let dirty = false;
          if (this.stateStore.state.pendingRechecks?.[key]) {
            delete this.stateStore.state.pendingRechecks[key];
            dirty = true;
          }
          const skClear = this.resolveStateKey(entry.provider, entry.account, entry.model);
          if (this.stateStore.state.accountStates[skClear]?.recheckDueAt) {
            this.stateStore.state.accountStates[skClear].recheckDueAt = null;
            dirty = true;
          }
          if (dirty) this.stateStore.save();
        };

        const abortController = new AbortController();
        this.activeRecheckBatchId = batchId;
        this.runningTask = {
          type: "recheck",
          startedAt: new Date().toISOString(),
          total: 1,
          progress: 0,
          current: { provider: entry.provider, account: entry.account, model: entry.model },
          cancelling: false,
          abortController,
        };
        this.emitUpdate("recheck_start");
        let outcome = null;
        let skippedUnavailable = false;
        try {
          let accountEnabled = true;
          if (entry.account && typeof this.magpieClient?.getSubscriptionProviders === "function") {
            const subs = await this.magpieClient.getSubscriptionProviders({ forceQuotas: true }).catch(() => []);
            if (subs.length > 0) {
              const pInfo = subs.find((p) => p.id === entry.provider);
              const accInfo = pInfo?.accounts?.find((a) => norm(a.user) === norm(entry.account));
              if (!accInfo || !accInfo.enabled || isQuotaExhausted(accInfo)) {
                skippedUnavailable = true;
                const sk = this.resolveStateKey(entry.provider, entry.account, entry.model);
                const st = this.stateStore.state.accountStates[sk];
                if (st && st.status === "suspect") st.status = null;
                clearPersistedRecheck();
                return;
              }
              accountEnabled = true;
            }
          }
          outcome = await this.executeCheck(
            {
              rule: entry.rule || { provider: entry.provider, model: entry.model, allowedPredictions: [] },
              provider: entry.provider,
              providerName: entry.providerName || entry.provider,
              agent: entry.agent || entry.provider,
              account: entry.account,
              accountEnabled,
              model: entry.model,
            },
            {
              phase: "recheck",
              trigger: "recheck",
              batchId,
              notifyBatchKey: recheckBatchKey,
              firstCheck: { at: entry.firstEval?.at || new Date().toISOString(), ...(entry.firstEval || {}) },
              signal: abortController.signal,
            },
          );
        } finally {
          if (!this.stopped && !skippedUnavailable) {
            clearPersistedRecheck();
          }
          if (this.activeRecheckBatchId === batchId) this.activeRecheckBatchId = null;
          if (recheckBatchKey && !this.stopped && !this.hasPendingRechecksForBatch(batchId)) {
            await this.flushNotificationBatch(recheckBatchKey);
          }
          this.runningTask = null;
          if (outcome) {
            const label = entry.account || entry.model;
            if (outcome.status === "ok") {
              this.recordCompletion({ type: "recheck", level: "success", message: `二次确认恢复正常（排除误判）：${label}` });
            } else if (outcome.status === "degraded") {
              this.recordCompletion({ type: "recheck", level: "warning", message: `二次确认降智：${label}（${outcome.fuseResult?.shortSummary || "已告警"}）` });
            } else if (outcome.status === "cancelled" && !this.stopped) {
              this.recordCompletion({ type: "recheck", level: "info", message: `已取消二次确认：${label}` });
            }
          }
          this.emitUpdate("recheck_done");
        }
      }).catch((err) => console.warn(`[fingerprint-guard] Recheck failed for ${key}: ${err?.message || err}`));
    }, delayMs);

    if (typeof timer.unref === "function") timer.unref();
    this.pendingRechecks.set(key, {
      timer,
      queued: false,
      running: false,
      batchId,
      dueAt: entry.dueAt,
      provider: entry.provider,
      account: entry.account,
      model: entry.model,
      firstEval: entry.firstEval,
    });
  }

  clearPendingRechecks(matchFn) {
    const affectedBatches = new Set();
    let changed = false;
    for (const [k, item] of this.pendingRechecks.entries()) {
      if (matchFn(item, k)) {
        if (item.timer) clearTimeout(item.timer);
        if (item.batchId) affectedBatches.add(item.batchId);
        this.pendingRechecks.delete(k);
        changed = true;
      }
    }
    for (const [k, entry] of Object.entries(this.stateStore.state.pendingRechecks || {})) {
      if (matchFn(entry, k)) {
        delete this.stateStore.state.pendingRechecks[k];
        changed = true;
      }
    }
    for (const st of Object.values(this.stateStore.state.accountStates || {})) {
      if (st?.recheckDueAt && matchFn(st, "")) {
        st.recheckDueAt = null;
        changed = true;
      }
    }
    if (changed) this.stateStore.save();
    for (const bid of affectedBatches) {
      if (!this.hasPendingRechecksForBatch(bid)) {
        this.flushNotificationBatch(`recheck:${bid}`).catch(() => {});
      }
    }
  }

  cancelPendingRecheckKey(provider, account, model) {
    const key = canonicalRecheckKey(provider, account, model);
    this.clearPendingRechecks((entry, k) => k === key || canonicalRecheckKey(entry?.provider, entry?.account, entry?.model) === key);
  }

  scheduleRecheck(item, firstEval, { batchId = null } = {}) {
    const cfg = this.configStore.get();
    const key = canonicalRecheckKey(item.provider, item.account, item.model);
    const delayMs = Math.max(1000, Math.round(cfg.recheck.delayMinutes * 60 * 1000));
    const dueAt = new Date(Date.now() + delayMs).toISOString();

    const entry = {
      dueAt,
      batchId,
      provider: item.provider,
      providerName: item.providerName,
      agent: item.agent,
      account: item.account,
      model: item.model,
      rule: item.rule
        ? { id: item.rule.id, provider: item.rule.provider, model: item.rule.model, allowedPredictions: item.rule.allowedPredictions || [] }
        : null,
      firstEval: {
        at: firstEval?.at || new Date().toISOString(),
        prediction: firstEval?.prediction || null,
        probability: firstEval?.probability ?? null,
        jobId: firstEval?.jobId || "",
      },
    };

    this.stateStore.state.pendingRechecks[key] = entry;
    this.stateStore.save();
    this.armRecheckTimer(key, entry, delayMs);
    this.emitUpdate("recheck_scheduled");
    return dueAt;
  }

  async executeCheck(
    item,
    { phase = "primary", trigger = "manual", batchId = null, notifyBatchKey = null, firstCheck = null, allowFuse = true, signal } = {},
  ) {
    const cfg = this.configStore.get();
    const key = this.resolveStateKey(item.provider, item.account, item.model);
    const checkKind =
      phase === "recheck"
        ? "recheck"
        : trigger === "manual_single"
          ? "single_check"
          : trigger === "speed_watch"
            ? "speed_check"
            : "patrol";

    let evaluation;
    try {
      evaluation = await this.detectAndEvaluateWithRetry(item, { signal, kind: checkKind });
    } catch (err) {
      if (signal?.aborted) return { status: "cancelled" };
      evaluation = makeErrorEvaluation(item.model, err?.message || String(err));
    }
    if (signal?.aborted) return { status: "cancelled" };

    const ctx = {
      phase,
      trigger,
      batchId,
      notifyBatchKey,
      firstCheck,
      allowFuse,
      nowIso: new Date().toISOString(),
      prevState: this.stateStore.state.accountStates[key] || {},
      cfg,
    };

    if (evaluation.verdict === "ok") return this.handleCheckOk(key, item, evaluation, ctx);
    if (evaluation.verdict === "route_drift") return this.handleCheckRouteDrift(key, item, evaluation, ctx);
    if (evaluation.verdict === "auth_invalid") return this.handleCheckAuthInvalid(key, item, evaluation, ctx);
    if (evaluation.verdict === "error" || evaluation.verdict === "uncertain") {
      return this.handleCheckErrorOrUncertain(key, item, evaluation, ctx);
    }
    return this.handleCheckDegraded(key, item, evaluation, ctx);
  }

  async handleCheckOk(key, item, evaluation, { phase, trigger, notifyBatchKey, nowIso, prevState, cfg }) {
    this.cancelPendingRecheckKey(item.provider, item.account, item.model);
    this.reloginCheckedSeen.delete(key);
    const wasSuspect = phase === "recheck";
    const isDisabledAcc = Boolean(item.account) && item.accountEnabled === false;
    const wasDegraded = !isDisabledAcc && !wasSuspect && prevState.status === "degraded";
    const wasAuthInvalid = !isDisabledAcc && !wasSuspect && prevState.status === "auth_invalid";
    const fk = item.account ? this.resolveFuseKey(item.provider, item.account) : "";
    if (isDisabledAcc && fk && this.stateStore.state.fusedAccounts[fk] && !this.stateStore.state.fusedAccounts[fk].restoredAt) {
      this.stateStore.state.fusedAccounts[fk].recoveredReady = true;
      this.stateStore.state.fusedAccounts[fk].recoveredAt = nowIso;
      this.stateStore.state.fusedAccounts[fk].authInvalidSeenAt = null;
      if (this.stateStore.state.fusedAccounts[fk].reasonType === "auth_invalid") {
        this.stateStore.state.fusedAccounts[fk].reasonType = "degraded";
      }
      this.reloginCheckedSeen.delete(`fused::${fk}`);
    }
    this.updateAccountState(key, item, {
      status: isDisabledAcc ? "recovered_ready" : "healthy",
      lastCheckedAt: nowIso,
      lastPrediction: evaluation.prediction,
      lastProbability: evaluation.probability,
      lastJobId: evaluation.jobId,
      lastReason: evaluation.reason,
      lastCheckError: null,
      authInvalidSeenAt: null,
      lastAuthAlertAt: null,
      recheckDueAt: null,
      consecutiveDegraded: 0,
      lastFuseAction: null,
      lastFuseSummary: null,
    });

    let notifyResults = [];
    if (wasDegraded || wasAuthInvalid) {
      notifyResults = await this.sendOrBufferNotification(
        cfg,
        {
          type: "cooldown_recovered",
          level: "success",
          at: nowIso,
          provider: item.provider,
          providerName: item.providerName,
          account: item.account,
          model: item.model,
          prediction: evaluation.prediction,
          probability: evaluation.probability,
          jobId: evaluation.jobId,
          restored: false,
          title: wasAuthInvalid ? "✅ 账号重登已恢复" : "✅ 降智账号已恢复",
          shortAction: wasAuthInvalid ? "凭证有效 · 模型一致" : "已恢复正常",
        },
        notifyBatchKey,
      );
    } else if (wasSuspect && cfg.notifications.notifyOnFalsePositive) {
      notifyResults = await this.sendOrBufferNotification(
        cfg,
        {
          type: "recheck_recovered",
          level: "success",
          at: nowIso,
          provider: item.provider,
          providerName: item.providerName,
          account: item.account,
          model: item.model,
          prediction: evaluation.prediction,
          probability: evaluation.probability,
          jobId: evaluation.jobId,
          title: "✅ 复测恢复正常",
          shortAction: "已解除预警",
        },
        notifyBatchKey,
      );
    }

    this.stateStore.addEvent({
      type: wasSuspect
        ? "recheck_recovered"
        : isDisabledAcc
          ? "disabled_account_recovered"
          : wasAuthInvalid
            ? "auth_relogin_recovered"
            : wasDegraded
              ? "degraded_recovered"
              : "check_ok",
      level: "success",
      phase,
      trigger,
      provider: item.provider,
      providerName: item.providerName,
      account: item.account,
      model: item.model,
      prediction: evaluation.prediction,
      probability: evaluation.probability,
      jobId: evaluation.jobId,
      notifyResults,
      title: wasSuspect
        ? `复测正常（排除误判）：${item.account || item.model}`
        : isDisabledAcc
          ? `已停用账号复测恢复真模型（可手动启用）：${item.account}`
          : wasAuthInvalid
            ? `账号重登后自动验证恢复正常：${item.account || item.model}`
            : wasDegraded
              ? `已降智账号复测恢复真模型：${item.account || item.model}`
              : `巡检正常：${item.account || item.model}`,
      detail: evaluation.reason,
    });

    return { status: "ok", evaluation, notifyResults };
  }

  handleCheckRouteDrift(key, item, evaluation, { phase, trigger, nowIso, prevState }) {
    this.cancelPendingRecheckKey(item.provider, item.account, item.model);
    const keepTerminal = prevState.status === "degraded" || prevState.status === "auth_invalid";
    this.updateAccountState(
      key,
      item,
      keepTerminal
        ? { lastCheckedAt: nowIso, lastCheckError: evaluation.reason, recheckDueAt: null }
        : { status: "route_drift", lastCheckedAt: nowIso, lastJobId: evaluation.jobId, lastReason: evaluation.reason, recheckDueAt: null },
    );
    this.stateStore.addEvent({
      type: "check_route_drift",
      level: "warning",
      phase,
      trigger,
      provider: item.provider,
      providerName: item.providerName,
      account: item.account,
      model: item.model,
      jobId: evaluation.jobId,
      title: `路由漂移（未命中目标通道，不熔断）：${item.account || item.model}`,
      detail: evaluation.reason,
    });
    return { status: "route_drift", evaluation };
  }

  async handleCheckAuthInvalid(key, item, evaluation, { phase, trigger, allowFuse, notifyBatchKey, nowIso, prevState, cfg }) {
    this.cancelPendingRecheckKey(item.provider, item.account, item.model);
    const isDisabledAcc = Boolean(item.account) && item.accountEnabled === false;
    const canAutoDisable =
      !isDisabledAcc && allowFuse && cfg.fuse.enabled && Boolean(cfg.fuse.autoDisableAuthInvalid) && Boolean(item.account);
    const fuseResult = canAutoDisable
      ? await this.maybeFuseAccount(item, evaluation, { allowFuse: true, nowIso, reasonType: "auth_invalid" })
      : {
          action: isDisabledAcc ? "already_disabled" : "disabled",
          shortSummary: isDisabledAcc ? "账号已处于停用状态" : "请前往 Magpie 重新登录",
          summary: isDisabledAcc ? "该账号已处于停用状态" : "账号凭证已失效，请前往 Magpie 重新登录或更新密钥",
        };

    const cooldownMs = (cfg.fuse.alertCooldownMinutes || 60) * 60 * 1000;
    const lastAuthAlertAt = prevState.lastAuthAlertAt ? Date.parse(prevState.lastAuthAlertAt) : 0;
    const wasAlreadyAuthInvalid = prevState.status === "auth_invalid";
    const shouldAlert =
      cfg.notifications.notifyOnAuthInvalid !== false &&
      !isDisabledAcc &&
      fuseResult.action !== "already_disabled" &&
      (fuseResult.action === "fused" || (!wasAlreadyAuthInvalid && Date.now() - lastAuthAlertAt >= cooldownMs));

    let notifyResults = [];
    if (shouldAlert) {
      const alertTitle =
        fuseResult.action === "fused"
          ? "🔑 账号掉线已停用（需重登）"
          : fuseResult.action === "protected_last_account"
            ? "🔑 账号凭证失效（保底未停）"
            : "🔑 账号凭证失效（需重登）";
      notifyResults = await this.sendOrBufferNotification(
        cfg,
        {
          type: "auth_invalid",
          level: "critical",
          at: nowIso,
          provider: item.provider,
          providerName: item.providerName,
          account: item.account,
          model: item.model,
          fuseAction: fuseResult.action,
          remainingActive: fuseResult.remainingActive,
          shortAction: fuseResult.shortSummary || fuseResult.summary,
          fuseSummary: fuseResult.summary,
          jobId: evaluation.jobId,
          title: alertTitle,
          detail: evaluation.authError || evaluation.reason,
        },
        notifyBatchKey,
      );
    }

    this.updateAccountState(key, item, {
      status: "auth_invalid",
      lastCheckedAt: nowIso,
      lastPrediction: null,
      lastProbability: null,
      lastJobId: evaluation.jobId,
      lastReason: evaluation.reason,
      lastCheckError: evaluation.authError || evaluation.reason,
      authInvalidSeenAt: item.seen || prevState.authInvalidSeenAt || null,
      recheckDueAt: null,
      lastAuthAlertAt: shouldAlert ? nowIso : prevState.lastAuthAlertAt || null,
      lastFuseAction: fuseResult.action,
      lastFuseSummary: fuseResult.summary,
    });

    this.stateStore.addEvent({
      type: "auth_invalid",
      level: "critical",
      phase,
      trigger,
      provider: item.provider,
      providerName: item.providerName,
      account: item.account,
      model: item.model,
      jobId: evaluation.jobId,
      fuseAction: fuseResult.action,
      fuseSummary: fuseResult.summary,
      notifyResults,
      title:
        fuseResult.action === "fused"
          ? `账号凭证失效并已自动停用（需重登）：${item.account}`
          : `账号凭证失效（需重新登录）：${item.account || item.model}`,
      detail: `${evaluation.reason}；${fuseResult.summary}`,
    });
    return { status: "auth_invalid", evaluation, fuseResult, notifyResults };
  }

  async handleCheckErrorOrUncertain(key, item, evaluation, { phase, trigger, notifyBatchKey, nowIso, prevState, cfg }) {
    if (
      evaluation.verdict === "error" &&
      Boolean(item.account) &&
      (trigger === "schedule" || trigger === "manual" || trigger === "recheck") &&
      isMagpieQuotaCapError(evaluation.reason)
    ) {
      if (prevState.recheckDueAt || prevState.status === "suspect") {
        this.updateAccountState(key, item, {
          ...(prevState.status === "suspect" ? { status: null } : {}),
          recheckDueAt: null,
        });
      }
      this.stateStore.addEvent({
        type: "check_skipped_quota",
        level: "info",
        phase,
        trigger,
        provider: item.provider,
        providerName: item.providerName,
        account: item.account,
        model: item.model,
        jobId: evaluation.jobId,
        title: `跳过检测（已达额度上限）：${item.account}`,
        detail: evaluation.reason,
      });
      return { status: "skipped", evaluation };
    }

    const keepTerminal = prevState.status === "degraded" || prevState.status === "auth_invalid";
    this.updateAccountState(
      key,
      item,
      keepTerminal
        ? { lastCheckedAt: nowIso, lastCheckError: evaluation.reason, recheckDueAt: null }
        : {
            status: evaluation.verdict,
            lastCheckedAt: nowIso,
            lastPrediction: evaluation.prediction,
            lastProbability: evaluation.probability,
            lastJobId: evaluation.jobId,
            lastReason: evaluation.reason,
            recheckDueAt: null,
          },
    );
    this.stateStore.addEvent({
      type: evaluation.verdict === "error" ? "check_error" : "check_uncertain",
      level: "warning",
      phase,
      trigger,
      provider: item.provider,
      providerName: item.providerName,
      account: item.account,
      model: item.model,
      prediction: evaluation.prediction,
      probability: evaluation.probability,
      jobId: evaluation.jobId,
      title: evaluation.verdict === "error" ? `检测出错（不熔断）：${item.account || item.model}` : `置信度不足（不熔断）：${item.account || item.model}`,
      detail: evaluation.reason,
    });

    if (evaluation.verdict === "error" && cfg.notifications.notifyOnError) {
      await this.sendOrBufferNotification(
        cfg,
        {
          type: "check_error",
          level: "warning",
          at: nowIso,
          provider: item.provider,
          providerName: item.providerName,
          account: item.account,
          model: item.model,
          title: "⚠️ 指纹巡检出错",
          shortAction: evaluation.reason,
        },
        notifyBatchKey,
      );
    }
    return { status: evaluation.verdict, evaluation };
  }

  async handleCheckDegraded(key, item, evaluation, { phase, trigger, batchId, notifyBatchKey, firstCheck, allowFuse, nowIso, prevState, cfg }) {
    if (Boolean(item.account) && item.accountEnabled === false) {
      const fk = this.resolveFuseKey(item.provider, item.account);
      if (this.stateStore.state.fusedAccounts[fk]) {
        this.stateStore.state.fusedAccounts[fk].recoveredReady = false;
        this.stateStore.state.fusedAccounts[fk].lastCooldownCheckAt = nowIso;
      }
      this.updateAccountState(key, item, {
        status: "degraded",
        lastCheckedAt: nowIso,
        lastPrediction: evaluation.prediction,
        lastProbability: evaluation.probability,
        lastJobId: evaluation.jobId,
        lastReason: evaluation.reason,
        lastCheckError: null,
        authInvalidSeenAt: null,
        recheckDueAt: null,
      });
      this.stateStore.addEvent({
        type: "disabled_account_still_degraded",
        level: "info",
        phase,
        trigger,
        provider: item.provider,
        providerName: item.providerName,
        account: item.account,
        model: item.model,
        prediction: evaluation.prediction,
        probability: evaluation.probability,
        jobId: evaluation.jobId,
        title: `已停用账号复测仍降智（静默，不重复告警）：${item.account}`,
        detail: evaluation.reason,
      });
      return {
        status: "degraded",
        evaluation,
        fuseResult: { action: "already_disabled", summary: "账号已处于停用状态，未重复告警或熔断" },
        notifyResults: [],
      };
    }

    const wasAlreadyDegraded = prevState.status === "degraded";
    if (phase === "primary" && cfg.recheck.enabled && !wasAlreadyDegraded) {
      const dueAt = this.scheduleRecheck(item, { ...evaluation, at: nowIso }, { batchId });
      this.updateAccountState(key, item, {
        status: "suspect",
        lastCheckedAt: nowIso,
        lastPrediction: evaluation.prediction,
        lastProbability: evaluation.probability,
        lastJobId: evaluation.jobId,
        lastReason: evaluation.reason,
        lastCheckError: null,
        authInvalidSeenAt: null,
        recheckDueAt: dueAt,
        consecutiveDegraded: (prevState.consecutiveDegraded || 0) + 1,
      });

      const proxyRisk = this.detectConcurrentProxyRisk(item.provider, item.account);
      this.stateStore.addEvent({
        type: "suspect_degraded",
        level: "warning",
        phase,
        trigger,
        provider: item.provider,
        providerName: item.providerName,
        account: item.account,
        model: item.model,
        prediction: evaluation.prediction,
        probability: evaluation.probability,
        jobId: evaluation.jobId,
        title: `首次疑似降智，已排程 ${cfg.recheck.delayMinutes} 分钟后二次确认：${item.account || item.model}`,
        detail: evaluation.reason + (proxyRisk ? `；${proxyRisk.hint}` : ""),
      });

      if (cfg.notifications.notifyOnSuspect) {
        await this.sendOrBufferNotification(
          cfg,
          {
            type: "suspect_degraded",
            level: "warning",
            at: nowIso,
            provider: item.provider,
            providerName: item.providerName,
            account: item.account,
            model: item.model,
            prediction: evaluation.prediction,
            probability: evaluation.probability,
            jobId: evaluation.jobId,
            title: "⚠️ 疑似降智（待复测）",
            shortAction: `${cfg.recheck.delayMinutes} 分钟后复测，暂未停用`,
            proxyRiskHint: proxyRisk?.hint || null,
          },
          notifyBatchKey,
        );
      }
      return { status: "suspect", evaluation, recheckDueAt: dueAt, proxyRisk };
    }

    this.cancelPendingRecheckKey(item.provider, item.account, item.model);
    const fuseResult = await this.maybeFuseAccount(item, evaluation, { allowFuse, nowIso });
    if (wasAlreadyDegraded && fuseResult.action !== "fused") {
      this.updateAccountState(key, item, {
        status: "degraded",
        lastCheckedAt: nowIso,
        lastPrediction: evaluation.prediction,
        lastProbability: evaluation.probability,
        lastJobId: evaluation.jobId,
        lastReason: evaluation.reason,
        lastCheckError: null,
        authInvalidSeenAt: null,
        recheckDueAt: null,
        lastFuseAction: fuseResult.action,
        lastFuseSummary: fuseResult.summary,
      });
      this.stateStore.addEvent({
        type: "degraded_still_degraded",
        level: "info",
        phase,
        trigger,
        provider: item.provider,
        providerName: item.providerName,
        account: item.account,
        model: item.model,
        prediction: evaluation.prediction,
        probability: evaluation.probability,
        jobId: evaluation.jobId,
        fuseAction: fuseResult.action,
        fuseSummary: fuseResult.summary,
        title: `已降智账号复测仍降智（静默，不重复告警）：${item.account || item.model}`,
        detail: `${evaluation.reason}；${fuseResult.summary}`,
      });
      return { status: "degraded", evaluation, fuseResult, proxyRisk: null, notifyResults: [] };
    }

    const proxyRisk = this.detectConcurrentProxyRisk(item.provider, item.account);
    const cooldownMs = (cfg.fuse.alertCooldownMinutes || 60) * 60 * 1000;
    const lastAlertAt = prevState.lastAlertAt ? Date.parse(prevState.lastAlertAt) : 0;
    const shouldAlert =
      cfg.notifications.notifyOnDegraded !== false &&
      fuseResult.action !== "already_disabled" &&
      (fuseResult.action === "fused" || Date.now() - lastAlertAt >= cooldownMs);

    let notifyResults = [];
    if (shouldAlert) {
      const alertTitle =
        fuseResult.action === "fused"
          ? "🚨 账号降智已熔断"
          : fuseResult.action === "protected_last_account"
            ? "🚨 账号降智（保底未停）"
            : "🚨 账号确认降智";

      notifyResults = await this.sendOrBufferNotification(
        cfg,
        {
          type: "confirmed_degraded",
          level: "critical",
          at: nowIso,
          provider: item.provider,
          providerName: item.providerName,
          account: item.account,
          model: item.model,
          prediction: evaluation.prediction,
          probability: evaluation.probability,
          firstCheck: firstCheck ? { prediction: firstCheck.prediction, probability: firstCheck.probability, at: firstCheck.at } : null,
          secondCheck: phase === "recheck" ? { prediction: evaluation.prediction, probability: evaluation.probability, at: nowIso } : null,
          fuseAction: fuseResult.action,
          remainingActive: fuseResult.remainingActive,
          shortAction: fuseResult.shortSummary || fuseResult.summary,
          fuseSummary: fuseResult.summary,
          proxyRiskHint: proxyRisk?.hint || null,
          jobId: evaluation.jobId,
          title: alertTitle,
          detail: evaluation.reason,
        },
        notifyBatchKey,
      );
    }

    this.updateAccountState(key, item, {
      status: "degraded",
      lastCheckedAt: nowIso,
      lastPrediction: evaluation.prediction,
      lastProbability: evaluation.probability,
      lastJobId: evaluation.jobId,
      lastReason: evaluation.reason,
      lastCheckError: null,
      authInvalidSeenAt: null,
      recheckDueAt: null,
      consecutiveDegraded: (prevState.consecutiveDegraded || 0) + 1,
      lastAlertAt: shouldAlert ? nowIso : prevState.lastAlertAt || null,
      lastFuseAction: fuseResult.action,
      lastFuseSummary: fuseResult.summary,
    });

    this.stateStore.addEvent({
      type: fuseResult.action === "fused" ? "account_fused" : "confirmed_degraded",
      level: "critical",
      phase,
      trigger,
      provider: item.provider,
      providerName: item.providerName,
      account: item.account,
      model: item.model,
      prediction: evaluation.prediction,
      probability: evaluation.probability,
      jobId: evaluation.jobId,
      fuseAction: fuseResult.action,
      fuseSummary: fuseResult.summary,
      proxyRisk,
      notifyResults,
      title: fuseResult.action === "fused" ? `确认降智并自动熔断：${item.account}` : `确认降智：${item.account || item.model}`,
      detail: `${evaluation.reason}；${fuseResult.summary}${proxyRisk ? `；${proxyRisk.hint}` : ""}`,
    });

    return { status: "degraded", evaluation, fuseResult, proxyRisk, notifyResults };
  }

  async maybeFuseAccount(item, evaluation, { allowFuse = true, nowIso, reasonType = "degraded" }) {
    const cfg = this.configStore.get();
    if (!allowFuse || !cfg.fuse.enabled) {
      return { action: "disabled", shortSummary: "仅告警（未开熔断）", summary: "自动熔断未开启（仅告警）" };
    }
    if (!item.account) {
      return { action: "no_account", shortSummary: "API 通道，未停用", summary: "非订阅账号目标，不支持账号级熔断" };
    }

    try {
      const providers = await this.magpieClient.getSubscriptionProviders();
      const pInfo = providers.find((p) => p.id === item.provider);
      if (!pInfo) return { action: "failed", summary: `未在 Magpie 中找到供应商 ${item.provider}` };

      const targetAcc = pInfo.accounts.find((a) => norm(a.user) === norm(item.account));
      if (!targetAcc) return { action: "failed", summary: `未在 Magpie 中找到账号 ${item.account}` };
      if (!targetAcc.enabled) {
        return { action: "already_disabled", shortSummary: "账号已处于停用状态", summary: "该账号已处于停用/暂停状态，无需重复熔断" };
      }

      const enabledOthers = pInfo.accounts.filter(
        (a) => a.enabled && !isQuotaExhausted(a) && norm(a.user) !== norm(item.account),
      );
      const minKeep = cfg.fuse.minActiveAccounts;
      if (enabledOthers.length < minKeep) {
        return {
          action: "protected_last_account",
          shortSummary: `保底未停 · 仅剩 ${enabledOthers.length + 1} 个可用`,
          summary: `⚠️ 触发保底保护：停用后剩余可用账号仅 ${enabledOthers.length} 个（低于保底阈值 ${minKeep} 个），已跳过停用，请及时补号或手动处理`,
        };
      }

      const isAuthFuse = reasonType === "auth_invalid";
      const recoveryMode = isAuthFuse ? "manual" : getFuseRecoveryMode(cfg);
      const hours = !isAuthFuse && recoveryMode === "timed" ? cfg.fuse.durationHours || 0 : 0;
      let disableErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) await new Promise((r) => setTimeout(r, 300));
        try {
          await this.magpieClient.disableAccount({ agent: pInfo.agent, user: targetAcc.user, hours });
          disableErr = null;
          break;
        } catch (err) {
          disableErr = err;
        }
      }
      if (disableErr) throw disableErr;

      const intervalH = cfg.cooldownRecheck?.intervalHours ?? 12;
      const durationText = isAuthFuse
        ? "凭证失效已停用，重登录后将自动验证恢复"
        : recoveryMode === "timed"
          ? `停用 ${hours} 小时后直接恢复`
          : recoveryMode === "recheck_auto"
            ? `已停用，每 ${intervalH}h 复测恢复后自动回池`
            : recoveryMode === "recheck_notify"
              ? `已停用，每 ${intervalH}h 复测恢复后通知`
              : "停用直到手动恢复";
      const shortAction = isAuthFuse
        ? `已停用（需重登）· 剩 ${enabledOthers.length} 个可用`
        : hours > 0
          ? `已停 ${hours}h · 剩 ${enabledOthers.length} 个可用`
          : `已停用 · 剩 ${enabledOthers.length} 个可用`;
      this.stateStore.state.fusedAccounts[this.resolveFuseKey(item.provider, targetAcc.user)] = {
        provider: item.provider,
        providerName: pInfo.name,
        agent: pInfo.agent,
        account: targetAcc.user,
        model: item.model,
        reasonType,
        authInvalidSeenAt: isAuthFuse ? item.seen || null : null,
        fusedAt: nowIso,
        durationHours: hours,
        prediction: evaluation.prediction,
        probability: evaluation.probability,
        jobId: evaluation.jobId,
        reason: evaluation.reason,
        restoredAt: null,
        recoveredReady: false,
        lastCooldownCheckAt: null,
        recoveryNotifiedAt: null,
      };
      this.stateStore.save();

      return {
        action: "fused",
        remainingActive: enabledOthers.length,
        shortSummary: shortAction,
        summary: `已自动熔断停用账号 ${targetAcc.user}（${durationText}，池内仍保留 ${enabledOthers.length} 个正常可用账号）`,
      };
    } catch (err) {
      return { action: "failed", summary: `自动熔断调用失败：${err?.message || String(err)}` };
    }
  }

  cancelPendingRechecksForAccount(provider, account) {
    const targetAcc = norm(account);
    this.clearPendingRechecks((entry) => entry?.provider === provider && norm(entry?.account) === targetAcc);
  }

  async restoreAccount({ provider, agent, account }) {
    const subs = await this.magpieClient.getSubscriptionProviders();
    const pInfo = subs.find((p) => p.id === provider);
    await this.magpieClient.enableAccount({ agent: agent || pInfo?.agent || provider, user: account });

    this.cancelPendingRechecksForAccount(provider, account);
    const fk = this.resolveFuseKey(provider, account);
    if (this.stateStore.state.fusedAccounts[fk]) {
      this.stateStore.state.fusedAccounts[fk].restoredAt = new Date().toISOString();
      this.stateStore.state.fusedAccounts[fk].recoveredReady = false;
      this.stateStore.state.fusedAccounts[fk].authInvalidSeenAt = null;
      this.reloginCheckedSeen.delete(`fused::${fk}`);
    }
    for (const [k, st] of Object.entries(this.stateStore.state.accountStates)) {
      if (st.provider === provider && norm(st.account) === norm(account)) {
        st.status = "restored";
        st.recheckDueAt = null;
        st.consecutiveDegraded = 0;
        st.lastAlertAt = null;
        st.lastAuthAlertAt = null;
        st.authInvalidSeenAt = null;
        st.lastCheckError = null;
        st.lastFuseAction = null;
        st.lastFuseSummary = null;
        this.reloginCheckedSeen.delete(k);
        this.stateStore.state.accountStates[k] = st;
      }
    }
    this.stateStore.addEvent({
      type: "account_restored",
      level: "info",
      provider,
      providerName: pInfo?.name || provider,
      account,
      title: `已恢复启用账号：${account}`,
      detail: "已调用 Magpie 重新启用该账号，下次巡检将重新纳入监控。",
    });
    this.emitUpdate("restored");
    return { ok: true };
  }

  async pauseAccountManual({ provider, agent, account, hours = 0 }) {
    const subs = await this.magpieClient.getSubscriptionProviders();
    const pInfo = subs.find((p) => p.id === provider);
    await this.magpieClient.disableAccount({ agent: agent || pInfo?.agent || provider, user: account, hours });
    this.cancelPendingRechecksForAccount(provider, account);
    for (const [k, st] of Object.entries(this.stateStore.state.accountStates || {})) {
      if (st && st.provider === provider && norm(st.account) === norm(account)) {
        if (st.recheckDueAt) st.recheckDueAt = null;
        if (st.status === "suspect") st.status = null;
        st.lastFuseAction = null;
        st.lastFuseSummary = null;
        this.stateStore.state.accountStates[k] = st;
      }
    }
    this.stateStore.addEvent({
      type: "account_paused_manual",
      level: "info",
      provider,
      providerName: pInfo?.name || provider,
      account,
      title: `已手动暂停账号：${account}`,
      detail: hours > 0 ? `暂停 ${hours} 小时` : "暂停直到手动恢复",
    });
    this.emitUpdate("paused");
    return { ok: true };
  }

  reconcileFusedAccounts(subscriptionProviders) {
    if (!Array.isArray(subscriptionProviders) || subscriptionProviders.length === 0) return false;
    let changed = false;
    for (const [fk, rec] of Object.entries(this.stateStore.state.fusedAccounts || {})) {
      if (!rec || rec.restoredAt) continue;
      const pInfo = subscriptionProviders.find((p) => p.id === rec.provider);
      const accInfo = pInfo?.accounts?.find((a) => norm(a.user) === norm(rec.account));
      if (!accInfo || accInfo.enabled) {
        rec.restoredAt = new Date().toISOString();
        rec.recoveredReady = false;
        this.stateStore.state.fusedAccounts[fk] = rec;
        changed = true;
      }
    }
    if (changed) this.stateStore.save();

    // Auto-verify auth_invalid accounts the moment Magpie reports fresh login credentials (`seen` updated)
    if (!this.stopped && this.isAutoGuardEnabled()) {
      for (const [k, st] of Object.entries(this.stateStore.state.accountStates || {})) {
        if (!st || st.status !== "auth_invalid" || !st.account || !st.model) continue;
        const pInfo = subscriptionProviders.find((p) => p.id === st.provider);
        const accInfo = pInfo?.accounts?.find((a) => norm(a.user) === norm(st.account));
        if (!accInfo || !accInfo.enabled || isQuotaExhausted(accInfo)) continue;
        if (!hasFreshCredentials(accInfo.seen, st)) continue;
        if (this.reloginCheckedSeen.get(k) === accInfo.seen) continue;
        this.reloginCheckedSeen.set(k, accInfo.seen);
        this.queueReloginVerification(k, pInfo, accInfo, st);
      }

      if (!this.cooldownScanInFlight) {
        const freshFusedKeys = [];
        for (const [fk, rec] of Object.entries(this.stateStore.state.fusedAccounts || {})) {
          if (!rec || rec.restoredAt || rec.reasonType !== "auth_invalid") continue;
          const pInfo = subscriptionProviders.find((p) => p.id === rec.provider);
          const accInfo = pInfo?.accounts?.find((a) => norm(a.user) === norm(rec.account));
          if (!accInfo || accInfo.enabled || isQuotaExhausted(accInfo)) continue;
          if (!hasFreshCredentials(accInfo.seen, rec)) continue;
          const markKey = `fused::${fk}`;
          if (this.reloginCheckedSeen.get(markKey) === accInfo.seen) continue;
          this.reloginCheckedSeen.set(markKey, accInfo.seen);
          freshFusedKeys.push({ markKey, seen: accInfo.seen });
        }
        if (freshFusedKeys.length > 0) {
          this.runDueCooldownRechecks()
            .then((res) => {
              if (!Array.isArray(res) || res.length === 0) {
                for (const { markKey, seen } of freshFusedKeys) {
                  if (this.reloginCheckedSeen.get(markKey) === seen) this.reloginCheckedSeen.delete(markKey);
                }
              }
            })
            .catch((e) => {
              for (const { markKey, seen } of freshFusedKeys) {
                if (this.reloginCheckedSeen.get(markKey) === seen) this.reloginCheckedSeen.delete(markKey);
              }
              console.warn(`[fingerprint-guard] Re-login cooldown check error: ${e?.message || e}`);
            });
        }
      }
    }
    return changed;
  }

  pruneRechecksForRemovedRules(targets) {
    const activeSet = new Set(
      (Array.isArray(targets) ? targets : [])
        .filter((r) => r?.enabled && r.model)
        .map((r) => `${norm(r.provider)}::${norm(r.model)}`),
    );
    this.clearPendingRechecks((entry) => !activeSet.has(`${norm(entry?.provider)}::${norm(entry?.model)}`));
  }

  queueReloginVerification(stateKeyStr, pInfo, accInfo, st) {
    const targetSeen = accInfo.seen;
    const clearMarkIfSame = () => {
      if (this.reloginCheckedSeen.get(stateKeyStr) === targetSeen) {
        this.reloginCheckedSeen.delete(stateKeyStr);
      }
    };
    this.enqueue(async () => {
      if (this.stopped || !this.isAutoGuardEnabled()) {
        clearMarkIfSame();
        return;
      }
      const liveSt = this.stateStore.state.accountStates[stateKeyStr];
      if (!liveSt || liveSt.status !== "auth_invalid") return;
      if (typeof this.fpClient?.checkHealth === "function" && !(await this.fpClient.checkHealth())?.ok) {
        clearMarkIfSame();
        return;
      }

      const cfg = this.configStore.get();
      const rule = (cfg.targets || []).find((r) => r.model === liveSt.model && r.provider === liveSt.provider) || {
        provider: liveSt.provider,
        model: liveSt.model,
        allowedPredictions: [],
      };
      const abortController = new AbortController();
      this.runningTask = {
        type: "single_check",
        startedAt: new Date().toISOString(),
        total: 1,
        progress: 0,
        current: { provider: pInfo.id, account: accInfo.user, model: liveSt.model },
        cancelling: false,
        abortController,
      };
      this.emitUpdate("single_start");
      let outcome = null;
      try {
        outcome = await this.executeCheck(
          {
            rule,
            provider: pInfo.id,
            providerName: pInfo.name || pInfo.id,
            agent: pInfo.agent || pInfo.id,
            account: accInfo.user,
            accountEnabled: true,
            seen: accInfo.seen || null,
            model: liveSt.model,
          },
          { phase: "primary", trigger: "auth_relogin", allowFuse: true, signal: abortController.signal },
        );
      } finally {
        if (!outcome || outcome.status === "error" || outcome.status === "cancelled" || outcome.status === "route_drift") {
          clearMarkIfSame();
        }
        this.runningTask = null;
        this.emitUpdate("single_done");
      }
    }).catch((err) => {
      clearMarkIfSame();
      console.warn(`[fingerprint-guard] Re-login verify error: ${err?.message || err}`);
    });
  }

  dismissProxyRisk(provider) {
    if (provider && this.stateStore.state.proxyRiskAlerts?.[provider]) {
      delete this.stateStore.state.proxyRiskAlerts[provider];
      this.stateStore.save();
      this.emitUpdate("proxy_risk_dismissed");
    }
  }

  getRuntimeSnapshot() {
    const pending = [...this.pendingRechecks.entries()]
      .filter(([, item]) => !item.running)
      .map(([key, item]) => ({
        key,
        provider: item.provider,
        account: item.account,
        model: item.model,
        dueAt: item.dueAt,
        queued: Boolean(item.queued),
        firstPrediction: item.firstEval?.prediction || null,
        firstProbability: item.firstEval?.probability ?? null,
      }));

    const activeProxyRisks = {};
    const riskCutoff = Date.now() - 2 * 60 * 60 * 1000;
    for (const [prov, r] of Object.entries(this.stateStore.state.proxyRiskAlerts || {})) {
      if (Date.parse(r?.at || "") >= riskCutoff) activeProxyRisks[prov] = r;
    }

    return {
      guardEnabled: this.isAutoGuardEnabled(),
      running: this.runningTask
        ? {
            type: this.runningTask.type,
            mode: this.runningTask.mode || null,
            startedAt: this.runningTask.startedAt,
            total: this.runningTask.total,
            progress: this.runningTask.progress,
            current: this.runningTask.current,
            cancelling: Boolean(this.runningTask.cancelling),
            sampleProgress: this.runningTask.sampleProgress || null,
          }
        : null,
      lastCompletion: this.lastCompletion,
      nextPatrolAt: this.nextPatrolAt,
      pendingRechecks: pending,
      lastPatrolAt: this.stateStore.state.lastPatrolAt,
      lastPatrolDurationMs: this.stateStore.state.lastPatrolDurationMs,
      lastPatrolSummary: this.stateStore.state.lastPatrolSummary,
      lastSpeedScanAt: this.stateStore.state.lastSpeedScanAt,
      lastDigestDate: this.stateStore.state.lastDigestDate,
      bankStatus: this.fpClient?.getBankStatus?.() || null,
      lastProbe: this.lastProbeResult,
      probeHistory: Array.isArray(this.stateStore.state.probeHistory) ? this.stateStore.state.probeHistory : [],
      speedMetrics: this.latestSpeedMetrics,
      proxyRiskAlerts: activeProxyRisks,
      accountStates: this.stateStore.state.accountStates,
      fusedAccounts: this.stateStore.state.fusedAccounts,
      events: this.stateStore.state.events.slice(0, 150),
    };
  }
}
