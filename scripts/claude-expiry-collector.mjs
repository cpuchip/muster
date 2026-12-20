#!/usr/bin/env node
/* claude-expiry-collector.mjs: collect dates-only Claude sign-in status and post to muster POST /api/claude-auth.
 *
 * Two modes:
 *   Local box mode (runs on each box, no standing access to any secret):
 *     MUSTER_URL=http://board.example:8150 node scripts/claude-expiry-collector.mjs --local --box box-a
 *
 *   Central mode (reads claudeAuth.boxes from a muster config file and calls GET <helper>/status):
 *     MUSTER_URL=http://board.example:8150 node scripts/claude-expiry-collector.mjs --config /path/to/muster.config.json
 *
 * Options:
 *   --dry-run             print dates-only summary, post nothing
 *   --claude-bin <path>   override claude binary path in --local mode
 *   --config-dir <path>   override CLAUDE_CONFIG_DIR in --local mode (for testing)
 *
 * Env:
 *   MUSTER_URL            board base URL
 *   MUSTER_TOKEN_FILE     collector token file (default ~/.muster/collector-token)
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { BOX_RE, parseClaudeAuthConfig, readStrictTokenFile } from '../src/claude-auth.mjs';
import { readClaudeStatus } from './claude-renew-helper.mjs';

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const die = (msg, code = 1) => { console.error('claude-expiry-collector: ' + msg); process.exit(code); };

async function collectLocal() {
  const box = val('--box') || process.env.CLAUDE_AUTH_BOX || '';
  if (!BOX_RE.test(box)) die('--local requires --box <name> matching /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/', 2);
  const claudeBin = val('--claude-bin') || process.env.CLAUDE_RENEW_CLAUDE_BIN || undefined;
  const configDir = val('--config-dir') || process.env.CLAUDE_CONFIG_DIR || undefined;
  const st = await readClaudeStatus({
    claudeCmd: claudeBin ? [claudeBin] : null,
    configDir,
  });
  return [{ box, loggedIn: st.loggedIn, expiresAt: st.expiresAt, checkedAt: st.checkedAt }];
}

async function collectFromConfig(configPath) {
  if (!existsSync(configPath)) die(`config not found: ${configPath}`, 2);
  const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
  const parsed = parseClaudeAuthConfig(cfg);
  if (!parsed.boxes.size) die('no claudeAuth.boxes configured', 2);
  const out = [];
  for (const b of parsed.boxes.values()) {
    if (b.statusOnly || !b.url || !b.tokenFile) continue;
    if (b.collector && b.collector !== parsed.collector) continue;
    let tok;
    try {
      tok = readStrictTokenFile(b.tokenFile);
    } catch (err) {
      console.error(`claude-expiry-collector: skipping ${b.box}: ${err.message}`);
      continue;
    }
    try {
      const r = await fetch(b.url + '/status', {
        headers: { Authorization: 'Bearer ' + tok },
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.ok || typeof j.loggedIn !== 'boolean') {
        console.error(`claude-expiry-collector: skipping ${b.box}: helper returned ${r.status}`);
        continue;
      }
      out.push({
        box: b.box,
        loggedIn: j.loggedIn,
        expiresAt: Number.isFinite(j.expiresAt) ? j.expiresAt : null,
        checkedAt: Number.isFinite(j.checkedAt) ? j.checkedAt : Date.now(),
      });
    } catch (err) {
      console.error(`claude-expiry-collector: skipping ${b.box}: ${err.message}`);
    }
  }
  return out;
}

const isLocal = has('--local');
const cfgPath = val('--config');
if (!isLocal && !cfgPath) die('pass --local --box <name> or --config <muster.config.json>', 2);

const boxes = isLocal ? await collectLocal() : await collectFromConfig(cfgPath);
const summary = boxes.map((b) => `${b.box}:${b.loggedIn ? (b.expiresAt ? new Date(b.expiresAt).toISOString() : 'no-expiry') : 'logged-out'}`).join(', ');
if (has('--dry-run')) {
  console.log(`dry-run (${boxes.length}): ${summary}`);
  process.exit(0);
}
if (!boxes.length) die('no box status readings collected', 1);

const url = (process.env.MUSTER_URL || '').replace(/\/+$/, '');
if (!url) die('set MUSTER_URL', 2);
const tf = process.env.MUSTER_TOKEN_FILE || join(homedir(), '.muster', 'collector-token');
if (!existsSync(tf)) die(`cannot read token file ${tf}`, 2);
const token = readFileSync(tf, 'utf8').trim();

let res, body;
try {
  res = await fetch(url + '/api/claude-auth', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ boxes }),
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
  });
  body = await res.json().catch(() => ({}));
} catch (err) {
  die(`board did not answer: ${err.message}`);
}
if (!res.ok || !body.ok) die(`board refused status (${res.status} ${body.code || ''}): ${body.message || ''}`);
console.log(`posted ${boxes.length} reading(s): ${summary}`);
