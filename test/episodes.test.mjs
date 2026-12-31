import test from 'node:test';
import assert from 'node:assert/strict';
import { REPORTS_CSP, REPORTS_SIGNOUT_SCRIPT } from '../src/reports.mjs';
import { makeServer } from '../src/server.mjs';
import { extractEpisodeJsonSha, parseEpisodeJson } from '../src/reports.mjs';

const HUMAN = { name: 'owner', role: 'human' };
const LEAD = { name: 'lead', role: 'foreman' };
const WRITER = { name: 'writer', role: 'seat' };
const CHECKER = { name: 'checker', role: 'seat' };
const H = 'a'.repeat(64);
const b64 = (x) => Buffer.from(x).toString('base64');

function board() {
  let clock = 1_700_000_000_000;
  const srv = makeServer({ db: ':memory:' }, { now: () => (clock += 1000) });
  srv.app.store.tokens.mint('lead', 'foreman');
  srv.app.store.tokens.mint('checker', 'seat');
  const tok = srv.app.store.tokens.mint('writer', 'seat');
  assert.equal(srv.app.api(HUMAN, 'POST', '/api/projects', { name: 'Ops', lead: 'lead' }).status, 200);
  return { srv, app: srv.app, tok };
}

function publish(app, over = {}, { labels = ['crew-log'], pass = true, review = true, evidence = null, sound = 'ID3-sound', type = 'audio/mpeg', soundElsewhere = false } = {}) {
  const t = app.api(LEAD, 'POST', '/api/tickets', { title: 'x', why: 'x', project: 'Ops', labels, worker: 'writer', reviewer: 'checker', check: { kind: 'review' } });
  assert.equal(t.status, 200, JSON.stringify(t.body));
  const id = t.body.ticket.id;
  const put = (name, kind, data) => {
    const r = app.api(WRITER, 'POST', `/api/tickets/${id}/attach`, { name, type: kind, data: b64(data) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.ticket.files.at(-1).sha256;
  };
  assert.equal(app.api(WRITER, 'POST', `/api/tickets/${id}/claim`, {}).status, 200);
  const sha = soundElsewhere ? soundElsewhere : put('e.mp3', type, sound);
  const json = put('e.json', 'application/json', JSON.stringify({
    kind: 'episode', day: '2026-12-24', title: 'A story', lines: [{ seat: 'alpha', text: 'Hello.', sources: ['SECRET_SOURCE'] }],
    audio: { seconds: 251.4, sha256: sha }, ...over,
  }));
  assert.equal(app.api(WRITER, 'POST', `/api/tickets/${id}/done`, { evidence: 'attached' }).status, 200);
  if (review) {
    const r = app.api(CHECKER, 'POST', `/api/tickets/${id}/check-result`, { pass, ...(pass ? { method: 'ran' } : {}), evidence: evidence ?? `heard all of it\ncrew-log-json: ${json}` });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  return { id, sha, json };
}

test('an episode names its JSON on one line, and the JSON says exactly what it must', () => {
  assert.equal(extractEpisodeJsonSha(`fine\ncrew-log-json: ${H}`), H);
  assert.equal(extractEpisodeJsonSha(`crew-report-json: ${H}`), null, "a report's pass is no episode's");
  assert.equal(extractEpisodeJsonSha(`crew-log-json: ${H}\ncrew-log-json: ${'b'.repeat(64)}`), null);
  const good = { kind: 'episode', day: '2026-12-24', title: ' T ', lines: [{ seat: 'a', text: 'x', sources: ['s'] }], audio: { seconds: 3, sha256: H } };
  const parsed = parseEpisodeJson(JSON.stringify(good));
  assert.deepEqual(parsed, { day: '2026-12-24', title: 'T', lines: [{ seat: 'a', text: 'x' }], seconds: 3, audioSha: H });
  for (const bad of [{ kind: 'report' }, { day: '2026-02-30' }, { title: ' ' }, { lines: [] }, { lines: [{ seat: 'a', text: ' ' }] }, { lines: [{ seat: '', text: 'x' }] },
    { audio: null }, { audio: { seconds: 0, sha256: H } }, { audio: { seconds: 3, sha256: 'x' } }]) {
    assert.equal(parseEpisodeJson(JSON.stringify({ ...good, ...bad })), null, JSON.stringify(bad));
  }
  assert.equal(parseEpisodeJson('{'), null);
});

test('only what another seat passed is listed, newest day first, and a correction replaces', () => {
  const { app } = board();
  const list = () => app.episodeList().map((e) => e.title);
  publish(app, { title: 'draft' }, { review: false });
  publish(app, { title: 'failed' }, { pass: false });
  publish(app, { title: 'other label' }, { labels: ['crew-report'] });
  publish(app, { title: 'no line' }, { evidence: 'good' });
  publish(app, { title: 'not a sound' }, { type: 'text/plain' });
  assert.deepEqual(list(), []);
  const one = publish(app, { title: 'Newer day', day: '2026-12-25' });
  publish(app, { title: 'Older day' });
  publish(app, { title: "another ticket's sound" }, { soundElsewhere: one.sha });
  assert.deepEqual(list(), ['Newer day', 'Older day'], 'by day, not by when it passed; the sound must be on its own ticket');
  const fixed = publish(app, { title: 'older day', lines: [{ seat: 'beta', text: 'Corrected.' }, { seat: 'alpha', text: 'Yes.' }, { seat: 'beta', text: 'Bye.' }] });
  assert.deepEqual(list(), ['Newer day', 'older day']);
  const e = app.episodeList()[1];
  assert.deepEqual([e.id, e.day, e.seconds, e.seats, e.checkedBy], [fixed.id, '2026-12-24', 251.4, ['beta', 'alpha'], 'checker']);
  assert.ok(!('_audioBlob' in e) && !('lines' in e));
});

test('the pages: behind his sign-in, played from the list, nothing but plain text', async () => {
  const { srv, app, tok } = board();
  const { port } = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  try {
    const ep = publish(app, { title: 'A <b>story</b>', lines: [{ seat: 'alpha', text: 'Say <script>alert(1)</script>.', sources: ['SECRET_SOURCE'] }] });
    for (let i = 1; i <= 4; i++) publish(app, { title: `Older ${i}`, day: `2026-12-0${i}` });
    const paths = ['/reports', `/reports/log/${ep.id}`, `/reports/log/${ep.id}/audio`];
    for (const p of paths) {
      const out = await fetch(base + p);
      assert.equal(out.status, 401, p);
      const text = await out.text();
      assert.ok(!text.includes('story'));
      assert.equal(text.includes('_r=1'), !p.endsWith('/audio'), `${p}: only a page may bounce`);
      assert.equal((await fetch(base + p, { headers: { Authorization: `Bearer ${tok}` } })).status, 403, p);
    }
    const signin = await fetch(`${base}/signin`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `code=${encodeURIComponent(app.store.human.signinCode('owner'))}` });
    const Cookie = /muster_session=[^;]+/.exec(signin.headers.get('set-cookie'))[0];
    const get = (p, headers = {}) => fetch(base + p, { headers: { Cookie, ...headers } });

    const list = await (await get('/reports')).text();
    assert.match(list, /No reports yet/, 'no daily report: the logs are there all the same');
    assert.match(list, /Dec(ember)? 24, 2026 · 4m 11s · alpha/);
    assert.ok(list.includes(`src="/reports/log/${ep.id}/audio"`), 'it plays from the list');
    const order = (html, ...parts) => { const at = parts.map((x) => html.indexOf(x)); assert.ok(at.every((x, i) => x >= 0 && (!i || x > at[i - 1])), `${parts} at ${at}`); };
    order(list, 'Newest crew log', 'A &lt;b&gt;story', 'Older crew logs', 'Older 4', 'Older 2', 'Show all crew logs');
    assert.ok(!list.includes('Older 1') && !list.includes('<b>story'));
    assert.deepEqual(Object.keys(app.episodeView(ep.id).lines[0]), ['seat', 'text']);
    assert.ok((await (await get('/reports?all=1')).text()).includes('Older 1'));

    // with daily reports: first whichever is newer, and on a report's own page the logs stay below
    const daily = (day) => {
      const label = { labels: ['crew-report'], evidence: 'x' };
      const { id } = publish(app, { kind: undefined, day, title: 'Daily', report: [{ seat: 'alpha', text: 'REPORT' }], audio: null }, { ...label, review: false });
      const json = app.S.tickets.get(id).files.at(-1).sha256;
      assert.equal(app.api(CHECKER, 'POST', `/api/tickets/${id}/check-result`, { pass: true, method: 'ran', evidence: `crew-report-json: ${json}` }).status, 200);
    };
    daily('2026-12-24');
    order(await (await get('/reports')).text(), 'Newest crew log', 'A &lt;b&gt;story', 'REPORT', 'Older crew logs');
    order(await (await get('/reports/2026-12-24')).text(), 'REPORT', '>Crew logs<', 'A &lt;b&gt;story');
    daily('2026-12-25');
    order(await (await get('/reports')).text(), 'REPORT', '>Crew logs<', 'A &lt;b&gt;story');

    const page = await get(`/reports/log/${ep.id.toLowerCase()}`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('content-security-policy'), REPORTS_CSP);
    const html = await page.text();
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    assert.deepEqual(scripts, [REPORTS_SIGNOUT_SCRIPT]);
    assert.ok(html.includes('&lt;script&gt;alert(1)') && !html.includes('<script>alert') && !html.includes('SECRET_SOURCE') && !html.includes(ep.sha) && !html.includes('/api/'));

    const whole = await get(`/reports/log/${ep.id}/audio`);
    assert.deepEqual([whole.status, whole.headers.get('content-type'), await whole.text()], [200, 'audio/mpeg', 'ID3-sound']);
    const part = await get(`/reports/log/${ep.id}/audio`, { Range: 'bytes=0-2' });
    assert.deepEqual([part.status, await part.text()], [206, 'ID3']);
    for (const p of ['/reports/log/T999', '/reports/log/T999/audio', '/reports/log/', '/reports/log/x', `/reports/log/${ep.id}/x`]) assert.equal((await get(p)).status, 404, p);
  } finally {
    srv.server?.closeAllConnections?.();
    await srv.close?.();
  }
});
