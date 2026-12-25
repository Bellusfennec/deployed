import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { CodeWatcher, computeCodeSha, getCodeVersion, syntaxCheckAll } from '../src/version.mjs';

const execFileAsync = promisify(execFile);

test('version helpers compute SHA, version, syntaxCheckAll, and detect stale code changes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deployed-ver-'));
  try {
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(join(dir, 'package.json'), JSON.stringify({ version: '2.3.4' }), 'utf8');
    await writeFile(join(dir, 'src', 'app.mjs'), 'export const value = 1;\n', 'utf8');

    const sha1 = computeCodeSha(dir);
    assert.match(sha1, /^[0-9a-f]{12}$/u);

    const ver = await getCodeVersion(dir);
    assert.equal(typeof ver.version, 'string');
    assert.equal(ver.version, '2.3.4');

    await syntaxCheckAll(dir);

    const watcher = new CodeWatcher(dir);
    await watcher.init();
    const initial = await watcher.getStatus();
    assert.equal(initial.stale, false);
    assert.equal(initial.running.sha, sha1);

    await writeFile(join(dir, 'src', 'app.mjs'), 'export const value = 2;\n', 'utf8');
    const updated = await watcher.getStatus();
    assert.equal(updated.stale, true);
    assert.notEqual(updated.disk.sha, sha1);

    await writeFile(join(dir, 'src', 'bad.mjs'), 'export const = ;\n', 'utf8');
    await assert.rejects(() => syntaxCheckAll(dir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('CodeWatcher.checkRemoteUpdate detects commits ahead on origin', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deployed-ver-rem-'));
  try {
    const bare = join(dir, 'remote.git');
    const work = join(dir, 'work');
    const clone = join(dir, 'clone');
    await execFileAsync('git', ['init', '--bare', '-b', 'main', bare]);
    await execFileAsync('git', ['clone', bare, work]);
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: work });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: work });
    await mkdir(join(work, 'src'), { recursive: true });
    await writeFile(join(work, 'package.json'), JSON.stringify({ version: '1.2.0' }), 'utf8');
    await writeFile(join(work, 'src', 'index.mjs'), 'export const v = 1;\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: work });
    await execFileAsync('git', ['commit', '-m', 'feat: initial commit'], { cwd: work });
    await execFileAsync('git', ['push', '-u', 'origin', 'main'], { cwd: work });

    await execFileAsync('git', ['clone', bare, clone]);
    const watcher = new CodeWatcher(clone);
    await watcher.init();
    const same = await watcher.checkRemoteUpdate({ force: true });
    assert.equal(same.available, false);
    assert.equal(same.behind, 0);

    await writeFile(join(work, 'src', 'index.mjs'), 'export const v = 2;\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: work });
    await execFileAsync('git', ['commit', '-m', 'feat: second update'], { cwd: work });
    await execFileAsync('git', ['push'], { cwd: work });

    const ahead = await watcher.checkRemoteUpdate({ force: true });
    assert.equal(ahead.available, true);
    assert.equal(ahead.behind, 1);
    assert.equal(ahead.current.version, '1.2.1');
    assert.equal(ahead.latest.version, '1.2.2');
    assert.equal(ahead.commits[0]?.subject, 'feat: second update');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
