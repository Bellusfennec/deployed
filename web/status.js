import { fmtDateTime, fmtRelative, fmtSec, getLang, setLang, t } from './i18n.js';
import { icon } from './icons.js';

try {
  const savedTheme = localStorage.getItem('deployed.theme');
  if (savedTheme === 'light' || savedTheme === 'dark') {
    document.documentElement.dataset.theme = savedTheme;
  }
} catch {
  /* ignore */
}

let lastData = null;

const SVG_NS = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs = {}, children = []) => {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== null && v !== undefined) el.setAttribute(k, String(v));
  }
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

function uptimeStrip(buckets) {
  if (!Array.isArray(buckets) || buckets.length === 0) {
    return svgEl('svg', { class: 'status-strip', viewBox: '0 0 100 18', preserveAspectRatio: 'none' });
  }
  const w = 100 / buckets.length;
  const rects = buckets.map((b, i) => {
    let cls = 'u-none';
    if (b.total > 0) {
      if (b.bad > 0 && b.ok === 0) cls = 'u-bad';
      else if (b.bad > 0 || b.warn > 0) cls = 'u-warn';
      else cls = 'u-ok';
    }
    const r = svgEl('rect', {
      class: cls,
      x: (i * w + w * 0.08).toFixed(2),
      y: 1,
      width: Math.max(0.4, w * 0.84).toFixed(2),
      height: 16,
      rx: 0.7,
    });
    const pct = b.total > 0 ? Math.round((b.ok / b.total) * 100) : null;
    const title = svgEl('title', {}, [
      `${new Date(b.t0 * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} – `
      + `${new Date(b.t1 * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
      + (b.total > 0 ? ` · ${pct}% (${b.ok}/${b.total} ok${b.bad ? `, ${b.bad} err` : ''}${b.warn ? `, ${b.warn} warn` : ''})` : ' · no data'),
    ]);
    r.append(title);
    return r;
  });
  return svgEl('svg', { class: 'status-strip', viewBox: '0 0 100 18', preserveAspectRatio: 'none' }, rects);
}

function overallText(level) {
  if (level === 'ok') return t('statusAllOperational');
  if (level === 'warn') return t('statusDegraded');
  if (level === 'bad') return t('statusOutage');
  return t('statusUnknown');
}

function levelLabel(level) {
  if (level === 'ok') return t('statusOperational');
  if (level === 'warn') return t('statusWarn');
  if (level === 'bad') return t('statusDown');
  return t('statusPending');
}

function themeIconName() {
  const cur = document.documentElement.dataset.theme;
  if (cur === 'light') return 'sun';
  if (cur === 'dark') return 'moon';
  return 'monitor';
}

function render(data) {
  lastData = data;
  document.title = `${data.title || 'Status'} · Status`;
  const curTheme = document.documentElement.dataset.theme || 'auto';
  const themeBtn = h(
    'button',
    {
      type: 'button',
      class: 'btn ghost status-ctrl-btn icon-only',
      title: `${t('statusThemeToggle')}: ${curTheme}`,
      'aria-label': `${t('statusThemeToggle')}: ${curTheme}`,
    },
    icon(themeIconName(), 'ico-sm'),
  );
  themeBtn.addEventListener('click', () => {
    const order = [null, 'light', 'dark'];
    const cur = document.documentElement.dataset.theme ?? null;
    const next = order[(order.indexOf(cur) + 1) % 3];
    if (next) document.documentElement.dataset.theme = next;
    else delete document.documentElement.dataset.theme;
    try {
      if (next) localStorage.setItem('deployed.theme', next);
      else localStorage.removeItem('deployed.theme');
    } catch {
      /* ignore */
    }
    if (lastData) render(lastData);
  });
  const langBtn = h(
    'button',
    {
      type: 'button',
      class: 'btn ghost status-ctrl-btn mono',
    },
    icon('globe', 'ico-sm'),
    getLang() === 'ru' ? 'EN' : 'RU',
  );
  langBtn.addEventListener('click', () => {
    setLang(getLang() === 'ru' ? 'en' : 'ru');
    if (lastData) render(lastData);
  });

  const hero = h(
    'header',
    { class: `status-hero status-${data.overall || 'muted'}` },
    h(
      'div',
      { class: 'status-hero-top' },
      h('h1', { class: 'status-title', text: data.title || 'Status' }),
      h(
        'div',
        { class: 'status-hero-ctrls' },
        h('span', {
          class: 'status-updated mono',
          title: fmtDateTime(data.updatedAt),
          text: `${t('statusUpdated')} ${fmtRelative(data.updatedAt)}`,
        }),
        langBtn,
        themeBtn,
      ),
    ),
    data.description ? h('p', { class: 'status-desc', text: data.description }) : null,
    h(
      'div',
      { class: 'status-banner' },
      icon(data.overall === 'ok' ? 'shieldCheck' : data.overall === 'warn' ? 'alertTriangle' : data.overall === 'bad' ? 'shieldAlert' : 'activity', 'ico'),
      h('strong', { text: overallText(data.overall) }),
    ),
  );

  const services = (data.services || []).map((svc) => {
    const dotCls = svc.level === 'ok' ? 'ok' : svc.level === 'warn' ? 'warn' : svc.level === 'bad' ? 'bad' : 'muted';
    const incCount = Array.isArray(svc.incidents) ? svc.incidents.length : 0;
    const metaRow = h(
      'div',
      { class: 'status-svc-metrics mono' },
      h('span', { text: `24h: ${svc.uptime24h != null ? `${svc.uptime24h}%` : '—'}` }),
      h('span', { text: `7d: ${svc.uptime7d != null ? `${svc.uptime7d}%` : '—'}` }),
      svc.latencyMs != null ? h('span', { text: `${svc.latencyMs}ms` }) : null,
      h('span', {
        class: incCount === 0 ? 'ok' : svc.incidents.some((i) => i.ongoing) ? 'bad' : 'warn',
        text: `7d inc: ${incCount}`,
      }),
    );
    const incList = Array.isArray(svc.incidents) && svc.incidents.length > 0
      ? h(
          'div',
          { class: 'status-incidents' },
          h('div', { class: 'status-inc-title', text: t('statusRecentIncidents') }),
          ...svc.incidents.slice(0, 5).map((inc) =>
            h(
              'div',
              { class: `status-inc-row${inc.ongoing ? ' ongoing' : ''}` },
              h('span', { class: 'mono', title: fmtDateTime(inc.start), text: `${fmtDateTime(inc.start)} (${fmtRelative(inc.start)})` }),
              h('span', { text: inc.isDeploy ? t('statusDeploy') : t('statusDisruption') }),
              h('span', { class: 'mono dim', text: inc.ongoing ? t('statusOngoing') : fmtSec(inc.duration || 0) }),
            ),
          ),
        )
      : null;

    return h(
      'section',
      { class: 'status-card' },
      h(
        'div',
        { class: 'status-card-head' },
        h('div', { class: 'status-card-name' }, h('i', { class: `dot ${dotCls}` }), h('span', { text: svc.name || svc.id })),
        h('span', { class: `status-pill pill-${dotCls}`, text: levelLabel(svc.level) }),
      ),
      uptimeStrip(svc.buckets24h),
      h(
        'div',
        { class: 'status-card-foot' },
        h('span', { class: 'mono dim', text: t('statusAgo24h') }),
        metaRow,
        h('span', { class: 'mono dim', text: t('statusNow') }),
      ),
      incList,
    );
  });

  const legend = h(
    'div',
    { class: 'status-legend' },
    h('span', { class: 'status-legend-item' }, h('i', { class: 'status-swatch u-ok' }), t('statusLegendOk')),
    h('span', { class: 'status-legend-item' }, h('i', { class: 'status-swatch u-warn' }), t('statusLegendWarn')),
    h('span', { class: 'status-legend-item' }, h('i', { class: 'status-swatch u-bad' }), t('statusLegendBad')),
    h('span', { class: 'status-legend-item' }, h('i', { class: 'status-swatch u-none' }), t('statusLegendNone')),
  );

  root.replaceChildren(
    hero,
    legend,
    h('main', { class: 'status-grid' }, ...(services.length ? services : [h('div', { class: 'status-empty', text: t('statusNoServices') })])),
    h('footer', { class: 'status-footer mono dim' }, h('span', { text: 'powered by deployed' })),
  );
}

async function load() {
  try {
    const res = await fetch('api/public/status', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    render(data);
  } catch (err) {
    root.replaceChildren(
      h('div', { class: 'status-card' }, h('h2', { text: t('statusUnavailable') }), h('p', { class: 'dim', text: err.message })),
    );
  }
}

load();
setInterval(load, 30_000);
