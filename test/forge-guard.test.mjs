/* forge-guard.test.mjs: tests for T506 (unauthenticated forge request cap, per-repo 404 cache,
 * GitHub 403/429 reset pause, restart persistence, token-file detection, and ticket/home notice). */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeApp } from '../src/app.mjs';
import { RULES } from '../src/state.mjs';
import * as views from '../src/views.mjs';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const H = { name: 'owner', role: 'human' };

function makeBoard({ dbPath, clock, forgeCfg, handler, logs = [] }) {
  const calls = [];
  const app = makeApp(
    { db: dbPath, publicUrl: 'http://board.example:8150', wakeSettleSeconds: 0, forge: { api: 'https://forge.example', ...forgeCfg } },
    {
      now: () => clock.t,
      fetch: async (url, init = {}) => {
        const auth = init.headers?.Authorization || '';
        calls.push({ url: String(url), auth, at: clock.t });
        const ans = await handler(String(url), init);
        const hdrs = ans.headers || {};
        return {
          ok: ans.status >= 200 && ans.status < 300,
          status: ans.status,
          headers: { get: (k) => { const found = Object.keys(hdrs).find((x) => x.toLowerCase() === k.toLowerCase()); return found ? hdrs[found] : null; } },
          json: async () => ans.body ?? null,
        };
      },
      log: (m) => logs.push(String(m)),
    },
  );
  return { app, calls };
}

function seedDoneCommit(app, as, { title, repo, commit = 'abc1234', branch = 'main', kind = 'commit', workflow = 'ci' }) {
  const check = kind === 'ci' ? { kind: 'ci', repo, workflow, commit } : { kind: 'commit', repo, branch, commit };
  const tid = app.api(as('router'), 'POST', '/api/tickets', { title, project: 'Alpha', worker: 'ann', check }).body.ticket.id;
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${tid}/claim`, {}).status, 200);
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${tid}/done`, { evidence: 'pushed' }).status, 200);
  return tid;
}

test('T506: 50 tickets on 3 unseen repos over a simulated day ask once per repo, survive restarts, show plain notice, and resume when token appears', async () => {
  assert.equal(RULES, 16, 'T506 must not bump RULES');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muster-t506-'));
  const dbPath = path.join(dir, 'board.db');
  const tokenFile = path.join(dir, 'github-token');
  const clock = { t: Date.UTC(2026, 6, 1, 12, 0, 0) };
  const logs = [];
  const allCalls = [];
  const handler = (url, init) => {
    const hasAuth = !!init.headers?.Authorization;
    if (!hasAuth) return { status: 404, body: { message: 'Not Found' } };
    return { status: 200, body: { status: 'ahead' } };
  };
  const open = () => {
    const b = makeBoard({ dbPath, clock, forgeCfg: { tokenFile }, handler, logs });
    const orig = b.calls;
    return {
      app: b.app,
      calls: orig,
      as: (name) => ({ name, role: name === 'router' ? 'foreman' : 'seat' }),
      flush: () => { allCalls.push(...orig); orig.length = 0; },
    };
  };

  let b = null;
  try {
    b = open();
    b.app.store.tokens.mint('router', 'foreman');
    b.app.store.tokens.mint('ann', 'seat');
    b.app.api(H, 'POST', '/api/projects', { name: 'Alpha', lead: null });

    const repos = ['org/private-a', 'org/private-b', 'org/private-c'];
    const tids = [];
    for (let i = 0; i < 50; i++) {
      const hex = (0x1000000 + i).toString(16);
      tids.push(seedDoneCommit(b.app, b.as, { title: `Work ${i + 1}`, repo: repos[i % 3], commit: hex }));
    }

    // Simulate 23 hours 50 minutes, ticking every 5 minutes, with 3 restarts in the middle
    const restartSteps = new Set([10, 100, 200]);
    for (let step = 0; step < 286; step++) {
      await b.app.tick();
      b.flush();
      if (restartSteps.has(step)) {
        b.app.store.close();
        b = open();
      }
      clock.t += 5 * MIN;
    }

    // Exactly 2 requests per unseen repo (compare 404 + /repos/<repo> 404 = 6 total) across 50 tickets, 286 ticks, and 3 restarts
    assert.equal(allCalls.length, 6, `expected 6 requests for 3 unseen repos, got ${allCalls.length}`);
    assert.deepEqual([...new Set(allCalls.map((c) => c.url.match(/\/repos\/([^/]+\/[^/]+)/)[1]))].sort(), repos);
    // Nothing passed because it couldn't be asked
    for (const id of tids) assert.equal(b.app.S.tickets.get(id).state, 'claimed_done');
    // Logged once per unseen repo, not 286 times
    const unseenLogs = logs.filter((l) => l.includes("the board can't see this repo"));
    assert.equal(unseenLogs.length, 3, `expected 3 unseen log lines, got ${unseenLogs.length}`);

    // Plain notice appears on ticket API, ticket HTML page, exceptions API, and short list HTML page
    const tJson = b.app.api(b.as('ann'), 'GET', `/api/tickets/${tids[0]}`).body.ticket;
    assert.equal(tJson.checkProblem, "the board can't see this repo");
    const ex = b.app.exceptions();
    assert.equal(ex.forge.unseen.length, 3);
    assert.equal(ex.forge.unseen.reduce((a, u) => a + u.count, 0), 50);
    const homeHtml = views.home(ex, H);
    assert.match(homeHtml, /the board can&#39;t see this repo|the board can't see this repo/i);
    assert.match(homeHtml, /org\/private-a/);
    const ticketHtml = views.ticket({ ...b.app.card(b.app.S.tickets.get(tids[0])), told: [] }, b.app.store.eventsOf(tids[0]), clock.t, H);
    assert.match(ticketHtml, /the board can&#39;t see this repo|the board can't see this repo/i);

    // Advance past 24 hours: asks once per repo again (compare + /repos probe = 6 more -> 12 total)
    clock.t += 30 * MIN;
    await b.app.tick();
    b.flush();
    assert.equal(allCalls.length, 12, `expected 12 requests after 24h window, got ${allCalls.length}`);
    for (const id of tids) assert.equal(b.app.S.tickets.get(id).state, 'claimed_done');

    // Token file appears: immediately clears unseen cache (no restart needed) and verifies all 50 tickets
    const secretToken = 'ghp_secret_value_never_saved_in_meta';
    fs.writeFileSync(tokenFile, secretToken + '\n', 'utf8');
    await b.app.tick();
    b.flush();
    assert.equal(allCalls.length, 62, 'all 50 tickets checked immediately once token file appeared');
    for (const id of tids) assert.equal(b.app.S.tickets.get(id).state, 'checked_done');
    // Raw token must never appear in store.meta
    const rawMeta = b.app.store.meta.get('forge_guard') || '';
    assert.ok(!rawMeta.includes(secretToken), 'raw token must never be stored in store.meta');
    assert.equal(b.app.exceptions().forge.unseen.length, 0);
  } finally {
    try { b?.app.store.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('T506: 403 and 429 stop at GitHub reset time (without and with a token) and survive restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muster-t506-rl-'));
  const dbPath = path.join(dir, 'board.db');
  const clock = { t: Date.UTC(2026, 6, 2, 10, 0, 0) };
  const resetAt = clock.t + 45 * MIN;
  let mode = '403';
  const handler = () => {
    if (mode === '403') return { status: 403, headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(Math.floor(resetAt / 1000)) }, body: { message: 'API rate limit exceeded' } };
    if (mode === '429') return { status: 429, headers: { 'Retry-After': '180' }, body: { message: 'Too Many Requests' } };
    return { status: 200, body: { status: 'ahead' } };
  };

  let b = null; let b2 = null;
  try {
    // 1. Unauthenticated 403 with X-RateLimit-Reset
    b = makeBoard({ dbPath, clock, forgeCfg: {}, handler });
    b.app.store.tokens.mint('router', 'foreman');
    b.app.store.tokens.mint('ann', 'seat');
    b.app.api(H, 'POST', '/api/projects', { name: 'Alpha', lead: null });
    const as = (n) => ({ name: n, role: n === 'router' ? 'foreman' : 'seat' });
    const t1 = seedDoneCommit(b.app, as, { title: 'A', repo: 'org/r1', commit: 'aaaa111' });
    const t2 = seedDoneCommit(b.app, as, { title: 'B', repo: 'org/r2', commit: 'bbbb222' });
    const t3 = seedDoneCommit(b.app, as, { title: 'C', repo: 'org/r3', commit: 'cccc333' });

    await b.app.tick();
    assert.equal(b.calls.length, 1, '403 must stop immediately on first ticket, not hit r2/r3');
    assert.equal(b.app.exceptions().forge.rateLimitedUntil, resetAt);
    // Restart 20 min later (still before resetAt): zero requests
    clock.t += 20 * MIN;
    b.app.store.close();
    b = makeBoard({ dbPath, clock, forgeCfg: {}, handler });
    await b.app.tick();
    assert.equal(b.calls.length, 0, 'rate limit pause must survive restart');
    // Advance to resetAt and switch fake GitHub to 200 -> resumes and closes all 3
    mode = '200';
    clock.t = resetAt;
    await b.app.tick();
    assert.equal(b.calls.length, 3);
    for (const id of [t1, t2, t3]) assert.equal(b.app.S.tickets.get(id).state, 'checked_done');
    b.app.store.close();

    // 2. Authenticated token still respects 429 Retry-After across restart
    const dbPath2 = path.join(dir, 'board2.db');
    mode = '429';
    b2 = makeBoard({ dbPath: dbPath2, clock, forgeCfg: { token: 'ghp_tok_1' }, handler });
    b2.app.store.tokens.mint('router', 'foreman');
    b2.app.store.tokens.mint('ann', 'seat');
    b2.app.api(H, 'POST', '/api/projects', { name: 'Alpha', lead: null });
    const t4 = seedDoneCommit(b2.app, as, { title: 'D', repo: 'org/r4', commit: 'dddd444' });
    const t5 = seedDoneCommit(b2.app, as, { title: 'E', repo: 'org/r5', commit: 'eeee555' });
    await b2.app.tick();
    assert.equal(b2.calls.length, 1, 'authenticated 429 must stop immediately');
    clock.t += 60 * 1000; // 60s < 180s Retry-After
    b2.app.store.close();
    b2 = makeBoard({ dbPath: dbPath2, clock, forgeCfg: { token: 'ghp_tok_1' }, handler });
    await b2.app.tick();
    assert.equal(b2.calls.length, 0, 'authenticated Retry-After must survive restart');
    mode = '200';
    clock.t += 121 * 1000; // past 180s
    await b2.app.tick();
    assert.equal(b2.calls.length, 2);
    assert.equal(b2.app.S.tickets.get(t4).state, 'checked_done');
    assert.equal(b2.app.S.tickets.get(t5).state, 'checked_done');
  } finally {
    try { b?.app.store.close(); } catch {}
    try { b2?.app.store.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('T506: unauthenticated hard cap never exceeds 20 requests per hour even across 35 distinct repos and restarts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muster-t506-cap-'));
  const dbPath = path.join(dir, 'board.db');
  const clock = { t: Date.UTC(2026, 6, 3, 10, 0, 0) };
  let totalCalls = 0;
  const handler = () => { totalCalls += 1; return { status: 404, body: { message: 'Not Found' } }; };

  let b = null;
  try {
    b = makeBoard({ dbPath, clock, forgeCfg: {}, handler });
    b.app.store.tokens.mint('router', 'foreman');
    b.app.store.tokens.mint('ann', 'seat');
    b.app.api(H, 'POST', '/api/projects', { name: 'Alpha', lead: null });
    const as = (n) => ({ name: n, role: n === 'router' ? 'foreman' : 'seat' });
    for (let i = 0; i < 35; i++) {
      seedDoneCommit(b.app, as, { title: `Repo ${i}`, repo: `org/distinct-${i}`, commit: (0x2000000 + i).toString(16) });
    }

    await b.app.tick();
    assert.equal(totalCalls, 20, 'first hour must stop at exactly 20 unauthenticated requests');

    // Tick repeatedly and restart within the same hour: still capped at 20
    clock.t += 30 * MIN;
    b.app.store.close();
    b = makeBoard({ dbPath, clock, forgeCfg: {}, handler });
    await b.app.tick();
    assert.equal(totalCalls, 20, 'hourly cap must survive restart within the same hour');

    // Past 1 hour: next batch of distinct repos runs, still capped at 20 requests in the new hour (40 total)
    clock.t += 31 * MIN;
    await b.app.tick();
    assert.equal(totalCalls, 40, 'second hour must also stay capped at 20 requests');
  } finally {
    try { b?.app.store.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('T506: changing token file contents immediately resets 404/rate-limit state and re-checks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muster-t506-tok-'));
  const dbPath = path.join(dir, 'board.db');
  const tokenFile = path.join(dir, 'tok');
  const clock = { t: Date.UTC(2026, 6, 4, 10, 0, 0) };
  fs.writeFileSync(tokenFile, 'old-token', 'utf8');
  const handler = (_url, init) => {
    if (init.headers?.Authorization === 'Bearer new-token') return { status: 200, body: { status: 'ahead' } };
    return { status: 403, headers: { 'X-RateLimit-Reset': String(Math.floor((clock.t + HOUR) / 1000)) }, body: null };
  };

  let b = null;
  try {
    b = makeBoard({ dbPath, clock, forgeCfg: { tokenFile }, handler });
    b.app.store.tokens.mint('router', 'foreman');
    b.app.store.tokens.mint('ann', 'seat');
    b.app.api(H, 'POST', '/api/projects', { name: 'Alpha', lead: null });
    const as = (n) => ({ name: n, role: n === 'router' ? 'foreman' : 'seat' });
    const tid = seedDoneCommit(b.app, as, { title: 'Swap token', repo: 'org/priv', commit: 'abcdef1' });

    await b.app.tick();
    assert.equal(b.calls.length, 1);
    assert.equal(b.app.S.tickets.get(tid).state, 'claimed_done');
    assert.ok(b.app.exceptions().forge.rateLimitedUntil > clock.t);

    // Swap token file -> very next tick (1 second later, well before reset) clears state and passes
    clock.t += 1000;
    fs.writeFileSync(tokenFile, 'new-token', 'utf8');
    await b.app.tick();
    assert.equal(b.calls.length, 2);
    assert.equal(b.app.S.tickets.get(tid).state, 'checked_done');
  } finally {
    try { b?.app.store.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('T506: authenticated 403 with remaining > 0 marks only that repo unseen without halting other repos', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muster-t506-perm-'));
  const dbPath = path.join(dir, 'board.db');
  const clock = { t: Date.UTC(2026, 6, 5, 10, 0, 0) };
  const handler = (url) => {
    if (url.includes('/org/denied/')) {
      return { status: 403, headers: { 'X-RateLimit-Remaining': '4999', 'X-RateLimit-Reset': String(Math.floor((clock.t + HOUR) / 1000)) }, body: { message: 'Resource not accessible' } };
    }
    return { status: 200, body: { status: 'ahead' } };
  };
  let b = null;
  try {
    b = makeBoard({ dbPath, clock, forgeCfg: { token: 'pat_scoped' }, handler });
    b.app.store.tokens.mint('router', 'foreman');
    b.app.store.tokens.mint('ann', 'seat');
    b.app.api(H, 'POST', '/api/projects', { name: 'Alpha', lead: null });
    const as = (n) => ({ name: n, role: n === 'router' ? 'foreman' : 'seat' });
    const tDenied1 = seedDoneCommit(b.app, as, { title: 'Denied 1', repo: 'org/denied', commit: '1111111' });
    const tDenied2 = seedDoneCommit(b.app, as, { title: 'Denied 2', repo: 'Org/Denied', commit: '2222222' });
    const tAllowed = seedDoneCommit(b.app, as, { title: 'Allowed', repo: 'org/allowed', commit: '3333333' });

    await b.app.tick();
    assert.equal(b.calls.length, 2, 'case-insensitive repo dedup skips second denied ticket while allowed repo still runs');
    assert.equal(b.app.S.tickets.get(tDenied1).state, 'claimed_done');
    assert.equal(b.app.S.tickets.get(tDenied2).state, 'claimed_done');
    assert.equal(b.app.S.tickets.get(tAllowed).state, 'checked_done');
    assert.equal(b.app.exceptions().forge.rateLimitedUntil, null);
    assert.equal(b.app.exceptions().forge.unseen.length, 1);
    assert.equal(b.app.exceptions().forge.unseen[0].count, 2);
  } finally {
    try { b?.app.store.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('T506: public repo with commit not pushed yet is NOT marked unseen (re-probes /repos/<repo>), and passes once pushed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muster-t506-pub-'));
  const dbPath = path.join(dir, 'board.db');
  const clock = { t: Date.UTC(2026, 6, 6, 10, 0, 0) };
  const pushed = new Set(['aaaaaaa']);
  const handler = (url) => {
    const m = url.match(/\/compare\/([0-9a-f]+)\.\.\./);
    if (!m) return { status: 200, body: { private: false } };
    return pushed.has(m[1]) ? { status: 200, body: { status: 'ahead' } } : { status: 404, body: { message: 'Not Found' } };
  };
  let b = null;
  try {
    b = makeBoard({ dbPath, clock, forgeCfg: {}, handler });
    b.app.store.tokens.mint('router', 'foreman');
    b.app.store.tokens.mint('ann', 'seat');
    b.app.api(H, 'POST', '/api/projects', { name: 'Alpha', lead: null });
    const as = (n) => ({ name: n, role: n === 'router' ? 'foreman' : 'seat' });

    const early = seedDoneCommit(b.app, as, { title: 'Before push', repo: 'org/public', commit: 'bbbbbbb' });
    await b.app.tick();
    assert.equal(b.app.api(H, 'GET', `/api/tickets/${early}`).body.ticket.checkProblem, undefined, 'visible public repo must not be labeled unseen');
    assert.equal(b.app.exceptions().forge.unseen.length, 0);

    const other = seedDoneCommit(b.app, as, { title: 'Already pushed', repo: 'org/public', commit: 'aaaaaaa' });
    pushed.add('bbbbbbb');
    clock.t += 5 * MIN;
    await b.app.tick();
    assert.equal(b.app.S.tickets.get(early).state, 'checked_done', 'early ticket must pass once pushed without waiting 24h');
    assert.equal(b.app.S.tickets.get(other).state, 'checked_done', 'other ticket on same public repo must pass immediately');

    // After 25 hours, a new compare 404 on the same public repo re-probes /repos/<repo> (200) and still never marks it unseen
    clock.t += 25 * HOUR;
    const late = seedDoneCommit(b.app, as, { title: 'Later unpushed', repo: 'org/public', commit: 'ccccccc' });
    await b.app.tick();
    assert.equal(b.app.api(H, 'GET', `/api/tickets/${late}`).body.ticket.checkProblem, undefined);
    assert.equal(b.app.exceptions().forge.unseen.length, 0);
  } finally {
    try { b?.app.store.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('T506: fair scheduling under the 20/hr cap prevents waiting checks from starving a newly pushed ticket, and rate-limit expiry bumps pageMark', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muster-t506-fair-'));
  const dbPath = path.join(dir, 'board.db');
  const clock = { t: Date.UTC(2026, 6, 7, 10, 0, 0) };
  const handler = (url) => (url.includes('fffffff') ? { status: 200, body: { status: 'ahead' } } : { status: 200, body: { status: 'behind' } });
  let b = null;
  try {
    b = makeBoard({ dbPath, clock, forgeCfg: {}, handler });
    b.app.store.tokens.mint('router', 'foreman');
    b.app.store.tokens.mint('ann', 'seat');
    b.app.api(H, 'POST', '/api/projects', { name: 'Alpha', lead: null });
    const as = (n) => ({ name: n, role: n === 'router' ? 'foreman' : 'seat' });

    for (let i = 0; i < 8; i++) {
      seedDoneCommit(b.app, as, { title: `Waiting ${i}`, repo: `org/pub${i}`, commit: `000000${i}` });
    }
    for (let step = 0; step < 36; step++) {
      clock.t += 5 * MIN;
      await b.app.tick();
    }
    const ninth = seedDoneCommit(b.app, as, { title: 'Ready now', repo: 'org/pub1', commit: 'fffffff' });
    const tStart = clock.t;
    for (let step = 0; step < 12; step++) {
      clock.t += 5 * MIN;
      await b.app.tick();
      if (b.app.S.tickets.get(ninth).state === 'checked_done') break;
    }
    assert.equal(b.app.S.tickets.get(ninth).state, 'checked_done', 'ninth ticket must not starve behind 8 waiting checks');
    assert.ok(clock.t - tStart <= 25 * MIN, `expected ninth ticket to pass quickly, took ${(clock.t - tStart) / MIN} min`);
    const lastHourCalls = b.calls.filter((c) => c.at > clock.t - HOUR).length;
    assert.ok(lastHourCalls <= 20, `cap must still hold (got ${lastHourCalls})`);
  } finally {
    try { b?.app.store.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }

  // Rate-limit expiry bumps pageMark so open pages clear "paused until"
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'muster-t506-mark-'));
  let b2 = null;
  try {
    const clock2 = { t: Date.UTC(2026, 6, 7, 15, 0, 0) };
    const resetSec = Math.floor((clock2.t + 30 * MIN) / 1000);
    b2 = makeBoard({
      dbPath: path.join(dir2, 'b.db'),
      clock: clock2,
      forgeCfg: {},
      handler: () => ({ status: 403, headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(resetSec) } }),
    });
    b2.app.store.tokens.mint('router', 'foreman');
    b2.app.store.tokens.mint('ann', 'seat');
    b2.app.api(H, 'POST', '/api/projects', { name: 'Alpha', lead: null });
    const as = (n) => ({ name: n, role: n === 'router' ? 'foreman' : 'seat' });
    seedDoneCommit(b2.app, as, { title: 'Paused', repo: 'org/z', commit: '1234567' });
    await b2.app.tick();
    const markPaused = b2.app.pageMark();
    assert.ok(b2.app.exceptions().forge.rateLimitedUntil > clock2.t);
    clock2.t += 31 * MIN;
    assert.equal(b2.app.exceptions().forge.rateLimitedUntil, null);
    assert.ok(b2.app.pageMark() > markPaused, 'pageMark must advance once rate-limit pause expires');
  } finally {
    try { b2?.app.store.close(); } catch {}
    try { fs.rmSync(dir2, { recursive: true, force: true }); } catch {}
  }
});
