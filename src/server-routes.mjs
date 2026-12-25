import { dirname, join, resolve } from 'node:path';
import { ID, readRawConfig, saveRawConfig } from './config.mjs';
import { checkConfigWritable, diagnoseAll } from './doctor.mjs';
import {
  applyMaintenanceToNginx,
  discoverNginxConfigs,
  maintenancePaths,
  removeMaintenanceFromNginx,
  renderNginxSnippet,
  resolveHtmlContent,
} from './maintenance.mjs';
import { currentRelease } from './release-fs.mjs';
import { NotFound } from './scheduler.mjs';

function structuredFsError(err, HttpError, fallbackStatus = 400) {
  const extra = {};
  if (err?.code) extra.code = err.code;
  if (err?.fixCommand) extra.fixCommand = err.fixCommand;
  const status = err?.code === 'EACCES' || err?.code === 'EPERM' || err?.code === 'SUDOERS_REQUIRED'
    ? 403
    : fallbackStatus;
  return new HttpError(status, err.message, Object.keys(extra).length ? extra : null);
}

/** Handles /api/doctor, /api/doctor/fix, and /api/config routes. */
export async function handleDoctorAndConfigRoutes(req, res, path, method, _url, ctx) {
  const { configPath, binPath, state, onConfigReload, onDoctorFix, readBody, json, HttpError, maxConfigBody } = ctx;

  if (path === '/api/doctor' && method === 'GET') {
    json(res, 200, await diagnoseAll(state.config, { configPath, binPath }));
    return true;
  }
  if (path === '/api/doctor/fix' && method === 'POST') {
    if (!onDoctorFix) throw new HttpError(403, 'doctor fix disabled');
    try {
      const out = await onDoctorFix();
      json(res, 200, {
        ok: true,
        restarting: Boolean(out?.needsRestart),
        output: out?.output || '',
        report: await diagnoseAll(state.config, { configPath, binPath }),
      });
      return true;
    } catch (err) {
      throw structuredFsError(err, HttpError, 400);
    }
  }
  if (path === '/api/config') {
    if (!configPath || state.config.ui?.allowConfigEdit === false) {
      throw new HttpError(403, 'config editor disabled');
    }
    if (method === 'GET') {
      const perm = await checkConfigWritable(configPath);
      json(res, 200, {
        config: await readRawConfig(configPath),
        path: configPath,
        writable: perm.ok,
        fixCommand: perm.fix,
      });
      return true;
    }
    if (method === 'PUT') {
      const rawBody = await readBody(req, maxConfigBody);
      const nextRaw = rawBody?.config ?? rawBody;
      try {
        const nextConfig = await saveRawConfig(configPath, nextRaw, dirname(resolve(configPath)));
        state.config = nextConfig;
        state.passwordHash = nextConfig.auth?.passwordHash ?? null;
        if (onConfigReload) await onConfigReload(nextConfig);
        json(res, 200, { ok: true });
        return true;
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
  return false;
}

/** Handles /api/jobs/* and /api/fleet* routes. */
export async function handleJobAndFleetRoutes(req, res, path, method, url, ctx) {
  const { jobScheduler, fleetManager, streamJobRun, json, HttpError } = ctx;

  const jobMatch = /^\/api\/jobs\/([a-z0-9-]+)(?:\/(run|cancel)|\/runs\/([0-9a-f-]+)(?:\/(log|stream))?)?$/u.exec(path);
  if (jobMatch) {
    if (!jobScheduler) throw new HttpError(404, 'jobs disabled');
    const [, jobId, action, runId, sub] = jobMatch;
    try {
      if (action === 'run' && method === 'POST') {
        json(res, 202, await jobScheduler.runNow(jobId));
        return true;
      }
      if (action === 'cancel' && method === 'POST') {
        jobScheduler.cancel(jobId);
        json(res, 202, { ok: true });
        return true;
      }
      if (method !== 'GET') throw new HttpError(405, 'use GET');
      if (!runId) {
        json(res, 200, await jobScheduler.detail(jobId));
        return true;
      }
      if (sub === 'stream') {
        streamJobRun(req, res, jobId, runId, url);
        return true;
      }
      if (sub === 'log') {
        json(res, 200, await jobScheduler.readLog(jobId, runId, Number(url.searchParams.get('from')) || 0));
        return true;
      }
      const run = await jobScheduler.loadRun(jobId, runId);
      if (!run) throw new HttpError(404, 'no such job run');
      json(res, 200, run);
      return true;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (err.code === 'CONFLICT') throw new HttpError(409, err.message);
      if (/^no job/u.test(err.message)) throw new HttpError(404, err.message);
      throw err;
    }
  }

  if (path === '/api/fleet' && method === 'GET') {
    if (!fleetManager) {
      json(res, 200, { ts: new Date().toISOString(), totals: { nodes: 0, online: 0, offline: 0, degraded: 0, projects: 0 }, nodes: [] });
      return true;
    }
    json(res, 200, await fleetManager.getSnapshot());
    return true;
  }
  if (path === '/api/fleet/refresh' && method === 'POST') {
    if (!fleetManager) throw new HttpError(404, 'fleet disabled');
    json(res, 200, await fleetManager.pollNow());
    return true;
  }
  return false;
}

/** Handles /api/projects/:id/maintenance* routes. */
export async function handleMaintenanceRoutes(req, res, path, method, url, ctx) {
  const { configPath, binPath, state, scheduler, readBody, json, send, HttpError } = ctx;

  const maintMatch = /^\/api\/projects\/([a-z0-9-]+)\/maintenance(?:\/(preview|nginx|nginx\/apply|nginx\/remove))?$/u.exec(path);
  if (!maintMatch) return false;

  const [, id, sub] = maintMatch;
  if (!sub && method === 'POST') {
    scheduler.project(id);
    const body = await readBody(req);
    json(res, 200, await scheduler.setMaintenance(id, Boolean(body?.active)));
    return true;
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
    send(res, 200, resolved.html, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
    });
    return true;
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
    json(res, 200, {
      ok: true,
      snippet: renderNginxSnippet(mergedProj),
      paths: maintenancePaths(mergedProj),
      configs,
    });
    return true;
  }
  if (sub === 'nginx/remove' && method === 'POST') {
    const proj = scheduler.project(id);
    const body = await readBody(req);
    const nginxConfigPath = typeof body?.configPath === 'string' && body.configPath.trim() ? body.configPath.trim() : null;
    try {
      json(res, 200, await removeMaintenanceFromNginx(proj, {
        configPath: nginxConfigPath,
        dataDir: state.config.dataDir,
        appConfigPath: configPath,
        binPath,
        nodePath: process.execPath,
      }));
      return true;
    } catch (err) {
      throw structuredFsError(err, HttpError, 400);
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
      json(res, 200, await applyMaintenanceToNginx(mergedProj, {
        configPath: nginxConfigPath,
        dataDir: state.config.dataDir,
        appConfigPath: configPath,
        binPath,
        nodePath: process.execPath,
      }));
      return true;
    } catch (err) {
      throw structuredFsError(err, HttpError, 400);
    }
  }
  throw new HttpError(405, 'method not allowed');
}
