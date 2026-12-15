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
    super(status === 429 ? 'Достигнут лимит сервера.' : 'Не удалось передать данные.');
    this.retryable = status === 0 || status === 429;
    this.retryAfter = retryAfter;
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
    while (!phase.signal.aborted && now() < end && reserved < limit) {
      const count = Math.min(size, limit - reserved);
      reserved += count;
      const before = now();
      let blockBytes = 0;
      let blockMeasured = 0;
      try {
        await transfer(count, phase.signal, delta => {
          if (phase.signal.aborted) return;
          traffic += delta;
          const time = now();
          if (time > end) return;
          valid += delta;
          blockBytes += delta;
          if (time - start > warmup) {
            measured += delta;
            blockMeasured += delta;
          }
          if (time - lastUpdate >= 100) {
            lastUpdate = time;
            onProgress(result());
          }
        });
      } catch (error) {
        if (phase.signal.aborted) return;
        // A rejected upload may already have emitted progress events.
        valid -= blockBytes;
        measured -= blockMeasured;
        if (!(error instanceof TypeError || error.retryable) || retries >= 2 || reserved >= limit) throw error;
        const delay = Math.max(250 * ++retries, (error.retryAfter || 0) * 1000);
        if (now() + delay >= end) throw error;
        await pause(delay, phase.signal);
        continue;
      }
      const elapsed = now() - before;
      if (elapsed < 450) size = Math.min(8 * MiB, size * 2);
      if (elapsed > 1500) size = Math.max(64 * 1024, size / 2);
    }
  }

  try {
    await Promise.all([worker(), worker(), worker()]);
  } catch (error) {
    if (!phase.signal.aborted) throw error;
  } finally {
    phase.abort();
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    onProgress(result());
  }
  signal.throwIfAborted();
  if (!valid) throw new TransferError(0);
  return result();
}
