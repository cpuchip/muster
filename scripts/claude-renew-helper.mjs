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
import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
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

/* Runs `<claude> auth status --json` and strips everything except loggedIn, expiresAt, checkedAt. */
export function readClaudeStatus({ claudeCmd = null, configDir = null, timeoutMs = 15000 } = {}) {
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
      const checkedAt = Date.now();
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

  let active = null;
  let pending = null;
  let startEpoch = 0;

  function killProcess(child) {
    try {
      if (child && child.exitCode === null && !child.killed) {
        child.kill();
      }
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
    const myEpoch = ++startEpoch;
    const deadline = Date.now() + startTimeoutMs;
    clearActive();
    // Fail-closed pre-login baseline read (dates only): only confirmed loggedIn:false allows a null baseline.
    let before;
    try {
      const preTimeout = Math.max(500, Math.min(10000, deadline - Date.now()));
      before = await readClaudeStatus({ claudeCmd, configDir, timeoutMs: preTimeout });
    } catch (err) {
      if (Date.now() >= deadline) {
        throw Object.assign(new Error('timed out waiting for pre-login claude auth status'), { status: 504, code: 'start_timeout' });
      }
      throw Object.assign(new Error('could not read pre-login claude auth status'), { status: 502, code: 'status_failed' });
    }
    let prevExpiresAt = null;
    if (before.loggedIn === true) {
      if (!Number.isFinite(before.expiresAt)) {
        throw Object.assign(new Error('pre-login status is logged in but has no expiry date'), { status: 502, code: 'status_unverified' });
      }
      prevExpiresAt = before.expiresAt;
    } else if (before.loggedIn !== false) {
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
    const child = spawn(exe, [...baseArgs, 'auth', 'login', '--claudeai'], {
      env: makeChildEnv(configDir),
      shell: false,
      windowsHide: true,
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
        // Store process handle and metadata only; never keep the authorize URL in memory.
        pending = null;
        active = { id: attemptId, child, expiresAt, prevExpiresAt, timer: ttlTimer, exitPromise };
        // Clear temporary buffer immediately so the URL does not linger in memory.
        scanBuf = '';
        done(null, { attemptId, url: validUrl, expiresAt });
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
      try {
        const st = await readClaudeStatus({ claudeCmd, configDir });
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
      // Single-use: consume the active attempt immediately before writing to child stdin.
      const att = active;
      active = null;
      if (att.timer) clearTimeout(att.timer);
      att.timer = null;

      try {
        if (att.child.exitCode !== null || att.child.killed || !att.child.stdin || att.child.stdin.destroyed) {
          killAttempt(att);
          log('claude-renew-helper: POST /complete 409 exited');
          return send(res, 409, { ok: false, code: 'attempt_closed', message: 'sign-in process is no longer waiting for a code' });
        }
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
      if (result.code !== 0) {
        log('claude-renew-helper: POST /complete 400 login_failed');
        return send(res, 400, { ok: false, code: 'login_failed', message: 'Claude did not accept that code.' });
      }
      const postRemain = completeDeadline - Date.now();
      if (postRemain <= 0) {
        log('claude-renew-helper: POST /complete 504 status_timeout');
        return send(res, 504, { ok: false, code: 'login_timeout', message: 'sign-in timed out before verifying new expiry' });
      }
      try {
        const st = await readClaudeStatus({ claudeCmd, configDir, timeoutMs: postRemain });
        const nowCheck = now();
        const advanced = att.prevExpiresAt === null || (Number.isFinite(st.expiresAt) && st.expiresAt > att.prevExpiresAt);
        if (st.loggedIn !== true || !Number.isFinite(st.expiresAt) || st.expiresAt <= nowCheck || st.expiresAt > nowCheck + MAX_EXPIRY_MS || !advanced) {
          log('claude-renew-helper: POST /complete 502 status_unverified');
          return send(res, 502, { ok: false, code: 'status_unverified', message: 'sign-in finished, but could not verify a newer future expiry' });
        }
        log('claude-renew-helper: POST /complete 200');
        return send(res, 200, st);
      } catch {
        log('claude-renew-helper: POST /complete 502 status_after_login');
        return send(res, 502, { ok: false, code: 'status_failed', message: 'sign-in succeeded, but reading the new expiry failed' });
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
    listen() {
      return new Promise((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(port, bind, () => {
          server.off('error', rejectListen);
          resolveListen(server.address());
        });
      });
    },
    close() {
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
