// Native headless Chrome / CDP checks, using the same software-WebGL setup as
// the design skill's screenshot runner. No browser automation package required.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
const root = process.cwd(),
  out = path.join(root, '.qa');
fs.mkdirSync(out, { recursive: true });
const chrome = [
  process.env.CHROME_PATH,
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find((p) => p && fs.existsSync(p));
if (!chrome) throw Error('Set CHROME_PATH to Chrome, Chromium or Edge');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-qa-'));
const child = spawn(
  chrome,
  [
    '--headless=new',
    `--user-data-dir=${profile}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--hide-scrollbars',
    '--mute-audio',
    '--disable-gpu',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    'about:blank',
  ],
  { stdio: 'ignore', windowsHide: true },
);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const pending = new Map(),
  events = [];
let id = 0,
  ws;
function kill() {
  try {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } catch {
    child.kill();
  }
}
const timeout = setTimeout(() => {
  kill();
  process.exit(2);
}, 240000);
let session;
const results = [];
try {
  let port;
  for (let i = 0; i < 100; i++) {
    try {
      port = parseInt(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8'));
      if (port) break;
    } catch {}
    await delay(100);
  }
  const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((r, j) => {
    ws.addEventListener('open', r, { once: true });
    ws.addEventListener('error', j, { once: true });
  });
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    } else events.push(m);
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((r) => {
      const n = ++id;
      pending.set(n, r);
      ws.send(JSON.stringify({ id: n, method, params, sessionId }));
    });
  const {
    result: { targetId },
  } = await send('Target.createTarget', { url: 'about:blank' });
  session = (await send('Target.attachToTarget', { targetId, flatten: true })).result.sessionId;
  const S = async (method, params = {}) => {
    const r = await send(method, params, session);
    if (r.error) throw Error(r.error.message);
    return r.result;
  };
  const ev = async (expression) => {
    const r = await S('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const assert = async (name, expr) => {
    if (!(await ev(expr))) throw Error(`Failed: ${name}`);
    results.push(name);
  };
  const size = async (w, h) =>
    S('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 });
  const base = process.env.RADAR_QA_URL || 'http://127.0.0.1:5173/';
  const waitFor = async (name, expression) => {
    for (let i = 0; i < 150; i++) {
      if (await ev(expression)) {
        results.push(name);
        return;
      }
      await delay(200);
    }
    throw Error('Timed out: ' + name);
  };
  const go = async (hash) => {
    await ev('location.hash=' + JSON.stringify(hash));
    await delay(350);
  };
  await S('Page.enable');
  await S('Runtime.enable');
  await size(1440, 1000);
  const days = await (await fetch(new URL('/api/archive', base))).json();
  const day = days.find((d) => d.volume_count >= 2);
  if (!day) throw Error('Load a day with at least two radar volumes before browser QA.');
  const route = '#/dashboard?src=day%3A' + day.date + '&t=';
  await S('Page.navigate', { url: base + route + '0' });
  const canvas = "document.querySelector('#plot-tabpanel canvas')?.width>0";
  const custom =
    "[...document.querySelectorAll('label')].find(e=>e.textContent.trim()==='Custom scale')?.querySelector('input')";
  await waitFor('PPI loaded', canvas);
  await assert(
    'Fixed scale by default',
    "document.querySelector('.colorbar-ticks').textContent.endsWith('≥45') && !document.querySelector('.scale-inputs')",
  );
  const original = await ev("document.querySelector('#plot-tabpanel').innerText");
  await go(route + '1&ppiMin=-15&ppiMax=55');
  await waitFor(
    'Same-tab navigation updates scan and bounds',
    canvas +
      " && document.querySelector('#plot-tabpanel').innerText !== " +
      JSON.stringify(original) +
      ' && ' +
      custom +
      ".checked && document.querySelector('.colorbar-ticks').textContent.endsWith('≥55')",
  );
  await ev('history.back()');
  await waitFor(
    'Browser history restores original scan',
    canvas +
      " && document.querySelector('#plot-tabpanel').innerText === " +
      JSON.stringify(original) +
      ' && !' +
      custom +
      '.checked',
  );
  await ev('history.forward()');
  await waitFor('Forward restores custom bounds', custom + '.checked');
  await ev(custom + '.click()');
  await waitFor(
    'Unchecking restores fixed bounds',
    "!document.querySelector('.scale-inputs') && document.querySelector('.colorbar-ticks').textContent.endsWith('≥45')",
  );
  for (const width of [360, 390, 430]) {
    await size(width, 844);
    for (const page of ['', '/library', '/rainfall']) {
      await go('#/dashboard' + page + '?src=day%3A' + day.date + '&t=1');
      await waitFor(
        'Rendered ' + (page || 'PPI'),
        page === '/library'
          ? "!!document.querySelector('.file-table')"
          : page
            ? "!!document.querySelector('.plot-panel[aria-label^=Rainfall]')"
            : canvas,
      );
      await assert(
        'Fits ' + width + 'px ' + (page || 'PPI'),
        'document.documentElement.scrollWidth<=innerWidth',
      );
    }
  }
  await go('#/login');
  await assert(
    'No simulated login',
    "!!document.querySelector('.lp-auth a') && !document.querySelector('input[type=password]')",
  );
  const errors = events
    .filter((e) => e.method === 'Runtime.exceptionThrown')
    .map((e) => e.params.exceptionDetails.exception?.description || e.params.exceptionDetails.text);
  if (errors.length) throw Error(errors.join('\n'));
  fs.writeFileSync(
    path.join(out, 'browser-results.json'),
    JSON.stringify({ passed: results.length, checks: results, runtimeErrors: errors }, null, 2),
  );
  console.log(JSON.stringify({ passed: results.length, checks: results, runtimeErrors: errors }, null, 2));
} finally {
  clearTimeout(timeout);
  ws?.close();
  kill();
}
