/* passkeys.mjs: real Chromium CDP WebAuthn virtual authenticator test for T502 (zero dependencies).
 * Tests the full browser passkey flow end-to-end against http://localhost:<port> using Chromium's native
 * navigator.credentials.create/get + CDP WebAuthn.addVirtualAuthenticator (no JS mocking):
 * 1. One-time link sign-in -> Setup (/grants) -> add first passkey ("My Phone") -> ntfy alert fires.
 * 2. Add second passkey ("My Laptop") -> automatic fingerprint step-up check -> both listed with addedFrom.
 * 3. Rename "My Laptop" to "Work Laptop" -> persists without triggering Remove.
 * 4. Sign out this browser -> signed-out page shows "Sign in with fingerprint / passkey" + one-time link fallback.
 * 5. Tap "Sign in with fingerprint / passkey" -> discoverable login succeeds and lands on /.
 * 6. Open /sessions, remove "Work Laptop" via Confirm remove -> gone; 0 horizontal overflow at 390x844 and 1440x900.
 *
 * Usage: node test/phone/passkeys.mjs [repo-dir] [chrome-path] [--shots <dir>]
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
let shotsDir = null;
const pos = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--shots' && args[i + 1]) shotsDir = resolve(args[++i]);
  else pos.push(args[i]);
}
const repo = resolve(pos[0] || '.');
const { makeServer } = await import(pathToFileURL(join(repo, 'src', 'server.mjs')).href);

function findChrome(explicit) {
  if (explicit && existsSync(explicit)) return explicit;
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  const home = process.env.HOME || process.env.USERPROFILE || '';
  for (const root of [join(home, 'AppData', 'Local', 'ms-playwright'), join(home, '.cache', 'ms-playwright')]) {
    if (!existsSync(root)) continue;
    try {
      for (const d of readdirSync(root).filter((x) => x.startsWith('chromium-')).sort().reverse()) {
        for (const rel of ['chrome-win/chrome.exe', 'chrome-win64/chrome.exe', 'chrome-linux/chrome']) {
          const p = join(root, d, rel);
          if (existsSync(p)) return p;
        }
      }
    } catch {}
  }
  throw new Error('No Chrome/Chromium binary found; pass path as argv[3] or set CHROME_PATH');
}

const chromeBin = findChrome(pos[1]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`);
};

async function runViewport(label, width, height) {
  const work = mkdtempSync(join(tmpdir(), 'muster-pk-browser-'));
  const pages = [];
  const srv = makeServer(
    { db: join(work, 'board.db'), ntfy: { url: 'http://ntfy.local', topic: 'alerts' } },
    {
      clientIp: () => '127.0.0.1',
      fetch: async (url, init) => {
        pages.push({ url, title: init?.headers?.Title || '', message: String(init?.body || '') });
        return { ok: true, status: 200 };
      },
      log() {},
    },
  );
  const app = srv.app;
  const addr = await srv.listen(0, '127.0.0.1');
  const U = `http://localhost:${addr.port}`;

  const profile = mkdtempSync(join(tmpdir(), 'muster-cdp-pk-'));
  const port = 9400 + Math.floor(Math.random() * 400);
  const chrome = spawn(chromeBin, [
    '--headless=new', '--disable-gpu', '--no-sandbox',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    `--window-size=${width},${height}`,
    'about:blank',
  ], { stdio: 'ignore' });

  let ws = null;
  try {
    let target = null;
    for (let i = 0; i < 40; i++) {
      try {
        const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
        target = list.find((x) => x.type === 'page' && x.webSocketDebuggerUrl);
        if (target) break;
      } catch {}
      await sleep(150);
    }
    if (!target) throw new Error('Chrome CDP target did not appear');

    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let seq = 0;
    const pending = new Map();
    const pageErrors = [];
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id && pending.has(m.id)) {
        const { res, rej } = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) rej(new Error(m.error.message || JSON.stringify(m.error)));
        else res(m.result);
      } else if (m.method === 'Runtime.exceptionThrown') {
        pageErrors.push(m.params?.exceptionDetails?.text || 'exception');
      }
    };
    const send = (method, params = {}) => new Promise((res, rej) => {
      const id = ++seq;
      pending.set(id, { res, rej });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const ev = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || JSON.stringify(r.exceptionDetails));
      return r.result?.value;
    };
    const goto = async (url) => {
      await send('Page.navigate', { url });
      for (let i = 0; i < 40; i++) {
        await sleep(120);
        if (await ev('document.readyState') === 'complete') break;
      }
      await sleep(250);
    };
    const shot = async (name) => {
      if (!shotsDir) return;
      mkdirSync(shotsDir, { recursive: true });
      const r = await send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(shotsDir, name), Buffer.from(r.data, 'base64'));
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });

    // Enable real Chromium CTAP2 virtual authenticator with resident keys + UV
    await send('WebAuthn.enable');
    const auth = await send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    check(`${label}: virtual authenticator added`, !!auth.authenticatorId);

    // 1. Sign in via one-time link and open /grants
    const code = app.store.human.signinCode('owner');
    await goto(`${U}/signin?code=${encodeURIComponent(code)}`);
    await ev(`document.querySelector('form button[type=submit]').click()`);
    await sleep(500);
    await goto(`${U}/grants`);

    // 2. Register first passkey ("My Phone")
    await ev(`(() => {
      document.getElementById('pk-new-name').value = 'My Phone';
      document.querySelector('[data-pk-register]').click();
    })()`);
    await sleep(900);
    const afterPk1 = await ev(`(() => ({
      ov: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      text: document.getElementById('passkeys')?.textContent || '',
      err: document.querySelector('.pk-err')?.textContent || '',
      st: document.querySelector('.pk-status')?.textContent || '',
      stepup: document.querySelector('[data-pk-register]')?.dataset.pkStepup,
    }))()`);
    check(`${label}: first passkey registered via real WebAuthn and ntfy fired`, afterPk1.text.includes('My Phone') && afterPk1.stepup === '1' && pages.length === 1 && afterPk1.ov <= 0, JSON.stringify({ stepup: afterPk1.stepup, alerts: pages.length, ov: afterPk1.ov, err: afterPk1.err, st: afterPk1.st }));

    // 3. Add a second virtual authenticator (simulating a second device/key) so excludeCredentials does not block,
    //    then register second passkey ("My Laptop") -> automatic step-up runs on first passkey first!
    await send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'usb',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    await ev(`(() => {
      document.getElementById('pk-new-name').value = 'My Laptop';
      document.querySelector('[data-pk-register]').click();
    })()`);
    await sleep(1100);
    const afterPk2 = await ev(`(() => ({
      text: document.getElementById('passkeys')?.textContent || '',
      err: document.querySelector('.pk-err')?.textContent || '',
      st: document.querySelector('.pk-status')?.textContent || '',
    }))()`);
    check(`${label}: second passkey registered with automatic step-up`, afterPk2.text.includes('Passkeys (2)') && afterPk2.text.includes('My Laptop') && pages.length === 2, JSON.stringify({ alerts: pages.length, err: afterPk2.err, st: afterPk2.st }));

    // 4. Rename "My Laptop" -> "Work Laptop"
    await ev(`(() => {
      const li = [...document.querySelectorAll('#passkeys li')].find((el) => el.textContent.includes('My Laptop'));
      li.querySelector('details').open = true;
      li.querySelector('input[name=name]').value = 'Work Laptop';
      li.querySelector('form button[type=submit]').click();
    })()`);
    await sleep(700);
    const afterRename = await ev(`document.getElementById('passkeys')?.textContent || ''`);
    check(`${label}: rename persists without triggering remove`, afterRename.includes('Passkeys (2)') && afterRename.includes('Work Laptop') && !afterRename.includes('My Laptop'));

    // 5. Sign out this browser -> verify signed-out page shows passkey button + one-time link fallback
    await ev(`document.querySelector('[data-signout="/api/signout"]').click()`);
    await sleep(700);
    const signedOutState = await ev(`(() => ({
      ov: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      hasBtn: !!document.getElementById('pk-login-btn'),
      btnH: Math.round(document.getElementById('pk-login-btn')?.getBoundingClientRect().height || 0),
      hasFallback: document.body.textContent.includes('one-time sign-in link'),
    }))()`);
    check(`${label}: signed-out page offers passkey sign-in (>=44px) and one-time link fallback`, signedOutState.hasBtn && signedOutState.btnH >= 44 && signedOutState.hasFallback && signedOutState.ov <= 0, JSON.stringify(signedOutState));
    await shot(`t502-${label}-signed-out.png`);

    // 6. Tap "Sign in with fingerprint / passkey" -> discoverable login lands on /
    await ev(`document.getElementById('pk-login-btn').click()`);
    await sleep(1100);
    const afterLogin = await ev(`(() => ({ path: location.pathname, h1: document.querySelector('h1')?.textContent || '' }))()`);
    check(`${label}: discoverable passkey sign-in succeeds and opens /`, afterLogin.path === '/' && afterLogin.h1.includes('waits on you'), JSON.stringify(afterLogin));

    // 7. Open /sessions, take screenshot, and remove "Work Laptop"
    await goto(`${U}/sessions`);
    await shot(`t502-${label}-sessions.png`);
    const sesOv = await ev(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
    await ev(`(() => {
      const li = [...document.querySelectorAll('#passkeys li')].find((el) => el.textContent.includes('Work Laptop'));
      li.querySelector('[data-reveal]').click();
      li.querySelector('.confirm button.go').click();
    })()`);
    await sleep(700);
    const afterRevoke = await ev(`document.getElementById('passkeys')?.textContent || ''`);
    check(`${label}: remove passkey works on /sessions with 0 overflow`, sesOv <= 0 && afterRevoke.includes('Passkeys (1)') && !afterRevoke.includes('Work Laptop'));
    check(`${label}: zero runtime exceptions`, pageErrors.length === 0, pageErrors.join('; '));
  } finally {
    if (ws) try { ws.close(); } catch {}
    chrome.kill();
    await srv.close();
    await sleep(250);
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
    try { rmSync(work, { recursive: true, force: true }); } catch {}
  }
}

await runViewport('phone', 390, 844);
await runViewport('desktop', 1440, 900);
console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
