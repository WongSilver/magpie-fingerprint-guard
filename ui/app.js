(() => {
  const boot = window.__GUARD_BOOT__ || {};
  const TOKEN = boot.token || "";
  const tr = (zh, en) => (window.guardI18n?.isEn() ? en : zh);
  const tx = (s) => (window.guardI18n ? window.guardI18n.tx(s) : String(s ?? ""));
  const U = window.guardUtils;
  const {
    esc,
    copyToClipboard,
    formatPlan,
    fmtTime,
    fmtShortDate,
    fmtShortDateTime,
    fmtAgo,
    fmtCountdown,
    fmtPct,
    fmtElapsed,
    fmtIntervalHuman,
    isAccountQuotaExhausted,
    getVerdictMeta,
    downloadJsonFile,
    getSampleStateMeta,
    renderTopCandidatesBars,
    formatWindowLabel,
    requireInlineConfirm,
  } = U;
  let pendingActionProvider = boot.provider || "";

  let state = {
    version: boot.version || "0.1.0",
    config: null,
    runtime: null,
    health: null,
    catalog: { subscriptionProviders: [], models: [] },
  };

  let toastTimer = null;
  let sse = null;
  let sseConnected = false;
  let connDisconnected = false;
  let statusPopoverOpen = false;
  let sseHadOpen = false;
  let sseRetryAttempt = 0;
  let sseRetryTimer = null;
  let fallbackPollTimer = null;
  let runningElapsedTimer = null;
  let kpiTickTimer = null;
  let lastBootstrapAt = 0;
  let bootReqSeq = 0;
  let lastSeenCompletionId = null;
  let bootstrapLoadedOnce = false;
  const dirty = { policy: false, notify: false };
  const formSnapshots = { policy: "", notify: "" };
  let activeTabName = "overview";
  let accountFilter = "all";
  let accountSearch = "";
  let editingRuleId = null;
  let eventFilter = "all";
  let eventAccountFilter = "";
  let eventSearch = "";
  let eventsVisibleLimit = 40;
  let selectedProbeId = "";
  let probePrefsLoaded = false;
  let compareQueue = [];
  let isDraggingAccounts = false;
  let pendingAccountsRender = false;
  let maskReqSeq = 0;
  let masterReqSeq = 0;
  let orderReqSeq = 0;
  const jobDetailCache = new Map();
  const MAX_JOB_DETAIL_CACHE = 30;
  let jobDetailReqSeq = 0;
  const jobDetailState = {
    open: false,
    jobId: "",
    loading: false,
    error: "",
    job: null,
    activeSampleIdx: 0,
    viewMode: "raw",
  };

  const POLICY_PRESETS = {
    balanced: {
      labelZh: "均衡推荐",
      labelEn: "Balanced",
      schedule: { enabled: true, intervalMinutes: 120, delayBetweenTargetsSec: 5, workDaysOnly: false, onlyWorkHours: false, workStartHour: 8, workEndHour: 22 },
      detection: { confidenceThreshold: 85 },
      recheck: { enabled: true, delayMinutes: 3 },
      fuse: { enabled: true, durationHours: 0, minActiveAccounts: 1, alertCooldownMinutes: 60 },
      cooldownRecheck: { enabled: true, intervalHours: 12, autoRestore: false },
      speedWatch: { enabled: true, intervalMinutes: 20, spikePercent: 25, minRecentSamples: 8, cooldownMinutes: 60 },
    },
    strict: {
      labelZh: "严格防降智",
      labelEn: "Strict Guard",
      schedule: { enabled: true, intervalMinutes: 60, delayBetweenTargetsSec: 5, workDaysOnly: false, onlyWorkHours: false, workStartHour: 8, workEndHour: 22 },
      detection: { confidenceThreshold: 80 },
      recheck: { enabled: true, delayMinutes: 2 },
      fuse: { enabled: true, durationHours: 0, minActiveAccounts: 1, alertCooldownMinutes: 30 },
      cooldownRecheck: { enabled: true, intervalHours: 6, autoRestore: false },
      speedWatch: { enabled: true, intervalMinutes: 15, spikePercent: 20, minRecentSamples: 6, cooldownMinutes: 45 },
    },
    quiet: {
      labelZh: "静默省额度",
      labelEn: "Quiet / Alert-only",
      schedule: { enabled: true, intervalMinutes: 240, delayBetweenTargetsSec: 8, workDaysOnly: false, onlyWorkHours: true, workStartHour: 8, workEndHour: 22 },
      detection: { confidenceThreshold: 90 },
      recheck: { enabled: true, delayMinutes: 5 },
      fuse: { enabled: false, durationHours: 0, minActiveAccounts: 1, alertCooldownMinutes: 120 },
      cooldownRecheck: { enabled: false, intervalHours: 24, autoRestore: false },
      speedWatch: { enabled: true, intervalMinutes: 30, spikePercent: 30, minRecentSamples: 10, cooldownMinutes: 90 },
    },
  };

  function loadProbePrefs() {
    try {
      return JSON.parse(localStorage.getItem("fg_probe_prefs") || "{}") || {};
    } catch {
      return {};
    }
  }

  function saveProbePrefs() {
    try {
      localStorage.setItem(
        "fg_probe_prefs",
        JSON.stringify({
          model: $("#probe-model")?.value || "",
          account: $("#probe-account")?.value || "",
          api: $("#probe-api")?.value || "auto",
          headerPreset: $("#probe-header-preset")?.value || "inherit",
          customHeaders: $("#probe-custom-headers")?.value || "",
        }),
      );
    } catch {
      // ignore storage restrictions
    }
  }

  function getHeaderPresets() {
    return Array.isArray(state.catalog?.headerPresets) ? state.catalog.headerPresets : [];
  }

  function formatHeaderPresetName(id) {
    const map = {
      inherit: tr("跟随策略", "Inherit policy"),
      none: tr("默认", "Default"),
      "codex-cli": "Codex CLI",
      opencode: "OpenCode",
      cline: "Cline",
      "roo-code": "Roo Code",
      custom: tr("自定义", "Custom"),
    };
    return map[id] || id || tr("默认", "Default");
  }

  function formatHeadersPreviewText(presetId) {
    if (!presetId || presetId === "none" || presetId === "custom" || presetId === "inherit") return "";
    const p = getHeaderPresets().find((x) => x.id === presetId);
    if (!p?.headers) return "";
    return Object.entries(p.headers)
      .map(([k, v]) => `${k}: ${v}`)
      .join(" · ");
  }

  function syncProbeHeaderUi() {
    const preset = $("#probe-header-preset")?.value || "inherit";
    $("#probe-custom-headers-wrap")?.classList.toggle("hidden", preset !== "custom");
    const previewEl = $("#probe-header-preview");
    if (!previewEl) return;
    let effective = preset;
    if (preset === "inherit") effective = state.config?.detection?.headerPreset || "none";
    const preview = formatHeadersPreviewText(effective);
    if (preview) {
      previewEl.textContent =
        preset === "inherit"
          ? tr(`当前跟随策略 (${formatHeaderPresetName(effective)})：${preview}`, `Inheriting policy (${formatHeaderPresetName(effective)}): ${preview}`)
          : preview;
      previewEl.classList.remove("hidden");
    } else if (preset === "inherit" && effective === "custom") {
      previewEl.textContent = tr("当前跟随策略：自定义请求头", "Inheriting policy: Custom headers");
      previewEl.classList.remove("hidden");
    } else {
      previewEl.textContent = "";
      previewEl.classList.add("hidden");
    }
  }

  function sanitizeFilenameSlug(str) {
    return String(str || "probe")
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "probe";
  }

  function fmtExportStamp(iso) {
    const d = new Date(iso || Date.now());
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  }

  function serializeFormState(which) {
    const form = $(`#${which}-form`);
    if (!form) return "";
    return [...form.querySelectorAll("input, select, textarea")]
      .filter((el) => el.id)
      .map((el) => `${el.id}=${el.type === "checkbox" ? (el.checked ? "1" : "0") : String(el.value ?? "")}`)
      .join("\n");
  }

  function captureFormSnapshot(which) {
    formSnapshots[which] = serializeFormState(which);
    setDirty(which, false);
  }

  function refreshDirty(which) {
    if (!formSnapshots[which]) {
      setDirty(which, true);
      return;
    }
    setDirty(which, serializeFormState(which) !== formSnapshots[which]);
  }

  function buildEvidenceTargetRecord(src, masked) {
    return {
      id: src.id || "",
      kind: src.kind || "probe",
      startedAt: src.startedAt || null,
      finishedAt: src.at || null,
      durationMs: src.durationMs ?? null,
      provider: src.provider || "",
      account: src.account ? (masked ? maskAccount(src.account) : src.account) : "",
      expectedModel: src.model || "",
      api: src.api || "auto",
      headerPreset: src.headerPreset || "none",
      requestHeaders: src.requestHeaders || {},
      actualProvider: src.actualProvider || null,
      actualModel: src.actualModel || null,
      actualAccount: src.actualAccount ? (masked ? maskAccount(src.actualAccount) : src.actualAccount) : null,
      provenanceMismatch: Boolean(src.provenanceMismatch),
      verdict: src.verdict || "error",
      prediction: src.prediction || null,
      predictionName: src.predictionName || null,
      probability: src.probability ?? null,
      reason: masked ? maskText(src.reason || "") : src.reason || "",
      topCandidates: Array.isArray(src.topCandidates) ? src.topCandidates : [],
      samples: Array.isArray(src.samples) ? src.samples : [],
    };
  }

  function buildSingleEvidencePayload(job) {
    const masked = isMaskEnabled();
    return {
      schemaVersion: "magpie-fingerprint-guard/evidence-v1",
      exportedAt: new Date().toISOString(),
      pluginVersion: state.version,
      accountsMasked: masked,
      referenceBank: {
        sdkVersion: job.sdkVersion || state.runtime?.bankStatus?.sdkVersion || "0.4.0",
        builtAt: job.bankBuiltAt || state.runtime?.bankStatus?.builtAt || null,
      },
      check: buildEvidenceTargetRecord(job, masked),
    };
  }

  function buildSingleSummaryText(job) {
    const v = getVerdictMeta(job.verdict);
    const acc = job.account ? maskAccount(job.account) : tr("自动路由", "Auto route");
    const lines = [
      `[${tr("指纹哨兵检测证据", "Fingerprint Guard Evidence")}] ${job.model || "-"} (${acc})`,
      `${tr("结论", "Verdict")}: ${v.text}${job.prediction ? ` → ${job.predictionName || job.prediction} (${fmtPct(job.probability)})` : ""}`,
      `${tr("协议/请求头", "Protocol/Headers")}: ${job.api || "auto"} · ${formatHeaderPresetName(job.headerPreset || "none")}`,
    ];
    if (job.provenanceMismatch) {
      lines.push(`${tr("实际路由", "Actual route")}: ${[job.actualProvider, job.actualModel].filter(Boolean).join("/") || "-"}`);
    }
    if (job.reason) lines.push(`${tr("说明", "Detail")}: ${maskText(tx(job.reason))}`);
    if (job.bankBuiltAt) lines.push(`${tr("指纹库", "Reference bank")}: lmfpd-sdk v${job.sdkVersion || "0.4.0"} (${fmtShortDate(job.bankBuiltAt)})`);
    lines.push(`${tr("时间", "Time")}: ${fmtTime(job.at)}`);
    return lines.join("\n");
  }

  function buildCompareSummaryText(batch) {
    const lines = [
      `[${tr("指纹哨兵同题对比", "Fingerprint Guard Shared Compare")}] ${batch.items?.length || 0} ${tr("项", "targets")} · ${batch.api || "auto"} · ${formatHeaderPresetName(batch.headerPreset || "none")}`,
    ];
    (batch.items || []).forEach((it, idx) => {
      const v = getVerdictMeta(it.verdict);
      const who = it.account ? `${it.model} (${maskAccount(it.account)})` : it.model;
      const pred = it.prediction ? ` → ${it.predictionName || it.prediction} (${fmtPct(it.probability)})` : "";
      const extra = it.provenanceMismatch ? ` [${tr("路由漂移", "drift")}→${[it.actualProvider, it.actualModel].filter(Boolean).join("/")}]` : "";
      lines.push(`${idx + 1}. ${who} | ${v.text}${pred}${extra}`);
    });
    if (batch.bankBuiltAt) lines.push(`${tr("指纹库", "Reference bank")}: lmfpd-sdk v${batch.sdkVersion || "0.4.0"} (${fmtShortDate(batch.bankBuiltAt)})`);
    lines.push(`${tr("时间", "Time")}: ${fmtTime(batch.at)}`);
    return lines.join("\n");
  }

  async function fetchJobDetailCached(jobId) {
    if (!jobId) return null;
    if (jobDetailCache.has(jobId)) return jobDetailCache.get(jobId);
    try {
      const res = await api(`jobs/${encodeURIComponent(jobId)}`);
      if (res?.job) {
        if (jobDetailCache.size >= MAX_JOB_DETAIL_CACHE) {
          const oldest = jobDetailCache.keys().next().value;
          if (oldest) jobDetailCache.delete(oldest);
        }
        jobDetailCache.set(jobId, res.job);
        return res.job;
      }
    } catch {
      // fall back to summary data
    }
    return null;
  }

  async function exportSingleEvidenceByJobOrId(jobOrSummary) {
    let full = jobOrSummary;
    if (jobOrSummary?.id && (!Array.isArray(jobOrSummary.samples) || !jobOrSummary.samples.some((s) => s?.prompt || s?.rawText))) {
      const loaded = await fetchJobDetailCached(jobOrSummary.id);
      if (loaded) full = loaded;
    }
    const payload = buildSingleEvidencePayload(full);
    const filename = `fingerprint-evidence-${sanitizeFilenameSlug(full.model)}-${fmtExportStamp(full.at)}.json`;
    downloadJsonFile(filename, payload);
    showToast(tr(`已导出证据 JSON：${filename}`, `Exported evidence JSON: ${filename}`), "ok");
  }

  async function exportCompareEvidence(batch) {
    const masked = isMaskEnabled();
    const detailedItems = await Promise.all(
      (batch.items || []).map(async (it) => {
        const full = it?.id && it.verdict !== "cancelled" ? await fetchJobDetailCached(it.id) : null;
        return buildEvidenceTargetRecord({ api: batch.api, headerPreset: batch.headerPreset, ...(full || it) }, masked);
      }),
    );
    const payload = {
      schemaVersion: "magpie-fingerprint-guard/compare-evidence-v1",
      exportedAt: new Date().toISOString(),
      pluginVersion: state.version,
      accountsMasked: masked,
      batchId: batch.id,
      finishedAt: batch.at,
      durationMs: batch.durationMs ?? null,
      api: batch.api || "auto",
      headerPreset: batch.headerPreset || "none",
      requestHeaders: batch.requestHeaders || {},
      referenceBank: {
        sdkVersion: batch.sdkVersion || state.runtime?.bankStatus?.sdkVersion || "0.4.0",
        builtAt: batch.bankBuiltAt || state.runtime?.bankStatus?.builtAt || null,
      },
      sharedChallenges: Array.isArray(batch.sharedChallenges) ? batch.sharedChallenges : [],
      results: detailedItems,
    };
    const filename = `fingerprint-compare-${detailedItems.length}targets-${fmtExportStamp(batch.at)}.json`;
    downloadJsonFile(filename, payload);
    showToast(tr(`已导出对比证据 JSON：${filename}`, `Exported compare evidence JSON: ${filename}`), "ok");
  }

  function renderCompareBar() {
    const bar = $("#probe-compare-bar");
    const runBtn = $("#btn-run-probe");
    if (bar) {
      if (compareQueue.length === 0) {
        bar.classList.add("hidden");
        bar.innerHTML = "";
      } else {
        bar.classList.remove("hidden");
        const chipsHtml = compareQueue
          .map((t, idx) => {
            const label = t.account ? `${t.model} · ${maskAccount(t.account)}` : `${t.model} · ${tr("自动路由", "Auto")}`;
            return `<span class="compare-chip"><span class="mono">${esc(label)}</span><button type="button" class="compare-chip-remove" data-compare-remove="${idx}" aria-label="${esc(tr("移除", "Remove"))}">×</button></span>`;
          })
          .join("");
        bar.innerHTML = `
          <div class="compare-bar-head">
            <span class="muted small">${esc(tr(`同题对比列表 (${compareQueue.length}/8 · 共用同一组 3 道题)`, `Shared compare queue (${compareQueue.length}/8 · same 3 challenges)`))}</span>
            <button type="button" class="btn ghost small" data-compare-clear="1">${esc(tr("清空列表", "Clear list"))}</button>
          </div>
          <div class="compare-chips">${chipsHtml}</div>
        `;
      }
    }
    const running = state.runtime?.running;
    if (runBtn && runBtn.dataset.busy !== "1" && running?.type !== "probe_only") {
      runBtn.textContent =
        compareQueue.length >= 2
          ? tr(`开始同题对比 (${compareQueue.length})`, `Run Compare (${compareQueue.length})`)
          : compareQueue.length === 1
            ? tr("校验列表 (1)", "Run Queue (1)")
            : tr("开始校验", "Run Probe");
    }
  }

  const EYE_OPEN_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`;
  const EYE_OFF_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/></svg>`;
  const DRAG_HANDLE_SVG = `<svg viewBox="0 0 16 16" fill="currentColor"><circle cx="5.5" cy="3.5" r="1.2"/><circle cx="10.5" cy="3.5" r="1.2"/><circle cx="5.5" cy="8" r="1.2"/><circle cx="10.5" cy="8" r="1.2"/><circle cx="5.5" cy="12.5" r="1.2"/><circle cx="10.5" cy="12.5" r="1.2"/></svg>`;

  function setDirty(which, isDirty) {
    dirty[which] = Boolean(isDirty);
    const hint = $(`#${which}-dirty-hint`);
    const saved = $(`#${which}-saved-hint`);
    const footer = $(`#${which}-footer`);
    const discardBtn = $(`#btn-discard-${which}`);
    const tabBtn = $(`.tab[data-tab="${which}"]`);
    if (hint) hint.classList.toggle("hidden", !dirty[which]);
    if (saved) saved.classList.toggle("hidden", dirty[which]);
    if (footer) footer.classList.toggle("is-dirty", dirty[which]);
    if (discardBtn) discardBtn.classList.toggle("hidden", !dirty[which]);
    if (tabBtn) tabBtn.classList.toggle("has-dirty", dirty[which]);
  }

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => [...document.querySelectorAll(sel)];

  function isMaskEnabled() {
    return Boolean(state.config?.maskAccounts);
  }

  function maskAccount(raw) {
    const s = String(raw ?? "");
    if (!isMaskEnabled() || !s) return s;
    const at = s.indexOf("@");
    if (at > 0) {
      const local = s.slice(0, at);
      const domain = s.slice(at);
      if (local.length <= 1) return `•${domain}`;
      if (local.length <= 2) return `${local[0]}•••${domain}`;
      return `${local.slice(0, 2)}••••${domain}`;
    }
    return s.length <= 2 ? "••" : `${s.slice(0, 2)}••••`;
  }

  function maskText(str) {
    const s = String(str ?? "");
    if (!isMaskEnabled() || !s) return s;
    let out = s.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, (m) => maskAccount(m));
    const names = new Set();
    for (const p of state.catalog?.subscriptionProviders || []) {
      for (const a of p.accounts || []) if (a.user && !a.user.includes("@")) names.add(a.user);
    }
    for (const st of Object.values(state.runtime?.accountStates || {})) {
      if (st?.account && !st.account.includes("@")) names.add(st.account);
    }
    for (const name of [...names].sort((a, b) => b.length - a.length)) {
      out = out.replaceAll(name, maskAccount(name));
    }
    return out;
  }

  function isGuardEnabled() {
    return state.config?.enabled !== false;
  }

  function renderMasterSwitch() {
    const on = isGuardEnabled();
    const cb = $("#toggle-master-guard");
    const label = $("#master-guard-label");
    const wrap = cb?.closest?.(".master-switch");
    if (cb) cb.checked = on;
    if (label) label.textContent = on ? tr("自动守护", "Auto Guard") : tr("已暂停", "Paused");
    if (wrap) {
      wrap.classList.toggle("is-paused", !on);
      wrap.title = on
        ? tr("总开关：关闭后暂停所有后台自动巡检、速度预检、冷却复测与日报", "Master switch: pauses all background patrols, speed watch, cooldown rechecks, and daily digest")
        : tr("自动守护已暂停，点击重新开启（手动单次校验与检测仍可用）", "Auto Guard paused — click to resume (manual checks still work)");
    }
  }

  function setMasterGuardEnabled(next) {
    if (!state.config) return;
    const prev = isGuardEnabled();
    if (Boolean(next) === prev) return;
    const reqSeq = ++masterReqSeq;
    state.config.enabled = Boolean(next);
    renderMasterSwitch();
    renderKpis();
    syncPolicyVisualStates();
    api("config", { method: "PUT", body: { enabled: Boolean(next) } })
      .then((res) => {
        if (reqSeq !== masterReqSeq) return;
        if (res?.config) state.config = res.config;
        renderMasterSwitch();
        renderKpis();
        syncPolicyVisualStates();
        showToast(
          next ? tr("已开启自动守护", "Auto Guard enabled") : tr("已暂停自动守护", "Auto Guard paused"),
          next ? "ok" : "warn",
        );
      })
      .catch((err) => {
        if (reqSeq !== masterReqSeq) return;
        state.config.enabled = prev;
        renderMasterSwitch();
        renderKpis();
        syncPolicyVisualStates();
        showToast(err.message, "err");
      });
  }

  function renderMaskButton() {
    const btn = $("#btn-mask");
    if (!btn) return;
    const on = isMaskEnabled();
    btn.innerHTML = on ? EYE_OFF_SVG : EYE_OPEN_SVG;
    btn.classList.toggle("is-active", on);
    btn.setAttribute("aria-pressed", on ? "true" : "false");
    const tip = on ? tr("取消账号打码", "Show accounts") : tr("账号打码", "Mask accounts");
    btn.title = tip;
    btn.setAttribute("aria-label", tip);
  }

  function showToast(msg, kind = "") {
    const el = $("#toast");
    el.textContent = maskText(tx(msg));
    el.className = "toast" + (kind ? " " + kind : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), kind === "err" ? 5500 : 3800);
  }

  async function withButtonLoading(btn, loadingText, fn) {
    if (!btn || btn.dataset.busy === "1") return;
    const prevText = btn.textContent;
    btn.dataset.busy = "1";
    btn.disabled = true;
    if (loadingText) btn.textContent = loadingText;
    try {
      return await fn();
    } finally {
      delete btn.dataset.busy;
      btn.textContent = prevText;
      btn.disabled = false;
      if (state.runtime) {
        renderStatusTray();
        renderAccounts();
        renderProbe();
      }
    }
  }

  function maybeToastCompletion(runtime, suppress = false) {
    const comp = runtime?.lastCompletion;
    if (!comp?.id || comp.id === lastSeenCompletionId) return;
    lastSeenCompletionId = comp.id;
    if (suppress) return;
    const kind = comp.level === "success" ? "ok" : comp.level === "error" ? "err" : comp.level === "warning" ? "warn" : "";
    showToast(comp.message, kind);
  }

  function formatProbeStepHint(running) {
    const sp = running?.sampleProgress;
    const elapsed = fmtElapsed(running?.startedAt);
    const base = running?.cancelling
      ? tr("正在取消本次校验，请稍候…", "Cancelling probe…")
      : sp
        ? tr(
            `样本 ${sp.sampleIndex}/${sp.totalSamples}${sp.state === "retrying" ? "（瞬时重试中）" : sp.completedSamples > 0 ? ` · 已完成 ${sp.completedSamples}/${sp.totalSamples}` : ""}`,
            `Sample ${sp.sampleIndex}/${sp.totalSamples}${sp.state === "retrying" ? " (retrying)" : sp.completedSamples > 0 ? ` · ${sp.completedSamples}/${sp.totalSamples} done` : ""}`,
          )
        : tr("正在初始化 3 轮数字指纹采样…", "Initializing 3 fingerprint samples…");
    return elapsed ? `${base} · ${tr("已耗时 ", "Elapsed ")}${elapsed}` : base;
  }

  function renderLiveProbeStepsHtml(running) {
    const sp = running?.sampleProgress;
    const total = Math.max(1, Number(sp?.totalSamples) || 3);
    const completed = Math.max(0, Number(sp?.completedSamples) || 0);
    const curIdx = Number(sp?.sampleIndex) || 0;
    const items = [];
    for (let i = 1; i <= total; i++) {
      let cls = "";
      let icon = "○";
      if (i <= completed) {
        cls = "done";
        icon = "✓";
      } else if (i === curIdx) {
        cls = sp?.state === "retrying" ? "retry" : "active";
        icon = sp?.state === "retrying" ? "↻" : "●";
      }
      items.push(`<span class="live-step ${cls}">${icon} ${esc(tr(`样本 #${i}`, `Sample #${i}`))}</span>`);
    }
    return `<div class="live-steps">${items.join("")}</div>`;
  }

  function updateProbeLiveInPlace() {
    const running = state.runtime?.running;
    if (running?.type !== "probe_only") return;
    const stepEl = $("#probe-live-step");
    if (!stepEl) {
      renderProbe();
      return;
    }
    stepEl.textContent = formatProbeStepHint(running);
    const stepsWrap = $("#probe-live-steps");
    if (stepsWrap) stepsWrap.innerHTML = renderLiveProbeStepsHtml(running);
    const cancelBtn = $("#probe-result [data-cancel-probe]");
    if (cancelBtn && cancelBtn.dataset.busy !== "1") {
      cancelBtn.disabled = Boolean(running.cancelling);
      cancelBtn.textContent = running.cancelling ? tr("正在取消…", "Cancelling…") : tr("取消校验", "Cancel");
    }
  }

  function syncElapsedTicker() {
    const isRunning = Boolean(state.runtime?.running);
    if (isRunning && !runningElapsedTimer) {
      runningElapsedTimer = setInterval(() => {
        if (!state.runtime?.running) {
          clearInterval(runningElapsedTimer);
          runningElapsedTimer = null;
          return;
        }
        if (document.hidden) return;
        renderStatusTray();
        if (state.runtime.running.type === "probe_only") updateProbeLiveInPlace();
      }, 1000);
    } else if (!isRunning && runningElapsedTimer) {
      clearInterval(runningElapsedTimer);
      runningElapsedTimer = null;
    }
  }

  let authReloaded = false;

  async function api(pathname, { method = "GET", body, timeoutMs = 20000 } = {}) {
    const headers = {
      Authorization: `Bearer ${TOKEN}`,
      Accept: "application/json",
    };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const opts = { method, headers, signal: ctrl.signal };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }

    let res;
    try {
      res = await fetch(`./api/${pathname}`, opts);
    } catch (err) {
      throw new Error(
        err?.name === "AbortError"
          ? tr("请求超时，请检查与服务的连接", "Request timed out; check service connection")
          : tr("无法连接指纹哨兵服务，正在自动重连", "Cannot reach Fingerprint Guard service; reconnecting…"),
      );
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 401) {
      if (!authReloaded) {
        authReloaded = true;
        location.reload();
      }
      throw new Error(tr("认证已更新，正在重新加载页面", "Session updated; reloading…"));
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || tr(`请求失败 (HTTP ${res.status})`, `Request failed (HTTP ${res.status})`));
    }
    return data;
  }

  function setConnDisconnected(disconnected) {
    connDisconnected = Boolean(disconnected);
    renderStatusTray();
  }

  function stopFallbackPoll() {
    if (fallbackPollTimer) {
      clearInterval(fallbackPollTimer);
      fallbackPollTimer = null;
    }
  }

  function startFallbackPoll() {
    if (fallbackPollTimer) return;
    fallbackPollTimer = setInterval(() => {
      if (document.hidden) return;
      api("status", { timeoutMs: 6000 })
        .then((res) => {
          if (res?.runtime) {
            const prevRunning = Boolean(state.runtime?.running);
            state.runtime = res.runtime;
            if (state.config && typeof res.runtime.guardEnabled === "boolean" && Boolean(state.config.enabled !== false) !== res.runtime.guardEnabled) {
              state.config.enabled = res.runtime.guardEnabled;
              renderMasterSwitch();
              syncPolicyVisualStates();
            }
            maybeToastCompletion(res.runtime, !bootstrapLoadedOnce);
            renderRuntimeViews();
            if (prevRunning && !res.runtime.running) {
              loadBootstrap(true).catch(() => {});
            }
          }
        })
        .catch(() => {});
    }, 8000);
  }

  function scheduleSSEReconnect() {
    if (sseRetryTimer) return;
    const delays = [500, 1000, 2000, 4000, 8000, 15000];
    const delay = delays[Math.min(sseRetryAttempt, delays.length - 1)];
    sseRetryAttempt++;
    sseRetryTimer = setTimeout(() => {
      sseRetryTimer = null;
      if (!document.hidden) connectSSE();
    }, delay);
  }

  function connectSSE() {
    if (sseRetryTimer) {
      clearTimeout(sseRetryTimer);
      sseRetryTimer = null;
    }
    if (sse) {
      try {
        sse.close();
      } catch {}
      sse = null;
    }
    try {
      const es = new EventSource(`./api/events?token=${encodeURIComponent(TOKEN)}`);
      sse = es;
      es.onopen = () => {
        const reconnected = sseHadOpen && !sseConnected;
        sseConnected = true;
        sseHadOpen = true;
        sseRetryAttempt = 0;
        setConnDisconnected(false);
        stopFallbackPoll();
        if (reconnected || !bootstrapLoadedOnce) {
          loadBootstrap(true).catch(() => {});
        }
      };
      es.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.runtime) {
            const prevRunning = Boolean(state.runtime?.running);
            state.runtime = msg.runtime;
            if (state.config && typeof msg.runtime.guardEnabled === "boolean" && Boolean(state.config.enabled !== false) !== msg.runtime.guardEnabled) {
              state.config.enabled = msg.runtime.guardEnabled;
              renderMasterSwitch();
              syncPolicyVisualStates();
            }
            maybeToastCompletion(msg.runtime, !bootstrapLoadedOnce);
            const nowRunning = Boolean(state.runtime?.running);
            if (msg.reason === "sample_progress" && prevRunning && nowRunning) {
              renderStatusTray();
              if (state.runtime.running?.type === "probe_only") updateProbeLiveInPlace();
            } else if (msg.reason === "patrol_progress" && prevRunning && nowRunning) {
              renderStatusTray();
              if (state.runtime.running?.type === "probe_only") {
                renderProbe();
              } else {
                renderKpis();
                renderAccounts();
                renderEvents();
              }
            } else if (msg.reason === "bank_updated") {
              renderHealth();
              renderEvents();
            } else {
              renderRuntimeViews();
            }
            if (prevRunning && !nowRunning) {
              loadBootstrap(true).catch(() => {});
            }
          }
        } catch {
          // ignore
        }
      };
      es.onerror = () => {
        try {
          es.close();
        } catch {}
        if (sse === es) sse = null;
        sseConnected = false;
        if (sseHadOpen || sseRetryAttempt >= 1) setConnDisconnected(true);
        startFallbackPoll();
        scheduleSSEReconnect();
      };
    } catch {
      startFallbackPoll();
    }
  }

  async function loadBootstrap(silent = false) {
    const reqSeq = ++bootReqSeq;
    try {
      const data = await api("bootstrap", { timeoutMs: 18000 });
      if (reqSeq !== bootReqSeq) return true;
      const firstLoad = !bootstrapLoadedOnce;
      bootstrapLoadedOnce = true;
      lastBootstrapAt = Date.now();
      state = {
        version: data.version || state.version,
        config: data.config,
        runtime: data.runtime,
        health: data.health,
        catalog: data.catalog || { subscriptionProviders: [], models: [] },
      };
      maybeToastCompletion(data.runtime, firstLoad);
      renderAll(!silent);
      return true;
    } catch (err) {
      if (reqSeq !== bootReqSeq) return false;
      if (!bootstrapLoadedOnce) {
        const errHtml = `<div class="empty">${esc(tr("加载失败：", "Load failed: "))}${esc(tx(err.message))} <button class="btn small" type="button" data-retry-boot="1" style="margin-left:8px;">${esc(tr("重试加载", "Retry"))}</button></div>`;
        if ($("#accounts-list")) $("#accounts-list").innerHTML = errHtml;
        if ($("#rules-list")) $("#rules-list").innerHTML = `<div class="empty">${esc(tr("等待连接恢复…", "Waiting for connection…"))}</div>`;
      }
      if (!silent) showToast(err.message, "err");
      return false;
    }
  }

  function renderHealth() {
    $("#version-badge").textContent = `v${state.version}`;
    const det = state.health?.detector;
    const bank = state.runtime?.bankStatus || det?.bank || null;
    const mp = state.health?.magpie;
    const pills = [];

    if (det?.ok) {
      if (bank?.updating) {
        pills.push(
          `<span class="status-item info" title="${esc(tr("正在同步云端模型指纹库", "Syncing cloud reference bank"))}"><span class="dot"></span>${esc(tr("指纹库同步中…", "Syncing…"))}</span>`,
        );
      } else if (bank?.ready) {
        const dTag = bank.builtAt ? ` · ${fmtShortDate(bank.builtAt)}` : "";
        pills.push(
          `<span class="status-item ok" title="${esc(tr(`lmfpd-sdk v${det.sdkVersion || det.version} · 网关 ${det.url}${dTag}`, `lmfpd-sdk v${det.sdkVersion || det.version} · Gateway ${det.url}${dTag}`))}"><span class="dot"></span>${esc(tr(`${bank.modelCount || 0} 模型`, `${bank.modelCount || 0} models`))}</span>`,
        );
      } else {
        pills.push(`<span class="badge warn">${esc(tr("指纹库待下载", "Bank pending"))}</span>`);
      }
    } else {
      pills.push(`<span class="badge bad" title="${esc(det?.error || "")}">${esc(tr("网关离线", "Gateway offline"))}</span>`);
    }

    if (!mp?.ok) {
      pills.push(`<span class="badge warn" title="${esc(mp?.error || "")}">${esc(tr("熔断未连接", "Fuse offline"))}</span>`);
    }
    $("#health-pills").innerHTML = pills.join("");

    const bankLine = $("#bank-info-line");
    if (bankLine) {
      if (bank?.updating) {
        bankLine.textContent = tr(`lmfpd-sdk v${bank.sdkVersion || "0.4.0"} · 正在同步云端指纹库…`, `lmfpd-sdk v${bank.sdkVersion || "0.4.0"} · Syncing cloud bank…`);
      } else if (bank?.ready) {
        const syncedShort = fmtShortDateTime(bank.lastCheckedAt);
        const syncedTag = syncedShort ? tr(` · 最后同步 ${syncedShort}`, ` · Synced ${syncedShort}`) : "";
        bankLine.textContent = tr(
          `lmfpd-sdk v${bank.sdkVersion || "0.4.0"} · ${bank.modelCount || 0} 模型 · 构建于 ${fmtShortDate(bank.builtAt) || "-"}${syncedTag}`,
          `lmfpd-sdk v${bank.sdkVersion || "0.4.0"} · ${bank.modelCount || 0} models · Built ${fmtShortDate(bank.builtAt) || "-"}${syncedTag}`,
        );
        const tipParts = [];
        if (bank.builtAt) tipParts.push(tr(`指纹库构建：${fmtTime(bank.builtAt)}`, `Bank built: ${fmtTime(bank.builtAt)}`));
        if (bank.lastCheckedAt) {
          tipParts.push(tr(`最后检查更新：${fmtTime(bank.lastCheckedAt)}（${fmtAgo(bank.lastCheckedAt)}）`, `Last checked: ${fmtTime(bank.lastCheckedAt)} (${fmtAgo(bank.lastCheckedAt)})`));
        }
        bankLine.title = tipParts.join(" · ");
      } else if (bank?.error) {
        bankLine.textContent = tr(`指纹库同步失败：${bank.error}`, `Bank sync failed: ${bank.error}`);
        bankLine.title = "";
      } else {
        bankLine.textContent = tr(`lmfpd-sdk v${bank?.sdkVersion || "0.4.0"} · 尚未下载`, `lmfpd-sdk v${bank?.sdkVersion || "0.4.0"} · Not downloaded`);
        bankLine.title = "";
      }
    }
  }

  function setStatusPopoverOpen(open) {
    statusPopoverOpen = Boolean(open);
    const pill = $("#btn-status-pill");
    const pop = $("#status-popover");
    if (pill) pill.setAttribute("aria-expanded", statusPopoverOpen ? "true" : "false");
    if (pop) pop.classList.toggle("hidden", !statusPopoverOpen);
  }

  function renderStatusTray() {
    const run = state.runtime?.running || null;
    const det = state.health?.detector || null;
    const bank = state.runtime?.bankStatus || det?.bank || null;
    const fpReady = det?.ok !== false;
    const btnRun = $("#btn-run-patrol");

    if (btnRun && btnRun.dataset.busy !== "1") {
      if (!run) {
        btnRun.disabled = !fpReady;
        btnRun.textContent = tr("立即巡检", "Run Patrol");
        btnRun.title = fpReady ? "" : tr("Magpie 本地网关未连接", "Local Magpie gateway offline");
      } else {
        btnRun.disabled = true;
        btnRun.textContent = tr("巡检中…", "Running…");
        btnRun.title = tr("当前有检测任务运行中", "A check is currently running");
      }
    }
    syncElapsedTicker();

    const items = [];
    if (run) {
      const labelMap = {
        scheduled_patrol: tr("定时巡检中", "Scheduled patrol"),
        manual_patrol: tr("手动巡检中", "Manual patrol"),
        single_check: tr("单目标检测中", "Checking target"),
        probe_only: tr("单次校验中", "Quick probe"),
        speed_triggered_check: tr("速度异常精测中", "Speed check"),
        cooldown_recheck: tr("冷却复测中", "Cooldown recheck"),
        recheck: tr("二次确认复测中", "Recheck"),
      };
      const baseLabel = labelMap[run.type] || tr("检测中", "Running");
      const progressTag = run.total > 1 ? ` (${run.progress}/${run.total})` : "";
      const sp = run.sampleProgress;
      const sampleShort = sp ? `${sp.sampleIndex}/${sp.totalSamples}` : "";
      const sampleText = sp
        ? tr(
            `样本 ${sp.sampleIndex}/${sp.totalSamples}${sp.state === "retrying" ? "（重试）" : ""}`,
            `sample ${sp.sampleIndex}/${sp.totalSamples}${sp.state === "retrying" ? " (retry)" : ""}`,
          )
        : "";
      const elapsed = fmtElapsed(run.startedAt);
      const pillParts = [`${baseLabel}${progressTag}`];
      if (sampleShort) pillParts.push(sampleShort);
      if (elapsed) pillParts.push(elapsed);
      const metaParts = [];
      if (run.cancelling) {
        metaParts.push(esc(tr("正在中止当前采样，请稍候…", "Aborting active sample…")));
      } else if (run.current) {
        metaParts.push(`<strong>${esc(run.current.account ? maskAccount(run.current.account) : run.current.provider)}</strong>`);
        metaParts.push(`<span class="mono">${esc(run.current.model)}</span>`);
        if (sampleText) metaParts.push(esc(sampleText));
        if (elapsed) metaParts.push(esc(elapsed));
      } else {
        metaParts.push(esc(tr("准备中…", "Preparing…")));
        if (elapsed) metaParts.push(esc(elapsed));
      }
      items.push({
        tone: "info",
        pillText: run.cancelling ? tr("正在取消…", "Cancelling…") : pillParts.join(" · "),
        title: `${baseLabel}${progressTag}`,
        actionHtml: `<button class="btn ghost danger small" type="button" data-cancel-task="1" ${run.cancelling ? "disabled" : ""}>${esc(run.cancelling ? tr("取消中…", "Cancelling…") : tr("取消", "Cancel"))}</button>`,
        detailHtml: metaParts.join(" · "),
      });
    }

    if (connDisconnected) {
      items.push({
        tone: "warn",
        pillText: tr("连接已中断", "Disconnected"),
        title: tr("实时连接已中断", "Connection interrupted"),
        actionHtml: `<button class="btn small" type="button" data-reconnect-sse="1">${esc(tr("立即重连", "Reconnect"))}</button>`,
        detailHtml: esc(tr("正在后台自动重连（期间自动切换为定时刷新）…", "Reconnecting in background (polling fallback active)…")),
      });
    }

    if (det && !det.ok) {
      items.push({
        tone: "warn",
        pillText: tr("网关离线", "Gateway offline"),
        title: tr("无法连接 Magpie 本地网关", "Cannot reach local Magpie gateway"),
        actionHtml: `<button class="btn small" type="button" data-open-policy-conn="1">${esc(tr("检查设置", "Settings"))}</button>`,
        detailHtml: esc(det.error || det.url || ""),
      });
    } else if (bank?.error && !bank?.ready) {
      items.push({
        tone: "warn",
        pillText: tr("指纹库同步失败", "Bank sync failed"),
        title: tr("云端指纹库下载失败", "Cloud bank download failed"),
        actionHtml: `<button class="btn small" type="button" data-retry-bank="1">${esc(tr("重试下载", "Retry"))}</button>`,
        detailHtml: esc(bank.error),
      });
    }

    const risks = Object.values(state.runtime?.proxyRiskAlerts || {});
    if (risks.length > 0) {
      const r = risks[0];
      const accList = (r.accounts || []).map(maskAccount).join(", ");
      items.push({
        tone: "danger",
        pillText: tr("代理风控预警", "Proxy risk"),
        title: tr("代理 / IP 并发风控预警", "Shared Proxy / IP Risk"),
        actionHtml: `<button class="btn ghost small" type="button" data-dismiss-proxy-risk="${esc(r.provider)}">${esc(tr("我知道了", "Dismiss"))}</button>`,
        detailHtml: `${esc(maskText(tx(r.hint)))}${accList ? esc(tr(`（涉及：${accList}）`, ` (${accList})`)) : ""}`,
      });
    }

    const rechecks = state.runtime?.pendingRechecks || [];
    if (rechecks.length > 0) {
      const sorted = [...rechecks].sort((a, b) => {
        if (a.queued !== b.queued) return a.queued ? -1 : 1;
        return String(a.dueAt || "").localeCompare(String(b.dueAt || ""));
      });
      const first = sorted[0];
      const who = first.account ? maskAccount(first.account) : first.provider;
      const timing = first.queued
        ? tr("排队复测中", "queued")
        : tr(`${fmtCountdown(first.dueAt)}复测`, `in ${fmtCountdown(first.dueAt).replace(/^in\s+/i, "")}`);
      const detail =
        sorted.length === 1
          ? `${esc(who)} · ${esc(first.firstPrediction || "-")} (${esc(fmtPct(first.firstProbability))}) · ${esc(timing)}`
          : esc(tr(`${who} 等 ${sorted.length} 个账号 · 最快${timing}`, `${who} + ${sorted.length - 1} more · next ${timing}`));
      items.push({
        tone: "warn",
        pillText: tr(`待复测 (${sorted.length}) · ${timing}`, `Recheck (${sorted.length}) · ${timing}`),
        title: tr(`待二次确认 (${sorted.length})`, `Pending Recheck (${sorted.length})`),
        actionHtml: `<button class="btn ghost small" type="button" data-focus-rechecks="1">${esc(tr("查看", "View"))}</button>`,
        detailHtml: detail,
      });
    }

    const tray = $("#status-tray");
    const pill = $("#btn-status-pill");
    const pop = $("#status-popover");
    if (!tray || !pill || !pop) return;

    if (items.length === 0) {
      tray.classList.add("hidden");
      setStatusPopoverOpen(false);
      return;
    }

    const primary = items[0];
    const extraCount = items.length - 1;
    const dotTone = items.some((x) => x.tone === "info")
      ? "info"
      : items.some((x) => x.tone === "danger")
        ? "danger"
        : primary.tone;

    pill.innerHTML =
      `<span class="notice-dot ${dotTone}"></span>` +
      `<span class="status-pill-text">${esc(primary.pillText)}</span>` +
      (extraCount > 0 ? `<span class="status-pill-extra">+${extraCount}</span>` : "") +
      `<span class="status-pill-caret" aria-hidden="true">▾</span>`;

    pop.innerHTML = items
      .map(
        (it) => `
        <div class="status-item-row">
          <div class="notice-head">
            <span class="notice-title"><span class="notice-dot ${it.tone}"></span>${esc(it.title)}</span>
            <div class="notice-actions">${it.actionHtml}</div>
          </div>
          ${it.detailHtml ? `<div class="notice-detail">${it.detailHtml}</div>` : ""}
        </div>
      `,
      )
      .join("");

    tray.classList.remove("hidden");
    setStatusPopoverOpen(statusPopoverOpen);
  }

  function deriveFuseRecoveryMode(cfg) {
    if (Number(cfg?.fuse?.durationHours || 0) > 0) return "timed";
    if (cfg?.cooldownRecheck?.enabled) {
      return cfg?.cooldownRecheck?.autoRestore ? "recheck_auto" : "recheck_notify";
    }
    return "manual";
  }

  function formatFuseRecoveryShort(cfg) {
    const mode = deriveFuseRecoveryMode(cfg);
    const hours = Number(cfg?.fuse?.durationHours || 24);
    const interval = Number(cfg?.cooldownRecheck?.intervalHours ?? 12);
    if (mode === "recheck_auto") return tr(`每 ${interval}h 复测自动回池`, `Auto-enable (${interval}h check)`);
    if (mode === "recheck_notify") return tr(`每 ${interval}h 复测通知`, `Notify on recovery (${interval}h)`);
    if (mode === "timed") return tr(`停 ${hours}h 直接恢复`, `Pause ${hours}h (no check)`);
    return tr("仅手动恢复", "Manual restore");
  }

  function renderKpis() {
    const cfg = state.config;
    const rt = state.runtime;
    if (!cfg || !rt) return;

    const subProviders = state.catalog?.subscriptionProviders || [];
    const fusedActive = Object.values(rt.fusedAccounts || {}).filter((x) => {
      if (!x || x.restoredAt) return false;
      if (!subProviders.length) return true;
      const p = subProviders.find((sp) => sp.id === x.provider);
      const a = p?.accounts?.find((acc) => String(acc.user).toLowerCase() === String(x.account).toLowerCase());
      return Boolean(a && !a.enabled);
    }).length;
    const pendingCount = (rt.pendingRechecks || []).length;
    const sum = rt.lastPatrolSummary;
    const sumText = (() => {
      if (!sum) return tr("尚未执行过巡检", "No patrol yet");
      const total = Number(sum.total) || 0;
      if (total === 0) return tr("本次无在线目标", "No online targets");
      if (sum.ok === total && !sum.suspect && !sum.degraded && !sum.uncertain && !sum.error) {
        return tr(`本次巡检 ${total}/${total} 正常`, `All ${total}/${total} healthy`);
      }
      const parts = [];
      if (sum.ok) parts.push(tr(`正常 ${sum.ok}`, `OK ${sum.ok}`));
      if (sum.suspect) parts.push(tr(`疑似 ${sum.suspect}`, `Suspect ${sum.suspect}`));
      if (sum.degraded) parts.push(tr(`降智 ${sum.degraded}`, `Degraded ${sum.degraded}`));
      if (sum.authInvalid) parts.push(tr(`失效 ${sum.authInvalid}`, `Auth ${sum.authInvalid}`));
      if (sum.routeDrift) parts.push(tr(`漂移 ${sum.routeDrift}`, `Drift ${sum.routeDrift}`));
      if (sum.uncertain) parts.push(tr(`存疑 ${sum.uncertain}`, `Uncertain ${sum.uncertain}`));
      if (sum.skippedQuota) parts.push(tr(`跳过 ${sum.skippedQuota}`, `Skipped ${sum.skippedQuota}`));
      if (sum.error) parts.push(tr(`出错 ${sum.error}`, `Err ${sum.error}`));
      return parts.join(" · ") || tr(`本次巡检 ${total} 项`, `${total} checked`);
    })();

    const guardOn = isGuardEnabled();
    const scheduleSub = !guardOn
      ? tr("右上角开关可一键恢复", "Toggle switch above to resume")
      : cfg.schedule.enabled
        ? rt.nextPatrolAt
          ? tr(`下次：${fmtCountdown(rt.nextPatrolAt)}`, `Next: ${fmtCountdown(rt.nextPatrolAt)}`)
          : tr("已启用 · 即将排程", "Enabled · Scheduling")
        : tr("点击前往策略页开启", "Click to enable in Policy");
    $("#kpi-grid").innerHTML = `
      <button type="button" class="kpi" data-kpi-action="policy" title="${esc(tr("前往策略页调整巡检周期", "Open Policy settings"))}">
        <div class="kpi-label">${esc(tr("定时巡检", "Patrol Schedule"))}</div>
        <div class="kpi-value">${esc(!guardOn ? tr("总开关已暂停", "Guard paused") : cfg.schedule.enabled ? fmtIntervalHuman(cfg.schedule.intervalMinutes) : tr("已暂停", "Paused"))}</div>
        <div class="kpi-sub">${esc(scheduleSub)}</div>
      </button>
      <button type="button" class="kpi" data-kpi-action="recheck" title="${esc(tr("查看待二次确认队列", "Jump to recheck queue"))}">
        <div class="kpi-label">${esc(tr("二次确认队列", "Pending Rechecks"))}</div>
        <div class="kpi-value">${esc(tr(`${pendingCount} 个`, `${pendingCount}`))}</div>
        <div class="kpi-sub">${esc(cfg.recheck.enabled ? tr(`间隔 ${cfg.recheck.delayMinutes} 分钟 · 阈值 ≥${cfg.detection.confidenceThreshold}%`, `Delay ${cfg.recheck.delayMinutes}m · Threshold ≥${cfg.detection.confidenceThreshold}%`) : tr("未开启二次确认", "Recheck disabled"))}</div>
      </button>
      <button type="button" class="kpi" data-kpi-action="issues" title="${esc(tr("筛选查看异常与熔断账号", "Filter degraded & fused accounts"))}">
        <div class="kpi-label">${esc(tr("自动熔断", "Auto Circuit Breaker"))}</div>
        <div class="kpi-value">${esc(cfg.fuse.enabled ? tr(`已开启（${fusedActive} 熔断中）`, `Active (${fusedActive} fused)`) : tr("仅告警", "Alert only"))}</div>
        <div class="kpi-sub">${esc(cfg.fuse.enabled ? `${tr(`保底留 ${cfg.fuse.minActiveAccounts} 号`, `Keep ≥${cfg.fuse.minActiveAccounts} active`)} · ${formatFuseRecoveryShort(cfg)}` : tr("确认降智后只推送不自动停用", "Alerts only; no automatic pause"))}</div>
      </button>
      <button type="button" class="kpi" data-kpi-action="events" title="${esc(tr("查看完整巡检日志", "Open Event Log"))}">
        <div class="kpi-label">${esc(tr("最近一次巡检", "Last Patrol"))}</div>
        <div class="kpi-value">${esc(rt.lastPatrolAt ? fmtAgo(rt.lastPatrolAt) : tr("暂无", "Never"))}</div>
        <div class="kpi-sub">${esc(sumText)}</div>
      </button>
    `;
  }

  function isRuleFormOpen() {
    const form = $("#add-rule-form");
    return Boolean(form && !form.classList.contains("hidden"));
  }

  function parkRuleForm() {
    const form = $("#add-rule-form");
    const anchor = $("#add-rule-anchor");
    if (!form || !anchor) return;
    form.classList.remove("is-inline-edit");
    if (form.parentElement !== anchor) anchor.appendChild(form);
  }

  function mountRuleForm() {
    const form = $("#add-rule-form");
    if (!form) return;
    if (!editingRuleId) {
      parkRuleForm();
      return;
    }
    const list = $("#rules-list");
    const row = list ? [...list.children].find((n) => n.dataset?.ruleId === editingRuleId) : null;
    if (!row) {
      closeRuleForm({ rerender: false });
      return;
    }
    form.classList.add("is-inline-edit");
    row.after(form);
  }

  function renderRules() {
    const rules = state.config?.targets || [];
    const el = $("#rules-list");
    const form = $("#add-rule-form");
    const focused = form && form.contains(document.activeElement) ? document.activeElement : null;
    const selStart = typeof focused?.selectionStart === "number" ? focused.selectionStart : null;
    const selEnd = typeof focused?.selectionEnd === "number" ? focused.selectionEnd : null;

    parkRuleForm();
    if (editingRuleId && !rules.some((r) => r.id === editingRuleId)) {
      closeRuleForm({ rerender: false });
    }
    if (rules.length === 0) {
      el.innerHTML = `<div class="empty">${esc(tr("还没有监控规则，点击右上角「+ 添加模型」选择一个模型即可开始巡检。", "No monitoring rules yet. Click + Add Rule above to get started."))}</div>`;
      return;
    }
    const subProviderIds = new Set((state.catalog?.subscriptionProviders || []).map((p) => p.id));
    el.innerHTML = rules
      .map((r) => {
        const isEditing = editingRuleId === r.id && isRuleFormOpen();
        const scopeText = !subProviderIds.has(r.provider)
          ? tr("API 通道（默认路由）", "API channel (default route)")
          : r.accountScope === "selected" && r.accounts.length
            ? tr(`指定账号 (${r.accounts.length}个): ${r.accounts.map(maskAccount).join(", ")}`, `Selected (${r.accounts.length}): ${r.accounts.map(maskAccount).join(", ")}`)
            : tr("全部启用中账号", "All enabled accounts");
        const allowText = r.allowedPredictions?.length
          ? tr(` · 白名单: ${r.allowedPredictions.join(", ")}`, ` · Aliases: ${r.allowedPredictions.join(", ")}`)
          : "";
        return `
          <div class="item-row${r.enabled ? "" : " is-paused"}${isEditing ? " is-editing" : ""}" data-rule-id="${esc(r.id)}">
            <div class="item-main">
              <div class="item-title">
                <span class="mono">${esc(r.model)}</span>
                <span class="badge ${r.enabled ? "ok" : "muted"}">${esc(r.enabled ? tr("监控中", "Active") : tr("已停用", "Disabled"))}</span>
              </div>
              <div class="item-meta">
                <span>${esc(tr("范围：", "Scope: "))}${esc(scopeText)}${esc(allowText)}</span>
              </div>
            </div>
            <div class="item-actions">
              <label class="switch" title="${esc(r.enabled ? tr("关闭此规则", "Disable rule") : tr("启用此规则", "Enable rule"))}">
                <input type="checkbox" data-rule-toggle="${esc(r.id)}" ${r.enabled ? "checked" : ""} />
                <span>${esc(r.enabled ? tr("启用", "On") : tr("停用", "Off"))}</span>
              </label>
              <button class="btn ghost small" type="button" data-rule-edit="${esc(r.id)}">${esc(isEditing ? tr("收起", "Close") : tr("编辑", "Edit"))}</button>
              <button class="btn ghost danger small" type="button" data-rule-del="${esc(r.id)}">${esc(tr("删除", "Delete"))}</button>
            </div>
          </div>
        `;
      })
      .join("");

    mountRuleForm();
    if (focused && form?.contains(focused)) {
      focused.focus({ preventScroll: true });
      if (selStart !== null && selEnd !== null && typeof focused.setSelectionRange === "function") {
        try {
          focused.setSelectionRange(selStart, selEnd);
        } catch {}
      }
    }
  }

  function sortByAccountOrder(items, getKey) {
    const order = state.config?.accountOrder;
    if (!Array.isArray(order) || order.length === 0 || items.length < 2) return items;
    const orderMap = new Map(order.map((k, i) => [String(k).toLowerCase(), i]));
    return [...items].sort((a, b) => {
      const ka = String(getKey(a)).toLowerCase();
      const kb = String(getKey(b)).toLowerCase();
      const ia = orderMap.has(ka) ? orderMap.get(ka) : Number.MAX_SAFE_INTEGER;
      const ib = orderMap.has(kb) ? orderMap.get(kb) : Number.MAX_SAFE_INTEGER;
      return ia - ib;
    });
  }

  function findFusedInfo(fusedMap, provider, account) {
    const exact = fusedMap[`${provider}::${account}`];
    if (exact) return exact;
    const accLow = String(account || "").toLowerCase();
    return (
      Object.values(fusedMap || {}).find(
        (f) => f && f.provider === provider && String(f.account || "").toLowerCase() === accLow,
      ) || null
    );
  }

  function renderQuotaPill(w) {
    if (w.remaining === null || w.remaining === undefined) return "";
    const pct = Math.max(0, Math.min(100, Number(w.remaining) || 0));
    const level = pct <= 15 ? "bad" : pct <= 30 ? "warn" : "";
    const resetTip = w.resetsAt ? `${tr("重置时间：", "Resets: ")}${fmtTime(w.resetsAt)}` : "";
    const wName = formatWindowLabel(w.name);
    return `<span class="quota-pill ${level ? `text-${level}` : ""}" title="${esc(resetTip)}">${esc(wName)} <span class="quota-bar"><span class="quota-bar-fill ${level}" style="width:${pct}%"></span></span> ${pct}%</span>`;
  }

  const NOTE_STATUSES = new Set(["error", "uncertain", "auth_invalid", "route_drift"]);

  function resolveSubscriptionPresentation(acc, latest, fuseInfo) {
    const isFusedByGuard = Boolean(fuseInfo && !fuseInfo.restoredAt && !acc.enabled);
    const isRecoveredReady = Boolean(fuseInfo?.recoveredReady && !fuseInfo.restoredAt && !acc.enabled);
    const isManualRecovered = Boolean(!acc.enabled && !isFusedByGuard && latest?.status === "recovered_ready");
    const isQuotaZero = acc.enabled && isAccountQuotaExhausted(acc);
    const degradedDetail = latest?.lastPrediction
      ? `${tr("降智 ", "degraded ")}${latest.lastPrediction} (${fmtPct(latest.lastProbability)})`
      : tr("确认降智", "degraded");

    let category = "online";
    let badge = "";
    if (isRecoveredReady) {
      category = "issues";
      badge = `<span class="badge ok">${esc(tr("冷却已恢复", "Recovered"))} · ${esc(latest?.lastPrediction || tr("一致", "ok"))} (${esc(fmtPct(latest?.lastProbability))})</span>`;
    } else if (isFusedByGuard) {
      category = "issues";
      const detailTag =
        fuseInfo?.reasonType === "auth_invalid" || latest?.status === "auth_invalid"
          ? tr("凭证失效 · 需重登", "Auth invalid · Re-login")
          : latest?.status === "error"
            ? tr("采样出错", "error")
            : degradedDetail;
      badge = `<span class="badge bad">${esc(tr("已熔断", "Fused"))} · ${esc(detailTag)}</span>`;
    } else if (!acc.enabled) {
      category = "paused";
      if (isManualRecovered) {
        badge = `<span class="badge ok">${esc(tr("已暂停 · 已恢复", "Paused · Recovered"))} ${esc(latest?.lastPrediction || tr("一致", "ok"))} (${esc(fmtPct(latest?.lastProbability))})</span>`;
      } else if (latest?.status === "auth_invalid") {
        category = "issues";
        badge = `<span class="badge bad">${esc(tr("已暂停 · 凭证失效", "Paused · Auth invalid"))}</span>`;
      } else if (latest?.status === "degraded") {
        badge = `<span class="badge bad">${esc(tr("已暂停", "Paused"))} · ${esc(degradedDetail)}</span>`;
      } else if (latest?.status === "route_drift") {
        badge = `<span class="badge warn">${esc(tr("已暂停 · 路由漂移", "Paused · Route drift"))}</span>`;
      } else if (latest?.status === "error" || latest?.status === "uncertain") {
        badge = `<span class="badge warn">${esc(tr("已暂停", "Paused"))} · ${esc(latest.status === "error" ? tr("采样出错", "Error") : tr("置信度不足", "Uncertain"))}</span>`;
      } else if (latest?.status === "healthy" && latest.lastPrediction) {
        badge = `<span class="badge muted">${esc(tr("已暂停", "Paused"))} · ${esc(latest.lastPrediction)} (${esc(fmtPct(latest.lastProbability))})</span>`;
      } else {
        badge = `<span class="badge muted">${esc(tr("已暂停", "Paused"))}</span>`;
      }
    } else {
      const quotaSuffix = isQuotaZero ? ` · ${tr("额度耗尽", "Quota 0%")}` : "";
      if (isQuotaZero) category = "issues";
      if (!latest || !latest.status) {
        badge = isQuotaZero
          ? `<span class="badge warn">${esc(tr("额度耗尽 · 待重置", "Quota 0% · Waiting reset"))}</span>`
          : `<span class="badge ok">${esc(tr("启用中 · 待巡检", "Active · Pending"))}</span>`;
      } else if (latest.status === "healthy" || latest.status === "recovered_ready") {
        const modelText = `${latest.lastPrediction || tr("真模型", "ok")} (${fmtPct(latest.lastProbability)})`;
        badge = isQuotaZero
          ? `<span class="badge warn">${esc(tr("额度耗尽", "Quota 0%"))} · ${esc(modelText)}</span>`
          : `<span class="badge ok">${esc(tr("启用中", "Active"))} · ${esc(modelText)}</span>`;
      } else if (latest.status === "suspect") {
        category = "issues";
        badge = `<span class="badge warn">${esc(tr("疑似降智", "Suspect"))} · ${esc(latest.lastPrediction || "-")} (${esc(fmtPct(latest.lastProbability))})${esc(quotaSuffix)}</span>`;
      } else if (latest.status === "auth_invalid") {
        category = "issues";
        badge = `<span class="badge bad">${esc(tr("凭证失效 · 需重登", "Auth invalid · Re-login"))}${esc(quotaSuffix)}</span>`;
      } else if (latest.status === "route_drift") {
        category = "issues";
        badge = `<span class="badge warn">${esc(tr("启用中 · 路由漂移", "Active · Route drift"))}${esc(quotaSuffix)}</span>`;
      } else if (latest.status === "degraded") {
        category = "issues";
        const fuseTip = latest.lastFuseSummary ? ` title="${esc(maskText(tx(latest.lastFuseSummary)))}"` : "";
        badge =
          latest.lastFuseAction === "protected_last_account"
            ? `<span class="badge bad"${fuseTip}>${esc(tr("保底未停", "Kept (min active)"))} · ${esc(degradedDetail)}${esc(quotaSuffix)}</span>`
            : `<span class="badge bad"${fuseTip}>${esc(tr("确认降智", "Degraded"))} · ${esc(latest.lastPrediction || "-")} (${esc(fmtPct(latest.lastProbability))})${esc(quotaSuffix)}</span>`;
      } else if (latest.status === "restored") {
        badge = isQuotaZero
          ? `<span class="badge warn">${esc(tr("额度耗尽 · 已恢复待检", "Quota 0% · Restored"))}</span>`
          : `<span class="badge info">${esc(tr("启用中 · 已恢复待检", "Active · Restored"))}</span>`;
      } else {
        category = "issues";
        badge = `<span class="badge warn">${esc(tr("启用中", "Active"))} · ${esc(latest.status === "error" ? tr("采样出错", "Error") : tr("置信度不足", "Uncertain"))}${esc(quotaSuffix)}</span>`;
      }
    }
    return { category, badge, isRecoveredReady, isManualRecovered, isQuotaZero };
  }

  function renderAccounts() {
    if (isDraggingAccounts) {
      pendingAccountsRender = true;
      return;
    }
    const providers = state.catalog?.subscriptionProviders || [];
    const statesMap = state.runtime?.accountStates || {};
    const fusedMap = state.runtime?.fusedAccounts || {};
    const speedMap = state.runtime?.speedMetrics || {};
    const pendingList = state.runtime?.pendingRechecks || [];
    const rules = state.config?.targets || [];
    const el = $("#accounts-list");

    const entries = [];
    const subProviderIds = new Set(providers.map((p) => p.id));
    for (const p of providers) {
      const pRules = rules.filter((r) => r.provider === p.id && r.enabled);
      const defaultModel =
        pRules[0]?.model ||
        (p.chosenModels?.[0] ? (p.chosenModels[0].includes("/") ? p.chosenModels[0] : `${p.id}/${p.chosenModels[0]}`) : "");

      for (const acc of p.accounts) {
        const matchingStates = Object.values(statesMap)
          .filter((s) => s.provider === p.id && String(s.account || "").toLowerCase() === String(acc.user).toLowerCase())
          .sort((a, b) => String(b.lastCheckedAt || "").localeCompare(String(a.lastCheckedAt || "")));
        const latest = matchingStates[0] || null;
        const fuseInfo = findFusedInfo(fusedMap, p.id, acc.user);
        const { category, badge: primaryBadge, isRecoveredReady, isManualRecovered, isQuotaZero } =
          resolveSubscriptionPresentation(acc, latest, fuseInfo);

        const metrics = [];
        const checkModel = latest?.model || defaultModel;
        metrics.push(`<span class="mono">${esc(checkModel || tr("未配置模型", "No model rule"))}</span>`);

        for (const w of (acc.quotas || []).slice(0, 2)) {
          const pill = renderQuotaPill(w);
          if (pill) metrics.push(pill);
        }

        const modelBase = checkModel.includes("/") ? checkModel.split("/").slice(1).join("/") : checkModel;
        const sm = speedMap[`${p.id}::${String(acc.user).toLowerCase()}::${modelBase.toLowerCase()}`];
        if (sm?.recentMedianTps) {
          const spike = sm.spikePct !== null && sm.spikePct >= (state.config?.speedWatch?.spikePercent ?? 25);
          const tip = tr(
            `近 45 分钟中位吐字速度（样本 ${sm.recentCount} 条${sm.baselineMedianTps ? `，基线 ${sm.baselineMedianTps} tok/s` : ""}）`,
            `45m median tok/s (${sm.recentCount} samples${sm.baselineMedianTps ? `, baseline ${sm.baselineMedianTps} tok/s` : ""})`,
          );
          metrics.push(`<span title="${esc(tip)}">${sm.recentMedianTps} tok/s${spike ? ` <span class="text-warn">(+${sm.spikePct}%)</span>` : ""}</span>`);
        }

        if (latest?.lastCheckedAt) {
          const checkLabel = tr(`${fmtAgo(latest.lastCheckedAt)}巡检`, `checked ${fmtAgo(latest.lastCheckedAt)}`);
          metrics.push(
            latest.lastJobId
              ? `<button type="button" class="meta-link" data-open-job="${esc(latest.lastJobId)}" title="${esc(tr("查看最近一次检测的题目与回复", "View latest check prompt & response"))}">${esc(checkLabel)} ›</button>`
              : `<span>${esc(checkLabel)}</span>`,
          );
        }
        const pendingRecheck = pendingList.find(
          (r) => r.provider === p.id && String(r.account || "").toLowerCase() === String(acc.user).toLowerCase(),
        );
        if (pendingRecheck) {
          const recText = pendingRecheck.queued
            ? tr("排队复测中", "Recheck queued")
            : tr(`${fmtCountdown(pendingRecheck.dueAt)}复测`, `recheck ${fmtCountdown(pendingRecheck.dueAt)}`);
          metrics.push(`<span class="text-warn" title="${esc(`${tr("计划复测：", "Due: ")}${fmtTime(pendingRecheck.dueAt)}`)}">${esc(recText)}</span>`);
        }
        if (acc.offUntil) {
          metrics.push(`<span>${esc(tr(`自动恢复：${fmtTime(acc.offUntil)}`, `Auto-resume: ${fmtTime(acc.offUntil)}`))}</span>`);
        }

        const showNote = Boolean(latest?.lastReason && NOTE_STATUSES.has(latest.status));

        const fpReady = state.health?.detector?.ok !== false;
        const checkTip = !fpReady
          ? tr("Magpie 本地网关未连接", "Local gateway offline")
          : isQuotaZero
            ? tr("当前账号额度已耗尽，仍可手动检测（记入监控状态）", "Quota exhausted; manual check still available")
            : tr("单账号巡检（记入状态并按策略触发告警/熔断）", "Run guarded check on this account");
        const checkBtn = checkModel
          ? `<button class="btn ghost small" type="button" data-check-one='${esc(JSON.stringify({ provider: p.id, account: acc.user, model: checkModel }))}' ${state.runtime?.running || !fpReady ? "disabled" : ""} title="${esc(checkTip)}">${esc(tr("检测", "Check"))}</button>`
          : "";

        const toggleAccBtn = acc.enabled
          ? `<button class="btn ghost small" type="button" data-acc-pause='${esc(JSON.stringify({ provider: p.id, agent: p.agent, account: acc.user }))}'>${esc(tr("暂停", "Pause"))}</button>`
          : isRecoveredReady || isManualRecovered
            ? `<button class="btn small" type="button" data-acc-restore='${esc(JSON.stringify({ provider: p.id, agent: p.agent, account: acc.user }))}'><span class="dot ok-dot"></span>${esc(tr("已恢复 · 立即启用", "Recovered · Enable"))}</button>`
            : `<button class="btn small" type="button" data-acc-restore='${esc(JSON.stringify({ provider: p.id, agent: p.agent, account: acc.user }))}'>${esc(tr("恢复启用", "Enable"))}</button>`;

        const planLabel = formatPlan(acc.plan, p.id, p.agent);
        const orderKey = `${p.id}::${String(acc.user).toLowerCase()}`;
        entries.push({
          key: orderKey,
          category,
          searchText: `${acc.user} ${p.name} ${p.id} ${planLabel} ${checkModel} ${latest?.lastPrediction || ""}`.toLowerCase(),
          paused: false,
          mainHtml: `
            <div class="item-main">
              <div class="item-title">
                <span>${esc(maskAccount(acc.user))}</span>
                <span class="acc-plan">${esc(p.name)}${planLabel ? ` · ${esc(planLabel)}` : ""}</span>
                ${primaryBadge}
              </div>
              <div class="item-meta">
                ${metrics.join('<span class="sep">·</span>')}
              </div>
              ${showNote ? `<div class="item-note">${esc(maskText(tx(latest.lastReason)))}</div>` : ""}
            </div>
            <div class="item-actions">
              ${checkBtn}
              ${toggleAccBtn}
            </div>
          `,
        });
      }
    }

    // Non-subscription API / relay rules (no subscription login pool)
    const fpReady = state.health?.detector?.ok !== false;
    for (const r of rules) {
      if (subProviderIds.has(r.provider)) continue;
      const latest =
        statesMap[`${r.provider}::_default::${r.model}`] ||
        Object.values(statesMap)
          .filter((s) => s.provider === r.provider && s.model === r.model)
          .sort((a, b) => String(b.lastCheckedAt || "").localeCompare(String(a.lastCheckedAt || "")))[0] ||
        null;

      let badge;
      let category = "online";
      if (!r.enabled) {
        category = "paused";
        badge = `<span class="badge muted">${esc(tr("规则已停用", "Disabled"))}</span>`;
      } else if (!latest || !latest.status) {
        badge = `<span class="badge ok">${esc(tr("监控中 · 待巡检", "Active · Pending"))}</span>`;
      } else if (latest.status === "healthy") {
        badge = `<span class="badge ok">${esc(tr("正常", "OK"))} · ${esc(latest.lastPrediction || tr("真模型", "ok"))} (${esc(fmtPct(latest.lastProbability))})</span>`;
      } else if (latest.status === "suspect") {
        category = "issues";
        badge = `<span class="badge warn">${esc(tr("疑似降智", "Suspect"))} · ${esc(latest.lastPrediction || "-")} (${esc(fmtPct(latest.lastProbability))})</span>`;
      } else if (latest.status === "degraded") {
        category = "issues";
        badge = `<span class="badge bad">${esc(tr("确认降智", "Degraded"))} · ${esc(latest.lastPrediction || "-")} (${esc(fmtPct(latest.lastProbability))})</span>`;
      } else if (latest.status === "auth_invalid") {
        category = "issues";
        badge = `<span class="badge bad">${esc(tr("凭证失效", "Auth invalid"))}</span>`;
      } else if (latest.status === "route_drift") {
        category = "issues";
        badge = `<span class="badge warn">${esc(tr("路由漂移", "Route drift"))}</span>`;
      } else {
        category = "issues";
        badge = `<span class="badge warn">${esc(latest.status === "error" ? tr("采样出错", "Error") : tr("置信度不足", "Uncertain"))}</span>`;
      }

      const metrics = [`<span class="mono">${esc(r.provider || "api")}</span>`];
      if (latest?.lastCheckedAt) {
        const checkLabel = tr(`${fmtAgo(latest.lastCheckedAt)}巡检`, `checked ${fmtAgo(latest.lastCheckedAt)}`);
        metrics.push(
          latest.lastJobId
            ? `<button type="button" class="meta-link" data-open-job="${esc(latest.lastJobId)}" title="${esc(tr("查看最近一次检测的题目与回复", "View latest check prompt & response"))}">${esc(checkLabel)} ›</button>`
            : `<span>${esc(checkLabel)}</span>`,
        );
      }
      const apiPendingRecheck = pendingList.find(
        (pr) => pr.provider === r.provider && !pr.account && String(pr.model || "").toLowerCase() === String(r.model).toLowerCase(),
      );
      if (apiPendingRecheck) {
        const recText = apiPendingRecheck.queued
          ? tr("排队复测中", "Recheck queued")
          : tr(`${fmtCountdown(apiPendingRecheck.dueAt)}复测`, `recheck ${fmtCountdown(apiPendingRecheck.dueAt)}`);
        metrics.push(`<span class="text-warn" title="${esc(`${tr("计划复测：", "Due: ")}${fmtTime(apiPendingRecheck.dueAt)}`)}">${esc(recText)}</span>`);
      }
      const showNote = Boolean(latest?.lastReason && NOTE_STATUSES.has(latest.status));

      entries.push({
        key: `api::${r.provider}::${String(r.model).toLowerCase()}`,
        category,
        searchText: `${r.model} ${r.provider} api ${latest?.lastPrediction || ""}`.toLowerCase(),
        paused: !r.enabled,
        mainHtml: `
          <div class="item-main">
            <div class="item-title">
              <span class="mono">${esc(r.model)}</span>
              <span class="acc-plan">${esc(tr("API 通道", "API"))}</span>
              ${badge}
            </div>
            <div class="item-meta">${metrics.join('<span class="sep">·</span>')}</div>
            ${showNote ? `<div class="item-note">${esc(tx(latest.lastReason))}</div>` : ""}
          </div>
          <div class="item-actions">
            <button class="btn ghost small" type="button" data-check-one='${esc(JSON.stringify({ provider: r.provider, account: "", model: r.model }))}' ${state.runtime?.running || !fpReady ? "disabled" : ""} title="${esc(fpReady ? "" : tr("Magpie 本地网关未连接", "Local gateway offline"))}">${esc(tr("检测", "Check"))}</button>
          </div>
        `,
      });
    }

    const counts = {
      all: entries.length,
      online: entries.filter((e) => e.category === "online").length,
      issues: entries.filter((e) => e.category === "issues").length,
      paused: entries.filter((e) => e.category === "paused").length,
    };

    const filterBox = $("#account-filter-tabs");
    if (filterBox) {
      filterBox.classList.toggle("hidden", entries.length < 2);
      const defs = [
        { id: "all", label: tr("全部", "All"), count: counts.all },
        { id: "online", label: tr("正常", "Healthy"), count: counts.online },
        { id: "issues", label: tr("异常/熔断", "Issues"), count: counts.issues },
        { id: "paused", label: tr("暂停", "Paused"), count: counts.paused },
      ];
      filterBox.innerHTML = defs
        .map(
          (d) =>
            `<button type="button" class="seg-btn${accountFilter === d.id ? " active" : ""}" data-account-filter="${d.id}">${esc(d.label)}<span class="seg-count">${d.count}</span></button>`,
        )
        .join("");
    }

    const searchWrap = $("#account-search-wrap");
    if (searchWrap) {
      searchWrap.classList.toggle("hidden", entries.length < 5);
    }

    const ordered = sortByAccountOrder(entries, (e) => e.key);
    const q = accountSearch.trim().toLowerCase();
    const filtered = ordered.filter((e) => {
      if (accountFilter !== "all" && e.category !== accountFilter) return false;
      if (q && !e.searchText.includes(q)) return false;
      return true;
    });

    const sortable = accountFilter === "all" && !q && filtered.length > 1;
    const handleHtml = sortable
      ? `<span class="drag-handle" title="${esc(tr("拖拽排序", "Drag to reorder"))}" aria-hidden="true">${DRAG_HANDLE_SVG}</span>`
      : "";

    el.innerHTML = filtered.length
      ? filtered
          .map(
            (e) =>
              `<div class="item-row${e.paused ? " is-paused" : ""}${sortable ? " is-sortable" : ""}" data-order-key="${esc(e.key)}">${handleHtml}${e.mainHtml}</div>`,
          )
          .join("")
      : entries.length > 0
        ? `<div class="empty">${esc(tr("当前筛选条件下无匹配账号。", "No accounts match the current filter."))} <button type="button" class="btn ghost small" data-reset-account-filter="1" style="margin-left:6px;">${esc(tr("显示全部", "Show all"))}</button></div>`
        : `<div class="empty">${esc(tr("暂无订阅账号或监控模型，可在下方「监控规则」添加任意 API 模型。", "No subscription accounts or rules yet. Add any model under Monitoring Rules below."))}</div>`;
  }

  function populateTimeSelects() {
    const startSel = $("#cfg-work-start");
    const endSel = $("#cfg-work-end");
    const digestSel = $("#cfg-digest-hour");
    const pad = (h) => `${String(h).padStart(2, "0")}:00`;
    if (startSel && startSel.options.length === 0) {
      startSel.innerHTML = Array.from({ length: 24 }, (_, h) => `<option value="${h}">${pad(h)}</option>`).join("");
    }
    if (endSel && endSel.options.length === 0) {
      endSel.innerHTML = Array.from({ length: 24 }, (_, i) => {
        const h = i + 1;
        return `<option value="${h}">${pad(h)}</option>`;
      }).join("");
    }
    if (digestSel && digestSel.options.length === 0) {
      digestSel.innerHTML = Array.from({ length: 24 }, (_, h) => `<option value="${h}">${pad(h)}</option>`).join("");
    }
  }

  function fillPolicyForm() {
    const cfg = state.config;
    if (!cfg) return;
    populateTimeSelects();
    $("#cfg-schedule-enabled").checked = cfg.schedule.enabled;
    $("#cfg-interval").value = cfg.schedule.intervalMinutes;
    $("#cfg-delay-targets").value = cfg.schedule.delayBetweenTargetsSec;
    $("#cfg-work-days").checked = cfg.schedule.workDaysOnly;
    $("#cfg-work-hours").checked = cfg.schedule.onlyWorkHours;
    $("#cfg-work-start").value = String(cfg.schedule.workStartHour);
    $("#cfg-work-end").value = String(cfg.schedule.workEndHour);
    $("#work-hours-row").classList.toggle("hidden", !cfg.schedule.onlyWorkHours);

    $("#cfg-confidence").value = cfg.detection.confidenceThreshold;
    $("#cfg-recheck-enabled").checked = cfg.recheck.enabled;
    $("#cfg-recheck-delay").value = cfg.recheck.delayMinutes;
    $("#cfg-bank-autocheck").checked = cfg.bank?.autoCheck !== false;

    $("#cfg-fuse-enabled").checked = cfg.fuse.enabled;
    $("#cfg-fuse-recovery").value = deriveFuseRecoveryMode(cfg);
    $("#cfg-fuse-duration").value = String(cfg.fuse.durationHours > 0 ? cfg.fuse.durationHours : 24);
    $("#cfg-cooldown-hours").value = cfg.cooldownRecheck?.intervalHours ?? 12;
    $("#cfg-fuse-min-active").value = cfg.fuse.minActiveAccounts;
    $("#cfg-alert-cooldown").value = cfg.fuse.alertCooldownMinutes;
    if ($("#cfg-fuse-auth-invalid")) $("#cfg-fuse-auth-invalid").checked = Boolean(cfg.fuse.autoDisableAuthInvalid);

    $("#cfg-speed-enabled").checked = cfg.speedWatch?.enabled !== false;
    $("#cfg-speed-interval").value = cfg.speedWatch?.intervalMinutes ?? 20;
    $("#cfg-speed-spike").value = cfg.speedWatch?.spikePercent ?? 25;
    $("#cfg-speed-samples").value = cfg.speedWatch?.minRecentSamples ?? 8;
    $("#cfg-speed-cooldown").value = cfg.speedWatch?.cooldownMinutes ?? 60;

    $("#cfg-digest-enabled").checked = Boolean(cfg.digest?.enabled);
    $("#cfg-digest-hour").value = String(cfg.digest?.hour ?? 9);

    $("#cfg-gw-url").value = cfg.connection.gatewayUrl || "";
    $("#cfg-gw-key").value = cfg.connection.gatewayApiKey || "";
    $("#cfg-bank-source").value = cfg.connection.bankSource || "";
    $("#cfg-magpie-url").value = cfg.connection.magpieWebUrl || "";
    $("#cfg-magpie-key").value = cfg.connection.magpieWebKey || "";
    $("#cfg-deadline").value = cfg.detection.deadlineSeconds;
    $("#cfg-sample-parallel").value = cfg.detection.sampleParallel;
    $("#cfg-retry-on-error").value = cfg.detection.retryOnError ?? 1;
    $("#cfg-api").value = cfg.detection.api === "anthropic" ? "messages" : cfg.detection.api || "auto";
    if ($("#cfg-header-preset")) $("#cfg-header-preset").value = cfg.detection.headerPreset || "none";
    if ($("#cfg-custom-headers")) $("#cfg-custom-headers").value = cfg.detection.customHeaders || "";
    syncPolicyVisualStates();
    syncProbeHeaderUi();
    captureFormSnapshot("policy");
  }

  function applyPolicyPreset(presetId) {
    const preset = POLICY_PRESETS[presetId];
    if (!preset) return;
    populateTimeSelects();
    $("#cfg-schedule-enabled").checked = preset.schedule.enabled;
    $("#cfg-interval").value = preset.schedule.intervalMinutes;
    $("#cfg-delay-targets").value = preset.schedule.delayBetweenTargetsSec;
    $("#cfg-work-days").checked = preset.schedule.workDaysOnly;
    $("#cfg-work-hours").checked = preset.schedule.onlyWorkHours;
    $("#cfg-work-start").value = String(preset.schedule.workStartHour);
    $("#cfg-work-end").value = String(preset.schedule.workEndHour);
    $("#work-hours-row").classList.toggle("hidden", !preset.schedule.onlyWorkHours);

    $("#cfg-confidence").value = preset.detection.confidenceThreshold;
    $("#cfg-recheck-enabled").checked = preset.recheck.enabled;
    $("#cfg-recheck-delay").value = preset.recheck.delayMinutes;

    $("#cfg-fuse-enabled").checked = preset.fuse.enabled;
    $("#cfg-fuse-recovery").value = deriveFuseRecoveryMode(preset);
    $("#cfg-fuse-duration").value = String(preset.fuse.durationHours > 0 ? preset.fuse.durationHours : 24);
    $("#cfg-cooldown-hours").value = preset.cooldownRecheck.intervalHours;
    $("#cfg-fuse-min-active").value = preset.fuse.minActiveAccounts;
    $("#cfg-alert-cooldown").value = preset.fuse.alertCooldownMinutes;

    $("#cfg-speed-enabled").checked = preset.speedWatch.enabled;
    $("#cfg-speed-interval").value = preset.speedWatch.intervalMinutes;
    $("#cfg-speed-spike").value = preset.speedWatch.spikePercent;
    $("#cfg-speed-samples").value = preset.speedWatch.minRecentSamples;
    $("#cfg-speed-cooldown").value = preset.speedWatch.cooldownMinutes;

    syncPolicyVisualStates();
    refreshDirty("policy");
    showToast(
      tr(`已填入「${preset.labelZh}」，点击底部「保存策略」生效`, `Applied "${preset.labelEn}" preset — click Save Policy to apply`),
      "ok",
    );
  }

  function syncPolicyVisualStates() {
    const guardOn = isGuardEnabled();
    const schedOn = Boolean($("#cfg-schedule-enabled")?.checked);
    $("#body-schedule")?.classList.toggle("is-dimmed", !schedOn);
    $("#field-recheck-delay")?.classList.toggle("is-dimmed", !$("#cfg-recheck-enabled").checked);
    $("#body-fuse")?.classList.toggle("is-dimmed", !$("#cfg-fuse-enabled").checked);
    $("#body-speed")?.classList.toggle("is-dimmed", !$("#cfg-speed-enabled").checked);
    $("#body-digest")?.classList.toggle("is-dimmed", !$("#cfg-digest-enabled").checked);

    const recMode = $("#cfg-fuse-recovery")?.value || "recheck_notify";
    const isRecheckMode = recMode === "recheck_auto" || recMode === "recheck_notify";
    const isTimedMode = recMode === "timed";
    $("#field-cooldown-hours")?.classList.toggle("hidden", !isRecheckMode);
    $("#field-fuse-duration")?.classList.toggle("hidden", !isTimedMode);
    const fuseGrid = $("#fuse-fields-grid");
    if (fuseGrid) {
      fuseGrid.classList.toggle("cols-3", recMode === "manual");
      fuseGrid.classList.toggle("cols-2", recMode !== "manual");
    }
    const recHint = $("#fuse-recovery-hint");
    if (recHint) {
      const hintMap = {
        recheck_auto: tr("定期验真，确认恢复真模型后自动启用", "Periodically re-tests and auto-enables once genuine model returns"),
        recheck_notify: tr("定期验真，恢复真模型后发通知由你手动启用", "Periodically re-tests and notifies you to re-enable manually"),
        manual: tr("停用后不自动复测，需在总览手动恢复启用", "Stays paused with no rechecks until you enable it manually"),
        timed: tr("到点由 Magpie 直接放回池中，不校验指纹", "Magpie resumes automatically after timeout without re-checking"),
      };
      recHint.textContent = hintMap[recMode] || "";
    }

    const schedBadge = $("#summary-schedule");
    if (schedBadge) {
      schedBadge.classList.toggle("hidden", guardOn || !schedOn);
      schedBadge.textContent = tr("总开关暂停", "Guard paused");
    }

    const curInterval = String($("#cfg-interval")?.value || "").trim();
    const humanEl = $("#interval-human");
    if (humanEl) {
      const h = fmtIntervalHuman(curInterval);
      humanEl.textContent = h ? `(${h})` : "";
    }
    $$(".pill-btn[data-interval]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.interval === curInterval);
    });

    const whSum = $("#work-hours-summary");
    const whOn = Boolean($("#cfg-work-hours")?.checked);
    const wdOn = Boolean($("#cfg-work-days")?.checked);
    const sh = String($("#cfg-work-start")?.value ?? 8).padStart(2, "0");
    const eh = String($("#cfg-work-end")?.value ?? 22).padStart(2, "0");
    const same = sh === eh;
    $("#cfg-work-start")?.classList.toggle("is-invalid", whOn && same);
    $("#cfg-work-end")?.classList.toggle("is-invalid", whOn && same);
    if (whSum) {
      whSum.classList.toggle("hidden", !whOn);
      if (whOn) {
        whSum.className = `badge ${same ? "bad" : "info"}`;
        whSum.textContent = same
          ? tr("起止时间不能相同", "Start & end cannot match")
          : `${wdOn ? tr("工作日 ", "Mon–Fri ") : tr("每天 ", "Daily ")}${sh}:00 – ${eh}:00`;
      }
    }

    const spOn = $("#cfg-speed-enabled")?.checked;
    const spInt = $("#cfg-speed-interval")?.value || 20;
    const spPct = $("#cfg-speed-spike")?.value || 25;
    const spSum = $("#summary-speed");
    if (spSum) {
      spSum.className = `badge ${spOn ? (guardOn ? "info" : "warn") : "muted"}`;
      spSum.textContent = spOn
        ? guardOn
          ? tr(`每 ${spInt}m · ≥${spPct}%`, `Every ${spInt}m · ≥${spPct}%`)
          : tr(`每 ${spInt}m · 已暂停`, `Every ${spInt}m · Paused`)
        : tr("已关闭", "Off");
    }

    const dgOn = $("#cfg-digest-enabled")?.checked;
    const dgHr = String($("#cfg-digest-hour")?.value ?? 9).padStart(2, "0");
    const dgSum = $("#summary-digest");
    if (dgSum) {
      dgSum.className = `badge ${dgOn ? (guardOn ? "info" : "warn") : "muted"}`;
      dgSum.textContent = dgOn
        ? guardOn
          ? tr(`每天 ${dgHr}:00`, `Daily ${dgHr}:00`)
          : tr(`每天 ${dgHr}:00 · 已暂停`, `Daily ${dgHr}:00 · Paused`)
        : tr("已关闭", "Off");
    }

    const hdrPreset = $("#cfg-header-preset")?.value || "none";
    $("#field-cfg-custom-headers")?.classList.toggle("hidden", hdrPreset !== "custom");
    const hdrHint = $("#cfg-header-preset-hint");
    if (hdrHint) {
      const preview = formatHeadersPreviewText(hdrPreset);
      hdrHint.textContent = preview || tr("还原特定客户端流量，排查中转站按 UA 区别对待", "Emulates client headers to catch UA-based model substitution");
    }

    $$(".preset-btn[data-policy-preset]").forEach((btn) => {
      const p = POLICY_PRESETS[btn.dataset.policyPreset];
      if (!p) return;
      const matches =
        Boolean($("#cfg-schedule-enabled")?.checked) === p.schedule.enabled &&
        Number($("#cfg-interval")?.value) === p.schedule.intervalMinutes &&
        Boolean($("#cfg-work-days")?.checked) === p.schedule.workDaysOnly &&
        Boolean($("#cfg-work-hours")?.checked) === p.schedule.onlyWorkHours &&
        Number($("#cfg-confidence")?.value) === p.detection.confidenceThreshold &&
        Boolean($("#cfg-recheck-enabled")?.checked) === p.recheck.enabled &&
        Number($("#cfg-recheck-delay")?.value) === p.recheck.delayMinutes &&
        Boolean($("#cfg-fuse-enabled")?.checked) === p.fuse.enabled &&
        ($("#cfg-fuse-recovery")?.value || "manual") === deriveFuseRecoveryMode(p) &&
        (!p.cooldownRecheck.enabled || Number($("#cfg-cooldown-hours")?.value) === p.cooldownRecheck.intervalHours) &&
        Boolean($("#cfg-speed-enabled")?.checked) === p.speedWatch.enabled &&
        Number($("#cfg-speed-spike")?.value) === p.speedWatch.spikePercent;
      btn.classList.toggle("active", matches);
    });
  }

  const NOTIFY_CHANNEL_IDS = ["dingtalk", "wecom", "feishu", "telegram", "discord", "bark", "webhook"];

  function validateWebhookHeadersInput() {
    const input = $("#ntf-wh-headers");
    const errEl = $("#ntf-wh-headers-err");
    if (!input || !errEl) return true;
    const raw = input.value.trim();
    if (!raw) {
      input.classList.remove("is-invalid");
      errEl.classList.add("hidden");
      errEl.textContent = "";
      return true;
    }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(tr('必须为 JSON 对象（例如 {"Authorization":"Bearer xxx"}）', 'Must be a JSON object, e.g. {"Authorization":"Bearer xxx"}'));
      }
      input.classList.remove("is-invalid");
      errEl.classList.add("hidden");
      errEl.textContent = "";
      return true;
    } catch (err) {
      input.classList.add("is-invalid");
      errEl.textContent = err?.message || tr("JSON 格式错误", "Invalid JSON");
      errEl.classList.remove("hidden");
      return false;
    }
  }

  function sortNotifyChannels() {
    const container = $("#notify-channels-card");
    const n = state.config?.notifications;
    if (!container || !n) return;
    const rank = (id) => {
      const ch = n[id];
      if (ch?.enabled && ch?._configured) return 0;
      if (ch?._configured) return 1;
      return 2;
    };
    const sorted = [...NOTIFY_CHANNEL_IDS].sort((a, b) => rank(a) - rank(b) || NOTIFY_CHANNEL_IDS.indexOf(a) - NOTIFY_CHANNEL_IDS.indexOf(b));
    for (const id of sorted) {
      const card = $(`#card-${id}`);
      if (card && card.parentElement === container) container.appendChild(card);
    }
  }

  function renderNotifyBadges() {
    const n = state.config?.notifications;
    if (!n) return;
    for (const id of NOTIFY_CHANNEL_IDS) {
      const b = $(`#status-${id}`);
      if (!b) continue;
      const ch = n[id];
      if (ch?.enabled && ch?._configured) {
        b.className = "badge ok";
        b.textContent = tr("已启用", "Active");
      } else if (ch?._configured) {
        b.className = "badge info";
        b.textContent = tr("已配未启用", "Saved (off)");
      } else {
        b.className = "badge muted";
        b.textContent = tr("未配置", "Not set");
      }
    }
  }

  function fillNotifyForm() {
    const n = state.config?.notifications;
    if (!n) return;
    $("#cfg-notify-degraded").checked = n.notifyOnDegraded !== false;
    if ($("#cfg-notify-auth-invalid")) $("#cfg-notify-auth-invalid").checked = n.notifyOnAuthInvalid !== false;
    $("#cfg-notify-suspect").checked = n.notifyOnSuspect;
    $("#cfg-notify-fp").checked = n.notifyOnFalsePositive;
    $("#cfg-notify-error").checked = n.notifyOnError;

    $("#ntf-dt-enabled").checked = n.dingtalk.enabled;
    $("#ntf-dt-webhook").value = n.dingtalk.webhook || "";
    $("#ntf-dt-secret").value = n.dingtalk.secret || "";
    $("#ntf-dt-mobiles").value = n.dingtalk.atMobiles || "";
    $("#ntf-dt-atall").checked = n.dingtalk.atAll;

    $("#ntf-wc-enabled").checked = n.wecom.enabled;
    $("#ntf-wc-webhook").value = n.wecom.webhook || "";

    $("#ntf-fs-enabled").checked = n.feishu.enabled;
    $("#ntf-fs-webhook").value = n.feishu.webhook || "";
    $("#ntf-fs-secret").value = n.feishu.secret || "";

    $("#ntf-tg-enabled").checked = Boolean(n.telegram?.enabled);
    $("#ntf-tg-token").value = n.telegram?.botToken || "";
    $("#ntf-tg-chatid").value = n.telegram?.chatId || "";
    $("#ntf-tg-apibase").value = n.telegram?.apiBase || "";

    $("#ntf-dc-enabled").checked = Boolean(n.discord?.enabled);
    $("#ntf-dc-webhook").value = n.discord?.webhook || "";

    $("#ntf-bk-enabled").checked = Boolean(n.bark?.enabled);
    $("#ntf-bk-server").value = n.bark?.server || "https://api.day.app";
    $("#ntf-bk-key").value = n.bark?.deviceKey || "";
    $("#ntf-bk-group").value = n.bark?.group || "FingerprintGuard";

    $("#ntf-wh-enabled").checked = n.webhook.enabled;
    $("#ntf-wh-url").value = n.webhook.url || "";
    $("#ntf-wh-secret").value = n.webhook.secret || "";
    $("#ntf-wh-headers").value = n.webhook.headersJson || "";

    validateWebhookHeadersInput();
    renderNotifyBadges();
    sortNotifyChannels();
    captureFormSnapshot("notify");
  }

  const CHANNEL_LABEL_MAP = {
    dingtalk: () => tr("钉钉", "DingTalk"),
    wecom: () => tr("企微", "WeCom"),
    feishu: () => tr("飞书", "Feishu"),
    telegram: () => "Telegram",
    discord: () => "Discord",
    bark: () => "Bark",
    webhook: () => "Webhook",
  };

  function renderEvents() {
    const allEvents = state.runtime?.events || [];

    const accSel = $("#events-account-filter");
    if (accSel) {
      const accounts = new Set();
      for (const p of state.catalog?.subscriptionProviders || []) {
        for (const a of p.accounts || []) if (a.user) accounts.add(a.user);
      }
      for (const e of allEvents) if (e.account) accounts.add(e.account);
      const sorted = [...accounts].sort();
      const opts = [`<option value="">${esc(tr("全部账号", "All accounts"))}</option>`].concat(
        sorted.map((a) => `<option value="${esc(a)}">${esc(maskAccount(a))}</option>`),
      );
      const nextHtml = opts.join("");
      if (accSel.innerHTML !== nextHtml) accSel.innerHTML = nextHtml;
      if (eventAccountFilter && sorted.includes(eventAccountFilter)) {
        accSel.value = eventAccountFilter;
      } else {
        eventAccountFilter = "";
        accSel.value = "";
      }
    }

    const onlyAlerts = eventFilter === "alerts";
    const q = eventSearch.trim().toLowerCase();
    let events = allEvents;
    if (onlyAlerts) {
      events = events.filter((e) => e.level === "critical" || e.level === "warning");
    }
    if (eventAccountFilter) {
      events = events.filter((e) => e.account === eventAccountFilter);
    }
    if (q) {
      events = events.filter((e) => {
        const hay = `${e.title || ""} ${e.detail || ""} ${e.account || ""} ${e.model || ""} ${e.jobId || ""}`.toLowerCase();
        return hay.includes(q);
      });
    }

    const el = $("#events-list");
    const moreWrap = $("#events-more-wrap");
    const moreBtn = $("#btn-events-more");

    if (events.length === 0) {
      el.innerHTML = `<div class="empty">${esc(tr("暂无匹配记录。", "No matching events."))}</div>`;
      moreWrap?.classList.add("hidden");
      return;
    }

    const shown = events.slice(0, eventsVisibleLimit);
    const remaining = events.length - shown.length;
    if (moreWrap && moreBtn) {
      moreWrap.classList.toggle("hidden", remaining <= 0);
      if (remaining > 0) {
        moreBtn.textContent = tr(`加载更多（剩余 ${remaining} 条）`, `Load more (${remaining} left)`);
      }
    }

    el.innerHTML = shown
      .map((e) => {
        const chipsHtml =
          Array.isArray(e.notifyResults) && e.notifyResults.length
            ? `<div class="notify-chips">${e.notifyResults
                .map((r) => {
                  const chLabel = CHANNEL_LABEL_MAP[r.channel]?.() || r.channel;
                  return r.ok
                    ? `<span class="notify-chip ok">${esc(chLabel)} ✓</span>`
                    : `<span class="notify-chip fail" title="${esc(r.error || "")}">${esc(chLabel)} ✗</span>`;
                })
                .join("")}</div>`
            : "";
        return `
          <div class="event-row ${esc(e.level || "info")}">
            <div class="event-head">
              <strong>${esc(maskText(tx(e.title || e.type)))}</strong>
              <span class="muted small" title="${esc(fmtTime(e.at))}">${esc(fmtAgo(e.at))} · ${esc(fmtTime(e.at))}</span>
            </div>
            ${e.detail ? `<div class="small muted">${esc(maskText(tx(e.detail)))}</div>` : ""}
            ${chipsHtml}
            <div class="item-meta">
              ${e.model ? `<span class="mono">${esc(e.model)}</span>` : ""}
              ${e.account ? `<span>${esc(tr("账号：", "Account: "))}${esc(maskAccount(e.account))}</span>` : ""}
              ${e.jobId ? `<button type="button" class="meta-link" data-open-job="${esc(e.jobId)}" title="${esc(`${tr("查看本次检测的题目与回复", "View prompt & response for this check")} (${e.jobId})`)}">${esc(tr("查看详情", "Details"))} ›</button>` : ""}
            </div>
          </div>
        `;
      })
      .join("");
  }

  function renderModelOptions(select) {
    const models = state.catalog?.models || [];
    if (models.length === 0) {
      select.innerHTML = `<option value="">${esc(tr("未获取到模型（请检查网关连接）", "No models found (check gateway)"))}</option>`;
      return [];
    }
    const subIds = new Set((state.catalog?.subscriptionProviders || []).map((p) => p.id));
    const sorted = [...models].sort((a, b) => {
      const sa = subIds.has(a.provider) ? 0 : 1;
      const sb = subIds.has(b.provider) ? 0 : 1;
      return sa !== sb ? sa - sb : String(a.id).localeCompare(String(b.id));
    });
    select.innerHTML = sorted
      .map((m) => `<option value="${esc(m.id)}">${esc(m.id)}${m.name ? ` (${esc(m.name)})` : ""}</option>`)
      .join("");
    return sorted;
  }

  function populateAddRuleDropdown({ force = false } = {}) {
    if (!force && isRuleFormOpen()) return;
    if (renderModelOptions($("#new-rule-model")).length > 0) {
      renderAccountCheckboxesForSelectedModel();
    }
  }

  function renderAccountCheckboxesForSelectedModel() {
    const modelId = $("#new-rule-model").value || "";
    const provider = modelId.includes("/") ? modelId.split("/")[0] : "";
    const pInfo = (state.catalog?.subscriptionProviders || []).find((p) => p.id === provider);
    const isSubscription = Boolean(pInfo);
    const scopeField = $("#new-rule-scope-field");
    const grid = $("#rule-form-grid");
    if (scopeField) scopeField.classList.toggle("hidden", !isSubscription);
    if (grid) {
      grid.classList.toggle("cols-3", isSubscription);
      grid.classList.toggle("cols-2", !isSubscription);
    }
    if (!isSubscription) {
      $("#new-rule-scope").value = "all_enabled";
    }
    const scope = $("#new-rule-scope").value;
    const wrap = $("#new-rule-accounts-wrap");
    const box = $("#new-rule-accounts");
    wrap.classList.toggle("hidden", !isSubscription || scope !== "selected");
    if (!isSubscription || scope !== "selected") return;

    const accounts = pInfo?.accounts || [];
    if (accounts.length === 0) {
      box.innerHTML = `<span class="muted small">${esc(tr("该供应商没有多个订阅账号", "This provider has no multiple subscription accounts"))}</span>`;
      return;
    }
    box.innerHTML = accounts
      .map(
        (a) => `
        <label class="chip-check">
          <input type="checkbox" value="${esc(a.user)}" ${a.enabled ? "checked" : ""} />
          <span>${esc(maskAccount(a.user))}${a.enabled ? "" : esc(tr(" (已暂停)", " (paused)"))}</span>
        </label>
      `,
      )
      .join("");
  }

  function populateProbeDropdown() {
    const select = $("#probe-model");
    if (!select) return;
    const prefs = !probePrefsLoaded ? loadProbePrefs() : null;
    if (!probePrefsLoaded) {
      probePrefsLoaded = true;
      if (prefs?.api && $("#probe-api")) $("#probe-api").value = prefs.api;
      if (prefs?.headerPreset && $("#probe-header-preset")) $("#probe-header-preset").value = prefs.headerPreset;
      if (prefs?.customHeaders && $("#probe-custom-headers")) $("#probe-custom-headers").value = prefs.customHeaders;
    }
    const prevVal = select.value || prefs?.model || "";
    const sorted = renderModelOptions(select);
    if (sorted.length === 0) {
      renderProbeAccountsDropdown(prefs?.account || "");
      syncProbeHeaderUi();
      return;
    }
    if (pendingActionProvider) {
      const match = sorted.find((m) => m.provider === pendingActionProvider);
      if (match) select.value = match.id;
      activateTab("probe");
      pendingActionProvider = "";
    } else if (prevVal && sorted.some((m) => m.id === prevVal)) {
      select.value = prevVal;
    } else {
      const activeRuleModel = (state.config?.targets || []).find((r) => r.enabled && sorted.some((m) => m.id === r.model))?.model;
      let preferredModel = activeRuleModel || "";
      if (!preferredModel) {
        for (const p of state.catalog?.subscriptionProviders || []) {
          const firstChosen = p.chosenModels?.[0];
          if (!firstChosen) continue;
          const candidate = firstChosen.includes("/") ? firstChosen : `${p.id}/${firstChosen}`;
          if (sorted.some((m) => m.id === candidate)) {
            preferredModel = candidate;
            break;
          }
        }
      }
      if (preferredModel) select.value = preferredModel;
    }
    renderProbeAccountsDropdown(prefs?.account || "");
    syncProbeHeaderUi();
  }

  function renderProbeAccountsDropdown(preferredAcc = "") {
    const select = $("#probe-account");
    if (!select) return;
    const prevVal = select.value || preferredAcc || "";
    const modelId = $("#probe-model")?.value || "";
    const provider = modelId.includes("/") ? modelId.split("/")[0] : "";
    const pInfo = (state.catalog?.subscriptionProviders || []).find((p) => p.id === provider);
    const accounts = sortByAccountOrder(pInfo?.accounts || [], (a) => `${provider}::${a.user}`);
    const opts = [`<option value="">${esc(tr("自动路由", "Auto route"))}</option>`];
    for (const a of accounts) {
      opts.push(`<option value="${esc(a.user)}">${esc(maskAccount(a.user))}${a.enabled ? "" : tr(" (已暂停)", " (paused)")}</option>`);
    }
    select.innerHTML = opts.join("");
    if (prevVal && accounts.some((a) => a.user === prevVal)) {
      select.value = prevVal;
    }
    const enabledCount = accounts.filter((a) => a.enabled).length;
    const allAccBtn = $("#btn-add-provider-compare");
    if (allAccBtn) {
      allAccBtn.classList.toggle("hidden", enabledCount < 2);
      if (enabledCount >= 2) {
        allAccBtn.textContent = tr(`+ 全账号 (${enabledCount})`, `+ All (${enabledCount})`);
      }
    }
  }

  function renderCompareResultInner(batch, { running, detReady }) {
    const items = Array.isArray(batch.items) ? batch.items : [];
    const durSec = Number.isFinite(batch.durationMs) ? `${(batch.durationMs / 1000).toFixed(1)}s` : "-";
    const okCount = items.filter((x) => x.verdict === "ok").length;
    const degCount = items.filter((x) => x.verdict === "degraded").length;
    const retryableSet = new Set(["error", "cancelled", "route_drift", "auth_invalid"]);
    const failedCount = items.filter((x) => retryableSet.has(x.verdict)).length;
    const hdrTag =
      batch.headerPreset && batch.headerPreset !== "none"
        ? ` · ${formatHeaderPresetName(batch.headerPreset)}`
        : "";

    const retryBtnHtml =
      failedCount > 0 && !running && detReady
        ? `<button class="btn ghost small" type="button" data-compare-retry="${esc(batch.id)}">${esc(tr(`仅重测失败项 (${failedCount})`, `Retry failed (${failedCount})`))}</button>`
        : "";
    const rerunAllBtnHtml =
      !running && detReady && items.length >= 2
        ? `<button class="btn ghost small" type="button" data-compare-rerun="${esc(batch.id)}">${esc(tr("再测本组", "Re-run"))}</button>`
        : "";
    const exportBtnHtml = `<button class="btn ghost small" type="button" data-export-probe="${esc(batch.id)}">${esc(tr("导出证据 JSON", "Export JSON"))}</button>`;
    const copyBtnHtml = `<button class="btn ghost small" type="button" data-copy-probe-summary="${esc(batch.id)}">${esc(tr("复制摘要", "Copy Summary"))}</button>`;

    const rowsHtml = items
      .map((it) => {
        const v = getVerdictMeta(it.verdict);
        const pct = Number.isFinite(it.probability) ? Math.max(0, Math.min(100, Number(it.probability) * 100)) : null;
        const okSamples = (it.samples || []).filter((s) => s.state === "complete" || s.state === "truncated").length;
        const totalSamples = (it.samples || []).length || 3;
        const itemDur = Number.isFinite(it.durationMs) && it.durationMs > 0 ? `${(it.durationMs / 1000).toFixed(1)}s` : "";
        const driftNote = it.provenanceMismatch
          ? `<span class="small text-warn">${esc(tr(`实际路由 → ${[it.actualProvider, it.actualModel].filter(Boolean).join("/") || "-"}`, `Routed → ${[it.actualProvider, it.actualModel].filter(Boolean).join("/") || "-"}`))}</span>`
          : "";
        const errNote =
          !it.prediction && it.reason
            ? `<div class="small muted">${esc(maskText(tx(it.reason)))}</div>`
            : "";
        const predHtml = it.prediction
          ? `<div class="compare-pred">
              <div class="compare-pred-top">
                <span class="mono ${it.verdict === "degraded" ? "text-bad" : ""}">${esc(it.predictionName || it.prediction)}</span>
                <span class="probe-bar-pct">${pct !== null ? `${pct.toFixed(1)}%` : "-"}</span>
              </div>
              <div class="probe-bar-track"><div class="probe-bar-fill${it.verdict === "degraded" ? " bad" : ""}" style="width:${(pct ?? 0).toFixed(1)}%"></div></div>
            </div>`
          : `<div class="compare-pred">${errNote || `<span class="muted small">-</span>`}</div>`;
        const canOpen = Boolean(it.id && it.verdict !== "cancelled");
        return `
          <div class="compare-row">
            <div class="compare-target">
              <span class="mono">${esc(it.model)}</span>
              <span class="muted small">${it.account ? esc(maskAccount(it.account)) : esc(tr("自动路由", "Auto route"))}${itemDur ? ` · ${esc(itemDur)}` : ""} · ${okSamples}/${totalSamples}</span>
              ${driftNote}
            </div>
            <div><span class="badge ${v.cls}">${esc(v.text)}</span></div>
            ${predHtml}
            <div>
              ${canOpen ? `<button type="button" class="btn ghost small" data-open-job="${esc(it.id)}" data-sample-idx="0">${esc(tr("详情", "Details"))} ›</button>` : ""}
            </div>
          </div>
        `;
      })
      .join("");

    const challenges = Array.isArray(batch.sharedChallenges) ? batch.sharedChallenges : [];
    const challengesHtml = challenges.length
      ? `<details class="compare-challenges">
          <summary>${esc(tr(`查看本次共用的 ${challenges.length} 道题目`, `View ${challenges.length} shared challenges`))}</summary>
          <div class="compare-challenge-list">
            ${challenges
              .map(
                (c, idx) => `
                <div class="qa-block">
                  <span class="qa-label">${esc(tr(`题目 #${c.index || idx + 1}（要求 ${c.expected_count || "?"} 个数）`, `Challenge #${c.index || idx + 1} (${c.expected_count || "?"} numbers)`))}</span>
                  <pre class="qa-pre">${esc(c.prompt || "")}</pre>
                </div>`,
              )
              .join("")}
          </div>
        </details>`
      : "";

    return `
      <div class="probe-result-head">
        <div class="row-gap">
          <span class="badge info">${esc(tr(`同题对比 · ${items.length} 项`, `Shared Compare · ${items.length}`))}</span>
          <span class="small muted">${esc(tr(`一致 ${okCount} · 疑似降智 ${degCount}${failedCount ? ` · 异常 ${failedCount}` : ""}`, `Match ${okCount} · Degraded ${degCount}${failedCount ? ` · Failed ${failedCount}` : ""}`))}</span>
        </div>
        <div class="row-gap">
          <span class="muted small">${esc(batch.api || "auto")}${esc(hdrTag)} · ${esc(tr("耗时 ", ""))}${esc(durSec)} · ${esc(fmtTime(batch.at))}</span>
          ${retryBtnHtml}
          ${rerunAllBtnHtml}
          ${exportBtnHtml}
          ${copyBtnHtml}
        </div>
      </div>
      <div class="compare-list">${rowsHtml}</div>
      ${challengesHtml}
    `;
  }

  function renderProbe() {
    const btn = $("#btn-run-probe");
    const clearBtn = $("#btn-clear-probe");
    const addCompareBtn = $("#btn-add-compare");
    const addAllBtn = $("#btn-add-provider-compare");
    const detReady = state.health?.detector?.ok !== false;
    const hasModels = (state.catalog?.models || []).length > 0;
    const running = state.runtime?.running;
    const isProbing = running?.type === "probe_only";
    if (addCompareBtn) addCompareBtn.disabled = Boolean(running) || !hasModels || compareQueue.length >= 8;
    if (addAllBtn) addAllBtn.disabled = Boolean(running) || !hasModels || compareQueue.length >= 8;
    renderCompareBar();
    if (btn && btn.dataset.busy !== "1") {
      btn.disabled = Boolean(running) || !detReady || !hasModels;
      btn.textContent = isProbing
        ? running?.cancelling
          ? tr("正在取消…", "Cancelling…")
          : running?.total > 1
            ? tr(`对比中 (${Math.min(running.progress + 1, running.total)}/${running.total})…`, `Comparing (${Math.min(running.progress + 1, running.total)}/${running.total})…`)
            : tr("校验中…", "Probing…")
        : compareQueue.length >= 2
          ? tr(`开始同题对比 (${compareQueue.length})`, `Run Compare (${compareQueue.length})`)
          : compareQueue.length === 1
            ? tr("校验列表 (1)", "Run Queue (1)")
            : tr("开始校验", "Run Probe");
      btn.title = !detReady
        ? tr("Magpie 本地网关未连接", "Local gateway offline")
        : !hasModels
          ? tr("暂无可校验的模型", "No models available")
          : running
            ? tr("当前已有检测任务在运行", "Another check is currently running")
            : "";
    }

    const history = Array.isArray(state.runtime?.probeHistory) ? state.runtime.probeHistory : [];
    const latestProbe = state.runtime?.lastProbe || history[0] || null;
    const allProbes = latestProbe && !history.some((p) => p.id === latestProbe.id) ? [latestProbe, ...history] : history;
    const probe = (selectedProbeId && allProbes.find((p) => p.id === selectedProbeId)) || latestProbe;
    const box = $("#probe-result");
    if (!box) return;

    if (clearBtn) clearBtn.classList.toggle("hidden", allProbes.length === 0 || isProbing);

    const liveTitle =
      isProbing && running.total > 1
        ? tr(
            `正在同题对比 (${Math.min(running.progress + 1, running.total)}/${running.total})：`,
            `Shared compare (${Math.min(running.progress + 1, running.total)}/${running.total}): `,
          )
        : tr("正在校验 ", "Probing ");
    const liveHtml = isProbing
      ? `<div class="probe-live">
          <div>
            <strong>⏳ ${esc(liveTitle)}<span class="mono">${esc(running.current?.model || "")}</span></strong>
            ${running.current?.account ? `<span class="muted small"> · ${esc(maskAccount(running.current.account))}</span>` : ""}
            <div id="probe-live-step" class="muted small" style="margin-top:3px;">${esc(formatProbeStepHint(running))}</div>
            <div id="probe-live-steps">${renderLiveProbeStepsHtml(running)}</div>
          </div>
          <button class="btn danger small" type="button" data-cancel-probe="1" ${running?.cancelling ? "disabled" : ""}>${esc(running?.cancelling ? tr("正在取消…", "Cancelling…") : tr("取消校验", "Cancel"))}</button>
        </div>`
      : "";

    if (isProbing && !probe) {
      box.innerHTML = liveHtml;
      return;
    }

    if (!probe) {
      box.innerHTML = `<div class="empty">${esc(tr("选择模型后点击「开始校验」，或点「+ 加入对比」进行同题横向对比。", "Choose a model and click Run Probe, or click + Compare for shared-challenge comparison."))}</div>`;
      return;
    }

    let resultInner = "";
    if (probe.kind === "compare") {
      resultInner = renderCompareResultInner(probe, { running, detReady });
    } else {
      const v = getVerdictMeta(probe.verdict);
      const durSec = Number.isFinite(probe.durationMs) ? `${(probe.durationMs / 1000).toFixed(1)}s` : "-";
      const topHtml = renderTopCandidatesBars(probe.topCandidates, probe.verdict);
      const hdrTag =
        probe.headerPreset && probe.headerPreset !== "none"
          ? ` · ${formatHeaderPresetName(probe.headerPreset)}`
          : "";

      const samplesHtml = (probe.samples || []).length
        ? `<div class="probe-samples">
            ${probe.samples
              .map((s, idx) => {
                const st = getSampleStateMeta(s.state);
                const ttft = Number.isFinite(s.firstByteMs) ? `TTFT ${(s.firstByteMs / 1000).toFixed(1)}s` : "";
                const clickable = Boolean(probe.id && probe.verdict !== "cancelled");
                const openAttr = clickable
                  ? `data-open-job="${esc(probe.id)}" data-sample-idx="${idx}" title="${esc(tr("点击查看本题提问与模型回复", "Click to view prompt & response"))}"`
                  : "";
                const tag = clickable ? "button" : "div";
                const typeAttr = clickable ? ' type="button"' : "";
                return `
                  <${tag}${typeAttr} class="probe-sample${clickable ? " is-clickable" : ""}" ${openAttr}>
                    <div class="probe-sample-head">
                      <span>${esc(tr(`样本 #${s.index}`, `Sample #${s.index}`))}</span>
                      <span class="probe-sample-head-right">
                        <span class="badge ${st.cls}">${esc(st.text)}</span>
                        ${clickable ? '<span class="sample-chevron" aria-hidden="true">›</span>' : ""}
                      </span>
                    </div>
                    <div class="muted">${s.count ?? 0}/${s.expected ?? 0}${ttft ? ` · ${esc(ttft)}` : ""}</div>
                    ${s.error ? `<div class="text-bad">${esc(s.error)}</div>` : s.responseModel ? `<div class="mono muted">${esc(s.responseModel)}</div>` : ""}
                  </${tag}>
                `;
              })
              .join("")}
          </div>`
        : "";

      const canViewDetail = Boolean(probe.id && probe.verdict !== "cancelled");
      const detailBtnHtml = canViewDetail
        ? `<button class="btn ghost small" type="button" data-open-job="${esc(probe.id)}" data-sample-idx="0">${esc(tr("查看详情", "Details"))}</button>`
        : "";
      const exportBtnHtml = canViewDetail
        ? `<button class="btn ghost small" type="button" data-export-probe="${esc(probe.id)}">${esc(tr("导出 JSON", "Export JSON"))}</button>`
        : "";
      const copyBtnHtml = canViewDetail
        ? `<button class="btn ghost small" type="button" data-copy-probe-summary="${esc(probe.id)}">${esc(tr("复制摘要", "Copy"))}</button>`
        : "";
      const canRerun = !running && detReady && Boolean(probe.model);
      const rerunBtnHtml = canRerun
        ? `<button class="btn ghost small" type="button" data-probe-rerun='${esc(JSON.stringify({ model: probe.model, account: probe.account || "", api: probe.api || "auto", headerPreset: probe.headerPreset || "inherit" }))}'>${esc(tr("再测一次", "Re-run"))}</button>`
        : "";

      resultInner = `
        <div class="probe-result-head">
          <div class="row-gap">
            <span class="badge ${v.cls}">${esc(v.text)}</span>
            <span class="mono">${esc(probe.model)}</span>
            ${probe.account ? `<span class="muted small">${esc(tr("账号：", "Account: "))}${esc(maskAccount(probe.account))}</span>` : `<span class="muted small">${esc(tr("自动路由", "Auto route"))}</span>`}
          </div>
          <div class="row-gap">
            <span class="muted small">${esc(probe.api)}${esc(hdrTag)} · ${esc(tr("耗时 ", ""))}${esc(durSec)} · ${esc(fmtTime(probe.at))}</span>
            ${detailBtnHtml}
            ${exportBtnHtml}
            ${copyBtnHtml}
            ${rerunBtnHtml}
          </div>
        </div>
        <div class="small muted">${esc(maskText(tx(probe.reason || "")))}</div>
        ${topHtml}
        ${samplesHtml}
      `;
    }

    const historyHtml =
      allProbes.length > 1
        ? `<div class="probe-history">
            <div class="muted small">${esc(tr("最近校验记录（点击切换对比，保留最近 10 条）", "Recent probes (click to switch, keeps last 10)"))}</div>
            ${allProbes
              .map((h) => {
                const active = probe && h.id === probe.id;
                if (h.kind === "compare") {
                  const items = Array.isArray(h.items) ? h.items : [];
                  const okN = items.filter((x) => x.verdict === "ok").length;
                  const degN = items.filter((x) => x.verdict === "degraded").length;
                  const hv = getVerdictMeta(h.verdict);
                  return `
                    <button type="button" class="probe-hist-row${active ? " active" : ""}" data-probe-select="${esc(h.id)}">
                      <span class="row-gap">
                        <span class="badge ${hv.cls}">${esc(tr(`同题对比 (${items.length})`, `Compare (${items.length})`))}</span>
                        <span class="muted">${esc(tr(`一致 ${okN} · 降智 ${degN}`, `Match ${okN} · Degraded ${degN}`))}</span>
                      </span>
                      <span class="muted small">${esc(fmtAgo(h.at))}</span>
                    </button>
                  `;
                }
                const hv = getVerdictMeta(h.verdict);
                const pct = Number.isFinite(h.probability) ? ` · ${fmtPct(h.probability)}` : "";
                const who = h.account ? ` · ${maskAccount(h.account)}` : "";
                return `
                  <button type="button" class="probe-hist-row${active ? " active" : ""}" data-probe-select="${esc(h.id)}">
                    <span class="row-gap">
                      <span class="badge ${hv.cls}">${esc(hv.text)}</span>
                      <span class="mono">${esc(h.model)}</span>
                      <span class="muted">${esc(who)}${esc(h.prediction ? ` → ${h.prediction}${pct}` : "")}</span>
                    </span>
                    <span class="muted small">${esc(fmtAgo(h.at))}</span>
                  </button>
                `;
              })
              .join("")}
          </div>`
        : "";

    box.innerHTML = isProbing
      ? `${liveHtml}<div class="probe-stale"><div class="small muted">${esc(tr("上一次校验结果（新校验完成后自动替换）：", "Previous result (replaced on completion):"))}</div>${resultInner}</div>${historyHtml}`
      : `${resultInner}${historyHtml}`;
  }

  function renderRuntimeViews() {
    renderHealth();
    renderStatusTray();
    renderKpis();
    renderAccounts();
    renderProbe();
    renderEvents();
  }

  function renderJobDetailModal() {
    const modal = $("#job-detail-modal");
    const body = $("#job-detail-body");
    const idEl = $("#job-detail-id");
    if (!modal || !body) return;

    modal.classList.toggle("hidden", !jobDetailState.open);
    if (!jobDetailState.open) return;

    if (idEl) idEl.textContent = jobDetailState.jobId ? jobDetailState.jobId.slice(0, 14) : "";

    if (jobDetailState.loading) {
      body.innerHTML = `<div class="empty">${esc(tr("正在读取本次检测的题目与回复…", "Loading prompt & response details…"))}</div>`;
      return;
    }

    if (jobDetailState.error || !jobDetailState.job) {
      body.innerHTML = `<div class="empty">${esc(tx(jobDetailState.error || tr("暂无详情数据。", "No details available.")))}</div>`;
      return;
    }

    const job = jobDetailState.job;
    const v = getVerdictMeta(job.verdict);
    const durSec = Number.isFinite(job.durationMs) ? `${(job.durationMs / 1000).toFixed(1)}s` : "";
    const topHtml = renderTopCandidatesBars(job.topCandidates, job.verdict);

    const expectedShort = job.model && job.model.includes("/") ? job.model.split("/").slice(1).join("/") : job.model || "-";
    const compareHtml = job.prediction
      ? `<div class="detail-compare">
          <span class="muted">${esc(tr("预期模型", "Expected"))}</span>
          <strong class="mono">${esc(expectedShort)}</strong>
          <span class="detail-compare-arrow">→</span>
          <span class="muted">${esc(tr("指纹判定", "Detected"))}</span>
          <strong class="mono ${job.verdict === "degraded" ? "text-bad" : ""}">${esc(job.predictionName || job.prediction)}</strong>
          ${Number.isFinite(job.probability) ? `<span class="badge ${v.cls}">${esc(fmtPct(job.probability))}</span>` : ""}
        </div>`
      : "";

    const samples = Array.isArray(job.samples) ? job.samples : [];
    const safeIdx = samples.length ? Math.max(0, Math.min(samples.length - 1, jobDetailState.activeSampleIdx)) : 0;
    jobDetailState.activeSampleIdx = safeIdx;
    const active = samples[safeIdx] || null;

    const tabsHtml = samples.length
      ? `<div class="sample-tabs" role="tablist">
          ${samples
            .map((s, idx) => {
              const st = getSampleStateMeta(s.state);
              const isAct = idx === safeIdx;
              return `
                <button type="button" class="sample-tab${isAct ? " active" : ""}" role="tab" aria-selected="${isAct ? "true" : "false"}" data-detail-sample="${idx}">
                  <span class="sample-dot ${st.cls}"></span>
                  <span>${esc(tr(`样本 #${s.index || idx + 1}`, `Sample #${s.index || idx + 1}`))}</span>
                  <span class="muted">${s.count ?? 0}/${s.expected ?? 0}</span>
                </button>
              `;
            })
            .join("")}
        </div>`
      : `<div class="empty">${esc(tr("本次检测没有记录到样本内容。", "No samples recorded for this check."))}</div>`;

    let sampleBodyHtml = "";
    if (active) {
      const st = getSampleStateMeta(active.state);
      const metaParts = [
        `<span class="badge ${st.cls}">${esc(st.text)}</span>`,
        `<span>${esc(tr(`提取 ${active.count ?? 0} / 要求 ${active.expected ?? 0}`, `Extracted ${active.count ?? 0} / ${active.expected ?? 0}`))}</span>`,
      ];
      if (Number.isFinite(active.firstByteMs)) metaParts.push(`<span>TTFT ${(active.firstByteMs / 1000).toFixed(2)}s</span>`);
      if (active.responseModel) metaParts.push(`<span class="mono">${esc(active.responseModel)}</span>`);

      const promptText = active.prompt || "";
      const rawText = active.rawText || "";
      const parsedText = active.text || "";
      const hasBothViews = Boolean(rawText.trim() && parsedText.trim() && rawText.trim() !== parsedText.trim());
      const showingParsed = hasBothViews && jobDetailState.viewMode === "parsed";
      const displayResponse = showingParsed ? parsedText : rawText || parsedText;

      sampleBodyHtml = `
        <div class="sample-meta-strip">${metaParts.join('<span class="sep">·</span>')}</div>
        ${active.error ? `<div class="small text-bad">${esc(active.error)}</div>` : ""}
        <div class="qa-block">
          <div class="qa-head">
            <span class="qa-label">${esc(tr("提问题目（Prompt）", "Prompt"))}</span>
            ${promptText ? `<button type="button" class="btn ghost small" data-copy-field="prompt">${esc(tr("复制", "Copy"))}</button>` : ""}
          </div>
          <pre class="qa-pre${promptText ? "" : " is-empty"}">${esc(promptText || tr("未记录题目文本", "Prompt not recorded"))}</pre>
        </div>
        <div class="qa-block">
          <div class="qa-head">
            <span class="qa-label">${esc(tr("模型回复（Response）", "Model Response"))}</span>
            <div class="row-gap">
              ${
                hasBothViews
                  ? `<div class="segmented" role="group">
                      <button type="button" class="seg-btn${!showingParsed ? " active" : ""}" data-resp-mode="raw">${esc(tr("原始回复", "Raw"))}</button>
                      <button type="button" class="seg-btn${showingParsed ? " active" : ""}" data-resp-mode="parsed">${esc(tr("提取序列", "Parsed"))}</button>
                    </div>`
                  : ""
              }
              ${displayResponse ? `<button type="button" class="btn ghost small" data-copy-field="response">${esc(tr("复制", "Copy"))}</button>` : ""}
            </div>
          </div>
          <pre class="qa-pre response${displayResponse ? "" : " is-empty"}">${esc(displayResponse || tr("本次采样未收到模型文本回复", "No response text received"))}</pre>
        </div>
      `;
    }

    const hdrTag =
      job.headerPreset && job.headerPreset !== "none" ? formatHeaderPresetName(job.headerPreset) : "";
    const routeTag = job.provenanceMismatch
      ? `<div class="small text-warn">${esc(tr(`实际路由：${[job.actualProvider, job.actualModel].filter(Boolean).join("/") || "-"}（与请求目标不一致）`, `Actual route: ${[job.actualProvider, job.actualModel].filter(Boolean).join("/") || "-"} (mismatch)`))}</div>`
      : "";

    body.innerHTML = `
      <div class="detail-summary">
        <div class="probe-result-head">
          <div class="row-gap">
            <span class="badge ${v.cls}">${esc(v.text)}</span>
            <span class="mono">${esc(job.model || "")}</span>
            ${job.account ? `<span class="muted small">${esc(tr("账号：", "Account: "))}${esc(maskAccount(job.account))}</span>` : `<span class="muted small">${esc(tr("自动路由", "Auto route"))}</span>`}
          </div>
          <div class="row-gap">
            <span class="muted small">${[job.api, hdrTag, durSec ? `${tr("耗时 ", "")}${durSec}` : "", fmtTime(job.at)].filter(Boolean).map(esc).join(" · ")}</span>
            <button type="button" class="btn ghost small" data-export-job-detail="1">${esc(tr("导出 JSON", "Export JSON"))}</button>
            <button type="button" class="btn ghost small" data-copy-job-summary="1">${esc(tr("复制摘要", "Copy"))}</button>
          </div>
        </div>
        ${compareHtml}
        ${routeTag}
        ${job.reason ? `<div class="small muted">${esc(maskText(tx(job.reason)))}</div>` : ""}
        ${topHtml}
      </div>
      ${tabsHtml}
      ${sampleBodyHtml}
    `;
  }

  function closeJobDetail() {
    if (!jobDetailState.open) return;
    jobDetailState.open = false;
    jobDetailReqSeq++;
    renderJobDetailModal();
  }

  async function openJobDetail(jobId, initialSampleIdx = 0) {
    const id = String(jobId || "").trim();
    if (!id) return;
    const reqSeq = ++jobDetailReqSeq;
    jobDetailState.open = true;
    jobDetailState.jobId = id;
    jobDetailState.activeSampleIdx = Math.max(0, Number(initialSampleIdx) || 0);
    jobDetailState.viewMode = "raw";
    jobDetailState.error = "";

    const cached = jobDetailCache.get(id);
    if (cached) {
      jobDetailState.loading = false;
      jobDetailState.job = cached;
      renderJobDetailModal();
      $("#btn-close-job-detail")?.focus?.();
      return;
    }

    jobDetailState.loading = true;
    jobDetailState.job = null;
    renderJobDetailModal();
    $("#btn-close-job-detail")?.focus?.();

    try {
      const res = await api(`jobs/${encodeURIComponent(id)}`);
      if (reqSeq !== jobDetailReqSeq || !jobDetailState.open) return;
      const job = res?.job || null;
      if (job) {
        if (jobDetailCache.size >= MAX_JOB_DETAIL_CACHE) {
          const oldest = jobDetailCache.keys().next().value;
          if (oldest) jobDetailCache.delete(oldest);
        }
        jobDetailCache.set(id, job);
      }
      jobDetailState.loading = false;
      jobDetailState.job = job;
      jobDetailState.error = job ? "" : tr("暂无详情数据。", "No details available.");
      renderJobDetailModal();
    } catch (err) {
      if (reqSeq !== jobDetailReqSeq || !jobDetailState.open) return;
      jobDetailState.loading = false;
      jobDetailState.job = null;
      jobDetailState.error = err?.message || tr("加载检测详情失败", "Failed to load check details");
      renderJobDetailModal();
    }
  }

  function renderAll(forceForms = true) {
    renderMasterSwitch();
    renderMaskButton();
    renderRules();
    populateAddRuleDropdown();
    populateProbeDropdown();
    renderCompareBar();
    if (forceForms || !dirty.policy) fillPolicyForm();
    if (forceForms || !dirty.notify) fillNotifyForm();
    renderRuntimeViews();
    if (jobDetailState.open) renderJobDetailModal();
  }

  function collectNotifyDraft() {
    return {
      notifyOnDegraded: $("#cfg-notify-degraded").checked,
      notifyOnAuthInvalid: $("#cfg-notify-auth-invalid") ? $("#cfg-notify-auth-invalid").checked : true,
      notifyOnSuspect: $("#cfg-notify-suspect").checked,
      notifyOnFalsePositive: $("#cfg-notify-fp").checked,
      notifyOnError: $("#cfg-notify-error").checked,
      dingtalk: {
        enabled: $("#ntf-dt-enabled").checked,
        webhook: $("#ntf-dt-webhook").value.trim(),
        secret: $("#ntf-dt-secret").value.trim(),
        atMobiles: $("#ntf-dt-mobiles").value.trim(),
        atAll: $("#ntf-dt-atall").checked,
      },
      wecom: {
        enabled: $("#ntf-wc-enabled").checked,
        webhook: $("#ntf-wc-webhook").value.trim(),
      },
      feishu: {
        enabled: $("#ntf-fs-enabled").checked,
        webhook: $("#ntf-fs-webhook").value.trim(),
        secret: $("#ntf-fs-secret").value.trim(),
      },
      telegram: {
        enabled: $("#ntf-tg-enabled").checked,
        botToken: $("#ntf-tg-token").value.trim(),
        chatId: $("#ntf-tg-chatid").value.trim(),
        apiBase: $("#ntf-tg-apibase").value.trim(),
      },
      discord: {
        enabled: $("#ntf-dc-enabled").checked,
        webhook: $("#ntf-dc-webhook").value.trim(),
      },
      bark: {
        enabled: $("#ntf-bk-enabled").checked,
        server: $("#ntf-bk-server").value.trim() || "https://api.day.app",
        deviceKey: $("#ntf-bk-key").value.trim(),
        group: $("#ntf-bk-group").value.trim(),
      },
      webhook: {
        enabled: $("#ntf-wh-enabled").checked,
        url: $("#ntf-wh-url").value.trim(),
        secret: $("#ntf-wh-secret").value.trim(),
        headersJson: $("#ntf-wh-headers").value.trim(),
      },
    };
  }

  function activateTab(tabName) {
    const btn = $(`.tab[data-tab="${tabName}"]`);
    const panel = $(`#panel-${tabName}`);
    if (!btn || !panel) return;
    activeTabName = tabName;
    $$(".tab").forEach((b) => b.classList.remove("active"));
    $$(".panel").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    panel.classList.add("active");
    setStatusPopoverOpen(false);
  }

  function closeRuleForm({ rerender = true } = {}) {
    const wasEditing = Boolean(editingRuleId);
    editingRuleId = null;
    parkRuleForm();
    $("#add-rule-form")?.classList.add("hidden");
    const modelSel = $("#new-rule-model");
    if (modelSel) modelSel.disabled = false;
    if ($("#new-rule-allowed")) $("#new-rule-allowed").value = "";
    if ($("#rule-form-title")) $("#rule-form-title").textContent = tr("新增监控规则", "Add Monitoring Rule");
    if ($("#btn-add-rule-confirm")) $("#btn-add-rule-confirm").textContent = tr("保存规则", "Save Rule");
    if (rerender && wasEditing) renderRules();
  }

  function openRuleFormForEdit(rule) {
    if (!rule) return;
    if (editingRuleId === rule.id && isRuleFormOpen()) {
      closeRuleForm();
      return;
    }
    editingRuleId = rule.id;
    const form = $("#add-rule-form");
    const modelSel = $("#new-rule-model");
    if (!form || !modelSel) return;

    if (![...modelSel.options].some((o) => o.value === rule.model)) {
      const opt = document.createElement("option");
      opt.value = rule.model;
      opt.textContent = rule.model;
      modelSel.appendChild(opt);
    }
    modelSel.value = rule.model;
    modelSel.disabled = true;
    $("#new-rule-scope").value = rule.accountScope === "selected" ? "selected" : "all_enabled";
    $("#new-rule-allowed").value = (rule.allowedPredictions || []).join(", ");
    renderAccountCheckboxesForSelectedModel();

    if (rule.accountScope === "selected") {
      const wanted = new Set((rule.accounts || []).map((a) => String(a).toLowerCase()));
      $$("#new-rule-accounts input[type='checkbox']").forEach((cb) => {
        cb.checked = wanted.has(String(cb.value).toLowerCase());
      });
    }

    if ($("#rule-form-title")) $("#rule-form-title").textContent = tr(`编辑规则：${rule.model}`, `Edit Rule: ${rule.model}`);
    if ($("#btn-add-rule-confirm")) $("#btn-add-rule-confirm").textContent = tr("保存修改", "Save Changes");
    form.classList.remove("hidden");
    renderRules();
    form.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function bindAccountsDragSort() {
    const list = $("#accounts-list");
    if (!list) return;

    list.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const handle = e.target.closest?.(".drag-handle");
      if (!handle || !list.contains(handle)) return;
      const row = handle.closest?.(".item-row.is-sortable[data-order-key]");
      if (!row || !list.contains(row)) return;
      e.preventDefault();

      const pointerId = e.pointerId;
      const startY = e.clientY;
      const initialKeys = [...list.querySelectorAll(".item-row[data-order-key]")].map((r) => r.dataset.orderKey);
      let started = false;
      let offsetY = 0;
      let curT = 0;

      const updateTransform = (clientY) => {
        const naturalTop = row.getBoundingClientRect().top - curT;
        curT = clientY - offsetY - naturalTop;
        row.style.transform = `translateY(${curT}px)`;
      };

      const onMove = (ev) => {
        if (ev.pointerId !== pointerId) return;
        if (!started) {
          if (Math.abs(ev.clientY - startY) < 3) return;
          started = true;
          isDraggingAccounts = true;
          try {
            handle.setPointerCapture?.(pointerId);
          } catch {}
          offsetY = startY - row.getBoundingClientRect().top;
          row.classList.add("is-dragging");
          document.body.classList.add("is-reordering");
          window.getSelection?.()?.removeAllRanges?.();
        }

        let prev = row.previousElementSibling;
        while (prev?.dataset?.orderKey) {
          const r = prev.getBoundingClientRect();
          if (ev.clientY < r.top + r.height / 2) {
            list.insertBefore(row, prev);
            prev = row.previousElementSibling;
          } else {
            break;
          }
        }

        let next = row.nextElementSibling;
        while (next?.dataset?.orderKey) {
          const r = next.getBoundingClientRect();
          if (ev.clientY > r.top + r.height / 2) {
            list.insertBefore(next, row);
            next = row.nextElementSibling;
          } else {
            break;
          }
        }

        updateTransform(ev.clientY);
      };

      const finish = (ev) => {
        if (ev.pointerId !== pointerId) return;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        if (!started) return;

        try {
          handle.releasePointerCapture?.(pointerId);
        } catch {}
        row.style.transform = "";
        row.classList.remove("is-dragging");
        document.body.classList.remove("is-reordering");
        isDraggingAccounts = false;

        const nextKeys = [...list.querySelectorAll(".item-row[data-order-key]")].map((r) => r.dataset.orderKey);
        const changed = nextKeys.length === initialKeys.length && nextKeys.some((k, i) => k !== initialKeys[i]);

        if (changed) {
          const prevOrder = state.config?.accountOrder || [];
          const reqSeq = ++orderReqSeq;
          if (state.config) state.config.accountOrder = nextKeys;
          renderProbeAccountsDropdown();
          api("config", { method: "PUT", body: { accountOrder: nextKeys } })
            .then((res) => {
              if (reqSeq !== orderReqSeq) return;
              if (res?.config) state.config = res.config;
              showToast(tr("账号排序已保存", "Order saved"), "ok");
            })
            .catch((err) => {
              if (reqSeq !== orderReqSeq) return;
              if (state.config) state.config.accountOrder = prevOrder;
              renderAccounts();
              renderProbeAccountsDropdown();
              showToast(err.message, "err");
            });
        }

        if (pendingAccountsRender) {
          pendingAccountsRender = false;
          renderAccounts();
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
    });
  }

  function syncStatusIfPolling() {
    if (sseConnected) return;
    api("status", { timeoutMs: 6000 })
      .then((res) => {
        if (!res?.runtime) return;
        state.runtime = res.runtime;
        renderRuntimeViews();
      })
      .catch(() => {});
  }

  function bindEvents() {
    bindAccountsDragSort();
    $$(".tab").forEach((btn) => {
      btn.addEventListener("click", () => activateTab(btn.dataset.tab));
    });

    $("#toggle-master-guard")?.addEventListener("change", (e) => {
      setMasterGuardEnabled(Boolean(e.target.checked));
    });

    $("#btn-mask")?.addEventListener("click", () => {
      if (!state.config) return;
      const prev = isMaskEnabled();
      const next = !prev;
      const reqSeq = ++maskReqSeq;
      state.config.maskAccounts = next;
      renderAll(false);
      api("config", { method: "PUT", body: { maskAccounts: next } })
        .then((res) => {
          if (reqSeq !== maskReqSeq) return;
          if (res?.config) state.config = res.config;
          renderMaskButton();
        })
        .catch((err) => {
          if (reqSeq !== maskReqSeq) return;
          state.config.maskAccounts = prev;
          renderAll(false);
          showToast(err.message, "err");
        });
    });

    $("#btn-lang")?.addEventListener("click", () => {
      const next = window.guardI18n?.isEn() ? "zh" : "en";
      window.guardI18n?.setLang(next, { manual: true });
      $("#toast")?.classList.add("hidden");
      if (state.config) {
        renderAll(false);
        syncPolicyVisualStates();
        renderNotifyBadges();
      }
    });

    $("#btn-refresh").addEventListener("click", () => {
      withButtonLoading($("#btn-refresh"), tr("刷新中…", "Refreshing…"), async () => {
        const ok = await loadBootstrap(false);
        if (ok) {
          setDirty("policy", false);
          setDirty("notify", false);
          showToast(tr("状态已刷新", "Refreshed"), "ok");
        }
      });
    });

    $$("[data-stop-toggle]").forEach((wrap) => {
      wrap.addEventListener("click", (e) => {
        e.stopPropagation();
        if (e.target.closest("button")) {
          e.preventDefault();
          return;
        }
        if (e.target?.type === "checkbox" && e.target.checked) {
          const card = wrap.closest("details");
          const chId = card?.id?.startsWith("card-") ? card.id.slice(5) : "";
          const isConfiguredChannel = chId && state.config?.notifications?.[chId]?._configured;
          if (card && !isConfiguredChannel) card.open = true;
        }
      });
    });

    $$("[data-toggle-secret]").forEach((btn) => {
      btn.innerHTML = EYE_OPEN_SVG;
      btn.addEventListener("click", () => {
        const input = $(`#${btn.dataset.toggleSecret}`);
        if (!input) return;
        const show = input.type === "password";
        input.type = show ? "text" : "password";
        btn.innerHTML = show ? EYE_OFF_SVG : EYE_OPEN_SVG;
      });
    });

    $("#policy-form").addEventListener("input", () => refreshDirty("policy"));
    $("#policy-form").addEventListener("change", () => refreshDirty("policy"));
    $("#notify-form").addEventListener("input", () => refreshDirty("notify"));
    $("#notify-form").addEventListener("change", () => refreshDirty("notify"));

    $("#btn-run-patrol").addEventListener("click", () => {
      withButtonLoading($("#btn-run-patrol"), tr("启动中…", "Starting…"), async () => {
        try {
          await api("patrol/run", { method: "POST" });
          syncStatusIfPolling();
          showToast(tr("已开始巡检，顶部将实时显示样本进度", "Patrol started; live progress shown above"), "ok");
        } catch (err) {
          showToast(err.message, "err");
        }
      });
    });

    const requestCancelCurrent = (btn) =>
      withButtonLoading(btn, tr("正在取消…", "Cancelling…"), async () => {
        try {
          const res = await api("patrol/cancel", { method: "POST" });
          showToast(
            res?.cancelled
              ? tr("正在中止当前任务…", "Aborting active check…")
              : tr("当前没有正在运行的任务", "No active task running"),
          );
        } catch (err) {
          showToast(err.message, "err");
        }
      });

    $("#btn-status-pill")?.addEventListener("click", (e) => {
      e.stopPropagation();
      setStatusPopoverOpen(!statusPopoverOpen);
    });

    document.addEventListener("click", (e) => {
      if (statusPopoverOpen && !e.target.closest?.("#status-tray")) {
        setStatusPopoverOpen(false);
      }
      const trigger = e.target.closest?.("[data-open-job]");
      if (!trigger) return;
      const jobId = trigger.dataset.openJob || "";
      const sampleIdx = Number(trigger.dataset.sampleIdx || 0);
      if (jobId) openJobDetail(jobId, sampleIdx);
    });

    $("#btn-close-job-detail")?.addEventListener("click", closeJobDetail);
    $("#job-detail-modal")?.addEventListener("click", (e) => {
      if (e.target === $("#job-detail-modal")) {
        closeJobDetail();
        return;
      }
      const tabBtn = e.target.closest?.("[data-detail-sample]");
      if (tabBtn) {
        jobDetailState.activeSampleIdx = Number(tabBtn.dataset.detailSample || 0);
        jobDetailState.viewMode = "raw";
        renderJobDetailModal();
        return;
      }
      const modeBtn = e.target.closest?.("[data-resp-mode]");
      if (modeBtn) {
        jobDetailState.viewMode = modeBtn.dataset.respMode === "parsed" ? "parsed" : "raw";
        renderJobDetailModal();
        return;
      }
      if (e.target.closest?.("[data-export-job-detail]") && jobDetailState.job) {
        exportSingleEvidenceByJobOrId(jobDetailState.job);
        return;
      }
      if (e.target.closest?.("[data-copy-job-summary]") && jobDetailState.job) {
        copyToClipboard(buildSingleSummaryText(jobDetailState.job)).then((ok) => {
          showToast(ok ? tr("已复制检测摘要", "Summary copied") : tr("复制失败", "Copy failed"), ok ? "ok" : "err");
        });
        return;
      }
      const copyBtn = e.target.closest?.("[data-copy-field]");
      if (copyBtn && jobDetailState.job) {
        const active = jobDetailState.job.samples?.[jobDetailState.activeSampleIdx];
        if (!active) return;
        const field = copyBtn.dataset.copyField;
        const text =
          field === "prompt"
            ? active.prompt || ""
            : jobDetailState.viewMode === "parsed"
              ? active.text || active.rawText || ""
              : active.rawText || active.text || "";
        copyToClipboard(text).then((ok) => {
          showToast(
            ok
              ? field === "prompt"
                ? tr("已复制题目", "Prompt copied")
                : tr("已复制回复", "Response copied")
              : tr("复制失败", "Copy failed"),
            ok ? "ok" : "err",
          );
        });
      }
    });

    document.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === "s") {
        if (activeTabName === "policy" && dirty.policy) {
          e.preventDefault();
          $("#btn-save-policy")?.click();
          return;
        }
        if (activeTabName === "notify" && dirty.notify) {
          e.preventDefault();
          $("#btn-save-notify")?.click();
          return;
        }
      }
      if (e.key === "Escape") {
        if (jobDetailState.open) {
          closeJobDetail();
          return;
        }
        if (statusPopoverOpen) {
          setStatusPopoverOpen(false);
          return;
        }
        if (!$("#add-rule-form")?.classList.contains("hidden")) {
          closeRuleForm();
          return;
        }
      }
      if (jobDetailState.open && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        const samples = jobDetailState.job?.samples || [];
        if (samples.length > 1) {
          e.preventDefault();
          const delta = e.key === "ArrowRight" ? 1 : -1;
          jobDetailState.activeSampleIdx = (jobDetailState.activeSampleIdx + delta + samples.length) % samples.length;
          jobDetailState.viewMode = "raw";
          renderJobDetailModal();
        }
      }
    });

    $("#kpi-grid")?.addEventListener("click", (e) => {
      const kpiBtn = e.target.closest?.("[data-kpi-action]");
      if (!kpiBtn) return;
      const act = kpiBtn.dataset.kpiAction;
      if (act === "policy") {
        activateTab("policy");
      } else if (act === "events") {
        activateTab("events");
      } else if (act === "recheck") {
        if ((state.runtime?.pendingRechecks || []).length > 0) {
          accountFilter = "issues";
          renderAccounts();
          $("#accounts-list")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        } else {
          activateTab("policy");
        }
      } else if (act === "issues") {
        accountFilter = accountFilter === "issues" ? "all" : "issues";
        renderAccounts();
        $("#accounts-list")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    });

    $("#account-filter-tabs")?.addEventListener("click", (e) => {
      const btn = e.target.closest?.("[data-account-filter]");
      if (!btn) return;
      accountFilter = btn.dataset.accountFilter || "all";
      renderAccounts();
    });

    $("#account-search")?.addEventListener("input", (e) => {
      accountSearch = e.target.value || "";
      renderAccounts();
    });

    $("#probe-result")?.addEventListener("click", (e) => {
      const cancelBtn = e.target.closest?.("[data-cancel-probe]");
      if (cancelBtn) {
        requestCancelCurrent(cancelBtn);
        return;
      }
      const retryBtn = e.target.closest?.("[data-compare-retry]");
      if (retryBtn) {
        const batchId = retryBtn.dataset.compareRetry;
        if (!batchId) return;
        withButtonLoading(retryBtn, tr("启动重测…", "Retrying…"), async () => {
          try {
            await api("probe/retry-failed", { method: "POST", body: { batchId } });
            syncStatusIfPolling();
            showToast(tr("已开始用原题目重测失败项", "Retrying failed targets with original shared challenges"), "ok");
          } catch (err) {
            showToast(err.message, "err");
          }
        });
        return;
      }
      const rerunAllBtn = e.target.closest?.("[data-compare-rerun]");
      if (rerunAllBtn) {
        const batchId = rerunAllBtn.dataset.compareRerun;
        const allProbes = Array.isArray(state.runtime?.probeHistory) ? state.runtime.probeHistory : [];
        const target = (state.runtime?.lastProbe?.id === batchId ? state.runtime.lastProbe : null) || allProbes.find((p) => p.id === batchId);
        if (!target || target.kind !== "compare" || !Array.isArray(target.items)) return;
        compareQueue = target.items.slice(0, 8).map((it) => ({ model: it.model, account: it.account || "" }));
        if ($("#probe-api") && target.api) $("#probe-api").value = target.api;
        renderCompareBar();
        $("#btn-run-probe")?.click();
        return;
      }
      const exportBtn = e.target.closest?.("[data-export-probe]");
      if (exportBtn) {
        const pid = exportBtn.dataset.exportProbe;
        const allProbes = Array.isArray(state.runtime?.probeHistory) ? state.runtime.probeHistory : [];
        const target = (state.runtime?.lastProbe?.id === pid ? state.runtime.lastProbe : null) || allProbes.find((p) => p.id === pid);
        if (!target) return;
        withButtonLoading(exportBtn, tr("导出中…", "Exporting…"), async () => {
          if (target.kind === "compare") await exportCompareEvidence(target);
          else await exportSingleEvidenceByJobOrId(target);
        });
        return;
      }
      const copySumBtn = e.target.closest?.("[data-copy-probe-summary]");
      if (copySumBtn) {
        const pid = copySumBtn.dataset.copyProbeSummary;
        const allProbes = Array.isArray(state.runtime?.probeHistory) ? state.runtime.probeHistory : [];
        const target = (state.runtime?.lastProbe?.id === pid ? state.runtime.lastProbe : null) || allProbes.find((p) => p.id === pid);
        if (!target) return;
        const text = target.kind === "compare" ? buildCompareSummaryText(target) : buildSingleSummaryText(target);
        copyToClipboard(text).then((ok) => {
          showToast(ok ? tr("已复制检测摘要", "Summary copied") : tr("复制失败", "Copy failed"), ok ? "ok" : "err");
        });
        return;
      }
      const rerunBtn = e.target.closest?.("[data-probe-rerun]");
      if (rerunBtn) {
        try {
          const p = JSON.parse(rerunBtn.dataset.probeRerun || "{}");
          if (p.model && $("#probe-model")) {
            compareQueue = [];
            renderCompareBar();
            $("#probe-model").value = p.model;
            renderProbeAccountsDropdown(p.account || "");
            if ($("#probe-account")) $("#probe-account").value = p.account || "";
            if ($("#probe-api") && p.api) $("#probe-api").value = p.api;
            if ($("#probe-header-preset") && p.headerPreset) {
              $("#probe-header-preset").value = p.headerPreset;
              syncProbeHeaderUi();
            }
            $("#btn-run-probe")?.click();
          }
        } catch {}
        return;
      }
      const histBtn = e.target.closest?.("[data-probe-select]");
      if (histBtn) {
        selectedProbeId = histBtn.dataset.probeSelect || "";
        renderProbe();
      }
    });

    $("#btn-add-rule-toggle").addEventListener("click", () => {
      const form = $("#add-rule-form");
      if (!form) return;
      if (isRuleFormOpen() && !editingRuleId) {
        closeRuleForm();
        return;
      }
      const wasEditing = Boolean(editingRuleId);
      editingRuleId = null;
      parkRuleForm();
      if (wasEditing) renderRules();
      const modelSel = $("#new-rule-model");
      if (modelSel) modelSel.disabled = false;
      populateAddRuleDropdown({ force: true });
      $("#new-rule-scope").value = "all_enabled";
      $("#new-rule-allowed").value = "";
      renderAccountCheckboxesForSelectedModel();
      if ($("#rule-form-title")) $("#rule-form-title").textContent = tr("新增监控规则", "Add Monitoring Rule");
      if ($("#btn-add-rule-confirm")) $("#btn-add-rule-confirm").textContent = tr("保存规则", "Save Rule");
      form.classList.remove("hidden");
    });
    $("#btn-add-rule-cancel").addEventListener("click", () => closeRuleForm());
    $("#new-rule-model").addEventListener("change", renderAccountCheckboxesForSelectedModel);
    $("#new-rule-scope").addEventListener("change", renderAccountCheckboxesForSelectedModel);

    $("#probe-model")?.addEventListener("change", () => {
      renderProbeAccountsDropdown();
      saveProbePrefs();
    });
    $("#probe-account")?.addEventListener("change", saveProbePrefs);
    $("#probe-api")?.addEventListener("change", saveProbePrefs);
    $("#probe-header-preset")?.addEventListener("change", () => {
      syncProbeHeaderUi();
      saveProbePrefs();
    });
    $("#probe-custom-headers")?.addEventListener("input", saveProbePrefs);

    const pushCompareTarget = (model, account = "") => {
      if (!model) return false;
      if (compareQueue.length >= 8) return false;
      const key = `${model.toLowerCase()}::${account.toLowerCase()}`;
      if (compareQueue.some((t) => `${t.model.toLowerCase()}::${t.account.toLowerCase()}` === key)) return false;
      compareQueue.push({ model, account });
      return true;
    };

    $("#btn-add-compare")?.addEventListener("click", () => {
      const model = $("#probe-model")?.value;
      if (!model) return showToast(tr("请先选择模型", "Please select a model"), "warn");
      const account = $("#probe-account")?.value || "";
      if (compareQueue.length >= 8) {
        return showToast(tr("同题对比最多支持 8 个目标", "Max 8 targets per shared compare"), "warn");
      }
      if (!pushCompareTarget(model, account)) {
        return showToast(tr("该目标已在对比列表中", "Target already in compare list"), "warn");
      }
      renderCompareBar();
      renderProbe();
    });

    $("#btn-add-provider-compare")?.addEventListener("click", () => {
      const model = $("#probe-model")?.value;
      if (!model) return;
      const provider = model.includes("/") ? model.split("/")[0] : "";
      const pInfo = (state.catalog?.subscriptionProviders || []).find((p) => p.id === provider);
      const accounts = sortByAccountOrder((pInfo?.accounts || []).filter((a) => a.enabled), (a) => `${provider}::${a.user}`);
      let added = 0;
      for (const a of accounts) {
        if (pushCompareTarget(model, a.user)) added++;
      }
      renderCompareBar();
      renderProbe();
      showToast(
        added > 0
          ? tr(`已加入 ${added} 个启用账号到同题对比`, `Added ${added} active account(s) to compare`)
          : tr("启用账号已全部在对比列表中（或已满 8 项）", "All enabled accounts already added (or limit 8 reached)"),
        added > 0 ? "ok" : "warn",
      );
    });

    $("#probe-compare-bar")?.addEventListener("click", (e) => {
      if (e.target.closest?.("[data-compare-clear]")) {
        compareQueue = [];
        renderCompareBar();
        renderProbe();
        return;
      }
      const rmBtn = e.target.closest?.("[data-compare-remove]");
      if (rmBtn) {
        const idx = Number(rmBtn.dataset.compareRemove);
        if (Number.isInteger(idx) && idx >= 0 && idx < compareQueue.length) {
          compareQueue.splice(idx, 1);
          renderCompareBar();
          renderProbe();
        }
      }
    });

    $("#btn-run-probe")?.addEventListener("click", () => {
      const apiProto = $("#probe-api")?.value || "auto";
      const headerPreset = $("#probe-header-preset")?.value || "inherit";
      const customHeaders = $("#probe-custom-headers")?.value || "";
      saveProbePrefs();
      selectedProbeId = "";

      let body;
      let startToast;
      if (compareQueue.length >= 2) {
        body = { targets: compareQueue.map((t) => ({ ...t })), api: apiProto, headerPreset, customHeaders };
        startToast = tr(
          `已开始 ${compareQueue.length} 项同题对比（共用同一组 3 道题，只读不熔断）`,
          `Started shared-challenge compare for ${compareQueue.length} targets`,
        );
      } else {
        const target = compareQueue.length === 1 ? compareQueue[0] : { model: $("#probe-model")?.value, account: $("#probe-account")?.value || "" };
        if (!target.model) return showToast(tr("请先选择要校验的模型", "Please select a model first"), "err");
        body = { model: target.model, account: target.account, api: apiProto, headerPreset, customHeaders };
        startToast = tr(
          `已开始单次校验 ${target.model}（纯看结果，不熔断不推送）`,
          `Started read-only probe for ${target.model}`,
        );
      }

      withButtonLoading($("#btn-run-probe"), tr("启动中…", "Starting…"), async () => {
        try {
          await api("probe", { method: "POST", body });
          syncStatusIfPolling();
          showToast(startToast, "ok");
        } catch (err) {
          showToast(err.message, "err");
        }
      });
    });
    $("#btn-clear-probe")?.addEventListener("click", () => {
      selectedProbeId = "";
      withButtonLoading($("#btn-clear-probe"), tr("清除中…", "Clearing…"), async () => {
        try {
          await api("probe/clear", { method: "POST" });
          showToast(tr("校验结果已清除", "Probe history cleared"));
        } catch (err) {
          showToast(err.message, "err");
        }
      });
    });

    $("#btn-add-rule-confirm").addEventListener("click", () => {
      const model = $("#new-rule-model").value;
      if (!model) return showToast(tr("请先选择一个模型", "Please select a model"), "err");
      const existingTargets = state.config?.targets || [];
      if (!editingRuleId && existingTargets.some((r) => r.model === model)) {
        return showToast(tr(`模型 ${model} 已在监控规则中`, `Model ${model} is already monitored`), "warn");
      }
      const provider = model.includes("/") ? model.split("/")[0] : "";
      const accountScope = $("#new-rule-scope").value;
      const accounts =
        accountScope === "selected"
          ? $$("#new-rule-accounts input:checked").map((x) => x.value)
          : [];
      if (accountScope === "selected" && accounts.length === 0) {
        return showToast(tr("选择「仅指定账号」时，请至少勾选 1 个账号", "Select at least 1 account"), "warn");
      }
      const allowedPredictions = $("#new-rule-allowed")
        .value.split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);

      const isEdit = Boolean(editingRuleId);
      const nextTargets = isEdit
        ? existingTargets.map((r) =>
            r.id === editingRuleId
              ? { ...r, provider, model, accountScope, accounts, allowedPredictions }
              : r,
          )
        : [
            ...existingTargets,
            {
              id: `rule-${Date.now().toString(36)}`,
              enabled: true,
              provider,
              model,
              accountScope,
              accounts,
              allowedPredictions,
            },
          ];
      withButtonLoading($("#btn-add-rule-confirm"), tr("保存中…", "Saving…"), async () => {
        try {
          const res = await api("config", { method: "PUT", body: { targets: nextTargets } });
          state.config = res.config;
          closeRuleForm({ rerender: false });
          renderRules();
          renderAccounts();
          showToast(isEdit ? tr("监控规则已更新", "Rule updated") : tr("监控规则已添加", "Rule added"), "ok");
        } catch (err) {
          showToast(err.message, "err");
        }
      });
    });

    const mutateRule = async (nextTargets, toastMsg) => {
      try {
        const res = await api("config", { method: "PUT", body: { targets: nextTargets } });
        state.config = res.config;
        renderRules();
        renderAccounts();
        showToast(toastMsg, "ok");
      } catch (err) {
        showToast(err.message, "err");
        renderRules();
      }
    };

    $("#rules-list").addEventListener("change", (e) => {
      const toggleId = e.target.dataset?.ruleToggle;
      if (!toggleId) return;
      const enabled = Boolean(e.target.checked);
      const nextTargets = (state.config?.targets || []).map((r) => (r.id === toggleId ? { ...r, enabled } : r));
      mutateRule(nextTargets, enabled ? tr("监控规则已启用", "Rule enabled") : tr("监控规则已停用", "Rule disabled"));
    });

    $("#rules-list").addEventListener("click", (e) => {
      const editBtn = e.target.closest?.("[data-rule-edit]");
      if (editBtn) {
        const rule = (state.config?.targets || []).find((r) => r.id === editBtn.dataset.ruleEdit);
        if (rule) openRuleFormForEdit(rule);
        return;
      }
      const delBtn = e.target.closest?.("[data-rule-del]");
      const delId = delBtn?.dataset?.ruleDel;
      if (!delId) return;
      if (!requireInlineConfirm(delBtn, tr("确认删除？", "Confirm?"))) return;
      if (editingRuleId === delId) closeRuleForm({ rerender: false });
      const nextTargets = (state.config?.targets || []).filter((r) => r.id !== delId);
      mutateRule(nextTargets, tr("规则已删除", "Rule deleted"));
    });

    $("#accounts-list").addEventListener("click", (e) => {
      if (e.target.closest?.("[data-open-job]")) return;
      const resetFilterBtn = e.target.closest?.("[data-reset-account-filter]");
      if (resetFilterBtn) {
        accountFilter = "all";
        accountSearch = "";
        if ($("#account-search")) $("#account-search").value = "";
        renderAccounts();
        return;
      }
      const retryBtn = e.target.closest?.("[data-retry-boot]");
      if (retryBtn) {
        withButtonLoading(retryBtn, tr("重试中…", "Retrying…"), () => loadBootstrap(false));
        return;
      }
      const btn = e.target.closest?.("button");
      if (!btn) return;
      const checkData = btn.dataset?.checkOne;
      const restoreData = btn.dataset?.accRestore;
      const pauseData = btn.dataset?.accPause;
      if (!checkData && !restoreData && !pauseData) return;

      if (pauseData && !requireInlineConfirm(btn, tr("确认暂停？", "Confirm?"))) return;

      const label = checkData
        ? tr("启动中…", "Starting…")
        : restoreData
          ? tr("启用中…", "Enabling…")
          : tr("暂停中…", "Pausing…");
      withButtonLoading(btn, label, async () => {
        try {
          if (checkData) {
            const params = JSON.parse(checkData);
            await api("check-one", { method: "POST", body: params });
            syncStatusIfPolling();
            showToast(
              tr(`已开始检测 ${params.account || params.provider} (${params.model})`, `Started check: ${params.account || params.provider} (${params.model})`),
              "ok",
            );
          } else if (restoreData) {
            const params = JSON.parse(restoreData);
            await api("accounts/restore", { method: "POST", body: params });
            showToast(tr(`已恢复启用账号 ${params.account}`, `Re-enabled ${params.account}`), "ok");
            await loadBootstrap(true);
          } else if (pauseData) {
            const params = JSON.parse(pauseData);
            await api("accounts/pause", { method: "POST", body: { ...params, hours: 0 } });
            showToast(tr(`已暂停账号 ${params.account}`, `Paused ${params.account}`), "ok");
            await loadBootstrap(true);
          }
        } catch (err) {
          showToast(err.message, "err");
        }
      });
    });

    const hdrPreset = $("#cfg-header-preset")?.value || "none";
    $("#field-cfg-custom-headers")?.classList.toggle("hidden", hdrPreset !== "custom");
    const hdrHint = $("#cfg-header-preset-hint");
    if (hdrHint) {
      const preview = formatHeadersPreviewText(hdrPreset);
      hdrHint.textContent = preview || tr("还原特定客户端流量，排查中转站按 UA 区别对待", "Emulates client headers to catch UA-based model substitution");
    }

    $$(".preset-btn[data-policy-preset]").forEach((btn) => {
      btn.addEventListener("click", () => applyPolicyPreset(btn.dataset.policyPreset));
    });

    $$(".pill-btn[data-interval]").forEach((btn) => {
      btn.addEventListener("click", () => {
        $("#cfg-interval").value = btn.dataset.interval;
        syncPolicyVisualStates();
        refreshDirty("policy");
      });
    });

    $("#cfg-interval").addEventListener("input", syncPolicyVisualStates);
    $("#cfg-confidence")?.addEventListener("input", syncPolicyVisualStates);
    [
      "#cfg-schedule-enabled",
      "#cfg-work-days",
      "#cfg-work-hours",
      "#cfg-work-start",
      "#cfg-work-end",
      "#cfg-recheck-enabled",
      "#cfg-fuse-enabled",
      "#cfg-fuse-recovery",
      "#cfg-fuse-duration",
      "#cfg-fuse-auth-invalid",
      "#cfg-header-preset",
      "#cfg-speed-enabled",
      "#cfg-digest-enabled",
      "#cfg-digest-hour",
    ].forEach((sel) => $(sel)?.addEventListener("change", syncPolicyVisualStates));
    ["#cfg-recheck-delay", "#cfg-cooldown-hours", "#cfg-speed-interval", "#cfg-speed-spike"].forEach((sel) =>
      $(sel)?.addEventListener("input", syncPolicyVisualStates),
    );

    $("#cfg-work-hours").addEventListener("change", (e) => {
      $("#work-hours-row").classList.toggle("hidden", !e.target.checked);
      syncPolicyVisualStates();
    });

    $("#btn-discard-policy")?.addEventListener("click", () => {
      fillPolicyForm();
      setDirty("policy", false);
      showToast(tr("已还原未保存的策略更改", "Policy edits discarded"));
    });

    $("#btn-discard-notify")?.addEventListener("click", () => {
      fillNotifyForm();
      setDirty("notify", false);
      showToast(tr("已还原未保存的推送更改", "Alert edits discarded"));
    });

    $("#ntf-wh-headers")?.addEventListener("input", validateWebhookHeadersInput);

    $("#btn-save-policy").addEventListener("click", () => {
      const onlyWorkHours = $("#cfg-work-hours").checked;
      const workStartHour = Number($("#cfg-work-start").value);
      const workEndHour = Number($("#cfg-work-end").value);
      if (onlyWorkHours && workStartHour === workEndHour) {
        return showToast(tr("指定巡检时段的开始小时与结束小时不能相同", "Start hour and end hour cannot be the same"), "warn");
      }
      const minActiveAccounts = Math.round(Number($("#cfg-fuse-min-active").value));
      if (!Number.isFinite(minActiveAccounts) || minActiveAccounts < 1) {
        $("#cfg-fuse-min-active").value = "1";
        return showToast(tr("保底保留账号数至少为 1（Magpie 同供应商至少需保留 1 个启用账号）", "Min active accounts must be at least 1 (Magpie requires ≥1 enabled account)"), "warn");
      }

      const recMode = $("#cfg-fuse-recovery")?.value || "recheck_notify";
      const fuseDurationHours = recMode === "timed" ? Math.max(1, Number($("#cfg-fuse-duration").value) || 24) : 0;
      const cooldownEnabled = recMode === "recheck_auto" || recMode === "recheck_notify";
      const cooldownAutoRestore = recMode === "recheck_auto";

      const body = {
        schedule: {
          enabled: $("#cfg-schedule-enabled").checked,
          intervalMinutes: Number($("#cfg-interval").value),
          delayBetweenTargetsSec: Number($("#cfg-delay-targets").value),
          workDaysOnly: $("#cfg-work-days").checked,
          onlyWorkHours,
          workStartHour,
          workEndHour,
        },
        detection: {
          confidenceThreshold: Number($("#cfg-confidence").value),
          deadlineSeconds: Number($("#cfg-deadline").value),
          sampleParallel: Number($("#cfg-sample-parallel").value),
          retryOnError: Number($("#cfg-retry-on-error").value),
          api: $("#cfg-api").value,
          headerPreset: $("#cfg-header-preset")?.value || "none",
          customHeaders: $("#cfg-custom-headers")?.value || "",
        },
        recheck: {
          enabled: $("#cfg-recheck-enabled").checked,
          delayMinutes: Number($("#cfg-recheck-delay").value),
        },
        fuse: {
          enabled: $("#cfg-fuse-enabled").checked,
          durationHours: fuseDurationHours,
          minActiveAccounts: Number($("#cfg-fuse-min-active").value),
          alertCooldownMinutes: Number($("#cfg-alert-cooldown").value),
          autoDisableAuthInvalid: Boolean($("#cfg-fuse-auth-invalid")?.checked),
        },
        cooldownRecheck: {
          enabled: cooldownEnabled,
          intervalHours: Number($("#cfg-cooldown-hours").value),
          autoRestore: cooldownAutoRestore,
        },
        speedWatch: {
          enabled: $("#cfg-speed-enabled").checked,
          intervalMinutes: Number($("#cfg-speed-interval").value),
          spikePercent: Number($("#cfg-speed-spike").value),
          minRecentSamples: Number($("#cfg-speed-samples").value),
          cooldownMinutes: Number($("#cfg-speed-cooldown").value),
        },
        digest: {
          enabled: $("#cfg-digest-enabled").checked,
          hour: Number($("#cfg-digest-hour").value),
        },
        bank: {
          autoCheck: $("#cfg-bank-autocheck").checked,
        },
        connection: {
          gatewayUrl: $("#cfg-gw-url").value.trim(),
          gatewayApiKey: $("#cfg-gw-key").value.trim(),
          bankSource: $("#cfg-bank-source").value.trim(),
          magpieWebUrl: $("#cfg-magpie-url").value.trim(),
          magpieWebKey: $("#cfg-magpie-key").value.trim(),
        },
      };
      withButtonLoading($("#btn-save-policy"), tr("保存中…", "Saving…"), async () => {
        try {
          const res = await api("config", { method: "PUT", body });
          state.config = res.config;
          setDirty("policy", false);
          if (!(await loadBootstrap(true))) fillPolicyForm();
          showToast(tr("巡检与熔断策略已保存", "Policy saved"), "ok");
        } catch (err) {
          showToast(err.message, "err");
        }
      });
    });

    $("#btn-save-notify").addEventListener("click", () => {
      if (!validateWebhookHeadersInput()) {
        return showToast(tr("请先修正通用 Webhook 自定义 Headers 的 JSON 格式", "Fix invalid JSON in Webhook headers first"), "warn");
      }
      withButtonLoading($("#btn-save-notify"), tr("保存中…", "Saving…"), async () => {
        try {
          const res = await api("config", { method: "PUT", body: { notifications: collectNotifyDraft() } });
          state.config = res.config;
          setDirty("notify", false);
          fillNotifyForm();
          showToast(tr("异常推送配置已保存", "Alert settings saved"), "ok");
        } catch (err) {
          showToast(err.message, "err");
        }
      });
    });

    $$("button[data-test-channel]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const channel = btn.dataset.testChannel;
        if (channel === "webhook" && !validateWebhookHeadersInput()) {
          return showToast(tr("请先修正通用 Webhook 自定义 Headers 的 JSON 格式", "Fix invalid JSON in Webhook headers first"), "warn");
        }
        withButtonLoading(btn, tr("发送测试中…", "Testing…"), async () => {
          try {
            const draft = collectNotifyDraft();
            const chDraft = { ...(draft[channel] || {}) };
            await api("notify/test", { method: "POST", body: { channel, notifications: { [channel]: chDraft } } });
            const res = await api("config", { method: "PUT", body: { notifications: { [channel]: { ...chDraft, enabled: true } } } });
            state.config = res.config;
            const enabledEl = $(`#card-${channel} .channel-toggle input[type="checkbox"]`);
            if (enabledEl) enabledEl.checked = true;
            const savedCh = res.config?.notifications?.[channel] || {};
            const secretFieldMap = {
              dingtalk: [
                ["#ntf-dt-webhook", savedCh.webhook],
                ["#ntf-dt-secret", savedCh.secret],
              ],
              wecom: [["#ntf-wc-webhook", savedCh.webhook]],
              feishu: [
                ["#ntf-fs-webhook", savedCh.webhook],
                ["#ntf-fs-secret", savedCh.secret],
              ],
              telegram: [["#ntf-tg-token", savedCh.botToken]],
              discord: [["#ntf-dc-webhook", savedCh.webhook]],
              bark: [["#ntf-bk-key", savedCh.deviceKey]],
              webhook: [
                ["#ntf-wh-url", savedCh.url],
                ["#ntf-wh-secret", savedCh.secret],
              ],
            };
            for (const [sel, val] of secretFieldMap[channel] || []) {
              const input = $(sel);
              if (input) input.value = val || "";
            }
            renderNotifyBadges();
            sortNotifyChannels();
            const card = $(`#card-${channel}`);
            if (card && formSnapshots.notify) {
              const updatedIds = new Map(
                [...card.querySelectorAll("input, select, textarea")]
                  .filter((el) => el.id)
                  .map((el) => [el.id, `${el.id}=${el.type === "checkbox" ? (el.checked ? "1" : "0") : String(el.value ?? "")}`]),
              );
              formSnapshots.notify = formSnapshots.notify
                .split("\n")
                .map((line) => {
                  const eq = line.indexOf("=");
                  const id = eq > 0 ? line.slice(0, eq) : "";
                  return updatedIds.has(id) ? updatedIds.get(id) : line;
                })
                .join("\n");
              refreshDirty("notify");
            } else {
              captureFormSnapshot("notify");
            }
            showToast(tr(`测试推送成功，已自动启用并保存（${channel}）`, `Test sent; enabled & saved (${channel})`), "ok");
          } catch (err) {
            showToast(err.message, "err");
          }
        });
      });
    });

    $$(".seg-btn[data-event-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        eventFilter = btn.dataset.eventFilter || "all";
        eventsVisibleLimit = 40;
        $$(".seg-btn[data-event-filter]").forEach((b) => b.classList.toggle("active", b === btn));
        renderEvents();
      });
    });

    $("#events-account-filter")?.addEventListener("change", (e) => {
      eventAccountFilter = e.target.value || "";
      eventsVisibleLimit = 40;
      renderEvents();
    });

    $("#events-search")?.addEventListener("input", (e) => {
      eventSearch = e.target.value || "";
      eventsVisibleLimit = 40;
      renderEvents();
    });

    $("#btn-events-more")?.addEventListener("click", () => {
      eventsVisibleLimit += 40;
      renderEvents();
    });

    const triggerBankCheck = (btn) =>
      withButtonLoading(btn, tr("检查更新中…", "Checking…"), async () => {
        showToast(tr("正在检查云端最新模型指纹库…", "Checking cloud reference bank…"));
        try {
          const res = await api("bank/check", { method: "POST", body: { apply: true }, timeoutMs: 45000 });
          if (res.updated) {
            showToast(
              tr(
                `模型指纹库已更新（${res.modelCount || 0} 个模型，构建于 ${fmtShortDate(res.builtAt)}）`,
                `Bank updated (${res.modelCount || 0} models, built ${fmtShortDate(res.builtAt)})`,
              ),
              "ok",
            );
          } else {
            showToast(
              tr(
                `当前已是最新指纹库（${res.modelCount || 0} 个模型，构建于 ${fmtShortDate(res.builtAt)}）`,
                `Already up to date (${res.modelCount || 0} models, built ${fmtShortDate(res.builtAt)})`,
              ),
              "ok",
            );
          }
          await loadBootstrap(true);
        } catch (err) {
          showToast(tr(`检查指纹库失败：${err.message}`, `Bank check failed: ${err.message}`), "err");
        }
      });

    $("#btn-check-bank")?.addEventListener("click", () => triggerBankCheck($("#btn-check-bank")));

    $("#status-popover")?.addEventListener("click", async (e) => {
      const cancelBtn = e.target.closest?.("[data-cancel-task]");
      if (cancelBtn) {
        requestCancelCurrent(cancelBtn);
        return;
      }
      if (e.target.closest?.("[data-reconnect-sse]")) {
        sseRetryAttempt = 0;
        connectSSE();
        loadBootstrap(true).catch(() => {});
        return;
      }
      const retryBankBtn = e.target.closest?.("[data-retry-bank]");
      if (retryBankBtn) {
        triggerBankCheck(retryBankBtn);
        return;
      }
      if (e.target.closest?.("[data-open-policy-conn]")) {
        setStatusPopoverOpen(false);
        activateTab("policy");
        const adv = $("#panel-policy details.card");
        if (adv) {
          adv.open = true;
          adv.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
        return;
      }
      if (e.target.closest?.("[data-focus-rechecks]")) {
        setStatusPopoverOpen(false);
        activateTab("overview");
        accountFilter = "issues";
        renderAccounts();
        $("#accounts-list")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        return;
      }
      const dismissBtn = e.target.closest?.("[data-dismiss-proxy-risk]");
      const prov = dismissBtn?.dataset?.dismissProxyRisk;
      if (prov) {
        try {
          await api("proxy-risk/dismiss", { method: "POST", body: { provider: prov } });
          if (state.runtime?.proxyRiskAlerts) delete state.runtime.proxyRiskAlerts[prov];
          renderStatusTray();
        } catch {}
      }
    });

    $("#btn-clear-events").addEventListener("click", () => {
      const btn = $("#btn-clear-events");
      if (!requireInlineConfirm(btn, tr("确认清空？", "Confirm?"))) return;
      withButtonLoading(btn, tr("清空中…", "Clearing…"), async () => {
        try {
          await api("events/clear", { method: "POST" });
          showToast(tr("日志已清空", "Log cleared"));
        } catch (err) {
          showToast(err.message, "err");
        }
      });
    });

    $("#btn-scan-speed").addEventListener("click", () => {
      withButtonLoading($("#btn-scan-speed"), tr("扫描中…", "Scanning…"), async () => {
        try {
          const res = await api("speed-watch/scan", { method: "POST" });
          const n = (res.triggered || []).length;
          if (n > 0) {
            showToast(tr(`发现 ${n} 个速度/模型异常，已提前触发指纹精测`, `${n} speed/model anomaly found; triggered early probe`), "warn");
          } else if (res.logFound === false) {
            showToast(tr("未找到 Magpie 用量日志文件（usage.jsonl），暂无可扫描数据", "No Magpie usage.jsonl found to scan"), "warn");
          } else if (!res.metricsCount) {
            showToast(tr("扫描完成：近 24h 暂无足够的 200 成功请求样本", "Scan done: not enough 24h samples yet"), "ok");
          } else {
            showToast(
              tr(`扫描完成：已检查 ${res.metricsCount} 个账号/模型维度，近期吐字速度正常`, `Scan done: ${res.metricsCount} series checked, tok/s normal`),
              "ok",
            );
          }
          await loadBootstrap(true);
        } catch (err) {
          showToast(err.message, "err");
        }
      });
    });

    $("#btn-send-digest").addEventListener("click", () => {
      withButtonLoading($("#btn-send-digest"), tr("发送中…", "Sending…"), async () => {
        try {
          const res = await api("digest/send", { method: "POST" });
          const results = Array.isArray(res.notifyResults) ? res.notifyResults : [];
          const okList = results.filter((r) => r.ok);
          const failList = results.filter((r) => !r.ok);
          if (results.length === 0) {
            showToast(
              tr("已生成简报，但未启用任何推送渠道（请先在「推送」启用至少 1 个渠道）", "Digest built, but no alert channel is enabled"),
              "warn",
            );
          } else if (failList.length === 0) {
            showToast(tr(`每日简报已成功发送至 ${okList.length} 个渠道`, `Digest sent to ${okList.length} channel(s)`), "ok");
          } else if (okList.length > 0) {
            showToast(
              tr(
                `简报部分成功（${okList.length}/${results.length}），失败：${failList.map((f) => `${f.channel}(${f.error})`).join("；")}`,
                `Digest partial (${okList.length}/${results.length}); failed: ${failList.map((f) => `${f.channel}(${f.error})`).join("; ")}`,
              ),
              "warn",
            );
          } else {
            showToast(
              tr(
                `简报发送失败：${failList.map((f) => `${f.channel}(${f.error})`).join("；")}`,
                `Digest failed: ${failList.map((f) => `${f.channel}(${f.error})`).join("; ")}`,
              ),
              "err",
            );
          }
        } catch (err) {
          showToast(err.message, "err");
        }
      });
    });
  }

  window.guardI18n?.applyDom();
  renderMasterSwitch();
  renderMaskButton();
  window.guardBridge?.onLang?.((lang) => {
    if (window.guardI18n?.setLang(lang, { manual: false }) && state.config) {
      renderAll(false);
      syncPolicyVisualStates();
      renderNotifyBadges();
    }
  });
  window.guardBridge?.onMask?.((masked) => {
    if (state.config && Boolean(state.config.maskAccounts) !== Boolean(masked)) {
      state.config.maskAccounts = Boolean(masked);
      renderAll(false);
    }
  });
  window.guardBridge?.onAction?.((action) => {
    const pid = action?.provider?.id;
    if (!pid) return;
    pendingActionProvider = String(pid);
    if (state.catalog?.models?.length) populateProbeDropdown();
  });

  bindEvents();
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    if (!sseConnected) {
      sseRetryAttempt = 0;
      connectSSE();
    }
    if (Date.now() - lastBootstrapAt > 30000) {
      loadBootstrap(true).catch(() => {});
    }
  });
  function startKpiTicker() {
    if (kpiTickTimer) return;
    kpiTickTimer = setInterval(() => {
      if (!document.hidden && state.config && state.runtime) {
        renderKpis();
        renderStatusTray();
      }
    }, 15000);
  }

  function stopKpiTicker() {
    if (kpiTickTimer) {
      clearInterval(kpiTickTimer);
      kpiTickTimer = null;
    }
  }

  window.addEventListener("pagehide", () => {
    if (sse) {
      try {
        sse.close();
      } catch {}
      sse = null;
    }
    stopFallbackPoll();
    stopKpiTicker();
    if (runningElapsedTimer) {
      clearInterval(runningElapsedTimer);
      runningElapsedTimer = null;
    }
  });
  window.addEventListener("pageshow", (e) => {
    startKpiTicker();
    if (e.persisted && !sseConnected) {
      sseRetryAttempt = 0;
      connectSSE();
      loadBootstrap(true).catch(() => {});
    }
  });
  startKpiTicker();
  loadBootstrap(false);
  connectSSE();
})();
