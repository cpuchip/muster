/* passkeys.test.mjs: tests for T502 (zero-dependency WebAuthn passkeys, step-up re-auth, ntfy alert, sessions). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { makeServer } from '../src/server.mjs';
import { RULES } from '../src/state.mjs';
import { exportBackup, verifyBackup } from '../src/backup.mjs';
import { browserLabel, decodeCbor, passkeyDoor, toB64u, verifyAssertion, verifyRegistration } from '../src/passkeys.mjs';

/* Minimal CBOR encoder for test-only synthetic WebAuthn attestation objects */
function cborUint(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b; }
  const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(n, 1); return b;
}
function encCbor(v) {
  if (typeof v === 'number') return v >= 0 ? cborUint(0, v) : cborUint(1, -1 - v);
  if (Buffer.isBuffer(v)) return Buffer.concat([cborUint(2, v.length), v]);
  if (typeof v === 'string') { const b = Buffer.from(v, 'utf8'); return Buffer.concat([cborUint(3, b.length), b]); }
  if (v instanceof Map) {
    const parts = [cborUint(5, v.size)];
    for (const [k, val] of v.entries()) { parts.push(encCbor(k), encCbor(val)); }
    return Buffer.concat(parts);
  }
  throw new Error('unsupported test cbor type');
}

function makeFakeKey(alg = -7) {
  if (alg === -7) {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    const cose = new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]);
    return { alg, privateKey, cose, credId: randomBytes(32) };
  }
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  const cose = new Map([[1, 3], [3, -257], [-1, Buffer.from(jwk.n, 'base64url')], [-2, Buffer.from(jwk.e, 'base64url')]]);
  return { alg, privateKey, cose, credId: randomBytes(32) };
}

function makeRegResponse(key, { challenge, origin, rpId, flags = 0x5d, signCount = 0, crossOrigin = false }) {
  const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin, crossOrigin }), 'utf8');
  const rpHash = createHash('sha256').update(rpId, 'utf8').digest();
  const hdr = Buffer.alloc(5);
  hdr[0] = flags;
  hdr.writeUInt32BE(signCount, 1);
  const aaguid = Buffer.alloc(16, 0);
  const idLen = Buffer.alloc(2);
  idLen.writeUInt16BE(key.credId.length, 0);
  const authData = Buffer.concat([rpHash, hdr, aaguid, idLen, key.credId, encCbor(key.cose)]);
  const attObj = encCbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
  return {
    credentialId: toB64u(key.credId),
    response: {
      clientDataJSON: toB64u(clientDataJSON),
      attestationObject: toB64u(attObj),
      transports: ['internal', 'hybrid'],
    },
  };
}

function makeAssertResponse(key, { challenge, origin, rpId, flags = 0x1d, signCount = 0, crossOrigin = false, badSig = false }) {
  const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin }), 'utf8');
  const rpHash = createHash('sha256').update(rpId, 'utf8').digest();
  const hdr = Buffer.alloc(5);
  hdr[0] = flags;
  hdr.writeUInt32BE(signCount, 1);
  const authData = Buffer.concat([rpHash, hdr]);
  const cdHash = createHash('sha256').update(clientDataJSON).digest();
  const sig = sign('sha256', Buffer.concat([authData, cdHash]), key.privateKey);
  if (badSig) sig[sig.length - 1] ^= 0xff;
  return {
    credentialId: toB64u(key.credId),
    response: {
      clientDataJSON: toB64u(clientDataJSON),
      authenticatorData: toB64u(authData),
      signature: toB64u(sig),
    },
  };
}

test('T502 crypto: verifies ES256 and RS256 passkeys and enforces UV, RP ID, origin, challenge, and signCount', () => {
  const rpId = 'board.example';
  const origin = 'https://board.example';
  for (const alg of [-7, -257]) {
    const key = makeFakeKey(alg);
    const ch = toB64u(randomBytes(32));
    const reg = makeRegResponse(key, { challenge: ch, origin, rpId, signCount: 0 });
    const vReg = verifyRegistration({ response: reg.response, expectedChallenge: ch, expectedOrigin: origin, expectedRpId: rpId });
    assert.equal(vReg.ok, true, vReg.message);
    assert.equal(vReg.alg, alg);
    assert.equal(vReg.credentialId, reg.credentialId);
    assert.equal(vReg.backupEligible, true);
    assert.equal(vReg.backupState, true);

    // Synced passkey: signCount 0 -> 0 is valid
    const ch2 = toB64u(randomBytes(32));
    const as0 = makeAssertResponse(key, { challenge: ch2, origin, rpId, signCount: 0 });
    assert.equal(verifyAssertion({ response: as0.response, credential: vReg, expectedChallenge: ch2, expectedOrigin: origin, expectedRpId: rpId }).ok, true);

    // Non-zero signCount must strictly increase
    const cred1 = { ...vReg, signCount: 5 };
    const as6 = makeAssertResponse(key, { challenge: ch2, origin, rpId, signCount: 6 });
    assert.equal(verifyAssertion({ response: as6.response, credential: cred1, expectedChallenge: ch2, expectedOrigin: origin, expectedRpId: rpId }).ok, true);
    const as5 = makeAssertResponse(key, { challenge: ch2, origin, rpId, signCount: 5 });
    const failCount = verifyAssertion({ response: as5.response, credential: cred1, expectedChallenge: ch2, expectedOrigin: origin, expectedRpId: rpId });
    assert.equal(failCount.ok, false);
    assert.equal(failCount.code, 'sign_count');

    // Bad signature, missing UV, wrong origin, crossOrigin, wrong RP ID all refused
    assert.equal(verifyAssertion({ response: makeAssertResponse(key, { challenge: ch2, origin, rpId, badSig: true }).response, credential: vReg, expectedChallenge: ch2, expectedOrigin: origin, expectedRpId: rpId }).code, 'bad_signature');
    assert.equal(verifyAssertion({ response: makeAssertResponse(key, { challenge: ch2, origin, rpId, flags: 0x01 }).response, credential: vReg, expectedChallenge: ch2, expectedOrigin: origin, expectedRpId: rpId }).code, 'uv_required');
    assert.equal(verifyAssertion({ response: makeAssertResponse(key, { challenge: ch2, origin: 'https://evil.example', rpId }).response, credential: vReg, expectedChallenge: ch2, expectedOrigin: origin, expectedRpId: rpId }).code, 'bad_origin');
    assert.equal(verifyAssertion({ response: makeAssertResponse(key, { challenge: ch2, origin, rpId, crossOrigin: true }).response, credential: vReg, expectedChallenge: ch2, expectedOrigin: origin, expectedRpId: rpId }).code, 'cross_origin');
    assert.equal(verifyAssertion({ response: makeAssertResponse(key, { challenge: ch2, origin, rpId: 'other.example' }).response, credential: vReg, expectedChallenge: ch2, expectedOrigin: origin, expectedRpId: rpId }).code, 'bad_rpid');
  }

  // Registration without UV refused
  const key = makeFakeKey(-7);
  const ch = toB64u(randomBytes(32));
  const noUv = makeRegResponse(key, { challenge: ch, origin, rpId, flags: 0x41 });
  assert.equal(verifyRegistration({ response: noUv.response, expectedChallenge: ch, expectedOrigin: origin, expectedRpId: rpId }).code, 'uv_required');

  // Trailing garbage in CBOR refused
  assert.throws(() => decodeCbor(Buffer.concat([encCbor(1), Buffer.from([0x00])])));

  // passkeyDoor rules (including T501 HTTPS door viaDoor awareness)
  assert.equal(passkeyDoor({ headers: { host: 'localhost:8150' }, socket: {} }).allowed, true);
  assert.equal(passkeyDoor({ headers: { host: 'board.example' }, socket: { encrypted: true } }).allowed, true);
  assert.equal(passkeyDoor({ headers: { host: '192.0.2.50:8150' }, socket: {} }).allowed, false);
  assert.equal(passkeyDoor({ headers: { host: 'board.example:8150' }, socket: {} }, { publicUrl: 'https://board.example' }).allowed, false);
  const t501Door = { origin: 'https://board.example', host: 'board.example' };
  const overDoor = passkeyDoor({ headers: { host: 'board.example' }, socket: {} }, { door: t501Door, viaDoor: true, publicUrl: 'http://board.example:8150' });
  assert.equal(overDoor.allowed, true);
  assert.equal(overDoor.origin, 'https://board.example');
  assert.equal(overDoor.rpId, 'board.example');
  // Plain HTTP door refused even after publicUrl becomes https, and names the HTTPS door address
  const plainWithHttpPub = passkeyDoor({ headers: { host: 'board.example:8150' }, socket: {} }, { door: t501Door, viaDoor: false, publicUrl: 'http://board.example:8150' });
  assert.equal(plainWithHttpPub.allowed, false);
  assert.match(plainWithHttpPub.reason, /https:\/\/board\.example/);
  const plainSpoofHost = passkeyDoor({ headers: { host: 'board.example' }, socket: {} }, { door: t501Door, viaDoor: false, publicUrl: 'https://board.example' });
  assert.equal(plainSpoofHost.allowed, false);
  assert.match(plainSpoofHost.reason, /https:\/\/board\.example/);
  assert.equal(passkeyDoor({ headers: { host: 'board.example' }, socket: { encrypted: true } }, { door: t501Door, viaDoor: false, publicUrl: 'https://board.example' }).allowed, false);
  assert.equal(passkeyDoor({ headers: { host: 'evil.example' }, socket: {} }, { door: t501Door, viaDoor: true, publicUrl: 'http://board.example:8150' }).allowed, false);
  assert.equal(browserLabel('Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/135.0.0.0 Mobile'), 'Chrome on Android');
});

test('T502 HTTP flow: register, ntfy alert, step-up on second passkey, discoverable login, role walls, revoke, session SSE drop', async () => {
  assert.ok(RULES >= 15);
  const clock = { t: Date.UTC(2026, 6, 1, 15, 0, 0) };
  const pages = [];
  let fakeIp = '127.0.0.1';
  const srv = makeServer(
    { db: ':memory:', ntfy: { url: 'http://ntfy.local', topic: 'alerts' } },
    {
      now: () => clock.t,
      clientIp: () => fakeIp,
      fetch: async (url, init) => {
        pages.push({ url, title: init?.headers?.Title || '', message: String(init?.body || '') });
        return { ok: true, status: 200 };
      },
      log() {},
    },
  );
  const app = srv.app;
  const seatTok = app.store.tokens.mint('ann', 'seat');
  const foreTok = app.store.tokens.mint('router', 'foreman');
  const colTok = app.store.tokens.mint('col', 'collector');
  const repTok = app.store.tokens.mint('rep', 'reporter');
  const viewTok = app.store.tokens.mint('view', 'viewer');
  const feedTok = app.store.tokens.mint('desk', 'call_feed');

  const addr = await srv.listen(0, '127.0.0.1');
  const origin = `http://localhost:${addr.port}`;
  const U = origin;

  try {
    // 1. Sign in via one-time link on localhost
    const code = app.store.human.signinCode('owner', clock.t);
    const signRes = await fetch(U + '/signin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/135.0' },
      body: 'code=' + encodeURIComponent(code),
      redirect: 'manual',
    });
    assert.equal(signRes.status, 303);
    const cookie1 = signRes.headers.get('set-cookie').split(';')[0];

    const postJson = (path, body, { cookie = '', bearer = '', orig = origin, ua = 'Mozilla/5.0 (Windows NT 10.0) Chrome/135.0' } = {}) => fetch(U + path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': ua,
        ...(orig ? { Origin: orig } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}),
      },
      body: JSON.stringify(body),
    });

    // 2. All non-human tokens are refused (403) on every passkey and session endpoint
    for (const tok of [seatTok, foreTok, colTok, repTok, viewTok, feedTok]) {
      for (const p of ['/api/passkeys/login/start', '/api/passkeys/register/start', '/api/passkeys/stepup/start', '/api/sessions/0123456789ab/revoke']) {
        const r = await postJson(p, {}, { bearer: tok, orig: '' });
        assert.equal(r.status, 403, `token must get 403 on ${p}`);
      }
      const g = await fetch(U + '/api/passkeys', { headers: { Authorization: 'Bearer ' + tok } });
      assert.equal(g.status, 403);
    }

    // 3. Register first passkey (no step-up required when 0 passkeys exist) -> fires immediate ntfy alert
    const key1 = makeFakeKey(-7);
    const rs1 = await postJson('/api/passkeys/register/start', { name: 'My Phone' }, { cookie: cookie1 });
    assert.equal(rs1.status, 200);
    const rs1j = await rs1.json();
    assert.equal(rs1j.options.rp.id, 'localhost');
    assert.equal(rs1j.options.authenticatorSelection.userVerification, 'required');
    const reg1 = makeRegResponse(key1, { challenge: rs1j.options.challenge, origin, rpId: 'localhost' });
    const rf1 = await postJson('/api/passkeys/register/finish', { attemptId: rs1j.attemptId, response: reg1.response }, { cookie: cookie1 });
    assert.equal(rf1.status, 200);
    const rf1j = await rf1.json();
    assert.equal(rf1j.passkey.name, 'My Phone');
    assert.match(rf1j.passkey.addedFrom, /Chrome on Windows \(one-time link\)/);
    assert.equal(pages.length, 1, 'ntfy alert must fire when a passkey is added');
    assert.match(pages[0].message, /My Phone/);
    assert.doesNotMatch(pages[0].message, new RegExp(reg1.credentialId));

    // 4. Adding a second passkey WITHOUT step-up is refused (403 stepup_required)
    const rs2NoStep = await postJson('/api/passkeys/register/start', { name: 'My Laptop' }, { cookie: cookie1 });
    assert.equal(rs2NoStep.status, 403);
    assert.equal((await rs2NoStep.json()).code, 'stepup_required');

    // 5. Perform step-up with key1, then register second passkey (key2, RS256); verify stepUpToken is single-use
    const suStart = await postJson('/api/passkeys/stepup/start', {}, { cookie: cookie1 });
    assert.equal(suStart.status, 200);
    const suStartJ = await suStart.json();
    const suAssert = makeAssertResponse(key1, { challenge: suStartJ.options.challenge, origin, rpId: 'localhost', signCount: 1 });
    const suFinish = await postJson('/api/passkeys/stepup/finish', { attemptId: suStartJ.attemptId, credentialId: suAssert.credentialId, response: suAssert.response }, { cookie: cookie1 });
    assert.equal(suFinish.status, 200);
    const { stepUpToken } = await suFinish.json();

    const key2 = makeFakeKey(-257);
    const rs2 = await postJson('/api/passkeys/register/start', { name: 'My Laptop', stepUpToken }, { cookie: cookie1 });
    assert.equal(rs2.status, 200);
    const rs2j = await rs2.json();
    const reg2 = makeRegResponse(key2, { challenge: rs2j.options.challenge, origin, rpId: 'localhost' });
    const rf2 = await postJson('/api/passkeys/register/finish', { attemptId: rs2j.attemptId, response: reg2.response }, { cookie: cookie1 });
    assert.equal(rf2.status, 200);
    assert.equal(pages.length, 2, 'second passkey must also fire ntfy alert');

    // Reusing consumed stepUpToken is refused
    const rs3 = await postJson('/api/passkeys/register/start', { name: 'Third', stepUpToken }, { cookie: cookie1 });
    assert.equal(rs3.status, 403);

    // 6. Signed-out discoverable login: zero credential leakage, sets new session cookie, replay refused
    const ls = await postJson('/api/passkeys/login/start', {});
    assert.equal(ls.status, 200);
    const lsj = await ls.json();
    assert.equal(lsj.options.allowCredentials, undefined, 'signed-out login/start must not leak allowCredentials');
    const loginAssert = makeAssertResponse(key2, { challenge: lsj.options.challenge, origin, rpId: 'localhost', signCount: 0 });
    const lf = await postJson('/api/passkeys/login/finish', { attemptId: lsj.attemptId, credentialId: loginAssert.credentialId, response: loginAssert.response }, { ua: 'Mozilla/5.0 (Linux; Android 15) Chrome/135.0' });
    assert.equal(lf.status, 200);
    const cookie2 = lf.headers.get('set-cookie').split(';')[0];
    assert.ok(cookie2.startsWith('muster_session='));

    // Replay of same attemptId fails
    const lfReplay = await postJson('/api/passkeys/login/finish', { attemptId: lsj.attemptId, credentialId: loginAssert.credentialId, response: loginAssert.response });
    assert.equal(lfReplay.status, 409);

    // Plain LAN client IP refused even on login/start
    fakeIp = '192.0.2.50';
    assert.equal((await postJson('/api/passkeys/login/start', {})).status, 403);
    fakeIp = '127.0.0.1';

    // Cross-origin login/start refused
    assert.equal((await postJson('/api/passkeys/login/start', {}, { orig: 'https://evil.example' })).status, 403);

    // New cookie2 works on / and /sessions
    const homeRes = await fetch(U + '/', { headers: { Cookie: cookie2 } });
    assert.equal(homeRes.status, 200);
    const sesPage = await fetch(U + '/sessions', { headers: { Cookie: cookie2 } });
    assert.equal(sesPage.status, 200);
    const sesHtml = await sesPage.text();
    assert.match(sesHtml, /My Phone/);
    assert.match(sesHtml, /My Laptop/);
    assert.match(sesHtml, /via passkey: My Laptop/);

    // 6b. The same browser signs in once more, as a shared station: a page still open under its old sign-in is cut, and comes back as one
    const page = await fetch(U + '/ship/events', { headers: { Cookie: cookie2 } });
    assert.equal(page.status, 200);
    const cut = (async () => { for await (const _ of page.body); return 'cut'; })();
    const lsS = await (await postJson('/api/passkeys/login/start', {})).json();
    const stAssert = makeAssertResponse(key2, { challenge: lsS.options.challenge, origin, rpId: 'localhost', signCount: 0 });
    const lfS = await postJson('/api/passkeys/login/finish', { attemptId: lsS.attemptId, credentialId: stAssert.credentialId, response: stAssert.response, station: true }, { cookie: cookie2 });
    assert.equal((await lfS.json()).isStation, true);
    let late;
    assert.equal(await Promise.race([cut, new Promise((r) => { late = setTimeout(r, 3000, 'still open'); })]), 'cut');
    clearTimeout(late);

    // 7. Rename and revoke passkey; removal fires ntfy alert, and revoked passkey cannot log in
    const pkId2 = (await rf2.json()).passkey.id;
    assert.equal((await postJson(`/api/passkeys/${pkId2}/rename`, { name: 'Work Laptop' }, { cookie: cookie2 })).status, 200);
    const alertsBeforeRevoke = pages.length;
    assert.equal((await postJson(`/api/passkeys/${pkId2}/revoke`, {}, { cookie: cookie2 })).status, 200);
    assert.equal(pages.length, alertsBeforeRevoke + 1, 'removing a passkey must alert via ntfy');
    assert.match(pages.at(-1).message, /Work Laptop/);

    const ls2 = await (await postJson('/api/passkeys/login/start', {})).json();
    const revAssert = makeAssertResponse(key2, { challenge: ls2.options.challenge, origin, rpId: 'localhost', signCount: 0 });
    assert.equal((await postJson('/api/passkeys/login/finish', { attemptId: ls2.attemptId, credentialId: revAssert.credentialId, response: revAssert.response })).status, 403);

    // 7b. Signed-out visitors cannot evict a signed-in human's open step-up challenge (separate challenge pools)
    const suOpen = await (await postJson('/api/passkeys/stepup/start', {}, { cookie: cookie1 })).json();
    let floodOk = 0;
    for (let i = 0; i < 70; i++) {
      fakeIp = '100.64.2.' + (i % 4);
      clock.t += 100;
      const fl = await postJson('/api/passkeys/login/start', {});
      if (fl.status === 200) floodOk += 1;
    }
    fakeIp = '127.0.0.1';
    assert.ok(floodOk >= 65, 'flood should issue >= 65 login challenges');
    const suAfterFlood = makeAssertResponse(key1, { challenge: suOpen.options.challenge, origin, rpId: 'localhost', signCount: 2 });
    const suFinishFlood = await postJson('/api/passkeys/stepup/finish', { attemptId: suOpen.attemptId, credentialId: suAfterFlood.credentialId, response: suAfterFlood.response }, { cookie: cookie1 });
    assert.equal(suFinishFlood.status, 200, 'signed-out flood must not evict signed-in step-up challenge');

    // 7c. Remove-all-then-add bypass closed: removing last passkey alerts phone, and old/passkey session cannot add a new one without a fresh one-time link (<= 15m)
    const pkId1 = rf1j.passkey.id;
    const alertsBeforeLast = pages.length;
    assert.equal((await postJson(`/api/passkeys/${pkId1}/revoke`, {}, { cookie: cookie2 })).status, 200);
    assert.equal(pages.length, alertsBeforeLast + 1, 'removing last passkey must alert via ntfy');
    assert.match(pages.at(-1).message, /My Phone/);
    // Passkey-created session cookie2 is refused even though 0 active passkeys remain
    const bypass1 = await postJson('/api/passkeys/register/start', { name: 'Attacker Key' }, { cookie: cookie2 });
    assert.equal(bypass1.status, 403);
    assert.equal((await bypass1.json()).code, 'fresh_link_required');
    // An older (> 15 min) one-time-link session cookie1 is also refused
    clock.t += 16 * 60 * 1000;
    const bypass2 = await postJson('/api/passkeys/register/start', { name: 'Stale Link Key' }, { cookie: cookie1 });
    assert.equal(bypass2.status, 403);
    assert.equal((await bypass2.json()).code, 'fresh_link_required');
    // Fresh-link window checked at register/finish too: started at 14m (200), finished at 16m (> 15m, while 5m challenge is still valid) -> 403 fresh_link_required
    const expCode = app.store.human.signinCode('owner', clock.t);
    const expSign = await fetch(U + '/signin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'Mozilla/5.0 (Linux; Android 15) Chrome/135.0' },
      body: 'code=' + encodeURIComponent(expCode),
      redirect: 'manual',
    });
    const expCookie = expSign.headers.get('set-cookie').split(';')[0];
    clock.t += 14 * 60 * 1000;
    const expStart = await postJson('/api/passkeys/register/start', { name: 'Late Finish Key' }, { cookie: expCookie });
    assert.equal(expStart.status, 200);
    const expStartJ = await expStart.json();
    const expKey = makeFakeKey(-7);
    const expReg = makeRegResponse(expKey, { challenge: expStartJ.options.challenge, origin, rpId: 'localhost' });
    clock.t += 2 * 60 * 1000; // 16 min since sign-in (> 15m), only 2 min since start (< 5m challenge TTL)
    const expFinish = await postJson('/api/passkeys/register/finish', { attemptId: expStartJ.attemptId, response: expReg.response }, { cookie: expCookie });
    assert.equal(expFinish.status, 403);
    assert.equal((await expFinish.json()).code, 'fresh_link_required');
    assert.equal(app.store.passkeys.countActive('owner'), 0);

    // A fresh one-time link (lost-phone recovery path) succeeds when finished within 15 minutes
    const recCode = app.store.human.signinCode('owner', clock.t);
    const recSign = await fetch(U + '/signin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'Mozilla/5.0 (Linux; Android 15) Chrome/135.0' },
      body: 'code=' + encodeURIComponent(recCode),
      redirect: 'manual',
    });
    const recCookie = recSign.headers.get('set-cookie').split(';')[0];
    const key3 = makeFakeKey(-7);
    const recStart = await postJson('/api/passkeys/register/start', { name: 'Replacement Phone' }, { cookie: recCookie });
    assert.equal(recStart.status, 200);
    const recStartJ = await recStart.json();
    const reg3 = makeRegResponse(key3, { challenge: recStartJ.options.challenge, origin, rpId: 'localhost' });
    const recFinish = await postJson('/api/passkeys/register/finish', { attemptId: recStartJ.attemptId, response: reg3.response }, { cookie: recCookie });
    assert.equal(recFinish.status, 200);

    // 8. Revoking session 2 immediately closes its open /events SSE stream while session 1 stays alive
    const ac = new AbortController();
    const evRes = await fetch(U + '/events', { headers: { Cookie: cookie2 }, signal: ac.signal });
    assert.equal(evRes.status, 200);
    const reader = evRes.body.getReader();
    const firstChunk = await reader.read();
    assert.equal(firstChunk.done, false);

    const listJ = await (await fetch(U + '/api/passkeys', { headers: { Cookie: cookie1 } })).json();
    const otherSes = listJ.sessions.find((s) => !s.current && s.addedFrom === 'passkey: My Laptop');
    assert.ok(otherSes, 'must list second browser session');
    assert.equal((await postJson(`/api/sessions/${otherSes.sid}/revoke`, {}, { cookie: cookie1 })).status, 200);
    const signoutChunk = await reader.read();
    assert.equal(signoutChunk.done, false, 'revoking a session emits event: signout before closing');
    assert.match(new TextDecoder().decode(signoutChunk.value), /event: signout/);
    const closedChunk = await reader.read();
    assert.equal(closedChunk.done, true, 'revoking a session must immediately close its open /events stream');
    ac.abort();

    // Session 1 still valid; one-time link still works as the way back
    assert.equal((await fetch(U + '/', { headers: { Cookie: cookie1 } })).status, 200);
    const codeBack = app.store.human.signinCode('owner', clock.t);
    const backRes = await fetch(U + '/signin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'code=' + encodeURIComponent(codeBack),
      redirect: 'manual',
    });
    assert.equal(backRes.status, 303);

    // 9. Backup never carries passkeys or sessions, matches current RULES, and verifies cleanly
    const bak = exportBackup(app.store, clock.t);
    assert.match(bak.text.split('\n')[0], new RegExp('"rules":' + RULES + '\\b'));
    assert.ok(!bak.text.includes(reg1.credentialId), 'backup must never contain passkey credential IDs');
    assert.equal(verifyBackup(bak.text).ok, true);
  } finally {
    await srv.close();
  }
});

test('T502 over T501 HTTPS door socket: add, step-up, discoverable sign-in, and __Host-muster_session cookie', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't502-door-'));
  const sock = path.join(dir, 'board.sock');
  const HTTPS = 'https://board.example';
  const HTTP = 'http://board.example:8150';
  let t = Date.UTC(2027, 1, 1, 15, 0, 0);
  const srv = makeServer(
    { db: ':memory:', publicUrl: HTTP, httpsDoor: { origin: HTTPS, socket: sock, httpOrigin: HTTP } },
    { now: () => t, clientIp: () => '100.64.0.5', canvasUrlFile: path.join(dir, 'none'), log() {} },
  );
  const a = await srv.listen(0, '127.0.0.1');
  const ask = (p, { door = true, method = 'POST', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const raw = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const h = {
      Host: door ? 'board.example' : 'board.example:8150',
      ...(method === 'POST' ? { Origin: door ? HTTPS : HTTP } : {}),
      ...(raw !== null ? { 'Content-Type': typeof body === 'string' ? 'application/x-www-form-urlencoded' : 'application/json', 'Content-Length': Buffer.byteLength(raw) } : {}),
      ...headers,
    };
    const r = http.request({ ...(door ? { socketPath: sock } : { host: '127.0.0.1', port: a.port }), path: p, method, headers: h, agent: false }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => {
        const text = Buffer.concat(parts).toString();
        let json = null; try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    r.on('error', reject);
    r.end(raw ?? undefined);
  });
  try {
    // Sign in over the HTTPS door while publicUrl is still http
    const code = srv.app.store.human.signinCode('owner', t);
    const si = await ask('/signin', { door: true, body: 'code=' + encodeURIComponent(code) });
    assert.equal(si.status, 303);
    const doorCookie = String(si.headers['set-cookie'] || '').split(';')[0];
    assert.match(doorCookie, /^__Host-muster_session=/);

    // Add first passkey over HTTPS door (allowed even though publicUrl is http)
    const k1 = makeFakeKey(-7);
    const rs1 = await ask('/api/passkeys/register/start', { door: true, headers: { Cookie: doorCookie }, body: { name: 'Door Phone' } });
    assert.equal(rs1.status, 200, rs1.text);
    assert.equal(rs1.json.options.rp.id, 'board.example');
    const reg1 = makeRegResponse(k1, { challenge: rs1.json.options.challenge, origin: HTTPS, rpId: 'board.example' });
    const rf1 = await ask('/api/passkeys/register/finish', { door: true, headers: { Cookie: doorCookie }, body: { attemptId: rs1.json.attemptId, response: reg1.response } });
    assert.equal(rf1.status, 200, rf1.text);

    // Plain HTTP door refuses passkey login/start, including when posing as the HTTPS host, and signed-out HTML hides the button
    const httpLogin = await ask('/api/passkeys/login/start', { door: false, body: {} });
    assert.equal(httpLogin.status, 400);
    const spoofLogin = await ask('/api/passkeys/login/start', { door: false, headers: { Host: 'board.example', Origin: HTTPS }, body: {} });
    assert.ok(spoofLogin.status === 400 || spoofLogin.status === 403, `expected 400/403 on spoofed plain door, got ${spoofLogin.status}`);
    const plainPage = await ask('/', { door: false, method: 'GET', headers: { Accept: 'text/html' } });
    assert.equal(plainPage.status, 401);
    assert.doesNotMatch(plainPage.text, /Sign in with fingerprint/);
    assert.match(plainPage.text, /https:\/\/board\.example/);

    // Step-up over HTTPS door + add second passkey
    const su1 = await ask('/api/passkeys/stepup/start', { door: true, headers: { Cookie: doorCookie }, body: {} });
    assert.equal(su1.status, 200);
    const suA = makeAssertResponse(k1, { challenge: su1.json.options.challenge, origin: HTTPS, rpId: 'board.example', signCount: 1 });
    const su2 = await ask('/api/passkeys/stepup/finish', { door: true, headers: { Cookie: doorCookie }, body: { attemptId: su1.json.attemptId, credentialId: suA.credentialId, response: suA.response } });
    assert.equal(su2.status, 200);
    const k2 = makeFakeKey(-7);
    const rs2 = await ask('/api/passkeys/register/start', { door: true, headers: { Cookie: doorCookie }, body: { name: 'Door Laptop', stepUpToken: su2.json.stepUpToken } });
    assert.equal(rs2.status, 200);
    const reg2 = makeRegResponse(k2, { challenge: rs2.json.options.challenge, origin: HTTPS, rpId: 'board.example' });
    assert.equal((await ask('/api/passkeys/register/finish', { door: true, headers: { Cookie: doorCookie }, body: { attemptId: rs2.json.attemptId, response: reg2.response } })).status, 200);

    // Discoverable sign-in over HTTPS door returns __Host-muster_session; Secure cookie
    const ls = await ask('/api/passkeys/login/start', { door: true, body: {} });
    assert.equal(ls.status, 200);
    const la = makeAssertResponse(k2, { challenge: ls.json.options.challenge, origin: HTTPS, rpId: 'board.example', signCount: 1 });
    const lf = await ask('/api/passkeys/login/finish', { door: true, body: { attemptId: ls.json.attemptId, credentialId: la.credentialId, response: la.response } });
    assert.equal(lf.status, 200);
    const setHdr = String(lf.headers['set-cookie'] || '');
    assert.match(setHdr, /^__Host-muster_session=[^;]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
    const pkCookie = setHdr.split(';')[0];
    assert.equal((await ask('/', { door: true, method: 'GET', headers: { Cookie: pkCookie } })).status, 200);

    // Self-revoke over HTTPS door clears __Host-muster_session with Secure
    const listR = await ask('/api/passkeys', { door: true, method: 'GET', headers: { Cookie: pkCookie } });
    const curSes = listR.json.sessions.find((s) => s.current);
    const revSelf = await ask(`/api/sessions/${curSes.sid}/revoke`, { door: true, headers: { Cookie: pkCookie }, body: {} });
    assert.equal(revSelf.status, 200);
    assert.match(String(revSelf.headers['set-cookie'] || ''), /^__Host-muster_session=; Path=\/; HttpOnly; SameSite=Strict; Max-Age=0; Secure$/);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
