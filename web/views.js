import { duration, fmtDayKey, fmtSec, relativeTime, t } from './i18n.js';
import { icon } from './icons.js';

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

export function shaLink(sha, url) {
  if (!sha) return null;
  return url
    ? h('a', { class: 'sha', href: url, target: '_blank', rel: 'noopener noreferrer' }, sha.slice(0, 7))
    : h('span', { class: 'sha' }, sha.slice(0, 7));
}

export function helpTip(text, { below = false } = {}) {
  return h(
    'span',
    { class: `help-tip${below ? ' below' : ''}`, tabindex: '0', role: 'note', 'aria-label': text },
    icon('helpCircle', 'ico-help'),
    h('span', { class: 'help-pop' }, text),
  );
}

export function confirmButton({ label, question, yes, no, onConfirm, key, danger = false }) {
  const holder = h('span', { class: 'confirm' });
  const reset = () => {
    holder.replaceChildren(start);
    start.focus();
  };
  const start = h(
    'button',
    {
      class: `btn ${danger ? 'danger' : ''}`,
      type: 'button',
      'data-key': key,
      onclick: () => {
        const yesButton = h('button', { class: 'btn primary', type: 'button', onclick: () => onConfirm() }, yes);
        holder.replaceChildren(
          h('span', { class: 'small' }, question),
          yesButton,
          h('button', { class: 'btn ghost', type: 'button', onclick: reset }, no),
        );
        yesButton.focus();
      },
    },
    label,
  );
  holder.append(start);
  return holder;
}

export function showToast(message, level = 'info') {
  let stack = document.querySelector('.toast-stack');
  if (!stack) {
    stack = document.createElement('div');
    stack.className = 'toast-stack';
    document.body.append(stack);
  }
  const el = h('div', { class: `toast ${level}` }, message);
  stack.append(el);
  setTimeout(() => el.remove(), 2800);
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

export function commitDiffCard(timing) {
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
        h('span', { class: 'muted' }, `${timing.files || 0} files`),
        h('span', { class: 'ok' }, `+${timing.ins || 0}`),
        h('span', { class: 'bad' }, `-${timing.del || 0}`),
      ),
    ),
    commits.map((c) =>
      h(
        'div',
        { class: 'diff-row' },
        h('span', { class: 'sha' }, c.h),
        h('span', { class: 'muted' }, c.author),
        h('span', null, c.subject),
      ),
    ),
  );
}

const DEFAULT_RULES = [
  [/FAILED|FAILURE|Failed with result|Scheduled restart job|deploy failed|rolling back|Traceback|Exception|\berror\b|npm ERR|ERR!|fatal:/i, 'bad'],
  [/^>> .* OK \(|^deploy ok|^Started .+\.service/i, 'ok'],
  [/^##deployed step \d+:/, 'stage'],
  [/checking commits$|^local \w+ remote \w+|^pam_unix\(sudo:session\)|^\s*\S+ : .*COMMAND=/, 'noise'],
];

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

/** Terminal log viewer with noise filtering, custom regex rules, folding, search, copy/download and smart stick-to-bottom. */
export class LogView {
  #raw = '';
  #stick = true;
  #userTs = 0;
  #expanded = new Set();
  #rules = DEFAULT_RULES;
  #foldLines = 12;
  #foldShow = 6;
  #filterText = '';
  #steps = [];
  #errIdx = -1;
  #ro;

  constructor({ logRules = [], foldLines = 12, foldShow = 6, onToggleExpand = null } = {}) {
    this.#foldLines = foldLines;
    this.#foldShow = foldShow;
    if (logRules?.length) {
      const compiled = [];
      for (const r of logRules) {
        try {
          compiled.push([new RegExp(r.pattern, r.flags || ''), r.cls]);
        } catch {
          /* ignore */
        }
      }
      this.#rules = [...compiled, ...DEFAULT_RULES];
    }

    this.noise = h('input', { type: 'checkbox', id: 'noise-toggle' });
    this.noise.checked = storeGet('deployed.noise') !== '0';
    this.filterInput = h('input', {
      type: 'search',
      class: 'log-filter',
      placeholder: t('searchLog'),
      oninput: () => {
        this.#filterText = this.filterInput.value.trim().toLowerCase();
        this.#rerender();
      },
    });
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
          h('label', null, this.noise, t('hideNoise')),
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
  }

  setText(text) {
    const next = String(text ?? '');
    if (next === this.#raw) return;
    this.#raw = next;
    this.#rerender();
  }

  append(text) {
    if (!text) return;
    this.#raw += text;
    this.#rerender();
  }

  clear() {
    this.#raw = '';
    this.#expanded.clear();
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
    for (const [re, cls] of this.#rules) {
      if (re.test(msg)) return cls;
    }
    return '';
  }

  jumpToError() {
    const errs = [...this.pre.querySelectorAll('.bad')];
    if (!errs.length) return;
    this.#errIdx = (this.#errIdx + 1) % errs.length;
    const el = errs[this.#errIdx];
    this.#stick = false;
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
      this.errBtn.hidden = true;
      this.pre.replaceChildren(h('span', { class: 'dim' }, t('noLog')));
      return;
    }
    const frag = document.createDocumentFragment();
    const lines = this.#raw.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    const journalRe = /^(\w{3} +\d+) (\d\d:\d\d:\d\d) \S+ \S+?: (.*)$/u;
    let lastDay = '';
    let matched = 0;
    let hasBad = false;

    for (let idx = 0; idx < lines.length; idx++) {
      const raw = lines[idx];
      if (this.#filterText && !raw.toLowerCase().includes(this.#filterText)) continue;
      matched += 1;

      const jm = journalRe.exec(raw);
      const day = jm ? jm[1] : '';
      const tm = jm ? jm[2] : '';
      const msg = jm ? jm[3] : raw;

      if (day && day !== lastDay) {
        lastDay = day;
        frag.append(h('div', { class: 'sep' }, `── ${day} ──`));
      }

      const banner = /^##deployed step (\d+): (.*)$/u.exec(msg);
      if (banner) {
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
      if (cls === 'bad') hasBad = true;
      const row = h('div', { class: `lrow ${cls}` });
      if (tm) row.append(h('span', { class: 'tm' }, `${tm} `));

      // Fold multi-line encoded output or very long lines when not marked bad
      const subLines = msg.includes('\\n') ? msg.replace(/\\n/g, '\n').replace(/\\t/g, '\t').split('\n') : null;
      if (subLines && cls !== 'bad' && subLines.length > this.#foldLines) {
        const key = `${idx}:${msg.slice(0, 48)}`;
        const opened = this.#expanded.has(key);
        const shown = opened ? subLines : subLines.slice(0, this.#foldShow);
        row.append(
          document.createTextNode(`${shown.join('\n')}\n`),
          h('span', { class: 'more', 'data-fold-key': key }, opened ? t('collapse') : t('expandMore', subLines.length - this.#foldShow)),
        );
      } else {
        row.append(document.createTextNode(subLines ? subLines.join('\n') : msg));
      }
      frag.append(row);
    }

    this.matchInfo.textContent = this.#filterText ? `${matched}/${lines.length}` : '';
    this.errBtn.hidden = !hasBad;
    this.pre.replaceChildren(frag);
    requestAnimationFrame(() => {
      if (this.#stick) this.scrollToBottom();
      else this.downBtn.hidden = this.#atBottom();
    });
  }
}

const dash = '—';

export function historyTable(runs, { project, selected, onSelect }) {
  if (runs.length === 0) return h('p', { class: 'muted' }, t('noRuns'));
  const rows = runs.map((run) => {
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
        run.sha ? shaLink(run.sha, null) : dash,
        ' ',
        h('span', null, run.subject ?? ''),
        h('div', { class: 'muted small' }, `${t(`kind.${run.kind}`)} · ${t(`trigger.${run.trigger}`)}`),
      ),
      h('td', null, ms === null ? dash : duration(ms)),
      h('td', null, relativeTime(run.startedAt ?? run.createdAt)),
    );
  });
  return h(
    'div',
    { class: 'table-wrap' },
    h(
      'table',
      null,
      h('thead', null, h('tr', null, h('th', null, t('status')), h('th', null, t('commit')), h('th', null, t('duration')), h('th', null, t('when')))),
      h('tbody', null, rows),
    ),
  );
}

export function releasesTable(releases, { onRollback, busy }) {
  const rows = releases.map((r) =>
    h(
      'tr',
      null,
      h(
        'td',
        null,
        shaLink(r.sha, null),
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
