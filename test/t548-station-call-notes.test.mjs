import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { makeServer } from '../src/server.mjs';
import { RULES } from '../src/state.mjs';

const CALL_MARKER = 'CALL_SECRET_MARKER_9917';
const PLAIN_MARKER = 'PLAIN_NOTE_VISIBLE_4421';
const REDACTED_TEXT = 'A note from a call. Read it on your own screen.';

function req(port, method, reqPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const raw = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const h = { ...headers };
    if (raw !== null && !h['Content-Type']) h['Content-Type'] = 'application/json';
    if (raw !== null) h['Content-Length'] = Buffer.byteLength(raw);
    const r = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers: h }, (res) => {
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

function readSseOnce(port, reqPath, cookie) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const r = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: reqPath,
      headers: cookie ? { Cookie: cookie } : {},
    }, (res) => {
      res.setEncoding('utf8');
      const timer = setTimeout(() => { try { r.destroy(); } catch {} resolve({ status: res.statusCode, text: buf }); }, 400);
      res.on('data', (chunk) => {
        buf += chunk;
        if (buf.includes('\n\n')) {
          clearTimeout(timer);
          try { r.destroy(); } catch {}
          resolve({ status: res.statusCode, text: buf });
        }
      });
    });
    r.on('error', (err) => {
      if (buf.includes('\n\n')) return;
      reject(err);
    });
    r.end();
  });
}

function openSse(port, reqPath, cookie) {
  return new Promise((resolve, reject) => {
    const events = [];
    let buf = '';
    const r = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: reqPath,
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

async function signIn(port, srv, name = 'owner1', clock = Date.now(), opts = {}) {
  const code = srv.app.store.human.signinCode(name, clock, undefined, opts);
  const r = await req(port, 'POST', '/signin', {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `code=${encodeURIComponent(code)}`,
  });
  assert.equal(r.status, 303);
  const sc = r.headers['set-cookie'];
  return (Array.isArray(sc) ? sc[0] : sc).split(';')[0];
}

test('T548 shared stations never receive words from call:true notes across all pages, APIs, streams, POST replies, and live station switch', async () => {
  assert.equal(RULES, 16);
  const clock = Date.UTC(2026, 11, 24, 19, 30, 0); // 2026-12-24
  const srv = makeServer({ callScreen: { enabled: true }, stationIdleMs: 30 * 60 * 1000 }, { now: () => clock });
  const { port } = await srv.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  try {
    const ownCookie = await signIn(port, srv, 'owner1', clock, { station: false });
    const stationCookie = await signIn(port, srv, 'owner1', clock, { station: true });
    const leadTok = srv.app.store.tokens.mint('lead1', 'foreman', clock);
    const seatTok = srv.app.store.tokens.mint('crew1', 'seat', clock);

    // Seed project, ticket, open ask, plain note, and kept call note (call: true).
    assert.equal((await req(port, 'POST', '/api/projects', {
      headers: { Cookie: ownCookie, Origin: origin },
      body: { name: 'Alpha', lead: 'lead1' },
    })).status, 200);

    const opened = await req(port, 'POST', '/api/tickets', {
      headers: { Authorization: `Bearer ${leadTok}` },
      body: { title: 'Keep call test ticket', project: 'Alpha', why: 'Check call note redaction', worker: 'crew1' },
    });
    assert.equal(opened.status, 200);
    const tid = opened.json.ticket.id;

    assert.equal((await req(port, 'POST', `/api/tickets/${tid}/claim`, {
      headers: { Authorization: `Bearer ${seatTok}` },
      body: {},
    })).status, 200);

    const asked = await req(port, 'POST', `/api/tickets/${tid}/ask`, {
      headers: { Authorization: `Bearer ${leadTok}` },
      body: { what: 'Pick a path?', why: 'Because', against: 'Risk', options: ['Go', 'Wait'], recommend: 'Go' },
    });
    assert.equal(asked.status, 200);
    const askId = asked.json.ticket.approval.id;

    // Plain seat note (must stay visible on stations).
    assert.equal((await req(port, 'POST', `/api/tickets/${tid}/note`, {
      headers: { Authorization: `Bearer ${seatTok}` },
      body: { text: PLAIN_MARKER, about: askId },
    })).status, 200);

    // Kept call note from human own screen (call: true).
    const kept = await req(port, 'POST', `/api/tickets/${tid}/note`, {
      headers: { Cookie: ownCookie, Origin: origin },
      body: {
        text: `From a call that ended 2026-12-24 19:25Z (about ${askId}).\n${CALL_MARKER}`,
        about: askId,
        call: true,
      },
    });
    assert.equal(kept.status, 200);

    // 1. Own screen and seats STILL see the call note's full words!
    for (const p of ['/', '/?by=project', '/?by=seat', `/t/${tid}`, `/api/tickets/${tid}`]) {
      const r = await req(port, 'GET', p, { headers: { Cookie: ownCookie } });
      assert.equal(r.status, 200, `own screen ${p} expected 200, got ${r.status}`);
      assert.ok(r.text.includes(CALL_MARKER), `own screen ${p} must still show call words`);
    }
    const seatTicket = await req(port, 'GET', `/api/tickets/${tid}`, { headers: { Authorization: `Bearer ${seatTok}` } });
    assert.equal(seatTicket.status, 200);
    assert.ok(seatTicket.text.includes(CALL_MARKER), 'seat must still read kept call note');

    // 2. Shared station: ask EVERY GET page, API, and stream on the station allowlist -> CALL_MARKER NEVER comes!
    const stationGets = [
      '/', '/?by=project', '/?by=seat',
      '/ship', '/ship/bridge', '/ship/logs', '/ship/projects', '/ship/engineering', '/ship/crew',
      '/call', '/reports', '/advisors', `/advisors/${askId}`,
      '/tickets', `/t/${tid}`, '/p', '/p/Alpha', '/crew', '/s/crew1',
      '/days', '/holdings', '/hub', '/canvas',
      '/api/tickets', `/api/tickets/${tid}`, '/api/ship/state', '/api/call/state', '/api/crew-rooms/crew1',
    ];
    for (const p of stationGets) {
      const r = await req(port, 'GET', p, { headers: { Cookie: stationCookie } });
      assert.equal(r.text.includes(CALL_MARKER), false, `station GET ${p} leaked call marker`);
    }

    // Specific checks: redacted text + day appear on /, /t/:id, and /api/tickets/:id, and plain note still shows!
    const stHome = await req(port, 'GET', '/', { headers: { Cookie: stationCookie } });
    assert.equal(stHome.status, 200);
    assert.ok(stHome.text.includes(REDACTED_TEXT), 'station home must show redacted call-note notice');
    assert.ok(stHome.text.includes('2026-12-24'), 'station home must show call note day');
    assert.ok(stHome.text.includes(PLAIN_MARKER), 'station home still shows plain seat note');

    const stTicket = await req(port, 'GET', `/t/${tid}`, { headers: { Cookie: stationCookie } });
    assert.equal(stTicket.status, 200);
    assert.ok(stTicket.text.includes(REDACTED_TEXT), 'station ticket page must show redacted call-note notice');
    assert.ok(stTicket.text.includes('2026-12-24'), 'station ticket page must show call note day');
    assert.ok(stTicket.text.includes(PLAIN_MARKER), 'station ticket page still shows plain seat note');

    const stApiTicket = await req(port, 'GET', `/api/tickets/${tid}`, { headers: { Cookie: stationCookie } });
    assert.equal(stApiTicket.status, 200);
    const callEv = stApiTicket.json.events.find((e) => e.kind === 'note' && e.call === true);
    assert.ok(callEv, 'station /api/tickets/:id still shows the call note exists');
    assert.equal(callEv.text, REDACTED_TEXT);
    assert.equal(callEv.day, '2026-12-24');

    // Station SSE streams: /events, /ship/events, /call/events must never carry CALL_MARKER.
    for (const sp of ['/events', '/ship/events', '/call/events']) {
      const s = await readSseOnce(port, sp, stationCookie);
      assert.equal(s.status, 200, `station SSE ${sp} expected 200`);
      assert.equal(s.text.includes(CALL_MARKER), false, `station SSE ${sp} leaked call marker`);
    }

    // Station POSTs: call:true refused; normal note and plain decide succeed and never echo CALL_MARKER.
    const stCallNoteRefused = await req(port, 'POST', `/api/tickets/${tid}/note`, {
      headers: { Cookie: stationCookie, Origin: origin },
      body: { text: 'Sneaky call note', call: true },
    });
    assert.equal(stCallNoteRefused.status, 403);
    assert.equal(stCallNoteRefused.json.code, 'station');

    const stNote = await req(port, 'POST', `/api/tickets/${tid}/note`, {
      headers: { Cookie: stationCookie, Origin: origin },
      body: { text: 'Station follow-up note', about: askId },
    });
    assert.equal(stNote.status, 200);
    assert.equal(stNote.text.includes(CALL_MARKER), false);

    const stDecide = await req(port, 'POST', `/api/tickets/${tid}/decide`, {
      headers: { Cookie: stationCookie, Origin: origin },
      body: { approval: askId, choice: 'Go' },
    });
    assert.equal(stDecide.status, 200);
    assert.equal(stDecide.text.includes(CALL_MARKER), false);

    // 3. Page open BEFORE switching to a station: own screen flips via POST /api/ship/station.
    const switchCookie = await signIn(port, srv, 'owner1', clock, { station: false });
    const beforeSwitchHome = await req(port, 'GET', `/t/${tid}`, { headers: { Cookie: switchCookie } });
    assert.equal(beforeSwitchHome.status, 200);
    assert.ok(beforeSwitchHome.text.includes(CALL_MARKER), 'own screen sees call words before switch');
    assert.ok(beforeSwitchHome.text.includes('data-call-note="1"'), 'open own page tags call note for instant live wipe');
    const scripts = [...beforeSwitchHome.text.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.ok(scripts.length >= 1);
    for (const m of scripts) new Function(m[1]);

    const evSse = await openSse(port, '/events', switchCookie);
    const shipSse = await openSse(port, '/ship/events', switchCookie);
    assert.equal(evSse.status, 200);
    assert.equal(shipSse.status, 200);
    assert.ok(await waitFor(() => shipSse.events.some((e) => e.event === 'snapshot')));

    const mark = await req(port, 'POST', '/api/ship/station', {
      headers: { Cookie: switchCookie, Origin: origin },
      body: {},
    });
    assert.equal(mark.status, 200);
    assert.ok(await waitFor(() => evSse.events.some((e) => e.event === 'station')), 'open /events receives station event');
    assert.ok(await waitFor(() => shipSse.events.some((e) => e.event === 'station')), 'open /ship/events receives station event');
    evSse.close();
    shipSse.close();

    // After the switch, reloading /, /t/:id, and /api/tickets/:id with the same cookie never returns CALL_MARKER.
    for (const p of ['/', `/t/${tid}`, `/api/tickets/${tid}`]) {
      const after = await req(port, 'GET', p, { headers: { Cookie: switchCookie } });
      assert.equal(after.status, 200);
      assert.equal(after.text.includes(CALL_MARKER), false, `after station switch, ${p} leaked call marker`);
    }
  } finally {
    await srv.close();
  }
});
