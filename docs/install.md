# Installing deployed on a server (Debian 12/13, Ubuntu 24.04)

deployed needs `node` (22 or newer), `git` and, for the page over HTTPS, nginx. It runs as the user
that already deploys your project (so it can run the same commands, e.g. `sudo systemctl restart …`
that you have allowed for that user).

## Fast install

```sh
curl -fsSL https://raw.githubusercontent.com/Bellusfennec/deployed/main/scripts/install.sh | sudo bash
```

Pass flags after `-s --` (for example, preview without modifying anything):

```sh
curl -fsSL https://raw.githubusercontent.com/Bellusfennec/deployed/main/scripts/install.sh | sudo bash -s -- --dry-run
```

If your project already uses a dedicated system user (for example `app-deploy`), pass `DEPLOYED_USER` or `--user`:

```sh
sudo DEPLOYED_USER=app-deploy bash scripts/install.sh
```

The installer checks Node 22+ and git (offering to install them via `apt-get` if missing), lets you choose a **quick empty panel** setup (add projects later via Web UI or `deployed add`) or set up your first project right away, checks port availability, enforces an 8+ character password (or auto-generates one) when exposing the panel over nginx, prints a pre-apply summary, runs `deployed doctor --fix`, and prints the real panel URL.

## Reinstall, Repair, and Uninstall

If `deployed` is already installed, re-running `install.sh` automatically detects existing paths and the service user from `/etc/systemd/system/deployed.service` and opens an interactive menu (Update / Repair / Reinstall from scratch / Uninstall).

You can also use CLI commands directly:

```sh
# Preview actions without making changes
sudo deployed reinstall --dry-run
sudo deployed uninstall --dry-run

# Repair code, systemd unit & permissions (keeps config and data)
sudo deployed reinstall --mode=repair

# Wipe everything and run a fresh setup (requires typing "delete", or pass --yes)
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

Before stopping the service for a fresh reinstall or uninstall, `deployed` checks for active running deploys and offers to wait, force stop, or abort. Project directories are never touched.

## Manual install

```sh
# as root
install -d -o deploy -g deploy /opt/deployed /var/lib/deployed
install -d -o deploy -g deploy -m 750 /etc/deployed
usermod -aG systemd-journal deploy   # lets deployed read journalctl in the Units tab
# a public repository: a plain https clone is enough
sudo -u deploy git clone https://github.com/Bellusfennec/deployed.git /opt/deployed
```

A **private** repository (or your own private fork) needs its own read-only deploy key: GitHub binds
a key to one repository, so make a separate one as in step 2 (call it `deployed_self`, add it to the
deployed repository on GitHub with write access off) and clone with it:

```sh
sudo -u deploy git clone -c core.sshCommand='ssh -i /home/deploy/.ssh/deployed_self -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new' \
  git@github.com:Bellusfennec/deployed.git /opt/deployed
```

The `-c` is kept in the clone's configuration, so the later `git pull` (see "Updating deployed") uses
the same key.

Tried on 2026-11-09 on a clean Debian 13 with systemd and nginx, following this page: install, first
deploy by the button, a pushed commit deployed by itself, roll back, a restart of the daemon, the page
over HTTPS. Not tried: a real GitHub deploy key and a real certificate.

## 1. The password and the configuration

```sh
sudo -u deploy node /opt/deployed/bin/deployed.mjs hash-password     # asks for the password (6+ characters)
cp /opt/deployed/examples/custom-script.json /etc/deployed/deployed.json       # or node-app.json; edit it
chown deploy:deploy /etc/deployed/deployed.json && chmod 600 /etc/deployed/deployed.json
sudo -u deploy node /opt/deployed/bin/deployed.mjs check --config /etc/deployed/deployed.json
```

Paste the hash into `auth.passwordHash`. Set `basePath` to `"/deploy"` to live under that path of
your site, or leave it out for a subdomain. Set `allowedHosts` to the name of the site
(`["your.domain"]`): requests for any other `Host` are refused, which also means a health check from
the machine itself must send that name (`curl -H 'Host: your.domain' …`).

## 2. Reading the repository (GitHub)

Give the server a **read-only** deploy key, never your own key. GitHub accepts one deploy key on one
repository only, so every private repository (the project, and deployed itself) gets a key of its own:

```sh
sudo -u deploy install -d -m 700 ~deploy/.ssh
sudo -u deploy ssh-keygen -t ed25519 -N '' -f ~deploy/.ssh/deployed_github -C deployed@$(hostname)
cat ~deploy/.ssh/deployed_github.pub
```

On GitHub: the repository, *Settings*, *Deploy keys*, *Add deploy key*, paste it and leave "Allow
write access" off. In the configuration set `"repo": "git@github.com:OWNER/REPO.git"` and
`"sshKey": "/home/deploy/.ssh/deployed_github"`. Try it once: `sudo -u deploy git ls-remote
git@github.com:OWNER/REPO.git` with `GIT_SSH_COMMAND="ssh -i … -o IdentitiesOnly=yes"` (the first
connection records GitHub's host key; deployed accepts a new host key once and refuses a changed one).

### Or a token over HTTPS

If SSH to GitHub is not an option, use a **fine-grained personal access token**: *Settings,
Developer settings, Fine-grained tokens*, only the repositories deployed must read, permission
**Contents: Read-only**, an expiry date. A classic token cannot be limited to one repository or to
reading, so it is a bad fit for a server that deploys what it reads. Store it for the service user
without ever putting it on a command line (the prompt asks for the username and for the token as the
password):

```sh
sudo -H -u deploy git config --global credential.helper store
sudo -H -u deploy git clone https://github.com/OWNER/REPO.git /opt/REPO
```

Git keeps it in `~deploy/.git-credentials` (mode 600), and every later `git fetch`, deployed's polling
included, uses it. In the configuration write the plain address, `"repo": "https://github.com/OWNER/REPO.git"`,
and leave `sshKey` out: the token must not appear in `deployed.json`. It expires: renew it before the
date, or polling stops with `check failed` lines in `journalctl -u deployed`.

## 3. The service

```sh
cp /opt/deployed/deploy/deployed.service /etc/systemd/system/    # change User= if it is not "deployed"
systemctl daemon-reload && systemctl enable --now deployed
journalctl -u deployed -n 20
curl -s -H 'Host: your.domain' http://127.0.0.1:6767/deploy/api/health   # {"ok":true}
```

The unit allows privilege escalation on purpose (`NoNewPrivileges` is off): the steps use `sudo`
for the commands you permitted. A stop waits for a run in progress (up to 15 minutes), because
killing a deploy halfway could leave a half-switched server; `systemctl stop` is therefore not
instant while a build is going.

## 4. The page behind nginx

On a path of an existing site (the site's `server` block, certificate already there):

```sh
mkdir -p /etc/nginx/deployed && cp /opt/deployed/deploy/nginx-location.conf /etc/nginx/deployed/location.conf
# inside the server block:   include /etc/nginx/deployed/*.conf;
nginx -t && systemctl reload nginx
```

On a subdomain: use `deploy/nginx-subdomain.conf` as a site of its own, leave `basePath` out and
get a certificate for the name. Both pass the live log through (`proxy_buffering off`); without
that the log would arrive in bursts.

## 5. Adding another project

Add an object to `projects`, `deployed check`, `systemctl restart deployed` (a run in progress
finishes first). Nothing else is shared between projects except the page and `concurrency`.

## Updating deployed

- **CLI**: `sudo node /opt/deployed/bin/deployed.mjs update` (runs `git pull --ff-only`, syntax-checks `.mjs` files, and restarts `deployed.service`).
- **Web UI**: Click **Update** in the header (when `selfUpdate.allowWebUpdate` is enabled).
- **Manual**: `git -C /opt/deployed pull --ff-only` — `CodeWatcher` will syntax-check and restart `deployed` cleanly between deploys (`Restart=always` in `deployed.service`). State lives in `dataDir` and survives.

## Where things are

| What | Where |
| --- | --- |
| Configuration | `/etc/deployed/deployed.json` |
| Runs, logs, git mirrors | `dataDir` (`/var/lib/deployed/projects/<id>/`) |
| The daemon's own log | `journalctl -u deployed` |
