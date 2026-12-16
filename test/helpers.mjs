import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeConfig } from '../src/config.mjs';
import { Scheduler } from '../src/scheduler.mjs';
import { Store } from '../src/store.mjs';

export const PASSWORD_HASH = 'scrypt$15$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

const GIT = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false'];
export const git = (cwd, ...args) => execFileSync('git', [...GIT, ...args], { cwd, encoding: 'utf8' }).trim();

const BUILD = `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
console.log('building ' + process.env.DEPLOY_SHA.slice(0, 7));
console.log('token=' + process.env.MY_TOKEN + ' env=' + process.env.NODE_ENV);
if (existsSync('FAIL_BUILD')) { console.error('compile error'); process.exit(1); }
if (existsSync('SLOW')) { await new Promise((r) => setTimeout(r, 60000)); }
writeFileSync('built.txt', readFileSync('app.txt', 'utf8'));
`;

/** A throw-away world: a "remote" repository, a data folder, a release folder and a health endpoint. */
export async function makeWorld(overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'deployed-test-'));
  const remote = join(root, 'remote');
  git(root, 'init', '-q', '-b', 'main', remote);
  writeFileSync(join(remote, 'build.mjs'), BUILD);
  writeFileSync(join(remote, 'app.txt'), 'v1\n');
  git(remote, 'add', '.');
  git(remote, 'commit', '-q', '-m', 'first version');

  const health = { status: 200 };
  const server = createServer((req, res) => {
    res.writeHead(health.status);
    res.end(health.status === 200 ? '{"ok":true}' : 'broken');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  writeFileSync(join(root, 'secrets.env'), 'MY_TOKEN=supersecretvalue123\n');

  const config = normalizeConfig(
    {
      auth: { passwordHash: PASSWORD_HASH },
      dataDir: join(root, 'data'),
      projects: [
        {
          id: 'demo',
          name: 'Demo',
          repo: remote,
          branch: 'main',
          pollSeconds: 3600,
          env: { NODE_ENV: 'production' },
          envFile: join(root, 'secrets.env'),
          steps: [{ name: 'Build', run: 'node build.mjs' }],
          release: {
            dir: join(root, 'site'),
            keep: 3,
            health: { url: `http://127.0.0.1:${server.address().port}/`, timeoutSec: 2, intervalSec: 1 },
          },
          ...overrides,
        },
      ],
    },
    root,
  );
  const store = new Store(config.dataDir);
  const bus = new EventEmitter();
  const scheduler = new Scheduler({ config, store, bus });
  await store.init(config.projects);

  const commit = (message, files = {}, remove = []) => {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(remote, name), content);
    for (const name of remove) rmSync(join(remote, name), { force: true });
    git(remote, 'add', '-A');
    git(remote, 'commit', '-q', '-m', message);
    return git(remote, 'rev-parse', 'HEAD');
  };
  const idle = async (id = 'demo', timeoutMs = 60_000) => {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const status = await scheduler.status(id);
      if (status.busy === 'idle') return status;
      if (Date.now() > end) throw new Error('timed out waiting for the project to become idle');
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  return {
    root,
    remote,
    config,
    store,
    bus,
    scheduler,
    health,
    commit,
    idle,
    async lastRun() {
      return (await store.listRuns('demo', 1))[0];
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
