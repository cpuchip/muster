import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, statSync, chmodSync } from 'node:fs';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { makeServer } from '../src/server.mjs';
import { exportBackup } from '../src/backup.mjs';
import * as helperMod from '../scripts/claude-renew-helper.mjs';
import { makeHelperServer, resolveClaudeBin } from '../scripts/claude-renew-helper.mjs';
import { parseHelperUrl, isEncryptedOrMeshIp, readStrictTokenFile } from '../src/claude-auth.mjs';

const execFileAsync = promisify(execFile);

const PUBLIC = 'http://board.example';
const DAY = 24 * 60 * 60 * 1000;

function makeStubClaude(dir, {
  initialExpiry = '2027-01-16T18:56:13.000Z',
  renewedExpiry = '2027-02-16T18:56:13.000Z',
  expectedCode = 'good-oauth-code-12345#state99',
  authorizeUrl = 'https://claude.ai/oauth/authorize?z-stubToken1234567890',
} = {}) {
  const stateFile = join(dir, 'stub-state.json');
  const argvLog = join(dir, 'stub-argv.jsonl');
  writeFileSync(stateFile, JSON.stringify({ loggedIn: true, loginExpiresAt: initialExpiry }));

  const scriptPath = join(dir, 'fake-claude.mjs');
  writeFileSync(scriptPath, `
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
const stateFile = ${JSON.stringify(stateFile)};
const argvLog = ${JSON.stringify(argvLog)};
const args = process.argv.slice(2);
appendFileSync(argvLog, JSON.stringify({ args, browser: process.env.BROWSER, display: process.env.DISPLAY || null, configDir: process.env.CLAUDE_CONFIG_DIR || null }) + '\\n');

if (args[0] === 'auth' && args[1] === 'status') {
  const st = JSON.parse(readFileSync(stateFile, 'utf8'));
  // Deliberately include extra fields to prove helper strips everything except dates/booleans
  console.log(JSON.stringify({
    loggedIn: st.loggedIn,
    authMethod: 'claude.ai',
    email: 'secret-user@example.invalid',
    orgName: 'Secret Org',
    accessToken: 'sk-ant-should-never-appear',
    loginExpiresAt: st.loginExpiresAt,
  }));
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'login' && args[2] === '--claudeai') {
  process.stdout.write('Opening browser to sign in...\\n');
  process.stdout.write('If the browser did not open, visit:\\n');
  process.stdout.write(${JSON.stringify(authorizeUrl)} + '\\n');
  process.stdout.write('Paste code here if prompted > ');
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    const nl = buf.indexOf('\\n');
    if (nl < 0) return;
    const code = buf.slice(0, nl).trim();
    if (code === ${JSON.stringify(expectedCode)}) {
      writeFileSync(stateFile, JSON.stringify({ loggedIn: true, loginExpiresAt: ${JSON.stringify(renewedExpiry)} }));
      process.stdout.write('Logged in successfully\\n');
      process.exit(0);
    } else {
      process.stderr.write("Couldn't log in: That code wasn't accepted.\\n");
      process.exit(1);
    }
  });
} else {
  process.stderr.write('unexpected args: ' + JSON.stringify(args) + '\\n');
  process.exit(2);
}
`);
  return { scriptPath, stateFile, argvLog };
}

async function bootBoard(cfg = {}, deps = {}) {
  const logs = [];
  const pages = [];
  const s = makeServer({ publicUrl: PUBLIC, ntfy: { url: 'http://ntfy.example', topic: 'test' }, ...cfg }, {
    log: (m) => logs.push(String(m)),
    fetch: async (url, init) => {
      if (String(url).startsWith('http://ntfy.example/')) {
        pages.push({ title: init?.headers?.Title || '', message: String(init?.body || '') });
        return new Response('ok', { status: 200 });
      }
      return globalThis.fetch(url, init);
    },
    ...deps,
  });
  const a = await s.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${a.port}`;
  const tok = {
    seat: s.app.store.tokens.mint('ann', 'seat'),
    lead: s.app.store.tokens.mint('lead', 'foreman'),
    collector: s.app.store.tokens.mint('col', 'collector'),
    reporter: s.app.store.tokens.mint('rep', 'reporter'),
  };
  const call = (path, { method = 'GET', token, cookie, origin, body, type = 'application/json', headers = {} } = {}) => fetch(base + path, {
    method,
    redirect: 'manual',
    headers: {
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(origin ? { Origin: origin } : {}),
      ...(body !== undefined ? { 'Content-Type': type } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  const code = s.app.store.human.signinCode('boss', deps.now ? deps.now() : Date.now());
  const r = await call('/signin', { method: 'POST', body: 'code=' + encodeURIComponent(code), type: 'application/x-www-form-urlencoded' });
  if (r.status !== 303) {
    await s.close();
    assert.equal(r.status, 303);
  }
  const cookie = r.headers.get('set-cookie').split(';')[0];
  return { s, base, tok, cookie, call, logs, pages };
}

test('helper security: bind guard, token guard, L3 hardcoded command, dates-only /status, single-use /complete, and L4 unchanged creds on failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-renew-helper-'));
  const tokenFile = join(dir, 'helper.token');
  const secretToken = 'r'.repeat(48);
  writeFileSync(tokenFile, secretToken + '\n', { mode: 0o600 });
  const stub = makeStubClaude(dir);
  const helperLogs = [];

  try {
    // Rejects wildcard bind and short token
    assert.throws(() => makeHelperServer({ bind: '0.0.0.0', tokenFile, claudeCmd: [process.execPath, stub.scriptPath] }), /0\.0\.0\.0|mesh|loopback/i);
    const shortTok = join(dir, 'short.token');
    writeFileSync(shortTok, 'too-short\n', { mode: 0o600 });
    assert.throws(() => makeHelperServer({ bind: '127.0.0.1', tokenFile: shortTok, claudeCmd: [process.execPath, stub.scriptPath] }), /32/);
    if (process.platform !== 'win32') {
      const looseTok = join(dir, 'loose.token');
      writeFileSync(looseTok, secretToken + '\n', { mode: 0o644 });
      assert.throws(() => makeHelperServer({ bind: '127.0.0.1', tokenFile: looseTok, claudeCmd: [process.execPath, stub.scriptPath] }), /0600/);
    }
    // Token file permission guard on POSIX refuses group/world-readable modes (0644/0640) and accepts 0600/0400
    assert.throws(
      () => readStrictTokenFile(tokenFile, { platform: 'linux', stat: () => ({ isFile: () => true, mode: 0o100644 }), read: () => secretToken }),
      /0600/,
    );
    assert.throws(
      () => readStrictTokenFile(tokenFile, { platform: 'linux', stat: () => ({ isFile: () => true, mode: 0o100640 }), read: () => secretToken }),
      /0600/,
    );
    assert.equal(
      readStrictTokenFile(tokenFile, { platform: 'linux', stat: () => ({ isFile: () => true, mode: 0o100600 }), read: () => secretToken + '\n' }),
      secretToken,
    );

    // Helper URL guard rejects non-mesh plain HTTP
    assert.equal(parseHelperUrl('http://192.168.1.50:8192'), null);
    assert.equal(parseHelperUrl('http://public.example:8192'), null);
    assert.ok(parseHelperUrl('http://100.64.0.10:8192'));
    assert.ok(parseHelperUrl('http://127.0.0.1:8192'));
    assert.ok(parseHelperUrl('https://helper.example:8443'));
    assert.equal(isEncryptedOrMeshIp('100.64.0.2'), true);
    assert.equal(isEncryptedOrMeshIp('::ffff:100.64.0.1'), true);
    assert.equal(isEncryptedOrMeshIp('127.0.0.1'), true);
    assert.equal(isEncryptedOrMeshIp('192.168.1.50'), false);
    assert.equal(isEncryptedOrMeshIp('10.0.0.5'), false);

    const h = makeHelperServer({
      bind: '127.0.0.1',
      port: 0,
      tokenFile,
      configDir: join(dir, 'cfg'),
      claudeCmd: [process.execPath, stub.scriptPath],
      now: () => Date.parse('2027-01-11T12:00:00Z'),
      log: (m) => helperLogs.push(String(m)),
    });
    const addr = await h.listen();
    const url = `http://127.0.0.1:${addr.port}`;
    const hCall = (p, { method = 'GET', auth = secretToken, body } = {}) => fetch(url + p, {
      method,
      headers: {
        ...(auth ? { Authorization: 'Bearer ' + auth } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    try {
      // Unauthenticated and wrong token refused
      assert.equal((await hCall('/status', { auth: '' })).status, 401);
      assert.equal((await hCall('/status', { auth: 'wrong-token' })).status, 401);

      // /status returns dates & booleans ONLY (never email, orgName, accessToken)
      const stRes = await hCall('/status');
      assert.equal(stRes.status, 200);
      const stJson = await stRes.json();
      assert.equal(stJson.ok, true);
      assert.equal(stJson.loggedIn, true);
      assert.equal(stJson.expiresAt, Date.parse('2027-01-16T18:56:13.000Z'));
      assert.equal(stJson.email, undefined);
      assert.equal(stJson.accessToken, undefined);
      assert.equal(stJson.orgName, undefined);

      // /start ignores attacker-supplied command/args/configDir (L3)
      const start1 = await hCall('/start', {
        method: 'POST',
        body: { cmd: 'rm', args: ['-rf', '/'], configDir: '/tmp/evil' },
      });
      assert.equal(start1.status, 200);
      const s1 = await start1.json();
      assert.equal(s1.ok, true);
      assert.match(s1.url, /^https:\/\/claude\.ai\/oauth\/authorize\?/);
      assert.ok(s1.attemptId);

      // Control characters / newlines in code are refused (L3)
      const badCode = await hCall('/complete', {
        method: 'POST',
        body: { attemptId: s1.attemptId, code: 'abc12345\nrm -rf /' },
      });
      assert.equal(badCode.status, 400);

      // Failed code leaves state untouched and never echoes the secret code
      const wrongCode = 'wrong-secret-code-xyz12345';
      const fail1 = await hCall('/complete', {
        method: 'POST',
        body: { attemptId: s1.attemptId, code: wrongCode },
      });
      assert.equal(fail1.status, 400);
      const failBody = await fail1.json();
      assert.equal(failBody.ok, false);
      assert.ok(!JSON.stringify(failBody).includes(wrongCode));
      // Attempt is single-use: second call with same attemptId is 409
      const replay = await hCall('/complete', {
        method: 'POST',
        body: { attemptId: s1.attemptId, code: 'good-oauth-code-12345#state99' },
      });
      assert.equal(replay.status, 409);

      // Verify state file was NOT modified by failed login
      assert.equal(JSON.parse(readFileSync(stub.stateFile, 'utf8')).loginExpiresAt, '2027-01-16T18:56:13.000Z');

      // Start fresh and complete with valid code -> new dates-only expiry
      const start2 = await (await hCall('/start', { method: 'POST', body: {} })).json();
      const goodCode = 'good-oauth-code-12345#state99';
      const okRes = await hCall('/complete', {
        method: 'POST',
        body: { attemptId: start2.attemptId, code: goodCode },
      });
      assert.equal(okRes.status, 200);
      const okJson = await okRes.json();
      assert.equal(okJson.ok, true);
      assert.equal(okJson.loggedIn, true);
      assert.equal(okJson.expiresAt, Date.parse('2027-02-16T18:56:13.000Z'));

      // Verify argv log proves ONLY ['auth', 'login', '--claudeai'] was ever spawned for login
      const argvLines = readFileSync(stub.argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      const loginCalls = argvLines.filter((x) => x.args[1] === 'login');
      assert.equal(loginCalls.length, 2);
      for (const c of loginCalls) {
        assert.deepEqual(c.args, ['auth', 'login', '--claudeai']);
        assert.equal(c.browser, 'true');
        assert.equal(c.display, null);
      }

      // L1: helper logs contain ZERO authorize URL, ZERO codes, ZERO tokens
      const allHelperLogs = helperLogs.join('\n');
      assert.ok(!allHelperLogs.includes(s1.url));
      assert.ok(!allHelperLogs.includes(goodCode));
      assert.ok(!allHelperLogs.includes(wrongCode));
      assert.ok(!allHelperLogs.includes(secretToken));
    } finally {
      await h.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('board end-to-end: L1 no secrets in DB/backups/logs, L2 human-only access, L5 dates-only close, L6 7-day card + ntfy, and mesh/HTTPS transport guard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-renew-e2e-'));
  const tokenFile = join(dir, 'box-a.token');
  const helperTok = 'k'.repeat(48);
  writeFileSync(tokenFile, helperTok + '\n', { mode: 0o600 });

  const nowMs = Date.parse('2027-01-11T12:00:00Z'); // 5 days before 2027-01-16 -> within 7-day warn window!
  const stub = makeStubClaude(dir, {
    initialExpiry: '2027-01-16T18:56:13.000Z',
    renewedExpiry: '2027-02-16T18:56:13.000Z',
    expectedCode: 'real-flow-code-998877#state42',
    authorizeUrl: 'https://claude.ai/oauth/authorize?z-uniqueLink998877',
  });

  const helper = makeHelperServer({
    bind: '127.0.0.1',
    port: 0,
    tokenFile,
    configDir: join(dir, 'cfg'),
    claudeCmd: [process.execPath, stub.scriptPath],
    now: () => nowMs,
    log: () => {},
  });
  const hAddr = await helper.listen();
  const helperUrl = `http://127.0.0.1:${hAddr.port}`;

  let currentClientIp = '100.64.0.5'; // CGNAT mesh IP
  let s = null;
  try {
    const booted = await bootBoard(
      {
        claudeAuth: {
          warnDays: 7,
          requireMeshOrHttps: true,
          meshUrl: 'http://100.64.0.1:8150',
          collector: 'col',
          boxes: [
            { box: 'box-a', url: helperUrl, tokenFile },
            { box: 'box-b', url: helperUrl, tokenFile },
          ],
        },
      },
      { now: () => nowMs, clientIp: () => currentClientIp },
    );
    s = booted.s;
    const { tok, cookie, call, logs, pages } = booted;
    // 1. Collector posts dates-only expiry (L6); non-collector, other collector, unconfigured box, far-future expiry, and extra fields refused
    assert.equal((await call('/api/claude-auth', { method: 'POST', token: tok.seat, body: { boxes: [] } })).status, 403);
    assert.equal((await call('/api/claude-auth', { method: 'POST', token: tok.lead, body: { boxes: [] } })).status, 403);
    const otherCol = s.app.store.tokens.mint('other-col', 'collector');
    assert.equal((await call('/api/claude-auth', { method: 'POST', token: otherCol, body: { boxes: [] } })).status, 403);
    assert.equal((await call('/api/claude-auth', {
      method: 'POST',
      token: tok.collector,
      body: { boxes: [{ box: 'not-configured', loggedIn: true, expiresAt: nowMs + 20 * DAY, checkedAt: nowMs }] },
    })).status, 400);
    assert.equal((await call('/api/claude-auth', {
      method: 'POST',
      token: tok.collector,
      body: { boxes: [{ box: 'box-a', loggedIn: true, expiresAt: Date.parse('2099-01-01T00:00:00Z'), checkedAt: nowMs }] },
    })).status, 400);
    assert.equal((await call('/api/claude-auth', {
      method: 'POST',
      token: tok.collector,
      body: { boxes: [{ box: 'box-a', loggedIn: true, expiresAt: Date.parse('2027-01-16T18:56:13Z'), checkedAt: nowMs, accessToken: 'nope' }] },
    })).status, 400);

    const postRes = await call('/api/claude-auth', {
      method: 'POST',
      token: tok.collector,
      body: {
        boxes: [
          { box: 'box-a', loggedIn: true, expiresAt: Date.parse('2027-01-16T18:56:13Z'), checkedAt: nowMs },
          { box: 'box-b', loggedIn: true, expiresAt: nowMs + 20 * DAY, checkedAt: nowMs },
        ],
      },
    });
    assert.equal(postRes.status, 200);

    // 2. L2: seat, foreman, reporter, collector tokens CANNOT read /api/claude-auth or call start/complete/cancel
    for (const roleTok of [tok.seat, tok.lead, tok.collector, tok.reporter]) {
      assert.equal((await call('/api/claude-auth', { token: roleTok })).status, 403);
      assert.equal((await call('/api/claude-auth/box-a/start', { method: 'POST', token: roleTok, body: {} })).status, 403);
      assert.equal((await call('/api/claude-auth/box-a/complete', { method: 'POST', token: roleTok, body: { attemptId: 'x', code: '12345678' } })).status, 403);
    }
    assert.equal((await call('/api/claude-auth')).status, 401);
    // Foreman GET /api/exceptions must also omit claudeAuth (L2)
    const exLead = await (await call('/api/exceptions', { token: tok.lead })).json();
    assert.equal(exLead.claudeAuth, undefined);

    // 3. L6: Short list (/) shows due Renew card for box-a (5 days left), NOT for box-b (20 days left)
    const homeHtml = await (await call('/', { cookie })).text();
    assert.match(homeHtml, /data-renew-box="box-a"/);
    assert.match(homeHtml, /2027-01-16 18:56Z/);
    assert.doesNotMatch(homeHtml, /data-renew-box="box-b"/);
    // Setup (/grants) lists both boxes' dates
    const grantsHtml = await (await call('/grants', { cookie })).text();
    assert.match(grantsHtml, /box-a/);
    assert.match(grantsHtml, /box-b/);

    // Tick pages once via ntfy with count only (never box names or secrets)
    await s.app.tick();
    assert.equal(pages.length, 1);
    assert.match(pages[0].title, /Claude sign-in/i);
    assert.ok(!pages[0].message.includes('box-a'));
    await s.app.tick();
    assert.equal(pages.length, 1, 'should not re-page within 24h');

    // 4. Transport guard: plain HTTP from LAN IP (192.168.1.50) is refused (403 transport_not_encrypted)
    currentClientIp = '192.168.1.50';
    const lanCardHtml = await (await call('/', { cookie })).text();
    assert.match(lanCardHtml, /NetBird mesh or HTTPS/i);
    const lanStart = await call('/api/claude-auth/box-a/start', { method: 'POST', cookie, origin: PUBLIC, body: {} });
    assert.equal(lanStart.status, 403);
    assert.equal((await lanStart.json()).code, 'transport_not_encrypted');

    // Back to CGNAT mesh IP -> start + complete succeeds!
    currentClientIp = '100.64.0.5';
    const startRes = await call('/api/claude-auth/box-a/start', { method: 'POST', cookie, origin: PUBLIC, body: {} });
    assert.equal(startRes.status, 200);
    assert.equal(startRes.headers.get('cache-control'), 'no-store');
    const started = await startRes.json();
    assert.equal(started.ok, true);
    assert.equal(started.url, 'https://claude.ai/oauth/authorize?z-uniqueLink998877');
    assert.ok(started.attemptId);

    const completeRes = await call('/api/claude-auth/box-a/complete', {
      method: 'POST',
      cookie,
      origin: PUBLIC,
      body: { attemptId: started.attemptId, code: 'real-flow-code-998877#state42' },
    });
    assert.equal(completeRes.status, 200);
    const done = await completeRes.json();
    assert.equal(done.ok, true);
    assert.equal(done.loggedIn, true);
    assert.equal(done.expiresAt, Date.parse('2027-02-16T18:56:13.000Z'));

    // Single-use: replaying attemptId is refused (409)
    const replay = await call('/api/claude-auth/box-a/complete', {
      method: 'POST',
      cookie,
      origin: PUBLIC,
      body: { attemptId: started.attemptId, code: 'real-flow-code-998877#state42' },
    });
    assert.equal(replay.status, 409);

    // 5. L5: Short list closes due card and shows green confirmation strip with new expiry date
    const afterHome = await (await call('/', { cookie })).text();
    assert.doesNotMatch(afterHome, /data-renew-box="box-a"/);
    assert.match(afterHome, /Renewed.*box-a.*2027-02-16 18:56Z/i);

    // 6. L1 ironclad proof: zero occurrence of URL, code, attemptId, or helper token in DB, backup, or logs!
    const backup = exportBackup(s.app.store).text;
    const allEvents = JSON.stringify(s.app.store.allEvents());
    const allClaudeRows = JSON.stringify(s.app.store.claudeAuth.all());
    const allLogs = logs.join('\n');
    for (const secret of [started.url, started.attemptId, 'real-flow-code-998877#state42', helperTok]) {
      assert.ok(!backup.includes(secret), `backup must never contain ${secret}`);
      assert.ok(!allEvents.includes(secret), `events must never contain ${secret}`);
      assert.ok(!allClaudeRows.includes(secret), `claude_auth table must never contain ${secret}`);
      assert.ok(!allLogs.includes(secret), `logs must never contain ${secret}`);
    }
    assert.ok(!backup.includes('box-a'), 'sensor table claude_auth must not travel in backup');
  } finally {
    if (s) await s.close();
    await helper.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('board security edges: malicious helper URL rejected, cancel clears attempt, meshUrl sameOrigin works, and collector script posts dates only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-renew-edges-'));
  const tokenFile = join(dir, 'box-a.token');
  const helperTok = 'm'.repeat(48);
  writeFileSync(tokenFile, helperTok + '\n', { mode: 0o600 });

  const nowMs = Date.parse('2027-01-11T12:00:00Z');
  const stub = makeStubClaude(dir, {
    initialExpiry: '2027-01-16T18:56:13.000Z',
    renewedExpiry: '2027-02-16T18:56:13.000Z',
    expectedCode: 'edge-code-12345678',
    authorizeUrl: 'https://claude.ai/oauth/authorize?z-edgeToken12345',
  });
  const helper = makeHelperServer({
    bind: '127.0.0.1',
    port: 0,
    tokenFile,
    configDir: join(dir, 'cfg'),
    claudeCmd: [process.execPath, stub.scriptPath],
    now: () => nowMs,
    log: () => {},
  });
  const hAddr = await helper.listen();
  const helperUrl = `http://127.0.0.1:${hAddr.port}`;

  let spoofUrl = null;
  let spoofComplete = null;
  let s = null;
  try {
    const booted = await bootBoard(
      {
        claudeAuth: {
          warnDays: 7,
          requireMeshOrHttps: true,
          meshUrl: 'http://100.64.0.1:8150',
          boxes: [{ box: 'box-a', url: helperUrl, tokenFile }],
        },
      },
      {
        now: () => nowMs,
        clientIp: () => '100.64.0.2',
        fetch: async (url, init) => {
          if (spoofUrl && String(url).endsWith('/start')) {
            return new Response(JSON.stringify({ ok: true, attemptId: 'a'.repeat(32), url: spoofUrl }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          if (spoofComplete && String(url).endsWith('/complete')) {
            return new Response(JSON.stringify(spoofComplete), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return globalThis.fetch(url, init);
        },
      },
    );
    s = booted.s;
    const { base, tok, cookie, call } = booted;

    // 0. Fail-closed checks (codex L8 findings):
    // 0a. loggedIn:true with expiresAt:null is treated as due (unknownExpiry) and NOT green "ok" on /grants
    const nullExpPost = await call('/api/claude-auth', {
      method: 'POST',
      token: tok.collector,
      body: { boxes: [{ box: 'box-a', loggedIn: true, expiresAt: null, checkedAt: nowMs }] },
    });
    assert.equal(nullExpPost.status, 200);
    const caView = await (await call('/api/claude-auth', { cookie })).json();
    assert.equal(caView.boxes[0].due, true);
    assert.equal(caView.boxes[0].unknownExpiry, true);
    const grantsNull = await (await call('/grants', { cookie })).text();
    assert.match(grantsNull, /no expiry date/i);
    assert.doesNotMatch(grantsNull, /<span class="pill ok">ok<\/span>/);

    // 0b. Complete must fail closed (502 status_unverified) if helper returns loggedIn:false, expiresAt:null, or past/far-future expiry
    for (const badComplete of [
      { ok: true, loggedIn: false, expiresAt: null, checkedAt: nowMs },
      { ok: true, loggedIn: true, expiresAt: null, checkedAt: nowMs },
      { ok: true, loggedIn: true, expiresAt: nowMs - 1000, checkedAt: nowMs },
      { ok: true, loggedIn: true, expiresAt: Date.parse('2099-01-01T00:00:00Z'), checkedAt: nowMs },
    ]) {
      const s0 = await (await call('/api/claude-auth/box-a/start', { method: 'POST', cookie, origin: PUBLIC, body: {} })).json();
      spoofComplete = badComplete;
      const c0 = await call('/api/claude-auth/box-a/complete', {
        method: 'POST',
        cookie,
        origin: PUBLIC,
        body: { attemptId: s0.attemptId, code: 'edge-code-12345678' },
      });
      assert.equal(c0.status, 502, `expected 502 for ${JSON.stringify(badComplete)}`);
      assert.equal((await c0.json()).code, 'status_unverified');
    }
    spoofComplete = null;
    // 0c. Renewal must fail closed (502 status_unverified) when new expiry does not advance past previous expiry (e.g. 20 days left)
    const prevExp = nowMs + 20 * DAY;
    assert.equal((await call('/api/claude-auth', {
      method: 'POST',
      token: tok.collector,
      body: { boxes: [{ box: 'box-a', loggedIn: true, expiresAt: prevExp, checkedAt: nowMs + 1000 }] },
    })).status, 200);
    for (const staleExp of [prevExp, prevExp - DAY]) {
      const sStale = await (await call('/api/claude-auth/box-a/start', { method: 'POST', cookie, origin: PUBLIC, body: {} })).json();
      spoofComplete = { ok: true, loggedIn: true, expiresAt: staleExp, checkedAt: nowMs + 2000 };
      const cStale = await call('/api/claude-auth/box-a/complete', {
        method: 'POST',
        cookie,
        origin: PUBLIC,
        body: { attemptId: sStale.attemptId, code: 'edge-code-12345678' },
      });
      assert.equal(cStale.status, 502);
      assert.equal((await cStale.json()).code, 'status_unverified');
    }
    spoofComplete = null;
    // Direct app.recordClaudeRenew guard also refuses unverified / non-advancing values
    assert.equal(s.app.recordClaudeRenew('box-a', { loggedIn: false, expiresAt: null }, nowMs).ok, false);
    assert.equal(s.app.recordClaudeRenew('box-a', { loggedIn: true, expiresAt: prevExp }, nowMs).ok, false);
    // Verify none of those unverified or non-advancing completes marked box-a as renewed
    const afterBadHome = await (await call('/', { cookie })).text();
    assert.doesNotMatch(afterBadHome, /class="strip">Renewed Claude sign-in/i);

    // 1. Malicious helper URLs (wrong origin, javascript:) are refused with 502
    for (const bad of ['https://evil.example/oauth/authorize?x=1', 'javascript:alert(1)', 'https://claude.ai/other?x=1']) {
      spoofUrl = bad;
      const r = await call('/api/claude-auth/box-a/start', { method: 'POST', cookie, origin: PUBLIC, body: {} });
      assert.equal(r.status, 502, `expected 502 for spoofed url ${bad}`);
    }
    spoofUrl = null;

    // 2. Cancel removes attempt on both board and helper; subsequent complete is 409
    const st = await (await call('/api/claude-auth/box-a/start', { method: 'POST', cookie, origin: PUBLIC, body: {} })).json();
    assert.equal(st.ok, true);
    const can = await call('/api/claude-auth/box-a/cancel', { method: 'POST', cookie, origin: PUBLIC, body: { attemptId: st.attemptId } });
    assert.equal(can.status, 200);
    const afterCan = await call('/api/claude-auth/box-a/complete', {
      method: 'POST',
      cookie,
      origin: PUBLIC,
      body: { attemptId: st.attemptId, code: 'edge-code-12345678' },
    });
    assert.equal(afterCan.status, 409);

    // 3. meshUrl sameOrigin: matching Host + Origin succeeds, mismatched Host is 403 cross_origin
    const badHost = await call('/api/claude-auth/box-a/start', {
      method: 'POST',
      cookie,
      origin: 'http://100.64.0.1:8150',
      body: {},
    });
    assert.equal(badHost.status, 403);
    assert.equal((await badHost.json()).code, 'cross_origin');

    // 4. Collector CLI script (--config mode) posts dates-only readings from helper to board
    const colTokFile = join(dir, 'collector.token');
    writeFileSync(colTokFile, tok.collector + '\n', { mode: 0o600 });
    const cfgFile = join(dir, 'muster.config.json');
    writeFileSync(cfgFile, JSON.stringify({
      claudeAuth: { boxes: [{ box: 'box-a', url: helperUrl, tokenFile }] },
    }));
    // Use async execFile so the in-process helper HTTP server stays responsive on the event loop
    const { stdout: dryOut } = await execFileAsync(process.execPath, [
      join(process.cwd(), 'scripts', 'claude-expiry-collector.mjs'),
      '--config', cfgFile,
      '--dry-run',
    ], {
      env: { ...process.env, MUSTER_URL: base, MUSTER_TOKEN_FILE: colTokFile },
      encoding: 'utf8',
    });
    assert.match(dryOut, /box-a:2027-01-16T18:56:13\.000Z/);
    assert.ok(!dryOut.includes(helperTok));
    assert.ok(!dryOut.includes('sk-ant'));
  } finally {
    if (s) await s.close();
    await helper.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('helper fail-closed: /complete returns 502 status_unverified if post-login status has no valid future expiry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-helper-failclosed-'));
  const tokenFile = join(dir, 'helper.token');
  const tok = 'f'.repeat(48);
  writeFileSync(tokenFile, tok + '\n', { mode: 0o600 });
  const stub = makeStubClaude(dir, {
    initialExpiry: '2027-01-16T18:56:13.000Z',
    renewedExpiry: null, // simulates post-login status omitting expiry!
    expectedCode: 'valid-code-no-expiry-1234',
  });
  const h = makeHelperServer({
    bind: '127.0.0.1',
    port: 0,
    tokenFile,
    configDir: join(dir, 'empty-cfg'),
    claudeCmd: [process.execPath, stub.scriptPath],
    now: () => Date.parse('2027-01-11T12:00:00Z'),
    log: () => {},
  });
  const addr = await h.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    const st = await (await fetch(base + '/start', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
      body: '{}',
    })).json();
    const comp = await fetch(base + '/complete', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ attemptId: st.attemptId, code: 'valid-code-no-expiry-1234' }),
    });
    assert.equal(comp.status, 502);
    assert.equal((await comp.json()).code, 'status_unverified');
  } finally {
    await h.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('helper fail-closed: /complete returns 502 status_unverified when expiry does not advance past pre-login expiry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-helper-noadvance-'));
  const tokenFile = join(dir, 'helper.token');
  const tok = 'n'.repeat(48);
  writeFileSync(tokenFile, tok + '\n', { mode: 0o600 });
  const sameExp = '2027-01-31T12:00:00.000Z'; // 20 days left, unchanged after login
  const stub = makeStubClaude(dir, {
    initialExpiry: sameExp,
    renewedExpiry: sameExp,
    expectedCode: 'valid-code-same-expiry-1234',
  });
  const h = makeHelperServer({
    bind: '127.0.0.1',
    port: 0,
    tokenFile,
    configDir: join(dir, 'empty-cfg'),
    claudeCmd: [process.execPath, stub.scriptPath],
    now: () => Date.parse('2027-01-11T12:00:00Z'),
    log: () => {},
  });
  const addr = await h.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    const st = await (await fetch(base + '/start', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
      body: '{}',
    })).json();
    const comp = await fetch(base + '/complete', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ attemptId: st.attemptId, code: 'valid-code-same-expiry-1234' }),
    });
    assert.equal(comp.status, 502);
    assert.equal((await comp.json()).code, 'status_unverified');
  } finally {
    await h.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('board + helper start-time baseline: unchanged expiry with no board row fails 502, and mid-renew collector race still succeeds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-baseline-race-'));
  const tokenFile = join(dir, 'helper.token');
  const tok = 'r'.repeat(48);
  writeFileSync(tokenFile, tok + '\n', { mode: 0o600 });
  const nowMs = Date.parse('2027-01-11T12:00:00Z');

  // Case A: no board row yet, helper has unchanged expiry (20 days left) -> 502 status_unverified
  const sameExp = '2027-01-31T12:00:00.000Z';
  const stubSame = makeStubClaude(dir, {
    initialExpiry: sameExp,
    renewedExpiry: sameExp,
    expectedCode: 'no-row-unchanged-code-1234',
  });
  const helperSame = makeHelperServer({
    bind: '127.0.0.1',
    port: 0,
    tokenFile,
    configDir: join(dir, 'cfg-a'),
    claudeCmd: [process.execPath, stubSame.scriptPath],
    now: () => nowMs,
    log: () => {},
  });
  const hSameAddr = await helperSame.listen();

  // Case B: real renewal where collector posts the new Feb 16 expiry between helper completion and board recording
  const oldExp = '2027-01-16T18:56:13.000Z';
  const newExp = '2027-02-16T18:56:13.000Z';
  const dirB = join(dir, 'b');
  mkdirSync(dirB, { recursive: true });
  const stubRace = makeStubClaude(dirB, {
    initialExpiry: oldExp,
    renewedExpiry: newExp,
    expectedCode: 'collector-race-code-5678',
  });
  const helperRace = makeHelperServer({
    bind: '127.0.0.1',
    port: 0,
    tokenFile,
    configDir: join(dir, 'cfg-b'),
    claudeCmd: [process.execPath, stubRace.scriptPath],
    now: () => nowMs,
    log: () => {},
  });
  const hRaceAddr = await helperRace.listen();

  let s = null;
  let triggerCollectorRace = false;
  let collectorTok = '';
  let boardBase = '';
  try {
    const booted = await bootBoard(
      {
        claudeAuth: {
          warnDays: 7,
          requireMeshOrHttps: true,
          boxes: [
            { box: 'box-norow', url: `http://127.0.0.1:${hSameAddr.port}`, tokenFile },
            { box: 'box-race', url: `http://127.0.0.1:${hRaceAddr.port}`, tokenFile },
          ],
        },
      },
      {
        now: () => nowMs,
        clientIp: () => '100.64.0.5',
        fetch: async (url, init) => {
          const res = await globalThis.fetch(url, init);
          if (triggerCollectorRace && String(url).endsWith('/complete')) {
            triggerCollectorRace = false;
            // Collector lands the newly renewed expiry BEFORE board records the helper response!
            const rCol = await globalThis.fetch(boardBase + '/api/claude-auth', {
              method: 'POST',
              headers: { Authorization: 'Bearer ' + collectorTok, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                boxes: [{ box: 'box-race', loggedIn: true, expiresAt: Date.parse(newExp), checkedAt: nowMs + 500 }],
              }),
            });
            assert.equal(rCol.status, 200);
          }
          return res;
        },
      },
    );
    s = booted.s;
    boardBase = booted.base;
    collectorTok = booted.tok.collector;
    const { cookie, call } = booted;

    // A: box-norow has NO board row yet; helper returns unchanged expiry -> 502 status_unverified, never renewed
    assert.equal(s.app.store.claudeAuth.get('box-norow'), null);
    const stA = await (await call('/api/claude-auth/box-norow/start', { method: 'POST', cookie, origin: PUBLIC, body: {} })).json();
    const compA = await call('/api/claude-auth/box-norow/complete', {
      method: 'POST',
      cookie,
      origin: PUBLIC,
      body: { attemptId: stA.attemptId, code: 'no-row-unchanged-code-1234' },
    });
    assert.equal(compA.status, 502);
    assert.equal((await compA.json()).code, 'status_unverified');
    assert.equal(s.app.store.claudeAuth.get('box-norow'), null);

    // B: box-race starts at oldExp; collector posts newExp mid-complete; board compares against start-time baseline (oldExp) and succeeds 200!
    assert.equal((await call('/api/claude-auth', {
      method: 'POST',
      token: collectorTok,
      body: { boxes: [{ box: 'box-race', loggedIn: true, expiresAt: Date.parse(oldExp), checkedAt: nowMs }] },
    })).status, 200);
    const stB = await (await call('/api/claude-auth/box-race/start', { method: 'POST', cookie, origin: PUBLIC, body: {} })).json();
    triggerCollectorRace = true;
    const compB = await call('/api/claude-auth/box-race/complete', {
      method: 'POST',
      cookie,
      origin: PUBLIC,
      body: { attemptId: stB.attemptId, code: 'collector-race-code-5678' },
    });
    assert.equal(compB.status, 200);
    const doneB = await compB.json();
    assert.equal(doneB.ok, true);
    assert.equal(doneB.expiresAt, Date.parse(newExp));
    const rowB = s.app.store.claudeAuth.get('box-race');
    assert.equal(rowB.previousExpiresAt, Date.parse(oldExp));
    assert.ok(Number.isFinite(rowB.renewedAt));
  } finally {
    if (s) await s.close();
    await helperSame.close();
    await helperRace.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('helper fail-closed pre-status: /start fails 502 on status error or loggedIn:true without expiry, and allows confirmed loggedIn:false', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-helper-prestatus-'));
  const tokenFile = join(dir, 'helper.token');
  const tok = 'p'.repeat(48);
  writeFileSync(tokenFile, tok + '\n', { mode: 0o600 });
  const modeFile = join(dir, 'mode.txt');
  const scriptPath = join(dir, 'fake-claude-pre.mjs');
  writeFileSync(scriptPath, `
import { readFileSync, writeFileSync } from 'node:fs';
const modeFile = ${JSON.stringify(modeFile)};
const args = process.argv.slice(2);
const mode = readFileSync(modeFile, 'utf8').trim();
if (args[0] === 'auth' && args[1] === 'status') {
  if (mode === 'error') { process.stderr.write('boom\\n'); process.exit(2); }
  if (mode === 'no-expiry') { console.log(JSON.stringify({ loggedIn: true, loginExpiresAt: null })); process.exit(0); }
  if (mode === 'logged-out') { console.log(JSON.stringify({ loggedIn: false })); process.exit(1); }
  if (mode === 'no-identity') { console.log(JSON.stringify({ loggedIn: true, loginExpiresAt: '2027-01-16T18:56:13.000Z' })); process.exit(0); }
  if (mode === 'email-only') { console.log(JSON.stringify({ loggedIn: true, email: 'only@example.invalid', loginExpiresAt: '2027-01-16T18:56:13.000Z' })); process.exit(0); }
  if (mode === 'org-only') { console.log(JSON.stringify({ loggedIn: true, orgId: 'org-only-1', loginExpiresAt: '2027-01-16T18:56:13.000Z' })); process.exit(0); }
  if (mode === 'logged-in') { console.log(JSON.stringify({ loggedIn: true, email: 'pre@example.invalid', orgId: 'org-pre-1', loginExpiresAt: '2027-02-16T18:56:13.000Z' })); process.exit(0); }
}
if (args[0] === 'auth' && args[1] === 'login' && args[2] === '--claudeai') {
  process.stdout.write('https://claude.ai/oauth/authorize?z-preStatusOk123\\nPaste code here if prompted > ');
  process.stdin.setEncoding('utf8');
  let buf = '';
  process.stdin.on('data', (c) => {
    buf += c;
    if (!buf.includes('\\n')) return;
    const code = buf.trim();
    if (code === 'post-email-only') writeFileSync(modeFile, 'email-only');
    else if (code === 'post-org-only') writeFileSync(modeFile, 'org-only');
    else writeFileSync(modeFile, 'logged-in');
    process.exit(0);
  });
}
`);
  const h = makeHelperServer({
    bind: '127.0.0.1',
    port: 0,
    tokenFile,
    configDir: join(dir, 'empty-cfg'),
    claudeCmd: [process.execPath, scriptPath],
    now: () => Date.parse('2027-01-11T12:00:00Z'),
    log: () => {},
  });
  const addr = await h.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const post = (p, body = {}) => fetch(base + p, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    // 1. Pre-status command error -> /start fails closed 502 status_failed
    writeFileSync(modeFile, 'error');
    const rErr = await post('/start');
    assert.equal(rErr.status, 502);
    assert.equal((await rErr.json()).code, 'status_failed');

    // 2. Pre-status loggedIn:true with null expiry -> /start fails closed 502 status_unverified
    writeFileSync(modeFile, 'no-expiry');
    const rNoExp = await post('/start');
    assert.equal(rNoExp.status, 502);
    assert.equal((await rNoExp.json()).code, 'status_unverified');

    // 2b. Pre-status loggedIn:true with missing identity, email-only, or org-only -> /start fails closed 502 status_unverified
    for (const badMode of ['no-identity', 'email-only', 'org-only']) {
      writeFileSync(modeFile, badMode);
      const rBadId = await post('/start');
      assert.equal(rBadId.status, 502, `expected 502 for ${badMode}`);
      assert.equal((await rBadId.json()).code, 'status_unverified');
    }

    // 2c. Post-login email-only or org-only -> /complete fails closed 502 status_unverified
    for (const postCode of ['post-email-only', 'post-org-only']) {
      writeFileSync(modeFile, 'logged-out');
      const rStart = await post('/start');
      assert.equal(rStart.status, 200);
      const stBad = await rStart.json();
      const rPostBad = await post('/complete', { attemptId: stBad.attemptId, code: postCode });
      assert.equal(rPostBad.status, 502, `expected 502 for ${postCode}`);
      assert.equal((await rPostBad.json()).code, 'status_unverified');
    }

    // 3. Confirmed loggedIn:false -> /start succeeds (null baseline allowed) and /complete succeeds to future expiry
    writeFileSync(modeFile, 'logged-out');
    const rOut = await post('/start');
    assert.equal(rOut.status, 200);
    const st = await rOut.json();
    const rComp = await post('/complete', { attemptId: st.attemptId, code: 'fresh-login-code-1234' });
    assert.equal(rComp.status, 200);
    const done = await rComp.json();
    assert.equal(done.loggedIn, true);
    assert.equal(done.expiresAt, Date.parse('2027-02-16T18:56:13.000Z'));
  } finally {
    await h.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('helper /start enforces a single shared deadline across pre-status and login link wait', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-helper-deadline-'));
  const tokenFile = join(dir, 'helper.token');
  const tok = 'd'.repeat(48);
  writeFileSync(tokenFile, tok + '\n', { mode: 0o600 });
  const scriptPath = join(dir, 'slow-claude.mjs');
  writeFileSync(scriptPath, `
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'status') {
  setTimeout(() => { console.log(JSON.stringify({ loggedIn: false })); process.exit(1); }, 650);
} else if (args[0] === 'auth' && args[1] === 'login') {
  setTimeout(() => { process.stdout.write('https://claude.ai/oauth/authorize?z-tooLate123\\n'); }, 800);
}
`);
  const h = makeHelperServer({
    bind: '127.0.0.1',
    port: 0,
    tokenFile,
    configDir: join(dir, 'empty-cfg'),
    claudeCmd: [process.execPath, scriptPath],
    startTimeoutMs: 1100, // 650ms pre-status + 800ms login = 1450ms > 1100ms shared budget
    log: () => {},
  });
  const addr = await h.listen();
  try {
    const t0 = Date.now();
    const res = await fetch(`http://127.0.0.1:${addr.port}/start`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
      body: '{}',
    });
    const elapsed = Date.now() - t0;
    assert.equal(res.status, 504);
    assert.equal((await res.json()).code, 'start_timeout');
    assert.ok(elapsed < 1800, `expected shared deadline timeout near 1100ms, took ${elapsed}ms`);
  } finally {
    await h.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T421 same-account guard: same account passes, different email/org returns 502 account_changed (no double-renew ratify, recovery works), signed-out start passes, and zero identity leaves box', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-t421-acct-'));
  const tokenFile = join(dir, 'helper.token');
  const tok = 'a'.repeat(48);
  writeFileSync(tokenFile, tok + '\n', { mode: 0o600 });
  const nowMs = Date.parse('2027-01-11T12:00:00Z');

  function makeAccountStub(subDir, initialState) {
    mkdirSync(subDir, { recursive: true });
    const stateFile = join(subDir, 'acct-state.json');
    writeFileSync(stateFile, JSON.stringify(initialState));
    const scriptPath = join(subDir, 'fake-claude-acct.mjs');
    writeFileSync(scriptPath, `
import { readFileSync, writeFileSync } from 'node:fs';
const stateFile = ${JSON.stringify(stateFile)};
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'status') {
  const st = JSON.parse(readFileSync(stateFile, 'utf8'));
  console.log(JSON.stringify(st));
  process.exit(st.loggedIn ? 0 : 1);
}
if (args[0] === 'auth' && args[1] === 'login' && args[2] === '--claudeai') {
  process.stdout.write('https://claude.ai/oauth/authorize?z-t421Token12345\\nPaste code here if prompted > ');
  process.stdin.setEncoding('utf8');
  let buf = '';
  process.stdin.on('data', (c) => {
    buf += c;
    if (!buf.includes('\\n')) return;
    const code = buf.trim();
    const outcomes = {
      'code-alice-same-org': { loggedIn: true, email: 'ALICE@Example.Invalid', orgId: 'org-1111', orgName: 'Renamed Org', loginExpiresAt: '2027-02-16T18:56:13.000Z' },
      'code-bob-other-email': { loggedIn: true, email: 'bob@example.invalid', orgId: 'org-1111', orgName: 'Alice Org', loginExpiresAt: '2027-02-18T18:56:13.000Z' },
      'code-alice-other-org': { loggedIn: true, email: 'alice@example.invalid', orgId: 'org-2222', orgName: 'Other Org', loginExpiresAt: '2027-02-19T18:56:13.000Z' },
      'code-alice-recover': { loggedIn: true, email: 'alice@example.invalid', orgId: 'org-1111', orgName: 'Alice Org', loginExpiresAt: '2027-02-20T18:56:13.000Z' },
      'code-carol-from-out': { loggedIn: true, email: 'carol@example.invalid', orgId: 'org-3333', orgName: 'Carol Org', loginExpiresAt: '2027-02-21T18:56:13.000Z' },
    };
    if (!Object.hasOwn(outcomes, code)) { process.exit(1); }
    writeFileSync(stateFile, JSON.stringify(outcomes[code]));
    process.exit(0);
  });
}
`);
    return { scriptPath, stateFile };
  }

  const helperLogs = [];
  const stubSame = makeAccountStub(join(dir, 'same'), {
    loggedIn: true,
    email: 'alice@example.invalid',
    orgId: 'org-1111',
    orgName: 'Alice Org',
    loginExpiresAt: '2027-01-16T18:56:13.000Z',
  });
  const stubDiff = makeAccountStub(join(dir, 'diff'), {
    loggedIn: true,
    email: 'alice@example.invalid',
    orgId: 'org-1111',
    orgName: 'Alice Org',
    loginExpiresAt: '2027-01-16T18:56:13.000Z',
  });
  const stubOut = makeAccountStub(join(dir, 'out'), {
    loggedIn: false,
    loginExpiresAt: null,
  });

  const hSame = makeHelperServer({ bind: '127.0.0.1', port: 0, tokenFile, lockFile: join(dir, 'same', 'mismatch.lock'), configDir: join(dir, 'cfg-same'), claudeCmd: [process.execPath, stubSame.scriptPath], now: () => nowMs, log: (m) => helperLogs.push(String(m)) });
  const hDiff = makeHelperServer({ bind: '127.0.0.1', port: 0, tokenFile, lockFile: join(dir, 'diff', 'mismatch.lock'), configDir: join(dir, 'cfg-diff'), claudeCmd: [process.execPath, stubDiff.scriptPath], now: () => nowMs, log: (m) => helperLogs.push(String(m)) });
  const hOut = makeHelperServer({ bind: '127.0.0.1', port: 0, tokenFile, lockFile: join(dir, 'out', 'mismatch.lock'), configDir: join(dir, 'cfg-out'), claudeCmd: [process.execPath, stubOut.scriptPath], now: () => nowMs, log: (m) => helperLogs.push(String(m)) });
  const aSame = await hSame.listen();
  const aDiff = await hDiff.listen();
  const aOut = await hOut.listen();

  let s = null;
  try {
    const booted = await bootBoard(
      {
        claudeAuth: {
          warnDays: 7,
          requireMeshOrHttps: true,
          boxes: [
            { box: 'box-same', url: `http://127.0.0.1:${aSame.port}`, tokenFile },
            { box: 'box-diff', url: `http://127.0.0.1:${aDiff.port}`, tokenFile },
            { box: 'box-out', url: `http://127.0.0.1:${aOut.port}`, tokenFile },
          ],
        },
      },
      { now: () => nowMs, clientIp: () => '100.64.0.5' },
    );
    s = booted.s;
    const { tok: bTok, cookie, call, logs } = booted;

    assert.equal((await call('/api/claude-auth', {
      method: 'POST',
      token: bTok.collector,
      body: {
        boxes: [
          { box: 'box-same', loggedIn: true, expiresAt: Date.parse('2027-01-16T18:56:13Z'), checkedAt: nowMs },
          { box: 'box-diff', loggedIn: true, expiresAt: Date.parse('2027-01-16T18:56:13Z'), checkedAt: nowMs },
          { box: 'box-out', loggedIn: false, expiresAt: null, checkedAt: nowMs },
        ],
      },
    })).status, 200);

    // L3: signed-out card says signed out / any account without naming any account
    const preHome = await (await call('/', { cookie })).text();
    assert.match(preHome, /Signed out \(no prior account; any Claude account will be accepted\)/i);

    // 1. Same account (case-insensitive email + same orgId despite orgName display rename) -> 200
    const s1 = await (await call('/api/claude-auth/box-same/start', { method: 'POST', cookie, origin: PUBLIC, body: {} })).json();
    assert.equal(s1.ok, true);
    assert.equal(s1.wasSignedOut, false);
    const c1Res = await call('/api/claude-auth/box-same/complete', {
      method: 'POST', cookie, origin: PUBLIC, body: { attemptId: s1.attemptId, code: 'code-alice-same-org' },
    });
    assert.equal(c1Res.status, 200);
    const c1 = await c1Res.json();
    assert.equal(c1.ok, true);
    assert.equal(c1.wasSignedOut, false);
    assert.equal(c1.expiresAt, Date.parse('2027-02-16T18:56:13.000Z'));

    // 2. Different email -> 502 account_changed, plain message naming account changed, board NOT marked renewed
    const s2 = await (await call('/api/claude-auth/box-diff/start', { method: 'POST', cookie, origin: PUBLIC, body: {} })).json();
    const c2Res = await call('/api/claude-auth/box-diff/complete', {
      method: 'POST', cookie, origin: PUBLIC, body: { attemptId: s2.attemptId, code: 'code-bob-other-email' },
    });
    assert.equal(c2Res.status, 502);
    const c2 = await c2Res.json();
    assert.equal(c2.ok, false);
    assert.equal(c2.code, 'account_changed');
    assert.match(c2.message, /different Claude account/i);
    assert.equal(s.app.store.claudeAuth.get('box-diff').expiresAt, Date.parse('2027-01-16T18:56:13Z'));
    assert.equal(s.app.store.claudeAuth.get('box-diff').renewedAt, undefined);

    // 2b. While locked after account_changed, GET /status withholds wrong account's expiry (502 account_changed),
    // so collector cannot post the wrong account's expiry and turn the board green!
    const lockedStatusRes = await fetch(`http://127.0.0.1:${aDiff.port}/status`, {
      headers: { Authorization: 'Bearer ' + tok },
    });
    assert.equal(lockedStatusRes.status, 502);
    const lockedStatusJson = await lockedStatusRes.json();
    assert.equal(lockedStatusJson.code, 'account_changed');
    assert.equal(lockedStatusJson.expiresAt, undefined);
    // Run the real collector script against both box-same and locked box-diff -> posts box-same, skips box-diff, reload stays non-green!
    const colTokFile = join(dir, 'col.tok');
    writeFileSync(colTokFile, bTok.collector + '\n', { mode: 0o600 });
    const colCfgFile = join(dir, 'col.config.json');
    writeFileSync(colCfgFile, JSON.stringify({
      claudeAuth: {
        boxes: [
          { box: 'box-same', url: `http://127.0.0.1:${aSame.port}`, tokenFile },
          { box: 'box-diff', url: `http://127.0.0.1:${aDiff.port}`, tokenFile },
        ],
      },
    }));
    const { stdout: colPostOut } = await execFileAsync(process.execPath, [
      join(process.cwd(), 'scripts', 'claude-expiry-collector.mjs'),
      '--config', colCfgFile,
    ], {
      env: { ...process.env, MUSTER_URL: booted.base, MUSTER_TOKEN_FILE: colTokFile },
      encoding: 'utf8',
    });
    assert.match(colPostOut, /posted 1 reading/);
    assert.ok(!colPostOut.includes('box-diff'), `collector must skip locked box-diff, got: ${colPostOut}`);
    const afterLockedHome = await (await call('/', { cookie })).text();
    assert.match(afterLockedHome, /data-renew-box="box-diff"/);
    assert.doesNotMatch(afterLockedHome, /2027-02-18/);
    const afterLockedGrants = await (await call('/grants', { cookie })).text();
    assert.doesNotMatch(afterLockedGrants, /2027-02-18/);

    // 2c. Double-renew ratification blocked: a second Renew with wrong account or wrong org STILL returns 502 account_changed
    const s2b = await (await call('/api/claude-auth/box-diff/start', { method: 'POST', cookie, origin: PUBLIC, body: {} })).json();
    const c2bRes = await call('/api/claude-auth/box-diff/complete', {
      method: 'POST', cookie, origin: PUBLIC, body: { attemptId: s2b.attemptId, code: 'code-alice-other-org' },
    });
    assert.equal(c2bRes.status, 502);
    assert.equal((await c2bRes.json()).code, 'account_changed');

    // 2d. Recovery with original account (alice + org-1111) succeeds 200 and clears mismatch lock (and /status works again)
    const s2c = await (await call('/api/claude-auth/box-diff/start', { method: 'POST', cookie, origin: PUBLIC, body: {} })).json();
    const c2cRes = await call('/api/claude-auth/box-diff/complete', {
      method: 'POST', cookie, origin: PUBLIC, body: { attemptId: s2c.attemptId, code: 'code-alice-recover' },
    });
    assert.equal(c2cRes.status, 200);
    assert.equal((await c2cRes.json()).expiresAt, Date.parse('2027-02-20T18:56:13.000Z'));
    const unlockedStatusRes = await fetch(`http://127.0.0.1:${aDiff.port}/status`, {
      headers: { Authorization: 'Bearer ' + tok },
    });
    assert.equal(unlockedStatusRes.status, 200);
    assert.equal((await unlockedStatusRes.json()).expiresAt, Date.parse('2027-02-20T18:56:13.000Z'));

    // 3. Signed-out start (loggedIn: false) -> any account succeeds 200 with wasSignedOut: true
    const s3 = await (await call('/api/claude-auth/box-out/start', { method: 'POST', cookie, origin: PUBLIC, body: {} })).json();
    assert.equal(s3.ok, true);
    assert.equal(s3.wasSignedOut, true);
    const c3Res = await call('/api/claude-auth/box-out/complete', {
      method: 'POST', cookie, origin: PUBLIC, body: { attemptId: s3.attemptId, code: 'code-carol-from-out' },
    });
    assert.equal(c3Res.status, 200);
    const c3 = await c3Res.json();
    assert.equal(c3.ok, true);
    assert.equal(c3.wasSignedOut, true);
    assert.equal(c3.expiresAt, Date.parse('2027-02-21T18:56:13.000Z'));

    // L1: zero account email, orgId, orgName, or accountHash ever left the helper or entered responses/DB/backups/logs
    const allSurfaces = [
      JSON.stringify(s1), JSON.stringify(c1), JSON.stringify(s2), JSON.stringify(c2),
      JSON.stringify(s3), JSON.stringify(c3),
      JSON.stringify(s.app.store.claudeAuth.all()),
      JSON.stringify(s.app.store.allEvents()),
      exportBackup(s.app.store).text,
      logs.join('\n'),
      helperLogs.join('\n'),
      preHome,
    ].join('\n');
    for (const leak of ['alice@example.invalid', 'bob@example.invalid', 'carol@example.invalid', 'org-1111', 'org-2222', 'org-3333', 'Alice Org', 'Carol Org', 'accountHash']) {
      assert.ok(!allSurfaces.includes(leak), `account identity must never leave helper: found ${leak}`);
    }
  } finally {
    if (s) await s.close();
    await hSame.close();
    await hDiff.close();
    await hOut.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T421 mismatch lock persists across helper restart: 0600 file survives restart, /status stays 502 account_changed, restore deletes file, bad lock fails closed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-t421-lock-'));
  const tokenFile = join(dir, 'claude-renew.token');
  const lockPath = join(dir, 'claude-renew.mismatch.lock');
  const tok = 'k'.repeat(48);
  writeFileSync(tokenFile, tok + '\n', { mode: 0o600 });
  const nowMs = Date.parse('2027-01-11T12:00:00Z');
  const stateFile = join(dir, 'acct-state.json');
  const origState = {
    loggedIn: true,
    email: 'alice@example.invalid',
    orgId: 'org-1111',
    orgName: 'Alice Org',
    loginExpiresAt: '2027-01-16T18:56:13.000Z',
  };
  writeFileSync(stateFile, JSON.stringify(origState));
  const scriptPath = join(dir, 'fake-claude-lock.mjs');
  writeFileSync(scriptPath, `
import { readFileSync, writeFileSync } from 'node:fs';
const stateFile = ${JSON.stringify(stateFile)};
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'status') {
  const st = JSON.parse(readFileSync(stateFile, 'utf8'));
  console.log(JSON.stringify(st));
  process.exit(st.loggedIn ? 0 : 1);
}
if (args[0] === 'auth' && args[1] === 'login' && args[2] === '--claudeai') {
  process.stdout.write('https://claude.ai/oauth/authorize?z-lockRestart12345\\nPaste code here if prompted > ');
  process.stdin.setEncoding('utf8');
  let buf = '';
  process.stdin.on('data', (c) => {
    buf += c;
    if (!buf.includes('\\n')) return;
    const code = buf.trim();
    const outcomes = {
      'code-wrong-bob': { loggedIn: true, email: 'bob@example.invalid', orgId: 'org-1111', orgName: 'Alice Org', loginExpiresAt: '2027-02-18T18:56:13.000Z' },
      'code-wrong-org': { loggedIn: true, email: 'alice@example.invalid', orgId: 'org-2222', orgName: 'Other Org', loginExpiresAt: '2027-02-19T18:56:13.000Z' },
      'code-recover-alice': { loggedIn: true, email: 'alice@example.invalid', orgId: 'org-1111', orgName: 'Alice Org', loginExpiresAt: '2027-02-20T18:56:13.000Z' },
    };
    if (!Object.hasOwn(outcomes, code)) { process.exit(1); }
    writeFileSync(stateFile, JSON.stringify(outcomes[code]));
    process.exit(0);
  });
}
`);

  const helperLogs = [];
  const spawnHelper = () => makeHelperServer({
    bind: '127.0.0.1',
    port: 0,
    tokenFile,
    configDir: join(dir, 'cfg'),
    claudeCmd: [process.execPath, scriptPath],
    now: () => nowMs,
    log: (m) => helperLogs.push(String(m)),
  });

  const api = (port, method, path, body) => fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { Authorization: 'Bearer ' + tok, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  let h = null;
  try {
    assert.equal(existsSync(lockPath), false);

    // 1. Trigger account_changed -> creates 0600 lock file beside tokenFile
    h = spawnHelper();
    let addr = await h.listen();
    const s1 = await (await api(addr.port, 'POST', '/start', {})).json();
    const c1 = await api(addr.port, 'POST', '/complete', { attemptId: s1.attemptId, code: 'code-wrong-bob' });
    assert.equal(c1.status, 502);
    assert.equal((await c1.json()).code, 'account_changed');

    assert.equal(existsSync(lockPath), true, 'lock file must exist after account_changed');
    if (process.platform !== 'win32') {
      assert.equal(statSync(lockPath).mode & 0o777, 0o600, 'lock file mode must be 0600');
    }
    const rawLock = readFileSync(lockPath, 'utf8');
    const parsedLock = JSON.parse(rawLock);
    assert.match(parsedLock.accountHash, /^[0-9a-f]{64}$/);
    assert.equal(parsedLock.prevExpiresAt, Date.parse('2027-01-16T18:56:13.000Z'));
    for (const rawSecret of ['alice', 'bob', 'org-1111', 'example.invalid']) {
      assert.ok(!rawLock.toLowerCase().includes(rawSecret), `lock file must never store raw identity (${rawSecret})`);
    }

    // 2. Restart helper -> GET /status STILL gives 502 account_changed, and wrong-account /complete STILL fails
    await h.close();
    h = spawnHelper();
    addr = await h.listen();
    const stAfterRestart = await api(addr.port, 'GET', '/status');
    assert.equal(stAfterRestart.status, 502);
    const stAfterRestartText = await stAfterRestart.text();
    const stAfterRestartJson = JSON.parse(stAfterRestartText);
    assert.equal(stAfterRestartJson.code, 'account_changed');
    assert.equal(stAfterRestartJson.expiresAt, undefined);
    assert.ok(!stAfterRestartText.includes(parsedLock.accountHash), 'lock hash must never appear in /status body');

    const s2 = await (await api(addr.port, 'POST', '/start', {})).json();
    const c2 = await api(addr.port, 'POST', '/complete', { attemptId: s2.attemptId, code: 'code-wrong-org' });
    assert.equal(c2.status, 502);
    assert.equal((await c2.json()).code, 'account_changed');
    assert.equal(existsSync(lockPath), true);

    // 3. Restore via /complete removes the lock file and resumes 200 /status
    const s3 = await (await api(addr.port, 'POST', '/start', {})).json();
    const c3 = await api(addr.port, 'POST', '/complete', { attemptId: s3.attemptId, code: 'code-recover-alice' });
    assert.equal(c3.status, 200);
    assert.equal(existsSync(lockPath), false, 'restore via /complete must remove the lock file');
    const stRestored = await api(addr.port, 'GET', '/status');
    assert.equal(stRestored.status, 200);
    assert.equal((await stRestored.json()).expiresAt, Date.parse('2027-02-20T18:56:13.000Z'));

    // 4. External restore (SSH) after restart also clears and deletes the lock file on GET /status
    writeFileSync(stateFile, JSON.stringify(origState));
    const s4 = await (await api(addr.port, 'POST', '/start', {})).json();
    assert.equal((await api(addr.port, 'POST', '/complete', { attemptId: s4.attemptId, code: 'code-wrong-bob' })).status, 502);
    assert.equal(existsSync(lockPath), true);
    await h.close();
    h = spawnHelper();
    addr = await h.listen();
    assert.equal((await api(addr.port, 'GET', '/status')).status, 502);
    writeFileSync(stateFile, JSON.stringify({ ...origState, loginExpiresAt: '2027-02-22T18:56:13.000Z' }));
    const stExt = await api(addr.port, 'GET', '/status');
    assert.equal(stExt.status, 200);
    assert.equal((await stExt.json()).expiresAt, Date.parse('2027-02-22T18:56:13.000Z'));
    assert.equal(existsSync(lockPath), false, 'external restore must remove the lock file');
    await h.close();
    h = null;

    // 5. Corrupt or loose-permissioned lock file fails closed on startup, and write/read enforce 0600 on POSIX
    writeFileSync(lockPath, '{not-valid-json', { mode: 0o600 });
    assert.throws(() => spawnHelper(), /mismatch lock/i);
    if (process.platform !== 'win32') {
      writeFileSync(lockPath, rawLock, { mode: 0o600 });
      chmodSync(lockPath, 0o644);
      assert.throws(() => spawnHelper(), /0600/);
    }
    rmSync(lockPath, { force: true });

    // Platform-independent POSIX 0600 contract verification
    assert.equal(typeof helperMod.writeMismatchLockFile, 'function');
    assert.equal(typeof helperMod.readMismatchLockFile, 'function');
    let wroteOpts = null;
    let chmodMode = null;
    let renamed = false;
    helperMod.writeMismatchLockFile(lockPath, parsedLock, {
      platform: 'linux',
      write: (_p, _d, opts) => { wroteOpts = opts; },
      chmod: (_p, m) => { chmodMode = m; },
      rename: () => { renamed = true; },
      unlink: () => {},
    });
    assert.equal(wroteOpts.mode, 0o600);
    assert.equal(wroteOpts.flag, 'wx');
    assert.equal(chmodMode, 0o600);
    assert.equal(renamed, true);
    assert.throws(
      () => helperMod.readMismatchLockFile(lockPath, {
        platform: 'linux',
        lstat: () => ({ isSymbolicLink: () => false, isFile: () => true, mode: 0o100644 }),
        read: () => rawLock,
      }),
      /0600/,
    );
    assert.throws(
      () => helperMod.readMismatchLockFile(lockPath, {
        platform: 'linux',
        lstat: () => ({ isSymbolicLink: () => true, isFile: () => false, mode: 0o120777 }),
        read: () => rawLock,
      }),
      /regular file/i,
    );

    // Amended L1: helper logs never contain raw identity or lock hash
    const allLogs = helperLogs.join('\n').toLowerCase();
    for (const secret of ['alice', 'bob', 'org-1111', 'org-2222', parsedLock.accountHash]) {
      assert.ok(!allLogs.includes(secret), `helper log leaked ${secret}`);
    }
  } finally {
    if (h) await h.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T421 /status verification race guard: concurrent /status and /start during blocked post-login check expose no expiry and transition cleanly to 502 account_changed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-t421-race-'));
  const tokenFile = join(dir, 'claude-renew.token');
  const tok = 'w'.repeat(48);
  writeFileSync(tokenFile, tok + '\n', { mode: 0o600 });
  const nowMs = Date.parse('2027-01-11T12:00:00Z');
  const stateFile = join(dir, 'acct-state.json');
  const gateFile = join(dir, 'post-check.gate');
  const blockedFile = join(dir, 'post-check.blocked');
  writeFileSync(stateFile, JSON.stringify({
    switched: false,
    loggedIn: true,
    email: 'alice@example.invalid',
    orgId: 'org-1111',
    loginExpiresAt: '2027-01-16T18:56:13.000Z',
  }));
  writeFileSync(gateFile, 'hold');

  const scriptPath = join(dir, 'fake-claude-race.mjs');
  writeFileSync(scriptPath, `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const stateFile = ${JSON.stringify(stateFile)};
const gateFile = ${JSON.stringify(gateFile)};
const blockedFile = ${JSON.stringify(blockedFile)};
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'status') {
  const st = JSON.parse(readFileSync(stateFile, 'utf8'));
  let claimedGate = false;
  if (st.switched && existsSync(gateFile)) {
    try {
      writeFileSync(blockedFile, '1', { flag: 'wx' });
      claimedGate = true;
    } catch {
      claimedGate = false;
    }
  }
  const emit = () => {
    console.log(JSON.stringify(st));
    process.exit(st.loggedIn ? 0 : 1);
  };
  if (!claimedGate) {
    emit();
  } else {
    const t = setInterval(() => {
      if (!existsSync(gateFile)) {
        clearInterval(t);
        emit();
      }
    }, 15);
  }
}
if (args[0] === 'auth' && args[1] === 'login' && args[2] === '--claudeai') {
  process.stdout.write('https://claude.ai/oauth/authorize?z-raceGuard12345\\nPaste code here if prompted > ');
  process.stdin.setEncoding('utf8');
  let buf = '';
  process.stdin.on('data', (c) => {
    buf += c;
    if (!buf.includes('\\n')) return;
    // Login switches credentials to a different account immediately on code submission.
    writeFileSync(stateFile, JSON.stringify({
      switched: true,
      loggedIn: true,
      email: 'bob@example.invalid',
      orgId: 'org-1111',
      loginExpiresAt: '2027-02-18T18:56:13.000Z',
    }));
    process.exit(0);
  });
}
`);

  const h = makeHelperServer({
    bind: '127.0.0.1',
    port: 0,
    tokenFile,
    configDir: join(dir, 'cfg'),
    claudeCmd: [process.execPath, scriptPath],
    now: () => nowMs,
    log: () => {},
  });
  const addr = await h.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const req = (method, path, body) => fetch(base + path, {
    method,
    headers: { Authorization: 'Bearer ' + tok, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  try {
    const s1 = await (await req('POST', '/start', {})).json();
    // Kick off /complete; login switches to bob and post-login status blocks on gateFile.
    const compPromise = req('POST', '/complete', { attemptId: s1.attemptId, code: 'switch-to-bob-code-1234' });

    // Wait deterministically until /complete's post-login check is actively blocked.
    const waitStart = Date.now();
    while (!existsSync(blockedFile)) {
      if (Date.now() - waitStart > 5000) throw new Error('timed out waiting for post-login check to block');
      await new Promise((r) => setTimeout(r, 15));
    }

    // Concurrent GET /status during the verification window MUST NOT expose bob's expiry!
    const raceStatusRes = await req('GET', '/status');
    assert.equal(raceStatusRes.status, 503, 'GET /status must withhold status while /complete is verifying');
    const raceStatus = await raceStatusRes.json();
    assert.equal(raceStatus.ok, false);
    assert.equal(raceStatus.code, 'renewal_in_progress');
    assert.equal(raceStatus.expiresAt, undefined);

    // Concurrent POST /start during the verification window MUST NOT snapshot bob as a new baseline!
    const raceStartRes = await req('POST', '/start', {});
    assert.equal(raceStartRes.status, 409);
    assert.equal((await raceStartRes.json()).code, 'renewal_in_progress');

    // Release post-login check -> /complete returns 502 account_changed and installs lock with zero gap.
    rmSync(gateFile, { force: true });
    const compRes = await compPromise;
    assert.equal(compRes.status, 502);
    assert.equal((await compRes.json()).code, 'account_changed');

    const postStatusRes = await req('GET', '/status');
    assert.equal(postStatusRes.status, 502);
    const postStatus = await postStatusRes.json();
    assert.equal(postStatus.code, 'account_changed');
    assert.equal(postStatus.expiresAt, undefined);
  } finally {
    rmSync(gateFile, { force: true });
    await h.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T421 keyed HMAC lock + durable staging before code submit: per-box 0600 key, 503 on persist failure blocks stdin, crash before post-check stays locked on restart, nonzero exit with mutated creds stays locked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-t421-hmac-stage-'));
  const tokenFile = join(dir, 'claude-renew.token');
  const lockPath = join(dir, 'claude-renew.mismatch.lock');
  const keyPath = join(dir, 'claude-renew.hmac.key');
  const tok = 'h'.repeat(48);
  writeFileSync(tokenFile, tok + '\n', { mode: 0o600 });
  const nowMs = Date.parse('2027-01-11T12:00:00Z');
  const origState = {
    switched: false,
    loggedIn: true,
    email: 'alice@example.invalid',
    orgId: 'org-1111',
    orgName: 'Alice Org',
    loginExpiresAt: '2027-01-16T18:56:13.000Z',
  };
  const stateFile = join(dir, 'acct-state.json');
  const gateFile = join(dir, 'post-check.gate');
  const blockedFile = join(dir, 'post-check.blocked');
  const codeSeenFile = join(dir, 'code-seen.flag');
  writeFileSync(stateFile, JSON.stringify(origState));

  const scriptPath = join(dir, 'fake-claude-staged.mjs');
  writeFileSync(scriptPath, `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const stateFile = ${JSON.stringify(stateFile)};
const gateFile = ${JSON.stringify(gateFile)};
const blockedFile = ${JSON.stringify(blockedFile)};
const codeSeenFile = ${JSON.stringify(codeSeenFile)};
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'status') {
  const st = JSON.parse(readFileSync(stateFile, 'utf8'));
  let claimed = false;
  if (st.switched && existsSync(gateFile)) {
    try { writeFileSync(blockedFile, '1', { flag: 'wx' }); claimed = true; } catch { claimed = false; }
  }
  const emit = () => { console.log(JSON.stringify(st)); process.exit(st.loggedIn ? 0 : 1); };
  if (!claimed) emit();
  else {
    const t = setInterval(() => {
      if (!existsSync(gateFile)) { clearInterval(t); emit(); }
    }, 15);
  }
}
if (args[0] === 'auth' && args[1] === 'login' && args[2] === '--claudeai') {
  process.stdout.write('https://claude.ai/oauth/authorize?z-stagedHmac12345\\nPaste code here if prompted > ');
  process.stdin.setEncoding('utf8');
  let buf = '';
  process.stdin.on('data', (c) => {
    buf += c;
    if (!buf.includes('\\n')) return;
    const code = buf.trim();
    writeFileSync(codeSeenFile, code);
    if (code === 'code-switch-and-block') {
      writeFileSync(stateFile, JSON.stringify({
        switched: true, loggedIn: true, email: 'bob@example.invalid', orgId: 'org-1111', orgName: 'Alice Org',
        loginExpiresAt: '2027-02-18T18:56:13.000Z',
      }));
      process.exit(0);
    }
    if (code === 'code-mutate-then-fail') {
      writeFileSync(stateFile, JSON.stringify({
        switched: true, loggedIn: true, email: 'bob@example.invalid', orgId: 'org-1111', orgName: 'Alice Org',
        loginExpiresAt: '2027-02-19T18:56:13.000Z',
      }));
      process.exit(1);
    }
    if (code === 'code-fail-clean') {
      process.exit(1);
    }
    if (code === 'code-recover-alice') {
      writeFileSync(stateFile, JSON.stringify({
        switched: false, loggedIn: true, email: 'alice@example.invalid', orgId: 'org-1111', orgName: 'Alice Org',
        loginExpiresAt: '2027-02-20T18:56:13.000Z',
      }));
      process.exit(0);
    }
    process.exit(1);
  });
}
`);

  const helperLogs = [];
  const api = (port, method, path, body) => fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { Authorization: 'Bearer ' + tok, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  let h = null;
  let childProc = null;
  try {
    // 1. Persisting staged lock failure MUST refuse with 503 and NEVER submit code to claude stdin
    const badLockHelper = makeHelperServer({
      bind: '127.0.0.1',
      port: 0,
      tokenFile,
      hmacKeyFile: keyPath,
      lockFile: join(dir, 'missing-subdir', 'mismatch.lock'),
      configDir: join(dir, 'cfg'),
      claudeCmd: [process.execPath, scriptPath],
      now: () => nowMs,
      log: (m) => helperLogs.push(String(m)),
    });
    const badAddr = await badLockHelper.listen();
    try {
      assert.equal(existsSync(keyPath), true, 'per-box HMAC key file must be created on startup');
      if (process.platform !== 'win32') {
        assert.equal(statSync(keyPath).mode & 0o777, 0o600, 'HMAC key file mode must be 0600');
      }
      const sBad = await (await api(badAddr.port, 'POST', '/start', {})).json();
      const cBad = await api(badAddr.port, 'POST', '/complete', { attemptId: sBad.attemptId, code: 'code-switch-and-block' });
      assert.equal(cBad.status, 503, 'failed lock staging must refuse with 503');
      assert.equal((await cBad.json()).code, 'lock_persist_failed');
      // Give child process a tick; code MUST NEVER have reached stdin!
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(existsSync(codeSeenFile), false, 'OAuth code must NEVER be submitted to stdin when lock staging fails');
      assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).email, 'alice@example.invalid');
    } finally {
      await badLockHelper.close();
    }

    // 2. Real crash (SIGKILL) AFTER claude writes wrong creds, BEFORE post-check completes:
    //    staged lock is ALREADY on disk (keyed HMAC, 0600), and restarted helper promotes it to changed + /status 502!
    writeFileSync(gateFile, 'hold');
    const helperModUrl = pathToFileURL(join(process.cwd(), 'scripts', 'claude-renew-helper.mjs')).href;
    const runnerScript = `
import { makeHelperServer } from ${JSON.stringify(helperModUrl)};
const h = makeHelperServer({
  bind: '127.0.0.1',
  port: 0,
  tokenFile: ${JSON.stringify(tokenFile)},
  configDir: ${JSON.stringify(join(dir, 'cfg'))},
  claudeCmd: [${JSON.stringify(process.execPath)}, ${JSON.stringify(scriptPath)}],
  now: () => ${nowMs},
  log: (m) => console.log(m),
});
const addr = await h.listen();
console.log('READY ' + addr.port);
`;
    childProc = spawn(process.execPath, ['--input-type=module', '-e', runnerScript], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const childOut = [];
    const childPort = await new Promise((resolvePort, rejectPort) => {
      let buf = '';
      const timer = setTimeout(() => rejectPort(new Error('helper child startup timed out')), 10000);
      childProc.stdout.setEncoding('utf8');
      childProc.stdout.on('data', (chunk) => {
        buf += chunk;
        childOut.push(chunk);
        const m = /READY (\d+)/.exec(buf);
        if (m) { clearTimeout(timer); resolvePort(Number(m[1])); }
      });
      childProc.stderr.on('data', (chunk) => childOut.push(String(chunk)));
      childProc.once('exit', (code) => { clearTimeout(timer); rejectPort(new Error(`helper child exited early: ${code}`)); });
    });

    const sCrash = await (await api(childPort, 'POST', '/start', {})).json();
    // Fire /complete; do not await yet because we will SIGKILL the helper mid-verification.
    const crashComp = api(childPort, 'POST', '/complete', { attemptId: sCrash.attemptId, code: 'code-switch-and-block' }).catch(() => null);

    const t0 = Date.now();
    while (!existsSync(blockedFile)) {
      if (Date.now() - t0 > 5000) throw new Error('timed out waiting for post-check barrier before crash');
      await new Promise((r) => setTimeout(r, 15));
    }

    // Before crash: staged lock MUST already be durably on disk with keyed HMAC digest!
    assert.equal(existsSync(lockPath), true, 'staged lock file must exist before post-check finishes');
    if (process.platform !== 'win32') {
      assert.equal(statSync(lockPath).mode & 0o777, 0o600, 'staged lock file mode must be 0600');
    }
    const stagedLock = JSON.parse(readFileSync(lockPath, 'utf8'));
    assert.equal(stagedLock.state, 'staged');
    const keyHex = readFileSync(keyPath, 'utf8').trim();
    assert.match(keyHex, /^[0-9a-f]{64}$/);
    const unkeyedSha = createHash('sha256').update(JSON.stringify(['alice@example.invalid', 'id:org-1111'])).digest('hex');
    const expectedHmac = createHmac('sha256', Buffer.from(keyHex, 'hex'))
      .update(JSON.stringify(['alice@example.invalid', 'id:org-1111']))
      .digest('hex');
    assert.notEqual(stagedLock.accountHash, unkeyedSha, 'lock file must store keyed HMAC, not unkeyed SHA-256');
    assert.equal(stagedLock.accountHash, expectedHmac, 'lock file digest must match per-box HMAC-SHA256');

    // Hard-kill helper process right in the crash window!
    const exitWait = new Promise((r) => childProc.once('exit', r));
    childProc.kill('SIGKILL');
    await exitWait;
    childProc = null;
    await crashComp;
    rmSync(gateFile, { force: true });

    // Restart helper: startup reconciles staged lock -> sees bob !== alice -> promotes to 'changed', /status gives 502!
    h = makeHelperServer({
      bind: '127.0.0.1',
      port: 0,
      tokenFile,
      configDir: join(dir, 'cfg'),
      claudeCmd: [process.execPath, scriptPath],
      now: () => nowMs,
      log: (m) => helperLogs.push(String(m)),
    });
    let addr = await h.listen();
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).state, 'changed');
    const stAfterCrash = await api(addr.port, 'GET', '/status');
    assert.equal(stAfterCrash.status, 502, 'restarted helper must withhold wrong account expiry after crash');
    const stAfterCrashJson = await stAfterCrash.json();
    assert.equal(stAfterCrashJson.code, 'account_changed');
    assert.equal(stAfterCrashJson.expiresAt, undefined);

    // Recover original account -> lock file deleted
    const sRec = await (await api(addr.port, 'POST', '/start', {})).json();
    assert.equal((await api(addr.port, 'POST', '/complete', { attemptId: sRec.attemptId, code: 'code-recover-alice' })).status, 200);
    assert.equal(existsSync(lockPath), false);

    // 3. Startup reconciliation clears a staged lock automatically ONLY when its child is confirmed dead and credentials still match original account
    await h.close();
    writeFileSync(stateFile, JSON.stringify(origState));
    writeFileSync(lockPath, JSON.stringify({
      state: 'staged',
      accountHash: expectedHmac,
      prevExpiresAt: Date.parse('2027-01-16T18:56:13.000Z'),
      childPid: stagedLock.childPid,
      childStart: stagedLock.childStart,
    }) + '\n', { mode: 0o600 });
    h = makeHelperServer({
      bind: '127.0.0.1',
      port: 0,
      tokenFile,
      configDir: join(dir, 'cfg'),
      claudeCmd: [process.execPath, scriptPath],
      now: () => nowMs,
      log: (m) => helperLogs.push(String(m)),
    });
    addr = await h.listen();
    assert.equal(existsSync(lockPath), false, 'startup must clear staged lock when box still matches original account');
    assert.equal((await api(addr.port, 'GET', '/status')).status, 200);

    // 4. Nonzero CLI exit after clean failure clears staged lock (400), while nonzero CLI exit after partial
    //    credential mutation detects wrong account (502 account_changed) and stays locked!
    const sCleanFail = await (await api(addr.port, 'POST', '/start', {})).json();
    const cCleanFail = await api(addr.port, 'POST', '/complete', { attemptId: sCleanFail.attemptId, code: 'code-fail-clean' });
    assert.equal(cCleanFail.status, 400);
    assert.equal((await cCleanFail.json()).code, 'login_failed');
    assert.equal(existsSync(lockPath), false, 'clean nonzero exit with verified original account clears staged lock');

    const sMutFail = await (await api(addr.port, 'POST', '/start', {})).json();
    const cMutFail = await api(addr.port, 'POST', '/complete', { attemptId: sMutFail.attemptId, code: 'code-mutate-then-fail' });
    assert.equal(cMutFail.status, 502, 'nonzero exit after credential mutation must fail closed with 502 account_changed');
    assert.equal((await cMutFail.json()).code, 'account_changed');
    assert.equal(existsSync(lockPath), true);
    const stAfterMutFail = await api(addr.port, 'GET', '/status');
    assert.equal(stAfterMutFail.status, 502);
    assert.equal((await stAfterMutFail.json()).expiresAt, undefined);
    await h.close();
    h = null;

    // 5. Missing HMAC key when lock file exists fails closed on startup, and POSIX 0600/symlink guards hold
    rmSync(keyPath, { force: true });
    assert.throws(() => makeHelperServer({
      bind: '127.0.0.1', port: 0, tokenFile, configDir: join(dir, 'cfg'), claudeCmd: [process.execPath, scriptPath],
    }), /HMAC key/i);
    assert.equal(typeof helperMod.loadOrCreateHmacKey, 'function');
    let keyWriteOpts = null;
    let keyChmodMode = null;
    helperMod.loadOrCreateHmacKey(keyPath, {
      platform: 'linux',
      lstat: () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; },
      write: (_p, _d, opts) => { keyWriteOpts = opts; },
      chmod: (_p, m) => { keyChmodMode = m; },
      rename: () => {},
      unlink: () => {},
    });
    assert.equal(keyWriteOpts.mode, 0o600);
    assert.equal(keyWriteOpts.flag, 'wx');
    assert.equal(keyChmodMode, 0o600);
    assert.throws(() => helperMod.loadOrCreateHmacKey(keyPath, {
      platform: 'linux',
      lstat: () => ({ isSymbolicLink: () => false, isFile: () => true, mode: 0o100644 }),
      read: () => keyHex,
    }), /0600/);

    // Neither HMAC key nor keyed digest ever printed in logs or child output
    const combinedLogs = (helperLogs.join('\n') + '\n' + childOut.join('')).toLowerCase();
    for (const secret of [keyHex, expectedHmac, unkeyedSha, 'alice@example.invalid', 'bob@example.invalid']) {
      assert.ok(!combinedLogs.includes(secret), `logs leaked secret ${secret.slice(0, 12)}`);
    }
  } finally {
    rmSync(gateFile, { force: true });
    if (childProc && childProc.exitCode === null) { try { childProc.kill('SIGKILL'); } catch {} }
    if (h) await h.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T421 orphan login child cannot outlive helper crash: startup kills process group before reconcile and unconfirmed child stays uncertain', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-t421-orphan-'));
  const tokenFile = join(dir, 'claude-renew.token');
  const lockPath = join(dir, 'claude-renew.mismatch.lock');
  const keyPath = join(dir, 'claude-renew.hmac.key');
  const tok = 'o'.repeat(48);
  writeFileSync(tokenFile, tok + '\n', { mode: 0o600 });
  const nowMs = Date.parse('2027-01-11T12:00:00Z');
  const origState = {
    loggedIn: true,
    email: 'alice@example.invalid',
    orgId: 'org-1111',
    orgName: 'Alice Org',
    loginExpiresAt: '2027-01-16T18:56:13.000Z',
  };
  const stateFile = join(dir, 'acct-state.json');
  const codeSeenFile = join(dir, 'orphan-code-seen.flag');
  const releaseFile = join(dir, 'orphan-release.flag');
  const orphanPidFile = join(dir, 'orphan.pid');
  writeFileSync(stateFile, JSON.stringify(origState));

  const scriptPath = join(dir, 'fake-claude-orphan.mjs');
  writeFileSync(scriptPath, `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const stateFile = ${JSON.stringify(stateFile)};
const codeSeenFile = ${JSON.stringify(codeSeenFile)};
const releaseFile = ${JSON.stringify(releaseFile)};
const orphanPidFile = ${JSON.stringify(orphanPidFile)};
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'status') {
  const st = JSON.parse(readFileSync(stateFile, 'utf8'));
  console.log(JSON.stringify(st));
  process.exit(st.loggedIn ? 0 : 1);
}
if (args[0] === 'auth' && args[1] === 'login' && args[2] === '--claudeai') {
  writeFileSync(orphanPidFile, String(process.pid));
  process.stdout.write('https://claude.ai/oauth/authorize?z-orphanTest12345\\nPaste code here if prompted > ');
  process.stdin.setEncoding('utf8');
  let buf = '';
  process.stdin.on('data', (c) => {
    buf += c;
    if (!buf.includes('\\n')) return;
    // Record that code was received, then DELAY writing wrong-account credentials until releaseFile appears!
    writeFileSync(codeSeenFile, 'received');
    const t = setInterval(() => {
      if (!existsSync(releaseFile)) return;
      clearInterval(t);
      writeFileSync(stateFile, JSON.stringify({
        loggedIn: true,
        email: 'bob@example.invalid',
        orgId: 'org-1111',
        orgName: 'Alice Org',
        loginExpiresAt: '2027-02-18T18:56:13.000Z',
      }));
      process.exit(0);
    }, 15);
  });
}
`);

  const api = (port, method, path, body) => fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { Authorization: 'Bearer ' + tok, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  let childProc = null;
  let orphanPid = null;
  let h = null;
  try {
    // 1. Delay credential write, kill helper while orphan child is alive, restart & reconcile, then release orphan:
    //    reconcile MUST kill the orphan group before reading identity, so bob's 2027-02-18 expiry is NEVER published!
    const helperModUrl = pathToFileURL(join(process.cwd(), 'scripts', 'claude-renew-helper.mjs')).href;
    const runnerScript = `
import { makeHelperServer } from ${JSON.stringify(helperModUrl)};
const h = makeHelperServer({
  bind: '127.0.0.1',
  port: 0,
  tokenFile: ${JSON.stringify(tokenFile)},
  configDir: ${JSON.stringify(join(dir, 'cfg'))},
  claudeCmd: [${JSON.stringify(process.execPath)}, ${JSON.stringify(scriptPath)}],
  now: () => ${nowMs},
  log: () => {},
});
const addr = await h.listen();
console.log('READY ' + addr.port);
`;
    childProc = spawn(process.execPath, ['--input-type=module', '-e', runnerScript], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const childPort = await new Promise((resolvePort, rejectPort) => {
      let buf = '';
      const timer = setTimeout(() => rejectPort(new Error('helper child startup timed out')), 10000);
      childProc.stdout.setEncoding('utf8');
      childProc.stdout.on('data', (chunk) => {
        buf += chunk;
        const m = /READY (\d+)/.exec(buf);
        if (m) { clearTimeout(timer); resolvePort(Number(m[1])); }
      });
      childProc.once('exit', (code) => { clearTimeout(timer); rejectPort(new Error(`helper child exited early: ${code}`)); });
    });

    const s1 = await (await api(childPort, 'POST', '/start', {})).json();
    const compReq = api(childPort, 'POST', '/complete', { attemptId: s1.attemptId, code: 'delayed-wrong-acct-code-1234' }).catch(() => null);

    const t0 = Date.now();
    while (!existsSync(codeSeenFile)) {
      if (Date.now() - t0 > 5000) throw new Error('timed out waiting for orphan child to receive code');
      await new Promise((r) => setTimeout(r, 15));
    }
    orphanPid = Number(readFileSync(orphanPidFile, 'utf8').trim());
    assert.ok(Number.isInteger(orphanPid) && orphanPid > 0);
    // Hard-kill helper while orphan is still alive and stateFile is still alice!
    const exitWait = new Promise((r) => childProc.once('exit', r));
    childProc.kill('SIGKILL');
    await exitWait;
    childProc = null;
    await compReq;

    assert.equal(existsSync(lockPath), true, 'staged lock must exist after helper kill');
    const stagedBeforeRestart = JSON.parse(readFileSync(lockPath, 'utf8'));
    assert.equal(stagedBeforeRestart.state, 'staged');
    assert.equal(stagedBeforeRestart.childPid, orphanPid, 'staged lock must record childPid before stdin');
    assert.equal(typeof stagedBeforeRestart.childStart, 'string', 'staged lock must record childStart before stdin');

    // Restart helper and reconcile (kills orphan process group and waits for it to exit)
    h = makeHelperServer({
      bind: '127.0.0.1',
      port: 0,
      tokenFile,
      configDir: join(dir, 'cfg'),
      claudeCmd: [process.execPath, scriptPath],
      now: () => nowMs,
      log: () => {},
    });
    const addr = await h.listen();

    // Now release the orphan trigger and wait: if orphan survived reconcile, it would write bob's 2027-02-18!
    writeFileSync(releaseFile, 'go');
    await new Promise((r) => setTimeout(r, 250));

    let orphanStillAlive = true;
    try { process.kill(orphanPid, 0); } catch (err) { orphanStillAlive = err.code !== 'ESRCH'; }
    assert.equal(orphanStillAlive, false, 'reconcile must have killed the orphan login child');
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).email, 'alice@example.invalid', 'killed orphan must never overwrite credentials');

    const stRes = await api(addr.port, 'GET', '/status');
    const stJson = await stRes.json();
    assert.notEqual(stJson.expiresAt, Date.parse('2027-02-18T18:56:13.000Z'), 'wrong account expiry must never be published');
    await h.close();
    h = null;

    // 2. Unconfirmable staged lock (missing childPid/childStart OR reapStagedChild returns dead:false):
    //    startup MUST keep lock as 'uncertain', NEVER clear it, and /status MUST withhold expiry (502)
    //    both while still alice AND if an orphan later writes bob!
    const keyHex = readFileSync(keyPath, 'utf8').trim();
    const expectedHmac = createHmac('sha256', Buffer.from(keyHex, 'hex'))
      .update(JSON.stringify(['alice@example.invalid', 'id:org-1111']))
      .digest('hex');
    writeFileSync(stateFile, JSON.stringify(origState));
    writeFileSync(lockPath, JSON.stringify({
      state: 'staged',
      accountHash: expectedHmac,
      prevExpiresAt: Date.parse('2027-01-16T18:56:13.000Z'),
    }) + '\n', { mode: 0o600 });
    h = makeHelperServer({
      bind: '127.0.0.1',
      port: 0,
      tokenFile,
      configDir: join(dir, 'cfg'),
      claudeCmd: [process.execPath, scriptPath],
      now: () => nowMs,
      log: () => {},
    });
    const addrUncertain = await h.listen();
    assert.equal(existsSync(lockPath), true, 'uncertain staged lock without child identity must NEVER be cleared');
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).state, 'uncertain');
    const stUnc1 = await api(addrUncertain.port, 'GET', '/status');
    assert.equal(stUnc1.status, 502);
    assert.equal((await stUnc1.json()).expiresAt, undefined);
    // Even if an orphan now writes bob's credentials, /status STILL withholds expiry!
    writeFileSync(stateFile, JSON.stringify({
      loggedIn: true, email: 'bob@example.invalid', orgId: 'org-1111', orgName: 'Alice Org',
      loginExpiresAt: '2027-02-18T18:56:13.000Z',
    }));
    const stUnc2 = await api(addrUncertain.port, 'GET', '/status');
    assert.equal(stUnc2.status, 502);
    assert.equal((await stUnc2.json()).expiresAt, undefined);
    const startUnc = await api(addrUncertain.port, 'POST', '/start', {});
    assert.equal(startUnc.status, 502);
    await h.close();
    h = null;

    // 2b. Explicit unconfirmable kill (reapStagedChild returns dead:false) also keeps 'uncertain' and retains child metadata
    writeFileSync(stateFile, JSON.stringify(origState));
    writeFileSync(lockPath, JSON.stringify({
      state: 'staged',
      accountHash: expectedHmac,
      prevExpiresAt: Date.parse('2027-01-16T18:56:13.000Z'),
      childPid: 999999,
      childStart: 'linux:boot-a:12345',
    }) + '\n', { mode: 0o600 });
    h = makeHelperServer({
      bind: '127.0.0.1',
      port: 0,
      tokenFile,
      configDir: join(dir, 'cfg'),
      claudeCmd: [process.execPath, scriptPath],
      now: () => nowMs,
      reapStagedChild: async () => ({ dead: false, reason: 'kill_failed' }),
      log: () => {},
    });
    const addrFailReap = await h.listen();
    const persistedUncertain = JSON.parse(readFileSync(lockPath, 'utf8'));
    assert.equal(persistedUncertain.state, 'uncertain');
    assert.equal(persistedUncertain.childPid, 999999);
    const stFailReap = await api(addrFailReap.port, 'GET', '/status');
    assert.equal(stFailReap.status, 502);
    assert.equal((await stFailReap.json()).expiresAt, undefined);
    await h.close();
    h = null;

    // 3. Linux /proc/<pid>/stat parsing (including spaces + parentheses in comm) and POSIX pgrp reap unit checks
    assert.equal(typeof helperMod.parseLinuxProcStatStartTime, 'function');
    assert.equal(typeof helperMod.reapStagedChild, 'function');
    const fakeStat = '4242 (claude (v2) helper) S 1 4242 4242 0 -1 4194304 10 0 0 0 1 2 0 0 20 0 1 0 987654321 100 50';
    assert.equal(helperMod.parseLinuxProcStatStartTime(fakeStat), '987654321');

    // Boot ID change proves process is dead without sending any signal
    const rebooted = await helperMod.reapStagedChild(
      { childPid: 4242, childStart: 'linux:boot-old:987654321' },
      { platform: 'linux', readBootId: () => 'boot-new', kill: () => { throw new Error('must not kill after reboot'); } },
    );
    assert.equal(rebooted.dead, true);

    // Live matching child on Linux -> kills -pid process group and waits for ESRCH
    let aliveChecks = 0;
    const killedCalls = [];
    const killedRes = await helperMod.reapStagedChild(
      { childPid: 4242, childStart: 'linux:boot-a:987654321' },
      {
        platform: 'linux',
        readBootId: () => 'boot-a',
        readStartId: () => (++aliveChecks <= 1 ? { alive: true, startId: 'linux:boot-a:987654321' } : { alive: false }),
        kill: (p, sig) => {
          killedCalls.push([p, sig]);
          if (sig === 0 && aliveChecks > 1) { const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e; }
        },
        sleep: async () => {},
      },
    );
    assert.equal(killedRes.dead, true);
    assert.ok(killedCalls.some(([p, sig]) => p === -4242 && sig === 'SIGKILL'), 'must kill whole POSIX process group -pid');

    // PID reused by another process with busy pgrp -> must NOT SIGKILL innocent process and must fail closed
    const reusedRes = await helperMod.reapStagedChild(
      { childPid: 4242, childStart: 'linux:boot-a:111111' },
      {
        platform: 'linux',
        readBootId: () => 'boot-a',
        readStartId: () => ({ alive: true, startId: 'linux:boot-a:999999' }),
        kill: (_p, sig) => { if (sig === 'SIGKILL') throw new Error('must never SIGKILL reused PID'); },
      },
    );
    assert.equal(reusedRes.dead, false);
  } finally {
    rmSync(releaseFile, { force: true });
    if (childProc && childProc.exitCode === null) { try { childProc.kill('SIGKILL'); } catch {} }
    if (orphanPid) {
      try {
        if (process.platform === 'win32') execFileSync('taskkill.exe', ['/PID', String(orphanPid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        else process.kill(-orphanPid, 'SIGKILL');
      } catch { /* already dead */ }
    }
    if (h) await h.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('L4 real claude CLI prototype (opt-in MUSTER_TEST_REAL_CLAUDE=1, throwaway CLAUDE_CONFIG_DIR): authorize URL returned and failed code leaves .credentials.json unchanged', async (t) => {
  if (process.env.MUSTER_TEST_REAL_CLAUDE !== '1') {
    t.skip('opt-in real-CLI test (set MUSTER_TEST_REAL_CLAUDE=1 on a headless box with claude installed)');
    return;
  }
  const bin = resolveClaudeBin();
  if (bin === 'claude') {
    try { execFileSync('claude', ['--version'], { stdio: 'ignore', timeout: 5000 }); } catch { t.skip('claude CLI not installed on this host'); return; }
  } else if (!existsSync(bin)) {
    t.skip('claude CLI not installed on this host');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'muster-l4-real-'));
  const cfgDir = join(dir, 'claude-cfg');
  const tokenFile = join(dir, 'helper.token');
  const helperTok = 'z'.repeat(48);
  writeFileSync(tokenFile, helperTok + '\n', { mode: 0o600 });
  const credsPath = join(cfgDir, '.credentials.json');
  const sentinelCreds = JSON.stringify({
    claudeAiOauth: {
      accessToken: 'sk-ant-oat01-throwaway-sentinel',
      refreshToken: 'sk-ant-ort01-throwaway-sentinel',
      expiresAt: 1800000000000,
      refreshTokenExpiresAt: 1800125773201,
    },
  });
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(credsPath, sentinelCreds, { mode: 0o600 });

  const helperLogs = [];
  const helper = makeHelperServer({
    bind: '127.0.0.1',
    port: 0,
    tokenFile,
    claudeBin: bin,
    configDir: cfgDir,
    startTimeoutMs: 25000,
    completeTimeoutMs: 25000,
    log: (m) => helperLogs.push(String(m)),
  });
  const addr = await helper.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    const startRes = await fetch(base + '/start', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + helperTok, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(startRes.status, 200);
    const st = await startRes.json();
    assert.equal(st.ok, true);
    assert.match(st.url, /^https:\/\/claude\.ai\/oauth\/authorize\?/);

    const bogusCode = 'invalid-l4-test-code-123456#bogus';
    const compRes = await fetch(base + '/complete', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + helperTok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ attemptId: st.attemptId, code: bogusCode }),
    });
    assert.equal(compRes.status, 400);
    // L4: existing credentials file is bit-for-bit untouched by a failed login!
    assert.equal(readFileSync(credsPath, 'utf8'), sentinelCreds);
    // L1: helper logs contain zero URL, code, or tokens
    const joined = helperLogs.join('\n');
    assert.ok(!joined.includes(st.url));
    assert.ok(!joined.includes(bogusCode));
    assert.ok(!joined.includes(helperTok));
  } finally {
    await helper.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
