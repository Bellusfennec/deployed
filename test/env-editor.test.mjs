import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseEnvDocument, readEnvDocument, saveEnvFile, serializeEnvEntries } from '../src/env-editor.mjs';

test('parseEnvDocument identifies sensitive keys and strips quotes', () => {
  const { entries } = parseEnvDocument('# comment\nPORT=3000\nAPI_TOKEN="abc 123"\nEMPTY=\nDB_PASSWORD=\'hunter2\'\n');
  assert.deepEqual(entries, [
    { key: 'PORT', value: '3000', sensitive: false },
    { key: 'API_TOKEN', value: 'abc 123', sensitive: true },
    { key: 'EMPTY', value: '', sensitive: false },
    { key: 'DB_PASSWORD', value: 'hunter2', sensitive: true },
  ]);
});

test('serializeEnvEntries quotes special chars and rejects duplicates or bad keys', () => {
  const out = serializeEnvEntries([
    { key: 'NODE_ENV', value: 'production' },
    { key: 'GREETING', value: 'hello world #1' },
  ]);
  assert.equal(out, 'NODE_ENV=production\nGREETING="hello world #1"\n');
  assert.throws(() => serializeEnvEntries([{ key: '1BAD', value: 'x' }]), /Invalid env key/u);
  assert.throws(() => serializeEnvEntries([{ key: 'DUP', value: 'a' }, { key: 'DUP', value: 'b' }]), /Duplicate env key/u);
});

test('saveEnvFile creates .bak backup and preserves content', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deployed-env-'));
  const file = join(dir, '.env');
  try {
    const missing = await readEnvDocument(file);
    assert.equal(missing.exists, false);

    await writeFile(file, 'FOO=old\n', 'utf8');
    const saved = await saveEnvFile(file, 'FOO=new\nBAR=baz');
    assert.equal(saved.ok, true);
    assert.equal(saved.backedUp, true);
    assert.equal(await readFile(file, 'utf8'), 'FOO=new\nBAR=baz\n');
    assert.equal(await readFile(`${file}.bak`, 'utf8'), 'FOO=old\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
