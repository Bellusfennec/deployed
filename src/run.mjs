import { cleanLine } from './redact.mjs';
import { LogWriter, newRunId } from './store.mjs';

export const FINISHED = ['success', 'failed', 'cancelled'];

/** One deploy (or rollback): its steps, its log and every change of either, saved as it happens. */
export class Run {
  #saving = Promise.resolve();
  #writer;
  constructor({ store, project, redact, bus, data }) {
    this.store = store;
    this.project = project;
    this.redact = redact;
    this.bus = bus;
    this.data = data;
    this.#writer = new LogWriter(store.logPath(project.id, data.id), (from, text) =>
      bus.emit('log', { project: project.id, run: data.id, from, text }),
    );
  }

  static create({ store, project, redact, bus, kind, trigger, target = null, action = null, targetRef = null }) {
    const data = {
      id: newRunId(),
      project: project.id,
      kind,
      trigger,
      status: 'queued',
      sha: null,
      subject: action ? (action.label || action.id) : null,
      author: null,
      commitDate: null,
      diff: null,
      healthAttempts: null,
      steps: [],
      target,
      actionId: action?.id ?? null,
      actionLabel: action?.label ?? null,
      targetRef: targetRef ?? null,
      release: null,
      note: null,
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
    };
    return new Run({ store, project, redact, bus, data });
  }

  get id() {
    return this.data.id;
  }

  /** Every line goes through the same cleaning and secret hiding, whether a program or deployed wrote it. */
  log(line) {
    this.#writer.write(this.redact(cleanLine(String(line))));
  }

  /** A marker the page turns into a heading; it also reads fine in a plain terminal. */
  banner(index) {
    this.log(`##deployed step ${index + 1}: ${this.data.steps[index].name}`);
  }

  setCommit({ sha, subject, author, date }) {
    const clean = (text) => (typeof text === 'string' ? cleanLine(text) : text);
    Object.assign(this.data, { sha, subject: clean(subject), author: clean(author), commitDate: date ?? null });
    return this.persist();
  }

  setDiff(diff) {
    this.data.diff = diff ?? null;
    return this.persist();
  }

  setHealthAttempts(attempts) {
    this.data.healthAttempts = Number.isInteger(attempts) ? attempts : null;
    return this.persist();
  }

  /** `key` names a built-in step (the page translates it); null is a step from the configuration. */
  addStep(name, key = null) {
    this.data.steps.push({
      name,
      key,
      status: 'pending',
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      logStart: null,
      logEnd: null,
    });
    return this.data.steps.length - 1;
  }

  async begin() {
    this.data.status = 'running';
    this.data.startedAt = new Date().toISOString();
    await this.persist();
  }

  async stepStarted(index) {
    const step = this.data.steps[index];
    this.#writer.flush();
    step.logStart = this.#writer.bytes;
    step.status = 'running';
    step.startedAt = new Date().toISOString();
    this.banner(index);
    await this.persist();
  }

  async stepFinished(index, status, exitCode = null) {
    const step = this.data.steps[index];
    this.#writer.flush();
    step.logEnd = this.#writer.bytes;
    step.status = status;
    step.finishedAt = new Date().toISOString();
    step.exitCode = exitCode;
    await this.persist();
  }

  async stepSkipped(index, reason = null) {
    const step = this.data.steps[index];
    const now = new Date().toISOString();
    this.#writer.flush();
    step.logStart = this.#writer.bytes;
    step.status = 'skipped';
    step.startedAt = now;
    this.banner(index);
    this.log(`skipped${reason ? `: ${reason}` : ''}`);
    this.#writer.flush();
    step.logEnd = this.#writer.bytes;
    step.finishedAt = now;
    step.exitCode = null;
    await this.persist();
  }

  async finish(status, note = null) {
    for (const step of this.data.steps) {
      if (step.status === 'pending' || step.status === 'running') step.status = 'skipped';
    }
    this.data.status = status;
    this.data.note = note === null ? null : this.redact(cleanLine(note));
    this.data.finishedAt = new Date().toISOString();
    this.#writer.flush();
    await this.persist();
  }

  persist() {
    this.#writer.flush();
    const snapshot = structuredClone(this.data);
    // A record that could not be saved must neither stop the deploy nor block the saves after it.
    this.#saving = this.#saving
      .then(() => this.store.saveRun(snapshot))
      .catch((error) => this.#writer.write(`could not save the run record: ${error.message}`));
    this.bus.emit('run', snapshot);
    return this.#saving;
  }
}
