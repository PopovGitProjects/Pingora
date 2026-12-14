const $ = id => document.getElementById(id);
const format = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
const metrics = ['download', 'upload', 'ping', 'jitter', 'loss'];
const MiB = 1024 * 1024;
let controller;

function display(id, value, unit) {
  $(id).textContent = value == null ? '—' : format.format(value) + ' ' + unit;
}

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let shownSpeed = 0;
let targetSpeed = 0;
let gaugeFrame;
let lastFrame;

function drawSpeed(now) {
  const elapsed = Math.max(0, now - lastFrame);
  lastFrame = now;
  shownSpeed += (targetSpeed - shownSpeed) * (1 - Math.exp(-elapsed / 80));
  if (Math.abs(targetSpeed - shownSpeed) < 0.05) {
    shownSpeed = targetSpeed;
    gaugeFrame = undefined;
  } else {
    gaugeFrame = requestAnimationFrame(drawSpeed);
  }
  $('speed').textContent = format.format(shownSpeed);
}

function gauge(mbps) {
  targetSpeed = mbps ?? 0;
  const degrees = 270 * Math.min(1, Math.log10(1 + targetSpeed) / 3.7);
  $('gauge').style.setProperty('--arc', degrees + 'deg');

  if (mbps == null || reducedMotion.matches) {
    cancelAnimationFrame(gaugeFrame);
    gaugeFrame = undefined;
    shownSpeed = targetSpeed;
    $('speed').textContent = mbps == null ? '—' : format.format(targetSpeed);
  } else if (gaugeFrame == null) {
    lastFrame = performance.now();
    gaugeFrame = requestAnimationFrame(drawSpeed);
  }
}

async function request(path, options = {}) {
  const response = await fetch(path, { cache: 'no-store', ...options });
  if (!response.ok) throw new Error(response.status === 429 ? 'Сервер занят. Повторите позже.' : 'Сервер вернул ошибку HTTP ' + response.status + '.');
  return response;
}

function fact(label, value) {
  const row = document.createElement('div');
  const title = document.createElement('dt');
  const details = document.createElement('dd');
  title.textContent = label;
  details.textContent = value ?? 'Недоступно';
  row.append(title, details);
  $('facts').append(row);
}

function browser() {
  const ua = navigator.userAgent;
  const match = ua.match(/(EdgiOS|EdgA|Edg|OPR|SamsungBrowser)\/([\d.]+)/)
    ?? ua.match(/(FxiOS|Firefox|CriOS|Chrome|Version)\/([\d.]+)/);
  const names = {
    EdgiOS: 'Edge', EdgA: 'Edge', Edg: 'Edge', OPR: 'Opera', SamsungBrowser: 'Samsung Internet',
    FxiOS: 'Firefox', Firefox: 'Firefox', CriOS: 'Chrome', Chrome: 'Chrome', Version: 'Safari',
  };
  if (/Safari/.test(ua) && !match) return 'Safari';
  return match ? names[match[1]] + ' ' + match[2] : null;
}

function platform() {
  if (navigator.userAgentData?.platform) return navigator.userAgentData.platform;
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/.test(ua) || (/Mac/.test(navigator.platform) && navigator.maxTouchPoints > 1)) return 'iOS / iPadOS';
  return ua.match(/Android|Windows|Mac OS X|Linux/)?.[0] ?? navigator.platform;
}

function localFacts() {
  const net = navigator.connection;
  fact('Браузер', browser());
  fact('Платформа', platform());
  fact('Язык', navigator.language);
  fact('Часовой пояс', Intl.DateTimeFormat().resolvedOptions().timeZone);
  fact('Экран', screen.width + ' × ' + screen.height);
  const types = { wifi: 'Wi-Fi', ethernet: 'Ethernet', cellular: 'Мобильная сеть', bluetooth: 'Bluetooth' };
  fact('Тип подключения', types[net?.type] ?? net?.effectiveType?.toUpperCase());
  fact('Экономия трафика', net ? (net.saveData ? 'Включена' : 'Выключена') : null);
  const secure = location.protocol === 'https:';
  fact('Протокол', secure ? 'HTTPS' : 'HTTP');
}

async function connectionInfo() {
  localFacts();
  try {
    const info = await (await request('/api/info', { signal: AbortSignal.timeout(4000) })).json();
    $('server').textContent = info.serverName;
    $('ip').textContent = info.ip ?? 'Не определён';
    $('ip-version').textContent = info.ipVersion ? 'IPv' + info.ipVersion : '';
    if (info.ip && info.ipinfo) $('lookup').hidden = false;
  } catch {
    $('ip').textContent = 'Недоступен';
  }
}

$('lookup').addEventListener('click', async () => {
  $('lookup').disabled = true;
  let data;
  try {
    data = await (await request('/api/network', { signal: AbortSignal.timeout(4000) })).json();
    if (!data) throw new Error('Empty network lookup');
  } catch {
    $('lookup').disabled = false;
    $('lookup-status').textContent = 'Сервис определения сети недоступен. Попробуйте ещё раз.';
    return;
  }
  $('lookup').hidden = true;
  $('lookup-status').textContent = '';
  fact('Страна по IP', data?.country);
  fact('Сетевая организация', data?.network);
  fact('ASN', data?.asn);
});

async function latency(signal) {
  await request('/api/ping', { signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) });
  const samples = [];
  const differences = [];
  let previous;
  let timeouts = 0;
  for (let i = 0; i < 12; i++) {
    const start = performance.now();
    try {
      await request('/api/ping', { signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]) });
      const elapsed = performance.now() - start;
      if (previous != null) differences.push(Math.abs(elapsed - previous));
      previous = elapsed;
      samples.push(elapsed);
    } catch (error) {
      if (error.name !== 'TimeoutError' || signal.aborted) throw error;
      timeouts++;
      previous = undefined;
    }
  }
  samples.sort((a, b) => a - b);
  const middle = Math.floor(samples.length / 2);
  const median = samples.length % 2 ? samples[middle] : (samples[middle - 1] + samples[middle]) / 2;
  display('ping', samples.length ? median : null, 'мс');
  display('jitter', differences.length ? differences.reduce((a, b) => a + b, 0) / differences.length : null, 'мс');
  display('loss', timeouts / 12 * 100, '%');
}

async function throughput(direction, signal, uploadData) {
  const phase = new AbortController();
  const transferSignal = AbortSignal.any([signal, phase.signal]);
  let bytes = 0;
  let size = 256 * 1024;
  const start = performance.now();
  async function worker() {
    for (let i = 0; i < 16 && performance.now() - start < 6000; i++) {
      const chunkSize = size;
      const requestStart = performance.now();
      const options = { signal: AbortSignal.any([transferSignal, AbortSignal.timeout(12_000)]) };
      if (direction === 'download') {
        const response = await request('/api/download?bytes=' + chunkSize, options);
        const data = await response.arrayBuffer();
        if (data.byteLength !== chunkSize) throw new Error('Сервер передал неполный блок данных.');
      } else {
        const response = await request('/api/upload', {
          ...options, method: 'POST', body: uploadData.subarray(0, chunkSize),
        });
        if ((await response.json()).bytes !== chunkSize) throw new Error('Сервер принял неполный блок данных.');
      }
      bytes += chunkSize;
      const elapsed = performance.now() - requestStart;
      if (elapsed < 450 && size === chunkSize) size = Math.min(8 * MiB, size * 2);
      if (elapsed > 1500 && size === chunkSize) size = Math.max(64 * 1024, size / 2);
      gauge(bytes * 8 / (performance.now() - start) / 1000);
    }
  }
  try {
    await Promise.all([worker(), worker(), worker()]);
    return bytes * 8 / (performance.now() - start) / 1000;
  } finally {
    phase.abort();
  }
}

$('start').addEventListener('click', async () => {
  controller = new AbortController();
  const { signal } = controller;
  $('start').hidden = true;
  $('stop').hidden = false;
  $('stop').focus();
  for (const id of metrics) display(id, null, '');
  $('status').classList.remove('complete');
  gauge(null);
  try {
    $('status').textContent = 'Измеряем задержку…';
    await latency(signal);
    $('status').textContent = 'Измеряем скачивание…';
    const download = await throughput('download', signal);
    display('download', download, 'Мбит/с');
    $('status').textContent = 'Измеряем загрузку…';
    gauge(null);
    const data = new Uint8Array(8 * MiB);
    for (let i = 0; i < data.length; i += 65_536) crypto.getRandomValues(data.subarray(i, i + 65_536));
    const upload = await throughput('upload', signal, data);
    display('upload', upload, 'Мбит/с');
    $('status').classList.add('complete');
    $('status').textContent = '✓ Тест завершён. Результаты — ниже.';
  } catch (error) {
    $('status').textContent = signal.aborted ? 'Тест остановлен.' : error.name === 'TimeoutError'
      ? 'Сервер не ответил вовремя. Повторите тест.'
      : 'Тест прерван. ' + error.message;
  } finally {
    gauge(null);
    const restoreFocus = document.activeElement === $('stop');
    $('stop').hidden = true;
    $('start').hidden = false;
    $('start').textContent = 'Повторить тест';
    if (restoreFocus) $('start').focus();
    controller = undefined;
  }
});
$('stop').addEventListener('click', () => controller?.abort());

connectionInfo();
