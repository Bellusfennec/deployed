import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { readdir, readFile, readlink, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const UNSAFE_PATHS = new Set([
  '',
  '/',
  '/etc',
  '/opt',
  '/var',
  '/var/lib',
  '/usr',
  '/root',
  '/home',
  '/tmp',
]);

export function assertSafePath(dir, label = 'path') {
  const normalized = String(dir ?? '').trim().replace(/\/+$/u, '');
  if (UNSAFE_PATHS.has(normalized)) {
    throw new Error(`Refusing to remove unsafe ${label}: '${dir}'`);
  }
  return dir;
}

export function parseSystemdUnit(content) {
  const out = {};
  for (const raw of String(content ?? '').split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (key === 'User') out.serviceUser = val;
    else if (key === 'Group') out.serviceGroup = val;
    else if (key === 'WorkingDirectory') out.installDir = val;
    else if (key === 'ExecStart') {
      const m = /--config\s+(?:"([^"]+)"|'([^']+)'|(\S+))/u.exec(val);
      if (m) out.configFile = m[1] || m[2] || m[3];
    }
  }
  return out;
}

function computePanelUrl(rawCfg) {
  if (!rawCfg || typeof rawCfg !== 'object') return 'http://127.0.0.1:6767/';
  const baseRaw = typeof rawCfg.basePath === 'string' ? rawCfg.basePath.replace(/^\/+|\/+$/gu, '') : '';
  const basePath = baseRaw ? `/${baseRaw}` : '';
  const allowed = Array.isArray(rawCfg.allowedHosts) ? rawCfg.allowedHosts.find((h) => typeof h === 'string' && h.trim()) : null;
  if (allowed) return `https://${allowed.trim()}${basePath}/`;
  const host = rawCfg.listen?.host || '127.0.0.1';
  const port = rawCfg.listen?.port || 6767;
  return `http://${host}:${port}${basePath}/`;
}

export function detectInstallation({
  env = process.env,
  servicePath = '/etc/systemd/system/deployed.service',
  fsImpl = { existsSync, readFileSync },
} = {}) {
  let unit = {};
  let hasUnit = false;
  try {
    if (fsImpl.existsSync(servicePath)) {
      hasUnit = true;
      unit = parseSystemdUnit(fsImpl.readFileSync(servicePath, 'utf8'));
    }
  } catch {
    /* ignore unreadable unit */
  }

  const installDir = env.DEPLOYED_DIR || unit.installDir || '/opt/deployed';
  const defaultConfigFile = unit.configFile || '/etc/deployed/deployed.json';
  const configDir = env.DEPLOYED_CONFIG_DIR || dirname(defaultConfigFile);
  const configFile = env.DEPLOYED_CONFIG_DIR ? join(env.DEPLOYED_CONFIG_DIR, 'deployed.json') : defaultConfigFile;
  const serviceUser = env.DEPLOYED_USER || unit.serviceUser || 'deployed';
  const serviceGroup = unit.serviceGroup || serviceUser;

  let rawCfg = null;
  try {
    if (fsImpl.existsSync(configFile)) {
      rawCfg = JSON.parse(fsImpl.readFileSync(configFile, 'utf8'));
    }
  } catch {
    /* ignore invalid or unreadable config */
  }

  const dataDir = env.DEPLOYED_DATA_DIR || (typeof rawCfg?.dataDir === 'string' && rawCfg.dataDir.trim()) || '/var/lib/deployed';
  const panelUrl = computePanelUrl(rawCfg);
  const installed = hasUnit || Boolean(fsImpl.existsSync(join(installDir, 'bin', 'deployed.mjs')));

  return { installed, installDir, configDir, configFile, dataDir, serviceUser, serviceGroup, panelUrl };
}

export async function findActiveRuns(dataDir) {
  const active = [];
  const projectsDir = join(dataDir, 'projects');
  let projects = [];
  try {
    projects = await readdir(projectsDir);
  } catch {
    return active;
  }
  for (const projectId of projects) {
    const runsDir = join(projectsDir, projectId, 'runs');
    let files = [];
    try {
      files = await readdir(runsDir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      try {
        const rec = JSON.parse(await readFile(join(runsDir, file), 'utf8'));
        if (rec && rec.status === 'running') {
          active.push({
            projectId,
            runId: rec.id || file.slice(0, -5),
            startedAt: rec.startedAt || null,
          });
        }
      } catch {
        /* ignore malformed run file */
      }
    }
  }
  return active;
}

export async function waitForActiveRuns(dataDir, { ask, yes = false, log = console.log } = {}) {
  let runs = await findActiveRuns(dataDir);
  if (runs.length === 0) return true;
  log('\nWarning: active deploy(s) are currently running:');
  for (const r of runs) {
    log(`  - ${r.projectId} (${r.runId}${r.startedAt ? `, started ${r.startedAt}` : ''})`);
  }
  log('Stopping mid-deploy can leave an application half-switched.');
  if (yes || !process.stdin.isTTY || !ask) return true;

  while (runs.length > 0) {
    const choice = (await ask('Action: [w]ait until finished, [f]orce stop, [a]bort', 'w')).toLowerCase();
    if (choice.startsWith('a')) return false;
    if (choice.startsWith('f')) return true;
    log('Waiting for active deploy(s) to finish...');
    while (runs.length > 0) {
      await new Promise((r) => setTimeout(r, 2000));
      runs = await findActiveRuns(dataDir);
    }
    log('All active deploys have finished.');
  }
  return true;
}

export async function findNginxArtifacts({
  nginxDir = '/etc/nginx/deployed',
  sitesEnabledDir = '/etc/nginx/sites-enabled',
} = {}) {
  const files = [];
  const symlinks = [];
  try {
    const entries = await readdir(nginxDir);
    for (const name of entries) files.push(join(nginxDir, name));
  } catch {
    /* nginxDir does not exist */
  }
  try {
    const entries = await readdir(sitesEnabledDir);
    const prefix = `${nginxDir.replace(/\/+$/u, '')}/`;
    for (const name of entries) {
      const full = join(sitesEnabledDir, name);
      try {
        const target = await readlink(full);
        const absTarget = resolve(dirname(full), target);
        if (target.startsWith(prefix) || absTarget.startsWith(prefix)) {
          symlinks.push(full);
        }
      } catch {
        /* not a symlink */
      }
    }
  } catch {
    /* sitesEnabledDir does not exist */
  }
  return { nginxDir, files, symlinks };
}

export async function cleanupNginxArtifacts(artifacts, { dryRun = false, log = console.log } = {}) {
  if (!artifacts || (artifacts.files.length === 0 && artifacts.symlinks.length === 0)) return false;
  if (dryRun) {
    log('  [dry-run] Would remove nginx artifacts and reload nginx.');
    return true;
  }
  for (const link of artifacts.symlinks) {
    await rm(link, { force: true }).catch(() => {});
  }
  await rm(artifacts.nginxDir, { recursive: true, force: true }).catch(() => {});
  try {
    await execFileAsync('nginx', ['-t'], { timeout: 15_000, windowsHide: true });
    await execFileAsync('systemctl', ['reload', 'nginx'], { timeout: 15_000, windowsHide: true });
    log('Removed nginx configs and reloaded nginx.');
    return true;
  } catch (err) {
    log(`Removed nginx configs, but nginx test/reload did not succeed: ${err.message}`);
    log('Run manually: sudo nginx -t && sudo systemctl reload nginx');
    return false;
  }
}

export async function checkUserRemovalSafety(serviceUser, { passwdPath = '/etc/passwd', unitsDir = '/etc/systemd/system' } = {}) {
  if (!serviceUser || serviceUser === 'root') {
    return { safe: false, reason: 'Refusing to remove root user.', otherUnits: [] };
  }
  let uid = null;
  try {
    const passwd = await readFile(passwdPath, 'utf8');
    for (const line of passwd.split(/\r?\n/u)) {
      const parts = line.split(':');
      if (parts[0] === serviceUser && parts.length >= 4) {
        uid = Number(parts[2]);
        break;
      }
    }
  } catch {
    /* ignore */
  }
  if (uid === 0) {
    return { safe: false, reason: `User "${serviceUser}" has UID 0 (root).`, otherUnits: [] };
  }
  const otherUnits = [];
  try {
    const entries = await readdir(unitsDir);
    for (const name of entries) {
      if (!name.endsWith('.service') || name === 'deployed.service') continue;
      try {
        const text = await readFile(join(unitsDir, name), 'utf8');
        if (text.split(/\r?\n/u).some((l) => l.trim() === `User=${serviceUser}`)) otherUnits.push(name);
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  if (uid !== null && uid >= 1000) {
    return { safe: false, reason: `User "${serviceUser}" (UID ${uid}) looks like a regular login account.`, otherUnits };
  }
  if (otherUnits.length > 0) {
    return { safe: false, reason: `User "${serviceUser}" is used by other systemd unit(s): ${otherUnits.join(', ')}.`, otherUnits };
  }
  return { safe: true, reason: null, otherUnits: [] };
}
