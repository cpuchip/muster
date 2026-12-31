import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeServer } from '../src/server.mjs';
import { makeTheme } from '../src/theme.mjs';
import { REPORTS_CSP, parseReportJson } from '../src/reports.mjs';

const HUMAN = { name: 'owner', role: 'human' };
const FOREMAN = { name: 'lead', role: 'foreman' };
const ALPHA = { name: 'alpha', role: 'seat' };
const BRAVO = { name: 'bravo', role: 'seat' };
const CHECKER = { name: 'checker', role: 'seat' };

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);
const FAKE_MP3 = Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00' + 'A'.repeat(256));

function mkTmp(prefix = 'muster-lounge-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function b64(buf) {
  return (Buffer.isBuffer(buf) ? buf : Buffer.from(buf, 'utf8')).toString('base64');
}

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

function setupBoard(cfgExtra = {}) {
  let clock = 1_700_000_000_000;
  const now = () => { clock += 1000; return clock; };
  const srv = makeServer({ db: ':memory:', ...cfgExtra }, { now });
  const app = srv.app;
  app.store.tokens.mint('lead', 'foreman');
  app.store.tokens.mint('alpha', 'seat');
  app.store.tokens.mint('bravo', 'seat');
  app.store.tokens.mint('checker', 'seat');
  assert.equal(app.api(HUMAN, 'POST', '/api/projects', { name: 'Ops', lead: 'lead' }).status, 200);
  return { srv, app, now };
}

function publishReport(app, { jsonObj, audioBytes = null }) {
  const opened = app.api(FOREMAN, 'POST', '/api/tickets', {
    title: 'Daily report',
    why: 'daily report',
    project: 'Ops',
    labels: ['crew-report'],
    worker: ALPHA.name,
    reviewer: CHECKER.name,
    check: { kind: 'review' },
  });
  assert.equal(opened.status, 200);
  const id = opened.body.ticket.id;
  assert.equal(app.api(ALPHA, 'POST', `/api/tickets/${id}/claim`, {}).status, 200);

  let audioSha = null;
  if (audioBytes) {
    const aRes = app.api(ALPHA, 'POST', `/api/tickets/${id}/attach`, {
      name: 'report.mp3',
      type: 'audio/mpeg',
      data: b64(audioBytes),
    });
    assert.equal(aRes.status, 200);
    audioSha = aRes.body.ticket.files.at(-1).sha256;
  }

  const copy = structuredClone(jsonObj);
  if (copy.audio && audioSha && !copy.audio.sha256) copy.audio.sha256 = audioSha;

  const jRes = app.api(ALPHA, 'POST', `/api/tickets/${id}/attach`, {
    name: 'report.json',
    type: 'application/json',
    data: b64(JSON.stringify(copy)),
  });
  assert.equal(jRes.status, 200);
  const jsonSha = jRes.body.ticket.files.at(-1).sha256;

  assert.equal(app.api(ALPHA, 'POST', `/api/tickets/${id}/done`, { evidence: 'attached' }).status, 200);
  assert.equal(app.api(CHECKER, 'POST', `/api/tickets/${id}/check-result`, {
    pass: true,
    method: 'read',
    evidence: `crew-report-json: ${jsonSha}`,
  }).status, 200);
  return id;
}

test('theme: classic portraits and optional crew.json profiles enforce containment and never invent pronouns', () => {
  const dir = mkTmp('muster-theme-lounge-');
  try {
    mkdirSync(join(dir, 'seats'), { recursive: true });
    mkdirSync(join(dir, 'classic'), { recursive: true });
    writeFileSync(join(dir, 'seats', 'alpha.png'), TINY_PNG);
    writeFileSync(join(dir, 'classic', 'alpha.png'), TINY_PNG);
    writeFileSync(join(dir, 'crew.json'), JSON.stringify({
      seats: {
        alpha: { deck: 'Bridge', role: 'Systems lead', pronouns: 'they/them', bio: 'Keeps the lights on.' },
        bravo: { deck: 'Ops', role: 'Builder' },
      },
    }));

    const theme = makeTheme({ theme_dir: dir });
    assert.equal(theme.hasSeatClassicPortrait('alpha'), true);
    assert.equal(theme.hasSeatClassicPortrait('bravo'), false);
    assert.equal(theme.readSeatClassicPortrait('../seats/alpha'), null);
    assert.equal(theme.readSeatClassicPortrait('..'), null);

    const profiles = theme.readCrewProfiles();
    assert.equal(profiles.get('alpha')?.deck, 'Bridge');
    assert.equal(profiles.get('alpha')?.pronouns, 'they/them');
    assert.equal(profiles.get('bravo')?.role, 'Builder');
    assert.equal(profiles.get('bravo')?.pronouns ?? null, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseReportJson: accepts optional audio.chapters and rejects malformed chapters', () => {
  const sha = 'a'.repeat(64);
  const ok = parseReportJson(JSON.stringify({
    day: '2026-12-29',
    title: 'Evening update',
    report: [
      { seat: 'alpha', text: 'First update from alpha.' },
      { seat: 'bravo', text: 'Second update from bravo.' },
    ],
    audio: {
      seconds: 60,
      sha256: sha,
      chapters: [
        { seat: 'alpha', start: 0, end: 28 },
        { seat: 'bravo', start: 28, end: 60 },
      ],
    },
  }));
  assert.equal(ok.ok, true);
  assert.equal(ok.audio.chapters.length, 2);
  assert.deepEqual(ok.audio.chapters[0], { seat: 'alpha', start: 0, end: 28 });

  const bad = parseReportJson(JSON.stringify({
    day: '2026-12-29',
    report: [{ seat: 'alpha', text: 'Update.' }],
    audio: {
      seconds: 60,
      sha256: sha,
      chapters: [{ seat: 'alpha', start: 40, end: 10 }],
    },
  }));
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'invalid_audio_chapters');
});

test('Observation Lounge (/reports?view=lounge) and /crew: auth walls, real voices, real asks only, no mic/TTS, classic portraits', async () => {
  const dir = mkTmp('muster-lounge-srv-');
  const { srv, app } = setupBoard({ theme_dir: dir });
  mkdirSync(join(dir, 'seats'), { recursive: true });
  mkdirSync(join(dir, 'classic'), { recursive: true });
  writeFileSync(join(dir, 'seats', 'alpha.png'), TINY_PNG);
  writeFileSync(join(dir, 'classic', 'alpha.png'), TINY_PNG);
  writeFileSync(join(dir, 'crew.json'), JSON.stringify({
    seats: {
      alpha: { deck: 'Bridge', role: 'Systems lead', pronouns: 'she/her' },
      bravo: { deck: 'Ops', role: 'Builder' },
    },
  }));

  // Publish a real report with audio and chapters
  publishReport(app, {
    audioBytes: FAKE_MP3,
    jsonObj: {
      day: '2026-12-29',
      title: 'Evening check-in',
      report: [
        { seat: 'alpha', text: 'Alpha finished the main panel and has one open question.' },
        { seat: 'bravo', text: 'Bravo finished testing with no open asks.' },
      ],
      audio: {
        seconds: 42,
        chapters: [
          { seat: 'alpha', start: 0, end: 22 },
          { seat: 'bravo', start: 22, end: 42 },
        ],
      },
    },
  });

  // Create one real open ask for alpha (and none for bravo)
  const askTicket = app.api(FOREMAN, 'POST', '/api/tickets', {
    title: 'Ship new panel',
    why: 'ready for review',
    project: 'Ops',
    worker: ALPHA.name,
  });
  assert.equal(askTicket.status, 200);
  const tid = askTicket.body.ticket.id;
  assert.equal(app.api(ALPHA, 'POST', `/api/tickets/${tid}/claim`, {}).status, 200);
  const askRes = app.api(ALPHA, 'POST', `/api/tickets/${tid}/ask`, {
    what: 'Ship the new panel tonight?',
    why: 'all checks passed',
    options: ['Yes, ship', 'Hold'],
    ready_for: 'decision',
  });
  assert.equal(askRes.status, 200);
  const askId = askRes.body.ticket.asks.at(-1).id;
  // Promote the ask so it is with human right now
  let prom = app.api(FOREMAN, 'POST', `/api/tickets/${tid}/promote`, {
    approval: askId,
    recommend: 'Yes, ship',
    against: 'Could wait until morning.',
  });
  assert.equal(prom.status, 200);
  if (prom.body.ticket.asks.find((a) => a.id === askId)?.to !== 'human') {
    prom = app.api(FOREMAN, 'POST', `/api/tickets/${tid}/promote`, {
      approval: askId,
      recommend: 'Yes, ship',
      against: 'Could wait until morning.',
    });
    assert.equal(prom.status, 200);
  }
  assert.equal(prom.body.ticket.asks.find((a) => a.id === askId)?.to, 'human');

  const addr = await srv.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Signed-out requests must not leak private content
    for (const p of ['/reports?view=lounge', '/lounge.js', '/lounge.css', '/theme/classic/alpha', '/crew']) {
      const r = await fetch(`${baseUrl}${p}`, { redirect: 'manual' });
      const text = await r.text();
      assert.notEqual(r.status, 200, `${p} must not return 200 when signed out`);
      assert.doesNotMatch(text, /Alpha finished the main panel/);
      assert.doesNotMatch(text, /Ship the new panel tonight/);
    }

    const cookie = await signInHuman(baseUrl, srv);
    const headers = { Cookie: cookie };

    // 2. Classic /reports stays default with strict hash-pinned REPORTS_CSP and links to Lounge
    const classicRes = await fetch(`${baseUrl}/reports`, { headers });
    assert.equal(classicRes.status, 200);
    assert.equal(classicRes.headers.get('content-security-policy'), REPORTS_CSP);
    const classicHtml = await classicRes.text();
    assert.match(classicHtml, /\/reports\?view=lounge/);

    // 3. Observation Lounge view renders with LOUNGE_CSP, real audio, chapters, wait selector, real asks only
    const loungeRes = await fetch(`${baseUrl}/reports?view=lounge`, { headers });
    assert.equal(loungeRes.status, 200);
    const csp = loungeRes.headers.get('content-security-policy') || '';
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /media-src 'self'/);
    assert.match(csp, /form-action 'none'/);
    const loungeHtml = await loungeRes.text();
    assert.match(loungeHtml, /href="\/lounge\.css"/);
    assert.match(loungeHtml, /src="\/lounge\.js"/);
    assert.match(loungeHtml, /\/reports\/2026-12-29\/audio/);
    assert.match(loungeHtml, /id="lounge-wait"/);
    assert.match(loungeHtml, /id="lounge-end-mark"/);
    assert.match(loungeHtml, /href="\/reports"/);
    assert.match(loungeHtml, /href="\/crew"/);
    // Must not have any approve/deny form in Lounge HTML
    assert.doesNotMatch(loungeHtml, /<form/i);

    const dataMatch = /<script type="application\/json" id="lounge-data">([\s\S]*?)<\/script>/.exec(loungeHtml);
    assert.ok(dataMatch, 'expected embedded lounge-data JSON');
    const data = JSON.parse(dataMatch[1].replace(/<\\\//g, '</'));
    assert.equal(data.chapters.length, 2);
    assert.equal(data.chapters[0].seat, 'alpha');
    assert.equal(data.chapters[0].hasPortrait, true);
    assert.equal(data.chapters[0].pronouns, 'she/her');
    assert.equal(data.chapters[1].seat, 'bravo');
    assert.equal(data.chapters[1].pronouns, null);
    assert.equal(data.asksBySeat.alpha.length, 1);
    assert.equal(data.asksBySeat.alpha[0].id, askId);
    assert.equal(data.asksBySeat.alpha[0].href, `/t/${tid}#${askId}`);
    assert.equal((data.asksBySeat.bravo || []).length, 0);

    // 4. /lounge.js and /lounge.css serve cleanly; zero mic/TTS; MediaSession wired
    const jsRes = await fetch(`${baseUrl}/lounge.js`, { headers });
    assert.equal(jsRes.status, 200);
    const js = await jsRes.text();
    assert.doesNotMatch(js, /SpeechRecognition|webkitSpeechRecognition|speechSynthesis|getUserMedia/i);
    assert.match(js, /mediaSession/);

    const cssRes = await fetch(`${baseUrl}/lounge.css`, { headers });
    assert.equal(cssRes.status, 200);
    const css = await cssRes.text();
    assert.match(css, /touch-action:\s*pan-y/);

    // 5. /theme/classic/alpha serves classic portrait; traversal refused
    const classicImg = await fetch(`${baseUrl}/theme/classic/alpha`, { headers });
    assert.equal(classicImg.status, 200);
    assert.equal(classicImg.headers.get('content-type'), 'image/png');
    const badClassic = await fetch(`${baseUrl}/theme/classic/..%2Fseats%2Falpha`, { headers });
    assert.equal(badClassic.status, 404);

    // 6. /crew ("Meet the crew") shows portraits, pronouns ONLY where given, and classic toggle
    const crewRes = await fetch(`${baseUrl}/crew`, { headers });
    assert.equal(crewRes.status, 200);
    const crewHtml = await crewRes.text();
    assert.match(crewHtml, /\/theme\/seats\/alpha/);
    assert.match(crewHtml, /she\/her/);
    assert.match(crewHtml, /\/crew\?classic=1/);
    assert.doesNotMatch(crewHtml, /\/theme\/classic\/alpha/);

    const crewClassicRes = await fetch(`${baseUrl}/crew?classic=1`, { headers });
    assert.equal(crewClassicRes.status, 200);
    const crewClassicHtml = await crewClassicRes.text();
    assert.match(crewClassicHtml, /\/theme\/classic\/alpha/);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Observation Lounge: no day with audio opens newest text-only honestly without <audio> or inline style', async () => {
  const { srv, app } = setupBoard();
  publishReport(app, {
    audioBytes: null,
    jsonObj: {
      day: '2026-12-28',
      title: 'Quiet day',
      report: [{ seat: 'alpha', text: 'Only text today.' }],
    },
  });

  const addr = await srv.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const cookie = await signInHuman(baseUrl, srv);
    const res = await fetch(`${baseUrl}/reports?view=lounge`, { headers: { Cookie: cookie } });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.doesNotMatch(html, /<audio\b/i);
    assert.doesNotMatch(html, /id="lounge-play"/);
    assert.doesNotMatch(html, /\bstyle=/i);
    assert.match(html, /No recording yet/);
    assert.doesNotMatch(html, /—/);
  } finally {
    await srv.close();
  }
});

test('Observation Lounge: opens newest day with voices, lists newer text days above, loads chapters.json, never guesses unmeasured timing, and serves live /api/lounge/asks', async () => {
  const dir = mkTmp('muster-lounge-v2-');
  const { srv, app } = setupBoard({ theme_dir: dir });
  // Older day WITH audio (no chapters in JSON -> unmeasured unless in theme chapters.json)
  publishReport(app, {
    audioBytes: FAKE_MP3,
    jsonObj: {
      day: '2026-12-26',
      title: 'Voice day',
      report: [
        { seat: 'alpha', text: 'Alpha spoke.' },
        { seat: 'bravo', text: 'Bravo spoke.' },
      ],
      audio: { seconds: 30 },
    },
  });
  // Two newer days WITHOUT audio
  publishReport(app, {
    audioBytes: null,
    jsonObj: { day: '2026-12-27', title: 'Read day 1', report: [{ seat: 'alpha', text: 'Dec 27 text.' }] },
  });
  publishReport(app, {
    audioBytes: null,
    jsonObj: { day: '2026-12-28', title: 'Read day 2', report: [{ seat: 'bravo', text: 'Dec 28 text.' }] },
  });

  // Ask made by lead (foreman) on a ticket worked by alpha -> should appear under alpha with by='lead'
  const tk = app.api(FOREMAN, 'POST', '/api/tickets', {
    title: 'Shared task', why: 'test attribution', project: 'Ops', worker: ALPHA.name,
  });
  assert.equal(tk.status, 200);
  const tid = tk.body.ticket.id;
  assert.equal(app.api(ALPHA, 'POST', `/api/tickets/${tid}/claim`, {}).status, 200);
  const askRes = app.api(FOREMAN, 'POST', `/api/tickets/${tid}/ask`, {
    what: 'Ready for second look?', why: 'check attribution', options: ['Yes', 'No'], ready_for: 'decision', recommend: 'Yes', against: 'Wait',
  });
  assert.equal(askRes.status, 200);
  const askId = askRes.body.ticket.asks.at(-1).id;
  if (askRes.body.ticket.asks.find((a) => a.id === askId)?.to !== 'human') {
    app.api(FOREMAN, 'POST', `/api/tickets/${tid}/promote`, { approval: askId, recommend: 'Yes', against: 'Wait' });
  }

  const addr = await srv.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    // Signed-out /api/lounge/asks must fail 401
    const unauth = await fetch(`${baseUrl}/api/lounge/asks`);
    assert.equal(unauth.status, 401);

    const cookie = await signInHuman(baseUrl, srv);
    const headers = { Cookie: cookie };

    // Default /reports?view=lounge opens Dec 26 (newest with audio) and shows Newer, to read: Dec 27, Dec 28
    const res = await fetch(`${baseUrl}/reports?view=lounge`, { headers });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Voice day/);
    assert.match(html, /Newer, to read:/);
    assert.match(html, /\/reports\/2026-12-27\?view=lounge/);
    assert.match(html, /\/reports\/2026-12-28\?view=lounge/);
    // Unmeasured audio: NO pause selector and hasMeasuredTiming: false
    assert.doesNotMatch(html, /id="lounge-wait"/);
    assert.match(html, /"hasMeasuredTiming":false/);

    // Now add measured chapters in private theme_dir/chapters.json keyed by audio sha256
    const audioSha = app.reportsView({ day: '2026-12-26' }).current.audioSha256;
    assert.match(audioSha, /^[a-f0-9]{64}$/);
    writeFileSync(join(dir, 'chapters.json'), JSON.stringify({
      [audioSha]: [
        { seat: 'alpha', start: 0, end: 14.5 },
        { seat: 'bravo', start: 15.36, end: 30 },
      ],
    }));
    const resMeasured = await fetch(`${baseUrl}/reports?view=lounge`, { headers });
    assert.equal(resMeasured.status, 200);
    const htmlMeasured = await resMeasured.text();
    assert.match(htmlMeasured, /id="lounge-wait"/);
    assert.match(htmlMeasured, /"hasMeasuredTiming":true/);

    // Live /api/lounge/asks includes by='lead' under alpha, and drops once decided
    const live1 = await (await fetch(`${baseUrl}/api/lounge/asks`, { headers })).json();
    assert.equal(live1.ok, true);
    const alphaAsk = (live1.asksBySeat.alpha || []).find((a) => a.id === askId);
    assert.ok(alphaAsk);
    assert.equal(alphaAsk.by, 'lead');

    assert.equal(app.api(HUMAN, 'POST', `/api/tickets/${tid}/decide`, { approval: askId, choice: 'Yes' }).status, 200);
    const live2 = await (await fetch(`${baseUrl}/api/lounge/asks`, { headers })).json();
    assert.equal((live2.asksBySeat.alpha || []).some((a) => a.id === askId), false);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Observation Lounge polish: folded /crew tickets, non-seat section heading, untimed audio note, newest-first 3-ask cap, and seeking guard', async () => {
  const { srv, app } = setupBoard();
  // Report with a non-seat section first + a real seat second, and unmeasured audio
  publishReport(app, {
    audioBytes: FAKE_MP3,
    jsonObj: {
      day: '2026-12-23',
      title: 'Mixed sections',
      report: [
        { seat: 'opening-thanks', text: 'A brief note.' },
        { seat: 'alpha', text: 'Alpha update.' },
      ],
      audio: { seconds: 25 },
    },
  });

  // Create 4 open human asks on alpha to verify newest-first ordering
  const askIds = [];
  const taskIds = [];
  for (let i = 1; i <= 4; i++) {
    const tk = app.api(FOREMAN, 'POST', '/api/tickets', {
      title: `Task ${i}`, why: `why ${i}`, project: 'Ops', worker: ALPHA.name,
    }).body.ticket;
    taskIds.push(tk.id);
    app.api(ALPHA, 'POST', `/api/tickets/${tk.id}/claim`, {});
    const ar = app.api(FOREMAN, 'POST', `/api/tickets/${tk.id}/ask`, {
      what: `Question ${i}?`, why: `why ${i}`, options: ['Yes', 'No'], ready_for: 'decision', recommend: 'Yes', against: 'No',
    });
    const aid = ar.body.ticket.asks.at(-1).id;
    if (ar.body.ticket.asks.find((a) => a.id === aid)?.to !== 'human') {
      app.api(FOREMAN, 'POST', `/api/tickets/${tk.id}/promote`, { approval: aid, recommend: 'Yes', against: 'No' });
    }
    askIds.push(aid);
  }
  // Posting a fresh note on Task 1 updates t.updated, but must NOT bump Task 1's older ask ahead of Task 4
  assert.equal(app.api(ALPHA, 'POST', `/api/tickets/${taskIds[0]}/note`, { text: 'touching old ticket' }).status, 200);

  const addr = await srv.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const cookie = await signInHuman(baseUrl, srv);
    const headers = { Cookie: cookie };

    // 1. /crew folds open tickets behind <details class="crew-tickets">
    const crewHtml = await (await fetch(`${baseUrl}/crew`, { headers })).text();
    assert.match(crewHtml, /<details class="crew-tickets"><summary>4 open tickets<\/summary>/);

    // 2. Non-seat section ("opening-thanks") renders as heading without portrait or asks panel, while real seat ("alpha") stays isSeat: true
    const loungeHtml = await (await fetch(`${baseUrl}/reports/2026-12-23?view=lounge`, { headers })).text();
    assert.match(loungeHtml, /Opening thanks/);
    assert.match(loungeHtml, /"seat":"opening-thanks","isSeat":false/);
    assert.match(loungeHtml, /"seat":"alpha","isSeat":true/);
    assert.match(loungeHtml, /id="lounge-avatar" class="lg-avatar" hidden/);
    assert.match(loungeHtml, /id="lounge-asks-panel" class="lg-panel"[^>]*hidden/);
    assert.match(loungeHtml, /Speaker times aren't measured for this recording yet/);

    // 3. Live asks sorted newest-first (askIds[3] first, askIds[0] last)
    const live = await (await fetch(`${baseUrl}/api/lounge/asks`, { headers })).json();
    const gotIds = (live.asksBySeat.alpha || []).map((a) => a.id);
    assert.equal(gotIds[0], askIds[3]);
    assert.equal(gotIds[3], askIds[0]);

    // 4. CSS has dark/thin scrollbar and JS guards audio.seeking + " more" cap
    const css = await (await fetch(`${baseUrl}/lounge.css`, { headers })).text();
    assert.match(css, /scrollbar-color:\s*var\(--line\)\s*transparent/);
    const js = await (await fetch(`${baseUrl}/lounge.js`, { headers })).text();
    assert.match(js, /audio\.seeking/);
    assert.match(js, /' more'/);
  } finally {
    await srv.close();
  }
});
