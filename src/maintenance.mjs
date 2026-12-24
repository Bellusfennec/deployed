import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';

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
