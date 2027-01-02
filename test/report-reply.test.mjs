import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeServer } from '../src/server.mjs';
import { REPORTS_CSP } from '../src/reports.mjs';

const HUMAN = { role: 'human', name: 'owner' };
const FOREMAN = { role: 'foreman', name: 'lead-desk' };
const WRITER = { role: 'seat', name: 'scribe' };
const REVIEWER = { role: 'seat', name: 'checker' };
const VOICE_A = { role: 'seat', name: 'voice-a' };
const b64 = (x) => Buffer.from(x).toString('base64');

function makeFixture() {
  let clock = 1_700_000_000_000;
  const srv = makeServer({ db: ':memory:' }, { now: () => (clock += 1000) });
  const app = srv.app;
  app.store.tokens.mint('lead-desk', 'foreman');
  app.store.tokens.mint('checker', 'seat');
  app.store.tokens.mint('voice-a', 'seat');
  app.store.tokens.mint('voice-b', 'seat');
  const writerTok = app.store.tokens.mint('scribe', 'seat');
  const viewerTok = app.store.tokens.mint('viewer', 'viewer');
  assert.equal(app.api(HUMAN, 'POST', '/api/projects', { name: 'Studio', lead: 'lead-desk' }).status, 200);
  return { app, srv, writerTok, viewerTok };
}

function publishEpisode(app, { day = '2027-01-02', title = 'Morning Lesson' } = {}) {
  const opened = app.api(FOREMAN, 'POST', '/api/tickets', {
    title,
    why: 'episode',
    project: 'Studio',
    worker: 'scribe',
    reviewer: 'checker',
    check: { kind: 'review' },
    labels: ['crew-log'],
  });
  const id = opened.body.ticket.id;
  assert.equal(app.api(WRITER, 'POST', `/api/tickets/${id}/claim`, {}).status, 200);
  assert.equal(app.api(WRITER, 'POST', `/api/tickets/${id}/note`, { text: 'Internal pre-close build note.' }).status, 200);
  const aRes = app.api(WRITER, 'POST', `/api/tickets/${id}/attach`, {
    name: 'ep.mp3',
    type: 'audio/mpeg',
    data: b64('ID3-episode-audio'),
  });
  const audioSha = aRes.body.ticket.files.at(-1).sha256;
  const epJson = JSON.stringify({
    kind: 'episode',
    day,
    title,
    lines: [
      { seat: 'voice-a', text: 'First thought on the text.' },
      { seat: 'voice-b', text: 'Second thought with an open ending.' },
      { seat: 'scribe', text: 'Closing line from the writer too.' },
    ],
    audio: { seconds: 95, sha256: audioSha },
  });
  const jRes = app.api(WRITER, 'POST', `/api/tickets/${id}/attach`, {
    name: 'ep.json',
    type: 'application/json',
    data: b64(epJson),
  });
  const jsonSha = jRes.body.ticket.files.at(-1).sha256;
  assert.equal(app.api(WRITER, 'POST', `/api/tickets/${id}/done`, { evidence: 'ready' }).status, 200);
  assert.equal(app.api(REVIEWER, 'POST', `/api/tickets/${id}/check-result`, {
    pass: true,
    method: 'ran',
    evidence: `Heard whole.\ncrew-log-json: ${jsonSha}`,
  }).status, 200);
  return { id, jsonSha, audioSha };
}

function publishReport(app, { day = '2027-01-01', title = 'Daily Report' } = {}) {
  const opened = app.api(FOREMAN, 'POST', '/api/tickets', {
    title,
    why: 'daily report',
    project: 'Studio',
    worker: 'scribe',
    reviewer: 'checker',
    check: { kind: 'review' },
    labels: ['crew-report'],
  });
  const id = opened.body.ticket.id;
  assert.equal(app.api(WRITER, 'POST', `/api/tickets/${id}/claim`, {}).status, 200);
  const repJson = JSON.stringify({
    day,
    title,
    short: 'Quiet day in the studio.',
    report: [{ seat: 'voice-a', text: 'Finished the morning checks.' }],
    free: [],
    work: [],
    audio: null,
  });
  const jRes = app.api(WRITER, 'POST', `/api/tickets/${id}/attach`, {
    name: 'report.json',
    type: 'application/json',
    data: b64(repJson),
  });
  const jsonSha = jRes.body.ticket.files.at(-1).sha256;
  assert.equal(app.api(WRITER, 'POST', `/api/tickets/${id}/done`, { evidence: 'ready' }).status, 200);
  assert.equal(app.api(REVIEWER, 'POST', `/api/tickets/${id}/check-result`, {
    pass: true,
    method: 'ran',
    evidence: `Checked.\ncrew-report-json: ${jsonSha}`,
  }).status, 200);
  return { id, day, jsonSha };
}

async function signIn(baseUrl, app, { station = false } = {}) {
  const code = app.store.human.signinCode('owner');
  const res = await fetch(`${baseUrl}/signin`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `code=${encodeURIComponent(code)}`,
  });
  const cookie = /muster_session=[^;]+/.exec(res.headers.get('set-cookie'))[0];
  if (station) {
    const stRes = await fetch(`${baseUrl}/api/ship/station`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ station: true }),
    });
    assert.equal(stRes.status, 200, 'failed to mark station');
  }
  return cookie;
}

test('T767: reply box under episodes and reports, wakes makers once, thread oldest-first, station/token wall, idempotent', async () => {
  const { app, srv, writerTok, viewerTok } = makeFixture();
  const { port } = await srv.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const ep = publishEpisode(app);
    const rep1 = publishReport(app, { day: '2027-01-01', title: 'Report One' });
    const rep0 = publishReport(app, { day: '2026-12-31', title: 'Report Zero' });

    const ownCookie = await signIn(baseUrl, app, { station: false });
    const stationCookie = await signIn(baseUrl, app, { station: true });

    // 1. Own screen sees reply box & "Send to the makers" on /reports (newest ep + current report + older report) and /reports/log/:id
    const listRes = await fetch(`${baseUrl}/reports`, { headers: { Cookie: ownCookie } });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.headers.get('content-security-policy'), REPORTS_CSP);
    const listHtml = await listRes.text();
    assert.ok(!listHtml.includes('/api/'), 'no /api/ URLs in /reports HTML');
    assert.ok(listHtml.includes(`data-reply-ticket="${ep.id}"`), 'reply box under episode on /reports');
    assert.ok(listHtml.includes(`data-reply-ticket="${rep1.id}"`), 'reply box under current report on /reports');
    assert.ok(listHtml.includes(`data-reply-ticket="${rep0.id}"`), 'reply box under older report on /reports');
    assert.ok(listHtml.includes('Send to the makers'), 'button label present');
    assert.ok(!listHtml.includes('Internal pre-close build note.'), 'pre-close internal notes stay hidden');
    assert.ok(!/approves nothing|warning/i.test(listHtml), 'no warning banner in front of human');

    const epRes = await fetch(`${baseUrl}/reports/log/${ep.id}`, { headers: { Cookie: ownCookie } });
    assert.equal(epRes.status, 200);
    assert.equal(epRes.headers.get('content-security-policy'), REPORTS_CSP);
    const epHtml = await epRes.text();
    assert.ok(epHtml.includes(`data-reply-ticket="${ep.id}"`), 'reply box on episode page');

    // 2. Station sees NO box, NO button, NO reply texts; POST returns 403 for station/tokens and 401 for unauth
    const stListHtml = await (await fetch(`${baseUrl}/reports`, { headers: { Cookie: stationCookie } })).text();
    assert.ok(!stListHtml.includes('data-reply-ticket='), 'station must not see reply box on /reports');
    assert.ok(!stListHtml.includes('Send to the makers'), 'station must not see Send button');
    const stEpHtml = await (await fetch(`${baseUrl}/reports/log/${ep.id}`, { headers: { Cookie: stationCookie } })).text();
    assert.ok(!stEpHtml.includes('data-reply-ticket='), 'station must not see reply box on episode page');

    const unauthPost = await fetch(`${baseUrl}/reports/reply/${ep.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    assert.equal(unauthPost.status, 401);

    const stationPost = await fetch(`${baseUrl}/reports/reply/${ep.id}`, {
      method: 'POST',
      headers: { Cookie: stationCookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hi from wall' }),
    });
    assert.equal(stationPost.status, 403);

    for (const tok of [writerTok, viewerTok]) {
      const tokPost = await fetch(`${baseUrl}/reports/reply/${ep.id}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'hi from token' }),
      });
      assert.equal(tokPost.status, 403);
    }

    // 3. Human posts a reply -> note on ticket + wakes worker, reviewer, and seats named in lines EACH ONCE
    const toldBefore = app.toldOf(ep.id).length;
    const send1 = await fetch(`${baseUrl}/reports/reply/${ep.id}`, {
      method: 'POST',
      headers: { Cookie: ownCookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Loved the open ending!', clientId: 'draft-abc-1' }),
    });
    assert.equal(send1.status, 200);
    const body1 = await send1.json();
    assert.equal(body1.ok, true);
    assert.equal(body1.duplicate, false);
    assert.equal(body1.replies.length, 1);
    assert.equal(body1.replies[0].text, 'Loved the open ending!');

    const newTold = app.toldOf(ep.id).slice(toldBefore).filter((x) => x.kind === 'said');
    const wokenSeats = newTold.map((x) => x.seat).sort();
    assert.deepEqual(wokenSeats, ['checker', 'scribe', 'voice-a', 'voice-b'], 'each maker woken exactly once');

    // 4. Send pressed twice with same clientId -> ONE note, NO duplicate wakes
    const send2 = await fetch(`${baseUrl}/reports/reply/${ep.id}`, {
      method: 'POST',
      headers: { Cookie: ownCookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Loved the open ending!', clientId: 'draft-abc-1' }),
    });
    assert.equal(send2.status, 200);
    const body2 = await send2.json();
    assert.equal(body2.ok, true);
    assert.equal(body2.duplicate, true);
    assert.equal(body2.replies.length, 1);
    const afterDupTold = app.toldOf(ep.id).slice(toldBefore).filter((x) => x.kind === 'said');
    assert.equal(afterDupTold.length, 4, 'duplicate send must not wake anyone again');

    // 5. Makers (including a seat named only in lines!) can answer back on the closed episode ticket
    const makerAns = app.api(VOICE_A, 'POST', `/api/tickets/${ep.id}/note`, { text: 'Glad it landed!' });
    assert.equal(makerAns.status, 200, `maker in lines should be able to answer: ${JSON.stringify(makerAns)}`);
    const writerAns = app.api(WRITER, 'POST', `/api/tickets/${ep.id}/note`, { text: 'We will keep it for next week.' });
    assert.equal(writerAns.status, 200);

    // 6. Own screen renders thread oldest-on-top; station STILL sees none of the texts
    const epAfter = await (await fetch(`${baseUrl}/reports/log/${ep.id}`, { headers: { Cookie: ownCookie } })).text();
    const i0 = epAfter.indexOf('Loved the open ending!');
    const i1 = epAfter.indexOf('Glad it landed!');
    const i2 = epAfter.indexOf('We will keep it for next week.');
    assert.ok(i0 > 0 && i1 > i0 && i2 > i1, 'thread must render oldest on top');
    assert.ok(!epAfter.includes('Internal pre-close build note.'), 'pre-close internal notes stay hidden');

    const stAfter = await (await fetch(`${baseUrl}/reports/log/${ep.id}`, { headers: { Cookie: stationCookie } })).text();
    assert.ok(!stAfter.includes('Loved the open ending!'), 'station must not see human reply text');
    assert.ok(!stAfter.includes('Glad it landed!'), 'station must not see maker reply text');

    // 7. Unrelated ticket is rejected with 404
    const plain = app.api(FOREMAN, 'POST', '/api/tickets', {
      title: 'Regular work', why: 'x', project: 'Studio', worker: 'scribe',
    });
    const badRes = await fetch(`${baseUrl}/reports/reply/${plain.body.ticket.id}`, {
      method: 'POST',
      headers: { Cookie: ownCookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'should not work here' }),
    });
    assert.equal(badRes.status, 404);
  } finally {
    await srv.close();
  }
});

test('T767 must 2 & 4 & polish: same clientId with different text is saved; real seats only; daily report wakes worker+reviewer only; thread starts after close', async () => {
  const { app, srv } = makeFixture();
  const { port } = await srv.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const ownCookie = await signIn(baseUrl, app, { station: false });

    // Publish an episode with a pre-close human note + build note, and a non-seat heading in lines
    const opened = app.api(FOREMAN, 'POST', '/api/tickets', {
      title: 'Heading Test Ep', why: 'ep', project: 'Studio', worker: 'scribe', reviewer: 'checker', check: { kind: 'review' }, labels: ['crew-log'],
    });
    const epId = opened.body.ticket.id;
    assert.equal(app.api(WRITER, 'POST', `/api/tickets/${epId}/claim`, {}).status, 200);
    assert.equal(app.api(HUMAN, 'POST', `/api/tickets/${epId}/note`, { text: 'Pre-close human build question.' }).status, 200);
    assert.equal(app.api(WRITER, 'POST', `/api/tickets/${epId}/note`, { text: 'Pre-close worker build answer.' }).status, 200);
    const aSha = app.api(WRITER, 'POST', `/api/tickets/${epId}/attach`, { name: 'a.mp3', type: 'audio/mpeg', data: b64('ID3-x') }).body.ticket.files.at(-1).sha256;
    const epJ = app.api(WRITER, 'POST', `/api/tickets/${epId}/attach`, {
      name: 'a.json', type: 'application/json',
      data: b64(JSON.stringify({
        kind: 'episode', day: '2027-01-02', title: 'Heading Test Ep',
        lines: [{ seat: 'voice-a', text: 'Real seat line.' }, { seat: 'section-heading', text: 'Heading not a seat.' }],
        audio: { seconds: 60, sha256: aSha },
      })),
    }).body.ticket.files.at(-1).sha256;
    assert.equal(app.api(WRITER, 'POST', `/api/tickets/${epId}/done`, { evidence: 'ok' }).status, 200);
    assert.equal(app.api(REVIEWER, 'POST', `/api/tickets/${epId}/check-result`, { pass: true, method: 'ran', evidence: `ok\ncrew-log-json: ${epJ}` }).status, 200);

    // Pre-close human + worker notes must NOT appear under the closed episode
    const beforeHtml = await (await fetch(`${baseUrl}/reports/log/${epId}`, { headers: { Cookie: ownCookie } })).text();
    assert.ok(!beforeHtml.includes('Pre-close human build question.'), 'pre-close human note must not appear');
    assert.ok(!beforeHtml.includes('Pre-close worker build answer.'), 'pre-close worker note must not appear');

    // Episode reply wakes only real seats (checker, scribe, voice-a), never non-seat heading
    const epTold0 = app.toldOf(epId).length;
    const r1 = await fetch(`${baseUrl}/reports/reply/${epId}`, {
      method: 'POST',
      headers: { Cookie: ownCookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'half of it', clientId: 'same-id-1' }),
    });
    assert.equal(r1.status, 200);
    const epWoken = app.toldOf(epId).slice(epTold0).filter((x) => x.kind === 'said').map((x) => x.seat).sort();
    assert.deepEqual(epWoken, ['checker', 'scribe', 'voice-a'], 'non-seat heading must not be woken');

    // Must 2 (server): same clientId with DIFFERENT text must NOT be dropped as duplicate
    const r2 = await fetch(`${baseUrl}/reports/reply/${epId}`, {
      method: 'POST',
      headers: { Cookie: ownCookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'half of it and the other half', clientId: 'same-id-1' }),
    });
    assert.equal(r2.status, 200);
    const j2 = await r2.json();
    assert.equal(j2.duplicate, false, 'different text with same clientId must not be treated as duplicate');
    assert.equal(j2.replies.length, 2, 'second text must be saved as its own note');
    assert.equal(j2.replies[1].text, 'half of it and the other half');

    // Must 4 (daily report): wakes ONLY worker and reviewer, never headings or other named seats; named real seat can still answer
    const repOpen = app.api(FOREMAN, 'POST', '/api/tickets', {
      title: 'Daily 01-01', why: 'daily', project: 'Studio', worker: 'scribe', reviewer: 'checker', check: { kind: 'review' }, labels: ['crew-report'],
    });
    const repId = repOpen.body.ticket.id;
    assert.equal(app.api(WRITER, 'POST', `/api/tickets/${repId}/claim`, {}).status, 200);
    const repJ = app.api(WRITER, 'POST', `/api/tickets/${repId}/attach`, {
      name: 'r.json', type: 'application/json',
      data: b64(JSON.stringify({
        day: '2027-01-01', title: 'Daily 01-01', short: 'Summary.',
        report: [
          { seat: 'voice-a', text: 'Real seat entry.' },
          { seat: 'calls-in-chat', text: 'Heading entry.' },
        ],
        free: [], work: [], audio: null,
      })),
    }).body.ticket.files.at(-1).sha256;
    assert.equal(app.api(WRITER, 'POST', `/api/tickets/${repId}/done`, { evidence: 'ok' }).status, 200);
    assert.equal(app.api(REVIEWER, 'POST', `/api/tickets/${repId}/check-result`, { pass: true, method: 'ran', evidence: `ok\ncrew-report-json: ${repJ}` }).status, 200);

    const repTold0 = app.toldOf(repId).length;
    const repReply = await fetch(`${baseUrl}/reports/reply/${repId}`, {
      method: 'POST',
      headers: { Cookie: ownCookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Nice summary!', clientId: 'rep-cid-1' }),
    });
    assert.equal(repReply.status, 200);
    const repWoken = app.toldOf(repId).slice(repTold0).filter((x) => x.kind === 'said').map((x) => x.seat).sort();
    assert.deepEqual(repWoken, ['checker', 'scribe'], 'daily report wakes worker and reviewer only');
    // Real seat named in report can still answer on the closed ticket
    assert.equal(app.api(VOICE_A, 'POST', `/api/tickets/${repId}/note`, { text: 'Thanks from voice-a!' }).status, 200);
  } finally {
    await srv.close();
  }
});

test('T767 must 1, 2, 3 (client script): late-answer typing kept, edited text after lost answer gets new id, plain 401 keeps draft while signed_out clears it', async () => {
  const vm = await import('node:vm');
  const { REPORTS_SIGNOUT_SCRIPT } = await import('../src/reports.mjs');
  const { readFileSync } = await import('node:fs');

  // Verify board sign-out scripts clear muster:report-reply: keys too
  for (const rel of ['../src/views.mjs', '../src/call.mjs', '../src/ship.mjs']) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.ok(src.includes('muster:report-reply:'), `${rel} must clear muster:report-reply: drafts on sign-out`);
  }

  // Minimal DOM harness for REPORTS_SIGNOUT_SCRIPT
  const lsMap = new Map();
  const localStorage = {
    get length() { return lsMap.size; },
    key: (i) => [...lsMap.keys()][i] ?? null,
    getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
    setItem: (k, v) => lsMap.set(k, String(v)),
    removeItem: (k) => lsMap.delete(k),
  };

  function runScript(fetchImpl) {
    const listeners = {};
    let bcInstance = null;
    const ta = { value: '', _h: {}, addEventListener(ev, fn) { this._h[ev] = fn; } };
    const btn = { disabled: false };
    const st = { textContent: '' };
    const list = { hidden: true, textContent: '', children: [], appendChild(c) { this.children.push(c); } };
    const attrs = { 'data-reply-form': 'T9' };
    const form = {
      _h: {},
      getAttribute: (k) => attrs[k] ?? null,
      setAttribute: (k, v) => { attrs[k] = String(v); },
      removeAttribute: (k) => { delete attrs[k]; },
      querySelector: (sel) => (sel === 'textarea' ? ta : sel === 'button[type=submit]' ? btn : sel === '.reply-status' ? st : null),
      closest: () => ({ querySelector: () => list }),
      addEventListener(ev, fn) { this._h[ev] = fn; },
    };
    const doc = {
      hidden: false,
      body: { textContent: 'page' },
      querySelectorAll: (sel) => (sel === '[data-reply-form]' ? [form] : []),
      addEventListener: (ev, fn) => { listeners[ev] = fn; },
      createElement: () => ({ className: '', textContent: '', appendChild() {} }),
    };
    const win = {
      document: doc,
      localStorage,
      fetch: fetchImpl,
      location: { replace() {} },
      addEventListener: (ev, fn) => { listeners['w_' + ev] = fn; },
      BroadcastChannel: class { constructor() { bcInstance = this; } },
      setTimeout, clearTimeout, Date, Math, JSON, String, Array, encodeURIComponent,
    };
    win.window = win;
    vm.runInNewContext(REPORTS_SIGNOUT_SCRIPT, win);
    return { ta, btn, st, list, form, doc, getBc: () => bcInstance };
  }

  // Must 1: typing while sending keeps new words and sets status
  let resolveFetch;
  const sentPayloads = [];
  const h1 = runScript((url, opts) => {
    sentPayloads.push(JSON.parse(opts.body));
    return new Promise((res) => { resolveFetch = res; });
  });
  h1.ta.value = 'First part';
  h1.ta._h.input();
  h1.form._h.submit({ preventDefault() {} });
  h1.ta.value = 'First part plus more typed while sending';
  h1.ta._h.input();
  resolveFetch({ status: 200, ok: true, json: async () => ({ ok: true, replies: [{ by: 'owner', role: 'human', text: 'First part' }] }) });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h1.ta.value, 'First part plus more typed while sending', 'words typed while sending must not be wiped');
  assert.match(h1.st.textContent, /What you typed since is still here/, 'status must tell human new words stayed');

  // Must 2: lost answer then editing text mints a new clientId
  lsMap.clear();
  const cids = [];
  const h2 = runScript((url, opts) => {
    cids.push(JSON.parse(opts.body).clientId);
    return Promise.reject(new Error('network down'));
  });
  h2.ta.value = 'half of it';
  h2.ta._h.input();
  h2.form._h.submit({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  h2.ta.value = 'half of it and the other half';
  h2.ta._h.input();
  h2.form._h.submit({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(cids.length, 2);
  assert.notEqual(cids[0], cids[1], 'edited text after lost answer must use a new clientId');

  // Must 3: plain 401 and sign-in-page signed_out (without byPerson:true) keep draft; signed_out with byPerson:true clears it
  lsMap.clear();
  lsMap.set('muster:report-reply:T9', JSON.stringify({ text: 'keep on 401', clientId: 'c1' }));
  const h3 = runScript(() => Promise.resolve({ status: 401, ok: false, json: async () => ({ ok: false }) }));
  h3.form._h.submit({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(lsMap.has('muster:report-reply:T9'), 'plain 401 must leave draft in localStorage');
  h3.getBc().onmessage({ data: { type: 'signed_out' } });
  assert.ok(lsMap.has('muster:report-reply:T9'), 'signed_out without byPerson:true must leave draft in localStorage');
  h3.getBc().onmessage({ data: { type: 'signed_out', byPerson: true } });
  assert.equal(lsMap.has('muster:report-reply:T9'), false, 'BroadcastChannel signed_out with byPerson:true must clear draft');

  // Sign-in page (broadcastSignedOut: true) must NOT delete report-reply drafts and must NOT mark byPerson:true
  const { signedOut } = await import('../src/views.mjs');
  const soHtml = signedOut('', { broadcastSignedOut: true });
  assert.ok(!soHtml.includes('muster:report-reply:'), 'sign-in page must not delete report-reply drafts');
  assert.ok(!soHtml.includes('byPerson'), 'sign-in page signed_out broadcast must not set byPerson');
});

test('T767 polish: thread starts at first passed check so replies stay if re-checked later', async () => {
  const { app } = makeFixture();
  const ep = publishEpisode(app, { day: '2027-01-02', title: 'Re-checked Episode' });
  const r1 = app.replyToReport(HUMAN, ep.id, { text: 'First reply after first pass', clientId: 'recheck-1' });
  assert.equal(r1.ok, true);
  // Simulate a later second passing check_result event on the same ticket
  const nowMs = Date.now();
  app.store.db.prepare('INSERT INTO events (ticket, kind, at, body) VALUES (?, ?, ?, ?)').run(
    ep.id, 'check_result', nowMs,
    JSON.stringify({ ticket: ep.id, seq: 99, kind: 'check_result', by: 'checker', role: 'seat', at: nowMs, pass: true, method: 'ran', evidence: 'second pass' }),
  );
  const r2 = app.replyToReport(HUMAN, ep.id, { text: 'Second reply after recheck', clientId: 'recheck-2' });
  assert.equal(r2.ok, true);
  assert.equal(r2.replies.length, 2, 'earlier human reply must stay visible after a second passing check_result');
  assert.equal(r2.replies[0].text, 'First reply after first pass');
  assert.equal(r2.replies[1].text, 'Second reply after recheck');
});
