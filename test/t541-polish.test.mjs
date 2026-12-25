import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeServer } from '../src/server.mjs';
import { RULES } from '../src/state.mjs';

function req(port, method, reqPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const raw = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const h = { ...headers };
    if (raw !== null && !h['Content-Type']) h['Content-Type'] = 'application/json';
    if (raw !== null) h['Content-Length'] = Buffer.byteLength(raw);
    const r = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    r.on('error', reject);
    if (raw !== null) r.write(raw);
    r.end();
  });
}

async function signIn(port, srv, name = 'owner1', clock = Date.now(), opts = {}) {
  const code = srv.app.store.human.signinCode(name, clock, undefined, opts);
  const r = await req(port, 'POST', '/signin', {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `code=${encodeURIComponent(code)}`,
  });
  assert.equal(r.status, 303);
  const sc = r.headers['set-cookie'];
  const cookie = (Array.isArray(sc) ? sc[0] : sc).split(';')[0];
  const rawVal = cookie.split('=')[1];
  const info = srv.app.store.human.sessionInfo(rawVal);
  return { cookie, sid: info.sid };
}

test('T541 crew-room pictures: accepts 400 KB image (above 256 KB JSON cap), rejects >512 KB, and cleans up old files on replace and delete', async () => {
  assert.equal(RULES, 16);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 't541-media-'));
  const filesDir = path.join(tmpDir, 'files');
  const srv = makeServer({ db: path.join(tmpDir, 'board.db') }, { filesDir });
  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    const seatTok = srv.app.store.tokens.mint('crew1', 'seat');
    const auth = { Authorization: `Bearer ${seatTok}` };

    // 400 KB binary JPEG (~533 KB base64 JSON, well over old 256 KB MAX_BODY cap).
    const imgA = Buffer.alloc(400 * 1024, 0x41);
    imgA[0] = 0xff; imgA[1] = 0xd8; imgA[2] = 0xff; imgA[3] = 0xe0;
    const postA = await req(port, 'POST', '/api/crew-rooms/crew1/items', {
      headers: auth,
      body: {
        kind: 'feature',
        title: 'Big picture A',
        body: 'Picture under 512 KB limit',
        media: { type: 'image/jpeg', data: imgA.toString('base64'), alt: 'Pic A' },
      },
    });
    assert.equal(postA.status, 200, `expected 200 for 400 KB image, got ${postA.status}: ${postA.text}`);
    const itemId = postA.json.item.id;
    const shaA = postA.json.item.mediaSha;
    assert.ok(srv.app.store.blobs.where(shaA), 'blob A stored');

    // Mirror a disk file in filesDir too to verify both disk and DB cleanup.
    fs.mkdirSync(filesDir, { recursive: true });
    fs.writeFileSync(path.join(filesDir, shaA), imgA);
    assert.equal(fs.existsSync(path.join(filesDir, shaA)), true);

    // Replace with picture B (300 KB): blob A and disk file A are removed cleanly!
    const imgB = Buffer.alloc(300 * 1024, 0x42);
    imgB[0] = 0xff; imgB[1] = 0xd8; imgB[2] = 0xff; imgB[3] = 0xe0;
    const putB = await req(port, 'PUT', `/api/crew-rooms/crew1/items/${itemId}`, {
      headers: auth,
      body: {
        kind: 'feature',
        title: 'Big picture B',
        body: 'Replaced picture',
        media: { type: 'image/jpeg', data: imgB.toString('base64'), alt: 'Pic B' },
      },
    });
    assert.equal(putB.status, 200);
    const shaB = putB.json.item.mediaSha;
    assert.notEqual(shaB, shaA);
    assert.equal(Boolean(srv.app.store.blobs.where(shaA)), false, 'replaced blob A removed from store');
    assert.equal(fs.existsSync(path.join(filesDir, shaA)), false, 'replaced file A removed from filesDir');
    assert.ok(srv.app.store.blobs.where(shaB), 'new blob B kept');

    // Delete item: blob B is removed cleanly!
    const delRes = await req(port, 'DELETE', `/api/crew-rooms/crew1/items/${itemId}`, { headers: auth, body: {} });
    assert.equal(delRes.status, 200);
    assert.equal(Boolean(srv.app.store.blobs.where(shaB)), false, 'deleted item blob B removed from store');

    // Shared picture referenced by two items: deleting one item keeps the blob until both are gone.
    const imgShared = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 0xff, 0xd9]);
    const sh1 = await req(port, 'POST', '/api/crew-rooms/crew1/items', {
      headers: auth,
      body: { kind: 'shelf', title: 'S1', media: { type: 'image/jpeg', data: imgShared.toString('base64') } },
    });
    const sh2 = await req(port, 'POST', '/api/crew-rooms/crew1/items', {
      headers: auth,
      body: { kind: 'shelf', title: 'S2', media: { type: 'image/jpeg', data: imgShared.toString('base64') } },
    });
    assert.equal(sh1.status, 200);
    assert.equal(sh2.status, 200);
    const sharedSha = sh1.json.item.mediaSha;
    await req(port, 'DELETE', `/api/crew-rooms/crew1/items/${sh1.json.item.id}`, { headers: auth, body: {} });
    assert.ok(srv.app.store.blobs.where(sharedSha), 'blob stays while second item still references it');
    await req(port, 'DELETE', `/api/crew-rooms/crew1/items/${sh2.json.item.id}`, { headers: auth, body: {} });
    assert.equal(Boolean(srv.app.store.blobs.where(sharedSha)), false, 'blob removed once last reference is deleted');

    // Over 512 KB still refused (413).
    const imgTooBig = Buffer.alloc(520 * 1024, 0x43);
    imgTooBig[0] = 0xff; imgTooBig[1] = 0xd8;
    const bigRes = await req(port, 'POST', '/api/crew-rooms/crew1/items', {
      headers: auth,
      body: { kind: 'feature', title: 'Too big', media: { type: 'image/jpeg', data: imgTooBig.toString('base64') } },
    });
    assert.equal(bigRes.status, 413);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('T541 duplicate screen name warning and station-page paired house screen note', async () => {
  let clock = 1798160000000;
  const srv = makeServer({ stationIdleMs: 5000, callScreen: { enabled: true } }, { now: () => clock });
  const { port } = await srv.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  try {
    const phone = await signIn(port, srv, 'owner1', clock, { station: false });
    const desk = await signIn(port, srv, 'owner1', clock, { station: true });

    // Pair a House screen named "Spare".
    const st = await req(port, 'POST', '/house/pair/start', { headers: { Origin: origin }, body: { name: 'Spare' } });
    const ap = await req(port, 'POST', `/api/house-screens/pair/${st.json.requestId}/approve`, {
      headers: { Cookie: phone.cookie, Origin: origin },
      body: { code: st.json.code, name: 'Spare', room: 'bridge' },
    });
    const spareId = ap.json.screen.id;

    // Naming Desk to "Desk" (unique) -> no warning.
    const r1 = await req(port, 'POST', `/api/screens/${desk.sid}/name`, {
      headers: { Cookie: phone.cookie, Origin: origin },
      body: { name: 'Desk' },
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.duplicateName, undefined);

    // Naming Phone to "desk" (case-insensitive duplicate of Desk) -> succeeds with duplicateName warning.
    const r2 = await req(port, 'POST', `/api/screens/${phone.sid}/name`, {
      headers: { Cookie: phone.cookie, Origin: origin },
      body: { name: 'desk' },
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.json.duplicateName, true);
    assert.match(r2.json.warning, /Another screen is already named/i);

    // Renaming House screen "Spare" to "Desk" -> succeeds with duplicateName warning.
    const r3 = await req(port, 'POST', `/api/house-screens/${spareId}/name`, {
      headers: { Cookie: phone.cookie, Origin: origin },
      body: { name: 'Desk' },
    });
    assert.equal(r3.status, 200);
    assert.equal(r3.json.duplicateName, true);
    assert.match(r3.json.warning, /Another screen is already named/i);

    // Station /ship page and /screens page carry the paired House screen note; non-station /ship does not.
    const stShip = await req(port, 'GET', '/ship', { headers: { Cookie: desk.cookie } });
    assert.equal(stShip.status, 200);
    assert.ok(stShip.text.includes('A screen others walk past should be a paired House screen instead.'));

    const ownShip = await req(port, 'GET', '/ship', { headers: { Cookie: phone.cookie } });
    assert.equal(ownShip.status, 200);
    assert.equal(ownShip.text.includes('A screen others walk past should be a paired House screen instead.'), false);

    const scrPage = await req(port, 'GET', '/screens', { headers: { Cookie: phone.cookie } });
    assert.equal(scrPage.status, 200);
    assert.ok(scrPage.text.includes('A screen others walk past should be a paired House screen instead.'));

    // JS bundles parse cleanly.
    for (const jsPath of ['/ship.js', '/house-screens.js']) {
      const jr = await req(port, 'GET', jsPath, { headers: { Cookie: phone.cookie } });
      assert.equal(jr.status, 200);
      new Function(jr.text);
    }
  } finally {
    await srv.close();
  }
});
