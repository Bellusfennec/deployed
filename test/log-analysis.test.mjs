import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeRunLog,
  classifyLogLine,
  computeDowntimeMs,
  computeRunProgress,
  parseLogSections,
  summarizeStep,
} from '../web/log-analysis.js';

describe('classifyLogLine', () => {
  it('never marks build asset filenames containing "error" as bad', () => {
    assert.equal(classifyLogLine('../../dist/intschools-web/assets/trash-error-CpPkLe5o.js                                 0.72 kB'), '');
    assert.equal(classifyLogLine('../../dist/intschools-web/assets/PageLoadError-DrHGs40w.js                               0.55 kB'), '');
  });

  it('treats normal health-check wait lines as dim, not bad', () => {
    assert.equal(classifyLogLine('waiting: no answer (ECONNREFUSED)'), 'dim');
  });

  it('classifies healthy, Vite, Prisma, and Yarn success lines as ok', () => {
    assert.equal(classifyLogLine('healthy: HTTP 200 (2 attempt(s), 8.1s)'), 'ok');
    assert.equal(classifyLogLine('✓ 7027 modules transformed.'), 'ok');
    assert.equal(classifyLogLine('✓ built in 13.25s'), 'ok');
    assert.equal(classifyLogLine('✔ Generated Prisma Client (v5.14.0) to ./../../node_modules/@prisma/client in 1.87s'), 'ok');
    assert.equal(classifyLogLine('All migrations have been successfully applied.'), 'ok');
    assert.equal(classifyLogLine('➤ YN0000: · Done with warnings in 28s 656ms'), 'ok');
  });

  it('classifies Yarn, systemd, Node deprecation, and Vite warnings as warn', () => {
    assert.equal(classifyLogLine('➤ YN0060: │ @nestjs/common is listed by your project with version 9.4.3'), 'warn');
    assert.equal(classifyLogLine("➤ YN0057: │ forsage-ecosystem: 'nohoist' is deprecated"), 'warn');
    assert.equal(classifyLogLine('Warning: The unit file, source configuration file or drop-ins of interactive-school.service changed on disk.'), 'warn');
    assert.equal(classifyLogLine('(node:416096) [DEP0040] DeprecationWarning: The `punycode` module is deprecated.'), 'warn');
    assert.equal(classifyLogLine('(!) Some chunks are larger than 500 kB after minification.'), 'warn');
    assert.equal(classifyLogLine('Browserslist: caniuse-lite is outdated. Please run:'), 'warn');
  });

  it('classifies real errors as bad', () => {
    assert.equal(classifyLogLine('FAILED: exited with code 1'), 'bad');
    assert.equal(classifyLogLine('error TS2304: Cannot find name "foo".'), 'bad');
    assert.equal(classifyLogLine('TypeError: Cannot read properties of undefined'), 'bad');
    assert.equal(classifyLogLine('fatal: repository not found'), 'bad');
    assert.equal(classifyLogLine('npm ERR! code ELIFECYCLE'), 'bad');
  });
});

describe('parseLogSections & summarizeStep & analyzeRunLog', () => {
  const sampleLog = [
    '##deployed step 1: Update',
    'e20364e fix(chat): preserve original author when forwarding forwarded messages (Niyaz)',
    '##deployed step 2: stop back',
    'Warning: The unit file changed on disk.',
    '##deployed step 3: install',
    '➤ YN0060: │ @nestjs/common mismatch',
    '➤ YN0000: · Done with warnings in 28s 656ms',
    '##deployed step 4: migrate',
    'Applying migration `20261217183000_flatten_chat_forward_chains`',
    'All migrations have been successfully applied.',
    '##deployed step 7: front build',
    '✓ 7027 modules transformed.',
    '../../dist/intschools-web/assets/PageLoadError-DrHGs40w.js  0.55 kB',
    '✓ built in 13.25s',
    '##deployed step 10: Health check',
    'waiting: no answer (ECONNREFUSED)',
    'healthy: HTTP 200 (2 attempt(s), 8.1s)',
  ].join('\n');

  const steps = [
    { name: 'Update', key: 'update', status: 'success' },
    { name: 'stop back', key: null, status: 'success' },
    { name: 'install', key: null, status: 'success' },
    { name: 'migrate', key: null, status: 'success' },
    { name: 'front build', key: null, status: 'success' },
    { name: 'Health check', key: 'health', status: 'success' },
  ];

  it('parses sections and computes accurate digests, warnings, and migrations', () => {
    const parsed = parseLogSections(sampleLog, steps);
    assert.equal(parsed.sections.length, 6);

    const analysis = analyzeRunLog(sampleLog, steps);
    assert.equal(analysis.totalErrors, 0);
    assert.equal(analysis.totalWarnings, 2);
    assert.deepEqual(analysis.migrations, ['20261217183000_flatten_chat_forward_chains']);

    assert.match(analysis.sections[0].digest, /^e20364e/);
    assert.equal(analysis.sections[2].digest, 'Yarn · Done in 28s 656ms');
    assert.equal(analysis.sections[3].digest, '1 migration: 20261217183000_flatten_chat_forward_chains');
    assert.equal(analysis.sections[4].digest, '7027 modules transformed · built in 13.25s');
    assert.equal(analysis.sections[5].digest, 'HTTP 200 · 2 attempts · 8.1s');
  });

  it('summarizeStep handles skipped steps cleanly', () => {
    const res = summarizeStep({ status: 'skipped' }, ['skipped: skipped by user']);
    assert.equal(res.digest, 'skipped: skipped by user');
  });
});

describe('computeDowntimeMs & computeRunProgress', () => {
  it('computes downtime from stop back start to health finish', () => {
    const run = {
      status: 'success',
      steps: [
        { name: 'Update', key: 'update', status: 'success', startedAt: '2026-12-17T19:00:00.000Z', finishedAt: '2026-12-17T19:00:02.000Z' },
        { name: 'stop back', key: null, status: 'success', startedAt: '2026-12-17T19:00:02.000Z', finishedAt: '2026-12-17T19:00:03.000Z' },
        { name: 'front build', key: null, status: 'success', startedAt: '2026-12-17T19:00:03.000Z', finishedAt: '2026-12-17T19:00:23.000Z' },
        { name: 'start back', key: null, status: 'success', startedAt: '2026-12-17T19:00:23.000Z', finishedAt: '2026-12-17T19:00:24.000Z' },
        { name: 'Health check', key: 'health', status: 'success', startedAt: '2026-12-17T19:00:24.000Z', finishedAt: '2026-12-17T19:00:32.000Z' },
      ],
    };
    const dt = computeDowntimeMs(run);
    assert.deepEqual(dt, { ms: 30_000, live: false });
  });

  it('computes downtime from restart step start to health finish', () => {
    const run = {
      status: 'success',
      steps: [
        { name: 'front build', key: null, status: 'success', startedAt: '2026-12-17T19:00:00.000Z', finishedAt: '2026-12-17T19:01:00.000Z' },
        { name: 'restart back', key: null, status: 'success', startedAt: '2026-12-17T19:01:00.000Z', finishedAt: '2026-12-17T19:01:05.000Z' },
        { name: 'Health check', key: 'health', status: 'success', startedAt: '2026-12-17T19:01:05.000Z', finishedAt: '2026-12-17T19:01:13.000Z' },
      ],
    };
    assert.deepEqual(computeDowntimeMs(run), { ms: 13_000, live: false });
  });

  it('computes progress percentage and ETA from historical timings', () => {
    const timings = [
      { ok: true, dur: { update: 2, install: 20, 'front build': 18, health: 8 } },
      { ok: true, dur: { update: 2, install: 30, 'front build': 22, health: 10 } },
    ];
    const now = new Date('2026-12-17T19:00:12.000Z').getTime();
    const run = {
      status: 'running',
      startedAt: '2026-12-17T19:00:00.000Z',
      steps: [
        { name: 'Update', key: 'update', status: 'success', startedAt: '2026-12-17T19:00:00.000Z', finishedAt: '2026-12-17T19:00:02.000Z' },
        { name: 'install', key: null, status: 'running', startedAt: '2026-12-17T19:00:02.000Z', finishedAt: null },
        { name: 'front build', key: null, status: 'pending', startedAt: null, finishedAt: null },
        { name: 'Health check', key: 'health', status: 'pending', startedAt: null, finishedAt: null },
      ],
    };
    const prog = computeRunProgress(run, timings, now);
    assert.equal(prog.hasHistory, true);
    assert.equal(prog.activeStepIndex, 1);
    assert.equal(prog.activeStepName, 'install');
    assert.ok(prog.pct > 0 && prog.pct < 100);
    assert.ok(prog.etaMs > 0);
  });
});
