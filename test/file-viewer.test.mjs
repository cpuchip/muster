import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closedHtml, makeServer } from '../src/server.mjs';
import { renderSafeMarkdown } from '../src/collection.mjs';

const PUBLIC = 'http://board.example';
const EXPECTED_FRAME_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";

async function boot(cfg = {}) {
  let clock = 1_750_000_000_000;
  const s = makeServer({ publicUrl: PUBLIC, humanRequireMeshOrHttps: false, stationIdleMs: 60_000, ...cfg }, {
    now: () => clock,
    log: () => {},
  });
  const a = await s.listen(0, '127.0.0.1');
  try {
    const base = `http://127.0.0.1:${a.port}`;
    const tok = {
      lead: s.app.store.tokens.mint('lead', 'foreman'),
      ann: s.app.store.tokens.mint('ann', 'seat'),
      ownSeat: s.app.store.tokens.mint('bob', 'seat', clock, { scope: 'own' }),
      viewer: s.app.store.tokens.mint('dash', 'viewer'),
      collector: s.app.store.tokens.mint('stats', 'collector'),
      reporter: s.app.store.tokens.mint('backup', 'reporter'),
      callFeed: s.app.store.tokens.mint('feed', 'call_feed'),
      outward: s.app.store.tokens.mint('shared-feed', 'outward'),
    };
    assert.equal(s.app.api({ name: 'owner', role: 'human' }, 'POST', '/api/projects', { name: 'alpha' }).status, 200);
    const call = (path, { method = 'GET', token, cookie, body, origin, type = 'application/json' } = {}) => fetch(base + path, {
      method,
      redirect: 'manual',
      headers: {
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(origin ? { Origin: origin } : {}),
        ...(body !== undefined ? { 'Content-Type': type } : {}),
      },
      body: body === undefined ? undefined : (Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body)),
    });
    const signIn = async (opts = {}) => {
      const code = s.app.store.human.signinCode('owner', clock, 15 * 60 * 1000, opts);
      const r = await call('/signin', { method: 'POST', body: 'code=' + encodeURIComponent(code), type: 'application/x-www-form-urlencoded' });
      assert.equal(r.status, 303);
      return r.headers.get('set-cookie').split(';')[0];
    };
    const openTicket = async (title = 'Sample card') => {
      const r = await call('/api/tickets', {
        method: 'POST',
        token: tok.lead,
        body: { title, project: 'alpha', worker: 'ann', check: { kind: 'human', mode: 'ack' } },
      });
      assert.equal(r.status, 200);
      return (await r.json()).ticket;
    };
    const attach = async (tid, name, type, raw) => {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8');
      const r = await call(`/api/tickets/${tid}/upload?name=${encodeURIComponent(name)}`, {
        method: 'POST',
        token: tok.lead,
        type,
        body: buf,
      });
      assert.equal(r.status, 200, `upload ${name} failed`);
      return (await r.json()).file;
    };
    return {
      s,
      base,
      tok,
      call,
      signIn,
      openTicket,
      attach,
      advance: (ms) => { clock += ms; },
    };
  } catch (err) {
    await s.close();
    throw err;
  }
}

test('renderSafeMarkdown: headings h1-h6, fenced code blocks, tables, and hostile markdown neutralization', () => {
  const md = [
    '# Top Title',
    '## Section Two',
    '### Third Level',
    '#### Fourth Level',
    '##### Fifth Level',
    '###### Sixth Level',
    '',
    '```html',
    '<script>alert(1)</script>',
    '<table><tr><td>not parsed</td></tr></table>',
    '```',
    '',
    '| Item | Status | Link |',
    '| --- | :---: | ---: |',
    '| Row 1 | `ok\\|good` | [Docs](https://example.com/docs) |',
    '| <script>x()</script> | <img src=x onerror=alert(1)> | [Bad](javascript:alert(1)) ![pic](https://evil.test/a.png) |',
    '',
    '---',
    '',
    'Raw <iframe src="https://evil.test/f"></iframe> and <svg onload="alert(1)"></svg>.',
  ].join('\n');

  const html = renderSafeMarkdown(md);
  assert.match(html, /<h3 class="col-md-h[^"]*">Top Title<\/h3>/);
  assert.match(html, /<h4 class="col-md-h[^"]*">Section Two<\/h4>/);
  assert.match(html, /<h[456] class="col-md-h[^"]*">Fourth Level<\/h[456]>/);
  assert.match(html, /<h[456] class="col-md-h[^"]*">Fifth Level<\/h[456]>/);
  assert.match(html, /<h[456] class="col-md-h[^"]*">Sixth Level<\/h[456]>/);
  assert.match(html, /<pre class="col-md-pre"><code>&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /<div class="col-md-table-wrap"><table class="col-md-table">/);
  assert.match(html, /<thead><tr><th>Item<\/th><th>Status<\/th><th>Link<\/th><\/tr><\/thead>/);
  assert.match(html, /<td><code>ok\|good<\/code><\/td>/);
  assert.match(html, /<a href="https:\/\/example\.com\/docs" target="_blank" rel="noreferrer noopener">Docs<\/a>/);
  assert.match(html, /<hr class="col-md-hr">/);

  // Hostile payloads must never become active HTML tags or javascript: URLs, and raw HTML stays escaped text
  assert.doesNotMatch(html, /<script\b/i);
  assert.doesNotMatch(html, /<img\b/i);
  assert.doesNotMatch(html, /<iframe\b/i);
  assert.doesNotMatch(html, /<svg\b/i);
  assert.doesNotMatch(html, /<[^>]*\son[a-z]+\s*=/i);
  assert.doesNotMatch(html, /href="javascript:/i);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /&lt;iframe src=&quot;https:\/\/evil\.test\/f&quot;&gt;&lt;\/iframe&gt;/);
});

test('markdown, text, and media attachments: viewer links, Download preserved, raw API stays attachment + sandbox, hostile MD escaped', async () => {
  const b = await boot();
  try {
    const cookie = await b.signIn();
    const t = await b.openTicket('Read attached notes');
    const hostileMd = [
      '# Briefing',
      '#### Deep heading',
      '',
      '| Col 1 | Col 2 | Col 3 | Col 4 | Col 5 |',
      '| --- | --- | --- | --- | --- |',
      '| alpha | beta | gamma | delta | superlongunbreakabletoken_1234567890_1234567890 |',
      '',
      '```js',
      'console.log("<script>x</script>");',
      '```',
      '',
      'Raw <script>alert(1)</script> and <img src="https://evil.test/x.png" onerror="alert(1)"> and [bad](javascript:alert(1)) and [good](https://example.org/ok).',
    ].join('\n');
    const mdFile = await b.attach(t.id, 'notes.md', 'text/markdown', hostileMd);
    const txtFile = await b.attach(t.id, 'log.txt', 'text/plain', 'Line 1\n<b>not bold</b>\nLine 3');
    const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex');
    const pngFile = await b.attach(t.id, 'photo.png', 'image/png', pngBytes);

    // Claim and ask on the ticket so the card also renders on '/'
    const claimR = await b.call(`/api/tickets/${t.id}/claim`, { method: 'POST', token: b.tok.ann, body: {} });
    assert.equal(claimR.status, 200);
    const askR = await b.call(`/api/tickets/${t.id}/ask`, {
      method: 'POST',
      token: b.tok.ann,
      body: { what: 'Ready to read?', options: ['Yes', 'Later'], recommend: 'Yes', against: 'Takes two minutes' },
    });
    assert.equal(askR.status, 200);
    const askId = (await askR.json()).ticket.approval.id;
    const promR = await b.call(`/api/tickets/${t.id}/promote`, {
      method: 'POST',
      token: b.tok.lead,
      body: { approval: askId, to: 'human' },
    });
    assert.equal(promR.status, 200);

    // Home page and ticket page link .md/.txt to /t/:id/files/:sha256, keep Download on /api/...?download=1, and keep pictures inline
    const home = await b.call('/', { cookie });
    assert.equal(home.status, 200);
    const homeHtml = await home.text();
    assert.doesNotMatch(home.headers.get('content-security-policy') || '', /frame-src/, 'DEFAULT_CSP must never include frame-src');
    assert.match(homeHtml, new RegExp(`href="/t/${t.id}/files/${mdFile.sha256}\\?back=`));
    assert.match(homeHtml, new RegExp(`href="/t/${t.id}/files/${txtFile.sha256}\\?back=`));
    assert.match(homeHtml, new RegExp(`href="/api/tickets/${t.id}/files/${mdFile.sha256}\\?download=1"[^>]*download`));
    assert.match(homeHtml, new RegExp(`<img src="/api/tickets/${t.id}/files/${pngFile.sha256}"`));

    // Raw file API for .md and .txt stays octet-stream + attachment + default-src 'none'; sandbox
    for (const f of [mdFile, txtFile]) {
      const raw = await b.call(`/api/tickets/${t.id}/files/${f.sha256}`, { cookie });
      assert.equal(raw.status, 200);
      assert.equal(raw.headers.get('content-type'), 'application/octet-stream');
      assert.match(raw.headers.get('content-disposition') || '', /^attachment;/);
      assert.equal(raw.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    }

    // Markdown viewer page renders laid-out safe HTML, no frame-src in CSP, Download + Back to the card
    const mdView = await b.call(`/t/${t.id}/files/${mdFile.sha256}?back=${encodeURIComponent('/#A1')}`, { cookie });
    assert.equal(mdView.status, 200);
    assert.doesNotMatch(mdView.headers.get('content-security-policy') || '', /frame-src/);
    const mdHtml = await mdView.text();
    const docMatch = /<article class="card doc-body doc-md">([\s\S]*?)<\/article>/.exec(mdHtml);
    assert.ok(docMatch, 'markdown viewer must render doc-body article');
    const docBody = docMatch[1];
    assert.match(docBody, /Briefing/);
    assert.match(docBody, /Deep heading/);
    assert.match(docBody, /<div class="col-md-table-wrap"><table class="col-md-table">/);
    assert.match(docBody, /<pre class="col-md-pre"><code>/);
    assert.match(docBody, /href="https:\/\/example\.org\/ok"/);
    assert.doesNotMatch(docBody, /<script\b/i);
    assert.doesNotMatch(docBody, /<img\b/i);
    assert.doesNotMatch(docBody, /<[^>]*\son[a-z]+\s*=/i);
    assert.doesNotMatch(docBody, /href="javascript:/i);
    assert.match(docBody, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(mdHtml, /Back to the card/);
    assert.match(mdHtml, /href="\/#A1"/);
    assert.match(mdHtml, new RegExp(`href="/api/tickets/${t.id}/files/${mdFile.sha256}\\?download=1"`));

    // Plain text viewer escapes raw HTML
    const txtView = await b.call(`/t/${t.id}/files/${txtFile.sha256}`, { cookie });
    assert.equal(txtView.status, 200);
    const txtHtml = await txtView.text();
    assert.match(txtHtml, /<pre class="doc-txt">Line 1\n&lt;b&gt;not bold&lt;\/b&gt;\nLine 3<\/pre>/);

    // Hostile ?back= parameters are ignored and fall back to /t/:id
    for (const badBack of ['https://evil.test/x', '//evil.test/x', 'javascript:alert(1)', '/api/signout', '/signin']) {
      const r = await b.call(`/t/${t.id}/files/${txtFile.sha256}?back=${encodeURIComponent(badBack)}`, { cookie });
      assert.equal(r.status, 200);
      const body = await r.text();
      assert.match(body, new RegExp(`href="/t/${t.id}"[^>]*data-viewer-back="1"`));
    }
  } finally {
    await b.s.close();
  }
});

test('closed HTML frame: strict CSP header on /frame, frame-src self only on HTML viewer, script notice, raw API stays attachment', async () => {
  const b = await boot();
  try {
    const cookie = await b.signIn();
    const t = await b.openTicket('Attached HTML report');
    const hostileHtml = [
      '<!doctype html><html><head><meta http-equiv="refresh" content="0;url=https://evil.test/r"></head>',
      '<body><h1>Report</h1><script>fetch("/api/me")</script><img src="https://evil.test/p.png" onerror="alert(1)"><iframe src="https://evil.test/nested"></iframe></body></html>',
    ].join('');
    const htmlFile = await b.attach(t.id, 'report.html', 'text/html', hostileHtml);
    const plainHtmlFile = await b.attach(t.id, 'static.htm', 'text/html', '<!doctype html><html><body><h1>Static Only</h1><p>Settings: only=1, online=yes, and javascript: explained in prose.</p></body></html>');
    const mdFile = await b.attach(t.id, 'plain.md', 'text/markdown', '# Just markdown');

    // Raw /api/.../files/... stays octet-stream + attachment + default-src 'none'; sandbox
    const raw = await b.call(`/api/tickets/${t.id}/files/${htmlFile.sha256}`, { cookie });
    assert.equal(raw.status, 200);
    assert.equal(raw.headers.get('content-type'), 'application/octet-stream');
    assert.match(raw.headers.get('content-disposition') || '', /^attachment;/);
    assert.equal(raw.headers.get('content-security-policy'), "default-src 'none'; sandbox");

    // HTML viewer page gets frame-src 'self', strict sandbox="", and calm neutral script notice when scripts exist
    const view = await b.call(`/t/${t.id}/files/${htmlFile.sha256}`, { cookie });
    assert.equal(view.status, 200);
    assert.match(view.headers.get('content-security-policy') || '', /frame-src 'self'/);
    const vHtml = await view.text();
    assert.match(vHtml, new RegExp(`<iframe[^>]*src="/t/${t.id}/files/${htmlFile.sha256}/frame"[^>]*sandbox=""`));
    assert.doesNotMatch(vHtml, /allow-scripts|allow-same-origin|allow-forms|allow-popups|allow-top-navigation/i);
    assert.match(vHtml, /<p class="doc-notice">Scripts are turned off/i);
    assert.doesNotMatch(vHtml, /class="warn doc-notice"/);

    // Static HTML without scripts gets no script notice at all (even when prose contains words like only=1),
    // while keeping the calm frame reload hint underneath the iframe.
    const plainView = await b.call(`/t/${t.id}/files/${plainHtmlFile.sha256}`, { cookie });
    assert.equal(plainView.status, 200);
    const plainBody = await plainView.text();
    assert.doesNotMatch(plainBody, /Scripts are turned off/i);
    assert.match(plainBody, /Links to other pages don't open here\. Tapped one\? <a href="\/t\/[^"]+\/files\/[^"]+">Open again<\/a>\./);

    // Direct request to /frame carries the exact closed CSP header, nosniff, and no-referrer
    const frame = await b.call(`/t/${t.id}/files/${htmlFile.sha256}/frame`, { cookie });
    assert.equal(frame.status, 200);
    assert.equal(frame.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(frame.headers.get('content-security-policy'), EXPECTED_FRAME_CSP);
    assert.equal(frame.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(frame.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(await frame.text(), closedHtml(hostileHtml));

    // Non-HTML files cannot be served from /frame
    const badFrame = await b.call(`/t/${t.id}/files/${mdFile.sha256}/frame`, { cookie });
    assert.equal(badFrame.status, 400);
  } finally {
    await b.s.close();
  }
});

test('size limit (>2 MB checked before reading), NUL bytes, and invalid UTF-8 give a plain sentence + Download', async () => {
  const b = await boot();
  try {
    const cookie = await b.signIn();
    const t = await b.openTicket('Edge files');
    const tooBigMd = Buffer.alloc(2 * 1024 * 1024 + 1, 0x61); // 2 MB + 1 byte of 'a'
    const tooBigHtml = Buffer.alloc(2 * 1024 * 1024 + 1, 0x62); // distinct sha256
    const bigFile = await b.attach(t.id, 'huge.md', 'text/markdown', tooBigMd);
    const bigHtml = await b.attach(t.id, 'huge.html', 'text/html', tooBigHtml);
    const nulFile = await b.attach(t.id, 'binary.md', 'text/markdown', Buffer.from([0x68, 0x69, 0x00, 0x62]));
    const badUtf8 = await b.attach(t.id, 'broken.txt', 'text/plain', Buffer.from([0xff, 0xfe, 0x61]));
    const badUtf8Html = await b.attach(t.id, 'broken.html', 'text/html', Buffer.from([0x3c, 0x68, 0x31, 0x3e, 0xff]));

    const rBig = await b.call(`/t/${t.id}/files/${bigFile.sha256}`, { cookie });
    assert.equal(rBig.status, 200);
    const bigBody = await rBig.text();
    assert.match(bigBody, /over 2 MB/i);
    assert.match(bigBody, /Download/);
    assert.doesNotMatch(bigBody, /<iframe\b/);

    const rBigHtml = await b.call(`/t/${t.id}/files/${bigHtml.sha256}`, { cookie });
    assert.equal(rBigHtml.status, 200);
    assert.doesNotMatch(rBigHtml.headers.get('content-security-policy') || '', /frame-src/);
    assert.match(await rBigHtml.text(), /over 2 MB/i);
    assert.equal((await b.call(`/t/${t.id}/files/${bigHtml.sha256}/frame`, { cookie })).status, 413);

    const rNul = await b.call(`/t/${t.id}/files/${nulFile.sha256}`, { cookie });
    assert.equal(rNul.status, 200);
    assert.match(await rNul.text(), /not plain text|binary/i);

    const rBad = await b.call(`/t/${t.id}/files/${badUtf8.sha256}`, { cookie });
    assert.equal(rBad.status, 200);
    assert.match(await rBad.text(), /UTF-8/i);

    const rBadHtml = await b.call(`/t/${t.id}/files/${badUtf8Html.sha256}`, { cookie });
    assert.equal(rBadHtml.status, 200);
    assert.doesNotMatch(await rBadHtml.text(), /<iframe\b/);
    assert.equal((await b.call(`/t/${t.id}/files/${badUtf8Html.sha256}/frame`, { cookie })).status, 415);
  } finally {
    await b.s.close();
  }
});

test('access parity: unauthenticated, paired house screen, locked/unlocked station, tokens, cross-ticket, and withdrawn file', async () => {
  const b = await boot();
  try {
    const ownerCookie = await b.signIn();
    const stationCookie = await b.signIn({ station: true });
    const t1 = await b.openTicket('Ticket One');
    const t2 = await b.openTicket('Ticket Two');
    const f1 = await b.attach(t1.id, 'page.html', 'text/html', '<!doctype html><html><body><p>Hello</p></body></html>');
    const f2 = await b.attach(t2.id, 'other.html', 'text/html', '<!doctype html><html><body><p>Other</p></body></html>');

    const paths = [
      `/api/tickets/${t1.id}/files/${f1.sha256}`,
      `/t/${t1.id}/files/${f1.sha256}`,
      `/t/${t1.id}/files/${f1.sha256}/frame`,
    ];

    // 1. Unauthenticated -> 401 on all three
    for (const p of paths) {
      assert.equal((await b.call(p)).status, 401, `unauth ${p}`);
    }

    // 2. Paired House screen cookie -> works on /house, 401 on all three file routes
    const houseRec = b.s.app.store.houseScreens.create({ name: 'Hall Screen', room: 'bridge', createdBy: 'owner', now: 1_750_000_000_000 });
    assert.equal(houseRec.ok, true, 'house screen paired');
    assert.ok(houseRec.token, 'house screen token minted');
    const houseCookie = `muster_house=${houseRec.token}`;
    assert.equal((await b.call('/house', { cookie: houseCookie })).status, 200, 'paired house screen opens /house');
    for (const p of paths) {
      assert.equal((await b.call(p, { cookie: houseCookie })).status, 401, `house screen ${p}`);
    }

    // 3. Non-human tokens -> 403 on viewer & /frame; restricted roles also 403 on /api and readTicketFile
    for (const tName of ['viewer', 'collector', 'reporter', 'callFeed', 'outward']) {
      for (const p of paths) {
        assert.equal((await b.call(p, { token: b.tok[tName] })).status, 403, `${tName} ${p}`);
      }
    }
    assert.equal(b.s.app.readTicketFile({ name: 'shared-feed', role: 'outward' }, t1.id, f1.sha256).status, 403, 'readTicketFile blocks outward directly');
    assert.equal(b.s.app.readTicketFile({ name: 'guest-x', role: 'guest' }, t1.id, f1.sha256).status, 403, 'readTicketFile allowlist blocks unknown role');
    assert.equal((await b.call(paths[1], { token: b.tok.ann })).status, 403, 'seat token refused on viewer page');
    assert.equal((await b.call(paths[2], { token: b.tok.ann })).status, 403, 'seat token refused on frame');
    assert.equal((await b.call(paths[0], { token: b.tok.ownSeat })).status, 404, 'own-scoped seat refused on foreign ticket file');

    // 4. Unlocked shared station -> allowed on all three (matches /api/tickets/:id/files/:sha256)
    for (const p of paths) {
      assert.equal((await b.call(p, { cookie: stationCookie })).status, 200, `unlocked station ${p}`);
    }

    // 5. Locked shared station -> 401 on all three
    b.advance(65_000);
    for (const p of paths) {
      assert.equal((await b.call(p, { cookie: stationCookie })).status, 401, `locked station ${p}`);
    }

    // 6. Cross-ticket file sha256 -> 404 on all three
    for (const p of [
      `/api/tickets/${t1.id}/files/${f2.sha256}`,
      `/t/${t1.id}/files/${f2.sha256}`,
      `/t/${t1.id}/files/${f2.sha256}/frame`,
    ]) {
      assert.equal((await b.call(p, { cookie: ownerCookie })).status, 404, `cross-ticket ${p}`);
    }

    // 7. Withdrawn/removed blob -> 404 on all three
    b.s.app.store.blobs.remove(f1.sha256);
    for (const p of paths) {
      assert.equal((await b.call(p, { cookie: ownerCookie })).status, 404, `withdrawn file ${p}`);
    }
  } finally {
    await b.s.close();
  }
});

test('renderSafeMarkdown: linear runtime on 50 KB adversarial inputs and preserves asterisks in URLs', () => {
  const cases = [
    ['table-sep-spaces', 'a|b\n' + ' '.repeat(50_000) + 'x'],
    ['links-open-brackets', '['.repeat(50_000)],
    ['images-open-brackets', '!['.repeat(25_000)],
    ['trailing-spaces', 'a' + ' '.repeat(50_000) + 'b\nc'],
    ['emphasis-stars', '*a'.repeat(25_000)],
    ['hr-dashes', '- '.repeat(25_000) + 'x'],
  ];
  for (const [name, input] of cases) {
    const t0 = performance.now();
    renderSafeMarkdown(input);
    const ms = performance.now() - t0;
    assert.ok(ms < 250, `${name} took ${ms.toFixed(1)} ms (expected linear <250 ms)`);
  }
  const linkOut = renderSafeMarkdown('[check **bold**](https://example.com/a*b*c/d**e**) and *note*');
  assert.match(linkOut, /href="https:\/\/example\.com\/a\*b\*c\/d\*\*e\*\*"/);
  assert.match(linkOut, /<strong>bold<\/strong><\/a>/);
  assert.match(linkOut, /<em>note<\/em>/);
});

test('disk-backed store: >2 MB markdown file is rejected cleanly without loading bytes into the viewer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-viewer-disk-'));
  const b = await boot({ dbPath: join(dir, 'board.sqlite'), filesDir: join(dir, 'files') });
  try {
    const ownerCookie = await b.signIn();
    const t = await b.openTicket('Disk size guard');
    const big = await b.attach(t.id, 'large.md', 'text/markdown', Buffer.alloc(2 * 1024 * 1024 + 64, 0x61));
    const r = await b.call(`/t/${t.id}/files/${big.sha256}`, { cookie: ownerCookie });
    assert.equal(r.status, 200);
    const body = await r.text();
    assert.match(body, /over 2 MB/i);
    assert.ok(body.includes(`/api/tickets/${t.id}/files/${big.sha256}`));
  } finally {
    await b.s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('markdown DoS guards: oversized table, unclosed 200 KB links/images, and >512 KB plain-text fallback', async () => {
  const b = await boot();
  try {
    const cookie = await b.signIn();
    const t = await b.openTicket('DoS guard checks');

    // 1. 2,000-column header with 6,000 rows of "|" (~24 KB) -> whole page < 1 s and < 5 MB, shown as code block
    const wideHeader = Array.from({ length: 2000 }, (_, i) => `c${i}`).join('|');
    const wideSep = Array.from({ length: 2000 }, () => '---').join('|');
    const wideRows = Array.from({ length: 6000 }, () => '|').join('\n');
    const wideTableMd = `${wideHeader}\n${wideSep}\n${wideRows}\n`;
    const fTable = await b.attach(t.id, 'wide-table.md', 'text/markdown', wideTableMd);

    // 2. 200 KB unclosed link & image storms -> whole page < 1 s and < 5 MB
    const linkStormMd = '[a](http://b'.repeat(Math.ceil(200_000 / 12));
    const imgStormMd = '![a](b'.repeat(Math.ceil(200_000 / 6));
    const fLinks = await b.attach(t.id, 'links.md', 'text/markdown', linkStormMd);
    const fImgs = await b.attach(t.id, 'imgs.md', 'text/markdown', imgStormMd);

    // 3. >512 KB (<= 2 MB) Markdown -> falls back to plain text with one calm neutral notice
    const bigMd = '# Large Heading\n\n' + 'Plain paragraph line with words.\n'.repeat(18_000);
    assert.ok(Buffer.byteLength(bigMd, 'utf8') > 512 * 1024 && Buffer.byteLength(bigMd, 'utf8') < 2 * 1024 * 1024);
    const fBigMd = await b.attach(t.id, 'big.md', 'text/markdown', bigMd);

    for (const [label, f, expectPre] of [
      ['wide-table', fTable, true],
      ['link-storm', fLinks, false],
      ['img-storm', fImgs, false],
    ]) {
      const t0 = performance.now();
      const r = await b.call(`/t/${t.id}/files/${f.sha256}`, { cookie });
      const html = await r.text();
      const ms = performance.now() - t0;
      assert.equal(r.status, 200, label);
      assert.ok(ms < 1000, `${label} took ${ms.toFixed(0)} ms (expected < 1000 ms)`);
      assert.ok(Buffer.byteLength(html, 'utf8') < 5 * 1024 * 1024, `${label} page too large: ${Buffer.byteLength(html, 'utf8')} B`);
      if (expectPre) {
        assert.match(html, /<pre class="col-md-pre"><code>/);
        assert.doesNotMatch(html, /<table class="col-md-table">/);
      }
    }

    const t0 = performance.now();
    const bigR = await b.call(`/t/${t.id}/files/${fBigMd.sha256}`, { cookie });
    const bigHtml = await bigR.text();
    const bigMs = performance.now() - t0;
    assert.equal(bigR.status, 200);
    assert.ok(bigMs < 1000, `big.md took ${bigMs.toFixed(0)} ms`);
    assert.match(bigHtml, /<p class="doc-notice">[^<]*512 KB/i);
    assert.match(bigHtml, /<pre class="doc-txt">/);
    assert.doesNotMatch(bigHtml, /class="card doc-body doc-md"/);

    // 4. Table under 50 columns but over 20,000 cells (25 cols x 900 rows) falls back to code block;
    //    short body rows are padded only to the longest real body row, not inflated to a wider header.
    const tallHeader = Array.from({ length: 25 }, (_, i) => `h${i}`).join('|');
    const tallSep = Array.from({ length: 25 }, () => '---').join('|');
    const tallRow = Array.from({ length: 25 }, (_, i) => `${i}`).join('|');
    const tallOut = renderSafeMarkdown(`${tallHeader}\n${tallSep}\n${Array.from({ length: 900 }, () => tallRow).join('\n')}`);
    assert.match(tallOut, /^<pre class="col-md-pre"><code>/);
    assert.doesNotMatch(tallOut, /<table/);

    const shortBodyOut = renderSafeMarkdown('a|b|c|d|e\n---|---|---|---|---\nx|y\nz|');
    assert.match(shortBodyOut, /<tbody><tr><td>x<\/td><td>y<\/td><\/tr><tr><td>z<\/td><td><\/td><\/tr><\/tbody>/);

    // 5. File-wide cell cap across many tables in one file + linear htmlUsesScripts on "<a href=" + blanks
    const oneBlock = [
      Array.from({ length: 50 }, (_, i) => `c${i}`).join('|'),
      Array.from({ length: 50 }, () => '---').join('|'),
      Array.from({ length: 50 }, (_, i) => `v${i}`).join('|'),
      ...Array.from({ length: 395 }, () => '|'),
    ].join('\n');
    const manyTablesMd = Array.from({ length: 10 }, () => oneBlock).join('\n\n');
    const fMany = await b.attach(t.id, 'many-tables.md', 'text/markdown', manyTablesMd);
    const mt0 = performance.now();
    const mRes = await b.call(`/t/${t.id}/files/${fMany.sha256}`, { cookie });
    const mHtml = await mRes.text();
    const mMs = performance.now() - mt0;
    assert.equal(mRes.status, 200);
    assert.ok(mMs < 1000, `many-tables took ${mMs.toFixed(0)} ms`);
    assert.ok(Buffer.byteLength(mHtml, 'utf8') < 5 * 1024 * 1024, `many-tables too large: ${Buffer.byteLength(mHtml, 'utf8')} B`);
    assert.match(mHtml, /<pre class="col-md-pre"><code>/);

    const blankHrefHtml = '<!doctype html><html><body><a href=' + ' '.repeat(100_000) + 'x>link</a></body></html>';
    const fBlankHref = await b.attach(t.id, 'blanks.html', 'text/html', blankHrefHtml);
    const bt0 = performance.now();
    const bRes = await b.call(`/t/${t.id}/files/${fBlankHref.sha256}`, { cookie });
    const bHtml = await bRes.text();
    const bMs = performance.now() - bt0;
    assert.equal(bRes.status, 200);
    assert.ok(bMs < 1000, `blank-href html took ${bMs.toFixed(0)} ms`);
    assert.doesNotMatch(bHtml, /Scripts are turned off/i);
  } finally {
    await b.s.close();
  }
});

test('closed HTML: head links, frames and embeds are taken out by name, everything else stays as written', async () => {
  const gone = ['<link rel=prerender href=https://example.com/a>', '<LINK\nREL="stylesheet" href="https://example.com/b">', '<link/rel=next href=https://example.com/c>',
    '<iframe src=https://example.com/d></iframe>', '<IFRAME\tsrcdoc="<link rel=prerender href=https://example.com/e>"></IFRAME>', '<frameset><frame src=https://example.com/f></frameset>',
    '<object data=https://example.com/g></object>', '<embed src=https://example.com/h>', '<noscript><link rel=prerender href=https://example.com/i></noscript>'];
  for (const g of gone) assert.doesNotMatch(closedHtml(g), /<\/?(?:link|iframe|frame|frameset|object|embed)[\s/>]/i, g);
  const kept = '<style>a > b{color:red}</style><h1>Linked \u00e4\u00f6</h1><link-card>x</link-card><p>5 < 6 <a href="https://example.com">out</a></p>';
  assert.equal(closedHtml(kept), kept);
  const b = await boot();
  try {
    const cookie = await b.signIn();
    const t = await b.openTicket();
    const f = await b.attach(t.id, 'page.html', 'text/html', `<p>\u00e4</p>${gone.join('')}`);
    const r = await b.call(`/t/${t.id}/files/${f.sha256}/frame`, { cookie });
    const body = Buffer.from(await r.arrayBuffer());
    assert.equal(Number(r.headers.get('content-length')), body.length);
    assert.equal(r.headers.get('x-dns-prefetch-control'), 'off');
    assert.doesNotMatch(body.toString('utf8'), /<\/?(?:link|iframe|frame|frameset|object|embed)[\s/>]/i);
    const raw = await b.call(`/api/tickets/${t.id}/files/${f.sha256}?download=1`, { cookie });
    assert.match(await raw.text(), /<iframe src=https/, 'the download stays as it was attached');
  } finally { await b.s.close(); }
});

test('renderSafeMarkdown: control marks in the text never become part of a link', () => {
  const html = renderSafeMarkdown('[a](https://example.com/\u0000S1\u0000) [b](https://example.com/title=x//)');
  assert.doesNotMatch(html, /href="[^"]*<a/);
  assert.equal((html.match(/<a /g) || []).length, 2);
});
