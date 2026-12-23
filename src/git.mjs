import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { diagnosePathAccess, probePath } from './doctor.mjs';

const run = promisify(execFile);
const SHA = /^[0-9a-f]{40}$/u;
const REF_RE = /^[A-Za-z0-9._/-]{1,120}$/u;

/** Validates a git ref (branch, tag, or commit SHA) so it cannot be interpreted as a git option. */
export function isValidRef(ref) {
  if (typeof ref !== 'string') return false;
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('-') || trimmed.includes('..') || trimmed.includes('@{')) return false;
  return REF_RE.test(trimmed);
}

/** Resolves a tag, branch, or full SHA on the remote to a 40-char commit SHA. */
export async function resolveRemoteRef(project, ref) {
  const target = String(ref ?? '').trim();
  if (!isValidRef(target)) throw new Error(`invalid git ref "${target}"`);
  if (SHA.test(target)) return target;
  const out = await git(
    project,
    ['ls-remote', project.repo, `refs/tags/${target}`, `refs/tags/${target}^{}`, `refs/heads/${target}`, target],
    { timeoutMs: 30_000 },
  );
  const rows = [];
  for (const line of out.split(/\r?\n/u)) {
    const [sha, name] = line.trim().split(/\s+/u);
    if (SHA.test(sha ?? '') && name) rows.push({ sha, name });
  }
  const peeled = rows.find((r) => r.name === `refs/tags/${target}^{}`);
  if (peeled) return peeled.sha;
  const exactTag = rows.find((r) => r.name === `refs/tags/${target}`);
  if (exactTag) return exactTag.sha;
  const exactBranch = rows.find((r) => r.name === `refs/heads/${target}`);
  if (exactBranch) return exactBranch.sha;
  if (rows.length > 0) return rows[0].sha;
  throw new Error(`ref "${target}" not found in ${project.repo}`);
}

/** Lists remote tags, branches, and recent local commits for targeted deploy picker. */
export async function listRefs(project, { mirrorDir = null } = {}) {
  const tags = [];
  const branches = [];
  try {
    const out = await git(project, ['ls-remote', '--tags', '--heads', '--refs', project.repo], { timeoutMs: 15_000 });
    for (const line of out.split(/\r?\n/u)) {
      const [sha, name] = line.trim().split(/\s+/u);
      if (!SHA.test(sha ?? '') || !name) continue;
      if (name.startsWith('refs/tags/')) {
        tags.push({ name: name.slice('refs/tags/'.length), sha });
      } else if (name.startsWith('refs/heads/')) {
        branches.push({ name: name.slice('refs/heads/'.length), sha });
      }
    }
    tags.sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true, sensitivity: 'base' }));
    branches.sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    /* still return local commits if available */
  }
  const commits = [];
  try {
    const gitDir =
      project.strategy === 'command' && project.workdir && (await exists(join(project.workdir, '.git')))
        ? join(project.workdir, '.git')
        : mirrorDir && (await exists(join(mirrorDir, 'HEAD')))
          ? mirrorDir
          : null;
    if (gitDir) {
      const logOut = await git(
        project,
        ['--git-dir', gitDir, 'log', '-n', '20', '--format=%H%x1f%h%x1f%aN%x1f%aI%x1f%s'],
        { timeoutMs: 10_000 },
      );
      for (const line of logOut.split(/\r?\n/u)) {
        const parts = line.split('\u001f');
        if (parts.length === 5) {
          commits.push({ sha: parts[0], short: parts[1], author: parts[2], date: parts[3], subject: parts[4] });
        }
      }
    }
  } catch {
    /* ignore */
  }
  return { tags: tags.slice(0, 30), branches: branches.slice(0, 30), commits };
}

/** The ssh command that uses the project's deploy key; steps get it too, so their own git calls work. */
export function sshCommand(project) {
  if (!project.sshKey) return undefined;
  return `ssh -i "${project.sshKey}" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new`;
}

export function gitEnv(project) {
  // Only the transports a deploy needs: a repository (or a submodule it names) cannot ask git to run a helper program.
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', GIT_ALLOW_PROTOCOL: 'file:git:http:https:ssh' };
  const ssh = sshCommand(project);
  if (ssh) env.GIT_SSH_COMMAND = ssh;
  return env;
}

/** Runs git; a failure carries git's own words (stderr), not Node's wrapper. */
export async function git(project, args, { cwd, timeoutMs = 120_000 } = {}) {
  try {
    const { stdout } = await run('git', ['-c', 'safe.directory=*', ...args], {
      cwd,
      env: gitEnv(project),
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    return stdout.trim();
  } catch (error) {
    const detail = String(error.stderr || error.message).trim().split('\n').slice(-3).join(' | ');
    const hint = /permission denied|could not lock|dubious ownership/iu.test(detail)
      ? ' (run "sudo deployed doctor --fix")'
      : '';
    throw new Error(`git ${args[0]} failed: ${detail}${hint}`);
  }
}

/** The commit a branch points to on the remote, without downloading anything. */
export async function remoteHead(project) {
  const out = await git(project, ['ls-remote', project.repo, `refs/heads/${project.branch}`], {
    timeoutMs: 30_000,
  });
  const sha = out.split(/\s+/u)[0];
  if (!SHA.test(sha ?? '')) throw new Error(`branch "${project.branch}" not found in ${project.repo}`);
  return sha;
}

const exists = (path) => access(path).then(() => true, () => false);

/** A bare copy of the branch on this machine; releases are cloned from it, so each fetch is small. */
export async function updateMirror(project, mirrorDir, targetSha = null) {
  if (!(await exists(join(mirrorDir, 'HEAD')))) {
    await git(project, ['init', '--bare', '--quiet', mirrorDir]);
    await git(project, ['--git-dir', mirrorDir, 'remote', 'add', 'origin', project.repo]);
  }
  await git(project, ['--git-dir', mirrorDir, 'remote', 'set-url', 'origin', project.repo]);
  const ref = `+refs/heads/${project.branch}:refs/heads/${project.branch}`;
  await git(project, ['--git-dir', mirrorDir, 'fetch', '--quiet', '--prune', 'origin', ref], {
    timeoutMs: 600_000,
  });
  if (targetSha) {
    try {
      await git(project, ['--git-dir', mirrorDir, 'cat-file', '-e', `${targetSha}^{commit}`]);
    } catch {
      await git(project, ['--git-dir', mirrorDir, 'fetch', '--quiet', '--tags', 'origin'], { timeoutMs: 600_000 }).catch(() => {});
      await git(project, ['--git-dir', mirrorDir, 'fetch', '--quiet', 'origin', targetSha], { timeoutMs: 600_000 }).catch(() => {});
    }
    return targetSha;
  }
  return git(project, ['--git-dir', mirrorDir, 'rev-parse', `refs/heads/${project.branch}`]);
}

export async function commitInfo(project, gitDir, sha) {
  const out = await git(project, ['--git-dir', gitDir, 'log', '-1', '--format=%H%x1f%s%x1f%an%x1f%aI', sha]);
  const [full, subject, author, date] = out.split('\u001f');
  return { sha: full, subject, author, date };
}

/** Commit list and diff summary between two SHAs (excluding lock files); never throws. */
export async function commitRangeStats(project, gitDir, fromSha, toSha) {
  if (!fromSha || !toSha || fromSha === toSha) return null;
  try {
    const rng = `${fromSha}..${toSha}`;
    const logOut = await git(project, [
      '--git-dir',
      gitDir,
      'log',
      '-n',
      '50',
      '--no-merges',
      '--format=%h%x1f%aN%x1f%s',
      rng,
    ]);
    const commits = [];
    for (const line of logOut.split(/\r?\n/u)) {
      if (!line) continue;
      const parts = line.split('\u001f');
      if (parts.length === 3) commits.push({ h: parts[0], author: parts[1], subject: parts[2] });
    }
    const countRaw = await git(project, ['--git-dir', gitDir, 'rev-list', '--count', '--no-merges', rng]);
    const statOut = await git(project, [
      '--git-dir',
      gitDir,
      'diff',
      '--shortstat',
      fromSha,
      toSha,
      '--',
      '.',
      ':!*.lock',
      ':!*package-lock.json',
      ':!*pnpm-lock.yaml',
    ]);
    const nums = {};
    for (const [, n, kind] of statOut.matchAll(/(\d+) (file|insertion|deletion)/gu)) {
      nums[kind] = Number(n);
    }
    const authors = [...new Set(commits.map((c) => c.author).filter(Boolean))];
    const count = /^\d+$/u.test(countRaw) ? Number(countRaw) : commits.length;
    return {
      count,
      author: commits[0]?.author ?? '',
      subject: commits[0]?.subject ?? '',
      authors,
      commits,
      files: nums.file ?? 0,
      ins: nums.insertion ?? 0,
      del: nums.deletion ?? 0,
    };
  } catch {
    return null;
  }
}

/** Current HEAD SHA in a persistent workdir, or null if not cloned yet. */
export async function currentHead(project, dir = project.workdir) {
  if (!(await exists(join(dir, '.git')))) return null;
  try {
    const sha = await git(project, ['rev-parse', 'HEAD'], { cwd: dir });
    return SHA.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/** A working copy of one commit in its own folder. */
export async function checkoutRelease(project, mirrorDir, dir, sha) {
  await git(project, ['clone', '--quiet', '--no-checkout', mirrorDir, dir]);
  await git(project, ['checkout', '--quiet', '--detach', sha], { cwd: dir });
  if (project.submodules && (await exists(join(dir, '.gitmodules')))) {
    await git(project, ['submodule', 'update', '--init', '--recursive', '--quiet'], {
      cwd: dir,
      timeoutMs: 600_000,
    });
  }
}

/** Command strategy: one persistent clone, moved to the commit (cloned on first use). */
export async function syncWorkdir(project, sha) {
  const dir = project.workdir;
  const gitDirState = await probePath(join(dir, '.git'));
  if (gitDirState === 'denied') {
    const diag = await diagnosePathAccess(dir, { needWrite: true });
    throw new Error(diag.message);
  }
  if (gitDirState === 'missing') {
    const diag = await diagnosePathAccess(dir, { needWrite: true });
    if (!diag.ok) throw new Error(diag.message);
    await git(project, ['clone', '--quiet', project.repo, dir], { timeoutMs: 600_000 });
  }
  let currentUrl = null;
  try {
    currentUrl = await git(project, ['remote', 'get-url', 'origin'], { cwd: dir });
  } catch {
    /* origin may not exist yet */
  }
  if (currentUrl !== project.repo) {
    await git(project, ['remote', 'set-url', 'origin', project.repo], { cwd: dir });
  }
  await git(project, ['fetch', '--quiet', 'origin', project.branch], { cwd: dir, timeoutMs: 600_000 });
  if (sha) {
    try {
      await git(project, ['cat-file', '-e', `${sha}^{commit}`], { cwd: dir });
    } catch {
      await git(project, ['fetch', '--quiet', '--tags', 'origin'], { cwd: dir, timeoutMs: 600_000 }).catch(() => {});
      await git(project, ['fetch', '--quiet', 'origin', sha], { cwd: dir, timeoutMs: 600_000 }).catch(() => {});
    }
  }
  const target = sha ?? (await git(project, ['rev-parse', 'FETCH_HEAD'], { cwd: dir }));
  await git(project, ['checkout', '--quiet', '--force', '-B', project.branch, target], { cwd: dir });
  if (project.submodules) {
    await git(project, ['submodule', 'update', '--init', '--recursive', '--quiet'], {
      cwd: dir,
      timeoutMs: 600_000,
    });
  }
  return target;
}

/**
 * Read-only preview of pending commits between `fromSha` and `toSha` without touching any working tree.
 * Never throws: returns null on failure.
 */
export async function previewPending(project, { mirrorDir, fromSha, toSha }) {
  if (!fromSha || !toSha || fromSha === toSha) return null;
  try {
    if (project.strategy === 'command' && project.workdir && (await exists(join(project.workdir, '.git')))) {
      await git(project, ['fetch', '--quiet', 'origin', project.branch], { cwd: project.workdir, timeoutMs: 30_000 });
      return await commitRangeStats(project, join(project.workdir, '.git'), fromSha, toSha);
    }
    if (project.strategy === 'releases' && mirrorDir && (await exists(join(mirrorDir, 'HEAD')))) {
      await updateMirror(project, mirrorDir);
      return await commitRangeStats(project, mirrorDir, fromSha, toSha);
    }
    return null;
  } catch {
    return null;
  }
}

/** A link to the commit page for the common hosts; null when the host is not recognised. */
export function commitUrl(repo, sha) {
  const m = /^(?:https?:\/\/(?:[^@/]+@)?|git@|ssh:\/\/git@)([^/:]+)[/:](.+?)(?:\.git)?\/?$/u.exec(repo);
  if (!m) return null;
  const [, host, path] = m;
  if (host === 'github.com') return `https://github.com/${path}/commit/${sha}`;
  if (/gitlab/u.test(host)) return `https://${host}/${path}/-/commit/${sha}`;
  return null;
}
