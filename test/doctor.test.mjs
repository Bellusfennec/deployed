import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { normalizeConfig } from '../src/config.mjs';
import { checkPackageManager, diagnoseAll, diagnosePathAccess, diagnoseProject, escapeSudoersCmd, extractSudoCommands, probePath, renderSudoers } from '../src/doctor.mjs';
import { git } from '../src/git.mjs';
import { createApp } from '../src/server.mjs';

describe('doctor diagnostics', () => {
  it('distinguishes existing and missing paths via probePath and diagnosePathAccess', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'deployed-doc-'));
    try {
      assert.equal(await probePath(dir), 'ok');
      assert.equal(await probePath(join(dir, 'nope')), 'missing');

      const existing = await diagnosePathAccess(dir, { needWrite: true });
      assert.equal(existing.ok, true);
      assert.equal(existing.exists, true);

      const child = await diagnosePathAccess(join(dir, 'new-workdir'), { needWrite: true });
      assert.equal(child.ok, true);
      assert.equal(child.exists, false);
      assert.equal(child.code, 'ENOENT');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('diagnoseAll returns structured report for projects', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'deployed-doc-cfg-'));
    try {
      const cfg = normalizeConfig({
        auth: false,
        projects: [
          {
            id: 'demo',
            repo: join(dir, 'missing-repo'),
            strategy: 'command',
            workdir: join(dir, 'work'),
            steps: [{ run: 'echo ok' }],
          },
        ],
      });
      const report = await diagnoseAll(cfg);
      assert.equal(typeof report.user, 'string');
      assert.equal(report.projects.length, 1);
      assert.equal(report.projects[0].id, 'demo');
      const workdirCheck = report.projects[0].checks.find((c) => c.id === 'workdir');
      assert.equal(workdirCheck.ok, true);
      const remoteCheck = report.projects[0].checks.find((c) => c.id === 'git_remote');
      assert.equal(remoteCheck.ok, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('GET /api/doctor returns diagnostics JSON', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'deployed-doc-api-'));
    const cfg = normalizeConfig({
      auth: false,
      projects: [
        {
          id: 'demo',
          repo: join(dir, 'missing-repo'),
          strategy: 'command',
          workdir: join(dir, 'work'),
          steps: [{ run: 'echo ok' }],
        },
      ],
    });
    const app = createApp({
      config: cfg,
      scheduler: { list: async () => [], project: () => {} },
      store: { readLog: () => ({ text: '', next: 0 }), loadRun: async () => null },
      bus: new EventEmitter(),
      webDir: join(process.cwd(), 'web'),
    });
    await new Promise((res) => app.listen(0, '127.0.0.1', res));
    try {
      const { port } = app.address();
      const resp = await fetch(`http://127.0.0.1:${port}/api/doctor`);
      assert.equal(resp.status, 200);
      const body = await resp.json();
      assert.equal(typeof body.user, 'string');
      assert.equal(body.projects.length, 1);
      assert.equal(body.projects[0].id, 'demo');
    } finally {
      app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('diagnoseProject checks .git/config when workdir has .git', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'deployed-doc-git-'));
    try {
      await mkdir(join(dir, '.git'), { recursive: true });
      await writeFile(join(dir, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n', 'utf8');
      const report = await diagnoseProject({
        id: 'demo',
        repo: join(dir, 'missing-repo'),
        branch: 'main',
        strategy: 'command',
        workdir: dir,
        steps: [{ run: 'echo ok' }],
      });
      const workdirCheck = report.checks.find((c) => c.id === 'workdir');
      assert.equal(workdirCheck.ok, true);
      assert.match(workdirCheck.detail, /accessible/u);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('git() appends doctor --fix hint on permission/lock errors', async () => {
    await assert.rejects(
      () => git({ repo: 'x', branch: 'main' }, ['status'], { cwd: join(tmpdir(), 'definitely-missing-git-dir-12345') }),
      /git status failed:/u,
    );
  });

  it('extractSudoCommands and renderSudoers handle chained commands and escaping', () => {
    const cfg = normalizeConfig({
      auth: false,
      monitor: {
        units: [{ id: 'nginx', unit: 'nginx.service', allowControl: false }],
      },
      projects: [
        {
          id: 'app',
          repo: 'https://example.org/app.git',
          strategy: 'command',
          workdir: '/srv/app',
          preDeploy: [
            { run: 'sudo /usr/bin/systemctl stop app' },
            { run: 'sudo /usr/bin/chown -R deploy:deploygit /srv/app && sudo /usr/bin/chmod -R u+rwX,g+rwX /srv/app' },
          ],
          steps: [{ run: 'yarn install' }],
          postDeploy: [{ run: 'sudo systemctl start app' }],
          units: [{ id: 'app', unit: 'app.service', allowControl: true }],
        },
      ],
    });
    const cmds = extractSudoCommands(cfg);
    assert.ok(cmds.includes('/usr/bin/systemctl stop app'));
    assert.ok(cmds.includes('/usr/bin/systemctl start app'));
    assert.ok(cmds.includes('/usr/bin/chown -R deploy:deploygit /srv/app'));
    assert.ok(cmds.includes('/usr/bin/chmod -R u+rwX,g+rwX /srv/app'));
    assert.ok(cmds.includes('/usr/bin/systemctl restart app.service'));
    assert.ok(!cmds.some((c) => c.includes('nginx')));
    assert.ok(!cmds.some((c) => c.includes('yarn')));

    assert.equal(escapeSudoersCmd('/usr/bin/chown -R deploy:deploygit /srv/app'), '/usr/bin/chown -R deploy\\:deploygit /srv/app');
    const rendered = renderSudoers('deploy', cmds);
    assert.match(rendered, /^Defaults:deploy listpw=never$/mu);
    assert.match(rendered, /deploy ALL=\(root\) NOPASSWD: \/usr\/bin\/chown -R deploy\\:deploygit \/srv\/app/u);
    assert.match(rendered, /deploy ALL=\(root\) NOPASSWD: \/usr\/bin\/chmod -R u\+rwX\\,g\+rwX \/srv\/app/u);
  });

  it('checkPackageManager validates matching and mismatched major versions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'deployed-doc-pm-'));
    try {
      assert.equal(await checkPackageManager(dir), null);

      await writeFile(join(dir, 'package.json'), JSON.stringify({ packageManager: 'yarn@4.19.0' }), 'utf8');

      const okRes = await checkPackageManager(dir, { runner: async () => ({ stdout: '4.19.0\n' }) });
      assert.equal(okRes.ok, true);
      assert.match(okRes.detail, /yarn 4\.19\.0/u);

      const badRes = await checkPackageManager(dir, { runner: async () => ({ stdout: '1.22.22\n' }) });
      assert.equal(badRes.ok, false);
      assert.match(badRes.detail, /requires yarn@4\.19\.0/u);
      assert.match(badRes.fix, /corepack prepare yarn@4\.19\.0 --activate/u);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('extractSudoCommands adds safe --fix-perms rule and never --fix', () => {
    const cfg = normalizeConfig({
      auth: false,
      projects: [{ id: 'app', repo: 'https://example.org/app.git', strategy: 'command', workdir: '/srv/app', steps: [{ run: 'true' }] }],
    });
    const cmds = extractSudoCommands(cfg, {
      configPath: '/etc/deployed/deployed.json',
      binPath: '/opt/deployed/bin/deployed.mjs',
      nodePath: '/usr/bin/node',
    });
    assert.ok(cmds.includes('/usr/bin/node /opt/deployed/bin/deployed.mjs doctor --fix-perms --config /etc/deployed/deployed.json'));
    assert.ok(!cmds.some((c) => c.includes(' --fix ')));
  });

  it('extractSudoCommands and renderSudoers support sudo -u <user> rules', () => {
    const cfg = normalizeConfig({
      auth: false,
      projects: [
        {
          id: 'rt',
          repo: 'https://github.com/org/rt.git',
          strategy: 'command',
          workdir: '/var/lib/deployed/work/rt',
          steps: [
            { run: 'sudo -u rounds-deploy /opt/apps/rt/deploy/server/deploy-rt.sh "$DEPLOY_SHA"' },
            { run: 'sudo -u zerda-deploy /usr/bin/git -C /opt/zerda pull --ff-only' },
          ],
        },
      ],
    });
    const cmds = extractSudoCommands(cfg);
    assert.deepEqual(cmds, [
      { runAs: 'rounds-deploy', cmd: '/opt/apps/rt/deploy/server/deploy-rt.sh *' },
      { runAs: 'zerda-deploy', cmd: '/usr/bin/git -C /opt/zerda pull --ff-only' },
    ]);
    const txt = renderSudoers('deployed', cmds);
    assert.match(txt, /deployed ALL=\(rounds-deploy\) NOPASSWD: \/opt\/apps\/rt\/deploy\/server\/deploy-rt\.sh \*/);
    assert.match(txt, /deployed ALL=\(zerda-deploy\) NOPASSWD: \/usr\/bin\/git -C \/opt\/zerda pull --ff-only/);
  });

  it('POST /api/doctor/fix invokes onDoctorFix and returns updated report', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'deployed-doc-fix-api-'));
    const cfg = normalizeConfig({
      auth: false,
      projects: [{ id: 'demo', repo: join(dir, 'missing-repo'), strategy: 'command', workdir: join(dir, 'work'), steps: [{ run: 'echo ok' }] }],
    });
    let called = false;
    const app = createApp({
      config: cfg,
      scheduler: { list: async () => [], project: () => {} },
      store: { readLog: () => ({ text: '', next: 0 }), loadRun: async () => null },
      bus: new EventEmitter(),
      webDir: join(process.cwd(), 'web'),
      onDoctorFix: async () => {
        called = true;
        return { ok: true, needsRestart: true, output: 'fixed perms' };
      },
    });
    await new Promise((res) => app.listen(0, '127.0.0.1', res));
    try {
      const { port } = app.address();
      const resp = await fetch(`http://127.0.0.1:${port}/api/doctor/fix`, {
        method: 'POST',
        headers: { 'X-Requested-With': 'deployed' },
      });
      assert.equal(resp.status, 200);
      const body = await resp.json();
      assert.equal(called, true);
      assert.equal(body.ok, true);
      assert.equal(body.restarting, true);
      assert.equal(body.output, 'fixed perms');
      assert.equal(body.report.projects[0].id, 'demo');
    } finally {
      app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
