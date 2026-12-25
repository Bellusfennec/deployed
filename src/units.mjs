import { execFile, spawn } from 'node:child_process';
import { closeSync, openSync, readSync, statSync, watch } from 'node:fs';
import { promisify } from 'node:util';
import { systemctlShow } from './monitor.mjs';

const execFileAsync = promisify(execFile);

/** Merge project-level units and global monitor.units into a deduplicated list. */
export function resolveUnits(config, projectId = null) {
  const project = projectId ? config.projects.find((p) => p.id === projectId) : config.projects[0];
  const seen = new Set();
  const out = [];
  const pushUnit = (u, scope) => {
    if (!u || seen.has(u.id)) return;
    seen.add(u.id);
    out.push({ ...u, scope });
  };
  for (const u of project?.units ?? []) pushUnit(u, 'project');
  if (project?.primaryUnit && !out.some((u) => u.id === project.primaryUnit || u.unit === project.primaryUnit)) {
    const unit = project.primaryUnit.endsWith('.service') ? project.primaryUnit : `${project.primaryUnit}.service`;
    const id = project.primaryUnit.endsWith('.service') ? project.primaryUnit.slice(0, -8) : project.primaryUnit;
    pushUnit({ id, label: id, unit, allowControl: false }, 'project');
  }
  for (const u of config.monitor?.units ?? []) pushUnit(u, 'global');
  return out;
}

/** Merge project-level logs and global monitor.logs. */
export function resolveLogs(config, projectId = null) {
  const project = projectId ? config.projects.find((p) => p.id === projectId) : config.projects[0];
  const out = {};
  for (const [k, v] of Object.entries(config.monitor?.logs ?? {})) out[k] = { ...v, scope: 'global' };
  for (const [k, v] of Object.entries(project?.logs ?? {})) out[k] = { ...v, scope: 'project' };
  return out;
}

/** Read systemd unit status (active, sub, restarts, uptime). */
export async function getUnitStatus(unit) {
  const p = await systemctlShow(unit);
  if (!p) return { error: 'systemctl unavailable' };
  const out = {
    active: p.ActiveState || '',
    sub: p.SubState || '',
  };
  if (/^\d+$/u.test(p.NRestarts || '')) out.restarts = Number(p.NRestarts);
  if (/^\d+$/u.test(p.MainPID || '') && Number(p.MainPID) > 0) out.pid = Number(p.MainPID);
  if (/^\d+$/u.test(p.MemoryCurrent || '') && Number(p.MemoryCurrent) > 0 && Number(p.MemoryCurrent) < 1e15) {
    out.memoryBytes = Number(p.MemoryCurrent);
  }
  if (/^\d+$/u.test(p.ActiveEnterTimestampMonotonic || '') && Number(p.ActiveEnterTimestampMonotonic) > 0) {
    try {
      const uptimeSec = Math.max(0, Math.round(process.uptime() ? 0 : 0));
      void uptimeSec;
      const monoMicro = Number(p.ActiveEnterTimestampMonotonic);
      // /proc/uptime gives host monotonic seconds on Linux
      const procUp = await import('node:fs/promises').then((fs) => fs.readFile('/proc/uptime', 'utf8')).catch(() => null);
      if (procUp) {
        const hostUp = parseFloat(procUp.split(/\s+/u)[0]);
        if (Number.isFinite(hostUp)) out.uptime = Math.max(0, Math.round(hostUp - monoMicro / 1e6));
      }
    } catch {
      /* ignore */
    }
  }
  return out;
}

/** Read recent journalctl lines for a systemd unit. */
export async function getUnitJournal(unit, { lines = 1000, timezone = 'local' } = {}) {
  const n = Math.min(Math.max(1, Number(lines) || 1000), 5000);
  const env = { ...process.env };
  if (timezone && timezone !== 'local') env.TZ = timezone;
  try {
    const { stdout, stderr } = await execFileAsync('journalctl', ['-u', unit, '-n', String(n), '--no-pager'], {
      env,
      timeout: 8000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    return stdout || stderr || '';
  } catch (err) {
    return err.stdout || err.stderr || `journalctl failed: ${err.message}`;
  }
}

/** Start, stop or restart a systemd unit when allowControl is true. */
export async function controlUnit(unitSpec, action) {
  if (!['start', 'stop', 'restart'].includes(action)) {
    throw new Error(`invalid action "${action}"`);
  }
  if (!unitSpec?.allowControl) {
    throw new Error(`control disabled for unit "${unitSpec?.id || 'unknown'}"`);
  }
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  const cmd = isRoot ? 'systemctl' : 'sudo';
  const args = isRoot ? [action, unitSpec.unit] : ['-n', 'systemctl', action, unitSpec.unit];
  const { stdout, stderr } = await execFileAsync(cmd, args, { timeout: 30_000, windowsHide: true });
  return { ok: true, output: (stdout || stderr || '').trim() };
}

/** Safely read the tail of a whitelisted log file. */
export function readLogFile(filePath, maxBytes = 512 * 1024) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const size = statSync(filePath).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8');
  } catch (err) {
    return `cannot read file: ${err.code || err.message}`;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/** Stream live journalctl -f output for a systemd unit. Returns { close() }. */
export function streamUnitJournal(unit, { lines = 100, timezone = 'local', onLine, onError, onClose } = {}) {
  const n = Math.min(Math.max(1, Number(lines) || 100), 1000);
  const env = { ...process.env };
  if (timezone && timezone !== 'local') env.TZ = timezone;
  let closed = false;
  let child = null;
  const makeSplitter = () => {
    let rest = '';
    return (chunk) => {
      const parts = (rest + chunk.toString('utf8')).split(/\r?\n/u);
      rest = parts.pop() ?? '';
      for (const line of parts) onLine?.(line);
    };
  };
  try {
    child = spawn('journalctl', ['-u', unit, '-f', '-n', String(n), '--no-pager'], {
      env,
      windowsHide: true,
    });
    const outSplit = makeSplitter();
    const errSplit = makeSplitter();
    child.stdout?.on('data', outSplit);
    child.stderr?.on('data', errSplit);
    child.on('error', (err) => {
      if (!closed) onError?.(err.message || 'journalctl unavailable');
    });
    child.on('close', (code) => {
      if (!closed) onClose?.(code);
    });
  } catch (err) {
    onError?.(err.message || 'journalctl unavailable');
  }
  return {
    close() {
      closed = true;
      if (child && !child.killed) {
        try {
          child.kill('SIGTERM');
        } catch {
          /* ignore */
        }
      }
    },
  };
}

/** Stream appended chunks from a whitelisted log file (handles truncation/rotation). Returns { close() }. */
export function streamLogFile(filePath, { initialBytes = 64 * 1024, onChunk, onError } = {}) {
  let offset = 0;
  let closed = false;
  let watcher = null;
  let timer = null;

  const readNew = () => {
    if (closed) return;
    let fd;
    try {
      const size = statSync(filePath).size;
      if (size < offset) offset = 0; // truncated / rotated
      if (size === offset) return;
      const toRead = Math.min(size - offset, 256 * 1024);
      fd = openSync(filePath, 'r');
      const buf = Buffer.alloc(toRead);
      readSync(fd, buf, 0, toRead, offset);
      offset += toRead;
      onChunk?.(buf.toString('utf8'));
    } catch (err) {
      if (offset === 0) onError?.(`cannot read file: ${err.code || err.message}`);
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
  };

  try {
    const size = statSync(filePath).size;
    offset = Math.max(0, size - initialBytes);
    readNew();
  } catch (err) {
    onError?.(`cannot read file: ${err.code || err.message}`);
  }

  try {
    watcher = watch(filePath, () => readNew());
    watcher.on('error', () => {});
  } catch {
    /* rely on polling fallback */
  }
  timer = setInterval(readNew, 1000);
  timer.unref?.();

  return {
    close() {
      closed = true;
      clearInterval(timer);
      try {
        watcher?.close();
      } catch {
        /* ignore */
      }
    },
  };
}
