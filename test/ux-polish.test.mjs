import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hashPassword } from '../src/auth.mjs';
import { createApp } from '../src/server.mjs';
import { computeConfigDiff } from '../web/settings-diff.js';
import { computeMedianDelta, extractFailureExcerpt, fuzzyMatch } from '../web/ux-polish.js';
import { makeWorld } from './helpers.mjs';

const webDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const PASSWORD = 'a long enough password';
const JSON_HEADERS = { 'content-type': 'application/json', 'x-requested-with': 'deployed' };

async function listen(srv) {
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${srv.address().port}`;
}

describe('UX polish pure helpers', () => {
  it('fuzzyMatch scores direct and subsequence matches and rejects misses', () => {
    assert.ok(fuzzyMatch('web', 'web-app') > fuzzyMatch('wba', 'web-app'));
    assert.ok(fuzzyMatch('wba', 'web-app') >= 0);
    assert.equal(fuzzyMatch('xyz', 'web-app'), -1);
    assert.equal(fuzzyMatch('', 'anything'), 0);
  });

  it('computeConfigDiff detects added, removed, changed fields and redacts secrets', () => {
    const saved = { port: 6767, auth: { passwordHash: 'oldhash' }, oldKey: 1, projects: [{ id: 'a' }] };
    const next = { port: 8080, auth: { passwordHash: 'newhash' }, newKey: 2, projects: [{ id: 'a' }, { id: 'b' }] };
    const diff = computeConfigDiff(saved, next);
    const byPath = Object.fromEntries(diff.map((d) => [d.path, d]));
    assert.equal(byPath.port.kind, 'changed');
    assert.equal(byPath.port.before, '6767');
    assert.equal(byPath.port.after, '8080');
    assert.equal(byPath.oldKey.kind, 'removed');
    assert.equal(byPath.newKey.kind, 'added');
    assert.equal(byPath['auth.passwordHash'].before, '••••••');
    assert.equal(byPath['auth.passwordHash'].after, '••••••');
    assert.equal(byPath['projects[1]'].kind, 'added');
  });

  it('extractFailureExcerpt picks error lines with minimal context', () => {
    const log = [
      'line 1 info',
      'line 2 info',
      'line 3 compiling',
      'Error: Cannot find module foo',
      'exit code 1',
      'trailing info',
    ].join('\n');
    const ex = extractFailureExcerpt(log);
    assert.match(ex, /Error: Cannot find module foo/u);
    assert.match(ex, /exit code 1/u);
    assert.ok(ex.split('\n').length <= 5);
  });

  it('computeMedianDelta compares duration against median of >=3 ok runs', () => {
    assert.equal(computeMedianDelta(40000, [{ ok: true, total: 60 }, { ok: true, total: 55 }]), null);
    const faster = computeMedianDelta(40000, [
      { ok: true, total: 50 },
      { ok: true, total: 60 },
      { ok: true, total: 70 },
    ]);
    assert.equal(faster.faster, true);
    assert.equal(faster.deltaMs, -20000);
    const slower = computeMedianDelta(80000, [
      { ok: true, total: 50 },
      { ok: true, total: 60 },
      { ok: true, total: 70 },
    ]);
    assert.equal(slower.faster, false);
    assert.equal(slower.deltaMs, 20000);
  });
});

describe('UX backend endpoints (/api/events and /api/settings/test)', () => {
  let w;
  let server;
  let url;
  let cookie;
  let healthSrv;
  let healthUrl;

  before(async () => {
    healthSrv = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    healthUrl = await listen(healthSrv);

    w = await makeWorld();
    const passwordHash = await hashPassword(PASSWORD);
    server = createApp({
      config: w.config,
      configPath: join(w.root, 'deployed.json'),
      scheduler: w.scheduler,
      store: w.store,
      bus: w.bus,
      webDir,
      passwordHash,
    });
    url = await listen(server);
    const loginRes = await fetch(`${url}/api/login`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ password: PASSWORD }),
    });
    cookie = loginRes.headers.get('set-cookie').split(';')[0];
  });

  after(async () => {
    await w.idle();
    server.closeAllConnections();
    healthSrv.closeAllConnections();
    await new Promise((r) => server.close(r));
    await new Promise((r) => healthSrv.close(r));
    await w.close();
  });

  const authed = (path, init = {}) =>
    fetch(`${url}${path}`, { ...init, headers: { ...JSON_HEADERS, cookie, ...init.headers } });

  it('requires auth for /api/events and /api/settings/test', async () => {
    assert.equal((await fetch(`${url}/api/events`)).status, 401);
    assert.equal((await fetch(`${url}/api/settings/test`, { method: 'POST', headers: JSON_HEADERS, body: '{}' })).status, 401);
  });

  it('streams initial unified status event from /api/events', async () => {
    const ctrl = new AbortController();
    const res = await authed('/api/events', { signal: ctrl.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/u);
    const reader = res.body.getReader();
    const { value } = await reader.read();
    const chunk = new TextDecoder().decode(value);
    assert.match(chunk, /event: status/u);
    assert.match(chunk, /"projects":/u);
    ctrl.abort();
    await reader.cancel().catch(() => {});
  });

  it('validates /api/settings/test and probes a local HTTP health endpoint', async () => {
    const badUrl = await authed('/api/settings/test', {
      method: 'POST',
      body: JSON.stringify({ kind: 'health', url: 'file:///etc/passwd' }),
    });
    assert.equal(badUrl.status, 400);

    const badGit = await authed('/api/settings/test', {
      method: 'POST',
      body: JSON.stringify({ kind: 'git', repo: '--upload-pack=evil' }),
    });
    assert.equal(badGit.status, 400);

    const okHealth = await authed('/api/settings/test', {
      method: 'POST',
      body: JSON.stringify({ kind: 'health', url: healthUrl }),
    });
    assert.equal(okHealth.status, 200);
    const data = await okHealth.json();
    assert.equal(data.ok, true);
    assert.equal(data.status, 200);
    assert.equal(typeof data.latencyMs, 'number');
  });
});
