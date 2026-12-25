import { t } from './i18n.js';
import { icon } from './icons.js';
import { describeCron } from './ux-helpers.js';
import { h } from './views.js';

const SECRET_KEY_RE = /pass|secret|token|hash|apikey|private/iu;

function formatVal(val, key = '') {
  if (SECRET_KEY_RE.test(key) && val !== undefined && val !== null && val !== '') {
    return '••••••';
  }
  if (val === undefined) return '—';
  if (typeof val === 'string') return val;
  return JSON.stringify(val);
}

/** Recursively diffs two config objects, redacting secret-like keys. */
export function computeConfigDiff(savedObj, currentObj, prefix = '', out = []) {
  if (savedObj === currentObj) return out;
  const lastKey = prefix.split('.').pop() || '';
  if (
    savedObj === null
    || currentObj === null
    || typeof savedObj !== 'object'
    || typeof currentObj !== 'object'
    || Array.isArray(savedObj) !== Array.isArray(currentObj)
  ) {
    out.push({
      path: prefix || '(root)',
      kind: savedObj === undefined ? 'added' : currentObj === undefined ? 'removed' : 'changed',
      before: formatVal(savedObj, lastKey),
      after: formatVal(currentObj, lastKey),
    });
    return out;
  }
  if (Array.isArray(savedObj)) {
    const len = Math.max(savedObj.length, currentObj.length);
    for (let i = 0; i < len; i++) {
      const p = `${prefix}[${i}]`;
      if (i >= savedObj.length) {
        out.push({ path: p, kind: 'added', before: '—', after: formatVal(currentObj[i], lastKey) });
      } else if (i >= currentObj.length) {
        out.push({ path: p, kind: 'removed', before: formatVal(savedObj[i], lastKey), after: '—' });
      } else {
        computeConfigDiff(savedObj[i], currentObj[i], p, out);
      }
    }
    return out;
  }
  const keys = new Set([...Object.keys(savedObj), ...Object.keys(currentObj)]);
  for (const k of keys) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (!(k in savedObj)) {
      out.push({ path: p, kind: 'added', before: '—', after: formatVal(currentObj[k], k) });
    } else if (!(k in currentObj)) {
      out.push({ path: p, kind: 'removed', before: formatVal(savedObj[k], k), after: '—' });
    } else {
      computeConfigDiff(savedObj[k], currentObj[k], p, out);
    }
  }
  return out;
}

/** Modal displaying color-coded config diffs before saving. */
export function openConfigDiffModal(diffItems = [], { onSave } = {}) {
  const existing = document.querySelector('.modal-backdrop.diff-modal');
  if (existing) existing.remove();
  const close = () => {
    document.removeEventListener('keydown', onKey);
    backdrop.remove();
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };

  const body = diffItems.length === 0
    ? h('p', { class: 'muted' }, t('diffEmpty'))
    : h(
        'div',
        { class: 'diff-viewer' },
        ...diffItems.map((it) =>
          h(
            'div',
            { class: `diff-item is-${it.kind}` },
            h('span', { class: `pill ${it.kind === 'added' ? 'ok' : it.kind === 'removed' ? 'bad' : 'warn'}` }, t(it.kind === 'added' ? 'diffAdded' : it.kind === 'removed' ? 'diffRemoved' : 'diffChanged')),
            h('code', { class: 'diff-code' }, it.path),
            h('div', { class: 'diff-code' }, it.kind === 'changed' ? `${it.before} → ${it.after}` : it.kind === 'added' ? it.after : it.before),
          ),
        ),
      );

  const backdrop = h(
    'div',
    { class: 'modal-backdrop diff-modal', onclick: (e) => { if (e.target === backdrop) close(); } },
    h(
      'div',
      { class: 'modal', role: 'dialog', 'aria-modal': 'true', style: 'max-width:720px;width:min(94vw,720px)' },
      h(
        'div',
        { class: 'modal-head' },
        h('strong', { class: 'k-ico' }, icon('gitCompare', 'ico-sm'), t('diffModalTitle')),
        h('button', { type: 'button', class: 'btn ghost icon-only', 'aria-label': t('cancel'), onclick: close }, icon('x', 'ico-sm')),
      ),
      h('div', { class: 'modal-body' }, body),
      h(
        'div',
        { class: 'modal-foot' },
        h('button', { type: 'button', class: 'btn ghost', onclick: close }, t('cancel')),
        onSave ? h('button', { type: 'button', class: 'btn primary', onclick: () => { close(); onSave(); } }, icon('save', 'ico-sm'), t('saveReload')) : null,
      ),
    ),
  );
  document.addEventListener('keydown', onKey);
  document.body.append(backdrop);
}

/** Sticky bottom bar shown while settings contain unsaved edits. */
export function createUnsavedBar({ onReviewDiff, onDiscard, onSave } = {}) {
  const countEl = h('span', { class: 'diff-count' }, t('unsaved'));
  const el = h(
    'div',
    { class: 'unsaved-bar', hidden: true, role: 'region', 'aria-live': 'polite' },
    h('div', { class: 'unsaved-bar-info' }, h('i', { class: 'dot warn pulse' }), countEl),
    h(
      'div',
      { class: 'unsaved-bar-actions' },
      h('button', { type: 'button', class: 'btn ghost', onclick: onDiscard }, t('discardChanges')),
      h('button', { type: 'button', class: 'btn', onclick: onReviewDiff }, icon('gitCompare', 'ico-sm'), t('reviewDiff')),
      h('button', { type: 'button', class: 'btn primary', onclick: onSave }, icon('save', 'ico-sm'), t('saveReload')),
    ),
  );
  return {
    el,
    update({ dirty = false, count = 0 } = {}) {
      el.hidden = !dirty;
      if (dirty) {
        countEl.textContent = count > 0 ? t('unsavedChangesCount', count) : t('unsaved');
      }
    },
  };
}

function getOrCreateHint(input) {
  const parent = input.parentElement;
  if (!parent) return null;
  let hint = parent.querySelector('.inline-hint[data-live-hint]');
  if (!hint) {
    hint = h('span', { class: 'inline-hint', 'data-live-hint': '1', hidden: true });
    parent.append(hint);
  }
  return hint;
}

/** Delegated live validation for cron, URL, and port inputs in settings. */
export function attachLiveFieldValidation(formBody, getLang = () => 'en') {
  const validateInput = (input, isBlur = false) => {
    if (!(input instanceof HTMLInputElement)) return;
    const mode = input.getAttribute('data-validate');
    if (!mode) return;
    const val = input.value.trim();
    const hint = getOrCreateHint(input);
    if (!hint) return;
    if (!val) {
      hint.hidden = true;
      return;
    }
    if (mode === 'cron') {
      const desc = describeCron(val, getLang());
      if (desc) {
        hint.className = 'inline-hint is-ok';
        hint.textContent = desc;
        hint.hidden = false;
      } else {
        hint.hidden = true;
      }
    } else if (mode === 'url' && isBlur) {
      let ok = false;
      try {
        const u = new URL(val);
        ok = u.protocol === 'http:' || u.protocol === 'https:';
      } catch {
        ok = false;
      }
      hint.className = ok ? 'inline-hint is-ok' : 'inline-hint is-bad';
      hint.textContent = t('invalidUrlHint');
      hint.hidden = ok;
    } else if (mode === 'port' && isBlur) {
      const n = Number(val);
      const ok = Number.isInteger(n) && n >= 1 && n <= 65535;
      hint.className = ok ? 'inline-hint is-ok' : 'inline-hint is-bad';
      hint.textContent = t('invalidPortHint');
      hint.hidden = ok;
    }
  };
  formBody.addEventListener('input', (e) => validateInput(e.target, false));
  formBody.addEventListener('blur', (e) => validateInput(e.target, true), true);
}

/** Inline "Test" button for Git repo or Health URL fields. */
export function createTestEndpointButton({ kind, getPayload, api }) {
  const resEl = h('span', { class: 'test-res muted', hidden: true });
  const btn = h(
    'button',
    {
      type: 'button',
      class: 'btn ghost',
      onclick: async () => {
        const payload = getPayload?.();
        if (!payload) return;
        btn.disabled = true;
        resEl.hidden = false;
        resEl.className = 'test-res muted';
        resEl.textContent = t('testingConn');
        try {
          const out = await api('settings/test', { method: 'POST', body: { kind, ...payload } });
          if (out?.ok) {
            resEl.className = 'test-res ok';
            resEl.textContent = t('testConnOk', out.latencyMs ?? 0);
          } else {
            resEl.className = 'test-res bad';
            resEl.textContent = t('testConnFail', out?.error || (out?.status ? `HTTP ${out.status}` : 'error'));
          }
        } catch (err) {
          resEl.className = 'test-res bad';
          resEl.textContent = t('testConnFail', err.message || 'error');
        } finally {
          btn.disabled = false;
        }
      },
    },
    t('testConnBtn'),
  );
  return { btn, resEl };
}
