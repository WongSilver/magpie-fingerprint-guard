(() => {
  const boot = window.__GUARD_BOOT__ || {};
  const TOKEN = boot.token || "";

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
  let channelsInitialized = false;
  let eventFilter = "all";
  let eventAccountFilter = "";
  let selectedProbeId = "";
  let probePrefsLoaded = false;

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

  function showToast(msg, kind = "") {
    const el = $("#toast");
    el.textContent = msg;
    el.className = "toast" + (kind ? " " + kind : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 3800);
  }

  function fmtTime(iso) {
    if (!iso) return "-";
    try {
      return new Date(iso).toLocaleString("zh-CN", { hour12: false });
    } catch {
      return String(iso);
    }
  }

  function fmtAgo(iso) {
    if (!iso) return "-";
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return "-";
    const elapsedSec = Math.round((Date.now() - t) / 1000);
    if (elapsedSec < 60) return "刚刚";
    const min = Math.round(elapsedSec / 60);
    if (min < 60) return `${min} 分钟前`;
    const hr = (min / 60).toFixed(1);
    return `${hr} 小时前`;
  }

  function fmtCountdown(iso) {
    if (!iso) return "-";
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return "-";
    const remainSec = Math.round((t - Date.now()) / 1000);
    if (remainSec <= 5) return "即将执行";
    if (remainSec < 60) return `${remainSec} 秒后`;
    const min = Math.round(remainSec / 60);
    if (min < 60) return `${min} 分钟后`;
    const hr = (min / 60).toFixed(1);
    return `${hr} 小时后`;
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

  function syncElapsedTicker() {
    const isRunning = Boolean(state.runtime?.running);
    if (isRunning && !runningElapsedTimer) {
      runningElapsedTimer = setInterval(() => {
        if (!state.runtime?.running) {
          clearInterval(runningElapsedTimer);
          runningElapsedTimer = null;
          return;
        }
        renderRunningBanner();
        if (state.runtime.running.type === "probe_only") renderProbe();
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
      throw new Error(err?.name === "AbortError" ? "请求超时，请检查与服务的连接" : "无法连接指纹哨兵服务，正在自动重连");
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 401) {
      if (!authReloaded) {
        authReloaded = true;
        location.reload();
      }
      throw new Error("认证已更新，正在重新加载页面");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `请求失败 (HTTP ${res.status})`);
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
      `<span>⚠️ 与指纹哨兵服务的实时连接已中断，正在后台自动重连（期间自动切换为定时刷新）…</span>` +
      `<button class="btn small" type="button" data-reconnect-sse="1">立即重连</button>`;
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
            renderRuntimeViews();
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
        const errHtml = `<div class="empty">加载失败：${esc(err.message)} <button class="btn small" type="button" data-retry-boot="1" style="margin-left:8px;">重试加载</button></div>`;
        if ($("#accounts-list")) $("#accounts-list").innerHTML = errHtml;
        if ($("#rules-list")) $("#rules-list").innerHTML = `<div class="empty">等待连接恢复…</div>`;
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
          `<span class="badge info" title="正在从云端同步最新模型指纹库"><span class="dot"></span>指纹库同步中…</span>`,
        );
      } else if (bank?.ready) {
        const dTag = bank.builtAt ? ` (${fmtShortDate(bank.builtAt)})` : "";
        const mTag = bank.modelCount ? ` ${bank.modelCount} 模型` : "";
        pills.push(
          `<span class="badge ok" title="内置 lmfpd-sdk v${esc(det.sdkVersion || det.version)} · 直连网关 ${esc(det.url)} · 构建于 ${esc(bank.builtAt || "-")}"><span class="dot"></span>指纹库${esc(mTag)}${esc(dTag)}</span>`,
        );
      } else {
        pills.push(
          `<span class="badge warn" title="首次巡检或点击检查更新时将自动下载云端指纹库"><span class="dot"></span>指纹库待下载</span>`,
        );
      }
    } else {
      pills.push(
        `<span class="badge bad" title="${esc(det?.error || "未连接")}"><span class="dot"></span>网关未连接</span>`,
      );
    }

    if (mp?.ok) {
      pills.push(
        `<span class="badge ok" title="本机控制接口 ${esc(mp.url)}"><span class="dot"></span>熔断控制就绪</span>`,
      );
    } else {
      pills.push(
        `<span class="badge warn" title="${esc(mp?.error || "未连接")}"><span class="dot"></span>熔断控制未连</span>`,
      );
    }
    $("#health-pills").innerHTML = pills.join("");

    const bankLine = $("#bank-info-line");
    if (bankLine) {
      if (bank?.updating) {
        bankLine.textContent = `lmfpd-sdk v${bank.sdkVersion || "0.4.0"} · 正在同步云端指纹库…`;
      } else if (bank?.ready) {
        bankLine.textContent = `lmfpd-sdk v${bank.sdkVersion || "0.4.0"} · ${bank.modelCount || 0} 模型 · 构建于 ${fmtShortDate(bank.builtAt) || "-"}`;
      } else if (bank?.error) {
        bankLine.textContent = `指纹库同步失败：${bank.error}`;
      } else {
        bankLine.textContent = `lmfpd-sdk v${bank?.sdkVersion || "0.4.0"} · 尚未下载`;
      }
    }

    const missBanner = $("#missing-fp-banner");
    if (det && !det.ok) {
      missBanner.innerHTML =
        `⚠️ <strong>无法连接 Magpie 本地网关</strong>（${esc(det.error || det.url)}）。` +
        `请确认 Magpie 网关正在运行，或在「巡检与熔断策略 → 高级连接」核对网关地址后点击右上角「刷新」。`;
      missBanner.classList.remove("hidden");
    } else if (bank?.error && !bank?.ready) {
      missBanner.innerHTML =
        `<span>⚠️ <strong>云端指纹库下载失败</strong>：${esc(bank.error)}（将自动尝试 lm.ikale.io 与国内 jsdmirror 镜像）。</span>` +
        `<button class="btn small" type="button" data-retry-bank="1">重试下载指纹库</button>`;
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
      btnRun.title = fpReady ? "" : "Magpie 本地网关未连接";
      btnCancel.classList.add("hidden");
      btnCancel.disabled = false;
      btnCancel.textContent = "取消任务";
      syncElapsedTicker();
      return;
    }

    btnRun.disabled = true;
    btnCancel.classList.remove("hidden");
    btnCancel.disabled = Boolean(run.cancelling);
    btnCancel.textContent = run.cancelling ? "正在取消…" : "取消任务";
    const labelMap = {
      scheduled_patrol: "定时巡检中",
      manual_patrol: "手动巡检中",
      single_check: "单目标检测中",
      probe_only: "单次校验中（纯看结果）",
      speed_triggered_check: "速度异常触发精测中",
      cooldown_recheck: "熔断冷却复测中",
      recheck: "二次确认复测中",
    };
    const sp = run.sampleProgress;
    const sampleText = sp
      ? ` · 样本 ${sp.sampleIndex}/${sp.totalSamples}${sp.state === "retrying" ? "（重试中）" : sp.completedSamples > 0 ? `（已完成 ${sp.completedSamples}/${sp.totalSamples}）` : ""}`
      : "";
    const elapsed = fmtElapsed(run.startedAt);
    const elapsedText = elapsed ? ` · 已耗时 ${elapsed}` : "";
    const cur = run.cancelling
      ? "正在中止当前采样，请稍候…"
      : run.current
        ? `正在检测 <strong>${esc(run.current.account || run.current.provider)}</strong> · <span class="mono">${esc(run.current.model)}</span>${esc(sampleText)}${esc(elapsedText)}`
        : `准备中…${esc(elapsedText)}`;
    banner.innerHTML = `⏳ <strong>${labelMap[run.type] || "检测中"}</strong>（${run.progress}/${run.total}）— ${cur}`;
    banner.classList.remove("hidden");
    syncElapsedTicker();
  }

  function renderKpis() {
    const cfg = state.config;
    const rt = state.runtime;
    if (!cfg || !rt) return;

    const fusedActive = Object.values(rt.fusedAccounts || {}).filter((x) => !x.restoredAt).length;
    const pendingCount = (rt.pendingRechecks || []).length;
    const sum = rt.lastPatrolSummary;
    const sumText = sum
      ? `正常 ${sum.ok} · 疑似 ${sum.suspect} · 降智 ${sum.degraded}${sum.error ? ` · 错 ${sum.error}` : ""}`
      : "尚未执行过巡检";

    $("#kpi-grid").innerHTML = `
      <div class="kpi">
        <div class="kpi-label">定时巡检</div>
        <div class="kpi-value">${cfg.schedule.enabled ? `每 ${cfg.schedule.intervalMinutes} 分钟` : "已暂停"}</div>
        <div class="kpi-sub">${cfg.schedule.enabled && rt.nextPatrolAt ? `下次：${esc(fmtCountdown(rt.nextPatrolAt))}` : "可在策略页开启"}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">二次确认队列</div>
        <div class="kpi-value">${pendingCount} 个</div>
        <div class="kpi-sub">${cfg.recheck.enabled ? `间隔 ${cfg.recheck.delayMinutes} 分钟 · 阈值 ≥${cfg.detection.confidenceThreshold}%` : "未开启二次确认"}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">自动熔断</div>
        <div class="kpi-value">${cfg.fuse.enabled ? `已开启（${fusedActive} 熔断中）` : "仅告警"}</div>
        <div class="kpi-sub">保底留 ${cfg.fuse.minActiveAccounts} 号 · ${cfg.fuse.durationHours > 0 ? `停 ${cfg.fuse.durationHours}h` : "停至手动恢复"}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">最近一次巡检</div>
        <div class="kpi-value">${rt.lastPatrolAt ? esc(fmtAgo(rt.lastPatrolAt)) : "暂无"}</div>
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
              <span class="badge warn">等待二次确认</span>
              <span>${esc(item.account || item.provider)}</span>
              <span class="mono muted">${esc(item.model)}</span>
            </div>
            <div class="item-meta">
              <span>首次预测：<strong>${esc(item.firstPrediction || "-")}</strong>（${esc(fmtPct(item.firstProbability))}）</span>
              <span>计划复测：${esc(fmtTime(item.dueAt))}（${esc(fmtCountdown(item.dueAt))}）</span>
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
      el.innerHTML = `<div class="empty">还没有监控规则，点击右上角「+ 添加监控模型」选择一个模型即可开始巡检。</div>`;
      return;
    }
    el.innerHTML = rules
      .map((r) => {
        const scopeText =
          r.accountScope === "selected" && r.accounts.length
            ? `指定账号 (${r.accounts.length}个): ${r.accounts.join(", ")}`
            : "全部启用中账号";
        const allowText = r.allowedPredictions?.length ? ` · 白名单: ${r.allowedPredictions.join(", ")}` : "";
        return `
          <div class="item-row${r.enabled ? "" : " is-paused"}">
            <div class="item-main">
              <div class="item-title">
                <span class="mono">${esc(r.model)}</span>
                <span class="badge ${r.enabled ? "ok" : "muted"}">${r.enabled ? "监控中" : "已停用"}</span>
              </div>
              <div class="item-meta">
                <span>范围：${esc(scopeText)}${esc(allowText)}</span>
              </div>
            </div>
            <div class="item-actions">
              <label class="switch" title="${r.enabled ? "关闭此规则" : "启用此规则"}">
                <input type="checkbox" data-rule-toggle="${esc(r.id)}" ${r.enabled ? "checked" : ""} />
                <span>${r.enabled ? "启用" : "停用"}</span>
              </label>
              <button class="btn small danger" type="button" data-rule-del="${esc(r.id)}">删除</button>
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
    el.innerHTML =
      `<span><strong>代理 / IP 并发风控预警</strong>：${esc(r.hint)}（涉及：${esc((r.accounts || []).join(", "))}）</span>` +
      `<button class="btn small" type="button" data-dismiss-proxy-risk="${esc(r.provider)}">我知道了</button>`;
    el.classList.remove("hidden");
  }

  function renderAccounts() {
    const providers = state.catalog?.subscriptionProviders || [];
    const statesMap = state.runtime?.accountStates || {};
    const fusedMap = state.runtime?.fusedAccounts || {};
    const speedMap = state.runtime?.speedMetrics || {};
    const rules = state.config?.targets || [];
    const el = $("#accounts-list");

    const rows = [];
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
        const fuseInfo = fusedMap[`${p.id}::${acc.user}`];
        const isFusedByGuard = Boolean(fuseInfo && !fuseInfo.restoredAt && !acc.enabled);
        const isRecoveredReady = Boolean(fuseInfo?.recoveredReady && !fuseInfo.restoredAt && !acc.enabled);

        let primaryBadge = "";
        if (isRecoveredReady) {
          primaryBadge = `<span class="badge ok">冷却已恢复真模型 · ${esc(latest?.lastPrediction || "一致")} (${esc(fmtPct(latest?.lastProbability))})</span>`;
        } else if (isFusedByGuard) {
          const detailTag =
            latest?.status === "error"
              ? "采样出错"
              : latest?.lastPrediction
                ? `降智 ${latest.lastPrediction} (${fmtPct(latest.lastProbability)})`
                : "确认降智";
          primaryBadge = `<span class="badge bad">已熔断 · ${esc(detailTag)}</span>`;
        } else if (!acc.enabled) {
          const pausedNote = latest?.lastPrediction ? ` · ${latest.lastPrediction} (${fmtPct(latest.lastProbability)})` : "";
          primaryBadge = `<span class="badge muted">已暂停${esc(pausedNote)}</span>`;
        } else if (!latest) {
          primaryBadge = `<span class="badge ok">启用中 · 待巡检</span>`;
        } else if (latest.status === "healthy" || latest.status === "recovered_ready") {
          primaryBadge = `<span class="badge ok">启用中 · ${esc(latest.lastPrediction || "真模型")} (${esc(fmtPct(latest.lastProbability))})</span>`;
        } else if (latest.status === "suspect") {
          primaryBadge = `<span class="badge warn">疑似降智 · ${esc(latest.lastPrediction || "-")} (${esc(fmtPct(latest.lastProbability))})</span>`;
        } else if (latest.status === "degraded") {
          primaryBadge = `<span class="badge bad">确认降智 · ${esc(latest.lastPrediction || "-")} (${esc(fmtPct(latest.lastProbability))})</span>`;
        } else if (latest.status === "restored") {
          primaryBadge = `<span class="badge info">启用中 · 已恢复待检</span>`;
        } else {
          primaryBadge = `<span class="badge warn">启用中 · ${latest.status === "error" ? "采样出错" : "置信度不足"}</span>`;
        }

        const metrics = [];
        const checkModel = latest?.model || defaultModel;
        metrics.push(`<span class="mono">${esc(checkModel || "未配置模型")}</span>`);

        for (const w of (acc.quotas || []).slice(0, 2)) {
          if (w.remaining === null || w.remaining === undefined) continue;
          const cls = w.remaining <= 15 ? "text-bad" : w.remaining <= 30 ? "text-warn" : "";
          const resetTip = w.resetsAt ? `重置时间：${fmtTime(w.resetsAt)}` : "";
          const wName = w.name === "7 days" ? "7d" : w.name === "5 hours" ? "5h" : w.name || "额度";
          metrics.push(`<span class="${cls}" title="${esc(resetTip)}">${esc(wName)} 剩 ${w.remaining}%</span>`);
        }

        const modelBase = checkModel.includes("/") ? checkModel.split("/").slice(1).join("/") : checkModel;
        const sm = speedMap[`${p.id}::${String(acc.user).toLowerCase()}::${modelBase.toLowerCase()}`];
        if (sm?.recentMedianTps) {
          const spike = sm.spikePct !== null && sm.spikePct >= (state.config?.speedWatch?.spikePercent ?? 25);
          const tip = `近 45 分钟中位吐字速度（样本 ${sm.recentCount} 条${sm.baselineMedianTps ? `，基线 ${sm.baselineMedianTps} tok/s` : ""}）`;
          metrics.push(`<span class="${spike ? "text-warn" : ""}" title="${esc(tip)}">${sm.recentMedianTps} tok/s${spike ? ` (+${sm.spikePct}%)` : ""}</span>`);
        }

        if (latest?.lastCheckedAt) {
          metrics.push(`<span>${esc(fmtAgo(latest.lastCheckedAt))}巡检</span>`);
        }
        if (acc.offUntil) {
          metrics.push(`<span>自动恢复：${esc(fmtTime(acc.offUntil))}</span>`);
        }

        const showNote = latest?.lastReason && (latest.status === "error" || latest.status === "uncertain");

        const fpReady = state.health?.detector?.ok !== false;
        const checkBtn = checkModel
          ? `<button class="btn small" type="button" data-check-one='${esc(JSON.stringify({ provider: p.id, account: acc.user, model: checkModel }))}' ${state.runtime?.running || !fpReady ? "disabled" : ""} title="${fpReady ? "" : "Magpie 本地网关未连接"}">立即检测</button>`
          : "";

        const toggleAccBtn = acc.enabled
          ? `<button class="btn small" type="button" data-acc-pause='${esc(JSON.stringify({ provider: p.id, agent: p.agent, account: acc.user }))}'>暂停</button>`
          : `<button class="btn small primary" type="button" data-acc-restore='${esc(JSON.stringify({ provider: p.id, agent: p.agent, account: acc.user }))}'>恢复启用</button>`;

        rows.push(`
          <div class="item-row">
            <div class="item-main">
              <div class="item-title">
                <span>${esc(acc.user)}</span>
                <span class="acc-plan">${esc(p.name)}${acc.plan ? ` · ${esc(acc.plan)}` : ""}</span>
                ${primaryBadge}
              </div>
              <div class="item-metrics">
                ${metrics.join('<span class="sep">·</span>')}
              </div>
              ${showNote ? `<div class="item-note">${esc(latest.lastReason)}</div>` : ""}
            </div>
            <div class="item-actions">
              ${checkBtn}
              ${toggleAccBtn}
            </div>
          </div>
        `);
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
        badge = `<span class="badge muted">规则已停用</span>`;
      } else if (!latest) {
        badge = `<span class="badge ok">监控中 · 待巡检</span>`;
      } else if (latest.status === "healthy") {
        badge = `<span class="badge ok">正常 · ${esc(latest.lastPrediction || "真模型")} (${esc(fmtPct(latest.lastProbability))})</span>`;
      } else if (latest.status === "suspect") {
        badge = `<span class="badge warn">疑似降智 · ${esc(latest.lastPrediction || "-")} (${esc(fmtPct(latest.lastProbability))})</span>`;
      } else if (latest.status === "degraded") {
        badge = `<span class="badge bad">确认降智 · ${esc(latest.lastPrediction || "-")} (${esc(fmtPct(latest.lastProbability))})</span>`;
      } else {
        badge = `<span class="badge warn">${latest.status === "error" ? "采样出错" : "置信度不足"}</span>`;
      }

      const metrics = [`<span class="mono">${esc(r.provider || "api")}</span>`];
      if (latest?.lastCheckedAt) metrics.push(`<span>${esc(fmtAgo(latest.lastCheckedAt))}巡检</span>`);
      const showNote = latest?.lastReason && (latest.status === "error" || latest.status === "uncertain");

      rows.push(`
        <div class="item-row${r.enabled ? "" : " is-paused"}">
          <div class="item-main">
            <div class="item-title">
              <span class="mono">${esc(r.model)}</span>
              <span class="acc-plan">API 通道</span>
              ${badge}
            </div>
            <div class="item-metrics">${metrics.join('<span class="sep">·</span>')}</div>
            ${showNote ? `<div class="item-note">${esc(latest.lastReason)}</div>` : ""}
          </div>
          <div class="item-actions">
            <button class="btn small" type="button" data-check-one='${esc(JSON.stringify({ provider: r.provider, account: "", model: r.model }))}' ${state.runtime?.running || !fpReady ? "disabled" : ""} title="${fpReady ? "" : "Magpie 本地网关未连接"}">立即检测</button>
          </div>
        </div>
      `);
    }

    el.innerHTML = rows.length
      ? rows.join("")
      : `<div class="empty">暂无订阅账号或监控模型，可在下方「监控目标规则」添加任意 API 模型。</div>`;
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
      cdSum.textContent = cdOn ? `每 ${cdHours}h · ${cdAuto ? "自动回池" : "仅通知"}` : "已关闭";
    }

    const spOn = $("#cfg-speed-enabled")?.checked;
    const spInt = $("#cfg-speed-interval")?.value || 20;
    const spPct = $("#cfg-speed-spike")?.value || 25;
    const spSum = $("#summary-speed");
    if (spSum) {
      spSum.className = `badge ${spOn ? "ok" : "muted"}`;
      spSum.textContent = spOn ? `每 ${spInt}m · ≥${spPct}%` : "已关闭";
    }

    const dgOn = $("#cfg-digest-enabled")?.checked;
    const dgHr = String($("#cfg-digest-hour")?.value ?? 9).padStart(2, "0");
    const dgSum = $("#summary-digest");
    if (dgSum) {
      dgSum.className = `badge ${dgOn ? "ok" : "muted"}`;
      dgSum.textContent = dgOn ? `每天 ${dgHr}:00` : "已关闭";
    }
  }

  function fillNotifyForm() {
    const n = state.config?.notifications;
    if (!n) return;
    $("#cfg-notify-suspect").checked = n.notifyOnSuspect;
    $("#cfg-notify-fp").checked = n.notifyOnFalsePositive;
    $("#cfg-notify-error").checked = n.notifyOnError;

    const setBadge = (id, enabled, configured) => {
      const b = $(id);
      if (enabled && configured) {
        b.className = "badge ok";
        b.textContent = "已启用";
      } else if (configured) {
        b.className = "badge info";
        b.textContent = "已配未启用";
      } else {
        b.className = "badge muted";
        b.textContent = "未配置";
      }
    };

    $("#ntf-dt-enabled").checked = n.dingtalk.enabled;
    $("#ntf-dt-webhook").value = n.dingtalk.webhook || "";
    $("#ntf-dt-secret").value = n.dingtalk.secret || "";
    $("#ntf-dt-mobiles").value = n.dingtalk.atMobiles || "";
    $("#ntf-dt-atall").checked = n.dingtalk.atAll;
    setBadge("#status-dingtalk", n.dingtalk.enabled, n.dingtalk._configured);

    $("#ntf-wc-enabled").checked = n.wecom.enabled;
    $("#ntf-wc-webhook").value = n.wecom.webhook || "";
    setBadge("#status-wecom", n.wecom.enabled, n.wecom._configured);

    $("#ntf-fs-enabled").checked = n.feishu.enabled;
    $("#ntf-fs-webhook").value = n.feishu.webhook || "";
    $("#ntf-fs-secret").value = n.feishu.secret || "";
    setBadge("#status-feishu", n.feishu.enabled, n.feishu._configured);

    $("#ntf-tg-enabled").checked = Boolean(n.telegram?.enabled);
    $("#ntf-tg-token").value = n.telegram?.botToken || "";
    $("#ntf-tg-chatid").value = n.telegram?.chatId || "";
    $("#ntf-tg-apibase").value = n.telegram?.apiBase || "";
    setBadge("#status-telegram", Boolean(n.telegram?.enabled), Boolean(n.telegram?._configured));

    $("#ntf-dc-enabled").checked = Boolean(n.discord?.enabled);
    $("#ntf-dc-webhook").value = n.discord?.webhook || "";
    setBadge("#status-discord", Boolean(n.discord?.enabled), Boolean(n.discord?._configured));

    $("#ntf-bk-enabled").checked = Boolean(n.bark?.enabled);
    $("#ntf-bk-server").value = n.bark?.server || "https://api.day.app";
    $("#ntf-bk-key").value = n.bark?.deviceKey || "";
    $("#ntf-bk-group").value = n.bark?.group || "FingerprintGuard";
    setBadge("#status-bark", Boolean(n.bark?.enabled), Boolean(n.bark?._configured));

    $("#ntf-wh-enabled").checked = n.webhook.enabled;
    $("#ntf-wh-url").value = n.webhook.url || "";
    $("#ntf-wh-secret").value = n.webhook.secret || "";
    $("#ntf-wh-headers").value = n.webhook.headersJson || "";
    setBadge("#status-webhook", n.webhook.enabled, n.webhook._configured);

    if (!channelsInitialized) {
      channelsInitialized = true;
      const entries = [
        ["dingtalk", n.dingtalk?.enabled || n.dingtalk?._configured],
        ["wecom", n.wecom?.enabled || n.wecom?._configured],
        ["feishu", n.feishu?.enabled || n.feishu?._configured],
        ["telegram", n.telegram?.enabled || n.telegram?._configured],
        ["discord", n.discord?.enabled || n.discord?._configured],
        ["bark", n.bark?.enabled || n.bark?._configured],
        ["webhook", n.webhook?.enabled || n.webhook?._configured],
      ];
      const anyConfigured = entries.some(([, active]) => active);
      for (const [id, active] of entries) {
        const card = $(`#card-${id}`);
        if (card) card.open = Boolean(active || (!anyConfigured && id === "dingtalk"));
      }
    }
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
      const opts = [`<option value="">全部账号</option>`].concat(
        sorted.map((a) => `<option value="${esc(a)}">${esc(a)}</option>`),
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
      el.innerHTML = `<div class="empty">暂无匹配记录。</div>`;
      return;
    }
    el.innerHTML = events
      .map((e) => {
        const notifyNote =
          Array.isArray(e.notifyResults) && e.notifyResults.length
            ? ` · 推送：${e.notifyResults.map((r) => `${r.channel}:${r.ok ? "成功" : "失败(" + r.error + ")"}`).join(", ")}`
            : "";
        return `
          <div class="event-row ${esc(e.level || "info")}">
            <div class="event-head">
              <strong>${esc(e.title || e.type)}</strong>
              <span class="muted small">${esc(fmtTime(e.at))}</span>
            </div>
            ${e.detail ? `<div class="small muted">${esc(e.detail)}${esc(notifyNote)}</div>` : ""}
            <div class="item-meta">
              ${e.model ? `<span class="mono">${esc(e.model)}</span>` : ""}
              ${e.account ? `<span>账号：${esc(e.account)}</span>` : ""}
              ${e.jobId ? `<span class="mono">Job: ${esc(e.jobId.slice(0, 8))}</span>` : ""}
            </div>
          </div>
        `;
      })
      .join("");
  }

  function populateAddRuleDropdown() {
    const select = $("#new-rule-model");
    const models = state.catalog?.models || [];
    if (models.length === 0) {
      select.innerHTML = `<option value="">未获取到模型（请检查 Magpie 网关连接）</option>`;
      return;
    }
    const subIds = new Set((state.catalog?.subscriptionProviders || []).map((p) => p.id));
    const sorted = [...models].sort((a, b) => {
      const sa = subIds.has(a.provider) ? 0 : 1;
      const sb = subIds.has(b.provider) ? 0 : 1;
      if (sa !== sb) return sa - sb;
      return String(a.id).localeCompare(String(b.id));
    });
    select.innerHTML = sorted
      .map((m) => `<option value="${esc(m.id)}">${esc(m.id)}${m.name ? ` (${esc(m.name)})` : ""}</option>`)
      .join("");
    renderAccountCheckboxesForSelectedModel();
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
      box.innerHTML = `<span class="muted small">该供应商没有多个订阅账号</span>`;
      return;
    }
    box.innerHTML = accounts
      .map(
        (a) => `
        <label class="chip-check">
          <input type="checkbox" value="${esc(a.user)}" ${a.enabled ? "checked" : ""} />
          <span>${esc(a.user)}${a.enabled ? "" : " (已暂停)"}</span>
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
    const models = state.catalog?.models || [];
    if (models.length === 0) {
      select.innerHTML = `<option value="">未获取到模型（请检查 Magpie 网关连接）</option>`;
      renderProbeAccountsDropdown(prefs?.account || "");
      return;
    }
    const subIds = new Set((state.catalog?.subscriptionProviders || []).map((p) => p.id));
    const sorted = [...models].sort((a, b) => {
      const sa = subIds.has(a.provider) ? 0 : 1;
      const sb = subIds.has(b.provider) ? 0 : 1;
      if (sa !== sb) return sa - sb;
      return String(a.id).localeCompare(String(b.id));
    });
    select.innerHTML = sorted
      .map((m) => `<option value="${esc(m.id)}">${esc(m.id)}${m.name ? ` (${esc(m.name)})` : ""}</option>`)
      .join("");
    if (prevVal && sorted.some((m) => m.id === prevVal)) {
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
    const accounts = pInfo?.accounts || [];
    const opts = [`<option value="">自动路由</option>`];
    for (const a of accounts) {
      opts.push(`<option value="${esc(a.user)}">${esc(a.user)}${a.enabled ? "" : " (已暂停)"}</option>`);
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
      btn.textContent = isProbing ? (running?.cancelling ? "正在取消…" : "校验中…") : "开始单次校验";
      btn.title = !detReady ? "Magpie 本地网关未连接" : !hasModels ? "暂无可校验的模型" : running ? "当前已有检测任务在运行" : "";
    }

    const history = Array.isArray(state.runtime?.probeHistory) ? state.runtime.probeHistory : [];
    const latestProbe = state.runtime?.lastProbe || history[0] || null;
    const allProbes = latestProbe && !history.some((p) => p.id === latestProbe.id) ? [latestProbe, ...history] : history;
    const probe = (selectedProbeId && allProbes.find((p) => p.id === selectedProbeId)) || latestProbe;
    const box = $("#probe-result");
    if (!box) return;

    if (clearBtn) clearBtn.classList.toggle("hidden", allProbes.length === 0 || isProbing);

    const sp = running?.sampleProgress;
    const elapsed = isProbing ? fmtElapsed(running?.startedAt) : "";
    const stepHint = running?.cancelling
      ? "正在取消本次校验，请稍候…"
      : sp
        ? `样本 ${sp.sampleIndex}/${sp.totalSamples}${sp.state === "retrying" ? "（瞬时重试中）" : sp.completedSamples > 0 ? ` · 已完成 ${sp.completedSamples}/${sp.totalSamples}` : ""}`
        : "正在初始化 3 轮数字指纹采样…";
    const liveHtml = isProbing
      ? `<div class="probe-live">
          <div>
            <strong>⏳ 正在校验 <span class="mono">${esc(running.current?.model || "")}</span></strong>
            ${running.current?.account ? `<span class="muted small"> · ${esc(running.current.account)}</span>` : ""}
            <div class="muted small" style="margin-top:3px;">${esc(stepHint)}${elapsed ? ` · 已耗时 ${esc(elapsed)}` : ""}</div>
          </div>
          <button class="btn danger small" type="button" data-cancel-probe="1" ${running?.cancelling ? "disabled" : ""}>${running?.cancelling ? "正在取消…" : "取消校验"}</button>
        </div>`
      : "";

    if (isProbing && !probe) {
      box.innerHTML = liveHtml;
      return;
    }

    if (!probe) {
      box.innerHTML = `<div class="empty">选择模型后点击「开始单次校验」。</div>`;
      return;
    }

    const verdictMap = {
      ok: { cls: "ok", text: "指纹一致" },
      degraded: { cls: "bad", text: "疑似降智" },
      uncertain: { cls: "warn", text: "置信度不足" },
      cancelled: { cls: "muted", text: "已取消" },
      error: { cls: "warn", text: "采样出错" },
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
      complete: { cls: "ok", text: "完成" },
      truncated: { cls: "warn", text: "截断" },
      failed: { cls: "bad", text: "失败" },
      cancelled: { cls: "muted", text: "取消" },
    };
    const samplesHtml = (probe.samples || []).length
      ? `<div class="probe-samples">
          ${probe.samples
            .map((s) => {
              const st = sampleStateMap[s.state] || { cls: "muted", text: s.state || "-" };
              const ttft = Number.isFinite(s.firstByteMs) ? `TTFT ${(s.firstByteMs / 1000).toFixed(1)}s` : "";
              return `
                <div class="probe-sample">
                  <div class="probe-sample-head">
                    <span>样本 #${s.index}</span>
                    <span class="badge ${st.cls}">${esc(st.text)}</span>
                  </div>
                  <div class="muted">${s.count ?? 0}/${s.expected ?? 0}${ttft ? ` · ${esc(ttft)}` : ""}</div>
                  ${s.error ? `<div class="text-bad">${esc(s.error)}</div>` : s.responseModel ? `<div class="mono muted">${esc(s.responseModel)}</div>` : ""}
                </div>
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
          ${probe.account ? `<span class="muted small">账号：${esc(probe.account)}</span>` : `<span class="muted small">自动路由</span>`}
        </div>
        <span class="muted small">${esc(probe.api)} · 耗时 ${esc(durSec)} · ${esc(fmtTime(probe.at))}</span>
      </div>
      <div class="small muted">${esc(probe.reason || "")}</div>
      ${topHtml}
      ${samplesHtml}
    `;

    const historyHtml =
      allProbes.length > 1
        ? `<div class="probe-history">
            <div class="muted small">最近校验记录（点击切换对比，保留最近 10 条）</div>
            ${allProbes
              .map((h) => {
                const hv = verdictMap[h.verdict] || verdictMap.error;
                const active = probe && h.id === probe.id;
                const pct = Number.isFinite(h.probability) ? ` · ${fmtPct(h.probability)}` : "";
                const who = h.account ? ` · ${h.account}` : "";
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
      ? `${liveHtml}<div class="probe-stale"><div class="small muted">上一次校验结果（新校验完成后自动替换）：</div>${resultInner}</div>${historyHtml}`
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

  function renderAll(forceForms = true) {
    renderRules();
    populateAddRuleDropdown();
    populateProbeDropdown();
    if (forceForms || !dirty.policy) fillPolicyForm();
    if (forceForms || !dirty.notify) fillNotifyForm();
    renderRuntimeViews();
  }

  function collectNotifyDraft() {
    return {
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

  function bindEvents() {
    $$(".tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        $$(".tab").forEach((b) => b.classList.remove("active"));
        $$(".panel").forEach((p) => p.classList.remove("active"));
        btn.classList.add("active");
        $(`#panel-${btn.dataset.tab}`).classList.add("active");
      });
    });

    $("#btn-refresh").addEventListener("click", () => {
      withButtonLoading($("#btn-refresh"), "刷新中…", async () => {
        const ok = await loadBootstrap(false);
        if (ok) {
          setDirty("policy", false);
          setDirty("notify", false);
          showToast("状态已刷新", "ok");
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
          if (card) card.open = true;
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
      withButtonLoading($("#btn-run-patrol"), "启动中…", async () => {
        try {
          await api("patrol/run", { method: "POST" });
          showToast("已开始巡检，顶部将实时显示样本进度", "ok");
        } catch (err) {
          showToast(err.message, "err");
        }
      });
    });

    const requestCancelCurrent = (btn) =>
      withButtonLoading(btn, "正在取消…", async () => {
        try {
          const res = await api("patrol/cancel", { method: "POST" });
          showToast(res?.cancelled ? "正在中止当前任务…" : "当前没有正在运行的任务");
        } catch (err) {
          showToast(err.message, "err");
        }
      });

    $("#btn-cancel-patrol").addEventListener("click", () => requestCancelCurrent($("#btn-cancel-patrol")));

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
      if (!model) return showToast("请先选择要校验的模型", "err");
      const account = $("#probe-account")?.value || "";
      const apiProto = $("#probe-api")?.value || "auto";
      saveProbePrefs();
      selectedProbeId = "";
      withButtonLoading($("#btn-run-probe"), "启动中…", async () => {
        try {
          await api("probe", { method: "POST", body: { model, account, api: apiProto } });
          showToast(`已开始单次校验 ${model}（纯看结果，不熔断不推送）`, "ok");
        } catch (err) {
          showToast(err.message, "err");
        }
      });
    });
    $("#btn-clear-probe")?.addEventListener("click", () => {
      selectedProbeId = "";
      withButtonLoading($("#btn-clear-probe"), "清除中…", async () => {
        try {
          await api("probe/clear", { method: "POST" });
          showToast("校验结果已清除");
        } catch (err) {
          showToast(err.message, "err");
        }
      });
    });

    $("#btn-add-rule-confirm").addEventListener("click", () => {
      const model = $("#new-rule-model").value;
      if (!model) return showToast("请先选择一个模型", "err");
      if ((state.config?.targets || []).some((r) => r.model === model)) {
        return showToast(`模型 ${model} 已在监控规则中`, "warn");
      }
      const provider = model.includes("/") ? model.split("/")[0] : "";
      const accountScope = $("#new-rule-scope").value;
      const accounts =
        accountScope === "selected"
          ? $$("#new-rule-accounts input:checked").map((x) => x.value)
          : [];
      if (accountScope === "selected" && accounts.length === 0) {
        return showToast("选择「仅指定账号」时，请至少勾选 1 个账号", "warn");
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
      withButtonLoading($("#btn-add-rule-confirm"), "保存中…", async () => {
        try {
          const res = await api("config", { method: "PUT", body: { targets: nextTargets } });
          state.config = res.config;
          $("#add-rule-form").classList.add("hidden");
          $("#new-rule-allowed").value = "";
          renderRules();
          renderAccounts();
          showToast("监控规则已添加", "ok");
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
      mutateRule(nextTargets, enabled ? "监控规则已启用" : "监控规则已停用");
    });

    $("#rules-list").addEventListener("click", (e) => {
      const delId = e.target.closest?.("[data-rule-del]")?.dataset?.ruleDel;
      if (!delId) return;
      const nextTargets = (state.config?.targets || []).filter((r) => r.id !== delId);
      mutateRule(nextTargets, "规则已删除");
    });

    $("#accounts-list").addEventListener("click", (e) => {
      const retryBtn = e.target.closest?.("[data-retry-boot]");
      if (retryBtn) {
        withButtonLoading(retryBtn, "重试中…", () => loadBootstrap(false));
        return;
      }
      const btn = e.target.closest?.("button");
      if (!btn) return;
      const checkData = btn.dataset?.checkOne;
      const restoreData = btn.dataset?.accRestore;
      const pauseData = btn.dataset?.accPause;
      if (!checkData && !restoreData && !pauseData) return;

      const label = checkData ? "启动中…" : restoreData ? "启用中…" : "暂停中…";
      withButtonLoading(btn, label, async () => {
        try {
          if (checkData) {
            const params = JSON.parse(checkData);
            await api("check-one", { method: "POST", body: params });
            showToast(`已开始检测 ${params.account} (${params.model})`, "ok");
          } else if (restoreData) {
            const params = JSON.parse(restoreData);
            await api("accounts/restore", { method: "POST", body: params });
            showToast(`已恢复启用账号 ${params.account}`, "ok");
            await loadBootstrap(true);
          } else if (pauseData) {
            const params = JSON.parse(pauseData);
            await api("accounts/pause", { method: "POST", body: { ...params, hours: 0 } });
            showToast(`已暂停账号 ${params.account}`, "ok");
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
        return showToast("指定巡检时段的开始小时与结束小时不能相同", "warn");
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
      withButtonLoading($("#btn-save-policy"), "保存中…", async () => {
        try {
          const res = await api("config", { method: "PUT", body });
          state.config = res.config;
          setDirty("policy", false);
          fillPolicyForm();
          await loadBootstrap(true);
          showToast("巡检与熔断策略已保存", "ok");
        } catch (err) {
          showToast(err.message, "err");
        }
      });
    });

    $("#btn-save-notify").addEventListener("click", () => {
      withButtonLoading($("#btn-save-notify"), "保存中…", async () => {
        try {
          const res = await api("config", { method: "PUT", body: { notifications: collectNotifyDraft() } });
          state.config = res.config;
          setDirty("notify", false);
          fillNotifyForm();
          showToast("异常推送配置已保存", "ok");
        } catch (err) {
          showToast(err.message, "err");
        }
      });
    });

    $$("button[data-test-channel]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const channel = btn.dataset.testChannel;
        withButtonLoading(btn, "发送测试中…", async () => {
          try {
            const draft = collectNotifyDraft();
            await api("notify/test", { method: "POST", body: { channel, notifications: draft } });
            if (draft[channel]) draft[channel].enabled = true;
            const res = await api("config", { method: "PUT", body: { notifications: draft } });
            state.config = res.config;
            setDirty("notify", false);
            fillNotifyForm();
            showToast(`测试推送成功，已自动启用并保存（${channel}）`, "ok");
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
      withButtonLoading(btn, "检查更新中…", async () => {
        showToast("正在检查云端最新模型指纹库…");
        try {
          const res = await api("bank/check", { method: "POST", body: { apply: true }, timeoutMs: 45000 });
          if (res.updated) {
            showToast(`模型指纹库已更新（${res.modelCount || 0} 个模型，构建于 ${fmtShortDate(res.builtAt)}）`, "ok");
          } else {
            showToast(`当前已是最新指纹库（${res.modelCount || 0} 个模型，构建于 ${fmtShortDate(res.builtAt)}）`, "ok");
          }
          await loadBootstrap(true);
        } catch (err) {
          showToast(`检查指纹库失败：${err.message}`, "err");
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
      withButtonLoading($("#btn-clear-events"), "清空中…", async () => {
        try {
          await api("events/clear", { method: "POST" });
          showToast("日志已清空");
        } catch (err) {
          showToast(err.message, "err");
        }
      });
    });

    $("#btn-scan-speed").addEventListener("click", () => {
      withButtonLoading($("#btn-scan-speed"), "扫描中…", async () => {
        try {
          const res = await api("speed-watch/scan", { method: "POST" });
          const n = (res.triggered || []).length;
          if (n > 0) {
            showToast(`发现 ${n} 个速度/模型异常，已提前触发指纹精测`, "warn");
          } else if (res.logFound === false) {
            showToast("未找到 Magpie 用量日志文件（usage.jsonl），暂无可扫描数据", "warn");
          } else if (!res.metricsCount) {
            showToast("扫描完成：近 24h 暂无足够的 200 成功请求样本", "ok");
          } else {
            showToast(`扫描完成：已检查 ${res.metricsCount} 个账号/模型维度，近期吐字速度正常`, "ok");
          }
          await loadBootstrap(true);
        } catch (err) {
          showToast(err.message, "err");
        }
      });
    });

    $("#btn-send-digest").addEventListener("click", () => {
      withButtonLoading($("#btn-send-digest"), "发送中…", async () => {
        try {
          const res = await api("digest/send", { method: "POST" });
          const results = Array.isArray(res.notifyResults) ? res.notifyResults : [];
          const okList = results.filter((r) => r.ok);
          const failList = results.filter((r) => !r.ok);
          if (results.length === 0) {
            showToast("已生成简报，但未启用任何推送渠道（请先在「异常推送」启用至少 1 个渠道）", "warn");
          } else if (failList.length === 0) {
            showToast(`每日简报已成功发送至 ${okList.length} 个渠道`, "ok");
          } else if (okList.length > 0) {
            showToast(
              `简报部分成功（${okList.length}/${results.length}），失败：${failList.map((f) => `${f.channel}(${f.error})`).join("；")}`,
              "warn",
            );
          } else {
            showToast(`简报发送失败：${failList.map((f) => `${f.channel}(${f.error})`).join("；")}`, "err");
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
    if (state.config && state.runtime) {
      renderKpis();
      renderRecheckQueue();
    }
  }, 15000);
  loadBootstrap(false);
  connectSSE();
})();
