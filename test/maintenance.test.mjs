import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { ConfigError, normalizeConfig, readRawConfig } from '../src/config.mjs';
import {
  applyMaintenanceToNginx,
  disableMaintenance,
  enableMaintenance,
  getMaintenanceStatus,
  injectMaintenanceIntoNginxConfig,
  maintenancePaths,
  removeMaintenanceFromNginx,
  removeMaintenanceFromNginxConfig,
  renderDefaultMaintenanceHtml,
  renderNginxSnippet,
  resolveHtmlContent,
} from '../src/maintenance.mjs';
import { execute } from '../src/pipeline.mjs';
import { Run } from '../src/run.mjs';
import { runCommand } from '../src/runner.mjs';
import { Scheduler } from '../src/scheduler.mjs';
import { createApp } from '../src/server.mjs';
import { Store } from '../src/store.mjs';

const execFileAsync = promisify(execFile);
const WEB = join(process.cwd(), 'web');

async function startServer(app) {
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const { port } = app.address();
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => app.close(resolve)),
  };
}

async function initGitRepo(repoDir) {
  await mkdir(repoDir, { recursive: true });
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  await writeFile(join(repoDir, 'index.txt'), 'hello\n', 'utf8');
  await execFileAsync('git', ['add', '.'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });
}

test('config normalization for confirmDeploy and maintenance', () => {
  const base = normalizeConfig({
    auth: false,
    dataDir: '/tmp/dep-test',
    projects: [
      {
        id: 'app-a',
        repo: 'https://github.com/org/a.git',
        strategy: 'releases',
        release: { dir: '/opt/a' },
        steps: [{ name: 'build', run: 'echo ok' }],
      },
      {
        id: 'app-b',
        repo: 'https://github.com/org/b.git',
        strategy: 'command',
        workdir: '/opt/b',
        confirmDeploy: true,
        maintenance: true,
        steps: [{ name: 'build', run: 'echo ok' }],
      },
      {
        id: 'app-c',
        repo: 'https://github.com/org/c.git',
        strategy: 'command',
        workdir: '/opt/c',
        maintenance: {
          enabled: true,
          when: 'activate',
          htmlFile: 'public/maintenance.html',
          retryAfterSec: 45,
          keepOnFail: true,
          title: 'Updating',
          message: 'Back soon',
        },
        steps: [{ name: 'build', run: 'echo ok' }],
      },
    ],
  });

  assert.equal(base.projects[0].confirmDeploy, false);
  assert.equal(base.projects[0].maintenance.enabled, false);
  assert.equal(base.projects[0].maintenance.when, 'activate');
  assert.equal(base.projects[0].maintenance.dir, join(base.dataDir, 'maintenance'));

  assert.equal(base.projects[1].confirmDeploy, true);
  assert.equal(base.projects[1].maintenance.enabled, true);
  assert.equal(base.projects[1].maintenance.when, 'deploy');

  assert.equal(base.projects[2].maintenance.when, 'activate');
  assert.equal(base.projects[2].maintenance.htmlFile, 'public/maintenance.html');
  assert.equal(base.projects[2].maintenance.retryAfterSec, 45);
  assert.equal(base.projects[2].maintenance.keepOnFail, true);
  assert.equal(base.projects[2].maintenance.title, 'Updating');
  assert.equal(base.projects[2].maintenance.message, 'Back soon');

  assert.throws(
    () =>
      normalizeConfig({
        auth: false,
        projects: [
          {
            id: 'bad-maint',
            repo: 'https://github.com/org/b.git',
            strategy: 'command',
            workdir: '/opt/b',
            maintenance: { when: 'invalid', retryAfterSec: 1 },
            steps: [{ name: 'build', run: 'echo ok' }],
          },
        ],
      }),
    ConfigError,
  );
});

test('renderDefaultMaintenanceHtml escapes HTML and supports RU/EN', () => {
  const html = renderDefaultMaintenanceHtml({
    projectName: 'Site <script>',
    title: '<b>Update</b>',
    message: 'Wait & "reload"',
    retryAfterSec: 20,
    lang: 'ru',
  });
  assert.ok(html.includes('lang="ru"'));
  assert.ok(html.includes('&lt;b&gt;Update&lt;/b&gt;'));
  assert.ok(html.includes('Site &lt;script&gt;'));
  assert.ok(html.includes('Wait &amp; &quot;reload&quot;'));
  assert.ok(!html.includes('Site <script>'));
  assert.ok(html.includes('content="20"'));
});

test('resolveHtmlContent, enable/disable, and nginx snippet', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deployed-maint-'));
  try {
    const workdir = join(dir, 'app');
    const maintDir = join(dir, 'maint');
    await mkdir(join(workdir, 'public'), { recursive: true });
    const customHtml = '<!doctype html><html><body>Custom Maintenance</body></html>';
    await writeFile(join(workdir, 'public', 'maintenance.html'), customHtml, 'utf8');

    const proj = {
      id: 'my-app',
      name: 'My App',
      strategy: 'command',
      workdir,
      maintenance: {
        enabled: true,
        when: 'deploy',
        htmlFile: 'public/maintenance.html',
        dir: maintDir,
        retryAfterSec: 25,
      },
    };

    const resolved = await resolveHtmlContent(proj, { projectDir: workdir, lang: 'en' });
    assert.equal(resolved.source, 'file');
    assert.equal(resolved.html, customHtml);

    await enableMaintenance(proj, { reason: 'manual', projectDir: workdir, lang: 'en' });
    const stOn = await getMaintenanceStatus(proj);
    assert.equal(stOn.active, true);
    assert.equal(stOn.reason, 'manual');
    const paths = maintenancePaths(proj);
    assert.equal(await readFile(paths.htmlPath, 'utf8'), customHtml);

    await disableMaintenance(proj);
    const stOff = await getMaintenanceStatus(proj);
    assert.equal(stOff.active, false);

    // Fallback when custom file is missing
    const missingProj = {
      ...proj,
      maintenance: { ...proj.maintenance, htmlFile: 'missing.html' },
    };
    const fb = await resolveHtmlContent(missingProj, { projectDir: workdir, lang: 'ru' });
    assert.equal(fb.source, 'fallback');
    assert.ok(fb.warning);
    assert.ok(fb.html.includes('Технические работы'));

    const snippet = renderNginxSnippet(proj);
    assert.ok(snippet.includes('error_page 503 @maintenance_my_app;'));
    assert.ok(snippet.includes('Retry-After 25 always;'));
    assert.ok(snippet.includes('my-app.flag'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pipeline toggles maintenance during deploy, keeps on fail when configured, preserves manual mode', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deployed-maint-pipe-'));
  try {
    const repoDir = join(dir, 'repo');
    const workdir = join(dir, 'workdir');
    await initGitRepo(repoDir);
    await execFileAsync('git', ['clone', repoDir, workdir]);

    const dataDir = join(dir, 'data');
    const flagProbeScript = join(dir, 'probe.mjs');
    const flagPath = join(dataDir, 'maintenance', 'demo.flag');
    await writeFile(
      flagProbeScript,
      `import { existsSync } from 'node:fs'; if (!existsSync(${JSON.stringify(flagPath)})) { console.error('FLAG MISSING'); process.exit(1); } console.log('FLAG OK');`,
      'utf8',
    );

    const cfg = normalizeConfig({
      auth: false,
      dataDir,
      projects: [
        {
          id: 'demo',
          repo: repoDir,
          strategy: 'command',
          workdir,
          maintenance: { enabled: true, when: 'deploy', keepOnFail: false },
          steps: [{ name: 'check-flag', run: `node ${JSON.stringify(flagProbeScript)}` }],
        },
      ],
    });
    const project = cfg.projects[0];
    const store = new Store(dataDir);
    await store.init(cfg.projects);
    const bus = new EventEmitter();

    // 1. Success deploy: flag exists during step, removed after finish
    const run1 = Run.create({ store, project, redact: (s) => s, bus, kind: 'deploy', trigger: 'manual' });
    const res1 = await execute({
      run: run1,
      project,
      store,
      signal: new AbortController().signal,
      env: { ...process.env },
      lang: 'ru',
    });
    assert.equal(res1.status, 'success');
    assert.equal((await getMaintenanceStatus(project)).active, false);

    // 2. Manual maintenance is preserved after deploy finishes
    await enableMaintenance(project, { reason: 'manual', projectDir: workdir, dataDir });
    const run2 = Run.create({ store, project, redact: (s) => s, bus, kind: 'deploy', trigger: 'manual' });
    await execute({
      run: run2,
      project,
      store,
      signal: new AbortController().signal,
      env: { ...process.env },
      lang: 'ru',
    });
    const afterManual = await getMaintenanceStatus(project);
    assert.equal(afterManual.active, true);
    assert.equal(afterManual.reason, 'manual');
    await disableMaintenance(project);

    // 3. keepOnFail: true keeps maintenance active after failed deploy
    const failProject = {
      ...project,
      maintenance: { ...project.maintenance, keepOnFail: true },
      steps: [{ name: 'boom', run: 'node -e "process.exit(1)"', timeoutSec: 900 }],
    };
    const run3 = Run.create({ store, project: failProject, redact: (s) => s, bus, kind: 'deploy', trigger: 'manual' });
    const res3 = await execute({
      run: run3,
      project: failProject,
      store,
      signal: new AbortController().signal,
      env: { ...process.env },
      lang: 'ru',
    });
    assert.equal(res3.status, 'failed');
    const afterFail = await getMaintenanceStatus(failProject);
    assert.equal(afterFail.active, true);
    assert.equal(afterFail.reason, 'deploy');
    await disableMaintenance(failProject);

    // 4. keepOnFail: true still disables maintenance when deploy is cancelled
    const cancelProject = {
      ...project,
      maintenance: { ...project.maintenance, keepOnFail: true },
      steps: [{ name: 'slow', run: 'node -e "setTimeout(() => {}, 5000)"', timeoutSec: 900 }],
    };
    const ac = new AbortController();
    const run4 = Run.create({ store, project: cancelProject, redact: (s) => s, bus, kind: 'deploy', trigger: 'manual' });
    const execPromise = execute({
      run: run4,
      project: cancelProject,
      store,
      signal: ac.signal,
      env: { ...process.env },
      lang: 'ru',
    });
    setTimeout(() => ac.abort(), 350);
    const res4 = await execPromise;
    assert.equal(res4.status, 'cancelled');
    assert.equal((await getMaintenanceStatus(cancelProject)).active, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('HTTP API: auto-deploy toggle syncs deployed.json, maintenance toggle, preview, nginx snippet', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deployed-maint-api-'));
  let srv;
  try {
    const workdir = join(dir, 'app');
    await mkdir(workdir, { recursive: true });
    const configPath = join(dir, 'deployed.json');
    const rawCfg = {
      auth: false,
      dataDir: join(dir, 'data'),
      ui: { lang: 'ru', allowConfigEdit: true },
      projects: [
        {
          id: 'demo',
          name: 'Demo',
          repo: 'https://github.com/org/demo.git',
          strategy: 'command',
          workdir,
          autoDeploy: true,
          confirmDeploy: true,
          maintenance: { enabled: true, title: 'Обновление Demo' },
          steps: [{ name: 'build', run: 'echo ok' }],
        },
      ],
    };
    await writeFile(configPath, JSON.stringify(rawCfg, null, 2), 'utf8');

    const config = normalizeConfig(rawCfg, dir);
    const bus = new EventEmitter();
    const store = new Store(config.dataDir);
    await store.init(config.projects);
    const scheduler = new Scheduler({ config, store, bus });
    const app = createApp({
      config,
      configPath,
      scheduler,
      store,
      bus,
      webDir: WEB,
      onConfigReload: (next) => scheduler.reloadConfig(next),
    });
    srv = await startServer(app);

    // Toggle autoDeploy OFF -> saved in deployed.json
    const rOff = await fetch(`${srv.base}/api/projects/demo/auto-deploy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'deployed' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(rOff.status, 200);
    assert.equal((await rOff.json()).autoDeploy, false);
    assert.equal((await readRawConfig(configPath)).projects[0].autoDeploy, false);
    assert.equal((await scheduler.status('demo')).autoDeploy, false);

    // Toggle maintenance ON via API
    const rOn = await fetch(`${srv.base}/api/projects/demo/maintenance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'deployed' },
      body: JSON.stringify({ active: true }),
    });
    assert.equal(rOn.status, 200);
    const st = await rOn.json();
    assert.equal(st.active, true);
    assert.equal(st.reason, 'manual');

    // Preview endpoint
    const rPrev = await fetch(`${srv.base}/api/projects/demo/maintenance/preview`);
    assert.equal(rPrev.status, 200);
    assert.ok(rPrev.headers.get('content-type').includes('text/html'));
    assert.ok(rPrev.headers.get('content-security-policy').includes("style-src 'unsafe-inline'"));
    const html = await rPrev.text();
    assert.ok(html.includes('Обновление Demo'));

    // Preview with unsaved query overrides
    const rDraft = await fetch(`${srv.base}/api/projects/demo/maintenance/preview?title=Draft%20Title`);
    assert.equal(rDraft.status, 200);
    assert.ok((await rDraft.text()).includes('Draft Title'));

    // Nginx snippet endpoint
    const rNgx = await fetch(`${srv.base}/api/projects/demo/maintenance/nginx`);
    assert.equal(rNgx.status, 200);
    const ngx = await rNgx.json();
    assert.equal(ngx.ok, true);
    assert.ok(ngx.snippet.includes('error_page 503 @maintenance_demo;'));

    // Nginx snippet for unsaved project ID with query override
    const rNgxNew = await fetch(`${srv.base}/api/projects/unsaved-app/maintenance/nginx?retryAfterSec=15`);
    assert.equal(rNgxNew.status, 200);
    const ngxNew = await rNgxNew.json();
    assert.equal(ngxNew.ok, true);
    assert.ok(ngxNew.snippet.includes('error_page 503 @maintenance_unsaved_app;'));
    assert.ok(ngxNew.snippet.includes('Retry-After 15 always;'));

    // Disable maintenance via API
    const rDis = await fetch(`${srv.base}/api/projects/demo/maintenance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'deployed' },
      body: JSON.stringify({ active: false }),
    });
    assert.equal(rDis.status, 200);
    assert.equal((await rDis.json()).active, false);
  } finally {
    if (srv) await srv.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('injectMaintenanceIntoNginxConfig is idempotent, skips /deploy/, and removes cleanly', () => {
  const original = `server {
    listen 80;
    server_name example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name example.com;

    location /deploy/ {
        proxy_pass http://127.0.0.1:6767;
    }

    location / {
        proxy_pass http://127.0.0.1:3000;
    }
}
`;
  const project = {
    id: 'demo-app',
    maintenance: {
      enabled: true,
      dir: '/var/lib/deployed/maintenance',
      retryAfterSec: 20,
    },
  };

  const once = injectMaintenanceIntoNginxConfig(original, project);
  assert.ok(once.includes('error_page 503 @maintenance_demo_app;'));
  assert.ok(once.includes('add_header Retry-After 20 always;'));
  assert.ok(once.includes('if (-f /var/lib/deployed/maintenance/demo-app.flag) {'));
  // Ensure /deploy/ block was NOT touched
  const deployBlock = once.slice(once.indexOf('location /deploy/'), once.indexOf('location / {'));
  assert.ok(!deployBlock.includes('return 503;'));
  // Ensure HTTP redirect block was NOT touched
  const httpBlock = once.slice(0, once.indexOf('listen 443'));
  assert.ok(!httpBlock.includes('error_page 503'));

  // Idempotent on second run
  const twice = injectMaintenanceIntoNginxConfig(once, project);
  assert.equal((twice.match(/# deployed:maintenance:demo-app:start/gu) || []).length, 1);
  assert.equal((twice.match(/# deployed:maintenance-check:demo-app:start/gu) || []).length, 1);

  // Removal leaves no markers or maintenance directives
  const removed = removeMaintenanceFromNginxConfig(twice, 'demo-app');
  assert.ok(!removed.includes('deployed:maintenance'));
  assert.ok(!removed.includes('error_page 503'));
  assert.ok(!removed.includes('return 503;'));
  assert.ok(removed.includes('location /deploy/'));
  assert.ok(removed.includes('location / {'));
});

test('applyMaintenanceToNginx writes config, reloads, and rolls back if nginx -t fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deployed-ngx-'));
  try {
    const cfgPath = join(dir, 'site.conf');
    const maintDir = join(dir, 'maint');
    const original = `server {
    listen 80;
    server_name app.local;
    location / {
        proxy_pass http://127.0.0.1:3000;
    }
}
`;
    await writeFile(cfgPath, original, 'utf8');
    const project = { id: 'my-app', maintenance: { enabled: true, dir: maintDir, retryAfterSec: 30 } };

    // Failure case: nginx -t fails -> must restore original file
    const failCalls = [];
    await assert.rejects(
      () =>
        applyMaintenanceToNginx(project, {
          configPath: cfgPath,
          nginxDirs: [dir],
          dataDir: dir,
          runExec: async (cmd, args) => {
            failCalls.push([cmd, ...args].join(' '));
            if (cmd === 'nginx' && args[0] === '-t') {
              const e = new Error('syntax error');
              e.stderr = 'nginx: configuration file test failed';
              throw e;
            }
            return { stdout: '', stderr: '' };
          },
        }),
      /nginx -t failed \(changes rolled back\)/u,
    );
    assert.equal(await readFile(cfgPath, 'utf8'), original);
    assert.deepEqual(failCalls, ['nginx -t']);

    // Success case: nginx -t succeeds and reloads nginx
    const okCalls = [];
    const res = await applyMaintenanceToNginx(project, {
      configPath: cfgPath,
      nginxDirs: [dir],
      dataDir: dir,
      runExec: async (cmd, args) => {
        okCalls.push([cmd, ...args].join(' '));
        return { stdout: '', stderr: '' };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.reloaded, true);
    assert.equal(res.backupPath, join(maintDir, 'my-app.nginx.bak'));
    assert.equal(await readFile(res.backupPath, 'utf8'), original);
    await assert.rejects(() => readFile(`${cfgPath}.deployed.bak`, 'utf8'));
    assert.deepEqual(okCalls, ['nginx -t', 'systemctl reload nginx']);
    const after = await readFile(cfgPath, 'utf8');
    assert.ok(after.includes('error_page 503 @maintenance_my_app;'));
    assert.ok(after.includes('if (-f '));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('removeMaintenanceFromNginx rolls the page back out and restores the original config', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deployed-ngx-rm-'));
  try {
    const cfgPath = join(dir, 'site.conf');
    const original = `server {
    listen 80;
    server_name app.local;
    location / {
        proxy_pass http://127.0.0.1:3000;
    }
}
`;
    await writeFile(cfgPath, original, 'utf8');
    const project = { id: 'my-app', maintenance: { enabled: true, dir: join(dir, 'maint'), retryAfterSec: 30 } };
    const ok = async () => ({ stdout: '', stderr: '' });
    await applyMaintenanceToNginx(project, { configPath: cfgPath, nginxDirs: [dir], dataDir: dir, runExec: ok });
    assert.ok((await readFile(cfgPath, 'utf8')).includes('deployed:maintenance:my-app'));

    const calls = [];
    const res = await removeMaintenanceFromNginx(project, {
      configPath: cfgPath,
      nginxDirs: [dir],
      dataDir: dir,
      runExec: async (cmd, args) => {
        calls.push([cmd, ...args].join(' '));
        return { stdout: '', stderr: '' };
      },
    });
    assert.deepEqual(res.removed, [cfgPath]);
    assert.deepEqual(calls, ['nginx -t', 'systemctl reload nginx']);
    const after = await readFile(cfgPath, 'utf8');
    assert.ok(!after.includes('deployed:maintenance'));
    assert.ok(!after.includes('return 503'));
    assert.equal(after.replace(/\s+/gu, ' ').trim(), original.replace(/\s+/gu, ' ').trim());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('applyMaintenanceToNginx falls back to sudo -n on EACCES and reports SUDOERS_REQUIRED when disallowed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deployed-ngx-sudo-'));
  try {
    const cfgPath = join(dir, 'site.conf');
    await writeFile(cfgPath, 'server {\n    listen 80;\n    location / {\n        proxy_pass http://127.0.0.1:3000;\n    }\n}\n', 'utf8');
    const project = {
      id: 'ischool',
      name: 'iSchool',
      maintenance: { enabled: true, dir: join(dir, 'maint'), retryAfterSec: 30 },
    };
    const eaccesWrite = async (target, content, opts) => {
      if (target === cfgPath) {
        const err = new Error(`EACCES: permission denied, open '${target}'`);
        err.code = 'EACCES';
        throw err;
      }
      await writeFile(target, content, opts);
    };
    if (process.platform !== 'win32') {
      const sudoCalls = [];
      const res = await applyMaintenanceToNginx(project, {
        configPath: cfgPath,
        nginxDirs: [dir],
        dataDir: dir,
        writeFileFn: eaccesWrite,
        appConfigPath: join(dir, 'deployed.json'),
        binPath: join(dir, 'deployed.mjs'),
        nodePath: '/usr/bin/node',
        runExec: async (cmd, args) => {
          sudoCalls.push([cmd, ...args]);
          return { stdout: '{}', stderr: '' };
        },
      });
      assert.equal(res.viaSudo, true);
      assert.equal(sudoCalls[0][0], 'sudo');
      assert.deepEqual(sudoCalls[0].slice(1, 6), ['-n', '/usr/bin/node', join(dir, 'deployed.mjs'), 'maintenance-nginx', 'apply']);
    }

    await assert.rejects(
      () =>
        applyMaintenanceToNginx(project, {
          configPath: cfgPath,
          nginxDirs: [dir],
          dataDir: dir,
          writeFileFn: eaccesWrite,
          appConfigPath: join(dir, 'deployed.json'),
          binPath: join(dir, 'deployed.mjs'),
          nodePath: '/usr/bin/node',
          runExec: async () => {
            const err = new Error('sudo: a password is required');
            err.stderr = 'sudo: a password is required';
            throw err;
          },
        }),
      (err) => {
        assert.match(err.fixCommand ?? '', /sudo deployed doctor --fix --config /u);
        assert.ok(err.code === 'SUDOERS_REQUIRED' || err.code === 'EACCES');
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI maintenance-nginx rejects unknown actions, duplicate flags, unknown flags, bad project ids, and relative paths', async () => {
  const binPath = join(process.cwd(), 'bin', 'deployed.mjs');
  const badCases = [
    ['foo'],
    ['apply', '--config', '/etc/deployed/deployed.json', '--project', 'app', '--nginx-config', '/etc/nginx/a', '--config', '/tmp/evil.json'],
    ['apply', '--evil', '1'],
    ['apply', '--config', '/etc/deployed/deployed.json', '--project', '../bad', '--nginx-config', '/etc/nginx/a'],
    ['apply', '--config', '/etc/deployed/deployed.json', '--project', 'app', '--nginx-config', 'sites-available/a'],
  ];
  for (const args of badCases) {
    await assert.rejects(
      () => execFileAsync(process.execPath, [binPath, 'maintenance-nginx', ...args], { timeout: 5000, windowsHide: true }),
      (err) => {
        assert.equal(err.code, 2, `Expected exit code 2 for args ${args.join(' ')}, got ${err.code}`);
        return true;
      },
    );
  }
});

test('pipeline resolves relative step.cwd against project workdir', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deployed-cwd-'));
  const repoDir = join(dir, 'repo');
  const workDir = join(dir, 'work');
  const dataDir = join(dir, 'data');
  try {
    await initGitRepo(repoDir);
    await mkdir(join(repoDir, 'sub'), { recursive: true });
    await writeFile(join(repoDir, 'sub', 'marker.txt'), 'inside-sub\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'add sub'], { cwd: repoDir });

    const config = normalizeConfig({
      auth: false,
      dataDir,
      projects: [
        {
          id: 'cwd-test',
          repo: repoDir,
          branch: 'main',
          strategy: 'command',
          workdir: workDir,
          steps: [
            {
              name: 'check sub cwd',
              cwd: 'sub',
              run: 'node -e "const fs=require(\'fs\'); fs.writeFileSync(\'verified.txt\', fs.readFileSync(\'marker.txt\',\'utf8\').trim());"',
            },
          ],
        },
      ],
    });
    const project = config.projects[0];
    const store = new Store(dataDir);
    const bus = new EventEmitter();
    const run = Run.create({ store, project, redact: (s) => s, bus, kind: 'deploy', trigger: 'manual' });
    const res = await execute({
      run,
      project,
      store,
      signal: new AbortController().signal,
      env: { ...process.env },
    });
    assert.equal(res.status, 'success', res.note);
    const verified = await readFile(join(workDir, 'sub', 'verified.txt'), 'utf8');
    assert.equal(verified, 'inside-sub');
    assert.equal(run.data.steps.find((s) => s.name === 'check sub cwd')?.status, 'success');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runCommand reports a clear error when cwd does not exist', async () => {
  const missingDir = join(tmpdir(), `deployed-missing-${Date.now()}`);
  const lines = [];
  const res = await runCommand({
    command: 'echo hi',
    cwd: missingDir,
    env: { ...process.env },
    timeoutMs: 5000,
    onLine: (line) => lines.push(line),
  });
  assert.equal(res.code, 127);
  assert.ok(lines.some((l) => l.includes(`working directory does not exist: ${missingDir}`)), lines.join('\n'));
});
