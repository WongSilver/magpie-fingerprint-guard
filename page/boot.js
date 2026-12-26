(() => {
  const staticRefresh = document.getElementById('magpie-static-service-refresh');
  if (staticRefresh) {
    window.stop();
    staticRefresh.remove();
  }

  const messages = {
    en: {
      title: 'Fingerprint Guard',
      connecting: 'Connecting to Fingerprint Guard…',
      remote: 'Upgrade Magpie for remote plugin services, or forward port 3489 over SSH.',
      invalidPort: 'Invalid Fingerprint Guard service port.',
      failed: 'Could not connect',
      fallback: 'If the page did not open, copy this address into a browser on this computer:',
      copyAddress: 'Copy address',
      copied: 'Address copied.',
      copyFallback: 'Address selected. Copy it and open it in a browser on this computer.',
    },
    'zh-Hans': {
      title: '指纹哨兵',
      connecting: '正在连接指纹哨兵服务…',
      remote: '请升级 Magpie 以支持远程插件服务，或通过 SSH 转发服务端口到本机。',
      invalidPort: '指纹哨兵服务端口无效。',
      failed: '连接失败',
      fallback: '如果页面未自动打开，请复制此地址到浏览器访问：',
      copyAddress: '复制地址',
      copied: '地址已复制。',
      copyFallback: '已选中地址，请复制后在浏览器中打开。',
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
      copyFallback: '已選取網址，請複製後在瀏覽器中開啟。',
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

  return (async () => {
    const theme = await window.magpie?.ready;
    followLanguage(theme);
    window.magpie?.onTheme?.(followLanguage);

    const config = (await window.magpie?.options?.get?.()) || {};
    const link = document.getElementById('static-service-link');
    document.getElementById('static-fallback').hidden = true;

    let service = window.magpie?.service;
    let localFallback = '';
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
      localFallback = service;
    }

    const url = new URL(service, location.href);
    // Opaque Magpie web frames need the concrete proxy origin in CSP connect-src.
    url.searchParams.set('uiOrigin', url.origin);
    if (theme) {
      url.searchParams.set('theme', theme.dark ? 'dark' : 'light');
      if (theme.lang) url.searchParams.set('lang', String(theme.lang));
    }

    // 避免在沙箱页内 fetch（受 CSP 拦截会导致 7 秒空转等待），直接导航秒开服务页
    if (localFallback) {
      const showFallback = () => {
        status.textContent = text.fallback;
        const field = document.getElementById('service-url');
        const copy = document.getElementById('copy-service-url');
        field.value = localFallback;
        field.onclick = () => field.select();
        copy.textContent = text.copyAddress;
        copy.onclick = async () => {
          try {
            if (!window.navigator?.clipboard?.writeText) throw new Error('no clipboard');
            await window.navigator.clipboard.writeText(localFallback);
            status.textContent = text.copied;
          } catch {
            field.focus();
            field.select();
            status.textContent = text.copyFallback;
          }
        };
        document.getElementById('fallback').hidden = false;
      };
      const retryDelays = [1000, 2000, 4000];
      const connect = (attempt) => {
        location.replace(url.href);
        if (attempt < retryDelays.length) {
          setTimeout(() => connect(attempt + 1), retryDelays[attempt]);
        } else {
          setTimeout(showFallback, 4000);
        }
      };
      connect(0);
    } else {
      location.replace(url.href);
    }
  })().catch((err) => {
    status.textContent = `${text.failed}: ${String(err?.message || err)}`;
  });
})();
