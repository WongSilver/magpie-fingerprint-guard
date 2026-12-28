(() => {
  const pending = new Map();
  let seq = 0;

  const langListeners = [];
  const actionListeners = [];
  const maskListeners = [];

  function applyTheme(t) {
    if (!t || typeof t !== "object") return;
    const root = document.documentElement;
    if (t.dark !== undefined) {
      root.dataset.theme = t.dark ? "dark" : "light";
      root.style.colorScheme = t.dark ? "dark" : "light only";
    }
    if (t.lang) {
      root.lang = t.lang;
      for (const fn of langListeners) fn(String(t.lang));
    }
    if (typeof t.maskAccounts === "boolean" || typeof t.maskEmails === "boolean") {
      const m = typeof t.maskAccounts === "boolean" ? t.maskAccounts : t.maskEmails;
      for (const fn of maskListeners) fn(m);
    }
    root.toggleAttribute("data-magpie-wall", Boolean(t.wall));
    for (const [k, v] of Object.entries(t.tokens || {})) {
      root.style.setProperty("--magpie-" + k, v);
    }
  }

  function callParent(method, params, timeoutMs = 400) {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) reject(new Error("parent bridge timeout"));
      }, timeoutMs);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      try {
        window.parent.postMessage({ magpie: 1, id, method, params }, "*");
      } catch (err) {
        clearTimeout(timer);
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
      return;
    }
    if (msg.event === "action" && msg.data) {
      for (const fn of actionListeners) fn(msg.data);
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error));
      else p.resolve(msg.result);
    }
  });

  const boot = window.__GUARD_BOOT__ || {};
  if (boot.theme === "dark" || boot.theme === "light") {
    applyTheme({ dark: boot.theme === "dark", lang: boot.lang || "zh-CN", wall: Boolean(boot.wall) });
  } else if (window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    applyTheme({ dark: true, lang: boot.lang || "zh-CN", wall: Boolean(boot.wall) });
  } else if (boot.wall) {
    applyTheme({ wall: true });
  }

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
    onLang: (fn) => langListeners.push(fn),
    onAction: (fn) => actionListeners.push(fn),
    onMask: (fn) => maskListeners.push(fn),
  };
})();
