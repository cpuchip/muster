/* store.mjs: the event log on disk (SQLite), and the caches beside it.
 *
 * The events table is the record. Tickets and grants are never stored: they are folded from events at start
 * (state.mjs replay) and kept in memory. Tokens, sign-in sessions, the seat list, the wake inbox and drill
 * results sit beside the log; of those only tokens and drills travel in a backup.
 *
 * One process owns the database, and decide-then-append runs synchronously, so two requests can never both
 * win the same ticket: the second is decided against the state the first left.
 */
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { newStore, decide, apply } from './state.mjs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket TEXT, kind TEXT NOT NULL, at INTEGER NOT NULL, body TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS events_ticket ON events(ticket, id);
CREATE TABLE IF NOT EXISTS tokens (hash TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, created INTEGER NOT NULL, revoked INTEGER);
CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL, used INTEGER);
CREATE TABLE IF NOT EXISTS seats (name TEXT PRIMARY KEY, vendor TEXT, box TEXT, last_seen INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS inbox (id INTEGER PRIMARY KEY AUTOINCREMENT, seat TEXT NOT NULL, ticket TEXT, kind TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL, delivered INTEGER, acked INTEGER);
CREATE INDEX IF NOT EXISTS inbox_seat ON inbox(seat, acked, id);
CREATE TABLE IF NOT EXISTS drills (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, pass INTEGER NOT NULL, detail TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

export const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const newSecret = (prefix) => prefix + randomBytes(24).toString('base64url');

export function openStore(path = ':memory:', opts = {}) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  const S = newStore(opts);
  for (const row of db.prepare('SELECT body FROM events ORDER BY id').all()) apply(S, JSON.parse(row.body));

  const insertEvent = db.prepare('INSERT INTO events (ticket, kind, at, body) VALUES (?, ?, ?, ?)');

  /* submit: fill in the seq and lease a caller left out (the state rules still hold), decide, append, apply. */
  function submit(actor, req, now) {
    const r = { ...req };
    const t = r.ticket ? S.tickets.get(r.ticket) : null;
    if (t) {
      if (r.seq === undefined || r.seq === null) r.seq = t.seq;
      if ((r.lease === undefined || r.lease === null) && t.lease && t.lease.holder === actor.name) r.lease = t.lease.n;
    }
    const before = t ? structuredClone(t) : null;
    const res = decide(S, actor, r, now);
    if (!res.ok) return res;
    db.exec('BEGIN');
    try {
      for (const e of res.events) insertEvent.run(e.ticket || null, e.kind, e.at, JSON.stringify(e));
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    for (const e of res.events) apply(S, e);
    const id = res.events[0].ticket || null;
    return { ok: true, events: res.events, before, ticket: id ? S.tickets.get(id) : null };
  }

  const eventsOf = (ticket) => db.prepare('SELECT id, body FROM events WHERE ticket = ? ORDER BY id').all(ticket)
    .map((r) => ({ n: r.id, ...JSON.parse(r.body) }));
  const allEvents = () => db.prepare('SELECT body FROM events ORDER BY id').all().map((r) => JSON.parse(r.body));
  const eventCount = () => db.prepare('SELECT COUNT(*) c FROM events').get().c;

  /* tokens: only hashes are stored; the secret is shown once, to whoever minted it. */
  const tokens = {
    mint(name, role, now = Date.now()) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) throw new Error('a name is letters, digits, - and _');
      // 'service' (the board's own checker) and 'human' are never tokens; 'reporter' only records backup drills
      if (!['seat', 'foreman', 'reporter'].includes(role)) throw new Error('role must be seat, foreman or reporter');
      const secret = newSecret('mst_');
      db.prepare('INSERT INTO tokens (hash, name, role, created) VALUES (?, ?, ?, ?)').run(sha256(secret), name, role, now);
      return secret;
    },
    verify(secret) {
      if (typeof secret !== 'string' || !secret) return null;
      const row = db.prepare('SELECT name, role, revoked FROM tokens WHERE hash = ?').get(sha256(secret));
      return row && !row.revoked ? { name: row.name, role: row.role } : null;
    },
    revoke(name, now = Date.now()) {
      return db.prepare('UPDATE tokens SET revoked = ? WHERE name = ? AND revoked IS NULL').run(now, name).changes;
    },
    list: () => db.prepare('SELECT name, role, created, revoked FROM tokens ORDER BY name').all(),
    names: (role) => db.prepare('SELECT DISTINCT name FROM tokens WHERE role = ? AND revoked IS NULL').all(role).map((r) => r.name),
    dump: () => db.prepare('SELECT hash, name, role, created, revoked FROM tokens ORDER BY created, hash').all(),
    load(rows) {
      const ins = db.prepare('INSERT OR IGNORE INTO tokens (hash, name, role, created, revoked) VALUES (?, ?, ?, ?, ?)');
      for (const r of rows) ins.run(r.hash, r.name, r.role, r.created, r.revoked ?? null);
    },
  };

  /* the human signs in with a one-time code that becomes a session; neither is ever a seat token. */
  const human = {
    signinCode(name, now = Date.now(), ttlMs = 15 * 60 * 1000) {
      const code = newSecret('once_');
      db.prepare('INSERT INTO sessions (hash, name, kind, created, expires) VALUES (?, ?, ?, ?, ?)').run(sha256(code), name, 'code', now, now + ttlMs);
      return code;
    },
    redeem(code, now = Date.now(), ttlMs = 90 * 24 * 60 * 60 * 1000) {
      const row = db.prepare('SELECT name, expires, used FROM sessions WHERE hash = ? AND kind = ?').get(sha256(String(code || '')), 'code');
      if (!row || row.used || now > row.expires) return null;
      db.prepare('UPDATE sessions SET used = ? WHERE hash = ?').run(now, sha256(code));
      const session = newSecret('ses_');
      db.prepare('INSERT INTO sessions (hash, name, kind, created, expires) VALUES (?, ?, ?, ?, ?)').run(sha256(session), row.name, 'session', now, now + ttlMs);
      return { session, name: row.name, expires: now + ttlMs };
    },
    verify(session, now = Date.now()) {
      if (typeof session !== 'string' || !session) return null;
      const row = db.prepare('SELECT name, expires FROM sessions WHERE hash = ? AND kind = ?').get(sha256(session), 'session');
      return row && now <= row.expires ? { name: row.name, role: 'human' } : null;
    },
    signOutAll: (name) => db.prepare('DELETE FROM sessions WHERE name = ?').run(name).changes,
  };

  const seats = {
    touch(name, info = {}, now = Date.now()) {
      db.prepare(`INSERT INTO seats (name, vendor, box, last_seen) VALUES (?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET last_seen = excluded.last_seen,
          vendor = COALESCE(excluded.vendor, seats.vendor), box = COALESCE(excluded.box, seats.box)`)
        .run(name, info.vendor ?? null, info.box ?? null, now);
    },
    list: () => db.prepare('SELECT name, vendor, box, last_seen FROM seats ORDER BY name').all(),
  };

  const inbox = {
    push(seat, item, now = Date.now()) {
      db.prepare('INSERT INTO inbox (seat, ticket, kind, text, at) VALUES (?, ?, ?, ?, ?)').run(seat, item.ticket || null, item.kind, item.text, now);
    },
    pending: (seat) => db.prepare('SELECT id, ticket, kind, text, at, delivered FROM inbox WHERE seat = ? AND acked IS NULL ORDER BY id').all(seat),
    undelivered: () => db.prepare('SELECT id, seat, ticket, kind, text, at FROM inbox WHERE delivered IS NULL AND acked IS NULL ORDER BY id').all(),
    markDelivered(ids, now = Date.now()) {
      const st = db.prepare('UPDATE inbox SET delivered = ? WHERE id = ?');
      for (const id of ids) st.run(now, id);
    },
    ack: (seat, upTo, now = Date.now()) => db.prepare('UPDATE inbox SET acked = ? WHERE seat = ? AND id <= ? AND acked IS NULL').run(now, seat, upTo).changes,
  };

  const drills = {
    record(kind, pass, detail, now = Date.now()) {
      db.prepare('INSERT INTO drills (at, kind, pass, detail) VALUES (?, ?, ?, ?)').run(now, kind, pass ? 1 : 0, JSON.stringify(detail || {}));
    },
    last: (kind) => {
      const r = db.prepare('SELECT at, pass, detail FROM drills WHERE kind = ? ORDER BY id DESC LIMIT 1').get(kind);
      return r ? { at: r.at, pass: !!r.pass, detail: JSON.parse(r.detail) } : null;
    },
    dump: () => db.prepare('SELECT at, kind, pass, detail FROM drills ORDER BY id').all(),
    load(rows) {
      const ins = db.prepare('INSERT INTO drills (at, kind, pass, detail) VALUES (?, ?, ?, ?)');
      for (const r of rows) ins.run(r.at, r.kind, r.pass, r.detail);
    },
  };

  const meta = {
    get: (k) => db.prepare('SELECT value FROM meta WHERE key = ?').get(k)?.value ?? null,
    set: (k, v) => db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v)),
  };

  /* appendRaw: used only by restore, to load a verified log into an empty database. */
  function appendRaw(events) {
    if (eventCount() !== 0) throw new Error('restore needs an empty database');
    db.exec('BEGIN');
    for (const e of events) { insertEvent.run(e.ticket || null, e.kind, e.at, JSON.stringify(e)); apply(S, e); }
    db.exec('COMMIT');
  }

  return { db, S, submit, eventsOf, allEvents, eventCount, appendRaw, tokens, human, seats, inbox, drills, meta, close: () => db.close() };
}

export function safeEqual(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}
