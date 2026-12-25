import { duration, fmtDayKey, fmtSec, relativeTime, t } from './i18n.js';
import { icon } from './icons.js';
import { analyzeRunLog, classifyLogLine, computeDowntimeMs, computeRunProgress } from './log-analysis.js';

/** Builds an element; text always goes in as text, never as markup. */
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

export const stepName = (step) => (step.key ? t(`steps.${step.key}`) : step.name);

export function pill(status) {
  return h('span', { class: `pill ${status}` }, t(status));
}

export function projectState(p) {
  if (p.busy !== 'idle') return p.busy;
  return p.lastRun && p.lastRun.status !== 'running' ? p.lastRun.status : 'idle';
}

export function repoCommitUrl(repo, sha) {
  if (!repo || !sha) return null;
  const m = /^(?:https?:\/\/(?:[^@/]+@)?|git@|ssh:\/\/git@)([^/:]+)[/:](.+?)(?:\.git)?\/?$/u.exec(String(repo).trim());
  if (!m) return null;
  const [, host, path] = m;
  if (host === 'github.com') return `https://github.com/${path}/commit/${sha}`;
  if (/gitlab/iu.test(host)) return `https://${host}/${path}/-/commit/${sha}`;
  if (host === 'bitbucket.org') return `https://bitbucket.org/${path}/commits/${sha}`;
  return null;
}

export function shaLink(sha, url) {
  if (!sha) return null;
  if (url) {
    return h('a', { class: 'sha', href: url, target: '_blank', rel: 'noopener noreferrer', onclick: (e) => e.stopPropagation() }, sha.slice(0, 7));
  }
  return h(
    'button',
    {
      type: 'button',
      class: 'sha sha-copy',
      title: t('copySha'),
      onclick: (e) => {
        e.stopPropagation();
        navigator.clipboard?.writeText(sha).then(() => showToast(t('copied'), 'ok')).catch(() => {});
      },
    },
    sha.slice(0, 7),
  );
}

let tooltipInit = false;
export function ensureChartTooltip() {
  if (tooltipInit) return;
  tooltipInit = true;
  const tip = h('div', { class: 'chart-tip', hidden: true, 'aria-hidden': 'true' });
  document.body.append(tip);
  let lastEl = null, touchEl = null, lastPtr = 'mouse';
  const hide = () => { lastEl = touchEl = null; tip.hidden = true; };
  const showTip = (el, x, y) => {
    const text = el.getAttribute('data-tip');
    if (!text) return hide();
    if (el !== lastEl) { lastEl = el; tip.textContent = text; }
    tip.hidden = false;
    const w = tip.offsetWidth || 160, hh = tip.offsetHeight || 28;
    tip.style.left = `${x + 12 + w + 8 > window.innerWidth ? Math.max(8, x - w - 12) : x + 12}px`;
    tip.style.top = `${y + 12 + hh + 8 > window.innerHeight ? Math.max(8, y - hh - 12) : y + 12}px`;
  };
  document.addEventListener('pointerdown', (e) => { lastPtr = e.pointerType || 'mouse'; }, { passive: true });
  document.addEventListener('pointermove', (e) => { if (e.pointerType === 'touch') return; const el = e.target?.closest?.('[data-tip]'); if (!el) return lastEl && hide(); showTip(el, e.clientX, e.clientY); }, { passive: true });
  document.addEventListener('click', (e) => { if (lastPtr !== 'touch') return; const el = e.target?.closest?.('[data-tip]'); if (!el) return touchEl && hide(); if (el === touchEl) return hide(); touchEl = el; const r = el.getBoundingClientRect(); showTip(el, r.left + r.width / 2, r.top); }, { passive: true });
  document.addEventListener('pointerleave', hide, { passive: true });
  window.addEventListener('scroll', hide, { passive: true, capture: true });
}

export function helpTip(text, { below = false } = {}) {
  return h(
    'span',
    { class: `help-tip${below ? ' below' : ''}`, tabindex: '0', role: 'note', 'aria-label': text },
    icon('helpCircle', 'ico-help'),
    h('span', { class: 'help-pop' }, text),
  );
}

export function confirmButton({ label, question, yes, no, onConfirm, key, danger = false, primary = false, ico = null, cls = '' }) {
  const holder = h('span', { class: 'confirm' });
  let timer = null;
  let busy = false;

  const cleanup = () => {
    clearTimeout(timer);
    timer = null;
    document.removeEventListener('pointerdown', onOutside, true);
    document.removeEventListener('keydown', onKey, true);
  };

  const reset = (refocus = true) => {
    cleanup();
    busy = false;
    holder.replaceChildren(start);
    if (refocus && holder.isConnected) start.focus();
  };

  const onOutside = (e) => {
    if (!busy && !holder.contains(e.target)) reset(false);
  };
  const onKey = (e) => {
    if (!busy && e.key === 'Escape') {
      e.stopPropagation();
      reset(true);
    }
  };

  const start = h(
    'button',
    {
      class: `btn${primary ? ' primary' : ''}${danger ? ' danger' : ''}${cls ? ` ${cls}` : ''}`,
      type: 'button',
      'data-key': key,
      onclick: () => {
        const yesButton = h(
          'button',
          {
            class: 'btn primary',
            type: 'button',
            onclick: async () => {
              if (busy) return;
              busy = true;
              cleanup();
              yesButton.disabled = true;
              noButton.disabled = true;
              yesButton.replaceChildren(icon('refresh', 'ico-sm spin'), yes);
              try {
                await onConfirm();
              } finally {
                reset(false);
              }
            },
          },
          yes,
        );
        const noButton = h('button', { class: 'btn ghost', type: 'button', onclick: () => reset(true) }, no);
        holder.replaceChildren(
          h('span', { class: 'small' }, question),
          yesButton,
          noButton,
        );
        yesButton.focus();
        timer = setTimeout(() => {
          if (!busy) reset(false);
        }, 5000);
        document.addEventListener('pointerdown', onOutside, true);
        document.addEventListener('keydown', onKey, true);
      },
    },
    ico ? icon(ico, 'ico-sm') : null,
    label,
  );
  holder.append(start);
  return holder;
}

async function copyTextToClipboard(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fallback below for non-HTTPS contexts */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export function showToast(message, level = 'info') {
  let stack = document.querySelector('.toast-stack');
  if (!stack) {
    stack = document.createElement('div');
    stack.className = 'toast-stack';
    document.body.append(stack);
  }
  const text = String(message ?? '');
  const isError = level === 'bad' || level === 'error';
  const baseMs = isError ? 10000 : 2800;
  let timer = null;

  const msgEl = h('span', { class: 'toast-msg' }, text);
  const el = h('div', { class: `toast ${level}`, role: isError ? 'alert' : 'status' }, msgEl);

  const dismiss = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    el.remove();
  };
  const schedule = (ms) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(dismiss, ms);
  };

  if (isError) {
    const copyBtn = h(
      'button',
      {
        type: 'button',
        class: 'toast-btn',
        title: t('doctorFixCopy'),
        'aria-label': t('doctorFixCopy'),
        onclick: async () => {
          const ok = await copyTextToClipboard(text);
          if (!ok) return;
          copyBtn.classList.add('is-copied');
          copyBtn.replaceChildren('✓');
          setTimeout(() => {
            if (!copyBtn.isConnected) return;
            copyBtn.classList.remove('is-copied');
            copyBtn.replaceChildren(icon('copy', 'ico-sm'));
          }, 1400);
        },
      },
      icon('copy', 'ico-sm'),
    );
    const closeBtn = h(
      'button',
      {
        type: 'button',
        class: 'toast-btn',
        'aria-label': 'Close',
        onclick: dismiss,
      },
      '×',
    );
    el.append(h('div', { class: 'toast-actions' }, copyBtn, closeBtn));
  }

  el.addEventListener('mouseenter', () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  });
  el.addEventListener('focusin', () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  });
  el.addEventListener('mouseleave', () => schedule(Math.min(baseMs, 3000)));
  el.addEventListener('focusout', () => schedule(Math.min(baseMs, 3000)));

  stack.append(el);
  schedule(baseMs);
}

export function pipelineView(run, { now = Date.now(), activeStep = null, onSelectStep = null, projectId = null } = {}) {
  const items = run.steps.map((step, idx) => {
    const end = step.finishedAt ? new Date(step.finishedAt).getTime() : now;
    const ms = step.startedAt ? end - new Date(step.startedAt).getTime() : null;
    const text =
      step.status === 'running'
        ? duration(ms)
        : step.status === 'success' || step.status === 'failed'
          ? duration(ms)
          : t(step.status);
    const dotCls =
      step.status === 'success'
        ? 'ok'
        : step.status === 'failed'
          ? 'bad'
          : step.status === 'running'
            ? 'warn pulse'
            : 'muted';
    const isActive = activeStep === idx ? ' active' : '';
    const extLink =
      projectId && run?.id
        ? h(
            'a',
            {
              class: 'pipe-ext',
              href: `#/p/${projectId}/r/${run.id}/s/${idx}`,
              target: '_blank',
              rel: 'noopener noreferrer',
              title: t('openInNewTab'),
            },
            icon('externalLink', 'ico-sm'),
          )
        : null;
    return h(
      'li',
      null,
      h(
        'button',
        {
          type: 'button',
          class: `pipe-step ${step.status}${isActive}`,
          onclick: onSelectStep ? () => onSelectStep(idx, step) : undefined,
        },
        h('i', { class: `dot ${dotCls}` }),
        h('span', { class: 'name' }, stepName(step)),
        h('span', { class: 'state' }, step.status === 'failed' ? `${t('failed')} ${text}` : text),
      ),
      extLink,
    );
  });
  return h('ol', { class: 'pipe-strip', 'aria-label': t('steps.fetch') }, items);
}

export function commitDiffCard(timing, { repo = null } = {}) {
  if (!timing) return h('div', { class: 'muted small' }, t('noLog'));
  const commits = timing.commits?.length
    ? timing.commits
    : timing.commit
      ? [{ h: timing.commit, author: timing.author, subject: timing.subject }]
      : [];
  return h(
    'div',
    { class: 'diff-card' },
    h(
      'div',
      { class: 'diff-head' },
      h('strong', null, t('commitsTitle')),
      h(
        'span',
        { class: 'diff-stats' },
        h('span', { class: 'muted' }, t('filesCount', timing.files || 0)),
        h('span', { class: 'ok' }, `+${timing.ins || 0}`),
        h('span', { class: 'bad' }, `-${timing.del || 0}`),
      ),
    ),
    commits.map((c) =>
      h(
        'div',
        { class: 'diff-row' },
        shaLink(c.h, repoCommitUrl(repo, c.h)),
        h('span', { class: 'muted' }, c.author),
        h('span', null, c.subject),
      ),
    ),
  );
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
    localStorage.setItem(k, v);
  } catch {
    /* ignore */
  }
};

/** Terminal log viewer with accordion step mode, noise filtering, custom regex rules, folding, search, copy/download and smart stick-to-bottom. */
export class LogView {
  #raw = '';
  #stick = true;
  #userTs = 0;
  #expanded = new Set();
  #customRules = [];
  #foldLines = 12;
  #foldShow = 6;
  #filterText = '';
  #errorsOnly = false;
  #badCount = 0;
  #steps = [];
  #expectedByStep = {};
  #mode = storeGet('deployed.logMode') === 'raw' ? 'raw' : 'steps';
  #userToggledSteps = new Map();
  #errIdx = -1;
  #onModeChange = null;
  #runContext = null;
  #defaultExpanded = false;
  #ro;

  constructor({ logRules = [], foldLines = 12, foldShow = 6, onToggleExpand = null, onModeChange = null, defaultExpanded = false } = {}) {
    this.#foldLines = foldLines;
    this.#foldShow = foldShow;
    this.#onModeChange = onModeChange;
    this.#defaultExpanded = Boolean(defaultExpanded);
    if (logRules?.length) {
      const compiled = [];
      for (const r of logRules) {
        try {
          compiled.push([new RegExp(r.pattern, r.flags || ''), r.cls]);
        } catch {
          /* ignore */
        }
      }
      this.#customRules = compiled;
    }

    this.noise = h('input', { type: 'checkbox', id: 'noise-toggle' });
    this.noise.checked = storeGet('deployed.noise') !== '0';
    this.modeStepsBtn = h('button', { type: 'button', class: this.#mode === 'steps' ? 'active' : '', onclick: () => this.setMode('steps') }, t('logModeSteps'));
    this.modeRawBtn = h('button', { type: 'button', class: this.#mode === 'raw' ? 'active' : '', onclick: () => this.setMode('raw') }, t('logModeRaw'));
    this.modeBox = h('div', { class: 'rng log-mode' }, this.modeStepsBtn, this.modeRawBtn);
    this.foldAllBtn = h('button', { type: 'button', class: 'btn ghost', onclick: () => this.#toggleAllSteps() }, t('expandAll'));
    this.filterInput = h('input', {
      type: 'search',
      class: 'log-filter',
      placeholder: `${t('searchLog')} (/)`,
      oninput: () => {
        this.#filterText = this.filterInput.value.trim().toLowerCase();
        this.#rerender();
      },
    });
    this.errOnlyBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn ghost err-filter',
        onclick: () => {
          this.#errorsOnly = !this.#errorsOnly;
          this.errOnlyBtn.classList.toggle('active', this.#errorsOnly);
          this.#rerender();
        },
      },
      icon('filter', 'ico-sm'),
      t('onlyErrors'),
    );
    this.matchInfo = h('span', { class: 'muted small' });
    this.status = h('span', { class: 'muted small' });
    this.errBtn = h('button', { type: 'button', class: 'btn ghost err-jump', hidden: true, title: t('jumpToError'), onclick: () => this.jumpToError() }, icon('alertTriangle', 'ico-sm'), t('jumpToError'));
    this.copyBtn = h('button', { type: 'button', class: 'btn', onclick: () => this.#copy() }, icon('copy', 'ico-sm'), t('copyLog'));
    this.dlBtn = h('button', { type: 'button', class: 'btn', onclick: () => this.#download() }, icon('download', 'ico-sm'), t('downloadLog'));
    this.downBtn = h('button', { type: 'button', class: 'btn', hidden: true, onclick: () => this.scrollToBottom(true) }, icon('arrowDown', 'ico-sm'), t('downBtn').replace(/^↓\s*/u, ''));
    this.expandBtn = onToggleExpand
      ? h('button', { type: 'button', class: 'btn ghost', title: t('expand'), onclick: () => onToggleExpand() }, icon('maximize', 'ico-sm'))
      : null;

    this.pre = h('pre', { class: 'log', tabindex: '0', 'aria-label': t('log') });
    this.pre.classList.toggle('hide-noise', this.noise.checked);
    this.pre.append(h('span', { class: 'dim' }, t('noLog')));

    this.noise.addEventListener('change', () => {
      this.pre.classList.toggle('hide-noise', this.noise.checked);
      storeSet('deployed.noise', this.noise.checked ? '1' : '0');
      if (this.#stick) this.scrollToBottom();
    });

    for (const ev of ['wheel', 'touchmove', 'pointerdown', 'keydown']) {
      this.pre.addEventListener(ev, () => {
        this.#userTs = Date.now();
      }, { passive: true });
    }
    this.pre.addEventListener('scroll', () => {
      if (Date.now() - this.#userTs < 1500) {
        this.#stick = this.#atBottom();
      }
      this.downBtn.hidden = this.#stick;
    });
    this.pre.addEventListener('click', (e) => {
      const stepHead = e.target?.closest?.('[data-step-toggle]');
      if (stepHead) {
        const idx = Number(stepHead.dataset.stepToggle);
        const isOpen = stepHead.dataset.stepOpen === '1';
        this.#userToggledSteps.set(idx, !isOpen);
        const top = this.pre.scrollTop;
        this.#rerender();
        this.pre.scrollTop = top;
        return;
      }
      const k = e.target?.dataset?.foldKey;
      if (k === undefined) return;
      if (this.#expanded.has(k)) this.#expanded.delete(k);
      else this.#expanded.add(k);
      const top = this.pre.scrollTop;
      this.#rerender();
      this.pre.scrollTop = top;
    });

    this.#ro = new ResizeObserver(() => {
      if (this.#stick) this.scrollToBottom();
    });
    this.#ro.observe(this.pre);

    this.el = h(
      'section',
      { class: 'logbox' },
      h(
        'div',
        { class: 'logbar' },
        h(
          'div',
          { class: 'logbar-left' },
          this.modeBox,
          this.foldAllBtn,
          h('label', { title: t('tipHideNoise') }, this.noise, t('hideNoise')),
          this.errOnlyBtn,
          this.filterInput,
          this.matchInfo,
          this.status,
        ),
        h('div', { class: 'logbar-right' }, this.errBtn, this.copyBtn, this.dlBtn, this.downBtn, this.expandBtn),
      ),
      this.pre,
    );
  }

  #atBottom() {
    return this.pre.scrollHeight - this.pre.scrollTop - this.pre.clientHeight < 40;
  }

  scrollToBottom(force = false) {
    if (force) {
      this.#stick = true;
      this.downBtn.hidden = true;
    }
    this.pre.scrollTop = this.pre.scrollHeight;
    this.downBtn.hidden = this.#atBottom();
  }

  focusFilter() {
    this.filterInput.focus();
    this.filterInput.select();
  }

  clearFilter() {
    if (!this.#filterText) return false;
    this.filterInput.value = '';
    this.#filterText = '';
    this.#rerender();
    return true;
  }

  setExpanded(expanded) {
    if (!this.expandBtn) return;
    this.expandBtn.title = expanded ? t('collapse') : t('expand');
    this.expandBtn.replaceChildren(icon(expanded ? 'minimize' : 'maximize', 'ico-sm'));
  }

  setLive(text) {
    this.status.textContent = text;
  }

  setSteps(steps) {
    this.#steps = steps ?? [];
    if (this.#raw) this.#rerender();
  }

  setExpectedTimings(expectedByStep) {
    this.#expectedByStep = expectedByStep ?? {};
    if (this.#raw && this.#mode === 'steps') this.#rerender();
  }

  setRunContext(ctx) {
    this.#runContext = ctx ?? null;
    if (this.#raw && this.#mode === 'steps') this.#rerender();
  }

  getMode() {
    return this.#mode;
  }

  setMode(mode) {
    const next = mode === 'raw' ? 'raw' : 'steps';
    if (next === this.#mode) return;
    this.#mode = next;
    storeSet('deployed.logMode', next);
    this.modeStepsBtn.classList.toggle('active', next === 'steps');
    this.modeRawBtn.classList.toggle('active', next === 'raw');
    this.#onModeChange?.(next);
    this.#rerender();
  }

  focusStep(idx) {
    if (this.#mode !== 'steps') this.setMode('steps');
    this.#userToggledSteps.set(idx, true);
    this.#stick = false;
    this.#rerender();
    requestAnimationFrame(() => {
      const el = this.pre.querySelector(`[data-step-idx="${idx}"]`);
      if (el) el.scrollIntoView({ block: 'start', behavior: 'smooth' });
    });
  }

  #toggleAllSteps() {
    const sections = this.pre.querySelectorAll('[data-step-toggle]');
    const anyClosed = [...sections].some((el) => el.dataset.stepOpen !== '1');
    for (const el of sections) {
      this.#userToggledSteps.set(Number(el.dataset.stepToggle), anyClosed);
    }
    const top = this.pre.scrollTop;
    this.#rerender();
    this.pre.scrollTop = top;
  }

  setText(text) {
    const next = String(text ?? '');
    if (next === this.#raw) return;
    this.#raw = next;
    this.#rerender();
  }

  append(text) {
    if (!text) return;
    const hadEmpty = !this.#raw;
    this.#raw += text;
    if (!hadEmpty && this.#mode === 'raw' && !this.#filterText && !this.#errorsOnly) {
      const sel = window.getSelection?.(), selecting = sel && !sel.isCollapsed && this.pre.contains(sel.anchorNode);
      const frag = document.createDocumentFragment();
      for (const ln of String(text).split('\n')) if (ln) frag.append(h('div', { class: `lrow ${this.#classify(ln)}` }, ln));
      this.pre.append(frag);
      if (this.#stick && !selecting) this.scrollToBottom();
      return;
    }
    this.#rerender();
  }

  clear() {
    this.#raw = '';
    this.#expanded.clear();
    this.#userToggledSteps.clear();
    this.#rerender();
  }

  destroy() {
    this.#ro?.disconnect();
  }

  #copy() {
    navigator.clipboard?.writeText(this.#raw).then(() => {
      showToast(t('copied'), 'ok');
      this.copyBtn.replaceChildren(icon('check', 'ico-sm'), t('copied'));
      setTimeout(() => {
        this.copyBtn.replaceChildren(icon('copy', 'ico-sm'), t('copyLog'));
      }, 1200);
    }).catch(() => {});
  }

  #download() {
    const blob = new Blob([this.#raw], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `deployed-${fmtDayKey(Date.now() / 1000)}.log`;
    a.click();
    URL.revokeObjectURL(url);
  }

  #classify(msg) {
    return classifyLogLine(msg, this.#customRules);
  }

  #appendHighlighted(parent, text) {
    const q = this.#filterText;
    if (!q || !text) {
      parent.append(document.createTextNode(text));
      return;
    }
    const lower = text.toLowerCase();
    let from = 0;
    let idx = lower.indexOf(q, from);
    if (idx === -1) {
      parent.append(document.createTextNode(text));
      return;
    }
    while (idx !== -1) {
      if (idx > from) parent.append(document.createTextNode(text.slice(from, idx)));
      parent.append(h('mark', { class: 'log-hl' }, text.slice(idx, idx + q.length)));
      from = idx + q.length;
      idx = lower.indexOf(q, from);
    }
    if (from < text.length) parent.append(document.createTextNode(text.slice(from)));
  }

  #lineMatches(raw, cls) {
    if (this.#errorsOnly && cls !== 'bad' && cls !== 'warn') return false;
    if (this.#filterText && !raw.toLowerCase().includes(this.#filterText)) return false;
    return true;
  }

  #renderLineRow(raw, idx, { journalRe, lastDayRef }) {
    const jm = journalRe.exec(raw);
    const day = jm ? jm[1] : '';
    const tm = jm ? jm[2] : '';
    const msg = jm ? jm[3] : raw;

    const nodes = [];
    if (day && day !== lastDayRef.val) {
      lastDayRef.val = day;
      nodes.push(h('div', { class: 'sep' }, `── ${day} ──`));
    }

    const cls = this.#classify(msg);
    const row = h('div', { class: `lrow ${cls}` });
    if (tm) row.append(h('span', { class: 'tm' }, `${tm} `));

    const subLines = msg.includes('\\n') ? msg.replace(/\\n/g, '\n').replace(/\\t/g, '\t').split('\n') : null;
    if (subLines && cls !== 'bad' && subLines.length > this.#foldLines) {
      const key = `${idx}:${msg.slice(0, 48)}`;
      const opened = this.#expanded.has(key);
      const shown = opened ? subLines : subLines.slice(0, this.#foldShow);
      this.#appendHighlighted(row, `${shown.join('\n')}\n`);
      row.append(
        h('span', { class: 'more', 'data-fold-key': key }, opened ? t('collapse') : t('expandMore', subLines.length - this.#foldShow)),
      );
    } else {
      this.#appendHighlighted(row, subLines ? subLines.join('\n') : msg);
    }
    nodes.push(row);
    return { nodes, isBad: cls === 'bad' };
  }

  #updateErrBtn(count, idx = -1) {
    this.#badCount = count;
    this.errBtn.hidden = count <= 0;
    if (count > 0) {
      const label = idx >= 0 ? `${t('jumpToError')} (${idx + 1}/${count})` : `${t('jumpToError')} (${count})`;
      this.errBtn.replaceChildren(icon('alertTriangle', 'ico-sm'), label);
    }
  }

  jumpToError() {
    const errs = [...this.pre.querySelectorAll('.bad')];
    if (!errs.length) return;
    this.#errIdx = (this.#errIdx + 1) % errs.length;
    const el = errs[this.#errIdx];
    this.#stick = false;
    this.#updateErrBtn(errs.length, this.#errIdx);
    el.scrollIntoView({ block: 'center' });
    el.classList.remove('err-flash');
    void el.offsetWidth;
    el.classList.add('err-flash');
    setTimeout(() => el.classList.remove('err-flash'), 900);
  }

  #rerender() {
    this.#errIdx = -1;
    if (!this.#raw) {
      this.matchInfo.textContent = '';
      this.#updateErrBtn(0);
      this.foldAllBtn.hidden = true;
      this.pre.replaceChildren(h('span', { class: 'dim' }, t('noLog')));
      return;
    }

    const journalRe = /^(\w{3} +\d+) (\d\d:\d\d:\d\d) \S+ \S+?: (.*)$/u;
    const lastDayRef = { val: '' };
    const frag = document.createDocumentFragment();
    const isFiltering = Boolean(this.#filterText || this.#errorsOnly);

    const analysis = this.#mode === 'steps' ? analyzeRunLog(this.#raw, this.#steps, this.#customRules) : null;
    const useAccordion = Boolean(analysis && analysis.sections.length > 0);
    this.foldAllBtn.hidden = !useAccordion;

    if (useAccordion) {
      let totalLines = analysis.preamble.length;
      let matchedTotal = 0;
      let badCount = 0;
      let anyClosed = false;

      for (let i = 0; i < analysis.preamble.length; i++) {
        const raw = analysis.preamble[i];
        const jm = journalRe.exec(raw);
        const cls = this.#classify(jm ? jm[3] : raw);
        if (!this.#lineMatches(raw, cls)) continue;
        matchedTotal += 1;
        const { nodes, isBad } = this.#renderLineRow(raw, `p-${i}`, { journalRe, lastDayRef });
        if (isBad) badCount += 1;
        frag.append(...nodes);
      }

      for (const sec of analysis.sections) {
        totalLines += sec.lines.length;
        const step = sec.step ?? this.#steps[sec.index] ?? null;
        const status = step?.status ?? 'pending';
        const filteredLines = isFiltering
          ? sec.lines.filter((l) => {
              const jm = journalRe.exec(l);
              return this.#lineMatches(l, this.#classify(jm ? jm[3] : l));
            })
          : sec.lines;
        matchedTotal += filteredLines.length;
        if (isFiltering && filteredLines.length === 0) continue;

        const isOpen = isFiltering
          ? true
          : this.#userToggledSteps.has(sec.index)
            ? this.#userToggledSteps.get(sec.index)
            : this.#defaultExpanded || status === 'running' || status === 'failed' || sec.errors > 0;
        if (!isOpen) anyClosed = true;

        const dotCls =
          status === 'success'
            ? 'ok'
            : status === 'failed'
              ? 'bad'
              : status === 'running'
                ? 'warn pulse'
                : 'muted';

        const end = step?.finishedAt ? new Date(step.finishedAt).getTime() : Date.now();
        const ms = step?.startedAt ? end - new Date(step.startedAt).getTime() : null;
        const key = step?.key ?? step?.name ?? sec.name;
        const expMs = this.#expectedByStep[key];
        const durText =
          status === 'running' && ms != null
            ? expMs
              ? `${duration(ms)} / ~${fmtSec(expMs / 1000)}`
              : duration(ms)
            : ms != null && (status === 'success' || status === 'failed')
              ? duration(ms)
              : t(status);

        const label = step ? stepName(step) : sec.name;
        const metaText = sec.lineCount > 0 ? `${t('linesCount', sec.lineCount)} · ${durText}` : durText;
        const extLink =
          this.#runContext?.projectId && this.#runContext?.runId
            ? h(
                'a',
                {
                  class: 'log-step-ext',
                  href: `#/p/${this.#runContext.projectId}/r/${this.#runContext.runId}/s/${sec.index}`,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                  title: t('openInNewTab'),
                },
                icon('externalLink', 'ico-sm'),
              )
            : null;
        const head = h(
          'button',
          {
            type: 'button',
            class: `log-step-head ${status}`,
            'data-step-toggle': String(sec.index),
            'data-step-open': isOpen ? '1' : '0',
          },
          h('span', { class: 'log-step-chev' }, isOpen ? '▾' : '▸'),
          h('i', { class: `dot ${dotCls}` }),
          h('span', { class: 'log-step-title' }, `${sec.stepNum}. ${label}`),
          sec.digest ? h('span', { class: 'log-step-digest' }, sec.digest) : null,
          sec.warnings > 0 ? h('span', { class: 'log-step-warn' }, icon('alertTriangle', 'ico-sm'), t('warningsCount', sec.warnings)) : null,
          sec.errors > 0 ? h('span', { class: 'log-step-err' }, icon('xCircle', 'ico-sm'), String(sec.errors)) : null,
          h('span', { class: 'log-step-meta' }, metaText),
        );
        const headRow = extLink ? h('div', { class: 'log-step-row' }, head, extLink) : head;

        const sectionEl = h('div', { class: `log-step ${status}${isOpen ? ' open' : ''}`, 'data-step-idx': String(sec.index) }, headRow);

        if (isOpen) {
          const bodyEl = h('div', { class: 'log-step-body' });
          for (let li = 0; li < filteredLines.length; li++) {
            const { nodes, isBad } = this.#renderLineRow(filteredLines[li], `${sec.index}-${li}`, { journalRe, lastDayRef });
            if (isBad) badCount += 1;
            bodyEl.append(...nodes);
          }
          sectionEl.append(bodyEl);
        } else if (sec.errors > 0) {
          badCount += sec.errors;
        }
        frag.append(sectionEl);
      }

      if (!isFiltering && this.#steps?.length) {
        const seenIdx = new Set(analysis.sections.map((s) => s.index));
        for (let i = 0; i < this.#steps.length; i++) {
          if (seenIdx.has(i)) continue;
          const step = this.#steps[i];
          const status = step?.status ?? 'pending';
          frag.append(
            h(
              'div',
              { class: `log-step ${status} upcoming`, 'data-step-idx': String(i) },
              h(
                'div',
                { class: `log-step-head ${status} upcoming` },
                h('span', { class: 'log-step-chev' }, '·'),
                h('i', { class: 'dot muted' }),
                h('span', { class: 'log-step-title' }, `${i + 1}. ${stepName(step)}`),
                h('span', { class: 'log-step-meta' }, t(status)),
              ),
            ),
          );
        }
      }

      this.foldAllBtn.textContent = anyClosed ? t('expandAll') : t('collapseAll');
      this.matchInfo.textContent = isFiltering ? `${matchedTotal}/${totalLines}` : '';
      this.#updateErrBtn(badCount);
      this.pre.replaceChildren(frag);
      requestAnimationFrame(() => {
        if (this.#stick) this.scrollToBottom();
        else this.downBtn.hidden = this.#atBottom();
      });
      return;
    }

    const lines = this.#raw.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    let matched = 0;
    let badCount = 0;

    for (let idx = 0; idx < lines.length; idx++) {
      const raw = lines[idx];
      const jm = journalRe.exec(raw);
      const day = jm ? jm[1] : '';
      const msg = jm ? jm[3] : raw;

      const banner = /^##deployed step (\d+): (.*)$/u.exec(msg);
      if (banner) {
        if (isFiltering) continue;
        if (day && day !== lastDayRef.val) {
          lastDayRef.val = day;
          frag.append(h('div', { class: 'sep' }, `── ${day} ──`));
        }
        const step = this.#steps[Number(banner[1]) - 1];
        const label = step ? stepName(step) : banner[2];
        const runningSuffix =
          step?.status === 'running' && step.startedAt
            ? h('span', { class: 'run' }, `… ${fmtSec((Date.now() - new Date(step.startedAt).getTime()) / 1000)}`)
            : null;
        frag.append(h('div', { class: 'sep stage' }, `── ${banner[1]}. ${label} ──`, runningSuffix));
        continue;
      }

      const cls = this.#classify(msg);
      if (!this.#lineMatches(raw, cls)) continue;
      matched += 1;

      const { nodes, isBad } = this.#renderLineRow(raw, idx, { journalRe, lastDayRef });
      if (isBad) badCount += 1;
      frag.append(...nodes);
    }

    this.matchInfo.textContent = isFiltering ? `${matched}/${lines.length}` : '';
    this.#updateErrBtn(badCount);
    this.pre.replaceChildren(frag);
    requestAnimationFrame(() => {
      if (this.#stick) this.scrollToBottom();
      else this.downBtn.hidden = this.#atBottom();
    });
  }
}

const dash = '—';

export function historyTable(runs, { project, selected, onSelect, repo = null }) {
  if (runs.length === 0) return h('p', { class: 'muted' }, t('noRuns'));
  let filter = 'all';
  const tbody = h('tbody');
  const hasMixed = runs.some((r) => r.status === 'success') && runs.some((r) => r.status === 'failed' || r.status === 'cancelled');
  const showFilter = runs.length > 3 || hasMixed;

  const renderRows = () => {
    const filtered = runs.filter((r) => {
      if (filter === 'success') return r.status === 'success';
      if (filter === 'failed') return r.status === 'failed' || r.status === 'cancelled';
      return true;
    });
    tbody.replaceChildren(
      ...filtered.map((run) => {
        const ms = run.startedAt && run.finishedAt ? new Date(run.finishedAt) - new Date(run.startedAt) : null;
        const open = () => {
          if (onSelect) onSelect(run.id);
          else location.hash = `#/p/${project}/r/${run.id}`;
        };
        return h(
          'tr',
          { class: `clickable ${run.id === selected ? 'selected' : ''}`, onclick: open },
          h('td', null, pill(run.status)),
          h(
            'td',
            null,
            run.kind === 'action'
              ? h('span', { class: 'badge-mini badge-action' }, icon('zap', 'ico-sm'), t('actionRun'))
              : run.sha
                ? shaLink(run.sha, repoCommitUrl(repo, run.sha))
                : dash,
            ' ',
            run.targetRef ? h('span', { class: 'badge-mini badge-ref' }, icon('tag', 'ico-sm'), run.targetRef) : null,
            run.targetRef ? ' ' : null,
            h('span', null, run.subject ?? run.actionLabel ?? ''),
            run.author ? h('span', { class: 'muted small' }, ` · ${run.author}`) : null,
            h('div', { class: 'muted small' }, `${run.kind === 'action' ? t('actionRun') : t(`kind.${run.kind}`)} · ${t(`trigger.${run.trigger}`)}`),
          ),
          h('td', null, ms === null ? dash : duration(ms)),
          h('td', null, relativeTime(run.startedAt ?? run.createdAt)),
        );
      }),
    );
  };

  renderRows();

  let filterBar = null;
  if (showFilter) {
    const btns = [
      ['all', t('filterAll')],
      ['success', t('filterSuccess')],
      ['failed', t('filterFailed')],
    ].map(([key, label]) => {
      const btn = h(
        'button',
        {
          type: 'button',
          class: key === filter ? 'active' : '',
          onclick: () => {
            filter = key;
            btns.forEach((b, i) => b.classList.toggle('active', ['all', 'success', 'failed'][i] === filter));
            renderRows();
          },
        },
        label,
      );
      return btn;
    });
    filterBar = h('div', { class: 'hist-filter seg-tabs mini' }, ...btns);
  }

  return h(
    'div',
    { class: 'table-wrap' },
    filterBar,
    h(
      'table',
      null,
      h('thead', null, h('tr', null, h('th', null, t('status')), h('th', null, t('commit')), h('th', null, t('duration')), h('th', null, t('when')))),
      tbody,
    ),
  );
}

export function releasesTable(releases, { onRollback, busy, repo = null }) {
  const rows = releases.map((r) =>
    h(
      'tr',
      null,
      h(
        'td',
        null,
        shaLink(r.sha, repoCommitUrl(repo, r.sha)),
        ' ',
        r.subject ?? '',
        h('div', { class: 'muted small' }, `${t('by')} ${r.author ?? ''} · ${relativeTime(r.builtAt)}`),
      ),
      h(
        'td',
        null,
        r.current
          ? h('span', { class: 'pill success' }, t('current'))
          : busy
            ? null
            : confirmButton({
                label: t('rollBack'),
                question: t('confirmRollback'),
                yes: t('confirmYes'),
                no: t('confirmNo'),
                key: `rollback-${r.releaseId}`,
                onConfirm: () => onRollback(r),
              }),
      ),
    ),
  );
  return h('div', { class: 'table-wrap' }, h('table', null, h('tbody', null, rows)));
}

export function archiveRunBanner(run, { liveRunning = false, repo = null, onBackToLatest } = {}) {
  if (!run) return null;
  const when = relativeTime(run.startedAt ?? run.createdAt);
  return h(
    'div',
    { class: 'archive-banner' },
    h(
      'div',
      { class: 'archive-banner-left' },
      icon('history', 'ico-sm'),
      h('span', null, t('viewingPastRun', '', when)),
      run.sha ? shaLink(run.sha, repoCommitUrl(repo, run.sha)) : null,
      run.subject ? h('span', { class: 'small' }, run.subject) : null,
      run.author ? h('span', { class: 'muted small' }, `· ${run.author}`) : null,
      liveRunning
        ? h('span', { class: 'summary-chip warn' }, h('i', { class: 'dot warn pulse' }), t('newDeployRunning'))
        : null,
    ),
    onBackToLatest
      ? h('button', { type: 'button', class: 'btn primary', onclick: onBackToLatest }, icon('arrowLeft', 'ico-sm'), t('backToLatest'))
      : null,
  );
}

export function deployProgressCard(run, timings, { now = Date.now(), repo = null } = {}) {
  if (!run) return null;
  const prog = computeRunProgress(run, timings, now);
  const dt = computeDowntimeMs(run, now);
  const activeStepObj = prog.activeStepIndex >= 0 ? run.steps[prog.activeStepIndex] : null;
  const activeLabel = activeStepObj ? stepName(activeStepObj) : t(run.status);

  const stepText =
    prog.activeStepIndex >= 0
      ? t('stepProgress', prog.activeStepIndex + 1, run.steps.length, activeLabel)
      : t(run.status);

  const etaText = prog.etaMs != null ? t('etaRemaining', fmtSec(prog.etaMs / 1000)) : null;

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'deploy-progress-svg');
  svg.setAttribute('viewBox', '0 0 100 5');
  svg.setAttribute('preserveAspectRatio', 'none');
  const rect = document.createElementNS(SVG_NS, 'rect');
  rect.setAttribute('class', 'deploy-progress-fill');
  rect.setAttribute('x', '0');
  rect.setAttribute('y', '0');
  rect.setAttribute('width', String(Math.max(0, Math.min(100, prog.pct))));
  rect.setAttribute('height', '5');
  rect.setAttribute('rx', '2.5');
  svg.append(rect);

  return h(
    'div',
    { class: 'deploy-progress' },
    h(
      'div',
      { class: 'deploy-progress-head' },
      h(
        'div',
        { class: 'deploy-progress-title' },
        h('i', { class: 'dot warn pulse' }),
        h('strong', null, stepText),
        run.sha ? shaLink(run.sha, repoCommitUrl(repo, run.sha)) : null,
        run.subject ? h('span', { class: 'muted small' }, run.subject) : null,
        run.author ? h('span', { class: 'muted small' }, `· ${run.author}`) : null,
      ),
      h(
        'div',
        { class: 'deploy-progress-meta' },
        dt
          ? h('span', { class: `summary-chip ${dt.live ? 'warn' : ''}` }, `${dt.live ? t('downtimeOngoing') : t('downtimeLabel')}: ${fmtSec(dt.ms / 1000)}`)
          : null,
        h('span', { class: 'summary-chip' }, fmtSec(prog.elapsedMs / 1000)),
        etaText ? h('span', { class: 'summary-chip accent' }, etaText) : null,
        h('span', { class: 'deploy-progress-pct' }, `${prog.pct}%`),
      ),
    ),
    h('div', { class: 'deploy-progress-track' }, svg),
  );
}

export function deploySummaryCard(run, analysis, { onRetry, onRetryFromStep, onShowDiff, onJumpToError, onCopyError, repo = null } = {}) {
  if (!run) return null;
  const totalMs = run.startedAt && run.finishedAt ? new Date(run.finishedAt) - new Date(run.startedAt) : null;
  const dt = computeDowntimeMs(run);
  const steps = run.steps ?? [];
  const okCount = steps.filter((s) => s.status === 'success').length;
  const skippedCount = steps.filter((s) => s.status === 'skipped').length;
  const failedIdx = steps.findIndex((s) => s.status === 'failed');
  const failedStep = failedIdx >= 0 ? steps[failedIdx] : null;
  const warnings = analysis?.totalWarnings ?? 0;
  const migrations = analysis?.migrations ?? [];
  const diffCount = run.diff?.count ?? 0;

  const chips = [];
  if (totalMs != null) chips.push(h('span', { class: 'summary-chip' }, icon('clock', 'ico-sm'), duration(totalMs)));
  if (dt) chips.push(h('span', { class: 'summary-chip' }, `${t('downtimeLabel')}: ${fmtSec(dt.ms / 1000)}`));
  chips.push(h('span', { class: `summary-chip ${failedIdx >= 0 ? 'bad' : 'ok'}` }, t('stepsPassed', okCount, steps.length)));
  if (skippedCount > 0) chips.push(h('span', { class: 'summary-chip' }, t('stepsSkipped', skippedCount)));
  if (warnings > 0) chips.push(h('span', { class: 'summary-chip warn' }, icon('alertTriangle', 'ico-sm'), t('warningsCount', warnings)));
  if (migrations.length > 0) {
    chips.push(h('span', { class: 'summary-chip ok', title: migrations.join('\n') }, `${t('migrationsApplied', migrations.length)}: ${migrations[0]}${migrations.length > 1 ? ` +${migrations.length - 1}` : ''}`));
  }
  if (diffCount > 0 && onShowDiff) {
    chips.push(
      h(
        'button',
        { type: 'button', class: 'summary-chip clickable', onclick: onShowDiff },
        icon('gitCommit', 'ico-sm'),
        `${diffCount} ${t('showDiff')}`,
      ),
    );
  }

  const actions = [];
  if (run.status === 'failed' || run.status === 'cancelled') {
    if (analysis?.totalErrors > 0 && onJumpToError) {
      actions.push(h('button', { type: 'button', class: 'btn ghost', onclick: onJumpToError }, icon('alertTriangle', 'ico-sm'), t('jumpToError')));
    }
    if (onCopyError) {
      actions.push(h('button', { type: 'button', class: 'btn ghost', onclick: onCopyError }, icon('copy', 'ico-sm'), t('copyErrorAi')));
    }
    if (onRetry) {
      actions.push(h('button', { type: 'button', class: 'btn primary', onclick: onRetry }, icon('refresh', 'ico-sm'), t('retryDeploy')));
    }
    if (failedStep && failedIdx > 0 && onRetryFromStep) {
      actions.push(
        h(
          'button',
          { type: 'button', class: 'btn', onclick: () => onRetryFromStep(failedIdx, failedStep) },
          icon('play', 'ico-sm'),
          t('retryFromStep', stepName(failedStep)),
        ),
      );
    }
  }

  return h(
    'div',
    { class: `deploy-summary ${run.status}` },
    h(
      'div',
      { class: 'deploy-summary-top' },
      h(
        'div',
        { class: 'deploy-summary-title' },
        pill(run.status),
        run.sha ? shaLink(run.sha, repoCommitUrl(repo, run.sha)) : null,
        run.subject ? h('strong', null, run.subject) : null,
        run.author ? h('span', { class: 'muted small' }, `${t('by')} ${run.author}`) : null,
      ),
      actions.length ? h('div', { class: 'deploy-summary-actions' }, ...actions) : null,
    ),
    run.note ? h('div', { class: 'deploy-summary-note bad' }, run.note) : null,
    h('div', { class: 'deploy-summary-chips' }, ...chips),
  );
}

export function pendingChangesBanner(pending, { busy = false, manual = false, confirmDeploy = false, onDeploy, onCustomDeploy } = {}) {
  if (!pending?.ahead) return null;
  const commits = pending.commits ?? [];
  const count = pending.count || commits.length || 1;
  const shown = commits.slice(0, 5);
  const rest = Math.max(0, count - shown.length);

  const deployControl = !onDeploy
    ? null
    : confirmDeploy && !busy
      ? confirmButton({
          label: manual ? t('applyUpdate') : t('deployNow'),
          question: t('confirmDeployQuestion'),
          yes: t('confirmYes'),
          no: t('confirmNo'),
          key: 'pending-deploy-confirm',
          primary: true,
          ico: 'play',
          onConfirm: onDeploy,
        })
      : h(
          'button',
          { type: 'button', class: 'btn primary', disabled: busy, onclick: onDeploy },
          icon('play', 'ico-sm'),
          manual ? t('applyUpdate') : t('deployNow'),
        );

  return h(
    'div',
    { class: `pending-banner${manual ? ' is-manual' : ''}` },
    h(
      'div',
      { class: 'pending-head' },
      h(
        'div',
        { class: 'pending-title' },
        h('i', { class: `dot ${manual ? 'warn' : 'ok'} pulse` }),
        h('strong', null, t('pendingTitle', count)),
        manual ? h('span', { class: 'badge-mini badge-ref' }, t('manualBadge')) : null,
        pending.files > 0
          ? h(
              'span',
              { class: 'diff-stats' },
              h('span', { class: 'muted' }, t('filesCount', pending.files)),
              h('span', { class: 'ok' }, `+${pending.ins || 0}`),
              h('span', { class: 'bad' }, `-${pending.del || 0}`),
            )
          : null,
      ),
      h(
        'div',
        { class: 'pending-actions' },
        onCustomDeploy
          ? h('button', { type: 'button', class: 'btn', disabled: busy, onclick: onCustomDeploy }, icon('sliders', 'ico-sm'), t('customDeploy'))
          : null,
        deployControl,
      ),
    ),
    shown.length
      ? h(
          'div',
          { class: 'pending-commits' },
          ...shown.map((c) =>
            h(
              'div',
              { class: 'diff-row' },
              shaLink(c.h, null),
              h('span', null, c.subject),
              c.author ? h('span', { class: 'muted small' }, `· ${c.author}`) : null,
            ),
          ),
          rest > 0 ? h('div', { class: 'muted small' }, t('pendingMore', rest)) : null,
        )
      : null,
  );
}
