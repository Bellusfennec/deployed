import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cleanLine, LineSplitter } from './redact.mjs';

const KILL_GRACE_MS = 5_000;

function killTree(child) {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    return;
  }
  setTimeout(() => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }, KILL_GRACE_MS).unref();
}

/**
 * Runs one shell command, handing every output line (colours removed) to `onLine`.
 * Resolves with the outcome; it never rejects, so a pipeline can decide what a failure means.
 */
export function runCommand({ command, cwd, env, timeoutMs, signal, onLine }) {
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      env,
      shell: true,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let timedOut = false;
    let cancelled = false;
    const lines = [new LineSplitter((l) => onLine(cleanLine(l))), new LineSplitter((l) => onLine(cleanLine(l)))];
    child.stdout.setEncoding('utf8').on('data', (c) => lines[0].push(c));
    child.stderr.setEncoding('utf8').on('data', (c) => lines[1].push(c));
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    const onAbort = () => {
      cancelled = true;
      killTree(child);
    };
    if (signal?.aborted) onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    let done = false;
    const finish = (code, sig, spawnError) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      lines.forEach((l) => l.end());
      if (spawnError) {
        if (spawnError.code === 'ENOENT' && cwd && !existsSync(cwd)) {
          onLine(`could not start: working directory does not exist: ${cwd}`);
        } else {
          onLine(`could not start: ${spawnError.message}${cwd ? ` (cwd: ${cwd})` : ''}`);
        }
      }
      resolve({ code: code ?? (spawnError ? 127 : null), signal: sig, timedOut, cancelled });
    };
    child.on('error', (error) => finish(null, null, error));
    child.on('close', (code, sig) => finish(code, sig));
  });
}
