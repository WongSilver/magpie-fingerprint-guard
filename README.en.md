# Magpie Fingerprint Guard

[简体中文](README.md) · English · [Magpie](https://github.com/yetone/magpie) · [Magpie Fingerprint](https://github.com/KaranocaVe/magpie-fingerprint)

A zero-dependency sidebar page plugin for [Magpie](https://github.com/yetone/magpie) that delegates detection to the installed community **Fingerprint** plugin (`@magpie-community/page-fingerprint`), adding **scheduled patrol, two-step confirmation, alert notifications, and an automatic account circuit breaker**.

## Preview

![Overview & Account Health](https://raw.githubusercontent.com/WongSilver/magpie-fingerprint-guard/main/docs/preview-overview.png)

![Notification Channels](https://raw.githubusercontent.com/WongSilver/magpie-fingerprint-guard/main/docs/preview-notify.png)

---

## Decoupled Design

- **No embedded fingerprint SDK or reference bank**: Communicates with the already-installed `@magpie-community/page-fingerprint` service over loopback HTTP (`http://127.0.0.1:3488` by default).
- **Always up to date**: Updating the upstream Fingerprint plugin for new models and reference banks automatically makes them available here without touching this plugin.
- **Safe fallback**: If the Fingerprint plugin is not installed or stopped, Magpie continues unaffected, patrols are gracefully skipped without false positives, and the UI displays an installation banner.

---

## Features

- **Scheduled Patrol & Zero-Cost Speed-Spike Pre-Check**: Configurable patrol interval and working-hours window, polite queueing around manual runs, rolling cleanup of older passing jobs (stays safely under the 200-job history cap), plus background `usage.jsonl` streaming tok/s and model-drift monitoring that triggers immediate fingerprint verification when speed spikes (e.g. `+25%`).
- **Two-Step Confirmation & Proxy/IP Risk Alert**: Flags suspected degradation when predicted model differs and confidence `>= 70%`, schedules a targeted recheck after 3 minutes before taking action, and flags potential shared proxy/IP risk when 2+ accounts under the same provider degrade concurrently.
- **7 Notification Channels & Daily Digest**: Built-in DingTalk (HMAC-SHA256), WeCom, Feishu/Lark (signed card), Telegram, Discord, Bark (iOS), and Generic JSON Webhook with one-click **Test & Save**, concise 4-line alerts, account quota & live tok/s badges, and optional daily summary digest.
- **Automatic Circuit Breaker & Cooldown Auto-Recheck**: Calls Magpie's native `POST /api/login/off` to pause confirmed degraded accounts with a configurable minimum active-account safety floor (default `1`), and periodically rechecks fused accounts (default every 12h) to notify or optionally auto-restore once genuine model responses return.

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
