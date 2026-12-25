import { fmtRelative, fmtSec, t } from './i18n.js';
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

/** Renders compact SLA summary strip inside the Monitor banner. */
export function renderSlaBar(d) {
  const s = computeSlaStats(d);
  const item = (lbl, val, cls = '') => h('span', { class: `sla-item${cls ? ` ${cls}` : ''}` }, `${lbl}:`, h('b', null, val));
  return h(
    'div',
    { class: 'sla-strip' },
    item(t('slaDowntime'), fmtSec(s.downtimeSec), s.downtimeSec > 0 ? 'warn' : 'ok'),
    item(t('slaIncidents'), String(s.outageCount), s.outageCount > 0 ? 'bad' : 'ok'),
    s.outageCount > 0 ? h('span', { class: 'sla-item', title: t('tipMttr') }, `${t('slaMttr')}:`, h('b', null, fmtSec(s.mttrSec))) : null,
    s.streakSec != null ? item(t('slaStreak'), fmtSec(s.streakSec), s.streakSec === 0 ? 'bad' : 'ok') : null,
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

/** Formats loadavg 1m/5m/15m (colored vs cores) and host uptime label. */
export function formatHostLoad(host = {}) {
  const parts = [host.load, host.load5, host.load15].filter((x) => x != null && Number.isFinite(x));
  const loadText = parts.length ? `load ${parts.join(' / ')}` : '';
  const cores = Number(host.cores) || 0;
  const loadCls = cores > 0 && Number.isFinite(host.load) ? (host.load > cores ? 'bad' : host.load >= cores * 0.7 ? 'warn' : '') : '';
  const loadTip = cores > 0 && loadText ? t('tipLoadAvg', cores) : '';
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

/** Renders a live ticking freshness + next-scan progress bar. */
export function createScanProgressBar(intervalSec = 30, updatedTs = Date.now()) {
  const sec = Math.max(5, Number(intervalSec) || 30);
  const lbl = h('span');
  const fill = h('div', { class: 'scan-bar-fill' });
  const el = h('span', { class: 'scan-meta' }, lbl, h('span', { class: 'scan-bar-track' }, fill));

  const tick = () => {
    const elapsed = Math.max(0, Math.floor((Date.now() - updatedTs) / 1000));
    const rem = Math.max(0, sec - (elapsed % sec));
    lbl.textContent = t('nextScanIn', fmtSec(elapsed), fmtSec(rem));
    fill.style.width = `${Math.min(100, Math.round(((sec - rem) / sec) * 100))}%`;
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
