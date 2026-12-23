const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/gu;
// user:password@ in any address, and a bare token@ in an http(s) one (a GitHub token is used that way).
const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/giu;
const URL_TOKEN = /(\bhttps?:\/\/)[^\s/@:]+@/giu;

/** Values shorter than this are not treated as secrets: replacing "1" would shred the log. */
const MIN_SECRET_LENGTH = 6;

export const SECRET_KEY = /secret|token|passw|credential|private|api[_-]?key|auth|_key$|^key$/iu;

/** Only values whose variable name says "secret": hiding every value would shred ordinary logs. */
export function secretValues(env) {
  return Object.entries(env ?? {})
    .filter(([key, value]) => SECRET_KEY.test(key) && value.length >= MIN_SECRET_LENGTH)
    .map(([, value]) => value);
}

/** A function that hides every secret value and any password inside a URL. */
export function makeRedactor(secrets) {
  const values = [...new Set(secrets)].filter((v) => v.length >= MIN_SECRET_LENGTH);
  values.sort((a, b) => b.length - a.length);
  return (line) => {
    let out = line.replace(URL_CREDENTIALS, '$1***@').replace(URL_TOKEN, '$1***@');
    for (const value of values) out = out.split(value).join('***');
    return out;
  };
}

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu;

/**
 * One printable line: colour codes removed, a carriage-return progress line reduced to its last
 * state, other control characters dropped (a commit message or a build must not be able to send
 * escape sequences to a terminal that later reads the log).
 */
export function cleanLine(raw) {
  const text = raw.replace(ANSI, '');
  const at = text.lastIndexOf('\r');
  return (at === -1 ? text : text.slice(at + 1)).replace(CONTROL, '');
}

/** Splits a stream into lines across chunk boundaries. */
export class LineSplitter {
  #rest = '';
  constructor(onLine) {
    this.onLine = onLine;
  }
  push(chunk) {
    const parts = (this.#rest + chunk).split('\n');
    this.#rest = parts.pop() ?? '';
    for (const part of parts) this.onLine(part.replace(/\r$/u, ''));
  }
  end() {
    if (this.#rest !== '') this.onLine(this.#rest);
    this.#rest = '';
  }
}
