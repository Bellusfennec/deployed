import { fmtDateTime, fmtSec, fmtTime, getLang, t } from './i18n.js';
import { icon } from './icons.js';
import { ensureChartTooltip, h, helpTip, showToast } from './views.js';
import { highlightMonitorIncident } from './ux-polish.js';
import { computeCheckLatencyStats, computeDeployImpact, computeDiskForecast, findLastCheckError, formatHostLoad, renderSlaBar } from './monitor-ux.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs = {}, children = []) => {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== null && v !== undefined) el.setAttribute(k, String(v));
  }
  for (const c of children) el.append(c);
  return el;
};

function deployMarkersOverlay(deploys, t0, t1, height, projectId, { hostSeries = [], appBuckets = [] } = {}) {
  if (!Array.isArray(deploys) || deploys.length === 0 || !Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0) return [];
  const span = t1 - t0, out = [];
  for (const dep of deploys) {
    if (!Number.isFinite(dep.ts) || dep.ts < t0 || dep.ts > t1) continue;
    const x = ((dep.ts - t0) / span) * 100;
    const cls = dep.kind === 'rollback' ? 'dm-rollback' : dep.status === 'failed' ? 'dm-fail' : 'dm-ok';
    const impact = computeDeployImpact(dep.ts, hostSeries, appBuckets);
    const tip = `${fmtTime(dep.ts)} · ${t('deployMarkerTip', dep.kind, dep.sha, dep.subject, dep.author)}${impact ? ` · ${impact}` : ''}`;
    const g = svgEl('g', { class: `deploy-marker ${cls}`, 'data-tip': tip }, [
      svgEl('line', { x1: x.toFixed(2), y1: 0, x2: x.toFixed(2), y2: height }),
      svgEl('rect', { class: 'dm-hit', x: Math.max(0, x - 1.2).toFixed(2), y: 0, width: 2.4, height }),
      svgEl('circle', { cx: x.toFixed(2), cy: 2.4, r: 1.5 }),
    ]);
    if (projectId && dep.id) g.addEventListener('click', (e) => { e.stopPropagation(); location.hash = `#/p/${projectId}/r/${dep.id}`; });
    out.push(g);
  }
  return out;
}

function sparkSvg(vals, maxVal = 100, mode = 'bars', { unit = '%', timestamps = [], deploys = [], projectId = null, hostSeries = [] } = {}) {
  const clean = vals.map((v) => (v == null ? 0 : v));
  if (!clean.length) return svgEl('svg', { viewBox: '0 0 100 26' });
  const w = 100 / clean.length;
  const mx = Math.max(maxVal, ...clean, 1);
  const t0 = timestamps.length ? timestamps[0] : null;
  const t1 = timestamps.length ? timestamps[timestamps.length - 1] : null;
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
      const hit = svgEl('rect', { class: 'line-hit', x: c.slotX.toFixed(2), y: 0, width: w.toFixed(2), height: 26 });
      const gKids = [hit];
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
      kids.push(svgEl('g', { 'data-tip': tipFor(c.v, i) }, gKids));
    }
    kids.push(...deployMarkersOverlay(deploys, t0, t1, 26, projectId, { hostSeries }));
    return svgEl('svg', { viewBox: '0 0 100 26', preserveAspectRatio: 'none' }, kids);
  }
  const groups = [];
  clean.forEach((v, i) => {
    const hh = v > 0 ? Math.max(1.5, (v / mx) * 26) : 0;
    if (!hh) return;
    const rect = svgEl('rect', {
      class: i === clean.length - 1 ? 'last' : '',
      x: i * w + w * 0.15,
      y: 26 - hh,
      width: w * 0.7,
      height: hh,
      rx: 0.6,
    });
    groups.push(svgEl('g', { 'data-tip': tipFor(v, i) }, [rect]));
  });
  groups.push(...deployMarkersOverlay(deploys, t0, t1, 26, projectId, { hostSeries }));
  return svgEl('svg', { viewBox: '0 0 100 26', preserveAspectRatio: 'none' }, groups);
}

function latencyStripSvg(buckets, { deploys = [], projectId = null, hostSeries = [] } = {}) {
  if (!buckets || !buckets.length) return svgEl('svg', { class: 'strip', viewBox: '0 0 100 18' });
  const okVals = buckets.filter((b) => b.bad === 0 && b.ms_avg != null).map((b) => b.ms_avg).sort((a, b) => a - b);
  const allVals = buckets.map((b) => b.ms_avg).filter((v) => v != null).sort((a, b) => a - b);
  const baseArr = okVals.length ? okVals : allVals;
  const p95 = baseArr.length ? baseArr[Math.min(baseArr.length - 1, Math.floor(baseArr.length * 0.95))] : 10;
  const mx = Math.max(10, p95 * 1.25);
  const w = 100 / buckets.length;
  const groups = buckets.map((b, i) => {
    const tip =
      `${fmtTime(b.t0)}–${fmtTime(b.t1)}`
      + (b.ms_avg != null ? ` · avg ${b.ms_avg}ms (max ${b.ms_max}ms)` : ' · —')
      + (b.err ? ` · ${b.err}` : '');
    const kids = [];
    if (b.ms_avg != null) {
      const hh = Math.min(16, Math.max(2.5, (b.ms_avg / mx) * 16));
      const cls = b.bad > 0 ? 'ms-bar bad' : b.warn > 0 ? 'ms-bar warn' : 'ms-bar';
      kids.push(svgEl('rect', { class: cls, x: i * w + w * 0.08, y: 17 - hh, width: Math.max(0.4, w * 0.84), height: hh, rx: 0.5 }));
    } else if (b.bad > 0) {
      // Only failed probes in this slot: show the failure without pretending it has a latency.
      kids.push(svgEl('rect', { class: 'ms-bar bad', x: i * w + w * 0.08, y: 14.5, width: Math.max(0.4, w * 0.84), height: 2.5, rx: 0.5 }));
    } else {
      kids.push(svgEl('rect', { class: 'u-none', x: i * w + w * 0.08, y: 15, width: Math.max(0.4, w * 0.84), height: 2 }));
    }
    return svgEl('g', { 'data-tip': tip, 'data-t0': b.t0, 'data-t1': b.t1 }, kids);
  });
  groups.push(...deployMarkersOverlay(deploys, buckets[0].t0, buckets[buckets.length - 1].t1, 18, projectId, { hostSeries, appBuckets: buckets }));
  return svgEl('svg', { class: 'strip', viewBox: '0 0 100 18', preserveAspectRatio: 'none' }, groups);
}

function uptimeStripSvg(buckets, { deploys = [], projectId = null, hostSeries = [] } = {}) {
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
    const rect = svgEl('rect', { class: cls, x: i * w + w * 0.08, y: 1, width: Math.max(0.4, w * 0.84), height: 16, rx: 0.6 });
    return svgEl('g', { 'data-tip': tip, 'data-t0': b.t0, 'data-t1': b.t1 }, [rect]);
  });
  groups.push(...deployMarkersOverlay(deploys, buckets[0].t0, buckets[buckets.length - 1].t1, 18, projectId, { hostSeries, appBuckets: buckets }));
  return svgEl('svg', { class: 'strip', viewBox: '0 0 100 18', preserveAspectRatio: 'none' }, groups);
}

function checkUnitHref(c, projectId) {
  if (!projectId) return null;
  const target = String(c?.target || '');
  if (c?.type === 'systemd' || /\.service$/u.test(target)) {
    const unitId = target.replace(/\.service$/u, '');
    if (unitId) return `#/p/${projectId}/units/${encodeURIComponent(unitId)}`;
  }
  return null;
}

function chainPill(c, projectId = null) {
  const cls = c.state === 'ok' ? 'ok' : c.state === 'warn' ? 'warn' : c.state === 'bad' ? 'bad' : 'muted';
  const unitHref = checkUnitHref(c, projectId);
  const props = { class: `cpill${unitHref ? ' chk-link' : ''}`, title: `${c.target} · ${c.detail}` };
  if (unitHref) props.href = unitHref;
  return h(
    unitHref ? 'a' : 'span',
    props,
    h('i', { class: `dot ${cls}` }),
    c.label,
    c.ms != null ? h('span', { class: 'ms' }, `${c.ms}ms`) : null,
  );
}

function chainRow(label, items, tipText = null, projectId = null) {
  if (!items || !items.length) return null;
  const row = [h('span', { class: 'chain-lbl k-ico' }, label, tipText ? helpTip(tipText, { below: true }) : null)];
  items.forEach((item, idx) => {
    if (idx > 0) row.push(h('span', { class: 'arr' }, '→'));
    row.push(chainPill(item, projectId));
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
  const hostInfo = d.host || {};
  const tls = d.tls;
  lines.push(
    `- **Host:** CPU ${hostInfo.cpu ?? '–'}% · RAM ${hostInfo.ram_pct ?? '–'}% (${hostInfo.ram_used_gb ?? '?'}/${hostInfo.ram_total_gb ?? '?'} GB) · Disk ${hostInfo.disk_pct ?? '–'}%`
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

function groupIcon(id) {
  if (id === 'app') return 'layers';
  if (id === 'local') return 'server';
  if (id === 'lan') return 'network';
  if (id === 'ext') return 'globe';
  return 'activity';
}
function localizeGroupTitle(g) {
  if (g.id === 'local') return t('monGroupLocal');
  if (g.id === 'lan') return t('monGroupLan');
  if (g.id === 'ext') return t('monGroupExt');
  return g.title;
}

function localizeDiagnosis(diag = {}) {
  if (getLang() !== 'ru') return diag;
  let title = diag.title || '—';
  let detail = diag.detail || '';
  if (title === 'All checks healthy') title = t('diagAllOk');
  else if (title === 'Waiting for first probe…') title = t('diagWaiting');
  else if (title === 'High host resource usage') title = t('diagHighHost');
  else if (title === 'Host lost external internet access') title = t('diagNoInternet');
  else if (title === 'LAN host reachability issues') title = t('diagLanIssues');
  else {
    let m;
    if ((m = /^TLS certificate expiring soon for (.+?) \((\d+)d left\)$/u.exec(title))) title = t('diagTlsExpiring', m[1], m[2]);
    else if ((m = /^TLS certificate expired for (.+?)$/u.exec(title))) title = t('diagTlsExpired', m[1]);
    else if ((m = /^Local service issue: (.+?)$/u.exec(title))) title = t('diagLocalSvc', m[1]);
    else if ((m = /^Dependency unreachable: (.+?)$/u.exec(title))) title = t('diagDepDown', m[1]);
  }
  if (detail === 'App chain, dependencies, network, and host resources are normal.') detail = t('diagAllOkDetailChain');
  else if (detail === 'Services, network, and host resources are normal.') detail = t('diagAllOkDetail');
  else {
    let m;
    if ((m = /^Valid until (.+?)\.$/u.exec(detail))) detail = t('diagValidUntil', m[1]);
    else if ((m = /^Expired (.+?)\.$/u.exec(detail))) detail = t('diagExpiredOn', m[1]);
    else if ((m = /^Critical usage: (.+?)\.$/u.exec(detail))) detail = t('diagCriticalUsage', m[1]);
    else if ((m = /^Unreachable: (.+?)\.$/u.exec(detail))) detail = t('diagUnreachable', m[1]);
  }
  return { ...diag, title, detail };
}

export function renderMonitor(
  container,
  d,
  {
    projectId = null,
    stripMode = 'uptime',
    vitalMode = 'bars',
    showDeploys = true,
    publicStatusEnabled = false,
    onDiskClick = null,
    animateReveal = false,
    stale = false,
    incScope = 'range',
    incFilter = 'all',
    incLimit = 10,
    onIncScope = null,
    onIncFilter = null,
    onIncLimit = null,
  } = {},
) {
  ensureChartTooltip();
  container.classList.toggle('mon-stale', Boolean(stale));
  const revealCls = animateReveal ? ' mon-reveal' : '';
  const tickCls = !animateReveal && !stale ? ' mon-pulse-tick' : '';
  const diag = localizeDiagnosis(d.diagnosis || {});
  const lvl = diag.level === 'bad' ? 'bad' : diag.level === 'warn' ? 'warn' : 'ok';
  const appChain = d.chains?.app || [];
  const lastApp = appChain[appChain.length - 1];
  const pubUp = lastApp?.uptime != null ? `uptime ${lastApp.uptime}% · ` : '';
  const deploys = showDeploys ? (d.deploys || []) : [];

  const statusLink = publicStatusEnabled
    ? h('a', { class: 'btn ghost', href: 'status', target: '_blank', rel: 'noopener noreferrer' }, icon('globe', 'ico-sm'), t('publicStatus'))
    : null;
  const badgeBtn = publicStatusEnabled && projectId
    ? h(
        'button',
        {
          type: 'button',
          class: 'btn ghost',
          onclick: () => {
            const url = `${location.origin}${location.pathname.replace(/\/+$/u, '')}/api/badge/${encodeURIComponent(projectId)}.svg`;
            const md = `![${projectId} status](${url})`;
            navigator.clipboard?.writeText(md).then(() => showToast(t('badgeCopied'), 'ok')).catch(() => {});
          },
        },
        icon('shieldCheck', 'ico-sm'),
        t('copyBadge'),
      )
    : null;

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
    { class: `banner ${lvl}${revealCls}${tickCls}` },
    h(
      'div',
      { class: 'diag-top' },
      h('div', { class: 'diag-title' }, h('i', { class: `dot ${lvl}${lvl === 'bad' ? ' pulse' : ''}` }), diag.title || '—'),
      h('div', { class: 'diag-sub k-ico', title: `${d.samples} samples` }, `${pubUp}`, icon('activity', 'ico-sm'), fmtSec(d.interval), statusLink, badgeBtn, reportBtn),
    ),
    lvl !== 'ok' || d.storageWarn
      ? h('div', { class: 'diag-sub' }, lvl !== 'ok' ? (diag.detail || '') : '', d.storageWarn ? h('span', { class: 'warn' }, `${lvl !== 'ok' ? ' · ' : ''}${d.storageWarn}`) : null)
      : null,
    h('div', { class: 'chains' }, chainRow(t('trafficChain'), appChain, t('helpTrafficChain'), projectId), chainRow(t('hostNetChain'), d.chains?.net || [], t('helpHostNetChain'), projectId)),
    renderSlaBar(d),
  );

  // Vitals
  const host = d.host || {};
  const hs = d.hostSeries || [];
  const tls = d.tls;
  const clsPct = (p) => (p == null ? '' : p > 90 ? 'bad' : p > 75 ? 'warn' : '');

  const cpuVal = host.cpu ?? [...hs].reverse().find((x) => x.cpu != null)?.cpu ?? null;
  const { loadText, loadCls, loadTip, uptimeText } = formatHostLoad(host);
  const { freeGb, daysToFull } = computeDiskForecast(host, hs);
  const cpuCard = h('div', { class: 'vcard' },
    h('div', { class: 'k' }, h('span', { class: 'k-ico' }, icon('cpu', 'ico-sm'), 'CPU'), h('span', { class: 'k-ico' }, host.cores ? `${host.cores} ${t('cores')}` : '', uptimeText ? icon('clock', 'ico-sm') : null, uptimeText)),
    h('div', { class: 'v' }, cpuVal != null ? `${cpuVal}%` : '–', loadText ? h('small', { class: loadCls || null, title: loadTip || null }, loadText) : null),
    sparkSvg(hs.map((x) => x.cpu), 100, vitalMode, { timestamps: hs.map((x) => x.t ?? x.ts), deploys, projectId, hostSeries: hs }),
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
    sparkSvg(hs.map((x) => x.ram), 100, vitalMode, { timestamps: hs.map((x) => x.t ?? x.ts), deploys, projectId, hostSeries: hs }),
  );
  const diskCls = clsPct(host.disk_pct);
  const barFill = h('i', { class: diskCls });
  barFill.style.width = `${Math.min(100, host.disk_pct || 0)}%`;
  const diskCard = h(
    'div',
    {
      class: `vcard${onDiskClick ? ' clickable' : ''}`,
      title: onDiskClick ? t('diskInspectHint') : '',
      onclick: onDiskClick || undefined,
    },
    h('div', { class: 'k' }, h('span', { class: 'k-ico' }, icon('hardDrive', 'ico-sm'), 'Disk'), h('span', { class: 'k-ico' }, host.disk_used_gb != null ? `${host.disk_used_gb}/${host.disk_total_gb} GB` : '', onDiskClick ? icon('chevronRight', 'ico-sm') : null)),
    h('div', { class: `v ${diskCls}` }, host.disk_pct != null ? `${host.disk_pct}%` : '–', freeGb != null ? h('small', null, t('diskFree', freeGb)) : null, daysToFull != null ? h('span', { class: 'disk-forecast' }, t('diskForecast', daysToFull)) : null),
    h('div', { class: 'pbar' }, barFill),
  );
  const tlsCls = !tls ? 'muted' : tls.state === 'bad' ? 'bad' : tls.state === 'warn' ? 'warn' : 'ok';
  const tlsCardCls = tls?.state === 'bad' ? 'vcard tls-bad' : tls?.state === 'warn' ? 'vcard tls-warn' : 'vcard';
  const tlsVal = !tls ? '—' : tls.days != null ? `${tls.days}d` : 'err';
  const tlsSub = !tls ? 'n/a' : tls.error ? tls.error : tls.expires ? `→ ${tls.expires}` : '';
  const tlsWarnHint = tls?.warnDays === 0 ? t('tlsWarnOff') : tls?.warnDays != null ? `warn ≤ ${tls.warnDays}d` : '';
  const tlsTitle = [tls?.cn, tlsWarnHint].filter(Boolean).join(' · ');
  const tlsCard = h(
    'div',
    { class: tlsCardCls, title: tlsTitle },
    h('div', { class: 'k' }, h('span', { class: 'k-ico' }, icon(tls?.state === 'bad' || tls?.state === 'warn' ? 'shieldAlert' : 'shieldCheck', 'ico-sm'), t('tlsCert'), helpTip(t('helpTlsCard'), { below: true })), h('span', null, tls?.issuer || '')),
    h('div', { class: `v ${tlsCls}` }, h('i', { class: `dot ${tlsCls}${tls?.state === 'bad' || tls?.state === 'warn' ? ' pulse' : ''}` }), tlsVal, h('small', null, tlsSub)),
    h('div', { class: 'diag-sub' }, tls?.cn || ''),
  );
  const vitals = h('section', { class: `vitals${revealCls}` }, cpuCard, ramCard, diskCard, tlsCard);

  // Groups
  const groupTips = { host: 'helpMonHost', gateway: 'helpMonGateway', lan: 'helpMonLan', external: 'helpMonExternal', dependencies: 'helpMonDeps', deps: 'helpMonDeps', tls: 'helpMonTls' };
  const groups = h('section', { class: `groups${revealCls}` }, (d.groups || []).map((g) => {
    const items = (d.checks || []).filter((c) => c.group === g.id);
    if (!items.length) return null;
    const tipKey = groupTips[g.id];
    return h('section', { class: 'grp' }, h('div', { class: 'grp-h' }, h('span', { class: 'k-ico' }, icon(groupIcon(g.id), 'ico-sm'), localizeGroupTitle(g), tipKey ? helpTip(t(tipKey)) : null), h('span', null, d.range)),
        items.map((c) => {
          const cls = c.state === 'ok' ? 'ok' : c.state === 'warn' ? 'warn' : c.state === 'bad' ? 'bad' : 'muted';
          const upCls = c.uptime == null ? '' : c.uptime < 95 ? 'bad' : c.uptime < 99.5 ? 'warn' : 'ok';
          const unitHref = checkUnitHref(c, projectId);
          const isHttp = /^https?:\/\//iu.test(String(c.target || ''));
          const nameContent = unitHref
            ? h('a', { class: 'chk-link', href: unitHref }, c.label)
            : c.label;
          const targetNode = isHttp
            ? h('small', null, h('a', { class: 'chk-ext', href: c.target, target: '_blank', rel: 'noopener noreferrer' }, c.target, ' ', icon('externalLink', 'ico-sm')))
            : h('small', null, c.target);
          const series = d.series?.[c.id], lat = computeCheckLatencyStats(series), lastErr = findLastCheckError(series);
          const extraMeta = (lat.degraded || lastErr) ? h('div', { class: 'chk-meta-row' },
            lat.degraded ? h('span', { class: 'chk-deg-badge', title: t('tipP95') }, icon('zap', 'ico-sm deg-ico'), t('degradedLatency', lat.pctDelta)) : null,
            lastErr ? h('button', { type: 'button', class: 'chk-last-err', onclick: (e) => highlightMonitorIncident(container, { start: lastErr.t0, end: lastErr.t1 }, e.currentTarget) }, icon('alertTriangle', 'ico-sm'), t('lastErrChip', lastErr.agoText, lastErr.err)) : null,
          ) : null;
          const detTitle = [c.detail, lat.med != null ? `med ${lat.med}ms` : '', lat.p95 != null ? `p95 ${lat.p95}ms · ${t('tipP95')}` : ''].filter(Boolean).join(' · ');
          return h('div', { class: 'chk' },
            h('div', { class: 'chk-name', title: c.target }, h('i', { class: `dot ${cls}` }), nameContent, targetNode),
            h('div', { class: 'chk-det', title: detTitle }, h('b', { class: cls }, c.detail), c.ms != null ? ` · ${c.ms}ms` : '', lat.degraded ? icon('zap', 'ico-sm deg-ico') : null),
            h('div', { class: `chk-up ${upCls}` }, c.uptime != null ? `${c.uptime}%` : '–'),
            stripMode === 'latency' ? latencyStripSvg(series, { deploys, projectId, hostSeries: hs }) : uptimeStripSvg(series, { deploys, projectId, hostSeries: hs }),
            extraMeta,
          );
        }),
      );
    }),
  );

  // Incidents
  const hasAllInc = Array.isArray(d.allIncidents);
  const activeScope = incScope === 'all' && hasAllInc ? 'all' : 'range';
  const baseIncs = activeScope === 'all' ? d.allIncidents : (d.incidents || []);
  const filteredIncs =
    incFilter === 'outage' ? baseIncs.filter((x) => !x.is_deploy) : incFilter === 'deploy' ? baseIncs.filter((x) => x.is_deploy) : baseIncs;
  const visibleIncs = filteredIncs.slice(0, incLimit);

  const scopeTabs = hasAllInc
    ? h(
        'div',
        { class: 'seg-tabs mini' },
        h(
          'button',
          { type: 'button', class: activeScope === 'range' ? 'active' : '', onclick: () => onIncScope?.('range') },
          t('incScopeRange', d.range),
        ),
        h(
          'button',
          { type: 'button', class: activeScope === 'all' ? 'active' : '', onclick: () => onIncScope?.('all') },
          `${t('incScopeAll')} (${d.allIncidents.length})`,
        ),
      )
    : null;

  const filterTabs = h(
    'div',
    { class: 'seg-tabs mini' },
    ...[
      ['all', t('incFilterAll')],
      ['outage', t('incFilterOutage')],
      ['deploy', t('incFilterDeploy')],
    ].map(([k, lbl]) =>
      h('button', { type: 'button', class: incFilter === k ? 'active' : '', onclick: () => onIncFilter?.(k) }, lbl),
    ),
  );

  const incMoreBar =
    filteredIncs.length > 10
      ? h(
          'div',
          { class: 'inc-more' },
          visibleIncs.length < filteredIncs.length
            ? [
                h(
                  'button',
                  { type: 'button', class: 'btn ghost', onclick: () => onIncLimit?.(incLimit + 20) },
                  t('incShowMore', Math.min(20, filteredIncs.length - visibleIncs.length)),
                ),
                h(
                  'button',
                  { type: 'button', class: 'btn ghost', onclick: () => onIncLimit?.(filteredIncs.length) },
                  t('incShowAll', filteredIncs.length),
                ),
              ]
            : h('button', { type: 'button', class: 'btn ghost', onclick: () => onIncLimit?.(10) }, t('collapse')),
        )
      : null;

  const incTitle = activeScope === 'all' ? t('incidentsAllTitle') : `${t('incidentsFor')} ${d.range}`;
  const incBox = h(
    'section',
    { class: `inc-box${revealCls}` },
    h(
      'div',
      { class: 'grp-h inc-head' },
      h('span', { class: 'k-ico' }, icon('alertTriangle', 'ico-sm'), `${incTitle} (${filteredIncs.length})`, helpTip(t('helpIncidents'))),
      h('div', { class: 'inc-controls' }, scopeTabs, filterTabs),
    ),
    visibleIncs.length === 0
      ? h('div', { class: 'dim small' }, t('noIncidents'))
      : visibleIncs.map((x) => {
          const bCls = x.is_deploy ? 'warn' : 'bad';
          const bTxt = x.ongoing ? t('ongoing') : x.is_deploy ? t('incDeploy') : t('incOutage');
          const tmTxt = x.ongoing ? `${fmtDateTime(x.start)} → …` : `${fmtDateTime(x.start)} – ${fmtTime(x.end)}`;
          return h(
            'div',
            { class: 'inc-row', onclick: (e) => highlightMonitorIncident(container, x, e.currentTarget) },
            h('div', { class: 'inc-tm' }, tmTxt),
            h('div', { class: 'inc-dur' }, h('span', { class: `badge ${bCls}` }, x.ongoing ? h('i', { class: 'dot bad pulse' }) : null, bTxt), fmtSec(x.dur)),
            h(
              'div',
              null,
              localizeDiagnosis({ title: x.diagnosis }).title,
              (x.failed_labels || []).map((l) => h('span', { class: 'tag' }, l)),
            ),
          );
        }),
    incMoreBar,
  );

  container.replaceChildren(banner, vitals, groups, incBox);
}

/**
 * Full-stage animated Telemetry Radar for scanning / reconnecting / offline / empty states.
 * Updates in-place via `.update()` so CSS/SVG animations never reset on countdown ticks.
 */
export function createWowStage({
  mode = 'scanning',
  compact = false,
  title = '',
  subtitle = '',
  attempt = 0,
  retryInSec = null,
  showSkeleton = false,
  onRetry = null,
  actionLabel = null,
  onAction = null,
} = {}) {
  let curMode = mode;
  let curCompact = compact;
  const radarSvg = svgEl('svg', { class: 'wow-radar', viewBox: '0 0 180 180', 'aria-hidden': 'true' }, [
    svgEl('defs', {}, [
      svgEl('radialGradient', { id: 'wow-radar-glow', cx: '50%', cy: '50%', r: '50%' }, [
        svgEl('stop', { offset: '0%', 'stop-color': 'currentColor', 'stop-opacity': '0.28' }),
        svgEl('stop', { offset: '65%', 'stop-color': 'currentColor', 'stop-opacity': '0.06' }),
        svgEl('stop', { offset: '100%', 'stop-color': 'currentColor', 'stop-opacity': '0' }),
      ]),
      svgEl('linearGradient', { id: 'wow-sweep-grad', x1: '0%', y1: '0%', x2: '100%', y2: '100%' }, [
        svgEl('stop', { offset: '0%', 'stop-color': 'currentColor', 'stop-opacity': '0.45' }),
        svgEl('stop', { offset: '100%', 'stop-color': 'currentColor', 'stop-opacity': '0' }),
      ]),
    ]),
    svgEl('circle', { class: 'radar-glow', cx: '90', cy: '90', r: '84', fill: 'url(#wow-radar-glow)' }),
    svgEl('circle', { class: 'sonar-ring r1', cx: '90', cy: '90', r: '24' }),
    svgEl('circle', { class: 'sonar-ring r2', cx: '90', cy: '90', r: '24' }),
    svgEl('circle', { class: 'sonar-ring r3', cx: '90', cy: '90', r: '24' }),
    svgEl('circle', { class: 'radar-grid', cx: '90', cy: '90', r: '76' }),
    svgEl('circle', { class: 'radar-grid inner', cx: '90', cy: '90', r: '48' }),
    svgEl('line', { class: 'radar-axis', x1: '90', y1: '8', x2: '90', y2: '172' }),
    svgEl('line', { class: 'radar-axis', x1: '8', y1: '90', x2: '172', y2: '90' }),
    svgEl('circle', { class: 'orbit-cw', cx: '90', cy: '90', r: '66' }),
    svgEl('circle', { class: 'orbit-ccw', cx: '90', cy: '90', r: '38' }),
    svgEl('g', { class: 'radar-sweep' }, [
      svgEl('path', { d: 'M 90 90 L 90 14 A 76 76 0 0 1 156 52 Z', fill: 'url(#wow-sweep-grad)' }),
      svgEl('line', { class: 'radar-beam', x1: '90', y1: '90', x2: '90', y2: '14' }),
    ]),
    svgEl('g', { class: 'sat-orbit' }, [
      svgEl('circle', { class: 'sat-dot', cx: '90', cy: '24', r: '3' }),
      svgEl('circle', { class: 'sat-dot dim', cx: '156', cy: '90', r: '2.2' }),
    ]),
    svgEl('polygon', { class: 'radar-core', points: '90,74 104,82 104,98 90,106 76,98 76,82' }),
    svgEl('circle', { class: 'radar-core-dot', cx: '90', cy: '90', r: '4' }),
  ]);

  const waveSvg = svgEl('svg', { class: 'wow-wave', viewBox: '0 0 240 28', preserveAspectRatio: 'none', 'aria-hidden': 'true' }, [
    svgEl('line', { class: 'wave-base', x1: '0', y1: '14', x2: '240', y2: '14' }),
    svgEl('path', {
      class: 'wave-path',
      d: 'M0,14 L38,14 L46,14 L52,5 L58,23 L64,10 L70,14 L112,14 L118,14 L124,3 L130,25 L136,8 L142,14 L184,14 L190,14 L196,6 L202,22 L208,11 L214,14 L240,14',
    }),
  ]);

  const titleEl = h('h2', { class: 'wow-title' });
  const subEl = h('p', { class: 'wow-sub' });
  const attemptEl = h('span', { class: 'wow-badge', hidden: true });
  const countdownEl = h('span', { class: 'wow-countdown', hidden: true });
  const retryBtn = h(
    'button',
    {
      type: 'button',
      class: 'btn primary wow-retry',
      hidden: !onRetry,
      onclick: () => onRetry?.(),
    },
    icon('refresh', 'ico-sm'),
    t('connRetryNow'),
  );
  let curAction = onAction;
  const actionBtn = h(
    'button',
    {
      type: 'button',
      class: 'btn primary wow-action',
      hidden: !(actionLabel && onAction),
      onclick: () => curAction?.(),
    },
    actionLabel || '',
  );
  const metaRow = h('div', { class: 'wow-meta' }, attemptEl, countdownEl, retryBtn, actionBtn);

  const progFill = svgEl('rect', { class: 'wow-progress-fill', x: '0', y: '0', width: '100', height: '2', rx: '1' });
  const progSvg = svgEl('svg', { class: 'wow-progress', viewBox: '0 0 100 2', preserveAspectRatio: 'none', 'aria-hidden': 'true' }, [progFill]);

  const skeletonEl = h(
    'div',
    { class: 'wow-skeleton', hidden: !showSkeleton },
    h(
      'div',
      { class: 'wow-skel-vitals' },
      h('div', { class: 'wow-skel-card' }),
      h('div', { class: 'wow-skel-card' }),
      h('div', { class: 'wow-skel-card' }),
      h('div', { class: 'wow-skel-card' }),
    ),
    h(
      'div',
      { class: 'wow-skel-groups' },
      h('div', { class: 'wow-skel-group' }),
      h('div', { class: 'wow-skel-group' }),
      h('div', { class: 'wow-skel-group' }),
    ),
  );

  const el = h(
    'section',
    { class: `wow-stage mode-${mode}${compact ? ' is-compact' : ''}` },
    h('div', { class: 'wow-bg', 'aria-hidden': 'true' }),
    h(
      'div',
      { class: 'wow-core' },
      radarSvg,
      h('div', { class: 'wow-text' }, waveSvg, titleEl, subEl, metaRow),
      progSvg,
    ),
    skeletonEl,
  );

  function update(next = {}) {
    if (next.mode !== undefined) curMode = next.mode;
    if (next.compact !== undefined) curCompact = Boolean(next.compact);
    el.className = `wow-stage mode-${curMode}${curCompact ? ' is-compact' : ''}`;
    if (next.title !== undefined) titleEl.textContent = next.title;
    if (next.subtitle !== undefined) subEl.textContent = next.subtitle;
    if (next.attempt !== undefined) {
      const n = Number(next.attempt) || 0;
      attemptEl.hidden = n <= 0;
      if (n > 0) attemptEl.textContent = t('connAttempt', n);
    }
    if (next.retryInSec !== undefined) {
      const s = next.retryInSec;
      countdownEl.hidden = s == null;
      if (s != null) countdownEl.textContent = t('connNextRetry', Math.max(0, Math.ceil(s)));
    }
    if (next.progressPct !== undefined) {
      const pct = next.progressPct == null ? 100 : Math.max(0, Math.min(100, Number(next.progressPct)));
      progFill.setAttribute('width', String(pct));
    }
    if (next.showSkeleton !== undefined) {
      skeletonEl.hidden = !next.showSkeleton;
    }
    if (next.onRetry !== undefined) {
      retryBtn.hidden = !next.onRetry;
    }
    if (next.onAction !== undefined) curAction = next.onAction;
    if (next.actionLabel !== undefined) actionBtn.textContent = next.actionLabel || '';
    if (next.actionLabel !== undefined || next.onAction !== undefined) {
      actionBtn.hidden = !(actionBtn.textContent && curAction);
    }
  }

  update({ mode, title, subtitle, attempt, retryInSec, progressPct: mode === 'scanning' ? 100 : 100, showSkeleton, actionLabel, onAction });
  return { el, update };
}

/**
 * Non-destructive animated connection HUD banner displayed above preserved data.
 */
export function createConnHud({ hint = '', onRetry = null } = {}) {
  const ecgSvg = svgEl('svg', { class: 'conn-hud-ecg', viewBox: '0 0 48 20', 'aria-hidden': 'true' }, [
    svgEl('polyline', { class: 'ecg-bg', points: '0,10 12,10 16,4 20,16 24,7 28,13 32,10 48,10' }),
    svgEl('polyline', { class: 'ecg-pulse', points: '0,10 12,10 16,4 20,16 24,7 28,13 32,10 48,10' }),
  ]);
  const titleEl = h('strong', { class: 'conn-hud-title' });
  const metaEl = h('span', { class: 'conn-hud-meta' });
  const hintEl = h('div', { class: 'conn-hud-hint' }, hint);
  const retryBtn = h(
    'button',
    {
      type: 'button',
      class: 'btn conn-hud-retry',
      hidden: !onRetry,
      onclick: () => onRetry?.(),
    },
    icon('refresh', 'ico-sm'),
    t('connRetryNow'),
  );
  const fillRect = svgEl('rect', { class: 'conn-hud-fill', x: '0', y: '0', width: '100', height: '2' });
  const barSvg = svgEl('svg', { class: 'conn-hud-bar', viewBox: '0 0 100 2', preserveAspectRatio: 'none', 'aria-hidden': 'true' }, [fillRect]);

  const el = h(
    'div',
    { class: 'conn-hud', hidden: true, role: 'status', 'aria-live': 'polite' },
    h('div', { class: 'conn-hud-laser', 'aria-hidden': 'true' }),
    h(
      'div',
      { class: 'conn-hud-row' },
      ecgSvg,
      h('div', { class: 'conn-hud-body' }, h('div', { class: 'conn-hud-top' }, titleEl, metaEl), hintEl),
      retryBtn,
    ),
    barSvg,
  );

  function setState({ state = 'online', attempt = 0, retryInSec = null, cachedAgeSec = null, hint: nextHint, progressPct = null } = {}) {
    if (nextHint !== undefined) hintEl.textContent = nextHint;
    if (state === 'online') {
      el.hidden = true;
      el.className = 'conn-hud';
      return;
    }
    el.hidden = false;
    el.className = `conn-hud state-${state}`;
    if (state === 'recovered') {
      titleEl.textContent = t('connRecovered');
      metaEl.textContent = '';
      retryBtn.hidden = true;
      fillRect.setAttribute('width', '100');
      return;
    }
    titleEl.textContent = state === 'offline' ? t('noConnection') : t('connReconnecting');
    const parts = [];
    if (attempt > 0) parts.push(t('connAttempt', attempt));
    if (retryInSec != null) parts.push(t('connNextRetry', Math.max(0, Math.ceil(retryInSec))));
    if (cachedAgeSec != null && cachedAgeSec >= 0) parts.push(t('connCachedAge', Math.round(cachedAgeSec)));
    metaEl.textContent = parts.join(' · ');
    retryBtn.hidden = !onRetry;
    if (progressPct != null) {
      fillRect.setAttribute('width', String(Math.max(0, Math.min(100, progressPct))));
    } else {
      fillRect.setAttribute('width', '100');
    }
  }

  return { el, setState };
}
