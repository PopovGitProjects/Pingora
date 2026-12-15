import { latencyStats, measureDirection, MiB, TransferError } from './measurement.js';

const $ = id => document.getElementById(id);
const format = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
const metrics = ['download', 'upload', 'ping', 'jitter', 'loss'];
let directionLimit = 1024 * MiB;
let controller;

function display(id, value, unit) {
  $(id).textContent = value == null ? '—' : format.format(value) + ' ' + unit;
}

function volume(bytes) {
  const mib = bytes / MiB;
  return mib >= 1024 ? format.format(mib / 1024) + ' ГиБ' : format.format(mib) + ' МиБ';
}

function retryHint(seconds) {
  return seconds > 0 ? ' Повторите через ' + seconds + ' с.' : '';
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
  if (!response.ok) throw new TransferError(response.status, Number(response.headers.get('Retry-After')));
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
  if (/Android/.test(navigator.userAgent)) return 'Android';
  if (navigator.userAgentData?.platform) return navigator.userAgentData.platform;
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/.test(ua) || (/Mac/.test(navigator.platform) && navigator.maxTouchPoints > 1)) return 'iOS / iPadOS';
  return ua.match(/Windows|Mac OS X|Linux/)?.[0] ?? navigator.platform;
}

function localFacts() {
  const net = navigator.connection;
  fact('Браузер', browser());
  fact('Платформа', platform());
  fact('Язык', navigator.language);
  fact('Часовой пояс', Intl.DateTimeFormat().resolvedOptions().timeZone);
  fact('Экран', screen.width + ' × ' + screen.height);
  const types = { wifi: 'Wi-Fi', ethernet: 'Ethernet', cellular: 'Мобильная сеть', bluetooth: 'Bluetooth' };
  if (net?.type) fact('Тип подключения', types[net.type] ?? net.type);
  fact('Экономия трафика', net ? (net.saveData ? 'Включена' : 'Выключена') : null);
  const secure = location.protocol === 'https:';
  fact('Протокол', secure ? 'HTTPS' : 'HTTP');
}

async function connectionInfo() {
  localFacts();
  try {
    const info = await (await request('/api/info', { signal: AbortSignal.timeout(4000) })).json();
    if (Number.isSafeInteger(info.directionLimit) && info.directionLimit > 0) directionLimit = info.directionLimit;
    $('warning').textContent = 'Тест может израсходовать до ' + volume(directionLimit)
      + ' в каждом направлении (до ' + volume(2 * directionLimit) + ' всего).';
    $('server').textContent = info.serverName;
    $('ip').textContent = info.ip ?? 'Не определён';
    $('ip-version').textContent = info.ipVersion ? 'IPv' + info.ipVersion : '';
    if (info.ip && info.ipinfo) $('lookup').hidden = false;
    return '';
  } catch (error) {
    $('ip').textContent = 'Недоступен';
    return error.retryAfter ? error.message + retryHint(error.retryAfter)
      : 'Не удалось получить лимит трафика. Обновите страницу для повторной попытки.';
  }
}

$('lookup').addEventListener('click', async () => {
  $('lookup').disabled = true;
  let data;
  try {
    data = await (await request('/api/network', { signal: AbortSignal.timeout(4000) })).json();
  } catch (error) {
    $('lookup').disabled = false;
    $('lookup-status').textContent = error.retryAfter ? error.message + retryHint(error.retryAfter)
      : 'Сервис определения сети недоступен. Попробуйте ещё раз.';
    return;
  }
  $('lookup').hidden = true;
  if (!data) {
    $('lookup-status').textContent = 'Для этого IP нет данных о стране и сети.';
    return;
  }
  $('lookup-status').textContent = '';
  fact('Страна по IP', data?.country);
  fact('Сетевая организация', data?.network);
  fact('ASN', data?.asn);
});

async function latency(signal) {
  const pingRequest = () => request('/api/ping', { signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]) });
  let retryAfter = 0;
  try {
    await pingRequest();
  } catch (error) {
    signal.throwIfAborted();
    retryAfter = error.retryAfter || 0;
  }
  const samples = [];
  for (let i = 0; i < 12; i++) {
    const start = performance.now();
    try {
      await pingRequest();
      samples.push(performance.now() - start);
    } catch (error) {
      if (signal.aborted) throw error;
      retryAfter = Math.max(retryAfter, error.retryAfter || 0);
      samples.push(null);
    }
  }
  const { ping, jitter, loss } = latencyStats(samples);
  display('ping', ping, 'мс');
  display('jitter', jitter, 'мс');
  display('loss', loss, '%' + retryHint(retryAfter));
}

async function downloadBlock(size, signal, progress) {
  const response = await request('/api/download?bytes=' + size, { signal });
  const reader = response.body.getReader();
  let received = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > size) throw new TransferError(400);
    progress(value.byteLength, true);
  }
  if (received !== size) throw new TransferError(0);
}

function uploadBlock(data, size, signal, progress) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/upload');
    xhr.responseType = 'json';
    let sent = 0;
    function report(loaded) {
      progress(loaded - sent);
      sent = loaded;
    }
    xhr.upload.onprogress = event => report(event.loaded);
    xhr.onload = () => {
      if (xhr.status !== 200 || xhr.response?.bytes !== size) {
        reject(new TransferError(xhr.status, Number(xhr.getResponseHeader('Retry-After'))));
      } else {
        report(size);
        resolve();
      }
    };
    const abort = () => xhr.abort();
    xhr.onabort = () => reject(signal.reason);
    xhr.onerror = () => reject(new TransferError(0));
    xhr.onloadend = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    xhr.send(data.subarray(0, size));
  });
}

$('start').addEventListener('click', async () => {
  controller = new AbortController();
  const { signal } = controller;
  $('start').hidden = true;
  $('stop').hidden = false;
  $('stop').focus();
  for (const id of metrics) display(id, null, '');
  $('status').classList.remove('complete');
  const used = { download: 0, upload: 0 };
  $('traffic').textContent = 'Передано: 0 МиБ';
  let download = null;
  gauge(null);
  try {
    $('status').textContent = 'Измеряем задержку…';
    await latency(signal);
    let incomplete = false;
    for (const direction of ['download', 'upload']) {
      const downloading = direction === 'download';
      $('status').textContent = downloading ? 'Измеряем скачивание…' : 'Измеряем загрузку…';
      gauge(null);
      try {
        let transfer = downloadBlock;
        if (!downloading) {
          const data = new Uint8Array(8 * MiB);
          for (let i = 0; i < data.length; i += 65_536) crypto.getRandomValues(data.subarray(i, i + 65_536));
          transfer = (size, stop, progress) => uploadBlock(data, size, stop, progress);
        }
        const reading = await measureDirection({
          transfer, signal, limit: directionLimit,
          onProgress: reading => {
            used[direction] = reading.traffic;
            $('traffic').textContent = 'Передано: ↓ ' + volume(used.download) + ' · ↑ ' + volume(used.upload);
            gauge(reading.speed);
          },
        });
        display(direction, reading.speed, reading.approximate ? 'Мбит/с (приблизительно)' : 'Мбит/с');
        if (reading.incomplete) {
          incomplete = true;
          $(direction).textContent += ' — неполное измерение. ' + reading.reason + retryHint(reading.retryAfter);
        }
        if (downloading) download = reading.speed;
      } catch (error) {
        if (signal.aborted) throw error;
        incomplete = true;
        $(direction).textContent = error instanceof TransferError ? error.message + retryHint(error.retryAfter) : 'Ошибка сети';
      }
    }
    $('status').classList.add('complete');
    $('status').textContent = incomplete ? 'Тест завершён. Не все измерения удались.'
      : '✓ Тест завершён. На шкале — скачивание.';
  } catch (error) {
    $('status').textContent = signal.aborted ? 'Тест остановлен.' : error.name === 'TimeoutError'
      ? 'Сервер не ответил вовремя. Повторите тест.'
      : 'Тест прерван. Не удалось выполнить измерение.';
  } finally {
    gauge(download);
    const restoreFocus = document.activeElement === $('stop');
    $('stop').hidden = true;
    $('start').hidden = false;
    $('start').textContent = 'Повторить тест';
    if (restoreFocus) $('start').focus();
    controller = undefined;
  }
});
$('stop').addEventListener('click', () => controller?.abort());

const infoReady = connectionInfo();
if (!globalThis.AbortSignal?.any || !AbortSignal.timeout || !AbortSignal.prototype.throwIfAborted
    || !globalThis.ReadableStream || !globalThis.XMLHttpRequest) {
  $('start').disabled = true;
  $('status').textContent = 'Для теста нужен браузер с поддержкой потоковых запросов и их отмены. Обновите браузер.';
} else {
  infoReady.then(message => {
    $('start').disabled = Boolean(message);
    if (message) $('status').textContent = message;
  });
}
