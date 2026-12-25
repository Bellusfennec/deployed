# deployed

[![CI](https://github.com/Bellusfennec/deployed/actions/workflows/ci.yml/badge.svg)](https://github.com/Bellusfennec/deployed/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-3fb950.svg)](https://nodejs.org/)

A daemon that watches git branches, builds and deploys new commits, monitors services and host resources, and serves a web page for the whole process. It needs only Node.js 22+ and `git`: no npm packages, no database, and no build step.

![deployed — Deploy & Live Charts](docs/screenshots/01-deploy.png)

```text
git push ──► deployed polls remote (git ls-remote)
             │
             ├─ preDeploy ─ steps ─ postDeploy ─ switch/restart ─ health check
             │   └─ failure / unhealthy ──► roll back to previous release or commit
             │
             ├─ monitor (every 30s): CPU/RAM/disk, gateway, LAN, internet, TLS, app chain
             └─ web page: live SSE log, step charts, units/journalctl, Form + JSON config
```

## What it does

- Polls remotes with `git ls-remote` on a timer, so no webhooks or open ports are needed. Errors back off automatically.
- Runs one deploy at a time per project (`concurrency` controls how many projects run together). Newer commits wait instead of piling up a queue.
- Supports two deploy modes: `releases` (builds into a new folder per commit and switches the `current` symlink atomically) and `command` (updates a persistent clone and runs your scripts, with optional `autoRollback`).
- Streams logs over SSE with secret redaction, ANSI stripping, noise filtering, custom regex rules, search, and step-duration charts (`bars`, `line`, `stats`).
- Runs a background monitor for host vitals, gateway, LAN hosts, external internet, TLS expiry, and per-project check chains (`systemd`, `http`, `tcp`, `dns`, `command`) with root-cause diagnosis, incident history, and vertical deploy/rollback markers on charts.
- Shows systemd unit status, `journalctl` output, and whitelisted log files with live SSE streaming (`journalctl -f` / `tail -f`), optional `Start`/`Stop`/`Restart` buttons, and an in-browser Form/JSON config editor.
- Supports 1-click auto-deploy pause, targeted tag/branch/commit deploys (`Deploy ref…`), custom one-click project `actions` (runbooks), and an in-browser `.env` editor (with `.bak` backup and `Save & Restart`).
- Includes an opt-in public status page (`/status`) with SVG status badges (`/api/badge/:id.svg`), built-in scheduled cron `jobs` with live logs, and a multi-server `fleet` view aggregating remote `deployed` nodes over read-only Bearer tokens.

## Screenshots

| Deploy History | Light Theme, Line Charts & Commit Diff |
| --- | --- |
| ![Deploy history](docs/screenshots/02-deploy-history.png) | ![Light theme & diff](docs/screenshots/03-deploy-light.png) |

| Monitor, Latency & Incidents | Systemd Units & Log Viewer |
| --- | --- |
| ![Monitor tab](docs/screenshots/04-monitor.png) | ![Units & logs](docs/screenshots/05-units.png) |

| Settings (Form) | Settings (JSON) |
| --- | --- |
| ![Settings form](docs/screenshots/06-settings-form.png) | ![Settings JSON](docs/screenshots/07-settings-json.png) |

| Login | Command Palette (`Ctrl+K` / `⌘K`) |
| --- | --- |
| ![Login screen](docs/screenshots/08-login.png) | ![Command Palette](docs/screenshots/09-command-palette.png) |

## Quick start

Requires Node.js **22+** and `git`.

### Linux installer

```sh
curl -fsSL https://raw.githubusercontent.com/Bellusfennec/deployed/main/scripts/install.sh | sudo bash
```

Preview planned actions without making any changes:

```sh
curl -fsSL https://raw.githubusercontent.com/Bellusfennec/deployed/main/scripts/install.sh | sudo bash -s -- --dry-run
```

If your app already runs under an existing system user (for example `app-deploy`), pass it so `deployed` shares its permissions:

```sh
sudo DEPLOYED_USER=app-deploy bash scripts/install.sh
```

The installer checks Node 22+ and `git` (offering to install them via `apt-get` if missing), clones into `/opt/deployed`, adds the service user to `systemd-journal`, runs `deployed init`, installs `deployed.service`, runs `deployed doctor --fix`, and prints the real panel URL.

### Reinstall, Repair & Uninstall

Re-running `install.sh` on a server where `deployed` is already installed auto-detects paths and the service user from `deployed.service` and opens an interactive menu (**Update / Repair / Reinstall from scratch / Uninstall**).

You can also use the CLI commands directly:

```sh
# Preview actions without making changes
sudo deployed reinstall --dry-run
sudo deployed uninstall --dry-run

# Repair code, systemd unit & permissions (keeps config and data)
sudo deployed reinstall --mode=repair

# Wipe config/data and run a fresh setup (requires typing "delete", or pass --yes)
sudo deployed reinstall --mode=fresh

# Uninstall while keeping config and data
sudo deployed uninstall --keep-config

# Full uninstall (also clean nginx configs and non-root service user)
sudo deployed uninstall --remove-nginx --remove-user
```

Or run the standalone script if the CLI is broken:

```sh
sudo bash /opt/deployed/scripts/uninstall.sh --dry-run
sudo bash /opt/deployed/scripts/uninstall.sh --remove-nginx --remove-user --yes
```

Before stopping the service for a fresh reinstall or uninstall, `deployed` checks for active deploys and offers to wait, force stop, or abort. Project directories are never touched.

### Setup wizard (`deployed init`)

The wizard lets you choose between a **quick empty panel** (add projects later in the Web UI or with `deployed add`) or setting up your **panel + first project** right away:

- Auto-detects `git` remote, branch, deploy scripts, matching `<id>*.service` systemd units, and domain defaults.
- Shows concise descriptions for each preset (`node-inplace`, `node-releases`, `python-systemd`, `docker-compose`, `custom`).
- Checks if port `6767` is already in use and lets you pick another.
- When exposing the panel over nginx (path or subdomain), enforces an **8+ character password** (or auto-generates a strong 16-character password on Enter) and can enable the nginx site + install/run `certbot`.
- Prints a **summary of changes** before writing anything (also supports `--dry-run` / `--yes`), writes `sudoers` atomically via `visudo -cf`, runs a final `doctor` check, and prints the real panel URL.

### Manual setup

```sh
git clone https://github.com/Bellusfennec/deployed.git /opt/deployed
node /opt/deployed/bin/deployed.mjs init --config /etc/deployed/deployed.json
node /opt/deployed/bin/deployed.mjs check --config /etc/deployed/deployed.json
node /opt/deployed/bin/deployed.mjs serve --config /etc/deployed/deployed.json
```

Open `http://127.0.0.1:6767/`. For nginx, HTTPS, `sudoers`, and GitHub deploy keys, see [docs/install.md](docs/install.md).

### Minimal configuration

```json
{
  "auth": false,
  "projects": [
    {
      "id": "my-app",
      "repo": "https://github.com/org/my-app.git",
      "strategy": "command",
      "workdir": "/opt/my-app",
      "steps": [
        { "name": "build", "run": "npm ci && npm run build" },
        { "name": "restart", "run": "sudo systemctl restart my-app" }
      ]
    }
  ]
}
```

## CLI & shortcuts

| Command | Purpose |
| --- | --- |
| `deployed init [--config path] [--dry-run]` | Interactive setup wizard (quick empty panel or first project, preset hints, port check, nginx + certbot, atomic sudoers) |
| `deployed add [--config path]` | Add another project (isolated deploy user, optional SSH deploy key, nginx + certbot, sudoers) |
| `deployed reinstall [--mode=repair\|fresh] [--dry-run]` | Repair code/unit/permissions (keeping config & data) or wipe and reinstall from scratch |
| `deployed uninstall [--keep-config] [--remove-nginx] [--remove-user] [--dry-run]` | Safely uninstall `deployed` with active-deploy check, `"delete"` confirmation, and optional nginx/user cleanup |
| `deployed doctor [--config path] [--fix]` | Diagnose and repair permissions, `sudoers`, `git` access, and `credential.useHttpPath` |
| `deployed set-password [--config path]` | Set or change the admin password in the config file and restart the service |
| `deployed check [--config path]` | Validate configuration and report all errors at once |
| `deployed serve [--config path]` | Start the daemon, monitor, and web server |
| `deployed update` | Pull updates (`git pull --ff-only`), syntax-check `.mjs` files, and restart `deployed` |
| `deployed hash-password` | Generate an `scrypt$` hash for `auth.passwordHash` |

Web UI shortcuts: `Ctrl+K` / `⌘K` command palette · `/` filter log · `1–4` switch tabs · `Esc` close panel or clear filter.

---

## Configuration reference

One JSON file. Unknown keys are ignored; `deployed check` validates all fields before start.

### Top-level keys

| Key | Default | Meaning |
| --- | --- | --- |
| `listen` | `{ "host": "127.0.0.1", "port": 6767 }` | Bind address and port |
| `basePath` | `"/"` | Optional subpath on a shared domain (e.g. `"/deploy"`) |
| `allowedHosts` | none | Allowed `Host` headers (blocks DNS rebinding) |
| `cookieSecure` | `"auto"` | `true`, `false`, or `"auto"` (behind HTTPS) |
| `dataDir` | `"data"` | Directory for runs, logs, git mirrors, and `monitor.jsonl` |
| `concurrency` | `1` | Max parallel runs across all projects |
| `auth` | required | `{ "passwordHash": "scrypt$…" }` (or `DEPLOYED_PASSWORD_HASH` env), or `false` to disable login on a private LAN |
| `selfUpdate` | `{ "autoReloadCode": true, "allowWebUpdate": true }` | Restart between deploys when code changes on disk; show Update button in header |
| `ui` | `{}` | Interface options (see below) |
| `monitor` | `{}` | Host and network monitoring (see below) |
| `jobs` | `[]` | Built-in scheduled cron jobs with history and live logs (see below) |
| `fleet` | `{}` | Multi-server fleet view and read-only Bearer `apiToken` (see below) |
| `projects` | required | List of projects |

### Interface (`ui`)

| Key | Default | Meaning |
| --- | --- | --- |
| `title` | `"deployed"` | Header title and `<title>` |
| `theme` | `"dark"` | `"dark"`, `"light"`, or `"auto"` |
| `lang` | `"en"` | `"en"` or `"ru"` |
| `timezone` | `"local"` | `"local"`, `"UTC"`, or an IANA zone (e.g. `"Europe/Moscow"`) |
| `customCss` | none | Path to a CSS file served at `/custom.css` |
| `customCssVars` | `{}` | CSS variables, e.g. `{ "--acc": "#22c55e" }` |
| `allowConfigEdit` | `true` | Enable the in-browser config editor (`GET/PUT /api/config`) |
| `links` | `[]` | Extra links in the deploy bar: `[{ "label": "grafana", "url": "https://…" }]` |
| `logRules` | `[]` | Custom regex rules: `[{ "pattern": "…", "flags": "i", "cls": "ok\|bad\|stage\|noise" }]` |
| `foldLines` / `foldShow` | `12` / `6` | Collapse multi-line outputs longer than `foldLines` to `foldShow` lines |

### Global monitor (`monitor`)

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Enable background monitoring |
| `intervalSec` | `30` | Probe interval in seconds (min `5`) |
| `retentionDays` | `7` | History retention in `monitor.jsonl` |
| `tlsWarnDays` | `14` | Warn when a TLS certificate has `<= N` days left |
| `host` | `{ "enabled": true, "diskPath": "/", "ramWarnPct": 75, "ramBadPct": 90, "diskWarnPct": 75, "diskBadPct": 90 }` | CPU, RAM/Swap, load average, and disk usage |
| `gateway` | `{ "enabled": true }` | Default gateway ping (with TCP 443/80 fallback) |
| `lanTargets` | `[]` | LAN hosts to TCP-probe: `[{ "id": "nas", "label": "NAS", "host": "10.0.0.10", "ports": [80, 443] }]` |
| `external` | `{ "enabled": true, "tcp": { "host": "1.1.1.1", "port": 443 }, "dns": "ya.ru", "http": "https://ya.ru/" }` | External internet probes (set any field to `null` to skip) |
| `units` | `[]` | Shared systemd units: `["nginx.service"]` or `[{ "id": "nginx", "unit": "nginx.service", "allowControl": false }]` |
| `logs` | `{}` | Global log files: `{ "nginx": "/var/log/nginx/error.log" }` |
| `publicStatus` | `false` | `true` or `{ "enabled": true, "title"?, "description"?, "projects"? }` — enables unauthenticated `/status`, `/api/public/status`, `/api/badge.svg`, and `/api/badge/:id.svg` (no internal IPs, paths, or raw errors) |

### Projects (`projects[]`)

| Key | Default | Meaning |
| --- | --- | --- |
| `id` | required | Lowercase letters, digits, `-` (used in URLs) |
| `name` | `id` | Display name |
| `repo` | required | Git URL or local path |
| `branch` | `"main"` | Branch to watch |
| `sshKey` | none | Path to a read-only deploy key (also passed via `GIT_SSH_COMMAND`) |
| `pollSeconds` | `30` | Remote check interval in seconds (min `5`) |
| `autoDeploy` | `true` | `false` = show new commits, deploy only on click |
| `strategy` | `"releases"` | `"releases"` (symlink switch) or `"command"` (persistent `workdir`) |
| `autoRollback` | `"onHealthFail"` (`releases`) / `"off"` (`command`) | `"onHealthFail"`, `"onStepFail"`, or `"off"` |
| `preDeploy` / `steps` / `postDeploy` | `steps` required | Step lists: `{ "name", "run", "cwd"?, "timeoutSec": 900, "continueOnError": false }` |
| `rollbackSteps` | `[]` | Steps for manual/auto rollback in `command` mode (defaults to re-running `steps` on auto-rollback) |
| `workdir` | required for `command` | Persistent git clone path |
| `release` | required `dir` for `releases` | `{ "dir", "link": "current", "keep": 3, "restart"?, "health": { "url", "status": 200, "contains"?, "timeoutSec": 90, "intervalSec": 2 } }` |
| `primaryUnit` | none | Systemd unit shown in the header status chip |
| `units` | `[]` | Project systemd units (`allowControl: true` enables Start/Stop/Restart in UI) |
| `logs` | `{}` | Log files shown in the nav bar (optional `"step"` links a status dot) |
| `monitor` | none | `{ "chain": [...], "dependencies": [...], "tls": { "host", "port": 443, "warnDays": 14 }, "diagnosisRules": [...] }` |
| `env` / `envFile` | `{}` / none | Environment variables; `*SECRET*`, `*TOKEN*`, `*PASSWORD*`, `*KEY*` values are redacted in logs |
| `allowEnvEdit` | `true` | Enable in-browser `.env` editor (`.bak` backup + `Save & Restart`) when `envFile` is set and `ui.allowConfigEdit !== false` |
| `actions` | `[]` | One-click project runbooks: `[{ "id", "label", "run", "cwd"?, "timeoutSec": 300, "confirm": false }]` |
| `submodules` | `false` | Init and update git submodules |
| `keepRuns` | `50` | Number of runs and logs kept per project |

### Scheduled jobs (`jobs[]`)

Built-in cron scheduler with run history, secret redaction, cancellation, and live SSE logs (visible in the **Jobs** tab when configured).

```json
"jobs": [
  {
    "id": "db-backup",
    "name": "DB Backup",
    "schedule": "0 3 * * *",
    "run": "./scripts/backup.sh",
    "project": "my-app",
    "timeoutSec": 600,
    "enabled": true,
    "keepRuns": 30
  }
]
```

Supports standard 5-field cron expressions plus `@hourly`, `@daily`, `@weekly`, `@monthly`, `@every <N>m`, and `@every <N>h`.

### Multi-server fleet (`fleet`)

Aggregate health, host vitals, and project statuses across multiple `deployed` nodes in the **Fleet** tab. Set `apiToken` (or `DEPLOYED_FLEET_TOKEN` env) on remote nodes to grant read-only Bearer `GET` access to `/api/meta`, `/api/projects`, `/api/monitor/summary`, `/api/monitor/data`, and `/api/jobs`.

```json
"fleet": {
  "apiToken": "strong-shared-token",
  "pollSeconds": 30,
  "nodes": [
    {
      "id": "eu-1",
      "name": "EU Node",
      "url": "https://deploy-eu.example.com",
      "token": "node-bearer-token",
      "tags": ["prod", "eu"]
    }
  ]
}
```

Check types in `monitor.chain` and `monitor.dependencies`:
- `systemd`: `{ "id", "label", "type": "systemd", "unit": "app.service" }`
- `http`: `{ "id", "label", "type": "http", "url": "http://127.0.0.1:8888/status", "status": 200 }`
- `tcp`: `{ "id", "label", "type": "tcp", "host": "127.0.0.1", "port": 5432 }`
- `dns`: `{ "id", "label", "type": "dns", "host": "example.com" }`
- `command`: `{ "id", "label", "type": "command", "command": "docker inspect -f '{{.State.Running}}' app" }`

Custom `diagnosisRules`:
```json
{ "when": { "unit": "ok", "local": "bad", "db": "ok" }, "level": "bad", "title": "App hung", "detail": "DB is up but /status timed out" }
```

Steps receive `DEPLOY_PROJECT`, `DEPLOY_BRANCH`, `DEPLOY_SHA`, `CI=true`, `NO_COLOR=1`, and (for `releases`) `DEPLOY_RELEASE_ID`, `DEPLOY_RELEASE_DIR`, `DEPLOY_PREVIOUS_DIR`.

## Examples

- [examples/node-app.json](examples/node-app.json) — build-and-switch Node.js app (`releases`)
- [examples/custom-script.json](examples/custom-script.json) — project with its own deploy script (`command`)
- [examples/monorepo-app.json](examples/monorepo-app.json) — monorepo setup with check chain, LAN, PostgreSQL, TLS, and auto-rollback
- [examples/python-systemd.json](examples/python-systemd.json) — Python API with systemd unit control
- [examples/docker-compose.json](examples/docker-compose.json) — Docker Compose app

## Security

- Use `auth.passwordHash` on any internet-facing server (5 failed attempts block the IP for 15 minutes; `HttpOnly`, `SameSite=Strict` cookies; `Origin` and `X-Requested-With` checks). Set `"auth": false` only on trusted private networks or behind an authenticating proxy.
- Add the `deploy` user to `systemd-journal` so the Units tab can read `journalctl` (`SupplementaryGroups=systemd-journal` is set in `deploy/deployed.service`).
- Grant passwordless `sudo` only for the exact commands your steps or `allowControl` units need:
  ```sudoers
  deploy ALL=(root) NOPASSWD: /usr/bin/systemctl start my-app, /usr/bin/systemctl stop my-app, /usr/bin/systemctl restart my-app
  ```
- Read [SECURITY.md](SECURITY.md) for the full threat model and lockdown flags.

## Tests & contributing

```sh
npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE).
