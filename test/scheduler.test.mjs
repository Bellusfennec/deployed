import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { normalizeConfig } from '../src/config.mjs';
import { Scheduler } from '../src/scheduler.mjs';
import { Store } from '../src/store.mjs';

const execFileAsync = promisify(execFile);

async function makeRepo(dir, name) {
  const repo = join(dir, name);
  await mkdir(repo, { recursive: true });
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  await writeFile(join(repo, 'index.txt'), `${name}\n`, 'utf8');
  await execFileAsync('git', ['add', '.'], { cwd: repo });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo });
  return repo;
}

test('Scheduler serializes deploys with concurrency 1, supports pause, and hot-reloads config', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deployed-sched-'));
  try {
    const repoA = await makeRepo(dir, 'repo-a');
    const repoB = await makeRepo(dir, 'repo-b');
    const repoC = await makeRepo(dir, 'repo-c');
    const dataDir = join(dir, 'data');

    const cfg = normalizeConfig({
      auth: false,
      concurrency: 1,
      dataDir,
      projects: [
        {
          id: 'proj-a',
          repo: repoA,
          strategy: 'command',
          workdir: join(dir, 'work-a'),
          pollSeconds: 3600,
          autoDeploy: false,
          steps: [{ name: 'ok', run: `${process.execPath} -e "setTimeout(() => {}, 120)"` }],
        },
        {
          id: 'proj-b',
          repo: repoB,
          strategy: 'command',
          workdir: join(dir, 'work-b'),
          pollSeconds: 3600,
          autoDeploy: false,
          steps: [{ name: 'ok', run: `${process.execPath} -e "setTimeout(() => {}, 60)"` }],
        },
      ],
    });

    const store = new Store(dataDir);
    await store.init(cfg.projects);
    const scheduler = new Scheduler({ config: cfg, store });

    scheduler.deploy('proj-a', { trigger: 'manual' });
    scheduler.deploy('proj-b', { trigger: 'manual' });
    assert.equal(scheduler.isBusy(), true);

    await scheduler.setPaused('proj-a', true);
    let list = await scheduler.list();
    assert.equal(list.find((p) => p.id === 'proj-a')?.autoDeployPaused, true);
    await scheduler.setPaused('proj-a', false);
    list = await scheduler.list();
    assert.equal(list.find((p) => p.id === 'proj-a')?.autoDeployPaused, false);

    // Wait for both serialized runs to finish cleanly
    const deadline = Date.now() + 15_000;
    while (scheduler.isBusy() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(scheduler.isBusy(), false);
    const runsA = await store.listRuns('proj-a', 5);
    const runsB = await store.listRuns('proj-b', 5);
    assert.equal(runsA[0]?.status, 'success');
    assert.equal(runsB[0]?.status, 'success');

    // Hot-reload: add proj-c and remove proj-b
    const nextCfg = normalizeConfig({
      auth: false,
      concurrency: 1,
      dataDir,
      projects: [
        {
          id: 'proj-a',
          repo: repoA,
          strategy: 'command',
          workdir: join(dir, 'work-a'),
          pollSeconds: 3600,
          autoDeploy: false,
          steps: [{ name: 'ok', run: 'echo ok' }],
        },
        {
          id: 'proj-c',
          repo: repoC,
          strategy: 'command',
          workdir: join(dir, 'work-c'),
          pollSeconds: 3600,
          autoDeploy: false,
          steps: [{ name: 'ok', run: 'echo ok' }],
        },
      ],
    });
    await scheduler.reloadConfig(nextCfg);
    assert.deepEqual((await scheduler.list()).map((p) => p.id), ['proj-a', 'proj-c']);
    await scheduler.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
