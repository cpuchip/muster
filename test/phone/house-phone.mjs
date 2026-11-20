/* house-phone.mjs: the house section of his page on a real Android Chrome (emulator), with touches sent by the
 * system. It serves a throwaway board itself on 127.0.0.1:18153, signs him in, and then: a finger on the "to do"
 * line at the top, a finger on each fold, a finger on a ticket's name; seats write so that new folds and a new
 * card arrive; the page redraws itself; and the folds his finger opened must still be open, the new ones closed.
 * argv: the muster tree, a new empty work dir, a dir for pictures. Prints ok/FAIL lines.
 * Needs the emulator up with Chrome started (see README); it sets adb reverse and adb forward itself. */
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [tree, work, shots] = process.argv.slice(2);
mkdirSync(work, { recursive: true }); mkdirSync(shots, { recursive: true });
const DEV = process.env.MUSTER_EMU || 'emulator-5584';
const ADB = process.env.LOCALAPPDATA + '/Android/Sdk/platform-tools/adb.exe';
const adb = (...a) => execFileSync(ADB, ['-s', DEV, ...a], { encoding: 'utf8' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 18153; const BASE = `http://127.0.0.1:${PORT}`;

const { makeServer } = await import(pathToFileURL(join(tree, 'src', 'server.mjs')).href);
const s = makeServer({ db: join(work, 'board.db'), port: PORT, bind: '127.0.0.1', publicUrl: BASE, tickSeconds: 1 }, { log: () => {} });
await s.listen();
const app = s.app;
const H = { name: 'michael', role: 'human' };
const tok = {};
for (const [n, r] of [['lead', 'foreman'], ['ann', 'seat'], ['bob', 'seat'], ['cat', 'seat']]) tok[n] = app.store.tokens.mint(n, r, Date.now());
const as = (n) => app.store.tokens.verify(tok[n]);
const ok = (r) => { if (r.status !== 200) throw new Error(JSON.stringify(r.body)); return r.body; };
ok(app.api(H, 'POST', '/api/projects', { name: 'alpha', lead: null }));
const open = (title, worker, extra = {}) => ok(app.api(as('lead'), 'POST', '/api/tickets', { title, project: 'alpha', worker, ...extra })).ticket.id;
// eight in work (six show, two fold), five parked (all shown: parked work never folds), five to-dos (three show, two fold)
const work5 = []; for (let i = 0; i < 8; i++) { const id = open('in work ' + i, 'ann'); ok(app.api(as('ann'), 'POST', `/api/tickets/${id}/claim`)); ok(app.api(as('ann'), 'POST', `/api/tickets/${id}/note`, { text: 'line for ' + id })); work5.push(id); }
for (let i = 0; i < 5; i++) { const id = open('parked ' + i, 'bob'); ok(app.api(as('bob'), 'POST', `/api/tickets/${id}/claim`)); ok(app.api(as('bob'), 'POST', `/api/tickets/${id}/block`, { reason: 'waits for part ' + i })); }
for (let i = 0; i < 5; i++) { const id = open('to do ' + i, 'cat'); ok(app.api(as('cat'), 'POST', `/api/tickets/${id}/claim`)); const a = ok(app.api(as('cat'), 'POST', `/api/tickets/${id}/ask`, { what: 'press key ' + i, options: ['Done', 'Not doing this'], action: true })); ok(app.api(as('lead'), 'POST', `/api/tickets/${id}/promote`, { approval: a.ticket.approval.id, to: 'human' })); }
const link = `${BASE}/signin?code=${app.store.human.signinCode('michael')}`;

adb('reverse', `tcp:${PORT}`, `tcp:${PORT}`);
adb('forward', 'tcp:9333', 'localabstract:chrome_devtools_remote');
let target = null;
for (let i = 0; i < 40 && !target; i++) { try { target = (await (await fetch('http://127.0.0.1:9333/json')).json()).find((t) => t.type === 'page'); } catch { /* Chrome not up yet */ } if (!target) await sleep(500); }
if (!target) { console.log('no Chrome tab answers on 9333; is Chrome started on the emulator?'); await s.close(); process.exit(2); }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let seq = 0; const waiting = new Map(); const errors = [];
ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (d.id && waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id); } if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.text + ' ' + ((d.params.exceptionDetails.exception || {}).description || '').slice(0, 160)); });
const cdp = (method, params = {}) => new Promise((res) => { const id = ++seq; waiting.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
const js = async (expr) => { const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300)); return r.result.result.value; };
const go = async (url) => { await cdp('Page.navigate', { url }); await sleep(1800); };
const shot = async (name) => { const r = await cdp('Page.captureScreenshot', { format: 'png' }); writeFileSync(join(shots, name + '.png'), Buffer.from(r.result.data, 'base64')); };
let bad = 0;
const check = (name, pass, detail = '') => { if (!pass) bad += 1; console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`); };
const folds = async () => JSON.parse(await js(`JSON.stringify([...document.querySelectorAll('main details')].map((d) => [d.dataset.k || '', d.querySelector('summary').textContent.trim(), d.open]))`));

await cdp('Page.enable'); await cdp('Runtime.enable');
await go(link); await js("document.querySelector('form') && document.querySelector('form').submit()"); await sleep(1800);
if (await js('location.pathname') !== '/') await go(BASE + '/');
console.log('ua: ' + await js('navigator.userAgent'));
console.log('screen: ' + await js("JSON.stringify({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio })"));
check('signed in on the short list', await js('location.pathname') === '/' && await js("!!document.querySelector('main h1')"), await js("(document.querySelector('h1') || {}).textContent || document.title"));
check('the page is no wider than the screen', await js('document.documentElement.scrollWidth <= innerWidth'), await js("JSON.stringify({ page: document.documentElement.scrollWidth, screen: innerWidth })"));
const before = await folds();
check('two folds before, both named: in work and the to-dos', before.length === 2 && before[0][0] === 'house-work' && before[1][0] === 'todo-more' && !before[0][2] && !before[1][2], JSON.stringify(before));
check('parked work is all on the page, unfolded', await js(`[...document.querySelectorAll('main section')].filter((s) => /^Parked \\(5\\)/.test((s.querySelector('h2') || {}).textContent || '')).map((s) => s.querySelectorAll('li').length + ':' + s.querySelectorAll('details').length).join()`) === '5:0');
const heads = JSON.parse(await js(`JSON.stringify([...document.querySelectorAll('main h2')].map((h) => h.textContent.trim()))`));
check('the house is above the to-dos', heads.indexOf('Everything else') >= 0 && heads.indexOf('Everything else') < heads.findIndex((t) => t.startsWith('Yours to do')), JSON.stringify(heads));
await shot('1-top');

// where CSS pixels sit on the screen: one probe touch, swallowed. It is learned again after every load.
const learn = async () => {
  await js(`(() => { window.__p = null; const f = (e) => { if (!window.__p) window.__p = { x: e.touches[0].clientX, y: e.touches[0].clientY }; e.preventDefault(); };
    document.addEventListener('touchstart', f, { capture: true, passive: false }); window.__off = () => document.removeEventListener('touchstart', f, { capture: true }); return true; })()`);
  const size = adb('shell', 'wm', 'size').match(/(\d+)x(\d+)/).slice(1).map(Number);
  const PX = Math.round(size[0] / 2), PY = Math.round(size[1] * 0.3);
  let p = null;
  for (let i = 0; i < 4 && !p; i += 1) { adb('shell', 'input', 'tap', String(PX), String(PY)); await sleep(900); p = JSON.parse(await js('JSON.stringify(window.__p)')); }
  if (!p) { console.log('the probe touch did not reach the page'); await s.close(); process.exit(2); }
  await js('window.__off(); true');
  const dpr = await js('devicePixelRatio');
  return { dpr, offX: PX - p.x * dpr, offY: PY - p.y * dpr };
};
let at = await learn();
// a finger on the middle of an element, after bringing it to the middle of the screen
const finger = async (expr) => {
  await js(`${expr}.scrollIntoView({ block: 'center' })`); await sleep(500);
  const g = JSON.parse(await js(`(() => { const b = ${expr}.getBoundingClientRect(); return JSON.stringify({ x: b.left + b.width / 2, y: b.top + b.height / 2, w: b.width, h: b.height }); })()`));
  const vv = JSON.parse(await js('JSON.stringify({ x: visualViewport.offsetLeft, y: visualViewport.offsetTop })'));
  adb('shell', 'input', 'tap', String(Math.round((g.x - vv.x) * at.dpr + at.offX)), String(Math.round((g.y - vv.y) * at.dpr + at.offY)));
  await sleep(900);
  return g;
};

// 1. a finger on the line at the top takes him down to his to-dos
const TODO = `document.querySelector('a[href="#todo"]')`;
check('the top of the page points to his chores', await js(`(${TODO} || {}).textContent`) === '5 to do, when you can');
const tg = await finger(TODO);
const landed = JSON.parse(await js(`JSON.stringify({ hash: location.hash, top: Math.round(document.getElementById('todo').getBoundingClientRect().top), h: innerHeight })`));
check('a finger on it lands on the to-dos, in view', landed.hash === '#todo' && landed.top >= 0 && landed.top < landed.h, JSON.stringify(landed) + ' link ' + Math.round(tg.w) + 'x' + Math.round(tg.h));
await shot('2-landed-on-todo');

// 2. a finger on each fold opens it
const SUM = (k) => `document.querySelector('main details[data-k="${k}"] > summary')`;
const pg = await finger(SUM('house-work'));
check('a finger on the in-work fold opens it', (await folds()).find((f) => f[0] === 'house-work')[2] === true, 'summary ' + Math.round(pg.w) + 'x' + Math.round(pg.h));
const dg = await finger(SUM('todo-more'));
check('a finger on the to-do fold opens it', (await folds()).find((f) => f[0] === 'todo-more')[2] === true, 'summary ' + Math.round(dg.w) + 'x' + Math.round(dg.h));
check('both summaries are at least 24 px tall', pg.h >= 24 && dg.h >= 24, pg.h + ' ' + dg.h);
check('still no wider than the screen with the folds open', await js('document.documentElement.scrollWidth <= innerWidth'));
await js(SUM('house-work') + ".scrollIntoView({ block: 'center' })"); await sleep(400);
await shot('3-folds-open');
const yBefore = await js('Math.round(scrollY)');

// 3. seats write: four tickets nobody has begun make a NEW fold (house-queued) between the two his finger opened; a question for him arrives with a long why
for (let i = 0; i < 4; i++) open('late ' + i, 'bob');
const q = ok(app.api(as('ann'), 'POST', `/api/tickets/${work5[0]}/ask`, { what: 'ship it?', why: 'because '.repeat(60), options: ['Yes', 'No'] })).ticket.approval.id;
ok(app.api(as('lead'), 'POST', `/api/tickets/${work5[0]}/promote`, { approval: q, to: 'human', recommend: 'Yes', against: 'it cannot be undone' }));
let after = [];
for (let i = 0; i < 40; i++) { await sleep(500); after = await folds(); if (after.length === 4) break; }
check('the page redrew itself and shows the two new folds', after.length === 4 && after[0][0] === 'why-' + q && after[1][0] === 'house-work' && after[2][0] === 'house-queued', JSON.stringify(after));
const byKey = Object.fromEntries(after.map((f) => [f[0] || f[1], f[2]]));
check("the new card's own fold is closed", byKey['why-' + q] === false);
check('the new house fold is closed', byKey['house-queued'] === false);
check('the in-work fold his finger opened is still open', byKey['house-work'] === true);
check('the to-do fold his finger opened is still open', byKey['todo-more'] === true);
console.log('scroll before and after the redraw: ' + yBefore + ' -> ' + await js('Math.round(scrollY)') + ' (a new card above pushes the page down; printed, not judged)');
check('no wider than the screen after the redraw', await js('document.documentElement.scrollWidth <= innerWidth'));
await shot('4-after-redraw');

// 4. a finger on the new fold opens it, and a finger on a ticket's name in the house opens that ticket
const wg = await finger(SUM('house-queued'));
check('a finger on the new fold opens it', (await folds()).find((f) => f[0] === 'house-queued')[2] === true, 'summary ' + Math.round(wg.w) + 'x' + Math.round(wg.h));
const ROW = `[...document.querySelectorAll('main a')].find((a) => /^\\/t\\//.test(a.getAttribute('href') || '') && a.closest('section') && /In work now/.test((a.closest('section').querySelector('h2, h3') || {}).textContent || ''))`;
const rowHref = await js(`(${ROW} || { getAttribute: () => '' }).getAttribute('href')`);
if (!rowHref) { check('a ticket link was found in "In work now"', false, await js("JSON.stringify([...document.querySelectorAll('main section')].map((s) => (s.querySelector('h2, h3') || {}).textContent).slice(0, 12))")); } else {
  const rg = await finger(ROW); await sleep(1200);
  check('a finger on a ticket in the house opens that ticket', await js('location.pathname') === rowHref, (await js('location.pathname')) + ' wanted ' + rowHref + ' link ' + Math.round(rg.w) + 'x' + Math.round(rg.h));
  check('the ticket page is no wider than the screen', await js('document.documentElement.scrollWidth <= innerWidth'));
  await shot('5-ticket');
}
check('no script error on any page', errors.length === 0, errors.join(' | '));
ws.close(); await s.close();
console.log(bad ? `FAILED ${bad}` : 'all ok');
process.exit(bad ? 1 : 0);
