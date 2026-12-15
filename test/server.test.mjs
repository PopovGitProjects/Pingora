import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Duplex } from 'node:stream';
import { server } from '../server.mjs';

// Exercise Node's HTTP parser and response writer without opening a network port.
function fetch(path, { method = 'GET', headers = {}, body, instance = server, remote = '127.0.0.1', onSocket } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const socket = new Duplex({
      read() {},
      write(chunk, encoding, callback) {
        chunks.push(chunk);
        callback();
      },
    });
    socket.remoteAddress = remote;
    socket.once('error', reject);
    socket.once('finish', () => {
      const raw = Buffer.concat(chunks);
      const boundary = raw.indexOf('\r\n\r\n');
      const [statusLine, ...lines] = raw.subarray(0, boundary).toString().split('\r\n');
      const responseHeaders = new Headers(lines.map(line => {
        const colon = line.indexOf(':');
        return [line.slice(0, colon), line.slice(colon + 1).trim()];
      }));
      const status = Number(statusLine.split(' ')[1]);
      resolve(new Response(status === 204 ? null : raw.subarray(boundary + 4), { status, headers: responseHeaders }));
    });
    const lines = [method + ' ' + path + ' HTTP/1.0', 'Host: localhost'];
    for (const [name, value] of Object.entries(headers)) lines.push(name + ': ' + value);
    if (body != null) lines.push('Content-Length: ' + Buffer.from(body).length);
    instance.emit('connection', socket);
    socket.push(lines.join('\r\n') + '\r\n\r\n');
    onSocket?.(socket);
    if (body != null) socket.push(Buffer.from(body));
  });
}

let instanceId = 0;
async function configured(env) {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  try {
    const { server: instance } = await import('../server.mjs?test=' + ++instanceId);
    return (path, options) => fetch(path, { ...options, instance });
  } finally {
    for (const key of Object.keys(env)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

test('UI, health and browser latency endpoints are reachable', async () => {
  const page = await fetch('/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Проверка интернет-/);
  for (const path of ['/style.css', '/app.js', '/measurement.js', '/favicon.svg']) {
    const asset = await fetch(path);
    assert.equal(asset.status, 200);
    await asset.arrayBuffer();
  }
  for (const path of ['/healthz', '/api/ping']) {
    assert.equal((await fetch(path)).status, 204);
  }
});

test('IP defaults to the socket address and ignores spoofed headers', async () => {
  const response = await fetch('/api/info', { headers: { 'X-Forwarded-For': '203.0.113.1' } });
  assert.equal(response.headers.get('cache-control'), 'no-store, no-transform');
  const { ip, ipVersion } = await response.json();
  assert.equal(ip, '127.0.0.1');
  assert.equal(ipVersion, 4);
});

test('full binary download and upload preserve byte counts', async () => {
  const size = 1024 * 1024;
  const response = await fetch('/api/download?bytes=' + size);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-encoding'), null);
  const payload = await response.arrayBuffer();
  assert.equal(payload.byteLength, size);
  const upload = await fetch('/api/upload', { method: 'POST', body: payload });
  assert.deepEqual(await upload.json(), { bytes: size });
});

test('invalid transfer sizes are rejected', async () => {
  for (const value of ['', '-1', '1.5', '8388609']) {
    const response = await fetch('/api/download?bytes=' + value);
    assert.equal(response.status, 400);
    await response.json();
  }
  const response = await fetch('/api/upload', { method: 'POST', body: '' });
  assert.equal(response.status, 413);
  await response.json();
});

test('HEAD serves GET metadata without a body', async () => {
  for (const path of ['/', '/app.js', '/measurement.js', '/style.css', '/favicon.svg', '/healthz', '/api/ping']) {
    const get = await fetch(path);
    const head = await fetch(path, { method: 'HEAD' });
    assert.equal(head.status, get.status);
    assert.equal(head.headers.get('content-type'), get.headers.get('content-type'));
    assert.equal(head.headers.get('content-length'), get.headers.get('content-length'));
    assert.equal(await head.text(), '');
  }
});

test('trusted hops select the configured address and normalize IPv4-mapped IPv6', async () => {
  const request = await configured({ TRUST_PROXY_HOPS: '2' });
  for (const [chain, ip] of [
    ['10.0.0.1, ::ffff:c000:201, 10.1.1.1', '192.0.2.1'],
    ['::FFFF:192.0.2.1, 10.1.1.1', '192.0.2.1'],
    ['2001:db8::1, ::1', '2001:db8::1'],
    ['::1', null], ['invalid, ::1', null],
  ]) {
    const res = await request('/api/info', { headers: { 'X-Forwarded-For': chain } });
    assert.equal((await res.json()).ip, ip);
  }
});

test('hourly /64 and daily aggregate quotas reserve both directions and reset independently', async t => {
  let time = Date.UTC(2026, 11, 15, 21, 59, 57);
  t.mock.method(Date, 'now', () => time);
  const request = await configured({ CLIENT_HOURLY_MIB: '1', GLOBAL_DAILY_MIB: '2', TRUST_PROXY_HOPS: '0' });
  const download = (remote, bytes) => request('/api/download?bytes=' + bytes, { remote });
  const size = 1024 * 1024;
  assert.equal((await download('2606::1:2', size)).status, 200);
  const hour = await download('2606:0000:0000:0000:abcd::1', 1);
  assert.equal(hour.status, 429);
  assert.equal(hour.headers.get('retry-after'), '3');
  assert.equal((await request('/api/upload', { method: 'POST', remote: '::ffff:192.0.2.1', body: 'a' })).status, 200);
  assert.equal((await download('192.0.2.1', size)).status, 429);
  time += 3000;
  assert.equal((await download('2606::3', size - 1)).status, 200);
  const day = await download('2606:0:0:1::1', 1);
  assert.equal(day.status, 429);
  assert.equal(day.headers.get('retry-after'), '7200');
  time += 7200_000;
  assert.equal((await download('2606::3', size)).status, 200);
});

test('concurrent slots are shared by /64 and released on response and disconnect', async () => {
  const request = await configured({ MAX_TRANSFERS: '9', TRUST_PROXY_HOPS: '0' });
  const sockets = [];
  function hold(remote) {
    return request('/api/upload', {
      method: 'POST', remote, headers: { 'Content-Length': '1' }, onSocket: socket => sockets.push(socket),
    });
  }
  const pending = Array.from({ length: 8 }, (_, i) => hold('2606::' + i));
  const download = remote => request('/api/download?bytes=1', { remote });
  assert.equal((await download('2606::ff')).status, 429);
  hold('2606:0:0:1::1');
  assert.equal((await download('192.0.2.8')).status, 429);
  sockets[8].destroy();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await download('192.0.2.8')).status, 200);
  for (const socket of sockets.slice(0, 8)) socket.push('a');
  assert.ok((await Promise.all(pending)).every(res => res.status === 200));
  assert.equal((await download('2606::ff')).status, 200);
});

function partialUpload(request, declared, received) {
  let connection;
  void request('/api/upload', {
    method: 'POST', headers: { 'Content-Length': String(declared) },
    onSocket(socket) {
      connection = socket;
      socket.push(Buffer.alloc(received));
    },
  });
  return async () => {
    connection.destroy();
    await new Promise(resolve => setImmediate(resolve));
  };
}

test('aborted upload reserves the declared size but spends only the received bytes', async () => {
  const request = await configured({ CLIENT_HOURLY_MIB: '1', GLOBAL_DAILY_MIB: '1', TRUST_PROXY_HOPS: '0' });
  const size = 1024 * 1024;
  const abort = partialUpload(request, size, 123);
  const download = bytes => request('/api/download?bytes=' + bytes);
  assert.equal((await download(1)).status, 429);
  await abort();
  assert.equal((await download(size)).status, 429);
  assert.equal((await download(size - 123)).status, 200);
  assert.equal((await download(1)).status, 429);
});

for (const hour of [12, 23]) {
  test(`upload refund across ${hour}:59 UTC does not credit a new quota window`, async t => {
    let time = Date.UTC(2026, 11, 15, hour, 59, 59);
    t.mock.method(Date, 'now', () => time);
    const request = await configured({ CLIENT_HOURLY_MIB: '1', GLOBAL_DAILY_MIB: '2', TRUST_PROXY_HOPS: '0' });
    const size = 1024 * 1024;
    const download = (bytes, remote) => request('/api/download?bytes=' + bytes, { remote });
    const abort = partialUpload(request, size, 123);
    assert.equal((await download(1)).status, 429);
    time += 1000;
    assert.equal((await download(size)).status, 200);
    await abort();
    assert.equal((await download(1)).status, 429);
    const available = hour === 23 ? size : size - 123;
    assert.equal((await download(available, '192.0.2.1')).status, 200);
    assert.equal((await download(1, '192.0.2.2')).status, 429);
  });
}

test('IPinfo skips private IPs, caches concurrent lookups and empty results, rate-limits misses', async t => {
  const request = await configured({ IPINFO_TOKEN: 'test', TRUST_PROXY_HOPS: '0' });
  let time = 0;
  t.mock.method(Date, 'now', () => time);
  let body = JSON.stringify({ country: 'Example', asn: 'AS1', as_name: 'Network' });
  const upstream = t.mock.method(globalThis, 'fetch', async () => new Response(body));
  const network = remote => request('/api/network', { remote });
  for (const ip of ['127.0.0.1', '10.0.0.8', '172.17.0.1', '::ffff:c0a8:101', '::1', 'fd00::1', 'fe80::1']) {
    assert.equal(await (await network(ip)).json(), null);
  }
  assert.equal(upstream.mock.callCount(), 0);
  const ip = '2606:4700::1';
  const results = await Promise.all([network(ip), network(ip)]);
  assert.deepEqual(await results[0].json(), { country: 'Example', asn: 'AS1', network: 'Network' });
  assert.equal(upstream.mock.callCount(), 1);
  const limited = await network('2606:4700::2');
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '60');
  time += 600_000;
  body = '';
  assert.equal(await (await network(ip)).json(), null);
  assert.equal(await (await network(ip)).json(), null);
  assert.equal(upstream.mock.callCount(), 2);
});
