import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function collectFiles(root) {
  const files = [];
  for (const dir of ['bin', 'src', 'web']) {
    const fullDir = join(root, dir);
    try {
      for (const name of readdirSync(fullDir).sort()) {
        if (name.endsWith('.mjs') || name.endsWith('.js') || name.endsWith('.html') || name.endsWith('.css')) {
          files.push(join(fullDir, name));
        }
      }
    } catch {
      /* ignore */
    }
  }
  return files;
}

export function computeCodeSha(root) {
  const hash = createHash('sha1');
  for (const file of collectFiles(root)) {
    try {
      hash.update(file);
      hash.update(readFileSync(file));
    } catch {
      /* ignore */
    }
  }
  return hash.digest('hex').slice(0, 12);
}

export async function getCodeVersion(root) {
  let base = '1.0';
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const m = /^(\d+\.\d+)/u.exec(pkg.version || '');
    if (m) base = m[1];
  } catch {
    /* default 1.0 */
  }
  try {
    const [{ stdout: count }, { stdout: short }] = await Promise.all([
      execFileAsync('git', ['-c', 'safe.directory=*', '-C', root, 'rev-list', '--count', 'HEAD'], { timeout: 5000, windowsHide: true }),
      execFileAsync('git', ['-c', 'safe.directory=*', '-C', root, 'log', '-1', '--format=%h'], { timeout: 5000, windowsHide: true }),
    ]);
    const c = count.trim();
    if (/^\d+$/u.test(c)) return { version: `${base}.${c}`, hash: short.trim() };
  } catch {
    /* fallback to package.json */
  }
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    return { version: pkg.version || 'dev', hash: '' };
  } catch {
    return { version: 'dev', hash: '' };
  }
}

export async function syntaxCheckAll(root) {
  const mjsFiles = collectFiles(root).filter((f) => f.endsWith('.mjs'));
  for (const file of mjsFiles) {
    await execFileAsync(process.execPath, ['--check', file], { timeout: 5000, windowsHide: true });
  }
}

export class CodeWatcher {
  #root;
  #running;
  #diskCache = { at: 0, value: null };
  #timer = null;
  #seenMtimes = new Map();
  #stopped = false;
  #pendingRestart = false;

  constructor(root) {
    this.#root = root;
    this.#running = {
      version: 'dev',
      hash: '',
      pid: process.pid,
      started: Math.floor(Date.now() / 1000),
      sha: computeCodeSha(root),
    };
  }

  async init() {
    const v = await getCodeVersion(this.#root);
    this.#running.version = v.version;
    this.#running.hash = v.hash;
    this.#diskCache = { at: Date.now(), value: v };
    for (const f of collectFiles(this.#root)) {
      try {
        this.#seenMtimes.set(f, statSync(f).mtimeMs);
      } catch {
        /* ignore */
      }
    }
  }

  async getStatus() {
    if (Date.now() - this.#diskCache.at > 10_000 || !this.#diskCache.value) {
      this.#diskCache = { at: Date.now(), value: await getCodeVersion(this.#root) };
    }
    const diskSha = computeCodeSha(this.#root);
    const stale = diskSha !== this.#running.sha;
    return {
      running: { ...this.#running },
      disk: { ...this.#diskCache.value, sha: diskSha },
      stale,
    };
  }

  startWatching({ enabled = true, scheduler, onRestart, log = () => {} }) {
    this.#stopped = false;
    if (!enabled) return;
    clearInterval(this.#timer);
    this.#timer = setInterval(() => {
      this.#tick({ scheduler, onRestart, log }).catch((err) => log(`code-watcher error: ${err.message}`));
    }, 5000);
    this.#timer.unref?.();
  }

  stop() {
    this.#stopped = true;
    clearInterval(this.#timer);
    this.#timer = null;
  }

  async #tick({ scheduler, onRestart, log }) {
    if (this.#stopped) return;
    if (this.#pendingRestart) {
      if (!scheduler.isBusy()) {
        this.stop();
        await onRestart();
      }
      return;
    }
    let changed = false;
    for (const f of collectFiles(this.#root)) {
      try {
        const m = statSync(f).mtimeMs;
        if (this.#seenMtimes.get(f) !== m) {
          changed = true;
          break;
        }
      } catch {
        /* ignore */
      }
    }
    if (!changed) return;
    await new Promise((r) => setTimeout(r, 1000));
    try {
      await syntaxCheckAll(this.#root);
    } catch (err) {
      log(`auto-reload skipped, syntax error: ${err.message}`);
      return;
    }
    for (const f of collectFiles(this.#root)) {
      try {
        this.#seenMtimes.set(f, statSync(f).mtimeMs);
      } catch {
        /* ignore */
      }
    }
    log('code changed on disk, scheduling restart between deploys');
    if (!scheduler.isBusy()) {
      this.stop();
      await onRestart();
    } else {
      this.#pendingRestart = true;
    }
  }

  async selfUpdate({ scheduler, onRestart, log = () => {} }) {
    const before = await getCodeVersion(this.#root);
    const git = (...args) =>
      execFileAsync('git', ['-c', `safe.directory=${this.#root}`, '-C', this.#root, ...args], {
        timeout: 60_000,
        windowsHide: true,
      });

    let outText = '';
    try {
      const { stdout, stderr } = await git('pull', '--ff-only');
      outText = (stdout || stderr || '').trim();
    } catch (err) {
      const msg = `${err.stderr || ''}\n${err.message || ''}`;
      if (!/Not possible to fast-forward|divergent branches|unrelated histories/iu.test(msg)) throw err;
      const { stdout: dirty } = await git('status', '--porcelain');
      if (dirty.trim()) throw new Error('Local changes in install directory prevent automatic update');
      await git('fetch', 'origin');
      try {
        const { stdout, stderr } = await git('reset', '--hard', '@{u}');
        outText = (stdout || stderr || '').trim();
      } catch {
        const { stdout, stderr } = await git('reset', '--hard', 'origin/main');
        outText = (stdout || stderr || '').trim();
      }
    }

    await syntaxCheckAll(this.#root);
    const after = await getCodeVersion(this.#root);
    const updated = before.hash !== after.hash || computeCodeSha(this.#root) !== this.#running.sha;
    if (updated) {
      log(`self-update: ${before.version} (${before.hash}) -> ${after.version} (${after.hash})`);
      setTimeout(async () => {
        if (!scheduler.isBusy()) await onRestart();
        else this.#pendingRestart = true;
      }, 300);
    }
    return { updated, before, after, message: outText || (updated ? 'updated' : 'already up to date') };
  }
}
