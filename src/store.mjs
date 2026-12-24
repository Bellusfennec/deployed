import { randomBytes } from 'node:crypto';
import { appendFileSync, closeSync, openSync, readSync, statSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

export const RUN_ID = /^\d{8}-\d{9}-[0-9a-f]{4}$/u;
export const MAX_LOG_BYTES = 5 * 1024 * 1024;

/** Sorts by time to the millisecond, so the newest run is always last even after a quick retry. */
export function newRunId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/gu, '').replace(/Z$/u, '').replace('T', '-').replace('.', '');
  return `${stamp}-${randomBytes(2).toString('hex')}`;
}

// Logs and run records can hold build output nobody meant to publish: only the service user reads them.
const PRIVATE_FILE = 0o600;
const PRIVATE_DIR = 0o700;
const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** Writes beside the file and renames over it; a reader holding the file open (Windows) is waited for briefly. */
async function writeJson(path, value) {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: PRIVATE_FILE });
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await rename(tmp, path);
    } catch (error) {
      if (attempt >= 8 || !BUSY.has(error.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 15 * (attempt + 1)));
    }
  }
}

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

/** Appends output lines to a run's log and reports each flushed piece with its byte offset. */
export class LogWriter {
  #pending = [];
  #timer = null;
  #truncated = false;
  constructor(path, onChunk) {
    this.path = path;
    this.onChunk = onChunk;
    this.bytes = (() => {
      try {
        return statSync(path).size;
      } catch {
        return 0;
      }
    })();
  }
  write(line) {
    if (this.#truncated) return;
    this.#pending.push(line);
    this.#timer ??= setTimeout(() => this.flush(), 60);
  }
  flush() {
    clearTimeout(this.#timer);
    this.#timer = null;
    if (this.#pending.length === 0) return;
    let text = `${this.#pending.join('\n')}\n`;
    this.#pending = [];
    if (this.bytes + Buffer.byteLength(text) > MAX_LOG_BYTES) {
      text = '[log is too long: the rest of the output is not kept]\n';
      this.#truncated = true;
    }
    const from = this.bytes;
    try {
      appendFileSync(this.path, text, { mode: PRIVATE_FILE });
    } catch {
      // A full disk or a vanished folder must not take the daemon down from a timer; the run goes on.
      return;
    }
    this.bytes += Buffer.byteLength(text);
    this.onChunk?.(from, text);
  }
}

export class Store {
  constructor(dataDir) {
    this.dir = dataDir;
  }
  projectDir(id) {
    return join(this.dir, 'projects', id);
  }
  mirrorDir(id) {
    return join(this.projectDir(id), 'mirror.git');
  }
  #runs(id) {
    return join(this.projectDir(id), 'runs');
  }
  logPath(id, runId) {
    return join(this.#runs(id), `${runId}.log`);
  }
  async init(projects) {
    const absData = resolve(this.dir);
    const hasLocalMaintenance = (projects ?? []).some((p) => {
      if (!p?.maintenance?.enabled || !p.maintenance?.dir) return false;
      const absMaint = resolve(p.maintenance.dir);
      return absMaint === absData || absMaint.startsWith(absData + sep);
    });
    const dataMode = hasLocalMaintenance ? 0o711 : PRIVATE_DIR;
    await mkdir(this.dir, { recursive: true, mode: dataMode });
    // A data folder that already exists keeps its old mode; tighten it (0711 only when serving nginx maintenance files from it).
    await chmod(this.dir, dataMode).catch(() => {});
    if (hasLocalMaintenance) {
      await mkdir(join(this.dir, 'projects'), { recursive: true, mode: PRIVATE_DIR });
      await chmod(join(this.dir, 'projects'), PRIVATE_DIR).catch(() => {});
    }
    for (const p of projects) await mkdir(this.#runs(p.id), { recursive: true, mode: PRIVATE_DIR });
  }
  readState(id) {
    return readJson(join(this.projectDir(id), 'state.json'), {});
  }
  writeState(id, state) {
    return writeJson(join(this.projectDir(id), 'state.json'), state);
  }
  saveRun(run) {
    return writeJson(join(this.#runs(run.project), `${run.id}.json`), run);
  }
  loadRun(id, runId) {
    if (!RUN_ID.test(runId)) return Promise.resolve(null);
    return readJson(join(this.#runs(id), `${runId}.json`), null);
  }
  async listRuns(id, limit = 30) {
    const names = (await readdir(this.#runs(id))).filter((n) => n.endsWith('.json')).sort().reverse();
    const runs = [];
    for (const name of names.slice(0, limit)) {
      const run = await readJson(join(this.#runs(id), name), null).catch(() => null);
      if (run) runs.push(run);
    }
    return runs;
  }
  /** Keeps the newest `keep` runs and their logs. */
  async prune(id, keep) {
    const names = (await readdir(this.#runs(id))).filter((n) => n.endsWith('.json')).sort().reverse();
    for (const name of names.slice(keep)) {
      const base = join(this.#runs(id), name.slice(0, -'.json'.length));
      await rm(`${base}.json`, { force: true });
      await rm(`${base}.log`, { force: true });
    }
  }
  /** The log from a byte offset. Offsets always sit on line ends, so no character is cut. */
  readLog(id, runId, from = 0) {
    if (!RUN_ID.test(runId)) return { text: '', next: 0 };
    let fd;
    try {
      fd = openSync(this.logPath(id, runId), 'r');
    } catch (error) {
      if (error.code === 'ENOENT') return { text: '', next: 0 };
      throw error;
    }
    try {
      const size = statSync(this.logPath(id, runId)).size;
      const start = Math.min(Math.max(0, from), size);
      const buffer = Buffer.alloc(size - start);
      readSync(fd, buffer, 0, buffer.length, start);
      return { text: buffer.toString('utf8'), next: size };
    } finally {
      closeSync(fd);
    }
  }

  /** Slice a single step's log using recorded byte offsets. */
  readStepLog(id, runId, step) {
    if (!RUN_ID.test(runId) || !step || step.logStart == null) return { text: '' };
    let fd;
    try {
      fd = openSync(this.logPath(id, runId), 'r');
    } catch (error) {
      if (error.code === 'ENOENT') return { text: '' };
      throw error;
    }
    try {
      const size = statSync(this.logPath(id, runId)).size;
      const start = Math.min(Math.max(0, step.logStart), size);
      const end = step.logEnd != null ? Math.min(Math.max(start, step.logEnd), size) : size;
      const buffer = Buffer.alloc(end - start);
      readSync(fd, buffer, 0, buffer.length, start);
      return { text: buffer.toString('utf8') };
    } finally {
      closeSync(fd);
    }
  }

  /** Compact timing records (oldest to newest) for charts & analytics. */
  async listTimings(id, limit = 200) {
    const runs = await this.listRuns(id, limit);
    const deploys = runs.filter((r) => r.kind === 'deploy' && r.status !== 'queued' && r.status !== 'running').reverse();
    return deploys.map((r) => {
      const dur = {};
      const steps = {};
      const failed = [];
      for (const s of r.steps ?? []) {
        const key = s.key ?? s.name;
        if (s.startedAt && s.finishedAt) {
          dur[key] = Math.max(0, Math.round(((new Date(s.finishedAt) - new Date(s.startedAt)) / 100) ) / 10);
        }
        if (s.status === 'success') steps[key] = true;
        else if (s.status === 'failed') {
          steps[key] = false;
          failed.push(key);
        }
      }
      if (r.startedAt && r.finishedAt) {
        dur.total = Math.max(0, Math.round(((new Date(r.finishedAt) - new Date(r.startedAt)) / 100)) / 10);
      }
      const healthy = steps.health !== false && r.status === 'success';
      const diff = r.diff ?? {};
      return {
        id: r.id,
        ts: r.startedAt ?? r.createdAt,
        commit: r.sha ? r.sha.slice(0, 7) : '',
        ok: r.status === 'success' && failed.length === 0,
        healthy,
        failed,
        dur,
        steps,
        healthAttempts: r.healthAttempts ?? null,
        author: diff.author || r.author || '',
        subject: diff.subject || r.subject || '',
        authors: diff.authors ?? (r.author ? [r.author] : []),
        commits: diff.commits ?? [],
        count: diff.count ?? (r.sha ? 1 : 0),
        files: diff.files ?? 0,
        ins: diff.ins ?? 0,
        del: diff.del ?? 0,
      };
    });
  }
}

/** Ring buffer of daemon-level events (polling, errors, reloads) optionally persisted to dataDir/daemon.log. */
export class DaemonLog {
  #lines = [];
  #max = 1000;
  #path;
  constructor(path = null) {
    this.#path = path;
  }
  push(line) {
    const text = String(line);
    this.#lines.push(text);
    if (this.#lines.length > this.#max) this.#lines.shift();
    if (this.#path) {
      try {
        appendFileSync(this.#path, `${text}\n`, { mode: PRIVATE_FILE });
      } catch {
        /* ignore disk errors */
      }
    }
  }
  list() {
    return this.#lines.slice();
  }
}
