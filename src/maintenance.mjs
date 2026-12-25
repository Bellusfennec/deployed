import { execFile } from 'node:child_process';
import { chmod, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function escHtml(str) {
  return String(str ?? '')
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}

export function maintenancePaths(project) {
  const dir = project.maintenance?.dir || join(process.cwd(), 'data', 'maintenance');
  const id = project.id;
  return {
    dir,
    flagPath: join(dir, `${id}.flag`),
    htmlPath: join(dir, `${id}.html`),
  };
}

/**
 * Generates a self-contained single-file HTML5 maintenance page.
 * Zero external requests so nginx can safely return it for every 503 response.
 */
export function renderDefaultMaintenanceHtml({
  projectName = '',
  title = '',
  message = '',
  retryAfterSec = 30,
  lang = 'en',
} = {}) {
  const isRu = lang === 'ru';
  const safeRetry = Number.isInteger(retryAfterSec) && retryAfterSec >= 5 && retryAfterSec <= 3600 ? retryAfterSec : 30;
  const heading = title || (isRu ? 'Идёт обновление' : 'Scheduled Maintenance');
  const bodyText =
    message ||
    (isRu
      ? 'Мы обновляем сервис и выполняем технические работы. Страница обновится автоматически, как только всё будет готово.'
      : 'We are deploying an update and performing brief maintenance. This page will reload automatically once the service is back.');
  const statusLabel = isRu ? 'Технические работы' : 'Maintenance in progress';
  const retryLabel = isRu
    ? `Автоматическая проверка каждые ${safeRetry} сек.`
    : `Checking automatically every ${safeRetry}s.`;
  const reloadBtn = isRu ? 'Обновить сейчас' : 'Reload now';
  const docTitle = projectName ? `${heading} — ${projectName}` : heading;

  return `<!doctype html>
<html lang="${isRu ? 'ru' : 'en'}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <meta http-equiv="refresh" content="${safeRetry}">
  <title>${escHtml(docTitle)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f8fa;
      --card: #ffffff;
      --border: #d0d7de;
      --text: #1f2328;
      --muted: #656d76;
      --accent: #0969da;
      --accent-soft: rgba(9, 105, 218, 0.12);
      --amber: #9a6700;
      --amber-soft: rgba(212, 167, 44, 0.16);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0d1117;
        --card: #161b22;
        --border: #30363d;
        --text: #e6edf3;
        --muted: #8b949e;
        --accent: #58a6ff;
        --accent-soft: rgba(88, 166, 255, 0.14);
        --amber: #e3b341;
        --amber-soft: rgba(210, 153, 34, 0.18);
      }
    }
    * { box-sizing: border-box; }
    html, body { height: 100%; margin: 0; }
    body {
      display: grid;
      place-items: center;
      padding: 24px;
      background: var(--bg);
      color: var(--text);
      font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    }
    .card {
      width: 100%;
      max-width: 480px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 36px 32px;
      text-align: center;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.08);
    }
    .icon-wrap {
      width: 56px;
      height: 56px;
      margin: 0 auto 20px;
      border-radius: 14px;
      display: grid;
      place-items: center;
      background: var(--accent-soft);
      color: var(--accent);
    }
    .spinner {
      animation: spin 2.2s linear infinite;
      transform-origin: center;
    }
    @keyframes spin {
      to { transform: rotate(360deg); }
    }
    @media (prefers-reduced-motion: reduce) {
      .spinner { animation: none; }
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      margin-bottom: 14px;
      border-radius: 999px;
      background: var(--amber-soft);
      color: var(--amber);
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.02em;
    }
    .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: currentColor;
    }
    h1 {
      margin: 0 0 10px;
      font-size: 24px;
      line-height: 1.25;
      letter-spacing: -0.02em;
    }
    p {
      margin: 0 0 22px;
      color: var(--muted);
    }
    .meta {
      font-size: 12px;
      color: var(--muted);
      margin-bottom: 18px;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 9px 18px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: transparent;
      color: var(--text);
      font: inherit;
      font-size: 14px;
      font-weight: 500;
      cursor: pointer;
    }
    .btn:hover {
      border-color: var(--accent);
      color: var(--accent);
    }
    .project {
      margin-top: 20px;
      font-size: 12px;
      color: var(--muted);
      opacity: 0.8;
    }
  </style>
</head>
<body>
  <main class="card" role="status" aria-live="polite">
    <div class="icon-wrap" aria-hidden="true">
      <svg class="spinner" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M21 12a9 9 0 1 1-6.219-8.56"></path>
      </svg>
    </div>
    <div class="badge"><span class="dot"></span>${escHtml(statusLabel)}</div>
    <h1>${escHtml(heading)}</h1>
    <p>${escHtml(bodyText)}</p>
    <div class="meta">${escHtml(retryLabel)}</div>
    <button type="button" class="btn" id="reload-btn">${escHtml(reloadBtn)}</button>
    ${projectName ? `<div class="project">${escHtml(projectName)}</div>` : ''}
  </main>
  <script>
    (function () {
      var btn = document.getElementById('reload-btn');
      if (btn) btn.addEventListener('click', function () { location.reload(); });
      var delay = ${safeRetry * 1000};
      function check() {
        fetch(location.href, { method: 'HEAD', cache: 'no-store' })
          .then(function (r) { if (r.status !== 503) location.reload(); })
          .catch(function () {});
      }
      setInterval(check, delay);
    })();
  </script>
</body>
</html>
`;
}

/**
 * Resolves HTML content for a project: either custom `htmlFile` or the built-in default page.
 * Relative `htmlFile` paths are resolved against `projectDir` (or `project.workdir` / `project.release.dir`).
 */
export async function resolveHtmlContent(project, { projectDir = null, lang = 'en' } = {}) {
  const m = project.maintenance ?? {};
  const fallbackHtml = () =>
    renderDefaultMaintenanceHtml({
      projectName: project.name || project.id,
      title: m.title || '',
      message: m.message || '',
      retryAfterSec: m.retryAfterSec ?? 30,
      lang,
    });

  if (!m.htmlFile) {
    return { html: fallbackHtml(), source: 'default', resolvedPath: null };
  }
  const baseDir = projectDir || project.workdir || project.release?.dir || process.cwd();
  const resolvedPath = isAbsolute(m.htmlFile) ? m.htmlFile : resolve(baseDir, m.htmlFile);
  try {
    const html = await readFile(resolvedPath, 'utf8');
    return { html, source: 'file', resolvedPath };
  } catch (err) {
    return {
      html: fallbackHtml(),
      source: 'fallback',
      resolvedPath,
      warning: `maintenance htmlFile not found or unreadable (${resolvedPath}: ${err.code ?? err.message}); using default page`,
    };
  }
}

/** Ensures the maintenance directory is world-readable/traversable (0755) for nginx. */
export async function ensureMaintenanceDir(dir, dataDir = null) {
  await mkdir(dir, { recursive: true, mode: 0o755 });
  await chmod(dir, 0o755).catch(() => {});
  if (dataDir) {
    const absData = resolve(dataDir);
    const absDir = resolve(dir);
    if (absDir === absData || absDir.startsWith(absData + sep)) {
      // Allow nginx (www-data) to traverse dataDir into maintenance/ without listing dataDir or reading projects/.
      await chmod(absData, 0o711).catch(() => {});
      await chmod(join(absData, 'projects'), 0o700).catch(() => {});
    }
  }
}

async function atomicWritePublic(targetPath, content) {
  const tmp = `${targetPath}.${process.pid}.tmp`;
  await writeFile(tmp, content, { encoding: 'utf8', mode: 0o644 });
  await chmod(tmp, 0o644).catch(() => {});
  await rename(tmp, targetPath);
}

/** Writes the maintenance HTML and activates the flag file atomically. */
export async function enableMaintenance(
  project,
  { reason = 'deploy', projectDir = null, lang = 'en', dataDir = null, log = () => {} } = {},
) {
  const { dir, flagPath, htmlPath } = maintenancePaths(project);
  await ensureMaintenanceDir(dir, dataDir);
  const resolved = await resolveHtmlContent(project, { projectDir, lang });
  if (resolved.warning) log(resolved.warning);
  await atomicWritePublic(htmlPath, resolved.html);
  const payload = {
    project: project.id,
    reason,
    startedAt: new Date().toISOString(),
  };
  await atomicWritePublic(flagPath, `${JSON.stringify(payload, null, 2)}\n`);
  return { ...payload, source: resolved.source, flagPath, htmlPath };
}

/** Removes the maintenance flag file (keeps HTML file for quick re-enable / inspection). */
export async function disableMaintenance(project) {
  const { flagPath } = maintenancePaths(project);
  await rm(flagPath, { force: true });
}

/** Returns current maintenance configuration and runtime flag status for a project. */
export async function getMaintenanceStatus(project) {
  const m = project.maintenance ?? {};
  const { dir, flagPath, htmlPath } = maintenancePaths(project);
  let active = false;
  let reason = null;
  let startedAt = null;
  try {
    const raw = await readFile(flagPath, 'utf8');
    active = true;
    try {
      const parsed = JSON.parse(raw);
      reason = typeof parsed.reason === 'string' ? parsed.reason : 'unknown';
      startedAt = typeof parsed.startedAt === 'string' ? parsed.startedAt : null;
    } catch {
      reason = 'unknown';
    }
  } catch {
    active = false;
  }
  return {
    enabled: Boolean(m.enabled),
    active,
    reason,
    startedAt,
    when: m.when ?? (project.strategy === 'releases' ? 'activate' : 'deploy'),
    htmlFile: m.htmlFile ?? null,
    dir,
    flagPath,
    htmlPath,
    retryAfterSec: m.retryAfterSec ?? 30,
    keepOnFail: Boolean(m.keepOnFail),
    title: m.title ?? '',
    message: m.message ?? '',
  };
}

/** Generates a ready-to-paste nginx configuration snippet for this project's maintenance page. */
export function renderNginxSnippet(project) {
  const { dir, flagPath } = maintenancePaths(project);
  const safeId = project.id.replace(/[^a-z0-9_]/giu, '_');
  const retry = project.maintenance?.retryAfterSec ?? 30;
  const nginxDir = dir.replace(/\\/gu, '/');
  const nginxFlag = flagPath.replace(/\\/gu, '/');

  return `# Maintenance page for "${project.id}" (HTTP 503 with Retry-After)
# Put error_page + @maintenance inside your server { ... } block:
error_page 503 @maintenance_${safeId};
location @maintenance_${safeId} {
    root ${nginxDir};
    add_header Retry-After ${retry} always;
    add_header Cache-Control "no-store" always;
    rewrite ^(.*)$ /${project.id}.html break;
}

# Put this check ONLY inside the app's location / { ... } block
# (do NOT put it in server { } if deployed panel runs under /deploy/):
location / {
    if (-f ${nginxFlag}) {
        return 503;
    }
    # ... your existing proxy_pass / root directives ...
}
`;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function maintenanceMarkers(projectId) {
  return {
    serverStart: `# deployed:maintenance:${projectId}:start`,
    serverEnd: `# deployed:maintenance:${projectId}:end`,
    checkStart: `# deployed:maintenance-check:${projectId}:start`,
    checkEnd: `# deployed:maintenance-check:${projectId}:end`,
  };
}

/** Removes any previously injected deployed maintenance blocks for `projectId`. */
export function removeMaintenanceFromNginxConfig(configText, projectId) {
  const { serverStart, serverEnd, checkStart, checkEnd } = maintenanceMarkers(projectId);
  let out = String(configText ?? '');
  for (const [start, end] of [
    [serverStart, serverEnd],
    [checkStart, checkEnd],
  ]) {
    const re = new RegExp(`(?:\\r?\\n)?[ \\t]*${escapeRegExp(start)}[\\s\\S]*?${escapeRegExp(end)}[ \\t]*(?:\\r?\\n)?`, 'gu');
    out = out.replace(re, '\n');
  }
  return out.replace(/\n{3,}/gu, '\n\n');
}

/** Finds all top-level nginx blocks matching `{ ... }` while ignoring comments and quotes. */
function findBlocks(text, startIdx = 0, endIdx = text.length) {
  const blocks = [];
  let i = startIdx;
  while (i < endIdx) {
    const ch = text[i];
    if (ch === '#') {
      const nl = text.indexOf('\n', i);
      i = nl === -1 ? endIdx : nl + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < endIdx) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '{') {
      // Capture header on the same statement (back to previous ;, {, }, or startIdx).
      let hStart = i - 1;
      while (hStart >= startIdx && text[hStart] !== ';' && text[hStart] !== '{' && text[hStart] !== '}') {
        hStart -= 1;
      }
      const header = text.slice(hStart + 1, i).replace(/#[^\n]*/gu, '').trim();
      let depth = 1;
      let j = i + 1;
      while (j < endIdx && depth > 0) {
        const c = text[j];
        if (c === '#') {
          const nl = text.indexOf('\n', j);
          j = nl === -1 ? endIdx : nl + 1;
          continue;
        }
        if (c === '"' || c === "'") {
          const quote = c;
          j += 1;
          while (j < endIdx) {
            if (text[j] === '\\') {
              j += 2;
              continue;
            }
            if (text[j] === quote) {
              j += 1;
              break;
            }
            j += 1;
          }
          continue;
        }
        if (c === '{') depth += 1;
        else if (c === '}') depth -= 1;
        j += 1;
      }
      if (depth === 0) {
        blocks.push({ header, openBrace: i, closeBrace: j - 1 });
        i = j;
        continue;
      }
    }
    i += 1;
  }
  return blocks;
}

function lineIndentAt(text, idx) {
  const nl = text.lastIndexOf('\n', idx - 1);
  const line = text.slice(nl + 1, idx);
  const m = /^[ \t]*/u.exec(line);
  return m ? m[0] : '';
}

function isExactRootLocation(header) {
  return /^location\s+\/$/u.test(header.replace(/\s+/gu, ' ').trim());
}

/**
 * Safely and idempotently injects maintenance blocks into an nginx site config.
 * Only touches `location / {` blocks (never `/deploy/`, `location = /`, or other paths).
 */
export function injectMaintenanceIntoNginxConfig(configText, project) {
  const clean = removeMaintenanceFromNginxConfig(configText, project.id);
  const { dir, flagPath } = maintenancePaths(project);
  const safeId = project.id.replace(/[^a-z0-9_]/giu, '_');
  const retry = project.maintenance?.retryAfterSec ?? 30;
  const nginxDir = dir.replace(/\\/gu, '/');
  const nginxFlag = flagPath.replace(/\\/gu, '/');
  const { serverStart, serverEnd, checkStart, checkEnd } = maintenanceMarkers(project.id);
  const eol = clean.includes('\r\n') ? '\r\n' : '\n';

  const topBlocks = findBlocks(clean);
  const edits = [];

  for (const srv of topBlocks) {
    if (!/^server\b/u.test(srv.header)) continue;
    const innerBlocks = findBlocks(clean, srv.openBrace + 1, srv.closeBrace);
    const rootLocations = innerBlocks.filter((b) => isExactRootLocation(b.header));
    if (rootLocations.length === 0) continue;

    for (const loc of rootLocations) {
      const locIndent = lineIndentAt(clean, loc.openBrace);
      const innerIndent = `${locIndent}    `;
      const snippet = [
        `${innerIndent}${checkStart}`,
        `${innerIndent}if (-f ${nginxFlag}) {`,
        `${innerIndent}    return 503;`,
        `${innerIndent}}`,
        `${innerIndent}${checkEnd}`,
      ].join(eol);
      edits.push({
        pos: loc.openBrace + 1,
        text: `${eol}${snippet}`,
      });
    }

    const srvIndent = lineIndentAt(clean, srv.closeBrace);
    const innerIndent = `${srvIndent}    `;
    const srvSnippet = [
      `${innerIndent}${serverStart}`,
      `${innerIndent}error_page 503 @maintenance_${safeId};`,
      `${innerIndent}location @maintenance_${safeId} {`,
      `${innerIndent}    root ${nginxDir};`,
      `${innerIndent}    add_header Retry-After ${retry} always;`,
      `${innerIndent}    add_header Cache-Control "no-store" always;`,
      `${innerIndent}    rewrite ^(.*)$ /${project.id}.html break;`,
      `${innerIndent}}`,
      `${innerIndent}${serverEnd}`,
    ].join(eol);
    const lineStart = clean.lastIndexOf('\n', srv.closeBrace - 1) + 1;
    edits.push({
      pos: lineStart,
      text: `${srvSnippet}${eol}`,
    });
  }

  if (edits.length === 0) {
    throw new Error('No server block with "location / {" found in nginx config');
  }

  // Apply edits from end to start so offsets stay valid.
  edits.sort((a, b) => b.pos - a.pos);
  let result = clean;
  for (const edit of edits) {
    result = result.slice(0, edit.pos) + edit.text + result.slice(edit.pos);
  }
  return result;
}

function extractProjectHosts(project) {
  const hosts = new Set();
  const addUrl = (raw) => {
    if (!raw || typeof raw !== 'string') return;
    try {
      const h = new URL(raw).hostname.toLowerCase();
      if (h && h !== '127.0.0.1' && h !== 'localhost' && h !== '::1') hosts.add(h);
    } catch {
      /* ignore invalid url */
    }
  };
  for (const link of project.ui?.links ?? []) addUrl(link?.url);
  for (const check of project.monitor?.chain ?? []) addUrl(check?.url);
  return hosts;
}

/**
 * Discovers nginx site config files that contain a `server { ... location / { ... } }` block.
 */
export async function discoverNginxConfigs(
  project,
  { dirs = ['/etc/nginx/sites-enabled', '/etc/nginx/conf.d'] } = {},
) {
  const seen = new Set();
  const configs = [];
  const projectHosts = extractProjectHosts(project);
  const idLower = String(project.id ?? '').toLowerCase();
  const marker = maintenanceMarkers(project.id).serverStart;

  for (const dir of dirs) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      if (entry.name.endsWith('.bak') || entry.name.endsWith('.deployed.bak')) continue;
      const fullPath = join(dir, entry.name);
      let real;
      try {
        real = await realpath(fullPath);
      } catch {
        continue;
      }
      if (seen.has(real)) continue;
      seen.add(real);

      let text;
      try {
        text = await readFile(real, 'utf8');
      } catch {
        continue;
      }

      const topBlocks = findBlocks(text);
      const hasRootLoc = topBlocks.some(
        (srv) => /^server\b/u.test(srv.header) && findBlocks(text, srv.openBrace + 1, srv.closeBrace).some((b) => isExactRootLocation(b.header)),
      );
      if (!hasRootLoc) continue;

      const serverNames = [];
      for (const m of text.matchAll(/^[ \t]*server_name[ \t]+([^;#]+);/gmu)) {
        for (const token of m[1].trim().split(/\s+/u)) {
          if (token && token !== '_' && !serverNames.includes(token)) serverNames.push(token);
        }
      }

      const installed = text.includes(marker);
      let score = 0;
      if (installed) score += 20;
      for (const name of serverNames) {
        if (projectHosts.has(name.toLowerCase())) score += 100;
      }
      if (idLower && (entry.name.toLowerCase().includes(idLower) || real.toLowerCase().includes(idLower))) {
        score += 50;
      }
      if (entry.name === 'default' || entry.name === '00-default-reject.conf') score -= 10;

      configs.push({
        path: fullPath,
        realPath: real,
        serverNames,
        installed,
        recommended: false,
        _score: score,
      });
    }
  }

  configs.sort((a, b) => b._score - a._score || a.path.localeCompare(b.path));
  if (configs.length > 0 && configs[0]._score > 0) configs[0].recommended = true;
  return configs.map(({ _score, ...rest }) => rest);
}

/**
 * Best-effort, never throws: makes sure nginx serves the maintenance page for this project.
 * Connects automatically when there is exactly one obvious site config (or a clearly best match).
 */
export async function autoConnectNginx(project, { dataDir = null, log = () => {}, dirs, runExec } = {}) {
  try {
    const configs = await discoverNginxConfigs(project, { dirs });
    if (configs.some((c) => c.installed)) return { connected: true, changed: false };
    if (configs.length === 0) {
      log('nginx: no site config with "location /" found, so the site will not show the maintenance page. Connect it in Settings, maintenance, "nginx".');
      return { connected: false, reason: 'none' };
    }
    const pick = configs.find((c) => c.recommended) ?? (configs.length === 1 ? configs[0] : null);
    if (!pick) {
      log('nginx: several site configs found, pick one in Settings, maintenance, "nginx" to show the maintenance page.');
      return { connected: false, reason: 'ambiguous' };
    }
    await applyMaintenanceToNginx(project, { configPath: pick.path, dataDir, ...(runExec ? { runExec } : {}) });
    log(`nginx: maintenance page connected in ${pick.path}, nginx reloaded`);
    return { connected: true, changed: true, configPath: pick.path };
  } catch (error) {
    log(`warning: could not connect the maintenance page to nginx: ${error.message}`);
    return { connected: false, reason: 'error', error: error.message };
  }
}

async function defaultRunExec(cmd, args) {
  const res = await execFileAsync(cmd, args, { timeout: 15_000 });
  return { stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

/**
 * Rewrites one nginx config with `transform(original)`, verifies it with `nginx -t`, rolls the file
 * back if nginx rejects it, then reloads nginx. Never leaves nginx with a broken config.
 */
async function rewriteNginxConfig(
  project,
  {
    configPath,
    nginxDirs = ['/etc/nginx'],
    dataDir = null,
    runExec = defaultRunExec,
    writeFileFn = writeFile,
    action = null,
    appConfigPath = null,
    binPath = null,
    nodePath = process.execPath,
    transform,
    backup = true,
  } = {},
) {
  if (!configPath || typeof configPath !== 'string' || !isAbsolute(configPath)) {
    throw new Error('configPath must be an absolute path inside nginx directory');
  }
  const resolvedTarget = resolve(configPath);
  const isInsideAllowed = (candidate) =>
    nginxDirs.some((d) => {
      const absDir = resolve(d);
      return candidate === absDir || candidate.startsWith(absDir + sep);
    });
  if (!isInsideAllowed(resolvedTarget)) {
    throw new Error(`configPath must be inside ${nginxDirs.join(', ')}`);
  }

  const realTarget = await realpath(resolvedTarget);
  if (!isInsideAllowed(realTarget)) {
    throw new Error(`resolved configPath must be inside ${nginxDirs.join(', ')}`);
  }
  const original = await readFile(realTarget, 'utf8');
  const updated = transform(original);
  const { dir } = maintenancePaths(project);
  await ensureMaintenanceDir(dir, dataDir);

  const backupPath = join(dir, `${project.id}.nginx.bak`);
  if (backup) await writeFileFn(backupPath, original, { encoding: 'utf8', mode: 0o600 }).catch(() => {});

  try {
    await writeFileFn(realTarget, updated, 'utf8');
  } catch (err) {
    if (err?.code === 'EACCES' || err?.code === 'EPERM') {
      const fixCommand = appConfigPath
        ? `sudo deployed doctor --fix --config ${resolve(appConfigPath)}`
        : 'sudo deployed doctor --fix';
      if (action && appConfigPath && binPath && process.platform !== 'win32') {
        try {
          await runExec('sudo', [
            '-n',
            nodePath,
            binPath,
            'maintenance-nginx',
            action,
            '--config',
            resolve(appConfigPath),
            '--project',
            project.id,
            '--nginx-config',
            realTarget,
          ]);
          return { ok: true, configPath: resolvedTarget, realPath: realTarget, backupPath, reloaded: true, viaSudo: true };
        } catch (sudoErr) {
          const msg = `${sudoErr?.stderr ?? ''} ${sudoErr?.message ?? ''}`.trim();
          if (/password is required|not allowed|a password|afraid i can't do that|may not run sudo/iu.test(msg)) {
            const wrapped = new Error(
              `Permission denied writing ${realTarget}. Run once on server to enable 1-click nginx setup: ${fixCommand}`,
              { cause: err },
            );
            wrapped.code = 'SUDOERS_REQUIRED';
            wrapped.fixCommand = fixCommand;
            throw wrapped;
          }
          throw new Error(msg || err.message, { cause: sudoErr });
        }
      }
      const wrapped = new Error(`${err.message} — run on server: ${fixCommand}`, { cause: err });
      wrapped.code = err.code;
      wrapped.fixCommand = fixCommand;
      throw wrapped;
    }
    throw err;
  }

  const execWithSudoFallback = async (cmd, args) => {
    try {
      return await runExec(cmd, args);
    } catch (err) {
      const msg = `${err.stderr ?? ''} ${err.message ?? ''}`;
      if (/permission denied|must be root|failed.*open/iu.test(msg)) {
        return await runExec('sudo', ['-n', cmd, ...args]);
      }
      throw err;
    }
  };

  try {
    await execWithSudoFallback('nginx', ['-t']);
  } catch (err) {
    await writeFileFn(realTarget, original, 'utf8');
    const detail = (err.stderr || err.message || 'nginx -t failed').trim();
    throw new Error(`nginx -t failed (changes rolled back): ${detail}`);
  }

  try {
    await execWithSudoFallback('systemctl', ['reload', 'nginx']);
  } catch {
    await execWithSudoFallback('nginx', ['-s', 'reload']);
  }

  return { ok: true, configPath: resolvedTarget, realPath: realTarget, backupPath, reloaded: true };
}

/** Adds the maintenance page to one nginx config (idempotent), checks it and reloads nginx. */
export function applyMaintenanceToNginx(project, options = {}) {
  return rewriteNginxConfig(project, {
    ...options,
    action: 'apply',
    transform: (original) => injectMaintenanceIntoNginxConfig(original, project),
  });
}

/**
 * Rolls the maintenance page back out of nginx: removes only the blocks deployed added
 * (everything else in the config stays), checks the result and reloads nginx.
 * Without `configPath` it cleans every config that contains the project's blocks.
 */
export async function removeMaintenanceFromNginx(project, { configPath = null, dirs, ...options } = {}) {
  let targets;
  if (configPath) {
    targets = [configPath];
  } else {
    const configs = await discoverNginxConfigs(project, { dirs });
    targets = configs.filter((c) => c.installed).map((c) => c.path);
  }
  if (targets.length === 0) return { ok: true, removed: [], reloaded: false };
  const removed = [];
  for (const path of targets) {
    await rewriteNginxConfig(project, {
      ...options,
      action: 'remove',
      configPath: path,
      transform: (original) => removeMaintenanceFromNginxConfig(original, project.id),
    });
    removed.push(path);
  }
  return { ok: true, removed, reloaded: true };
}
