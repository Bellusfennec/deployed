import { renderCharts } from './charts.js';
import { fmtDateTime, fmtNowTime, fmtRelative, fmtSec, fmtTime, getLang, setLang, setTimezone, t } from './i18n.js';
import { icon } from './icons.js';
import { analyzeRunLog, computeRunProgress } from './log-analysis.js';
import { createWowStage, renderMonitor } from './monitor.js';
import { createScanProgressBar } from './monitor-ux.js';
import { initModals, openDeployRefModal, openDiskModal, openEnvEditorModal, openNginxSnippetModal, openSelfUpdateModal } from './modals.js';
import { settingsView } from './settings.js';
import { createActionMenu, describeCron, openConfirmModal, renderEmptyPanelView } from './ux-helpers.js';
import {
  computeMedianDelta,
  createProjectBreadcrumb,
  createUtilityMenu,
  extractFailureExcerpt,
  fuzzyMatch,
  getRecentCmds,
  openShortcutsModal,
  playDeployChime,
  recordRecentCmd,
  renderRootCauseCard,
  renderUnitStatusCard,
} from './ux-polish.js';
import {
  archiveRunBanner,
  commitDiffCard,
  confirmButton,
  deployProgressCard,
  deploySummaryCard,
  ensureChartTooltip,
  h,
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
initModals({ api });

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
  const buildPaletteList = (rawQ) => {
    const q = rawQ.trim();
    if (!q) {
      const recents = getRecentCmds();
      const recentSet = new Set(recents);
      const top = recents.map((lbl) => actions.find((a) => a.label === lbl)).filter(Boolean).map((a) => ({ ...a, cat: t('cmdRecent') }));
      return [...top, ...actions.filter((a) => !recentSet.has(a.label))];
    }
    return actions.map((a) => ({ a, score: fuzzyMatch(q, `${a.label} ${a.cat}`) })).filter((x) => x.score >= 0).sort((x, y) => y.score - x.score).map((x) => x.a);
  };
  let filtered = buildPaletteList('');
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
    recordRecentCmd(item.label);
    closeCommandPalette();
    try {
      await item.run();
    } catch (err) {
      showToast(err.message, 'bad');
    }
  }

  input.addEventListener('input', () => { confirmItem = null; filtered = buildPaletteList(input.value); activeIdx = 0; renderList(); });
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
  const verEl = h('button', { class: 'ver-chip', type: 'button', title: t('verChipTip'), onclick: () => { if (meta?.allowWebUpdate) openSelfUpdateModal(); } });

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
    projects.length > 1 ? h('a', { href: '#/overview', class: activeTab === 'overview' ? 'active' : '' }, icon('layout', 'ico-sm'), t('tabOverview')) : null,
    projects.length > 0 ? h('a', { href: `#/p/${projectId}`, class: activeTab === 'deploy' ? 'active' : '' }, icon('rocket', 'ico-sm'), t('tabDeploy')) : null,
    projects.length > 0 && meta?.monitorEnabled !== false ? monTab : null,
    projects.length > 0 ? h('a', { href: `#/p/${projectId}/units`, class: activeTab === 'units' ? 'active' : '' }, icon('terminal', 'ico-sm'), t('tabUnits')) : null,
    meta?.jobsCount > 0 ? h('a', { href: '#/jobs', class: activeTab === 'jobs' ? 'active' : '' }, icon('clock', 'ico-sm'), t('tabJobs')) : null,
    meta?.fleetEnabled ? h('a', { href: '#/fleet', class: activeTab === 'fleet' ? 'active' : '' }, icon('server', 'ico-sm'), t('tabFleet')) : null,
    meta?.allowConfigEdit ? h('a', { href: '#/settings', class: activeTab === 'settings' ? 'active' : '' }, icon('sliders', 'ico-sm'), t('tabSettings')) : null,
  );

  const svcChipEl = h('a', { class: 'svc-chip', href: `#/p/${projectId}/units`, title: t('svcChipTip'), hidden: projects.length === 0 });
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

  const isMac = /Mac|iPhone|iPad/iu.test(navigator.platform || navigator.userAgent);
  const cmdLabel = isMac ? '⌘K' : 'Ctrl+K';
  const cmdBtn = h(
    'button',
    { class: 'btn ghost', type: 'button', title: cmdLabel, onclick: openCommandPalette },
    icon('search', 'ico-sm'),
    h('span', { class: 'kbd' }, cmdLabel),
  );

  const crumb = createProjectBreadcrumb({ projects, currentId: projectId, activeTab });
  const utilMenu = createUtilityMenu({
    meta,
    signedIn,
    getLang,
    themeIcon: themeIconName,
    onLang: () => { setLang(getLang() === 'ru' ? 'en' : 'ru'); route(); },
    onTheme: () => cycleTheme(),
    onShortcuts: () => openShortcutsModal(),
    onSignOut: async () => { await api('logout', { method: 'POST' }).catch(() => {}); route(); },
  });
  const header = h(
    'header',
    { class: 'top' },
    h('a', { class: 'brand', href: `#/p/${projectId}` }, icon('brand', 'ico-brand'), meta?.ui?.title || 'deployed'),
    verEl,
    projects.length > 0 ? crumb.el : null,
    tabs,
    svcChipEl,
    h('div', { class: 'hdr-right' }, cmdBtn, tsEl, utilMenu.el),
  );

  async function refreshVersion() {
    try {
      const m = await api('meta');
      meta = m;
      const v = m.version;
      if (!v) return;
      const d = v.disk || {};
      const r = v.running || {};
      const curVer = d.version || r.version;
      const remote = v.remote;
      verEl.classList.toggle('is-interactive', Boolean(m.allowWebUpdate));
      verEl.disabled = !m.allowWebUpdate;
      verEl.replaceChildren(document.createTextNode(`v${curVer}`));
      if (v.stale) {
        verEl.append(' ', h('span', { class: 'ver-update-hint is-stale' }, t('notRestarted')));
      } else if (m.allowWebUpdate && remote?.available && remote.latest?.version) {
        verEl.append(
          ' ',
          h(
            'span',
            { class: 'ver-update-hint' },
            h('i', { class: 'dot ok' }),
            `↑ v${remote.latest.version}`,
          ),
        );
      }
      if (m.allowWebUpdate && remote?.available && remote.latest?.version) {
        verEl.title = t('selfUpdateHintTooltip', `v${curVer}`, `v${remote.latest.version}`, remote.behind);
      } else {
        verEl.title = `disk: v${d.version} ${d.hash}\nrunning: v${r.version} ${r.hash} (pid ${r.pid}, ${fmtDateTime(r.started)})${m.allowWebUpdate ? `\n${t('selfUpdateClickToCheck')}` : ''}`;
      }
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

  const renderSvcChipState = (s, unitName) => {
    if (!unitName) { svcChipEl.hidden = true; return; }
    svcChipEl.hidden = false;
    svcChipEl.href = `#/p/${projectId}/units/${encodeURIComponent(unitName.replace(/\.service$/u, ''))}`;
    if (!s || s.error === 'systemctl unavailable') { svcChipEl.hidden = true; return; }
    if (s.error) { svcChipEl.replaceChildren(h('i', { class: 'dot muted' }), `${unitName}: ?`); svcChipEl.title = s.error; return; }
    const loop = s.sub === 'auto-restart' || s.active === 'failed', up = s.active === 'active' && s.sub === 'running';
    const cls = loop ? 'bad pulse' : up ? 'ok' : 'muted';
    const text = loop ? (s.active === 'failed' ? t('svcFailed') : t('svcCrashLoop')) + (s.restarts ? ` · ${s.restarts}x` : '') : up ? t('svcRunning') + (s.uptime != null ? ` · ${fmtSec(s.uptime)}` : '') : s.active === 'activating' ? t('svcStarting') : s.active === 'inactive' ? t('svcStopped') : s.active || '?';
    svcChipEl.replaceChildren(h('i', { class: `dot ${cls}` }), h('span', { class: cls.split(' ')[0] }, `${unitName}: ${text}`));
    svcChipEl.title = `${s.active} / ${s.sub}` + (s.restarts != null ? ` · NRestarts=${s.restarts}` : '');
  };
  async function refreshSvcChip() {
    const proj = (meta?.projects ?? []).find((p) => p.id === projectId);
    if (!proj?.primaryUnit) { svcChipEl.hidden = true; return; }
    try { renderSvcChipState(await api(`units/${encodeURIComponent(proj.primaryUnit)}/status?project=${encodeURIComponent(projectId)}`), proj.primaryUnit); }
    catch { /* ignore */ }
  }

  const applyHeaderSnapshot = (snap) => {
    if (Array.isArray(snap.projects)) {
      latestProjectStatuses = snap.projects;
      renderProjectsSwitcher(snap.projects);
      crumb.update(snap.projects);
    }
    if (snap.monitor && meta?.monitorEnabled !== false) {
      const s = snap.monitor;
      const cls = s.level === 'ok' ? 'ok' : s.level === 'warn' ? 'warn' : s.level === 'bad' ? 'bad pulse' : 'muted';
      let monTxt = s.text || t('tabMonitor');
      if (monTxt === 'monitor off') monTxt = t('monOff');
      else if (monTxt === 'monitor…') monTxt = `${t('tabMonitor')}…`;
      else if (monTxt === 'monitor') monTxt = t('tabMonitor');
      else if (monTxt.startsWith('monitor (')) monTxt = `${t('tabMonitor')} ${monTxt.slice('monitor '.length)}`;
      monTab.replaceChildren(h('i', { class: `dot ${cls}` }), icon('activity', 'ico-sm'), monTxt);
      monTab.title = s.title || '';
      setLiveStatusVisual({ level: s.level });
    }
    if (snap.unit) renderSvcChipState(snap.unit, snap.unit.name);
    if (snap.version) refreshVersion();
  };
  let statusEs = null;
  let sseFails = 0;
  const startFallbackPoll = () => {
    if (headerTimers.length) return;
    refreshVersion(); refreshProjects(); refreshMonChip(); refreshSvcChip();
    headerTimers.push(setInterval(refreshVersion, 15000), setInterval(refreshProjects, 5000), setInterval(refreshMonChip, 15000), setInterval(refreshSvcChip, 5000));
  };
  if (typeof EventSource !== 'undefined') {
    statusEs = new EventSource(`api/events?project=${encodeURIComponent(projectId)}`, { withCredentials: true });
    statusEs.addEventListener('status', (ev) => {
      sseFails = 0;
      try { applyHeaderSnapshot(JSON.parse(ev.data)); } catch { /* ignore */ }
    });
    statusEs.addEventListener('error', () => {
      sseFails += 1;
      if (sseFails >= 3 && statusEs) {
        statusEs.close();
        statusEs = null;
        startFallbackPoll();
      }
    });
    headerCleanups.push(() => { statusEs?.close(); statusEs = null; });
  } else {
    startFallbackPoll();
  }
  refreshVersion();
  refreshSvcChip();

  function applyConnVisual(state, retryInSec = null) {
    connState = state;
    tsEl.className = `conn-pill is-${state}`;
    connBeacon.hidden = state === 'reconnecting' || state === 'offline';
    connEq.hidden = state !== 'reconnecting';
    connIco.hidden = state !== 'offline';
    tsEl.title = state === 'reconnecting' || state === 'offline' ? t('connRetryNow') : '';
    if (state === 'online') {
      connLabel.textContent = t('liveStatus');
      tsEl.title = `${t('updatedAt')} ${fmtNowTime()}`;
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
  const chartsToggleBtn = h('button', { type: 'button', class: 'btn ghost icon-only', title: t('collapseCharts') }, icon('panelRightClose', 'ico-sm'));
  const chartsDetails = h(
    'details',
    { id: 'cd' },
    h('summary', { class: 'k-ico' }, icon('barChart', 'ico-sm'), t('charts'), chartsToggleBtn),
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

  const rootCauseSlot = h('div');
  const chartsCollapsedBar = h('div', { class: 'charts-collapsed-bar', hidden: true });
  const updateCollapsedChartsBar = () => {
    if (chartsCollapsedBar.hidden) return;
    const okN = latestTimings.filter((x) => x.ok).length;
    const pct = latestTimings.length ? `${Math.round((okN / latestTimings.length) * 100)}%` : '—';
    const expandBtn = h('button', { type: 'button', class: 'btn ghost', onclick: (e) => { e.preventDefault(); e.stopPropagation(); toggleChartsCollapsed(); } }, icon('panelRightOpen', 'ico-sm'), t('expandCharts'));
    chartsCollapsedBar.replaceChildren(h('span', { class: 'muted' }, `${t('charts')}: ${pct} (${okN}/${latestTimings.length})`), expandBtn);
  };
  const toggleChartsCollapsed = () => {
    const next = !grid.classList.contains('is-charts-collapsed');
    grid.classList.toggle('is-charts-collapsed', next);
    chartsDetails.hidden = next;
    chartsSplitter.hidden = next || !chartsDetails.open;
    chartsCollapsedBar.hidden = !next;
    storeSet('deployed.chartsCollapsed', next ? '1' : '0');
    chartsToggleBtn.title = next ? t('expandCharts') : t('collapseCharts');
    chartsToggleBtn.replaceChildren(icon(next ? 'panelRightOpen' : 'panelRightClose', 'ico-sm'));
    updateCollapsedChartsBar();
  };
  chartsToggleBtn.onclick = (e) => { e.preventDefault(); e.stopPropagation(); toggleChartsCollapsed(); };
  if (storeGet('deployed.chartsCollapsed') === '1') setTimeout(() => { if (!destroyed) toggleChartsCollapsed(); }, 0);
  const deployMain = h('div', { class: 'deploy-main' }, subnav, actionsBarSlot, maintSlot, pendingSlot, archiveSlot, summarySlot, rootCauseSlot, chartsCollapsedBar, pipeSlot, logView.el);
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
      rootCauseSlot.replaceChildren();
      return;
    }
    renderArchiveBanner(run);
    const finished = ['success', 'failed', 'cancelled'].includes(run.status);
    if (!finished) {
      rootCauseSlot.replaceChildren();
      summarySlot.replaceChildren(deployProgressCard(run, latestTimings, { repo: latest?.repo }) || '');
      return;
    }
    const analysis = analyzeRunLog(shownLogText, run.steps);
    const retryRun = () => { routeRunId = null; history.replaceState(null, '', `#/p/${projectId}`); act(`projects/${projectId}/deploy`, {}, t('deployStarted')); };
    const retryStep = (idx) => { routeRunId = null; history.replaceState(null, '', `#/p/${projectId}`); act(`projects/${projectId}/deploy`, { fromStep: idx }, t('deployStarted')); };
    const copyErrorAi = () => {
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
    };
    const summaryEl = deploySummaryCard(run, analysis, {
      repo: latest?.repo,
      onRetry: retryRun,
      onRetryFromStep: retryStep,
      onShowDiff: run.diff
        ? () => toggleDrawer('diff', async () => drawerBody.replaceChildren(commitDiffCard(run.diff, { repo: latest?.repo })), { title: run.sha?.slice(0, 7) || t('commit') })
        : null,
      onJumpToError: () => logView.jumpToError(),
      onCopyError: copyErrorAi,
    });
    if (summaryEl && run.status === 'success') {
      const totalMs = run.startedAt && run.finishedAt ? new Date(run.finishedAt) - new Date(run.startedAt) : null;
      const md = computeMedianDelta(totalMs, latestTimings);
      const chipsWrap = summaryEl.querySelector('.deploy-summary-chips');
      if (chipsWrap && md) {
        chipsWrap.append(h('span', { class: `summary-chip${md.faster ? ' triumph-delta' : ''}` }, t(md.faster ? 'triumphFaster' : 'triumphSlower', fmtSec(Math.abs(md.deltaMs) / 1000))));
      }
      if (chipsWrap && latest?.health?.url) {
        chipsWrap.append(h('a', { class: 'summary-chip clickable', href: latest.health.url, target: '_blank', rel: 'noopener noreferrer' }, icon('externalLink', 'ico-sm'), t('openSite')));
      }
    }
    summarySlot.replaceChildren(summaryEl || '');
    rootCauseSlot.replaceChildren(
      run.status === 'failed'
        ? (renderRootCauseCard(run, extractFailureExcerpt(shownLogText, run.steps), { onRetry: retryRun, onRetryFromStep: retryStep, onCopyError: copyErrorAi, onRollback: latest?.strategy === 'releases' ? () => openDrawerRef.releases?.() : null }) || '')
        : '',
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
            playDeployChime(r.status);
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
    if (!L) {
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
      updateCollapsedChartsBar();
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
        { class: 'mode-switch', role: 'group', 'aria-label': t('projAutoDeploy'), title: t('tipAutoMode') },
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
        ? h('button', { class: 'btn danger', type: 'button', onclick: async () => { if (await openConfirmModal({ title: t('confirmCancelDeployTitle'), consequence: t('confirmCancelDeployDesc'), danger: true })) act(`projects/${projectId}/cancel`, undefined, t('deployCancelled')); } }, icon('square', 'ico-sm'), t('cancel'))
        : null;
      const cmdRollback = !busy && p.strategy === 'command' && p.canRollback
        ? h('button', { class: 'btn', type: 'button', onclick: async () => { if (await openConfirmModal({ title: t('confirmRollbackTitle', p.previousSha?.slice(0, 7) || t('rollBack')), consequence: t('confirmRollbackDesc'), danger: true })) act(`projects/${projectId}/rollback`, {}, t('rollbackStarted')); } }, icon('history', 'ico-sm'), t('rollBack'))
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
                              onRollback: async (r) => { if (await openConfirmModal({ title: t('confirmRollbackTitle', r.sha?.slice(0, 7) || r.releaseId), consequence: t('confirmRollbackDesc'), danger: true })) act(`projects/${projectId}/rollback`, { release: r.releaseId }, t('rollbackStarted')); },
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
      const moreMenu = createActionMenu(t('moreActions'), [
        !busy ? { label: t('deployRef'), ico: 'tag', title: t('deployRefTitle'), onClick: () => openDeployRefModal(projectId, (ref) => { routeRunId = null; act(`projects/${projectId}/deploy`, { ref }, `${t('deployStarted')} (${ref})`); }) } : null,
        !busy && (p.plannedSteps?.length ?? 0) > 1 ? { label: t('customDeploy'), ico: 'sliders', onClick: openCustomDeployDrawer } : null,
        { label: t('daemonLog'), ico: 'scroll', onClick: openDaemonDrawer },
        maint.enabled ? { label: t('maintNginxBtn'), ico: 'code', onClick: () => openNginxSnippetModal(projectId) } : null,
      ]);
      const sep = () => h('span', { class: 'nav-sep', 'aria-hidden': 'true' });
      navActions.replaceChildren(
        ...[deployBtn, cancelBtn, modeSwitch, sep(), histBtn, relBtn, envBtn, maintBtn, cmdRollback, sep(), moreMenu, notifyBtn].filter(Boolean),
      );
      if (!p.lastRun && !shownRun && !busy) {
        summarySlot.replaceChildren(
          h('div', { class: 'first-deploy-card' },
            h('span', { class: 'k-ico' }, icon('rocket', 'ico-sm'), t('firstDeployReady', p.branch || 'main', p.strategy || 'command', p.plannedSteps?.length || 0)),
            h('button', { type: 'button', class: 'btn primary', onclick: () => act(`projects/${projectId}/deploy`, {}, t('deployStarted')) }, icon('play', 'ico-sm'), t('deployNow')),
          ),
        );
      }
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
      } else if (e.key === '[') {
        e.preventDefault();
        toggleChartsCollapsed();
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
  const scanSlot = h('span', { class: 'scan-slot', style: 'margin-left:auto' });
  let scanBar = null;
  const ctrl = h('div', { class: 'mon-ctrl' }, rngBox, stripBox, vitalBox, deployToggleBtn, recheckBtn, scanSlot);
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
      scanBar?.destroy();
      scanBar = createScanProgressBar(data.interval, Date.now());
      scanSlot.replaceChildren(scanBar.el);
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
      scanBar?.destroy();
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
  const unitCardSlot = h('div');
  const root = h('main', null, msgEl, bar, unitCardSlot, logView.el);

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
  const unitCardSlot = h('div');
  const root = h('main', null, msgEl, bar, unitCardSlot, logView.el);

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
        statusEl.hidden = true;
        renderControls(st);
        unitCardSlot.replaceChildren(renderUnitStatusCard(selected, st, { controlsEl }) || '');
        logView.setText(j.text || '');
      } else {
        unitCardSlot.replaceChildren();
        statusEl.hidden = false;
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

  function renderControls(unitState = null) {
    controlsEl.replaceChildren();
    if (!selected || selected.kind !== 'unit' || !selected.allowControl) return;
    const isActive = unitState?.active === 'active';
    const isStopped = unitState?.active === 'inactive' || unitState?.active === 'dead';
    for (const action of ['start', 'stop', 'restart']) {
      const disabled = (action === 'start' && isActive) || (action === 'stop' && isStopped);
      const btn = h('button', {
        type: 'button', class: `btn${action === 'stop' ? ' danger' : ''}`, disabled,
        onclick: async () => {
          if (action !== 'start') {
            const ok = await openConfirmModal({ title: t(action === 'stop' ? 'confirmUnitStopTitle' : 'confirmUnitRestartTitle', selected.unit), consequence: t(action === 'stop' ? 'confirmUnitStopDesc' : 'confirmUnitRestartDesc'), danger: action === 'stop' });
            if (!ok) return;
          }
          msgEl.hidden = true;
          const lbl = btn.textContent; btn.disabled = true; btn.replaceChildren(icon('refresh', 'ico-sm spin'), lbl);
          try { await api(`units/${encodeURIComponent(selected.id)}/control?project=${encodeURIComponent(projectId)}`, { method: 'POST', body: { action } }); showToast(`${selected.label}: ${action}`, 'ok'); await refreshContent(); }
          catch (err) { showToast(err.message, 'bad'); msgEl.textContent = err.message; msgEl.hidden = false; }
          finally { if (btn.isConnected) { btn.disabled = false; btn.textContent = lbl; } }
        },
      }, t(`unit${action[0].toUpperCase()}${action.slice(1)}`));
      controlsEl.append(btn);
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
        root.replaceChildren(msgEl, h('div', { class: 'empty-panel-card' }, h('h2', null, t('unitsEmptyTitle')), h('p', { class: 'muted' }, t('unitsEmptyHint')), meta?.allowConfigEdit ? h('a', { class: 'btn primary', href: '#/settings' }, icon('sliders', 'ico-sm'), t('unitsOpenSettings')) : null));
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


let retryTimer = null;
let bootCountdown = null;
let bootFailures = 0;
let bootStage = null;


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
          ? h('button', { type: 'button', class: 'btn danger', onclick: async (e) => { e.stopPropagation(); if (!(await openConfirmModal({ title: t('confirmCancelJobTitle'), consequence: t('confirmCancelJobDesc'), danger: true }))) return; await api(`jobs/${encodeURIComponent(j.id)}/cancel`, { method: 'POST' }); load(); } }, icon('square', 'ico-sm'), t('jobCancel'))
          : h('button', { type: 'button', class: 'btn primary', onclick: async (e) => { e.stopPropagation(); if (!(await openConfirmModal({ title: t('confirmJobRunTitle', j.name), consequence: t('confirmJobRunDesc') }))) return; try { const res = await api(`jobs/${encodeURIComponent(j.id)}/run`, { method: 'POST' }); showToast(t('jobStarted', j.name), 'ok'); selectedRunId = res.runId; await load(); await openJob(j.id); } catch (err) { showToast(err.message, 'bad'); } } }, icon('play', 'ico-sm'), t('jobRunNow'));
        const cronHuman = describeCron(j.schedule, getLang());
        return h(
          'div', { class: `job-card${selectedJobId === j.id ? ' selected' : ''}`, onclick: () => openJob(j.id) },
          h('div', { class: 'job-card-head' }, h('span', { class: 'k-ico' }, h('i', { class: `dot ${dotCls}` }), h('strong', null, j.name)), h('span', { class: 'badge-mini mono', title: cronHuman || j.schedule }, cronHuman ? `${j.schedule} · ${cronHuman}` : j.schedule)),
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
  const hasProjects = (meta.projects?.length ?? 0) > 0;
  if (!hasProjects && !['settings', 'jobs', 'fleet'].includes(tab)) {
    view = { el: renderEmptyPanelView({ allowConfigEdit: Boolean(meta.allowConfigEdit), onAddProject: () => { location.hash = '#/settings'; } }) };
  } else if (tab === 'monitor') view = monitorView(projectId, hdr);
  else if (tab === 'overview') view = overviewView(hdr);
  else if (tab === 'units') view = unitsView(projectId, hdr, unitsTarget);
  else if (tab === 'jobs') view = jobsView(hdr);
  else if (tab === 'fleet') view = fleetView(hdr);
  else if (tab === 'settings') view = settingsView(hdr, { api, getMeta: () => meta, setMeta: (m) => { meta = m; }, applyUiConfig, setTimezone, setGuardLeave: (fn) => { guardLeave = fn; } });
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
  if (e.key === '?') { e.preventDefault(); openShortcutsModal(); }
  else if (e.key === '1' && currentProjectId) location.hash = `#/p/${currentProjectId}`;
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
