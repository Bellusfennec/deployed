import { readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseEnvFile } from './config.mjs';
import { checkoutRelease, commitInfo, commitRangeStats, currentHead, git, resolveRemoteRef, sshCommand, syncWorkdir, updateMirror } from './git.mjs';
import { waitHealthy } from './health.mjs';
import { autoConnectNginx, disableMaintenance, enableMaintenance, getMaintenanceStatus } from './maintenance.mjs';
import { secretValues } from './redact.mjs';
import {
  currentRelease,
  ensureReleasesDir,
  exists,
  linkPath,
  releaseDir,
  releaseId,
  removeOldReleases,
  switchLink,
} from './release-fs.mjs';
import { runCommand } from './runner.mjs';
import { getUnitJournal, getUnitStatus } from './units.mjs';

export class StepFailure extends Error {
  constructor(message, exitCode = null) {
    super(message);
    this.exitCode = exitCode;
  }
}
export class Cancelled extends Error {
  constructor() {
    super('cancelled');
  }
}

/** The environment steps run in, and the values the log must hide. */
export async function buildEnv(project) {
  let fileEnv = {};
  if (project.envFile) {
    try {
      fileEnv = parseEnvFile(await readFile(project.envFile, 'utf8'));
    } catch (error) {
      throw new StepFailure(`cannot read envFile ${project.envFile}: ${error.code ?? error.message}`);
    }
  }
  const inherited = { ...process.env };
  for (const key of Object.keys(inherited)) if (key.startsWith('DEPLOYED_')) delete inherited[key];
  delete inherited.NODE_ENV;
  const ssh = sshCommand(project);
  return {
    env: {
      ...inherited,
      ...(ssh ? { GIT_SSH_COMMAND: ssh } : {}),
      ...fileEnv,
      ...project.env,
      CI: 'true',
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      DEPLOY_PROJECT: project.id,
      DEPLOY_BRANCH: project.branch,
    },
    secrets: secretValues({ ...fileEnv, ...project.env }),
  };
}

const named = (key, name) => ({ key, name });

/** The steps a run will go through, known before it starts so the page can show the whole road. */
export function planSteps(project, kind, { action = null } = {}) {
  const user = (list) => (list ?? []).map((s) => ({ key: null, name: s.name }));
  const tail = project.release.health ? [named('health', 'Health check')] : [];
  if (kind === 'action') {
    return [named('action', action?.label || action?.id || 'Action')];
  }
  if (kind === 'rollback') {
    if (project.strategy === 'command') return user(project.rollbackSteps);
    return [
      named('switch', 'Switch'),
      ...(project.release.restart ? [named('restart', 'Restart')] : []),
      ...tail,
    ];
  }
  if (project.strategy === 'command') {
    return [named('update', 'Update'), ...user(project.preDeploy), ...user(project.steps), ...user(project.postDeploy), ...tail];
  }
  return [
    named('fetch', 'Fetch'),
    named('checkout', 'Check out'),
    ...user(project.preDeploy),
    ...user(project.steps),
    ...user(project.postDeploy),
    named('switch', 'Switch'),
    ...(project.release.restart ? [named('restart', 'Restart')] : []),
    ...tail,
  ];
}

class Execution {
  constructor({ run, project, store, signal, env, previousSha = null, skipSteps = [], fromStep = 0, action = null, targetRef = null, lang = 'en' }) {
    Object.assign(this, { run, project, store, signal, env, previousSha, action, targetRef, lang });
    this.skipSteps = new Set((skipSteps ?? []).map(String));
    this.fromStep = Number.isInteger(fromStep) && fromStep > 0 ? fromStep : 0;
    this.cursor = 0;
    this.base = null;
    this.release = null;
    this.softFailedSteps = [];
    this.maintenanceEntered = false;
    this.wasManualMaintenance = false;
  }

  async enterMaintenance(projectDir) {
    if (!this.project.maintenance?.enabled || this.maintenanceEntered || this.wasManualMaintenance) return;
    try {
      const current = await getMaintenanceStatus(this.project);
      if (current.active && current.reason === 'manual') {
        this.wasManualMaintenance = true;
        this.run.log('maintenance mode already enabled manually; keeping it active');
        return;
      }
      await enableMaintenance(this.project, {
        reason: 'deploy',
        projectDir,
        lang: this.lang,
        dataDir: this.store?.dir ?? null,
        log: (line) => this.run.log(line),
      });
      this.maintenanceEntered = true;
      this.run.log(`maintenance mode enabled (${this.project.maintenance.when})`);
      await autoConnectNginx(this.project, { dataDir: this.store?.dir ?? null, log: (line) => this.run.log(line) });
    } catch (error) {
      this.run.log(`warning: failed to enable maintenance mode: ${error.message}`);
    }
  }

  async refreshMaintenanceHtml(projectDir) {
    if (!this.maintenanceEntered || !this.project.maintenance?.htmlFile) return;
    try {
      await enableMaintenance(this.project, {
        reason: 'deploy',
        projectDir,
        lang: this.lang,
        dataDir: this.store?.dir ?? null,
        log: (line) => this.run.log(line),
      });
    } catch (error) {
      this.run.log(`warning: failed to refresh maintenance html: ${error.message}`);
    }
  }

  async leaveMaintenance({ failed = false, rolledBack = false, cancelled = false } = {}) {
    if (!this.maintenanceEntered || this.wasManualMaintenance) return;
    if (failed && !cancelled && !rolledBack && this.project.maintenance?.keepOnFail) {
      this.run.log('maintenance mode kept active (keepOnFail is enabled)');
      return;
    }
    try {
      await disableMaintenance(this.project);
      this.run.log('maintenance mode disabled');
    } catch (error) {
      this.run.log(`warning: failed to disable maintenance mode: ${error.message}`);
    }
  }

  checkCancel() {
    if (this.signal.aborted) throw new Cancelled();
  }

  /** Runs the next planned step, recording its start, end and outcome. */
  async step(fn, { softFailName = null } = {}) {
    this.checkCancel();
    const index = this.cursor++;
    await this.run.stepStarted(index);
    try {
      const exitCode = await fn();
      if (softFailName && exitCode !== 0 && exitCode !== undefined && exitCode !== null) {
        this.softFailedSteps.push(softFailName);
        await this.run.stepFinished(index, 'failed', exitCode);
      } else {
        await this.run.stepFinished(index, 'success', exitCode ?? null);
      }
    } catch (error) {
      const status = error instanceof Cancelled ? 'cancelled' : 'failed';
      await this.run.stepFinished(index, status, error.exitCode ?? null);
      throw error;
    }
  }

  async command(command, { cwd, timeoutSec, continueOnError = false }) {
    this.checkCancel();
    const result = await runCommand({
      command,
      cwd: cwd ?? this.base,
      env: this.env,
      timeoutMs: timeoutSec * 1000,
      signal: this.signal,
      onLine: (line) => this.run.log(line),
    });
    if (result.cancelled) throw new Cancelled();
    if (result.timedOut) throw new StepFailure(`timed out after ${timeoutSec}s`);
    if (result.code !== 0 && !continueOnError) {
      throw new StepFailure(`exited with code ${result.code ?? result.signal}`, result.code);
    }
    return result.code;
  }

  userStep(step) {
    const nextIndex = this.cursor;
    if (this.skipSteps.has(step.name) || nextIndex < this.fromStep) {
      this.cursor += 1;
      const reason = nextIndex < this.fromStep ? 'skipped (retry from later step)' : 'skipped by user';
      return this.run.stepSkipped(nextIndex, reason);
    }
    return this.step(
      () => this.command(step.run, { ...step, cwd: step.cwd ? resolve(this.base, step.cwd) : undefined }),
      { softFailName: step.continueOnError ? step.name : null },
    );
  }

  setCommit(info) {
    this.env.DEPLOY_SHA = info.sha;
    return this.run.setCommit(info);
  }

  async health() {
    const outcome = await waitHealthy(this.project.release.health, {
      signal: this.signal,
      log: (line) => this.run.log(line),
    });
    await this.run.setHealthAttempts(outcome.attempts);
    if (outcome.cancelled) throw new Cancelled();
    if (!outcome.ok) {
      if (this.project.primaryUnit) {
        const rawUnit = this.project.primaryUnit.trim();
        const unit = rawUnit.endsWith('.service') ? rawUnit : `${rawUnit}.service`;
        try {
          const st = await getUnitStatus(unit);
          if (st && !st.error) {
            const restarts = st.restarts != null ? ` (restarts: ${st.restarts})` : '';
            this.run.log(`unit ${unit}: ${st.active}/${st.sub}${restarts}`);
          }
        } catch { /* ignore */ }
        try {
          const j = await getUnitJournal(unit, { lines: 15 });
          if (j && j.trim()) {
            this.run.log(`--- last ${unit} journal ---`);
            for (const line of j.trim().split(/\r?\n/u)) this.run.log(line);
          }
        } catch { /* ignore */ }
      }
      const err = new StepFailure(outcome.reason);
      err.isHealth = true;
      throw err;
    }
  }

  async restart(dir) {
    await this.command(this.project.release.restart, { cwd: dir, timeoutSec: 120 });
  }

  /** Points the link at `dir`, restarts and waits for health. */
  async activate(dir) {
    const { project } = this;
    if (project.maintenance?.enabled && project.maintenance.when === 'activate') {
      await this.enterMaintenance(dir);
    }
    await this.step(async () => {
      this.run.log(`${linkPath(project)} -> ${dir}`);
      await switchLink(linkPath(project), dir);
      this.switched = true;
    });
    if (project.release.restart) await this.step(() => this.restart(dir));
    if (project.release.health) {
      if (this.skipSteps.has('Health check')) {
        await this.run.stepSkipped(this.cursor++, 'skipped by user');
      } else {
        await this.step(() => this.health());
      }
    }
  }

  /** After a failed activation: put the old release back. Returns its folder, or null. */
  async goBack(previous) {
    const { project, run } = this;
    if (!previous) {
      run.log('no previous release to go back to');
      return null;
    }
    const index = run.addStep('Roll back', 'rollback');
    await run.stepStarted(index);
    try {
      await switchLink(linkPath(project), previous);
      if (project.release.restart) await this.command(project.release.restart, { cwd: previous, timeoutSec: 120 });
      await run.stepFinished(index, 'success');
      return previous;
    } catch (error) {
      run.log(`rolling back failed: ${error.message}`);
      await run.stepFinished(index, 'failed');
      return null;
    }
  }

  async deployReleases() {
    const { project, run, store } = this;
    await ensureReleasesDir(project);
    const previous = await currentRelease(project);
    if (project.maintenance?.enabled && project.maintenance.when === 'deploy') {
      await this.enterMaintenance(previous || project.release.dir);
    }
    let id;
    await this.step(async () => {
      const mirror = store.mirrorDir(project.id);
      let targetSha = null;
      if (this.targetRef) {
        targetSha = await resolveRemoteRef(project, this.targetRef);
        this.run.log(`target ref: ${this.targetRef} (${targetSha.slice(0, 7)})`);
      }
      const sha = await updateMirror(project, mirror, targetSha);
      const info = await commitInfo(project, mirror, sha);
      this.run.log(`${info.sha.slice(0, 7)} ${info.subject} (${info.author})`);
      await this.setCommit(info);
      const diff = await commitRangeStats(project, mirror, this.previousSha, sha);
      if (diff) await this.run.setDiff(diff);
      id = releaseId(info.sha);
    });
    this.base = releaseDir(project, id);
    try {
      await this.step(async () => {
        await checkoutRelease(project, store.mirrorDir(project.id), this.base, run.data.sha);
        this.env.DEPLOY_RELEASE_ID = id;
        this.env.DEPLOY_RELEASE_DIR = this.base;
        if (previous) this.env.DEPLOY_PREVIOUS_DIR = previous;
        run.data.release = { id, previous };
      });
      await this.refreshMaintenanceHtml(this.base);
      for (const step of project.preDeploy ?? []) await this.userStep(step);
      for (const step of project.steps) await this.userStep(step);
      for (const step of project.postDeploy ?? []) await this.userStep(step);
      await this.activate(this.base);
    } catch (error) {
      const restored = this.switched ? await this.goBack(previous) : null;
      if (restored || !this.switched) await rm(this.base, { recursive: true, force: true });
      error.rolledBackTo = restored;
      throw error;
    }
    const removed = await removeOldReleases(project, [this.base, previous]);
    if (removed.length > 0) run.log(`removed old releases: ${removed.join(', ')}`);
  }

  async deployCommand() {
    const { project, run } = this;
    this.base = project.workdir;
    if (project.maintenance?.enabled && project.maintenance.when === 'deploy') {
      await this.enterMaintenance(this.base);
    }
    const lastGoodSha = (await currentHead(project, this.base)) ?? this.previousSha;
    if (this.fromStep > 0 && lastGoodSha && (await exists(join(this.base, '.git')))) {
      await this.run.stepSkipped(this.cursor++, 'skipped (retry from later step)');
      try {
        const info = await commitInfo(project, join(this.base, '.git'), lastGoodSha);
        await this.setCommit(info);
      } catch {
        /* ignore if commit info unavailable */
      }
    } else {
      await this.step(async () => {
        let targetSha = null;
        if (this.targetRef) {
          targetSha = await resolveRemoteRef(project, this.targetRef);
          this.run.log(`target ref: ${this.targetRef} (${targetSha.slice(0, 7)})`);
        }
        const sha = await syncWorkdir(project, targetSha);
        const info = await commitInfo(project, join(this.base, '.git'), sha);
        this.run.log(`${info.sha.slice(0, 7)} ${info.subject} (${info.author})`);
        await this.setCommit(info);
        const diff = await commitRangeStats(project, join(this.base, '.git'), lastGoodSha, sha);
        if (diff) await this.run.setDiff(diff);
      });
    }
    try {
      for (const step of project.preDeploy ?? []) await this.userStep(step);
      const mainSteps = project.steps ?? [];
      for (let i = 0; i < mainSteps.length; i += 1) {
        if (
          project.maintenance?.enabled &&
          project.maintenance.when === 'activate' &&
          (project.postDeploy?.length ?? 0) === 0 &&
          i === mainSteps.length - 1
        ) {
          await this.enterMaintenance(this.base);
        }
        await this.userStep(mainSteps[i]);
      }
      if (project.maintenance?.enabled && project.maintenance.when === 'activate' && (project.postDeploy?.length ?? 0) > 0) {
        await this.enterMaintenance(this.base);
      }
      for (const step of project.postDeploy ?? []) await this.userStep(step);
      if (project.release.health) {
        if (project.maintenance?.enabled && project.maintenance.when === 'activate') {
          await this.enterMaintenance(this.base);
        }
        if (this.skipSteps.has('Health check')) {
          await this.run.stepSkipped(this.cursor++, 'skipped by user');
        } else {
          await this.step(() => this.health());
        }
      }
    } catch (error) {
      const shouldRollback =
        !(error instanceof Cancelled) &&
        lastGoodSha &&
        run.data.sha &&
        lastGoodSha !== run.data.sha &&
        (project.autoRollback === 'onStepFail' || (project.autoRollback === 'onHealthFail' && error.isHealth));
      if (shouldRollback) {
        const idx = run.addStep('Roll back', 'rollback');
        await run.stepStarted(idx);
        try {
          run.log(`rolling back workdir to ${lastGoodSha.slice(0, 7)}`);
          await git(project, ['checkout', '--quiet', '--force', '-B', project.branch, lastGoodSha], { cwd: this.base });
          const rbSteps = project.rollbackSteps?.length
            ? project.rollbackSteps
            : [...(project.preDeploy ?? []), ...project.steps, ...(project.postDeploy ?? [])];
          for (const step of rbSteps) {
            await this.command(step.run, { ...step, cwd: step.cwd ? resolve(this.base, step.cwd) : undefined });
          }
          await run.stepFinished(idx, 'success');
          error.rolledBackTo = lastGoodSha.slice(0, 7);
        } catch (rbErr) {
          run.log(`rolling back failed: ${rbErr.message}`);
          await run.stepFinished(idx, 'failed');
        }
      }
      throw error;
    }
    run.data.release = null;
  }

  async rollbackReleases() {
    const { project, run } = this;
    const id = run.data.target?.releaseId;
    const dir = releaseDir(project, String(id));
    if (!id || !(await exists(dir))) throw new StepFailure(`release ${id} is gone from the disk`);
    const previous = await currentRelease(project);
    run.data.release = { id, previous };
    const info = run.data.target;
    await this.setCommit({ sha: info.sha, subject: info.subject, author: info.author, date: info.commitDate });
    try {
      await this.activate(dir);
    } catch (error) {
      error.rolledBackTo = this.switched ? await this.goBack(previous) : null;
      throw error;
    }
  }

  async rollbackCommand() {
    this.base = this.project.workdir;
    for (const step of this.project.rollbackSteps) await this.userStep(step);
  }

  async runAction() {
    const { project, action, run } = this;
    if (!action) throw new StepFailure('no action specified');
    let baseDir = project.workdir;
    if (project.strategy === 'releases') {
      const cur = await currentRelease(project);
      baseDir = cur || project.release.dir;
    }
    this.base = baseDir;
    this.env.DEPLOY_ACTION = action.id;
    await this.step(async () => {
      run.log(`$ ${action.run}`);
      await this.command(action.run, {
        cwd: action.cwd ? resolve(baseDir, action.cwd) : baseDir,
        timeoutSec: action.timeoutSec ?? 300,
      });
    });
  }
}

const METHODS = {
  deploy: { releases: 'deployReleases', command: 'deployCommand' },
  rollback: { releases: 'rollbackReleases', command: 'rollbackCommand' },
  action: { releases: 'runAction', command: 'runAction' },
};

/**
 * Carries out a planned run to its end and records the outcome on it. It never throws:
 * a failure, a cancel or a crash all end as a finished run with a note.
 */
export async function execute({ run, project, store, signal, env, previousSha = null, skipSteps = [], fromStep = 0, action = null, targetRef = null, lang = 'en' }) {
  for (const s of planSteps(project, run.data.kind, { action })) run.addStep(s.name, s.key);
  const x = new Execution({ run, project, store, signal, env, previousSha, skipSteps, fromStep, action, targetRef, lang });
  let failed = false;
  let rolledBack = false;
  let cancelled = false;
  try {
    await run.begin();
    await x[METHODS[run.data.kind][project.strategy]]();
    if (x.softFailedSteps.length > 0) {
      failed = true;
      const msg = `failed steps: ${x.softFailedSteps.join(', ')}`;
      run.log(`FAILED: ${msg}`);
      await run.finish('failed', msg);
    } else {
      await run.finish('success');
    }
  } catch (error) {
    failed = true;
    rolledBack = Boolean(error.rolledBackTo);
    const rolled = error.rolledBackTo ? ` Went back to ${error.rolledBackTo.split(/[\\/]/u).pop()}.` : '';
    if (error instanceof Cancelled) {
      cancelled = true;
      run.log('cancelled');
      await run.finish('cancelled', `Cancelled.${rolled}`);
    } else {
      run.log(`FAILED: ${error.message}`);
      await run.finish('failed', `${error.message}.${rolled}`.replace(/\.\./gu, '.'));
    }
  } finally {
    await x.leaveMaintenance({ failed, rolledBack, cancelled });
  }
  return run.data;
}
