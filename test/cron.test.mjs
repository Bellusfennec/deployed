import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { JobScheduler, matchesCron, nextRun, parseCron, validateCron } from '../src/cron.mjs';

test('cron parsing and validation', () => {
  assert.equal(validateCron('*/15 * * * *'), null);
  assert.equal(validateCron('0 3 * * 1-5'), null);
  assert.equal(validateCron('@hourly'), null);
  assert.equal(validateCron('@daily'), null);
  assert.equal(validateCron('@every 5m'), null);
  assert.equal(validateCron('@every 2h'), null);
  assert.ok(validateCron('invalid'));
  assert.ok(validateCron('61 * * * *'));
  assert.ok(validateCron('0 25 * * *'));
  assert.ok(validateCron('@every 0m'));
});

test('cron matching and nextRun', () => {
  const parsed = parseCron('30 14 * * 1'); // Monday 14:30
  assert.equal(matchesCron(parsed, new Date(2026, 0, 5, 14, 30)), true); // 2026-01-05 is Monday
  assert.equal(matchesCron(parsed, new Date(2026, 0, 5, 14, 31)), false);
  const nxt = nextRun('0 * * * *', new Date(2026, 0, 5, 14, 15));
  assert.equal(nxt.getMinutes(), 0);
  assert.equal(nxt.getHours(), 15);
  const every = nextRun('@every 10m', new Date(2026, 0, 5, 14, 12));
  assert.ok(every instanceof Date);
  assert.equal(every.getMinutes() % 10, 0);
});

test('JobScheduler runs command, captures log, redacts secrets, and lists history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deployed-cron-'));
  const bus = new EventEmitter();
  const cfg = {
    projects: [],
    jobs: [
      {
        id: 'backup',
        name: 'DB Backup',
        schedule: '0 3 * * *',
        run: 'node -e "console.log(\'hello\', process.env.API_SECRET)"',
        timeoutSec: 30,
        enabled: true,
        env: { API_SECRET: 'super-secret-value-123' },
        keepRuns: 5,
      },
    ],
  };
  const js = new JobScheduler({ config: cfg, dataDir: dir, bus });
  await js.start();
  try {
    const { runId } = await js.runNow('backup');
    assert.ok(runId);
    // wait for completion
    let run = null;
    for (let i = 0; i < 40; i += 1) {
      run = await js.loadRun('backup', runId);
      if (run && run.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(run?.status, 'success');
    const log = await js.readLog('backup', runId, 0);
    assert.ok(log.text.includes('hello'));
    assert.ok(!log.text.includes('super-secret-value-123'));
    assert.ok(log.text.includes('***'));

    const list = await js.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].lastRun?.id, runId);
    assert.ok(list[0].nextRunAt);
  } finally {
    await js.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
