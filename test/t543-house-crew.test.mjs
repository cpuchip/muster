import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { makeServer } from '../src/server.mjs';
import { RULES } from '../src/state.mjs';
import { SHIP_CSP } from '../src/ship.mjs';

const TINY_JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
const TINY_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);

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
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, buf, text, json });
      });
    });
    r.on('error', reject);
    if (raw !== null) r.write(raw);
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

async function signInHuman(port, srv, name = 'owner1', clock = Date.now(), opts = {}) {
  const code = srv.app.store.human.signinCode(name, clock, undefined, opts);
  const r = await req(port, 'POST', '/signin', {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `code=${encodeURIComponent(code)}`,
  });
  assert.equal(r.status, 303);
  const sc = r.headers['set-cookie'];
  return (Array.isArray(sc) ? sc[0] : sc).split(';')[0];
}

async function pairHouseScreen(port, origin, humanCookie, { name = 'Spare', room = 'crew' } = {}) {
  const st = await req(port, 'POST', '/house/pair/start', { headers: { Origin: origin }, body: { name } });
  assert.equal(st.status, 200);
  const ap = await req(port, 'POST', `/api/house-screens/pair/${st.json.requestId}/approve`, {
    headers: { Cookie: humanCookie, Origin: origin },
    body: { code: st.json.code, name, room },
  });
  assert.equal(ap.status, 200);
  const cl = await req(port, 'POST', '/house/pair/claim', {
    headers: { Origin: origin },
    body: { requestId: st.json.requestId, pollSecret: st.json.pollSecret },
  });
  assert.equal(cl.status, 200);
  const sc = cl.headers['set-cookie'];
  const cookie = (Array.isArray(sc) ? sc[0] : sc).split(';')[0];
  return { id: ap.json.screen.id, cookie };
}

test('T543 paired House screen on crew shows only second-seat passed items via shared filter, zero private leaks, strict media auth', async () => {
  assert.equal(RULES, 17);
  let clock = 1798170000000;
  const srv = makeServer({
    houseScreenInactivityMs: 60_000,
    houseHeartbeatMs: 250,
  }, {
    now: () => clock,
    fetchHousePanels: async () => [],
  });
  const { port } = await srv.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  try {
    const humanCookie = await signInHuman(port, srv, 'owner1', clock, { station: false });
    const stationCookie = await signInHuman(port, srv, 'owner1', clock, { station: true });
    const crew1Tok = srv.app.store.tokens.mint('crew1', 'seat', clock);
    const crew2Tok = srv.app.store.tokens.mint('crew2', 'seat', clock);
    const crew3Tok = srv.app.store.tokens.mint('crew3', 'seat', clock);
    const leadTok = srv.app.store.tokens.mint('lead1', 'foreman', clock);
    const viewTok = srv.app.store.tokens.mint('view1', 'viewer', clock);
    const feedTok = srv.app.store.tokens.mint('desk1', 'call_feed', clock);

    const h1 = { Authorization: `Bearer ${crew1Tok}` };
    const h2 = { Authorization: `Bearer ${crew2Tok}` };
    const h3 = { Authorization: `Bearer ${crew3Tok}` };

    // Pair House screen on Crew Quarters.
    const house = await pairHouseScreen(port, origin, humanCookie, { name: 'Wall', room: 'crew' });

    // Empty crew room starts with crew: [] and default emptyMessage.
    const initSnap = await req(port, 'GET', '/house/state', { headers: { Cookie: house.cookie } });
    assert.equal(initSnap.status, 200);
    assert.deepEqual(initSnap.json.crew, []);
    assert.equal(initSnap.json.emptyMessage, 'Nothing for this screen here.');

    // crew1 adds: (1) private 'his' item with picture, (2) house_pending item with picture,
    // (3) house_pending note with HTML + script attempt, (4) house_pending touch.
    const privRes = await req(port, 'POST', '/api/crew-rooms/crew1/items', {
      headers: h1,
      body: {
        kind: 'shelf',
        title: 'PRIV_ONLY_TITLE',
        body: 'PRIV_ONLY_BODY',
        media: { type: 'image/png', data: TINY_PNG.toString('base64'), alt: 'Private pic' },
      },
    });
    assert.equal(privRes.status, 200);
    const privSha = privRes.json.item.mediaSha;

    const pendRes = await req(port, 'POST', '/api/crew-rooms/crew1/items', {
      headers: h1,
      body: {
        kind: 'feature',
        title: 'PENDING_WALL_TITLE',
        body: 'Deck :: Quiet watch',
        visibility: 'house_pending',
        media: { type: 'image/jpeg', data: TINY_JPG.toString('base64'), alt: 'Feature pic' },
      },
    });
    assert.equal(pendRes.status, 200);
    const pendItem = pendRes.json.item;

    const noteRes = await req(port, 'POST', '/api/crew-rooms/crew1/items', {
      headers: h1,
      body: {
        kind: 'note',
        title: 'Room Sketch',
        body: 'Visible note',
        html: '<p>Safe note HTML</p><script>evilNote()</script><img src="https://evil.example/a.png">',
        visibility: 'house_pending',
      },
    });
    assert.equal(noteRes.status, 200);
    const noteItem = noteRes.json.item;

    // crew2 adds ONLY a private item (crew2 must never even be enumerated on House screen).
    const c2Priv = await req(port, 'POST', '/api/crew-rooms/crew2/items', {
      headers: h2,
      body: { kind: 'log', title: 'CREW2_SECRET_LOG', body: 'PRIVATE_CREW2' },
    });
    assert.equal(c2Priv.status, 200);

    // crew3 adds ONLY a touch item and gets it approved -> touch-only seat must not produce an empty room on the wall.
    const c3Touch = await req(port, 'POST', '/api/crew-rooms/crew3/items', {
      headers: h3,
      body: { kind: 'touch', title: 'amber-glow', body: 'amber-glow', visibility: 'house_pending' },
    });
    assert.equal(c3Touch.status, 200);
    const c3Approve = await req(port, 'POST', `/api/crew-rooms/crew3/items/${c3Touch.json.item.id}/review-house`, {
      headers: h2,
      body: { pass: true, contentHash: c3Touch.json.item.contentHash },
    });
    assert.equal(c3Approve.status, 200);

    // Tampered DB rows: self-approved, missing reviewer, and hash-mismatched -> all must be filtered out!
    const nowAt = clock;
    srv.app.store.crewRooms.put({
      id: 'r_tamper100001', seat: 'crew2', kind: 'log', title: 'TAMPER_SELF', body: 'BAD1',
      visibility: 'house', contentHash: 'a'.repeat(64), reviewedBy: 'crew2', reviewedAt: nowAt, reviewedHash: 'a'.repeat(64),
      sortOrder: 0, createdAt: nowAt, updatedAt: nowAt,
    });
    srv.app.store.crewRooms.put({
      id: 'r_tamper100002', seat: 'crew2', kind: 'log', title: 'TAMPER_NOREV', body: 'BAD2',
      visibility: 'house', contentHash: 'b'.repeat(64), reviewedBy: null, reviewedAt: nowAt, reviewedHash: 'b'.repeat(64),
      sortOrder: 0, createdAt: nowAt, updatedAt: nowAt,
    });
    srv.app.store.crewRooms.put({
      id: 'r_tamper100003', seat: 'crew2', kind: 'log', title: 'TAMPER_HASH', body: 'BAD3',
      visibility: 'house', contentHash: 'c'.repeat(64), reviewedBy: 'crew1', reviewedAt: nowAt, reviewedHash: 'd'.repeat(64),
      sortOrder: 0, createdAt: nowAt, updatedAt: nowAt,
    });

    // Before second-seat pass: NONE of private, pending, tampered, or touch-only rooms appear on House!
    const beforePass = await req(port, 'GET', '/house/state', { headers: { Cookie: house.cookie } });
    assert.equal(beforePass.status, 200);
    assert.deepEqual(beforePass.json.crew, []);
    for (const secret of [
      'PRIV_ONLY_TITLE', 'PRIV_ONLY_BODY', 'PENDING_WALL_TITLE', 'CREW2_SECRET_LOG',
      'TAMPER_SELF', 'TAMPER_NOREV', 'TAMPER_HASH', 'crew2', 'crew3', 'owner1',
    ]) {
      assert.equal(beforePass.text.includes(secret), false, `House state must not contain ${secret}`);
    }

    // Pending and private media are 404 on /house/crew-media before approval.
    assert.equal((await req(port, 'GET', `/house/crew-media/crew1/${privSha}`, { headers: { Cookie: house.cookie } })).status, 404);
    assert.equal((await req(port, 'GET', `/house/crew-media/crew1/${pendItem.mediaSha}`, { headers: { Cookie: house.cookie } })).status, 404);

    // crew2 approves the feature item and the HTML note for house screens.
    const apFeat = await req(port, 'POST', `/api/crew-rooms/crew1/items/${pendItem.id}/review-house`, {
      headers: h2,
      body: { pass: true, contentHash: pendItem.contentHash },
    });
    assert.equal(apFeat.status, 200);
    const apNote = await req(port, 'POST', `/api/crew-rooms/crew1/items/${noteItem.id}/review-house`, {
      headers: h2,
      body: { pass: true, contentHash: noteItem.contentHash },
    });
    assert.equal(apNote.status, 200);

    // Now /house/state on crew shows ONLY crew1 with those 2 passed items, sanitized and minimal!
    const afterPass = await req(port, 'GET', '/house/state', { headers: { Cookie: house.cookie } });
    assert.equal(afterPass.status, 200);
    assert.equal(afterPass.json.crew.length, 1);
    const room1 = afterPass.json.crew[0];
    assert.equal(room1.name, 'crew1');
    assert.equal(room1.roomCount, 2);
    assert.equal('box' in room1, false);
    assert.equal('live' in room1, false);
    assert.equal('href' in room1, false);
    assert.equal('leads' in room1, false);
    assert.equal('latestMedia' in room1, false);

    const featOut = room1.room.items.find((it) => it.id === pendItem.id);
    const noteOut = room1.room.items.find((it) => it.id === noteItem.id);
    assert.ok(featOut, 'approved feature item present');
    assert.equal(featOut.mediaSrc, `/house/crew-media/crew1/${pendItem.mediaSha}`);
    assert.equal('html' in featOut, false, 'raw html never sent to house');
    assert.equal('linkUrl' in featOut, false, 'view-only house screen omits external linkUrl');
    assert.equal('linkLabel' in featOut, false, 'view-only house screen omits unclickable linkLabel');
    assert.ok(noteOut && typeof noteOut.srcdoc === 'string');
    assert.ok(noteOut.srcdoc.includes('<p>Safe note HTML</p>'));
    assert.doesNotMatch(noteOut.srcdoc, /<script|evilNote|evil\.example/);
    for (const secret of ['PRIV_ONLY_TITLE', 'CREW2_SECRET_LOG', 'TAMPER_SELF', 'owner1']) {
      assert.equal(afterPass.text.includes(secret), false, `House state leaked ${secret}`);
    }

    // Compare against shared station /api/ship/state: exact same approved item IDs!
    const stSnap = await req(port, 'GET', '/api/ship/state', { headers: { Cookie: stationCookie } });
    assert.equal(stSnap.status, 200);
    const stCrew1 = stSnap.json.crew.find((c) => c.name === 'crew1');
    assert.deepEqual(
      room1.room.items.map((it) => it.id).sort(),
      stCrew1.room.items.map((it) => it.id).sort(),
    );

    // Media fetch succeeds ONLY for paired House cookie on 'crew', with strict security headers!
    const mediaOk = await req(port, 'GET', featOut.mediaSrc, { headers: { Cookie: house.cookie } });
    assert.equal(mediaOk.status, 200);
    assert.equal(mediaOk.headers['content-type'], 'image/jpeg');
    assert.equal(mediaOk.headers['content-security-policy'], "default-src 'none'");
    assert.equal(mediaOk.headers['x-content-type-options'], 'nosniff');
    assert.equal(mediaOk.headers['cache-control'], 'private, no-store');
    assert.equal(mediaOk.buf.equals(TINY_JPG), true);

    // Non-GET, private sha, wrong seat, extra segments, and ticket blob sha all refused!
    const ticketBlobSha = srv.app.store.blobs.put(Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]), clock);
    assert.equal((await req(port, 'POST', featOut.mediaSrc, { headers: { Cookie: house.cookie }, body: {} })).status, 405);
    assert.equal((await req(port, 'GET', `/house/crew-media/crew1/${privSha}`, { headers: { Cookie: house.cookie } })).status, 404);
    assert.equal((await req(port, 'GET', `/house/crew-media/crew2/${pendItem.mediaSha}`, { headers: { Cookie: house.cookie } })).status, 404);
    assert.equal((await req(port, 'GET', `/house/crew-media/crew1/${pendItem.mediaSha}/extra`, { headers: { Cookie: house.cookie } })).status, 404);
    assert.equal((await req(port, 'GET', `/house/crew-media/crew1/${ticketBlobSha}`, { headers: { Cookie: house.cookie } })).status, 404);

    // Non-house credentials CANNOT use /house/crew-media/...; house cookie CANNOT use /api/crew-rooms/...!
    for (const [label, hdrs] of [
      ['unauth', {}],
      ['human cookie', { Cookie: humanCookie }],
      ['station cookie', { Cookie: stationCookie }],
      ['seat token', { Authorization: `Bearer ${crew1Tok}` }],
      ['foreman token', { Authorization: `Bearer ${leadTok}` }],
      ['viewer token', { Authorization: `Bearer ${viewTok}` }],
      ['call_feed token', { Authorization: `Bearer ${feedTok}` }],
    ]) {
      const r = await req(port, 'GET', featOut.mediaSrc, { headers: hdrs });
      assert.equal(r.status, 401, `${label} must get 401 on /house/crew-media, got ${r.status}`);
    }
    assert.equal((await req(port, 'GET', `/api/crew-rooms/crew1/media/${pendItem.mediaSha}`, { headers: { Cookie: house.cookie } })).status, 401);
    assert.equal((await req(port, 'GET', '/api/crew-rooms/crew1', { headers: { Cookie: house.cookie } })).status, 401);

    // House page CSP allows the same seat-frame style hash as SHIP_CSP without unsafe-inline, and /house/house.js parses cleanly.
    const page = await req(port, 'GET', '/house');
    assert.equal(page.status, 200);
    assert.doesNotMatch(page.headers['content-security-policy'] || '', /unsafe-inline/);
    const hashMatch = /'sha256-[^']+'/.exec(SHIP_CSP);
    assert.ok(hashMatch, 'SHIP_CSP carries seat frame style hash');
    assert.ok((page.headers['content-security-policy'] || '').includes(hashMatch[0]));
    const jsRes = await req(port, 'GET', '/house/house.js');
    assert.equal(jsRes.status, 200);
    assert.equal(jsRes.text.includes('House view'), false, 'room headers do not repeat House view badge');
    new Function(jsRes.text);
  } finally {
    await srv.close();
  }
});

test('T543 slow canvas (2.5 s) does not delay crew approve, edit, or delete pushes, and preserves cached house panels', async () => {
  let clock = 1798172000000;
  let canvasDelayMs = 0;
  const cachedPanel = {
    surface: 'crew',
    panel: 'crew_wall_banner',
    by: 'crew1',
    title: 'Wall Banner',
    audience: 'house',
    ts: Math.floor(clock / 1000),
    widgets: [{ type: 'text', text: 'Cached canvas panel stays on wall' }],
  };
  const srv = makeServer({
    houseScreenInactivityMs: 60_000,
    houseHeartbeatMs: 250,
    houseCanvasPollMs: 60_000,
  }, {
    now: () => clock,
    fetchHousePanels: async (room) => {
      if (canvasDelayMs > 0) await new Promise((r) => setTimeout(r, canvasDelayMs));
      return room === 'crew' ? [cachedPanel] : [];
    },
  });
  const { port } = await srv.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  try {
    const humanCookie = await signInHuman(port, srv, 'owner1', clock);
    const crew1Tok = srv.app.store.tokens.mint('crew1', 'seat', clock);
    const crew2Tok = srv.app.store.tokens.mint('crew2', 'seat', clock);
    const h1 = { Authorization: `Bearer ${crew1Tok}` };
    const h2 = { Authorization: `Bearer ${crew2Tok}` };

    const house = await pairHouseScreen(port, origin, humanCookie, { name: 'Wall', room: 'crew' });
    const sse = await openSse(port, '/house/events', house.cookie);
    assert.equal(sse.status, 200);
    assert.ok(await waitFor(() => sse.events.some((e) => e.event === 'snapshot')));

    const add = await req(port, 'POST', '/api/crew-rooms/crew1/items', {
      headers: h1,
      body: { kind: 'shelf', title: 'FAST_PUSH_ITEM', body: 'Here now', linkUrl: 'https://example.org/x', linkLabel: 'Listen here', visibility: 'house_pending' },
    });
    assert.equal(add.status, 200);

    // Slow canvas down to 2500 ms: review, edit, and delete must all complete and push immediately (< 500 ms) while keeping cachedPanel!
    canvasDelayMs = 2500;

    const tRev = Date.now();
    const ap = await req(port, 'POST', `/api/crew-rooms/crew1/items/${add.json.item.id}/review-house`, {
      headers: h2,
      body: { pass: true, contentHash: add.json.item.contentHash },
    });
    const revElapsed = Date.now() - tRev;
    assert.equal(ap.status, 200);
    assert.ok(revElapsed < 500, `review-house must not wait for 2.5 s canvas (took ${revElapsed} ms)`);
    assert.ok(await waitFor(() => sse.events.some((e) => e.event === 'update' && e.data.includes('FAST_PUSH_ITEM')), 500));
    const apSnap = JSON.parse(sse.events.find((e) => e.event === 'update' && e.data.includes('FAST_PUSH_ITEM')).data);
    assert.equal(apSnap.panels.length, 1, 'cached canvas panel preserved on crew SSE push');
    assert.equal(apSnap.panels[0].title, 'Wall Banner');
    assert.equal(JSON.stringify(apSnap).includes('Listen here'), false, 'unclickable linkLabel omitted');

    const beforeDel = sse.events.length;
    const tDel = Date.now();
    const del = await req(port, 'DELETE', `/api/crew-rooms/crew1/items/${add.json.item.id}`, { headers: h1, body: {} });
    const delElapsed = Date.now() - tDel;
    assert.equal(del.status, 200);
    assert.ok(delElapsed < 500, `DELETE must not wait for 2.5 s canvas (took ${delElapsed} ms)`);
    assert.ok(await waitFor(() => sse.events.slice(beforeDel).some((e) => e.event === 'update'), 500));
    const delSnap = JSON.parse(sse.events.slice(beforeDel).find((e) => e.event === 'update').data);
    assert.deepEqual(delSnap.crew, []);
    assert.equal(delSnap.panels.length, 1, 'cached canvas panel still preserved after DELETE');

    sse.close();
  } finally {
    await srv.close();
  }
});

test('T543 cached panels are scoped to the room fetched for, and a late slow-canvas room move is dropped after room changes', async () => {
  let clock = 1798173000000;
  let releaseCrewFetch = null;
  let crewFetchGate = null;
  const bridgePanel = {
    surface: 'house',
    panel: 'bridge_only',
    by: 'crew1',
    title: 'BRIDGE_ONLY_PANEL',
    audience: 'house',
    ts: Math.floor(clock / 1000),
    widgets: [{ type: 'text', text: 'Only on Bridge' }],
  };
  const crewPanel = {
    surface: 'crew',
    panel: 'crew_only',
    by: 'crew1',
    title: 'CREW_ONLY_PANEL',
    audience: 'house',
    ts: Math.floor(clock / 1000),
    widgets: [{ type: 'text', text: 'Only on Crew' }],
  };

  const srv = makeServer({
    houseScreenInactivityMs: 60_000,
    houseHeartbeatMs: 250,
    houseCanvasPollMs: 60_000,
  }, {
    now: () => clock,
    fetchHousePanels: async (room) => {
      if (room === 'crew' && crewFetchGate) await crewFetchGate;
      if (room === 'bridge') return [bridgePanel];
      if (room === 'crew') return [crewPanel];
      return [];
    },
  });
  const { port } = await srv.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  try {
    const humanCookie = await signInHuman(port, srv, 'owner1', clock);
    const crew1Tok = srv.app.store.tokens.mint('crew1', 'seat', clock);
    const crew2Tok = srv.app.store.tokens.mint('crew2', 'seat', clock);
    const feedTok = srv.app.store.tokens.mint('desk1', 'call_feed', clock);
    const h1 = { Authorization: `Bearer ${crew1Tok}` };
    const h2 = { Authorization: `Bearer ${crew2Tok}` };

    // 1. Start on bridge (caches BRIDGE_ONLY_PANEL).
    const house = await pairHouseScreen(port, origin, humanCookie, { name: 'Wall', room: 'bridge' });
    const sse = await openSse(port, '/house/events', house.cookie);
    assert.equal(sse.status, 200);
    assert.ok(await waitFor(() => sse.events.some((e) => e.event === 'snapshot' && e.data.includes('BRIDGE_ONLY_PANEL'))));

    // Gate crew canvas fetch so moving bridge -> crew stays in flight while a crew room item is approved.
    crewFetchGate = new Promise((r) => { releaseCrewFetch = r; });
    const add = await req(port, 'POST', '/api/crew-rooms/crew1/items', {
      headers: h1,
      body: { kind: 'log', title: 'CREW_DURING_MOVE', body: 'Hello crew', visibility: 'house_pending' },
    });
    assert.equal(add.status, 200);

    // Move bridge -> crew (in flight, waiting on crewFetchGate).
    const moveToCrewPromise = req(port, 'POST', `/api/house-screens/${house.id}/room`, {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { room: 'crew' },
    });
    // Wait a tick for the DB room update and slow canvas fetch to start.
    await new Promise((r) => setTimeout(r, 40));

    // Approve crew item while crew canvas fetch is still pending:
    // pushHouseRoomUpdates('crew') MUST NOT reuse bridge's cached BRIDGE_ONLY_PANEL under room === 'crew'!
    const beforeApCount = sse.events.length;
    const ap = await req(port, 'POST', `/api/crew-rooms/crew1/items/${add.json.item.id}/review-house`, {
      headers: h2,
      body: { pass: true, contentHash: add.json.item.contentHash },
    });
    assert.equal(ap.status, 200);
    assert.ok(await waitFor(() => sse.events.slice(beforeApCount).some((e) => e.event === 'update')));
    const midMoveSnap = JSON.parse(sse.events.slice(beforeApCount).find((e) => e.event === 'update').data);
    assert.equal(midMoveSnap.screen.room, 'crew');
    assert.equal(midMoveSnap.panels.length, 0, 'old bridge panels must never be sent under crew');
    assert.equal(JSON.stringify(midMoveSnap).includes('BRIDGE_ONLY_PANEL'), false);
    assert.equal(midMoveSnap.crew.length, 1);

    // 2. While the first move (-> crew) is STILL awaiting the slow canvas, move away to logs (fast)!
    const beforeLogsCount = sse.events.length;
    const moveToLogs = await req(port, 'POST', `/api/house-screens/${house.id}/room`, {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { room: 'logs' },
    });
    assert.equal(moveToLogs.status, 200);
    assert.ok(await waitFor(() => sse.events.slice(beforeLogsCount).some((e) => e.event === 'update')));
    const logsSnap = JSON.parse(sse.events.slice(beforeLogsCount).find((e) => e.event === 'update').data);
    assert.equal(logsSnap.screen.room, 'logs');
    assert.deepEqual(logsSnap.crew, []);

    // Now release the late slow crew canvas fetch from the first move!
    const countAfterLogs = sse.events.length;
    releaseCrewFetch();
    const moveToCrewRes = await moveToCrewPromise;
    assert.equal(moveToCrewRes.status, 200);
    await new Promise((r) => setTimeout(r, 80));

    // The late crew answer MUST be dropped: no update event reverting the screen to crew!
    const lateEvents = sse.events.slice(countAfterLogs).filter((e) => e.event === 'update');
    assert.equal(lateEvents.length, 0, `late slow-canvas move must be dropped, got: ${JSON.stringify(lateEvents)}`);

    sse.close();
  } finally {
    if (releaseCrewFetch) releaseCrewFetch();
    await srv.close();
  }
});

test('T543 live SSE updates: approve appears, edit anti-swap/delete removes immediately, room switch clears crew and media', async () => {
  let clock = 1798171000000;
  const srv = makeServer({
    houseScreenInactivityMs: 60_000,
    houseHeartbeatMs: 250,
    houseCanvasPollMs: 60_000, // high poll interval so updates MUST come from immediate push
  }, {
    now: () => clock,
    fetchHousePanels: async () => [],
  });
  const { port } = await srv.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  try {
    const humanCookie = await signInHuman(port, srv, 'owner1', clock);
    const crew1Tok = srv.app.store.tokens.mint('crew1', 'seat', clock);
    const crew2Tok = srv.app.store.tokens.mint('crew2', 'seat', clock);
    const feedTok = srv.app.store.tokens.mint('desk1', 'call_feed', clock);
    const h1 = { Authorization: `Bearer ${crew1Tok}` };
    const h2 = { Authorization: `Bearer ${crew2Tok}` };

    const house = await pairHouseScreen(port, origin, humanCookie, { name: 'Spare', room: 'crew' });
    const sse = await openSse(port, '/house/events', house.cookie);
    assert.equal(sse.status, 200);
    assert.ok(await waitFor(() => sse.events.some((e) => e.event === 'snapshot')));

    // 1. Adding private and pending items sends nothing about them to the House SSE stream.
    const priv = await req(port, 'POST', '/api/crew-rooms/crew1/items', {
      headers: h1,
      body: { kind: 'log', title: 'LIVE_PRIV_NOLEAK', body: 'SECRET' },
    });
    assert.equal(priv.status, 200);
    const pend = await req(port, 'POST', '/api/crew-rooms/crew1/items', {
      headers: h1,
      body: {
        kind: 'shelf',
        title: 'LIVE_SHELF_ITEM',
        body: 'Draft text',
        visibility: 'house_pending',
        media: { type: 'image/jpeg', data: TINY_JPG.toString('base64'), alt: 'Shelf pic' },
      },
    });
    assert.equal(pend.status, 200);
    const itemId = pend.json.item.id;
    const sha = pend.json.item.mediaSha;
    const mediaPath = `/house/crew-media/crew1/${sha}`;

    // 2. Approving pushes immediate SSE update containing LIVE_SHELF_ITEM.
    const ap = await req(port, 'POST', `/api/crew-rooms/crew1/items/${itemId}/review-house`, {
      headers: h2,
      body: { pass: true, contentHash: pend.json.item.contentHash },
    });
    assert.equal(ap.status, 200);
    assert.ok(await waitFor(() => sse.events.some((e) => e.event === 'update' && e.data.includes('LIVE_SHELF_ITEM'))));
    assert.equal((await req(port, 'GET', mediaPath, { headers: { Cookie: house.cookie } })).status, 200);

    // 3. Editing the approved item resets visibility to 'his' (anti-swap) and immediately removes it from House SSE & media!
    const beforeEditCount = sse.events.length;
    const ed = await req(port, 'PUT', `/api/crew-rooms/crew1/items/${itemId}`, {
      headers: h1,
      body: { title: 'EDITED_NOW_PRIVATE', body: 'Changed after review' },
    });
    assert.equal(ed.status, 200);
    assert.ok(await waitFor(() => sse.events.slice(beforeEditCount).some((e) => e.event === 'update')));
    const afterEditEv = sse.events.slice(beforeEditCount).find((e) => e.event === 'update');
    assert.equal(afterEditEv.data.includes('LIVE_SHELF_ITEM'), false);
    assert.equal(afterEditEv.data.includes('EDITED_NOW_PRIVATE'), false);
    assert.equal((await req(port, 'GET', mediaPath, { headers: { Cookie: house.cookie } })).status, 404);

    // 4. Re-submit and re-approve, then move screen to 'bridge' -> crew clears immediately and media returns 404!
    const resub = await req(port, 'PUT', `/api/crew-rooms/crew1/items/${itemId}`, {
      headers: h1,
      body: { title: 'REAPPROVED_ITEM', visibility: 'house_pending' },
    });
    assert.equal(resub.status, 200);
    const reap = await req(port, 'POST', `/api/crew-rooms/crew1/items/${itemId}/review-house`, {
      headers: h2,
      body: { pass: true, contentHash: resub.json.item.contentHash },
    });
    assert.equal(reap.status, 200);
    assert.ok(await waitFor(() => sse.events.some((e) => e.event === 'update' && e.data.includes('REAPPROVED_ITEM'))));
    assert.equal((await req(port, 'GET', mediaPath, { headers: { Cookie: house.cookie } })).status, 200);

    const beforeMoveCount = sse.events.length;
    const mv = await req(port, 'POST', `/api/house-screens/${house.id}/room`, {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { room: 'bridge' },
    });
    assert.equal(mv.status, 200);
    assert.ok(await waitFor(() => sse.events.slice(beforeMoveCount).some((e) => e.event === 'update')));
    const afterMoveSnap = JSON.parse(sse.events.slice(beforeMoveCount).find((e) => e.event === 'update').data);
    assert.equal(afterMoveSnap.screen.room, 'bridge');
    assert.deepEqual(afterMoveSnap.crew, []);
    assert.equal((await req(port, 'GET', mediaPath, { headers: { Cookie: house.cookie } })).status, 404);

    // 5. Move back to 'crew', then DELETE item -> immediately removed from House SSE & media!
    const mvBack = await req(port, 'POST', `/api/house-screens/${house.id}/room`, {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { room: 'crew' },
    });
    assert.equal(mvBack.status, 200);
    assert.equal((await req(port, 'GET', mediaPath, { headers: { Cookie: house.cookie } })).status, 200);

    const beforeDelCount = sse.events.length;
    const del = await req(port, 'DELETE', `/api/crew-rooms/crew1/items/${itemId}`, {
      headers: h1,
      body: {},
    });
    assert.equal(del.status, 200);
    assert.ok(await waitFor(() => sse.events.slice(beforeDelCount).some((e) => e.event === 'update')));
    const afterDelSnap = JSON.parse(sse.events.slice(beforeDelCount).find((e) => e.event === 'update').data);
    assert.deepEqual(afterDelSnap.crew, []);
    assert.equal((await req(port, 'GET', mediaPath, { headers: { Cookie: house.cookie } })).status, 404);

    // Verify zero private leak in the entire SSE history.
    const allSseText = sse.events.map((e) => e.data).join('\n');
    assert.equal(allSseText.includes('LIVE_PRIV_NOLEAK'), false);
    assert.equal(allSseText.includes('EDITED_NOW_PRIVATE'), false);

    // 6. Revoked House screen gets 401 + cookie clear on /house/crew-media too.
    const rev = await req(port, 'POST', `/api/house-screens/${house.id}/revoke`, {
      headers: { Cookie: humanCookie, Origin: origin },
      body: {},
    });
    assert.equal(rev.status, 200);
    sse.close();
    const afterRev = await req(port, 'GET', mediaPath, { headers: { Cookie: house.cookie } });
    assert.equal(afterRev.status, 401);
    assert.equal(afterRev.json.code, 'screen_revoked');
    const clearCk = Array.isArray(afterRev.headers['set-cookie']) ? afterRev.headers['set-cookie'][0] : afterRev.headers['set-cookie'];
    assert.match(clearCk, /Max-Age=0/);

    // 7. Expired House screen gets 401 screen_expired + cookie clear on /house/crew-media too.
    const house2 = await pairHouseScreen(port, origin, humanCookie, { name: 'Hall', room: 'crew' });
    clock += 61_000;
    const afterExp = await req(port, 'GET', mediaPath, { headers: { Cookie: house2.cookie } });
    assert.equal(afterExp.status, 401);
    assert.equal(afterExp.json.code, 'screen_expired');
    const clearCk2 = Array.isArray(afterExp.headers['set-cookie']) ? afterExp.headers['set-cookie'][0] : afterExp.headers['set-cookie'];
    assert.match(clearCk2, /Max-Age=0/);
  } finally {
    await srv.close();
  }
});
