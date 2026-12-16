import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

const MAX_TRACKED = 10_000;
const COST = 2 ** 15;
const KEY_LENGTH = 32;

const derive = (password, salt, cost) =>
  new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_LENGTH, { N: cost, r: 8, p: 1, maxmem: 128 * 1024 * 1024 }, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });

/** `scrypt$<log2 cost>$<salt>$<hash>`: what goes into the configuration instead of the password. */
export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await derive(password.normalize('NFKC'), salt, COST);
  return `scrypt$${Math.log2(COST)}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export async function verifyPassword(password, stored) {
  const [scheme, log, salt, hash] = String(stored).split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64url');
  const actual = await derive(password.normalize('NFKC'), Buffer.from(salt, 'base64url'), 2 ** Number(log));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

const digest = (token) => createHash('sha256').update(token).digest('hex');

/** Logged-in browsers. Only a hash of each token is kept; a session lasts while it is used. */
export class Sessions {
  #map = new Map();
  /** `ttlMs` is the idle time; `maxAgeMs` ends a session however busy it is, so a stolen cookie does not live forever. */
  constructor({ ttlMs = 12 * 3600_000, maxAgeMs = 7 * 24 * 3600_000, now = Date.now } = {}) {
    Object.assign(this, { ttlMs, maxAgeMs, now });
  }
  create() {
    const token = randomBytes(32).toString('base64url');
    this.#sweep();
    this.#map.set(digest(token), { expires: this.now() + this.ttlMs, born: this.now() });
    return token;
  }
  valid(token) {
    if (!token) return false;
    const key = digest(token);
    const session = this.#map.get(key);
    if (!session || session.expires < this.now() || session.born + this.maxAgeMs < this.now()) {
      this.#map.delete(key);
      return false;
    }
    session.expires = this.now() + this.ttlMs;
    return true;
  }
  destroy(token) {
    if (token) this.#map.delete(digest(token));
  }
  #sweep() {
    for (const [key, s] of this.#map) if (s.expires < this.now() || s.born + this.maxAgeMs < this.now()) this.#map.delete(key);
  }
}

/** After `max` wrong passwords from one address, further tries wait until the window has passed. */
export class FailureLimiter {
  #map = new Map();
  constructor({ max = 5, windowMs = 15 * 60_000, now = Date.now } = {}) {
    Object.assign(this, { max, windowMs, now });
  }
  #live(key) {
    const entry = this.#map.get(key);
    if (entry && entry.until < this.now()) {
      this.#map.delete(key);
      return undefined;
    }
    return entry;
  }
  blocked(key) {
    return (this.#live(key)?.count ?? 0) >= this.max;
  }
  fail(key) {
    const entry = this.#live(key) ?? { count: 0, until: this.now() + this.windowMs };
    entry.count += 1;
    this.#map.set(key, entry);
    if (this.#map.size > MAX_TRACKED) this.#sweep();
  }
  size() {
    return this.#map.size;
  }
  /** Forget addresses whose window is over; if that is not enough, the oldest go (a flood from many addresses). */
  #sweep() {
    for (const [key, entry] of this.#map) if (entry.until < this.now()) this.#map.delete(key);
    for (const key of this.#map.keys()) {
      if (this.#map.size <= MAX_TRACKED / 2) break;
      this.#map.delete(key);
    }
  }
  clear(key) {
    this.#map.delete(key);
  }
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at > 0) out[part.slice(0, at).trim()] = decodeURIComponent(part.slice(at + 1).trim());
  }
  return out;
}
