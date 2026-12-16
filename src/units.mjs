import { execFile } from 'node:child_process';
import { openSync, readSync, statSync, closeSync } from 'node:fs';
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
