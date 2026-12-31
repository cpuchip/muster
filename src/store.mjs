/* store.mjs: the event log on disk (SQLite), and the caches beside it.
 *
 * The events table is the record. Tickets and grants are never stored: they are folded from events at start
 * (state.mjs replay) and kept in memory. Tokens, sign-in sessions, the seat list, the wake inbox, drill
 * results, the hub's latest counts and each box's token counts sit beside the log; of those only tokens and drills
 * travel in a backup.
 *
 * One process owns the database, and decide-then-append runs synchronously, so two requests can never both
 * win the same ticket: the second is decided against the state the first left.
 */
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, existsSync, statSync, readdirSync, readFileSync, renameSync, unlinkSync, copyFileSync, openSync, readSync, closeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { newStore, decide, apply, validName, ticketRef } from './state.mjs';
import { initCollectionStore } from './collection.mjs';
import { inspectCrewRoomBackupRows } from './crew-rooms.mjs';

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
CREATE TABLE IF NOT EXISTS blobs (sha256 TEXT PRIMARY KEY, bytes BLOB NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS hub (one INTEGER PRIMARY KEY CHECK (one = 1), at INTEGER NOT NULL, received INTEGER NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS usage (box TEXT PRIMARY KEY, at INTEGER NOT NULL, received INTEGER NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS box_checks (resource TEXT PRIMARY KEY, at INTEGER NOT NULL, received INTEGER NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS claude_auth (box TEXT PRIMARY KEY, at INTEGER NOT NULL, received INTEGER NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS watchers (key TEXT PRIMARY KEY, at INTEGER NOT NULL, received INTEGER NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, human TEXT NOT NULL, name TEXT NOT NULL, credential_id TEXT NOT NULL UNIQUE, public_key TEXT NOT NULL, alg INTEGER NOT NULL, sign_count INTEGER NOT NULL DEFAULT 0, transports TEXT NOT NULL DEFAULT '[]', backup_eligible INTEGER NOT NULL DEFAULT 0, backup_state INTEGER NOT NULL DEFAULT 0, added_at INTEGER NOT NULL, added_from TEXT NOT NULL DEFAULT '', last_used_at INTEGER, revoked_at INTEGER);
CREATE INDEX IF NOT EXISTS passkeys_human ON passkeys(human, revoked_at, added_at);
CREATE TABLE IF NOT EXISTS house_screens (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL, room TEXT NOT NULL DEFAULT 'bridge', client_ip TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, created_by TEXT NOT NULL, last_seen INTEGER NOT NULL, revoked_at INTEGER);
CREATE INDEX IF NOT EXISTS house_screens_active ON house_screens(revoked_at, created_at);
CREATE TABLE IF NOT EXISTS crew_room_items (id TEXT PRIMARY KEY, seat TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', html TEXT NOT NULL DEFAULT '', link_url TEXT NOT NULL DEFAULT '', link_label TEXT NOT NULL DEFAULT '', media_sha TEXT NOT NULL DEFAULT '', media_type TEXT NOT NULL DEFAULT '', media_alt TEXT NOT NULL DEFAULT '', visibility TEXT NOT NULL DEFAULT 'his', content_hash TEXT NOT NULL, reviewed_by TEXT, reviewed_at INTEGER, reviewed_hash TEXT, sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS crew_room_items_seat ON crew_room_items(seat, kind, sort_order, updated_at);
`;

/* collector: posts the hub's message counts and nothing else (src/hub.mjs). viewer: reads tickets, projects and
 * holdings and never writes or counts as a seat. call_feed: posts live call state, clears it, and reads typed call
 * messages and nothing else (src/call.mjs). outward: reads GET /api/outward and gets 403 everywhere else
 * (src/outward.mjs). None of the four is backed up: all are operational/display tokens made again after a restore,
 * and leaving them out keeps a backup one that an older muster can restore. */
export const TOKEN_ROLES = ['seat', 'foreman', 'reporter', 'collector', 'viewer', 'call_feed', 'outward'];
const BACKUP_ROLES = ['seat', 'foreman', 'reporter'];
/* the sha256 of a file on disk, read a piece at a time so a large file is never held whole */
export function sha256OfFile(path) {
  const h = createHash('sha256'); const buf = Buffer.allocUnsafe(1024 * 1024); const fd = openSync(path, 'r');
  try { for (;;) { const n = readSync(fd, buf, 0, buf.length, null); if (!n) break; h.update(buf.subarray(0, n)); } } finally { closeSync(fd); }
  return h.digest('hex');
}
export const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const newSecret = (prefix) => prefix + randomBytes(24).toString('base64url');

export function openStore(path = ':memory:', opts = {}) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  if (!db.prepare('PRAGMA table_info(tokens)').all().some((c) => c.name === 'scope')) db.exec('ALTER TABLE tokens ADD COLUMN scope TEXT');
  const sesCols = new Set(db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name));
  if (!sesCols.has('label')) db.exec("ALTER TABLE sessions ADD COLUMN label TEXT NOT NULL DEFAULT ''");
  if (!sesCols.has('added_from')) db.exec("ALTER TABLE sessions ADD COLUMN added_from TEXT NOT NULL DEFAULT ''");
  if (!sesCols.has('is_station')) db.exec('ALTER TABLE sessions ADD COLUMN is_station INTEGER NOT NULL DEFAULT 0');
  if (!sesCols.has('last_active')) db.exec('ALTER TABLE sessions ADD COLUMN last_active INTEGER');
  if (!sesCols.has('locked_at')) db.exec('ALTER TABLE sessions ADD COLUMN locked_at INTEGER');
  if (!sesCols.has('screen_name')) db.exec("ALTER TABLE sessions ADD COLUMN screen_name TEXT NOT NULL DEFAULT ''");
  // when the room refused a seat's name five times and the board stopped sending: kept apart from delivered, so a
  // page can say "not sent" instead of "sent"
  if (!db.prepare('PRAGMA table_info(inbox)').all().some((c) => c.name === 'gave_up')) {
    db.exec('ALTER TABLE inbox ADD COLUMN gave_up INTEGER');
    // until now a send the board gave up on was stored like one that went. The latest delivery time is kept, so a
    // page can say that a line at or before it may be either
    const last = db.prepare('SELECT MAX(delivered) m FROM inbox').get().m;
    if (last) db.prepare("INSERT INTO meta (key, value) VALUES ('gave_up_from', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(last));
  }
  db.exec('CREATE INDEX IF NOT EXISTS inbox_ticket ON inbox(ticket, id)');
  // when the router was told that a wake got no answer (0: settled with nothing to tell; -1: from before the
  // board looked). Every row that exists when the column is added is marked -1, so the first tick after an
  // upgrade does not tell the router about every old wake at once
  if (!db.prepare('PRAGMA table_info(inbox)').all().some((c) => c.name === 'nudged')) {
    // one transaction: a stop between the two would leave every old wake looking new
    db.exec('BEGIN; ALTER TABLE inbox ADD COLUMN nudged INTEGER; UPDATE inbox SET nudged = -1; COMMIT;');
  }
  const S = newStore(opts);
  for (const row of db.prepare('SELECT body FROM events ORDER BY id').all()) apply(S, JSON.parse(row.body));

  const insertEvent = db.prepare('INSERT INTO events (ticket, kind, at, body) VALUES (?, ?, ?, ?)');
  const meta = {
    get: (k) => db.prepare('SELECT value FROM meta WHERE key = ?').get(k)?.value ?? null,
    set: (k, v) => db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v)),
  };
  const humanNames = () => { try { return JSON.parse(meta.get('humans') || '[]'); } catch { return []; } };

  /* submit: fill in the seq and lease a caller left out (the rules still hold), decide, append, apply. */
  function submit(actor, req, now, ctx = {}) {
    const r = req && typeof req === 'object' ? { ...req } : req;
    const t = r && typeof r.ticket === 'string' ? ticketRef(S, r.ticket).t || null : null; // a T, or the E of an epic
    if (t) {
      if (r.seq === undefined || r.seq === null) r.seq = t.seq;
      if ((r.lease === undefined || r.lease === null) && t.lease && t.lease.holder === actor.name) r.lease = t.lease.n;
    }
    const before = t ? structuredClone(t) : null;
    const res = decide(S, actor, r, now, ctx);
    if (!res.ok) return res;
    if (ctx.quiet) for (const e of res.events) e.quiet = true; // the record says no one was told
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

  /* tokens: only hashes are stored; the secret is shown once, to whoever minted it. A name has one role, is
   * never the human's name, and is never one the board keeps for itself. */
  const tokens = {
    mint(name, role, now = Date.now(), opts = {}) {
      if (!validName(name)) throw new Error('a name is letters, digits, - and _, and not one the board reserves');
      if (!TOKEN_ROLES.includes(role)) throw new Error('role must be seat, foreman, reporter, collector, viewer, call_feed or outward');
      if (humanNames().includes(name)) throw new Error(`${name} is the human's name`);
      const other = db.prepare('SELECT role FROM tokens WHERE name = ? AND revoked IS NULL AND role != ?').get(name, role);
      if (other) throw new Error(`${name} already holds a ${other.role} token; one name, one role`);
      // scope 'own': the token reads only tickets its seat works, reviews or owns (for a seat walled off by its own rule)
      const scope = opts && opts.scope === 'own' ? 'own' : null;
      if (scope && role !== 'seat') throw new Error('only a seat token can be limited to its own tickets');
      const secret = newSecret('mst_');
      db.prepare('INSERT INTO tokens (hash, name, role, created, scope) VALUES (?, ?, ?, ?, ?)').run(sha256(secret), name, role, now, scope);
      return secret;
    },
    verify(secret) {
      if (typeof secret !== 'string' || !secret) return null;
      const row = db.prepare('SELECT name, role, revoked, scope FROM tokens WHERE hash = ?').get(sha256(secret));
      if (!row || row.revoked || !TOKEN_ROLES.includes(row.role)) return null;
      return row.scope === 'own' ? { name: row.name, role: row.role, scope: 'own' } : { name: row.name, role: row.role };
    },
    revoke(name, now = Date.now()) {
      return db.prepare('UPDATE tokens SET revoked = ? WHERE name = ? AND revoked IS NULL').run(now, name).changes;
    },
    list: () => db.prepare('SELECT name, role, created, revoked, scope FROM tokens ORDER BY name').all(),
    names: (role) => db.prepare('SELECT DISTINCT name FROM tokens WHERE role = ? AND revoked IS NULL').all(role).map((r) => r.name),
    dump: () => db.prepare(`SELECT hash, name, role, created, revoked, scope FROM tokens WHERE role IN (${BACKUP_ROLES.map((r) => `'${r}'`).join(', ')}) ORDER BY created, hash`).all(),
    /* load: for restore. A backup can only bring back the three token roles it carries; anything else is refused whole. */
    load(rows) {
      for (const r of rows) {
        if (!r || !BACKUP_ROLES.includes(r.role) || !validName(r.name) || !/^[0-9a-f]{64}$/.test(String(r.hash)) || !Number.isFinite(r.created)) {
          throw new Error('the backup holds a token line that is not a seat, foreman or reporter token');
        }
      }
      const ins = db.prepare('INSERT OR IGNORE INTO tokens (hash, name, role, created, revoked, scope) VALUES (?, ?, ?, ?, ?, ?)');
      for (const r of rows) ins.run(r.hash, r.name, r.role, r.created, Number.isFinite(r.revoked) ? r.revoked : null, r.scope === 'own' && r.role === 'seat' ? 'own' : null);
    },
  };

  /* the human signs in with a one-time code that becomes a session; neither is ever a seat token. */
  const human = {
    signinCode(name, now = Date.now(), ttlMs = 15 * 60 * 1000, opts = {}) {
      if (!validName(name)) throw new Error('a name is letters, digits, - and _, and not one the board reserves');
      if (db.prepare('SELECT 1 FROM tokens WHERE name = ?').get(name)) throw new Error(`${name} is a token's name; the human needs his own`);
      const names = humanNames();
      if (!names.includes(name)) meta.set('humans', JSON.stringify([...names, name]));
      const code = newSecret('once_');
      const isStation = opts && opts.station ? 1 : 0;
      db.prepare('INSERT INTO sessions (hash, name, kind, created, expires, is_station) VALUES (?, ?, ?, ?, ?, ?)').run(sha256(code), name, 'code', now, now + ttlMs, isStation);
      return code;
    },
    redeem(code, now = Date.now(), ttlMs = 90 * 24 * 60 * 60 * 1000, info = {}) {
      if (typeof code !== 'string' || !code) return null;
      const row = db.prepare('SELECT name, expires, used, is_station FROM sessions WHERE hash = ? AND kind = ?').get(sha256(code), 'code');
      if (!row || row.used || now > row.expires) return null;
      db.prepare('UPDATE sessions SET used = ? WHERE hash = ?').run(now, sha256(code));
      const session = newSecret('ses_');
      const label = typeof info.label === 'string' ? info.label.trim().slice(0, 60) : '';
      const addedFrom = typeof info.addedFrom === 'string' && info.addedFrom.trim() ? info.addedFrom.trim().slice(0, 80) : 'one-time link';
      const isStation = row.is_station || (info && info.station) ? 1 : 0;
      db.prepare('INSERT INTO sessions (hash, name, kind, created, expires, label, added_from, is_station, last_active, locked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)').run(sha256(session), row.name, 'session', now, now + ttlMs, label, addedFrom, isStation, now);
      return { session, name: row.name, expires: now + ttlMs, isStation: !!isStation };
    },
    createSession(name, now = Date.now(), ttlMs = 90 * 24 * 60 * 60 * 1000, info = {}) {
      if (!validName(name) || !humanNames().includes(name)) return null;
      const session = newSecret('ses_');
      const label = typeof info.label === 'string' ? info.label.trim().slice(0, 60) : '';
      const addedFrom = typeof info.addedFrom === 'string' ? info.addedFrom.trim().slice(0, 80) : '';
      const isStation = info && info.station ? 1 : 0;
      db.prepare('INSERT INTO sessions (hash, name, kind, created, expires, label, added_from, is_station, last_active, locked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)').run(sha256(session), name, 'session', now, now + ttlMs, label, addedFrom, isStation, now);
      return { session, name, expires: now + ttlMs, isStation: !!isStation };
    },
    verify(session, now = Date.now()) {
      if (typeof session !== 'string' || !session) return null;
      const row = db.prepare('SELECT name, expires FROM sessions WHERE hash = ? AND kind = ?').get(sha256(session), 'session');
      return row && now <= row.expires ? { name: row.name, role: 'human' } : null;
    },
    sessionInfo(session) {
      if (typeof session !== 'string' || !session) return null;
      const row = db.prepare('SELECT hash, name, created, expires, label, added_from, is_station, last_active, locked_at, screen_name FROM sessions WHERE hash = ? AND kind = ?').get(sha256(session), 'session');
      return row ? {
        sid: row.hash.slice(0, 12),
        hash: row.hash,
        name: row.name,
        created: row.created,
        expires: row.expires,
        label: row.label || '',
        screenName: row.screen_name || '',
        addedFrom: row.added_from || '',
        isStation: !!row.is_station,
        lastActive: row.last_active ?? row.created,
        lockedAt: row.locked_at ?? null,
      } : null;
    },
    /* Station screens are marked on the server only (one-way: once marked, a session can never unmark itself). */
    markStation(session, now = Date.now()) {
      if (typeof session !== 'string' || !session) return null;
      const h = sha256(session);
      db.prepare("UPDATE sessions SET is_station = 1, last_active = COALESCE(last_active, ?) WHERE hash = ? AND kind = 'session'").run(now, h);
      return human.sessionInfo(session);
    },
    /* Real human use (tap, key, board action) resets the idle clock if the station is not already locked. */
    touchStation(session, now = Date.now()) {
      if (typeof session !== 'string' || !session) return false;
      return db.prepare("UPDATE sessions SET last_active = ? WHERE hash = ? AND kind = 'session' AND locked_at IS NULL AND expires >= ?").run(now, sha256(session), now).changes > 0;
    },
    /* Every station idle past the limit is locked now, even one nobody has asked about since. */
    lockIdleStations(now = Date.now(), idleMs = 30 * 60 * 1000) {
      return db.prepare("UPDATE sessions SET locked_at = ? WHERE kind = 'session' AND is_station = 1 AND locked_at IS NULL AND COALESCE(last_active, created) <= ?").run(now, now - idleMs).changes;
    },
    /* An active call keeps unlocked station screens alive, and never unlocks a station that already locked. */
    touchAllActiveStations(now = Date.now()) {
      return db.prepare("UPDATE sessions SET last_active = ? WHERE kind = 'session' AND is_station = 1 AND locked_at IS NULL AND expires >= ?").run(now, now).changes;
    },
    /* Server-enforced station idle lock: polling never touches last_active; once idleMs elapses without use
     * (and without an active call), locked_at is recorded so a later call cannot unlock it. */
    checkStationLock(session, now = Date.now(), idleMs = 30 * 60 * 1000, callActive = false) {
      if (typeof session !== 'string' || !session) return { isStation: false, locked: false, lastActive: null, lockedAt: null, remainingMs: null };
      const h = sha256(session);
      const row = db.prepare("SELECT created, expires, is_station, last_active, locked_at FROM sessions WHERE hash = ? AND kind = 'session'").get(h);
      if (!row || now > row.expires || !row.is_station) {
        return { isStation: false, locked: false, lastActive: row ? (row.last_active ?? row.created) : null, lockedAt: null, remainingMs: null };
      }
      if (row.locked_at != null) {
        return { isStation: true, locked: true, lastActive: row.last_active ?? row.created, lockedAt: row.locked_at, remainingMs: 0 };
      }
      const last = row.last_active ?? row.created;
      if (callActive) {
        db.prepare("UPDATE sessions SET last_active = ? WHERE hash = ? AND kind = 'session' AND locked_at IS NULL").run(now, h);
        return { isStation: true, locked: false, lastActive: now, lockedAt: null, remainingMs: idleMs };
      }
      if (now - last >= idleMs) {
        db.prepare("UPDATE sessions SET locked_at = ? WHERE hash = ? AND kind = 'session' AND locked_at IS NULL").run(now, h);
        return { isStation: true, locked: true, lastActive: last, lockedAt: now, remainingMs: 0 };
      }
      return { isStation: true, locked: false, lastActive: last, lockedAt: null, remainingMs: Math.max(0, idleMs - (now - last)) };
    },
    listSessions(name, now = Date.now()) {
      return db.prepare('SELECT hash, created, expires, label, added_from, is_station, last_active, locked_at, screen_name FROM sessions WHERE name = ? AND kind = ? AND expires >= ? ORDER BY created DESC')
        .all(name, 'session', now)
        .map((r) => ({ sid: r.hash.slice(0, 12), hash: r.hash, created: r.created, expires: r.expires, label: r.label || '', screenName: r.screen_name || '', addedFrom: r.added_from || '', isStation: !!r.is_station, lastActive: r.last_active ?? r.created, lockedAt: r.locked_at ?? null }));
    },
    listAllSessions(now = Date.now()) {
      return db.prepare('SELECT hash, name, created, expires, label, added_from, is_station, last_active, locked_at, screen_name FROM sessions WHERE kind = ? AND expires >= ? ORDER BY COALESCE(last_active, created) DESC')
        .all('session', now)
        .map((r) => ({ sid: r.hash.slice(0, 12), hash: r.hash, human: r.name, created: r.created, expires: r.expires, label: r.label || '', screenName: r.screen_name || '', addedFrom: r.added_from || '', isStation: !!r.is_station, lastActive: r.last_active ?? r.created, lockedAt: r.locked_at ?? null }));
    },
    renameSessionBySid(sid, name, screenName) {
      if (typeof sid !== 'string' || !/^[0-9a-f]{12}$/.test(sid)) return null;
      const clean = typeof screenName === 'string' && screenName.isWellFormed()
        ? screenName.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 40)
        : '';
      if (!clean) return { ok: false, code: 'bad_request', message: 'give this screen a short name (1 to 40 characters)' };
      const ch = db.prepare("UPDATE sessions SET screen_name = ? WHERE name = ? AND kind = 'session' AND substr(hash, 1, 12) = ?").run(clean, name, sid).changes;
      return ch ? { ok: true, sid, screenName: clean } : { ok: false, code: 'not_found', message: 'no such session' };
    },
    revokeSessionBySid(sid, name) {
      if (typeof sid !== 'string' || !/^[0-9a-f]{12}$/.test(sid)) return null;
      const row = db.prepare('SELECT hash FROM sessions WHERE name = ? AND kind = ? AND substr(hash, 1, 12) = ?').get(name, 'session', sid);
      if (!row) return null;
      db.prepare('DELETE FROM sessions WHERE hash = ?').run(row.hash);
      return row.hash;
    },
    signOutOne(session) {
      if (typeof session !== 'string' || !session) return 0;
      return db.prepare('DELETE FROM sessions WHERE hash = ? AND kind = ?').run(sha256(session), 'session').changes;
    },
    signOutAll: (name) => db.prepare('DELETE FROM sessions WHERE name = ?').run(name).changes,
    names: humanNames,
  };

  /* passkeys: operational WebAuthn public keys for the human, never backed up and never in events (T502). */
  const cleanPkName = (v) => (typeof v === 'string' && v.isWellFormed() ? v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 60) : '');
  const pkRow = (r, includeKey = false) => {
    if (!r) return null;
    let transports = [];
    try { transports = JSON.parse(r.transports || '[]'); } catch { transports = []; }
    const out = {
      id: r.id,
      human: r.human,
      name: r.name,
      credentialId: r.credential_id,
      alg: r.alg,
      signCount: r.sign_count,
      transports: Array.isArray(transports) ? transports : [],
      backupEligible: !!r.backup_eligible,
      backupState: !!r.backup_state,
      addedAt: r.added_at,
      addedFrom: r.added_from || '',
      lastUsedAt: r.last_used_at ?? null,
    };
    if (includeKey) out.publicKey = r.public_key;
    return out;
  };
  const passkeys = {
    list: (humanName) => db.prepare('SELECT * FROM passkeys WHERE human = ? AND revoked_at IS NULL ORDER BY added_at DESC').all(humanName).map((r) => pkRow(r, false)),
    countActive: (humanName = null) => (humanName
      ? db.prepare('SELECT COUNT(*) c FROM passkeys WHERE human = ? AND revoked_at IS NULL').get(humanName).c
      : db.prepare('SELECT COUNT(*) c FROM passkeys WHERE revoked_at IS NULL').get().c),
    countEver: (humanName) => db.prepare('SELECT COUNT(*) c FROM passkeys WHERE human = ?').get(humanName).c,
    byCredentialId: (credId) => pkRow(db.prepare('SELECT * FROM passkeys WHERE credential_id = ? AND revoked_at IS NULL').get(String(credId || '')), true),
    byId: (id) => pkRow(db.prepare('SELECT * FROM passkeys WHERE id = ? AND revoked_at IS NULL').get(String(id || '')), false),
    add({ human: humanName, name, credentialId, publicKey, alg, signCount = 0, transports = [], backupEligible = false, backupState = false, addedAt = Date.now(), addedFrom = '' }) {
      const clean = cleanPkName(name);
      if (!clean) return { ok: false, code: 'bad_request', message: 'give this passkey a name (1 to 60 characters)' };
      if (!humanNames().includes(humanName)) return { ok: false, code: 'no_human', message: 'unknown human' };
      if (passkeys.countActive(humanName) >= 32) return { ok: false, code: 'limit', message: 'at most 32 active passkeys; remove an old one first' };
      const dup = db.prepare('SELECT id FROM passkeys WHERE credential_id = ?').get(credentialId);
      if (dup) return { ok: false, code: 'duplicate', message: 'that passkey is already registered (or was revoked)' };
      const id = 'pk_' + randomBytes(8).toString('hex');
      const from = typeof addedFrom === 'string' && addedFrom.isWellFormed() ? addedFrom.trim().slice(0, 100) : '';
      db.prepare(`INSERT INTO passkeys (id, human, name, credential_id, public_key, alg, sign_count, transports, backup_eligible, backup_state, added_at, added_from)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, humanName, clean, credentialId, publicKey, alg, signCount, JSON.stringify(transports || []), backupEligible ? 1 : 0, backupState ? 1 : 0, addedAt, from);
      return { ok: true, passkey: passkeys.byId(id) };
    },
    rename(id, humanName, newName) {
      const clean = cleanPkName(newName);
      if (!clean) return { ok: false, code: 'bad_request', message: 'name must be 1 to 60 characters' };
      const ch = db.prepare('UPDATE passkeys SET name = ? WHERE id = ? AND human = ? AND revoked_at IS NULL').run(clean, String(id || ''), humanName).changes;
      return ch ? { ok: true, passkey: passkeys.byId(id) } : { ok: false, code: 'not_found', message: 'no such passkey' };
    },
    recordUse(id, signCount, backupState, at = Date.now()) {
      db.prepare('UPDATE passkeys SET sign_count = ?, backup_state = ?, last_used_at = ? WHERE id = ? AND revoked_at IS NULL')
        .run(Number(signCount) || 0, backupState ? 1 : 0, at, String(id || ''));
    },
    revoke(id, humanName, at = Date.now()) {
      const row = db.prepare('SELECT id, name FROM passkeys WHERE id = ? AND human = ? AND revoked_at IS NULL').get(String(id || ''), humanName);
      if (!row) return null;
      db.prepare('UPDATE passkeys SET revoked_at = ? WHERE id = ? AND human = ? AND revoked_at IS NULL').run(at, row.id, humanName);
      return { id: row.id, name: row.name };
    },
  };

  const seats = {
    touch(name, info = {}, now = Date.now()) {
      const s = (v) => (typeof v === 'string' && v.length <= 60 && v.isWellFormed() && v.trim() ? v : null);
      db.prepare(`INSERT INTO seats (name, vendor, box, last_seen) VALUES (?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET last_seen = excluded.last_seen,
          vendor = COALESCE(excluded.vendor, seats.vendor), box = COALESCE(excluded.box, seats.box)`)
        .run(name, s(info.vendor), s(info.box), now);
    },
    list: () => db.prepare('SELECT name, vendor, box, last_seen FROM seats ORDER BY name').all(),
  };

  const inbox = {
    push(seat, item, now = Date.now()) {
      const r = db.prepare('INSERT INTO inbox (seat, ticket, kind, text, at) VALUES (?, ?, ?, ?, ?)').run(seat, item.ticket || null, item.kind, item.text, now);
      return Number(r.lastInsertRowid);
    },
    byIds(ids) {
      const clean = (ids || []).filter((x) => Number.isInteger(x));
      if (!clean.length) return [];
      return db.prepare(`SELECT id, seat, delivered, gave_up, acked FROM inbox WHERE id IN (${clean.map(() => '?').join(',')})`).all(...clean);
    },
    pending: (seat) => db.prepare('SELECT id, ticket, kind, text, at, delivered FROM inbox WHERE seat = ? AND acked IS NULL ORDER BY id').all(seat),
    undelivered: () => db.prepare('SELECT id, seat, ticket, kind, text, at FROM inbox WHERE delivered IS NULL AND acked IS NULL ORDER BY id').all(),
    markDelivered(ids, now = Date.now()) {
      const st = db.prepare('UPDATE inbox SET delivered = ? WHERE id = ?');
      for (const id of ids) st.run(now, id);
    },
    /* the room would not take the name: stop sending, and keep the fact, so nothing reads as sent */
    markGaveUp(ids, now = Date.now()) {
      const st = db.prepare('UPDATE inbox SET delivered = ?, gave_up = ? WHERE id = ?');
      for (const id of ids) st.run(now, now, id);
    },
    /* what the board told about one ticket (oldest first) and what it told one seat (newest first): the pages
     * that show who was told what and when read these */
    ofTicket: (ticket) => db.prepare('SELECT id, seat, ticket, kind, text, at, delivered, acked, gave_up, nudged FROM inbox WHERE ticket = ? ORDER BY id').all(ticket),
    toldSince: (since) => db.prepare('SELECT DISTINCT seat FROM inbox WHERE nudged > 0 AND nudged >= ?').all(since).map((r) => r.seat),
    ofSeat: (seat, limit = 10) => db.prepare('SELECT id, seat, ticket, kind, text, at, delivered, acked, gave_up, nudged FROM inbox WHERE seat = ? ORDER BY id DESC LIMIT ?').all(seat, limit),
    /* wakes the room took at or before a time that nobody has looked at yet: has the seat done anything since? */
    unsettled: (before) => db.prepare('SELECT id, seat, ticket, kind, at, delivered FROM inbox WHERE nudged IS NULL AND gave_up IS NULL AND delivered IS NOT NULL AND delivered <= ? ORDER BY id').all(before),
    /* pairs of [id, value]: 0 when there was nothing to tell, the time when the router was told */
    settle(pairs) {
      const st = db.prepare('UPDATE inbox SET nudged = ? WHERE id = ?');
      for (const [id, v] of pairs) st.run(v, id);
    },
    ack: (seat, upTo, now = Date.now()) => db.prepare('UPDATE inbox SET acked = ? WHERE seat = ? AND id <= ? AND acked IS NULL').run(now, seat, upTo).changes,
    /* how often each seat was told something since a time: the wake census */
    countsSince: (since) => new Map(db.prepare('SELECT seat, COUNT(*) c FROM inbox WHERE at >= ? GROUP BY seat').all(since).map((r) => [r.seat, r.c])),
    /* latest delivered timestamp of a liberty wake per seat, falling back to acked only when never delivered or gave up (T433) */
    lastLibertyDelivered: () => Object.fromEntries(
      db.prepare("SELECT seat, MAX(CASE WHEN delivered IS NOT NULL AND gave_up IS NULL THEN delivered ELSE acked END) AS at FROM inbox WHERE kind = 'liberty' AND ((delivered IS NOT NULL AND gave_up IS NULL) OR acked IS NOT NULL) GROUP BY seat").all().map((r) => [r.seat, r.at]),
    ),
  };

  const drills = {
    record(kind, pass, detail, now = Date.now()) {
      db.prepare('INSERT INTO drills (at, kind, pass, detail) VALUES (?, ?, ?, ?)').run(now, kind, pass ? 1 : 0, JSON.stringify(detail || {}));
    },
    last: (kind) => {
      const r = db.prepare('SELECT at, pass, detail FROM drills WHERE kind = ? ORDER BY id DESC LIMIT 1').get(kind);
      if (!r) return null;
      let detail = {};
      try { detail = JSON.parse(r.detail); } catch { detail = {}; }
      return { at: r.at, pass: !!r.pass, detail };
    },
    /* the last drill of a kind from each name that reported one (detail.by): each copy's latest word */
    lastEach: (kind) => {
      const m = new Map();
      const rows = db.prepare("SELECT at, pass, detail FROM drills WHERE id IN (SELECT max(id) FROM drills WHERE kind = ? AND json_valid(detail) GROUP BY json_extract(detail, '$.by'))").all(kind);
      for (const r of rows) {
        const detail = JSON.parse(r.detail);
        if (typeof detail.by === 'string') m.set(detail.by, { at: r.at, pass: !!r.pass, detail });
      }
      return m;
    },
    dump: () => db.prepare('SELECT at, kind, pass, detail FROM drills ORDER BY id').all(),
    load(rows) {
      const ins = db.prepare('INSERT INTO drills (at, kind, pass, detail) VALUES (?, ?, ?, ?)');
      for (const r of rows) {
        if (!r || !Number.isFinite(r.at) || typeof r.kind !== 'string' || typeof r.detail !== 'string') continue;
        let detail = '{}';
        try { detail = JSON.stringify(JSON.parse(r.detail)).slice(0, 4000); JSON.parse(detail); } catch { detail = '{}'; }
        ins.run(r.at, r.kind.slice(0, 20), r.pass ? 1 : 0, detail);
      }
    },
  };

  /* restoreAll: used only by restore, to load a verified backup into an empty database as one unit: tokens,
   * events, drills, collection marks/notes/picks and crew rooms all land, or none do. */
  function restoreAll({ events, tokens: tokenRows, drills: drillRows, collection_marks = [], collection_notes = [], collection_picks = [], crew_rooms = [] }) {
    if (eventCount() !== 0 || db.prepare('SELECT COUNT(*) c FROM crew_room_items').get().c !== 0) throw new Error('restore needs an empty database');
    for (const e of events) {
      if (!e || typeof e.kind !== 'string' || !Number.isFinite(e.at)) throw new Error('the backup holds an event with no kind or time');
    }
    db.exec('BEGIN');
    try {
      tokens.load(tokenRows);
      for (const e of events) insertEvent.run(typeof e.ticket === 'string' ? e.ticket : null, e.kind, e.at, JSON.stringify(e));
      drills.load(drillRows);
      collection.loadBackup({ marks: collection_marks, notes: collection_notes, picks: collection_picks });
      crewRooms.loadBackup(crew_rooms);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    for (const e of events) apply(S, e);
  }

  /* the bytes of attached files, kept by their sha256, beside the log and not in it. A small file handed in as
   * JSON sits in the database. A large one (a video, a build) is streamed to a directory beside the database,
   * one file per sha256, so it is never held in memory whole: the server writes it to tmp() as it arrives and
   * adopt() gives it its name once its hash is known. */
  const SHA = /^[0-9a-f]{64}$/;
  let filesDir = typeof opts.filesDir === 'string' && opts.filesDir ? opts.filesDir : (path === ':memory:' ? null : join(dirname(path), 'files'));
  const dir = () => { if (!filesDir) filesDir = mkdtempSync(join(tmpdir(), 'muster-files-')); mkdirSync(filesDir, { recursive: true }); return filesDir; };
  const blobs = {
    put(buf, now = Date.now()) {
      const sha = createHash('sha256').update(buf).digest('hex');
      db.prepare('INSERT OR IGNORE INTO blobs (sha256, bytes, at) VALUES (?, ?, ?)').run(sha, buf, now);
      return sha;
    },
    /* where(sha) -> {path, size} for a file on disk, {bytes, size} for one in the database, or null */
    where(sha) {
      if (!SHA.test(String(sha))) return null;
      if (filesDir) { const p = join(filesDir, sha); try { const st = statSync(p); if (st.isFile()) return { path: p, size: st.size }; } catch { /* not on disk */ } }
      const r = db.prepare('SELECT bytes FROM blobs WHERE sha256 = ?').get(sha);
      return r ? { bytes: Buffer.from(r.bytes), size: r.bytes.length } : null;
    },
    /* get(sha): the bytes whole. For small files; a large one is read through where().path */
    get(sha) { const w = blobs.where(sha); return !w ? null : w.bytes ? w.bytes : readFileSync(w.path); },
    tmp() { return join(dir(), '.incoming-' + randomBytes(8).toString('hex')); },
    adopt(tmpPath, sha) {
      if (!SHA.test(String(sha))) throw new Error('not a sha256');
      const to = join(dir(), sha);
      if (existsSync(to)) unlinkSync(tmpPath); else renameSync(tmpPath, to);
      return to;
    },
    /* copyIn(path, sha): keep a copy of a file that lives elsewhere (a restore) */
    copyIn(from, sha) { const t = blobs.tmp(); copyFileSync(from, t); return blobs.adopt(t, sha); },
    remove(sha) {
      if (!SHA.test(String(sha))) return false;
      let removed = false;
      if (filesDir) {
        const p = join(filesDir, sha);
        try { unlinkSync(p); removed = true; } catch { /* not on disk */ }
      }
      const ch = db.prepare('DELETE FROM blobs WHERE sha256 = ?').run(sha).changes;
      return removed || ch > 0;
    },
    usage() {
      const inDb = db.prepare('SELECT count(*) c, coalesce(sum(length(bytes)), 0) n FROM blobs').get();
      let count = inDb.c; let bytes = inDb.n;
      if (filesDir && existsSync(filesDir)) for (const f of readdirSync(filesDir)) { if (SHA.test(f)) { count += 1; bytes += statSync(join(filesDir, f)).size; } }
      return { count, bytes };
    },
  };

  /* the hub's message counts: one snapshot, replaced whole by the next. Counted from the hub's archive every hour,
   * so it is a view of that archive and not part of the record. */
  const hub = {
    put(snap, now = Date.now()) {
      db.prepare('INSERT INTO hub (one, at, received, body) VALUES (1, ?, ?, ?) ON CONFLICT(one) DO UPDATE SET at = excluded.at, received = excluded.received, body = excluded.body')
        .run(snap.at, now, JSON.stringify(snap));
    },
    get() { const r = db.prepare('SELECT body, received FROM hub WHERE one = 1').get(); return r ? { ...JSON.parse(r.body), received: r.received } : null; },
  };

  /* each box's token counts (src/usage.mjs): the latest for each box, replaced whole by its next. Counted again from
   * the session logs every day, so they are a view of those logs and not part of the record. */
  const usage = {
    put(b, now = Date.now()) {
      db.prepare('INSERT INTO usage (box, at, received, body) VALUES (?, ?, ?, ?) ON CONFLICT(box) DO UPDATE SET at = excluded.at, received = excluded.received, body = excluded.body')
        .run(b.box, b.at, now, JSON.stringify(b));
    },
    get(box) { const r = db.prepare('SELECT body, received FROM usage WHERE box = ?').get(box); return r ? { ...JSON.parse(r.body), received: r.received } : null; },
    all: () => db.prepare('SELECT body, received FROM usage ORDER BY box').all().map((r) => ({ ...JSON.parse(r.body), received: r.received })),
  };

  /* latest collector box check per shared resource (E276 Phase 1b): operational telemetry, not in backups */
  const boxChecks = {
    put(chk, now = Date.now()) {
      db.prepare('INSERT INTO box_checks (resource, at, received, body) VALUES (?, ?, ?, ?) ON CONFLICT(resource) DO UPDATE SET at = excluded.at, received = excluded.received, body = excluded.body')
        .run(chk.resource, chk.at, now, JSON.stringify(chk));
    },
    get(resource) {
      const r = db.prepare('SELECT body, received FROM box_checks WHERE resource = ?').get(resource);
      return r ? { ...JSON.parse(r.body), received: r.received } : null;
    },
    all: () => db.prepare('SELECT body, received FROM box_checks ORDER BY resource').all().map((r) => ({ ...JSON.parse(r.body), received: r.received })),
  };

  /* dates-only Claude sign-in status per box (T420): operational telemetry, never backed up and never holds secrets */
  const claudeAuth = {
    put(row, now = Date.now()) {
      const clean = {
        box: row.box,
        loggedIn: !!row.loggedIn,
        expiresAt: Number.isFinite(row.expiresAt) ? Math.round(row.expiresAt) : null,
        checkedAt: Number.isFinite(row.checkedAt) ? Math.round(row.checkedAt) : now,
        ...(Number.isFinite(row.renewedAt) ? { renewedAt: Math.round(row.renewedAt) } : {}),
        ...(Number.isFinite(row.previousExpiresAt) ? { previousExpiresAt: Math.round(row.previousExpiresAt) } : {}),
      };
      db.prepare('INSERT INTO claude_auth (box, at, received, body) VALUES (?, ?, ?, ?) ON CONFLICT(box) DO UPDATE SET at = excluded.at, received = excluded.received, body = excluded.body')
        .run(clean.box, clean.checkedAt, now, JSON.stringify(clean));
    },
    get(box) {
      const r = db.prepare('SELECT body, received FROM claude_auth WHERE box = ?').get(box);
      return r ? { ...JSON.parse(r.body), received: r.received } : null;
    },
    all: () => db.prepare('SELECT body, received FROM claude_auth ORDER BY box').all().map((r) => ({ ...JSON.parse(r.body), received: r.received })),
  };

  /* periodic box watcher check-ins (T457 step 1): operational telemetry only, never backed up and never touches seat presence */
  const watchers = {
    put(row, now = Date.now()) {
      const key = `${row.watcher}:${row.box}`;
      const clean = {
        watcher: row.watcher,
        box: row.box,
        ok: !!row.ok,
        checked: Number.isInteger(row.checked) ? row.checked : 0,
        stalled: Number.isInteger(row.stalled) ? row.stalled : 0,
        by: row.by,
        at: Number.isFinite(row.at) ? Math.round(row.at) : now,
      };
      db.prepare('INSERT INTO watchers (key, at, received, body) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET at = excluded.at, received = excluded.received, body = excluded.body')
        .run(key, clean.at, now, JSON.stringify(clean));
    },
    get(watcher, box) {
      const r = db.prepare('SELECT body, received FROM watchers WHERE key = ?').get(`${watcher}:${box}`);
      return r ? { ...JSON.parse(r.body), received: r.received } : null;
    },
    all: () => db.prepare('SELECT body, received FROM watchers ORDER BY key').all().map((r) => ({ ...JSON.parse(r.body), received: r.received })),
  };

  /* paired view-only House screens (T515): operational display keys beside the log, never backed up and never in events. */
  const HOUSE_ROOMS_SET = new Set(['bridge', 'logs', 'projects', 'engineering', 'crew']);
  const hsRow = (r, inactivityMs = 7 * 24 * 60 * 60 * 1000) => (r ? {
    id: r.id,
    name: r.name,
    room: HOUSE_ROOMS_SET.has(r.room) ? r.room : 'bridge',
    clientIp: r.client_ip || '',
    createdAt: r.created_at,
    createdBy: r.created_by,
    lastSeen: r.last_seen,
    expiresAt: r.last_seen + inactivityMs,
    revokedAt: r.revoked_at ?? null,
  } : null);
  const houseScreens = {
    create({ name, room = 'bridge', clientIp = '', createdBy, now = Date.now() }) {
      const cleanName = typeof name === 'string' && name.isWellFormed() ? name.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) : '';
      if (!cleanName) return { ok: false, code: 'bad_request', message: 'give this screen a name' };
      const cleanRoom = HOUSE_ROOMS_SET.has(room) ? room : 'bridge';
      const activeCount = db.prepare('SELECT COUNT(*) c FROM house_screens WHERE revoked_at IS NULL').get().c;
      if (activeCount >= 32) return { ok: false, code: 'limit', message: 'at most 32 active House screens; cut one off first' };
      const id = 'hs_' + randomBytes(8).toString('hex');
      const token = newSecret('hst_');
      const ip = typeof clientIp === 'string' && clientIp.isWellFormed() ? clientIp.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 80) : '';
      db.prepare(`INSERT INTO house_screens (id, token_hash, name, room, client_ip, created_at, created_by, last_seen, revoked_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`)
        .run(id, sha256(token), cleanName, cleanRoom, ip, now, String(createdBy || ''), now);
      return { ok: true, token, screen: houseScreens.byId(id) };
    },
    byId(id, inactivityMs = 7 * 24 * 60 * 60 * 1000) {
      const r = db.prepare('SELECT * FROM house_screens WHERE id = ?').get(String(id || ''));
      return hsRow(r, inactivityMs);
    },
    verify(token, now = Date.now(), inactivityMs = 7 * 24 * 60 * 60 * 1000) {
      if (typeof token !== 'string' || !token) return { ok: false, code: 'no_screen' };
      const r = db.prepare('SELECT * FROM house_screens WHERE token_hash = ?').get(sha256(token));
      if (!r) return { ok: false, code: 'no_screen' };
      if (r.revoked_at != null) return { ok: false, code: 'screen_revoked' };
      if (now - r.last_seen > inactivityMs) {
        db.prepare('UPDATE house_screens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, r.id);
        return { ok: false, code: 'screen_expired' };
      }
      return { ok: true, screen: hsRow(r, inactivityMs) };
    },
    touch(id, now = Date.now()) {
      return db.prepare('UPDATE house_screens SET last_seen = ? WHERE id = ? AND revoked_at IS NULL').run(now, String(id || '')).changes > 0;
    },
    list(now = Date.now(), inactivityMs = 7 * 24 * 60 * 60 * 1000) {
      db.prepare('UPDATE house_screens SET revoked_at = ? WHERE revoked_at IS NULL AND last_seen < ?').run(now, now - inactivityMs);
      return db.prepare('SELECT * FROM house_screens WHERE revoked_at IS NULL ORDER BY created_at DESC')
        .all()
        .map((r) => hsRow(r, inactivityMs));
    },
    setRoom(id, room) {
      if (!HOUSE_ROOMS_SET.has(room)) return null;
      const ch = db.prepare('UPDATE house_screens SET room = ? WHERE id = ? AND revoked_at IS NULL').run(room, String(id || '')).changes;
      return ch ? houseScreens.byId(id) : null;
    },
    rename(id, newName) {
      const cleanName = typeof newName === 'string' && newName.isWellFormed()
        ? newName.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 40)
        : '';
      if (!cleanName) return { ok: false, code: 'bad_request', message: 'give this screen a short name (1 to 40 characters)' };
      const ch = db.prepare('UPDATE house_screens SET name = ? WHERE id = ? AND revoked_at IS NULL').run(cleanName, String(id || '')).changes;
      return ch ? { ok: true, screen: houseScreens.byId(id) } : { ok: false, code: 'not_found', message: 'no such active House screen' };
    },
    revoke(id, now = Date.now()) {
      const r = db.prepare('SELECT * FROM house_screens WHERE id = ? AND revoked_at IS NULL').get(String(id || ''));
      if (!r) return null;
      db.prepare('UPDATE house_screens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, r.id);
      return hsRow({ ...r, revoked_at: now });
    },
  };

  /* per-seat Crew Quarters items (T513): operational table, backed up in backup JSONL with crew_rooms_sha256 (RULES stays 16) */
  const mapRoomRow = (r) => (!r ? null : {
    id: r.id,
    seat: r.seat,
    kind: r.kind,
    title: r.title,
    body: r.body,
    html: r.html,
    linkUrl: r.link_url,
    linkLabel: r.link_label,
    mediaSha: r.media_sha,
    mediaType: r.media_type,
    mediaAlt: r.media_alt,
    visibility: r.visibility,
    contentHash: r.content_hash,
    reviewedBy: r.reviewed_by || null,
    reviewedAt: Number.isFinite(r.reviewed_at) ? r.reviewed_at : null,
    reviewedHash: r.reviewed_hash || null,
    sortOrder: r.sort_order,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  });
  const crewRooms = {
    listBySeat: (seat) => db.prepare('SELECT * FROM crew_room_items WHERE seat = ? ORDER BY sort_order ASC, updated_at DESC, id ASC').all(seat).map(mapRoomRow),
    listAll: () => db.prepare('SELECT * FROM crew_room_items ORDER BY seat ASC, sort_order ASC, updated_at DESC, id ASC').all().map(mapRoomRow),
    get: (id) => mapRoomRow(db.prepare('SELECT * FROM crew_room_items WHERE id = ?').get(id)),
    countBySeat: (seat) => db.prepare('SELECT COUNT(*) c FROM crew_room_items WHERE seat = ?').get(seat).c,
    put(item) {
      db.prepare(`INSERT INTO crew_room_items
        (id, seat, kind, title, body, html, link_url, link_label, media_sha, media_type, media_alt, visibility, content_hash, reviewed_by, reviewed_at, reviewed_hash, sort_order, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          kind = excluded.kind, title = excluded.title, body = excluded.body, html = excluded.html,
          link_url = excluded.link_url, link_label = excluded.link_label,
          media_sha = excluded.media_sha, media_type = excluded.media_type, media_alt = excluded.media_alt,
          visibility = excluded.visibility, content_hash = excluded.content_hash,
          reviewed_by = excluded.reviewed_by, reviewed_at = excluded.reviewed_at, reviewed_hash = excluded.reviewed_hash,
          sort_order = excluded.sort_order, updated_at = excluded.updated_at`)
        .run(
          item.id, item.seat, item.kind, item.title, item.body || '', item.html || '',
          item.linkUrl || '', item.linkLabel || '',
          item.mediaSha || '', item.mediaType || '', item.mediaAlt || '',
          item.visibility || 'his', item.contentHash,
          item.reviewedBy || null, item.reviewedAt ?? null, item.reviewedHash || null,
          item.sortOrder || 0, item.createdAt, item.updatedAt,
        );
      return crewRooms.get(item.id);
    },
    remove: (seat, id) => db.prepare('DELETE FROM crew_room_items WHERE seat = ? AND id = ?').run(seat, id).changes > 0,
    dumpBackup() {
      return db.prepare('SELECT * FROM crew_room_items ORDER BY seat ASC, sort_order ASC, updated_at DESC, id ASC').all().map((r) => {
        const w = r.media_sha ? blobs.where(r.media_sha) : null;
        return {
          id: r.id,
          seat: r.seat,
          kind: r.kind,
          title: r.title,
          body: r.body,
          html: r.html,
          link_url: r.link_url,
          link_label: r.link_label,
          media_sha: r.media_sha,
          media_type: r.media_type,
          media_alt: r.media_alt,
          ...(r.media_sha && w ? { media_size: w.size } : {}),
          visibility: r.visibility,
          content_hash: r.content_hash,
          reviewed_by: r.reviewed_by || null,
          reviewed_at: Number.isFinite(r.reviewed_at) ? r.reviewed_at : null,
          reviewed_hash: r.reviewed_hash || null,
          sort_order: r.sort_order,
          created_at: r.created_at,
          updated_at: r.updated_at,
        };
      });
    },
    loadBackup(rows = []) {
      const { items } = inspectCrewRoomBackupRows(rows);
      const ins = db.prepare(`INSERT INTO crew_room_items
        (id, seat, kind, title, body, html, link_url, link_label, media_sha, media_type, media_alt, visibility, content_hash, reviewed_by, reviewed_at, reviewed_hash, sort_order, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const it of items) {
        ins.run(
          it.id, it.seat, it.kind, it.title, it.body, it.html,
          it.linkUrl, it.linkLabel,
          it.mediaSha, it.mediaType, it.mediaAlt,
          it.visibility, it.contentHash,
          it.reviewedBy, it.reviewedAt, it.reviewedHash,
          it.sortOrder, it.createdAt, it.updatedAt,
        );
      }
    },
  };

  const collection = initCollectionStore(db, { tokens });

  return { db, S, submit, eventsOf, allEvents, eventCount, restoreAll, tokens, human, passkeys, houseScreens, seats, inbox, drills, meta, blobs, hub, usage, boxChecks, claudeAuth, watchers, crewRooms, collection, close: () => db.close() };
}
