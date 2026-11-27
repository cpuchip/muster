/* hub.mjs: who has been talking to whom on the chillacks hub, by name and count, and which direct messages
 * nobody answered.
 *
 * The hub keeps every message in an archive on its own box, one JSON line each. A collector there reads it and
 * keeps, of each line, only who sent it, to whom or to which channel, its kind, its id and its time; the text
 * is never kept and never sent. summarize() turns those lines into counts per hour and the list of direct
 * messages with no answer yet. The board keeps the latest snapshot beside its log, not in it: the snapshot is
 * counted again from the archive every hour, so it is a view of the archive and does not travel in a backup.
 * hubView() folds one window of it for the page.
 */
export const HOUR = 3600000;
export const DAY = 24 * HOUR;
export const SPAN = 7 * DAY; // the longest window the page shows
export const ANSWER_MS = DAY; // a message back counts as an answer for this long
export const SERVICES = ['muster', 'chillacks']; // senders whose messages ask for no reply
export const WINDOWS = { '6h': 6 * HOUR, '24h': DAY, '7d': SPAN };
export const GRACE_MS = HOUR; // a message younger than this is still in flight, and marks nothing
const KIND_NAME = /^[A-Za-z][A-Za-z0-9 _-]{0,19}$/;
const KINDS = ['dm', 'ack', 'ch']; // a direct message, an ack (a direct message by construction), a channel or #all
const HUBNAME = /^#?[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// sized so a snapshot at every limit still fits the board's 256 KB request
const LIMIT = { names: 500, edges: 8000, open: 2000, skipped: 40, n: 1e6 };

/* one archive line -> what the graph counts of it, or a reason it is not counted */
export function metaOf(m) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return { skip: 'unreadable' };
  const at = typeof m.ts === 'string' ? Date.parse(m.ts) : NaN;
  if (!Number.isFinite(at) || typeof m.from !== 'string' || !HUBNAME.test(m.from) || m.from.startsWith('#')) return { skip: 'unreadable' };
  const id = Number.isSafeInteger(m.id) ? m.id : null;
  // claims, releases and statuses are records the hub keeps, not talk
  if (m.kind !== undefined && m.kind !== null && m.kind !== 'ack') { const k = String(m.kind).slice(0, 20); return { skip: KIND_NAME.test(k) ? k : 'other kind', at }; }
  if (m.kind === 'ack' || (typeof m.to === 'string' && m.to)) {
    if (typeof m.to !== 'string' || !HUBNAME.test(m.to) || m.to.startsWith('#')) return { skip: 'unreadable', at };
    if (m.to === m.from) return { skip: 'to itself', at }; // a seat's self-test
    return m.kind === 'ack' ? { id, from: m.from, to: m.to, kind: 'ack', ref: Number.isSafeInteger(m.ref) ? m.ref : null, at } : { id, from: m.from, to: m.to, kind: 'dm', at };
  }
  const ch = typeof m.channel === 'string' && m.channel ? '#' + m.channel : '#all';
  if (!HUBNAME.test(ch)) return { skip: 'unreadable', at };
  return { id, from: m.from, to: ch, kind: 'ch', at };
}

/* the archive's lines -> one snapshot: counts per hour for the current hour and the hours before it, SPAN in all,
 * and every direct message in that span whose recipient has not answered. A direct message is answered when its
 * recipient acks it, or sends its sender a direct message or an ack after it and within ANSWER_MS. An unanswered
 * one is marked a reply when its recipient had sent its sender a direct message within ANSWER_MS before it (an ack
 * alone does not make the next message a reply): the last word of an exchange, which the room's silence-is-ack
 * norm usually leaves standing. Messages to or from a service are never marked: a service does not answer, and its
 * nudges ask for no reply. Lines from ANSWER_MS before the window are read too, so a message early in the window
 * can still be seen to be a reply; only lines inside the window are counted. */
export function summarize(records, now, { span = SPAN, answerMs = ANSWER_MS, services = SERVICES } = {}) {
  const since = Math.floor(now / HOUR) * HOUR - (span - HOUR);
  const skipped = Object.create(null); // an archive kind named like an Object method stays a count
  const skip = (k) => { skipped[k] = (skipped[k] || 0) + 1; };
  const lookback = since - answerMs;
  const seen = []; // the window and the day before it
  let lines = 0, lastId = null, lastAt = null;
  for (const m of records) {
    lines += 1;
    const x = metaOf(m);
    if (Number.isFinite(x.at)) lastAt = Math.max(lastAt ?? x.at, x.at);
    if (m && Number.isSafeInteger(m.id)) lastId = Math.max(lastId ?? m.id, m.id);
    if (Number.isFinite(x.at) && (x.at < lookback || x.at > now)) continue;
    if (x.skip) { if (!Number.isFinite(x.at) || x.at >= since) skip(x.skip); continue; }
    seen.push(x);
  }
  const kept = seen.filter((x) => x.at >= since);
  // later is by id where both have one (the hub numbers in order), else by time
  const after = (x, d) => (x.id !== null && d.id !== null ? x.id > d.id : x.at > d.at);
  const back = new Map(); // "b\0a" -> what b sent a
  const ackedBy = new Map(); // id -> who acked it
  for (const x of seen) {
    if (x.kind === 'ch') continue;
    const k = x.from + '\0' + x.to;
    if (!back.has(k)) back.set(k, []);
    back.get(k).push(x);
    if (x.kind === 'ack' && x.ref !== null) { if (!ackedBy.has(x.ref)) ackedBy.set(x.ref, new Set()); ackedBy.get(x.ref).add(x.from); }
  }
  const names = [];
  const ix = new Map();
  const at = (n) => { if (!ix.has(n)) { ix.set(n, names.length); names.push(n); } return ix.get(n); };
  const buckets = new Map();
  for (const x of kept) {
    const h = Math.floor(x.at / HOUR) * HOUR;
    if (!buckets.has(h)) buckets.set(h, new Map());
    const key = at(x.from) + ',' + at(x.to) + ',' + KINDS.indexOf(x.kind);
    const b = buckets.get(h);
    b.set(key, (b.get(key) || 0) + 1);
  }
  const hours = [...buckets].sort((a, b) => a[0] - b[0]).map(([h, b]) => ({ h, e: [...b].map(([k, n]) => [...k.split(',').map(Number), n]) }));
  const open = [];
  for (const d of kept) {
    if (d.kind !== 'dm' || services.includes(d.from) || services.includes(d.to)) continue;
    if (d.id !== null && ackedBy.get(d.id)?.has(d.to)) continue;
    const replies = back.get(d.to + '\0' + d.from) || [];
    if (replies.some((x) => after(x, d) && x.at <= d.at + answerMs)) continue;
    const before = back.get(d.to + '\0' + d.from) || [];
    const reply = before.some((x) => x.kind === 'dm' && after(d, x) && x.at >= d.at - answerMs);
    open.push([d.id, at(d.from), at(d.to), d.at, reply ? 1 : 0]);
  }
  return { v: 1, at: now, since, names, hours, open, answerMs, services: [...services], archive: { lines, lastId, lastAt }, skipped: { ...skipped } };
}

const int = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;

/* a posted snapshot, checked whole before the board keeps it */
export function checkSnapshot(s, now) {
  const no = (message) => ({ ok: false, message });
  if (!s || typeof s !== 'object' || Array.isArray(s) || s.v !== 1) return no('a snapshot is an object with v: 1');
  if (!Number.isFinite(s.at) || s.at > now + 10 * 60000 || s.at < now - 30 * DAY) return no('at is when the archive was counted, in ms, and not in the future');
  if (!int(s.since, 0, Number.MAX_SAFE_INTEGER) || s.since % HOUR !== 0 || s.since > s.at || s.at - s.since > SPAN) return no(`since starts on the hour, at most ${SPAN / DAY} days before at`);
  if (!Array.isArray(s.names) || s.names.length > LIMIT.names || !s.names.every((n) => typeof n === 'string' && HUBNAME.test(n)) || new Set(s.names).size !== s.names.length) {
    return no(`names is a list of up to ${LIMIT.names} different hub names`);
  }
  const N = s.names.length;
  if (!Array.isArray(s.hours) || s.hours.length > SPAN / HOUR) return no(`hours has at most ${SPAN / HOUR} entries`);
  let edges = 0;
  const seen = new Set();
  for (const h of s.hours) {
    if (!h || typeof h !== 'object' || !int(h.h, 0, Number.MAX_SAFE_INTEGER) || h.h % HOUR !== 0 || h.h < s.since || h.h > s.at || seen.has(h.h)) {
      return no('each hour starts on the hour, once, between since and at');
    }
    seen.add(h.h);
    if (!Array.isArray(h.e)) return no('each hour has its counts in e');
    for (const e of h.e) {
      if (!Array.isArray(e) || e.length !== 4 || !int(e[0], 0, N - 1) || !int(e[1], 0, N - 1) || !int(e[2], 0, KINDS.length - 1) || !int(e[3], 1, LIMIT.n)) {
        return no('a count is [from, to, kind, n]: two places in names, a kind 0 to 2, and a number from 1');
      }
      if (s.names[e[0]].startsWith('#') || (e[2] === 2) !== s.names[e[1]].startsWith('#')) return no('a sender is a name, and only a channel count goes to a #channel');
      if (e[0] === e[1]) return no('a count goes from one name to another');
      edges += 1;
    }
  }
  if (edges > LIMIT.edges) return no(`at most ${LIMIT.edges} counts in all`);
  if (!Array.isArray(s.open) || s.open.length > LIMIT.open) return no(`open has at most ${LIMIT.open} messages`);
  for (const o of s.open) {
    if (!Array.isArray(o) || o.length !== 5 || (o[4] !== 0 && o[4] !== 1) || !(o[0] === null || int(o[0], 0, Number.MAX_SAFE_INTEGER)) || !int(o[1], 0, N - 1) || !int(o[2], 0, N - 1)
      || !Number.isFinite(o[3]) || o[3] < s.since || o[3] > s.at || s.names[o[1]].startsWith('#') || s.names[o[2]].startsWith('#') || o[1] === o[2]) {
      return no('an open message is [id, from, to, at, reply] between two names, sent between since and at, reply 0 or 1');
    }
  }
  if (!int(s.answerMs, HOUR, SPAN)) return no('answerMs is between an hour and the span');
  if (!Array.isArray(s.services) || s.services.length < 1 || s.services.length > 20 || !s.services.every((n) => typeof n === 'string' && HUBNAME.test(n) && !n.startsWith('#'))) return no('services is a short list of names');
  const a = s.archive;
  if (!a || typeof a !== 'object' || !int(a.lines, 0, 1e9) || !(a.lastId === null || int(a.lastId, 0, Number.MAX_SAFE_INTEGER)) || !(a.lastAt === null || Number.isFinite(a.lastAt))) {
    return no('archive says how many lines were read, and the last id and time');
  }
  const sk = s.skipped;
  if (!sk || typeof sk !== 'object' || Array.isArray(sk) || Object.keys(sk).length > LIMIT.skipped || !Object.entries(sk).every(([k, v]) => KIND_NAME.test(k) && int(v, 1, 1e9))) {
    return no('skipped counts what was left out, by kind: a kind is a short word');
  }
  // keep only the fields the board reads, so nothing else rides along
  const snap = { v: 1, at: s.at, since: s.since, names: [...s.names], hours: s.hours.map((h) => ({ h: h.h, e: h.e.map((e) => [...e]) })), open: s.open.map((o) => [...o]),
    answerMs: s.answerMs, services: [...s.services], archive: { lines: a.lines, lastId: a.lastId, lastAt: a.lastAt }, skipped: Object.fromEntries(Object.entries(sk)) };
  return { ok: true, snap };
}

/* one window of a snapshot: the current hour and the hours before it, window in all, ending when it was counted */
export function hubView(snap, window, now) {
  const empty = { at: null, window, since: null, nodes: [], pairs: [], open: [], totals: { dm: 0, ack: 0, ch: 0 }, staleMs: null, answerMs: ANSWER_MS, services: SERVICES, skipped: {}, archive: null };
  if (!snap) return empty;
  const since = Math.max(snap.since, Math.floor(snap.at / HOUR) * HOUR - (window - HOUR));
  const N = snap.names;
  const nodes = new Map();
  const node = (n) => { if (!nodes.has(n)) nodes.set(n, { name: n, sent: 0, got: 0, open: 0, last: 0 }); return nodes.get(n); };
  const pairs = new Map();
  const zero = () => ({ dm: 0, ack: 0, ch: 0 });
  const pair = (x, y) => {
    const [a, b] = x < y ? [x, y] : [y, x];
    const k = a + '\0' + b;
    if (!pairs.has(k)) pairs.set(k, { a, b, ab: zero(), ba: zero(), total: 0, open: 0, last: 0 });
    return pairs.get(k);
  };
  const totals = zero();
  for (const hr of snap.hours) {
    if (hr.h < since) continue;
    for (const [f, t, k, n] of hr.e) {
      const from = N[f], to = N[t], kind = KINDS[k];
      const p = pair(from, to);
      p[from === p.a ? 'ab' : 'ba'][kind] += n;
      p.total += n;
      totals[kind] += n;
      node(from).sent += n;
      node(to).got += n;
    }
  }
  const open = snap.open.filter((o) => o[3] >= since).map(([id, f, t, at, reply]) => ({ id, from: N[f], to: N[t], at, reply: reply === 1, ageMs: snap.at - at,
    fresh: snap.at - at < GRACE_MS, pastWindow: snap.at - at >= snap.answerMs }))
    .sort((x, y) => y.at - x.at);
  // a reply nobody answered back is counted apart, so the marks fall on messages that answered nothing and got
  // nothing; one still in flight marks nothing yet
  for (const o of open) {
    node(o.from);
    const k = o.reply ? 'last' : o.fresh ? null : 'open';
    if (k) { pair(o.from, o.to)[k] += 1; node(o.to)[k] += 1; } else node(o.to);
  }
  return {
    at: snap.at, window, since, totals, answerMs: snap.answerMs, services: snap.services, skipped: snap.skipped, archive: snap.archive,
    staleMs: now - snap.at > 2 * HOUR ? now - snap.at : null,
    nodes: [...nodes.values()].sort((x, y) => x.name.localeCompare(y.name)),
    pairs: [...pairs.values()].sort((x, y) => y.total - x.total || y.open - x.open || x.a.localeCompare(y.a) || x.b.localeCompare(y.b)),
    open,
  };
}
