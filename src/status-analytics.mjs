import { getMaintenanceStatus } from './maintenance.mjs';

function escXml(str) {
  return String(str ?? '')
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}

function calcUptime(samples, ids) {
  let ok = 0;
  let total = 0;
  for (const s of samples) {
    let saw = false;
    let bad = false;
    for (const id of ids) {
      const entry = s.c?.[id];
      if (!entry) continue;
      if (entry[0] === 3) continue;
      saw = true;
      if (entry[0] === 0) bad = true;
    }
    if (saw) {
      total += 1;
      if (!bad) ok += 1;
    }
  }
  return total ? Math.round((ok / total) * 1000) / 10 : null;
}

function buildBuckets(samples, ids, startTs, windowSec, numBuckets) {
  const bucketSec = windowSec / numBuckets;
  const buckets = Array.from({ length: numBuckets }, (_, i) => ({
    t0: Math.floor(startTs + i * bucketSec),
    t1: Math.floor(startTs + (i + 1) * bucketSec),
    ok: 0,
    bad: 0,
    warn: 0,
    total: 0,
    ms_sum: 0,
    ms_cnt: 0,
  }));
  for (const s of samples) {
    const ts = s.ts ?? 0;
    if (ts < startTs) continue;
    const idx = Math.min(numBuckets - 1, Math.max(0, Math.floor((ts - startTs) / bucketSec)));
    const b = buckets[idx];
    let saw = false;
    let anyBad = false;
    let anyWarn = false;
    let maxMs = null;
    for (const cid of ids) {
      const entry = s.c?.[cid];
      if (!entry) continue;
      const code = entry[0];
      if (code === 3) continue;
      saw = true;
      if (code === 0) anyBad = true;
      else if (code === 2) anyWarn = true;
      if (typeof entry[1] === 'number' && Number.isFinite(entry[1])) {
        maxMs = maxMs == null ? entry[1] : Math.max(maxMs, entry[1]);
      }
    }
    if (saw) {
      b.total += 1;
      if (anyBad) b.bad += 1;
      else if (anyWarn) b.warn += 1;
      else b.ok += 1;
      if (maxMs != null) {
        b.ms_sum += maxMs;
        b.ms_cnt += 1;
      }
    }
  }
  return buckets.map(({ ms_sum, ms_cnt, ...rest }) => ({
    ...rest,
    ms_avg: ms_cnt > 0 ? Math.round(ms_sum / ms_cnt) : null,
  }));
}

function calcP95(buckets) {
  const vals = buckets.map((b) => b.ms_avg).filter((v) => v != null && Number.isFinite(v)).sort((a, b) => a - b);
  if (!vals.length) return null;
  return vals[Math.min(vals.length - 1, Math.floor(vals.length * 0.95))];
}

function buildTimeline7d(services, nowSec) {
  const days = [];
  const byDay = new Map();
  for (let i = 0; i < 7; i++) {
    const key = new Date((nowSec - i * 86400) * 1000).toISOString().slice(0, 10);
    const group = { day: key, items: [] };
    days.push(group);
    byDay.set(key, group);
  }
  for (const svc of services) {
    for (const inc of svc.incidents || []) {
      const key = new Date((inc.start ?? nowSec) * 1000).toISOString().slice(0, 10);
      const group = byDay.get(key);
      if (group) {
        group.items.push({
          serviceId: svc.id,
          serviceName: svc.name,
          start: inc.start,
          end: inc.end,
          duration: inc.duration,
          ongoing: inc.ongoing,
          isDeploy: inc.isDeploy,
        });
      }
    }
  }
  for (const group of days) group.items.sort((a, b) => (b.start ?? 0) - (a.start ?? 0));
  return days;
}

/** Builds rich public status payload with 24h/7d/30d buckets, maintenance state, p95, and 7d timeline. */
export function buildPublicStatus({ config, samples = [], latest = {}, computeIncidents, maintenanceMap = {} } = {}) {
  const cfg = config.monitor?.publicStatus ?? { enabled: false };
  const allowList = Array.isArray(cfg.projects) && cfg.projects.length > 0 ? new Set(cfg.projects) : null;
  const now = Math.floor(Date.now() / 1000);
  const t24 = now - 86400;
  const t7 = now - 7 * 86400;
  const t30 = now - 30 * 86400;
  const win24 = samples.filter((s) => (s.ts ?? 0) >= t24);
  const win7 = samples.filter((s) => (s.ts ?? 0) >= t7);
  const win30 = samples.filter((s) => (s.ts ?? 0) >= t30);

  const services = [];
  for (const p of config.projects) {
    if (allowList && !allowList.has(p.id)) continue;
    const pid = p.id;
    const diag = latest.diagByProject?.[pid];
    const projChecks = latest.checksByProject?.[pid] ?? [];
    const checkIds = projChecks.map((c) => c.id);
    const lastHttp = [...projChecks].reverse().find((c) => c.ok && c.ms != null);

    const buckets24h = buildBuckets(win24, checkIds, t24, 86400, 48);
    const buckets7d = buildBuckets(win7, checkIds, t7, 7 * 86400, 42);
    const buckets30d = buildBuckets(win30, checkIds, t30, 30 * 86400, 30);

    const rawIncidents = computeIncidents ? computeIncidents(win7, p, projChecks) : [];
    const incidents = rawIncidents.slice(0, 12).map((inc) => ({
      start: inc.start,
      end: inc.end,
      duration: inc.dur ?? Math.max(0, (inc.end ?? inc.start) - inc.start),
      ongoing: Boolean(inc.ongoing),
      isDeploy: Boolean(inc.is_deploy),
      cause: inc.is_deploy ? 'deploy' : 'disruption',
    }));

    const maint = maintenanceMap[pid] || null;
    const isMaint = Boolean(maint?.active);
    services.push({
      id: pid,
      name: p.name || pid,
      level: isMaint ? 'maintenance' : (diag?.level || 'muted'),
      maintenance: isMaint ? {
        active: true,
        reason: maint.reason || 'manual',
        title: p.maintenance?.title || '',
        message: p.maintenance?.message || '',
      } : null,
      uptime24h: calcUptime(win24, checkIds),
      uptime7d: calcUptime(win7, checkIds),
      uptime30d: calcUptime(win30, checkIds),
      latencyMs: lastHttp?.ms ?? null,
      latencyP95: calcP95(buckets24h),
      buckets24h,
      buckets7d,
      buckets30d,
      incidents,
    });
  }

  let overall = 'muted';
  if (services.some((s) => s.level === 'bad')) overall = 'bad';
  else if (services.some((s) => s.level === 'warn')) overall = 'warn';
  else if (services.some((s) => s.level === 'maintenance')) overall = 'maintenance';
  else if (services.some((s) => s.level === 'ok')) overall = 'ok';

  return {
    title: cfg.title || config.ui?.title || 'Status',
    description: cfg.description || '',
    overall,
    updatedAt: new Date().toISOString(),
    services,
    timeline7d: buildTimeline7d(services, now),
  };
}

/** Renders an XML-escaped RSS 2.0 feed of recent status incidents. */
export function renderStatusRss(pub, originUrl = '') {
  const title = escXml(pub.title || 'Status');
  const desc = escXml(pub.description || 'Service status updates');
  const link = escXml(originUrl || '/status');
  const items = [];
  for (const dayGroup of pub.timeline7d || []) {
    for (const it of dayGroup.items || []) {
      const state = it.ongoing ? 'Ongoing' : 'Resolved';
      const cause = it.isDeploy ? 'Deployment' : 'Disruption';
      const itemTitle = escXml(`[${state}] ${it.serviceName} — ${cause}`);
      const pubDate = new Date((it.start ?? Date.now() / 1000) * 1000).toUTCString();
      const guid = escXml(`${it.serviceId}-${it.start}`);
      const body = escXml(`${it.serviceName}: ${cause} (${state}), duration ${Math.round(it.duration || 0)}s`);
      items.push(`<item><title>${itemTitle}</title><guid isPermaLink="false">${guid}</guid><pubDate>${pubDate}</pubDate><description>${body}</description></item>`);
    }
  }
  if (!items.length) {
    items.push(`<item><title>${escXml('All systems operational')}</title><guid isPermaLink="false">status-ok-${escXml(String(pub.updatedAt || '').slice(0, 10))}</guid><pubDate>${new Date().toUTCString()}</pubDate><description>${escXml('No incidents recorded in the last 7 days.')}</description></item>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${title}</title><link>${link}</link><description>${desc}</description><lastBuildDate>${new Date().toUTCString()}</lastBuildDate>${items.join('')}</channel></rss>`;
}

/** Handles GET /api/public/status and GET /api/public/status.rss. */
export async function handlePublicStatusRoutes(req, res, path, method, _url, { monitor, state, json, send, HttpError }) {
  if (method !== 'GET' || (path !== '/api/public/status' && path !== '/api/public/status.rss')) return false;
  if (!monitor || !state.config.monitor?.publicStatus?.enabled) throw new HttpError(404, 'public status disabled');

  const maintenanceMap = {};
  for (const p of state.config.projects) {
    if (p.maintenance?.enabled) {
      maintenanceMap[p.id] = await getMaintenanceStatus(p).catch(() => null);
    }
  }
  const pub = monitor.getPublicStatus({ maintenanceMap });
  if (path === '/api/public/status.rss') {
    const rss = renderStatusRss(pub, req.headers.host ? `http://${req.headers.host}/status` : '/status');
    send(res, 200, rss, { 'content-type': 'application/rss+xml; charset=utf-8', 'cache-control': 'public, max-age=30' });
    return true;
  }
  json(res, 200, pub);
  return true;
}
