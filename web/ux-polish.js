import { fmtSec, t } from './i18n.js';
import { icon } from './icons.js';
import { h, projectState } from './views.js';

const RECENT_KEY = 'deployed.recentCmds';
const SOUND_KEY = 'deployed.soundChime';

/** Case-insensitive subsequence fuzzy match; returns score >= 0 or -1 on no match. */
export function fuzzyMatch(query, text) {
  const q = String(query ?? '').trim().toLowerCase();
  const s = String(text ?? '').toLowerCase();
  if (!q) return 0;
  const direct = s.indexOf(q);
  if (direct !== -1) return 100 - Math.min(50, direct);
  let qi = 0;
  let score = 0;
  let prev = -2;
  for (let i = 0; i < s.length && qi < q.length; i++) {
    if (s[i] === q[qi]) {
      score += i === prev + 1 ? 5 : 1;
      if (i === 0 || /[\s\-_/:]/u.test(s[i - 1])) score += 3;
      prev = i;
      qi += 1;
    }
  }
  return qi === q.length ? score : -1;
}

export function getRecentCmds() {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string').slice(0, 5) : [];
  } catch {
    return [];
  }
}

export function recordRecentCmd(label) {
  if (!label) return;
  try {
    const next = [String(label), ...getRecentCmds().filter((x) => x !== label)].slice(0, 5);
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
}

export function isSoundEnabled() {
  try {
    return localStorage.getItem(SOUND_KEY) === '1';
  } catch {
    return false;
  }
}

export function setSoundEnabled(val) {
  try {
    localStorage.setItem(SOUND_KEY, val ? '1' : '0');
  } catch {
    /* ignore */
  }
}

/** Plays a subtle Web Audio API chime when a deploy finishes (opt-in, zero deps). */
export function playDeployChime(status) {
  if (!isSoundEnabled()) return;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  if (status !== 'success' && status !== 'failed') return;
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const notes = status === 'success' ? [523.25, 659.25] : [440, 329.63];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      const start = ctx.currentTime + i * 0.11;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.06, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.28);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.3);
    });
    setTimeout(() => ctx.close?.().catch(() => {}), 700);
  } catch {
    /* ignore */
  }
}

/** Extracts up to 5 most relevant error lines for the Root-Cause Card. */
export function extractFailureExcerpt(rawLog, steps = []) {
  const text = String(rawLog ?? '');
  if (!text.trim()) return '';
  const lines = text.split(/\r?\n/u).map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);
  if (!lines.length) return '';
  const errRe = /\b(error|err!|failed|failure|exception|traceback|syntaxerror|typeerror|referenceerror|enoent|eacces|eperm|econnrefused|fatal|panic|exit code [1-9]|exited with [1-9])\b/iu;
  const matchIdx = [];
  for (let i = 0; i < lines.length; i++) {
    if (errRe.test(lines[i])) matchIdx.push(i);
  }
  if (matchIdx.length > 0) {
    const pick = new Set();
    const tail = matchIdx.slice(-4);
    for (const idx of tail) {
      if (idx > 0 && pick.size < 5) pick.add(idx - 1);
      if (pick.size < 5) pick.add(idx);
    }
    const last = tail[tail.length - 1];
    if (last + 1 < lines.length && pick.size < 5) pick.add(last + 1);
    return [...pick].sort((a, b) => a - b).slice(0, 5).map((i) => lines[i]).join('\n');
  }
  void steps;
  return lines.slice(-5).join('\n');
}

/** Computes delta vs median total duration of recent successful runs. */
export function computeMedianDelta(totalMs, timings = []) {
  if (!Number.isFinite(totalMs) || totalMs <= 0) return null;
  const vals = (timings ?? [])
    .filter((x) => x && x.ok && Number.isFinite(x.total) && x.total > 0)
    .map((x) => x.total * 1000)
    .sort((a, b) => a - b);
  if (vals.length < 3) return null;
  const medianMs = vals[vals.length >> 1];
  const deltaMs = totalMs - medianMs;
  if (Math.abs(deltaMs) < 1000) return null;
  return { medianMs, deltaMs, faster: deltaMs < 0 };
}

/** Breadcrumb project selector with status dot and dropdown. */
export function createProjectBreadcrumb({ projects = [], currentId = null, activeTab = 'deploy', onNavigate = null }) {
  const cur = projects.find((p) => p.id === currentId) || projects[0];
  if (!cur) return { el: h('span', { class: 'proj-crumb' }), update: () => {} };

  const dotEl = h('i', { class: 'dot muted' });
  const nameEl = h('span', null, cur.name);
  const pop = h('div', { class: 'proj-crumb-pop', role: 'menu', hidden: true });
  const btn = h(
    'button',
    { type: 'button', class: 'proj-crumb-btn', 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
    dotEl,
    nameEl,
    projects.length > 1 ? icon('chevronDown', 'ico-sm') : null,
  );
  const wrap = h('span', { class: 'proj-crumb' }, h('span', { class: 'proj-crumb-sep', 'aria-hidden': 'true' }, '/'), btn, pop);

  let latestStatuses = [];
  const stateClass = (id) => {
    const s = latestStatuses.find((x) => x.id === id);
    const st = s ? projectState(s) : 'idle';
    return st === 'success' ? 'ok' : st === 'failed' ? 'bad' : st === 'running' || st === 'queued' ? 'warn pulse' : 'muted';
  };

  const close = () => { pop.hidden = true; btn.setAttribute('aria-expanded', 'false'); document.removeEventListener('click', onDocClick); document.removeEventListener('keydown', onKey); };
  const onDocClick = (e) => { if (!wrap.contains(e.target)) close(); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const renderMenu = () => {
    pop.replaceChildren(
      ...projects.map((p) => {
        const href = activeTab === 'monitor' ? `#/p/${p.id}/monitor` : activeTab === 'units' ? `#/p/${p.id}/units` : `#/p/${p.id}`;
        return h('a', { href, class: `action-menu-item${p.id === currentId ? ' is-active' : ''}`, role: 'menuitem', onclick: () => { close(); onNavigate?.(p.id); } },
          h('i', { class: `dot ${stateClass(p.id)}` }), h('span', null, p.name), p.id === currentId ? icon('check', 'ico-sm') : null);
      }),
    );
  };
  if (projects.length > 1) {
    btn.onclick = (e) => {
      e.stopPropagation();
      if (pop.hidden) { renderMenu(); pop.hidden = false; btn.setAttribute('aria-expanded', 'true'); document.addEventListener('click', onDocClick); document.addEventListener('keydown', onKey); }
      else close();
    };
  } else btn.disabled = true;
  return {
    el: wrap,
    update(statuses = []) { latestStatuses = Array.isArray(statuses) ? statuses : []; dotEl.className = `dot ${stateClass(cur.id)}`; if (!pop.hidden) renderMenu(); },
  };
}

/** Compact header utility menu housing language, theme, sound, shortcuts, version, and sign out. */
export function createUtilityMenu({ meta, signedIn, getLang, themeIcon, onLang, onTheme, onSelfUpdate, onShortcuts, onSignOut }) {
  const pop = h('div', { class: 'util-menu-pop', role: 'menu', hidden: true });
  const updateDot = h('i', { class: 'util-update-dot', hidden: true });
  const btn = h('button', { type: 'button', class: 'util-menu-btn', title: t('utilMenu'), 'aria-label': t('utilMenu'), 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, icon('moreVertical', 'ico-sm'), updateDot);
  const wrap = h('div', { class: 'util-menu' }, btn, pop);
  let versionLabel = '', hasUpdate = false;
  const close = () => { pop.hidden = true; btn.setAttribute('aria-expanded', 'false'); document.removeEventListener('click', onDocClick); document.removeEventListener('keydown', onKey); };
  const onDocClick = (e) => { if (!wrap.contains(e.target)) close(); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const menuItem = (ico, label, onclick, extra = {}) => h('button', { type: 'button', class: `action-menu-item${extra.danger ? ' is-danger' : ''}`, role: 'menuitem', onclick: () => { if (extra.close !== false) close(); onclick?.(); } },
    ico ? icon(ico, 'ico-sm') : null, h('span', null, label), extra.tail || null);
  const renderPop = () => {
    const soundOn = isSoundEnabled(), curLang = getLang();
    pop.replaceChildren(
      versionLabel ? menuItem('info', hasUpdate ? `${versionLabel} · ↑` : versionLabel, () => meta?.allowWebUpdate && onSelfUpdate?.(), { tail: hasUpdate ? h('i', { class: 'dot ok' }) : null }) : null,
      versionLabel ? h('div', { class: 'util-sep' }) : null,
      menuItem('globe', `${t('language')}: ${curLang.toUpperCase()} → ${curLang === 'ru' ? 'EN' : 'RU'}`, onLang),
      menuItem(themeIcon(), `${t('theme')}: ${document.documentElement.dataset.theme || 'auto'}`, onTheme),
      menuItem(soundOn ? 'volume2' : 'volumeX', soundOn ? t('soundChimeOn') : t('soundChimeOff'), () => { setSoundEnabled(!soundOn); renderPop(); }, { close: false }),
      menuItem('keyboard', t('shortcutsTitle'), onShortcuts),
      signedIn && meta?.authEnabled ? h('div', { class: 'util-sep' }) : null,
      signedIn && meta?.authEnabled ? menuItem('logout', t('signOut'), onSignOut, { danger: true }) : null,
    );
  };
  btn.onclick = (e) => {
    e.stopPropagation();
    if (pop.hidden) { renderPop(); pop.hidden = false; btn.setAttribute('aria-expanded', 'true'); document.addEventListener('click', onDocClick); document.addEventListener('keydown', onKey); }
    else close();
  };
  return {
    el: wrap,
    setVersion({ label = '', updateAvailable = false } = {}) { versionLabel = label; hasUpdate = Boolean(updateAvailable); updateDot.hidden = !hasUpdate; if (!pop.hidden) renderPop(); },
  };
}

/** Accessible keyboard shortcuts reference modal (triggered by `?`). */
export function openShortcutsModal() {
  const existing = document.querySelector('.modal-backdrop.shortcuts-modal');
  if (existing) {
    existing.remove();
    return;
  }
  const close = () => {
    document.removeEventListener('keydown', onKey);
    backdrop.remove();
  };
  const onKey = (e) => {
    if (e.key === 'Escape' || e.key === '?') {
      e.preventDefault();
      close();
    }
  };
  const row = (label, kbd) =>
    h('div', { class: 'shortcut-row' }, h('span', null, label), h('span', { class: 'kbd' }, kbd));
  const backdrop = h(
    'div',
    { class: 'modal-backdrop shortcuts-modal', onclick: (e) => { if (e.target === backdrop) close(); } },
    h(
      'div',
      { class: 'modal', role: 'dialog', 'aria-modal': 'true' },
      h(
        'div',
        { class: 'modal-head' },
        h('strong', { class: 'k-ico' }, icon('keyboard', 'ico-sm'), t('shortcutsTitle')),
        h('button', { type: 'button', class: 'btn ghost icon-only', 'aria-label': t('cancel'), onclick: close }, icon('x', 'ico-sm')),
      ),
      h(
        'div',
        { class: 'modal-body' },
        h(
          'div',
          { class: 'shortcuts-grid' },
          h(
            'div',
            { class: 'shortcuts-group' },
            h('h4', null, t('shortcutNav')),
            row(t('shortcutCmdPalette'), 'Ctrl+K'),
            row(t('tabDeploy'), '1'),
            row(t('tabMonitor'), '2'),
            row(t('tabUnits'), '3'),
            row(t('tabSettings'), '4'),
          ),
          h(
            'div',
            { class: 'shortcuts-group' },
            h('h4', null, t('shortcutActions')),
            row(t('shortcutSearchLog'), '/'),
            row(t('shortcutToggleCharts'), '['),
            row(t('shortcutHelp'), '?'),
            row(t('cancel'), 'Esc'),
          ),
        ),
        h('p', { class: 'muted small' }, t('shortcutsHint')),
      ),
    ),
  );
  document.addEventListener('keydown', onKey);
  document.body.append(backdrop);
}

/** Root-Cause card rendered at the top of a failed deploy view. */
export function renderRootCauseCard(run, excerpt, { onRetry, onRetryFromStep, onCopyError, onRollback } = {}) {
  if (!run || run.status !== 'failed') return null;
  const failedIdx = (run.steps ?? []).findIndex((s) => s.status === 'failed');
  const failedStep = failedIdx >= 0 ? run.steps[failedIdx] : null;
  return h(
    'section',
    { class: 'root-cause-card', role: 'alert' },
    h(
      'div',
      { class: 'rc-head' },
      h('span', { class: 'rc-title' }, icon('alertTriangle', 'ico-sm'), t('rootCauseTitle')),
      h(
        'div',
        { class: 'rc-actions' },
        onCopyError ? h('button', { type: 'button', class: 'btn ghost', onclick: onCopyError }, icon('copy', 'ico-sm'), t('copyErrorAi')) : null,
        onRollback ? h('button', { type: 'button', class: 'btn ghost', onclick: onRollback }, icon('rotateCcw', 'ico-sm'), t('rollBack')) : null,
        failedStep && failedIdx > 0 && onRetryFromStep
          ? h('button', { type: 'button', class: 'btn', onclick: () => onRetryFromStep(failedIdx, failedStep) }, icon('play', 'ico-sm'), t('retryFromStep', failedStep.key ? t(`steps.${failedStep.key}`) : failedStep.name))
          : null,
        onRetry ? h('button', { type: 'button', class: 'btn primary', onclick: onRetry }, icon('refresh', 'ico-sm'), t('retryDeploy')) : null,
      ),
    ),
    excerpt ? h('pre', { class: 'rc-pre' }, excerpt) : h('div', { class: 'muted small' }, run.note || t('rootCauseHint')),
  );
}

/** Compact status card rendered above the Units log viewer. */
export function renderUnitStatusCard(unitItem, st, { controlsEl = null } = {}) {
  if (!unitItem || unitItem.kind !== 'unit' || !st || st.error) return null;
  const cls = st.sub === 'auto-restart' || st.active === 'failed' ? 'bad' : st.active === 'active' ? 'ok' : 'muted';
  const memMb = Number.isFinite(st.memoryBytes) && st.memoryBytes > 0 ? `${(st.memoryBytes / (1024 * 1024)).toFixed(1)} MB` : '—';
  const stat = (lbl, val) => h('div', { class: 'unit-stat' }, h('span', null, lbl), h('span', { class: 'unit-stat-val' }, val));
  return h(
    'section',
    { class: 'unit-status-card' },
    h(
      'div',
      { class: 'unit-card-left' },
      h('span', { class: `pill ${cls}` }, `${st.active || '?'}/${st.sub || '?'}`),
      h('strong', null, unitItem.unit || unitItem.label),
      h(
        'div',
        { class: 'unit-stats' },
        stat(t('unitPid'), st.pid ? String(st.pid) : '—'),
        stat(t('unitUptime'), st.uptime != null ? fmtSec(st.uptime) : '—'),
        stat(t('unitRestarts'), st.restarts != null ? String(st.restarts) : '0'),
        stat(t('unitMemory'), memMb),
      ),
    ),
    controlsEl,
  );
}

/** Highlights monitor strip buckets overlapping a clicked incident window. */
export function highlightMonitorIncident(monRoot, inc, rowEl) {
  if (!monRoot || !rowEl) return;
  const already = rowEl.classList.contains('inc-active');
  monRoot.querySelectorAll('.inc-row.inc-active').forEach((el) => el.classList.remove('inc-active'));
  monRoot.querySelectorAll('.strip').forEach((el) => el.classList.remove('has-inc-filter'));
  monRoot.querySelectorAll('.strip g.inc-highlight').forEach((el) => el.classList.remove('inc-highlight'));
  if (already || !inc) return;
  const start = Number(inc.start);
  const end = Number.isFinite(Number(inc.end)) ? Number(inc.end) : start + Number(inc.dur || 60);
  if (!Number.isFinite(start)) return;
  rowEl.classList.add('inc-active');
  monRoot.querySelectorAll('.strip').forEach((svg) => {
    let any = false;
    svg.querySelectorAll('g[data-t0][data-t1]').forEach((g) => {
      const t0 = Number(g.getAttribute('data-t0'));
      const t1 = Number(g.getAttribute('data-t1'));
      if (t1 >= start && t0 <= end) {
        g.classList.add('inc-highlight');
        any = true;
      }
    });
    if (any) svg.classList.add('has-inc-filter');
  });
}
