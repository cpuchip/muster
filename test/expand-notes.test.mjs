import test from 'node:test';
import assert from 'node:assert/strict';
import { makeServer } from '../src/server.mjs';
import * as views from '../src/views.mjs';

const HUMAN = { name: 'owner', role: 'human' };
const FOREMAN = { name: 'lead', role: 'foreman' };
const WORKER = { name: 'ann', role: 'seat' };

async function signInHuman(baseUrl, srv, now, { station = false } = {}) {
  const code = srv.app.store.human.signinCode(HUMAN.name, now(), undefined, { station });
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
  let clock = 1_760_000_000_000;
  const now = () => { clock += 1000; return clock; };
  const srv = makeServer({ db: ':memory:' }, { now });
  const app = srv.app;
  app.store.tokens.mint(FOREMAN.name, 'foreman');
  app.store.tokens.mint(WORKER.name, 'seat');
  assert.equal(app.api(HUMAN, 'POST', '/api/projects', { name: 'Ops', lead: FOREMAN.name }).status, 200);
  return { srv, app, now };
}

test('T603 splitPreview: exact boundary 399/400/401 and golden rich(head)+sep+rich(rest)===rich(whole) across all edge cases', () => {
  assert.equal(typeof views.splitPreview, 'function', 'views.splitPreview must be exported');

  // Exact boundary lengths 399, 400, 401
  assert.equal(views.splitPreview('a'.repeat(399), 400).rest, '');
  assert.equal(views.splitPreview('a'.repeat(400), 400).rest, '');
  const b401 = views.splitPreview('a'.repeat(401), 400);
  assert.equal(b401.head.length, 400);
  assert.equal(b401.rest, 'a');
  assert.equal(b401.sep, '');

  views.setRefs((id) => (id === 'T12345' || id === 'T1' ? `/t/${id}` : null));
  views.setForge('https://forge.example');

  const checkGolden = (label, raw, max = 400, repo = 'org/repo') => {
    const p = views.splitPreview(raw, max);
    assert.ok(p.head.length > 0 && p.rest.length > 0, `${label}: expected non-empty head and rest`);
    const sepHtml = p.sep.replace(/\n/g, '<br>');
    assert.equal(
      views.rich(p.head, repo) + sepHtml + views.rich(p.rest, repo),
      views.rich(raw, repo),
      `${label}: rich(head) + sep + rich(rest) must equal rich(whole)`
    );
    return p;
  };

  // 1. Word straddling 400
  const w = checkGolden('word', 'alpha '.repeat(66) + 'supercalifragilistic' + ' tail words here');
  assert.ok(!w.head.endsWith('supercal'));
  assert.ok(w.rest.startsWith('supercalifragilistic'));

  // 2. Long URL/link and ticket ref across 400
  const u = checkGolden('long url', 'word '.repeat(77) + 'link https://example.org/docs/very-long-url-segment-1234567890 after');
  assert.ok(!u.head.includes('https://'));
  assert.ok(u.rest.startsWith('https://example.org/docs/very-long-url-segment-1234567890'));
  const tr = checkGolden('ticket ref', 'word '.repeat(79) + 'see T12345 for context and more words');
  assert.ok(!/T123$/.test(tr.head));
  assert.ok(tr.rest.includes('T12345'));

  // 3. **marks** and `code` across 400
  const b = checkGolden('bold mark', 'word '.repeat(78) + '**very important bold phrase** and trailing details after it');
  assert.ok(!b.head.includes('**'));
  assert.ok(b.rest.startsWith('**very important bold phrase**'));
  const c = checkGolden('code span', 'word '.repeat(78) + '`git diff --stat main` and more text after');
  assert.ok(!c.head.includes('`'));
  assert.ok(c.rest.startsWith('`git diff --stat main`'));

  // 4. "PR 12" straddling 400 (indices 398..403)
  const pr = checkGolden('PR 12', 'word '.repeat(79) + 'xx PR 12 fixes the bug completely');
  assert.ok(!pr.head.endsWith('PR'));
  assert.ok(pr.rest.startsWith('PR 12'));

  // 5. "a - b" with "- b" starting right at 401: rest MUST NOT turn "- beta" into a bullet!
  const dash = checkGolden('a - b mid-line', 'word '.repeat(79) + 'alpha - beta stays plain text and not a bullet');
  assert.ok(dash.rest.startsWith('alpha - beta'), `expected split before "alpha - beta", got rest=${JSON.stringify(dash.rest.slice(0, 20))}`);
  assert.doesNotMatch(views.rich(dash.rest), /\u2022/, 'mid-line "- beta" must never become a bullet');

  // 6. A list across 400
  const li = checkGolden('bullet list', 'x '.repeat(198) + '\n- bullet item right after cutoff\n- second item');
  assert.ok(!/-\s*$/.test(li.head));
  assert.ok(li.rest.startsWith('- bullet item'));

  // 7. Blank lines and \r\n
  checkGolden('blank lines', 'first paragraph here.\n\n' + 'middle '.repeat(55) + '\n\nthird paragraph with T1 here.');
  checkGolden('crlf', 'line one\r\n\r\n' + 'chunk '.repeat(68) + '\r\nline three with **bold** and T1.');

  // 8. Emoji (ZWJ family + skin-tone modifiers) across 400
  const em = checkGolden('emoji run', '\u{1F44D}\u{1F3FD}'.repeat(110));
  assert.ok(em.head.isWellFormed() && em.rest.isWellFormed(), 'must never split surrogate pair');
  const zwj = checkGolden('zwj emoji', '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}'.repeat(50));
  assert.ok(zwj.head.isWellFormed() && zwj.rest.isWellFormed(), 'must never split ZWJ grapheme');

  // 9. One 5000-character word without a space
  const giant = checkGolden('5000-char word', 'z'.repeat(5000));
  assert.equal(giant.head.length, 400);
  assert.equal(giant.rest.length, 4600);

  // 10. Adversarial 16,000-char inputs stay linear and fast (no quadratic regex backtracking on '[' or '*')
  for (const [label, sample] of [
    ['16k brackets', '['.repeat(16000)],
    ['16k stars', '*'.repeat(16000)],
    ['16k code', '`a` '.repeat(4000)],
  ]) {
    const t0 = performance.now();
    const res = views.splitPreview(sample, 400);
    const ms = performance.now() - t0;
    assert.ok(res.head.length > 0 && res.rest.length > 0, `${label}: expected split`);
    assert.ok(ms < 25, `${label}: expected < 25 ms, took ${ms.toFixed(1)} ms`);
  }

  views.setRefs(null);
  views.setForge(null);
});

test('T603 http: owner cards expand long seat/human notes and why in <div class="said">; station stays byte-for-byte 946487a', async () => {
  const { srv, app, now } = setupBoard();
  const addr = await srv.listen(0, '127.0.0.1');
  try {
    const base = `http://127.0.0.1:${addr.port}`;
    const ownerCookie = await signInHuman(base, srv, now, { station: false });
    const stationCookie = await signInHuman(base, srv, now, { station: true });

    assert.equal(app.api(FOREMAN, 'POST', '/api/tickets', { title: 'Linked reference ticket', project: 'Ops', worker: WORKER.name }).status, 200);
    assert.equal(app.api(FOREMAN, 'POST', '/api/tickets', { title: 'Decision with long responses', project: 'Ops', worker: WORKER.name }).status, 200);
    assert.equal(app.api(WORKER, 'POST', '/api/tickets/T2/claim', {}).status, 200);

    const longWhy = 'reason '.repeat(42) + '**kept whole bold reason** and concluding details after it.';
    assert.equal(app.api(WORKER, 'POST', '/api/tickets/T2/ask', {
      what: 'Which path for the study?',
      why: longWhy,
      options: ['Path A', 'Path B'],
      recommend: 'Path A',
      against: 'Path B takes longer.',
    }).status, 200);
    const pr1 = app.api(FOREMAN, 'POST', '/api/tickets/T2/promote', { approval: 'A1', to: 'human' });
    assert.equal(pr1.status, 200);
    if (pr1.body.ticket.state !== 'needs_human') {
      const pr2 = app.api(FOREMAN, 'POST', '/api/tickets/T2/promote', { approval: 'A1', to: 'human' });
      assert.equal(pr2.status, 200);
      assert.equal(pr2.body.ticket.state, 'needs_human');
    }

    const seatLong = 'First line of the answer.\n\n'
      + 'detail '.repeat(53)
      + '**critical boundary phrase** continues here.\n\n'
      + 'Second paragraph mentions T1 and SECRET_SEAT_TAIL_MARKER.\n- bullet point one\n- bullet point two';
    assert.equal(app.api(WORKER, 'POST', '/api/tickets/T2/note', { text: seatLong, about: 'A1' }).status, 200);

    const humanLong = 'My own opening thought.\n\n'
      + 'thought '.repeat(48)
      + 'and the rest refers to T1 with SECRET_HUMAN_TAIL_MARKER.';
    assert.equal(app.api(HUMAN, 'POST', '/api/tickets/T2/note', { text: humanLong, about: 'A1' }).status, 200);

    // Windows line endings + leading blank lines: station MUST count raw 400 chars before rich(), matching 946487a byte-for-byte
    const crlfNote = '\r\n\r\n' + 'one\r\ntwo\r\n\r\n'.repeat(60);
    assert.equal(app.api(WORKER, 'POST', '/api/tickets/T2/note', { text: crlfNote, about: 'A1' }).status, 200);

    assert.equal(app.api(WORKER, 'POST', '/api/tickets/T2/note', { text: 'Short follow-up note.', about: 'A1' }).status, 200);

    // Check card with a long human note
    assert.equal(app.api(FOREMAN, 'POST', '/api/tickets', { title: 'Human check card', project: 'Ops', worker: WORKER.name, check: { kind: 'human' } }).status, 200);
    assert.equal(app.api(WORKER, 'POST', '/api/tickets/T3/claim', {}).status, 200);
    assert.equal(app.api(WORKER, 'POST', '/api/tickets/T3/done', { evidence: 'Built and tested.' }).status, 200);
    const checkLong = 'Check card opening line.\n\n' + 'check '.repeat(65) + 'CHECK_CARD_TAIL_MARKER sees T1.';
    assert.equal(app.api(HUMAN, 'POST', '/api/tickets/T3/note', { text: checkLong, about: 'T3' }).status, 200);

    // 1. Owner view on /: wrapped in <div class="said"> (never <details> inside <p>), key = talk-<scope>-<at>
    const ownerHome = await (await fetch(`${base}/`, { headers: { Cookie: ownerCookie } })).text();
    assert.match(ownerHome, /<div class="said"><p class="talk-preview">[\s\S]*?<\/p><details class="note-more" data-k="talk-A1-\d+"><summary><span class="more-open">Show all<\/span><span class="more-close">Show less<\/span><\/summary><p class="talk-full">/);
    assert.match(ownerHome, /<div class="said"><p class="talk-preview">[\s\S]*?<\/p><details class="note-more" data-k="why-A1"><summary><span class="more-open">Show all<\/span><span class="more-close">Show less<\/span><\/summary><p class="talk-full">/);
    assert.match(ownerHome, /<b>critical boundary phrase<\/b>/);
    assert.match(ownerHome, /<b>kept whole bold reason<\/b>/);
    assert.doesNotMatch(ownerHome, /\*\*critical|\*\*kept/, 'no broken bold asterisks in owner HTML');
    assert.match(ownerHome, /SECRET_SEAT_TAIL_MARKER/);
    assert.match(ownerHome, /SECRET_HUMAN_TAIL_MARKER/);
    assert.match(ownerHome, /CHECK_CARD_TAIL_MARKER/);
    assert.match(ownerHome, /<p class="talk-full">[\s\S]*?<a class="ref" href="\/t\/T1">T1<\/a>[\s\S]*?SECRET_SEAT_TAIL_MARKER/);
    assert.match(ownerHome, /<p class="talk-full">[\s\S]*?<br>\u2022 bullet point one<br>\u2022 bullet point two/);
    assert.match(ownerHome, /<p><span class="small muted">ann · on A1 · [^<]*:<\/span> Short follow-up note\.<\/p>/);

    // 2. Station view on /: byte-for-byte identical to 946487a for both talk() and a.why
    const stationHome = await (await fetch(`${base}/`, { headers: { Cookie: stationCookie } })).text();
    assert.doesNotMatch(stationHome, /class="note-more"/);
    assert.doesNotMatch(stationHome, /class="said"/);
    assert.doesNotMatch(stationHome, /Show all/);
    assert.doesNotMatch(stationHome, /SECRET_SEAT_TAIL_MARKER/);
    assert.doesNotMatch(stationHome, /SECRET_HUMAN_TAIL_MARKER/);
    assert.doesNotMatch(stationHome, /CHECK_CARD_TAIL_MARKER/);

    // Compare station's talk() and why HTML byte-for-byte against 946487a's exact formula
    views.setRefs((id) => (id === 'T1' || id === 'T2' || id === 'T3' ? `/t/${id}` : null));
    const expectedStationWhy = `<p>${views.rich(longWhy.slice(0, 300), null)}</p><details data-k="why-A1"><summary>the rest</summary><p>${views.rich(longWhy.slice(300), null)}</p></details>`;
    const expectedStationSeatTalk = `${views.rich(seatLong.slice(0, 400) + '...', null)}</p>`;
    const expectedStationHumanTalk = `${views.rich(humanLong.slice(0, 400) + '...', null)}</p>`;
    const expectedStationCrlfTalk = `${views.rich(crlfNote.slice(0, 400) + '...', null)}</p>`;
    views.setRefs(null);
    assert.ok(stationHome.includes(expectedStationWhy), 'station why HTML matches 946487a byte-for-byte');
    assert.ok(stationHome.includes(expectedStationSeatTalk), 'station seat talk HTML matches 946487a byte-for-byte');
    assert.ok(stationHome.includes(expectedStationHumanTalk), 'station human talk HTML matches 946487a byte-for-byte');
    assert.ok(stationHome.includes(expectedStationCrlfTalk), 'station CRLF/blank-line talk HTML matches 946487a byte-for-byte');

    // 3. data-k stays stable on the expanded note even when another note arrives later on the same card
    const kBefore = ownerHome.match(/<details class="note-more" data-k="(talk-A1-\d+)"/)?.[1];
    assert.ok(kBefore, 'expected data-k="talk-A1-<at>"');
    assert.equal(app.api(WORKER, 'POST', '/api/tickets/T2/note', { text: 'Another later note.', about: 'A1' }).status, 200);
    const ownerHomeAfter = await (await fetch(`${base}/`, { headers: { Cookie: ownerCookie } })).text();
    assert.ok(ownerHomeAfter.includes(`data-k="${kBefore}"`), 'data-k stays identical after a newer note arrives');

    // 4. Ticket page still shows full text in What happened log
    const ticketHtml = await (await fetch(`${base}/t/T2`, { headers: { Cookie: ownerCookie } })).text();
    assert.match(ticketHtml, /<ol class="log">[\s\S]*?SECRET_SEAT_TAIL_MARKER[\s\S]*?SECRET_HUMAN_TAIL_MARKER[\s\S]*?<\/ol>/);
  } finally {
    await srv.close();
  }
});
