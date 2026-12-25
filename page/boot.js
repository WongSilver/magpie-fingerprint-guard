(() => {
  const staticRefresh = document.getElementById('magpie-static-service-refresh');
  if (staticRefresh) {
    window.stop();
    staticRefresh.remove();
  }

  const messages = {
    en: {
      title: 'Fingerprint Guard',
      connecting: 'Connecting to Fingerprint Guard service…',
      remote: 'Please upgrade Magpie to support remote plugin services, or forward port 3489 over SSH.',
      invalidPort: 'Invalid Fingerprint Guard service port.',
      failed: 'Could not connect',
      fallback: 'If the page does not open, open this address in your browser:',
      copyAddress: 'Copy address',
      copied: 'Address copied.',
    },
    'zh-Hans': {
      title: '指纹哨兵',
      connecting: '正在连接指纹哨兵服务…',
      remote: '请升级 Magpie 以支持远程插件服务，或通过 SSH 转发服务端口。',
      invalidPort: '指纹哨兵服务端口无效。',
      failed: '连接失败',
      fallback: '如果页面未自动打开，请复制此地址到浏览器访问：',
      copyAddress: '复制地址',
      copied: '地址已复制。',
    },
    'zh-Hant': {
      title: '指紋哨兵',
      connecting: '正在連線至指紋哨兵服務…',
      remote: '請升級 Magpie 以支援遠端外掛服務，或透過 SSH 轉送服務連接埠。',
      invalidPort: '指紋哨兵服務連接埠無效。',
      failed: '連線失敗',
      fallback: '如果頁面未自動開啟，請複製此網址到瀏覽器存取：',
      copyAddress: '複製網址',
      copied: '網址已複製。',
    },
  };

  let text = messages['zh-Hans'];
  const status = document.getElementById('status');

  function followLanguage(theme) {
    const language = String(theme?.lang || 'zh-CN').toLowerCase().replaceAll('_', '-');
    const parts = language.split('-');
    const key =
      parts[0] === 'zh'
        ? parts.includes('hant') || (!parts.includes('hans') && parts.some((p) => ['tw', 'hk', 'mo'].includes(p)))
          ? 'zh-Hant'
          : 'zh-Hans'
        : 'en';
    text = messages[key] || messages.en;
    document.documentElement.lang = key === 'en' ? 'en' : key;
    document.title = text.title;
    document.getElementById('title').textContent = text.title;
    status.textContent = text.connecting;
  }

  function showFallback(urlStr, errMsg) {
    status.textContent = errMsg ? `${text.failed}: ${errMsg}` : text.fallback;
    const box = document.getElementById('fallback');
    const input = document.getElementById('service-url');
    const btn = document.getElementById('copy-service-url');
    if (urlStr && box && input) {
      box.hidden = false;
      input.value = urlStr;
      btn.textContent = text.copyAddress;
      btn.onclick = async () => {
        try {
          await navigator.clipboard.writeText(urlStr);
          btn.textContent = text.copied;
        } catch {
          input.select();
        }
      };
    }
  }

  return (async () => {
    const theme = await window.magpie?.ready;
    followLanguage(theme);
    window.magpie?.onTheme?.(followLanguage);

    const config = (await window.magpie?.options?.get?.()) || {};
    const link = document.getElementById('static-service-link');
    document.getElementById('static-fallback').hidden = true;

    let service = window.magpie?.service;
    if (!service) {
      const host = String(location.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
      const local =
        !host ||
        host === 'localhost' ||
        host.endsWith('.localhost') ||
        host === '::1' ||
        /^127\./.test(host);
      if (!local) {
        status.textContent = text.remote;
        return;
      }
      const port = Number(config.port ?? (link ? link.port : 3489));
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(text.invalidPort);
      }
      service = `http://127.0.0.1:${port}/`;
    }

    const url = new URL(service, location.href);
    const origin = location.origin && location.origin !== 'null' ? location.origin : url.origin;
    url.searchParams.set('uiOrigin', origin);
    if (theme?.dark !== undefined) url.searchParams.set('theme', theme.dark ? 'dark' : 'light');
    if (theme?.lang) url.searchParams.set('lang', String(theme.lang));

    const healthUrl = new URL('_guard/health', url);
    let ready = false;
    for (let i = 0; i < 20; i++) {
      try {
        const res = await fetch(healthUrl, { cache: 'no-store' });
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {
        // retry while plugin service boots
      }
      await new Promise((r) => setTimeout(r, 350));
    }

    if (!ready) {
      showFallback(url.toString(), '');
    }
    location.replace(url.toString());
  })().catch((err) => {
    showFallback('', err?.message || String(err));
  });
})();
