import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, chmod, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const MIN_PASSWORD_LEN = 6;
export const PUBLIC_MIN_PASSWORD_LEN = 8;

const PW_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789-_';

export function generateStrongPassword(length = 16) {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += PW_ALPHABET[bytes[i] % PW_ALPHABET.length];
  }
  return out;
}

export function isPortAvailable(port, host = '127.0.0.1') {
  return new Promise((res) => {
    const srv = createServer();
    srv.unref();
    srv.once('error', () => res(false));
    srv.once('listening', () => srv.close(() => res(true)));
    srv.listen(port, host);
  });
}

export function readPassword(promptText = 'Password: ', rl = null) {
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
        if (ch === '\u0003') { cleanup(); process.stdout.write('\n'); process.exit(130); }
        if (ch === '\r' || ch === '\n') { cleanup(); process.stdout.write('\n'); resolvePw(chars.join('')); return; }
        if (ch === '\u007f' || ch === '\b') {
          if (chars.length > 0) { chars.pop(); process.stdout.write('\b \b'); }
          continue;
        }
        if (ch >= ' ') { chars.push(ch); process.stdout.write('*'); }
      }
    };
    process.stdin.on('data', onData);
  });
}

export async function promptNewPassword(promptLabel = `Password (${MIN_PASSWORD_LEN}+ chars): `, rl = null, minLen = MIN_PASSWORD_LEN) {
  if (!process.stdin.isTTY) {
    const pw = await readPassword();
    if (pw.length < minLen) {
      console.error(`Use at least ${minLen} characters.`);
      process.exit(1);
    }
    return pw;
  }
  while (true) {
    const pw = await readPassword(promptLabel, rl);
    if (pw.length < minLen) {
      console.log(`  Too short (need at least ${minLen} characters). Try again.`);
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

export function renderNginxLocation(basePath, port) {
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

export function renderNginxSubdomain(domain, port) {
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

export async function lookupUser(matchFn) {
  try {
    const passwd = await readFile('/etc/passwd', 'utf8');
    for (const line of passwd.split('\n')) {
      const parts = line.split(':');
      if (parts.length >= 4 && matchFn(parts)) {
        return { user: parts[0], uid: Number(parts[2]), gid: Number(parts[3]) };
      }
    }
  } catch {
    /* /etc/passwd unavailable */
  }
  return null;
}

export async function detectServiceOwner(workdir, root) {
  if (process.env.DEPLOYED_USER) {
    return (await lookupUser((p) => p[0] === process.env.DEPLOYED_USER)) || { user: process.env.DEPLOYED_USER, uid: null, gid: null };
  }
  for (const dir of [workdir, root]) {
    if (!dir) continue;
    try {
      const st = await stat(dir);
      if (st.uid !== 0) {
        const owner = await lookupUser((p) => Number(p[2]) === st.uid);
        if (owner) return owner;
      }
    } catch {
      /* ignore missing dir */
    }
  }
  return { user: 'deploy', uid: null, gid: null };
}

export async function detectProjectDefaults(id, workdir) {
  let repo = 'https://github.com/org/repo.git';
  let branch = 'main';
  let deployCmd = 'npm run build';
  if (workdir) {
    const runGit = (...args) =>
      execFileAsync('git', ['-c', `safe.directory=${workdir}`, '-C', workdir, ...args], { timeout: 5_000, windowsHide: true })
        .then((r) => r.stdout.trim())
        .catch(() => '');
    repo = (await runGit('remote', 'get-url', 'origin')) || repo;
    const b = await runGit('rev-parse', '--abbrev-ref', 'HEAD');
    if (b && b !== 'HEAD') branch = b;
    const candidates = [
      { path: join(workdir, 'scripts', 'update.mjs'), cmd: `sudo -n /usr/bin/node ${join(workdir, 'scripts', 'update.mjs')}` },
      { path: join(workdir, 'scripts', 'deploy.mjs'), cmd: `node ${join(workdir, 'scripts', 'deploy.mjs')}` },
      { path: join(workdir, 'scripts', 'deploy.sh'), cmd: `bash ${join(workdir, 'scripts', 'deploy.sh')}` },
    ];
    for (const c of candidates) {
      if (await access(c.path, fsConstants.F_OK).then(() => true, () => false)) { deployCmd = c.cmd; break; }
    }
  }
  const unitSet = new Set();
  for (const args of [
    ['list-units', '--type=service', '--state=running', '--no-legend', '--no-pager', `${id}*.service`],
    ['list-unit-files', '--type=service', '--no-legend', '--no-pager', `${id}*.service`],
  ]) {
    if (unitSet.size > 0) break;
    const out = await execFileAsync('systemctl', args, { timeout: 5_000, windowsHide: true }).then((r) => r.stdout).catch(() => '');
    for (const line of out.split('\n')) {
      const name = line.trim().split(/\s+/u)[0];
      if (name?.endsWith('.service') && !name.includes('@')) unitSet.add(name);
    }
  }
  return { repo, branch, deployCmd, unitsDefault: [...unitSet].join(', ') };
}

export function runInteractive(cmd, args) {
  return new Promise((res, rej) => {
    const child = spawn(cmd, args, { stdio: 'inherit', windowsHide: true });
    child.on('error', rej);
    child.on('exit', (code) => (code === 0 ? res() : rej(new Error(`${cmd} exited with code ${code}`))));
  });
}

export async function writeSudoersAtomic(sudoersPath, content) {
  const tmp = `${sudoersPath}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, content, { encoding: 'utf8', mode: 0o440 });
    await chmod(tmp, 0o440);
    await execFileAsync('visudo', ['-cf', tmp], { timeout: 10_000, windowsHide: true });
    await rename(tmp, sudoersPath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export function buildInitProject(preset, { id, repo, branch, workdir, deployCmd, unitList, healthUrl, publicUrl }) {
  const unit = unitList[0] || '';
  const project = { id, name: id, repo, branch, pollSeconds: 30, autoDeploy: true };
  if (preset === 'node-releases') {
    project.strategy = 'releases';
    project.steps = [{ name: 'install', run: 'npm ci --omit=dev' }, { name: 'build', run: 'npm run build' }];
    project.release = {
      dir: `/var/www/${id}`,
      keep: 5,
      ...(unit ? { restart: `sudo systemctl restart ${unit}` } : {}),
      ...(healthUrl ? { health: { url: healthUrl, timeoutSec: 60, intervalSec: 2 } } : {}),
    };
  } else {
    project.strategy = 'command';
    project.workdir = workdir;
    project.autoRollback = 'onHealthFail';
    if (preset === 'python-systemd') {
      project.steps = [{ name: 'install', run: 'pip install -r requirements.txt' }, ...(unit ? [{ name: 'restart', run: `sudo systemctl restart ${unit}` }] : [])];
    } else if (preset === 'docker-compose') {
      project.steps = [{ name: 'build', run: 'docker compose build' }, { name: 'up', run: 'docker compose up -d' }];
    } else if (preset === 'custom') {
      project.steps = [{ name: 'Deploy', run: deployCmd, timeoutSec: 1800 }];
    } else {
      project.steps = [{ name: 'install', run: 'npm install' }, { name: 'build', run: 'npm run build' }, ...(unit ? [{ name: 'restart', run: `sudo systemctl restart ${unit}` }] : [])];
    }
    if (healthUrl) project.release = { health: { url: healthUrl, timeoutSec: preset === 'docker-compose' ? 90 : 60, intervalSec: preset === 'docker-compose' ? 3 : 2 } };
  }
  if (unitList.length > 0) {
    project.primaryUnit = unit;
    project.units = unitList.map((u) => {
      const short = u.replace(/\.service$/u, '');
      return { id: short, label: short, unit: u, allowControl: true };
    });
  }
  const chain = unitList.map((u) => {
    const short = u.replace(/\.service$/u, '');
    return { id: `unit_${short.replace(/[^a-z0-9_-]/giu, '_')}`, label: short, type: 'systemd', unit: u };
  });
  if (healthUrl) chain.push({ id: 'local_http', label: 'local', type: 'http', url: healthUrl, status: 200 });
  if (publicUrl) chain.push({ id: 'public_url', label: 'public', type: 'http', url: publicUrl });
  if (chain.length > 0) project.monitor = { chain };
  return project;
}
