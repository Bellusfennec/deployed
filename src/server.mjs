import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { FailureLimiter, parseCookies, Sessions, verifyPassword } from './auth.mjs';
import { ID, readRawConfig, saveRawConfig } from './config.mjs';
import { nextRun, validateCron } from './cron.mjs';
import { checkConfigWritable, diagnoseAll } from './doctor.mjs';
import { readEnvDocument, saveEnvFile, serializeEnvEntries } from './env-editor.mjs';
import { applyMaintenanceToNginx, discoverNginxConfigs, maintenancePaths, removeMaintenanceFromNginx, renderNginxSnippet, resolveHtmlContent } from './maintenance.mjs';
import { getDiskBreakdown } from './monitor.mjs';
import { currentRelease } from './release-fs.mjs';
import { Conflict, NotFound } from './scheduler.mjs';
import { FINISHED } from './run.mjs';
import { BADGE_COLORS, renderBadgeSvg } from './status-page.mjs';
import { controlUnit, getUnitJournal, getUnitStatus, readLogFile, resolveLogs, resolveUnits, streamLogFile, streamUnitJournal } from './units.mjs';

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
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
  '/status.js': ['status.js', 'text/javascript; charset=utf-8'],
  '/status.html': ['status.html', 'text/html; charset=utf-8'],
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
  constructor(status, message, extra = null) {
    super(message);
    this.status = status;
    this.extra = extra;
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
  jobScheduler = null,
  fleetManager = null,
  versionWatcher = null,
  daemonLog = null,
  bus,
  webDir,
  passwordHash = config.auth?.passwordHash,
  onConfigReload = null,
  onSelfUpdate = null,
  onDoctorFix = null,
  binPath = null,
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

  const FLEET_GET_PATHS = new Set(['/api/meta', '/api/projects', '/api/monitor/summary', '/api/monitor/data', '/api/jobs']);

  function isValidFleetBearer(req, path, method) {
    if (method !== 'GET' || !FLEET_GET_PATHS.has(path)) return false;
    const expected = state.config.fleet?.apiToken;
    if (!expected) return false;
    const auth = String(req.headers.authorization ?? '');
    if (!auth.startsWith('Bearer ')) return false;
    const given = auth.slice(7).trim();
    if (!given) return false;
    const a = Buffer.from(given, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  function sseWrite(res, name, data, eventId) {
    if (res.writableEnded) return;
    res.write(`${eventId === undefined ? '' : `id: ${eventId}\n`}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function streamJobRun(req, res, jobId, runId, url) {
    if (!jobScheduler) throw new HttpError(404, 'jobs disabled');
    let sent = Number(url.searchParams.get('from') ?? req.headers['last-event-id'] ?? 0) || 0;
    res.writeHead(200, {
      ...SECURITY,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    });
    const onLog = (chunk) => {
      if (chunk.job !== jobId || chunk.run !== runId || chunk.from < sent) return;
      sent = chunk.from + Buffer.byteLength(chunk.text);
      sseWrite(res, 'log', { text: chunk.text }, sent);
    };
    const onRun = (run) => {
      if (run.job !== jobId || run.id !== runId) return;
      sseWrite(res, 'run', run);
      if (FINISHED.includes(run.status)) close();
    };
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, 15_000);
    function close() {
      clearInterval(heartbeat);
      bus.off('job-log', onLog);
      bus.off('job-run', onRun);
      if (!res.writableEnded) {
        sseWrite(res, 'end', {});
        res.end();
      }
    }
    bus.on('job-log', onLog);
    bus.on('job-run', onRun);
    req.on('close', () => {
      clearInterval(heartbeat);
      bus.off('job-log', onLog);
      bus.off('job-run', onRun);
    });
    Promise.all([jobScheduler.readLog(jobId, runId, sent), jobScheduler.loadRun(jobId, runId)]).then(([backlog, run]) => {
      if (res.writableEnded) return;
      if (backlog.text) sseWrite(res, 'log', { text: backlog.text }, backlog.next);
      sent = Math.max(sent, backlog.next);
      if (!run) return close();
      sseWrite(res, 'run', run);
      if (FINISHED.includes(run.status)) close();
    });
  }

  async function api(req, res, url, path) {
    const method = req.method;
    if (path === '/api/health' && method === 'GET') return json(res, 200, { ok: true });

    // Public Status Page & SVG Badges (#8) — only exposed when explicitly enabled
    if (method === 'GET' && path === '/api/public/status') {
      if (!monitor || !state.config.monitor?.publicStatus?.enabled) throw new HttpError(404, 'public status disabled');
      return json(res, 200, monitor.getPublicStatus());
    }
    const badgeMatch = /^\/api\/badge(?:\/([a-z0-9-]+))?\.svg$/u.exec(path);
    if (method === 'GET' && badgeMatch) {
      if (!monitor || !state.config.monitor?.publicStatus?.enabled) throw new HttpError(404, 'badges disabled');
      const pub = monitor.getPublicStatus();
      const targetId = badgeMatch[1] || null;
      let label = pub.title || 'status';
      let level = pub.overall;
      let extra = '';
      if (targetId) {
        const svc = pub.services.find((s) => s.id === targetId);
        if (!svc) throw new HttpError(404, 'no such service');
        label = svc.name || svc.id;
        level = svc.level;
        if (svc.uptime24h != null) extra = ` ${svc.uptime24h}%`;
      }
      const statusText = (level === 'ok' ? 'operational' : level === 'warn' ? 'degraded' : level === 'bad' ? 'down' : 'unknown') + extra;
      const svg = renderBadgeSvg({ label, statusText, color: BADGE_COLORS[level] || BADGE_COLORS.muted });
      return send(res, 200, svg, {
        'content-type': 'image/svg+xml; charset=utf-8',
        'cache-control': 'public, max-age=30',
        'cross-origin-resource-policy': 'cross-origin',
      });
    }

    if (path === '/api/login' && method === 'POST') {
      checkSameOrigin(req);
      return login(req, res);
    }
    const authEnabled = state.config.auth?.enabled !== false;
    const token = parseCookies(req.headers.cookie)[COOKIE];
    const fleetAuthorized = isValidFleetBearer(req, path, method);
    // Asked before sign-in too, and answered 200, so the login page does not log an error.
    if (path === '/api/session' && method === 'GET') {
      return json(res, 200, { signedIn: !authEnabled || sessions.valid(token) });
    }
    if (authEnabled && !sessions.valid(token) && !fleetAuthorized) throw new HttpError(401, 'sign in');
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
        publicStatusEnabled: Boolean(state.config.monitor?.publicStatus?.enabled),
        jobsCount: (state.config.jobs ?? []).length,
        fleetEnabled: Boolean(fleetManager && (state.config.fleet?.nodes?.length ?? 0) > 0),
        projects: state.config.projects.map((p) => {
          const units = resolveUnits(state.config, p.id);
          const prim = p.primaryUnit ? units.find((u) => u.unit === p.primaryUnit || u.id === p.primaryUnit || u.unit === `${p.primaryUnit}.service`) : null;
          return {
            id: p.id,
            name: p.name,
            primaryUnit: p.primaryUnit,
            allowControlPrimaryUnit: Boolean(prim?.allowControl),
            hasEnvFile: Boolean(p.envFile && p.allowEnvEdit !== false && state.config.ui?.allowConfigEdit !== false),
            actions: (p.actions ?? []).map((a) => ({
              id: a.id,
              label: a.label,
              confirm: Boolean(a.confirm),
              description: a.description || '',
            })),
          };
        }),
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
      return json(res, 200, await diagnoseAll(state.config, { configPath, binPath }));
    }
    if (path === '/api/doctor/fix' && method === 'POST') {
      if (!onDoctorFix) throw new HttpError(403, 'doctor fix disabled');
      try {
        const out = await onDoctorFix();
        return json(res, 200, {
          ok: true,
          restarting: Boolean(out?.needsRestart),
          output: out?.output || '',
          report: await diagnoseAll(state.config, { configPath, binPath }),
        });
      } catch (err) {
        const extra = {};
        if (err?.code) extra.code = err.code;
        if (err?.fixCommand) extra.fixCommand = err.fixCommand;
        throw new HttpError(400, err.message, Object.keys(extra).length ? extra : null);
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
    if (path === '/api/monitor/disk' && method === 'GET') {
      return json(res, 200, await getDiskBreakdown(state.config));
    }
    if (path === '/api/cron/preview' && method === 'POST') {
      const body = await readBody(req);
      const schedule = String(body?.schedule ?? '').trim();
      const err = validateCron(schedule);
      if (err) return json(res, 200, { ok: false, error: err });
      const nxt = nextRun(schedule);
      return json(res, 200, { ok: true, nextRunAt: nxt ? nxt.toISOString() : null });
    }
    if (path === '/api/fleet/test' && method === 'POST') {
      const body = await readBody(req);
      const rawUrl = String(body?.url ?? '').trim().replace(/\/+$/u, '');
      const token = String(body?.token ?? '').trim();
      if (!/^https?:\/\//iu.test(rawUrl)) return json(res, 200, { ok: false, error: 'URL must start with http:// or https://' });
      const t0 = Date.now();
      const headers = { 'X-Requested-With': 'deployed' };
      if (token) headers.Authorization = `Bearer ${token}`;
      try {
        const sumRes = await fetch(`${rawUrl}/api/monitor/summary`, { headers, signal: AbortSignal.timeout(6000) });
        if (!sumRes.ok) return json(res, 200, { ok: false, ms: Date.now() - t0, error: `HTTP ${sumRes.status}` });
        const summary = await sumRes.json();
        let projectsCount = null;
        try {
          const pRes = await fetch(`${rawUrl}/api/projects`, { headers, signal: AbortSignal.timeout(4000) });
          if (pRes.ok) {
            const pList = await pRes.json();
            if (Array.isArray(pList)) projectsCount = pList.length;
          }
        } catch {
          /* optional */
        }
        return json(res, 200, { ok: true, ms: Date.now() - t0, level: summary?.level || 'ok', projectsCount });
      } catch (err) {
        return json(res, 200, { ok: false, ms: Date.now() - t0, error: err.message || 'unreachable' });
      }
    }

    if (path === '/api/units' && method === 'GET') {
      return json(res, 200, resolveUnits(state.config, url.searchParams.get('project')));
    }
    const unitMatch = /^\/api\/units\/([^/]+)\/(status|journal|stream|control)$/u.exec(path);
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
      if (action === 'stream' && method === 'GET') {
        res.writeHead(200, {
          ...SECURITY,
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'x-accel-buffering': 'no',
        });
        const hb = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 15_000);
        const sub = streamUnitJournal(unitSpec.unit, {
          lines: Number(url.searchParams.get('lines')) || 150,
          timezone: state.config.ui?.timezone || 'local',
          onLine: (line) => sseWrite(res, 'line', { text: line }),
          onError: (msg) => sseWrite(res, 'error', { error: msg }),
          onClose: () => {
            clearInterval(hb);
            if (!res.writableEnded) {
              sseWrite(res, 'end', {});
              res.end();
            }
          },
        });
        req.on('close', () => {
          clearInterval(hb);
          sub.close();
        });
        return;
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
    const logStreamMatch = /^\/api\/logs\/([a-zA-Z0-9._-]+)\/stream$/u.exec(path);
    if (logStreamMatch && method === 'GET') {
      const logs = resolveLogs(state.config, url.searchParams.get('project'));
      const entry = logs[logStreamMatch[1]];
      if (!entry) throw new HttpError(404, 'no such log');
      res.writeHead(200, {
        ...SECURITY,
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        'x-accel-buffering': 'no',
      });
      const hb = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 15_000);
      const sub = streamLogFile(entry.path, {
        onChunk: (text) => sseWrite(res, 'log', { text }),
        onError: (msg) => sseWrite(res, 'error', { error: msg }),
      });
      req.on('close', () => {
        clearInterval(hb);
        sub.close();
      });
      return;
    }
    const logMatch = /^\/api\/logs\/([a-zA-Z0-9._-]+)$/u.exec(path);
    if (logMatch && method === 'GET') {
      const logs = resolveLogs(state.config, url.searchParams.get('project'));
      const entry = logs[logMatch[1]];
      if (!entry) throw new HttpError(404, 'no such log');
      return json(res, 200, { id: entry.id, label: entry.label, text: readLogFile(entry.path) });
    }

    // Scheduled Jobs (#9)
    if (path === '/api/jobs' && method === 'GET') {
      if (!jobScheduler) return json(res, 200, []);
      return json(res, 200, await jobScheduler.list());
    }
    const jobMatch = /^\/api\/jobs\/([a-z0-9-]+)(?:\/(run|cancel)|\/runs\/([0-9a-f-]+)(?:\/(log|stream))?)?$/u.exec(path);
    if (jobMatch) {
      if (!jobScheduler) throw new HttpError(404, 'jobs disabled');
      const [, jobId, action, runId, sub] = jobMatch;
      try {
        if (action === 'run' && method === 'POST') return json(res, 202, await jobScheduler.runNow(jobId));
        if (action === 'cancel' && method === 'POST') {
          jobScheduler.cancel(jobId);
          return json(res, 202, { ok: true });
        }
        if (method !== 'GET') throw new HttpError(405, 'use GET');
        if (!runId) return json(res, 200, await jobScheduler.detail(jobId));
        if (sub === 'stream') return streamJobRun(req, res, jobId, runId, url);
        if (sub === 'log') return json(res, 200, await jobScheduler.readLog(jobId, runId, Number(url.searchParams.get('from')) || 0));
        const run = await jobScheduler.loadRun(jobId, runId);
        if (!run) throw new HttpError(404, 'no such job run');
        return json(res, 200, run);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        if (err.code === 'CONFLICT') throw new HttpError(409, err.message);
        if (/^no job/u.test(err.message)) throw new HttpError(404, err.message);
        throw err;
      }
    }

    // Multi-server Fleet (#10)
    if (path === '/api/fleet' && method === 'GET') {
      if (!fleetManager) return json(res, 200, { ts: new Date().toISOString(), totals: { nodes: 0, online: 0, offline: 0, degraded: 0, projects: 0 }, nodes: [] });
      return json(res, 200, await fleetManager.getSnapshot());
    }
    if (path === '/api/fleet/refresh' && method === 'POST') {
      if (!fleetManager) throw new HttpError(404, 'fleet disabled');
      return json(res, 200, await fleetManager.pollNow());
    }

    if (path === '/api/config') {
      if (!configPath || state.config.ui?.allowConfigEdit === false) {
        throw new HttpError(403, 'config editor disabled');
      }
      if (method === 'GET') {
        const perm = await checkConfigWritable(configPath);
        return json(res, 200, {
          config: await readRawConfig(configPath),
          path: configPath,
          writable: perm.ok,
          fixCommand: perm.fix,
        });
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
          if (err?.code === 'EACCES' || err?.code === 'EPERM') {
            throw new HttpError(403, err.message, {
              code: err.code,
              fixCommand: `sudo deployed doctor --fix --config ${resolve(configPath)}`,
            });
          }
          throw new HttpError(400, err.message);
        }
      }
      throw new HttpError(405, 'method not allowed');
    }

    if (path === '/api/projects' && method === 'GET') return json(res, 200, await scheduler.list());
    const actionMatch = /^\/api\/projects\/([a-z0-9-]+)\/actions\/([a-z0-9-]+)$/u.exec(path);
    if (actionMatch) {
      if (method !== 'POST') throw new HttpError(405, 'use POST');
      const [, id, actionId] = actionMatch;
      const action = scheduler.runAction(id, actionId);
      return json(res, 202, { ok: true, actionId: action.id });
    }
    const envMatch = /^\/api\/projects\/([a-z0-9-]+)\/env$/u.exec(path);
    if (envMatch) {
      const [, id] = envMatch;
      const proj = scheduler.project(id);
      if (state.config.ui?.allowConfigEdit === false || !proj.envFile || proj.allowEnvEdit === false) {
        throw new HttpError(403, 'env editor disabled for this project');
      }
      if (method === 'GET') {
        const doc = await readEnvDocument(proj.envFile);
        const units = resolveUnits(state.config, id);
        const prim = proj.primaryUnit ? units.find((u) => u.unit === proj.primaryUnit || u.id === proj.primaryUnit || u.unit === `${proj.primaryUnit}.service`) : null;
        return json(res, 200, {
          ...doc,
          canRestart: Boolean(prim?.allowControl),
          primaryUnit: prim?.unit ?? proj.primaryUnit ?? null,
        });
      }
      if (method === 'PUT') {
        const body = await readBody(req, MAX_CONFIG_BODY);
        let content;
        if (typeof body?.raw === 'string') {
          content = body.raw;
        } else if (Array.isArray(body?.entries)) {
          try {
            content = serializeEnvEntries(body.entries);
          } catch (err) {
            throw new HttpError(400, err.message);
          }
        } else {
          throw new HttpError(400, 'provide entries array or raw text');
        }
        const saved = await saveEnvFile(proj.envFile, content);
        let restarted = false;
        let restartError = null;
        if (body?.restart) {
          const units = resolveUnits(state.config, id);
          const prim = proj.primaryUnit ? units.find((u) => u.unit === proj.primaryUnit || u.id === proj.primaryUnit || u.unit === `${proj.primaryUnit}.service`) : null;
          if (prim?.allowControl) {
            try {
              await controlUnit(prim, 'restart');
              restarted = true;
            } catch (err) {
              restartError = err.message;
            }
          } else {
            restartError = 'restart not permitted for primaryUnit';
          }
        }
        return json(res, 200, { ...saved, restarted, restartError });
      }
      throw new HttpError(405, 'method not allowed');
    }
    const autoDeployMatch = /^\/api\/projects\/([a-z0-9-]+)\/auto-deploy$/u.exec(path);
    if (autoDeployMatch) {
      if (method !== 'POST') throw new HttpError(405, 'use POST');
      const [, id] = autoDeployMatch;
      scheduler.project(id);
      if (!configPath || state.config.ui?.allowConfigEdit === false) {
        throw new HttpError(403, 'config editor disabled');
      }
      const body = await readBody(req);
      const enabled = Boolean(body?.enabled);
      const raw = await readRawConfig(configPath);
      const idx = (raw.projects ?? []).findIndex((p) => p.id === id);
      if (idx === -1) throw new HttpError(404, `no project "${id}"`);
      raw.projects[idx].autoDeploy = enabled;
      let nextConfig;
      try {
        nextConfig = await saveRawConfig(configPath, raw, dirname(resolve(configPath)));
      } catch (err) {
        if (err?.code === 'EACCES' || err?.code === 'EPERM') {
          throw new HttpError(403, err.message, {
            code: err.code,
            fixCommand: `sudo deployed doctor --fix --config ${resolve(configPath)}`,
          });
        }
        throw err;
      }
      state.config = nextConfig;
      state.passwordHash = nextConfig.auth?.passwordHash ?? null;
      if (onConfigReload) await onConfigReload(nextConfig);
      await scheduler.setPaused(id, false);
      return json(res, 200, { ok: true, autoDeploy: enabled });
    }
    const maintMatch = /^\/api\/projects\/([a-z0-9-]+)\/maintenance(?:\/(preview|nginx|nginx\/apply|nginx\/remove))?$/u.exec(path);
    if (maintMatch) {
      const [, id, sub] = maintMatch;
      if (!sub && method === 'POST') {
        scheduler.project(id);
        const body = await readBody(req);
        const status = await scheduler.setMaintenance(id, Boolean(body?.active));
        return json(res, 200, status);
      }
      if (sub === 'preview' && method === 'GET') {
        let proj = null;
        try {
          proj = scheduler.project(id);
        } catch (err) {
          if (!(err instanceof NotFound) || !ID.test(id)) throw err;
          proj = {
            id,
            name: id,
            strategy: 'command',
            workdir: null,
            release: {},
            maintenance: {
              enabled: true,
              dir: join(state.config.dataDir, 'maintenance'),
              title: '',
              message: '',
              retryAfterSec: 30,
              htmlFile: null,
            },
          };
        }
        const retryParam = url.searchParams.get('retryAfterSec');
        const retryNum = retryParam !== null ? Number(retryParam) : null;
        const overrideMaint = {
          ...(proj.maintenance ?? {}),
          ...(url.searchParams.has('title') ? { title: url.searchParams.get('title').slice(0, 120) } : {}),
          ...(url.searchParams.has('message') ? { message: url.searchParams.get('message').slice(0, 500) } : {}),
          ...(url.searchParams.has('htmlFile') ? { htmlFile: url.searchParams.get('htmlFile').trim() || null } : {}),
          ...(url.searchParams.has('dir') && url.searchParams.get('dir').trim() ? { dir: url.searchParams.get('dir').trim() } : {}),
          ...(retryNum !== null && Number.isInteger(retryNum) && retryNum >= 5 && retryNum <= 3600 ? { retryAfterSec: retryNum } : {}),
        };
        const mergedProj = { ...proj, maintenance: overrideMaint };
        const projectDir = proj.strategy === 'releases'
          ? (await currentRelease(proj)) || proj.release?.dir
          : proj.workdir;
        const resolved = await resolveHtmlContent(mergedProj, { projectDir, lang: state.config.ui?.lang ?? 'en' });
        return send(res, 200, resolved.html, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-security-policy':
            "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
        });
      }
      if (sub === 'nginx' && method === 'GET') {
        let proj = null;
        try {
          proj = scheduler.project(id);
        } catch (err) {
          if (!(err instanceof NotFound) || !ID.test(id)) throw err;
          proj = {
            id,
            name: id,
            maintenance: {
              dir: join(state.config.dataDir, 'maintenance'),
              retryAfterSec: 30,
            },
          };
        }
        const retryParam = url.searchParams.get('retryAfterSec');
        const retryNum = retryParam !== null ? Number(retryParam) : null;
        const overrideMaint = {
          ...(proj.maintenance ?? {}),
          ...(url.searchParams.has('dir') && url.searchParams.get('dir').trim() ? { dir: url.searchParams.get('dir').trim() } : {}),
          ...(retryNum !== null && Number.isInteger(retryNum) && retryNum >= 5 && retryNum <= 3600 ? { retryAfterSec: retryNum } : {}),
        };
        const mergedProj = { ...proj, maintenance: overrideMaint };
        const configs = await discoverNginxConfigs(mergedProj);
        return json(res, 200, {
          ok: true,
          snippet: renderNginxSnippet(mergedProj),
          paths: maintenancePaths(mergedProj),
          configs,
        });
      }
      if (sub === 'nginx/remove' && method === 'POST') {
        const proj = scheduler.project(id);
        const body = await readBody(req);
        const nginxConfigPath = typeof body?.configPath === 'string' && body.configPath.trim() ? body.configPath.trim() : null;
        try {
          const result = await removeMaintenanceFromNginx(proj, {
            configPath: nginxConfigPath,
            dataDir: state.config.dataDir,
            appConfigPath: configPath,
            binPath,
            nodePath: process.execPath,
          });
          return json(res, 200, result);
        } catch (err) {
          const extra = {};
          if (err?.code) extra.code = err.code;
          if (err?.fixCommand) extra.fixCommand = err.fixCommand;
          const status = err?.code === 'EACCES' || err?.code === 'EPERM' || err?.code === 'SUDOERS_REQUIRED' ? 403 : 400;
          throw new HttpError(status, err.message, Object.keys(extra).length ? extra : null);
        }
      }
      if (sub === 'nginx/apply' && method === 'POST') {
        const proj = scheduler.project(id);
        const body = await readBody(req);
        const retryNum = body?.retryAfterSec !== undefined ? Number(body.retryAfterSec) : null;
        const overrideMaint = {
          ...(proj.maintenance ?? {}),
          ...(typeof body?.dir === 'string' && body.dir.trim() ? { dir: body.dir.trim() } : {}),
          ...(retryNum !== null && Number.isInteger(retryNum) && retryNum >= 5 && retryNum <= 3600 ? { retryAfterSec: retryNum } : {}),
        };
        const mergedProj = { ...proj, maintenance: overrideMaint };
        let nginxConfigPath = typeof body?.configPath === 'string' && body.configPath.trim() ? body.configPath.trim() : null;
        if (!nginxConfigPath) {
          const configs = await discoverNginxConfigs(mergedProj);
          if (configs.length === 0) {
            throw new HttpError(400, 'No nginx site config with "location / {" found on this server');
          }
          nginxConfigPath = configs[0].path;
        }
        try {
          const result = await applyMaintenanceToNginx(mergedProj, {
            configPath: nginxConfigPath,
            dataDir: state.config.dataDir,
            appConfigPath: configPath,
            binPath,
            nodePath: process.execPath,
          });
          return json(res, 200, result);
        } catch (err) {
          const extra = {};
          if (err?.code) extra.code = err.code;
          if (err?.fixCommand) extra.fixCommand = err.fixCommand;
          const status = err?.code === 'EACCES' || err?.code === 'EPERM' || err?.code === 'SUDOERS_REQUIRED' ? 403 : 400;
          throw new HttpError(status, err.message, Object.keys(extra).length ? extra : null);
        }
      }
      throw new HttpError(405, 'method not allowed');
    }
    const m = /^\/api\/projects\/([a-z0-9-]+)(?:\/(deploy|cancel|rollback|pause)|\/(timings|pending|refs)|\/runs\/([0-9a-f-]+)(?:\/(log|stream)|\/steps\/(\d+)\/log)?)?$/u.exec(path);
    if (!m) throw new HttpError(404, 'not found');
    const [, id, action, subFlag, runId, sub, stepIdx] = m;
    if (action) {
      if (method !== 'POST') throw new HttpError(405, 'use POST');
      if (action === 'deploy') {
        const body = await readBody(req);
        const skipSteps = Array.isArray(body?.skipSteps) ? body.skipSteps.filter((s) => typeof s === 'string') : [];
        const fromStep = Number.isInteger(body?.fromStep) && body.fromStep >= 0 ? body.fromStep : 0;
        const ref = typeof body?.ref === 'string' && body.ref.trim() ? body.ref.trim() : null;
        scheduler.deploy(id, { skipSteps, fromStep, ref });
      } else if (action === 'pause') {
        const body = await readBody(req);
        const result = await scheduler.setPaused(id, Boolean(body?.paused), body?.reason || '');
        return json(res, 200, result);
      } else if (action === 'cancel') scheduler.cancel(id);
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
    if (subFlag === 'refs') {
      return json(res, 200, await scheduler.refs(id));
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
    if (path === '/status' && req.method === 'GET') {
      if (!state.config.monitor?.publicStatus?.enabled) throw new HttpError(404, 'public status disabled');
      const statusFile = files.get('/status.html');
      return send(res, 200, statusFile.body, { 'content-type': statusFile.type, 'cache-control': 'no-cache' });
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
      json(res, status, {
        error: status === 500 ? 'internal error' : error.message,
        ...(error instanceof HttpError && error.extra ? error.extra : {}),
      });
    });
  });
}
