// Pure log classification, step parsing, summarization, downtime & progress/ETA helpers.
// Zero dependencies; works in both browser and Node.js.

const STAGE_RE = /^##deployed step (\d+): (.*)$/u;
const NOISE_RE = /checking commits$|^local \w+ remote \w+|^pam_unix\(sudo:session\)|^\s*\S+ : .*COMMAND=/u;

// Vite / Rollup / Webpack asset lines (e.g. "../../dist/intschools-web/assets/PageLoadError-DrHGs40w.js  0.55 kB")
const BUILD_ASSET_DIST_RE = /^(?:\.\.\/|\/|\w+\/)*dist\/.*\s+[\d,.]+\s*(?:kB|MB|B|GiB|MiB)\b/i;
const BUILD_ASSET_FILE_RE = /\bassets\/[^\s]+\.(?:js|css|png|jpg|webp|svg|woff2?|ttf|mp3|json|webmanifest)\b.*\s+[\d,.]+\s*(?:kB|MB|B)\b/i;

const WAITING_RE = /^waiting:\s+/i;

const OK_PATTERNS = [
  /^healthy:\s*HTTP\s*2\d\d/i,
  /^[✓✔]\s*(?:built in|Generated Prisma Client|\d+\s+modules transformed)/,
  /^All migrations have been successfully applied\b/i,
  /Successfully ran target\b/,
  /^>> .* OK \(`|^deploy ok|^Started .+\.service/i,
  /Done (?:in|with warnings in)\s+\d/,
];

const WARN_PATTERNS = [
  /^(?:➤\s*)?YN00(?:02|57|60|86):/,
  /^Warning:\s/i,
  /DeprecationWarning|^\(node:\d+\)\s*\[DEP\d+\]/,
  /^\(!\)\s/,
  /^Browserslist:.*outdated/i,
  /^\[warn\]/i,
];

const BAD_PATTERNS = [
  /^(?:FAILED|FAILURE|ERROR|FATAL)\b[:\s]/,
  /Failed with result|Scheduled restart job|deploy failed|rolling back|Traceback \(most recent call last\)|npm ERR!|ERR_PNPM_|YN0001:|UnhandledPromiseRejection|exited with code [1-9]\d*/i,
  /^\s*error(?:\s+TS\d+|\[\w+\])?:/i,
  /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|AssertionError|PrismaClient\w*Error|ECONNREFUSED|ENOENT|EACCES|EPERM|ENOMEM|ETIMEDOUT):/,
  /^fatal:/i,
];

const DIM_PATTERNS = [
  /^\(Use `node --trace-deprecation/,
  /^[┌└│─┐┘]/,
  /^(?:Start using Prisma Client|See other ways of importing Prisma Client|or start using Prisma Client)/,
];

/**
 * Classifies a single log line reliably without false positives on file names or normal wait lines.
 * Returns one of: 'stage' | 'noise' | 'dim' | 'ok' | 'warn' | 'bad' | ''.
 */
export function classifyLogLine(msg, customRules = []) {
  const line = String(msg ?? '');
  if (!line) return '';

  for (const [re, cls] of customRules) {
    if (re.test(line)) return cls;
  }

  if (STAGE_RE.test(line)) return 'stage';
  if (NOISE_RE.test(line)) return 'noise';
  if (BUILD_ASSET_DIST_RE.test(line) || BUILD_ASSET_FILE_RE.test(line)) return '';
  if (WAITING_RE.test(line)) return 'dim';

  for (const re of OK_PATTERNS) {
    if (re.test(line)) return 'ok';
  }
  for (const re of WARN_PATTERNS) {
    if (re.test(line)) return 'warn';
  }
  for (const re of BAD_PATTERNS) {
    if (re.test(line)) return 'bad';
  }
  for (const re of DIM_PATTERNS) {
    if (re.test(line)) return 'dim';
  }

  return '';
}

/**
 * Splits a raw log string into preamble lines and per-step sections using `##deployed step N: Name`.
 */
export function parseLogSections(raw, steps = []) {
  const text = String(raw ?? '');
  if (!text) return { preamble: [], sections: [] };

  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();

  const journalRe = /^(\w{3} +\d+) (\d\d:\d\d:\d\d) \S+ \S+?: (.*)$/u;
  const preamble = [];
  const sections = [];
  let current = null;

  for (const line of lines) {
    const jm = journalRe.exec(line);
    const msg = jm ? jm[3] : line;
    const banner = STAGE_RE.exec(msg);
    if (banner) {
      const stepNum = Number(banner[1]);
      const index = stepNum - 1;
      current = {
        index,
        stepNum,
        name: banner[2],
        step: steps[index] ?? null,
        lines: [],
      };
      sections.push(current);
      continue;
    }
    if (current) current.lines.push(line);
    else preamble.push(line);
  }

  return { preamble, sections };
}

function trimDigest(s, max = 96) {
  const clean = String(s ?? '').trim().replace(/\s+/g, ' ');
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/**
 * Summarizes one step's log lines into a concise digest, warning/error counts, and applied migrations.
 */
export function summarizeStep(step, lines, customRules = []) {
  let warnings = 0;
  let errors = 0;
  const migrations = [];
  let firstBad = null;
  let healthLine = null;
  let noPendingMigrations = false;
  let modulesLine = null;
  let builtInLine = null;
  let prismaVer = null;
  let yarnDone = null;
  let commitLine = null;
  let lastMeaningful = null;

  for (const raw of lines) {
    const cls = classifyLogLine(raw, customRules);
    if (cls === 'warn') warnings += 1;
    else if (cls === 'bad') {
      errors += 1;
      if (!firstBad) firstBad = raw;
    }

    const migMatch = /Applying migration `([^`]+)`/.exec(raw);
    if (migMatch) migrations.push(migMatch[1]);
    if (/No pending migrations to apply/i.test(raw)) noPendingMigrations = true;

    if (!healthLine && /^healthy:\s*/i.test(raw)) healthLine = raw;
    const modMatch = /^[✓✔]\s*(\d+\s+modules transformed)/.exec(raw);
    if (modMatch) modulesLine = modMatch[1];
    const builtMatch = /^[✓✔]\s*(built in\s+[\d.]+\s*\w+)/.exec(raw);
    if (builtMatch) builtInLine = builtMatch[1];
    const prismaMatch = /Generated Prisma Client\s*\(([^)]+)\)/.exec(raw);
    if (prismaMatch) prismaVer = prismaMatch[1];
    const yarnMatch = /Done (?:with warnings )?in\s+([^\n]+)/.exec(raw);
    if (yarnMatch) yarnDone = `Yarn · Done in ${yarnMatch[1].trim()}`;
    if (!commitLine && /^[0-9a-f]{7,40}\s+\S+/.test(raw)) commitLine = raw;

    const trimmed = raw.trim();
    if (trimmed && cls !== 'dim' && cls !== 'noise') lastMeaningful = trimmed;
  }

  let digest = '';
  if (step?.status === 'skipped') {
    const skippedNote = lines.find((l) => /skipped/i.test(l));
    digest = skippedNote ? trimDigest(skippedNote, 80) : 'skipped';
  } else if (step?.status === 'failed' || errors > 0) {
    digest = firstBad ? trimDigest(firstBad, 100) : 'failed';
  } else if (healthLine) {
    const hm = /^healthy:\s*(HTTP\s*\d+)\s*\((\d+)\s*attempt\(s\),\s*([^)]+)\)/i.exec(healthLine);
    digest = hm ? `${hm[1]} · ${hm[2]} attempts · ${hm[3]}` : trimDigest(healthLine, 90);
  } else if (migrations.length > 0) {
    digest =
      migrations.length === 1
        ? `1 migration: ${migrations[0]}`
        : `${migrations.length} migrations applied`;
  } else if (noPendingMigrations) {
    digest = 'No pending migrations';
  } else if (modulesLine || builtInLine) {
    digest = [modulesLine, builtInLine].filter(Boolean).join(' · ');
  } else if (prismaVer) {
    digest = `Prisma Client ${prismaVer}`;
  } else if (yarnDone) {
    digest = trimDigest(yarnDone, 80);
  } else if (commitLine) {
    digest = trimDigest(commitLine, 90);
  } else if (lastMeaningful) {
    digest = trimDigest(lastMeaningful, 90);
  }

  return {
    digest,
    warnings,
    errors,
    migrations,
    lineCount: lines.length,
  };
}

/**
 * Parses and summarizes the entire run log across all steps.
 */
export function analyzeRunLog(raw, steps = [], customRules = []) {
  const { preamble, sections } = parseLogSections(raw, steps);
  let totalWarnings = 0;
  let totalErrors = 0;
  const migrations = [];

  const enriched = sections.map((sec) => {
    const summary = summarizeStep(sec.step, sec.lines, customRules);
    totalWarnings += summary.warnings;
    totalErrors += summary.errors;
    migrations.push(...summary.migrations);
    return { ...sec, ...summary };
  });

  return {
    preamble,
    sections: enriched,
    totalWarnings,
    totalErrors,
    migrations,
  };
}

/**
 * Estimates service downtime from stop/switch/restart step start until health/start recovery.
 * Returns { ms, live } or null if no downtime window is identifiable.
 */
export function computeDowntimeMs(run, now = Date.now()) {
  const steps = run?.steps ?? [];
  if (!steps.length) return null;

  const stopStep = steps.find(
    (s) =>
      s.startedAt &&
      (/\b(?:stop|restart)\b/i.test(s.name || '') || s.key === 'switch' || s.key === 'restart'),
  );
  if (!stopStep?.startedAt) return null;

  const stopStart = new Date(stopStep.startedAt).getTime();
  if (!Number.isFinite(stopStart)) return null;

  const healthStep = steps.find((s) => s.key === 'health' && s.status === 'success' && s.finishedAt);
  const startStep = [...steps]
    .reverse()
    .find(
      (s) =>
        s.status === 'success' &&
        s.finishedAt &&
        (/\b(?:start|restart)\b/i.test(s.name || '') || s.key === 'restart'),
    );

  const recoveryStep = healthStep || startStep;
  if (recoveryStep?.finishedAt) {
    const recoveryAt = new Date(recoveryStep.finishedAt).getTime();
    if (Number.isFinite(recoveryAt) && recoveryAt >= stopStart) {
      return { ms: recoveryAt - stopStart, live: false };
    }
  }

  if (run.status === 'running') {
    return { ms: Math.max(0, now - stopStart), live: true };
  }

  return null;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Computes deploy progress %, elapsed time, and ETA using recent successful runs' step medians.
 */
export function computeRunProgress(run, timings = [], now = Date.now()) {
  const steps = run?.steps ?? [];
  const recentOk = (timings ?? []).filter((r) => r.ok === true).slice(-10);

  const buckets = new Map();
  for (const r of recentOk) {
    for (const [key, sec] of Object.entries(r.dur ?? {})) {
      if (key === 'total' || typeof sec !== 'number' || !Number.isFinite(sec)) continue;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(sec * 1000);
    }
  }

  const expectedByStep = {};
  for (const [key, arr] of buckets.entries()) {
    const m = median(arr);
    if (m != null && m > 0) expectedByStep[key] = m;
  }

  const hasHistory = Object.keys(expectedByStep).length > 0;
  const elapsedMs = run?.startedAt
    ? Math.max(0, (run.finishedAt ? new Date(run.finishedAt).getTime() : now) - new Date(run.startedAt).getTime())
    : 0;

  let totalWeight = 0;
  let doneWeight = 0;
  let remainingMs = 0;
  let activeStepIndex = -1;
  let activeStepName = null;
  let activeStepElapsedMs = 0;
  let activeStepExpectedMs = null;

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const key = s.key ?? s.name;
    const weight = expectedByStep[key] ?? 10_000;
    totalWeight += weight;

    if (s.status === 'success' || s.status === 'failed' || s.status === 'skipped' || s.status === 'cancelled') {
      doneWeight += weight;
    } else if (s.status === 'running') {
      activeStepIndex = i;
      activeStepName = s.name;
      activeStepExpectedMs = expectedByStep[key] ?? null;
      activeStepElapsedMs = s.startedAt ? Math.max(0, now - new Date(s.startedAt).getTime()) : 0;
      const frac = Math.min(activeStepElapsedMs / weight, 0.95);
      doneWeight += frac * weight;
      if (hasHistory) {
        remainingMs += Math.max(0, weight - activeStepElapsedMs);
      }
    } else if (hasHistory) {
      remainingMs += weight;
    }
  }

  const finished = ['success', 'failed', 'cancelled'].includes(run?.status);
  const pct = finished
    ? 100
    : totalWeight > 0
      ? Math.min(99, Math.round((doneWeight / totalWeight) * 100))
      : 0;

  const etaMs = !finished && hasHistory ? Math.max(0, remainingMs) : null;

  return {
    pct,
    elapsedMs,
    etaMs,
    hasHistory,
    activeStepIndex,
    activeStepName,
    activeStepElapsedMs,
    activeStepExpectedMs,
    expectedByStep,
  };
}
