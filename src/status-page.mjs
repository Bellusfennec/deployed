function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}

function approxWidth(text) {
  let w = 0;
  for (const ch of String(text ?? '')) {
    if (/[mwMW]/u.test(ch)) w += 8.5;
    else if (/[ilIjt1.,:;|!]/u.test(ch)) w += 4;
    else if (/[A-Z]/u.test(ch)) w += 7;
    else w += 6.2;
  }
  return Math.round(Math.max(24, w + 14));
}

export const BADGE_COLORS = {
  ok: '#3fb950',
  warn: '#d29922',
  bad: '#f85149',
  muted: '#6e7681',
};

/** Renders a crisp flat SVG status badge safe for README embeds and strict CSP. */
export function renderBadgeSvg({ label = 'status', statusText = 'unknown', color = BADGE_COLORS.muted } = {}) {
  const safeLabel = escapeXml(label);
  const safeStatus = escapeXml(statusText);
  const safeColor = /^#[0-9a-fA-F]{3,8}$/u.test(String(color)) ? String(color) : BADGE_COLORS.muted;
  const lw = approxWidth(label);
  const rw = approxWidth(statusText);
  const total = lw + rw;
  const lx = Math.round(lw / 2);
  const rx = Math.round(lw + rw / 2);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="20" role="img" aria-label="${safeLabel}: ${safeStatus}">`,
    `<title>${safeLabel}: ${safeStatus}</title>`,
    `<clipPath id="r"><rect width="${total}" height="20" rx="4" fill="#fff"/></clipPath>`,
    `<g clip-path="url(#r)">`,
    `<rect width="${lw}" height="20" fill="#21262d"/>`,
    `<rect x="${lw}" width="${rw}" height="20" fill="${safeColor}"/>`,
    `</g>`,
    `<g fill="#fff" text-anchor="middle" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,Helvetica,Arial,sans-serif" font-size="11" font-weight="600">`,
    `<text x="${lx}" y="14" fill="#e6edf3">${safeLabel}</text>`,
    `<text x="${rx}" y="14" fill="#0d1117">${safeStatus}</text>`,
    `</g>`,
    `</svg>`,
  ].join('');
}
