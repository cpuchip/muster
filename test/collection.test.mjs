/* collection.test.mjs: access matrix, single token-read exception, knock-only delivery,
 * /s/<seat> station isolation, safe Markdown, backup/restore durability, and restore-before-upload. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { makeServer } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';
import { exportBackup, verifyBackup, restoreBackup } from '../src/backup.mjs';
import { TOKEN_READ_PATHS, handleCollectionRequest, renderSafeMarkdown } from '../src/collection.mjs';

const BIN = fileURLToPath(new URL('../bin/muster.mjs', import.meta.url));
const T0 = Date.parse('2026-12-26T12:00:00Z');

function sampleCollection(overrides = {}) {
  return {
    slug: 'annual-review',
    label: 'Reading',
    intro: 'Crew notes and grouped proposals.',
    defaultSection: 'ideas',
    sections: [
      { id: 'ideas', label: 'Ideas', markMode: 'full' },
      { id: 'pages', label: "Crew's pages", markMode: 'voice' },
      { id: 'research', label: 'Research', markMode: 'full' },
    ],
    names: {
      summary: 'In short',
      seats_words: 'In their own words',
      cost: "What it costs of yours (the seat's guess)",
      from: { project: 'from its project', stop: 'from what to stop', problem: 'from its problem' },
    },
    kinds: { project: 'a project worth doing', stop: 'what to stop', problem: 'a problem worth solving' },
    picksRecipients: ['curator'],
    items: [
      {
        id: 'idea-solo',
        section: 'ideas',
        kind: 'project',
        group: 'Workshop items',
        title: 'SECRET_ITEM_TITLE_ABC',
        sentence: 'One small tabletop kit to try on a weekend.',
        first_step: 'Print the first card set.',
        cost_line: 'About 20 minutes to try.',
        cost: {
          whose_minutes: "Owner's",
          first_step: 'about 20 min',
          whole_thing: '15 min a week',
          printer: 'paper, 2 min',
          to_buy: 'nothing',
          guessed_by: 'alice',
          note: 'Could shrink to one sheet.',
        },
        seat_names: ['alice'],
        seats: [
          { seat: 'alice', from: 'project', words: 'Keep it concrete and small. See [spec](https://example.com/kit).' },
        ],
      },
      {
        id: 'idea-multi',
        section: 'ideas',
        kind: 'stop',
        group: '',
        title: 'Stop duplicate checklists',
        sentence: 'Two seats say checklists grew too long.',
        first_step: 'Trim to three lines.',
        seat_names: ['alice', 'bob'],
        seats: [
          { seat: 'alice', from: 'stop', words: 'Drop the repeated forms.' },
          { seat: 'bob', from: 'stop', words: 'One short list is enough.' },
        ],
      },
      {
        id: 'idea-ghost',
        section: 'ideas',
        kind: 'problem',
        group: '',
        title: 'Unregistered seat proposal',
        sentence: 'A seat without a board login wrote this.',
        seat_names: ['ghost'],
        seats: [{ seat: 'ghost', from: 'problem', words: 'Just a note from outside.' }],
      },
      {
        id: 'page-alice',
        section: 'pages',
        title: 'Alice annual page',
        seat_names: ['alice'],
        body: '# Opening\n\nPlain text with **bold** and `code`.\n\n<script>alert(1)</script>\n\n![ext](https://evil.example/x.png)\n\n[bad](javascript:alert(1)) and [good](https://example.com/ok)',
      },
    ],
    ...overrides,
  };
}

async function startBoard(cfg = {}, deps = {}) {
  const clock = { t: T0 };
  const dir = mkdtempSync(join(tmpdir(), 'muster-col-'));
  const sentDms = [];
  let hubUp = true;
  const fetchStub = async (url, init) => {
    if (!hubUp) throw new Error('hub unreachable');
    sentDms.push({ url: String(url), body: JSON.parse(String(init.body || '{}')) });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const srv = makeServer({
    db: join(dir, 'muster.db'),
    backupDir: join(dir, 'backups'),
    chillacks: { url: 'http://hub.local', from: 'muster', token: 'test-hub-tok' },
    wakeSettleSeconds: 0,
    wakeGapMinutes: 0.001,
    ...cfg,
  }, {
    now: () => clock.t,
    fetch: fetchStub,
    ...deps,
  });
  const addr = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;

  // Seed owner, foreman, seats, viewer, station, and house screen
  const foremanTok = srv.app.store.tokens.mint('router', 'foreman', clock.t);
  const aliceTok = srv.app.store.tokens.mint('alice', 'seat', clock.t);
  const bobTok = srv.app.store.tokens.mint('bob', 'seat', clock.t);
  const curatorTok = srv.app.store.tokens.mint('curator', 'seat', clock.t);
  const viewerTok = srv.app.store.tokens.mint('watch', 'viewer', clock.t);

  const codeOwner = srv.app.store.human.signinCode('owner', clock.t);
  const sesOwner = srv.app.store.human.redeem(codeOwner, clock.t);
  const ownerCookie = `muster_session=${sesOwner.session}`;

  const codeStation = srv.app.store.human.signinCode('owner', clock.t, undefined, { station: true });
  const sesStation = srv.app.store.human.redeem(codeStation, clock.t);
  const stationCookie = `muster_session=${sesStation.session}`;

  const hs = srv.app.store.houseScreens.create({ name: 'Hallway', room: 'bridge', createdBy: 'owner', now: clock.t });
  const houseCookie = `muster_house=${hs.token}`;

  const req = async (method, path, { headers = {}, body } = {}) => {
    const h = { ...headers };
    if (body !== undefined) {
      h['Content-Type'] = 'application/json';
      if (h.Cookie && !h.Origin) h.Origin = base;
    }
    const r = await fetch(base + path, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'manual',
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, headers: r.headers, text, json };
  };

  return {
    srv, app: srv.app, base, dir, clock, sentDms,
    setHubUp: (v) => { hubUp = v; },
    tokens: { foreman: foremanTok, alice: aliceTok, bob: bobTok, curator: curatorTok, viewer: viewerTok },
    cookies: { owner: ownerCookie, station: stationCookie, house: houseCookie },
    req,
    async close() {
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('access matrix: all non-owner callers refused identically with and without a collection; empty nav hidden', async () => {
  const b = await startBoard();
  try {
    // Explicit list of one token-read path
    assert.equal(TOKEN_READ_PATHS.size, 1);
    assert.equal(TOKEN_READ_PATHS.has('/api/collection/notes'), true);

    const callers = [
      { name: 'unauth', headers: {}, wantStatus: 401 },
      { name: 'house', headers: { Cookie: b.cookies.house }, wantStatus: 401 },
      { name: 'seat', headers: { Authorization: `Bearer ${b.tokens.alice}` }, wantStatus: 403 },
      { name: 'foreman', headers: { Authorization: `Bearer ${b.tokens.foreman}` }, wantStatus: 403 },
      { name: 'viewer', headers: { Authorization: `Bearer ${b.tokens.viewer}` }, wantStatus: 403 },
      { name: 'station', headers: { Cookie: b.cookies.station }, wantStatus: 403 },
    ];
    const ownerOnlyRoutes = [
      ['GET', '/collection'],
      ['GET', '/collection.css'],
      ['GET', '/collection.js'],
      ['GET', '/api/collection'],
      ['POST', '/api/collection/mark', { itemId: 'idea-solo', mark: 'love' }],
      ['POST', '/api/collection/note', { itemId: 'idea-solo', text: 'hi' }],
      ['POST', '/api/collection/send-picks', {}],
    ];

    const checkRefusals = async () => {
      const results = {};
      for (const c of callers) {
        for (const [m, p, body] of ownerOnlyRoutes) {
          const r = await b.req(m, p, { headers: c.headers, body });
          assert.equal(r.status, c.wantStatus, `${c.name} ${m} ${p} expected ${c.wantStatus}, got ${r.status}`);
          results[`${c.name}:${m}:${p}`] = r.status;
        }
      }
      // Also check human non-cookie token (via === 'token', actor.role === 'human') directly on the single guard
      for (const [m, p] of [['GET', '/collection'], ['GET', '/api/collection'], ['POST', '/api/collection/mark'], ['GET', '/api/collection/notes'], ['PUT', '/api/collection']]) {
        let gotStatus = 0;
        const handled = handleCollectionRequest({
          req: { method: m, url: p, headers: {} },
          res: {},
          path: p,
          url: new URL('http://x' + p),
          actor: { name: 'owner', role: 'human' },
          via: 'token',
          stationState: { isStation: false, locked: false },
          body: {},
          app: b.app,
          theme: { hasStyle: () => false },
          views: { signedOut: (s) => s, meshOnly: (s) => s, setCallEnabled() {}, setNavLinks() {}, setCollectionNav() {} },
          send: (_res, status) => { gotStatus = status; },
          now: () => b.clock.t,
          isHumanTransportAllowed: () => true,
          sameBoardRetry: () => '',
          doorFor: () => ({}),
          isSafeLocalPage: () => true,
          stripRetryParam: () => '',
        });
        assert.equal(handled, true);
        assert.equal(gotStatus, 403, `human token ${m} ${p} must be 403`);
        results[`humanToken:${m}:${p}`] = gotStatus;
      }
      return results;
    };

    // Before any collection is uploaded: nav link hidden on /
    const homeBefore = await b.req('GET', '/', { headers: { Cookie: b.cookies.owner } });
    assert.equal(homeBefore.status, 200);
    assert.doesNotMatch(homeBefore.text, /<a href="\/collection"/);
    const emptyApi = await b.req('GET', '/api/collection', { headers: { Cookie: b.cookies.owner } });
    assert.equal(emptyApi.status, 200);
    assert.equal(emptyApi.json.hasCollection, false);
    const emptyPage = await b.req('GET', '/collection', { headers: { Cookie: b.cookies.owner } });
    assert.equal(emptyPage.status, 200);
    assert.match(emptyPage.headers.get('content-security-policy') || '', /default-src 'none'/);
    assert.match(emptyPage.headers.get('content-security-policy') || '', /img-src 'self'/);

    const beforeMap = await checkRefusals();

    // Upload refused for everyone except foreman token
    for (const [who, hdrs, want] of [
      ['unauth', {}, 401],
      ['seat', { Authorization: `Bearer ${b.tokens.alice}` }, 403],
      ['viewer', { Authorization: `Bearer ${b.tokens.viewer}` }, 403],
      ['ownerCookie', { Cookie: b.cookies.owner }, 403],
      ['station', { Cookie: b.cookies.station }, 403],
    ]) {
      const r = await b.req('PUT', '/api/collection', { headers: hdrs, body: sampleCollection() });
      assert.equal(r.status, want, `PUT /api/collection as ${who}`);
    }

    // Upload succeeds as foreman token and returns only summary metadata (never marks or notes)
    const up = await b.req('PUT', '/api/collection', {
      headers: { Authorization: `Bearer ${b.tokens.foreman}` },
      body: sampleCollection(),
    });
    assert.equal(up.status, 200);
    assert.deepEqual(Object.keys(up.json).sort(), ['hiddenCount', 'itemCount', 'label', 'ok', 'sections', 'sha256', 'slug']);
    assert.equal(up.json.itemCount, 4);
    assert.equal(up.json.hiddenCount, 0);

    // After upload: identical refusals for every unauthorized caller
    const afterMap = await checkRefusals();
    assert.deepEqual(afterMap, beforeMap);

    // Nav link now appears on own-screen /, and NEVER on station /
    const homeAfter = await b.req('GET', '/', { headers: { Cookie: b.cookies.owner } });
    assert.match(homeAfter.text, /<a href="\/collection">Reading<\/a>/);
    const stationHome = await b.req('GET', '/', { headers: { Cookie: b.cookies.station } });
    assert.equal(stationHome.status, 200);
    assert.doesNotMatch(stationHome.text, /<a href="\/collection"/);
  } finally {
    await b.close();
  }
});

test('safe Markdown, GET mutates nothing, voice markMode, re-upload change detection & hidden retention', async () => {
  const b = await startBoard();
  try {
    // Unit test renderSafeMarkdown directly: escaping, soft wraps, emphasis across wrap, blank-line lists, start attr, indented continuation
    const html = renderSafeMarkdown('<script>alert(1)</script> ![x](https://evil.test/a.png) [no](javascript:alert(1)) [yes](https://example.com/a)');
    assert.doesNotMatch(html, /<script>/i);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(html, /<img/i);
    assert.doesNotMatch(html, /href="javascript:/i);
    assert.match(html, /<a href="https:\/\/example\.com\/a" target="_blank" rel="noreferrer noopener">yes<\/a>/);

    const proseMd = [
      'A wrapped sentence with *emphasis',
      'with `code` across two lines* and a hard break  ',
      'on the next line.',
      '',
      '3. First numbered point',
      '   with an indented continuation line.',
      '',
      '4. Second numbered point after a blank line.',
      '',
      '- Bullet one',
      '  indented detail stays inside the bullet.',
      '',
      '- Bullet two after a blank line.',
    ].join('\n');
    const proseHtml = renderSafeMarkdown(proseMd);
    assert.match(proseHtml, /<em>emphasis with <code>code<\/code> across two lines<\/em>/);
    assert.match(proseHtml, /and a hard break<br>on the next line\./);
    assert.equal((proseHtml.match(/<ol\b/g) || []).length, 1, 'blank-line-separated numbered points stay in one <ol>');
    assert.match(proseHtml, /<ol class="col-md-ol" start="3">/);
    assert.match(proseHtml, /<li>First numbered point with an indented continuation line\.<\/li>/);
    assert.equal((proseHtml.match(/<ul\b/g) || []).length, 1, 'blank-line-separated bullets stay in one <ul>');
    assert.match(proseHtml, /<li>Bullet one indented detail stays inside the bullet\.<\/li>/);

    const up1 = await b.req('PUT', '/api/collection', {
      headers: { Authorization: `Bearer ${b.tokens.foreman}` },
      body: sampleCollection(),
    });
    assert.equal(up1.status, 200);

    // GET mutates nothing
    const v1 = await b.req('GET', '/api/collection', { headers: { Cookie: b.cookies.owner } });
    assert.equal(v1.status, 200);
    assert.equal(v1.json.stats.read, 0);
    assert.deepEqual(v1.json.marks, {});
    assert.equal(v1.json.collection.lastItemId, '');

    const solo = v1.json.items.find((x) => x.id === 'idea-solo');
    const page = v1.json.items.find((x) => x.id === 'page-alice');
    assert.doesNotMatch(page.bodyHtml, /<script>/i);
    assert.doesNotMatch(page.bodyHtml, /<img/i);

    // Voice section rejects not_for_us, allows read + love
    const badVoice = await b.req('POST', '/api/collection/mark', {
      headers: { Cookie: b.cookies.owner },
      body: { itemId: 'page-alice', mark: 'not_for_us', fingerprint: page.fingerprint },
    });
    assert.equal(badVoice.status, 400);

    const readVoice = await b.req('POST', '/api/collection/mark', {
      headers: { Cookie: b.cookies.owner },
      body: { itemId: 'page-alice', read: true, fingerprint: page.fingerprint },
    });
    assert.equal(readVoice.status, 200);
    assert.ok(readVoice.json.mark.readAt);
    // Read is undoable
    const unreadVoice = await b.req('POST', '/api/collection/mark', {
      headers: { Cookie: b.cookies.owner },
      body: { itemId: 'page-alice', read: false },
    });
    assert.equal(unreadVoice.status, 200);
    assert.equal(unreadVoice.json.mark.readAt, null);

    // Mark idea-solo as love (also marks read), then re-upload with changed text and omitted idea-multi
    const mk1 = await b.req('POST', '/api/collection/mark', {
      headers: { Cookie: b.cookies.owner },
      body: { itemId: 'idea-solo', mark: 'love', fingerprint: solo.fingerprint },
    });
    assert.equal(mk1.status, 200);
    assert.equal(mk1.json.changedSinceMark, false);

    // Mark idea-multi before omitting it from next upload
    const multi = v1.json.items.find((x) => x.id === 'idea-multi');
    const mkMulti = await b.req('POST', '/api/collection/mark', {
      headers: { Cookie: b.cookies.owner },
      body: { itemId: 'idea-multi', mark: 'maybe', fingerprint: multi.fingerprint },
    });
    assert.equal(mkMulti.status, 200);

    const updated = sampleCollection();
    updated.items[0].sentence = 'Updated summary sentence after a second review.';
    updated.items = updated.items.filter((x) => x.id !== 'idea-multi');
    const up2 = await b.req('PUT', '/api/collection', {
      headers: { Authorization: `Bearer ${b.tokens.foreman}` },
      body: updated,
    });
    assert.equal(up2.status, 200);
    assert.equal(up2.json.hiddenCount, 1);

    const v2 = await b.req('GET', '/api/collection', { headers: { Cookie: b.cookies.owner } });
    const solo2 = v2.json.items.find((x) => x.id === 'idea-solo');
    assert.equal(solo2.changedSinceRead, true);
    assert.equal(solo2.changedSinceMark, true);
    assert.equal(solo2.changed, true);
    assert.equal(v2.json.marks['idea-solo'].mark, 'love'); // mark preserved!
    assert.equal(v2.json.marks['idea-multi'].mark, 'maybe'); // hidden item's mark preserved!
    assert.equal(v2.json.hiddenItems.length, 1);
    assert.equal(v2.json.hiddenItems[0].id, 'idea-multi');
  } finally {
    await b.close();
  }
});

test('knock-only delivery, /s/<seat> station isolation, single token-read exception, dedup, hub retry, and zero ticket/event drift', async () => {
  const b = await startBoard();
  try {
    // Open a ticket so we verify tickets & asks stay byte-for-byte unchanged
    b.app.api({ name: 'router', role: 'foreman' }, 'POST', '/api/projects', { name: 'Alpha', lead: 'alice' });
    b.app.api({ name: 'router', role: 'foreman' }, 'POST', '/api/tickets', { title: 'Keep untouched', project: 'Alpha', worker: 'alice' });
    const eventsBefore = JSON.stringify(b.app.store.allEvents());
    const ticketsBefore = JSON.stringify(b.app.api({ name: 'router', role: 'foreman' }, 'GET', '/api/tickets').body);

    await b.req('PUT', '/api/collection', {
      headers: { Authorization: `Bearer ${b.tokens.foreman}` },
      body: sampleCollection(),
    });

    // Hub is down while owner marks, leaves notes, and sends picks
    b.setHubUp(false);

    const view0 = await b.req('GET', '/api/collection', { headers: { Cookie: b.cookies.owner } });
    const solo = view0.json.items.find((x) => x.id === 'idea-solo');
    await b.req('POST', '/api/collection/mark', {
      headers: { Cookie: b.cookies.owner },
      body: { itemId: 'idea-solo', mark: 'love', fingerprint: solo.fingerprint },
    });

    // Note on 1-seat item (alice has active token) -> knocks alice + router; double-tap with same noteId dedups
    const noteBody = { itemId: 'idea-solo', noteId: 'note-uuid-1001', text: 'PRIVATE_NOTE_WORDS_XYZ' };
    const n1 = await b.req('POST', '/api/collection/note', { headers: { Cookie: b.cookies.owner }, body: noteBody });
    assert.equal(n1.status, 200);
    assert.equal(n1.json.deduped, false);
    assert.deepEqual(n1.json.note.recipients, ['alice', 'router']);
    assert.equal(n1.json.note.told, false);
    assert.equal(n1.json.note.deliveryState, 'waiting');

    const n1Dup = await b.req('POST', '/api/collection/note', { headers: { Cookie: b.cookies.owner }, body: noteBody });
    assert.equal(n1Dup.status, 200);
    assert.equal(n1Dup.json.deduped, true);

    // Same noteId with different text or different item must return 409 conflict (never silently drop words)
    const n1ConflictText = await b.req('POST', '/api/collection/note', {
      headers: { Cookie: b.cookies.owner },
      body: { itemId: 'idea-solo', noteId: 'note-uuid-1001', text: 'PRIVATE_NOTE_WORDS_XYZ plus more' },
    });
    assert.equal(n1ConflictText.status, 409);
    assert.equal(n1ConflictText.json.code, 'note_id_conflict');

    const n1ConflictItem = await b.req('POST', '/api/collection/note', {
      headers: { Cookie: b.cookies.owner },
      body: { itemId: 'idea-multi', noteId: 'note-uuid-1001', text: 'PRIVATE_NOTE_WORDS_XYZ' },
    });
    assert.equal(n1ConflictItem.status, 409);
    assert.equal(n1ConflictItem.json.code, 'note_id_conflict');

    // Note on multi-seat item -> knocks router ONLY
    const n2 = await b.req('POST', '/api/collection/note', {
      headers: { Cookie: b.cookies.owner },
      body: { itemId: 'idea-multi', noteId: 'note-uuid-1002', text: 'MULTI_SEAT_SECRET_999' },
    });
    assert.equal(n2.status, 200);
    assert.deepEqual(n2.json.note.recipients, ['router']);

    // Note on single-seat item with unregistered seat -> knocks router ONLY
    const n3 = await b.req('POST', '/api/collection/note', {
      headers: { Cookie: b.cookies.owner },
      body: { itemId: 'idea-ghost', noteId: 'note-uuid-1003', text: 'GHOST_SEAT_SECRET_888' },
    });
    assert.equal(n3.status, 200);
    assert.deepEqual(n3.json.note.recipients, ['router']);

    // Send picks twice (two distinct states without doubles); shown list is verified against live marks
    const p1 = await b.req('POST', '/api/collection/send-picks', {
      headers: { Cookie: b.cookies.owner },
      body: { sendId: 'picks-1001', shown: [{ itemId: 'idea-solo', mark: 'love' }] },
    });
    assert.equal(p1.status, 200);
    assert.deepEqual(p1.json.sent.recipients, ['curator', 'router']);
    // Retry with same sendId and same shown list dedups cleanly
    const p1Retry = await b.req('POST', '/api/collection/send-picks', {
      headers: { Cookie: b.cookies.owner },
      body: { sendId: 'picks-1001', shown: [{ itemId: 'idea-solo', mark: 'love' }] },
    });
    assert.equal(p1Retry.status, 200);
    assert.equal(p1Retry.json.deduped, true);

    await b.req('POST', '/api/collection/mark', {
      headers: { Cookie: b.cookies.owner },
      body: { itemId: 'idea-multi', mark: 'maybe' },
    });
    // Stale shown list from another device must return 409 picks_changed
    const pStale = await b.req('POST', '/api/collection/send-picks', {
      headers: { Cookie: b.cookies.owner },
      body: { sendId: 'picks-stale', shown: [{ itemId: 'idea-solo', mark: 'love' }] },
    });
    assert.equal(pStale.status, 409);
    assert.equal(pStale.json.code, 'picks_changed');

    const p2 = await b.req('POST', '/api/collection/send-picks', {
      headers: { Cookie: b.cookies.owner },
      body: { sendId: 'picks-1002', shown: [{ itemId: 'idea-solo', mark: 'love' }, { itemId: 'idea-multi', mark: 'maybe' }] },
    });
    assert.equal(p2.status, 200);
    assert.equal(p2.json.sent.counts.maybe, 1);

    // CRITICAL CHECKS while hub is down:
    // 1. store.inbox and GET /api/wakes hold ZERO note words and ZERO item titles
    const inboxTexts = b.app.store.inbox.undelivered().map((r) => r.text).join('\n');
    for (const secret of ['PRIVATE_NOTE_WORDS_XYZ', 'MULTI_SEAT_SECRET_999', 'GHOST_SEAT_SECRET_888', 'SECRET_ITEM_TITLE_ABC']) {
      assert.equal(inboxTexts.includes(secret), false, `inbox leaked ${secret}`);
    }
    assert.match(inboxTexts, /owner left a note for you in the reading collection/);
    assert.match(inboxTexts, /owner sent the picks/);

    const wakesOwner = await b.req('GET', '/api/wakes', { headers: { Cookie: b.cookies.owner } });
    assert.equal(wakesOwner.status, 200);
    for (const secret of ['PRIVATE_NOTE_WORDS_XYZ', 'SECRET_ITEM_TITLE_ABC']) {
      assert.equal(wakesOwner.text.includes(secret), false, `/api/wakes leaked ${secret}`);
    }

    // 2. STATION opening /s/alice and /s/router sees ZERO note words and ZERO item titles
    for (const seat of ['alice', 'router', 'curator']) {
      const sp = await b.req('GET', `/s/${seat}`, { headers: { Cookie: b.cookies.station } });
      assert.equal(sp.status, 200);
      for (const secret of ['PRIVATE_NOTE_WORDS_XYZ', 'MULTI_SEAT_SECRET_999', 'SECRET_ITEM_TITLE_ABC']) {
        assert.equal(sp.text.includes(secret), false, `station /s/${seat} leaked ${secret}`);
      }
    }

    // 3. Hub down tick sends nothing; hub comes up -> delivers knocks once, still zero words/titles in hub payload
    await b.app.tick();
    assert.equal(b.sentDms.length, 0);
    b.setHubUp(true);
    b.clock.t += 60 * 1000;
    await b.app.tick();
    assert.ok(b.sentDms.length >= 3, 'hub received knocks for alice, curator, router');
    const dmBlob = JSON.stringify(b.sentDms);
    for (const secret of ['PRIVATE_NOTE_WORDS_XYZ', 'MULTI_SEAT_SECRET_999', 'SECRET_ITEM_TITLE_ABC']) {
      assert.equal(dmBlob.includes(secret), false, `hub DM leaked ${secret}`);
    }
    const countAfterFirst = b.sentDms.length;
    b.clock.t += 60 * 1000;
    await b.app.tick();
    assert.equal(b.sentDms.length, countAfterFirst, 'no duplicate knocks on subsequent tick');

    // Note now reports told: true after delivery
    const viewAfter = await b.req('GET', '/api/collection', { headers: { Cookie: b.cookies.owner } });
    assert.equal(viewAfter.json.notes['idea-solo'][0].told, true);
    assert.equal(viewAfter.json.notes['idea-solo'][0].deliveryState, 'told');
    assert.equal(viewAfter.json.picksSent.length, 2);

    // 4. Single token-read exception: GET /api/collection/notes per-seat isolation
    // Add an unsent mark on idea-ghost (never sent via send-picks!) to confirm seats & foreman NEVER see unsent taps
    await b.req('POST', '/api/collection/mark', {
      headers: { Cookie: b.cookies.owner },
      body: { itemId: 'idea-ghost', mark: 'not_for_us' },
    });

    const aliceNotes = await b.req('GET', '/api/collection/notes', { headers: { Authorization: `Bearer ${b.tokens.alice}` } });
    assert.equal(aliceNotes.status, 200);
    assert.equal(aliceNotes.json.notes.length, 1);
    assert.equal(aliceNotes.json.notes[0].text, 'PRIVATE_NOTE_WORDS_XYZ');
    assert.equal(aliceNotes.json.picks.length, 0);
    assert.equal('total' in aliceNotes.json, false, 'no total count hinting other notes exist');
    assert.equal(aliceNotes.text.includes('MULTI_SEAT_SECRET_999'), false);
    assert.equal(aliceNotes.text.includes('idea-ghost'), false);

    const bobNotes = await b.req('GET', '/api/collection/notes', { headers: { Authorization: `Bearer ${b.tokens.bob}` } });
    assert.equal(bobNotes.status, 200);
    assert.deepEqual(bobNotes.json.notes, []);
    assert.deepEqual(bobNotes.json.picks, []);

    const curatorNotes = await b.req('GET', '/api/collection/notes', { headers: { Authorization: `Bearer ${b.tokens.curator}` } });
    assert.equal(curatorNotes.status, 200);
    assert.deepEqual(curatorNotes.json.notes, []);
    assert.equal(curatorNotes.json.picks.length, 2);
    assert.equal(curatorNotes.text.includes('idea-ghost'), false, 'unsent mark never visible to curator');

    const foremanNotes = await b.req('GET', '/api/collection/notes', { headers: { Authorization: `Bearer ${b.tokens.foreman}` } });
    assert.equal(foremanNotes.status, 200);
    assert.equal(foremanNotes.json.notes.length, 3);
    assert.equal(foremanNotes.json.picks.length, 2);
    assert.equal(foremanNotes.json.picks.every((p) => !p.picks.some((x) => x.itemId === 'idea-ghost')), true, 'unsent mark never visible to foreman');
    assert.equal(foremanNotes.json.picks.every((p) => p.counts.not_for_us === 0), true, 'unsent mark count never visible to foreman');

    // Refused callers on GET /api/collection/notes
    for (const [who, hdrs, want] of [
      ['unauth', {}, 401],
      ['house', { Cookie: b.cookies.house }, 401],
      ['ownerCookie', { Cookie: b.cookies.owner }, 403],
      ['station', { Cookie: b.cookies.station }, 403],
      ['viewer', { Authorization: `Bearer ${b.tokens.viewer}` }, 403],
    ]) {
      const r = await b.req('GET', '/api/collection/notes', { headers: hdrs });
      assert.equal(r.status, want, `GET /api/collection/notes as ${who}`);
    }

    // 5. Tickets, asks, and events are byte-for-byte unchanged
    assert.equal(JSON.stringify(b.app.store.allEvents()), eventsBefore);
    assert.equal(JSON.stringify(b.app.api({ name: 'router', role: 'foreman' }, 'GET', '/api/tickets').body), ticketsBefore);
  } finally {
    await b.close();
  }
});

test('backup & restore: marks/notes/picks round-trip, red on drop/tamper, muster verify & drill counts, zero re-knock, restore-then-upload', async () => {
  const b = await startBoard();
  try {
    // Even with zero collection items, trailer ALWAYS carries zero counts
    const emptyBk = exportBackup(b.app.store, b.clock.t);
    assert.equal(emptyBk.trailer.collection_marks, 0);
    assert.equal(emptyBk.trailer.collection_notes, 0);
    assert.equal(emptyBk.trailer.collection_picks, 0);
    assert.match(emptyBk.trailer.collection_sha256, /^[0-9a-f]{64}$/);
    const vEmpty = verifyBackup(emptyBk.text);
    assert.equal(vEmpty.ok, true);
    assert.equal(vEmpty.collection_marks, 0);

    // Older backup without any collection_* trailer fields still verifies green
    const legacyLines = emptyBk.text.trim().split('\n');
    const tr = JSON.parse(legacyLines.at(-1));
    delete tr.trailer.collection_marks;
    delete tr.trailer.collection_notes;
    delete tr.trailer.collection_picks;
    delete tr.trailer.collection_sha256;
    legacyLines[legacyLines.length - 1] = JSON.stringify(tr);
    const vLegacy = verifyBackup(legacyLines.join('\n') + '\n');
    assert.equal(vLegacy.ok, true, vLegacy.reason);

    // Populate collection, mark, leave an undelivered note (hub down), and send picks
    b.setHubUp(false);
    await b.req('PUT', '/api/collection', {
      headers: { Authorization: `Bearer ${b.tokens.foreman}` },
      body: sampleCollection(),
    });
    const v0 = await b.req('GET', '/api/collection', { headers: { Cookie: b.cookies.owner } });
    const solo = v0.json.items.find((x) => x.id === 'idea-solo');
    await b.req('POST', '/api/collection/mark', {
      headers: { Cookie: b.cookies.owner },
      body: { itemId: 'idea-solo', mark: 'love', fingerprint: solo.fingerprint },
    });
    await b.req('POST', '/api/collection/note', {
      headers: { Cookie: b.cookies.owner },
      body: { itemId: 'idea-solo', noteId: 'bk-note-0001', text: 'Keep this note across restore.' },
    });
    await b.req('POST', '/api/collection/send-picks', {
      headers: { Cookie: b.cookies.owner },
      body: { sendId: 'bk-picks-0001' },
    });

    // Nightly backup drill records collection counts
    const wb = b.app.writeBackup();
    assert.equal(wb.ok, true);
    const drill = b.app.store.drills.last('backup');
    assert.equal(drill.detail.collection_marks, 1);
    assert.equal(drill.detail.collection_notes, 1);
    assert.equal(drill.detail.collection_picks, 1);

    // CLI `muster verify` outputs counts and exits 0
    const cliOut = JSON.parse(execFileSync(process.execPath, [BIN, 'verify', wb.file], { encoding: 'utf8' }));
    assert.equal(cliOut.ok, true);
    assert.equal(cliOut.collection_marks, 1);
    assert.equal(cliOut.collection_notes, 1);
    assert.equal(cliOut.collection_picks, 1);

    const bk = exportBackup(b.app.store, b.clock.t);
    assert.equal(verifyBackup(bk.text).ok, true);

    // Falsify: drop each collection line or tamper text -> verifyBackup MUST fail RED
    for (const kind of ['collection_mark', 'collection_note', 'collection_picks']) {
      const dropped = bk.text.trim().split('\n').filter((l) => !l.includes(`"${kind}":`)).join('\n') + '\n';
      const vr = verifyBackup(dropped);
      assert.equal(vr.ok, false, `dropping ${kind} must fail verify`);
    }
    const tampered = bk.text.replace('Keep this note across restore.', 'Keep this note across RESTORE.');
    assert.equal(verifyBackup(tampered).ok, false, 'tampered note must fail verify');

    // Restore into a brand-new empty DB, hub reachable -> sends ZERO old knocks!
    const freshPath = join(b.dir, 'restored.db');
    const freshStore = openStore(freshPath);
    const res = restoreBackup(bk.text, freshStore);
    assert.equal(res.ok, true, res.reason);
    assert.equal(freshStore.inbox.undelivered().length, 0, 'restored store must have zero queued knocks');
    freshStore.close();

    // Boot a server on the restored DB with hub UP -> tick sends 0 DMs; THEN upload texts (with one edited) -> marks, notes, picks & changed-since-read re-attach!
    const restoredDms = [];
    const srv2 = makeServer({
      db: freshPath,
      chillacks: { url: 'http://hub.local', from: 'muster', token: 'test-hub-tok' },
      wakeSettleSeconds: 0,
    }, {
      now: () => b.clock.t + 60_000,
      fetch: async (url, init) => {
        restoredDms.push({ url: String(url), body: JSON.parse(String(init.body || '{}')) });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    const addr2 = await srv2.listen(0, '127.0.0.1');
    const base2 = `http://127.0.0.1:${addr2.port}`;
    try {
      await srv2.app.tick();
      assert.equal(restoredDms.length, 0, 'restored board must knock for NOTHING old');

      // Before uploading texts, foreman and alice already see restored notes & sent picks
      const fNotes = await fetch(base2 + '/api/collection/notes', { headers: { Authorization: `Bearer ${b.tokens.foreman}` } }).then((r) => r.json());
      assert.equal(fNotes.notes.length, 1);
      assert.equal(fNotes.notes[0].title, 'SECRET_ITEM_TITLE_ABC');
      assert.equal(fNotes.picks.length, 1);

      // Now upload collection texts AFTER restore, with idea-solo's sentence changed
      const reupload = sampleCollection();
      reupload.items[0].sentence = 'Changed after the backup was taken.';
      const upAfter = await fetch(base2 + '/api/collection', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${b.tokens.foreman}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(reupload),
      });
      assert.equal(upAfter.status, 200);

      // Sign in owner on restored board and verify marks, notes, picks, and changedSinceRead all re-attached
      const c2 = srv2.app.store.human.signinCode('owner', b.clock.t + 60_000);
      const s2 = srv2.app.store.human.redeem(c2, b.clock.t + 60_000);
      const view2 = await fetch(base2 + '/api/collection', { headers: { Cookie: `muster_session=${s2.session}` } }).then((r) => r.json());
      assert.equal(view2.marks['idea-solo'].mark, 'love');
      assert.equal(view2.notes['idea-solo'].length, 1);
      assert.equal(view2.notes['idea-solo'][0].text, 'Keep this note across restore.');
      assert.equal(view2.picksSent.length, 1);
      const soloRestored = view2.items.find((x) => x.id === 'idea-solo');
      assert.equal(soloRestored.changedSinceRead, true);
      assert.equal(soloRestored.changedSinceMark, true);
    } finally {
      await srv2.close();
    }
  } finally {
    await b.close();
  }
});
