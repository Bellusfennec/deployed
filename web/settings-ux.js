import { t } from './i18n.js';
import { icon } from './icons.js';
import { PROJECT_PRESETS } from './ux-helpers.js';
import { h, helpTip } from './views.js';

/** Collapsible settings section with icon, optional tooltip, badge, and state key. */
export function collapsibleSection(title, icoName, content, { open = false, badge = null, tip = null, secKey = null } = {}) {
  const attrs = { class: 'form-section' };
  if (secKey) attrs['data-sec-key'] = secKey;
  const details = h(
    'details',
    attrs,
    h(
      'summary',
      { class: 'form-section-head' },
      h('span', { class: 'k-ico' }, icoName ? icon(icoName, 'ico-sm') : null, h('span', null, title), tip ? helpTip(tip) : null),
      badge ? h('span', { class: 'pill muted small' }, badge) : null,
    ),
    h('div', { class: 'form-section-body' }, content),
  );
  if (open) details.open = true;
  return details;
}

/** Preserves open/closed state of <details data-sec-key> across re-renders. */
export function preserveOpenSections(rootEl, fn) {
  const openMap = new Map();
  if (rootEl) {
    for (const d of rootEl.querySelectorAll('details[data-sec-key]')) {
      openMap.set(d.getAttribute('data-sec-key'), d.open);
    }
  }
  fn();
  if (rootEl && openMap.size > 0) {
    for (const d of rootEl.querySelectorAll('details[data-sec-key]')) {
      const key = d.getAttribute('data-sec-key');
      if (openMap.has(key)) d.open = openMap.get(key);
    }
  }
}

/** Live search/filter bar for settings panes. */
export function createSettingsSearchInput(formBodyEl) {
  const input = h('input', {
    type: 'search',
    class: 'settings-search-input',
    placeholder: t('settingsSearchPlaceholder'),
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const clearBtn = h('button', { type: 'button', class: 'btn ghost icon-only', hidden: true, 'aria-label': t('cancel') }, icon('x', 'ico-sm'));

  const applyFilter = () => {
    const q = input.value.trim().toLowerCase();
    clearBtn.hidden = !q;
    for (const row of formBodyEl.querySelectorAll('.form-row, .prefs-row .form-check')) {
      if (!q) {
        row.hidden = false;
        continue;
      }
      const txt = `${row.textContent || ''} ${[...row.querySelectorAll('input')].map((i) => i.placeholder || '').join(' ')}`.toLowerCase();
      row.hidden = !txt.includes(q);
    }
    for (const sec of formBodyEl.querySelectorAll('details.form-section')) {
      if (!q) {
        sec.hidden = false;
        continue;
      }
      const head = (sec.querySelector('summary')?.textContent || '').toLowerCase();
      const anyVisible = [...sec.querySelectorAll('.form-row, .prefs-row .form-check')].some((el) => !el.hidden);
      const secText = (sec.textContent || '').toLowerCase();
      const match = head.includes(q) || anyVisible || secText.includes(q);
      sec.hidden = !match;
      if (match) sec.open = true;
    }
  };

  input.addEventListener('input', applyFilter);
  clearBtn.addEventListener('click', () => {
    input.value = '';
    applyFilter();
    input.focus();
  });

  return h('div', { class: 'settings-search' }, icon('search', 'ico-sm'), input, clearBtn);
}

/** Snapshot of restart/access-critical server config fields. */
export function snapshotCriticalConfig(rawCfg) {
  return JSON.stringify({
    host: rawCfg?.listen?.host ?? '127.0.0.1',
    port: rawCfg?.listen?.port ?? 6767,
    basePath: rawCfg?.basePath ?? '',
    allowedHosts: rawCfg?.allowedHosts ?? [],
    dataDir: rawCfg?.dataDir ?? 'data',
  });
}

/** Live warning banners for auth: false and critical network/path changes. */
export function createServerWarningsController(getRawCfg, getInitialSnap) {
  const wrap = h('div', { class: 'settings-warnings' });
  const update = () => {
    const rawCfg = getRawCfg();
    if (!rawCfg) {
      wrap.replaceChildren();
      return;
    }
    const items = [];
    const authDisabled = rawCfg.auth === false || rawCfg.auth?.enabled === false;
    if (authDisabled) {
      items.push(
        h(
          'div',
          { class: 'settings-warn-banner is-bad' },
          icon('alertTriangle', 'ico-sm'),
          h('div', null, h('strong', null, t('authDisabledWarnTitle')), h('div', { class: 'small' }, t('authDisabledWarnDesc'))),
        ),
      );
    }
    const initialSnap = getInitialSnap();
    if (initialSnap && snapshotCriticalConfig(rawCfg) !== initialSnap) {
      items.push(
        h(
          'div',
          { class: 'settings-warn-banner is-warn' },
          icon('info', 'ico-sm'),
          h('span', { class: 'small' }, t('criticalChangeWarn')),
        ),
      );
    }
    wrap.replaceChildren(...items);
  };
  return { el: wrap, update };
}

/** Modal picker for adding a new project from a preset with ID validation. */
export function openPresetPickerModal(existingIds = [], onSelect) {
  const existing = document.querySelector('.modal-backdrop.preset-modal');
  if (existing) existing.remove();

  const idSet = new Set(existingIds);
  let selectedPreset = PROJECT_PRESETS[0].id;

  const idInput = h('input', {
    type: 'text',
    class: 'preset-id-input',
    placeholder: 'my-app',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const errEl = h('div', { class: 'small bad', hidden: true });

  const presetCards = PROJECT_PRESETS.map((pr) => {
    const card = h(
      'button',
      {
        type: 'button',
        class: `preset-card${pr.id === selectedPreset ? ' active' : ''}`,
        onclick: () => {
          selectedPreset = pr.id;
          presetCards.forEach((c, idx) => c.classList.toggle('active', PROJECT_PRESETS[idx].id === selectedPreset));
        },
      },
      h('div', { class: 'preset-card-head k-ico' }, icon(pr.ico, 'ico-sm'), h('strong', null, pr.label)),
      h('div', { class: 'small muted' }, t(pr.descKey)),
    );
    return card;
  });

  const close = () => {
    document.removeEventListener('keydown', onKey);
    backdrop.remove();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') close();
  };

  const submit = () => {
    const id = idInput.value.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/u.test(id)) {
      errEl.textContent = t('presetPickerIdError');
      errEl.hidden = false;
      idInput.focus();
      return;
    }
    if (idSet.has(id)) {
      errEl.textContent = t('presetPickerIdDup');
      errEl.hidden = false;
      idInput.focus();
      return;
    }
    close();
    onSelect?.(selectedPreset, id);
  };

  idInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    }
  });

  const backdrop = h(
    'div',
    {
      class: 'modal-backdrop preset-modal',
      onclick: (e) => {
        if (e.target === backdrop) close();
      },
    },
    h(
      'div',
      { class: 'modal preset-dialog', role: 'dialog', 'aria-modal': 'true' },
      h(
        'div',
        { class: 'modal-head' },
        h('strong', { class: 'k-ico' }, icon('plus', 'ico-sm'), t('presetPickerTitle')),
        h('button', { type: 'button', class: 'btn ghost icon-only', 'aria-label': t('cancel'), onclick: close }, icon('x', 'ico-sm')),
      ),
      h(
        'div',
        { class: 'modal-body' },
        h('div', { class: 'form-row' }, h('label', null, t('presetPickerIdLabel')), idInput, errEl),
        h('div', { class: 'preset-grid' }, ...presetCards),
      ),
      h(
        'div',
        { class: 'modal-foot' },
        h('button', { type: 'button', class: 'btn ghost', onclick: close }, t('cancel')),
        h('button', { type: 'button', class: 'btn primary', onclick: submit }, icon('plus', 'ico-sm'), t('addProject')),
      ),
    ),
  );

  document.addEventListener('keydown', onKey);
  document.body.append(backdrop);
  setTimeout(() => idInput.focus(), 0);
}
