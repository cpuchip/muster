/* answer-keeps-place.mjs (T251): the card he is reading stays where it is when another card leaves the page.
 * Michael: "When answering a question and the card disappears after 5s the whole board scroll shifts up out from
 * under me as I am looking at the next question to answer." A board is served from a throwaway database on loopback,
 * five asks reach him, and a phone-width headless Chrome signs in. Two cases:
 *   1. he answers the first card, scrolls the second to the top of the screen while the 5 s count runs, and the
 *      page reloads when the answer is sent;
 *   2. a card above the one he reads leaves because a seat takes its ask back, and the live page redraws itself.
 * Each time the card he was reading must be within 4 px of where it was. argv: the muster tree, a new empty work
 * dir, a dir for pictures. Prints ok/FAIL lines; not part of npm test (it needs Chrome on the host). */
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [tree, work, shots] = process.argv.slice(2);
mkdirSync(work, { recursive: true }); mkdirSync(shots, { recursive: true });
const { makeServer } = await import(pathToFileURL(join(tree, 'src', 'server.mjs')).href);
const PORT = 18171;
const s = makeServer({ db: join(work, 'board.db'), port: PORT, bind: '127.0.0.1', publicUrl: `http://127.0.0.1:${PORT}`, tickSeconds: 1 }, { log: () => {} });
await s.listen();
const app = s.app;
const H = { name: 'michael', role: 'human' };
const tok = {};
for (const [n, r] of [['lead', 'foreman'], ['ann', 'seat']]) tok[n] = app.store.tokens.mint(n, r, Date.now());
const as = (n) => app.store.tokens.verify(tok[n]);
const ok = (r) => { if (r.status !== 200) throw new Error(JSON.stringify(r.body)); return r.body; };
ok(app.api(H, 'POST', '/api/projects', { name: 'alpha', lead: null }));
const asks = [];
for (let i = 0; i < 5; i++) {
  const id = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'question ' + i, project: 'alpha', worker: 'ann' })).ticket.id;
  ok(app.api(as('ann'), 'POST', `/api/tickets/${id}/claim`));
  const a = ok(app.api(as('ann'), 'POST', `/api/tickets/${id}/ask`, { what: 'pick one for ' + id + '?', why: 'a reason that takes some room. '.repeat(12), options: ['Yes', 'No'] }));
  const aid = a.ticket.approval.id;
  ok(app.api(as('lead'), 'POST', `/api/tickets/${id}/promote`, { approval: aid, to: 'human', recommend: 'Yes', against: 'it costs a little' }));
  asks.push({ ticket: id, ask: aid });
}
// a ticket with two open asks, for the ticket page reached by an ask's own link (/t/T#A)
const tq = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'two questions', project: 'alpha', worker: 'ann' })).ticket.id;
ok(app.api(as('ann'), 'POST', `/api/tickets/${tq}/claim`));
const qs = [];
for (let i = 0; i < 2; i++) {
  const b = ok(app.api(as('ann'), 'POST', `/api/tickets/${tq}/ask`, { what: 'ticket question ' + i + '?', why: 'more reason here. '.repeat(20), options: ['Yes', 'No'] }));
  const ids = (b.ticket.asks || [b.ticket.approval]).map((x) => x.id); const q = ids[ids.length - 1]; qs.push(q);
  ok(app.api(as('lead'), 'POST', `/api/tickets/${tq}/promote`, { approval: q, to: 'human', recommend: 'Yes', against: 'small' }));
}
// three chores in his to-do section (section#todo, a wrapper with an id), tall enough that its top leaves the screen
const todo = [];
for (let i = 0; i < 3; i++) {
  const id = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'chore ' + i, project: 'alpha', worker: 'ann' })).ticket.id;
  ok(app.api(as('ann'), 'POST', `/api/tickets/${id}/claim`));
  const b = ok(app.api(as('ann'), 'POST', `/api/tickets/${id}/ask`, { what: 'press key ' + i, why: 'a chore that takes some words. '.repeat(14), options: ['Done', 'Not doing this'], action: true }));
  ok(app.api(as('lead'), 'POST', `/api/tickets/${id}/promote`, { approval: b.ticket.approval.id, to: 'human' })); todo.push(b.ticket.approval.id);
}
const link = `http://127.0.0.1:${PORT}/signin?code=${app.store.human.signinCode('michael')}`;

const CDP = 9355;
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
const shot = async (name) => { const r = await cdp('Page.captureScreenshot', { format: 'png' }); writeFileSync(join(shots, name + '.png'), Buffer.from(r.result.data, 'base64')); };
let bad = 0;
const check = (name, pass, detail = '') => { if (!pass) bad += 1; console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`); };
const top = (aid) => js(`(() => { const e = document.getElementById(${JSON.stringify(aid)}); return e ? Math.round(e.getBoundingClientRect().top) : null })()`);
const cards = () => js(`[...document.querySelectorAll('main article.card[data-kind=approval]')].map((e) => e.id).join(',')`);
// put a card at 120 px from the top of the screen, the way his thumb leaves it
const place = (aid) => js(`(() => { const e = document.getElementById(${JSON.stringify(aid)}); scrollBy(0, e.getBoundingClientRect().top - 120); return Math.round(scrollY) })()`);

await cdp('Page.enable'); await cdp('Runtime.enable');
await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await cdp('Page.navigate', { url: link }); await sleep(700);
await js("document.querySelector('form').submit()"); await sleep(1000);
check('signed in on the short list', await js('location.pathname') === '/');
check('at least three cards for him (the list shows a few at a time)', (await cards()).split(',').length >= 3, await cards());

// case 1: he answers the first card, then reads the second while the count runs
const [a0, a1, a2, a3] = asks.map((x) => x.ask);
await js(`document.getElementById(${JSON.stringify(a0)}).querySelector('[data-pick]').click()`);
await sleep(300);
const y1 = await place(a1); await sleep(200);
const before1 = await top(a1);
check('case 1: the first card is above the screen when the count runs out', y1 > 0, 'scrollY ' + y1);
await shot('1-before');
let gone = false;
for (let i = 0; i < 40 && !gone; i++) { await sleep(250); try { gone = !(await cards()).split(',').includes(a0); } catch { /* the page is loading */ } }
await sleep(800);
check('case 1: the answered card left the page', gone, await cards());
const after1 = await top(a1);
check('case 1: the card he was reading stayed put', after1 !== null && Math.abs(after1 - before1) <= 4, `before ${before1} px, after ${after1} px`);
await shot('1-after');

// case 2: a seat takes back the ask on the card above the one he reads, and the live page redraws
await place(a3); await sleep(300);
const before2 = await top(a3);
ok(app.api(as('ann'), 'POST', `/api/tickets/${asks[2].ticket}/withdraw`, { approval: a2, reason: 'not needed after all' }));
let left = false;
for (let i = 0; i < 40 && !left; i++) { await sleep(250); left = !(await cards()).split(',').includes(a2); }
await sleep(300);
check('case 2: the withdrawn card left the page without a reload', left, await cards());
const after2 = await top(a3);
check('case 2: the card he was reading stayed put', after2 !== null && Math.abs(after2 - before2) <= 4, `before ${before2} px, after ${after2} px`);
await shot('2-after');

// case 4: his to-do section; he does the first chore and reads the third; the section's own top stays put, the card must too
await js(`document.getElementById(${JSON.stringify(todo[0])}).querySelector('[data-pick]').click()`); await sleep(300);
await place(todo[2]); await sleep(200);
const before4 = await top(todo[2]);
check('case 4: the to-do section starts above the screen', await js("Math.round(document.getElementById('todo').getBoundingClientRect().top)") < 0);
let gone4 = false; for (let i = 0; i < 40 && !gone4; i++) { await sleep(250); try { gone4 = !(await js(`!!document.getElementById(${JSON.stringify(todo[0])})`)); } catch { /* loading */ } }
await sleep(800);
const after4 = await top(todo[2]);
check('case 4: the chore he was reading stayed put', gone4 && after4 !== null && Math.abs(after4 - before4) <= 4, `before ${before4} px, after ${after4} px`);

// case 5: the ticket page reached by the first ask's link; he answers it and reads the second ask
await cdp('Page.navigate', { url: `http://127.0.0.1:${PORT}/t/${tq}#${qs[0]}` }); await sleep(1200);
await js(`document.getElementById(${JSON.stringify(qs[0])}).querySelector('[data-pick]').click()`); await sleep(300);
await place(qs[1]); await sleep(200);
const before5 = await top(qs[1]);
let gone5 = false; for (let i = 0; i < 40 && !gone5; i++) { await sleep(250); try { gone5 = await js(`(() => { const e = document.getElementById(${JSON.stringify(qs[0])}); return !e || e.tagName !== 'ARTICLE' })()`); } catch { /* loading */ } }
await sleep(800);
const after5 = await top(qs[1]);
check('case 5: the answered ask card left the ticket page', gone5);
check('case 5: the second ask stayed put', after5 !== null && Math.abs(after5 - before5) <= 4, `before ${before5} px, after ${after5} px, hash "${await js('location.hash')}"`);
await cdp('Page.navigate', { url: `http://127.0.0.1:${PORT}/` }); await sleep(1200);

// case 3: a plain reload (his own, nothing sent) still comes back where it was, as a browser does on its own
const y3 = await js('(() => { scrollTo(0, 600); return Math.round(scrollY) })()'); await sleep(200);
await js('location.reload()'); await sleep(2500);
const after3 = await js('Math.round(scrollY)');
check('case 3: a plain reload keeps the scroll', Math.abs(after3 - y3) <= 4, `before ${y3}, after ${after3}`);

check('no script error on the page', errors.length === 0, errors.join(' | '));
ws.close(); chrome.kill(); await s.close();
console.log(bad ? `FAILED ${bad}` : 'all ok');
process.exit(bad ? 1 : 0);
