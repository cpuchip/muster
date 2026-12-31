import test from 'node:test';
import assert from 'node:assert/strict';
import { makeServer } from '../src/server.mjs';

const HUMAN = { name: 'owner', role: 'human' };
const FOREMAN = { name: 'lead', role: 'foreman' };
const WRITER = { name: 'writer', role: 'seat' };
const REVIEWER = { name: 'checker', role: 'seat' };

const b64 = (s) => (Buffer.isBuffer(s) ? s : Buffer.from(s, 'utf8')).toString('base64');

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
  let clock = 1_750_000_000_000;
  const now = () => { clock += 1000; return clock; };
  const srv = makeServer({ db: ':memory:', ...cfgExtra }, { now });
  const app = srv.app;
  app.store.tokens.mint('lead', 'foreman');
  const writerTok = app.store.tokens.mint('writer', 'seat');
  app.store.tokens.mint('checker', 'seat');
  app.store.tokens.mint('alice', 'seat');
  app.store.tokens.mint('bob', 'seat');
  app.store.tokens.mint('quietseat', 'seat');
  assert.equal(app.api(HUMAN, 'POST', '/api/projects', { name: 'Ops', lead: 'lead' }).status, 200);
  for (const s of ['alice', 'bob', 'quietseat']) {
    app.api({ name: s, role: 'seat' }, 'GET', '/api/me');
  }
  return { srv, app, writerTok, now };
}

function publishTicket(app, { label, evidenceKey, jsonObj, audioBytes = null, audioName = 'clip.mp3' }) {
  const opened = app.api(FOREMAN, 'POST', '/api/tickets', {
    title: 'Publish ' + label,
    why: 't526 test',
    project: 'Ops',
    labels: [label],
    worker: WRITER.name,
    reviewer: REVIEWER.name,
    check: { kind: 'review' },
  });
  assert.equal(opened.status, 200, JSON.stringify(opened));
  const id = opened.body.ticket.id;
  assert.equal(app.api(WRITER, 'POST', `/api/tickets/${id}/claim`, {}).status, 200);
  let audioSha = null;
  if (audioBytes !== null) {
    const aRes = app.api(WRITER, 'POST', `/api/tickets/${id}/attach`, {
      name: audioName,
      type: 'audio/mpeg',
      data: b64(audioBytes),
    });
    assert.equal(aRes.status, 200);
    audioSha = aRes.body.ticket.files.at(-1).sha256;
  }
  const copy = structuredClone(jsonObj);
  if (copy.audio && audioSha && !copy.audio.sha256) copy.audio.sha256 = audioSha;
  const jRes = app.api(WRITER, 'POST', `/api/tickets/${id}/attach`, {
    name: 'meta.json',
    type: 'application/json',
    data: b64(JSON.stringify(copy)),
  });
  assert.equal(jRes.status, 200);
  const jsonSha = jRes.body.ticket.files.at(-1).sha256;
  assert.equal(app.api(WRITER, 'POST', `/api/tickets/${id}/done`, { evidence: 'attached', skipped: 'none' }).status, 200);
  assert.equal(app.api(REVIEWER, 'POST', `/api/tickets/${id}/check-result`, {
    pass: true,
    method: 'ran',
    evidence: `Checked.\n${evidenceKey}: ${jsonSha}\n`,
  }).status, 200);
  return { id, jsonSha, audioSha };
}

test('T526 nav_links: config-driven board menu links stay generic and reject unsafe URLs', async () => {
  const { srv: defSrv } = setupBoard();
  const defAddr = await defSrv.listen(0, '127.0.0.1');
  try {
    const base = `http://127.0.0.1:${defAddr.port}`;
    const cookie = await signInHuman(base, defSrv);
    const homeHtml = await (await fetch(`${base}/`, { headers: { Cookie: cookie } })).text();
    assert.doesNotMatch(homeHtml, />Bridge</, 'muster stays generic without nav_links');
  } finally {
    await defSrv.close();
  }

  const { srv } = setupBoard({
    nav_links: [
      { label: 'Bridge', url: 'http://bridge.example:8186/s/bridge' },
      { label: '<b>Safe</b>', url: 'https://example.org/notes?a=1' },
      { label: 'EvilJS', url: 'javascript:alert(1)' },
      { label: 'Creds', url: 'http://user:pass@example.org/' },
      { label: '', url: 'https://example.org/empty' },
    ],
  });
  const addr = await srv.listen(0, '127.0.0.1');
  try {
    const base = `http://127.0.0.1:${addr.port}`;
    const cookie = await signInHuman(base, srv);
    for (const p of ['/', '/crew', '/reports']) {
      const html = await (await fetch(`${base}${p}`, { headers: { Cookie: cookie } })).text();
      assert.match(html, /href="http:\/\/bridge\.example:8186\/s\/bridge"[^>]*rel="noreferrer noopener"[^>]*>Bridge<\/a>/, `Bridge link on ${p}`);
      assert.match(html, /&lt;b&gt;Safe&lt;\/b&gt;/, `escaped label on ${p}`);
      assert.doesNotMatch(html, /EvilJS|javascript:|Creds|user:pass/, `unsafe nav_links rejected on ${p}`);
    }
  } finally {
    await srv.close();
  }
});

test('T526 short list unopened strip, one-tap play, /reports/log opened tracking, and /crew seat links', async () => {
  const { srv, app, writerTok } = setupBoard({
    nav_links: [{ label: 'Bridge', url: 'http://bridge.example:8186/s/bridge' }],
  });
  const addr = await srv.listen(0, '127.0.0.1');
  try {
    const base = `http://127.0.0.1:${addr.port}`;
    const cookie = await signInHuman(base, srv);

    const emptyHome = await (await fetch(`${base}/`, { headers: { Cookie: cookie } })).text();
    assert.doesNotMatch(emptyHome, /class="listen-strip"/);

    // 1. Publish a daily report with audio (alice and bob)
    const repMp3 = Buffer.from('ID3-report-audio-bytes-0123456789');
    publishTicket(app, {
      label: 'crew-report',
      evidenceKey: 'crew-report-json',
      jsonObj: {
        day: '2026-12-23',
        title: 'Yesterday log',
        report: [
          { seat: 'alice', text: 'Finished her pass.' },
          { seat: 'bob', text: 'Shipped the fix.' },
        ],
        audio: { seconds: 153 },
      },
      audioBytes: repMp3,
      audioName: '2026-12-23.mp3',
    });

    const homeRep = await (await fetch(`${base}/`, { headers: { Cookie: cookie } })).text();
    assert.match(homeRep, /class="listen-strip"[^>]*data-listen-key="report:2026-12-23"/);
    assert.match(homeRep, /Yesterday log/);
    assert.match(homeRep, /2m 33s/);
    assert.match(homeRep, /data-listen-play="\/reports\/2026-12-23\/audio"/);
    const homeProj = await (await fetch(`${base}/?by=project`, { headers: { Cookie: cookie } })).text();
    assert.match(homeProj, /class="listen-strip"[^>]*data-listen-key="report:2026-12-23"/);

    // /crew and /s/bob fall back to the newest daily report before any single episode exists
    const crewBefore = await (await fetch(`${base}/crew`, { headers: { Cookie: cookie } })).text();
    assert.match(crewBefore, /href="\/reports\/2026-12-23#listen">Latest log: Yesterday log \(2m 33s\)<\/a>/);
    const bobPage = await (await fetch(`${base}/s/bob`, { headers: { Cookie: cookie } })).text();
    assert.match(bobPage, /href="\/reports\/2026-12-23#listen">Latest log: Yesterday log \(2m 33s\)<\/a>/);
    const quietPage = await (await fetch(`${base}/s/quietseat`, { headers: { Cookie: cookie } })).text();
    assert.doesNotMatch(quietPage, /Latest log:|Latest episode:/);

    // 2. Publish two crew-log episodes (T527 shape) featuring alice
    const ep1 = publishTicket(app, {
      label: 'crew-log',
      evidenceKey: 'crew-log-json',
      jsonObj: {
        kind: 'episode',
        day: '2026-12-23',
        title: 'Earlier story',
        lines: [{ seat: 'alice', text: 'First story.' }],
        audio: { seconds: 190 },
      },
      audioBytes: Buffer.from('ID3-episode-1-bytes'),
      audioName: 'ep1.mp3',
    });
    const ep2Mp3 = Buffer.from('ID3-episode-2-bytes-longer');
    const ep2 = publishTicket(app, {
      label: 'crew-log',
      evidenceKey: 'crew-log-json',
      jsonObj: {
        kind: 'episode',
        day: '2026-12-24',
        title: 'How seven readers found the fault <script>x</script>',
        lines: [{ seat: 'alice', text: 'We checked all seven.' }],
        audio: { seconds: 245 },
      },
      audioBytes: ep2Mp3,
      audioName: 'ep2.mp3',
    });

    // Short list promotes the newest unopened crew-log episode with 1-tap Play
    const homeEp = await (await fetch(`${base}/`, { headers: { Cookie: cookie } })).text();
    assert.match(homeEp, new RegExp(`data-listen-key="log:${ep2.id}"`));
    assert.match(homeEp, /How seven readers found the fault &lt;script&gt;x&lt;\/script&gt;/);
    assert.match(homeEp, /4m 5s/);
    assert.match(homeEp, new RegExp(`data-listen-play="/reports/log/${ep2.id}/audio"`));

    // /crew and /s/alice link to the NEWEST episode alice is in (ep2, not ep1), while bob keeps daily report
    const crewAfter = await (await fetch(`${base}/crew`, { headers: { Cookie: cookie } })).text();
    assert.match(crewAfter, new RegExp(`href="/reports/log/${ep2.id}#listen">Latest episode: How seven readers found the fault &lt;script&gt;x&lt;/script&gt; \\(4m 5s\\)</a>`));
    assert.doesNotMatch(crewAfter, new RegExp(`/reports/log/${ep1.id}`), 'alice links to newest episode only');
    const alicePage = await (await fetch(`${base}/s/alice`, { headers: { Cookie: cookie } })).text();
    assert.match(alicePage, new RegExp(`href="/reports/log/${ep2.id}#listen">Latest episode:`));

    // /reports marks the shown daily report opened, while leaving unopened crew-log episodes visible;
    // listed episode <audio> elements MUST use preload="none" so browsers never auto-fetch and mark them heard
    const repRes = await fetch(`${base}/reports`, { headers: { Cookie: cookie } });
    assert.equal(repRes.status, 200);
    const repHtml = await repRes.text();
    const epAudios = repHtml.match(/<audio[^>]*\/reports\/log\/T\d+\/audio[^>]*>/g) || [];
    assert.ok(epAudios.length >= 2, 'both episodes have inline players on /reports');
    for (const tag of epAudios) {
      assert.match(tag, /preload="none"/, `list player must use preload="none": ${tag}`);
      assert.doesNotMatch(tag, /preload="metadata"/, `list player must not preload metadata: ${tag}`);
    }
    const homeAfterReports = await (await fetch(`${base}/`, { headers: { Cookie: cookie } })).text();
    assert.match(homeAfterReports, new RegExp(`data-listen-key="log:${ep2.id}"`), 'episode stays unopened until opened or played');

    // Episode page includes configured Bridge link and marks ep2 opened
    const epPageRes = await fetch(`${base}/reports/log/${ep2.id}`, { headers: { Cookie: cookie } });
    assert.equal(epPageRes.status, 200);
    assert.match(epPageRes.headers.get('content-security-policy') || '', /script-src 'sha256-[A-Za-z0-9+/=]+'/);
    const epHtml = await epPageRes.text();
    assert.match(epHtml, /href="http:\/\/bridge\.example:8186\/s\/bridge"[^>]*rel="noreferrer noopener"[^>]*>Bridge<\/a>/);

    // Now ep2 is opened, so ep1 surfaces next on /
    const homeNext = await (await fetch(`${base}/`, { headers: { Cookie: cookie } })).text();
    assert.match(homeNext, new RegExp(`data-listen-key="log:${ep1.id}"`));

    // POST /api/reports/opened auth & validation checks
    assert.equal((await fetch(`${base}/api/reports/opened`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + writerTok },
      body: JSON.stringify({ key: `log:${ep1.id}` }),
    })).status, 403);
    assert.equal((await fetch(`${base}/api/reports/opened`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: base },
      body: JSON.stringify({ key: 'bad-key' }),
    })).status, 400);
    const markRes = await fetch(`${base}/api/reports/opened`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: base },
      body: JSON.stringify({ key: `log:${ep1.id}` }),
    });
    assert.equal(markRes.status, 200);

    // Once all reports and episodes are opened, the short list strip disappears
    const homeClean = await (await fetch(`${base}/`, { headers: { Cookie: cookie } })).text();
    assert.doesNotMatch(homeClean, /class="listen-strip"/);

    // Re-publishing a newer episode (new ticket with same day and title) brings it back as unopened
    const ep2v2 = publishTicket(app, {
      label: 'crew-log',
      evidenceKey: 'crew-log-json',
      jsonObj: {
        kind: 'episode',
        day: '2026-12-24',
        title: 'How seven readers found the fault <script>x</script>',
        lines: [{ seat: 'alice', text: 'Updated cut.' }],
        audio: { seconds: 250 },
      },
      audioBytes: Buffer.from('ID3-updated-cut'),
      audioName: 'ep2-v2.mp3',
    });
    const homeRe = await (await fetch(`${base}/`, { headers: { Cookie: cookie } })).text();
    assert.match(homeRe, new RegExp(`data-listen-key="log:${ep2v2.id}"`));
    assert.match(homeRe, /4m 10s/);
  } finally {
    await srv.close();
  }
});
