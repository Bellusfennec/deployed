const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

function alternateLoopback(url) {
  try {
    const u = new URL(url);
    if (u.hostname === '127.0.0.1') u.hostname = '[::1]';
    else if (u.hostname === '[::1]' || u.hostname === '::1') u.hostname = '127.0.0.1';
    else return null;
    return u.toString();
  } catch {
    return null;
  }
}

async function probeOnce(url, health, fetchImpl) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(5_000) });
  if (response.status !== health.status) return `answered ${response.status}, expected ${health.status}`;
  if (health.contains !== undefined) {
    const body = await response.text();
    if (!body.includes(health.contains)) return `the answer does not contain ${JSON.stringify(health.contains)}`;
  }
  return null;
}

/** One look at the address: null when it is healthy, else the reason in a few words. */
export async function probe(health, fetchImpl = fetch) {
  try {
    return await probeOnce(health.url, health, fetchImpl);
  } catch (error) {
    const code = error.cause?.code ?? error.code;
    const alt = code === 'ECONNREFUSED' ? alternateLoopback(health.url) : null;
    if (alt) {
      try {
        return await probeOnce(alt, health, fetchImpl);
      } catch {
        /* fall through to original reason */
      }
    }
    return `no answer (${code ?? error.name})`;
  }
}

/**
 * Asks until the address is healthy or the time is up. Resolves { ok, reason, cancelled };
 * a reason is logged only when it changes, so a slow start does not fill the log.
 */
export async function waitHealthy(health, { signal, log, probeFn = probe }) {
  const started = Date.now();
  const deadline = started + health.timeoutSec * 1000;
  let last = null;
  let attempts = 0;
  for (;;) {
    if (signal?.aborted) return { ok: false, reason: 'cancelled', cancelled: true, attempts };
    attempts += 1;
    const reason = await probeFn(health);
    if (reason === null) {
      const sec = ((Date.now() - started) / 1000).toFixed(1);
      log(`healthy: HTTP ${health.status ?? 200} (${attempts} attempt(s), ${sec}s)`);
      return { ok: true, attempts };
    }
    if (reason !== last) log(`waiting: ${reason}`);
    last = reason;
    if (Date.now() >= deadline) return { ok: false, reason: `not healthy after ${health.timeoutSec}s: ${reason}`, attempts };
    await sleep(health.intervalSec * 1000, signal);
  }
}
