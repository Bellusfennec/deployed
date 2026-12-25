import { fmtRelative, fmtSec, t } from './i18n.js';
import { icon } from './icons.js';
import { h } from './views.js';

/** Computes SLA summary metrics (downtime, outage count, MTTR, streak) from monitor payload. */
export function computeSlaStats(d) {
  const incs = Array.isArray(d?.incidents) ? d.incidents : [];
  const outages = incs.filter((x) => !x.is_deploy);
  const downtimeSec = outages.reduce((sum, x) => sum + Math.max(0, Number(x.dur) || 0), 0);
  const outageCount = outages.length;
  const mttrSec = outageCount > 0 ? Math.round(downtimeSec / outageCount) : 0;
  const nowSec = Math.floor(Date.now() / 1000);
  let streakSec = null;
  if (outageCount > 0) {
    const ongoing = outages.some((x) => x.ongoing);
    if (ongoing) streakSec = 0;
    else {
      const latestEnd = Math.max(...outages.map((x) => Number(x.end ?? x.start) || 0));
      streakSec = latestEnd > 0 ? Math.max(0, nowSec - latestEnd) : null;
    }
  } else if (Array.isArray(d?.hostSeries) && d.hostSeries.length > 1) {
    const t0 = Number(d.hostSeries[0].t ?? d.hostSeries[0].ts);
    if (Number.isFinite(t0) && t0 > 0) streakSec = Math.max(0, nowSec - t0);
  }
  return { downtimeSec, outageCount, mttrSec, streakSec };
}

/** Renders compact SLA summary strip with stateful icons inside the Monitor banner. */
export function renderSlaBar(d) {
  const s = computeSlaStats(d);
  const item = (ico, lbl, val, cls = '', tip = null) =>
    h('span', { class: `sla-item${cls ? ` ${cls}` : ''}`, title: tip || null }, icon(ico, `ico-sm${cls === 'ok' ? ' sla-ico-ok' : cls === 'bad' ? ' sla-ico-bad' : ''}`), `${lbl}:`, h('b', null, val));
  return h(
    'div',
    { class: 'sla-strip' },
    item('clock', t('slaDowntime'), fmtSec(s.downtimeSec), s.downtimeSec > 0 ? 'warn' : 'ok'),
    item(s.outageCount > 0 ? 'alertTriangle' : 'shieldCheck', t('slaIncidents'), String(s.outageCount), s.outageCount > 0 ? 'bad' : 'ok'),
    s.outageCount > 0 ? item('refresh', t('slaMttr'), fmtSec(s.mttrSec), '', t('tipMttr')) : null,
    s.streakSec != null ? item('activity', t('slaStreak'), fmtSec(s.streakSec), s.streakSec === 0 ? 'bad' : 'ok') : null,
  );
}

/** Computes median, p95, max, and recent degradation delta from bucket latencies. */
export function computeCheckLatencyStats(buckets = []) {
  const vals = (buckets || []).map((b) => b?.ms_avg).filter((v) => v != null && Number.isFinite(v) && v >= 0);
  if (!vals.length) return { med: null, p95: null, max: null, degraded: false, pctDelta: 0 };
  const sorted = [...vals].sort((a, b) => a - b);
  const med = Math.round(sorted[sorted.length >> 1]);
  const p95 = Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]);
  const max = Math.round(sorted[sorted.length - 1]);
  let degraded = false;
  let pctDelta = 0;
  if (vals.length >= 8 && med >= 5) {
    const tail = vals.slice(-Math.max(2, Math.floor(vals.length * 0.1)));
    const tailAvg = tail.reduce((s, v) => s + v, 0) / tail.length;
    pctDelta = Math.round(((tailAvg - med) / med) * 100);
    if (pctDelta >= 60 && tailAvg - med >= 20) degraded = true;
  }
  return { med, p95, max, degraded, pctDelta };
}

/** Finds the most recent failed bucket for a check row. */
export function findLastCheckError(buckets = []) {
  for (let i = (buckets || []).length - 1; i >= 0; i--) {
    const b = buckets[i];
    if (b && b.bad > 0) {
      return {
        t0: b.t0,
        t1: b.t1,
        err: b.err || 'error',
        agoText: fmtRelative(b.t1 ?? b.t0),
      };
    }
  }
  return null;
}

/** Calculates free disk GB and rough days-to-full forecast from hostSeries. */
export function computeDiskForecast(host = {}, hostSeries = []) {
  const total = Number(host.disk_total_gb);
  const used = Number(host.disk_used_gb);
  const freeGb = Number.isFinite(total) && Number.isFinite(used) ? Math.max(0, Math.round((total - used) * 10) / 10) : null;
  let daysToFull = null;
  const pts = (hostSeries || []).filter((x) => x && x.disk != null && Number.isFinite(Number(x.t ?? x.ts)));
  if (pts.length >= 4 && Number.isFinite(host.disk_pct) && host.disk_pct < 99.5) {
    const first = pts[0];
    const last = pts[pts.length - 1];
    const dtDays = (Number(last.t ?? last.ts) - Number(first.t ?? first.ts)) / 86400;
    const dPct = Number(last.disk) - Number(first.disk);
    if (dtDays >= 0.04 && dPct >= 0.5) {
      const ratePerDay = dPct / dtDays;
      const days = Math.round((100 - Number(host.disk_pct)) / ratePerDay);
      if (days >= 1 && days <= 365) daysToFull = days;
    }
  }
  return { freeGb, daysToFull };
}

/** Formats loadavg (single value + trend arrow colored vs cores) and host uptime label. */
export function formatHostLoad(host = {}) {
  const parts = [host.load, host.load5, host.load15].filter((x) => x != null && Number.isFinite(x));
  const trendSym = host.load != null && host.load15 != null
    ? (host.load > host.load15 * 1.25 && host.load - host.load15 >= 0.2 ? ' ↗' : host.load < host.load15 * 0.75 && host.load15 - host.load >= 0.2 ? ' ↘' : '')
    : '';
  const loadText = host.load != null && Number.isFinite(host.load) ? `load ${host.load}${trendSym}` : '';
  const cores = Number(host.cores) || 0;
  const loadCls = cores > 0 && Number.isFinite(host.load) ? (host.load > cores ? 'bad' : host.load >= cores * 0.7 ? 'warn' : '') : '';
  const loadTip = cores > 0 && parts.length ? `${parts.join(' / ')} — ${t('tipLoadAvg', cores)}` : '';
  const uptimeText = Number.isFinite(host.uptime_sec) && host.uptime_sec > 0 ? t('hostUptime', fmtSec(host.uptime_sec)) : '';
  return { loadText, loadCls, loadTip, uptimeText };
}

/** Computes ±15m before/after latency and CPU delta around a deploy timestamp. */
export function computeDeployImpact(depTs, hostSeries = [], appBuckets = []) {
  if (!Number.isFinite(depTs)) return '';
  const win = 900;
  const avg = (arr, fn) => {
    const vals = arr.map(fn).filter((v) => v != null && Number.isFinite(v));
    return vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : null;
  };
  const bLat = avg(appBuckets.filter((b) => b.t1 >= depTs - win && b.t1 <= depTs), (b) => b.ms_avg);
  const aLat = avg(appBuckets.filter((b) => b.t0 >= depTs && b.t0 <= depTs + win), (b) => b.ms_avg);
  const bCpu = avg(hostSeries.filter((x) => (x.t ?? x.ts) >= depTs - win && (x.t ?? x.ts) <= depTs), (x) => x.cpu);
  const aCpu = avg(hostSeries.filter((x) => (x.t ?? x.ts) >= depTs && (x.t ?? x.ts) <= depTs + win), (x) => x.cpu);

  let latTxt = '';
  if (bLat != null && aLat != null && bLat >= 1) {
    const diff = Math.round(((aLat - bLat) / bLat) * 100);
    latTxt = `${Math.round(bLat)}→${Math.round(aLat)}ms (${diff >= 0 ? '+' : ''}${diff}%)`;
  }
  let cpuTxt = '';
  if (bCpu != null && aCpu != null) {
    cpuTxt = `CPU ${Math.round(bCpu)}→${Math.round(aCpu)}%`;
  }
  return latTxt || cpuTxt ? t('deployImpact', latTxt || '—', cpuTxt) : '';
}

/** Renders a crisp animated SVG countdown ring with full freshness tooltip. */
export function createScanProgressBar(intervalSec = 30, updatedTs = Date.now()) {
  const sec = Math.max(5, Number(intervalSec) || 30);
  const NS = 'http://www.w3.org/2000/svg';
  const r = 6;
  const circ = 2 * Math.PI * r;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'scan-ring');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const bg = document.createElementNS(NS, 'circle');
  bg.setAttribute('class', 'scan-ring-bg');
  bg.setAttribute('cx', '8');
  bg.setAttribute('cy', '8');
  bg.setAttribute('r', String(r));
  const fg = document.createElementNS(NS, 'circle');
  fg.setAttribute('class', 'scan-ring-fg');
  fg.setAttribute('cx', '8');
  fg.setAttribute('cy', '8');
  fg.setAttribute('r', String(r));
  fg.setAttribute('stroke-dasharray', circ.toFixed(2));
  svg.append(bg, fg);
  const lbl = h('span');
  const el = h('span', { class: 'scan-meta' }, svg, lbl);

  const tick = () => {
    const elapsed = Math.max(0, Math.floor((Date.now() - updatedTs) / 1000));
    const rem = Math.max(0, sec - (elapsed % sec));
    const frac = (sec - rem) / sec;
    fg.setAttribute('stroke-dashoffset', (circ * (1 - frac)).toFixed(2));
    lbl.textContent = fmtSec(rem);
    el.title = t('nextScanIn', fmtSec(elapsed), fmtSec(rem));
  };
  tick();
  const timer = setInterval(() => {
    if (!el.isConnected) {
      clearInterval(timer);
      return;
    }
    tick();
  }, 1000);
  return { el, destroy: () => clearInterval(timer) };
}
