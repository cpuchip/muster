import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeServer } from '../src/server.mjs';
import { exportBackup } from '../src/backup.mjs';
import { RULES } from '../src/state.mjs';
import { parseClaudeAuthConfig, buildClaudeAuthView } from '../src/claude-auth.mjs';
import { makeHelperServer, readClaudeStatus } from '../scripts/claude-renew-helper.mjs';

const execFileAsync = promisify(execFile);
const PUBLIC = 'http://board.example';
const DAY = 24 * 60 * 60 * 1000;

function makeStubClaude(dir, expiryIso = '2027-01-20T12:00:00.000Z') {
  const scriptPath = join(dir, 'stub-claude.mjs');
  writeFileSync(scriptPath, `
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({
    loggedIn: true,
    authMethod: 'claude.ai',
    email: 'private@example.invalid',
    orgName: 'Private Org',
    accessToken: 'sk-ant-never-leave-box',
    loginExpiresAt: ${JSON.stringify(expiryIso)},
  }));
  process.exit(0);
}
process.exit(2);
`);
  return scriptPath;
}

async function bootBoard(cfg = {}, deps = {}) {
  const pages = [];
  const logs = [];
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
  assert.equal(r.status, 303);
  const cookie = r.headers.get('set-cookie').split(';')[0];
  return { s, base, call, cookie, pages, logs };
}

test('T431 parseClaudeAuthConfig: accepts statusOnly boxes and per-box collector; fails closed on invalid shapes', () => {
  const parsed = parseClaudeAuthConfig({
    claudeAuth: {
      warnDays: 7,
      collector: 'central-col',
      boxes: [
        { box: 'box-a', url: 'http://100.64.0.10:8192', tokenFile: '/secrets/a.tok' },
        { box: 'box-status', statusOnly: true, collector: 'status-col' },
        { box: 'box-status-shared', statusOnly: true },
        { box: 'box-b', url: 'http://100.64.0.11:8192', tokenFile: '/secrets/b.tok', collector: 'box-b-col' },
      ],
    },
  });
  assert.equal(parsed.configured, true);
  assert.equal(parsed.boxes.size, 4);

  const a = parsed.boxes.get('box-a');
  assert.equal(a.statusOnly, false);
  assert.equal(a.url, 'http://100.64.0.10:8192');
  assert.equal(a.tokenFile, '/secrets/a.tok');
  assert.equal(a.collector, null);

  const st = parsed.boxes.get('box-status');
  assert.equal(st.statusOnly, true);
  assert.equal(st.url, null);
  assert.equal(st.tokenFile, null);
  assert.equal(st.collector, 'status-col');

  const shared = parsed.boxes.get('box-status-shared');
  assert.equal(shared.statusOnly, true);
  assert.equal(shared.collector, null);

  const b = parsed.boxes.get('box-b');
  assert.equal(b.statusOnly, false);
  assert.equal(b.collector, 'box-b-col');

  // statusOnly with url or tokenFile must fail closed
  assert.throws(() => parseClaudeAuthConfig({
    claudeAuth: { boxes: [{ box: 'box-status', statusOnly: true, url: 'http://100.64.0.10:8192' }] },
  }), /statusOnly/i);
  assert.throws(() => parseClaudeAuthConfig({
    claudeAuth: { boxes: [{ box: 'box-status', statusOnly: true, tokenFile: '/secrets/x.tok' }] },
  }), /statusOnly/i);

  // non-boolean statusOnly must fail closed
  assert.throws(() => parseClaudeAuthConfig({
    claudeAuth: { boxes: [{ box: 'box-status', statusOnly: 'yes' }] },
  }), /statusOnly/i);

  // invalid per-box collector name must fail closed
  assert.throws(() => parseClaudeAuthConfig({
    claudeAuth: { boxes: [{ box: 'box-status', statusOnly: true, collector: 'bad collector!' }] },
  }), /collector/i);

  // non-statusOnly box still requires url and tokenFile
  assert.throws(() => parseClaudeAuthConfig({
    claudeAuth: { boxes: [{ box: 'box-a' }] },
  }), /url/i);

  // buildClaudeAuthView marks statusOnly boxes canRenew: false while helper boxes keep canRenew: true
  const now = Date.UTC(2027, 0, 1);
  const view = buildClaudeAuthView([
    { box: 'box-a', loggedIn: true, expiresAt: now + 3 * DAY, checkedAt: now },
    { box: 'box-status', loggedIn: true, expiresAt: now + 3 * DAY, checkedAt: now },
  ], parsed, now);
  const va = view.boxes.find((x) => x.box === 'box-a');
  const vs = view.boxes.find((x) => x.box === 'box-status');
  assert.equal(va.canRenew, true);
  assert.equal(va.due, true);
  assert.equal(vs.canRenew, false);
  assert.equal(vs.due, true);
});

test('T431 per-box collector scoping, status-only UI/paging, renew 404, and RULES unchanged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-t431-'));
  let booted;
  try {
    const helperTokFile = join(dir, 'helper-a.tok');
    writeFileSync(helperTokFile, 'a'.repeat(48));
    if (process.platform !== 'win32') chmodSync(helperTokFile, 0o600);

    let nowMs = Date.UTC(2027, 0, 5, 12, 0, 0);
    booted = await bootBoard({
      claudeAuth: {
        warnDays: 7,
        requireMeshOrHttps: true,
        collector: 'central-col',
        boxes: [
          { box: 'box-a', url: 'http://127.0.0.1:19999', tokenFile: helperTokFile },
          { box: 'box-status', statusOnly: true, collector: 'status-col' },
          { box: 'box-status-shared', statusOnly: true },
        ],
      },
    }, { now: () => nowMs });

    const { s, call, cookie, pages } = booted;
    const tokCentral = s.app.store.tokens.mint('central-col', 'collector');
    const tokStatus = s.app.store.tokens.mint('status-col', 'collector');
    const tokStranger = s.app.store.tokens.mint('stranger-col', 'collector');
    const tokSeat = s.app.store.tokens.mint('ann', 'seat');
    const tokViewer = s.app.store.tokens.mint('stage', 'viewer');

    // Non-collectors and unconfigured collector are refused with 403 (even on malformed body)
    assert.equal((await call('/api/claude-auth', { method: 'POST', token: tokSeat, body: { boxes: [] } })).status, 403);
    assert.equal((await call('/api/claude-auth', { method: 'POST', token: tokViewer, body: { boxes: [] } })).status, 403);
    assert.equal((await call('/api/claude-auth', { method: 'POST', token: tokStranger, body: { bad: 1 } })).status, 403);

    // status-col cannot post for box-a or box-status-shared
    const badSingle = await call('/api/claude-auth', {
      method: 'POST',
      token: tokStatus,
      body: { boxes: [{ box: 'box-a', loggedIn: true, expiresAt: nowMs + 30 * DAY, checkedAt: nowMs }] },
    });
    assert.equal(badSingle.status, 403);

    // Mixed batch [box-status, box-a] by status-col is refused whole (box-status NOT stored)
    const badMixed1 = await call('/api/claude-auth', {
      method: 'POST',
      token: tokStatus,
      body: {
        boxes: [
          { box: 'box-status', loggedIn: true, expiresAt: nowMs + 3 * DAY, checkedAt: nowMs },
          { box: 'box-a', loggedIn: true, expiresAt: nowMs + 30 * DAY, checkedAt: nowMs },
        ],
      },
    });
    assert.equal(badMixed1.status, 403);
    assert.equal(s.app.store.claudeAuth.get('box-status'), null, 'mixed batch must not partially store box-status');

    // central-col cannot post for box-status (owned by status-col), single or mixed
    const badCentralSingle = await call('/api/claude-auth', {
      method: 'POST',
      token: tokCentral,
      body: { boxes: [{ box: 'box-status', loggedIn: true, expiresAt: nowMs + 3 * DAY, checkedAt: nowMs }] },
    });
    assert.equal(badCentralSingle.status, 403);

    const badCentralMixed = await call('/api/claude-auth', {
      method: 'POST',
      token: tokCentral,
      body: {
        boxes: [
          { box: 'box-a', loggedIn: true, expiresAt: nowMs + 30 * DAY, checkedAt: nowMs },
          { box: 'box-status', loggedIn: true, expiresAt: nowMs + 3 * DAY, checkedAt: nowMs },
        ],
      },
    });
    assert.equal(badCentralMixed.status, 403);
    assert.equal(s.app.store.claudeAuth.get('box-a'), null, 'mixed batch must not partially store box-a');

    // central-col succeeds for box-a (healthy) and box-status-shared (healthy)
    const okCentral = await call('/api/claude-auth', {
      method: 'POST',
      token: tokCentral,
      body: {
        boxes: [
          { box: 'box-a', loggedIn: true, expiresAt: nowMs + 30 * DAY, checkedAt: nowMs },
          { box: 'box-status-shared', loggedIn: true, expiresAt: nowMs + 25 * DAY, checkedAt: nowMs },
        ],
      },
    });
    assert.equal(okCentral.status, 200);

    // status-col succeeds for box-status (due in 3 days)
    const okStatus = await call('/api/claude-auth', {
      method: 'POST',
      token: tokStatus,
      body: {
        boxes: [
          { box: 'box-status', loggedIn: true, expiresAt: nowMs + 3 * DAY, checkedAt: nowMs },
        ],
      },
    });
    assert.equal(okStatus.status, 200);

    // GET /api/claude-auth reflects canRenew: false and due: true for box-status
    const apiRes = await call('/api/claude-auth', { cookie });
    assert.equal(apiRes.status, 200);
    const apiJson = await apiRes.json();
    const stBox = apiJson.boxes.find((b) => b.box === 'box-status');
    assert.equal(stBox.canRenew, false);
    assert.equal(stBox.due, true);
    assert.equal(apiJson.due.length, 1);
    assert.equal(apiJson.due[0].box, 'box-status');

    // Home page shows status-only card without renew button or link/code copy
    const homeHtml = await (await call('/', { cookie })).text();
    assert.match(homeHtml, /Claude sign-in on box-status/);
    assert.match(homeHtml, /Sign in on box-status directly to renew it\./);
    assert.ok(!homeHtml.includes('data-renew-start="box-status"'), 'status-only box must not render Renew button');
    assert.ok(!homeHtml.includes('Renew Claude sign-in on box-status'), 'status-only card must not use Renew heading');
    assert.ok(!homeHtml.includes('The sign-in link and code stay in memory only'), 'status-only card must not show helper link/code copy');

    // /grants shows status-only row without Renew fold, while box-a keeps Renew fold
    const grantsHtml = await (await call('/grants', { cookie })).text();
    assert.match(grantsHtml, /box-status/);
    assert.match(grantsHtml, /status only/);
    assert.ok(!grantsHtml.includes('Renew box-status'), 'status-only box must not have Renew fold on /grants');
    assert.ok(grantsHtml.includes('Renew box-a'), 'helper-backed box keeps Renew fold on /grants');

    // Tick pages once via ntfy with count only (no box name)
    await s.app.tick();
    assert.equal(pages.length, 1);
    assert.match(pages[0].title, /Claude sign-in/i);
    assert.ok(!pages[0].message.includes('box-status'));
    assert.ok(!pages[0].title.includes('box-status'));

    // Renew endpoints and direct recordClaudeRenew refuse statusOnly box with no_box
    for (const action of ['start', 'complete', 'cancel']) {
      const r = await call(`/api/claude-auth/box-status/${action}`, {
        method: 'POST',
        cookie,
        origin: PUBLIC,
        body: action === 'complete' ? { attemptId: 'x', code: '12345678' } : {},
      });
      assert.equal(r.status, 404, `statusOnly /${action} must return 404`);
      const j = await r.json();
      assert.equal(j.code, 'no_box');
    }
    const recDenied = s.app.recordClaudeRenew('box-status', { loggedIn: true, expiresAt: nowMs + 30 * DAY, checkedAt: nowMs }, nowMs);
    assert.equal(recDenied.ok, false);
    assert.equal(recDenied.code, 'no_box');

    // Signed-out statusOnly box uses status-only copy (no helper account-accept copy)
    nowMs += 60 * 1000;
    const outPost = await call('/api/claude-auth', {
      method: 'POST',
      token: tokStatus,
      body: { boxes: [{ box: 'box-status', loggedIn: false, expiresAt: null, checkedAt: nowMs }] },
    });
    assert.equal(outPost.status, 200);
    const outHome = await (await call('/', { cookie })).text();
    assert.match(outHome, /Signed out\. Sign in on box-status directly to renew it\./);
    assert.ok(!outHome.includes('any Claude account will be accepted'));

    // Healthy statusOnly box clears due card on / and shows ok on /grants
    nowMs += 60 * 1000;
    const okHealthy = await call('/api/claude-auth', {
      method: 'POST',
      token: tokStatus,
      body: { boxes: [{ box: 'box-status', loggedIn: true, expiresAt: nowMs + 20 * DAY, checkedAt: nowMs }] },
    });
    assert.equal(okHealthy.status, 200);
    const healthyHome = await (await call('/', { cookie })).text();
    assert.ok(!healthyHome.includes('data-renew-box="box-status"'), 'healthy statusOnly box must not show on /');
    const healthyGrants = await (await call('/grants', { cookie })).text();
    assert.match(healthyGrants, /box-status[\s\S]*status only[\s\S]*<span class="pill ok">ok<\/span>/);

    // RULES stays 14 and backups contain no claudeAuth records
    assert.equal(RULES, 14);
    const bak = exportBackup(s.app.store, nowMs);
    assert.ok(!bak.text.includes('box-status'));
  } finally {
    if (booted) await booted.s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T431 collector: --config skips statusOnly boxes cleanly, and --local posts statusOnly box with its own token', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-t431-col-'));
  let helper;
  let booted;
  try {
    const helperTok = 'h'.repeat(48);
    const helperTokFile = join(dir, 'helper-a.tok');
    writeFileSync(helperTokFile, helperTok + '\n');
    if (process.platform !== 'win32') chmodSync(helperTokFile, 0o600);

    const expA = new Date(Date.now() + 25 * DAY).toISOString();
    const expB = new Date(Date.now() + 5 * DAY).toISOString();
    const stubA = makeStubClaude(dir, expA);
    const stubBDir = mkdtempSync(join(tmpdir(), 'muster-t431-stub-b-'));
    const stubB = makeStubClaude(stubBDir, expB);

    helper = makeHelperServer({
      bind: '127.0.0.1',
      port: 0,
      tokenFile: helperTokFile,
      claudeCmd: [process.execPath, stubA],
      hmacKeyFile: join(dir, 'hmac.key'),
      lockFile: join(dir, 'mismatch.lock'),
    });
    const hAddr = await helper.listen();
    const helperUrl = `http://127.0.0.1:${hAddr.port}`;

    const cfgObj = {
      claudeAuth: {
        warnDays: 7,
        requireMeshOrHttps: true,
        collector: 'central-col',
        boxes: [
          { box: 'box-a', url: helperUrl, tokenFile: helperTokFile },
          { box: 'box-status', statusOnly: true, collector: 'status-col' },
          { box: 'box-other', url: 'http://127.0.0.1:19998', tokenFile: helperTokFile, collector: 'other-col' },
        ],
      },
    };
    const cfgFile = join(dir, 'muster.config.json');
    writeFileSync(cfgFile, JSON.stringify(cfgObj, null, 2));

    booted = await bootBoard(cfgObj);
    const { s, base, call, cookie } = booted;
    const centralTokFile = join(dir, 'central.tok');
    const statusTokFile = join(dir, 'status.tok');
    const centralTok = s.app.store.tokens.mint('central-col', 'collector');
    const statusTok = s.app.store.tokens.mint('status-col', 'collector');
    writeFileSync(centralTokFile, centralTok + '\n');
    writeFileSync(statusTokFile, statusTok + '\n');

    const collectorScript = join(process.cwd(), 'scripts', 'claude-expiry-collector.mjs');

    // 1. Central --config run skips box-status cleanly and posts box-a
    const centralRun = await execFileAsync(process.execPath, [collectorScript, '--config', cfgFile], {
      env: { ...process.env, MUSTER_URL: base, MUSTER_TOKEN_FILE: centralTokFile },
      timeout: 15000,
    });
    assert.ok(centralRun.stdout.includes(`posted 1 reading(s): box-a:${expA}`), centralRun.stdout);
    assert.equal(centralRun.stderr.trim(), '', 'central collector must skip statusOnly box without stderr noise');

    // 2. Local status reading for box-status posts with status-col token (dates-only, no secrets)
    const localSt = await readClaudeStatus({ claudeCmd: [process.execPath, stubB] });
    const postRes = await call('/api/claude-auth', {
      method: 'POST',
      token: statusTok,
      body: { boxes: [{ box: 'box-status', loggedIn: localSt.loggedIn, expiresAt: localSt.expiresAt, checkedAt: localSt.checkedAt }] },
    });
    assert.equal(postRes.status, 200);

    const view = await (await call('/api/claude-auth', { cookie })).json();
    const a = view.boxes.find((b) => b.box === 'box-a');
    const st = view.boxes.find((b) => b.box === 'box-status');
    assert.equal(a.expiresAt, Date.parse(expA));
    assert.equal(st.expiresAt, Date.parse(expB));
    assert.equal(a.canRenew, true);
    assert.equal(st.canRenew, false);

    rmSync(stubBDir, { recursive: true, force: true });
  } finally {
    if (helper) await helper.close();
    if (booted) await booted.s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
