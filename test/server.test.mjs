import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hashPassword } from '../src/auth.mjs';
import { createApp } from '../src/server.mjs';
import { makeWorld } from './helpers.mjs';

const webDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const PASSWORD = 'a long enough password';
const JSON_HEADERS = { 'content-type': 'application/json', 'x-requested-with': 'deployed' };

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

describe('the web server', () => {
  let w;
  let server;
  let url;
  let cookie;
  before(async () => {
    w = await makeWorld();
    const passwordHash = await hashPassword(PASSWORD);
    server = createApp({ config: w.config, scheduler: w.scheduler, store: w.store, bus: w.bus, webDir, passwordHash });
    url = await listen(server);
  });
  after(async () => {
    await w.idle();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await w.close();
  });

  const login =(password, ip = '10.0.0.1', headers = JSON_HEADERS) =>
    fetch(`${url}/api/login`, { method: 'POST', headers: { ...headers, 'x-forwarded-for': ip }, body: JSON.stringify({ password }) });
  const authed = (path, init = {}) => fetch(`${url}${path}`, { ...init, headers: { cookie, 'x-requested-with': 'deployed', 'content-type': 'application/json', ...init.headers } });

  it('serves the page without a login, with a strict content policy', async () => {
    const response = await fetch(`${url}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-security-policy'), /default-src 'none'/u);
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    assert.match(await response.text(), /<div id="app">/u);
  });

  it('keeps the data behind the password', async () => {
    assert.equal((await fetch(`${url}/api/projects`)).status, 401);
    assert.equal((await fetch(`${url}/api/projects/demo`)).status, 401);
    assert.equal((await fetch(`${url}/api/health`)).status, 200);
    const session = await fetch(`${url}/api/session`);
    assert.equal(session.status, 200, 'asking before sign-in is not an error');
    assert.deepEqual(await session.json(), { signedIn: false });
  });

  it('refuses a wrong password and, after five, even the right one for a while', async () => {
    for (let i = 0; i < 5; i++) assert.equal((await login('wrong password', '10.9.9.9')).status, 401);
    assert.equal((await login(PASSWORD, '10.9.9.9')).status, 429);
    assert.equal((await login('wrong password', '10.8.8.8')).status, 401, 'another address is not affected');
  });

  it('wants the request header and the same origin on every change', async () => {
    assert.equal((await login(PASSWORD, '10.1.1.1', { 'content-type': 'application/json' })).status, 403);
    const foreign = await login(PASSWORD, '10.1.1.2', { ...JSON_HEADERS, origin: 'https://evil.example' });
    assert.equal(foreign.status, 403);
  });

  it('signs in with a cookie the page script cannot read', async () => {
    const response = await login(PASSWORD, '10.2.2.2');
    assert.equal(response.status, 200);
    const set = response.headers.get('set-cookie');
    assert.match(set, /HttpOnly/u);
    assert.match(set, /SameSite=Strict/u);
    cookie = set.split(';')[0];
    const projects = await (await authed('/api/projects')).json();
    assert.equal(projects[0].id, 'demo');
    assert.equal(projects[0].busy, 'idle');
  });

  it('refuses to start a deploy without the request header', async () => {
    const response = await fetch(`${url}/api/projects/demo/deploy`, { method: 'POST', headers: { cookie } });
    assert.equal(response.status, 403);
  });

  it('streams a run live: its steps, then its log, then the end', async () => {
    assert.equal((await authed('/api/projects/demo/deploy', { method: 'POST' })).status, 202);
    let runId;
    for (let i = 0; i < 100 && !runId; i++) {
      runId = (await w.scheduler.status('demo')).activeRun ?? (await w.lastRun())?.id;
      await new Promise((r) => setTimeout(r, 50));
    }
    const response = await authed(`/api/projects/demo/runs/${runId}/stream`);
    assert.equal(response.headers.get('content-type').split(';')[0], 'text/event-stream');
    const text = await response.text();
    const events = [...text.matchAll(/event: (\w+)\ndata: (.*)\n/gu)].map(([, name, data]) => [name, JSON.parse(data)]);
    assert.equal(events.at(-1)[0], 'end');
    const log = events.filter(([n]) => n === 'log').map(([, d]) => d.text).join('');
    assert.match(log, /##deployed step 1: Fetch/u);
    assert.match(log, /building [0-9a-f]{7}/u);
    assert.ok(!log.includes('supersecretvalue123'));
    const last = events.filter(([n]) => n === 'run').at(-1)[1];
    assert.equal(last.status, 'success');
  });

  it('reads the finished log from an offset and refuses odd run ids', async () => {
    const run = await w.lastRun();
    const full = await (await authed(`/api/projects/demo/runs/${run.id}/log`)).json();
    const tail = await (await authed(`/api/projects/demo/runs/${run.id}/log?from=${full.next - 5}`)).json();
    assert.equal(tail.text.length, 5);
    assert.equal((await authed('/api/projects/demo/runs/..%2f..%2fetc')).status, 404);
    assert.equal((await authed('/api/projects/nope')).status, 404);
  });

  it('says 404 to a release that is not there', async () => {
    await w.idle();
    assert.equal((await authed('/api/projects/demo/rollback', { method: 'POST', body: JSON.stringify({ release: 'nope' }) })).status, 404);
  });

  it('ends the session on sign-out', async () => {
    assert.equal((await authed('/api/logout', { method: 'POST' })).status, 200);
    assert.equal((await authed('/api/projects')).status, 401);
  });
});

describe('hostile requests', () => {
  let w;
  let server;
  let url;
  before(async () => {
    w = await makeWorld();
    server = createApp({ config: w.config, scheduler: w.scheduler, store: w.store, bus: w.bus, webDir, passwordHash: await hashPassword(PASSWORD) });
    url = await listen(server);
  });
  after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await w.close();
  });
  const login = (headers, ip) =>
    fetch(`${url}/api/login`, { method: 'POST', headers: { ...JSON_HEADERS, 'x-forwarded-for': ip, ...headers }, body: JSON.stringify({ password: 'nope' }) });

  it('answers 403, not 500, to an Origin that is not an address', async () => {
    assert.equal((await login({ origin: 'null' }, '10.5.0.1')).status, 403);
    assert.equal((await login({ origin: 'not a url' }, '10.5.0.2')).status, 403);
  });

  it('checks only three passwords at a time, so a flood cannot exhaust memory', async () => {
    const statuses = await Promise.all(Array.from({ length: 14 }, (_, i) => login({}, `10.6.0.${i}`).then((r) => r.status)));
    assert.ok(statuses.includes(429), `statuses: ${statuses}`);
    assert.ok(statuses.includes(401), 'the ones that were checked were answered');
  });

  it('sends the hardening headers on every kind of answer', async () => {
    for (const path of ['/', '/api/health', '/nope']) {
      const response = await fetch(`${url}${path}`);
      assert.equal(response.headers.get('cross-origin-opener-policy'), 'same-origin', path);
      assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin', path);
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff', path);
    }
  });

  it('refuses a body that is too large and a non-JSON body', async () => {
    const big = await fetch(`${url}/api/login`, { method: 'POST', headers: JSON_HEADERS, body: 'x'.repeat(10_000) }).catch(() => ({ status: 'reset' }));
    assert.ok(big.status === 413 || big.status === 'reset', `status ${big.status}`);
    assert.equal((await fetch(`${url}/api/login`, { method: 'POST', headers: JSON_HEADERS, body: '{not json' })).status, 400);
  });
});

describe('allowedHosts and the Secure flag', () => {
  let w;
  before(async () => {
    w = await makeWorld();
  });
  after(() => w.close());
  const start = async (patch) => {
    const config = { ...w.config, ...patch };
    const server = createApp({ config, scheduler: w.scheduler, store: w.store, bus: w.bus, webDir, passwordHash: await hashPassword(PASSWORD) });
    return { server, url: await listen(server) };
  };
  const stop = async (s) => {
    s.server.closeAllConnections();
    await new Promise((resolve) => s.server.close(resolve));
  };
  const get = (url, host) =>
    new Promise((resolve, reject) => {
      const u = new URL(url);
      const req = httpRequest({ host: u.hostname, port: u.port, path: u.pathname, headers: host ? { host } : {} }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end();
    });

  it('refuses a Host that is not on the list (DNS rebinding) and accepts the ones that are', async () => {
    const s = await start({ allowedHosts: ['deploy.example.com'], trustProxy: false });
    try {
      assert.equal(await get(`${s.url}/api/health`), 421, 'the address of the machine itself is not on the list');
      assert.equal(await get(`${s.url}/api/health`, 'evil.example'), 421);
      assert.equal(await get(`${s.url}/api/health`, 'deploy.example.com'), 200);
      assert.equal(await get(`${s.url}/api/health`, 'Deploy.Example.com:443'), 200, 'case and port do not matter');
    } finally {
      await stop(s);
    }
  });

  it('marks the cookie Secure when told to, even if the proxy hid the HTTPS, and never when told not to', async () => {
    const login = (s) => fetch(`${s.url}/api/login`, { method: 'POST', headers: { ...JSON_HEADERS, 'x-forwarded-proto': 'https' }, body: JSON.stringify({ password: PASSWORD }) });
    const always = await start({ cookieSecure: true });
    const never = await start({ cookieSecure: false });
    const auto = await start({ cookieSecure: 'auto' });
    try {
      assert.match((await login(always)).headers.get('set-cookie'), /; Secure/u);
      assert.doesNotMatch((await login(never)).headers.get('set-cookie'), /Secure/u);
      assert.match((await login(auto)).headers.get('set-cookie'), /; Secure/u, 'auto trusts the proxy header');
    } finally {
      await Promise.all([stop(always), stop(never), stop(auto)]);
    }
  });
});

describe('living under a path of a shared domain', () => {
  let w;
  let server;
  let url;
  before(async () => {
    w = await makeWorld();
    w.config.basePath = '/deploy';
    server = createApp({ config: w.config, scheduler: w.scheduler, store: w.store, bus: w.bus, webDir, passwordHash: await hashPassword(PASSWORD) });
    url = await listen(server);
  });
  after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await w.close();
  });

  it('redirects /deploy to /deploy/, serves under it and nowhere else', async () => {
    const redirect = await fetch(`${url}/deploy`, { redirect: 'manual' });
    assert.equal(redirect.status, 308);
    assert.equal(redirect.headers.get('location'), '/deploy/');
    assert.equal((await fetch(`${url}/deploy/`)).status, 200);
    assert.equal((await fetch(`${url}/deploy/api/health`)).status, 200);
    assert.equal((await fetch(`${url}/api/health`)).status, 404);
  });

  it('scopes the cookie to the path', async () => {
    const response = await fetch(`${url}/deploy/api/login`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ password: PASSWORD }) });
    assert.match(response.headers.get('set-cookie'), /Path=\/deploy/u);
  });
});

describe('monitor, units, logs, config editor, and optional auth endpoints', () => {
  it('allows auth: false and serves /api/meta, /api/monitor/*, /api/units, /api/logs, /api/projects/:id/timings, and /api/config', async (t) => {
    const { EventEmitter } = await import('node:events');
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { normalizeConfig } = await import('../src/config.mjs');
    const { Monitor } = await import('../src/monitor.mjs');
    const { Scheduler } = await import('../src/scheduler.mjs');
    const { DaemonLog, Store } = await import('../src/store.mjs');

    const dir = mkdtempSync(join(tmpdir(), 'deployed-srv-ext-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const logFile = join(dir, 'app.log');
    writeFileSync(logFile, 'hello log\nline 2\n');
    const cfgPath = join(dir, 'deployed.json');
    const rawCfg = {
      auth: false,
      dataDir: dir,
      monitor: { enabled: true, gateway: { enabled: false }, external: { enabled: false } },
      projects: [
        {
          id: 'demo',
          repo: 'https://example.com/demo.git',
          strategy: 'command',
          workdir: dir,
          steps: [{ name: 'ok', run: 'echo ok' }],
          logs: { app: logFile },
          units: [{ id: 'demo', unit: 'demo.service', allowControl: false }],
        },
      ],
    };
    writeFileSync(cfgPath, JSON.stringify(rawCfg, null, 2));

    const config = normalizeConfig(rawCfg, dir);
    const bus = new EventEmitter();
    const store = new Store(dir);
    await store.init(config.projects);
    const scheduler = new Scheduler({ config, store, bus });
    const monitor = new Monitor({ config, scheduler, dataDir: dir });
    const daemonLog = new DaemonLog();
    daemonLog.push('daemon started');

    let reloaded = false;
    const server = createApp({
      config,
      configPath: cfgPath,
      scheduler,
      store,
      monitor,
      daemonLog,
      bus,
      webDir,
      onConfigReload: async (next) => {
        reloaded = true;
        await scheduler.reloadConfig(next);
        monitor.reloadConfig(next);
      },
    });
    t.after(() => server.close());
    const url = await listen(server);

    const session = await (await fetch(`${url}/api/session`)).json();
    assert.deepEqual(session, { signedIn: true });

    const meta = await (await fetch(`${url}/api/meta`)).json();
    assert.equal(meta.authEnabled, false);
    assert.equal(meta.allowConfigEdit, true);

    const monData = await (await fetch(`${url}/api/monitor/data?project=demo&range=1h`)).json();
    assert.equal(monData.projectId, 'demo');

    const timings = await (await fetch(`${url}/api/projects/demo/timings`)).json();
    assert.deepEqual(timings, []);

    const units = await (await fetch(`${url}/api/units?project=demo`)).json();
    assert.equal(units[0].id, 'demo');

    const logRes = await (await fetch(`${url}/api/logs/app?project=demo`)).json();
    assert.match(logRes.text, /hello log/);

    const daemonRes = await (await fetch(`${url}/api/daemon/log`)).json();
    assert.deepEqual(daemonRes.lines, ['daemon started']);

    const cfgGet = await (await fetch(`${url}/api/config`)).json();
    assert.equal(cfgGet.config.projects[0].id, 'demo');

    const updatedRaw = { ...cfgGet.config, ui: { title: 'custom-title' } };
    const putRes = await fetch(`${url}/api/config`, {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify({ config: updatedRaw }),
    });
    assert.equal(putRes.status, 200);
    assert.equal(reloaded, true);

    const metaAfter = await (await fetch(`${url}/api/meta`)).json();
    assert.equal(metaAfter.ui.title, 'custom-title');
  });
});
