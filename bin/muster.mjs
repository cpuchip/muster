#!/usr/bin/env node
/* muster: the operator's command.
 *
 *   muster serve                         run the board
 *   muster token mint <name> [--role seat|foreman|reporter|collector|viewer|call_feed] [--own] [--out <file>]
 *                                        print a new token, once; with --out, write it to a new file that only
 *                                        its owner can read, and print nothing; --own limits a seat token to
 *                                        the tickets its seat works, reviews or owns
 *   muster token revoke <name> | muster token list
 *   muster signin <name> [--page] [--https] [--station]
 *                                        a one-time sign-in link for the human; --page sends it to his phone;
 *                                        --https makes it a link to the HTTPS door
 *                                        through ntfy and prints nothing
 *   muster stats [--days N]              the numbers a trial is judged by, counted from the event log
 *   muster backup [dir]                  write a backup now
 *   muster verify <file> [--files <dir>] check a backup file is whole (no database needed); with --files, also
 *                                        that every attached file it names is in <dir> with the right bytes
 *   muster restore <file> --db <new.db> [--files <dir> | --without-files]
 *                                        rebuild a database from a backup, with its attached files
 *
 * Configuration: a JSON file named by MUSTER_CONFIG (or ./muster.config.json), overridden by MUSTER_DB,
 * MUSTER_BIND, MUSTER_PORT, MUSTER_PUBLIC_URL, MUSTER_CANVAS_URL and MUSTER_THEME_DIR. See README.md.
 */
import { statSync, readFileSync, existsSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { makeServer } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';
import { exportBackup, verifyBackup, restoreBackup } from '../src/backup.mjs';
import { parseHttpsDoor } from '../src/door.mjs';
import { makeNtfy } from '../src/notify.mjs';
import { statsOf } from '../src/stats.mjs';

function config() {
  const file = process.env.MUSTER_CONFIG || (existsSync('muster.config.json') ? 'muster.config.json' : null);
  const cfg = file ? JSON.parse(readFileSync(file, 'utf8')) : {};
  if (process.env.MUSTER_DB) cfg.db = process.env.MUSTER_DB;
  if (process.env.MUSTER_BIND) cfg.bind = process.env.MUSTER_BIND;
  if (process.env.MUSTER_PORT) cfg.port = Number(process.env.MUSTER_PORT);
  if (process.env.MUSTER_PUBLIC_URL) cfg.publicUrl = process.env.MUSTER_PUBLIC_URL;
  if (process.env.MUSTER_CANVAS_URL !== undefined) cfg.canvas_url = process.env.MUSTER_CANVAS_URL;
  if (process.env.MUSTER_THEME_DIR !== undefined) cfg.theme_dir = process.env.MUSTER_THEME_DIR;
  if (process.env.MUSTER_NAV_LINKS !== undefined) {
    try { cfg.nav_links = JSON.parse(process.env.MUSTER_NAV_LINKS); } catch { /* ignore invalid env JSON */ }
  }
  cfg.db = cfg.db || 'muster.db';
  return cfg;
}

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf('--' + name); return i >= 0 ? (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true) : null; };
const die = (msg) => { console.error('muster: ' + msg); process.exit(2); };
/* attached files are kept one per sha256 in a directory; a name that is not a sha256 is never read */
const fileReader = (dir) => (sha) => { if (!/^[0-9a-f]{64}$/.test(String(sha))) return null; const p = join(dir, sha); try { return statSync(p).isFile() ? { path: p } : null; } catch { return null; } };

async function main() {
  const [cmd, sub] = args;
  if (cmd === 'serve') {
    const cfg = config();
    const s = makeServer(cfg, { log: (m) => console.error(new Date().toISOString() + ' ' + m) });
    const a = await s.listen();
    console.error(`muster listening on ${a.addresses.map((x) => x.address + ':' + x.port).join(' and ')}${a.door ? ' and behind ' + a.door : ''} (db ${cfg.db})`);
    const stop = () => s.close().then(() => process.exit(0));
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
    return;
  }
  if (cmd === 'verify') {
    if (!sub) die('verify <file>');
    const dir = flag('files');
    const v = verifyBackup(readFileSync(sub, 'utf8'), dir && dir !== true ? { files: fileReader(dir) } : {});
    const { parsed, ...out } = v;
    console.log(JSON.stringify(out));
    process.exit(v.ok ? 0 : 1);
  }
  if (cmd === 'restore') {
    const db = flag('db');
    if (!sub || !db || db === true) die('restore <file> --db <new.db>');
    if (existsSync(db)) die(`${db} exists; restore writes a new database`);
    const text = readFileSync(sub, 'utf8'); // read first: a missing file must not leave an empty database behind
    let r = { ok: false, reason: 'restore did not run' };
    let store = null;
    try { store = openStore(db); const dir = flag('files'); r = restoreBackup(text, store, { files: dir && dir !== true ? fileReader(dir) : undefined, withoutFiles: !!flag('without-files') }); } catch (err) { r = { ok: false, reason: err.message }; } finally {
      if (store) store.close();
      if (!r.ok) for (const f of [db, db + '-wal', db + '-shm']) rmSync(f, { force: true }); // a failed restore leaves nothing behind
    }
    console.log(JSON.stringify(r));
    process.exit(r.ok ? 0 : 1);
  }
  const cfg = config();
  const store = openStore(cfg.db);
  try {
    if (cmd === 'token' && sub === 'mint') {
      const name = args[2]; if (!name || name.startsWith('--')) die('token mint <name> [--role seat|foreman|reporter|collector|viewer|call_feed|outward] [--out <file>]');
      const r = flag('role'); const role = r && r !== true ? r : 'seat';
      const out = flag('out');
      if (out === true) die('--out needs a file name');
      if (out && existsSync(out)) die(`${out} exists; a token is written to a new file`);
      const secret = store.tokens.mint(name, role, Date.now(), { scope: flag('own') ? 'own' : null });
      if (out) { writeFileSync(out, secret + String.fromCharCode(10), { mode: 0o600, flag: 'wx' }); console.error(`minted a ${role} token for ${name} into ${out}; nothing is printed`); }
      else { console.log(secret); console.error(`minted a ${role} token for ${name}; it is shown once`); }
    } else if (cmd === 'token' && sub === 'revoke') {
      console.log(JSON.stringify({ revoked: store.tokens.revoke(args[2] || die('token revoke <name>')) }));
    } else if (cmd === 'token' && sub === 'list') {
      for (const t of store.tokens.list()) console.log(`${t.name}\t${t.role}${t.scope === 'own' ? ' (own tickets only)' : ''}\t${t.revoked ? 'revoked' : 'active'}`);
    } else if (cmd === 'signin') {
      const name = sub || die('signin <name> [--page] [--https] [--station]');
      const door = flag('https') ? parseHttpsDoor(cfg) : null;
      if (flag('https') && !door) die('no httpsDoor in the configuration');
      const station = !!flag('station');
      const code = store.human.signinCode(name, Date.now(), undefined, { station });
      const link = `${((door && door.origin) || cfg.publicUrl || `http://${cfg.bind || '127.0.0.1'}:${cfg.port || 8150}`).replace(/\/+$/, '')}/signin?code=${code}`;
      if (flag('page')) {
        const page = makeNtfy(cfg.ntfy);
        if (!page) die('no ntfy in the configuration to page with');
        await page({ title: 'Your muster sign-in link', message: 'Open within 15 minutes. It works once.', priority: 4, tags: 'key', click: link });
        console.error(`a sign-in link for ${name} was sent to the phone; nothing is printed`);
      } else {
        console.log(link);
      }
    } else if (cmd === 'stats') {
      const d = Number(flag('days'));
      console.log(JSON.stringify(statsOf(store, Date.now() - (Number.isFinite(d) && d > 0 ? d : 7) * 24 * 60 * 60 * 1000), null, 1));
    } else if (cmd === 'backup') {
      const dir = sub || cfg.backupDir || die('backup <dir>');
      mkdirSync(dir, { recursive: true });
      const { text, trailer } = exportBackup(store);
      const file = join(dir, `muster-${new Date().toISOString().slice(0, 10)}.jsonl`);
      writeFileSync(file, text);
      console.log(JSON.stringify({ file, ...trailer }));
    } else {
      die('commands: serve | token mint|revoke|list | signin | stats | backup | verify | restore');
    }
  } finally {
    store.close();
  }
}

main().catch((e) => die(e.message));
