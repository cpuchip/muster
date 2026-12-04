import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeApp } from '../src/app.mjs';
import { sha256 } from '../src/store.mjs';
import { exportBackup } from '../src/backup.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const AGE = process.env.OFFSITE_AGE || 'age';
const haveAge = spawnSync(AGE, ['--version']).status === 0 && spawnSync(`${AGE}-keygen`, ['--version']).status === 0;
const skip = !haveAge && 'age is not installed';
const DAY = '2030-01-02';
const at = (d) => ({ OFFSITE_NOW: `${d}T06:10:00Z` });
const H = { name: 'boss', role: 'human' };

const probe = (args) => haveAge && spawnSync(`${AGE}-keygen`, [...args, '-o', join(mkdtempSync(join(tmpdir(), 'pq-')), 'k.txt')]).status === 0;
const havePq = probe(['-pq']);
// age 1.4 makes post-quantum keys by default, and ages before it refuse -pq=false; ask for classic keys only where the
// flag exists (threadchip on 1.4.0 saw 0 X25519 stanzas where 2 were expected, #19961)
const classic = probe(['-pq=false']) ? ['-pq=false'] : [];
const keygen = (file, pq = false) => { const k = spawnSync(`${AGE}-keygen`, [...(pq ? ['-pq'] : classic), '-o', file], { encoding: 'utf8' }); return /age1[0-9a-z]+/.exec(k.stderr + k.stdout)[0]; };

// a board whose record names three attached files, its copy as drill.sh leaves it, two keys, a far side and a board
async function rig({ pq = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'offsite-'));
  const backups = join(dir, 'backups'); const files = join(backups, 'files'); const far = join(dir, 'far');
  mkdirSync(files, { recursive: true }); mkdirSync(far);
  const t0 = Date.UTC(2030, 0, 2);
  const app = makeApp({ publicUrl: 'http://board.example', wakeSettleSeconds: 0 }, { now: () => t0, fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }), log: () => {} });
  app.store.human.signinCode(H.name, t0);
  assert.equal(app.api(H, 'POST', '/api/projects', { name: 'alpha', lead: null }).status, 200);
  const opened = app.api(H, 'POST', '/api/tickets', { title: 'a ticket with files', project: 'alpha' });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const id = opened.body.ticket.id;
  for (let i = 0; i < 3; i++) {
    const b = randomBytes(6000 + i * 10); const s = sha256(b);
    writeFileSync(join(files, s), b);
    assert.equal(app.attachUpload(H, id, { name: `f${i}.bin`, type: 'application/octet-stream', size: b.length, sha256: s }).status, 200);
  }
  const record = (d) => writeFileSync(join(backups, `muster-${d}.jsonl`), exportBackup(app.store, t0).text);
  record(DAY);
  const pub = keygen(join(dir, 'id.txt'), pq); const pub2 = keygen(join(dir, 'id2.txt'), pq);
  writeFileSync(join(dir, 'recipients.txt'), `${pub}\n${pub2}\n`);
  writeFileSync(join(dir, 'token'), 'mst_test\n');
  const drills = [];
  const server = createServer((req, res) => {
    let body = ''; req.on('data', (c) => (body += c));
    req.on('end', () => { drills.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body || 'null') }); res.end('{"ok":true}'); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const env = {
    ...process.env, MUSTER_BACKUPS: backups, OFFSITE_RECIPIENTS: join(dir, 'recipients.txt'), OFFSITE_IDENTITY: join(dir, 'id.txt'),
    OFFSITE_SSH: `node ${join(root, 'test', 'fixtures', 'fake-offsite.mjs')} ${far}`, OFFSITE_AGE: AGE, ...at(DAY),
    MUSTER_URL: `http://127.0.0.1:${server.address().port}`, OFFSITE_TOKEN_FILE: join(dir, 'token'),
  };
  const run = (extra = {}) => new Promise((ok) => {
    const p = spawn(process.execPath, [join(root, 'scripts', 'offsite.mjs')], { env: { ...env, ...extra } });
    let out = ''; let err = '';
    p.stdout.on('data', (b) => (out += b)); p.stderr.on('data', (b) => (err += b));
    p.on('close', (code) => ok({ code, out, err }));
  });
  const farFiles = () => (existsSync(join(far, 'files')) ? readdirSync(join(far, 'files')) : []);
  const last = () => drills.at(-1).body;
  const state = join(backups, 'offsite');
  const done = () => { server.close(); rmSync(dir, { recursive: true, force: true }); };
  return { dir, backups, files, far, state, drills, run, record, farFiles, last, done };
}

test('offsite: post-quantum keys (age -pq, 2026-12-04) send, count their stanzas and read back like classic ones', { skip: skip || (!havePq && 'this age has no -pq') }, async () => {
  const r = await rig({ pq: true });
  try {
    const a = await r.run();
    assert.equal(a.code, 0, a.err + a.out);
    for (const f of [...r.farFiles().map((n) => join(r.far, 'files', n)), join(r.far, `muster-${DAY}.tar.age`)]) {
      const head = readFileSync(f).subarray(0, 8192).toString('latin1');
      assert.equal(head.split('\n').filter((l) => l.startsWith('-> mlkem768x25519 ')).length, 2, 'each file opens with either PQ key');
    }
    const o = r.last().detail.offsite;
    assert.deepEqual([o.files, o.sent, o.recipients, o.readBack], [3, 3, 2, 3]);
    assert.equal(spawnSync(AGE, ['-d', '-i', join(r.dir, 'id2.txt'), '-o', join(r.dir, 'pq-2.tar'), join(r.far, `muster-${DAY}.tar.age`)]).status, 0);
  } finally { r.done(); }
});

test('offsite: a night sends each file once and the bundle, all to both keys, reads them back, and tells the board', { skip }, async () => {
  const r = await rig();
  try {
    const a = await r.run();
    assert.equal(a.code, 0, a.err);
    assert.equal(r.farFiles().length, 3);
    for (const f of [...r.farFiles().map((n) => join(r.far, 'files', n)), join(r.far, `muster-${DAY}.tar.age`)]) {
      const head = readFileSync(f).subarray(0, 400).toString('latin1');
      assert.ok(head.startsWith('age-encryption.org/v1\n'), 'only ciphertext leaves');
      assert.equal(head.split('\n').filter((l) => l.startsWith('-> X25519 ')).length, 2, 'each file opens with either key');
    }
    for (const n of readdirSync(r.files)) assert.ok(!r.farFiles().some((f) => f.includes(n)), 'no plaintext hash is a name there');
    const d = r.drills[0];
    assert.equal(d.url, '/api/drills'); assert.equal(d.auth, 'Bearer mst_test');
    assert.equal(d.body.pass, true); assert.equal(d.body.kind, 'restore'); assert.equal(d.body.every, 24);
    const o = d.body.detail.offsite;
    assert.deepEqual([o.files, o.sent, o.fresh, o.recipients, o.readBack, o.neverReadBack], [3, 3, true, 2, 3, 0]);
    assert.equal(d.body.detail.files.referenced, 3, 'the record names its three files and the replay found them');
    assert.equal(d.body.detail.files.checked, true);
    // the second key restores too, from what is on the far side alone
    const out = join(r.dir, 'by-key-2.tar');
    assert.equal(spawnSync(AGE, ['-d', '-i', join(r.dir, 'id2.txt'), '-o', out, join(r.far, `muster-${DAY}.tar.age`)]).status, 0);

    const b = await r.run();
    assert.equal(b.code, 0, b.err); assert.match(b.out, /already sent/); assert.equal(r.drills.length, 1);
  } finally { r.done(); }
});

test('offsite: a put whose answer is lost is known as ours on the next run, for a file and for the bundle', { skip }, async () => {
  const r = await rig();
  try {
    const a = await r.run({ FAKE_PUT_LOSE: 'files/*' });
    assert.equal(a.code, 1); assert.equal(r.last().pass, false);
    const b = await r.run({ FAKE_PUT_LOSE: `muster-${DAY}.tar.age` });
    assert.equal(b.code, 1); assert.equal(r.last().pass, false);
    const c = await r.run();
    assert.equal(c.code, 0, c.err); assert.equal(r.last().pass, true);
    assert.equal(r.farFiles().length, 3, 'nothing was sent twice'); assert.equal(r.last().detail.offsite.fresh, false);
  } finally { r.done(); }
});

test('offsite: a file damaged on the far side is found by reading it back, sent again, and the night fails', { skip }, async () => {
  const r = await rig();
  try {
    assert.equal((await r.run()).code, 0);
    r.record('2030-01-03');
    const f = join(r.far, 'files', r.farFiles()[0]);
    const b = readFileSync(f); b[b.length - 1] ^= 1; writeFileSync(f, b); // same size, and list still answers the old sha
    const a = await r.run(at('2030-01-03'));
    assert.equal(a.code, 1); assert.match(a.err, /1 attached file\(s\) were bad or gone on the far side/);
    assert.equal(r.last().pass, false); assert.equal(r.farFiles().length, 4, 'sent again under its new name');
    const again = await r.run(at('2030-01-03'));
    assert.match(again.out, /already sent/); assert.equal(r.last().pass, false, 'a rerun does not pass over it');
    r.record('2030-01-04');
    const next = await r.run(at('2030-01-04'));
    assert.equal(next.code, 0, next.err); assert.equal(r.last().pass, true);
  } finally { r.done(); }
});

test('offsite: with a small read budget, files are read back one a night in turn, and a bad one is found on its turn', { skip }, async () => {
  const r = await rig();
  try {
    const small = { OFFSITE_READ_MB: '0.001' };
    assert.equal((await r.run(small)).code, 0);
    assert.equal(r.last().detail.offsite.readBack, 1); assert.equal(r.last().detail.offsite.neverReadBack, 2);
    const names = r.farFiles();
    const proved = JSON.parse(readFileSync(join(r.state, 'map.json'), 'utf8'));
    const firstProved = Object.values(proved).find((m) => m.proved).name.slice(6);
    const target = names.find((n) => n !== firstProved);
    const f = join(r.far, 'files', target); const b = readFileSync(f); b[0] ^= 1; writeFileSync(f, b);
    let failedOn = null;
    for (const d of ['2030-01-03', '2030-01-04', '2030-01-05']) {
      r.record(d);
      const x = await r.run({ ...small, ...at(d) });
      if (x.code !== 0) { failedOn = d; assert.match(x.err, /bad or gone on the far side/); break; }
    }
    assert.ok(failedOn, 'the damaged file was read back on its turn within three nights');
  } finally { r.done(); }
});

test('offsite: a bundle that comes back changed, a forged bundle under tonight\'s name, and a key that cannot decrypt fail', { skip }, async () => {
  const r = await rig();
  try {
    const t = await r.run({ FAKE_TAMPER: `muster-${DAY}.tar.age` });
    assert.equal(t.code, 1); assert.match(t.err, /came back with other bytes/); assert.equal(r.last().pass, false);
    assert.ok(!existsSync(join(r.state, `sent-${DAY}`)), 'a failed night is not marked sent');
    const t2 = await r.run({ FAKE_TAMPER: `muster-${DAY}.tar.age` });
    assert.equal(t2.code, 1); assert.match(t2.err, /came back with other bytes/);
    const other = join(r.dir, 'other.txt'); keygen(other);
    const k = await r.run({ OFFSITE_IDENTITY: other });
    assert.equal(k.code, 1); assert.match(k.err, /does not decrypt/);
    assert.equal((await r.run()).code, 0, 'and with nothing wrong the night passes');
  } finally { r.done(); }
  const r2 = await rig();
  try {
    // anyone with the public keys can make a bundle that decrypts; one put under tonight's name first is not ours
    assert.equal((await r2.run()).code, 0);
    const forged = join(r2.dir, 'forged.tar'); writeFileSync(forged, 'not ours');
    spawnSync(AGE, ['-R', join(r2.dir, 'recipients.txt'), '-o', join(r2.far, 'muster-2030-01-03.tar.age'), forged]);
    r2.record('2030-01-03');
    const a = await r2.run(at('2030-01-03'));
    assert.equal(a.code, 1); assert.match(a.err, /this machine did not send it/); assert.equal(r2.last().pass, false);
  } finally { r2.done(); }
  const r3 = await rig();
  try { // with no map here yet, a forged newest bundle is not taken as the map either
    const forged = join(r3.dir, 'forged.tar'); writeFileSync(forged, 'not ours');
    spawnSync(AGE, ['-R', join(r3.dir, 'recipients.txt'), '-o', join(r3.far, `muster-${DAY}.tar.age`), forged]);
    const a = await r3.run();
    assert.equal(a.code, 1); assert.equal(r3.last().pass, false); assert.equal(r3.farFiles().length, 0);
  } finally { r3.done(); }
});

test('offsite: one key, a recipients file other than the pinned one, a refused put, a put not kept, a bad record, a torn map', { skip }, async () => {
  const r = await rig();
  try {
    const one = join(r.dir, 'one.txt'); writeFileSync(one, readFileSync(join(r.dir, 'recipients.txt'), 'utf8').split('\n')[0] + '\n');
    const a = await r.run({ OFFSITE_RECIPIENTS: one });
    assert.equal(a.code, 1); assert.match(a.err, /names 1 key/); assert.equal(r.last().pass, false);
    const p = await r.run({ OFFSITE_RECIPIENTS_SHA256: '0'.repeat(64) });
    assert.equal(p.code, 1); assert.match(p.err, /not the recipients file/);
    const f = await r.run({ FAKE_PUT_FAIL: 'files/*' });
    assert.equal(f.code, 1); assert.match(f.err, /put files\/[0-9a-f]{64}\.age failed \(rc 4\)/);
    rmSync(join(r.state, 'map.json'));
    const k = await r.run({ FAKE_PUT_DROP: 'files/*' });
    assert.equal(k.code, 1); assert.equal(r.last().pass, false);
    rmSync(join(r.state, `sent-${DAY}`)); // that night was reported failed and marked; this is a new attempt
    writeFileSync(join(r.state, 'map.json'), '{"torn');
    const torn = await r.run();
    assert.equal(torn.code, 1); assert.match(torn.err, /unexpected error/); assert.equal(r.last().pass, false, 'even a crash reaches the board');
  } finally { r.done(); }
  const r2 = await rig();
  try {
    const rec = join(r2.backups, `muster-${DAY}.jsonl`);
    writeFileSync(rec, readFileSync(rec, 'utf8').replace(/"events":(\d+)/, (m, n) => `"events":${+n + 1}`));
    const c = await r2.run();
    assert.equal(c.code, 1); assert.match(c.err, /does not replay/); assert.equal(r2.last().pass, false);
  } finally { r2.done(); }
});

test('offsite: a lost map is rebuilt from the newest bundle, so nothing is sent twice; a damaged local file is not sent', { skip }, async () => {
  const r = await rig();
  try {
    assert.equal((await r.run()).code, 0);
    rmSync(join(r.state, 'map.json'));
    r.record('2030-01-03');
    const a = await r.run(at('2030-01-03'));
    assert.equal(a.code, 0, a.err); assert.equal(r.last().detail.offsite.sent, 0); assert.equal(r.farFiles().length, 3);
  } finally { r.done(); }
  const r2 = await rig();
  try {
    const f = join(r2.files, readdirSync(r2.files)[0]); const b = readFileSync(f); b[0] ^= 1; writeFileSync(f, b);
    const a = await r2.run();
    assert.equal(a.code, 1); assert.match(a.err, /damaged here/); assert.equal(r2.farFiles().length, 0);
  } finally { r2.done(); }
});

test('offsite: a file gone or cut short on the far side is caught by the list the next night, before its read-back turn', { skip }, async () => {
  for (const harm of ['gone', 'cut']) {
    const r = await rig();
    try {
      const small = { OFFSITE_READ_MB: '0.001' };
      assert.equal((await r.run(small)).code, 0);
      const map = JSON.parse(readFileSync(join(r.state, 'map.json'), 'utf8'));
      const target = Object.values(map).find((m) => !m.proved).name; // its read-back turn is not tonight's
      const f = join(r.far, target);
      if (harm === 'gone') rmSync(f); else writeFileSync(f, readFileSync(f).subarray(0, 100));
      r.record('2030-01-03');
      const a = await r.run({ ...small, ...at('2030-01-03') });
      assert.equal(a.code, 1, `${harm}: ${a.err}`); assert.match(a.err, /bad or gone on the far side/);
      assert.equal(r.last().detail.trouble[0].was, harm === 'gone' ? 'gone' : 'changed');
    } finally { r.done(); }
  }
});

test('offsite: a forged newest bundle cannot rebuild a lost map that swaps files: each is read back and found wrong', { skip }, async () => {
  const r = await rig();
  try {
    assert.equal((await r.run()).code, 0);
    const map = JSON.parse(readFileSync(join(r.state, 'map.json'), 'utf8'));
    const [p1, p2] = Object.keys(map);
    const fake = join(r.dir, 'fake'); mkdirSync(fake);
    writeFileSync(join(fake, 'offsite-map.tsv'), `${map[p1].name}\t${p2}\n${map[p2].name}\t${p1}\n`); // the two names swapped
    spawnSync('tar', ['-cf', 'b.tar', 'offsite-map.tsv'], { cwd: fake });
    spawnSync(AGE, ['-R', join(r.dir, 'recipients.txt'), '-o', join(r.far, 'muster-2030-01-03.tar.age'), join(fake, 'b.tar')]);
    rmSync(join(r.state, 'map.json'));
    r.record('2030-01-04');
    const a = await r.run(at('2030-01-04'));
    assert.equal(a.code, 1, a.err); assert.match(a.err, /bad or gone on the far side/);
    assert.equal(r.last().detail.trouble.length, 2); assert.equal(r.last().pass, false);
  } finally { r.done(); }
});

test('offsite: OFFSITE_LIMIT_MBS holds the puts to that rate', { skip }, async () => {
  const r = await rig();
  try {
    const t0 = Date.now();
    const a = await r.run({ OFFSITE_LIMIT_MBS: '0.005' }); // about 5 KB a second, and the night sends about 20 KB
    const secs = (Date.now() - t0) / 1000;
    assert.equal(a.code, 0, a.err);
    const sentBytes = r.last().detail.offsite.sentBytes;
    assert.ok(sentBytes > 18000, `sent ${sentBytes}`);
    assert.ok(secs >= sentBytes / (0.005 * 1024 * 1024) * 0.8, `took ${secs} s for ${sentBytes} bytes`);
  } finally { r.done(); }
});

test('offsite: no copy today fails; outside the window and while another run holds the lock it does nothing', { skip }, async () => {
  const r = await rig();
  try {
    const w = await r.run({ OFFSITE_WINDOW: '06:15-06:45' });
    assert.equal(w.code, 0); assert.match(w.out, /outside/); assert.equal(r.drills.length, 0);
    mkdirSync(r.state, { recursive: true }); closeSync(openSync(join(r.state, 'lock'), 'w'));
    const l = await r.run();
    assert.equal(l.code, 0); assert.match(l.out, /holds the lock/); assert.equal(r.drills.length, 0);
    rmSync(join(r.state, 'lock'));
    const late = await r.run(at('2030-01-03'));
    assert.equal(late.code, 1); assert.match(late.err, /run drill\.sh first/); assert.equal(r.last().pass, false);
  } finally { r.done(); }
});
