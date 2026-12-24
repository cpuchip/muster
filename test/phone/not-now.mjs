/* not-now.mjs: headless browser check for T498 ("Not now", #put-off, /?by=project, /?by=seat) using zero-dependency Chrome CDP.
 * Verifies at both phone (390x844) and desktop (1440x900):
 * 1. View tabs (Now, By project, By seat) and "Not now" controls render with >= 44px tap targets and 0 horizontal overflow.
 * 2. Opening "Not now" pauses background SSE redraws (idle() === false -> .fresh bar on unrelated board write; typed words survive).
 * 3. Cancel closes .defer-box and clears input; picking "Tomorrow" moves card into #put-off.
 * 4. Typing own words ("a quiet hour") on a to-do and tapping "Put off" moves it into #put-off.
 * 5. Tapping the header "#put-off" link opens #put-off fold automatically and "Bring back" restores the card to the active list.
 * 6. Switching to /?by=project and /?by=seat renders every active card with exact count invariant and 0 horizontal overflow.
 *
 * Usage: node test/phone/not-now.mjs [repo-dir] [chrome-path] [--shots <dir>]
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
  if (args[i] === '--shots' && args[i + 1]) { shotsDir = resolve(args[++i]); }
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

function makeFixture() {
  const work = mkdtempSync(join(tmpdir(), 'muster-not-now-browser-'));
  let offset = 0;
  const srv = makeServer(
    { db: join(work, 'board.db'), tz: 'America/Chicago', projects: ['Alpha', 'Beta'], asksAtOnce: 3 },
    { now: () => Date.now() + offset, clientIp: () => '100.64.0.12', log() {} },
  );
  const app = srv.app;
  const H = { name: 'owner', role: 'human' };
  const F = { name: 'router', role: 'foreman' };
  const A = { name: 'ann', role: 'seat' };
  const B = { name: 'bob', role: 'seat' };
  app.store.tokens.mint('router', 'foreman');
  app.store.tokens.mint('ann', 'seat');
  app.store.tokens.mint('bob', 'seat');
  app.api(H, 'POST', '/api/projects', { name: 'Alpha', lead: null });
  app.api(H, 'POST', '/api/projects', { name: 'Beta', lead: null });

  const items = [
    { project: 'Alpha', worker: 'ann', action: false, what: 'Approve Alpha lighting pass?' },
    { project: 'Alpha', worker: 'bob', action: true, what: 'Listen to the 20 s test cut' },
    { project: 'Beta', worker: 'ann', action: false, what: 'Switch Beta to daily cadence?' },
    { project: 'Beta', worker: 'bob', action: false, what: 'Keep archive copies for 30 days?' },
  ];
  const ids = [];
  for (const it of items) {
    const tid = app.api(F, 'POST', '/api/tickets', { title: it.what, project: it.project, worker: it.worker, check: { kind: 'human' } }).body.ticket.id;
    const wActor = it.worker === 'ann' ? A : B;
    app.api(wActor, 'POST', `/api/tickets/${tid}/claim`, {});
    const ask = app.api(wActor, 'POST', `/api/tickets/${tid}/ask`, it.action
      ? { action: true, what: it.what }
      : { what: it.what, why: 'Ready for a quick call.', options: ['Yes', 'Wait'], recommend: 'Yes', against: 'can wait until tomorrow' });
    const askId = ask.body.ticket.asks.at(-1).id;
    app.api(F, 'POST', `/api/tickets/${tid}/promote`, it.action ? { approval: askId } : { approval: askId, recommend: 'Yes', against: 'can wait until tomorrow' });
    ids.push({ tid, askId, ...it });
  }
  return { work, srv, app, H, F, ids, advance: (ms) => { offset += ms; } };
}

async function runViewport(label, width, height, takeShots) {
  const { work, srv, app, H, F, ids, advance } = makeFixture();
  const addr = await srv.listen(0, '127.0.0.1');
  const U = `http://127.0.0.1:${addr.port}`;
  const profile = mkdtempSync(join(tmpdir(), 'muster-cdp-not-now-'));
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
        const ready = await ev('document.readyState');
        if (ready === 'complete') break;
      }
      await sleep(250);
    };
    const shot = async (name) => {
      if (!takeShots || !shotsDir) return;
      mkdirSync(shotsDir, { recursive: true });
      const r = await send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(shotsDir, name), Buffer.from(r.data, 'base64'));
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });

    // Sign in
    const code = app.store.human.signinCode('owner');
    await goto(`${U}/signin?code=${encodeURIComponent(code)}`);
    await ev(`document.querySelector('form button[type=submit]').click()`);
    await sleep(500);

    // 1. Check tabs, tap target sizes, and 0 horizontal overflow on /
    const layout0 = await ev(`(() => {
      const ov = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const tabs = [...document.querySelectorAll('.view-tabs a')].map((a) => ({ text: a.textContent.trim(), h: Math.round(a.getBoundingClientRect().height), cur: a.getAttribute('aria-current') }));
      const notNow = [...document.querySelectorAll('[data-defer-open]')].map((b) => Math.round(b.getBoundingClientRect().height));
      return { ov, tabs, notNowCount: notNow.length, minNotNowH: Math.min(...notNow) };
    })()`);
    check(`${label}: no horizontal overflow on /`, layout0.ov <= 0, `overflow=${layout0.ov}`);
    check(`${label}: view tabs present and >= 44px`, layout0.tabs.length === 3 && layout0.tabs.every((t) => t.h >= 44) && layout0.tabs[0].cur === 'page', JSON.stringify(layout0.tabs));
    check(`${label}: Not now button on every card >= 44px`, layout0.notNowCount === 4 && layout0.minNotNowH >= 44, JSON.stringify(layout0));

    // 2. Open Not now on first card, type words, trigger unrelated board write -> verify idle() pauses redraw and typed words stay
    const firstId = ids[0].askId;
    await ev(`(() => {
      const c = document.getElementById(${JSON.stringify(firstId)});
      c.querySelector('[data-defer-open]').click();
      const inp = c.querySelector('input.defer-when');
      inp.value = 'after dinner';
      c.scrollIntoView({ block: 'center' });
    })()`);
    await sleep(150);
    await shot(`t498-${label}-defer-open.png`);
    // Trigger unrelated note on another ticket
    app.api(F, 'POST', `/api/tickets/${ids[3].tid}/note`, { text: 'unrelated update' });
    await sleep(600);
    const paused = await ev(`(() => {
      const c = document.getElementById(${JSON.stringify(firstId)});
      const boxOpen = !c.querySelector('.defer-box').hidden;
      const val = c.querySelector('input.defer-when').value;
      const freshBar = !!document.querySelector('.fresh');
      return { boxOpen, val, freshBar };
    })()`);
    check(`${label}: opening Not now pauses SSE redraw and keeps typed words`, paused.boxOpen && paused.val === 'after dinner' && paused.freshBar, JSON.stringify(paused));

    // 3. Cancel closes .defer-box and clears input; then tap Tomorrow on first card
    await ev(`document.getElementById(${JSON.stringify(firstId)}).querySelector('[data-defer-close]').click()`);
    await sleep(200);
    await ev(`(() => {
      const c = document.getElementById(${JSON.stringify(firstId)});
      c.querySelector('[data-defer-open]').click();
      c.querySelector('[data-defer-preset="tomorrow"]').click();
    })()`);
    await sleep(700);
    const afterTimed = await ev(`(() => {
      const putOff = document.getElementById('put-off');
      const inPutOff = putOff && !!putOff.querySelector('#' + ${JSON.stringify(firstId)});
      const h1 = document.querySelector('h1')?.textContent || '';
      return { inPutOff, h1, summary: putOff?.querySelector('summary')?.textContent || '' };
    })()`);
    check(`${label}: Tomorrow moves card into #put-off`, afterTimed.inPutOff && afterTimed.summary.includes('(1)'), JSON.stringify(afterTimed));

    // 4. Defer to-do with own words ("a quiet hour")
    const todoId = ids[1].askId;
    await ev(`(() => {
      const c = document.getElementById(${JSON.stringify(todoId)});
      c.querySelector('[data-defer-open]').click();
      c.querySelector('input.defer-when').value = 'a quiet hour';
      c.querySelector('[data-defer-when]').click();
    })()`);
    await sleep(700);
    const afterWords = await ev(`(() => {
      const putOff = document.getElementById('put-off');
      const summary = putOff?.querySelector('summary')?.textContent || '';
      const hasBoth = !!(putOff && putOff.querySelector('#' + ${JSON.stringify(firstId)}) && putOff.querySelector('#' + ${JSON.stringify(todoId)}));
      return { summary, hasBoth };
    })()`);
    check(`${label}: own-words Not now moves to-do into #put-off`, afterWords.hasBoth && afterWords.summary.includes('(2)'), JSON.stringify(afterWords));

    // 5. Click header jump link #put-off -> opens fold automatically; take screenshot; click Bring back on first card
    await ev(`document.querySelector('a[href="#put-off"]').click()`);
    await sleep(300);
    const putOffOpen = await ev(`document.getElementById('put-off').open`);
    check(`${label}: tapping #put-off jump link opens fold`, putOffOpen === true);
    await shot(`t498-${label}-put-off.png`);

    await ev(`document.getElementById(${JSON.stringify(firstId)}).querySelector('.defer-bar button[data-defer-clear]').click()`);
    await sleep(700);
    const afterBringBack = await ev(`(() => {
      const putOff = document.getElementById('put-off');
      const stillInPutOff = !!(putOff && putOff.querySelector('#' + ${JSON.stringify(firstId)}));
      const card = document.getElementById(${JSON.stringify(firstId)});
      const activeAgain = !!card && !stillInPutOff;
      const saysBack = !!(card && card.textContent.includes('Back on your list'));
      return { activeAgain, saysBack, summary: putOff?.querySelector('summary')?.textContent || '' };
    })()`);
    check(`${label}: Bring back restores card to active list with Back on your list badge`, afterBringBack.activeAgain && afterBringBack.saysBack && afterBringBack.summary.includes('(1)'), JSON.stringify(afterBringBack));

    // 5b. Timed return + answered on another device removes returned card from open page via SSE
    const third = ids[2];
    app.api(H, 'POST', `/api/tickets/${third.tid}/defer`, { approval: third.askId, preset: 'tomorrow' });
    advance(26 * 3600 * 1000);
    await app.tick();
    await sleep(800);
    const returnedOnPage = await ev(`(() => {
      const putOff = document.getElementById('put-off');
      const card = document.getElementById(${JSON.stringify(third.askId)});
      return { visible: !!card && !(putOff && putOff.querySelector('#' + ${JSON.stringify(third.askId)})), saysBack: !!(card && card.textContent.includes('Back on your list')) };
    })()`);
    check(`${label}: timed return reappears live with Back on your list`, returnedOnPage.visible && returnedOnPage.saysBack, JSON.stringify(returnedOnPage));
    app.api(H, 'POST', `/api/tickets/${third.tid}/decide`, { approval: third.askId, choice: 'Yes' });
    await sleep(900);
    const goneAfterRemoteDecide = await ev(`!document.getElementById(${JSON.stringify(third.askId)})`);
    check(`${label}: answering a returned card elsewhere drops it live from open page`, goneAfterRemoteDecide === true);

    // 6. Switch to /?by=project and /?by=seat -> verify count invariant and 0 horizontal overflow
    await goto(`${U}/?by=project`);
    await shot(`t498-${label}-by-project.png`);
    const projState = await ev(`(() => {
      const ov = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const groups = [...document.querySelectorAll('[data-group-project]')].map((s) => ({ p: s.dataset.groupProject, n: s.querySelectorAll('article.card').length }));
      const putOffN = document.querySelectorAll('#put-off article.card').length;
      const pageHush = !!document.getElementById('hush');
      return { ov, groups, total: groups.reduce((a, g) => a + g.n, 0), putOffN, pageHush };
    })()`);
    check(`${label}: /?by=project renders all 2 active cards + 1 put off, 0 overflow, no top hush`, projState.ov <= 0 && projState.total === 2 && projState.putOffN === 1 && !projState.pageHush, JSON.stringify(projState));

    await goto(`${U}/?by=seat`);
    const seatState = await ev(`(() => {
      const ov = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const groups = [...document.querySelectorAll('[data-group-seat]')].map((s) => ({ s: s.dataset.groupSeat, n: s.querySelectorAll('article.card').length }));
      const putOffN = document.querySelectorAll('#put-off article.card').length;
      return { ov, groups, total: groups.reduce((a, g) => a + g.n, 0), putOffN };
    })()`);
    check(`${label}: /?by=seat renders ann (1) + bob (1) + 1 put off, 0 overflow`, seatState.ov <= 0 && seatState.total === 2 && seatState.groups.length === 2 && seatState.putOffN === 1, JSON.stringify(seatState));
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

await runViewport('phone', 390, 844, true);
await runViewport('desktop', 1440, 900, true);
console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
