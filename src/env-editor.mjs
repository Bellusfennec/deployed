import { chmod, chown, copyFile, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { SECRET_KEY } from './redact.mjs';

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/** Parses a .env document into ordered entries (preserving key/value and flagging sensitive keys). */
export function parseEnvDocument(text) {
  const entries = [];
  const lines = String(text ?? '').split(/\r?\n/u);
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const stripped = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const at = stripped.indexOf('=');
    if (at < 1) continue;
    const key = stripped.slice(0, at).trim();
    if (!ENV_KEY.test(key)) continue;
    let value = stripped.slice(at + 1).trim();
    if (/^".*"$/u.test(value)) {
      value = value
        .slice(1, -1)
        .replace(/\\n/gu, '\n')
        .replace(/\\r/gu, '\r')
        .replace(/\\"/gu, '"')
        .replace(/\\\\/gu, '\\');
    } else if (/^'.*'$/u.test(value)) {
      value = value.slice(1, -1);
    }
    entries.push({ key, value, sensitive: SECRET_KEY.test(key) });
  }
  return { entries };
}

function quoteValue(val) {
  const s = String(val ?? '');
  if (s === '') return '';
  if (/[\s#"'\\=\n\r]/u.test(s)) {
    const escaped = s
      .replace(/\\/gu, '\\\\')
      .replace(/"/gu, '\\"')
      .replace(/\r/gu, '\\r')
      .replace(/\n/gu, '\\n');
    return `"${escaped}"`;
  }
  return s;
}

/** Validates and serializes structured entries back into a .env file body. */
export function serializeEnvEntries(entries) {
  if (!Array.isArray(entries)) throw new Error('entries must be an array');
  const seen = new Set();
  const lines = [];
  for (let i = 0; i < entries.length; i += 1) {
    const item = entries[i];
    if (!item || typeof item !== 'object') throw new Error(`entries[${i}]: invalid entry`);
    const key = String(item.key ?? '').trim();
    if (!key) continue;
    if (!ENV_KEY.test(key)) throw new Error(`Invalid env key "${key}"`);
    if (seen.has(key)) throw new Error(`Duplicate env key "${key}"`);
    seen.add(key);
    const val = String(item.value ?? '');
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(val)) {
      throw new Error(`Value for "${key}" contains invalid control characters`);
    }
    lines.push(`${key}=${quoteValue(val)}`);
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

/** Reads an env file from disk; returns empty structure if missing. */
export async function readEnvDocument(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8');
    const { entries } = parseEnvDocument(raw);
    return { exists: true, path: filePath, raw, entries };
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { exists: false, path: filePath, raw: '', entries: [] };
    }
    throw err;
  }
}

/** Atomically saves a .env file, keeping a .bak backup and preserving file permissions/ownership. */
export async function saveEnvFile(filePath, content) {
  const absPath = resolve(filePath);
  const text = String(content ?? '');
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) {
    throw new Error('env file contains invalid control characters');
  }
  await mkdir(dirname(absPath), { recursive: true });
  let mode = 0o600;
  let uid = null;
  let gid = null;
  let existed = false;
  try {
    const st = await stat(absPath);
    existed = true;
    mode = st.mode & 0o777;
    uid = st.uid;
    gid = st.gid;
  } catch {
    /* new file */
  }
  const bak = `${absPath}.bak`;
  const tmp = `${absPath}.${process.pid}.tmp`;
  if (existed) {
    await copyFile(absPath, bak).then(() => chmod(bak, 0o600)).catch(() => {});
  }
  const finalText = text.endsWith('\n') || text === '' ? text : `${text}\n`;
  await writeFile(tmp, finalText, { encoding: 'utf8', mode });
  await chmod(tmp, mode).catch(() => {});
  if (uid !== null && gid !== null) await chown(tmp, uid, gid).catch(() => {});
  await rename(tmp, absPath);
  return { ok: true, backedUp: existed, entries: parseEnvDocument(finalText).entries };
}
