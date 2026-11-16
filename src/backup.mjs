/* backup.mjs: one artifact, the event log, with three fingerprints.
 *
 * A backup is JSON lines: a header, every event in order, the token hashes and drill records, and a trailer
 * holding a hash of the log, a hash of the state the log folds to, and a hash of the token and drill lines.
 * Restoring is replaying. verify() proves a file is whole without touching a database, which is what a restore
 * drill on another machine runs. The hashes catch damage, not forgery: whoever can write the backup file can
 * write its hashes too, so the file is kept where only the board and the backup machine can write it, and a
 * restore brings back only the three token roles (never a human session, never the board's own actor).
 */
import { createHash } from 'node:crypto';
import { replay, RULES, OLDEST_RULES } from './state.mjs';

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
const ADDED = { 3: ['files'] };
export function stateHash(S, rules = RULES) {
  const drop = Object.entries(ADDED).filter(([v]) => Number(v) > rules).flatMap(([, fields]) => fields);
  const tickets = drop.length ? new Map([...S.tickets].map(([id, t]) => { const c = { ...t }; for (const k of drop) delete c[k]; return [id, c]; })) : S.tickets;
  return hash(canonical({ tickets, grants: S.grants, projects: S.projects }));
}
export const logHash = (events) => { const h = createHash('sha256'); for (const e of events) h.update(JSON.stringify(e) + '\n'); return h.digest('hex'); };
export const sideHash = (tokens, drills) => hash(canonical({ tokens, drills }));

export function exportBackup(store, now = Date.now()) {
  const events = store.allEvents();
  const tokens = store.tokens.dump();
  const drills = store.drills.dump();
  const lines = [JSON.stringify({ muster_backup: 3, rules: RULES, at: now })];
  for (const e of events) lines.push(JSON.stringify({ e }));
  for (const t of tokens) lines.push(JSON.stringify({ token: t }));
  for (const d of drills) lines.push(JSON.stringify({ drill: d }));
  const trailer = { events: events.length, log_sha256: logHash(events), state_sha256: stateHash(store.S), side_sha256: sideHash(tokens, drills) };
  lines.push(JSON.stringify({ trailer }));
  return { text: lines.join('\n') + '\n', trailer };
}

export function parseBackup(text) {
  const out = { header: null, events: [], tokens: [], drills: [], trailer: null };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const o = JSON.parse(line);
    if (!o || typeof o !== 'object') throw new Error('a line is not an object');
    if (o.muster_backup) out.header = o;
    else if (o.e) out.events.push(o.e);
    else if (o.token) out.tokens.push(o.token);
    else if (o.drill) out.drills.push(o.drill);
    else if (o.trailer) out.trailer = o.trailer;
  }
  return out;
}

/* verify(text) -> {ok, reason?, events, log_sha256, state_sha256}. It never throws, whatever the file holds. */
export function verifyBackup(text) {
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
    let S;
    try { S = replay(b.events); } catch (err) { return { ok: false, reason: 'the log does not replay: ' + err.message }; }
    const sh = stateHash(S, b.header.rules);
    if (sh !== b.trailer.state_sha256) return { ok: false, reason: 'the replayed state does not match its hash' };
    return { ok: true, events: b.events.length, tickets: S.tickets.size, at: b.header.at, log_sha256: lh, state_sha256: sh, parsed: b };
  } catch (err) { return { ok: false, reason: 'the file could not be checked: ' + err.message }; }
}

/* restore(text, store): verify, then load into an EMPTY store as one unit: everything lands, or nothing does. */
export function restoreBackup(text, store) {
  const v = verifyBackup(text);
  if (!v.ok) return v;
  if (store.eventCount() !== 0) return { ok: false, reason: 'restore needs an empty database; this one already holds events' };
  try { store.restoreAll(v.parsed); } catch (err) { return { ok: false, reason: err.message }; }
  if (stateHash(store.S, v.parsed.header.rules) !== v.state_sha256) return { ok: false, reason: 'restored state differs from the backup' };
  const { parsed, ...rest } = v;
  return rest;
}
