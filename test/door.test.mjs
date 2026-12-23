import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { makeServer } from '../src/server.mjs';
import { makeCertView, parseHttpsDoor } from '../src/door.mjs';

const DAY = 24 * 60 * 60 * 1000;
const HTTPS = 'https://board.example';
const HTTP = 'http://board.example:8150';
// the public half of a throwaway certificate for board.example, good 2027-01-01 to 2027-04-01; its key was never kept
const CERT = `-----BEGIN CERTIFICATE-----
MIIBoDCCAUWgAwIBAgIUENYITmGS0tThEXLk8pCBzH78sfYwCgYIKoZIzj0EAwIw
GDEWMBQGA1UEAwwNYm9hcmQuZXhhbXBsZTAeFw0yNzAxMDEwMDAwMDBaFw0yNzA0
MDEwMDAwMDBaMBgxFjAUBgNVBAMMDWJvYXJkLmV4YW1wbGUwWTATBgcqhkjOPQIB
BggqhkjOPQMBBwNCAARSCm1X1lNvEPcJoq8oZ62/Lm7fzKbO44SnhAdDiGe5go54
oNRtzNoOfxhHPqyZoaKiV18Vf/ragBOgIGDO/J2Fo20wazAdBgNVHQ4EFgQUT4R9
SA4rCkbovj2f2m/Zhi5uiYIwHwYDVR0jBBgwFoAUT4R9SA4rCkbovj2f2m/Zhi5u
iYIwDwYDVR0TAQH/BAUwAwEB/zAYBgNVHREEETAPgg1ib2FyZC5leGFtcGxlMAoG
CCqGSM49BAMCA0kAMEYCIQDXoXW8Lnf/wwQX49PKXSceIc0MBvL2eCFGr4OjucI/
iQIhAIu4scPKirs2YiO4EyrDMKp3TImLu5HAVF3n0p690KGr
-----END CERTIFICATE-----
`;
const END = Date.parse('2027-04-01T00:00:00Z');

/* a board with both doors; ask(p, { door }) goes in by the socket the way the TLS service does, bytes unchanged */
async function boot(cfg = {}, deps = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'door-'));
  const sock = path.join(dir, 'b.sock'); const certFile = path.join(dir, 'cert.pem'); fs.writeFileSync(certFile, CERT);
  let t = Date.parse('2027-01-10T00:00:00Z'); let ip = '172.31.0.9'; const logs = []; // the http door is asked from outside the mesh unless a test says so
  const door = 'httpsDoor' in cfg && !cfg.httpsDoor ? undefined : { origin: HTTPS, socket: sock, certFile, ...cfg.httpsDoor };
  const s = makeServer({ publicUrl: HTTP, ...cfg, httpsDoor: door },
    { now: () => t, clientIp: () => ip, log: (m) => logs.push(String(m)), canvasUrlFile: path.join(dir, 'none'), ...deps });
  const a = await s.listen(0, '127.0.0.1');
  const ask = (p, { door = true, method = 'GET', headers = {}, body, stream = false } = {}) => new Promise((resolve, reject) => {
    const raw = body === undefined ? null : typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    const h = { Host: door ? 'board.example' : 'board.example:8150', ...(raw !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) } : {}), ...headers };
    const r = http.request({ ...(door ? { socketPath: sock } : { host: '127.0.0.1', port: a.port }), path: p, method, headers: h, agent: false }, (res) => {
      if (stream) return resolve(res);
      const parts = []; res.on('data', (c) => parts.push(c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(parts).toString() }));
      return undefined;
    });
    r.on('error', reject); r.end(raw === null ? undefined : raw);
  });
  const signIn = async (door) => {
    const code = s.app.store.human.signinCode('boss', t);
    const r = await ask('/signin', { door, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'code=' + encodeURIComponent(code) });
    assert.equal(r.headers['strict-transport-security'], undefined);
    return { status: r.status, set: String(r.headers['set-cookie'] || ''), cookie: String(r.headers['set-cookie'] || '').split(';')[0] };
  };
  return { s, a, ask, signIn, sock, certFile, dir, logs, clock: { get t() { return t; }, set t(v) { t = v; } }, from: (v) => { ip = v; }, close: async () => { await s.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('T501 settings: no door unless asked for, and one it cannot use stops the board at start', () => {
  assert.equal(parseHttpsDoor({}), null);
  const good = { origin: HTTPS, socket: '/x/b.sock' };
  assert.deepEqual(parseHttpsDoor({ publicUrl: HTTP, httpsDoor: good }), { origin: HTTPS, host: 'board.example', socket: '/x/b.sock', certFile: null, warnDays: 14, httpOrigin: HTTP });
  for (const bad of [{ ...good, origin: 'http://board.example' }, { ...good, origin: HTTPS + '/x' }, { ...good, origin: undefined }, { ...good, origin: 'https://a:b@board.example' }, { ...good, socket: 'b.sock' }, { origin: HTTPS },
    { ...good, certFile: 'c.pem' }, { ...good, warnDays: 0 }, { ...good, warnDays: '14' }, { ...good, port: 443 }, { ...good, httpOrigin: HTTPS }, [], 'x']) assert.throws(() => parseHttpsDoor({ httpsDoor: bad }), /httpsDoor/, JSON.stringify(bad));
  assert.throws(() => parseHttpsDoor({ httpsdoor: good }), /spelled httpsDoor/); assert.throws(() => parseHttpsDoor({ httpDoor: good }), /spelled httpsDoor/);
  // the later step: links go to https. The http door must still know its own name, or it would refuse him
  assert.throws(() => parseHttpsDoor({ publicUrl: HTTPS, httpsDoor: good }), /httpOrigin/);
  assert.equal(parseHttpsDoor({ publicUrl: HTTPS, httpsDoor: { ...good, httpOrigin: HTTP } }).httpOrigin, HTTP);
});

for (const [name, cfg] of [['today, links to http', {}], ['later, links to https', { publicUrl: HTTPS }]]) {
  test(`T501 two doors (${name}): each has its own cookie and its own address, and neither opens the other`, async () => {
    const x = await boot({ ...cfg, httpsDoor: { httpOrigin: HTTP } }); const { ask, signIn } = x;
    try {
      x.from('100.64.0.5');
      const S = await signIn(true); const P = await signIn(false);
      assert.equal(S.status, 303); assert.equal(P.status, 303);
      assert.match(S.set, /^__Host-muster_session=[^;]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/); assert.doesNotMatch(S.set, /Domain/i);
      assert.match(P.set, /^muster_session=[^;]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/, 'a Secure cookie on http would never come back');
      assert.equal((await ask('/', { headers: { Cookie: S.cookie } })).status, 200); assert.equal((await ask('/', { door: false, headers: { Cookie: P.cookie } })).status, 200);
      // a browser sends the http cookie to the https port too: there it opens nothing, and it does not stand in the way
      assert.equal((await ask('/', { headers: { Cookie: P.cookie } })).status, 401); assert.equal((await ask('/', { door: false, headers: { Cookie: S.cookie } })).status, 401);
      assert.equal((await ask('/', { headers: { Cookie: `${P.cookie}; ${S.cookie}` } })).status, 200);

      const post = (door, cookie, origin, headers = {}) => ask('/api/projects', { door, method: 'POST', body: { name: 'p' + Math.random().toString(36).slice(2, 8), lead: null }, headers: { Cookie: cookie, ...(origin ? { Origin: origin } : {}), ...headers } }).then((r) => r.status);
      assert.equal(await post(true, S.cookie, HTTPS), 200); assert.equal(await post(false, P.cookie, HTTP), 200);
      for (const o of [HTTP, 'http://board.example', 'https://board.example:8150', 'https://evil.example', 'null', null]) assert.equal(await post(true, S.cookie, o), 403, 'https door, from ' + o);
      for (const o of [HTTPS, 'http://board.example', 'https://evil.example', 'null', null]) assert.equal(await post(false, P.cookie, o), 403, 'http door, from ' + o);
      assert.equal(await post(true, S.cookie, HTTPS, { Host: 'evil.example' }), 403);

      const out = await ask('/api/signout', { method: 'POST', body: {}, headers: { Cookie: S.cookie, Origin: HTTPS } });
      assert.match(String(out.headers['set-cookie']), /^__Host-muster_session=; Path=\/; HttpOnly; SameSite=Strict; Max-Age=0; Secure$/);
      assert.equal((await ask('/', { headers: { Cookie: S.cookie } })).status, 401); assert.equal((await ask('/', { door: false, headers: { Cookie: P.cookie } })).status, 200, 'the other door stays signed in');
      assert.match(String((await ask('/api/signout', { door: false, method: 'POST', body: {}, headers: { Cookie: P.cookie, Origin: HTTP } })).headers['set-cookie']), /^muster_session=; .*Max-Age=0$/);
    } finally { await x.close(); }
  });
}

test('T501 which door is known from the socket: no header opens or closes one, and no answer pins the name to https', async () => {
  const b = await boot({ canvas_url: 'http://canvas.example:8186' }, { fetchImpl: async () => ({ ok: true, json: async () => ({ surfaces: [] }) }) });
  try {
    const lies = { 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '100.64.0.5', 'X-Real-IP': '100.64.0.5', Forwarded: 'for=100.64.0.5;proto=https', 'X-Forwarded-Host': 'board.example' };
    for (const headers of [{}, lies]) { assert.equal((await b.ask('/', { door: false, headers })).status, 403); assert.equal((await b.ask('/signin?code=x', { door: false, headers })).status, 403); }
    assert.equal((await b.ask('/', { headers: { 'X-Forwarded-Proto': 'http', 'X-Forwarded-For': '172.31.0.9' } })).status, 401, 'by the door it is encrypted, whatever a header says');
    b.from('100.64.0.5'); const S = await b.signIn(true); const P = await b.signIn(false);
    // an http frame cannot show inside an https page, and can inside an http one
    const seen = async (door, cookie, headers = {}) => /<iframe/.test((await b.ask('/canvas', { door, headers: { Cookie: cookie, ...headers } })).text);
    assert.equal(await seen(true, S.cookie), false); assert.equal(await seen(true, S.cookie, { 'X-Forwarded-Proto': 'http' }), false);
    assert.equal(await seen(false, P.cookie), true); assert.equal(await seen(false, P.cookie, { 'X-Forwarded-Proto': 'https' }), true);
    for (const door of [true, false]) for (const p of ['/', '/signin?code=x', '/healthz', '/api/me', '/nothing', '/canvas', '/reports', '/api/signout']) {
      const r = await b.ask(p, { door, headers: { Cookie: door ? S.cookie : P.cookie } });
      assert.equal(r.headers['strict-transport-security'], undefined, `${p}: HSTS would turn the http door off in his browser`); assert.equal(r.headers['alt-svc'], undefined);
    }
  } finally { await b.close(); }
});

test('T501 the socket: only its owner and group reach it, live lines and files pass, and a door that cannot open leaves http working', async () => {
  const b = await boot();
  try {
    assert.equal(fs.statSync(b.sock).mode & 0o777, 0o660); assert.equal(b.a.door, HTTPS);
    b.from('100.64.0.5'); const S = await b.signIn(true);
    const lead = b.s.app.store.tokens.mint('lead', 'foreman', b.clock.t);
    const live = await b.ask('/events', { headers: { Cookie: S.cookie }, stream: true }); assert.equal(live.statusCode, 200);
    let got = ''; live.on('data', (c) => { got += c; }); live.on('error', () => {});
    const auth = { Authorization: 'Bearer ' + lead };
    assert.equal((await b.ask('/api/projects', { method: 'POST', body: { name: 'alpha', lead: null }, headers: auth })).status, 200);
    const t = JSON.parse((await b.ask('/api/tickets', { method: 'POST', body: { title: 'x', project: 'alpha', worker: 'lead' }, headers: auth })).text).ticket; await b.ask(`/api/tickets/${t.id}/claim`, { method: 'POST', body: {}, headers: auth });
    const file = Buffer.alloc(3 * 1024 * 1024, 7);
    const up = await b.ask(`/api/tickets/${t.id}/upload?name=a.bin`, { method: 'POST', body: file, headers: { ...auth, 'Content-Type': 'application/octet-stream' } });
    assert.equal(up.status, 200, up.text); assert.match(up.text, new RegExp(`"size":${file.length}\\b`));
    await new Promise((r) => setTimeout(r, 50)); assert.ok(got.split('data: ').length > 3, 'each change arrives while the line is open');
    live.destroy();
  } finally { await b.close(); }
  assert.equal(fs.existsSync(b.sock), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'door-')); const plain = path.join(dir, 'b.sock'); fs.writeFileSync(plain, 'mine');
  for (const socket of [plain, path.join(dir, 'no', 'such', 'b.sock')]) {
    const c = await boot({ httpsDoor: { origin: HTTPS, socket } });
    try {
      assert.equal(c.a.door, null); assert.ok(c.logs.some((l) => /HTTPS door did not open/.test(l)));
      c.from('100.64.0.5'); const P = await c.signIn(false); const home = await c.ask('/', { door: false, headers: { Cookie: P.cookie } });
      assert.equal(home.status, 200); assert.match(home.text, /the HTTPS door did not open\. The http address still works\./);
    } finally { await c.close(); }
  }
  assert.equal(fs.readFileSync(plain, 'utf8'), 'mine', 'a file that is not a socket is never cleared away'); fs.rmSync(dir, { recursive: true, force: true });

  // a socket left behind by a board that was killed is taken over
  const d = await boot(); const again = await boot({ httpsDoor: { origin: HTTPS, socket: d.sock } });
  try { assert.equal(again.a.door, HTTPS); } finally { await again.close(); await d.close(); }
});

test('T501 the certificate: its days on the Setup page, a warning on his page from 14 days, and a renewed one is picked up', async () => {
  const b = await boot();
  try {
    b.from('100.64.0.5');
    const see = async (at) => { b.clock.t = at; const { cookie } = await b.signIn(false); const get = (p) => b.ask(p, { door: false, headers: { Cookie: cookie } }).then((r) => r.text); return { home: await get('/'), setup: await get('/grants') }; };
    let p = await see(END - 80 * DAY); assert.match(p.setup, /https:\/\/board\.example<\/a>.*certificate good until 2027-04-01 00:00Z, 80 days left.*pill ok/s); assert.doesNotMatch(p.home, /The HTTPS address/);
    p = await see(END - 15 * DAY); assert.doesNotMatch(p.home, /The HTTPS address/); assert.match(p.home, /Nothing is stuck/);
    p = await see(END - 14 * DAY); assert.match(p.home, /the HTTPS certificate ends in 14 days, and no renewal has come\. The http address still works\./); assert.match(p.setup, /needs a look/); assert.doesNotMatch(p.home, /Nothing is stuck/);
    p = await see(END + 1000); assert.match(p.home, /the HTTPS certificate has ended/);
    fs.writeFileSync(b.certFile, 'not a certificate'); p = await see(END + 2 * DAY); assert.match(p.home, /cannot be read/);
    fs.writeFileSync(b.certFile, CERT); p = await see(END - 60 * DAY); assert.doesNotMatch(p.home, /The HTTPS address/, 'read again');
  } finally { await b.close(); }
  let reads = 0; const view = makeCertView({ origin: 'https://other.example', certFile: '/c', warnDays: 14 }, { read: () => { reads += 1; return CERT; } });
  assert.equal(view(END - 50 * DAY).problem, 'the HTTPS certificate is for another name'); view(END - 50 * DAY + 59_000); assert.equal(reads, 1); view(END - 50 * DAY + 61_000); assert.equal(reads, 2);
});

test('T501 no door configured: the board is as it was', async () => {
  const b = await boot({ httpsDoor: undefined });
  try {
    assert.equal(b.a.door, null); assert.equal(fs.existsSync(b.sock), false); b.from('100.64.0.5'); const P = await b.signIn(false); assert.match(P.set, /^muster_session=/);
    assert.doesNotMatch((await b.ask('/grants', { door: false, headers: { Cookie: P.cookie } })).text, /HTTPS address/);
  } finally { await b.close(); }
  const s = await boot({ httpsDoor: undefined, publicUrl: HTTPS });
  try { s.from('100.64.0.5'); assert.match((await s.signIn(false)).set, /; Secure$/, 'a board served behind its own https proxy keeps its Secure cookie'); } finally { await s.close(); }
});
