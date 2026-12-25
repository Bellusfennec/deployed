import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CodeWatcher, computeCodeSha, getCodeVersion, syntaxCheckAll } from '../src/version.mjs';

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
