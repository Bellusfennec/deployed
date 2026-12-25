# Project Rules — `deployed`

These rules define the engineering, UX, permission, security, and testing invariants for `deployed`.
All contributors and AI agents must follow them when changing code or documentation.

## 1. UX & Error Handling

- **No raw OS errors in the Web UI.** Errors like `EACCES`, `EPERM`, or sudo password prompts must never be dumped as raw stack/system messages without context. Return structured error fields (`code`, `fixCommand`) from the API and render a clear, actionable UI banner or dialog.
- **Always offer a next step:**
  - When 1-click remediation is authorized (for example `sudoers NOPASSWD` for `doctor --fix-perms`), show a primary button (e.g. **Fix permissions** / **Fix permissions & save**).
  - When manual server action is required (for example missing `sudoers` rule or `allowDoctorFix` disabled), show a short explanation plus a copyable command block (`renderCommandCopyBar`).
- **Pre-flight over post-mortem.** Warn the user *before* they click Save when a file is already known to be non-writable (e.g. opening Settings checks `writable` from `GET /api/config` and `GET /api/doctor`).
- **i18n parity (`en` + `ru`).** Every user-facing string added to `web/i18n.js` must be added to both `en` and `ru` dictionaries in the same change.
- **Reuse existing icons and theme tokens.** Use icon names defined in `web/icons.js` (e.g. `alertTriangle`, `wrench`, `copy`) and CSS variables from `web/style.css` (`--warn`, `--bad`, `--ok`, `--surface`, `--line`, `--radius`).

## 2. Single Source of Truth — Permission Matrix

Because `saveRawConfig()` performs atomic writes (`<config>.<pid>.tmp` → `rename`) and creates `<config>.bak` in the config directory, ownership and modes must match `ui.allowConfigEdit`:

| Path | `ui.allowConfigEdit !== false` (default) | `ui.allowConfigEdit === false` |
| --- | --- | --- |
| `<configDir>` (e.g. `/etc/deployed`) | `<serviceUser>:<serviceGroup>` `0750` | `root:<serviceGroup>` `0750` |
| `<configFile>` (e.g. `/etc/deployed/deployed.json`) | `<serviceUser>:<serviceGroup>` `0600` | `root:<serviceGroup>` `0640` |
| `<configFile>.bak` | `<serviceUser>:<serviceGroup>` `0600` | untouched |
| `<dataDir>` (e.g. `/var/lib/deployed`) | `<serviceUser>:<serviceGroup>` (recursive) | `<serviceUser>:<serviceGroup>` (recursive) |
| `/etc/sudoers.d/deployed` | `root:root` `0440` | `root:root` `0440` |

**Files that must stay in sync** whenever permission defaults change:
- `src/doctor.mjs` (`repairConfigPermissions`, `fixAll`)
- `scripts/install.sh`
- `bin/deployed.mjs` (`init`)
- `src/add.mjs`
- `docs/install.md`

Never `chown` or `chmod` system parent directories listed in `UNSAFE_CHOWN_DIRS` (`/`, `/etc`, `/opt`, `/var`, `/var/lib`, `/usr`, `/root`, `/home`, `/tmp`).

## 3. Doctor Pre-flight Invariant

Every path that the daemon or Web UI writes to, and every privileged 1-click UI action, must have a corresponding check in `src/doctor.mjs`:

- **System checks (`diagnoseSystem`)**:
  - `config_write` — config directory and file writability when `ui.allowConfigEdit !== false`
  - `data_dir` — `dataDir` writability
  - `web_doctor_fix` — whether `sudo -n` allows `doctor --fix-perms` for 1-click web repair
- **Project checks (`diagnoseProject`)**:
  - `workdir` / `release_dir`
  - `git_remote`
  - `sudo` (when project steps or units require sudo)
  - `maintenance_dir` / `maintenance_html` (when maintenance mode is enabled)
  - `env_file` (when `envFile` is set and both `allowEnvEdit` and `ui.allowConfigEdit` are enabled)

## 4. Security & Safety

- **Zero runtime dependencies.** Keep `package.json` dependency-free (`node >= 22` built-ins only).
- **Atomic writes with cleanup.** Write to a temp file (`<path>.<pid>.tmp`), set permissions/ownership, `rename()` into place, and remove the temp file on failure.
- **Least-privilege web repair.** The Web UI endpoint `POST /api/doctor/fix` must only invoke `doctor --fix-perms` (never full `--fix`), and must never modify `/etc/sudoers.d/*`.
- **Validate sudoers before install.** Any write to `/etc/sudoers.d/*` must pass `visudo -cf` on a temp file before atomic `rename()`.
- **No secret leakage.** Never log or expose tokens, passwords, or `.env` secrets in error messages or Doctor output.

## 5. Code Quality & Discipline

- **Reproduce first, no crutches.** Fix root causes instead of adding workarounds; avoid duplicated logic (reuse shared helpers).
- **Keep comments minimal and modules focused.** Comment only non-obvious invariants or security decisions; keep new modules cohesive and avoid growing monolithic files.
- **File size limit (≤ 400 lines).** Every new `.mjs`, `.js`, and `.css` file must be at most **400 lines** (enforced in `test/quality.test.mjs`). Existing larger files are frozen in `LEGACY_LINE_LIMITS` as a ratchet — they may shrink, never grow.
- **Duplication limit (≤ 3%).** Code duplication across `bin`, `src`, and `web` must stay at or below **3%** (enforced by `.jscpd.json` / `npx --yes jscpd` in CI).
- **Keep the repo clean.** Never commit stray logs, scratch scripts, or temp files.
- **Commits & secrets.** Use Conventional Commits in English without `Co-Authored-By`; never commit secrets.

## 6. Testing & Verification

- **Test risk, not wording or pixels.** Prioritize permissions, data integrity, security, parsing, and isolation. Fix or delete flaky tests in the task that notices them.
- **Verify locally before finishing** (matching CI gates):
  ```sh
  npx --yes oxlint -D no-shadow -W no-unused-vars bin src web
  npx --yes jscpd
  node --test --test-concurrency=1 "test/*.test.mjs"
  ```
- Inspect `git diff` to confirm changes are minimal, properly scoped, and free of accidental artifacts.
