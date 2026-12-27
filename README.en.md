# Magpie Fingerprint Guard

[简体中文](README.md) · English · [Magpie](https://github.com/yetone/magpie) · [lm-detector / Dubias](https://github.com/Ikaleio/dubias)

A **standalone, zero-external-plugin** sidebar page plugin for [Magpie](https://github.com/yetone/magpie) with a built-in MIT [`lmfpd-sdk`](https://github.com/Ikaleio/dubias) (v0.4.0) fingerprint engine and automatic daily cloud reference-bank updates. Provides **scheduled patrol, speed-spike pre-check, two-step confirmation, 7-channel alerts, automatic account circuit breaking, and cooldown auto-recheck**.

## Preview

![Overview & Account Health](https://raw.githubusercontent.com/WongSilver/magpie-fingerprint-guard/main/docs/preview-overview.png)

![Notification Channels](https://raw.githubusercontent.com/WongSilver/magpie-fingerprint-guard/main/docs/preview-notify.png)

---

## Standalone Design & Automatic New-Model Support

- **Single-plugin install**: No companion fingerprint plugin required; no 200-job history cap or manual-run lock conflicts.
- **Automatic cloud reference-bank updates**: Bundles MIT `lmfpd-sdk@0.4.0` (zero runtime dependencies) and checks upstream [`Ikaleio/dubias`](https://github.com/Ikaleio/dubias) data (`https://lm.ikale.io/data/` with automatic fallback to `https://cdn.jsdmirror.com/npm/lmfpd-data@latest/`) every 24 hours with SHA-256 verification and atomic swap. Newly released LLMs are supported automatically without upgrading the plugin.
- **Surgical per-sample retries**: Probes subscription accounts directly via Magpie's native `X-Magpie-Account` and `X-Magpie-Session` headers; transient proxy `502 EOF` or upstream overload errors retry only the failed challenge instead of wasting a full round.

---

## Features

- **Scheduled Patrol & Zero-Cost Speed-Spike Pre-Check**: Configurable patrol interval and working-hours window, plus background `usage.jsonl` streaming tok/s and model-drift monitoring that triggers immediate fingerprint verification when speed spikes (e.g. `+25%`).
- **Two-Step Confirmation & Proxy/IP Risk Alert**: Flags suspected degradation when predicted model differs and confidence `>= 85%`, persists and schedules a targeted recheck after 3 minutes before taking action, and flags potential shared proxy/IP risk when 2+ accounts under the same provider degrade concurrently.
- **7 Notification Channels & Daily Digest**: Built-in DingTalk (HMAC-SHA256), WeCom, Feishu/Lark (signed card), Telegram, Discord, Bark (iOS), and Generic JSON Webhook with one-click **Test & Save**, concise 4-line alerts, account quota & live tok/s badges, and optional daily summary digest.
- **Automatic Circuit Breaker & Cooldown Auto-Recheck**: Calls Magpie's native `POST /api/login/off` to pause confirmed degraded accounts with a configurable minimum active-account safety floor (default `1`), and periodically rechecks fused accounts (default every 12h) to notify or optionally auto-restore once genuine model responses return.
- **Dedicated Single-Run Probe Tab**: Standalone read-only probe tab to inspect any Magpie model (optionally pinned to a specific account) with Top-3 candidate bars, per-sample timing, remembered selections, and persisted history of the last 10 runs for quick comparison—without fusing, rechecking, or sending group alerts.
- **API Relay Support, Provider Menu Shortcut & Bilingual UI**: Displays health and manual check controls for both subscription pools and API relays, filters logs by account, adds a **Fingerprint Guard** shortcut directly inside Magpie's provider menu to jump to Quick Probe, and supports auto-following **English / 简体中文** UI with a topbar toggle.

---

## Installation

No companion plugins required (requires Magpie with `page.service` and Bun 1.4.4+):

```sh
magpie plugin add github:WongSilver/magpie-fingerprint-guard
```

Open **Fingerprint Guard** from the Magpie sidebar to configure models, thresholds, and notification channels.

---

## Development & Tests

```sh
bun test
bun src/cli.js
bun run update:sdk --check   # Check upstream lmfpd-sdk updates (omit --check to sync)
```

## Credits & License

- Built-in fingerprint engine and cloud reference data powered by [Ikaleio/dubias](https://github.com/Ikaleio/dubias) (`lmfpd-sdk`, MIT License). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- Licensed under [MIT](LICENSE).
