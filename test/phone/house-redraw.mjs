/* redraw.mjs: the house section in a real phone-width Chrome, across a live redraw. A board is served from a
 * throwaway database on loopback; the human signs in by the one-time link; two folds are opened; then seats write,
 * which adds a NEW fold above them; the page redraws itself; and the folds that were open must still be open, and
 * the new one closed. argv: the muster tree, a new empty work dir, a dir for pictures. Prints ok/FAIL lines. */
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [tree, work, shots] = process.argv.slice(2);
mkdirSync(work, { recursive: true }); mkdirSync(shots, { recursive: true });
const { makeServer } = await import(pathToFileURL(join(tree, 'src', 'server.mjs')).href);
const PORT = 18169;
const s = makeServer({ db: join(work, 'board.db'), port: PORT, bind: '127.0.0.1', publicUrl: `http://127.0.0.1:${PORT}`, tickSeconds: 1 }, { log: () => {} });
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
const link = `http://127.0.0.1:${PORT}/signin?code=${app.store.human.signinCode('michael')}`;

const CDP = 9353;
const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', ['--headless=new', '--disable-gpu', `--remote-debugging-port=${CDP}`,
  `--user-data-dir=${mkdtempSync(join(tmpdir(), 'muster-cdp-'))}`, '--window-size=390,900', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target = null;
for (let i = 0; i < 40 && !target; i++) { await sleep(250); try { target = (await (await fetch(`http://127.0.0.1:${CDP}/json`)).json()).find((t) => t.type === 'page'); } catch { /* not up yet */ } }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let seq = 0; const waiting = new Map(); const errors = [];
ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (d.id && waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id); } if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.text); });
const cdp = (method, params = {}) => new Promise((res) => { const id = ++seq; waiting.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
const js = async (expr) => { const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300)); return r.result.result.value; };
const shot = async (name) => { const r = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }); writeFileSync(join(shots, name + '.png'), Buffer.from(r.result.data, 'base64')); };
let bad = 0;
const check = (name, pass, detail = '') => { if (!pass) bad += 1; console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`); };
const folds = () => js(`JSON.stringify([...document.querySelectorAll('main details')].map((d) => [d.dataset.k || '', d.querySelector('summary').textContent.trim(), d.open]))`);

await cdp('Page.enable'); await cdp('Runtime.enable');
await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp('Page.navigate', { url: link }); await sleep(700);
await js("document.querySelector('form').submit()"); await sleep(1000);
check('signed in on the short list', await js('location.pathname') === '/', await js("document.querySelector('h1').textContent"));
check('no horizontal scroll at 390 px', await js('document.documentElement.scrollWidth <= window.innerWidth'));
const before = JSON.parse(await folds());
check('two folds before, both named: in work and the to-dos', before.length === 2 && before[0][0] === 'house-work' && before[1][0] === 'todo-more', JSON.stringify(before));
check('parked work is all on the page, unfolded', await js(`[...document.querySelectorAll('main section')].filter((s) => /^Parked \\(5\\)/.test((s.querySelector('h2') || {}).textContent || '')).map((s) => s.querySelectorAll('li').length + ':' + s.querySelectorAll('details').length).join()`) === '5:0');
check('the top of the page points to his chores', await js("(document.querySelector('a[href=\"#todo\"]') || {}).textContent") === '5 to do, when you can' && await js("!!document.getElementById('todo')"));
const order = await js(`JSON.stringify([...document.querySelectorAll('main h2')].map((h) => h.textContent.trim()))`);
check('the house is above the to-dos', JSON.parse(order).indexOf('Everything else') >= 0 && JSON.parse(order).indexOf('Everything else') < JSON.parse(order).findIndex((t) => t.startsWith('Yours to do')), order);
const small = await js("[...document.querySelectorAll('main summary, main a')].filter((e) => e.offsetParent && e.getBoundingClientRect().height < 24).map((e) => e.tagName + ':' + e.textContent.trim().slice(0, 20)).join('|')");
check('fold summaries and links are tall enough to tap', !/SUMMARY/.test(small), small);
await js("document.querySelectorAll('main details').forEach((d) => { d.open = true; })"); await sleep(200);
await shot('before');
// seats write: four tickets nobody has begun make a NEW fold (house-queued), between the two that are open
for (let i = 0; i < 4; i++) open('late ' + i, 'bob');
// and a question for him arrives with a long why: a card at the very top, with a fold of its own
ok(app.api(as('ann'), 'POST', `/api/tickets/${work5[0]}/ask`, { what: 'ship it?', why: 'because '.repeat(60), options: ['Yes', 'No'] }));
ok(app.api(as('lead'), 'POST', `/api/tickets/${work5[0]}/promote`, { approval: 'A6', to: 'human', recommend: 'Yes', against: 'it cannot be undone' }));
let after = null;
for (let i = 0; i < 40; i++) { await sleep(500); after = JSON.parse(await folds()); if (after.length === 4) break; }
check('the page redrew itself and shows the two new folds', after.length === 4 && after[0][0] === 'why-A6' && after[1][0] === 'house-work' && after[2][0] === 'house-queued', JSON.stringify(after));
check('the new card\'s own fold is closed', after[0][2] === false, JSON.stringify(after));
const byKey = Object.fromEntries(after.map((f) => [f[0] || f[1], f[2]]));
check('the new fold is closed', byKey['house-queued'] === false, JSON.stringify(after));
check('the in-work fold he opened is still open', byKey['house-work'] === true, JSON.stringify(after));
check('the to-do fold he opened is still open', byKey['todo-more'] === true, JSON.stringify(after));
check('no script error on the page', errors.length === 0, errors.join(' | '));
await shot('after');
ws.close(); chrome.kill(); await s.close();
console.log(bad ? `FAILED ${bad}` : 'all ok');
process.exit(bad ? 1 : 0);
