import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execute } from '../src/pipeline.mjs';
import { makeRedactor } from '../src/redact.mjs';
import { Store } from '../src/store.mjs';
import { Run } from '../src/run.mjs';

describe('selective steps and retry from step', () => {
  it('Run.stepSkipped marks step skipped and logs banner + reason', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deployed-skip-'));
    try {
      const store = new Store(dir);
      const project = {
        id: 'app',
        name: 'app',
        strategy: 'command',
        workdir: dir,
        preDeploy: [],
        steps: [{ name: 'install', run: 'node -e "process.exit(0)"', timeoutSec: 10 }],
        postDeploy: [],
        release: {},
        rollbackSteps: [],
      };
      await store.init([project]);
      const run = Run.create({ store, project, redact: makeRedactor([]), bus: new EventEmitter(), kind: 'deploy', trigger: 'manual' });
      const idx = run.addStep('install', null);
      await run.begin();
      await run.stepSkipped(idx, 'skipped by user');
      await run.finish('success');

      assert.equal(run.data.steps[0].status, 'skipped');
      const { text } = store.readStepLog('app', run.id, run.data.steps[0]);
      assert.match(text, /##deployed step 1: install/);
      assert.match(text, /skipped: skipped by user/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('execute skips steps in skipSteps and steps before fromStep', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deployed-exec-skip-'));
    try {
      const store = new Store(dir);
      const project = {
        id: 'app',
        name: 'app',
        branch: 'main',
        repo: 'https://example.com/repo.git',
        strategy: 'command',
        workdir: dir,
        preDeploy: [],
        steps: [
          { name: 'stepA', run: 'node -e "process.exit(1)"', timeoutSec: 10 },
          { name: 'stepB', run: 'node -e "console.log(\'ranB\')"', timeoutSec: 10 },
          { name: 'stepC', run: 'node -e "process.exit(1)"', timeoutSec: 10 },
        ],
        postDeploy: [],
        release: {},
        rollbackSteps: [],
      };
      await store.init([project]);
      // Create dummy .git so deployCommand knows it can skip Update when fromStep > 0
      const { mkdirSync } = await import('node:fs');
      mkdirSync(join(dir, '.git'));

      const run = Run.create({ store, project, redact: makeRedactor([]), bus: new EventEmitter(), kind: 'deploy', trigger: 'manual' });
      const data = await execute({
        run,
        project,
        store,
        signal: new AbortController().signal,
        env: { ...process.env },
        previousSha: '0123456789abcdef0123456789abcdef01234567',
        fromStep: 2, // skips Update (0) and stepA (1)
        skipSteps: ['stepC'],
      });

      assert.equal(data.status, 'success');
      assert.equal(data.steps[0].status, 'skipped');
      assert.equal(data.steps[1].status, 'skipped');
      assert.equal(data.steps[2].status, 'success');
      assert.equal(data.steps[3].status, 'skipped');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
