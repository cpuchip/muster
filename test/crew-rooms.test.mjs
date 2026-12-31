import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeServer } from '../src/server.mjs';
import { exportBackup, verifyBackup, restoreBackup } from '../src/backup.mjs';
import { openStore } from '../src/store.mjs';
import { RULES } from '../src/state.mjs';
import { MAX_ITEMS_PER_ROOM, isEffectiveHouse } from '../src/crew-rooms.mjs';
import { SHIP_CSP, seatFrameSrcdoc } from '../src/ship.mjs';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'muster.mjs');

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

test('crew rooms backup & restore: items, pictures, house clearance, removals, tamper detection, and older-backup compatibility (RULES unchanged)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-crbk-'));
  const backupDir = join(dir, 'backups');
  let clock = 1_760_200_000_000;
  const now = () => { clock += 1000; return clock; };
  const srv = makeServer({ db: join(dir, 'board.db'), backupDir, humanRequireMeshOrHttps: false }, { now, log: () => {} });
  const { port } = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  try {
    const app = srv.app;
    const reporterTok = app.store.tokens.mint('drill1', 'reporter');
    const seat1Tok = app.store.tokens.mint('crew1', 'seat');
    const seat2Tok = app.store.tokens.mint('crew2', 'seat');
    assert.equal(app.api(HUMAN, 'POST', '/api/projects', { name: 'Atlas', lead: 'crew2' }).status, 200);
    app.api({ name: 'crew1', role: 'seat' }, 'POST', '/api/heartbeat', { box: 'node-alpha', vendor: 'test' });
    app.api({ name: 'crew2', role: 'seat' }, 'POST', '/api/heartbeat', { box: 'node-beta', vendor: 'test' });

    // 1. Empty board backup carries crew_rooms: 0 without bumping RULES
    assert.equal(RULES, 17, 'RULES must stay 17');
    const emptyBk = exportBackup(app.store, now());
    assert.equal(emptyBk.trailer.crew_rooms, 0);
    assert.match(emptyBk.trailer.crew_rooms_sha256, /^[0-9a-f]{64}$/);
    const vEmpty = verifyBackup(emptyBk.text);
    assert.equal(vEmpty.ok, true, vEmpty.reason);
    assert.equal(vEmpty.crew_rooms, 0);

    // 2. Older backup without any crew_rooms trailer fields still verifies and restores cleanly
    const legacyLines = emptyBk.text.trim().split('\n');
    const legacyTr = JSON.parse(legacyLines.at(-1));
    delete legacyTr.trailer.crew_rooms;
    delete legacyTr.trailer.crew_rooms_sha256;
    legacyLines[legacyLines.length - 1] = JSON.stringify(legacyTr);
    const legacyText = legacyLines.join('\n') + '\n';
    const vLegacy = verifyBackup(legacyText);
    assert.equal(vLegacy.ok, true, vLegacy.reason);
    assert.equal(vLegacy.crew_rooms, 0);
    const legacyStore = openStore(':memory:');
    const rLegacy = restoreBackup(legacyText, legacyStore);
    assert.equal(rLegacy.ok, true, rLegacy.reason);
    assert.equal(legacyStore.crewRooms.listAll().length, 0);
    legacyStore.close();

    // 3. Populate crew rooms: private item + pic1, house-cleared item + pic2, pending item, and a removed item + pic3
    const h1 = { Authorization: `Bearer ${seat1Tok}`, 'Content-Type': 'application/json' };
    const h2 = { Authorization: `Bearer ${seat2Tok}`, 'Content-Type': 'application/json' };
    const picPrivate = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04]);
    const picHouse = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xaa, 0xbb, 0xff, 0xd9]);
    const picRemoved = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef]);

    const addPriv = await fetch(`${base}/api/crew-rooms/crew1/items`, {
      method: 'POST', headers: h1,
      body: JSON.stringify({
        kind: 'note', title: 'Private desk note', body: 'Only on signed-in screens.',
        html: '<p>Private HTML</p>', linkUrl: 'https://example.org/private', linkLabel: 'Private ref',
        media: { type: 'image/png', data: picPrivate.toString('base64'), alt: 'Private sketch' },
        sortOrder: 2,
      }),
    });
    assert.equal(addPriv.status, 200);
    const privItem = (await addPriv.json()).item;

    const addHouse = await fetch(`${base}/api/crew-rooms/crew1/items`, {
      method: 'POST', headers: h1,
      body: JSON.stringify({
        kind: 'feature', title: 'Cleared showcase', body: 'Safe for house screens.',
        visibility: 'house_pending',
        media: { type: 'image/jpeg', data: picHouse.toString('base64'), alt: 'Showcase photo' },
        sortOrder: 1,
      }),
    });
    assert.equal(addHouse.status, 200);
    const houseItem = (await addHouse.json()).item;

    // Second seat clears the showcase item for the house
    const rev = await fetch(`${base}/api/crew-rooms/crew1/items/${houseItem.id}/review-house`, {
      method: 'POST', headers: h2,
      body: JSON.stringify({ pass: true, contentHash: houseItem.contentHash }),
    });
    assert.equal(rev.status, 200);
    const clearedItem = (await rev.json()).item;
    assert.equal(clearedItem.visibility, 'house');
    assert.equal(clearedItem.reviewedBy, 'crew2');

    // Pending item waiting on a second seat
    const addPending = await fetch(`${base}/api/crew-rooms/crew2/items`, {
      method: 'POST', headers: h2,
      body: JSON.stringify({ kind: 'shelf', title: 'Pending read', body: 'Awaiting second seat.', visibility: 'house_pending' }),
    });
    assert.equal(addPending.status, 200);
    const pendingItem = (await addPending.json()).item;

    // Item added and then REMOVED before backup (must NOT appear in backup, /api/backup/files, or restored DB)
    const addGone = await fetch(`${base}/api/crew-rooms/crew1/items`, {
      method: 'POST', headers: h1,
      body: JSON.stringify({
        kind: 'log', title: 'Removed log', body: 'Should never come back.',
        media: { type: 'image/png', data: picRemoved.toString('base64'), alt: 'Gone pic' },
      }),
    });
    assert.equal(addGone.status, 200);
    const goneItem = (await addGone.json()).item;
    const delGone = await fetch(`${base}/api/crew-rooms/crew1/items/${goneItem.id}`, { method: 'DELETE', headers: h1 });
    assert.equal(delGone.status, 200);

    // 4. Nightly writeBackup writes surviving crew-room pictures and records crew_rooms count in drill
    const wb = app.writeBackup();
    assert.equal(wb.ok, true, wb.error);
    assert.equal(wb.trailer.crew_rooms, 3);
    const keptFiles = readdirSync(join(backupDir, 'files')).sort();
    assert.deepEqual(keptFiles, [privItem.mediaSha, clearedItem.mediaSha].sort());
    assert.ok(!keptFiles.includes(goneItem.mediaSha), 'removed item picture must not be backed up');
    const drill = app.store.drills.last('backup');
    assert.equal(drill.detail.crew_rooms, 3);
    assert.equal(drill.detail.files, 2);

    // 5. Reporter backup API lists and serves crew-room pictures, and 404s the removed picture
    const filesRes = await fetch(`${base}/api/backup/files`, { headers: { Authorization: `Bearer ${reporterTok}` } });
    assert.equal(filesRes.status, 200);
    const filesJson = await filesRes.json();
    assert.deepEqual(filesJson.files.map((f) => f.sha256).sort(), [privItem.mediaSha, clearedItem.mediaSha].sort());
    const fetchedHousePic = Buffer.from(await (await fetch(`${base}/api/backup/files/${clearedItem.mediaSha}`, { headers: { Authorization: `Bearer ${reporterTok}` } })).arrayBuffer());
    assert.ok(fetchedHousePic.equals(picHouse));
    assert.equal((await fetch(`${base}/api/backup/files/${goneItem.mediaSha}`, { headers: { Authorization: `Bearer ${reporterTok}` } })).status, 404);

    // 6. Verify backup (with and without files) + falsify drop, tamper, missing/corrupt picture, and forged self-approval
    const bkText = readFileSync(wb.file, 'utf8');
    const readFile = (sha) => { try { return readFileSync(join(backupDir, 'files', sha)); } catch { return null; } };
    const vNoFiles = verifyBackup(bkText);
    assert.equal(vNoFiles.ok, true, vNoFiles.reason);
    assert.equal(vNoFiles.crew_rooms, 3);
    assert.deepEqual(vNoFiles.files, { referenced: 2, checked: false });
    const vWithFiles = verifyBackup(bkText, { files: readFile });
    assert.equal(vWithFiles.ok, true, vWithFiles.reason);
    assert.equal(vWithFiles.files.referenced, 2);
    assert.equal(vWithFiles.files.bytes, picPrivate.length + picHouse.length);

    // Missing room-only picture (e.g. deleted between backup and files fetch) lets record pass and names it; corrupted bytes still fail RED
    const vMissingRoom = verifyBackup(bkText, { files: (sha) => (sha === clearedItem.mediaSha ? null : readFile(sha)) });
    assert.equal(vMissingRoom.ok, true, vMissingRoom.reason);
    assert.equal(vMissingRoom.files.missingRoom.length, 1);
    assert.match(vMissingRoom.files.missingRoom[0], new RegExp(clearedItem.id));
    assert.equal(verifyBackup(bkText, { files: (sha) => (sha === privItem.mediaSha ? Buffer.from('corrupt') : readFile(sha)) }).ok, false);

    // Dropping a crew_room line or tampering content fails verifyBackup RED
    const droppedRoom = bkText.trim().split('\n').filter((l) => !l.includes(pendingItem.id)).join('\n') + '\n';
    assert.equal(verifyBackup(droppedRoom, { files: readFile }).ok, false);
    const tamperedRoom = bkText.replace('Safe for house screens.', 'Safe for HOUSE screens.');
    assert.equal(verifyBackup(tamperedRoom, { files: readFile }).ok, false);

    // Older muster compatibility: ignoring crew_room lines and crew_rooms* trailer keys still leaves a valid RULES 16 backup
    const asOlderMuster = bkText.trim().split('\n')
      .filter((l) => !l.includes('"crew_room":'))
      .map((l, idx, arr) => {
        if (idx !== arr.length - 1) return l;
        const o = JSON.parse(l);
        delete o.trailer.crew_rooms;
        delete o.trailer.crew_rooms_sha256;
        return JSON.stringify(o);
      }).join('\n') + '\n';
    assert.equal(verifyBackup(asOlderMuster).ok, true);

    // Forged self-approved house item (even with recomputed crew_rooms_sha256) never breaks board restore and is downgraded to private ('his') without review, counted & named
    const forgedLines = bkText.trim().split('\n').map((l) => JSON.parse(l));
    const privLine = forgedLines.find((o) => o.crew_room && o.crew_room.id === privItem.id);
    privLine.crew_room.visibility = 'house';
    privLine.crew_room.reviewed_by = 'crew1'; // self-approval!
    privLine.crew_room.reviewed_at = now();
    privLine.crew_room.reviewed_hash = privLine.crew_room.content_hash;
    const allForgedRooms = forgedLines.filter((o) => o.crew_room).map((o) => o.crew_room);
    const { crewRoomsBackupHash } = await import('../src/crew-rooms.mjs');
    forgedLines.at(-1).trailer.crew_rooms_sha256 = crewRoomsBackupHash(allForgedRooms);
    const forgedText = forgedLines.map((o) => JSON.stringify(o)).join('\n') + '\n';
    const vForged = verifyBackup(forgedText, { files: readFile });
    assert.equal(vForged.ok, true, vForged.reason);
    assert.equal(vForged.crew_rooms_downgraded, 1);
    assert.match(vForged.crew_rooms_downgraded_items[0], new RegExp(`crew1/${privItem.id}`));
    const forgedStore = openStore(':memory:');
    const rForged = restoreBackup(forgedText, forgedStore, { files: readFile });
    assert.equal(rForged.ok, true, rForged.reason);
    assert.equal(rForged.crew_rooms_downgraded, 1);
    const downgradedPriv = forgedStore.crewRooms.get(privItem.id);
    assert.equal(downgradedPriv.visibility, 'his');
    assert.equal(downgradedPriv.reviewedBy, null);
    assert.equal(isEffectiveHouse(downgradedPriv), false);
    forgedStore.close();

    // 7. Restore without --files refuses; CLI verify & CLI restore --files succeed end-to-end
    const refuseNoFiles = restoreBackup(bkText, openStore(':memory:'));
    assert.equal(refuseNoFiles.ok, false);
    assert.match(refuseNoFiles.reason, /2 attached files/);

    const cliVerify = JSON.parse(execFileSync(process.execPath, [BIN, 'verify', wb.file, '--files', join(backupDir, 'files')], { encoding: 'utf8' }));
    assert.equal(cliVerify.ok, true);
    assert.equal(cliVerify.crew_rooms, 3);
    assert.equal(cliVerify.files.referenced, 2);

    const restoredDb = join(dir, 'restored.db');
    const cliRestore = JSON.parse(execFileSync(process.execPath, [BIN, 'restore', wb.file, '--db', restoredDb, '--files', join(backupDir, 'files')], { encoding: 'utf8' }));
    assert.equal(cliRestore.ok, true);
    assert.equal(cliRestore.crew_rooms, 3);

    // 8. Boot a server on the restored DB: items, pictures, house clearance, and absence of removed item all hold
    const srv2 = makeServer({ db: restoredDb, humanRequireMeshOrHttps: false }, { now, log: () => {} });
    const addr2 = await srv2.listen(0, '127.0.0.1');
    const base2 = `http://127.0.0.1:${addr2.port}`;
    try {
      const allRestored = srv2.app.store.crewRooms.listAll();
      assert.equal(allRestored.length, 3);
      assert.ok(!allRestored.some((x) => x.id === goneItem.id), 'removed item must stay removed after restore');

      const rHouse = allRestored.find((x) => x.id === clearedItem.id);
      assert.ok(rHouse && isEffectiveHouse(rHouse), 'cleared-for-house yes must survive restore');
      assert.equal(rHouse.reviewedBy, 'crew2');
      assert.equal(rHouse.reviewedHash, rHouse.contentHash);

      const rPriv = allRestored.find((x) => x.id === privItem.id);
      assert.equal(rPriv.visibility, 'his');
      assert.equal(rPriv.html, '<p>Private HTML</p>');
      assert.equal(rPriv.linkUrl, 'https://example.org/private');
      assert.equal(rPriv.sortOrder, 2);

      const ownCookie = await signInHuman(base2, srv2);
      const stationCookie = await signInHuman(base2, srv2, { station: true });

      // Surviving pictures serve with exact bytes on the restored board
      const imgHouse = await fetch(`${base2}/api/crew-rooms/crew1/media/${clearedItem.mediaSha}`, { headers: { Cookie: stationCookie } });
      assert.equal(imgHouse.status, 200);
      assert.ok(Buffer.from(await imgHouse.arrayBuffer()).equals(picHouse));
      const imgPrivOwn = await fetch(`${base2}/api/crew-rooms/crew1/media/${privItem.mediaSha}`, { headers: { Cookie: ownCookie } });
      assert.equal(imgPrivOwn.status, 200);
      assert.ok(Buffer.from(await imgPrivOwn.arrayBuffer()).equals(picPrivate));
      // Private picture stays hidden from station after restore
      const imgPrivStation = await fetch(`${base2}/api/crew-rooms/crew1/media/${privItem.mediaSha}`, { headers: { Cookie: stationCookie } });
      assert.equal(imgPrivStation.status, 404);

      // Station /api/ship/state sees ONLY the cleared-for-house item; own screen sees all 3
      const stSnap = await (await fetch(`${base2}/api/ship/state`, { headers: { Cookie: stationCookie } })).json();
      const stItems = stSnap.crew.flatMap((c) => (c.room && c.room.items) || []);
      assert.deepEqual(stItems.map((i) => i.id), [clearedItem.id]);

      const ownSnap = await (await fetch(`${base2}/api/ship/state`, { headers: { Cookie: ownCookie } })).json();
      const ownItems = ownSnap.crew.flatMap((c) => (c.room && c.room.items) || []);
      assert.deepEqual(ownItems.map((i) => i.id).sort(), [privItem.id, clearedItem.id, pendingItem.id].sort());
    } finally {
      srv2.server?.closeAllConnections?.();
      await srv2.close();
    }
  } finally {
    srv.server?.closeAllConnections?.();
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('crew rooms door checks & backup resilience: bad door inputs refused; legacy odd items never block board restore beside tickets', async () => {
  const { srv, foremanTok, seat1Tok } = setupBoard();
  const { port } = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  try {
    const h1 = { Authorization: `Bearer ${seat1Tok}`, 'Content-Type': 'application/json' };
    const hf = { Authorization: `Bearer ${foremanTok}`, 'Content-Type': 'application/json' };

    // Create 5 real tickets beside the rooms so we prove a bad room item never loses board events
    for (let i = 0; i < 5; i += 1) {
      const tr = await fetch(`${base}/api/tickets`, {
        method: 'POST', headers: hf,
        body: JSON.stringify({ title: `Ticket ${i}`, project: 'Atlas', worker: 'crew1', check: { kind: 'human', mode: 'ack' } }),
      });
      assert.equal(tr.status, 200);
    }

    // At the door: refuse lone surrogates, zero bytes, and URLs that exceed 512 chars once stored
    const badInputs = [
      { kind: 'note', title: 'half \ud83d' },
      { kind: 'note', title: 'ok', body: 'cut \ud83d' },
      { kind: 'note', title: 'ok', html: '<p>\ud83d</p>' },
      { kind: 'note', title: 'ok', html: '<p>a\u0000b</p>' },
      { kind: 'note', title: 'ok', html: '\u0000' },
      { kind: 'note', title: 'ok', body: 'zero\u0000byte' },
      { kind: 'note', title: 'ok', linkUrl: 'https://example.invalid/' + 'é'.repeat(276) },
    ];
    for (const bad of badInputs) {
      const r = await fetch(`${base}/api/crew-rooms/crew1/items`, { method: 'POST', headers: h1, body: JSON.stringify(bad) });
      assert.equal(r.status, 400, `door must refuse ${JSON.stringify(bad)}`);
    }

    // Good edge inputs accepted through the real door round-trip identically through backup & restore
    const goodInputs = [
      { kind: 'note', title: 'é 🌊 ñ', body: 'a\r\nb\rc', html: '<p>a\r\nb</p>', sortOrder: -1000 },
      { kind: 'note', title: 'links', linkUrl: 'https://example.invalid/' + 'a'.repeat(456), sortOrder: -0 },
    ];
    for (const good of goodInputs) {
      const r = await fetch(`${base}/api/crew-rooms/crew1/items`, { method: 'POST', headers: h1, body: JSON.stringify(good) });
      assert.equal(r.status, 200, `door must accept ${JSON.stringify(good)}`);
    }
    const cleanBk = exportBackup(srv.app.store).text;
    const cleanStore = openStore(':memory:');
    const rClean = restoreBackup(cleanBk, cleanStore);
    assert.equal(rClean.ok, true, rClean.reason);
    assert.deepEqual(cleanStore.crewRooms.listAll(), srv.app.store.crewRooms.listAll());
    assert.equal(cleanStore.eventCount(), srv.app.store.eventCount());
    cleanStore.close();

    // Legacy live-DB resilience: inject an oversized stored URL item + an unusable-kind row directly into backup JSONL
    const { crewRoomsBackupHash } = await import('../src/crew-rooms.mjs');
    const nowTs = Date.now();
    srv.app.store.db.prepare(`INSERT INTO crew_room_items
      (id, seat, kind, title, body, html, link_url, link_label, media_sha, media_type, media_alt, visibility, content_hash, reviewed_by, reviewed_at, reviewed_hash, sort_order, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', '', '', 'house', ?, 'crew2', ?, ?, 0, ?, ?)`)
      .run('r_deadbeef1234', 'crew1', 'note', 'Legacy long link', '', '', 'https://example.invalid/' + '%C3%A9'.repeat(276), '', '0'.repeat(64), nowTs, '0'.repeat(64), nowTs, nowTs);

    const legacyLines = exportBackup(srv.app.store).text.trim().split('\n').map((l) => JSON.parse(l));
    // Also splice in a row with an unusable kind and recompute trailer count + hash
    legacyLines.splice(legacyLines.length - 1, 0, { crew_room: { id: 'r_badkind0001', seat: 'crew1', kind: 'bogus_kind', title: 'Bad' } });
    const allRooms = legacyLines.filter((o) => o.crew_room).map((o) => o.crew_room);
    legacyLines.at(-1).trailer.crew_rooms = allRooms.length;
    legacyLines.at(-1).trailer.crew_rooms_sha256 = crewRoomsBackupHash(allRooms);
    const mixedBk = legacyLines.map((o) => JSON.stringify(o)).join('\n') + '\n';

    const vMixed = verifyBackup(mixedBk);
    assert.equal(vMixed.ok, true, vMixed.reason);
    assert.equal(vMixed.crew_rooms_downgraded, 1);
    assert.match(vMixed.crew_rooms_downgraded_items[0], /crew1\/r_deadbeef1234/);
    assert.equal(vMixed.crew_rooms_skipped, 1);
    assert.match(vMixed.crew_rooms_skipped_items[0], /crew1\/r_badkind0001/);

    const restored = openStore(':memory:');
    const rMixed = restoreBackup(mixedBk, restored);
    assert.equal(rMixed.ok, true, rMixed.reason);
    assert.equal(restored.eventCount(), srv.app.store.eventCount(), 'all board events must restore beside bad room items');
    assert.equal(restored.crewRooms.listAll().length, 3, '2 clean + 1 downgraded restored, 1 unusable skipped');
    const fixed = restored.crewRooms.get('r_deadbeef1234');
    assert.equal(fixed.visibility, 'his');
    assert.equal(fixed.reviewedBy, null);
    assert.equal(fixed.linkUrl, '');
    assert.equal(isEffectiveHouse(fixed), false);
    assert.equal(restored.crewRooms.get('r_badkind0001'), null);
    restored.close();
  } finally {
    srv.server?.closeAllConnections?.();
    await srv.close();
  }
});
