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

/** One look at the address: null when it is healthy, else the reason in a few words. */
export async function probe(health, fetchImpl = fetch) {
  try {
    const response = await fetchImpl(health.url, { signal: AbortSignal.timeout(5_000) });
    if (response.status !== health.status) return `answered ${response.status}, expected ${health.status}`;
    if (health.contains !== undefined) {
      const body = await response.text();
      if (!body.includes(health.contains)) return `the answer does not contain ${JSON.stringify(health.contains)}`;
    }
    return null;
  } catch (error) {
    return `no answer (${error.cause?.code ?? error.name})`;
  }
}

/**
 * Asks until the address is healthy or the time is up. Resolves { ok, reason, cancelled };
 * a reason is logged only when it changes, so a slow start does not fill the log.
 */
export async function waitHealthy(health, { signal, log, probeFn = probe }) {
  const deadline = Date.now() + health.timeoutSec * 1000;
  let last = null;
  let attempts = 0;
  for (;;) {
    if (signal?.aborted) return { ok: false, reason: 'cancelled', cancelled: true, attempts };
    attempts += 1;
    const reason = await probeFn(health);
    if (reason === null) return { ok: true, attempts };
    if (reason !== last) log(`waiting: ${reason}`);
    last = reason;
    if (Date.now() >= deadline) return { ok: false, reason: `not healthy after ${health.timeoutSec}s: ${reason}`, attempts };
    await sleep(health.intervalSec * 1000, signal);
  }
}
