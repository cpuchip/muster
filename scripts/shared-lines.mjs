#!/usr/bin/env node
/* shared-lines.mjs: fixed-beat outward sender for linked boards (contract v1).
 *
 * Reads GET <boardUrl>/api/outward using an outward-only token, runs every text field of every line
 * through the configured local gate commands (exit code only; never prints stdout/stderr or words),
 * drops any line that fails (recording a house note via gate-failed without the word when configured),
 * and PUTs the exact same contract payload to ONE fixed targetUrl every 3 hours at the same minute
 * (even when nothing changed). Use --dry-run to print what WOULD go out and send nothing.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isAllowedUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const u = new URL(raw.trim());
    if (u.username || u.password) return false;
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:') return LOOPBACK_HOSTS.has(u.hostname.toLowerCase());
    return false;
  } catch {
    return false;
  }
}

export function readTokenFile(filePath, envName) {
  if (filePath) {
    const raw = readFileSync(filePath, 'utf8').trim();
    if (!raw) throw new Error(`token file is empty: ${filePath}`);
    const first = raw.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
    if (!first) throw new Error(`no token found in ${filePath}`);
    return first;
  }
  if (envName && process.env[envName] && process.env[envName].trim()) {
    return process.env[envName].trim();
  }
  throw new Error('tokenFile is required');
}

export function loadSenderConfig(configPath) {
  const abs = resolve(configPath);
  const baseDir = dirname(abs);
  const raw = JSON.parse(readFileSync(abs, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('config must be a JSON object');
  if (!isAllowedUrl(raw.boardUrl)) throw new Error('boardUrl must be an https or loopback http URL');
  if (!isAllowedUrl(raw.targetUrl)) throw new Error('targetUrl must be one fixed https or loopback http URL');
  const resolveFile = (p) => (typeof p === 'string' && p.trim() ? resolve(baseDir, p.trim()) : '');
  const boardToken = readTokenFile(resolveFile(raw.boardTokenFile), raw.boardTokenEnv);
  const targetToken = raw.targetTokenFile || raw.targetTokenEnv
    ? readTokenFile(resolveFile(raw.targetTokenFile), raw.targetTokenEnv)
    : '';
  const gateFailToken = raw.gateFailTokenFile || raw.gateFailTokenEnv
    ? readTokenFile(resolveFile(raw.gateFailTokenFile), raw.gateFailTokenEnv)
    : '';
  const gateCommands = Array.isArray(raw.gateCommands) ? raw.gateCommands : [];
  for (let i = 0; i < gateCommands.length; i++) {
    const cmd = gateCommands[i];
    if (!Array.isArray(cmd) || cmd.length < 1 || !cmd.every((a) => typeof a === 'string' && a.length > 0)) {
      throw new Error(`gateCommands[${i}] must be a non-empty array of strings`);
    }
  }
  const intervalHours = Number.isInteger(raw.intervalHours) && raw.intervalHours >= 1 && raw.intervalHours <= 24 ? raw.intervalHours : 3;
  const minute = Number.isInteger(raw.minute) && raw.minute >= 0 && raw.minute <= 59 ? raw.minute : 0;
  const timeoutMs = Number.isInteger(raw.timeoutMs) && raw.timeoutMs >= 1000 && raw.timeoutMs <= 60000 ? raw.timeoutMs : 15000;
  return {
    boardUrl: raw.boardUrl.trim().replace(/\/+$/, ''),
    targetUrl: raw.targetUrl.trim(),
    boardToken,
    targetToken,
    gateFailToken,
    gateCommands,
    intervalHours,
    minute,
    timeoutMs,
  };
}

export function textsOfLine(line) {
  const texts = [];
  if (!line || typeof line !== 'object') return texts;
  if (typeof line.title === 'string') texts.push(line.title);
  if (line.question && typeof line.question === 'object') {
    if (typeof line.question.text === 'string') texts.push(line.question.text);
    if (typeof line.question.against === 'string') texts.push(line.question.against);
    if (Array.isArray(line.question.choices)) {
      for (const c of line.question.choices) if (typeof c === 'string') texts.push(c);
    }
  }
  if (Array.isArray(line.notes)) {
    for (const n of line.notes) {
      if (n && typeof n.text === 'string') texts.push(n.text);
    }
  }
  return texts;
}

/* Exit-code-only gate runner: pipes text to stdin, ignores stdout/stderr so no checked word is ever printed. */
export function runGateCommand(cmd, text, timeoutMs = 10000) {
  const res = spawnSync(cmd[0], cmd.slice(1), {
    input: String(text),
    stdio: ['pipe', 'ignore', 'ignore'],
    timeout: timeoutMs,
    windowsHide: true,
  });
  return res.error === undefined && res.status === 0;
}

export function filterLinesThroughGate(lines, gateCommands, runner = runGateCommand) {
  const passed = [];
  const rejectedRefs = [];
  for (const line of Array.isArray(lines) ? lines : []) {
    const texts = textsOfLine(line);
    let ok = true;
    for (const t of texts) {
      for (const cmd of gateCommands) {
        if (!runner(cmd, t)) {
          ok = false;
          break;
        }
      }
      if (!ok) break;
    }
    if (ok) passed.push(line);
    else if (line && typeof line.ref === 'string') rejectedRefs.push(line.ref);
  }
  return { passed, rejectedRefs };
}

/* Milliseconds until the next UTC wall-clock beat (every intervalHours at the given minute). */
export function nextBeatDelayMs(nowMs, intervalHours = 3, minute = 0) {
  const stepMs = intervalHours * 60 * 60 * 1000;
  const offsetMs = minute * 60 * 1000;
  const d = new Date(nowMs);
  const dayStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0);
  const elapsed = nowMs - dayStart;
  let k = Math.floor((elapsed - offsetMs) / stepMs) + 1;
  let next = dayStart + offsetMs + k * stepMs;
  if (next <= nowMs) next += stepMs;
  return next - nowMs;
}

export async function runOnce(cfg, opts = {}) {
  const fetchImpl = opts.fetch || globalThis.fetch;
  const gateRunner = opts.gateRunner || runGateCommand;
  const dryRun = Boolean(opts.dryRun);
  const log = opts.log || ((entry) => process.stderr.write(JSON.stringify(entry) + '\n'));

  const r = await fetchImpl(`${cfg.boardUrl}/api/outward`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${cfg.boardToken}`, Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(cfg.timeoutMs),
  });
  if (!r.ok) {
    throw new Error(`board outward read failed with HTTP ${r.status}`);
  }
  const data = await r.json();
  if (!data || typeof data !== 'object' || data.v !== 1 || !Array.isArray(data.lines)) {
    throw new Error('board outward payload did not match contract v1');
  }

  const { passed, rejectedRefs } = filterLinesThroughGate(data.lines, cfg.gateCommands, gateRunner);
  const payload = { v: 1, lines: passed };

  if (dryRun) {
    return { ok: true, dryRun: true, sent: false, payload, rejectedRefs };
  }

  for (const ref of rejectedRefs) {
    if (!cfg.gateFailToken) continue;
    try {
      await fetchImpl(`${cfg.boardUrl}/api/outward/gate-failed`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.gateFailToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ref }),
        redirect: 'error',
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });
    } catch {
      log({ event: 'gate_failed_note_error', ref });
    }
  }

  if (!cfg.targetToken) {
    throw new Error('targetTokenFile is required when not running in --dry-run mode');
  }

  const put = await fetchImpl(cfg.targetUrl, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${cfg.targetToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    redirect: 'error',
    signal: AbortSignal.timeout(cfg.timeoutMs),
  });
  if (!put.ok) {
    throw new Error(`target PUT failed with HTTP ${put.status}`);
  }
  log({ event: 'sent', lineCount: passed.length, rejectedCount: rejectedRefs.length });
  return { ok: true, dryRun: false, sent: true, payload, rejectedRefs };
}

function parseCli(argv) {
  let configPath = '';
  let once = false;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config' && argv[i + 1]) { configPath = argv[++i]; continue; }
    if (a.startsWith('--config=')) { configPath = a.slice('--config='.length); continue; }
    if (a === '--once') { once = true; continue; }
    if (a === '--dry-run') { dryRun = true; continue; }
    throw new Error(`unknown argument: ${a}`);
  }
  if (!configPath) throw new Error('usage: shared-lines.mjs --config <file> [--once] [--dry-run]');
  return { configPath, once, dryRun };
}

async function main() {
  const args = parseCli(process.argv.slice(2));
  const cfg = loadSenderConfig(args.configPath);
  if (args.once || args.dryRun) {
    const res = await runOnce(cfg, { dryRun: args.dryRun });
    if (args.dryRun) {
      process.stdout.write(JSON.stringify(res.payload, null, 2) + '\n');
    }
    return;
  }
  const tick = async () => {
    try {
      await runOnce(cfg, { dryRun: false });
    } catch (err) {
      process.stderr.write(JSON.stringify({ event: 'send_error', reason: String(err?.message || 'error') }) + '\n');
    }
    const wait = nextBeatDelayMs(Date.now(), cfg.intervalHours, cfg.minute);
    const t = setTimeout(tick, wait);
    if (typeof t.unref === 'function') t.unref();
  };
  const firstWait = nextBeatDelayMs(Date.now(), cfg.intervalHours, cfg.minute);
  setTimeout(tick, firstWait);
}

const selfPath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === selfPath) {
  main().catch((err) => {
    process.stderr.write(JSON.stringify({ event: 'fatal', reason: String(err?.message || 'error') }) + '\n');
    process.exit(1);
  });
}
