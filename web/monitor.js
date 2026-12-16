import { fmtDateTime, fmtSec, fmtTime, t } from './i18n.js';
import { icon } from './icons.js';
import { h, showToast } from './views.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs = {}, children = []) => {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== null && v !== undefined) el.setAttribute(k, String(v));
  }
  for (const c of children) el.append(c);
  return el;
};

function sparkSvg(vals, maxVal = 100, mode = 'bars', { unit = '%', timestamps = [] } = {}) {
  const clean = vals.map((v) => (v == null ? 0 : v));
  if (!clean.length) return svgEl('svg', { viewBox: '0 0 100 26' });
  const w = 100 / clean.length;
  const mx = Math.max(maxVal, ...clean, 1);
  const tipFor = (v, i) => {
    const tm = timestamps[i] ? `${fmtTime(timestamps[i])} · ` : '';
    return `${tm}${v}${unit}`;
  };
  if (mode === 'line') {
    const yOf = (v) => 23.5 - Math.min(20, (v / mx) * 20);
    const coords = clean.map((v, i) => ({
      x: (i + 0.5) * w,
      slotX: i * w,
      y: yOf(v),
      v,
    }));
    const kids = [];
    const nonNull = vals.filter((v) => v != null && Number.isFinite(v)).sort((a, b) => a - b);
    if (nonNull.length > 2) {
      const med = nonNull[nonNull.length >> 1];
      const ym = yOf(med);
      kids.push(svgEl('line', { class: 'line-med', x1: coords[0].x, y1: ym, x2: coords[coords.length - 1].x, y2: ym }));
    }
    if (coords.length > 1) {
      const pts = coords.map((c) => `${c.x.toFixed(2)},${c.y.toFixed(2)}`).join(' ');
      const area = `${coords[0].x.toFixed(2)},24.5 ${pts} ${coords[coords.length - 1].x.toFixed(2)},24.5`;
      kids.push(svgEl('polygon', { class: 'line-area', points: area }));
      kids.push(svgEl('polyline', { class: 'line-path', points: pts }));
    }
    for (let i = 0; i < coords.length; i++) {
      const c = coords[i];
      const title = document.createElementNS(SVG_NS, 'title');
      title.textContent = tipFor(c.v, i);
      const hit = svgEl('rect', { class: 'line-hit', x: c.slotX.toFixed(2), y: 0, width: w.toFixed(2), height: 26 });
      const gKids = [title, hit];
      if (i === coords.length - 1) {
        const markH = 2.6;
        gKids.push(
          svgEl('rect', {
            class: 'line-mark last',
            x: (c.x - Math.min(1.1, w * 0.28)).toFixed(2),
            y: Math.max(1, Math.min(24 - markH, c.y - markH / 2)).toFixed(2),
            width: Math.min(2.2, w * 0.56).toFixed(2),
            height: markH,
            rx: 0.6,
          }),
        );
      }
      kids.push(svgEl('g', {}, gKids));
    }
    return svgEl('svg', { viewBox: '0 0 100 26', preserveAspectRatio: 'none' }, kids);
  }
  const groups = [];
  clean.forEach((v, i) => {
    const hh = v > 0 ? Math.max(1.5, (v / mx) * 26) : 0;
    if (!hh) return;
    const title = document.createElementNS(SVG_NS, 'title');
    title.textContent = tipFor(v, i);
    const rect = svgEl('rect', {
      class: i === clean.length - 1 ? 'last' : '',
      x: i * w + w * 0.15,
      y: 26 - hh,
      width: w * 0.7,
      height: hh,
      rx: 0.6,
    });
    groups.push(svgEl('g', {}, [title, rect]));
  });
  return svgEl('svg', { viewBox: '0 0 100 26', preserveAspectRatio: 'none' }, groups);
}

function latencyStripSvg(buckets) {
  if (!buckets || !buckets.length) return svgEl('svg', { class: 'strip', viewBox: '0 0 100 18' });
  const okVals = buckets.filter((b) => b.bad === 0 && b.ms_avg != null).map((b) => b.ms_avg).sort((a, b) => a - b);
  const allVals = buckets.map((b) => b.ms_avg).filter((v) => v != null).sort((a, b) => a - b);
  const baseArr = okVals.length ? okVals : allVals;
  const p95 = baseArr.length ? baseArr[Math.min(baseArr.length - 1, Math.floor(baseArr.length * 0.95))] : 10;
  const mx = Math.max(10, p95 * 1.25);
  const w = 100 / buckets.length;
  const groups = buckets.map((b, i) => {
    const title = document.createElementNS(SVG_NS, 'title');
    title.textContent =
      `${fmtTime(b.t0)}–${fmtTime(b.t1)}`
      + (b.ms_avg != null ? ` · avg ${b.ms_avg}ms (max ${b.ms_max}ms)` : ' · —')
      + (b.err ? ` · ${b.err}` : '');
    const kids = [title];
    if (b.ms_avg != null) {
      const hh = Math.min(16, Math.max(2.5, (b.ms_avg / mx) * 16));
      const cls = b.bad > 0 ? 'ms-bar bad' : b.warn > 0 ? 'ms-bar warn' : 'ms-bar';
      kids.push(svgEl('rect', { class: cls, x: i * w + w * 0.08, y: 17 - hh, width: Math.max(0.4, w * 0.84), height: hh, rx: 0.5 }));
    } else {
      kids.push(svgEl('rect', { class: 'u-none', x: i * w + w * 0.08, y: 15, width: Math.max(0.4, w * 0.84), height: 2 }));
    }
    return svgEl('g', {}, kids);
  });
  return svgEl('svg', { class: 'strip', viewBox: '0 0 100 18', preserveAspectRatio: 'none' }, groups);
}

function uptimeStripSvg(buckets) {
  if (!buckets || !buckets.length) return svgEl('svg', { class: 'strip', viewBox: '0 0 100 18' });
  const w = 100 / buckets.length;
  const groups = buckets.map((b, i) => {
    let cls = 'u-none';
    if (b.total > 0) {
      if (b.bad > 0 && b.ok === 0) cls = 'u-bad';
      else if (b.bad > 0 || b.warn > 0) cls = 'u-warn';
      else if (b.ok > 0) cls = 'u-ok';
      else cls = 'u-muted';
    }
    const up = b.ok + b.bad + b.warn;
    const pct = up ? `${Math.round((b.ok / up) * 100)}%` : '—';
    const tip = `${fmtTime(b.t0)}–${fmtTime(b.t1)} · ${pct}`
      + (b.bad > 0 ? ` · err: ${b.bad}` : '')
      + (b.ms_avg != null ? ` · avg ${b.ms_avg}ms (max ${b.ms_max}ms)` : '')
      + (b.err ? ` · ${b.err}` : '');
    const title = document.createElementNS(SVG_NS, 'title');
    title.textContent = tip;
    const rect = svgEl('rect', { class: cls, x: i * w + w * 0.08, y: 1, width: Math.max(0.4, w * 0.84), height: 16, rx: 0.6 });
    return svgEl('g', {}, [title, rect]);
  });
  return svgEl('svg', { class: 'strip', viewBox: '0 0 100 18', preserveAspectRatio: 'none' }, groups);
}

function chainPill(c) {
  const cls = c.state === 'ok' ? 'ok' : c.state === 'warn' ? 'warn' : c.state === 'bad' ? 'bad' : 'muted';
  return h(
    'span',
    { class: 'cpill', title: `${c.target} · ${c.detail}` },
    h('i', { class: `dot ${cls}` }),
    c.label,
    c.ms != null ? h('span', { class: 'ms' }, `${c.ms}ms`) : null,
  );
}

function chainRow(label, items) {
  if (!items || !items.length) return null;
  const row = [h('span', { class: 'chain-lbl' }, label)];
  items.forEach((item, idx) => {
    if (idx > 0) row.push(h('span', { class: 'arr' }, '→'));
    row.push(chainPill(item));
  });
  return h('div', { class: 'chain' }, row);
}

function buildReportMarkdown(d) {
  const diag = d.diagnosis || {};
  const lines = [
    `### ${d.projectId || 'server'} — ${diag.title || 'Monitor'} (${(diag.level || 'ok').toUpperCase()})`,
    diag.detail ? `${diag.detail}` : '',
    '',
  ];
  const appChain = (d.chains?.app || []).map((c) => `${c.label}: ${c.detail}${c.ms != null ? ` (${c.ms}ms)` : ''}`);
  if (appChain.length) lines.push(`- **Traffic:** ${appChain.join(' -> ')}`);
  const netChain = (d.chains?.net || []).map((c) => `${c.label}: ${c.detail}${c.ms != null ? ` (${c.ms}ms)` : ''}`);
  if (netChain.length) lines.push(`- **Host Net:** ${netChain.join(' -> ')}`);
  const h = d.host || {};
  const tls = d.tls;
  lines.push(
    `- **Host:** CPU ${h.cpu ?? '–'}% · RAM ${h.ram_pct ?? '–'}% (${h.ram_used_gb ?? '?'}/${h.ram_total_gb ?? '?'} GB) · Disk ${h.disk_pct ?? '–'}%`
    + (tls ? ` · TLS ${tls.days ?? '?'}d (${tls.cn})` : ''),
  );
  const badChecks = (d.checks || []).filter((c) => c.state === 'bad' || c.state === 'warn');
  if (badChecks.length) {
    lines.push('- **Issues:**');
    for (const c of badChecks) lines.push(`  - \`${c.label}\` (${c.target}): ${c.detail}`);
  }
  const incs = d.incidents || [];
  if (incs.length) {
    const x = incs[0];
    lines.push(`- **Latest incident (${d.range}):** ${fmtDateTime(x.start)} · ${fmtSec(x.dur)} · ${x.diagnosis}`);
  }
  return lines.filter((l) => l !== undefined).join('\n');
}

export function renderMonitor(container, d, { stripMode = 'uptime', vitalMode = 'bars' } = {}) {
  const diag = d.diagnosis || {};
  const lvl = diag.level === 'bad' ? 'bad' : diag.level === 'warn' ? 'warn' : 'ok';
  const appChain = d.chains?.app || [];
  const lastApp = appChain[appChain.length - 1];
  const pubUp = lastApp?.uptime != null ? `uptime ${lastApp.uptime}% · ` : '';

  const reportBtn = h(
    'button',
    {
      type: 'button',
      class: 'btn ghost',
      onclick: () => {
        navigator.clipboard?.writeText(buildReportMarkdown(d)).then(() => {
          showToast(t('reportCopied'), 'ok');
          reportBtn.replaceChildren(icon('check', 'ico-sm'), t('copyReport'));
          setTimeout(() => reportBtn.replaceChildren(icon('copy', 'ico-sm'), t('copyReport')), 1200);
        }).catch(() => {});
      },
    },
    icon('copy', 'ico-sm'),
    t('copyReport'),
  );

  const banner = h(
    'section',
    { class: `banner ${lvl}` },
    h(
      'div',
      { class: 'diag-top' },
      h('div', { class: 'diag-title' }, h('i', { class: `dot ${lvl}${lvl === 'bad' ? ' pulse' : ''}` }), diag.title || '—'),
      h('div', { class: 'diag-sub k-ico' }, `${pubUp}${d.interval}s · ${d.samples} pts`, reportBtn),
    ),
    h(
      'div',
      { class: 'diag-sub' },
      diag.detail || '',
      d.storageWarn ? h('span', { class: 'warn' }, ` · ${d.storageWarn}`) : null,
    ),
    h('div', { class: 'chains' }, chainRow(t('trafficChain'), appChain), chainRow(t('hostNetChain'), d.chains?.net || [])),
  );

  // Vitals
  const host = d.host || {};
  const hs = d.hostSeries || [];
  const tls = d.tls;
  const clsPct = (p) => (p == null ? '' : p > 90 ? 'bad' : p > 75 ? 'warn' : '');

  const cpuVal = host.cpu ?? [...hs].reverse().find((x) => x.cpu != null)?.cpu ?? null;
  const cpuCard = h(
    'div',
    { class: 'vcard' },
    h('div', { class: 'k' }, h('span', { class: 'k-ico' }, icon('cpu', 'ico-sm'), 'CPU'), h('span', null, host.cores ? `${host.cores} cores` : '')),
    h('div', { class: 'v' }, cpuVal != null ? `${cpuVal}%` : '–', host.load != null ? h('small', null, `load ${host.load}`) : null),
    sparkSvg(hs.map((x) => x.cpu), 100, vitalMode, { timestamps: hs.map((x) => x.ts) }),
  );
  const ramCard = h(
    'div',
    { class: 'vcard' },
    h('div', { class: 'k' }, h('span', { class: 'k-ico' }, icon('memory', 'ico-sm'), 'RAM'), h('span', null, host.swap_pct != null ? `swap ${host.swap_pct}%` : '')),
    h(
      'div',
      { class: 'v' },
      host.ram_pct != null ? `${host.ram_pct}%` : '–',
      host.ram_used_gb != null ? h('small', null, `${host.ram_used_gb}/${host.ram_total_gb} GB`) : null,
    ),
    sparkSvg(hs.map((x) => x.ram), 100, vitalMode, { timestamps: hs.map((x) => x.ts) }),
  );
  const diskCls = clsPct(host.disk_pct);
  const barFill = h('i', { class: diskCls });
  barFill.style.width = `${Math.min(100, host.disk_pct || 0)}%`;
  const diskCard = h(
    'div',
    { class: 'vcard' },
    h('div', { class: 'k' }, h('span', { class: 'k-ico' }, icon('hardDrive', 'ico-sm'), 'Disk'), h('span', null, host.disk_used_gb != null ? `${host.disk_used_gb}/${host.disk_total_gb} GB` : '')),
    h('div', { class: `v ${diskCls}` }, host.disk_pct != null ? `${host.disk_pct}%` : '–', host.platform && host.platform !== 'linux' ? h('small', null, host.platform) : null),
    h('div', { class: 'pbar' }, barFill),
  );
  const tlsCls = !tls ? 'muted' : tls.state === 'bad' ? 'bad' : tls.state === 'warn' ? 'warn' : 'ok';
  const tlsVal = !tls ? '—' : tls.days != null ? `${tls.days}d` : 'err';
  const tlsSub = !tls ? 'n/a' : tls.error ? tls.error : tls.expires ? `→ ${tls.expires}` : '';
  const tlsCard = h(
    'div',
    { class: 'vcard' },
    h('div', { class: 'k' }, h('span', { class: 'k-ico' }, icon(tls?.state === 'bad' || tls?.state === 'warn' ? 'shieldAlert' : 'shieldCheck', 'ico-sm'), t('tlsCert')), h('span', null, tls?.issuer || '')),
    h('div', { class: `v ${tlsCls}` }, h('i', { class: `dot ${tlsCls}` }), tlsVal, h('small', null, tlsSub)),
    h('div', { class: 'diag-sub', title: tls?.cn || '' }, tls?.cn || ''),
  );
  const vitals = h('section', { class: 'vitals' }, cpuCard, ramCard, diskCard, tlsCard);

  // Groups
  const groups = h(
    'section',
    { class: 'groups' },
    (d.groups || []).map((g) => {
      const items = (d.checks || []).filter((c) => c.group === g.id);
      if (!items.length) return null;
      return h(
        'section',
        { class: 'grp' },
        h('div', { class: 'grp-h' }, h('span', null, g.title), h('span', null, d.range)),
        items.map((c) => {
          const cls = c.state === 'ok' ? 'ok' : c.state === 'warn' ? 'warn' : c.state === 'bad' ? 'bad' : 'muted';
          const upCls = c.uptime == null ? '' : c.uptime < 95 ? 'bad' : c.uptime < 99.5 ? 'warn' : 'ok';
          return h(
            'div',
            { class: 'chk' },
            h('div', { class: 'chk-name', title: c.target }, h('i', { class: `dot ${cls}` }), c.label, h('small', null, c.target)),
            h('div', { class: 'chk-det', title: c.detail }, h('b', { class: cls }, c.detail), c.ms != null ? ` · ${c.ms}ms` : ''),
            h('div', { class: `chk-up ${upCls}` }, c.uptime != null ? `${c.uptime}%` : '–'),
            stripMode === 'latency' ? latencyStripSvg(d.series?.[c.id]) : uptimeStripSvg(d.series?.[c.id]),
          );
        }),
      );
    }),
  );

  // Incidents
  const incs = d.incidents || [];
  const incBox = h(
    'section',
    { class: 'inc-box' },
    h('div', { class: 'grp-h' }, h('span', { class: 'k-ico' }, icon('alertTriangle', 'ico-sm'), `${t('incidentsFor')} ${d.range}`), h('span', null, String(incs.length))),
    incs.length === 0
      ? h('div', { class: 'dim small' }, t('noIncidents'))
      : incs.map((x) => {
          const bCls = x.is_deploy ? 'warn' : 'bad';
          const bTxt = x.ongoing ? t('ongoing') : x.is_deploy ? t('incDeploy') : t('incOutage');
          const tmTxt = x.ongoing ? `${fmtDateTime(x.start)} → …` : `${fmtDateTime(x.start)} – ${fmtTime(x.end)}`;
          return h(
            'div',
            { class: 'inc-row' },
            h('div', { class: 'inc-tm' }, tmTxt),
            h('div', { class: 'inc-dur' }, h('span', { class: `badge ${bCls}` }, x.ongoing ? h('i', { class: 'dot bad pulse' }) : null, bTxt), fmtSec(x.dur)),
            h(
              'div',
              null,
              x.diagnosis,
              (x.failed_labels || []).map((l) => h('span', { class: 'tag' }, l)),
            ),
          );
        }),
  );

  container.replaceChildren(banner, vitals, groups, incBox);
}
