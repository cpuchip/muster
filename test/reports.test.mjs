import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeServer } from '../src/server.mjs';
import {
  MAX_REPORT_JSON_BYTES,
  REPORTS_CSP,
  collectReports,
  extractFreeTimeAudioRef,
  extractReportJsonSha,
  isRealCalendarDate,
  parseReportJson,
} from '../src/reports.mjs';

function assertStrictReportsCsp(header) {
  assert.equal(typeof header, 'string', 'expected Content-Security-Policy header');
  const directives = new Map(
    header
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((d) => {
        const i = d.search(/\s/);
        return i === -1 ? [d.toLowerCase(), ''] : [d.slice(0, i).toLowerCase(), d.slice(i + 1).trim()];
      }),
  );
  assert.equal(directives.get('default-src'), "'none'", `expected literal default-src 'none', got: ${header}`);
  assert.match(directives.get('script-src') || '', /^'sha256-[A-Za-z0-9+/=]+'$/, `expected hash-only script-src, got: ${header}`);
  assert.equal(header, REPORTS_CSP, `expected exact REPORTS_CSP, got: ${header}`);
  assert.equal(directives.get('connect-src'), "'self'", `expected connect-src 'self', got: ${header}`);
  assert.equal(directives.get('base-uri'), "'none'", `expected literal base-uri 'none', got: ${header}`);
  assert.equal(directives.get('frame-ancestors'), "'none'", `expected literal frame-ancestors 'none', got: ${header}`);
}

const HUMAN = { name: 'owner', role: 'human' };
const FOREMAN = { name: 'lead', role: 'foreman' };
const WRITER = { name: 'writer', role: 'seat' };
const REVIEWER = { name: 'checker', role: 'seat' };

function mkTmp(prefix = 'muster-reports-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function b64(strOrBuf) {
  return (Buffer.isBuffer(strOrBuf) ? strOrBuf : Buffer.from(strOrBuf, 'utf8')).toString('base64');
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
  const setCookie = r.headers.get('set-cookie') || '';
  const m = /muster_session=([^;]+)/.exec(setCookie);
  assert.ok(m, 'expected session cookie');
  return `muster_session=${m[1]}`;
}

function setupBoard(cfgExtra = {}) {
  let clock = 1_700_000_000_000;
  const now = () => { clock += 1000; return clock; };
  const srv = makeServer({ db: ':memory:', ...cfgExtra }, { now });
  const app = srv.app;
  app.store.tokens.mint('lead', 'foreman');
  const writerTok = app.store.tokens.mint('writer', 'seat');
  app.store.tokens.mint('checker', 'seat');
  const viewerTok = app.store.tokens.mint('bridge-view', 'viewer');
  const collectorTok = app.store.tokens.mint('box-col', 'collector');
  assert.equal(app.api(HUMAN, 'POST', '/api/projects', { name: 'Ops', lead: 'lead' }).status, 200);
  return { srv, app, writerTok, viewerTok, collectorTok, now };
}

function publishReportTicket(app, {
  title = 'Daily report ticket',
  labels = ['crew-report'],
  jsonObj,
  rawJson = null,
  jsonName = 'report.json',
  audioBytes = null,
  audioType = 'audio/mpeg',
  audioName = 'report.mp3',
  pass = true,
  evidenceOverride = null,
  skipDone = false,
  skipReview = false,
  reviewer = REVIEWER,
  checkKind = 'review',
} = {}) {
  const opened = app.api(FOREMAN, 'POST', '/api/tickets', {
    title,
    why: 'daily report',
    project: 'Ops',
    labels,
    worker: WRITER.name,
    reviewer: checkKind === 'review' ? reviewer.name : null,
    check: checkKind ? { kind: checkKind } : null,
  });
  assert.equal(opened.status, 200, `open failed: ${JSON.stringify(opened)}`);
  const id = opened.body.ticket.id;
  assert.equal(app.api(WRITER, 'POST', `/api/tickets/${id}/claim`, {}).status, 200);

  let audioSha = null;
  if (audioBytes !== null) {
    const aRes = app.api(WRITER, 'POST', `/api/tickets/${id}/attach`, {
      name: audioName,
      type: audioType,
      data: b64(audioBytes),
    });
    assert.equal(aRes.status, 200, `audio attach failed: ${JSON.stringify(aRes)}`);
    audioSha = aRes.body.ticket.files.at(-1).sha256;
  }

  let payload = rawJson;
  if (payload === null) {
    const copy = structuredClone(jsonObj);
    if (copy && copy.audio && audioSha && !copy.audio.sha256) {
      copy.audio.sha256 = audioSha;
    }
    payload = JSON.stringify(copy);
  }
  const jRes = app.api(WRITER, 'POST', `/api/tickets/${id}/attach`, {
    name: jsonName,
    type: 'application/json',
    data: b64(payload),
  });
  assert.equal(jRes.status, 200, `json attach failed: ${JSON.stringify(jRes)}`);
  const jsonSha = jRes.body.ticket.files.at(-1).sha256;

  if (!skipDone) {
    assert.equal(app.api(WRITER, 'POST', `/api/tickets/${id}/done`, { evidence: 'attached' }).status, 200);
  }
  if (!skipDone && !skipReview && checkKind === 'review') {
    const ev = evidenceOverride !== null ? evidenceOverride : `Verified text and audio.\ncrew-report-json: ${jsonSha}`;
    const rev = app.api(reviewer, 'POST', `/api/tickets/${id}/check-result`, { pass, ...(pass ? { method: 'ran' } : {}), evidence: ev });
    assert.equal(rev.status, 200, `review failed: ${JSON.stringify(rev)}`);
  }
  return { id, jsonSha, audioSha };
}

test('reports helpers: real calendar dates, exact crew-report-json hash line, and strict JSON parsing', () => {
  assert.equal(isRealCalendarDate('2026-12-23'), true);
  assert.equal(isRealCalendarDate('2024-02-29'), true);
  assert.equal(isRealCalendarDate('2026-02-29'), false);
  assert.equal(isRealCalendarDate('2026-02-30'), false);
  assert.equal(isRealCalendarDate('2026-13-01'), false);
  assert.equal(isRealCalendarDate('../2026-12-23'), false);

  const h1 = 'a'.repeat(64);
  const h2 = 'b'.repeat(64);
  assert.equal(extractReportJsonSha(`looks good\ncrew-report-json: ${h1}\nok`), h1);
  assert.equal(extractReportJsonSha(`crew-report-json: ${h1.toUpperCase()}`), h1);
  assert.equal(extractReportJsonSha(`no hash line here ${h1}`), null);
  assert.equal(extractReportJsonSha(`crew-report-json: ${h1} extra`), null);
  assert.equal(extractReportJsonSha(`crew-report-json: ${h1}\ncrew-report-json: ${h2}`), null);

  const parsed = parseReportJson(JSON.stringify({
    day: '2026-12-23',
    title: 'Morning summary',
    status: 'draft',
    checkedBy: 'fake-checker',
    unknownTop: 'ignore-me',
    report: [{ seat: 'alpha', text: 'Did work.', sources: ['#99999'], extra: 1 }],
    free: [{ seat: 'beta', text: 'Read docs.', sources: ['#88888'] }],
    work: [{ seat: 'alpha', text: 'Shipped feature.', tickets: ['T10', 'bad-ref'], sources: ['#77777'] }],
    audio: { file: 'secret-path.mp3', seconds: 95.5, sha256: h1 },
  }));
  assert.equal(parsed.ok, true);
  assert.equal('status' in parsed, false);
  assert.equal('checkedBy' in parsed, false);
  assert.equal('unknownTop' in parsed, false);
  assert.equal('sources' in parsed.report[0], false);
  assert.equal('sources' in parsed.free[0], false);
  assert.equal('sources' in parsed.work[0], false);
  assert.deepEqual(parsed.work[0].tickets, ['T10']);
  assert.equal('file' in parsed.audio, false);
  assert.equal(parsed.audio.seconds, 95.5);

  assert.equal(parseReportJson(JSON.stringify({ day: '2026-02-30', report: [] })).ok, false);
  assert.equal(parseReportJson(JSON.stringify({ day: '2026-12-23', report: [], audio: { seconds: '10', sha256: h1 } })).ok, false);
  assert.equal(parseReportJson(JSON.stringify({ day: '2026-12-23', report: [], audio: { seconds: -1, sha256: h1 } })).ok, false);
  assert.equal(parseReportJson('{not valid json').ok, false);
});

test('reports page: auth walls, T475 cross-site bounce, peer gate, hash pinning, label removal, audio ranges, and XSS escaping', async () => {
  const themeDir = mkTmp('muster-reports-theme-');
  mkdirSync(join(themeDir, 'seats'), { recursive: true });
  writeFileSync(join(themeDir, 'style.css'), ':root{--sb-gold:#e0b050;}');
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  writeFileSync(join(themeDir, 'seats', 'alpha.png'), fakePng);

  const { srv, app, writerTok, viewerTok, collectorTok } = setupBoard({ theme_dir: themeDir });
  const addr = await srv.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const cookie = await signInHuman(baseUrl, srv);

    // Empty board returns clean 200 for human
    const emptyRes = await fetch(`${baseUrl}/reports`, { headers: { Cookie: cookie } });
    assert.equal(emptyRes.status, 200);
    assertStrictReportsCsp(emptyRes.headers.get('content-security-policy'));
    assert.match(await emptyRes.text(), /No reports yet/);

    // Draft (unreviewed), failed review, human-closed (not peer), missing label, missing hash line, double hash line, wrong hash
    publishReportTicket(app, {
      title: 'Draft report',
      jsonObj: { day: '2026-12-10', report: [{ seat: 'alpha', text: 'DRAFT_LEAK_TEXT', sources: ['#1'] }], audio: null },
      skipReview: true,
    });
    publishReportTicket(app, {
      title: 'Failed review report',
      jsonObj: { day: '2026-12-11', report: [{ seat: 'alpha', text: 'FAILED_REVIEW_LEAK', sources: ['#2'] }], audio: null },
      pass: false,
    });
    publishReportTicket(app, {
      title: 'Human checked report (not peer)',
      jsonObj: { day: '2026-12-12', report: [{ seat: 'alpha', text: 'HUMAN_CHECK_LEAK', sources: ['#3'] }], audio: null },
      checkKind: 'human',
    });
    publishReportTicket(app, {
      title: 'Unlabelled report',
      labels: ['other'],
      jsonObj: { day: '2026-12-13', report: [{ seat: 'alpha', text: 'UNLABELLED_LEAK', sources: ['#4'] }], audio: null },
    });
    publishReportTicket(app, {
      title: 'No hash line in pass',
      jsonObj: { day: '2026-12-14', report: [{ seat: 'alpha', text: 'NO_HASH_LINE_LEAK', sources: ['#5'] }], audio: null },
      evidenceOverride: 'Passed without hash line',
    });
    const fakeShaA = '1'.repeat(64);
    const fakeShaB = '2'.repeat(64);
    publishReportTicket(app, {
      title: 'Wrong hash in pass',
      jsonObj: { day: '2026-12-15', report: [{ seat: 'alpha', text: 'WRONG_HASH_LEAK', sources: ['#6'] }], audio: null },
      evidenceOverride: `crew-report-json: ${fakeShaA}`,
    });
    publishReportTicket(app, {
      title: 'Two hash lines in pass',
      jsonObj: { day: '2026-12-16', report: [{ seat: 'alpha', text: 'TWO_HASH_LEAK', sources: ['#7'] }], audio: null },
      evidenceOverride: `crew-report-json: ${fakeShaA}\ncrew-report-json: ${fakeShaB}`,
    });

    // Real passed report with audio, XSS payloads, spoofed checkedBy, sources, and work/free entries
    const mp3Bytes = Buffer.from('ID3-FAKE-MP3-BYTES-0123456789abcdef', 'utf8');
    const report23 = publishReportTicket(app, {
      title: '2026-12-23 · 153s', // title should not be used for date; JSON day governs
      audioBytes: mp3Bytes,
      jsonObj: {
        day: '2026-12-23',
        title: 'Morning <script>alert(1)</script>',
        checkedBy: 'SPOOFED_CHECKER_NAME',
        status: 'checked',
        report: [
          {
            seat: 'alpha',
            text: 'Shipped <b>safe</b> summary with twenty words to measure read time cleanly across the board and verify plain escaping.',
            sources: ['SECRET_SOURCE_MARKER_ALPHA'],
          },
          {
            seat: 'beta<img src=x onerror=alert(2)>',
            text: 'Checked "quotes" & ampersands.',
            sources: ['SECRET_SOURCE_MARKER_BETA'],
          },
        ],
        work: [{ seat: 'alpha', text: 'Built <svg onload=alert(3)> module.', tickets: ['T1'], sources: ['SECRET_WORK_SRC'] }],
        free: [{ seat: 'beta', text: 'Explored <script>bad()</script> ideas.', sources: ['SECRET_FREE_SRC'] }],
        audio: { file: 'internal-2026-12-23.mp3', seconds: 153.42 },
      },
    });

    // Attach ANOTHER JSON to the closed ticket AFTER pass (by foreman) — must NOT replace the pinned pass JSON!
    const postPass = app.api(FOREMAN, 'POST', `/api/tickets/${report23.id}/attach`, {
      name: 'sneaky.json',
      type: 'application/json',
      data: b64(JSON.stringify({ day: '2026-12-23', report: [{ seat: 'alpha', text: 'POST_PASS_INJECTION', sources: [] }], audio: null })),
    });
    assert.equal(postPass.status, 200);

    // Auth checks: signed out gets 401 with T475 bounce on page, 401 WITHOUT bounce on /audio
    const unauthedPage = await fetch(`${baseUrl}/reports`);
    assert.equal(unauthedPage.status, 401);
    const unauthedHtml = await unauthedPage.text();
    assert.match(unauthedHtml, /_r=1/, 'signed-out page GET should carry T475 same-board retry');
    assert.doesNotMatch(unauthedHtml, /Shipped/);

    const unauthedAudio = await fetch(`${baseUrl}/reports/2026-12-23/audio`);
    assert.equal(unauthedAudio.status, 401);
    assert.doesNotMatch(await unauthedAudio.text(), /_r=1/, 'audio endpoint must not carry page retry bounce');

    // Seat, viewer, and collector tokens all get 403 on page AND audio; viewer also refused raw /api/tickets/:id/files/:sha
    for (const tok of [writerTok, viewerTok, collectorTok]) {
      assert.equal((await fetch(`${baseUrl}/reports`, { headers: { Authorization: `Bearer ${tok}` } })).status, 403);
      assert.equal((await fetch(`${baseUrl}/reports/2026-12-23`, { headers: { Authorization: `Bearer ${tok}` } })).status, 403);
      assert.equal((await fetch(`${baseUrl}/reports/2026-12-23/audio`, { headers: { Authorization: `Bearer ${tok}` } })).status, 403);
    }
    assert.equal(
      (await fetch(`${baseUrl}/api/tickets/${report23.id}/files/${report23.jsonSha}`, { headers: { Authorization: `Bearer ${viewerTok}` } })).status,
      403,
    );

    // Synthetic self-check (closedSelf: true or reviewer === worker) must stay off /reports
    const selfT = publishReportTicket(app, {
      title: 'Self check test',
      jsonObj: { day: '2026-12-09', report: [{ seat: 'alpha', text: 'SELF_CHECK_LEAK' }], audio: null },
    });
    app.S.tickets.get(selfT.id).closedSelf = true;
    app.S.tickets.get(selfT.id).lastCheck.self = true;

    // T475 signed-in retry redirect lands cleanly on /reports
    const retryRes = await fetch(`${baseUrl}/reports?_r=1`, { headers: { Cookie: cookie }, redirect: 'manual' });
    assert.equal(retryRes.status, 303);
    assert.equal(retryRes.headers.get('location'), '/reports');

    // POST /reports refused with 405
    const postRes = await fetch(`${baseUrl}/reports`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(postRes.status, 405);

    // Signed-in human sees ONLY the pinned passed report
    const pageRes = await fetch(`${baseUrl}/reports`, { headers: { Cookie: cookie } });
    assert.equal(pageRes.status, 200);
    assertStrictReportsCsp(pageRes.headers.get('content-security-policy'));
    const html = await pageRes.text();

    // Non-qualifying reports and post-pass attachment never appear
    for (const forbidden of [
      'DRAFT_LEAK_TEXT',
      'FAILED_REVIEW_LEAK',
      'HUMAN_CHECK_LEAK',
      'UNLABELLED_LEAK',
      'NO_HASH_LINE_LEAK',
      'WRONG_HASH_LEAK',
      'TWO_HASH_LEAK',
      'SELF_CHECK_LEAK',
      'POST_PASS_INJECTION',
      'SPOOFED_CHECKER_NAME',
      'SECRET_SOURCE_MARKER_ALPHA',
      'SECRET_SOURCE_MARKER_BETA',
      'SECRET_WORK_SRC',
      'SECRET_FREE_SRC',
      '/api/',
      report23.jsonSha,
      report23.audioSha,
    ]) {
      assert.ok(!html.includes(forbidden), `HTML must not contain "${forbidden}"`);
    }

    // Non-qualifying reports (including older-date self-check/draft/failed/wrong-hash) must 404 directly
    for (const badDay of ['2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16']) {
      assert.equal((await fetch(`${baseUrl}/reports/${badDay}`, { headers: { Cookie: cookie } })).status, 404, `non-qualifying day ${badDay} must 404`);
    }

    // Real content, real checker name from board, escaped scripts, theme stylesheet + portrait + monogram fallback
    assert.match(html, /Checked by checker/);
    assert.match(html, /Morning &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(html, /&lt;b&gt;safe&lt;\/b&gt;/);
    assert.match(html, /beta&lt;img src=x onerror=alert\(2\)&gt;/);
    assert.match(html, /&lt;svg onload=alert\(3\)&gt;/);
    assert.match(html, /<link rel="stylesheet" href="\/theme\/style\.css">/);
    assert.match(html, /src="\/theme\/seats\/alpha"/);
    assert.match(html, /<a class="listen-link" href="#listen">Listen 2m 33s<\/a>/);
    assert.match(html, /<section id="listen" class="sb-panel audio-card">/);
    assert.match(html, /src="\/reports\/2026-12-23\/audio"/);
    assert.match(html, /<span class="report-pill">10s read<\/span>/);
    assert.match(html, /<div class="tk-row"><a class="tk-chip" href="\/t\/T1">T1<\/a><\/div>/);

    // Audio route: full 200 + Range 206 + strict cache headers
    const audioRes = await fetch(`${baseUrl}/reports/2026-12-23/audio`, { headers: { Cookie: cookie } });
    assert.equal(audioRes.status, 200);
    assert.equal(audioRes.headers.get('content-type'), 'audio/mpeg');
    assert.equal(audioRes.headers.get('cache-control'), 'private, no-store');
    assert.equal(audioRes.headers.get('accept-ranges'), 'bytes');
    assert.deepEqual(Buffer.from(await audioRes.arrayBuffer()), mp3Bytes);

    const rangeRes = await fetch(`${baseUrl}/reports/2026-12-23/audio`, {
      headers: { Cookie: cookie, Range: 'bytes=0-5' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-range'), `bytes 0-5/${mp3Bytes.length}`);
    assert.equal(rangeRes.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), mp3Bytes.subarray(0, 6));

    const openRangeRes = await fetch(`${baseUrl}/reports/2026-12-23/audio`, {
      headers: { Cookie: cookie, Range: 'bytes=4-' },
    });
    assert.equal(openRangeRes.status, 206);
    assert.equal(openRangeRes.headers.get('content-range'), `bytes 4-${mp3Bytes.length - 1}/${mp3Bytes.length}`);
    assert.deepEqual(Buffer.from(await openRangeRes.arrayBuffer()), mp3Bytes.subarray(4));

    const badRangeRes = await fetch(`${baseUrl}/reports/2026-12-23/audio`, {
      headers: { Cookie: cookie, Range: 'bytes=99999-' },
    });
    assert.equal(badRangeRes.status, 416);

    // Same-day correction on a newer ticket replaces 2026-12-23; removing its label falls back to first ticket; removing both hides 2026-12-23
    const report23v2 = publishReportTicket(app, {
      title: '2026-12-23 v2',
      jsonObj: {
        day: '2026-12-23',
        report: [{ seat: 'alpha', text: 'CORRECTED_V2_TEXT ' + 'word '.repeat(298), sources: ['#99'] }],
        audio: null,
      },
    });
    const htmlV2 = await (await fetch(`${baseUrl}/reports/2026-12-23`, { headers: { Cookie: cookie } })).text();
    assert.match(htmlV2, /CORRECTED_V2_TEXT/);
    assert.match(htmlV2, /1m 30s read · text only/, 'read time must reflect ~300-word count');
    assert.doesNotMatch(htmlV2, /href="#listen"/);
    assert.doesNotMatch(htmlV2, /id="listen"/);
    assert.doesNotMatch(htmlV2, /<audio/);
    assert.equal((await fetch(`${baseUrl}/reports/2026-12-23/audio`, { headers: { Cookie: cookie } })).status, 404);

    // Removing label from v2 falls back to v1
    assert.equal(app.api(FOREMAN, 'POST', `/api/tickets/${report23v2.id}/set`, { fields: { labels: [] } }).status, 200);
    const htmlBack = await (await fetch(`${baseUrl}/reports/2026-12-23`, { headers: { Cookie: cookie } })).text();
    assert.match(htmlBack, /Shipped &lt;b&gt;safe&lt;\/b&gt;/);
    assert.equal((await fetch(`${baseUrl}/reports/2026-12-23/audio`, { headers: { Cookie: cookie } })).status, 200);

    // Removing label from v1 takes 2026-12-23 off completely
    assert.equal(app.api(FOREMAN, 'POST', `/api/tickets/${report23.id}/set`, { fields: { labels: [] } }).status, 200);
    assert.equal((await fetch(`${baseUrl}/reports/2026-12-23`, { headers: { Cookie: cookie } })).status, 404);
    assert.equal((await fetch(`${baseUrl}/reports/2026-12-23/audio`, { headers: { Cookie: cookie } })).status, 404);
  } finally {
    await srv.close();
    rmSync(themeDir, { recursive: true, force: true });
  }
});

test('reports edge cases: cross-ticket audio refused, wrong audio type refused, >64KB not read, broken JSON shows fallback, older list caps at 5 + ?all=1', async () => {
  const { srv, app } = setupBoard();
  const addr = await srv.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const cookie = await signInHuman(baseUrl, srv);

    // Attach an MP3 on Ticket A, then try to reference its sha256 from Ticket B (must be refused!)
    const donorMp3 = Buffer.from('DONOR-MP3-CONTENT-1234', 'utf8');
    const donor = publishReportTicket(app, {
      title: 'Donor',
      labels: ['other'],
      audioBytes: donorMp3,
      jsonObj: { day: '2026-12-01', report: [{ seat: 'a', text: 'donor' }], audio: { seconds: 5 } },
    });
    publishReportTicket(app, {
      title: 'Cross-ticket audio attempt',
      jsonObj: {
        day: '2026-12-20',
        report: [{ seat: 'alpha', text: 'Cross ticket audio test.' }],
        audio: { file: 'x.mp3', seconds: 5, sha256: donor.audioSha },
      },
    });
    const crossHtml = await (await fetch(`${baseUrl}/reports/2026-12-20`, { headers: { Cookie: cookie } })).text();
    assert.match(crossHtml, /text only/);
    assert.doesNotMatch(crossHtml, /<audio/);
    assert.equal((await fetch(`${baseUrl}/reports/2026-12-20/audio`, { headers: { Cookie: cookie } })).status, 404);

    // Same-ticket file with non-audio/mpeg MIME type must be refused on /audio
    publishReportTicket(app, {
      title: 'Wrong MIME audio',
      audioBytes: Buffer.from('<html>evil</html>'),
      audioType: 'text/html',
      audioName: 'bad.html',
      jsonObj: {
        day: '2026-12-19',
        report: [{ seat: 'alpha', text: 'Wrong MIME test.' }],
        audio: { file: 'bad.html', seconds: 5 },
      },
    });
    assert.equal((await fetch(`${baseUrl}/reports/2026-12-19/audio`, { headers: { Cookie: cookie } })).status, 404);

    // Oversized JSON (> 64 KB) must NOT be read from blobs and must render "can't be shown" without failing /reports
    const hugeJson = JSON.stringify({
      day: '2026-12-18',
      report: [{ seat: 'alpha', text: 'x'.repeat(MAX_REPORT_JSON_BYTES + 200) }],
      audio: null,
    });
    assert.ok(Buffer.byteLength(hugeJson, 'utf8') > MAX_REPORT_JSON_BYTES);
    const hugeT = publishReportTicket(app, { title: 'Oversized JSON', rawJson: hugeJson });
    const spyBlobs = {
      where(sha) {
        if (sha === hugeT.jsonSha) throw new Error('must check recorded fileMeta.size BEFORE touching blob store');
        return app.store.blobs.where(sha);
      },
    };
    const collected = collectReports(app.S, spyBlobs);
    assert.ok(collected.unplacedBroken.some((b) => b.reason === 'oversized'));

    // Broken JSON on a known day (invalid seconds) shows "This report can't be shown." (HTTP 200)
    publishReportTicket(app, {
      title: 'Bad seconds',
      rawJson: JSON.stringify({ day: '2026-12-17', report: [{ seat: 'alpha', text: 'hi' }], audio: { seconds: 'bad', sha256: 'a'.repeat(64) } }),
    });
    const brokenRes = await fetch(`${baseUrl}/reports/2026-12-17`, { headers: { Cookie: cookie } });
    assert.equal(brokenRes.status, 200);
    assert.match(await brokenRes.text(), /This report can't be shown/);

    // Publish 7 valid days -> default /reports shows newest + 5 older + "Show all" link; ?all=1 shows all 6 older
    for (const d of ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07']) {
      publishReportTicket(app, {
        title: `Report ${d}`,
        jsonObj: { day: d, report: [{ seat: 'alpha', text: `Summary for ${d}.` }], audio: null },
      });
    }
    const list5 = await (await fetch(`${baseUrl}/reports`, { headers: { Cookie: cookie } })).text();
    assert.match(list5, /Another report can't be shown/);
    assert.match(list5, /Show all/);
    assert.match(list5, /href="\/reports\?all=1"/);
    assert.doesNotMatch(list5, /href="\/reports\/2026-12-01"/, 'oldest day beyond 5 should be hidden until ?all=1');

    const listAll = await (await fetch(`${baseUrl}/reports?all=1`, { headers: { Cookie: cookie } })).text();
    assert.match(listAll, /href="\/reports\/2026-12-01"/, '?all=1 must reveal all older days');
    assert.doesNotMatch(listAll, /Show all/);

    // Invalid date path returns 404
    assert.equal((await fetch(`${baseUrl}/reports/2026-02-30`, { headers: { Cookie: cookie } })).status, 404);
    assert.equal((await fetch(`${baseUrl}/reports/not-a-date`, { headers: { Cookie: cookie } })).status, 404);
  } finally {
    await srv.close();
  }
});

test('reports short summary: order, 30s read time, escaping, source stripping, fallback without short, and malformed/over-100-word short omitted', async () => {
  const { srv, app } = setupBoard();
  const addr = await srv.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const cookie = await signInHuman(baseUrl, srv);
    const mp3Bytes = Buffer.from('ID3-SHORT-TEST-AUDIO', 'utf8');
    const longCrewText = 'Crew detail paragraph ' + 'word '.repeat(235); // ~470 words across two seats -> 2m 20s if counted
    const short92 = Array.from({ length: 90 }, (_, i) => `brief${i}`).join(' ') + ' <script>alert("short")</script> end.';

    // 1 & 2. Valid short (92 words) + audio: In short -> player ("Listen to the whole report") -> crew paragraphs -> More from this day
    publishReportTicket(app, {
      title: 'With short',
      audioBytes: mp3Bytes,
      jsonObj: {
        day: '2026-12-23',
        title: 'Crew report',
        short: {
          text: short92,
          sources: ['SECRET_SHORT_SOURCE_TOKEN', '#99999'],
          extra: 'drop-me',
        },
        report: [
          { seat: 'alpha', text: longCrewText, sources: ['#1'] },
          { seat: 'beta', text: longCrewText, sources: ['#2'] },
        ],
        work: [{ seat: 'alpha', text: 'Shipped thing.', tickets: ['T99'], sources: ['#3'] }],
        free: [{ seat: 'beta', text: 'Read journal.', sources: ['#4'] }],
        audio: { file: 'x.mp3', seconds: 153.28 },
      },
    });

    const withShortRes = await fetch(`${baseUrl}/reports/2026-12-23`, { headers: { Cookie: cookie } });
    assert.equal(withShortRes.status, 200);
    assertStrictReportsCsp(withShortRes.headers.get('content-security-policy'));
    const withShortHtml = await withShortRes.text();

    assert.ok(!withShortHtml.includes('SECRET_SHORT_SOURCE_TOKEN'), 'short.sources must never reach HTML');
    assert.ok(!withShortHtml.includes('<script>alert("short")</script>'), 'short.text markup must be escaped');
    assert.match(withShortHtml, /&lt;script&gt;alert\(&quot;short&quot;\)&lt;\/script&gt;/);
    assert.match(withShortHtml, /<span class="report-pill">30s read<\/span>/, 'read time must count short text only (92 words -> 30s)');
    assert.doesNotMatch(withShortHtml, /class="listen-link"/, 'top #listen jump link is omitted when short places player right below');
    assert.match(withShortHtml, /<span class="audio-title">Listen to the whole report<\/span>/);

    const idxShort = withShortHtml.indexOf('In short');
    const idxPlayer = withShortHtml.indexOf('Listen to the whole report');
    const idxCrew = withShortHtml.indexOf('Crew detail paragraph');
    const idxExtra = withShortHtml.indexOf('More from this day');
    assert.ok(idxShort > 0 && idxPlayer > idxShort && idxCrew > idxPlayer && idxExtra > idxCrew,
      `expected order In short (${idxShort}) < player (${idxPlayer}) < crew (${idxCrew}) < extra (${idxExtra})`);

    // Boundary: exactly 100 words IS accepted
    const short100 = Array.from({ length: 100 }, (_, i) => `w${i}`).join(' ');
    const parsed100 = parseReportJson(JSON.stringify({
      day: '2026-12-22',
      short: { text: short100, sources: ['#1'] },
      report: [{ seat: 'alpha', text: 'ok' }],
      audio: null,
    }));
    assert.equal(parsed100.ok, true);
    assert.equal(parsed100.short, short100);
    assert.equal('sources' in parsed100, false);

    // 3. Without short: keeps 591bd82 layout (crew before player, #listen link at top, crew read time)
    publishReportTicket(app, {
      title: 'Without short',
      audioBytes: mp3Bytes,
      jsonObj: {
        day: '2026-12-21',
        title: 'Crew report',
        report: [
          { seat: 'alpha', text: longCrewText },
          { seat: 'beta', text: longCrewText },
        ],
        audio: { file: 'x.mp3', seconds: 153.28 },
      },
    });
    const noShortHtml = await (await fetch(`${baseUrl}/reports/2026-12-21`, { headers: { Cookie: cookie } })).text();
    assert.doesNotMatch(noShortHtml, /In short/);
    assert.match(noShortHtml, /<a class="listen-link" href="#listen">Listen 2m 33s<\/a>/);
    assert.match(noShortHtml, /<span class="report-pill">2m 25s read<\/span>/);
    assert.match(noShortHtml, /<span class="audio-title">Listen<\/span>/);
    assert.ok(noShortHtml.indexOf('Crew detail paragraph') < noShortHtml.indexOf('id="listen"'));

    // 4. Over 100 words (101 words) or malformed short: leave short out, render rest cleanly (NOT broken page)
    const badShorts = [
      { day: '2026-12-20', short: { text: Array.from({ length: 101 }, (_, i) => `w${i}`).join(' '), sources: ['#1'] } },
      { day: '2026-12-19', short: 'plain-string-not-object' },
      { day: '2026-12-18', short: ['array-not-object'] },
      { day: '2026-12-17', short: { text: 12345 } },
      { day: '2026-12-16', short: { text: '   ' } },
    ];
    for (const c of badShorts) {
      publishReportTicket(app, {
        title: `Bad short ${c.day}`,
        audioBytes: mp3Bytes,
        jsonObj: {
          day: c.day,
          short: c.short,
          report: [{ seat: 'alpha', text: `GOOD_CREW_BODY_${c.day}` }],
          audio: { file: 'x.mp3', seconds: 65 },
        },
      });
      const r = await fetch(`${baseUrl}/reports/${c.day}`, { headers: { Cookie: cookie } });
      assert.equal(r.status, 200, `${c.day} should stay 200`);
      const body = await r.text();
      assert.doesNotMatch(body, /can't be shown/, `${c.day} must not render broken page`);
      assert.doesNotMatch(body, /In short/, `${c.day} must omit invalid short`);
      assert.match(body, new RegExp(`GOOD_CREW_BODY_${c.day}`));
      assert.match(body, /<a class="listen-link" href="#listen">Listen 1m 5s<\/a>/);
    }
  } finally {
    await srv.close();
  }
});

function publishFreeAudioTicket(app, {
  title = 'Free time audio ticket',
  labels = ['free-time-audio'],
  day = '2026-12-23',
  seconds = 130,
  audioBytes = Buffer.from('ID3-FREE-AUDIO-DEFAULT', 'utf8'),
  audioType = 'audio/mpeg',
  audioName = 'free.mp3',
  pass = true,
  evidenceOverride = null,
  skipReview = false,
  reviewer = REVIEWER,
  checkKind = 'review',
} = {}) {
  const opened = app.api(FOREMAN, 'POST', '/api/tickets', {
    title,
    why: 'free time audio',
    project: 'Ops',
    labels,
    worker: WRITER.name,
    reviewer: checkKind === 'review' ? reviewer.name : null,
    check: checkKind ? { kind: checkKind } : null,
  });
  assert.equal(opened.status, 200, `open failed: ${JSON.stringify(opened)}`);
  const id = opened.body.ticket.id;
  assert.equal(app.api(WRITER, 'POST', `/api/tickets/${id}/claim`, {}).status, 200);
  const aRes = app.api(WRITER, 'POST', `/api/tickets/${id}/attach`, {
    name: audioName,
    type: audioType,
    data: b64(audioBytes),
  });
  assert.equal(aRes.status, 200, `audio attach failed: ${JSON.stringify(aRes)}`);
  const audioSha = aRes.body.ticket.files.at(-1).sha256;
  assert.equal(app.api(WRITER, 'POST', `/api/tickets/${id}/done`, { evidence: 'attached' }).status, 200);
  if (!skipReview && checkKind === 'review') {
    const secLine = seconds !== null && seconds !== undefined ? `\nfree-time-seconds: ${seconds}` : '';
    const ev = evidenceOverride !== null
      ? evidenceOverride
      : `Listened.\nfree-time-day: ${day}\nfree-time-audio: ${audioSha}${secLine}`;
    const rev = app.api(reviewer, 'POST', `/api/tickets/${id}/check-result`, { pass, ...(pass ? { method: 'ran' } : {}), evidence: ev });
    assert.equal(rev.status, 200, `review failed: ${JSON.stringify(rev)}`);
  }
  return { id, audioSha };
}

test('reports free-time audio: own-line parsing, auth walls, peer gate, dual player, newest pass, label removal, and free-time-only day', async () => {
  const h1 = 'c'.repeat(64);
  const h2 = 'd'.repeat(64);
  assert.deepEqual(extractFreeTimeAudioRef(`ok\nfree-time-day: 2026-12-23\nfree-time-audio: ${h1.toUpperCase()}\nfree-time-seconds: 125.5`), {
    day: '2026-12-23',
    audioSha: h1,
    seconds: 125.5,
  });
  assert.deepEqual(extractFreeTimeAudioRef(`free-time-day: 2026-12-23\nfree-time-audio: ${h1}`), {
    day: '2026-12-23',
    audioSha: h1,
    seconds: null,
  });
  assert.equal(extractFreeTimeAudioRef(`free-time-day: 2026-02-30\nfree-time-audio: ${h1}`), null);
  assert.equal(extractFreeTimeAudioRef(`free-time-day: 2026-12-23\nfree-time-audio: ${h1}\nfree-time-audio: ${h2}`), null);
  assert.equal(extractFreeTimeAudioRef(`free-time-day: 2026-12-23\nfree-time-day: 2026-12-24\nfree-time-audio: ${h1}`), null);
  assert.equal(extractFreeTimeAudioRef(`free-time-day: 2026-12-23`), null);

  const { srv, app, writerTok, viewerTok, collectorTok } = setupBoard();
  const addr = await srv.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const cookie = await signInHuman(baseUrl, srv);

    // Free-time-only day opens cleanly even before any crew-report exists on the board
    const freeOnlyBytes = Buffer.from('ID3-FREE-ONLY-DAY-24-BYTES', 'utf8');
    const freeOnlyT = publishFreeAudioTicket(app, {
      title: 'Free time only 2026-12-24',
      day: '2026-12-24',
      seconds: 95,
      audioBytes: freeOnlyBytes,
    });

    const freeOnlyPage = await fetch(`${baseUrl}/reports`, { headers: { Cookie: cookie } });
    assert.equal(freeOnlyPage.status, 200);
    assertStrictReportsCsp(freeOnlyPage.headers.get('content-security-policy'));
    const freeOnlyHtml = await freeOnlyPage.text();
    assert.match(freeOnlyHtml, /Free time · Dec 24, 2026/);
    assert.match(freeOnlyHtml, /Checked by checker/);
    assert.match(freeOnlyHtml, /src="\/reports\/2026-12-24\/free-audio"/);
    assert.doesNotMatch(freeOnlyHtml, /src="\/reports\/2026-12-24\/audio"/);
    assert.ok(!freeOnlyHtml.includes(freeOnlyT.audioSha), 'free audio hash must never appear in HTML');
    assert.ok(!freeOnlyHtml.includes('/api/'), 'no /api/ URLs in HTML');
    assert.equal((await fetch(`${baseUrl}/reports/2026-12-24/audio`, { headers: { Cookie: cookie } })).status, 404);
    assert.equal((await fetch(`${baseUrl}/reports/2026-12-24/free-audio`, { headers: { Cookie: cookie } })).status, 200);

    // Auth walls on /free-audio: 401 without T475 bounce, 403 for non-human tokens, 405 on POST
    const unauthedFree = await fetch(`${baseUrl}/reports/2026-12-24/free-audio`);
    assert.equal(unauthedFree.status, 401);
    assert.doesNotMatch(await unauthedFree.text(), /_r=1/, 'free-audio must not carry page retry bounce');
    for (const tok of [writerTok, viewerTok, collectorTok]) {
      assert.equal((await fetch(`${baseUrl}/reports/2026-12-24/free-audio`, { headers: { Authorization: `Bearer ${tok}` } })).status, 403);
    }
    assert.equal(
      (await fetch(`${baseUrl}/reports/2026-12-24/free-audio`, { method: 'POST', headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' }, body: '{}' })).status,
      405,
    );

    // Non-qualifying free-time tickets (draft, failed, human check, wrong label, wrong MIME, cross-ticket sha, self-check)
    publishFreeAudioTicket(app, { day: '2026-12-10', skipReview: true });
    publishFreeAudioTicket(app, { day: '2026-12-11', pass: false });
    publishFreeAudioTicket(app, { day: '2026-12-12', checkKind: 'human' });
    publishFreeAudioTicket(app, { day: '2026-12-13', labels: ['other'] });
    publishFreeAudioTicket(app, { day: '2026-12-14', audioType: 'text/html', audioName: 'bad.html' });
    publishFreeAudioTicket(app, { day: '2026-12-15', evidenceOverride: `free-time-day: 2026-12-15\nfree-time-audio: ${freeOnlyT.audioSha}` });
    const selfFree = publishFreeAudioTicket(app, { day: '2026-12-16' });
    app.S.tickets.get(selfFree.id).closedSelf = true;
    app.S.tickets.get(selfFree.id).lastCheck.self = true;

    for (const badDay of ['2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16']) {
      assert.equal((await fetch(`${baseUrl}/reports/${badDay}`, { headers: { Cookie: cookie } })).status, 404, `non-qualifying free day ${badDay} must 404`);
      assert.equal((await fetch(`${baseUrl}/reports/${badDay}/free-audio`, { headers: { Cookie: cookie } })).status, 404, `non-qualifying free-audio ${badDay} must 404`);
    }

    // Combined day (2026-12-23): crew-report with short + main audio AND free-time-audio
    const mainBytes = Buffer.from('ID3-MAIN-REPORT-23-BYTES', 'utf8');
    const freeV1Bytes = Buffer.from('ID3-FREE-V1-BYTES-0123456789', 'utf8');
    const freeV2Bytes = Buffer.from('ID3-FREE-V2-BYTES-ABCDEFGHIJ', 'utf8');
    publishReportTicket(app, {
      title: 'Crew report 2026-12-23',
      audioBytes: mainBytes,
      jsonObj: {
        day: '2026-12-23',
        title: 'Crew report',
        short: { text: 'Short summary for the day.', sources: ['#1'] },
        report: [{ seat: 'alpha', text: 'Did good work today.', sources: ['#2'] }],
        audio: { file: 'main.mp3', seconds: 153 },
      },
    });

    // Before free-time-audio is added: looks unchanged ("Listen to the whole report", no /free-audio)
    const beforeFreeHtml = await (await fetch(`${baseUrl}/reports/2026-12-23`, { headers: { Cookie: cookie } })).text();
    assert.match(beforeFreeHtml, /<span class="audio-title">Listen to the whole report<\/span>/);
    assert.doesNotMatch(beforeFreeHtml, /\/free-audio/);
    assert.equal((await fetch(`${baseUrl}/reports/2026-12-23/free-audio`, { headers: { Cookie: cookie } })).status, 404);

    // Add free-time-audio v1 -> dual player ("Crew report" + "Free time")
    const freeV1 = publishFreeAudioTicket(app, { day: '2026-12-23', seconds: 132, audioBytes: freeV1Bytes });
    const dualHtml = await (await fetch(`${baseUrl}/reports/2026-12-23`, { headers: { Cookie: cookie } })).text();
    assert.match(dualHtml, /<span class="audio-title">Crew report<\/span>/);
    assert.match(dualHtml, /<span class="audio-title">Free time<\/span>/);
    assert.match(dualHtml, /src="\/reports\/2026-12-23\/audio"/);
    assert.match(dualHtml, /src="\/reports\/2026-12-23\/free-audio"/);
    assert.ok(dualHtml.indexOf('In short') < dualHtml.indexOf('Crew report</span>') && dualHtml.indexOf('Crew report</span>') < dualHtml.indexOf('Free time</span>') && dualHtml.indexOf('Free time</span>') < dualHtml.indexOf('From the crew'));

    const faRes = await fetch(`${baseUrl}/reports/2026-12-23/free-audio`, { headers: { Cookie: cookie } });
    assert.equal(faRes.status, 200);
    assert.equal(faRes.headers.get('content-type'), 'audio/mpeg');
    assert.equal(faRes.headers.get('cache-control'), 'private, no-store');
    assert.equal(faRes.headers.get('accept-ranges'), 'bytes');
    assert.deepEqual(Buffer.from(await faRes.arrayBuffer()), freeV1Bytes);

    const faRange = await fetch(`${baseUrl}/reports/2026-12-23/free-audio`, { headers: { Cookie: cookie, Range: 'bytes=0-3' } });
    assert.equal(faRange.status, 206);
    assert.equal(faRange.headers.get('content-range'), `bytes 0-3/${freeV1Bytes.length}`);
    assert.deepEqual(Buffer.from(await faRange.arrayBuffer()), freeV1Bytes.subarray(0, 4));
    assert.equal((await fetch(`${baseUrl}/reports/2026-12-23/free-audio`, { headers: { Cookie: cookie, Range: 'bytes=99999-' } })).status, 416);

    // Newer passed free-time-audio ticket wins; removing its label falls back to v1; removing both restores single-player look
    const freeV2 = publishFreeAudioTicket(app, { day: '2026-12-23', seconds: 140, audioBytes: freeV2Bytes });
    assert.deepEqual(Buffer.from(await (await fetch(`${baseUrl}/reports/2026-12-23/free-audio`, { headers: { Cookie: cookie } })).arrayBuffer()), freeV2Bytes);

    assert.equal(app.api(FOREMAN, 'POST', `/api/tickets/${freeV2.id}/set`, { fields: { labels: [] } }).status, 200);
    assert.deepEqual(Buffer.from(await (await fetch(`${baseUrl}/reports/2026-12-23/free-audio`, { headers: { Cookie: cookie } })).arrayBuffer()), freeV1Bytes);

    assert.equal(app.api(FOREMAN, 'POST', `/api/tickets/${freeV1.id}/set`, { fields: { labels: [] } }).status, 200);
    assert.equal((await fetch(`${baseUrl}/reports/2026-12-23/free-audio`, { headers: { Cookie: cookie } })).status, 404);
    const afterRemoveHtml = await (await fetch(`${baseUrl}/reports/2026-12-23`, { headers: { Cookie: cookie } })).text();
    assert.match(afterRemoveHtml, /<span class="audio-title">Listen to the whole report<\/span>/);
    assert.doesNotMatch(afterRemoveHtml, /\/free-audio/);
  } finally {
    await srv.close();
  }
});
