/* backup.mjs: one artifact, the event log, with two fingerprints.
 *
 * A backup is JSON lines: a header, every event in order, the token hashes and drill records, and a trailer
 * holding a hash of the log and a hash of the state the log folds to. Restoring is replaying. verify() proves a
 * file is whole without touching a database, which is what a restore drill on another machine runs.
 */
import { createHash } from 'node:crypto';
import { replay } from './state.mjs';

const hash = (s) => createHash('sha256').update(s).digest('hex');

/* canonical JSON: keys sorted, Infinity spelled out, Maps as sorted entries. */
export function canonical(v) {
  if (v === Infinity) return '"inf"';
  if (v instanceof Map) return canonical([...v.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  }
  return JSON.stringify(v === undefined ? null : v);
}

export const stateHash = (S) => hash(canonical({ tickets: S.tickets, grants: S.grants }));
export const logHash = (events) => { const h = createHash('sha256'); for (const e of events) h.update(JSON.stringify(e) + '\n'); return h.digest('hex'); };

export function exportBackup(store, now = Date.now()) {
  const events = store.allEvents();
  const lines = [JSON.stringify({ muster_backup: 1, at: now })];
  for (const e of events) lines.push(JSON.stringify({ e }));
  for (const t of store.tokens.dump()) lines.push(JSON.stringify({ token: t }));
  for (const d of store.drills.dump()) lines.push(JSON.stringify({ drill: d }));
  const trailer = { events: events.length, log_sha256: logHash(events), state_sha256: stateHash(store.S) };
  lines.push(JSON.stringify({ trailer }));
  return { text: lines.join('\n') + '\n', trailer };
}

export function parseBackup(text) {
  const out = { header: null, events: [], tokens: [], drills: [], trailer: null };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const o = JSON.parse(line);
    if (o.muster_backup) out.header = o;
    else if (o.e) out.events.push(o.e);
    else if (o.token) out.tokens.push(o.token);
    else if (o.drill) out.drills.push(o.drill);
    else if (o.trailer) out.trailer = o.trailer;
  }
  return out;
}

/* verify(text, opts) -> {ok, reason?, events, log_sha256, state_sha256} */
export function verifyBackup(text, opts = {}) {
  let b;
  try { b = parseBackup(text); } catch (err) { return { ok: false, reason: 'not valid JSON lines: ' + err.message }; }
  if (!b.header || !b.trailer) return { ok: false, reason: 'missing header or trailer (a cut-off file?)' };
  if (b.events.length !== b.trailer.events) return { ok: false, reason: `trailer says ${b.trailer.events} events, file holds ${b.events.length}` };
  const lh = logHash(b.events);
  if (lh !== b.trailer.log_sha256) return { ok: false, reason: 'the event log does not match its hash' };
  let S;
  try { S = replay(b.events, opts); } catch (err) { return { ok: false, reason: 'the log does not replay: ' + err.message }; }
  const sh = stateHash(S);
  if (sh !== b.trailer.state_sha256) return { ok: false, reason: 'the replayed state does not match its hash' };
  return { ok: true, events: b.events.length, tickets: S.tickets.size, at: b.header.at, log_sha256: lh, state_sha256: sh, parsed: b };
}

/* restore(text, store): verify, then load into an EMPTY store. */
export function restoreBackup(text, store) {
  const v = verifyBackup(text, { leaseMs: store.S.leaseMs });
  if (!v.ok) return v;
  if (store.eventCount() !== 0) return { ok: false, reason: 'restore needs an empty database; this one already holds events' };
  store.appendRaw(v.parsed.events);
  store.tokens.load(v.parsed.tokens);
  store.drills.load(v.parsed.drills);
  if (stateHash(store.S) !== v.state_sha256) return { ok: false, reason: 'restored state differs from the backup' };
  const { parsed, ...rest } = v;
  return rest;
}
