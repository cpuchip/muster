/* claude-auth.mjs: pure validation and view helpers for box Claude sign-in expiry & renewal.
 *
 * Only box names, booleans, and timestamps are ever stored or modeled here.
 * Authorize URLs, OAuth codes, helper bearer tokens, and Claude credential tokens never enter this module's storage model.
 */

export const BOX_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const CODE_RE = /^[^\s\x00-\x1f\x7f]{8,512}$/;
export const AUTHORIZE_ORIGIN = 'https://claude.ai';
export const AUTHORIZE_PATH = '/oauth/authorize';
export const DEFAULT_WARN_DAYS = 7;
export const DEFAULT_ATTEMPT_TTL_MS = 5 * 60 * 1000;
export const RECENT_RENEW_MS = 24 * 60 * 60 * 1000;

const DAY = 24 * 60 * 60 * 1000;
const MIN = 60 * 1000;
const ALLOWED_POST_KEYS = new Set(['box', 'loggedIn', 'expiresAt', 'checkedAt']);

export function normalizeIp(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim().replace(/^\[|\]$/g, '');
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  if (/^::ffff:/i.test(s)) s = s.slice(7);
  return s;
}

function parseIpv4(raw) {
  const s = normalizeIp(raw);
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  const out = [];
  for (const p of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    out.push(n);
  }
  return out;
}

export function isLoopbackIp(raw) {
  const s = normalizeIp(raw).toLowerCase();
  if (s === '::1' || s === '0:0:0:0:0:0:0:1') return true;
  const v4 = parseIpv4(s);
  return !!v4 && v4[0] === 127;
}

/* RFC 6598 CGNAT 100.64.0.0/10: WireGuard mesh addresses (NetBird / Tailscale). */
export function isMeshIp(raw) {
  const v4 = parseIpv4(raw);
  return !!v4 && v4[0] === 100 && v4[1] >= 64 && v4[1] <= 127;
}

function isPrivateLanIp(raw) {
  const v4 = parseIpv4(raw);
  if (!v4) return false;
  if (v4[0] === 10) return true;
  if (v4[0] === 172 && v4[1] >= 16 && v4[1] <= 31) return true;
  if (v4[0] === 192 && v4[1] === 168) return true;
  return false;
}

export function isEncryptedOrMeshIp(raw) {
  return isLoopbackIp(raw) || isMeshIp(raw);
}

/* Refuses wildcard binds (0.0.0.0, ::) and non-mesh addresses unless allowLan explicitly permits RFC1918. */
export function isAllowedHelperBind(raw, allowLan = false) {
  const s = normalizeIp(raw).toLowerCase();
  if (!s || s === '0.0.0.0' || s === '::' || s === '*' || s === '0:0:0:0:0:0:0:0') return false;
  if (s === 'localhost' || isLoopbackIp(s) || isMeshIp(s)) return true;
  if (allowLan && isPrivateLanIp(s)) return true;
  return false;
}

/* Helper URL must be https://, or http:// strictly on loopback or CGNAT mesh (100.64.0.0/10). */
export function parseHelperUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let u;
  try { u = new URL(raw.trim()); } catch { return null; }
  if (u.username || u.password || u.search || u.hash) return null;
  if (u.pathname && u.pathname !== '/') return null;
  if (u.protocol === 'https:') return u.origin;
  if (u.protocol === 'http:') {
    const host = normalizeIp(u.hostname).toLowerCase();
    if (host === 'localhost' || isEncryptedOrMeshIp(host)) return u.origin;
    return null;
  }
  return null;
}

/* Validates that a renew link strictly points at Anthropic's OAuth authorize endpoint. */
export function validateAuthorizeUrl(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.length > 2048 || /[\s\x00-\x1f\x7f]/.test(s)) return null;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.origin !== AUTHORIZE_ORIGIN || u.pathname !== AUTHORIZE_PATH) return null;
  if (u.username || u.password || u.hash || u.search.length <= 1) return null;
  return u.toString();
}

export function parseClaudeAuthConfig(cfg = {}) {
  const raw = cfg && typeof cfg === 'object' ? cfg.claudeAuth : undefined;
  const empty = {
    configured: false,
    warnDays: DEFAULT_WARN_DAYS,
    requireMeshOrHttps: true,
    meshUrl: null,
    attemptTtlMs: DEFAULT_ATTEMPT_TTL_MS,
    boxes: new Map(),
  };
  if (raw === undefined || raw === null) return empty;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('claudeAuth: must be an object');
  const allowedTop = new Set(['warnDays', 'requireMeshOrHttps', 'meshUrl', 'attemptTtlSeconds', 'boxes']);
  for (const k of Object.keys(raw)) {
    if (!allowedTop.has(k)) throw new Error(`claudeAuth: unknown setting "${k}"`);
  }
  const warnDays = raw.warnDays === undefined ? DEFAULT_WARN_DAYS : raw.warnDays;
  if (typeof warnDays !== 'number' || !Number.isFinite(warnDays) || warnDays < 1 || warnDays > 60) {
    throw new Error('claudeAuth.warnDays: must be a number from 1 to 60');
  }
  const requireMeshOrHttps = raw.requireMeshOrHttps === undefined ? true : raw.requireMeshOrHttps;
  if (typeof requireMeshOrHttps !== 'boolean') {
    throw new Error('claudeAuth.requireMeshOrHttps: must be true or false');
  }
  let meshUrl = null;
  if (raw.meshUrl !== undefined && raw.meshUrl !== null && raw.meshUrl !== '') {
    const parsedMesh = parseHelperUrl(raw.meshUrl);
    if (!parsedMesh) throw new Error('claudeAuth.meshUrl: must be an https:// URL or an http:// mesh/loopback URL');
    meshUrl = parsedMesh;
  }
  let attemptTtlMs = DEFAULT_ATTEMPT_TTL_MS;
  if (raw.attemptTtlSeconds !== undefined) {
    if (typeof raw.attemptTtlSeconds !== 'number' || !Number.isFinite(raw.attemptTtlSeconds) || raw.attemptTtlSeconds < 30 || raw.attemptTtlSeconds > 900) {
      throw new Error('claudeAuth.attemptTtlSeconds: must be 30 to 900');
    }
    attemptTtlMs = Math.round(raw.attemptTtlSeconds * 1000);
  }
  const boxes = new Map();
  if (raw.boxes !== undefined) {
    if (!Array.isArray(raw.boxes) || raw.boxes.length > 64) {
      throw new Error('claudeAuth.boxes: must be a list of up to 64 box entries');
    }
    for (const entry of raw.boxes) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error('claudeAuth.boxes: each entry must be an object { box, url, tokenFile }');
      }
      const extra = Object.keys(entry).filter((k) => !['box', 'url', 'tokenFile'].includes(k));
      if (extra.length) throw new Error(`claudeAuth.boxes: unknown field "${extra[0]}"`);
      if (typeof entry.box !== 'string' || !BOX_RE.test(entry.box)) {
        throw new Error('claudeAuth.boxes: each box name must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/');
      }
      if (boxes.has(entry.box)) throw new Error(`claudeAuth.boxes: duplicate box "${entry.box}"`);
      const url = parseHelperUrl(entry.url);
      if (!url) throw new Error(`claudeAuth.boxes[${entry.box}].url: must be https:// or http:// on loopback or 100.64.0.0/10 mesh`);
      if (typeof entry.tokenFile !== 'string' || !entry.tokenFile.trim()) {
        throw new Error(`claudeAuth.boxes[${entry.box}].tokenFile: must be a non-empty file path`);
      }
      boxes.set(entry.box, { box: entry.box, url, tokenFile: entry.tokenFile.trim() });
    }
  }
  return {
    configured: boxes.size > 0,
    warnDays,
    requireMeshOrHttps,
    meshUrl,
    attemptTtlMs,
    boxes,
  };
}

/* Validates a collector POST /api/claude-auth payload: strictly dates & booleans only (L1/L5/L6). */
export function checkStatusPost(body, now = Date.now()) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, message: 'body must be a JSON object' };
  }
  const topExtra = Object.keys(body).filter((k) => k !== 'boxes');
  if (topExtra.length) return { ok: false, message: `unexpected field "${topExtra[0]}"` };
  if (!Array.isArray(body.boxes) || body.boxes.length > 64) {
    return { ok: false, message: 'boxes must be a list of up to 64 readings' };
  }
  const seen = new Set();
  const out = [];
  for (const item of body.boxes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, message: 'each entry in boxes must be an object' };
    }
    for (const k of Object.keys(item)) {
      if (!ALLOWED_POST_KEYS.has(k)) {
        return { ok: false, message: `field "${k}" is not allowed; only box, loggedIn, expiresAt, and checkedAt are accepted` };
      }
    }
    if (typeof item.box !== 'string' || !BOX_RE.test(item.box)) {
      return { ok: false, message: 'invalid box name' };
    }
    if (seen.has(item.box)) return { ok: false, message: `duplicate box "${item.box}"` };
    seen.add(item.box);
    if (typeof item.loggedIn !== 'boolean') {
      return { ok: false, message: `box "${item.box}": loggedIn must be true or false` };
    }
    let expiresAt = null;
    if (item.expiresAt !== undefined && item.expiresAt !== null) {
      if (typeof item.expiresAt !== 'number' || !Number.isFinite(item.expiresAt) || item.expiresAt < 0) {
        return { ok: false, message: `box "${item.box}": expiresAt must be an epoch ms number or null` };
      }
      expiresAt = Math.round(item.expiresAt);
    }
    const checkedAt = item.checkedAt === undefined || item.checkedAt === null ? now : item.checkedAt;
    if (typeof checkedAt !== 'number' || !Number.isFinite(checkedAt) || checkedAt > now + 5 * MIN || checkedAt < now - 30 * DAY) {
      return { ok: false, message: `box "${item.box}": checkedAt must be a timestamp within the last 30 days` };
    }
    out.push({ box: item.box, loggedIn: item.loggedIn, expiresAt, checkedAt: Math.round(checkedAt) });
  }
  return { ok: true, boxes: out };
}

export function buildClaudeAuthView(rows = [], cfg = null, now = Date.now()) {
  const warnDays = cfg && Number.isFinite(cfg.warnDays) ? cfg.warnDays : DEFAULT_WARN_DAYS;
  const warnMs = warnDays * DAY;
  const configuredBoxes = cfg && cfg.boxes instanceof Map ? cfg.boxes : new Map();
  const byBox = new Map();
  for (const r of rows) {
    if (r && typeof r.box === 'string') byBox.set(r.box, r);
  }
  const names = [...new Set([...byBox.keys(), ...configuredBoxes.keys()])].sort((a, b) => a.localeCompare(b));
  const boxes = names.map((box) => {
    const r = byBox.get(box) || null;
    const canRenew = configuredBoxes.has(box);
    const loggedIn = r ? !!r.loggedIn : null;
    const expiresAt = r && Number.isFinite(r.expiresAt) ? r.expiresAt : null;
    const checkedAt = r && Number.isFinite(r.checkedAt) ? r.checkedAt : null;
    const renewedAt = r && Number.isFinite(r.renewedAt) ? r.renewedAt : null;
    const daysLeft = expiresAt !== null ? (expiresAt - now) / DAY : null;
    const expired = expiresAt !== null && expiresAt <= now;
    const due = loggedIn === false || (expiresAt !== null && expiresAt - now <= warnMs);
    const recentlyRenewed = !due && loggedIn === true && expiresAt !== null && renewedAt !== null && (now - renewedAt < RECENT_RENEW_MS);
    return {
      box,
      loggedIn,
      expiresAt,
      checkedAt,
      renewedAt,
      daysLeft,
      expired,
      due,
      recentlyRenewed,
      canRenew,
    };
  });
  boxes.sort((a, b) => {
    if (a.due !== b.due) return a.due ? -1 : 1;
    const ae = a.expiresAt ?? Number.POSITIVE_INFINITY;
    const be = b.expiresAt ?? Number.POSITIVE_INFINITY;
    if (ae !== be) return ae - be;
    return a.box.localeCompare(b.box);
  });
  return {
    warnDays,
    requireMeshOrHttps: cfg ? cfg.requireMeshOrHttps !== false : true,
    meshUrl: cfg ? cfg.meshUrl || null : null,
    boxes,
    due: boxes.filter((b) => b.due),
    recentlyRenewed: boxes.filter((b) => b.recentlyRenewed),
  };
}
