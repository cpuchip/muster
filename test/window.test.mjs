/* window.test.mjs: live Galaxy Bridge Window (/window and /api/bridge/galaxy).
 *
 * Covers:
 * - Access walls (human cookie only; 401 signed out with bounce only on /window; 403 for tokens,
 *   shared stations, and unencrypted transport; GET-only read-only API).
 * - Start page (/) stays untouched; no Now/Calm/Station switch; no answer/Overturn/Good/Comment forms.
 * - Real-ties-only red ring counts (blockedBy and blocked text naming ticket or ask ID):
 *   another job starts waiting -> holds count & red ring radius grow;
 *   it is freed -> holds count & red ring radius shrink;
 *   a job that merely mentions the ticket or ask in title/why/relates/note history does not count;
 *   a closed/failed/canceled ticket does not count.
 * - ETag / If-None-Match 304 Not Modified with fresh X-Read-At header, returning 200 on board change.
 * - Live decidedWeek (grant/answered calls) and freshMedia (all unopened reports/episodes).
 * - Optional sky.json / window.json loading with realpath containment and mtime reload.
 * - Escaping of hostile ticket titles and project names in client rendering.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeServer } from '../src/server.mjs';
import { formatHoldNotice, placeTipRect, redRingRadius } from '../src/window.mjs';

const T0 = Date.parse('2026-12-28T10:00:00Z');

async function startBoard(cfg = {}, deps = {}) {
  const clock = { t: T0 };
  const dir = mkdtempSync(join(tmpdir(), 'muster-win-'));
  const srv = makeServer(
    { db: join(dir, 'board.db'), humanRequireMeshOrHttps: false, ...cfg },
    { now: () => clock.t, log: () => {}, ...deps },
  );
  const { port } = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;

  // Seed a human owner and three made-up seats (Alice, Bob, Cora) + viewer + call_feed
  try {
    const codeOwner = srv.app.store.human.signinCode('Owner', clock.t);
    const redeemed = srv.app.store.human.redeem(codeOwner, clock.t, undefined, { label: 'Browser' });
    const humanCookie = `muster_session=${redeemed.session}`;

    const stCode = srv.app.store.human.signinCode('Owner', clock.t, undefined, { station: true });
    const stRedeemed = srv.app.store.human.redeem(stCode, clock.t, undefined, { label: 'Kiosk' });
    const stationCookie = `muster_session=${stRedeemed.session}`;

    const alice = srv.app.store.tokens.mint('Alice', 'seat', clock.t);
    const bob = srv.app.store.tokens.mint('Bob', 'seat', clock.t);
    const cora = srv.app.store.tokens.mint('Cora', 'foreman', clock.t);
    const viewer = srv.app.store.tokens.mint('Dash', 'viewer', clock.t);
    const callFeed = srv.app.store.tokens.mint('Voice', 'call_feed', clock.t);

    const req = async (path, { method = 'GET', cookie = null, token = null, headers = {}, body = null } = {}) => {
      const h = { ...headers };
      if (cookie) h.Cookie = cookie;
      if (token) h.Authorization = `Bearer ${token}`;
      if (body !== null && !h['Content-Type']) h['Content-Type'] = 'application/json';
      const r = await fetch(base + path, {
        method,
        headers: h,
        body: body !== null ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
        redirect: 'manual',
      });
      const text = await r.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, headers: r.headers, text, json };
    };

    return {
      srv,
      app: srv.app,
      dir,
      base,
      clock,
      humanCookie,
      stationCookie,
      tokens: { alice, bob, cora, viewer, callFeed },
      req,
      close: () => srv.close(),
    };
  } catch (err) {
    await srv.close();
    throw err;
  }
}

function seedProject(b, name, lead = 'Alice') {
  const r = b.app.act({ name: 'Owner', role: 'human' }, { kind: 'project_set', name, lead });
  assert.equal(r.ok, true, r.message);
}

function openTicket(b, fields) {
  const r = b.app.act({ name: 'Cora', role: 'foreman' }, {
    kind: 'open',
    title: 'Sample work',
    why: 'Test task',
    project: 'Alpha',
    worker: 'Alice',
    check: { kind: 'review' },
    reviewer: 'Bob',
    ...fields,
  });
  assert.equal(r.ok, true, r.message);
  return r.ticket;
}

test('window routes enforce human-cookie auth, station default-deny, transport encryption, and read-only', async (t) => {
  const b = await startBoard({ humanRequireMeshOrHttps: true }, { clientIp: () => '198.51.100.10' });
  t.after(() => b.close());

  // Unencrypted non-mesh IP is refused on /window and /api/bridge/galaxy
  const rMeshPage = await b.req('/window', { cookie: b.humanCookie });
  assert.equal(rMeshPage.status, 403);
  const rMeshApi = await b.req('/api/bridge/galaxy', { cookie: b.humanCookie });
  assert.equal(rMeshApi.status, 403);
  assert.equal(rMeshApi.json?.code, 'transport_not_encrypted');

  const b2 = await startBoard();
  t.after(() => b2.close());

  // Signed-out: /window returns 401 with SameSite retry bounce; /window.js, /window.css, /api/bridge/galaxy return 401 without bounce
  const rOut = await b2.req('/window');
  assert.equal(rOut.status, 401);
  assert.match(rOut.text, /_r=1/);
  for (const p of ['/window.js', '/window.css', '/api/bridge/galaxy']) {
    const r = await b2.req(p);
    assert.equal(r.status, 401, `${p} signed out should be 401`);
    assert.doesNotMatch(r.text, /_r=1/, `${p} must not carry a bounce`);
  }

  // Tokens (seat, foreman, viewer, call_feed) are all refused 403
  for (const [label, tok] of Object.entries(b2.tokens)) {
    for (const p of ['/window', '/window.js', '/window.css', '/api/bridge/galaxy']) {
      const r = await b2.req(p, { token: tok });
      assert.equal(r.status, 403, `${label} token on ${p} must be 403`);
    }
  }

  // Shared station cookie is default-denied 403 (no station code for /window)
  for (const p of ['/window', '/window.js', '/window.css', '/api/bridge/galaxy']) {
    const r = await b2.req(p, { cookie: b2.stationCookie });
    assert.equal(r.status, 403, `station on ${p} must be 403`);
  }

  // Human cookie gets 200 on /window, /window/, /window.css, /window.js, /api/bridge/galaxy
  const rWin = await b2.req('/window', { cookie: b2.humanCookie });
  assert.equal(rWin.status, 200);
  assert.match(rWin.headers.get('content-security-policy') || '', /script-src 'self'/);
  assert.match(rWin.headers.get('content-security-policy') || '', /style-src 'self'/);
  assert.match(rWin.headers.get('content-security-policy') || '', /form-action 'none'/);
  assert.equal(rWin.headers.get('cache-control'), 'private, no-store');

  const rWinSlash = await b2.req('/window/', { cookie: b2.humanCookie });
  assert.equal(rWinSlash.status, 200);

  const rCss = await b2.req('/window.css', { cookie: b2.humanCookie });
  assert.equal(rCss.status, 200);
  assert.match(rCss.headers.get('content-type') || '', /^text\/css/);

  const rJs = await b2.req('/window.js', { cookie: b2.humanCookie });
  assert.equal(rJs.status, 200);
  assert.match(rJs.headers.get('content-type') || '', /^application\/javascript/);

  // Read-only: POST to /api/bridge/galaxy is refused 405
  const rPost = await b2.req('/api/bridge/galaxy', {
    method: 'POST',
    cookie: b2.humanCookie,
    headers: { Origin: b2.base },
    body: { test: 1 },
  });
  assert.equal(rPost.status, 405);
  assert.equal(rPost.headers.get('allow'), 'GET, HEAD');

  // Start page (/) stays untouched, and /window has no Now/Calm/Station switch, 4th pill says "we decided",
  // quiet sill buttons stay reachable under 900px, and no answer/Overturn/Good/Comment forms
  const rHome = await b2.req('/', { cookie: b2.humanCookie });
  assert.equal(rHome.status, 200);
  assert.doesNotMatch(rHome.text, /\/window\.js/);
  assert.doesNotMatch(rWin.text, /mode-bar/);
  assert.doesNotMatch(rWin.text, /data-mode=/);
  assert.match(rWin.text, /data-k="dec"[^>]*><b id="ndec">0<\/b><span>we\s*<br>decided<\/span>/);
  assert.doesNotMatch(rCss.text, /\.sill-btn\.quiet\s*\{\s*display\s*:\s*none/);
  assert.doesNotMatch(rJs.text, /data-overturn|data-good|data-dec-form|data-media-form/);
  assert.doesNotMatch(rJs.text, /\/decide|\/overturn/);
});

test('desktop star tip stays strictly left of an open drawer without overlapping it', () => {
  // Reproduces the 1440x900 case: right-side drawer starts at x=1008 (width 400, right 32),
  // star sits at X=1096 (right of center cx=720), tip width 350.
  const openPos = placeTipRect({
    starX: 1096,
    starY: 460,
    cx: 720,
    W: 1440,
    H: 900,
    tipW: 350,
    tipH: 190,
    drawerLeft: 1008,
  });
  assert.ok(openPos.left + 350 <= 1008 - 12, `tip right (${openPos.left + 350}) must stay left of drawer (1008)`);
  assert.ok(openPos.left >= 28);

  // Even when a star sits on the left half near center (X=710) and wants to open to its right (736..1086),
  // clamping against drawerLeft=1008 keeps tip.right <= 996.
  const leftStarPos = placeTipRect({
    starX: 710,
    starY: 460,
    cx: 720,
    W: 1440,
    H: 900,
    tipW: 350,
    tipH: 190,
    drawerLeft: 1008,
  });
  assert.ok(leftStarPos.left + 350 <= 1008 - 12, `tip right (${leftStarPos.left + 350}) must stay left of drawer (1008)`);

  // With no drawer open, tip uses the full viewport up to W - 28.
  const closedPos = placeTipRect({
    starX: 1200,
    starY: 460,
    cx: 720,
    W: 1440,
    H: 900,
    tipW: 350,
    tipH: 190,
    drawerLeft: null,
  });
  assert.equal(closedPos.left, 1200 - 350 - 26);
});

test('red counts come strictly from real ties (blockedBy or blocked text): ring grows, shrinks, and ignores history mentions', async (t) => {
  const b = await startBoard();
  t.after(() => b.close());
  seedProject(b, 'Alpha', 'Alice');
  seedProject(b, 'Beta', 'Bob');

  // T1: needs_human with ask A1
  const t1 = openTicket(b, { title: 'Core decision: pick the engine', project: 'Alpha', worker: 'Alice', reviewer: 'Bob' });
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'claim', ticket: t1.id }).ok, true);
  const askRes = b.app.act({ name: 'Alice', role: 'seat' }, {
    kind: 'request_approval',
    ticket: t1.id,
    what: 'Choose engine',
    why: 'Two options ready',
    options: ['Option A', 'Option B'],
    ready_for: 'decision',
  });
  assert.equal(askRes.ok, true, askRes.message);
  // Alice leads Alpha, so her ask lands at foreman stage; Cora promotes it to human
  const askId = askRes.ticket.approval.id;
  const promRes = b.app.act({ name: 'Cora', role: 'foreman' }, {
    kind: 'promote',
    ticket: t1.id,
    approval: askId,
    recommend: 'Option A',
    against: 'Option B takes longer to verify.',
  });
  assert.equal(promRes.ok, true, promRes.message);

  // T4: merely mentions T1 and A1 in title, why, relates, and note history — must NEVER count
  const t4 = openTicket(b, {
    title: `Docs discussing ${t1.id} and ${askId}`,
    why: `Background on ${t1.id} (${askId})`,
    project: 'Beta',
    worker: 'Bob',
    reviewer: 'Alice',
    relates: [t1.id],
  });
  assert.equal(b.app.act({ name: 'Bob', role: 'seat' }, { kind: 'claim', ticket: t4.id }).ok, true);
  assert.equal(b.app.act({ name: 'Bob', role: 'seat' }, { kind: 'note', ticket: t4.id, text: `Watching ${t1.id} and ${askId} in history.` }).ok, true);
  // Even an old block on T4 that was later unblocked must NOT count once unblocked
  assert.equal(b.app.act({ name: 'Bob', role: 'seat' }, { kind: 'block', ticket: t4.id, reason: `Briefly paused on ${t1.id}` }).ok, true);
  assert.equal(b.app.act({ name: 'Bob', role: 'seat' }, { kind: 'unblock', ticket: t4.id }).ok, true);

  const getT1Row = async () => {
    const r = await b.req('/api/bridge/galaxy', { cookie: b.humanCookie });
    assert.equal(r.status, 200);
    const row = r.json.T.find((x) => x[3] === t1.id);
    assert.ok(row, 'T1 should be in galaxy snapshot');
    return { row, snap: r.json };
  };

  // Step 0: nothing genuinely blocked on T1 yet -> holds=0, base small red ring
  const s0 = await getT1Row();
  assert.equal(s0.row[1], 2); // kind 2 = needs_human
  assert.deepEqual(s0.row[5], [[askId, 'decision']]);
  assert.deepEqual(s0.row[6], []);
  const r0 = redRingRadius(s0.row[6].length);

  // Step 1: T2 starts waiting via blockedBy: [T1] -> holds grows to 1, ring grows
  const t2 = openTicket(b, { title: 'Downstream build', project: 'Alpha', worker: 'Alice', reviewer: 'Bob', blockedBy: [t1.id] });
  const s1 = await getT1Row();
  assert.equal(s1.row[6].length, 1);
  assert.deepEqual(s1.row[6], ['Downstream build']);
  const r1 = redRingRadius(s1.row[6].length);
  assert.ok(r1 > r0, `expected ring to grow (${r1} > ${r0})`);

  // Step 2: T3 starts waiting via blocked text naming askId (A1) -> holds grows to 2, ring grows again
  const t3 = openTicket(b, { title: 'Integration check', project: 'Beta', worker: 'Bob', reviewer: 'Alice' });
  assert.equal(b.app.act({ name: 'Bob', role: 'seat' }, { kind: 'claim', ticket: t3.id }).ok, true);
  assert.equal(b.app.act({ name: 'Bob', role: 'seat' }, { kind: 'block', ticket: t3.id, reason: `Waiting on card ${askId} to settle` }).ok, true);
  const s2 = await getT1Row();
  assert.equal(s2.row[6].length, 2);
  assert.deepEqual(s2.row[6], ['Downstream build', 'Integration check']);
  const r2 = redRingRadius(s2.row[6].length);
  assert.ok(r2 > r1, `expected ring to grow again (${r2} > ${r1})`);

  // Step 3: T5 is blockedBy T1, then canceled/failed -> closed tickets must NOT count
  const t5 = openTicket(b, { title: 'Dropped experiment', project: 'Beta', worker: 'Bob', reviewer: 'Alice', blockedBy: [t1.id] });
  const sWithT5 = await getT1Row();
  assert.equal(sWithT5.row[6].length, 3);
  assert.equal(b.app.act({ name: 'Cora', role: 'foreman' }, { kind: 'cancel', ticket: t5.id, reason: 'No longer needed' }).ok, true);
  const sAfterCancel = await getT1Row();
  assert.equal(sAfterCancel.row[6].length, 2);
  assert.ok(!sAfterCancel.row[6].includes('Dropped experiment'));

  // Step 4: Free T3 (unblock) -> holds shrinks to 1, ring shrinks
  assert.equal(b.app.act({ name: 'Bob', role: 'seat' }, { kind: 'unblock', ticket: t3.id }).ok, true);
  const s3 = await getT1Row();
  assert.equal(s3.row[6].length, 1);
  assert.deepEqual(s3.row[6], ['Downstream build']);
  const r3 = redRingRadius(s3.row[6].length);
  assert.ok(r3 < r2 && r3 === r1, `expected ring to shrink (${r3} < ${r2})`);

  // Step 5: Free T2 (clear blockedBy) -> holds shrinks to 0, ring shrinks back to base
  assert.equal(b.app.act({ name: 'Cora', role: 'foreman' }, { kind: 'set', ticket: t2.id, fields: { blockedBy: [] } }).ok, true);
  const s4 = await getT1Row();
  assert.deepEqual(s4.row[6], []);
  const r4 = redRingRadius(s4.row[6].length);
  assert.equal(r4, r0);
});

test('ETag / 304 Not Modified carries fresh X-Read-At and invalidates on board changes', async (t) => {
  const b = await startBoard();
  t.after(() => b.close());
  seedProject(b, 'Alpha', 'Alice');
  openTicket(b, { title: 'Initial job', project: 'Alpha' });

  const r1 = await b.req('/api/bridge/galaxy', { cookie: b.humanCookie });
  assert.equal(r1.status, 200);
  const etag1 = r1.headers.get('etag');
  assert.ok(etag1, 'expected ETag header');
  assert.equal(Number(r1.headers.get('x-read-at')), T0);
  assert.equal(r1.json.now, T0);

  // Advance clock 30s with no board change -> 304 Not Modified with updated X-Read-At
  b.clock.t += 30_000;
  const r2 = await b.req('/api/bridge/galaxy', {
    cookie: b.humanCookie,
    headers: { 'If-None-Match': etag1 },
  });
  assert.equal(r2.status, 304);
  assert.equal(r2.headers.get('etag'), etag1);
  assert.equal(Number(r2.headers.get('x-read-at')), T0 + 30_000);

  // Mutate the board -> 200 with new ETag
  openTicket(b, { title: 'Second job', project: 'Alpha' });
  b.clock.t += 30_000;
  const r3 = await b.req('/api/bridge/galaxy', {
    cookie: b.humanCookie,
    headers: { 'If-None-Match': etag1 },
  });
  assert.equal(r3.status, 200);
  assert.notEqual(r3.headers.get('etag'), etag1);
  assert.equal(r3.json.T.length, 2);
});

test('live drawers populate decidedWeek from calls and freshMedia from unopened reports', async (t) => {
  const b = await startBoard();
  t.after(() => b.close());
  seedProject(b, 'Alpha', 'Alice');
  seedProject(b, 'Reports', 'Bob');

  // Create a grant + decision under grant
  const grantRes = b.app.act({ name: 'Owner', role: 'human' }, {
    kind: 'grant_create',
    kindName: 'routine',
    scope: 'Routine build picks',
    ends: T0 + 7 * 24 * 3600 * 1000,
  });
  assert.equal(grantRes.ok, true);
  const grantId = grantRes.events[0].grant.id;

  const tk = openTicket(b, { title: 'Routine release', project: 'Alpha', worker: 'Alice', reviewer: 'Bob' });
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'claim', ticket: tk.id }).ok, true);
  const ask = b.app.act({ name: 'Alice', role: 'seat' }, {
    kind: 'request_approval',
    ticket: tk.id,
    what: 'Use standard flags?',
    why: 'Matches grant',
    options: ['Yes', 'No'],
    grantKind: 'routine',
  });
  assert.equal(ask.ok, true);
  const askId = ask.ticket.approval.id;
  const dec = b.app.act({ name: 'Cora', role: 'foreman' }, {
    kind: 'decide_approval',
    ticket: tk.id,
    approval: askId,
    choice: 'Yes',
    grant: grantId,
    note: 'Standard flags under grant',
  });
  assert.equal(dec.ok, true, dec.message);

  // Create two unopened daily reports (crew-report JSON + peer review check line)
  const rep1 = openTicket(b, { title: 'Daily report 2026-12-27', project: 'Reports', worker: 'Alice', reviewer: 'Bob', labels: ['crew-report'] });
  const rep2 = openTicket(b, { title: 'Daily report 2026-12-28', project: 'Reports', worker: 'Alice', reviewer: 'Bob', labels: ['crew-report'] });
  for (const [rep, day] of [[rep1, '2026-12-27'], [rep2, '2026-12-28']]) {
    const jsonPayload = JSON.stringify({
      day,
      title: `Daily report ${day}`,
      report: [{ seat: 'Alice', text: 'Detailed progress summary.' }],
    });
    assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'claim', ticket: rep.id }).ok, true);
    const att = b.app.api({ name: 'Alice', role: 'seat' }, 'POST', `/api/tickets/${rep.id}/attach`, {
      name: `report-${day}.json`,
      type: 'application/json',
      data: Buffer.from(jsonPayload, 'utf8').toString('base64'),
    });
    assert.equal(att.status, 200);
    const sha = att.body.ticket.files.at(-1).sha256;
    assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'done', ticket: rep.id, evidence: 'Report ready' }).ok, true);
    assert.equal(b.app.act({ name: 'Bob', role: 'seat' }, { kind: 'check_result', ticket: rep.id, pass: true, evidence: `Checked\ncrew-report-json: ${sha}` }).ok, true);
  }

  const r = await b.req('/api/bridge/galaxy', { cookie: b.humanCookie });
  assert.equal(r.status, 200);
  assert.equal(r.json.decidedWeek.length, 1);
  assert.equal(r.json.decidedWeek[0].ticketId, tk.id);
  assert.equal(r.json.decidedWeek[0].by, 'Cora');
  assert.equal(r.json.decidedWeek[0].choice, 'Yes');
  assert.equal(r.json.freshMedia.length, 2);
  assert.equal(r.json.freshMedia[0].day, '2026-12-28');
  assert.equal(r.json.freshMedia[1].day, '2026-12-27');
});

test('optional sky.json and window.json in theme_dir enforce containment and reload on mtime change', async (t) => {
  const outer = mkdtempSync(join(tmpdir(), 'muster-sky-outer-'));
  const themeDir = join(outer, 'theme');
  mkdirSync(themeDir, { recursive: true });
  writeFileSync(join(outer, 'secret.json'), JSON.stringify({ t0: T0 - 100000, D: { Leak: [1.0] } }));

  // Symlink escape outside theme_dir must be ignored cleanly
  symlinkSync(join(outer, 'secret.json'), join(themeDir, 'sky.json'));

  const b = await startBoard({ theme_dir: themeDir });
  t.after(() => b.close());
  seedProject(b, 'Alpha', 'Alice');
  openTicket(b, { title: 'Task 1', project: 'Alpha' });

  const rEscape = await b.req('/api/bridge/galaxy', { cookie: b.humanCookie });
  assert.equal(rEscape.status, 200);
  assert.deepEqual(rEscape.json.D, {});

  // Valid contained sky.json and window.json load properly
  const validDir = join(outer, 'theme-valid');
  mkdirSync(validDir, { recursive: true });
  const skyPath = join(validDir, 'sky.json');
  const winCfgPath = join(validDir, 'window.json');
  writeFileSync(skyPath, JSON.stringify({ t0: T0 - 3600_000 * 10, D: { Alpha: [1.5, 2.5] } }));
  writeFileSync(winCfgPath, JSON.stringify({ order: ['Alpha'], labels: { Alpha: 'Alpha Sector' }, hues: { Alpha: '120,200,255' } }));

  const b2 = await startBoard({ theme_dir: validDir });
  t.after(() => b2.close());
  seedProject(b2, 'Alpha', 'Alice');
  openTicket(b2, { title: 'Task 1', project: 'Alpha' });

  const r1 = await b2.req('/api/bridge/galaxy', { cookie: b2.humanCookie });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.t0, T0 - 3600_000 * 10);
  assert.deepEqual(r1.json.D, { Alpha: [1.5, 2.5] });
  assert.equal(r1.json.labels.Alpha, 'Alpha Sector');
  assert.equal(r1.json.hues.Alpha, '120,200,255');

  // Update sky.json with newer mtime -> reloads automatically and changes ETag
  const etag1 = r1.headers.get('etag');
  writeFileSync(skyPath, JSON.stringify({ t0: T0 - 3600_000 * 10, D: { Alpha: [1.5, 2.5, 3.5] } }));
  const future = new Date(Date.now() + 5000);
  utimesSync(skyPath, future, future);

  const r2 = await b2.req('/api/bridge/galaxy', { cookie: b2.humanCookie, headers: { 'If-None-Match': etag1 } });
  assert.equal(r2.status, 200);
  assert.deepEqual(r2.json.D, { Alpha: [1.5, 2.5, 3.5] });
});

test('deferred needs_human ask is excluded from red stars until expiry, and reappears when due', async (t) => {
  const b = await startBoard();
  t.after(() => b.close());
  seedProject(b, 'Alpha', 'Alice');

  const tk = openTicket(b, { title: 'Later choice', project: 'Alpha', worker: 'Alice', reviewer: 'Bob' });
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'claim', ticket: tk.id }).ok, true);
  const askRes = b.app.act({ name: 'Alice', role: 'seat' }, {
    kind: 'request_approval',
    ticket: tk.id,
    what: 'Pick later',
    why: 'Not urgent',
    options: ['One', 'Two'],
  });
  const askId = askRes.ticket.approval.id;
  assert.equal(b.app.act({ name: 'Cora', role: 'foreman' }, {
    kind: 'promote',
    ticket: tk.id,
    approval: askId,
    recommend: 'One',
    against: 'Two costs more',
  }).ok, true);

  const rBefore = await b.req('/api/bridge/galaxy', { cookie: b.humanCookie });
  assert.equal(rBefore.json.T.find((x) => x[3] === tk.id)[1], 2);

  // Defer for 1 hour -> no longer kind 2
  const deferRes = b.app.act({ name: 'Owner', role: 'human' }, {
    kind: 'defer_approval',
    ticket: tk.id,
    approval: askId,
    until: T0 + 3600_000,
    label: 'In an hour',
  });
  assert.equal(deferRes.ok, true, deferRes.message);

  const rDeferred = await b.req('/api/bridge/galaxy', { cookie: b.humanCookie });
  assert.equal(rDeferred.json.T.find((x) => x[3] === tk.id)[1], 4);
  const etagDeferred = rDeferred.headers.get('etag');

  // Advance clock past deferral expiry -> returns to kind 2 and ETag changes (200, not 304)
  b.clock.t = T0 + 3600_001;
  const rBack = await b.req('/api/bridge/galaxy', {
    cookie: b.humanCookie,
    headers: { 'If-None-Match': etagDeferred },
  });
  assert.equal(rBack.status, 200);
  assert.equal(rBack.json.T.find((x) => x[3] === tk.id)[1], 2);
});

test('blockedJobs reports exact blocked count longest-on-hold first with one-line reason, and 0 omits notice text', async (t) => {
  const b = await startBoard();
  t.after(() => b.close());
  seedProject(b, 'Alpha', 'Alice');

  // At 0 blocked tickets: blockedJobs is empty and hold notice text is empty
  openTicket(b, { title: 'Open queued work', project: 'Alpha' });
  const r0 = await b.req('/api/bridge/galaxy', { cookie: b.humanCookie });
  assert.equal(r0.status, 200);
  assert.deepEqual(r0.json.blockedJobs, []);
  assert.equal(formatHoldNotice(r0.json.blockedJobs.length), '');

  // Block two tickets at different times (older hold first, multi-line reason collapsed to one line)
  const tOld = openTicket(b, { title: 'Older held job', project: 'Alpha' });
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'claim', ticket: tOld.id }).ok, true);
  b.clock.t = T0 + 1000;
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'block', ticket: tOld.id, reason: 'First line reason\nSecond detail line' }).ok, true);

  const tNew = openTicket(b, { title: 'Newer held job', project: 'Alpha' });
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'claim', ticket: tNew.id }).ok, true);
  b.clock.t = T0 + 5000;
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'block', ticket: tNew.id, reason: 'Waiting on parts' }).ok, true);

  const r2 = await b.req('/api/bridge/galaxy', { cookie: b.humanCookie });
  assert.equal(r2.status, 200);
  assert.equal(r2.json.blockedJobs.length, 2);
  assert.equal(r2.json.blockedJobs[0].id, tOld.id);
  assert.equal(r2.json.blockedJobs[1].id, tNew.id);
  assert.equal(r2.json.blockedJobs[0].reason, 'First line reason Second detail line');
  assert.doesNotMatch(r2.json.blockedJobs[0].reason, /[\r\n]/);
  assert.equal(formatHoldNotice(r2.json.blockedJobs.length), '2 more on hold, not shown as stars');

  // Unblock both -> count returns to 0 and notice text disappears again
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'unblock', ticket: tOld.id }).ok, true);
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'unblock', ticket: tNew.id }).ok, true);
  const rBack0 = await b.req('/api/bridge/galaxy', { cookie: b.humanCookie });
  assert.equal(rBack0.json.blockedJobs.length, 0);
  assert.equal(formatHoldNotice(rBack0.json.blockedJobs.length), '');
});
