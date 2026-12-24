import { EventEmitter } from 'node:events';
import { buildEnv, execute, planSteps } from './pipeline.mjs';
import { commitUrl, listRefs, previewPending, remoteHead } from './git.mjs';
import { autoConnectNginx, disableMaintenance, enableMaintenance, getMaintenanceStatus } from './maintenance.mjs';
import { makeRedactor } from './redact.mjs';
import { currentRelease, exists, releaseDir } from './release-fs.mjs';
import { Run } from './run.mjs';

const MAX_BACKOFF_SECONDS = 300;
const scrub = makeRedactor([]);

export class Conflict extends Error {}
export class NotFound extends Error {}

export class Scheduler {
  #timers = new Map();
  #queue = [];
  #running = new Map();
  #checks = new Map();
  #pendingCache = new Map();
  #stopped = false;

  constructor({ config, store, bus = new EventEmitter(), log = () => {} }) {
    this.config = config;
    this.store = store;
    this.bus = bus;
    this.say = log;
    this.projects = new Map(config.projects.map((p) => [p.id, p]));
  }

  project(id) {
    const project = this.projects.get(id);
    if (!project) throw new NotFound(`no project "${id}"`);
    return project;
  }

  async start() {
    await this.store.init(this.config.projects);
    for (const project of this.projects.values()) {
      await this.#recover(project);
      this.#schedule(project, 1);
    }
  }

  /** Stops watching; a run in progress is left to finish, because stopping it halfway could leave a half-deployed server. */
  async stop() {
    this.#stopped = true;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    this.#queue.length = 0;
    await Promise.all([...this.#running.values()].map((r) => r.done));
  }

  isBusy() {
    return this.#running.size > 0;
  }

  /** Hot-reloads configuration: adds/updates/removes projects without interrupting active runs. */
  async reloadConfig(newConfig) {
    this.config = newConfig;
    const nextMap = new Map(newConfig.projects.map((p) => [p.id, p]));
    // Stop timers for removed projects
    for (const [id, timer] of this.#timers.entries()) {
      if (!nextMap.has(id)) {
        clearTimeout(timer);
        this.#timers.delete(id);
        this.#checks.delete(id);
      }
    }
    await this.store.init(newConfig.projects);
    const oldIds = new Set(this.projects.keys());
    this.projects = nextMap;
    if (!this.#stopped) {
      for (const project of nextMap.values()) {
        if (!oldIds.has(project.id)) {
          await this.#recover(project);
          this.#schedule(project, 1);
        }
      }
    }
    this.bus.emit('state', { reloaded: true });
  }

  /** A run that was still going when the process died did not finish: say so instead of showing it as running. */
  async #recover(project) {
    let recovered = false;
    for (const run of await this.store.listRuns(project.id, 50)) {
      if (run.status !== 'running' && run.status !== 'queued') continue;
      recovered = true;
      run.status = 'failed';
      run.note = 'Interrupted: the deploy daemon stopped while this was running.';
      run.finishedAt = new Date().toISOString();
      for (const s of run.steps) if (s.status === 'running' || s.status === 'pending') s.status = 'skipped';
      await this.store.saveRun(run);
    }
    if (recovered) {
      const maint = await getMaintenanceStatus(project);
      if (maint.active && maint.reason === 'deploy') {
        await disableMaintenance(project).catch(() => {});
      }
    }
  }

  #schedule(project, seconds) {
    if (this.#stopped) return;
    this.#timers.set(project.id, setTimeout(() => this.#tick(project), seconds * 1000));
  }

  async #tick(project) {
    const check = this.#checks.get(project.id) ?? { errors: 0 };
    try {
      await this.poll(project.id);
      check.errors = 0;
    } catch (error) {
      check.errors += 1;
      // git quotes the address it failed on, and an address can carry a password.
      const message = scrub(error.message);
      this.#checks.set(project.id, { ...check, at: new Date().toISOString(), ok: false, error: message });
      this.say(`${project.id}: check failed: ${message}`);
    }
    const wait = Math.min(project.pollSeconds * 2 ** check.errors, MAX_BACKOFF_SECONDS);
    this.#schedule(project, check.errors === 0 ? project.pollSeconds : Math.max(wait, project.pollSeconds));
  }

  /** One look at the remote branch; queues a deploy when there is a commit nobody has built. */
  async poll(id) {
    const project = this.project(id);
    const sha = await remoteHead(project);
    const state = await this.store.readState(id);
    this.#checks.set(id, { errors: 0, at: new Date().toISOString(), ok: true, error: null });
    if (state.remote !== sha) {
      state.remote = sha;
      await this.store.writeState(id, state);
      this.bus.emit('state', { project: id });
    }
    if (!state.deployed && !state.baseline) {
      // First sight of a new project: show the commit but wait for a person to start the first deploy.
      state.baseline = sha;
      await this.store.writeState(id, state);
      return sha;
    }
    const known = state.deployed?.sha ?? state.baseline;
    if (project.autoDeploy && !state.autoDeployPaused && sha !== known && sha !== state.holdSha) {
      this.#enqueue(project, { kind: 'deploy', trigger: 'poll' });
    }
    return sha;
  }

  /** Pauses or resumes automatic deploys for a project without editing the config file. */
  async setPaused(id, paused, reason = '') {
    this.project(id);
    const state = await this.store.readState(id);
    const next = Boolean(paused);
    state.autoDeployPaused = next;
    state.pausedAt = next ? new Date().toISOString() : null;
    state.pausedReason = next ? String(reason ?? '').trim().slice(0, 200) : '';
    await this.store.writeState(id, state);
    this.bus.emit('state', { project: id });
    return {
      autoDeployPaused: state.autoDeployPaused,
      pausedAt: state.pausedAt,
      pausedReason: state.pausedReason,
    };
  }

  /** Manually enables or disables the static HTML maintenance page for a project. */
  async setMaintenance(id, active) {
    const project = this.project(id);
    if (active) {
      const projectDir = project.strategy === 'releases'
        ? (await currentRelease(project)) || project.release.dir
        : project.workdir;
      await enableMaintenance(project, {
        reason: 'manual',
        projectDir,
        lang: this.config.ui?.lang ?? 'en',
        dataDir: this.store.dir,
        log: (line) => this.say(`${id}: ${line}`),
      });
      await autoConnectNginx(project, { dataDir: this.store.dir, log: (line) => this.say(`${id}: ${line}`) });
    } else {
      await disableMaintenance(project);
    }
    this.bus.emit('state', { project: id });
    return getMaintenanceStatus(project);
  }

  #enqueue(project, request) {
    if (this.#stopped) throw new Conflict('the daemon is stopping');
    const queued = this.#queue.find((r) => r.project === project.id);
    if (queued) {
      if (request.kind === 'deploy' && queued.kind === 'deploy') return false;
      throw new Conflict('another action is already waiting for this project');
    }
    this.#queue.push({ ...request, project: project.id });
    this.bus.emit('state', { project: project.id });
    this.#pump();
    return true;
  }

  #pump() {
    while (this.#running.size < this.config.concurrency) {
      const at = this.#queue.findIndex((r) => !this.#running.has(r.project));
      if (at === -1) return;
      const [request] = this.#queue.splice(at, 1);
      this.#launch(request);
    }
  }

  #launch(request) {
    const project = this.project(request.project);
    const controller = new AbortController();
    const entry = { controller, run: null, done: null };
    this.#running.set(project.id, entry);
    entry.done = this.#execute(project, request, controller, entry)
      .catch((error) => this.say(`${project.id}: ${scrub(String(error.stack ?? error))}`))
      .finally(async () => {
        this.#running.delete(project.id);
        this.bus.emit('state', { project: project.id });
        this.#pump();
        if (!this.#stopped) await this.poll(project.id).catch(() => {});
      });
  }

  async #execute(project, request, controller, entry) {
    const state = await this.store.readState(project.id);
    if (request.trigger === 'poll' && state.remote && state.remote === state.deployed?.sha) return;
    let env;
    let secrets = [];
    let setupError = null;
    try {
      ({ env, secrets } = await buildEnv(project));
    } catch (error) {
      setupError = error;
    }
    const run = Run.create({
      store: this.store,
      project,
      redact: makeRedactor(secrets),
      bus: this.bus,
      kind: request.kind,
      trigger: request.trigger,
      target: request.target ?? null,
      action: request.action ?? null,
      targetRef: request.ref ?? null,
    });
    entry.run = run;
    if (setupError) {
      await run.begin();
      run.log(`FAILED: ${setupError.message}`);
      await run.finish('failed', setupError.message);
    } else {
      await execute({
        run,
        project,
        store: this.store,
        signal: controller.signal,
        env,
        previousSha: state.deployed?.sha ?? null,
        skipSteps: request.skipSteps ?? [],
        fromStep: request.fromStep ?? 0,
        action: request.action ?? null,
        targetRef: request.ref ?? null,
        lang: this.config.ui?.lang ?? 'en',
      });
    }
    await this.#record(project, run.data, state);
    await this.store.prune(project.id, project.keepRuns);
  }

  async #record(project, data, before) {
    if (data.kind === 'action') return;
    const state = await this.store.readState(project.id);
    if (data.status === 'success') {
      // A rollback says "not this one": the newest commit on the branch is not deployed again by itself.
      if (data.kind === 'deploy') {
        if (data.targetRef && state.remote && data.sha && data.sha !== state.remote) {
          state.holdSha = state.remote;
        } else {
          delete state.holdSha;
        }
      } else {
        state.holdSha = state.remote ?? before.deployed?.sha;
      }
      // A rollback done by the project's own command leaves no commit to name: the command chose it.
      state.deployed = {
        sha: data.sha ?? null,
        subject: data.subject,
        author: data.author,
        runId: data.id,
        at: data.finishedAt,
        releaseId: data.release?.id ?? null,
        kind: data.kind,
      };
    } else if (data.kind === 'deploy' && data.sha) {
      state.holdSha = data.sha;
    }
    await this.store.writeState(project.id, state);
  }

  /** "Deploy now": the latest commit of the branch (or a targeted ref/tag/SHA), whatever the hold on it. */
  deploy(id, { skipSteps = [], fromStep = 0, ref = null } = {}) {
    const project = this.project(id);
    const targetRef = typeof ref === 'string' && ref.trim() ? ref.trim() : null;
    if (!this.#enqueue(project, { kind: 'deploy', trigger: 'manual', skipSteps, fromStep, ref: targetRef })) {
      throw new Conflict('a deploy is already waiting');
    }
  }

  /** Run a configured one-click project action/runbook with live SSE logging. */
  runAction(id, actionId) {
    const project = this.project(id);
    const action = (project.actions ?? []).find((a) => a.id === actionId);
    if (!action) throw new NotFound(`no action "${actionId}"`);
    this.#enqueue(project, { kind: 'action', trigger: 'manual', action });
    return action;
  }

  /** List available tags, branches and recent commits for targeted deploys. */
  refs(id) {
    const project = this.project(id);
    return listRefs(project, { mirrorDir: this.store.mirrorDir(id) });
  }

  /** Preview commits waiting to be deployed compared to the currently deployed SHA. */
  async pending(id) {
    const project = this.project(id);
    const state = await this.store.readState(id);
    const fromSha = state.deployed?.sha ?? null;
    const toSha = state.remote ?? null;
    if (!fromSha || !toSha || fromSha === toSha) {
      return { ahead: false, fromSha, toSha };
    }
    const cacheKey = `${id}:${fromSha}:${toSha}`;
    if (this.#pendingCache.has(cacheKey)) {
      return this.#pendingCache.get(cacheKey);
    }
    const diff = await previewPending(project, {
      mirrorDir: this.store.mirrorDir(id),
      fromSha,
      toSha,
    });
    const result = {
      ahead: true,
      fromSha,
      toSha,
      ...(diff ?? { count: 1, commits: [], files: 0, ins: 0, del: 0 }),
    };
    this.#pendingCache.set(cacheKey, result);
    if (this.#pendingCache.size > 50) {
      const firstKey = this.#pendingCache.keys().next().value;
      this.#pendingCache.delete(firstKey);
    }
    return result;
  }

  async rollback(id, releaseId) {
    const project = this.project(id);
    if (this.#running.has(id)) throw new Conflict('a run is in progress');
    let target = null;
    if (project.strategy === 'releases') {
      target = (await this.releases(id)).find((r) => r.releaseId === releaseId);
      if (!target) throw new NotFound('that release is not available');
      if (target.current) throw new Conflict('that release is already running');
    } else if (project.rollbackSteps.length === 0) {
      throw new Conflict('this project has no rollbackSteps');
    }
    this.#enqueue(project, { kind: 'rollback', trigger: 'manual', target });
  }

  cancel(id) {
    this.project(id);
    const running = this.#running.get(id);
    if (running) {
      running.controller.abort();
      return;
    }
    const at = this.#queue.findIndex((r) => r.project === id);
    if (at === -1) throw new Conflict('nothing to cancel');
    this.#queue.splice(at, 1);
    this.bus.emit('state', { project: id });
  }

  /** Releases that can be rolled back to: successful deploys whose folder still exists. */
  async releases(id) {
    const project = this.project(id);
    if (project.strategy !== 'releases') return [];
    const current = await currentRelease(project);
    const found = [];
    const seen = new Set();
    for (const run of await this.store.listRuns(id, project.keepRuns)) {
      const rid = run.release?.id;
      if (run.kind !== 'deploy' || run.status !== 'success' || !rid || seen.has(rid)) continue;
      seen.add(rid);
      const dir = releaseDir(project, rid);
      if (!(await exists(dir))) continue;
      found.push({
        releaseId: rid,
        runId: run.id,
        sha: run.sha,
        subject: run.subject,
        author: run.author,
        commitDate: run.commitDate,
        builtAt: run.finishedAt,
        current: current !== null && (current === dir || current.endsWith(rid)),
      });
    }
    return found;
  }

  async status(id) {
    const project = this.project(id);
    const state = await this.store.readState(id);
    const running = this.#running.get(id);
    const [last] = await this.store.listRuns(id, 1);
    const queued = this.#queue.find((r) => r.project === id);
    const check = this.#checks.get(id);
    const maintenance = await getMaintenanceStatus(project);
    return {
      id,
      name: project.name,
      repo: scrub(project.repo),
      branch: project.branch,
      strategy: project.strategy,
      autoDeploy: project.autoDeploy,
      confirmDeploy: Boolean(project.confirmDeploy),
      autoDeployPaused: Boolean(state.autoDeployPaused),
      pausedAt: state.pausedAt ?? null,
      pausedReason: state.pausedReason ?? '',
      maintenance,
      hasEnvFile: Boolean(project.envFile && project.allowEnvEdit !== false),
      actions: (project.actions ?? []).map((a) => ({
        id: a.id,
        label: a.label,
        confirm: Boolean(a.confirm),
        description: a.description || '',
      })),
      canRollback: project.strategy === 'releases' || project.rollbackSteps.length > 0,
      busy: running ? 'running' : queued ? 'queued' : 'idle',
      activeRun: running?.run?.id ?? null,
      queued: queued ? queued.kind : null,
      remote: state.remote ?? null,
      remoteUrl: state.remote ? commitUrl(project.repo, state.remote) : null,
      deployed: state.deployed ?? null,
      deployedUrl: state.deployed?.sha ? commitUrl(project.repo, state.deployed.sha) : null,
      holdSha: state.holdSha ?? null,
      check: check ? { at: check.at ?? null, ok: check.ok ?? null, error: check.error ?? null } : null,
      pollSeconds: project.pollSeconds,
      plannedSteps: planSteps(project, 'deploy'),
      lastRun: last ?? null,
    };
  }

  list() {
    return Promise.all([...this.projects.keys()].map((id) => this.status(id)));
  }

  async detail(id) {
    return {
      ...(await this.status(id)),
      runs: await this.store.listRuns(id, 30),
      releases: await this.releases(id),
    };
  }
}
