#!/usr/bin/env node
// deployed: watches git branches, builds and deploys new commits, monitors availability, and serves a dense terminal UI.
//
//   deployed serve [--config deployed.json]         run the daemon
//   deployed check [--config deployed.json]         validate the configuration and exit
//   deployed init  [--config deployed.json]         interactive setup wizard
//   deployed add   [--config deployed.json]         add another project to an existing setup
//   deployed reinstall [--mode=repair|fresh]        repair or wipe & reinstall deployed
//   deployed uninstall [--keep-config] [--dry-run]  remove deployed safely
//   deployed set-password [--config deployed.json]  set or change admin password
//   deployed doctor [--config deployed.json] [--fix]  check (or fix) permissions, git & sudo
//   deployed update                                 pull latest deployed and restart service
//   deployed hash-password                          print a password hash for auth.passwordHash
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runAdd } from '../src/add.mjs';
import { hashPassword } from '../src/auth.mjs';
import { ConfigError, ID, loadConfig, readRawConfig, saveRawConfig } from '../src/config.mjs';
import { JobScheduler } from '../src/cron.mjs';
import { diagnoseAll, fixAll, runWebDoctorFix } from '../src/doctor.mjs';
import { FleetManager } from '../src/fleet.mjs';
import { MIN_PASSWORD_LEN, promptNewPassword, readPassword, runInit } from '../src/init.mjs';
import { runReinstall, runUninstall } from '../src/lifecycle.mjs';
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
    await runInit(configPath, { root, argv: process.argv.slice(3) });
    return;
  }
  if (command === 'add') {
    await runAdd(configPath, { binPath: join(root, 'bin', 'deployed.mjs') });
    return;
  }
  if (command === 'reinstall') {
    await runReinstall(process.argv.slice(3), { root });
    return;
  }
  if (command === 'uninstall') {
    await runUninstall(process.argv.slice(3), { root });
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
    console.error('usage: deployed serve|check|init|add|set-password|doctor [--config deployed.json] | deployed reinstall|uninstall|update | deployed hash-password');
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
