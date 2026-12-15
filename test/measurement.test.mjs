import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { latencyStats, measureDirection, MiB, TransferError } from '../public/measurement.js';

function options(extra) {
  return { signal: new AbortController().signal, limit: 1024 * MiB, onProgress() {}, ...extra };
}

test('0.1 Mbps: exclude warmup and keep partial blocks when the deadline aborts all streams', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const streams = [];
  const pending = measureDirection(options({
    now: Date.now,
    transfer(size, signal, progress) {
      assert.equal(size, 65_536);
      streams.push({ progress, signal });
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    },
  }));
  assert.equal(streams.length, 3);
  t.mock.timers.tick(1000);
  streams[0].progress(5000);
  t.mock.timers.tick(1500);
  for (let second = 0; second < 8; second++) {
    streams[second % 3].progress(12_500);
    if (second < 7) t.mock.timers.tick(1000);
  }
  t.mock.timers.tick(500);
  assert.deepEqual(await pending, { approximate: false, speed: 0.1, traffic: 105_000 });
  assert.ok(streams.every(stream => stream.signal.aborted));
});

test('fast channel: adaptive blocks, shared byte budget, approximate result during warmup', async () => {
  const sizes = [];
  let time = 0;
  const limit = 1024 * MiB - 7;
  const result = await measureDirection(options({
    now: () => time, limit,
    async transfer(size, signal, progress) {
      sizes.push(size);
      time += 4;
      progress(size);
    },
  }));
  assert.equal(sizes[0], 65_536);
  assert.equal(Math.max(...sizes), 8 * MiB);
  assert.ok(sizes.length > 3 * 16);
  assert.deepEqual(result, { approximate: true, speed: limit * 8 / time / 1000, traffic: limit });
});

test('user cancellation propagates, including while waiting to retry', async () => {
  const controller = new AbortController();
  let attempts = 0;
  const pending = measureDirection(options({
    signal: controller.signal,
    async transfer() { attempts++; throw new TypeError('network'); },
  }));
  await setImmediate();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(attempts, 3);
});

test('429: wait for Retry-After, then recover without counting rejected upload bytes as speed', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  let attempts = 0;
  const size = 65_536;
  const pending = measureDirection(options({
    now: Date.now, limit: 6 * size,
    async transfer(count, signal, progress) {
      progress(count);
      if (++attempts <= 3) throw new TransferError(429, 1);
    },
  }));
  await setImmediate();
  t.mock.timers.tick(999);
  await setImmediate();
  assert.equal(attempts, 3);
  t.mock.timers.tick(1);
  assert.deepEqual(await pending, { speed: 3 * size * 8 / 1000 / 1000, approximate: true, traffic: 6 * size });
});

test('broken network: retries are bounded and failure is not a zero-speed success', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  let attempts = 0;
  const pending = assert.rejects(measureDirection(options({
    now: Date.now,
    async transfer() { attempts++; throw new TypeError('network'); },
  })), TypeError);
  await setImmediate();
  t.mock.timers.tick(250);
  await setImmediate();
  t.mock.timers.tick(500);
  await pending;
  assert.equal(attempts, 9);
});

test('failed pings interrupt adjacent pairs and contribute to the failure rate', () => {
  assert.deepEqual(latencyStats([10, null, 20, 28]), { ping: 20, jitter: 8, loss: 25 });
  assert.deepEqual(latencyStats([null, null]), { ping: null, jitter: null, loss: 100 });
});

for (const [status, retryAfter] of [[502, 0], [429, 3600]]) {
  test(`late HTTP ${status}: retain the result and continue with the remaining streams`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
    const blocks = [];
    const pending = measureDirection(options({
      now: Date.now,
      transfer(size, signal, progress) {
        const { promise, resolve, reject } = Promise.withResolvers();
        blocks.push({ size, progress, resolve, reject });
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        return promise;
      },
    }));
    t.mock.timers.tick(8500);
    blocks[0].progress(blocks[0].size);
    blocks[0].resolve();
    await setImmediate();
    t.mock.timers.tick(500);
    blocks[3].reject(new TransferError(status, retryAfter));
    await setImmediate();
    blocks[1].progress(blocks[1].size);
    blocks[1].resolve();
    await setImmediate();
    assert.equal(blocks.length, 5); // Another worker started a new block after the error.
    t.mock.timers.tick(1000);
    const reading = await pending;
    assert.equal(reading.incomplete, true);
    assert.match(reading.reason, new RegExp(String(status)));
    assert.equal(reading.retryAfter, retryAfter);
    assert.equal(reading.speed, 2 * 65_536 * 8 / 8000 / 1000);
  });
}

test('three separate failures with successful blocks between them reset the retry budget', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  let attempts = 0;
  const pending = measureDirection(options({
    now: Date.now, limit: 42 * 65_536,
    async transfer(size, signal, progress) {
      const round = Math.floor(attempts++ / 3);
      if (round % 2 === 0) throw new TransferError(0);
      progress(size);
    },
  }));
  for (let i = 0; i < 3; i++) {
    await setImmediate();
    t.mock.timers.tick(250);
  }
  const reading = await pending;
  assert.equal(attempts, 18);
  assert.equal(reading.traffic, 21 * 65_536);
  assert.ok(!reading.incomplete);
});
