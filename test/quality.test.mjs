import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const root = process.cwd();
const webDir = join(root, 'web');

function listWebJs() {
  return readdirSync(webDir)
    .filter((f) => f.endsWith('.js'))
    .sort();
}

function extractTopLevelKeys(block) {
  const keys = new Set();
  for (const m of block.matchAll(/^    ([a-zA-Z0-9_]+):/gmu)) {
    keys.add(m[1]);
  }
  return keys;
}

function extractNestedKeys(block, sectionName) {
  const re = new RegExp(`^    ${sectionName}:\\s*\\{([\\s\\S]*?)^    \\}`, 'mu');
  const m = re.exec(block);
  if (!m) return new Set();
  const keys = new Set();
  for (const km of m[1].matchAll(/^      ([a-zA-Z0-9_]+):/gmu)) {
    keys.add(km[1]);
  }
  return keys;
}

describe('codebase quality gates', () => {
  it('en and ru dictionaries in web/i18n.js have complete key parity', () => {
    const src = readFileSync(join(webDir, 'i18n.js'), 'utf8');
    const enStart = src.indexOf('  en: {');
    const ruStart = src.indexOf('  ru: {');
    const end = src.indexOf('\n};', ruStart);
    assert.ok(enStart !== -1 && ruStart !== -1 && end !== -1, 'Could not locate en/ru blocks in web/i18n.js');

    const enBlock = src.slice(enStart, ruStart);
    const ruBlock = src.slice(ruStart, end);

    const enKeys = extractTopLevelKeys(enBlock);
    const ruKeys = extractTopLevelKeys(ruBlock);
    assert.deepEqual([...enKeys].filter((k) => !ruKeys.has(k)), [], 'Keys missing in ru');
    assert.deepEqual([...ruKeys].filter((k) => !enKeys.has(k)), [], 'Keys missing in en');

    const enSteps = extractNestedKeys(enBlock, 'steps');
    const ruSteps = extractNestedKeys(ruBlock, 'steps');
    assert.deepEqual([...enSteps].filter((k) => !ruSteps.has(k)), [], 'steps keys missing in ru');
    assert.deepEqual([...ruSteps].filter((k) => !enSteps.has(k)), [], 'steps keys missing in en');
  });

  it('all literal icon() calls in web/*.js reference valid icons in web/icons.js', () => {
    const iconsSrc = readFileSync(join(webDir, 'icons.js'), 'utf8');
    const blockStart = iconsSrc.indexOf('const PATHS = {');
    const blockEnd = iconsSrc.indexOf('\n};', blockStart);
    assert.ok(blockStart !== -1 && blockEnd !== -1, 'Could not locate PATHS in web/icons.js');
    const iconNames = new Set(
      [...iconsSrc.slice(blockStart, blockEnd).matchAll(/^  ([a-zA-Z0-9_]+):/gmu)].map((m) => m[1]),
    );
    assert.ok(iconNames.size > 0, 'Expected icons in web/icons.js');

    const unknown = [];
    for (const file of listWebJs()) {
      const src = readFileSync(join(webDir, file), 'utf8');
      for (const m of src.matchAll(/\bicon\(\s*'([a-zA-Z0-9_]+)'/gu)) {
        if (!iconNames.has(m[1])) unknown.push(`${file}: icon('${m[1]}')`);
      }
    }
    assert.deepEqual(unknown, [], `Unknown icon references:\n${unknown.join('\n')}`);
  });

  it('all literal showToast() levels in web/*.js are valid', () => {
    const valid = new Set(['ok', 'info', 'warn', 'bad']);
    const invalid = [];
    for (const file of listWebJs()) {
      const src = readFileSync(join(webDir, file), 'utf8');
      for (const m of src.matchAll(/\bshowToast\([^;\n]*,\s*'([a-zA-Z0-9_-]+)'\s*\)/gu)) {
        if (!valid.has(m[1])) invalid.push(`${file}: showToast(..., '${m[1]}')`);
      }
    }
    assert.deepEqual(invalid, [], `Invalid showToast levels:\n${invalid.join('\n')}`);
  });

  it('all relative JS imports in web/*.js are registered in FILES in src/server.mjs', () => {
    const serverSrc = readFileSync(join(root, 'src', 'server.mjs'), 'utf8');
    const filesStart = serverSrc.indexOf('const FILES = {');
    const filesEnd = serverSrc.indexOf('\n};', filesStart);
    assert.ok(filesStart !== -1 && filesEnd !== -1, 'Could not locate FILES in src/server.mjs');
    const allowed = new Set(
      [...serverSrc.slice(filesStart, filesEnd).matchAll(/'\/([a-zA-Z0-9._-]+)'\s*:/gu)].map((m) => m[1]),
    );

    const missing = [];
    for (const file of listWebJs()) {
      const src = readFileSync(join(webDir, file), 'utf8');
      for (const m of src.matchAll(/from\s+'\.\/([a-zA-Z0-9._-]+\.js)'/gu)) {
        if (!allowed.has(m[1])) missing.push(`${file} imports ./${m[1]}`);
      }
    }
    assert.deepEqual(missing, [], `Unregistered web JS modules in src/server.mjs FILES:\n${missing.join('\n')}`);
  });
});
