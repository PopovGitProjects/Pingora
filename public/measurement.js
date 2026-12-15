export const MiB = 1024 * 1024;

export function latencyStats(attempts) {
  const samples = attempts.filter(sample => sample != null).sort((a, b) => a - b);
  const differences = [];
  for (let i = 1; i < attempts.length; i++) {
    if (attempts[i] != null && attempts[i - 1] != null) {
      differences.push(Math.abs(attempts[i] - attempts[i - 1]));
    }
  }
  const middle = Math.floor(samples.length / 2);
  const median = samples.length % 2 ? samples[middle] : (samples[middle - 1] + samples[middle]) / 2;
  return {
    ping: samples.length ? median : null,
    jitter: differences.length ? differences.reduce((a, b) => a + b, 0) / differences.length : null,
    loss: (attempts.length - samples.length) / attempts.length * 100,
  };
}

export class TransferError extends Error {
  constructor(status, retryAfter = 0) {
    super(status === 429 ? 'Достигнут лимит сервера (HTTP 429).' : status >= 400
      ? 'Сервер вернул ошибку HTTP ' + status + '.' : 'Не удалось передать данные.');
    this.retryable = status === 0 || status === 429;
    this.retryAfter = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : 0;
  }
}

function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

export async function measureDirection({ transfer, signal, limit, onProgress, duration = 10_000,
  warmup = 2000, now = () => performance.now() }) {
  signal.throwIfAborted();
  const phase = new AbortController();
  const cancel = () => phase.abort(signal.reason);
  signal.addEventListener('abort', cancel, { once: true });
  const start = now();
  const end = start + duration;
  const timer = setTimeout(() => phase.abort(), duration);
  let reserved = 0;
  let traffic = 0;
  let valid = 0;
  let measured = 0;
  let lastUpdate = start;

  function result() {
    const elapsed = Math.max(1, Math.min(now(), end) - start);
    const approximate = elapsed <= warmup;
    const speed = approximate ? valid * 8 / elapsed / 1000 : measured * 8 / (elapsed - warmup) / 1000;
    return { speed, approximate, traffic };
  }

  async function worker() {
    let size = 64 * 1024;
    let retries = 0;
    let lastFailure;
    while (!phase.signal.aborted && now() < end && reserved < limit) {
      const count = Math.min(size, limit - reserved);
      reserved += count;
      const before = now();
      let provisional = 0;
      let provisionalMeasured = 0;
      try {
        await transfer(count, phase.signal, (delta, confirmed = false) => {
          if (phase.signal.aborted) return;
          traffic += delta;
          const time = now();
          if (time > end) return;
          valid += delta;
          if (!confirmed) provisional += delta;
          if (time - start > warmup) {
            measured += delta;
            if (!confirmed) provisionalMeasured += delta;
          }
          if (time - lastUpdate >= 100) {
            lastUpdate = time;
            onProgress(result());
          }
        });
      } catch (error) {
        if (phase.signal.aborted) return;
        // A rejected upload may already have emitted progress events.
        valid -= provisional;
        measured -= provisionalMeasured;
        lastFailure = error;
        if (!(error instanceof TypeError || error.retryable) || retries >= 2 || reserved >= limit) return error;
        const delay = Math.max(250 * ++retries, (error.retryAfter || 0) * 1000);
        if (now() + delay >= end) return error;
        try {
          await pause(delay, phase.signal);
        } catch (abort) {
          if (!phase.signal.aborted) throw abort;
          return error;
        }
        continue;
      }
      retries = 0;
      lastFailure = undefined;
      const elapsed = now() - before;
      if (elapsed < 450) size = Math.min(8 * MiB, size * 2);
      if (elapsed > 1500) size = Math.max(64 * 1024, size / 2);
    }
    return lastFailure;
  }

  let failures;
  try {
    failures = await Promise.all([worker(), worker(), worker()]);
  } finally {
    phase.abort();
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    onProgress(result());
  }
  signal.throwIfAborted();
  const reading = result();
  // When streams stop for different reasons, show the longest required wait.
  const failure = failures.filter(Boolean).sort((a, b) => (b.retryAfter || 0) - (a.retryAfter || 0))[0];
  const usable = reading.approximate ? reserved >= limit && valid > 0 : measured > 0;
  if (!usable) throw failure ?? new TransferError(0);
  if (failure) {
    reading.incomplete = true;
    reading.reason = failure instanceof TransferError ? failure.message : 'Ошибка сети.';
    reading.retryAfter = failure.retryAfter || 0;
  }
  return reading;
}
