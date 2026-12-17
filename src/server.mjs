import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { FailureLimiter, parseCookies, Sessions, verifyPassword } from './auth.mjs';
import { readRawConfig, saveRawConfig } from './config.mjs';
import { diagnoseAll } from './doctor.mjs';
import { Conflict, NotFound } from './scheduler.mjs';
import { FINISHED } from './run.mjs';
import { controlUnit, getUnitJournal, getUnitStatus, readLogFile, resolveLogs, resolveUnits } from './units.mjs';

const COOKIE = 'deployed_session';
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/views.js': ['views.js', 'text/javascript; charset=utf-8'],
  '/log-analysis.js': ['log-analysis.js', 'text/javascript; charset=utf-8'],
  '/icons.js': ['icons.js', 'text/javascript; charset=utf-8'],
  '/charts.js': ['charts.js', 'text/javascript; charset=utf-8'],
  '/monitor.js': ['monitor.js', 'text/javascript; charset=utf-8'],
  '/i18n.js': ['i18n.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
};
const SECURITY = {
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex, nofollow',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
};
const MAX_BODY = 4096;
const MAX_CONFIG_BODY = 256 * 1024;
const MAX_PARALLEL_LOGINS = 3;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, 'body too large'));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => {
      if (size === 0) return resolveBody({});
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'bad JSON'));
      }
    });
    req.on('error', reject);
  });
}

export function createApp({
  config,
  configPath = null,
  scheduler,
  store,
  monitor = null,
  versionWatcher = null,
  daemonLog = null,
  bus,
  webDir,
  passwordHash = config.auth?.passwordHash,
  onConfigReload = null,
  onSelfUpdate = null,
  onDoctorFix = null,
  log = () => {},
}) {
  const files = new Map(
    Object.entries(FILES).map(([path, [name, type]]) => [path, { body: readFileSync(join(webDir, name)), type }]),
  );
  const sessions = new Sessions();
  const limiter = new FailureLimiter();
  const state = { config, passwordHash: passwordHash ?? config.auth?.passwordHash ?? null };
  const base = config.basePath;

  const clientIp = (req) => {
    if (state.config.trustProxy) {
      const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',').pop().trim();
      if (forwarded) return forwarded;
    }
    return req.socket.remoteAddress ?? 'unknown';
  };
  const isHttps = (req) => req.socket.encrypted === true || (state.config.trustProxy && req.headers['x-forwarded-proto'] === 'https');

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { ...SECURITY, ...headers });
    res.end(body);
  };
  const json = (res, status, value, headers = {}) =>
    send(res, status, JSON.stringify(value), { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });

  /** A browser form from another site must not be able to start a deploy: header and origin are both checked. */
  function checkSameOrigin(req) {
    if (req.headers['x-requested-with'] !== 'deployed') throw new HttpError(403, 'missing header');
    const origin = req.headers.origin;
    if (!origin) return;
    const host = (state.config.trustProxy && req.headers['x-forwarded-host']) || req.headers.host;
    let originHost;
    try {
      originHost = new URL(origin).host;
    } catch {
      throw new HttpError(403, 'bad origin'); // "null" or garbage: refused, not an internal error
    }
    if (originHost !== host) throw new HttpError(403, 'bad origin');
  }

  /** With `allowedHosts` set, a request for any other name is refused: this is what stops DNS rebinding. */
  function checkHost(req) {
    if (!state.config.allowedHosts) return;
    const host = String((state.config.trustProxy && req.headers['x-forwarded-host']) || req.headers.host || '')
      .toLowerCase()
      .replace(/:\d+$/u, '');
    if (!state.config.allowedHosts.includes(host)) throw new HttpError(421, 'unknown host');
  }

  let verifying = 0;

  async function login(req, res) {
    if (state.config.auth?.enabled === false) return json(res, 200, { ok: true });
    const ip = clientIp(req);
    if (limiter.blocked(ip)) throw new HttpError(429, 'too many attempts, wait a few minutes');
    const { password } = await readBody(req);
    if (typeof password !== 'string' || password === '' || password.length > 200) throw new HttpError(400, 'password required');
    // Checking a password costs memory (scrypt): a flood of tries from many addresses must not exhaust it.
    if (verifying >= MAX_PARALLEL_LOGINS) throw new HttpError(429, 'busy, try again in a moment');
    verifying += 1;
    let valid;
    try {
      valid = await verifyPassword(password, state.passwordHash);
    } finally {
      verifying -= 1;
    }
    if (!valid) {
      limiter.fail(ip);
      throw new HttpError(401, 'wrong password');
    }
    limiter.clear(ip);
    const token = sessions.create();
    const flags = ['HttpOnly', 'SameSite=Strict', `Path=${base || '/'}`, 'Max-Age=43200'];
    if (state.config.cookieSecure === true || (state.config.cookieSecure !== false && isHttps(req))) flags.push('Secure');
    json(res, 200, { ok: true }, { 'set-cookie': `${COOKIE}=${token}; ${flags.join('; ')}` });
  }

  function stream(req, res, id, runId, url) {
    scheduler.project(id);
    let sent = Number(url.searchParams.get('from') ?? req.headers['last-event-id'] ?? 0) || 0;
    res.writeHead(200, {
      ...SECURITY,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    });
    const event = (name, data, eventId) =>
      res.write(`${eventId === undefined ? '' : `id: ${eventId}\n`}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    const onLog = (chunk) => {
      if (chunk.project !== id || chunk.run !== runId || chunk.from < sent) return;
      sent = chunk.from + Buffer.byteLength(chunk.text);
      event('log', { text: chunk.text }, sent);
    };
    let announced = false;
    const onRun = (run) => {
      if (run.project !== id || run.id !== runId) return;
      announced = true;
      event('run', run);
      if (FINISHED.includes(run.status)) close();
    };
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
    function close() {
      clearInterval(heartbeat);
      bus.off('log', onLog);
      bus.off('run', onRun);
      if (!res.writableEnded) {
        event('end', {});
        res.end();
      }
    }
    // The saved log is read and the listeners attached in one synchronous stretch, so no chunk
    // can fall between "what was already written" and "what arrives from now on".
    const backlog = store.readLog(id, runId, sent);
    if (backlog.text) event('log', { text: backlog.text }, backlog.next);
    sent = Math.max(sent, backlog.next);
    bus.on('log', onLog);
    bus.on('run', onRun);
    req.on('close', () => {
      clearInterval(heartbeat);
      bus.off('log', onLog);
      bus.off('run', onRun);
    });
    store.loadRun(id, runId).then((run) => {
      if (res.writableEnded) return;
      if (!run) return close();
      if (announced) return;
      event('run', run);
      if (FINISHED.includes(run.status)) close();
    });
  }

  async function api(req, res, url, path) {
    const method = req.method;
    if (path === '/api/health' && method === 'GET') return json(res, 200, { ok: true });
    if (path === '/api/login' && method === 'POST') {
      checkSameOrigin(req);
      return login(req, res);
    }
    const authEnabled = state.config.auth?.enabled !== false;
    const token = parseCookies(req.headers.cookie)[COOKIE];
    // Asked before sign-in too, and answered 200, so the login page does not log an error.
    if (path === '/api/session' && method === 'GET') {
      return json(res, 200, { signedIn: !authEnabled || sessions.valid(token) });
    }
    if (authEnabled && !sessions.valid(token)) throw new HttpError(401, 'sign in');
    if (method !== 'GET') checkSameOrigin(req);
    if (path === '/api/logout' && method === 'POST') {
      if (token) sessions.destroy(token);
      return json(res, 200, { ok: true }, { 'set-cookie': `${COOKIE}=; HttpOnly; SameSite=Strict; Path=${base || '/'}; Max-Age=0` });
    }

    if (path === '/api/meta' && method === 'GET') {
      const version = versionWatcher ? await versionWatcher.getStatus() : null;
      return json(res, 200, {
        ui: state.config.ui,
        version,
        authEnabled,
        allowConfigEdit: Boolean(configPath && state.config.ui?.allowConfigEdit !== false),
        allowWebUpdate: Boolean(onSelfUpdate && state.config.selfUpdate?.allowWebUpdate !== false),
        allowDoctorFix: Boolean(onDoctorFix),
        monitorEnabled: state.config.monitor?.enabled !== false,
        projects: state.config.projects.map((p) => ({
          id: p.id,
          name: p.name,
          primaryUnit: p.primaryUnit,
        })),
      });
    }

    if (path === '/api/self-update' && method === 'POST') {
      if (!onSelfUpdate || state.config.selfUpdate?.allowWebUpdate === false) {
        throw new HttpError(403, 'self-update disabled');
      }
      try {
        return json(res, 200, await onSelfUpdate());
      } catch (err) {
        throw new HttpError(400, (err.stderr || err.message || 'update failed').trim().slice(0, 240));
      }
    }

    if (path === '/api/daemon/log' && method === 'GET') {
      return json(res, 200, { lines: daemonLog ? daemonLog.list() : [] });
    }
    if (path === '/api/doctor' && method === 'GET') {
      return json(res, 200, await diagnoseAll(state.config));
    }
    if (path === '/api/doctor/fix' && method === 'POST') {
      if (!onDoctorFix) throw new HttpError(403, 'doctor fix disabled');
      try {
        const out = await onDoctorFix();
        return json(res, 200, {
          ok: true,
          restarting: Boolean(out?.needsRestart),
          output: out?.output || '',
          report: await diagnoseAll(state.config),
        });
      } catch (err) {
        throw new HttpError(400, err.message);
      }
    }

    if (path === '/api/monitor/summary' && method === 'GET') {
      if (!monitor) return json(res, 200, { level: 'muted', text: 'monitor off', ms: null, title: '' });
      return json(res, 200, monitor.getSummary(url.searchParams.get('project')));
    }
    if (path === '/api/monitor/data' && method === 'GET') {
      if (!monitor) throw new HttpError(404, 'monitor disabled');
      return json(res, 200, await monitor.getData({
        projectId: url.searchParams.get('project'),
        range: url.searchParams.get('range') || '24h',
      }));
    }
    if (path === '/api/monitor/check' && method === 'POST') {
      if (!monitor) throw new HttpError(404, 'monitor disabled');
      await monitor.triggerNow();
      return json(res, 200, await monitor.getData({
        projectId: url.searchParams.get('project'),
        range: url.searchParams.get('range') || '24h',
      }));
    }

    if (path === '/api/units' && method === 'GET') {
      return json(res, 200, resolveUnits(state.config, url.searchParams.get('project')));
    }
    const unitMatch = /^\/api\/units\/([^/]+)\/(status|journal|control)$/u.exec(path);
    if (unitMatch) {
      const [, unitId, action] = unitMatch;
      const units = resolveUnits(state.config, url.searchParams.get('project'));
      const unitSpec = units.find((u) => u.id === unitId || u.unit === unitId);
      if (!unitSpec) throw new HttpError(404, `no unit "${unitId}"`);
      if (action === 'status' && method === 'GET') return json(res, 200, await getUnitStatus(unitSpec.unit));
      if (action === 'journal' && method === 'GET') {
        const text = await getUnitJournal(unitSpec.unit, {
          lines: Number(url.searchParams.get('lines')) || 1000,
          timezone: state.config.ui?.timezone || 'local',
        });
        return json(res, 200, { unit: unitSpec.unit, text });
      }
      if (action === 'control' && method === 'POST') {
        if (!unitSpec.allowControl) throw new HttpError(403, 'control disabled for this unit');
        const body = await readBody(req);
        try {
          return json(res, 200, await controlUnit(unitSpec, String(body.action ?? '')));
        } catch (err) {
          throw new HttpError(400, err.message);
        }
      }
      throw new HttpError(405, 'method not allowed');
    }

    if (path === '/api/logs' && method === 'GET') {
      const logs = resolveLogs(state.config, url.searchParams.get('project'));
      return json(res, 200, Object.values(logs).map(({ id, label, step, scope }) => ({ id, label, step, scope })));
    }
    const logMatch = /^\/api\/logs\/([a-zA-Z0-9._-]+)$/u.exec(path);
    if (logMatch && method === 'GET') {
      const logs = resolveLogs(state.config, url.searchParams.get('project'));
      const entry = logs[logMatch[1]];
      if (!entry) throw new HttpError(404, 'no such log');
      return json(res, 200, { id: entry.id, label: entry.label, text: readLogFile(entry.path) });
    }

    if (path === '/api/config') {
      if (!configPath || state.config.ui?.allowConfigEdit === false) {
        throw new HttpError(403, 'config editor disabled');
      }
      if (method === 'GET') {
        return json(res, 200, { config: await readRawConfig(configPath), path: configPath });
      }
      if (method === 'PUT') {
        const rawBody = await readBody(req, MAX_CONFIG_BODY);
        const nextRaw = rawBody?.config ?? rawBody;
        try {
          const nextConfig = await saveRawConfig(configPath, nextRaw, dirname(resolve(configPath)));
          state.config = nextConfig;
          state.passwordHash = nextConfig.auth?.passwordHash ?? null;
          if (onConfigReload) await onConfigReload(nextConfig);
          return json(res, 200, { ok: true });
        } catch (err) {
          throw new HttpError(400, err.message);
        }
      }
      throw new HttpError(405, 'method not allowed');
    }

    if (path === '/api/projects' && method === 'GET') return json(res, 200, await scheduler.list());
    const m = /^\/api\/projects\/([a-z0-9-]+)(?:\/(deploy|cancel|rollback)|\/(timings|pending)|\/runs\/([0-9a-f-]+)(?:\/(log|stream)|\/steps\/(\d+)\/log)?)?$/u.exec(path);
    if (!m) throw new HttpError(404, 'not found');
    const [, id, action, subFlag, runId, sub, stepIdx] = m;
    if (action) {
      if (method !== 'POST') throw new HttpError(405, 'use POST');
      if (action === 'deploy') {
        const body = await readBody(req);
        const skipSteps = Array.isArray(body?.skipSteps) ? body.skipSteps.filter((s) => typeof s === 'string') : [];
        const fromStep = Number.isInteger(body?.fromStep) && body.fromStep >= 0 ? body.fromStep : 0;
        scheduler.deploy(id, { skipSteps, fromStep });
      }
      else if (action === 'cancel') scheduler.cancel(id);
      else await scheduler.rollback(id, String((await readBody(req)).release ?? ''));
      return json(res, 202, { ok: true });
    }
    if (method !== 'GET') throw new HttpError(405, 'use GET');
    if (subFlag === 'timings') {
      scheduler.project(id);
      return json(res, 200, await store.listTimings(id, Number(url.searchParams.get('limit')) || 200));
    }
    if (subFlag === 'pending') {
      return json(res, 200, await scheduler.pending(id));
    }
    if (!runId) return json(res, 200, await scheduler.detail(id));
    scheduler.project(id);
    if (sub === 'stream') return stream(req, res, id, runId, url);
    if (sub === 'log') return json(res, 200, store.readLog(id, runId, Number(url.searchParams.get('from')) || 0));
    const run = await store.loadRun(id, runId);
    if (!run) throw new HttpError(404, 'no such run');
    if (stepIdx !== undefined) {
      const step = run.steps?.[Number(stepIdx)];
      if (!step) throw new HttpError(404, 'no such step');
      return json(res, 200, store.readStepLog(id, runId, step));
    }
    return json(res, 200, run);
  }

  async function handle(req, res) {
    checkHost(req);
    const url = new URL(req.url ?? '/', 'http://local');
    if (base && url.pathname === base) return send(res, 308, '', { location: `${base}/` });
    if (base && !url.pathname.startsWith(`${base}/`)) throw new HttpError(404, 'not found');
    const path = base ? url.pathname.slice(base.length) : url.pathname;
    if (path.startsWith('/api/')) return api(req, res, url, path);
    if (path === '/custom.css' && req.method === 'GET') {
      if (!state.config.ui?.customCss) return send(res, 200, '', { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-cache' });
      try {
        const css = await readFile(state.config.ui.customCss, 'utf8');
        return send(res, 200, css, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-cache' });
      } catch {
        return send(res, 200, '', { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-cache' });
      }
    }
    const file = files.get(path);
    if (!file || req.method !== 'GET') throw new HttpError(404, 'not found');
    send(res, 200, file.body, { 'content-type': file.type, 'cache-control': 'no-cache' });
  }

  return createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (res.headersSent) return res.end();
      const status =
        error instanceof HttpError ? error.status : error instanceof NotFound ? 404 : error instanceof Conflict ? 409 : 500;
      if (status === 500) log(`${req.method} ${req.url}: ${error.stack ?? error}`);
      json(res, status, { error: status === 500 ? 'internal error' : error.message });
    });
  });
}
