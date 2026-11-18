/* refs-and-files.mjs: ticket and ask numbers, links made from names in a note, and a seat's files, on a real
 * Android Chrome (emulator). It seeds a throwaway board over the API, opens the pages, prints what it measures and
 * judges nothing. argv: sign-in link, the work dir that holds ann-token and lead-token, a folder for screenshots.
 * Needs adb reverse for 18153 and adb forward tcp:9333 to Chrome (see README). */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const [link, work, shots] = process.argv.slice(2);
mkdirSync(shots, { recursive: true });
const ADB = process.env.LOCALAPPDATA + '/Android/Sdk/platform-tools/adb.exe';
const adb = (...a) => execFileSync(ADB, ['-s', 'emulator-5584', ...a], { encoding: 'utf8' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BASE = 'http://127.0.0.1:18153';
const tok = { ann: readFileSync(join(work, 'ann-token'), 'utf8').trim(), lead: readFileSync(join(work, 'lead-token'), 'utf8').trim() };
const api = async (who, path, body) => { const r = await fetch(BASE + path, { method: 'POST', headers: { Authorization: 'Bearer ' + tok[who], 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); const j = await r.json(); if (!j.ok) throw new Error(path + ': ' + j.message); return j; };
const upload = (id, name, type, bytes) => fetch(`${BASE}/api/tickets/${id}/upload?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { Authorization: 'Bearer ' + tok.ann, 'Content-Type': type }, body: bytes }).then((r) => r.status);

// seed: T1 (made by serve.mjs, claimed by ann) gets a text file, a small picture and an ask that reaches him
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNkYPhfz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC', 'base64');
console.log('upload text: ' + await upload('T1', 'reading copy for the long narrated cut.txt', 'text/plain', 'Why does that star wink?\n'));
console.log('upload picture: ' + await upload('T1', 'frame-0412.png', 'image/png', png));
const a = (await api('ann', '/api/tickets/T1/ask', { what: 'Use the long cut for the second film?', why: 'The long cut keeps the eclipse scene. See the reading copy on this card.', options: ['Use the long cut', 'Use the short cut'] })).ticket.approval.id;
await api('lead', '/api/tickets/T1/promote', { approval: a, recommend: 'Use the long cut', against: 'It runs nine minutes, and the short cut is already timed.' });
const u = (await api('lead', '/api/tickets', { title: 'The poster for the second film', project: 'Films', worker: 'ann' })).ticket.id;
await api('ann', `/api/tickets/${u}/claim`, {});
await api('ann', `/api/tickets/${u}/note`, { text: `The poster waits on T1: if he picks the long cut on ${a}, the eclipse frame goes on it, and if not the title card does. I will not start it until ${a} is decided, because either way the type has to be set again and that is a day of work that would be thrown away.` });
console.log(`seeded: ask ${a} on T1, note on ${u}`);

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
const go = async (url) => { await cdp('Page.navigate', { url }); await sleep(1800); };
const shot = async (name) => { const r = await cdp('Page.captureScreenshot', { format: 'png' }); writeFileSync(join(shots, name + '.png'), Buffer.from(r.result.data, 'base64')); };
const wide = () => js('JSON.stringify({ page: document.documentElement.scrollWidth, screen: innerWidth })');
const box = (sel) => js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return 'none'; const b = e.getBoundingClientRect(); return JSON.stringify({ w: Math.round(b.width), h: Math.round(b.height), left: Math.round(b.left), right: Math.round(b.right), text: e.textContent.trim().slice(0, 60) }); })()`);
await cdp('Page.enable'); await cdp('Runtime.enable');
await go(link); await js("document.querySelector('form') && document.querySelector('form').submit()"); await sleep(1500);

// 1. his page
await go(BASE + '/');
console.log('ua: ' + await js('navigator.userAgent'));
console.log('build on the page: ' + await js("document.body.dataset.b || '(none)'"));
console.log('home, widths: ' + await wide());
console.log('number chip on the card: ' + await box('article.card a.num'));
console.log('files box on the card: ' + await box('article.card .files'));
console.log('card: ' + await box('article.card'));
console.log('the text file button: ' + await box('article.card .file a.open'));
console.log('its Download link: ' + await box('article.card .file a.tap'));
console.log('the picture: ' + await box('article.card figure.media img'));
console.log('order on the card (file box, against, first option), tops: ' + await js(`JSON.stringify(['.files', '.against', '.opts button'].map((s) => Math.round(document.querySelector('article.card ' + s).getBoundingClientRect().top + scrollY)))`));
await shot('1-home-top');
await js("document.querySelector('article.card .files').scrollIntoView({ block: 'start' })"); await sleep(400); await shot('2-home-files');

// 2. the note with names in it
await go(BASE + '/t/' + u);
console.log('note page, widths: ' + await wide());
console.log('links made from names: ' + await js("JSON.stringify([...document.querySelectorAll('ol.log a.ref')].map((x) => x.textContent + ' -> ' + x.getAttribute('href')))"));
await js("document.querySelector('ol.log a.ref').scrollIntoView({ block: 'center' })"); await sleep(400);
console.log('each link, box and what sits at its middle: ' + await js(`JSON.stringify([...document.querySelectorAll('ol.log a.ref')].map((x) => { const b = x.getBoundingClientRect(); const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return { text: x.textContent, w: Math.round(b.width), h: Math.round(b.height), hitIsLink: hit === x }; }))`));
// whether a link makes its line taller is read from the picture: the lines of the note should be evenly spaced
await shot('3-note');

// 3. a real finger on the ask's name: where does it land
await js(`(() => { window.__p = null; const f = (e) => { if (!window.__p) window.__p = { x: e.touches[0].clientX, y: e.touches[0].clientY }; e.preventDefault(); };
  document.addEventListener('touchstart', f, { capture: true, passive: false }); window.__off = () => document.removeEventListener('touchstart', f, { capture: true }); return true; })()`);
const size = adb('shell', 'wm', 'size').match(/(\d+)x(\d+)/).slice(1).map(Number);
const PX = Math.round(size[0] / 2), PY = Math.round(size[1] * 0.3);
let p = null;
for (let i = 0; i < 4 && !p; i += 1) { adb('shell', 'input', 'tap', String(PX), String(PY)); await sleep(900); p = JSON.parse(await js('JSON.stringify(window.__p)')); }
if (!p) { console.log('the probe touch did not reach the page'); process.exit(2); }
await js('window.__off(); true');
const dpr = await js('devicePixelRatio');
const offX = PX - p.x * dpr, offY = PY - p.y * dpr;
const g = JSON.parse(await js(`(() => { const x = [...document.querySelectorAll('ol.log a.ref')].find((e) => e.textContent === ${JSON.stringify(a)}); const b = x.getBoundingClientRect(); return JSON.stringify({ x: b.left + b.width / 2, y: b.top + b.height / 2 }); })()`));
const vv = JSON.parse(await js('JSON.stringify({ x: visualViewport.offsetLeft, y: visualViewport.offsetTop })'));
adb('shell', 'input', 'tap', String(Math.round((g.x - vv.x) * dpr + offX)), String(Math.round((g.y - vv.y) * dpr + offY))); await sleep(2200);
console.log(`after a finger on "${a}": at ` + await js('location.pathname + location.hash'));
console.log('what it landed on: ' + await js(`(() => { const e = document.querySelector(':target'); if (!e) return 'nothing is the target'; const b = e.getBoundingClientRect(); return JSON.stringify({ tag: e.tagName, top: Math.round(b.top), inView: b.top >= 0 && b.top < innerHeight, outline: getComputedStyle(e).outlineStyle + ' ' + getComputedStyle(e).outlineWidth, says: (e.querySelector('h3') || e).textContent.trim().slice(0, 50) }); })()`));
await shot('4-landed-on-the-ask');

// 4. the ticket's own page: files near the top, the link down to them, the history
console.log('ticket page, widths: ' + await wide());
console.log('files section top, facts top: ' + await js(`JSON.stringify(['#files', 'dl.kv'].map((s) => Math.round(document.querySelector(s).getBoundingClientRect().top + scrollY)))`));
console.log('the link to the files in the header: ' + await box('p.meta a[href="#files"]'));
console.log('history lines that name the ask or a file: ' + await js(`JSON.stringify([...document.querySelectorAll('ol.log li')].map((x) => x.textContent.replace(/\\s+/g, ' ').slice(21, 110)).filter((s) => /ask A|attached/.test(s)))`));
await js("document.querySelector('#files').scrollIntoView({ block: 'start' })"); await sleep(400); await shot('5-ticket-files');
await js("document.querySelector('ol.log').scrollIntoView({ block: 'start' })"); await sleep(400); await shot('6-ticket-history');

// 5. the list
await go(BASE + '/tickets');
console.log('list, widths: ' + await wide());
console.log('rows: ' + await js(`JSON.stringify([...document.querySelectorAll('ul.rows li')].map((x) => x.querySelector('.small').textContent.trim() + ' | ' + x.querySelector('.pill').textContent))`));
await shot('7-list');
console.log('script errors on any page: ' + (errors.length ? errors.join(' | ') : 'none'));
ws.close();
