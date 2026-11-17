/* emu_eval.mjs: evaluate one expression in the emulator's Chrome tab and print the value. argv: expression, [url to open first]. */
const [expr, url] = process.argv.slice(2);
const tabs = await (await fetch('http://127.0.0.1:9333/json')).json();
const ws = new WebSocket(tabs.find((t) => t.type === 'page').webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let seq = 0; const waiting = new Map();
ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (d.id && waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id); } });
const cdp = (method, params = {}) => new Promise((res) => { const id = ++seq; waiting.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
if (url) { await cdp('Page.enable'); await cdp('Page.navigate', { url }); await new Promise((r) => setTimeout(r, 1500)); }
const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
console.log(r.result.exceptionDetails ? 'ERROR ' + JSON.stringify(r.result.exceptionDetails).slice(0, 400) : r.result.result.value);
ws.close();
