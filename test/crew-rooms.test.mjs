import test from 'node:test';
import assert from 'node:assert/strict';
import { makeServer } from '../src/server.mjs';
import { MAX_ITEMS_PER_ROOM } from '../src/crew-rooms.mjs';

const HUMAN = { name: 'owner1', role: 'human' };

async function signInHuman(baseUrl, srv) {
  const code = srv.app.store.human.signinCode(HUMAN.name);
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
      method: 'POST', headers: auth(seat1Tok), body: JSON.stringify({ pass: true }),
    })).status, 403);

    // 7. crew2 approves house_pending -> visibility becomes 'house' with reviewedBy/reviewedAt
    const approve = await fetch(`${base}/api/crew-rooms/crew1/items/${shelfItem.id}/review-house`, {
      method: 'POST', headers: auth(seat2Tok), body: JSON.stringify({ pass: true }),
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
