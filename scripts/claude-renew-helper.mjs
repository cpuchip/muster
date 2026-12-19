#!/usr/bin/env node
/* claude-renew-helper.mjs: small local HTTP helper that runs `claude auth login --claudeai` on a box.
 *
 * Security invariants:
 * - Binds ONLY to loopback or CGNAT mesh (100.64.0.0/10) unless --allow-lan explicitly allows RFC1918; never 0.0.0.0/::.
 * - Requires a Bearer token loaded from --token-file (>= 32 chars), checked in constant time.
 * - Hardcoded command only: `<claude> auth login --claudeai` and `<claude> auth status --json`, with shell: false.
 *   Nothing in any HTTP request can alter the binary, arguments, environment, or user.
 * - Holds at most one active login process in memory with a short TTL; each attemptId is single-use.
 * - Never logs authorize URLs, OAuth codes, bearer tokens, or child stdout/stderr; returns dates & booleans only.
 */
import { createServer } from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CODE_RE,
  DEFAULT_ATTEMPT_TTL_MS,
  MAX_EXPIRY_MS,
  isAllowedHelperBind,
  readStrictTokenFile,
  validateAuthorizeUrl,
} from '../src/claude-auth.mjs';

const MAX_BODY = 8 * 1024;
const AUTH_URL_RE = /https:\/\/claude\.ai\/oauth\/authorize\?[^\s"'<>]+/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/* Parses field 22 (starttime in clock ticks) from Linux /proc/<pid>/stat, safely handling comm with spaces or ')'. */
export function parseLinuxProcStatStartTime(statText) {
  if (typeof statText !== 'string') return null;
  const closeIdx = statText.lastIndexOf(')');
  if (closeIdx < 0) return null;
  const rest = statText.slice(closeIdx + 1).trim();
  if (!rest) return null;
  const fields = rest.split(/\s+/);
  const startTicks = fields[19];
  if (typeof startTicks !== 'string' || !/^\d+$/.test(startTicks)) return null;
  return startTicks;
}

function readLinuxBootId(read = readFileSync) {
  try {
    const id = String(read('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    return id || null;
  } catch {
    return null;
  }
}

/* Reads an OS-specific process start identifier for `pid` to distinguish a live child from PID reuse.
 * Returns { alive: false } when the PID definitely does not exist, { alive: true, startId } when alive
 * and identifiable, or { alive: 'unknown' } when inspection fails (caller must fail closed). */
export function readProcessStartId(pid, {
  platform = process.platform,
  read = readFileSync,
  kill = (p, sig) => process.kill(p, sig),
  execFile = execFileSync,
} = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return { alive: 'unknown' };
  if (platform === 'linux') {
    let statText;
    try {
      statText = String(read(`/proc/${pid}/stat`, 'utf8'));
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ESRCH')) return { alive: false };
      return { alive: 'unknown' };
    }
    const ticks = parseLinuxProcStatStartTime(statText);
    const bootId = readLinuxBootId(read);
    if (!ticks || !bootId) return { alive: 'unknown' };
    return { alive: true, startId: `linux:${bootId}:${ticks}` };
  }
  try {
    kill(pid, 0);
  } catch (err) {
    if (err && err.code === 'ESRCH') return { alive: false };
    if (!err || err.code !== 'EPERM') return { alive: 'unknown' };
  }
  if (platform === 'win32') {
    try {
      const out = String(execFile('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`,
      ], { encoding: 'utf8', windowsHide: true, timeout: 5000 })).trim();
      if (/^\d+$/.test(out)) return { alive: true, startId: `win32:${out}` };
      return { alive: 'unknown' };
    } catch {
      try { kill(pid, 0); } catch (err) {
        if (err && err.code === 'ESRCH') return { alive: false };
      }
      return { alive: 'unknown' };
    }
  }
  try {
    const out = String(execFile('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000 })).trim();
    if (out) return { alive: true, startId: `posix:${out}` };
  } catch { /* fall through to ESRCH re-check */ }
  try { kill(pid, 0); } catch (err) {
    if (err && err.code === 'ESRCH') return { alive: false };
  }
  return { alive: 'unknown' };
}

/* Ensures a staged login child process group/tree is dead before startup reconciles identity.
 * Returns { dead: true } ONLY on positive confirmation (boot_id changed, process+group gone, or killed and exited);
 * returns { dead: false } whenever death cannot be proven so caller keeps lock as 'uncertain' and never clears it. */
export async function reapStagedChild(lock, {
  timeoutMs = 5000,
  platform = process.platform,
  readStartId = (pid) => readProcessStartId(pid, { platform }),
  readBootId = () => readLinuxBootId(),
  kill = (pid, sig) => process.kill(pid, sig),
  execFile = execFileSync,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const pid = lock && Number.isInteger(lock.childPid) && lock.childPid > 0 ? lock.childPid : null;
  const expectedStart = lock && typeof lock.childStart === 'string' && lock.childStart.trim() ? lock.childStart.trim() : null;
  if (!pid || !expectedStart) {
    return { dead: false, reason: 'missing_child_identity' };
  }

  if (platform === 'linux' && expectedStart.startsWith('linux:')) {
    const parts = expectedStart.split(':');
    if (parts.length === 3 && parts[1]) {
      const curBootId = readBootId();
      if (curBootId && curBootId !== parts[1]) {
        return { dead: true, reason: 'rebooted' };
      }
    }
  }

  const isPgrpGone = () => {
    if (platform === 'win32') return true;
    try {
      kill(-pid, 0);
      return false;
    } catch (err) {
      return Boolean(err && err.code === 'ESRCH');
    }
  };

  const inspect = () => {
    const info = readStartId(pid);
    if (!info || info.alive === 'unknown') return 'unknown';
    if (info.alive === true && info.startId === expectedStart) return 'alive';
    if (info.alive === true && info.startId !== expectedStart) {
      // PID was reused by a different process; never kill -pid blindly. Confirm pgrp is empty or fail closed.
      return isPgrpGone() ? 'dead' : 'reused_pgrp_busy';
    }
    // Leader PID does not exist; on POSIX also verify no grandchildren remain in process group -pid.
    return isPgrpGone() ? 'dead' : 'pgrp_alive';
  };

  let status = inspect();
  if (status === 'dead') return { dead: true, reason: 'already_dead' };
  if (status === 'unknown' || status === 'reused_pgrp_busy') return { dead: false, reason: status };

  try {
    if (platform === 'win32') {
      execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: Math.min(5000, timeoutMs),
      });
    } else {
      let groupErr = null;
      try { kill(-pid, 'SIGKILL'); } catch (err) {
        if (err && err.code !== 'ESRCH') groupErr = err;
      }
      if (status === 'alive') {
        try { kill(pid, 'SIGKILL'); } catch (err) {
          if (err && err.code !== 'ESRCH') throw err;
        }
      } else if (groupErr) {
        throw groupErr;
      }
    }
  } catch {
    if (inspect() === 'dead') return { dead: true, reason: 'exited_during_kill' };
    return { dead: false, reason: 'kill_failed' };
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    status = inspect();
    if (status === 'dead') return { dead: true, reason: 'killed' };
    if (status === 'unknown' || status === 'reused_pgrp_busy') return { dead: false, reason: status };
    await sleep(40);
  }
  return inspect() === 'dead' ? { dead: true, reason: 'killed' } : { dead: false, reason: 'kill_timeout' };
}

/* Loads or atomically creates a per-box 32-byte random HMAC key (mode 0600, regular file only).
 * Fails closed if the key file is missing while a lock file exists, or if it is corrupt/symlink/loose.
 * Key bytes are never logged or returned over HTTP. */
export function loadOrCreateHmacKey(hmacKeyFile, {
  requireExisting = false,
  platform = process.platform,
  lstat = lstatSync,
  read = readFileSync,
  write = writeFileSync,
  chmod = chmodSync,
  rename = renameSync,
  unlink = unlinkSync,
} = {}) {
  if (!hmacKeyFile) return randomBytes(32);
  let st = null;
  try {
    st = lstat(hmacKeyFile);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw new Error('claude-renew-helper: could not stat HMAC key file');
    }
  }
  if (st) {
    if ((typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) || typeof st.isFile !== 'function' || !st.isFile()) {
      throw new Error('claude-renew-helper: HMAC key path must be a regular file');
    }
    if (platform !== 'win32' && (st.mode & 0o077) !== 0) {
      throw new Error('claude-renew-helper: HMAC key file must be mode 0600 (no group/other bits)');
    }
    const hex = String(read(hmacKeyFile, 'utf8')).trim();
    if (!SHA256_HEX_RE.test(hex)) {
      throw new Error('claude-renew-helper: HMAC key file must contain 64 lowercase hex chars');
    }
    return Buffer.from(hex, 'hex');
  }
  if (requireExisting) {
    throw new Error('claude-renew-helper: mismatch lock exists without HMAC key file');
  }
  const keyBuf = randomBytes(32);
  const payload = keyBuf.toString('hex') + '\n';
  const tmp = `${hmacKeyFile}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    write(tmp, payload, { mode: 0o600, flag: 'wx' });
    if (platform !== 'win32') chmod(tmp, 0o600);
    rename(tmp, hmacKeyFile);
  } catch (err) {
    try { unlink(tmp); } catch { /* ignore temp cleanup failure */ }
    throw err;
  }
  return keyBuf;
}

/* Reads the persisted mismatch lock file (0600, regular file only) on helper startup.
 * Fails closed (throws) if a lock file exists but is unreadable, loose-permissioned, a symlink, or malformed. */
export function readMismatchLockFile(lockFile, {
  platform = process.platform,
  lstat = lstatSync,
  read = readFileSync,
} = {}) {
  if (!lockFile) return null;
  let st;
  try {
    st = lstat(lockFile);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw new Error('claude-renew-helper: could not stat mismatch lock file');
  }
  if (!st || (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) || typeof st.isFile !== 'function' || !st.isFile()) {
    throw new Error('claude-renew-helper: mismatch lock path must be a regular file');
  }
  if (platform !== 'win32' && (st.mode & 0o077) !== 0) {
    throw new Error('claude-renew-helper: mismatch lock file must be mode 0600 (no group/other bits)');
  }
  let parsed;
  try {
    parsed = JSON.parse(read(lockFile, 'utf8'));
  } catch {
    throw new Error('claude-renew-helper: mismatch lock file is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('claude-renew-helper: mismatch lock file has invalid shape');
  }
  if (typeof parsed.accountHash !== 'string' || !SHA256_HEX_RE.test(parsed.accountHash)) {
    throw new Error('claude-renew-helper: mismatch lock file missing valid accountHash');
  }
  const state = parsed.state === undefined ? 'changed' : parsed.state;
  if (state !== 'staged' && state !== 'changed' && state !== 'uncertain') {
    throw new Error('claude-renew-helper: mismatch lock file has invalid state');
  }
  const prevExpiresAt = parsed.prevExpiresAt === null ? null
    : (typeof parsed.prevExpiresAt === 'number' && Number.isFinite(parsed.prevExpiresAt) && parsed.prevExpiresAt > 0
      ? Math.round(parsed.prevExpiresAt) : NaN);
  if (prevExpiresAt !== null && !Number.isFinite(prevExpiresAt)) {
    throw new Error('claude-renew-helper: mismatch lock file has invalid prevExpiresAt');
  }
  let childPid = null;
  if (parsed.childPid !== undefined && parsed.childPid !== null) {
    if (!Number.isInteger(parsed.childPid) || parsed.childPid <= 0) {
      throw new Error('claude-renew-helper: mismatch lock file has invalid childPid');
    }
    childPid = parsed.childPid;
  }
  let childStart = null;
  if (parsed.childStart !== undefined && parsed.childStart !== null) {
    if (typeof parsed.childStart !== 'string' || !parsed.childStart.trim() || parsed.childStart.length > 256) {
      throw new Error('claude-renew-helper: mismatch lock file has invalid childStart');
    }
    childStart = parsed.childStart.trim();
  }
  return { state, accountHash: parsed.accountHash, prevExpiresAt, childPid, childStart };
}

/* Atomically writes the keyed HMAC lock digest to a local 0600 file in the helper's state dir (amended T421 L1).
 * Only state, HMAC-SHA256 digest, numeric prevExpiresAt, and optional staged child PID/start time are stored; raw email/org are never written. */
export function writeMismatchLockFile(lockFile, lock, {
  platform = process.platform,
  write = writeFileSync,
  chmod = chmodSync,
  rename = renameSync,
  unlink = unlinkSync,
} = {}) {
  if (!lockFile) return;
  if (!lock || typeof lock.accountHash !== 'string' || !SHA256_HEX_RE.test(lock.accountHash)) {
    throw new Error('claude-renew-helper: refusing to write invalid mismatch lock');
  }
  const state = lock.state === 'staged' || lock.state === 'uncertain' ? lock.state : 'changed';
  const prevExpiresAt = lock.prevExpiresAt === null || lock.prevExpiresAt === undefined
    ? null
    : (Number.isFinite(lock.prevExpiresAt) && lock.prevExpiresAt > 0 ? Math.round(lock.prevExpiresAt) : null);
  const childPid = Number.isInteger(lock.childPid) && lock.childPid > 0 ? lock.childPid : null;
  const childStart = typeof lock.childStart === 'string' && lock.childStart.trim() ? lock.childStart.trim() : null;
  const record = { state, accountHash: lock.accountHash, prevExpiresAt };
  if (childPid !== null) record.childPid = childPid;
  if (childStart !== null) record.childStart = childStart;
  const payload = JSON.stringify(record) + '\n';
  const tmp = `${lockFile}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    write(tmp, payload, { mode: 0o600, flag: 'wx' });
    if (platform !== 'win32') chmod(tmp, 0o600);
    rename(tmp, lockFile);
  } catch (err) {
    try { unlink(tmp); } catch { /* ignore temp cleanup failure */ }
    throw err;
  }
}

function sha256Buf(s) {
  return createHash('sha256').update(String(s)).digest();
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

export function resolveClaudeBin(env = process.env) {
  if (env.CLAUDE_RENEW_CLAUDE_BIN && env.CLAUDE_RENEW_CLAUDE_BIN.trim()) {
    return env.CLAUDE_RENEW_CLAUDE_BIN.trim();
  }
  const home = homedir();
  const candidates = process.platform === 'win32'
    ? [
        join(home, '.local', 'bin', 'claude.exe'),
        join(home, '.local', 'bin', 'claude.cmd'),
        join(home, 'AppData', 'Roaming', 'npm', 'claude.cmd'),
      ]
    : [
        join(home, '.local', 'bin', 'claude'),
        join(home, '.npm-global', 'bin', 'claude'),
        '/usr/local/bin/claude',
      ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return 'claude';
}

function makeChildEnv(configDir = null) {
  const env = { ...process.env };
  env.BROWSER = 'true';
  env.NO_COLOR = '1';
  env.FORCE_COLOR = '0';
  env.SSH_CONNECTION = env.SSH_CONNECTION || '127.0.0.1 1 127.0.0.1 22';
  delete env.DISPLAY;
  delete env.WAYLAND_DISPLAY;
  delete env.XDG_SESSION_TYPE;
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
  return env;
}

function parseTimestamp(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.round(v);
  if (typeof v === 'string' && v.trim()) {
    const ms = Date.parse(v.trim());
    if (Number.isFinite(ms) && ms > 0) return Math.round(ms);
  }
  return null;
}

/* Fallback dates-only read of ~/.claude/.credentials.json when older CLI output omits loginExpiresAt.
 * Reads only the numeric expiry timestamp; never copies, logs, or returns any token field. */
function readExpiryFromCredentialsFile(configDir = null) {
  const base = configDir || process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  const p = join(base, '.credentials.json');
  if (!existsSync(p)) return null;
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    const oauth = raw && typeof raw === 'object' ? raw.claudeAiOauth : null;
    if (!oauth || typeof oauth !== 'object') return null;
    return parseTimestamp(oauth.refreshTokenExpiresAt) ?? parseTimestamp(oauth.expiresAt);
  } catch {
    return null;
  }
}

/* Computes a keyed HMAC-SHA256 digest of canonical Claude account identity (email + org) inside the helper only (T421 L1).
 * Requires BOTH email and org (orgId preferred over orgName) plus a per-box 32-byte key so partial status fails closed
 * and persisted lock digests cannot be dictionary-checked. Raw email/org and HMAC key never leave the helper. */
function accountIdentityHash(parsed, hmacKey) {
  if (!parsed || typeof parsed !== 'object') return null;
  if (!Buffer.isBuffer(hmacKey) || hmacKey.length < 32) return null;
  const email = typeof parsed.email === 'string' ? parsed.email.trim().toLowerCase() : '';
  const orgId = typeof parsed.orgId === 'string' && parsed.orgId.trim()
    ? parsed.orgId.trim()
    : (typeof parsed.storedLoginOrganizationUuid === 'string' ? parsed.storedLoginOrganizationUuid.trim() : '');
  const orgName = typeof parsed.orgName === 'string' ? parsed.orgName.trim() : '';
  const orgKey = orgId ? 'id:' + orgId : (orgName ? 'name:' + orgName : '');
  if (!email || !orgKey) return null;
  return createHmac('sha256', hmacKey).update(JSON.stringify([email, orgKey])).digest('hex');
}

/* Runs `<claude> auth status --json` and strips everything except loggedIn, expiresAt, checkedAt.
 * Internal helper callers may pass includeAccountHash: true + hmacKey to receive an HMAC-SHA256 digest of
 * the account identity (never logged or returned over HTTP). */
export function readClaudeStatus({ claudeCmd = null, configDir = null, timeoutMs = 15000, includeAccountHash = false, hmacKey = null, now = () => Date.now() } = {}) {
  const cmd = Array.isArray(claudeCmd) && claudeCmd.length ? claudeCmd : [resolveClaudeBin()];
  const [exe, ...baseArgs] = cmd;
  return new Promise((resolveDone, rejectDone) => {
    const child = spawn(exe, [...baseArgs, 'auth', 'status', '--json'], {
      env: makeChildEnv(configDir),
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectDone(err); else resolveDone(val);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(new Error('claude auth status timed out'));
    }, timeoutMs);
    timer.unref();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (out.length < 64 * 1024) out += chunk;
    });
    child.stderr.resume();
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      const checkedAt = now();
      let parsed = null;
      try { parsed = JSON.parse(out.trim()); } catch { parsed = null; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.loggedIn !== 'boolean') {
        if (code !== 0) return finish(new Error(`claude auth status exited ${code}`));
        return finish(new Error('claude auth status did not return valid status JSON'));
      }
      const loggedIn = parsed.loggedIn;
      let expiresAt = parseTimestamp(parsed.loginExpiresAt);
      if (loggedIn && expiresAt === null) {
        expiresAt = readExpiryFromCredentialsFile(configDir);
      }
      if (includeAccountHash) {
        const accountHash = loggedIn ? accountIdentityHash(parsed, hmacKey) : null;
        return finish(null, { ok: true, loggedIn, expiresAt, checkedAt, accountHash });
      }
      return finish(null, { ok: true, loggedIn, expiresAt, checkedAt });
    });
  });
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        req.destroy();
        rejectBody(Object.assign(new Error('body too large'), { status: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolveBody({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return rejectBody(Object.assign(new Error('body must be a JSON object'), { status: 400 }));
        }
        return resolveBody(parsed);
      } catch {
        return rejectBody(Object.assign(new Error('body is not JSON'), { status: 400 }));
      }
    });
    req.on('error', rejectBody);
  });
}

export function makeHelperServer(opts = {}) {
  const bind = opts.bind || '127.0.0.1';
  const port = opts.port ?? 8192;
  const allowLan = opts.allowLan === true;
  if (!isAllowedHelperBind(bind, allowLan)) {
    throw new Error(`refusing to bind helper to "${bind}"; bind to loopback or a 100.64.0.0/10 mesh address`);
  }
  const token = readStrictTokenFile(opts.tokenFile);

  const claudeCmd = Array.isArray(opts.claudeCmd) && opts.claudeCmd.length
    ? opts.claudeCmd.map(String)
    : [opts.claudeBin || resolveClaudeBin()];
  const configDir = typeof opts.configDir === 'string' && opts.configDir.trim() ? opts.configDir.trim() : null;
  const attemptTtlMs = Number.isFinite(opts.attemptTtlMs) && opts.attemptTtlMs >= 5000 ? opts.attemptTtlMs : DEFAULT_ATTEMPT_TTL_MS;
  const startTimeoutMs = Number.isFinite(opts.startTimeoutMs) && opts.startTimeoutMs >= 1000 ? opts.startTimeoutMs : 20000;
  const completeTimeoutMs = Number.isFinite(opts.completeTimeoutMs) && opts.completeTimeoutMs >= 1000 ? opts.completeTimeoutMs : 25000;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const reapChild = typeof opts.reapStagedChild === 'function' ? opts.reapStagedChild : reapStagedChild;
  const readStart = typeof opts.readProcessStartId === 'function' ? opts.readProcessStartId : readProcessStartId;
  const lockFile = opts.lockFile === null
    ? null
    : (typeof opts.lockFile === 'string' && opts.lockFile.trim()
      ? resolve(opts.lockFile.trim())
      : join(dirname(resolve(opts.tokenFile)), 'claude-renew.mismatch.lock'));
  const hmacKeyFile = opts.hmacKeyFile === null
    ? null
    : (typeof opts.hmacKeyFile === 'string' && opts.hmacKeyFile.trim()
      ? resolve(opts.hmacKeyFile.trim())
      : (lockFile ? join(dirname(lockFile), 'claude-renew.hmac.key') : null));

  let lockFilePresent = false;
  if (lockFile) {
    try { lstatSync(lockFile); lockFilePresent = true; } catch (err) {
      if (!err || err.code !== 'ENOENT') lockFilePresent = true;
    }
  }
  const hmacKey = loadOrCreateHmacKey(hmacKeyFile, { requireExisting: lockFilePresent });

  let active = null;
  let pending = null;
  let startEpoch = 0;
  // Counts in-flight /complete verifications (from consuming active through post-login verification
  // or mismatchLock installation) so /status and /start never observe unverified post-login credentials.
  let completingCount = 0;
  let completeEpoch = 0;
  // Persisted to a local 0600 file in the helper's state dir (keyed HMAC digest) before submitting an
  // OAuth code to claude stdin, and promoted to 'changed' if the post-login account differs.
  let mismatchLock = readMismatchLockFile(lockFile);

  function persistMismatchLock(lock) {
    const normalized = {
      state: lock.state === 'staged' || lock.state === 'uncertain' ? lock.state : 'changed',
      accountHash: lock.accountHash,
      prevExpiresAt: lock.prevExpiresAt ?? null,
      childPid: Number.isInteger(lock.childPid) && lock.childPid > 0 ? lock.childPid : null,
      childStart: typeof lock.childStart === 'string' && lock.childStart.trim() ? lock.childStart.trim() : null,
    };
    if (lockFile) {
      writeMismatchLockFile(lockFile, normalized);
    }
    mismatchLock = normalized;
  }

  function promoteMismatchLock(lock, targetState = 'changed') {
    const nextState = targetState === 'uncertain' ? 'uncertain' : 'changed';
    const promoted = {
      state: nextState,
      accountHash: lock.accountHash,
      prevExpiresAt: lock.prevExpiresAt ?? null,
      childPid: nextState === 'uncertain' && Number.isInteger(lock.childPid) && lock.childPid > 0 ? lock.childPid : null,
      childStart: nextState === 'uncertain' && typeof lock.childStart === 'string' && lock.childStart.trim() ? lock.childStart.trim() : null,
    };
    mismatchLock = promoted;
    if (lockFile) {
      try {
        writeMismatchLockFile(lockFile, promoted);
      } catch {
        log('claude-renew-helper: failed to promote mismatch lock');
      }
    }
  }

  function clearMismatchLock() {
    if (lockFile) {
      try {
        unlinkSync(lockFile);
      } catch (err) {
        if (err && err.code !== 'ENOENT') throw err;
      }
    }
    mismatchLock = null;
  }

  async function reconcileStagedLock() {
    if (mismatchLock === null) return;
    if (mismatchLock.state !== 'staged' && mismatchLock.state !== 'uncertain' && !mismatchLock.childPid) return;
    const reaped = await reapChild(mismatchLock);
    if (!reaped || reaped.dead !== true) {
      // Could not positively confirm the staged child process tree is dead; keep as uncertain and NEVER clear.
      promoteMismatchLock(mismatchLock, 'uncertain');
      log('claude-renew-helper: startup could not confirm staged child exited; keeping lock uncertain');
      return;
    }
    if (mismatchLock.state === 'changed') {
      // Child from interrupted recovery is now confirmed dead; keep 'changed' lock without stale child metadata.
      promoteMismatchLock(mismatchLock, 'changed');
      return;
    }
    try {
      const st = await readClaudeStatus({
        claudeCmd,
        configDir,
        timeoutMs: Math.min(10000, startTimeoutMs),
        includeAccountHash: true,
        hmacKey,
        now,
      });
      if (st.loggedIn === true && typeof st.accountHash === 'string' && safeEqual(st.accountHash, mismatchLock.accountHash)) {
        clearMismatchLock();
        log('claude-renew-helper: startup staged lock child confirmed dead and original account matched; cleared');
      } else {
        promoteMismatchLock(mismatchLock, 'changed');
        log('claude-renew-helper: startup staged lock did not match; promoted to account_changed');
      }
    } catch {
      promoteMismatchLock(mismatchLock, 'uncertain');
      log('claude-renew-helper: startup staged lock check failed; keeping lock uncertain');
    }
  }

  function killProcess(child) {
    if (!child || child.exitCode !== null || child.killed) return;
    try {
      if (process.platform !== 'win32' && Number.isInteger(child.pid) && child.pid > 0) {
        try {
          process.kill(-child.pid, 'SIGKILL');
          return;
        } catch (err) {
          if (err && err.code === 'ESRCH') return;
        }
      }
      child.kill('SIGKILL');
    } catch { /* ignore */ }
  }

  function killAttempt(att) {
    if (!att) return;
    if (att.timer) clearTimeout(att.timer);
    att.timer = null;
    killProcess(att.child);
  }

  function clearActive() {
    const prev = active;
    active = null;
    killAttempt(prev);
    const prevPending = pending;
    pending = null;
    killProcess(prevPending);
  }

  async function startLoginAttempt() {
    if (completingCount > 0) {
      throw Object.assign(new Error('sign-in verification is already in progress'), { status: 409, code: 'renewal_in_progress' });
    }
    if (mismatchLock !== null && mismatchLock.state === 'uncertain') {
      throw Object.assign(
        new Error('box account status uncertain after interrupted renewal; confirm no login process is running before retrying'),
        { status: 502, code: 'account_changed' },
      );
    }
    const myEpoch = ++startEpoch;
    const epBefore = completeEpoch;
    const deadline = Date.now() + startTimeoutMs;
    clearActive();
    // Fail-closed pre-login baseline read: only confirmed loggedIn:false allows a null baseline.
    let before;
    try {
      const preTimeout = Math.max(500, Math.min(10000, deadline - Date.now()));
      before = await readClaudeStatus({ claudeCmd, configDir, timeoutMs: preTimeout, includeAccountHash: true, hmacKey, now });
    } catch (err) {
      if (Date.now() >= deadline) {
        throw Object.assign(new Error('timed out waiting for pre-login claude auth status'), { status: 504, code: 'start_timeout' });
      }
      throw Object.assign(new Error('could not read pre-login claude auth status'), { status: 502, code: 'status_failed' });
    }
    if (completingCount > 0 || completeEpoch !== epBefore) {
      throw Object.assign(new Error('sign-in verification is already in progress'), { status: 409, code: 'renewal_in_progress' });
    }
    let prevExpiresAt = null;
    let prevAccountHash = null;
    let wasSignedOut = false;
    if (mismatchLock !== null && mismatchLock.state !== 'uncertain' && before.loggedIn === true && typeof before.accountHash === 'string' && safeEqual(before.accountHash, mismatchLock.accountHash)) {
      // Box was restored to the original account externally (e.g. via SSH); clear lock and resume normal baseline tracking.
      clearMismatchLock();
    }
    if (mismatchLock !== null) {
      // A prior attempt moved the box to a different account; keep the original baseline until restored.
      prevAccountHash = mismatchLock.accountHash;
      prevExpiresAt = mismatchLock.prevExpiresAt;
      wasSignedOut = false;
    } else if (before.loggedIn === true) {
      if (!Number.isFinite(before.expiresAt)) {
        throw Object.assign(new Error('pre-login status is logged in but has no expiry date'), { status: 502, code: 'status_unverified' });
      }
      if (typeof before.accountHash !== 'string' || before.accountHash.length !== 64) {
        throw Object.assign(new Error('pre-login status is logged in but has no account identity'), { status: 502, code: 'status_unverified' });
      }
      prevExpiresAt = before.expiresAt;
      prevAccountHash = before.accountHash;
      wasSignedOut = false;
    } else if (before.loggedIn === false) {
      wasSignedOut = true;
    } else {
      throw Object.assign(new Error('pre-login claude auth status is unknown'), { status: 502, code: 'status_unverified' });
    }
    if (myEpoch !== startEpoch) {
      throw Object.assign(new Error('superseded by a newer sign-in attempt'), { status: 409, code: 'superseded' });
    }
    const remainMs = deadline - Date.now();
    if (remainMs <= 0) {
      throw Object.assign(new Error('timed out waiting for authorize link'), { status: 504, code: 'start_timeout' });
    }
    const [exe, ...baseArgs] = claudeCmd;
    // L3: hardcoded arguments only; nothing from any HTTP request reaches spawn().
    // detached: true places claude in its own process group so startup reconcile can kill the entire tree.
    const child = spawn(exe, [...baseArgs, 'auth', 'login', '--claudeai'], {
      env: makeChildEnv(configDir),
      shell: false,
      windowsHide: true,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    pending = child;
    const exitPromise = new Promise((resolveExit) => {
      child.once('close', (code, signal) => resolveExit({ code, signal }));
      child.once('error', () => resolveExit({ code: -1, signal: null }));
    });
    return new Promise((resolveStart, rejectStart) => {
      let settled = false;
      let scanBuf = '';
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(waitTimer);
        if (pending === child) pending = null;
        if (err) {
          killProcess(child);
          rejectStart(err);
        } else {
          resolveStart(val);
        }
      };
      const waitTimer = setTimeout(() => {
        done(Object.assign(new Error('timed out waiting for authorize link'), { status: 504, code: 'start_timeout' }));
      }, remainMs);
      waitTimer.unref();

      const onChunk = (chunk) => {
        if (settled) return;
        if (pending !== child) {
          done(Object.assign(new Error('superseded by a newer sign-in attempt'), { status: 409, code: 'superseded' }));
          return;
        }
        scanBuf += String(chunk);
        if (scanBuf.length > 16384) scanBuf = scanBuf.slice(-8192);
        const m = AUTH_URL_RE.exec(scanBuf);
        if (!m) return;
        const validUrl = validateAuthorizeUrl(m[0]);
        if (!validUrl) return;
        const attemptId = randomBytes(16).toString('hex');
        const expiresAt = Date.now() + attemptTtlMs;
        const ttlTimer = setTimeout(() => {
          if (active && active.id === attemptId) clearActive();
        }, attemptTtlMs);
        ttlTimer.unref();
        // Store process handle and metadata only; never keep the authorize URL or raw account identity in memory.
        pending = null;
        active = { id: attemptId, child, expiresAt, prevExpiresAt, prevAccountHash, wasSignedOut, timer: ttlTimer, exitPromise };
        // Clear temporary buffer immediately so the URL does not linger in memory.
        scanBuf = '';
        done(null, { attemptId, url: validUrl, expiresAt, wasSignedOut });
      };

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', onChunk);
      child.stderr.on('data', onChunk);
      child.on('error', () => {
        done(Object.assign(new Error('failed to start claude login'), { status: 502, code: 'spawn_failed' }));
      });
      child.on('close', () => {
        if (!settled) {
          done(Object.assign(new Error('claude login exited before printing a sign-in link'), { status: 502, code: 'no_url' }));
        } else if (active && active.child === child) {
          clearActive();
        }
      });
    });
  }

  function send(res, status, body) {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(JSON.stringify(body));
  }

  async function onRequest(req, res) {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch {
      return send(res, 400, { ok: false, code: 'bad_request', message: 'bad path' });
    }
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Bearer ') || !safeEqual(auth.slice(7).trim(), token)) {
      log(`claude-renew-helper: ${req.method} ${url.pathname} 401`);
      return send(res, 401, { ok: false, code: 'unauthorized', message: 'missing or invalid token' });
    }

    if (url.pathname === '/status' && req.method === 'GET') {
      if (completingCount > 0) {
        log('claude-renew-helper: GET /status 503 renewal_in_progress');
        return send(res, 503, { ok: false, code: 'renewal_in_progress', message: 'sign-in verification in progress; status temporarily withheld' });
      }
      const epBefore = completeEpoch;
      try {
        if (mismatchLock !== null) {
          if (mismatchLock.state === 'uncertain') {
            log('claude-renew-helper: GET /status 502 account_changed (uncertain)');
            return send(res, 502, { ok: false, code: 'account_changed', message: 'box account status uncertain after interrupted renewal; status withheld until safely restored' });
          }
          const st = await readClaudeStatus({ claudeCmd, configDir, includeAccountHash: true, hmacKey, now });
          if (completingCount > 0 || completeEpoch !== epBefore) {
            log('claude-renew-helper: GET /status 503 renewal_in_progress');
            return send(res, 503, { ok: false, code: 'renewal_in_progress', message: 'sign-in verification in progress; status temporarily withheld' });
          }
          const { accountHash, ...publicStatus } = st;
          if (mismatchLock !== null && mismatchLock.state !== 'uncertain' && publicStatus.loggedIn === true && typeof accountHash === 'string' && safeEqual(accountHash, mismatchLock.accountHash)) {
            // Box was restored to the original account externally; clear lock and resume publishing status.
            clearMismatchLock();
            log('claude-renew-helper: GET /status 200');
            return send(res, 200, publicStatus);
          }
          if (mismatchLock !== null && mismatchLock.state === 'staged') {
            promoteMismatchLock(mismatchLock, 'changed');
          }
          log('claude-renew-helper: GET /status 502 account_changed');
          return send(res, 502, { ok: false, code: 'account_changed', message: 'box account changed; status withheld until original account is restored' });
        }
        const st = await readClaudeStatus({ claudeCmd, configDir, now });
        if (completingCount > 0) {
          log('claude-renew-helper: GET /status 503 renewal_in_progress');
          return send(res, 503, { ok: false, code: 'renewal_in_progress', message: 'sign-in verification in progress; status temporarily withheld' });
        }
        if (mismatchLock !== null) {
          log('claude-renew-helper: GET /status 502 account_changed');
          return send(res, 502, { ok: false, code: 'account_changed', message: 'box account changed; status withheld until original account is restored' });
        }
        if (completeEpoch !== epBefore) {
          log('claude-renew-helper: GET /status 503 renewal_in_progress');
          return send(res, 503, { ok: false, code: 'renewal_in_progress', message: 'sign-in completed during status check; retry status read' });
        }
        log('claude-renew-helper: GET /status 200');
        return send(res, 200, st);
      } catch {
        log('claude-renew-helper: GET /status 502');
        return send(res, 502, { ok: false, code: 'status_failed', message: 'could not read claude auth status' });
      }
    }

    if (url.pathname === '/start' && req.method === 'POST') {
      try {
        await readJsonBody(req); // drain and ignore all request fields (L3)
        const started = await startLoginAttempt();
        log('claude-renew-helper: POST /start 200');
        return send(res, 200, { ok: true, ...started });
      } catch (err) {
        const code = err.status || 502;
        log(`claude-renew-helper: POST /start ${code} ${err.code || 'error'}`);
        return send(res, code, { ok: false, code: err.code || 'start_failed', message: err.message || 'failed to start sign-in' });
      }
    }

    if (url.pathname === '/complete' && req.method === 'POST') {
      let body;
      try { body = await readJsonBody(req); } catch (err) {
        log(`claude-renew-helper: POST /complete ${err.status || 400}`);
        return send(res, err.status || 400, { ok: false, code: 'bad_request', message: err.message });
      }
      const attemptId = typeof body.attemptId === 'string' ? body.attemptId : '';
      const rawCode = typeof body.code === 'string' ? body.code : '';
      // Reject control chars, whitespace, or newlines before touching stdin or consuming attempt.
      if (!CODE_RE.test(rawCode)) {
        log('claude-renew-helper: POST /complete 400 bad_code');
        return send(res, 400, { ok: false, code: 'bad_code', message: 'invalid sign-in code format' });
      }
      if (!active || !safeEqual(active.id, attemptId) || active.expiresAt <= Date.now()) {
        log('claude-renew-helper: POST /complete 409 no_attempt');
        return send(res, 409, { ok: false, code: 'no_attempt', message: 'no matching active sign-in attempt' });
      }
      // Single-use: consume the active attempt immediately and gate /status and /start until
      // post-login verification finishes or installs mismatchLock (zero race window).
      const att = active;
      active = null;
      if (att.timer) clearTimeout(att.timer);
      att.timer = null;

      completingCount++;
      completeEpoch++;
      try {
        if (att.child.exitCode !== null || att.child.killed || !att.child.stdin || att.child.stdin.destroyed) {
          killAttempt(att);
          log('claude-renew-helper: POST /complete 409 exited');
          return send(res, 409, { ok: false, code: 'attempt_closed', message: 'sign-in process is no longer waiting for a code' });
        }
        // Durable staging BEFORE submitting OAuth code to stdin: record child PID + start time so
        // startup reconcile can kill the entire process group before checking identity. If reading
        // child identity or persisting the lock fails, refuse with 503 and never submit the code.
        if (att.prevAccountHash !== null) {
          const procInfo = readStart(att.child.pid);
          if (procInfo && procInfo.alive === false) {
            killAttempt(att);
            log('claude-renew-helper: POST /complete 409 exited');
            return send(res, 409, { ok: false, code: 'attempt_closed', message: 'sign-in process is no longer waiting for a code' });
          }
          if (!procInfo || procInfo.alive !== true || !procInfo.startId) {
            killAttempt(att);
            log('claude-renew-helper: POST /complete 503 lock_persist_failed');
            return send(res, 503, { ok: false, code: 'lock_persist_failed', message: 'could not record sign-in process identity before submitting code' });
          }
          const nextState = (mismatchLock !== null && (mismatchLock.state === 'changed' || mismatchLock.state === 'uncertain'))
            ? mismatchLock.state
            : 'staged';
          try {
            persistMismatchLock({
              state: nextState,
              accountHash: att.prevAccountHash,
              prevExpiresAt: att.prevExpiresAt,
              childPid: att.child.pid,
              childStart: procInfo.startId,
            });
          } catch {
            killAttempt(att);
            log('claude-renew-helper: POST /complete 503 lock_persist_failed');
            return send(res, 503, { ok: false, code: 'lock_persist_failed', message: 'could not persist account lock before submitting sign-in code' });
          }
        }
        try {
          att.child.stdin.write(rawCode + '\n');
          att.child.stdin.end();
        } catch {
          killAttempt(att);
          log('claude-renew-helper: POST /complete 502 write_failed');
          return send(res, 502, { ok: false, code: 'write_failed', message: 'could not pass code to claude' });
        }

        const completeDeadline = Date.now() + completeTimeoutMs;
        const timedOut = Symbol('timeout');
        let waitTimer;
        const result = await Promise.race([
          att.exitPromise,
          new Promise((resolveTimeout) => {
            waitTimer = setTimeout(() => resolveTimeout(timedOut), completeTimeoutMs);
            waitTimer.unref();
          }),
        ]);
        clearTimeout(waitTimer);

        if (result === timedOut) {
          killAttempt(att);
          log('claude-renew-helper: POST /complete 504 timeout');
          return send(res, 504, { ok: false, code: 'login_timeout', message: 'claude login timed out after receiving the code' });
        }
        // Sweep the detached POSIX process group after the leader exits so no grandchild can outlive /complete.
        if (process.platform !== 'win32' && Number.isInteger(att.child.pid) && att.child.pid > 0) {
          try { process.kill(-att.child.pid, 'SIGKILL'); } catch { /* ESRCH expected once empty */ }
        }
        if (result.code !== 0) {
          // Nonzero CLI exit does NOT blindly clear protection: re-read identity so partial
          // credential mutation remains fail-closed.
          if (att.prevAccountHash !== null) {
            const verifyRemain = Math.max(500, completeDeadline - Date.now());
            try {
              const stAfterFail = await readClaudeStatus({ claudeCmd, configDir, timeoutMs: verifyRemain, includeAccountHash: true, hmacKey, now });
              if (stAfterFail.loggedIn === true && typeof stAfterFail.accountHash === 'string' && safeEqual(stAfterFail.accountHash, att.prevAccountHash)) {
                if (mismatchLock !== null && mismatchLock.state === 'staged') clearMismatchLock();
              } else if (stAfterFail.loggedIn === true && typeof stAfterFail.accountHash === 'string') {
                promoteMismatchLock({ accountHash: att.prevAccountHash, prevExpiresAt: att.prevExpiresAt });
                log('claude-renew-helper: POST /complete 502 account_changed');
                return send(res, 502, { ok: false, code: 'account_changed', message: 'Sign-in completed for a different Claude account than this box was using.' });
              }
            } catch {
              // Keep staged/changed lock on disk when post-failure identity cannot be verified.
            }
          }
          log('claude-renew-helper: POST /complete 400 login_failed');
          return send(res, 400, { ok: false, code: 'login_failed', message: 'Claude did not accept that code.' });
        }
        const postRemain = completeDeadline - Date.now();
        if (postRemain <= 0) {
          log('claude-renew-helper: POST /complete 504 status_timeout');
          return send(res, 504, { ok: false, code: 'login_timeout', message: 'sign-in timed out before verifying new expiry' });
        }
        try {
          const st = await readClaudeStatus({ claudeCmd, configDir, timeoutMs: postRemain, includeAccountHash: true, hmacKey, now });
          const { accountHash: afterHash, ...publicStatus } = st;
          const nowCheck = now();
          if (publicStatus.loggedIn !== true) {
            log('claude-renew-helper: POST /complete 502 status_unverified');
            return send(res, 502, { ok: false, code: 'status_unverified', message: 'sign-in finished, but status is not logged in' });
          }
          if (typeof afterHash !== 'string' || afterHash.length !== 64) {
            log('claude-renew-helper: POST /complete 502 status_unverified');
            return send(res, 502, { ok: false, code: 'status_unverified', message: 'sign-in finished, but post-login account identity could not be read' });
          }
          if (att.prevAccountHash !== null && !safeEqual(afterHash, att.prevAccountHash)) {
            promoteMismatchLock({ accountHash: att.prevAccountHash, prevExpiresAt: att.prevExpiresAt });
            log('claude-renew-helper: POST /complete 502 account_changed');
            return send(res, 502, { ok: false, code: 'account_changed', message: 'Sign-in completed for a different Claude account than this box was using.' });
          }
          const advanced = att.prevExpiresAt === null || (Number.isFinite(publicStatus.expiresAt) && publicStatus.expiresAt > att.prevExpiresAt);
          if (!Number.isFinite(publicStatus.expiresAt) || publicStatus.expiresAt <= nowCheck || publicStatus.expiresAt > nowCheck + MAX_EXPIRY_MS || !advanced) {
            if (mismatchLock !== null && mismatchLock.state === 'staged') clearMismatchLock();
            log('claude-renew-helper: POST /complete 502 status_unverified');
            return send(res, 502, { ok: false, code: 'status_unverified', message: 'sign-in finished, but could not verify a newer future expiry' });
          }
          if (mismatchLock !== null) clearMismatchLock();
          log('claude-renew-helper: POST /complete 200');
          return send(res, 200, { ...publicStatus, wasSignedOut: att.wasSignedOut });
        } catch {
          log('claude-renew-helper: POST /complete 502 status_after_login');
          return send(res, 502, { ok: false, code: 'status_failed', message: 'sign-in succeeded, but reading the new expiry failed' });
        }
      } finally {
        completingCount--;
      }
    }

    if (url.pathname === '/cancel' && req.method === 'POST') {
      let body = {};
      try { body = await readJsonBody(req); } catch { body = {}; }
      if (active && (!body.attemptId || safeEqual(active.id, String(body.attemptId)))) {
        clearActive();
      }
      log('claude-renew-helper: POST /cancel 200');
      return send(res, 200, { ok: true });
    }

    return send(res, 404, { ok: false, code: 'not_found', message: 'no such endpoint' });
  }

  const server = createServer((req, res) => {
    onRequest(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, { ok: false, code: 'server', message: 'helper error' });
    });
  });

  return {
    server,
    lockFile,
    hmacKeyFile,
    async listen() {
      await reconcileStagedLock();
      return new Promise((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(port, bind, () => {
          server.off('error', rejectListen);
          resolveListen(server.address());
        });
      });
    },
    close() {
      mismatchLock = null;
      clearActive();
      return new Promise((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections();
      });
    },
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url));
  } catch {
    return pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
  }
}

if (isMainModule()) {
  const args = process.argv.slice(2);
  const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
  const has = (f) => args.includes(f);
  const bind = val('--bind') || process.env.CLAUDE_RENEW_BIND || '127.0.0.1';
  const port = Number(val('--port') || process.env.CLAUDE_RENEW_PORT || 8192);
  const tokenFile = val('--token-file') || process.env.CLAUDE_RENEW_TOKEN_FILE || '';
  const lockFile = val('--lock-file') || process.env.CLAUDE_RENEW_LOCK_FILE || undefined;
  const hmacKeyFile = val('--hmac-key-file') || process.env.CLAUDE_RENEW_HMAC_KEY_FILE || undefined;
  const claudeBin = val('--claude-bin') || process.env.CLAUDE_RENEW_CLAUDE_BIN || undefined;
  const configDir = val('--config-dir') || process.env.CLAUDE_CONFIG_DIR || undefined;
  const allowLan = has('--allow-lan');
  if (!tokenFile) {
    console.error('claude-renew-helper: --token-file (or CLAUDE_RENEW_TOKEN_FILE) is required');
    process.exit(2);
  }
  const h = makeHelperServer({
    bind,
    port,
    tokenFile,
    lockFile,
    hmacKeyFile,
    claudeBin,
    configDir,
    allowLan,
    log: (m) => console.log(m),
  });
  const addr = await h.listen();
  console.log(`claude-renew-helper listening on http://${addr.address}:${addr.port}`);
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      h.close().finally(() => process.exit(0));
    });
  }
}
