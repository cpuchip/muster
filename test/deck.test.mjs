import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeServer } from '../src/server.mjs';
import { DECK_JS, hasCustomEyePixels, sortDeckCrew, pickJumpSpot, formatUnreadBadge } from '../src/deck.mjs';

const HUMAN = { name: 'owner', role: 'human' };
const ALICE = { name: 'alice', role: 'seat' };

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'muster-deck-'));
}

async function signIn(base, srv, { station = false } = {}) {
  const code = srv.app.store.human.signinCode(HUMAN.name, Date.now(), 60_000, { station });
  const r = await fetch(`${base}/signin`, {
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

function setupDeckTheme(themeDir) {
  mkdirSync(join(themeDir, 'seats'), { recursive: true });
  mkdirSync(join(themeDir, 'deck', 'art'), { recursive: true });
  mkdirSync(join(themeDir, 'deck', 'tracks'), { recursive: true });

  const png = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
  writeFileSync(join(themeDir, 'seats', 'alice.png'), png);
  writeFileSync(join(themeDir, 'seats', 'bob.png'), png);
  writeFileSync(join(themeDir, 'crew.json'), JSON.stringify({
    alice: { deck: 'Bridge', role: 'Lead tester', pronouns: 'she', bio: 'Alice fallback bio.' },
    bob: { deck: 'Lab', role: 'Bench builder', pronouns: 'he', bio: 'Bob fallback bio.' },
  }));

  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 60" width="100" height="60"><rect width="100" height="60" fill="#111"/></svg>';
  writeFileSync(join(themeDir, 'deck', 'art', 'plate.svg'), svg);
  writeFileSync(join(themeDir, 'deck', 'tracks', 'tune.ogg'), Buffer.from('OggS0123456789abcdef'));

  const deckJson = {
    title: 'Test Deck',
    art: [
      { file: 'plate.svg', alt: 'Test plate' },
      { file: '../escape.svg', alt: 'Traversal attempt' },
    ],
    tracks: [
      { title: 'Test Tune', subtitle: 'Test composer', file: 'tune.ogg' },
      { title: 'Bad Track', subtitle: 'Traversal', file: '../secret.ogg' },
    ],
    rooms: [
      {
        id: 'main',
        title: 'Main Deck',
        subtitle: 'Observation Room',
        width: 320,
        height: 224,
        hasShelf: true,
        hasPhono: true,
        seats: [
          {
            id: 'alice',
            name: 'alice',
            x: 110,
            y: 130,
            portraitApproved: true,
            sprite: {
              hair: '#333',
              coat: '#1e40af',
              stripe: '#facc15',
              skin: '#f1c27d',
              pixels: [
                { c: '#ff0000', when: 'near', r: [[1, -20, 2, 2], [999, 0, 2, 2]] },
                { c: '#0000ff', when: 'away', beat: [2, 0, 1], r: [[-2, -20, 2, 2]] },
                { c: 'javascript:alert(1)', when: 'always', r: [[0, 0, 1, 1]] },
              ],
            },
            card: { voice: 'Calm lead', traits: 'steady', sample: 'Checking the gauges.', quirk: 'Nods slowly.' },
          },
          {
            id: 'bob',
            name: 'bob',
            x: 210,
            y: 130,
            portraitApproved: false,
            sketch: true,
            sprite: { hair: '#555', coat: '#0f766e', stripe: '#99f6e4', skin: '#f1c27d' },
          },
        ],
      },
    ],
    books: [
      {
        id: 'b1',
        title: 'First Note',
        author: 'alice',
        date: '2027-01-01',
        tag: 'bogus-public-tag',
        artIdx: 0,
        toy: { kind: 'power-walk', n: 17, power: 3, label: 'Trace 17' },
        blocks: [{ type: 'p', text: 'Hello from **alice**.' }],
      },
      {
        id: 'b2',
        title: 'Second Note',
        author: 'bob',
        date: '2027-01-01',
        toy: { kind: 'power-walk', n: 99999, power: 9, label: 'Too big' },
        blocks: [{ type: 'p', text: 'Untagged piece.' }],
      },
    ],
    pairs: [
      {
        id: 'p1',
        title: 'Long Spoken Exchange',
        authors: 'alice & bob',
        lines: [
          { speaker: 'alice', text: 'A'.repeat(650) },
        ],
      },
    ],
  };
  writeFileSync(join(themeDir, 'deck', 'deck.json'), JSON.stringify(deckJson, null, 2));
}

test('T735: empty theme folder shows one-sentence /deck and leaves rest of board unchanged', async (t) => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const srv = makeServer({ db: ':memory:', themeDir: dir });
  const addr = await srv.listen(0, '127.0.0.1');
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${addr.port}`;

  const cookie = await signIn(base, srv);
  const home = await fetch(`${base}/`, { headers: { Cookie: cookie } });
  assert.equal(home.status, 200);
  const homeHtml = await home.text();
  const navPart = (homeHtml.match(/<nav aria-label="Pages">([\s\S]*?)<\/nav>/) || ['', ''])[1];
  assert.doesNotMatch(navPart, /href="\/deck"/, 'More nav does not show /deck when unconfigured');

  const deck = await fetch(`${base}/deck`, { headers: { Cookie: cookie } });
  assert.equal(deck.status, 200);
  const deckHtml = await deck.text();
  assert.match(deckHtml, /no rooms configured in the theme folder/i);

  const st = await fetch(`${base}/api/deck/state`, { headers: { Cookie: cookie } });
  assert.equal(st.status, 200);
  const snap = await st.json();
  assert.equal(snap.configured, false);
});

test('T735: auth walls (unauth, shared station 403, paired house screen refused, seat token 403)', async (t) => {
  const themeDir = makeTempDir();
  t.after(() => rmSync(themeDir, { recursive: true, force: true }));
  setupDeckTheme(themeDir);

  const srv = makeServer({ db: ':memory:', themeDir });
  const aliceTok = srv.app.store.tokens.mint('alice', 'seat');
  const addr = await srv.listen(0, '127.0.0.1');
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${addr.port}`;

  // 1. Unauthenticated -> 401
  const unauthDeck = await fetch(`${base}/deck`, { redirect: 'manual' });
  assert.equal(unauthDeck.status, 401);
  const unauthApi = await fetch(`${base}/api/deck/state`);
  assert.equal(unauthApi.status, 401);

  // 2. Shared station -> 403 on EVERY deck route
  const stationCookie = await signIn(base, srv, { station: true });
  for (const p of ['/deck', '/api/deck/state', '/deck.js', '/deck.css', '/deck/art/0', '/deck/tracks/0']) {
    const r = await fetch(`${base}${p}`, { headers: { Cookie: stationCookie }, redirect: 'manual' });
    assert.equal(r.status, 403, `shared station must get 403 on ${p}, got ${r.status}`);
  }

  // 3. Seat bearer token -> 401 on page/assets, 403 on /api/deck/state
  assert.equal((await fetch(`${base}/api/deck/state`, { headers: { Authorization: `Bearer ${aliceTok}` } })).status, 403);
  for (const p of ['/deck', '/deck/art/0', '/deck/tracks/0']) {
    const r = await fetch(`${base}${p}`, { headers: { Authorization: `Bearer ${aliceTok}` } });
    assert.ok(r.status === 401 || r.status === 403, `seat token must be refused on ${p}, got ${r.status}`);
  }

  // 4. Paired house screen cookie (no human session) -> refused (401)
  const fakeHouseCookie = 'muster_house=fake-house-token';
  const hsDeck = await fetch(`${base}/deck`, { headers: { Cookie: fakeHouseCookie }, redirect: 'manual' });
  assert.equal(hsDeck.status, 401);
  const hsApi = await fetch(`${base}/api/deck/state`, { headers: { Cookie: fakeHouseCookie } });
  assert.equal(hsApi.status, 401);

  // 5. POST /api/deck/state -> 405 (read-only)
  const ownerCookie = await signIn(base, srv, { station: false });
  const postApi = await fetch(`${base}/api/deck/state`, {
    method: 'POST',
    headers: { Cookie: ownerCookie, 'Content-Type': 'application/json', Origin: base },
    body: '{}',
  });
  assert.equal(postApi.status, 405);
});

test('T735: allowlisted snapshot, live working ticket + asks, portrait gating, tag coercion, byte-range tracks, zero innerHTML', async (t) => {
  const themeDir = makeTempDir();
  t.after(() => rmSync(themeDir, { recursive: true, force: true }));
  setupDeckTheme(themeDir);

  const srv = makeServer({ db: ':memory:', themeDir });
  const app = srv.app;
  app.store.tokens.mint('alice', 'seat');
  app.store.tokens.mint('bob', 'seat');
  assert.equal(app.api(HUMAN, 'POST', '/api/projects', { name: 'Ops', lead: 'alice' }).status, 200);
  const opened = app.api(HUMAN, 'POST', '/api/tickets', {
    title: 'Calibrate sensors <!-- <script>alert(1)</script>',
    why: 'Routine check',
    project: 'Ops',
    worker: 'alice',
  });
  assert.equal(opened.status, 200);
  const tid = opened.body.ticket.id;
  assert.equal(app.api(ALICE, 'POST', `/api/tickets/${tid}/claim`, {}).status, 200);
  const askRes = app.api(ALICE, 'POST', `/api/tickets/${tid}/ask`, {
    to: 'human',
    what: 'Approve sensor range?',
    ready_for: 'decision',
    options: ['Yes', 'No'],
    recommend: 'Yes',
    for: 'Keeps noise low',
    against: 'Narrower band',
  });
  assert.equal(askRes.status, 200, JSON.stringify(askRes.body));

  // Second ticket claimed by bob (stays in 'claimed' state, not waiting)
  const opened2 = app.api(HUMAN, 'POST', '/api/tickets', {
    title: 'Bench calibration',
    why: 'Active claimed work',
    project: 'Ops',
    worker: 'bob',
  });
  assert.equal(opened2.status, 200);
  const tid2 = opened2.body.ticket.id;
  assert.equal(app.api({ name: 'bob', role: 'seat' }, 'POST', `/api/tickets/${tid2}/claim`, {}).status, 200);

  const addr = await srv.listen(0, '127.0.0.1');
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${addr.port}`;
  const cookie = await signIn(base, srv);

  // Home page shows Deck link in More when configured
  const homeHtml = await (await fetch(`${base}/`, { headers: { Cookie: cookie } })).text();
  assert.match(homeHtml, /href="\/deck"/);

  // /deck page has strict read-only CSP and full initial snapshot embedded
  const pageRes = await fetch(`${base}/deck`, { headers: { Cookie: cookie } });
  assert.equal(pageRes.status, 200);
  assert.match(pageRes.headers.get('content-security-policy') || '', /form-action 'none'/);
  const pageHtml = await pageRes.text();
  assert.equal(pageHtml.includes('<!-- <script>'), false, 'script-breakout title must be escaped in HTML');
  const dataM = pageHtml.match(/<script id="deck-data" type="application\/json">([\s\S]*?)<\/script>/);
  assert.ok(dataM, 'embedded deck-data present');
  const snap = JSON.parse(dataM[1]);
  assert.equal(snap.configured, true);
  assert.equal(snap.rooms.length, 1);
  const [alice, bob] = snap.rooms[0].seats;

  // Mend #3: alice is waiting_human -> claimed: false, waiting: true; bob is claimed -> claimed: true, waiting: false
  assert.equal(alice.claimed, false, 'waiting_human must NOT count as claimed');
  assert.equal(alice.waiting, true);
  assert.equal(alice.ticket.id, tid);
  assert.equal(alice.ticket.title, 'Calibrate sensors <!-- <script>alert(1)</script>');
  assert.equal(alice.ticket.href, `/t/${tid}`);
  assert.equal(alice.asks.length, 1);
  assert.match(alice.asks[0].href, new RegExp(`^/t/${tid}#`));
  assert.equal(alice.portraitUrl, '/theme/seats/alice');

  // Generic sprite.pixels keeps valid red/blue near/away rects and drops bad colors & out-of-range coords
  assert.equal(alice.sprite.pixels.length, 2);
  assert.deepEqual(alice.sprite.pixels[0], { c: '#ff0000', when: 'near', beat: null, r: [[1, -20, 2, 2]] });
  assert.deepEqual(alice.sprite.pixels[1], { c: '#0000ff', when: 'away', beat: [2, 0, 1], r: [[-2, -20, 2, 2]] });

  // Generic power-walk toy accepts valid params and drops out-of-range params
  assert.deepEqual(snap.books[0].toy, { kind: 'power-walk', n: 17, power: 3, label: 'Trace 17' });
  assert.equal(snap.books[1].toy, null);

  assert.equal(bob.claimed, true);
  assert.equal(bob.waiting, false);
  assert.equal(bob.ticket.id, tid2);
  assert.equal(bob.portraitUrl, null, 'unapproved portrait must not be linked');
  assert.equal(bob.bio, 'Bob fallback bio.');

  // Mend #4: spoken line of 650 chars is preserved word-for-word (not cut off at 400)
  assert.equal(snap.pairs[0].lines[0].text.length, 650);

  // Mend #1: /api/deck/state poll carries ONLY live changes (callActive + per-seat status), zero books/rooms/tracks
  const poll = await (await fetch(`${base}/api/deck/state`, { headers: { Cookie: cookie } })).json();
  assert.equal(poll.configured, true);
  assert.equal(poll.books, undefined, 'poll must not resend books');
  assert.equal(poll.rooms, undefined, 'poll must not resend rooms');
  assert.equal(poll.tracks, undefined, 'poll must not resend tracks');
  assert.equal(poll.seats.alice.claimed, false);
  assert.equal(poll.seats.alice.waiting, true);
  assert.equal(poll.seats.bob.claimed, true);
  assert.equal(poll.seats.bob.waiting, false);

  // Mend #2: broken deck.json update keeps previous valid cached deck instead of taking /deck down
  writeFileSync(join(themeDir, 'deck', 'deck.json'), '{broken json');
  const pollAfterBreak = await (await fetch(`${base}/api/deck/state`, { headers: { Cookie: cookie } })).json();
  assert.equal(pollAfterBreak.configured, true, 'broken deck.json must keep previous valid cached deck');

  // Unknown and missing book tags both coerce to house-only
  assert.equal(snap.books[0].tag, 'house-only');
  assert.equal(snap.books[1].tag, 'house-only');
  assert.equal(snap.books[0].artUrl, '/deck/art/0');

  // Track list exposes index URL only, never filename
  assert.equal(snap.tracks[0].url, '/deck/tracks/0');
  assert.equal(snap.tracks[0].file, undefined);

  // Art route: valid index -> 200 nosniff sandbox; traversal index -> 404
  const artOk = await fetch(`${base}/deck/art/0`, { headers: { Cookie: cookie } });
  assert.equal(artOk.status, 200);
  assert.equal(artOk.headers.get('x-content-type-options'), 'nosniff');
  assert.match(artOk.headers.get('content-type') || '', /image\/svg\+xml/);
  const artBad = await fetch(`${base}/deck/art/1`, { headers: { Cookie: cookie } });
  assert.equal(artBad.status, 404);

  // Track route: byte range 206 + traversal blocked
  const trRange = await fetch(`${base}/deck/tracks/0`, { headers: { Cookie: cookie, Range: 'bytes=0-3' } });
  assert.equal(trRange.status, 206);
  assert.equal(trRange.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(trRange.headers.get('content-type'), 'audio/ogg');
  assert.equal(trRange.headers.get('content-range'), 'bytes 0-3/20');
  assert.equal(await trRange.text(), 'OggS');
  const trBad = await fetch(`${base}/deck/tracks/1`, { headers: { Cookie: cookie } });
  assert.equal(trBad.status, 404);

  // Zero innerHTML in client JS
  assert.equal(DECK_JS.includes('innerHTML'), false);

  // Stage 5A (T739): valid JS syntax, single Escape handler, history/popstate wired
  assert.doesNotThrow(() => new Function(DECK_JS));
  assert.equal((DECK_JS.match(/=== "Escape"|!== "Escape"/g) || []).length, 1, 'exactly one Escape keydown check');
  assert.match(DECK_JS, /addEventListener\("popstate"/);
  assert.match(DECK_JS, /history\.replaceState/);
  assert.match(DECK_JS, /history\.pushState/);
  assert.match(DECK_JS, /history\.back\(\)/);
});

test('Stage 6: custom eye-pixel detection, crew list ordering/plural, jump-spot collision avoidance, reduced-motion & Back invariants', () => {
  // 1. Custom eye-pixel detection (rows -15/-14, x -3..2) from sprite data alone
  assert.equal(hasCustomEyePixels(null), false);
  assert.equal(hasCustomEyePixels([]), false);
  assert.equal(hasCustomEyePixels([{ c: '#facc15', r: [[-5, -19, 10, 2]] }]), false, 'hat above eyes does not block blink/gaze');
  assert.equal(hasCustomEyePixels([{ c: '#38bdf8', r: [[-6, -15, 2, 2]] }]), false, 'left of eye band (-6..-5) does not block');
  assert.equal(hasCustomEyePixels([{ c: '#38bdf8', r: [[3, -15, 2, 2]] }]), false, 'right of eye band (3..4) does not block');
  assert.equal(hasCustomEyePixels([{ c: '#38bdf8', r: [[-2, -13, 4, 2]] }]), false, 'below eye band (-13..-12) does not block');
  assert.equal(hasCustomEyePixels([{ c: '#ffffff', r: [[-2, -15, 1, 1]] }]), true, 'pixel at (-2, -15) blocks blink/gaze');
  assert.equal(hasCustomEyePixels([{ c: '#ffffff', r: [[2, -14, 1, 1]] }]), true, 'pixel at (2, -14) blocks blink/gaze');
  assert.equal(hasCustomEyePixels([{ c: '#94a3b8', r: [[-4, -16, 4, 3]] }]), true, 'multi-pixel visor overlapping (-3..2, -15..-14) blocks blink/gaze');

  // 2. Crew list ordering & pluralization
  const rooms = [
    {
      id: 'room-a',
      title: 'Room A',
      seats: [
        { id: 'zoe', name: 'zoe', claimed: false, waiting: false },
        { id: 'amy', name: 'amy', claimed: true, waiting: false },
        { id: 'ben', name: 'ben', claimed: false, waiting: true },
      ],
    },
    {
      id: 'room-b',
      title: 'Room B',
      seats: [
        { id: 'eli', name: 'eli', claimed: false, waiting: false },
        { id: 'cal', name: 'cal', claimed: true, waiting: false },
      ],
    },
  ];
  const sorted = sortDeckCrew(rooms, { eli: 3 });
  assert.deepEqual(
    sorted.map((x) => x.seat.id),
    ['eli', 'ben', 'amy', 'cal', 'zoe'],
    'order: unread > waiting > claimed > quiet, alphabetical tiebreak'
  );
  assert.equal(formatUnreadBadge(1), '1 new reply');
  assert.equal(formatUnreadBadge(3), '3 new replies');

  // 3. Jump spot avoids landing on a neighbor standing directly below
  const crowdedRoom = {
    id: 'lounge',
    width: 320,
    height: 224,
    hasTable: true,
    tableX: 160,
    tableY: 120,
    seats: [
      { id: 'top-seat', x: 70, y: 80 },
      { id: 'below-seat', x: 70, y: 110 },
    ],
  };
  const [jx, jy] = pickJumpSpot(crowdedRoom.seats[0], crowdedRoom);
  const distToNeighbor = Math.hypot(jx - crowdedRoom.seats[1].x, jy - crowdedRoom.seats[1].y);
  assert.ok(distToNeighbor >= 20, `jump spot (${jx},${jy}) must clear neighbor by >=20px, got ${distToNeighbor.toFixed(1)}`);

  // 4. Client JS Stage 6 invariants + single-source-of-truth helpers embedded in DECK_JS
  assert.doesNotThrow(() => new Function(DECK_JS));
  assert.match(DECK_JS, /prefers-reduced-motion: reduce/);
  for (const [name, fn] of [
    ['hasCustomEyePixels', hasCustomEyePixels],
    ['formatUnreadBadge', formatUnreadBadge],
    ['sortDeckCrew', sortDeckCrew],
    ['pickJumpSpot', pickJumpSpot],
  ]) {
    assert.ok(
      DECK_JS.includes(fn.toString()),
      `DECK_JS must embed the exact single-source ${name} implementation`
    );
  }
  assert.match(DECK_JS, /sortDeckCrew\s*\(\s*DATA\.rooms/);
  assert.equal(DECK_JS.includes('sw.openSeat'), false, 'must not openSeat inside popstate');

  // 5. Execute the actual helper implementations extracted directly from DECK_JS
  const extractHelper = (name) => {
    const start = DECK_JS.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `DECK_JS must contain function ${name}`);
    let depth = 0;
    let end = -1;
    for (let i = DECK_JS.indexOf('{', start); i < DECK_JS.length; i++) {
      if (DECK_JS[i] === '{') depth++;
      else if (DECK_JS[i] === '}') {
        depth--;
        if (depth === 0) { end = i + 1; break; }
      }
    }
    assert.ok(end > start, `balanced braces for ${name}`);
    return new Function(`return (${DECK_JS.slice(start, end)});`)();
  };
  const pageEyeCheck = extractHelper('hasCustomEyePixels');
  const pageSortCrew = extractHelper('sortDeckCrew');
  const pagePickJump = extractHelper('pickJumpSpot');
  const pageBadge = extractHelper('formatUnreadBadge');
  assert.equal(pageEyeCheck([{ c: '#ffffff', r: [[-2, -15, 1, 1]] }]), true, 'page hasCustomEyePixels blocks custom eyes');
  assert.equal(pageEyeCheck([{ c: '#facc15', r: [[-5, -19, 10, 2]] }]), false, 'page hasCustomEyePixels allows hat above eyes');
  assert.deepEqual(
    pageSortCrew(rooms, { eli: 3 }).map((x) => x.seat.id),
    ['eli', 'ben', 'amy', 'cal', 'zoe'],
    'page sortDeckCrew orders unread > waiting > claimed > quiet'
  );
  assert.equal(pageBadge(1), '1 new reply');
  assert.equal(pageBadge(2), '2 new replies');
  const [pjx, pjy] = pagePickJump(crowdedRoom.seats[0], crowdedRoom);
  assert.ok(Math.hypot(pjx - crowdedRoom.seats[1].x, pjy - crowdedRoom.seats[1].y) >= 20, 'page pickJumpSpot avoids neighbor');

  // 6. Unresolvable history entry with depth > 0 pops via history.go(-st.depth) instead of duplicating room(0)
  assert.match(DECK_JS, /if\s*\(\s*st\s*&&\s*st\.depth\s*>\s*0\s*\)[\s\S]{0,320}window\.history\.go\(-st\.depth\)/);
});
