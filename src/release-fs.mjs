import { access, mkdir, readdir, readlink, rename, rm, symlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const RELEASE_NAME = /^\d{8}-\d{6}-[0-9a-f]{7}$/u;

/** A sortable folder name: the time, then the commit it was built from. */
export function releaseId(sha, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/gu, '').replace(/\.\d+Z$/u, '').replace('T', '-');
  return `${stamp}-${sha.slice(0, 7)}`;
}

export const releasesDir = (project) => join(project.release.dir, 'releases');
export const releaseDir = (project, id) => join(releasesDir(project), id);
export const linkPath = (project) => join(project.release.dir, project.release.link);

export const exists = (path) => access(path).then(() => true, () => false);

/** The folder `current` points at, or null when there is no link yet. */
export async function currentRelease(project) {
  const link = linkPath(project);
  try {
    const target = await readlink(link);
    return isAbsolute(target) ? target : resolve(dirname(link), target);
  } catch {
    return null;
  }
}

/** Points the link at a folder in one step: a new link is made beside it and renamed over it. */
export async function switchLink(link, targetDir) {
  const tmp = `${link}.new-${process.pid}`;
  await rm(tmp, { recursive: true, force: true });
  await symlink(targetDir, tmp, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    await rename(tmp, link);
  } catch (error) {
    // Windows will not rename over an existing junction; the gap is a few milliseconds there.
    if (process.platform !== 'win32') throw error;
    await rm(link, { recursive: true, force: true });
    await rename(tmp, link);
  }
}

export async function ensureReleasesDir(project) {
  await mkdir(releasesDir(project), { recursive: true });
}

/** Names to delete so that the newest `keep` remain; the protected ones always stay. */
export function releasesToRemove(names, keep, protectedNames = []) {
  const sorted = names.filter((n) => RELEASE_NAME.test(n)).sort().reverse();
  const safe = new Set(protectedNames);
  return sorted.slice(keep).filter((name) => !safe.has(name));
}

export async function removeOldReleases(project, protectedDirs) {
  const protectedNames = protectedDirs.filter(Boolean).map((d) => d.split(/[\\/]/u).pop());
  const names = await readdir(releasesDir(project));
  const gone = releasesToRemove(names, project.release.keep, protectedNames);
  for (const name of gone) await rm(releaseDir(project, name), { recursive: true, force: true });
  return gone;
}
