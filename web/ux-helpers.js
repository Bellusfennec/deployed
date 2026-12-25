import { t } from './i18n.js';
import { icon } from './icons.js';
import { renderCommandCopyBar } from './modals.js';
import { h } from './views.js';

/** Styled confirmation modal returning Promise<boolean>; focuses Cancel for dangerous actions. */
export function openConfirmModal({
  title,
  message = '',
  consequence = '',
  confirmLabel = null,
  cancelLabel = null,
  danger = false,
  ico = 'alertTriangle',
} = {}) {
  return new Promise((resolve) => {
    const existing = document.querySelector('.modal-backdrop.confirm-modal');
    if (existing) existing.remove();

    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKey);
      backdrop.remove();
      resolve(val);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
      }
    };

    const cancelBtn = h(
      'button',
      { type: 'button', class: 'btn ghost', onclick: () => finish(false) },
      cancelLabel || t('cancel'),
    );
    const okBtn = h(
      'button',
      {
        type: 'button',
        class: `btn ${danger ? 'danger' : 'primary'}`,
        onclick: () => finish(true),
      },
      confirmLabel || (danger ? t('confirmDangerBtn') : t('confirmProceedBtn')),
    );

    const backdrop = h(
      'div',
      {
        class: 'modal-backdrop confirm-modal',
        onclick: (e) => {
          if (e.target === backdrop) finish(false);
        },
      },
      h(
        'div',
        { class: 'modal confirm-dialog', role: 'alertdialog', 'aria-modal': 'true' },
        h(
          'div',
          { class: 'modal-head' },
          h(
            'div',
            { class: `confirm-title k-ico${danger ? ' is-danger' : ''}` },
            icon(ico, 'ico-sm'),
            h('strong', null, title),
          ),
          h('button', { type: 'button', class: 'btn ghost icon-only', 'aria-label': t('cancel'), onclick: () => finish(false) }, icon('x', 'ico-sm')),
        ),
        h(
          'div',
          { class: 'modal-body confirm-body' },
          message ? h('p', { class: 'confirm-msg' }, message) : null,
          consequence ? h('div', { class: `confirm-consequence${danger ? ' is-danger' : ''}` }, icon('info', 'ico-sm'), h('span', null, consequence)) : null,
        ),
        h('div', { class: 'modal-foot' }, cancelBtn, okBtn),
      ),
    );

    document.addEventListener('keydown', onKey);
    document.body.append(backdrop);
    setTimeout(() => (danger ? cancelBtn : okBtn).focus(), 0);
  });
}

/** Friendly onboarding view rendered when no projects are configured yet. */
export function renderEmptyPanelView({ allowConfigEdit = false, onAddProject = null } = {}) {
  return h(
    'main',
    { class: 'scroll' },
    h(
      'section',
      { class: 'empty-panel-card' },
      h('div', { class: 'empty-panel-ico' }, icon('rocket', 'ico-md')),
      h('h2', null, t('emptyPanelTitle')),
      h('p', { class: 'muted' }, t('emptyPanelDesc')),
      allowConfigEdit
        ? h(
            'div',
            { class: 'empty-panel-actions' },
            h(
              'button',
              { type: 'button', class: 'btn primary', onclick: () => onAddProject?.() },
              icon('plus', 'ico-sm'),
              t('emptyPanelAddBtn'),
            ),
          )
        : null,
      h(
        'div',
        { class: 'empty-panel-cli' },
        h('div', { class: 'small muted' }, t('emptyPanelCliHint')),
        renderCommandCopyBar('sudo deployed add'),
      ),
    ),
  );
}

/** Converts common 5-field cron expressions into human-readable RU/EN text. */
export function describeCron(expr, lang = 'en') {
  const parts = String(expr ?? '').trim().split(/\s+/u);
  if (parts.length !== 5) return null;
  const [min, hr, dom, mon, dow] = parts;
  const ru = lang === 'ru';
  const pad = (n) => String(n).padStart(2, '0');

  if (min === '*' && hr === '*' && dom === '*' && mon === '*' && dow === '*') {
    return ru ? 'Каждую минуту' : 'Every minute';
  }
  const everyMin = /^\*\/(\d+)$/u.exec(min);
  if (everyMin && hr === '*' && dom === '*' && mon === '*' && dow === '*') {
    const n = Number(everyMin[1]);
    return ru ? `Каждые ${n} мин` : `Every ${n} minutes`;
  }
  const everyHr = /^\*\/(\d+)$/u.exec(hr);
  if (/^\d+$/u.test(min) && everyHr && dom === '*' && mon === '*' && dow === '*') {
    const n = Number(everyHr[1]);
    return ru ? `Каждые ${n} ч в :${pad(min)}` : `Every ${n} hours at :${pad(min)}`;
  }
  if (/^\d+$/u.test(min) && hr === '*' && dom === '*' && mon === '*' && dow === '*') {
    return ru ? `Каждый час в :${pad(min)}` : `Hourly at :${pad(min)}`;
  }
  if (/^\d+$/u.test(min) && /^\d+$/u.test(hr) && dom === '*' && mon === '*' && dow === '*') {
    return ru ? `Каждый день в ${pad(hr)}:${pad(min)}` : `Daily at ${pad(hr)}:${pad(min)}`;
  }
  if (/^\d+$/u.test(min) && /^\d+$/u.test(hr) && dom === '*' && mon === '*' && /^[0-7]$/u.test(dow)) {
    const d = Number(dow) % 7;
    const daysEn = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];
    const daysRu = ['по воскресеньям', 'по понедельникам', 'по вторникам', 'по средам', 'по четвергам', 'по пятницам', 'по субботам'];
    return ru ? `Еженедельно ${daysRu[d]} в ${pad(hr)}:${pad(min)}` : `${daysEn[d]} at ${pad(hr)}:${pad(min)}`;
  }
  if (/^\d+$/u.test(min) && /^\d+$/u.test(hr) && /^\d+$/u.test(dom) && mon === '*' && dow === '*') {
    return ru ? `${dom}-го числа каждого месяца в ${pad(hr)}:${pad(min)}` : `Monthly on day ${dom} at ${pad(hr)}:${pad(min)}`;
  }
  return null;
}

/** Compact dropdown menu button for secondary actions. */
export function createActionMenu(label, items = []) {
  const validItems = items.filter(Boolean);
  if (validItems.length === 0) return null;

  const pop = h('div', { class: 'action-menu-pop', role: 'menu', hidden: true });
  const trigger = h(
    'button',
    { type: 'button', class: 'btn ghost action-menu-btn', 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
    label,
    icon('chevronDown', 'ico-sm'),
  );
  const wrap = h('div', { class: 'action-menu' }, trigger, pop);

  const close = () => {
    pop.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('click', onDocClick);
    document.removeEventListener('keydown', onKey);
  };
  const onDocClick = (e) => {
    if (!wrap.contains(e.target)) close();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') close();
  };

  pop.append(
    ...validItems.map((it) =>
      h(
        'button',
        {
          type: 'button',
          class: `action-menu-item${it.danger ? ' is-danger' : ''}`,
          role: 'menuitem',
          disabled: Boolean(it.disabled),
          title: it.title || '',
          onclick: () => {
            close();
            it.onClick?.();
          },
        },
        it.ico ? icon(it.ico, 'ico-sm') : null,
        h('span', null, it.label),
      ),
    ),
  );

  trigger.onclick = (e) => {
    e.stopPropagation();
    const opening = pop.hidden;
    if (opening) {
      pop.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      document.addEventListener('click', onDocClick);
      document.addEventListener('keydown', onKey);
    } else {
      close();
    }
  };
  return wrap;
}

export const PROJECT_PRESETS = [
  { id: 'node-inplace', label: 'node-inplace', ico: 'code', descKey: 'presetNodeInplaceDesc' },
  { id: 'node-releases', label: 'node-releases', ico: 'layers', descKey: 'presetNodeReleasesDesc' },
  { id: 'python-systemd', label: 'python-systemd', ico: 'terminal', descKey: 'presetPythonDesc' },
  { id: 'docker-compose', label: 'docker-compose', ico: 'box', descKey: 'presetDockerDesc' },
  { id: 'custom', label: 'custom', ico: 'wrench', descKey: 'presetCustomDesc' },
];

export function createProjectFromPreset(presetId, projectId) {
  const id = projectId.trim();
  const base = {
    id,
    name: id,
    repo: `https://github.com/org/${id}.git`,
    branch: 'main',
    pollSeconds: 30,
    autoDeploy: true,
  };
  if (presetId === 'node-releases') {
    return {
      ...base,
      strategy: 'releases',
      release: { dir: `/var/www/${id}`, link: 'current', keep: 5, restart: `sudo systemctl restart ${id}` },
      steps: [
        { name: 'install', run: 'npm ci --omit=dev' },
        { name: 'build', run: 'npm run build' },
      ],
    };
  }
  if (presetId === 'python-systemd') {
    return {
      ...base,
      strategy: 'command',
      workdir: `/opt/${id}`,
      autoRollback: 'onHealthFail',
      steps: [
        { name: 'install', run: 'pip install -r requirements.txt' },
        { name: 'restart', run: `sudo systemctl restart ${id}` },
      ],
    };
  }
  if (presetId === 'docker-compose') {
    return {
      ...base,
      strategy: 'command',
      workdir: `/opt/${id}`,
      autoRollback: 'onHealthFail',
      steps: [
        { name: 'build', run: 'docker compose build' },
        { name: 'up', run: 'docker compose up -d' },
      ],
    };
  }
  if (presetId === 'custom') {
    return {
      ...base,
      strategy: 'command',
      workdir: `/opt/${id}`,
      autoRollback: 'onHealthFail',
      steps: [{ name: 'deploy', run: './scripts/deploy.sh', timeoutSec: 1800 }],
    };
  }
  return {
    ...base,
    strategy: 'command',
    workdir: `/opt/${id}`,
    autoRollback: 'onHealthFail',
    steps: [
      { name: 'install', run: 'npm install' },
      { name: 'build', run: 'npm run build' },
      { name: 'restart', run: `sudo systemctl restart ${id}` },
    ],
  };
}
