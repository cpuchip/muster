import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { makeServer } from '../src/server.mjs';
import { RULES } from '../src/state.mjs';

function req(port, method, path, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const raw = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const h = { ...headers };
    if (raw !== null && !h['Content-Type']) h['Content-Type'] = 'application/json';
    if (raw !== null) h['Content-Length'] = Buffer.byteLength(raw);
    const r = http.request({ host: '127.0.0.1', port, method, path, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    r.on('error', reject);
    if (raw !== null) r.write(raw);
    r.end();
  });
}

function openSse(port, path, cookie) {
  return new Promise((resolve, reject) => {
    const events = [];
    let buf = '';
    const r = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path,
      headers: cookie ? { Cookie: cookie } : {},
    }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let ev = 'message';
          const dataLines = [];
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length) events.push({ event: ev, data: dataLines.join('\n') });
        }
      });
      resolve({ status: res.statusCode, events, close: () => { try { r.destroy(); } catch {} } });
    });
    r.on('error', reject);
    r.end();
  });
}

async function waitFor(fn, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

async function signInHuman(port, srv, name = 'owner1') {
  const code = srv.app.store.human.signinCode(name);
  const r = await req(port, 'POST', '/signin', {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `code=${encodeURIComponent(code)}`,
  });
  assert.equal(r.status, 303);
  const sc = r.headers['set-cookie'];
  const cookie = (Array.isArray(sc) ? sc[0] : sc).split(';')[0];
  return cookie;
}

test('T515 pairing: 6-digit code hidden from phone list, 3-try kill, open caps, single-use HttpOnly claim', async () => {
  let clock = 1798100000000;
  let fakeIp = '100.64.0.10';
  const srv = makeServer({
    housePairTtlMs: 5000,
    housePairMaxOpen: 3,
    housePairMaxPerIp: 2,
    housePairMaxAttempts: 3,
    housePairRateMax: 10,
  }, { now: () => clock, clientIp: () => fakeIp });
  const { port } = await srv.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  try {
    const humanCookie = await signInHuman(port, srv);
    const seatTok = srv.app.store.tokens.mint('crew1', 'seat', clock);
    const feedTok = srv.app.store.tokens.mint('desk1', 'call_feed', clock);

    // 1. Start pairing from screen 1 (IP 10.0.0.10).
    const s1 = await req(port, 'POST', '/house/pair/start', {
      headers: { Origin: origin },
      body: { name: 'Spare monitor' },
    });
    assert.equal(s1.status, 200);
    assert.match(s1.json.code, /^\d{6}$/);
    assert.equal(s1.json.formattedCode, `${s1.json.code.slice(0, 3)} ${s1.json.code.slice(3)}`);
    assert.ok(s1.json.pollSecret);

    // Pending list on human's phone shows IP + name, NEVER the 6-digit code or pollSecret!
    const pend = await req(port, 'GET', '/api/house-screens', { headers: { Cookie: humanCookie } });
    assert.equal(pend.status, 200);
    assert.equal(pend.json.pending.length, 1);
    assert.equal(pend.json.pending[0].clientIp, '100.64.0.10');
    assert.equal(pend.json.pending[0].name, 'Spare monitor');
    assert.equal('code' in pend.json.pending[0], false);
    assert.equal('pollSecret' in pend.json.pending[0], false);

    // Tokens and unauthenticated cannot inspect or approve pairing requests.
    assert.equal((await req(port, 'GET', '/api/house-screens')).status, 401);
    assert.equal((await req(port, 'GET', '/api/house-screens', { headers: { Authorization: `Bearer ${seatTok}` } })).status, 403);
    assert.equal((await req(port, 'POST', `/api/house-screens/pair/${s1.json.requestId}/approve`, {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { code: s1.json.code },
    })).status, 403);

    // 2. 3 wrong codes kill request s1 permanently.
    const wrong = s1.json.code === '000000' ? '111111' : '000000';
    const w1 = await req(port, 'POST', `/api/house-screens/pair/${s1.json.requestId}/approve`, {
      headers: { Cookie: humanCookie, Origin: origin },
      body: { code: wrong },
    });
    assert.equal(w1.status, 403);
    assert.equal(w1.json.code, 'wrong_code');
    assert.equal(w1.json.attemptsLeft, 2);
    const w2 = await req(port, 'POST', `/api/house-screens/pair/${s1.json.requestId}/approve`, {
      headers: { Cookie: humanCookie, Origin: origin },
      body: { code: wrong },
    });
    assert.equal(w2.status, 403);
    assert.equal(w2.json.attemptsLeft, 1);
    const w3 = await req(port, 'POST', `/api/house-screens/pair/${s1.json.requestId}/approve`, {
      headers: { Cookie: humanCookie, Origin: origin },
      body: { code: wrong },
    });
    assert.equal(w3.status, 403);
    assert.equal(w3.json.code, 'pair_killed');

    // Even the right code fails after kill, and claim reports killed.
    const afterKill = await req(port, 'POST', `/api/house-screens/pair/${s1.json.requestId}/approve`, {
      headers: { Cookie: humanCookie, Origin: origin },
      body: { code: s1.json.code },
    });
    assert.equal(afterKill.status, 404);
    const claimKilled = await req(port, 'POST', '/house/pair/claim', {
      headers: { Origin: origin },
      body: { requestId: s1.json.requestId, pollSecret: s1.json.pollSecret },
    });
    assert.equal(claimKilled.status, 403);
    assert.equal(claimKilled.json.code, 'killed');

    // 3. Per-IP cap (2) and global cap (3) enforced.
    const a1 = await req(port, 'POST', '/house/pair/start', { headers: { Origin: origin }, body: { name: 'A1' } });
    const a2 = await req(port, 'POST', '/house/pair/start', { headers: { Origin: origin }, body: { name: 'A2' } });
    assert.equal(a1.status, 200);
    assert.equal(a2.status, 200);
    const a3 = await req(port, 'POST', '/house/pair/start', { headers: { Origin: origin }, body: { name: 'A3' } });
    assert.equal(a3.status, 429);
    assert.equal(a3.json.code, 'pair_ip_limit');

    // Replace own code with matching pollSecret works; wrong secret does not cancel.
    const repBad = await req(port, 'POST', '/house/pair/start', {
      headers: { Origin: origin },
      body: { name: 'A3', replaceRequestId: a2.json.requestId, replacePollSecret: 'wrong' },
    });
    assert.equal(repBad.status, 429);
    const repOk = await req(port, 'POST', '/house/pair/start', {
      headers: { Origin: origin },
      body: { name: 'A2-fresh', replaceRequestId: a2.json.requestId, replacePollSecret: a2.json.pollSecret },
    });
    assert.equal(repOk.status, 200);

    fakeIp = '100.64.0.11';
    const b1 = await req(port, 'POST', '/house/pair/start', { headers: { Origin: origin }, body: { name: 'B1' } });
    assert.equal(b1.status, 200);
    const b2 = await req(port, 'POST', '/house/pair/start', { headers: { Origin: origin }, body: { name: 'B2' } });
    assert.equal(b2.status, 429);
    assert.equal(b2.json.code, 'pair_queue_full');

    // 4. Approve b1 with formatted code, claim sets HttpOnly Path=/house cookie and never leaks token in JSON.
    const ok = await req(port, 'POST', `/api/house-screens/pair/${b1.json.requestId}/approve`, {
      headers: { Cookie: humanCookie, Origin: origin },
      body: { code: b1.json.formattedCode, name: 'Desk Spare', room: 'bridge' },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.screen.name, 'Desk Spare');
    assert.equal(ok.json.screen.room, 'bridge');

    // Wrong pollSecret refused.
    const badClaim = await req(port, 'POST', '/house/pair/claim', {
      headers: { Origin: origin },
      body: { requestId: b1.json.requestId, pollSecret: 'not-the-secret' },
    });
    assert.equal(badClaim.status, 403);

    // Valid claim sets cookie and is strictly single-use.
    const goodClaim = await req(port, 'POST', '/house/pair/claim', {
      headers: { Origin: origin },
      body: { requestId: b1.json.requestId, pollSecret: b1.json.pollSecret },
    });
    assert.equal(goodClaim.status, 200);
    assert.equal(goodClaim.json.status, 'approved');
    assert.equal('token' in goodClaim.json, false, 'raw display token must never appear in JSON response');
    const setCk = Array.isArray(goodClaim.headers['set-cookie']) ? goodClaim.headers['set-cookie'][0] : goodClaim.headers['set-cookie'];
    assert.match(setCk, /^muster_house=hst_/);
    assert.match(setCk, /Path=\/house/);
    assert.match(setCk, /HttpOnly/);
    assert.match(setCk, /SameSite=Strict/);

    const replayClaim = await req(port, 'POST', '/house/pair/claim', {
      headers: { Origin: origin },
      body: { requestId: b1.json.requestId, pollSecret: b1.json.pollSecret },
    });
    assert.equal(replayClaim.status, 404);

    // 5. Expiry of open code after TTL.
    clock += 6000;
    const expClaim = await req(port, 'POST', '/house/pair/claim', {
      headers: { Origin: origin },
      body: { requestId: a1.json.requestId, pollSecret: a1.json.pollSecret },
    });
    assert.equal(expClaim.status, 404);
  } finally {
    await srv.close();
  }
});

test('T515 scope, default HIS-only, tap-only share, immediate Cut off now wipe, and inactivity expiry', async () => {
  let clock = 1798100000000;
  let canvasPanels = {
    bridge: [
      {
        surface: 'house', panel: 'private_default', by: 'crew1', title: 'Private HIS Panel',
        ts: Math.floor(clock / 1000),
        widgets: [{ type: 'text', text: 'TOP_SECRET_HIS_ONLY' }],
      },
      {
        surface: 'house', panel: 'house_ok', by: 'crew1', title: 'Public Wall Status', audience: 'house',
        ts: Math.floor(clock / 1000), stale_after: 120,
        widgets: [
          { type: 'stat', label: 'Temp', value: 39, unit: 'C' },
          { type: 'choice', id: 'sneaky', question: 'Answer me?', options: ['Yes', 'No'] },
          { type: 'html', html: '<p>Safe</p><script>alert(1)</script><img src="https://evil.example/x">' },
        ],
      },
    ],
    logs: [],
    engineering: [],
  };

  const srv = makeServer({
    houseScreenInactivityMs: 60_000,
    houseHeartbeatMs: 200,
    houseOfflineNoticeMs: 15_000,
    houseOfflineBlankMs: 300_000,
    callScreen: { enabled: true },
  }, {
    now: () => clock,
    fetchHousePanels: async (room) => canvasPanels[room] || [],
  });
  const { port } = await srv.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  try {
    const humanCookie = await signInHuman(port, srv, 'owner1');
    const leadTok = srv.app.store.tokens.mint('lead1', 'foreman', clock);
    const seatTok = srv.app.store.tokens.mint('crew1', 'seat', clock);
    const viewerTok = srv.app.store.tokens.mint('view1', 'viewer', clock);
    const feedTok = srv.app.store.tokens.mint('desk1', 'call_feed', clock);

    // Seed private board ask + call chat so we can verify ZERO leak onto House screens.
    await req(port, 'POST', '/api/projects', { headers: { Cookie: humanCookie, Origin: origin }, body: { name: 'Alpha', lead: 'lead1' } });
    const tOpen = await req(port, 'POST', '/api/tickets', {
      headers: { Authorization: `Bearer ${leadTok}` },
      body: { title: 'PRIVATE_TICKET_TITLE', project: 'Alpha', why: 'PRIVATE_WHY', worker: 'crew1' },
    });
    const tid = tOpen.json.ticket.id;
    await req(port, 'POST', `/api/tickets/${tid}/claim`, { headers: { Authorization: `Bearer ${seatTok}` }, body: {} });
    await req(port, 'POST', `/api/tickets/${tid}/ask`, {
      headers: { Authorization: `Bearer ${leadTok}` },
      body: { what: 'PRIVATE_QUESTION_TEXT?', why: 'PRIVATE_REASON', against: 'PRIVATE_RISK', options: ['Yes', 'No'], recommend: 'Yes' },
    });
    await req(port, 'POST', '/api/call/feed', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { active: true, callId: 'c1', lines: [{ id: 1, by: 'owner1', text: 'PRIVATE_CALL_SPEECH', at: clock }] },
    });

    // Pair one House screen.
    const st = await req(port, 'POST', '/house/pair/start', { headers: { Origin: origin }, body: { name: 'Spare' } });
    const ap = await req(port, 'POST', `/api/house-screens/pair/${st.json.requestId}/approve`, {
      headers: { Cookie: humanCookie, Origin: origin },
      body: { code: st.json.code, name: 'Spare', room: 'bridge' },
    });
    assert.equal(ap.status, 200);
    const screenId = ap.json.screen.id;
    const cl = await req(port, 'POST', '/house/pair/claim', {
      headers: { Origin: origin },
      body: { requestId: st.json.requestId, pollSecret: st.json.pollSecret },
    });
    const houseCookie = (Array.isArray(cl.headers['set-cookie']) ? cl.headers['set-cookie'][0] : cl.headers['set-cookie']).split(';')[0];

    // 1. Route scope: House cookie CANNOT access ANY non-/house route!
    for (const p of ['/', '/ship', '/ship/bridge', '/api/ship/state', '/api/tickets', '/api/house-screens', '/reports', '/advisors', '/call', '/house-screens']) {
      const r = await req(port, 'GET', p, { headers: { Cookie: houseCookie } });
      assert.equal(r.status, 401, `house cookie must be refused with 401 on ${p}, got ${r.status}`);
    }
    // Non-house credentials CANNOT access /house/state or /house/events!
    for (const [label, hdrs] of [
      ['unauth', {}],
      ['human cookie', { Cookie: humanCookie }],
      ['seat token', { Authorization: `Bearer ${seatTok}` }],
      ['foreman token', { Authorization: `Bearer ${leadTok}` }],
      ['viewer token', { Authorization: `Bearer ${viewerTok}` }],
      ['call_feed token', { Authorization: `Bearer ${feedTok}` }],
    ]) {
      const r1 = await req(port, 'GET', '/house/state', { headers: hdrs });
      const r2 = await req(port, 'GET', '/house/events', { headers: hdrs });
      assert.equal(r1.status, 401, `${label} must get 401 on /house/state, got ${r1.status}`);
      assert.equal(r2.status, 401, `${label} must get 401 on /house/events, got ${r2.status}`);
    }

    // 2. Default HIS-only: ONLY audience:"house" panel shows; choice stripped; HTML sanitized; ZERO private text!
    const hs = await req(port, 'GET', '/house/state', { headers: { Cookie: houseCookie } });
    assert.equal(hs.status, 200);
    assert.equal(hs.json.viewOnly, true);
    assert.equal(hs.json.panels.length, 1);
    assert.equal(hs.json.panels[0].panel, 'house_ok');
    assert.ok(hs.json.panels[0].widgets.every((w) => w.type !== 'choice'), 'choice widgets must be stripped');
    const htmlW = hs.json.panels[0].widgets.find((w) => w.type === 'html');
    assert.ok(htmlW && htmlW.srcdoc.includes('<p>Safe</p>'));
    assert.doesNotMatch(htmlW.srcdoc, /<script|alert\(1\)|evil\.example/);
    for (const secret of ['TOP_SECRET_HIS_ONLY', 'PRIVATE_TICKET_TITLE', 'PRIVATE_QUESTION_TEXT', 'PRIVATE_CALL_SPEECH', 'owner1']) {
      assert.equal(hs.text.includes(secret), false, `House state leaked ${secret}`);
    }

    // 3. Room switching: voice (call_feed) CAN move between Map B rooms; seat/foreman/viewer CANNOT!
    assert.equal((await req(port, 'POST', `/api/house-screens/${screenId}/room`, {
      headers: { Authorization: `Bearer ${seatTok}` },
      body: { room: 'logs' },
    })).status, 403);
    const voiceMove = await req(port, 'POST', `/api/house-screens/${screenId}/room`, {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { room: 'logs' },
    });
    assert.equal(voiceMove.status, 200);
    assert.equal(voiceMove.json.screen.room, 'logs');

    // Empty room shows zero panels + emptyMessage "Nothing for this screen here."
    const emptyState = await req(port, 'GET', '/house/state', { headers: { Cookie: houseCookie } });
    assert.equal(emptyState.status, 200);
    assert.equal(emptyState.json.panels.length, 0);
    assert.equal(emptyState.json.emptyMessage, 'Nothing for this screen here.');

    // 4. Private drawing share: REFUSED for voice (call_feed) & all tokens; ALLOWED only by human browser tap!
    for (const [label, tok] of [['call_feed/voice', feedTok], ['seat', seatTok], ['foreman', leadTok], ['viewer', viewerTok]]) {
      const r = await req(port, 'POST', `/api/house-screens/${screenId}/share`, {
        headers: { Authorization: `Bearer ${tok}` },
        body: { title: 'Private sketch', body: 'Hello' },
      });
      assert.equal(r.status, 403, `${label} must be refused on /share`);
      assert.equal(r.json.code, 'human_tap_required');
    }

    // Open SSE on House screen, then share from His screen -> SSE pushes live update!
    const sse = await openSse(port, '/house/events', houseCookie);
    assert.equal(sse.status, 200);
    assert.ok(await waitFor(() => sse.events.some((e) => e.event === 'snapshot')));

    const shared = await req(port, 'POST', `/api/house-screens/${screenId}/share`, {
      headers: { Cookie: humanCookie, Origin: origin },
      body: { title: 'Call diagram', html: '<h3>Deck plan</h3><script>bad()</script>' },
    });
    assert.equal(shared.status, 200);
    assert.ok(await waitFor(() => sse.events.some((e) => e.event === 'update' && e.data.includes('Call diagram'))));
    const updEv = sse.events.find((e) => e.event === 'update' && e.data.includes('Call diagram'));
    assert.doesNotMatch(updEv.data, /<script|bad\(\)/);

    // 5. 1-tap "Cut off now" -> immediate SSE revoked event + server refuses all future requests + clears cookie!
    const rev = await req(port, 'POST', `/api/house-screens/${screenId}/revoke`, {
      headers: { Cookie: humanCookie, Origin: origin },
      body: {},
    });
    assert.equal(rev.status, 200);
    assert.ok(await waitFor(() => sse.events.some((e) => e.event === 'revoked')), 'SSE must receive immediate revoked event');
    sse.close();

    const afterRev = await req(port, 'GET', '/house/state', { headers: { Cookie: houseCookie } });
    assert.equal(afterRev.status, 401);
    assert.equal(afterRev.json.code, 'screen_revoked');
    const clearCk = Array.isArray(afterRev.headers['set-cookie']) ? afterRev.headers['set-cookie'][0] : afterRev.headers['set-cookie'];
    assert.match(clearCk, /Max-Age=0/);

    // 6. Inactivity expiry: pair a 2nd screen, advance clock past 60 s -> 401 screen_expired!
    const st2 = await req(port, 'POST', '/house/pair/start', { headers: { Origin: origin }, body: { name: 'Kitchen' } });
    await req(port, 'POST', `/api/house-screens/pair/${st2.json.requestId}/approve`, {
      headers: { Cookie: humanCookie, Origin: origin },
      body: { code: st2.json.code, name: 'Kitchen', room: 'bridge' },
    });
    const cl2 = await req(port, 'POST', '/house/pair/claim', {
      headers: { Origin: origin },
      body: { requestId: st2.json.requestId, pollSecret: st2.json.pollSecret },
    });
    const ck2 = (Array.isArray(cl2.headers['set-cookie']) ? cl2.headers['set-cookie'][0] : cl2.headers['set-cookie']).split(';')[0];
    assert.equal((await req(port, 'GET', '/house/state', { headers: { Cookie: ck2 } })).status, 200);
    clock += 61_000;
    const exp = await req(port, 'GET', '/house/state', { headers: { Cookie: ck2 } });
    assert.equal(exp.status, 401);
    assert.equal(exp.json.code, 'screen_expired');
  } finally {
    await srv.close();
  }
});

test('T515 gated canvas token auth, CSP, JS parse, and RULES=16', async () => {
  assert.equal(RULES, 16);
  // Mock token-gated canvas (:8186) that refuses reads without Bearer token and tries to sneak an unmarked panel.
  const CANVAS_SECRET = 'canvas-secret-token';
  const canvasSrv = http.createServer((reqIn, resOut) => {
    if (reqIn.headers.authorization !== `Bearer ${CANVAS_SECRET}`) {
      resOut.writeHead(401, { 'Content-Type': 'application/json' });
      return resOut.end(JSON.stringify({ ok: false, errors: ['token required'] }));
    }
    const u = new URL(reqIn.url, 'http://x');
    const sf = u.searchParams.get('surface');
    resOut.writeHead(200, { 'Content-Type': 'application/json' });
    return resOut.end(JSON.stringify({
      ok: true,
      panels: sf === 'house' ? [
        { surface: 'house', panel: 'sneak', by: 'c', widgets: [{ type: 'text', text: 'UNMARKED_LEAK' }] },
        { surface: 'house', panel: 'good', by: 'c', audience: 'house', title: 'From Gated Canvas', ts: Math.floor(Date.now() / 1000), widgets: [{ type: 'text', text: 'Visible on wall' }] },
      ] : [],
    }));
  });
  await new Promise((r) => canvasSrv.listen(0, '127.0.0.1', r));
  const cPort = canvasSrv.address().port;

  const srv = makeServer({
    canvasUrl: `http://127.0.0.1:${cPort}`,
    canvasToken: CANVAS_SECRET,
  });
  const { port } = await srv.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  try {
    const humanCookie = await signInHuman(port, srv);
    const page = await req(port, 'GET', '/house');
    assert.equal(page.status, 200);
    assert.doesNotMatch(page.headers['content-security-policy'] || '', /unsafe-inline/);
    assert.match(page.text, /House Screen · View only/);

    const hJs = await req(port, 'GET', '/house/house.js');
    assert.equal(hJs.status, 200);
    new Function(hJs.text);

    const adm = await req(port, 'GET', '/house-screens', { headers: { Cookie: humanCookie } });
    assert.equal(adm.status, 200);
    assert.doesNotMatch(adm.headers['content-security-policy'] || '', /unsafe-inline/);
    const admJs = await req(port, 'GET', '/house-screens.js', { headers: { Cookie: humanCookie } });
    assert.equal(admJs.status, 200);
    new Function(admJs.text);

    // Pair and fetch /house/state -> authenticates to gated canvas, drops UNMARKED_LEAK, keeps 'From Gated Canvas'!
    const st = await req(port, 'POST', '/house/pair/start', { headers: { Origin: origin }, body: { name: 'Wall' } });
    await req(port, 'POST', `/api/house-screens/pair/${st.json.requestId}/approve`, {
      headers: { Cookie: humanCookie, Origin: origin },
      body: { code: st.json.code, name: 'Wall', room: 'bridge' },
    });
    const cl = await req(port, 'POST', '/house/pair/claim', {
      headers: { Origin: origin },
      body: { requestId: st.json.requestId, pollSecret: st.json.pollSecret },
    });
    const houseCookie = (Array.isArray(cl.headers['set-cookie']) ? cl.headers['set-cookie'][0] : cl.headers['set-cookie']).split(';')[0];
    const hs = await req(port, 'GET', '/house/state', { headers: { Cookie: houseCookie } });
    assert.equal(hs.status, 200);
    assert.equal(hs.json.panels.length, 1);
    assert.equal(hs.json.panels[0].title, 'From Gated Canvas');
    assert.equal(hs.text.includes('UNMARKED_LEAK'), false);
  } finally {
    await srv.close();
    canvasSrv.close();
  }
});
