/* server.mjs: HTTP on top of app.mjs.
 *
 * Who is calling: a seat sends its token as `Authorization: Bearer`; the human carries a session cookie he got
 * from a one-time sign-in link. A cookie request that changes anything must be same-origin JSON, so no other
 * site can act with his session. Pages are for the human; seats use /api and /mcp.
 */
import { createServer } from 'node:http';
import { createReadStream, createWriteStream, readFileSync, unlink } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { makeApp, sanitizeForStation } from './app.mjs';
import * as views from './views.mjs';
import { advisorsEmpty, advisorsPage } from './advisors.mjs';
import { REPORTS_CSP, REPORTS_SIGNOUT_SCRIPT, episodePage, reportsPage } from './reports.mjs';
import { LOUNGE_CSP, LOUNGE_CSS, LOUNGE_JS, loungeAsksBySeat, loungePage } from './lounge.mjs';
import { DECK_CSP, DECK_CSS, DECK_JS, buildDeckPollSnapshot, buildDeckSnapshot, deckPage } from './deck.mjs';
import { CALL_CSP, CALL_CSS, CALL_JS, MAX_CALL_FEED_BYTES, buildAsksSnapshot, callPageHtml, makeCallHub, parseCallScreenConfig, sanitizeCanvasPanels } from './call.mjs';
import { SHIP_CSP, SHIP_CSS, SHIP_JS, SHIP_ROOMS, STATION_IDLE_MS, buildShipSnapshot, parseShipRoom, shipLockedHtml, shipPageHtml } from './ship.mjs';
import { WINDOW_CSP, WINDOW_CSS, WINDOW_JS, buildGalaxySnapshot, makeWindowAssets, windowPageHtml } from './window.mjs';
import {
  HOUSE_ADMIN_CSP, HOUSE_ADMIN_CSS, HOUSE_ADMIN_JS, HOUSE_CSP, HOUSE_CSS, HOUSE_HEARTBEAT_MS,
  HOUSE_INACTIVITY_MS, HOUSE_JS, HOUSE_OFFLINE_BLANK_MS, HOUSE_OFFLINE_NOTICE_MS, HOUSE_ROOM_SURFACES,
  buildHouseSnapshot, buildSharedDrawing, cleanHouseRoom, hasForbiddenVoiceContent, houseAdminPageHtml, housePageHtml,
  makeHousePairing, makeHouseShares, parseSpokenRoom,
} from './house.mjs';
import {
  ALLOWED_MEDIA_TYPES, MAX_ITEMS_PER_ROOM, filterHouseRoomItems, isEffectiveHouse, isValidItemId,
  isValidMediaSha, isValidSeatRoomName, newItemId, roomAudience, serializeRoomItem, validateRoomItemInput,
} from './crew-rooms.mjs';
import { makeCertView, openDoor, parseHttpsDoor } from './door.mjs';
import { ALLOWED_ALGS, browserLabel, passkeyDoor, toB64u, verifyAssertion, verifyRegistration } from './passkeys.mjs';
import { makeTheme } from './theme.mjs';
import { handleCollectionRequest } from './collection.mjs';
import { handle as mcpHandle } from './mcp.mjs';
import { MAX_POST } from './usage.mjs';
import { asksOf, ticketRef, WAITING } from './state.mjs';
import { BOX_RE, CODE_RE, MAX_EXPIRY_MS, isEncryptedOrMeshIp, readStrictTokenFile, validateAuthorizeUrl } from './claude-auth.mjs';

const MAX_BODY = 256 * 1024;
const MAX_CREW_ROOM_BODY = 1024 * 1024; // 512 KB base64 picture + JSON item fields
const MAX_UPLOAD = 96 * 1024 * 1024; // ten files of 8 MB in base64, with room
const MAX_VIEW_BYTES = 2 * 1024 * 1024; // attached .md/.txt/.html opened on the board: checked by size before reading
const MAX_MD_RENDER_BYTES = 512 * 1024; // Markdown laid out up to 512 KB; above that (up to 2 MB) shown as plain text
const COOKIE = 'muster_session';
const DOOR_COOKIE = '__Host-muster_session'; // the HTTPS door's own: a browser shares cookies between the ports of one name
const HOUSE_COOKIE = 'muster_house';
const HOUSE_DOOR_COOKIE = '__Host-muster_house';
const RETRY_PARAM = '_r';
const CANVAS_SURFACE_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const DEFAULT_CSP = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const ADVISORS_CSP = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const HTML_FRAME_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";
const FILE_FRAME_RE = /^\/t\/[^/]+\/files\/[^/]+\/frame$/;

function parseNavLinks(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (out.length >= 8) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const label = typeof item.label === 'string' && item.label.isWellFormed()
      ? item.label.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 32)
      : '';
    const rawUrl = typeof item.url === 'string' && item.url.isWellFormed() ? item.url.trim() : '';
    if (!label || !rawUrl || rawUrl.length > 512 || /[\u0000-\u001f]/.test(rawUrl)) continue;
    let u;
    try { u = new URL(rawUrl); } catch { continue; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
    if (!u.hostname || u.username || u.password) continue;
    out.push({ label, url: u.href });
  }
  return out;
}

function parseCanvasUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  let u;
  try { u = new URL(trimmed); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (!u.hostname || u.username || u.password || u.search || u.hash) return null;
  return { url: trimmed, origin: u.origin, protocol: u.protocol };
}

function readCanvasUrlFile(file) {
  if (!file) return '';
  try { return readFileSync(file, 'utf8').split(/\r?\n/)[0].trim(); } catch { return ''; }
}

function resolveCanvasUrl(cfg, canvasUrlFile) {
  if (cfg.canvas_url !== undefined) return parseCanvasUrl(cfg.canvas_url);
  if (cfg.canvasUrl !== undefined) return parseCanvasUrl(cfg.canvasUrl);
  return parseCanvasUrl(readCanvasUrlFile(canvasUrlFile));
}

async function fetchCanvasSurfaces(canvas, fetchImpl, authHeaders = {}) {
  try {
    const r = await fetchImpl(`${canvas.url}/api/surfaces`, {
      redirect: 'manual',
      headers: { Accept: 'application/json', ...authHeaders },
      signal: AbortSignal.timeout(3000),
    });
    if (!r.ok) return { ok: false, surfaces: [], error: `status ${r.status}` };
    const j = await r.json();
    if (!j || typeof j !== 'object' || !j.surfaces || typeof j.surfaces !== 'object' || Array.isArray(j.surfaces)) {
      return { ok: false, surfaces: [], error: 'unexpected reply' };
    }
    const entries = Object.entries(j.surfaces)
      .filter(([name]) => CANVAS_SURFACE_RE.test(name))
      .map(([name, count]) => ({ name, count: Number.isFinite(Number(count)) && Number(count) >= 0 ? Math.floor(Number(count)) : 0 }))
      .sort((a, b) => (a.name === 'house' ? -1 : b.name === 'house' ? 1 : a.name.localeCompare(b.name)));
    return { ok: true, surfaces: entries, error: null };
  } catch (err) {
    return { ok: false, surfaces: [], error: err?.message || 'unreachable' };
  }
}
// what a browser may show in place: plain pictures, and video and sound it can play. Never anything that can run.
const SHOWN = /^(image\/(png|jpeg|gif|webp)|video\/(mp4|webm)|audio\/(mpeg|mp4|wav|x-wav|ogg|webm))$/;
/* the name endings each shown type goes by; the first is the one added to a name that has none of them */
const ENDS = { 'image/png': ['.png'], 'image/jpeg': ['.jpg', '.jpeg'], 'image/gif': ['.gif'], 'image/webp': ['.webp'], 'video/mp4': ['.mp4', '.m4v'], 'video/webm': ['.webm'],
  'audio/mpeg': ['.mp3'], 'audio/mp4': ['.m4a', '.mp4'], 'audio/wav': ['.wav'], 'audio/x-wav': ['.wav'], 'audio/ogg': ['.ogg', '.oga'], 'audio/webm': ['.webm', '.weba'] };

function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) { try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* not ours */ } }
  }
  return out;
}

/* SameSite=Strict keeps the session cookie off cross-site taps (e.g. a link on the bridge). When a GET page
 * arrives with no credential at all, the signed-out page navigates once to the same relative path on this
 * board with _r=1, which counts as same-site so the browser sends its Strict cookie if it has one. Because
 * links from other sites now open pages signed in, a page GET must never change anything on the board. */
function isSafeLocalPage(reqUrl, url) {
  if (typeof reqUrl !== 'string' || !reqUrl.startsWith('/') || reqUrl.startsWith('//') || reqUrl.includes('\\')) return false;
  if (url.origin !== 'http://x') return false;
  const path = url.pathname;
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return false;
  if (path === '/events' || path === '/call/events' || path === '/ship/events' || path === '/ship.js' || path === '/ship.css' || path === '/window.js' || path === '/window.css' || path === '/lounge.js' || path === '/lounge.css' || path === '/deck.js' || path === '/deck.css' || path.startsWith('/deck/tracks/') || path.startsWith('/deck/art/') || path === '/house-screens.js' || path === '/house-screens.css' || path === '/collection.js' || path === '/collection.css' || path === '/house' || path.startsWith('/house/') || path === '/signin' || path === '/healthz' || path === '/mcp' || path.startsWith('/api/') || path.startsWith('/theme/') || /^\/reports\/(?:log\/)?[^/]+\/(?:audio|free-audio)$/.test(path) || path.startsWith('/reports/reply/') || FILE_FRAME_RE.test(path)) return false;
  return true;
}

function safeBackHref(raw, fallback) {
  if (typeof raw !== 'string' || !raw || raw.length > 512 || /[\u0000-\u001f]/.test(raw)) return fallback;
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return fallback;
  let u;
  try { u = new URL(raw, 'http://x'); } catch { return fallback; }
  if (!isSafeLocalPage(u.pathname + u.search, u)) return fallback;
  return u.pathname + u.search + u.hash;
}

function readViewableText(r) {
  if (!Number.isFinite(r.size) || r.size > MAX_VIEW_BYTES) {
    return { ok: false, status: 413, reason: 'too_big', message: 'This file is over 2 MB, so the board does not open it here. Use Download to read it.' };
  }
  let buf;
  try {
    buf = r.bytes !== undefined ? r.bytes : readFileSync(r.file);
  } catch {
    return { ok: false, status: 415, reason: 'unreadable', message: 'This file could not be read here. Use Download instead.' };
  }
  if (buf.length > MAX_VIEW_BYTES) {
    return { ok: false, status: 413, reason: 'too_big', message: 'This file is over 2 MB, so the board does not open it here. Use Download to read it.' };
  }
  if (buf.includes(0)) {
    return { ok: false, status: 415, reason: 'unreadable', message: 'This file is not plain text (it contains binary bytes), so the board cannot open it here. Use Download instead.' };
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return { ok: false, status: 415, reason: 'unreadable', message: 'This file is not valid UTF-8 text, so the board cannot open it here. Use Download instead.' };
  }
  return { ok: true, text, buf };
}

function htmlUsesScripts(text) {
  return /<script[\s>/]/i.test(text)
    || /<[^<>]*\son(?:click|load|error|mouseover|mouseenter|mouseleave|mousedown|mouseup|submit|change|input|focus|blur|keydown|keyup|keypress|touchstart|touchend|pointerdown|pointerup|toggle|play|pause|ended|animationstart|transitionend|message|hashchange|popstate|resize|scroll)[ \t\r\n]{0,20}=/i.test(text)
    || /<[^<>]*\b(?:href|src|action|formaction)[ \t\r\n]{0,20}=[\s'"]{0,20}javascript:/i.test(text);
}

/* The closed view shows one page and nothing around it: head links, frames and embeds have no use in there, so they are taken out by name. */
export function closedHtml(text) {
  return text
    .replace(/<link(?=[\s/>])/gi, '<meta data-link')
    .replace(/<(\/?)(iframe|frameset|frame|object|embed|portal|fencedframe)(?=[\s/>])/gi, '<$1x-$2');
}

function sameBoardRetry(reqUrl, url) {
  if (!isSafeLocalPage(reqUrl, url) || url.searchParams.has(RETRY_PARAM)) return '';
  const qs = new URLSearchParams(url.searchParams);
  qs.set(RETRY_PARAM, '1');
  return `${url.pathname}?${qs.toString()}`;
}

function stripRetryParam(reqUrl, url) {
  if (!isSafeLocalPage(reqUrl, url) || !url.searchParams.has(RETRY_PARAM)) return '';
  const qs = new URLSearchParams(url.searchParams);
  qs.delete(RETRY_PARAM);
  const s = qs.toString();
  return s ? `${url.pathname}?${s}` : url.pathname;
}

function readBody(req, MAX = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0; let chunks = [];
    // past the limit the rest is read and thrown away, so the caller gets a 413 and not a dropped socket;
    // far past it, the socket is dropped
    req.on('data', (c) => { size += c.length; if (size > MAX) { chunks = null; if (size > 32 * MAX) req.destroy(); } else if (chunks) chunks.push(c); });
    req.on('end', () => (chunks ? resolve(Buffer.concat(chunks).toString('utf8')) : reject(Object.assign(new Error('body too large'), { status: 413 }))));
    req.on('error', reject);
  });
}

export function makeServer(cfg = {}, deps = {}) {
  const app = deps.app || makeApp(cfg, deps);
  const now = deps.now || (() => Date.now());
  const fetchImpl = deps.fetch || globalThis.fetch;
  const fetchFn = fetchImpl;
  const canvasUrlFile = deps.canvasUrlFile !== undefined ? deps.canvasUrlFile : join(homedir(), '.muster', 'canvas-url');
  const canvasTokenFile = deps.canvasTokenFile !== undefined ? deps.canvasTokenFile : (cfg.canvasTokenFile || cfg.canvas_token_file || '');
  const resolveCanvasToken = () => {
    if (typeof cfg.canvasToken === 'string' && cfg.canvasToken.trim()) return cfg.canvasToken.trim();
    if (typeof deps.canvasToken === 'string' && deps.canvasToken.trim()) return deps.canvasToken.trim();
    if (!canvasTokenFile) return '';
    try { return readFileSync(canvasTokenFile, 'utf8').trim(); } catch { return ''; }
  };
  const canvasAuthHeaders = () => {
    const tok = resolveCanvasToken();
    return tok ? { Authorization: `Bearer ${tok}` } : {};
  };
  const theme = makeTheme(cfg, deps);
  const windowAssets = makeWindowAssets(cfg, deps);
  const sendThemeAsset = (res, asset) => {
    const bytes = asset.bytes;
    res.writeHead(200, {
      'Content-Type': asset.type,
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Length': bytes.length,
    });
    return res.end(bytes);
  };
  const clientIpOf = typeof deps.clientIp === 'function' ? deps.clientIp : (req) => req.socket?.remoteAddress || '';
  const door = parseHttpsDoor(cfg);
  const certView = makeCertView(door);
  const doorSockets = new WeakSet(); // connections that came in on the door's own socket
  let doorProblem = null;
  const viaDoor = (req) => !!req.socket && doorSockets.has(req.socket);
  const isTransportEncrypted = (req) => viaDoor(req) || !!(req.socket && req.socket.encrypted) || isEncryptedOrMeshIp(clientIpOf(req));
  const humanRequireMeshOrHttps = cfg.humanRequireMeshOrHttps !== false;
  const isHumanTransportAllowed = (req) => !humanRequireMeshOrHttps || isTransportEncrypted(req);
  const callCfg = parseCallScreenConfig(cfg);
  const navLinks = parseNavLinks(cfg.nav_links !== undefined ? cfg.nav_links : cfg.navLinks);
  const callHub = makeCallHub({ now, staleTtlMs: callCfg.staleTtlMs });
  const stationIdleMs = Number.isFinite(Number(cfg.stationIdleMs)) && Number(cfg.stationIdleMs) >= 100 ? Math.floor(Number(cfg.stationIdleMs)) : STATION_IDLE_MS;
  const houseInactivityMs = Number.isFinite(Number(cfg.houseScreenInactivityMs)) && Number(cfg.houseScreenInactivityMs) >= 100 ? Math.floor(Number(cfg.houseScreenInactivityMs)) : HOUSE_INACTIVITY_MS;
  const houseHeartbeatMs = Number.isFinite(Number(cfg.houseHeartbeatMs)) && Number(cfg.houseHeartbeatMs) >= 50 ? Math.floor(Number(cfg.houseHeartbeatMs)) : HOUSE_HEARTBEAT_MS;
  const houseOfflineNoticeMs = Number.isFinite(Number(cfg.houseOfflineNoticeMs)) && Number(cfg.houseOfflineNoticeMs) >= 100 ? Math.floor(Number(cfg.houseOfflineNoticeMs)) : HOUSE_OFFLINE_NOTICE_MS;
  const houseOfflineBlankMs = Number.isFinite(Number(cfg.houseOfflineBlankMs)) && Number(cfg.houseOfflineBlankMs) >= 200 ? Math.floor(Number(cfg.houseOfflineBlankMs)) : HOUSE_OFFLINE_BLANK_MS;
  const houseCanvasPollMs = Number.isFinite(Number(cfg.houseCanvasPollMs)) && Number(cfg.houseCanvasPollMs) >= 100 ? Math.floor(Number(cfg.houseCanvasPollMs)) : 5000;
  const housePairing = makeHousePairing({
    now,
    ttlMs: cfg.housePairTtlMs,
    claimGraceMs: cfg.housePairClaimGraceMs,
    maxOpen: cfg.housePairMaxOpen,
    maxPerIp: cfg.housePairMaxPerIp,
    maxAttempts: cfg.housePairMaxAttempts,
    rateWindowMs: cfg.housePairRateWindowMs,
    rateMax: cfg.housePairRateMax,
    onExpireApproved: (screenId, at) => { app.store.houseScreens.revoke(screenId, at); },
  });
  const houseShares = makeHouseShares();
  const isCallActive = () => callCfg.enabled && callHub.snapshot().active;
  const stationLockFor = (session, at = now()) => app.store.human.checkStationLock(session, at, stationIdleMs, isCallActive());
  const sha256Hex = (s) => createHash('sha256').update(String(s), 'utf8').digest('hex');
  // Ephemeral in-memory map of active Claude sign-in attempts (L1): never persisted, logged, or backed up.
  const renewAttempts = new Map();
  const sweepRenewAttempts = (at = now()) => {
    for (const [id, att] of renewAttempts) {
      if (att.expiresAt <= at) renewAttempts.delete(id);
    }
  };
  // Ephemeral in-memory WebAuthn challenges and step-up tokens (T502): single-use, never persisted or backed up.
  // Signed-out login challenges sit in their own pool so unauthenticated traffic cannot evict signed-in prompts.
  const passkeyLoginChallenges = new Map();
  const passkeyAuthedChallenges = new Map();
  const passkeyStepUps = new Map();
  const passkeyLoginHits = new Map();
  const PK_CHALLENGE_TTL_MS = 5 * 60 * 1000;
  const PK_STEPUP_TTL_MS = 2 * 60 * 1000;
  const PK_FRESH_LINK_MS = 15 * 60 * 1000;
  const PK_LOGIN_WINDOW_MS = 60 * 1000;
  const PK_LOGIN_MAX = 20;
  const sweepPasskeys = (at = now()) => {
    for (const [id, ch] of passkeyLoginChallenges) if (ch.expiresAt <= at) passkeyLoginChallenges.delete(id);
    for (const [id, ch] of passkeyAuthedChallenges) if (ch.expiresAt <= at) passkeyAuthedChallenges.delete(id);
    for (const [id, st] of passkeyStepUps) if (st.expiresAt <= at) passkeyStepUps.delete(id);
    for (const [ip, ts] of passkeyLoginHits) {
      const kept = ts.filter((t) => at - t < PK_LOGIN_WINDOW_MS);
      if (kept.length) passkeyLoginHits.set(ip, kept); else passkeyLoginHits.delete(ip);
    }
  };
  const checkLoginRate = (ip, at) => {
    const key = String(ip || 'unknown');
    const kept = (passkeyLoginHits.get(key) || []).filter((t) => at - t < PK_LOGIN_WINDOW_MS);
    if (kept.length >= PK_LOGIN_MAX) { passkeyLoginHits.set(key, kept); return false; }
    kept.push(at);
    passkeyLoginHits.set(key, kept);
    return true;
  };
  const pkRpIdOverride = cfg.passkeys && typeof cfg.passkeys.rpId === 'string' ? cfg.passkeys.rpId : '';
  const doorFor = (req) => passkeyDoor(req, { door, viaDoor: viaDoor(req), publicUrl: cfg.publicUrl || '', rpIdOverride: pkRpIdOverride });
  const isFreshLinkSession = (sesInfo, at) => !!(sesInfo && !sesInfo.isStation && sesInfo.addedFrom === 'one-time link' && at - sesInfo.created <= PK_FRESH_LINK_MS);
  const userHandleFor = (humanName) => toB64u(createHash('sha256').update('muster-human:' + String(humanName), 'utf8').digest());
  const readHelperToken = (tokenFile) => {
    try {
      return readStrictTokenFile(tokenFile);
    } catch {
      return null;
    }
  };
  // with a door, http is http whatever publicUrl says: a Secure cookie there would never come back
  const secure = !door && String(cfg.publicUrl || '').startsWith('https:');
  let publicOrigin = null;
  try { publicOrigin = door ? door.httpOrigin : cfg.publicUrl ? new URL(cfg.publicUrl).origin : null; } catch { publicOrigin = null; }
  const setCookie = (req, value, maxAge) => `${viaDoor(req) ? DOOR_COOKIE : COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${viaDoor(req) || (secure && value) ? '; Secure' : ''}`;
  const setHouseCookie = (req, value, maxAge) => (viaDoor(req)
    ? `${HOUSE_DOOR_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=${maxAge}`
    : `${HOUSE_COOKIE}=${value}; Path=/house; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure && value ? '; Secure' : ''}`);
  const whoIsHouse = (req, at = now()) => {
    const tok = cookies(req)[viaDoor(req) ? HOUSE_DOOR_COOKIE : HOUSE_COOKIE];
    if (!tok) return { ok: false, code: 'no_screen', token: null, screen: null };
    return { ...app.store.houseScreens.verify(tok, at, houseInactivityMs), token: tok };
  };
  let meshUrlObj = null;
  try { meshUrlObj = app.claudeAuthCfg && app.claudeAuthCfg.meshUrl ? new URL(app.claudeAuthCfg.meshUrl) : null; } catch { meshUrlObj = null; }

  const send = (res, status, body, headers = {}) => {
    const isText = typeof body === 'string';
    res.writeHead(status, { 'Content-Type': isText ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      ...(isText ? { 'Content-Security-Policy': DEFAULT_CSP } : {}),
      ...headers });
    // a page carries how many events the board held when it was drawn, so its live line knows when it is behind
    res.end(isText ? body.replace('<main>', `<main data-n="${app.pageMark()}">`) : JSON.stringify(body));
  };

  /* live pages: one open line for each page he has open. Each is told the board's event count when it opens
   * and again whenever anything is written; the page compares that with the count it was drawn at and fetches
   * itself again. Server-sent events: one way, plain HTTP, and the browser reconnects by itself.
   * Every open stream tracks its session so sign-out immediately ends it, and re-verifies before every write. */
  const streams = new Set();
  const callStreams = new Set();
  const shipStreams = new Set();
  const houseStreams = new Set();
  /* Who gets what of a call. His own screens get it; a shared station is told only that one is on. What waits to be kept
   * goes to /call alone. Everything that sends a call's state to a browser goes through these. */
  const callScreenView = (isStation) => (isStation ? callHub.stationSnapshot() : { ...callHub.snapshot(), drafts: callHub.waitingDrafts() });
  const callAsks = (isStation) => {
    const out = buildAsksSnapshot(app, isStation ? [] : callHub.snapshot().cards, { forStation: isStation });
    return isStation ? sanitizeForStation(out) : out;
  };
  const sendByStation = (set, entries, event, make) => {
    const chunks = {};
    for (const entry of entries) {
      const { isStation } = stationLockFor(entry.session, now());
      chunks[isStation] ??= `event: ${event}\ndata: ${JSON.stringify(make(isStation))}\n\n`;
      verifyAndWrite(set, entry, chunks[isStation]);
    }
  };
  const sendShipUpdate = (entries = [...shipStreams]) => {
    const made = {};
    for (const entry of entries) {
      const st = stationLockFor(entry.session, now());
      if (st.locked) { lockSessionStreams(entry.sessionHash); continue; }
      const kind = st.isStation ? 'station' : entry.houseView ? 'house' : 'full'; // a station and his own preview of the house differ
      made[kind] ??= buildShipSnapshot(app, callHub, { callEnabled: callCfg.enabled, isStation: st.isStation, houseView: kind === 'house' });
      const snap = { ...made[kind], human: entry.humanName, isStation: st.isStation, idleMs: stationIdleMs, idleRemainingMs: st.remainingMs };
      verifyAndWrite(shipStreams, entry, `event: update\ndata: ${JSON.stringify(snap)}\n\n`);
    }
  };
  // a screen that has just become a station lets go, on every page it has open, of what it showed of a call
  const letGoOfCall = (sessionHash) => {
    const mine = (set) => [...set].filter((entry) => entry.sessionHash === sessionHash);
    sendShipUpdate(mine(shipStreams));
    if (!callCfg.enabled) return;
    sendByStation(callStreams, mine(callStreams), 'call', callScreenView);
    sendByStation(callStreams, mine(callStreams), 'asks', callAsks);
  };
  let canvasPollTimer = null;
  let houseCanvasTimer = null;
  let callSweepTimer = null;
  let stationSweepTimer = null;
  let lastCanvasJson = '';
  let lastCardsJson = '[]';

  const ON_OWN_SCREENS = 'This is a shared station. Calls are for your own screens.';
  const LOCKED_MSG = 'Station screen locked after 30 minutes idle. Sign in again to unlock.';

  const ensureCallSweep = () => {
    if (!callCfg.enabled || callSweepTimer) return;
    const step = Math.min(2000, Math.max(25, Math.floor(callCfg.staleTtlMs / 4)));
    callSweepTimer = setInterval(() => {
      const snap = callHub.snapshot();
      if (!snap.active && callSweepTimer) {
        clearInterval(callSweepTimer);
        callSweepTimer = null;
      }
    }, step);
    callSweepTimer.unref();
  };

  const dropStream = (set, entry) => {
    if (!set.has(entry)) return;
    set.delete(entry);
    if (entry.beat) clearInterval(entry.beat);
    try { if (!entry.res.writableEnded) entry.res.end(); } catch {}
    if (set === callStreams && callStreams.size === 0 && canvasPollTimer) {
      clearInterval(canvasPollTimer);
      canvasPollTimer = null;
      lastCanvasJson = '';
    }
    if (shipStreams.size === 0 && stationSweepTimer) {
      clearInterval(stationSweepTimer);
      stationSweepTimer = null;
    }
  };
  const lockSessionStreams = (sessionHash, message = LOCKED_MSG) => {
    if (!sessionHash) return;
    for (const entry of [...shipStreams]) {
      if (entry.sessionHash !== sessionHash) continue;
      try {
        if (!entry.res.writableEnded) entry.res.write(`event: locked\ndata: ${JSON.stringify({ locked: true, message })}\n\n`);
      } catch {}
      dropStream(shipStreams, entry);
    }
    for (const set of [streams, callStreams]) {
      for (const entry of [...set]) {
        if (entry.sessionHash === sessionHash) dropStream(set, entry);
      }
    }
  };
  const ensureStationSweep = () => {
    if (stationSweepTimer) return;
    const step = Math.min(15000, Math.max(25, Math.floor(stationIdleMs / 6)));
    stationSweepTimer = setInterval(() => {
      if (shipStreams.size === 0) {
        clearInterval(stationSweepTimer);
        stationSweepTimer = null;
        return;
      }
      const at = now();
      const checked = new Set();
      for (const entry of [...shipStreams]) {
        if (!entry.session || checked.has(entry.sessionHash)) continue;
        checked.add(entry.sessionHash);
        const st = stationLockFor(entry.session, at);
        if (st.locked) lockSessionStreams(entry.sessionHash);
      }
    }, step);
    stationSweepTimer.unref();
  };
  const verifyAndWrite = (set, entry, chunk) => {
    const at = now();
    if (!entry.session || !app.store.human.verify(entry.session, at)) {
      dropStream(set, entry);
      return false;
    }
    const st = stationLockFor(entry.session, at);
    if (st.locked) {
      lockSessionStreams(entry.sessionHash);
      return false;
    }
    try {
      if (entry.res.writableEnded) { dropStream(set, entry); return false; }
      entry.res.write(chunk);
      return true;
    } catch {
      dropStream(set, entry);
      return false;
    }
  };
  const closeStreamsForSession = (sessionHash) => {
    if (!sessionHash) return;
    for (const set of [streams, callStreams, shipStreams]) {
      for (const entry of [...set]) {
        if (entry.sessionHash === sessionHash) dropStream(set, entry);
      }
    }
  };
  // a browser signing in again as a station: pages it still has open under its old session reconnect with the new one
  const closeStreamsForCookie = (req) => {
    const old = cookies(req)[viaDoor(req) ? DOOR_COOKIE : COOKIE];
    const info = old ? app.store.human.sessionInfo(old) : null;
    if (info) closeStreamsForSession(info.hash);
  };
  const closeStreamsForHuman = (humanName) => {
    if (!humanName) return;
    for (const set of [streams, callStreams, shipStreams]) {
      for (const entry of [...set]) {
        if (entry.humanName === humanName) dropStream(set, entry);
      }
    }
  };
  const SIGNOUT_CHUNK = 'event: signout\ndata: {"signedOut":true}\n\n';
  const signoutStreamsForSession = (sessionHash) => {
    if (!sessionHash) return;
    for (const set of [streams, callStreams, shipStreams]) {
      for (const entry of [...set]) {
        if (entry.sessionHash !== sessionHash) continue;
        try { if (!entry.res.writableEnded) entry.res.write(SIGNOUT_CHUNK); } catch {}
        dropStream(set, entry);
      }
    }
  };
  const signoutStreamsForHuman = (humanName) => {
    if (!humanName) return;
    for (const set of [streams, callStreams, shipStreams]) {
      for (const entry of [...set]) {
        if (entry.humanName !== humanName) continue;
        try { if (!entry.res.writableEnded) entry.res.write(SIGNOUT_CHUNK); } catch {}
        dropStream(set, entry);
      }
    }
  };

  async function fetchSanitizedCanvas() {
    const canvas = resolveCanvasUrl(cfg, canvasUrlFile);
    if (!canvas) return [];
    try {
      const r = await fetchImpl(`${canvas.url}/api/state?surface=call`, {
        method: 'GET',
        headers: { Accept: 'application/json', ...canvasAuthHeaders() },
        redirect: 'error',
        signal: AbortSignal.timeout(3000),
      });
      if (!r || !r.ok) return [];
      const data = await r.json().catch(() => null);
      return sanitizeCanvasPanels(data && data.panels);
    } catch {
      return [];
    }
  }

  async function fetchHousePanelsForRoom(room) {
    if (typeof deps.fetchHousePanels === 'function') {
      try {
        const res = await deps.fetchHousePanels(room);
        return Array.isArray(res) ? res : [];
      } catch {
        return [];
      }
    }
    const canvas = resolveCanvasUrl(cfg, canvasUrlFile);
    if (!canvas) return [];
    const surfaces = HOUSE_ROOM_SURFACES[room] || [];
    const all = [];
    for (const sf of surfaces) {
      try {
        const r = await fetchImpl(`${canvas.url}/api/state?surface=${encodeURIComponent(sf)}&audience=house`, {
          method: 'GET',
          headers: { Accept: 'application/json', ...canvasAuthHeaders() },
          redirect: 'error',
          signal: AbortSignal.timeout(2500),
        });
        if (!r || !r.ok) continue;
        const data = await r.json().catch(() => null);
        if (data && Array.isArray(data.panels)) {
          for (const p of data.panels) all.push(p);
        }
      } catch {}
    }
    return all;
  }

  const dropHouseStream = (entry) => {
    if (!houseStreams.has(entry)) return;
    houseStreams.delete(entry);
    if (entry.beat) clearInterval(entry.beat);
    try { if (!entry.res.writableEnded) entry.res.end(); } catch {}
    if (houseStreams.size === 0 && houseCanvasTimer) {
      clearInterval(houseCanvasTimer);
      houseCanvasTimer = null;
    }
  };

  const revokeHouseStreams = (screenId) => {
    for (const entry of [...houseStreams]) {
      if (entry.screenId !== screenId) continue;
      try {
        if (!entry.res.writableEnded) entry.res.write(`event: revoked\ndata: ${JSON.stringify({ revoked: true })}\n\n`);
      } catch {}
      dropHouseStream(entry);
    }
  };

  const houseSnapSig = (snap) => JSON.stringify({
    screen: snap.screen,
    panels: snap.panels,
    crew: snap.crew,
    sharedDrawing: snap.sharedDrawing,
  });

  function makeHouseSnap(screen, rawPanels, at = now(), crewOverride = null) {
    const crewRoomItems = screen.room === 'crew'
      ? (crewOverride !== null ? crewOverride : filterHouseRoomItems(app.store.crewRooms.listAll()))
      : [];
    return buildHouseSnapshot({
      screen,
      canvasPanels: rawPanels,
      crewRoomItems,
      sharedDrawing: houseShares.get(screen.id),
      at,
      offlineNoticeMs: houseOfflineNoticeMs,
      offlineBlankMs: houseOfflineBlankMs,
    });
  }

  async function pushHouseUpdate(screenId) {
    const entries = [...houseStreams].filter((e) => e.screenId === screenId);
    if (!entries.length) return 0;
    let delivered = 0;
    for (const entry of entries) {
      const check = app.store.houseScreens.verify(entry.token, now(), houseInactivityMs);
      if (!check.ok) {
        try {
          if (!entry.res.writableEnded) entry.res.write(`event: revoked\ndata: ${JSON.stringify({ revoked: true, code: check.code })}\n\n`);
        } catch {}
        dropHouseStream(entry);
        continue;
      }
      const fetchedRoom = check.screen.room;
      const mySeq = (entry.moveSeq || 0) + 1;
      entry.moveSeq = mySeq;
      if (entry.cachedPanels && entry.cachedPanels.room !== fetchedRoom) {
        entry.cachedPanels = null;
      }
      const rawPanels = await fetchHousePanelsForRoom(fetchedRoom);
      const afterAt = now();
      const latest = app.store.houseScreens.verify(entry.token, afterAt, houseInactivityMs);
      if (!latest.ok) {
        try {
          if (!entry.res.writableEnded) entry.res.write(`event: revoked\ndata: ${JSON.stringify({ revoked: true, code: latest.code })}\n\n`);
        } catch {}
        dropHouseStream(entry);
        continue;
      }
      if (latest.screen.room !== fetchedRoom || entry.moveSeq !== mySeq) {
        continue;
      }
      const snap = makeHouseSnap(latest.screen, rawPanels, afterAt);
      entry.room = snap.screen.room;
      entry.cachedPanels = { room: snap.screen.room, panels: rawPanels };
      entry.lastSig = houseSnapSig(snap);
      try {
        if (!entry.res.writableEnded) {
          entry.res.write(`event: update\ndata: ${JSON.stringify(snap)}\n\n`);
          delivered += 1;
        } else {
          dropHouseStream(entry);
        }
      } catch {
        dropHouseStream(entry);
      }
    }
    return delivered;
  }

  function pushHouseRoomUpdates(room) {
    const at = now();
    const crewRoomItems = room === 'crew'
      ? filterHouseRoomItems(app.store.crewRooms.listAll())
      : [];
    for (const entry of [...houseStreams]) {
      const check = app.store.houseScreens.verify(entry.token, at, houseInactivityMs);
      if (!check.ok) {
        try {
          if (!entry.res.writableEnded) entry.res.write(`event: revoked\ndata: ${JSON.stringify({ revoked: true, code: check.code })}\n\n`);
        } catch {}
        dropHouseStream(entry);
        continue;
      }
      if (check.screen.room !== room) {
        entry.room = check.screen.room;
        continue;
      }
      const panels = entry.cachedPanels && entry.cachedPanels.room === room ? entry.cachedPanels.panels : [];
      const snap = makeHouseSnap(check.screen, panels, at, crewRoomItems);
      entry.room = snap.screen.room;
      const sig = houseSnapSig(snap);
      if (sig === entry.lastSig) continue;
      entry.lastSig = sig;
      try {
        if (!entry.res.writableEnded) {
          entry.res.write(`event: update\ndata: ${JSON.stringify(snap)}\n\n`);
        } else {
          dropHouseStream(entry);
        }
      } catch {
        dropHouseStream(entry);
      }
    }
  }

  function ensureHouseCanvasPoll() {
    if (houseCanvasTimer || houseStreams.size === 0) return;
    houseCanvasTimer = setInterval(async () => {
      if (houseStreams.size === 0) return;
      for (const entry of [...houseStreams]) {
        const check = app.store.houseScreens.verify(entry.token, now(), houseInactivityMs);
        if (!check.ok) {
          try {
            if (!entry.res.writableEnded) entry.res.write(`event: revoked\ndata: ${JSON.stringify({ revoked: true, code: check.code })}\n\n`);
          } catch {}
          dropHouseStream(entry);
          continue;
        }
        const fetchedRoom = check.screen.room;
        const seq = entry.moveSeq || 0;
        const rawPanels = await fetchHousePanelsForRoom(fetchedRoom);
        const afterAt = now();
        const latest = app.store.houseScreens.verify(entry.token, afterAt, houseInactivityMs);
        if (!latest.ok) {
          try {
            if (!entry.res.writableEnded) entry.res.write(`event: revoked\ndata: ${JSON.stringify({ revoked: true, code: latest.code })}\n\n`);
          } catch {}
          dropHouseStream(entry);
          continue;
        }
        if (latest.screen.room !== fetchedRoom || (entry.moveSeq || 0) !== seq) {
          continue;
        }
        const snap = makeHouseSnap(latest.screen, rawPanels, afterAt);
        entry.room = snap.screen.room;
        entry.cachedPanels = { room: snap.screen.room, panels: rawPanels };
        const sig = houseSnapSig(snap);
        if (sig !== entry.lastSig) {
          entry.lastSig = sig;
          try {
            if (!entry.res.writableEnded) entry.res.write(`event: update\ndata: ${JSON.stringify(snap)}\n\n`);
          } catch {
            dropHouseStream(entry);
          }
        }
      }
    }, houseCanvasPollMs);
    houseCanvasTimer.unref();
  }

  function ensureCanvasPoll() {
    if (!callCfg.enabled || canvasPollTimer || callStreams.size === 0) return;
    if (!resolveCanvasUrl(cfg, canvasUrlFile)) return;
    canvasPollTimer = setInterval(async () => {
      if (callStreams.size === 0) return;
      const panels = await fetchSanitizedCanvas();
      const serialized = JSON.stringify(panels);
      if (serialized === lastCanvasJson) return;
      lastCanvasJson = serialized;
      sendByStation(callStreams, [...callStreams], 'canvas', (isStation) => (isStation ? [] : panels));
    }, callCfg.canvasPollMs);
    canvasPollTimer.unref();
  }

  if (app.onChange) app.onChange(() => {
    const n = app.pageMark();
    for (const entry of [...streams]) verifyAndWrite(streams, entry, `data: ${n}\n\n`);
    if (callCfg.enabled) sendByStation(callStreams, [...callStreams], 'asks', callAsks);
    sendShipUpdate();
  });
  // a draft of a call is gone after a day whether or not anybody looks
  const draftTimer = callCfg.enabled ? setInterval(callHub.expireDrafts, 60 * 1000) : null;
  if (draftTimer) draftTimer.unref();
  callHub.onChange(() => {
    if (!callCfg.enabled) return;
    const snap = callHub.snapshot();
    if (snap.active) {
      app.store.human.touchAllActiveStations(now());
      ensureCallSweep();
    } else if (callSweepTimer) {
      clearInterval(callSweepTimer);
      callSweepTimer = null;
    }
    const cardsJson = JSON.stringify(snap.cards || []);
    const cardsChanged = cardsJson !== lastCardsJson;
    lastCardsJson = cardsJson;
    sendByStation(shipStreams, [...shipStreams], 'call', (isStation) => (isStation ? callHub.stationSnapshot() : callHub.snapshot()));
    if (cardsChanged) sendShipUpdate();
    sendByStation(callStreams, [...callStreams], 'call', callScreenView);
    if (cardsChanged) sendByStation(callStreams, [...callStreams], 'asks', callAsks);
  });

  function events(req, res, actor, session, sessionHash) {
    if (streams.size >= 32) { res.writeHead(503, { 'Retry-After': '30' }); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff' });
    const entry = { res, session, sessionHash, humanName: actor.name, beat: null };
    streams.add(entry);
    res.write(`retry: 3000\ndata: ${app.pageMark()}\n\n`);
    if (stationLockFor(session, now()).isStation) {
      res.write(`event: station\ndata: ${JSON.stringify({ isStation: true })}\n\n`);
    }
    entry.beat = setInterval(() => { verifyAndWrite(streams, entry, ': still here\n\n'); }, 25000);
    entry.beat.unref();
    res.on('close', () => dropStream(streams, entry));
    return undefined;
  }

  async function callEvents(req, res, actor, session, sessionHash) {
    if (callStreams.size >= 32) { res.writeHead(503, { 'Retry-After': '30' }); return res.end(); }
    const canvas = await fetchSanitizedCanvas();
    if (!session || !app.store.human.verify(session, now())) {
      return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in to view the call' });
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff' });
    const entry = { res, session, sessionHash, humanName: actor.name, beat: null };
    callStreams.add(entry);
    lastCanvasJson = JSON.stringify(canvas);
    const { isStation } = stationLockFor(session, now());
    const snap = { call: callScreenView(isStation), asks: callAsks(isStation), canvas: isStation ? [] : canvas };
    res.write(`retry: 3000\nevent: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
    entry.beat = setInterval(() => { verifyAndWrite(callStreams, entry, ': still here\n\n'); }, 25000);
    entry.beat.unref();
    res.on('close', () => dropStream(callStreams, entry));
    ensureCanvasPoll();
    return undefined;
  }

  function shipEvents(req, res, actor, session, sessionHash, lockState, initialRoom = 'bridge', houseView = false) {
    if (shipStreams.size >= 32) { res.writeHead(503, { 'Retry-After': '30' }); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff' });
    const startRoom = cleanHouseRoom(initialRoom) || 'bridge';
    const entry = { res, session, sessionHash, humanName: actor.name, room: startRoom, connectedAt: now(), houseView: Boolean(houseView), beat: null };
    shipStreams.add(entry);
    const snap = buildShipSnapshot(app, callHub, {
      humanName: actor.name,
      isStation: lockState.isStation,
      idleMs: stationIdleMs,
      idleRemainingMs: lockState.remainingMs,
      callEnabled: callCfg.enabled,
      houseView: Boolean(houseView || lockState.isStation),
    });
    res.write(`retry: 3000\nevent: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
    entry.beat = setInterval(() => { verifyAndWrite(shipStreams, entry, ': still here\n\n'); }, 25000);
    entry.beat.unref();
    res.on('close', () => dropStream(shipStreams, entry));
    ensureStationSweep();
    return undefined;
  }

  function pushShipRoom(sessionHash, room, by) {
    const meta = SHIP_ROOMS.find((r) => r.id === room) || SHIP_ROOMS[0];
    let delivered = 0;
    for (const entry of [...shipStreams]) {
      if (entry.sessionHash !== sessionHash) continue;
      if (verifyAndWrite(shipStreams, entry, `event: room\ndata: ${JSON.stringify({ room, roomLabel: meta.label, by })}\n\n`)) {
        entry.room = room;
        delivered += 1;
      }
    }
    return delivered;
  }

  function pushSessionStation(sessionHash) {
    if (!sessionHash) return;
    const chunk = `event: station\ndata: ${JSON.stringify({ isStation: true })}\n\n`;
    for (const pool of [streams, callStreams, shipStreams]) {
      for (const entry of [...pool]) {
        if (entry.sessionHash !== sessionHash) continue;
        try {
          if (!entry.res.writableEnded) entry.res.write(chunk);
          else dropStream(pool, entry);
        } catch {
          dropStream(pool, entry);
        }
      }
    }
  }

  function whoIs(req) {
    const auth = String(req.headers.authorization || '');
    if (auth.startsWith('Bearer ')) return { actor: app.store.tokens.verify(auth.slice(7).trim()), via: 'token', session: null, sessionHash: null };
    const s = cookies(req)[viaDoor(req) ? DOOR_COOKIE : COOKIE];
    if (s) return { actor: app.store.human.verify(s, now()), via: 'cookie', session: s, sessionHash: sha256Hex(s) };
    return { actor: null, via: null, session: null, sessionHash: null };
  }

  /* Live (including idle-locked) station cookies on EITHER door cookie name, so re-signing in over HTTP or HTTPS stays a station. */
  function liveStationCookies(req, at) {
    const jar = cookies(req);
    const seen = new Set();
    const out = [];
    for (const name of [DOOR_COOKIE, COOKIE]) {
      const raw = jar[name];
      if (!raw || seen.has(raw)) continue;
      seen.add(raw);
      const info = app.store.human.sessionInfo(raw);
      if (info && info.isStation && at <= info.expires) out.push({ raw, info });
    }
    return out;
  }

  /* a browser's Origin must be the board's own, by the door it came through: on the HTTPS door that door's address
   * and no other; on http the configured public address when there is one
   * (or the configured claudeAuth.meshUrl when the request arrived directly on that host), and
   * otherwise exactly the scheme and host this request came to */
  const sameOrigin = (req) => {
    const origin = req.headers.origin;
    if (typeof origin !== 'string' || !origin) return false;
    if (viaDoor(req)) return origin === door.origin && String(req.headers.host || '').toLowerCase() === door.host;
    if (meshUrlObj && origin === meshUrlObj.origin && String(req.headers.host || '').toLowerCase() === meshUrlObj.host.toLowerCase()) return true;
    if (publicOrigin) return origin === publicOrigin;
    return origin === `${secure ? 'https' : 'http'}://${req.headers.host}`;
  };

  /* Stream the exact byte range [from, to] already promised in Content-Length.
   * If the file ends early, destroy the response so the connection closes at once. */
  function streamExactRange(res, file, from, to) {
    const expected = to - from + 1;
    let sent = 0;
    const s = createReadStream(file, { start: from, end: to });
    const abort = () => {
      s.destroy();
      res.destroy();
    };
    s.on('data', (chunk) => {
      if (res.destroyed || res.writableEnded) return s.destroy();
      const remaining = expected - sent;
      if (remaining <= 0) return abort();
      const out = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      sent += out.length;
      if (!res.write(out)) s.pause();
      if (chunk.length > remaining) abort();
    });
    res.on('drain', () => {
      if (!s.destroyed) s.resume();
    });
    s.on('end', () => {
      if (res.destroyed || res.writableEnded) return;
      if (sent !== expected) res.destroy();
      else res.end();
    });
    s.on('error', () => res.destroy());
    res.on('close', () => s.destroy());
    return res;
  }

  /* A file is served as itself only if it is a plain picture, video or sound; anything else is a download,
   * never a page. A piece of it may be asked for (Range), which is how a phone seeks in a video. A file on
   * disk is streamed, never read whole. */
  function sendFile(req, res, r, save = false) {
    const shown = SHOWN.test(r.type);
    const size = r.size;
    // a seat may name a file for a reader ("final cut"); a kept copy needs the ending a phone opens it by
    let name = String(r.name).replace(/[^A-Za-z0-9._ -]/g, '_');
    const ends = ENDS[r.type];
    if (shown && ends && !ends.some((e) => name.toLowerCase().endsWith(e))) name += ends[0];
    const head = { 'Content-Type': shown ? r.type : 'application/octet-stream', 'Cache-Control': 'private, max-age=3600', 'Accept-Ranges': 'bytes',
      'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Disposition': `${shown && !save ? 'inline' : 'attachment'}; filename="${name}"` };
    let from = 0; let to = size - 1; let status = 200;
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (req.headers.range !== undefined) {
      if (!range || (range[1] === '' && range[2] === '')) { res.writeHead(416, { ...head, 'Content-Range': `bytes */${size}` }); return res.end(); }
      if (range[1] === '') { from = Math.max(0, size - Number(range[2])); } else { from = Number(range[1]); if (range[2] !== '') to = Math.min(Number(range[2]), size - 1); }
      if (from > to || from >= size) { res.writeHead(416, { ...head, 'Content-Range': `bytes */${size}` }); return res.end(); }
      status = 206; head['Content-Range'] = `bytes ${from}-${to}/${size}`;
    }
    res.writeHead(status, { ...head, 'Content-Length': to - from + 1 });
    if (r.bytes !== undefined) return res.end(r.bytes.subarray(from, to + 1));
    return streamExactRange(res, r.file, from, to);
  }

  function sendReportAudio(req, res, r) {
    const size = r.size;
    const head = {
      'Content-Type': 'audio/mpeg',
      'Cache-Control': 'private, no-store',
      'Accept-Ranges': 'bytes',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Disposition': `inline; filename="report-${r.day}.mp3"`,
    };
    let from = 0; let to = size - 1; let status = 200;
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (req.headers.range !== undefined) {
      if (!range || (range[1] === '' && range[2] === '')) { res.writeHead(416, { ...head, 'Content-Range': `bytes */${size}` }); return res.end(); }
      if (range[1] === '') { from = Math.max(0, size - Number(range[2])); } else { from = Number(range[1]); if (range[2] !== '') to = Math.min(Number(range[2]), size - 1); }
      if (from > to || from >= size) { res.writeHead(416, { ...head, 'Content-Range': `bytes */${size}` }); return res.end(); }
      status = 206; head['Content-Range'] = `bytes ${from}-${to}/${size}`;
    }
    res.writeHead(status, { ...head, 'Content-Length': to - from + 1 });
    if (r.bytes !== undefined) return res.end(r.bytes.subarray(from, to + 1));
    return streamExactRange(res, r.file, from, to);
  }

  /* A large file: the raw body of one POST, its type in Content-Type and its name in ?name=. Whether the caller
   * may put it there is settled before a byte is read; then it is written to disk as it arrives, hashed on the
   * way, and recorded on the ticket under its sha256. Nothing of it is kept if anything goes wrong. */
  function upload(req, res, actor, via, id, url) {
    // A refusal is answered before the body is read. A client that asked first (Expect: 100-continue, which curl
    // does for anything large) never sends the body at all. One that did not has the rest of what it is sending
    // read and thrown away, so it hears the answer and not a dropped line; past 64 MB the line is closed.
    const asked = /100-continue/i.test(String(req.headers.expect || ''));
    const drop = (status, body) => {
      const huge = !asked && Number(req.headers['content-length'] || 0) > 64 * 1024 * 1024;
      if (asked || huge) { send(res, status, body, { Connection: 'close' }); if (huge) res.once('finish', () => req.destroy()); return; }
      req.resume(); send(res, status, body);
    };
    if (via === 'cookie' && !sameOrigin(req)) return drop(403, { ok: false, code: 'cross_origin', message: 'a signed-in browser may only act from the board\'s own pages' });
    const declared = /^\d+$/.test(String(req.headers['content-length'] || '')) ? Number(req.headers['content-length']) : NaN;
    const may = app.mayUpload(actor, id, declared);
    if (!may.ok) return drop(may.status, may.body);
    if (asked) res.writeContinue();
    const tmp = app.store.blobs.tmp();
    const out = createWriteStream(tmp, { mode: 0o600 });
    const hash = createHash('sha256');
    let got = 0; let failed = false;
    const fail = (status, code, message) => { if (failed) return; failed = true; out.destroy(); unlink(tmp, () => {}); if (!res.headersSent) drop(status, { ok: false, code, message }); };
    req.on('data', (c) => { got += c.length; if (got > declared) return fail(400, 'bad_request', 'more arrived than the Content-Length said'); hash.update(c); if (!out.write(c)) { req.pause(); out.once('drain', () => req.resume()); } });
    req.on('error', () => fail(400, 'bad_request', 'the upload broke off'));
    req.on('aborted', () => fail(400, 'bad_request', 'the upload broke off'));
    out.on('error', (err) => fail(507, 'disk', 'the board could not write the file: ' + err.code));
    req.on('end', () => {
      if (failed) return;
      out.end(() => {
        if (failed) return;
        if (got !== declared) return fail(400, 'bad_request', 'the upload broke off');
        try {
          const sha = hash.digest('hex');
          app.store.blobs.adopt(tmp, sha);
          const r = app.attachUpload(actor, id, { name: url.searchParams.get('name') || 'file', type: String(req.headers['content-type'] || ''), size: got, sha256: sha }, url.searchParams.get('quiet') === '1');
          send(res, r.status, r.body);
        } catch (err) { fail(500, 'server', 'the board hit an error keeping the file'); (deps.log || console.error)('upload failed: ' + (err && err.stack || err)); }
      });
    });
    return undefined;
  }

  async function onRequest(req, res) {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { return send(res, 400, { ok: false, code: 'bad_request', message: 'bad address' }); }
    const path = url.pathname;
    // Enforce outward token isolation before any special routes (/healthz, /signin, /house, /mcp, /events, /api/*, pages).
    {
      const auth = String(req.headers.authorization || '').trim();
      const m = /^Bearer\s+(\S+)$/i.exec(auth);
      const authTok = m ? m[1] : (auth && !auth.includes(' ') ? auth : '');
      const queryTok = String(url.searchParams.get('token') || '').trim();
      for (const rawTok of [authTok, queryTok]) {
        if (!rawTok) continue;
        const tok = app.store.tokens.verify(rawTok);
        if (tok && tok.role === 'outward' && !(req.method === 'GET' && path === '/api/outward' && rawTok === authTok && !queryTok)) {
          return send(res, 403, { ok: false, code: 'role', message: 'an outward token only reads GET /api/outward' });
        }
      }
    }
    if (path === '/healthz') return send(res, 200, { ok: true });

    if (path === '/signin') {
      if (!isHumanTransportAllowed(req)) return send(res, 403, views.meshOnly(cfg.publicUrl || ''));
      // the link only shows a button; the code is spent by the POST the button makes, so a link preview
      // or a server that fetches addresses it sees cannot use it up or sign in with it
      if (req.method === 'GET') return send(res, 200, views.signinConfirm(url.searchParams.get('code') || ''));
      if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'bad_method', message: 'GET or POST' });
      let code = '';
      try { code = new URLSearchParams(await readBody(req)).get('code') || ''; } catch (err) { return send(res, err.status || 400, views.signedOut('That did not arrive whole. Open the link again.')); }
      const at = now();
      const jar = cookies(req);
      const existingCookie = jar[viaDoor(req) ? DOOR_COOKIE : COOKIE];
      const liveStations = liveStationCookies(req, at);
      const keepStation = liveStations.length > 0;
      const got = app.store.human.redeem(code, at, undefined, { label: browserLabel(req.headers['user-agent']), addedFrom: 'one-time link', station: keepStation });
      if (!got) return send(res, 403, views.signedOut('That link was already used or has expired. Ask for a new one.'));
      if (got.isStation) {
        if (existingCookie) pushSessionStation(sha256Hex(existingCookie)); // told first, then cut
        for (const st of liveStations) {
          pushSessionStation(st.info.hash);
          app.store.human.signOutOne(st.raw);
          closeStreamsForSession(st.info.hash);
        }
        closeStreamsForCookie(req);
      }
      const maxAge = Math.max(0, Math.floor((got.expires - at) / 1000));
      return send(res, 303, '', { Location: got.isStation ? '/ship' : '/', 'Set-Cookie': setCookie(req, got.session, maxAge) });
    }

    // House screens (view-only, scoped display cookie; NEVER uses or accepts human session or seat tokens).
    if (path === '/house' || path === '/house/' || path.startsWith('/house/')) {
      if (!isHumanTransportAllowed(req)) {
        return send(res, 403, { ok: false, code: 'transport_not_encrypted', message: 'Open House screens over the NetBird mesh or HTTPS.' });
      }
      if (path === '/house' || path === '/house/') {
        if (req.method !== 'GET') return send(res, 405, { ok: false, code: 'get_only', message: 'GET only' }, { Allow: 'GET' });
        return send(res, 200, housePageHtml(), { 'Content-Security-Policy': HOUSE_CSP, 'Cache-Control': 'no-store' });
      }
      if (path === '/house/house.css') {
        if (req.method !== 'GET') return send(res, 405, { ok: false, code: 'get_only', message: 'GET only' }, { Allow: 'GET' });
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
        return res.end(HOUSE_CSS);
      }
      if (path === '/house/house.js') {
        if (req.method !== 'GET') return send(res, 405, { ok: false, code: 'get_only', message: 'GET only' }, { Allow: 'GET' });
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
        return res.end(HOUSE_JS);
      }
      if (path === '/house/pair/start' || path === '/house/pair/claim') {
        if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'post_only', message: 'POST required' }, { Allow: 'POST' });
        if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return send(res, 415, { ok: false, code: 'json_only', message: 'send JSON' });
        if (!sameOrigin(req)) return send(res, 403, { ok: false, code: 'cross_origin', message: 'pairing requests must come from the board page' });
        let pBody = {};
        try { const raw = await readBody(req, MAX_BODY); pBody = raw ? JSON.parse(raw) : {}; } catch (err) {
          return send(res, err.status || 400, { ok: false, code: 'bad_json', message: 'the body is not JSON' });
        }
        if (pBody === null || typeof pBody !== 'object' || Array.isArray(pBody)) return send(res, 400, { ok: false, code: 'bad_json', message: 'the body must be a JSON object' });
        if (path === '/house/pair/start') {
          const started = housePairing.start({
            suggestedName: pBody.name,
            clientIp: clientIpOf(req),
            replaceRequestId: pBody.replaceRequestId,
            replacePollSecret: pBody.replacePollSecret,
            at: now(),
          });
          if (!started.ok) return send(res, started.status || 429, { ok: false, code: started.code, message: started.message });
          return send(res, 200, started);
        }
        const claimed = housePairing.claim({ requestId: pBody.requestId, pollSecret: pBody.pollSecret, at: now() });
        if (!claimed.ok) return send(res, claimed.status || 403, { ok: false, code: claimed.code, message: claimed.message });
        if (claimed.status === 'approved') {
          const maxAge = Math.max(60, Math.floor(houseInactivityMs / 1000));
          return send(res, 200, { ok: true, status: 'approved', screen: claimed.screen }, { 'Set-Cookie': setHouseCookie(req, claimed.token, maxAge) });
        }
        return send(res, 200, claimed);
      }
      if (path === '/house/state' || path === '/house/events') {
        if (req.method !== 'GET') return send(res, 405, { ok: false, code: 'get_only', message: 'GET only' }, { Allow: 'GET' });
        const at = now();
        const hs = whoIsHouse(req, at);
        if (!hs.ok) {
          const clearHdr = (hs.code === 'screen_revoked' || hs.code === 'screen_expired') ? { 'Set-Cookie': setHouseCookie(req, '', 0) } : {};
          return send(res, 401, { ok: false, code: hs.code, message: 'Pair this House screen first.' }, clearHdr);
        }
        app.store.houseScreens.touch(hs.screen.id, at);
        const fetchedRoom = hs.screen.room;
        const rawPanels = await fetchHousePanelsForRoom(fetchedRoom);
        const afterAt = now();
        const latest = app.store.houseScreens.verify(hs.token, afterAt, houseInactivityMs);
        if (!latest.ok) {
          const clearHdr = (latest.code === 'screen_revoked' || latest.code === 'screen_expired') ? { 'Set-Cookie': setHouseCookie(req, '', 0) } : {};
          return send(res, 401, { ok: false, code: latest.code, message: 'Pair this House screen first.' }, clearHdr);
        }
        const sameRoom = latest.screen.room === fetchedRoom;
        const panels = sameRoom ? rawPanels : [];
        const snap = makeHouseSnap(latest.screen, panels, afterAt);
        if (path === '/house/state') return send(res, 200, snap);
        if (houseStreams.size >= 32) { res.writeHead(503, { 'Retry-After': '30' }); return res.end(); }
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff' });
        const entry = {
          res,
          screenId: latest.screen.id,
          room: snap.screen.room,
          cachedPanels: sameRoom ? { room: snap.screen.room, panels } : null,
          moveSeq: 0,
          token: hs.token,
          lastTouch: afterAt,
          lastSig: houseSnapSig(snap),
          beat: null,
        };
        houseStreams.add(entry);
        res.write(`retry: 3000\nevent: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
        entry.beat = setInterval(() => {
          const tickAt = now();
          const check = app.store.houseScreens.verify(entry.token, tickAt, houseInactivityMs);
          if (!check.ok) {
            try {
              if (!entry.res.writableEnded) entry.res.write(`event: revoked\ndata: ${JSON.stringify({ revoked: true, code: check.code })}\n\n`);
            } catch {}
            dropHouseStream(entry);
            return;
          }
          if (tickAt - entry.lastTouch >= 15000) {
            entry.lastTouch = tickAt;
            app.store.houseScreens.touch(entry.screenId, tickAt);
          }
          try {
            if (!entry.res.writableEnded) entry.res.write(`event: heartbeat\ndata: ${JSON.stringify({ at: tickAt })}\n\n`);
          } catch {
            dropHouseStream(entry);
          }
        }, houseHeartbeatMs);
        entry.beat.unref();
        res.on('close', () => dropHouseStream(entry));
        ensureHouseCanvasPoll();
        return undefined;
      }
      if (path.startsWith('/house/crew-media/')) {
        if (req.method !== 'GET') return send(res, 405, { ok: false, code: 'get_only', message: 'GET only' }, { Allow: 'GET' });
        const at = now();
        const hs = whoIsHouse(req, at);
        if (!hs.ok) {
          const clearHdr = (hs.code === 'screen_revoked' || hs.code === 'screen_expired') ? { 'Set-Cookie': setHouseCookie(req, '', 0) } : {};
          return send(res, 401, { ok: false, code: hs.code, message: 'Pair this House screen first.' }, clearHdr);
        }
        if (hs.screen.room !== 'crew') {
          return send(res, 404, { ok: false, code: 'not_found', message: 'no such media' });
        }
        const parts = path.slice('/house/crew-media/'.length).split('/');
        if (parts.length !== 2) return send(res, 404, { ok: false, code: 'not_found', message: 'no such media' });
        let roomSeat = '';
        try { roomSeat = decodeURIComponent(parts[0] || ''); } catch { roomSeat = ''; }
        const sha = String(parts[1] || '').toLowerCase();
        if (!isValidSeatRoomName(roomSeat) || !isValidMediaSha(sha)) {
          return send(res, 404, { ok: false, code: 'not_found', message: 'no such media' });
        }
        const matching = filterHouseRoomItems(app.store.crewRooms.listBySeat(roomSeat)).find((it) => it.mediaSha === sha);
        if (!matching) return send(res, 404, { ok: false, code: 'not_found', message: 'no such media' });
        const loc = app.store.blobs.where(sha);
        if (!loc) return send(res, 404, { ok: false, code: 'not_found', message: 'media missing' });
        const bytes = loc.bytes !== undefined ? loc.bytes : readFileSync(loc.path);
        res.writeHead(200, {
          'Content-Type': ALLOWED_MEDIA_TYPES.has(matching.mediaType) ? matching.mediaType : 'application/octet-stream',
          'Content-Length': bytes.length,
          'Content-Security-Policy': "default-src 'none'",
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Cache-Control': 'private, no-store',
        });
        return res.end(bytes);
      }
      return send(res, 404, { ok: false, code: 'not_found', message: 'no such house route' });
    }

    const { actor, via, session, sessionHash } = whoIs(req);
    const isLockExempt = path === '/api/signout' || path === '/api/passkeys/login/start' || path === '/api/passkeys/login/finish';
    let stationState = { isStation: false, locked: false, lastActive: null, lockedAt: null, remainingMs: null };
    if (via === 'cookie' && actor && actor.role === 'human') {
      stationState = stationLockFor(session, now());
      if (stationState.locked && !isLockExempt) {
        lockSessionStreams(sessionHash);
        if (path.startsWith('/api/') || path === '/events' || path === '/call/events' || path === '/ship/events' || path === '/ship.js' || path === '/ship.css' || path === '/window.js' || path === '/window.css' || path === '/lounge.js' || path === '/lounge.css' || path === '/deck.js' || path === '/deck.css' || path.startsWith('/deck/tracks/') || path.startsWith('/deck/art/') || path === '/house-screens.js' || path === '/house-screens.css' || path === '/collection.js' || path === '/collection.css' || /^\/reports\/(?:log\/)?[^/]+\/(?:audio|free-audio)$/.test(path) || path.startsWith('/reports/reply/') || FILE_FRAME_RE.test(path)) {
          return send(res, 401, { ok: false, code: 'station_locked', message: LOCKED_MSG });
        }
        const nextPath = isSafeLocalPage(req.url, url) ? (stripRetryParam(req.url, url) || (url.pathname + url.search)) : '/ship';
        return send(res, 401, shipLockedHtml({ passkeyDoor: doorFor(req), hasPasskeys: app.store.passkeys.countActive() > 0, nextPath }));
      }
      // One rule in one place for every shared station: only listed routes are allowed; everything else answers 403 station.
      if (stationState.isStation) {
        const stationAllowed = (() => {
          if (req.method === 'GET' || req.method === 'HEAD') {
            if (path === '/' || path === '/events') return true;
            if (path === '/ship' || path === '/ship/' || parseShipRoom(path) !== null) return true;
            if (path === '/ship.js' || path === '/ship.css' || path === '/ship/events' || path === '/api/ship/state') return true;
            if (path === '/call' || path === '/call/' || path === '/call.js' || path === '/call.css' || path === '/call/events' || path === '/api/call/state') return true;
            if (path === '/reports' || path === '/reports/' || path.startsWith('/reports/') || path === '/lounge.js' || path === '/lounge.css' || path === '/api/lounge/asks') return true;
            if (path === '/advisors' || path === '/advisors/' || path.startsWith('/advisors/')) return true;
            if (path === '/tickets' || /^\/t\/[^/]+$/.test(path) || /^\/t\/[^/]+\/files\/[^/]+(?:\/frame)?$/.test(path)) return true;
            if (path === '/p' || path.startsWith('/p/')) return true;
            if (path === '/crew' || path.startsWith('/s/')) return true;
            if (path === '/days' || path === '/holdings' || path === '/hub') return true;
            if (path === '/canvas') return true;
            if (path.startsWith('/theme/')) return true;
            if (/^\/api\/crew-rooms\/[^/]+(?:\/media\/[^/]+)?$/.test(path)) return true; // the crew's rooms: only what is cleared for the house
            if (path === '/api/tickets' || /^\/api\/tickets\/[^/]+$/.test(path) || /^\/api\/tickets\/[^/]+\/files\/[^/]+$/.test(path)) return true;
            return false;
          }
          if (req.method === 'POST') {
            if (/^\/api\/tickets\/[^/]+\/decide$/.test(path)) return true;
            if (/^\/api\/tickets\/[^/]+\/note$/.test(path)) return true;
            if (path === '/api/ship/touch' || path === '/api/ship/station') return true;
            if (path === '/api/reports/opened') return true;
            if (path === '/api/signout') return true;
            if (path === '/api/passkeys/login/start' || path === '/api/passkeys/login/finish') return true;
            return false;
          }
          return false;
        })();
        if (!stationAllowed) {
          if (path.startsWith('/api/') || path === '/window.js' || path === '/window.css' || path === '/deck.js' || path === '/deck.css' || path.startsWith('/deck/tracks/') || path.startsWith('/deck/art/') || path === '/house-screens.js' || path === '/house-screens.css' || path === '/collection.js' || path === '/collection.css' || req.method !== 'GET') {
            return send(res, 403, { ok: false, code: 'station', message: 'Do this on your own screen.' });
          }
          views.setCallEnabled(callCfg.enabled);
          views.setNavLinks(navLinks);
          views.setCollectionNav(null);
          views.setDeckEnabled(false);
          return send(res, 403, views.stationOnly({ ...actor, isStation: true }), { 'Cache-Control': 'private, no-store' });
        }
      }
    }
    if (path.startsWith('/api/') && via === 'cookie' && !isHumanTransportAllowed(req)) {
      return send(res, 403, { ok: false, code: 'transport_not_encrypted', message: 'Open the board over the NetBird mesh or HTTPS to act with a browser session.' });
    }
    const up = /^\/api\/tickets\/([^/]+)\/upload$/.exec(path);
    if (up && req.method === 'POST') return upload(req, res, actor, via, decodeURIComponent(up[1]), url);
    if (req.headers.expect !== undefined) res.writeContinue(); // every other route takes its small body as it comes
    const changing = req.method !== 'GET' && req.method !== 'HEAD';
    let body = {};
    if (changing) {
      if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return send(res, 415, { ok: false, code: 'json_only', message: 'send JSON' });
      if (via === 'cookie' && !sameOrigin(req)) return send(res, 403, { ok: false, code: 'cross_origin', message: 'a signed-in browser may only act from the board\'s own pages' });
      // only the two routes that carry files take a large body
      const big = path === '/api/intake' || /^\/api\/tickets\/[^/]+\/attach$/.test(path);
      // and the token counts, one box at a time, from a collector token only
      const counts = path === '/api/usage' && actor && actor.role === 'collector';
      // live call feed carries full state up to 1 MB, from a call_feed token only
      const callFeed = path === '/api/call/feed' && actor && via === 'token' && actor.role === 'call_feed';
      // crew room items may carry a base64 picture up to 512 KB binary (~683 KB base64)
      const crewRoomItem = /^\/api\/crew-rooms\/[^/]+\/items(?:\/[^/]+)?$/.test(path) && (req.method === 'POST' || req.method === 'PUT');
      try { const raw = await readBody(req, big ? MAX_UPLOAD : counts ? MAX_POST : callFeed ? MAX_CALL_FEED_BYTES : crewRoomItem ? MAX_CREW_ROOM_BODY : MAX_BODY); body = raw ? JSON.parse(raw) : {}; } catch (err) {
        return send(res, err.status || 400, { ok: false, code: err.status === 413 ? 'too_large' : 'bad_json', message: err.status ? err.message : 'the body is not JSON' });
      }
      if (body === null || typeof body !== 'object') return send(res, 400, { ok: false, code: 'bad_json', message: 'the body must be a JSON object' });
      if (via === 'cookie' && actor && actor.role === 'human' && stationState.isStation && !stationState.locked && !isLockExempt) {
        app.store.human.touchStation(session, now());
      }
      // On a shared station, plain decisions count; an option that carries a board effect or ends the ticket belongs on the owner's own screen.
      if (via === 'cookie' && actor && actor.role === 'human' && stationState.isStation && req.method === 'POST') {
        const decMatch = /^\/api\/tickets\/([^/]+)\/decide$/.exec(path);
        if (decMatch) {
          if (body.ends === true) {
            return send(res, 403, { ok: false, code: 'station', message: 'Do this on your own screen.' });
          }
          let decRef = '';
          try { decRef = decodeURIComponent(decMatch[1]); } catch { decRef = ''; }
          const found = decRef ? ticketRef(app.S, decRef) : null;
          const tk = found && found.t ? found.t : null;
          const openAsk = tk && WAITING.has(tk.state) ? asksOf(tk).find((x) => x.id === body.approval) : null;
          if (openAsk && openAsk.effects && typeof body.choice === 'string' && Object.hasOwn(openAsk.effects, body.choice)) {
            return send(res, 403, { ok: false, code: 'station', message: 'Do this on your own screen.' });
          }
        }
      }
    }

    if (handleCollectionRequest({
      req, res, path, url, actor, via, stationState, body, app, theme, views, send, now,
      isHumanTransportAllowed, sameBoardRetry, doorFor, isSafeLocalPage, stripRetryParam,
      callEnabled: callCfg.enabled, navLinks,
    })) return undefined;

    if (path === '/mcp') {
      if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'post_only', message: 'POST JSON-RPC here' }, { Allow: 'POST' });
      if (!actor || via !== 'token') return send(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'send a seat token as a Bearer token' } });
      if (actor.role === 'call_feed') return send(res, 403, { ok: false, code: 'role', message: 'a call_feed token only speaks for the call desk: its feed, typed messages, requests and summary' });
      const many = Array.isArray(body);
      if (many && (body.length === 0 || body.length > 50)) return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'a batch holds 1 to 50 requests' } });
      const answers = (many ? body : [body]).map((m) => mcpHandle(app, actor, m)).filter(Boolean);
      if (!answers.length) { res.writeHead(202); return res.end(); }
      return send(res, 200, many ? answers : answers[0]);
    }

    const replyMatch = /^\/reports\/reply\/(T\d+)$/i.exec(path);
    if (replyMatch) {
      if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'post_only', message: 'POST JSON here' }, { Allow: 'POST' });
      if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in on a browser first' });
      const canReply = Boolean(via === 'cookie' && actor.role === 'human' && !stationState.isStation && !stationState.locked);
      if (!canReply) return send(res, 403, { ok: false, code: 'station', message: 'Do this on your own screen.' });
      const r = app.replyToReport(actor, replyMatch[1].toUpperCase(), body);
      const { status, ...payload } = r;
      return send(res, status || 200, payload, { 'Cache-Control': 'private, no-store' });
    }

    if (path.startsWith('/api/')) {
      if (path === '/api/signout' && req.method === 'POST') {
        if (actor && actor.role === 'call_feed') return send(res, 403, { ok: false, code: 'role', message: 'a call_feed token only speaks for the call desk: its feed, typed messages, requests and summary' });
        if (actor && actor.role === 'human') {
          if (via === 'cookie' && session) {
            app.store.human.signOutOne(session);
            signoutStreamsForSession(sessionHash);
          } else {
            app.store.human.signOutAll(actor.name);
            signoutStreamsForHuman(actor.name);
          }
        }
        return send(res, 200, { ok: true }, { 'Set-Cookie': setCookie(req, '', 0) });
      }
      if (path === '/api/signout-all' && req.method === 'POST') {
        if (actor && actor.role === 'call_feed') return send(res, 403, { ok: false, code: 'role', message: 'a call_feed token only speaks for the call desk: its feed, typed messages, requests and summary' });
        if (actor && actor.role === 'human') {
          app.store.human.signOutAll(actor.name);
          signoutStreamsForHuman(actor.name);
        }
        return send(res, 200, { ok: true }, { 'Set-Cookie': setCookie(req, '', 0) });
      }
      if (path.startsWith('/api/sessions/')) {
        if (via === 'token') return send(res, 403, { ok: false, code: 'role', message: 'only the signed-in human manages browser sessions' });
        if (!actor || actor.role !== 'human' || via !== 'cookie') return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in on a browser first' });
        const sm = /^\/api\/sessions\/([0-9a-f]{12})\/revoke$/.exec(path);
        if (sm && req.method === 'POST') {
          const revokedHash = app.store.human.revokeSessionBySid(sm[1], actor.name);
          if (!revokedHash) return send(res, 404, { ok: false, code: 'not_found', message: 'no such session' });
          signoutStreamsForSession(revokedHash);
          const clearSelf = revokedHash === sessionHash ? { 'Set-Cookie': setCookie(req, '', 0) } : {};
          return send(res, 200, { ok: true, self: revokedHash === sessionHash }, clearSelf);
        }
        return send(res, 404, { ok: false, code: 'not_found', message: 'no such session endpoint' });
      }
      if (path === '/api/passkeys' || path.startsWith('/api/passkeys/')) {
        if (via === 'token') return send(res, 403, { ok: false, code: 'role', message: 'only the human uses passkey endpoints' });
        if (!isHumanTransportAllowed(req)) {
          return send(res, 403, { ok: false, code: 'transport_not_encrypted', message: 'Open the board over the NetBird mesh or HTTPS to use passkeys.' });
        }
        const at = now();
        sweepPasskeys(at);
        const pkDoor = doorFor(req);

        // Signed-out discoverable passkey login (same-origin POST over HTTPS door or localhost, zero credential leakage)
        if (path === '/api/passkeys/login/start') {
          if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'bad_method', message: 'POST required' }, { Allow: 'POST' });
          if (!sameOrigin(req)) return send(res, 403, { ok: false, code: 'cross_origin', message: 'passkey sign-in must come from the board\'s own page' });
          if (!pkDoor.allowed) return send(res, 400, { ok: false, code: 'passkey_needs_https', message: pkDoor.reason });
          if (!checkLoginRate(clientIpOf(req), at)) return send(res, 429, { ok: false, code: 'rate_limit', message: 'Too many sign-in attempts. Wait a minute and try again.' });
          if (app.store.passkeys.countActive() === 0) return send(res, 404, { ok: false, code: 'no_passkey', message: 'No passkeys are set up on this board yet. Sign in with a one-time link first.' });
          if (passkeyLoginChallenges.size >= 64) { const oldest = passkeyLoginChallenges.keys().next().value; if (oldest) passkeyLoginChallenges.delete(oldest); }
          const attemptId = randomBytes(16).toString('hex');
          const challenge = toB64u(randomBytes(32));
          passkeyLoginChallenges.set(attemptId, { kind: 'login', challenge, rpId: pkDoor.rpId, origin: pkDoor.origin, expiresAt: at + PK_CHALLENGE_TTL_MS });
          return send(res, 200, { ok: true, attemptId, options: { challenge, rpId: pkDoor.rpId, timeout: 120000, userVerification: 'required' } });
        }
        if (path === '/api/passkeys/login/finish') {
          if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'bad_method', message: 'POST required' }, { Allow: 'POST' });
          if (!sameOrigin(req)) return send(res, 403, { ok: false, code: 'cross_origin', message: 'passkey sign-in must come from the board\'s own page' });
          if (!pkDoor.allowed) return send(res, 400, { ok: false, code: 'passkey_needs_https', message: pkDoor.reason });
          const attemptId = typeof body.attemptId === 'string' ? body.attemptId : '';
          const ch = passkeyLoginChallenges.get(attemptId);
          passkeyLoginChallenges.delete(attemptId); // single-use even on failure
          if (!ch || ch.kind !== 'login' || ch.expiresAt <= at || ch.origin !== pkDoor.origin || ch.rpId !== pkDoor.rpId) {
            return send(res, 409, { ok: false, code: 'no_challenge', message: 'That sign-in prompt expired. Tap Sign in with passkey again.' });
          }
          const credId = typeof body.credentialId === 'string' ? body.credentialId : '';
          const cred = app.store.passkeys.byCredentialId(credId);
          if (!cred) return send(res, 403, { ok: false, code: 'no_passkey', message: 'That passkey is not recognized or was removed from this board.' });
          const v = verifyAssertion({ response: body.response, credential: cred, expectedChallenge: ch.challenge, expectedOrigin: ch.origin, expectedRpId: ch.rpId });
          if (!v.ok) return send(res, 403, { ok: false, code: v.code, message: v.message });
          app.store.passkeys.recordUse(cred.id, v.signCount, v.backupState, at);
          const existingCookie = cookies(req)[viaDoor(req) ? DOOR_COOKIE : COOKIE];
          const liveStations = liveStationCookies(req, at);
          const keepStation = !!(body.station === true || liveStations.length > 0);
          const ses = app.store.human.createSession(cred.human, at, undefined, { label: browserLabel(req.headers['user-agent']), addedFrom: 'passkey: ' + cred.name, station: keepStation });
          if (!ses) return send(res, 403, { ok: false, code: 'no_human', message: 'cannot create session for this passkey' });
          if (ses.isStation) {
            if (existingCookie) pushSessionStation(sha256Hex(existingCookie));
            for (const st of liveStations) {
              pushSessionStation(st.info.hash);
              app.store.human.signOutOne(st.raw);
              closeStreamsForSession(st.info.hash);
            }
          }
          if (ses.isStation) closeStreamsForCookie(req);
          const maxAge = Math.max(0, Math.floor((ses.expires - at) / 1000));
          return send(res, 200, { ok: true, human: cred.human, passkey: cred.name, isStation: !!ses.isStation }, { 'Set-Cookie': setCookie(req, ses.session, maxAge) });
        }

        // Everything below requires a signed-in human browser cookie
        if (!actor || actor.role !== 'human' || via !== 'cookie') {
          return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in on a browser to manage passkeys' });
        }
        const sesInfo = app.store.human.sessionInfo(session);
        const actorFrom = () => {
          const lbl = (sesInfo && sesInfo.label) || browserLabel(req.headers['user-agent']);
          const viaWhat = sesInfo && sesInfo.addedFrom ? ` (${sesInfo.addedFrom})` : '';
          return (lbl + viaWhat).slice(0, 100);
        };
        if (path === '/api/passkeys' && req.method === 'GET') {
          const list = app.store.passkeys.list(actor.name);
          const everCount = app.store.passkeys.countEver(actor.name);
          const freshLinkRequired = list.length === 0 && everCount > 0 && !isFreshLinkSession(sesInfo, at);
          const sessions = app.store.human.listSessions(actor.name, at).map(({ hash: h, ...rest }) => ({ ...rest, current: h === sessionHash }));
          return send(res, 200, { ok: true, door: { allowed: pkDoor.allowed, rpId: pkDoor.rpId, reason: pkDoor.reason }, stepUpRequired: list.length > 0, freshLinkRequired, passkeys: list, sessions });
        }
        if (path === '/api/passkeys/stepup/start' && req.method === 'POST') {
          if (!pkDoor.allowed) return send(res, 400, { ok: false, code: 'passkey_needs_https', message: pkDoor.reason });
          const list = app.store.passkeys.list(actor.name);
          if (!list.length) return send(res, 409, { ok: false, code: 'no_passkey', message: 'no existing passkeys to verify against' });
          if (passkeyAuthedChallenges.size >= 64) { const oldest = passkeyAuthedChallenges.keys().next().value; if (oldest) passkeyAuthedChallenges.delete(oldest); }
          const attemptId = randomBytes(16).toString('hex');
          const challenge = toB64u(randomBytes(32));
          passkeyAuthedChallenges.set(attemptId, { kind: 'stepup', challenge, rpId: pkDoor.rpId, origin: pkDoor.origin, human: actor.name, sessionHash, expiresAt: at + PK_CHALLENGE_TTL_MS });
          return send(res, 200, {
            ok: true,
            attemptId,
            options: {
              challenge,
              rpId: pkDoor.rpId,
              timeout: 120000,
              userVerification: 'required',
              allowCredentials: list.map((p) => ({ id: p.credentialId, type: 'public-key', transports: p.transports })),
            },
          });
        }
        if (path === '/api/passkeys/stepup/finish' && req.method === 'POST') {
          if (!pkDoor.allowed) return send(res, 400, { ok: false, code: 'passkey_needs_https', message: pkDoor.reason });
          const attemptId = typeof body.attemptId === 'string' ? body.attemptId : '';
          const ch = passkeyAuthedChallenges.get(attemptId);
          passkeyAuthedChallenges.delete(attemptId);
          if (!ch || ch.kind !== 'stepup' || ch.expiresAt <= at || ch.human !== actor.name || ch.sessionHash !== sessionHash || ch.origin !== pkDoor.origin || ch.rpId !== pkDoor.rpId) {
            return send(res, 409, { ok: false, code: 'no_challenge', message: 'That fingerprint check expired. Try again.' });
          }
          const credId = typeof body.credentialId === 'string' ? body.credentialId : '';
          const cred = app.store.passkeys.byCredentialId(credId);
          if (!cred || cred.human !== actor.name) return send(res, 403, { ok: false, code: 'no_passkey', message: 'Passkey not recognized for this account.' });
          const v = verifyAssertion({ response: body.response, credential: cred, expectedChallenge: ch.challenge, expectedOrigin: ch.origin, expectedRpId: ch.rpId });
          if (!v.ok) return send(res, 403, { ok: false, code: v.code, message: v.message });
          app.store.passkeys.recordUse(cred.id, v.signCount, v.backupState, at);
          if (passkeyStepUps.size >= 32) { const oldest = passkeyStepUps.keys().next().value; if (oldest) passkeyStepUps.delete(oldest); }
          const stepUpToken = randomBytes(16).toString('hex');
          const expiresAt = at + PK_STEPUP_TTL_MS;
          passkeyStepUps.set(stepUpToken, { human: actor.name, sessionHash, expiresAt });
          return send(res, 200, { ok: true, stepUpToken, expiresAt });
        }
        if (path === '/api/passkeys/register/start' && req.method === 'POST') {
          if (!pkDoor.allowed) return send(res, 400, { ok: false, code: 'passkey_needs_https', message: pkDoor.reason });
          const pkName = typeof body.name === 'string' && body.name.isWellFormed() ? body.name.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 60) : '';
          if (!pkName) return send(res, 400, { ok: false, code: 'bad_request', message: 'Give this passkey a short name (for example "Pixel 9" or "Laptop").' });
          const existing = app.store.passkeys.list(actor.name);
          if (existing.length >= 32) return send(res, 409, { ok: false, code: 'limit', message: 'At most 32 active passkeys; remove an old one first.' });
          let stepUpToken = null;
          if (existing.length > 0) {
            stepUpToken = typeof body.stepUpToken === 'string' ? body.stepUpToken : '';
            const st = passkeyStepUps.get(stepUpToken);
            if (!st || st.human !== actor.name || st.sessionHash !== sessionHash || st.expiresAt <= at) {
              return send(res, 403, { ok: false, code: 'stepup_required', message: 'Verify your fingerprint again before adding another passkey.' });
            }
          } else if (app.store.passkeys.countEver(actor.name) > 0 && !isFreshLinkSession(sesInfo, at)) {
            return send(res, 403, { ok: false, code: 'fresh_link_required', message: 'All passkeys were removed. Sign in with a fresh one-time link (within 15 minutes) to add a new passkey.' });
          }
          if (passkeyAuthedChallenges.size >= 64) { const oldest = passkeyAuthedChallenges.keys().next().value; if (oldest) passkeyAuthedChallenges.delete(oldest); }
          const attemptId = randomBytes(16).toString('hex');
          const challenge = toB64u(randomBytes(32));
          passkeyAuthedChallenges.set(attemptId, { kind: 'register', challenge, rpId: pkDoor.rpId, origin: pkDoor.origin, human: actor.name, sessionHash, name: pkName, stepUpToken, expiresAt: at + PK_CHALLENGE_TTL_MS });
          return send(res, 200, {
            ok: true,
            attemptId,
            options: {
              challenge,
              rp: { name: 'muster', id: pkDoor.rpId },
              user: { id: userHandleFor(actor.name), name: actor.name, displayName: actor.name },
              pubKeyCredParams: ALLOWED_ALGS.map((alg) => ({ type: 'public-key', alg })),
              timeout: 120000,
              attestation: 'none',
              authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
              excludeCredentials: existing.map((p) => ({ id: p.credentialId, type: 'public-key', transports: p.transports })),
            },
          });
        }
        if (path === '/api/passkeys/register/finish' && req.method === 'POST') {
          if (!pkDoor.allowed) return send(res, 400, { ok: false, code: 'passkey_needs_https', message: pkDoor.reason });
          const attemptId = typeof body.attemptId === 'string' ? body.attemptId : '';
          const ch = passkeyAuthedChallenges.get(attemptId);
          passkeyAuthedChallenges.delete(attemptId);
          if (!ch || ch.kind !== 'register' || ch.expiresAt <= at || ch.human !== actor.name || ch.sessionHash !== sessionHash || ch.origin !== pkDoor.origin || ch.rpId !== pkDoor.rpId) {
            return send(res, 409, { ok: false, code: 'no_challenge', message: 'That passkey prompt expired. Tap Add passkey again.' });
          }
          const activeNow = app.store.passkeys.countActive(actor.name);
          if (activeNow > 0) {
            const st = ch.stepUpToken ? passkeyStepUps.get(ch.stepUpToken) : null;
            if (ch.stepUpToken) passkeyStepUps.delete(ch.stepUpToken); // single-use!
            if (!st || st.human !== actor.name || st.sessionHash !== sessionHash || st.expiresAt <= at) {
              return send(res, 403, { ok: false, code: 'stepup_required', message: 'Your fingerprint check expired. Verify again to add a passkey.' });
            }
          } else {
            if (ch.stepUpToken) passkeyStepUps.delete(ch.stepUpToken);
            if (app.store.passkeys.countEver(actor.name) > 0 && !isFreshLinkSession(sesInfo, at)) {
              return send(res, 403, { ok: false, code: 'fresh_link_required', message: 'All passkeys were removed. Sign in with a fresh one-time link (within 15 minutes) to add a new passkey.' });
            }
          }
          const v = verifyRegistration({ response: body.response, expectedChallenge: ch.challenge, expectedOrigin: ch.origin, expectedRpId: ch.rpId });
          if (!v.ok) return send(res, 400, { ok: false, code: v.code, message: v.message });
          const addedFrom = actorFrom();
          const added = app.store.passkeys.add({
            human: actor.name,
            name: ch.name,
            credentialId: v.credentialId,
            publicKey: v.publicKey,
            alg: v.alg,
            signCount: v.signCount,
            transports: v.transports,
            backupEligible: v.backupEligible,
            backupState: v.backupState,
            addedAt: at,
            addedFrom,
          });
          if (!added.ok) return send(res, added.code === 'duplicate' || added.code === 'limit' ? 409 : 400, added);
          await app.notifyPasskeyAdded({ name: added.passkey.name, addedFrom });
          return send(res, 200, { ok: true, passkey: added.passkey });
        }
        const pkAct = /^\/api\/passkeys\/(pk_[0-9a-f]{16})\/(rename|revoke)$/.exec(path);
        if (pkAct && req.method === 'POST') {
          if (pkAct[2] === 'rename') {
            const r = app.store.passkeys.rename(pkAct[1], actor.name, body.name);
            return send(res, r.ok ? 200 : r.code === 'not_found' ? 404 : 400, r);
          }
          const removed = app.store.passkeys.revoke(pkAct[1], actor.name, at);
          if (!removed) return send(res, 404, { ok: false, code: 'not_found', message: 'no such passkey' });
          await app.notifyPasskeyRemoved({ name: removed.name, removedFrom: actorFrom() });
          return send(res, 200, { ok: true });
        }
        return send(res, 404, { ok: false, code: 'not_found', message: 'no such passkey endpoint' });
      }
      if (path === '/api/bridge/galaxy') {
        if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in on a browser to read the bridge window' });
        if (via !== 'cookie' || actor.role !== 'human') {
          return send(res, 403, { ok: false, code: 'role', message: 'only the signed-in human may read the bridge window' });
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return send(res, 405, { ok: false, code: 'bad_method', message: 'GET only' }, { Allow: 'GET, HEAD' });
        }
        const snap = buildGalaxySnapshot(app, { now: now(), humanName: actor.name, assets: windowAssets });
        const commonHeaders = {
          ETag: snap.etag,
          'X-Read-At': String(snap.payload.now),
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        };
        if (String(req.headers['if-none-match'] || '').trim() === snap.etag) {
          res.writeHead(304, commonHeaders);
          return res.end();
        }
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...commonHeaders });
          return res.end();
        }
        return send(res, 200, snap.payload, commonHeaders);
      }
      if (path === '/api/lounge/asks') {
        if (req.method !== 'GET') return send(res, 405, { ok: false, code: 'bad_method', message: 'GET required' }, { Allow: 'GET' });
        if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in on a browser first' });
        if (actor.role !== 'human' || via !== 'cookie') return send(res, 403, { ok: false, code: 'role', message: 'human session required' });
        return send(res, 200, { ok: true, asksBySeat: loungeAsksBySeat(app, now()) }, { 'Cache-Control': 'private, no-store' });
      }
      if (path === '/api/deck/state') {
        if (req.method !== 'GET') return send(res, 405, { ok: false, code: 'bad_method', message: 'GET required' }, { Allow: 'GET' });
        if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in on a browser first' });
        if (actor.role !== 'human' || via !== 'cookie') return send(res, 403, { ok: false, code: 'role', message: 'human session required' });
        return send(res, 200, buildDeckPollSnapshot(app, theme, callHub, now()), { 'Cache-Control': 'private, no-store' });
      }
      if (path.startsWith('/api/ship/')) {
        if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in on a browser to open the ship shell' });
        if (via !== 'cookie' || actor.role !== 'human') {
          const msg = actor.role === 'call_feed'
            ? 'a call_feed token only feeds, clears and reads typed call messages'
            : actor.role === 'viewer'
              ? 'a spectator token cannot open signed-in ship rooms'
              : `a ${actor.role} token cannot open signed-in ship rooms`;
          return send(res, 403, { ok: false, code: 'role', message: msg });
        }
        if (path === '/api/ship/state') {
          if (req.method !== 'GET') return send(res, 405, { ok: false, code: 'bad_method', message: 'GET required' }, { Allow: 'GET' });
          const snap = buildShipSnapshot(app, callHub, {
            humanName: actor.name,
            isStation: stationState.isStation,
            idleMs: stationIdleMs,
            idleRemainingMs: stationState.remainingMs,
            callEnabled: callCfg.enabled,
            houseView: url.searchParams.get('view') === 'house' || stationState.isStation,
          });
          return send(res, 200, snap, { 'Cache-Control': 'private, no-store' });
        }
        if (path === '/api/ship/touch') {
          if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'bad_method', message: 'POST required' }, { Allow: 'POST' });
          const at = now();
          if (stationState.isStation) app.store.human.touchStation(session, at);
          return send(res, 200, { ok: true, isStation: stationState.isStation, lastActive: at });
        }
        if (path === '/api/ship/station') {
          if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'bad_method', message: 'POST required' }, { Allow: 'POST' });
          if (body.station === false || body.isStation === false) {
            return send(res, 403, { ok: false, code: 'station_immutable', message: 'a station screen cannot unmark itself' });
          }
          const info = app.store.human.markStation(session, now());
          if (info && info.isStation) pushSessionStation(sessionHash);
          letGoOfCall(sessionHash);
          return send(res, 200, { ok: true, isStation: !!(info && info.isStation) });
        }
        return send(res, 404, { ok: false, code: 'not_found', message: 'no such ship endpoint' });
      }
      if (path.startsWith('/api/crew-rooms/')) {
        if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in or send a seat token' });
        const isHumanCookie = actor.role === 'human' && via === 'cookie';
        const isCrewToken = via === 'token' && (actor.role === 'seat' || actor.role === 'foreman');
        if (!isHumanCookie && !isCrewToken) {
          return send(res, 403, { ok: false, code: 'role', message: `a ${actor.role} token cannot access crew rooms` });
        }
        const parts = path.slice('/api/crew-rooms/'.length).split('/');
        let roomSeat = '';
        try { roomSeat = decodeURIComponent(parts[0] || ''); } catch { roomSeat = ''; }
        if (!isValidSeatRoomName(roomSeat)) {
          return send(res, 400, { ok: false, code: 'bad_request', message: 'invalid seat name' });
        }
        const isOwner = isCrewToken && actor.name === roomSeat;
        const isStationCookie = isHumanCookie && stationState.isStation;
        const canSeeItem = (item) => (isHumanCookie && !isStationCookie) || isOwner || (!isStationCookie && item.visibility === 'house_pending') || isEffectiveHouse(item);
        const humanNames = app.store.human && app.store.human.names ? app.store.human.names() : [];
        const boardHuman = isHumanCookie && actor.name ? actor.name : (humanNames[0] || '');
        const aud = roomAudience(boardHuman);
        const choices = { his: aud.his, house_pending: aud.house_pending };
        const ser = (it) => serializeRoomItem(it, { humanName: boardHuman });

        const pruneUnusedCrewMedia = (sha) => {
          if (!sha) return;
          if (app.store.crewRooms.listAll().some((it) => it.mediaSha === sha)) return;
          for (const t of app.S.tickets.values()) {
            if (Array.isArray(t.files) && t.files.some((f) => f && f.sha256 === sha)) return;
          }
          app.store.blobs.remove(sha);
        };

        // GET /api/crew-rooms/:seat/media/:sha256
        if (parts.length === 3 && parts[1] === 'media') {
          if (req.method !== 'GET') return send(res, 405, { ok: false, code: 'bad_method', message: 'GET required' }, { Allow: 'GET' });
          const sha = String(parts[2] || '').toLowerCase();
          if (!isValidMediaSha(sha)) return send(res, 404, { ok: false, code: 'not_found', message: 'no such media' });
          const matching = app.store.crewRooms.listBySeat(roomSeat).find((it) => it.mediaSha === sha && canSeeItem(it));
          if (!matching) return send(res, 404, { ok: false, code: 'not_found', message: 'no such media' });
          const loc = app.store.blobs.where(sha);
          if (!loc) return send(res, 404, { ok: false, code: 'not_found', message: 'media missing' });
          const bytes = loc.bytes !== undefined ? loc.bytes : readFileSync(loc.path);
          res.writeHead(200, {
            'Content-Type': matching.mediaType || 'application/octet-stream',
            'Content-Length': bytes.length,
            'Content-Security-Policy': "default-src 'none'",
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'private, no-store',
          });
          return res.end(bytes);
        }

        // GET /api/crew-rooms/:seat
        if (parts.length === 1) {
          if (req.method !== 'GET') return send(res, 405, { ok: false, code: 'bad_method', message: 'GET required' }, { Allow: 'GET' });
          const allItems = app.store.crewRooms.listBySeat(roomSeat);
          if (isStationCookie) {
            return send(res, 200, { ok: true, seat: roomSeat, choices, items: filterHouseRoomItems(allItems).map(ser) }, { 'Cache-Control': 'private, no-store' });
          }
          if (!isHumanCookie && !isOwner) {
            const visible = allItems.filter((it) => it.visibility === 'house_pending' || isEffectiveHouse(it));
            if (!visible.length) {
              return send(res, 403, { ok: false, code: 'forbidden', message: 'another seat cannot read private items in this room' });
            }
            return send(res, 200, { ok: true, seat: roomSeat, choices, items: visible.map(ser) }, { 'Cache-Control': 'private, no-store' });
          }
          return send(res, 200, { ok: true, seat: roomSeat, choices, items: allItems.map(ser) }, { 'Cache-Control': 'private, no-store' });
        }

        // POST /api/crew-rooms/:seat/items
        if (parts.length === 2 && parts[1] === 'items') {
          if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'bad_method', message: 'POST required' }, { Allow: 'POST' });
          if (!isOwner) {
            return send(res, 403, { ok: false, code: 'forbidden', message: 'only a seat may add items to its own room' });
          }
          if (app.store.crewRooms.countBySeat(roomSeat) >= MAX_ITEMS_PER_ROOM) {
            return send(res, 400, { ok: false, code: 'limit', message: `a room may hold at most ${MAX_ITEMS_PER_ROOM} items` });
          }
          const v = validateRoomItemInput(body, { blobs: app.store.blobs });
          if (!v.ok) return send(res, v.code === 'forbidden' ? 403 : v.code === 'too_large' ? 413 : 400, { ok: false, code: v.code, message: v.message });
          const at = now();
          const saved = app.store.crewRooms.put({
            id: newItemId(),
            seat: roomSeat,
            ...v.item,
            createdAt: at,
            updatedAt: at,
          });
          sendShipUpdate();
          return send(res, 200, { ok: true, item: ser(saved) });
        }

        // PUT / DELETE /api/crew-rooms/:seat/items/:id
        if (parts.length === 3 && parts[1] === 'items') {
          const itemId = parts[2];
          if (!isValidItemId(itemId)) return send(res, 404, { ok: false, code: 'not_found', message: 'no such item' });
          const existing = app.store.crewRooms.get(itemId);
          if (!existing || existing.seat !== roomSeat) return send(res, 404, { ok: false, code: 'not_found', message: 'no such item' });
          if (req.method === 'DELETE') {
            if (isStationCookie) {
              return send(res, 403, { ok: false, code: 'forbidden', message: 'a shared station screen cannot remove crew room items' });
            }
            if (!isOwner && !isHumanCookie) {
              return send(res, 403, { ok: false, code: 'forbidden', message: 'only the owning seat or the signed-in human may remove this item' });
            }
            app.store.crewRooms.remove(roomSeat, itemId);
            if (existing.mediaSha) pruneUnusedCrewMedia(existing.mediaSha);
            sendShipUpdate();
            if (isEffectiveHouse(existing)) pushHouseRoomUpdates('crew');
            return send(res, 200, { ok: true, removed: itemId });
          }
          if (req.method === 'PUT') {
            if (!isOwner) {
              return send(res, 403, { ok: false, code: 'forbidden', message: 'only a seat may edit items in its own room' });
            }
            const v = validateRoomItemInput(body, { blobs: app.store.blobs, existing });
            if (!v.ok) return send(res, v.code === 'forbidden' ? 403 : v.code === 'too_large' ? 413 : 400, { ok: false, code: v.code, message: v.message });
            const saved = app.store.crewRooms.put({
              ...existing,
              ...v.item,
              updatedAt: now(),
            });
            if (existing.mediaSha && existing.mediaSha !== saved.mediaSha) {
              pruneUnusedCrewMedia(existing.mediaSha);
            }
            sendShipUpdate();
            if (isEffectiveHouse(existing) || isEffectiveHouse(saved)) pushHouseRoomUpdates('crew');
            return send(res, 200, { ok: true, item: ser(saved) });
          }
          return send(res, 405, { ok: false, code: 'bad_method', message: 'PUT or DELETE required' }, { Allow: 'PUT, DELETE' });
        }

        // POST /api/crew-rooms/:seat/items/:id/review-house
        if (parts.length === 4 && parts[1] === 'items' && parts[3] === 'review-house') {
          if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'bad_method', message: 'POST required' }, { Allow: 'POST' });
          if (!isCrewToken) return send(res, 403, { ok: false, code: 'role', message: 'a seat or foreman token must perform a second-seat house read' });
          if (actor.name === roomSeat) {
            return send(res, 403, { ok: false, code: 'own_room', message: 'a seat cannot approve its own item for house screens; another seat must read it first' });
          }
          const itemId = parts[2];
          if (!isValidItemId(itemId)) return send(res, 404, { ok: false, code: 'not_found', message: 'no such item' });
          const existing = app.store.crewRooms.get(itemId);
          if (!existing || existing.seat !== roomSeat) return send(res, 404, { ok: false, code: 'not_found', message: 'no such item' });
          if (existing.visibility !== 'house_pending') {
            return send(res, 409, { ok: false, code: 'not_pending', message: 'this item is not awaiting a house read' });
          }
          if (typeof body.pass !== 'boolean') {
            return send(res, 400, { ok: false, code: 'bad_request', message: 'pass (boolean) is required' });
          }
          const expectedHash = typeof body.contentHash === 'string' ? body.contentHash.trim() : '';
          if (!expectedHash) {
            return send(res, 400, { ok: false, code: 'bad_request', message: 'contentHash is required' });
          }
          if (expectedHash !== existing.contentHash) {
            return send(res, 409, { ok: false, code: 'changed', message: 'item changed since it was read' });
          }
          const at = now();
          const saved = app.store.crewRooms.put({
            ...existing,
            visibility: body.pass ? 'house' : 'his',
            reviewedBy: body.pass ? actor.name : null,
            reviewedAt: body.pass ? at : null,
            reviewedHash: body.pass ? existing.contentHash : null,
            updatedAt: at,
          });
          sendShipUpdate();
          if (isEffectiveHouse(existing) || isEffectiveHouse(saved)) pushHouseRoomUpdates('crew');
          return send(res, 200, { ok: true, item: ser(saved) });
        }

        return send(res, 404, { ok: false, code: 'not_found', message: 'no such crew-rooms endpoint' });
      }
      if (path.startsWith('/api/call/')) {
        if (!callCfg.enabled) return send(res, 404, { ok: false, code: 'not_found', message: 'call screen is not enabled' });
        if (path === '/api/call/feed') {
          if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'send a call_feed token as a Bearer token' });
          if (via !== 'token' || actor.role !== 'call_feed') {
            return send(res, 403, { ok: false, code: 'role', message: 'only a call_feed token may post call updates' });
          }
          if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'bad_method', message: 'POST required' }, { Allow: 'POST' });
          // Lock any station already idle past the limit before a new call (or a call after a stale one) touches active stations.
          if (!callHub.snapshot().active) app.store.human.lockIdleStations(now(), stationIdleMs);
          const r = callHub.applyFeed(body);
          return r.ok ? send(res, 200, { ok: true, version: r.version }) : send(res, r.status, { ok: false, code: r.code, message: r.message });
        }
        if (path === '/api/call/clear') {
          if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'send a call_feed token as a Bearer token' });
          if (via !== 'token' || actor.role !== 'call_feed') {
            return send(res, 403, { ok: false, code: 'role', message: 'only a call_feed token may clear call state' });
          }
          if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'bad_method', message: 'POST required' }, { Allow: 'POST' });
          if (callHub.snapshot().active) app.store.human.touchAllActiveStations(now());
          const r = callHub.clear(body);
          return r.ok ? send(res, 200, { ok: true, version: r.version }) : send(res, r.status, { ok: false, code: r.code, message: r.message });
        }
        if (path === '/api/call/typed') {
          if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'send a call_feed token as a Bearer token' });
          if (via !== 'token' || actor.role !== 'call_feed') {
            return send(res, 403, { ok: false, code: 'role', message: 'only a call_feed token may read typed call notes' });
          }
          if (req.method !== 'GET') return send(res, 405, { ok: false, code: 'bad_method', message: 'GET required' }, { Allow: 'GET' });
          const r = callHub.readTyped({
            sinceRaw: url.searchParams.has('since') ? url.searchParams.get('since') : null,
            callIdParam: url.searchParams.has('callId') ? url.searchParams.get('callId') : null,
          });
          if (!r.ok) {
            return send(res, r.status, { ok: false, code: r.code, ...(r.callId !== undefined ? { callId: r.callId } : {}), message: r.message });
          }
          return send(res, 200, { ok: true, callId: r.callId, items: r.items });
        }
        // the desk says it is there and asks whether he tapped "Talk about this"; and hands in the summary after a call
        if (path === '/api/call/ready' || path === '/api/call/summary') {
          if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'send a call_feed token as a Bearer token' });
          if (via !== 'token' || actor.role !== 'call_feed') {
            return send(res, 403, { ok: false, code: 'role', message: 'only a call_feed token speaks for the call desk' });
          }
          if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'bad_method', message: 'POST required' }, { Allow: 'POST' });
          const r = path === '/api/call/ready' ? callHub.ready(body) : callHub.addSummary(body);
          return r.ok ? send(res, 200, r) : send(res, r.status, { ok: false, code: r.code, message: r.message });
        }
        if (path === '/api/call/desk' || path === '/api/call/talk' || path === '/api/call/keep' || path === '/api/call/drop') {
          if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in on a browser first' });
          if (actor.role !== 'human' || via !== 'cookie') return send(res, 403, { ok: false, code: 'role', message: 'only the signed-in human calls seats about an ask, or keeps a piece of a call' });
          const verb = path === '/api/call/desk' ? 'GET' : 'POST';
          if (req.method !== verb) return send(res, 405, { ok: false, code: 'bad_method', message: `${verb} required` }, { Allow: verb });
          if (stationState.isStation) return send(res, 403, { ok: false, code: 'station', message: ON_OWN_SCREENS });
          if (verb === 'GET') return send(res, 200, { ok: true, ...callHub.deskView() }, { 'Cache-Control': 'private, no-store' });
          const no = (r) => send(res, r.status, { ok: false, code: r.code, message: r.message });
          if (path === '/api/call/drop') {
            const r = callHub.drop(body);
            return r.ok ? send(res, 200, r) : no(r);
          }
          if (path === '/api/call/talk') {
            const view = typeof body.about === 'string' ? app.advisorView(body.about) : null;
            if (!view || view.kind !== 'open') return send(res, 409, { ok: false, code: 'not_open', message: 'That question is not open any more.' });
            const r = callHub.talk(body);
            return r.ok ? send(res, 200, r) : no(r);
          }
          const r = callHub.compose(body);
          if (!r.ok) return no(r);
          const view = app.advisorView(r.about);
          if (!view) return send(res, 404, { ok: false, code: 'not_found', message: 'no such ask' });
          // said on the note itself, so whoever reads the ticket by any road sees what it is
          const day = new Date(r.at).toISOString().slice(0, 16).replace('T', ' ');
          const text = `From a call that ended ${day}Z, kept as a record${r.edited ? ' and changed by hand' : ''}. Not an answer and not an approval.\n\n${r.text}`;
          const put = app.act(actor, { kind: 'note', ticket: view.ticket.id, text, about: r.about, call: true });
          if (!put || !put.ok) return send(res, 409, { ok: false, code: (put && put.code) || 'refused', message: (put && put.message) || 'The ticket did not take it. The draft is still here.' });
          callHub.drop({ draft: r.draft });
          return send(res, 200, { ok: true, ticket: view.ticket.id });
        }
        if (path === '/api/call/say') {
          if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in on a browser to send a typed note' });
          if (actor.role !== 'human' || via !== 'cookie') return send(res, 403, { ok: false, code: 'role', message: 'only the signed-in human may send typed call notes' });
          if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'bad_method', message: 'POST required' }, { Allow: 'POST' });
          if (stationState.isStation) return send(res, 403, { ok: false, code: 'station', message: ON_OWN_SCREENS });
          const r = callHub.addTyped(body, actor.name);
          return r.ok ? send(res, 200, { ok: true, item: r.item }) : send(res, r.status, { ok: false, code: r.code, message: r.message });
        }
        if (path === '/api/call/state') {
          if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in on a browser to read the call screen' });
          if (actor.role !== 'human' || via !== 'cookie') return send(res, 403, { ok: false, code: 'role', message: 'only the signed-in human may read the call screen' });
          if (req.method !== 'GET') return send(res, 405, { ok: false, code: 'bad_method', message: 'GET required' }, { Allow: 'GET' });
          const canvas = await fetchSanitizedCanvas();
          const { isStation } = stationLockFor(session, now());
          return send(res, 200, { ok: true, call: callScreenView(isStation), asks: callAsks(isStation), canvas: isStation ? [] : canvas }, { 'Cache-Control': 'private, no-store' });
        }
        if (actor && actor.role === 'call_feed') {
          return send(res, 403, { ok: false, code: 'role', message: 'a call_feed token only speaks for the call desk: its feed, typed messages, requests and summary' });
        }
        return send(res, 404, { ok: false, code: 'not_found', message: 'no such call endpoint' });
      }
      const ca = /^\/api\/claude-auth\/([^/]+)\/(start|complete|cancel)$/.exec(path);
      if (ca && req.method === 'POST') {
        if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in on a browser to renew a box' });
        if (actor.role !== 'human' || via !== 'cookie') return send(res, 403, { ok: false, code: 'role', message: 'only the signed-in human may renew a box' });
        const caCfg = app.claudeAuthCfg;
        if (caCfg.requireMeshOrHttps && !isTransportEncrypted(req)) {
          return send(res, 403, { ok: false, code: 'transport_not_encrypted', message: 'Open the board over the NetBird mesh or HTTPS to renew a Claude sign-in.' });
        }
        let box = '';
        try { box = decodeURIComponent(ca[1]); } catch { return send(res, 400, { ok: false, code: 'bad_request', message: 'invalid box name' }); }
        if (!BOX_RE.test(box)) return send(res, 400, { ok: false, code: 'bad_request', message: 'invalid box name' });
        const boxCfg = caCfg.boxes.get(box);
        if (!boxCfg || boxCfg.statusOnly || !boxCfg.url || !boxCfg.tokenFile) {
          return send(res, 404, { ok: false, code: 'no_box', message: 'no renew helper is configured for this box' });
        }
        const helperToken = readHelperToken(boxCfg.tokenFile);
        if (!helperToken) return send(res, 503, { ok: false, code: 'helper_unconfigured', message: 'helper token file is missing or invalid' });
        const action = ca[2];
        const at = now();
        sweepRenewAttempts(at);

        if (action === 'start') {
          let hRes, hJson;
          try {
            hRes = await fetchFn(boxCfg.url + '/start', {
              method: 'POST',
              headers: { Authorization: 'Bearer ' + helperToken, 'Content-Type': 'application/json' },
              body: '{}',
              redirect: 'error',
              signal: AbortSignal.timeout(25000),
            });
            hJson = await hRes.json().catch(() => ({}));
          } catch {
            return send(res, 502, { ok: false, code: 'helper_unreachable', message: 'Could not reach the renew helper on that box.' });
          }
          const validUrl = hRes.ok && hJson && hJson.ok ? validateAuthorizeUrl(hJson.url) : null;
          const helperAttemptId = hJson && typeof hJson.attemptId === 'string' && hJson.attemptId.length >= 16 && hJson.attemptId.length <= 128 ? hJson.attemptId : null;
          if (!validUrl || !helperAttemptId) {
            return send(res, 502, { ok: false, code: 'helper_error', message: (hJson && typeof hJson.message === 'string' && hJson.message.slice(0, 200)) || 'The box helper did not return a valid Anthropic sign-in link.' });
          }
          for (const [k, v] of renewAttempts) {
            if (v.box === box) renewAttempts.delete(k);
          }
          if (renewAttempts.size >= 64) {
            const oldest = renewAttempts.keys().next().value;
            if (oldest) renewAttempts.delete(oldest);
          }
          const prevRow = app.store.claudeAuth.get(box);
          const prevExpiresAt = prevRow && prevRow.loggedIn !== false && Number.isFinite(prevRow.expiresAt) ? prevRow.expiresAt : null;
          const wasSignedOut = hJson.wasSignedOut === true;
          const boardAttemptId = randomBytes(16).toString('hex');
          const expiresAt = at + caCfg.attemptTtlMs;
          renewAttempts.set(boardAttemptId, { box, helperAttemptId, prevExpiresAt, wasSignedOut, expiresAt, human: actor.name });
          return send(res, 200, { ok: true, attemptId: boardAttemptId, url: validUrl, expiresAt, wasSignedOut });
        }

        if (action === 'complete') {
          const attemptId = typeof body.attemptId === 'string' ? body.attemptId : '';
          const trimmedCode = typeof body.code === 'string' ? body.code.trim() : '';
          if (!CODE_RE.test(trimmedCode)) {
            return send(res, 400, { ok: false, code: 'bad_code', message: 'Paste the code from Anthropic with no spaces or line breaks.' });
          }
          const att = renewAttempts.get(attemptId);
          if (!att || att.box !== box || att.human !== actor.name || att.expiresAt <= at) {
            if (att) renewAttempts.delete(attemptId);
            return send(res, 409, { ok: false, code: 'no_attempt', message: 'That sign-in attempt has expired or was already used. Tap Renew to start a fresh link.' });
          }
          // Single-use: consume immediately before forwarding to helper.
          renewAttempts.delete(attemptId);
          let hRes, hJson;
          try {
            hRes = await fetchFn(boxCfg.url + '/complete', {
              method: 'POST',
              headers: { Authorization: 'Bearer ' + helperToken, 'Content-Type': 'application/json' },
              body: JSON.stringify({ attemptId: att.helperAttemptId, code: trimmedCode }),
              redirect: 'error',
              signal: AbortSignal.timeout(30000),
            });
            hJson = await hRes.json().catch(() => ({}));
          } catch {
            return send(res, 502, { ok: false, code: 'helper_unreachable', message: 'Could not reach the renew helper on that box.' });
          }
          if (!hRes.ok || !hJson || !hJson.ok) {
            const errCode = hJson && typeof hJson.code === 'string' ? hJson.code : 'login_failed';
            if (errCode === 'account_changed') {
              return send(res, 502, {
                ok: false,
                code: 'account_changed',
                message: 'Account changed: sign-in used a different Claude account than this box was using. Sign in with the box\'s original account and try again.',
              });
            }
            return send(res, hRes.status === 409 ? 409 : hRes.status === 502 ? 502 : 400, {
              ok: false,
              code: errCode,
              message: 'Sign-in did not complete. Tap Renew to start a fresh link and try again.',
            });
          }
          const doneNow = now();
          const expiresAt = typeof hJson.expiresAt === 'number' && Number.isFinite(hJson.expiresAt) ? Math.round(hJson.expiresAt) : null;
          if (hJson.loggedIn !== true || expiresAt === null || expiresAt <= doneNow || expiresAt > doneNow + MAX_EXPIRY_MS) {
            return send(res, 502, {
              ok: false,
              code: 'status_unverified',
              message: 'Sign-in did not verify a valid future expiry date. Tap Renew to try again.',
            });
          }
          const checkedAt = Number.isFinite(hJson.checkedAt) ? Math.round(hJson.checkedAt) : doneNow;
          const rec = app.recordClaudeRenew(box, { loggedIn: true, expiresAt, checkedAt }, doneNow, { baselineExpiresAt: att.prevExpiresAt });
          if (!rec.ok) {
            return send(res, 502, { ok: false, code: rec.code, message: rec.message });
          }
          const wasSignedOut = hJson.wasSignedOut === true || att.wasSignedOut === true;
          return send(res, 200, { ok: true, box, loggedIn: true, expiresAt: rec.expiresAt, checkedAt: rec.checkedAt, wasSignedOut });
        }

        if (action === 'cancel') {
          const attemptId = typeof body.attemptId === 'string' ? body.attemptId : '';
          const att = attemptId ? renewAttempts.get(attemptId) : null;
          if (att && att.box === box && att.human === actor.name) {
            renewAttempts.delete(attemptId);
            await fetchFn(boxCfg.url + '/cancel', {
              method: 'POST',
              headers: { Authorization: 'Bearer ' + helperToken, 'Content-Type': 'application/json' },
              body: JSON.stringify({ attemptId: att.helperAttemptId }),
              redirect: 'error',
              signal: AbortSignal.timeout(5000),
            }).catch(() => {});
          }
          return send(res, 200, { ok: true });
        }
      }
      if (path === '/api/screens' || path.startsWith('/api/screens/')) {
        const at = now();
        const isHumanCookie = !!(actor && actor.role === 'human' && via === 'cookie');
        const isVoiceFeed = !!(actor && actor.role === 'call_feed' && via === 'token');
        const activeHouseIds = new Set();
        for (const entry of [...houseStreams]) {
          if (entry.res.writableEnded) { dropHouseStream(entry); continue; }
          activeHouseIds.add(entry.screenId);
        }
        const activeStreamByHash = new Map();
        for (const entry of [...shipStreams]) {
          if (entry.res.writableEnded || !entry.session || !app.store.human.verify(entry.session, at)) {
            dropStream(shipStreams, entry);
            continue;
          }
          const prev = activeStreamByHash.get(entry.sessionHash);
          if (!prev || entry.connectedAt >= prev.connectedAt) activeStreamByHash.set(entry.sessionHash, entry);
        }
        const sessionIsLocked = (s) => Boolean(s.lockedAt != null || (s.isStation && !isCallActive() && at - (s.lastActive ?? s.created) >= stationIdleMs));
        const hisDisplayName = (s) => s.screenName || s.label || ('Browser ' + s.sid.slice(0, 6));

        if (path === '/api/screens' && req.method === 'GET') {
          if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in first' });
          if (!isHumanCookie && !isVoiceFeed) return send(res, 403, { ok: false, code: 'role', message: 'only the signed-in human or call desk may list screens' });
          const houseList = app.store.houseScreens.list(at, houseInactivityMs).map((s) => ({
            ...s,
            online: activeHouseIds.has(s.id),
            hasSharedDrawing: Boolean(houseShares.get(s.id)),
          }));
          const rawHis = isHumanCookie ? app.store.human.listSessions(actor.name, at) : app.store.human.listAllSessions(at);
          const hisList = rawHis.map((s) => {
            const live = activeStreamByHash.get(s.hash);
            const locked = sessionIsLocked(s);
            return {
              sid: s.sid,
              name: hisDisplayName(s),
              screenName: s.screenName || '',
              label: s.label || '',
              isStation: !!s.isStation,
              locked,
              online: Boolean(live && !locked),
              room: live && !locked ? live.room : '',
              current: isHumanCookie && s.hash === sessionHash,
            };
          });
          if (isVoiceFeed) {
            // Least-privilege list for voice: short names, rooms, and online state only (no IPs, no pending codes, no human name).
            const screens = [
              ...houseList.map((s) => ({ id: s.id, kind: 'house', name: s.name, room: s.room, online: s.online })),
              ...hisList.filter((s) => !s.locked).map((s) => ({ id: s.sid, kind: 'his', name: s.name, room: s.room, online: s.online })),
            ];
            return send(res, 200, { ok: true, screens });
          }
          return send(res, 200, { ok: true, pending: housePairing.listPending(at), houseScreens: houseList, hisScreens: hisList });
        }

        if (path === '/api/screens/move' && req.method === 'POST') {
          if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in first' });
          if (!isHumanCookie && !isVoiceFeed) {
            return send(res, 403, { ok: false, code: 'role', message: 'only the signed-in human or call desk may move rooms on screens' });
          }
          // Server-enforced rule (T516): private drawings or content NEVER go to a wall screen by voice.
          if (isVoiceFeed && hasForbiddenVoiceContent(body)) {
            return send(res, 403, {
              ok: false,
              code: 'human_tap_required',
              message: 'Putting a private drawing or content on a wall screen takes a tap on your own signed-in screen, never a voice command.',
            });
          }
          const targetRoom = parseSpokenRoom(body.room);
          if (!targetRoom) {
            return send(res, 400, { ok: false, code: 'bad_room', message: 'room must be Bridge, Log Room, Projects, Engineering, or Crew Quarters' });
          }
          const roomMeta = SHIP_ROOMS.find((r) => r.id === targetRoom) || SHIP_ROOMS[0];
          const rawScreen = typeof body.screen === 'string' ? body.screen.trim() : '';
          const houseList = app.store.houseScreens.list(at, houseInactivityMs);
          const rawHis = isHumanCookie ? app.store.human.listSessions(actor.name, at) : app.store.human.listAllSessions(at);

          if (!rawScreen) {
            // "Show Logs" (no screen named): collect distinct open, unlocked His screens.
            const liveByHash = new Map();
            for (const e of [...activeStreamByHash.values()]) {
              if (isHumanCookie && e.humanName !== actor.name) continue;
              if (stationLockFor(e.session, at).locked) continue;
              liveByHash.set(e.sessionHash, e);
            }
            const unlockedLive = [...liveByHash.values()].sort((a, b) => b.connectedAt - a.connectedAt);
            if (unlockedLive.length === 0) {
              return send(res, 404, { ok: false, code: 'no_active_screen', message: "That screen isn't in view. Look at it once, then ask again." });
            }
            if (isVoiceFeed && unlockedLive.length > 1) {
              const names = unlockedLive.map((e) => {
                const sesObj = rawHis.find((s) => s.hash === e.sessionHash);
                return sesObj ? hisDisplayName(sesObj) : 'Ship';
              });
              return send(res, 409, {
                ok: false,
                code: 'which_screen',
                message: `More than one screen is open (${names.join(', ')}). Say which screen to move.`,
                available: names,
              });
            }
            const chosen = unlockedLive[0];
            const sesObj = rawHis.find((s) => s.hash === chosen.sessionHash);
            const delivered = pushShipRoom(chosen.sessionHash, targetRoom, isVoiceFeed ? 'voice' : 'tap');
            return send(res, 200, {
              ok: true,
              kind: 'his',
              screen: { id: chosen.sessionHash.slice(0, 12), name: sesObj ? hisDisplayName(sesObj) : 'Ship', room: targetRoom, roomLabel: roomMeta.label, delivered },
            });
          }

          const needle = rawScreen.toLowerCase();
          const rawHouseMatches = houseList.filter((s) => s.id.toLowerCase() === needle || s.name.trim().toLowerCase() === needle);
          const rawHisMatches = rawHis.filter((s) => s.sid.toLowerCase() === needle || hisDisplayName(s).trim().toLowerCase() === needle);
          const onlineHouseMatches = rawHouseMatches.filter((s) => activeHouseIds.has(s.id));
          const onlineHisMatches = rawHisMatches.filter((s) => activeStreamByHash.has(s.hash) && !sessionIsLocked(s));
          const useOnline = (onlineHouseMatches.length + onlineHisMatches.length) > 0;
          const houseMatches = useOnline ? onlineHouseMatches : rawHouseMatches;
          const hisMatches = useOnline ? onlineHisMatches : rawHisMatches;
          const totalMatches = houseMatches.length + hisMatches.length;
          if (totalMatches === 0) {
            const avail = [...houseList.map((s) => s.name), ...rawHis.filter((s) => !sessionIsLocked(s)).map(hisDisplayName)];
            return send(res, 404, { ok: false, code: 'screen_not_found', message: `No screen named "${rawScreen}".`, available: avail });
          }
          if (totalMatches > 1) {
            return send(res, 409, { ok: false, code: 'screen_ambiguous', message: `More than one screen is named "${rawScreen}". Rename one on /screens first.` });
          }
          if (houseMatches.length === 1) {
            const target = houseMatches[0];
            const updated = app.store.houseScreens.setRoom(target.id, targetRoom);
            if (!updated) return send(res, 404, { ok: false, code: 'not_found', message: 'no such active House screen' });
            const delivered = await pushHouseUpdate(target.id);
            return send(res, 200, { ok: true, kind: 'house', screen: { id: updated.id, name: updated.name, room: updated.room, roomLabel: roomMeta.label, delivered } });
          }
          const targetHis = hisMatches[0];
          if (sessionIsLocked(targetHis)) {
            return send(res, 409, { ok: false, code: 'station_locked', message: 'That station screen is locked. Unlock it directly on that screen first.' });
          }
          const delivered = pushShipRoom(targetHis.hash, targetRoom, isVoiceFeed ? 'voice' : 'tap');
          return send(res, 200, {
            ok: true,
            kind: 'his',
            screen: { id: targetHis.sid, name: hisDisplayName(targetHis), room: targetRoom, roomLabel: roomMeta.label, delivered },
            ...(delivered === 0 ? { message: "That screen isn't in view. Look at it once, then ask again." } : {}),
          });
        }

        const duplicateScreenNameWarning = (name, { excludeHouseId = null, excludeSid = null, atNow, humanName }) => {
          const needle = String(name || '').trim().toLowerCase();
          if (!needle) return null;
          const dupHouse = app.store.houseScreens.list(atNow, houseInactivityMs)
            .some((s) => s.id !== excludeHouseId && s.name.trim().toLowerCase() === needle);
          const dupHis = app.store.human.listSessions(humanName, atNow)
            .some((s) => s.sid !== excludeSid && (s.screenName || s.label || ('Browser ' + s.sid.slice(0, 6))).trim().toLowerCase() === needle);
          if (!dupHouse && !dupHis) return null;
          return `Another screen is already named "${String(name).trim()}". Voice moves to that name will ask you to rename one first.`;
        };

        const renameHisMatch = /^\/api\/screens\/([0-9a-f]{12})\/name$/.exec(path);
        if (renameHisMatch && req.method === 'POST') {
          if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in on a browser first' });
          if (!isHumanCookie) return send(res, 403, { ok: false, code: 'role', message: 'only the signed-in human may name screens' });
          const resRen = app.store.human.renameSessionBySid(renameHisMatch[1], actor.name, body.name);
          if (!resRen) return send(res, 400, { ok: false, code: 'bad_request', message: 'invalid screen id' });
          if (!resRen.ok) return send(res, resRen.code === 'not_found' ? 404 : 400, resRen);
          const warning = duplicateScreenNameWarning(resRen.screenName, { excludeSid: renameHisMatch[1], atNow: at, humanName: actor.name });
          return send(res, 200, warning ? { ...resRen, duplicateName: true, warning } : resRen);
        }
        return send(res, 404, { ok: false, code: 'not_found', message: 'no such screens endpoint' });
      }
      if (path === '/api/house-screens' || path.startsWith('/api/house-screens/')) {
        const at = now();
        const isHumanCookie = !!(actor && actor.role === 'human' && via === 'cookie');
        const isVoiceFeed = !!(actor && actor.role === 'call_feed' && via === 'token');

        if (path === '/api/house-screens' && req.method === 'GET') {
          if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in on a browser first' });
          if (!isHumanCookie) return send(res, 403, { ok: false, code: 'role', message: 'only the signed-in human manages House screens' });
          const screens = app.store.houseScreens.list(at, houseInactivityMs).map((s) => ({
            ...s,
            hasSharedDrawing: Boolean(houseShares.get(s.id)),
          }));
          return send(res, 200, { ok: true, pending: housePairing.listPending(at), screens });
        }

        const pairMatch = /^\/api\/house-screens\/pair\/([^/]+)\/(approve|deny)$/.exec(path);
        if (pairMatch && req.method === 'POST') {
          if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in on a browser first' });
          if (!isHumanCookie) return send(res, 403, { ok: false, code: 'role', message: 'only the signed-in human may approve or deny House screens' });
          const reqId = decodeURIComponent(pairMatch[1]);
          if (pairMatch[2] === 'deny') {
            const d = housePairing.deny(reqId, at);
            return send(res, d.ok ? 200 : (d.status || 404), d);
          }
          const approved = housePairing.approve({
            requestId: reqId,
            code: body.code,
            name: body.name,
            room: body.room,
            approvedBy: actor.name,
            at,
            createScreen: (args) => app.store.houseScreens.create(args),
          });
          return send(res, approved.ok ? 200 : (approved.status || 400), approved);
        }

        const scrMatch = /^\/api\/house-screens\/([^/]+)\/(revoke|room|name|share|unshare)$/.exec(path);
        if (scrMatch && req.method === 'POST') {
          const screenId = decodeURIComponent(scrMatch[1]);
          const action = scrMatch[2];
          if (action === 'name') {
            if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in on a browser first' });
            if (!isHumanCookie) return send(res, 403, { ok: false, code: 'role', message: 'only the signed-in human may rename a House screen' });
            const renamed = app.store.houseScreens.rename(screenId, body.name);
            if (!renamed.ok) return send(res, renamed.code === 'not_found' ? 404 : 400, renamed);
            await pushHouseUpdate(screenId);
            const needle = renamed.screen.name.trim().toLowerCase();
            const dupHouse = app.store.houseScreens.list(at, houseInactivityMs)
              .some((s) => s.id !== screenId && s.name.trim().toLowerCase() === needle);
            const dupHis = app.store.human.listSessions(actor.name, at)
              .some((s) => (s.screenName || s.label || ('Browser ' + s.sid.slice(0, 6))).trim().toLowerCase() === needle);
            const warning = (dupHouse || dupHis)
              ? `Another screen is already named "${renamed.screen.name}". Voice moves to that name will ask you to rename one first.`
              : null;
            return send(res, 200, warning ? { ...renamed, duplicateName: true, warning } : renamed);
          }
          if (action === 'share' || action === 'unshare') {
            if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in on a browser first' });
            if (!isHumanCookie) {
              return send(res, 403, {
                ok: false,
                code: 'human_tap_required',
                message: 'Putting a private drawing on a wall screen takes a tap on your own signed-in screen, never a voice command or token.',
              });
            }
            const sc = app.store.houseScreens.byId(screenId, houseInactivityMs);
            if (!sc || sc.revokedAt != null) return send(res, 404, { ok: false, code: 'not_found', message: 'no such active House screen' });
            if (action === 'unshare') {
              houseShares.clear(screenId);
              await pushHouseUpdate(screenId);
              return send(res, 200, { ok: true });
            }
            const drawing = buildSharedDrawing(body, actor.name, at);
            if (!drawing) return send(res, 400, { ok: false, code: 'bad_drawing', message: 'provide a title with widgets, html, or body text to share' });
            houseShares.set(screenId, drawing);
            await pushHouseUpdate(screenId);
            return send(res, 200, { ok: true, sharedDrawing: drawing });
          }
          if (action === 'room') {
            if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in first' });
            if (!isHumanCookie && !isVoiceFeed) {
              return send(res, 403, { ok: false, code: 'role', message: 'only the signed-in human or call desk may move a House screen between rooms' });
            }
            if (isVoiceFeed && hasForbiddenVoiceContent(body)) {
              return send(res, 403, {
                ok: false,
                code: 'human_tap_required',
                message: 'Putting a private drawing or content on a wall screen takes a tap on your own signed-in screen, never a voice command.',
              });
            }
            const nextRoom = parseSpokenRoom(body.room);
            if (!nextRoom) return send(res, 400, { ok: false, code: 'bad_room', message: 'room must be bridge, logs, projects, engineering, or crew' });
            const updated = app.store.houseScreens.setRoom(screenId, nextRoom);
            if (!updated) return send(res, 404, { ok: false, code: 'not_found', message: 'no such active House screen' });
            const delivered = await pushHouseUpdate(screenId);
            return send(res, 200, { ok: true, screen: { ...updated, delivered } });
          }
          if (action === 'revoke') {
            if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in on a browser first' });
            if (!isHumanCookie) return send(res, 403, { ok: false, code: 'role', message: 'only the signed-in human may cut off a House screen' });
            const rev = app.store.houseScreens.revoke(screenId, at);
            housePairing.dropApprovedForScreen(screenId);
            houseShares.clear(screenId);
            revokeHouseStreams(screenId);
            if (!rev) return send(res, 404, { ok: false, code: 'not_found', message: 'no such active House screen' });
            return send(res, 200, { ok: true, revoked: rev });
          }
        }
        return send(res, 404, { ok: false, code: 'not_found', message: 'no such house-screens endpoint' });
      }
      if (path === '/api/reports/opened' && req.method === 'POST') {
        if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in on a browser first' });
        if (actor.role !== 'human' || via !== 'cookie') return send(res, 403, { ok: false, code: 'role', message: 'only the signed-in human may mark reports opened' });
        const key = typeof body?.key === 'string' ? body.key.trim() : '';
        if (!app.markMediaOpened(actor.name, key)) return send(res, 400, { ok: false, code: 'bad_request', message: 'invalid report or episode key' });
        return send(res, 200, { ok: true });
      }
      const apiActor = stationState.isStation ? { ...actor, isStation: true } : actor;
      const r = app.api(apiActor, req.method, path + url.search, body);
      if (r.outward === true) {
        const json = JSON.stringify(r.body);
        res.writeHead(r.status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(json),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        });
        return res.end(json);
      }
      // ?download=1 on a file he can already see: the same bytes, offered to keep instead of shown in place
      if (r.bytes !== undefined || r.file !== undefined) return sendFile(req, res, r, url.searchParams.get('download') === '1');
      if (r.text !== undefined) { res.writeHead(r.status, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(r.text); }
      return send(res, r.status, r.body);
    }

    // pages: the human's
    if (req.method !== 'GET') return send(res, 405, { ok: false, code: 'get_only', message: 'pages are read with GET' });
    if (!isHumanTransportAllowed(req)) return send(res, 403, views.meshOnly(cfg.publicUrl || ''));
    if (!actor || actor.role !== 'human') {
      if (FILE_FRAME_RE.test(path)) {
        if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in on a browser first' });
        return send(res, 403, { ok: false, code: 'role', message: 'only the signed-in human may open attached file frames' });
      }
      if (path === '/window.js' || path === '/window.css') {
        if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in on a browser to open the bridge window' });
        return send(res, 403, { ok: false, code: 'role', message: 'only the signed-in human may open the bridge window' });
      }
      const isShipRoute = path === '/ship' || path.startsWith('/ship/') || path === '/ship.js' || path === '/ship.css';
      if (isShipRoute && (path === '/ship/events' || path === '/ship.js' || path === '/ship.css' || actor)) {
        if (!actor) return send(res, 401, { ok: false, code: 'no_auth', message: 'sign in on a browser to open the ship shell' });
        const roleMsg = actor.role === 'call_feed'
          ? 'a call_feed token only feeds, clears and reads typed call messages'
          : actor.role === 'viewer'
            ? 'a spectator token cannot open signed-in ship rooms'
            : `a ${actor.role} token cannot open signed-in ship rooms`;
        return send(res, 403, views.signedOut(roleMsg));
      }
      const retry = !actor && via === null ? sameBoardRetry(req.url, url) : '';
      const door = doorFor(req);
      const hasPasskeys = !actor && app.store.passkeys.countActive() > 0;
      const nextPath = isSafeLocalPage(req.url, url) ? (stripRetryParam(req.url, url) || (url.pathname + url.search)) : '/';
      return send(res, actor ? 403 : 401, views.signedOut(actor ? 'Pages are for the human. Seats use /api and /mcp.' : '', { retry, passkeyDoor: door, hasPasskeys, nextPath, broadcastSignedOut: !actor }));
    }
    if (path === '/events') return events(req, res, actor, session, sessionHash);
    if (path === '/call/events') {
      if (!callCfg.enabled) return send(res, 404, views.signedOut('Not found.'));
      return callEvents(req, res, actor, session, sessionHash);
    }
    if (path === '/ship/events') {
      if (via !== 'cookie') return send(res, 403, { ok: false, code: 'role', message: 'ship events require a signed-in browser session' });
      return shipEvents(req, res, actor, session, sessionHash, stationState, url.searchParams.get('room') || 'bridge', url.searchParams.get('view') === 'house');
    }
    if (path === '/house-screens.js') {
      if (via !== 'cookie') return send(res, 403, { ok: false, code: 'role', message: 'House screen management requires a signed-in browser session' });
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      return res.end(HOUSE_ADMIN_JS);
    }
    if (path === '/house-screens.css') {
      if (via !== 'cookie') return send(res, 403, { ok: false, code: 'role', message: 'House screen management requires a signed-in browser session' });
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      return res.end(HOUSE_ADMIN_CSS);
    }
    if (path === '/house-screens' || path === '/house-screens/' || path === '/screens' || path === '/screens/') {
      if (via !== 'cookie') return send(res, 403, { ok: false, code: 'role', message: 'Screen management requires a signed-in browser session' });
      return send(res, 200, houseAdminPageHtml({ humanName: actor.name }), {
        'Content-Security-Policy': HOUSE_ADMIN_CSP,
        'Cache-Control': 'private, no-store',
      });
    }
    if (path === '/window.js') {
      if (via !== 'cookie') return send(res, 403, { ok: false, code: 'role', message: 'bridge window requires a signed-in browser session' });
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      return res.end(WINDOW_JS);
    }
    if (path === '/window.css') {
      if (via !== 'cookie') return send(res, 403, { ok: false, code: 'role', message: 'bridge window requires a signed-in browser session' });
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      return res.end(WINDOW_CSS);
    }
    if (path === '/lounge.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      return res.end(LOUNGE_JS + '\n;' + REPORTS_SIGNOUT_SCRIPT);
    }
    if (path === '/lounge.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      return res.end(LOUNGE_CSS);
    }
    if (path === '/deck.js') {
      if (via !== 'cookie') return send(res, 403, { ok: false, code: 'role', message: 'deck requires a signed-in browser session' });
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      return res.end(DECK_JS + '\n;' + REPORTS_SIGNOUT_SCRIPT);
    }
    if (path === '/deck.css') {
      if (via !== 'cookie') return send(res, 403, { ok: false, code: 'role', message: 'deck requires a signed-in browser session' });
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      return res.end(DECK_CSS);
    }
    const deckArtM = /^\/deck\/art\/(\d+)$/.exec(path);
    if (deckArtM) {
      if (via !== 'cookie') return send(res, 403, { ok: false, code: 'role', message: 'deck requires a signed-in browser session' });
      const art = theme.readDeckArt(Number(deckArtM[1]));
      if (!art) return send(res, 404, views.signedOut('Not found.'));
      res.writeHead(200, {
        'Content-Type': art.type,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      });
      return res.end(art.bytes);
    }
    const deckTrackM = /^\/deck\/tracks\/(\d+)$/.exec(path);
    if (deckTrackM) {
      if (via !== 'cookie') return send(res, 403, { ok: false, code: 'role', message: 'deck requires a signed-in browser session' });
      const tr = theme.readDeckTrack(Number(deckTrackM[1]));
      if (!tr) return send(res, 404, views.signedOut('Not found.'));
      const size = tr.size;
      const head = {
        'Content-Type': tr.type,
        'Cache-Control': 'private, no-store',
        'Accept-Ranges': 'bytes',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Content-Disposition': `inline; filename="track-${tr.idx}${tr.ext}"`,
      };
      let from = 0; let to = size - 1; let status = 200;
      const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
      if (req.headers.range !== undefined) {
        if (!range || (range[1] === '' && range[2] === '')) { res.writeHead(416, { ...head, 'Content-Range': `bytes */${size}` }); return res.end(); }
        if (range[1] === '') { from = Math.max(0, size - Number(range[2])); } else { from = Number(range[1]); if (range[2] !== '') to = Math.min(Number(range[2]), size - 1); }
        if (from > to || from >= size) { res.writeHead(416, { ...head, 'Content-Range': `bytes */${size}` }); return res.end(); }
        status = 206; head['Content-Range'] = `bytes ${from}-${to}/${size}`;
      }
      res.writeHead(status, { ...head, 'Content-Length': to - from + 1 });
      return streamExactRange(res, tr.file, from, to);
    }
    if (path === '/deck' || path === '/deck/') {
      if (via !== 'cookie') return send(res, 403, { ok: false, code: 'role', message: 'deck requires a signed-in browser session' });
      const snap = buildDeckSnapshot(app, theme, callHub, now());
      return send(res, 200, deckPage(snap, actor, { hasThemeStyle: theme.hasStyle() }), {
        'Content-Security-Policy': DECK_CSP,
        'Cache-Control': 'private, no-store',
      });
    }
    if (path === '/ship.js') {
      if (via !== 'cookie') return send(res, 403, { ok: false, code: 'role', message: 'ship pages require a signed-in browser session' });
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      return res.end(SHIP_JS);
    }
    if (path === '/ship.css') {
      if (via !== 'cookie') return send(res, 403, { ok: false, code: 'role', message: 'ship pages require a signed-in browser session' });
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      return res.end(SHIP_CSS);
    }
    if (path === '/call.js') {
      if (!callCfg.enabled) return send(res, 404, views.signedOut('Not found.'));
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      return res.end(CALL_JS);
    }
    if (path === '/call.css') {
      if (!callCfg.enabled) return send(res, 404, views.signedOut('Not found.'));
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      return res.end(CALL_CSS);
    }
    if (path.startsWith('/theme/')) {
      if (path === '/theme/style.css') {
        const css = theme.readStyle();
        return css ? sendThemeAsset(res, css) : send(res, 404, views.signedOut('Not found.'));
      }
      if (path === '/theme/backdrop') {
        const bg = theme.readBackdrop();
        return bg ? sendThemeAsset(res, bg) : send(res, 404, views.signedOut('Not found.'));
      }
      if (path.startsWith('/theme/seats/')) {
        let name = '';
        try { name = decodeURIComponent(path.slice('/theme/seats/'.length)); } catch { name = ''; }
        const img = theme.readSeatPortrait(name);
        return img ? sendThemeAsset(res, img) : send(res, 404, views.signedOut('Not found.'));
      }
      if (path.startsWith('/theme/classic/')) {
        let name = '';
        try { name = decodeURIComponent(path.slice('/theme/classic/'.length)); } catch { name = ''; }
        const img = theme.readSeatClassicPortrait(name);
        return img ? sendThemeAsset(res, img) : send(res, 404, views.signedOut('Not found.'));
      }
      return send(res, 404, views.signedOut('Not found.'));
    }
    const repAudio = /^\/reports\/([^/]+)\/audio$/.exec(path);
    if (repAudio) {
      let day = '';
      try { day = decodeURIComponent(repAudio[1]); } catch { return send(res, 404, views.signedOut('Not found.')); }
      const audio = app.reportAudio(day);
      if (!audio) return send(res, 404, views.signedOut('No audio for this report.'));
      app.markMediaOpened(actor.name, 'report:' + audio.day);
      return sendReportAudio(req, res, audio);
    }
    const repFreeAudio = /^\/reports\/([^/]+)\/free-audio$/.exec(path);
    if (repFreeAudio) {
      let day = '';
      try { day = decodeURIComponent(repFreeAudio[1]); } catch { return send(res, 404, views.signedOut('Not found.')); }
      const audio = app.reportFreeAudio(day);
      if (!audio) return send(res, 404, views.signedOut('No free-time audio for this report.'));
      app.markMediaOpened(actor.name, 'report:' + audio.day);
      return sendReportAudio(req, res, audio);
    }
    const logAudio = /^\/reports\/log\/(T\d+)\/audio$/i.exec(path);
    if (logAudio) {
      const audio = app.episodeAudio(logAudio[1]);
      if (!audio) return send(res, 404, views.signedOut('No such crew log.'));
      app.markMediaOpened(actor.name, 'log:' + audio.id);
      return sendReportAudio(req, res, audio);
    }
    const clean = stripRetryParam(req.url, url);
    if (clean) return send(res, 303, '', { Location: clean });
    if (path === '/window' || path === '/window/') {
      if (via !== 'cookie') return send(res, 403, { ok: false, code: 'role', message: 'bridge window requires a signed-in browser session' });
      return send(res, 200, windowPageHtml(), {
        'Content-Security-Policy': WINDOW_CSP,
        'Cache-Control': 'private, no-store',
      });
    }
    if (path === '/call' || path === '/call/') {
      if (!callCfg.enabled) return send(res, 404, views.signedOut('Not found.'));
      return send(res, 200, callPageHtml({ hasThemeStyle: theme.hasStyle(), isStation: stationState.isStation }), {
        'Content-Security-Policy': CALL_CSP,
        'Cache-Control': 'private, no-store',
      });
    }
    if (path === '/ship' || path.startsWith('/ship/')) {
      const room = parseShipRoom(path);
      if (!room) return send(res, 404, views.signedOut('No such room.'));
      return send(res, 200, shipPageHtml({
        room,
        humanName: actor.name,
        isStation: stationState.isStation,
        hasThemeStyle: theme.hasStyle(),
        passkeyDoor: doorFor(req),
        hasPasskeys: app.store.passkeys.countActive() > 0,
        callEnabled: callCfg.enabled,
      }), {
        'Content-Security-Policy': SHIP_CSP,
        'Cache-Control': 'private, no-store',
      });
    }
    const ownScreen = Boolean(via === 'cookie' && actor && actor.role === 'human' && !stationState.isStation && !stationState.locked);
    if (path === '/reports' || path === '/reports/') {
      if (url.searchParams.has('signed-in')) {
        res.writeHead(200, { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
        return res.end();
      }
      const view = app.reportsView({ showAll: url.searchParams.get('all') === '1', includeReplies: ownScreen });
      if (url.searchParams.get('view') === 'lounge') {
        const allDays = [view.current, ...(view.older || [])].filter(Boolean);
        const audioDay = allDays.find((d) => !d.broken && !d.freeOnly && d.hasAudio) || view.current;
        if (audioDay && audioDay.day && !audioDay.broken) app.markMediaOpened(actor.name, 'report:' + audioDay.day);
        const crewProfiles = theme.readCrewProfiles();
        const knownSeats = new Set([...app.store.tokens.list().map((t) => t.name).filter(Boolean), ...crewProfiles.keys()]);
        return send(res, 200, loungePage(view, {
          hasPortrait: (seat) => theme.hasSeatPortrait(seat),
          crewProfiles,
          readAudioChapters: (sha) => theme.readAudioChapters(sha),
          knownSeats,
          asksBySeat: loungeAsksBySeat(app, now()),
          isStation: stationState.isStation,
        }), { 'Content-Security-Policy': LOUNGE_CSP, 'Cache-Control': 'private, no-store' });
      }
      if (view.current && view.current.day && !view.current.broken) app.markMediaOpened(actor.name, 'report:' + view.current.day);
      return send(res, 200, reportsPage(view, {
        hasStyle: theme.hasStyle(),
        hasBackdrop: theme.hasBackdrop(),
        hasPortrait: (seat) => theme.hasSeatPortrait(seat),
        navLinks,
        ownScreen,
        isStation: stationState.isStation,
      }), { 'Content-Security-Policy': REPORTS_CSP, 'Cache-Control': 'private, no-store' });
    }
    const logPage = /^\/reports\/log\/(T\d+)\/?$/i.exec(path);
    if (logPage) {
      const ep = app.episodeView(logPage[1], { includeReplies: ownScreen });
      if (!ep) return send(res, 404, views.signedOut('No such crew log.'));
      app.markMediaOpened(actor.name, 'log:' + ep.id);
      return send(res, 200, episodePage(ep, {
        hasStyle: theme.hasStyle(),
        hasBackdrop: theme.hasBackdrop(),
        hasPortrait: (seat) => theme.hasSeatPortrait(seat),
        navLinks,
        ownScreen,
        isStation: stationState.isStation,
      }), { 'Content-Security-Policy': REPORTS_CSP, 'Cache-Control': 'private, no-store' });
    }
    if (path.startsWith('/reports/')) {
      let day = '';
      try { day = decodeURIComponent(path.slice('/reports/'.length)); } catch { return send(res, 404, views.signedOut('No such report.')); }
      if (!day || day.includes('/')) return send(res, 404, views.signedOut('No such report.'));
      const view = app.reportsView({ day, showAll: url.searchParams.get('all') === '1', includeReplies: ownScreen });
      if (!view.found) return send(res, 404, views.signedOut('No such report.'));
      if (view.current && view.current.day && !view.current.broken) app.markMediaOpened(actor.name, 'report:' + view.current.day);
      if (url.searchParams.get('view') === 'lounge') {
        const crewProfiles = theme.readCrewProfiles();
        const knownSeats = new Set([...app.store.tokens.list().map((t) => t.name).filter(Boolean), ...crewProfiles.keys()]);
        return send(res, 200, loungePage(view, {
          hasPortrait: (seat) => theme.hasSeatPortrait(seat),
          crewProfiles,
          readAudioChapters: (sha) => theme.readAudioChapters(sha),
          knownSeats,
          asksBySeat: loungeAsksBySeat(app, now()),
          isStation: stationState.isStation,
        }), { 'Content-Security-Policy': LOUNGE_CSP, 'Cache-Control': 'private, no-store' });
      }
      return send(res, 200, reportsPage(view, {
        hasStyle: theme.hasStyle(),
        hasBackdrop: theme.hasBackdrop(),
        hasPortrait: (seat) => theme.hasSeatPortrait(seat),
        navLinks,
        ownScreen,
        isStation: stationState.isStation,
      }), { 'Content-Security-Policy': REPORTS_CSP, 'Cache-Control': 'private, no-store' });
    }
    if (path === '/advisors' || path === '/advisors/') {
      const first = app.firstAdvisorAsk();
      if (first) return send(res, 303, '', { Location: `/advisors/${encodeURIComponent(first)}` });
      return send(res, 200, advisorsEmpty({ hasStyle: theme.hasStyle(), hasBackdrop: theme.hasBackdrop() }), { 'Content-Security-Policy': ADVISORS_CSP });
    }
    if (path.startsWith('/advisors/')) {
      let askId = '';
      try { askId = decodeURIComponent(path.slice('/advisors/'.length)); } catch { askId = ''; }
      const view = app.advisorView(askId, { forStation: stationState.isStation });
      if (!view) return send(res, 404, views.signedOut('No such ask.'));
      return send(res, 200, advisorsPage(view, {
        hasStyle: theme.hasStyle(),
        hasBackdrop: theme.hasBackdrop(),
        hasPortrait: (seat) => theme.hasSeatPortrait(seat),
        canTalk: callCfg.enabled && !stationState.isStation,
        isStation: stationState.isStation,
      }), { 'Content-Security-Policy': ADVISORS_CSP });
    }
    views.setRefs(app.refHref); // this board's tickets and asks are what a "T47" or an "A21" in a note may link to
    views.setForge(app.forgeWeb); // and its forge, where a commit or a pull request named on a ticket with a repo links
    views.setCallEnabled(callCfg.enabled);
    views.setNavLinks(navLinks);
    views.setCollectionNav(ownScreen ? app.store.collection.nav() : null);
    views.setDeckEnabled(ownScreen && theme.hasDeck());
    const viewActor = ownScreen ? { ...actor, ownScreen: true } : { ...actor, isStation: stationState.isStation };
    const x = app.exceptions({ forStation: stationState.isStation });
    x.door = doorView();
    const transportOk = !app.claudeAuthCfg.requireMeshOrHttps || isTransportEncrypted(req);
    if (path === '/') {
      const rawBy = url.searchParams.get('by') || '';
      const by = rawBy === 'project' || rawBy === 'seat' ? rawBy : 'now';
      return send(res, 200, views.home(x, viewActor, { transportOk, by, activeCards: by === 'now' ? null : app.activeCards(now(), { forStation: stationState.isStation }), unopenedMedia: app.unopenedMedia(actor.name) }));
    }
    if (path === '/new') return send(res, 200, views.intake(app.intakeNames(), viewActor));
    if (path === '/crew') return send(res, 200, views.crew(x, viewActor, {
      seatMedia: app.seatLatestMedia(),
      hasPortrait: (seat) => theme.hasSeatPortrait(seat),
      hasClassicPortrait: (seat) => theme.hasSeatClassicPortrait(seat),
      crewProfiles: theme.readCrewProfiles(),
      showClassic: url.searchParams.get('classic') === '1',
    }));
    if (path === '/p') return send(res, 200, views.projects(x, viewActor));
    if (path.startsWith('/p/') || path.startsWith('/s/')) {
      let name = '';
      try { name = decodeURIComponent(path.slice(3)); } catch { name = ''; }
      const v = path.startsWith('/p/') ? app.projectView(name) : app.seatView(name, { forStation: stationState.isStation });
      if (!v) return send(res, 404, views.signedOut(path.startsWith('/p/') ? 'No such project.' : 'No such seat.'));
      return send(res, 200, path.startsWith('/p/') ? views.project(v, viewActor) : views.seat(v, viewActor));
    }
    if (path === '/days') return send(res, 200, views.days(app.daysView(url.searchParams.get('d') || ''), viewActor));
    if (path === '/holdings') return send(res, 200, views.holdings(app.holdingsView(now()), viewActor));
    if (path === '/hub') return send(res, 200, views.hub(app.hubOf(url.searchParams.get('w') || '24h'), viewActor));
    if (path === '/canvas') {
      if (stationState.isStation) {
        return send(res, 200, views.canvas({ stationBlocked: true }, viewActor));
      }
      const canvas = resolveCanvasUrl(cfg, canvasUrlFile);
      const rawSurface = (url.searchParams.get('surface') || '').trim();
      const invalidSurface = rawSurface !== '' && !CANVAS_SURFACE_RE.test(rawSurface);
      const surface = rawSurface === '' ? 'house' : rawSurface;
      const fwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
      const boardHttps = door ? viaDoor(req) : secure || fwdProto === 'https';
      const mixedContent = Boolean(canvas && boardHttps && canvas.protocol === 'http:');
      const listed = canvas ? await fetchCanvasSurfaces(canvas, fetchImpl, canvasAuthHeaders()) : { ok: false, surfaces: [], error: null };
      const headers = canvas && !invalidSurface && !mixedContent
        ? { 'Content-Security-Policy': `${DEFAULT_CSP}; frame-src ${canvas.origin}` }
        : {};
      return send(res, 200, views.canvas({
        canvas,
        surface,
        invalidSurface,
        mixedContent,
        surfaces: listed.surfaces,
        fetchError: canvas && !listed.ok ? listed.error : null,
      }, viewActor), headers);
    }
    if (path === '/usage') return send(res, 200, views.usage(app.usageOf(), viewActor));
    if (path === '/grants' || path === '/sessions') {
      const atNow = now();
      const pkDoor = doorFor(req);
      const pkList = app.store.passkeys.list(actor.name);
      const everCount = app.store.passkeys.countEver(actor.name);
      const freshLinkRequired = pkList.length === 0 && everCount > 0 && !isFreshLinkSession(app.store.human.sessionInfo(session), atNow);
      const sesList = app.store.human.listSessions(actor.name, atNow).map(({ hash: h, ...rest }) => ({ ...rest, current: h === sessionHash }));
      if (path === '/sessions') {
        return send(res, 200, views.sessions({ passkeys: pkList, sessions: sesList, door: pkDoor, freshLinkRequired }, atNow, viewActor));
      }
      return send(res, 200, views.grants([...app.S.grants.values()], atNow, viewActor, [...app.S.projects.values()], {
        claudeAuth: app.claudeAuthOf(),
        transportOk,
        door: x.door,
        passkeys: pkList,
        sessions: sesList,
        passkeyDoor: pkDoor,
        freshLinkRequired,
      }));
    }
    if (path === '/tickets') {
      // what he asked to see: words, a status, a project, a seat. An empty value narrows nothing, so the form can always send all four.
      const get = (k, max) => (url.searchParams.get(k) || '').trim().slice(0, max);
      const pick = { q: get('q', 80), s: get('s', 20), project: get('project', 64), seat: get('seat', 64) };
      const list = [...app.S.tickets.values()].map((t) => app.brief(t));
      return send(res, 200, views.tickets(list, now(), pick, viewActor, [...app.S.projects.values()].map((p) => p.name)));
    }
    if (path.startsWith('/t/')) {
      const fm = /^\/t\/([^/]+)\/files\/([^/]+)(\/frame)?$/.exec(path);
      if (fm) {
        const r = app.readTicketFile(actor, fm[1], fm[2]);
        if (r.status !== 200) {
          if (fm[3]) return send(res, r.status, r.body);
          return send(res, r.status, views.signedOut((r.body && r.body.message) || 'No such file.'));
        }
        const kind = views.viewableFileKind(r.name);
        if (fm[3]) {
          if (kind !== 'html') return send(res, 400, { ok: false, code: 'not_html', message: 'only attached HTML files open in a frame' });
          const read = readViewableText(r);
          if (!read.ok) {
            res.writeHead(read.status, {
              'Content-Type': 'text/plain; charset=utf-8',
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
              'Referrer-Policy': 'no-referrer',
              'Content-Security-Policy': "default-src 'none'; sandbox",
            });
            return res.end(read.message);
          }
          const closed = Buffer.from(closedHtml(read.text), 'utf8');
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Length': closed.length,
            'X-DNS-Prefetch-Control': 'off',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy': HTML_FRAME_CSP,
          });
          return res.end(closed);
        }
        const backHref = safeBackHref(url.searchParams.get('back') || '', `/t/${encodeURIComponent(r.ticket.id)}`);
        if (!kind) {
          return send(res, 200, views.fileView({ ticket: r.ticket, file: r.meta, kind: null, error: 'This file type cannot be opened on the board. Use Download instead.', backHref }, viewActor));
        }
        const read = readViewableText(r);
        if (!read.ok) {
          return send(res, 200, views.fileView({ ticket: r.ticket, file: r.meta, kind, error: read.message, backHref }, viewActor));
        }
        const plainFallback = kind === 'markdown' && read.buf.length > MAX_MD_RENDER_BYTES;
        const renderKind = plainFallback ? 'text' : kind;
        const hasScripts = renderKind === 'html' ? htmlUsesScripts(read.text) : false;
        const headers = renderKind === 'html' ? { 'Content-Security-Policy': `${DEFAULT_CSP}; frame-src 'self'` } : {};
        return send(res, 200, views.fileView({ ticket: r.ticket, file: r.meta, kind: renderKind, text: renderKind === 'html' ? '' : read.text, hasScripts, plainFallback, backHref }, viewActor), headers);
      }
      let id = '';
      try { id = decodeURIComponent(path.slice(3)); } catch { id = ''; }
      // /t/E242 is the epic T242 (T243); the E of a ticket that is not an epic says so
      const found = ticketRef(app.S, id);
      if (found.code === 'not_epic') return send(res, 404, views.signedOut(found.error.charAt(0).toUpperCase() + found.error.slice(1) + '.'));
      const t = found.t;
      if (!t) return send(res, 404, views.signedOut('No such ticket.'));
      return send(res, 200, views.ticket({ ...app.card(t, null, { forStation: stationState.isStation }), told: app.toldOf(t.id, { forStation: stationState.isStation }) }, app.eventsFor(viewActor, t), now(), viewActor));
    }
    return send(res, 404, views.signedOut('No such page.'));
  }

  const handler = (req, res) => {
    onRequest(req, res).catch((err) => {
      (deps.log || console.error)('request failed: ' + (err && err.stack || err));
      if (!res.headersSent) send(res, 500, { ok: false, code: 'server', message: 'the board hit an error' });
    });
  };
  // a client that asks before sending a body is answered by the same handler, which says go on or refuses
  const listenTo = (srv) => { srv.on('checkContinue', handler); return srv; };
  const server = listenTo(createServer(handler));
  const doorServer = door ? listenTo(createServer(handler)) : null;
  if (doorServer) doorServer.on('connection', (s) => doorSockets.add(s));
  const doorView = () => {
    if (!door) return null;
    const cert = certView(now());
    return { origin: door.origin, until: cert ? cert.until : null, days: cert ? cert.days : null, problems: [doorProblem, cert && cert.problem].filter(Boolean) };
  };
  const more = []; // one listener per extra address, all serving the same board
  let timer = null;
  const open = (srv, port, host) => new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(port, host, () => { srv.off('error', reject); resolve(srv.address()); }); });
  return {
    app, server,
    /* `bind` is one address or a list of them (say, a mesh address and a LAN address): each named address is
     * listened on and no other, so the board is reachable by more than one road without opening every interface. */
    async listen(port = cfg.port ?? 8150, host = cfg.bind || '127.0.0.1') {
      const hosts = (Array.isArray(host) ? host : [host]).filter((h) => typeof h === 'string' && h);
      if (!hosts.length) throw new Error('bind names no address');
      const first = await open(server, port, hosts[0]);
      const addresses = [first];
      for (const h of hosts.slice(1)) { const s = listenTo(createServer(handler)); more.push(s); addresses.push(await open(s, first.port, h)); }
      // the door never keeps the board from starting: without it, http serves as before and his page says so
      if (doorServer) {
        try { await openDoor(doorServer, door.socket); } catch (err) { doorProblem = 'the HTTPS door did not open'; (deps.log || console.error)('the HTTPS door did not open: ' + err.message); }
      }
      timer = setInterval(() => app.tick().catch((e) => (deps.log || console.error)('tick failed: ' + e.message)), (cfg.tickSeconds || 20) * 1000);
      timer.unref();
      return { ...first, addresses, door: doorServer && !doorProblem ? door.origin : null };
    },
    close() {
      if (timer) clearInterval(timer);
      if (canvasPollTimer) { clearInterval(canvasPollTimer); canvasPollTimer = null; }
      if (houseCanvasTimer) { clearInterval(houseCanvasTimer); houseCanvasTimer = null; }
      if (callSweepTimer) { clearInterval(callSweepTimer); callSweepTimer = null; }
      if (stationSweepTimer) { clearInterval(stationSweepTimer); stationSweepTimer = null; }
      for (const entry of [...streams]) dropStream(streams, entry);
      for (const entry of [...callStreams]) dropStream(callStreams, entry);
      for (const entry of [...shipStreams]) dropStream(shipStreams, entry);
      for (const entry of [...houseStreams]) dropHouseStream(entry);
      houseShares.clearAll();
      callHub.clear();
      renewAttempts.clear();
      passkeyLoginChallenges.clear();
      passkeyAuthedChallenges.clear();
      passkeyStepUps.clear();
      passkeyLoginHits.clear();
      // a connection someone left open (a body nobody read) must not hold a shutdown: stop listening, then drop them
      const shut = (s) => new Promise((r) => { s.close(() => r()); s.closeAllConnections(); });
      return Promise.all([server, ...more, ...(doorServer ? [doorServer] : [])].map(shut)).then(() => { app.store.close(); });
    },
  };
}
