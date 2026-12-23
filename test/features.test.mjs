import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hashPassword } from '../src/auth.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { JobScheduler } from '../src/cron.mjs';
import { FleetManager } from '../src/fleet.mjs';
import { Monitor } from '../src/monitor.mjs';
import { Scheduler } from '../src/scheduler.mjs';
import { createApp } from '../src/server.mjs';
import { renderBadgeSvg } from '../src/status-page.mjs';
import { Store } from '../src/store.mjs';

const WEB = join(process.cwd(), 'web');

async function startServer(app) {
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const { port } = app.address();
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => app.close(resolve)),
  };
}

test('renderBadgeSvg escapes XML and outputs valid SVG', () => {
  const svg = renderBadgeSvg({ label: 'a<b>c', statusText: 'ok & 100%', color: '#3fb950' });
  assert.ok(svg.startsWith('<svg'));
  assert.ok(svg.includes('a&lt;b&gt;c'));
  assert.ok(svg.includes('ok &amp; 100%'));
  assert.ok(!svg.includes('<b>'));
});

test('end-to-end features: pause, actions, env editor, public status, badges, jobs, fleet bearer auth', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deployed-feat-'));
  const workdir = join(dir, 'app');
  await mkdir(workdir, { recursive: true });
  const envFile = join(dir, '.env');
  await writeFile(envFile, 'PORT=3000\nMY_SECRET=verysecretvalue\n', 'utf8');
  const passwordHash = await hashPassword('pw-123456');

  const cfg = normalizeConfig(
    {
      dataDir: join(dir, 'data'),
      auth: { passwordHash },
      monitor: { enabled: true, publicStatus: { enabled: true, title: 'My Cloud' } },
      jobs: [
        {
          id: 'ping-job',
          name: 'Ping Job',
          schedule: '*/5 * * * *',
          run: 'node -e "console.log(\'job-ok\')"',
        },
      ],
      fleet: {
        apiToken: 'fleet-secret-token',
        pollSeconds: 60,
        nodes: [],
      },
      projects: [
        {
          id: 'demo',
          name: 'Demo App',
          repo: 'https://github.com/example/demo.git',
          strategy: 'command',
          workdir,
          envFile,
          steps: [{ name: 'build', run: 'node -e "console.log(1)"' }],
          actions: [
            { id: 'greet', label: 'Greet', run: 'node -e "console.log(\'action-hi\', process.env.MY_SECRET)"' },
          ],
        },
      ],
    },
    dir,
  );

  const bus = new EventEmitter();
  const store = new Store(cfg.dataDir);
  await store.init(cfg.projects);
  const scheduler = new Scheduler({ config: cfg, store, bus });
  const monitor = new Monitor({ config: cfg, scheduler, dataDir: cfg.dataDir });
  const jobScheduler = new JobScheduler({ config: cfg, dataDir: cfg.dataDir, bus });
  await jobScheduler.start();
  const fleetManager = new FleetManager({ config: cfg, scheduler, monitor });
  const app = createApp({ config: cfg, scheduler, store, monitor, jobScheduler, fleetManager, bus, webDir: WEB });
  const srv = await startServer(app);

  try {
    // Public status & badge (#8) work without auth
    const pubHtml = await fetch(`${srv.base}/status`);
    assert.equal(pubHtml.status, 200);
    const pubJson = await fetch(`${srv.base}/api/public/status`);
    assert.equal(pubJson.status, 200);
    const pubData = await pubJson.json();
    assert.equal(pubData.title, 'My Cloud');
    assert.equal(pubData.services.length, 1);
    assert.equal(pubData.services[0].id, 'demo');
    assert.ok(!JSON.stringify(pubData).includes('verysecretvalue'));

    const badgeRes = await fetch(`${srv.base}/api/badge/demo.svg`);
    assert.equal(badgeRes.status, 200);
    assert.ok((await badgeRes.text()).includes('<svg'));

    // Fleet Bearer auth (#10) allows read-only GET, rejects mutating POST
    const fleetGet = await fetch(`${srv.base}/api/projects`, {
      headers: { Authorization: 'Bearer fleet-secret-token' },
    });
    assert.equal(fleetGet.status, 200);
    const fleetBad = await fetch(`${srv.base}/api/projects`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    assert.equal(fleetBad.status, 401);
    const fleetPost = await fetch(`${srv.base}/api/projects/demo/pause`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer fleet-secret-token',
        'X-Requested-With': 'deployed',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ paused: true }),
    });
    assert.equal(fleetPost.status, 401);

    // Login
    const loginRes = await fetch(`${srv.base}/api/login`, {
      method: 'POST',
      headers: { 'X-Requested-With': 'deployed', 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'pw-123456' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];
    const authHeaders = { Cookie: cookie, 'X-Requested-With': 'deployed', 'content-type': 'application/json' };

    // Meta exposes new feature flags
    const meta = await (await fetch(`${srv.base}/api/meta`, { headers: authHeaders })).json();
    assert.equal(meta.publicStatusEnabled, true);
    assert.equal(meta.jobsCount, 1);
    assert.equal(meta.projects[0].hasEnvFile, true);
    assert.equal(meta.projects[0].actions.length, 1);

    // Pause / resume auto-deploy (#6)
    const pRes = await fetch(`${srv.base}/api/projects/demo/pause`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ paused: true, reason: 'maintenance' }),
    });
    assert.equal(pRes.status, 200);
    const pData = await pRes.json();
    assert.equal(pData.autoDeployPaused, true);
    assert.equal((await scheduler.status('demo')).autoDeployPaused, true);

    // One-click action (#4) runs and redacts secrets without touching state.deployed
    const actRes = await fetch(`${srv.base}/api/projects/demo/actions/greet`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(actRes.status, 202);
    let actRun = null;
    for (let i = 0; i < 40; i += 1) {
      const runs = await store.listRuns('demo', 5);
      actRun = runs.find((r) => r.kind === 'action');
      if (actRun && actRun.status === 'success') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(actRun?.status, 'success');
    const actLog = store.readLog('demo', actRun.id, 0).text;
    assert.ok(actLog.includes('action-hi'));
    assert.ok(!actLog.includes('verysecretvalue'));
    assert.equal((await store.readState('demo')).deployed, undefined);

    // .env editor GET/PUT (#7)
    const envGet = await (await fetch(`${srv.base}/api/projects/demo/env`, { headers: authHeaders })).json();
    assert.equal(envGet.exists, true);
    assert.equal(envGet.entries.find((e) => e.key === 'MY_SECRET').sensitive, true);
    const envPut = await fetch(`${srv.base}/api/projects/demo/env`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ entries: [{ key: 'PORT', value: '4000' }, { key: 'MY_SECRET', value: 'updated-secret' }] }),
    });
    assert.equal(envPut.status, 200);
    assert.equal(await readFile(envFile, 'utf8'), 'PORT=4000\nMY_SECRET=updated-secret\n');
    assert.ok((await readFile(`${envFile}.bak`, 'utf8')).includes('PORT=3000'));

    // Jobs API (#9)
    const jobsList = await (await fetch(`${srv.base}/api/jobs`, { headers: authHeaders })).json();
    assert.equal(jobsList.length, 1);
    const runJobRes = await fetch(`${srv.base}/api/jobs/ping-job/run`, { method: 'POST', headers: authHeaders });
    assert.equal(runJobRes.status, 202);

    // Monitor data includes deploys array (#2)
    const monData = await (await fetch(`${srv.base}/api/monitor/data?project=demo&range=24h`, { headers: authHeaders })).json();
    assert.ok(Array.isArray(monData.deploys));

    // Cron preview, Disk breakdown, Fleet test, PWA manifest
    const manifestRes = await fetch(`${srv.base}/manifest.webmanifest`);
    assert.equal(manifestRes.status, 200);
    assert.equal((await manifestRes.json()).short_name, 'deployed');

    const cronOk = await (await fetch(`${srv.base}/api/cron/preview`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ schedule: '0 3 * * *' }),
    })).json();
    assert.equal(cronOk.ok, true);
    assert.ok(cronOk.nextRunAt);

    const cronBad = await (await fetch(`${srv.base}/api/cron/preview`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ schedule: 'not-a-cron' }),
    })).json();
    assert.equal(cronBad.ok, false);

    const diskRes = await (await fetch(`${srv.base}/api/monitor/disk`, { headers: authHeaders })).json();
    assert.ok(Array.isArray(diskRes.items));

    const testNodeRes = await (await fetch(`${srv.base}/api/fleet/test`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ url: srv.base, token: 'fleet-secret-token' }),
    })).json();
    assert.equal(testNodeRes.ok, true);
    assert.equal(testNodeRes.projectsCount, 1);

    // FleetManager polling a remote node (#10)
    const hubCfg = normalizeConfig(
      {
        dataDir: join(dir, 'hub-data'),
        auth: false,
        fleet: {
          nodes: [{ id: 'node-a', name: 'Node A', url: srv.base, token: 'fleet-secret-token', tags: ['prod'] }],
        },
        projects: cfg.projects,
      },
      dir,
    );
    const hubFleet = new FleetManager({ config: hubCfg, scheduler, monitor });
    const snap = await hubFleet.pollNow();
    assert.equal(snap.totals.nodes, 2);
    const remote = snap.nodes.find((n) => n.id === 'node-a');
    assert.ok(remote);
    assert.notEqual(remote.status, 'offline');
    assert.equal(remote.projects.length, 1);
    assert.equal(remote.projects[0].autoDeployPaused, true);
    assert.ok(!JSON.stringify(snap).includes('fleet-secret-token'));
  } finally {
    await jobScheduler.stop();
    await scheduler.stop();
    monitor.stop();
    await srv.close();
    await rm(dir, { recursive: true, force: true });
  }
});
