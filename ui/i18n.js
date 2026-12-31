(() => {
  const ZH_TO_EN = {
    // Topbar & Tabs
    "指纹哨兵": "Fingerprint Guard",
    "自动守护": "Auto Guard",
    "总开关：关闭后暂停所有后台自动巡检、速度预检、冷却复测与日报": "Master switch: pauses all background patrols, speed watch, cooldown rechecks, and daily digest",
    "立即巡检": "Run Patrol",
    "账号打码": "Mask accounts",
    "刷新": "Refresh",
    "总览": "Overview",
    "单次校验": "Quick Probe",
    "策略": "Policy",
    "推送": "Alerts",
    "日志": "Events",

    // Overview
    "账号与模型": "Accounts & Models",
    "监控规则": "Monitoring Rules",
    "+ 添加模型": "+ Add Rule",
    "监控模型": "Model",
    "账号范围": "Account Scope",
    "全部启用账号": "All enabled accounts",
    "仅指定账号": "Selected accounts only",
    "白名单别名（可选）": "Allowed aliases (optional)",
    "留空严格匹配，逗号分隔": "Leave blank for exact match, comma-separated",
    "勾选账号": "Select accounts",
    "保存规则": "Save Rule",
    "取消": "Cancel",
    "加载中…": "Loading…",
    "搜索账号 / 套餐…": "Search account / plan…",
    "新增监控规则": "Add Monitoring Rule",

    // Quick Probe
    "只读探测任意模型，不影响账号状态与群告警。": "Read-only probe on any model without altering accounts or sending alerts.",
    "只读探测任意模型，支持同题多目标对比与证据导出，不影响账号状态与群告警。": "Read-only probe with shared-challenge compare & JSON evidence export; never modifies accounts or alerts.",
    "+ 加入对比": "+ Compare",
    "+ 全账号": "+ All Accounts",
    "加入同题横向对比列表（最多 8 项）": "Add to shared-challenge compare list (max 8)",
    "将该供应商全部启用账号加入同题对比": "Add all enabled accounts of this provider to compare",
    "开始校验": "Run Probe",
    "模型": "Model",
    "账号（可选）": "Account (optional)",
    "自动路由": "Auto route",
    "协议": "Protocol",
    "auto（自动）": "auto (detect)",
    "请求头预设": "Header Preset",
    "跟随策略设置": "Inherit policy",
    "默认（不伪装）": "Default (none)",
    "自定义请求头": "Custom headers",
    "自定义请求头（每行 \"Key: Value\" 或 JSON）": "Custom headers (one \"Key: Value\" per line or JSON)",
    "额外请求头需在 Magpie 供应商中配置 passHeaders；出于安全限制将自动拦截鉴权与 X-Magpie-* 头": "Extra headers require passHeaders on the Magpie provider; auth & X-Magpie-* headers are blocked",
    "校验结果": "Probe Result",
    "清除": "Clear",
    "选择模型后点击「开始校验」。": "Choose a model and click Run Probe.",

    // Policy
    "快速方案": "Presets",
    "均衡推荐": "Balanced (Rec.)",
    "严格防降智": "Strict Guard",
    "静默省额度": "Quiet / Alert-only",
    "每 2h 巡检 · 85% 阈值 · 二次确认 3m · 自动熔断留 1 号": "Every 2h · 85% threshold · 3m recheck · Auto-fuse (keep 1)",
    "每 1h 巡检 · 80% 阈值 · 二次确认 2m · 速度飙升 20% 触发": "Every 1h · 80% threshold · 2m recheck · 20% speed-spike trigger",
    "每 4h 巡检 · 仅 08:00–22:00 · 90% 阈值 · 只告警不熔断": "Every 4h · 08:00–22:00 only · 90% threshold · Alert only",
    "点选后自动填入下方表单，需点底部「保存策略」生效": "Click a preset to fill the form below; save to apply",
    "定时巡检": "Scheduled Patrol",
    "开启": "On",
    "巡检周期（分钟）": "Interval (min)",
    "目标间延迟（秒）": "Delay between targets (sec)",
    "逐个账号错峰检测，降低同 IP 并发风控": "Staggers checks across accounts to reduce shared-IP risk",
    "仅工作日（周一至周五）": "Weekdays only (Mon–Fri)",
    "仅在指定时段": "Active hours only",
    "开始时间（北京时间）": "Start time (UTC+8)",
    "结束时间（北京时间）": "End time (UTC+8)",
    "总开关暂停": "Guard paused",

    "降智判定与二次确认": "Detection & Confirmation",
    "二次确认": "Recheck",
    "置信度阈值（%）": "Confidence threshold (%)",
    "预测不符且置信度达标时判为降智（默认 85%）": "Flag degraded when mismatch confidence meets threshold (default 85%)",
    "复测间隔（分钟）": "Recheck delay (min)",
    "自动熔断": "Auto Circuit Breaker",
    "熔断后恢复方式": "Recovery after fusing",
    "定时复测，恢复后自动回池（推荐）": "Recheck & auto-enable (rec.)",
    "定时复测，恢复后仅通知": "Recheck & notify only",
    "仅手动恢复": "Manual restore only",
    "到点直接恢复（不复测）": "Resume after timeout (no check)",
    "定期验真，确认恢复真模型后自动启用": "Periodically re-tests and auto-enables once genuine model returns",
    "复测间隔（小时）": "Recheck interval (h)",
    "仍处于降智则继续停用，下周期再测": "Stays paused if still degraded; retries next cycle",
    "暂停时长": "Pause duration",
    "暂停 1 小时": "Pause 1h",
    "暂停 24 小时": "Pause 24h",
    "暂停 3 天": "Pause 3 days",
    "暂停 7 天": "Pause 7 days",
    "到点直接放回池中，不校验指纹": "Magpie resumes automatically after timeout without re-checking",
    "保底保留账号数": "Min active accounts",
    "至少 1 个，Magpie 不可全停": "At least 1 (Magpie cannot pause all)",
    "告警冷却（分钟）": "Alert cooldown (min)",
    "账号凭证失效（401 / 掉线）时自动停用（仍守保底数）": "Auto-pause account on 401 / revoked auth (keeps min active)",

    "进阶自动化": "Automation",
    "云端指纹库": "Cloud Reference Bank",
    "lmfpd-sdk v0.4.0 · 读取中…": "lmfpd-sdk v0.4.0 · Loading…",
    "自动热更": "Auto-update",
    "检查更新": "Check",
    "速度 / 模型突变预检": "Speed / Drift Pre-Check",
    "每 20m · ≥25%": "Every 20m · ≥25%",
    "扫描": "Scan",
    "扫描间隔（分钟）": "Scan interval (min)",
    "速度飙升阈值（%）": "Speed spike threshold (%)",
    "近 45 分钟最小样本数": "Min samples (last 45m)",
    "单账号触发冷却（分钟）": "Trigger cooldown (min)",
    "每日巡检简报": "Daily Digest",
    "每天 09:00": "Daily 09:00",
    "发日报": "Send",
    "推送时间（北京时间）": "Send time (UTC+8)",

    "高级连接与采样设置": "Advanced Connection & Sampling",
    "Magpie 网关地址": "Magpie Gateway URL",
    "留空自动发现": "Auto-discover if blank",
    "网关 Key（可选）": "Gateway Key (optional)",
    "免密留空": "Blank if none",
    "指纹库自定义源（可选）": "Custom Bank Source (optional)",
    "默认 lm.ikale.io": "Default: lm.ikale.io",
    "Magpie Web 地址": "Magpie Web URL",
    "Magpie Web 密钥": "Magpie Web Key",
    "留空自动读取": "Auto-read if blank",
    "API 协议": "API Protocol",
    "单目标超时（秒）": "Per-target timeout (s)",
    "采样并发数": "Sample concurrency",
    "单样本重试（0-3）": "Sample retries (0–3)",
    "客户端请求头预设": "Client Header Preset",
    "还原特定客户端流量，排查中转站按 UA 区别对待": "Emulates client headers to catch UA-based model substitution",
    "额外请求头需在 Magpie 供应商中开启 passHeaders": "Extra headers require passHeaders enabled on the Magpie provider",
    "● 有未保存更改": "● Unsaved changes",
    "修改后保存生效（Ctrl+S）": "Save to apply (Ctrl+S)",
    "放弃修改": "Discard",
    "保存策略": "Save Policy",

    // Alerts
    "触发事件": "Alert Triggers",
    "同轮巡检多个账号异常会自动合并成 1 条消息推送，避免刷屏。": "Multiple anomalies in the same patrol automatically merge into 1 concise alert.",
    "确认降智": "Confirmed degradation",
    "账号掉线 / 凭证失效": "Account signed out / auth invalid",
    "首次疑似降智": "Initial suspected degradation",
    "复测恢复正常": "Recheck recovered",
    "检测出错 / 超时": "Check error / timeout",
    "推送渠道": "Channels",
    "钉钉": "DingTalk",
    "企业微信": "WeCom",
    "飞书": "Feishu / Lark",
    "通用 Webhook": "Generic Webhook",
    "未配置": "Not set",
    "已启用": "Active",
    "已配未启用": "Saved (off)",
    "启用": "On",
    "测试并保存": "Test & Save",
    "加签 Secret（可选）": "Signing Secret (optional)",
    "@手机号（可选，逗号分隔）": "@Mobiles (optional, comma-separated)",
    "群内提醒": "Mentions",
    "告警时 @所有人": "@all on alerts",
    "签名 Secret（可选）": "Signing Secret (optional)",
    "可选": "Optional",
    "用户 ID 或群组 -100...": "User ID or group -100...",
    "API 反代（可选）": "API Proxy (optional)",
    "默认 https://api.telegram.org": "Default: https://api.telegram.org",
    "服务器地址": "Server URL",
    "分组（可选）": "Group (optional)",
    "HMAC Secret（可选）": "HMAC Secret (optional)",
    "自定义 Headers JSON（可选）": "Custom Headers JSON (optional)",
    "已存密钥脱敏显示，留原掩码不会覆盖（Ctrl+S）": "Saved secrets stay masked; Ctrl+S to save",
    "保存推送": "Save Alerts",
    "显示/隐藏": "Show / Hide",

    // Events
    "巡检日志": "Event Log",
    "搜索账号 / 模型 / 详情…": "Search account / model / detail…",
    "全部账号": "All accounts",
    "全部": "All",
    "仅异常": "Alerts",
    "清空": "Clear",
    "加载更多": "Load more",

    // Detail modal
    "检测详情": "Check Details",
    "← → 切题 · Esc 关闭": "← → samples · Esc close",
    "关闭": "Close",
  };

  function detectLang(raw) {
    const s = String(raw || "").toLowerCase();
    return s ? (s.startsWith("zh") ? "zh" : "en") : "";
  }

  let manualLang = "";
  try {
    const saved = localStorage.getItem("fg_lang");
    if (saved === "zh" || saved === "en") manualLang = saved;
  } catch {}

  let currentLang = manualLang || detectLang(window.__GUARD_BOOT__?.lang) || detectLang(navigator.language) || "zh";

  const origTextMap = new WeakMap();
  const origAttrMap = new WeakMap();

  function translateText(text, lang) {
    if (lang !== "en") return text;
    const trimmed = text.trim();
    if (!trimmed || !Object.hasOwn(ZH_TO_EN, trimmed)) return text;
    const idx = text.indexOf(trimmed);
    return `${text.slice(0, idx)}${ZH_TO_EN[trimmed]}${text.slice(idx + trimmed.length)}`;
  }

  function applyDom(root = document.getElementById("app")) {
    document.documentElement.lang = currentLang === "en" ? "en" : "zh-CN";
    document.title = currentLang === "en" ? "Magpie · Fingerprint Guard" : "Magpie · 指纹哨兵";
    if (!root) return;

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (!origTextMap.has(node)) {
        const trimmed = node.nodeValue?.trim() || "";
        if (trimmed && Object.hasOwn(ZH_TO_EN, trimmed)) origTextMap.set(node, node.nodeValue);
      }
      if (origTextMap.has(node)) node.nodeValue = translateText(origTextMap.get(node), currentLang);
    }

    for (const el of root.querySelectorAll("[placeholder], [title]")) {
      let rec = origAttrMap.get(el);
      if (!rec) {
        rec = {};
        for (const attr of ["placeholder", "title"]) {
          const v = el.getAttribute(attr);
          if (v && Object.hasOwn(ZH_TO_EN, v.trim())) rec[attr] = v;
        }
        if (Object.keys(rec).length) origAttrMap.set(el, rec);
      }
      if (rec) {
        for (const [attr, orig] of Object.entries(rec)) el.setAttribute(attr, translateText(orig, currentLang));
      }
    }

    const langBtn = document.getElementById("btn-lang");
    if (langBtn) {
      langBtn.textContent = currentLang === "en" ? "中文" : "EN";
      langBtn.title = currentLang === "en" ? "切换到简体中文" : "Switch to English";
    }
  }

  function tx(str) {
    const s = String(str ?? "");
    if (currentLang !== "en" || !s) return s;
    if (Object.hasOwn(ZH_TO_EN, s)) return ZH_TO_EN[s];
    return s
      .replace(/^指纹一致：/, "Matched: ")
      .replace(/^疑似模型替换\/降智：预期\s+(.+?)，实际指纹\s+([^；]+)/, "Suspected degradation: expected $1, detected $2")
      .replace(/^预测为\s+(.+?)，但置信度\s+(.+?)\s+低于阈值\s+(.+?)，暂不判定降智/, "Predicted $1, but confidence $2 is below $3 threshold (not flagged)")
      .replace(/^指纹未能给出有效评分\s*\(([^)]+)\)/, "Fingerprint unscored ($1)")
      .replace(/^检测未完成\s*\(([^)]+)\)/, "Check incomplete ($1)")
      .replace(/（已有样本偏向\s+([^）]+)）/g, " (partial samples lean $1)")
      .replace(/^巡检正常：/, "Healthy: ")
      .replace(/^确认降智并自动熔断：/, "Confirmed degraded & fused: ")
      .replace(/^确认降智：/, "Confirmed degraded: ")
      .replace(/^首次疑似降智，已排程\s+(.+?)\s+分钟后二次确认：/, "Suspected degraded (recheck in $1m): ")
      .replace(/^复测正常（排除误判）：/, "Recheck healthy (false alarm): ")
      .replace(/^已停用账号复测仍降智（静默，不重复告警）：/, "Paused account still degraded (silent): ")
      .replace(/^已停用账号复测恢复真模型（可手动启用）：/, "Paused account recovered (ready to enable): ")
      .replace(/^已降智账号复测仍降智（静默，不重复告警）：/, "Degraded account still degraded (silent): ")
      .replace(/^已降智账号复测恢复真模型：/, "Degraded account recovered: ")
      .replace(/^账号重登后自动验证恢复正常：/, "Account re-authenticated & verified healthy: ")
      .replace(/^冷却复测仍处于降智（继续静置）：/, "Cooldown check still degraded: ")
      .replace(/^冷却复测采样出错（下周期再试）：/, "Cooldown check error: ")
      .replace(/^冷却复测已恢复真模型：/, "Cooldown check recovered: ")
      .replace(/^冷却复测恢复并已自动启用：/, "Cooldown check recovered & re-enabled: ")
      .replace(/^已恢复启用账号：/, "Account re-enabled: ")
      .replace(/^已手动暂停账号：/, "Account paused: ")
      .replace(/^跳过检测（已达额度上限）：/, "Check skipped (usage cap reached): ")
      .replace(/^路由漂移（未命中目标通道，不熔断）：/, "Route drift (no fuse): ")
      .replace(/^冷却复测路由漂移（未命中目标通道）：/, "Cooldown route drift: ")
      .replace(/^路由漂移：请求\s+(.+?)\s+实际路由至\s+(.+?)，未纳入评分/, "Route drift: requested $1, routed to $2 (unscored)")
      .replace(/^账号凭证失效并已自动停用（需重登）：/, "Auth invalid & auto-paused (re-login required): ")
      .replace(/^账号凭证失效（需重新登录）：/, "Auth invalid (re-login required): ")
      .replace(/^冷却复测发现账号凭证失效（需重新登录）：/, "Cooldown check auth invalid (re-login required): ")
      .replace(/^单次校验发现凭证失效：/, "Probe auth invalid: ")
      .replace(/^单次校验路由漂移：/, "Probe route drift: ")
      .replace(/^同题对比完成（(\d+) 项）：一致 (\d+) · 疑似降智 (\d+)(?: · 异常 (\d+))?$/, (_, n, ok, d, f) =>
        `Shared compare done (${n}): Match ${ok} · Degraded ${d}${f ? ` · Failed ${f}` : ""}`,
      )
      .replace(/^已重测 (\d+) 个失败项（成功恢复 (\d+) 项）$/, "Retried $1 failed item(s) ($2 recovered)")
      .replace(/^已取消重测失败项$/, "Retry failed items cancelled")
      .replace(/^已取消同题对比（已完成 (\d+\/\d+)）$/, "Shared compare cancelled ($1 done)")
      .replace(/^巡检完成（共 (\d+) 项）：正常 (\d+) · 疑似 (\d+) · 降智 (\d+)(?: · 失效 (\d+))?(?: · 漂移 (\d+))?(?: · 跳过 (\d+))?(?: · 静置跳过 (\d+))?(?: · 出错 (\d+))?$/, (_, t, ok, s1, d, ai, dr, sk, sr, e) =>
        `Patrol done (${t}): OK ${ok} · Suspect ${s1} · Degraded ${d}${ai ? ` · Auth ${ai}` : ""}${dr ? ` · Drift ${dr}` : ""}${sk ? ` · Skipped ${sk}` : ""}${sr ? ` · Resting ${sr}` : ""}${e ? ` · Err ${e}` : ""}`,
      )
      .replace(/账号凭证已失效，请前往 Magpie 重新登录或更新密钥/g, "Account credentials invalidated — please sign in again in Magpie")
      .replace(/凭证失效已停用，重新登录后手动恢复/g, "paused on auth error; auto-verifies after re-login")
      .replace(/凭证失效已停用，重登录后将自动验证恢复/g, "paused on auth error; auto-verifies after re-login")
      .replace(/^检测出错（不熔断）：/, "Check error (no fuse): ")
      .replace(/^置信度不足（不熔断）：/, "Low confidence (no fuse): ")
      .replace(/^已发送每日巡检简报$/, "Daily digest sent")
      .replace(/^定时巡检跳过（不在工作时段内）$/, "Scheduled patrol skipped (outside active window)")
      .replace(/^巡检跳过：Magpie 本地网关未就绪$/, "Patrol skipped: Magpie local gateway offline")
      .replace(/^模型指纹库已更新（(.+?) 个模型）$/, "Reference bank updated ($1 models)")
      .replace(/^构建时间：(.+?)\s*·\s*来源：(.+)$/, "Built $1 · Source $2")
      .replace(/^速度\/模型异常，提前触发指纹精测：/, "Speed/model anomaly triggered probe: ")
      .replace(/^近期\s+(\d+)\s+次请求的后端实际模型漂移为\s+(.+)$/, "Served model drifted to $2 across $1 recent requests")
      .replace(/^近期吐字速度\s+([\d.]+)\s+tok\/s（较(自身 24h 基线|同池账号基线)\s+([\d.]+)\s+tok\/s\s+飙升\s+\+([\d.]+)%\s*>=\s*([\d.]+)%）$/, (_, cur, src, base, pct, thr) =>
        `Recent speed ${cur} tok/s (+${pct}% >= ${thr}% vs ${src === "自身 24h 基线" ? "own 24h baseline" : "peer baseline"} ${base} tok/s)`,
      )
      .replace(/^测试推送成功（(.+)）$/, "Test sent ($1)")
      .replace(/^已手动取消本次单次校验$/, "Probe cancelled")
      .replace(/^单次校验完成：(.+?)\s*→\s*指纹一致\s*/, "Probe matched ($1): ")
      .replace(/^单次校验完成：(.+?)\s*→\s*疑似降智\s*/, "Probe degraded ($1): ")
      .replace(/^单次校验完成：(.+?)\s*→\s*置信度不足$/, "Probe uncertain ($1)")
      .replace(/^已取消单次校验：/, "Probe cancelled: ")
      .replace(/^单次校验出错：/, "Probe error: ")
      .replace(/^巡检任务已取消$/, "Patrol cancelled")
      .replace(/^已取消二次确认：/, "Recheck cancelled: ")
      .replace(/^已取消检测：/, "Check cancelled: ")
      .replace(/^检测正常：/, "Healthy: ")
      .replace(/^疑似降智：(.+?)，已排程二次确认$/, "Suspected degraded: $1 — recheck scheduled")
      .replace(/^疑似降智：/, "Suspected degraded: ")
      .replace(/^检测出错：/, "Check error: ")
      .replace(/^二次确认恢复正常（排除误判）：/, "Recheck healthy (false alarm): ")
      .replace(/^二次确认降智：/, "Recheck confirmed degraded: ")
      .replace(/^采样部分失败\s*\(([^)]+?)\s*成功\)：/, "Partial sample failure ($1 ok): ")
      .replace(/已自动熔断停用账号\s+(\S+)（停用直到手动恢复，池内仍保留\s+(\d+)\s+个正常可用账号）/g, "Auto-fused $1 (manual restore, $2 active left)")
      .replace(/已自动熔断停用账号\s+(\S+)（停用\s+(\d+)\s+小时后(?:自动|直接)恢复，池内仍保留\s+(\d+)\s+个正常可用账号）/g, "Auto-fused $1 (auto-resume in $2h, $3 active left)")
      .replace(/已自动熔断停用账号\s+(\S+)（已停用，每\s+(\d+)h\s+复测恢复后自动回池，池内仍保留\s+(\d+)\s+个正常可用账号）/g, "Auto-fused $1 (auto-enable on $2h check, $3 active left)")
      .replace(/已自动熔断停用账号\s+(\S+)（已停用，每\s+(\d+)h\s+复测恢复后通知，池内仍保留\s+(\d+)\s+个正常可用账号）/g, "Auto-fused $1 (notify on $2h check, $3 active left)")
      .replace(/已自动熔断停用账号\s+(\S+)/g, "Auto-fused $1")
      .replace(/自动熔断未开启（仅告警）/g, "Auto-fuse disabled (alert only)")
      .replace(/非订阅账号目标，不支持账号级熔断/g, "API target — account-level fusing N/A")
      .replace(/该账号已处于停用\/暂停状态，无需重复熔断/g, "Account already paused — skipped fusing")
      .replace(/⚠️\s*触发保底保护：停用后剩余可用账号仅\s+(\d+)\s+个（低于保底阈值\s+(\d+)\s+个），已跳过停用，请及时补号或手动处理/g, "⚠️ Floor protection: only $1 active would remain (min $2); skipped disabling")
      .replace(/自动熔断调用失败：/g, "Auto-fuse failed: ")
      .replace(/同组\s+(\d+)\s+号并发降智，请排查代理/g, "$1 accounts degraded concurrently — check proxy/IP")
      .replace(/可前往面板恢复启用/g, "ready to re-enable in dashboard")
      .replace(/已自动重新启用/g, "auto re-enabled")
      .replace(/自动启用失败，请手动恢复/g, "auto re-enable failed; please enable manually")
      .replace(/已调用 Magpie 重新启用该账号，下次巡检将重新纳入监控。/g, "Re-enabled in Magpie; included in next patrol.")
      .replace(/^暂停直到手动恢复$/, "Paused until manual restore")
      .replace(/^暂停\s+(\d+)\s+小时$/, "Paused for $1h")
      .replace(/。未触发任何熔断。/g, ". No accounts fused.")
      .replace(/；/g, "; ")
      .replace(/^当前已有任务正在执行中.*$/, "Another check is already running.")
      .replace(/^请先在「监控规则」中添加并启用至少 1 条监控模型$/, "Add and enable at least 1 monitoring rule first.")
      .replace(/^当前监控规则下暂无可用在线账号.*$/, "No active accounts with remaining quota to patrol.")
      .replace(/^保底保留账号数至少为 1.*$/, "Min active accounts must be at least 1 (Magpie requires >=1 enabled account).")
      .replace(/^Magpie 限制：(\S+) 是当前唯一启用中的账号，无法单独暂停.*$/, "Magpie requires at least 1 active account: cannot pause $1 alone (disable the provider in Magpie Providers, or enable another account first).")
      .replace(/^未找到该次检测的题目与回复详情.*$/, "Prompt & response details are unavailable for this check (recorded by an older version or pruned).");
  }

  window.guardI18n = {
    getLang: () => currentLang,
    isEn: () => currentLang === "en",
    t: (zh, en) => (currentLang === "en" ? en : zh),
    tx,
    applyDom,
    setLang(lang, { manual = true } = {}) {
      const next = detectLang(lang) || "zh";
      if (manual) {
        manualLang = next;
        try {
          localStorage.setItem("fg_lang", next);
        } catch {}
      } else if (manualLang) {
        return false;
      }
      if (next === currentLang) return false;
      currentLang = next;
      applyDom();
      return true;
    },
  };
})();
