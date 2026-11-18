/* grow-and-redraw.mjs: the text boxes on a real Android Chrome (emulator), with OS-level touches from adb. It
 * prints what it sees and judges nothing, so the same run can be read against an older tree and the current one.
 * The boxes had a corner to drag for a day (T38); he took it off (T44), so this run covers what is left:
 * a box grows as he writes, the page never redraws under his text, and a finger on a box's corner is a plain scroll.
 * argv: sign-in link, ann's token file. Needs adb reverse for 18153 and adb forward tcp:9333 to Chrome. */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const [link, annFile] = process.argv.slice(2);
const ADB = process.env.LOCALAPPDATA + '/Android/Sdk/platform-tools/adb.exe';
const adb = (...a) => execFileSync(ADB, ['-s', 'emulator-5584', ...a], { encoding: 'utf8' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BASE = 'http://127.0.0.1:18153';
const ann = readFileSync(annFile, 'utf8').trim();
const note = (text) => fetch(BASE + '/api/tickets/T1/note', { method: 'POST', headers: { Authorization: 'Bearer ' + ann, 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) }).then((r) => r.status);
const tabs = await (await fetch('http://127.0.0.1:9333/json')).json();
const ws = new WebSocket(tabs.find((t) => t.type === 'page').webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let seq = 0; const waiting = new Map(); const errors = [];
ws.addEventListener('message', (m) => {
  const d = JSON.parse(m.data);
  if (d.id && waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id); }
  if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.text + ' ' + (d.params.exceptionDetails.exception?.description || '').slice(0, 160));
});
const cdp = (method, params = {}) => new Promise((res) => { const id = ++seq; waiting.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
const js = async (expr) => { const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.text + ' in ' + expr.slice(0, 90)); return r.result.result.value; };
const go = async (url) => { await cdp('Page.navigate', { url }); await sleep(1500); };
await cdp('Page.enable'); await cdp('Runtime.enable');
await go(link); await js("document.querySelector('form') && document.querySelector('form').submit()"); await sleep(1500);
await go(BASE + '/');
console.log('ua: ' + await js('navigator.userAgent'));
console.log('build on the page: ' + await js("document.body.dataset.b || '(none)'"));
const TA = `document.querySelector('section[aria-label="Your short list"] article textarea')`;
if (!(await js(`!!${TA}`))) { console.log('no card box; title ' + await js('document.title')); process.exit(2); }
console.log(`0 corners on the page: ${await js("document.querySelectorAll('.grip').length")}; boxes in a wrapper: ${await js("document.querySelectorAll('.ta').length")}; text boxes: ${await js("document.querySelectorAll('textarea').length")}`);
await js(`${TA}.scrollIntoView({ block: 'center' })`); await sleep(400);

// where CSS pixels sit on the screen: one probe touch, swallowed
await js(`(() => { window.__p = null; const f = (e) => { if (!window.__p) window.__p = { x: e.touches[0].clientX, y: e.touches[0].clientY }; e.preventDefault(); };
  document.addEventListener('touchstart', f, { capture: true, passive: false }); window.__off = () => document.removeEventListener('touchstart', f, { capture: true }); return true; })()`);
const size = adb('shell', 'wm', 'size').match(/(\d+)x(\d+)/).slice(1).map(Number);
const PX = Math.round(size[0] / 2), PY = Math.round(size[1] * 0.3);
// Chrome may hang a tip under its address bar after a load; the tip takes the first touch, so the probe is tried up to four times
let p = null;
for (let i = 0; i < 4 && !p; i += 1) { adb('shell', 'input', 'tap', String(PX), String(PY)); await sleep(900); p = JSON.parse(await js('JSON.stringify(window.__p)')); }
if (!p) { console.log('the probe touch did not reach the page'); process.exit(2); }
await js('window.__off(); true');
const dpr = await js('devicePixelRatio');
const offX = PX - p.x * dpr, offY = PY - p.y * dpr;
const h = async () => Math.round(await js(`${TA}.getBoundingClientRect().height`));
// a finger put down on the box's lower right corner (where the corner to drag was) and moved by dyCss
const swipe = async (dyCss, ms) => {
  const g = JSON.parse(await js(`(() => { const b = ${TA}.getBoundingClientRect(); return JSON.stringify({ x: b.right - 18, y: b.bottom - 18 }); })()`));
  const vv = JSON.parse(await js('JSON.stringify({ x: visualViewport.offsetLeft, y: visualViewport.offsetTop })'));
  const sx = Math.round((g.x - vv.x) * dpr + offX), sy = Math.round((g.y - vv.y) * dpr + offY);
  adb('shell', 'input', 'swipe', String(sx), String(sy), String(sx), String(Math.round(sy + dyCss * dpr)), String(ms)); await sleep(500);
};

// make the page tall enough to scroll, so a swipe has somewhere to go
await js("(() => { const s = document.createElement('div'); s.style.height = '1600px'; s.id = 'pad'; document.querySelector('main').appendChild(s); return true; })()");
const h0 = await h(); const y0 = await js('scrollY');
await swipe(-160, 600);
console.log(`1 a finger on the box's corner moved up 160: the box went ${h0} -> ${await h()}; the page scrolled ${Math.round(await js('scrollY') - y0)}`);
await js(`${TA}.scrollIntoView({ block: 'center' })`); await sleep(400);

await js(`${TA}.focus(); true`);
await cdp('Input.insertText', { text: 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven\ntwelve' }); await sleep(300);
const h1 = await h();
console.log(`2 typing twelve lines into the card's box: ${h0} -> ${h1}; text kept: ${await js(`${TA}.value.split('\\n').length`)} lines; inner scroll needed: ${await js(`${TA}.scrollHeight > ${TA}.clientHeight + 2`)}`);

await js('window.__marker = 1; true');
console.log('  (a seat writes a note: http ' + await note('a board event while he is writing') + ')');
await sleep(3500);
console.log(`3 a board event with his text in the box: the box is ${await h()}; text kept: ${await js(`${TA}.value.split('\\n').length`)} lines; page not redrawn: ${await js('window.__marker === 1')}; the bar that says something changed: ${await js("!!document.querySelector('.fresh')")}`);

await js(`(() => { const a = ${TA}; a.value = ''; a.blur(); return true; })()`);
await sleep(5000);
console.log(`4 the box emptied and left: redrawn in place: ${await js('window.__marker === 1')}; the bar gone: ${await js("!document.querySelector('.fresh')")}; n on the page ${await js("document.querySelector('main').dataset.n")}; the box is ${await h()} (it started at ${h0})`);

await js("document.body.dataset.b = 'an-older-build'; window.__marker = 2; true");
console.log('  (a seat writes a note: http ' + await note('a board event after a deploy') + ')');
await sleep(4000);
console.log(`5 after a board event on a page from an older build: loaded whole again: ${await js('window.__marker !== 2')}; build on the page now: ${await js("document.body.dataset.b || '(none)'")}`);

await go(BASE + '/t/T1');
const SAY = "document.getElementById('say-T1')";
const s0 = Math.round(await js(`${SAY}.getBoundingClientRect().height`));
await js(`${SAY}.focus(); true`);
await cdp('Input.insertText', { text: 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight' }); await sleep(300);
const s1 = Math.round(await js(`${SAY}.getBoundingClientRect().height`));
await cdp('Input.insertText', { text: '\n' + Array.from({ length: 60 }, (_, i) => 'line ' + (i + 9)).join('\n') }); await sleep(300);
console.log(`6 the box on the ticket's page, typing eight lines: ${s0} -> ${s1}; sixty more: ${Math.round(await js(`${SAY}.getBoundingClientRect().height`))} of a screen ${await js('innerHeight')} tall`);
console.log('script errors: ' + (errors.length ? errors.join(' | ') : 'none'));
ws.close();
process.exit(0);
