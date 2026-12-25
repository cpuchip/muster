import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { makeServer } from '../src/server.mjs';
import { MAX_ITEMS_PER_ROOM } from '../src/crew-rooms.mjs';
import { SHIP_CSP, seatFrameSrcdoc } from '../src/ship.mjs';

const HUMAN = { name: 'owner1', role: 'human' };

async function signInHuman(baseUrl, srv, opts = {}) {
  const code = srv.app.store.human.signinCode(HUMAN.name, Date.now(), undefined, opts);
  const r = await fetch(`${baseUrl}/signin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `code=${encodeURIComponent(code)}`,
    redirect: 'manual',
  });
  assert.equal(r.status, 303);
  const m = /muster_session=([^;]+)/.exec(r.headers.get('set-cookie') || '');
  assert.ok(m, 'expected session cookie');
  return `muster_session=${m[1]}`;
}

function setupBoard() {
  let clock = 1_760_100_000_000;
  const now = () => { clock += 1000; return clock; };
  const srv = makeServer({ db: ':memory:' }, { now });
  const app = srv.app;
  const foremanTok = app.store.tokens.mint('foreman1', 'foreman');
  const seat1Tok = app.store.tokens.mint('crew1', 'seat');
  const seat2Tok = app.store.tokens.mint('crew2', 'seat');
  const viewerTok = app.store.tokens.mint('stage1', 'viewer');
  assert.equal(app.api(HUMAN, 'POST', '/api/projects', { name: 'Atlas', lead: 'foreman1' }).status, 200);
  app.api({ name: 'crew1', role: 'seat' }, 'POST', '/api/heartbeat', { box: 'node-alpha', vendor: 'test' });
  app.api({ name: 'crew2', role: 'seat' }, 'POST', '/api/heartbeat', { box: 'node-beta', vendor: 'test' });
  return { srv, app, foremanTok, seat1Tok, seat2Tok, viewerTok };
}

test('T513 access walls: per-seat ownership, private isolation, second-seat house review, and anti-swap reset', async () => {
  const { srv, foremanTok, seat1Tok, seat2Tok, viewerTok } = setupBoard();
  const { port } = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  try {
    const auth = (tok) => ({ Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' });

    // 1. Signed-out -> 401; viewer -> 403
    assert.equal((await fetch(`${base}/api/crew-rooms/crew1`)).status, 401);
    assert.equal((await fetch(`${base}/api/crew-rooms/crew1`, { headers: { Authorization: `Bearer ${viewerTok}` } })).status, 403);

    // 2. crew1 adds an unmarked private log item -> defaults to visibility: 'his'
    const addPrivate = await fetch(`${base}/api/crew-rooms/crew1/items`, {
      method: 'POST',
      headers: auth(seat1Tok),
      body: JSON.stringify({ kind: 'log', title: 'Quiet evening check', body: 'Kept the lamps steady.' }),
    });
    assert.equal(addPrivate.status, 200);
    const privItem = (await addPrivate.json()).item;
    assert.equal(privItem.visibility, 'his');
    assert.equal(privItem.reviewedBy, null);

    // 3. Another seat (crew2) and foreman CANNOT read crew1's private item or write/delete in crew1's room
    assert.equal((await fetch(`${base}/api/crew-rooms/crew1`, { headers: auth(seat2Tok) })).status, 403);
    assert.equal((await fetch(`${base}/api/crew-rooms/crew1`, { headers: auth(foremanTok) })).status, 403);
    assert.equal((await fetch(`${base}/api/crew-rooms/crew1/items`, {
      method: 'POST', headers: auth(seat2Tok), body: JSON.stringify({ kind: 'log', title: 'Intruder' }),
    })).status, 403);
    assert.equal((await fetch(`${base}/api/crew-rooms/crew1/items`, {
      method: 'POST', headers: auth(foremanTok), body: JSON.stringify({ kind: 'log', title: 'Foreman write' }),
    })).status, 403);
    assert.equal((await fetch(`${base}/api/crew-rooms/crew1/items/${privItem.id}`, {
      method: 'PUT', headers: auth(foremanTok), body: JSON.stringify({ title: 'Changed' }),
    })).status, 403);
    assert.equal((await fetch(`${base}/api/crew-rooms/crew1/items/${privItem.id}`, {
      method: 'DELETE', headers: auth(seat2Tok),
    })).status, 403);
    assert.equal((await fetch(`${base}/api/crew-rooms/crew1/items/${privItem.id}`, {
      method: 'DELETE', headers: auth(foremanTok),
    })).status, 403);

    // 4. Author cannot mark an item 'house' directly
    const directHouse = await fetch(`${base}/api/crew-rooms/crew1/items`, {
      method: 'POST',
      headers: auth(seat1Tok),
      body: JSON.stringify({ kind: 'shelf', title: 'Direct house attempt', visibility: 'house' }),
    });
    assert.equal(directHouse.status, 403);

    // 5. Author submits shelf item as 'house_pending' with a picture
    const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    const addShelf = await fetch(`${base}/api/crew-rooms/crew1/items`, {
      method: 'POST',
      headers: auth(seat1Tok),
      body: JSON.stringify({
        kind: 'shelf',
        title: 'Harbor lantern v1',
        body: 'Built and tested.',
        visibility: 'house_pending',
        media: { type: 'image/jpeg', data: fakeJpg.toString('base64'), alt: 'Lantern still' },
      }),
    });
    assert.equal(addShelf.status, 200);
    const shelfItem = (await addShelf.json()).item;
    assert.equal(shelfItem.visibility, 'house_pending');
    assert.ok(shelfItem.mediaSrc);

    // 6. crew2 can see ONLY the house_pending item (never privItem!), and crew1 cannot self-approve
    const peerRead = await (await fetch(`${base}/api/crew-rooms/crew1`, { headers: auth(seat2Tok) })).json();
    assert.equal(peerRead.items.length, 1);
    assert.equal(peerRead.items[0].id, shelfItem.id);
    assert.equal((await fetch(`${base}/api/crew-rooms/crew1/items/${shelfItem.id}/review-house`, {
      method: 'POST', headers: auth(seat1Tok), body: JSON.stringify({ pass: true, contentHash: shelfItem.contentHash }),
    })).status, 403);

    // 7. crew2 approves house_pending -> visibility becomes 'house' with reviewedBy/reviewedAt
    const approve = await fetch(`${base}/api/crew-rooms/crew1/items/${shelfItem.id}/review-house`, {
      method: 'POST', headers: auth(seat2Tok), body: JSON.stringify({ pass: true, contentHash: shelfItem.contentHash }),
    });
    assert.equal(approve.status, 200);
    const approved = (await approve.json()).item;
    assert.equal(approved.visibility, 'house');
    assert.equal(approved.reviewedBy, 'crew2');
    assert.ok(approved.reviewedAt > 0);

    // 8. Anti-swap rule: crew1 edits the approved item -> visibility resets to 'his' and review clears!
    const editRes = await fetch(`${base}/api/crew-rooms/crew1/items/${shelfItem.id}`, {
      method: 'PUT',
      headers: auth(seat1Tok),
      body: JSON.stringify({ body: 'Swapped text after review.' }),
    });
    assert.equal(editRes.status, 200);
    const edited = (await editRes.json()).item;
    assert.equal(edited.visibility, 'his');
    assert.equal(edited.reviewedBy, null);
    assert.equal(edited.reviewedAt, null);

    // Media serves behind signed-in human cookie with strict CSP and nosniff, and refuses unrelated seat now that it's 'his'
    assert.equal((await fetch(`${base}${edited.mediaSrc}`, { headers: auth(seat2Tok) })).status, 404);
    const cookie = await signInHuman(base, srv);
    const mediaRes = await fetch(`${base}${edited.mediaSrc}`, { headers: { Cookie: cookie } });
    assert.equal(mediaRes.status, 200);
    assert.equal(mediaRes.headers.get('content-type'), 'image/jpeg');
    assert.equal(mediaRes.headers.get('content-security-policy'), "default-src 'none'");
    assert.equal(mediaRes.headers.get('x-content-type-options'), 'nosniff');
  } finally {
    srv.server?.closeAllConnections?.();
    await srv.close();
  }
});

test('T513 takedown, limits, sandboxed HTML notes, and empty rooms in /api/ship/state', async () => {
  const { srv, seat1Tok } = setupBoard();
  const { port } = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  try {
    const auth = { Authorization: `Bearer ${seat1Tok}`, 'Content-Type': 'application/json' };

    // Validation limits: bad linkUrl, oversized title, oversized html
    assert.equal((await fetch(`${base}/api/crew-rooms/crew1/items`, {
      method: 'POST', headers: auth, body: JSON.stringify({ kind: 'freetime', title: 'Bad link', linkUrl: 'javascript:alert(1)' }),
    })).status, 400);
    assert.equal((await fetch(`${base}/api/crew-rooms/crew1/items`, {
      method: 'POST', headers: auth, body: JSON.stringify({ kind: 'log', title: 'x'.repeat(161) }),
    })).status, 400);
    assert.equal((await fetch(`${base}/api/crew-rooms/crew1/items`, {
      method: 'POST', headers: auth, body: JSON.stringify({ kind: 'note', title: 'Huge', html: '<p>' + 'a'.repeat(17000) + '</p>' }),
    })).status, 413);

    // Sandboxed HTML note strips scripts and event handlers in snapshot srcdoc
    const noteRes = await fetch(`${base}/api/crew-rooms/crew1/items`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        kind: 'note',
        title: 'Bench sketch',
        html: '<p onclick="evil()">Calm note</p><script>alert(1)</script><img src="http://evil/x">',
      }),
    });
    assert.equal(noteRes.status, 200);
    const noteId = (await noteRes.json()).item.id;

    const cookie = await signInHuman(base, srv);
    const snap1 = await (await fetch(`${base}/api/ship/state`, { headers: { Cookie: cookie } })).json();
    const c1 = snap1.crew.find((c) => c.name === 'crew1');
    const c2 = snap1.crew.find((c) => c.name === 'crew2');
    assert.equal(c1.roomCount, 1);
    assert.ok(c1.room.items[0].srcdoc.includes('Calm note'));
    assert.ok(!c1.room.items[0].srcdoc.includes('<script'));
    assert.ok(!c1.room.items[0].srcdoc.includes('onclick'));
    assert.ok(!c1.room.items[0].srcdoc.includes('<img'));
    assert.equal(c2.roomCount, 0, 'empty room stays empty and asks for nothing');
    assert.deepEqual(c2.room.items, []);

    // A seat with active tickets and notes but no explicit room items shows nothing in its room (never auto-filled)
    const tAuto = srv.app.api({ name: 'foreman1', role: 'foreman' }, 'POST', '/api/tickets', {
      title: 'Private ticket work', why: 'Should never auto-fill room', project: 'Atlas', worker: 'crew2',
    }).body.ticket.id;
    srv.app.api({ name: 'crew2', role: 'seat' }, 'POST', `/api/tickets/${tAuto}/claim`, {});
    srv.app.api({ name: 'crew2', role: 'seat' }, 'POST', `/api/tickets/${tAuto}/note`, { text: 'Internal work note' });
    const snapAuto = await (await fetch(`${base}/api/ship/state`, { headers: { Cookie: cookie } })).json();
    const c2After = snapAuto.crew.find((c) => c.name === 'crew2');
    assert.equal(c2After.name, 'crew2');
    assert.equal(c2After.roomCount, 0, 'seat with no yes / no room items stays empty even with tickets and notes');
    assert.deepEqual(c2After.room.items, []);

    // Instant takedown removes the item immediately
    const del = await fetch(`${base}/api/crew-rooms/crew1/items/${noteId}`, { method: 'DELETE', headers: auth });
    assert.equal(del.status, 200);
    const snap2 = await (await fetch(`${base}/api/ship/state`, { headers: { Cookie: cookie } })).json();
    assert.equal(snap2.crew.find((c) => c.name === 'crew1').roomCount, 0);

    // Per-room item cap (MAX_ITEMS_PER_ROOM)
    for (let i = 0; i < MAX_ITEMS_PER_ROOM; i++) {
      const r = await fetch(`${base}/api/crew-rooms/crew1/items`, {
        method: 'POST', headers: auth, body: JSON.stringify({ kind: 'log', title: `Entry ${i}` }),
      });
      assert.equal(r.status, 200);
    }
    const over = await fetch(`${base}/api/crew-rooms/crew1/items`, {
      method: 'POST', headers: auth, body: JSON.stringify({ kind: 'log', title: 'One too many' }),
    });
    assert.equal(over.status, 400);
  } finally {
    srv.server?.closeAllConnections?.();
    await srv.close();
  }
});

test('T513 House view filters on the server (state + SSE stream), strips empty-room metadata, and drops revoked items live', async () => {
  const srv = makeServer({ db: ':memory:' }, {});
  const { port } = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  const ac = new AbortController();
  try {
    const tCrew1 = srv.app.store.tokens.mint('crew1', 'seat', Date.now());
    const tCrew2 = srv.app.store.tokens.mint('crew2', 'seat', Date.now());
    const tCrew3 = srv.app.store.tokens.mint('crew3', 'seat', Date.now());
    srv.app.store.tokens.mint('foreman1', 'foreman', Date.now());
    srv.app.api({ name: 'foreman1', role: 'foreman' }, 'POST', '/api/projects', { name: 'Atlas', lead: 'crew3' });
    // Give crew3 live presence, project lead, and an open ticket, but NO house yes.
    srv.app.api({ name: 'foreman1', role: 'foreman' }, 'POST', '/api/tickets', {
      title: 'Internal work', why: 'Never in house empty room', project: 'Atlas', worker: 'crew3',
    });

    const h1 = { 'Content-Type': 'application/json', Authorization: `Bearer ${tCrew1}` };
    const h2 = { 'Content-Type': 'application/json', Authorization: `Bearer ${tCrew2}` };
    const h3 = { 'Content-Type': 'application/json', Authorization: `Bearer ${tCrew3}` };

    // crew1: one private ('his') item, one pending ('house_pending') item, one approved ('house') item.
    const rPriv = await fetch(`${base}/api/crew-rooms/crew1/items`, {
      method: 'POST', headers: h1,
      body: JSON.stringify({ kind: 'note', title: 'PRIV_TITLE_77', body: 'PRIV_MARKER_ALPHA', html: '<p>PRIV_HTML_ALPHA</p>' }),
    });
    assert.equal(rPriv.status, 200);

    const rPend = await fetch(`${base}/api/crew-rooms/crew1/items`, {
      method: 'POST', headers: h1,
      body: JSON.stringify({ kind: 'note', title: 'PEND_TITLE_88', body: 'PEND_MARKER_BETA', html: '<p>PEND_HTML_BETA</p>', visibility: 'house_pending' }),
    });
    assert.equal(rPend.status, 200);

    const rPub = await fetch(`${base}/api/crew-rooms/crew1/items`, {
      method: 'POST', headers: h1,
      body: JSON.stringify({ kind: 'shelf', title: 'PUB_TITLE_99', body: 'PUB_MARKER_GAMMA', visibility: 'house_pending' }),
    });
    assert.equal(rPub.status, 200);
    const pubItem = (await rPub.json()).item;
    const pubId = pubItem.id;
    const rev = await fetch(`${base}/api/crew-rooms/crew1/items/${pubId}/review-house`, {
      method: 'POST', headers: h2, body: JSON.stringify({ pass: true, contentHash: pubItem.contentHash }),
    });
    assert.equal(rev.status, 200);

    // crew3: private item only (no house yes).
    await fetch(`${base}/api/crew-rooms/crew3/items`, {
      method: 'POST', headers: h3,
      body: JSON.stringify({ kind: 'log', title: 'CREW3_PRIV_TITLE', body: 'CREW3_PRIV_BODY' }),
    });

    const cookie = await signInHuman(base, srv);

    // 1. /api/ship/state?view=house sends ONLY isEffectiveHouse items: zero private/pending markers anywhere.
    const houseRes = await fetch(`${base}/api/ship/state?view=house`, { headers: { Cookie: cookie } });
    assert.equal(houseRes.status, 200);
    const houseRaw = await houseRes.text();
    const houseSnap = JSON.parse(houseRaw);
    assert.equal(houseSnap.houseView, true);
    for (const marker of ['PRIV_TITLE_77', 'PRIV_MARKER_ALPHA', 'PRIV_HTML_ALPHA', 'PEND_TITLE_88', 'PEND_MARKER_BETA', 'PEND_HTML_BETA', 'CREW3_PRIV_TITLE', 'CREW3_PRIV_BODY']) {
      assert.ok(!houseRaw.includes(marker), `House state must not contain ${marker}`);
    }
    assert.ok(houseRaw.includes('PUB_MARKER_GAMMA'), 'House state includes approved house item');
    const hc1 = houseSnap.crew.find((c) => c.name === 'crew1');
    assert.equal(hc1.roomCount, 1, 'House roomCount counts only effective house items');
    assert.equal(hc1.room.items.length, 1);

    // 2. Room without a yes in House view sends name and nothing else (no live, lastSeen, leads, openCount, href, latestMedia).
    const hc3 = houseSnap.crew.find((c) => c.name === 'crew3');
    assert.ok(hc3, 'crew3 present by name');
    assert.equal(hc3.name, 'crew3');
    assert.equal(hc3.roomCount, 0);
    assert.deepEqual(hc3.room.items, []);
    assert.equal(hc3.live, undefined, 'no live flag on unapproved room in House view');
    assert.equal(hc3.lastSeen, undefined, 'no lastSeen on unapproved room in House view');
    assert.equal(hc3.leads, undefined, 'no leads on unapproved room in House view');
    assert.equal(hc3.openCount, undefined, 'no openCount on unapproved room in House view');
    assert.equal(hc3.href, undefined, 'no Seat page href on unapproved room in House view');
    assert.equal(hc3.latestMedia, undefined, 'no latestMedia on unapproved room in House view');

    // 3. Signed-in human state (no ?view=house) still receives all items and full crew metadata.
    const fullSnap = await (await fetch(`${base}/api/ship/state`, { headers: { Cookie: cookie } })).json();
    assert.equal(fullSnap.houseView, false);
    assert.equal(fullSnap.crew.find((c) => c.name === 'crew1').roomCount, 3);
    const fc3 = fullSnap.crew.find((c) => c.name === 'crew3');
    assert.equal(fc3.roomCount, 1);
    assert.deepEqual(fc3.leads, ['Atlas']);
    assert.equal(fc3.href, '/s/crew3');

    // 4. /ship/events?view=house SSE stream: initial snapshot + live updates never leak private/pending markers,
    //    and taking a yes back removes the item immediately on the stream.
    const sseRes = await fetch(`${base}/ship/events?view=house`, { headers: { Cookie: cookie }, signal: ac.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const nextEvent = async () => {
      while (true) {
        const idx = buf.indexOf('\n\n');
        if (idx >= 0) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const evLine = chunk.split('\n').find((l) => l.startsWith('event: '));
          const dataLine = chunk.split('\n').find((l) => l.startsWith('data: '));
          if (dataLine) return { event: evLine ? evLine.slice(7) : '', raw: dataLine.slice(6), data: JSON.parse(dataLine.slice(6)) };
          continue;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error('SSE closed early');
        buf += dec.decode(value, { stream: true });
      }
    };

    const ev0 = await nextEvent();
    assert.equal(ev0.event, 'snapshot');
    assert.equal(ev0.data.houseView, true);
    assert.ok(!ev0.raw.includes('PRIV_MARKER_ALPHA'));
    assert.ok(!ev0.raw.includes('PEND_MARKER_BETA'));
    assert.ok(ev0.raw.includes('PUB_MARKER_GAMMA'));

    // Live update: add a new private item and a new pending item; neither may appear on the House SSE stream.
    await fetch(`${base}/api/crew-rooms/crew1/items`, {
      method: 'POST', headers: h1,
      body: JSON.stringify({ kind: 'log', title: 'LIVE_PRIV_TITLE', body: 'LIVE_PRIV_MARKER_DELTA' }),
    });
    const ev1 = await nextEvent();
    assert.equal(ev1.event, 'update');
    assert.ok(!ev1.raw.includes('LIVE_PRIV_MARKER_DELTA'), 'live private item must not reach House SSE');
    assert.ok(!ev1.raw.includes('PRIV_MARKER_ALPHA'));
    assert.ok(!ev1.raw.includes('PEND_MARKER_BETA'));

    await fetch(`${base}/api/crew-rooms/crew1/items`, {
      method: 'POST', headers: h1,
      body: JSON.stringify({ kind: 'log', title: 'LIVE_PEND_TITLE', body: 'LIVE_PEND_MARKER_EPSILON', visibility: 'house_pending' }),
    });
    const ev2 = await nextEvent();
    assert.equal(ev2.event, 'update');
    assert.ok(!ev2.raw.includes('LIVE_PEND_MARKER_EPSILON'), 'live pending item must not reach House SSE');

    // Seat takes its yes back (PUT visibility: 'his') while House view is open -> item disappears on stream immediately.
    const revoke = await fetch(`${base}/api/crew-rooms/crew1/items/${pubId}`, {
      method: 'PUT', headers: h1,
      body: JSON.stringify({ kind: 'shelf', title: 'PUB_TITLE_99', body: 'PUB_MARKER_GAMMA', visibility: 'his' }),
    });
    assert.equal(revoke.status, 200);
    const ev3 = await nextEvent();
    assert.equal(ev3.event, 'update');
    assert.ok(!ev3.raw.includes('PUB_MARKER_GAMMA'), 'revoked item must disappear from House SSE immediately');
    assert.equal(ev3.data.crew.find((c) => c.name === 'crew1').roomCount, 0);

  } finally {
    ac.abort();
    srv.server?.closeAllConnections?.();
    await srv.close();
  }
});

test('T513 review-house requires matching contentHash (400 missing, 409 changed on pre-approval edit)', async () => {
  const srv = makeServer({ db: ':memory:' }, {});
  const { port } = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  const ac = new AbortController();
  try {
    const tAnn = srv.app.store.tokens.mint('ann', 'seat', Date.now());
    const tBen = srv.app.store.tokens.mint('ben', 'seat', Date.now());
    const hAnn = { 'Content-Type': 'application/json', Authorization: `Bearer ${tAnn}` };
    const hBen = { 'Content-Type': 'application/json', Authorization: `Bearer ${tBen}` };

    // ann posts a harmless waiting item
    const created = await (await fetch(`${base}/api/crew-rooms/ann/items`, {
      method: 'POST', headers: hAnn,
      body: JSON.stringify({ kind: 'note', title: 'Harmless', body: 'A harmless text', visibility: 'house_pending' }),
    })).json();
    const id = created.item.id;

    // ben reads ann's waiting item and records its contentHash
    const read1 = await (await fetch(`${base}/api/crew-rooms/ann`, { headers: hBen })).json();
    assert.equal(read1.items.length, 1);
    const readHash = read1.items[0].contentHash;
    assert.ok(readHash);

    // Missing contentHash is 400 for both yes (pass: true) and no (pass: false)
    assert.equal((await fetch(`${base}/api/crew-rooms/ann/items/${id}/review-house`, {
      method: 'POST', headers: hBen, body: JSON.stringify({ pass: true }),
    })).status, 400);
    assert.equal((await fetch(`${base}/api/crew-rooms/ann/items/${id}/review-house`, {
      method: 'POST', headers: hBen, body: JSON.stringify({ pass: false }),
    })).status, 400);

    // Before ben answers, ann edits the text and leaves it house_pending
    const edit = await fetch(`${base}/api/crew-rooms/ann/items/${id}`, {
      method: 'PUT', headers: hAnn,
      body: JSON.stringify({ kind: 'note', title: 'Harmless', body: 'Changed text nobody read', visibility: 'house_pending' }),
    });
    assert.equal(edit.status, 200);
    const newHash = (await edit.json()).item.contentHash;
    assert.notEqual(newHash, readHash);

    // ben's yes against the old contentHash returns 409 changed and saves nothing
    const staleYes = await fetch(`${base}/api/crew-rooms/ann/items/${id}/review-house`, {
      method: 'POST', headers: hBen, body: JSON.stringify({ pass: true, contentHash: readHash }),
    });
    assert.equal(staleYes.status, 409);
    const staleBody = await staleYes.json();
    assert.equal(staleBody.code, 'changed');

    // Item is still house_pending with no reviewedBy
    const read2 = await (await fetch(`${base}/api/crew-rooms/ann`, { headers: hBen })).json();
    assert.equal(read2.items[0].visibility, 'house_pending');
    assert.equal(read2.items[0].reviewedBy, null);

    // Approving with the current contentHash succeeds and includes plain-word audience
    const goodYes = await fetch(`${base}/api/crew-rooms/ann/items/${id}/review-house`, {
      method: 'POST', headers: hBen, body: JSON.stringify({ pass: true, contentHash: newHash }),
    });
    assert.equal(goodYes.status, 200);
    const goodItem = (await goodYes.json()).item;
    assert.equal(goodItem.visibility, 'house');
    assert.equal(goodItem.audience, 'Also on shared house screens, after another seat has read it');
  } finally {
    srv.server?.closeAllConnections?.();
    await srv.close();
  }
});

test('T513 shared station gets only house items and loses signed-in-only items live when marked station', async () => {
  const srv = makeServer({ db: ':memory:' }, {});
  const { port } = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  const ac = new AbortController();
  try {
    const t1 = srv.app.store.tokens.mint('crew1', 'seat', Date.now());
    const t2 = srv.app.store.tokens.mint('crew2', 'seat', Date.now());
    const h1 = { 'Content-Type': 'application/json', Authorization: `Bearer ${t1}` };
    const h2 = { 'Content-Type': 'application/json', Authorization: `Bearer ${t2}` };

    const privJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x01, 0xff, 0xd9]);
    const pubJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x02, 0xff, 0xd9]);

    const privRes = await (await fetch(`${base}/api/crew-rooms/crew1/items`, {
      method: 'POST', headers: h1,
      body: JSON.stringify({
        kind: 'log', title: 'STATION_PRIV_TITLE', body: 'STATION_PRIV_MARKER',
        media: { type: 'image/jpeg', data: privJpg.toString('base64'), alt: 'Private img' },
      }),
    })).json();
    assert.equal(privRes.item.audience, 'Only the signed-in human, on their own screens');

    const pubRes = await (await fetch(`${base}/api/crew-rooms/crew1/items`, {
      method: 'POST', headers: h1,
      body: JSON.stringify({
        kind: 'shelf', title: 'STATION_PUB_TITLE', body: 'STATION_PUB_MARKER', visibility: 'house_pending',
        media: { type: 'image/jpeg', data: pubJpg.toString('base64'), alt: 'Public img' },
      }),
    })).json();
    assert.equal((await fetch(`${base}/api/crew-rooms/crew1/items/${pubRes.item.id}/review-house`, {
      method: 'POST', headers: h2, body: JSON.stringify({ pass: true, contentHash: pubRes.item.contentHash }),
    })).status, 200);

    // 1. A session signed in as a station immediately gets only house items on /api/ship/state and /api/crew-rooms/:seat.
    const stCookie = await signInHuman(base, srv, { station: true });

    // Seat GET carries the human's actual name from store.human.names() in choices and item.audience (never ambiguous "the owner")
    const seatGet = await (await fetch(`${base}/api/crew-rooms/crew1`, { headers: h1 })).json();
    assert.equal(seatGet.choices.his, 'Only owner1, on their own screens');
    assert.equal(seatGet.choices.house_pending, 'Also on shared house screens, after another seat has read it');
    assert.equal(seatGet.items.find((it) => it.id === privRes.item.id).audience, 'Only owner1, on their own screens');
    const stStateRaw = await (await fetch(`${base}/api/ship/state`, { headers: { Cookie: stCookie } })).text();
    assert.ok(!stStateRaw.includes('STATION_PRIV_MARKER'), 'station /api/ship/state must never include signed-in-only items');
    assert.ok(stStateRaw.includes('STATION_PUB_MARKER'), 'station /api/ship/state includes approved house items');
    assert.equal(JSON.parse(stStateRaw).houseView, true);

    const stRoomRaw = await (await fetch(`${base}/api/crew-rooms/crew1`, { headers: { Cookie: stCookie } })).text();
    assert.ok(!stRoomRaw.includes('STATION_PRIV_MARKER'), 'station /api/crew-rooms/:seat must never include signed-in-only items');
    assert.ok(stRoomRaw.includes('STATION_PUB_MARKER'));

    // Station media path: 404 on private item media, 200 on approved house item media
    assert.equal((await fetch(`${base}${privRes.item.mediaSrc}`, { headers: { Cookie: stCookie } })).status, 404);
    assert.equal((await fetch(`${base}${pubRes.item.mediaSrc}`, { headers: { Cookie: stCookie } })).status, 200);

    // Station DELETE is refused (403) for both house and private items, and items remain intact
    assert.equal((await fetch(`${base}/api/crew-rooms/crew1/items/${pubRes.item.id}`, {
      method: 'DELETE', headers: { Cookie: stCookie, Origin: base, 'Content-Type': 'application/json' },
    })).status, 403);
    assert.equal((await fetch(`${base}/api/crew-rooms/crew1/items/${privRes.item.id}`, {
      method: 'DELETE', headers: { Cookie: stCookie, Origin: base, 'Content-Type': 'application/json' },
    })).status, 403);
    const afterDelCheck = await (await fetch(`${base}/api/crew-rooms/crew1`, { headers: h1 })).json();
    assert.equal(afterDelCheck.items.length, 2, 'station DELETE refused: both items still present');

    // 2. A non-station browser session sees signed-in-only items, then loses them AT ONCE on open SSE when marked station.
    const cookie = await signInHuman(base, srv);
    const sseRes = await fetch(`${base}/ship/events`, { headers: { Cookie: cookie }, signal: ac.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const nextEvent = async () => {
      while (true) {
        const idx = buf.indexOf('\n\n');
        if (idx >= 0) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const evLine = chunk.split('\n').find((l) => l.startsWith('event: '));
          const dataLine = chunk.split('\n').find((l) => l.startsWith('data: '));
          if (dataLine) return { event: evLine ? evLine.slice(7) : '', raw: dataLine.slice(6), data: JSON.parse(dataLine.slice(6)) };
          continue;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error('SSE closed early');
        buf += dec.decode(value, { stream: true });
      }
    };

    const ev0 = await nextEvent();
    assert.equal(ev0.event, 'snapshot');
    assert.ok(ev0.raw.includes('STATION_PRIV_MARKER'), 'non-station human sees signed-in-only items');

    // Mark session as a station -> open SSE stream immediately receives update without STATION_PRIV_MARKER
    const mark = await fetch(`${base}/api/ship/station`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ station: true }),
    });
    assert.equal(mark.status, 200);
    const told = await nextEvent(); // told first, with nothing from any room in it; the filtered view follows
    assert.equal(told.event, 'station');
    assert.deepEqual(told.data, { isStation: true });
    const ev1 = await nextEvent();
    assert.equal(ev1.event, 'update');
    assert.equal(ev1.data.houseView, true);
    assert.ok(!ev1.raw.includes('STATION_PRIV_MARKER'), 'marking station drops signed-in-only items live on open SSE');
    assert.ok(ev1.raw.includes('STATION_PUB_MARKER'));

    // Subsequent live private item also stays off the now-station SSE stream
    await fetch(`${base}/api/crew-rooms/crew1/items`, {
      method: 'POST', headers: h1,
      body: JSON.stringify({ kind: 'log', title: 'LIVE_ST_PRIV', body: 'LIVE_ST_PRIV_MARKER' }),
    });
    const ev2 = await nextEvent();
    assert.equal(ev2.event, 'update');
    assert.ok(!ev2.raw.includes('LIVE_ST_PRIV_MARKER'), 'live private item must not reach newly-marked station SSE');
  } finally {
    ac.abort();
    srv.server?.closeAllConnections?.();
    await srv.close();
  }
});

test('T513 SHIP_CSP allows the exact seatFrameSrcdoc <style> by sha256 hash without unsafe-inline', () => {
  assert.ok(!SHIP_CSP.includes('unsafe-inline'), 'SHIP_CSP must never allow unsafe-inline');
  const doc = seatFrameSrcdoc('<p>Calm note</p>', 'Note');
  const m = /<style>([\s\S]*?)<\/style>/.exec(doc);
  assert.ok(m, 'seatFrameSrcdoc must contain a <style> block');
  const expectedHash = 'sha256-' + createHash('sha256').update(m[1], 'utf8').digest('base64');
  const styleDirective = SHIP_CSP.split(';').map((s) => s.trim()).find((s) => s.startsWith('style-src '));
  assert.ok(styleDirective, 'SHIP_CSP must have a style-src directive');
  assert.ok(styleDirective.includes(`'${expectedHash}'`), `style-src must include exact hash '${expectedHash}'`);
});
