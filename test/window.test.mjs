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
import vm from 'node:vm';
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
    assert.equal(b.app.act({ name: 'Bob', role: 'seat' }, { kind: 'check_result', ticket: rep.id, pass: true, method: 'read', evidence: `Checked\ncrew-report-json: ${sha}` }).ok, true);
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
  assert.equal(formatHoldNotice(r2.json.blockedJobs.length), '2 more not shown as stars');

  // Writing a note on the oldest blocked job must NOT move it behind newer blocked jobs (longest-first uses block event time)
  b.clock.t = T0 + 90_000;
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'note', ticket: tOld.id, text: 'Still checking supplier status' }).ok, true);
  const rAfterNote = await b.req('/api/bridge/galaxy', { cookie: b.humanCookie });
  assert.equal(rAfterNote.status, 200);
  assert.equal(rAfterNote.json.blockedJobs[0].id, tOld.id, 'oldest blocked ticket must stay first after a note');
  assert.equal(rAfterNote.json.blockedJobs[0].since, T0 + 1000, 'since must reflect the block event time');

  // Unblock both -> count returns to 0 and notice text disappears again
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'unblock', ticket: tOld.id }).ok, true);
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'unblock', ticket: tNew.id }).ok, true);
  const rBack0 = await b.req('/api/bridge/galaxy', { cookie: b.humanCookie });
  assert.equal(rBack0.json.blockedJobs.length, 0);
  assert.equal(formatHoldNotice(rBack0.json.blockedJobs.length), '');
});

test('undrawnJobs counts every open non-star job plus failed (hold, lead, foreman, deferred, failed) sorted longest-first by entry event', async (t) => {
  const b = await startBoard();
  t.after(() => b.close());
  seedProject(b, 'Alpha', 'Alice');

  // 1. Blocked (hold)
  const tHold = openTicket(b, { title: 'Held on hardware', project: 'Alpha', worker: 'Alice', reviewer: 'Bob' });
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'claim', ticket: tHold.id }).ok, true);
  b.clock.t = T0 + 1000;
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'block', ticket: tHold.id, reason: 'Waiting on cable' }).ok, true);

  // 2. Waiting for a lead (Bob works on Alpha where Alice is lead -> request_approval lands at needs_lead)
  const tLead = openTicket(b, { title: 'Needs lead call', project: 'Alpha', worker: 'Bob', reviewer: 'Alice' });
  assert.equal(b.app.act({ name: 'Bob', role: 'seat' }, { kind: 'claim', ticket: tLead.id }).ok, true);
  b.clock.t = T0 + 2000;
  assert.equal(b.app.act({ name: 'Bob', role: 'seat' }, {
    kind: 'request_approval', ticket: tLead.id, what: 'Pick bus speed', why: 'Two valid rates', options: ['Fast', 'Safe'],
  }).ok, true);

  // 3. Waiting for the router (Alice is lead of Alpha -> request_approval lands at needs_foreman)
  const tForeman = openTicket(b, { title: 'Needs router triage', project: 'Alpha', worker: 'Alice', reviewer: 'Bob' });
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'claim', ticket: tForeman.id }).ok, true);
  b.clock.t = T0 + 3000;
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, {
    kind: 'request_approval', ticket: tForeman.id, what: 'Schedule window', why: 'Needs routing', options: ['Today', 'Tomorrow'],
  }).ok, true);

  // 4. Deferred human card ("Put off by you")
  const tDef = openTicket(b, { title: 'Put off card', project: 'Alpha', worker: 'Alice', reviewer: 'Bob' });
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'claim', ticket: tDef.id }).ok, true);
  const aDef = b.app.act({ name: 'Alice', role: 'seat' }, {
    kind: 'request_approval', ticket: tDef.id, what: 'Review later', why: 'Not urgent', options: ['Yes', 'No'],
  }).ticket.approval.id;
  assert.equal(b.app.act({ name: 'Cora', role: 'foreman' }, {
    kind: 'promote', ticket: tDef.id, approval: aDef, recommend: 'Yes', against: 'No delays it',
  }).ok, true);
  b.clock.t = T0 + 4000;
  assert.equal(b.app.act({ name: 'Owner', role: 'human' }, {
    kind: 'defer_approval', ticket: tDef.id, approval: aDef, until: T0 + 86400_000, label: 'Tomorrow',
  }).ok, true);

  // 5. Failed
  const tFail = openTicket(b, { title: 'Failed probe', project: 'Alpha', worker: 'Alice', reviewer: 'Bob' });
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'claim', ticket: tFail.id }).ok, true);
  b.clock.t = T0 + 5000;
  assert.equal(b.app.act({ name: 'Cora', role: 'foreman' }, { kind: 'fail', ticket: tFail.id, reason: 'Hardware fault' }).ok, true);

  // Add later notes on each -> entry timestamp must not shift
  b.clock.t = T0 + 50_000;
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'note', ticket: tHold.id, text: 'Checked again' }).ok, true);
  assert.equal(b.app.act({ name: 'Bob', role: 'seat' }, { kind: 'note', ticket: tLead.id, text: 'Extra detail' }).ok, true);

  const r = await b.req('/api/bridge/galaxy', { cookie: b.humanCookie });
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.json.undrawnJobs), 'expected undrawnJobs array');
  assert.equal(r.json.undrawnJobs.length, 5);
  const byId = new Map(r.json.undrawnJobs.map((x) => [x.id, x]));
  assert.equal(byId.get(tHold.id)?.kind, 'hold');
  assert.equal(byId.get(tHold.id)?.since, T0 + 1000);
  assert.equal(byId.get(tLead.id)?.kind, 'lead');
  assert.equal(byId.get(tLead.id)?.since, T0 + 2000);
  assert.equal(byId.get(tForeman.id)?.kind, 'foreman');
  assert.equal(byId.get(tForeman.id)?.since, T0 + 3000);
  assert.equal(byId.get(tDef.id)?.kind, 'deferred');
  assert.equal(byId.get(tDef.id)?.since, T0 + 4000);
  assert.equal(byId.get(tFail.id)?.kind, 'failed');
  assert.equal(byId.get(tFail.id)?.since, T0 + 5000);
});

/* Lightweight DOM + Canvas harness that executes the ACTUAL served /window.js against a live test server. */
async function runRealWindowClient(b, { viewport = { width: 1440, height: 900 } } = {}) {
  const [rHtml, rCss, rJs] = await Promise.all([
    b.req('/window', { cookie: b.humanCookie }),
    b.req('/window.css', { cookie: b.humanCookie }),
    b.req('/window.js', { cookie: b.humanCookie }),
  ]);
  assert.equal(rHtml.status, 200);
  assert.equal(rCss.status, 200);
  assert.equal(rJs.status, 200);

  const elements = new Map();
  const makeEl = (id, tag = 'div', className = '') => {
    const attrs = new Map();
    const classes = new Set(className ? className.split(/\s+/) : []);
    let _text = '';
    let _html = '';
    const el = {
      id,
      tagName: tag.toUpperCase(),
      hidden: id === 'drawer' || id === 'tip' || id === 'say-hold-wrap',
      style: {},
      dataset: {},
      width: viewport.width,
      height: viewport.height,
      get className() { return [...classes].join(' '); },
      set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach((x) => classes.add(x)); },
      classList: {
        toggle(name, force) {
          const on = force === undefined ? !classes.has(name) : Boolean(force);
          if (on) classes.add(name); else classes.delete(name);
          return on;
        },
        contains: (name) => classes.has(name),
      },
      get textContent() { return _text; },
      set textContent(v) { _text = String(v ?? ''); },
      get innerHTML() { return _html; },
      set innerHTML(v) { _html = String(v ?? ''); },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      getBoundingClientRect() {
        if (id === 'drawer') return { left: viewport.width - 432, top: 78, width: 400, height: 700, right: viewport.width - 32, bottom: 778 };
        if (id === 'tip') return { left: parseFloat(el.style.left) || 0, top: parseFloat(el.style.top) || 0, width: 350, height: 190 };
        if (id === 'hud-top') return { left: 300, top: 24, width: 760, height: 54, bottom: 78 };
        return { left: 0, top: 0, width: 100, height: 44 };
      },
      addEventListener() {},
      closest(sel) {
        if (sel === '.hold-link' && (id === 'hold-link' || classes.has('hold-link'))) return el;
        if (sel === '#sill .sill-btn' && classes.has('sill-btn')) return el;
        if (sel === '[data-focus-star]' && el.dataset.focusStar) return el;
        return null;
      },
    };
    elements.set(id, el);
    return el;
  };

  const arcCalls = [];
  const makeCtx = (recordArcs) => {
    let lastArc = null;
    return {
      setTransform() {},
      scale() {},
      fillRect() {},
      drawImage() {},
      beginPath() { lastArc = null; },
      moveTo() {},
      lineTo() {},
      quadraticCurveTo() {},
      arc(x, y, r) { lastArc = { x, y, r }; },
      rect() {},
      roundRect() {},
      fill() {},
      stroke() { if (recordArcs && lastArc) arcCalls.push({ ...lastArc, strokeStyle: this.strokeStyle, lineWidth: this.lineWidth }); },
      save() {},
      restore() {},
      setLineDash() {},
      fillText() {},
      measureText(s) { return { width: String(s || '').length * 7 }; },
      createRadialGradient() { return { addColorStop() {} }; },
      createLinearGradient() { return { addColorStop() {} }; },
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      font: '',
      textAlign: 'left',
    };
  };

  const canvasEl = makeEl('c', 'canvas');
  canvasEl.getContext = () => makeCtx(true);
  makeEl('hud-top');
  makeEl('say');
  makeEl('say-head');
  makeEl('say-sub', 'small');
  makeEl('say-meta', 'span');
  makeEl('say-hold-wrap', 'span');
  const holdBtn = makeEl('hold-link', 'button', 'hold-link');
  holdBtn.dataset.k = 'hold';
  const sillBtns = ['2', '1', '3', 'dec', 'new'].map((k) => {
    const sb = makeEl('sill-' + k, 'button', 'sill-btn');
    sb.dataset.k = k;
    return sb;
  });
  for (const id of ['n2', 'n1', 'n3', 'ndec', 'nnew', 'drawer', 'drawer-title', 'drawer-body', 'drawer-close', 'tip']) {
    makeEl(id);
  }

  const docListeners = new Map();
  const winListeners = new Map();
  const intervals = [];
  const timeouts = [];
  let timerSeq = 1;
  const activeTimers = new Map();

  const document = {
    hidden: false,
    getElementById: (id) => elements.get(id) || null,
    querySelector: (sel) => (sel === '.hold-link' ? holdBtn : null),
    querySelectorAll: (sel) => (sel === '#sill .sill-btn' ? sillBtns : []),
    createElement: (tag) => {
      if (tag === 'canvas') return { width: 0, height: 0, getContext: () => makeCtx(false) };
      return makeEl('tmp-' + Math.random(), tag);
    },
    addEventListener(ev, fn) {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
  };

  const sandbox = {
    document,
    innerWidth: viewport.width,
    innerHeight: viewport.height,
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: true }),
    performance: { now: () => 1000 },
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    Boolean,
    RegExp,
    JSON,
    encodeURIComponent,
    decodeURIComponent,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    setTimeout(fn, ms) {
      const id = timerSeq++;
      const rec = { id, fn, ms };
      activeTimers.set(id, rec);
      timeouts.push(rec);
      return id;
    },
    clearTimeout(id) { activeTimers.delete(id); },
    setInterval(fn, ms) {
      const id = timerSeq++;
      const rec = { id, fn, ms };
      activeTimers.set(id, rec);
      intervals.push(rec);
      return id;
    },
    clearInterval(id) { activeTimers.delete(id); },
    addEventListener(ev, fn) {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    },
    fetch: (url, opts = {}) => fetch(b.base + url, {
      ...opts,
      headers: { ...(opts.headers || {}), Cookie: b.humanCookie },
    }),
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;

  vm.runInNewContext(rJs.text, sandbox, { filename: 'window.js' });

  const waitForPoll = async (targetCount) => {
    for (let i = 0; i < 60; i++) {
      const hasNextTimer = [...activeTimers.values()].some((x) => x.ms === 30000);
      if (sandbox.__musterWindow().pollCount >= targetCount && sandbox.__musterWindow().status === 'live' && hasNextTimer) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error('timed out waiting for window.js poll ' + targetCount);
  };
  await waitForPoll(1);

  return {
    html: rHtml.text,
    css: rCss.text,
    js: rJs.text,
    sandbox,
    elements,
    arcCalls,
    click(target) {
      for (const fn of docListeners.get('click') || []) fn({ target });
    },
    async triggerPoll() {
      const next = sandbox.__musterWindow().pollCount + 1;
      const pending = [...activeTimers.values()].find((x) => x.ms === 30000);
      assert.ok(pending, 'expected scheduled 30s poll timer');
      activeTimers.delete(pending.id);
      pending.fn();
      await waitForPoll(next);
    },
    triggerAgeTick() {
      const tick = intervals.find((x) => x.ms === 10000 && activeTimers.has(x.id));
      assert.ok(tick, 'expected active 10s age interval');
      tick.fn();
    },
  };
}

test('served /window page has 44px hold-link, headline-only aria-live, stable button on quiet ticks, and real JS count/ring/tip invariants', async (t) => {
  const b = await startBoard();
  t.after(() => b.close());
  seedProject(b, 'Alpha', 'Alice');
  seedProject(b, 'Beta', 'Bob');

  // One waiting-for-human star + 2 blocked jobs + 1 deferred job (3 undrawn total)
  const tWait = openTicket(b, { title: 'Pick engine', project: 'Alpha', worker: 'Alice', reviewer: 'Bob' });
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'claim', ticket: tWait.id }).ok, true);
  const askId = b.app.act({ name: 'Alice', role: 'seat' }, {
    kind: 'request_approval', ticket: tWait.id, what: 'Choose one', why: 'Ready', options: ['A', 'B'], ready_for: 'decision',
  }).ticket.approval.id;
  assert.equal(b.app.act({ name: 'Cora', role: 'foreman' }, {
    kind: 'promote', ticket: tWait.id, approval: askId, recommend: 'A', against: 'B is slower',
  }).ok, true);

  for (let i = 0; i < 2; i++) {
    const tk = openTicket(b, { title: 'Held ' + i, project: 'Beta', worker: 'Bob', reviewer: 'Alice' });
    assert.equal(b.app.act({ name: 'Bob', role: 'seat' }, { kind: 'claim', ticket: tk.id }).ok, true);
    assert.equal(b.app.act({ name: 'Bob', role: 'seat' }, { kind: 'block', ticket: tk.id, reason: 'Waiting on parts' }).ok, true);
  }
  const tDef = openTicket(b, { title: 'Deferred item', project: 'Beta', worker: 'Bob', reviewer: 'Alice' });
  assert.equal(b.app.act({ name: 'Bob', role: 'seat' }, { kind: 'claim', ticket: tDef.id }).ok, true);
  const defAsk = b.app.act({ name: 'Bob', role: 'seat' }, {
    kind: 'request_approval', ticket: tDef.id, what: 'Later pick', why: 'No rush', options: ['One', 'Two'],
  }).ticket.approval.id;
  assert.equal(b.app.act({ name: 'Cora', role: 'foreman' }, {
    kind: 'promote', ticket: tDef.id, approval: defAsk, recommend: 'One', against: 'Two waits',
  }).ok, true);
  assert.equal(b.app.act({ name: 'Owner', role: 'human' }, {
    kind: 'defer_approval', ticket: tDef.id, approval: defAsk, until: T0 + 86400_000, label: 'Next week',
  }).ok, true);

  const cli = await runRealWindowClient(b);

  // HTML + CSS checks: aria-live on headline alone (not #say), .hold-link >= 44px
  assert.doesNotMatch(cli.html, /<div id="say"[^>]*aria-live=/, '#say must not carry aria-live');
  assert.match(cli.html, /<div id="say-head"[^>]*aria-live="polite"/, '#say-head carries aria-live="polite"');
  assert.match(cli.css, /\.hold-link\s*\{[^}]*min-height:\s*44px/, '.hold-link must have min-height: 44px');

  // Count check directly from running /window.js (catches doubled count in browser JS)
  const holdBtn = cli.elements.get('hold-link');
  assert.equal(holdBtn.textContent, '3 more not shown as stars');
  assert.equal(cli.elements.get('say-hold-wrap').hidden, false);

  // Quiet age tick must NOT rewrite #say-head or replace #hold-link
  const headBefore = cli.elements.get('say-head').textContent;
  let headWrites = 0;
  let headVal = headBefore;
  Object.defineProperty(cli.elements.get('say-head'), 'textContent', {
    get: () => headVal,
    set: (v) => { headWrites += 1; headVal = String(v); },
  });
  cli.triggerAgeTick();
  assert.equal(headWrites, 0, 'quiet age tick must not rewrite #say-head');
  assert.equal(cli.elements.get('hold-link'), holdBtn, '#hold-link element must stay identical');

  // Open undrawn drawer -> headings per non-zero kind, 0 kinds omitted, "Put off by you" never red
  cli.click(holdBtn);
  assert.equal(cli.elements.get('drawer').hidden, false);
  const drawerBody = cli.elements.get('drawer-body').innerHTML;
  assert.match(drawerBody, /On hold \(2\)/);
  assert.match(drawerBody, /Put off by you \(1\)/);
  assert.doesNotMatch(drawerBody, /Waiting for a lead \(0\)|Failed \(0\)/);
  const putOffIdx = drawerBody.indexOf('Put off by you (1)');
  assert.doesNotMatch(drawerBody.slice(putOffIdx), /pill red|class="[^"]*\bhot\b/, 'Put off by you must never be red');

  // Close undrawn drawer, open Waiting-for-you drawer (right side at left=1008), and pick a real star
  // positioned where an unclamped tip would overlap the drawer (X in (640, 720) or X > 1034) ->
  // #tip must stay strictly left of drawer (catches card drawn over drawer in browser JS).
  for (const pName of ['Gamma', 'Delta', 'Epsilon', 'Zeta', 'Eta', 'Theta']) {
    seedProject(b, pName, 'Alice');
    openTicket(b, { title: 'Star in ' + pName, project: pName, worker: 'Alice', reviewer: 'Bob' });
  }
  await cli.triggerPoll();
  const starsNow = cli.sandbox.__musterWindow().stars;
  const rightStar = starsNow.find((s) => (s.X < 720 && s.X + 26 + 350 > 1008) || (s.X >= 720 && s.X - 26 > 1008));
  assert.ok(rightStar, 'expected at least one star whose unclamped tip would overlap the open drawer');

  cli.click(cli.elements.get('sill-2'));
  assert.equal(cli.elements.get('drawer').hidden, false);
  const focusBtn = {
    id: '',
    dataset: { focusStar: rightStar.id },
    closest: (sel) => (sel === '[data-focus-star]' ? focusBtn : null),
  };
  cli.click(focusBtn);
  const tip = cli.elements.get('tip');
  assert.equal(tip.hidden, false);
  const tipLeft = parseFloat(tip.style.left);
  assert.ok(Number.isFinite(tipLeft), 'desktop #tip must set numeric left');
  assert.ok(tipLeft + 350 <= 1008 - 12, `real /window.js placed tip (${tipLeft}..${tipLeft + 350}) over open drawer at 1008`);

  // Red ring growth check directly on canvas arc() calls in running /window.js (catches frozen ring)
  const redArcMax = () => {
    const redArcs = cli.arcCalls.filter((a) => a.strokeStyle === '#ff4a35' || a.strokeStyle === '#f05c48').map((a) => a.r);
    assert.ok(redArcs.length > 0, 'expected red ring arc draw call');
    return Math.max(...redArcs);
  };
  const rBefore = redArcMax();
  const tDown1 = openTicket(b, { title: 'Blocked 1', project: 'Alpha', blockedBy: [tWait.id] });
  const tDown2 = openTicket(b, { title: 'Blocked 2', project: 'Alpha', blockedBy: [tWait.id] });
  cli.arcCalls.length = 0;
  await cli.triggerPoll();
  const rAfterAdd = redArcMax();
  assert.ok(rAfterAdd > rBefore + 2, `real /window.js red ring must grow on downstream holds (${rAfterAdd} vs ${rBefore})`);
  assert.equal(b.app.act({ name: 'Cora', role: 'foreman' }, { kind: 'set', ticket: tDown1.id, fields: { blockedBy: [] } }).ok, true);
  assert.equal(b.app.act({ name: 'Cora', role: 'foreman' }, { kind: 'set', ticket: tDown2.id, fields: { blockedBy: [] } }).ok, true);
  cli.arcCalls.length = 0;
  await cli.triggerPoll();
  const rAfterFree = redArcMax();
  assert.ok(rAfterFree < rAfterAdd - 2, `real /window.js red ring must shrink when freed (${rAfterFree} vs ${rAfterAdd})`);
});

test('stars stay within 1 px across finish, add to 1-job project, 3 days, and new project; shift once at Monday 00:00 local time (incl. DST)', async (t) => {
  // Board configured with America/Chicago timezone, starting 3 weeks before Tue 2026-03-03 (the week before spring-forward DST!)
  // Spring-forward in America/Chicago is Sun 2026-03-08 02:00 CST -> 03:00 CDT.
  // Mon 2026-03-02 00:00 CST = 2026-03-02T06:00:00Z
  // Sun 2026-03-08 23:59 CDT = 2026-03-09T04:59:00Z
  // Mon 2026-03-09 00:01 CDT = 2026-03-09T05:01:00Z
  const b = await startBoard({ tz: 'America/Chicago' });
  t.after(() => b.close());

  const startMs = Date.parse('2026-02-10T15:00:00Z');
  b.clock.t = startMs;
  for (const p of ['Alpha', 'Beta', 'Gamma', 'Delta']) seedProject(b, p, 'Alice');

  // Early active job that will finish mid-week
  const earlyActive = openTicket(b, { title: 'Early active job', project: 'Alpha', worker: 'Alice', reviewer: 'Bob' });
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'claim', ticket: earlyActive.id }).ok, true);

  // Finished jobs across Alpha, Beta, Gamma (pre-week), plus exactly ONE finished job in Delta (1-job project!)
  const finishedIds = [];
  for (let i = 0; i < 18; i++) {
    b.clock.t += 12 * 3600_000;
    const tk = openTicket(b, { title: 'Finished ' + i, project: ['Alpha', 'Beta', 'Gamma'][i % 3], worker: 'Alice', reviewer: 'Bob' });
    assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'claim', ticket: tk.id }).ok, true);
    assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'done', ticket: tk.id, evidence: 'ok' }).ok, true);
    assert.equal(b.app.act({ name: 'Bob', role: 'seat' }, { kind: 'check_result', ticket: tk.id, pass: true, method: 'read', evidence: 'ok' }).ok, true);
    finishedIds.push(tk.id);
  }
  b.clock.t += 3600_000;
  const deltaOne = openTicket(b, { title: 'Delta solo job', project: 'Delta', worker: 'Alice', reviewer: 'Bob' });
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'claim', ticket: deltaOne.id }).ok, true);
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'done', ticket: deltaOne.id, evidence: 'ok' }).ok, true);
  assert.equal(b.app.act({ name: 'Bob', role: 'seat' }, { kind: 'check_result', ticket: deltaOne.id, pass: true, method: 'read', evidence: 'ok' }).ok, true);
  finishedIds.push(deltaOne.id);

  // Move to Tuesday 2026-03-03 10:00 CST (mid-week)
  b.clock.t = Date.parse('2026-03-03T16:00:00Z');
  const cli = await runRealWindowClient(b);
  const starMap = () => new Map(cli.sandbox.__musterWindow().stars.map((s) => [s.id, s]));
  const maxMove = (before, after, ids) => Math.max(...ids.map((id) => {
    const a = before.get(id); const c = after.get(id);
    assert.ok(a && c, `missing star ${id}`);
    return Math.hypot(a.X - c.X, a.Y - c.Y);
  }));

  const pos0 = starMap();
  assert.doesNotMatch(cli.elements.get('say-meta').textContent, /new week/i, 'Tuesday must not show Monday notice');

  // 1. Finish the early active job -> every other finished star stays within 1 px
  assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'done', ticket: earlyActive.id, evidence: 'done' }).ok, true);
  assert.equal(b.app.act({ name: 'Bob', role: 'seat' }, { kind: 'check_result', ticket: earlyActive.id, pass: true, method: 'read', evidence: 'ok' }).ok, true);
  await cli.triggerPoll();
  const posAfterFinish = starMap();
  assert.ok(maxMove(pos0, posAfterFinish, finishedIds) <= 1, 'finishing an early job moved other finished stars by > 1 px');

  // 2. Add one job to Delta (which had only 1 job) -> every other finished star stays within 1 px
  openTicket(b, { title: 'Delta second job', project: 'Delta', worker: 'Alice', reviewer: 'Bob' });
  await cli.triggerPoll();
  const posAfterAdd = starMap();
  assert.ok(maxMove(pos0, posAfterAdd, finishedIds) <= 1, 'adding a job to a 1-job project moved finished stars by > 1 px');

  // 3. Add a BRAND NEW project mid-week -> stands at the rim without turning existing arms (<= 1 px)
  seedProject(b, 'Epsilon', 'Alice');
  openTicket(b, { title: 'Brand new project job', project: 'Epsilon', worker: 'Alice', reviewer: 'Bob' });
  await cli.triggerPoll();
  const posAfterNewProj = starMap();
  assert.ok(maxMove(pos0, posAfterNewProj, finishedIds) <= 1, 'adding a new project mid-week moved existing finished stars by > 1 px');

  // 4. Three days later (Friday 2026-03-06 10:00 CST) -> same week, stays within 1 px
  b.clock.t = Date.parse('2026-03-06T16:00:00Z');
  await cli.triggerPoll();
  const posThreeDays = starMap();
  assert.ok(maxMove(pos0, posThreeDays, finishedIds) <= 1, 'advancing 3 days in the same week moved finished stars by > 1 px');

  // 5. DST weekend boundary: Sunday 2026-03-08 23:59 CDT -> still SAME week (<= 1 px, no Monday text)
  b.clock.t = Date.parse('2026-03-09T04:59:00Z');
  await cli.triggerPoll();
  const posSunNight = starMap();
  assert.ok(maxMove(pos0, posSunNight, finishedIds) <= 1, 'Sunday 23:59 CDT must still be in the same week');
  assert.doesNotMatch(cli.elements.get('say-meta').textContent, /new week/i);

  // 6. Monday 2026-03-09 00:01 CDT (2 minutes later, across spring-forward DST week!) -> EXACTLY ONE shift + Monday text!
  b.clock.t = Date.parse('2026-03-09T05:01:00Z');
  await cli.triggerPoll();
  const posMonMorning = starMap();
  const monShift = maxMove(posSunNight, posMonMorning, [...finishedIds, earlyActive.id]);
  assert.ok(monShift > 1, `expected Monday 00:01 CDT weekly sky shift (> 1 px), got ${monShift.toFixed(2)}`);
  assert.match(cli.elements.get('say-meta').textContent, /A new week\. Last week.?s stars have moved in\./);

  // 7. Tuesday 2026-03-10 00:01 CDT -> no second shift (<= 1 px from Monday) and Monday text is gone!
  b.clock.t = Date.parse('2026-03-10T05:01:00Z');
  await cli.triggerPoll();
  const posTueMorning = starMap();
  assert.ok(maxMove(posMonMorning, posTueMorning, [...finishedIds, earlyActive.id]) <= 1, 'Tuesday must not shift again after Monday');
  assert.doesNotMatch(cli.elements.get('say-meta').textContent, /new week/i, 'Monday text must disappear on Tuesday');
});

test('canceling a pre-week ticket at a bucket boundary does not turn arms, and a new midweek project preserves established hues', async (t) => {
  const b = await startBoard({ tz: 'America/Chicago' });
  t.after(() => b.close());
  b.clock.t = Date.parse('2026-12-14T15:00:00Z');
  const established = ['Beta', 'Delta', 'Gamma', 'Zeta'];
  for (const p of established) seedProject(b, p, 'Alice');

  // Seed 17 pre-week tickets in Beta (just above the 16-ticket bucket boundary) and 14 finished in each project.
  let cancelTarget = null;
  for (const [pi, p] of established.entries()) {
    const total = pi === 0 ? 17 : 20;
    for (let k = 0; k < total; k++) {
      const tk = openTicket(b, { title: `${p}-${k}`, project: p, worker: 'Alice', reviewer: 'Bob' });
      if (k < 10) {
        assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'claim', ticket: tk.id }).ok, true);
        assert.equal(b.app.act({ name: 'Alice', role: 'seat' }, { kind: 'done', ticket: tk.id, evidence: 'ok' }).ok, true);
        assert.equal(b.app.act({ name: 'Bob', role: 'seat' }, { kind: 'check_result', ticket: tk.id, pass: true, method: 'read', evidence: 'ok' }).ok, true);
      } else if (pi === 0 && !cancelTarget) {
        cancelTarget = tk.id;
      }
      b.clock.t += 6e5;
    }
  }

  // Move to Tuesday of the following week
  b.clock.t = Date.parse('2026-12-22T15:00:00Z');
  const cli = await runRealWindowClient(b);
  const starMap = () => new Map(cli.sandbox.__musterWindow().stars.map((s) => [s.id, s]));
  const snapBefore = (await b.req('/api/bridge/galaxy', { cookie: b.humanCookie })).json;
  const posBefore = starMap();
  const ids = [...posBefore.keys()].filter((id) => id !== cancelTarget);

  // 1. Cancel 1 of Beta's 17 pre-week jobs midweek -> must NOT drop Beta's bucket or move any other star
  assert.equal(b.app.act({ name: 'Cora', role: 'foreman' }, { kind: 'cancel', ticket: cancelTarget, reason: 'No longer needed' }).ok, true);
  await cli.triggerPoll();
  const posAfterCancel = starMap();
  const maxCancelMove = Math.max(...ids.map((id) => Math.hypot(posBefore.get(id).X - posAfterCancel.get(id).X, posBefore.get(id).Y - posAfterCancel.get(id).Y)));
  assert.ok(maxCancelMove <= 1, `canceling 1 of 17 pre-week jobs moved other stars by ${maxCancelMove.toFixed(1)} px`);

  // 2. Add a brand-new midweek project alphabetically FIRST ("Alpha") -> established hues must not change
  seedProject(b, 'Alpha', 'Alice');
  openTicket(b, { title: 'Alpha first job', project: 'Alpha', worker: 'Alice', reviewer: 'Bob' });
  const snapAfterNew = (await b.req('/api/bridge/galaxy', { cookie: b.humanCookie })).json;
  for (const p of established) {
    assert.equal(snapAfterNew.hues[p], snapBefore.hues[p], `established arm ${p} hue changed when midweek project Alpha arrived`);
  }
});
