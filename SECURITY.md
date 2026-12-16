# Security

deployed runs commands on a server on behalf of a git repository, so its security matters more than
its size suggests. This page says what it protects, what it does not, and how to report a problem.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private reporting: the repository's **Security** tab,
**Report a vulnerability**. Say what you found, how to reproduce it and what you think it allows.
This is a small project maintained by one person: reports are answered on a best-effort basis,
normally within a week, and there is no bug bounty.

## What deployed protects

- **The page and its API need the administrator password.** The configuration holds only a scrypt
  hash. Five wrong passwords from one address block that address for 15 minutes; at most three
  passwords are checked at a time, so a flood cannot exhaust memory. Sessions are random 256-bit
  tokens (only their hash is kept), idle out after 12 hours and end after 7 days whatever happens.
- **A web page of another site cannot start a deploy.** The cookie is `HttpOnly`, `SameSite=Strict`
  and `Secure` over HTTPS; every change also needs a header a foreign site cannot send, and a
  matching `Origin`. `allowedHosts` (optional) refuses any other `Host`, which stops DNS rebinding.
- **The page cannot run arbitrary shell commands.** Build/deploy steps run only what is in the configuration file; `allowControl` defaults to `false` on systemd units, `ui.links` only accepts `http://`, `https://`, or `/` URLs, and unit names cannot start with `-` or contain spaces.
- **Lockdown options** for stricter environments:
  - Keep `auth.passwordHash` enabled (never set `"auth": false` on public networks).
  - Set `"ui": { "allowConfigEdit": false }` to disable the in-browser config editor (`GET/PUT /api/config`).
  - Set `"selfUpdate": { "allowWebUpdate": false }` to disable triggering `git pull` from the UI.
  - Keep `"allowControl": false` on systemd units unless Start/Stop/Restart from the UI is explicitly needed.
- **Secrets stay out of logs and the page**: values of variables named like `*SECRET*`, `*TOKEN*`,
  `*PASSWORD*`, `*KEY*`, passwords and tokens inside repository addresses, and control characters
  (terminal escape sequences from a commit message or a build) are removed from every line.
- **Files**: the data folder is `0700`, run records and logs `0600`.
- **Git** is limited to the `file`, `git`, `http`, `https` and `ssh` transports; the repository
  address, branch and key path are checked so they cannot pose as git options.
- **No dependencies**, so nothing to be compromised through a package; the page loads no script,
  style or font from anywhere else (`Content-Security-Policy: default-src 'none'; script-src 'self'…`).

## What it does not protect, by design

- **A commit on a followed branch can run code on the server**: the build steps are part of the
  repository (`npm run build`, `scripts/deploy.mjs`). Follow only branches that people you trust with
  the server can push to, and protect that branch on GitHub.
- **One administrator, one password.** No users, no roles, no second factor. Put the page behind
  your own access control (a VPN or an IP allow list in nginx) if that is not enough.
- **Secrets are found by name.** A program that prints a secret in another form (encoded, split) is
  not caught.
- **A shared domain is one trust boundary.** On `example.com/deploy`, a script injected into
  `example.com` could call the API of a signed-in browser. Use a subdomain when the site shows other
  people's content.
- **Sessions live in memory**: restarting the daemon signs everyone out; changing the password means
  changing `auth.passwordHash` and restarting.

## Hardening checklist for a server

1. Serve it over HTTPS only; set `"basePath"` or a subdomain as in `docs/install.md`.
2. Set `"allowedHosts": ["your.domain"]` and keep `listen.host` at `127.0.0.1`.
3. Use a long unique password (12 or more characters are required by `hash-password`).
4. Give the repository a read-only **deploy key**, never your personal key; one key per repository.
5. Keep `deployed.json` readable only by root and the service user (`chmod 640`).
6. Protect the followed branch (required review, no force pushes).
7. Allow `sudo` for the service user only for the commands the steps need.
