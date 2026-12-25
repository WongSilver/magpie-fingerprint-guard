# Magpie Fingerprint Guard

[简体中文](README.md) · English · [Magpie](https://github.com/yetone/magpie) · [Magpie Fingerprint](https://github.com/KaranocaVe/magpie-fingerprint)

A zero-dependency sidebar page plugin for [Magpie](https://github.com/yetone/magpie) that delegates detection to the installed community **Fingerprint** plugin (`@magpie-community/page-fingerprint`), adding **scheduled patrol, two-step confirmation, alert notifications, and an automatic account circuit breaker**.

---

## Decoupled Design

- **No embedded fingerprint SDK or reference bank**: Communicates with the already-installed `@magpie-community/page-fingerprint` service over loopback HTTP (`http://127.0.0.1:3488` by default).
- **Always up to date**: Updating the upstream Fingerprint plugin for new models and reference banks automatically makes them available here without touching this plugin.
- **Safe fallback**: If the Fingerprint plugin is not installed or stopped, Magpie continues unaffected, patrols are gracefully skipped without false positives, and the UI displays an installation banner.

---

## Features

- **Scheduled Patrol**: Configurable interval, optional weekday/working-hours window, polite queueing when a manual batch is running, and automatic rolling cleanup of older passing jobs (prevents hitting the Fingerprint plugin's 200-job history cap).
- **Two-Step Confirmation**: Flags suspected degradation when predicted model differs and confidence `>= 70%` (configurable), then schedules a targeted recheck after 3 minutes (configurable) before taking action.
- **Concise Alerts**: Built-in DingTalk (with HMAC-SHA256 signing), WeCom, Feishu/Lark (signed interactive card), and Generic JSON Webhook (HMAC header + custom headers), with one-click **Test & Save**.
- **Automatic Circuit Breaker**: Calls Magpie's native `POST /api/login/off` to pause confirmed degraded accounts (indefinitely until manual restore, or timed cooldown `1h / 24h / 72h / 168h`), with a safety floor that keeps at least `N` active accounts (default `1`) online.

---

## Installation

1. Install and enable the community Fingerprint plugin first:
   ```sh
   magpie plugin add @magpie-community/page-fingerprint
   ```
2. Install Fingerprint Guard:
   ```sh
   magpie plugin add github:WongSilver/magpie-fingerprint-guard
   ```
3. Open **Fingerprint Guard** from the Magpie sidebar to configure models, thresholds, and notification channels.

---

## Development & Tests

```sh
bun test
bun src/cli.js
```

## License

[MIT](LICENSE)
