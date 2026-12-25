import { chmod, chown, copyFile, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { validateCron } from './cron.mjs';

export const ID = /^[a-z0-9][a-z0-9-]{0,39}$/u;
export const UNIT_NAME = /^[A-Za-z0-9@._:][A-Za-z0-9@._:-]*$/u;
export const STRATEGIES = ['releases', 'command'];
export const AUTO_ROLLBACK = ['onHealthFail', 'onStepFail', 'off'];
export const MAINTENANCE_WHEN = ['deploy', 'activate'];
export const THEMES = ['dark', 'light', 'auto'];
export const LANGS = ['ru', 'en'];
export const LOG_CLASSES = ['ok', 'bad', 'stage', 'noise'];
export const CHECK_TYPES = ['systemd', 'http', 'tcp', 'dns', 'command'];
export const CHECK_STATES = ['ok', 'bad', 'warn', 'muted'];

export class ConfigError extends Error {
  constructor(problems) {
    super(`Invalid configuration:\n- ${problems.join('\n- ')}`);
    this.problems = problems;
  }
}

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.trim() !== '';

function stepList(raw, where, problems, { required }) {
  if (raw === undefined && !required) return [];
  if (!Array.isArray(raw) || (required && raw.length === 0)) {
    problems.push(`${where}: a list of steps is required`);
    return [];
  }
  return raw.map((step, i) => {
    const at = `${where}[${i}]`;
    if (!isObject(step) || !isText(step.run)) {
      problems.push(`${at}: "run" must be a command`);
      return { name: at, run: '', timeoutSec: 900, continueOnError: false };
    }
    const timeoutSec = step.timeoutSec ?? 900;
    if (!Number.isFinite(timeoutSec) || timeoutSec < 1) problems.push(`${at}: bad "timeoutSec"`);
    return {
      name: isText(step.name) ? step.name.trim() : step.run.trim().split(/\s+/u).slice(0, 3).join(' '),
      run: step.run,
      cwd: isText(step.cwd) ? step.cwd : undefined,
      timeoutSec,
      continueOnError: step.continueOnError === true,
    };
  });
}

function envMap(raw, where, problems) {
  if (raw === undefined) return {};
  if (!isObject(raw) || Object.values(raw).some((v) => typeof v !== 'string')) {
    problems.push(`${where}: must be an object of text values`);
    return {};
  }
  return { ...raw };
}

function health(raw, where, problems) {
  if (raw === undefined || raw === null) return null;
  if (!isObject(raw) || !isText(raw.url)) {
    problems.push(`${where}: "url" is required`);
    return null;
  }
  return {
    url: raw.url,
    timeoutSec: raw.timeoutSec ?? 90,
    intervalSec: raw.intervalSec ?? 2,
    status: raw.status ?? 200,
    contains: typeof raw.contains === 'string' ? raw.contains : undefined,
  };
}

function normalizeUnits(raw, where, problems) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    problems.push(`${where}: must be an array`);
    return [];
  }
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const at = `${where}[${i}]`;
    if (typeof item === 'string' && isText(item)) {
      const unit = item.trim();
      if (!UNIT_NAME.test(unit)) {
        problems.push(`${at}: invalid unit name`);
        continue;
      }
      const short = unit.endsWith('.service') ? unit.slice(0, -8) : unit;
      out.push({ id: short, label: short, unit, allowControl: false });
    } else if (isObject(item) && isText(item.unit)) {
      const unit = item.unit.trim();
      if (!UNIT_NAME.test(unit)) {
        problems.push(`${at}.unit: invalid unit name`);
        continue;
      }
      const short = unit.endsWith('.service') ? unit.slice(0, -8) : unit;
      const id = isText(item.id) ? item.id.trim() : short;
      out.push({
        id,
        label: isText(item.label) ? item.label.trim() : id,
        unit,
        allowControl: item.allowControl === true,
      });
    } else {
      problems.push(`${at}: must be a unit name string or { unit }`);
    }
  }
  return out;
}

function normalizeLogs(raw, where, problems, abs) {
  if (raw === undefined) return {};
  if (!isObject(raw)) {
    problems.push(`${where}: must be an object`);
    return {};
  }
  const out = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!/^[a-zA-Z0-9._-]+$/u.test(key)) {
      problems.push(`${where}.${key}: invalid log id`);
      continue;
    }
    if (isText(val)) {
      out[key] = { id: key, label: key, path: abs(val.trim()), step: null };
    } else if (isObject(val) && isText(val.path)) {
      out[key] = {
        id: key,
        label: isText(val.label) ? val.label.trim() : key,
        path: abs(val.path.trim()),
        step: isText(val.step) ? val.step.trim() : null,
      };
    } else {
      problems.push(`${where}.${key}: must be a path string or { path }`);
    }
  }
  return out;
}

function normalizeChecks(raw, where, problems) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    problems.push(`${where}: must be an array`);
    return [];
  }
  return raw
    .map((c, i) => {
      const at = `${where}[${i}]`;
      if (!isObject(c) || !isText(c.id) || !CHECK_TYPES.includes(c.type)) {
        problems.push(`${at}: requires "id" and "type" (${CHECK_TYPES.join(', ')})`);
        return null;
      }
      const type = c.type;
      if (type === 'systemd' && (!isText(c.unit) || !UNIT_NAME.test(c.unit.trim()))) {
        problems.push(`${at}.unit: valid unit name required for systemd`);
      }
      if (type === 'http' && !isText(c.url)) problems.push(`${at}.url: required for http`);
      if (type === 'tcp' && (!isText(c.host) || (!Number.isInteger(c.port) && !Array.isArray(c.ports)))) {
        problems.push(`${at}: host and port/ports required for tcp`);
      }
      if (type === 'dns' && !isText(c.host)) problems.push(`${at}.host: required for dns`);
      if (type === 'command' && !isText(c.command)) problems.push(`${at}.command: required for command`);
      const ports = Array.isArray(c.ports) ? c.ports.filter(Number.isInteger) : Number.isInteger(c.port) ? [c.port] : [];
      return {
        id: c.id.trim(),
        label: isText(c.label) ? c.label.trim() : c.id.trim(),
        type,
        unit: isText(c.unit) ? c.unit.trim() : undefined,
        url: isText(c.url) ? c.url.trim() : undefined,
        host: isText(c.host) ? c.host.trim() : undefined,
        ports,
        command: isText(c.command) ? c.command : undefined,
        status: Number.isInteger(c.status) ? c.status : undefined,
        method: isText(c.method) ? c.method.toUpperCase() : 'GET',
        timeoutMs: Number.isFinite(c.timeoutMs) && c.timeoutMs > 0 ? c.timeoutMs : undefined,
        insecure: c.insecure === true,
        hostHeader: isText(c.hostHeader) ? c.hostHeader.trim() : undefined,
        sni: isText(c.sni) ? c.sni.trim() : undefined,
        critical: c.critical !== false,
      };
    })
    .filter(Boolean);
}

function normalizeProjectMonitor(raw, where, problems) {
  if (raw === undefined || raw === null) return null;
  if (!isObject(raw)) {
    problems.push(`${where}: must be an object`);
    return null;
  }
  const chain = normalizeChecks(raw.chain, `${where}.chain`, problems);
  const dependencies = normalizeChecks(raw.dependencies, `${where}.dependencies`, problems);
  let inferredTls = null;
  for (let i = chain.length - 1; i >= 0; i--) {
    if (chain[i].type === 'http' && chain[i].url?.startsWith('https://')) {
      try {
        const u = new URL(chain[i].url);
        inferredTls = {
          host: u.hostname,
          port: u.port ? Number(u.port) : 443,
          sni: chain[i].sni || chain[i].hostHeader || undefined,
        };
        break;
      } catch {
        /* ignore */
      }
    }
  }

  let tls = null;
  if (isObject(raw.tls)) {
    const host = isText(raw.tls.host) ? raw.tls.host.trim() : inferredTls?.host;
    if (!host) problems.push(`${where}.tls.host: required`);
    else {
      tls = {
        host,
        port: Number.isInteger(raw.tls.port) ? raw.tls.port : (inferredTls?.port ?? 443),
        sni: isText(raw.tls.sni) ? raw.tls.sni.trim() : inferredTls?.sni,
        warnDays: Number.isInteger(raw.tls.warnDays) && raw.tls.warnDays >= 0 ? raw.tls.warnDays : undefined,
      };
    }
  } else if (raw.tls !== false) {
    tls = inferredTls;
  }
  const diagnosisRules = [];
  if (raw.diagnosisRules !== undefined) {
    if (!Array.isArray(raw.diagnosisRules)) {
      problems.push(`${where}.diagnosisRules: must be an array`);
    } else {
      for (let i = 0; i < raw.diagnosisRules.length; i++) {
        const r = raw.diagnosisRules[i];
        const at = `${where}.diagnosisRules[${i}]`;
        if (!isObject(r) || !isObject(r.when) || !isText(r.title)) {
          problems.push(`${at}: requires "when" object and "title"`);
          continue;
        }
        const badState = Object.values(r.when).some((v) => !CHECK_STATES.includes(v));
        if (badState) {
          problems.push(`${at}.when: states must be one of ${CHECK_STATES.join(', ')}`);
          continue;
        }
        const level = ['ok', 'warn', 'bad'].includes(r.level) ? r.level : 'bad';
        diagnosisRules.push({
          when: { ...r.when },
          level,
          title: r.title.trim(),
          detail: typeof r.detail === 'string' ? r.detail.trim() : '',
        });
      }
    }
  }
  return { chain, dependencies, tls, diagnosisRules };
}

function normalizeUi(raw, problems, abs) {
  const ui = isObject(raw) ? raw : {};
  if (raw !== undefined && !isObject(raw)) problems.push('ui: must be an object');
  const theme = ui.theme ?? 'dark';
  if (!THEMES.includes(theme)) problems.push(`ui.theme: one of ${THEMES.join(', ')}`);
  const lang = ui.lang ?? 'en';
  if (!LANGS.includes(lang)) problems.push(`ui.lang: one of ${LANGS.join(', ')}`);
  const timezone = isText(ui.timezone) ? ui.timezone.trim() : 'local';
  if (timezone !== 'local') {
    try {
      new Intl.DateTimeFormat(undefined, { timeZone: timezone });
    } catch {
      problems.push(`ui.timezone: invalid IANA timezone "${timezone}"`);
    }
  }
  const customCssVars = {};
  if (ui.customCssVars !== undefined) {
    if (!isObject(ui.customCssVars)) problems.push('ui.customCssVars: must be an object');
    else {
      for (const [k, v] of Object.entries(ui.customCssVars)) {
        if (!k.startsWith('--') || typeof v !== 'string') problems.push(`ui.customCssVars.${k}: key must start with "--" and value must be a string`);
        else customCssVars[k] = v;
      }
    }
  }
  const links = [];
  if (ui.links !== undefined) {
    if (!Array.isArray(ui.links)) problems.push('ui.links: must be an array');
    else {
      for (let i = 0; i < ui.links.length; i++) {
        const l = ui.links[i];
        if (!isObject(l) || !isText(l.label) || !isText(l.url)) {
          problems.push(`ui.links[${i}]: requires label and url`);
        } else if (!/^(?:https?:\/\/|\/)/iu.test(l.url.trim())) {
          problems.push(`ui.links[${i}].url: must start with http://, https://, or /`);
        } else {
          links.push({ label: l.label.trim(), url: l.url.trim() });
        }
      }
    }
  }
  const logRules = [];
  if (ui.logRules !== undefined) {
    if (!Array.isArray(ui.logRules)) problems.push('ui.logRules: must be an array');
    else {
      for (let i = 0; i < ui.logRules.length; i++) {
        const r = ui.logRules[i];
        if (!isObject(r) || !isText(r.pattern) || !LOG_CLASSES.includes(r.cls)) {
          problems.push(`ui.logRules[${i}]: requires pattern and cls (${LOG_CLASSES.join(', ')})`);
          continue;
        }
        try {
          new RegExp(r.pattern, r.flags ?? '');
        } catch (e) {
          problems.push(`ui.logRules[${i}].pattern: invalid regex (${e.message})`);
          continue;
        }
        logRules.push({ pattern: r.pattern, flags: typeof r.flags === 'string' ? r.flags : '', cls: r.cls });
      }
    }
  }
  const foldLines = ui.foldLines ?? 12;
  const foldShow = ui.foldShow ?? 6;
  if (!Number.isInteger(foldLines) || foldLines < 1) problems.push('ui.foldLines: positive integer');
  if (!Number.isInteger(foldShow) || foldShow < 1) problems.push('ui.foldShow: positive integer');
  return {
    title: isText(ui.title) ? ui.title.trim() : 'deployed',
    theme,
    lang,
    timezone,
    customCss: isText(ui.customCss) ? abs(ui.customCss.trim()) : null,
    customCssVars,
    allowConfigEdit: ui.allowConfigEdit !== false,
    links,
    logRules,
    foldLines,
    foldShow,
  };
}

function normalizeGlobalMonitor(raw, problems, abs) {
  const mon = isObject(raw) ? raw : {};
  if (raw !== undefined && !isObject(raw)) problems.push('monitor: must be an object');
  const intervalSec = mon.intervalSec ?? 30;
  if (!Number.isFinite(intervalSec) || intervalSec < 5) problems.push('monitor.intervalSec: 5 or more');
  const retentionDays = mon.retentionDays ?? 7;
  if (!Number.isFinite(retentionDays) || retentionDays < 1) problems.push('monitor.retentionDays: 1 or more');
  const tlsWarnDays = mon.tlsWarnDays ?? 14;
  if (!Number.isInteger(tlsWarnDays) || tlsWarnDays < 0) problems.push('monitor.tlsWarnDays: 0 or more');
  const hostRaw = isObject(mon.host) ? mon.host : {};
  const gwRaw = isObject(mon.gateway) ? mon.gateway : {};
  const extRaw = isObject(mon.external) ? mon.external : {};
  const lanTargets = [];
  if (mon.lanTargets !== undefined) {
    if (!Array.isArray(mon.lanTargets)) problems.push('monitor.lanTargets: must be an array');
    else {
      for (let i = 0; i < mon.lanTargets.length; i++) {
        const t = mon.lanTargets[i];
        if (!isObject(t) || !isText(t.id) || !isText(t.host)) {
          problems.push(`monitor.lanTargets[${i}]: requires id and host`);
          continue;
        }
        const ports = Array.isArray(t.ports) && t.ports.length ? t.ports.filter(Number.isInteger) : [80, 443];
        lanTargets.push({
          id: t.id.trim(),
          label: isText(t.label) ? t.label.trim() : t.id.trim(),
          host: t.host.trim(),
          ports,
        });
      }
    }
  }
  return {
    enabled: mon.enabled !== false,
    intervalSec,
    retentionDays,
    tlsWarnDays,
    host: {
      enabled: hostRaw.enabled !== false,
      diskPath: isText(hostRaw.diskPath) ? hostRaw.diskPath.trim() : '/',
      ramWarnPct: hostRaw.ramWarnPct ?? 75,
      ramBadPct: hostRaw.ramBadPct ?? 90,
      diskWarnPct: hostRaw.diskWarnPct ?? 75,
      diskBadPct: hostRaw.diskBadPct ?? 90,
    },
    gateway: { enabled: gwRaw.enabled !== false },
    lanTargets,
    external: {
      enabled: extRaw.enabled !== false,
      tcp: extRaw.tcp === null || extRaw.tcp === false
        ? null
        : isObject(extRaw.tcp) && isText(extRaw.tcp.host)
          ? { host: extRaw.tcp.host.trim(), port: Number.isInteger(extRaw.tcp.port) ? extRaw.tcp.port : 443 }
          : { host: '1.1.1.1', port: 443 },
      dns: extRaw.dns === null || extRaw.dns === false ? null : isText(extRaw.dns) ? extRaw.dns.trim() : 'ya.ru',
      http: extRaw.http === null || extRaw.http === false ? null : isText(extRaw.http) ? extRaw.http.trim() : 'https://ya.ru/',
    },
    units: normalizeUnits(mon.units, 'monitor.units', problems),
    logs: normalizeLogs(mon.logs, 'monitor.logs', problems, abs),
    publicStatus: normalizePublicStatus(mon.publicStatus, problems),
  };
}

function normalizePublicStatus(raw, problems) {
  if (raw === undefined || raw === null || raw === false) {
    return { enabled: false, title: null, description: '', projects: null };
  }
  if (raw === true) {
    return { enabled: true, title: null, description: '', projects: null };
  }
  if (!isObject(raw)) {
    problems.push('monitor.publicStatus: boolean or object');
    return { enabled: false, title: null, description: '', projects: null };
  }
  let projects = null;
  if (raw.projects !== undefined && raw.projects !== null) {
    if (!Array.isArray(raw.projects) || raw.projects.some((p) => !isText(p))) {
      problems.push('monitor.publicStatus.projects: array of project ids');
    } else {
      projects = raw.projects.map((p) => p.trim());
    }
  }
  return {
    enabled: raw.enabled !== false,
    title: isText(raw.title) ? raw.title.trim() : null,
    description: typeof raw.description === 'string' ? raw.description.trim() : '',
    projects,
  };
}

function normalizeActions(raw, where, problems) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    problems.push(`${where}: must be an array`);
    return [];
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < raw.length; i += 1) {
    const a = raw[i];
    const at = `${where}[${i}]`;
    if (!isObject(a) || !ID.test(a.id ?? '') || !isText(a.run)) {
      problems.push(`${at}: requires valid "id" and "run"`);
      continue;
    }
    if (seen.has(a.id)) {
      problems.push(`${at}.id: duplicate action id "${a.id}"`);
      continue;
    }
    seen.add(a.id);
    const timeoutSec = a.timeoutSec ?? 300;
    if (!Number.isFinite(timeoutSec) || timeoutSec < 1) {
      problems.push(`${at}.timeoutSec: positive number`);
    }
    out.push({
      id: a.id,
      label: isText(a.label) ? a.label.trim() : a.id,
      run: a.run,
      cwd: isText(a.cwd) ? a.cwd : undefined,
      timeoutSec: Number.isFinite(timeoutSec) && timeoutSec >= 1 ? timeoutSec : 300,
      confirm: a.confirm === true,
      description: typeof a.description === 'string' ? a.description.trim() : '',
    });
  }
  return out;
}

function normalizeJobs(raw, problems) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    problems.push('jobs: must be an array');
    return [];
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < raw.length; i += 1) {
    const j = raw[i];
    const at = `jobs[${i}]`;
    if (!isObject(j) || !ID.test(j.id ?? '') || !isText(j.run) || !isText(j.schedule)) {
      problems.push(`${at}: requires valid "id", "schedule" and "run"`);
      continue;
    }
    if (seen.has(j.id)) {
      problems.push(`${at}.id: duplicate job id "${j.id}"`);
      continue;
    }
    seen.add(j.id);
    const cronErr = validateCron(j.schedule);
    if (cronErr) {
      problems.push(`${at}.schedule: ${cronErr}`);
      continue;
    }
    const timeoutSec = j.timeoutSec ?? 600;
    if (!Number.isFinite(timeoutSec) || timeoutSec < 1) problems.push(`${at}.timeoutSec: positive number`);
    const keepRuns = j.keepRuns ?? 30;
    if (!Number.isInteger(keepRuns) || keepRuns < 1) problems.push(`${at}.keepRuns: 1 or more`);
    out.push({
      id: j.id,
      name: isText(j.name) ? j.name.trim() : j.id,
      schedule: j.schedule.trim(),
      run: j.run,
      cwd: isText(j.cwd) ? j.cwd : undefined,
      project: isText(j.project) ? j.project.trim() : null,
      timeoutSec: Number.isFinite(timeoutSec) && timeoutSec >= 1 ? timeoutSec : 600,
      enabled: j.enabled !== false,
      env: envMap(j.env, `${at}.env`, problems),
      keepRuns: Number.isInteger(keepRuns) && keepRuns >= 1 ? keepRuns : 30,
    });
  }
  return out;
}

function normalizeFleet(raw, problems) {
  if (raw === undefined || raw === null) {
    return {
      apiToken: process.env.DEPLOYED_FLEET_TOKEN || null,
      pollSeconds: 30,
      nodes: [],
    };
  }
  if (!isObject(raw)) {
    problems.push('fleet: must be an object');
    return { apiToken: process.env.DEPLOYED_FLEET_TOKEN || null, pollSeconds: 30, nodes: [] };
  }
  const pollSeconds = raw.pollSeconds ?? 30;
  if (!Number.isFinite(pollSeconds) || pollSeconds < 10) problems.push('fleet.pollSeconds: 10 or more');
  const seen = new Set();
  const nodes = [];
  if (raw.nodes !== undefined) {
    if (!Array.isArray(raw.nodes)) {
      problems.push('fleet.nodes: must be an array');
    } else {
      for (let i = 0; i < raw.nodes.length; i += 1) {
        const n = raw.nodes[i];
        const at = `fleet.nodes[${i}]`;
        if (!isObject(n) || !ID.test(n.id ?? '') || !isText(n.url)) {
          problems.push(`${at}: requires valid "id" and "url"`);
          continue;
        }
        if (seen.has(n.id)) {
          problems.push(`${at}.id: duplicate node id "${n.id}"`);
          continue;
        }
        seen.add(n.id);
        const url = n.url.trim().replace(/\/+$/u, '');
        if (!/^https?:\/\//iu.test(url)) {
          problems.push(`${at}.url: must start with http:// or https://`);
          continue;
        }
        const tags = Array.isArray(n.tags)
          ? n.tags.filter((t) => isText(t)).map((t) => t.trim())
          : [];
        nodes.push({
          id: n.id,
          name: isText(n.name) ? n.name.trim() : n.id,
          url,
          token: isText(n.token) ? n.token.trim() : null,
          tags,
        });
      }
    }
  }
  return {
    apiToken: process.env.DEPLOYED_FLEET_TOKEN || (isText(raw.apiToken) ? raw.apiToken.trim() : null),
    pollSeconds: Number.isFinite(pollSeconds) && pollSeconds >= 10 ? pollSeconds : 30,
    nodes,
  };
}

function normalizeMaintenance(raw, strategy, where, problems, abs, defaultDir) {
  const defaultWhen = strategy === 'releases' ? 'activate' : 'deploy';
  const base = {
    enabled: false,
    when: defaultWhen,
    htmlFile: null,
    dir: defaultDir,
    title: '',
    message: '',
    retryAfterSec: 30,
    keepOnFail: false,
  };
  if (raw === undefined || raw === null || raw === false) return base;
  if (raw === true) return { ...base, enabled: true };
  if (!isObject(raw)) {
    problems.push(`${where}: boolean or object`);
    return base;
  }
  const when = raw.when ?? defaultWhen;
  if (!MAINTENANCE_WHEN.includes(when)) {
    problems.push(`${where}.when: one of ${MAINTENANCE_WHEN.join(', ')}`);
  }
  let htmlFile = null;
  if (raw.htmlFile !== undefined && raw.htmlFile !== null && raw.htmlFile !== '') {
    if (!isText(raw.htmlFile) || /[\u0000-\u001f]/u.test(raw.htmlFile)) {
      problems.push(`${where}.htmlFile: must be a file path without control characters`);
    } else {
      htmlFile = raw.htmlFile.trim();
    }
  }
  const dir = isText(raw.dir) ? abs(raw.dir.trim()) : defaultDir;
  const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, 120) : '';
  const message = typeof raw.message === 'string' ? raw.message.trim().slice(0, 500) : '';
  const retryAfterSec = raw.retryAfterSec ?? 30;
  if (!Number.isInteger(retryAfterSec) || retryAfterSec < 5 || retryAfterSec > 3600) {
    problems.push(`${where}.retryAfterSec: integer between 5 and 3600`);
  }
  return {
    enabled: raw.enabled !== false,
    when: MAINTENANCE_WHEN.includes(when) ? when : defaultWhen,
    htmlFile,
    dir,
    title,
    message,
    retryAfterSec: Number.isInteger(retryAfterSec) && retryAfterSec >= 5 && retryAfterSec <= 3600 ? retryAfterSec : 30,
    keepOnFail: raw.keepOnFail === true,
  };
}

function project(raw, i, problems, abs, defaultMaintenanceDir) {
  const at = `projects[${i}]`;
  if (!isObject(raw)) {
    problems.push(`${at}: must be an object`);
    return null;
  }
  if (!ID.test(raw.id ?? '')) problems.push(`${at}.id: lowercase letters, digits and "-", at most 40`);
  if (!isText(raw.repo)) problems.push(`${at}.repo: the git address is required`);
  // Values that go to git as arguments must not be able to pose as options (--upload-pack=...).
  else if (raw.repo.trim().startsWith('-') || /[\u0000-\u001f]/u.test(raw.repo)) problems.push(`${at}.repo: not a git address`);
  if (raw.branch !== undefined && !/^[A-Za-z0-9._][A-Za-z0-9._/-]*$/u.test(String(raw.branch))) {
    problems.push(`${at}.branch: letters, digits and . _ - / only, not starting with "-"`);
  }
  if (raw.sshKey !== undefined && (!isText(raw.sshKey) || /["'\\\u0000-\u001f]/u.test(raw.sshKey))) {
    problems.push(`${at}.sshKey: a plain file path, without quotes or backslashes`);
  }
  const strategy = raw.strategy ?? 'releases';
  if (!STRATEGIES.includes(strategy)) problems.push(`${at}.strategy: one of ${STRATEGIES.join(', ')}`);
  const defaultAutoRollback = strategy === 'releases' ? 'onHealthFail' : 'off';
  const autoRollback = raw.autoRollback ?? defaultAutoRollback;
  if (!AUTO_ROLLBACK.includes(autoRollback)) problems.push(`${at}.autoRollback: one of ${AUTO_ROLLBACK.join(', ')}`);
  const pollSeconds = raw.pollSeconds ?? 30;
  if (!Number.isFinite(pollSeconds) || pollSeconds < 5) problems.push(`${at}.pollSeconds: 5 or more`);
  const release = isObject(raw.release) ? raw.release : {};
  if (strategy === 'releases' && !isText(release.dir)) problems.push(`${at}.release.dir: required`);
  if (strategy === 'command' && !isText(raw.workdir)) problems.push(`${at}.workdir: required`);
  const keep = release.keep ?? 3;
  if (!Number.isInteger(keep) || keep < 2) problems.push(`${at}.release.keep: 2 or more`);
  return {
    id: raw.id,
    name: isText(raw.name) ? raw.name.trim() : raw.id,
    repo: raw.repo,
    branch: isText(raw.branch) ? raw.branch.trim() : 'main',
    sshKey: isText(raw.sshKey) ? raw.sshKey : undefined,
    pollSeconds,
    autoDeploy: raw.autoDeploy !== false,
    confirmDeploy: raw.confirmDeploy === true,
    maintenance: normalizeMaintenance(raw.maintenance, strategy, `${at}.maintenance`, problems, abs, defaultMaintenanceDir),
    strategy,
    autoRollback,
    workdir: raw.workdir,
    submodules: raw.submodules === true,
    env: envMap(raw.env, `${at}.env`, problems),
    envFile: isText(raw.envFile) ? raw.envFile : undefined,
    allowEnvEdit: raw.allowEnvEdit !== false,
    actions: normalizeActions(raw.actions, `${at}.actions`, problems),
    preDeploy: stepList(raw.preDeploy, `${at}.preDeploy`, problems, { required: false }),
    steps: stepList(raw.steps, `${at}.steps`, problems, { required: true }),
    postDeploy: stepList(raw.postDeploy, `${at}.postDeploy`, problems, { required: false }),
    rollbackSteps: stepList(raw.rollbackSteps, `${at}.rollbackSteps`, problems, { required: false }),
    primaryUnit: isText(raw.primaryUnit) ? raw.primaryUnit.trim() : null,
    units: normalizeUnits(raw.units, `${at}.units`, problems),
    logs: normalizeLogs(raw.logs, `${at}.logs`, problems, abs),
    monitor: normalizeProjectMonitor(raw.monitor, `${at}.monitor`, problems),
    release: {
      dir: release.dir,
      link: isText(release.link) ? release.link : 'current',
      keep,
      restart: isText(release.restart) ? release.restart : null,
      health: health(release.health, `${at}.release.health`, problems),
    },
    keepRuns: raw.keepRuns ?? 50,
  };
}

/** Checks a parsed configuration and fills the defaults; throws every problem at once. */
export function normalizeConfig(raw, baseDir = process.cwd()) {
  const problems = [];
  if (!isObject(raw)) throw new ConfigError(['the file must hold one JSON object']);
  const abs = (p) => (isAbsolute(p) ? p : resolve(baseDir, p));
  const listen = isObject(raw.listen) ? raw.listen : {};
  const port = listen.port ?? 6767;
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push('listen.port: 1-65535');

  const authDisabled = raw.auth === false || (isObject(raw.auth) && raw.auth.enabled === false);
  const authObj = isObject(raw.auth) ? raw.auth : {};
  const passwordHash = process.env.DEPLOYED_PASSWORD_HASH || authObj.passwordHash || null;
  if (!authDisabled && (!isText(passwordHash) || !passwordHash.startsWith('scrypt$'))) {
    problems.push('auth.passwordHash: make one with `deployed hash-password` (or set "auth": false)');
  }

  const dataDir = abs(raw.dataDir ?? 'data');
  const defaultMaintenanceDir = join(dataDir, 'maintenance');
  if (!Array.isArray(raw.projects) || raw.projects.length === 0) {
    problems.push('projects: at least one project');
  }
  const projects = (raw.projects ?? []).map((p, i) => project(p, i, problems, abs, defaultMaintenanceDir)).filter(Boolean);
  const ids = projects.map((p) => p.id);
  for (const id of new Set(ids.filter((pid, i) => ids.indexOf(pid) !== i))) {
    problems.push(`projects: duplicate id "${id}"`);
  }
  // The page can live under a path of a shared domain (e.g. "/deploy"); '' means the site's root.
  const rawBase = raw.basePath ?? '/';
  const trimmed = typeof rawBase === 'string' ? rawBase.replace(/^\/+|\/+$/gu, '') : null;
  if (trimmed === null || !/^([a-z0-9._-]+(\/[a-z0-9._-]+)*)?$/iu.test(trimmed)) {
    problems.push('basePath: a path such as "/deploy"');
  }
  const basePath = trimmed ? `/${trimmed}` : '';
  const concurrency = raw.concurrency ?? 1;
  if (!Number.isInteger(concurrency) || concurrency < 1) problems.push('concurrency: 1 or more');

  const ui = normalizeUi(raw.ui, problems, abs);
  const monitor = normalizeGlobalMonitor(raw.monitor, problems, abs);
  const jobs = normalizeJobs(raw.jobs, problems);
  const fleet = normalizeFleet(raw.fleet, problems);
  const selfRaw = isObject(raw.selfUpdate) ? raw.selfUpdate : {};
  const selfUpdate = {
    autoReloadCode: selfRaw.autoReloadCode !== false,
    allowWebUpdate: selfRaw.allowWebUpdate !== false,
  };

  if (problems.length > 0) throw new ConfigError(problems);
  const host = listen.host ?? '127.0.0.1';
  const allowedHosts = raw.allowedHosts;
  if (allowedHosts !== undefined && (!Array.isArray(allowedHosts) || allowedHosts.some((h) => !isText(h)))) {
    throw new ConfigError(['allowedHosts: a list of host names, e.g. ["example.com"]']);
  }
  const cookieSecure = raw.cookieSecure ?? 'auto';
  if (![true, false, 'auto'].includes(cookieSecure)) throw new ConfigError(['cookieSecure: true, false or "auto"']);
  return {
    listen: { host, port },
    basePath,
    allowedHosts: allowedHosts?.map((h) => h.toLowerCase()),
    cookieSecure,
    trustProxy: raw.trustProxy ?? ['127.0.0.1', '::1', 'localhost'].includes(host),
    dataDir,
    auth: { enabled: !authDisabled, passwordHash: authDisabled ? null : passwordHash },
    ui,
    monitor,
    jobs,
    fleet,
    selfUpdate,
    concurrency,
    projects,
  };
}

export async function readRawConfig(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw new ConfigError([`cannot read ${path}: ${error.code ?? error.message}`]);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ConfigError([`${path} is not valid JSON: ${error.message}`]);
  }
}

export async function loadConfig(path) {
  const raw = await readRawConfig(path);
  return normalizeConfig(raw, dirname(resolve(path)));
}

/** Validates, backs up and atomically writes raw configuration JSON to disk; preserves restrictive permissions. */
export async function saveRawConfig(path, rawObj, baseDir = dirname(resolve(path))) {
  const normalized = normalizeConfig(rawObj, baseDir);
  const absPath = resolve(path);
  let mode = 0o600;
  let uid = null;
  let gid = null;
  try {
    const st = await stat(absPath);
    mode = st.mode & 0o777;
    uid = st.uid;
    gid = st.gid;
  } catch {
    /* file does not exist yet */
  }
  const tmp = `${absPath}.${process.pid}.tmp`;
  const bak = `${absPath}.bak`;
  await copyFile(absPath, bak).then(() => chmod(bak, 0o600)).catch(() => {});
  try {
    await writeFile(tmp, `${JSON.stringify(rawObj, null, 2)}\n`, { encoding: 'utf8', mode });
    await chmod(tmp, mode).catch(() => {});
    if (uid !== null && gid !== null) await chown(tmp, uid, gid).catch(() => {});
    await rename(tmp, absPath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    if (err?.code === 'EACCES' || err?.code === 'EPERM') {
      const wrapped = new Error(
        `${err.message} — fix permissions on server with: sudo deployed doctor --fix --config ${absPath}`,
        { cause: err },
      );
      wrapped.code = err.code;
      throw wrapped;
    }
    throw err;
  }
  return normalized;
}

/** KEY=VALUE lines of an environment file; comments, blank lines and surrounding quotes go. */
export function parseEnvFile(text) {
  const env = {};
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const at = line.indexOf('=');
    if (at < 1) continue;
    const value = line.slice(at + 1).trim();
    env[line.slice(0, at).trim()] = /^(["']).*\1$/u.test(value) ? value.slice(1, -1) : value;
  }
  return env;
}
