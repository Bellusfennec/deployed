/** Aggregates health, host vitals, and project statuses across local and remote deployed nodes. */
export class FleetManager {
  #config;
  #scheduler;
  #monitor;
  #versionWatcher;
  #say;
  #timer = null;
  #stopped = false;
  #remoteStates = new Map();

  constructor({ config, scheduler, monitor = null, versionWatcher = null, log = () => {} }) {
    this.#config = config;
    this.#scheduler = scheduler;
    this.#monitor = monitor;
    this.#versionWatcher = versionWatcher;
    this.#say = log;
  }

  start() {
    this.#stopped = false;
    const nodes = this.#config.fleet?.nodes ?? [];
    if (nodes.length === 0) return;
    this.pollNow().catch(() => {});
    const intervalMs = Math.max(10, this.#config.fleet?.pollSeconds ?? 30) * 1000;
    this.#timer = setInterval(() => {
      if (!this.#stopped) this.pollNow().catch(() => {});
    }, intervalMs);
    this.#timer.unref?.();
  }

  stop() {
    this.#stopped = true;
    clearInterval(this.#timer);
    this.#timer = null;
  }

  reloadConfig(nextConfig) {
    this.stop();
    this.#config = nextConfig;
    const validIds = new Set((nextConfig.fleet?.nodes ?? []).map((n) => n.id));
    for (const id of this.#remoteStates.keys()) {
      if (!validIds.has(id)) this.#remoteStates.delete(id);
    }
    this.start();
  }

  async #fetchJson(url, token) {
    const headers = { 'X-Requested-With': 'deployed' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return res.json();
  }

  async #pollNode(node) {
    const base = node.url.replace(/\/+$/u, '');
    const t0 = Date.now();
    try {
      const [summary, projects, meta, monData] = await Promise.all([
        this.#fetchJson(`${base}/api/monitor/summary`, node.token),
        this.#fetchJson(`${base}/api/projects`, node.token).catch(() => []),
        this.#fetchJson(`${base}/api/meta`, node.token).catch(() => null),
        this.#fetchJson(`${base}/api/monitor/data?range=15m`, node.token).catch(() => null),
      ]);
      const ms = Date.now() - t0;
      const lvl = summary?.level === 'bad' ? 'bad' : summary?.level === 'warn' ? 'warn' : 'ok';
      this.#remoteStates.set(node.id, {
        id: node.id,
        name: node.name,
        url: base,
        tags: node.tags ?? [],
        local: false,
        status: lvl,
        ms,
        host: monData?.host ?? null,
        projects: Array.isArray(projects)
          ? projects.map((p) => ({
              id: p.id,
              name: p.name,
              busy: p.busy,
              autoDeployPaused: Boolean(p.autoDeployPaused),
              lastStatus: p.lastRun?.status ?? null,
              deployedSha: p.deployed?.sha ? p.deployed.sha.slice(0, 7) : null,
            }))
          : [],
        version: meta?.version?.current ?? null,
        summaryTitle: summary?.title ?? '',
        checkedAt: new Date().toISOString(),
        error: null,
      });
    } catch (err) {
      this.#say(`fleet ${node.id}: ${err.message}`);
      this.#remoteStates.set(node.id, {
        id: node.id,
        name: node.name,
        url: base,
        tags: node.tags ?? [],
        local: false,
        status: 'offline',
        ms: Date.now() - t0,
        host: null,
        projects: [],
        version: null,
        summaryTitle: '',
        checkedAt: new Date().toISOString(),
        error: err.message,
      });
    }
  }

  async pollNow() {
    const nodes = this.#config.fleet?.nodes ?? [];
    await Promise.all(nodes.map((node) => this.#pollNode(node)));
    return this.getSnapshot();
  }

  async getSnapshot() {
    const localProjects = await this.#scheduler.list().catch(() => []);
    const localSummary = this.#monitor ? this.#monitor.getSummary(null) : { level: 'muted', title: '' };
    const localData = this.#monitor ? await this.#monitor.getData({ range: '15m' }).catch(() => null) : null;
    const localVersion = this.#versionWatcher ? await this.#versionWatcher.getStatus().catch(() => null) : null;

    const localNode = {
      id: 'local',
      name: this.#config.ui?.title || 'local',
      url: null,
      tags: ['local'],
      local: true,
      status: localSummary?.level === 'bad' ? 'bad' : localSummary?.level === 'warn' ? 'warn' : 'ok',
      ms: 0,
      host: localData?.host ?? null,
      projects: localProjects.map((p) => ({
        id: p.id,
        name: p.name,
        busy: p.busy,
        autoDeployPaused: Boolean(p.autoDeployPaused),
        lastStatus: p.lastRun?.status ?? null,
        deployedSha: p.deployed?.sha ? p.deployed.sha.slice(0, 7) : null,
      })),
      version: localVersion?.current ?? null,
      summaryTitle: localSummary?.title ?? '',
      checkedAt: new Date().toISOString(),
      error: null,
    };

    const remotes = (this.#config.fleet?.nodes ?? []).map(
      (node) =>
        this.#remoteStates.get(node.id) ?? {
          id: node.id,
          name: node.name,
          url: node.url.replace(/\/+$/u, ''),
          tags: node.tags ?? [],
          local: false,
          status: 'muted',
          ms: null,
          host: null,
          projects: [],
          version: null,
          summaryTitle: '',
          checkedAt: null,
          error: null,
        },
    );

    const nodes = [localNode, ...remotes];
    const totals = {
      nodes: nodes.length,
      online: nodes.filter((n) => n.status !== 'offline').length,
      offline: nodes.filter((n) => n.status === 'offline').length,
      degraded: nodes.filter((n) => n.status === 'warn' || n.status === 'bad').length,
      projects: nodes.reduce((acc, n) => acc + (n.projects?.length ?? 0), 0),
    };
    return { ts: new Date().toISOString(), totals, nodes };
  }
}
