/* emu_t38.mjs: T38 on a real Android Chrome (emulator), with OS-level touches from adb. It prints what it sees
 * and judges nothing, so the same run can be read against the old code and the new.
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
const W = `document.querySelector('section[aria-label="Your short list"] article .ta')`;
const TA = `${W}.querySelector('textarea')`;
if (!(await js(`!!${W}`))) { console.log('no card box; title ' + await js('document.title')); process.exit(2); }
console.log('first checkbox in main sits in: ' + await js("(() => { const c = document.querySelector('main input[type=checkbox]'); const p = c.parentNode; return p.outerHTML.slice(0, 220) + ' :: text color ' + getComputedStyle(p).color + ' size ' + getComputedStyle(p).fontSize + ' width ' + Math.round(p.getBoundingClientRect().width); })()"));
await js(`${W}.scrollIntoView({ block: 'center' })`); await sleep(400);

// where CSS pixels sit on the screen: one probe touch, swallowed
await js(`(() => { window.__p = null; const f = (e) => { if (!window.__p) window.__p = { x: e.touches[0].clientX, y: e.touches[0].clientY }; e.preventDefault(); };
  document.addEventListener('touchstart', f, { capture: true, passive: false }); window.__off = () => document.removeEventListener('touchstart', f, { capture: true }); return true; })()`);
const size = adb('shell', 'wm', 'size').match(/(\d+)x(\d+)/).slice(1).map(Number);
const PX = Math.round(size[0] / 2), PY = Math.round(size[1] * 0.3);
adb('shell', 'input', 'tap', String(PX), String(PY)); await sleep(500);
const p = JSON.parse(await js('JSON.stringify(window.__p)'));
if (!p) { console.log('the probe touch did not reach the page'); process.exit(2); }
await js('window.__off(); true');
const dpr = await js('devicePixelRatio');
const offX = PX - p.x * dpr, offY = PY - p.y * dpr;
const h = async () => Math.round(await js(`${TA}.getBoundingClientRect().height`));
const swipe = async (dyCss, ms) => {
  const g = JSON.parse(await js(`(() => { const b = ${W}.querySelector('.grip').getBoundingClientRect(); return JSON.stringify({ x: b.left + b.width / 2, y: b.top + b.height / 2 }); })()`));
  const vv = JSON.parse(await js('JSON.stringify({ x: visualViewport.offsetLeft, y: visualViewport.offsetTop })'));
  const sx = Math.round((g.x - vv.x) * dpr + offX), sy = Math.round((g.y - vv.y) * dpr + offY);
  adb('shell', 'input', 'swipe', String(sx), String(sy), String(sx), String(Math.round(sy + dyCss * dpr)), String(ms)); await sleep(500);
};

const h0 = await h(); const y0 = await js('scrollY');
await swipe(120, 900);
const h1 = await h();
console.log(`1 drag: the box went ${h0} -> ${h1} for a finger moved 120; page scroll moved ${Math.round(await js('scrollY') - y0)}`);

await js('window.__marker = 1; true');
console.log('  (a seat writes a note: http ' + await note('a board event while he is on the page') + ')');
await sleep(3500);
console.log(`2 after a board event with the box empty: the box is ${await h()} (it was ${h1}); page redrawn in place: ${await js('window.__marker === 1')}; n on the page ${await js("document.querySelector('main').dataset.n")}`);

const h2 = await h();
await js(`${TA}.focus(); true`);
await cdp('Input.insertText', { text: 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven\ntwelve' }); await sleep(300);
console.log(`3 typing twelve lines into it: the box is ${await h()} (it was ${h2}); sized mark "${await js(`${TA}.dataset.sized || ''`)}"; text kept: ${await js(`${TA}.value.split('\\n').length`)} lines`);

await swipe(-60, 700);
const h3 = await h();
await cdp('Input.insertText', { text: '\nthirteen' }); await sleep(300);
console.log(`4 dragged smaller with text in it: ${h3}; after one more line typed: ${await h()}`);

// an untouched box still grows as he writes: a second box on the ticket page
await js(`(() => { const a = ${TA}; a.value = ''; a.blur(); return true; })()`);
await js("document.body.dataset.b = 'an-older-build'; window.__marker = 2; true");
console.log('  (a seat writes a note: http ' + await note('a board event after a deploy') + ')');
await sleep(4000);
console.log(`5 after a board event on a page from an older build: loaded whole again: ${await js('window.__marker !== 2')}; build on the page now: ${await js("document.body.dataset.b || '(none)'")}`);

await go(BASE + '/t/T1');
const SAY = "document.getElementById('say-T1')";
const s0 = Math.round(await js(`${SAY}.getBoundingClientRect().height`));
await js(`${SAY}.focus(); true`);
await cdp('Input.insertText', { text: 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight' }); await sleep(300);
console.log(`6 a box he has not dragged, typing eight lines: ${s0} -> ${Math.round(await js(`${SAY}.getBoundingClientRect().height`))}`);
console.log('script errors: ' + (errors.length ? errors.join(' | ') : 'none'));
ws.close();
process.exit(0);
