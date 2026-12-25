import { execFile } from 'node:child_process';
import { copyFile, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { loadConfig } from './config.mjs';
import { fixAll } from './doctor.mjs';
import { runInteractive } from './init-helpers.mjs';
import {
  UNSAFE_PATHS,
  assertSafePath,
  checkUserRemovalSafety,
  cleanupNginxArtifacts,
  detectInstallation,
  findActiveRuns,
  findNginxArtifacts,
  parseSystemdUnit,
  waitForActiveRuns,
} from './lifecycle-checks.mjs';
import { syntaxCheckAll } from './version.mjs';

const execFileAsync = promisify(execFile);

export {
  UNSAFE_PATHS,
  assertSafePath,
  checkUserRemovalSafety,
  cleanupNginxArtifacts,
  detectInstallation,
  findActiveRuns,
  findNginxArtifacts,
  parseSystemdUnit,
  waitForActiveRuns,
};

function createPrompt() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q, def = '') =>
    new Promise((res) => rl.question(def ? `${q} [${def}]: ` : `${q}: `, (ans) => res(ans.trim() || def)));
  return { rl, ask };
}

function isRoot() {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

async function confirmDelete(ask, label) {
  return (await ask(`Type "delete" to confirm ${label}`)) === 'delete';
}

export async function runUninstall(argv = []) {
  if (argv.includes('-h') || argv.includes('--help')) {
    console.log('Usage: sudo deployed uninstall [--keep-config] [--remove-nginx] [--remove-user] [--dry-run] [--yes]');
    return;
  }
  const yes = argv.includes('--yes') || argv.includes('-y');
  const dryRun = argv.includes('--dry-run');
  const keepConfig = argv.includes('--keep-config');
  const removeNginxFlag = argv.includes('--remove-nginx');
  const removeUser = argv.includes('--remove-user');

  if (!dryRun && !isRoot()) throw new Error('Please run as root (e.g. sudo deployed uninstall).');

  const info = detectInstallation();
  assertSafePath(info.installDir, 'DEPLOYED_DIR');
  if (!keepConfig) {
    assertSafePath(info.configDir, 'DEPLOYED_CONFIG_DIR');
    assertSafePath(info.dataDir, 'DEPLOYED_DATA_DIR');
  }
  const nginx = await findNginxArtifacts();
  const userCheck = removeUser ? await checkUserRemovalSafety(info.serviceUser) : null;

  console.log('deployed uninstall plan:');
  console.log('  - systemd service : /etc/systemd/system/deployed.service');
  console.log('  - CLI symlink     : /usr/local/bin/deployed');
  console.log('  - sudoers rules   : /etc/sudoers.d/deployed, /etc/sudoers.d/deployed-*');
  console.log(`  - install dir     : ${info.installDir}`);
  console.log(keepConfig ? `  - keep config     : ${info.configDir}\n  - keep data       : ${info.dataDir}` : `  - config dir      : ${info.configDir}\n  - data dir        : ${info.dataDir}`);
  if (nginx.files.length > 0 || nginx.symlinks.length > 0) {
    console.log(`  - nginx configs   : ${[...nginx.files, ...nginx.symlinks].join(', ')}${removeNginxFlag ? ' (will remove)' : ' (optional)'}`);
  }
  if (removeUser) {
    console.log(`  - service user    : ${info.serviceUser}${userCheck?.safe ? '' : ` (WARNING: ${userCheck?.reason})`}`);
  }
  console.log('\nYour project directories will NOT be touched.');

  if (dryRun) { console.log('\n[dry-run] No changes were made.'); return; }

  const { rl, ask } = createPrompt();
  try {
    if (!(await waitForActiveRuns(info.dataDir, { ask, yes }))) { console.log('Aborted.'); return; }
    if (!yes) {
      if (!process.stdin.isTTY) throw new Error('No interactive TTY found; re-run with --yes to confirm.');
      const ok = keepConfig
        ? (await ask('Remove service and code while keeping config/data? [y/N]', 'n')).toLowerCase().startsWith('y')
        : await confirmDelete(ask, 'permanent removal of deployed, its config, and data');
      if (!ok) { console.log('Aborted.'); return; }
    }

    let removeNginx = removeNginxFlag;
    if (!removeNginx && !yes && process.stdin.isTTY && (nginx.files.length > 0 || nginx.symlinks.length > 0)) {
      removeNginx = (await ask('Also remove detected deployed nginx configs and reload nginx? [y/N]', 'n')).toLowerCase().startsWith('y');
    }

    console.log('==> Stopping and removing systemd service...');
    await execFileAsync('systemctl', ['disable', '--now', 'deployed'], { timeout: 60_000 }).catch(() => {});
    await rm('/etc/systemd/system/deployed.service', { force: true });
    await execFileAsync('systemctl', ['daemon-reload'], { timeout: 15_000 }).catch(() => {});
    await execFileAsync('systemctl', ['reset-failed', 'deployed'], { timeout: 15_000 }).catch(() => {});

    console.log('==> Removing files and sudoers rules...');
    await rm('/usr/local/bin/deployed', { force: true });
    for (const name of await readdir('/etc/sudoers.d').catch(() => [])) {
      if (name === 'deployed' || name.startsWith('deployed-')) await rm(join('/etc/sudoers.d', name), { force: true });
    }
    await rm(info.installDir, { recursive: true, force: true });
    if (!keepConfig) {
      await rm(info.configDir, { recursive: true, force: true });
      await rm(info.dataDir, { recursive: true, force: true });
    }
    if (removeNginx) await cleanupNginxArtifacts(nginx);
    if (removeUser && userCheck) {
      if (!userCheck.safe && !yes) console.log(`Skipping user removal: ${userCheck.reason}`);
      else if (info.serviceUser !== 'root' && !userCheck.reason?.includes('UID 0')) {
        console.log(`==> Removing system user ${info.serviceUser}...`);
        await execFileAsync('userdel', ['-r', info.serviceUser]).catch(() => execFileAsync('userdel', [info.serviceUser]).catch(() => {}));
      }
    }
    console.log('\ndeployed has been uninstalled.');
  } finally {
    rl.close();
  }
}

export async function runReinstall(argv = [], { root } = {}) {
  if (argv.includes('-h') || argv.includes('--help')) {
    console.log('Usage: sudo deployed reinstall [--mode=repair|fresh] [--repair|--fresh] [--dry-run] [--yes]');
    return;
  }
  const yes = argv.includes('--yes') || argv.includes('-y');
  const dryRun = argv.includes('--dry-run');
  let mode = argv.includes('--fresh') ? 'fresh' : argv.includes('--repair') ? 'repair' : null;
  for (const arg of argv) if (arg.startsWith('--mode=')) mode = arg.slice('--mode='.length);
  if (!dryRun && !isRoot()) throw new Error('Please run as root (e.g. sudo deployed reinstall).');

  const info = detectInstallation();
  const { rl, ask } = createPrompt();
  try {
    if (!mode) {
      if (!process.stdin.isTTY || yes) mode = 'repair';
      else {
        console.log('Choose reinstall mode:');
        console.log('  1) Repair (reinstall code, unit & permissions; keep config & data)');
        console.log('  2) Fresh reinstall (wipe config & data and set up from scratch)');
        mode = (await ask('Choose [1/2]', '1')) === '2' ? 'fresh' : 'repair';
      }
    }
    if (mode !== 'repair' && mode !== 'fresh') throw new Error(`Invalid mode "${mode}". Use --mode=repair or --mode=fresh.`);

    console.log(`deployed reinstall plan (mode: ${mode}):`);
    console.log(`  - install dir  : ${info.installDir}`);
    console.log(`  - config file  : ${info.configFile}`);
    console.log(`  - data dir     : ${info.dataDir}`);
    console.log(`  - service user : ${info.serviceUser}`);
    console.log(`  - panel URL    : ${info.panelUrl}`);

    if (dryRun) { console.log('\n[dry-run] No changes were made.'); return; }

    if (mode === 'repair') {
      const targetDir = info.installDir || root;
      const st = await stat(targetDir);
      const gitOpts = { timeout: 60_000, windowsHide: true };
      if (isRoot() && st.uid !== 0) {
        gitOpts.uid = st.uid;
        gitOpts.gid = st.gid;
        gitOpts.env = { ...process.env, HOME: '/tmp', XDG_CONFIG_HOME: '/tmp', GIT_CONFIG_GLOBAL: '/dev/null' };
      }
      await execFileAsync('git', ['-c', `safe.directory=${targetDir}`, '-C', targetDir, 'pull', '--ff-only'], gitOpts).catch(() => {});
      await syntaxCheckAll(targetDir);
      const config = await loadConfig(info.configFile);
      await fixAll(config, {
        serviceUser: info.serviceUser,
        configPath: info.configFile,
        binPath: join(targetDir, 'bin', 'deployed.mjs'),
        nodePath: process.execPath,
      });
      await execFileAsync('systemctl', ['daemon-reload'], { timeout: 15_000 }).catch(() => {});
      await execFileAsync('systemctl', ['restart', 'deployed'], { timeout: 30_000 });
      console.log(`\nRepair complete! Panel URL: ${info.panelUrl}`);
      return;
    }

    if (!(await waitForActiveRuns(info.dataDir, { ask, yes }))) { console.log('Aborted.'); return; }
    if (!yes) {
      if (!process.stdin.isTTY) throw new Error('No interactive TTY found; re-run with --yes to confirm.');
      if (!(await confirmDelete(ask, 'wiping existing deployed config/data and reinstalling from scratch'))) { console.log('Aborted.'); return; }
    }

    const tmpScript = `/tmp/deployed-reinstall-${process.pid}.sh`;
    await copyFile(join(info.installDir, 'scripts', 'install.sh'), tmpScript);
    try {
      await runInteractive('bash', [tmpScript, '--mode=fresh', '--yes', '--user', info.serviceUser]);
    } finally {
      await rm(tmpScript, { force: true }).catch(() => {});
    }
  } finally {
    rl.close();
  }
}
