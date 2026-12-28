(() => {
  const boot = window.__GUARD_BOOT__ || {};
  const TOKEN = boot.token || "";
  const tr = (zh, en) => (window.guardI18n?.isEn() ? en : zh);
  const tx = (s) => (window.guardI18n ? window.guardI18n.tx(s) : String(s ?? ""));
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
  let sseHadOpen = false;
  let sseRetryAttempt = 0;
  let sseRetryTimer = null;
  let fallbackPollTimer = null;
  let runningElapsedTimer = null;
  let lastBootstrapAt = 0;
  let lastSeenCompletionId = null;
  let bootstrapLoadedOnce = false;
  const dirty = { policy: false, notify: false };
  let eventFilter = "all";
  let eventAccountFilter = "";
  let selectedProbeId = "";
  let probePrefsLoaded = false;
  let isDraggingAccounts = false;
  let pendingAccountsRender = false;
  let maskReqSeq = 0;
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

  async function copyToClipboard(text) {
    const str = String(text ?? "");
    if (!str) return false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(str);
        return true;
      }
    } catch {
      // fall through to textarea fallback for HTTP / iframe origins
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = str;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }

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
        }),
      );
    } catch {
      // ignore storage restrictions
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
    const tabBtn = $(`.tab[data-tab="${which}"]`);
    if (hint) hint.classList.toggle("hidden", !dirty[which]);
    if (saved) saved.classList.toggle("hidden", dirty[which]);
    if (footer) footer.classList.toggle("is-dirty", dirty[which]);
    if (tabBtn) tabBtn.classList.toggle("has-dirty", dirty[which]);
  }

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => [...document.querySelectorAll(sel)];

  function esc(str) {
    return String(str ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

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

  const PLAN_NAMES = {
    self_serve_business_prolite: "Business",
    self_serve_business_usage_based: "Business",
    free_workspace: "Free",
    ent26: "Enterprise",
    prolite: "Pro 100",
    promax: "Pro 500",
    edu_plus: "Edu Plus",
    edu_pro: "Edu Pro",
  };

  function formatPlan(plan, providerId = "", agent = "") {
    const raw = String(plan || "").trim();
    if (!raw) return "";
    const low = raw.toLowerCase();
    const isChatGPT =
      providerId === "codex" ||
      providerId === "chatgpt-api" ||
      agent === "codex" ||
      agent === "chatgpt-api";
    if (isChatGPT && low === "pro") return "Pro 200";
    if (PLAN_NAMES[low]) return PLAN_NAMES[low];
    if (/^enterprise_cbp_/.test(low)) return "Enterprise";
    if (raw === low) {
      return low
        .split("_")
        .filter(Boolean)
        .map((w) => (/^\d+x$/i.test(w) ? w.toLowerCase() : w[0].toUpperCase() + w.slice(1)))
        .join(" ");
    }
    return raw;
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
    toastTimer = setTimeout(() => el.classList.add("hidden"), 3800);
  }

  function fmtTime(iso) {
    if (!iso) return "-";
    try {
      return new Date(iso).toLocaleString(tr("zh-CN", "en-US"), { hour12: false });
    } catch {
      return String(iso);
    }
  }

  function fmtAgo(iso) {
    if (!iso) return "-";
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return "-";
    const elapsedSec = Math.round((Date.now() - t) / 1000);
    if (elapsedSec < 60) return tr("刚刚", "just now");
    const min = Math.round(elapsedSec / 60);
    if (min < 60) return tr(`${min} 分钟前`, `${min}m ago`);
    const hr = (min / 60).toFixed(1);
    return tr(`${hr} 小时前`, `${hr}h ago`);
  }

  function fmtCountdown(iso) {
    if (!iso) return "-";
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return "-";
    const remainSec = Math.round((t - Date.now()) / 1000);
    if (remainSec <= 5) return tr("即将执行", "soon");
    if (remainSec < 60) return tr(`${remainSec} 秒后`, `in ${remainSec}s`);
    const min = Math.round(remainSec / 60);
    if (min < 60) return tr(`${min} 分钟后`, `in ${min}m`);
    const hr = (min / 60).toFixed(1);
    return tr(`${hr} 小时后`, `in ${hr}h`);
  }

  function fmtPct(prob) {
    if (prob === null || prob === undefined || !Number.isFinite(Number(prob))) return "-";
    return `${(Number(prob) * 100).toFixed(1)}%`;
  }

  function fmtElapsed(startedAt) {
    const t = Date.parse(startedAt || "");
    if (!Number.isFinite(t)) return "";
    const sec = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}m ${s}s`;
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
        renderRunningBanner();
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

  function updateProbeLiveInPlace() {
    const running = state.runtime?.running;
    if (running?.type !== "probe_only") return;
    const stepEl = $("#probe-live-step");
    if (!stepEl) {
      renderProbe();
      return;
    }
    stepEl.textContent = formatProbeStepHint(running);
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
        renderRunningBanner();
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

  function updateConnBanner(disconnected) {
    const el = $("#conn-banner");
    if (!el) return;
    if (!disconnected) {
      el.classList.add("hidden");
      return;
    }
    el.innerHTML =
      `<span>${esc(tr("⚠️ 与指纹哨兵服务的实时连接已中断，正在后台自动重连（期间自动切换为定时刷新）…", "⚠️ Live connection interrupted; reconnecting in background (polling fallback active)…"))}</span>` +
      `<button class="btn small" type="button" data-reconnect-sse="1">${esc(tr("立即重连", "Reconnect"))}</button>`;
    el.classList.remove("hidden");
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
    const delays = [1000, 2000, 4000, 8000, 15000];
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
        updateConnBanner(false);
        stopFallbackPoll();
        if (reconnected) {
          loadBootstrap(true).catch(() => {});
        }
      };
      es.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.runtime) {
            const prevRunning = Boolean(state.runtime?.running);
            state.runtime = msg.runtime;
            maybeToastCompletion(msg.runtime, !bootstrapLoadedOnce);
            const nowRunning = Boolean(state.runtime?.running);
            if (msg.reason === "sample_progress" && prevRunning && nowRunning) {
              renderRunningBanner();
              if (state.runtime.running?.type === "probe_only") updateProbeLiveInPlace();
            } else if (msg.reason === "patrol_progress" && prevRunning && nowRunning) {
              renderRunningBanner();
              renderKpis();
              renderAccounts();
              renderEvents();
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
        if (sseHadOpen || sseRetryAttempt >= 1) updateConnBanner(true);
        startFallbackPoll();
        scheduleSSEReconnect();
      };
    } catch {
      startFallbackPoll();
    }
  }

  async function loadBootstrap(silent = false) {
    try {
      const data = await api("bootstrap", { timeoutMs: 18000 });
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
      if (!bootstrapLoadedOnce) {
        const errHtml = `<div class="empty">${esc(tr("加载失败：", "Load failed: "))}${esc(tx(err.message))} <button class="btn small" type="button" data-retry-boot="1" style="margin-left:8px;">${esc(tr("重试加载", "Retry"))}</button></div>`;
        if ($("#accounts-list")) $("#accounts-list").innerHTML = errHtml;
        if ($("#rules-list")) $("#rules-list").innerHTML = `<div class="empty">${esc(tr("等待连接恢复…", "Waiting for connection…"))}</div>`;
      }
      if (!silent) showToast(err.message, "err");
      return false;
    }
  }

  function fmtShortDate(iso) {
    if (!iso) return "";
    const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? `${m[2]}-${m[3]}` : String(iso).slice(0, 10);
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
        bankLine.textContent = tr(
          `lmfpd-sdk v${bank.sdkVersion || "0.4.0"} · ${bank.modelCount || 0} 模型 · 构建于 ${fmtShortDate(bank.builtAt) || "-"}`,
          `lmfpd-sdk v${bank.sdkVersion || "0.4.0"} · ${bank.modelCount || 0} models · Built ${fmtShortDate(bank.builtAt) || "-"}`,
        );
      } else if (bank?.error) {
        bankLine.textContent = tr(`指纹库同步失败：${bank.error}`, `Bank sync failed: ${bank.error}`);
      } else {
        bankLine.textContent = tr(`lmfpd-sdk v${bank?.sdkVersion || "0.4.0"} · 尚未下载`, `lmfpd-sdk v${bank?.sdkVersion || "0.4.0"} · Not downloaded`);
      }
    }

    const missBanner = $("#missing-fp-banner");
    if (det && !det.ok) {
      missBanner.innerHTML = tr(
        `⚠️ <strong>无法连接 Magpie 本地网关</strong>（${esc(det.error || det.url)}）。请确认 Magpie 网关正在运行，或在「策略 → 高级连接与采样设置」核对网关地址后点击右上角「刷新」。`,
        `⚠️ <strong>Cannot reach local Magpie gateway</strong> (${esc(det.error || det.url)}). Check that Magpie is running or verify the Gateway URL under Policy → Advanced, then click Refresh.`,
      );
      missBanner.classList.remove("hidden");
    } else if (bank?.error && !bank?.ready) {
      missBanner.innerHTML =
        `<span>⚠️ <strong>${esc(tr("云端指纹库下载失败", "Cloud reference bank download failed"))}</strong>: ${esc(bank.error)}</span>` +
        `<button class="btn small" type="button" data-retry-bank="1">${esc(tr("重试下载指纹库", "Retry Download"))}</button>`;
      missBanner.classList.remove("hidden");
    } else {
      missBanner.classList.add("hidden");
    }
  }

  function renderRunningBanner() {
    const run = state.runtime?.running;
    const fpReady = state.health?.detector?.ok !== false;
    const banner = $("#running-banner");
    const btnRun = $("#btn-run-patrol");
    const btnCancel = $("#btn-cancel-patrol");

    if (!run) {
      banner.classList.add("hidden");
      btnRun.disabled = !fpReady;
      btnRun.title = fpReady ? "" : tr("Magpie 本地网关未连接", "Local Magpie gateway offline");
      btnCancel.classList.add("hidden");
      btnCancel.disabled = false;
      btnCancel.textContent = tr("取消任务", "Cancel");
      syncElapsedTicker();
      return;
    }

    btnRun.disabled = true;
    btnCancel.classList.remove("hidden");
    btnCancel.disabled = Boolean(run.cancelling);
    btnCancel.textContent = run.cancelling ? tr("正在取消…", "Cancelling…") : tr("取消任务", "Cancel");
    const labelMap = {
      scheduled_patrol: tr("定时巡检中", "Scheduled patrol"),
      manual_patrol: tr("手动巡检中", "Manual patrol"),
      single_check: tr("单目标检测中", "Checking target"),
      probe_only: tr("单次校验中（纯看结果）", "Quick probe (read-only)"),
      speed_triggered_check: tr("速度异常触发精测中", "Speed-triggered check"),
      cooldown_recheck: tr("熔断冷却复测中", "Cooldown recheck"),
      recheck: tr("二次确认复测中", "Confirmation recheck"),
    };
    const sp = run.sampleProgress;
    const sampleText = sp
      ? tr(
          ` · 样本 ${sp.sampleIndex}/${sp.totalSamples}${sp.state === "retrying" ? "（重试中）" : sp.completedSamples > 0 ? `（已完成 ${sp.completedSamples}/${sp.totalSamples}）` : ""}`,
          ` · sample ${sp.sampleIndex}/${sp.totalSamples}${sp.state === "retrying" ? " (retrying)" : sp.completedSamples > 0 ? ` (${sp.completedSamples}/${sp.totalSamples} done)` : ""}`,
        )
      : "";
    const elapsed = fmtElapsed(run.startedAt);
    const elapsedText = elapsed ? tr(` · 已耗时 ${elapsed}`, ` · ${elapsed}`) : "";
    const cur = run.cancelling
      ? tr("正在中止当前采样，请稍候…", "Aborting active sample…")
      : run.current
        ? `${esc(tr("正在检测 ", "Checking "))}<strong>${esc(run.current.account ? maskAccount(run.current.account) : run.current.provider)}</strong> · <span class="mono">${esc(run.current.model)}</span>${esc(sampleText)}${esc(elapsedText)}`
        : `${esc(tr("准备中…", "Preparing…"))}${esc(elapsedText)}`;
    banner.innerHTML = `⏳ <strong>${esc(labelMap[run.type] || tr("检测中", "Running"))}</strong> (${run.progress}/${run.total}) — ${cur}`;
    banner.classList.remove("hidden");
    syncElapsedTicker();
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
      if (sum.uncertain) parts.push(tr(`存疑 ${sum.uncertain}`, `Uncertain ${sum.uncertain}`));
      if (sum.error) parts.push(tr(`出错 ${sum.error}`, `Err ${sum.error}`));
      return parts.join(" · ") || tr(`本次巡检 ${total} 项`, `${total} checked`);
    })();

    $("#kpi-grid").innerHTML = `
      <div class="kpi">
        <div class="kpi-label">${esc(tr("定时巡检", "Patrol Schedule"))}</div>
        <div class="kpi-value">${esc(cfg.schedule.enabled ? tr(`每 ${cfg.schedule.intervalMinutes} 分钟`, `Every ${cfg.schedule.intervalMinutes}m`) : tr("已暂停", "Paused"))}</div>
        <div class="kpi-sub">${esc(cfg.schedule.enabled && rt.nextPatrolAt ? tr(`下次：${fmtCountdown(rt.nextPatrolAt)}`, `Next: ${fmtCountdown(rt.nextPatrolAt)}`) : tr("可在策略页开启", "Enable in Policy"))}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">${esc(tr("二次确认队列", "Pending Rechecks"))}</div>
        <div class="kpi-value">${esc(tr(`${pendingCount} 个`, `${pendingCount}`))}</div>
        <div class="kpi-sub">${esc(cfg.recheck.enabled ? tr(`间隔 ${cfg.recheck.delayMinutes} 分钟 · 阈值 ≥${cfg.detection.confidenceThreshold}%`, `Delay ${cfg.recheck.delayMinutes}m · Threshold ≥${cfg.detection.confidenceThreshold}%`) : tr("未开启二次确认", "Recheck disabled"))}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">${esc(tr("自动熔断", "Auto Circuit Breaker"))}</div>
        <div class="kpi-value">${esc(cfg.fuse.enabled ? tr(`已开启（${fusedActive} 熔断中）`, `Active (${fusedActive} fused)`) : tr("仅告警", "Alert only"))}</div>
        <div class="kpi-sub">${esc(tr(`保底留 ${cfg.fuse.minActiveAccounts} 号 · ${cfg.fuse.durationHours > 0 ? `停 ${cfg.fuse.durationHours}h` : "停至手动恢复"}`, `Keep ≥${cfg.fuse.minActiveAccounts} active · ${cfg.fuse.durationHours > 0 ? `Pause ${cfg.fuse.durationHours}h` : "Manual restore"}`))}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">${esc(tr("最近一次巡检", "Last Patrol"))}</div>
        <div class="kpi-value">${esc(rt.lastPatrolAt ? fmtAgo(rt.lastPatrolAt) : tr("暂无", "Never"))}</div>
        <div class="kpi-sub">${esc(sumText)}</div>
      </div>
    `;
  }

  function renderRecheckQueue() {
    const list = state.runtime?.pendingRechecks || [];
    const box = $("#recheck-box");
    if (list.length === 0) {
      box.classList.add("hidden");
      return;
    }
    box.classList.remove("hidden");
    $("#recheck-list").innerHTML = list
      .map(
        (item) => `
        <div class="item-row">
          <div class="item-main">
            <div class="item-title">
              <span class="badge ${item.queued ? "info" : "warn"}">${esc(item.queued ? tr("排队复测中", "Queued") : tr("等待二次确认", "Pending Recheck"))}</span>
              <span>${esc(item.account ? maskAccount(item.account) : item.provider)}</span>
              <span class="mono muted">${esc(item.model)}</span>
            </div>
            <div class="item-meta">
              <span>${esc(tr("首次预测：", "First check: "))}<strong>${esc(item.firstPrediction || "-")}</strong> (${esc(fmtPct(item.firstProbability))})</span>
              <span>${esc(item.queued ? tr("已到期，等待当前任务完成后立即执行", "Due — waiting for active task") : `${tr("计划复测：", "Due: ")}${fmtTime(item.dueAt)} (${fmtCountdown(item.dueAt)})`)}</span>
            </div>
          </div>
        </div>
      `,
      )
      .join("");
  }

  function renderRules() {
    const rules = state.config?.targets || [];
    const el = $("#rules-list");
    if (rules.length === 0) {
      el.innerHTML = `<div class="empty">${esc(tr("还没有监控规则，点击右上角「+ 添加模型」选择一个模型即可开始巡检。", "No monitoring rules yet. Click + Add Rule above to get started."))}</div>`;
      return;
    }
    el.innerHTML = rules
      .map((r) => {
        const scopeText =
          r.accountScope === "selected" && r.accounts.length
            ? tr(`指定账号 (${r.accounts.length}个): ${r.accounts.map(maskAccount).join(", ")}`, `Selected (${r.accounts.length}): ${r.accounts.map(maskAccount).join(", ")}`)
            : tr("全部启用中账号", "All enabled accounts");
        const allowText = r.allowedPredictions?.length
          ? tr(` · 白名单: ${r.allowedPredictions.join(", ")}`, ` · Aliases: ${r.allowedPredictions.join(", ")}`)
          : "";
        return `
          <div class="item-row${r.enabled ? "" : " is-paused"}">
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
              <button class="btn ghost danger small" type="button" data-rule-del="${esc(r.id)}">${esc(tr("删除", "Delete"))}</button>
            </div>
          </div>
        `;
      })
      .join("");
  }

  function renderProxyRiskBanner() {
    const risks = Object.values(state.runtime?.proxyRiskAlerts || {});
    const el = $("#proxy-risk-banner");
    if (!risks.length) {
      el.classList.add("hidden");
      return;
    }
    const r = risks[0];
    const accList = (r.accounts || []).map(maskAccount).join(", ");
    el.innerHTML =
      `<span><strong>${esc(tr("代理 / IP 并发风控预警", "Shared Proxy / IP Risk"))}</strong>: ${esc(maskText(tx(r.hint)))}${accList ? esc(tr(`（涉及：${accList}）`, ` (affected: ${accList})`)) : ""}</span>` +
      `<button class="btn small" type="button" data-dismiss-proxy-risk="${esc(r.provider)}">${esc(tr("我知道了", "Dismiss"))}</button>`;
    el.classList.remove("hidden");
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

  function isAccountQuotaExhausted(acc) {
    const nowMs = Date.now();
    for (const w of acc?.quotas || []) {
      if (w?.remaining === null || w?.remaining === undefined || !Number.isFinite(Number(w.remaining))) continue;
      if (Number(w.remaining) > 0) continue;
      const resetMs = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
      if (!Number.isFinite(resetMs) || resetMs > nowMs) return true;
    }
    return false;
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

  function renderAccounts() {
    if (isDraggingAccounts) {
      pendingAccountsRender = true;
      return;
    }
    const providers = state.catalog?.subscriptionProviders || [];
    const statesMap = state.runtime?.accountStates || {};
    const fusedMap = state.runtime?.fusedAccounts || {};
    const speedMap = state.runtime?.speedMetrics || {};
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
        const isFusedByGuard = Boolean(fuseInfo && !fuseInfo.restoredAt && !acc.enabled);
        const isRecoveredReady = Boolean(fuseInfo?.recoveredReady && !fuseInfo.restoredAt && !acc.enabled);
        const isQuotaZero = acc.enabled && isAccountQuotaExhausted(acc);

        let primaryBadge = "";
        if (isRecoveredReady) {
          primaryBadge = `<span class="badge ok">${esc(tr("冷却已恢复", "Recovered"))} · ${esc(latest?.lastPrediction || tr("一致", "ok"))} (${esc(fmtPct(latest?.lastProbability))})</span>`;
        } else if (isFusedByGuard) {
          const detailTag =
            latest?.status === "error"
              ? tr("采样出错", "error")
              : latest?.lastPrediction
                ? `${tr("降智 ", "degraded ")}${latest.lastPrediction} (${fmtPct(latest.lastProbability)})`
                : tr("确认降智", "degraded");
          primaryBadge = `<span class="badge bad">${esc(tr("已熔断", "Fused"))} · ${esc(detailTag)}</span>`;
        } else if (!acc.enabled) {
          const pausedNote = latest?.lastPrediction ? ` · ${latest.lastPrediction} (${fmtPct(latest.lastProbability)})` : "";
          primaryBadge = `<span class="badge muted">${esc(tr("已暂停", "Paused"))}${esc(pausedNote)}</span>`;
        } else if (isQuotaZero) {
          primaryBadge = `<span class="badge warn">${esc(tr("额度耗尽 · 待重置", "Quota 0% · Waiting reset"))}</span>`;
        } else if (!latest || !latest.status) {
          primaryBadge = `<span class="badge ok">${esc(tr("启用中 · 待巡检", "Active · Pending"))}</span>`;
        } else if (latest.status === "healthy" || latest.status === "recovered_ready") {
          primaryBadge = `<span class="badge ok">${esc(tr("启用中", "Active"))} · ${esc(latest.lastPrediction || tr("真模型", "ok"))} (${esc(fmtPct(latest.lastProbability))})</span>`;
        } else if (latest.status === "suspect") {
          primaryBadge = `<span class="badge warn">${esc(tr("疑似降智", "Suspect"))} · ${esc(latest.lastPrediction || "-")} (${esc(fmtPct(latest.lastProbability))})</span>`;
        } else if (latest.status === "degraded") {
          primaryBadge = `<span class="badge bad">${esc(tr("确认降智", "Degraded"))} · ${esc(latest.lastPrediction || "-")} (${esc(fmtPct(latest.lastProbability))})</span>`;
        } else if (latest.status === "restored") {
          primaryBadge = `<span class="badge info">${esc(tr("启用中 · 已恢复待检", "Active · Restored"))}</span>`;
        } else {
          primaryBadge = `<span class="badge warn">${esc(tr("启用中", "Active"))} · ${esc(latest.status === "error" ? tr("采样出错", "Error") : tr("置信度不足", "Uncertain"))}</span>`;
        }

        const metrics = [];
        const checkModel = latest?.model || defaultModel;
        metrics.push(`<span class="mono">${esc(checkModel || tr("未配置模型", "No model rule"))}</span>`);

        for (const w of (acc.quotas || []).slice(0, 2)) {
          if (w.remaining === null || w.remaining === undefined) continue;
          const cls = w.remaining <= 15 ? "text-bad" : w.remaining <= 30 ? "text-warn" : "";
          const resetTip = w.resetsAt ? `${tr("重置时间：", "Resets: ")}${fmtTime(w.resetsAt)}` : "";
          const wName = w.name === "7 days" ? "7d" : w.name === "5 hours" ? "5h" : w.name || tr("额度", "quota");
          metrics.push(`<span class="${cls}" title="${esc(resetTip)}">${esc(wName)} ${esc(tr(`剩 ${w.remaining}%`, `${w.remaining}% left`))}</span>`);
        }

        const modelBase = checkModel.includes("/") ? checkModel.split("/").slice(1).join("/") : checkModel;
        const sm = speedMap[`${p.id}::${String(acc.user).toLowerCase()}::${modelBase.toLowerCase()}`];
        if (sm?.recentMedianTps) {
          const spike = sm.spikePct !== null && sm.spikePct >= (state.config?.speedWatch?.spikePercent ?? 25);
          const tip = tr(
            `近 45 分钟中位吐字速度（样本 ${sm.recentCount} 条${sm.baselineMedianTps ? `，基线 ${sm.baselineMedianTps} tok/s` : ""}）`,
            `45m median tok/s (${sm.recentCount} samples${sm.baselineMedianTps ? `, baseline ${sm.baselineMedianTps} tok/s` : ""})`,
          );
          metrics.push(`<span class="${spike ? "text-warn" : ""}" title="${esc(tip)}">${sm.recentMedianTps} tok/s${spike ? ` (+${sm.spikePct}%)` : ""}</span>`);
        }

        if (latest?.lastCheckedAt) {
          const checkLabel = tr(`${fmtAgo(latest.lastCheckedAt)}巡检`, `checked ${fmtAgo(latest.lastCheckedAt)}`);
          metrics.push(
            latest.lastJobId
              ? `<button type="button" class="meta-link" data-open-job="${esc(latest.lastJobId)}" title="${esc(tr("查看最近一次检测的题目与回复", "View latest check prompt & response"))}">${esc(checkLabel)} ›</button>`
              : `<span>${esc(checkLabel)}</span>`,
          );
        }
        if (acc.offUntil) {
          metrics.push(`<span>${esc(tr(`自动恢复：${fmtTime(acc.offUntil)}`, `Auto-resume: ${fmtTime(acc.offUntil)}`))}</span>`);
        }

        const showNote = latest?.lastReason && (latest.status === "error" || latest.status === "uncertain");

        const fpReady = state.health?.detector?.ok !== false;
        const checkBtn = checkModel
          ? `<button class="btn ghost small" type="button" data-check-one='${esc(JSON.stringify({ provider: p.id, account: acc.user, model: checkModel }))}' ${state.runtime?.running || !fpReady ? "disabled" : ""} title="${esc(fpReady ? "" : tr("Magpie 本地网关未连接", "Local gateway offline"))}">${esc(tr("检测", "Check"))}</button>`
          : "";

        const toggleAccBtn = acc.enabled
          ? `<button class="btn ghost small" type="button" data-acc-pause='${esc(JSON.stringify({ provider: p.id, agent: p.agent, account: acc.user }))}'>${esc(tr("暂停", "Pause"))}</button>`
          : `<button class="btn primary small" type="button" data-acc-restore='${esc(JSON.stringify({ provider: p.id, agent: p.agent, account: acc.user }))}'>${esc(tr("恢复启用", "Enable"))}</button>`;

        const planLabel = formatPlan(acc.plan, p.id, p.agent);
        const orderKey = `${p.id}::${String(acc.user).toLowerCase()}`;
        entries.push({
          key: orderKey,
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
      if (!r.enabled) {
        badge = `<span class="badge muted">${esc(tr("规则已停用", "Disabled"))}</span>`;
      } else if (!latest) {
        badge = `<span class="badge ok">${esc(tr("监控中 · 待巡检", "Active · Pending"))}</span>`;
      } else if (latest.status === "healthy") {
        badge = `<span class="badge ok">${esc(tr("正常", "OK"))} · ${esc(latest.lastPrediction || tr("真模型", "ok"))} (${esc(fmtPct(latest.lastProbability))})</span>`;
      } else if (latest.status === "suspect") {
        badge = `<span class="badge warn">${esc(tr("疑似降智", "Suspect"))} · ${esc(latest.lastPrediction || "-")} (${esc(fmtPct(latest.lastProbability))})</span>`;
      } else if (latest.status === "degraded") {
        badge = `<span class="badge bad">${esc(tr("确认降智", "Degraded"))} · ${esc(latest.lastPrediction || "-")} (${esc(fmtPct(latest.lastProbability))})</span>`;
      } else {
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
      const showNote = latest?.lastReason && (latest.status === "error" || latest.status === "uncertain");

      entries.push({
        key: `api::${r.provider}::${String(r.model).toLowerCase()}`,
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

    const ordered = sortByAccountOrder(entries, (e) => e.key);
    const sortable = ordered.length > 1;
    const handleHtml = sortable
      ? `<span class="drag-handle" title="${esc(tr("拖拽排序", "Drag to reorder"))}" aria-hidden="true">${DRAG_HANDLE_SVG}</span>`
      : "";

    el.innerHTML = ordered.length
      ? ordered
          .map(
            (e) =>
              `<div class="item-row${e.paused ? " is-paused" : ""}${sortable ? " is-sortable" : ""}" data-order-key="${esc(e.key)}">${handleHtml}${e.mainHtml}</div>`,
          )
          .join("")
      : `<div class="empty">${esc(tr("暂无订阅账号或监控模型，可在下方「监控规则」添加任意 API 模型。", "No subscription accounts or rules yet. Add any model under Monitoring Rules below."))}</div>`;
  }

  function fillPolicyForm() {
    const cfg = state.config;
    if (!cfg) return;
    $("#cfg-schedule-enabled").checked = cfg.schedule.enabled;
    $("#cfg-interval").value = cfg.schedule.intervalMinutes;
    $("#cfg-delay-targets").value = cfg.schedule.delayBetweenTargetsSec;
    $("#cfg-work-days").checked = cfg.schedule.workDaysOnly;
    $("#cfg-work-hours").checked = cfg.schedule.onlyWorkHours;
    $("#cfg-work-start").value = cfg.schedule.workStartHour;
    $("#cfg-work-end").value = cfg.schedule.workEndHour;
    $("#work-hours-row").classList.toggle("hidden", !cfg.schedule.onlyWorkHours);

    $("#cfg-confidence").value = cfg.detection.confidenceThreshold;
    $("#cfg-recheck-enabled").checked = cfg.recheck.enabled;
    $("#cfg-recheck-delay").value = cfg.recheck.delayMinutes;
    $("#cfg-bank-autocheck").checked = cfg.bank?.autoCheck !== false;

    $("#cfg-fuse-enabled").checked = cfg.fuse.enabled;
    $("#cfg-fuse-duration").value = String(cfg.fuse.durationHours);
    $("#cfg-fuse-min-active").value = cfg.fuse.minActiveAccounts;
    $("#cfg-alert-cooldown").value = cfg.fuse.alertCooldownMinutes;

    $("#cfg-cooldown-enabled").checked = cfg.cooldownRecheck?.enabled !== false;
    $("#cfg-cooldown-hours").value = cfg.cooldownRecheck?.intervalHours ?? 12;
    $("#cfg-cooldown-autorestore").checked = Boolean(cfg.cooldownRecheck?.autoRestore);

    $("#cfg-speed-enabled").checked = cfg.speedWatch?.enabled !== false;
    $("#cfg-speed-interval").value = cfg.speedWatch?.intervalMinutes ?? 20;
    $("#cfg-speed-spike").value = cfg.speedWatch?.spikePercent ?? 25;
    $("#cfg-speed-samples").value = cfg.speedWatch?.minRecentSamples ?? 8;
    $("#cfg-speed-cooldown").value = cfg.speedWatch?.cooldownMinutes ?? 60;

    $("#cfg-digest-enabled").checked = Boolean(cfg.digest?.enabled);
    $("#cfg-digest-hour").value = cfg.digest?.hour ?? 9;

    $("#cfg-gw-url").value = cfg.connection.gatewayUrl || "";
    $("#cfg-gw-key").value = cfg.connection.gatewayApiKey || "";
    $("#cfg-bank-source").value = cfg.connection.bankSource || "";
    $("#cfg-magpie-url").value = cfg.connection.magpieWebUrl || "";
    $("#cfg-magpie-key").value = cfg.connection.magpieWebKey || "";
    $("#cfg-deadline").value = cfg.detection.deadlineSeconds;
    $("#cfg-sample-parallel").value = cfg.detection.sampleParallel;
    $("#cfg-retry-on-error").value = cfg.detection.retryOnError ?? 1;
    $("#cfg-api").value = cfg.detection.api === "anthropic" ? "messages" : cfg.detection.api || "auto";
    syncPolicyVisualStates();
  }

  function syncPolicyVisualStates() {
    $("#body-schedule")?.classList.toggle("is-dimmed", !$("#cfg-schedule-enabled").checked);
    $("#field-recheck-delay")?.classList.toggle("is-dimmed", !$("#cfg-recheck-enabled").checked);
    $("#body-fuse")?.classList.toggle("is-dimmed", !$("#cfg-fuse-enabled").checked);
    $("#body-cooldown")?.classList.toggle("is-dimmed", !$("#cfg-cooldown-enabled").checked);
    $("#body-speed")?.classList.toggle("is-dimmed", !$("#cfg-speed-enabled").checked);
    $("#body-digest")?.classList.toggle("is-dimmed", !$("#cfg-digest-enabled").checked);
    const curInterval = String($("#cfg-interval")?.value || "").trim();
    $$(".pill-btn[data-interval]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.interval === curInterval);
    });

    const cdOn = $("#cfg-cooldown-enabled")?.checked;
    const cdHours = $("#cfg-cooldown-hours")?.value || 12;
    const cdAuto = $("#cfg-cooldown-autorestore")?.checked;
    const cdSum = $("#summary-cooldown");
    if (cdSum) {
      cdSum.className = `badge ${cdOn ? "ok" : "muted"}`;
      cdSum.textContent = cdOn
        ? tr(`每 ${cdHours}h · ${cdAuto ? "自动回池" : "仅通知"}`, `Every ${cdHours}h · ${cdAuto ? "Auto-enable" : "Notify only"}`)
        : tr("已关闭", "Off");
    }

    const spOn = $("#cfg-speed-enabled")?.checked;
    const spInt = $("#cfg-speed-interval")?.value || 20;
    const spPct = $("#cfg-speed-spike")?.value || 25;
    const spSum = $("#summary-speed");
    if (spSum) {
      spSum.className = `badge ${spOn ? "ok" : "muted"}`;
      spSum.textContent = spOn ? tr(`每 ${spInt}m · ≥${spPct}%`, `Every ${spInt}m · ≥${spPct}%`) : tr("已关闭", "Off");
    }

    const dgOn = $("#cfg-digest-enabled")?.checked;
    const dgHr = String($("#cfg-digest-hour")?.value ?? 9).padStart(2, "0");
    const dgSum = $("#summary-digest");
    if (dgSum) {
      dgSum.className = `badge ${dgOn ? "ok" : "muted"}`;
      dgSum.textContent = dgOn ? tr(`每天 ${dgHr}:00`, `Daily ${dgHr}:00`) : tr("已关闭", "Off");
    }
  }

  const NOTIFY_CHANNEL_IDS = ["dingtalk", "wecom", "feishu", "telegram", "discord", "bark", "webhook"];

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

    renderNotifyBadges();
  }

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
    let events = allEvents;
    if (onlyAlerts) {
      events = events.filter((e) => e.level === "critical" || e.level === "warning");
    }
    if (eventAccountFilter) {
      events = events.filter((e) => e.account === eventAccountFilter);
    }
    const el = $("#events-list");
    if (events.length === 0) {
      el.innerHTML = `<div class="empty">${esc(tr("暂无匹配记录。", "No matching events."))}</div>`;
      return;
    }
    el.innerHTML = events
      .map((e) => {
        const notifyNote =
          Array.isArray(e.notifyResults) && e.notifyResults.length
            ? ` · ${tr("推送：", "Notify: ")}${e.notifyResults.map((r) => `${r.channel}:${r.ok ? tr("成功", "ok") : `${tr("失败", "fail")}(${r.error})`}`).join(", ")}`
            : "";
        return `
          <div class="event-row ${esc(e.level || "info")}">
            <div class="event-head">
              <strong>${esc(maskText(tx(e.title || e.type)))}</strong>
              <span class="muted small">${esc(fmtTime(e.at))}</span>
            </div>
            ${e.detail ? `<div class="small muted">${esc(maskText(tx(e.detail)))}${esc(notifyNote)}</div>` : ""}
            <div class="item-meta">
              ${e.model ? `<span class="mono">${esc(e.model)}</span>` : ""}
              ${e.account ? `<span>${esc(tr("账号：", "Account: "))}${esc(maskAccount(e.account))}</span>` : ""}
              ${e.jobId ? `<button type="button" class="meta-link mono" data-open-job="${esc(e.jobId)}" title="${esc(tr("查看本次检测的题目与回复", "View prompt & response for this check"))}">Job: ${esc(e.jobId.slice(0, 8))} ›</button>` : ""}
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

  function populateAddRuleDropdown() {
    if (renderModelOptions($("#new-rule-model")).length > 0) {
      renderAccountCheckboxesForSelectedModel();
    }
  }

  function renderAccountCheckboxesForSelectedModel() {
    const modelId = $("#new-rule-model").value || "";
    const provider = modelId.includes("/") ? modelId.split("/")[0] : "";
    const scope = $("#new-rule-scope").value;
    const wrap = $("#new-rule-accounts-wrap");
    const box = $("#new-rule-accounts");
    wrap.classList.toggle("hidden", scope !== "selected");
    if (scope !== "selected") return;

    const pInfo = (state.catalog?.subscriptionProviders || []).find((p) => p.id === provider);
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
    }
    const prevVal = select.value || prefs?.model || "";
    const sorted = renderModelOptions(select);
    if (sorted.length === 0) {
      renderProbeAccountsDropdown(prefs?.account || "");
      return;
    }
    if (pendingActionProvider) {
      const match = sorted.find((m) => m.provider === pendingActionProvider);
      if (match) select.value = match.id;
      activateTab("probe");
      pendingActionProvider = "";
    } else if (prevVal && sorted.some((m) => m.id === prevVal)) {
      select.value = prevVal;
    }
    renderProbeAccountsDropdown(prefs?.account || "");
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
  }

  function renderProbe() {
    const btn = $("#btn-run-probe");
    const clearBtn = $("#btn-clear-probe");
    const detReady = state.health?.detector?.ok !== false;
    const hasModels = (state.catalog?.models || []).length > 0;
    const running = state.runtime?.running;
    const isProbing = running?.type === "probe_only";
    if (btn && btn.dataset.busy !== "1") {
      btn.disabled = Boolean(running) || !detReady || !hasModels;
      btn.textContent = isProbing
        ? running?.cancelling
          ? tr("正在取消…", "Cancelling…")
          : tr("校验中…", "Probing…")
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

    const liveHtml = isProbing
      ? `<div class="probe-live">
          <div>
            <strong>⏳ ${esc(tr("正在校验 ", "Probing "))}<span class="mono">${esc(running.current?.model || "")}</span></strong>
            ${running.current?.account ? `<span class="muted small"> · ${esc(maskAccount(running.current.account))}</span>` : ""}
            <div id="probe-live-step" class="muted small" style="margin-top:3px;">${esc(formatProbeStepHint(running))}</div>
          </div>
          <button class="btn danger small" type="button" data-cancel-probe="1" ${running?.cancelling ? "disabled" : ""}>${esc(running?.cancelling ? tr("正在取消…", "Cancelling…") : tr("取消校验", "Cancel"))}</button>
        </div>`
      : "";

    if (isProbing && !probe) {
      box.innerHTML = liveHtml;
      return;
    }

    if (!probe) {
      box.innerHTML = `<div class="empty">${esc(tr("选择模型后点击「开始校验」。", "Choose a model and click Run Probe."))}</div>`;
      return;
    }

    const verdictMap = {
      ok: { cls: "ok", text: tr("指纹一致", "Match") },
      degraded: { cls: "bad", text: tr("疑似降智", "Degraded") },
      uncertain: { cls: "warn", text: tr("置信度不足", "Uncertain") },
      cancelled: { cls: "muted", text: tr("已取消", "Cancelled") },
      error: { cls: "warn", text: tr("采样出错", "Error") },
    };
    const v = verdictMap[probe.verdict] || verdictMap.error;
    const durSec = Number.isFinite(probe.durationMs) ? `${(probe.durationMs / 1000).toFixed(1)}s` : "-";

    const topHtml = (probe.topCandidates || []).length
      ? `<div class="probe-bars">
          ${probe.topCandidates
            .map((c, i) => {
              const pct = Math.max(0, Math.min(100, Number(c.probability || 0) * 100));
              const isBadBar = i === 0 && probe.verdict === "degraded";
              return `
                <div class="probe-bar-row">
                  <span class="mono" title="${esc(c.displayName || c.model)}">#${i + 1} ${esc(c.displayName || c.model)}</span>
                  <div class="probe-bar-track"><div class="probe-bar-fill${isBadBar ? " bad" : ""}" style="width:${pct.toFixed(1)}%"></div></div>
                  <span class="probe-bar-pct">${pct.toFixed(1)}%</span>
                </div>
              `;
            })
            .join("")}
        </div>`
      : "";

    const sampleStateMap = {
      complete: { cls: "ok", text: tr("完成", "OK") },
      truncated: { cls: "warn", text: tr("截断", "Truncated") },
      failed: { cls: "bad", text: tr("失败", "Failed") },
      cancelled: { cls: "muted", text: tr("取消", "Cancelled") },
    };
    const samplesHtml = (probe.samples || []).length
      ? `<div class="probe-samples">
          ${probe.samples
            .map((s, idx) => {
              const st = sampleStateMap[s.state] || { cls: "muted", text: s.state || "-" };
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

    const resultInner = `
      <div class="probe-result-head">
        <div class="row-gap">
          <span class="badge ${v.cls}">${esc(v.text)}</span>
          <span class="mono">${esc(probe.model)}</span>
          ${probe.account ? `<span class="muted small">${esc(tr("账号：", "Account: "))}${esc(maskAccount(probe.account))}</span>` : `<span class="muted small">${esc(tr("自动路由", "Auto route"))}</span>`}
        </div>
        <span class="muted small">${esc(probe.api)} · ${esc(tr("耗时 ", ""))}${esc(durSec)} · ${esc(fmtTime(probe.at))}</span>
      </div>
      <div class="small muted">${esc(tx(probe.reason || ""))}</div>
      ${topHtml}
      ${samplesHtml}
    `;

    const historyHtml =
      allProbes.length > 1
        ? `<div class="probe-history">
            <div class="muted small">${esc(tr("最近校验记录（点击切换对比，保留最近 10 条）", "Recent probes (click to compare, keeps last 10)"))}</div>
            ${allProbes
              .map((h) => {
                const hv = verdictMap[h.verdict] || verdictMap.error;
                const active = probe && h.id === probe.id;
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
    renderProxyRiskBanner();
    renderRunningBanner();
    renderKpis();
    renderRecheckQueue();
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
    const verdictMap = {
      ok: { cls: "ok", text: tr("指纹一致", "Match") },
      degraded: { cls: "bad", text: tr("疑似降智", "Degraded") },
      uncertain: { cls: "warn", text: tr("置信度不足", "Uncertain") },
      cancelled: { cls: "muted", text: tr("已取消", "Cancelled") },
      error: { cls: "warn", text: tr("采样出错", "Error") },
    };
    const v = verdictMap[job.verdict] || verdictMap.error;
    const durSec = Number.isFinite(job.durationMs) ? `${(job.durationMs / 1000).toFixed(1)}s` : "";

    const topHtml = (job.topCandidates || []).length
      ? `<div class="probe-bars">
          ${job.topCandidates
            .map((c, i) => {
              const pct = Math.max(0, Math.min(100, Number(c.probability || 0) * 100));
              const isBadBar = i === 0 && job.verdict === "degraded";
              return `
                <div class="probe-bar-row">
                  <span class="mono" title="${esc(c.displayName || c.model)}">#${i + 1} ${esc(c.displayName || c.model)}</span>
                  <div class="probe-bar-track"><div class="probe-bar-fill${isBadBar ? " bad" : ""}" style="width:${pct.toFixed(1)}%"></div></div>
                  <span class="probe-bar-pct">${pct.toFixed(1)}%</span>
                </div>
              `;
            })
            .join("")}
        </div>`
      : "";

    const samples = Array.isArray(job.samples) ? job.samples : [];
    const safeIdx = samples.length ? Math.max(0, Math.min(samples.length - 1, jobDetailState.activeSampleIdx)) : 0;
    jobDetailState.activeSampleIdx = safeIdx;
    const active = samples[safeIdx] || null;

    const sampleStateMap = {
      complete: { cls: "ok", text: tr("完成", "OK") },
      truncated: { cls: "warn", text: tr("截断", "Truncated") },
      failed: { cls: "bad", text: tr("失败", "Failed") },
      cancelled: { cls: "muted", text: tr("取消", "Cancelled") },
      queued: { cls: "muted", text: tr("未执行", "Queued") },
    };

    const tabsHtml = samples.length
      ? `<div class="sample-tabs" role="tablist">
          ${samples
            .map((s, idx) => {
              const st = sampleStateMap[s.state] || { cls: "muted", text: s.state || "-" };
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
      const st = sampleStateMap[active.state] || { cls: "muted", text: active.state || "-" };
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

    body.innerHTML = `
      <div class="detail-summary">
        <div class="probe-result-head">
          <div class="row-gap">
            <span class="badge ${v.cls}">${esc(v.text)}</span>
            <span class="mono">${esc(job.model || "")}</span>
            ${job.account ? `<span class="muted small">${esc(tr("账号：", "Account: "))}${esc(maskAccount(job.account))}</span>` : `<span class="muted small">${esc(tr("自动路由", "Auto route"))}</span>`}
          </div>
          <span class="muted small">${[job.api, durSec ? `${tr("耗时 ", "")}${durSec}` : "", fmtTime(job.at)].filter(Boolean).map(esc).join(" · ")}</span>
        </div>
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
      return;
    }

    jobDetailState.loading = true;
    jobDetailState.job = null;
    renderJobDetailModal();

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
    renderMaskButton();
    renderRules();
    populateAddRuleDropdown();
    populateProbeDropdown();
    if (forceForms || !dirty.policy) fillPolicyForm();
    if (forceForms || !dirty.notify) fillNotifyForm();
    renderRuntimeViews();
    if (jobDetailState.open) renderJobDetailModal();
  }

  function collectNotifyDraft() {
    return {
      notifyOnDegraded: $("#cfg-notify-degraded").checked,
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
    $$(".tab").forEach((b) => b.classList.remove("active"));
    $$(".panel").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    panel.classList.add("active");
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

  function bindEvents() {
    bindAccountsDragSort();
    $$(".tab").forEach((btn) => {
      btn.addEventListener("click", () => activateTab(btn.dataset.tab));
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

    $("#policy-form").addEventListener("input", () => setDirty("policy", true));
    $("#policy-form").addEventListener("change", () => setDirty("policy", true));
    $("#notify-form").addEventListener("input", () => setDirty("notify", true));
    $("#notify-form").addEventListener("change", () => setDirty("notify", true));

    $("#btn-run-patrol").addEventListener("click", () => {
      withButtonLoading($("#btn-run-patrol"), tr("启动中…", "Starting…"), async () => {
        try {
          await api("patrol/run", { method: "POST" });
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

    $("#btn-cancel-patrol").addEventListener("click", () => requestCancelCurrent($("#btn-cancel-patrol")));

    document.addEventListener("click", (e) => {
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
      if (e.key === "Escape" && jobDetailState.open) {
        closeJobDetail();
      }
    });

    $("#probe-result")?.addEventListener("click", (e) => {
      const cancelBtn = e.target.closest?.("[data-cancel-probe]");
      if (cancelBtn) {
        requestCancelCurrent(cancelBtn);
        return;
      }
      const histBtn = e.target.closest?.("[data-probe-select]");
      if (histBtn) {
        selectedProbeId = histBtn.dataset.probeSelect || "";
        renderProbe();
      }
    });

    $("#btn-add-rule-toggle").addEventListener("click", () => {
      $("#add-rule-form").classList.toggle("hidden");
    });
    $("#btn-add-rule-cancel").addEventListener("click", () => {
      $("#add-rule-form").classList.add("hidden");
    });
    $("#new-rule-model").addEventListener("change", renderAccountCheckboxesForSelectedModel);
    $("#new-rule-scope").addEventListener("change", renderAccountCheckboxesForSelectedModel);

    $("#probe-model")?.addEventListener("change", () => {
      renderProbeAccountsDropdown();
      saveProbePrefs();
    });
    $("#probe-account")?.addEventListener("change", saveProbePrefs);
    $("#probe-api")?.addEventListener("change", saveProbePrefs);
    $("#btn-run-probe")?.addEventListener("click", () => {
      const model = $("#probe-model")?.value;
      if (!model) return showToast(tr("请先选择要校验的模型", "Please select a model first"), "err");
      const account = $("#probe-account")?.value || "";
      const apiProto = $("#probe-api")?.value || "auto";
      saveProbePrefs();
      selectedProbeId = "";
      withButtonLoading($("#btn-run-probe"), tr("启动中…", "Starting…"), async () => {
        try {
          await api("probe", { method: "POST", body: { model, account, api: apiProto } });
          showToast(
            tr(`已开始单次校验 ${model}（纯看结果，不熔断不推送）`, `Started read-only probe for ${model}`),
            "ok",
          );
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
      if ((state.config?.targets || []).some((r) => r.model === model)) {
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

      const nextTargets = [
        ...(state.config?.targets || []),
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
          $("#add-rule-form").classList.add("hidden");
          $("#new-rule-allowed").value = "";
          renderRules();
          renderAccounts();
          showToast(tr("监控规则已添加", "Rule added"), "ok");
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
      const delId = e.target.closest?.("[data-rule-del]")?.dataset?.ruleDel;
      if (!delId) return;
      const nextTargets = (state.config?.targets || []).filter((r) => r.id !== delId);
      mutateRule(nextTargets, tr("规则已删除", "Rule deleted"));
    });

    $("#accounts-list").addEventListener("click", (e) => {
      if (e.target.closest?.("[data-open-job]")) return;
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

    $$(".pill-btn[data-interval]").forEach((btn) => {
      btn.addEventListener("click", () => {
        $("#cfg-interval").value = btn.dataset.interval;
        syncPolicyVisualStates();
        setDirty("policy", true);
      });
    });

    $("#cfg-interval").addEventListener("input", syncPolicyVisualStates);
    [
      "#cfg-schedule-enabled",
      "#cfg-recheck-enabled",
      "#cfg-fuse-enabled",
      "#cfg-cooldown-enabled",
      "#cfg-cooldown-autorestore",
      "#cfg-speed-enabled",
      "#cfg-digest-enabled",
    ].forEach((sel) => $(sel)?.addEventListener("change", syncPolicyVisualStates));
    ["#cfg-cooldown-hours", "#cfg-speed-interval", "#cfg-speed-spike", "#cfg-digest-hour"].forEach((sel) =>
      $(sel)?.addEventListener("input", syncPolicyVisualStates),
    );

    $("#cfg-work-hours").addEventListener("change", (e) => {
      $("#work-hours-row").classList.toggle("hidden", !e.target.checked);
    });

    $("#btn-save-policy").addEventListener("click", () => {
      const onlyWorkHours = $("#cfg-work-hours").checked;
      const workStartHour = Number($("#cfg-work-start").value);
      const workEndHour = Number($("#cfg-work-end").value);
      if (onlyWorkHours && workStartHour === workEndHour) {
        return showToast(tr("指定巡检时段的开始小时与结束小时不能相同", "Start hour and end hour cannot be the same"), "warn");
      }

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
        },
        recheck: {
          enabled: $("#cfg-recheck-enabled").checked,
          delayMinutes: Number($("#cfg-recheck-delay").value),
        },
        fuse: {
          enabled: $("#cfg-fuse-enabled").checked,
          durationHours: Number($("#cfg-fuse-duration").value),
          minActiveAccounts: Number($("#cfg-fuse-min-active").value),
          alertCooldownMinutes: Number($("#cfg-alert-cooldown").value),
        },
        cooldownRecheck: {
          enabled: $("#cfg-cooldown-enabled").checked,
          intervalHours: Number($("#cfg-cooldown-hours").value),
          autoRestore: $("#cfg-cooldown-autorestore").checked,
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
          fillPolicyForm();
          await loadBootstrap(true);
          showToast(tr("巡检与熔断策略已保存", "Policy saved"), "ok");
        } catch (err) {
          showToast(err.message, "err");
        }
      });
    });

    $("#btn-save-notify").addEventListener("click", () => {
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
        withButtonLoading(btn, tr("发送测试中…", "Testing…"), async () => {
          try {
            const draft = collectNotifyDraft();
            await api("notify/test", { method: "POST", body: { channel, notifications: draft } });
            if (draft[channel]) draft[channel].enabled = true;
            const res = await api("config", { method: "PUT", body: { notifications: draft } });
            state.config = res.config;
            setDirty("notify", false);
            fillNotifyForm();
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
        $$(".seg-btn[data-event-filter]").forEach((b) => b.classList.toggle("active", b === btn));
        renderEvents();
      });
    });

    $("#events-account-filter")?.addEventListener("change", (e) => {
      eventAccountFilter = e.target.value || "";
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

    $("#conn-banner")?.addEventListener("click", (e) => {
      if (e.target.dataset?.reconnectSse) {
        sseRetryAttempt = 0;
        connectSSE();
        loadBootstrap(true).catch(() => {});
      }
    });

    $("#missing-fp-banner").addEventListener("click", (e) => {
      if (e.target.dataset?.retryBank) {
        triggerBankCheck(e.target);
      }
    });

    $("#btn-clear-events").addEventListener("click", () => {
      withButtonLoading($("#btn-clear-events"), tr("清空中…", "Clearing…"), async () => {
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

    $("#proxy-risk-banner").addEventListener("click", async (e) => {
      const prov = e.target.dataset?.dismissProxyRisk;
      if (!prov) return;
      try {
        await api("proxy-risk/dismiss", { method: "POST", body: { provider: prov } });
        $("#proxy-risk-banner").classList.add("hidden");
      } catch {}
    });
  }

  window.guardI18n?.applyDom();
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
  setInterval(() => {
    if (!document.hidden && state.config && state.runtime) {
      renderKpis();
      renderRecheckQueue();
    }
  }, 15000);
  loadBootstrap(false);
  connectSSE();
})();
