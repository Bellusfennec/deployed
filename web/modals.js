import { t } from './i18n.js';
import { icon } from './icons.js';
import { openConfirmModal } from './ux-helpers.js'; import { h, showToast } from './views.js';

let api = null;

/** Injects the shared API helper from app.js to avoid circular imports. */
export function initModals(deps) {
  api = deps.api;
}
export function renderCommandCopyBar(cmd, hintText = t('doctorRunFixHint')) {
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

export function renderDoctorReport(rep, { projectId = null } = {}) {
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

export function openDeployRefModal(projectId, onDeploy = null) {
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

export function openNginxSnippetModal(projectId, overrides = null) {
  const existing = document.querySelector('.modal-backdrop.nginx-modal');
  if (existing) existing.remove();
  const backdrop = h('div', { class: 'modal-backdrop nginx-modal' });
  const close = () => backdrop.remove();
  const bodyEl = h('div', { class: 'modal-body' }, h('div', { class: 'muted small' }, 'Loading…'));
  const modal = h(
    'div',
    { class: 'modal-card modal-wide', onclick: (e) => e.stopPropagation() },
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
export function maintNginxStatus(projectId, overrides = {}, onChange = () => {}) {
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
                if (!(await openConfirmModal({ title: t('confirmMaintNginxRemoveTitle'), consequence: t('confirmMaintNginxRemoveDesc'), danger: true }))) return;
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

export function openEnvEditorModal(projectId) {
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

export function openDiskModal() {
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

/** Confirmation modal for updating deployed itself, showing current → target version and commits. */
export function openSelfUpdateModal() {
  const existing = document.querySelector('.modal-backdrop.self-update-modal');
  if (existing) existing.remove();
  const backdrop = h('div', { class: 'modal-backdrop self-update-modal' });
  const onEsc = (e) => {
    if (e.key === 'Escape') close();
  };
  const close = () => {
    document.removeEventListener('keydown', onEsc);
    backdrop.remove();
  };
  document.addEventListener('keydown', onEsc);

  const bodyEl = h('div', { class: 'modal-body' }, h('div', { class: 'muted small' }, t('selfUpdateChecking')));
  const checkBtn = h(
    'button',
    { type: 'button', class: 'btn ghost', onclick: () => load(true) },
    icon('refresh', 'ico-sm'),
    t('selfUpdateCheckAgain'),
  );
  const cancelBtn = h('button', { type: 'button', class: 'btn ghost', onclick: close }, t('cancel'));
  const confirmBtn = h(
    'button',
    { type: 'button', class: 'btn primary', disabled: true },
    icon('refresh', 'ico-sm'),
    t('updateBtn'),
  );

  let currentState = null;

  const renderState = (data) => {
    currentState = data;
    const remote = data?.remote || null;
    const running = data?.running || data?.disk || {};
    const cur = remote?.current || { version: running.version || '?', hash: running.hash || '' };
    const latest = remote?.latest || cur;
    const available = Boolean(remote?.available);
    const stale = Boolean(data?.stale);

    const compareCard = h(
      'div',
      { class: 'ver-compare' },
      h(
        'div',
        { class: 'ver-box' },
        h('span', { class: 'small muted' }, t('selfUpdateCurrent')),
        h('strong', { class: 'ver-num mono' }, `v${cur.version || '?'}`),
        cur.hash ? h('code', { class: 'small muted mono' }, cur.hash) : null,
      ),
      h('div', { class: 'ver-arrow', 'aria-hidden': 'true' }, '→'),
      h(
        'div',
        { class: `ver-box${available ? ' is-target' : ''}` },
        h('span', { class: 'small muted' }, t('selfUpdateTarget')),
        h('strong', { class: 'ver-num mono' }, `v${latest.version || '?'}`),
        latest.hash ? h('code', { class: 'small muted mono' }, latest.hash) : null,
        available
          ? h('span', { class: 'pill success' }, t('selfUpdateBehind', remote.behind))
          : stale
            ? h('span', { class: 'pill failed' }, t('notRestarted'))
            : h('span', { class: 'pill muted' }, t('selfUpdateUpToDate')),
      ),
    );

    const parts = [
      h(
        'div',
        { class: 'self-update-scope' },
        icon('shieldCheck', 'ico-sm'),
        h('span', { class: 'small' }, t('selfUpdateScope')),
      ),
      compareCard,
    ];

    if (remote?.error) {
      parts.push(h('div', { class: 'toast-error small' }, remote.error));
    }

    if (available && Array.isArray(remote.commits) && remote.commits.length > 0) {
      parts.push(
        h(
          'div',
          { class: 'ver-commits-wrap' },
          h('div', { class: 'small muted' }, t('selfUpdateCommits', remote.behind)),
          h(
            'ul',
            { class: 'ver-commits' },
            ...remote.commits.map((c) =>
              h(
                'li',
                null,
                h('code', { class: 'mono small' }, c.hash),
                h('span', { class: 'small' }, c.subject || '—'),
              ),
            ),
          ),
        ),
      );
    }

    bodyEl.replaceChildren(...parts);
    confirmBtn.disabled = !available && !stale;
    confirmBtn.replaceChildren(
      icon('refresh', 'ico-sm'),
      available ? t('selfUpdateConfirm', `v${latest.version}`) : t('updateBtn'),
    );
  };

  const load = async (force = false) => {
    checkBtn.disabled = true;
    confirmBtn.disabled = true;
    bodyEl.replaceChildren(
      h(
        'div',
        { class: 'self-update-scope' },
        icon('shieldCheck', 'ico-sm'),
        h('span', { class: 'small' }, t('selfUpdateScope')),
      ),
      h('div', { class: 'muted small' }, t('selfUpdateChecking')),
    );
    try {
      const data = await api(`self-update/check${force ? '?force=1' : ''}`, { timeoutMs: 20000 });
      renderState(data);
    } catch (err) {
      bodyEl.replaceChildren(h('div', { class: 'toast-error' }, err.message));
    } finally {
      checkBtn.disabled = false;
    }
  };

  confirmBtn.addEventListener('click', async () => {
    if (confirmBtn.disabled || !currentState) return;
    confirmBtn.disabled = true;
    cancelBtn.disabled = true;
    checkBtn.disabled = true;
    confirmBtn.replaceChildren(icon('refresh', 'ico-sm spin'), t('updating'));
    try {
      await api('self-update', { method: 'POST', timeoutMs: 65000 });
      showToast(t('updating'), 'info');
      setTimeout(() => location.reload(), 2200);
    } catch (err) {
      showToast(err.message, 'bad');
      confirmBtn.disabled = false;
      cancelBtn.disabled = false;
      checkBtn.disabled = false;
      confirmBtn.replaceChildren(icon('refresh', 'ico-sm'), t('updateBtn'));
    }
  });

  const card = h(
    'div',
    { class: 'modal-card', onclick: (e) => e.stopPropagation() },
    h(
      'div',
      { class: 'modal-head' },
      h('span', { class: 'k-ico' }, icon('refresh', 'ico-sm'), t('selfUpdateTitle')),
      h('button', { type: 'button', class: 'btn ghost', onclick: close }, '×'),
    ),
    bodyEl,
    h('div', { class: 'modal-foot' }, checkBtn, h('div', { class: 'k-ico' }, cancelBtn, confirmBtn)),
  );
  backdrop.addEventListener('click', close);
  backdrop.append(card);
  document.body.append(backdrop);
  load(true);
}
