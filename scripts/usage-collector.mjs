#!/usr/bin/env node
/* usage-collector.mjs: gather tokens per seat per day from each box and post them to the board.
 *
 * For this box and each remote one it runs scripts/usage-reduce.py, piped in on standard input so nothing is
 * installed anywhere (over ssh for a remote box), and posts each box that answered to POST /api/usage on its own,
 * with a collector token. A box that does not answer keeps its last numbers on the board, which says how old they
 * are. Only names, dates and numbers cross the wire: the reducer prints nothing else, and nothing it writes to its
 * error stream is kept here.
 *
 * Sessions are named first by the session ids the lanes record: USAGE_LANES names a lanes folder (.mind/sessions)
 * in a git checkout, and every session_id its files hold now or held in the last 20 days maps to that lane's seat;
 * an id a skipped seat's lane ever held stays that seat's. The ids go to each box ahead of the script on standard input.
 *
 *   USAGE_LOCAL=boxa USAGE_REMOTES=boxb=host-b,boxc=host-c USAGE_LANES=<.mind/sessions> \
 *     MUSTER_URL=http://board.example:8150 node scripts/usage-collector.mjs      gather and post
 *   ... --dry-run                                                                gather, print totals, post nothing
 *   ... --out <file>                                                             gather and write the posts to a new file
 *
 * USAGE_LOCAL names this box (leave it empty to skip it); USAGE_REMOTES lists box=ssh-host pairs; USAGE_PYTHON is
 * the local python (python3 by default); USAGE_SKIP names seats whose logs are not read (church by default; "none"
 * reads every seat, and an empty value is refused); USAGE_ROOT points this box's read at another folder of logs (for
 * tests). MUSTER_TOKEN_FILE names the token file (default ~/.muster/collector-token); the token is never printed.
 * USAGE_TEAMS names the house's teams file, lines of `- <team> (lead <seat>): <seat>, <seat>`; this box's numbers carry
 * the teams, so the board can count a seat toward its team's project. Other lines in it are not read.
 * Exit 0: every box read and posted. 3: some box was not read or not posted. 1 or 2: nothing was posted.
 */
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_POST } from '../src/usage.mjs';

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const die = (msg, code = 1) => { console.error('usage-collector: ' + msg); process.exit(code); };
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const SEAT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const reducer = readFileSync(fileURLToPath(new URL('./usage-reduce.py', import.meta.url)));
const skipRaw = process.env.USAGE_SKIP ?? 'church';
if (skipRaw !== 'none' && (!skipRaw || !skipRaw.split(',').every((s) => SEAT.test(s)))) die('USAGE_SKIP names seats, comma separated, or says none; an empty one is refused', 2);

/* session id -> seat, from the lanes: each lane file's session_id now, and every one it held in the last 20 days.
 * Only a session_id line in a lane file's frontmatter counts (between its opening --- and the next), now and in every
 * version git kept: the commits that changed a session_id line are found, and each lane file is read as it stood in
 * them. A session that a skipped seat's lane ever held is that seat's, whatever another lane says: the skip wins. */
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FRONT = 30; // a lane's frontmatter sits in its first lines
const frontIds = (text) => {
  const lines = String(text).split('\n');
  if (lines[0].trim() !== '---') return [];
  const ids = [];
  for (const l of lines.slice(1, FRONT)) { if (l.trim() === '---') break; const m = /^session_id:\s*(\S+)\s*$/.exec(l); if (m) ids.push(m[1]); }
  return ids;
};
function laneNames(dir, skip) {
  const map = {}, skipped = {};
  if (!dir) return map;
  if (!existsSync(dir)) die(`no lanes folder at ${dir}`, 2);
  const take = (id, lane) => {
    if (!ID.test(id) || !SEAT.test(lane)) return;
    if (skip.has(lane)) skipped[id] = lane; else map[id] = lane;
  };
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', maxBuffer: 64e6, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const prefix = git('rev-parse', '--show-prefix').trim();
    // the commits, oldest first, whose diffs add or remove a session_id line in this folder
    const commits = git('log', '--since=20.days', '--reverse', '-G', '^session_id:', '--format=%H', '--', '.').split('\n').filter((c) => /^[0-9a-f]{40}$/.test(c));
    for (const c of commits) {
      for (const path of git('show', '--name-only', '--format=', c, '--', '.').split('\n')) {
        // a lane file sits directly in the lanes folder: <prefix><seat>.md, nothing deeper, nothing else
        const rel = path.startsWith(prefix) ? path.slice(prefix.length) : '';
        if (!/^[A-Za-z0-9._-]+\.md$/.test(rel)) continue;
        let text;
        try { text = git('show', `${c}:${path}`); } catch { continue; } // removed in that commit
        for (const id of frontIds(text)) take(id, rel.slice(0, -3));
      }
    }
  } catch { /* not a git checkout: the files' own ids still count */ }
  for (const f of readdirSync(dir)) {
    if (!/^[A-Za-z0-9._-]+\.md$/.test(f)) continue;
    for (const id of frontIds(readFileSync(join(dir, f), 'utf8'))) take(id, basename(f, '.md'));
  }
  for (const [id, lane] of Object.entries(skipped)) map[id] = lane; // the skip wins
  return map;
}
const names = laneNames(process.env.USAGE_LANES || '', new Set(skipRaw === 'none' ? [] : skipRaw.split(',')));
// the ids go ahead of the script on standard input: a command line is too short for them
const script = Buffer.concat([Buffer.from(`__NAMES__ = '${Buffer.from(JSON.stringify(names)).toString('base64')}'\n`), reducer]);

function run(box, cmd, argv) {
  return new Promise((resolve) => {
    let p;
    try { p = spawn(cmd, argv, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }); } catch (e) { return resolve({ box, error: e.code || 'could not start' }); }
    let out = '';
    const timer = setTimeout(() => { p.kill(); }, 15 * 60000);
    p.stdout.on('data', (d) => { if (out.length < 8e6) out += d; });
    p.on('error', (e) => { clearTimeout(timer); resolve({ box, error: e.code || 'could not start' }); });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return resolve({ box, error: `exit ${code}` });
      try { resolve({ box, data: JSON.parse(out) }); } catch { resolve({ box, error: 'the reducer did not print one JSON object' }); }
    });
    p.stdin.on('error', () => {});
    p.stdin.end(script);
  });
}

/* the house's teams, from the lines shaped for them; nothing else in the file leaves the box */
function teamsOf(file) {
  if (!file) return null;
  if (!existsSync(file)) die(`no teams file at ${file}`, 2);
  const teams = [];
  for (const l of readFileSync(file, 'utf8').split('\n')) {
    const m = /^- ([A-Za-z0-9][A-Za-z0-9._-]{0,39}) \(lead ([A-Za-z0-9][A-Za-z0-9._-]{0,63})\): (.+)$/.exec(l.trim());
    if (!m) continue;
    // a skipped seat is never counted, so it does not travel as a team member either
    const members = m[3].split(',').map((x) => x.trim()).filter((x) => SEAT.test(x) && !skipSet.has(x));
    if (teams.length < 50) teams.push({ team: m[1], lead: skipSet.has(m[2]) ? null : m[2], members: members.slice(0, 100) });
  }
  return teams;
}
const skipSet = new Set(skipRaw === 'none' ? [] : skipRaw.split(','));
const teams = teamsOf(process.env.USAGE_TEAMS || '');

const rargs = (box) => ['-I', '-', '--box', box, '--skip', skipRaw];
const jobs = [];
const local = process.env.USAGE_LOCAL ?? '';
if (local) {
  if (!NAME.test(local)) die('USAGE_LOCAL is a short box name', 2);
  jobs.push(run(local, process.env.USAGE_PYTHON || 'python3', [...rargs(local), ...(process.env.USAGE_ROOT ? ['--root', process.env.USAGE_ROOT] : [])]));
}
for (const pair of (process.env.USAGE_REMOTES || '').split(',').map((s) => s.trim()).filter(Boolean)) {
  const [box, host] = pair.split('=');
  if (!NAME.test(box || '') || !/^[A-Za-z0-9][A-Za-z0-9._@-]{0,80}$/.test(host || '')) die(`USAGE_REMOTES takes box=host pairs: ${pair}`, 2);
  // every word sent to the remote shell is one of ours: a name, a fixed flag, or base64
  jobs.push(run(box, 'ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', host, 'python3', ...rargs(box)]));
}
if (!jobs.length) die('no boxes: set USAGE_LOCAL or USAGE_REMOTES', 2);
const results = await Promise.all(jobs);
const boxes = results.filter((r) => r.data).map((r) => (teams && r.box === local ? { ...r.data, teams } : r.data));
const failed = results.filter((r) => r.error);
const out1 = (b) => {
  const out = Object.values(b.labels).reduce((s, d) => s + Object.values(d).reduce((t, v) => t + v[1], 0), 0);
  const odd = [b.unreadable ? `${b.unreadable} unreadable line${b.unreadable === 1 ? '' : 's'}` : '', b.unreadableFiles ? `${b.unreadableFiles} unreadable log${b.unreadableFiles === 1 ? '' : 's'}` : '', b.orphans ? `${b.orphans} subagent${b.orphans === 1 ? '' : 's'} with no session` : ''].filter(Boolean).join(', ');
  return `${b.box}: ${b.files} logs in ${b.seconds} s, ${Object.keys(b.labels).length} seats, ${out} output tokens${Object.keys(b.skipped).length ? `, not read: ${Object.keys(b.skipped).join(', ')}` : ''}${odd ? `, ${odd}` : ''}`;
};
const line = [...boxes.map(out1), ...failed.map((r) => `${r.box}: not read (${r.error})`)].join('; ');
if (!boxes.length) die(line);

if (has('--dry-run')) { console.log(line); process.exit(failed.length ? 3 : 0); }
const outFile = val('--out');
if (outFile !== undefined) {
  if (!outFile || outFile.startsWith('--')) die('--out needs a file name', 2);
  writeFileSync(outFile, JSON.stringify(boxes.map((b) => ({ boxes: [b] }))), { flag: 'wx' });
  console.log(line + `; written to ${outFile}`);
  process.exit(failed.length ? 3 : 0);
}
const url = (process.env.MUSTER_URL || '').replace(/\/+$/, '');
if (!url) die('set MUSTER_URL', 2);
const tf = process.env.MUSTER_TOKEN_FILE || join(homedir(), '.muster', 'collector-token');
if (!existsSync(tf)) die(`cannot read the token file ${tf}`, 2);
const token = readFileSync(tf, 'utf8').trim();
// one box per post, so a box the board refuses never takes the others with it
const said = [];
let bad = failed.length > 0;
for (const b of boxes) {
  const body = JSON.stringify({ boxes: [b] });
  if (Buffer.byteLength(body) > MAX_POST) { said.push(`${b.box} not posted: ${Math.round(Buffer.byteLength(body) / 1024)} KB is over what the board takes`); bad = true; continue; }
  try {
    const res = await fetch(url + '/api/usage', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(30000) });
    const reply = await res.json().catch(() => ({}));
    if (!res.ok || !reply.ok) { said.push(`${b.box} refused (${res.status} ${reply.code || ''}): ${reply.message || ''}`); bad = true; }
    else if (reply.older && reply.older.length) said.push(`${b.box}: the board already held newer numbers`);
  } catch (err) {
    said.push(`${b.box}: the board did not answer (${err.name})`);
    bad = true;
  }
}
console.log(`${line}; posted${said.length ? ', ' + said.join('; ') : ''}`);
process.exitCode = bad ? 3 : 0; // not process.exit: on Windows that can abort while the post's socket is still closing
