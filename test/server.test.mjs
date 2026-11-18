import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Duplex } from 'node:stream';
import { server } from '../server.mjs';

// Exercise Node's HTTP parser and response writer without opening a network port.
function fetch(path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const socket = new Duplex({
      read() {},
      write(chunk, encoding, callback) {
        chunks.push(chunk);
        callback();
      },
    });
    socket.remoteAddress = '127.0.0.1';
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
    server.emit('connection', socket);
    socket.push(lines.join('\r\n') + '\r\n\r\n');
    if (body != null) socket.push(Buffer.from(body));
  });
}

test('UI, health and browser latency endpoints are reachable', async () => {
  const page = await fetch('/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Проверка интернет-/);
  for (const path of ['/style.css', '/app.js']) {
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
