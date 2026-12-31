/* Daily wait-alarm digest, silent-scanner detection, /api/wait-items, and git/retired-board scanner tests. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeApp } from '../src/app.mjs';
import { exportBackup } from '../src/backup.mjs';
import { runWaitScan, scanGitRepo, scanRetiredBoards } from '../scripts/wait-scan.mjs';

const H = { name: 'boss', role: 'human' };
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// 2027-01-01 is Friday. 2027-01-03 is Sunday, 01-10 is Sunday, 01-17 is Sunday, 01-24 is Sunday.
const FRI_14 = Date.UTC(2027, 0, 1, 14, 0, 0);
const THU_14 = Date.UTC(2026, 11, 31, 14, 0, 0);

function rig({ startAt = THU_14, waitAlarm = { hour: 14, tz: 'UTC', weeklyDay: 1, staleHours: 36, boxes: [] }, cfg = {} } = {}) {
  const clock = { t: startAt };
  const sent = { dm: [], ntfy: [] };
  const logs = [];
  const fetch = async (url, init = {}) => {
    if (String(url).endsWith('/send')) {
      const m = JSON.parse(init.body);
      sent.dm.push({ ...m, at: clock.t });
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, delivered_to: 1 }) };
    }
    if (String(url).startsWith('https://ntfy.example')) {
      sent.ntfy.push({ at: clock.t, title: init.headers?.Title || '', body: String(init.body || '') });
      return { ok: true, status: 200, text: async () => '{}' };
    }
    throw new Error('unexpected fetch ' + url);
  };
  const app = makeApp({
    publicUrl: 'http://board.example:8150',
    wakeSettleSeconds: 0,
    unansweredMinutes: 0,
    chillacks: { url: 'http://hub.example', from: 'muster', token: 'ht' },
    ntfy: { url: 'https://ntfy.example', topic: 'alerts', token: 'nt' },
    waitAlarm,
    ...cfg,
  }, { now: () => clock.t, fetch, log: (m) => logs.push(String(m)) });
  app.store.human.signinCode(H.name, clock.t);
  const tok = {};
  for (const [n, role] of [['lead', 'foreman'], ['ann', 'seat'], ['bob', 'seat'], ['cat', 'seat'], ['rep', 'reporter']]) {
    tok[n] = app.store.tokens.verify(app.store.tokens.mint(n, role, clock.t));
  }
  assert.equal(app.api(H, 'POST', '/api/projects', { name: 'alpha', lead: 'bob', quiet: true }).status, 200);
  const digestsFor = (seat) => sent.dm.filter((m) => m.to === seat && /Waiting work|Weekly waiting-work digest/.test(m.text));
  return { app, clock, sent, logs, tok, digestsFor };
}

test('wait-alarm: closed Sundays send nothing (2027-01-03, 10, 17, 24) and Monday excludes Sunday from waiting days', async () => {
  const r = rig({ startAt: FRI_14 });
  // Open and mark done on Friday 14:00 UTC, then clear reviewer so it sits in claimed_done with no reviewer
  const o = r.app.api(r.tok.lead, 'POST', '/api/tickets', { title: 'friday job', project: 'alpha', worker: 'ann', reviewer: 'cat', check: { kind: 'review' } });
  assert.equal(o.status, 200);
  assert.equal(r.app.api(r.tok.ann, 'POST', '/api/tickets/T1/claim', {}).status, 200);
  assert.equal(r.app.api(r.tok.ann, 'POST', '/api/tickets/T1/done', { evidence: 'built' }).status, 200);
  assert.equal(r.app.api(r.tok.lead, 'POST', '/api/tickets/T1/set', { fields: { reviewer: null } }).status, 200);
  await r.app.tick(); // flush assigned wake

  // On Sunday 2027-01-03 14:00 -> nothing sent
  r.clock.t = Date.UTC(2027, 0, 3, 14, 0, 0);
  await r.app.tick();
  assert.equal(r.digestsFor('bob').length, 0);

  // On Monday 2027-01-04 14:00 -> Fri 14 to Mon 14 is 3 calendar days, BUT Sunday excluded = only 2 waiting days!
  r.clock.t = Date.UTC(2027, 0, 4, 14, 0, 0);
  await r.app.tick();
  assert.equal(r.digestsFor('bob').length, 0, 'Monday must not count Sunday as a waiting day');

  // On Tuesday 2027-01-05 14:00 -> 3 waiting days (Fri->Sat, Sat->Sun excluded, Mon->Tue) -> fires once to lead bob!
  r.clock.t = Date.UTC(2027, 0, 5, 14, 0, 0);
  await r.app.tick();
  assert.equal(r.digestsFor('bob').length, 1);
  assert.match(r.digestsFor('bob')[0].text, /T1.*done 3d with no reviewer/);
  assert.equal(r.sent.ntfy.length, 0, 'wait digests never page the human');

  // Verify every closed Sunday (01-10, 01-17, 01-24) sends zero wait digests even when new items exist
  for (const day of [10, 17, 24]) {
    r.clock.t = Date.UTC(2027, 0, day, 14, 0, 0);
    const before = r.digestsFor('bob').length;
    await r.app.tick();
    assert.equal(r.digestsFor('bob').length, before, `Sunday 2027-01-${day} must send nothing`);
  }
});

test('wait-alarm: claimed_done with reviewer hits reviewer at 3d and lead at 5d; stray note does not reset clock', async () => {
  // Start Monday 2027-01-04 14:00 UTC (so Mon->Thu is 3d with no Sunday; Mon->Sat is 5d with no Sunday)
  const mon = Date.UTC(2027, 0, 4, 14, 0, 0);
  const r = rig({ startAt: mon });
  assert.equal(r.app.api(r.tok.lead, 'POST', '/api/tickets', { title: 'review job', project: 'alpha', worker: 'ann', reviewer: 'cat', check: { kind: 'review' } }).status, 200);
  assert.equal(r.app.api(r.tok.ann, 'POST', '/api/tickets/T1/claim', {}).status, 200);
  assert.equal(r.app.api(r.tok.ann, 'POST', '/api/tickets/T1/done', { evidence: 'built' }).status, 200);
  await r.app.tick();

  // Stray note on Wednesday must NOT reset the done clock
  r.clock.t = mon + 2 * DAY;
  assert.equal(r.app.api(r.tok.ann, 'POST', '/api/tickets/T1/note', { text: 'ping' }).status, 200);
  await r.app.tick();
  assert.equal(r.digestsFor('cat').length, 0);
  assert.equal(r.digestsFor('bob').length, 0);

  // Day 3 (Thursday): reviewer cat hears, lead bob stays silent
  r.clock.t = mon + 3 * DAY;
  await r.app.tick();
  assert.equal(r.digestsFor('cat').length, 1);
  assert.match(r.digestsFor('cat')[0].text, /T1.*waiting for your review \(3d\)/);
  assert.equal(r.digestsFor('bob').length, 0);

  // Day 5 (Saturday): lead bob also hears; cat gets nothing new (already seen T1)
  r.clock.t = mon + 5 * DAY;
  await r.app.tick();
  assert.equal(r.digestsFor('bob').length, 1);
  assert.match(r.digestsFor('bob')[0].text, /T1.*waiting on reviewer cat \(5d\)/);
  assert.equal(r.digestsFor('cat').length, 1, 'ordinary day stays silent when nothing new for cat');
  assert.equal(r.sent.ntfy.length, 0);
});

test('wait-alarm: blocked >= 14 waiting days fires from block event (not t.updated) and skips future notBefore gates', async () => {
  const mon = Date.UTC(2027, 0, 4, 14, 0, 0);
  const r = rig({ startAt: mon });
  assert.equal(r.app.api(r.tok.lead, 'POST', '/api/tickets', { title: 'stuck job', project: 'alpha', worker: 'ann' }).status, 200);
  assert.equal(r.app.api(r.tok.ann, 'POST', '/api/tickets/T1/claim', {}).status, 200);
  assert.equal(r.app.api(r.tok.ann, 'POST', '/api/tickets/T1/block', { reason: 'waiting on parts' }).status, 200);

  // Also a future calendar gate blocked or queued: must be skipped
  assert.equal(r.app.api(r.tok.lead, 'POST', '/api/tickets', {
    title: 'future gate', project: 'alpha', worker: 'ann', notBefore: mon + 60 * DAY,
  }).status, 200);
  await r.app.tick();

  // Add a note on day 12: must NOT reset the block clock
  r.clock.t = mon + 12 * DAY;
  assert.equal(r.app.api(r.tok.ann, 'POST', '/api/tickets/T1/note', { text: 'still waiting' }).status, 200);
  await r.app.tick();
  assert.equal(r.digestsFor('bob').length, 0);

  // 14 waiting days excluding 2 Sundays (Jan 10, Jan 17) = 16 calendar days -> Wed Jan 20 14:00
  r.clock.t = mon + 16 * DAY;
  await r.app.tick();
  assert.equal(r.digestsFor('bob').length, 1);
  assert.match(r.digestsFor('bob')[0].text, /T1.*blocked 14d/);
  assert.doesNotMatch(r.digestsFor('bob')[0].text, /future gate/);
});

test('wait-alarm: silent scanner (never reported AND stale >36h) vs twin (reported on time -> no line)', async () => {
  const tue = Date.UTC(2027, 0, 5, 14, 0, 0);
  const r = rig({
    startAt: tue,
    waitAlarm: {
      hour: 14, tz: 'UTC', weeklyDay: 1, staleHours: 36,
      boxes: [
        { box: 'box-never', lead: 'bob' },
        { box: 'box-stale', lead: 'bob' },
        { box: 'box-ok', lead: 'bob' },
      ],
    },
  });

  // box-stale reports at t=0, box-ok reports at t=0
  assert.equal(r.app.api(r.tok.rep, 'POST', '/api/wait-items', { box: 'box-stale', items: [] }).status, 200);
  assert.equal(r.app.api(r.tok.rep, 'POST', '/api/wait-items', { box: 'box-ok', items: [] }).status, 200);

  // Day 1 (t=0, 14:00): box-never has NEVER reported -> flagged; box-stale and box-ok just reported -> NO line!
  await r.app.tick();
  assert.equal(r.digestsFor('bob').length, 1);
  const d1 = r.digestsFor('bob')[0].text;
  assert.match(d1, /no scan from box-never since .* \(never reported\)/);
  assert.doesNotMatch(d1, /no scan from box-stale/);
  assert.doesNotMatch(d1, /no scan from box-ok/);

  // Advance 48h (Thu 14:00); box-ok reports again on time, box-stale does NOT (>36h stale!)
  r.clock.t = tue + 48 * HOUR;
  assert.equal(r.app.api(r.tok.rep, 'POST', '/api/wait-items', { box: 'box-ok', items: [] }).status, 200);
  await r.app.tick();
  assert.equal(r.digestsFor('bob').length, 2);
  const d2 = r.digestsFor('bob')[1].text;
  assert.match(d2, /no scan from box-stale since /);
  assert.match(d2, /and 1 as before/, 'box-never still present as before');
  assert.doesNotMatch(d2, /no scan from box-ok/, 'twin: box reported on time has no line');
});

test('wait-alarm: daily delta vs silence vs weekly full list, and cleared item re-entering counts as new', async () => {
  const tue = Date.UTC(2027, 0, 5, 14, 0, 0);
  const r = rig({
    startAt: tue,
    waitAlarm: { hour: 14, tz: 'UTC', weeklyDay: 1, staleHours: 36, boxes: [{ box: 'box-a', lead: 'bob' }] },
  });

  // Tue: 1 item -> sent
  assert.equal(r.app.api(r.tok.rep, 'POST', '/api/wait-items', {
    box: 'box-a',
    items: [{ kind: 'branch', repo: 'demo', label: 'unmerged local branch feat-1', days: 8 }],
  }).status, 200);
  await r.app.tick();
  assert.equal(r.digestsFor('bob').length, 1);
  assert.match(r.digestsFor('bob')[0].text, /feat-1/);

  // Wed: same item -> NOTHING new -> stays silent!
  r.clock.t = tue + 1 * DAY;
  assert.equal(r.app.api(r.tok.rep, 'POST', '/api/wait-items', {
    box: 'box-a',
    items: [{ kind: 'branch', repo: 'demo', label: 'unmerged local branch feat-1', days: 9 }],
  }).status, 200);
  await r.app.tick();
  assert.equal(r.digestsFor('bob').length, 1, 'ordinary day with nothing new stays silent');

  // Thu: 1 new item beside feat-1 -> sends new item + "and 1 as before"
  r.clock.t = tue + 2 * DAY;
  assert.equal(r.app.api(r.tok.rep, 'POST', '/api/wait-items', {
    box: 'box-a',
    items: [
      { kind: 'branch', repo: 'demo', label: 'unmerged local branch feat-1', days: 10 },
      { kind: 'retired_board', repo: 'old', label: 'open card on retired board: pick logo' },
    ],
  }).status, 200);
  await r.app.tick();
  assert.equal(r.digestsFor('bob').length, 2);
  assert.match(r.digestsFor('bob')[1].text, /pick logo/);
  assert.match(r.digestsFor('bob')[1].text, /and 1 as before/);
  assert.doesNotMatch(r.digestsFor('bob')[1].text, /feat-1/);

  // Fri: feat-1 clears -> stays silent (and prunes feat-1 from seen)
  r.clock.t = tue + 3 * DAY;
  assert.equal(r.app.api(r.tok.rep, 'POST', '/api/wait-items', {
    box: 'box-a',
    items: [{ kind: 'retired_board', repo: 'old', label: 'open card on retired board: pick logo' }],
  }).status, 200);
  await r.app.tick();
  assert.equal(r.digestsFor('bob').length, 2);

  // Sat: feat-1 re-enters -> treated as new again!
  r.clock.t = tue + 4 * DAY;
  assert.equal(r.app.api(r.tok.rep, 'POST', '/api/wait-items', {
    box: 'box-a',
    items: [
      { kind: 'branch', repo: 'demo', label: 'unmerged local branch feat-1', days: 8 },
      { kind: 'retired_board', repo: 'old', label: 'open card on retired board: pick logo' },
    ],
  }).status, 200);
  await r.app.tick();
  assert.equal(r.digestsFor('bob').length, 3);
  assert.match(r.digestsFor('bob')[2].text, /feat-1/);

  // Mon (weeklyDay=1): sends the WHOLE current list in full
  r.clock.t = Date.UTC(2027, 0, 11, 14, 0, 0);
  assert.equal(r.app.api(r.tok.rep, 'POST', '/api/wait-items', {
    box: 'box-a',
    items: [
      { kind: 'branch', repo: 'demo', label: 'unmerged local branch feat-1', days: 10 },
      { kind: 'retired_board', repo: 'old', label: 'open card on retired board: pick logo' },
    ],
  }).status, 200);
  await r.app.tick();
  assert.equal(r.digestsFor('bob').length, 4);
  assert.match(r.digestsFor('bob')[3].text, /Weekly waiting-work digest \(2\)/);
  assert.match(r.digestsFor('bob')[3].text, /feat-1/);
  assert.match(r.digestsFor('bob')[3].text, /pick logo/);
});

test('POST /api/wait-items: reporter-only auth, strict input caps/sanitization, and zero scanner text in events or backups', () => {
  const r = rig({ waitAlarm: { hour: 14, tz: 'UTC', weeklyDay: 1, staleHours: 36, boxes: [{ box: 'box-a', lead: 'bob' }] } });
  assert.equal(r.app.api(r.tok.ann, 'POST', '/api/wait-items', { box: 'box-a', items: [] }).status, 403);
  assert.equal(r.app.api(r.tok.rep, 'POST', '/api/wait-items', { box: 'bad\nbox', items: [] }).status, 400);
  assert.equal(r.app.api(r.tok.rep, 'POST', '/api/wait-items', {
    box: 'box-a',
    items: [{ kind: 'branch', label: 'line1\nline2' }],
  }).status, 400);
  assert.equal(r.app.api(r.tok.rep, 'POST', '/api/wait-items', {
    box: 'box-a',
    items: Array.from({ length: 101 }, (_, i) => ({ kind: 'branch', label: 'b' + i })),
  }).status, 400);

  const okRes = r.app.api(r.tok.rep, 'POST', '/api/wait-items', {
    box: 'box-a',
    items: [{ kind: 'branch', repo: 'secret-private-repo', label: 'unmerged local branch private-work-xyz', days: 9 }],
  });
  assert.equal(okRes.status, 200);
  const evJson = JSON.stringify(r.app.store.allEvents());
  assert.ok(!evJson.includes('private-work-xyz'), 'scanner items must never enter the event log');
  assert.ok(!exportBackup(r.app.store, r.clock.t).text.includes('private-work-xyz'), 'scanner items must never enter backups');
});

test('scripts/wait-scan.mjs: flags 8d unmerged branch, ignores 3d branch and content-equivalent branch on main, warns on fetch error, reads retired cards.json', () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-wait-scan-'));
  const remote = join(dir, 'remote.git');
  const work = join(dir, 'work');
  const boards = join(dir, 'boards');
  try {
    const gitAt = (cwd, args, unixSec) => execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Alice',
        GIT_AUTHOR_EMAIL: 'alice@example.com',
        GIT_COMMITTER_NAME: 'Alice',
        GIT_COMMITTER_EMAIL: 'alice@example.com',
        ...(unixSec ? { GIT_AUTHOR_DATE: `${unixSec} +0000`, GIT_COMMITTER_DATE: `${unixSec} +0000` } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const nowSec = Math.floor(Date.UTC(2027, 0, 15, 12, 0, 0) / 1000);
    const daySec = 86400;

    mkdirSync(remote, { recursive: true });
    gitAt(remote, ['init', '--bare', '-b', 'main']);
    mkdirSync(work, { recursive: true });
    gitAt(work, ['init', '-b', 'main']);
    gitAt(work, ['remote', 'add', 'origin', remote]);
    writeFileSync(join(work, 'base.txt'), 'base\n');
    gitAt(work, ['add', 'base.txt']);
    gitAt(work, ['commit', '-m', 'init'], nowSec - 20 * daySec);
    gitAt(work, ['push', '-u', 'origin', 'main']);

    // 1. 8-day-old unmerged local branch -> MUST be flagged
    gitAt(work, ['checkout', '-b', 'old-unmerged']);
    writeFileSync(join(work, 'old.txt'), 'unmerged change\n');
    gitAt(work, ['add', 'old.txt']);
    gitAt(work, ['commit', '-m', 'old work'], nowSec - 8 * daySec);

    // 2. 3-day-old unmerged local branch -> MUST stay silent (< 7 days)
    gitAt(work, ['checkout', 'main']);
    gitAt(work, ['checkout', '-b', 'fresh-branch']);
    writeFileSync(join(work, 'fresh.txt'), 'fresh change\n');
    gitAt(work, ['add', 'fresh.txt']);
    gitAt(work, ['commit', '-m', 'fresh work'], nowSec - 3 * daySec);

    // 3. 10-day-old branch whose exact content landed on origin/main under a DIFFERENT commit hash -> MUST stay silent
    gitAt(work, ['checkout', 'main']);
    gitAt(work, ['checkout', '-b', 'landed-other-hash']);
    writeFileSync(join(work, 'landed.txt'), 'same content\n');
    gitAt(work, ['add', 'landed.txt']);
    gitAt(work, ['commit', '-m', 'branch commit'], nowSec - 10 * daySec);

    gitAt(work, ['checkout', 'main']);
    writeFileSync(join(work, 'landed.txt'), 'same content\n');
    gitAt(work, ['add', 'landed.txt']);
    gitAt(work, ['commit', '-m', 'main different hash commit'], nowSec - 9 * daySec);
    gitAt(work, ['push', 'origin', 'main']);

    const items = scanGitRepo({ path: work, name: 'demo', lead: 'bob', fetch: true, minDays: 7, now: nowSec * 1000 });
    assert.equal(items.length, 1, JSON.stringify(items));
    assert.equal(items[0].kind, 'branch');
    assert.match(items[0].label, /old-unmerged/);
    assert.equal(items[0].days, 8);

    // 4. Fetch failure emits scan_warning rather than reporting clean
    gitAt(work, ['remote', 'set-url', 'origin', join(dir, 'nonexistent-remote.git')]);
    const warnItems = scanGitRepo({ path: work, name: 'demo', lead: 'bob', fetch: true, minDays: 7, now: nowSec * 1000 });
    assert.equal(warnItems.length, 1);
    assert.equal(warnItems[0].kind, 'scan_warning');
    assert.match(warnItems[0].label, /git fetch failed/);

    // 5. Retired board cards.json fixture
    mkdirSync(join(boards, 'legacy-board'), { recursive: true });
    writeFileSync(join(boards, 'legacy-board', 'cards.json'), JSON.stringify([
      { id: 'c1', title: 'open legacy decision', frm: 'bob', pick: null, at: '2027-01-01T00:00:00Z' },
      { id: 'c2', title: 'decided card', frm: 'bob', pick: 'yes', at: '2027-01-01T00:00:00Z' },
    ]));
    const retired = scanRetiredBoards({ dir: boards, defaultLead: 'lead', now: nowSec * 1000 });
    assert.equal(retired.length, 1);
    assert.equal(retired[0].kind, 'retired_board');
    assert.equal(retired[0].lead, 'bob');
    assert.match(retired[0].label, /open legacy decision/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('waitAlarm config validation rejects typos, Sunday weeklyDay, duplicate boxes, and bad time zones', () => {
  assert.throws(() => makeApp({ wait_alarm: { hour: 14 } }), /waitAlarm/);
  assert.throws(() => makeApp({ waitAlarm: { weeklyDay: 0 } }), /weeklyDay/);
  assert.throws(() => makeApp({ waitAlarm: { tz: 'Mars/Olympus' } }), /tz/);
  assert.throws(() => makeApp({ waitAlarm: { boxes: [{ box: 'a' }, { box: 'a' }] } }), /duplicate box/);
  assert.throws(() => makeApp({ waitAlarm: { staleHours: 0 } }), /staleHours/);
  assert.doesNotThrow(() => makeApp({ waitAlarm: { enabled: true, hour: 14, weeklyDay: 1, staleHours: 36, boxes: [{ box: 'box-a', lead: 'bob' }] } }));
});

test('POST /api/wait-items rejects unconfigured box, never routes to human or unknown seat, and digest sends one line per item to hub', async () => {
  const mon = Date.UTC(2027, 0, 4, 14, 5, 0);
  const r = rig({
    startAt: mon,
    waitAlarm: { hour: 14, tz: 'UTC', weeklyDay: 1, staleHours: 36, boxes: [{ box: 'box-a', lead: 'bob' }] },
  });

  // 1. Unconfigured box is refused with 400
  const uncfg = r.app.api(r.tok.rep, 'POST', '/api/wait-items', {
    box: 'box-zzz',
    items: [{ kind: 'branch', label: 'sneaky', lead: 'boss' }],
  });
  assert.equal(uncfg.status, 400);

  // 2. Item naming human ('boss') or unknown seat ('ghost') falls back to box lead ('bob'), never to human
  const items60 = Array.from({ length: 60 }, (_, i) => ({
    kind: 'branch',
    repo: 'r',
    label: `unmerged local branch number-${i}`,
    days: 9,
    lead: i === 0 ? 'boss' : (i === 1 ? 'ghost' : undefined),
  }));
  const ok = r.app.api(r.tok.rep, 'POST', '/api/wait-items', { box: 'box-a', items: items60 });
  assert.equal(ok.status, 200);
  await r.app.tick();

  assert.equal(r.sent.dm.filter((m) => m.to === 'boss').length, 0, 'wait-alarm must NEVER DM the human');
  assert.equal(r.sent.dm.filter((m) => m.to === 'ghost').length, 0, 'wait-alarm must NEVER DM an unknown seat');
  const bobDms = r.digestsFor('bob');
  assert.equal(bobDms.length, 1);
  // Real text received by hub has one line per item (\n- ), not flattened into one paragraph
  assert.match(bobDms[0].text, /\n- /);
  const seen = (bobDms[0].text.match(/number-\d+/g) || []).length;
  assert.equal(seen, 60, 'all 60 items must reach the lead');

  // 3. Even if a ticket state somehow names the human as reviewer, wait-alarm never DMs the human
  const o = r.app.api(H, 'POST', '/api/tickets', {
    title: 'human reviewed',
    project: 'alpha',
    worker: 'ann',
    reviewer: 'cat',
    check: { kind: 'review' },
  });
  assert.equal(o.status, 200);
  assert.equal(r.app.api(r.tok.ann, 'POST', `/api/tickets/${o.body.ticket.id}/claim`, {}).status, 200);
  assert.equal(r.app.api(r.tok.ann, 'POST', `/api/tickets/${o.body.ticket.id}/done`, { evidence: 'ok' }).status, 200);
  r.app.S.tickets.get(o.body.ticket.id).reviewer = 'boss';
  r.clock.t += 6 * DAY;
  await r.app.tick();
  assert.equal(r.sent.dm.filter((m) => m.to === 'boss').length, 0, 'human reviewer must never receive wait-alarm DM');
});

test('never-reported box timestamp persists across restarts and wait-scan warns on truncation and corrupt cards.json without --prune', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-wait-smalls-'));
  const db = join(dir, 'muster.db');
  const boards = join(dir, 'boards');
  try {
    // 1. Persisted never-reported timestamp does not jump on restart
    const tStart = Date.UTC(2027, 0, 5, 14, 0, 0); // Tue 14:00Z
    const wCfg = { hour: 14, tz: 'UTC', weeklyDay: 1, staleHours: 36, boxes: [{ box: 'box-a', lead: 'bob' }] };
    const fetchStub = async (url, init) => {
      if (String(url).endsWith('/send')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, delivered_to: 1 }) };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    };
    const app1 = makeApp({
      db, publicUrl: 'http://board.example:8150', wakeSettleSeconds: 0, unansweredMinutes: 0,
      chillacks: { url: 'http://hub.example', from: 'muster', token: 'ht' }, waitAlarm: wCfg,
    }, { now: () => tStart, fetch: fetchStub, log: () => {} });
    await app1.tick();
    const firstMsg = app1.store.inbox.ofSeat('bob')[0].text;
    app1.store.close();

    // Restart 6 days later on Monday (weekly digest repeats the never-reported line) -> must still show original date (05/01/2027), NOT 11/01/2027!
    const tMon = Date.UTC(2027, 0, 11, 14, 0, 0);
    const app2 = makeApp({
      db, publicUrl: 'http://board.example:8150', wakeSettleSeconds: 0, unansweredMinutes: 0,
      chillacks: { url: 'http://hub.example', from: 'muster', token: 'ht' }, waitAlarm: wCfg,
    }, { now: () => tMon, fetch: fetchStub, log: () => {} });
    await app2.tick();
    const secondMsg = app2.store.inbox.ofSeat('bob').at(-1).text;
    app2.store.close();
    const since1 = firstMsg.match(/since ([^)]+)/)?.[1];
    const since2 = secondMsg.match(/since ([^)]+)/)?.[1];
    assert.ok(since1 && since1 === since2, `never-reported since jumped on restart: ${since1} vs ${since2}`);

    // 2. Unreadable cards.json and JSON null cards.json both emit scan_warning (never silent or uncaught throw)
    mkdirSync(join(boards, 'broken-board'), { recursive: true });
    writeFileSync(join(boards, 'broken-board', 'cards.json'), '{not valid json');
    mkdirSync(join(boards, 'null-board'), { recursive: true });
    writeFileSync(join(boards, 'null-board', 'cards.json'), 'null');
    const badCards = scanRetiredBoards({ dir: boards, defaultLead: 'bob', now: tStart });
    assert.equal(badCards.length, 2);
    assert.ok(badCards.every((x) => x.kind === 'scan_warning' && /cards\.json/i.test(x.label)));

    // 3. > 100 items in runWaitScan emits truncation scan_warning inside the 100-item cap
    mkdirSync(join(boards, 'huge-board'), { recursive: true });
    const many = Array.from({ length: 105 }, (_, i) => ({ id: `c${i}`, title: `card ${i}`, frm: 'bob', pick: null, at: '2027-01-01T00:00:00Z' }));
    writeFileSync(join(boards, 'huge-board', 'cards.json'), JSON.stringify(many));
    const res = runWaitScan({ box: 'box-a', retiredBoards: [{ dir: boards, defaultLead: 'bob' }] }, { now: tStart });
    assert.equal(res.items.length, 100);
    assert.ok(res.items.some((x) => x.kind === 'scan_warning' && /truncat/i.test(x.label)), 'must emit scan_warning on truncation');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

