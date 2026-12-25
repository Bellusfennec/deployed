import { execFile } from 'node:child_process';
import dns from 'node:dns/promises';
import { appendFileSync, mkdirSync, readFileSync, renameSync, statfsSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import { dirname, join } from 'node:path';
import tls from 'node:tls';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const STATE_TO_CODE = { bad: 0, ok: 1, warn: 2, muted: 3 };
export const CODE_TO_STATE = { 0: 'bad', 1: 'ok', 2: 'warn', 3: 'muted' };

export const RANGES = {
  '15m': [900, 30],
  '30m': [1800, 60],
  '1h': [3600, 60],
  '6h': [21600, 72],
  '24h': [86400, 96],
  '7d': [604800, 84],
  '30d': [2592000, 90],
};

export function shortErr(err) {
  const code = err?.code || err?.cause?.code || '';
  const msg = String(err?.message || err || '');
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError' || code === 'ETIMEDOUT' || /timed out/iu.test(msg)) {
    return 'timeout';
  }
  if (code === 'ECONNREFUSED' || /refused/iu.test(msg)) return 'conn refused';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `DNS: ${code}`;
  if (/certificate|TLS|SSL/iu.test(msg)) return `TLS: ${msg.slice(0, 40)}`;
  return (msg || code || 'error').slice(0, 48);
}

function makeRes(id, group, label, target, ok, state, ms, detail, extra = {}) {
  return { id, group, label, target, ok, state, ms, detail, ...extra };
}

function httpRequestOnce(url, { method = 'GET', timeoutMs = 3500, insecure = false, hostHeader, sni } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      reject(err);
      return;
    }
    const isHttps = parsed.protocol === 'https:';
    const lib = isHttps ? https : http;
    const headers = {
      'user-agent': 'deployed-monitor/1.0',
      connection: 'close',
      ...(hostHeader ? { host: hostHeader } : {}),
    };
    const reqOpts = {
      method,
      headers,
      ...(isHttps
        ? {
            rejectUnauthorized: !insecure,
            ...(sni || hostHeader ? { servername: sni || hostHeader } : {}),
          }
        : {}),
    };
    const req = lib.request(parsed, reqOpts, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode ?? 0 }));
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
    });
    req.on('error', reject);
    req.end();
  });
}

export async function probeHttp(
  cid,
  group,
  label,
  url,
  { timeoutMs = 3500, status: expectedStatus, method = 'GET', insecure = false, hostHeader, sni } = {},
) {
  const t0 = performance.now();
  try {
    let respStatus;
    if (insecure || hostHeader || sni) {
      const res = await httpRequestOnce(url, { method, timeoutMs, insecure, hostHeader, sni });
      respStatus = res.status;
    } else {
      const resp = await fetch(url, {
        method,
        redirect: 'manual',
        headers: { 'user-agent': 'deployed-monitor/1.0', connection: 'close' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      await resp.arrayBuffer().catch(() => {});
      respStatus = resp.status;
    }
    const ms = Math.round(performance.now() - t0);
    if (method === 'HEAD' && (respStatus === 405 || respStatus === 501)) {
      return probeHttp(cid, group, label, url, { timeoutMs, status: expectedStatus, method: 'GET', insecure, hostHeader, sni });
    }
    const isOk = expectedStatus !== undefined ? respStatus === expectedStatus : respStatus >= 100 && respStatus < 500;
    return makeRes(cid, group, label, url, isOk, isOk ? 'ok' : 'bad', ms, `HTTP ${respStatus}`);
  } catch (err) {
    const ms = Math.round(performance.now() - t0);
    return makeRes(cid, group, label, url, false, 'bad', ms, shortErr(err));
  }
}

export async function probeTcp(cid, group, label, host, ports, { timeoutMs = 2000, target } = {}) {
  const list = Array.isArray(ports) && ports.length ? ports : [80];
  const t0 = performance.now();
  let lastErr = null;
  for (const port of list) {
    try {
      await new Promise((resolve, reject) => {
        const sock = net.createConnection({ host, port });
        const timer = setTimeout(() => {
          sock.destroy();
          reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
        }, timeoutMs);
        sock.once('connect', () => {
          clearTimeout(timer);
          sock.destroy();
          resolve();
        });
        sock.once('error', (e) => {
          clearTimeout(timer);
          sock.destroy();
          reject(e);
        });
      });
      const ms = Math.round(performance.now() - t0);
      const detail = list.length > 1 ? `port ${port}` : 'open';
      return makeRes(cid, group, label, target || `${host}:${port}`, true, 'ok', ms, detail);
    } catch (err) {
      lastErr = err;
    }
  }
  const ms = Math.round(performance.now() - t0);
  return makeRes(cid, group, label, target || `${host}:${list[0]}`, false, 'bad', ms, shortErr(lastErr));
}

export async function probeDns(cid, group, label, host) {
  const t0 = performance.now();
  try {
    const res = await dns.lookup(host, { all: true });
    const ms = Math.round(performance.now() - t0);
    const detail = res[0]?.address || 'resolved';
    return makeRes(cid, group, label, host, true, 'ok', ms, detail);
  } catch (err) {
    const ms = Math.round(performance.now() - t0);
    return makeRes(cid, group, label, host, false, 'bad', ms, shortErr(err));
  }
}

export async function probeCommand(cid, group, label, command, { timeoutMs = 5000 } = {}) {
  const t0 = performance.now();
  try {
    const { stdout } = await execFileAsync(command, { shell: true, timeout: timeoutMs, windowsHide: true });
    const ms = Math.round(performance.now() - t0);
    const firstLine = String(stdout || '').trim().split(/\r?\n/u)[0]?.slice(0, 40) || 'ok';
    return makeRes(cid, group, label, command, true, 'ok', ms, firstLine);
  } catch (err) {
    const ms = Math.round(performance.now() - t0);
    const msg = String(err.stderr || err.message || 'failed').trim().split(/\r?\n/u)[0]?.slice(0, 44) || 'failed';
    return makeRes(cid, group, label, command, false, 'bad', ms, msg);
  }
}

export async function systemctlShow(unit) {
  const props = ['LoadState', 'ActiveState', 'SubState', 'NRestarts', 'ActiveEnterTimestampMonotonic', 'MainPID', 'MemoryCurrent'];
  try {
    const { stdout } = await execFileAsync('systemctl', ['show', unit, ...props.map((p) => `-p${p}`)], {
      timeout: 4000,
      windowsHide: true,
    });
    const out = {};
    for (const line of stdout.split(/\r?\n/u)) {
      const idx = line.indexOf('=');
      if (idx > 0) out[line.slice(0, idx)] = line.slice(idx + 1);
    }
    return out;
  } catch {
    return null;
  }
}

export async function probeSystemd(cid, group, label, unit, { isPrimary = false } = {}) {
  const p = await systemctlShow(unit);
  if (!p || p.LoadState === 'not-found') {
    return makeRes(cid, group, label, unit, false, 'muted', null, 'n/a');
  }
  const active = p.ActiveState || '';
  const sub = p.SubState || '';
  const restarts = p.NRestarts || '';
  if (active === 'active' && (sub === 'running' || sub === 'exited')) {
    return makeRes(cid, group, label, unit, true, 'ok', null, sub);
  }
  if (active === 'inactive' && isPrimary) {
    return makeRes(cid, group, label, unit, false, 'muted', null, 'stopped');
  }
  if (active === 'activating') {
    return makeRes(cid, group, label, unit, false, 'warn', null, 'starting');
  }
  if (sub === 'auto-restart' || active === 'failed') {
    const suffix = /^\d+$/u.test(restarts) && Number(restarts) > 0 ? ` (${restarts})` : '';
    const stateLabel = active === 'failed' ? 'failed' : 'crash loop';
    return makeRes(cid, group, label, unit, false, 'bad', null, `${stateLabel}${suffix}`);
  }
  return makeRes(cid, group, label, unit, false, isPrimary ? 'warn' : 'bad', null, `${active}/${sub}`);
}

function defaultGatewayLinux() {
  try {
    const text = readFileSync('/proc/net/route', 'utf8');
    for (const line of text.split(/\r?\n/u).slice(1)) {
      const parts = line.trim().split(/\s+/u);
      if (parts.length < 4) continue;
      const [, dest, gwHex, flagsHex] = parts;
      if (dest === '00000000' && (parseInt(flagsHex, 16) & 0x2)) {
        if (gwHex.length === 8) {
          const bytes = gwHex.match(/../gu).map((h) => parseInt(h, 16)).reverse();
          return bytes.join('.');
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

export async function probeGateway() {
  const gw = defaultGatewayLinux();
  if (!gw) return makeRes('gateway', 'lan', 'gateway', 'default gw', false, 'muted', null, 'n/a');
  const t0 = performance.now();
  try {
    const { stdout } = await execFileAsync('ping', ['-c', '1', '-W', '2', gw], { timeout: 3000, windowsHide: true });
    let ms = Math.round(performance.now() - t0);
    const m = /time[=<]([\d.]+)\s*ms/u.exec(stdout);
    if (m) ms = Math.max(1, Math.round(Number(m[1])));
    return makeRes('gateway', 'lan', 'gateway', gw, true, 'ok', ms, 'ping ok');
  } catch {
    const tcp = await probeTcp('gateway', 'lan', 'gateway', gw, [443, 80], { timeoutMs: 2000, target: gw });
    if (!tcp.ok) tcp.detail = 'unreachable';
    return tcp;
  }
}

export async function probeTls(host, port = 443, warnDays = 14, { sni } = {}) {
  const t0 = performance.now();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const sock = tls.connect({ host, port, servername: sni || host, rejectUnauthorized: true }, () => {
      const ms = Math.round(performance.now() - t0);
      try {
        const cert = sock.getPeerCertificate();
        sock.end();
        if (!cert || !cert.valid_to) {
          return finish({ ok: false, state: 'bad', days: null, expires: '', cn: host, issuer: '', ms, error: 'no cert' });
        }
        const expMs = Date.parse(cert.valid_to);
        const days = Math.floor((expMs - Date.now()) / 86_400_000);
        const expires = new Date(expMs).toISOString().slice(0, 10);
        const cn = cert.subject?.CN || host;
        const issuer = cert.issuer?.O || cert.issuer?.CN || '';
        const state = days < 0 ? 'bad' : warnDays > 0 && days <= warnDays ? 'warn' : 'ok';
        finish({ ok: days >= 0, state, days, expires, cn, issuer, ms, error: '' });
      } catch (err) {
        sock.destroy();
        finish({ ok: false, state: 'bad', days: null, expires: '', cn: host, issuer: '', ms, error: shortErr(err) });
      }
    });
    sock.setTimeout(4000, () => {
      sock.destroy();
      finish({ ok: false, state: 'bad', days: null, expires: '', cn: host, issuer: '', ms: Math.round(performance.now() - t0), error: 'timeout' });
    });
    sock.on('error', (err) => {
      sock.destroy();
      finish({ ok: false, state: 'bad', days: null, expires: '', cn: host, issuer: '', ms: Math.round(performance.now() - t0), error: shortErr(err) });
    });
  });
}

export class HostSampler {
  #prevCpu = null;

  constructor() {
    // Prime CPU counters so the very first read/probe already returns a real %
    this.read();
  }

  read(diskPath = '/') {
    const out = {
      cpu: null,
      load: null,
      cores: os.cpus().length || null,
      ram_pct: null,
      ram_used_gb: null,
      ram_total_gb: null,
      swap_pct: null,
      disk_pct: null,
      disk_used_gb: null,
      disk_total_gb: null,
      platform: os.platform(),
    };

    // CPU: prefer /proc/stat on Linux, fallback to os.cpus()
    let readLinuxCpu = false;
    try {
      const first = readFileSync('/proc/stat', 'utf8').split(/\r?\n/u)[0]?.trim().split(/\s+/u);
      if (first?.[0] === 'cpu') {
        const vals = first.slice(1).map(Number);
        const idle = vals[3] + (vals[4] || 0);
        const total = vals.reduce((a, b) => a + b, 0);
        if (this.#prevCpu) {
          const dTotal = total - this.#prevCpu.total;
          const dIdle = idle - this.#prevCpu.idle;
          if (dTotal > 0) out.cpu = Math.round((1 - dIdle / dTotal) * 1000) / 10;
        }
        this.#prevCpu = { total, idle };
        readLinuxCpu = true;
      }
    } catch {
      /* non-Linux */
    }
    if (!readLinuxCpu) {
      const cpus = os.cpus();
      let idle = 0;
      let total = 0;
      for (const c of cpus) {
        idle += c.times.idle;
        total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
      }
      if (this.#prevCpu) {
        const dTotal = total - this.#prevCpu.total;
        const dIdle = idle - this.#prevCpu.idle;
        if (dTotal > 0) out.cpu = Math.round((1 - dIdle / dTotal) * 1000) / 10;
      }
      this.#prevCpu = { total, idle };
    }

    const load = os.loadavg()[0];
    if (Number.isFinite(load) && os.platform() !== 'win32') out.load = Math.round(load * 100) / 100;

    // RAM / Swap
    let readMeminfo = false;
    try {
      const mem = {};
      for (const line of readFileSync('/proc/meminfo', 'utf8').split(/\r?\n/u)) {
        const idx = line.indexOf(':');
        if (idx > 0) mem[line.slice(0, idx)] = parseInt(line.slice(idx + 1).trim(), 10) * 1024;
      }
      const total = mem.MemTotal || 0;
      const avail = mem.MemAvailable ?? mem.MemFree ?? 0;
      if (total > 0) {
        const used = Math.max(0, total - avail);
        out.ram_total_gb = Math.round((total / 1024 ** 3) * 10) / 10;
        out.ram_used_gb = Math.round((used / 1024 ** 3) * 10) / 10;
        out.ram_pct = Math.round((used / total) * 1000) / 10;
        readMeminfo = true;
      }
      const st = mem.SwapTotal || 0;
      const sf = mem.SwapFree || 0;
      if (st > 0) out.swap_pct = Math.round((Math.max(0, st - sf) / st) * 1000) / 10;
    } catch {
      /* non-Linux */
    }
    if (!readMeminfo) {
      const total = os.totalmem();
      const free = os.freemem();
      if (total > 0) {
        const used = Math.max(0, total - free);
        out.ram_total_gb = Math.round((total / 1024 ** 3) * 10) / 10;
        out.ram_used_gb = Math.round((used / 1024 ** 3) * 10) / 10;
        out.ram_pct = Math.round((used / total) * 1000) / 10;
      }
    }

    // Disk
    try {
      const target = os.platform() === 'win32' && diskPath === '/' ? process.cwd() : diskPath;
      const st = statfsSync(target);
      const total = Number(st.blocks) * Number(st.bsize);
      const avail = Number(st.bavail) * Number(st.bsize);
      if (total > 0) {
        const used = Math.max(0, total - avail);
        out.disk_total_gb = Math.round((total / 1024 ** 3) * 10) / 10;
        out.disk_used_gb = Math.round((used / 1024 ** 3) * 10) / 10;
        out.disk_pct = Math.round((used / total) * 1000) / 10;
      }
    } catch {
      /* ignore */
    }

    return out;
  }
}

/** Root-cause diagnosis across project chain, dependencies, host network, TLS & host vitals. */
export function diagnose({
  checksById,
  project = null,
  globalConfig = {},
  tls: tlsInfo = null,
  host = null,
  deployActive = false,
}) {
  const st = (cid) => checksById[cid]?.state ?? 'muted';
  const isBad = (cid) => st(cid) === 'bad';
  const isOk = (cid) => st(cid) === 'ok';
  const allIds = Object.keys(checksById);
  const failedTags = allIds.filter((cid) => isBad(cid));

  const mon = project?.monitor;
  const chain = mon?.chain ?? [];
  const deps = mon?.dependencies ?? [];
  const rules = mon?.diagnosisRules ?? [];

  // 1. Custom diagnosisRules take precedence
  for (const rule of rules) {
    const matches = Object.entries(rule.when).every(([cid, expected]) => st(cid) === expected);
    if (matches) {
      return { level: rule.level, title: rule.title, detail: rule.detail || '', tags: failedTags };
    }
  }

  // 2. Project chain analysis
  if (chain.length > 0) {
    const first = chain[0];
    const firstCheck = checksById[first.id];
    const nextBad = chain.slice(1).find((c) => isBad(c.id));
    if (first.type === 'systemd' && st(first.id) === 'muted' && firstCheck?.detail === 'stopped' && (nextBad || deployActive)) {
      return {
        level: 'warn',
        title: `${first.label} stopped (deploy likely in progress)`,
        detail: `${first.unit} is stopped.`,
        tags: failedTags.length ? failedTags : [first.id],
      };
    }
    if (first.type === 'systemd' && isBad(first.id)) {
      return {
        level: 'bad',
        title: `${first.label} down (${firstCheck?.detail || 'failed'})`,
        detail: `Unit ${first.unit}: ${firstCheck?.detail || 'failed'}. Check the unit log.`,
        tags: failedTags,
      };
    }

    // Find first failing hop in the chain
    const badIdx = chain.findIndex((c) => isBad(c.id));
    if (badIdx !== -1) {
      const badHop = chain[badIdx];
      const badCheck = checksById[badHop.id];
      const badDep = deps.find((d) => isBad(d.id));
      if (badIdx <= 1 && badDep) {
        return {
          level: 'bad',
          title: `Dependency ${badDep.label} unreachable — ${badHop.label} not responding`,
          detail: `${badDep.label} (${checksById[badDep.id]?.detail || 'err'}), and ${badHop.label} returned: ${badCheck?.detail || 'err'}.`,
          tags: failedTags,
        };
      }
      if (badIdx === chain.length - 1 && badIdx > 0) {
        const lanTargets = globalConfig.lanTargets ?? [];
        const lanBad = lanTargets.filter((t) => isBad(t.id)).length;
        if (isBad('gateway') && lanBad >= 2) {
          return {
            level: 'bad',
            title: 'Lost connection to LAN and gateway',
            detail: `${chain[badIdx - 1].label} is alive locally, but gateway and LAN hosts are unreachable.`,
            tags: failedTags,
          };
        }
        if (isBad('ext_tcp') && isBad('ext_http')) {
          return {
            level: 'bad',
            title: `${chain[badIdx - 1].label} is up, but host lost external internet`,
            detail: 'Local app is running, but external IP and HTTPS are unreachable.',
            tags: failedTags,
          };
        }
        if (isOk('ext_tcp') && (isBad('ext_dns') || isBad('dns_local'))) {
          return {
            level: 'bad',
            title: 'DNS issue — external IP connectivity works',
            detail: 'External IP is reachable, but domain resolution failed.',
            tags: failedTags,
          };
        }
        return {
          level: 'bad',
          title: `${chain[badIdx - 1].label} is up, but ${badHop.label} is unreachable (proxy / network / TLS)`,
          detail: `${badHop.label} returned: ${badCheck?.detail || 'err'}.`,
          tags: failedTags,
        };
      }
      return {
        level: 'bad',
        title: `Hop "${badHop.label}" failed`,
        detail: `${badCheck?.target || badHop.label}: ${badCheck?.detail || 'err'}.`,
        tags: failedTags,
      };
    }
  }

  // 3. Global network & dependencies
  if (isBad('ext_tcp') || isBad('ext_http')) {
    return {
      level: 'bad',
      title: 'Host lost external internet access',
      detail: 'External endpoints are not responding from the server.',
      tags: failedTags,
    };
  }

  const badDep = deps.find((d) => isBad(d.id));
  if (badDep) {
    return {
      level: 'bad',
      title: `Dependency unreachable: ${badDep.label}`,
      detail: `${checksById[badDep.id]?.target || badDep.label}: ${checksById[badDep.id]?.detail || 'err'}.`,
      tags: failedTags,
    };
  }

  const badUnits = allIds.filter((cid) => cid.startsWith('unit_') && isBad(cid));
  if (badUnits.length > 0) {
    const names = badUnits.map((cid) => checksById[cid]?.label || cid).join(', ');
    return {
      level: 'bad',
      title: `Local service issue: ${names}`,
      detail: 'One or more systemd units are not running.',
      tags: failedTags,
    };
  }

  const lanTargets = globalConfig.lanTargets ?? [];
  const badLan = lanTargets.filter((t) => isBad(t.id)).map((t) => t.label);
  if (isBad('gateway')) badLan.unshift('gateway');
  if (badLan.length > 0) {
    return {
      level: 'warn',
      title: 'LAN host reachability issues',
      detail: `Unreachable: ${badLan.join(', ')}.`,
      tags: failedTags,
    };
  }

  // 4. TLS
  const warnDays = mon?.tls?.warnDays ?? globalConfig.tlsWarnDays ?? 14;
  if (tlsInfo && tlsInfo.days != null) {
    if (tlsInfo.days < 0) {
      return { level: 'bad', title: `TLS certificate expired for ${tlsInfo.cn}`, detail: `Expired ${tlsInfo.expires}.`, tags: ['tls'] };
    }
    if (warnDays > 0 && tlsInfo.days <= warnDays) {
      return {
        level: 'warn',
        title: `TLS certificate expiring soon for ${tlsInfo.cn} (${tlsInfo.days}d left)`,
        detail: `Valid until ${tlsInfo.expires}.`,
        tags: ['tls'],
      };
    }
  }

  // 5. Host vitals
  const hostCfg = globalConfig.host ?? {};
  const ramBad = hostCfg.ramBadPct ?? 90;
  const diskBad = hostCfg.diskBadPct ?? 90;
  if (host) {
    const parts = [];
    if (host.ram_pct != null && host.ram_pct > ramBad) parts.push(`RAM ${host.ram_pct}%`);
    if (host.disk_pct != null && host.disk_pct > diskBad) parts.push(`Disk ${host.disk_pct}%`);
    if (parts.length > 0) {
      return {
        level: 'warn',
        title: 'High host resource usage',
        detail: `Critical usage: ${parts.join(', ')}.`,
        tags: ['host'],
      };
    }
  }

  return {
    level: 'ok',
    title: 'All checks healthy',
    detail: chain.length ? 'App chain, dependencies, network, and host resources are normal.' : 'Services, network, and host resources are normal.',
    tags: [],
  };
}

export class Monitor {
  #config;
  #scheduler;
  #path;
  #samples = [];
  #latest = { checks: [], checksByProject: {}, tlsByProject: {}, host: {}, diagByProject: {}, diagGlobal: null };
  #lastProbeAt = 0;
  #writesSincePrune = 0;
  #sampler = new HostSampler();
  #timer = null;
  #probing = null;
  #stopped = false;
  #say = () => {};
  storageWarn = '';

  constructor({ config, scheduler, dataDir, log = () => {} }) {
    this.#config = config;
    this.#scheduler = scheduler;
    this.#say = log;
    this.#path = join(dataDir, 'monitor.jsonl');
    this.#loadHistory();
  }

  start() {
    this.#stopped = false;
    if (!this.#config.monitor?.enabled) return;
    this.#loop();
  }

  stop() {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#timer = null;
  }

  #effectiveTls(pid, rawTls) {
    if (!rawTls) return null;
    const project = pid ? this.#config.projects.find((p) => p.id === pid) ?? null : null;
    const warnDays = project?.monitor?.tls?.warnDays ?? this.#config.monitor?.tlsWarnDays ?? 14;
    if (rawTls.days == null) return { ...rawTls, warnDays };
    const state = rawTls.days < 0 ? 'bad' : warnDays > 0 && rawTls.days <= warnDays ? 'warn' : 'ok';
    return { ...rawTls, warnDays, state };
  }

  reloadConfig(newConfig) {
    const wasEnabled = this.#config.monitor?.enabled;
    this.#config = newConfig;
    const mon = newConfig.monitor ?? {};
    const globalById = Object.fromEntries((this.#latest.globalResults ?? []).map((r) => [r.id, r]));
    for (const p of newConfig.projects ?? []) {
      const rawTls = this.#latest.tlsByProject[p.id];
      const effTls = this.#effectiveTls(p.id, rawTls);
      if (effTls) this.#latest.tlsByProject[p.id] = effTls;
      const combined = this.#latest.checksByProject[p.id] ?? [];
      if (combined.length > 0 || effTls) {
        const byRaw = { ...globalById };
        for (const r of combined) byRaw[r.rawId] = r;
        this.#latest.diagByProject[p.id] = diagnose({
          checksById: byRaw,
          project: p,
          globalConfig: mon,
          tls: effTls,
          host: this.#latest.host,
        });
      }
    }
    if (this.#latest.globalResults?.length) {
      this.#latest.diagGlobal = diagnose({
        checksById: globalById,
        project: null,
        globalConfig: mon,
        tls: null,
        host: this.#latest.host,
      });
    }
    if (!newConfig.monitor?.enabled) {
      clearTimeout(this.#timer);
      this.#timer = null;
    } else if (!wasEnabled && !this.#stopped) {
      this.#loop();
    } else if (!this.#stopped) {
      if (this.#probing) {
        this.#probing.finally(() => {
          if (!this.#stopped && this.#config.monitor?.enabled) {
            this.probeOnce().catch((err) => this.#say(`monitor probe error: ${err.message}`));
          }
        });
      } else {
        this.probeOnce().catch((err) => this.#say(`monitor probe error: ${err.message}`));
      }
    }
  }

  async #loop() {
    if (this.#stopped || !this.#config.monitor?.enabled) return;
    try {
      await this.probeOnce();
    } catch {
      /* keep loop alive */
    }
    if (!this.#stopped && this.#config.monitor?.enabled) {
      const ms = Math.max(5, this.#config.monitor.intervalSec ?? 30) * 1000;
      this.#timer = setTimeout(() => this.#loop(), ms);
    }
  }

  async triggerNow() {
    if (Date.now() - this.#lastProbeAt < 3000 && this.#latest.checks.length > 0) return;
    await this.probeOnce();
  }

  #runCheckSpec(spec, group, isPrimary = false) {
    if (spec.type === 'systemd') return probeSystemd(spec.id, group, spec.label, spec.unit, { isPrimary });
    if (spec.type === 'http') {
      return probeHttp(spec.id, group, spec.label, spec.url, {
        timeoutMs: spec.timeoutMs ?? 3500,
        status: spec.status,
        method: spec.method ?? 'GET',
        insecure: spec.insecure === true,
        hostHeader: spec.hostHeader,
        sni: spec.sni,
      });
    }
    if (spec.type === 'tcp') return probeTcp(spec.id, group, spec.label, spec.host, spec.ports, { timeoutMs: spec.timeoutMs ?? 2000 });
    if (spec.type === 'dns') return probeDns(spec.id, group, spec.label, spec.host);
    if (spec.type === 'command') return probeCommand(spec.id, group, spec.label, spec.command, { timeoutMs: spec.timeoutMs ?? 5000 });
    return null;
  }

  async probeOnce() {
    if (this.#probing) return this.#probing;
    this.#probing = this.#doProbe().finally(() => {
      this.#probing = null;
    });
    return this.#probing;
  }

  async #doProbe() {
    const cfg = this.#config;
    const mon = cfg.monitor;
    const now = Math.floor(Date.now() / 1000);

    // Global tasks
    const globalTasks = [];
    for (const u of mon.units ?? []) {
      globalTasks.push(probeSystemd(`unit_${u.id}`, 'local', u.label, u.unit));
    }
    if (mon.gateway?.enabled !== false) globalTasks.push(probeGateway());
    for (const t of mon.lanTargets ?? []) {
      globalTasks.push(probeTcp(t.id, 'lan', t.label, t.host, t.ports, { timeoutMs: 1500, target: t.host }));
    }
    if (mon.external?.enabled !== false) {
      if (mon.external?.tcp) {
        globalTasks.push(probeTcp('ext_tcp', 'ext', 'external IP', mon.external.tcp.host, [mon.external.tcp.port], { timeoutMs: 2500 }));
      }
      if (mon.external?.dns) globalTasks.push(probeDns('ext_dns', 'ext', 'external DNS', mon.external.dns));
      if (mon.external?.http) globalTasks.push(probeHttp('ext_http', 'ext', 'external HTTPS', mon.external.http, { timeoutMs: 4000, method: 'HEAD' }));
    }

    const hostPromise = mon.host?.enabled !== false ? Promise.resolve(this.#sampler.read(mon.host?.diskPath ?? '/')) : Promise.resolve({});

    // Per-project tasks
    const projectPromises = cfg.projects.map(async (p) => {
      const pm = p.monitor;
      const chainPromises = (pm?.chain ?? []).map((spec, idx) =>
        this.#runCheckSpec({ ...spec, id: `${p.id}:${spec.id}`, rawId: spec.id }, 'app', idx === 0).then((r) => ({ ...r, rawId: spec.id })),
      );
      const depPromises = (pm?.dependencies ?? []).map((spec) =>
        this.#runCheckSpec({ ...spec, id: `${p.id}:${spec.id}`, rawId: spec.id }, 'local').then((r) => ({ ...r, rawId: spec.id })),
      );
      const tlsPromise = pm?.tls
        ? probeTls(pm.tls.host, pm.tls.port ?? 443, pm.tls.warnDays ?? mon.tlsWarnDays ?? 14, { sni: pm.tls.sni })
        : Promise.resolve(null);
      let publicHost = pm?.tls?.host || null;
      if (!publicHost && pm?.chain) {
        for (let i = pm.chain.length - 1; i >= 0; i--) {
          if (pm.chain[i].type === 'http' && pm.chain[i].url) {
            try {
              const h = new URL(pm.chain[i].url).hostname;
              if (h && !['127.0.0.1', 'localhost', '::1'].includes(h)) {
                publicHost = h;
                break;
              }
            } catch {
              /* ignore */
            }
          }
        }
      }
      const hasCustomDnsLocal = (pm?.chain ?? []).some((c) => c.id === 'dns_local') || (pm?.dependencies ?? []).some((c) => c.id === 'dns_local');
      const dnsLocalPromise = publicHost && !hasCustomDnsLocal
        ? probeDns(`${p.id}:dns_local`, 'lan', `DNS (${publicHost})`, publicHost).then((r) => ({ ...r, rawId: 'dns_local' }))
        : Promise.resolve(null);
      const [chainRes, depRes, tlsRes, dnsLocalRes] = await Promise.all([
        Promise.all(chainPromises),
        Promise.all(depPromises),
        tlsPromise,
        dnsLocalPromise,
      ]);
      return { project: p, chainRes, depRes, tlsRes, dnsLocalRes };
    });

    const [globalResults, host, projectResults] = await Promise.all([
      Promise.all(globalTasks),
      hostPromise,
      Promise.all(projectPromises),
    ]);

    const globalById = Object.fromEntries(globalResults.filter(Boolean).map((r) => [r.id, r]));
    const checksByProject = {};
    const tlsByProject = {};
    const diagByProject = {};
    const allChecks = [...globalResults.filter(Boolean)];
    const tlsMap = {};

    const statuses = await this.#scheduler.list().catch(() => []);
    const busyMap = Object.fromEntries(statuses.map((s) => [s.id, s.busy !== 'idle']));

    const liveCfg = this.#config;
    const liveMon = liveCfg.monitor ?? {};

    for (const { project, chainRes, depRes, tlsRes, dnsLocalRes } of projectResults) {
      const liveProj = liveCfg.projects.find((p) => p.id === project.id) ?? project;
      const combined = [...chainRes, ...depRes, ...(dnsLocalRes ? [dnsLocalRes] : [])];
      checksByProject[project.id] = combined;
      const effTls = this.#effectiveTls(project.id, tlsRes);
      tlsByProject[project.id] = effTls;
      if (effTls?.days != null) tlsMap[project.id] = effTls.days;
      allChecks.push(...combined);
      const byRaw = { ...globalById };
      for (const r of combined) byRaw[r.rawId] = r;
      diagByProject[project.id] = diagnose({
        checksById: byRaw,
        project: liveProj,
        globalConfig: liveMon,
        tls: effTls,
        host,
        deployActive: Boolean(busyMap[project.id]),
      });
    }

    const diagGlobal = diagnose({ checksById: globalById, project: null, globalConfig: liveMon, tls: null, host });

    const compactChecks = {};
    for (const c of allChecks) {
      compactChecks[c.id] = [STATE_TO_CODE[c.state] ?? 0, c.ms ?? null, String(c.detail ?? '').slice(0, 40)];
    }
    const sample = {
      ts: now,
      c: compactChecks,
      h: { cpu: host.cpu ?? null, ram: host.ram_pct ?? null, disk: host.disk_pct ?? null, load: host.load ?? null },
      ...(Object.keys(tlsMap).length ? { tls: tlsMap } : {}),
    };

    this.#samples.push(sample);
    if (this.#samples.length > 100000) this.#samples.shift();
    this.#latest = { checks: allChecks, checksByProject, tlsByProject, host, diagByProject, diagGlobal, globalResults: globalResults.filter(Boolean) };
    this.#lastProbeAt = Date.now();
    this.#appendSample(sample);
    return sample;
  }

  #ensureWritablePath() {
    try {
      mkdirSync(dirname(this.#path), { recursive: true });
      appendFileSync(this.#path, '', 'utf8');
    } catch (err) {
      const fallback = join(os.tmpdir(), 'deployed_monitor.jsonl');
      if (this.#path !== fallback) {
        this.storageWarn = `Cannot write to ${this.#path} (${err.code || err.message}), writing history to ${fallback}`;
        this.#path = fallback;
      }
    }
  }

  #loadHistory() {
    const retentionSec = (this.#config.monitor?.retentionDays ?? 7) * 86400;
    const cutoff = Math.floor(Date.now() / 1000) - retentionSec;
    for (const candidate of [this.#path, join(os.tmpdir(), 'deployed_monitor.jsonl')]) {
      try {
        const text = readFileSync(candidate, 'utf8');
        for (const line of text.split(/\r?\n/u)) {
          if (!line.trim()) continue;
          try {
            const rec = JSON.parse(line);
            if ((rec.ts ?? 0) >= cutoff) this.#samples.push(rec);
          } catch {
            /* skip corrupt line */
          }
        }
        break;
      } catch {
        /* try next */
      }
    }
  }

  #appendSample(sample) {
    this.#ensureWritablePath();
    try {
      appendFileSync(this.#path, `${JSON.stringify(sample)}\n`, 'utf8');
      this.#writesSincePrune += 1;
      if (this.#writesSincePrune >= 120) {
        this.#writesSincePrune = 0;
        this.#pruneFile();
      }
    } catch (err) {
      this.storageWarn = `Failed to write history: ${err.code || err.message}`;
    }
  }

  #pruneFile() {
    const retentionSec = (this.#config.monitor?.retentionDays ?? 7) * 86400;
    const cutoff = Math.floor(Date.now() / 1000) - retentionSec;
    try {
      const lines = readFileSync(this.#path, 'utf8').split(/\r?\n/u);
      const kept = [];
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          if ((JSON.parse(line).ts ?? 0) >= cutoff) kept.push(line);
        } catch {
          /* skip */
        }
      }
      const tmp = `${this.#path}.tmp`;
      writeFileSync(tmp, kept.length ? `${kept.join('\n')}\n` : '', 'utf8');
      renameSync(tmp, this.#path);
    } catch {
      /* ignore */
    }
  }

  #computeIncidents(inWindow, project, visibleChecks) {
    const mon = this.#config.monitor;
    const interval = mon.intervalSec ?? 30;
    const criticalIds = visibleChecks.filter((c) => c.critical !== false).map((c) => c.id);
    const labelMap = Object.fromEntries(visibleChecks.map((c) => [c.id, c.label]));
    const firstChain = project?.monitor?.chain?.[0];
    const firstChainCid = firstChain ? `${project.id}:${firstChain.id}` : null;
    const secondChain = project?.monitor?.chain?.[1];
    const secondChainCid = secondChain ? `${project.id}:${secondChain.id}` : null;

    const rawEvents = [];
    for (const s of inWindow) {
      const cmap = s.c ?? {};
      const failed = [];
      let isDeploy = false;
      if (firstChainCid && secondChainCid) {
        const u = cmap[firstChainCid];
        const h = cmap[secondChainCid];
        if (u?.[0] === 3 && h?.[0] === 0) {
          isDeploy = true;
          failed.push(firstChainCid);
        }
      }
      for (const cid of criticalIds) {
        if (cmap[cid]?.[0] === 0) failed.push(cid);
      }
      rawEvents.push({ ts: s.ts, failed: failed.length ? failed : null, isDeploy, cmap });
    }

    const incidents = [];
    let cur = null;
    let okGap = 0;
    for (const ev of rawEvents) {
      if (ev.failed) {
        if (!cur) {
          cur = { start: ev.ts, end: ev.ts, failed: new Set(ev.failed), isDeploy: ev.isDeploy, cmap: ev.cmap };
        } else {
          cur.end = ev.ts;
          for (const f of ev.failed) cur.failed.add(f);
          cur.isDeploy = cur.isDeploy || ev.isDeploy;
        }
        okGap = 0;
      } else if (cur) {
        okGap += 1;
        if (okGap > 1) {
          incidents.push(cur);
          cur = null;
          okGap = 0;
        }
      }
    }
    const ongoing = cur !== null;
    if (cur) incidents.push(cur);

    const out = [];
    for (let idx = incidents.length - 1; idx >= 0; idx--) {
      const inc = incidents[idx];
      const isOngoing = ongoing && idx === incidents.length - 1;
      const byRaw = {};
      for (const [cid, arr] of Object.entries(inc.cmap)) {
        const rawId = project && cid.startsWith(`${project.id}:`) ? cid.slice(project.id.length + 1) : cid;
        byRaw[rawId] = { id: rawId, state: CODE_TO_STATE[arr[0]] ?? 'bad', ms: arr[1], detail: arr[2] ?? '' };
      }
      const diag = diagnose({ checksById: byRaw, project, globalConfig: mon });
      const failedArr = [...inc.failed];
      out.push({
        start: inc.start,
        end: inc.end,
        ongoing: isOngoing,
        dur: Math.max(interval, inc.end - inc.start + interval),
        failed: failedArr,
        failed_labels: failedArr.map((id) => labelMap[id] || id),
        diagnosis: diag.title,
        is_deploy: inc.isDeploy,
      });
      if (out.length >= 250) break;
    }
    return out;
  }

  async getData({ projectId = null, range = '24h' } = {}) {
    const rangeKey = RANGES[range] ? range : '24h';
    const [windowSec, numBuckets] = RANGES[rangeKey];
    const project = projectId ? this.#config.projects.find((p) => p.id === projectId) ?? null : this.#config.projects[0] ?? null;
    const pid = project?.id ?? null;
    const mon = this.#config.monitor ?? {};
    const hasProjChecks = Boolean((project?.monitor?.chain?.length ?? 0) > 0 || (project?.monitor?.dependencies?.length ?? 0) > 0);
    const hasGlobalChecks = Boolean(
      (mon.units?.length ?? 0) > 0
      || mon.gateway?.enabled !== false
      || (mon.lanTargets?.length ?? 0) > 0
      || mon.external?.enabled !== false,
    );
    const hasConfiguredChecks = hasProjChecks || hasGlobalChecks;

    if (
      this.#config.monitor?.enabled
      && ((this.#latest.checks.length === 0 && hasConfiguredChecks)
        || (pid && hasProjChecks && !(this.#latest.checksByProject[pid]?.length > 0)))
    ) {
      let waitTimer = null;
      await Promise.race([
        this.probeOnce().catch(() => {}),
        new Promise((resolve) => {
          waitTimer = setTimeout(resolve, 2500);
          waitTimer.unref?.();
        }),
      ]);
      clearTimeout(waitTimer);
    }

    const projChecks = pid ? this.#latest.checksByProject[pid] ?? [] : [];
    const globalChecks = this.#latest.globalResults ?? [];
    const checks = [...projChecks, ...globalChecks].map((c) => ({ ...c }));

    const now = Math.floor(Date.now() / 1000);
    const tStart = now - windowSec;
    const inWindow = this.#samples.filter((s) => (s.ts ?? 0) >= tStart);
    const bucketSec = windowSec / numBuckets;

    const series = {};
    for (const c of checks) {
      const buckets = Array.from({ length: numBuckets }, (_, i) => ({
        t0: Math.floor(tStart + i * bucketSec),
        t1: Math.floor(tStart + (i + 1) * bucketSec),
        ok: 0,
        bad: 0,
        warn: 0,
        muted: 0,
        total: 0,
        msSum: 0,
        msCnt: 0,
        ms_max: null,
        err: '',
      }));
      let okCnt = 0;
      let evalCnt = 0;
      for (const s of inWindow) {
        const entry = s.c?.[c.id];
        if (!entry) continue;
        const idx = Math.min(numBuckets - 1, Math.max(0, Math.floor((s.ts - tStart) / bucketSec)));
        const b = buckets[idx];
        const [code, ms, det] = entry;
        b.total += 1;
        if (code === 1) {
          b.ok += 1;
          okCnt += 1;
          evalCnt += 1;
        } else if (code === 0) {
          b.bad += 1;
          evalCnt += 1;
          if (det) b.err = det;
        } else if (code === 2) {
          b.warn += 1;
          evalCnt += 1;
          if (det && !b.err) b.err = det;
        } else {
          b.muted += 1;
        }
        if (ms != null && code !== 0) {
          // A failed probe's time (a timeout, a refused connection) is not the service's latency.
          b.msSum += ms;
          b.msCnt += 1;
          if (b.ms_max === null || ms > b.ms_max) b.ms_max = ms;
        }
      }
      series[c.id] = buckets.map((b) => ({
        t0: b.t0,
        t1: b.t1,
        ok: b.ok,
        bad: b.bad,
        warn: b.warn,
        muted: b.muted,
        total: b.total,
        ms_avg: b.msCnt ? Math.round(b.msSum / b.msCnt) : null,
        ms_max: b.ms_max,
        err: b.err,
      }));
      c.uptime = evalCnt ? Math.round((okCnt / evalCnt) * 1000) / 10 : null;
    }

    const hBucketsN = Math.min(60, numBuckets);
    const hBucketSec = windowSec / hBucketsN;
    const hostSeries = Array.from({ length: hBucketsN }, (_, i) => {
      const b0 = tStart + i * hBucketSec;
      const b1 = tStart + (i + 1) * hBucketSec;
      const sub = inWindow.filter((s) => s.ts >= b0 && s.ts < b1).map((s) => s.h ?? {});
      const avg = (arr) => (arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10 : null);
      return {
        t: Math.floor(b0),
        cpu: avg(sub.map((x) => x.cpu).filter((v) => v != null)),
        ram: avg(sub.map((x) => x.ram).filter((v) => v != null)),
        load: avg(sub.map((x) => x.load).filter((v) => v != null)),
      };
    });

    const chainSpecs = project?.monitor?.chain ?? [];
    const appChain = chainSpecs.map((spec) => checks.find((c) => c.id === `${pid}:${spec.id}`)).filter(Boolean);
    const localDns = pid ? checks.find((c) => c.id === `${pid}:dns_local`) : null;
    const netChain = ['gateway', localDns ? `${pid}:dns_local` : 'ext_dns', 'ext_tcp', 'ext_http']
      .map((id) => checks.find((c) => c.id === id))
      .filter(Boolean);

    const groups = [
      { id: 'app', title: 'App chain' },
      { id: 'local', title: 'Local services & dependencies' },
      { id: 'lan', title: 'Internal network (LAN / gateway)' },
      { id: 'ext', title: 'External internet' },
    ];

    let deploys = [];
    if (pid && this.#scheduler?.store) {
      try {
        const runs = await this.#scheduler.store.listRuns(pid, 100);
        deploys = runs
          .filter((r) => (r.kind === 'deploy' || r.kind === 'rollback') && r.status !== 'queued' && r.status !== 'running')
          .map((r) => ({
            id: r.id,
            ts: Math.floor(new Date(r.startedAt ?? r.createdAt).getTime() / 1000),
            sha: r.sha ? r.sha.slice(0, 7) : '',
            kind: r.kind,
            status: r.status,
            subject: r.subject || '',
            author: r.author || r.diff?.author || '',
          }))
          .filter((d) => Number.isFinite(d.ts) && d.ts >= tStart && d.ts <= now)
          .sort((a, b) => a.ts - b.ts);
      } catch {
        deploys = [];
      }
    }

    return {
      ts: now,
      projectId: pid,
      range: rangeKey,
      retentionDays: this.#config.monitor?.retentionDays ?? 7,
      interval: this.#config.monitor?.intervalSec ?? 30,
      samples: inWindow.length,
      hasConfiguredChecks,
      warmingUp: Boolean(this.#config.monitor?.enabled && ((hasProjChecks && projChecks.length === 0) || (hasConfiguredChecks && checks.length === 0))),
      storageWarn: this.storageWarn,
      diagnosis: (pid ? this.#latest.diagByProject[pid] : null) ?? this.#latest.diagGlobal ?? { level: 'ok', title: 'Waiting for first probe…', detail: '', tags: [] },
      chains: { app: appChain, net: netChain },
      groups,
      checks,
      series,
      deploys,
      tls: pid ? this.#effectiveTls(pid, this.#latest.tlsByProject[pid]) : null,
      host: this.#latest.host,
      hostSeries,
      incidents: this.#computeIncidents(inWindow, project, checks),
      allIncidents: this.#computeIncidents(this.#samples, project, checks),
    };
  }

  /** Public, sanitized status snapshot (no internal IPs, paths, unit names, or raw errors). */
  getPublicStatus() {
    const cfg = this.#config.monitor?.publicStatus ?? { enabled: false };
    const allowList = Array.isArray(cfg.projects) && cfg.projects.length > 0 ? new Set(cfg.projects) : null;
    const now = Math.floor(Date.now() / 1000);
    const t24 = now - 86400;
    const t7 = now - 7 * 86400;
    const win24 = this.#samples.filter((s) => (s.ts ?? 0) >= t24);
    const win7 = this.#samples.filter((s) => (s.ts ?? 0) >= t7);

    const calcUptime = (samples, ids) => {
      let ok = 0;
      let total = 0;
      for (const s of samples) {
        let saw = false;
        let bad = false;
        for (const id of ids) {
          const entry = s.c?.[id];
          if (!entry) continue;
          const code = entry[0];
          if (code === 3) continue;
          saw = true;
          if (code === 0) bad = true;
        }
        if (saw) {
          total += 1;
          if (!bad) ok += 1;
        }
      }
      return total ? Math.round((ok / total) * 1000) / 10 : null;
    };

    const services = [];
    for (const p of this.#config.projects) {
      if (allowList && !allowList.has(p.id)) continue;
      const pid = p.id;
      const diag = this.#latest.diagByProject[pid];
      const projChecks = this.#latest.checksByProject[pid] ?? [];
      const checkIds = projChecks.map((c) => c.id);
      const lastHttp = [...projChecks].reverse().find((c) => c.ok && c.ms != null);

      const numBuckets = 48;
      const bucketSec = 86400 / numBuckets;
      const buckets24h = Array.from({ length: numBuckets }, (_, i) => ({
        t0: Math.floor(t24 + i * bucketSec),
        t1: Math.floor(t24 + (i + 1) * bucketSec),
        ok: 0,
        bad: 0,
        warn: 0,
        total: 0,
      }));
      for (const s of win24) {
        const idx = Math.min(numBuckets - 1, Math.max(0, Math.floor((s.ts - t24) / bucketSec)));
        const b = buckets24h[idx];
        let saw = false;
        let anyBad = false;
        let anyWarn = false;
        for (const cid of checkIds) {
          const entry = s.c?.[cid];
          if (!entry) continue;
          const code = entry[0];
          if (code === 3) continue;
          saw = true;
          if (code === 0) anyBad = true;
          else if (code === 2) anyWarn = true;
        }
        if (saw) {
          b.total += 1;
          if (anyBad) b.bad += 1;
          else if (anyWarn) b.warn += 1;
          else b.ok += 1;
        }
      }

      const rawIncidents = this.#computeIncidents(win7, p, projChecks);
      const incidents = rawIncidents.slice(0, 10).map((inc) => ({
        start: inc.start,
        end: inc.end,
        duration: inc.dur ?? Math.max(0, (inc.end ?? inc.start) - inc.start),
        ongoing: Boolean(inc.ongoing),
        isDeploy: Boolean(inc.is_deploy),
        cause: inc.is_deploy ? 'deploy' : 'disruption',
      }));

      services.push({
        id: pid,
        name: p.name || pid,
        level: diag?.level || 'muted',
        uptime24h: calcUptime(win24, checkIds),
        uptime7d: calcUptime(win7, checkIds),
        latencyMs: lastHttp?.ms ?? null,
        buckets24h,
        incidents,
      });
    }

    let overall = 'muted';
    if (services.some((s) => s.level === 'bad')) overall = 'bad';
    else if (services.some((s) => s.level === 'warn')) overall = 'warn';
    else if (services.some((s) => s.level === 'ok')) overall = 'ok';

    return {
      title: cfg.title || this.#config.ui?.title || 'Status',
      description: cfg.description || '',
      overall,
      updatedAt: new Date().toISOString(),
      services,
    };
  }

  getSummary(projectId = null) {
    if (!this.#config.monitor?.enabled) {
      return { level: 'muted', text: 'monitor off', ms: null, title: 'Monitoring is disabled in config' };
    }
    const project = projectId ? this.#config.projects.find((p) => p.id === projectId) : this.#config.projects[0];
    const pid = project?.id;
    const diag = (pid ? this.#latest.diagByProject[pid] : null) ?? this.#latest.diagGlobal;
    if (!diag) return { level: 'muted', text: 'monitor…', ms: null, title: 'Running initial probe' };
    const projChecks = pid ? this.#latest.checksByProject[pid] ?? [] : [];
    const lastHttp = [...projChecks].reverse().find((c) => c.ok && c.ms != null);
    const ms = lastHttp?.ms ?? null;
    const text =
      diag.level === 'ok' && ms != null
        ? `monitor (${ms}ms)`
        : ms != null
          ? `monitor (${lastHttp.label} ${ms}ms)`
          : 'monitor';
    return { level: diag.level, text, ms, title: diag.title };
  }
}

function formatBytesHuman(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

async function measureDirBytes(targetPath) {
  if (process.platform === 'win32') return null;
  try {
    const { stdout } = await execFileAsync('du', ['-sb', targetPath], { timeout: 4000, windowsHide: true });
    const num = Number(String(stdout).trim().split(/\s+/u)[0]);
    return Number.isFinite(num) && num >= 0 ? num : null;
  } catch {
    try {
      const { stdout } = await execFileAsync('du', ['-sk', targetPath], { timeout: 4000, windowsHide: true });
      const kb = Number(String(stdout).trim().split(/\s+/u)[0]);
      return Number.isFinite(kb) && kb >= 0 ? kb * 1024 : null;
    } catch {
      return null;
    }
  }
}

/** Measures disk usage of key deployed directories, logs, and systemd journal. Never throws. */
export async function getDiskBreakdown(config) {
  const candidates = [];
  const seen = new Set();
  const push = (id, label, path) => {
    if (!path || seen.has(path)) return;
    seen.add(path);
    candidates.push({ id, label, path });
  };
  if (config?.dataDir) push('data', 'deployed data', config.dataDir);
  for (const p of config?.projects ?? []) {
    const target = p.strategy === 'releases' ? p.release?.dir : p.workdir;
    if (target) push(`proj:${p.id}`, `${p.name || p.id} (${p.strategy})`, target);
  }
  if (process.platform === 'linux') push('varlog', '/var/log', '/var/log');

  const items = [];
  for (const c of candidates) {
    const bytes = await measureDirBytes(c.path);
    if (bytes !== null) {
      items.push({ ...c, bytes, human: formatBytesHuman(bytes) });
    }
  }

  if (process.platform === 'linux') {
    try {
      const { stdout } = await execFileAsync('journalctl', ['--disk-usage'], { timeout: 4000, windowsHide: true });
      const m = /take up\s+([\d.]+)\s*([KMGT])/iu.exec(String(stdout));
      if (m) {
        const mult = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }[m[2].toUpperCase()] ?? 1;
        const bytes = Math.round(Number(m[1]) * mult);
        items.push({ id: 'journald', label: 'systemd journal', path: '/var/log/journal', bytes, human: formatBytesHuman(bytes) });
      }
    } catch {
      /* ignore */
    }
  }

  items.sort((a, b) => b.bytes - a.bytes);
  return { items, platform: process.platform };
}
