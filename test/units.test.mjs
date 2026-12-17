import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { probeHttp } from '../src/monitor.mjs';
import { Run } from '../src/run.mjs';
import { FailureLimiter, hashPassword, parseCookies, Sessions, verifyPassword } from '../src/auth.mjs';
import { ConfigError, normalizeConfig, parseEnvFile } from '../src/config.mjs';
import { commitUrl } from '../src/git.mjs';
import { probe, waitHealthy } from '../src/health.mjs';
import { buildEnv, planSteps } from '../src/pipeline.mjs';
import { cleanLine, LineSplitter, makeRedactor, secretValues } from '../src/redact.mjs';
import { releaseId, releasesToRemove } from '../src/release-fs.mjs';
import { newRunId, RUN_ID } from '../src/store.mjs';
import { PASSWORD_HASH } from './helpers.mjs';

const base = { auth: { passwordHash: PASSWORD_HASH } };
const project = { id: 'a', repo: 'git@x:y/z.git', steps: [{ run: 'true' }], release: { dir: '/srv/a' } };

describe('configuration', () => {
  it('names every problem at once', () => {
    assert.throws(
      () => normalizeConfig({ projects: [{ id: 'Bad Id', steps: [] }] }),
      (error) => error instanceof ConfigError && error.problems.length >= 4,
    );
  });
  it('fills defaults', () => {
    const c = normalizeConfig({ ...base, projects: [project] });
    assert.equal(c.projects[0].branch, 'main');
    assert.equal(c.projects[0].pollSeconds, 30);
    assert.equal(c.projects[0].strategy, 'releases');
    assert.equal(c.listen.host, '127.0.0.1');
    assert.equal(c.listen.port, 6767);
    assert.equal(c.trustProxy, true);
    assert.equal(c.basePath, '');
    const withLog = normalizeConfig({ ...base, projects: [{ ...project, logs: { front: { path: '/tmp/f.log', step: 'front' } } }] });
    assert.equal(withLog.projects[0].logs.front.step, 'front');
  });
  it('does not trust forwarded addresses when it listens on the network', () => {
    assert.equal(normalizeConfig({ ...base, listen: { host: '0.0.0.0' }, projects: [project] }).trustProxy, false);
  });
  it('accepts a path to live under and refuses a bad one', () => {
    assert.equal(normalizeConfig({ ...base, basePath: '/deploy/', projects: [project] }).basePath, '/deploy');
    assert.throws(() => normalizeConfig({ ...base, basePath: '/a b', projects: [project] }), ConfigError);
  });
  it('wants a workdir for the command strategy and a release dir for releases', () => {
    assert.throws(() => normalizeConfig({ ...base, projects: [{ ...project, strategy: 'command', release: {} }] }), /workdir/u);
    assert.throws(() => normalizeConfig({ ...base, projects: [{ ...project, release: {} }] }), /release\.dir/u);
  });
  it('refuses a duplicate id and a missing password hash', () => {
    assert.throws(() => normalizeConfig({ ...base, projects: [project, project] }), /duplicate/u);
    assert.throws(() => normalizeConfig({ projects: [project] }), /passwordHash/u);
  });
  it('reads env files', () => {
    assert.deepEqual(parseEnvFile('# c\nA=1\nB="two words"\n\nbad\n'), { A: '1', B: 'two words' });
  });
});

describe('configuration hardening', () => {
  const bad = (patch) => () => normalizeConfig({ ...base, projects: [{ ...project, ...patch }] });
  it('does not let a repository address, a branch or a key path pose as a git option or break the ssh command', () => {
    assert.throws(bad({ repo: '--upload-pack=touch /tmp/x' }), /repo/u);
    assert.throws(bad({ repo: 'git@x:y/z.git\nrm' }), /repo/u);
    assert.throws(bad({ branch: '--output=/etc/passwd' }), /branch/u);
    assert.throws(bad({ branch: 'a b' }), /branch/u);
    assert.throws(bad({ sshKey: '/k"; touch /tmp/x; "' }), /sshKey/u);
    assert.doesNotThrow(bad({ branch: 'release/1.x', sshKey: '/home/d/.ssh/id_ed25519' }));
  });
  it('checks allowedHosts and cookieSecure', () => {
    assert.deepEqual(normalizeConfig({ ...base, allowedHosts: ['Example.COM'], projects: [project] }).allowedHosts, ['example.com']);
    assert.throws(() => normalizeConfig({ ...base, allowedHosts: 'example.com', projects: [project] }), /allowedHosts/u);
    assert.throws(() => normalizeConfig({ ...base, cookieSecure: 'yes', projects: [project] }), /cookieSecure/u);
    assert.equal(normalizeConfig({ ...base, projects: [project] }).cookieSecure, 'auto');
  });
  it('refuses dangerous systemd unit names and non-http ui.links', () => {
    assert.throws(() => normalizeConfig({ ...base, projects: [{ ...project, units: ['--root=/etc'] }] }), /unit name/u);
    assert.throws(() => normalizeConfig({ ...base, projects: [{ ...project, units: ['app; rm -rf /'] }] }), /unit name/u);
    assert.throws(() => normalizeConfig({ ...base, ui: { links: [{ label: 'xss', url: 'javascript:alert(1)' }] }, projects: [project] }), /ui\.links/u);
    assert.doesNotThrow(() => normalizeConfig({ ...base, ui: { links: [{ label: 'g', url: 'https://grafana.local' }, { label: 's', url: '/status' }] }, projects: [{ ...project, units: ['app@1.service'] }] }));
  });
});

describe('the shipped examples', () => {
  for (const name of ['custom-script', 'node-app', 'python-systemd']) {
    it(`${name}.json is valid once the password hash is pasted in`, () => {
      const raw = JSON.parse(readFileSync(new URL(`../examples/${name}.json`, import.meta.url), 'utf8'));
      assert.throws(() => normalizeConfig(raw), /passwordHash/u, 'the placeholder is refused, so nobody runs with it');
      raw.auth.passwordHash = PASSWORD_HASH;
      assert.ok(normalizeConfig(raw).projects.length >= 1);
    });
  }
  for (const name of ['monorepo-app', 'docker-compose']) {
    it(`${name}.json is valid out of the box (auth: false)`, () => {
      const raw = JSON.parse(readFileSync(new URL(`../examples/${name}.json`, import.meta.url), 'utf8'));
      assert.ok(normalizeConfig(raw).projects.length >= 1);
    });
  }
});

describe('the environment of the steps', () => {
  const base = { env: { NODE_ENV: 'production' }, envFile: undefined, id: 'a', branch: 'main' };
  it('carries the deploy key, so a step that runs git itself can read the private repository', async () => {
    const { env } = await buildEnv({ ...base, sshKey: '/home/d/.ssh/key' });
    assert.match(env.GIT_SSH_COMMAND, /ssh -i "\/home\/d\/\.ssh\/key" -o IdentitiesOnly=yes/u);
    assert.equal(env.DEPLOY_PROJECT, 'a');
    assert.equal(env.NODE_ENV, 'production');
  });
  it('leaves the ssh command alone when there is no key', async () => {
    const saved = process.env.GIT_SSH_COMMAND;
    delete process.env.GIT_SSH_COMMAND;
    try {
      assert.equal((await buildEnv(base)).env.GIT_SSH_COMMAND, undefined);
    } finally {
      if (saved !== undefined) process.env.GIT_SSH_COMMAND = saved;
    }
  });
  it('never hands the daemon’s own settings to the steps', async () => {
    process.env.DEPLOYED_PASSWORD_HASH = 'scrypt$secret';
    try {
      assert.equal((await buildEnv(base)).env.DEPLOYED_PASSWORD_HASH, undefined);
    } finally {
      delete process.env.DEPLOYED_PASSWORD_HASH;
    }
  });
  it('does not leak daemon NODE_ENV into steps unless configured on the project', async () => {
    const saved = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const { env } = await buildEnv({ ...base, env: {} });
      assert.equal(env.NODE_ENV, undefined);
    } finally {
      if (saved === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = saved;
    }
  });
});

describe('the plan of a run', () => {
  const cfg = normalizeConfig({ ...base, projects: [{ ...project, release: { dir: '/srv/a', restart: 'x', health: { url: 'http://h' } } }] }).projects[0];
  it('a release deploy shows the whole road before it starts', () => {
    assert.deepEqual(planSteps(cfg, 'deploy').map((s) => s.key ?? s.name), ['fetch', 'checkout', 'true', 'switch', 'restart', 'health']);
  });
  it('a rollback is only switch, restart and health', () => {
    assert.deepEqual(planSteps(cfg, 'rollback').map((s) => s.key), ['switch', 'restart', 'health']);
  });
});

describe('logs', () => {
  it('hides secret values and passwords in URLs, but not ordinary values', () => {
    const secrets = secretValues({ JWT_SECRET: 'abcdef123456', NODE_ENV: 'production', PORT: '3001', TOKEN: 'abc' });
    assert.deepEqual(secrets, ['abcdef123456']);
    const redact = makeRedactor(secrets);
    assert.equal(redact('jwt abcdef123456 in production'), 'jwt *** in production');
    assert.equal(redact('clone https://user:p4ss@host/repo.git'), 'clone https://***@host/repo.git');
  });
  it('hides a token that stands alone in a web address, as a GitHub token is used', () => {
    const redact = makeRedactor([]);
    assert.equal(redact('fatal: unable to access https://ghp_abc123def456@github.com/o/r.git/'), 'fatal: unable to access https://***@github.com/o/r.git/');
    assert.equal(redact('git@github.com:o/r.git'), 'git@github.com:o/r.git', 'an ssh address has nothing secret in it');
  });
  it('removes colours and keeps the last state of a progress line', () => {
    assert.equal(cleanLine('\u001b[32mok\u001b[0m'), 'ok');
    assert.equal(cleanLine('10%\r50%\r100%'), '100%');
  });
  it('drops control characters a terminal would act on, but keeps tabs', () => {
    assert.equal(cleanLine('a\u001b]0;pwned\u0007b\u0000c\u0008d\te'), 'abcd\te');
  });
  it('cleans and hides secrets in the note of a finished run too', async () => {
    const saved = [];
    const run = new Run({
      store: { logPath: () => join(tmpdir(), `deployed-note-${process.pid}.log`), saveRun: async (data) => saved.push(data) },
      project: { id: 'x' },
      redact: makeRedactor(['supersecretvalue123']),
      bus: new EventEmitter(),
      data: { id: '20260101-000000000-abcd', steps: [] },
    });
    await run.finish('failed', 'git failed: https://ghp_abc123def456@github.com/o/r.git supersecretvalue123\u001b[31m');
    assert.equal(run.data.note, 'git failed: https://***@github.com/o/r.git ***');
    assert.equal(saved.at(-1).note, run.data.note);
  });
  it('joins lines split across chunks', () => {
    const lines = [];
    const s = new LineSplitter((l) => lines.push(l));
    s.push('one\ntw');
    s.push('o\r\nthree');
    s.end();
    assert.deepEqual(lines, ['one', 'two', 'three']);
  });
});

describe('releases', () => {
  it('keeps the newest ones and never removes a protected one', () => {
    const names = ['20260101-000000-aaaaaaa', '20260102-000000-bbbbbbb', '20260103-000000-ccccccc', '20260104-000000-ddddddd', 'junk'];
    assert.deepEqual(releasesToRemove(names, 2, ['20260101-000000-aaaaaaa']), ['20260102-000000-bbbbbbb']);
    assert.deepEqual(releasesToRemove(names, 9), []);
  });
  it('names a release by time then commit', () => {
    assert.equal(releaseId('abcdef0123', new Date('2026-11-09T10:11:12.345Z')), '20261109-101112-abcdef0');
  });
  it('run ids sort by time and are safe to put in a path', () => {
    const a = newRunId(new Date('2026-11-09T10:11:12.345Z'));
    const b = newRunId(new Date('2026-11-09T10:11:12.346Z'));
    assert.match(a, RUN_ID);
    assert.ok(a.slice(0, 18) < b.slice(0, 18));
    assert.ok(!RUN_ID.test('../../etc/passwd'));
  });
  it('links the commit page of the common hosts', () => {
    assert.equal(commitUrl('git@github.com:o/r.git', 'abc'), 'https://github.com/o/r/commit/abc');
    assert.equal(commitUrl('https://tok:x@github.com/o/r.git', 'abc'), 'https://github.com/o/r/commit/abc');
    assert.equal(commitUrl('https://git.example.com/o/r.git', 'abc'), null);
  });
});

describe('health', () => {
  const spec = { url: 'http://x', status: 200, contains: '"up"', timeoutSec: 1, intervalSec: 0.01 };
  it('checks status and body', async () => {
    assert.equal(await probe(spec, async () => new Response('{"db":"up"}', { status: 200 })), null);
    assert.match(await probe(spec, async () => new Response('x', { status: 503 })), /503/u);
    assert.match(await probe(spec, async () => new Response('{}', { status: 200 })), /does not contain/u);
    assert.match(await probe(spec, async () => { throw new TypeError('fetch failed'); }), /no answer/u);
  });
  it('waits for a slow start, and logs a reason only when it changes', async () => {
    const answers = ['no', 'no', 'no', null];
    const logged = [];
    const outcome = await waitHealthy(spec, { log: (l) => logged.push(l), probeFn: async () => answers.shift() });
    assert.equal(outcome.ok, true);
    assert.equal(logged.length, 2);
    assert.equal(logged[0], 'waiting: no');
    assert.match(logged[1], /^healthy: HTTP 200 \(4 attempt\(s\), /u);
  });
  it('falls back between 127.0.0.1 and [::1] on ECONNREFUSED', async () => {
    const seen = [];
    const res = await probe(
      { url: 'http://127.0.0.1:8888/status', status: 200 },
      async (url) => {
        seen.push(url);
        if (url.includes('127.0.0.1')) {
          throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
        }
        return new Response('ok', { status: 200 });
      },
    );
    assert.equal(res, null);
    assert.deepEqual(seen, ['http://127.0.0.1:8888/status', 'http://[::1]:8888/status']);
  });
  it('gives up after the time and says why', async () => {
    const outcome = await waitHealthy({ ...spec, timeoutSec: 0.05 }, { log: () => {}, probeFn: async () => 'down' });
    assert.equal(outcome.ok, false);
    assert.match(outcome.reason, /not healthy after/u);
  });
});

describe('passwords and sessions', () => {
  it('verifies a password and refuses another', async () => {
    const hash = await hashPassword('correct horse battery');
    assert.ok(hash.startsWith('scrypt$15$'));
    assert.equal(await verifyPassword('correct horse battery', hash), true);
    assert.equal(await verifyPassword('wrong', hash), false);
    assert.equal(await verifyPassword('x', 'not-a-hash'), false);
  });
  it('sessions expire and can be ended', () => {
    let now = 1000;
    const s = new Sessions({ ttlMs: 100, now: () => now });
    const token = s.create();
    assert.equal(s.valid(token), true);
    now += 90;
    assert.equal(s.valid(token), true, 'use extends the session');
    now += 150;
    assert.equal(s.valid(token), false);
    const t2 = s.create();
    s.destroy(t2);
    assert.equal(s.valid(t2), false);
    assert.equal(s.valid('made-up'), false);
  });
  it('ends a session after its maximum age however busy it is', () => {
    let now = 0;
    const s = new Sessions({ ttlMs: 100, maxAgeMs: 250, now: () => now });
    const token = s.create();
    for (now = 50; now <= 200; now += 50) assert.equal(s.valid(token), true);
    now = 260;
    assert.equal(s.valid(token), false, 'in constant use, but too old');
  });
  it('does not grow without bound under a flood of addresses', () => {
    const l = new FailureLimiter({ max: 5, windowMs: 60_000 });
    for (let i = 0; i < 12_000; i++) l.fail(`ip-${i}`);
    assert.ok(l.size() <= 10_000, `kept ${l.size()}`);
  });
  it('blocks an address after five wrong passwords until the window is over', () => {
    let now = 0;
    const l = new FailureLimiter({ max: 5, windowMs: 1000, now: () => now });
    for (let i = 0; i < 4; i++) l.fail('ip');
    assert.equal(l.blocked('ip'), false);
    l.fail('ip');
    assert.equal(l.blocked('ip'), true);
    assert.equal(l.blocked('other'), false);
    now = 2000;
    assert.equal(l.blocked('ip'), false);
  });
  it('reads cookies', () => {
    assert.deepEqual(parseCookies('a=1; deployed_session=x%20y'), { a: '1', deployed_session: 'x y' });
  });
});

describe('http monitor insecure and hostHeader', () => {
  it('preserves insecure, hostHeader, and sni in normalizeConfig and sends Host header in probeHttp', async () => {
    const cfg = normalizeConfig({
      auth: false,
      projects: [
        {
          id: 'a',
          repo: 'https://example.org/a.git',
          steps: [{ run: 'true' }],
          release: { dir: '/srv/a' },
          monitor: {
            chain: [
              { id: 'proxy', type: 'http', url: 'https://192.168.20.105:10500/api/status', insecure: true, hostHeader: 'ischools.zarnitza.tech', sni: 'ischools.zarnitza.tech' },
            ],
          },
        },
      ],
    });
    const chk = cfg.projects[0].monitor.chain[0];
    assert.equal(chk.insecure, true);
    assert.equal(chk.hostHeader, 'ischools.zarnitza.tech');
    assert.equal(chk.sni, 'ischools.zarnitza.tech');
    assert.equal(cfg.projects[0].monitor.tls.host, '192.168.20.105');
    assert.equal(cfg.projects[0].monitor.tls.port, 10500);
    assert.equal(cfg.projects[0].monitor.tls.sni, 'ischools.zarnitza.tech');

    const cfgExplicitTls = normalizeConfig({
      auth: false,
      projects: [
        {
          id: 'b',
          repo: 'https://example.org/b.git',
          steps: [{ run: 'true' }],
          release: { dir: '/srv/b' },
          monitor: { tls: { host: '192.168.20.105', port: 10500, sni: 'ischools.zarnitza.tech' } },
        },
      ],
    });
    assert.equal(cfgExplicitTls.projects[0].monitor.tls.sni, 'ischools.zarnitza.tech');

    let seenHost = '';
    const srv = createServer((req, res) => {
      seenHost = req.headers.host || '';
      res.writeHead(200);
      res.end('ok');
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const { port } = srv.address();
      const res = await probeHttp('proxy', 'app', 'proxy', `http://127.0.0.1:${port}/api/status`, {
        status: 200,
        hostHeader: 'ischools.zarnitza.tech',
      });
      assert.equal(res.ok, true);
      assert.equal(seenHost, 'ischools.zarnitza.tech');
    } finally {
      srv.close();
    }
  });
});
