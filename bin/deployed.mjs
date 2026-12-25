#!/usr/bin/env node
// deployed: watches git branches, builds and deploys new commits, monitors availability, and serves a dense terminal UI.
//
//   deployed serve [--config deployed.json]         run the daemon
//   deployed check [--config deployed.json]         validate the configuration and exit
//   deployed init  [--config deployed.json]         interactive setup wizard
//   deployed add   [--config deployed.json]         add another project to an existing setup
//   deployed set-password [--config deployed.json]  set or change admin password
//   deployed doctor [--config deployed.json] [--fix]  check (or fix) permissions, git & sudo
//   deployed update                                 pull latest deployed and restart service
//   deployed hash-password                          print a password hash for auth.passwordHash
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { constants as fsConstants } from 'node:fs';
import { access, chmod, chown, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runAdd } from '../src/add.mjs';
import { hashPassword } from '../src/auth.mjs';
import { ConfigError, ID, loadConfig, normalizeConfig, readRawConfig, saveRawConfig } from '../src/config.mjs';
import { diagnoseAll, fixAll, runWebDoctorFix } from '../src/doctor.mjs';
import { JobScheduler } from '../src/cron.mjs';
import { FleetManager } from '../src/fleet.mjs';
import { applyMaintenanceToNginx, removeMaintenanceFromNginx } from '../src/maintenance.mjs';
import { Monitor } from '../src/monitor.mjs';
import { Scheduler } from '../src/scheduler.mjs';
import { createApp } from '../src/server.mjs';
import { DaemonLog, Store } from '../src/store.mjs';
import { CodeWatcher, syntaxCheckAll } from '../src/version.mjs';

const execFileAsync = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const stamp = () => new Date().toISOString();

function option(name, fallback) {
  const at = process.argv.indexOf(name);
  return at === -1 ? fallback : process.argv[at + 1];
}

const MIN_PASSWORD_LEN = 6;

function readPassword(promptText = 'Password: ', rl = null) {
  return new Promise((resolvePw) => {
    if (!process.stdin.isTTY) {
      let data = '';
      process.stdin.setEncoding('utf8').on('data', (c) => (data += c)).on('end', () => resolvePw(data.replace(/\r?\n$/u, '')));
      return;
    }
    if (rl) rl.pause();
    const prevData = process.stdin.rawListeners('data');
    const prevKey = process.stdin.rawListeners('keypress');
    process.stdin.removeAllListeners('data');
    process.stdin.removeAllListeners('keypress');

    const wasRaw = Boolean(process.stdin.isRaw);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdout.write(promptText);

    const chars = [];
    const cleanup = () => {
      process.stdin.removeListener('data', onData);
      process.stdin.setRawMode(wasRaw);
      for (const fn of prevData) process.stdin.on('data', fn);
      for (const fn of prevKey) process.stdin.on('keypress', fn);
      if (rl) rl.resume();
    };
    const onData = (buf) => {
      const str = typeof buf === 'string' ? buf : buf.toString('utf8');
      if (str.startsWith('\u001b')) return;
      for (const ch of str) {
        if (ch === '\u0003') {
          cleanup();
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\r' || ch === '\n') {
          cleanup();
          process.stdout.write('\n');
          resolvePw(chars.join(''));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (chars.length > 0) {
            chars.pop();
            process.stdout.write('\b \b');
          }
          continue;
        }
        if (ch >= ' ') {
          chars.push(ch);
          process.stdout.write('*');
        }
      }
    };
    process.stdin.on('data', onData);
  });
}

function renderNginxLocation(basePath, port) {
  return `# deployed under ${basePath}/ — include /etc/nginx/deployed/*.conf inside your HTTPS server { ... } block.
location = ${basePath} {
    return 308 ${basePath}/;
}

location ${basePath}/ {
    proxy_pass http://127.0.0.1:${port};
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_read_timeout 1h;
    add_header Strict-Transport-Security "max-age=31536000" always;
}
`;
}

function renderNginxSubdomain(domain, port) {
  return `# deployed on ${domain} — enable in nginx and run certbot for TLS.
server {
    listen 80;
    server_name ${domain};

    location / {
        proxy_pass http://127.0.0.1:${port};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_read_timeout 1h;
    }
}
`;
}

async function resolveUserGroupFromUid(uid) {
  try {
    const passwd = await readFile('/etc/passwd', 'utf8');
    for (const line of passwd.split('\n')) {
      const parts = line.split(':');
      if (parts.length >= 4 && Number(parts[2]) === uid) {
        return { user: parts[0], uid, gid: Number(parts[3]) };
      }
    }
  } catch {
    /* not POSIX or /etc/passwd unreadable */
  }
  return null;
}

async function detectServiceOwner(workdir) {
  if (process.env.DEPLOYED_USER) {
    try {
      const passwd = await readFile('/etc/passwd', 'utf8');
      for (const line of passwd.split('\n')) {
        const parts = line.split(':');
        if (parts[0] === process.env.DEPLOYED_USER && parts.length >= 4) {
          return { user: parts[0], uid: Number(parts[2]), gid: Number(parts[3]) };
        }
      }
    } catch {
      /* ignore */
    }
    return { user: process.env.DEPLOYED_USER, uid: null, gid: null };
  }
  for (const dir of [workdir, root]) {
    if (!dir) continue;
    try {
      const st = await stat(dir);
      if (st.uid !== 0) {
        const owner = await resolveUserGroupFromUid(st.uid);
        if (owner) return owner;
      }
    } catch {
      /* ignore missing dir */
    }
  }
  return { user: 'deploy', uid: null, gid: null };
}

async function detectProjectDefaults(id, workdir) {
  let repo = 'https://github.com/org/repo.git';
  let branch = 'main';
  let deployCmd = 'npm run build';

  if (workdir) {
    try {
      const { stdout } = await execFileAsync('git', ['-c', `safe.directory=${workdir}`, '-C', workdir, 'remote', 'get-url', 'origin'], {
        timeout: 5_000,
        windowsHide: true,
      });
      if (stdout.trim()) repo = stdout.trim();
    } catch {
      /* no git repo or origin */
    }
    try {
      const { stdout } = await execFileAsync('git', ['-c', `safe.directory=${workdir}`, '-C', workdir, 'rev-parse', '--abbrev-ref', 'HEAD'], {
        timeout: 5_000,
        windowsHide: true,
      });
      const b = stdout.trim();
      if (b && b !== 'HEAD') branch = b;
    } catch {
      /* ignore */
    }
    const candidates = [
      { path: join(workdir, 'scripts', 'update.mjs'), cmd: `sudo -n /usr/bin/node ${join(workdir, 'scripts', 'update.mjs')}` },
      { path: join(workdir, 'scripts', 'deploy.mjs'), cmd: `node ${join(workdir, 'scripts', 'deploy.mjs')}` },
      { path: join(workdir, 'scripts', 'deploy.sh'), cmd: `bash ${join(workdir, 'scripts', 'deploy.sh')}` },
    ];
    for (const c of candidates) {
      try {
        await access(c.path, fsConstants.F_OK);
        deployCmd = c.cmd;
        break;
      } catch {
        /* try next */
      }
    }
  }

  const unitSet = new Set();
  try {
    const { stdout } = await execFileAsync(
      'systemctl',
      ['list-units', '--type=service', '--state=running', '--no-legend', '--no-pager', `${id}*.service`],
      { timeout: 5_000, windowsHide: true },
    );
    for (const line of stdout.split('\n')) {
      const name = line.trim().split(/\s+/u)[0];
      if (name?.endsWith('.service')) unitSet.add(name);
    }
  } catch {
    /* systemctl unavailable */
  }
  if (unitSet.size === 0) {
    try {
      const { stdout } = await execFileAsync(
        'systemctl',
        ['list-unit-files', '--type=service', '--no-legend', '--no-pager', `${id}*.service`],
        { timeout: 5_000, windowsHide: true },
      );
      for (const line of stdout.split('\n')) {
        const name = line.trim().split(/\s+/u)[0];
        if (name?.endsWith('.service') && !name.includes('@')) unitSet.add(name);
      }
    } catch {
      /* ignore */
    }
  }
  if (unitSet.size === 0) {
    try {
      await access(`/etc/systemd/system/${id}.service`, fsConstants.F_OK);
      unitSet.add(`${id}.service`);
    } catch {
      /* unit not found */
    }
  }
  return { repo, branch, deployCmd, unitsDefault: [...unitSet].join(', ') };
}

function runInteractive(cmd, args) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(cmd, args, { stdio: 'inherit', windowsHide: true });
    child.on('error', rejectRun);
    child.on('exit', (code) => {
      if (code === 0) resolveRun();
      else rejectRun(new Error(`${cmd} exited with code ${code}`));
    });
  });
}

async function promptNewPassword(promptLabel = `Password (${MIN_PASSWORD_LEN}+ chars): `, rl = null) {
  if (!process.stdin.isTTY) {
    const pw = await readPassword();
    if (pw.length < MIN_PASSWORD_LEN) {
      console.error(`Use at least ${MIN_PASSWORD_LEN} characters.`);
      process.exit(1);
    }
    return pw;
  }
  while (true) {
    const pw = await readPassword(promptLabel, rl);
    if (pw.length < MIN_PASSWORD_LEN) {
      console.log(`  Too short (need at least ${MIN_PASSWORD_LEN} characters). Try again.`);
      continue;
    }
    const pw2 = await readPassword('      Confirm password: ', rl);
    if (pw !== pw2) {
      console.log('  Passwords do not match. Try again.');
      continue;
    }
    return pw;
  }
}

async function runInit(configPath) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q, def = '') =>
    new Promise((res) => rl.question(def ? `${q} [${def}]: ` : `${q}: `, (ans) => res(ans.trim() || def)));

  try {
    console.log('deployed interactive setup\n');

    let id = '';
    while (true) {
      id = await ask('[1/9] Project ID (lowercase, digits, -)', 'my-app');
      if (/^[a-z0-9][a-z0-9-]*$/u.test(id)) break;
      console.log('  Invalid ID: use lowercase letters, digits, and "-" (e.g. my-app).');
    }

    const presets = ['node-releases', 'node-inplace', 'python-systemd', 'docker-compose', 'custom'];
    let preset = '';
    while (true) {
      preset = await ask(`[2/9] Preset (${presets.join(' / ')})`, 'node-inplace');
      if (presets.includes(preset)) break;
      console.log(`  Unknown preset "${preset}". Choose one of: ${presets.join(', ')}.`);
    }

    let workdir = `/opt/${id}`;
    if (preset !== 'node-releases') {
      workdir = await ask('      Working directory on server', `/opt/${id}`);
    }
    const detected = await detectProjectDefaults(id, preset !== 'node-releases' ? workdir : null);
    let deployCmd = '';
    if (preset === 'custom') {
      deployCmd = await ask('      Deploy command', detected.deployCmd);
    }

    const repo = await ask('[3/9] Git repo URL or local path', detected.repo);
    const branch = await ask('[4/9] Branch', detected.branch);
    const rawUnit = await ask('[5/9] Systemd unit(s) (comma-separated, "-" to skip)', detected.unitsDefault);
    const unitList =
      rawUnit === '-' || rawUnit.toLowerCase() === 'none'
        ? []
        : rawUnit.split(',').map((s) => s.trim()).filter(Boolean);
    const unit = unitList[0] || '';
    const healthUrl = await ask('[6/9] Health check URL (optional, e.g. http://127.0.0.1:3000/health)', '');
    const publicUrl = await ask('[7/9] Public URL for monitor (optional, e.g. https://app.example.com/)', '');

    let detectedHost = '';
    if (publicUrl) {
      try {
        detectedHost = new URL(publicUrl).hostname;
      } catch {
        /* ignore invalid URL */
      }
    }

    console.log('[8/9] Where will you open the panel?');
    console.log('      1) Local / SSH tunnel only (http://127.0.0.1:6767)');
    console.log('      2) Path on existing domain (e.g. https://example.com/deploy/)');
    console.log('      3) Dedicated subdomain (e.g. https://deploy.example.com/)');
    let accessMode = '';
    while (true) {
      accessMode = await ask('      Choose [1/2/3]', '1');
      if (['1', '2', '3'].includes(accessMode)) break;
      console.log('  Enter 1, 2, or 3.');
    }

    let domain = '';
    let basePath = '';
    if (accessMode === '2') {
      while (!domain) {
        domain = await ask('      Domain (e.g. example.com)', detectedHost);
        if (!domain) console.log('  Domain is required for nginx path mode.');
      }
      const rawPath = await ask('      URL path', '/deploy');
      const cleaned = rawPath.replace(/^\/+|\/+$/gu, '') || 'deploy';
      basePath = `/${cleaned}`;
    } else if (accessMode === '3') {
      const subDefault = detectedHost ? `deploy.${detectedHost}` : '';
      while (!domain) {
        domain = await ask('      Subdomain (e.g. deploy.example.com)', subDefault);
        if (!domain) console.log('  Subdomain is required.');
      }
    }

    let auth = false;
    while (true) {
      const pw = await readPassword(`[9/9] Panel login password (${MIN_PASSWORD_LEN}+ chars, Enter = no password): `, rl);
      if (pw === '') {
        if (accessMode !== '1') {
          console.log('  Warning: exposing the panel on a public domain without a password lets anyone trigger deploys.');
          const confirmNoAuth = (await ask('      Leave without password? (y/n)', 'n')).toLowerCase().startsWith('y');
          if (!confirmNoAuth) continue;
        }
        auth = false;
        break;
      }
      if (pw.length < MIN_PASSWORD_LEN) {
        console.log(`  Too short (need at least ${MIN_PASSWORD_LEN} characters). Try again.`);
        continue;
      }
      const pw2 = await readPassword('      Confirm password: ', rl);
      if (pw !== pw2) {
        console.log('  Passwords do not match. Try again.');
        continue;
      }
      auth = { passwordHash: await hashPassword(pw) };
      break;
    }

    const project = {
      id,
      name: id,
      repo,
      branch,
      pollSeconds: 30,
      autoDeploy: true,
    };

    if (preset === 'node-releases') {
      project.strategy = 'releases';
      project.steps = [
        { name: 'install', run: 'npm ci --omit=dev' },
        { name: 'build', run: 'npm run build' },
      ];
      project.release = {
        dir: `/var/www/${id}`,
        keep: 5,
        ...(unit ? { restart: `sudo systemctl restart ${unit}` } : {}),
        ...(healthUrl ? { health: { url: healthUrl, timeoutSec: 60, intervalSec: 2 } } : {}),
      };
    } else if (preset === 'python-systemd') {
      project.strategy = 'command';
      project.workdir = workdir;
      project.autoRollback = 'onHealthFail';
      project.steps = [
        { name: 'install', run: 'pip install -r requirements.txt' },
        ...(unit ? [{ name: 'restart', run: `sudo systemctl restart ${unit}` }] : []),
      ];
      if (healthUrl) project.release = { health: { url: healthUrl, timeoutSec: 60, intervalSec: 2 } };
    } else if (preset === 'docker-compose') {
      project.strategy = 'command';
      project.workdir = workdir;
      project.autoRollback = 'onHealthFail';
      project.steps = [
        { name: 'build', run: 'docker compose build' },
        { name: 'up', run: 'docker compose up -d' },
      ];
      if (healthUrl) project.release = { health: { url: healthUrl, timeoutSec: 90, intervalSec: 3 } };
    } else if (preset === 'custom') {
      project.strategy = 'command';
      project.workdir = workdir;
      project.autoRollback = 'onHealthFail';
      project.steps = [{ name: 'Deploy', run: deployCmd, timeoutSec: 1800 }];
      if (healthUrl) project.release = { health: { url: healthUrl, timeoutSec: 60, intervalSec: 2 } };
    } else {
      project.strategy = 'command';
      project.workdir = workdir;
      project.autoRollback = 'onHealthFail';
      project.steps = [
        { name: 'install', run: 'npm install' },
        { name: 'build', run: 'npm run build' },
        ...(unit ? [{ name: 'restart', run: `sudo systemctl restart ${unit}` }] : []),
      ];
      if (healthUrl) project.release = { health: { url: healthUrl, timeoutSec: 60, intervalSec: 2 } };
    }

    if (unitList.length > 0) {
      project.primaryUnit = unitList[0];
      project.units = unitList.map((u) => {
        const short = u.replace(/\.service$/u, '');
        return { id: short, label: short, unit: u, allowControl: true };
      });
    }

    const chain = [];
    for (const u of unitList) {
      const short = u.replace(/\.service$/u, '');
      chain.push({ id: `unit_${short.replace(/[^a-z0-9_-]/giu, '_')}`, label: short, type: 'systemd', unit: u });
    }
    if (healthUrl) chain.push({ id: 'local_http', label: 'local', type: 'http', url: healthUrl, status: 200 });
    if (publicUrl) chain.push({ id: 'public_url', label: 'public', type: 'http', url: publicUrl });
    if (chain.length > 0) project.monitor = { chain };

    const rawConfig = {
      listen: { host: '127.0.0.1', port: 6767 },
      ...(basePath ? { basePath } : {}),
      ...(domain ? { allowedHosts: [domain] } : {}),
      dataDir: '/var/lib/deployed',
      auth,
      ui: { title: 'deployed', theme: 'dark', lang: 'en', timezone: 'local' },
      monitor: { enabled: true, intervalSec: 30, retentionDays: 7 },
      projects: [project],
    };

    const absPath = resolve(configPath);
    let exists = false;
    try {
      await access(absPath, fsConstants.F_OK);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      await saveRawConfig(absPath, rawConfig, dirname(absPath));
    } else {
      normalizeConfig(rawConfig, dirname(absPath));
      await mkdir(dirname(absPath), { recursive: true });
      await writeFile(absPath, `${JSON.stringify(rawConfig, null, 2)}\n`, 'utf8');
    }
    console.log(`\nWrote valid configuration to ${absPath}`);
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    const serviceOwner = await detectServiceOwner(preset !== 'node-releases' ? workdir : null);
    const serviceUser = serviceOwner.user;
    if (isRoot && serviceOwner.uid !== null && serviceOwner.gid !== null) {
      const cfgDir = dirname(absPath);
      if (/[/\\]deployed$/u.test(cfgDir)) {
        await chown(cfgDir, serviceOwner.uid, serviceOwner.gid).catch(() => {});
        await chmod(cfgDir, 0o750).catch(() => {});
      }
      await chown(absPath, serviceOwner.uid, serviceOwner.gid).catch(() => {});
      await chmod(absPath, 0o600).catch(() => {});
    }

    if (preset === 'custom' && /^sudo\s/u.test(deployCmd)) {
      const cmdNoSudo = deployCmd.replace(/^sudo\s+(?:-\S+\s+)*/u, '').trim();
      if (isRoot && cmdNoSudo && !/[\r\n;&|`$]/u.test(cmdNoSudo)) {
        const addSudo = (await ask(`Add NOPASSWD sudoers rule for ${serviceUser} (${cmdNoSudo}) now? (y/n)`, 'y')).toLowerCase().startsWith('y');
        if (addSudo) {
          const sudoersPath = `/etc/sudoers.d/deployed-${id}`;
          try {
            await writeFile(sudoersPath, `${serviceUser} ALL=(root) NOPASSWD: ${cmdNoSudo}\n`, { encoding: 'utf8', mode: 0o440 });
            await chmod(sudoersPath, 0o440);
            await execFileAsync('visudo', ['-cf', sudoersPath], { timeout: 10_000, windowsHide: true });
            console.log(`Configured sudoers: ${sudoersPath}`);
          } catch (err) {
            await rm(sudoersPath, { force: true }).catch(() => {});
            console.log(`Could not configure sudoers automatically: ${err.message}`);
            console.log(`Add manually: ${serviceUser} ALL=(root) NOPASSWD: ${cmdNoSudo}`);
          }
        }
      } else {
        console.log('\nNote: your deploy command uses sudo — make sure NOPASSWD is configured in /etc/sudoers.d/ for:');
        console.log(`  ${cmdNoSudo}`);
      }
    }

    if (accessMode === '2' || accessMode === '3') {
      try {
        await access('/etc/nginx', fsConstants.W_OK);
        const nginxDir = '/etc/nginx/deployed';
        await mkdir(nginxDir, { recursive: true });
        if (accessMode === '2') {
          const confPath = join(nginxDir, 'location.conf');
          await writeFile(confPath, renderNginxLocation(basePath, 6767), 'utf8');
          console.log(`Wrote nginx snippet to ${confPath}`);
          console.log(`Next (nginx): add \`include ${nginxDir}/*.conf;\` inside ${domain}'s HTTPS server { ... } block, then run:`);
          console.log('  sudo nginx -t && sudo systemctl reload nginx');
        } else {
          const confPath = join(nginxDir, `${domain}.conf`);
          await writeFile(confPath, renderNginxSubdomain(domain, 6767), 'utf8');
          console.log(`Wrote nginx server block to ${confPath}`);
          if (isRoot) {
            const enableNow = (await ask(`Enable nginx site and issue HTTPS certificate (certbot) for ${domain} now? (y/n)`, 'y')).toLowerCase().startsWith('y');
            if (enableNow) {
              try {
                await access('/etc/nginx/sites-enabled', fsConstants.W_OK);
                const enabledPath = `/etc/nginx/sites-enabled/${domain}.conf`;
                await rm(enabledPath, { force: true });
                await symlink(confPath, enabledPath);
              } catch {
                /* sites-enabled not present on this distro */
              }
              try {
                await execFileAsync('nginx', ['-t'], { timeout: 15_000, windowsHide: true });
                await execFileAsync('systemctl', ['reload', 'nginx'], { timeout: 15_000, windowsHide: true });
                console.log(`Enabled nginx site for ${domain}.`);
                rl.pause();
                try {
                  let hasNginxPlugin = false;
                  try {
                    const { stdout: pluginsOut } = await execFileAsync('certbot', ['plugins'], { timeout: 10_000, windowsHide: true });
                    hasNginxPlugin = /\bnginx\b/iu.test(pluginsOut);
                  } catch {
                    /* certbot not installed or plugins check failed */
                  }
                  if (!hasNginxPlugin) {
                    console.log('Installing python3-certbot-nginx...');
                    await runInteractive('apt-get', ['update']);
                    await runInteractive('apt-get', ['install', '-y', 'python3-certbot-nginx']);
                  }
                  await runInteractive('certbot', ['--nginx', '-d', domain]);
                } catch (certErr) {
                  console.log(`Certbot did not finish automatically: ${certErr.message}`);
                  console.log(`Run manually: sudo certbot --nginx -d ${domain}`);
                } finally {
                  rl.resume();
                }
              } catch (nginxErr) {
                console.log(`Nginx setup failed: ${nginxErr.message}`);
                console.log(`Run manually: sudo nginx -t && sudo systemctl reload nginx && sudo certbot --nginx -d ${domain}`);
              }
            }
          } else {
            console.log(`Next (nginx): link/include ${confPath} and run \`sudo nginx -t && sudo systemctl reload nginx\`.`);
          }
        }
      } catch {
        console.log(`Next (nginx): copy ${join(root, 'deploy', accessMode === '2' ? 'nginx-location.conf' : 'nginx-subdomain.conf')} into /etc/nginx/ and reload nginx.`);
      }
    }

    let restarted = false;
    if (isRoot) {
      try {
        await execFileAsync('systemctl', ['restart', 'deployed'], { timeout: 15_000, windowsHide: true });
        console.log('Restarted deployed service.');
        restarted = true;
      } catch {
        /* service not installed yet (e.g. during install.sh before unit creation) */
      }
    }

    const panelUrl = domain ? `https://${domain}${basePath}/` : 'http://127.0.0.1:6767/';
    if (restarted) {
      console.log(`\nReady! Open ${panelUrl}`);
    } else {
      console.log(`\nNext: deployed serve --config ${absPath} (or \`sudo systemctl restart deployed\`)`);
    }
  } finally {
    rl.close();
  }
}

async function runSetPassword(configPath) {
  const absPath = resolve(configPath);
  const raw = await readRawConfig(absPath);
  const pw = await promptNewPassword(`New password (${MIN_PASSWORD_LEN}+ chars): `);
  raw.auth = { ...(raw.auth && typeof raw.auth === 'object' ? raw.auth : {}), passwordHash: await hashPassword(pw) };
  await saveRawConfig(absPath, raw, dirname(absPath));
  console.log(`Updated password in ${absPath}`);
  try {
    await execFileAsync('systemctl', ['restart', 'deployed'], { timeout: 15_000, windowsHide: true });
    console.log('Restarted deployed systemd service.');
  } catch {
    console.log('Restart deployed to apply the new password.');
  }
}

async function runMaintenanceNginx(argv) {
  const action = argv[0];
  if (action !== 'apply' && action !== 'remove') {
    console.error('usage: deployed maintenance-nginx <apply|remove> --config <path> --project <id> --nginx-config <abs-path>');
    process.exit(2);
  }
  const allowed = new Set(['--config', '--project', '--nginx-config']);
  const opts = {};
  for (let i = 1; i < argv.length; i += 2) {
    const flag = argv[i];
    const val = argv[i + 1];
    if (!allowed.has(flag) || typeof val !== 'string' || val === '' || Object.hasOwn(opts, flag)) {
      console.error(`invalid or duplicate argument: ${flag ?? ''}`);
      process.exit(2);
    }
    opts[flag] = val;
  }
  const configPath = opts['--config'];
  const projectId = opts['--project'];
  const nginxConfigPath = opts['--nginx-config'];
  if (!configPath || !projectId || !nginxConfigPath) {
    console.error('missing required flags: --config, --project, --nginx-config');
    process.exit(2);
  }
  if (!ID.test(projectId)) {
    console.error(`invalid project id: ${projectId}`);
    process.exit(2);
  }
  if (!isAbsolute(nginxConfigPath)) {
    console.error('--nginx-config must be an absolute path');
    process.exit(2);
  }
  const config = await loadConfig(resolve(configPath));
  const proj = config.projects.find((p) => p.id === projectId);
  if (!proj) {
    console.error(`no project "${projectId}"`);
    process.exit(1);
  }
  const result = action === 'apply'
    ? await applyMaintenanceToNginx(proj, { configPath: nginxConfigPath, dataDir: config.dataDir, backup: false })
    : await removeMaintenanceFromNginx(proj, { configPath: nginxConfigPath, dataDir: config.dataDir, backup: false });
  console.log(JSON.stringify(result));
}

async function runDoctor(configPath) {
  const absPath = resolve(configPath);
  const config = await loadConfig(absPath);
  const fixFull = process.argv.includes('--fix');
  const fixPerms = process.argv.includes('--fix-perms');
  if (fixFull || fixPerms) {
    const user = option('--user', null);
    await fixAll(config, {
      serviceUser: user,
      configPath: absPath,
      binPath: join(root, 'bin', 'deployed.mjs'),
      nodePath: process.execPath,
      permsOnly: fixPerms && !fixFull,
    });
    if (fixFull) console.log(`Done. Verify with: sudo -u ${user || 'deploy'} deployed doctor --config ${absPath}`);
    return;
  }
  const report = await diagnoseAll(config, { configPath: absPath, binPath: join(root, 'bin', 'deployed.mjs') });
  console.log(`Running as user: ${report.user}${report.uid !== null ? ` (uid=${report.uid})` : ''}`);
  if (report.system?.checks?.length) {
    console.log('\n[system] System');
    for (const c of report.system.checks) {
      const tag = c.ok ? '[OK]' : c.level === 'warn' ? '[WARN]' : '[FAIL]';
      console.log(`  ${tag} ${c.label}: ${c.detail}`);
      if (!c.ok && c.fix) console.log(`         fix: ${c.fix}`);
    }
  }
  for (const proj of report.projects) {
    console.log(`\n[${proj.id}] ${proj.name}`);
    for (const c of proj.checks) {
      const tag = c.ok ? '[OK]' : c.level === 'warn' ? '[WARN]' : '[FAIL]';
      console.log(`  ${tag} ${c.label}: ${c.detail}`);
      if (!c.ok && c.fix) console.log(`         fix: ${c.fix}`);
    }
  }
  if (!report.ok) process.exit(1);
}

async function runUpdate() {
  console.log(`Updating deployed in ${root}...`);
  const gitOpts = { timeout: 60_000, windowsHide: true };
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    const st = await stat(root);
    if (st.uid !== 0) {
      gitOpts.uid = st.uid;
      gitOpts.gid = st.gid;
      gitOpts.env = { ...process.env, HOME: '/tmp', XDG_CONFIG_HOME: '/tmp', GIT_CONFIG_GLOBAL: '/dev/null' };
    }
  }
  const { stdout, stderr } = await execFileAsync('git', ['-c', `safe.directory=${root}`, '-C', root, 'pull', '--ff-only'], gitOpts);
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  await syntaxCheckAll(root);
  console.log('Syntax check passed.');
  try {
    await execFileAsync('systemctl', ['restart', 'deployed'], { timeout: 15_000, windowsHide: true });
    console.log('Restarted deployed systemd service.');
  } catch {
    console.log('Run `sudo systemctl restart deployed` (or restart your daemon process) to apply the update.');
  }
}

async function serve(config, configPath) {
  const bus = new EventEmitter();
  bus.setMaxListeners(100);
  const store = new Store(config.dataDir);
  const daemonLog = new DaemonLog(join(config.dataDir, 'daemon.log'));
  const say = (line) => {
    const msg = `${stamp()} ${line}`;
    console.log(msg);
    daemonLog.push(msg);
  };

  const scheduler = new Scheduler({ config, store, bus, log: say });
  const monitor = new Monitor({ config, scheduler, dataDir: config.dataDir });
  const jobScheduler = new JobScheduler({ config, dataDir: config.dataDir, bus, log: say });
  const versionWatcher = new CodeWatcher(root);
  await versionWatcher.init();
  const fleetManager = new FleetManager({ config, scheduler, monitor, versionWatcher, log: say });

  let stopping = false;
  let server;
  const shutdown = async (signal, exitCode = 0) => {
    if (stopping) return;
    stopping = true;
    say(`${signal}: no new runs; waiting for the one in progress`);
    versionWatcher.stop();
    fleetManager.stop();
    monitor.stop();
    server?.close();
    server?.closeAllConnections?.();
    await Promise.all([scheduler.stop(), jobScheduler.stop()]);
    process.exit(exitCode);
  };

  const onConfigReload = async (nextConfig) => {
    say('reloading configuration');
    await scheduler.reloadConfig(nextConfig);
    monitor.reloadConfig(nextConfig);
    await jobScheduler.reloadConfig(nextConfig);
    fleetManager.reloadConfig(nextConfig);
  };

  const onSelfUpdate = () =>
    versionWatcher.selfUpdate({
      scheduler,
      log: say,
      onRestart: () => shutdown('SELF_UPDATE', 75),
    });

  server = createApp({
    config,
    configPath,
    scheduler,
    store,
    monitor,
    jobScheduler,
    fleetManager,
    versionWatcher,
    daemonLog,
    bus,
    webDir: join(root, 'web'),
    binPath: join(root, 'bin', 'deployed.mjs'),
    onConfigReload,
    onSelfUpdate,
    onDoctorFix: async () => {
      const res = await runWebDoctorFix(configPath, { binPath: join(root, 'bin', 'deployed.mjs') });
      if (res?.needsRestart) {
        setTimeout(() => shutdown('DOCTOR_FIX', 75), 400);
      }
      return res;
    },
    log: say,
  });

  await scheduler.start();
  await jobScheduler.start();
  monitor.start();
  fleetManager.start();
  versionWatcher.startWatching({
    enabled: config.selfUpdate?.autoReloadCode !== false,
    scheduler,
    log: say,
    onRestart: () => shutdown('CODE_RELOAD', 75),
  });

  await new Promise((resolveListen) => server.listen(config.listen.port, config.listen.host, resolveListen));
  say(`listening on http://${config.listen.host}:${config.listen.port}${config.basePath || '/'} for ${config.projects.map((p) => p.id).join(', ')}`);

  process.on('SIGTERM', () => shutdown('SIGTERM', 0));
  process.on('SIGINT', () => shutdown('SIGINT', 0));
}

async function main() {
  const command = process.argv[2];
  if (command === 'hash-password') {
    let password = '';
    if (process.stdin.isTTY) {
      while (true) {
        password = await readPassword(`Password (${MIN_PASSWORD_LEN}+ chars): `);
        if (password.length >= MIN_PASSWORD_LEN) break;
        console.error(`Too short (need at least ${MIN_PASSWORD_LEN} characters). Try again.`);
      }
    } else {
      password = await readPassword();
      if (password.length < MIN_PASSWORD_LEN) {
        console.error(`Use at least ${MIN_PASSWORD_LEN} characters.`);
        process.exit(1);
      }
    }
    console.log(await hashPassword(password));
    return;
  }
  const configPath = option('--config', process.env.DEPLOYED_CONFIG ?? 'deployed.json');
  if (command === 'init') {
    await runInit(configPath);
    return;
  }
  if (command === 'add') {
    await runAdd(configPath, { binPath: join(root, 'bin', 'deployed.mjs') });
    return;
  }
  if (command === 'set-password') {
    await runSetPassword(configPath);
    return;
  }
  if (command === 'update') {
    await runUpdate();
    return;
  }
  if (command === 'doctor') {
    await runDoctor(configPath);
    return;
  }
  if (command === 'maintenance-nginx') {
    await runMaintenanceNginx(process.argv.slice(3));
    return;
  }
  if (command !== 'serve' && command !== 'check') {
    console.error('usage: deployed serve|check|init|add|set-password|doctor [--config deployed.json] | deployed update | deployed hash-password');
    process.exit(2);
  }
  const config = await loadConfig(configPath);
  if (command === 'check') {
    console.log(`ok: ${config.projects.length} project(s): ${config.projects.map((p) => p.id).join(', ')}`);
    return;
  }
  await serve(config, resolve(configPath));
}

main().catch((error) => {
  console.error(error instanceof ConfigError ? error.message : error.stack ?? error);
  process.exit(1);
});
