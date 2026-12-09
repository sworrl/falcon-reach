// SPDX-License-Identifier: AGPL-3.0-only

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const OUT_DIR = resolve(ROOT, 'docs', 'screenshots');
const PORT = 4187;
const CDP_PORT = 9341;
const PROFILE_DIR = resolve(tmpdir(), 'falcon-reach-screenshots-profile');

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

function findBrowser() {
  for (const candidate of CHROME_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('Could not find Chrome/Chromium/Edge binary. Set CHROME_PATH and retry.');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForHttp(url, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch {
      /* retry */
    }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

class CdpClient {
  constructor(wsUrl) {
    this.id = 0;
    this.pending = new Map();
    this.errors = [];
    this.ws = new WebSocket(wsUrl);
  }

  async connect() {
    await new Promise((res, rej) => {
      this.ws.addEventListener('open', res, { once: true });
      this.ws.addEventListener('error', rej, { once: true });
    });
    this.ws.addEventListener('message', (evt) => {
      const msg = JSON.parse(evt.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: ok, reject: fail } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) fail(new Error(JSON.stringify(msg.error)));
        else ok(msg.result);
      } else if (
        msg.method === 'Runtime.exceptionThrown' ||
        (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error')
      ) {
        this.errors.push(msg);
      }
    });
  }

  call(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((ok, fail) => {
      this.pending.set(id, { resolve: ok, reject: fail });
    });
  }

  close() {
    this.ws.close();
  }
}

function killProc(proc) {
  if (!proc?.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try {
      proc.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }
}

mkdirSync(OUT_DIR, { recursive: true });
rmSync(PROFILE_DIR, { recursive: true, force: true });
mkdirSync(PROFILE_DIR, { recursive: true });

let viteProc = null;
let browserProc = null;

try {
  const browserBin = findBrowser();
  const viteCmd =
    process.platform === 'win32'
      ? [
          'cmd.exe',
          ['/c', 'npx', 'vite', 'preview', '--config', 'vite.demo.config.ts', '--port', String(PORT), '--strictPort'],
        ]
      : ['npx', ['vite', 'preview', '--config', 'vite.demo.config.ts', '--port', String(PORT), '--strictPort']];

  viteProc = spawn(viteCmd[0], viteCmd[1], { cwd: ROOT, stdio: 'pipe' });
  await waitForHttp(`http://localhost:${PORT}/`);

  browserProc = spawn(
    browserBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--enable-unsafe-swiftshader',
      '--no-sandbox',
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${PROFILE_DIR}`,
      '--window-size=1280,920',
      'about:blank',
    ],
    { stdio: 'pipe' },
  );

  await waitForHttp(`http://127.0.0.1:${CDP_PORT}/json`);
  const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json();
  const pageTarget = targets.find((t) => t.type === 'page') ?? targets[0];
  if (!pageTarget?.webSocketDebuggerUrl) throw new Error('No Chrome debug page found');

  const cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.call('Page.enable');
  await cdp.call('Runtime.enable');
  await cdp.call('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 920,
    deviceScaleFactor: 1,
    mobile: false,
  });

  const shots = [
    {
      file: 'hero-visitor-map.png',
      url: `http://localhost:${PORT}/?theme=obsidian&accent=amber`,
      waitMs: 1400,
    },
    {
      file: 'sparkline-popover.png',
      url: `http://localhost:${PORT}/?theme=obsidian&accent=amber&pin=1`,
      waitMs: 1400,
    },
    {
      file: 'light-theme-cyan.png',
      url: `http://localhost:${PORT}/?theme=light&accent=cyan`,
      waitMs: 1400,
    },
  ];

  for (const shot of shots) {
    await cdp.call('Page.navigate', { url: shot.url });
    await sleep(shot.waitMs);
    const res = await cdp.call('Page.captureScreenshot', { format: 'png' });
    const outPath = resolve(OUT_DIR, shot.file);
    writeFileSync(outPath, Buffer.from(res.data, 'base64'));
    console.log(`Captured ${shot.file}`);
  }

  if (cdp.errors.length > 0) {
    throw new Error(`Console/runtime errors during capture: ${JSON.stringify(cdp.errors)}`);
  }

  cdp.close();
  console.log('All 3 screenshots captured with 0 console/runtime errors.');
} finally {
  killProc(browserProc);
  killProc(viteProc);
  try {
    rmSync(PROFILE_DIR, { recursive: true, force: true });
  } catch {
    /* ignore locked temp files */
  }
}
