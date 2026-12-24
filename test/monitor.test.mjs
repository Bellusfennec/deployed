import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diagnose, HostSampler, Monitor, probeCommand, probeHttp, probeTcp } from '../src/monitor.mjs';
import { normalizeConfig } from '../src/config.mjs';

describe('monitor probes and diagnosis', () => {
  it('diagnoses chain failures, dependencies, network, TLS, host vitals, and custom diagnosisRules', () => {
    const project = {
      id: 'app',
      monitor: {
        chain: [
          { id: 'unit', label: 'systemd', type: 'systemd', unit: 'app.service' },
          { id: 'local', label: ':8888', type: 'http', url: 'http://127.0.0.1:8888/status' },
          { id: 'pub', label: 'public', type: 'http', url: 'https://app.example.com/' },
        ],
        dependencies: [{ id: 'db', label: 'PostgreSQL', type: 'tcp', host: '127.0.0.1', ports: [5432] }],
        tls: { host: 'app.example.com', port: 443, warnDays: 14 },
        diagnosisRules: [
          {
            when: { unit: 'ok', local: 'bad', db: 'ok' },
            level: 'warn',
            title: 'Custom rule matched',
            detail: 'Backend hung while DB is fine',
          },
        ],
      },
    };
    const globalConfig = { lanTargets: [{ id: 'lan1', label: 'LAN1', host: '192.168.1.10', ports: [80] }], tlsWarnDays: 14 };

    // Custom rule precedence
    const custom = diagnose({
      checksById: {
        unit: { state: 'ok' },
        local: { state: 'bad', detail: 'timeout' },
        pub: { state: 'bad' },
        db: { state: 'ok' },
      },
      project,
      globalConfig,
    });
    assert.equal(custom.level, 'warn');
    assert.equal(custom.title, 'Custom rule matched');

    // Deploy active / stopped unit
    const stopped = diagnose({
      checksById: {
        unit: { state: 'muted', detail: 'stopped' },
        local: { state: 'bad' },
      },
      project,
      globalConfig,
      deployActive: true,
    });
    assert.equal(stopped.level, 'warn');
    assert.match(stopped.title, /stopped/);

    // Dependency down
    const dbDown = diagnose({
      checksById: {
        unit: { state: 'ok' },
        local: { state: 'bad', detail: '500' },
        db: { state: 'bad', detail: 'conn refused' },
      },
      project,
      globalConfig,
    });
    assert.equal(dbDown.level, 'bad');
    assert.match(dbDown.title, /PostgreSQL/);

    // Public down while internet is down
    const extDown = diagnose({
      checksById: {
        unit: { state: 'ok' },
        local: { state: 'ok' },
        pub: { state: 'bad', detail: 'timeout' },
        db: { state: 'ok' },
        ext_tcp: { state: 'bad' },
        ext_http: { state: 'bad' },
      },
      project,
      globalConfig,
    });
    assert.equal(extDown.level, 'bad');
    assert.match(extDown.title, /internet/);

    // Local domain DNS failure while external IP works
    const dnsLocalDown = diagnose({
      checksById: {
        unit: { state: 'ok' },
        local: { state: 'ok' },
        pub: { state: 'bad', detail: 'DNS: ENOTFOUND' },
        db: { state: 'ok' },
        ext_tcp: { state: 'ok' },
        dns_local: { state: 'bad', detail: 'DNS: ENOTFOUND' },
      },
      project,
      globalConfig,
    });
    assert.equal(dnsLocalDown.level, 'bad');
    assert.match(dnsLocalDown.title, /DNS/);

    // TLS expiring soon
    const tlsWarn = diagnose({
      checksById: {
        unit: { state: 'ok' },
        local: { state: 'ok' },
        pub: { state: 'ok' },
        db: { state: 'ok' },
      },
      project,
      globalConfig,
      tls: { days: 5, expires: '2026-12-20', cn: 'app.example.com' },
    });
    assert.equal(tlsWarn.level, 'warn');
    assert.match(tlsWarn.title, /TLS/);

    // TLS warn disabled with warnDays: 0 (valid cert -> ok, expired -> bad)
    const tlsOffProj = { ...project, monitor: { ...project.monitor, tls: { host: 'app.example.com', warnDays: 0 } } };
    const tlsOffOk = diagnose({
      checksById: { unit: { state: 'ok' }, local: { state: 'ok' }, pub: { state: 'ok' }, db: { state: 'ok' } },
      project: tlsOffProj,
      globalConfig,
      tls: { days: 5, expires: '2026-12-20', cn: 'app.example.com' },
    });
    assert.equal(tlsOffOk.level, 'ok');

    // TLS warnDays: 30 triggers warn for 20-day cert
    const tls30Proj = { ...project, monitor: { ...project.monitor, tls: { host: 'app.example.com', warnDays: 30 } } };
    const tls30Warn = diagnose({
      checksById: { unit: { state: 'ok' }, local: { state: 'ok' }, pub: { state: 'ok' }, db: { state: 'ok' } },
      project: tls30Proj,
      globalConfig,
      tls: { days: 20, expires: '2027-01-06', cn: 'app.example.com' },
    });
    assert.equal(tls30Warn.level, 'warn');

    // Auto-inferred TLS host when only warnDays is configured
    const normCfg = normalizeConfig({
      auth: false,
      monitor: { tlsWarnDays: 0 },
      projects: [{
        id: 'app',
        repo: 'https://example.com/repo.git',
        strategy: 'command',
        workdir: '/tmp',
        steps: [{ name: 'ok', run: 'echo ok' }],
        monitor: {
          chain: [{ id: 'pub', label: 'pub', type: 'http', url: 'https://app.example.com/' }],
          tls: { warnDays: 30 },
        },
      }],
    }, '/tmp');
    assert.equal(normCfg.monitor.tlsWarnDays, 0);
    assert.equal(normCfg.projects[0].monitor.tls.host, 'app.example.com');
    assert.equal(normCfg.projects[0].monitor.tls.warnDays, 30);

    // All OK
    const ok = diagnose({
      checksById: {
        unit: { state: 'ok' },
        local: { state: 'ok' },
        pub: { state: 'ok' },
        db: { state: 'ok' },
      },
      project,
      globalConfig,
      tls: { days: 60, expires: '2027-02-15', cn: 'app.example.com' },
      host: { ram_pct: 40, disk_pct: 50 },
    });
    assert.equal(ok.level, 'ok');
  });

  it('probes local HTTP, TCP and command checks and samples host vitals', async () => {
    const srv = createServer((req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const { port } = srv.address();
    try {
      const httpOk = await probeHttp('h1', 'app', 'local', `http://127.0.0.1:${port}/`);
      assert.equal(httpOk.ok, true);
      assert.equal(httpOk.detail, 'HTTP 200');

      const tcpOk = await probeTcp('t1', 'app', 'tcp', '127.0.0.1', [port]);
      assert.equal(tcpOk.ok, true);

      const cmdOk = await probeCommand('c1', 'app', 'cmd', 'node -e "console.log(123)"');
      assert.equal(cmdOk.ok, true);
      assert.equal(cmdOk.detail, '123');

      const sampler = new HostSampler();
      sampler.read();
      const v = sampler.read();
      assert.ok(v.cores >= 1);
      assert.ok(v.ram_total_gb > 0);
    } finally {
      srv.close();
    }
  });

  it('aggregates uptime series and incidents in Monitor', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deployed-mon-'));
    const srv = createServer((req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const { port } = srv.address();

    try {
      const config = normalizeConfig({
        auth: false,
        dataDir: dir,
        monitor: {
          enabled: true,
          intervalSec: 10,
          host: { enabled: false },
          gateway: { enabled: false },
          external: { enabled: false },
        },
        projects: [
          {
            id: 'demo',
            repo: 'https://example.com/demo.git',
            strategy: 'command',
            workdir: dir,
            steps: [{ name: 'noop', run: 'echo ok' }],
            monitor: {
              chain: [
                { id: 'local', label: 'local', type: 'http', url: `http://127.0.0.1:${port}/`, status: 200 },
              ],
            },
          },
        ],
      }, dir);

      const fakeScheduler = { list: async () => [{ id: 'demo', busy: 'idle' }] };
      const mon = new Monitor({ config, scheduler: fakeScheduler, dataDir: dir });
      await mon.probeOnce();
      const data = await mon.getData({ projectId: 'demo', range: '1h' });
      assert.equal(data.samples, 1);
      assert.equal(data.diagnosis.level, 'ok');
      assert.equal(data.checks.find((c) => c.id === 'demo:local')?.uptime, 100);
      const summary = mon.getSummary('demo');
      assert.equal(summary.level, 'ok');
      assert.match(summary.text, /^monitor \(\d+ms\)$/);

      // reloadConfig updates Monitor config & diagnosis immediately
      const nextCfg = normalizeConfig({
        ...config,
        monitor: { ...config.monitor, intervalSec: 45, tlsWarnDays: 0 },
      }, dir);
      mon.reloadConfig(nextCfg);
      const afterReload = await mon.getData({ projectId: 'demo', range: '1h' });
      assert.equal(afterReload.interval, 45);
      assert.equal(afterReload.hasConfiguredChecks, true);
      assert.ok(Array.isArray(afterReload.allIncidents));

      for (const r of ['15m', '30m', '30d']) {
        const d = await mon.getData({ projectId: 'demo', range: r });
        assert.equal(d.range, r);
      }
    } finally {
      srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
