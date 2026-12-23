# Changelog

## 1.1.0

- **Deploy markers on monitor charts**: vertical deploy/rollback markers overlaid on CPU/RAM, uptime, and latency strips with tooltips and click-through to run logs, plus a `Deploys` toggle.
- **One-click project actions (`projects[].actions`)**: run custom runbooks (migrations, cache flush, reloads) with secret redaction, optional confirmation, history badges, a dedicated Actions bar, and `Ctrl+K` integration.
- **Live SSE log streaming**: `Live / Pause` streaming for `journalctl -f` and whitelisted log files (with truncation/rotation handling).
- **Pause auto-deploy & targeted ref deploy**: 1-click pause/resume without editing config, plus a `Deploy ref…` modal to deploy any tag, branch, or commit SHA (holds `holdSha` so auto-deploy won't overwrite a pinned ref).
- **In-browser `.env` editor**: Table/Raw editor for `envFile` with secret masking/reveal, validation, atomic `.bak` backup, permission preservation, and `Save & Restart` (respects `allowEnvEdit` and `ui.allowConfigEdit`).
- **Public status page & SVG badges (`monitor.publicStatus`)**: opt-in unauthenticated `/status`, `/api/public/status`, `/api/badge.svg`, and `/api/badge/:id.svg` without leaking internal IPs, paths, unit names, or raw errors.
- **Built-in scheduled cron jobs (`jobs[]`)**: 5-field cron plus `@hourly`/`@daily`/`@weekly`/`@every <N>m|h`, run history, cancellation, secret redaction, live SSE logs, and **Jobs** tab.
- **Multi-server Fleet View (`fleet`)**: aggregates remote `deployed` nodes over read-only `Authorization: Bearer` tokens (`timingSafeEqual`) in the **Fleet** tab.
- **Settings Form**: added visual controls for `publicStatus`, `allowEnvEdit`, `actions`, **Jobs**, and **Fleet**.

## 1.0.0

- Two-level availability monitor (`src/monitor.mjs`): host CPU/RAM/Swap/Disk, gateway, LAN targets, external probes, TLS expiry, per-project check chains, root-cause diagnosis, custom `diagnosisRules`, uptime/latency views, and incident history.
- Web UI (`web/`): multi-project status pills, clickable pipeline steps, SSE logs with noise filtering and custom `logRules`, step charts (`bars`, `line`, `stats`), commit diff view, `Ctrl+K` / `⌘K` command palette, Markdown diagnostic report copy, and light/dark themes.
- Systemd unit and log viewer (`src/units.mjs`): `systemctl show` status chip, `journalctl` viewer, whitelisted log files, and optional `Start`/`Stop`/`Restart` controls.
- In-browser Form + JSON config editor (`GET/PUT /api/config`) with schema validation, `.bak` backup, permission preservation, and hot-reload.
- `command` strategy `autoRollback` (`onHealthFail` / `onStepFail`), `preDeploy`/`postDeploy` hooks, `commitRangeStats`, and `healthAttempts`.
- Linux installer (`scripts/install.sh`), `deployed init` wizard, `deployed update`, and safe auto-reload between deploys.
- Optional `"auth": false` for private networks alongside `scrypt` password auth.
