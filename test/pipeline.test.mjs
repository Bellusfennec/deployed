import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { currentRelease } from '../src/release-fs.mjs';
import { makeWorld } from './helpers.mjs';

describe('a deploy from a real git repository', () => {
  let w;
  before(async () => {
    w = await makeWorld();
  });
  after(() => w.close());

  const current = async () => {
    const dir = await currentRelease(w.config.projects[0]);
    return dir && readFileSync(join(dir, 'built.txt'), 'utf8').trim();
  };

  it('the first sight of a project waits for a person: nothing is deployed on its own', async () => {
    await w.scheduler.poll('demo');
    const status = await w.idle();
    assert.equal(status.deployed, null);
    assert.equal(status.busy, 'idle');
  });

  it('"deploy now" builds, switches the link and records the commit', async () => {
    w.scheduler.deploy('demo');
    const status = await w.idle();
    const run = await w.lastRun();
    assert.equal(run.status, 'success', run.note);
    assert.equal(run.trigger, 'manual');
    assert.equal(await current(), 'v1');
    assert.equal(status.deployed.sha, run.sha);
    assert.deepEqual(
      run.steps.map((s) => [s.key ?? s.name, s.status]),
      [['fetch', 'success'], ['checkout', 'success'], ['Build', 'success'], ['switch', 'success'], ['health', 'success']],
    );
  });

  it('a new commit is found by the poll and deployed without a click', async () => {
    const sha = w.commit('second version', { 'app.txt': 'v2\n' });
    await w.scheduler.poll('demo');
    const status = await w.idle();
    const run = await w.lastRun();
    assert.equal(run.trigger, 'poll');
    assert.equal(run.status, 'success', run.note);
    assert.equal(run.sha, sha);
    assert.equal(status.deployed.sha, sha);
    assert.equal(await current(), 'v2');
  });

  it('a build that fails leaves the running release alone and is not retried by itself', async () => {
    const sha = w.commit('broken build', { FAIL_BUILD: '1\n' });
    await w.scheduler.poll('demo');
    const status = await w.idle();
    const run = await w.lastRun();
    assert.equal(run.status, 'failed');
    assert.match(run.note, /exited with code 1/u);
    assert.equal(run.steps.find((s) => s.name === 'Build').status, 'failed');
    assert.equal(run.steps.find((s) => s.key === 'switch').status, 'skipped');
    assert.equal(await current(), 'v2');
    assert.equal(status.holdSha, sha);
    const runsBefore = (await w.store.listRuns('demo')).length;
    await w.scheduler.poll('demo');
    await w.idle();
    assert.equal((await w.store.listRuns('demo')).length, runsBefore, 'the same commit is not built again');
  });

  it('a new commit after a failure is built again', async () => {
    w.commit('fixed build', { 'app.txt': 'v3\n' }, ['FAIL_BUILD']);
    await w.scheduler.poll('demo');
    await w.idle();
    const run = await w.lastRun();
    assert.equal(run.status, 'success', run.note);
    assert.equal(await current(), 'v3');
  });

  it('never prints a secret, and strips colours', async () => {
    const run = await w.lastRun();
    const log = w.store.readLog('demo', run.id).text;
    assert.ok(log.includes('token=*** env=production'), log);
    assert.ok(!log.includes('supersecretvalue123'));
    assert.match(log, /##deployed step 3: Build/u);
  });

  it('a commit message cannot send escape sequences into the log or the record', async () => {
    w.commit('evil \u001b]0;pwned\u0007\u001b[31m subject', { 'app.txt': 'v3b\n' });
    await w.scheduler.poll('demo');
    await w.idle();
    const run = await w.lastRun();
    assert.equal(run.status, 'success', run.note);
    assert.ok(!run.subject.includes('\u001b') && !run.subject.includes('\u0007'), JSON.stringify(run.subject));
    assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(w.store.readLog('demo', run.id).text));
  });

  it('an unhealthy release is rolled back to the one before it', async () => {
    const before = await current();
    w.commit('bad release', { 'app.txt': 'v4\n' });
    w.health.status = 500;
    await w.scheduler.poll('demo');
    await w.idle();
    w.health.status = 200;
    const run = await w.lastRun();
    assert.equal(run.status, 'failed');
    assert.match(run.note, /not healthy/u);
    assert.match(run.note, /Went back to/u);
    assert.equal(await current(), before, 'the link points at the previous release again');
    assert.equal(run.steps.at(-1).key, 'rollback');
  });

  it('a manual rollback goes to an older release and holds the commit that was running', async () => {
    const releases = await w.scheduler.releases('demo');
    const older = releases.find((r) => !r.current);
    assert.ok(older, 'there is an older release to go back to');
    const newest = (await w.scheduler.status('demo')).remote;
    await w.scheduler.rollback('demo', older.releaseId);
    const status = await w.idle();
    const run = await w.lastRun();
    assert.equal(run.kind, 'rollback');
    assert.equal(run.status, 'success', run.note);
    assert.equal(status.deployed.sha, older.sha);
    assert.equal(status.holdSha, newest);
    await w.scheduler.poll('demo');
    await w.idle();
    assert.equal((await w.lastRun()).kind, 'rollback', 'the rolled-back commit is not deployed again');
  });

  it('keeps its records and logs private to the service user', { skip: process.platform === 'win32' }, async () => {
    const { statSync, readdirSync } = await import('node:fs');
    assert.equal(statSync(w.config.dataDir).mode & 0o777, 0o700);
    const runs = join(w.store.projectDir('demo'), 'runs');
    for (const name of readdirSync(runs)) assert.equal(statSync(join(runs, name)).mode & 0o777, 0o600, name);
  });

  it('shows a repository address without the token in it', async () => {
    const other = await makeWorld({ repo: 'https://ghp_abc123def456@github.com/o/r.git' });
    try {
      assert.equal((await other.scheduler.status('demo')).repo, 'https://***@github.com/o/r.git');
    } finally {
      await other.close();
    }
  });

  it('only the newest releases are kept on disk', async () => {
    const { readdirSync } = await import('node:fs');
    assert.ok(readdirSync(join(w.config.projects[0].release.dir, 'releases')).length <= 3);
  });
});

describe('the command strategy (a project with its own deploy script)', () => {
  let w;
  before(async () => {
    w = await makeWorld({
      strategy: 'command',
      workdir: join(tmpdir(), `deployed-workdir-${process.pid}`),
      steps: [{ name: 'Deploy', run: 'node build.mjs' }],
      rollbackSteps: [{ name: 'Roll back', run: 'node -e "console.log(\'rolled back by the script\')"' }],
    });
  });
  after(async () => {
    rmSync(w.config.projects[0].workdir, { recursive: true, force: true, maxRetries: 5 });
    await w.close();
  });

  it('runs the steps in a clone moved to the new commit, with the commit in the environment', async () => {
    w.scheduler.deploy('demo');
    const status = await w.idle();
    const run = await w.lastRun();
    assert.equal(run.status, 'success', run.note);
    assert.deepEqual(run.steps.map((s) => s.key ?? s.name), ['update', 'Deploy', 'health']);
    assert.equal(readFileSync(join(w.config.projects[0].workdir, 'built.txt'), 'utf8').trim(), 'v1');
    assert.equal(status.deployed.sha, run.sha);
    assert.ok(w.store.readLog('demo', run.id).text.includes(`building ${run.sha.slice(0, 7)}`));
  });

  it('a rollback by the project\'s own command does not pretend to know which commit runs', async () => {
    const newest = w.commit('second', { 'app.txt': 'v2\n' });
    await w.scheduler.poll('demo');
    await w.idle();
    await w.scheduler.rollback('demo');
    const status = await w.idle();
    const run = await w.lastRun();
    assert.equal(run.kind, 'rollback');
    assert.equal(run.status, 'success', run.note);
    assert.ok(w.store.readLog('demo', run.id).text.includes('rolled back by the script'));
    assert.equal(status.deployed.sha, null);
    assert.equal(status.holdSha, newest, 'the commit that was running is not deployed again by itself');
  });

  it('refuses to roll back when the project has no rollback steps', async () => {
    const bare = await makeWorld({ strategy: 'command', workdir: join(tmpdir(), `deployed-bare-${process.pid}`) });
    await assert.rejects(() => bare.scheduler.rollback('demo'), /no rollbackSteps/u);
    await bare.close();
  });
});

describe('cancelling and interruptions', () => {
  let w;
  before(async () => {
    w = await makeWorld();
  });
  after(() => w.close());

  it('a running build can be cancelled and nothing is switched', async () => {
    w.commit('slow build', { SLOW: '1\n' });
    w.scheduler.deploy('demo');
    const end = Date.now() + 20_000;
    let active;
    while (!active && Date.now() < end) {
      active = (await w.scheduler.status('demo')).activeRun;
      await new Promise((r) => setTimeout(r, 100));
    }
    // wait until the build step has started so the cancel hits the process
    for (let i = 0; i < 100; i++) {
      const run = await w.store.loadRun('demo', active);
      if (run?.steps.find((s) => s.name === 'Build')?.status === 'running') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    w.scheduler.cancel('demo');
    await w.idle();
    const run = await w.lastRun();
    assert.equal(run.status, 'cancelled');
    assert.equal(await currentRelease(w.config.projects[0]), null);
  });

  it('a run left "running" by a dead process is reported as interrupted at the next start', async () => {
    const stale = { id: '20250101-000000000-abcd', project: 'demo', status: 'running', steps: [{ name: 'x', status: 'running' }] };
    await w.store.saveRun(stale);
    await w.scheduler.start();
    await w.scheduler.stop();
    const run = await w.store.loadRun('demo', stale.id);
    assert.equal(run.status, 'failed');
    assert.match(run.note, /Interrupted/u);
  });
});

describe('command strategy autoRollback, hooks, and diff stats', () => {
  it('runs preDeploy/postDeploy, records commitRangeStats, and auto-rolls back on step failure', async (t) => {
    const workdir = join(tmpdir(), `deployed-rb-${process.pid}`);
    t.after(() => rmSync(workdir, { recursive: true, force: true }));
    const w = await makeWorld({
      strategy: 'command',
      workdir,
      autoRollback: 'onStepFail',
      preDeploy: [{ name: 'pre', run: 'node -e "require(\'fs\').writeFileSync(\'pre.txt\', \'1\')"' }],
      steps: [{ name: 'build', run: 'node -e "if (require(\'fs\').existsSync(\'FAIL_BUILD\')) process.exit(1)"' }],
      postDeploy: [{ name: 'post', run: 'node -e "require(\'fs\').writeFileSync(\'post.txt\', \'1\')"' }],
    });
    t.after(() => w.close());

    w.scheduler.deploy('demo');
    await w.idle();
    const r1 = await w.lastRun();
    assert.equal(r1.status, 'success', r1.note);
    assert.ok(r1.steps.some((s) => s.name === 'pre' && s.status === 'success'));
    assert.ok(r1.steps.some((s) => s.name === 'post' && s.status === 'success'));

    // Commit a failing change
    w.commit('break build', { FAIL_BUILD: 'yes' });
    await w.scheduler.poll('demo');
    await w.idle();
    const r2 = await w.lastRun();
    assert.equal(r2.status, 'failed');
    assert.ok(r2.diff);
    assert.equal(r2.diff.count, 1);
    assert.ok(r2.steps.some((s) => s.key === 'rollback' && s.status === 'success'));
    assert.match(r2.note, /Went back to/u);
  });

  it('continues past continueOnError step failure and marks run failed with step names', async (t) => {
    const workdir = join(tmpdir(), `deployed-coe-${process.pid}`);
    t.after(() => rmSync(workdir, { recursive: true, force: true }));
    const w = await makeWorld({
      strategy: 'command',
      workdir,
      steps: [
        { name: 'front', run: 'node -e "process.exit(2)"', continueOnError: true },
        { name: 'back', run: 'node -e "require(\'fs\').writeFileSync(\'back.txt\', \'ok\')"' },
      ],
    });
    t.after(() => w.close());

    w.scheduler.deploy('demo');
    await w.idle();
    const r = await w.lastRun();
    assert.equal(r.status, 'failed');
    assert.match(r.note, /failed steps: front/u);
    assert.ok(r.steps.some((s) => s.name === 'front' && s.status === 'failed'));
    assert.ok(r.steps.some((s) => s.name === 'back' && s.status === 'success'));
  });
});
