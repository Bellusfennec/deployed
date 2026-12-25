import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getUnitStatus } from './units.mjs';

const execFileAsync = promisify(execFile);

function redactUrlCreds(text) {
  return String(text ?? '').replace(/(https?:\/\/)[^/@\s]+@/giu, '$1***@');
}

function summarizeMonitor(monitor, projectId) {
  if (!monitor) return null;
  const s = monitor.getSummary(projectId);
  return { ...s, projectId };
}

/** Handles unified SSE status stream (/api/events) and settings dry-run test (/api/settings/test). */
export async function handleUxRoutes(req, res, path, method, url, ctx) {
  const { configPath, state, scheduler, monitor, versionWatcher, bus, readBody, json, HttpError, securityHeaders } = ctx;

  if (path === '/api/events' && method === 'GET') {
    const projectId = url.searchParams.get('project') || state.config.projects?.[0]?.id || 'default';
    res.writeHead(200, {
      ...securityHeaders,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    });

    let closed = false;
    let debounceTimer = null;

    const sendSnapshot = async () => {
      if (closed || res.writableEnded) return;
      try {
        const projects = scheduler.list();
        const mon = summarizeMonitor(monitor, projectId);
        const version = versionWatcher ? await versionWatcher.getStatus().catch(() => null) : null;
        const projCfg = state.config.projects.find((p) => p.id === projectId);
        const unit = projCfg?.primaryUnit
          ? { name: projCfg.primaryUnit, ...(await getUnitStatus(projCfg.primaryUnit).catch(() => ({ error: 'unavailable' }))) }
          : null;
        if (closed || res.writableEnded) return;
        res.write(`event: status\ndata: ${JSON.stringify({ projects, monitor: mon, unit, version, ts: Date.now() })}\n\n`);
      } catch {
        /* ignore transient poll error */
      }
    };

    const schedulePush = () => {
      if (closed || debounceTimer) return;
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        sendSnapshot();
      }, 200);
    };

    const pollTimer = setInterval(sendSnapshot, 5000);
    const heartbeat = setInterval(() => {
      if (!closed && !res.writableEnded) res.write(': ping\n\n');
    }, 15_000);

    if (bus) bus.on('run', schedulePush);
    req.on('close', () => {
      closed = true;
      clearInterval(pollTimer);
      clearInterval(heartbeat);
      clearTimeout(debounceTimer);
      if (bus) bus.off('run', schedulePush);
    });

    await sendSnapshot();
    return true;
  }

  if (path === '/api/settings/test' && method === 'POST') {
    if (!configPath || state.config.ui?.allowConfigEdit === false) {
      throw new HttpError(403, 'config editor disabled');
    }
    const body = await readBody(req);
    const kind = String(body?.kind ?? '');
    const t0 = Date.now();

    if (kind === 'git') {
      const repo = String(body?.repo ?? '').trim();
      const branch = String(body?.branch ?? '').trim();
      if (!repo) throw new HttpError(400, 'missing repo');
      if (repo.startsWith('-') || branch.startsWith('-')) {
        throw new HttpError(400, 'invalid git argument');
      }
      try {
        const args = ['ls-remote', '--heads', '--', repo, ...(branch ? [branch] : [])];
        const { stdout } = await execFileAsync('git', args, {
          timeout: 8000,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
          windowsHide: true,
        });
        const refs = stdout.split(/\r?\n/u).filter(Boolean).length;
        json(res, 200, { ok: true, latencyMs: Date.now() - t0, detail: `${refs} ref(s)` });
      } catch (err) {
        const msg = redactUrlCreds(err.stderr || err.message || 'git ls-remote failed').trim().slice(0, 200);
        json(res, 200, { ok: false, latencyMs: Date.now() - t0, error: msg });
      }
      return true;
    }

    if (kind === 'health') {
      const target = String(body?.url ?? '').trim();
      let parsed;
      try {
        parsed = new URL(target);
      } catch {
        throw new HttpError(400, 'invalid URL');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new HttpError(400, 'URL must use http or https');
      }
      try {
        const r = await fetch(parsed.toString(), {
          method: 'GET',
          redirect: 'follow',
          signal: AbortSignal.timeout(6000),
        });
        json(res, 200, {
          ok: r.ok,
          status: r.status,
          latencyMs: Date.now() - t0,
          error: r.ok ? null : `HTTP ${r.status}`,
        });
      } catch (err) {
        json(res, 200, {
          ok: false,
          latencyMs: Date.now() - t0,
          error: redactUrlCreds(err.message || 'request failed').slice(0, 200),
        });
      }
      return true;
    }

    throw new HttpError(400, 'invalid test kind');
  }

  return false;
}
