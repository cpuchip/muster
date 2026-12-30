/* backup.mjs: one artifact, the event log, with three fingerprints.
 *
 * A backup is JSON lines: a header, every event in order, the token hashes and drill records, and a trailer
 * holding a hash of the log, a hash of the state the log folds to, and a hash of the token and drill lines.
 * Restoring is replaying. verify() proves a file is whole without touching a database, which is what a restore
 * drill on another machine runs. The hashes catch damage, not forgery: whoever can write the backup file can
 * write its hashes too, so the file is kept where only the board and the backup machine can write it, and a
 * restore brings back only the three token roles (never a human session, never the board's own actor, never a
 * collector token, which is not backed up).
 */
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { sha256OfFile } from './store.mjs';
import { replay, RULES, OLDEST_RULES } from './state.mjs';
import { collectionBackupHash } from './collection.mjs';
import { crewRoomsBackupHash, inspectCrewRoomBackupRows } from './crew-rooms.mjs';

const hash = (s) => createHash('sha256').update(s).digest('hex');
const MAX_BACKUP = 512 * 1024 * 1024;

/* canonical JSON: keys sorted, Maps as sorted entries. */
export function canonical(v) {
  if (v instanceof Map) return canonical([...v.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  }
  return JSON.stringify(v === undefined ? null : v);
}

/* What each rules version added to a ticket. A backup written under earlier rules was fingerprinted without
 * those fields, so its fingerprint is checked without them too. Add a line here with every rules change that
 * changes what a ticket holds; the test "a backup from earlier rules still verifies" fails if one is forgotten. */
const ADDED = { 3: ['files'], 4: ['withdrawn'], 8: ['goalLiftedBy'], 9: ['readers'], 10: ['blind', 'readsOpened'], 11: ['asks', 'heldAfter', 'epic', 'relates', 'duplicates', 'repo', 'dropped', 'leftOpen'], 12: ['notBefore', 'gate'], 13: ['preview'] };
export function stateHash(S, rules = RULES) {
  const drop = Object.entries(ADDED).filter(([v]) => Number(v) > rules).flatMap(([, fields]) => fields);
  const tickets = drop.length ? new Map([...S.tickets].map(([id, t]) => { const c = { ...t }; for (const k of drop) delete c[k]; return [id, c]; })) : S.tickets;
  // holdings, hold queues and days join the hash only when there are some, so a record from before them hashes as it always did
  return hash(canonical({
    tickets, grants: S.grants, projects: S.projects,
    ...(S.holdings && S.holdings.size ? { holdings: S.holdings } : {}),
    ...(rules >= 12 && S.holdRequests && S.holdRequests.size ? { holdRequests: S.holdRequests } : {}),
    ...(rules >= 12 && S.holdQueues && S.holdQueues.size ? { holdQueues: S.holdQueues } : {}),
    ...(S.days && S.days.size ? { days: S.days } : {}),
  }));
}
export const logHash = (events) => { const h = createHash('sha256'); for (const e of events) h.update(JSON.stringify(e) + '\n'); return h.digest('hex'); };
export const sideHash = (tokens, drills) => hash(canonical({ tokens, drills }));

export function exportBackup(store, now = Date.now()) {
  const events = store.allEvents();
  const tokens = store.tokens.dump();
  const drills = store.drills.dump();
  const col = store.collection ? store.collection.dumpBackup() : { marks: [], notes: [], picks: [] };
  const rooms = store.crewRooms ? store.crewRooms.dumpBackup() : [];
  const lines = [JSON.stringify({ muster_backup: 3, rules: RULES, at: now })];
  for (const e of events) lines.push(JSON.stringify({ e }));
  for (const t of tokens) lines.push(JSON.stringify({ token: t }));
  for (const d of drills) lines.push(JSON.stringify({ drill: d }));
  for (const m of col.marks) lines.push(JSON.stringify({ collection_mark: m }));
  for (const n of col.notes) lines.push(JSON.stringify({ collection_note: n }));
  for (const p of col.picks) lines.push(JSON.stringify({ collection_picks: p }));
  for (const r of rooms) lines.push(JSON.stringify({ crew_room: r }));
  const trailer = {
    events: events.length,
    log_sha256: logHash(events),
    state_sha256: stateHash(store.S),
    side_sha256: sideHash(tokens, drills),
    collection_marks: col.marks.length,
    collection_notes: col.notes.length,
    collection_picks: col.picks.length,
    collection_sha256: collectionBackupHash(col.marks, col.notes, col.picks),
    crew_rooms: rooms.length,
    crew_rooms_sha256: crewRoomsBackupHash(rooms),
  };
  lines.push(JSON.stringify({ trailer }));
  return { text: lines.join('\n') + '\n', trailer };
}

export function parseBackup(text) {
  const out = { header: null, events: [], tokens: [], drills: [], collection_marks: [], collection_notes: [], collection_picks: [], crew_rooms: [], trailer: null };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const o = JSON.parse(line);
    if (!o || typeof o !== 'object') throw new Error('a line is not an object');
    if (o.muster_backup) out.header = o;
    else if (o.e) out.events.push(o.e);
    else if (o.token) out.tokens.push(o.token);
    else if (o.drill) out.drills.push(o.drill);
    else if (o.collection_mark) out.collection_marks.push(o.collection_mark);
    else if (o.collection_note) out.collection_notes.push(o.collection_note);
    else if (o.collection_picks) out.collection_picks.push(o.collection_picks);
    else if (o.crew_room) out.crew_rooms.push(o.crew_room);
    else if (o.trailer) out.trailer = o.trailer;
  }
  return out;
}

/* The files a backup names: every attach event's file and every crew room picture, once each. The bytes are kept
 * beside the backups, one file per sha256, so a file is stored once however many nightly backups name it.
 * Ticket attachments are immutable (missing one fails verify). Crew-room-only pictures can be removed between
 * fetching /api/backup and /api/backup/files, so a missing crew-room-only picture is named in missingRoom without
 * failing the record, while corrupted bytes (wrong hash) always fail verify. */
const SHA_RE = /^[0-9a-f]{64}$/;
export function filesOf(events, crewRooms = []) {
  const seen = new Map();
  for (const e of events) if (e && e.kind === 'attach' && e.file && typeof e.file.sha256 === 'string') seen.set(e.file.sha256, { sha256: e.file.sha256, size: e.file.size, name: e.file.name, source: 'ticket' });
  for (const r of Array.isArray(crewRooms) ? crewRooms : []) {
    const sha = r && typeof r.media_sha === 'string' ? r.media_sha : (r && typeof r.mediaSha === 'string' ? r.mediaSha : '');
    if (!SHA_RE.test(sha) || seen.has(sha)) continue;
    const size = Number.isFinite(r.media_size) ? r.media_size : (Number.isFinite(r.mediaSize) ? r.mediaSize : 0);
    seen.set(sha, { sha256: sha, size, name: `crew-room ${r.seat || 'seat'}/${r.id || sha.slice(0, 12)}`, source: 'crew_room' });
  }
  return [...seen.values()];
}

/* a kept file is given either as its bytes or as {path}; a path is hashed a piece at a time */
const hashOf = (got) => (Buffer.isBuffer(got) ? createHash('sha256').update(got).digest('hex') : sha256OfFile(got.path));
const sizeOf = (got) => (Buffer.isBuffer(got) ? got.length : statSync(got.path).size);

/* checkFiles(events, read, crewRooms) -> {referenced, bytes, missing, missingRoom, bad}: read(sha256) gives the
 * bytes kept for it, or {path} to where they are kept, or null. */
export function checkFiles(events, read, crewRooms = []) {
  const out = { referenced: 0, bytes: 0, missing: [], missingRoom: [], bad: [] };
  for (const f of filesOf(events, crewRooms)) {
    out.referenced += 1;
    let got = null;
    try { got = read(f.sha256); } catch { got = null; }
    if (!got) {
      const label = f.name + ' (' + f.sha256.slice(0, 12) + ')';
      if (f.source === 'crew_room') out.missingRoom.push(label);
      else out.missing.push(label);
      continue;
    }
    let sha = null;
    try { sha = hashOf(got); } catch { sha = null; }
    if (sha !== f.sha256) out.bad.push(f.name + ' (' + f.sha256.slice(0, 12) + ')');
    else out.bytes += (Number.isFinite(f.size) && f.size > 0 ? f.size : sizeOf(got));
  }
  return out;
}

/* verify(text, {files}) -> {ok, reason?, events, log_sha256, state_sha256, files?}. It never throws, whatever the
 * file holds. With `files` (a function from sha256 to bytes) it also proves every file the backup names is there
 * and is the file that was attached; without it the result says the files were not checked. */
export function verifyBackup(text, opts = {}) {
  if (typeof text !== 'string' || text.length > MAX_BACKUP) return { ok: false, reason: 'not a backup file' };
  let b;
  try { b = parseBackup(text); } catch (err) { return { ok: false, reason: 'not valid JSON lines: ' + err.message }; }
  if (!b.header || !b.trailer || typeof b.trailer !== 'object') return { ok: false, reason: 'missing header or trailer (a cut-off file?)' };
  if (!(b.header.rules >= OLDEST_RULES && b.header.rules <= RULES)) return { ok: false, reason: `this backup was written under rules ${b.header.rules === undefined ? '1' : b.header.rules}; this muster reads rules ${OLDEST_RULES} to ${RULES}. Update this copy of muster.` };
  if (b.events.length !== b.trailer.events) return { ok: false, reason: `trailer says ${b.trailer.events} events, file holds ${b.events.length}` };
  try {
    const lh = logHash(b.events);
    if (lh !== b.trailer.log_sha256) return { ok: false, reason: 'the event log does not match its hash' };
    if (sideHash(b.tokens, b.drills) !== b.trailer.side_sha256) return { ok: false, reason: 'the token and drill lines do not match their hash' };
    const hasCol = b.trailer.collection_sha256 !== undefined || b.trailer.collection_marks !== undefined || b.trailer.collection_notes !== undefined || b.trailer.collection_picks !== undefined
      || b.collection_marks.length > 0 || b.collection_notes.length > 0 || b.collection_picks.length > 0;
    if (hasCol) {
      if (b.collection_marks.length !== b.trailer.collection_marks || b.collection_notes.length !== b.trailer.collection_notes || b.collection_picks.length !== b.trailer.collection_picks
        || collectionBackupHash(b.collection_marks, b.collection_notes, b.collection_picks) !== b.trailer.collection_sha256) {
        return { ok: false, reason: 'the collection marks, notes or picks do not match their hash or count' };
      }
    }
    const hasCrewRooms = b.trailer.crew_rooms_sha256 !== undefined || b.trailer.crew_rooms !== undefined || b.crew_rooms.length > 0;
    let inspectedRooms = { items: [], downgraded: [], skipped: [] };
    if (hasCrewRooms) {
      if (b.crew_rooms.length !== b.trailer.crew_rooms || crewRoomsBackupHash(b.crew_rooms) !== b.trailer.crew_rooms_sha256) {
        return { ok: false, reason: 'the crew rooms do not match their hash or count' };
      }
      inspectedRooms = inspectCrewRoomBackupRows(b.crew_rooms);
    }
    let S;
    try { S = replay(b.events); } catch (err) { return { ok: false, reason: 'the log does not replay: ' + err.message }; }
    const sh = stateHash(S, b.header.rules);
    if (sh !== b.trailer.state_sha256) return { ok: false, reason: 'the replayed state does not match its hash' };
    const colCounts = {
      collection_marks: b.collection_marks.length,
      collection_notes: b.collection_notes.length,
      collection_picks: b.collection_picks.length,
      crew_rooms: inspectedRooms.items.length,
      ...(inspectedRooms.downgraded.length ? { crew_rooms_downgraded: inspectedRooms.downgraded.length, crew_rooms_downgraded_items: inspectedRooms.downgraded } : {}),
      ...(inspectedRooms.skipped.length ? { crew_rooms_skipped: inspectedRooms.skipped.length, crew_rooms_skipped_items: inspectedRooms.skipped } : {}),
    };
    const named = filesOf(b.events, inspectedRooms.items).length;
    if (typeof opts.files !== 'function') return { ok: true, events: b.events.length, tickets: S.tickets.size, at: b.header.at, log_sha256: lh, state_sha256: sh, ...colCounts, files: { referenced: named, checked: false }, parsed: b };
    const fc = checkFiles(b.events, opts.files, inspectedRooms.items);
    if (fc.missing.length || fc.bad.length) {
      return { ok: false, reason: `the log is whole, but ${fc.missing.length} of its ${fc.referenced} attached files are missing and ${fc.bad.length} do not match their hash: ${[...fc.missing, ...fc.bad].slice(0, 5).join(', ')}`, files: { ...fc, checked: true } };
    }
    const filesOut = { referenced: fc.referenced, bytes: fc.bytes, checked: true, ...(fc.missingRoom.length ? { missingRoom: fc.missingRoom } : {}) };
    return { ok: true, events: b.events.length, tickets: S.tickets.size, at: b.header.at, log_sha256: lh, state_sha256: sh, ...colCounts, files: filesOut, parsed: b };
  } catch (err) { return { ok: false, reason: 'the file could not be checked: ' + err.message }; }
}

/* restore(text, store, {files, withoutFiles}): verify, then load into an EMPTY store as one unit: everything
 * lands, or nothing does. If the backup names attached files, their bytes must be given (`files`, a function from
 * sha256 to bytes) and are checked first; losing them silently is not a restore. `withoutFiles: true` says the
 * loss is known and accepted. */
export function restoreBackup(text, store, opts = {}) {
  const v = verifyBackup(text, typeof opts.files === 'function' ? { files: opts.files } : {});
  if (!v.ok) return v;
  if (v.files.referenced && !v.files.checked && opts.withoutFiles !== true) {
    return { ok: false, reason: `this backup names ${v.files.referenced} attached files; give the directory that holds them (--files), or say --without-files to restore the record alone` };
  }
  if (store.eventCount() !== 0 || (store.crewRooms && store.crewRooms.listAll().length !== 0)) return { ok: false, reason: 'restore needs an empty database; this one already holds data' };
  try { store.restoreAll(v.parsed); } catch (err) { return { ok: false, reason: err.message }; }
  if (v.files.checked) {
    const inspected = inspectCrewRoomBackupRows(v.parsed.crew_rooms);
    for (const f of filesOf(v.parsed.events, inspected.items)) {
      const got = opts.files(f.sha256);
      if (!got) continue; // crew-room picture removed between backup and files fetch (already named in files.missingRoom)
      if (Buffer.isBuffer(got)) store.blobs.put(got); else store.blobs.copyIn(got.path, f.sha256);
    }
  }
  if (stateHash(store.S, v.parsed.header.rules) !== v.state_sha256) return { ok: false, reason: 'restored state differs from the backup' };
  const { parsed, ...rest } = v;
  return rest;
}
