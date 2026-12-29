(() => {
  const tr = (zh, en) => (window.guardI18n?.isEn() ? en : zh);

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

  function esc(str) {
    return String(str ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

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

  function fmtTime(iso) {
    if (!iso) return "-";
    try {
      return new Date(iso).toLocaleString(tr("zh-CN", "en-US"), { hour12: false });
    } catch {
      return String(iso);
    }
  }

  function fmtShortDate(iso) {
    if (!iso) return "";
    const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? `${m[2]}-${m[3]}` : String(iso).slice(0, 10);
  }

  function fmtShortDateTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return "";
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function fmtAgo(iso) {
    if (!iso) return "-";
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return "-";
    const elapsedSec = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (elapsedSec < 60) return tr("刚刚", "just now");
    const min = Math.round(elapsedSec / 60);
    if (min < 60) return tr(`${min} 分钟前`, `${min}m ago`);
    const hr = min / 60;
    if (hr < 24) return tr(`${hr.toFixed(1).replace(/\.0$/, "")} 小时前`, `${hr.toFixed(1).replace(/\.0$/, "")}h ago`);
    const days = Math.round(hr / 24);
    return tr(`${days} 天前`, `${days}d ago`);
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
    const totalHours = min / 60;
    if (totalHours >= 24) {
      const days = Math.floor(totalHours / 24);
      const remH = Math.round(totalHours - days * 24);
      if (remH === 0 || remH === 24) {
        const d = remH === 24 ? days + 1 : days;
        return tr(`${d} 天后`, `in ${d}d`);
      }
      return tr(`${days} 天 ${remH} 小时后`, `in ${days}d ${remH}h`);
    }
    const hr = totalHours.toFixed(1).replace(/\.0$/, "");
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

  function fmtIntervalHuman(minutes) {
    const n = Number(minutes);
    if (!Number.isFinite(n) || n <= 0) return "";
    if (n < 60) return tr(`每 ${Math.round(n)} 分钟`, `Every ${Math.round(n)}m`);
    if (n % 1440 === 0) {
      const d = n / 1440;
      return tr(`每 ${d} 天`, `Every ${d}d`);
    }
    const h = Number((n / 60).toFixed(1));
    return tr(`每 ${h} 小时`, `Every ${h}h`);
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

  function getVerdictMeta(verdict) {
    const map = {
      ok: { cls: "ok", text: tr("指纹一致", "Match") },
      degraded: { cls: "bad", text: tr("疑似降智", "Degraded") },
      auth_invalid: { cls: "bad", text: tr("凭证失效", "Auth invalid") },
      route_drift: { cls: "warn", text: tr("路由漂移", "Route drift") },
      uncertain: { cls: "warn", text: tr("置信度不足", "Uncertain") },
      cancelled: { cls: "muted", text: tr("已取消", "Cancelled") },
      error: { cls: "warn", text: tr("采样出错", "Error") },
    };
    return map[verdict] || map.error;
  }

  function downloadJsonFile(filename, data) {
    const json = JSON.stringify(data, null, 2);
    const blob = new Blob([json + "\n"], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function getSampleStateMeta(sampleState) {
    const map = {
      complete: { cls: "ok", text: tr("完成", "OK") },
      truncated: { cls: "warn", text: tr("截断", "Truncated") },
      failed: { cls: "bad", text: tr("失败", "Failed") },
      cancelled: { cls: "muted", text: tr("取消", "Cancelled") },
      queued: { cls: "muted", text: tr("未执行", "Queued") },
    };
    return map[sampleState] || { cls: "muted", text: sampleState || "-" };
  }

  function renderTopCandidatesBars(topCandidates, verdict) {
    if (!Array.isArray(topCandidates) || topCandidates.length === 0) return "";
    return `<div class="probe-bars">
      ${topCandidates
        .map((c, i) => {
          const pct = Math.max(0, Math.min(100, Number(c.probability || 0) * 100));
          const barCls = i === 0 ? (verdict === "degraded" ? " bad" : "") : " muted";
          return `
            <div class="probe-bar-row">
              <span class="mono" title="${esc(c.displayName || c.model)}">#${i + 1} ${esc(c.displayName || c.model)}</span>
              <div class="probe-bar-track"><div class="probe-bar-fill${barCls}" style="width:${pct.toFixed(1)}%"></div></div>
              <span class="probe-bar-pct">${pct.toFixed(1)}%</span>
            </div>
          `;
        })
        .join("")}
    </div>`;
  }

  function formatWindowLabel(name) {
    if (name === "7 days") return "7d";
    if (name === "5 hours") return "5h";
    return name || tr("额度", "quota");
  }

  // Two-step inline button confirmation: first click arms button for 3.5s, second click proceeds.
  const confirmTimers = new WeakMap();

  function requireInlineConfirm(btn, confirmText, timeoutMs = 3500) {
    if (!btn) return true;
    if (btn.dataset.confirmArmed === "1") {
      clearTimeout(confirmTimers.get(btn));
      confirmTimers.delete(btn);
      const orig = btn.dataset.confirmOrigText;
      delete btn.dataset.confirmArmed;
      delete btn.dataset.confirmOrigText;
      btn.classList.remove("is-confirming");
      if (orig !== undefined) btn.textContent = orig;
      return true;
    }

    btn.dataset.confirmArmed = "1";
    btn.dataset.confirmOrigText = btn.textContent;
    btn.textContent = confirmText;
    btn.classList.add("is-confirming");
    const timer = setTimeout(() => {
      if (btn.dataset.confirmArmed === "1") {
        const orig = btn.dataset.confirmOrigText;
        delete btn.dataset.confirmArmed;
        delete btn.dataset.confirmOrigText;
        btn.classList.remove("is-confirming");
        if (orig !== undefined) btn.textContent = orig;
      }
      confirmTimers.delete(btn);
    }, timeoutMs);
    confirmTimers.set(btn, timer);
    return false;
  }

  window.guardUtils = {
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
  };
})();
