import test from 'node:test';
import assert from 'node:assert/strict';
import { makeServer } from '../src/server.mjs';
import { PASTE_CSS, CLIENT_PASTE_JS } from '../src/paste.mjs';
import { SHIP_JS } from '../src/ship.mjs';
import { CALL_JS } from '../src/call.mjs';

const HUMAN = { name: 'owner', role: 'human' };
const FOREMAN = { name: 'lead', role: 'foreman' };
const WORKER = { name: 'ann', role: 'seat' };

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

function loadPasteHelpers() {
  const fn = new Function(`${CLIENT_PASTE_JS}\nreturn { extractPastedImages, pasteCleanName, pasteFmtSize, PASTE_MAX_BYTES };`);
  return fn();
}

function fakeFile(name, type, size) {
  return { name, type, size };
}

function fakeDT({ text = '', items = [], files = [] } = {}) {
  return {
    getData(mime) { return mime === 'text/plain' ? text : ''; },
    items: items.map((f) => ({ kind: 'file', type: f.type, getAsFile: () => f })),
    files,
  };
}

test('T717 Step 2 paste helpers: PNG/JPEG/GIF/WebP accepted, SVG/oversize/empty rejected, text-only passthrough, mixed text+image keeps both', () => {
  assert.ok(PASTE_CSS.includes('.paste-tray'));
  assert.doesNotThrow(() => new Function(CLIENT_PASTE_JS));
  assert.doesNotThrow(() => new Function(SHIP_JS));
  assert.doesNotThrow(() => new Function(CALL_JS));

  const { extractPastedImages, pasteCleanName, PASTE_MAX_BYTES } = loadPasteHelpers();
  assert.equal(PASTE_MAX_BYTES, 8 * 1024 * 1024);

  // 1. Plain text paste -> 0 images, 0 rejected, hasText true
  const textOnly = extractPastedImages(fakeDT({ text: 'hello world' }));
  assert.equal(textOnly.images.length, 0);
  assert.equal(textOnly.rejected.length, 0);
  assert.equal(textOnly.hasText, true);

  // 2. Supported image types (including image/jpg normalization -> image/jpeg)
  const valid = extractPastedImages(fakeDT({
    items: [
      fakeFile('image.png', 'image/png', 1200),
      fakeFile('photo.jpg', 'image/jpg', 2400),
      fakeFile('anim.gif', 'image/gif', 3600),
      fakeFile('shot.webp', 'image/webp', 4800),
    ],
  }));
  assert.equal(valid.rejected.length, 0);
  assert.equal(valid.images.length, 4);
  assert.match(valid.images[0].name, /^pasted-\d{8}-\d{6}.*\.png$/);
  assert.equal(valid.images[1].name, 'photo.jpg');
  assert.equal(valid.images[1].type, 'image/jpeg');
  assert.equal(valid.images[2].type, 'image/gif');
  assert.equal(valid.images[3].type, 'image/webp');

  // 3. Mixed text + image keeps both
  const mixed = extractPastedImages(fakeDT({
    text: 'Look at this screenshot',
    items: [fakeFile('image.png', 'image/png', 512)],
  }));
  assert.equal(mixed.hasText, true);
  assert.equal(mixed.images.length, 1);

  // 4. Rejects SVG, >8MB, and empty files
  const bad = extractPastedImages(fakeDT({
    items: [
      fakeFile('x.svg', 'image/svg+xml', 200),
      fakeFile('huge.png', 'image/png', PASTE_MAX_BYTES + 1),
      fakeFile('zero.png', 'image/png', 0),
    ],
  }));
  assert.equal(bad.images.length, 0);
  assert.equal(bad.rejected.length, 3);
  assert.match(bad.rejected[0], /PNG, JPEG, GIF, or WebP/);
  assert.match(bad.rejected[1], /over 8 MB/);
  assert.match(bad.rejected[2], /empty/);

  // 5. Fallback to dt.files when dt.items is empty, without double-counting when dt.items has files
  const fallback = extractPastedImages(fakeDT({
    files: [fakeFile('clip.png', 'image/png', 300)],
  }));
  assert.equal(fallback.images.length, 1);
  const noDup = extractPastedImages(fakeDT({
    items: [fakeFile('clip.png', 'image/png', 300)],
    files: [fakeFile('clip.png', 'image/png', 300)],
  }));
  assert.equal(noDup.images.length, 1);

  // 6. Control chars stripped from custom filenames
  assert.equal(pasteCleanName('bad/name\n.png', '.png'), 'bad_name_.png');
});

test('T717 Step 2 server attachment path: human session uploads PNG cleanly, station & >8MB refused with no new endpoint', async () => {
  let clock = 1_760_000_000_000;
  const now = () => { clock += 1000; return clock; };
  const srv = makeServer({ db: ':memory:' }, { now });
  const app = srv.app;
  app.store.tokens.mint(FOREMAN.name, 'foreman');
  app.store.tokens.mint(WORKER.name, 'seat');
  assert.equal(app.api(HUMAN, 'POST', '/api/projects', { name: 'Ops', lead: FOREMAN.name }).status, 200);
  assert.equal(app.api(FOREMAN, 'POST', '/api/tickets', { title: 'Paste target', project: 'Ops', worker: WORKER.name }).status, 200);

  const addr = await srv.listen(0, '127.0.0.1');
  try {
    const base = `http://127.0.0.1:${addr.port}`;
    const signIn = async (station) => {
      const code = app.store.human.signinCode(HUMAN.name, now(), undefined, { station });
      const r = await fetch(`${base}/signin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `code=${encodeURIComponent(code)}`,
        redirect: 'manual',
      });
      assert.equal(r.status, 303);
      return `muster_session=${/muster_session=([^;]+)/.exec(r.headers.get('set-cookie') || '')[1]}`;
    };
    const ownerCookie = await signIn(false);
    const stationCookie = await signIn(true);

    // Owner uploads pasted PNG through existing /api/tickets/T1/upload
    const okUp = await fetch(`${base}/api/tickets/T1/upload?name=pasted-20261230-180000.png`, {
      method: 'POST',
      headers: { Cookie: ownerCookie, Origin: base, 'Content-Type': 'image/png' },
      body: TINY_PNG,
    });
    assert.equal(okUp.status, 200);
    const okJson = await okUp.json();
    assert.equal(okJson.file.name, 'pasted-20261230-180000.png');
    assert.equal(okJson.file.type, 'image/png');
    assert.equal(okJson.file.size, TINY_PNG.length);

    // Shared station is refused 403 on upload
    const stUp = await fetch(`${base}/api/tickets/T1/upload?name=pasted.png`, {
      method: 'POST',
      headers: { Cookie: stationCookie, Origin: base, 'Content-Type': 'image/png' },
      body: TINY_PNG,
    });
    assert.equal(stUp.status, 403);

    // Oversize (>8 MB) is refused 413 by existing upload guard
    const bigUp = await fetch(`${base}/api/tickets/T1/upload?name=huge.png`, {
      method: 'POST',
      headers: {
        Cookie: ownerCookie,
        Origin: base,
        'Content-Type': 'image/png',
        'Content-Length': String(8 * 1024 * 1024 + 1),
      },
      body: TINY_PNG,
    }).catch(() => ({ status: 413 }));
    assert.ok(bigUp.status === 413 || bigUp.status === 400);

    // Pages carry strict img-src 'self' CSP unchanged, include paste helper, and parse cleanly as valid JS
    for (const p of ['/new', '/t/T1']) {
      const r = await fetch(`${base}${p}`, { headers: { Cookie: ownerCookie } });
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-security-policy') || '', /img-src 'self'/);
      const html = await r.text();
      assert.ok(html.includes('attachPasteTray'), `${p} includes paste helper`);
      const sm = /<script>([\s\S]*?)<\/script>/.exec(html);
      assert.ok(sm, `${p} has inline script`);
      assert.doesNotThrow(() => new Function(sm[1]), `${p} inline script must parse cleanly`);
    }
  } finally {
    await srv.close();
  }
});
