import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeServer } from '../src/server.mjs';

const PUBLIC = 'http://board.example';
// 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

async function boot(cfg = {}) {
  const s = makeServer({ publicUrl: PUBLIC, ...cfg });
  const a = await s.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${a.port}`;
  const tok = {
    lead: s.app.store.tokens.mint('lead', 'foreman'),
    ann: s.app.store.tokens.mint('ann', 'seat'),
    ben: s.app.store.tokens.mint('ben', 'seat'),
    viewer: s.app.store.tokens.mint('stage-view', 'viewer'),
  };
  assert.equal(s.app.api({ name: 'boss', role: 'human' }, 'POST', '/api/projects', { name: 'alpha', lead: 'ben' }).status, 200);
  const call = (path, { method = 'GET', token, cookie, body, origin, type = 'application/json' } = {}) => fetch(base + path, {
    method, redirect: 'manual',
    headers: {
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(origin ? { Origin: origin } : {}),
      ...(body !== undefined ? { 'Content-Type': type } : {}),
    },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  const code = s.app.store.human.signinCode('boss');
  const si = await call('/signin', { method: 'POST', body: 'code=' + encodeURIComponent(code), type: 'application/x-www-form-urlencoded' });
  assert.equal(si.status, 303);
  const cookie = si.headers.get('set-cookie').split(';')[0];
  return { s, base, tok, cookie, call };
}

test('advisors page: auth walls, honest attribution (two seats, same seat, no against), plain-text XSS escaping, and decide flow', async () => {
  const { s, tok, cookie, call } = await boot();
  try {
    // 1. Open ticket T1: ann asks (no against), ben (project lead) promotes with ben's own against text
    const t1 = (await (await call('/api/tickets', { method: 'POST', token: tok.lead, body: { title: 'Two advisors <b>test</b>', project: 'alpha', worker: 'ann' } })).json()).ticket;
    assert.equal((await call(`/api/tickets/${t1.id}/claim`, { method: 'POST', token: tok.ann, body: {} })).status, 200);
    // Attach an image and a non-image file
    assert.equal((await call(`/api/tickets/${t1.id}/upload?name=diagram.png`, { method: 'POST', token: tok.ann, body: TINY_PNG, type: 'image/png' })).status, 200);
    assert.equal((await call(`/api/tickets/${t1.id}/upload?name=notes.txt`, { method: 'POST', token: tok.ann, body: 'hello', type: 'text/plain' })).status, 200);

    const ask1 = await (await call(`/api/tickets/${t1.id}/ask`, {
      method: 'POST', token: tok.ann,
      body: {
        what: 'Ship option A with <script>alert(1)</script>?',
        why: 'Because <b>fast</b> & clean.',
        options: ['Ship A', 'Keep B', 'Wait'],
        recommend: 'Ship A',
      },
    })).json();
    const a1 = ask1.ticket.approval.id;

    // While still at lead stage with NO against text: against side must stay empty!
    const preHtml = await (await call(`/advisors/${a1}`, { cookie })).text();
    assert.match(preHtml, /class="stage single-seat" id="council-stage"/);
    assert.doesNotMatch(preHtml, /id="col-against"/);
    assert.match(preHtml, /This ask is currently with ben/);

    // Now ben promotes to human writing ben's own against note -> two distinct seats (ann left, ben right)!
    assert.equal((await call(`/api/tickets/${t1.id}/promote`, {
      method: 'POST', token: tok.ben,
      body: { approval: a1, recommend: 'Ship A', against: 'Risk of <img src=x onerror=alert(2)> breakage.' },
    })).status, 200);

    // Auth walls: signed-out -> 401 (with T475 bounce, zero ask text leaked!); seat & viewer -> 403
    const unauth = await call(`/advisors/${a1}`);
    assert.equal(unauth.status, 401);
    const unauthHtml = await unauth.text();
    assert.ok(!unauthHtml.includes('Ship option A'));
    assert.ok(unauthHtml.includes(`"/advisors/${a1}?_r=1"`));
    assert.equal((await call(`/advisors/${a1}`, { token: tok.ann })).status, 403);
    assert.equal((await call(`/advisors/${a1}`, { token: tok.viewer })).status, 403);

    // /advisors index redirects signed-in human to first waiting ask
    const idx = await call('/advisors', { cookie });
    assert.equal(idx.status, 303);
    assert.equal(idx.headers.get('location'), `/advisors/${a1}`);

    // Signed-in render of two-advisor ask: both seats attributed honestly, XSS escaped, CSP self-only, image served from /api/tickets/...
    const res = await call(`/advisors/${a1}`, { cookie });
    assert.equal(res.status, 200);
    const csp = res.headers.get('content-security-policy');
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /img-src 'self'/);
    assert.match(csp, /style-src 'self' 'unsafe-inline'/);
    const html = await res.text();
    assert.match(html, /class="stage has-tabs" id="council-stage"/);
    assert.match(html, /id="col-for"[\s\S]*<strong>ann<\/strong><span>For<\/span>/);
    assert.match(html, /id="col-against"[\s\S]*<strong>ben<\/strong><span>Against<\/span>/);
    assert.match(html, /tabindex="0" role="region"[^>]*data-scroll-box/);
    assert.match(html, /data-more-mark/);
    assert.ok(!html.includes('<script>alert(1)</script>'), 'what is escaped');
    assert.ok(!html.includes('<img src=x onerror=alert(2)>'), 'against is escaped');
    assert.ok(!html.includes('<b>fast</b>'), 'why is plain text, not HTML');
    assert.match(html, /1 other file on ticket/);
    assert.match(html, /\/api\/tickets\/T1\/files\/[0-9a-f]{64}/);
    assert.ok(!html.includes('/theme/style.css'), 'no theme stylesheet link when theme_dir is unconfigured');

    // Home page card links to Advisor view
    const homeHtml = await (await call('/', { cookie })).text();
    assert.ok(homeHtml.includes(`/advisors/${a1}`));

    // 2. Open ticket T2: ann writes BOTH why and against; lead promotes WITHOUT changing against -> ann keeps both sides!
    const t2 = (await (await call('/api/tickets', { method: 'POST', token: tok.lead, body: { title: 'Single advisor test', project: 'alpha', worker: 'ann' } })).json()).ticket;
    assert.equal((await call(`/api/tickets/${t2.id}/claim`, { method: 'POST', token: tok.ann, body: {} })).status, 200);
    const ask2 = await (await call(`/api/tickets/${t2.id}/ask`, {
      method: 'POST', token: tok.ann,
      body: {
        what: 'Use neutral palette?',
        why: 'Consistent across setups.',
        against: 'Less colorful by default.',
        options: ['Option one that is longer than thirty six chars for test', 'Option two', 'Option three', 'Option four'],
        recommend: 'Option one that is longer than thirty six chars for test',
      },
    })).json();
    const a2 = ask2.ticket.approval.id;
    // ben promotes without changing against -> must NOT steal ann's against text!
    assert.equal((await call(`/api/tickets/${t2.id}/promote`, {
      method: 'POST', token: tok.ben,
      body: { approval: a2, recommend: 'Option one that is longer than thirty six chars for test' },
    })).status, 200);

    const html2 = await (await call(`/advisors/${a2}`, { cookie })).text();
    assert.match(html2, /class="stage single-seat no-pic"/);
    assert.match(html2, /<strong>ann<\/strong><span>both sides<\/span>/);
    assert.match(html2, /class="sb-panel phone-seat-bar">ann · For &amp; Against</);
    assert.doesNotMatch(html2, /<strong>ben<\/strong>/);
    assert.match(html2, /compact-phone/);
    assert.match(html2, /All answers \(4\)/);

    // 3. Same-origin human session decides A1; cross-origin cookie POST still refused; decided page shows summary + link to next ask
    assert.equal((await call(`/api/tickets/${t1.id}/decide`, { method: 'POST', cookie, origin: 'http://evil.example', body: { approval: a1, choice: 'Ship A' } })).status, 403);
    assert.equal((await call(`/api/tickets/${t1.id}/decide`, { method: 'POST', cookie, origin: PUBLIC, body: { approval: a1, choice: 'Ship A', note: 'looks good' } })).status, 200);
    const after = await (await call(`/advisors/${a1}`, { cookie })).text();
    assert.match(after, /Already decided/);
    assert.match(after, /Choice: Ship A/);
    assert.match(after, new RegExp(`/advisors/${a2}`));

    // Unknown ask -> 404
    assert.equal((await call('/advisors/A9999', { cookie })).status, 404);
    assert.equal((await call('/advisors/not-an-ask', { cookie })).status, 404);
  } finally { await s.close(); }
});

test('theme_dir: serves private style, backdrop, and seat portraits behind login only, and blocks traversal and symlink escapes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'muster-theme-'));
  const outside = mkdtempSync(join(tmpdir(), 'muster-outside-'));
  try {
    mkdirSync(join(root, 'seats'));
    writeFileSync(join(root, 'style.css'), ':root { --sb-gold: #ffaa00; }\n');
    writeFileSync(join(root, 'backdrop.png'), TINY_PNG);
    writeFileSync(join(root, 'seats', 'ann.png'), TINY_PNG);
    writeFileSync(join(outside, 'secret.png'), TINY_PNG);
    let symCreated = false;
    try {
      symlinkSync(join(outside, 'secret.png'), join(root, 'seats', 'escape.png'));
      symCreated = true;
    } catch { /* Windows without symlink privilege */ }

    const { s, tok, cookie, call } = await boot({ theme_dir: root });
    try {
      const t = (await (await call('/api/tickets', { method: 'POST', token: tok.lead, body: { title: 'Themed ask', project: 'alpha', worker: 'ann' } })).json()).ticket;
      assert.equal((await call(`/api/tickets/${t.id}/claim`, { method: 'POST', token: tok.ann, body: {} })).status, 200);
      const a = (await (await call(`/api/tickets/${t.id}/ask`, {
        method: 'POST', token: tok.ann,
        body: { what: 'Themed question?', why: 'Why.', against: 'Against.', options: ['Yes', 'No'], recommend: 'Yes' },
      })).json()).ticket.approval.id;

      // Signed-out /theme/* returns 401 with NO bounce script
      for (const p of ['/theme/style.css', '/theme/backdrop', '/theme/seats/ann']) {
        const r = await call(p);
        assert.equal(r.status, 401, p);
        assert.doesNotMatch(await r.text(), /location\.replace|http-equiv="refresh"/i, p);
      }
      assert.equal((await call('/theme/style.css', { token: tok.ann })).status, 403);

      // Signed-in serves style.css, backdrop, and ann portrait
      const css = await call('/theme/style.css', { cookie });
      assert.equal(css.status, 200);
      assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8');
      assert.match(await css.text(), /--sb-gold: #ffaa00/);

      const bg = await call('/theme/backdrop', { cookie });
      assert.equal(bg.status, 200);
      assert.equal(bg.headers.get('content-type'), 'image/png');

      const portrait = await call('/theme/seats/ann', { cookie });
      assert.equal(portrait.status, 200);
      assert.equal(portrait.headers.get('content-type'), 'image/png');

      // Missing seat & traversal attempts return 404
      for (const p of ['/theme/seats/nobody', '/theme/seats/..%2Fbackdrop', '/theme/seats/..%2Fstyle.css', '/theme/seats/%2e%2e', '/theme/seats/a/b']) {
        assert.equal((await call(p, { cookie })).status, 404, p);
      }
      if (symCreated) {
        assert.equal((await call('/theme/seats/escape', { cookie })).status, 404, 'symlink outside theme_dir refused');
      }

      // Advisors page references /theme/style.css, bg-backdrop, and /theme/seats/ann
      const page = await (await call(`/advisors/${a}`, { cookie })).text();
      assert.ok(page.includes('<link rel="stylesheet" href="/theme/style.css">'));
      assert.ok(page.includes('class="bg-backdrop"'));
      assert.ok(page.includes('src="/theme/seats/ann"'));

      // Oversized style.css (> 256 KB) is refused (404) and not linked
      writeFileSync(join(root, 'style.css'), '/*'.padEnd(260 * 1024, 'x') + '*/');
      assert.equal((await call('/theme/style.css', { cookie })).status, 404);
      const pageBig = await (await call(`/advisors/${a}`, { cookie })).text();
      assert.ok(!pageBig.includes('/theme/style.css'));
    } finally { await s.close(); }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
