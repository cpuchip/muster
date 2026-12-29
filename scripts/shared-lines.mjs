#!/usr/bin/env node
/* shared-lines.mjs: fixed-beat read-only outward sender for linked boards (contract v1).
 *
 * Reads GET <boardUrl>/api/outward using an outward-only read token (never writes to the board),
 * runs every text field of every line through the required local gate commands (exit code only;
 * never logs or prints checked text or words), drops any line that fails (logging time, ref, and
 * "a line didn't pass"), and PUTs the contract payload to ONE fixed targetUrl on a fixed beat
 * (default: every 3 hours at the same minute, even when nothing changed).
 *
 * Modes:
 *   --config <file>              run continuously on the fixed beat (stays alive across errors;
 *                                stops for good only on 409 "this trial has ended")
 *   --config <file> --once       run one beat and exit
 *   --config <file> --dry-run    print what WOULD go out and send nothing
 *   --config <file> --check <f>  run the same gate on title, notes, question, and against from a file
 *                                (exit 0 if all pass, 1 if any fail, never printing checked words)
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

export function loadSenderConfig(configPath, opts = {}) {
  const checkOnly = Boolean(opts.checkOnly);
  const abs = resolve(configPath);
  const baseDir = dirname(abs);
  const raw = JSON.parse(readFileSync(abs, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('config must be a JSON object');

  // Fail closed: at least one gate command is required so misconfiguration can never bypass checks.
  if (!Array.isArray(raw.gateCommands) || raw.gateCommands.length < 1) {
    throw new Error('gateCommands must be a non-empty array of command arrays');
  }
  const gateCommands = raw.gateCommands;
  for (let i = 0; i < gateCommands.length; i++) {
    const cmd = gateCommands[i];
    if (!Array.isArray(cmd) || cmd.length < 1 || !cmd.every((a) => typeof a === 'string' && a.length > 0)) {
      throw new Error(`gateCommands[${i}] must be a non-empty array of strings`);
    }
  }

  const intervalHours = Number.isInteger(raw.intervalHours) && raw.intervalHours >= 1 && raw.intervalHours <= 24 ? raw.intervalHours : 3;
  const minute = Number.isInteger(raw.minute) && raw.minute >= 0 && raw.minute <= 59 ? raw.minute : 0;
  const intervalMs = Number.isInteger(raw.intervalMs) && raw.intervalMs >= 50 && raw.intervalMs <= 24 * 60 * 60 * 1000 ? raw.intervalMs : null;
  const timeoutMs = Number.isInteger(raw.timeoutMs) && raw.timeoutMs >= 1000 && raw.timeoutMs <= 60000 ? raw.timeoutMs : 15000;

  if (checkOnly) {
    return { boardUrl: '', targetUrl: '', boardToken: '', targetToken: '', gateCommands, intervalHours, minute, intervalMs, timeoutMs };
  }

  if (!isAllowedUrl(raw.boardUrl)) throw new Error('boardUrl must be an https or loopback http URL');
  if (!isAllowedUrl(raw.targetUrl)) throw new Error('targetUrl must be one fixed https or loopback http URL');
  const resolveFile = (p) => (typeof p === 'string' && p.trim() ? resolve(baseDir, p.trim()) : '');
  const boardToken = readTokenFile(resolveFile(raw.boardTokenFile), raw.boardTokenEnv);
  const targetToken = raw.targetTokenFile || raw.targetTokenEnv
    ? readTokenFile(resolveFile(raw.targetTokenFile), raw.targetTokenEnv)
    : '';
  return {
    boardUrl: raw.boardUrl.trim().replace(/\/+$/, ''),
    targetUrl: raw.targetUrl.trim(),
    boardToken,
    targetToken,
    gateCommands,
    intervalHours,
    minute,
    intervalMs,
    timeoutMs,
  };
}

export function textsOfLine(line) {
  const texts = [];
  if (!line || typeof line !== 'object') return texts;
  if (typeof line.title === 'string') texts.push(line.title);
  if (typeof line.shared_title === 'string') texts.push(line.shared_title);
  if (typeof line.against === 'string') texts.push(line.against);
  if (typeof line.shared_against === 'string') texts.push(line.shared_against);
  if (typeof line.question === 'string') {
    texts.push(line.question);
  } else if (line.question && typeof line.question === 'object') {
    if (typeof line.question.text === 'string') texts.push(line.question.text);
    if (typeof line.question.against === 'string') texts.push(line.question.against);
    if (Array.isArray(line.question.choices)) {
      for (const c of line.question.choices) if (typeof c === 'string') texts.push(c);
    }
  }
  if (Array.isArray(line.choices)) {
    for (const c of line.choices) if (typeof c === 'string') texts.push(c);
  }
  if (Array.isArray(line.notes)) {
    for (const n of line.notes) {
      if (typeof n === 'string') texts.push(n);
      else if (n && typeof n.text === 'string') texts.push(n.text);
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

export function checkTextsThroughGate(texts, gateCommands, runner = runGateCommand) {
  if (!Array.isArray(gateCommands) || gateCommands.length < 1) {
    throw new Error('gateCommands must be non-empty');
  }
  for (const t of texts) {
    for (const cmd of gateCommands) {
      if (!runner(cmd, t)) return false;
    }
  }
  return true;
}

/* Check a draft JSON file containing title, notes, question, and/or against (or { lines: [...] }) via the gate. */
export function checkFile(filePath, gateCommands, runner = runGateCommand) {
  const raw = JSON.parse(readFileSync(resolve(filePath), 'utf8'));
  if (!raw || typeof raw !== 'object') throw new Error('check file must contain a JSON object');
  const texts = Array.isArray(raw.lines)
    ? raw.lines.flatMap((line) => textsOfLine(line))
    : textsOfLine(raw);
  return checkTextsThroughGate(texts, gateCommands, runner);
}

export function filterLinesThroughGate(lines, gateCommands, runner = runGateCommand) {
  if (!Array.isArray(gateCommands) || gateCommands.length < 1) {
    throw new Error('gateCommands must be non-empty');
  }
  const passed = [];
  const rejectedRefs = [];
  for (const line of Array.isArray(lines) ? lines : []) {
    const texts = textsOfLine(line);
    if (checkTextsThroughGate(texts, gateCommands, runner)) {
      passed.push(line);
    } else if (line && typeof line.ref === 'string') {
      rejectedRefs.push(line.ref);
    }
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
  const k = Math.floor((elapsed - offsetMs) / stepMs) + 1;
  let next = dayStart + offsetMs + k * stepMs;
  if (next <= nowMs) next += stepMs;
  return next - nowMs;
}

function isTrialEndedResponse(status, bodyText) {
  if (status !== 409) return false;
  if (/this trial has ended/i.test(bodyText)) return true;
  try {
    const j = JSON.parse(bodyText);
    const msg = String(j?.message || j?.error || '');
    const code = String(j?.code || '');
    return /this trial has ended/i.test(msg) || code === 'trial_ended' || code === 'shared_trial_ended';
  } catch {
    return false;
  }
}

export async function runOnce(cfg, opts = {}) {
  const fetchImpl = opts.fetch || globalThis.fetch;
  const gateRunner = opts.gateRunner || runGateCommand;
  const dryRun = Boolean(opts.dryRun);
  const now = opts.now || (() => Date.now());
  const log = opts.log || ((line) => process.stderr.write(`${line}\n`));
  const stamp = () => new Date(now()).toISOString();

  let data;
  try {
    const r = await fetchImpl(`${cfg.boardUrl}/api/outward`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${cfg.boardToken}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    if (!r.ok) {
      log(`${stamp()} failed: ${r.status}`);
      return { ok: false, dryRun, sent: false, stopForever: false, status: r.status, rejectedRefs: [] };
    }
    data = await r.json();
  } catch {
    log(`${stamp()} failed: network`);
    return { ok: false, dryRun, sent: false, stopForever: false, status: 'network', rejectedRefs: [] };
  }

  if (!data || typeof data !== 'object' || data.v !== 1 || !Array.isArray(data.lines)) {
    log(`${stamp()} failed: bad_contract`);
    return { ok: false, dryRun, sent: false, stopForever: false, status: 'bad_contract', rejectedRefs: [] };
  }

  const { passed, rejectedRefs } = filterLinesThroughGate(data.lines, cfg.gateCommands, gateRunner);
  const payload = { v: 1, lines: passed };

  for (const ref of rejectedRefs) {
    // Log only time, ref, and the fixed phrase: never the text or the word.
    log(`${stamp()} ${ref} a line didn't pass`);
  }

  if (dryRun) {
    return { ok: true, dryRun: true, sent: false, stopForever: false, payload, rejectedRefs };
  }

  if (!cfg.targetToken) {
    throw new Error('targetTokenFile is required when not running in --dry-run mode');
  }

  let put;
  let putBody = '';
  try {
    put = await fetchImpl(cfg.targetUrl, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${cfg.targetToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    try { putBody = await put.text(); } catch { putBody = ''; }
  } catch {
    log(`${stamp()} failed: network`);
    return { ok: false, dryRun: false, sent: false, stopForever: false, status: 'network', payload, rejectedRefs };
  }

  if (!put.ok) {
    if (isTrialEndedResponse(put.status, putBody)) {
      log(`${stamp()} stopped: this trial has ended`);
      return { ok: false, dryRun: false, sent: false, stopForever: true, status: 409, payload, rejectedRefs };
    }
    log(`${stamp()} failed: ${put.status}`);
    return { ok: false, dryRun: false, sent: false, stopForever: false, status: put.status, payload, rejectedRefs };
  }

  log(`${stamp()} sent ${passed.length}, held back ${rejectedRefs.length}`);
  return { ok: true, dryRun: false, sent: true, stopForever: false, status: put.status, payload, rejectedRefs };
}

/* Starts the fixed-beat loop. Keeps the event loop alive (no unref) across beats and errors,
 * and stops for good only on 409 "this trial has ended" or an explicit stop() call. */
export function startDaemon(cfg, opts = {}) {
  let stopped = false;
  let timer = null;
  const now = opts.now || (() => Date.now());
  const delayOf = () => (cfg.intervalMs !== null ? cfg.intervalMs : nextBeatDelayMs(now(), cfg.intervalHours, cfg.minute));

  const scheduleNext = () => {
    if (stopped) return;
    timer = setTimeout(async () => {
      timer = null;
      if (stopped) return;
      try {
        const res = await runOnce(cfg, { ...opts, dryRun: false, now });
        if (res.stopForever) {
          stopped = true;
          if (typeof opts.onStopForever === 'function') opts.onStopForever(res);
          return;
        }
      } catch {
        const log = opts.log || ((line) => process.stderr.write(`${line}\n`));
        log(`${new Date(now()).toISOString()} failed: error`);
      }
      scheduleNext();
    }, delayOf());
  };

  scheduleNext();
  return {
    stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
    isStopped: () => stopped,
  };
}

function parseCli(argv) {
  let configPath = '';
  let once = false;
  let dryRun = false;
  let checkPath = '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config' && argv[i + 1]) { configPath = argv[++i]; continue; }
    if (a.startsWith('--config=')) { configPath = a.slice('--config='.length); continue; }
    if (a === '--once') { once = true; continue; }
    if (a === '--dry-run') { dryRun = true; continue; }
    if (a === '--check' && argv[i + 1]) { checkPath = argv[++i]; continue; }
    if (a.startsWith('--check=')) { checkPath = a.slice('--check='.length); continue; }
    throw new Error(`unknown argument: ${a}`);
  }
  if (!configPath) throw new Error('usage: shared-lines.mjs --config <file> [--once | --dry-run | --check <file>]');
  return { configPath, once, dryRun, checkPath };
}

async function main() {
  const args = parseCli(process.argv.slice(2));
  if (args.checkPath) {
    const cfg = loadSenderConfig(args.configPath, { checkOnly: true });
    const ok = checkFile(args.checkPath, cfg.gateCommands);
    process.exit(ok ? 0 : 1);
  }
  const cfg = loadSenderConfig(args.configPath);
  if (args.once || args.dryRun) {
    const res = await runOnce(cfg, { dryRun: args.dryRun });
    if (args.dryRun && res.ok) {
      process.stdout.write(JSON.stringify(res.payload, null, 2) + '\n');
    }
    process.exit(res.ok ? 0 : 1);
  }
  const daemon = startDaemon(cfg, {
    onStopForever: () => process.exit(0),
  });
  const shutdown = () => {
    daemon.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const selfPath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === selfPath) {
  main().catch((err) => {
    process.stderr.write(`${new Date().toISOString()} fatal: ${String(err?.message || 'error')}\n`);
    process.exit(1);
  });
}
