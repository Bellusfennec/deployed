import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../src/config.mjs';
import { createApp } from '../src/server.mjs';
import { buildPublicStatus, renderStatusRss } from '../src/status-analytics.mjs';
import { computeCheckLatencyStats, computeDeployImpact, computeDiskForecast, computeSlaStats } from '../web/monitor-ux.js';
import { makeWorld } from './helpers.mjs';

const webDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');

describe('public status analytics and RSS', () => {
  it('buildPublicStatus builds 24h/7d/30d buckets, maintenance state, and timeline7d', () => {
    const now = Math.floor(Date.now() / 1000);
    const config = normalizeConfig({
      auth: false,
      monitor: { enabled: true, publicStatus: { enabled: true, title: 'My <Status>' } },
      projects: [
        { id: 'app', name: 'App', strategy: 'command', repo: 'https://github.com/org/app.git', workdir: '/opt/app', steps: [{ name: 'b', run: 'true' }] },
      ],
    });
    const samples = [
      { ts: now - 3600, c: { chk1: [1, 12] } },
      { ts: now - 1800, c: { chk1: [1, 24] } },
      { ts: now - 900, c: { chk1: [0, null] } },
    ];
    const latest = {
      diagByProject: { app: { level: 'ok' } },
      checksByProject: { app: [{ id: 'chk1', ok: true, ms: 24 }] },
    };
    const pub = buildPublicStatus({
      config,
      samples,
      latest,
      computeIncidents: () => [{ start: now - 900, end: now - 600, dur: 300, ongoing: false, is_deploy: false }],
      maintenanceMap: { app: { active: true, reason: 'manual' } },
    });

    assert.equal(pub.overall, 'maintenance');
    assert.equal(pub.services.length, 1);
    const svc = pub.services[0];
    assert.equal(svc.level, 'maintenance');
    assert.equal(svc.maintenance.active, true);
    assert.equal(svc.buckets24h.length, 48);
    assert.equal(svc.buckets7d.length, 42);
    assert.equal(svc.buckets30d.length, 30);
    assert.equal(svc.uptime24h, 66.7);
    assert.equal(svc.uptime30d, 66.7);
    assert.equal(pub.timeline7d.length, 7);
    assert.equal(pub.timeline7d[0].items.length, 1);

    const rss = renderStatusRss(pub, 'http://localhost/status');
    assert.match(rss, /<rss version="2\.0">/u);
    assert.match(rss, /My &lt;Status&gt;/u);
    assert.match(rss, /\[Resolved\] App/u);
  });

  it('serves /api/public/status and /api/public/status.rss when enabled', async () => {
    const w = await makeWorld();
    const cfg = {
      ...w.config,
      auth: { enabled: false },
      monitor: { ...w.config.monitor, enabled: true, publicStatus: { enabled: true, title: 'Demo Status' } },
    };
    const mockMonitor = {
      getPublicStatus: (opts) => buildPublicStatus({
        config: cfg,
        samples: [],
        latest: { diagByProject: {}, checksByProject: {} },
        maintenanceMap: opts?.maintenanceMap,
      }),
    };
    const server = createApp({ config: cfg, scheduler: w.scheduler, store: w.store, monitor: mockMonitor, bus: new EventEmitter(), webDir });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const jsonRes = await fetch(`${base}/api/public/status`);
      assert.equal(jsonRes.status, 200);
      const data = await jsonRes.json();
      assert.equal(data.title, 'Demo Status');
      assert.ok(Array.isArray(data.timeline7d));

      const rssRes = await fetch(`${base}/api/public/status.rss`);
      assert.equal(rssRes.status, 200);
      assert.match(rssRes.headers.get('content-type'), /application\/rss\+xml/u);
      assert.match(await rssRes.text(), /All systems operational/u);
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await w.close();
    }
  });
});

describe('monitor UX pure helpers', () => {
  it('computeSlaStats calculates downtime, count, MTTR, and streak', () => {
    const now = Math.floor(Date.now() / 1000);
    const s = computeSlaStats({
      incidents: [
        { start: now - 5000, end: now - 4400, dur: 600, is_deploy: false },
        { start: now - 2000, end: now - 1400, dur: 600, is_deploy: false },
        { start: now - 1000, end: now - 900, dur: 100, is_deploy: true },
      ],
    });
    assert.equal(s.outageCount, 2);
    assert.equal(s.downtimeSec, 1200);
    assert.equal(s.mttrSec, 600);
    assert.ok(s.streakSec >= 1390 && s.streakSec <= 1420);
  });

  it('computeCheckLatencyStats detects p95 and degradation', () => {
    const buckets = [
      ...Array.from({ length: 18 }, () => ({ ms_avg: 20 })),
      { ms_avg: 90 },
      { ms_avg: 110 },
    ];
    const st = computeCheckLatencyStats(buckets);
    assert.equal(st.med, 20);
    assert.equal(st.p95, 110);
    assert.equal(st.degraded, true);
    assert.ok(st.pctDelta >= 300);
  });

  it('computeDiskForecast and computeDeployImpact compute sensible values', () => {
    const now = Math.floor(Date.now() / 1000);
    const f = computeDiskForecast(
      { disk_total_gb: 100, disk_used_gb: 60, disk_pct: 60 },
      [
        { t: now - 86400 * 4, disk: 52 },
        { t: now - 86400 * 3, disk: 54 },
        { t: now - 86400 * 2, disk: 56 },
        { t: now - 86400, disk: 60 },
      ],
    );
    assert.equal(f.freeGb, 40);
    assert.ok(f.daysToFull >= 10 && f.daysToFull <= 20);

    const impact = computeDeployImpact(
      now,
      [{ t: now - 300, cpu: 20 }, { t: now + 300, cpu: 40 }],
      [{ t0: now - 600, t1: now - 300, ms_avg: 10 }, { t0: now + 300, t1: now + 600, ms_avg: 25 }],
    );
    assert.match(impact, /10→25ms \(\+150%\)/u);
    assert.match(impact, /CPU 20→40%/u);
  });
});
