import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, chmod, chown, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { hashPassword } from './auth.mjs';
import { normalizeConfig, saveRawConfig } from './config.mjs';
import { diagnoseAll } from './doctor.mjs';
import {
  MIN_PASSWORD_LEN,
  PUBLIC_MIN_PASSWORD_LEN,
  buildInitProject,
  detectProjectDefaults,
  detectServiceOwner,
  generateStrongPassword,
  isPortAvailable,
  lookupUser,
  promptNewPassword,
  readPassword,
  renderNginxLocation,
  renderNginxSubdomain,
  runInteractive,
  writeSudoersAtomic,
} from './init-helpers.mjs';

const execFileAsync = promisify(execFile);

export { MIN_PASSWORD_LEN, PUBLIC_MIN_PASSWORD_LEN, generateStrongPassword, isPortAvailable, promptNewPassword, readPassword };

export async function runInit(configPath, { root, argv = [] } = {}) {
  const yes = argv.includes('--yes') || argv.includes('-y');
  const dryRun = argv.includes('--dry-run');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q, def = '') =>
    new Promise((res) => rl.question(def ? `${q} [${def}]: ` : `${q}: `, (ans) => res(ans.trim() || def)));
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

  try {
    console.log('deployed interactive setup\n');
    console.log('Setup mode:');
    console.log('  1) Quick panel setup (add projects later via Web UI or "deployed add")');
    console.log('  2) Panel + first project');
    const setupMode = await ask('Choose [1/2]', '2');
    const projects = [];
    let workdirForOwner = null;
    let presetUsed = 'none';
    let deployCmdUsed = '';
    let detectedHost = '';

    if (setupMode === '2') {
      let id = '';
      while (true) {
        id = await ask('\nProject ID (lowercase, digits, -)', 'my-app');
        if (/^[a-z0-9][a-z0-9-]*$/u.test(id)) break;
        console.log('  Invalid ID: use lowercase letters, digits, and "-" (e.g. my-app).');
      }
      console.log('Presets:');
      console.log('  - node-inplace   : git pull, npm install/build in one directory, restart service');
      console.log('  - node-releases  : zero-downtime releases/ + current symlink + auto rollback');
      console.log('  - python-systemd : pip install requirements.txt + restart systemd unit');
      console.log('  - docker-compose : docker compose build && docker compose up -d');
      console.log('  - custom         : run your own deploy script or command');
      const presets = ['node-releases', 'node-inplace', 'python-systemd', 'docker-compose', 'custom'];
      let preset = '';
      while (!presets.includes(preset)) {
        preset = await ask(`Preset (${presets.join(' / ')})`, 'node-inplace');
        if (!presets.includes(preset)) console.log(`  Unknown preset "${preset}".`);
      }
      presetUsed = preset;
      const workdir = preset !== 'node-releases' ? await ask('Working directory on server', `/opt/${id}`) : `/opt/${id}`;
      workdirForOwner = preset !== 'node-releases' ? workdir : null;
      const detected = await detectProjectDefaults(id, workdirForOwner);
      const deployCmd = preset === 'custom' ? await ask('Deploy command', detected.deployCmd) : '';
      deployCmdUsed = deployCmd;
      const repo = await ask('Git repo URL or local path', detected.repo);
      const branch = await ask('Branch', detected.branch);
      const rawUnit = await ask('Systemd unit(s) (comma-separated, "-" to skip)', detected.unitsDefault);
      const unitList = rawUnit === '-' || rawUnit.toLowerCase() === 'none' ? [] : rawUnit.split(',').map((s) => s.trim()).filter(Boolean);
      const healthUrl = await ask('Health check URL (optional)', '');
      const publicUrl = await ask('Public URL for monitor (optional)', '');
      if (publicUrl) {
        try { detectedHost = new URL(publicUrl).hostname; } catch { /* ignore */ }
      }
      projects.push(buildInitProject(preset, { id, repo, branch, workdir, deployCmd, unitList, healthUrl, publicUrl }));
    }

    let port = 6767;
    const isAlreadyRunning = await execFileAsync('systemctl', ['is-active', '--quiet', 'deployed']).then(() => true, () => false);
    if (!isAlreadyRunning && !(await isPortAvailable(port, '127.0.0.1'))) {
      console.log(`\nWarning: port ${port} is already in use on 127.0.0.1.`);
      while (true) {
        const nextPort = Number(await ask('Choose another port', '6768'));
        if (Number.isInteger(nextPort) && nextPort >= 1 && nextPort <= 65535 && (await isPortAvailable(nextPort, '127.0.0.1'))) {
          port = nextPort;
          break;
        }
        console.log('  Port is invalid or already in use. Try another.');
      }
    }

    let serviceOwner = await detectServiceOwner(workdirForOwner, root);
    if (isRoot && !process.env.DEPLOYED_USER) {
      const chosenUser = await ask('Service user', serviceOwner.user);
      if (chosenUser !== serviceOwner.user) {
        serviceOwner = (await lookupUser((p) => p[0] === chosenUser)) || { user: chosenUser, uid: null, gid: null };
      }
    }

    console.log('\nWhere will you open the panel?');
    console.log(`  1) Local / SSH tunnel only (http://127.0.0.1:${port})`);
    console.log('  2) Path on existing domain (e.g. https://example.com/deploy/)');
    console.log('  3) Dedicated subdomain (e.g. https://deploy.example.com/)');
    let accessMode = '';
    while (!['1', '2', '3'].includes(accessMode)) accessMode = await ask('Choose [1/2/3]', '1');

    let domain = '';
    let basePath = '';
    if (accessMode === '2') {
      while (!domain) domain = await ask('Domain (e.g. example.com)', detectedHost);
      const cleaned = (await ask('URL path', '/deploy')).replace(/^\/+|\/+$/gu, '') || 'deploy';
      basePath = `/${cleaned}`;
    } else if (accessMode === '3') {
      const subDefault = detectedHost ? `deploy.${detectedHost}` : '';
      while (!domain) domain = await ask('Subdomain (e.g. deploy.example.com)', subDefault);
    }

    let auth = false;
    let generatedPw = null;
    if (accessMode !== '1') {
      while (true) {
        const pw = await readPassword(`Panel login password (${PUBLIC_MIN_PASSWORD_LEN}+ chars, Enter = auto-generate): `, rl);
        if (pw === '') {
          generatedPw = generateStrongPassword();
          auth = { passwordHash: await hashPassword(generatedPw) };
          break;
        }
        if (pw.length < PUBLIC_MIN_PASSWORD_LEN) {
          console.log(`  Too short for a public panel (need at least ${PUBLIC_MIN_PASSWORD_LEN} characters).`);
          continue;
        }
        const pw2 = await readPassword('      Confirm password: ', rl);
        if (pw !== pw2) { console.log('  Passwords do not match.'); continue; }
        auth = { passwordHash: await hashPassword(pw) };
        break;
      }
    } else {
      while (true) {
        const pw = await readPassword(`Panel login password (${MIN_PASSWORD_LEN}+ chars, Enter = no password): `, rl);
        if (pw === '') break;
        if (pw.length < MIN_PASSWORD_LEN) {
          console.log(`  Too short (need at least ${MIN_PASSWORD_LEN} characters). Try again.`);
          continue;
        }
        const pw2 = await readPassword('      Confirm password: ', rl);
        if (pw !== pw2) { console.log('  Passwords do not match. Try again.'); continue; }
        auth = { passwordHash: await hashPassword(pw) };
        break;
      }
    }

    const absPath = resolve(configPath);
    const panelUrl = domain ? `https://${domain}${basePath}/` : `http://127.0.0.1:${port}/`;
    const rawConfig = {
      listen: { host: '127.0.0.1', port },
      ...(basePath ? { basePath } : {}),
      ...(domain ? { allowedHosts: [domain] } : {}),
      dataDir: '/var/lib/deployed',
      auth,
      ui: { title: 'deployed', theme: 'dark', lang: 'en', timezone: 'local' },
      monitor: { enabled: true, intervalSec: 30, retentionDays: 7 },
      projects,
    };

    console.log('\nSummary of changes:');
    console.log(`  - config file  : ${absPath}`);
    console.log(`  - service user : ${serviceOwner.user}`);
    console.log(`  - listen       : 127.0.0.1:${port}`);
    console.log(`  - panel URL    : ${panelUrl}`);
    console.log(`  - projects     : ${projects.length === 0 ? '0 (quick empty panel)' : `${projects[0].id} (${presetUsed})`}`);
    if (accessMode !== '1') console.log(`  - nginx        : /etc/nginx/deployed/${accessMode === '2' ? 'location.conf' : `${domain}.conf`}`);

    if (dryRun) { console.log('\n[dry-run] No files were written.'); return; }
    if (!yes && !(await ask('Proceed? [Y/n]', 'y')).toLowerCase().startsWith('y')) { console.log('Aborted.'); return; }

    const exists = await access(absPath, fsConstants.F_OK).then(() => true, () => false);
    if (exists) {
      await saveRawConfig(absPath, rawConfig, dirname(absPath));
    } else {
      normalizeConfig(rawConfig, dirname(absPath));
      await mkdir(dirname(absPath), { recursive: true });
      await writeFile(absPath, `${JSON.stringify(rawConfig, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    }
    if (isRoot && serviceOwner.uid !== null && serviceOwner.gid !== null) {
      const cfgDir = dirname(absPath);
      if (/[/\\]deployed$/u.test(cfgDir)) {
        await chown(cfgDir, serviceOwner.uid, serviceOwner.gid).catch(() => {});
        await chmod(cfgDir, 0o750).catch(() => {});
      }
      await chown(absPath, serviceOwner.uid, serviceOwner.gid).catch(() => {});
      await chmod(absPath, 0o600).catch(() => {});
    }

    if (presetUsed === 'custom' && /^sudo\s/u.test(deployCmdUsed) && projects[0]) {
      const cmdNoSudo = deployCmdUsed.replace(/^sudo\s+(?:-\S+\s+)*/u, '').trim();
      if (isRoot && cmdNoSudo && !/[\r\n;&|`$]/u.test(cmdNoSudo)) {
        const addSudo = yes || (await ask(`Add NOPASSWD sudoers rule for ${serviceOwner.user} (${cmdNoSudo})? [Y/n]`, 'y')).toLowerCase().startsWith('y');
        if (addSudo) {
          const sudoersPath = `/etc/sudoers.d/deployed-${projects[0].id}`;
          try {
            await writeSudoersAtomic(sudoersPath, `${serviceOwner.user} ALL=(root) NOPASSWD: ${cmdNoSudo}\n`);
            console.log(`Configured sudoers: ${sudoersPath}`);
          } catch (err) {
            console.log(`Could not configure sudoers automatically: ${err.message}`);
          }
        }
      }
    }

    if (accessMode === '2' || accessMode === '3') {
      try {
        await access('/etc/nginx', fsConstants.W_OK);
        const nginxDir = '/etc/nginx/deployed';
        await mkdir(nginxDir, { recursive: true });
        const confPath = join(nginxDir, accessMode === '2' ? 'location.conf' : `${domain}.conf`);
        await writeFile(confPath, accessMode === '2' ? renderNginxLocation(basePath, port) : renderNginxSubdomain(domain, port), 'utf8');
        console.log(`Wrote nginx config to ${confPath}`);
        if (accessMode === '3' && isRoot && (yes || (await ask(`Enable nginx site and run certbot for ${domain}? [Y/n]`, 'y')).toLowerCase().startsWith('y'))) {
          await rm(`/etc/nginx/sites-enabled/${domain}.conf`, { force: true }).catch(() => {});
          await symlink(confPath, `/etc/nginx/sites-enabled/${domain}.conf`).catch(() => {});
          await execFileAsync('nginx', ['-t'], { timeout: 15_000 }).catch(() => {});
          await execFileAsync('systemctl', ['reload', 'nginx'], { timeout: 15_000 }).catch(() => {});
          if (!yes) {
            rl.pause();
            try {
              const pluginsOut = await execFileAsync('certbot', ['plugins'], { timeout: 10_000, windowsHide: true }).then((r) => r.stdout, () => '');
              if (!/\bnginx\b/iu.test(pluginsOut)) {
                console.log('Installing python3-certbot-nginx...');
                await runInteractive('apt-get', ['update']);
                await runInteractive('apt-get', ['install', '-y', 'python3-certbot-nginx']);
              }
              await runInteractive('certbot', ['--nginx', '-d', domain]);
            } catch {
              console.log(`Run manually: sudo certbot --nginx -d ${domain}`);
            } finally {
              rl.resume();
            }
          }
        }
      } catch {
        console.log(`Next (nginx): copy ${join(root, 'deploy', accessMode === '2' ? 'nginx-location.conf' : 'nginx-subdomain.conf')} into /etc/nginx/ and reload nginx.`);
      }
    }

    if (generatedPw) {
      console.log(`\n========================================\nGenerated panel password: ${generatedPw}\nSave it now — it will not be shown again.\n========================================\n`);
    }

    const norm = normalizeConfig(rawConfig, dirname(absPath));
    const report = await diagnoseAll(norm, { configPath: absPath, binPath: join(root, 'bin', 'deployed.mjs') }).catch(() => null);
    if (report) {
      const checks = [...(report.system?.checks ?? []), ...report.projects.flatMap((p) => p.checks ?? [])];
      const fails = checks.filter((c) => !c.ok && c.level !== 'warn').length;
      const warns = checks.filter((c) => !c.ok && c.level === 'warn').length;
      console.log(`Doctor check: ${checks.length - fails - warns} OK, ${warns} WARN, ${fails} FAIL`);
      if (fails > 0 || warns > 0) console.log(`  Run: sudo deployed doctor --config ${absPath}`);
    }

    const restarted = isRoot && (await execFileAsync('systemctl', ['restart', 'deployed'], { timeout: 15_000 }).then(() => true, () => false));
    console.log(restarted ? `\nReady! Open ${panelUrl}` : `\nNext: deployed serve --config ${absPath}`);
  } finally {
    rl.close();
  }
}
