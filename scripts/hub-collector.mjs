#!/usr/bin/env node
/* hub-collector.mjs: count who has been talking to whom on the chillacks hub and post the counts to the board.
 *
 * Runs on the hub's own box, once an hour. It reads the hub's archive, keeps only names, kinds, ids and times
 * (src/hub.mjs summarize), and posts one snapshot to POST /api/hub with a collector token. Message text is read
 * only because each archive line is JSON; it is dropped at once and never printed, written or sent.
 *
 *   MUSTER_URL=http://board.example:8150 node scripts/hub-collector.mjs          post the snapshot
 *   node scripts/hub-collector.mjs --dry-run                                     count, print totals, post nothing
 *   node scripts/hub-collector.mjs --out snapshot.json                           write the snapshot to a new file
 *
 * CHILLACKS_ARCHIVE names the archive (the hub's own default: ~/.stewards/chillacks/room.jsonl). MUSTER_TOKEN_FILE
 * names the token file (default ~/.muster/collector-token); the token is never printed.
 */
import { createReadStream, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { summarize } from '../src/hub.mjs';

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const die = (msg, code = 1) => { console.error('hub-collector: ' + msg); process.exit(code); };

const archive = process.env.CHILLACKS_ARCHIVE || join(homedir(), '.stewards', 'chillacks', 'room.jsonl');
if (!existsSync(archive)) die(`no archive at ${archive}`, 2);

async function* lines(path) {
  const rl = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let m;
    try { m = JSON.parse(line); } catch { yield null; continue; }
    // only what the graph reads leaves this function
    yield m && typeof m === 'object' && !Array.isArray(m) ? { id: m.id, from: m.from, to: m.to, channel: m.channel, kind: m.kind, ref: m.ref, ts: m.ts } : null;
  }
}

const recs = [];
for await (const r of lines(archive)) recs.push(r);
const snap = summarize(recs, Date.now());
const edges = snap.hours.reduce((s, h) => s + h.e.length, 0);
const line = `read ${snap.archive.lines} lines (last #${snap.archive.lastId}); ${snap.names.length} names, ${snap.hours.length} hours, ${edges} counts, ${snap.open.length} unanswered; left out ${JSON.stringify(snap.skipped)}`;

if (has('--dry-run')) { console.log(line); process.exit(0); }
const out = val('--out');
if (out !== undefined) {
  if (!out || out.startsWith('--')) die('--out needs a file name', 2);
  writeFileSync(out, JSON.stringify(snap), { flag: 'wx' });
  console.log(line + `; written to ${out}`);
  process.exit(0);
}

const body0 = JSON.stringify(snap);
// the board takes a request of up to 256 KB; a bigger snapshot is said here, where someone reads it
if (body0.length > 250 * 1024) die(`the snapshot is ${Math.round(body0.length / 1024)} KB, over what the board takes; nothing was posted`);
const url = (process.env.MUSTER_URL || '').replace(/\/+$/, '');
if (!url) die('set MUSTER_URL', 2);
const tf = process.env.MUSTER_TOKEN_FILE || join(homedir(), '.muster', 'collector-token');
if (!existsSync(tf)) die(`cannot read the token file ${tf}`, 2);
const token = readFileSync(tf, 'utf8').trim();
let res, body;
try {
  res = await fetch(url + '/api/hub', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body0, signal: AbortSignal.timeout(30000) });
  body = await res.json().catch(() => ({}));
} catch (err) {
  die(`the board did not answer: ${err.message}`);
}
if (!res.ok || !body.ok) die(`the board refused the snapshot (${res.status} ${body.code || ''}): ${body.message || ''}`);
console.log(line + `; posted, the board holds counts to ${new Date(body.at).toISOString()}`);
