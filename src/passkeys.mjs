/* passkeys.mjs: zero-dependency WebAuthn (passkey) verification for muster (T502 / T496).
 *
 * Pure Node 22 crypto: strict minimal CBOR decoder, COSE ES256 (-7) and RS256 (-257) public-key parsing,
 * authenticatorData flag & RP-ID hash checks, User Verification (UV) enforcement, and anti-clone signCount checks.
 * No npm packages, no attestation certificate chains stored, no secrets held on disk.
 */
import { createHash, createPublicKey, timingSafeEqual, verify } from 'node:crypto';

export const ALLOWED_ALGS = [-7, -257]; // ES256 (P-256), RS256 (RSA-SHA256)
const VALID_TRANSPORTS = new Set(['internal', 'hybrid', 'usb', 'nfc', 'ble', 'smart-card']);
const B64U_RE = /^[A-Za-z0-9_-]+$/;
const MAX_CBOR_DEPTH = 16;
const MAX_CBOR_ITEMS = 256;

export function toB64u(buf) {
  return Buffer.from(buf).toString('base64url');
}

export function fromB64u(str, maxBytes = 16384) {
  if (typeof str !== 'string' || !str || str.length > Math.ceil((maxBytes * 4) / 3) + 4 || !B64U_RE.test(str)) {
    throw new Error('invalid base64url field');
  }
  const buf = Buffer.from(str, 'base64url');
  if (buf.length > maxBytes) throw new Error('field too large');
  return buf;
}

function sha256Buf(data) {
  return createHash('sha256').update(data).digest();
}

function eqConst(a, b) {
  const ba = Buffer.isBuffer(a) ? a : Buffer.from(String(a), 'utf8');
  const bb = Buffer.isBuffer(b) ? b : Buffer.from(String(b), 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/* Minimal strict CBOR decoder supporting major types 0..5 and 7 (definite-length only).
 * Maps return JS Map so COSE integer keys (-1, -2, -3, 1, 3) keep their exact numeric types. */
export function decodeCborAt(buf, start = 0, depth = 0) {
  if (!Buffer.isBuffer(buf) || start < 0 || start >= buf.length) throw new Error('truncated CBOR');
  if (depth > MAX_CBOR_DEPTH) throw new Error('CBOR nesting too deep');
  const head = buf[start];
  const major = head >> 5;
  const ai = head & 0x1f;
  let off = start + 1;

  const readUint = () => {
    if (ai < 24) return ai;
    if (ai === 24) {
      if (off + 1 > buf.length) throw new Error('truncated CBOR uint8');
      return buf[off++];
    }
    if (ai === 25) {
      if (off + 2 > buf.length) throw new Error('truncated CBOR uint16');
      const v = buf.readUInt16BE(off); off += 2; return v;
    }
    if (ai === 26) {
      if (off + 4 > buf.length) throw new Error('truncated CBOR uint32');
      const v = buf.readUInt32BE(off); off += 4; return v;
    }
    if (ai === 27) {
      if (off + 8 > buf.length) throw new Error('truncated CBOR uint64');
      const v = Number(buf.readBigUInt64BE(off)); off += 8;
      if (!Number.isSafeInteger(v)) throw new Error('CBOR integer out of safe range');
      return v;
    }
    throw new Error('unsupported CBOR length encoding');
  };

  if (major === 0) return { value: readUint(), offset: off };
  if (major === 1) return { value: -1 - readUint(), offset: off };
  if (major === 2) {
    const len = readUint();
    if (len > 65536 || off + len > buf.length) throw new Error('truncated CBOR bytes');
    return { value: Buffer.from(buf.subarray(off, off + len)), offset: off + len };
  }
  if (major === 3) {
    const len = readUint();
    if (len > 65536 || off + len > buf.length) throw new Error('truncated CBOR text');
    return { value: buf.subarray(off, off + len).toString('utf8'), offset: off + len };
  }
  if (major === 4) {
    const len = readUint();
    if (len > MAX_CBOR_ITEMS) throw new Error('CBOR array too large');
    const arr = [];
    for (let i = 0; i < len; i++) {
      const item = decodeCborAt(buf, off, depth + 1);
      arr.push(item.value);
      off = item.offset;
    }
    return { value: arr, offset: off };
  }
  if (major === 5) {
    const len = readUint();
    if (len > MAX_CBOR_ITEMS) throw new Error('CBOR map too large');
    const map = new Map();
    for (let i = 0; i < len; i++) {
      const k = decodeCborAt(buf, off, depth + 1);
      const v = decodeCborAt(buf, k.offset, depth + 1);
      map.set(k.value, v.value);
      off = v.offset;
    }
    return { value: map, offset: off };
  }
  if (major === 7) {
    if (ai === 20) return { value: false, offset: off };
    if (ai === 21) return { value: true, offset: off };
    if (ai === 22) return { value: null, offset: off };
    if (ai === 23) return { value: undefined, offset: off };
    if (ai === 25) { if (off + 2 > buf.length) throw new Error('truncated CBOR float16'); return { value: 0, offset: off + 2 }; }
    if (ai === 26) { if (off + 4 > buf.length) throw new Error('truncated CBOR float32'); const v = buf.readFloatBE(off); return { value: v, offset: off + 4 }; }
    if (ai === 27) { if (off + 8 > buf.length) throw new Error('truncated CBOR float64'); const v = buf.readDoubleBE(off); return { value: v, offset: off + 8 }; }
  }
  throw new Error('unsupported CBOR major type ' + major);
}

export function decodeCbor(buf) {
  const r = decodeCborAt(buf, 0, 0);
  if (r.offset !== buf.length) throw new Error('trailing bytes after CBOR value');
  return r.value;
}

export function coseToSpki(cose) {
  if (!(cose instanceof Map)) throw new Error('COSE public key must be a CBOR map');
  const kty = cose.get(1);
  const alg = cose.get(3);
  if (kty === 2 && alg === -7) {
    const crv = cose.get(-1);
    const x = cose.get(-2);
    const y = cose.get(-3);
    if (crv !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) {
      throw new Error('invalid ES256 P-256 public key');
    }
    const keyObj = createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: toB64u(x), y: toB64u(y) },
      format: 'jwk',
    });
    return { alg: -7, publicKey: keyObj.export({ type: 'spki', format: 'der' }).toString('base64') };
  }
  if (kty === 3 && alg === -257) {
    const n = cose.get(-1);
    const e = cose.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || n.length < 256 || n.length > 1024 || e.length < 1 || e.length > 8) {
      throw new Error('invalid RS256 public key');
    }
    const keyObj = createPublicKey({
      key: { kty: 'RSA', n: toB64u(n), e: toB64u(e) },
      format: 'jwk',
    });
    return { alg: -257, publicKey: keyObj.export({ type: 'spki', format: 'der' }).toString('base64') };
  }
  throw new Error('unsupported passkey algorithm (only ES256 and RS256 are accepted)');
}

export function parseAuthenticatorData(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 37) throw new Error('authenticatorData too short');
  const rpIdHash = buf.subarray(0, 32);
  const flags = buf[32];
  const signCount = buf.readUInt32BE(33);
  const up = !!(flags & 0x01);
  const uv = !!(flags & 0x04);
  const be = !!(flags & 0x08);
  const bs = !!(flags & 0x10);
  const at = !!(flags & 0x40);
  const ed = !!(flags & 0x80);
  const out = { rpIdHash, flags, signCount, up, uv, be, bs, at, ed };
  if (at) {
    if (buf.length < 55) throw new Error('attested credential data too short');
    const aaguid = buf.subarray(37, 53).toString('hex');
    const credIdLen = buf.readUInt16BE(53);
    if (credIdLen < 1 || credIdLen > 1024 || 55 + credIdLen >= buf.length) {
      throw new Error('invalid credentialId length');
    }
    const credentialId = Buffer.from(buf.subarray(55, 55 + credIdLen));
    const decoded = decodeCborAt(buf, 55 + credIdLen, 0);
    if (!ed && decoded.offset !== buf.length) throw new Error('unexpected trailing bytes in authenticatorData');
    const spki = coseToSpki(decoded.value);
    out.aaguid = aaguid;
    out.credentialId = toB64u(credentialId);
    out.publicKey = spki.publicKey;
    out.alg = spki.alg;
  } else if (!ed && buf.length !== 37) {
    throw new Error('unexpected trailing bytes in assertion authenticatorData');
  }
  return out;
}

function checkClientData(clientDataBuf, expectedType, expectedChallenge, expectedOrigin) {
  let cd;
  try { cd = JSON.parse(clientDataBuf.toString('utf8')); } catch { return { ok: false, code: 'bad_client_data', message: 'invalid clientDataJSON' }; }
  if (!cd || typeof cd !== 'object' || Array.isArray(cd)) return { ok: false, code: 'bad_client_data', message: 'invalid clientDataJSON' };
  if (cd.type !== expectedType) return { ok: false, code: 'bad_type', message: 'wrong WebAuthn ceremony type' };
  if (typeof cd.challenge !== 'string' || !eqConst(cd.challenge, expectedChallenge)) {
    return { ok: false, code: 'bad_challenge', message: 'passkey challenge did not match' };
  }
  if (typeof cd.origin !== 'string' || cd.origin !== expectedOrigin) {
    return { ok: false, code: 'bad_origin', message: 'passkey origin did not match this address' };
  }
  if (cd.crossOrigin === true) {
    return { ok: false, code: 'cross_origin', message: 'cross-origin passkey ceremonies are refused' };
  }
  return { ok: true, clientData: cd };
}

export function sanitizeTransports(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter((t) => typeof t === 'string' && VALID_TRANSPORTS.has(t)))].slice(0, 6);
}

export function verifyRegistration({ response, expectedChallenge, expectedOrigin, expectedRpId }) {
  if (!response || typeof response !== 'object') {
    return { ok: false, code: 'bad_request', message: 'missing passkey registration response' };
  }
  let clientDataBuf; let attObjBuf;
  try {
    clientDataBuf = fromB64u(response.clientDataJSON, 4096);
    attObjBuf = fromB64u(response.attestationObject, 16384);
  } catch (err) {
    return { ok: false, code: 'bad_request', message: err.message };
  }
  const cdCheck = checkClientData(clientDataBuf, 'webauthn.create', expectedChallenge, expectedOrigin);
  if (!cdCheck.ok) return cdCheck;

  let attObj;
  try { attObj = decodeCbor(attObjBuf); } catch (err) { return { ok: false, code: 'bad_attestation', message: 'could not read attestationObject: ' + err.message }; }
  if (!(attObj instanceof Map) || !Buffer.isBuffer(attObj.get('authData'))) {
    return { ok: false, code: 'bad_attestation', message: 'attestationObject missing authData' };
  }

  let parsed;
  try { parsed = parseAuthenticatorData(attObj.get('authData')); } catch (err) {
    return { ok: false, code: 'bad_auth_data', message: err.message };
  }
  if (!eqConst(parsed.rpIdHash, sha256Buf(expectedRpId))) {
    return { ok: false, code: 'bad_rpid', message: 'passkey RP ID did not match this host' };
  }
  if (!parsed.up || !parsed.uv) {
    return { ok: false, code: 'uv_required', message: 'passkey registration requires fingerprint, face, or device PIN verification' };
  }
  if (!parsed.at || !parsed.credentialId || !parsed.publicKey) {
    return { ok: false, code: 'missing_credential', message: 'passkey response did not include a credential public key' };
  }
  return {
    ok: true,
    credentialId: parsed.credentialId,
    publicKey: parsed.publicKey,
    alg: parsed.alg,
    signCount: parsed.signCount,
    aaguid: parsed.aaguid,
    backupEligible: parsed.be,
    backupState: parsed.bs,
    transports: sanitizeTransports(response.transports),
  };
}

export function verifyAssertion({ response, credential, expectedChallenge, expectedOrigin, expectedRpId }) {
  if (!response || typeof response !== 'object') {
    return { ok: false, code: 'bad_request', message: 'missing passkey assertion response' };
  }
  if (!credential || typeof credential.publicKey !== 'string') {
    return { ok: false, code: 'no_passkey', message: 'unknown or revoked passkey' };
  }
  let clientDataBuf; let authDataBuf; let sigBuf;
  try {
    clientDataBuf = fromB64u(response.clientDataJSON, 4096);
    authDataBuf = fromB64u(response.authenticatorData, 4096);
    sigBuf = fromB64u(response.signature, 1024);
  } catch (err) {
    return { ok: false, code: 'bad_request', message: err.message };
  }
  const cdCheck = checkClientData(clientDataBuf, 'webauthn.get', expectedChallenge, expectedOrigin);
  if (!cdCheck.ok) return cdCheck;

  let parsed;
  try { parsed = parseAuthenticatorData(authDataBuf); } catch (err) {
    return { ok: false, code: 'bad_auth_data', message: err.message };
  }
  if (!eqConst(parsed.rpIdHash, sha256Buf(expectedRpId))) {
    return { ok: false, code: 'bad_rpid', message: 'passkey RP ID did not match this host' };
  }
  if (!parsed.up || !parsed.uv) {
    return { ok: false, code: 'uv_required', message: 'passkey sign-in requires fingerprint, face, or device PIN verification' };
  }

  let valid = false;
  try {
    const keyObj = createPublicKey({
      key: Buffer.from(credential.publicKey, 'base64'),
      format: 'der',
      type: 'spki',
    });
    const signedData = Buffer.concat([authDataBuf, sha256Buf(clientDataBuf)]);
    valid = verify('sha256', signedData, keyObj, sigBuf);
  } catch {
    valid = false;
  }
  if (!valid) {
    return { ok: false, code: 'bad_signature', message: 'passkey signature did not verify' };
  }
  // Per W3C WebAuthn §7.2: if either stored or new signCount is non-zero, new signCount must strictly increase.
  // Synced passkeys legitimately keep signCount === 0 on both sides.
  const prevCount = Number(credential.signCount) || 0;
  if ((prevCount > 0 || parsed.signCount > 0) && parsed.signCount <= prevCount) {
    return { ok: false, code: 'sign_count', message: 'passkey counter did not advance; remove and re-add this passkey' };
  }
  return { ok: true, signCount: parsed.signCount, backupState: parsed.bs };
}

/* Short human-readable browser/OS label derived from User-Agent, never storing raw UA strings. */
export function browserLabel(ua) {
  const s = String(ua || '');
  const browser = /Edg\//.test(s) ? 'Edge'
    : /Firefox\//.test(s) ? 'Firefox'
      : /Chrome\//.test(s) || /CriOS\//.test(s) ? 'Chrome'
        : /Safari\//.test(s) ? 'Safari'
          : 'Browser';
  const os = /Android/i.test(s) ? 'Android'
    : /iPhone/i.test(s) ? 'iPhone'
      : /iPad/i.test(s) ? 'iPad'
        : /Windows/i.test(s) ? 'Windows'
          : /Macintosh|Mac OS X/i.test(s) ? 'Mac'
            : /Linux/i.test(s) ? 'Linux'
              : '';
  return os ? `${browser} on ${os}` : browser;
}

/* Decide whether WebAuthn is allowed on this request's door, and compute the exact rpId and expectedOrigin.
 * When T501's HTTPS door is configured, passkeys are allowed on requests arriving via the door socket (and localhost
 * for tests) and refused on the plain HTTP door even after publicUrl becomes https. */
export function passkeyDoor(req, { door = null, viaDoor = false, publicUrl = '', rpIdOverride = '' } = {}) {
  const hostHeader = String(req.headers.host || '').trim().toLowerCase();
  if (!hostHeader || hostHeader.includes('/') || hostHeader.includes('@') || hostHeader.includes(' ')) {
    return { allowed: false, rpId: null, origin: null, reason: 'missing or invalid Host header' };
  }
  let parsedHost;
  try { parsedHost = new URL('http://' + hostHeader); } catch {
    return { allowed: false, rpId: null, origin: null, reason: 'invalid Host header' };
  }
  const hostname = parsedHost.hostname.toLowerCase();
  const isLocalhost = hostname === 'localhost' || hostname.endsWith('.localhost');

  if (door) {
    if (viaDoor) {
      if (hostHeader !== door.host.toLowerCase()) {
        return { allowed: false, rpId: null, origin: null, reason: 'Host header does not match the HTTPS door address' };
      }
      const doorHost = new URL(door.origin).hostname.toLowerCase();
      const rpId = typeof rpIdOverride === 'string' && rpIdOverride.trim()
        ? rpIdOverride.trim().toLowerCase()
        : doorHost;
      if (rpId !== doorHost && !doorHost.endsWith('.' + rpId)) {
        return { allowed: false, rpId: null, origin: null, reason: 'configured passkey RP ID does not match the HTTPS door host' };
      }
      return { allowed: true, rpId, origin: door.origin, isHttps: true, reason: null };
    }
    if (!isLocalhost) {
      return {
        allowed: false,
        rpId: null,
        origin: null,
        reason: `Passkeys require the HTTPS address (${door.origin}). One-time sign-in links still work here.`,
      };
    }
  }

  let pub = null;
  try { pub = publicUrl ? new URL(publicUrl) : null; } catch { pub = null; }
  const isHttps = !door && (!!(req.socket && req.socket.encrypted) || (!!pub && pub.protocol === 'https:' && hostHeader === pub.host.toLowerCase()));

  if (!isHttps && !isLocalhost) {
    return {
      allowed: false,
      rpId: null,
      origin: null,
      reason: pub && pub.protocol === 'https:'
        ? `Passkeys require the HTTPS address (${pub.origin}). One-time sign-in links still work here.`
        : 'Passkeys require HTTPS (or localhost for testing). One-time sign-in links still work here.',
    };
  }
  const origin = `${isHttps ? 'https' : 'http'}://${hostHeader}`;
  const rpId = typeof rpIdOverride === 'string' && rpIdOverride.trim()
    ? rpIdOverride.trim().toLowerCase()
    : hostname;
  // Verify rpId is either identical to hostname or a registrable parent domain (WebAuthn §5.4.1)
  if (rpId !== hostname && !hostname.endsWith('.' + rpId)) {
    return { allowed: false, rpId: null, origin: null, reason: 'configured passkey RP ID does not match this host' };
  }
  return { allowed: true, rpId, origin, isHttps, reason: null };
}
