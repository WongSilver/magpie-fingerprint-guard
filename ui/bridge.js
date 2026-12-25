(() => {
  // 兼容 Magpie 插件 iframe 通信协议 (hello / theme / visibility)
  const pending = new Map();
  let seq = 0;
  const themeListeners = [];

  function applyTheme(t) {
    if (!t || typeof t !== "object") return;
    const root = document.documentElement;
    if (t.dark !== undefined) {
      root.dataset.theme = t.dark ? "dark" : "light";
      root.style.colorScheme = t.dark ? "dark" : "light only";
    }
    if (t.lang) root.lang = t.lang;
    root.toggleAttribute("data-magpie-wall", Boolean(t.wall));
    for (const [k, v] of Object.entries(t.tokens || {})) {
      root.style.setProperty("--magpie-" + k, v);
    }
  }

  function callParent(method, params) {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        window.parent.postMessage({ magpie: 1, id, method, params }, "*");
      } catch (err) {
        pending.delete(id);
        reject(err);
      }
    });
  }

  window.addEventListener("message", (e) => {
    if (e.source !== window.parent) return;
    const msg = e.data;
    if (!msg || msg.magpie !== 1) return;
    if (msg.event === "theme") {
      applyTheme(msg.data);
      for (const fn of themeListeners) {
        try {
          fn(msg.data);
        } catch {
          // ignore
        }
      }
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error));
      else p.resolve(msg.result);
    }
  });

  // 独立浏览器打开时跟随系统暗黑模式或 URL 参数
  const boot = window.__GUARD_BOOT__ || {};
  if (boot.theme === "dark" || boot.theme === "light") {
    applyTheme({ dark: boot.theme === "dark", lang: boot.lang || "zh-CN" });
  } else if (window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    applyTheme({ dark: true, lang: boot.lang || "zh-CN" });
  }

  // 在 Magpie iframe 内时立刻发 hello 握手，防止出现 "page didn't answer"
  let ready = Promise.resolve(null);
  if (window.parent && window.parent !== window) {
    ready = callParent("hello")
      .then((res) => {
        if (res) applyTheme(res);
        return res;
      })
      .catch(() => null);
  }

  window.guardBridge = {
    ready,
    onTheme(fn) {
      themeListeners.push(fn);
    },
  };
})();
