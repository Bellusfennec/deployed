import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, chmod, chown, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { promisify } from 'node:util';
import { remoteHead } from './git.mjs';

const execFileAsync = promisify(execFile);

/** Current process OS identity (safe on Windows where getuid/getgid do not exist). */
export function currentIdentity() {
  let user = 'unknown';
  try {
    user = userInfo().username || 'unknown';
  } catch {
    user = process.env.USER || process.env.USERNAME || 'unknown';
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const gid = typeof process.getgid === 'function' ? process.getgid() : null;
  return { user, uid, gid, isRoot: uid === 0 };
}

/** Distinguish missing paths from permission errors instead of collapsing both to false. */
export async function probePath(target, mode = fsConstants.F_OK) {
  try {
    await access(target, mode);
    return 'ok';
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return 'missing';
    if (error?.code === 'EACCES' || error?.code === 'EPERM') return 'denied';
    return 'error';
  }
}

function ancestorChain(targetPath) {
  const abs = resolve(targetPath);
  const { root } = parse(abs);
  const chain = [];
  let cur = abs;
  while (cur && cur !== root) {
    chain.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (root) chain.push(root);
  return chain.reverse();
}

/**
 * Checks whether the current user can traverse every existing ancestor of `targetDir`
 * and access/write `targetDir` (or its nearest existing parent if `targetDir` does not exist yet).
 */
export async function diagnosePathAccess(targetDir, { needWrite = true } = {}) {
  const identity = currentIdentity();
  const abs = resolve(targetDir);
  const ancestors = ancestorChain(dirname(abs));

  for (const dir of ancestors) {
    const exists = await probePath(dir, fsConstants.F_OK);
    if (exists === 'missing') break;
    if (exists === 'denied') {
      return {
        ok: false,
        code: 'EACCES',
        blockedPath: dir,
        ...identity,
        message: `permission denied accessing ${dir} as user "${identity.user}"`,
        fixCmd: `sudo deployed doctor --fix (or: sudo chmod o+x "${dir}")`,
      };
    }
    const execOk = await probePath(dir, fsConstants.X_OK);
    if (execOk === 'denied') {
      return {
        ok: false,
        code: 'EACCES',
        blockedPath: dir,
        ...identity,
        message: `permission denied traversing ${dir} as user "${identity.user}"`,
        fixCmd: `sudo deployed doctor --fix (or: sudo chmod o+x "${dir}")`,
      };
    }
  }

  const targetState = await probePath(abs, fsConstants.F_OK);
  if (targetState === 'denied') {
    return {
      ok: false,
      code: 'EACCES',
      blockedPath: abs,
      ...identity,
      message: `permission denied accessing ${abs} as user "${identity.user}"`,
      fixCmd: 'sudo deployed doctor --fix',
    };
  }

  if (targetState === 'ok') {
    const mode = needWrite ? fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK : fsConstants.R_OK | fsConstants.X_OK;
    const rwOk = await probePath(abs, mode);
    if (rwOk === 'denied') {
      return {
        ok: false,
        code: 'EACCES',
        blockedPath: abs,
        ...identity,
        message: `user "${identity.user}" lacks ${needWrite ? 'read/write' : 'read'} access to ${abs}`,
        fixCmd: 'sudo deployed doctor --fix',
      };
    }
    return { ok: true, code: 'OK', exists: true, ...identity };
  }

  // Target does not exist yet: check the nearest existing parent for write+exec access.
  let nearestParent = dirname(abs);
  while (nearestParent) {
    const parentState = await probePath(nearestParent, fsConstants.F_OK);
    if (parentState === 'ok') {
      const writeMode = needWrite ? fsConstants.W_OK | fsConstants.X_OK : fsConstants.X_OK;
      const canWrite = await probePath(nearestParent, writeMode);
      if (canWrite === 'denied') {
        return {
          ok: false,
          code: 'EACCES',
          blockedPath: nearestParent,
          ...identity,
          message: `user "${identity.user}" cannot create ${abs} (no write access to ${nearestParent})`,
          fixCmd: 'sudo deployed doctor --fix',
        };
      }
      return { ok: true, code: 'ENOENT', exists: false, ...identity };
    }
    if (parentState === 'denied') {
      return {
        ok: false,
        code: 'EACCES',
        blockedPath: nearestParent,
        ...identity,
        message: `permission denied accessing ${nearestParent} as user "${identity.user}"`,
        fixCmd: `sudo deployed doctor --fix (or: sudo chmod o+x "${nearestParent}")`,
      };
    }
    const next = dirname(nearestParent);
    if (next === nearestParent) break;
    nearestParent = next;
  }

  return { ok: true, code: 'ENOENT', exists: false, ...identity };
}

function projectNeedsSudo(project) {
  const stepLists = [project.preDeploy, project.steps, project.postDeploy, project.rollbackSteps];
  const hasSudoStep = stepLists.some((list) =>
    (list ?? []).some((s) => typeof s?.run === 'string' && /(?:^|\s|&&|;|\|)sudo\s/u.test(s.run)),
  );
  const hasControlUnit = (project.units ?? []).some((u) => u?.allowControl === true);
  return hasSudoStep || hasControlUnit;
}

/** Checks if the active yarn/pnpm/npm major version matches package.json "packageManager". */
export async function checkPackageManager(workdir, { runner = execFileAsync } = {}) {
  let raw;
  try {
    raw = await readFile(join(workdir, 'package.json'), 'utf8');
  } catch {
    return null;
  }
  let pkg;
  try {
    pkg = JSON.parse(raw);
  } catch {
    return null;
  }
  const m = typeof pkg?.packageManager === 'string'
    ? /^(yarn|pnpm|npm)@(\d+(?:\.\d+)*)/u.exec(pkg.packageManager.trim())
    : null;
  if (!m) return null;
  const [, tool, expected] = m;
  const expectedMajor = expected.split('.')[0];
  let actual = '';
  try {
    const { stdout } = await runner(tool, ['--version'], { cwd: workdir, timeout: 5000, windowsHide: true });
    actual = String(stdout ?? '').trim().split(/\s+/u)[0] || '';
  } catch {
    actual = '';
  }
  const actualMajor = actual.split('.')[0];
  if (!actual || actualMajor !== expectedMajor) {
    const user = currentIdentity().user;
    return {
      id: 'pkg_manager',
      label: 'packageManager',
      ok: false,
      level: 'bad',
      detail: `package.json requires ${tool}@${expected}, but "${tool} --version" returned ${actual || 'not found'}`,
      fix: `sudo corepack enable && sudo -u ${user} corepack prepare ${tool}@${expected} --activate`,
    };
  }
  return {
    id: 'pkg_manager',
    label: 'packageManager',
    ok: true,
    level: 'ok',
    detail: `${tool} ${actual} (matches ${tool}@${expected})`,
  };
}

/** Checks whether the config directory and config file (if present) are readable/writable by the current user. */
export async function checkConfigWritable(configPath) {
  const absConfig = resolve(configPath);
  const cfgDir = dirname(absConfig);
  const fix = `sudo deployed doctor --fix --config ${absConfig}`;
  const dirDiag = await diagnosePathAccess(cfgDir, { needWrite: true });
  if (!dirDiag.ok) {
    return { ok: false, path: absConfig, dir: cfgDir, message: dirDiag.message, fix };
  }
  const fileState = await probePath(absConfig, fsConstants.F_OK);
  if (fileState === 'denied') {
    return {
      ok: false,
      path: absConfig,
      dir: cfgDir,
      message: `permission denied accessing ${absConfig} as user "${dirDiag.user}"`,
      fix,
    };
  }
  if (fileState === 'ok') {
    const rw = await probePath(absConfig, fsConstants.R_OK | fsConstants.W_OK);
    if (rw === 'denied') {
      return {
        ok: false,
        path: absConfig,
        dir: cfgDir,
        message: `user "${dirDiag.user}" lacks read/write access to ${absConfig}`,
        fix,
      };
    }
  }
  return {
    ok: true,
    path: absConfig,
    dir: cfgDir,
    message: `${absConfig} (writable)`,
    fix,
  };
}

/** Runs system-level permission checks: config writability, dataDir, and web doctor --fix-perms sudoers rule. */
export async function diagnoseSystem(
  config,
  { configPath = null, binPath = null, nodePath = process.execPath, runner = execFileAsync } = {},
) {
  const checks = [];
  const id = currentIdentity();
  const absConfig = configPath ? resolve(configPath) : null;
  const fixCmd = absConfig ? `sudo deployed doctor --fix --config ${absConfig}` : 'sudo deployed doctor --fix';

  if (absConfig && config?.ui?.allowConfigEdit !== false) {
    const cfgCheck = await checkConfigWritable(absConfig);
    checks.push({
      id: 'config_write',
      label: 'config',
      ok: cfgCheck.ok,
      level: cfgCheck.ok ? 'ok' : 'bad',
      detail: cfgCheck.message,
      ...(cfgCheck.ok ? {} : { fix: fixCmd }),
    });
  }

  if (config?.dataDir) {
    const dataDiag = await diagnosePathAccess(config.dataDir, { needWrite: true });
    checks.push({
      id: 'data_dir',
      label: 'dataDir',
      ok: dataDiag.ok,
      level: dataDiag.ok ? 'ok' : 'bad',
      detail: dataDiag.ok ? `${config.dataDir} (${dataDiag.exists ? 'writable' : 'will be created'})` : dataDiag.message,
      ...(dataDiag.ok ? {} : { fix: fixCmd }),
    });
  }

  if (absConfig && binPath) {
    if (process.platform === 'win32' || id.isRoot) {
      checks.push({
        id: 'web_doctor_fix',
        label: 'web fix',
        ok: true,
        level: 'ok',
        detail: id.isRoot ? 'running as root' : 'skipped on Windows',
      });
    } else {
      try {
        await runner('sudo', ['-n', '-l', nodePath, binPath, 'doctor', '--fix-perms', '--config', absConfig], {
          timeout: 5000,
          windowsHide: true,
        });
        checks.push({
          id: 'web_doctor_fix',
          label: 'web fix',
          ok: true,
          level: 'ok',
          detail: '1-click web permission fix enabled (sudoers NOPASSWD)',
        });
      } catch {
        checks.push({
          id: 'web_doctor_fix',
          label: 'web fix',
          ok: false,
          level: 'warn',
          detail: '1-click web permission fix is not enabled in sudoers yet',
          fix: fixCmd,
        });
      }
    }
  }

  return {
    ok: checks.every((c) => c.ok),
    checks,
  };
}

/** Runs filesystem, git remote, and sudo readiness checks for a single project. */
export async function diagnoseProject(project, { configAllowEdit = true } = {}) {
  const checks = [];

  if (project.strategy === 'command') {
    const dir = project.workdir;
    const diag = await diagnosePathAccess(dir, { needWrite: true });
    if (!diag.ok) {
      checks.push({
        id: 'workdir',
        label: 'workdir',
        ok: false,
        level: 'bad',
        detail: diag.message,
        fix: diag.fixCmd,
      });
    } else if (!diag.exists) {
      checks.push({
        id: 'workdir',
        label: 'workdir',
        ok: true,
        level: 'ok',
        detail: `${dir} (will be cloned on first deploy)`,
      });
    } else {
      const gitDir = join(dir, '.git');
      const gitProbe = await probePath(gitDir, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK);
      if (gitProbe === 'denied') {
        checks.push({
          id: 'workdir',
          label: 'workdir',
          ok: false,
          level: 'bad',
          detail: `user "${diag.user}" lacks read/write access to ${gitDir}`,
          fix: 'sudo deployed doctor --fix',
        });
      } else if (gitProbe === 'missing') {
        checks.push({
          id: 'workdir',
          label: 'workdir',
          ok: true,
          level: 'ok',
          detail: `${dir} (.git missing; will be cloned on first deploy)`,
        });
      } else {
        const gitCfg = join(gitDir, 'config');
        const cfgProbe = await probePath(gitCfg, fsConstants.R_OK | fsConstants.W_OK);
        if (cfgProbe === 'denied') {
          checks.push({
            id: 'workdir',
            label: 'workdir',
            ok: false,
            level: 'bad',
            detail: `user "${diag.user}" cannot write ${gitCfg} (git lock/fetch will fail)`,
            fix: 'sudo deployed doctor --fix',
          });
        } else {
          checks.push({
            id: 'workdir',
            label: 'workdir',
            ok: true,
            level: 'ok',
            detail: `${dir} (accessible)`,
          });
          const pmCheck = await checkPackageManager(dir);
          if (pmCheck) checks.push(pmCheck);
        }
      }
    }
  } else {
    const dir = project.release?.dir;
    const diag = await diagnosePathAccess(dir, { needWrite: true });
    checks.push({
      id: 'release_dir',
      label: 'release.dir',
      ok: diag.ok,
      level: diag.ok ? 'ok' : 'bad',
      detail: diag.ok ? `${dir} (${diag.exists ? 'accessible' : 'will be created'})` : diag.message,
      ...(diag.ok ? {} : { fix: diag.fixCmd }),
    });
  }

  try {
    const sha = await remoteHead(project);
    checks.push({
      id: 'git_remote',
      label: 'git remote',
      ok: true,
      level: 'ok',
      detail: `${project.branch} @ ${sha.slice(0, 7)}`,
    });
  } catch (err) {
    checks.push({
      id: 'git_remote',
      label: 'git remote',
      ok: false,
      level: 'bad',
      detail: err.message,
      fix: 'Verify git credentials (~deploy/.git-credentials) or sshKey in config',
    });
  }

  if (projectNeedsSudo(project)) {
    const id = currentIdentity();
    if (process.platform === 'win32' || id.isRoot) {
      checks.push({
        id: 'sudo',
        label: 'sudo',
        ok: true,
        level: 'ok',
        detail: id.isRoot ? 'running as root' : 'skipped on Windows',
      });
    } else {
      try {
        await execFileAsync('sudo', ['-n', '-l'], { timeout: 5000, windowsHide: true });
        checks.push({
          id: 'sudo',
          label: 'sudo',
          ok: true,
          level: 'ok',
          detail: 'sudo -n available',
        });
      } catch {
        checks.push({
          id: 'sudo',
          label: 'sudo',
          ok: false,
          level: 'warn',
          detail: 'non-interactive sudo (-n) is not permitted for this user',
          fix: 'Add NOPASSWD rules to /etc/sudoers.d/deployed for this user',
        });
      }
    }
  }

  if (project.maintenance?.enabled) {
    const maintDir = project.maintenance.dir;
    const accessRes = await diagnosePathAccess(maintDir, { needWrite: true });
    if (accessRes.ok) {
      checks.push({
        id: 'maintenance_dir',
        label: 'maintenance.dir',
        ok: true,
        level: 'ok',
        detail: `${maintDir} writable`,
      });
    } else {
      checks.push({
        id: 'maintenance_dir',
        label: 'maintenance.dir',
        ok: false,
        level: 'bad',
        detail: accessRes.message,
        fix: accessRes.fixCmd,
      });
    }
    if (project.maintenance.htmlFile) {
      const baseDir = project.workdir || project.release?.dir || '.';
      const target = isAbsolute(project.maintenance.htmlFile)
        ? project.maintenance.htmlFile
        : resolve(baseDir, project.maintenance.htmlFile);
      const htmlState = await probePath(target, fsConstants.R_OK);
      if (htmlState === 'ok') {
        checks.push({
          id: 'maintenance_html',
          label: 'maintenance.htmlFile',
          ok: true,
          level: 'ok',
          detail: target,
        });
      } else {
        checks.push({
          id: 'maintenance_html',
          label: 'maintenance.htmlFile',
          ok: false,
          level: 'warn',
          detail: `maintenance htmlFile ${htmlState === 'denied' ? 'not readable' : 'not found'}: ${target} (will fall back to default page)`,
        });
      }
    }
  }

  if (project.envFile && project.allowEnvEdit !== false && configAllowEdit !== false) {
    const baseDir = project.workdir || project.release?.dir || '.';
    const absEnv = isAbsolute(project.envFile) ? project.envFile : resolve(baseDir, project.envFile);
    const dirDiag = await diagnosePathAccess(dirname(absEnv), { needWrite: true });
    let envOk = dirDiag.ok;
    let envDetail = dirDiag.ok ? `${absEnv} (writable)` : dirDiag.message;
    if (envOk) {
      const envState = await probePath(absEnv, fsConstants.F_OK);
      if (envState === 'denied') {
        envOk = false;
        envDetail = `permission denied accessing ${absEnv} as user "${dirDiag.user}"`;
      } else if (envState === 'ok') {
        const rw = await probePath(absEnv, fsConstants.R_OK | fsConstants.W_OK);
        if (rw === 'denied') {
          envOk = false;
          envDetail = `user "${dirDiag.user}" lacks read/write access to ${absEnv}`;
        }
      } else if (envState === 'missing') {
        envDetail = `${absEnv} (will be created on save)`;
      }
    }
    checks.push({
      id: 'env_file',
      label: 'envFile',
      ok: envOk,
      level: envOk ? 'ok' : 'bad',
      detail: envDetail,
      ...(envOk ? {} : { fix: `sudo chown ${currentIdentity().user} "${absEnv}"` }),
    });
  }

  return {
    id: project.id,
    name: project.name,
    ok: checks.every((c) => c.ok),
    checks,
  };
}

/** Runs diagnostics across system paths and every configured project. */
export async function diagnoseAll(config, options = {}) {
  const identity = currentIdentity();
  const [system, projects] = await Promise.all([
    diagnoseSystem(config, options),
    Promise.all((config.projects ?? []).map((p) => diagnoseProject(p, { configAllowEdit: config.ui?.allowConfigEdit !== false }))),
  ]);
  const configCheck = system.checks.find((c) => c.id === 'config_write');
  const webFixCheck = system.checks.find((c) => c.id === 'web_doctor_fix');
  const fixCommand = options.configPath
    ? `sudo deployed doctor --fix --config ${resolve(options.configPath)}`
    : 'sudo deployed doctor --fix';
  return {
    ...identity,
    ok: system.ok && projects.every((p) => p.ok),
    system,
    projects,
    configWritable: configCheck ? configCheck.ok : true,
    webFixReady: webFixCheck ? webFixCheck.ok : true,
    fixCommand,
  };
}

export async function detectServiceUser(explicitUser, serviceFile) {
  if (explicitUser) return explicitUser;
  try {
    const text = await readFile(serviceFile, 'utf8');
    const m = /^User=(.+)$/mu.exec(text);
    if (m?.[1]?.trim()) return m[1].trim();
  } catch {
    /* ignore missing service file */
  }
  return 'deploy';
}

export async function resolveUserDetails(user) {
  const { stdout: uidOut } = await execFileAsync('id', ['-u', user], { timeout: 5000 });
  const { stdout: gidOut } = await execFileAsync('id', ['-g', user], { timeout: 5000 });
  const { stdout: passwdOut } = await execFileAsync('getent', ['passwd', user], { timeout: 5000 });
  const fields = passwdOut.trim().split(':');
  return {
    user,
    uid: Number(uidOut.trim()),
    gid: Number(gidOut.trim()),
    home: fields[5] || `/home/${user}`,
  };
}

async function ensureSupplementaryGroupInUnit(serviceFile, groupName, log) {
  let content;
  try {
    content = await readFile(serviceFile, 'utf8');
  } catch {
    return false;
  }
  const lines = content.split(/\r?\n/u);
  const idx = lines.findIndex((l) => /^SupplementaryGroups=/u.test(l));
  if (idx !== -1) {
    const existing = lines[idx].slice('SupplementaryGroups='.length).trim().split(/\s+/u).filter(Boolean);
    if (existing.includes(groupName)) return false;
    lines[idx] = `SupplementaryGroups=${[...existing, groupName].join(' ')}`;
  } else {
    const svcIdx = lines.findIndex((l) => /^\[Service\]$/u.test(l.trim()));
    if (svcIdx === -1) return false;
    lines.splice(svcIdx + 1, 0, `SupplementaryGroups=${groupName}`);
  }
  await writeFile(serviceFile, lines.join('\n'), 'utf8');
  log(`Updated ${serviceFile}: added ${groupName} to SupplementaryGroups`);
  return true;
}

/** Collects exact sudo commands (including `sudo -u <user>`) from project steps, controllable units, and safe web --fix-perms. */
export function extractSudoCommands(config, { configPath = null, binPath = null, nodePath = process.execPath } = {}) {
  const seen = new Set();
  const entries = [];
  const pushEntry = (runAs, rawCmd) => {
    const trimmed = rawCmd.trim();
    if (!trimmed || /[\u0000-\u001f]/u.test(trimmed)) return;
    let cmd = '';
    if (/^systemctl(?:\s|$)/u.test(trimmed)) {
      cmd = `/usr/bin/${trimmed}`;
    } else if (trimmed.startsWith('/')) {
      cmd = trimmed;
    } else {
      return;
    }
    const normalized = cmd.replace(/\s+"?\$[A-Za-z_][A-Za-z0-9_]*"?(?=\s|$)/gu, ' *').replace(/(\s+\*)+$/u, ' *');
    const key = `${runAs}\0${normalized}`;
    if (seen.has(key)) return;
    seen.add(key);
    entries.push(runAs === 'root' ? normalized : { runAs, cmd: normalized });
  };
  for (const project of config.projects ?? []) {
    const stepLists = [project.preDeploy, project.steps, project.postDeploy, project.rollbackSteps];
    for (const list of stepLists) {
      for (const step of list ?? []) {
        if (typeof step?.run !== 'string') continue;
        for (const seg of step.run.split(/\s*(?:&&|\|\||;)\s*/u)) {
          const s = seg.trim();
          const mUser = /^sudo(?:\s+-n)?\s+-u\s+([a-z_][a-z0-9_-]*)\s+(.+)$/u.exec(s);
          if (mUser) {
            pushEntry(mUser[1], mUser[2]);
            continue;
          }
          const m = /^sudo(?:\s+-n)?\s+(.+)$/u.exec(s);
          if (m) pushEntry('root', m[1]);
        }
      }
    }
    for (const u of project.units ?? []) {
      if (u?.allowControl === true && u.unit) {
        for (const act of ['start', 'stop', 'restart']) {
          pushEntry('root', `systemctl ${act} ${u.unit}`);
        }
      }
    }
  }
  for (const u of config.monitor?.units ?? []) {
    if (u?.allowControl === true && u.unit) {
      for (const act of ['start', 'stop', 'restart']) {
        pushEntry('root', `systemctl ${act} ${u.unit}`);
      }
    }
  }
  if (
    typeof configPath === 'string' && configPath.startsWith('/') &&
    typeof binPath === 'string' && binPath.startsWith('/') &&
    typeof nodePath === 'string' && nodePath.startsWith('/')
  ) {
    pushEntry('root', `${nodePath} ${binPath} doctor --fix-perms --config ${configPath}`);
    pushEntry('root', `${nodePath} ${binPath} maintenance-nginx apply --config ${configPath} --project *`);
    pushEntry('root', `${nodePath} ${binPath} maintenance-nginx remove --config ${configPath} --project *`);
  }
  return entries;
}

/** Escapes special sudoers(5) command characters (\, :, =, ,). */
export function escapeSudoersCmd(cmd) {
  return cmd.replace(/[\\,:=]/gu, (ch) => `\\${ch}`);
}

/** Renders a sudoers.d drop-in file for `user` and explicit commands (plain string for root, or { runAs, cmd }). */
export function renderSudoers(user, commands, { includeListpw = true } = {}) {
  const lines = ['# Managed by deployed doctor --fix'];
  if (includeListpw) lines.push(`Defaults:${user} listpw=never`);
  for (const entry of commands) {
    if (typeof entry === 'string') {
      lines.push(`${user} ALL=(root) NOPASSWD: ${escapeSudoersCmd(entry)}`);
    } else if (entry && typeof entry.runAs === 'string' && typeof entry.cmd === 'string') {
      lines.push(`${user} ALL=(${entry.runAs}) NOPASSWD: ${escapeSudoersCmd(entry.cmd)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

const UNSAFE_CHOWN_DIRS = new Set(['/', '/etc', '/opt', '/var', '/var/lib', '/usr', '/root', '/home', '/tmp']);

/** Repairs ownership and mode on configPath, its directory (if safe), and .bak file. */
export async function repairConfigPermissions(
  configPath,
  config,
  details,
  { chownFn = chown, chmodFn = chmod, probeFn = probePath, log = () => {} } = {},
) {
  if (!configPath || typeof configPath !== 'string' || !configPath.startsWith('/')) return;
  const editable = config?.ui?.allowConfigEdit !== false;
  const ownerUid = editable ? details.uid : 0;
  const fileMode = editable ? 0o600 : 0o640;
  const cfgDir = dirname(configPath);
  if (!UNSAFE_CHOWN_DIRS.has(cfgDir) && (await probeFn(cfgDir, fsConstants.F_OK)) === 'ok') {
    await chownFn(cfgDir, ownerUid, details.gid).catch((err) => {
      if (err?.code !== 'ENOENT') log(`Warning: could not chown ${cfgDir}: ${err.message}`);
    });
    await chmodFn(cfgDir, 0o750).catch((err) => {
      if (err?.code !== 'ENOENT') log(`Warning: could not chmod ${cfgDir}: ${err.message}`);
    });
    log(`Updated ${cfgDir} ownership (${ownerUid}:${details.gid}) and mode 0750`);
  }
  if ((await probeFn(configPath, fsConstants.F_OK)) === 'ok') {
    await chownFn(configPath, ownerUid, details.gid).catch((err) => {
      if (err?.code !== 'ENOENT') log(`Warning: could not chown ${configPath}: ${err.message}`);
    });
    await chmodFn(configPath, fileMode).catch((err) => {
      if (err?.code !== 'ENOENT') log(`Warning: could not chmod ${configPath}: ${err.message}`);
    });
    log(`Updated ${configPath} ownership (${ownerUid}:${details.gid}) and mode 0${fileMode.toString(8)}`);
  }
  if (editable) {
    const bakPath = `${configPath}.bak`;
    if ((await probeFn(bakPath, fsConstants.F_OK)) === 'ok') {
      await chownFn(bakPath, details.uid, details.gid).catch(() => {});
      await chmodFn(bakPath, 0o600).catch(() => {});
    }
  }
}

/**
 * Repairs common Linux permission issues for `deployed`:
 * - traverses ancestors of command workdirs (+x for others if blocked)
 * - adds the service user to the workdir's writable group if needed
 * - adds workdir to git safe.directory for the service user
 * - creates release.dir for releases projects if missing
 */
export async function fixAll(
  config,
  {
    serviceUser = null,
    serviceFile = '/etc/systemd/system/deployed.service',
    sudoersFile = '/etc/sudoers.d/deployed',
    configPath = null,
    binPath = null,
    nodePath = process.execPath,
    permsOnly = false,
    log = console.log,
  } = {},
) {
  const id = currentIdentity();
  if (process.platform === 'win32' || !id.isRoot) {
    throw new Error('Run with sudo: sudo deployed doctor --fix');
  }
  const targetUser = await detectServiceUser(serviceUser, serviceFile);
  const details = await resolveUserDetails(targetUser);
  log(`Fixing permissions for service user "${details.user}" (uid=${details.uid}, gid=${details.gid})...`);

  let needsRestart = false;

  for (const project of config.projects ?? []) {
    if (project.strategy === 'command' && project.workdir) {
      const workdir = resolve(project.workdir);
      for (const ancestor of ancestorChain(dirname(workdir))) {
        let st;
        try {
          st = await stat(ancestor);
        } catch {
          break;
        }
        if (st.uid !== details.uid && (st.mode & 0o001) === 0) {
          const nextMode = (st.mode & 0o7777) | 0o001;
          await chmod(ancestor, nextMode);
          log(`chmod o+x ${ancestor}`);
        }
      }

      let st = null;
      try {
        st = await stat(workdir);
      } catch {
        st = null;
      }

      let resolvedGroupName = null;
      if (st && st.uid !== details.uid && st.gid !== details.gid && (st.mode & 0o020) !== 0) {
        try {
          const { stdout: grpLine } = await execFileAsync('getent', ['group', String(st.gid)], { timeout: 5000 });
          const groupName = grpLine.trim().split(':')[0];
          if (groupName) {
            resolvedGroupName = groupName;
            let inGroup = false;
            try {
              const { stdout: groupsOut } = await execFileAsync('id', ['-nG', details.user], { timeout: 5000 });
              inGroup = groupsOut.trim().split(/\s+/u).includes(groupName);
            } catch {
              /* ignore id lookup failure */
            }
            if (!inGroup) {
              await execFileAsync('usermod', ['-aG', groupName, details.user], { timeout: 5000 });
              log(`Added ${details.user} to group ${groupName} (for ${workdir})`);
              needsRestart = true;
            }
            if (await ensureSupplementaryGroupInUnit(serviceFile, groupName, log)) {
              needsRestart = true;
            }
          }
        } catch (err) {
          log(`Warning: could not add ${details.user} to gid ${st.gid}: ${err.message}`);
        }
      }

      const gitDir = join(workdir, '.git');
      if (st && (await probePath(gitDir, fsConstants.F_OK)) === 'ok') {
        if (st.gid !== 0 && (st.uid !== details.uid || st.gid !== details.gid) && resolvedGroupName) {
          await execFileAsync('chgrp', ['-R', resolvedGroupName, gitDir], { timeout: 30_000 });
          await execFileAsync('chmod', ['-R', 'g+rwX', gitDir], { timeout: 30_000 });
          await execFileAsync('find', [gitDir, '-type', 'd', '-exec', 'chmod', 'g+s', '{}', '+'], { timeout: 30_000 });
          log(`Repaired group permissions (${resolvedGroupName}) on ${gitDir}`);
        } else {
          await execFileAsync('chown', ['-R', `${details.uid}:${details.gid}`, gitDir], { timeout: 30_000 });
          await execFileAsync('chmod', ['-R', 'u+rwX', gitDir], { timeout: 30_000 });
          log(`Repaired ownership/permissions on ${gitDir}`);
        }
      }

      const gitEnv = { ...process.env, HOME: details.home };
      const gitOpts = { uid: details.uid, gid: details.gid, env: gitEnv, timeout: 10_000 };
      let safeList = [];
      try {
        const { stdout } = await execFileAsync('git', ['config', '--global', '--get-all', 'safe.directory'], gitOpts);
        safeList = stdout.split(/\r?\n/u).map((s) => s.trim()).filter(Boolean);
      } catch {
        /* exit code 1 when safe.directory is unset */
      }
      if (!safeList.includes(workdir) && !safeList.includes('*')) {
        await execFileAsync('git', ['config', '--global', '--add', 'safe.directory', workdir], gitOpts);
        log(`Added git safe.directory ${workdir} for ${details.user}`);
      }
    } else if (project.strategy === 'releases' && project.release?.dir) {
      const dir = resolve(project.release.dir);
      const existed = (await probePath(dir, fsConstants.F_OK)) === 'ok';
      if (!existed) {
        await mkdir(dir, { recursive: true });
        await chown(dir, details.uid, details.gid);
        log(`Created ${dir} owned by ${details.user}`);
      }
    }
  }

  // Ensure config dir/file and dataDir are accessible by the service user.
  await repairConfigPermissions(configPath, config, details, { log });
  if (config.dataDir) {
    const dataAbs = resolve(config.dataDir);
    await mkdir(dataAbs, { recursive: true }).catch(() => {});
    await execFileAsync('chown', ['-R', `${details.uid}:${details.gid}`, dataAbs], { timeout: 15_000 }).catch(() => {});
  }

  // If 2+ HTTPS repos share a host (e.g. github.com), enable credential.useHttpPath so per-repo tokens never collide.
  const hostCounts = new Map();
  for (const p of config.projects ?? []) {
    if (typeof p?.repo === 'string' && p.repo.startsWith('https://')) {
      try {
        const h = new URL(p.repo).host.toLowerCase();
        hostCounts.set(h, (hostCounts.get(h) ?? 0) + 1);
      } catch {
        /* ignore malformed url */
      }
    }
  }
  if ([...hostCounts.values()].some((n) => n >= 2)) {
    const gitEnv = { ...process.env, HOME: details.home };
    const gitOpts = { uid: details.uid, gid: details.gid, env: gitEnv, timeout: 10_000 };
    await execFileAsync('git', ['config', '--global', 'credential.useHttpPath', 'true'], gitOpts).catch(() => {});
    log(`Enabled git credential.useHttpPath=true for ${details.user} (multiple HTTPS repos on one host)`);
  }

  const sudoCmds = permsOnly ? [] : extractSudoCommands(config, { configPath, binPath, nodePath });
  if (sudoCmds.length > 0) {
    const tmpPath = `${sudoersFile}.${process.pid}.tmp`;
    try {
      await writeFile(tmpPath, renderSudoers(details.user, sudoCmds, { includeListpw: true }), { encoding: 'utf8', mode: 0o440 });
      try {
        await execFileAsync('visudo', ['-cf', tmpPath], { timeout: 10_000 });
      } catch {
        await writeFile(tmpPath, renderSudoers(details.user, sudoCmds, { includeListpw: false }), { encoding: 'utf8', mode: 0o440 });
        await execFileAsync('visudo', ['-cf', tmpPath], { timeout: 10_000 });
      }
      await chown(tmpPath, 0, 0);
      await chmod(tmpPath, 0o440);
      await rename(tmpPath, sudoersFile);
      log(`Updated ${sudoersFile} (${sudoCmds.length} NOPASSWD rule(s) validated with visudo)`);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      log(`Warning: could not update ${sudoersFile}: ${err.message}`);
    }
  }

  if (needsRestart) {
    if (permsOnly) {
      try {
        await execFileAsync('systemctl', ['daemon-reload'], { timeout: 15_000 });
      } catch {
        /* ignore if systemd not available */
      }
      log('DEPLOYED_NEEDS_RESTART');
    } else {
      try {
        await execFileAsync('systemctl', ['daemon-reload'], { timeout: 15_000 });
        await execFileAsync('systemctl', ['restart', 'deployed'], { timeout: 15_000 });
        log('Reloaded systemd and restarted deployed.service.');
      } catch (err) {
        log(`Note: could not restart deployed.service automatically (${err.message}). Run: sudo systemctl daemon-reload && sudo systemctl restart deployed`);
      }
    }
  }
}

/** Runs safe permission-only repair (`--fix-perms`) from the Web UI without touching sudoers. */
export async function runWebDoctorFix(configPath, { binPath, nodePath = process.execPath } = {}) {
  if (process.platform === 'win32') {
    throw new Error('Automatic permission fix is only supported on Linux');
  }
  const id = currentIdentity();
  const cmd = id.isRoot ? nodePath : 'sudo';
  const args = id.isRoot
    ? [binPath, 'doctor', '--fix-perms', '--config', configPath]
    : ['-n', nodePath, binPath, 'doctor', '--fix-perms', '--config', configPath];
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { timeout: 30_000, windowsHide: true });
    const rawOut = (stdout || stderr || '').trim();
    const needsRestart = /\bDEPLOYED_NEEDS_RESTART\b/u.test(rawOut);
    const output = rawOut
      .split(/\r?\n/u)
      .filter((line) => line.trim() !== 'DEPLOYED_NEEDS_RESTART')
      .join('\n')
      .trim();
    return { ok: true, needsRestart, output };
  } catch (err) {
    const msg = String(err.stderr || err.message || 'fix failed').trim();
    if (/password is required|not allowed|a password|afraid i can't do that|may not run sudo/iu.test(msg)) {
      const fixCommand = `sudo deployed doctor --fix --config ${resolve(configPath)}`;
      const wrapped = new Error(`Run once on server to enable web fix: ${fixCommand}`);
      wrapped.code = 'SUDOERS_REQUIRED';
      wrapped.fixCommand = fixCommand;
      throw wrapped;
    }
    throw new Error(msg.slice(0, 240));
  }
}
