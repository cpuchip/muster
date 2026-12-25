import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { makeServer } from '../src/server.mjs';
import { toB64u } from '../src/passkeys.mjs';

const HTTPS = 'https://board.example';
const HTTP = 'http://board.example:8150';
const CERT = `-----BEGIN CERTIFICATE-----
MIIBoDCCAUWgAwIBAgIUENYITmGS0tThEXLk8pCBzH78sfYwCgYIKoZIzj0EAwIw
GDEWMBQGA1UEAwwNYm9hcmQuZXhhbXBsZTAeFw0yNzAxMDEwMDAwMDBaFw0yNzA0
MDEwMDAwMDBaMBgxFjAUBgNVBAMMDWJvYXJkLmV4YW1wbGUwWTATBgcqhkjOPQIB
BggqhkjOPQMBBwNCAARSCm1X1lNvEPcJoq8oZ62/Lm7fzKbO44SnhAdDiGe5go54
oNRtzNoOfxhHPqyZoaKiV18Vf/ragBOgIGDO/J2Fo20wazAdBgNVHQ4EFgQUT4R9
SA4rCkbovj2f2m/Zhi5uiYIwHwYDVR0jBBgwFoAUT4R9SA4rCkbovj2f2m/Zhi5u
iYIwDwYDVR0TAQH/BAUwAwEB/zAYBgNVHREEETAPgg1ib2FyZC5leGFtcGxlMAoG
CCqGSM49BAMCA0kAMEYCIQDXoXW8Lnf/wwQX49PKXSceIc0MBvL2eCFGr4OjucI/
iQIhAIu4scPKirs2YiO4EyrDMKp3TImLu5HAVF3n0p690KGr
-----END CERTIFICATE-----
`;

function makeEs256Key() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const credId = crypto.randomBytes(16);
  return { credentialId: toB64u(credId), publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), privateKey };
}
function makeAssert(key, { challenge, origin, rpId, signCount = 1 }) {
  const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false }));
  const rpHash = crypto.createHash('sha256').update(rpId).digest();
  const flags = Buffer.from([0x05]);
  const cnt = Buffer.alloc(4); cnt.writeUInt32BE(signCount, 0);
  const authData = Buffer.concat([rpHash, flags, cnt]);
  const cHash = crypto.createHash('sha256').update(clientDataJSON).digest();
  const sig = crypto.sign('sha256', Buffer.concat([authData, cHash]), key.privateKey);
  return {
    credentialId: key.credentialId,
    response: {
      clientDataJSON: toB64u(clientDataJSON),
      authenticatorData: toB64u(authData),
      signature: toB64u(sig),
    },
  };
}

function reqHttp(port, method, reqPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const raw = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const h = { ...headers };
    if (raw !== null && !h['Content-Type']) h['Content-Type'] = 'application/json';
    if (raw !== null) h['Content-Length'] = Buffer.byteLength(raw);
    const r = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers: h, agent: false }, (res) => {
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

test('shared station across both session cookie names stays a station on /signin and passkey sign-in (open and locked)', async () => {
  let clock = Date.parse('2027-01-10T00:00:00Z');
  const srv = makeServer({ stationIdleMs: 5000 }, { now: () => clock });
  const { port } = await srv.listen(0, '127.0.0.1');
  const origin = `http://localhost:${port}`;
  try {
    const store = srv.app.store;
    // Register a passkey directly in store for owner1 (so we can test passkey login with either cookie present).
    store.human.signinCode('owner1', clock); // ensures owner1 is in humans list
    const key = makeEs256Key();
    store.passkeys.add({
      human: 'owner1',
      name: 'Owner Key',
      credentialId: key.credentialId,
      publicKey: key.publicKey,
      alg: -7,
      signCount: 0,
      transports: ['internal'],
      backupEligible: false,
      backupState: false,
      addedFrom: 'test',
      addedAt: clock,
    });

    // 1. Live station cookie under __Host-muster_session -> /signin on http stays a station and signs out the old station.
    const st1 = store.human.createSession('owner1', clock, undefined, { station: true });
    const ordinaryCode1 = store.human.signinCode('owner1', clock, undefined, { station: false });
    const r1 = await reqHttp(port, 'POST', '/signin', {
      headers: {
        Host: `localhost:${port}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: `__Host-muster_session=${st1.session}`,
      },
      body: `code=${encodeURIComponent(ordinaryCode1)}`,
    });
    assert.equal(r1.status, 303);
    assert.equal(r1.headers.location, '/ship');
    const newSes1 = String(r1.headers['set-cookie']).split(';')[0].split('=').slice(1).join('=');
    assert.equal(store.human.sessionInfo(newSes1)?.isStation, true);
    assert.equal(store.human.sessionInfo(st1.session), null, 'old station session must be signed out');

    // 2. Locked station cookie under __Host-muster_session -> passkey login stays a station and signs out the old station.
    const st2 = store.human.createSession('owner1', clock, undefined, { station: true });
    clock += 10_000;
    store.human.lockIdleStations(clock, 5000);
    assert.ok(store.human.sessionInfo(st2.session)?.lockedAt != null);

    const ls = await reqHttp(port, 'POST', '/api/passkeys/login/start', {
      headers: { Host: `localhost:${port}`, Origin: origin, Cookie: `__Host-muster_session=${st2.session}` },
      body: {},
    });
    assert.equal(ls.status, 200);
    const asrt = makeAssert(key, { challenge: ls.json.options.challenge, origin, rpId: 'localhost', signCount: 1 });
    const lf = await reqHttp(port, 'POST', '/api/passkeys/login/finish', {
      headers: { Host: `localhost:${port}`, Origin: origin, Cookie: `__Host-muster_session=${st2.session}` },
      body: { attemptId: ls.json.attemptId, credentialId: asrt.credentialId, response: asrt.response },
    });
    assert.equal(lf.status, 200);
    assert.equal(lf.json.isStation, true);
    const newSes2 = String(lf.headers['set-cookie']).split(';')[0].split('=').slice(1).join('=');
    assert.equal(store.human.sessionInfo(newSes2)?.isStation, true);
    assert.equal(store.human.sessionInfo(st2.session), null, 'old locked station session must be signed out');
  } finally {
    await srv.close();
  }
});

test('shared station on http door stays a station on https door (/signin and passkey login)', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'door-st-'));
  const sock = path.join(dir, 'b.sock');
  const certFile = path.join(dir, 'cert.pem');
  fs.writeFileSync(certFile, CERT);
  let clock = Date.parse('2027-01-10T00:00:00Z');
  const srv = makeServer(
    { publicUrl: HTTP, stationIdleMs: 5000, httpsDoor: { origin: HTTPS, socket: sock, certFile } },
    { now: () => clock, clientIp: () => '100.64.0.9', canvasUrlFile: path.join(dir, 'none') },
  );
  const { port } = await srv.listen(0, '127.0.0.1');
  const ask = (p, { door = true, method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const raw = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const h = { Host: door ? 'board.example' : 'board.example:8150', ...(raw !== null && !headers['Content-Type'] ? { 'Content-Type': 'application/json' } : {}), ...(raw !== null ? { 'Content-Length': Buffer.byteLength(raw) } : {}), ...headers };
    const r = http.request({ ...(door ? { socketPath: sock } : { host: '127.0.0.1', port }), path: p, method, headers: h, agent: false }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    r.on('error', reject);
    if (raw !== null) r.write(raw);
    r.end();
  });
  try {
    const store = srv.app.store;
    const form = { 'Content-Type': 'application/x-www-form-urlencoded' };

    // 1. Station on HTTP -> ordinary code on HTTPS stays a station and signs out the HTTP station.
    const stCode = store.human.signinCode('boss', clock, undefined, { station: true });
    const rHttp = await ask('/signin', { door: false, method: 'POST', headers: form, body: 'code=' + encodeURIComponent(stCode) });
    assert.equal(rHttp.status, 303);
    const httpCookie = String(rHttp.headers['set-cookie']).split(';')[0];
    const httpVal = httpCookie.split('=').slice(1).join('=');
    assert.equal(store.human.sessionInfo(httpVal)?.isStation, true);

    const ordCode = store.human.signinCode('boss', clock, undefined, { station: false });
    const rHttps = await ask('/signin', { door: true, method: 'POST', headers: { ...form, Cookie: httpCookie }, body: 'code=' + encodeURIComponent(ordCode) });
    assert.equal(rHttps.status, 303);
    assert.equal(rHttps.headers.location, '/ship');
    const httpsCookie = String(rHttps.headers['set-cookie']).split(';')[0];
    const httpsVal = httpsCookie.split('=').slice(1).join('=');
    assert.equal(httpsCookie.startsWith('__Host-muster_session='), true);
    assert.equal(store.human.sessionInfo(httpsVal)?.isStation, true);
    assert.equal(store.human.sessionInfo(httpVal), null, 'old http station must be signed out');

    // 2. Station on HTTP (locked) -> passkey sign-in on HTTPS stays a station and signs out the HTTP station.
    const key = makeEs256Key();
    store.passkeys.add({
      human: 'boss',
      name: 'Desk Key',
      credentialId: key.credentialId,
      publicKey: key.publicKey,
      alg: -7,
      signCount: 0,
      transports: ['internal'],
      backupEligible: false,
      backupState: false,
      addedFrom: 'test',
      addedAt: clock,
    });
    const st2Code = store.human.signinCode('boss', clock, undefined, { station: true });
    const rHttp2 = await ask('/signin', { door: false, method: 'POST', headers: form, body: 'code=' + encodeURIComponent(st2Code) });
    const httpCookie2 = String(rHttp2.headers['set-cookie']).split(';')[0];
    const httpVal2 = httpCookie2.split('=').slice(1).join('=');
    clock += 10_000;
    store.human.lockIdleStations(clock, 5000);

    const ls = await ask('/api/passkeys/login/start', { door: true, method: 'POST', headers: { Origin: HTTPS, Cookie: httpCookie2 }, body: {} });
    assert.equal(ls.status, 200);
    const asrt = makeAssert(key, { challenge: ls.json.options.challenge, origin: HTTPS, rpId: 'board.example', signCount: 1 });
    const lf = await ask('/api/passkeys/login/finish', {
      door: true,
      method: 'POST',
      headers: { Origin: HTTPS, Cookie: httpCookie2 },
      body: { attemptId: ls.json.attemptId, credentialId: asrt.credentialId, response: asrt.response },
    });
    assert.equal(lf.status, 200);
    assert.equal(lf.json.isStation, true);
    const httpsCookie2 = String(lf.headers['set-cookie']).split(';')[0];
    const httpsVal2 = httpsCookie2.split('=').slice(1).join('=');
    assert.equal(store.human.sessionInfo(httpsVal2)?.isStation, true);
    assert.equal(store.human.sessionInfo(httpVal2), null, 'old locked http station must be signed out');
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
