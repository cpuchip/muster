#!/usr/bin/env node
// offsite.mjs: send this machine's verified copy of the board off site, encrypted, and prove it can be restored.
//
// Run it after scripts/drill.sh has passed today, on the machine that keeps that copy. Every path is given in full:
//
//   MUSTER_BACKUPS=/data/muster-backups OFFSITE_RECIPIENTS=/home/me/.muster/offsite-recipients.txt
//   OFFSITE_IDENTITY=/home/me/.muster/offsite-age.key OFFSITE_SSH='ssh -i /home/me/.ssh/offsite -o IdentitiesOnly=yes
//   -o BatchMode=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=4 user@host'
//   MUSTER_URL=http://board.example:8150 OFFSITE_TOKEN_FILE=/home/me/.muster/offsite-token node scripts/offsite.mjs
//
// The far side is a forced command that only stores: put <name> (stdin, never overwrites; answers with the sha256 it
// received), list (name, size, and the sha256 it recorded at put time), get <name>, and prune (keeps the 30 newest
// nightlies). Every file leaves encrypted with age to each public key in OFFSITE_RECIPIENTS (at least
// OFFSITE_MIN_RECIPIENTS, default 2, so that a second machine can restore it; OFFSITE_RECIPIENTS_SHA256 pins the file),
// and the header of every file sent is read to be sure it names all of them. Attached files go once each, named
// files/<sha256 of the ciphertext>.age; the map from those names to the board's own names (the sha256 of the plain bytes)
// rides inside each night's encrypted bundle, muster-<day>.tar.age, beside that day's record, so the far side holds no
// plaintext hash.
//
// The proof does not take the far side's word. Tonight's bundle is fetched back, decrypted with OFFSITE_IDENTITY, its
// record compared with the one sent and replayed (muster verify). Attached files are fetched back, decrypted and hashed
// to their names in turn, OFFSITE_READ_MB a night (default 300), files never proved first, so every file is read back
// within a few nights of being sent and again on each turn after. A file that comes back wrong, or that the far side no
// longer lists as sent, is sent again under its new name and the night is reported failed. The board is told the result
// with this copy's reporter token, as any other copy's drill; a run that ends any other way is reported failed too.
//
// OFFSITE_LIMIT_MBS caps how fast a put sends (the far side may ask for it), and each call is stopped at a deadline
// of 2 minutes plus its size at OFFSITE_RATE_MBS (default 1 MB/s, never above the cap), so a hung session fails the
// night instead of holding it. OFFSITE_WINDOW (HH:MM-HH:MM UTC, optional): outside it the run does nothing, so a job can fire twice a night (once
// before and once after a clock change) and send once. A night already sent is not sent again. Names in OFFSITE_SSH are
// split on spaces, so keep its paths free of them. The token never appears on a command line.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, createWriteStream, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { Transform } from 'node:stream';
import { fileURLToPath } from 'node:url';

const here = dirname(dirname(fileURLToPath(import.meta.url)));
const env = process.env;
const SHA = /^[0-9a-f]{64}$/;
const MB = 1024 * 1024;

class Stop extends Error {}
const sha256File = (p) => new Promise((ok, no) => {
  const h = createHash('sha256');
  createReadStream(p).on('data', (b) => h.update(b)).on('end', () => ok(h.digest('hex'))).on('error', no);
});
const writeAtomic = (p, text) => { writeFileSync(p + '.tmp', text); renameSync(p + '.tmp', p); };

// a stream that passes at most bps bytes a second, for a far side whose disk a fast copy has hung before
function throttle(bps) {
  const start = Date.now(); let n = 0;
  return new Transform({ transform(chunk, _e, cb) {
    n += chunk.length;
    setTimeout(() => cb(null, chunk), Math.max(0, (n / bps) * 1000 - (Date.now() - start)));
  } });
}

// run a program, never through a shell; stdin from a file (at most limitBps when given) and stdout to a file when
// named; killed at the deadline
function run(cmd, args, { stdinFile, stdoutFile, cwd, timeoutMs = 120000, limitBps = 0 } = {}) {
  return new Promise((ok) => {
    const p = spawn(cmd, args, { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = []; const err = [];
    const sink = stdoutFile ? createWriteStream(stdoutFile) : null;
    const sunk = sink ? new Promise((r) => sink.on('close', r)) : Promise.resolve();
    if (sink) p.stdout.pipe(sink); else p.stdout.on('data', (b) => out.push(b));
    p.stderr.on('data', (b) => err.push(b));
    p.stdin.on('error', () => {}); // the far side may refuse and hang up before all of stdin is read
    if (stdinFile && limitBps) createReadStream(stdinFile).pipe(throttle(limitBps)).pipe(p.stdin);
    else if (stdinFile) createReadStream(stdinFile).pipe(p.stdin); else p.stdin.end();
    let settled = false; let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; p.kill(); }, timeoutMs);
    p.on('error', (e) => { if (!settled) { settled = true; clearTimeout(timer); ok({ code: 127, out: Buffer.alloc(0), err: String(e) }); } });
    p.on('close', async (code) => {
      clearTimeout(timer); await sunk;
      if (!settled) {
        settled = true;
        ok({ code: timedOut ? 124 : code, out: Buffer.concat(out), err: (timedOut ? `no answer in ${Math.round(timeoutMs / 1000)} s; stopped. ` : '') + Buffer.concat(err).toString('utf8').trim() });
      }
    });
  });
}

// how many recipients an age file's header names
function stanzas(file) {
  const fd = openSync(file, 'r'); const b = Buffer.alloc(8192);
  const n = readSync(fd, b, 0, b.length, 0); closeSync(fd);
  const head = b.subarray(0, n).toString('latin1');
  const end = head.indexOf('\n---');
  // classic X25519 keys and age's post-quantum ones (age -pq, mlkem768x25519; moved to on 2026-12-04, Michael's yes to
  // the PQ audit); two PQ stanzas take about 3 KB of the 8 KB read
  return (end < 0 ? '' : head.slice(0, end)).split('\n').filter((l) => l.startsWith('-> X25519 ') || l.startsWith('-> mlkem768x25519 ')).length;
}

async function main() {
  const need = (k) => { if (!env[k]) throw new Stop(`set ${k}`); return env[k]; };
  const backups = need('MUSTER_BACKUPS');
  const recipients = need('OFFSITE_RECIPIENTS');
  const identity = need('OFFSITE_IDENTITY');
  const sshArgv = need('OFFSITE_SSH').split(' ').filter(Boolean);
  const age = env.OFFSITE_AGE || 'age';
  const tar = env.OFFSITE_TAR || 'tar';
  const every = Number(env.OFFSITE_EVERY_HOURS || 24);
  const readBudget = Number(env.OFFSITE_READ_MB || 300) * MB;
  const limit = Number(env.OFFSITE_LIMIT_MBS || 0) * MB; // the most a put may send a second; 0 for no limit
  // the slowest transfer allowed, for each call's deadline: never faster than the limit puts on uploads
  const rate = Math.min(Number(env.OFFSITE_RATE_MBS || 1) * MB, limit || Infinity);
  const minRecipients = Number(env.OFFSITE_MIN_RECIPIENTS || 2);
  const now = env.OFFSITE_NOW ? new Date(env.OFFSITE_NOW) : new Date(); // tests only
  const day = now.toISOString().slice(0, 10);
  const deadline = (bytes) => 120000 + Math.ceil((bytes / rate) * 1000);

  if (env.OFFSITE_WINDOW) {
    const m = /^(\d\d):(\d\d)-(\d\d):(\d\d)$/.exec(env.OFFSITE_WINDOW);
    if (!m) throw new Stop('OFFSITE_WINDOW is HH:MM-HH:MM in UTC');
    const t = now.getUTCHours() * 60 + now.getUTCMinutes();
    if (t < +m[1] * 60 + +m[2] || t > +m[3] * 60 + +m[4]) return { quiet: `outside ${env.OFFSITE_WINDOW} UTC, nothing to do` };
  }
  const state = join(backups, 'offsite'); mkdirSync(state, { recursive: true });
  const done = join(state, `sent-${day}`);
  if (existsSync(done)) return { quiet: `${day} was already sent` };

  // one run at a time; a lock older than six hours is from a run that died
  const lock = join(state, 'lock');
  if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs > 6 * 3600000) rmSync(lock, { force: true });
  try { closeSync(openSync(lock, 'wx')); } catch { return { quiet: 'another run holds the lock' }; }
  try { return await night(); } finally { rmSync(lock, { force: true }); }

  async function night() {
    const recText = readFileSync(recipients, 'utf8');
    if (env.OFFSITE_RECIPIENTS_SHA256 && createHash('sha256').update(recText).digest('hex') !== env.OFFSITE_RECIPIENTS_SHA256) {
      throw new Stop(`${recipients} is not the recipients file this job was set up with`);
    }
    const R = recText.split(/\r?\n/).filter((l) => /^age1[0-9a-z]+$/.test(l.trim())).length;
    if (R < minRecipients) throw new Stop(`${recipients} names ${R} key(s); at least ${minRecipients} are needed so another machine can restore`);
    const encrypt = async (src, out) => {
      const e = await run(age, ['-R', recipients, '-o', out, src], { timeoutMs: deadline(statSync(src).size) });
      if (e.code !== 0) throw new Stop(`age could not encrypt ${src}: ${e.err}`);
      const n = stanzas(out);
      if (n !== R) throw new Stop(`${out} names ${n} recipient(s), not ${R}`);
    };
    const decrypt = (src, out) => run(age, ['-d', '-i', identity, '-o', out, src], { timeoutMs: deadline(statSync(src).size) });

    const record = join(backups, `muster-${day}.jsonl`);
    if (!existsSync(record)) throw new Stop(`no copy for ${day} in ${backups}: run drill.sh first`);
    const work = join(state, 'work'); rmSync(work, { recursive: true, force: true }); mkdirSync(work, { recursive: true });
    const remote = (cmd, opts = {}) => run(sshArgv[0], [...sshArgv.slice(1), cmd], opts);
    const listFar = async () => {
      const r = await remote('list');
      if (r.code !== 0) throw new Stop(`list failed (rc ${r.code}): ${r.err}`);
      const far = new Map();
      for (const line of r.out.toString('utf8').split('\n')) if (line.trim()) { const e = JSON.parse(line); far.set(e.name, e); }
      return far;
    };
    const put = async (name, file) => {
      const r = await remote(`put ${name}`, { stdinFile: file, timeoutMs: deadline(statSync(file).size), limitBps: limit });
      let got = null; try { got = JSON.parse(r.out.toString('utf8').trim().split('\n').pop() || 'null'); } catch { got = null; }
      return { code: r.code, err: r.err, got };
    };
    const get = (name, out, size) => remote(`get ${name}`, { stdoutFile: out, timeoutMs: deadline(size || 0) });
    let far = await listFar();

    // the map: board name (plain sha256) -> {name, sha256, size, proved}. Written before each put, so a put whose
    // answer was lost is known as ours next time; rebuilt from the newest bundle on the far side when it is gone.
    const mapFile = join(state, 'map.json');
    let map = {};
    if (existsSync(mapFile)) map = JSON.parse(readFileSync(mapFile, 'utf8'));
    else {
      const newest = [...far.keys()].filter((n) => /^muster-\d{4}-\d\d-\d\d\.tar\.age$/.test(n)).sort().pop();
      if (newest) {
        const f = join(work, 'newest.age'); const t = join(work, 'newest.tar'); const d = join(work, 'newest');
        const g = await get(newest, f, far.get(newest).size);
        if (g.code !== 0 || (await decrypt(f, t)).code !== 0) throw new Stop(`map.json is gone and ${newest} cannot be read back to rebuild it`);
        mkdirSync(d); if ((await run(tar, ['-xf', join('..', 'newest.tar')], { cwd: d })).code !== 0) throw new Stop(`${newest} does not unpack`);
        for (const line of readFileSync(join(d, 'offsite-map.tsv'), 'utf8').split('\n').filter(Boolean)) {
          const [name, p] = line.split('\t');
          if (far.has(name)) map[p] = { name, sha256: far.get(name).sha256, size: far.get(name).size, proved: null };
        }
      }
      writeAtomic(mapFile, JSON.stringify(map, null, 1));
    }
    const saveMap = () => writeAtomic(mapFile, JSON.stringify(map, null, 1));

    // 1. the attached files this machine holds, each sent once
    const filesDir = join(backups, 'files');
    const plain = existsSync(filesDir) ? readdirSync(filesDir).filter((f) => SHA.test(f)).sort() : [];
    const trouble = [];
    let sent = 0, sentBytes = 0;
    const send = async (p) => {
      if ((await sha256File(join(filesDir, p))) !== p) throw new Stop(`attached file ${p.slice(0, 12)} is damaged here; drill.sh fetches it again`);
      const enc = join(work, `${p}.age`);
      await encrypt(join(filesDir, p), enc);
      const c = await sha256File(enc);
      const name = `files/${c}.age`;
      map[p] = { name, sha256: c, size: statSync(enc).size, proved: null, pending: true }; saveMap();
      const r = await put(name, enc);
      if (r.code !== 0 || r.got?.sha256 !== c) throw new Stop(`put ${name} failed (rc ${r.code}): ${r.err || JSON.stringify(r.got)}`);
      delete map[p].pending; saveMap();
      sent++; sentBytes += map[p].size; rmSync(enc, { force: true });
    };
    for (const p of plain) {
      const m = map[p];
      const f = m ? far.get(m.name) : null;
      if (m && f && f.sha256 === m.sha256 && f.size === m.size) { if (m.pending) { delete m.pending; saveMap(); } continue; }
      if (m && !m.pending) trouble.push({ file: m.name.slice(6, 18), was: f ? 'changed' : 'gone' }); // the far side never overwrites or deletes
      await send(p);
    }

    // 2. tonight's bundle: the record and the map, in one encrypted tar, kept here until it is proved
    const bundleName = `muster-${day}.tar.age`;
    const bundle = join(state, bundleName);
    const sentFile = join(state, `bundle-${day}.json`);
    let mine = existsSync(sentFile) ? JSON.parse(readFileSync(sentFile, 'utf8')) : null;
    if (!mine || !existsSync(bundle)) {
      const bundleDir = join(work, 'bundle'); mkdirSync(bundleDir);
      copyFileSync(record, join(bundleDir, `muster-${day}.jsonl`));
      writeFileSync(join(bundleDir, 'offsite-map.tsv'), plain.map((p) => `${map[p].name}\t${p}\n`).join(''));
      const t = await run(tar, ['-cf', 'bundle.tar', `muster-${day}.jsonl`, 'offsite-map.tsv'], { cwd: bundleDir });
      if (t.code !== 0) throw new Stop(`tar failed: ${t.err}`);
      if (!mine) {
        await encrypt(join(bundleDir, 'bundle.tar'), bundle);
        mine = { bundle: await sha256File(bundle), record: await sha256File(record), files: plain.length };
        writeAtomic(sentFile, JSON.stringify(mine) + '\n'); // before the put: a put whose answer is lost is still ours
      }
    }
    let fresh = false;
    if (far.get(bundleName)?.sha256 !== mine.bundle) {
      if (far.has(bundleName)) throw new Stop(`${bundleName} is already on the far side, and this machine did not send it`);
      if (!existsSync(bundle)) throw new Stop(`${bundleName} was never sent and its encrypted copy here is gone`);
      const bp = await put(bundleName, bundle);
      if (bp.code === 3) throw new Stop(`${bundleName} is already on the far side, and this machine did not send it`);
      if (bp.code !== 0 || bp.got?.sha256 !== mine.bundle) throw new Stop(`put ${bundleName} failed (rc ${bp.code}): ${bp.err || JSON.stringify(bp.got)}`);
      fresh = true;
    }
    const pr = await remote('prune');
    if (pr.code !== 0) throw new Stop(`prune failed (rc ${pr.code}): ${pr.err}`);

    // 3. prove tonight's bundle: back from the far side, decrypted, its record the one sent and whole
    far = await listFar();
    const back = join(work, `back-${bundleName}`);
    const g = await get(bundleName, back, far.get(bundleName)?.size);
    if (g.code !== 0) throw new Stop(`get ${bundleName} failed (rc ${g.code}): ${g.err}`);
    if ((await sha256File(back)) !== mine.bundle) throw new Stop(`${bundleName} came back with other bytes than were sent`);
    const backTar = join(work, 'back.tar');
    const d = await decrypt(back, backTar);
    if (d.code !== 0) throw new Stop(`${bundleName} does not decrypt with this machine's key: ${d.err}`);
    const outDir = join(work, 'restored'); mkdirSync(outDir);
    if ((await run(tar, ['-xf', join('..', 'back.tar')], { cwd: outDir })).code !== 0) throw new Stop('the bundle does not unpack');
    const restored = join(outDir, `muster-${day}.jsonl`);
    if (!existsSync(restored) || (await sha256File(restored)) !== mine.record) throw new Stop('the record that came back differs from the one sent');
    const backMap = new Map(readFileSync(join(outDir, 'offsite-map.tsv'), 'utf8').split('\n').filter(Boolean).map((l) => l.split('\t').reverse()));
    const unnamed = plain.filter((p) => backMap.get(p) !== map[p].name);
    if (fresh && unnamed.length) throw new Stop(`the bundle's map does not name ${unnamed.length} attached file(s) as sent`);
    const v = await run(process.execPath, ['--disable-warning=ExperimentalWarning', join(here, 'bin', 'muster.mjs'), 'verify', restored, '--files', filesDir], { timeoutMs: 600000 });
    let verified = null; try { verified = JSON.parse(v.out.toString('utf8').trim()); } catch { verified = null; }
    if (v.code !== 0) throw new Stop(`the record that came back does not replay: ${v.err || v.out}`);
    rmSync(bundle, { force: true });

    // 4. attached files back from the far side in turn: never proved first, then the longest since; by ciphertext name,
    // so the order tells the far side nothing about the plain files
    const turn = plain.filter((p) => map[p] && !map[p].pending)
      .sort((a, b) => (map[a].proved || '').localeCompare(map[b].proved || '') || map[a].name.localeCompare(map[b].name));
    let readBytes = 0; const proved = [];
    for (const p of turn) {
      if (proved.length && readBytes + map[p].size > readBudget) break;
      const m = map[p]; const ef = join(work, 'spot.age'); const pf = join(work, 'spot');
      const sg = await get(m.name, ef, m.size);
      readBytes += m.size;
      const ok = sg.code === 0 && (await sha256File(ef)) === m.sha256 && (await decrypt(ef, pf)).code === 0 && (await sha256File(pf)) === p;
      rmSync(ef, { force: true }); rmSync(pf, { force: true });
      if (ok) { m.proved = now.toISOString(); proved.push(m.name.slice(6, 18)); saveMap(); continue; }
      trouble.push({ file: m.name.slice(6, 18), was: sg.code === 0 ? 'unreadable' : `get rc ${sg.code}` });
      await send(p); // under a new name; the bad copy stays, since the far side never deletes
    }

    const never = plain.filter((p) => !map[p]?.proved).length;
    const oldest = plain.map((p) => map[p]?.proved).filter(Boolean).sort()[0] || null;
    const detail = { ...(verified || {}), offsite: { files: plain.length, sent, sentBytes, fresh, bundle: mine.bundle.slice(0, 16), recipients: R,
      readBack: proved.length, readBytes, neverReadBack: never, oldestReadBack: oldest } };
    writeFileSync(done, new Date().toISOString() + (trouble.length ? ' failed\n' : '\n')); // one report a night, not passed over by a rerun
    rmSync(work, { recursive: true, force: true });
    if (trouble.length) return { pass: false, detail: { ...detail, error: `${trouble.length} attached file(s) were bad or gone on the far side; each was sent again`, trouble: trouble.slice(0, 5) } };
    return { pass: true, detail, line: `offsite ok: ${bundleName}, ${plain.length} attached files (${sent} sent tonight, ${proved.length} read back, ${never} not yet read back)` };
  }
}

async function report(pass, detail) {
  if (!env.MUSTER_URL || !env.OFFSITE_TOKEN_FILE) return;
  try {
    const token = readFileSync(env.OFFSITE_TOKEN_FILE, 'utf8').trim();
    const r = await fetch(`${env.MUSTER_URL}/api/drills`, { method: 'POST', signal: AbortSignal.timeout(20000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'restore', pass, every: Number(env.OFFSITE_EVERY_HOURS || 24), detail }) });
    if (!r.ok) console.error(`offsite: the board answered ${r.status}`);
  } catch (e) { console.error(`offsite: could not report to the board (${e.message})`); }
}

// every way a run can end, other than doing nothing on purpose, reaches the board
main().then(async (r) => {
  if (r.quiet) { console.log(`offsite: ${r.quiet}`); process.exit(0); }
  await report(r.pass, r.detail);
  if (r.pass) { console.log(r.line); process.exit(0); }
  console.error(`offsite: ${r.detail.error}`); process.exit(1);
}, async (e) => {
  const msg = e instanceof Stop ? e.message : `stopped by an unexpected error: ${e.stack || e}`;
  await report(false, { error: msg.slice(0, 500) });
  console.error(`offsite: ${msg}`); process.exit(1);
});
