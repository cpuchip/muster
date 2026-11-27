// A stand-in for the far side of scripts/offsite.mjs, for its tests, with the verbs and exit codes of the forced
// command it is written against: put never overwrites, checks the age header and a files/ name against its sha256, and
// records name, size and sha256 in a manifest; list answers from that manifest (it does not hash the files again, as
// the real one does not); get; prune keeps the 30 newest nightlies. argv: <root> <command>.
// Faults, by name or files/* for every attached file: FAKE_TAMPER flips a byte of what get returns, leaving the stored
// file as it was; FAKE_PUT_FAIL refuses a put with rc 4; FAKE_PUT_DROP answers a put as stored and keeps nothing;
// FAKE_PUT_LOSE stores it and then hangs up without an answer, as a dropped connection would.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const [root, cmd = ''] = process.argv.slice(2);
const [verb, name, extra] = cmd.split(' ');
const NIGHTLY = /^muster-\d{4}-\d\d-\d\d\.tar\.age$/;
const FILE = /^files\/[0-9a-f]{64}\.age$/;
const MANIFEST = join(root, '.manifest.jsonl');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const out = (s) => process.stdout.write(s);
const refuse = (rc, msg) => { process.stderr.write(`fake-offsite: ${msg}\n`); process.exit(rc); };
const hit = (v) => !!name && (v === name || (v === 'files/*' && name.startsWith('files/')));
const stored = () => [
  ...readdirSync(root).filter((f) => NIGHTLY.test(f)).sort(),
  ...(existsSync(join(root, 'files')) ? readdirSync(join(root, 'files')).map((f) => `files/${f}`).filter((f) => FILE.test(f)).sort() : []),
];
const manifest = () => {
  const m = new Map();
  if (existsSync(MANIFEST)) for (const l of readFileSync(MANIFEST, 'utf8').split('\n')) if (l) { const e = JSON.parse(l); m.set(e.name, e); }
  return m;
};

if (extra !== undefined) refuse(64, 'usage');
if (verb === 'put' && name) {
  if (!NIGHTLY.test(name) && !FILE.test(name)) refuse(64, `refused name ${name}`);
  const p = join(root, name);
  if (existsSync(p)) refuse(3, `exists ${name}`);
  const chunks = [];
  process.stdin.on('data', (b) => chunks.push(b));
  process.stdin.on('end', () => {
    if (hit(process.env.FAKE_PUT_FAIL)) refuse(4, 'would pass the cap');
    const b = Buffer.concat(chunks);
    if (!b.subarray(0, 22).equals(Buffer.from('age-encryption.org/v1\n'))) refuse(5, 'not age');
    if (FILE.test(name) && name.slice(6, -4) !== sha(b)) refuse(5, 'name is not the sha256');
    const answer = JSON.stringify({ ok: true, name, size: b.length, sha256: sha(b) }) + '\n';
    if (hit(process.env.FAKE_PUT_DROP)) { out(answer); return; }
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, b);
    appendFileSync(MANIFEST, JSON.stringify({ name, size: b.length, sha256: sha(b) }) + '\n');
    if (hit(process.env.FAKE_PUT_LOSE)) process.exit(255);
    out(answer);
  });
} else if (verb === 'list' && !name) {
  const m = manifest();
  for (const n of stored()) { const size = statSync(join(root, n)).size; const e = m.get(n); out(JSON.stringify({ name: n, size, sha256: e && e.size === size ? e.sha256 : null }) + '\n'); }
} else if (verb === 'get' && name) {
  if (!NIGHTLY.test(name) && !FILE.test(name)) refuse(64, `refused name ${name}`);
  if (!existsSync(join(root, name))) refuse(2, `no such file ${name}`);
  const b = Buffer.from(readFileSync(join(root, name)));
  if (hit(process.env.FAKE_TAMPER)) b[b.length - 1] ^= 1;
  process.stdout.write(b);
} else if (verb === 'prune' && !name) {
  const nightlies = stored().filter((n) => NIGHTLY.test(n)).sort().reverse();
  for (const n of nightlies.slice(30)) rmSync(join(root, n));
  out(JSON.stringify({ ok: true, kept: Math.min(30, nightlies.length), pruned: Math.max(0, nightlies.length - 30) }) + '\n');
} else refuse(64, 'usage: put <name> | get <name> | list | prune');
