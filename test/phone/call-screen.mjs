/* call-screen.mjs: headless browser check for /call (T495) using zero-dependency Chrome CDP.
 * Verifies /call browser invariants 1-9 at both phone (390x844) and desktop (1926x1069):
 * 1. Half-typed card note, Confirm reason, focus, and cursor survive unrelated board writes and card reorders.
 * 2. Fixed-height scrollable #call-lines keeps #say-form in place (0 px shift on new lines) and follows bottom only when at end.
 * 3. No maxlength truncation on #say-input, .note-input, or .confirm-note; 30,500-char paste stays whole and gets server 413.
 * 4. Unchanged 15 s feed beats keep scroll position in #call-pending, .show-text, and scrolled-up #call-lines.
 * 5. Sign out wipes status, seats, draft input, lines, pending, show, and undelivered typed messages.
 * 6. pagehide pauses SSE and pageshow reconnects cleanly.
 * 7. A newer ask pushing a card past top 3 keeps the card and both drafts on screen (and pinning it back keeps both + Confirm bar);
 *    withdrawing an ask with a draft shows a closed-draft card with copyable text and Dismiss.
 * 8. Pending appearing and disappearing moves #say-form by 0 px (fixed-height pending slot during active call).
 * 9. Past 80 lines, dropping the oldest lines keeps the exact first visible line in place when scrolled up.
 * 10. Ordinary answer (with and without a reason) records on the board and leaves no closed-draft card.
 * 11. Dropped line during answer or say shows plain retry message, keeps text, re-enables buttons, and retry succeeds.
 *
 * Usage: node test/phone/call-screen.mjs [repo-dir] [chrome-path]
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const repo = resolve(process.argv[2] || '.');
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
  // Fall back to Playwright cache if installed
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const pwRoots = [
    join(home, 'AppData', 'Local', 'ms-playwright'),
    join(home, '.cache', 'ms-playwright'),
  ];
  for (const root of pwRoots) {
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

const chromeBin = findChrome(process.argv[3]);
const evil = '<img src=x onerror=alert(1)><a href="/t/T1">Tap</a><button>Yes</button>';
const cv = http.createServer((q, r) => {
  r.setHeader('Content-Type', 'application/json');
  r.end(JSON.stringify({
    panels: [
      { panel: 'fake', title: 'Waiting on you: A1', place: 'stage', by: 'z', widgets: [{ type: 'text', text: evil }, { type: 'choice', question: 'Ship it?', items: ['Yes', 'No'] }] },
      { panel: 'call', place: 'talk', widgets: [{ type: 'text', text: 'TALKWORDS_DROPPED' }] },
    ],
  }));
});
await new Promise((r) => cv.listen(0, '127.0.0.1', r));

const work = mkdtempSync(join(tmpdir(), 'muster-call-browser-'));
const srv = makeServer(
  { db: join(work, 'board.db'), callScreen: { enabled: true, canvasPollMs: 400 }, canvas_url: `http://127.0.0.1:${cv.address().port}` },
  { canvasUrlFile: '/nonexistent', clientIp: () => '100.64.0.5', log() {} },
);
const app = srv.app;
const F = { name: 'lead', role: 'foreman' };
const W = { name: 'w', role: 'seat' };
app.store.tokens.mint('lead', 'foreman');
app.store.tokens.mint('w', 'seat');
const desk = app.store.tokens.mint('desk', 'call_feed');
app.api({ name: 'owner', role: 'human' }, 'POST', '/api/projects', { name: 'Ops', lead: 'lead' });
for (let i = 1; i <= 6; i++) {
  const id = app.api(F, 'POST', '/api/tickets', { title: 'job ' + i, project: 'Ops', worker: 'w' }).body.ticket.id;
  app.api(W, 'POST', `/api/tickets/${id}/claim`, {});
  app.api(F, 'POST', `/api/tickets/${id}/ask`, i === 6
    ? { action: true, what: 'plug it in ' + i }
    : { what: 'Question ' + i + '?', why: 'Because. '.repeat(20), options: ['Yes', 'No'], recommend: 'Yes', against: 'cost' });
}
const addr = await srv.listen(0, '127.0.0.1');
const U = `http://127.0.0.1:${addr.port}`;

const feed = (o = {}) => fetch(U + '/api/call/feed', {
  method: 'POST',
  headers: { Authorization: 'Bearer ' + desk, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    active: true,
    callId: 'c1',
    seats: [{ name: 'one', state: 'on the call' }, { name: 'two', state: 'speaking' }],
    cards: ['D6'],
    lines: Array.from({ length: 40 }, (_, i) => ({ who: i % 2 ? 'one' : 'you', text: `Line ${i} ` + 'some spoken words here '.repeat(4) })),
    pending: { text: Array.from({ length: 120 }, (_, i) => 'para ' + i).join('\n'), mode: 'held', why: 'key' },
    show: [{ who: 'one', text: evil + '\n' + 'long show '.repeat(400) }],
    ...o,
  }),
}).then((r) => r.status);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`);
};

async function runViewport(label, width, height) {
  const profile = mkdtempSync(join(tmpdir(), 'muster-cdp-call-'));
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
    for (let i = 0; i < 60 && !target; i++) {
      await sleep(150);
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
        target = list.find((t) => t.type === 'page');
      } catch {}
    }
    if (!target) throw new Error('Chrome CDP target did not start');
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((r) => ws.addEventListener('open', r));

    let seq = 0;
    const inflight = new Map();
    const errs = [];
    let abortApi = false;
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && inflight.has(msg.id)) {
        inflight.get(msg.id)(msg);
        inflight.delete(msg.id);
      }
      if (msg.method === 'Runtime.exceptionThrown') errs.push(msg.params.exceptionDetails.text);
      if (msg.method === 'Page.javascriptDialogOpening') {
        errs.push('DIALOG:' + msg.params.message);
        ws.send(JSON.stringify({ id: ++seq, method: 'Page.handleJavaScriptDialog', params: { accept: false } }));
      }
      if (msg.method === 'Fetch.requestPaused') {
        const reqId = msg.params.requestId;
        if (abortApi) {
          ws.send(JSON.stringify({ id: ++seq, method: 'Fetch.failRequest', params: { requestId: reqId, errorReason: 'Failed' } }));
        } else {
          ws.send(JSON.stringify({ id: ++seq, method: 'Fetch.continueRequest', params: { requestId: reqId } }));
        }
      }
    });
    const cdp = (method, params = {}) => new Promise((res) => {
      const id = ++seq;
      inflight.set(id, res);
      ws.send(JSON.stringify({ id, method, params }));
    });
    const js = async (expr) => {
      const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.result && r.result.exceptionDetails) {
        throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300));
      }
      return r.result && r.result.result ? r.result.result.value : undefined;
    };
    const waitFor = async (expr, ms = 8000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (await js(expr)) return true;
        await sleep(50);
      }
      return Boolean(await js(expr));
    };

    await cdp('Page.enable');
    await cdp('Runtime.enable');
    await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 700 });

    // Sign in and open /call
    const code = app.store.human.signinCode('owner');
    await cdp('Page.navigate', { url: `${U}/signin?code=${encodeURIComponent(code)}` });
    await waitFor("Boolean(document.querySelector('form button[type=\"submit\"]'))");
    await js("document.querySelector('form button[type=\"submit\"]').click()");
    await waitFor("location.pathname === '/'");

    check(`${label}: initial feed`, (await feed()) === 200);
    await cdp('Page.navigate', { url: `${U}/call` });
    await waitFor("document.querySelectorAll('.ask-card').length >= 2 && document.querySelectorAll('.line-item').length === 40 && document.querySelectorAll('.canvas-card').length === 1");

    // Layout & canvas quarantine
    const layout = await js(`(() => {
      const over = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const sayTop = Math.round(document.getElementById('say-form').getBoundingClientRect().top);
      const canvas = document.getElementById('canvas-body');
      const linesEl = document.getElementById('call-lines');
      return {
        over, sayTop,
        firstCard: document.querySelector('.ask-card').dataset.askId,
        canvasLinks: canvas.querySelectorAll('a,button,form,input,img').length,
        hasTalkWords: document.body.textContent.includes('TALKWORDS_DROPPED'),
        linesAtBottom: (linesEl.scrollHeight - linesEl.clientHeight - linesEl.scrollTop) <= 24,
        maxLens: [
          document.getElementById('say-input').getAttribute('maxlength'),
          document.querySelector('.note-input').getAttribute('maxlength'),
          document.querySelector('.confirm-note').getAttribute('maxlength'),
        ],
      };
    })()`);
    check(`${label}: zero horizontal overflow`, layout.over === 0, JSON.stringify(layout));
    check(`${label}: pinned D6 first`, layout.firstCard === 'D6', layout.firstCard);
    check(`${label}: canvas quarantined (0 controls/imgs, no talk words)`, layout.canvasLinks === 0 && !layout.hasTalkWords);
    check(`${label}: zero maxlength attributes on inputs`, layout.maxLens.every((x) => x === null), JSON.stringify(layout.maxLens));
    check(`${label}: lines start scrolled to newest`, layout.linesAtBottom);
    if (width >= 1200) {
      check(`${label}: typing box visible in desktop viewport`, layout.sayTop < height, `sayTop=${layout.sayTop} height=${height}`);
    }

    // 1. Half-typed note + confirm reason + focus + cursor survive unrelated board write AND card reorder
    await js(`(() => {
      const c = document.querySelectorAll('.ask-card')[1];
      const note = c.querySelector('.note-input');
      note.value = 'half typed note';
      c.querySelector('.ask-opts button').click();
      const conf = c.querySelector('.confirm-note');
      conf.focus();
      conf.value = 'my reason';
      conf.setSelectionRange(3, 3);
    })()`);
    app.api(F, 'POST', '/api/tickets/T3/note', { text: 'unrelated board write' });
    await sleep(300);
    const afterWrite = await js(`(() => {
      const c = document.querySelectorAll('.ask-card')[1];
      const ae = document.activeElement;
      return {
        note: c.querySelector('.note-input').value,
        conf: c.querySelector('.confirm-note').value,
        open: !c.querySelector('.confirm-bar').hidden,
        focusCls: ae ? ae.className : '',
        sel: ae && typeof ae.selectionStart === 'number' ? [ae.selectionStart, ae.selectionEnd] : null,
      };
    })()`);
    check(`${label}: #1 unrelated board write keeps note, confirm-note, focus, cursor`,
      afterWrite.note === 'half typed note' && afterWrite.conf === 'my reason' && afterWrite.open && afterWrite.focusCls === 'confirm-note' && afterWrite.sel && afterWrite.sel[0] === 3,
      JSON.stringify(afterWrite));

    // Also pin a second card above it (triggers real DOM reorder of asksList!)
    await feed({ cards: ['D6', 'A1'] });
    await sleep(300);
    const afterReorder = await js(`(() => {
      const cards = [...document.querySelectorAll('.ask-card')];
      const hit = cards.find((c) => c.querySelector('.note-input').value === 'half typed note');
      const ae = document.activeElement;
      return {
        found: Boolean(hit),
        conf: hit ? hit.querySelector('.confirm-note').value : '',
        focusCls: ae ? ae.className : '',
        sel: ae && typeof ae.selectionStart === 'number' ? [ae.selectionStart, ae.selectionEnd] : null,
      };
    })()`);
    check(`${label}: #1 card reorder keeps note, confirm-note, focus, cursor`,
      afterReorder.found && afterReorder.conf === 'my reason' && afterReorder.focusCls === 'confirm-note' && afterReorder.sel && afterReorder.sel[0] === 3,
      JSON.stringify(afterReorder));

    // 4. Scroll positions in pending, show, and scrolled-up lines stay put across unchanged beat
    await js(`(() => {
      document.getElementById('call-pending').scrollTop = 500;
      document.querySelector('.show-text').scrollTop = 300;
      document.getElementById('call-lines').scrollTop = 120;
    })()`);
    const sc0 = await js(`[document.getElementById('call-pending').scrollTop, document.querySelector('.show-text').scrollTop, document.getElementById('call-lines').scrollTop]`);
    await feed({ cards: ['D6', 'A1'] });
    await sleep(300);
    const sc1 = await js(`[document.getElementById('call-pending').scrollTop, document.querySelector('.show-text').scrollTop, document.getElementById('call-lines').scrollTop]`);
    check(`${label}: #4 unchanged beat preserves pending, show, and lines scrollTop`,
      sc0[0] > 0 && sc0[1] > 0 && sc0[2] > 0 && sc0[0] === sc1[0] && sc0[1] === sc1[1] && sc0[2] === sc1[2],
      JSON.stringify({ sc0, sc1 }));

    // 2. Typing box moves 0 px when 2 new lines arrive; scrolled-up lines stay put, at-bottom lines follow newest
    const m0 = await js(`Math.round(document.getElementById('say-form').getBoundingClientRect().top)`);
    await feed({ cards: ['D6', 'A1'], lines: Array.from({ length: 42 }, (_, i) => ({ who: 'one', text: `Line ${i} ` + 'some spoken words here '.repeat(4) })) });
    await waitFor("document.querySelectorAll('.line-item').length === 42");
    const m1 = await js(`Math.round(document.getElementById('say-form').getBoundingClientRect().top)`);
    const scUp = await js(`document.getElementById('call-lines').scrollTop`);
    check(`${label}: #2 typing box moves 0 px on 2 new lines`, m1 - m0 === 0, `delta=${m1 - m0}`);
    check(`${label}: #2 scrolled-up lines box stays at reader position on new lines`, Math.abs(scUp - sc0[2]) <= 2, `before=${sc0[2]} after=${scUp}`);

    // Scroll to bottom -> adding 2 more lines auto-follows bottom
    await js(`(() => { const el = document.getElementById('call-lines'); el.scrollTop = el.scrollHeight; })()`);
    await feed({ cards: ['D6', 'A1'], lines: Array.from({ length: 44 }, (_, i) => ({ who: 'one', text: `Line ${i} ` + 'some spoken words here '.repeat(4) })) });
    await waitFor("document.querySelectorAll('.line-item').length === 44");
    const followed = await js(`(() => { const el = document.getElementById('call-lines'); return (el.scrollHeight - el.clientHeight - el.scrollTop) <= 24; })()`);
    check(`${label}: #2 lines box follows newest when at bottom`, followed);

    // 3. Pasting 30,500 chars keeps all 30,500 chars and server 413 shows plain banner without clearing box
    await js(`(() => {
      const box = document.getElementById('say-input');
      box.focus();
      box.value = '';
      document.execCommand('insertText', false, 'z'.repeat(30500));
    })()`);
    const pastedLen = await js(`document.getElementById('say-input').value.length`);
    check(`${label}: #3 paste 30,500 chars not cut by maxlength`, pastedLen === 30500, `len=${pastedLen}`);
    await js(`document.getElementById('say-send').click()`);
    await waitFor("document.getElementById('call-banner').textContent.includes('30000')");
    const after413Len = await js(`document.getElementById('say-input').value.length`);
    check(`${label}: #3 413 keeps full 30,500-char draft in box`, after413Len === 30500, `len=${after413Len}`);

    // 7. New ask pushing the last card past top 3 keeps that card + both drafts; pinning it back keeps both + Confirm bar
    const lastId = await js(`[...document.querySelectorAll('.ask-card')].at(-1).dataset.askId`);
    await js(`(() => {
      const c = document.querySelector('.ask-card[data-ask-id="${lastId}"]');
      c.querySelector('.note-input').value = 'typed on the last card';
      c.querySelector('.note-input').dispatchEvent(new Event('input'));
      c.querySelector('.ask-opts button').click();
      c.querySelector('.confirm-note').value = 'last card reason';
      c.querySelector('.confirm-note').dispatchEvent(new Event('input'));
    })()`);
    const pushedTid = app.api(F, 'POST', '/api/tickets', { title: 'push new ' + label, project: 'Ops', worker: 'w' }).body.ticket.id;
    app.api(W, 'POST', `/api/tickets/${pushedTid}/claim`, {});
    app.api(F, 'POST', `/api/tickets/${pushedTid}/ask`, { what: 'Newer ask ' + label + '?', why: 'y', options: ['Yes', 'No'], recommend: 'Yes', against: 'c' });
    await sleep(350);
    const afterPush = await js(`(() => {
      const c = document.querySelector('.ask-card[data-ask-id="${lastId}"]');
      return c ? { note: c.querySelector('.note-input').value, conf: c.querySelector('.confirm-note').value, open: !c.querySelector('.confirm-bar').hidden } : null;
    })()`);
    check(`${label}: #7 new ask pushing last card past top 3 keeps card and both drafts`,
      afterPush && afterPush.note === 'typed on the last card' && afterPush.conf === 'last card reason' && afterPush.open,
      JSON.stringify(afterPush));

    await feed({ cards: ['D6', lastId] });
    await sleep(300);
    const afterPinBack = await js(`(() => {
      const c = document.querySelector('.ask-card[data-ask-id="${lastId}"]');
      return c ? { pinned: c.classList.contains('pinned'), note: c.querySelector('.note-input').value, conf: c.querySelector('.confirm-note').value, open: !c.querySelector('.confirm-bar').hidden } : null;
    })()`);
    check(`${label}: #7 pinning card back keeps both drafts and Confirm bar`,
      afterPinBack && afterPinBack.pinned && afterPinBack.note === 'typed on the last card' && afterPinBack.conf === 'last card reason' && afterPinBack.open,
      JSON.stringify(afterPinBack));

    // Withdrawing an ask while user has a draft shows closed-draft card with text + Dismiss
    const wTid = app.api(F, 'POST', '/api/tickets', { title: 'withdraw ' + label, project: 'Ops', worker: 'w' }).body.ticket.id;
    app.api(W, 'POST', `/api/tickets/${wTid}/claim`, {});
    const wAskId = app.api(F, 'POST', `/api/tickets/${wTid}/ask`, { what: 'Will withdraw ' + label + '?', why: 'y', options: ['Yes', 'No'], recommend: 'Yes', against: 'c' }).body.ticket.approval.id;
    await waitFor(`Boolean(document.querySelector('.ask-card[data-ask-id="${wAskId}"]'))`);
    await js(`(() => {
      const c = document.querySelector('.ask-card[data-ask-id="${wAskId}"]');
      c.querySelector('.note-input').value = 'draft before withdraw';
      c.querySelector('.note-input').dispatchEvent(new Event('input'));
    })()`);
    app.api(F, 'POST', `/api/tickets/${wTid}/withdraw`, { approval: wAskId, reason: 'settled' });
    await waitFor(`Boolean(document.querySelector('.ask-card.closed-draft[data-ask-id="${wAskId}"]'))`);
    const closedTxt = await js(`document.querySelector('.ask-card.closed-draft[data-ask-id="${wAskId}"]').textContent`);
    check(`${label}: #7 withdrawn ask with draft stays copyable until dismissed`, closedTxt.includes('draft before withdraw') && closedTxt.includes('answered or withdrawn'));
    await js(`document.querySelector('.ask-card.closed-draft[data-ask-id="${wAskId}"] button').click()`);
    await waitFor(`!document.querySelector('.ask-card[data-ask-id="${wAskId}"]')`);

    // 8. Pending appearing and disappearing moves #say-form by 0 px
    const mkLines = (from, to) => Array.from({ length: to - from }, (_, i) => ({ who: 'one', text: `Line ${from + i} ` + 'words here '.repeat(4 + ((from + i) % 5) * 6) }));
    await feed({ cards: ['D6'], lines: mkLines(0, 80) });
    await waitFor("document.querySelectorAll('.line-item').length === 80");
    const sayWithPend = await js(`Math.round(document.getElementById('say-form').getBoundingClientRect().top)`);
    await feed({ cards: ['D6'], lines: mkLines(0, 80), pending: null });
    await waitFor("document.getElementById('call-pending').classList.contains('idle')");
    const sayNoPend = await js(`Math.round(document.getElementById('say-form').getBoundingClientRect().top)`);
    check(`${label}: #8 pending appearing/disappearing moves typing box 0 px`, sayWithPend === sayNoPend, `with=${sayWithPend} without=${sayNoPend}`);

    // 9. Past 80 lines, dropping 3 oldest keeps the exact first visible line in place
    await js(`document.getElementById('call-lines').scrollTop = 2000`);
    const firstVisExpr = `(() => {
      const b = document.getElementById('call-lines'), t = b.getBoundingClientRect().top;
      const x = [...b.querySelectorAll('.line-item')].find((e) => e.getBoundingClientRect().bottom > t + 1);
      return x ? x.querySelector('.line-text').textContent.slice(0, 8) : '';
    })()`;
    const vis0 = await js(firstVisExpr);
    await feed({ cards: ['D6'], lines: mkLines(3, 83), pending: null });
    await sleep(300);
    const vis1 = await js(firstVisExpr);
    check(`${label}: #9 past 80 lines, dropping oldest keeps reading line in place`, vis0 !== '' && vis0 === vis1, `before=${vis0} after=${vis1}`);

    // 10. Ordinary answers (plain and with reason) record on board and leave zero leftover closed-draft cards
    for (const reason of ['', 'plain reason']) {
      const aTid = app.api(F, 'POST', '/api/tickets', { title: 'ans ' + label + ' ' + (reason ? 'r' : 'p'), project: 'Ops', worker: 'w' }).body.ticket.id;
      app.api(W, 'POST', `/api/tickets/${aTid}/claim`, {});
      const aId = app.api(F, 'POST', `/api/tickets/${aTid}/ask`, { what: 'Answer me ' + label + '?', why: 'y', options: ['Yes', 'No'], recommend: 'Yes', against: 'c' }).body.ticket.approval.id;
      await waitFor(`Boolean(document.querySelector('.ask-card[data-ask-id="${aId}"]'))`);
      await js(`(() => {
        const c = document.querySelector('.ask-card[data-ask-id="${aId}"]');
        c.querySelector('.ask-opts button').click();
        if (${JSON.stringify(reason)}) {
          const cf = c.querySelector('.confirm-note');
          cf.value = ${JSON.stringify(reason)};
          cf.dispatchEvent(new Event('input'));
        }
        c.querySelector('.confirm-btns button').click();
      })()`);
      await waitFor(`!document.querySelector('.ask-card[data-ask-id="${aId}"]')`);
      const leftover = await js(`Boolean(document.querySelector('.ask-card.closed-draft[data-ask-id="${aId}"]'))`);
      const dec = [...app.S.tickets.values()].flatMap((t) => t.decisions).find((d) => d.approval === aId);
      check(`${label}: #10 ordinary answer (${reason ? 'with reason' : 'plain'}) recorded with no leftover card`,
        Boolean(dec) && dec.choice === 'Yes' && dec.note === reason && !leftover,
        JSON.stringify({ dec: dec ? [dec.choice, dec.note] : null, leftover }));
    }

    // 11. Dropped line during answer and say keeps text, re-enables buttons, and retry succeeds
    const dTid = app.api(F, 'POST', '/api/tickets', { title: 'drop ' + label, project: 'Ops', worker: 'w' }).body.ticket.id;
    app.api(W, 'POST', `/api/tickets/${dTid}/claim`, {});
    const dId = app.api(F, 'POST', `/api/tickets/${dTid}/ask`, { what: 'Drop test ' + label + '?', why: 'y', options: ['Yes', 'No'], recommend: 'Yes', against: 'c' }).body.ticket.approval.id;
    await waitFor(`Boolean(document.querySelector('.ask-card[data-ask-id="${dId}"]'))`);
    await js(`(() => {
      const c = document.querySelector('.ask-card[data-ask-id="${dId}"]');
      c.querySelector('.ask-opts button').click();
      const cf = c.querySelector('.confirm-note');
      cf.value = 'kept reason';
      cf.dispatchEvent(new Event('input'));
    })()`);
    await cdp('Fetch.enable', { patterns: [{ urlPattern: `${U}/api/*` }] });
    abortApi = true;
    await js(`document.querySelector('.ask-card[data-ask-id="${dId}"] .confirm-btns button').click()`);
    await waitFor(`document.querySelector('.ask-card[data-ask-id="${dId}"] .status-msg').textContent.includes('did not answer')`);
    const dropDec = await js(`(() => {
      const c = document.querySelector('.ask-card[data-ask-id="${dId}"]');
      return {
        msg: c.querySelector('.status-msg').textContent,
        reason: c.querySelector('.confirm-note').value,
        enabled: !c.querySelector('.confirm-btns button').disabled,
      };
    })()`);
    check(`${label}: #11 dropped line on answer keeps reason and re-enables Confirm`,
      dropDec.msg.includes('did not answer') && dropDec.reason === 'kept reason' && dropDec.enabled,
      JSON.stringify(dropDec));

    await js(`(() => { document.getElementById('say-input').value = 'words offline'; document.getElementById('say-send').click(); })()`);
    await waitFor("document.getElementById('call-banner').textContent.includes('did not answer')");
    const dropSay = await js(`({
      banner: document.getElementById('call-banner').textContent,
      box: document.getElementById('say-input').value,
      enabled: !document.getElementById('say-send').disabled,
    })`);
    check(`${label}: #11 dropped line on say keeps draft and re-enables Send`,
      dropSay.banner.includes('did not answer') && dropSay.box === 'words offline' && dropSay.enabled,
      JSON.stringify(dropSay));

    abortApi = false;
    await cdp('Fetch.disable');
    await js(`document.querySelector('.ask-card[data-ask-id="${dId}"] .confirm-btns button').click()`);
    await waitFor(`!document.querySelector('.ask-card[data-ask-id="${dId}"]')`);
    const retryDec = [...app.S.tickets.values()].flatMap((t) => t.decisions).find((d) => d.approval === dId);
    check(`${label}: #11 retry after line returns succeeds with kept reason`, Boolean(retryDec) && retryDec.note === 'kept reason');

    // 6. pagehide pauses SSE, pageshow reconnects cleanly
    await js(`window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))`);
    const pausedLabel = await js(`document.getElementById('call-live').textContent`);
    await js(`window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))`);
    const reconnected = await waitFor("document.getElementById('call-live').textContent === 'Live'");
    check(`${label}: #6 pagehide pauses and pageshow reconnects`, pausedLabel === 'Paused' && reconnected, `paused=${pausedLabel} reconnected=${reconnected}`);

    // 5. Sign out wipes status, seats, draft input, and all call text
    await js(`document.getElementById('say-input').value = 'unsent secret draft'`);
    await js(`document.getElementById('btn-signout').click()`);
    await waitFor("document.getElementById('call-live').textContent === 'Signed out'");
    const afterOut = await js(`({
      status: document.getElementById('call-status').textContent,
      seats: document.getElementById('call-seats').textContent,
      box: document.getElementById('say-input').value,
      boxDisabled: document.getElementById('say-input').disabled,
      words: /Line \\d|para \\d|half typed|unsent secret/.test(document.body.textContent),
    })`);
    check(`${label}: #5 Sign out wipes status, seats, draft, and all call words`,
      afterOut.status === 'Signed out.' && afterOut.seats === '' && afterOut.box === '' && afterOut.boxDisabled && !afterOut.words,
      JSON.stringify(afterOut));

    check(`${label}: zero runtime/dialog errors`, errs.length === 0, JSON.stringify(errs));
  } finally {
    try { if (ws) ws.close(); } catch {}
    try { chrome.kill(); } catch {}
    await sleep(150);
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
  }
}

try {
  await runViewport('phone', 390, 844);
  await runViewport('desk', 1926, 1069);
} finally {
  await srv.close();
  await new Promise((r) => cv.close(r));
  rmSync(work, { recursive: true, force: true });
}
console.log(failures === 0 ? 'ALL BROWSER CHECKS PASSED' : `${failures} BROWSER CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
