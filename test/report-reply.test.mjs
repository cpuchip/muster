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
