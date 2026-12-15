import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { BlockList, isIP } from 'node:net';

const MiB = 1024 * 1024;
const payload = randomBytes(8 * MiB);
const maxTransfers = Number(process.env.MAX_TRANSFERS ?? 48);
const hops = Number(process.env.TRUST_PROXY_HOPS ?? 0);
function limitBytes(name, defaultMiB) {
  const value = Number(process.env[name] ?? defaultMiB) * MiB;
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid ' + name);
  return value;
}
const directionLimit = limitBytes('TEST_LIMIT_MIB', 1024);
const hourlyLimit = limitBytes('CLIENT_HOURLY_MIB', 16 * 1024);
const dailyLimit = limitBytes('GLOBAL_DAILY_MIB', 256 * 1024);
if (!Number.isSafeInteger(hops) || hops < 0 || !Number.isSafeInteger(maxTransfers) || maxTransfers < 1) {
  throw new Error('Invalid TRUST_PROXY_HOPS or MAX_TRANSFERS');
}
const assets = new Map(await Promise.all([
  ['/', 'index.html', 'text/html'],
  ['/app.js', 'app.js', 'text/javascript'],
  ['/measurement.js', 'measurement.js', 'text/javascript'],
  ['/style.css', 'style.css', 'text/css'],
  ['/favicon.svg', 'favicon.svg', 'image/svg+xml'],
].map(async ([path, file, mime]) => [
  path, { body: await readFile(new URL('./public/' + file, import.meta.url)), mime },
])));
const ipinfoToken = process.env.IPINFO_TOKEN;
const serverName = process.env.SERVER_NAME || 'Pingora VPS';
const usage = new Map();
let activeTransfers = 0;

function normalizeIP(ip) {
  if (isIP(ip ?? '') === 4) return ip;
  if (isIP(ip ?? '') !== 6) return null;
  const host = new URL('http://[' + ip.split('%')[0] + ']').hostname.slice(1, -1);
  const mapped = host.match(/^::ffff:([0-9a-f]+):([0-9a-f]+)$/);
  if (!mapped) return host;
  const high = parseInt(mapped[1], 16);
  const low = parseInt(mapped[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

function clientKey(ip) {
  if (isIP(ip) !== 6) return ip;
  const [head, tail] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return groups.slice(0, 4).join(':') + '::/64';
}

function clientIP(req) {
  const direct = req.socket.remoteAddress;
  const chain = (req.headers['x-forwarded-for'] ?? '').split(',').map(value => value.trim());
  const candidate = hops > 0 ? chain.at(-hops) : direct;
  return normalizeIP(candidate);
}

function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

const privateIPv4 = new BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) privateIPv4.addSubnet(ip, bits);

function publicIP(ip) {
  return ip && (isIP(ip) === 4 ? !privateIPv4.check(ip) : /^[23][\da-f]{3}:/.test(ip) && !ip.startsWith('2001:db8:'));
}

async function lookup(ip) {
  const response = await fetch('https://api.ipinfo.io/lite/' + encodeURIComponent(ip), {
    headers: { Authorization: 'Bearer ' + ipinfoToken },
    signal: AbortSignal.timeout(2000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error('IPinfo unavailable');
  const text = await response.text();
  const data = text.trim() ? JSON.parse(text) : null;
  if (!(data?.country || data?.asn || data?.as_name)) return null;
  return { country: data.country, asn: data.asn, network: data.as_name };
}

function tooMany(res, seconds) {
  if (res.req.method === 'POST') res.setHeader('Connection', 'close');
  res.setHeader('Retry-After', Math.max(1, Math.ceil(seconds)));
  json(res, 429, { error: 'Rate limit exceeded' });
  return false;
}

const lookupCache = new Map();
const lookupClients = new Set();
let lookupMinute = -1;
async function networkInfo(ip, res) {
  if (!publicIP(ip)) return json(res, 200, null);
  const now = Date.now();
  let entry = lookupCache.get(ip);
  if (!entry || entry.expires <= now) {
    const minute = Math.floor(now / 60_000);
    if (minute !== lookupMinute) {
      lookupClients.clear();
      lookupMinute = minute;
    }
    const key = clientKey(ip);
    if (lookupClients.has(key) || lookupClients.size >= 60) return tooMany(res, 60 - now % 60_000 / 1000);
    lookupClients.add(key);
    lookupCache.delete(ip);
    if (lookupCache.size >= 512) lookupCache.delete(lookupCache.keys().next().value);
    entry = { expires: now + 600_000, result: lookup(ip) };
    lookupCache.set(ip, entry);
  }
  try {
    const data = await entry.result;
    if (!res.destroyed) json(res, 200, data);
  } catch {
    lookupCache.delete(ip);
    if (!res.destroyed) json(res, 502, { error: 'IPinfo unavailable' });
  }
}

const hour = 3600_000;
const day = 24 * hour;
const clientBytes = new Map();
let hourIndex = -1;
let dayIndex = -1;
let dayBytes = 0;
function acquire(req, res, bytes, transferred = () => bytes) {
  const ip = clientKey(clientIP(req) ?? normalizeIP(req.socket.remoteAddress));
  const count = usage.get(ip) ?? 0;
  if (count >= 8 || activeTransfers >= maxTransfers) return tooMany(res, 1);
  const now = Date.now();
  if (Math.floor(now / hour) !== hourIndex) {
    hourIndex = Math.floor(now / hour);
    clientBytes.clear();
  }
  if (Math.floor(now / day) !== dayIndex) {
    dayIndex = Math.floor(now / day);
    dayBytes = 0;
  }
  const used = clientBytes.get(ip) ?? 0;
  if (bytes > dailyLimit - dayBytes) return tooMany(res, (day - now % day) / 1000);
  if (bytes > hourlyLimit - used || (!used && clientBytes.size >= 65_536)) {
    return tooMany(res, (hour - now % hour) / 1000);
  }
  clientBytes.set(ip, used + bytes);
  dayBytes += bytes;
  const reservedHour = hourIndex;
  const reservedDay = dayIndex;
  usage.set(ip, count + 1);
  activeTransfers++;
  res.once('close', () => {
    const unused = bytes - transferred();
    if (unused > 0 && reservedHour === hourIndex) {
      const spent = clientBytes.get(ip) - unused;
      if (spent) clientBytes.set(ip, spent);
      else clientBytes.delete(ip);
    }
    if (reservedDay === dayIndex) dayBytes -= unused;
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
  const read = req.method === 'GET' || req.method === 'HEAD';
  if (asset && read) {
    res.writeHead(200, { 'Content-Type': asset.mime + '; charset=utf-8', 'Content-Length': asset.body.length });
    return res.end(req.method === 'HEAD' ? undefined : asset.body);
  }
  if (read && ['/api/ping', '/healthz'].includes(path)) {
    res.writeHead(204);
    return res.end();
  }
  if (req.method === 'GET' && path === '/api/info') {
    const ip = clientIP(req);
    return json(res, 200, { ip, ipVersion: isIP(ip ?? ''), serverName, ipinfo: Boolean(ipinfoToken), directionLimit });
  }
  if (req.method === 'GET' && path === '/api/network' && ipinfoToken) {
    return void networkInfo(clientIP(req), res);
  }
  if (req.method === 'GET' && path === '/api/download') {
    const bytes = Number(new URLSearchParams(req.url.split('?')[1]).get('bytes'));
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > payload.length) {
      return json(res, 400, { error: 'Invalid download size' });
    }
    if (!acquire(req, res, bytes)) return;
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
    let bytes = 0;
    if (!acquire(req, res, length, () => bytes)) return;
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
