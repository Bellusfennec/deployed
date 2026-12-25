import { renderCharts, whoLineEl } from './charts.js';
import { fmtDateTime, fmtNowTime, fmtRelative, fmtSec, fmtTime, getLang, getTimezone, setLang, setTimezone, t } from './i18n.js';
import { icon } from './icons.js';
import { analyzeRunLog, computeRunProgress } from './log-analysis.js';
import { createWowStage, renderMonitor } from './monitor.js';
import {
  archiveRunBanner,
  commitDiffCard,
  confirmButton,
  deployProgressCard,
  deploySummaryCard,
  ensureChartTooltip,
  h,
  helpTip,
  historyTable,
  LogView,
  pendingChangesBanner,
  pipelineView,
  projectState,
  releasesTable,
  showToast,
  stepName,
} from './views.js';

class AuthError extends Error {}
class ApiError extends Error {}

const BACKOFF_STEPS = [2000, 4000, 7000, 10000];
function backoffMs(failures) {
  return BACKOFF_STEPS[Math.min(Math.max(0, failures - 1), BACKOFF_STEPS.length - 1)];
}

async function apiOnce(path, { method = 'GET', body, timeoutMs = 12000, signal } = {}) {
  const ctrl = new AbortController();
  let timedOut = false;
  const onParentAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = timeoutMs > 0
    ? setTimeout(() => {
        timedOut = true;
        ctrl.abort();
      }, timeoutMs)
    : null;
  try {
    const response = await fetch(`api/${path}`, {
      method,
      credentials: 'same-origin',
      signal: ctrl.signal,
      headers: { 'X-Requested-With': 'deployed', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (response.status === 401 && path !== 'login') throw new AuthError();
    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      throw Object.assign(new ApiError(errData.error ?? response.statusText), {
        status: response.status,
        code: errData.code ?? null,
        fixCommand: errData.fixCommand ?? null,
      });
    }
    try {
      return await response.json();
    } catch {
      throw new ApiError('Invalid JSON response');
    }
  } catch (err) {
    if (timedOut) throw new ApiError('Request timeout');
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onParentAbort);
  }
}

async function api(path, opts = {}) {
  const method = opts.method ?? 'GET';
  const shouldRetry = opts.retry ?? (method === 'GET');
  try {
    return await apiOnce(path, opts);
  } catch (err) {
    if (err instanceof AuthError || !shouldRetry || opts.signal?.aborted) throw err;
    const isTransient =
      err.name === 'TypeError'
      || err.message === 'Request timeout'
      || err.message === 'Invalid JSON response'
      || err.status === 502
      || err.status === 503
      || err.status === 504;
    if (!isTransient) throw err;
    await new Promise((r) => setTimeout(r, 600));
    if (opts.signal?.aborted) throw err;
    return apiOnce(path, opts);
  }
}

const app = document.getElementById('app');

const tabStatus = { deployState: 'idle', projectName: '', monLevel: 'ok' };

function syncTabVisual() {
  const baseTitle = meta?.ui?.title || 'deployed';
  const busy = tabStatus.deployState === 'running';
  const isBad = tabStatus.deployState === 'failed' || tabStatus.monLevel === 'bad';
  const isOk = tabStatus.deployState === 'success';
  const prefix = busy ? '⏳ ' : isOk ? '✓ ' : isBad ? '✕ ' : '';
  const proj = tabStatus.projectName || currentProjectId || '';
  document.title = prefix ? `${prefix}${proj ? `${proj} · ` : ''}${baseTitle}` : `${proj ? `${proj} · ` : ''}${baseTitle}`;

  const color = busy ? '#58a6ff' : tabStatus.deployState === 'failed' || tabStatus.monLevel === 'bad' ? '#f85149' : '#3fb950';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#0d1117"/><circle cx="12" cy="12" r="6" fill="${color}"/></svg>`;
  const link = document.querySelector('link[rel="icon"]');
  if (link) link.href = `data:image/svg+xml,${encodeURIComponent(svg)}`;

  if (busy) {
    if (!topProgress) {
      topProgress = h('div', { class: 'top-progress' });
      document.body.append(topProgress);
    }
  } else if (topProgress) {
    topProgress.remove();
    topProgress = null;
  }
}

function setTabStatus(state, projectName = '') {
  tabStatus.deployState = state;
  tabStatus.projectName = projectName;
  syncTabVisual();
}
const storeGet = (k) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const storeSet = (k, v) => {
  try {
    if (v == null) localStorage.removeItem(k);
    else localStorage.setItem(k, v);
  } catch {
    /* ignore */
  }
};

let meta = null;
let view = null;
let headerTimers = [];
let headerCleanups = [];
let customCssLoaded = false;
let currentProjectId = null;
let currentTab = 'deploy';
let cmdBackdrop = null;
let topProgress = null;
let latestProjectStatuses = [];
let guardLeave = null;
let lastHash = location.hash;

function setLiveStatusVisual({ level = 'ok' } = {}) {
  tabStatus.monLevel = level || 'ok';
  syncTabVisual();
}

function closeCommandPalette() {
  if (!cmdBackdrop) return false;
  cmdBackdrop.remove();
  cmdBackdrop = null;
  return true;
}

function openCommandPalette() {
  if (cmdBackdrop) {
    closeCommandPalette();
    return;
  }
  const projects = meta?.projects ?? [];
  const pid = currentProjectId || projects[0]?.id || 'default';
  const statusMap = Object.fromEntries(latestProjectStatuses.map((s) => [s.id, s]));
  const projDot = (id) => {
    const st = statusMap[id] ? projectState(statusMap[id]) : 'idle';
    return st === 'success' ? 'ok' : st === 'failed' ? 'bad' : st === 'running' || st === 'queued' ? 'warn pulse' : 'muted';
  };
  const actions = [
    ...projects.map((p) => ({
      cat: t('switchTo'),
      label: p.name,
      dotCls: projDot(p.id),
      run: () => {
        location.hash = currentTab === 'monitor' ? `#/p/${p.id}/monitor` : currentTab === 'units' ? `#/p/${p.id}/units` : `#/p/${p.id}`;
      },
    })),
    { cat: t('goToTab'), label: t('tabDeploy'), ico: 'rocket', run: () => { location.hash = `#/p/${pid}`; } },
    ...(projects.length > 1
      ? [{ cat: t('goToTab'), label: t('tabOverview'), ico: 'layout', run: () => { location.hash = '#/overview'; } }]
      : []),
    ...(meta?.monitorEnabled !== false
      ? [{ cat: t('goToTab'), label: t('tabMonitor'), ico: 'activity', run: () => { location.hash = `#/p/${pid}/monitor`; } }]
      : []),
    { cat: t('goToTab'), label: t('tabUnits'), ico: 'terminal', run: () => { location.hash = `#/p/${pid}/units`; } },
    ...(meta?.jobsCount > 0
      ? [{ cat: t('goToTab'), label: t('tabJobs'), ico: 'clock', run: () => { location.hash = '#/jobs'; } }]
      : []),
    ...(meta?.fleetEnabled
      ? [{ cat: t('goToTab'), label: t('tabFleet'), ico: 'server', run: () => { location.hash = '#/fleet'; } }]
      : []),
    ...(meta?.allowConfigEdit
      ? [{ cat: t('goToTab'), label: t('tabSettings'), ico: 'sliders', run: () => { location.hash = '#/settings'; } }]
      : []),
    ...(meta?.allowConfigEdit
      ? [{ cat: t('goToTab'), label: t('doctorBtn'), ico: 'wrench', run: () => { location.hash = '#/settings'; } }]
      : []),
    {
      cat: t('actionRun'),
      label: `${t('deployNow')} (${pid})`,
      confirmLabel: t('confirmPaletteDeploy', pid),
      needsConfirm: true,
      ico: 'play',
      run: async () => {
        await api(`projects/${pid}/deploy`, { method: 'POST' });
        showToast(t('deployStarted'), 'ok');
      },
    },
    {
      cat: t('actionRun'),
      label: `${t('deployRef')} (${pid})`,
      ico: 'tag',
      run: () => openDeployRefModal(pid),
    },
    ...(statusMap[pid]
      ? [
          {
            cat: t('actionRun'),
            label: `${!statusMap[pid].autoDeploy || statusMap[pid].autoDeployPaused ? t('modeAuto') : t('modeManual')} (${pid})`,
            ico: !statusMap[pid].autoDeploy || statusMap[pid].autoDeployPaused ? 'play' : 'pause',
            run: async () => {
              const wantAuto = !statusMap[pid].autoDeploy || Boolean(statusMap[pid].autoDeployPaused);
              if (meta?.allowConfigEdit) {
                await api(`projects/${encodeURIComponent(pid)}/auto-deploy`, { method: 'POST', body: { enabled: wantAuto } });
              } else {
                await api(`projects/${encodeURIComponent(pid)}/pause`, { method: 'POST', body: { paused: !wantAuto } });
              }
              showToast(wantAuto ? t('autoDeployEnabled') : t('autoDeployDisabled'), wantAuto ? 'ok' : 'warn');
              route();
            },
          },
          ...(statusMap[pid].maintenance?.enabled || statusMap[pid].maintenance?.active
            ? [
                {
                  cat: t('actionRun'),
                  label: `${statusMap[pid].maintenance?.active ? t('maintTurnOff') : t('maintTurnOn')} (${pid})`,
                  needsConfirm: !statusMap[pid].maintenance?.active,
                  confirmLabel: `${t('confirmMaintOn')} Enter`,
                  ico: 'wrench',
                  run: async () => {
                    const next = !statusMap[pid].maintenance?.active;
                    await api(`projects/${encodeURIComponent(pid)}/maintenance`, { method: 'POST', body: { active: next } });
                    showToast(next ? t('maintOnToast') : t('maintOffToast'), next ? 'warn' : 'ok');
                    route();
                  },
                },
              ]
            : []),
        ]
      : []),
    ...(meta?.projects?.find((x) => x.id === pid)?.hasEnvFile
      ? [{ cat: t('actionRun'), label: `${t('envEditor')} (${pid})`, ico: 'key', run: () => openEnvEditorModal(pid) }]
      : []),
    ...((meta?.projects?.find((x) => x.id === pid)?.actions ?? []).map((a) => ({
      cat: t('actions'),
      label: `${a.label} (${pid})`,
      needsConfirm: Boolean(a.confirm),
      confirmLabel: `${a.label}? Enter`,
      ico: 'zap',
      run: async () => {
        await api(`projects/${pid}/actions/${encodeURIComponent(a.id)}`, { method: 'POST' });
        showToast(t('actionStarted', a.label), 'ok');
      },
    }))),
    ...(currentTab === 'deploy' && view?.openDrawerAction
      ? [
          { cat: t('actionRun'), label: t('history'), ico: 'history', run: () => view.openDrawerAction('history') },
          { cat: t('actionRun'), label: t('daemonLog'), ico: 'scroll', run: () => view.openDrawerAction('daemon') },
        ]
      : []),
    ...(meta?.monitorEnabled !== false
      ? [{
          cat: t('actionRun'),
          label: t('recheck').replace(/^↻\s*/u, ''),
          ico: 'refresh',
          run: async () => {
            await api(`monitor/check?project=${encodeURIComponent(pid)}`, { method: 'POST' });
            showToast('OK', 'ok');
          },
        }]
      : []),
    {
      cat: t('actionRun'),
      label: `${t('theme')}: ${document.documentElement.dataset.theme || 'auto'}`,
      ico: themeIconName(),
      run: () => cycleTheme(),
    },
    {
      cat: t('actionRun'),
      label: `${t('language')}: ${getLang() === 'ru' ? 'EN' : 'RU'}`,
      ico: 'sliders',
      run: () => {
        setLang(getLang() === 'ru' ? 'en' : 'ru');
        route();
      },
    },
  ];

  let activeIdx = 0;
  let confirmItem = null;
  let filtered = actions;
  const input = h('input', { type: 'text', placeholder: t('cmdPaletteHint') });
  const listEl = h('div', { class: 'cmd-list' });

  function renderList() {
    if (!filtered.length) {
      listEl.replaceChildren(h('div', { class: 'muted small cmd-empty' }, t('cmdEmpty')));
      return;
    }
    if (activeIdx >= filtered.length) activeIdx = 0;
    if (activeIdx < 0) activeIdx = filtered.length - 1;
    listEl.replaceChildren(
      ...filtered.map((a, i) => {
        const isConfirming = confirmItem === a;
        const lead = a.dotCls ? h('i', { class: `dot ${a.dotCls}` }) : icon(a.ico, 'ico-sm');
        return h(
          'button',
          {
            type: 'button',
            class: `cmd-item${i === activeIdx ? ' active' : ''}${isConfirming ? ' confirming' : ''}`,
            onclick: () => exec(a),
          },
          h('span', { class: 'cmd-item-left' }, lead, isConfirming ? a.confirmLabel : a.label),
          h('span', { class: 'cmd-cat' }, a.cat),
        );
      }),
    );
  }

  async function exec(item) {
    if (item.needsConfirm && confirmItem !== item) {
      confirmItem = item;
      renderList();
      return;
    }
    confirmItem = null;
    closeCommandPalette();
    try {
      await item.run();
    } catch (err) {
      showToast(err.message, 'bad');
    }
  }

  input.addEventListener('input', () => {
    confirmItem = null;
    const q = input.value.trim().toLowerCase();
    filtered = q ? actions.filter((a) => `${a.cat} ${a.label}`.toLowerCase().includes(q)) : actions;
    activeIdx = 0;
    renderList();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      if (confirmItem) {
        confirmItem = null;
        renderList();
      } else {
        closeCommandPalette();
      }
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      confirmItem = null;
      activeIdx += 1;
      renderList();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      confirmItem = null;
      activeIdx -= 1;
      renderList();
    } else if (e.key === 'Enter' && filtered[activeIdx]) {
      e.preventDefault();
      exec(filtered[activeIdx]);
    }
  });

  const box = h(
    'div',
    { class: 'cmd-box', onclick: (e) => e.stopPropagation() },
    h('div', { class: 'cmd-head' }, icon('search', 'ico-sm'), input, h('span', { class: 'kbd' }, 'Esc')),
    listEl,
  );
  cmdBackdrop = h('div', { class: 'cmd-backdrop', onclick: closeCommandPalette }, box);
  document.body.append(cmdBackdrop);
  renderList();
  queueMicrotask(() => input.focus());
}

function clearHeaderTimers() {
  for (const id of headerTimers) clearInterval(id);
  headerTimers = [];
  for (const fn of headerCleanups) fn();
  headerCleanups = [];
}

const THEME_COLOR_VARS = [
  ['--acc', '#58a6ff'],
  ['--ok', '#3fb950'],
  ['--warn', '#d29922'],
  ['--bad', '#f85149'],
];

function applyUiConfig(ui = {}) {
  if (ui.title) document.title = ui.title;
  const savedTheme = storeGet('deployed.theme');
  const effectiveTheme = savedTheme || (ui.theme && ui.theme !== 'auto' ? ui.theme : null);
  if (effectiveTheme) document.documentElement.dataset.theme = effectiveTheme;
  else delete document.documentElement.dataset.theme;

  if (!storeGet('deployed.lang') && ui.lang) setLang(ui.lang);
  if (!storeGet('deployed.tz') && ui.timezone) setTimezone(ui.timezone);

  for (const [k] of THEME_COLOR_VARS) {
    if (!ui.customCssVars || !(k in ui.customCssVars)) {
      document.documentElement.style.removeProperty(k);
    }
  }
  if (ui.customCssVars) {
    for (const [k, v] of Object.entries(ui.customCssVars)) {
      document.documentElement.style.setProperty(k, v);
    }
  }
  if (ui.customCss && !customCssLoaded) {
    customCssLoaded = true;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = 'custom.css';
    document.head.append(link);
  }
}

function themeIconName() {
  const cur = document.documentElement.dataset.theme;
  if (cur === 'light') return 'sun';
  if (cur === 'dark') return 'moon';
  return 'monitor';
}

function cycleTheme() {
  const order = [null, 'light', 'dark'];
  const cur = document.documentElement.dataset.theme ?? null;
  const next = order[(order.indexOf(cur) + 1) % 3];
  if (next) document.documentElement.dataset.theme = next;
  else delete document.documentElement.dataset.theme;
  storeSet('deployed.theme', next);
  window.dispatchEvent(new Event('deployed:theme'));
}

function loginView() {
  const error = h('div', { class: 'error', role: 'alert' });
  const input = h('input', { type: 'password', id: 'pw', autocomplete: 'current-password', required: true, 'aria-label': t('password') });
  const form = h(
    'form',
    { class: 'login' },
    h('h1', { class: 'k-ico' }, icon('brand', 'ico-brand'), meta?.ui?.title || 'deployed'),
    h('p', { class: 'muted small' }, t('signInHint')),
    h('div', { class: 'field' }, h('label', { for: 'pw' }, t('password')), input),
    error,
    h('button', { class: 'btn primary', type: 'submit' }, icon('lock', 'ico-sm'), t('signIn')),
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    error.textContent = '';
    try {
      await api('login', { method: 'POST', body: { password: input.value } });
      route();
    } catch (err) {
      error.textContent = err.status === 429 ? t('tooMany') : err.status === 401 ? t('wrongPassword') : err.message;
      input.select();
    }
  });
  queueMicrotask(() => input.focus());
  return { el: form, destroy() {} };
}

function buildHeader({ projectId, activeTab, signedIn }) {
  clearHeaderTimers();
  const verEl = h('small', { class: 'ver-chip' });
  const updateBtn = h('button', {
    class: 'btn ghost',
    type: 'button',
    hidden: true,
    onclick: async () => {
      updateBtn.disabled = true;
      updateBtn.replaceChildren(icon('refresh', 'ico-sm spin'), t('updating'));
      try {
        await api('self-update', { method: 'POST' });
        showToast(t('updating'), 'info');
        setTimeout(() => location.reload(), 2000);
      } catch (err) {
        showToast(err.message, 'bad');
        updateBtn.replaceChildren(icon('refresh', 'ico-sm'), t('updateBtn'));
        updateBtn.disabled = false;
      }
    },
  }, icon('refresh', 'ico-sm'), t('updateBtn'));

  const projects = meta?.projects ?? [];
  const projBox = h('span', { class: 'proj-pills' });

  function renderProjectsSwitcher(statuses = []) {
    const map = Object.fromEntries(statuses.map((s) => [s.id, s]));
    if (projects.length <= 1) {
      projBox.replaceChildren();
      return;
    }
    if (projects.length <= 4) {
      projBox.replaceChildren(
        ...projects.map((p) => {
          const st = map[p.id] ? projectState(map[p.id]) : 'idle';
          const cls =
            st === 'success' ? 'ok' : st === 'failed' ? 'bad' : st === 'running' || st === 'queued' ? 'warn pulse' : 'muted';
          const href =
            activeTab === 'monitor' ? `#/p/${p.id}/monitor` : activeTab === 'units' ? `#/p/${p.id}/units` : `#/p/${p.id}`;
          return h(
            'a',
            { href, class: `proj-pill${p.id === projectId ? ' active' : ''}`, title: `${p.name}: ${t(st)}` },
            h('i', { class: `dot ${cls}` }),
            p.name,
          );
        }),
      );
    } else {
      const sel = h(
        'select',
        {
          class: 'proj-select',
          onchange: (e) => {
            const pid = e.target.value;
            if (activeTab === 'monitor') location.hash = `#/p/${pid}/monitor`;
            else if (activeTab === 'units') location.hash = `#/p/${pid}/units`;
            else location.hash = `#/p/${pid}`;
          },
        },
        ...projects.map((p) => h('option', { value: p.id, selected: p.id === projectId }, p.name)),
      );
      projBox.replaceChildren(sel);
    }
  }
  renderProjectsSwitcher();

  const monTab = h('a', { href: `#/p/${projectId}/monitor`, class: activeTab === 'monitor' ? 'active' : '' }, h('i', { class: 'dot' }), icon('activity', 'ico-sm'), t('tabMonitor'));
  const tabs = h(
    'span',
    { class: 'tabs' },
    (meta?.projects?.length ?? 0) > 1
      ? h('a', { href: '#/overview', class: activeTab === 'overview' ? 'active' : '' }, icon('layout', 'ico-sm'), t('tabOverview'))
      : null,
    h('a', { href: `#/p/${projectId}`, class: activeTab === 'deploy' ? 'active' : '' }, icon('rocket', 'ico-sm'), t('tabDeploy')),
    meta?.monitorEnabled !== false ? monTab : null,
    h('a', { href: `#/p/${projectId}/units`, class: activeTab === 'units' ? 'active' : '' }, icon('terminal', 'ico-sm'), t('tabUnits')),
    meta?.jobsCount > 0 ? h('a', { href: '#/jobs', class: activeTab === 'jobs' ? 'active' : '' }, icon('clock', 'ico-sm'), t('tabJobs')) : null,
    meta?.fleetEnabled ? h('a', { href: '#/fleet', class: activeTab === 'fleet' ? 'active' : '' }, icon('server', 'ico-sm'), t('tabFleet')) : null,
    meta?.allowConfigEdit ? h('a', { href: '#/settings', class: activeTab === 'settings' ? 'active' : '' }, icon('sliders', 'ico-sm'), t('tabSettings')) : null,
  );

  const svcChipEl = h('a', { class: 'svc-chip', href: `#/p/${projectId}/units` });
  const connBeacon = h('i', { class: 'conn-beacon' });
  const connEq = h('span', { class: 'conn-eq', hidden: true }, h('i'), h('i'), h('i'));
  const connIco = h('span', { class: 'conn-ico', hidden: true }, icon('wifiOff', 'ico-sm'));
  const connLabel = h('span', { class: 'conn-label' }, fmtNowTime());
  let connState = 'online';
  let retryHandler = null;
  let recoverTimer = null;
  const tsEl = h(
    'button',
    {
      type: 'button',
      class: 'conn-pill is-online',
      onclick: () => {
        if (connState === 'reconnecting' || connState === 'offline') retryHandler?.();
      },
    },
    connBeacon,
    connEq,
    connIco,
    connLabel,
  );

  const langSel = h(
    'select',
    {
      'aria-label': t('language'),
      onchange: (e) => {
        setLang(e.target.value);
        route();
      },
    },
    h('option', { value: 'ru', selected: getLang() === 'ru' }, 'RU'),
    h('option', { value: 'en', selected: getLang() === 'en' }, 'EN'),
  );

  const themeLabel = () => `${t('theme')}: ${document.documentElement.dataset.theme || 'auto'}`;
  const syncThemeBtn = () => {
    const lbl = themeLabel();
    themeBtn.title = lbl;
    themeBtn.setAttribute('aria-label', lbl);
    themeBtn.replaceChildren(icon(themeIconName(), 'ico-sm ico-pop'));
  };
  const themeBtn = h(
    'button',
    {
      class: 'btn ghost icon-only',
      type: 'button',
      title: themeLabel(),
      'aria-label': themeLabel(),
      onclick: () => cycleTheme(),
    },
    icon(themeIconName(), 'ico-sm'),
  );
  window.addEventListener('deployed:theme', syncThemeBtn);
  headerCleanups.push(() => window.removeEventListener('deployed:theme', syncThemeBtn));

  const isMac = /Mac|iPhone|iPad/iu.test(navigator.platform || navigator.userAgent);
  const cmdLabel = isMac ? '⌘K' : 'Ctrl+K';
  const cmdBtn = h(
    'button',
    { class: 'btn ghost', type: 'button', title: cmdLabel, onclick: openCommandPalette },
    icon('search', 'ico-sm'),
    h('span', { class: 'kbd' }, cmdLabel),
  );

  const hdrSep = h('span', { class: 'hdr-sep', 'aria-hidden': 'true', hidden: projects.length <= 1 });

  const header = h(
    'header',
    { class: 'top' },
    h('a', { class: 'brand', href: `#/p/${projectId}` }, icon('brand', 'ico-brand'), meta?.ui?.title || 'deployed'),
    verEl,
    updateBtn,
    projBox,
    hdrSep,
    tabs,
    svcChipEl,
    h(
      'div',
      { class: 'hdr-right' },
      cmdBtn,
      tsEl,
      langSel,
      themeBtn,
      signedIn && meta?.authEnabled
        ? h(
            'button',
            {
              class: 'btn ghost',
              type: 'button',
              onclick: async () => {
                await api('logout', { method: 'POST' }).catch(() => {});
                route();
              },
            },
            icon('logout', 'ico-sm'),
            t('signOut'),
          )
        : null,
    ),
  );

  async function refreshVersion() {
    try {
      const m = await api('meta');
      meta = m;
      const v = m.version;
      if (!v) return;
      const d = v.disk || {};
      const r = v.running || {};
      verEl.replaceChildren(document.createTextNode(`v${d.version || r.version}`));
      if (v.stale) verEl.append(' · ', h('span', { class: 'bad' }, t('notRestarted')));
      verEl.title = `disk: v${d.version} ${d.hash}\nrunning: v${r.version} ${r.hash} (pid ${r.pid}, ${fmtDateTime(r.started)})`;
      updateBtn.hidden = !m.allowWebUpdate;
    } catch {
      /* ignore */
    }
  }

  async function refreshProjects() {
    if (projects.length <= 1) return;
    try {
      const list = await api('projects');
      latestProjectStatuses = Array.isArray(list) ? list : [];
      renderProjectsSwitcher(latestProjectStatuses);
    } catch {
      /* ignore */
    }
  }

  async function refreshMonChip() {
    if (meta?.monitorEnabled === false) return;
    try {
      const s = await api(`monitor/summary?project=${encodeURIComponent(projectId)}`);
      const cls = s.level === 'ok' ? 'ok' : s.level === 'warn' ? 'warn' : s.level === 'bad' ? 'bad pulse' : 'muted';
      let monTxt = s.text || t('tabMonitor');
      if (monTxt === 'monitor off') monTxt = t('monOff');
      else if (monTxt === 'monitor…') monTxt = `${t('tabMonitor')}…`;
      else if (monTxt === 'monitor') monTxt = t('tabMonitor');
      else if (monTxt.startsWith('monitor (')) monTxt = `${t('tabMonitor')} ${monTxt.slice('monitor '.length)}`;
      monTab.replaceChildren(h('i', { class: `dot ${cls}` }), icon('activity', 'ico-sm'), monTxt);
      monTab.title = s.title || '';
      setLiveStatusVisual({ level: s.level });
    } catch {
      /* ignore */
    }
  }

  async function refreshSvcChip() {
    const proj = (meta?.projects ?? []).find((p) => p.id === projectId);
    if (!proj?.primaryUnit) {
      svcChipEl.hidden = true;
      return;
    }
    svcChipEl.hidden = false;
    svcChipEl.href = `#/p/${projectId}/units/${encodeURIComponent(proj.primaryUnit.replace(/\.service$/u, ''))}`;
    try {
      const s = await api(`units/${encodeURIComponent(proj.primaryUnit)}/status?project=${encodeURIComponent(projectId)}`);
      if (s.error === 'systemctl unavailable') {
        svcChipEl.hidden = true;
        return;
      }
      if (s.error) {
        svcChipEl.replaceChildren(h('i', { class: 'dot muted' }), `${proj.primaryUnit}: ?`);
        svcChipEl.title = s.error;
        return;
      }
      const loop = s.sub === 'auto-restart' || s.active === 'failed';
      const up = s.active === 'active' && s.sub === 'running';
      const cls = loop ? 'bad pulse' : up ? 'ok' : 'muted';
      const text = loop
        ? (s.active === 'failed' ? 'failed' : 'crash loop') + (s.restarts ? ` · ${s.restarts}x` : '')
        : up
          ? 'running' + (s.uptime != null ? ` · ${fmtSec(s.uptime)}` : '')
          : s.active === 'activating'
            ? 'starting'
            : s.active === 'inactive'
              ? 'stopped'
              : s.active || '?';
      svcChipEl.replaceChildren(h('i', { class: `dot ${cls}` }), h('span', { class: cls.split(' ')[0] }, `${proj.primaryUnit}: ${text}`));
      svcChipEl.title = `${s.active} / ${s.sub}` + (s.restarts != null ? ` · NRestarts=${s.restarts}` : '');
    } catch {
      /* ignore */
    }
  }

  refreshVersion();
  refreshProjects();
  refreshMonChip();
  refreshSvcChip();
  headerTimers.push(
    setInterval(refreshVersion, 15000),
    setInterval(refreshProjects, 5000),
    setInterval(refreshMonChip, 15000),
    setInterval(refreshSvcChip, 5000),
  );

  function applyConnVisual(state, retryInSec = null) {
    connState = state;
    tsEl.className = `conn-pill is-${state}`;
    connBeacon.hidden = state === 'reconnecting' || state === 'offline';
    connEq.hidden = state !== 'reconnecting';
    connIco.hidden = state !== 'offline';
    tsEl.title = state === 'reconnecting' || state === 'offline' ? t('connRetryNow') : '';
    if (state === 'online') {
      connLabel.textContent = `${t('updatedAt')} ${fmtNowTime()}`;
    } else if (state === 'recovered') {
      connLabel.textContent = t('connRecovered');
    } else if (state === 'reconnecting') {
      connLabel.textContent = retryInSec != null ? `${t('connReconnecting')} ${Math.max(0, Math.ceil(retryInSec))}s` : t('connReconnecting');
    } else {
      connLabel.textContent = retryInSec != null ? `${t('noConnection')} · ${Math.max(0, Math.ceil(retryInSec))}s` : t('noConnection');
    }
  }

  let lastOnlineAt = Date.now();

  function setConnState(state, { retryInSec = null } = {}) {
    clearTimeout(recoverTimer);
    recoverTimer = null;
    if (state === 'online') lastOnlineAt = Date.now();
    if (state === 'online' && (connState === 'reconnecting' || connState === 'offline')) {
      applyConnVisual('recovered');
      recoverTimer = setTimeout(() => {
        if (connState === 'recovered') applyConnVisual('online');
      }, 2200);
      return;
    }
    applyConnVisual(state, retryInSec);
  }

  const onNetOnline = () => {
    if (connState !== 'online') retryHandler?.();
  };
  const onNetOffline = () => setConnState('offline');
  const onVisChange = () => {
    if (!document.hidden && (connState !== 'online' || Date.now() - lastOnlineAt > 15000)) {
      retryHandler?.();
    }
  };
  window.addEventListener('online', onNetOnline);
  window.addEventListener('offline', onNetOffline);
  document.addEventListener('visibilitychange', onVisChange);
  headerCleanups.push(() => {
    clearTimeout(recoverTimer);
    window.removeEventListener('online', onNetOnline);
    window.removeEventListener('offline', onNetOffline);
    document.removeEventListener('visibilitychange', onVisChange);
  });

  return {
    header,
    setConnState,
    refreshMon: refreshMonChip,
    onRetry(fn) {
      retryHandler = fn;
    },
    setTs(ok) {
      setConnState(ok ? 'online' : 'offline');
    },
  };
}

function makeSplitter({ dir = 'horz', onDrag, onReset } = {}) {
  const el = h('div', {
    class: `splitter splitter-${dir}`,
    role: 'separator',
    'aria-orientation': dir === 'horz' ? 'horizontal' : 'vertical',
    title: t('resizeHint'),
  });
  let dragging = false;
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    dragging = true;
    el.classList.add('dragging');
    el.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  });
  el.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    onDrag?.(e);
  });
  const stop = (e) => {
    if (!dragging) return;
    dragging = false;
    el.classList.remove('dragging');
    try { el.releasePointerCapture?.(e.pointerId); } catch { /* ignore */ }
  };
  el.addEventListener('pointerup', stop);
  el.addEventListener('pointercancel', stop);
  el.addEventListener('dblclick', () => onReset?.());
  return el;
}

function deployView(projectId, routeRunId, hdr) {
  const errBanner = h('div', { class: 'toast-error', hidden: true });
  const navLinks = h('div', { class: 'nav-links' });
  const navActions = h('div', { class: 'nav-actions' });
  const subnav = h('nav', { class: 'subnav' }, navLinks, navActions);
  const maintSlot = h('div');
  const pendingSlot = h('div');
  const actionsBarSlot = h('div', { class: 'actions-bar', hidden: true });
  const archiveSlot = h('div');
  const summarySlot = h('div');
  const pipeSlot = h('div');

  const drawerTitleEl = h('strong', { class: 'drawer-title' });
  const drawerExtLink = h(
    'a',
    { class: 'btn ghost', target: '_blank', rel: 'noopener noreferrer', title: t('openInNewTab'), hidden: true },
    icon('externalLink', 'ico-sm'),
  );
  const drawerExpandBtn = h('button', { type: 'button', class: 'btn ghost', title: t('expand') }, icon('maximize', 'ico-sm'));
  const drawerCloseBtn = h('button', { type: 'button', class: 'btn ghost', title: 'Esc' }, icon('x', 'ico-sm'));
  const drawerHead = h('div', { class: 'drawer-head' }, drawerTitleEl, h('div', { class: 'nav-actions' }, drawerExtLink, drawerExpandBtn, drawerCloseBtn));
  const drawerBody = h('div', { class: 'drawer-body' });
  const drawer = h('div', { class: 'drawer', hidden: true }, drawerHead, drawerBody);

  const DEFAULT_DRAWER_H = 280;
  const savedDrawerH = Number(storeGet('deployed.drawerH'));
  if (Number.isFinite(savedDrawerH) && savedDrawerH >= 120) drawer.style.height = `${savedDrawerH}px`;

  const chartsEl = h('div', { id: 'charts' });
  const chartsDetails = h(
    'details',
    { id: 'cd' },
    h('summary', { class: 'k-ico' }, icon('barChart', 'ico-sm'), t('charts')),
    h('div', { id: 'panel' }, chartsEl),
  );
  chartsDetails.open = storeGet('deployed.charts') !== '0';

  let logExpanded = false;
  const logView = new LogView({
    logRules: meta?.ui?.logRules,
    foldLines: meta?.ui?.foldLines,
    foldShow: meta?.ui?.foldShow,
    onModeChange: () => syncPipeVisibility(),
    onToggleExpand: () => {
      logExpanded = !logExpanded;
      logView.setExpanded(logExpanded);
      grid.classList.toggle('log-maximized', logExpanded);
      if (logExpanded) {
        drawer.hidden = true;
        drawerSplitter.hidden = true;
      } else if (drawerMode) {
        drawer.hidden = false;
        syncDrawerLayout();
      }
    },
  });

  const grid = h('div', { class: 'deploy-grid' });
  const DEFAULT_CHARTS_W = 360;
  const savedChartsW = Number(storeGet('deployed.chartsW'));
  if (Number.isFinite(savedChartsW) && savedChartsW >= 240) grid.style.setProperty('--charts-w', `${savedChartsW}px`);

  const chartsSplitter = makeSplitter({
    dir: 'vert',
    onDrag: (e) => {
      const rect = grid.getBoundingClientRect();
      const w = Math.round(Math.min(Math.max(240, rect.right - e.clientX), Math.min(680, rect.width * 0.6)));
      grid.style.setProperty('--charts-w', `${w}px`);
      storeSet('deployed.chartsW', String(w));
    },
    onReset: () => {
      grid.style.setProperty('--charts-w', `${DEFAULT_CHARTS_W}px`);
      storeSet('deployed.chartsW', String(DEFAULT_CHARTS_W));
    },
  });
  chartsSplitter.hidden = !chartsDetails.open;
  chartsDetails.addEventListener('toggle', () => {
    storeSet('deployed.charts', chartsDetails.open ? '1' : '0');
    chartsSplitter.hidden = !chartsDetails.open;
  });

  const deployMain = h('div', { class: 'deploy-main' }, subnav, actionsBarSlot, maintSlot, pendingSlot, archiveSlot, summarySlot, pipeSlot, logView.el);
  grid.append(deployMain, chartsSplitter, chartsDetails);

  let drawerExpanded = false;
  const drawerSplitter = makeSplitter({
    dir: 'horz',
    onDrag: (e) => {
      const top = drawer.getBoundingClientRect().top;
      const maxH = Math.max(200, Math.round(window.innerHeight * 0.75));
      const hPx = Math.round(Math.min(Math.max(120, e.clientY - top), maxH));
      drawer.style.height = `${hPx}px`;
      storeSet('deployed.drawerH', String(hPx));
    },
    onReset: () => {
      drawer.style.height = `${DEFAULT_DRAWER_H}px`;
      storeSet('deployed.drawerH', String(DEFAULT_DRAWER_H));
    },
  });
  drawerSplitter.hidden = true;

  function syncDrawerLayout() {
    const open = !drawer.hidden;
    drawer.classList.toggle('maximized', open && drawerExpanded);
    drawerSplitter.hidden = !open || drawerExpanded;
    grid.hidden = open && drawerExpanded;
    drawerExpandBtn.title = drawerExpanded ? t('restore') : t('expand');
    drawerExpandBtn.replaceChildren(icon(drawerExpanded ? 'minimize' : 'maximize', 'ico-sm'));
  }

  drawerExpandBtn.onclick = () => {
    drawerExpanded = !drawerExpanded;
    syncDrawerLayout();
  };
  drawerCloseBtn.onclick = () => closeDrawer();

  const root = h('main', null, errBanner, drawer, drawerSplitter, grid);

  let latest = null;
  let latestLogs = [];
  let latestTimings = [];
  let shownRunId = null;
  let shownRun = null;
  let shownLogText = '';
  let activeStepIdx = null;
  let stream = null;
  let drawerMode = null;
  let drawerLogView = null;
  let drawerTimer = null;
  let stepTick = null;
  let pollTimer = null;
  let countdownTimer = null;
  let consecutiveFailures = 0;
  let recoverHudTimer = null;
  let destroyed = false;

  function retryNow() {
    if (destroyed) return;
    clearTimeout(pollTimer);
    clearInterval(countdownTimer);
    countdownTimer = null;
    loadProject();
  }
  hdr.onRetry(retryNow);

  async function act(path, body, toastMsg) {
    errBanner.hidden = true;
    try {
      await api(path, { method: 'POST', body });
      if (toastMsg) showToast(toastMsg, 'ok');
      await loadProject();
    } catch (err) {
      if (err instanceof AuthError) return route();
      showToast(err.message, 'bad');
      errBanner.textContent = err.message;
      errBanner.hidden = false;
    }
  }

  function closeStream() {
    stream?.close();
    stream = null;
  }

  function clearDrawerExtras() {
    clearTimeout(drawerTimer);
    drawerTimer = null;
    drawerLogView?.destroy();
    drawerLogView = null;
    drawerBody.classList.remove('has-log');
  }

  function mountDrawerLog(text, { live = false } = {}) {
    clearDrawerExtras();
    drawerBody.classList.add('has-log');
    drawerLogView = new LogView({
      logRules: meta?.ui?.logRules,
      foldLines: meta?.ui?.foldLines,
      foldShow: meta?.ui?.foldShow,
      defaultExpanded: true,
    });
    drawerLogView.setText(text || '');
    if (live) drawerLogView.setLive(t('live'));
    drawerBody.replaceChildren(drawerLogView.el);
    return drawerLogView;
  }

  function closeDrawer() {
    if (drawer.hidden && !drawerExpanded) return false;
    clearDrawerExtras();
    drawer.hidden = true;
    drawerExpanded = false;
    drawerMode = null;
    activeStepIdx = null;
    syncDrawerLayout();
    if (shownRun) drawPipeline(shownRun);
    return true;
  }

  async function toggleDrawer(mode, loader, { title = '', extHref = null } = {}) {
    if (drawerMode === mode && !drawer.hidden) {
      closeDrawer();
      return;
    }
    clearDrawerExtras();
    if (logExpanded) {
      logExpanded = false;
      logView.setExpanded(false);
      grid.classList.remove('log-maximized');
    }
    drawerMode = mode;
    drawerTitleEl.textContent = title;
    if (extHref) {
      drawerExtLink.href = extHref;
      drawerExtLink.hidden = false;
    } else {
      drawerExtLink.hidden = true;
      drawerExtLink.removeAttribute('href');
    }
    drawer.hidden = false;
    syncDrawerLayout();
    drawerBody.replaceChildren(h('div', { class: 'muted small' }, t('loading')));
    try {
      await loader();
    } catch (err) {
      clearDrawerExtras();
      drawerBody.replaceChildren(h('div', { class: 'error' }, err.message));
    }
  }

  function updatePermBanner(run, project) {
    const msg =
      run?.status === 'failed' && /permission denied|could not lock|dubious ownership|sudo/iu.test(run.note || '')
        ? run.note
        : /permission denied|could not lock|dubious ownership/iu.test(project?.checkError || '')
          ? project.checkError
          : null;
    if (!msg) {
      if (errBanner.dataset.kind === 'perm') {
        errBanner.hidden = true;
        delete errBanner.dataset.kind;
      }
      return;
    }
    errBanner.dataset.kind = 'perm';
    const bannerFixBtn = meta?.allowDoctorFix
      ? h(
          'button',
          {
            type: 'button',
            class: 'btn primary',
            onclick: async () => {
              bannerFixBtn.disabled = true;
              bannerFixBtn.textContent = t('doctorFixing');
              try {
                const res = await api('doctor/fix', { method: 'POST', timeoutMs: 35000 });
                showToast(res?.restarting ? `${t('doctorFixed')} · ${t('updating')}` : t('doctorFixed'), 'ok');
                errBanner.hidden = true;
                delete errBanner.dataset.kind;
              } catch (err) {
                showToast(err.message, 'bad');
              } finally {
                bannerFixBtn.disabled = false;
                bannerFixBtn.textContent = t('doctorFixPerms');
              }
            },
          },
          t('doctorFixPerms'),
        )
      : null;
    errBanner.replaceChildren(
      h('span', null, msg),
      h(
        'span',
        { class: 'err-actions' },
        bannerFixBtn,
        meta?.allowConfigEdit
          ? h('button', { type: 'button', class: 'btn', onclick: () => { location.hash = '#/settings'; } }, icon('wrench', 'ico-sm'), t('doctorBtn'))
          : null,
        h(
          'button',
          {
            type: 'button',
            class: 'btn',
            onclick: () => {
              navigator.clipboard?.writeText('sudo deployed doctor --fix').then(() => showToast(t('copied'), 'ok')).catch(() => {});
            },
          },
          icon('copy', 'ico-sm'),
          'sudo deployed doctor --fix',
        ),
      ),
    );
    errBanner.hidden = false;
  }

  function renderArchiveBanner(run) {
    const latestRunId = latest?.activeRun ?? latest?.runs?.[0]?.id ?? null;
    if (!run || !latestRunId || run.id === latestRunId) {
      archiveSlot.replaceChildren();
      return;
    }
    archiveSlot.replaceChildren(
      archiveRunBanner(run, {
        liveRunning: Boolean(latest?.busy && latest.busy !== 'idle'),
        repo: latest?.repo,
        onBackToLatest: () => {
          routeRunId = null;
          history.replaceState(null, '', `#/p/${projectId}`);
          attachRun(latestRunId);
        },
      }) || '',
    );
  }

  function renderSummary(run) {
    if (!run) {
      archiveSlot.replaceChildren();
      summarySlot.replaceChildren();
      return;
    }
    renderArchiveBanner(run);
    const finished = ['success', 'failed', 'cancelled'].includes(run.status);
    if (!finished) {
      summarySlot.replaceChildren(deployProgressCard(run, latestTimings, { repo: latest?.repo }) || '');
      return;
    }
    const analysis = analyzeRunLog(shownLogText, run.steps);
    summarySlot.replaceChildren(
      deploySummaryCard(run, analysis, {
        repo: latest?.repo,
        onRetry: () => {
          routeRunId = null;
          history.replaceState(null, '', `#/p/${projectId}`);
          act(`projects/${projectId}/deploy`, {}, t('deployStarted'));
        },
        onRetryFromStep: (idx) => {
          routeRunId = null;
          history.replaceState(null, '', `#/p/${projectId}`);
          act(`projects/${projectId}/deploy`, { fromStep: idx }, t('deployStarted'));
        },
        onShowDiff: run.diff
          ? () => toggleDrawer('diff', async () => drawerBody.replaceChildren(commitDiffCard(run.diff, { repo: latest?.repo })), { title: run.sha?.slice(0, 7) || t('commit') })
          : null,
        onJumpToError: () => logView.jumpToError(),
        onCopyError: () => {
          const failedStep = (run.steps ?? []).find((s) => s.status === 'failed');
          const lines = String(shownLogText || '').split(/\r?\n/u);
          let errIdx = -1;
          for (let i = lines.length - 1; i >= 0; i -= 1) {
            if (/error|failed|exception|fatal|eacces|enoent|econnrefused|exited with code/iu.test(lines[i])) {
              errIdx = i;
              break;
            }
          }
          const start = errIdx >= 0 ? Math.max(0, errIdx - 12) : Math.max(0, lines.length - 25);
          const end = errIdx >= 0 ? Math.min(lines.length, errIdx + 12) : lines.length;
          const snippet = lines.slice(start, end).join('\n').trim();
          const block = [
            `Project: ${projectId}`,
            `Run: ${run.id} (${run.kind} · ${run.status})`,
            run.sha ? `Commit: ${run.sha.slice(0, 7)} ${run.subject || ''}`.trim() : null,
            failedStep ? `Failed step: ${failedStep.name}${failedStep.exitCode != null ? ` (exit ${failedStep.exitCode})` : ''}` : null,
            run.note ? `Note: ${run.note}` : null,
            '',
            '```',
            snippet || '(empty log)',
            '```',
          ].filter((x) => x !== null).join('\n');
          navigator.clipboard?.writeText(block).then(() => showToast(t('errorCopied'), 'ok')).catch(() => {});
        },
      }) || '',
    );
  }

  function openCustomDeployDrawer() {
    const steps = latest?.plannedSteps ?? [];
    toggleDrawer(
      'custom-deploy',
      async () => {
        const skipped = new Set();
        const rows = steps.map((s, idx) => {
          const isBuiltin = Boolean(s.key);
          const cb = h('input', {
            type: 'checkbox',
            checked: true,
            disabled: isBuiltin && s.key !== 'health',
            onchange: () => {
              if (cb.checked) skipped.delete(s.name);
              else skipped.add(s.name);
            },
          });
          return h(
            'label',
            { class: `step-pick-row${isBuiltin && s.key !== 'health' ? ' builtin' : ''}` },
            cb,
            h('span', { class: 'step-pick-num' }, `${idx + 1}.`),
            h('span', { class: 'step-pick-name' }, stepName(s)),
            isBuiltin ? h('span', { class: 'muted small' }, t('builtinStepHint')) : null,
          );
        });
        const runBtn = h(
          'button',
          {
            type: 'button',
            class: 'btn primary',
            onclick: async () => {
              closeDrawer();
              routeRunId = null;
              await act(`projects/${projectId}/deploy`, { skipSteps: [...skipped] }, t('deployStarted'));
            },
          },
          icon('play', 'ico-sm'),
          t('runSelectedSteps'),
        );
        drawerBody.replaceChildren(
          h('div', { class: 'step-picker' }, ...rows),
          h('div', { class: 'nav-actions', style: 'margin-top: 10px;' }, runBtn),
        );
      },
      { title: t('customDeployTitle') },
    );
  }

  function syncPipeVisibility() {
    pipeSlot.hidden = logView.getMode() === 'steps' && Boolean(shownRun?.steps?.length);
  }

  function drawPipeline(run) {
    syncPipeVisibility();
    pipeSlot.replaceChildren(
      pipelineView(run, {
        projectId,
        activeStep: activeStepIdx,
        onSelectStep: (idx, s) => {
          if (logView.getMode() === 'steps') {
            logView.focusStep(idx);
            return;
          }
          toggleDrawer(
            `step-${idx}`,
            async () => {
              activeStepIdx = idx;
              drawPipeline(run);
              const res = await api(`projects/${projectId}/runs/${run.id}/steps/${idx}/log`);
              const isRunning = shownRun && !['success', 'failed', 'cancelled'].includes(shownRun.status);
              const lv = mountDrawerLog(res.text || '', { live: isRunning });
              const pollStep = async () => {
                if (destroyed || drawerMode !== `step-${idx}` || drawer.hidden) return;
                const stillRunning = shownRun && !['success', 'failed', 'cancelled'].includes(shownRun.status);
                try {
                  const next = await api(`projects/${projectId}/runs/${run.id}/steps/${idx}/log`);
                  if (drawerMode === `step-${idx}` && !drawer.hidden) {
                    lv.setText(next.text || '');
                    lv.setLive(stillRunning ? t('live') : '');
                  }
                } catch { /* ignore */ }
                if (stillRunning && drawerMode === `step-${idx}` && !drawer.hidden) {
                  drawerTimer = setTimeout(pollStep, 2000);
                }
              };
              if (isRunning) drawerTimer = setTimeout(pollStep, 2000);
            },
            { title: stepName(s), extHref: `#/p/${projectId}/r/${run.id}/s/${idx}` },
          );
        },
      }),
    );
  }

  async function attachRun(runId) {
    if (!runId || runId === shownRunId) return;
    shownRunId = runId;
    activeStepIdx = null;
    shownLogText = '';
    closeStream();
    logView.clear();

    try {
      const run = await api(`projects/${projectId}/runs/${runId}`);
      shownRun = run;
      logView.setRunContext({ projectId, runId: run.id });
      logView.setSteps(run.steps);
      drawPipeline(run);
      renderSummary(run);
      const finished = ['success', 'failed', 'cancelled'].includes(run.status);
      setTabStatus(run.status, latest?.name || projectId);
      updatePermBanner(run, latest);
      if (finished) {
        const { text } = await api(`projects/${projectId}/runs/${runId}/log`);
        shownLogText = text || '';
        logView.setText(shownLogText);
        logView.setLive('');
        renderSummary(run);
      } else {
        stream = new EventSource(`api/projects/${projectId}/runs/${runId}/stream`);
        stream.addEventListener('open', () => logView.setLive(t('live')));
        stream.addEventListener('error', () => !destroyed && logView.setLive(t('reconnecting')));
        stream.addEventListener('log', (e) => {
          const chunk = JSON.parse(e.data).text;
          shownLogText += chunk;
          logView.append(chunk);
        });
        stream.addEventListener('run', (e) => {
          const r = JSON.parse(e.data);
          shownRun = r;
          logView.setSteps(r.steps);
          drawPipeline(r);
          renderSummary(r);
          setTabStatus(r.status, latest?.name || projectId);
          updatePermBanner(r, latest);
          if (['success', 'failed', 'cancelled'].includes(r.status)) {
            if (document.hidden && storeGet('deployed.notify') === '1' && typeof Notification !== 'undefined' && Notification.permission === 'granted' && (r.status === 'success' || r.status === 'failed')) {
              const name = latest?.name || projectId;
              const n = new Notification(r.status === 'success' ? t('notifyTitleOk', name) : t('notifyTitleFail', name), {
                body: r.subject || (r.sha ? r.sha.slice(0, 7) : ''),
              });
              n.onclick = () => {
                window.focus();
                n.close();
              };
            }
            closeStream();
            logView.setLive('');
            loadProject();
            loadCharts();
          }
        });
        stream.addEventListener('end', () => {
          closeStream();
          logView.setLive('');
        });
      }
    } catch (err) {
      if (err instanceof AuthError) route();
    }
  }

  function renderSubnavLinks(p, logsList) {
    const L = latestTimings[latestTimings.length - 1];
    const items = [];
    if (p?.branch) {
      let brCls = 'muted';
      let brText = p.branch;
      if (p.heldSha && p.remoteSha === p.heldSha) {
        brCls = 'warn';
        brText = `${p.branch} · ${t('branchHeld')}`;
      } else if (p.remoteSha && p.deployedSha && p.remoteSha !== p.deployedSha) {
        brCls = 'ok';
        brText = `${p.branch} · ${t('branchBehind')}`;
      } else if (p.deployedSha) {
        brCls = 'ok';
        brText = `${p.branch} · ${t('branchUpToDate')}`;
      }
      items.push(h('span', { class: 'branch-chip' }, h('i', { class: `dot ${brCls}` }), icon('gitBranch', 'ico-sm'), brText));
    }
    if (L?.ts) {
      items.push(h('span', { class: 'muted small' }, L.ts.slice(5, 16).replace('T', ' ')));
    } else if (!L) {
      items.push(h('span', { class: 'muted small' }, t('noDeploysYet')));
    }
    for (const l of logsList) {
      const stepVal = l.step && L?.steps ? L.steps[l.step] : undefined;
      const stepDotCls = stepVal === true ? 'ok' : stepVal === false ? 'bad' : 'muted';
      items.push(
        h(
          'button',
          {
            type: 'button',
            class: 'btn ghost',
            onclick: () =>
              toggleDrawer(
                `log-${l.id}`,
                async () => {
                  const res = await api(`logs/${encodeURIComponent(l.id)}?project=${encodeURIComponent(projectId)}`);
                  mountDrawerLog(res.text || '');
                },
                { title: `${l.label}.log`, extHref: `#/p/${projectId}/logs/${encodeURIComponent(l.id)}` },
              ),
          },
          l.step ? h('i', { class: `dot ${stepDotCls}` }) : icon('fileText', 'ico-sm'),
          `${l.label}.log`,
        ),
      );
    }
    for (const ul of meta?.ui?.links ?? []) {
      items.push(h('a', { class: 'k-ico', href: ul.url, target: '_blank', rel: 'noopener noreferrer' }, icon('externalLink', 'ico-sm'), ul.label));
    }
    navLinks.replaceChildren(...items);
  }

  async function loadCharts() {
    try {
      latestTimings = await api(`projects/${projectId}/timings`);
      const { expectedByStep } = computeRunProgress(shownRun, latestTimings);
      logView.setExpectedTimings(expectedByStep);
      if (shownRun) renderSummary(shownRun);
      renderCharts(chartsEl, latestTimings, {
        onSelectRun: (runId, sha) => {
          routeRunId = runId;
          history.replaceState(null, '', `#/p/${projectId}/r/${runId}`);
          attachRun(runId);
          showToast(t('runSelected', sha), 'info');
        },
      });
      if (latest) renderSubnavLinks(latest, latestLogs);
    } catch {
      /* ignore */
    }
  }

  async function loadProject() {
    if (destroyed) return;
    try {
      const [p, logsList] = await Promise.all([
        api(`projects/${projectId}`),
        api(`logs?project=${encodeURIComponent(projectId)}`).catch(() => []),
      ]);
      latest = p;
      latestLogs = logsList;
      consecutiveFailures = 0;
      clearInterval(countdownTimer);
      countdownTimer = null;
      hdr.setConnState('online');
      const busy = p.busy !== 'idle';
      const targetRunId = routeRunId ?? p.activeRun ?? p.runs[0]?.id ?? null;
      await attachRun(targetRunId);
      renderSubnavLinks(p, logsList);

      const isManual = !p.autoDeploy || Boolean(p.autoDeployPaused);
      const maint = p.maintenance || {};
      if (maint.active) {
        maintSlot.replaceChildren(
          h(
            'div',
            { class: 'maint-banner' },
            h(
              'div',
              { class: 'maint-banner-info' },
              h('i', { class: 'dot warn pulse' }),
              h('strong', null, t('maintActiveBanner', maint.reason)),
              maint.startedAt ? h('span', { class: 'muted small mono' }, fmtRelative(maint.startedAt)) : null,
            ),
            maintNginxStatus(projectId, { dir: maint.dir, retryAfterSec: maint.retryAfterSec }),
            h(
              'div',
              { class: 'maint-banner-actions' },
              h(
                'a',
                {
                  class: 'btn ghost',
                  href: `api/projects/${encodeURIComponent(projectId)}/maintenance/preview`,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                },
                icon('externalLink', 'ico-sm'),
                t('maintPreview'),
              ),
              h(
                'button',
                {
                  class: 'btn',
                  type: 'button',
                  onclick: async () => {
                    try {
                      await api(`projects/${encodeURIComponent(projectId)}/maintenance`, { method: 'POST', body: { active: false } });
                      showToast(t('maintOffToast'), 'ok');
                      loadProject();
                    } catch (err) {
                      showToast(err.message, 'bad');
                    }
                  },
                },
                t('maintTurnOff'),
              ),
            ),
          ),
        );
      } else {
        maintSlot.replaceChildren();
      }

      if (!busy && p.remote && p.deployed?.sha && p.remote !== p.deployed.sha) {
        api(`projects/${projectId}/pending`)
          .then((pend) => {
            if (!destroyed) {
              pendingSlot.replaceChildren(
                pendingChangesBanner(pend, {
                  busy,
                  manual: isManual,
                  confirmDeploy: Boolean(p.confirmDeploy),
                  onDeploy: () => {
                    routeRunId = null;
                    act(`projects/${projectId}/deploy`, {}, t('deployStarted'));
                  },
                  onCustomDeploy: openCustomDeployDrawer,
                }) || '',
              );
            }
          })
          .catch(() => {
            if (!destroyed) pendingSlot.replaceChildren();
          });
      } else {
        pendingSlot.replaceChildren();
      }

      const deployBtn = p.confirmDeploy && !busy
        ? confirmButton({
            label: isManual ? t('applyUpdate') : t('deployNow'),
            question: t('confirmDeployQuestion'),
            yes: t('confirmYes'),
            no: t('confirmNo'),
            key: 'deploy-confirm',
            primary: true,
            ico: 'play',
            onConfirm: () => {
              routeRunId = null;
              act(`projects/${projectId}/deploy`, {}, t('deployStarted'));
            },
          })
        : h(
            'button',
            {
              class: 'btn primary',
              type: 'button',
              disabled: busy,
              onclick: () => {
                routeRunId = null;
                act(`projects/${projectId}/deploy`, {}, t('deployStarted'));
              },
            },
            icon('play', 'ico-sm'),
            isManual ? t('applyUpdate') : t('deployNow'),
          );
      const customDeployBtn =
        !busy && (p.plannedSteps?.length ?? 0) > 1
          ? h(
              'button',
              {
                class: 'btn',
                type: 'button',
                title: t('customDeploy'),
                onclick: openCustomDeployDrawer,
              },
              icon('sliders', 'ico-sm'),
              t('customDeploy'),
            )
          : null;
      const refDeployBtn = !busy
        ? h(
            'button',
            {
              class: 'btn',
              type: 'button',
              title: t('deployRefTitle'),
              onclick: () =>
                openDeployRefModal(projectId, (ref) => {
                  routeRunId = null;
                  act(`projects/${projectId}/deploy`, { ref }, `${t('deployStarted')} (${ref})`);
                }),
            },
            icon('tag', 'ico-sm'),
            t('deployRef'),
          )
        : null;
      const setDeployMode = async (wantAuto) => {
        if (wantAuto === !isManual) return;
        try {
          if (meta?.allowConfigEdit) {
            await api(`projects/${encodeURIComponent(projectId)}/auto-deploy`, {
              method: 'POST',
              body: { enabled: wantAuto },
            });
          } else {
            await api(`projects/${encodeURIComponent(projectId)}/pause`, {
              method: 'POST',
              body: { paused: !wantAuto },
            });
          }
          showToast(wantAuto ? t('autoDeployEnabled') : t('autoDeployDisabled'), wantAuto ? 'ok' : 'warn');
          loadProject();
        } catch (err) {
          showToast(err.message, 'bad');
        }
      };
      const autoLocked = !meta?.allowConfigEdit && !p.autoDeploy;
      const modeSwitch = h(
        'div',
        { class: 'mode-switch', role: 'group', 'aria-label': t('projAutoDeploy') },
        h(
          'button',
          {
            type: 'button',
            class: !isManual ? 'active' : '',
            disabled: autoLocked,
            title: autoLocked ? t('autoLockedHint') : t('projAutoDeploy'),
            onclick: () => setDeployMode(true),
          },
          t('modeAuto'),
        ),
        h(
          'button',
          {
            type: 'button',
            class: isManual ? 'active is-manual' : '',
            title: t('manualBadge'),
            onclick: () => setDeployMode(false),
          },
          t('modeManual'),
        ),
      );
      const maintBtn = (maint.enabled || maint.active)
        ? maint.active
          ? h(
              'button',
              {
                class: 'btn is-maint',
                type: 'button',
                title: t('maintTurnOff'),
                onclick: async () => {
                  try {
                    await api(`projects/${encodeURIComponent(projectId)}/maintenance`, { method: 'POST', body: { active: false } });
                    showToast(t('maintOffToast'), 'ok');
                    loadProject();
                  } catch (err) {
                    showToast(err.message, 'bad');
                  }
                },
              },
              icon('wrench', 'ico-sm'),
              t('maintBtn'),
            )
          : confirmButton({
              label: t('maintBtn'),
              question: t('confirmMaintOn'),
              yes: t('confirmYes'),
              no: t('confirmNo'),
              key: 'maint-on',
              ico: 'wrench',
              cls: 'ghost',
              onConfirm: async () => {
                try {
                  await api(`projects/${encodeURIComponent(projectId)}/maintenance`, { method: 'POST', body: { active: true } });
                  showToast(t('maintOnToast'), 'warn');
                  loadProject();
                } catch (err) {
                  showToast(err.message, 'bad');
                }
              },
            })
        : null;
      const maintNginxBtn = maint.enabled
        ? h(
            'button',
            {
              class: 'btn ghost icon-only',
              type: 'button',
              title: t('maintNginxBtn'),
              'aria-label': t('maintNginxBtn'),
              onclick: () => openNginxSnippetModal(projectId),
            },
            icon('code', 'ico-sm'),
          )
        : null;
      const actionButtons = (p.actions ?? []).map((a) => {
        if (a.confirm) {
          return confirmButton({
            label: a.label,
            question: `${a.label}?`,
            yes: t('confirmYes'),
            no: t('confirmNo'),
            key: `act-${a.id}`,
            onConfirm: () => {
              routeRunId = null;
              act(`projects/${projectId}/actions/${encodeURIComponent(a.id)}`, {}, t('actionStarted', a.label));
            },
          });
        }
        return h(
          'button',
          {
            class: 'btn',
            type: 'button',
            disabled: busy,
            title: a.description || a.label,
            onclick: () => {
              routeRunId = null;
              act(`projects/${projectId}/actions/${encodeURIComponent(a.id)}`, {}, t('actionStarted', a.label));
            },
          },
          icon('zap', 'ico-sm'),
          a.label,
        );
      });
      const envBtn = p.hasEnvFile
        ? h(
            'button',
            {
              class: 'btn ghost',
              type: 'button',
              title: t('envEditorTitle', projectId),
              onclick: () => openEnvEditorModal(projectId),
            },
            icon('key', 'ico-sm'),
            t('envEditor'),
          )
        : null;
      const cancelBtn = busy
        ? h('button', { class: 'btn danger', type: 'button', onclick: () => act(`projects/${projectId}/cancel`, undefined, t('deployCancelled')) }, icon('square', 'ico-sm'), t('cancel'))
        : null;
      const cmdRollback =
        !busy && p.strategy === 'command' && p.canRollback
          ? confirmButton({
              label: t('rollBack'),
              question: t('confirmRollback'),
              yes: t('confirmYes'),
              no: t('confirmNo'),
              key: 'rb-cmd',
              onConfirm: () => act(`projects/${projectId}/rollback`, {}, t('rollbackStarted')),
            })
          : null;
      const openHistoryDrawer = () =>
        toggleDrawer(
          'history',
          async () => {
            drawerBody.replaceChildren(
              historyTable(latest.runs, {
                project: projectId,
                repo: latest.repo,
                selected: shownRunId,
                onSelect: (rid) => {
                  routeRunId = rid;
                  history.replaceState(null, '', `#/p/${projectId}/r/${rid}`);
                  closeDrawer();
                  attachRun(rid);
                },
              }),
            );
          },
          { title: t('history') },
        );
      const histBtn = h(
        'button',
        { type: 'button', class: 'btn', onclick: openHistoryDrawer },
        icon('history', 'ico-sm'),
        `${t('showHistory')} (${p.runs.length})`,
      );
      const relBtn =
        p.strategy === 'releases'
          ? h(
              'button',
              {
                type: 'button',
                class: 'btn',
                onclick: () =>
                  toggleDrawer(
                    'releases',
                    async () => {
                      drawerBody.replaceChildren(
                        latest.releases.length
                          ? releasesTable(latest.releases, {
                              repo: latest.repo,
                              busy: latest.busy !== 'idle',
                              onRollback: (r) => act(`projects/${projectId}/rollback`, { release: r.releaseId }, t('rollbackStarted')),
                            })
                          : h('p', { class: 'muted small' }, t('noReleases')),
                      );
                    },
                    { title: t('releases') },
                  ),
              },
              icon('layers', 'ico-sm'),
              `${t('showReleases')} (${p.releases.length})`,
            )
          : null;
      const openDaemonDrawer = () =>
        toggleDrawer(
          'daemon',
          async () => {
            const res = await api('daemon/log');
            mountDrawerLog((res.lines || []).join('\n'));
          },
          { title: t('daemonLog') },
        );
      const daemonBtn = h(
        'button',
        { type: 'button', class: 'btn', onclick: openDaemonDrawer },
        icon('scroll', 'ico-sm'),
        t('daemonLog'),
      );
      const notifySupported = typeof Notification !== 'undefined';
      let notifyOn = notifySupported && storeGet('deployed.notify') === '1' && Notification.permission === 'granted';
      const notifyBtn = notifySupported
        ? h(
            'button',
            {
              type: 'button',
              class: `btn ghost icon-only${notifyOn ? ' is-on' : ''}`,
              title: notifyOn ? t('notifyOn') : t('notifyOff'),
              'aria-label': notifyOn ? t('notifyOn') : t('notifyOff'),
              onclick: async () => {
                if (notifyOn) {
                  notifyOn = false;
                  storeSet('deployed.notify', '0');
                } else {
                  let perm = Notification.permission;
                  if (perm === 'default') perm = await Notification.requestPermission().catch(() => 'denied');
                  if (perm !== 'granted') {
                    showToast(t('notifyDenied'), 'warn');
                    return;
                  }
                  notifyOn = true;
                  storeSet('deployed.notify', '1');
                  showToast(t('notifyOn'), 'ok');
                }
                notifyBtn.classList.toggle('is-on', notifyOn);
                notifyBtn.title = notifyOn ? t('notifyOn') : t('notifyOff');
                notifyBtn.setAttribute('aria-label', notifyBtn.title);
                notifyBtn.replaceChildren(icon(notifyOn ? 'bell' : 'bellOff', 'ico-sm'));
              },
            },
            icon(notifyOn ? 'bell' : 'bellOff', 'ico-sm'),
          )
        : null;
      navActions.replaceChildren(
        ...[deployBtn, refDeployBtn, customDeployBtn, modeSwitch, maintBtn, maintNginxBtn, envBtn, cancelBtn, cmdRollback, histBtn, relBtn, daemonBtn, notifyBtn].filter(Boolean),
      );
      if (actionButtons.length > 0) {
        actionsBarSlot.hidden = false;
        actionsBarSlot.replaceChildren(
          h('span', { class: 'actions-bar-label' }, icon('zap', 'ico-sm'), t('actions')),
          ...actionButtons,
        );
      } else {
        actionsBarSlot.hidden = true;
        actionsBarSlot.replaceChildren();
      }
      openDrawerRef.history = openHistoryDrawer;
      openDrawerRef.daemon = openDaemonDrawer;
      updatePermBanner(shownRun, p);
    } catch (err) {
      if (err instanceof AuthError) return route();
      consecutiveFailures += 1;
      const delay = backoffMs(consecutiveFailures);
      const state = consecutiveFailures >= 2 ? 'offline' : 'reconnecting';
      const nextRetryAt = Date.now() + delay;
      const updateCountdown = () => {
        const leftMs = Math.max(0, nextRetryAt - Date.now());
        const sec = Math.ceil(leftMs / 1000);
        hdr.setConnState(state, { retryInSec: sec });
      };
      clearTimeout(recoverHudTimer);
      updateCountdown();
      clearInterval(countdownTimer);
      countdownTimer = setInterval(updateCountdown, 1000);
      if (!destroyed) pollTimer = setTimeout(loadProject, delay);
      return;
    }
    if (!destroyed) pollTimer = setTimeout(loadProject, latest?.busy === 'idle' ? 5000 : 2000);
  }

  const openDrawerRef = {};
  loadProject();
  loadCharts();
  const chartsTimer = setInterval(loadCharts, 15000);
  stepTick = setInterval(() => {
    if (latest?.busy !== 'idle' && shownRun) {
      drawPipeline(shownRun);
      renderSummary(shownRun);
    }
  }, 1000);

  return {
    el: root,
    openDrawerAction(kind) {
      openDrawerRef[kind]?.();
    },
    onKey(e) {
      if (e.key === '/') {
        e.preventDefault();
        logView.focusFilter();
      } else if (e.key === 'Escape') {
        if (!closeDrawer()) logView.clearFilter();
      }
    },
    destroy() {
      destroyed = true;
      clearTimeout(pollTimer);
      clearTimeout(recoverHudTimer);
      clearInterval(countdownTimer);
      clearInterval(chartsTimer);
      clearInterval(stepTick);
      clearDrawerExtras();
      closeStream();
      logView.destroy();
      setTabStatus('idle');
    },
  };
}

function monitorView(projectId, hdr) {
  const MON_RANGES = ['15m', '30m', '1h', '6h', '24h', '7d', '30d'];
  let range = storeGet('deployed.monRange') || '24h';
  if (!MON_RANGES.includes(range)) range = '24h';
  let stripMode = storeGet('deployed.monStripMode') || 'uptime';
  if (!['uptime', 'latency'].includes(stripMode)) stripMode = 'uptime';
  let vitalMode = storeGet('deployed.monVitalMode') || 'bars';
  if (!['bars', 'line'].includes(vitalMode)) vitalMode = 'bars';
  let showDeploys = storeGet('deployed.monShowDeploys') !== '0';
  let incScope = 'range';
  let incFilter = 'all';
  let incLimit = 10;

  const cacheKey = (r) => `deployed.monCache:${projectId}:${r}`;
  const readCache = (r) => {
    try {
      const raw = sessionStorage.getItem(cacheKey(r));
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  };
  const writeCache = (r, data) => {
    try {
      sessionStorage.setItem(cacheKey(r), JSON.stringify({ data, cachedAt: Date.now() }));
    } catch {
      /* ignore quota */
    }
  };

  let lastData = null;
  let cachedAt = null;
  let hasRenderedReal = false;
  let wowStage = null;
  let reqSeq = 0;
  let activeCtrl = null;
  let pollTimer = null;
  let countdownTimer = null;
  let recoverHudTimer = null;
  let consecutiveFailures = 0;
  let destroyed = false;

  const rngBox = h('div', { class: 'rng' });
  const stripBox = h('div', { class: 'rng' });
  const vitalBox = h('div', { class: 'rng' });
  const deployToggleBtn = h(
    'button',
    {
      type: 'button',
      class: `btn ghost${showDeploys ? ' is-on' : ''}`,
      title: t('deployMarkersTip'),
      onclick: () => {
        showDeploys = !showDeploys;
        storeSet('deployed.monShowDeploys', showDeploys ? '1' : '0');
        deployToggleBtn.classList.toggle('is-on', showDeploys);
        redraw({ stale: consecutiveFailures > 0 });
      },
    },
    icon('gitCommit', 'ico-sm'),
    t('deployMarkers'),
  );
  const recheckBtn = h('button', { type: 'button', class: 'btn' }, icon('refresh', 'ico-sm'), t('recheck').replace(/^↻\s*/u, ''));
  const ctrl = h('div', { class: 'mon-ctrl' }, rngBox, stripBox, vitalBox, deployToggleBtn, recheckBtn);
  const body = h('div', { class: 'mon' });
  const root = h('main', null, ctrl, body);

  function redraw({ animateReveal = false, stale = false } = {}) {
    if (lastData) {
      renderMonitor(body, lastData, {
        projectId,
        stripMode,
        vitalMode,
        showDeploys,
        publicStatusEnabled: Boolean(meta?.publicStatusEnabled),
        onDiskClick: openDiskModal,
        animateReveal,
        stale,
        incScope,
        incFilter,
        incLimit,
        onIncScope: (s) => {
          incScope = s;
          incLimit = 10;
          redraw({ stale: consecutiveFailures > 0 });
        },
        onIncFilter: (f) => {
          incFilter = f;
          incLimit = 10;
          redraw({ stale: consecutiveFailures > 0 });
        },
        onIncLimit: (n) => {
          incLimit = n;
          redraw({ stale: consecutiveFailures > 0 });
        },
      });
    }
  }

  function showStage({ mode, compact = true, title, subtitle, attempt = 0, retryInSec = null, progressPct = 100, showSkeleton = true, withRetry = true }) {
    if (!wowStage || !body.contains(wowStage.el)) {
      wowStage = createWowStage({
        mode,
        compact,
        title,
        subtitle,
        attempt,
        retryInSec,
        showSkeleton,
        onRetry: withRetry ? () => retryNow() : null,
      });
      body.replaceChildren(wowStage.el);
    } else {
      wowStage.update({
        mode,
        compact,
        title,
        subtitle,
        attempt,
        retryInSec,
        progressPct,
        showSkeleton,
        onRetry: withRetry ? () => retryNow() : null,
      });
    }
  }

  const cached = readCache(range);
  if (cached?.data && (cached.data.checks?.length > 0 || cached.data.host?.ram_pct != null || cached.data.tls)) {
    lastData = cached.data;
    cachedAt = cached.cachedAt || Date.now();
    hasRenderedReal = true;
    redraw({ animateReveal: true, stale: false });
  } else {
    showStage({
      compact: true,
      mode: 'scanning',
      title: t('monScanningTitle'),
      subtitle: t('monScanningSub'),
      showSkeleton: true,
    });
  }

  function drawRangeButtons() {
    rngBox.replaceChildren(
      ...MON_RANGES.map((r) =>
        h(
          'button',
          {
            type: 'button',
            class: r === range ? 'active' : '',
            onclick: () => {
              range = r;
              storeSet('deployed.monRange', r);
              drawRangeButtons();
              const hit = readCache(r);
              if (hit?.data && hit.data.checks?.length > 0) {
                lastData = hit.data;
                cachedAt = hit.cachedAt || Date.now();
                hasRenderedReal = true;
                redraw({ animateReveal: false, stale: false });
              }
              retryNow();
            },
          },
          r,
        ),
      ),
    );
    stripBox.replaceChildren(
      ...[['uptime', t('viewUptime'), 'activity'], ['latency', t('viewLatency'), 'clock']].map(([k, label, ico]) =>
        h(
          'button',
          {
            type: 'button',
            class: k === stripMode ? 'active' : '',
            onclick: () => {
              stripMode = k;
              storeSet('deployed.monStripMode', k);
              drawRangeButtons();
              redraw({ stale: consecutiveFailures > 0 });
            },
          },
          icon(ico, 'ico-sm'),
          label,
        ),
      ),
    );
    vitalBox.replaceChildren(
      ...[['bars', t('viewBars'), 'barChart'], ['line', t('viewLine'), 'trendingUp']].map(([k, label, ico]) =>
        h(
          'button',
          {
            type: 'button',
            class: k === vitalMode ? 'active' : '',
            onclick: () => {
              vitalMode = k;
              storeSet('deployed.monVitalMode', k);
              drawRangeButtons();
              redraw({ stale: consecutiveFailures > 0 });
            },
          },
          icon(ico, 'ico-sm'),
          label,
        ),
      ),
    );
  }

  function scheduleNext(ms) {
    clearTimeout(pollTimer);
    if (!destroyed) pollTimer = setTimeout(() => loadMon(), ms);
  }

  function retryNow() {
    if (destroyed) return;
    clearTimeout(pollTimer);
    clearInterval(countdownTimer);
    countdownTimer = null;
    loadMon();
  }
  hdr.onRetry(retryNow);

  async function loadMon() {
    if (destroyed) return;
    clearTimeout(pollTimer);
    activeCtrl?.abort();
    const ctrlReq = new AbortController();
    activeCtrl = ctrlReq;
    const mySeq = ++reqSeq;
    try {
      const data = await api(
        `monitor/data?project=${encodeURIComponent(projectId)}&range=${encodeURIComponent(range)}`,
        { signal: ctrlReq.signal },
      );
      if (destroyed || mySeq !== reqSeq) return;
      if (!data || typeof data !== 'object' || !Array.isArray(data.checks)) {
        throw new ApiError('Invalid monitor payload');
      }
      consecutiveFailures = 0;
      clearInterval(countdownTimer);
      countdownTimer = null;
      hdr.setConnState('online');

      const hasAnyTelemetry = Boolean(data.checks.length > 0 || data.host?.ram_pct != null || data.tls);
      if (data.warmingUp && data.checks.length === 0) {
        if (lastData && (lastData.checks?.length > 0 || lastData.host?.ram_pct != null || lastData.tls)) {
          redraw({ animateReveal: false, stale: true });
        } else if (!hasRenderedReal) {
          showStage({
            compact: true,
            mode: 'scanning',
            title: t('monScanningTitle'),
            subtitle: t('monScanningSub'),
            showSkeleton: true,
          });
        }
        scheduleNext(2500);
        return;
      }

      if (data.hasConfiguredChecks === false && data.warmingUp === false && !hasAnyTelemetry) {
        lastData = data;
        hasRenderedReal = false;
        showStage({
          compact: true,
          mode: 'empty',
          title: t('monNoChecksTitle'),
          subtitle: t('monNoChecksSub'),
          showSkeleton: false,
          withRetry: false,
          actionLabel: meta?.allowConfigEdit ? t('openMonitorSettings') : null,
          onAction: meta?.allowConfigEdit ? () => { location.hash = '#/settings'; } : null,
        });
        scheduleNext(15000);
        return;
      }

      const firstReal = !hasRenderedReal;
      lastData = data;
      cachedAt = Date.now();
      writeCache(range, data);
      wowStage = null;
      redraw({ animateReveal: firstReal, stale: false });
      hasRenderedReal = true;
      scheduleNext(15000);
    } catch (err) {
      if (err instanceof AuthError) return route();
      if (destroyed || mySeq !== reqSeq || ctrlReq.signal.aborted) return;
      consecutiveFailures += 1;
      const delay = backoffMs(consecutiveFailures);
      const state = consecutiveFailures >= 2 ? 'offline' : 'reconnecting';
      const nextRetryAt = Date.now() + delay;
      const updateCountdown = () => {
        const leftMs = Math.max(0, nextRetryAt - Date.now());
        const sec = Math.ceil(leftMs / 1000);
        const pct = delay > 0 ? Math.round((leftMs / delay) * 100) : 0;
        hdr.setConnState(state, { retryInSec: sec });
        if (lastData && lastData.checks?.length > 0) {
          if (!body.querySelector('.banner')) redraw({ animateReveal: false, stale: true });
          else body.classList.add('mon-stale');
        } else {
          showStage({
            compact: true,
            mode: state,
            title: t('monOfflineTitle'),
            subtitle: t('monOfflineSub'),
            attempt: consecutiveFailures,
            retryInSec: sec,
            progressPct: pct,
            showSkeleton: true,
          });
        }
      };
      clearTimeout(recoverHudTimer);
      updateCountdown();
      clearInterval(countdownTimer);
      countdownTimer = setInterval(updateCountdown, 1000);
      scheduleNext(delay);
    }
  }

  recheckBtn.onclick = async () => {
    recheckBtn.disabled = true;
    recheckBtn.replaceChildren(icon('refresh', 'ico-sm spin'), t('recheck').replace(/^↻\s*/u, ''));
    try {
      const data = await api(
        `monitor/check?project=${encodeURIComponent(projectId)}&range=${encodeURIComponent(range)}`,
        { method: 'POST', timeoutMs: 20000 },
      );
      if (destroyed) return;
      consecutiveFailures = 0;
      clearInterval(countdownTimer);
      countdownTimer = null;
      lastData = data;
      cachedAt = Date.now();
      writeCache(range, data);
      wowStage = null;
      redraw({ animateReveal: !hasRenderedReal, stale: false });
      hasRenderedReal = true;
      hdr.setConnState('online');
      scheduleNext(15000);
    } catch (err) {
      if (err instanceof AuthError) return route();
      showToast(err.message, 'bad');
    } finally {
      recheckBtn.disabled = false;
      recheckBtn.replaceChildren(icon('refresh', 'ico-sm'), t('recheck').replace(/^↻\s*/u, ''));
    }
  };

  drawRangeButtons();
  loadMon();
  return {
    el: root,
    destroy() {
      destroyed = true;
      activeCtrl?.abort();
      clearTimeout(pollTimer);
      clearTimeout(recoverHudTimer);
      clearInterval(countdownTimer);
    },
  };
}

function stepLogView(projectId, runId, initialStepIdx, hdr) {
  let stepIdx = Number.isFinite(initialStepIdx) && initialStepIdx >= 0 ? initialStepIdx : 0;
  let timer = null;
  let destroyed = false;
  const switcherSlot = h('span', { class: 'unit-pills' });
  const statusEl = h('span', { class: 'svc-chip' });
  const backLink = h('a', { class: 'btn', href: `#/p/${projectId}/r/${runId}` }, icon('rotateCcw', 'ico-sm'), t('backToDeploy'));
  const msgEl = h('div', { class: 'toast-error', hidden: true });
  const bar = h('div', { class: 'subnav' }, backLink, switcherSlot, statusEl);
  let logExpanded = false;
  const logView = new LogView({
    logRules: meta?.ui?.logRules,
    foldLines: meta?.ui?.foldLines,
    foldShow: meta?.ui?.foldShow,
    defaultExpanded: true,
    onToggleExpand: () => {
      logExpanded = !logExpanded;
      logView.setExpanded(logExpanded);
      root.classList.toggle('log-maximized', logExpanded);
    },
  });
  const root = h('main', null, msgEl, bar, logView.el);

  async function refresh() {
    if (destroyed) return;
    try {
      const [run, stepRes] = await Promise.all([
        api(`projects/${projectId}/runs/${runId}`),
        api(`projects/${projectId}/runs/${runId}/steps/${stepIdx}/log`),
      ]);
      if (destroyed) return;
      const steps = run.steps ?? [];
      if (stepIdx >= steps.length) stepIdx = Math.max(0, steps.length - 1);
      switcherSlot.replaceChildren(
        ...steps.map((s, idx) => {
          const dotCls = s.status === 'success' ? 'ok' : s.status === 'failed' ? 'bad' : s.status === 'running' ? 'warn pulse' : 'muted';
          return h(
            'button',
            {
              type: 'button',
              class: `pill-tab${idx === stepIdx ? ' active' : ''}`,
              onclick: () => {
                stepIdx = idx;
                const hashUrl = `#/p/${projectId}/r/${runId}/s/${idx}`;
                if (location.hash !== hashUrl) history.replaceState(null, '', hashUrl);
                refresh();
              },
            },
            h('i', { class: `dot ${dotCls}` }),
            stepName(s),
          );
        }),
      );
      const cur = steps[stepIdx];
      if (cur) {
        const end = cur.finishedAt ? new Date(cur.finishedAt).getTime() : Date.now();
        const ms = cur.startedAt ? end - new Date(cur.startedAt).getTime() : null;
        const dotCls = cur.status === 'success' ? 'ok' : cur.status === 'failed' ? 'bad' : cur.status === 'running' ? 'warn pulse' : 'muted';
        statusEl.replaceChildren(h('i', { class: `dot ${dotCls}` }), `${t(cur.status)}${ms !== null ? ` · ${fmtSec(ms / 1000)}` : ''}`);
      }
      logView.setText(stepRes.text || '');
      hdr.setTs(true);
      if (!['success', 'failed', 'cancelled'].includes(run.status)) {
        timer = setTimeout(refresh, 2500);
      }
    } catch (err) {
      if (err instanceof AuthError) return route();
      msgEl.textContent = err.message;
      msgEl.hidden = false;
      hdr.setTs(false);
    }
  }

  refresh();
  hdr.onRetry(refresh);
  return {
    el: root,
    destroy() {
      destroyed = true;
      clearTimeout(timer);
      logView.destroy();
    },
  };
}

function unitsView(projectId, hdr, initialTarget = null) {
  const switcherSlot = h('span', { class: 'unit-pills' });
  const openTabLink = h(
    'a',
    { class: 'btn ghost', target: '_blank', rel: 'noopener noreferrer', title: t('openInNewTab'), hidden: true },
    icon('externalLink', 'ico-sm'),
  );
  const statusEl = h('span', { class: 'svc-chip' });
  const liveBtn = h('button', { type: 'button', class: 'btn ghost' }, icon('radio', 'ico-sm'), t('liveLogs'));
  const controlsEl = h('span', { class: 'nav-actions' });
  const msgEl = h('div', { class: 'toast-error', hidden: true });
  const bar = h('div', { class: 'subnav' }, switcherSlot, openTabLink, statusEl, liveBtn, controlsEl);
  let logExpanded = false;
  const logView = new LogView({
    logRules: meta?.ui?.logRules,
    foldLines: meta?.ui?.foldLines,
    foldShow: meta?.ui?.foldShow,
    onToggleExpand: () => {
      logExpanded = !logExpanded;
      logView.setExpanded(logExpanded);
      root.classList.toggle('log-maximized', logExpanded);
    },
  });
  const root = h('main', null, msgEl, bar, logView.el);

  let items = [];
  let selected = null;
  let timer = null;
  let liveEs = null;
  let liveMode = false;
  let liveBuf = [];
  let consecutiveFailures = 0;
  let destroyed = false;
  const pillButtons = [];
  const unitDots = new Map();

  function stopLiveStream() {
    if (liveEs) {
      liveEs.close();
      liveEs = null;
    }
    liveBtn.classList.remove('is-live');
    liveBtn.replaceChildren(icon('radio', 'ico-sm'), t('liveLogs'));
  }

  function startLiveStream() {
    stopLiveStream();
    if (!selected || destroyed) return;
    clearTimeout(timer);
    liveBuf = [];
    logView.setText('');
    const url =
      selected.kind === 'unit'
        ? `api/units/${encodeURIComponent(selected.id)}/stream?project=${encodeURIComponent(projectId)}&lines=150`
        : `api/logs/${encodeURIComponent(selected.id)}/stream?project=${encodeURIComponent(projectId)}`;
    liveEs = new EventSource(url, { withCredentials: true });
    liveBtn.classList.add('is-live');
    liveBtn.replaceChildren(icon('radio', 'ico-sm'), t('liveLogsStop'));
    hdr.setConnState('online');
    liveEs.addEventListener('line', (e) => {
      try {
        const d = JSON.parse(e.data);
        liveBuf.push(d.text ?? '');
        if (liveBuf.length > 2000) liveBuf.splice(0, liveBuf.length - 2000);
        logView.setText(liveBuf.join('\n'));
      } catch {
        /* ignore */
      }
    });
    liveEs.addEventListener('log', (e) => {
      try {
        const d = JSON.parse(e.data);
        const lines = String(d.text ?? '').split(/\r?\n/u);
        if (lines.length && lines[lines.length - 1] === '') lines.pop();
        liveBuf.push(...lines);
        if (liveBuf.length > 2000) liveBuf.splice(0, liveBuf.length - 2000);
        logView.setText(liveBuf.join('\n'));
      } catch {
        /* ignore */
      }
    });
    liveEs.addEventListener('error', () => {
      if (!liveMode || destroyed) return;
      hdr.setConnState('reconnecting');
    });
  }

  liveBtn.addEventListener('click', () => {
    liveMode = !liveMode;
    if (liveMode) startLiveStream();
    else {
      stopLiveStream();
      refreshContent();
    }
  });

  function statusDotCls(st) {
    if (!st || st.error) return 'muted';
    if (st.sub === 'auto-restart' || st.active === 'failed') return 'bad pulse';
    return st.active === 'active' ? 'ok' : 'muted';
  }

  function scheduleUnits(ms) {
    clearTimeout(timer);
    if (!destroyed) timer = setTimeout(refreshContent, ms);
  }

  async function refreshContent() {
    if (!selected || destroyed) return;
    clearTimeout(timer);
    try {
      if (selected.kind === 'unit') {
        const [st, j] = await Promise.all([
          api(`units/${encodeURIComponent(selected.id)}/status?project=${encodeURIComponent(projectId)}`),
          api(`units/${encodeURIComponent(selected.id)}/journal?project=${encodeURIComponent(projectId)}`),
        ]);
        const cls = statusDotCls(st);
        const dot = unitDots.get(selected.id);
        if (dot) dot.className = `dot ${cls}`;
        statusEl.replaceChildren(h('i', { class: `dot ${cls}` }), st.error ? st.error : `${st.active}/${st.sub}${st.uptime != null ? ` · ${fmtSec(st.uptime)}` : ''}`);
        logView.setText(j.text || '');
      } else {
        statusEl.textContent = selected.label;
        const res = await api(`logs/${encodeURIComponent(selected.id)}?project=${encodeURIComponent(projectId)}`);
        logView.setText(res.text || '');
      }
      consecutiveFailures = 0;
      hdr.setConnState('online');
      scheduleUnits(3000);
    } catch (err) {
      if (err instanceof AuthError) return route();
      consecutiveFailures += 1;
      const delay = backoffMs(consecutiveFailures);
      hdr.setConnState(consecutiveFailures >= 2 ? 'offline' : 'reconnecting', { retryInSec: Math.ceil(delay / 1000) });
      scheduleUnits(delay);
    }
  }

  function renderControls() {
    controlsEl.replaceChildren();
    if (!selected || selected.kind !== 'unit' || !selected.allowControl) return;
    for (const action of ['start', 'stop', 'restart']) {
      controlsEl.append(
        confirmButton({
          label: t(`unit${action[0].toUpperCase()}${action.slice(1)}`),
          question: t('confirmAction'),
          yes: action,
          no: '×',
          danger: action === 'stop',
          key: `unit-${action}`,
          onConfirm: async () => {
            msgEl.hidden = true;
            try {
              await api(`units/${encodeURIComponent(selected.id)}/control?project=${encodeURIComponent(projectId)}`, {
                method: 'POST',
                body: { action },
              });
              showToast(`${selected.label}: ${action}`, 'ok');
              await refreshContent();
            } catch (err) {
              showToast(err.message, 'bad');
              msgEl.textContent = err.message;
              msgEl.hidden = false;
            }
          },
        }),
      );
    }
  }

  (async () => {
    try {
      const [units, logs] = await Promise.all([
        api(`units?project=${encodeURIComponent(projectId)}`),
        api(`logs?project=${encodeURIComponent(projectId)}`),
      ]);
      items = [
        ...units.map((u) => ({ ...u, kind: 'unit' })),
        ...logs.map((l) => ({ ...l, kind: 'log', label: `${l.label}.log` })),
      ];
      if (items.length === 0) {
        logView.setText(t('noUnitsConfigured'));
        return;
      }
      const matchIdx = initialTarget
        ? items.findIndex((it) => it.kind === initialTarget.kind && (it.id === initialTarget.id || it.unit === initialTarget.id))
        : -1;
      const startIdx = matchIdx >= 0 ? matchIdx : 0;

      const selectItem = (idx, fetchNow = true) => {
        selected = items[idx];
        pillButtons.forEach((b, i) => b.classList.toggle('active', i === idx));
        const hashUrl = `#/p/${projectId}/${selected.kind === 'log' ? 'logs' : 'units'}/${encodeURIComponent(selected.id)}`;
        openTabLink.href = hashUrl;
        openTabLink.hidden = false;
        if (location.hash !== hashUrl) history.replaceState(null, '', hashUrl);
        renderControls();
        if (fetchNow) {
          if (liveMode) startLiveStream();
          else refreshContent();
        }
      };

      if (items.length <= 8) {
        switcherSlot.replaceChildren(
          ...items.map((it, idx) => {
            let lead;
            if (it.kind === 'unit') {
              lead = h('i', { class: 'dot muted' });
              unitDots.set(it.id, lead);
            } else {
              lead = icon('fileText', 'ico-sm');
            }
            const btn = h('button', { type: 'button', class: 'unit-pill', onclick: () => selectItem(idx) }, lead, it.label);
            pillButtons.push(btn);
            return btn;
          }),
        );
        // Light up status dots for all configured units on load
        Promise.all(
          items
            .filter((it) => it.kind === 'unit')
            .map((it) =>
              api(`units/${encodeURIComponent(it.id)}/status?project=${encodeURIComponent(projectId)}`)
                .then((st) => {
                  const dot = unitDots.get(it.id);
                  if (dot) dot.className = `dot ${statusDotCls(st)}`;
                })
                .catch(() => {}),
            ),
        );
      } else {
        const select = h(
          'select',
          { onchange: () => selectItem(Number(select.value)) },
          ...items.map((it, idx) => h('option', { value: String(idx), selected: idx === startIdx }, it.label)),
        );
        switcherSlot.replaceChildren(select);
      }

      selectItem(startIdx, false);
      await refreshContent();
      hdr.onRetry(() => {
        clearTimeout(timer);
        refreshContent();
      });
    } catch (err) {
      if (err instanceof AuthError) route();
    }
  })();

  return {
    el: root,
    onKey(e) {
      if (e.key === '/') {
        e.preventDefault();
        logView.focusFilter();
      } else if (e.key === 'Escape') {
        logView.clearFilter();
      }
    },
    destroy() {
      destroyed = true;
      clearTimeout(timer);
      stopLiveStream();
      logView.destroy();
    },
  };
}

function renderCommandCopyBar(cmd, hintText = t('doctorRunFixHint')) {
  return h(
    'div',
    { class: 'doctor-fix-bar' },
    h('span', { class: 'muted small' }, hintText),
    h('code', { class: 'doctor-cmd' }, cmd),
    h(
      'button',
      {
        type: 'button',
        class: 'btn doctor-fix',
        onclick: () => {
          navigator.clipboard?.writeText(cmd).then(() => showToast(t('copied'), 'ok')).catch(() => {});
        },
      },
      icon('copy', 'ico-sm'),
      t('doctorFixCopy'),
    ),
  );
}

function renderDoctorReport(rep, { projectId = null } = {}) {
  const userPill = h('span', { class: 'muted small' }, `${t('doctorRunningAs')}: ${rep.user}${rep.uid !== null ? ` (uid=${rep.uid})` : ''}`);
  const rows = [h('div', { class: 'doctor-meta' }, userPill)];
  if (!projectId && rep.system?.checks?.length) {
    rows.push(
      h(
        'div',
        { class: 'doctor-proj' },
        h('strong', null, t('doctorSystem')),
        h('span', { class: `pill ${rep.system.ok ? 'success' : 'failed'}` }, rep.system.ok ? t('doctorAllOk') : t('doctorIssues')),
      ),
    );
    for (const c of rep.system.checks) {
      const dotCls = c.ok ? 'ok' : c.level === 'warn' ? 'warn' : 'bad';
      rows.push(
        h(
          'div',
          { class: 'doctor-row' },
          h('i', { class: `dot ${dotCls}` }),
          h('span', { class: 'doctor-label' }, c.label),
          h('span', { class: 'doctor-detail' }, c.detail),
          !c.ok && c.fix ? renderCommandCopyBar(c.fix) : null,
        ),
      );
    }
  }
  const projects = projectId ? (rep.projects ?? []).filter((p) => p.id === projectId) : rep.projects ?? [];
  for (const proj of projects) {
    if (!projectId) {
      rows.push(
        h(
          'div',
          { class: 'doctor-proj' },
          h('strong', null, proj.name),
          h('span', { class: `pill ${proj.ok ? 'success' : 'failed'}` }, proj.ok ? t('doctorAllOk') : t('doctorIssues')),
        ),
      );
    }
    for (const c of proj.checks ?? []) {
      const dotCls = c.ok ? 'ok' : c.level === 'warn' ? 'warn' : 'bad';
      rows.push(
        h(
          'div',
          { class: 'doctor-row' },
          h('i', { class: `dot ${dotCls}` }),
          h('span', { class: 'doctor-label' }, c.label),
          h('span', { class: 'doctor-detail' }, c.detail),
          !c.ok && c.fix ? renderCommandCopyBar(c.fix) : null,
        ),
      );
    }
  }
  return h('div', { class: 'doctor-list' }, ...rows);
}

function settingsView(hdr) {
  let mode = 'form'; // 'form' | 'json'
  let formTab = 'server'; // 'server' | 'monitor' | 'projects'
  let rawCfg = null;
  let savedAuthObj = null;
  let dirty = false;

  const errEl = h('div', { class: 'toast-error', hidden: true });
  const dirtyBadge = h('span', { class: 'dirty-badge', hidden: true }, `• ${t('unsaved')}`);
  let settingsBar = null;
  const setDirty = (val) => {
    dirty = Boolean(val);
    dirtyBadge.hidden = !dirty;
    settingsBar?.classList.toggle('is-dirty', dirty);
  };
  const onBeforeUnload = (e) => {
    if (!dirty) return;
    e.preventDefault();
    e.returnValue = '';
  };
  window.addEventListener('beforeunload', onBeforeUnload);
  guardLeave = () => !dirty || confirm(t('unsavedLeaveConfirm'));

  const formTabBtn = h('button', { type: 'button', class: 'active', onclick: () => switchMode('form') }, icon('layout', 'ico-sm'), t('tabForm'));
  const jsonTabBtn = h('button', { type: 'button', onclick: () => switchMode('json') }, icon('code', 'ico-sm'), t('tabJson'));
  const segTabs = h('div', { class: 'seg-tabs' }, formTabBtn, jsonTabBtn);

  const subTabBtns = ['server', 'monitor', 'projects', 'jobs', 'fleet'].map((key) =>
    h(
      'button',
      {
        type: 'button',
        class: key === formTab ? 'active' : '',
        onclick: () => {
          formTab = key;
          subTabBtns.forEach((b, idx) => b.classList.toggle('active', ['server', 'monitor', 'projects', 'jobs', 'fleet'][idx] === formTab));
          syncFormTabVisibility();
        },
      },
      icon(
        key === 'server'
          ? 'server'
          : key === 'monitor'
            ? 'activity'
            : key === 'jobs'
              ? 'clock'
              : key === 'fleet'
                ? 'globe'
                : 'box',
        'ico-sm',
      ),
      t(
        key === 'server'
          ? 'settingsTabServer'
          : key === 'monitor'
            ? 'settingsTabMonitor'
            : key === 'jobs'
              ? 'settingsTabJobs'
              : key === 'fleet'
                ? 'settingsTabFleet'
                : 'settingsTabProjects',
      ),
    ),
  );
  const formSubTabs = h('div', { class: 'seg-tabs settings-subtabs' }, ...subTabBtns);

  const fmtBtn = h('button', {
    type: 'button',
    class: 'btn',
    hidden: true,
    onclick: () => {
      errEl.hidden = true;
      try {
        editor.value = JSON.stringify(JSON.parse(editor.value), null, 2);
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
      }
    },
  }, t('formatJson'));

  const pasteBtn = h('button', {
    type: 'button',
    class: 'btn',
    hidden: true,
    onclick: async () => {
      errEl.hidden = true;
      try {
        const text = await navigator.clipboard.readText();
        editor.focus();
        editor.value = text;
        showToast('OK', 'ok');
      } catch {
        errEl.textContent = t('pasteDenied');
        errEl.hidden = false;
        editor.focus();
      }
    },
  }, t('pasteJson'));

  const saveBtn = h('button', { type: 'button', class: 'btn primary', onclick: saveAll }, icon('save', 'ico-sm'), t('saveReload'));

  const editor = h('textarea', {
    class: 'config-editor',
    spellcheck: 'false',
    autocomplete: 'off',
    autocorrect: 'off',
    autocapitalize: 'off',
    hidden: true,
    oninput: () => {
      setDirty(true);
      try {
        JSON.parse(editor.value);
        errEl.hidden = true;
        saveBtn.disabled = false;
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
        saveBtn.disabled = true;
      }
    },
  });
  const formBody = h('div', { class: 'settings-box' });
  formBody.addEventListener('input', () => setDirty(true));
  formBody.addEventListener('change', () => setDirty(true));
  formBody.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn || btn.classList.contains('seg-btn')) return;
    if (btn.classList.contains('danger') || btn.classList.contains('danger-hover') || btn.textContent === '↑' || btn.textContent === '↓' || btn.textContent.includes(t('addItem')) || btn.textContent.includes(t('addStep').replace(/^\+\s*/u, '')) || btn.textContent.includes(t('addProject').replace(/^\+\s*/u, ''))) {
      setDirty(true);
    }
  });
  let serverCardEl = null;
  let monitorCardEl = null;
  let projectsWrapEl = null;
  let jobsCardEl = null;
  let fleetCardEl = null;
  function syncFormTabVisibility() {
    if (serverCardEl) serverCardEl.hidden = formTab !== 'server';
    if (monitorCardEl) monitorCardEl.hidden = formTab !== 'monitor';
    if (projectsWrapEl) projectsWrapEl.hidden = formTab !== 'projects';
    if (jobsCardEl) jobsCardEl.hidden = formTab !== 'jobs';
    if (fleetCardEl) fleetCardEl.hidden = formTab !== 'fleet';
  }

  let configWritable = true;
  let webFixReady = true;
  let configFixCmd = 'sudo deployed doctor --fix';
  let sudoersFallbackMsg = null;
  let pendingRetrySave = false;

  const permBanner = h('div', { class: 'perm-banner', hidden: true });

  function renderPermBanner() {
    if (configWritable && !sudoersFallbackMsg) {
      permBanner.hidden = true;
      permBanner.replaceChildren();
      return;
    }
    permBanner.hidden = false;
    if (!configWritable) {
      const canClickFix = Boolean(meta?.allowDoctorFix && webFixReady && !sudoersFallbackMsg);
      const actionEl = canClickFix
        ? (() => {
            const btn = h(
              'button',
              {
                type: 'button',
                class: 'btn primary',
                onclick: async () => {
                  btn.disabled = true;
                  btn.textContent = t('doctorFixing');
                  try {
                    const res = await api('doctor/fix', { method: 'POST', timeoutMs: 35000 });
                    showToast(res?.restarting ? `${t('doctorFixed')} · ${t('updating')}` : t('doctorFixed'), 'ok');
                    if (res?.report) {
                      doctorBadge.className = `pill ${res.report.ok ? 'success' : 'failed'}`;
                      doctorBadge.textContent = res.report.ok ? t('doctorAllOk') : t('doctorIssues');
                      doctorBox.open = !res.report.ok;
                      doctorBody.replaceChildren(renderDoctorReport(res.report));
                      configWritable = res.report.configWritable !== false;
                      webFixReady = res.report.webFixReady !== false;
                      configFixCmd = res.report.fixCommand || configFixCmd;
                    } else {
                      configWritable = true;
                    }
                    sudoersFallbackMsg = null;
                    renderPermBanner();
                    if (pendingRetrySave && configWritable) {
                      pendingRetrySave = false;
                      await saveAll();
                    }
                  } catch (err) {
                    if (err?.code === 'SUDOERS_REQUIRED' || err?.fixCommand) {
                      webFixReady = false;
                      sudoersFallbackMsg = t('doctorSudoersHint');
                      configFixCmd = err.fixCommand || configFixCmd;
                      renderPermBanner();
                    } else {
                      showToast(err.message, 'bad');
                      btn.disabled = false;
                      btn.textContent = pendingRetrySave ? t('configFixAndSave') : t('doctorFixPerms');
                    }
                  }
                },
              },
              pendingRetrySave ? t('configFixAndSave') : t('doctorFixPerms'),
            );
            return h('div', { class: 'perm-banner-actions' }, btn);
          })()
        : h(
            'div',
            { class: 'perm-banner-note' },
            h('div', { class: 'small' }, sudoersFallbackMsg || t('doctorSudoersHint')),
            renderCommandCopyBar(configFixCmd),
          );
      permBanner.replaceChildren(
        h('div', { class: 'perm-banner-head' }, icon('alertTriangle', 'ico-sm'), h('strong', null, t('configReadOnlyTitle'))),
        h('div', { class: 'small muted' }, t('configReadOnlyDesc')),
        actionEl,
      );
      return;
    }
    const closeBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn ghost',
        onclick: () => {
          sudoersFallbackMsg = null;
          renderPermBanner();
        },
      },
      '×',
    );
    permBanner.replaceChildren(
      h('div', { class: 'perm-banner-head' }, icon('alertTriangle', 'ico-sm'), h('strong', null, t('doctorIssues')), closeBtn),
      h('div', { class: 'small' }, sudoersFallbackMsg),
      renderCommandCopyBar(configFixCmd),
    );
  }

  const doctorBody = h('div', { class: 'doctor-body' });
  const doctorBadge = h('span', { class: 'pill muted' }, t('doctorChecking'));
  const doctorBtn = h(
    'button',
    {
      type: 'button',
      class: 'btn',
      onclick: (e) => {
        e.preventDefault();
        runDoctor();
      },
    },
    t('doctorRun'),
  );
  const doctorFixBtn = meta?.allowDoctorFix
    ? h(
        'button',
        {
          type: 'button',
          class: 'btn primary',
          onclick: async (e) => {
            e.preventDefault();
            doctorFixBtn.disabled = true;
            doctorFixBtn.textContent = t('doctorFixing');
            try {
              const res = await api('doctor/fix', { method: 'POST', timeoutMs: 35000 });
              showToast(res?.restarting ? `${t('doctorFixed')} · ${t('updating')}` : t('doctorFixed'), 'ok');
              doctorBadge.className = `pill ${res.report.ok ? 'success' : 'failed'}`;
              doctorBadge.textContent = res.report.ok ? t('doctorAllOk') : t('doctorIssues');
              doctorBox.open = !res.report.ok;
              doctorBody.replaceChildren(renderDoctorReport(res.report));
              configWritable = res.report.configWritable !== false;
              webFixReady = res.report.webFixReady !== false;
              configFixCmd = res.report.fixCommand || configFixCmd;
              sudoersFallbackMsg = null;
              renderPermBanner();
            } catch (err) {
              if (err?.code === 'SUDOERS_REQUIRED' || err?.fixCommand) {
                webFixReady = false;
                sudoersFallbackMsg = t('doctorSudoersHint');
                configFixCmd = err.fixCommand || configFixCmd;
                renderPermBanner();
              }
              showToast(err.message, 'bad');
            } finally {
              doctorFixBtn.disabled = false;
              doctorFixBtn.textContent = t('doctorFixPerms');
            }
          },
        },
        t('doctorFixPerms'),
      )
    : null;
  const doctorBox = h(
    'details',
    { class: 'doctor-box' },
    h('summary', { class: 'doctor-summary' }, h('strong', { class: 'k-ico' }, icon('wrench', 'ico-sm'), t('doctorTitle')), doctorBadge, h('div', { class: 'nav-actions' }, doctorFixBtn, doctorBtn)),
    doctorBody,
  );

  async function runDoctor() {
    doctorBtn.disabled = true;
    doctorBadge.className = 'pill muted';
    doctorBadge.textContent = t('doctorChecking');
    doctorBody.replaceChildren(h('div', { class: 'muted small' }, t('doctorChecking')));
    try {
      const rep = await api('doctor');
      doctorBadge.className = `pill ${rep.ok ? 'success' : 'failed'}`;
      doctorBadge.textContent = rep.ok ? t('doctorAllOk') : t('doctorIssues');
      doctorBox.open = !rep.ok;
      doctorBody.replaceChildren(renderDoctorReport(rep));
      configWritable = rep.configWritable !== false;
      webFixReady = rep.webFixReady !== false;
      configFixCmd = rep.fixCommand || configFixCmd;
      if (webFixReady) sudoersFallbackMsg = null;
      renderPermBanner();
    } catch (err) {
      doctorBadge.className = 'pill failed';
      doctorBadge.textContent = t('doctorIssues');
      doctorBox.open = true;
      doctorBody.replaceChildren(h('div', { class: 'toast-error' }, err.message));
    } finally {
      doctorBtn.disabled = false;
    }
  }

  const shortcutsFooter = h('div', { class: 'kbd-hint' }, t('shortcutsHint'));

  function subSection(title, count, bodyEl) {
    return h(
      'details',
      { class: 'form-sub' },
      h('summary', null, `${title} (${count})`),
      h('div', { class: 'form-sub-body' }, bodyEl),
    );
  }

  function renderCheckList(owner, key, title) {
    const box = h('div', { class: 'form-sub-body' });
    const draw = () => {
      const list = owner[key] || [];
      box.replaceChildren(
        ...list.map((c, idx) => {
          const targetVal = c.url || c.unit || c.host || c.command || '';
          const isHttp = (c.type || 'http') === 'http';
          return h(
            'div',
            { class: 'chk-edit-wrap' },
            h(
              'div',
              { class: 'mini-row' },
              h(
                'select',
                {
                  onchange: (e) => {
                    c.type = e.target.value;
                    draw();
                  },
                },
                ...['http', 'systemd', 'tcp', 'dns', 'command'].map((tp) => h('option', { value: tp, selected: (c.type || 'http') === tp }, tp)),
              ),
              h('input', { type: 'text', value: c.label || '', placeholder: 'label', oninput: (e) => { c.label = e.target.value; } }),
              h('input', {
                type: 'text',
                value: targetVal,
                placeholder: 'url / unit / host / cmd',
                oninput: (e) => {
                  const v = e.target.value;
                  delete c.url;
                  delete c.unit;
                  delete c.host;
                  delete c.command;
                  const tp = c.type || 'http';
                  if (tp === 'systemd') c.unit = v;
                  else if (tp === 'tcp' || tp === 'dns') c.host = v;
                  else if (tp === 'command') c.command = v;
                  else c.url = v;
                },
              }),
              h('button', { type: 'button', class: 'btn danger', onclick: () => { list.splice(idx, 1); draw(); } }, '×'),
            ),
            isHttp
              ? h(
                  'div',
                  { class: 'chk-http-opts' },
                  h('input', {
                    type: 'text',
                    value: c.hostHeader || '',
                    placeholder: 'Host / SNI (optional)',
                    oninput: (e) => {
                      const v = e.target.value.trim();
                      if (v) c.hostHeader = v;
                      else delete c.hostHeader;
                    },
                  }),
                  h(
                    'label',
                    { class: 'form-check', title: 'curl -k (skip TLS cert verification)' },
                    h('input', {
                      type: 'checkbox',
                      checked: c.insecure === true,
                      onchange: (e) => {
                        if (e.target.checked) c.insecure = true;
                        else delete c.insecure;
                      },
                    }),
                    '-k (insecure TLS)',
                  ),
                )
              : null,
          );
        }),
        h(
          'button',
          {
            type: 'button',
            class: 'btn',
            onclick: () => {
              owner[key] = owner[key] || [];
              owner[key].push({ id: `chk_${owner[key].length + 1}`, label: 'check', type: 'http', url: 'http://127.0.0.1:3000/' });
              draw();
            },
          },
          icon('plus', 'ico-sm'),
          t('addItem'),
        ),
      );
    };
    draw();
    return subSection(title, (owner[key] || []).length, box);
  }

  function renderForm() {
    if (!rawCfg) return;
    const ui = (rawCfg.ui = rawCfg.ui || {});
    const vars = (ui.customCssVars = ui.customCssVars || {});
    const mon = (rawCfg.monitor = rawCfg.monitor || {});
    const selfUp = (rawCfg.selfUpdate = rawCfg.selfUpdate || {});
    const listen = (rawCfg.listen = rawCfg.listen || {});
    if (rawCfg.auth && typeof rawCfg.auth === 'object') savedAuthObj = rawCfg.auth;

    const titleIn = h('input', { type: 'text', value: ui.title || 'deployed', oninput: (e) => { ui.title = e.target.value; } });
    const themeSel = h(
      'select',
      { onchange: (e) => { ui.theme = e.target.value; } },
      ...['dark', 'light', 'auto'].map((v) => h('option', { value: v, selected: (ui.theme || 'dark') === v }, v)),
    );
    const langCfgSel = h(
      'select',
      { onchange: (e) => { ui.lang = e.target.value; } },
      ...['en', 'ru'].map((v) => h('option', { value: v, selected: (ui.lang || 'en') === v }, v.toUpperCase())),
    );
    const makeColorField = (varName, defHex) => {
      const hexLabel = h('span', { class: 'muted small' }, vars[varName] || defHex);
      const inp = h('input', {
        type: 'color',
        value: vars[varName] || defHex,
        oninput: (e) => {
          vars[varName] = e.target.value;
          hexLabel.textContent = e.target.value;
          document.documentElement.style.setProperty(varName, e.target.value);
        },
      });
      return {
        el: h('div', { class: 'color-pick' }, inp, hexLabel),
        reset() {
          delete vars[varName];
          inp.value = defHex;
          hexLabel.textContent = defHex;
          document.documentElement.style.removeProperty(varName);
        },
      };
    };
    const accField = makeColorField('--acc', '#58a6ff');
    const okField = makeColorField('--ok', '#3fb950');
    const warnField = makeColorField('--warn', '#d29922');
    const badField = makeColorField('--bad', '#f85149');
    const resetColorsBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn ghost',
        onclick: () => {
          accField.reset();
          okField.reset();
          warnField.reset();
          badField.reset();
          setDirty(true);
        },
      },
      icon('rotateCcw', 'ico-sm'),
      t('resetColors'),
    );
    const tzCfg = h('input', { type: 'text', value: ui.timezone || 'local', oninput: (e) => { ui.timezone = e.target.value || 'local'; } });
    const portIn = h('input', { type: 'number', min: '1', max: '65535', value: String(listen.port ?? 6767), oninput: (e) => { listen.port = Number(e.target.value) || 6767; } });
    const baseIn = h('input', {
      type: 'text',
      value: rawCfg.basePath || '',
      placeholder: '/deploy',
      oninput: (e) => {
        const v = e.target.value.trim();
        if (v) rawCfg.basePath = v;
        else delete rawCfg.basePath;
      },
    });
    const hostsIn = h('input', {
      type: 'text',
      value: Array.isArray(rawCfg.allowedHosts) ? rawCfg.allowedHosts.join(', ') : '',
      placeholder: 'deploy.example.com',
      oninput: (e) => {
        const list = e.target.value.split(',').map((s) => s.trim()).filter(Boolean);
        if (list.length) rawCfg.allowedHosts = list;
        else delete rawCfg.allowedHosts;
      },
    });

    const authEnabled = rawCfg.auth !== false && rawCfg.auth?.enabled !== false;
    const authSel = h(
      'select',
      {
        onchange: (e) => {
          if (e.target.value === 'off') rawCfg.auth = false;
          else rawCfg.auth = savedAuthObj || { passwordHash: 'PASTE_SCRYPT_HASH' };
        },
      },
      h('option', { value: 'on', selected: authEnabled }, t('authEnabledOpt')),
      h('option', { value: 'off', selected: !authEnabled }, t('authDisabledOpt')),
    );

    const monEn = h('input', { type: 'checkbox', checked: mon.enabled !== false, onchange: (e) => { mon.enabled = e.target.checked; } });
    const monInt = h('input', { type: 'number', min: '5', value: String(mon.intervalSec ?? 30), oninput: (e) => { mon.intervalSec = Number(e.target.value) || 30; } });
    const autoRel = h('input', { type: 'checkbox', checked: selfUp.autoReloadCode !== false, onchange: (e) => { selfUp.autoReloadCode = e.target.checked; } });
    const webUp = h('input', { type: 'checkbox', checked: selfUp.allowWebUpdate !== false, onchange: (e) => { selfUp.allowWebUpdate = e.target.checked; } });

    // Header links editor
    const linksBox = h('div', { class: 'form-sub-body' });
    const drawLinks = () => {
      const list = ui.links || [];
      linksBox.replaceChildren(
        ...list.map((lk, idx) =>
          h(
            'div',
            { class: 'mini-row narrow' },
            h('input', { type: 'text', value: lk.label || '', placeholder: 'label', oninput: (e) => { lk.label = e.target.value; } }),
            h('input', { type: 'text', value: lk.url || '', placeholder: 'https://...', oninput: (e) => { lk.url = e.target.value; } }),
            h('span'),
            h('button', { type: 'button', class: 'btn danger', onclick: () => { list.splice(idx, 1); drawLinks(); } }, '×'),
          ),
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'btn',
            onclick: () => {
              ui.links = ui.links || [];
              ui.links.push({ label: 'grafana', url: 'https://example.com' });
              drawLinks();
            },
          },
          icon('plus', 'ico-sm'),
          t('addItem'),
        ),
      );
    };
    drawLinks();

    // Global monitor units editor
    const gUnitsBox = h('div', { class: 'form-sub-body' });
    const drawGlobalUnits = () => {
      const list = mon.units || [];
      gUnitsBox.replaceChildren(
        ...list.map((u, idx) => {
          const obj = typeof u === 'string' ? { unit: u, label: u.replace(/\.service$/u, ''), allowControl: false } : u;
          if (typeof u === 'string') list[idx] = obj;
          return h(
            'div',
            { class: 'mini-row narrow' },
            h('input', { type: 'text', value: obj.label || '', placeholder: 'label', oninput: (e) => { obj.label = e.target.value; } }),
            h('input', { type: 'text', value: obj.unit || '', placeholder: 'nginx.service', oninput: (e) => { obj.unit = e.target.value; } }),
            h('label', { class: 'form-check' }, h('input', { type: 'checkbox', checked: obj.allowControl === true, onchange: (e) => { obj.allowControl = e.target.checked; } }), t('allowControl')),
            h('button', { type: 'button', class: 'btn danger', onclick: () => { list.splice(idx, 1); drawGlobalUnits(); } }, '×'),
          );
        }),
        h(
          'button',
          {
            type: 'button',
            class: 'btn',
            onclick: () => {
              mon.units = mon.units || [];
              mon.units.push({ id: `u_${mon.units.length + 1}`, label: 'nginx', unit: 'nginx.service', allowControl: false });
              drawGlobalUnits();
            },
          },
          icon('plus', 'ico-sm'),
          t('addItem'),
        ),
      );
    };
    drawGlobalUnits();

    const listenHostIn = h('input', {
      type: 'text',
      value: listen.host ?? '127.0.0.1',
      placeholder: '127.0.0.1',
      oninput: (e) => { listen.host = e.target.value.trim() || '127.0.0.1'; },
    });
    const dataDirIn = h('input', {
      type: 'text',
      value: rawCfg.dataDir ?? 'data',
      placeholder: '/var/lib/deployed',
      oninput: (e) => {
        const v = e.target.value.trim();
        if (v) rawCfg.dataDir = v;
        else delete rawCfg.dataDir;
      },
    });
    const concIn = h('input', {
      type: 'number',
      min: '1',
      value: String(rawCfg.concurrency ?? 1),
      oninput: (e) => { rawCfg.concurrency = Math.max(1, Number(e.target.value) || 1); },
    });
    const cookieSecVal = rawCfg.cookieSecure === true ? 'true' : rawCfg.cookieSecure === false ? 'false' : 'auto';
    const cookieSecSel = h(
      'select',
      {
        onchange: (e) => {
          if (e.target.value === 'true') rawCfg.cookieSecure = true;
          else if (e.target.value === 'false') rawCfg.cookieSecure = false;
          else delete rawCfg.cookieSecure;
        },
      },
      h('option', { value: 'auto', selected: cookieSecVal === 'auto' }, 'auto'),
      h('option', { value: 'true', selected: cookieSecVal === 'true' }, 'true'),
      h('option', { value: 'false', selected: cookieSecVal === 'false' }, 'false'),
    );
    const trustProxyIn = h('input', {
      type: 'checkbox',
      checked: rawCfg.trustProxy ?? ['127.0.0.1', '::1', 'localhost'].includes(listen.host ?? '127.0.0.1'),
      onchange: (e) => { rawCfg.trustProxy = e.target.checked; },
    });
    const foldLinesIn = h('input', {
      type: 'number',
      min: '1',
      value: String(ui.foldLines ?? 12),
      oninput: (e) => { ui.foldLines = Math.max(1, Number(e.target.value) || 12); },
    });
    const foldShowIn = h('input', {
      type: 'number',
      min: '1',
      value: String(ui.foldShow ?? 6),
      oninput: (e) => { ui.foldShow = Math.max(1, Number(e.target.value) || 6); },
    });
    const customCssIn = h('input', {
      type: 'text',
      value: ui.customCss || '',
      placeholder: '/etc/deployed/custom.css',
      oninput: (e) => {
        const v = e.target.value.trim();
        if (v) ui.customCss = v;
        else delete ui.customCss;
      },
    });
    const monRetIn = h('input', {
      type: 'number',
      min: '1',
      value: String(mon.retentionDays ?? 7),
      oninput: (e) => { mon.retentionDays = Math.max(1, Number(e.target.value) || 7); },
    });
    const projTlsWarnInputs = [];
    const monTlsOverrideEl = h('small', { class: 'warn', hidden: true });
    const syncMonTlsOverrideNote = () => {
      const overrides = (rawCfg.projects || [])
        .filter((p) => p.monitor?.tls && typeof p.monitor.tls === 'object' && p.monitor.tls.warnDays != null)
        .map((p) => `${p.name || p.id} (${p.monitor.tls.warnDays}d)`);
      monTlsOverrideEl.hidden = overrides.length === 0;
      if (overrides.length > 0) monTlsOverrideEl.textContent = t('tlsOverrideHint', overrides.join(', '));
    };
    syncMonTlsOverrideNote();

    const onMonTlsWarn = (e) => {
      const raw = e.target.value.trim();
      if (raw === '') {
        delete mon.tlsWarnDays;
      } else {
        const n = Number(raw);
        if (Number.isInteger(n) && n >= 0) mon.tlsWarnDays = n;
        else delete mon.tlsWarnDays;
      }
      for (const p of rawCfg.projects || []) {
        if (p.monitor?.tls && typeof p.monitor.tls === 'object' && p.monitor.tls.warnDays != null) {
          delete p.monitor.tls.warnDays;
          if (!p.monitor.tls.host && !p.monitor.tls.sni) delete p.monitor.tls;
        }
      }
      for (const inp of projTlsWarnInputs) {
        inp.value = '';
        inp.placeholder = String(mon.tlsWarnDays ?? 14);
      }
      syncMonTlsOverrideNote();
    };
    const monTlsWarnIn = h('input', {
      type: 'number',
      min: '0',
      placeholder: '14',
      value: mon.tlsWarnDays != null ? String(mon.tlsWarnDays) : '',
      oninput: onMonTlsWarn,
      onchange: onMonTlsWarn,
    });
    const monGw = (mon.gateway = mon.gateway || {});
    const monGwEn = h('input', {
      type: 'checkbox',
      checked: monGw.enabled !== false,
      onchange: (e) => { monGw.enabled = e.target.checked; },
    });

    // Host vitals settings
    const monHost = (mon.host = mon.host || {});
    const hostBox = h(
      'div',
      { class: 'form-grid' },
      h('div', { class: 'form-row span-2' }, h('label', { class: 'form-check' }, h('input', { type: 'checkbox', checked: monHost.enabled !== false, onchange: (e) => { monHost.enabled = e.target.checked; } }), t('monEnabled'))),
      h('div', { class: 'form-row' }, h('label', null, t('monDiskPath')), h('input', { type: 'text', value: monHost.diskPath || '/', oninput: (e) => { monHost.diskPath = e.target.value || '/'; } })),
      h('div', { class: 'form-row' }, h('label', null, t('monRamWarn')), h('input', { type: 'number', min: '1', max: '100', value: String(monHost.ramWarnPct ?? 75), oninput: (e) => { monHost.ramWarnPct = Number(e.target.value) || 75; } })),
      h('div', { class: 'form-row' }, h('label', null, t('monRamBad')), h('input', { type: 'number', min: '1', max: '100', value: String(monHost.ramBadPct ?? 90), oninput: (e) => { monHost.ramBadPct = Number(e.target.value) || 90; } })),
      h('div', { class: 'form-row' }, h('label', null, t('monDiskWarn')), h('input', { type: 'number', min: '1', max: '100', value: String(monHost.diskWarnPct ?? 75), oninput: (e) => { monHost.diskWarnPct = Number(e.target.value) || 75; } })),
      h('div', { class: 'form-row' }, h('label', null, t('monDiskBad')), h('input', { type: 'number', min: '1', max: '100', value: String(monHost.diskBadPct ?? 90), oninput: (e) => { monHost.diskBadPct = Number(e.target.value) || 90; } })),
    );

    // External probes settings
    const monExt = (mon.external = mon.external || {});
    const extTcpObj = monExt.tcp && typeof monExt.tcp === 'object' ? monExt.tcp : { host: '1.1.1.1', port: 443 };
    const extBox = h(
      'div',
      { class: 'form-grid' },
      h('div', { class: 'form-row span-2' }, h('label', { class: 'form-check' }, h('input', { type: 'checkbox', checked: monExt.enabled !== false, onchange: (e) => { monExt.enabled = e.target.checked; } }), t('monEnabled'))),
      h('div', { class: 'form-row' }, h('label', null, 'TCP host'), h('input', { type: 'text', value: monExt.tcp === false || monExt.tcp === null ? '' : (extTcpObj.host || ''), placeholder: '1.1.1.1', oninput: (e) => { const v = e.target.value.trim(); if (!v) monExt.tcp = false; else { extTcpObj.host = v; monExt.tcp = extTcpObj; } } })),
      h('div', { class: 'form-row' }, h('label', null, 'TCP port'), h('input', { type: 'number', value: String(extTcpObj.port ?? 443), oninput: (e) => { extTcpObj.port = Number(e.target.value) || 443; if (monExt.tcp !== false && monExt.tcp !== null) monExt.tcp = extTcpObj; } })),
      h('div', { class: 'form-row' }, h('label', null, 'DNS host'), h('input', { type: 'text', value: monExt.dns === false || monExt.dns === null ? '' : (monExt.dns ?? 'ya.ru'), placeholder: 'ya.ru', oninput: (e) => { const v = e.target.value.trim(); monExt.dns = v || false; } })),
      h('div', { class: 'form-row' }, h('label', null, 'HTTP URL'), h('input', { type: 'text', value: monExt.http === false || monExt.http === null ? '' : (monExt.http ?? 'https://ya.ru/'), placeholder: 'https://ya.ru/', oninput: (e) => { const v = e.target.value.trim(); monExt.http = v || false; } })),
    );

    // LAN targets editor
    const lanBox = h('div', { class: 'form-sub-body' });
    const drawLan = () => {
      const list = mon.lanTargets || [];
      lanBox.replaceChildren(
        ...list.map((lt, idx) =>
          h(
            'div',
            { class: 'mini-row' },
            h('input', { type: 'text', value: lt.label || '', placeholder: 'label', oninput: (e) => { lt.label = e.target.value; } }),
            h('input', { type: 'text', value: lt.host || '', placeholder: '192.168.1.10', oninput: (e) => { lt.host = e.target.value; } }),
            h('input', {
              type: 'text',
              value: Array.isArray(lt.ports) ? lt.ports.join(', ') : '80, 443',
              placeholder: '80, 443',
              oninput: (e) => {
                const nums = e.target.value.split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
                lt.ports = nums.length ? nums : [80, 443];
              },
            }),
            h('button', { type: 'button', class: 'btn danger', onclick: () => { list.splice(idx, 1); drawLan(); } }, '×'),
          ),
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'btn',
            onclick: () => {
              mon.lanTargets = mon.lanTargets || [];
              const n = mon.lanTargets.length + 1;
              mon.lanTargets.push({ id: `lan_${n}`, label: `lan_${n}`, host: '192.168.1.10', ports: [80, 443] });
              drawLan();
            },
          },
          icon('plus', 'ico-sm'),
          t('addItem'),
        ),
      );
    };
    drawLan();

    // Log highlight rules editor
    const rulesBox = h('div', { class: 'form-sub-body' });
    const drawRules = () => {
      const list = ui.logRules || [];
      rulesBox.replaceChildren(
        ...list.map((r, idx) =>
          h(
            'div',
            { class: 'mini-row' },
            h('input', { type: 'text', value: r.pattern || '', placeholder: '^WARN', oninput: (e) => { r.pattern = e.target.value; } }),
            h('input', { type: 'text', value: r.flags || '', placeholder: 'i', oninput: (e) => { if (e.target.value) r.flags = e.target.value; else delete r.flags; } }),
            h(
              'select',
              { onchange: (e) => { r.cls = e.target.value; } },
              ...['ok', 'bad', 'stage', 'noise'].map((c) => h('option', { value: c, selected: (r.cls || 'stage') === c }, c)),
            ),
            h('button', { type: 'button', class: 'btn danger', onclick: () => { list.splice(idx, 1); drawRules(); } }, '×'),
          ),
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'btn',
            onclick: () => {
              ui.logRules = ui.logRules || [];
              ui.logRules.push({ pattern: '^WARN', cls: 'bad' });
              drawRules();
            },
          },
          icon('plus', 'ico-sm'),
          t('addItem'),
        ),
      );
    };
    drawRules();

    // Global monitor logs editor
    const gLogsBox = h('div', { class: 'form-sub-body' });
    const drawGlobalLogs = () => {
      const entries = Object.entries(mon.logs || {});
      gLogsBox.replaceChildren(
        ...entries.map(([key, val]) => {
          const obj = typeof val === 'string' ? { path: val, label: key } : { ...val };
          return h(
            'div',
            { class: 'mini-row' },
            h('input', { type: 'text', value: obj.label || key, placeholder: 'label', oninput: (e) => { obj.label = e.target.value; mon.logs[key] = obj; } }),
            h('input', { type: 'text', value: obj.path || '', placeholder: '/var/log/app.log', oninput: (e) => { obj.path = e.target.value; mon.logs[key] = obj; } }),
            h('input', { type: 'text', value: obj.step || '', placeholder: t('stepOptional'), oninput: (e) => { if (e.target.value) obj.step = e.target.value; else delete obj.step; mon.logs[key] = obj; } }),
            h('button', { type: 'button', class: 'btn danger', onclick: () => { delete mon.logs[key]; drawGlobalLogs(); } }, '×'),
          );
        }),
        h(
          'button',
          {
            type: 'button',
            class: 'btn',
            onclick: () => {
              mon.logs = mon.logs || {};
              const k = `log_${Object.keys(mon.logs).length + 1}`;
              mon.logs[k] = { label: k, path: '/var/log/app.log' };
              drawGlobalLogs();
            },
          },
          icon('plus', 'ico-sm'),
          t('addItem'),
        ),
      );
    };
    drawGlobalLogs();

    const colorPalette = h(
      'div',
      { class: 'color-palette' },
      h('span', { class: 'color-palette-lbl' }, icon('palette', 'ico-sm'), t('themeColors')),
      h('div', { class: 'color-palette-item' }, h('label', null, t('accentColor')), accField.el),
      h('div', { class: 'color-palette-item' }, h('label', null, t('okColor')), okField.el),
      h('div', { class: 'color-palette-item' }, h('label', null, t('warnColor')), warnField.el),
      h('div', { class: 'color-palette-item' }, h('label', null, t('badColor')), badField.el),
      resetColorsBtn,
    );

    const serverCard = h(
      'section',
      { class: 'form-card' },
      h('h3', null, h('span', { class: 'k-ico' }, icon('palette', 'ico-sm'), t('settingsTabServer'))),
      h(
        'div',
        { class: 'form-grid' },
        h('div', { class: 'form-row' }, h('label', null, t('uiTitleLabel')), titleIn),
        h('div', { class: 'form-row' }, h('label', null, t('uiThemeDefault')), themeSel),
        h('div', { class: 'form-row' }, h('label', null, t('defaultLang')), langCfgSel),
        h('div', { class: 'form-row' }, h('label', null, t('timezone')), tzCfg),
        h('div', { class: 'form-row' }, h('label', null, t('authMode')), authSel),
        h('div', { class: 'form-row' }, h('label', null, t('serverHost')), listenHostIn),
        h('div', { class: 'form-row' }, h('label', null, t('serverPort')), portIn),
        h('div', { class: 'form-row' }, h('label', null, t('basePath'), helpTip(t('helpBasePath'), { below: true })), baseIn),
        h('div', { class: 'form-row' }, h('label', null, t('dataDir')), dataDirIn),
        h('div', { class: 'form-row' }, h('label', null, t('concurrency')), concIn),
        h('div', { class: 'form-row' }, h('label', null, t('cookieSecure'), helpTip(t('helpCookieSecure'))), cookieSecSel),
        h('div', { class: 'form-row' }, h('label', null, t('foldLines'), helpTip(t('helpFoldLogs'))), foldLinesIn),
        h('div', { class: 'form-row' }, h('label', null, t('foldShow')), foldShowIn),
        h('div', { class: 'form-row' }, h('label', null, t('customCss')), customCssIn),
        h('div', { class: 'form-row span-2' }, h('label', null, t('allowedHosts'), helpTip(t('helpAllowedHosts'))), hostsIn),
      ),
      colorPalette,
      h(
        'div',
        { class: 'prefs-row' },
        h('label', { class: 'form-check' }, trustProxyIn, t('trustProxy'), helpTip(t('helpTrustProxy'))),
        h('label', { class: 'form-check' }, autoRel, t('autoReload'), helpTip(t('helpAutoReload'))),
        h('label', { class: 'form-check' }, webUp, t('webUpdate')),
      ),
      subSection(t('linksSection'), (ui.links || []).length, linksBox),
      subSection(t('logRulesSection'), (ui.logRules || []).length, rulesBox),
    );

    const pubStatusObj =
      mon.publicStatus && typeof mon.publicStatus === 'object'
        ? mon.publicStatus
        : mon.publicStatus === true
          ? { enabled: true }
          : { enabled: false };
    mon.publicStatus = pubStatusObj;
    const pubStatusBox = h(
      'div',
      { class: 'form-grid' },
      h(
        'div',
        { class: 'form-row span-2' },
        h(
          'label',
          { class: 'form-check' },
          h('input', {
            type: 'checkbox',
            checked: pubStatusObj.enabled === true,
            onchange: (e) => {
              pubStatusObj.enabled = e.target.checked;
            },
          }),
          t('publicStatusEnabled'),
        ),
      ),
      h(
        'div',
        { class: 'form-row' },
        h('label', null, t('publicStatusTitle')),
        h('input', {
          type: 'text',
          value: pubStatusObj.title || '',
          placeholder: ui.title || 'Status',
          oninput: (e) => {
            if (e.target.value.trim()) pubStatusObj.title = e.target.value.trim();
            else delete pubStatusObj.title;
          },
        }),
      ),
      h(
        'div',
        { class: 'form-row' },
        h('label', null, t('publicStatusDesc')),
        h('input', {
          type: 'text',
          value: pubStatusObj.description || '',
          placeholder: 'Service status & uptime',
          oninput: (e) => {
            if (e.target.value.trim()) pubStatusObj.description = e.target.value.trim();
            else delete pubStatusObj.description;
          },
        }),
      ),
      h(
        'div',
        { class: 'form-row span-2' },
        h(
          'div',
          { class: 'k-ico' },
          h('a', { class: 'btn ghost', href: 'status', target: '_blank', rel: 'noopener noreferrer' }, icon('externalLink', 'ico-sm'), t('statusOpenLink')),
          h(
            'button',
            {
              type: 'button',
              class: 'btn ghost',
              onclick: () => {
                const pid = rawCfg.projects?.[0]?.id;
                const base = `${location.origin}${location.pathname.replace(/\/+$/u, '')}`;
                const md = pid
                  ? `![${pid} status](${base}/api/badge/${encodeURIComponent(pid)}.svg)`
                  : `![status](${base}/api/badge.svg)`;
                navigator.clipboard?.writeText(md).then(() => showToast(t('badgeCopied'), 'ok')).catch(() => {});
              },
            },
            icon('copy', 'ico-sm'),
            t('copyBadge'),
          ),
        ),
      ),
    );

    const monitorCard = h(
      'section',
      { class: 'form-card' },
      h('h3', null, h('span', { class: 'k-ico' }, icon('activity', 'ico-sm'), t('settingsTabMonitor'))),
      h(
        'div',
        { class: 'form-grid' },
        h('div', { class: 'form-row' }, h('label', null, t('monInterval'), helpTip(t('helpMonInterval'), { below: true })), monInt),
        h('div', { class: 'form-row' }, h('label', null, t('monRetentionDays'), helpTip(t('helpMonRetention'), { below: true })), monRetIn),
        h('div', { class: 'form-row' }, h('label', null, t('monTlsWarnDays'), helpTip(t('helpMonTlsWarn'), { below: true })), monTlsWarnIn, monTlsOverrideEl),
      ),
      h(
        'div',
        { class: 'prefs-row' },
        h('label', { class: 'form-check' }, monEn, t('monEnabled')),
        h('label', { class: 'form-check' }, monGwEn, t('monGateway'), helpTip(t('helpMonGateway'))),
      ),
      subSection(t('monHostSection'), monHost.enabled !== false ? 1 : 0, hostBox),
      subSection(t('monExternalSection'), monExt.enabled !== false ? 1 : 0, extBox),
      subSection(t('monLanTargetsSection'), (mon.lanTargets || []).length, lanBox),
      subSection(t('publicStatusSection'), pubStatusObj.enabled ? 1 : 0, pubStatusBox),
      subSection(t('globalUnitsSection'), (mon.units || []).length, gUnitsBox),
      subSection(t('globalLogsSection'), Object.keys(mon.logs || {}).length, gLogsBox),
    );

    const projCards = (rawCfg.projects || []).map((p, pIdx) => {
      const strat = p.strategy || 'releases';
      function renderStepList(field, labelText, { required = false } = {}) {
        const box = h('div', { class: 'form-sub-body' });
        function draw() {
          const list = (p[field] = p[field] || []);
          box.replaceChildren(
            ...list.map((s, sIdx) =>
              h(
                'div',
                { class: 'step-row-ext' },
                h('input', { type: 'text', value: s.name || '', placeholder: 'name', oninput: (e) => { s.name = e.target.value; } }),
                h('input', { type: 'text', value: s.run || '', placeholder: 'command', oninput: (e) => { s.run = e.target.value; } }),
                h('input', { type: 'number', min: '1', value: s.timeoutSec ?? '', placeholder: t('stepTimeout'), title: t('stepTimeout'), oninput: (e) => { const n = Number(e.target.value); if (n > 0) s.timeoutSec = n; else delete s.timeoutSec; } }),
                h('input', { type: 'text', value: s.cwd || '', placeholder: t('stepCwd'), title: t('stepCwd'), autocomplete: 'off', 'data-lpignore': 'true', 'data-1p-ignore': 'true', oninput: (e) => { if (e.target.value.trim()) s.cwd = e.target.value.trim(); else delete s.cwd; } }),
                h('label', { class: 'form-check', title: t('continueOnError') }, h('input', { type: 'checkbox', checked: s.continueOnError === true, onchange: (e) => { if (e.target.checked) s.continueOnError = true; else delete s.continueOnError; } }), 'soft'),
                h('button', { type: 'button', class: 'btn ghost', disabled: sIdx === 0, onclick: () => { [list[sIdx - 1], list[sIdx]] = [list[sIdx], list[sIdx - 1]]; draw(); } }, '↑'),
                h('button', { type: 'button', class: 'btn ghost', disabled: sIdx === list.length - 1, onclick: () => { [list[sIdx + 1], list[sIdx]] = [list[sIdx], list[sIdx + 1]]; draw(); } }, '↓'),
                h('button', { type: 'button', class: 'btn danger', onclick: () => { list.splice(sIdx, 1); if (!list.length && !required) delete p[field]; draw(); } }, '×'),
              ),
            ),
            h('button', { type: 'button', class: 'btn', onclick: () => {
              const list = (p[field] = p[field] || []);
              list.push({ name: 'step', run: 'echo ok' });
              draw();
              const rows = box.querySelectorAll('.step-row-ext');
              const lastInput = rows[rows.length - 1]?.querySelector('input[type="text"]');
              if (lastInput) {
                lastInput.scrollIntoView({ block: 'nearest' });
                lastInput.focus();
                lastInput.select();
              }
            } }, icon('plus', 'ico-sm'), t('addStep').replace(/^\+\s*/u, '')),
          );
        }
        draw();
        return required ? h('div', { class: 'form-row' }, h('label', null, labelText), box) : subSection(labelText, (p[field] || []).length, box);
      }
      const preBox = renderStepList('preDeploy', t('preDeploySteps'));
      const stepsBox = renderStepList('steps', t('projSteps'), { required: true });
      const postBox = renderStepList('postDeploy', t('postDeploySteps'));
      const rbBox = renderStepList('rollbackSteps', t('rollbackStepsLabel'));

      // Project environment variables editor
      const envBox = h('div', { class: 'form-sub-body' });
      const drawEnv = () => {
        const entries = Object.entries(p.env || {});
        envBox.replaceChildren(
          ...entries.map(([k, v]) =>
            h(
              'div',
              { class: 'mini-row narrow' },
              h('input', {
                type: 'text',
                value: k,
                placeholder: 'KEY',
                onchange: (e) => {
                  const nk = e.target.value.trim();
                  if (!nk || nk === k) return;
                  const val = p.env[k];
                  delete p.env[k];
                  p.env[nk] = val;
                  drawEnv();
                },
              }),
              h('input', { type: 'text', value: String(v ?? ''), placeholder: 'value', oninput: (e) => { p.env[k] = e.target.value; } }),
              h('span'),
              h('button', { type: 'button', class: 'btn danger', onclick: () => { delete p.env[k]; if (!Object.keys(p.env).length) delete p.env; drawEnv(); } }, '×'),
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'btn',
              onclick: () => {
                p.env = p.env || {};
                const k = `VAR_${Object.keys(p.env).length + 1}`;
                p.env[k] = '';
                drawEnv();
              },
            },
            icon('plus', 'ico-sm'),
            t('addItem'),
          ),
        );
      };
      drawEnv();

      // Per-project units editor
      const pUnitsBox = h('div', { class: 'form-sub-body' });
      const drawProjUnits = () => {
        const list = p.units || [];
        pUnitsBox.replaceChildren(
          ...list.map((u, idx) => {
            const obj = typeof u === 'string' ? { id: u.replace(/\.service$/u, ''), label: u.replace(/\.service$/u, ''), unit: u, allowControl: false } : u;
            if (typeof u === 'string') list[idx] = obj;
            return h(
              'div',
              { class: 'mini-row narrow' },
              h('input', { type: 'text', value: obj.label || '', placeholder: 'label', oninput: (e) => { obj.label = e.target.value; } }),
              h('input', { type: 'text', value: obj.unit || '', placeholder: 'app.service', oninput: (e) => { obj.unit = e.target.value; obj.id = obj.id || e.target.value.replace(/\.service$/u, ''); } }),
              h('label', { class: 'form-check' }, h('input', { type: 'checkbox', checked: obj.allowControl === true, onchange: (e) => { obj.allowControl = e.target.checked; } }), t('allowControl')),
              h('button', { type: 'button', class: 'btn danger', onclick: () => { list.splice(idx, 1); drawProjUnits(); } }, '×'),
            );
          }),
          h(
            'button',
            {
              type: 'button',
              class: 'btn',
              onclick: () => {
                p.units = p.units || [];
                p.units.push({ id: `${p.id}-api`, label: `${p.id}-api`, unit: `${p.id}-api.service`, allowControl: true });
                drawProjUnits();
              },
            },
            icon('plus', 'ico-sm'),
            t('addItem'),
          ),
        );
      };
      drawProjUnits();

      // Per-project logs editor
      const pLogsBox = h('div', { class: 'form-sub-body' });
      const drawProjLogs = () => {
        const entries = Object.entries(p.logs || {});
        pLogsBox.replaceChildren(
          ...entries.map(([key, val]) => {
            const obj = typeof val === 'string' ? { path: val, label: key } : { ...val };
            return h(
              'div',
              { class: 'mini-row' },
              h('input', { type: 'text', value: obj.label || key, placeholder: 'label', oninput: (e) => { obj.label = e.target.value; p.logs[key] = obj; } }),
              h('input', { type: 'text', value: obj.path || '', placeholder: '/var/log/app.log', oninput: (e) => { obj.path = e.target.value; p.logs[key] = obj; } }),
              h('input', { type: 'text', value: obj.step || '', placeholder: t('stepOptional'), oninput: (e) => { if (e.target.value) obj.step = e.target.value; else delete obj.step; p.logs[key] = obj; } }),
              h('button', { type: 'button', class: 'btn danger', onclick: () => { delete p.logs[key]; drawProjLogs(); } }, '×'),
            );
          }),
          h(
            'button',
            {
              type: 'button',
              class: 'btn',
              onclick: () => {
                p.logs = p.logs || {};
                const k = `log_${Object.keys(p.logs).length + 1}`;
                p.logs[k] = { label: k, path: `/var/log/${p.id}.log` };
                drawProjLogs();
              },
            },
            icon('plus', 'ico-sm'),
            t('addItem'),
          ),
        );
      };
      drawProjLogs();

      const pMon = (p.monitor = p.monitor || {});
      const pTls = (pMon.tls && typeof pMon.tls === 'object' ? { ...pMon.tls } : null);
      const tlsObj = pTls || { port: 443 };
      const syncTls = () => {
        if (tlsObj.host || tlsObj.sni || tlsObj.warnDays !== undefined) pMon.tls = tlsObj;
        else delete pMon.tls;
      };
      const onProjTlsWarn = (e) => {
        const raw = e.target.value.trim();
        if (raw === '') {
          delete tlsObj.warnDays;
          syncTls();
          syncMonTlsOverrideNote();
          return;
        }
        const n = Number(raw);
        if (Number.isInteger(n) && n >= 0) tlsObj.warnDays = n;
        else delete tlsObj.warnDays;
        syncTls();
        syncMonTlsOverrideNote();
      };
      const projTlsWarnIn = h('input', { type: 'number', min: '0', value: tlsObj.warnDays ?? '', placeholder: String(mon.tlsWarnDays ?? 14), oninput: onProjTlsWarn, onchange: onProjTlsWarn });
      projTlsWarnInputs.push(projTlsWarnIn);
      const tlsBox = h(
        'div',
        { class: 'form-grid' },
        h('div', { class: 'form-row' }, h('label', null, t('tlsHost')), h('input', { type: 'text', value: tlsObj.host || '', placeholder: t('tlsAutoHost'), oninput: (e) => { const v = e.target.value.trim(); if (v) tlsObj.host = v; else delete tlsObj.host; syncTls(); } })),
        h('div', { class: 'form-row' }, h('label', null, t('tlsPort')), h('input', { type: 'number', value: String(tlsObj.port ?? 443), oninput: (e) => { tlsObj.port = Number(e.target.value) || 443; syncTls(); } })),
        h('div', { class: 'form-row' }, h('label', null, t('sniDomain'), helpTip(t('helpSni'))), h('input', { type: 'text', value: tlsObj.sni || '', placeholder: 'example.com', oninput: (e) => { const v = e.target.value.trim(); if (v) tlsObj.sni = v; else delete tlsObj.sni; syncTls(); } })),
        h('div', { class: 'form-row' }, h('label', null, t('tlsWarnDaysOverride'), helpTip(t('helpTlsOverride'))), projTlsWarnIn),
      );

      const rel = (p.release = p.release || {});
      const relHealth = rel.health || {};

      return h(
        'section',
        { class: 'form-card' },
        h(
          'h3',
          null,
          h('span', { class: 'k-ico' }, icon('box', 'ico-sm'), `${p.id || 'project'}`),
          rawCfg.projects.length > 1
            ? h('button', { type: 'button', class: 'btn ghost danger-hover', onclick: () => { rawCfg.projects.splice(pIdx, 1); renderForm(); } }, icon('trash', 'ico-sm'), t('remove'))
            : null,
        ),
        h(
          'div',
          { class: 'form-grid' },
          h('div', { class: 'form-row' }, h('label', null, t('projName')), h('input', { type: 'text', value: p.name || p.id || '', oninput: (e) => { p.name = e.target.value; } })),
          h('div', { class: 'form-row span-2' }, h('label', null, t('projRepo')), h('input', { type: 'text', value: p.repo || '', oninput: (e) => { p.repo = e.target.value; } })),
          h('div', { class: 'form-row' }, h('label', null, t('projBranch')), h('input', { type: 'text', value: p.branch || 'main', oninput: (e) => { p.branch = e.target.value; } })),
          h('div', { class: 'form-row' }, h('label', null, t('pollSeconds')), h('input', { type: 'number', min: '5', value: String(p.pollSeconds ?? 30), oninput: (e) => { p.pollSeconds = Number(e.target.value) || 30; } })),
          h('div', { class: 'form-row' }, h('label', null, t('keepRunsLabel')), h('input', { type: 'number', min: '1', value: String(p.keepRuns ?? 50), oninput: (e) => { p.keepRuns = Math.max(1, Number(e.target.value) || 50); } })),
          h(
            'div',
            { class: 'form-row' },
            h('label', null, t('projStrategy'), helpTip(t('helpStrategy'))),
            h(
              'select',
              {
                onchange: (e) => {
                  p.strategy = e.target.value;
                  if (p.strategy === 'releases') p.release = p.release || { dir: `/var/www/${p.id}` };
                  else p.workdir = p.workdir || `/opt/${p.id}`;
                  renderForm();
                },
              },
              h('option', { value: 'command', selected: strat === 'command' }, 'command'),
              h('option', { value: 'releases', selected: strat === 'releases' }, 'releases'),
            ),
          ),
          h(
            'div',
            { class: 'form-row' },
            h('label', null, t('autoRollback'), helpTip(t('helpAutoRollback'))),
            h(
              'select',
              { onchange: (e) => { p.autoRollback = e.target.value; } },
              ...['onHealthFail', 'onStepFail', 'off'].map((v) => h('option', { value: v, selected: (p.autoRollback || 'onHealthFail') === v }, v)),
            ),
          ),
          h('div', { class: 'form-row' }, h('label', null, t('primaryUnit'), helpTip(t('helpPrimaryUnit'))), h('input', { type: 'text', value: p.primaryUnit || '', placeholder: `${p.id}.service`, oninput: (e) => { if (e.target.value) p.primaryUnit = e.target.value; else delete p.primaryUnit; } })),
          h('div', { class: 'form-row' }, h('label', null, t('sshKey')), h('input', { type: 'text', value: p.sshKey || '', placeholder: '/home/deploy/.ssh/key', oninput: (e) => { if (e.target.value) p.sshKey = e.target.value; else delete p.sshKey; } })),
          h('div', { class: 'form-row' }, h('label', null, t('envFileLabel')), h('input', { type: 'text', value: p.envFile || '', placeholder: `/opt/${p.id}/.env`, oninput: (e) => { if (e.target.value.trim()) p.envFile = e.target.value.trim(); else delete p.envFile; } })),
          strat === 'command'
            ? h('div', { class: 'form-row span-2' }, h('label', null, t('projWorkdir')), h('input', { type: 'text', value: p.workdir || '', oninput: (e) => { p.workdir = e.target.value; } }))
            : h('div', { class: 'form-row span-2' }, h('label', null, t('projReleaseDir')), h('input', { type: 'text', value: rel.dir || '', oninput: (e) => { rel.dir = e.target.value; } })),
          strat === 'releases' ? h('div', { class: 'form-row' }, h('label', null, t('releaseLink')), h('input', { type: 'text', value: rel.link || 'current', oninput: (e) => { rel.link = e.target.value || 'current'; } })) : null,
          strat === 'releases' ? h('div', { class: 'form-row' }, h('label', null, t('releaseKeep')), h('input', { type: 'number', min: '2', value: String(rel.keep ?? 3), oninput: (e) => { rel.keep = Math.max(2, Number(e.target.value) || 3); } })) : null,
          strat === 'releases' ? h('div', { class: 'form-row span-2' }, h('label', null, t('releaseRestart')), h('input', { type: 'text', value: rel.restart || '', placeholder: 'sudo systemctl restart app', oninput: (e) => { if (e.target.value.trim()) rel.restart = e.target.value.trim(); else delete rel.restart; } })) : null,
          h(
            'div',
            { class: 'form-row span-2' },
            h('label', null, t('healthUrl'), helpTip(t('helpHealthUrl'))),
            h('input', {
              type: 'text',
              value: relHealth.url || '',
              placeholder: 'http://127.0.0.1:3000/health',
              oninput: (e) => {
                const v = e.target.value.trim();
                if (v) rel.health = { ...(rel.health || {}), url: v };
                else delete rel.health;
              },
            }),
          ),
          h('div', { class: 'form-row' }, h('label', null, t('healthStatus')), h('input', { type: 'number', value: String(relHealth.status ?? 200), oninput: (e) => { if (rel.health) rel.health.status = Number(e.target.value) || 200; } })),
          h('div', { class: 'form-row' }, h('label', null, t('healthTimeout')), h('input', { type: 'number', min: '1', value: String(relHealth.timeoutSec ?? 90), oninput: (e) => { if (rel.health) rel.health.timeoutSec = Number(e.target.value) || 90; } })),
          h('div', { class: 'form-row' }, h('label', null, t('healthInterval')), h('input', { type: 'number', min: '1', value: String(relHealth.intervalSec ?? 2), oninput: (e) => { if (rel.health) rel.health.intervalSec = Number(e.target.value) || 2; } })),
          h('div', { class: 'form-row' }, h('label', null, t('healthContains')), h('input', { type: 'text', value: relHealth.contains || '', placeholder: 'ok', oninput: (e) => { if (!rel.health) return; if (e.target.value) rel.health.contains = e.target.value; else delete rel.health.contains; } })),
        ),
        h(
          'div',
          { class: 'prefs-row' },
          h('label', { class: 'form-check' }, h('input', { type: 'checkbox', checked: p.autoDeploy !== false, onchange: (e) => { p.autoDeploy = e.target.checked; } }), t('projAutoDeploy')),
          h('label', { class: 'form-check' }, h('input', { type: 'checkbox', checked: p.confirmDeploy === true, onchange: (e) => { p.confirmDeploy = e.target.checked; } }), t('confirmDeployLabel')),
          h('label', { class: 'form-check' }, h('input', { type: 'checkbox', checked: p.submodules === true, onchange: (e) => { p.submodules = e.target.checked; } }), t('submodulesLabel')),
          h('label', { class: 'form-check' }, h('input', { type: 'checkbox', checked: p.allowEnvEdit !== false, onchange: (e) => { p.allowEnvEdit = e.target.checked; } }), t('allowEnvEditLabel')),
        ),
        (() => {
          const maintBody = h('div', { class: 'form-sub-body' });
          const drawMaint = () => {
            const rawM = p.maintenance === true ? { enabled: true } : (p.maintenance && typeof p.maintenance === 'object' ? p.maintenance : null);
            const m = rawM || { enabled: false };
            const ensureObj = () => {
              if (!p.maintenance || typeof p.maintenance !== 'object') {
                p.maintenance = { enabled: Boolean(p.maintenance) };
              }
              return p.maintenance;
            };
            const source = m.htmlFile ? 'file' : 'default';
            const whenVal = m.when || (strat === 'releases' ? 'activate' : 'deploy');
            const buildPreviewUrl = () => {
              const cur = p.maintenance && typeof p.maintenance === 'object' ? p.maintenance : {};
              const qs = new URLSearchParams();
              if (cur.htmlFile) qs.set('htmlFile', cur.htmlFile);
              else qs.set('htmlFile', '');
              if (cur.title) qs.set('title', cur.title);
              if (cur.message) qs.set('message', cur.message);
              if (cur.retryAfterSec) qs.set('retryAfterSec', String(cur.retryAfterSec));
              if (cur.dir) qs.set('dir', cur.dir);
              return `api/projects/${encodeURIComponent(p.id || 'preview')}/maintenance/preview?${qs.toString()}`;
            };
            const toggleCheck = h(
              'label',
              { class: 'form-check' },
              h('input', {
                type: 'checkbox',
                checked: m.enabled === true,
                onchange: (e) => {
                  const obj = ensureObj();
                  obj.enabled = e.target.checked;
                  drawMaint();
                },
              }),
              t('maintEnabled'),
            );
            if (!m.enabled) {
              maintBody.replaceChildren(toggleCheck);
              return;
            }
            maintBody.replaceChildren(
              toggleCheck,
              p.id ? maintNginxStatus(p.id, { dir: m.dir, retryAfterSec: m.retryAfterSec }) : null,
              h(
                'div',
                { class: 'form-grid' },
                h(
                  'div',
                  { class: 'form-row' },
                  h('label', null, t('maintWhen')),
                  h(
                    'select',
                    {
                      value: whenVal,
                      onchange: (e) => {
                        ensureObj().when = e.target.value;
                      },
                    },
                    h('option', { value: 'activate', selected: whenVal === 'activate' }, t('maintWhenActivate')),
                    h('option', { value: 'deploy', selected: whenVal === 'deploy' }, t('maintWhenDeploy')),
                  ),
                ),
                h(
                  'div',
                  { class: 'form-row' },
                  h('label', null, t('maintSource')),
                  h(
                    'select',
                    {
                      value: source,
                      onchange: (e) => {
                        const obj = ensureObj();
                        if (e.target.value === 'file') obj.htmlFile = obj.htmlFile || 'public/maintenance.html';
                        else delete obj.htmlFile;
                        drawMaint();
                      },
                    },
                    h('option', { value: 'default', selected: source === 'default' }, t('maintSourceDefault')),
                    h('option', { value: 'file', selected: source === 'file' }, t('maintSourceFile')),
                  ),
                ),
                source === 'file'
                  ? h(
                      'div',
                      { class: 'form-row span-2' },
                      h('label', null, t('maintHtmlFile'), helpTip(t('maintHtmlFileHint'))),
                      h('input', {
                        type: 'text',
                        value: m.htmlFile || '',
                        placeholder: 'public/maintenance.html',
                        oninput: (e) => {
                          const obj = ensureObj();
                          const v = e.target.value.trim();
                          if (v) obj.htmlFile = v;
                          else delete obj.htmlFile;
                        },
                      }),
                    )
                  : h(
                      'div',
                      { class: 'form-row' },
                      h('label', null, t('maintTitle')),
                      h('input', {
                        type: 'text',
                        value: m.title || '',
                        placeholder: 'Идёт обновление',
                        oninput: (e) => {
                          const obj = ensureObj();
                          if (e.target.value.trim()) obj.title = e.target.value;
                          else delete obj.title;
                        },
                      }),
                    ),
                source === 'default'
                  ? h(
                      'div',
                      { class: 'form-row' },
                      h('label', null, t('maintRetryAfter')),
                      h('input', {
                        type: 'number',
                        min: '5',
                        max: '3600',
                        value: String(m.retryAfterSec ?? 30),
                        oninput: (e) => {
                          ensureObj().retryAfterSec = Math.max(5, Math.min(3600, Number(e.target.value) || 30));
                        },
                      }),
                    )
                  : null,
                source === 'default'
                  ? h(
                      'div',
                      { class: 'form-row span-2' },
                      h('label', null, t('maintMessage')),
                      h('input', {
                        type: 'text',
                        value: m.message || '',
                        placeholder: 'Технические работы, скоро вернёмся…',
                        oninput: (e) => {
                          const obj = ensureObj();
                          if (e.target.value.trim()) obj.message = e.target.value;
                          else delete obj.message;
                        },
                      }),
                    )
                  : null,
                h(
                  'div',
                  { class: 'form-row span-2' },
                  h('label', null, t('maintDir')),
                  h('input', {
                    type: 'text',
                    value: m.dir || '',
                    placeholder: '/var/lib/deployed/maintenance',
                    oninput: (e) => {
                      const obj = ensureObj();
                      const v = e.target.value.trim();
                      if (v) obj.dir = v;
                      else delete obj.dir;
                    },
                  }),
                ),
              ),
              h(
                'div',
                { class: 'prefs-row' },
                h(
                  'label',
                  { class: 'form-check' },
                  h('input', {
                    type: 'checkbox',
                    checked: m.keepOnFail === true,
                    onchange: (e) => {
                      ensureObj().keepOnFail = e.target.checked;
                    },
                  }),
                  t('maintKeepOnFail'),
                ),
                p.id
                  ? h(
                      'button',
                      {
                        type: 'button',
                        class: 'btn ghost',
                        onclick: () => window.open(buildPreviewUrl(), '_blank', 'noopener,noreferrer'),
                      },
                      icon('externalLink', 'ico-sm'),
                      t('maintPreview'),
                    )
                  : null,
                p.id
                  ? h(
                      'button',
                      {
                        type: 'button',
                        class: 'btn ghost',
                        onclick: () => {
                          const cur = p.maintenance && typeof p.maintenance === 'object' ? p.maintenance : {};
                          openNginxSnippetModal(p.id, { dir: cur.dir, retryAfterSec: cur.retryAfterSec });
                        },
                      },
                      icon('code', 'ico-sm'),
                      t('maintNginxBtn'),
                    )
                  : null,
              ),
            );
          };
          drawMaint();
          const mCount = p.maintenance === true || p.maintenance?.enabled ? 1 : 0;
          return subSection(t('maintSection'), mCount, maintBody);
        })(),
        preBox,
        stepsBox,
        postBox,
        rbBox,
        (() => {
          const actionsBox = h('div', { class: 'form-sub-body' });
          const drawActions = () => {
            const list = (p.actions = Array.isArray(p.actions) ? p.actions : []);
            actionsBox.replaceChildren(
              ...list.map((a, aIdx) => {
                const idIn = h('input', { type: 'text', value: a.id || '', placeholder: t('actionId'), oninput: (e) => { a.id = e.target.value.trim(); } });
                const labelIn = h('input', {
                  type: 'text',
                  value: a.label || '',
                  placeholder: t('actionLabel'),
                  oninput: (e) => {
                    a.label = e.target.value;
                    if (!a.id || /^act-\d+$/u.test(a.id)) {
                      const slug = e.target.value.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 32);
                      if (slug) {
                        a.id = slug;
                        idIn.value = slug;
                      }
                    }
                  },
                });
                return h(
                  'div',
                  { class: 'kv-row' },
                  idIn,
                  labelIn,
                  h('input', { type: 'text', value: a.run || '', placeholder: t('actionCmd'), oninput: (e) => { a.run = e.target.value; } }),
                  h('label', { class: 'form-check' }, h('input', { type: 'checkbox', checked: a.confirm === true, onchange: (e) => { a.confirm = e.target.checked; } }), t('actionConfirm')),
                  h('button', { type: 'button', class: 'btn ghost icon-only', onclick: () => { list.splice(aIdx, 1); drawActions(); } }, icon('trash', 'ico-sm')),
                );
              }),
              h('button', {
                type: 'button',
                class: 'btn ghost',
                onclick: () => {
                  list.push({ id: `act-${list.length + 1}`, label: 'Action', run: '', confirm: false });
                  drawActions();
                },
              }, icon('plus', 'ico-sm'), t('addAction')),
            );
          };
          drawActions();
          return subSection(t('actionsSection'), (p.actions || []).length, actionsBox);
        })(),
        subSection(t('envSection'), Object.keys(p.env || {}).length, envBox),
        subSection(t('unitsSection'), (p.units || []).length, pUnitsBox),
        subSection(t('logsSection'), Object.keys(p.logs || {}).length, pLogsBox),
        renderCheckList(pMon, 'chain', t('monitorChainSection')),
        renderCheckList(pMon, 'dependencies', t('depsSection')),
        subSection(t('tlsSection'), (tlsObj.host || tlsObj.warnDays !== undefined) ? 1 : 0, tlsBox),
      );
    });

    const addProjBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn',
        onclick: () => {
          const n = (rawCfg.projects?.length || 0) + 1;
          rawCfg.projects = rawCfg.projects || [];
          rawCfg.projects.push({
            id: `app-${n}`,
            name: `app-${n}`,
            repo: 'https://github.com/org/repo.git',
            branch: 'main',
            strategy: 'command',
            workdir: `/opt/app-${n}`,
            steps: [{ name: 'build', run: 'npm ci && npm run build' }],
          });
          renderForm();
          requestAnimationFrame(() => {
            const cards = projectsWrapEl?.querySelectorAll('.form-card');
            const lastCard = cards?.[cards.length - 1];
            const firstInput = lastCard?.querySelector('input[type="text"]');
            lastCard?.scrollIntoView({ block: 'start', behavior: 'smooth' });
            firstInput?.focus();
            firstInput?.select();
          });
        },
      },
      t('addProject').replace(/^\+\s*/u, ''),
    );

    const jobsList = (rawCfg.jobs = Array.isArray(rawCfg.jobs) ? rawCfg.jobs : []);
    const jobsBody = h('div', { class: 'form-sub-body' });
    const drawJobsForm = () => {
      jobsBody.replaceChildren(
        ...jobsList.map((j, jIdx) => {
          const idIn = h('input', { type: 'text', value: j.id || '', oninput: (e) => { j.id = e.target.value.trim(); } });
          const previewEl = h('small', { class: 'cron-preview muted mono' });
          let prevTimer = null;
          const runPreview = () => {
            clearTimeout(prevTimer);
            const sched = (j.schedule || '').trim();
            if (!sched) {
              previewEl.textContent = '';
              return;
            }
            prevTimer = setTimeout(async () => {
              try {
                const res = await api('cron/preview', { method: 'POST', body: { schedule: sched } });
                if (res.ok && res.nextRunAt) {
                  previewEl.className = 'cron-preview ok mono';
                  previewEl.textContent = t('cronNextPreview', fmtRelative(res.nextRunAt), fmtDateTime(res.nextRunAt));
                } else {
                  previewEl.className = 'cron-preview bad';
                  previewEl.textContent = t('cronInvalid', res.error || '?');
                }
              } catch {
                previewEl.textContent = '';
              }
            }, 220);
          };
          const schedIn = h('input', {
            type: 'text',
            value: j.schedule || '0 3 * * *',
            placeholder: '0 3 * * * / @hourly',
            oninput: (e) => {
              j.schedule = e.target.value;
              runPreview();
            },
          });
          const presetSel = h(
            'select',
            {
              onchange: (e) => {
                if (!e.target.value) return;
                j.schedule = e.target.value;
                schedIn.value = e.target.value;
                e.target.value = '';
                runPreview();
              },
            },
            h('option', { value: '' }, t('cronPresets')),
            h('option', { value: '*/15 * * * *' }, t('cronEvery15m')),
            h('option', { value: '@hourly' }, t('cronHourly')),
            h('option', { value: '0 3 * * *' }, t('cronDaily3')),
            h('option', { value: '0 3 * * 1' }, t('cronWeekly')),
          );
          runPreview();
          return h(
            'div',
            { class: 'form-card' },
            h(
              'h3',
              null,
              h('span', { class: 'k-ico' }, icon('clock', 'ico-sm'), j.name || j.id || `job-${jIdx + 1}`),
              h('button', { type: 'button', class: 'btn ghost danger-hover', onclick: () => { jobsList.splice(jIdx, 1); drawJobsForm(); } }, icon('trash', 'ico-sm'), t('remove')),
            ),
            h(
              'div',
              { class: 'form-grid' },
              h('div', { class: 'form-row' }, h('label', null, 'id'), idIn),
              h('div', { class: 'form-row' }, h('label', null, t('actionLabel')), h('input', {
                type: 'text',
                value: j.name || '',
                oninput: (e) => {
                  j.name = e.target.value;
                  if (!j.id || /^job-\d+$/u.test(j.id)) {
                    const slug = e.target.value.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 32);
                    if (slug) {
                      j.id = slug;
                      idIn.value = slug;
                    }
                  }
                },
              })),
              h('div', { class: 'form-row span-2' }, h('label', null, t('jobSchedule')), h('div', { class: 'cron-row' }, schedIn, presetSel), previewEl),
              h('div', { class: 'form-row span-2' }, h('label', null, t('actionCmd')), h('input', { type: 'text', value: j.run || '', placeholder: './scripts/backup.sh', oninput: (e) => { j.run = e.target.value; } })),
              h('div', { class: 'form-row' }, h('label', null, t('jobCwd')), h('input', { type: 'text', value: j.cwd || '', oninput: (e) => { if (e.target.value.trim()) j.cwd = e.target.value.trim(); else delete j.cwd; } })),
              h('div', { class: 'form-row' }, h('label', null, t('jobProject')), h('input', { type: 'text', value: j.project || '', placeholder: rawCfg.projects?.[0]?.id || '', oninput: (e) => { if (e.target.value.trim()) j.project = e.target.value.trim(); else delete j.project; } })),
              h('div', { class: 'form-row' }, h('label', { class: 'form-check' }, h('input', { type: 'checkbox', checked: j.enabled !== false, onchange: (e) => { j.enabled = e.target.checked; } }), t('jobEnabled'))),
            ),
          );
        }),
        h(
          'button',
          {
            type: 'button',
            class: 'btn',
            onclick: () => {
              jobsList.push({ id: `job-${jobsList.length + 1}`, name: 'New Job', schedule: '0 3 * * *', run: 'echo ok', enabled: true });
              drawJobsForm();
            },
          },
          icon('plus', 'ico-sm'),
          t('addJob'),
        ),
      );
    };
    drawJobsForm();
    jobsCardEl = h('div', { class: 'settings-pane' }, jobsBody);

    const fleetObj = (rawCfg.fleet = rawCfg.fleet && typeof rawCfg.fleet === 'object' ? rawCfg.fleet : { pollSeconds: 30, nodes: [] });
    fleetObj.nodes = Array.isArray(fleetObj.nodes) ? fleetObj.nodes : [];
    const fleetNodesBody = h('div', { class: 'form-sub-body' });
    const drawFleetNodes = () => {
      fleetNodesBody.replaceChildren(
        ...fleetObj.nodes.map((n, nIdx) => {
          const testResEl = h('span', { class: 'test-res muted small mono' });
          const testBtn = h(
            'button',
            {
              type: 'button',
              class: 'btn ghost',
              onclick: async () => {
                testBtn.disabled = true;
                testResEl.className = 'test-res muted small mono';
                testResEl.textContent = t('testing');
                try {
                  const res = await api('fleet/test', { method: 'POST', body: { url: n.url, token: n.token || '' } });
                  if (res.ok) {
                    testResEl.className = 'test-res ok small mono';
                    testResEl.textContent = t('connOk', res.ms, res.projectsCount);
                  } else {
                    testResEl.className = 'test-res bad small mono';
                    testResEl.textContent = t('connFail', res.error || '?');
                  }
                } catch (err) {
                  testResEl.className = 'test-res bad small mono';
                  testResEl.textContent = t('connFail', err.message);
                } finally {
                  testBtn.disabled = false;
                }
              },
            },
            icon('radio', 'ico-sm'),
            t('testConnection'),
          );
          return h(
            'div',
            { class: 'form-card' },
            h(
              'h3',
              null,
              h('span', { class: 'k-ico' }, icon('server', 'ico-sm'), n.name || n.id || `node-${nIdx + 1}`),
              h('div', { class: 'k-ico' }, testResEl, testBtn, h('button', { type: 'button', class: 'btn ghost danger-hover', onclick: () => { fleetObj.nodes.splice(nIdx, 1); drawFleetNodes(); } }, icon('trash', 'ico-sm'), t('remove'))),
            ),
            h(
              'div',
              { class: 'form-grid' },
              h('div', { class: 'form-row' }, h('label', null, 'id'), h('input', { type: 'text', value: n.id || '', oninput: (e) => { n.id = e.target.value.trim(); } })),
              h('div', { class: 'form-row' }, h('label', null, t('actionLabel')), h('input', { type: 'text', value: n.name || '', oninput: (e) => { n.name = e.target.value; } })),
              h('div', { class: 'form-row span-2' }, h('label', null, t('nodeUrl')), h('input', { type: 'text', value: n.url || '', placeholder: 'https://deploy-eu.example.com', oninput: (e) => { n.url = e.target.value.trim(); } })),
              h('div', { class: 'form-row' }, h('label', null, t('nodeToken')), h('input', { type: 'password', value: n.token || '', autocomplete: 'new-password', 'data-lpignore': 'true', 'data-1p-ignore': 'true', oninput: (e) => { if (e.target.value.trim()) n.token = e.target.value.trim(); else delete n.token; } })),
              h('div', { class: 'form-row' }, h('label', null, t('nodeTags')), h('input', { type: 'text', value: Array.isArray(n.tags) ? n.tags.join(', ') : '', placeholder: 'prod, eu', oninput: (e) => { n.tags = e.target.value.split(',').map((s) => s.trim()).filter(Boolean); } })),
            ),
          );
        }),
        h(
          'button',
          {
            type: 'button',
            class: 'btn',
            onclick: () => {
              fleetObj.nodes.push({ id: `node-${fleetObj.nodes.length + 1}`, name: 'Server', url: 'http://127.0.0.1:6767', tags: [] });
              drawFleetNodes();
            },
          },
          icon('plus', 'ico-sm'),
          t('addNode'),
        ),
      );
    };
    drawFleetNodes();
    const fleetTokenIn = h('input', { type: 'password', value: fleetObj.apiToken || '', autocomplete: 'new-password', 'data-lpignore': 'true', 'data-1p-ignore': 'true', oninput: (e) => { if (e.target.value.trim()) fleetObj.apiToken = e.target.value.trim(); else delete fleetObj.apiToken; } });
    const genTokenBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn ghost',
        onclick: () => {
          const bytes = new Uint8Array(24);
          crypto.getRandomValues(bytes);
          const tok = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
          fleetObj.apiToken = tok;
          fleetTokenIn.value = tok;
          fleetTokenIn.type = 'text';
          showToast(t('tokenGenerated'), 'ok');
        },
      },
      icon('key', 'ico-sm'),
      t('generateToken'),
    );
    const copySnippetBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn ghost',
        onclick: () => {
          const snippet = JSON.stringify(
            {
              id: (rawCfg.ui?.title || 'node-1').toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '') || 'node-1',
              name: rawCfg.ui?.title || 'Server',
              url: `${location.origin}${location.pathname.replace(/\/+$/u, '')}`,
              token: fleetObj.apiToken || '<apiToken>',
              tags: ['prod'],
            },
            null,
            2,
          );
          navigator.clipboard?.writeText(snippet).then(() => showToast(t('nodeSnippetCopied'), 'ok')).catch(() => {});
        },
      },
      icon('copy', 'ico-sm'),
      t('copyNodeSnippet'),
    );
    fleetCardEl = h(
      'section',
      { class: 'form-card' },
      h('h3', null, h('span', { class: 'k-ico' }, icon('globe', 'ico-sm'), t('settingsTabFleet')), copySnippetBtn),
      h(
        'div',
        { class: 'form-grid' },
        h('div', { class: 'form-row span-2' }, h('label', null, t('fleetApiToken')), h('div', { class: 'cron-row' }, fleetTokenIn, genTokenBtn)),
        h('div', { class: 'form-row' }, h('label', null, t('fleetPollSec')), h('input', { type: 'number', min: '10', value: String(fleetObj.pollSeconds ?? 30), oninput: (e) => { fleetObj.pollSeconds = Math.max(10, Number(e.target.value) || 30); } })),
      ),
      fleetNodesBody,
    );

    serverCardEl = serverCard;
    monitorCardEl = monitorCard;
    projectsWrapEl = h('div', { class: 'settings-pane' }, ...projCards, addProjBtn);
    formBody.replaceChildren(serverCard, monitorCard, projectsWrapEl, jobsCardEl, fleetCardEl);
    for (const inp of formBody.querySelectorAll('input')) {
      if (inp.type === 'checkbox' || inp.type === 'radio') continue;
      inp.autocomplete = inp.type === 'password' ? 'new-password' : 'off';
      inp.setAttribute('data-lpignore', 'true');
      inp.setAttribute('data-1p-ignore', 'true');
    }
    syncFormTabVisibility();
  }

  function switchMode(next) {
    errEl.hidden = true;
    if (next === 'json' && rawCfg) {
      editor.value = JSON.stringify(rawCfg, null, 2);
    } else if (next === 'form' && editor.value) {
      try {
        rawCfg = JSON.parse(editor.value);
        renderForm();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
        return;
      }
    }
    mode = next;
    saveBtn.disabled = false;
    formTabBtn.classList.toggle('active', mode === 'form');
    jsonTabBtn.classList.toggle('active', mode === 'json');
    formSubTabs.hidden = mode !== 'form';
    formBody.hidden = mode !== 'form';
    editor.hidden = mode !== 'json';
    fmtBtn.hidden = mode !== 'json';
    pasteBtn.hidden = mode !== 'json';
    if (mode === 'json') requestAnimationFrame(() => editor.focus());
  }

  async function saveAll() {
    if (saveBtn.disabled) return;
    errEl.hidden = true;
    try {
      const parsed = mode === 'json' ? JSON.parse(editor.value) : rawCfg;
      await api('config', { method: 'PUT', body: { config: parsed } });
      rawCfg = parsed;
      editor.value = JSON.stringify(parsed, null, 2);
      setDirty(false);
      try {
        for (let i = sessionStorage.length - 1; i >= 0; i--) {
          const k = sessionStorage.key(i);
          if (k?.startsWith('deployed.monCache:')) sessionStorage.removeItem(k);
        }
      } catch {
        /* ignore */
      }
      meta = await api('meta');
      setTimezone(parsed.ui?.timezone || 'local');
      applyUiConfig(meta.ui);
      showToast(t('savedReloaded'), 'ok');
      hdr.setTs(true);
      hdr.refreshMon?.();
      runDoctor();
    } catch (err) {
      if (err?.code === 'EACCES' || err?.code === 'EPERM') {
        configWritable = false;
        pendingRetrySave = true;
        configFixCmd = err.fixCommand || configFixCmd;
        errEl.hidden = true;
        renderPermBanner();
        showToast(t('configReadOnlyTitle'), 'bad');
        return;
      }
      showToast(err.message, 'bad');
      errEl.textContent = err.message;
      errEl.hidden = false;
    }
  }

  settingsBar = h('div', { class: 'subnav settings-bar' }, h('strong', null, t('configTitle')), segTabs, dirtyBadge, h('div', { class: 'nav-actions' }, pasteBtn, fmtBtn, saveBtn));
  const box = h(
    'main',
    { class: 'settings-box' },
    doctorBox,
    permBanner,
    settingsBar,
    formSubTabs,
    errEl,
    formBody,
    editor,
    shortcutsFooter,
  );

  api('config')
    .then((res) => {
      rawCfg = res.config;
      configWritable = res.writable !== false;
      configFixCmd = res.fixCommand || configFixCmd;
      renderPermBanner();
      editor.value = JSON.stringify(rawCfg, null, 2);
      renderForm();
      setDirty(false);
      runDoctor();
      hdr.setTs(true);
    })
    .catch((err) => {
      errEl.textContent = err.message;
      errEl.hidden = false;
    });

  return {
    el: box,
    onKey(e) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveAll();
      }
    },
    destroy() {
      guardLeave = null;
      window.removeEventListener('beforeunload', onBeforeUnload);
    },
  };
}

let retryTimer = null;
let bootCountdown = null;
let bootFailures = 0;
let bootStage = null;

function openDeployRefModal(projectId, onDeploy = null) {
  const existing = document.querySelector('.modal-backdrop.ref-modal');
  if (existing) existing.remove();
  const backdrop = h('div', { class: 'modal-backdrop ref-modal' });
  const close = () => backdrop.remove();
  const input = h('input', { type: 'text', class: 'ref-input', placeholder: t('deployRefSearch') });
  const listEl = h('div', { class: 'ref-list' }, h('p', { class: 'muted small' }, '…'));

  const triggerRef = async (ref) => {
    const clean = String(ref || '').trim();
    if (!clean) return;
    close();
    if (onDeploy) {
      onDeploy(clean);
      return;
    }
    try {
      await api(`projects/${encodeURIComponent(projectId)}/deploy`, { method: 'POST', body: { ref: clean } });
      showToast(`${t('deployStarted')} (${clean})`, 'ok');
    } catch (err) {
      showToast(err.message, 'bad');
    }
  };

  let refsData = { tags: [], branches: [], commits: [] };
  const renderList = () => {
    const q = input.value.trim().toLowerCase();
    const nodes = [];
    const customBtn = input.value.trim()
      ? h(
          'button',
          { type: 'button', class: 'ref-row ref-custom', onclick: () => triggerRef(input.value.trim()) },
          icon('play', 'ico-sm'),
          `${t('deployRefCustom')}: `,
          h('strong', { class: 'mono' }, input.value.trim()),
        )
      : null;
    if (customBtn) nodes.push(customBtn);

    const addGroup = (title, items, fmtRow) => {
      const filtered = q ? items.filter((it) => JSON.stringify(it).toLowerCase().includes(q)) : items;
      if (!filtered.length) return;
      nodes.push(h('div', { class: 'ref-cat' }, title));
      for (const it of filtered) nodes.push(fmtRow(it));
    };

    addGroup(t('deployRefTags'), refsData.tags, (tg) =>
      h(
        'button',
        { type: 'button', class: 'ref-row', onclick: () => triggerRef(tg.name) },
        icon('tag', 'ico-sm'),
        h('span', { class: 'mono' }, tg.name),
        h('span', { class: 'muted mono small' }, tg.sha.slice(0, 7)),
      ),
    );
    addGroup(t('deployRefBranches'), refsData.branches, (br) =>
      h(
        'button',
        { type: 'button', class: 'ref-row', onclick: () => triggerRef(br.name) },
        icon('gitBranch', 'ico-sm'),
        h('span', { class: 'mono' }, br.name),
        h('span', { class: 'muted mono small' }, br.sha.slice(0, 7)),
      ),
    );
    addGroup(t('deployRefCommits'), refsData.commits, (c) =>
      h(
        'button',
        { type: 'button', class: 'ref-row', onclick: () => triggerRef(c.sha) },
        icon('gitCommit', 'ico-sm'),
        h('span', { class: 'mono' }, c.short),
        h('span', { class: 'ref-subj' }, c.subject),
        c.author ? h('span', { class: 'muted small ref-author' }, c.author) : null,
      ),
    );
    if (!nodes.length) nodes.push(h('p', { class: 'muted small' }, t('deployRefEmpty')));
    listEl.replaceChildren(...nodes);
  };

  input.addEventListener('input', renderList);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
    else if (e.key === 'Enter' && input.value.trim()) triggerRef(input.value.trim());
  });
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });

  const modal = h(
    'div',
    { class: 'modal-card' },
    h(
      'div',
      { class: 'modal-head' },
      h('span', { class: 'k-ico' }, icon('tag', 'ico-sm'), t('deployRefTitle')),
      h('button', { type: 'button', class: 'btn ghost icon-only', onclick: close }, icon('x', 'ico-sm')),
    ),
    input,
    listEl,
  );
  backdrop.append(modal);
  document.body.append(backdrop);
  input.focus();

  api(`projects/${encodeURIComponent(projectId)}/refs`)
    .then((d) => {
      refsData = { tags: d.tags || [], branches: d.branches || [], commits: d.commits || [] };
      renderList();
    })
    .catch((err) => {
      listEl.replaceChildren(h('p', { class: 'toast-error' }, err.message));
    });
}

function openNginxSnippetModal(projectId, overrides = null) {
  const existing = document.querySelector('.modal-backdrop.nginx-modal');
  if (existing) existing.remove();
  const backdrop = h('div', { class: 'modal-backdrop nginx-modal' });
  const close = () => backdrop.remove();
  const bodyEl = h('div', { class: 'modal-body' }, h('div', { class: 'muted small' }, 'Loading…'));
  const modal = h(
    'div',
    { class: 'modal-box', onclick: (e) => e.stopPropagation() },
    h(
      'div',
      { class: 'modal-head' },
      h('strong', null, t('maintNginxTitle', projectId)),
      h('button', { type: 'button', class: 'btn ghost icon-only', onclick: close }, icon('x', 'ico-sm')),
    ),
    bodyEl,
  );
  backdrop.append(modal);
  backdrop.addEventListener('click', close);
  document.body.append(backdrop);
  const qs = new URLSearchParams();
  if (overrides?.dir) qs.set('dir', overrides.dir);
  if (overrides?.retryAfterSec) qs.set('retryAfterSec', String(overrides.retryAfterSec));
  const query = qs.toString() ? `?${qs.toString()}` : '';
  const loadNginxModal = () => {
    api(`projects/${encodeURIComponent(projectId)}/maintenance/nginx${query}`)
      .then((res) => {
        const snippet = res?.snippet || '';
        const configs = Array.isArray(res?.configs) ? res.configs : [];
        const copyBtn = h(
          'button',
          {
            type: 'button',
            class: 'btn ghost',
            onclick: () => {
              navigator.clipboard?.writeText(snippet).then(() => showToast(t('copied'), 'ok')).catch(() => {});
            },
          },
          icon('copy', 'ico-sm'),
          t('copyLog'),
        );

        const sections = [];
        if (configs.length > 0) {
          let selectedPath = configs[0].path;
          const badgeEl = h('span', { class: 'badge-mini badge-ok', style: { marginLeft: '8px' } }, t('maintNginxInstalled'));
          const applyBtn = h('button', { type: 'button', class: 'btn primary' }, icon('check', 'ico-sm'), t('maintNginxApply'));
          const syncSelectedMeta = () => {
            const cur = configs.find((c) => c.path === selectedPath) || configs[0];
            badgeEl.style.display = cur?.installed ? 'inline-flex' : 'none';
            applyBtn.lastChild.textContent = cur?.installed ? t('maintNginxUpdate') : t('maintNginxApply');
          };
          const formatCfg = (c) => {
            const names = c.serverNames?.length ? `${c.serverNames.join(', ')} — ` : '';
            return `${names}${c.path}`;
          };
          const pickerEl =
            configs.length === 1
              ? h('div', { class: 'mono small', style: { padding: '6px 0', wordBreak: 'break-all' } }, formatCfg(configs[0]))
              : h(
                  'select',
                  {
                    class: 'input',
                    style: { width: '100%' },
                    onchange: (e) => {
                      selectedPath = e.target.value;
                      syncSelectedMeta();
                    },
                  },
                  ...configs.map((c) => h('option', { value: c.path, selected: c.path === selectedPath }, formatCfg(c))),
                );
          const applyErrBox = h('div', { class: 'perm-banner', hidden: true, style: { marginTop: '10px' } });
          applyBtn.addEventListener('click', async () => {
            applyBtn.disabled = true;
            applyErrBox.hidden = true;
            applyBtn.lastChild.textContent = t('maintNginxApplying');
            try {
              await api(`projects/${encodeURIComponent(projectId)}/maintenance/nginx/apply`, {
                method: 'POST',
                body: {
                  configPath: selectedPath,
                  ...(overrides?.dir ? { dir: overrides.dir } : {}),
                  ...(overrides?.retryAfterSec ? { retryAfterSec: overrides.retryAfterSec } : {}),
                },
              });
              showToast(t('maintNginxApplied'), 'ok');
              loadNginxModal();
            } catch (err) {
              if (err?.fixCommand || err?.code === 'SUDOERS_REQUIRED' || err?.code === 'EACCES') {
                const cmd = err.fixCommand || 'sudo deployed doctor --fix';
                applyErrBox.hidden = false;
                applyErrBox.replaceChildren(
                  h('div', { class: 'perm-banner-head' }, icon('alertTriangle', 'ico-sm'), h('strong', null, t('maintNginxApply'))),
                  h('div', { class: 'small' }, t('maintNginxSudoersHint')),
                  renderCommandCopyBar(cmd),
                );
              }
              showToast(err.message, 'bad');
              applyBtn.disabled = false;
              syncSelectedMeta();
            }
          });
          syncSelectedMeta();
          sections.push(
            h(
              'div',
              { class: 'nginx-auto-apply', style: { marginBottom: '12px' } },
              h('div', { class: 'small', style: { display: 'flex', alignItems: 'center', marginBottom: '6px' } }, h('strong', null, t('maintNginxSelectConfig')), badgeEl),
              pickerEl,
              h('div', { class: 'modal-foot', style: { marginTop: '10px', justifyContent: 'flex-start' } }, applyBtn),
              applyErrBox,
            ),
          );
        } else {
          sections.push(h('p', { class: 'muted small' }, t('maintNginxNoneFound')));
        }

        const detailsEl = h(
          'details',
          configs.length === 0 ? { open: true } : {},
          h('summary', { class: 'small muted', style: { cursor: 'pointer', marginBottom: '8px' } }, t('maintNginxManual')),
          h('p', { class: 'muted small' }, t('maintNginxHint')),
          h('pre', { class: 'nginx-snippet-pre mono' }, snippet),
          h('div', { class: 'modal-foot' }, copyBtn),
        );
        sections.push(detailsEl);
        bodyEl.replaceChildren(...sections);
      })
      .catch((err) => {
        bodyEl.replaceChildren(h('div', { class: 'toast-error' }, err.message));
      });
  };
  loadNginxModal();
}

/** One-line nginx status for the maintenance page with a one-click fix; loads itself. */
function maintNginxStatus(projectId, overrides = {}, onChange = () => {}) {
  const box = h('div', { class: 'maint-nginx-status small', style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', margin: '6px 0' } });
  const qs = new URLSearchParams();
  if (overrides?.dir) qs.set('dir', overrides.dir);
  if (overrides?.retryAfterSec) qs.set('retryAfterSec', String(overrides.retryAfterSec));
  const query = qs.toString() ? `?${qs.toString()}` : '';
  const details = () => openNginxSnippetModal(projectId, overrides);
  const load = async () => {
    box.replaceChildren(h('span', { class: 'muted' }, '…'));
    try {
      const res = await api(`projects/${encodeURIComponent(projectId)}/maintenance/nginx${query}`);
      const configs = Array.isArray(res?.configs) ? res.configs : [];
      if (configs.some((c) => c.installed)) {
        box.replaceChildren(
          h('i', { class: 'dot ok' }),
          h('span', null, t('maintNginxOk')),
          h(
            'button',
            {
              type: 'button',
              class: 'btn ghost',
              onclick: async (e) => {
                if (!window.confirm(t('maintNginxRemoveConfirm'))) return;
                const btn = e.currentTarget;
                btn.disabled = true;
                btn.textContent = t('maintNginxRemoving');
                try {
                  await api(`projects/${encodeURIComponent(projectId)}/maintenance/nginx/remove`, { method: 'POST', body: {} });
                  showToast(t('maintNginxRemoved'), 'ok');
                  await load();
                  onChange();
                } catch (err) {
                  showToast(err.message, 'bad');
                  await load();
                  if (err?.fixCommand || err?.code === 'SUDOERS_REQUIRED' || err?.code === 'EACCES') {
                    const cmd = err.fixCommand || 'sudo deployed doctor --fix';
                    box.append(
                      h(
                        'div',
                        { class: 'perm-banner', style: { flexBasis: '100%' } },
                        h('div', { class: 'small' }, t('maintNginxSudoersHint')),
                        renderCommandCopyBar(cmd),
                      ),
                    );
                  }
                }
              },
            },
            t('maintNginxRemove'),
          ),
          h('button', { type: 'button', class: 'btn ghost', onclick: details }, icon('code', 'ico-sm'), t('maintNginxBtn')),
        );
        return;
      }
      const pick = configs.find((c) => c.recommended) || configs[0];
      const connectBtn = pick
        ? h(
            'button',
            {
              type: 'button',
              class: 'btn primary',
              onclick: async (e) => {
                const btn = e.currentTarget;
                btn.disabled = true;
                btn.textContent = t('maintNginxConnecting');
                try {
                  await api(`projects/${encodeURIComponent(projectId)}/maintenance/nginx/apply`, {
                    method: 'POST',
                    body: { configPath: pick.path, ...(overrides?.dir ? { dir: overrides.dir } : {}), ...(overrides?.retryAfterSec ? { retryAfterSec: overrides.retryAfterSec } : {}) },
                  });
                  showToast(t('maintNginxApplied'), 'ok');
                  await load();
                  onChange();
                } catch (err) {
                  showToast(err.message, 'bad');
                  await load();
                  if (err?.fixCommand || err?.code === 'SUDOERS_REQUIRED' || err?.code === 'EACCES') {
                    const cmd = err.fixCommand || 'sudo deployed doctor --fix';
                    box.append(
                      h(
                        'div',
                        { class: 'perm-banner', style: { flexBasis: '100%' } },
                        h('div', { class: 'small' }, t('maintNginxSudoersHint')),
                        renderCommandCopyBar(cmd),
                      ),
                    );
                  }
                }
              },
            },
            t('maintNginxApply'),
          )
        : null;
      box.replaceChildren(
        h('i', { class: 'dot warn' }),
        h('span', null, configs.length ? t('maintNginxMissing') : t('maintNginxMissingNone')),
        connectBtn,
        h('button', { type: 'button', class: 'btn ghost', onclick: details }, icon('code', 'ico-sm'), t('maintNginxBtn')),
      );
    } catch (err) {
      box.replaceChildren(h('span', { class: 'muted' }, err.message));
    }
  };
  load();
  return box;
}

function openEnvEditorModal(projectId) {
  const existing = document.querySelector('.modal-backdrop.env-modal');
  if (existing) existing.remove();
  const backdrop = h('div', { class: 'modal-backdrop env-modal' });
  const onEsc = (e) => {
    if (e.key === 'Escape') close();
  };
  const close = () => {
    document.removeEventListener('keydown', onEsc);
    backdrop.remove();
  };
  document.addEventListener('keydown', onEsc);
  let mode = 'table';
  let entries = [];
  let rawText = '';
  let canRestart = false;
  let primaryUnit = null;
  let exists = true;

  const bodyEl = h('div', { class: 'env-body' }, h('p', { class: 'muted small' }, '…'));
  const noteEl = h('div', { class: 'muted small' });
  const unitLabelEl = h('span', { class: 'muted mono small' });
  const modeBox = h('div', { class: 'seg-tabs mini' });
  const saveBtn = h('button', { type: 'button', class: 'btn' }, icon('save', 'ico-sm'), t('envSave'));
  const saveRestartBtn = h('button', { type: 'button', class: 'btn primary', hidden: true }, icon('rotateCcw', 'ico-sm'), t('envSaveRestart'));
  const rawArea = h('textarea', { class: 'env-raw mono', spellcheck: 'false' });

  const renderMode = () => {
    modeBox.replaceChildren(
      ...[['table', t('envTableMode')], ['raw', t('envRawMode')]].map(([k, lbl]) =>
        h(
          'button',
          {
            type: 'button',
            class: mode === k ? 'active' : '',
            onclick: () => {
              if (k === mode) return;
              if (mode === 'table' && k === 'raw') {
                rawText = entries.filter((e) => e.key.trim()).map((e) => `${e.key.trim()}=${e.value}`).join('\n');
                rawArea.value = rawText;
              } else if (mode === 'raw' && k === 'table') {
                rawText = rawArea.value;
                entries = rawText
                  .split(/\r?\n/u)
                  .map((l) => l.trim())
                  .filter((l) => l && !l.startsWith('#') && l.includes('='))
                  .map((l) => {
                    const idx = l.indexOf('=');
                    const key = l.slice(0, idx).trim();
                    const value = l.slice(idx + 1).trim();
                    return { key, value, sensitive: /secret|token|passw|credential|private|api[_-]?key|auth|_key$|^key$/iu.test(key), revealed: false };
                  });
              }
              mode = k;
              renderMode();
            },
          },
          lbl,
        ),
      ),
    );
    if (mode === 'raw') {
      rawArea.value = rawText;
      bodyEl.replaceChildren(rawArea);
    } else {
      const table = h('div', { class: 'env-table' });
      entries.forEach((entry, idx) => {
        const keyIn = h('input', {
          type: 'text',
          class: 'mono',
          value: entry.key,
          placeholder: t('envKeyPlaceholder'),
          oninput: () => {
            entry.key = keyIn.value;
          },
        });
        const valIn = h('input', {
          type: entry.sensitive && !entry.revealed ? 'password' : 'text',
          class: 'mono',
          value: entry.value,
          placeholder: t('envValPlaceholder'),
          oninput: () => {
            entry.value = valIn.value;
          },
        });
        const eyeBtn = h(
          'button',
          {
            type: 'button',
            class: 'btn ghost icon-only',
            title: entry.revealed ? t('envHide') : t('envReveal'),
            onclick: () => {
              entry.revealed = !entry.revealed;
              valIn.type = entry.revealed ? 'text' : 'password';
              eyeBtn.replaceChildren(icon(entry.revealed ? 'eyeOff' : 'eye', 'ico-sm'));
            },
          },
          icon(entry.revealed ? 'eyeOff' : 'eye', 'ico-sm'),
        );
        const delBtn = h(
          'button',
          {
            type: 'button',
            class: 'btn ghost icon-only',
            title: t('envRemoveRow'),
            onclick: () => {
              entries.splice(idx, 1);
              renderMode();
            },
          },
          icon('trash', 'ico-sm'),
        );
        table.append(h('div', { class: 'env-row' }, keyIn, valIn, eyeBtn, delBtn));
      });
      const addBtn = h(
        'button',
        {
          type: 'button',
          class: 'btn ghost',
          onclick: () => {
            entries.push({ key: '', value: '', sensitive: false, revealed: true });
            renderMode();
          },
        },
        icon('plus', 'ico-sm'),
        t('envAddRow'),
      );
      bodyEl.replaceChildren(table, addBtn);
    }
  };

  const doSave = async (restart) => {
    saveBtn.disabled = true;
    saveRestartBtn.disabled = true;
    try {
      const payload = mode === 'raw' ? { raw: rawArea.value, restart } : { entries: entries.map(({ key, value }) => ({ key, value })), restart };
      const res = await api(`projects/${encodeURIComponent(projectId)}/env`, { method: 'PUT', body: payload });
      if (restart && res.restarted) showToast(t('envSavedRestarted'), 'ok');
      else if (restart && res.restartError) showToast(t('envRestartFailed', res.restartError), 'warn');
      else showToast(t('envSaved'), 'ok');
      close();
    } catch (err) {
      showToast(err.message, 'bad');
    } finally {
      saveBtn.disabled = false;
      saveRestartBtn.disabled = false;
    }
  };

  saveBtn.addEventListener('click', () => doSave(false));
  saveRestartBtn.addEventListener('click', () => doSave(true));
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });

  const modal = h(
    'div',
    { class: 'modal-card modal-wide' },
    h(
      'div',
      { class: 'modal-head' },
      h('span', { class: 'k-ico' }, icon('key', 'ico-sm'), t('envEditorTitle', projectId)),
      h('div', { class: 'k-ico' }, modeBox, h('button', { type: 'button', class: 'btn ghost icon-only', onclick: close }, icon('x', 'ico-sm'))),
    ),
    noteEl,
    bodyEl,
    h('div', { class: 'modal-foot' }, unitLabelEl, h('div', { class: 'k-ico' }, saveBtn, saveRestartBtn)),
  );
  backdrop.append(modal);
  document.body.append(backdrop);

  api(`projects/${encodeURIComponent(projectId)}/env`)
    .then((doc) => {
      rawText = doc.raw || '';
      entries = (doc.entries || []).map((e) => ({ ...e, revealed: !e.sensitive }));
      canRestart = Boolean(doc.canRestart);
      primaryUnit = doc.primaryUnit || null;
      exists = doc.exists !== false;
      unitLabelEl.textContent = primaryUnit || '';
      saveRestartBtn.hidden = !canRestart;
      noteEl.textContent = exists ? doc.path || '' : t('envMissingFile');
      renderMode();
    })
    .catch((err) => {
      bodyEl.replaceChildren(h('p', { class: 'toast-error' }, t('envLoadFailed', err.message)));
    });
}

function jobsView(hdr) {
  const listEl = h('div', { class: 'jobs-grid' });
  const detailTitle = h('div', { class: 'jobs-detail-title' });
  const runsEl = h('div', { class: 'jobs-runs' });
  const logView = new LogView({
    logRules: meta?.ui?.logRules,
    foldLines: meta?.ui?.foldLines,
    foldShow: meta?.ui?.foldShow,
  });
  const detailEl = h('section', { class: 'jobs-detail', hidden: true }, detailTitle, runsEl, logView.el);
  const root = h('main', { class: 'jobs-main' }, listEl, detailEl);

  let jobs = [];
  let selectedJobId = null;
  let selectedRunId = null;
  let runEs = null;
  let timer = null;
  let destroyed = false;

  function closeRunStream() {
    if (runEs) {
      runEs.close();
      runEs = null;
    }
  }

  function attachJobRun(jobId, runId) {
    closeRunStream();
    selectedRunId = runId;
    const lines = [];
    logView.setText('');
    runEs = new EventSource(`api/jobs/${encodeURIComponent(jobId)}/runs/${encodeURIComponent(runId)}/stream`, { withCredentials: true });
    runEs.addEventListener('log', (e) => {
      try {
        const d = JSON.parse(e.data);
        lines.push(d.text ?? '');
        logView.setText(lines.join(''));
      } catch {
        /* ignore */
      }
    });
    runEs.addEventListener('end', () => closeRunStream());
  }

  async function openJob(jobId) {
    selectedJobId = jobId;
    renderJobs();
    try {
      const d = await api(`jobs/${encodeURIComponent(jobId)}`);
      detailEl.hidden = false;
      detailTitle.replaceChildren(
        h('strong', null, d.name),
        h('span', { class: 'badge-mini mono' }, d.schedule),
        d.nextRunAt ? h('span', { class: 'muted small', title: fmtDateTime(d.nextRunAt) }, `${t('jobNextRun')}: ${fmtRelative(d.nextRunAt)}`) : null,
      );
      if (!d.runs?.length) {
        runsEl.replaceChildren(h('span', { class: 'muted small' }, t('jobNoRuns')));
        logView.setText('');
        return;
      }
      const targetRun = d.runs.find((r) => r.id === selectedRunId) || d.runs[0];
      if (targetRun?.status === 'failed') {
        detailTitle.append(
          h(
            'button',
            {
              type: 'button',
              class: 'btn ghost',
              onclick: async () => {
                const logRes = await api(`jobs/${encodeURIComponent(jobId)}/runs/${encodeURIComponent(targetRun.id)}/log`).catch(() => ({ text: '' }));
                const tail = String(logRes.text || '').split(/\r?\n/u).slice(-25).join('\n').trim();
                const block = [
                  `Job: ${d.name} (${d.id})`,
                  `Schedule: ${d.schedule}`,
                  `Run: ${targetRun.id} (${targetRun.status}${targetRun.exitCode != null ? `, exit ${targetRun.exitCode}` : ''})`,
                  targetRun.note ? `Note: ${targetRun.note}` : null,
                  '',
                  '```',
                  tail || '(empty log)',
                  '```',
                ].filter((x) => x !== null).join('\n');
                navigator.clipboard?.writeText(block).then(() => showToast(t('errorCopied'), 'ok')).catch(() => {});
              },
            },
            icon('copy', 'ico-sm'),
            t('copyErrorAi'),
          ),
        );
      }
      runsEl.replaceChildren(
        ...d.runs.slice(0, 12).map((r) => {
          const btn = h(
            'button',
            {
              type: 'button',
              class: `unit-pill${r.id === selectedRunId ? ' active' : ''}`,
              onclick: () => {
                runsEl.querySelectorAll('.unit-pill').forEach((b) => b.classList.remove('active'));
                btn.classList.add('active');
                attachJobRun(jobId, r.id);
              },
            },
            h('i', { class: `dot ${r.status === 'success' ? 'ok' : r.status === 'failed' ? 'bad' : r.status === 'running' ? 'warn pulse' : 'muted'}` }),
            new Date(r.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
          );
          return btn;
        }),
      );
      attachJobRun(jobId, targetRun.id);
    } catch (err) {
      showToast(err.message, 'bad');
    }
  }

  function renderJobs() {
    if (!jobs.length) {
      listEl.replaceChildren(
        h('div', { class: 'empty-card' }, h('strong', null, t('jobsEmpty')), h('p', { class: 'muted small' }, t('jobsHint'))),
      );
      return;
    }
    listEl.replaceChildren(
      ...jobs.map((j) => {
        const dotCls = j.running ? 'warn pulse' : j.lastRun?.status === 'success' ? 'ok' : j.lastRun?.status === 'failed' ? 'bad' : 'muted';
        const btn = j.running
          ? h(
              'button',
              {
                type: 'button',
                class: 'btn danger',
                onclick: async (e) => {
                  e.stopPropagation();
                  await api(`jobs/${encodeURIComponent(j.id)}/cancel`, { method: 'POST' });
                  load();
                },
              },
              icon('square', 'ico-sm'),
              t('jobCancel'),
            )
          : h(
              'button',
              {
                type: 'button',
                class: 'btn primary',
                onclick: async (e) => {
                  e.stopPropagation();
                  try {
                    const res = await api(`jobs/${encodeURIComponent(j.id)}/run`, { method: 'POST' });
                    showToast(t('jobStarted', j.name), 'ok');
                    selectedRunId = res.runId;
                    await load();
                    await openJob(j.id);
                  } catch (err) {
                    showToast(err.message, 'bad');
                  }
                },
              },
              icon('play', 'ico-sm'),
              t('jobRunNow'),
            );
        return h(
          'div',
          { class: `job-card${selectedJobId === j.id ? ' selected' : ''}`, onclick: () => openJob(j.id) },
          h(
            'div',
            { class: 'job-card-head' },
            h('span', { class: 'k-ico' }, h('i', { class: `dot ${dotCls}` }), h('strong', null, j.name)),
            h('span', { class: 'badge-mini mono' }, j.schedule),
          ),
          h('div', { class: 'job-cmd mono muted small' }, j.run),
          h(
            'div',
            { class: 'job-card-foot' },
            h('span', { class: 'muted small', title: j.nextRunAt ? fmtDateTime(j.nextRunAt) : '' }, j.enabled ? `${t('jobNextRun')}: ${j.nextRunAt ? fmtRelative(j.nextRunAt) : '—'}` : t('jobDisabled')),
            btn,
          ),
        );
      }),
    );
  }

  async function load() {
    if (destroyed) return;
    try {
      jobs = await api('jobs');
      hdr.setConnState('online');
      renderJobs();
      if (!selectedJobId && jobs.length > 0) openJob(jobs[0].id);
    } catch (err) {
      if (err instanceof AuthError) return route();
      hdr.setConnState('reconnecting');
    }
    if (!destroyed) timer = setTimeout(load, 5000);
  }

  load();
  return {
    el: root,
    destroy() {
      destroyed = true;
      clearTimeout(timer);
      closeRunStream();
      logView.destroy();
    },
  };
}

function fleetView(hdr) {
  const kpiEl = h('div', { class: 'fleet-kpis' });
  const gridEl = h('div', { class: 'fleet-grid' });
  const refreshBtn = h(
    'button',
    {
      type: 'button',
      class: 'btn',
      onclick: async () => {
        refreshBtn.disabled = true;
        try {
          const data = await api('fleet/refresh', { method: 'POST' });
          render(data);
        } catch (err) {
          showToast(err.message, 'bad');
        } finally {
          refreshBtn.disabled = false;
        }
      },
    },
    icon('refresh', 'ico-sm'),
    t('fleetRefresh'),
  );
  const topBar = h('div', { class: 'mon-ctrl' }, h('strong', { class: 'k-ico' }, icon('server', 'ico-sm'), t('fleetTitle')), refreshBtn);
  const root = h('main', null, topBar, kpiEl, gridEl);

  let timer = null;
  let destroyed = false;

  function render(snap) {
    const tot = snap?.totals || { nodes: 0, online: 0, offline: 0, degraded: 0, projects: 0 };
    kpiEl.replaceChildren(
      h('div', { class: 'vcard' }, h('div', { class: 'k' }, t('fleetNodes')), h('div', { class: 'v' }, String(tot.nodes))),
      h('div', { class: 'vcard' }, h('div', { class: 'k' }, t('fleetOnline')), h('div', { class: 'v ok' }, String(tot.online))),
      h('div', { class: 'vcard' }, h('div', { class: 'k' }, t('fleetDegraded')), h('div', { class: `v ${tot.degraded ? 'warn' : ''}` }, String(tot.degraded))),
      h('div', { class: 'vcard' }, h('div', { class: 'k' }, t('fleetOffline')), h('div', { class: `v ${tot.offline ? 'bad' : ''}` }, String(tot.offline))),
    );
    const nodes = snap?.nodes || [];
    if (!nodes.length) {
      gridEl.replaceChildren(h('div', { class: 'empty-card' }, h('strong', null, t('fleetEmpty')), h('p', { class: 'muted small' }, t('fleetHint'))));
      return;
    }
    gridEl.replaceChildren(
      ...nodes.map((n) => {
        const dotCls = n.status === 'ok' ? 'ok' : n.status === 'warn' ? 'warn' : n.status === 'bad' || n.status === 'offline' ? 'bad' : 'muted';
        const hInfo = n.host || {};
        const projChips = (n.projects || []).map((p) => {
          const pCls = p.busy === 'running' ? 'warn pulse' : p.lastStatus === 'failed' ? 'bad' : p.lastStatus === 'success' ? 'ok' : 'muted';
          return h(
            'span',
            { class: 'badge-mini mono' },
            h('i', { class: `dot ${pCls}` }),
            p.name || p.id,
            p.deployedSha ? ` · ${p.deployedSha}` : '',
            p.autoDeployPaused ? ` (${t('pausedBadge')})` : '',
          );
        });
        return h(
          'section',
          { class: `fleet-card status-${n.status}` },
          h(
            'div',
            { class: 'fleet-card-head' },
            h('span', { class: 'k-ico' }, h('i', { class: `dot ${dotCls}` }), h('strong', null, n.name || n.id)),
            n.local
              ? h('span', { class: 'badge-mini' }, t('fleetLocal'))
              : n.url
                ? h('a', { class: 'btn ghost', href: n.url, target: '_blank', rel: 'noopener noreferrer' }, t('fleetOpenNode'), ' ', icon('externalLink', 'ico-sm'))
                : null,
          ),
          n.tags?.length ? h('div', { class: 'fleet-tags' }, ...n.tags.map((tg) => h('span', { class: 'badge-mini' }, tg))) : null,
          n.error
            ? h('div', { class: 'toast-error' }, `${t('fleetUnreachable')}: ${n.error}`)
            : h(
                'div',
                { class: 'fleet-metrics mono small' },
                h('span', { class: 'k-ico' }, icon('cpu', 'ico-sm'), `${hInfo.cpu != null ? `${hInfo.cpu}%` : '—'}`),
                h('span', { class: 'k-ico' }, icon('memory', 'ico-sm'), `${hInfo.ram_pct != null ? `${hInfo.ram_pct}%` : '—'}`),
                h('span', { class: 'k-ico' }, icon('hardDrive', 'ico-sm'), `${hInfo.disk_pct != null ? `${hInfo.disk_pct}%` : '—'}`),
                n.ms != null && !n.local ? h('span', { class: 'muted' }, `${n.ms}ms`) : null,
              ),
          h('div', { class: 'fleet-projs' }, ...(projChips.length ? projChips : [h('span', { class: 'muted small' }, t('fleetNoProjects'))])),
        );
      }),
    );
  }

  async function load() {
    if (destroyed) return;
    try {
      const snap = await api('fleet');
      hdr.setConnState('online');
      render(snap);
    } catch (err) {
      if (err instanceof AuthError) return route();
      hdr.setConnState('reconnecting');
    }
    if (!destroyed) timer = setTimeout(load, 15_000);
  }

  load();
  return {
    el: root,
    destroy() {
      destroyed = true;
      clearTimeout(timer);
    },
  };
}

function openDiskModal() {
  const existing = document.querySelector('.modal-backdrop.disk-modal');
  if (existing) existing.remove();
  const backdrop = h('div', { class: 'modal-backdrop disk-modal' });
  const onEsc = (e) => {
    if (e.key === 'Escape') close();
  };
  const close = () => {
    document.removeEventListener('keydown', onEsc);
    backdrop.remove();
  };
  document.addEventListener('keydown', onEsc);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });
  const listEl = h('div', { class: 'disk-list' }, h('p', { class: 'muted small' }, '…'));
  const modal = h(
    'div',
    { class: 'modal-card' },
    h(
      'div',
      { class: 'modal-head' },
      h('span', { class: 'k-ico' }, icon('hardDrive', 'ico-sm'), t('diskBreakdownTitle')),
      h('button', { type: 'button', class: 'btn ghost icon-only', onclick: close }, icon('x', 'ico-sm')),
    ),
    listEl,
  );
  backdrop.append(modal);
  document.body.append(backdrop);

  api('monitor/disk')
    .then((res) => {
      const items = res?.items || [];
      if (!items.length) {
        listEl.replaceChildren(h('p', { class: 'muted small' }, t('diskEmpty')));
        return;
      }
      const maxBytes = Math.max(1, ...items.map((x) => x.bytes || 0));
      listEl.replaceChildren(
        ...items.map((it) => {
          const fill = h('i', { class: 'disk-fill' });
          fill.style.width = `${Math.max(2, Math.round(((it.bytes || 0) / maxBytes) * 100))}%`;
          return h(
            'div',
            { class: 'disk-row' },
            h(
              'div',
              { class: 'disk-row-top' },
              h('span', { title: it.path }, h('strong', null, it.label), ' ', h('small', { class: 'muted mono' }, it.path)),
              h('span', { class: 'mono' }, it.human),
            ),
            h('div', { class: 'pbar' }, fill),
          );
        }),
      );
    })
    .catch((err) => {
      listEl.replaceChildren(h('p', { class: 'toast-error' }, err.message));
    });
}

function overviewView(hdr) {
  ensureChartTooltip();
  const kpiEl = h('div', { class: 'overview-kpis' });
  const gridEl = h('div', { class: 'overview-grid' });
  const activityEl = h('section', { class: 'overview-activity' });
  const topBar = h(
    'div',
    { class: 'mon-ctrl' },
    h('strong', { class: 'k-ico' }, icon('layout', 'ico-sm'), t('overviewTitle')),
  );
  const root = h('main', { class: 'scroll' }, topBar, kpiEl, gridEl, activityEl);
  let timer = null;
  let destroyed = false;

  const miniUptimeStrip = (buckets, deploys, projectId) => {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'overview-strip');
    svg.setAttribute('viewBox', '0 0 100 14');
    svg.setAttribute('preserveAspectRatio', 'none');
    if (!Array.isArray(buckets) || !buckets.length) return svg;
    const w = 100 / buckets.length;
    buckets.forEach((b, i) => {
      let cls = 'u-none';
      if (b.total > 0) {
        if (b.bad > 0 && b.ok === 0) cls = 'u-bad';
        else if (b.bad > 0 || b.warn > 0) cls = 'u-warn';
        else cls = 'u-ok';
      }
      const up = (b.ok || 0) + (b.bad || 0) + (b.warn || 0);
      const pct = up ? `${Math.round((b.ok / up) * 100)}%` : '—';
      const tip =
        `${fmtTime(b.t0)}–${fmtTime(b.t1)} · ${pct}`
        + (b.bad > 0 ? ` · err: ${b.bad}` : '')
        + (b.ms_avg != null ? ` · avg ${b.ms_avg}ms (max ${b.ms_max}ms)` : '')
        + (b.err ? ` · ${b.err}` : '');
      const r = document.createElementNS(ns, 'rect');
      r.setAttribute('class', cls);
      r.setAttribute('x', (i * w + w * 0.08).toFixed(2));
      r.setAttribute('y', '1');
      r.setAttribute('width', String(Math.max(0.4, w * 0.84)));
      r.setAttribute('height', '12');
      r.setAttribute('rx', '0.6');
      r.setAttribute('data-tip', tip);
      svg.append(r);
    });
    const t0 = buckets[0].t0;
    const t1 = buckets[buckets.length - 1].t1;
    if (Array.isArray(deploys) && t1 > t0) {
      for (const dep of deploys) {
        if (!Number.isFinite(dep.ts) || dep.ts < t0 || dep.ts > t1) continue;
        const x = ((dep.ts - t0) / (t1 - t0)) * 100;
        const g = document.createElementNS(ns, 'g');
        g.setAttribute('class', `deploy-marker ${dep.kind === 'rollback' ? 'dm-rollback' : dep.status === 'failed' ? 'dm-fail' : 'dm-ok'}`);
        g.setAttribute('data-tip', `${fmtTime(dep.ts)} · ${t('deployMarkerTip', dep.kind, dep.sha, dep.subject, dep.author)}`);
        const line = document.createElementNS(ns, 'line');
        line.setAttribute('x1', x.toFixed(2));
        line.setAttribute('y1', '0');
        line.setAttribute('x2', x.toFixed(2));
        line.setAttribute('y2', '14');
        const hit = document.createElementNS(ns, 'rect');
        hit.setAttribute('class', 'dm-hit');
        hit.setAttribute('x', Math.max(0, x - 1.2).toFixed(2));
        hit.setAttribute('y', '0');
        hit.setAttribute('width', '2.4');
        hit.setAttribute('height', '14');
        g.append(line, hit);
        g.addEventListener('click', (e) => {
          e.stopPropagation();
          if (dep.id) location.hash = `#/p/${projectId}/r/${dep.id}`;
        });
        svg.append(g);
      }
    }
    return svg;
  };

  async function load() {
    if (destroyed) return;
    try {
      const projects = await api('projects');
      const [monDatas, details] = await Promise.all([
        Promise.all(projects.map((p) => api(`monitor/data?project=${encodeURIComponent(p.id)}&range=24h`).catch(() => null))),
        Promise.all(projects.map((p) => api(`projects/${encodeURIComponent(p.id)}`).catch(() => null))),
      ]);
      hdr.setConnState('online');

      const host = monDatas.find((m) => m?.host)?.host || {};
      const okCount = monDatas.filter((m) => m?.diagnosis?.level === 'ok').length;
      const badCount = monDatas.filter((m) => m?.diagnosis?.level === 'bad').length;
      const warnCount = monDatas.filter((m) => m?.diagnosis?.level === 'warn').length;
      const runningCount = projects.filter((p) => p.busy === 'running').length;
      const clsPct = (pct) => (pct == null ? '' : pct > 90 ? 'bad' : pct > 75 ? 'warn' : '');

      kpiEl.replaceChildren(
        h(
          'div',
          { class: 'vcard' },
          h('div', { class: 'k' }, h('span', { class: 'k-ico' }, icon('box', 'ico-sm'), t('fleetProjects'))),
          h(
            'div',
            { class: `v ${badCount ? 'bad' : warnCount ? 'warn' : 'ok'}` },
            `${okCount}/${projects.length}`,
            runningCount ? h('small', null, `${runningCount} active`) : null,
          ),
        ),
        h(
          'div',
          { class: 'vcard' },
          h('div', { class: 'k' }, h('span', { class: 'k-ico' }, icon('cpu', 'ico-sm'), 'CPU')),
          h(
            'div',
            { class: `v ${clsPct(host.cpu)}` },
            host.cpu != null ? `${host.cpu}%` : '—',
            host.load != null ? h('small', null, `load ${host.load}`) : null,
          ),
        ),
        h(
          'div',
          { class: 'vcard' },
          h('div', { class: 'k' }, h('span', { class: 'k-ico' }, icon('memory', 'ico-sm'), 'RAM')),
          h(
            'div',
            { class: `v ${clsPct(host.ram_pct)}` },
            host.ram_pct != null ? `${host.ram_pct}%` : '—',
            host.ram_used_gb != null ? h('small', null, `${host.ram_used_gb}/${host.ram_total_gb} GB`) : null,
          ),
        ),
        h(
          'div',
          { class: 'vcard clickable', title: t('diskInspectHint'), onclick: openDiskModal },
          h(
            'div',
            { class: 'k' },
            h('span', { class: 'k-ico' }, icon('hardDrive', 'ico-sm'), 'Disk'),
            icon('chevronRight', 'ico-sm'),
          ),
          h(
            'div',
            { class: `v ${clsPct(host.disk_pct)}` },
            host.disk_pct != null ? `${host.disk_pct}%` : '—',
            host.disk_used_gb != null ? h('small', null, `${host.disk_used_gb}/${host.disk_total_gb} GB`) : null,
          ),
        ),
      );

      gridEl.replaceChildren(
        ...projects.map((p, idx) => {
          const md = monDatas[idx];
          const diag = md?.diagnosis || { level: 'muted', title: '' };
          const monCls = diag.level === 'ok' ? 'ok' : diag.level === 'warn' ? 'warn' : diag.level === 'bad' ? 'bad' : 'muted';
          const appChain = md?.chains?.app || [];
          const lastApp = appChain[appChain.length - 1];
          const latencyMs = lastApp?.ms ?? [...(md?.checks || [])].reverse().find((c) => c.ok && c.ms != null)?.ms ?? null;
          const uptime24 = lastApp?.uptime ?? null;
          const buckets = lastApp ? md?.series?.[lastApp.id] : null;
          const avgMs = (() => {
            if (!Array.isArray(buckets)) return null;
            // Only healthy slots, weighted by how many probes they hold: failures are not latency.
            let sum = 0;
            let n = 0;
            for (const b of buckets) {
              if (b.ms_avg == null || !Number.isFinite(b.ms_avg) || !(b.ok > 0)) continue;
              sum += b.ms_avg * b.ok;
              n += b.ok;
            }
            return n ? Math.round(sum / n) : null;
          })();
          const inc24 = Array.isArray(md?.incidents) ? md.incidents.filter((x) => !x.is_deploy).length : 0;
          const failingDeps = (md?.checks || []).filter((c) => c.group === 'local' && (c.state === 'bad' || c.state === 'warn'));
          const tls = md?.tls;
          const ahead = Boolean(p.remote && p.deployed?.sha && p.remote !== p.deployed.sha);
          const lastRun = p.lastRun;
          const lastDurSec =
            lastRun?.startedAt && lastRun?.finishedAt
              ? Math.max(0, Math.round((new Date(lastRun.finishedAt) - new Date(lastRun.startedAt)) / 1000))
              : null;

          const chainNodes = [];
          appChain.forEach((c, cIdx) => {
            if (cIdx > 0) chainNodes.push(h('span', { class: 'overview-arrow' }, '→'));
            const cCls = c.state === 'ok' ? 'ok' : c.state === 'warn' ? 'warn' : c.state === 'bad' ? 'bad' : 'muted';
            const isUnit = c.type === 'systemd' || /\.service$/u.test(String(c.target || ''));
            const hopInner = [
              h('i', { class: `dot ${cCls}` }),
              c.label,
              c.ms != null ? h('span', { class: 'muted mono' }, `${c.ms}ms`) : null,
            ];
            if (isUnit) {
              const uid = String(c.target || '').replace(/\.service$/u, '');
              chainNodes.push(h('a', { class: `overview-hop ${cCls}`, href: `#/p/${p.id}/units/${encodeURIComponent(uid)}`, title: c.detail || c.target }, ...hopInner));
            } else {
              chainNodes.push(h('span', { class: `overview-hop ${cCls}`, title: c.detail || c.target }, ...hopInner));
            }
          });
          for (const dep of failingDeps) {
            chainNodes.push(h('span', { class: `overview-hop ${dep.state}`, title: dep.detail || dep.target }, h('i', { class: `dot ${dep.state}` }), dep.label));
          }

          return h(
            'section',
            { class: `overview-card status-${monCls}` },
            h(
              'div',
              { class: 'overview-head' },
              h(
                'span',
                { class: 'k-ico' },
                h('i', { class: `dot ${monCls}${monCls === 'bad' ? ' pulse' : ''}` }),
                h('a', { class: 'overview-name', href: `#/p/${p.id}` }, p.name || p.id),
              ),
              h(
                'div',
                { class: 'overview-badges' },
                h('span', { class: 'badge-mini mono' }, icon('gitBranch', 'ico-sm'), p.branch || 'main'),
                latencyMs != null ? h('span', { class: `badge-mini mono ${monCls}` }, `${latencyMs}ms`) : null,
                tls?.days != null
                  ? h(
                      'span',
                      { class: `badge-mini mono ${tls.state === 'bad' ? 'bad' : tls.state === 'warn' ? 'warn' : 'ok'}`, title: tls.cn || '' },
                      icon(tls.state === 'ok' ? 'shieldCheck' : 'shieldAlert', 'ico-sm'),
                      `${tls.days}d`,
                    )
                  : null,
              ),
            ),
            chainNodes.length ? h('div', { class: 'overview-chain' }, ...chainNodes) : null,
            buckets ? miniUptimeStrip(buckets, md?.deploys, p.id) : null,
            md
              ? h(
                  'div',
                  { class: 'overview-diag' },
                  h('span', { class: `overview-diag-title ${monCls === 'bad' ? 'bad' : monCls === 'warn' ? 'warn' : 'muted'}`, title: diag.detail || diag.title || '' }, diag.title || '—'),
                  h(
                    'div',
                    { class: 'overview-stats mono' },
                    uptime24 != null ? h('span', { class: uptime24 < 95 ? 'bad' : uptime24 < 99.5 ? 'warn' : 'ok' }, `24h: ${uptime24}%`) : null,
                    avgMs != null ? h('span', { class: 'muted' }, `avg ${avgMs}ms`) : null,
                    h('span', { class: inc24 > 0 ? 'warn' : 'muted' }, inc24 > 0 ? t('overviewIncidentsCount', inc24) : t('overviewIncidentsNone')),
                  ),
                )
              : null,
            h(
              'div',
              { class: 'overview-deploy small muted' },
              lastRun ? h('span', { class: `pill ${lastRun.status}` }, lastRun.status) : null,
              h('span', { class: 'k-ico mono' }, icon('gitCommit', 'ico-sm'), p.deployed?.sha ? p.deployed.sha.slice(0, 7) : '—'),
              lastRun?.finishedAt || lastRun?.startedAt
                ? h('span', { class: 'mono', title: fmtDateTime(lastRun.finishedAt || lastRun.startedAt) }, fmtRelative(lastRun.finishedAt || lastRun.startedAt))
                : null,
              lastDurSec != null ? h('span', { class: 'mono' }, `· ${fmtSec(lastDurSec)}`) : null,
              !p.autoDeploy || p.autoDeployPaused ? h('span', { class: 'badge-mini badge-ref' }, icon('pause', 'ico-sm'), t('modeManual')) : null,
              p.maintenance?.active ? h('span', { class: 'badge-mini badge-ref' }, icon('wrench', 'ico-sm'), t('maintBadge')) : null,
              ahead ? h('span', { class: 'badge-mini badge-action' }, t('overviewAhead')) : null,
            ),
            p.deployed?.subject
              ? h(
                  'div',
                  { class: 'overview-commit small muted', title: `${p.deployed.subject}${p.deployed.author ? ` · ${p.deployed.author}` : ''}` },
                  p.deployed.subject,
                  p.deployed.author ? h('span', { class: 'muted' }, ` · ${p.deployed.author}`) : null,
                )
              : null,
            h(
              'div',
              { class: 'overview-foot' },
              h(
                'div',
                { class: 'overview-links' },
                h('a', { class: 'btn ghost', href: `#/p/${p.id}` }, icon('rocket', 'ico-sm'), t('tabDeploy')),
                meta?.monitorEnabled !== false
                  ? h('a', { class: 'btn ghost', href: `#/p/${p.id}/monitor` }, icon('activity', 'ico-sm'), t('tabMonitor'))
                  : null,
                h('a', { class: 'btn ghost', href: `#/p/${p.id}/units` }, icon('terminal', 'ico-sm'), t('tabUnits')),
              ),
              p.busy === 'running'
                ? h(
                    'button',
                    {
                      type: 'button',
                      class: 'btn danger',
                      onclick: async () => {
                        await api(`projects/${encodeURIComponent(p.id)}/cancel`, { method: 'POST' }).catch(() => {});
                        load();
                      },
                    },
                    icon('square', 'ico-sm'),
                    t('cancel'),
                  )
                : p.confirmDeploy
                  ? confirmButton({
                      label: !p.autoDeploy || p.autoDeployPaused ? t('applyUpdate') : t('deployNow'),
                      question: t('confirmDeployQuestion'),
                      yes: t('confirmYes'),
                      no: t('confirmNo'),
                      key: `ov-deploy-${p.id}`,
                      primary: true,
                      ico: 'play',
                      onConfirm: async () => {
                        try {
                          await api(`projects/${encodeURIComponent(p.id)}/deploy`, { method: 'POST', body: {} });
                          showToast(t('deployStarted'), 'ok');
                          load();
                        } catch (err) {
                          showToast(err.message, 'bad');
                        }
                      },
                    })
                  : h(
                      'button',
                      {
                        type: 'button',
                        class: 'btn primary',
                        disabled: p.busy !== 'idle',
                        onclick: async () => {
                          try {
                            await api(`projects/${encodeURIComponent(p.id)}/deploy`, { method: 'POST', body: {} });
                            showToast(t('deployStarted'), 'ok');
                            load();
                          } catch (err) {
                            showToast(err.message, 'bad');
                          }
                        },
                      },
                      icon('play', 'ico-sm'),
                      !p.autoDeploy || p.autoDeployPaused ? t('applyUpdate') : t('deployNow'),
                    ),
            ),
          );
        }),
      );

      // Recent activity across all projects
      const allRuns = [];
      for (let i = 0; i < projects.length; i += 1) {
        const p = projects[i];
        for (const r of details[i]?.runs || []) {
          allRuns.push({ ...r, projectName: p.name || p.id });
        }
      }
      allRuns.sort((a, b) => new Date(b.startedAt || b.createdAt).getTime() - new Date(a.startedAt || a.createdAt).getTime());
      const topRuns = allRuns.slice(0, 10);
      activityEl.replaceChildren(
        h('div', { class: 'overview-act-head' }, icon('history', 'ico-sm'), t('overviewRecentActivity')),
        topRuns.length
          ? h(
              'div',
              { class: 'overview-act-list' },
              ...topRuns.map((r) => {
                const dur = r.startedAt && r.finishedAt ? Math.max(0, Math.round((new Date(r.finishedAt) - new Date(r.startedAt)) / 1000)) : null;
                return h(
                  'a',
                  { class: 'overview-act-row', href: `#/p/${r.project}/r/${r.id}` },
                  h('span', { class: `pill ${r.status}` }, r.status),
                  h('span', { class: 'badge-mini mono' }, r.projectName),
                  r.kind === 'action'
                    ? h('span', { class: 'badge-mini badge-action' }, icon('zap', 'ico-sm'), t('actionRun'))
                    : r.sha
                      ? h('span', { class: 'mono muted' }, r.sha.slice(0, 7))
                      : null,
                  h(
                    'span',
                    { class: 'overview-act-subj', title: `${r.subject || r.actionLabel || ''}${r.author ? ` · ${r.author}` : ''}` },
                    r.subject || r.actionLabel || r.kind,
                    r.author ? h('span', { class: 'muted' }, ` · ${r.author}`) : null,
                  ),
                  dur != null ? h('span', { class: 'mono muted small' }, fmtSec(dur)) : null,
                  h('span', { class: 'mono muted small', title: fmtDateTime(r.startedAt || r.createdAt) }, fmtRelative(r.startedAt || r.createdAt)),
                );
              }),
            )
          : h('p', { class: 'muted small' }, t('overviewNoActivity')),
      );
    } catch (err) {
      if (err instanceof AuthError) return route();
      hdr.setConnState('reconnecting');
    }
    if (!destroyed) timer = setTimeout(load, 8000);
  }

  load();
  return {
    el: root,
    destroy() {
      destroyed = true;
      clearTimeout(timer);
    },
  };
}

function handleBootFailure() {
  bootFailures += 1;
  const delay = backoffMs(bootFailures);
  const mode = bootFailures >= 2 ? 'offline' : 'reconnecting';
  const nextRetryAt = Date.now() + delay;
  const tick = () => {
    const leftMs = Math.max(0, nextRetryAt - Date.now());
    const sec = Math.ceil(leftMs / 1000);
    const pct = delay > 0 ? Math.round((leftMs / delay) * 100) : 0;
    if (!bootStage || !app.contains(bootStage.el)) {
      bootStage = createWowStage({
        mode,
        title: t('connBootTitle'),
        subtitle: t('connBootSub'),
        attempt: bootFailures,
        retryInSec: sec,
        showSkeleton: false,
        onRetry: () => route(),
      });
      app.replaceChildren(bootStage.el);
    } else {
      bootStage.update({
        mode,
        title: t('connBootTitle'),
        subtitle: t('connBootSub'),
        attempt: bootFailures,
        retryInSec: sec,
        progressPct: pct,
      });
    }
  };
  tick();
  clearInterval(bootCountdown);
  bootCountdown = setInterval(tick, 1000);
  retryTimer = setTimeout(route, delay);
}

async function route() {
  clearTimeout(retryTimer);
  clearInterval(bootCountdown);
  bootCountdown = null;
  view?.destroy();
  view = null;
  clearHeaderTimers();

  let session;
  try {
    session = await api('session');
  } catch {
    handleBootFailure();
    return;
  }
  if (!session.signedIn) {
    bootFailures = 0;
    bootStage = null;
    view = loginView();
    app.replaceChildren(view.el);
    return;
  }

  try {
    meta = await api('meta');
    applyUiConfig(meta.ui);
  } catch {
    handleBootFailure();
    return;
  }
  bootFailures = 0;
  bootStage = null;

  const hash = location.hash.replace(/^#/u, '') || '/';
  const defaultPid = meta.projects?.[0]?.id || 'default';

  let projectId = defaultPid;
  let tab = 'deploy';
  let runId = null;
  let stepIdx = null;
  let unitsTarget = null;

  if (hash === '/settings') {
    tab = 'settings';
  } else if (hash === '/overview') {
    tab = 'overview';
  } else if (hash === '/jobs') {
    tab = 'jobs';
  } else if (hash === '/fleet') {
    tab = 'fleet';
  } else {
    const m = /^\/p\/([a-z0-9-]+)(?:\/(monitor|units|logs)(?:\/([^/]+))?|\/r\/([0-9a-f-]+)(?:\/s\/(\d+))?)?$/u.exec(hash);
    if (m) {
      projectId = m[1];
      if (m[2] === 'logs') {
        tab = 'units';
        if (m[3]) unitsTarget = { kind: 'log', id: decodeURIComponent(m[3]) };
      } else if (m[2]) {
        tab = m[2];
        if (m[2] === 'units' && m[3]) unitsTarget = { kind: 'unit', id: decodeURIComponent(m[3]) };
      }
      if (m[4]) runId = m[4];
      if (m[5] !== undefined) stepIdx = Number(m[5]);
    }
  }

  currentProjectId = projectId;
  currentTab = tab;

  const hdr = buildHeader({ projectId, activeTab: tab, signedIn: session.signedIn });
  if (tab === 'monitor') view = monitorView(projectId, hdr);
  else if (tab === 'overview') view = overviewView(hdr);
  else if (tab === 'units') view = unitsView(projectId, hdr, unitsTarget);
  else if (tab === 'jobs') view = jobsView(hdr);
  else if (tab === 'fleet') view = fleetView(hdr);
  else if (tab === 'settings') view = settingsView(hdr);
  else if (runId && stepIdx !== null) view = stepLogView(projectId, runId, stepIdx, hdr);
  else view = deployView(projectId, runId, hdr);

  app.replaceChildren(hdr.header, view.el);
}

window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    openCommandPalette();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    view?.onKey?.(e);
    return;
  }
  if (cmdBackdrop) return;
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    if (e.key === 'Escape') document.activeElement.blur();
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === '1' && currentProjectId) location.hash = `#/p/${currentProjectId}`;
  else if (e.key === '2' && currentProjectId && meta?.monitorEnabled !== false) location.hash = `#/p/${currentProjectId}/monitor`;
  else if (e.key === '3' && currentProjectId) location.hash = `#/p/${currentProjectId}/units`;
  else if (e.key === '4' && meta?.allowConfigEdit) location.hash = '#/settings';
  else view?.onKey?.(e);
});

window.addEventListener('hashchange', () => {
  if (location.hash === lastHash) return;
  if (guardLeave && !guardLeave()) {
    history.replaceState(null, '', lastHash);
    return;
  }
  lastHash = location.hash;
  route();
});
route();
