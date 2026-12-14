import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isIP } from 'node:net';

const MiB = 1024 * 1024;
const payload = randomBytes(8 * MiB);
const maxTransfers = Number(process.env.MAX_TRANSFERS ?? 48);
const hops = Number(process.env.TRUST_PROXY_HOPS ?? 0);
if (!Number.isSafeInteger(hops) || hops < 0 || !Number.isSafeInteger(maxTransfers) || maxTransfers < 1) {
  throw new Error('Invalid TRUST_PROXY_HOPS or MAX_TRANSFERS');
}
const assets = new Map(await Promise.all([
  ['/', 'index.html', 'text/html'],
  ['/app.js', 'app.js', 'text/javascript'],
  ['/style.css', 'style.css', 'text/css'],
].map(async ([path, file, mime]) => [
  path, { body: await readFile(new URL('./public/' + file, import.meta.url)), mime },
])));
const ipinfoToken = process.env.IPINFO_TOKEN;
const serverName = process.env.SERVER_NAME || 'Pingora VPS';
const usage = new Map();
let activeTransfers = 0;

function clientIP(req) {
  const direct = req.socket.remoteAddress;
  const chain = (req.headers['x-forwarded-for'] ?? '').split(',').map(value => value.trim());
  const candidate = hops > 0 ? chain.at(-hops) : direct;
  return isIP(candidate ?? '') ? candidate.replace(/^::ffff:/, '') : null;
}

function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function lookup(ip) {
  try {
    const response = await fetch('https://api.ipinfo.io/lite/' + encodeURIComponent(ip), {
      headers: { Authorization: 'Bearer ' + ipinfoToken },
      signal: AbortSignal.timeout(2000),
      redirect: 'error',
    });
    if (!response.ok) return null;
    const data = await response.json();
    return { country: data.country, asn: data.asn, network: data.as_name };
  } catch {
    return null;
  }
}

function acquire(ip, res) {
  const count = usage.get(ip) ?? 0;
  if (count >= 8 || activeTransfers >= maxTransfers) return false;
  usage.set(ip, count + 1);
  activeTransfers++;
  res.once('close', () => {
    const remaining = usage.get(ip) - 1;
    if (remaining) usage.set(ip, remaining);
    else usage.delete(ip);
    activeTransfers--;
  });
  return true;
}

export const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-transform');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'");
  const [path] = req.url.split('?');
  const asset = assets.get(path);
  if (asset && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': asset.mime + '; charset=utf-8' });
    return res.end(asset.body);
  }
  if (req.method === 'GET' && ['/api/ping', '/healthz'].includes(path)) {
    res.writeHead(204);
    return res.end();
  }
  if (req.method === 'GET' && path === '/api/info') {
    const ip = clientIP(req);
    return json(res, 200, { ip, ipVersion: isIP(ip ?? ''), serverName, ipinfo: Boolean(ipinfoToken) });
  }
  if (req.method === 'GET' && path === '/api/network' && ipinfoToken) {
    const ip = clientIP(req);
    if (!ip) return json(res, 200, null);
    return void lookup(ip).then(data => {
      if (!res.destroyed) json(res, 200, data);
    });
  }
  if (req.method === 'GET' && path === '/api/download') {
    const bytes = Number(new URLSearchParams(req.url.split('?')[1]).get('bytes'));
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > payload.length) {
      return json(res, 400, { error: 'Invalid download size' });
    }
    if (!acquire(clientIP(req) ?? req.socket.remoteAddress, res)) return json(res, 429, { error: 'Server busy' });
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': bytes,
      'X-Accel-Buffering': 'no',
    });
    return res.end(payload.subarray(0, bytes));
  }
  if (req.method === 'POST' && path === '/api/upload') {
    const length = Number(req.headers['content-length']);
    if (!Number.isSafeInteger(length) || length < 1 || length > payload.length) {
      res.setHeader('Connection', 'close');
      return json(res, 413, { error: 'Invalid upload size' });
    }
    if (!acquire(clientIP(req) ?? req.socket.remoteAddress, res)) {
      res.setHeader('Connection', 'close');
      return json(res, 429, { error: 'Server busy' });
    }
    let bytes = 0;
    req.on('data', chunk => { bytes += chunk.length; });
    req.on('end', () => json(res, 200, { bytes }));
    return;
  }
  return json(res, 404, { error: 'Not found' });
});

server.setTimeout(30_000, socket => socket.destroy());
if (import.meta.main) {
  const port = Number(process.env.PORT || 8080);
  server.listen(port, '0.0.0.0', () => console.log('Pingora listening on port ' + port));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
}
