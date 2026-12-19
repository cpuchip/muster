import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeServer } from '../src/server.mjs';

const PUBLIC = 'http://board.example';

function fakeCanvas(surfaces = { house: 4, lab: 2, starhold: 1 }, { fail = false } = {}) {
  const seen = [];
  const srv = createServer((req, res) => {
    seen.push(req.url);
    if (fail) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      return res.end('bad gateway');
    }
    if (req.url === '/api/surfaces') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: true, surfaces }));
    }
    if (req.url.startsWith('/s/')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><title>canvas</title>ok');
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => {
    const { port } = srv.address();
    resolve({ srv, seen, url: `http://127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` });
  }));
}

async function boot(cfg = {}, deps = {}) {
  const s = makeServer({ publicUrl: PUBLIC, ...cfg }, { log: () => {}, ...deps });
  const a = await s.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${a.port}`;
  const tok = s.app.store.tokens.mint('ann', 'seat');
  const call = (path, { method = 'GET', token, cookie, headers = {}, body, type = 'application/json' } = {}) => fetch(base + path, {
    method,
    redirect: 'manual',
    headers: {
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined ? { 'Content-Type': type } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  const code = s.app.store.human.signinCode('boss');
  const signIn = await call('/signin', { method: 'POST', body: 'code=' + encodeURIComponent(code), type: 'application/x-www-form-urlencoded' });
  assert.equal(signIn.status, 303);
  const cookie = signIn.headers.get('set-cookie').split(';')[0];
  return { s, base, tok, cookie, call };
}

test('canvas page: auth gating, nav link, unconfigured state, and invalid scheme refusal', async () => {
  const emptyHome = mkdtempSync(join(tmpdir(), 'muster-canvas-empty-'));
  const missingFile = join(emptyHome, '.muster', 'canvas-url');
  const { s, tok, cookie, call } = await boot({}, { canvasUrlFile: missingFile });
  try {
    assert.equal((await call('/canvas')).status, 401);
    assert.equal((await call('/canvas', { token: tok })).status, 403);

    const home = await call('/', { cookie });
    assert.equal(home.status, 200);
    assert.match(await home.text(), /href="\/canvas">Canvas</);
    assert.doesNotMatch(home.headers.get('content-security-policy'), /frame-src/);

    const res = await call('/canvas', { cookie });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /not configured/i);
    assert.match(html, /canvas_url/);
    assert.match(html, /~\/\.muster\/canvas-url/);
    assert.doesNotMatch(html, /<iframe/i);
    assert.doesNotMatch(res.headers.get('content-security-policy'), /frame-src/);
  } finally {
    await s.close();
    rmSync(emptyHome, { recursive: true, force: true });
  }

  // Invalid schemes (javascript:, file:) fail closed as not configured.
  for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'not-a-url']) {
    const b = await boot({ canvas_url: bad }, { canvasUrlFile: missingFile });
    try {
      const r = await b.call('/canvas', { cookie: b.cookie });
      assert.equal(r.status, 200);
      const html = await r.text();
      assert.match(html, /not configured/i, bad);
      assert.doesNotMatch(html, /<iframe/i, bad);
      assert.doesNotMatch(r.headers.get('content-security-policy'), /frame-src/, bad);
    } finally {
      await b.s.close();
    }
  }
});

test('canvas page: frames default house surface, lists /api/surfaces, switches surface, sets exact frame-src CSP, and rejects invalid surface names', async () => {
  const fc = await fakeCanvas({ lab: 2, house: 4, starhold: 1 });
  const { s, cookie, call } = await boot({ canvas_url: fc.url + '/' });
  try {
    // Signed-out request must never leak canvas_url
    const unauth = await call('/canvas');
    assert.equal(unauth.status, 401);
    assert.ok(!(await unauth.text()).includes(fc.url));

    const res = await call('/canvas', { cookie });
    assert.equal(res.status, 200);
    const csp = res.headers.get('content-security-policy');
    assert.match(csp, new RegExp(`frame-src ${fc.origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(;|$)`));
    const html = await res.text();
    assert.equal(fc.seen.filter((u) => u === '/api/surfaces').length, 1);
    // Default surface is house, embedded cleanly
    assert.match(html, new RegExp(`<iframe[^>]+src="${fc.origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/s/house\\?embed=1"`));
    assert.match(html, /<option value="house" selected>house \(4 panels\)<\/option>/);
    assert.match(html, /<option value="lab">lab \(2 panels\)<\/option>/);
    assert.match(html, /<option value="starhold">starhold \(1 panel\)<\/option>/);
    // Uses wide layout without data-n so board heartbeats never reload the live iframe
    assert.doesNotMatch(html, /<main[^>]+data-n=/);

    // Other pages keep strict CSP without frame-src
    const home = await call('/', { cookie });
    assert.doesNotMatch(home.headers.get('content-security-policy'), /frame-src/);

    // Surface switching via ?surface=lab
    const labRes = await call('/canvas?surface=lab', { cookie });
    assert.equal(labRes.status, 200);
    const labHtml = await labRes.text();
    assert.match(labHtml, new RegExp(`<iframe[^>]+src="${fc.origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/s/lab\\?embed=1"`));
    assert.match(labHtml, /<option value="lab" selected>lab \(2 panels\)<\/option>/);

    // Invalid surface names are refused with no iframe
    for (const bad of ['../api/paint', 'house?x=1', '<script>alert(1)</script>', 'UPPER']) {
      const badRes = await call('/canvas?surface=' + encodeURIComponent(bad), { cookie });
      assert.equal(badRes.status, 200);
      const badHtml = await badRes.text();
      assert.match(badHtml, /not valid/i, bad);
      assert.doesNotMatch(badHtml, /<iframe/i, bad);
      assert.ok(!badHtml.includes('<script>alert(1)</script>'), bad);
    }
  } finally {
    await s.close();
    fc.srv.close();
  }
});

test('canvas page: reads ~/.muster/canvas-url fallback, canvas_url config wins over file, and handles unreachable canvas cleanly', async () => {
  const fcFile = await fakeCanvas({ house: 3 });
  const fcCfg = await fakeCanvas({ house: 1, ops: 5 });
  const fcDown = await fakeCanvas({}, { fail: true });
  const home = mkdtempSync(join(tmpdir(), 'muster-canvas-file-'));
  mkdirSync(join(home, '.muster'));
  const urlFile = join(home, '.muster', 'canvas-url');
  writeFileSync(urlFile, fcFile.url + '/\n# comment line ignored\n');

  try {
    // 1. File fallback when config omits canvas_url
    const b1 = await boot({}, { canvasUrlFile: urlFile });
    try {
      const r1 = await b1.call('/canvas', { cookie: b1.cookie });
      assert.equal(r1.status, 200);
      const h1 = await r1.text();
      assert.match(h1, new RegExp(`src="${fcFile.origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/s/house\\?embed=1"`));
      assert.match(h1, /house \(3 panels\)/);
    } finally {
      await b1.s.close();
    }

    // 2. canvas_url in config wins over file
    const b2 = await boot({ canvas_url: fcCfg.url }, { canvasUrlFile: urlFile });
    try {
      const r2 = await b2.call('/canvas', { cookie: b2.cookie });
      assert.equal(r2.status, 200);
      const h2 = await r2.text();
      assert.match(h2, new RegExp(`src="${fcCfg.origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/s/house\\?embed=1"`));
      assert.match(h2, /ops \(5 panels\)/);
    } finally {
      await b2.s.close();
    }

    // 3. Unreachable / erroring /api/surfaces still renders page with note + fallback house option
    const b3 = await boot({ canvas_url: fcDown.url }, { canvasUrlFile: urlFile });
    try {
      const r3 = await b3.call('/canvas', { cookie: b3.cookie });
      assert.equal(r3.status, 200);
      const h3 = await r3.text();
      assert.match(h3, /could not load the surface list/i);
      assert.match(h3, /<option value="house" selected>house<\/option>/);
      assert.match(h3, new RegExp(`src="${fcDown.origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/s/house\\?embed=1"`));
    } finally {
      await b3.s.close();
    }
  } finally {
    fcFile.srv.close();
    fcCfg.srv.close();
    fcDown.srv.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('canvas page: HTTPS board + HTTP canvas warns about mixed content, omits blocked iframe, and provides direct link; HTTPS canvas still frames', async () => {
  const fc = await fakeCanvas({ house: 2, lab: 1 });
  try {
    // Board on HTTPS (publicUrl https://) + HTTP canvas -> mixed-content notice, no iframe
    const b1 = await boot({ publicUrl: 'https://board.example', canvas_url: fc.url });
    try {
      const r1 = await b1.call('/canvas?surface=lab', { cookie: b1.cookie });
      assert.equal(r1.status, 200);
      assert.doesNotMatch(r1.headers.get('content-security-policy'), /frame-src/);
      const h1 = await r1.text();
      assert.match(h1, /mixed content/i);
      assert.doesNotMatch(h1, /<iframe/i);
      assert.match(h1, new RegExp(`href="${fc.origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/s/lab"`));
      assert.match(h1, /<option value="lab" selected>lab \(1 panel\)<\/option>/);
    } finally {
      await b1.s.close();
    }

    // Board behind TLS proxy (X-Forwarded-Proto: https) + HTTP canvas -> also detects mixed content
    const b2 = await boot({ publicUrl: 'http://board.example', canvas_url: fc.url });
    try {
      const r2 = await b2.call('/canvas', { cookie: b2.cookie, headers: { 'X-Forwarded-Proto': 'https' } });
      assert.equal(r2.status, 200);
      assert.doesNotMatch(r2.headers.get('content-security-policy'), /frame-src/);
      const h2 = await r2.text();
      assert.match(h2, /mixed content/i);
      assert.doesNotMatch(h2, /<iframe/i);
    } finally {
      await b2.s.close();
    }

    // Board on HTTPS + HTTPS canvas -> frames normally with exact HTTPS frame-src
    const b3 = await boot(
      { publicUrl: 'https://board.example', canvas_url: 'https://canvas.example:8443' },
      { fetch: async () => new Response(JSON.stringify({ ok: true, surfaces: { house: 2 } }), { status: 200, headers: { 'Content-Type': 'application/json' } }) },
    );
    try {
      const r3 = await b3.call('/canvas', { cookie: b3.cookie });
      assert.equal(r3.status, 200);
      assert.match(r3.headers.get('content-security-policy'), /frame-src https:\/\/canvas\.example:8443(;|$)/);
      const h3 = await r3.text();
      assert.match(h3, /<iframe[^>]+src="https:\/\/canvas\.example:8443\/s\/house\?embed=1"/);
      assert.doesNotMatch(h3, /blocked as mixed content/i);
    } finally {
      await b3.s.close();
    }
  } finally {
    fc.srv.close();
  }
});
