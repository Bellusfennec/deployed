import { EventEmitter } from 'node:events';
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildEnv } from './pipeline.mjs';
import { cleanLine, makeRedactor, secretValues } from './redact.mjs';
import { runCommand } from './runner.mjs';
import { LogWriter, newRunId } from './store.mjs';

const SHORTCUTS = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
};

function parseField(field, min, max) {
  const values = new Set();
  for (const part of field.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) throw new Error(`empty cron segment in "${field}"`);
    let rangeStr = trimmed;
    let step = 1;
    if (trimmed.includes('/')) {
      const [r, s] = trimmed.split('/');
      if (!/^\d+$/u.test(s) || Number(s) < 1) throw new Error(`invalid step "${s}" in "${field}"`);
      rangeStr = r;
      step = Number(s);
    }
    let start;
    let end;
    if (rangeStr === '*') {
      start = min;
      end = max;
    } else if (rangeStr.includes('-')) {
      const [a, b] = rangeStr.split('-');
      if (!/^\d+$/u.test(a) || !/^\d+$/u.test(b)) throw new Error(`invalid range "${rangeStr}"`);
      start = Number(a);
      end = Number(b);
      if (start < min || end > max || start > end) throw new Error(`range out of bounds "${rangeStr}"`);
    } else if (/^\d+$/u.test(rangeStr)) {
      start = Number(rangeStr);
      end = trimmed.includes('/') ? max : start;
      if (start < min || start > max) throw new Error(`value out of bounds "${rangeStr}"`);
    } else {
      throw new Error(`invalid cron token "${trimmed}"`);
    }
    for (let v = start; v <= end; v += step) values.add(v);
  }
  return values;
}

/** Parses a 5-field cron expression or @hourly/@daily/@weekly/@every <N>m|h shortcut. */
export function parseCron(expr) {
  const raw = String(expr ?? '').trim().toLowerCase();
  if (!raw) throw new Error('schedule is required');
  const everyMatch = /^@every\s+(\d+)\s*([mh])$/u.exec(raw);
  if (everyMatch) {
    const n = Number(everyMatch[1]);
    if (n < 1 || n > 10080) throw new Error(`invalid @every interval "${raw}"`);
    const everyMinutes = everyMatch[2] === 'h' ? n * 60 : n;
    return { type: 'every', everyMinutes, raw };
  }
  const expanded = SHORTCUTS[raw] ?? raw;
  const parts = expanded.split(/\s+/u);
  if (parts.length !== 5) throw new Error(`cron schedule must have 5 fields (got ${parts.length}): "${expr}"`);
  const [min, hour, dom, month, dow] = parts;
  const dowSet = parseField(dow, 0, 7);
  if (dowSet.has(7)) {
    dowSet.delete(7);
    dowSet.add(0);
  }
  return {
    type: 'cron',
    raw: expr.trim(),
    min: parseField(min, 0, 59),
    hour: parseField(hour, 0, 23),
    dom: parseField(dom, 1, 31),
    month: parseField(month, 1, 12),
    dow: dowSet,
    domWild: dom === '*',
    dowWild: dow === '*',
  };
}

/** Returns null if valid, or an error string if invalid. */
export function validateCron(expr) {
  try {
    parseCron(expr);
    return null;
  } catch (err) {
    return err.message;
  }
}

/** Checks if a Date matches a parsed cron expression (local time, minute granularity). */
export function matchesCron(parsed, date = new Date()) {
  if (!parsed) return false;
  if (parsed.type === 'every') {
    const epochMin = Math.floor(date.getTime() / 60_000);
    return epochMin % parsed.everyMinutes === 0;
  }
  const min = date.getMinutes();
  const hour = date.getHours();
  const dom = date.getDate();
  const month = date.getMonth() + 1;
  const dow = date.getDay();
  if (!parsed.min.has(min) || !parsed.hour.has(hour) || !parsed.month.has(month)) return false;
  if (!parsed.domWild && !parsed.dowWild) {
    return parsed.dom.has(dom) || parsed.dow.has(dow);
  }
  return parsed.dom.has(dom) && parsed.dow.has(dow);
}

/** Computes the next run Date after `fromDate` (searches up to 366 days). */
export function nextRun(expr, fromDate = new Date()) {
  let parsed;
  try {
    parsed = typeof expr === 'string' ? parseCron(expr) : expr;
  } catch {
    return null;
  }
  const d = new Date(fromDate.getTime());
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  if (parsed.type === 'every') {
    const epochMin = Math.floor(d.getTime() / 60_000);
    const rem = epochMin % parsed.everyMinutes;
    const add = rem === 0 ? 0 : parsed.everyMinutes - rem;
    return new Date((epochMin + add) * 60_000);
  }
  const limit = 366 * 24 * 60;
  for (let i = 0; i < limit; i += 1) {
    if (!parsed.month.has(d.getMonth() + 1)) {
      d.setMonth(d.getMonth() + 1, 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!parsed.hour.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (matchesCron(parsed, d)) return d;
    d.setMinutes(d.getMinutes() + 1);
  }
  return null;
}

const JOB_RUN_ID = /^\d{8}-\d{9}-[0-9a-f]{4}$/u;

function minuteKey(date) {
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}-${date.getHours()}-${date.getMinutes()}`;
}

async function writeJsonAtomic(path, value) {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, path);
}

/** Built-in cron job scheduler with per-job history, live SSE logs, secret redaction, and cancellation. */
export class JobScheduler {
  #config;
  #dataDir;
  #bus;
  #say;
  #timer = null;
  #stopped = false;
  #running = new Map();
  #lastMinute = new Map();
  #parsed = new Map();

  constructor({ config, dataDir, bus = new EventEmitter(), log = () => {} }) {
    this.#config = config;
    this.#dataDir = dataDir;
    this.#bus = bus;
    this.#say = log;
    this.#indexJobs();
  }

  #indexJobs() {
    this.#parsed.clear();
    for (const job of this.#config.jobs ?? []) {
      try {
        this.#parsed.set(job.id, parseCron(job.schedule));
      } catch (err) {
        this.#say(`job ${job.id}: invalid schedule: ${err.message}`);
      }
    }
  }

  #runsDir(jobId) {
    return join(this.#dataDir, 'jobs', jobId, 'runs');
  }

  logPath(jobId, runId) {
    return join(this.#runsDir(jobId), `${runId}.log`);
  }

  #job(id) {
    const job = (this.#config.jobs ?? []).find((j) => j.id === id);
    if (!job) throw new Error(`no job "${id}"`);
    return job;
  }

  async start() {
    this.#stopped = false;
    await mkdir(join(this.#dataDir, 'jobs'), { recursive: true, mode: 0o700 }).catch(() => {});
    await chmod(join(this.#dataDir, 'jobs'), 0o700).catch(() => {});
    for (const job of this.#config.jobs ?? []) {
      await mkdir(this.#runsDir(job.id), { recursive: true, mode: 0o700 }).catch(() => {});
      await this.#recover(job.id);
    }
    this.#timer = setInterval(() => this.#tick(), 15_000);
    this.#timer.unref?.();
  }

  async reloadConfig(nextConfig) {
    this.#config = nextConfig;
    this.#indexJobs();
    for (const job of this.#config.jobs ?? []) {
      await mkdir(this.#runsDir(job.id), { recursive: true, mode: 0o700 }).catch(() => {});
    }
    this.#bus.emit('state', { jobsReloaded: true });
  }

  async stop() {
    this.#stopped = true;
    clearInterval(this.#timer);
    this.#timer = null;
    await Promise.all([...this.#running.values()].map((r) => r.done));
  }

  async #recover(jobId) {
    for (const run of await this.listRuns(jobId, 30)) {
      if (run.status !== 'running') continue;
      run.status = 'failed';
      run.note = 'Interrupted: the deploy daemon stopped while this job was running.';
      run.finishedAt = new Date().toISOString();
      await writeJsonAtomic(join(this.#runsDir(jobId), `${run.id}.json`), run).catch(() => {});
    }
  }

  #tick() {
    if (this.#stopped) return;
    const now = new Date();
    const key = minuteKey(now);
    for (const job of this.#config.jobs ?? []) {
      if (!job.enabled) continue;
      if (this.#lastMinute.get(job.id) === key) continue;
      const parsed = this.#parsed.get(job.id);
      if (!parsed || !matchesCron(parsed, now)) continue;
      this.#lastMinute.set(job.id, key);
      if (this.#running.has(job.id)) {
        this.#say(`job ${job.id}: skipped scheduled run (still running)`);
        continue;
      }
      this.#launch(job, 'schedule').catch(() => {});
    }
  }

  async runNow(id) {
    const job = this.#job(id);
    if (this.#running.has(id)) {
      const err = new Error('job is already running');
      err.code = 'CONFLICT';
      throw err;
    }
    return this.#launch(job, 'manual');
  }

  cancel(id) {
    this.#job(id);
    const active = this.#running.get(id);
    if (!active) {
      const err = new Error('job is not running');
      err.code = 'CONFLICT';
      throw err;
    }
    active.controller.abort();
  }

  async #launch(job, trigger) {
    await mkdir(this.#runsDir(job.id), { recursive: true, mode: 0o700 });
    const runId = newRunId();
    const controller = new AbortController();
    const startedAt = new Date().toISOString();
    const data = {
      id: runId,
      job: job.id,
      name: job.name,
      trigger,
      status: 'running',
      startedAt,
      finishedAt: null,
      exitCode: null,
      note: null,
    };

    const done = (async () => {
      let env = { ...process.env, CI: 'true', NO_COLOR: '1', FORCE_COLOR: '0', DEPLOY_JOB: job.id };
      let secrets = [];
      let cwd = job.cwd || process.cwd();
      if (job.project) {
        const proj = this.#config.projects.find((p) => p.id === job.project);
        if (proj) {
          try {
            const pEnv = await buildEnv(proj);
            env = { ...pEnv.env, ...env };
            secrets = [...pEnv.secrets];
            if (!job.cwd) cwd = proj.strategy === 'command' ? proj.workdir : proj.release?.dir || cwd;
          } catch {
            /* proceed with job env */
          }
        }
      }
      env = { ...env, ...(job.env ?? {}) };
      secrets = [...secrets, ...secretValues(job.env ?? {})];
      const redact = makeRedactor(secrets);

      const writer = new LogWriter(this.logPath(job.id, runId), (from, text) =>
        this.#bus.emit('job-log', { job: job.id, run: runId, from, text }),
      );
      const emitRun = async () => {
        const snap = structuredClone(data);
        await writeJsonAtomic(join(this.#runsDir(job.id), `${runId}.json`), snap).catch(() => {});
        this.#bus.emit('job-run', snap);
      };
      await emitRun();
      writer.write(redact(cleanLine(`$ ${job.run}`)));
      try {
        const result = await runCommand({
          command: job.run,
          cwd,
          env,
          timeoutMs: (job.timeoutSec ?? 600) * 1000,
          signal: controller.signal,
          onLine: (line) => writer.write(redact(cleanLine(line))),
        });
        data.exitCode = result.code ?? null;
        if (result.cancelled) {
          data.status = 'cancelled';
          data.note = 'Cancelled by user';
        } else if (result.timedOut) {
          data.status = 'failed';
          data.note = `Timed out after ${job.timeoutSec ?? 600}s`;
        } else if (result.code === 0) {
          data.status = 'success';
        } else {
          data.status = 'failed';
          data.note = `Exited with code ${result.code ?? result.signal}`;
        }
      } catch (err) {
        data.status = 'failed';
        data.note = redact(cleanLine(err.message));
        writer.write(`FAILED: ${data.note}`);
      }
      data.finishedAt = new Date().toISOString();
      writer.flush();
      await emitRun();
      await this.#prune(job.id, job.keepRuns ?? 30);
    })().finally(() => {
      this.#running.delete(job.id);
    });

    this.#running.set(job.id, { controller, runId, done });
    return { runId, job: job.id };
  }

  async #prune(jobId, keep) {
    try {
      const names = (await readdir(this.#runsDir(jobId))).filter((n) => n.endsWith('.json')).sort().reverse();
      for (const name of names.slice(keep)) {
        const base = join(this.#runsDir(jobId), name.slice(0, -'.json'.length));
        await rm(`${base}.json`, { force: true });
        await rm(`${base}.log`, { force: true });
      }
    } catch {
      /* ignore */
    }
  }

  async listRuns(jobId, limit = 30) {
    try {
      const names = (await readdir(this.#runsDir(jobId))).filter((n) => n.endsWith('.json')).sort().reverse();
      const runs = [];
      for (const name of names.slice(0, limit)) {
        const run = await readFile(join(this.#runsDir(jobId), name), 'utf8')
          .then((s) => JSON.parse(s))
          .catch(() => null);
        if (run) runs.push(run);
      }
      return runs;
    } catch {
      return [];
    }
  }

  async loadRun(jobId, runId) {
    if (!JOB_RUN_ID.test(runId)) return null;
    try {
      return JSON.parse(await readFile(join(this.#runsDir(jobId), `${runId}.json`), 'utf8'));
    } catch {
      return null;
    }
  }

  readLog(jobId, runId, from = 0) {
    if (!JOB_RUN_ID.test(runId)) return { text: '', next: 0 };
    const p = this.logPath(jobId, runId);
    return readFile(p, 'utf8')
      .then((content) => {
        const buf = Buffer.from(content, 'utf8');
        const start = Math.min(Math.max(0, from), buf.length);
        return { text: buf.subarray(start).toString('utf8'), next: buf.length };
      })
      .catch(() => ({ text: '', next: 0 }));
  }

  async list() {
    const out = [];
    for (const job of this.#config.jobs ?? []) {
      const [lastRun] = await this.listRuns(job.id, 1);
      const next = job.enabled ? nextRun(this.#parsed.get(job.id) ?? job.schedule) : null;
      const active = this.#running.get(job.id);
      out.push({
        id: job.id,
        name: job.name,
        schedule: job.schedule,
        run: job.run,
        cwd: job.cwd ?? null,
        project: job.project ?? null,
        enabled: job.enabled,
        timeoutSec: job.timeoutSec,
        running: Boolean(active),
        activeRunId: active?.runId ?? null,
        nextRunAt: next ? next.toISOString() : null,
        lastRun: lastRun ?? null,
      });
    }
    return out;
  }

  async detail(id) {
    const job = this.#job(id);
    const runs = await this.listRuns(id, 30);
    const next = job.enabled ? nextRun(this.#parsed.get(job.id) ?? job.schedule) : null;
    const active = this.#running.get(id);
    return {
      id: job.id,
      name: job.name,
      schedule: job.schedule,
      run: job.run,
      cwd: job.cwd ?? null,
      project: job.project ?? null,
      enabled: job.enabled,
      timeoutSec: job.timeoutSec,
      running: Boolean(active),
      activeRunId: active?.runId ?? null,
      nextRunAt: next ? next.toISOString() : null,
      runs,
    };
  }
}
