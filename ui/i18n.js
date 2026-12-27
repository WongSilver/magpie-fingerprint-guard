(() => {
  const ZH_TO_EN = {
    // Topbar & Tabs
    "指纹哨兵": "Fingerprint Guard",
    "立即巡检": "Run Patrol",
    "取消任务": "Cancel",
    "刷新": "Refresh",
    "总览与账号": "Overview",
    "单次校验": "Quick Probe",
    "巡检与熔断策略": "Policy",
    "异常推送": "Alerts",
    "巡检日志": "Events",

    // Overview
    "待二次确认队列": "Pending Recheck Queue",
    "首次检测疑似降智，倒计时结束后将自动定向复测确认。": "Suspected degradation will be automatically rechecked when the countdown finishes.",
    "账号与模型监控状态": "Accounts & Models",
    "各账号及 API 通道的当前健康态、剩余额度与实时吐字速度；已停用账号复测不刷群告警。": "Health status, quota remaining, and live tok/s; manual checks on paused accounts never spam alerts.",
    "正在加载监控状态…": "Loading status…",
    "监控目标规则": "Monitoring Rules",
    "配置定时巡检要监控的模型与账号范围。": "Choose which models and accounts scheduled patrols monitor.",
    "+ 添加监控模型": "+ Add Rule",
    "选择监控模型": "Model",
    "监控账号范围": "Account Scope",
    "该供应商全部启用账号": "All enabled accounts",
    "仅指定账号": "Selected accounts only",
    "等价预测白名单（可选，逗号分隔）": "Allowed prediction aliases (optional, comma-separated)",
    "留空表示严格匹配模型名": "Leave blank for exact model match",
    "勾选要监控的账号": "Select accounts to monitor",
    "保存规则": "Save Rule",
    "取消": "Cancel",
    "正在加载监控目标规则…": "Loading rules…",

    // Quick Probe Tab
    "模型单次校验": "Single-Run Probe",
    "只读 · 不熔断不推送": "Read-Only · No Fuse/Alert",
    "任选模型做一次只读探测，不影响巡检与熔断状态。": "Run a read-only fingerprint check on any model without altering accounts or sending alerts.",
    "开始单次校验": "Run Probe",
    "模型": "Model",
    "账号（可选）": "Account (optional)",
    "自动路由": "Auto route",
    "协议": "Protocol",
    "auto（自动）": "auto (detect)",
    "校验结果": "Probe Result",
    "清除结果": "Clear",
    "选择模型后点击「开始单次校验」。": "Choose a model and click Run Probe.",

    // Policy Tab
    "核心巡检与熔断": "Core Patrol & Circuit Breaker",
    "定时巡检计划": "Scheduled Patrol",
    "按设定周期轮询在线账号；已熔断下线的账号由下方「冷却复测」低频跟踪恢复。": "Periodically checks online accounts; fused accounts are tracked by Cooldown Recheck below.",
    "开启定时巡检": "Enable patrol",
    "巡检周期（分钟）": "Interval (min)",
    "推荐 60 ~ 240 分钟": "Recommended: 60–240 min",
    "目标间延迟（秒）": "Delay between targets (sec)",
    "多账号依次检测的间隔": "Pause between sequential checks",
    "仅工作日（周一至周五）": "Weekdays only (Mon–Fri)",
    "仅在指定时段内巡检": "Active hours only",
    "开始小时（0-23）": "Start hour (0–23)",
    "结束小时（1-24）": "End hour (1–24)",

    "降智判定与二次确认": "Degradation & Two-Step Confirmation",
    "首次疑似降智先复测 1 次，排除偶发误判后再熔断。": "Rechecks suspected degradation once before alerting or fusing.",
    "启用二次确认": "Enable recheck",
    "置信度判定阈值（%）": "Confidence threshold (%)",
    "预测不符且置信度达标时判为降智（默认 85%）": "Flag degraded when mismatch confidence meets threshold (default 85%)",
    "二次确认间隔（分钟）": "Recheck delay (min)",
    "默认 3 分钟后定向复测": "Targeted recheck delay (default 3 min)",

    "自动熔断保护": "Auto Circuit Breaker",
    "二次确认降智后自动停用异常账号，并受保底数量保护。": "Automatically pauses confirmed degraded accounts while preserving minimum active capacity.",
    "开启自动熔断": "Enable auto-fuse",
    "熔断停用时长": "Fuse duration",
    "停用直到手动恢复（推荐）": "Manual restore (recommended)",
    "暂停 1 小时后自动恢复": "Auto-resume after 1h",
    "暂停 24 小时（1 天）后自动恢复": "Auto-resume after 24h (1d)",
    "暂停 72 小时（3 天）后自动恢复": "Auto-resume after 72h (3d)",
    "暂停 168 小时（7 天）后自动恢复": "Auto-resume after 168h (7d)",
    "保底最少保留账号数": "Min active accounts to keep",
    "至少保留几个可用号（默认 1，防全停）": "Alert-only if fewer active accounts would remain (default 1)",
    "重复告警冷却（分钟）": "Alert cooldown (min)",
    "同账号不重复刷屏间隔": "Suppress duplicate alerts for the same account",

    "进阶自动化与指纹库": "Automation & Reference Bank",
    "云端模型指纹库": "Cloud Reference Bank",
    "内置 lmfpd-sdk v0.4.0 · 读取中…": "Built-in lmfpd-sdk v0.4.0 · Loading…",
    "每 24h 自动热更": "Auto-update (24h)",
    "检查更新": "Check Updates",
    "熔断冷却复测": "Cooldown Recheck",
    "开启": "Enabled",
    "对已熔断账号按低频复测指纹，恢复真模型后发通知或自动回池。": "Periodically rechecks fused accounts at low frequency and notifies or restores when recovered.",
    "复测间隔（小时）": "Recheck interval (hours)",
    "恢复后自动回池": "Auto-restore on recovery",
    "测出恢复真模型后自动启用": "Automatically re-enable when genuine model returns",
    "关闭时仅发恢复通知，手动启用": "When off, sends a recovery notice for manual re-enable",
    "速度 / 模型突变预检": "Speed / Model-Drift Pre-Check",
    "立即扫描": "Scan Now",
    "零额度扫描近期吐字速度与响应模型，相对基线骤升时提前触发精测。": "Zero-quota scan of recent tok/s and served models; triggers early probe on spikes or drift.",
    "扫描间隔（分钟）": "Scan interval (min)",
    "速度飙升阈值（%）": "Speed spike threshold (%)",
    "默认 +25%": "Default +25%",
    "近 45 分钟最小样本数": "Min samples (last 45 min)",
    "单账号触发冷却（分钟）": "Per-account trigger cooldown (min)",
    "每日巡检简报": "Daily Digest",
    "发一次日报": "Send Now",
    "每天定时推送 1 条极简简报（近 24h 巡检/熔断统计与最低额度）。": "Sends a concise daily summary of 24h checks, fuses, and lowest quota.",
    "推送时间（北京时间 0-23 点）": "Send hour (0–23, configured TZ)",

    "高级连接与采样设置（通常留空自动发现即可）": "Advanced Connection & Sampling (leave blank to auto-discover)",
    "Magpie 本地网关地址": "Magpie Gateway URL",
    "留空自动发现 (如 http://127.0.0.1:20801)": "Auto-discover if blank (e.g. http://127.0.0.1:20801)",
    "Magpie 网关 Key（可选）": "Magpie Gateway Key (optional)",
    "本机免密访问时留空即可": "Leave blank if local gateway has no key",
    "指纹库自定义源（可选）": "Custom Bank Source (optional)",
    "留空默认 lm.ikale.io + 国内镜像": "Default: lm.ikale.io + China mirror",
    "Magpie Web 管理地址": "Magpie Web Admin URL",
    "留空自动发现 (如 http://127.0.0.1:20800)": "Auto-discover if blank (e.g. http://127.0.0.1:20800)",
    "Magpie Web 密钥": "Magpie Web Key",
    "留空自动继承环境变量 MAGPIE_WEB_KEY": "Auto-reads MAGPIE_WEB_KEY if blank",
    "API 协议": "API Protocol",
    "auto（按模型自动选择）": "auto (by model)",
    "单目标超时（秒）": "Per-target deadline (sec)",
    "采样并发数（推荐 1）": "Sample concurrency (rec. 1)",
    "单样本出错重试次数（0-3）": "Per-sample retries (0–3)",
    "● 有未保存的更改": "● Unsaved changes",
    "修改后点击右侧保存生效": "Click Save to apply changes",
    "保存策略配置": "Save Policy",

    // Notify Tab
    "推送触发事件": "Notification Triggers",
    "确认降智与熔断默认必推，按需勾选其他事件。": "Confirmed degradation and auto-fuse always notify; select additional events below.",
    "二次确认降智 / 自动熔断（必选）": "Confirmed degradation / Auto-fuse (required)",
    "首次疑似降智先发预警": "Initial suspected degradation",
    "复测恢复正常（排除误判）": "Recheck recovered (false alarm cleared)",
    "检测出错 / 超时": "Detection error / timeout",
    "办公群机器人": "Team Chat Bots",
    "钉钉群机器人": "DingTalk Bot",
    "企业微信群机器人": "WeCom Bot",
    "飞书群机器人": "Feishu / Lark Bot",
    "个人与国际渠道": "Personal & Global",
    "Telegram 机器人": "Telegram Bot",
    "Bark（iOS 推送）": "Bark (iOS Push)",
    "通用 Webhook（JSON）": "Generic Webhook (JSON)",
    "未配置": "Not set",
    "已启用": "Active",
    "已配未启用": "Saved (off)",
    "启用": "On",
    "测试并保存": "Test & Save",
    "加签 Secret（可选，推荐开启）": "Signing Secret (optional, recommended)",
    "@指定手机号（可选，逗号分隔）": "@Mobiles (optional, comma-separated)",
    "群内提醒": "Mentions",
    "告警时 @所有人": "@all on alerts",
    "签名校验 Secret（可选）": "Signing Secret (optional)",
    "飞书机器人安全设置里的签名密钥": "Feishu bot signing secret",
    "个人 ID 或群组 -100...": "User ID or group -100...",
    "API 反代地址（可选）": "API Reverse Proxy (optional)",
    "留空默认 https://api.telegram.org": "Default: https://api.telegram.org",
    "Bark 服务器地址": "Bark Server URL",
    "你的 Bark Device Key": "Your Bark Device Key",
    "通知分组（可选）": "Notification Group (optional)",
    "HMAC 签名密钥（可选，Header: X-Guard-Signature-256）": "HMAC Secret (optional, X-Guard-Signature-256)",
    "可选": "Optional",
    "自定义 Headers JSON（可选）": "Custom Headers JSON (optional)",
    '例如 {"Authorization":"Bearer xxx"}': 'e.g. {"Authorization":"Bearer xxx"}',
    "已存密钥脱敏显示，留原掩码不会覆盖": "Saved secrets are masked; leaving •••••••• preserves them",
    "保存推送配置": "Save Alerts",
    "显示/隐藏": "Show / Hide",

    // Events Tab
    "巡检与熔断日志": "Patrol & Circuit-Breaker Log",
    "最近的巡检、复测、熔断与推送记录。": "Recent patrols, rechecks, fuses, and alert deliveries.",
    "全部账号": "All accounts",
    "全部": "All",
    "仅异常 / 熔断": "Alerts / Fuses",
    "清空日志": "Clear Log",
  };

  function detectLang(raw) {
    const s = String(raw || "").toLowerCase();
    if (!s) return "";
    return s.startsWith("zh") ? "zh" : "en";
  }

  let manualLang = "";
  try {
    const saved = localStorage.getItem("fg_lang");
    if (saved === "zh" || saved === "en") manualLang = saved;
  } catch {
    // ignore
  }

  let currentLang =
    manualLang ||
    detectLang(window.__GUARD_BOOT__?.lang) ||
    detectLang(navigator.language) ||
    "zh";

  const origTextMap = new WeakMap();
  const origAttrMap = new WeakMap();

  function translateText(text, lang) {
    if (lang !== "en") return text;
    const trimmed = text.trim();
    if (!trimmed || !Object.hasOwn(ZH_TO_EN, trimmed)) return text;
    const lead = text.slice(0, text.indexOf(trimmed));
    const tail = text.slice(text.indexOf(trimmed) + trimmed.length);
    return `${lead}${ZH_TO_EN[trimmed]}${tail}`;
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
        if (trimmed && Object.hasOwn(ZH_TO_EN, trimmed)) {
          origTextMap.set(node, node.nodeValue);
        }
      }
      if (origTextMap.has(node)) {
        const orig = origTextMap.get(node);
        node.nodeValue = translateText(orig, currentLang);
      }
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
        for (const [attr, orig] of Object.entries(rec)) {
          el.setAttribute(attr, translateText(orig, currentLang));
        }
      }
    }

    const langBtn = document.getElementById("btn-lang");
    if (langBtn) {
      langBtn.textContent = currentLang === "en" ? "中文" : "EN";
      langBtn.title = currentLang === "en" ? "切换到简体中文" : "Switch to English";
    }
  }

  // Lightweight translation helper for backend-originated Chinese event/reason messages in EN mode
  function tx(str) {
    const s = String(str ?? "");
    if (currentLang !== "en" || !s) return s;
    if (Object.hasOwn(ZH_TO_EN, s)) return ZH_TO_EN[s];
    return s
      .replace(/^指纹一致：/, "Matched: ")
      .replace(/^疑似模型替换\/降智：预期\s+(.+?)，实际指纹\s+(.+)$/, "Suspected degradation: expected $1, detected $2")
      .replace(/^巡检正常：/, "Healthy: ")
      .replace(/^确认降智并自动熔断：/, "Confirmed degraded & fused: ")
      .replace(/^确认降智（未停用）：/, "Confirmed degraded (not fused): ")
      .replace(/^首次疑似降智，已排程\s+(.+?)\s+分钟后二次确认：/, "Suspected degraded (recheck in $1m): ")
      .replace(/^复测正常（排除误判）：/, "Recheck healthy (false alarm): ")
      .replace(/^已停用账号复测仍降智（静默，不重复告警）：/, "Paused account still degraded (silent): ")
      .replace(/^已停用账号复测恢复真模型（可手动启用）：/, "Paused account recovered (ready to enable): ")
      .replace(/^冷却复测仍处于降智（继续静置）：/, "Cooldown check still degraded: ")
      .replace(/^冷却复测已恢复真模型：/, "Cooldown check recovered: ")
      .replace(/^冷却复测恢复并已自动启用：/, "Cooldown check recovered & re-enabled: ")
      .replace(/^已恢复启用账号：/, "Account re-enabled: ")
      .replace(/^已手动暂停账号：/, "Account paused: ")
      .replace(/^检测出错（不熔断）：/, "Check error (no fuse): ")
      .replace(/^置信度不足（不熔断）：/, "Low confidence (no fuse): ")
      .replace(/^已发送每日巡检简报$/, "Daily digest sent")
      .replace(/^测试推送成功（(.+)）$/, "Test notification sent ($1)")
      .replace(/^已手动取消本次单次校验$/, "Probe cancelled")
      .replace(/^单次校验正常：/, "Probe matched: ")
      .replace(/^单次校验发现疑似降智：/, "Probe suspected degradation: ")
      .replace(/^单次校验置信度不足：/, "Probe low confidence: ")
      .replace(/^单次校验已取消$/, "Probe cancelled")
      .replace(/^单次校验失败：/, "Probe failed: ")
      .replace(/^巡检已取消/, "Patrol cancelled")
      .replace(/^巡检完成：/, "Patrol finished: ")
      .replace(/^冷却复测完成：/, "Cooldown recheck done: ")
      .replace(/^采样部分失败\s*\(([^)]+?)\s*成功\)：/, "Partial sample failure ($1 ok): ")
      .replace(
        /^该供应商在最近 60 分钟内已有 (\d+) 个账号先后降智.*$/,
        "$1 accounts degraded within 60m — possible shared proxy/IP risk.",
      )
      .replace(/^尚未配置任何启用的监控模型.*$/, "No enabled monitoring rules. Add a model rule on Overview first.")
      .replace(/^已有检测任务正在运行.*$/, "Another check is already running. Wait or cancel it first.");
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
        } catch {
          // ignore
        }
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
