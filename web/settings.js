import { fmtDateTime, fmtRelative, getLang, t } from './i18n.js';
import { icon } from './icons.js';
import { h, helpTip, showToast } from './views.js';
import { maintNginxStatus, openNginxSnippetModal, renderCommandCopyBar, renderDoctorReport } from './modals.js';
import { collapsibleSection, createServerWarningsController, createSettingsSearchInput, openPresetPickerModal, preserveOpenSections, snapshotCriticalConfig } from './settings-ux.js';
import { attachLiveFieldValidation, computeConfigDiff, createTestEndpointButton, createUnsavedBar, openConfigDiffModal } from './settings-diff.js';
import { createProjectFromPreset, openConfirmModal } from './ux-helpers.js';
export function settingsView(hdr, { api, getMeta, setMeta, applyUiConfig, setTimezone, setGuardLeave }) {
  let meta = getMeta();
  let mode = 'form'; // 'form' | 'json'
  let formTab = (meta?.projects?.length ?? 0) === 0 ? 'projects' : 'server'; // 'server' | 'monitor' | 'projects'
  let activeProjIdx = 0; // index into rawCfg.projects, or -1 for all
  let rawCfg = null;
  let savedSnapshotJson = '';
  let initialCriticalSnap = '';
  let savedAuthObj = null;
  let dirty = false;

  const errEl = h('div', { class: 'toast-error', hidden: true });
  const dirtyBadge = h('span', { class: 'dirty-badge', hidden: true }, `• ${t('unsaved')}`);
  const serverWarnings = createServerWarningsController(() => rawCfg, () => initialCriticalSnap);
  let discardBtn = null;
  let settingsBar = null;
  let unsavedBar = null;
  const currentConfigDiff = () => {
    if (!savedSnapshotJson) return [];
    try {
      const saved = JSON.parse(savedSnapshotJson);
      const cur = mode === 'json' ? JSON.parse(editor.value) : rawCfg;
      return cur ? computeConfigDiff(saved, cur) : [];
    } catch { return []; }
  };
  const setDirty = (val) => {
    dirty = Boolean(val);
    dirtyBadge.hidden = !dirty;
    if (discardBtn) discardBtn.hidden = !dirty;
    saveBtn.hidden = dirty;
    settingsBar?.classList.toggle('is-dirty', dirty);
    unsavedBar?.update({ dirty, count: dirty ? currentConfigDiff().length : 0 });
    serverWarnings.update();
  };
  const onBeforeUnload = (e) => {
    if (!dirty) return;
    e.preventDefault();
    e.returnValue = '';
  };
  window.addEventListener('beforeunload', onBeforeUnload);
  setGuardLeave(() => !dirty || confirm(t('unsavedLeaveConfirm')));

  const formTabBtn = h('button', { type: 'button', class: 'active', onclick: () => switchMode('form') }, icon('layout', 'ico-sm'), t('tabForm'));
  const jsonTabBtn = h('button', { type: 'button', onclick: () => switchMode('json') }, icon('code', 'ico-sm'), t('tabJson'));
  const segTabs = h('div', { class: 'seg-tabs' }, formTabBtn, jsonTabBtn);

  const subTabKeys = ['server', 'monitor', 'projects', 'jobs', 'fleet'];
  const subTabCounts = {};
  const subTabBtns = subTabKeys.map((key) => {
    const countEl = ['projects', 'jobs', 'fleet'].includes(key) ? h('span', { class: 'tab-count' }) : null;
    if (countEl) subTabCounts[key] = countEl;
    return h(
      'button',
      {
        type: 'button',
        class: key === formTab ? 'active' : '',
        onclick: () => {
          formTab = key;
          subTabBtns.forEach((b, idx) => b.classList.toggle('active', subTabKeys[idx] === formTab));
          syncFormTabVisibility();
        },
      },
      icon(key === 'server' ? 'server' : key === 'monitor' ? 'activity' : key === 'jobs' ? 'clock' : key === 'fleet' ? 'globe' : 'box', 'ico-sm'),
      t(key === 'server' ? 'settingsTabServer' : key === 'monitor' ? 'settingsTabMonitor' : key === 'jobs' ? 'settingsTabJobs' : key === 'fleet' ? 'settingsTabFleet' : 'settingsTabProjects'),
      countEl,
    );
  });
  const updateSubTabCounts = () => {
    if (subTabCounts.projects) subTabCounts.projects.textContent = `(${rawCfg?.projects?.length ?? 0})`;
    if (subTabCounts.jobs) subTabCounts.jobs.textContent = `(${rawCfg?.jobs?.length ?? 0})`;
    if (subTabCounts.fleet) subTabCounts.fleet.textContent = `(${rawCfg?.fleet?.nodes?.length ?? 0})`;
  };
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
    const portIn = h('input', { type: 'number', min: '1', max: '65535', 'data-validate': 'port', value: String(listen.port ?? 6767), oninput: (e) => { listen.port = Number(e.target.value) || 6767; } });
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
      'section', { class: 'form-card' },
      h('h3', null, h('span', { class: 'k-ico' }, icon('palette', 'ico-sm'), t('settingsTabServer'))),
      collapsibleSection(t('settingsSecUi'), 'palette', h('div', null,
        h('div', { class: 'form-grid' },
          h('div', { class: 'form-row' }, h('label', null, t('uiTitleLabel')), titleIn),
          h('div', { class: 'form-row' }, h('label', null, t('uiThemeDefault')), themeSel),
          h('div', { class: 'form-row' }, h('label', null, t('defaultLang')), langCfgSel),
          h('div', { class: 'form-row' }, h('label', null, t('timezone')), tzCfg),
          h('div', { class: 'form-row' }, h('label', null, t('foldLines'), helpTip(t('helpFoldLogs'))), foldLinesIn),
          h('div', { class: 'form-row' }, h('label', null, t('foldShow')), foldShowIn),
          h('div', { class: 'form-row span-2' }, h('label', null, t('customCss')), customCssIn),
        ),
        colorPalette,
        subSection(t('linksSection'), (ui.links || []).length, linksBox),
        subSection(t('logRulesSection'), (ui.logRules || []).length, rulesBox),
      ), { open: true, secKey: 'srv-ui' }),
      collapsibleSection(t('settingsSecNet'), 'shieldCheck', h('div', null,
        h('div', { class: 'form-grid' },
          h('div', { class: 'form-row' }, h('label', null, t('authMode')), authSel),
          h('div', { class: 'form-row' }, h('label', null, t('serverHost')), listenHostIn),
          h('div', { class: 'form-row' }, h('label', null, t('serverPort')), portIn),
          h('div', { class: 'form-row' }, h('label', null, t('basePath'), helpTip(t('helpBasePath'), { below: true })), baseIn),
          h('div', { class: 'form-row' }, h('label', null, t('cookieSecure'), helpTip(t('helpCookieSecure'))), cookieSecSel),
          h('div', { class: 'form-row span-2' }, h('label', null, t('allowedHosts'), helpTip(t('helpAllowedHosts'))), hostsIn),
        ),
        h('div', { class: 'prefs-row' }, h('label', { class: 'form-check' }, trustProxyIn, t('trustProxy'), helpTip(t('helpTrustProxy')))),
      ), { open: true, secKey: 'srv-net' }),
      collapsibleSection(t('settingsSecDaemon'), 'server', h('div', null,
        h('div', { class: 'form-grid' },
          h('div', { class: 'form-row' }, h('label', null, t('dataDir'), helpTip(t('helpDataDir'))), dataDirIn),
          h('div', { class: 'form-row' }, h('label', null, t('concurrency'), helpTip(t('helpConcurrency'))), concIn),
        ),
        h('div', { class: 'prefs-row' },
          h('label', { class: 'form-check' }, autoRel, t('autoReload'), helpTip(t('helpAutoReload'))),
          h('label', { class: 'form-check' }, webUp, t('webUpdate'), helpTip(t('helpAllowWebUpdate'))),
        ),
      ), { open: false, secKey: 'srv-daemon' }),
    );

    const pubStatusObj =
      mon.publicStatus && typeof mon.publicStatus === 'object'
        ? mon.publicStatus
        : mon.publicStatus === true
          ? { enabled: true }
          : { enabled: false };
    mon.publicStatus = pubStatusObj;
    const pubStatusDetails = pubStatusObj.enabled === true
      ? [
          h('div', { class: 'form-row' }, h('label', null, t('publicStatusTitle')), h('input', { type: 'text', value: pubStatusObj.title || '', placeholder: ui.title || 'Status', oninput: (e) => { if (e.target.value.trim()) pubStatusObj.title = e.target.value.trim(); else delete pubStatusObj.title; } })),
          h('div', { class: 'form-row' }, h('label', null, t('publicStatusDesc')), h('input', { type: 'text', value: pubStatusObj.description || '', placeholder: 'Service status & uptime', oninput: (e) => { if (e.target.value.trim()) pubStatusObj.description = e.target.value.trim(); else delete pubStatusObj.description; } })),
          h('div', { class: 'form-row span-2' }, h('div', { class: 'k-ico' },
            h('a', { class: 'btn ghost', href: 'status', target: '_blank', rel: 'noopener noreferrer' }, icon('externalLink', 'ico-sm'), t('statusOpenLink')),
            h('button', { type: 'button', class: 'btn ghost', onclick: () => { const pid = rawCfg.projects?.[0]?.id; const base = `${location.origin}${location.pathname.replace(/\/+$/u, '')}`; const md = pid ? `![${pid} status](${base}/api/badge/${encodeURIComponent(pid)}.svg)` : `![status](${base}/api/badge.svg)`; navigator.clipboard?.writeText(md).then(() => showToast(t('badgeCopied'), 'ok')).catch(() => {}); } }, icon('copy', 'ico-sm'), t('copyBadge')),
          )),
        ]
      : [];
    const pubStatusBox = h('div', { class: 'form-grid' },
      h('div', { class: 'form-row span-2' }, h('label', { class: 'form-check' }, h('input', { type: 'checkbox', checked: pubStatusObj.enabled === true, onchange: (e) => { pubStatusObj.enabled = e.target.checked; renderForm(); } }), t('publicStatusEnabled'))),
      ...pubStatusDetails,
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
      collapsibleSection(t('monHostSection'), 'cpu', hostBox, { secKey: 'mon-host', open: monHost.enabled !== false }),
      collapsibleSection(t('monExternalSection'), 'globe', extBox, { secKey: 'mon-ext' }),
      collapsibleSection(t('monLanTargetsSection'), 'server', lanBox, { secKey: 'mon-lan', badge: (mon.lanTargets || []).length || null }),
      collapsibleSection(t('publicStatusSection'), 'shieldCheck', pubStatusBox, { secKey: 'mon-pub', badge: pubStatusObj.enabled ? 'on' : null }),
      collapsibleSection(t('globalUnitsSection'), 'terminal', gUnitsBox, { secKey: 'mon-units', badge: (mon.units || []).length || null }),
      collapsibleSection(t('globalLogsSection'), 'fileText', gLogsBox, { secKey: 'mon-logs', badge: Object.keys(mon.logs || {}).length || null }),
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
              const targetList = (p[field] = p[field] || []);
              targetList.push({ name: 'step', run: 'echo ok' });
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
        h('h3', null,
          h('span', { class: 'k-ico' }, icon('box', 'ico-sm'), `${p.id || 'project'}`, h('span', { class: 'pill muted small' }, `${strat} · ${p.branch || 'main'}`)),
          h('button', { type: 'button', class: 'btn ghost danger-hover', onclick: async () => { if (!(await openConfirmModal({ title: t('confirmDeleteProjTitle', p.id || 'project'), consequence: t('confirmDeleteProjDesc'), danger: true }))) return; rawCfg.projects.splice(pIdx, 1); if (activeProjIdx >= rawCfg.projects.length) activeProjIdx = Math.max(0, rawCfg.projects.length - 1); renderForm(); setDirty(true); } }, icon('trash', 'ico-sm'), t('remove')),
        ),
        h('div', { class: 'form-grid' },
          h('div', { class: 'form-row' }, h('label', null, t('projName')), h('input', { type: 'text', value: p.name || p.id || '', oninput: (e) => { p.name = e.target.value; } })),
          h('div', { class: 'form-row' }, h('label', null, t('projBranch')), h('input', { type: 'text', value: p.branch || 'main', oninput: (e) => { p.branch = e.target.value; } })),
          (() => {
            const repoTest = createTestEndpointButton({ kind: 'git', getPayload: () => ({ repo: p.repo, branch: p.branch }), api });
            return h('div', { class: 'form-row span-2' }, h('label', null, t('projRepo')), h('div', { class: 'field-with-test' }, h('input', { type: 'text', value: p.repo || '', oninput: (e) => { p.repo = e.target.value; } }), repoTest.btn, repoTest.resEl));
          })(),
          h('div', { class: 'form-row' }, h('label', null, t('projStrategy'), helpTip(t('helpStrategy'))), h('select', { onchange: (e) => { p.strategy = e.target.value; if (p.strategy === 'releases') p.release = p.release || { dir: `/var/www/${p.id}` }; else p.workdir = p.workdir || `/opt/${p.id}`; renderForm(); } }, h('option', { value: 'command', selected: strat === 'command' }, 'command'), h('option', { value: 'releases', selected: strat === 'releases' }, 'releases')), h('span', { class: 'inline-hint' }, t(strat === 'releases' ? 'stratReleasesHint' : 'stratCommandHint'))),
          strat === 'command'
            ? h('div', { class: 'form-row' }, h('label', null, t('projWorkdir')), h('input', { type: 'text', value: p.workdir || '', oninput: (e) => { p.workdir = e.target.value; } }))
            : h('div', { class: 'form-row' }, h('label', null, t('projReleaseDir')), h('input', { type: 'text', value: rel.dir || '', oninput: (e) => { rel.dir = e.target.value; } })),
          strat === 'releases' ? h('div', { class: 'form-row' }, h('label', null, t('releaseLink')), h('input', { type: 'text', value: rel.link || 'current', oninput: (e) => { rel.link = e.target.value || 'current'; } })) : null,
          strat === 'releases' ? h('div', { class: 'form-row' }, h('label', null, t('releaseKeep')), h('input', { type: 'number', min: '2', value: String(rel.keep ?? 3), oninput: (e) => { rel.keep = Math.max(2, Number(e.target.value) || 3); } })) : null,
          strat === 'releases' ? h('div', { class: 'form-row span-2' }, h('label', null, t('releaseRestart')), h('input', { type: 'text', value: rel.restart || '', placeholder: 'sudo systemctl restart app', oninput: (e) => { if (e.target.value.trim()) rel.restart = e.target.value.trim(); else delete rel.restart; } })) : null,
        ),
        h('div', { class: 'prefs-row' },
          h('label', { class: 'form-check' }, h('input', { type: 'checkbox', checked: p.autoDeploy !== false, onchange: (e) => { p.autoDeploy = e.target.checked; } }), t('projAutoDeploy')),
          h('label', { class: 'form-check' }, h('input', { type: 'checkbox', checked: p.confirmDeploy === true, onchange: (e) => { p.confirmDeploy = e.target.checked; } }), t('confirmDeployLabel'), helpTip(t('helpConfirmDeploy'))),
        ),
        collapsibleSection(t('projGroupDeploy'), 'rocket', h('div', null,
          h('div', { class: 'form-grid' },
            h('div', { class: 'form-row' }, h('label', null, t('autoRollback'), helpTip(t('helpAutoRollback'))), h('select', { onchange: (e) => { p.autoRollback = e.target.value; } }, ...[['onHealthFail', 'rbOnHealthFail'], ['onStepFail', 'rbOnStepFail'], ['off', 'rbOff']].map(([v, k]) => h('option', { value: v, selected: (p.autoRollback || 'onHealthFail') === v }, t(k))))),
            (() => {
              const healthTest = createTestEndpointButton({ kind: 'health', getPayload: () => ({ url: relHealth.url || '' }), api });
              return h('div', { class: 'form-row' }, h('label', null, t('healthUrl'), helpTip(t('helpHealthUrl'))), h('div', { class: 'field-with-test' }, h('input', { type: 'text', 'data-validate': 'url', value: relHealth.url || '', placeholder: 'http://127.0.0.1:3000/health', oninput: (e) => { const v = e.target.value.trim(); const had = Boolean(rel.health?.url); if (v) rel.health = { ...(rel.health || {}), url: v }; else delete rel.health; if (Boolean(v) !== had) renderForm(); } }), healthTest.btn, healthTest.resEl));
            })(),
            relHealth.url ? h('div', { class: 'form-row' }, h('label', null, t('healthStatus')), h('input', { type: 'number', value: String(relHealth.status ?? 200), oninput: (e) => { if (rel.health) rel.health.status = Number(e.target.value) || 200; } })) : null,
            relHealth.url ? h('div', { class: 'form-row' }, h('label', null, t('healthTimeout')), h('input', { type: 'number', min: '1', value: String(relHealth.timeoutSec ?? 90), oninput: (e) => { if (rel.health) rel.health.timeoutSec = Number(e.target.value) || 90; } })) : null,
            relHealth.url ? h('div', { class: 'form-row' }, h('label', null, t('healthInterval')), h('input', { type: 'number', min: '1', value: String(relHealth.intervalSec ?? 2), oninput: (e) => { if (rel.health) rel.health.intervalSec = Number(e.target.value) || 2; } })) : null,
            relHealth.url ? h('div', { class: 'form-row' }, h('label', null, t('healthContains')), h('input', { type: 'text', value: relHealth.contains || '', placeholder: 'ok', oninput: (e) => { if (!rel.health) return; if (e.target.value) rel.health.contains = e.target.value; else delete rel.health.contains; } })) : null,
          ),
          stepsBox, preBox, postBox, rbBox,
        ), { secKey: `p-${pIdx}-deploy`, open: (rawCfg.projects.length === 1 || activeProjIdx === pIdx), badge: (p.steps || []).length || null }),
        collapsibleSection(t('projGroupAccess'), 'key', h('div', null,
          h('div', { class: 'form-grid' },
            h('div', { class: 'form-row' }, h('label', null, t('pollSeconds'), helpTip(t('helpPollSeconds'))), h('input', { type: 'number', min: '5', value: String(p.pollSeconds ?? 30), oninput: (e) => { p.pollSeconds = Number(e.target.value) || 30; } })),
            h('div', { class: 'form-row' }, h('label', null, t('keepRunsLabel'), helpTip(t('helpKeepRuns'))), h('input', { type: 'number', min: '1', value: String(p.keepRuns ?? 50), oninput: (e) => { p.keepRuns = Math.max(1, Number(e.target.value) || 50); } })),
            h('div', { class: 'form-row' }, h('label', null, t('sshKey')), h('input', { type: 'text', value: p.sshKey || '', placeholder: '/home/deploy/.ssh/key', oninput: (e) => { if (e.target.value) p.sshKey = e.target.value; else delete p.sshKey; } })),
            h('div', { class: 'form-row' }, h('label', null, t('envFileLabel')), h('input', { type: 'text', value: p.envFile || '', placeholder: `/opt/${p.id}/.env`, oninput: (e) => { if (e.target.value.trim()) p.envFile = e.target.value.trim(); else delete p.envFile; } })),
          ),
          h('div', { class: 'prefs-row' },
            h('label', { class: 'form-check' }, h('input', { type: 'checkbox', checked: p.submodules === true, onchange: (e) => { p.submodules = e.target.checked; } }), t('submodulesLabel'), helpTip(t('helpSubmodules'))),
            h('label', { class: 'form-check' }, h('input', { type: 'checkbox', checked: p.allowEnvEdit !== false, onchange: (e) => { p.allowEnvEdit = e.target.checked; } }), t('allowEnvEditLabel'), helpTip(t('helpAllowEnvEdit'))),
          ),
          subSection(t('envSection'), Object.keys(p.env || {}).length, envBox),
        ), { secKey: `p-${pIdx}-access`, badge: Object.keys(p.env || {}).length || null }),
        collapsibleSection(t('projGroupOps'), 'terminal', h('div', null,
          h('div', { class: 'form-row' }, h('label', null, t('primaryUnit'), helpTip(t('helpPrimaryUnit'))), h('input', { type: 'text', value: p.primaryUnit || '', placeholder: `${p.id}.service`, oninput: (e) => { if (e.target.value) p.primaryUnit = e.target.value; else delete p.primaryUnit; } })),
          subSection(t('unitsSection'), (p.units || []).length, pUnitsBox),
          subSection(t('logsSection'), Object.keys(p.logs || {}).length, pLogsBox),
          (() => {
            const actionsBox = h('div', { class: 'form-sub-body' });
            const drawActions = () => {
              const list = (p.actions = Array.isArray(p.actions) ? p.actions : []);
              actionsBox.replaceChildren(
                ...list.map((a, aIdx) => {
                  const idIn = h('input', { type: 'text', value: a.id || '', placeholder: t('actionId'), oninput: (e) => { a.id = e.target.value.trim(); } });
                  const labelIn = h('input', { type: 'text', value: a.label || '', placeholder: t('actionLabel'), oninput: (e) => { a.label = e.target.value; if (!a.id || /^act-\d+$/u.test(a.id)) { const slug = e.target.value.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 32); if (slug) { a.id = slug; idIn.value = slug; } } } });
                  return h('div', { class: 'kv-row' }, idIn, labelIn, h('input', { type: 'text', value: a.run || '', placeholder: t('actionCmd'), oninput: (e) => { a.run = e.target.value; } }), h('label', { class: 'form-check' }, h('input', { type: 'checkbox', checked: a.confirm === true, onchange: (e) => { a.confirm = e.target.checked; } }), t('actionConfirm')), h('button', { type: 'button', class: 'btn ghost icon-only', onclick: () => { list.splice(aIdx, 1); drawActions(); } }, icon('trash', 'ico-sm')));
                }),
                h('button', { type: 'button', class: 'btn ghost', onclick: () => { list.push({ id: `act-${list.length + 1}`, label: 'Action', run: '', confirm: false }); drawActions(); } }, icon('plus', 'ico-sm'), t('addAction')),
              );
            };
            drawActions();
            return subSection(t('actionsSection'), (p.actions || []).length, actionsBox);
          })(),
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
        ), { secKey: `p-${pIdx}-ops`, badge: ((p.units || []).length + Object.keys(p.logs || {}).length + (p.actions || []).length + (p.maintenance === true || p.maintenance?.enabled ? 1 : 0)) || null }),
        collapsibleSection(t('projGroupMon'), 'activity', h('div', null,
          renderCheckList(pMon, 'chain', t('monitorChainSection')),
          renderCheckList(pMon, 'dependencies', t('depsSection')),
          subSection(t('tlsSection'), (tlsObj.host || tlsObj.warnDays !== undefined) ? 1 : 0, tlsBox),
        ), { secKey: `p-${pIdx}-mon`, badge: ((pMon.chain || []).length + (pMon.dependencies || []).length) || null }),
      );
    });

    const addProjBtn = h('button', {
      type: 'button', class: 'btn primary',
      onclick: () => openPresetPickerModal((rawCfg.projects || []).map((x) => x.id), (presetId, projId) => {
        rawCfg.projects = rawCfg.projects || [];
        rawCfg.projects.push(createProjectFromPreset(presetId, projId));
        activeProjIdx = rawCfg.projects.length - 1;
        renderForm();
        setDirty(true);
      }),
    }, icon('plus', 'ico-sm'), t('addProject').replace(/^\+\s*/u, ''));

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
            'data-validate': 'cron',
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
              h('button', { type: 'button', class: 'btn ghost danger-hover', onclick: async () => { if (!(await openConfirmModal({ title: t('confirmDeleteJobTitle', j.name || j.id || `job-${jIdx + 1}`), consequence: t('confirmDeleteJobDesc'), danger: true }))) return; jobsList.splice(jIdx, 1); drawJobsForm(); updateSubTabCounts(); setDirty(true); } }, icon('trash', 'ico-sm'), t('remove')),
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
    jobsCardEl = h('div', { class: 'settings-pane' }, h('div', { class: 'settings-pane-hint' }, icon('info', 'ico-sm'), t('jobsTabHint')), jobsBody);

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
              h('div', { class: 'k-ico' }, testResEl, testBtn, h('button', { type: 'button', class: 'btn ghost danger-hover', onclick: async () => { if (!(await openConfirmModal({ title: t('confirmDeleteNodeTitle', n.name || n.id || `node-${nIdx + 1}`), consequence: t('confirmDeleteNodeDesc'), danger: true }))) return; fleetObj.nodes.splice(nIdx, 1); drawFleetNodes(); updateSubTabCounts(); setDirty(true); } }, icon('trash', 'ico-sm'), t('remove'))),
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
      h('div', { class: 'settings-pane-hint' }, icon('info', 'ico-sm'), t('fleetTabHint')),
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
    const pCount = (rawCfg.projects || []).length;
    if (pCount > 0 && activeProjIdx >= pCount) activeProjIdx = 0;
    const visibleProjCards = pCount === 0
      ? [h('div', { class: 'empty-panel-card' }, h('p', { class: 'muted' }, t('projectsEmptyCardHint')))]
      : activeProjIdx === -1 ? projCards : [projCards[activeProjIdx]];
    const projPickerBar = pCount > 1
      ? h('div', { class: 'proj-picker-bar' },
          ...(rawCfg.projects || []).map((pr, idx) => h('button', { type: 'button', class: `proj-pill${activeProjIdx === idx ? ' active' : ''}`, onclick: () => { activeProjIdx = idx; renderForm(); } }, pr.name || pr.id)),
          h('button', { type: 'button', class: `proj-pill${activeProjIdx === -1 ? ' active' : ''}`, onclick: () => { activeProjIdx = -1; renderForm(); } }, t('showAllProjects')),
        )
      : null;
    projectsWrapEl = h('div', { class: 'settings-pane' }, projPickerBar, ...visibleProjCards, addProjBtn);
    preserveOpenSections(formBody, () => {
      formBody.replaceChildren(serverCard, monitorCard, projectsWrapEl, jobsCardEl, fleetCardEl);
    });
    updateSubTabCounts();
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
    subNavRow.hidden = mode !== 'form';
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
      savedSnapshotJson = JSON.stringify(parsed, null, 2);
      initialCriticalSnap = snapshotCriticalConfig(parsed);
      editor.value = savedSnapshotJson;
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
      setMeta(meta);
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

  const onDiscardAll = () => { if (!savedSnapshotJson) return; rawCfg = JSON.parse(savedSnapshotJson); editor.value = savedSnapshotJson; errEl.hidden = true; renderForm(); setDirty(false); showToast(t('changesDiscarded'), 'info'); };
  discardBtn = h('button', { type: 'button', class: 'btn ghost', hidden: true, onclick: onDiscardAll }, t('discardChanges'));
  attachLiveFieldValidation(formBody, getLang);
  unsavedBar = createUnsavedBar({ onReviewDiff: () => openConfigDiffModal(currentConfigDiff(), { onSave: saveAll }), onDiscard: onDiscardAll, onSave: saveAll });
  const searchBar = createSettingsSearchInput(formBody);
  const subNavRow = h('div', { class: 'settings-subnav-row' }, formSubTabs, searchBar);
  settingsBar = h('div', { class: 'subnav settings-bar is-sticky' }, h('strong', null, t('configTitle')), segTabs, h('div', { class: 'nav-actions' }, pasteBtn, fmtBtn, saveBtn));
  const box = h('main', { class: 'settings-box' }, doctorBox, permBanner, serverWarnings.el, settingsBar, subNavRow, errEl, formBody, editor, unsavedBar.el, shortcutsFooter);

  api('config').then((res) => {
    rawCfg = res.config;
    savedSnapshotJson = JSON.stringify(rawCfg, null, 2);
    initialCriticalSnap = snapshotCriticalConfig(rawCfg);
    configWritable = res.writable !== false; configFixCmd = res.fixCommand || configFixCmd;
    renderPermBanner(); editor.value = savedSnapshotJson; renderForm(); setDirty(false); runDoctor(); hdr.setTs(true);
  }).catch((err) => { errEl.textContent = err.message; errEl.hidden = false; });

  return {
    el: box,
    onKey(e) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveAll();
      }
    },
    destroy() {
      setGuardLeave(null);
      window.removeEventListener('beforeunload', onBeforeUnload);
    },
  };
}
