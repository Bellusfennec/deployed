import { fmtDayKey, fmtSec, t } from './i18n.js';
import { icon } from './icons.js';
import { ensureChartTooltip } from './views.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs = {}, children = []) => {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== null && v !== undefined) el.setAttribute(k, String(v));
  }
  for (const c of children) el.append(c);
  return el;
};

const getChartMode = () => {
  try {
    const m = localStorage.getItem('deployed.chartMode');
    return ['bars', 'line', 'stats'].includes(m) ? m : 'bars';
  } catch {
    return 'bars';
  }
};
const setChartMode = (m) => {
  try {
    localStorage.setItem('deployed.chartMode', m);
  } catch {
    /* ignore */
  }
};

export function barsSvg(pts, slots = 30, onSelect = null) {
  const n = Math.max(pts.length, slots);
  const w = 100 / n;
  const max = Math.max(1e-9, ...pts.map((p) => p.v || 0));
  const h = (v) => (v > 0 ? Math.max(1.5, (v / max) * 26) : 0);
  const groups = pts.map((p, i) => {
    const x = (n - pts.length + i) * w + w * 0.15;
    const bw = w * 0.7;
    const H = h(p.v);
    const F = Math.min(H, h(p.f));
    const cls = i === pts.length - 1 ? 'last' : '';
    const kids = [];
    if (H > F) kids.push(svgEl('rect', { class: cls, x, y: 26 - H, width: bw, height: H - F, rx: 0.6 }));
    if (F) kids.push(svgEl('rect', { class: 'f', x, y: 26 - F, width: bw, height: F, rx: 0.6 }));
    const gAttrs = { 'data-tip': p.tip || '' };
    if (p.runId && onSelect) gAttrs.class = 'bar-click';
    const g = svgEl('g', gAttrs, kids);
    if (p.runId && onSelect) g.addEventListener('click', () => onSelect(p.runId, p.commit));
    return g;
  });
  return svgEl('svg', { viewBox: '0 0 100 26', preserveAspectRatio: 'none' }, groups);
}

export function lineSvg(pts, slots = 30, onSelect = null, medVal = null) {
  if (!pts.length) return svgEl('svg', { viewBox: '0 0 100 26' });
  const n = Math.max(pts.length, slots);
  const w = 100 / n;
  const max = Math.max(1e-9, ...pts.map((p) => p.v || 0));
  const yOf = (val) => 23.5 - Math.min(20, ((val || 0) / max) * 20);
  const coords = pts.map((p, i) => ({
    x: (n - pts.length + i + 0.5) * w,
    slotX: (n - pts.length + i) * w,
    y: yOf(p.v),
    p,
  }));
  const kids = [];
  if (medVal != null && medVal > 0) {
    const ym = yOf(medVal);
    kids.push(svgEl('line', { class: 'line-med', x1: coords[0].x, y1: ym, x2: coords[coords.length - 1].x, y2: ym }));
  }
  if (coords.length > 1) {
    const linePts = coords.map((c) => `${c.x.toFixed(2)},${c.y.toFixed(2)}`).join(' ');
    const areaPts = `${coords[0].x.toFixed(2)},24.5 ${linePts} ${coords[coords.length - 1].x.toFixed(2)},24.5`;
    kids.push(svgEl('polygon', { class: 'line-area', points: areaPts }));
    kids.push(svgEl('polyline', { class: 'line-path', points: linePts }));
  }
  for (let i = 0; i < coords.length; i++) {
    const c = coords[i];
    const isLast = i === coords.length - 1;
    const hit = svgEl('rect', { class: 'line-hit', x: c.slotX.toFixed(2), y: 0, width: w.toFixed(2), height: 26 });
    const gKids = [hit];
    if (c.p.f || isLast) {
      const markH = c.p.f ? 3.2 : 2.6;
      gKids.push(
        svgEl('rect', {
          class: `line-mark${c.p.f ? ' f' : ' last'}`,
          x: (c.x - Math.min(1.1, w * 0.28)).toFixed(2),
          y: Math.max(1, Math.min(24 - markH, c.y - markH / 2)).toFixed(2),
          width: Math.min(2.2, w * 0.56).toFixed(2),
          height: markH,
          rx: 0.6,
        }),
      );
    }
    const gAttrs = { 'data-tip': c.p.tip || '' };
    if (c.p.runId && onSelect) gAttrs.class = 'bar-click';
    const g = svgEl('g', gAttrs, gKids);
    if (c.p.runId && onSelect) g.addEventListener('click', () => onSelect(c.p.runId, c.p.commit));
    kids.push(g);
  }
  return svgEl('svg', { viewBox: '0 0 100 26', preserveAspectRatio: 'none' }, kids);
}

function statsBlock(vals, formatFn) {
  const clean = vals.filter((v) => v != null && Number.isFinite(v)).sort((a, b) => a - b);
  if (!clean.length) return null;
  const min = clean[0];
  const med = clean[clean.length >> 1];
  const p95 = clean[Math.min(clean.length - 1, Math.floor(clean.length * 0.95))];
  const max = clean[clean.length - 1];
  const box = document.createElement('div');
  box.className = 'stat-grid';
  for (const [label, val] of [[t('statMin'), min], [t('statMed'), med], [t('statP95'), p95], [t('statMax'), max]]) {
    const cell = document.createElement('div');
    const lbl = document.createElement('span');
    lbl.textContent = label;
    const b = document.createElement('b');
    b.textContent = formatFn(val);
    cell.append(lbl, b);
    box.append(cell);
  }
  return box;
}

function cardEl(k, v, sub, visual = null, main = false) {
  const wrap = document.createElement('div');
  wrap.className = `card${main ? ' main' : ''}`;
  const kEl = document.createElement('div');
  kEl.className = 'k';
  kEl.textContent = k;
  const vEl = document.createElement('div');
  vEl.className = 'v';
  vEl.append(document.createTextNode(String(v)));
  if (sub) {
    const sm = document.createElement('small');
    sm.textContent = sub;
    vEl.append(sm);
  }
  wrap.append(kEl, vEl);
  if (visual) wrap.append(visual);
  return wrap;
}

const median = (arr) => {
  const a = arr.filter((x) => x != null).sort((x, y) => x - y);
  return a.length ? a[a.length >> 1] : null;
};

const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const by = (x) => (x.authors?.length ? ' · ' + x.authors.join(', ') : '');

export function whoLineEl(x, { onClick } = {}) {
  if (!x?.author) return null;
  const more = (x.count || 0) > 1 ? ` +${x.count - 1}` : '';
  const commits = x.commits || [];
  const tipLines = commits.map((c) => `${c.h}  ${c.author}  ${c.subject}`);
  if ((x.count || 0) > commits.length) tipLines.push(`… +${x.count - commits.length}`);
  if (x.files || x.ins || x.del) tipLines.push('', `${x.files || 0} files  +${x.ins || 0}  −${x.del || 0}`);
  const span = document.createElement('span');
  span.className = 'who';
  span.title = tipLines.join('\n');
  span.textContent = `${cut(x.author, 24)}: ${cut(x.subject || '', 40)}${more}`;
  if (onClick) span.addEventListener('click', onClick);
  return span;
}

const ORDER = ['total', 'fetch', 'checkout', 'update', 'install', 'migrate', 'generate', 'build', 'switch', 'restart', 'health'];

export function renderCharts(container, timings, { onSelectRun } = {}) {
  ensureChartTooltip();
  container.replaceChildren();
  if (!timings || timings.length === 0) {
    const sm = document.createElement('small');
    sm.className = 'muted';
    sm.textContent = t('noDataYet');
    container.append(sm);
    return;
  }

  let mode = getChartMode();
  const modeWrap = document.createElement('div');
  modeWrap.className = 'charts-head';
  modeWrap.style.gridColumn = '1 / -1';
  const seg = document.createElement('div');
  seg.className = 'seg-tabs mini';
  for (const [key, label, ico] of [['bars', t('viewBars'), 'barChart'], ['line', t('viewLine'), 'trendingUp'], ['stats', t('viewStats'), 'table']]) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = mode === key ? 'active' : '';
    btn.append(icon(ico, 'ico-sm'), document.createTextNode(label));
    btn.onclick = () => {
      mode = key;
      setChartMode(key);
      renderCharts(container, timings, { onSelectRun });
    };
    seg.append(btn);
  }
  const titleSpan = document.createElement('span');
  titleSpan.className = 'muted small';
  titleSpan.textContent = `${timings.length} ${t('runsCount')}`;
  modeWrap.append(titleSpan, seg);
  container.append(modeWrap);

  const renderVisual = (pts, slots, medVal, formatFn, statPts = pts) => {
    if (mode === 'line') return lineSvg(pts, slots, onSelectRun, medVal);
    if (mode === 'stats') return statsBlock(statPts.map((p) => p.v), formatFn);
    return barsSvg(pts, slots, onSelectRun);
  };

  const r = timings.slice(-30);
  const L = timings[timings.length - 1];
  const ago = Math.max(0, (Date.now() - new Date(L.ts).getTime()) / 1000);
  const tsShort = L.ts ? L.ts.slice(5, 16).replace('T', ' ') : '';
  container.append(cardEl(t('sinceLast'), fmtSec(ago), tsShort));

  const okN = r.filter((x) => x.ok).length;
  container.append(
    cardEl(
      t('successRate'),
      `${Math.round((okN / r.length) * 100)}%`,
      `${okN}/${r.length}`,
      barsSvg(
        r.map((x) => ({
          v: 1,
          f: x.ok ? 0 : 1,
          runId: x.id,
          commit: x.commit,
          tip: `${x.commit}${by(x)} · ${x.ts?.slice(0, 16).replace('T', ' ')} · ${x.ok ? 'ok' : 'failed: ' + (x.failed || []).join(', ')}`,
        })),
        30,
        onSelectRun,
      ),
    ),
  );

  // Deploys/day (14 days)
  const days = [];
  const nowSec = Math.floor(Date.now() / 1000);
  for (let i = 13; i >= 0; i--) {
    const day = fmtDayKey(nowSec - i * 86400);
    const ds = timings.filter((x) => x.ts && fmtDayKey(new Date(x.ts).getTime() / 1000) === day);
    const bad = ds.filter((x) => !x.ok).length;
    days.push({
      v: ds.length,
      f: bad,
      tip: `${day} · ${ds.length} ${t('deploysWord')}${bad ? `, ${bad} ${t('failedWord')}` : ''}`,
    });
  }
  const total14 = days.reduce((s, x) => s + x.v, 0);
  container.append(cardEl(t('deploysPerDay'), days[13].v, `${t('last14d')}: ${total14}`, renderVisual(days, 14, null, (v) => String(Math.round(v)))));

  // Step durations
  const allStepKeys = [...new Set([...ORDER, ...r.flatMap((x) => Object.keys(x.dur || {}))])].filter((k) =>
    r.some((x) => x.dur && x.dur[k] != null),
  );
  for (const k of allStepKeys) {
    const pts = r.map((x) => {
      const v = x.dur?.[k];
      const bad = x.steps?.[k] === false || (k === 'total' && !x.ok) || (k === 'health' && !x.healthy);
      return {
        v,
        f: bad ? v : 0,
        bad,
        runId: x.id,
        commit: x.commit,
        tip: `${x.commit}${by(x)} · ${x.ts?.slice(0, 16).replace('T', ' ')} · ${fmtSec(v)}${bad ? ` · ${t('failedWord')}` : ''}`,
      };
    });
    // A failed run stops early or hangs until a timeout: its time says nothing about how long a normal
    // deploy takes, so the median and the stats use the successful runs only (all runs if none succeeded).
    const okPts = pts.filter((p) => !p.bad && p.v != null);
    const basis = okPts.length ? okPts : pts;
    const excluded = okPts.length ? pts.filter((p) => p.bad && p.v != null).length : 0;
    const med = median(basis.map((p) => p.v));
    const sub = `${t('statMed')} ${fmtSec(med)}${excluded ? ` · ${t('okRunsOnly')}` : ''}`;
    container.append(cardEl(k === 'total' ? t('chartTotal') : k, fmtSec(pts[pts.length - 1].v), sub, renderVisual(pts, 30, med, fmtSec, basis), k === 'total'));
  }

  if (r.some((x) => x.healthAttempts)) {
    const pts = r.map((x) => ({
      v: x.healthAttempts || 0,
      f: x.healthy ? 0 : x.healthAttempts || 0,
      runId: x.id,
      commit: x.commit,
      tip: `${x.commit}${by(x)} · ${x.healthAttempts || 0} ${t('attemptsWord')}`,
    }));
    const maxA = Math.max(...pts.map((p) => p.v));
    container.append(cardEl(t('healthAttempts'), pts[pts.length - 1].v, `${t('statMax')} ${maxA}`, renderVisual(pts, 30, null, (v) => String(Math.round(v)))));
  }
}
