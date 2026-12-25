import { fmtDateTime, fmtRelative, fmtSec, getLang, setLang, t } from './i18n.js';
import { icon } from './icons.js';

try {
  const savedTheme = localStorage.getItem('deployed.theme');
  if (savedTheme === 'light' || savedTheme === 'dark') document.documentElement.dataset.theme = savedTheme;
} catch { /* ignore */ }

let lastData = null;
let activeRange = '24h';
let countdown = 30;
let tipEl = null;
let tipAnchor = null;

const SVG_NS = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs = {}, children = []) => {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== null && v !== undefined) el.setAttribute(k, String(v));
  for (const c of children) el.append(c);
  return el;
};

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, String(v));
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const root = document.getElementById('status-app');

function ensureTip() {
  if (tipEl) return tipEl;
  tipEl = h('div', { class: 'status-tip', hidden: true });
  document.body.append(tipEl);
  let lastPtr = 'mouse';
  const hide = () => { tipEl.hidden = true; tipAnchor = null; };
  const show = (el, x, y) => {
    const txt = el.getAttribute('data-tip');
    if (!txt) return hide();
    tipEl.textContent = txt;
    tipEl.hidden = false;
    const w = tipEl.offsetWidth || 160;
    tipEl.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, x + 10))}px`;
    tipEl.style.top = `${Math.max(8, y - 34)}px`;
  };
  document.addEventListener('pointerdown', (e) => { lastPtr = e.pointerType || 'mouse'; }, { passive: true });
  document.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'touch') return;
    const el = e.target?.closest?.('[data-tip]');
    if (!el) return hide();
    show(el, e.clientX, e.clientY);
  }, { passive: true });
  document.addEventListener('click', (e) => {
    if (lastPtr !== 'touch') return;
    const el = e.target?.closest?.('[data-tip]');
    if (!el || el === tipAnchor) return hide();
    tipAnchor = el;
    const r = el.getBoundingClientRect();
    show(el, r.left + r.width / 2, r.top);
  }, { passive: true });
  window.addEventListener('scroll', hide, { passive: true, capture: true });
  return tipEl;
}

function fmtBucketTime(sec, range) {
  const d = new Date(sec * 1000);
  if (range === '24h') return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleDateString([], { day: '2-digit', month: '2-digit' });
}

function uptimeStrip(buckets, range) {
  if (!Array.isArray(buckets) || !buckets.length) {
    return svgEl('svg', { class: 'status-strip', viewBox: '0 0 100 18', preserveAspectRatio: 'none' });
  }
  const w = 100 / buckets.length;
  const groups = buckets.map((b, i) => {
    let cls = 'u-none';
    if (b.total > 0) cls = b.bad > 0 && b.ok === 0 ? 'u-bad' : b.bad > 0 || b.warn > 0 ? 'u-warn' : 'u-ok';
    const pct = b.total > 0 ? Math.round((b.ok / b.total) * 100) : null;
    const tip = `${fmtBucketTime(b.t0, range)}–${fmtBucketTime(b.t1, range)} · `
      + (b.total > 0 ? `${pct}% (${b.ok}/${b.total}${b.ms_avg != null ? ` · ${b.ms_avg}ms` : ''})` : t('statusNoData'));
    return svgEl('g', { 'data-tip': tip }, [
      svgEl('rect', { class: cls, x: (i * w + w * 0.08).toFixed(2), y: 1, width: Math.max(0.4, w * 0.84).toFixed(2), height: 16, rx: 0.6 }),
    ]);
  });
  return svgEl('svg', { class: 'status-strip', viewBox: '0 0 100 18', preserveAspectRatio: 'none' }, groups);
}

function latencySpark(buckets) {
  const vals = (buckets || []).map((b) => b.ms_avg).filter((v) => v != null && Number.isFinite(v));
  if (vals.length < 2) return null;
  const max = Math.max(10, ...vals);
  const coords = (buckets || []).map((b, i) => {
    const x = buckets.length > 1 ? (i / (buckets.length - 1)) * 100 : 50;
    const y = b.ms_avg != null ? 20 - Math.min(18, (b.ms_avg / max) * 18) : null;
    return y != null ? { x, y } : null;
  }).filter(Boolean);
  if (coords.length < 2) return null;
  const pts = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const area = `${coords[0].x.toFixed(1)},21 ${pts} ${coords[coords.length - 1].x.toFixed(1)},21`;
  return svgEl('svg', { class: 'status-spark', viewBox: '0 0 100 22', preserveAspectRatio: 'none' }, [
    svgEl('polygon', { points: area }),
    svgEl('polyline', { points: pts }),
  ]);
}

function overallText(level) {
  if (level === 'ok') return t('statusAllOperational');
  if (level === 'warn') return t('statusDegraded');
  if (level === 'bad') return t('statusOutage');
  if (level === 'maintenance') return t('statusMaintenanceBanner');
  return t('statusUnknown');
}

function levelLabel(level) {
  if (level === 'ok') return t('statusOperational');
  if (level === 'warn') return t('statusWarn');
  if (level === 'bad') return t('statusDown');
  if (level === 'maintenance') return t('statusMaintenance');
  return t('statusPending');
}

function themeIconName() {
  const cur = document.documentElement.dataset.theme;
  return cur === 'light' ? 'sun' : cur === 'dark' ? 'moon' : 'monitor';
}

function render(data) {
  ensureTip();
  lastData = data;
  document.title = `${data.title || 'Status'} · Status`;
  const curTheme = document.documentElement.dataset.theme || 'auto';
  const themeBtn = h('button', { type: 'button', class: 'btn ghost status-ctrl-btn icon-only', title: `${t('statusThemeToggle')}: ${curTheme}`, 'aria-label': `${t('statusThemeToggle')}: ${curTheme}` }, icon(themeIconName(), 'ico-sm'));
  themeBtn.addEventListener('click', () => {
    const order = [null, 'light', 'dark'];
    const next = order[(order.indexOf(document.documentElement.dataset.theme ?? null) + 1) % 3];
    if (next) document.documentElement.dataset.theme = next;
    else delete document.documentElement.dataset.theme;
    try { if (next) localStorage.setItem('deployed.theme', next); else localStorage.removeItem('deployed.theme'); } catch { /* ignore */ }
    if (lastData) render(lastData);
  });
  const langBtn = h('button', { type: 'button', class: 'btn ghost status-ctrl-btn mono' }, icon('globe', 'ico-sm'), getLang() === 'ru' ? 'EN' : 'RU');
  langBtn.addEventListener('click', () => { setLang(getLang() === 'ru' ? 'en' : 'ru'); if (lastData) render(lastData); });

  const hero = h('header', { class: `status-hero status-${data.overall || 'muted'}` },
    h('div', { class: 'status-hero-top' },
      h('h1', { class: 'status-title', text: data.title || 'Status' }),
      h('div', { class: 'status-hero-ctrls' },
        h('span', { class: 'status-updated mono', title: fmtDateTime(data.updatedAt), text: `${t('statusUpdated')} ${fmtRelative(data.updatedAt)}` }),
        langBtn, themeBtn,
      ),
    ),
    data.description ? h('p', { class: 'status-desc', text: data.description }) : null,
    h('div', { class: 'status-banner' },
      icon(data.overall === 'ok' ? 'shieldCheck' : data.overall === 'maintenance' ? 'wrench' : data.overall === 'warn' ? 'alertTriangle' : data.overall === 'bad' ? 'shieldAlert' : 'activity', 'ico'),
      h('strong', { text: overallText(data.overall) }),
    ),
  );

  const rangeTabs = h('div', { class: 'status-range-tabs' },
    ...['24h', '7d', '30d'].map((r) => {
      const b = h('button', { type: 'button', class: activeRange === r ? 'active' : '', text: t(r === '24h' ? 'statusRange24h' : r === '7d' ? 'statusRange7d' : 'statusRange30d') });
      b.addEventListener('click', () => { activeRange = r; render(lastData); });
      return b;
    }),
  );

  const legend = h('div', { class: 'status-legend' },
    h('span', { class: 'status-legend-item' }, h('i', { class: 'status-swatch u-ok' }), t('statusLegendOk')),
    h('span', { class: 'status-legend-item' }, h('i', { class: 'status-swatch u-warn' }), t('statusLegendWarn')),
    h('span', { class: 'status-legend-item' }, h('i', { class: 'status-swatch u-bad' }), t('statusLegendBad')),
    h('span', { class: 'status-legend-item' }, h('i', { class: 'status-swatch u-none' }), t('statusLegendNone')),
  );

  const toolbar = h('div', { class: 'status-toolbar' }, rangeTabs, legend);
  const startLabel = activeRange === '24h' ? t('statusAgo24h') : activeRange === '7d' ? t('statusRange7d') : t('statusRange30d');

  const services = (data.services || []).map((svc) => {
    const dotCls = svc.level === 'ok' ? 'ok' : svc.level === 'maintenance' ? 'maintenance' : svc.level === 'warn' ? 'warn' : svc.level === 'bad' ? 'bad' : 'muted';
    const buckets = activeRange === '30d' ? (svc.buckets30d || svc.buckets24h) : activeRange === '7d' ? (svc.buckets7d || svc.buckets24h) : svc.buckets24h;
    const incCount = Array.isArray(svc.incidents) ? svc.incidents.length : 0;
    const maintBanner = svc.maintenance?.active
      ? h('div', { class: 'status-maint-banner' }, svc.maintenance.title || t('statusMaintenanceBanner'), svc.maintenance.message ? ` — ${svc.maintenance.message}` : '')
      : null;
    const metaRow = h('div', { class: 'status-svc-metrics mono' },
      h('span', { text: `${t('statusRange24h')}: ${svc.uptime24h != null ? `${svc.uptime24h}%` : '—'}` }),
      h('span', { text: `${t('statusRange7d')}: ${svc.uptime7d != null ? `${svc.uptime7d}%` : '—'}` }),
      svc.uptime30d != null ? h('span', { text: `${t('statusRange30d')}: ${svc.uptime30d}%` }) : null,
      svc.latencyMs != null ? h('span', { text: `${svc.latencyMs}ms${svc.latencyP95 != null ? ` (p95 ${svc.latencyP95}ms)` : ''}` }) : null,
      h('span', { class: `k-ico ${incCount === 0 ? 'ok' : svc.incidents.some((i) => i.ongoing) ? 'bad' : 'warn'}` }, icon(incCount === 0 ? 'shieldCheck' : 'alertTriangle', 'ico-sm'), t('statusIncCount', incCount)),
    );
    return h('section', { class: 'status-card' },
      h('div', { class: 'status-card-head' },
        h('div', { class: 'status-card-name' }, h('i', { class: `dot ${dotCls}` }), h('span', { text: svc.name || svc.id })),
        h('span', { class: `status-pill pill-${dotCls}`, text: levelLabel(svc.level) }),
      ),
      maintBanner,
      uptimeStrip(buckets, activeRange),
      latencySpark(buckets),
      h('div', { class: 'status-card-foot' }, h('span', { class: 'mono dim', text: startLabel }), metaRow, h('span', { class: 'mono dim', text: t('statusNow') })),
    );
  });

  const tlGroups = [];
  if (Array.isArray(data.timeline7d) && data.timeline7d.length > 0) {
    const anyInc = data.timeline7d.some((g) => g.items.length > 0);
    if (!anyInc) {
      tlGroups.push(h('div', { class: 'status-day-clear' }, h('i', { class: 'dot ok' }), t('statusDayClear')));
    } else {
      let quiet = [];
      const flushQuiet = () => {
        if (!quiet.length) return;
        const lbl = quiet.length === 1 ? quiet[0] : `${quiet[quiet.length - 1]} – ${quiet[0]}`;
        tlGroups.push(h('div', { class: 'status-day-group' }, h('div', { class: 'status-day-clear', text: `${lbl} · ${t('statusDayClear')}` })));
        quiet = [];
      };
      for (const g of data.timeline7d) {
        if (!g.items.length) { quiet.push(g.day); continue; }
        flushQuiet();
        tlGroups.push(h('div', { class: 'status-day-group' },
          h('div', { class: 'status-day-head', text: g.day }),
          g.items.map((it) => h('div', { class: 'status-day-row' },
            h('span', null, h('strong', { text: it.serviceName }), ` · ${it.isDeploy ? t('statusDeploy') : t('statusDisruption')}`),
            h('span', { class: `mono ${it.ongoing ? 'bad' : 'dim'}`, text: `${fmtDateTime(it.start)} · ${it.ongoing ? t('statusOngoing') : `${t('statusResolved')} (${fmtSec(it.duration || 0)})`}` }),
          )),
        ));
      }
      flushQuiet();
    }
  }
  const timeline = tlGroups.length ? h('section', { class: 'status-timeline' }, h('h3', { text: t('statusTimelineTitle') }), ...tlGroups) : null;

  const refreshBtn = h('button', { type: 'button', class: 'btn ghost status-ctrl-btn' }, icon('refresh', 'ico-sm'), t('statusRefreshNow'));
  refreshBtn.addEventListener('click', () => { countdown = 30; load(); });
  const nextEl = h('span', { class: 'scan-meta', title: t('statusRefreshNow') }, icon('refresh', 'ico-sm'), h('span', { class: 'dim mono', id: 'status-next', text: t('statusNextRefresh', countdown) }));

  const footer = h('footer', { class: 'status-footer mono dim' },
    h('div', { class: 'status-footer-links' },
      h('span', { text: t('statusPoweredBy') }),
      h('a', { href: 'api/public/status', target: '_blank', rel: 'noopener noreferrer', text: t('statusJsonApi') }),
      h('a', { href: 'api/public/status.rss', target: '_blank', rel: 'noopener noreferrer', text: t('statusRss') }),
    ),
    h('div', { class: 'status-footer-links' }, nextEl, refreshBtn),
  );

  root.replaceChildren(
    hero,
    toolbar,
    h('main', { class: 'status-grid' }, ...(services.length ? services : [h('div', { class: 'status-empty', text: t('statusNoServices') })])),
    timeline,
    footer,
  );
}

async function load() {
  try {
    const res = await fetch('api/public/status', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    render(await res.json());
  } catch (err) {
    root.replaceChildren(h('div', { class: 'status-card' }, h('h2', { text: t('statusUnavailable') }), h('p', { class: 'dim', text: err.message })));
  }
}

load();
setInterval(() => {
  countdown -= 1;
  if (countdown <= 0) { countdown = 30; load(); }
  const el = document.getElementById('status-next');
  if (el) el.textContent = t('statusNextRefresh', countdown);
}, 1000);
