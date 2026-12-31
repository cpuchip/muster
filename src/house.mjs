/* house.mjs: paired view-only House screens (T515 / T504).
 *
 * Security invariants enforced on the server:
 * - A House screen is NEVER signed in as the human and holds a scoped display token (hst_...)
 *   valid ONLY on /house, /house/state, /house/events, and /house/crew-media/.
 * - Pairing uses a short-lived 6-digit code with global & per-IP open caps, start rate limiting,
 *   and a 3-wrong-tries kill. The pending list sent to the human's phone shows the device address
 *   and name, NEVER the 6-digit code, so the human reads it off the spare monitor and types it in.
 * - Default is HIS-only: only canvas panels explicitly marked audience === "house" (choice widgets
 *   stripped/refused) and Crew Quarters items passed by a second seat through filterHouseRoomItems
 *   ever render; otherwise the screen shows "Nothing for this screen here."
 *   Zero asks, ticket text, private notes, call chat, or human names ever enter a House snapshot.
 * - Putting a private/call drawing on a House screen requires an explicit tap on a signed-in
 *   human browser session (never a bearer token or voice command).
 * - "Cut off now" revokes the display token immediately in SQLite, clears shared drawings, pushes
 *   a revoked event over SSE to wipe the DOM, and refuses every subsequent request with 401.
 * - Offline screens show a notice within 15 s, dim stale panels with their age, and auto-blank
 *   completely after several minutes without reaching the board.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { SEAT_FRAME_STYLE_HASH, SHIP_ROOMS, SHIP_ROOM_IDS, sanitizeSeatHtml, seatFrameSrcdoc } from './ship.mjs';
import { filterHouseRoomItems } from './crew-rooms.mjs';

export const HOUSE_PAIR_TTL_MS = 5 * 60 * 1000;
export const HOUSE_PAIR_CLAIM_GRACE_MS = 60 * 1000;
export const HOUSE_PAIR_MAX_OPEN = 5;
export const HOUSE_PAIR_MAX_PER_IP = 2;
export const HOUSE_PAIR_MAX_ATTEMPTS = 3;
export const HOUSE_PAIR_RATE_WINDOW_MS = 60 * 1000;
export const HOUSE_PAIR_RATE_MAX = 5;

export const HOUSE_INACTIVITY_MS = 7 * 24 * 60 * 60 * 1000;
export const HOUSE_HEARTBEAT_MS = 5000;
export const HOUSE_OFFLINE_NOTICE_MS = 15 * 1000;
export const HOUSE_OFFLINE_BLANK_MS = 5 * 60 * 1000;
export const HOUSE_DEFAULT_STALE_AFTER_S = 180;

export const HOUSE_CSP = `default-src 'none'; script-src 'self'; style-src 'self' '${SEAT_FRAME_STYLE_HASH}'; img-src 'self' data:; connect-src 'self'; frame-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`;
export const HOUSE_ADMIN_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

export const HOUSE_ROOM_SURFACES = {
  bridge: ['house', 'stage', 'bridge'],
  engineering: ['engineering', 'ship', 'bench', 'lab'],
  projects: ['projects'],
  crew: ['crew'],
  logs: ['logs'],
};

const BIDI_CTRL_RE = /[\p{Cc}\p{Cf}]/gu;
const DATA_IMG_RE = /^data:image\/(png|jpeg|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/;
const SAFE_TONES = new Set(['good', 'warn', 'bad', 'info', 'dim']);
const SAFE_STAGE_STATES = new Set(['asleep', 'here', 'idle', 'working', 'thinking', 'quiet', 'done', 'unknown']);
const SAFE_MOODS = new Set(['happy', 'curious', 'stressed', 'focused', 'chill']);

const sha256Hex = (s) => createHash('sha256').update(String(s), 'utf8').digest('hex');

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function eqSecret(a, b) {
  const ba = Buffer.from(String(a ?? ''), 'utf8');
  const bb = Buffer.from(String(b ?? ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export function cleanHouseName(raw, fallback = 'House screen') {
  if (typeof raw !== 'string' || !raw.isWellFormed()) return fallback;
  const cleaned = raw.replace(BIDI_CTRL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
  return cleaned || fallback;
}

export function cleanHouseRoom(raw) {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return SHIP_ROOM_IDS.has(s) ? s : null;
}

const SPOKEN_ROOM_ALIASES = {
  bridge: 'bridge',
  'the bridge': 'bridge',
  log: 'logs',
  logs: 'logs',
  'log room': 'logs',
  'the log room': 'logs',
  project: 'projects',
  projects: 'projects',
  eng: 'engineering',
  engineering: 'engineering',
  crew: 'crew',
  'crew quarters': 'crew',
};

export function parseSpokenRoom(raw) {
  if (typeof raw !== 'string' || !raw.isWellFormed()) return null;
  const norm = raw.replace(BIDI_CTRL_RE, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  if (SHIP_ROOM_IDS.has(norm)) return norm;
  return SPOKEN_ROOM_ALIASES[norm] || null;
}

const FORBIDDEN_VOICE_KEYS = new Set([
  'drawing', 'share', 'shared', 'html', 'widgets', 'widget', 'panel', 'panels',
  'body', 'text', 'private', 'ask', 'asks', 'ticket', 'tickets', 'url', 'src', 'image', 'note',
]);

export function hasForbiddenVoiceContent(body) {
  if (!body || typeof body !== 'object') return false;
  for (const k of Object.keys(body)) {
    if (FORBIDDEN_VOICE_KEYS.has(String(k).toLowerCase())) return true;
  }
  return false;
}

export function formatPairCode(code) {
  const s = String(code || '').replace(/\D/g, '').slice(0, 6);
  return s.length === 6 ? `${s.slice(0, 3)} ${s.slice(3)}` : s;
}

export function makeHousePairing(opts = {}) {
  const now = opts.now || (() => Date.now());
  const ttlMs = Number.isFinite(Number(opts.ttlMs)) && Number(opts.ttlMs) >= 1000 ? Math.floor(Number(opts.ttlMs)) : HOUSE_PAIR_TTL_MS;
  const claimGraceMs = Number.isFinite(Number(opts.claimGraceMs)) && Number(opts.claimGraceMs) >= 1000 ? Math.floor(Number(opts.claimGraceMs)) : HOUSE_PAIR_CLAIM_GRACE_MS;
  const maxOpen = Number.isFinite(Number(opts.maxOpen)) && Number(opts.maxOpen) >= 1 ? Math.floor(Number(opts.maxOpen)) : HOUSE_PAIR_MAX_OPEN;
  const maxPerIp = Number.isFinite(Number(opts.maxPerIp)) && Number(opts.maxPerIp) >= 1 ? Math.floor(Number(opts.maxPerIp)) : HOUSE_PAIR_MAX_PER_IP;
  const maxAttempts = Number.isFinite(Number(opts.maxAttempts)) && Number(opts.maxAttempts) >= 1 ? Math.floor(Number(opts.maxAttempts)) : HOUSE_PAIR_MAX_ATTEMPTS;
  const rateWindowMs = Number.isFinite(Number(opts.rateWindowMs)) && Number(opts.rateWindowMs) >= 1000 ? Math.floor(Number(opts.rateWindowMs)) : HOUSE_PAIR_RATE_WINDOW_MS;
  const rateMax = Number.isFinite(Number(opts.rateMax)) && Number(opts.rateMax) >= 1 ? Math.floor(Number(opts.rateMax)) : HOUSE_PAIR_RATE_MAX;
  const onExpireApproved = typeof opts.onExpireApproved === 'function' ? opts.onExpireApproved : null;

  const requests = new Map(); // requestId -> record
  const hitsByIp = new Map(); // ip -> [timestamps]

  function sweep(at = now()) {
    for (const [id, r] of requests) {
      if (r.status === 'pending' && r.expiresAt <= at) {
        requests.delete(id);
      } else if (r.status === 'approved' && r.claimExpiresAt <= at) {
        requests.delete(id);
        if (onExpireApproved && r.screen && r.screen.id) {
          try { onExpireApproved(r.screen.id, at); } catch {}
        }
      } else if ((r.status === 'denied' || r.status === 'killed') && r.endedAt + 60_000 <= at) {
        requests.delete(id);
      }
    }
    for (const [ip, ts] of hitsByIp) {
      const kept = ts.filter((t) => at - t < rateWindowMs);
      if (kept.length) hitsByIp.set(ip, kept);
      else hitsByIp.delete(ip);
    }
  }

  function start({ suggestedName, clientIp = '', replaceRequestId = '', replacePollSecret = '', at = now() } = {}) {
    sweep(at);
    const ip = String(clientIp || 'unknown').replace(BIDI_CTRL_RE, '').trim().slice(0, 80) || 'unknown';
    if (replaceRequestId && replacePollSecret) {
      const old = requests.get(String(replaceRequestId).trim());
      if (old && old.status === 'pending' && eqSecret(sha256Hex(replacePollSecret), old.pollSecretHash)) {
        requests.delete(old.requestId);
      }
    }
    const hits = (hitsByIp.get(ip) || []).filter((t) => at - t < rateWindowMs);
    if (hits.length >= rateMax) {
      hitsByIp.set(ip, hits);
      return { ok: false, status: 429, code: 'rate_limit', message: 'Too many pairing codes requested. Wait a minute and try again.' };
    }
    const openAll = [...requests.values()].filter((r) => r.status === 'pending');
    if (openAll.length >= maxOpen) {
      return { ok: false, status: 429, code: 'pair_queue_full', message: 'Too many screens are waiting to pair. Approve or clear one first.' };
    }
    const openIp = openAll.filter((r) => r.clientIp === ip);
    if (openIp.length >= maxPerIp) {
      return { ok: false, status: 429, code: 'pair_ip_limit', message: 'This address already has open pairing codes. Use one or wait for it to expire.' };
    }
    hits.push(at);
    hitsByIp.set(ip, hits);

    const requestId = 'hp_' + randomBytes(12).toString('hex');
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const pollSecret = randomBytes(24).toString('base64url');
    const name = cleanHouseName(suggestedName, 'House screen');
    const expiresAt = at + ttlMs;
    requests.set(requestId, {
      requestId,
      code,
      pollSecretHash: sha256Hex(pollSecret),
      name,
      clientIp: ip,
      createdAt: at,
      expiresAt,
      attempts: 0,
      status: 'pending',
      token: null,
      screen: null,
      claimExpiresAt: 0,
      endedAt: 0,
    });
    return {
      ok: true,
      requestId,
      code,
      formattedCode: formatPairCode(code),
      pollSecret,
      name,
      expiresAt,
      ttlMs,
    };
  }

  function listPending(at = now()) {
    sweep(at);
    return [...requests.values()]
      .filter((r) => r.status === 'pending')
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((r) => ({
        requestId: r.requestId,
        name: r.name,
        clientIp: r.clientIp,
        createdAt: r.createdAt,
        expiresAt: r.expiresAt,
        attemptsLeft: Math.max(0, maxAttempts - r.attempts),
      }));
  }

  function approve({ requestId, code, name, room, approvedBy, createScreen, at = now() } = {}) {
    sweep(at);
    const id = typeof requestId === 'string' ? requestId.trim() : '';
    const rec = requests.get(id);
    if (!rec || rec.status !== 'pending' || rec.expiresAt <= at) {
      return { ok: false, status: 404, code: 'no_pair_request', message: 'That pairing request expired or is no longer open.' };
    }
    const cleanRoom = room === undefined || room === null || room === '' ? 'bridge' : cleanHouseRoom(room);
    if (!cleanRoom) {
      return { ok: false, status: 400, code: 'bad_room', message: 'Choose a valid room (bridge, logs, projects, engineering, or crew).' };
    }
    const typed = typeof code === 'string' ? code.replace(/[\s-]+/g, '') : '';
    if (!/^\d{6}$/.test(typed)) {
      return { ok: false, status: 400, code: 'bad_code_format', message: 'Enter the 6-digit code shown on the House screen.' };
    }
    if (!eqSecret(typed, rec.code)) {
      rec.attempts += 1;
      const left = Math.max(0, maxAttempts - rec.attempts);
      if (left <= 0) {
        rec.status = 'killed';
        rec.endedAt = at;
        return { ok: false, status: 403, code: 'pair_killed', attemptsLeft: 0, message: 'Too many wrong codes. Request a new code on the screen.' };
      }
      return {
        ok: false,
        status: 403,
        code: 'wrong_code',
        attemptsLeft: left,
        message: left === 1 ? 'Code did not match. 1 try left.' : `Code did not match. ${left} tries left.`,
      };
    }

    const finalName = name !== undefined && String(name).trim() ? cleanHouseName(name, rec.name) : rec.name;
    const created = createScreen({
      name: finalName,
      room: cleanRoom,
      clientIp: rec.clientIp,
      createdBy: approvedBy,
      now: at,
    });
    if (!created || !created.ok) {
      return { ok: false, status: 409, code: (created && created.code) || 'create_failed', message: (created && created.message) || 'Could not pair screen.' };
    }
    rec.status = 'approved';
    rec.token = created.token;
    rec.screen = created.screen;
    rec.claimExpiresAt = at + claimGraceMs;
    return { ok: true, screen: created.screen };
  }

  function deny(requestId, at = now()) {
    sweep(at);
    const id = typeof requestId === 'string' ? requestId.trim() : '';
    const rec = requests.get(id);
    if (!rec || rec.status !== 'pending') {
      return { ok: false, status: 404, code: 'no_pair_request', message: 'No open pairing request with that id.' };
    }
    rec.status = 'denied';
    rec.endedAt = at;
    return { ok: true };
  }

  function clearPending() {
    let n = 0;
    for (const [id, rec] of [...requests.entries()]) {
      if (rec.status === 'pending') {
        requests.delete(id);
        n += 1;
      }
    }
    return n;
  }

  function dropApprovedForScreen(screenId) {
    for (const [id, rec] of [...requests.entries()]) {
      if (rec.status === 'approved' && rec.screen && rec.screen.id === screenId) {
        rec.token = null;
        rec.status = 'denied';
        rec.endedAt = now();
        requests.delete(id);
      }
    }
  }

  function claim({ requestId, pollSecret, at = now() } = {}) {
    sweep(at);
    const id = typeof requestId === 'string' ? requestId.trim() : '';
    const sec = typeof pollSecret === 'string' ? pollSecret : '';
    const rec = requests.get(id);
    if (!rec) return { ok: false, status: 404, code: 'expired', message: 'Pairing code expired. Request a new code.' };
    if (!sec || !eqSecret(sha256Hex(sec), rec.pollSecretHash)) {
      return { ok: false, status: 403, code: 'bad_secret', message: 'Invalid pairing claim.' };
    }
    if (rec.status === 'pending') {
      return { ok: true, status: 'pending', expiresAt: rec.expiresAt };
    }
    if (rec.status === 'denied') {
      requests.delete(id);
      return { ok: false, status: 403, code: 'denied', message: 'Pairing request was declined.' };
    }
    if (rec.status === 'killed') {
      requests.delete(id);
      return { ok: false, status: 403, code: 'killed', message: 'Too many wrong codes. Request a new code.' };
    }
    if (rec.status === 'approved' && rec.token && rec.screen) {
      const token = rec.token;
      const screen = rec.screen;
      rec.token = null;
      requests.delete(id); // strictly single-use
      return { ok: true, status: 'approved', token, screen };
    }
    requests.delete(id);
    return { ok: false, status: 404, code: 'expired', message: 'Pairing code expired.' };
  }

  return {
    start,
    listPending,
    approve,
    deny,
    clearPending,
    dropApprovedForScreen,
    claim,
    sweep,
  };
}

function cleanStr(s, max = 500) {
  if (typeof s !== 'string' || !s.isWellFormed()) return '';
  return s.replace(BIDI_CTRL_RE, ' ').trim().slice(0, max);
}

function cleanTone(v) {
  return typeof v === 'string' && SAFE_TONES.has(v) ? v : '';
}

function sanitizeHouseWidget(w, depth = 0) {
  if (!w || typeof w !== 'object' || Array.isArray(w)) return null;
  const type = typeof w.type === 'string' ? w.type : '';
  // House screens are strictly view-only: NEVER allow interactive choice widgets or links to board asks.
  if (type === 'choice' || type === 'link') return null;

  if (type === 'heading' || type === 'text') {
    const text = cleanStr(w.text, 4000);
    return text ? { type, text, tone: cleanTone(w.tone) } : null;
  }
  if (type === 'note') {
    const text = cleanStr(w.text, 4000);
    if (!text) return null;
    return { type, title: cleanStr(w.title, 160), text, tone: cleanTone(w.tone) };
  }
  if (type === 'stat') {
    const label = cleanStr(w.label, 120);
    const val = (typeof w.value === 'number' && Number.isFinite(w.value)) ? String(w.value) : cleanStr(String(w.value ?? ''), 120);
    if (!label && !val) return null;
    return { type, label, value: val, unit: cleanStr(w.unit, 40), sub: cleanStr(w.sub, 160), tone: cleanTone(w.tone) };
  }
  if (type === 'progress') {
    const label = cleanStr(w.label, 120);
    const done = Number(w.done);
    const ofVal = Number(w.of);
    if (!Number.isFinite(done) || !Number.isFinite(ofVal) || ofVal <= 0) return null;
    return { type, label, done, of: ofVal, unit: cleanStr(w.unit, 40), tone: cleanTone(w.tone) };
  }
  if (type === 'gauge') {
    const label = cleanStr(w.label, 120);
    const value = Number(w.value);
    if (!Number.isFinite(value)) return null;
    const min = Number.isFinite(Number(w.min)) ? Number(w.min) : 0;
    const max = Number.isFinite(Number(w.max)) && Number(w.max) > min ? Number(w.max) : 100;
    return { type, label, value, min, max, unit: cleanStr(w.unit, 40), tone: cleanTone(w.tone) };
  }
  if (type === 'kv' && Array.isArray(w.items)) {
    const items = w.items.slice(0, 24)
      .filter((i) => Array.isArray(i) && i.length >= 2)
      .map((i) => [cleanStr(String(i[0] ?? ''), 120), cleanStr(String(i[1] ?? ''), 240)]);
    return items.length ? { type, items } : null;
  }
  if (type === 'table' && Array.isArray(w.rows)) {
    const columns = Array.isArray(w.columns) ? w.columns.slice(0, 12).map((c) => cleanStr(String(c ?? ''), 100)) : [];
    const rows = w.rows.slice(0, 40)
      .filter((r) => Array.isArray(r))
      .map((r) => r.slice(0, 12).map((c) => cleanStr(String(c ?? ''), 200)));
    return rows.length ? { type, columns, rows } : null;
  }
  if (type === 'checklist' && Array.isArray(w.items)) {
    const items = w.items.slice(0, 30).map((it) => {
      if (typeof it === 'string') return { text: cleanStr(it, 240), done: false };
      if (it && typeof it === 'object') return { text: cleanStr(it.text, 240), done: Boolean(it.done) };
      return null;
    }).filter((x) => x && x.text);
    return items.length ? { type, items } : null;
  }
  if (type === 'timeline' && Array.isArray(w.items)) {
    const items = w.items.slice(0, 30)
      .filter((it) => it && typeof it === 'object')
      .map((it) => ({ t: cleanStr(it.t, 40), text: cleanStr(it.text, 240), tone: cleanTone(it.tone) }))
      .filter((x) => x.text);
    return items.length ? { type, items } : null;
  }
  if (type === 'bars' && Array.isArray(w.items)) {
    const items = w.items.slice(0, 20)
      .filter((it) => Array.isArray(it) && it.length >= 2 && Number.isFinite(Number(it[1])))
      .map((it) => [cleanStr(String(it[0] ?? ''), 80), Number(it[1]), cleanTone(it[2])]);
    return items.length ? { type, label: cleanStr(w.label, 120), unit: cleanStr(w.unit, 40), items } : null;
  }
  if (type === 'code') {
    const text = cleanStr(w.text, 4000);
    return text ? { type, text, lang: cleanStr(w.lang, 32) } : null;
  }
  if (type === 'countdown') {
    const label = cleanStr(w.label, 120);
    const atRaw = w.at;
    let atMs = null;
    if (typeof atRaw === 'number' && Number.isFinite(atRaw)) atMs = atRaw > 1e11 ? Math.round(atRaw) : Math.round(atRaw * 1000);
    else if (typeof atRaw === 'string') { const parsed = Date.parse(atRaw); if (Number.isFinite(parsed)) atMs = parsed; }
    if (!atMs) return null;
    return { type, label, atMs, doneText: cleanStr(w.done_text || 'Due now', 80), tone: cleanTone(w.tone) };
  }
  if (type === 'image') {
    const src = typeof w.src === 'string' && w.src.length <= 550_000 && DATA_IMG_RE.test(w.src) ? w.src : '';
    if (!src) return null;
    const height = Number.isFinite(Number(w.height)) ? Math.min(2000, Math.max(20, Math.round(Number(w.height)))) : 0;
    return { type, src, alt: cleanStr(w.alt, 160), caption: cleanStr(w.caption, 240), height };
  }
  if (type === 'stage' && Array.isArray(w.stations)) {
    const stations = w.stations.slice(0, 12).map((st) => {
      if (!st || typeof st !== 'object') return null;
      const name = cleanStr(st.name, 64);
      const seats = Array.isArray(st.seats) ? st.seats.slice(0, 48).map((s) => {
        if (!s || typeof s !== 'object') return null;
        const sName = cleanStr(s.name, 64);
        const state = SAFE_STAGE_STATES.has(s.state) ? s.state : 'unknown';
        const mood = SAFE_MOODS.has(s.mood) ? s.mood : '';
        return sName ? { name: sName, state, mood } : null;
      }).filter(Boolean) : [];
      return name ? { name, seats } : null;
    }).filter(Boolean);
    return stations.length ? { type, stations, legend: cleanStr(w.legend, 160) } : null;
  }
  if (type === 'html') {
    const rawHtml = typeof w.html === 'string' ? w.html : '';
    const cleaned = sanitizeSeatHtml(rawHtml);
    if (!cleaned.trim()) return null;
    const height = Number.isFinite(Number(w.height)) ? Math.min(2000, Math.max(40, Math.round(Number(w.height)))) : 220;
    return { type, srcdoc: seatFrameSrcdoc(cleaned, 'House panel'), height };
  }
  if (type === 'row' && depth === 0 && Array.isArray(w.widgets)) {
    const children = w.widgets.slice(0, 6).map((c) => sanitizeHouseWidget(c, 1)).filter(Boolean);
    return children.length ? { type, widgets: children } : null;
  }
  return null;
}

export function sanitizeHousePanel(p, { allowNonHouse = false } = {}) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  if (!allowNonHouse && p.audience !== 'house') return null;
  const rawWidgets = Array.isArray(p.widgets) ? p.widgets : [];
  const widgets = rawWidgets.slice(0, 40).map((w) => sanitizeHouseWidget(w, 0)).filter(Boolean);
  if (!widgets.length) return null;
  const tsRaw = Number(p.ts);
  const updatedAt = Number.isFinite(tsRaw) && tsRaw > 0
    ? (tsRaw > 1e11 ? Math.round(tsRaw) : Math.round(tsRaw * 1000))
    : 0;
  const staleSec = Number.isFinite(Number(p.stale_after)) && Number(p.stale_after) > 0
    ? Math.floor(Number(p.stale_after))
    : HOUSE_DEFAULT_STALE_AFTER_S;
  return {
    surface: cleanStr(p.surface || '', 48),
    panel: cleanStr(p.panel || 'panel', 48),
    title: cleanStr(p.title || p.panel || 'Panel', 160),
    by: cleanStr(p.by || '', 48),
    order: Number.isFinite(Number(p.order)) ? Number(p.order) : 0,
    updatedAt,
    staleAfterMs: staleSec * 1000,
    widgets,
  };
}

export function makeHouseShares() {
  const shares = new Map(); // screenId -> sanitized shared drawing record
  return {
    set(screenId, drawing) {
      if (!screenId || !drawing) return null;
      shares.set(screenId, drawing);
      return drawing;
    },
    get(screenId) {
      return shares.get(screenId) || null;
    },
    clear(screenId) {
      return shares.delete(screenId);
    },
    clearAll() {
      shares.clear();
    },
  };
}

export function buildSharedDrawing(input, sharedBy, at = Date.now()) {
  if (!input || typeof input !== 'object') return null;
  const title = cleanStr(input.title || 'Shared drawing', 160) || 'Shared drawing';
  const by = cleanStr(input.by || '', 48);
  let widgets = [];
  if (Array.isArray(input.widgets) && input.widgets.length) {
    widgets = input.widgets.slice(0, 40).map((w) => sanitizeHouseWidget(w, 0)).filter(Boolean);
  } else if (typeof input.html === 'string' && input.html.trim()) {
    const w = sanitizeHouseWidget({ type: 'html', html: input.html, height: input.height || 320 }, 0);
    if (w) widgets = [w];
  } else if (typeof input.body === 'string' && input.body.trim()) {
    const w = sanitizeHouseWidget({ type: 'text', text: input.body }, 0);
    if (w) widgets = [w];
  }
  if (!widgets.length) return null;
  return {
    id: 'sh_' + randomBytes(6).toString('hex'),
    title,
    by,
    sharedAt: at,
    sharedBy: cleanStr(sharedBy || '', 48),
    widgets,
  };
}

export function buildHouseCrewRooms(crewRoomItems = []) {
  const passed = filterHouseRoomItems(crewRoomItems);
  const bySeat = new Map();
  for (const raw of passed) {
    const seat = cleanStr(raw.seat, 64);
    if (!seat) continue;
    const item = {
      id: raw.id,
      seat,
      kind: raw.kind,
      title: raw.title,
      body: raw.body || '',
      mediaSrc: raw.mediaSha
        ? `/house/crew-media/${encodeURIComponent(seat)}/${encodeURIComponent(raw.mediaSha)}`
        : null,
      mediaAlt: raw.mediaAlt || '',
      srcdoc: raw.html ? seatFrameSrcdoc(raw.html, raw.title) : null,
      sortOrder: Number.isFinite(Number(raw.sortOrder)) ? Number(raw.sortOrder) : 0,
      updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0,
    };
    let arr = bySeat.get(seat);
    if (!arr) { arr = []; bySeat.set(seat, arr); }
    arr.push(item);
  }
  const rooms = [];
  for (const [name, items] of bySeat.entries()) {
    const contentCount = items.filter((it) => it.kind !== 'touch').length;
    if (contentCount === 0) continue;
    rooms.push({
      name,
      roomCount: contentCount,
      room: { items },
    });
  }
  rooms.sort((a, b) => a.name.localeCompare(b.name));
  return rooms;
}

export function buildHouseSnapshot({
  screen,
  canvasPanels = [],
  crewRoomItems = [],
  sharedDrawing = null,
  at = Date.now(),
  offlineNoticeMs = HOUSE_OFFLINE_NOTICE_MS,
  offlineBlankMs = HOUSE_OFFLINE_BLANK_MS,
}) {
  const roomId = cleanHouseRoom(screen && screen.room) || 'bridge';
  const roomMeta = SHIP_ROOMS.find((r) => r.id === roomId) || SHIP_ROOMS[0];
  const seen = new Set();
  const panels = [];
  for (const raw of (Array.isArray(canvasPanels) ? canvasPanels : [])) {
    const p = sanitizeHousePanel(raw, { allowNonHouse: false });
    if (!p) continue;
    const key = `${p.surface}:${p.panel}`;
    if (seen.has(key)) continue;
    seen.add(key);
    panels.push(p);
  }
  panels.sort((a, b) => (a.order - b.order) || a.panel.localeCompare(b.panel));
  const crew = roomId === 'crew' ? buildHouseCrewRooms(crewRoomItems) : [];

  return {
    ok: true,
    kind: 'house',
    viewOnly: true,
    at,
    screen: {
      id: screen.id,
      name: screen.name,
      room: roomId,
      roomLabel: roomMeta.label,
    },
    panels,
    crew,
    sharedDrawing: sharedDrawing || null,
    emptyMessage: 'Nothing for this screen here.',
    timers: {
      offlineNoticeMs,
      offlineBlankMs,
    },
  };
}

export const HOUSE_CSS = `
:root{
  --bg:#070f1c;
  --panel:#0d1729;
  --panel2:#122038;
  --ink:#eef3fb;
  --muted:#8fa5c4;
  --line:#213450;
  --teal:#4fd1c5;
  --amber:#e8bd63;
  --green:#3ddc97;
  --red:#f87171;
  --red-bg:#2c1419;
}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:var(--bg);color:var(--ink);font:16px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;min-height:100%;overflow-x:hidden}
.house-wrap{max-width:1440px;margin:0 auto;padding:16px 20px 32px}
.house-top{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding-bottom:14px;border-bottom:1px solid var(--line)}
.house-ident{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.house-badge{display:inline-flex;align-items:center;gap:8px;padding:7px 14px;border-radius:999px;background:#102937;border:1px solid #2b6778;color:var(--teal);font-weight:750;font-size:14px;letter-spacing:.02em}
.house-name{font-size:20px;font-weight:750;color:var(--ink)}
.house-room-pill{padding:6px 12px;border-radius:999px;background:var(--panel2);border:1px solid var(--line);color:var(--amber);font-weight:700;font-size:14px}
.house-status{display:inline-flex;align-items:center;gap:7px;font-size:13px;color:var(--muted)}
.house-dot{width:10px;height:10px;border-radius:50%;background:var(--green)}
.house-dot.off{background:var(--red)}
.house-offline{margin:14px 0 0;padding:12px 16px;border-radius:12px;border:1px solid #8a3441;background:var(--red-bg);color:#fecaca;font-weight:650;font-size:15px}
.house-offline[hidden]{display:none}
.house-main{margin-top:20px}
.house-empty{margin:48px auto;max-width:520px;text-align:center;padding:32px 24px;border-radius:16px;background:var(--panel);border:1px dashed var(--line);color:var(--muted);font-size:18px}
.house-blank{margin:64px auto;max-width:560px;text-align:center;padding:36px 24px;border-radius:16px;background:#0a1220;border:1px solid #592630;color:#fecaca;font-size:18px;font-weight:600}
.pair-box{margin:36px auto;max-width:540px;padding:28px 26px;border-radius:18px;background:var(--panel);border:1px solid var(--line);text-align:center}
.pair-box h1{margin:0 0 8px;font-size:22px;color:var(--ink)}
.pair-sub{margin:0 0 18px;color:var(--muted);font-size:15px}
.pair-code{margin:14px auto;padding:18px 20px;border-radius:14px;background:#081224;border:2px solid var(--teal);font:800 44px/1.1 ui-monospace,SFMono-Regular,Consolas,monospace;letter-spacing:.12em;color:var(--teal)}
.pair-meta{font-size:14px;color:var(--muted);margin:8px 0 16px}
.pair-form{display:flex;gap:10px;justify-content:center;flex-wrap:wrap;margin-top:14px}
.pair-input{min-height:44px;padding:8px 12px;border-radius:10px;border:1px solid var(--line);background:#081121;color:var(--ink);font:inherit;min-width:220px}
.pair-btn{min-height:44px;padding:9px 16px;border-radius:10px;border:1px solid #2b6778;background:#123041;color:var(--ink);font-weight:700;cursor:pointer}
.pair-btn:hover{border-color:var(--teal)}
.pair-err{margin-top:12px;color:#fecaca;font-size:14px;min-height:20px}
.house-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px;align-items:start}
.house-panel{background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:16px 18px;transition:opacity .25s ease}
.house-panel.shared{border-color:#2b6778;background:#0f1d32}
.house-panel.stale{opacity:.52;border-style:dashed}
.panel-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;margin-bottom:12px;flex-wrap:wrap}
.panel-title{margin:0;font-size:18px;font-weight:750;color:var(--ink)}
.panel-age{font-size:12.5px;color:var(--muted)}
.panel-age.stale{color:var(--amber);font-weight:700}
.w-heading{margin:8px 0 6px;font-size:16px;font-weight:700;color:var(--amber)}
.w-text{margin:0 0 8px;white-space:pre-wrap;color:var(--ink)}
.w-note{padding:10px 12px;border-radius:10px;border:1px solid var(--line);background:var(--panel2);margin:8px 0}
.w-note.warn{border-color:#7c5e21;background:#261f10}
.w-note.bad{border-color:#8a3441;background:var(--red-bg)}
.w-note.good{border-color:#1f6f51;background:#0d2922}
.w-note-title{font-weight:700;margin-bottom:4px}
.w-stat{padding:10px 12px;border-radius:10px;background:var(--panel2);border:1px solid var(--line);margin:6px 0}
.w-stat-label{font-size:12.5px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
.w-stat-val{font-size:28px;font-weight:800;color:var(--ink);margin-top:2px}
.w-stat-val.good{color:var(--green)}
.w-stat-val.warn{color:var(--amber)}
.w-stat-val.bad{color:var(--red)}
.w-stat-sub{font-size:13px;color:var(--muted);margin-top:2px}
.w-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px;margin:6px 0}
.w-prog{margin:8px 0}
.w-prog-top{display:flex;justify-content:space-between;font-size:13.5px;margin-bottom:5px}
.w-prog-bar{height:10px;border-radius:999px;background:#081224;overflow:hidden;border:1px solid var(--line)}
.w-prog-fill{height:100%;background:var(--teal)}
.w-kv{display:grid;grid-template-columns:auto 1fr;gap:6px 14px;margin:8px 0;font-size:14.5px}
.w-kv dt{color:var(--muted);font-weight:600}
.w-kv dd{margin:0;color:var(--ink)}
.w-table{width:100%;border-collapse:collapse;font-size:14px;margin:8px 0}
.w-table th,.w-table td{padding:7px 8px;border-bottom:1px solid var(--line);text-align:left}
.w-table th{color:var(--muted);font-weight:700}
.w-list{margin:8px 0;padding-left:20px}
.w-list li{margin:4px 0}
.w-code{margin:8px 0;padding:10px 12px;border-radius:10px;background:#081121;border:1px solid var(--line);font:13px/1.45 ui-monospace,SFMono-Regular,Consolas,monospace;overflow-x:auto;white-space:pre-wrap}
.w-img{max-width:100%;border-radius:10px;display:block;margin:8px 0}
.w-img-cap{font-size:13px;color:var(--muted);margin-top:4px}
.w-frame{width:100%;border:1px solid var(--line);border-radius:10px;background:#0f1828;display:block;margin:8px 0}
.w-stage-station{margin:8px 0;padding:10px 12px;border-radius:10px;background:var(--panel2);border:1px solid var(--line)}
.w-stage-title{font-weight:700;font-size:14px;color:var(--amber);margin-bottom:6px}
.w-stage-seats{display:flex;flex-wrap:wrap;gap:6px}
.w-stage-seat{padding:4px 9px;border-radius:999px;background:#081224;border:1px solid var(--line);font-size:13px}
.w-stage-seat.here,.w-stage-seat.working,.w-stage-seat.done{border-color:#266d53;color:var(--green)}
.house-crew-list{display:flex;flex-direction:column;gap:20px}
.house-crew-list.after-panels{margin-top:20px}
.house-crew-room{background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:18px 20px;display:flex;flex-direction:column;gap:14px;transition:opacity .25s ease}
.house-crew-room.stale{opacity:.52;border-style:dashed}
.house-crew-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:10px 14px;border-radius:12px;background:var(--panel2);border:1px solid var(--line)}
.house-crew-room.touch-lamp-glow .house-crew-head{background:radial-gradient(ellipse 60% 130% at 24% -20%,rgba(235,164,74,.26),transparent 65%),radial-gradient(ellipse 50% 120% at 78% -20%,rgba(79,165,214,.2),transparent 65%),var(--panel2);border-color:rgba(232,189,99,.42)}
.house-crew-room.touch-amber-glow .house-crew-head{background:radial-gradient(ellipse 70% 130% at 50% -25%,rgba(232,189,99,.24),transparent 70%),var(--panel2);border-color:rgba(232,189,99,.42)}
.house-crew-room.touch-teal-glow .house-crew-head{background:radial-gradient(ellipse 70% 130% at 50% -25%,rgba(79,209,197,.22),transparent 70%),var(--panel2);border-color:rgba(79,209,197,.4)}
.house-crew-room.touch-rose-glow .house-crew-head{background:radial-gradient(ellipse 70% 130% at 50% -25%,rgba(244,114,142,.22),transparent 70%),var(--panel2);border-color:rgba(244,114,142,.4)}
.house-crew-name{margin:0;font-size:20px;font-weight:750;color:var(--ink)}
.house-crew-sec{display:flex;flex-direction:column;gap:10px}
.house-crew-sec-title{margin:0;font-size:14px;font-weight:750;letter-spacing:.04em;text-transform:uppercase;color:var(--amber)}
.house-crew-caption{margin:0;font-size:14.5px;color:var(--muted)}
.house-crew-feature{background:var(--panel2);border:1px solid var(--line);border-radius:12px;overflow:hidden;display:flex;flex-direction:column}
.house-crew-feature-img{width:100%;height:auto;max-height:480px;object-fit:cover;display:block;background:#081121;border-bottom:1px solid var(--line)}
.house-crew-feature-img[hidden],.house-crew-shelf-img[hidden]{display:none}
.house-crew-pairs{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px 20px;padding:14px 16px}
.house-crew-pair-head{margin:0;font-size:14px;font-weight:700;color:var(--amber);overflow-wrap:anywhere}
.house-crew-pair-text{margin:3px 0 0;font-size:13.5px;color:#d4e0f2;line-height:1.45;overflow-wrap:anywhere}
.house-crew-prose{padding:14px 16px;font-size:14.5px;color:#d4e0f2;white-space:pre-line;line-height:1.5;overflow-wrap:anywhere}
.house-crew-shelf{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:12px;align-items:stretch}
.house-crew-card{background:var(--panel2);border:1px solid var(--line);border-radius:12px;overflow:hidden;display:flex;flex-direction:column;min-width:0}
.house-crew-shelf-img{width:100%;aspect-ratio:16/9;object-fit:cover;display:block;background:#081121;border-bottom:1px solid var(--line)}
.house-crew-card-body{padding:12px 14px;display:flex;flex-direction:column;gap:6px;min-width:0;flex:1}
.house-crew-card-title{margin:0;font-size:15.5px;font-weight:700;color:var(--ink);overflow-wrap:anywhere}
.house-crew-card-text{margin:0;font-size:13.5px;color:#c3d2e8;white-space:pre-wrap;overflow-wrap:anywhere}
.house-crew-stack{display:flex;flex-direction:column;gap:10px}
.house-crew-note{padding:12px 14px;border-radius:12px;background:var(--panel2);border:1px solid var(--line);display:flex;flex-direction:column;gap:6px}
`;

export const HOUSE_JS = `(() => {
  const $ = (id) => document.getElementById(id);
  const mainEl = $('house-main');
  const nameEl = $('house-name');
  const roomEl = $('house-room');
  const dotEl = $('house-dot');
  const statusEl = $('house-status-text');
  const offlineEl = $('house-offline');

  let es = null;
  let lastSnap = null;
  let lastContactAt = 0;
  let disconnectedSince = null;
  let blanked = false;
  let offlineNoticeMs = 15000;
  let offlineBlankMs = 300000;
  let pairTimer = null;
  let pairState = null;

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }

  function fmtHHMM(ms) {
    const d = new Date(ms);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function fmtAge(ms) {
    const sec = Math.max(0, Math.floor(ms / 1000));
    if (sec < 60) return sec + 's ago';
    const min = Math.floor(sec / 60);
    if (min < 60) return min + 'm ago';
    const hr = Math.floor(min / 60);
    return hr + 'h ago';
  }

  function closeStream() {
    if (es) { try { es.close(); } catch {} es = null; }
  }

  function stopPairPoll() {
    if (pairTimer) { clearInterval(pairTimer); pairTimer = null; }
  }

  function wipeScreen(reasonText) {
    closeStream();
    lastSnap = null;
    disconnectedSince = null;
    blanked = false;
    if (offlineEl) { offlineEl.textContent = ''; offlineEl.hidden = true; }
    if (nameEl) nameEl.textContent = 'Not paired';
    if (roomEl) { roomEl.textContent = ''; roomEl.hidden = true; }
    if (dotEl) dotEl.className = 'house-dot off';
    if (statusEl) statusEl.textContent = 'Not paired';
    if (mainEl) mainEl.textContent = '';
    renderPairing(reasonText || '');
  }

  function renderWidget(w) {
    if (!w || !w.type) return null;
    if (w.type === 'heading') return el('h3', 'w-heading', w.text);
    if (w.type === 'text') return el('p', 'w-text', w.text);
    if (w.type === 'note') {
      const box = el('div', 'w-note' + (w.tone ? ' ' + w.tone : ''));
      if (w.title) box.appendChild(el('div', 'w-note-title', w.title));
      box.appendChild(el('div', 'w-text', w.text));
      return box;
    }
    if (w.type === 'stat') {
      const box = el('div', 'w-stat');
      box.appendChild(el('div', 'w-stat-label', w.label));
      box.appendChild(el('div', 'w-stat-val' + (w.tone ? ' ' + w.tone : ''), w.value + (w.unit ? ' ' + w.unit : '')));
      if (w.sub) box.appendChild(el('div', 'w-stat-sub', w.sub));
      return box;
    }
    if (w.type === 'progress') {
      const box = el('div', 'w-prog');
      const top = el('div', 'w-prog-top');
      top.appendChild(el('span', '', w.label));
      top.appendChild(el('span', '', w.done + ' / ' + w.of + (w.unit ? ' ' + w.unit : '')));
      const bar = el('div', 'w-prog-bar');
      const fill = el('div', 'w-prog-fill');
      const pct = Math.max(0, Math.min(100, Math.round((w.done / w.of) * 100)));
      fill.style.width = pct + '%';
      bar.appendChild(fill);
      box.appendChild(top);
      box.appendChild(bar);
      return box;
    }
    if (w.type === 'gauge') {
      const box = el('div', 'w-stat');
      box.appendChild(el('div', 'w-stat-label', w.label));
      box.appendChild(el('div', 'w-stat-val' + (w.tone ? ' ' + w.tone : ''), w.value + (w.unit ? ' ' + w.unit : '')));
      return box;
    }
    if (w.type === 'kv') {
      const dl = el('dl', 'w-kv');
      for (const pair of w.items || []) {
        dl.appendChild(el('dt', '', pair[0]));
        dl.appendChild(el('dd', '', pair[1]));
      }
      return dl;
    }
    if (w.type === 'table') {
      const tbl = el('table', 'w-table');
      if (w.columns && w.columns.length) {
        const thead = el('thead');
        const tr = el('tr');
        for (const c of w.columns) tr.appendChild(el('th', '', c));
        thead.appendChild(tr);
        tbl.appendChild(thead);
      }
      const tbody = el('tbody');
      for (const r of w.rows || []) {
        const tr = el('tr');
        for (const c of r) tr.appendChild(el('td', '', c));
        tbody.appendChild(tr);
      }
      tbl.appendChild(tbody);
      return tbl;
    }
    if (w.type === 'checklist') {
      const ul = el('ul', 'w-list');
      for (const it of w.items || []) {
        ul.appendChild(el('li', '', (it.done ? '[done] ' : '[ ] ') + it.text));
      }
      return ul;
    }
    if (w.type === 'timeline') {
      const ul = el('ul', 'w-list');
      for (const it of w.items || []) {
        ul.appendChild(el('li', '', (it.t ? it.t + ' - ' : '') + it.text));
      }
      return ul;
    }
    if (w.type === 'bars') {
      const box = el('div', 'w-prog');
      if (w.label) box.appendChild(el('div', 'w-stat-label', w.label));
      const maxV = Math.max(1, ...(w.items || []).map((x) => Number(x[1]) || 0));
      for (const it of w.items || []) {
        const top = el('div', 'w-prog-top');
        top.appendChild(el('span', '', it[0]));
        top.appendChild(el('span', '', it[1] + (w.unit ? ' ' + w.unit : '')));
        const bar = el('div', 'w-prog-bar');
        const fill = el('div', 'w-prog-fill');
        fill.style.width = Math.max(2, Math.round(((Number(it[1]) || 0) / maxV) * 100)) + '%';
        bar.appendChild(fill);
        box.appendChild(top);
        box.appendChild(bar);
      }
      return box;
    }
    if (w.type === 'code') return el('pre', 'w-code', w.text);
    if (w.type === 'countdown') {
      const rem = w.atMs - Date.now();
      const txt = rem <= 0 ? (w.doneText || 'Due now') : Math.ceil(rem / 60000) + 'm left';
      const box = el('div', 'w-stat');
      box.appendChild(el('div', 'w-stat-label', w.label));
      box.appendChild(el('div', 'w-stat-val', txt));
      return box;
    }
    if (w.type === 'image') {
      const wrap = el('div');
      const img = el('img', 'w-img');
      img.src = w.src;
      img.alt = w.alt || '';
      if (w.height) img.style.maxHeight = w.height + 'px';
      wrap.appendChild(img);
      if (w.caption) wrap.appendChild(el('div', 'w-img-cap', w.caption));
      return wrap;
    }
    if (w.type === 'stage') {
      const wrap = el('div');
      for (const st of w.stations || []) {
        const sb = el('div', 'w-stage-station');
        sb.appendChild(el('div', 'w-stage-title', st.name));
        const row = el('div', 'w-stage-seats');
        for (const s of st.seats || []) {
          row.appendChild(el('span', 'w-stage-seat ' + (s.state || ''), s.name + ' · ' + s.state));
        }
        sb.appendChild(row);
        wrap.appendChild(sb);
      }
      return wrap;
    }
    if (w.type === 'html') {
      const ifr = el('iframe', 'w-frame');
      ifr.setAttribute('sandbox', '');
      ifr.setAttribute('title', 'House panel');
      ifr.style.height = (w.height || 220) + 'px';
      ifr.srcdoc = w.srcdoc || '';
      return ifr;
    }
    if (w.type === 'row') {
      const row = el('div', 'w-row');
      for (const c of w.widgets || []) {
        const node = renderWidget(c);
        if (node) row.appendChild(node);
      }
      return row;
    }
    return null;
  }

  const ALLOWED_TOUCHES = new Set(['lamp-glow', 'amber-glow', 'teal-glow', 'rose-glow']);

  function renderCrewRoomSection(seat) {
    const items = (seat && seat.room && Array.isArray(seat.room.items)) ? seat.room.items : [];
    const touchItem = items.find((it) => it.kind === 'touch');
    const touchCode = touchItem ? String(touchItem.body || touchItem.title || '').trim().toLowerCase() : '';
    const contentItems = items.filter((it) => it.kind !== 'touch');
    if (!contentItems.length) return null;

    const roomElNode = el('section', 'house-crew-room' + (ALLOWED_TOUCHES.has(touchCode) ? ' touch-' + touchCode : ''));
    const head = el('div', 'house-crew-head');
    head.appendChild(el('h2', 'house-crew-name', seat.name));
    roomElNode.appendChild(head);

    const features = contentItems.filter((it) => it.kind === 'feature');
    const captions = contentItems.filter((it) => it.kind === 'caption');
    const shelf = contentItems.filter((it) => it.kind === 'shelf');
    const logs = contentItems.filter((it) => it.kind === 'log');
    const freetime = contentItems.filter((it) => it.kind === 'freetime');
    const notes = contentItems.filter((it) => it.kind === 'note');

    for (const feat of features) {
      const sec = el('div', 'house-crew-sec');
      sec.appendChild(el('h3', 'house-crew-sec-title', feat.title));
      const card = el('article', 'house-crew-feature');
      if (feat.mediaSrc) {
        const img = document.createElement('img');
        img.className = 'house-crew-feature-img';
        img.alt = feat.mediaAlt || feat.title;
        img.src = feat.mediaSrc;
        img.addEventListener('error', () => { img.hidden = true; });
        card.appendChild(img);
      }
      if (feat.body) {
        const rawLines = feat.body.split('\\n').map((l) => l.trim()).filter(Boolean);
        const pairLines = rawLines.filter((l) => l.includes(' :: '));
        if (pairLines.length === rawLines.length && pairLines.length > 0) {
          const grid = el('div', 'house-crew-pairs');
          for (const line of pairLines) {
            const idx = line.indexOf(' :: ');
            const pHead = line.slice(0, idx).trim();
            const pText = line.slice(idx + 4).trim();
            const pair = el('div');
            pair.appendChild(el('p', 'house-crew-pair-head', pHead));
            if (pText) pair.appendChild(el('p', 'house-crew-pair-text', pText));
            grid.appendChild(pair);
          }
          card.appendChild(grid);
        } else {
          card.appendChild(el('div', 'house-crew-prose', feat.body));
        }
      }
      sec.appendChild(card);
      roomElNode.appendChild(sec);
    }

    if (shelf.length || captions.length) {
      const sec = el('div', 'house-crew-sec');
      sec.appendChild(el('h3', 'house-crew-sec-title', features.length ? 'Releases' : 'Completed projects and shelf'));
      for (const cap of captions) {
        sec.appendChild(el('p', 'house-crew-caption', cap.body || cap.title));
      }
      if (shelf.length) {
        const grid = el('div', 'house-crew-shelf');
        for (const it of shelf) {
          const card = el('article', 'house-crew-card');
          if (it.mediaSrc) {
            const img = document.createElement('img');
            img.className = 'house-crew-shelf-img';
            img.alt = it.mediaAlt || it.title;
            img.src = it.mediaSrc;
            img.addEventListener('error', () => { img.hidden = true; });
            card.appendChild(img);
          }
          const body = el('div', 'house-crew-card-body');
          body.appendChild(el('h4', 'house-crew-card-title', it.title));
          if (it.body) body.appendChild(el('p', 'house-crew-card-text', it.body));
          card.appendChild(body);
          grid.appendChild(card);
        }
        sec.appendChild(grid);
      }
      roomElNode.appendChild(sec);
    }

    for (const [heading, list] of [['Personal log', logs], ['Free time', freetime]]) {
      if (!list.length) continue;
      const sec = el('div', 'house-crew-sec');
      sec.appendChild(el('h3', 'house-crew-sec-title', heading));
      const stack = el('div', 'house-crew-stack');
      for (const it of list) {
        const row = el('div', 'house-crew-note');
        row.appendChild(el('h4', 'house-crew-card-title', it.title));
        if (it.body) row.appendChild(el('p', 'house-crew-card-text', it.body));
        stack.appendChild(row);
      }
      sec.appendChild(stack);
      roomElNode.appendChild(sec);
    }

    if (notes.length) {
      const sec = el('div', 'house-crew-sec');
      sec.appendChild(el('h3', 'house-crew-sec-title', 'Room notes'));
      const stack = el('div', 'house-crew-stack');
      for (const it of notes) {
        const row = el('div', 'house-crew-note');
        row.appendChild(el('h4', 'house-crew-card-title', it.title));
        if (it.body) row.appendChild(el('p', 'house-crew-card-text', it.body));
        if (it.srcdoc) {
          const ifr = el('iframe', 'w-frame');
          ifr.setAttribute('sandbox', '');
          ifr.setAttribute('title', it.title || 'Room note');
          ifr.style.height = '180px';
          ifr.srcdoc = it.srcdoc;
          row.appendChild(ifr);
        }
        stack.appendChild(row);
      }
      sec.appendChild(stack);
      roomElNode.appendChild(sec);
    }

    return roomElNode;
  }

  function renderSnapshot(snap) {
    lastSnap = snap;
    if (snap.timers) {
      if (snap.timers.offlineNoticeMs) offlineNoticeMs = snap.timers.offlineNoticeMs;
      if (snap.timers.offlineBlankMs) offlineBlankMs = snap.timers.offlineBlankMs;
    }
    blanked = false;
    if (nameEl) nameEl.textContent = (snap.screen && snap.screen.name) || 'House screen';
    if (roomEl) {
      roomEl.textContent = (snap.screen && snap.screen.roomLabel) || '';
      roomEl.hidden = !roomEl.textContent;
    }
    if (dotEl) dotEl.className = 'house-dot';
    if (statusEl) statusEl.textContent = 'Live';
    if (offlineEl) { offlineEl.textContent = ''; offlineEl.hidden = true; }
    if (!mainEl) return;
    mainEl.textContent = '';

    const items = [];
    if (snap.sharedDrawing) {
      items.push({
        shared: true,
        title: snap.sharedDrawing.title || 'Shared drawing',
        by: snap.sharedDrawing.by || snap.sharedDrawing.sharedBy || '',
        updatedAt: snap.sharedDrawing.sharedAt || snap.at,
        staleAfterMs: 24 * 3600 * 1000,
        widgets: snap.sharedDrawing.widgets || [],
      });
    }
    for (const p of snap.panels || []) items.push(p);

    const crewNodes = [];
    for (const seat of snap.crew || []) {
      const node = renderCrewRoomSection(seat);
      if (node) crewNodes.push(node);
    }

    if (!items.length && !crewNodes.length) {
      mainEl.appendChild(el('div', 'house-empty', snap.emptyMessage || 'Nothing for this screen here.'));
      return;
    }
    if (items.length) {
      const grid = el('div', 'house-grid');
      const nowMs = Date.now();
      for (const p of items) {
        const stale = !p.shared && p.updatedAt > 0 && (nowMs - p.updatedAt > (p.staleAfterMs || 180000));
        const card = el('section', 'house-panel' + (p.shared ? ' shared' : '') + (stale ? ' stale' : ''));
        card.dataset.updatedAt = String(p.updatedAt || 0);
        card.dataset.staleAfterMs = String(p.staleAfterMs || 180000);
        card.dataset.shared = p.shared ? '1' : '0';
        const hd = el('div', 'panel-head');
        hd.appendChild(el('h2', 'panel-title', p.title));
        const ageLabel = p.shared
          ? 'Shared from your screen'
          : (p.updatedAt > 0 ? ('Updated ' + fmtAge(nowMs - p.updatedAt)) : '');
        const ageNode = el('span', 'panel-age' + (stale ? ' stale' : ''), ageLabel);
        hd.appendChild(ageNode);
        card.appendChild(hd);
        for (const w of p.widgets || []) {
          const node = renderWidget(w);
          if (node) card.appendChild(node);
        }
        grid.appendChild(card);
      }
      mainEl.appendChild(grid);
    }
    if (crewNodes.length) {
      const wrap = el('div', 'house-crew-list' + (items.length ? ' after-panels' : ''));
      for (const node of crewNodes) wrap.appendChild(node);
      mainEl.appendChild(wrap);
    }
  }

  function updateFreshnessAndOffline() {
    if (!lastSnap || !lastContactAt) return;
    const nowMs = Date.now();
    const silenceMs = nowMs - lastContactAt;
    if (silenceMs >= offlineBlankMs) {
      if (!blanked) {
        blanked = true;
        if (mainEl) {
          mainEl.textContent = '';
          mainEl.appendChild(el('div', 'house-blank', 'Disconnected. Screen cleared until the board is back.'));
        }
        if (dotEl) dotEl.className = 'house-dot off';
        if (statusEl) statusEl.textContent = 'Cleared (offline)';
        if (offlineEl) {
          offlineEl.textContent = 'No connection since ' + fmtHHMM(disconnectedSince || lastContactAt) + '. Screen cleared until the board is back.';
          offlineEl.hidden = false;
        }
      }
      return;
    }
    if (silenceMs >= offlineNoticeMs) {
      if (disconnectedSince === null) disconnectedSince = lastContactAt;
      if (dotEl) dotEl.className = 'house-dot off';
      if (statusEl) statusEl.textContent = 'No connection';
      if (offlineEl) {
        offlineEl.textContent = 'No connection since ' + fmtHHMM(disconnectedSince) + '. Panels may be out of date.';
        offlineEl.hidden = false;
      }
      if (mainEl) {
        mainEl.querySelectorAll('.house-panel, .house-crew-room').forEach((card) => {
          card.classList.add('stale');
          const age = card.querySelector('.panel-age');
          const u = Number(card.dataset.updatedAt || 0);
          if (age && u > 0) {
            age.textContent = 'Updated ' + fmtAge(nowMs - u);
            age.classList.add('stale');
          }
        });
      }
      return;
    }
    // Online: still check per-panel staleness individually.
    if (mainEl) {
      mainEl.querySelectorAll('.house-crew-room.stale').forEach((card) => card.classList.remove('stale'));
      mainEl.querySelectorAll('.house-panel').forEach((card) => {
        if (card.dataset.shared === '1') return;
        const u = Number(card.dataset.updatedAt || 0);
        const lim = Number(card.dataset.staleAfterMs || 180000);
        const age = card.querySelector('.panel-age');
        if (u > 0) {
          const isStale = nowMs - u > lim;
          card.classList.toggle('stale', isStale);
          if (age) {
            age.textContent = 'Updated ' + fmtAge(nowMs - u);
            age.classList.toggle('stale', isStale);
          }
        }
      });
    }
  }

  function renderPairing(notice) {
    stopPairPoll();
    if (!mainEl) return;
    mainEl.textContent = '';
    const box = el('section', 'pair-box');
    box.appendChild(el('h1', '', 'Pair this House screen'));
    box.appendChild(el('p', 'pair-sub', 'View-only display. Never signed in as you. On your phone or PC, open House screens, check this screen address, and enter this code:'));
    const codeEl = el('div', 'pair-code', '------');
    codeEl.id = 'pair-code-val';
    const metaEl = el('div', 'pair-meta', 'Requesting a 6-digit code...');
    const form = el('div', 'pair-form');
    const nameIn = el('input', 'pair-input');
    nameIn.type = 'text';
    nameIn.maxLength = 40;
    nameIn.placeholder = 'Screen name (e.g. Spare monitor)';
    nameIn.value = (pairState && pairState.name) || 'Spare monitor';
    const btn = el('button', 'pair-btn', 'Get new code');
    btn.type = 'button';
    form.appendChild(nameIn);
    form.appendChild(btn);
    const errEl = el('div', 'pair-err', notice || '');
    box.appendChild(codeEl);
    box.appendChild(metaEl);
    box.appendChild(form);
    box.appendChild(errEl);
    mainEl.appendChild(box);

    async function requestNewCode(keepNotice) {
      stopPairPoll();
      if (!keepNotice) errEl.textContent = '';
      codeEl.textContent = '------';
      metaEl.textContent = 'Requesting a 6-digit code...';
      try {
        const body = { name: nameIn.value.trim() || 'House screen' };
        if (pairState && pairState.requestId && pairState.pollSecret) {
          body.replaceRequestId = pairState.requestId;
          body.replacePollSecret = pairState.pollSecret;
        }
        const r = await fetch('/house/pair/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(body),
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.ok) {
          errEl.textContent = j.message || 'Could not start pairing.';
          metaEl.textContent = '';
          return;
        }
        pairState = { requestId: j.requestId, pollSecret: j.pollSecret, expiresAt: j.expiresAt, name: j.name };
        codeEl.textContent = j.formattedCode || j.code;
        const tick = () => {
          const left = Math.max(0, Math.ceil((pairState.expiresAt - Date.now()) / 1000));
          metaEl.textContent = left > 0 ? ('Code expires in ' + left + 's') : 'Code expired. Tap Get new code.';
        };
        tick();
        pairTimer = setInterval(async () => {
          tick();
          if (!pairState) return;
          if (Date.now() >= pairState.expiresAt) {
            stopPairPoll();
            codeEl.textContent = '------';
            return;
          }
          try {
            const cr = await fetch('/house/pair/claim', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              credentials: 'same-origin',
              body: JSON.stringify({ requestId: pairState.requestId, pollSecret: pairState.pollSecret }),
            });
            const cj = await cr.json().catch(() => ({}));
            if (cr.ok && cj.ok && cj.status === 'approved') {
              stopPairPoll();
              pairState = null;
              await bootPaired();
            } else if (!cr.ok) {
              stopPairPoll();
              codeEl.textContent = '------';
              errEl.textContent = cj.message || 'Pairing ended. Tap Get new code.';
              metaEl.textContent = '';
            }
          } catch {}
        }, 1500);
      } catch {
        errEl.textContent = 'Could not reach the board.';
        metaEl.textContent = '';
      }
    }

    btn.addEventListener('click', () => requestNewCode(false));
    requestNewCode(Boolean(notice));
  }

  function connectStream() {
    closeStream();
    es = new EventSource('/house/events');
    const onData = (ev) => {
      try {
        const snap = JSON.parse(ev.data);
        lastContactAt = Date.now();
        disconnectedSince = null;
        renderSnapshot(snap);
      } catch {}
    };
    es.addEventListener('snapshot', onData);
    es.addEventListener('update', onData);
    es.addEventListener('heartbeat', () => {
      lastContactAt = Date.now();
      if (disconnectedSince !== null || blanked) {
        disconnectedSince = null;
        fetchHouseState();
      }
    });
    es.addEventListener('revoked', () => {
      wipeScreen('This screen was cut off. Pair again to reconnect.');
    });
    es.onerror = () => {
      if (disconnectedSince === null) disconnectedSince = lastContactAt || Date.now();
      // Probe /house/state to distinguish revocation (401) from network drop.
      fetch('/house/state', { credentials: 'same-origin' }).then((r) => {
        if (r.status === 401) {
          wipeScreen('This screen was cut off or expired. Pair again to reconnect.');
        }
      }).catch(() => {});
    };
  }

  async function fetchHouseState() {
    try {
      const r = await fetch('/house/state', { credentials: 'same-origin' });
      if (r.status === 401) {
        const j = await r.json().catch(() => ({}));
        wipeScreen(j.code === 'screen_revoked' ? 'This screen was cut off. Pair again to reconnect.' : '');
        return false;
      }
      if (!r.ok) return false;
      const snap = await r.json();
      lastContactAt = Date.now();
      disconnectedSince = null;
      renderSnapshot(snap);
      return true;
    } catch {
      return false;
    }
  }

  async function bootPaired() {
    const ok = await fetchHouseState();
    if (ok) connectStream();
  }

  setInterval(updateFreshnessAndOffline, 250);
  bootPaired();
})();
`;

export function housePageHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>House Screen · View only</title>
<link rel="stylesheet" href="/house/house.css">
</head>
<body>
<div class="house-wrap">
  <header class="house-top">
    <div class="house-ident">
      <span class="house-badge">House Screen · View only</span>
      <span class="house-name" id="house-name">Connecting...</span>
      <span class="house-room-pill" id="house-room" hidden></span>
    </div>
    <div class="house-status">
      <span class="house-dot" id="house-dot" aria-hidden="true"></span>
      <span id="house-status-text">Connecting...</span>
    </div>
  </header>
  <div class="house-offline" id="house-offline" role="alert" hidden></div>
  <main class="house-main" id="house-main"></main>
</div>
<script src="/house/house.js"></script>
</body>
</html>`;
}

export const HOUSE_ADMIN_CSS = `
:root{
  --bg:#09111f;--panel:#0e1829;--panel2:#132138;--ink:#eef3fb;--muted:#95a8c5;--line:#243652;
  --amber:#e8bd63;--amber-ink:#111722;--teal:#4fd1c5;--green:#3ddc97;--red:#f87171;--red-bg:#2c1419;
}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:var(--bg);color:var(--ink);font:15px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;min-height:100%}
a{color:var(--teal);text-decoration:none}
a:hover{text-decoration:underline}
.wrap{max-width:960px;margin:0 auto;padding:18px 16px 40px}
.top{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding-bottom:12px;border-bottom:1px solid var(--line)}
.top h1{margin:0;font-size:21px}
.nav{display:flex;gap:12px;align-items:center;flex-wrap:wrap}
.sec{margin-top:20px;background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:16px}
.sec h2{margin:0 0 10px;font-size:16px;color:var(--amber)}
.muted{color:var(--muted);font-size:14px}
.item{padding:12px 14px;border-radius:12px;background:var(--panel2);border:1px solid var(--line);margin-top:10px}
.item-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.item-title{font-weight:750;font-size:16px}
.item-meta{font-size:13px;color:var(--muted);margin-top:3px}
.controls{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:10px}
.inp,.sel{min-height:44px;padding:8px 10px;border-radius:9px;border:1px solid var(--line);background:#081121;color:var(--ink);font:inherit}
.code-inp{width:168px;font:700 18px ui-monospace,SFMono-Regular,Consolas,monospace;letter-spacing:.12em}
.btn{min-height:44px;padding:8px 14px;border-radius:9px;border:1px solid var(--line);background:#172946;color:var(--ink);font:inherit;font-weight:700;cursor:pointer}
.btn-ok{background:var(--amber);color:var(--amber-ink);border-color:var(--amber)}
.btn-danger{background:var(--red-bg);color:#fecaca;border-color:#9e3c4a}
.btn-danger:hover{background:#431b23}
.room-pills{display:flex;gap:6px;flex-wrap:wrap;margin-top:10px}
.room-pill-btn{min-height:40px;padding:6px 12px;border-radius:999px;border:1px solid var(--line);background:#0c172b;color:var(--ink);font:inherit;font-size:13.5px;font-weight:650;cursor:pointer}
.room-pill-btn.active{background:var(--amber);color:var(--amber-ink);border-color:var(--amber)}
.room-pill-btn:disabled{opacity:.45;cursor:not-allowed}
.name-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px}
.tag{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:700;background:#163044;color:var(--teal);margin-left:6px}
.tag.lock{background:var(--red-bg);color:#fecaca}
.msg{margin-top:10px;font-size:14px;min-height:20px;color:var(--teal)}
.msg.err{color:#fecaca}
.bg-cover{position:fixed;inset:0;z-index:9999;background:var(--bg,#081121);color:var(--ink,#eef4ff);display:flex;align-items:center;justify-content:center;padding:24px;text-align:center}
.bg-cover[hidden]{display:none}
.bg-cover-box{max-width:26rem;display:grid;gap:12px;justify-items:center}
`;

export const HOUSE_ADMIN_JS = `(() => {
  const $ = (id) => document.getElementById(id);
  const pendingBox = $('hs-pending');
  const activeBox = $('hs-active');
  const hisBox = $('hs-his');
  const msgEl = $('hs-msg');
  const ROOMS = [
    ['bridge', 'Bridge'],
    ['logs', 'Log Room'],
    ['projects', 'Projects'],
    ['engineering', 'Engineering'],
    ['crew', 'Crew Quarters'],
  ];

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }

  function showMsg(text, isErr) {
    if (!msgEl) return;
    msgEl.textContent = text || '';
    msgEl.className = isErr ? 'msg err' : 'msg';
  }

  function fmtAge(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60) return s + 's ago';
    const m = Math.floor(s / 60);
    if (m < 60) return m + 'm ago';
    return Math.floor(m / 60) + 'h ago';
  }

  let lockedToStation = false;
  let pollTimer = null;
  let es = null;

  function wipeScreens() {
    if (lockedToStation) return;
    lockedToStation = true;
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (es) { try { es.close(); } catch (_) {} es = null; }
    const wrap = document.querySelector('.wrap');
    if (!wrap) return;
    wrap.textContent = '';
    const top = el('header', 'top');
    top.appendChild(el('h1', '', 'Screens'));
    const nav = el('nav', 'nav');
    const a1 = el('a', '', 'Ship');
    a1.href = '/ship';
    const a2 = el('a', '', 'Short list');
    a2.href = '/';
    nav.appendChild(a1);
    nav.appendChild(a2);
    top.appendChild(nav);
    wrap.appendChild(top);
    const sec = el('section', 'sec');
    sec.appendChild(el('p', 'muted', 'Do this on your own screen.'));
    wrap.appendChild(sec);
  }

  async function postJson(url, body) {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(body || {}),
    });
    const j = await r.json().catch(() => ({}));
    if (r.status === 403 && j && j.code === 'station') wipeScreens();
    return { ok: r.ok && j.ok, status: r.status, j };
  }

  function roomSelect(current) {
    const sel = el('select', 'sel');
    for (const [val, label] of ROOMS) {
      const o = el('option', '', label);
      o.value = val;
      if (val === current) o.selected = true;
      sel.appendChild(o);
    }
    return sel;
  }

  function roomPills(currentRoom, disabled, onPick) {
    const bar = el('div', 'room-pills');
    for (const [val, label] of ROOMS) {
      const b = el('button', 'room-pill-btn' + (val === currentRoom ? ' active' : ''), label);
      b.type = 'button';
      b.disabled = Boolean(disabled);
      b.addEventListener('click', () => onPick(val, label));
      bar.appendChild(b);
    }
    return bar;
  }

  async function refresh() {
    if (lockedToStation || signedOutNow) return;
    const r = await fetch('/api/screens', { credentials: 'same-origin', cache: 'no-store' });
    if (r.status === 401) {
      const j = await r.json().catch(() => null);
      if (j && j.code === 'station_locked') { wipeScreens(); return; }
      wipeSignedOut();
      return;
    }
    if (r.status === 403) { wipeScreens(); return; }
    if (!r.ok) { showMsg('Could not load screens.', true); return; }
    const data = await r.json();
    const nowMs = Date.now();

    pendingBox.textContent = '';
    if (!data.pending || !data.pending.length) {
      pendingBox.appendChild(el('p', 'muted', 'No screens waiting to pair. Open /house on a spare monitor to get a 6-digit code.'));
    } else {
      for (const req of data.pending) {
        const card = el('div', 'item');
        card.appendChild(el('div', 'item-title', req.name));
        card.appendChild(el('div', 'item-meta', 'Device address: ' + req.clientIp + ' · requested ' + fmtAge(nowMs - req.createdAt) + ' · ' + req.attemptsLeft + ' tries left'));
        const ctrls = el('div', 'controls');
        const codeIn = el('input', 'inp code-inp');
        codeIn.type = 'text';
        codeIn.inputMode = 'numeric';
        codeIn.maxLength = 7;
        codeIn.placeholder = '000 000';
        codeIn.setAttribute('aria-label', '6-digit pairing code');
        const nameIn = el('input', 'inp');
        nameIn.type = 'text';
        nameIn.maxLength = 40;
        nameIn.value = req.name;
        const rSel = roomSelect('bridge');
        const okBtn = el('button', 'btn btn-ok', 'Approve');
        okBtn.type = 'button';
        const denyBtn = el('button', 'btn btn-danger', 'Deny');
        denyBtn.type = 'button';
        okBtn.addEventListener('click', async () => {
          const res = await postJson('/api/house-screens/pair/' + encodeURIComponent(req.requestId) + '/approve', {
            code: codeIn.value,
            name: nameIn.value,
            room: rSel.value,
          });
          showMsg(res.ok ? ('Paired "' + (res.j.screen && res.j.screen.name) + '".') : (res.j.message || 'Could not approve.'), !res.ok);
          await refresh();
        });
        denyBtn.addEventListener('click', async () => {
          const res = await postJson('/api/house-screens/pair/' + encodeURIComponent(req.requestId) + '/deny', {});
          showMsg(res.ok ? 'Pairing request declined.' : (res.j.message || 'Could not deny.'), !res.ok);
          await refresh();
        });
        ctrls.appendChild(codeIn);
        ctrls.appendChild(nameIn);
        ctrls.appendChild(rSel);
        ctrls.appendChild(okBtn);
        ctrls.appendChild(denyBtn);
        card.appendChild(ctrls);
        pendingBox.appendChild(card);
      }
    }

    activeBox.textContent = '';
    const houseList = data.houseScreens || [];
    if (!houseList.length) {
      activeBox.appendChild(el('p', 'muted', 'No paired House screens yet.'));
    } else {
      for (const sc of houseList) {
        const card = el('div', 'item');
        const head = el('div', 'item-head');
        head.appendChild(el('div', 'item-title', sc.name));
        const cutBtn = el('button', 'btn btn-danger', 'Cut off now');
        cutBtn.type = 'button';
        cutBtn.addEventListener('click', async () => {
          const res = await postJson('/api/house-screens/' + encodeURIComponent(sc.id) + '/revoke', {});
          showMsg(res.ok ? ('Cut off "' + sc.name + '" and wiped its screen.') : (res.j.message || 'Could not cut off.'), !res.ok);
          await refresh();
        });
        head.appendChild(cutBtn);
        card.appendChild(head);
        card.appendChild(el('div', 'item-meta', 'Address: ' + sc.clientIp + ' · last seen ' + fmtAge(nowMs - sc.lastSeen) + (sc.hasSharedDrawing ? ' · showing shared drawing' : '')));

        const nameRow = el('div', 'name-row');
        const nIn = el('input', 'inp');
        nIn.type = 'text';
        nIn.maxLength = 40;
        nIn.value = sc.name;
        nIn.setAttribute('aria-label', 'House screen name');
        const saveBtn = el('button', 'btn', 'Save name');
        saveBtn.type = 'button';
        saveBtn.addEventListener('click', async () => {
          const res = await postJson('/api/house-screens/' + encodeURIComponent(sc.id) + '/name', { name: nIn.value });
          if (!res.ok) showMsg(res.j.message || 'Could not rename.', true);
          else if (res.j.warning) showMsg('Renamed screen to "' + (res.j.screen && res.j.screen.name) + '". ' + res.j.warning, true);
          else showMsg('Renamed screen to "' + (res.j.screen && res.j.screen.name) + '".', false);
          await refresh();
        });
        nameRow.appendChild(nIn);
        nameRow.appendChild(saveBtn);
        if (sc.hasSharedDrawing) {
          const clr = el('button', 'btn', 'Clear shared drawing');
          clr.type = 'button';
          clr.addEventListener('click', async () => {
            const res = await postJson('/api/house-screens/' + encodeURIComponent(sc.id) + '/unshare', {});
            showMsg(res.ok ? 'Cleared shared drawing.' : (res.j.message || 'Could not clear.'), !res.ok);
            await refresh();
          });
          nameRow.appendChild(clr);
        }
        card.appendChild(nameRow);

        card.appendChild(roomPills(sc.room, false, async (roomVal, roomLabel) => {
          const res = await postJson('/api/screens/move', { screen: sc.id, room: roomVal });
          const del = res.ok && res.j && res.j.screen ? res.j.screen.delivered : null;
          const msg = !res.ok
            ? (res.j.message || 'Could not move.')
            : (del === 0
              ? ('"' + sc.name + '" isn\\'t open right now. It will show ' + roomLabel + ' when it\\'s next on.')
              : ('Moved "' + sc.name + '" to ' + roomLabel + '.'));
          showMsg(msg, !res.ok);
          await refresh();
        }));
        activeBox.appendChild(card);
      }
    }

    if (hisBox) {
      hisBox.textContent = '';
      const hisList = data.hisScreens || [];
      if (!hisList.length) {
        hisBox.appendChild(el('p', 'muted', 'No active signed-in screens.'));
      } else {
        for (const hs of hisList) {
          const card = el('div', 'item');
          const title = el('div', 'item-title', hs.name);
          if (hs.current) title.appendChild(el('span', 'tag', 'This screen'));
          if (hs.online) title.appendChild(el('span', 'tag', 'Live on Ship'));
          if (hs.locked) title.appendChild(el('span', 'tag lock', 'Locked'));
          card.appendChild(title);
          card.appendChild(el('div', 'item-meta', (hs.label || 'Browser') + (hs.isStation ? ' · station' : '') + (hs.room ? ' · on ' + hs.room : '')));

          const nameRow = el('div', 'name-row');
          const nIn = el('input', 'inp');
          nIn.type = 'text';
          nIn.maxLength = 40;
          nIn.placeholder = 'Name (e.g. Desk, Phone)';
          nIn.value = hs.screenName || '';
          nIn.setAttribute('aria-label', 'Signed-in screen name');
          const saveBtn = el('button', 'btn', 'Save name');
          saveBtn.type = 'button';
          saveBtn.addEventListener('click', async () => {
            const res = await postJson('/api/screens/' + encodeURIComponent(hs.sid) + '/name', { name: nIn.value });
            if (!res.ok) showMsg(res.j.message || 'Could not save name.', true);
            else if (res.j.warning) showMsg('Named screen "' + res.j.screenName + '". ' + res.j.warning, true);
            else showMsg('Named screen "' + res.j.screenName + '".', false);
            await refresh();
          });
          nameRow.appendChild(nIn);
          nameRow.appendChild(saveBtn);
          card.appendChild(nameRow);

          card.appendChild(roomPills(hs.room || '', hs.locked || !hs.online, async (roomVal, roomLabel) => {
            const res = await postJson('/api/screens/move', { screen: hs.sid, room: roomVal });
            const del = res.ok && res.j && res.j.screen ? res.j.screen.delivered : null;
            const msg = !res.ok
              ? (res.j.message || 'Could not move.')
              : (del === 0
                ? ('"' + hs.name + '" isn\\'t in view. Look at it once, then ask again.')
                : ('Moved "' + hs.name + '" to ' + roomLabel + '.'));
            showMsg(msg, !res.ok);
            await refresh();
          }));
          hisBox.appendChild(card);
        }
      }
    }
  }

  const tabId = 's-' + Math.random().toString(36).slice(2) + '-' + Date.now();
  const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel('muster-session') : null;
  const bcPost = (m) => { try { if (bc) bc.postMessage(Object.assign({ id: tabId }, m)); } catch {} };
  let graceTimer = null;
  let signedOutNow = false;
  let sawActiveHidden = false;
  let bgCover = null;
  let bgCoverMsg = null;
  let bgCoverRetry = null;
  let checkSeq = 0;

  function wipeSignedOut() {
    if (signedOutNow) return;
    signedOutNow = true;
    closeEs();
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    try { document.querySelectorAll('input,textarea').forEach((e) => { e.value = ''; }); } catch {}
    document.body.textContent = '';
    location.replace('/');
  }

  function setCover(mode, text) {
    if (!mode) {
      if (bgCover) { bgCover.hidden = true; bgCover.dataset.bgCover = ''; }
      return;
    }
    if (!bgCover) {
      bgCover = el('div', 'bg-cover');
      bgCover.setAttribute('role', 'status');
      bgCover.setAttribute('aria-live', 'polite');
      const box = el('div', 'bg-cover-box');
      bgCoverMsg = el('p', '', '');
      bgCoverRetry = el('button', 'btn', 'Try again');
      bgCoverRetry.type = 'button';
      bgCoverRetry.hidden = true;
      bgCoverRetry.addEventListener('click', () => checkReturn());
      box.appendChild(bgCoverMsg);
      box.appendChild(bgCoverRetry);
      bgCover.appendChild(box);
      document.body.appendChild(bgCover);
    }
    bgCover.dataset.bgCover = mode;
    bgCoverMsg.textContent = text || 'Checking this screen...';
    bgCoverRetry.hidden = mode !== 'offline';
    bgCover.hidden = false;
  }

  function closeEs() {
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
    if (es) { try { es.close(); } catch {} es = null; }
  }

  function openEs() {
    if (!window.EventSource || lockedToStation || signedOutNow || document.hidden) return;
    if (es && es.readyState !== 2) return;
    if (es) closeEs();
    es = new EventSource('/events');
    es.addEventListener('station', () => { bcPost({ type: 'station' }); setCover(null); wipeScreens(); });
    es.addEventListener('signout', wipeSignedOut);
    es.onerror = () => {
      if (lockedToStation || signedOutNow || document.hidden) return;
      fetch('/api/ship/state', { cache: 'no-store' }).then(async (r) => {
        if (r.status === 401) {
          const j = await r.json().catch(() => null);
          if (j && j.code === 'station_locked') { setCover(null); wipeScreens(); return; }
          wipeSignedOut();
          return;
        }
        if (r.ok) {
          const j = await r.json().catch(() => null);
          if (j && j.isStation) { setCover(null); wipeScreens(); }
        }
      }).catch(() => {});
    };
  }

  function checkReturn() {
    if (lockedToStation || signedOutNow) return;
    const seq = ++checkSeq;
    setCover('checking', 'Checking this screen...');
    fetch('/api/ship/state', { cache: 'no-store' }).then(async (r) => {
      if (seq !== checkSeq || lockedToStation || signedOutNow) return;
      if (r.status === 401) {
        const j = await r.json().catch(() => null);
        if (j && j.code === 'station_locked') { setCover(null); wipeScreens(); return; }
        wipeSignedOut();
        return;
      }
      if (r.ok) {
        const j = await r.json().catch(() => null);
        if (j && j.isStation) { setCover(null); wipeScreens(); return; }
        setCover(null);
        openEs();
        refresh();
        return;
      }
      setCover('offline', 'Could not reach the board. Reload when it is back.');
    }).catch(() => {
      if (seq !== checkSeq || lockedToStation || signedOutNow) return;
      setCover('offline', 'Could not reach the board. Reload when it is back.');
    });
  }

  pollTimer = setInterval(() => {
    if (lockedToStation || signedOutNow || document.hidden) return;
    const active = document.activeElement;
    if (active && (pendingBox.contains(active) || activeBox.contains(active) || (hisBox && hisBox.contains(active)))) return;
    if ([...pendingBox.querySelectorAll('.code-inp')].some((i) => i.value.trim())) return;
    refresh();
  }, 5000);

  if (bc) {
    bc.onmessage = (ev) => {
      const d = ev && ev.data;
      if (!d || d.id === tabId) return;
      if (d.type === 'tab_active') {
        if (document.hidden) {
          if (sawActiveHidden) closeEs();
          else sawActiveHidden = true;
        }
        return;
      }
      if (d.type === 'station') { setCover(null); wipeScreens(); return; }
      if (d.type === 'signed_out') {
        closeEs();
        fetch('/api/ship/state', { cache: 'no-store' }).then(async (r) => {
          if (r.status === 401) {
            const j = await r.json().catch(() => null);
            if (!(j && j.code === 'station_locked')) wipeSignedOut();
          }
        }).catch(() => {});
      }
    };
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      sawActiveHidden = false;
      if (!lockedToStation) setCover('checking', 'Checking this screen...');
      if (es && !graceTimer) graceTimer = setTimeout(closeEs, 10000);
      return;
    }
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
    bcPost({ type: 'tab_active', kind: 'page' });
    checkReturn();
  });

  window.addEventListener('pagehide', closeEs);
  window.addEventListener('pageshow', (ev) => {
    if (ev && ev.persisted) {
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
      bcPost({ type: 'tab_active', kind: 'page' });
      checkReturn();
    }
  });

  if (document.hidden) {
    setCover('checking', 'Checking this screen...');
  } else {
    bcPost({ type: 'tab_active', kind: 'page' });
    refresh();
    openEs();
  }
})();
`;

export function houseAdminPageHtml({ humanName = '' } = {}) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Screens - muster</title>
<link rel="stylesheet" href="/house-screens.css">
</head>
<body>
<main>
<div class="wrap">
  <header class="top">
    <h1>Screens</h1>
    <nav class="nav">
      <a href="/ship">Ship</a>
      <a href="/">Short list</a>
      <span class="muted">Signed in: ${esc(humanName)}</span>
    </nav>
  </header>
  <div class="msg" id="hs-msg" role="status" aria-live="polite"></div>
  <section class="sec">
    <h2>Waiting to pair</h2>
    <div id="hs-pending"><p class="muted">Loading...</p></div>
  </section>
  <section class="sec">
    <h2>Paired House screens (view only)</h2>
    <div id="hs-active"><p class="muted">Loading...</p></div>
  </section>
  <section class="sec">
    <h2>Your signed-in screens</h2>
    <p class="muted">A screen others walk past should be a paired House screen instead.</p>
    <div id="hs-his"><p class="muted">Loading...</p></div>
  </section>
</div>
</main>
<script src="/house-screens.js"></script>
</body>
</html>`;
}
