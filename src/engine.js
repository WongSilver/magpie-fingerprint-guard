import { EventEmitter } from "node:events";
import { dispatchNotifications } from "./notifier.js";

function norm(s) {
  return String(s || "").trim().toLowerCase();
}

export function stripProviderPrefix(modelId) {
  const s = String(modelId || "").trim();
  const idx = s.indexOf("/");
  return idx >= 0 ? s.slice(idx + 1) : s;
}

export function isModelMatch(expectedModel, prediction, predictionName = "", allowedPredictions = []) {
  const expectedBase = norm(stripProviderPrefix(expectedModel));
  const expectedFull = norm(expectedModel);
  const pred = norm(prediction);
  const predName = norm(predictionName);

  if (!pred) return false;
  if (pred === expectedBase || pred === expectedFull) return true;
  if (predName && (predName === expectedBase || predName === expectedFull)) return true;

  // 处理形如 "gpt-6-astra/6.1-sol" 的合并参考名称（后段可能省略公共前缀如 "gpt-"）
  if (predName.includes("/")) {
    const parts = predName.split("/").map((x) => norm(x)).filter(Boolean);
    if (parts.includes(expectedBase)) return true;
    const prefixMatch = parts[0]?.match(/^([a-z]+-)/);
    if (prefixMatch) {
      const prefix = prefixMatch[1];
      for (const p of parts.slice(1)) {
        if (!p.startsWith(prefix) && `${prefix}${p}` === expectedBase) return true;
      }
    }
  }

  for (const allow of allowedPredictions || []) {
    const a = norm(allow);
    if (a && (a === pred || a === predName || stripProviderPrefix(a) === pred)) {
      return true;
    }
  }
  return false;
}

/**
 * 根据已安装 page-fingerprint 插件返回的 Job 对象进行降智判定。
 * 绝不硬编码具体模型名称，自动适配未来新增模型与参考库更新。
 */
export function evaluateFingerprintJob(job, expectedModel, { confidenceThreshold = 70, allowedPredictions = [] } = {}) {
  const jobId = job?.id || "";
  const result = Array.isArray(job?.results) ? job.results[0] : null;
  const provenanceMismatch = Boolean(result?.provenance?.some((p) => p?.mismatch));
  const responseModels = [
    ...new Set((result?.samples || []).map((s) => s?.response_model).filter(Boolean)),
  ];

  if (!job || job.state !== "completed" || !result || result.state !== "completed") {
    const errMsg = result?.error || job?.error || `检测未完成 (job=${job?.state || "unknown"}, target=${result?.state || "none"})`;
    return {
      verdict: "error",
      jobId,
      expectedModel,
      expectedBase: stripProviderPrefix(expectedModel),
      prediction: null,
      predictionName: null,
      probability: null,
      decision: result?.analysis?.decision || null,
      topCandidates: [],
      provenanceMismatch,
      responseModels,
      reason: errMsg,
    };
  }

  const analysis = result.analysis;
  const resultsList = Array.isArray(analysis?.results) ? analysis.results : [];
  const top = resultsList[0] || null;
  const prediction = analysis?.prediction || top?.model || null;
  const predictionName = analysis?.prediction_name || top?.display_name || prediction;
  const probability = Number.isFinite(Number(top?.probability)) ? Number(top.probability) : null;
  const topCandidates = resultsList.slice(0, 3).map((r) => ({
    model: r.model,
    displayName: r.display_name || r.model,
    probability: Number(r.probability || 0),
    score: Number(r.score || 0),
  }));

  if (!analysis || analysis.decision !== "scored" || !prediction) {
    return {
      verdict: "uncertain",
      jobId,
      expectedModel,
      expectedBase: stripProviderPrefix(expectedModel),
      prediction,
      predictionName,
      probability,
      decision: analysis?.decision || "unscored",
      topCandidates,
      provenanceMismatch,
      responseModels,
      reason: `指纹未能给出有效评分 (decision=${analysis?.decision || "none"})`,
    };
  }

  const matched = isModelMatch(expectedModel, prediction, predictionName, allowedPredictions);
  const pct = probability !== null ? probability * 100 : 0;

  if (matched) {
    return {
      verdict: "ok",
      jobId,
      expectedModel,
      expectedBase: stripProviderPrefix(expectedModel),
      prediction,
      predictionName,
      probability,
      decision: analysis.decision,
      topCandidates,
      provenanceMismatch,
      responseModels,
      reason: `指纹一致：${prediction} (${pct.toFixed(2)}%)`,
    };
  }

  if (pct >= confidenceThreshold) {
    return {
      verdict: "degraded",
      jobId,
      expectedModel,
      expectedBase: stripProviderPrefix(expectedModel),
      prediction,
      predictionName,
      probability,
      decision: analysis.decision,
      topCandidates,
      provenanceMismatch,
      responseModels,
      reason: `疑似模型替换/降智：预期 ${stripProviderPrefix(expectedModel)}，实际指纹 ${prediction} (${pct.toFixed(2)}% >= ${confidenceThreshold}%)`,
    };
  }

  return {
    verdict: "uncertain",
    jobId,
    expectedModel,
    expectedBase: stripProviderPrefix(expectedModel),
    prediction,
    predictionName,
    probability,
    decision: analysis.decision,
    topCandidates,
    provenanceMismatch,
    responseModels,
    reason: `预测为 ${prediction}，但置信度 ${pct.toFixed(2)}% 低于阈值 ${confidenceThreshold}%，暂不判定降智`,
  };
}

export function isWithinScheduleWindow(scheduleCfg, now = new Date()) {
  if (!scheduleCfg) return true;
  if (scheduleCfg.workDaysOnly) {
    const day = now.getDay(); // 0=Sun, 6=Sat
    if (day === 0 || day === 6) return false;
  }
  if (scheduleCfg.onlyWorkHours) {
    const hour = now.getHours();
    const start = Number(scheduleCfg.workStartHour ?? 8);
    const end = Number(scheduleCfg.workEndHour ?? 22);
    if (start < end) {
      if (hour < start || hour >= end) return false;
    } else if (start > end) {
      // 跨午夜时段，例如 22:00 - 06:00
      if (hour < start && hour >= end) return false;
    }
  }
  return true;
}

function stateKey(provider, account, model) {
  return `${provider}::${account || "_default"}::${model}`;
}

function fuseKey(provider, account) {
  return `${provider}::${account}`;
}

export class GuardEngine extends EventEmitter {
  constructor({ configStore, stateStore, fpClient, magpieClient, notifyFn = dispatchNotifications }) {
    super();
    this.configStore = configStore;
    this.stateStore = stateStore;
    this.fpClient = fpClient;
    this.magpieClient = magpieClient;
    this.notifyFn = notifyFn;

    this.patrolTimer = null;
    this.nextPatrolAt = null;
    this.pendingRechecks = new Map(); // key -> { timer, dueAt, meta }
    this.runningTask = null; // { type, startedAt, current, progress, total, abortController }
    this.queue = Promise.resolve();
    this.stopped = false;
  }

  emitUpdate(reason = "state") {
    this.emit("update", { reason, at: new Date().toISOString() });
  }

  /**
   * 首次运行且无配置文件时，自动发现当前已启用的主要订阅模型（如 codex 主模型）预置一条规则，
   * 绝不硬编码模型名，也绝不覆盖用户手动保存过的配置。
   */
  async ensureInitialRuleIfFirstRun() {
    const cfg = this.configStore.get();
    if (cfg.targets.length > 0) return;
    // 如果配置文件已存在磁盘上，尊重用户的空列表
    try {
      const fs = await import("node:fs");
      if (fs.existsSync(this.configStore.filePath)) return;
    } catch {
      return;
    }

    try {
      const providers = await this.magpieClient.getSubscriptionProviders();
      const fpData = await this.fpClient.getModelsAndAccounts().catch(() => null);
      const fpModelIds = new Set((fpData?.models || []).map((m) => m.id));

      const autoTargets = [];
      for (const p of providers) {
        if (!p.accounts.length) continue;
        // 优先取该供应商已勾选的第一个模型（如 codex/gpt-6.3-astra）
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
      if (autoTargets.length > 0) {
        this.configStore.save({ targets: autoTargets });
      }
    } catch {
      // 首次探测失败忽略，用户可在页面手动添加
    }
  }

  start() {
    this.stopped = false;
    this.ensureInitialRuleIfFirstRun()
      .catch(() => {})
      .finally(() => {
        if (!this.stopped) this.reschedulePatrol();
      });
  }

  stop() {
    this.stopped = true;
    if (this.patrolTimer) {
      clearTimeout(this.patrolTimer);
      this.patrolTimer = null;
    }
    this.nextPatrolAt = null;
    for (const item of this.pendingRechecks.values()) {
      clearTimeout(item.timer);
    }
    this.pendingRechecks.clear();
    if (this.runningTask?.abortController) {
      this.runningTask.abortController.abort();
    }
  }

  reschedulePatrol() {
    if (this.patrolTimer) {
      clearTimeout(this.patrolTimer);
      this.patrolTimer = null;
    }
    const cfg = this.configStore.get();
    if (this.stopped || !cfg.schedule.enabled) {
      this.nextPatrolAt = null;
      this.emitUpdate("schedule");
      return;
    }

    const intervalMs = cfg.schedule.intervalMinutes * 60 * 1000;
    let delayMs = intervalMs;
    const last = this.stateStore.state.lastPatrolAt ? Date.parse(this.stateStore.state.lastPatrolAt) : NaN;
    if (Number.isFinite(last)) {
      const elapsed = Date.now() - last;
      if (elapsed >= intervalMs) {
        // 超过周期：延迟 60 秒后开始，给 Magpie 和指纹插件启动留足缓冲
        delayMs = 60 * 1000;
      } else {
        delayMs = Math.max(15 * 1000, intervalMs - elapsed);
      }
    }

    this.nextPatrolAt = new Date(Date.now() + delayMs).toISOString();
    this.patrolTimer = setTimeout(() => {
      this.patrolTimer = null;
      this.runScheduledPatrol().catch((err) => {
        console.warn(`[fingerprint-guard] Scheduled patrol error: ${err?.message || err}`);
      });
    }, delayMs);
    if (typeof this.patrolTimer.unref === "function") this.patrolTimer.unref();
    this.emitUpdate("schedule");
  }

  async runScheduledPatrol() {
    const cfg = this.configStore.get();
    if (!cfg.schedule.enabled || this.stopped) return;

    if (!isWithinScheduleWindow(cfg.schedule, new Date())) {
      this.stateStore.addEvent({
        type: "patrol_skipped",
        level: "info",
        title: "定时巡检跳过（不在工作时段内）",
      });
      this.reschedulePatrol();
      return;
    }

    await this.runPatrol({ trigger: "schedule" });
    this.reschedulePatrol();
  }

  /**
   * 串行任务锁：确保定时巡检、手动巡检、二次确认复测依次执行，绝不与模型指纹单并发冲突。
   */
  enqueue(fn) {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => {});
    return p;
  }

  async resolvePatrolItems(cfg) {
    const enabledRules = (cfg.targets || []).filter((r) => r.enabled);
    if (enabledRules.length === 0) return [];

    let subProviders = [];
    try {
      subProviders = await this.magpieClient.getSubscriptionProviders();
    } catch {
      subProviders = [];
    }
    const providerMap = new Map(subProviders.map((p) => [p.id, p]));

    // 兜底：若 Magpie Web API 不可达，尝试从 page-fingerprint 的 /api/models 拿账号列表
    let fpAccounts = [];
    if (subProviders.length === 0) {
      try {
        const fpModels = await this.fpClient.getModelsAndAccounts();
        fpAccounts = Array.isArray(fpModels?.accounts) ? fpModels.accounts : [];
      } catch {
        fpAccounts = [];
      }
    }

    const items = [];
    for (const rule of enabledRules) {
      const pInfo = providerMap.get(rule.provider);
      if (pInfo && pInfo.accounts.length > 0) {
        let candidates = pInfo.accounts;
        if (rule.accountScope === "selected" && rule.accounts.length > 0) {
          const wanted = new Set(rule.accounts.map((x) => norm(x)));
          candidates = candidates.filter((a) => wanted.has(norm(a.user)));
        }
        if (cfg.detection.onlyEnabledAccounts) {
          candidates = candidates.filter((a) => a.enabled);
        }
        for (const acc of candidates) {
          items.push({
            rule,
            provider: pInfo.id,
            providerName: pInfo.name,
            agent: pInfo.agent,
            account: acc.user,
            accountEnabled: acc.enabled,
            model: rule.model,
          });
        }
      } else {
        const matchedFpAccounts = fpAccounts.filter((a) => a.provider === rule.provider);
        if (matchedFpAccounts.length > 0) {
          let list = matchedFpAccounts;
          if (rule.accountScope === "selected" && rule.accounts.length > 0) {
            const wanted = new Set(rule.accounts.map((x) => norm(x)));
            list = list.filter((a) => wanted.has(norm(a.id)));
          }
          for (const acc of list) {
            items.push({
              rule,
              provider: rule.provider,
              providerName: rule.provider,
              agent: rule.provider,
              account: acc.id,
              accountEnabled: true,
              model: rule.model,
            });
          }
        } else {
          // 非多账号普通 API 渠道：不指定 account 直接测模型
          items.push({
            rule,
            provider: rule.provider,
            providerName: rule.provider,
            agent: rule.provider,
            account: "",
            accountEnabled: true,
            model: rule.model,
          });
        }
      }
    }
    return items;
  }

  async runPatrol({ trigger = "manual" } = {}) {
    return this.enqueue(async () => {
      const cfg = this.configStore.get();
      const startedAt = Date.now();

      // 前置防呆：先确认已安装的「模型指纹」插件可用，未安装/未启动时温和跳过不刷错、不熔断
      if (typeof this.fpClient?.checkHealth === "function") {
        const fpHealth = await this.fpClient.checkHealth();
        if (!fpHealth?.ok) {
          const summary = { trigger, skipped: "fingerprint_unavailable", total: 0, ok: 0, suspect: 0, degraded: 0, uncertain: 0, error: 0 };
          const latestEvt = this.stateStore.state.events[0];
          if (latestEvt?.type !== "patrol_skipped_no_fp") {
            this.stateStore.addEvent({
              type: "patrol_skipped_no_fp",
              level: "warning",
              trigger,
              title: "巡检跳过：未检测到「模型指纹」插件运行",
              detail: `请先在 Magpie 安装并启用 @magpie-community/page-fingerprint（${fpHealth?.error || "服务未响应"}）。未触发任何熔断。`,
            });
          }
          this.emitUpdate("patrol_skipped");
          return summary;
        }
      }

      const items = await this.resolvePatrolItems(cfg);

      if (items.length === 0) {
        const summary = { trigger, total: 0, ok: 0, suspect: 0, degraded: 0, uncertain: 0, error: 0 };
        this.stateStore.state.lastPatrolAt = new Date().toISOString();
        this.stateStore.state.lastPatrolDurationMs = Date.now() - startedAt;
        this.stateStore.state.lastPatrolSummary = summary;
        this.stateStore.save();
        this.emitUpdate("patrol_done");
        return summary;
      }

      const abortController = new AbortController();
      this.runningTask = {
        type: trigger === "schedule" ? "scheduled_patrol" : "manual_patrol",
        startedAt: new Date(startedAt).toISOString(),
        total: items.length,
        progress: 0,
        current: null,
        abortController,
      };
      this.emitUpdate("patrol_start");

      const summary = { trigger, total: items.length, ok: 0, suspect: 0, degraded: 0, uncertain: 0, error: 0 };
      try {
        for (let i = 0; i < items.length; i++) {
          if (abortController.signal.aborted || this.stopped) break;
          const item = items[i];
          const key = stateKey(item.provider, item.account, item.model);

          // 若该目标已在等待二次确认，跳过本轮常规探测，交由二次确认定时器收口
          if (this.pendingRechecks.has(key)) {
            summary.suspect++;
            this.runningTask.progress = i + 1;
            this.emitUpdate("patrol_progress");
            continue;
          }

          this.runningTask.current = { provider: item.provider, account: item.account, model: item.model };
          this.emitUpdate("patrol_progress");

          const outcome = await this.executeCheck(item, { phase: "primary", trigger, signal: abortController.signal });
          if (outcome.status === "ok") summary.ok++;
          else if (outcome.status === "suspect") summary.suspect++;
          else if (outcome.status === "degraded") summary.degraded++;
          else if (outcome.status === "uncertain") summary.uncertain++;
          else summary.error++;

          this.runningTask.progress = i + 1;
          this.emitUpdate("patrol_progress");

          const delaySec = cfg.schedule.delayBetweenTargetsSec || 0;
          if (delaySec > 0 && i < items.length - 1 && !abortController.signal.aborted) {
            await new Promise((r) => setTimeout(r, delaySec * 1000));
          }
        }

        // 自动清理 page-fingerprint 历史记录防止满 200 上限
        if (cfg.detection.autoCleanFingerprintHistory) {
          await this.fpClient
            .cleanupHistory({
              maxKeep: cfg.detection.maxFingerprintHistory,
              stateStore: this.stateStore,
            })
            .catch(() => {});
        }
      } finally {
        this.runningTask = null;
        this.stateStore.state.lastPatrolAt = new Date().toISOString();
        this.stateStore.state.lastPatrolDurationMs = Date.now() - startedAt;
        this.stateStore.state.lastPatrolSummary = summary;
        this.stateStore.save();
        this.emitUpdate("patrol_done");
      }
      return summary;
    });
  }

  /**
   * 对单个账号 + 模型立即发起检测（支持测试已暂停账号是否冷却恢复）
   */
  async runSingleCheckNow({ provider, account, model, allowFuse = true }) {
    return this.enqueue(async () => {
      if (typeof this.fpClient?.checkHealth === "function") {
        const fpHealth = await this.fpClient.checkHealth();
        if (!fpHealth?.ok) {
          throw new Error("未检测到「模型指纹」插件运行，请先安装并启用 @magpie-community/page-fingerprint");
        }
      }
      const cfg = this.configStore.get();
      let pInfo = null;
      let accInfo = null;
      try {
        const subs = await this.magpieClient.getSubscriptionProviders();
        pInfo = subs.find((p) => p.id === provider) || null;
        accInfo = pInfo?.accounts?.find((a) => norm(a.user) === norm(account)) || null;
      } catch {
        // ignore
      }

      const rule = (cfg.targets || []).find((r) => r.model === model && r.provider === provider) || {
        provider,
        model,
        allowedPredictions: [],
      };

      const abortController = new AbortController();
      this.runningTask = {
        type: "single_check",
        startedAt: new Date().toISOString(),
        total: 1,
        progress: 0,
        current: { provider, account, model },
        abortController,
      };
      this.emitUpdate("single_start");

      try {
        const outcome = await this.executeCheck(
          {
            rule,
            provider,
            providerName: pInfo?.name || provider,
            agent: pInfo?.agent || provider,
            account: account || "",
            accountEnabled: accInfo ? accInfo.enabled : true,
            model,
          },
          { phase: "primary", trigger: "manual_single", allowFuse, signal: abortController.signal },
        );

        if (cfg.detection.autoCleanFingerprintHistory) {
          await this.fpClient
            .cleanupHistory({ maxKeep: cfg.detection.maxFingerprintHistory, stateStore: this.stateStore })
            .catch(() => {});
        }
        return outcome;
      } finally {
        this.runningTask = null;
        this.emitUpdate("single_done");
      }
    });
  }

  cancelRunning() {
    if (this.runningTask?.abortController) {
      this.runningTask.abortController.abort();
      this.emitUpdate("cancelled");
      return true;
    }
    return false;
  }

  scheduleRecheck(item, firstEval) {
    const cfg = this.configStore.get();
    const key = stateKey(item.provider, item.account, item.model);
    if (this.pendingRechecks.has(key)) {
      clearTimeout(this.pendingRechecks.get(key).timer);
      this.pendingRechecks.delete(key);
    }

    const delayMs = Math.max(1000, Math.round(cfg.recheck.delayMinutes * 60 * 1000));
    const dueAt = new Date(Date.now() + delayMs).toISOString();

    const timer = setTimeout(() => {
      this.pendingRechecks.delete(key);
      if (this.stopped) return;
      this.enqueue(async () => {
        const abortController = new AbortController();
        this.runningTask = {
          type: "recheck",
          startedAt: new Date().toISOString(),
          total: 1,
          progress: 0,
          current: { provider: item.provider, account: item.account, model: item.model },
          abortController,
        };
        this.emitUpdate("recheck_start");
        try {
          await this.executeCheck(item, {
            phase: "recheck",
            trigger: "recheck",
            firstCheck: {
              at: new Date().toISOString(),
              ...firstEval,
            },
            signal: abortController.signal,
          });
        } finally {
          this.runningTask = null;
          this.emitUpdate("recheck_done");
        }
      }).catch((err) => {
        console.warn(`[fingerprint-guard] Recheck failed for ${key}: ${err?.message || err}`);
      });
    }, delayMs);

    if (typeof timer.unref === "function") timer.unref();
    this.pendingRechecks.set(key, {
      timer,
      dueAt,
      provider: item.provider,
      account: item.account,
      model: item.model,
      firstEval,
    });
    this.emitUpdate("recheck_scheduled");
    return dueAt;
  }

  async executeCheck(item, { phase = "primary", trigger = "manual", firstCheck = null, allowFuse = true, signal } = {}) {
    const cfg = this.configStore.get();
    const key = stateKey(item.provider, item.account, item.model);
    const nowIso = new Date().toISOString();

    let job;
    let evaluation;
    try {
      job = await this.fpClient.runSingleDetection(
        {
          model: item.model,
          account: item.account || undefined,
          api: cfg.detection.api,
          effort: cfg.detection.effort,
          serviceTier: cfg.detection.serviceTier,
          strict: cfg.detection.strict,
          sampleParallel: cfg.detection.sampleParallel,
          deadlineSeconds: cfg.detection.deadlineSeconds,
        },
        { stateStore: this.stateStore, signal },
      );

      evaluation = evaluateFingerprintJob(job, item.model, {
        confidenceThreshold: cfg.detection.confidenceThreshold,
        allowedPredictions: item.rule?.allowedPredictions || [],
      });
      this.stateStore.recordManagedJob(job.id, {
        outcome: evaluation.verdict,
        account: item.account || "",
        model: item.model,
      });
    } catch (err) {
      evaluation = {
        verdict: "error",
        jobId: "",
        expectedModel: item.model,
        expectedBase: stripProviderPrefix(item.model),
        prediction: null,
        predictionName: null,
        probability: null,
        decision: null,
        topCandidates: [],
        provenanceMismatch: false,
        responseModels: [],
        reason: err?.message || String(err),
      };
    }

    const prevState = this.stateStore.state.accountStates[key] || {};

    // Case 1: 检测正常
    if (evaluation.verdict === "ok") {
      const wasSuspect = phase === "recheck";
      this.stateStore.state.accountStates[key] = {
        ...prevState,
        provider: item.provider,
        providerName: item.providerName,
        agent: item.agent,
        account: item.account,
        model: item.model,
        status: "healthy",
        lastCheckedAt: nowIso,
        lastPrediction: evaluation.prediction,
        lastProbability: evaluation.probability,
        lastJobId: evaluation.jobId,
        lastReason: evaluation.reason,
        recheckDueAt: null,
        consecutiveDegraded: 0,
      };
      this.stateStore.addEvent({
        type: wasSuspect ? "recheck_recovered" : "check_ok",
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
        title: wasSuspect
          ? `复测正常（排除误判）：${item.account || item.model}`
          : `巡检正常：${item.account || item.model}`,
        detail: evaluation.reason,
      });

      if (wasSuspect && cfg.notifications.notifyOnFalsePositive) {
        await this.notifyFn(cfg.notifications, {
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
          title: `✅ 复测恢复正常`,
          shortAction: "已解除预警，未触发熔断",
        }).catch(() => {});
      }

      return { status: "ok", evaluation };
    }

    // Case 2: 采样报错或置信度不够 -> 保守处理，绝不误杀熔断
    if (evaluation.verdict === "error" || evaluation.verdict === "uncertain") {
      this.stateStore.state.accountStates[key] = {
        ...prevState,
        provider: item.provider,
        providerName: item.providerName,
        agent: item.agent,
        account: item.account,
        model: item.model,
        status: evaluation.verdict,
        lastCheckedAt: nowIso,
        lastPrediction: evaluation.prediction,
        lastProbability: evaluation.probability,
        lastJobId: evaluation.jobId,
        lastReason: evaluation.reason,
        recheckDueAt: null,
      };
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
        title:
          evaluation.verdict === "error"
            ? `检测出错（不熔断）：${item.account || item.model}`
            : `置信度不足（不熔断）：${item.account || item.model}`,
        detail: evaluation.reason,
      });

      if (evaluation.verdict === "error" && cfg.notifications.notifyOnError) {
        await this.notifyFn(cfg.notifications, {
          type: "check_error",
          level: "warning",
          at: nowIso,
          provider: item.provider,
          providerName: item.providerName,
          account: item.account,
          model: item.model,
          title: `⚠️ 指纹巡检出错：${item.account || item.model}`,
          detail: evaluation.reason,
        }).catch(() => {});
      }

      return { status: evaluation.verdict, evaluation };
    }

    // Case 3: 命中降智 (verdict === "degraded")
    // 3a. 初次检测且开启了二次确认 -> 排程 N 分钟后复测，暂不熔断
    if (phase === "primary" && cfg.recheck.enabled) {
      const dueAt = this.scheduleRecheck(item, { ...evaluation, at: nowIso });
      this.stateStore.state.accountStates[key] = {
        ...prevState,
        provider: item.provider,
        providerName: item.providerName,
        agent: item.agent,
        account: item.account,
        model: item.model,
        status: "suspect",
        lastCheckedAt: nowIso,
        lastPrediction: evaluation.prediction,
        lastProbability: evaluation.probability,
        lastJobId: evaluation.jobId,
        lastReason: evaluation.reason,
        recheckDueAt: dueAt,
        consecutiveDegraded: (prevState.consecutiveDegraded || 0) + 1,
      };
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
        detail: evaluation.reason,
      });

      if (cfg.notifications.notifyOnSuspect) {
        await this.notifyFn(cfg.notifications, {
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
          title: `⚠️ 疑似降智（待复测）`,
          shortAction: `${cfg.recheck.delayMinutes} 分钟后自动二次确认，暂未停用`,
        }).catch(() => {});
      }

      return { status: "suspect", evaluation, recheckDueAt: dueAt };
    }

    // 3b. 二次确认命中（或未启用二次确认）-> 正式确认降智 -> 自动熔断 + 告警推送
    const fuseResult = await this.maybeFuseAccount(item, evaluation, { allowFuse, nowIso });

    // 判断是否需要推送告警（避免冷却期内刷屏；但新触发熔断必推）
    const cooldownMs = (cfg.fuse.alertCooldownMinutes || 60) * 60 * 1000;
    const lastAlertAt = prevState.lastAlertAt ? Date.parse(prevState.lastAlertAt) : 0;
    const shouldAlert = fuseResult.action === "fused" || Date.now() - lastAlertAt >= cooldownMs;

    let notifyResults = [];
    if (shouldAlert) {
      const alertTitle =
        fuseResult.action === "fused"
          ? `🚨 账号降智已自动熔断`
          : fuseResult.action === "protected_last_account"
            ? `🚨 账号降智（保底未停用）`
            : `🚨 账号确认降智告警`;

      notifyResults = await this.notifyFn(cfg.notifications, {
        type: "confirmed_degraded",
        level: "critical",
        at: nowIso,
        provider: item.provider,
        providerName: item.providerName,
        account: item.account,
        model: item.model,
        prediction: evaluation.prediction,
        probability: evaluation.probability,
        firstCheck: firstCheck
          ? { prediction: firstCheck.prediction, probability: firstCheck.probability, at: firstCheck.at }
          : null,
        secondCheck:
          phase === "recheck"
            ? { prediction: evaluation.prediction, probability: evaluation.probability, at: nowIso }
            : null,
        shortAction: fuseResult.shortSummary || fuseResult.summary,
        fuseSummary: fuseResult.summary,
        jobId: evaluation.jobId,
        title: alertTitle,
        detail: evaluation.reason,
      }).catch((e) => [{ channel: "dispatch", ok: false, error: e?.message || String(e) }]);
    }

    this.stateStore.state.accountStates[key] = {
      ...prevState,
      provider: item.provider,
      providerName: item.providerName,
      agent: item.agent,
      account: item.account,
      model: item.model,
      status: "degraded",
      lastCheckedAt: nowIso,
      lastPrediction: evaluation.prediction,
      lastProbability: evaluation.probability,
      lastJobId: evaluation.jobId,
      lastReason: evaluation.reason,
      recheckDueAt: null,
      consecutiveDegraded: (prevState.consecutiveDegraded || 0) + 1,
      lastAlertAt: shouldAlert ? nowIso : prevState.lastAlertAt || null,
      lastFuseAction: fuseResult.action,
      lastFuseSummary: fuseResult.summary,
    };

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
      notifyResults,
      title:
        fuseResult.action === "fused"
          ? `确认降智并自动熔断：${item.account}`
          : `确认降智：${item.account || item.model}`,
      detail: `${evaluation.reason}；${fuseResult.summary}`,
    });

    return { status: "degraded", evaluation, fuseResult, notifyResults };
  }

  async maybeFuseAccount(item, evaluation, { allowFuse = true, nowIso }) {
    const cfg = this.configStore.get();
    if (!allowFuse || !cfg.fuse.enabled) {
      return { action: "disabled", summary: "自动熔断未开启（仅告警）" };
    }
    if (!item.account) {
      return { action: "no_account", summary: "非订阅账号目标，不支持账号级熔断" };
    }

    try {
      const providers = await this.magpieClient.getSubscriptionProviders();
      const pInfo = providers.find((p) => p.id === item.provider);
      if (!pInfo) {
        return { action: "failed", summary: `未在 Magpie 中找到供应商 ${item.provider}` };
      }

      const targetAcc = pInfo.accounts.find((a) => norm(a.user) === norm(item.account));
      if (!targetAcc) {
        return { action: "failed", summary: `未在 Magpie 中找到账号 ${item.account}` };
      }
      if (!targetAcc.enabled) {
        return { action: "already_disabled", summary: "该账号已处于停用/暂停状态，无需重复熔断" };
      }

      const enabledOthers = pInfo.accounts.filter((a) => a.enabled && norm(a.user) !== norm(item.account));
      const minKeep = cfg.fuse.minActiveAccounts;
      if (enabledOthers.length < minKeep) {
        return {
          action: "protected_last_account",
          shortSummary: `⚠️ 池内仅剩 ${enabledOthers.length + 1} 个可用号，保底未停用，请尽快处理`,
          summary: `⚠️ 触发保底保护：停用后剩余可用账号仅 ${enabledOthers.length} 个（低于保底阈值 ${minKeep} 个），已跳过停用，请及时补号或手动处理`,
        };
      }

      const hours = cfg.fuse.durationHours || 0;
      await this.magpieClient.disableAccount({
        agent: pInfo.agent,
        user: targetAcc.user,
        hours,
      });

      const durationText = hours > 0 ? `停用 ${hours} 小时后自动恢复` : "停用直到手动恢复";
      const shortDuration = hours > 0 ? `停 ${hours} 小时` : "手动恢复";
      const fk = fuseKey(item.provider, targetAcc.user);
      this.stateStore.state.fusedAccounts[fk] = {
        provider: item.provider,
        providerName: pInfo.name,
        agent: pInfo.agent,
        account: targetAcc.user,
        model: item.model,
        fusedAt: nowIso,
        durationHours: hours,
        prediction: evaluation.prediction,
        probability: evaluation.probability,
        jobId: evaluation.jobId,
        reason: evaluation.reason,
        restoredAt: null,
      };
      this.stateStore.save();

      return {
        action: "fused",
        shortSummary: `已自动停用（${shortDuration}，池内剩 ${enabledOthers.length} 个可用）`,
        summary: `已自动熔断停用账号 ${targetAcc.user}（${durationText}，池内仍保留 ${enabledOthers.length} 个正常可用账号）`,
      };
    } catch (err) {
      return {
        action: "failed",
        summary: `自动熔断调用失败：${err?.message || String(err)}`,
      };
    }
  }

  async restoreAccount({ provider, agent, account }) {
    const subs = await this.magpieClient.getSubscriptionProviders();
    const pInfo = subs.find((p) => p.id === provider);
    const resolvedAgent = agent || pInfo?.agent || provider;
    await this.magpieClient.enableAccount({ agent: resolvedAgent, user: account });

    const fk = fuseKey(provider, account);
    if (this.stateStore.state.fusedAccounts[fk]) {
      this.stateStore.state.fusedAccounts[fk].restoredAt = new Date().toISOString();
    }
    // 将该账号关联的状态重置，以便恢复后下次重新正常巡检
    for (const [k, st] of Object.entries(this.stateStore.state.accountStates)) {
      if (st.provider === provider && norm(st.account) === norm(account)) {
        st.status = "restored";
        st.consecutiveDegraded = 0;
        st.lastAlertAt = null;
        this.stateStore.state.accountStates[k] = st;
      }
    }
    this.stateStore.addEvent({
      type: "account_restored",
      level: "info",
      provider,
      providerName: pInfo?.name || provider,
      account,
      title: `已手动恢复账号：${account}`,
      detail: "已调用 Magpie 重新启用该账号，下次巡检将重新纳入监控。",
    });
    this.emitUpdate("restored");
    return { ok: true };
  }

  async pauseAccountManual({ provider, agent, account, hours = 0 }) {
    const subs = await this.magpieClient.getSubscriptionProviders();
    const pInfo = subs.find((p) => p.id === provider);
    const resolvedAgent = agent || pInfo?.agent || provider;
    await this.magpieClient.disableAccount({ agent: resolvedAgent, user: account, hours });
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

  getRuntimeSnapshot() {
    const pending = [];
    for (const [key, item] of this.pendingRechecks.entries()) {
      pending.push({
        key,
        provider: item.provider,
        account: item.account,
        model: item.model,
        dueAt: item.dueAt,
        firstPrediction: item.firstEval?.prediction || null,
        firstProbability: item.firstEval?.probability ?? null,
      });
    }
    return {
      running: this.runningTask
        ? {
            type: this.runningTask.type,
            startedAt: this.runningTask.startedAt,
            total: this.runningTask.total,
            progress: this.runningTask.progress,
            current: this.runningTask.current,
          }
        : null,
      nextPatrolAt: this.nextPatrolAt,
      pendingRechecks: pending,
      lastPatrolAt: this.stateStore.state.lastPatrolAt,
      lastPatrolDurationMs: this.stateStore.state.lastPatrolDurationMs,
      lastPatrolSummary: this.stateStore.state.lastPatrolSummary,
      accountStates: this.stateStore.state.accountStates,
      fusedAccounts: this.stateStore.state.fusedAccounts,
      events: this.stateStore.state.events.slice(0, 150),
    };
  }
}
