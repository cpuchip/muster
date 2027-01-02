/* call.mjs: signed-in call screen on the board's own origin (T493/T495).
 *
 * Security & privacy invariants:
 * - Off by default (cfg.callScreen.enabled === true required).
 * - Only a dedicated call_feed token may feed, clear, or read typed messages; it cannot read or touch any other route.
 * - Transcript, pending words, crew shows, and typed messages live STRICTLY in memory: never written to SQLite,
 *   events, tickets, logs, or backups, and wiped immediately on call end, clear, callId change, or 60 s timeout.
 * - Strict contract: unknown keys return 400 unknown_field; oversize payloads return 413 too_large (never cut);
 *   unread typed messages are never silently dropped (429 queue_full past 20 unread).
 * - Spoken words and typed chat approve nothing; decisions only happen via same-origin human
 *   POST /api/tickets/<id>/decide after a two-tap confirm bar.
 * - A call can be about open asks ("Talk about this", T476): the signed-in human asks for it on a page, and the call
 *   desk picks the request up within seconds or it lapses. The request calls seats; it never opens a microphone.
 * - When a call about an ask ends, what was said waits as a draft, in memory like everything else, for a day at
 *   most. Nothing reaches a ticket until the signed-in human picks the lines and taps Keep, and what is kept is
 *   marked as a record from a call, never an answer or an approval.
 * - Canvas room panels are quarantined in their own marked view-only box as plain text (length limits, max 8 panels,
 *   zero links, zero buttons, zero HTML).
 * - /call serves CALL_CSP with script-src 'self' and style-src 'self' (zero inline scripts or inline styles).
 */
import { asksOf, effectText, isDeferred, WAITING } from './state.mjs';
import { sanitizeForStation } from './app.mjs';
import { CLIENT_LINKIFY_JS } from './links.mjs';
import { PASTE_CSS, CLIENT_PASTE_JS } from './paste.mjs';

export const CALL_CSP = "default-src 'none'; img-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

export const MAX_CALL_FEED_BYTES = 1024 * 1024;
const MAX_CALL_ID = 128;
const MAX_NAME = 64;
const MAX_SEATS = 16;
const MAX_LINES = 80;
const MAX_TEXT = 30000;
const MAX_SHOW = 16;
const MAX_SHOW_TEXT = 8000;
const MAX_CARDS = 20;
const MAX_TYPED = 20;
const MAX_CANVAS_PANELS = 8;
const MAX_CANVAS_TITLE = 80;
const MAX_CANVAS_BODY = 500;
const MAX_ABOUT = 8;
const MAX_DESK_SEATS = 32;
export const TALK_SEATS = 4; // at most this many are called about an ask; each one costs a turn on every word he says
const WANT_TTL_MS = 30 * 1000; // a request nobody picked up lapses: it must not start a call minutes later
const DESK_HERE_MS = 15 * 1000; // the desk says it is there every few seconds
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_DRAFTS = 10;
const DEFAULT_STALE_TTL_MS = 60 * 1000;
const DEFAULT_CANVAS_POLL_MS = 5000;

const CONFIG_KEYS = new Set(['enabled', 'staleTtlMs', 'canvasPollMs']);
const FEED_KEYS = new Set(['active', 'callId', 'seats', 'talking', 'speaking', 'lastMinute', 'endsAt', 'pending', 'lines', 'show', 'cards', 'about']);
const SEAT_KEYS = new Set(['name', 'state']);
const PENDING_KEYS = new Set(['text', 'mode', 'why', 'goesAt']);
const PENDING_MODES = new Set(['countdown', 'waiting', 'held']);
const PENDING_WHYS = new Set(['limit', 'silence', 'mic', 'key']);
const LINE_KEYS = new Set(['who', 'text', 'at']);
const SHOW_KEYS = new Set(['who', 'text']);
const SAY_KEYS = new Set(['text']);
const READY_KEYS = new Set(['seats', 'max', 'took', 'refused']);
const REFUSED_KEYS = new Set(['id', 'why']);
const REFUSED_WHYS = new Set(['too_many', 'nobody', 'busy']);
const TALK_KEYS = new Set(['about', 'seats']);
const SUMMARY_KEYS = new Set(['callId', 'who', 'text']);
const KEEP_KEYS = new Set(['draft', 'about', 'lines', 'summary', 'text']);
const DROP_KEYS = new Set(['draft']);
const EMPTY_KEYS = new Set();
const CARD_ID_RE = /^[AD][1-9]\d{0,7}$/;
const CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

const cleanDisplay = (v, max) => {
  if (typeof v !== 'string') return '';
  return v.replace(CTRL_RE, ' ').trim().slice(0, max);
};

function checkKeys(obj, allowed, label) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, status: 400, code: 'bad_request', message: `${label} must be a JSON object` };
  }
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) {
      return { ok: false, status: 400, code: 'unknown_field', message: `unknown field "${k}" in ${label}` };
    }
  }
  return null;
}

function reqStr(val, max, label) {
  if (typeof val !== 'string' || !val.isWellFormed()) {
    return { ok: false, status: 400, code: 'bad_request', message: `${label} must be a string` };
  }
  if (val.length > max) {
    return { ok: false, status: 413, code: 'too_large', message: `${label} exceeds ${max} characters` };
  }
  const clean = val.replace(CTRL_RE, ' ').trim();
  if (!clean) {
    return { ok: false, status: 400, code: 'bad_request', message: `${label} must not be empty` };
  }
  if (clean.length > max) {
    return { ok: false, status: 413, code: 'too_large', message: `${label} exceeds ${max} characters` };
  }
  return { ok: true, value: clean };
}

function optStr(val, max, label) {
  if (val === undefined || val === null) return { ok: true, value: null };
  return reqStr(val, max, label);
}

function optTime(val, label) {
  if (val === undefined || val === null) return { ok: true, value: null };
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    return { ok: false, status: 400, code: 'bad_request', message: `${label} must be a finite epoch ms number or null` };
  }
  return { ok: true, value: Math.round(val) };
}

function optBool(val, label) {
  if (val === undefined) return { ok: true, value: false };
  if (typeof val !== 'boolean') {
    return { ok: false, status: 400, code: 'bad_request', message: `${label} must be true or false` };
  }
  return { ok: true, value: val };
}

export function parseCallScreenConfig(cfg = {}) {
  const nearMiss = Object.keys(cfg || {}).find((k) => k !== 'callScreen' && /^call[_-]?screen$/i.test(k));
  if (nearMiss) {
    throw new Error(`callScreen: config has "${nearMiss}", which the board would ignore; the setting is spelled callScreen`);
  }
  const raw = cfg && cfg.callScreen;
  if (raw === undefined || raw === null) {
    return { enabled: false, staleTtlMs: DEFAULT_STALE_TTL_MS, canvasPollMs: DEFAULT_CANVAS_POLL_MS };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('callScreen: must be an object');
  }
  for (const k of Object.keys(raw)) {
    if (!CONFIG_KEYS.has(k)) {
      throw new Error(`callScreen: unknown setting "${k}" (allowed: enabled, staleTtlMs, canvasPollMs; feed auth uses a call_feed token)`);
    }
  }
  const enabled = raw.enabled === true;
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    throw new Error('callScreen.enabled: must be true or false');
  }
  const staleTtlMs = typeof raw.staleTtlMs === 'number' && Number.isFinite(raw.staleTtlMs) && raw.staleTtlMs >= 50
    ? raw.staleTtlMs
    : DEFAULT_STALE_TTL_MS;
  const canvasPollMs = typeof raw.canvasPollMs === 'number' && Number.isFinite(raw.canvasPollMs) && raw.canvasPollMs >= 200
    ? raw.canvasPollMs
    : DEFAULT_CANVAS_POLL_MS;
  return { enabled, staleTtlMs, canvasPollMs };
}

/* Pure in-memory hub for live call state, crew shows, card pins, and typed chat.
 * Never persisted to disk, SQLite, events, logs, or backups. */
export function makeCallHub({ now = () => Date.now(), staleTtlMs = DEFAULT_STALE_TTL_MS } = {}) {
  let desk = null; // {seats, max, at}: the call desk as it last said it was there
  let want = null; // {id, about, seats, at, state: waiting|taken|refused, why}: the last "Talk about this"
  let lastWantId = Math.max(0, Math.floor(now()) - 1);
  let drafts = []; // what was said on calls about an ask, until kept, dropped or a day old
  let nextDraftId = 1;
  let version = 0;
  let nextLineId = 1;
  // Typed message IDs start from epoch ms so a board restart never resets IDs to 1 and breaks desk since=.
  let lastTypedId = Math.max(0, Math.floor(now()) - 1);
  let ackedTypedId = 0;
  let state = emptyState(0);
  let typed = [];
  const listeners = new Set();

  function emptyState(at) {
    return {
      active: false,
      callId: null,
      updatedAt: at,
      seats: [],
      talking: false,
      speaking: null,
      lastMinute: false,
      endsAt: null,
      pending: null,
      lines: [],
      show: [],
      cards: [],
      about: [],
      aboutSince: null,
    };
  }

  function notify() {
    version += 1;
    for (const fn of listeners) {
      try { fn(version); } catch {}
    }
  }

  /* The words of a call about an ask move here when it ends, however it ends. Not shown as kept, and not kept. */
  function toDraft() {
    if (!state.active || !state.about.length) return;
    const lines = state.lines.filter((l) => l.at >= state.aboutSince);
    if (!lines.length) return;
    const at = now();
    drafts = drafts.filter((d) => d.callId !== state.callId); // the feed was away and came back: one call, one draft
    drafts.push({
      id: nextDraftId++, callId: state.callId, at, until: at + DRAFT_TTL_MS, about: [...state.about],
      lines: lines.map((l, i) => ({ id: i + 1, who: l.who, text: l.text, at: l.at })),
      cut: state.lines.length >= MAX_LINES, summary: null,
    });
    drafts = drafts.slice(-MAX_DRAFTS);
  }

  function sweepDrafts() {
    const had = drafts.length;
    drafts = drafts.filter((d) => d.until > now());
    return drafts.length !== had;
  }

  function wipeNow(keepDraft = true) {
    if (keepDraft) toDraft();
    state = emptyState(now());
    typed = [];
    ackedTypedId = 0;
    notify();
    return { ok: true, version };
  }

  function clear(body) {
    if (body !== undefined) {
      const bad = checkKeys(body, EMPTY_KEYS, 'clear body');
      if (bad) return bad;
    }
    return wipeNow(false);
  }

  function sweep() {
    if (state.active && now() - state.updatedAt > staleTtlMs) {
      wipeNow();
      return true;
    }
    return false;
  }

  function applyFeed(body) {
    const badTop = checkKeys(body, FEED_KEYS, 'feed body');
    if (badTop) return badTop;
    if (typeof body.active !== 'boolean') {
      return { ok: false, status: 400, code: 'bad_request', message: 'active must be true or false' };
    }
    if (!body.active) {
      return wipeNow();
    }

    const cid = reqStr(body.callId, MAX_CALL_ID, 'callId');
    if (!cid.ok) return cid;

    const talking = optBool(body.talking, 'talking');
    if (!talking.ok) return talking;
    const lastMinute = optBool(body.lastMinute, 'lastMinute');
    if (!lastMinute.ok) return lastMinute;
    const speaking = optStr(body.speaking, MAX_NAME, 'speaking');
    if (!speaking.ok) return speaking;
    const endsAt = optTime(body.endsAt, 'endsAt');
    if (!endsAt.ok) return endsAt;

    const seats = [];
    if (body.seats !== undefined) {
      if (!Array.isArray(body.seats)) {
        return { ok: false, status: 400, code: 'bad_request', message: 'seats must be an array' };
      }
      if (body.seats.length > MAX_SEATS) {
        return { ok: false, status: 413, code: 'too_large', message: `seats exceeds ${MAX_SEATS} entries` };
      }
      for (const item of body.seats) {
        const bad = checkKeys(item, SEAT_KEYS, 'seat entry');
        if (bad) return bad;
        const name = reqStr(item.name, MAX_NAME, 'seat.name');
        if (!name.ok) return name;
        const st = reqStr(item.state, MAX_NAME, 'seat.state');
        if (!st.ok) return st;
        seats.push({ name: name.value, state: st.value });
      }
    }

    let pending = null;
    if (body.pending !== undefined && body.pending !== null) {
      const bad = checkKeys(body.pending, PENDING_KEYS, 'pending');
      if (bad) return bad;
      const text = reqStr(body.pending.text, MAX_TEXT, 'pending.text');
      if (!text.ok) return text;
      if (typeof body.pending.mode !== 'string' || !PENDING_MODES.has(body.pending.mode)) {
        return { ok: false, status: 400, code: 'bad_request', message: 'pending.mode must be countdown, waiting, or held' };
      }
      let why = null;
      if (body.pending.why !== undefined && body.pending.why !== null) {
        if (typeof body.pending.why !== 'string' || !PENDING_WHYS.has(body.pending.why)) {
          return { ok: false, status: 400, code: 'bad_request', message: 'pending.why must be limit, silence, mic, key, or null' };
        }
        if (body.pending.mode !== 'held') {
          return { ok: false, status: 400, code: 'bad_request', message: 'pending.why is only allowed when pending.mode is held' };
        }
        why = body.pending.why;
      }
      const goesAt = optTime(body.pending.goesAt, 'pending.goesAt');
      if (!goesAt.ok) return goesAt;
      pending = { text: text.value, mode: body.pending.mode, why, goesAt: goesAt.value };
    }

    const at = now();
    const lines = [];
    if (body.lines !== undefined) {
      if (!Array.isArray(body.lines)) {
        return { ok: false, status: 400, code: 'bad_request', message: 'lines must be an array' };
      }
      if (body.lines.length > MAX_LINES) {
        return { ok: false, status: 413, code: 'too_large', message: `lines exceeds ${MAX_LINES} entries` };
      }
      for (const ln of body.lines) {
        const bad = checkKeys(ln, LINE_KEYS, 'line entry');
        if (bad) return bad;
        const who = reqStr(ln.who, MAX_NAME, 'line.who');
        if (!who.ok) return who;
        const text = reqStr(ln.text, MAX_TEXT, 'line.text');
        if (!text.ok) return text;
        const lineAt = optTime(ln.at, 'line.at');
        if (!lineAt.ok) return lineAt;
        lines.push({ id: nextLineId++, who: who.value, text: text.value, at: lineAt.value ?? at });
      }
    }

    const show = [];
    if (body.show !== undefined) {
      if (!Array.isArray(body.show)) {
        return { ok: false, status: 400, code: 'bad_request', message: 'show must be an array' };
      }
      if (body.show.length > MAX_SHOW) {
        return { ok: false, status: 413, code: 'too_large', message: `show exceeds ${MAX_SHOW} entries` };
      }
      for (const sh of body.show) {
        const bad = checkKeys(sh, SHOW_KEYS, 'show entry');
        if (bad) return bad;
        const who = reqStr(sh.who, MAX_NAME, 'show.who');
        if (!who.ok) return who;
        const text = reqStr(sh.text, MAX_SHOW_TEXT, 'show.text');
        if (!text.ok) return text;
        show.push({ who: who.value, text: text.value });
      }
    }

    const cards = [];
    if (body.cards !== undefined) {
      if (!Array.isArray(body.cards)) {
        return { ok: false, status: 400, code: 'bad_request', message: 'cards must be an array' };
      }
      if (body.cards.length > MAX_CARDS) {
        return { ok: false, status: 413, code: 'too_large', message: `cards exceeds ${MAX_CARDS} entries` };
      }
      for (const c of body.cards) {
        if (typeof c !== 'string' || !CARD_ID_RE.test(c)) {
          return { ok: false, status: 400, code: 'bad_request', message: 'each card must be an ask or to-do id like A407 or D405' };
        }
        cards.push(c);
      }
    }

    const about = [];
    if (body.about !== undefined) {
      if (!Array.isArray(body.about)) {
        return { ok: false, status: 400, code: 'bad_request', message: 'about must be an array' };
      }
      if (body.about.length > MAX_ABOUT) {
        return { ok: false, status: 413, code: 'too_large', message: `about exceeds ${MAX_ABOUT} entries` };
      }
      for (const a of body.about) {
        if (typeof a !== 'string' || !CARD_ID_RE.test(a)) {
          return { ok: false, status: 400, code: 'bad_request', message: 'each about must be an ask or to-do id like A407 or D405' };
        }
        if (!about.includes(a)) about.push(a);
      }
    }

    // All validation passed before mutating state. A new callId wipes all old state and typed queue.
    const sameCall = state.active && state.callId === cid.value;
    if (!sameCall) {
      toDraft();
      typed = [];
      ackedTypedId = 0;
    }
    // only what is said from here on is about the ask; what the call was about before stays out of its draft
    const aboutSince = !about.length ? null : !sameCall ? 0 : state.aboutSince !== null ? state.aboutSince
      : state.lines.reduce((m, l) => Math.max(m, l.at + 1), 0);

    state = {
      active: true,
      callId: cid.value,
      updatedAt: at,
      seats,
      talking: talking.value,
      speaking: speaking.value,
      lastMinute: lastMinute.value,
      endsAt: endsAt.value,
      pending,
      lines,
      show,
      cards,
      about,
      aboutSince,
    };
    notify();
    return { ok: true, version };
  }

  function addTyped(body, by) {
    sweep();
    const bad = checkKeys(body, SAY_KEYS, 'say body');
    if (bad) return bad;
    if (!state.active) {
      return { ok: false, status: 409, code: 'no_call', message: 'No call is on.' };
    }
    const text = reqStr(body.text, MAX_TEXT, 'text');
    if (!text.ok) return text;
    if (typed.length >= MAX_TYPED) {
      return {
        ok: false,
        status: 429,
        code: 'queue_full',
        message: 'Too many unread messages are waiting for the call desk. Wait a moment and try again.',
      };
    }
    const at = now();
    const id = Math.max(lastTypedId + 1, Math.floor(at));
    lastTypedId = id;
    const item = {
      id,
      callId: state.callId,
      text: text.value,
      by: cleanDisplay(by || 'human', MAX_NAME),
      via: 'web-typed',
      at,
    };
    typed.push(item);
    return { ok: true, item: { ...item } };
  }

  function readTyped({ sinceRaw = null, callIdParam = null } = {}) {
    sweep();
    let since = 0;
    if (sinceRaw !== null && sinceRaw !== undefined && sinceRaw !== '') {
      const s = String(sinceRaw);
      if (!/^\d+$/.test(s) || !Number.isSafeInteger(Number(s))) {
        return { ok: false, status: 400, code: 'bad_request', message: 'since must be a non-negative integer' };
      }
      since = Number(s);
    }
    if (callIdParam !== null && callIdParam !== undefined) {
      if (!state.active || callIdParam !== state.callId) {
        return {
          ok: false,
          status: 409,
          code: 'call_changed',
          callId: state.callId,
          message: 'callId does not match the active call',
        };
      }
    }
    if (state.active) {
      const prevAck = ackedTypedId;
      const ack = Math.min(since, lastTypedId);
      if (ack > ackedTypedId) ackedTypedId = ack;
      typed = typed.filter((x) => x.id > ackedTypedId);
      if (ackedTypedId > prevAck) notify();
    }
    return {
      ok: true,
      callId: state.callId,
      items: typed.filter((x) => x.id > since).map((x) => ({ ...x })),
    };
  }

  /* ---- "Talk about this" ---- */

  const deskHere = () => Boolean(desk && now() - desk.at <= DESK_HERE_MS);

  function sweepWant() {
    if (want && want.state === 'waiting' && now() - want.at > WANT_TTL_MS) {
      want = { ...want, state: 'refused', why: 'lapsed' };
      notify();
    }
  }

  /* The desk, every few seconds: I'm here, these seats can be called, and I took (or refused) that request. */
  function ready(body) {
    const bad = checkKeys(body, READY_KEYS, 'ready body');
    if (bad) return bad;
    if (!Array.isArray(body.seats) || body.seats.length > MAX_DESK_SEATS) {
      return { ok: false, status: 400, code: 'bad_request', message: `seats is a list of up to ${MAX_DESK_SEATS} names` };
    }
    const seats = [];
    for (const s of body.seats) {
      const name = reqStr(s, MAX_NAME, 'seat');
      if (!name.ok) return name;
      seats.push(name.value);
    }
    if (!Number.isInteger(body.max) || body.max < 1 || body.max > MAX_SEATS) {
      return { ok: false, status: 400, code: 'bad_request', message: `max is a whole number from 1 to ${MAX_SEATS}` };
    }
    if (body.took !== undefined && body.took !== null && !Number.isSafeInteger(body.took)) {
      return { ok: false, status: 400, code: 'bad_request', message: 'took is a request id or null' };
    }
    if (body.refused !== undefined && body.refused !== null) {
      const no = checkKeys(body.refused, REFUSED_KEYS, 'refused');
      if (no) return no;
      if (!Number.isSafeInteger(body.refused.id) || !REFUSED_WHYS.has(body.refused.why)) {
        return { ok: false, status: 400, code: 'bad_request', message: 'refused is {id, why}, why one of too_many, nobody, busy' };
      }
    }
    const was = deskHere();
    desk = { seats, max: body.max, at: now() };
    let changed = !was;
    // before it lapses, and also after: the desk that took it late did call them, and the page must not say nobody was called
    if (want && (want.state === 'waiting' || want.why === 'lapsed')) {
      if (body.took === want.id) { want = { ...want, state: 'taken' }; changed = true; }
      else if (body.refused && body.refused.id === want.id) { want = { ...want, state: 'refused', why: body.refused.why }; changed = true; }
    }
    sweepWant();
    if (changed) notify();
    const w = want && want.state === 'waiting' ? { id: want.id, about: want.about, seats: [...want.seats] } : null;
    return { ok: true, want: w };
  }

  /* The signed-in human, from a page: call these seats about this ask, or bring them into the call that is on. */
  function talk(body) {
    const bad = checkKeys(body, TALK_KEYS, 'talk body');
    if (bad) return bad;
    if (typeof body.about !== 'string' || !CARD_ID_RE.test(body.about)) {
      return { ok: false, status: 400, code: 'bad_request', message: 'about is an ask or to-do id like A407 or D405' };
    }
    if (!Array.isArray(body.seats) || !body.seats.length || body.seats.some((s) => typeof s !== 'string')) {
      return { ok: false, status: 400, code: 'bad_request', message: 'pick at least one seat to call' };
    }
    sweep();
    sweepWant();
    if (!deskHere()) return { ok: false, status: 409, code: 'no_desk', message: 'The call program is not running at the desk.' };
    const seats = [...new Set(body.seats)];
    const unknown = seats.filter((s) => !desk.seats.includes(s));
    if (unknown.length) return { ok: false, status: 400, code: 'not_callable', message: `The desk cannot call ${unknown.join(', ').slice(0, 200)}.` };
    if (seats.length > TALK_SEATS) return { ok: false, status: 400, code: 'too_many', message: `At most ${TALK_SEATS} at once.` };
    const together = new Set([...(state.active ? state.seats.map((s) => s.name) : []), ...seats]);
    if (together.size > desk.max) return { ok: false, status: 409, code: 'too_many', message: `A call holds ${desk.max} of them at most.` };
    // a second tab, the phone beside the desk, a request sent twice: they are on and it is about this, so nothing starts again
    if (state.active && state.about.includes(body.about) && together.size === state.seats.length) return { ok: true, want: null };
    if (want && want.state === 'waiting') return { ok: false, status: 409, code: 'busy', message: 'The desk is still picking up the last one. Try again in a moment.' };
    lastWantId = Math.max(lastWantId + 1, Math.floor(now()));
    want = { id: lastWantId, about: body.about, seats, at: now(), state: 'waiting', why: null };
    notify();
    return { ok: true, want: { ...want, seats: [...seats] } };
  }

  /* What a page needs to offer the button honestly. No words of the call. */
  function deskView() {
    sweep();
    sweepWant();
    return {
      here: deskHere(),
      seats: deskHere() ? [...desk.seats] : [],
      max: desk ? desk.max : null,
      most: TALK_SEATS,
      call: state.active ? { seats: state.seats.map((s) => s.name), about: [...state.about], talking: state.talking } : null,
      want: want ? { ...want, seats: [...want.seats] } : null,
    };
  }

  /* ---- what was said about an ask, until he keeps or drops it ---- */

  function addSummary(body) {
    const bad = checkKeys(body, SUMMARY_KEYS, 'summary body');
    if (bad) return bad;
    const cid = reqStr(body.callId, MAX_CALL_ID, 'callId');
    if (!cid.ok) return cid;
    const who = reqStr(body.who, MAX_NAME, 'who');
    if (!who.ok) return who;
    const text = reqStr(body.text, MAX_SHOW_TEXT, 'text');
    if (!text.ok) return text;
    sweepDrafts();
    const d = drafts.find((x) => x.callId === cid.value);
    if (!d) return { ok: false, status: 404, code: 'no_draft', message: 'That call has no draft, or he dropped it already.' };
    d.summary = { who: who.value, text: text.value };
    notify();
    return { ok: true };
  }

  const line = (l) => `${l.who}: ${l.text}`;

  /* The text he is about to put on the record, exactly. Never written here: the caller writes it, then drops the draft. */
  function compose(body) {
    const bad = checkKeys(body, KEEP_KEYS, 'keep body');
    if (bad) return bad;
    sweepDrafts();
    const d = drafts.find((x) => x.id === body.draft);
    if (!d) return { ok: false, status: 404, code: 'no_draft', message: 'That draft is gone.' };
    if (typeof body.about !== 'string' || !d.about.includes(body.about)) {
      return { ok: false, status: 400, code: 'bad_request', message: 'about names one of the asks the call was about' };
    }
    const ids = body.lines === undefined ? [] : body.lines;
    if (!Array.isArray(ids) || ids.some((i) => !d.lines.some((l) => l.id === i))) {
      return { ok: false, status: 400, code: 'bad_request', message: 'lines names lines of this draft' };
    }
    if (body.summary !== undefined && typeof body.summary !== 'boolean') {
      return { ok: false, status: 400, code: 'bad_request', message: 'summary is true or false' };
    }
    if (body.summary === true && !d.summary) return { ok: false, status: 400, code: 'bad_request', message: 'there is no summary' };
    const parts = [];
    if (body.summary === true) parts.push(`Summary by ${d.summary.who}: ${d.summary.text}`);
    const picked = d.lines.filter((l) => ids.includes(l.id));
    if (picked.length) parts.push(picked.map(line).join('\n'));
    if (!parts.length) return { ok: false, status: 400, code: 'nothing_picked', message: 'Pick at least one line, or the summary.' };
    const said = parts.join('\n\n');
    let text = said;
    if (body.text !== undefined) {
      const t = reqStr(body.text, MAX_TEXT, 'text');
      if (!t.ok) return t;
      text = t.value;
    }
    return { ok: true, draft: d.id, about: body.about, at: d.at, text, edited: text !== said.trim() };
  }

  function drop(body) {
    const bad = checkKeys(body, DROP_KEYS, 'drop body');
    if (bad) return bad;
    const had = drafts.length;
    drafts = drafts.filter((d) => d.id !== body.draft);
    if (drafts.length === had) return { ok: false, status: 404, code: 'no_draft', message: 'That draft is gone.' };
    notify();
    return { ok: true };
  }

  function snapshot() {
    sweep();
    return {
      version,
      active: state.active,
      callId: state.callId,
      updatedAt: state.updatedAt,
      ackedTypedId,
      seats: state.seats.map((s) => ({ ...s })),
      talking: state.talking,
      speaking: state.speaking,
      lastMinute: state.lastMinute,
      endsAt: state.endsAt,
      pending: state.pending ? { ...state.pending } : null,
      lines: state.lines.map((l) => ({ ...l })),
      show: state.show.map((s) => ({ ...s })),
      cards: [...state.cards],
      about: [...state.about],
    };
  }

  /* All a shared station is told: that a call is on. Written out field by field, so what is added to a call later stays off it. */
  function stationSnapshot() {
    sweep();
    return {
      station: true, active: state.active, callId: null, seats: [], talking: false, speaking: null, lastMinute: false,
      endsAt: null, pending: null, lines: [], show: [], cards: [], about: [], drafts: [],
    };
  }

  /* What waits to be kept, for his own /call screen only. Apart from snapshot() on purpose: other pages send that whole. */
  function waitingDrafts() {
    sweepDrafts();
    return drafts.map((d) => ({ ...d, about: [...d.about], lines: d.lines.map((l) => ({ ...l })), summary: d.summary ? { ...d.summary } : null }));
  }

  const onChange = (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };

  const expireDrafts = () => { if (sweepDrafts()) notify(); };

  return { applyFeed, clear, sweep, expireDrafts, addTyped, readTyped, ready, talk, deskView, addSummary, compose, drop, snapshot, stationSnapshot, waitingDrafts, onChange };
}

/* Quarantine untrusted canvas panels into strict plain text:
 * - Drops talk panels (transcript belongs only behind human sign-in).
 * - Max 8 panels, title <= 80 chars, body <= 500 chars.
 * - Zero HTML, zero links, zero buttons, zero form controls. */
function widgetToPlainLines(w, out) {
  if (!w || typeof w !== 'object') return;
  if (w.type === 'row' && Array.isArray(w.widgets)) {
    for (const c of w.widgets) widgetToPlainLines(c, out);
    return;
  }
  const bits = [];
  if (typeof w.title === 'string' && w.title.trim()) bits.push(cleanDisplay(w.title, 120));
  if (typeof w.label === 'string' && w.label.trim()) bits.push(cleanDisplay(w.label, 120));
  if (typeof w.question === 'string' && w.question.trim()) bits.push(cleanDisplay(w.question, 200));
  if (typeof w.text === 'string' && w.text.trim()) bits.push(cleanDisplay(w.text, 500));
  if (typeof w.value === 'string' || typeof w.value === 'number') bits.push(cleanDisplay(String(w.value), 120));
  if (bits.length) out.push(bits.join(': '));
  if (Array.isArray(w.items)) {
    for (const it of w.items.slice(0, 12)) {
      if (Array.isArray(it) && it.length >= 2) {
        out.push(`${cleanDisplay(String(it[0]), 60)}: ${cleanDisplay(String(it[1]), 120)}`);
      } else if (typeof it === 'string') {
        out.push(cleanDisplay(it, 120));
      } else if (it && typeof it === 'object') {
        const k = cleanDisplay(String(it.label || it.k || it.name || ''), 60);
        const v = cleanDisplay(String(it.value || it.v || it.text || ''), 120);
        if (k || v) out.push(k && v ? `${k}: ${v}` : k || v);
      }
    }
  }
}

export function sanitizeCanvasPanels(rawPanels) {
  if (!Array.isArray(rawPanels)) return [];
  const out = [];
  for (const p of rawPanels) {
    if (!p || typeof p !== 'object') continue;
    const panelName = cleanDisplay(p.panel, 48);
    if (!panelName) continue;
    if (p.place === 'talk' || panelName === 'call' || panelName === 'call-status') continue;
    const title = cleanDisplay(p.title || panelName, MAX_CANVAS_TITLE);
    const by = cleanDisplay(p.by || '', 40);
    const place = typeof p.place === 'string' && ['stage', 'cards'].includes(p.place) ? p.place : 'room';
    const textLines = [];
    if (Array.isArray(p.widgets)) {
      for (const w of p.widgets.slice(0, 40)) widgetToPlainLines(w, textLines);
    }
    const joined = textLines.filter(Boolean).join('\n').slice(0, MAX_CANVAS_BODY);
    out.push({ panel: panelName, title, by, place, body: joined });
    if (out.length >= MAX_CANVAS_PANELS) break;
  }
  return out;
}

function askCardShape(t, a, pinned) {
  const ap = a || {};
  const options = Array.isArray(ap.options) ? ap.options.map(String) : [];
  let effects = null;
  if (ap.effects && typeof ap.effects === 'object') {
    const map = {};
    for (const opt of options) {
      if (Object.hasOwn(ap.effects, opt)) {
        const txt = effectText(ap.effects[opt]);
        if (txt) Object.defineProperty(map, opt, { value: txt, enumerable: true, writable: true, configurable: true });
      }
    }
    if (Object.keys(map).length) effects = map;
  }
  const preview = Array.isArray(t.preview)
    ? t.preview
      .filter((p) => p && typeof p.url === 'string' && /^https?:\/\//i.test(p.url) && typeof p.label === 'string' && p.label)
      .map((p) => ({ label: p.label, url: p.url }))
    : [];
  const previewChanged = t.previewChanged && typeof t.previewChanged === 'object'
    ? { at: t.previewChanged.at || 0, by: t.previewChanged.by || '' }
    : null;
  const files = Array.isArray(t.files)
    ? t.files
      .filter((f) => f && typeof f.sha256 === 'string' && /^[0-9a-f]{64}$/.test(f.sha256) && typeof f.name === 'string' && f.name)
      .map((f) => ({
        sha256: f.sha256,
        name: f.name,
        type: typeof f.type === 'string' ? f.type : 'application/octet-stream',
        size: Number.isFinite(f.size) ? f.size : 0,
        by: typeof f.by === 'string' ? f.by : '',
      }))
    : [];
  return {
    id: ap.id || '',
    ticketId: t.id,
    ticketName: t.name || t.id,
    ticketTitle: t.title || '',
    what: ap.what || '',
    why: ap.why || '',
    against: ap.against || '',
    options,
    effects,
    preview,
    previewChanged,
    files,
    recommend: ap.recommend || null,
    forSeat: ap.forSeat || ap.by || t.worker || t.lead || '',
    recommendSeat: ap.recommendSeat || null,
    askedRecommend: ap.askedRecommend || null,
    action: Boolean(ap.action),
    worker: t.worker || t.lead || '',
    pinned: Boolean(pinned),
  };
}

export function buildAsksSnapshot(app, cardIds = [], opts = {}) {
  const forStation = Boolean(opts && opts.forStation);
  const x = app.exceptions({ forStation });
  const at = x.at || Date.now();
  const openHumanById = new Map();
  if (app.S && app.S.tickets) {
    for (const t of app.S.tickets.values()) {
      if (!WAITING.has(t.state)) continue;
      for (const a of asksOf(t)) {
        if (a && a.to === 'human' && a.id && !isDeferred(a, at)) {
          const fullCard = typeof app.card === 'function' ? app.card(t, a, { forStation }) : t;
          openHumanById.set(a.id, askCardShape(fullCard, fullCard.approval || a, true));
        }
      }
    }
  }

  const pinned = [];
  const pinnedIds = new Set();
  if (Array.isArray(cardIds)) {
    for (const id of cardIds) {
      if (pinnedIds.has(id)) continue;
      const found = openHumanById.get(id);
      if (found) {
        pinnedIds.add(id);
        pinned.push(found);
      }
    }
  }

  const waiting = (x.waiting || [])
    .filter((t) => !(t.approval && t.approval.id && pinnedIds.has(t.approval.id)))
    .map((t) => askCardShape(t, t.approval, false));
  const waitingBehind = (x.afterThese || [])
    .filter((t) => !(t.approval && t.approval.id && pinnedIds.has(t.approval.id)))
    .length;

  const justDecided = (x.justDecided || []).slice(0, 8).map((d) => ({
    approval: d.approval || '',
    ticketId: d.ticket ? d.ticket.id : '',
    ticketName: d.ticket ? (d.ticket.name || d.ticket.id) : '',
    worker: d.ticket ? (d.ticket.worker || '') : '',
    what: d.what || '',
    choice: d.choice || '',
    applied: d.applied ? effectText(d.applied) : '',
    note: d.note || '',
    at: d.at || 0,
    told: (d.told || []).map((w) => ({
      seat: w.seat || '',
      sent: w.sent || null,
      acked: w.acked || null,
      gaveUp: w.gaveUp || null,
      room: Boolean(w.room),
    })),
  }));
  const out = { pinned, waiting, waitingBehind, justDecided, openIds: [...openHumanById.keys()] };
  return forStation ? sanitizeForStation(out) : out;
}

export function callPageHtml({ hasThemeStyle = false, isStation = false } = {}) {
  const themeLink = hasThemeStyle ? '<link rel="stylesheet" href="/theme/style.css">' : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Call · muster</title>
<link rel="stylesheet" href="/call.css">
${themeLink}
<script src="/call.js" defer></script>
</head>
<body class="call-page" data-station="${isStation ? '1' : '0'}">
<header class="call-top">
  <div class="call-brand">
    <a class="call-home" href="/">muster</a>
    <span class="call-title">Call</span>
    <span class="call-dot" id="call-dot" aria-hidden="true"></span>
    <span class="call-live" id="call-live">Connecting...</span>
  </div>
  <div class="call-actions">
    <a class="btn btn-quiet" href="/">Board</a>
    <button type="button" class="btn btn-quiet" id="btn-signout">Sign out</button>
    ${isStation ? '' : '<button type="button" class="btn btn-danger" id="btn-signout-all">Sign out everywhere</button>'}
  </div>
</header>
<div class="signout-confirm" id="signout-all-bar" hidden>
  <span>Sign out every signed-in browser (phone and PC)?</span>
  <div class="confirm-btns">
    <button type="button" class="btn btn-danger" id="btn-signout-all-yes">Yes, sign out all</button>
    <button type="button" class="btn btn-quiet" id="btn-signout-all-no">Cancel</button>
  </div>
</div>
<div class="call-banner" id="call-banner" hidden role="status"></div>
<main class="call-grid">
  <section class="call-col col-asks" id="asks-section" aria-labelledby="h-asks">
    <div class="col-head">
      <h1 id="h-asks">Waiting on you (from board)</h1>
      <span class="col-meta" id="asks-count"></span>
    </div>
    <div class="col-body" id="asks-body">
      <div class="asks-list" id="asks-list"><p class="empty">Loading open questions...</p></div>
      <div class="asks-decided" id="asks-decided"></div>
    </div>
  </section>

  <section class="call-col col-talk" id="call-section" aria-labelledby="h-talk">
    <div class="col-head">
      <h2 id="h-talk">On the call (private)</h2>
      <span class="col-meta" id="call-seats-count"></span>
    </div>
    <div class="talk-status" id="call-status">No active call.</div>
    <div class="talk-about" id="call-about" hidden></div>
    <div class="call-drafts" id="call-drafts" hidden></div>
    <div class="talk-seats" id="call-seats"></div>
    <div class="talk-pending" id="call-pending" hidden></div>
    <section class="talk-show" id="call-show" hidden aria-label="Shown by crew"></section>
    <div class="col-body" id="call-lines">
      <p class="empty">Spoken words appear here while a call is running.</p>
    </div>
    <div class="typed-list" id="call-typed" hidden></div>
    ${isStation ? '' : `<form class="say-form" id="say-form">
      <label class="sr-only" for="say-input">Type a note to the call</label>
      <textarea id="say-input" rows="2" autocomplete="off" placeholder="Type to the call (decides nothing)..."></textarea>
      <button type="submit" class="btn" id="say-send">Send</button>
    </form>`}
    <p class="privacy-note" id="privacy-note">Spoken words and typed chat approve nothing. Kept in memory only, gone when the call ends.</p>
  </section>

  <section class="call-col col-canvas" id="canvas-section" aria-labelledby="h-canvas">
    <div class="col-head">
      <h2 id="h-canvas">Room screen (view-only, from canvas)</h2>
      <span class="col-meta" id="canvas-count"></span>
    </div>
    <div class="col-body" id="canvas-body">
      <p class="empty">No room panels showing.</p>
    </div>
  </section>
</main>
</body>
</html>`;
}

export const CALL_CSS = `*, *::before, *::after { box-sizing: border-box; }
:root {
  --bg: #0f141b;
  --surface: #161d27;
  --raised: #1e2736;
  --line: #2c384b;
  --ink: #ecf1f8;
  --ink-soft: #aeb9c9;
  --ink-faint: #7d899b;
  --accent: #5cb3ff;
  --accent-ink: #08131f;
  --good: #52d18a;
  --warn: #f0b65b;
  --bad: #f26d6d;
}
html, body { margin: 0; padding: 0; background: var(--bg); color: var(--ink);
  font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; line-height: 1.45; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.call-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
  padding: 10px 16px; border-bottom: 1px solid var(--line); background: var(--surface); }
.call-brand { display: flex; align-items: center; gap: 10px; }
.call-home { color: var(--accent); text-decoration: none; font-weight: 700; font-size: 16px; }
.call-title { font-weight: 700; font-size: 15px; }
.call-dot { width: 10px; height: 10px; border-radius: 50%; background: var(--warn); display: inline-block; }
.call-dot.on { background: var(--good); }
.call-dot.off { background: var(--bad); }
.call-live { font-size: 12px; color: var(--ink-soft); }
.call-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.btn { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; min-width: 44px;
  padding: 8px 14px; border-radius: 8px; border: 1px solid var(--accent); background: var(--accent);
  color: var(--accent-ink); font-size: 14px; font-weight: 600; cursor: pointer; text-decoration: none; }
.btn:disabled { opacity: 0.55; cursor: not-allowed; }
.btn-quiet { background: var(--raised); border-color: var(--line); color: var(--ink); }
.btn-danger { background: transparent; border-color: var(--bad); color: var(--bad); }
.btn-rec { border-color: var(--good); }
.signout-confirm, .call-banner { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: 10px; padding: 10px 16px; background: #2b1d22; border-bottom: 1px solid var(--bad); font-size: 14px; }
.call-banner { background: #1d2836; border-bottom-color: var(--accent); }
.signout-confirm[hidden], .call-banner[hidden], .talk-pending[hidden], .talk-show[hidden], .typed-list[hidden], .confirm-bar[hidden], .say-form[hidden] { display: none; }
.confirm-btns { display: flex; gap: 8px; flex-wrap: wrap; }
.call-grid { display: grid; grid-template-columns: minmax(300px, 1.15fr) minmax(300px, 1.1fr) minmax(260px, 0.85fr);
  gap: 14px; padding: 14px; align-items: start; max-width: 1920px; margin: 0 auto; }
.call-col { display: flex; flex-direction: column; min-width: 0; background: var(--surface);
  border: 1px solid var(--line); border-radius: 12px; overflow: hidden; }
.col-canvas { border-style: dashed; background: #131922; }
.col-head { display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 10px 14px; border-bottom: 1px solid var(--line); background: var(--raised); }
.col-head h1, .col-head h2 { margin: 0; font-size: 13px; letter-spacing: 0.06em; text-transform: uppercase; color: var(--ink-soft); }
.col-meta { font-size: 12px; color: var(--ink-faint); }
.col-body { padding: 12px; display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.asks-list, .asks-decided { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.asks-decided:empty { display: none; }
#call-lines { height: 260px; overflow-y: auto; overscroll-behavior: contain; }
.empty { color: var(--ink-faint); font-size: 14px; margin: 8px 0; }
.ask-card { background: var(--raised); border: 1px solid var(--line); border-radius: 10px; padding: 12px;
  display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.ask-card.pinned { border-color: var(--accent); }
.pin-pill { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em;
  padding: 2px 7px; border-radius: 999px; background: var(--accent); color: var(--accent-ink); }
.ask-meta { font-size: 12px; color: var(--ink-faint); display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.ask-meta a { color: var(--accent); text-decoration: none; }
.ask-what { font-size: 16px; font-weight: 700; margin: 0; overflow-wrap: anywhere; }
.ask-previews { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.preview-warn { margin: 0; padding: 6px 9px; border-radius: 7px; border: 1px solid rgba(240, 182, 91, 0.55);
  background: #272115; color: var(--warn); font-size: 12px; font-weight: 600; overflow-wrap: anywhere; }
.preview-btn { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 44px;
  padding: 8px 10px; border-radius: 8px; border: 1px solid var(--accent); background: #142436;
  color: var(--ink); text-decoration: none; min-width: 0; }
.preview-btn.preview-changed { border-color: var(--warn); background: #272115; }
.preview-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 auto; }
.preview-lab { font-size: 14px; font-weight: 600; overflow-wrap: anywhere; }
.preview-url { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px;
  color: var(--ink-soft); overflow-wrap: anywhere; word-break: break-word; }
.preview-go { color: var(--accent); font-weight: 700; flex-shrink: 0; }
.ask-why, .ask-against { font-size: 14px; color: var(--ink-soft); margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
a.url { color: var(--accent); text-decoration: underline; text-underline-offset: 3px; overflow-wrap: anywhere; word-break: break-word; display: inline; padding: 6px 2px; margin: -6px -2px; }
${PASTE_CSS}
.ask-opts { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 4px; }
.btn-has-eff { flex-direction: column; align-items: flex-start; text-align: left; gap: 2px; max-width: 100%; overflow-wrap: anywhere; }
.opt-eff { font-size: 12px; font-weight: 600; color: var(--warn); overflow-wrap: anywhere; }
.confirm-bar { margin-top: 6px; padding: 10px; border-radius: 8px; background: var(--surface);
  border: 1px solid var(--accent); display: flex; flex-direction: column; gap: 8px; }
.confirm-label { font-size: 14px; font-weight: 600; overflow-wrap: anywhere; }
.confirm-eff { color: var(--warn); display: block; margin-top: 2px; }
.confirm-note, .note-input, .say-form textarea { width: 100%; min-height: 44px; padding: 8px 10px; border-radius: 8px;
  border: 1px solid var(--line); background: var(--bg); color: var(--ink); font-size: 14px; font-family: inherit; }
.note-row { display: flex; gap: 6px; margin-top: 4px; }
.note-row input { flex: 1 1 auto; min-width: 0; }
.note-saved { padding: 8px 10px; border-radius: 8px; border: 1px solid rgba(82, 209, 138, 0.55);
  background: #12261d; color: var(--ink); font-size: 13px; overflow-wrap: anywhere; }
.ask-card.decided-inline { border-color: var(--good); background: #12261d; gap: 6px; }
.decided-main { margin: 0; font-size: 15px; color: var(--ink); overflow-wrap: anywhere; }
.decided-main strong { color: var(--good); }
.decided-sub { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
  font-size: 13px; color: var(--ink-soft); overflow-wrap: anywhere; }
.decided-sub a { color: var(--accent); text-decoration: none; font-weight: 600; }
.decided-dismiss { min-height: 44px; min-width: 44px; padding: 6px 12px; font-size: 13px; }
.decided-head { margin: 4px 0 0; font-size: 12px; font-weight: 700; letter-spacing: 0.06em;
  text-transform: uppercase; color: var(--ink-soft); }
.decided-item { font-size: 14px; color: var(--ink); padding: 10px 12px; border-radius: 10px;
  border: 1px solid rgba(82, 209, 138, 0.45); background: #12261d; display: flex; flex-direction: column;
  gap: 4px; overflow-wrap: anywhere; }
.decided-item strong { color: var(--good); }
.decided-item-sub { font-size: 13px; color: var(--ink-soft); }
.decided-item-sub a { color: var(--accent); text-decoration: none; font-weight: 600; }
.talk-status { padding: 8px 14px; border-bottom: 1px solid var(--line); font-size: 13px; color: var(--ink-soft); background: var(--bg); }
.talk-status.live { color: var(--good); font-weight: 600; }
.talk-status.warn { color: var(--warn); font-weight: 600; }
.talk-about { padding: 8px 14px; border-bottom: 1px solid var(--line); font-size: 14px; }
.talk-about a, .draft-meta a { color: var(--accent); }
.talk-about[hidden], .call-drafts[hidden], .draft-keep[hidden], .draft-again[hidden] { display: none; }
.call-drafts { display: flex; flex-direction: column; gap: 10px; padding: 12px; border-bottom: 1px solid var(--line); }
.draft { border: 1px solid var(--accent); border-radius: 10px; background: var(--raised); padding: 12px; display: flex;
  flex-direction: column; gap: 8px; min-width: 0; }
.draft h3 { margin: 0; font-size: 15px; }
.draft-meta { margin: 0; font-size: 13px; color: var(--ink-soft); }
.draft-lines { display: flex; flex-direction: column; gap: 6px; max-height: 320px; overflow-y: auto; overscroll-behavior: contain; }
.draft-line { flex: none; display: flex; gap: 10px; align-items: flex-start; min-height: 44px; padding: 8px 10px; border-radius: 8px;
  border: 1px solid var(--line); background: var(--bg); font-size: 14px; cursor: pointer; }
.draft-line input { width: 20px; height: 20px; flex: none; margin: 1px 0 0; }
.draft-line span { min-width: 0; overflow-wrap: anywhere; white-space: pre-wrap; }
.draft-line b { color: var(--accent); }
.draft-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.draft-keep { display: flex; flex-direction: column; gap: 8px; }
.draft-keep textarea { width: 100%; min-height: 120px; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--line);
  background: var(--bg); color: var(--ink); font-size: 14px; font-family: inherit; resize: vertical; }
.draft-warn { margin: 0; font-size: 13px; color: var(--warn); }
.draft select { min-height: 44px; border-radius: 8px; border: 1px solid var(--line); background: var(--bg); color: var(--ink); padding: 0 10px; font-size: 14px; }
.talk-seats { display: flex; flex-wrap: wrap; gap: 6px; padding: 8px 14px; border-bottom: 1px solid var(--line); }
.talk-seats:empty { display: none; }
.seat-pill { font-size: 12px; padding: 3px 9px; border-radius: 999px; border: 1px solid var(--line);
  background: var(--raised); color: var(--ink-soft); }
.seat-pill.speaking { border-color: var(--good); color: var(--good); }
.talk-pending { margin: 10px 12px 0; padding: 10px; border-radius: 8px; border: 1px solid var(--warn);
  background: #272115; font-size: 14px; white-space: pre-wrap; overflow-wrap: anywhere; height: 112px; overflow-y: auto; overscroll-behavior: contain; }
.talk-pending.idle { border-color: var(--line); background: var(--bg); color: var(--ink-faint); }
.pending-head { font-size: 12px; font-weight: 700; color: var(--warn); margin-bottom: 4px; }
.pending-text { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.ask-card.closed-draft { border-color: var(--warn); background: #241f18; }
.closed-draft-note { font-size: 13px; color: var(--warn); margin: 0; }
.closed-draft-text { margin: 0; padding: 6px 8px; border-radius: 6px; background: var(--bg); border: 1px solid var(--line);
  font-size: 13px; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
.talk-show { margin: 10px 12px 0; padding: 10px; border-radius: 8px; border: 1px solid var(--line);
  background: var(--bg); display: flex; flex-direction: column; gap: 8px; }
.show-label { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; color: var(--ink-faint); }
.show-card { padding: 8px 10px; border-radius: 8px; border: 1px solid var(--line); background: var(--raised);
  display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.show-who { font-size: 12px; font-weight: 700; color: var(--accent); }
.show-text { margin: 0; font-size: 13px; color: var(--ink); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 180px; overflow-y: auto; }
.line-item { padding: 8px 10px; border-radius: 8px; background: var(--bg); border: 1px solid var(--line);
  display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.line-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 12px; color: var(--ink-faint); }
.line-who { font-weight: 700; color: var(--accent); }
.line-text { font-size: 14px; margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.line-actions { display: flex; gap: 6px; }
.line-actions:empty { display: none; }
.typed-list { padding: 8px 12px 0; display: flex; flex-direction: column; gap: 6px; border-top: 1px solid var(--line); }
.typed-item { padding: 8px 10px; border-radius: 8px; border: 1px solid var(--line); background: var(--bg);
  display: flex; flex-direction: column; gap: 4px; font-size: 13px; }
.typed-item.undelivered { border-color: var(--bad); background: #26181c; }
.typed-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 12px; color: var(--ink-faint); }
.typed-badge { font-weight: 700; }
.typed-badge.ok { color: var(--good); }
.typed-badge.warn { color: var(--warn); }
.typed-badge.bad { color: var(--bad); }
.typed-text { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ink); user-select: text; }
.say-form { display: flex; align-items: flex-end; gap: 8px; padding: 10px 12px; border-top: 1px solid var(--line); background: var(--raised); }
.say-form textarea { flex: 1 1 auto; min-width: 0; resize: vertical; }
.privacy-note { margin: 0; padding: 8px 12px 12px; font-size: 12px; color: var(--ink-faint); }
.canvas-card { padding: 10px; border-radius: 8px; border: 1px solid var(--line); background: var(--bg);
  display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.canvas-head { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; color: var(--ink-faint); }
.canvas-title { font-weight: 700; color: var(--ink); overflow-wrap: anywhere; }
.canvas-body { margin: 0; font-size: 13px; color: var(--ink-soft); white-space: pre-wrap; overflow-wrap: anywhere; }
.status-msg { font-size: 13px; color: var(--ink-soft); }
.status-msg:empty { display: none; }
.status-msg.err { color: var(--bad); padding: 8px 10px; border-radius: 8px; border: 1px solid rgba(242, 109, 109, 0.55); background: #26181c; }
@media (max-width: 1023px) {
  .call-grid { grid-template-columns: 1fr; padding: 10px; gap: 12px; }
  .call-top { padding: 8px 12px; }
  #call-lines { height: 240px; }
}
`;

export const CALL_JS = `(function () {
  'use strict';

  const dot = document.getElementById('call-dot');
  const liveLabel = document.getElementById('call-live');
  const banner = document.getElementById('call-banner');
  const asksList = document.getElementById('asks-list');
  const asksDecided = document.getElementById('asks-decided');
  const asksCount = document.getElementById('asks-count');
  const callStatus = document.getElementById('call-status');
  const callSeats = document.getElementById('call-seats');
  const callSeatsCount = document.getElementById('call-seats-count');
  const callPending = document.getElementById('call-pending');
  const callShow = document.getElementById('call-show');
  const callLines = document.getElementById('call-lines');
  const callAbout = document.getElementById('call-about');
  const callDrafts = document.getElementById('call-drafts');
  const privacyNote = document.getElementById('privacy-note');
  const callTyped = document.getElementById('call-typed');
  const canvasBody = document.getElementById('canvas-body');
  const canvasCount = document.getElementById('canvas-count');
  const sayForm = document.getElementById('say-form');
  const sayInput = document.getElementById('say-input');
  const saySend = document.getElementById('say-send');
  let isStation = document.body && document.body.dataset && document.body.dataset.station === '1';
${CLIENT_LINKIFY_JS}
${CLIENT_PASTE_JS}
  const btnSignout = document.getElementById('btn-signout');
  const btnSignoutAll = document.getElementById('btn-signout-all');
  const signoutBar = document.getElementById('signout-all-bar');
  const btnSignoutAllYes = document.getElementById('btn-signout-all-yes');
  const btnSignoutAllNo = document.getElementById('btn-signout-all-no');

  const WHY_LABELS = {
    limit: '10-minute limit',
    silence: 'silence',
    mic: 'mic closed',
    key: 'key',
  };

  let openConfirm = null; // { askId, choice }
  let es = null;
  let signedOut = false;
  let myTyped = []; // tab-local: [{ id, callId, text, status: 'sending'|'delivered'|'undelivered' }]
  const askNodes = new Map(); // key -> { node, sig, ask, closed?: boolean, decided?: boolean }
  const savedDrafts = new Map(); // key -> { note, confirmNote }
  const savedNoteMsg = new Map(); // key -> green note confirmation text
  const localDecided = new Map(); // key -> { key, ask, choice, note, at, told, draftNote }
  const deciding = new Set(); // keys whose answer from this page is on its way
  let latestJustDecided = [];
  let renderedLines = []; // [{ el, who, text }]
  let lastAsksSig = null;
  let lastDecidedSig = null;
  let lastSeatsSig = null;
  let lastPendingSig = null;
  let lastShowSig = null;
  let lastLinesSig = null;
  let lastCanvasSig = null;
  let wasCallActive = false;
  let onStation = false;
  let lastAboutSig = null;
  const draftNodes = new Map(); // draft id -> { node, setSummary }
  const PRIVACY = privacyNote.textContent;

  function setBanner(msg) {
    if (!msg) { banner.hidden = true; banner.textContent = ''; return; }
    banner.textContent = msg;
    banner.hidden = false;
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = String(text);
    return n;
  }

  async function postJson(path, body) {
    let res;
    try {
      res = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
    } catch {
      return { status: 0, ok: false, data: { message: 'The board did not answer.' } };
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) handleSignedOut();
    return { status: res.status, ok: res.ok, data };
  }

  function renderTyped() {
    callTyped.textContent = '';
    if (!myTyped.length) {
      callTyped.hidden = true;
      return;
    }
    callTyped.hidden = false;
    for (const m of myTyped) {
      const item = el('div', 'typed-item' + (m.status === 'undelivered' ? ' undelivered' : ''));
      const head = el('div', 'typed-head');
      const badgeCls = m.status === 'delivered' ? 'ok' : m.status === 'undelivered' ? 'bad' : 'warn';
      const badgeText = m.status === 'delivered' ? 'Delivered' : m.status === 'undelivered' ? 'Not delivered (copy if needed)' : 'Sending...';
      head.appendChild(el('span', 'typed-badge ' + badgeCls, badgeText));
      if (m.status === 'undelivered') {
        const dismiss = el('button', 'btn btn-quiet', 'Dismiss');
        dismiss.type = 'button';
        dismiss.addEventListener('click', () => {
          myTyped = myTyped.filter((x) => x.id !== m.id);
          renderTyped();
        });
        head.appendChild(dismiss);
      }
      item.appendChild(head);
      item.appendChild(el('p', 'typed-text', m.text));
      callTyped.appendChild(item);
    }
  }

  function reconcileTyped(c) {
    if (!myTyped.length) return;
    const active = Boolean(c && c.active);
    const callId = active ? c.callId : null;
    const acked = (c && typeof c.ackedTypedId === 'number') ? c.ackedTypedId : 0;
    const next = [];
    for (const m of myTyped) {
      if (active && m.callId === callId) {
        if (m.status === 'sending' && acked >= m.id) m.status = 'delivered';
        next.push(m);
      } else {
        // Call ended, cleared, expired, or switched callId.
        if (m.status === 'sending') {
          m.status = 'undelivered';
          next.push(m);
        } else if (m.status === 'undelivered') {
          next.push(m);
        }
        // Delivered items from an old call drop cleanly.
      }
    }
    myTyped = next;
    renderTyped();
  }

  function clearReportReplyDrafts() {
    try {
      for (const k of Object.keys(localStorage)) {
        if (k.indexOf('muster:report-reply:') === 0) {
          localStorage.removeItem(k);
        }
      }
    } catch {}
  }

  function clearMusterSessionDrafts() {
    try {
      for (const k of Object.keys(sessionStorage)) {
        if (k.indexOf('muster-col-draft:') === 0 || k.indexOf('muster-note-draft:') === 0 || k === 'muster-return') {
          sessionStorage.removeItem(k);
        }
      }
    } catch {}
  }

  function handleSignedOut() {
    if (signedOut) return;
    signedOut = true;
    clearMusterSessionDrafts();
    try { document.querySelectorAll('input,textarea').forEach((el) => { if (el._pasteTray) el._pasteTray.clear(); }); } catch {}
    if (es) { try { es.close(); } catch {} es = null; }
    try { for (const st of [sessionStorage, localStorage]) for (const k of Object.keys(st)) if (k.indexOf('muster-') === 0) st.removeItem(k); } catch {}
    myTyped = [];
    renderTyped();
    askNodes.clear();
    savedDrafts.clear();
    savedNoteMsg.clear();
    localDecided.clear();
    deciding.clear();
    latestJustDecided = [];
    renderedLines = [];
    lastAsksSig = null;
    lastDecidedSig = null;
    lastSeatsSig = null;
    lastPendingSig = null;
    lastShowSig = null;
    lastLinesSig = null;
    lastCanvasSig = null;
    wasCallActive = false;
    openConfirm = null;
    dot.className = 'call-dot off';
    liveLabel.textContent = 'Signed out';
    setBanner('You are signed out. Open a fresh sign-in link to continue.');
    asksList.textContent = '';
    asksDecided.textContent = '';
    asksCount.textContent = '';
    callStatus.className = 'talk-status';
    callStatus.textContent = 'Signed out.';
    renderAbout([]);
    renderDrafts([]);
    callSeats.textContent = '';
    callSeatsCount.textContent = '';
    callLines.textContent = '';
    callShow.hidden = true;
    callShow.textContent = '';
    callPending.hidden = true;
    callPending.textContent = '';
    if (sayInput) { sayInput.value = ''; sayInput.disabled = true; }
    if (saySend) saySend.disabled = true;
    canvasBody.textContent = '';
    canvasCount.textContent = '';
  }

  function readCardDraft(node, key) {
    const noteEl = node ? node.querySelector('.note-input') : null;
    const confEl = node ? node.querySelector('.confirm-note') : null;
    const prev = savedDrafts.get(key) || { note: '', confirmNote: '' };
    const note = noteEl ? noteEl.value : prev.note;
    const confirmNote = confEl ? confEl.value : prev.confirmNote;
    const confirmOpen = Boolean(openConfirm && openConfirm.askId && openConfirm.askId === key);
    return { note, confirmNote, confirmOpen, hasDraft: Boolean(note || confirmNote || confirmOpen) };
  }

  function renderClosedDraftCard(key, ask, draft) {
    const card = el('article', 'ask-card closed-draft');
    card.dataset.askId = ask.id || '';
    card.dataset.cardKey = key;
    const meta = el('div', 'ask-meta');
    meta.appendChild(el('span', '', (ask.id ? ask.id + ' · ' : '') + (ask.ticketName || '')));
    card.appendChild(meta);
    card.appendChild(el('p', 'ask-what', ask.what || ask.ticketTitle || 'Question closed'));
    card.appendChild(el('p', 'closed-draft-note', 'This question was answered or withdrawn while you were typing. Copy any text you need, then dismiss.'));
    if (draft.note) card.appendChild(el('p', 'closed-draft-text', 'Note draft: ' + draft.note));
    if (draft.confirmNote) card.appendChild(el('p', 'closed-draft-text', 'Confirm note draft: ' + draft.confirmNote));
    const dismiss = el('button', 'btn btn-quiet', 'Dismiss');
    dismiss.type = 'button';
    dismiss.addEventListener('click', () => {
      savedDrafts.delete(key);
      if (openConfirm && openConfirm.askId === key) openConfirm = null;
      const e = askNodes.get(key);
      if (e && e.node.parentNode === asksList) e.node.remove();
      askNodes.delete(key);
      if (!asksList.querySelector('.ask-card')) {
        asksList.textContent = '';
        asksList.appendChild(el('p', 'empty', 'No open questions waiting on you.'));
      }
    });
    card.appendChild(dismiss);
    return card;
  }

  function fmtClock(ms) {
    if (!Number.isFinite(ms)) return '';
    const dt = new Date(ms);
    const hh = String(dt.getHours()).padStart(2, '0');
    const mm = String(dt.getMinutes()).padStart(2, '0');
    return ' at ' + hh + ':' + mm;
  }

  function deliverySentence(d) {
    const told = Array.isArray(d && d.told) ? d.told : [];
    if (!told.length) {
      return d && d.worker ? 'Saved on the board.' : 'Saved on the board (no seat holds it).';
    }
    return told.map((w) => {
      const seat = w.seat || 'the seat';
      if (w.gaveUp) return 'Could not reach ' + seat + '; waits in its inbox.';
      if (w.acked) return seat + ' has it.';
      if (w.sent) return seat + ' was sent it' + fmtClock(w.sent) + '.';
      if (!w.room) return 'Saved on the board; waits in ' + seat + "'s inbox.";
      return 'It is on its way to ' + seat + '.';
    }).join(' ');
  }

  function formatFailReason(r) {
    const raw = (r && r.data && r.data.message) || ('Failed (' + (r ? r.status : 0) + ')');
    const trimmed = String(raw).trim();
    return /[.!?]$/.test(trimmed) ? trimmed : trimmed + '.';
  }

  function showDecidedInPlace(a, key, card, noteInput, { choice, note, srv }) {
    if (openConfirm && openConfirm.askId === a.id) openConfirm = null;
    const draftNote = noteInput ? noteInput.value.trim() : '';
    savedDrafts.delete(key);
    savedNoteMsg.delete(key);
    const eff = (a && a.effects && Object.hasOwn(a.effects, choice)) ? a.effects[choice] : '';
    const rec = {
      key,
      ask: a,
      ticketId: a.ticketId,
      ticketName: a.ticketName,
      worker: a.worker,
      what: (srv && srv.what) || a.what || a.ticketTitle,
      choice: (srv && srv.choice) || choice,
      applied: (srv && typeof srv.applied === 'string' && srv.applied) ? srv.applied : (eff || ''),
      note: (srv && typeof srv.note === 'string' && srv.note) ? srv.note : (note || ''),
      at: (srv && srv.at) || Date.now(),
      told: (srv && Array.isArray(srv.told))
        ? srv.told
        : (a.worker ? [{ seat: a.worker, sent: null, acked: null, gaveUp: null, room: true }] : []),
      draftNote,
    };
    localDecided.set(key, rec);
    const decidedNode = renderDecidedInlineCard(rec);
    const entry = askNodes.get(key);
    const oldNode = (entry && entry.node) || card;
    if (oldNode.parentNode === asksList) {
      asksList.replaceChild(decidedNode, oldNode);
      const rect = decidedNode.getBoundingClientRect();
      if (rect.top < 12) window.scrollBy(0, rect.top - 12);
    }
    askNodes.set(key, {
      node: decidedNode,
      sig: 'decided:' + JSON.stringify(rec.told) + '|' + rec.note + '|' + rec.applied,
      ask: a,
      closed: false,
      decided: true,
    });
  }

  function renderDecidedInlineCard(rec) {
    const card = el('article', 'ask-card decided-inline');
    card.setAttribute('role', 'status');
    card.dataset.askId = (rec.ask && rec.ask.id) || '';
    card.dataset.cardKey = rec.key;

    const main = el('p', 'decided-main');
    main.appendChild(document.createTextNode('You chose: '));
    main.appendChild(el('strong', '', rec.choice));
    const end = /[.!?]$/.test(rec.choice) ? ' ' : '. ';
    main.appendChild(document.createTextNode(end + (rec.applied ? rec.applied + '. ' : '') + deliverySentence(rec)));
    card.appendChild(main);

    const sub = el('div', 'decided-sub');
    const info = el('span', '');
    const parts = [];
    if (rec.ask && rec.ask.id) parts.push(rec.ask.id);
    const what = rec.what || (rec.ask && (rec.ask.what || rec.ask.ticketTitle)) || '';
    if (what) parts.push(what);
    if (rec.note) parts.push('note "' + rec.note + '"');
    appendLinkedText(info, parts.join(' · '), !isStation);
    const tid = (rec.ask && rec.ask.ticketId) || rec.ticketId || '';
    const tname = (rec.ask && rec.ask.ticketName) || rec.ticketName || tid;
    if (tid) {
      if (parts.length) info.appendChild(document.createTextNode(' · '));
      const link = el('a', '', 'Open ' + tname);
      link.href = '/t/' + encodeURIComponent(tid);
      info.appendChild(link);
    }
    sub.appendChild(info);

    const dismiss = el('button', 'btn btn-quiet decided-dismiss', 'Dismiss');
    dismiss.type = 'button';
    dismiss.addEventListener('click', () => {
      localDecided.delete(rec.key);
      const e = askNodes.get(rec.key);
      if (e && e.node.parentNode === asksList) e.node.remove();
      askNodes.delete(rec.key);
      if (!asksList.querySelector('.ask-card')) {
        asksList.textContent = '';
        asksList.appendChild(el('p', 'empty', 'No open questions waiting on you.'));
      }
    });
    sub.appendChild(dismiss);
    card.appendChild(sub);

    if (rec.draftNote) {
      card.appendChild(el('p', 'closed-draft-text', 'Unsent note draft: ' + rec.draftNote));
    }
    return card;
  }

  function renderAskCard(a, key, carry) {
    const card = el('article', 'ask-card' + (a.pinned ? ' pinned' : ''));
    card.dataset.askId = a.id;
    card.dataset.cardKey = key;

    const meta = el('div', 'ask-meta');
    if (a.pinned) meta.appendChild(el('span', 'pin-pill', 'On this call'));
    meta.appendChild(el('span', '', (a.id ? a.id + ' · ' : '') + a.ticketName));
    const tLink = el('a', '', 'Ticket');
    tLink.href = '/t/' + encodeURIComponent(a.ticketId);
    meta.appendChild(tLink);
    if (a.id) {
      const advLink = el('a', '', 'Advisors');
      advLink.href = '/advisors/' + encodeURIComponent(a.id);
      meta.appendChild(advLink);
    }
    card.appendChild(meta);

    const whatP = el('p', 'ask-what');
    appendLinkedText(whatP, a.what || a.ticketTitle, !isStation);
    card.appendChild(whatP);
    const previews = Array.isArray(a.preview)
      ? a.preview.filter((p) => p && typeof p.url === 'string' && /^https?:\\/\\//i.test(p.url) && typeof p.label === 'string' && p.label)
      : [];
    if (previews.length) {
      const pWrap = el('div', 'ask-previews');
      if (a.previewChanged) {
        const who = a.previewChanged.by ? ' (by ' + a.previewChanged.by + ')' : '';
        pWrap.appendChild(el('p', 'preview-warn', 'Preview link changed after this ask was sent' + who + '.'));
      }
      for (const p of previews) {
        const link = el('a', 'preview-btn' + (a.previewChanged ? ' preview-changed' : ''));
        link.href = p.url;
        link.target = '_blank';
        link.rel = 'noreferrer noopener';
        const main = el('span', 'preview-main');
        main.appendChild(el('span', 'preview-lab', p.label));
        main.appendChild(el('span', 'preview-url', p.url));
        link.appendChild(main);
        const go = el('span', 'preview-go', '\u2197');
        go.setAttribute('aria-hidden', 'true');
        link.appendChild(go);
        pWrap.appendChild(link);
      }
      card.appendChild(pWrap);
    }
    if (a.why) {
      const whyP = el('p', 'ask-why');
      appendLinkedText(whyP, a.why, !isStation);
      card.appendChild(whyP);
    }
    if (a.against) {
      const agP = el('p', 'ask-against');
      agP.appendChild(document.createTextNode('Against: '));
      appendLinkedText(agP, a.against, !isStation);
      card.appendChild(agP);
    }

    const opts = el('div', 'ask-opts');
    const optButtons = [];
    const statusMsg = el('div', 'status-msg');
    const noteSaved = el('div', 'note-saved');
    noteSaved.setAttribute('role', 'status');
    const existingNoteMsg = savedNoteMsg.get(key) || '';
    noteSaved.textContent = existingNoteMsg;
    noteSaved.hidden = !existingNoteMsg;

    const confirmBar = el('div', 'confirm-bar');
    confirmBar.hidden = !(openConfirm && openConfirm.askId === a.id);

    const confirmLabel = el('div', 'confirm-label');
    const confirmNote = document.createElement('input');
    confirmNote.type = 'text';
    confirmNote.className = 'confirm-note';
    confirmNote.placeholder = 'Optional short note...';
    if (carry && typeof carry.confirmNote === 'string') confirmNote.value = carry.confirmNote;
    confirmNote.addEventListener('input', () => {
      const cur = savedDrafts.get(key) || { note: '', confirmNote: '' };
      cur.confirmNote = confirmNote.value;
      savedDrafts.set(key, cur);
    });

    const confirmBtns = el('div', 'confirm-btns');
    const btnYes = el('button', 'btn', 'Confirm');
    btnYes.type = 'button';
    const btnNo = el('button', 'btn btn-quiet', 'Cancel');
    btnNo.type = 'button';
    confirmBtns.appendChild(btnYes);
    confirmBtns.appendChild(btnNo);
    confirmBar.appendChild(confirmLabel);
    confirmBar.appendChild(confirmNote);
    const confirmTray = attachPasteTray(confirmNote, { isStation: () => isStation });
    confirmBar.appendChild(confirmBtns);

    function effectFor(choice) {
      return a.effects && Object.hasOwn(a.effects, choice) ? a.effects[choice] : '';
    }

    function setConfirmLabel(choice) {
      confirmLabel.textContent = '';
      confirmLabel.appendChild(document.createTextNode('Confirm "' + choice + '" on ' + a.id + '?'));
      const eff = effectFor(choice);
      if (eff) confirmLabel.appendChild(el('span', 'confirm-eff', ' Also: ' + eff + '.'));
    }

    function showConfirm(choice) {
      if (deciding.has(key)) return;
      openConfirm = { askId: a.id, choice };
      setConfirmLabel(choice);
      btnYes.textContent = 'Confirm';
      statusMsg.className = 'status-msg';
      statusMsg.removeAttribute('role');
      statusMsg.textContent = '';
      confirmBar.hidden = false;
    }

    if (openConfirm && openConfirm.askId === a.id) {
      setConfirmLabel(openConfirm.choice);
    }

    const askerSeat = a.forSeat || a.worker || '';
    const recSeat = a.recommend && !a.action ? (a.recommendSeat || askerSeat) : '';
    const recByOther = Boolean(recSeat && askerSeat && recSeat !== askerSeat);
    for (const opt of a.options) {
      const eff = effectFor(opt);
      const isRec = Boolean(a.recommend === opt && !a.action);
      const recTag = isRec ? (recByOther ? ' (recommended by ' + recSeat + ')' : ' (recommended)') : '';
      if (isStation && eff) {
        const box = el('div', 'btn btn-quiet btn-has-eff');
        box.setAttribute('aria-disabled', 'true');
        box.appendChild(el('span', 'opt-text', opt + recTag));
        box.appendChild(el('span', 'opt-eff', eff + ' · Do this on your own screen'));
        opts.appendChild(box);
        continue;
      }
      const b = el('button', 'btn btn-quiet' + (isRec ? ' btn-rec' : '') + (eff ? ' btn-has-eff' : ''));
      b.type = 'button';
      b.appendChild(el('span', 'opt-text', opt + recTag));
      if (eff) b.appendChild(el('span', 'opt-eff', eff));
      b.addEventListener('click', () => showConfirm(opt));
      optButtons.push(b);
      opts.appendChild(b);
    }

    btnNo.addEventListener('click', () => {
      if (deciding.has(key)) return;
      openConfirm = null;
      btnYes.textContent = 'Confirm';
      statusMsg.className = 'status-msg';
      statusMsg.removeAttribute('role');
      statusMsg.textContent = '';
      confirmBar.hidden = true;
    });

    const noteRow = el('div', 'note-row');
    const noteInput = document.createElement('input');
    noteInput.type = 'text';
    noteInput.className = 'note-input';
    noteInput.placeholder = 'Note on ' + a.ticketName + ' (decides nothing)...';
    if (carry && typeof carry.note === 'string') noteInput.value = carry.note;
    noteInput.addEventListener('input', () => {
      const cur = savedDrafts.get(key) || { note: '', confirmNote: '' };
      cur.note = noteInput.value;
      savedDrafts.set(key, cur);
    });
    const noteBtn = el('button', 'btn btn-quiet', 'Note');
    noteBtn.type = 'button';

    btnYes.addEventListener('click', async () => {
      if (deciding.has(key) || !openConfirm || openConfirm.askId !== a.id) return;
      const choice = openConfirm.choice;
      const sentNote = confirmNote.value.trim();
      btnYes.disabled = true;
      btnNo.disabled = true;
      confirmNote.disabled = true;
      for (const b of optButtons) b.disabled = true;
      btnYes.textContent = 'Sending';
      statusMsg.className = 'status-msg';
      statusMsg.removeAttribute('role');
      statusMsg.textContent = '';
      deciding.add(key);
      if (confirmTray && confirmTray.hasPending()) {
        try {
          await confirmTray.uploadAll('/api/tickets/' + encodeURIComponent(a.ticketId) + '/upload');
        } catch (err) {
          deciding.delete(key);
          btnYes.disabled = false;
          btnNo.disabled = false;
          confirmNote.disabled = false;
          for (const b of optButtons) b.disabled = false;
          btnYes.textContent = 'Try again';
          statusMsg.className = 'status-msg err';
          statusMsg.setAttribute('role', 'alert');
          statusMsg.textContent = 'Could not send your picture: ' + (err && err.message ? err.message : 'upload failed') + ' Your words and picture are still here; tap Try again.';
          return;
        }
      }
      const r = await postJson('/api/tickets/' + encodeURIComponent(a.ticketId) + '/decide', {
        approval: a.id,
        choice,
        note: sentNote,
      });
      if (r.ok) {
        if (confirmTray) confirmTray.clear();
        deciding.delete(key);
        const srv = latestJustDecided.find((d) => d.approval === a.id) || null;
        showDecidedInPlace(a, key, card, noteInput, { choice, note: sentNote, srv });
        lastAsksSig = null;
        fetchState();
      } else if (r.status === 0 || r.status === 409) {
        const chk = await fetchState(false);
        const chkDecided = chk && chk.asks && Array.isArray(chk.asks.justDecided) ? chk.asks.justDecided : [];
        const srv = chkDecided.find((d) => d.approval === a.id) || latestJustDecided.find((d) => d.approval === a.id) || null;
        deciding.delete(key);
        if (srv) {
          showDecidedInPlace(a, key, card, noteInput, { choice: srv.choice || choice, note: srv.note || '', srv });
          if (chk && chk.asks) {
            lastAsksSig = null;
            renderAsks(chk.asks);
            renderCall(chk.call);
            renderCanvas(chk.canvas);
          }
          return;
        }
        btnYes.disabled = false;
        btnNo.disabled = false;
        confirmNote.disabled = false;
        for (const b of optButtons) b.disabled = false;
        btnYes.textContent = 'Try again';
        statusMsg.className = 'status-msg err';
        statusMsg.setAttribute('role', 'alert');
        statusMsg.textContent = 'Could not send your answer: ' + formatFailReason(r) + ' Your words are still here; tap Try again.';
        const openIds = chk && chk.asks && Array.isArray(chk.asks.openIds) ? chk.asks.openIds : null;
        if (chk && chk.asks && (r.status === 409 || (openIds && !openIds.includes(key)))) {
          lastAsksSig = null;
          renderAsks(chk.asks);
          renderCall(chk.call);
          renderCanvas(chk.canvas);
        }
      } else {
        deciding.delete(key);
        btnYes.disabled = false;
        btnNo.disabled = false;
        confirmNote.disabled = false;
        for (const b of optButtons) b.disabled = false;
        btnYes.textContent = 'Try again';
        statusMsg.className = 'status-msg err';
        statusMsg.setAttribute('role', 'alert');
        statusMsg.textContent = 'Could not send your answer: ' + formatFailReason(r) + ' Your words are still here; tap Try again.';
        if (r.status === 404) {
          lastAsksSig = null;
          fetchState();
        }
      }
    });

    let noteTray = null;
    noteBtn.addEventListener('click', async () => {
      if (noteBtn.disabled) return;
      const text = noteInput.value.trim();
      const hasPics = !!(noteTray && noteTray.hasPending());
      if (!text && !hasPics) return;
      noteBtn.disabled = true;
      noteInput.disabled = true;
      noteBtn.textContent = 'Sending';
      savedNoteMsg.delete(key);
      noteSaved.textContent = '';
      noteSaved.hidden = true;
      statusMsg.className = 'status-msg';
      statusMsg.removeAttribute('role');
      statusMsg.textContent = '';
      if (hasPics) {
        try {
          await noteTray.uploadAll('/api/tickets/' + encodeURIComponent(a.ticketId) + '/upload');
        } catch (err) {
          noteBtn.disabled = false;
          noteInput.disabled = false;
          noteBtn.textContent = 'Try again';
          statusMsg.className = 'status-msg err';
          statusMsg.setAttribute('role', 'alert');
          statusMsg.textContent = 'Could not send your picture: ' + (err && err.message ? err.message : 'upload failed') + ' Your words and picture are still here; tap Try again.';
          return;
        }
      }
      if (!text) {
        noteBtn.disabled = false;
        noteInput.disabled = false;
        noteBtn.textContent = 'Note';
        if (noteTray) noteTray.clear();
        const msg = 'Picture attached on ' + a.ticketName + '.';
        savedNoteMsg.set(key, msg);
        noteSaved.textContent = msg;
        noteSaved.hidden = false;
        return;
      }
      const r = await postJson('/api/tickets/' + encodeURIComponent(a.ticketId) + '/note', { text });
      noteBtn.disabled = false;
      noteInput.disabled = false;
      if (r.ok) {
        if (noteTray) noteTray.clear();
        noteBtn.textContent = 'Note';
        noteInput.value = '';
        const cur = savedDrafts.get(key);
        if (cur) { cur.note = ''; if (!cur.confirmNote) savedDrafts.delete(key); }
        const msg = 'Note saved on ' + a.ticketName + '.';
        savedNoteMsg.set(key, msg);
        noteSaved.textContent = msg;
        noteSaved.hidden = false;
      } else {
        noteBtn.textContent = 'Try again';
        statusMsg.className = 'status-msg err';
        statusMsg.setAttribute('role', 'alert');
        statusMsg.textContent = 'Could not save note on ' + a.ticketName + ': ' + formatFailReason(r) + ' Your words are still here; tap Try again.';
      }
    });
    noteRow.appendChild(noteInput);
    noteRow.appendChild(noteBtn);

    if (a.options.length) {
      card.appendChild(opts);
      card.appendChild(confirmBar);
    }
    card.appendChild(noteRow);
    noteTray = attachPasteTray(noteInput, { isStation: () => isStation, afterEl: noteRow });
    card.appendChild(noteSaved);
    card.appendChild(statusMsg);
    return card;
  }

  function renderAsks(asks) {
    const sig = JSON.stringify(asks || null);
    if (sig === lastAsksSig) return;
    lastAsksSig = sig;

    const pinned = (asks && Array.isArray(asks.pinned)) ? asks.pinned : [];
    const waiting = (asks && Array.isArray(asks.waiting)) ? asks.waiting : [];
    const behind = (asks && asks.waitingBehind) || 0;
    const decided = (asks && Array.isArray(asks.justDecided)) ? asks.justDecided : [];
    latestJustDecided = decided;
    const openIdSet = new Set(Array.isArray(asks && asks.openIds) ? asks.openIds : []);
    const allCards = pinned.concat(waiting);
    asksCount.textContent = allCards.length ? String(allCards.length + behind) + ' open' : 'None';

    const nextKeys = new Set();
    const openNodes = [];
    const curChildren = [...asksList.children];
    const decidedSlots = []; // [{ idx, node }]

    // Remember active input + cursor in case a card is rebuilt or reordered.
    const activeEl = document.activeElement;
    let restoreFocus = null;
    if (activeEl && asksList.contains(activeEl)) {
      const cardEl = activeEl.closest && activeEl.closest('.ask-card');
      const activeKey = cardEl && cardEl.dataset.cardKey;
      const cls = activeEl.classList.contains('note-input') ? '.note-input'
        : activeEl.classList.contains('confirm-note') ? '.confirm-note' : null;
      if (activeKey && cls) {
        restoreFocus = { key: activeKey, cls, start: activeEl.selectionStart, end: activeEl.selectionEnd };
      }
    }

    // Remove any empty placeholder before reconciling cards.
    for (const ch of [...asksList.children]) {
      if (!ch.classList.contains('ask-card')) ch.remove();
    }

    for (const a of allCards) {
      const key = a.id || ('check:' + a.ticketId);
      nextKeys.add(key);
      localDecided.delete(key);
      const cardSig = (isStation ? 'S:' : 'O:') + JSON.stringify(a);
      const existing = askNodes.get(key);
      const hasPendingPaste = !!(existing && existing.node && existing.node.querySelector && existing.node.querySelector('.paste-tray:not([hidden])'));
      if (existing && !existing.closed && !existing.decided && (existing.sig === cardSig || hasPendingPaste)) {
        openNodes.push(existing.node);
      } else {
        const carry = existing && !existing.decided
          ? readCardDraft(existing.node, key)
          : (savedDrafts.get(key) || null);
        const node = renderAskCard(a, key, carry);
        if (existing && existing.node.parentNode === asksList) {
          asksList.replaceChild(node, existing.node);
        }
        askNodes.set(key, { node, sig: cardSig, ask: a, closed: false, decided: false });
        openNodes.push(node);
      }
    }

    // Preserve in-place green decided cards, in-flight decides, and off-page draft cards.
    for (const [key, entry] of [...askNodes.entries()]) {
      if (nextKeys.has(key)) continue;
      if (localDecided.has(key)) {
        const rec = localDecided.get(key);
        const srv = decided.find((d) => d.approval === key);
        if (srv) {
          rec.told = Array.isArray(srv.told) ? srv.told : [];
          if (srv.what) rec.what = srv.what;
          if (srv.note) rec.note = srv.note;
          if (srv.applied) rec.applied = srv.applied;
        }
        const curIdx = Math.max(0, curChildren.indexOf(entry.node));
        const newSig = 'decided:' + JSON.stringify(rec.told) + '|' + rec.note + '|' + (rec.applied || '');
        let node = entry.node;
        if (entry.sig !== newSig) {
          node = renderDecidedInlineCard(rec);
          if (entry.node.parentNode === asksList) asksList.replaceChild(node, entry.node);
          askNodes.set(key, { node, sig: newSig, ask: entry.ask, closed: false, decided: true });
        }
        decidedSlots.push({ idx: curIdx, node });
        continue;
      }
      // The board tells the page an ask is closed before his own answer has come back: keep it in its exact slot.
      if (entry.closed || deciding.has(key)) {
        const curIdx = Math.max(0, curChildren.indexOf(entry.node));
        decidedSlots.push({ idx: curIdx, node: entry.node });
        continue;
      }
      const draft = readCardDraft(entry.node, key);
      if (draft.hasDraft) {
        savedDrafts.set(key, { note: draft.note, confirmNote: draft.confirmNote });
        if (openIdSet.has(key)) {
          // Still open on the board (pushed past top 3 by newer asks): keep the live card intact.
          openNodes.push(entry.node);
        } else {
          // Answered, decided, or withdrawn meanwhile: keep text readable/copyable until dismissed.
          if (openConfirm && openConfirm.askId === key) openConfirm = null;
          const closedNode = renderClosedDraftCard(key, entry.ask || {}, draft);
          if (entry.node.parentNode === asksList) asksList.replaceChild(closedNode, entry.node);
          askNodes.set(key, { node: closedNode, sig: 'closed:' + key, ask: entry.ask, closed: true, decided: false });
          openNodes.push(closedNode);
        }
      } else {
        if (entry.node.parentNode === asksList) entry.node.remove();
        askNodes.delete(key);
        savedNoteMsg.delete(key);
      }
    }

    // Splice in-place decided cards back at their exact positions so the list never jumps under his thumb.
    decidedSlots.sort((a, b) => a.idx - b.idx);
    const desiredNodes = openNodes.slice();
    for (const slot of decidedSlots) {
      desiredNodes.splice(Math.min(slot.idx, desiredNodes.length), 0, slot.node);
    }

    if (!desiredNodes.length) {
      asksList.textContent = '';
      asksList.appendChild(el('p', 'empty', 'No open questions waiting on you.'));
    } else {
      for (let i = 0; i < desiredNodes.length; i++) {
        const want = desiredNodes[i];
        const cur = asksList.children[i];
        if (cur !== want) asksList.insertBefore(want, cur || null);
      }
      if (restoreFocus && document.activeElement !== activeEl) {
        const entry = askNodes.get(restoreFocus.key);
        const target = entry && !entry.closed && !entry.decided && entry.node.querySelector(restoreFocus.cls);
        if (target) {
          target.focus();
          try {
            if (typeof restoreFocus.start === 'number') target.setSelectionRange(restoreFocus.start, restoreFocus.end);
          } catch {}
        }
      }
    }

    const decSig = JSON.stringify(decided);
    if (decSig !== lastDecidedSig) {
      lastDecidedSig = decSig;
      asksDecided.textContent = '';
      if (decided.length) {
        asksDecided.appendChild(el('h2', 'decided-head', 'Decided in the last hour'));
        for (const d of decided) {
          const item = el('div', 'decided-item');
          const main = el('div', '');
          main.appendChild(document.createTextNode('You chose: '));
          main.appendChild(el('strong', '', d.choice));
          if (d.what) {
            main.appendChild(document.createTextNode(' on "'));
            appendLinkedText(main, d.what, !isStation);
            main.appendChild(document.createTextNode('"'));
          }
          if (d.applied) main.appendChild(document.createTextNode(' · ' + d.applied));
          if (d.note) {
            main.appendChild(document.createTextNode(' · note "'));
            appendLinkedText(main, d.note, !isStation);
            main.appendChild(document.createTextNode('"'));
          }
          item.appendChild(main);

          const sub = el('div', 'decided-item-sub');
          sub.appendChild(document.createTextNode(deliverySentence(d)));
          if (d.ticketId) {
            sub.appendChild(document.createTextNode(' · '));
            const link = el('a', '', 'Open ' + (d.ticketName || d.ticketId));
            link.href = '/t/' + encodeURIComponent(d.ticketId);
            sub.appendChild(link);
          }
          item.appendChild(sub);
          asksDecided.appendChild(item);
        }
      }
    }
  }

  function renderAbout(ids) {
    const sig = JSON.stringify(ids);
    if (sig === lastAboutSig) return;
    lastAboutSig = sig;
    callAbout.textContent = '';
    callAbout.hidden = !ids.length;
    privacyNote.textContent = !ids.length ? PRIVACY
      : 'Spoken words and typed chat approve nothing. When this call ends, its words wait here for up to a day, in memory only. Nothing goes on a ticket unless you pick it and tap Keep.';
    if (!ids.length) return;
    callAbout.appendChild(document.createTextNode('This call is about '));
    ids.forEach((id, i) => {
      if (i) callAbout.appendChild(document.createTextNode(', '));
      const a = el('a', '', id);
      a.href = '/advisors/' + encodeURIComponent(id);
      callAbout.appendChild(a);
    });
  }

  /* What was said on a call about a question, until he keeps a piece or drops it. Built once per draft, so ticks and
   * trimming stay put while the page updates around them. */
  function draftCard(d) {
    const node = el('article', 'draft');
    const when = (t) => new Date(t).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
    node.appendChild(el('h3', '', 'Keep anything from this call?'));
    const meta = el('p', 'draft-meta', 'Ended ' + when(d.at) + ', about ' + d.about.join(', ') + '. Nothing is kept unless you pick it. The rest is gone '
      + when(d.until) + ', or when the board restarts.' + (d.cut ? ' Only the last things said are here; it was a long call.' : ''));
    node.appendChild(meta);
    const list = el('div', 'draft-lines');
    const boxes = [];
    const row = (who, text, id) => {
      const lab = el('label', 'draft-line');
      const box = el('input');
      box.type = 'checkbox';
      const span = el('span');
      span.appendChild(el('b', '', who + ': '));
      span.appendChild(document.createTextNode(text));
      lab.appendChild(box);
      lab.appendChild(span);
      box.addEventListener('change', compose);
      return { lab, box, id, text: who + ': ' + text };
    };
    let summary = null;
    for (const l of d.lines) {
      const b = row(l.who, l.text, l.id);
      boxes.push(b);
      list.appendChild(b.lab);
    }
    node.appendChild(list);
    const row1 = el('div', 'draft-row');
    const all = el('button', 'btn btn-quiet', 'Pick all');
    const again = el('button', 'btn btn-quiet draft-again', 'Start over');
    const dropBtn = el('button', 'btn btn-danger', 'Drop it all');
    for (const b of [all, again, dropBtn]) { b.type = 'button'; row1.appendChild(b); }
    again.hidden = true;
    node.appendChild(row1);
    const keep = el('div', 'draft-keep');
    keep.hidden = true;
    const area = el('textarea');
    area.setAttribute('aria-label', 'What goes on the ticket, exactly');
    keep.appendChild(area);
    keep.appendChild(el('p', 'draft-warn', "This is exactly what goes on the ticket. The board's record can't be deleted, and every seat on the board can read it. Take out anything personal."));
    const row2 = el('div', 'draft-row');
    let about = null;
    if (d.about.length > 1) {
      about = el('select');
      about.setAttribute('aria-label', 'Which question it goes with');
      for (const id of d.about) { const o = el('option', '', 'With ' + id); o.value = id; about.appendChild(o); }
      row2.appendChild(about);
    }
    const keepBtn = el('button', 'btn', 'Keep on the ticket');
    keepBtn.type = 'button';
    row2.appendChild(keepBtn);
    keep.appendChild(row2);
    node.appendChild(keep);
    const msg = el('p', 'status-msg');
    msg.setAttribute('role', 'status');
    node.appendChild(msg);
    let edited = false;
    let armed = 0;
    let sending = false;
    let dropArmed = 0;
    const calm = () => { armed = 0; keepBtn.textContent = 'Keep on the ticket'; };
    function compose() {
      calm();
      const parts = [];
      if (summary && summary.box.checked) parts.push('Summary by ' + summary.text);
      const said = boxes.filter((b) => b.box.checked).map((b) => b.text);
      if (said.length) parts.push(said.join('\\n'));
      area.value = parts.join('\\n\\n');
      keep.hidden = !parts.length;
    }
    const lock = (on) => {
      edited = on;
      again.hidden = !on;
      all.disabled = on;
      for (const b of boxes.concat(summary ? [summary] : [])) b.box.disabled = on;
    };
    // once he trims by hand the ticks stand still, or the next tick would undo his trimming
    area.addEventListener('input', () => { calm(); if (!edited) lock(true); });
    again.addEventListener('click', () => { lock(false); compose(); });
    all.addEventListener('click', () => { for (const b of boxes) b.box.checked = true; compose(); });
    dropBtn.addEventListener('click', async () => {
      if (sending) return;
      if (Date.now() - dropArmed > 6000) {
        dropArmed = Date.now();
        dropBtn.textContent = 'Drop it for good?';
        setTimeout(() => { if (Date.now() - dropArmed >= 6000) dropBtn.textContent = 'Drop it all'; }, 6100);
        return;
      }
      if (Date.now() - dropArmed < 450) return;
      sending = true;
      const r = await postJson('/api/call/drop', { draft: d.id });
      sending = false;
      if (!r.ok && r.status !== 404) { msg.className = 'status-msg err'; msg.textContent = (r.data && r.data.message) || 'Not dropped.'; }
    });
    keepBtn.addEventListener('click', async () => {
      if (sending || !area.value.trim()) return;
      if (!armed) {
        armed = Date.now();
        keepBtn.textContent = 'Keep it for good?';
        return;
      }
      if (Date.now() - armed < 450) return;
      sending = true;
      keepBtn.disabled = true;
      const body = { draft: d.id, about: about ? about.value : d.about[0], lines: boxes.filter((b) => b.box.checked).map((b) => b.id) };
      if (summary && summary.box.checked) body.summary = true;
      if (edited) body.text = area.value;
      const r = await postJson('/api/call/keep', body);
      sending = false;
      keepBtn.disabled = false;
      calm();
      if (r.ok) setBanner('Kept on ' + r.data.ticket + ' as a record of the call. The rest of the call is gone.');
      else {
        msg.className = 'status-msg err';
        msg.textContent = r.status === 0 ? 'The board did not answer. Look at the ticket before you try again.' : ((r.data && r.data.message) || 'Not kept.');
      }
    });
    return {
      node,
      setSummary(s) {
        if (!s || summary) return;
        summary = row(s.who, s.text, null);
        summary.lab.insertBefore(el('b', '', 'Summary'), summary.lab.lastChild);
        summary.box.disabled = edited;
        list.insertBefore(summary.lab, list.firstChild);
      },
    };
  }

  function renderDrafts(drafts) {
    const list = Array.isArray(drafts) ? drafts : [];
    const ids = new Set(list.map((d) => d.id));
    for (const [id, n] of [...draftNodes]) if (!ids.has(id)) { n.node.remove(); draftNodes.delete(id); }
    for (const d of list) {
      let n = draftNodes.get(d.id);
      if (!n) { n = draftCard(d); draftNodes.set(d.id, n); callDrafts.insertBefore(n.node, callDrafts.firstChild); }
      n.setSummary(d.summary);
    }
    callDrafts.hidden = !list.length;
  }

  function renderCall(c) {
    onStation = Boolean(c && c.station);
    if (sayForm) sayForm.hidden = onStation;
    if (onStation) {
      // wipe whatever this page showed while it was one of his own screens, then say only this much
      myTyped = [];
      renderTyped();
      if (sayInput) sayInput.value = '';
      renderCall(null);
      onStation = true;
      if (sayForm) sayForm.hidden = true;
      callStatus.textContent = c.active ? 'A call is on.' : 'No active call.';
      wasCallActive = Boolean(c.active);
      if (!wasCallActive && document.hidden && es && !graceTimer) {
        if (sawActiveHidden) closeStream();
        else graceTimer = setTimeout(closeStream, 10000);
      }
      callLines.textContent = '';
      callLines.appendChild(el('p', 'empty', 'This is a shared station. What is said on a call shows only on your own screens.'));
      lastLinesSig = 'station';
      renderCanvas([]);
      return;
    }
    reconcileTyped(c);
    renderDrafts(c && c.drafts);
    renderAbout((c && c.active && c.about) || []);

    if (!c || !c.active) {
      wasCallActive = false;
      if (document.hidden && es && !graceTimer) {
        if (sawActiveHidden) closeStream();
        else graceTimer = setTimeout(closeStream, 10000);
      }
      callStatus.className = 'talk-status';
      callStatus.textContent = 'No active call.';
      if (lastSeatsSig !== '[]') {
        lastSeatsSig = '[]';
        callSeats.textContent = '';
        callSeatsCount.textContent = '';
      }
      if (lastPendingSig !== 'inactive') {
        lastPendingSig = 'inactive';
        callPending.hidden = true;
        callPending.className = 'talk-pending';
        callPending.textContent = '';
      }
      if (lastShowSig !== '[]') {
        lastShowSig = '[]';
        callShow.hidden = true;
        callShow.textContent = '';
      }
      if (lastLinesSig !== 'inactive') {
        lastLinesSig = 'inactive';
        renderedLines = [];
        callLines.textContent = '';
        callLines.appendChild(el('p', 'empty', 'Spoken words appear here while a call is running.'));
      }
      return;
    }

    if (c.lastMinute) {
      callStatus.className = 'talk-status warn';
      callStatus.textContent = 'One minute left on the microphone.';
    } else if (c.talking) {
      callStatus.className = 'talk-status live';
      callStatus.textContent = 'Microphone is on (listening).';
    } else if (c.speaking) {
      callStatus.className = 'talk-status live';
      callStatus.textContent = c.speaking + ' is speaking.';
    } else {
      callStatus.className = 'talk-status';
      callStatus.textContent = 'Call active.';
    }

    const seats = Array.isArray(c.seats) ? c.seats : [];
    const seatsSig = JSON.stringify(seats);
    if (seatsSig !== lastSeatsSig) {
      lastSeatsSig = seatsSig;
      callSeats.textContent = '';
      callSeatsCount.textContent = seats.length ? String(seats.length) + ' on' : '';
      for (const s of seats) {
        const pill = el('span', 'seat-pill' + (s.state === 'speaking' ? ' speaking' : ''), s.name + ' · ' + s.state);
        callSeats.appendChild(pill);
      }
    }

    // Pending keeps a fixed-height slot for the whole active call so lines and the typing box never shift.
    const pendingVal = (c.pending && c.pending.text) ? c.pending : null;
    const pendingSig = 'active:' + JSON.stringify(pendingVal);
    if (pendingSig !== lastPendingSig) {
      lastPendingSig = pendingSig;
      callPending.hidden = false;
      callPending.textContent = '';
      if (pendingVal) {
        callPending.className = 'talk-pending';
        let label = 'Waiting to send';
        if (pendingVal.mode === 'held') {
          const reason = pendingVal.why && WHY_LABELS[pendingVal.why] ? ' (' + WHY_LABELS[pendingVal.why] + ')' : '';
          label = 'Held, not sent' + reason;
        } else if (pendingVal.mode === 'countdown') {
          label = 'Sending soon';
        }
        callPending.appendChild(el('div', 'pending-head', label));
        callPending.appendChild(el('p', 'pending-text', pendingVal.text));
      } else {
        callPending.className = 'talk-pending idle';
        callPending.appendChild(el('p', 'pending-text', 'Your spoken words appear here before they send.'));
      }
    }

    const shows = Array.isArray(c.show) ? c.show : [];
    const showSig = JSON.stringify(shows);
    if (showSig !== lastShowSig) {
      lastShowSig = showSig;
      callShow.textContent = '';
      if (shows.length) {
        callShow.hidden = false;
        callShow.appendChild(el('div', 'show-label', 'Shown by crew'));
        for (const sh of shows) {
          const box = el('div', 'show-card');
          box.appendChild(el('div', 'show-who', sh.who));
          const st = el('p', 'show-text');
          appendLinkedText(st, sh.text, !isStation);
          box.appendChild(st);
          callShow.appendChild(box);
        }
      } else {
        callShow.hidden = true;
      }
    }

    const lines = Array.isArray(c.lines) ? c.lines : [];
    // Compare by visible content (who, text) so unchanged 15s beats never rebuild or jump the scroll box.
    const linesSig = JSON.stringify(lines.map((l) => [l.who, l.text]));
    if (linesSig !== lastLinesSig) {
      const wasAtBottom = !wasCallActive || (callLines.scrollHeight - callLines.clientHeight - callLines.scrollTop) <= 24;
      const boxTop = callLines.getBoundingClientRect().top;
      let anchor = null;
      if (!wasAtBottom && renderedLines.length) {
        for (let i = 0; i < renderedLines.length; i++) {
          const r = renderedLines[i].el.getBoundingClientRect();
          if (r.bottom > boxTop + 1) {
            anchor = { who: renderedLines[i].who, text: renderedLines[i].text, offset: r.top - boxTop, idx: i };
            break;
          }
        }
      }
      lastLinesSig = linesSig;
      renderedLines = [];
      callLines.textContent = '';
      if (!lines.length) {
        callLines.appendChild(el('p', 'empty', 'Call started. Waiting for words...'));
      } else {
        for (const ln of lines) {
          const item = el('div', 'line-item');
          item.dataset.lineId = String(ln.id || '');
          const head = el('div', 'line-head');
          head.appendChild(el('span', 'line-who', ln.who));
          head.appendChild(el('div', 'line-actions')); // room for future Keep action
          item.appendChild(head);
          const lt = el('p', 'line-text');
          appendLinkedText(lt, ln.text, !isStation);
          item.appendChild(lt);
          callLines.appendChild(item);
          renderedLines.push({ el: item, who: ln.who, text: ln.text });
        }
        if (wasAtBottom) {
          callLines.scrollTop = callLines.scrollHeight;
        } else if (anchor) {
          // Restore to the exact first visible line (even when old lines rolled off past 80).
          let match = null;
          let bestDist = Infinity;
          for (let i = 0; i < renderedLines.length; i++) {
            const rl = renderedLines[i];
            if (rl.who === anchor.who && rl.text === anchor.text) {
              const dist = Math.abs(i - anchor.idx);
              if (dist < bestDist) { bestDist = dist; match = rl; }
            }
          }
          if (match) {
            const curBoxTop = callLines.getBoundingClientRect().top;
            const curTop = match.el.getBoundingClientRect().top;
            callLines.scrollTop += (curTop - curBoxTop) - anchor.offset;
          } else {
            callLines.scrollTop = 0;
          }
        }
      }
    }
    wasCallActive = true;
  }

  /* Quarantined view-only canvas panels: plain text ONLY (textContent), zero links, zero buttons, zero HTML. */
  function renderCanvas(panels) {
    const list = Array.isArray(panels) ? panels : [];
    const sig = JSON.stringify([onStation, list]);
    if (sig === lastCanvasSig) return;
    lastCanvasSig = sig;
    canvasBody.textContent = '';
    canvasCount.textContent = list.length ? String(list.length) : '';
    if (!list.length) {
      canvasBody.appendChild(el('p', 'empty', onStation ? 'Not shown on a shared station.' : 'No room panels showing.'));
      return;
    }
    for (const p of list) {
      const card = el('div', 'canvas-card');
      const head = el('div', 'canvas-head');
      head.appendChild(el('span', 'canvas-title', p.title));
      if (p.by) head.appendChild(el('span', '', p.by));
      card.appendChild(head);
      if (p.body) card.appendChild(el('p', 'canvas-body', p.body));
      canvasBody.appendChild(card);
    }
  }

  async function fetchState(apply = true) {
    if (signedOut) return null;
    try {
      const r = await fetch('/api/call/state', { cache: 'no-store' });
      if (r.status === 401) { handleSignedOut(); return null; }
      if (!r.ok) return null;
      const data = await r.json();
      if (data && data.ok) {
        if (apply) {
          renderAsks(data.asks);
          renderCall(data.call);
          renderCanvas(data.canvas);
        }
        return data;
      }
    } catch {}
    return null;
  }

  const tabId = 'c-' + Math.random().toString(36).slice(2) + '-' + Date.now();
  const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel('muster-session') : null;
  const bcPost = (m) => { try { if (bc) bc.postMessage(Object.assign({ id: tabId }, m)); } catch {} };
  let graceTimer = null;
  let sawActiveHidden = false;

  if (isStation) bcPost({ type: 'station' });

  function closeStream() {
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
    if (es) { try { es.close(); } catch {} es = null; }
    if (!signedOut) {
      dot.className = 'call-dot';
      liveLabel.textContent = 'Paused';
    }
  }

  function applyStationDown() {
    if (isStation) return;
    isStation = true;
    clearMusterSessionDrafts();
    clearReportReplyDrafts();
    document.querySelectorAll('input,textarea').forEach((el) => { if (el._pasteTray) el._pasteTray.clear(); });
    stripLinkedUrls(document);
    if (document.body) document.body.dataset.station = '1';
    if (sayForm) sayForm.remove();
    if (btnSignoutAll) btnSignoutAll.remove();
    if (signoutBar) signoutBar.remove();
    askNodes.clear();
    asksList.textContent = '';
    lastAsksSig = null;
    lastShowSig = null;
    lastLinesSig = null;
    fetchState();
  }

  function connect() {
    if (signedOut || !window.EventSource || document.hidden) return;
    if (es && es.readyState !== 2) return;
    if (es) { try { es.close(); } catch {} es = null; }
    const s = new EventSource('/call/events');
    es = s;
    s.onopen = () => {
      dot.className = 'call-dot on';
      liveLabel.textContent = 'Live';
    };
    s.addEventListener('snapshot', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d.asks) renderAsks(d.asks);
        if (d.call) renderCall(d.call);
        if (d.canvas) renderCanvas(d.canvas);
      } catch {}
    });
    s.addEventListener('call', (ev) => {
      try { renderCall(JSON.parse(ev.data)); } catch {}
    });
    s.addEventListener('asks', (ev) => {
      try { renderAsks(JSON.parse(ev.data)); } catch {}
    });
    s.addEventListener('canvas', (ev) => {
      try { renderCanvas(JSON.parse(ev.data)); } catch {}
    });
    s.addEventListener('station', () => {
      bcPost({ type: 'station' });
      applyStationDown();
    });
    s.addEventListener('signout', handleSignedOut);
    s.onerror = () => {
      if (signedOut || document.hidden) return;
      dot.className = 'call-dot';
      liveLabel.textContent = 'Reconnecting...';
      fetchState();
    };
  }

  if (sayForm && sayInput && saySend) {
    sayForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const text = sayInput.value.trim();
      if (!text) return;
      saySend.disabled = true;
      const r = await postJson('/api/call/say', { text });
      saySend.disabled = false;
      if (r.ok && r.data && r.data.item) {
        sayInput.value = '';
        myTyped.push({ id: r.data.item.id, callId: r.data.item.callId, text: r.data.item.text, status: 'sending' });
        renderTyped();
        setBanner('Sent to call (typed chat decides nothing).');
        setTimeout(() => setBanner(''), 3000);
      } else {
        // Keep text in box on failure (e.g. 409 no call is on, 429 queue full, 413 too large).
        setBanner(r.status === 0 ? 'The board did not answer. Your text is still here; try again.' : ((r.data && r.data.message) || 'Could not send.'));
      }
    });

    sayInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        sayForm.requestSubmit();
      }
    });
  }

  btnSignout.addEventListener('click', async () => {
    btnSignout.disabled = true;
    signedOut = true;
    clearReportReplyDrafts();
    if (es) { try { es.close(); } catch {} es = null; }
    await postJson('/api/signout', {});
    bcPost({ type: 'signed_out', byPerson: true });
    signedOut = false;
    handleSignedOut();
  });

  if (btnSignoutAll) {
    btnSignoutAll.addEventListener('click', () => {
      signoutBar.hidden = false;
    });
  }
  if (btnSignoutAllNo) {
    btnSignoutAllNo.addEventListener('click', () => {
      signoutBar.hidden = true;
    });
  }
  if (btnSignoutAllYes) {
    btnSignoutAllYes.addEventListener('click', async () => {
      btnSignoutAllYes.disabled = true;
      signedOut = true;
      clearReportReplyDrafts();
      if (es) { try { es.close(); } catch {} es = null; }
      await postJson('/api/signout-all', {});
      bcPost({ type: 'signed_out', byPerson: true });
      signoutBar.hidden = true;
      signedOut = false;
      handleSignedOut();
    });
  }

  if (bc) {
    bc.onmessage = (ev) => {
      const d = ev && ev.data;
      if (!d || d.id === tabId) return;
      if (d.type === 'tab_active') {
        if (document.hidden) {
          if (wasCallActive) {
            if (d.kind === 'call') closeStream();
          } else if (sawActiveHidden) {
            closeStream();
          } else {
            sawActiveHidden = true;
          }
        }
        return;
      }
      if (d.type === 'station') {
        if (!isStation && !signedOut) applyStationDown();
        return;
      }
      if (d.type === 'signed_out') {
        closeStream();
        fetch('/api/call/state', { cache: 'no-store' }).then((r) => {
          if (r.status === 401) handleSignedOut();
        }).catch(() => {});
      }
    };
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      sawActiveHidden = false;
      if (!wasCallActive && es && !graceTimer) graceTimer = setTimeout(closeStream, 10000);
      return;
    }
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
    bcPost({ type: 'tab_active', kind: 'call' });
    if (!signedOut && (!es || es.readyState !== 1)) {
      fetchState();
      connect();
    }
  });

  window.addEventListener('pagehide', closeStream);
  window.addEventListener('pageshow', (ev) => {
    if (signedOut) return;
    if (ev.persisted || !es || es.readyState === 2) {
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
      bcPost({ type: 'tab_active', kind: 'call' });
      fetchState();
      connect();
    }
  });
  if (!document.hidden) {
    bcPost({ type: 'tab_active', kind: 'call' });
    fetchState();
    connect();
  }
})();
`;
