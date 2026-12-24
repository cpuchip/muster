import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, utimesSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeApp } from '../src/app.mjs';
import * as views from '../src/views.mjs';
import { openStore } from '../src/store.mjs';
import { exportBackup, restoreBackup } from '../src/backup.mjs';
import { checkBox, checkPost, usageView, DAY, STALE_MS, LEFT_OUT_MS } from '../src/usage.mjs';
import { summarize } from '../src/hub.mjs';

const PY = process.platform === 'win32' ? 'python' : 'python3';
const REDUCER = fileURLToPath(new URL('../scripts/usage-reduce.py', import.meta.url));
const COLLECTOR = fileURLToPath(new URL('../scripts/usage-collector.mjs', import.meta.url));
const NOW = Date.UTC(2030, 0, 20, 15, 0, 0); // the counting time in these tests
let BASE = NOW; // the fixture's clock: NOW for the reducer and the views, the real time for the collector
const midnight = (t) => Math.floor(t / DAY) * DAY;
const D = (offset) => new Date(midnight(BASE) - offset * DAY).toISOString().slice(0, 10);
const at = (offsetDays, hour = 10) => new Date(Math.min(midnight(BASE) + hour * 3600000, BASE - 60000) - offsetDays * DAY).toISOString();
const asst = (id, req, ts, u) => JSON.stringify({ type: 'assistant', requestId: req, timestamp: ts, sessionId: 's', message: { id, model: 'm', usage: { input_tokens: u[0], output_tokens: u[1], cache_read_input_tokens: u[2], cache_creation_input_tokens: u[3] }, content: [{ type: 'text', text: 'SECRET-WORDS' }] } });
const user = (text) => JSON.stringify({ type: 'user', timestamp: at(0), message: { role: 'user', content: text } });
const touch = (p, t) => utimesSync(p, t / 1000, t / 1000);
// the SessionStart hook's own entry, as Claude Code writes it
const lane = (seat) => JSON.stringify({ type: 'attachment', attachment: { type: 'hook_additional_context', hookEvent: 'SessionStart', content: [`SessionStart hook additional context: Your lane: .mind/sessions/${seat}.md (claimed)`] } });
// a chillacks send and the hub's answer to it
let tu = 0;
const sent = (name) => { tu += 1; return [JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu' + tu, name: 'mcp__chillacks__chillacks_send', input: {} }] } }),
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu' + tu, content: [{ type: 'text', text: `sent as ${name} -> x (1 recipient(s), msg #5)` }] }] } })]; };
// a tool that is not a send printing the same words: never a name
const bashSays = (text) => { tu += 1; return [JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu' + tu, name: 'Bash', input: {} }] } }),
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu' + tu, content: text }] } })]; };
const BROKEN = '{"usage": broken line}'; // a line the reducer counts as unreadable if it ever reads it
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');

/* a box's logs: every case the reducer must get right */
function fixture(base = NOW) {
  BASE = base;
  tu = 0;
  const root = mkdtempSync(join(tmpdir(), 'usage-logs-'));
  const proj = join(root, 'C--work');
  for (const d of ['sessA/subagents/agent-1/subagents', 'sessC/subagents', 'sessQ/subagents']) mkdirSync(join(proj, d), { recursive: true });
  const put = (rel, lines) => writeFileSync(join(proj, rel), lines.join('\n') + '\n');
  // ann: a quoted seat line in a message before the real entry; m1 logged twice; m2 the next day; lines outside the window
  put('sessA.jsonl', [user('SECRET-WORDS hello, Your lane: .mind/sessions/mallory.md (claimed)'), user('quoting SessionStart: Your lane: .mind/sessions/mallory.md'),
    JSON.stringify({ type: 'attachment', attachment: { type: 'hook_additional_context', hookEvent: 'UserPromptSubmit', content: ['after SessionStart, Your lane: .mind/sessions/mallory.md'] } }), lane('ann'), asst('m1', 'r1', at(2), [1, 10, 100, 1000]), asst('m1', 'r1', at(2), [1, 10, 100, 1000]),
    asst('m2', 'r2', at(1), [2, 20, 200, 2000]), asst('old', 'r0', at(20), [9, 9, 9, 9]), asst('later', 'rL', new Date(BASE + 3600000).toISOString(), [9, 9, 9, 9]),
    JSON.stringify({ type: 'user', timestamp: at(1), message: { usage: { output_tokens: 999 } } }), BROKEN]);
  // ann's subagent, and its own subagent one level deeper: both count toward ann
  put('sessA/subagents/agent-1.jsonl', [asst('m3', 'r3', at(2), [3, 30, 300, 3000])]);
  put('sessA/subagents/agent-1/subagents/agent-9.jsonl', [asst('m9', 'r9', at(2), [0, 1, 0, 0])]);
  // bob keeps no lane: named by the hub's answers to its own sends, the most common; a Bash result saying the same words is no name
  put('sessB.jsonl', [...sent('bob'), ...bashSays('sent as hunter2-is-the-password -> x'), ...bashSays('sent as hunter2-is-the-password -> y'), ...bashSays([{ type: 'text', text: 'sent as hunter2-is-the-password -> z' }]),
    ...sent('alice'), ...sent('bob'),
    asst('m4', 'r4', at(0, 9), [4, 40, 400, 4000])]);
  // church named by its own entry: not read past it (the broken line after it is never seen); its subagent never read
  put('sessC.jsonl', [user('x'), lane('church'), BROKEN, asst('c1', 'rc', at(0), [7, 70, 700, 7000])]);
  put('sessC/subagents/agent-2.jsonl', [BROKEN, asst('c2', 'rc2', at(0), [7, 70, 700, 7000])]);
  // church named only by the lanes' session ids (--names): never opened, broken first line and all
  put('sessK.jsonl', [BROKEN, asst('k1', 'rk', at(0), [7, 70, 700, 7000])]);
  // dan: a resumed session copying ann's m1 (counted once, to ann, whose log is older) and a partial copy of m5 before the whole one
  put('sessD.jsonl', [lane('dan'), asst('m1', 'r1', at(2), [1, 10, 100, 1000]), asst('m5', 'r5', at(0), [5, 3, 500, 5000]), asst('m5', 'r5', at(0), [5, 50, 500, 5000])]);
  // eve: the entry comes after 4,600 lines, as it does in a session that started before the hook said it
  put('sessE.jsonl', [...Array.from({ length: 4600 }, () => user('filler')), lane('eve'), asst('m6', 'r6', at(3), [6, 60, 600, 6000])]);
  // frank: no entry and no sends, named only by the lanes' session ids
  put('sessF.jsonl', [asst('m7', 'r7', at(1), [0, 7, 0, 0])]);
  // a usage line whose counts are not numbers, and one that is not an object: unreadable, and the box goes on
  put('sessG.jsonl', [lane('gus'), JSON.stringify({ type: 'assistant', timestamp: at(1), requestId: 'rg', message: { id: 'g1', usage: { input_tokens: 'PRIVATE-TEXT', output_tokens: 1 } } }), '["usage"]', asst('g2', 'rg2', at(1), [0, 2, 0, 0])]);
  // a subagent whose session's log is not here: not read
  put('sessQ/subagents/agent-3.jsonl', [asst('q1', 'rq', at(0), [0, 99, 0, 0])]);
  // a log nobody wrote to inside the window is not read at all
  put('stale.jsonl', [lane('zed'), asst('z1', 'rz', at(1), [8, 80, 800, 8000])]);
  const order = ['sessA.jsonl', 'sessA/subagents/agent-1.jsonl', 'sessA/subagents/agent-1/subagents/agent-9.jsonl', 'sessB.jsonl', 'sessC.jsonl', 'sessC/subagents/agent-2.jsonl',
    'sessD.jsonl', 'sessE.jsonl', 'sessF.jsonl', 'sessG.jsonl', 'sessK.jsonl', 'sessQ/subagents/agent-3.jsonl'];
  order.forEach((f, i) => touch(join(proj, f), base - 600000 + i * 1000)); // oldest first, in this order
  touch(join(proj, 'stale.jsonl'), base - 30 * DAY);
  BASE = NOW;
  return root;
}
const NAMES = { sessK: 'church', sessF: 'frank' };
const reduce = (root, extra = []) => JSON.parse(execFileSync(PY, ['-I', REDUCER, '--box', 'test', '--root', root, '--now', String(NOW / 1000), '--names', b64(NAMES), ...extra], { encoding: 'utf8' }));

test('the reducer: each seat by the lanes\' ids, its start entry or its own sends, each message once at its largest, subagents with their session, church never read past its name, and no text out', () => {
  const root = fixture();
  const raw = execFileSync(PY, ['-I', REDUCER, '--box', 'test', '--root', root, '--now', String(NOW / 1000), '--names', b64(NAMES)], { encoding: 'utf8' });
  assert.doesNotMatch(raw, /SECRET|hello|filler|PRIVATE|hunter2|mallory/);
  const r = JSON.parse(raw);
  assert.equal(r.v, 2);
  assert.equal(r.box, 'test');
  assert.equal(r.since, Date.UTC(2030, 0, 20) - 14 * DAY, 'fourteen whole days and today');
  assert.deepEqual(r.labels.ann, { [D(2)]: [4, 41, 400, 4000, 3], [D(1)]: [2, 20, 200, 2000, 1] }, 'm1 once, m3 and m9 from the subagents, m2 the next day; not mallory');
  assert.deepEqual(r.labels.bob, { [D(0)]: [4, 40, 400, 4000, 1] }, 'bob by its sends; never the words a Bash result printed');
  assert.deepEqual(r.labels.dan, { [D(0)]: [5, 50, 500, 5000, 1] }, 'the copied m1 is not counted again, and m5 at its largest');
  assert.deepEqual(r.labels.eve, { [D(3)]: [6, 60, 600, 6000, 1] }, 'an entry far into the log still names it');
  assert.deepEqual(r.labels.frank, { [D(1)]: [0, 7, 0, 0, 1] }, 'named by the lanes\' session ids');
  assert.deepEqual(r.labels.gus, { [D(1)]: [0, 2, 0, 0, 1] });
  for (const n of ['church', 'zed', 'unnamed', 'mallory', 'hunter2-is-the-password']) assert.equal(r.labels[n], undefined, n);
  assert.deepEqual(r.skipped, { church: 2 }, 'the church session named by its entry, and the one named by the lanes\' ids');
  assert.equal(r.unreadable, 3, 'ann\'s broken line and gus\'s two; never the broken lines in church\'s logs');
  assert.equal(r.repeated, 3, 'ann\'s second m1, dan\'s copy of it, and m5\'s whole copy');
  assert.equal(r.orphans, 1, 'the subagent whose session is not here');
  assert.deepEqual(r.sessions, { ann: 1, bob: 1, dan: 1, eve: 1, frank: 1, gus: 1 });
  assert.equal(r.files, 8, 'every log it counted: A and its two subagents, B, D, E, F, G; church\'s logs are not among them');
  // none reads every seat; an empty skip is refused
  assert.deepEqual(reduce(root, ['--skip', 'none']).labels.church, { [D(0)]: [21, 210, 2100, 21000, 3] }, 'with church read: sessC, its subagent, and sessK');
  assert.throws(() => execFileSync(PY, ['-I', REDUCER, '--box', 'test', '--root', root, '--skip', ''], { stdio: 'pipe' }));
  // a box with no logs says so
  assert.equal(reduce(join(root, 'nowhere')).noLogs, true);
});

const goodBox = (over = {}) => ({ v: 1, box: 'boxa', at: NOW, since: Date.UTC(2030, 0, 20) - 14 * DAY, files: 3, bytes: 300, repeated: 1, unreadable: 0, seconds: 1.5,
  skipped: { church: 1 }, sessions: { ann: 2 }, labels: { ann: { [D(1)]: [1, 2, 3, 4, 5], [D(0)]: [1, 1, 1, 1, 1] } }, ...over });

test('a posted box is checked whole, each bad shape refused for its own reason, and only the fields the board reads are kept', () => {
  const c = checkBox({ ...goodBox(), extra: 'x' }, NOW);
  assert.equal(c.ok, true, c.message);
  assert.equal(c.box.extra, undefined);
  assert.deepEqual(c.box.labels, goodBox().labels);
  const bad = (over, says) => { const r = checkBox(goodBox(over), NOW); assert.equal(r.ok, false, JSON.stringify(over)); assert.match(r.message, says); };
  bad({ v: 3 }, /v: 1 or v: 2/);
  bad({ v: 2 }, /priced is by seat, then day/);
  bad({ box: '<b>' }, /box is a short name/);
  bad({ at: NOW + DAY }, /not in the future/);
  bad({ since: Date.UTC(2030, 0, 20) - 14 * DAY + 1 }, /start of a UTC day/);
  bad({ since: Date.UTC(2030, 0, 20) - 20 * DAY }, /start of a UTC day/);
  bad({ files: -1 }, /files is a count/);
  bad({ seconds: 'fast' }, /seconds/);
  bad({ skipped: { '<i>': 1 } }, /seat name/);
  bad({ sessions: { ann: 0 } }, /seat name/);
  bad({ labels: { 'two words': { [D(0)]: [1, 1, 1, 1, 1] } } }, /seat name with up to 15 days/);
  bad({ labels: { ann: { [D(20)]: [1, 1, 1, 1, 1] } } }, /between since and at/);
  bad({ labels: { ann: { '2030-1-1': [1, 1, 1, 1, 1] } } }, /between since and at/);
  bad({ labels: { ann: { [D(0)]: [1, 1, 1, 1] } } }, /whole numbers, at least one message/);
  bad({ labels: { ann: { [D(0)]: [1, 1.5, 1, 1, 1] } } }, /whole numbers/);
  bad({ labels: { ann: { [D(0)]: [1, 1, 1, 1, 0] } } }, /at least one message/);
  assert.match(checkPost({ boxes: [goodBox(), goodBox()] }, NOW).message, /twice/);
  assert.match(checkPost({ boxes: [] }, NOW).message, /1 to 20/);
  assert.match(checkPost({ boxes: [goodBox({ box: 'boxb', v: 2 })] }, NOW).message, /^boxb: /);
  assert.equal(checkPost({ boxes: [goodBox(), goodBox({ box: 'boxb' })] }, NOW).ok, true);
});

test('the page view: seats and the house per day, whole days only in the weeks, other names apart, who is not counted, and old boxes', () => {
  const lep = checkBox(goodBox({ labels: { ann: { [D(1)]: [1, 100, 3, 4, 5], [D(9)]: [0, 50, 0, 0, 2] }, 'worker-run': { [D(0)]: [0, 7, 0, 0, 1] } }, skipped: { church: 1 } }), NOW).box;
  const fer = checkBox(goodBox({ box: 'boxb', at: NOW - 2 * 3600000, labels: { ann: { [D(1)]: [1, 1, 1, 1, 1], [D(2)]: [0, 1000, 0, 0, 9] }, bob: { [D(8)]: [0, 20, 0, 0, 1] }, constructor: { [D(3)]: [0, 1, 0, 0, 1] } }, skipped: {}, sessions: { ann: 1, bob: 1 } }), NOW).box;
  assert.ok(lep && fer, 'both boxes are good ones');
  const v = usageView([lep, fer], ['ann', 'bob', 'cat'], NOW);
  assert.deepEqual([v.at, v.oldest], [NOW, NOW - 2 * 3600000], 'the newest read ends the window; the oldest says which days are whole');
  assert.equal(v.dates.length, 15);
  assert.equal(v.dates.at(-1), D(0));
  const ann = v.seats.find((r) => r.name === 'ann');
  assert.deepEqual(ann.days[13], [2, 101, 4, 5, 6], 'both boxes add up on a day');
  assert.deepEqual(ann.total, [2, 1151, 4, 5, 17]);
  assert.deepEqual(ann.boxes, ['boxa', 'boxb']);
  assert.deepEqual(v.seats.map((r) => r.name), ['ann', 'bob'], 'sorted by output');
  assert.deepEqual(v.others.map((r) => [r.name, r.sessions]), [['worker-run', 0], ['constructor', 0]], 'a name like an Object method is a name, with no sessions');
  assert.deepEqual(v.notCounted, [{ name: 'church', why: 'skipped', sessions: 1 }, { name: 'cat', why: 'no logs' }]);
  // the house: every name, every day; on each day it is the sum over the seats and the other names
  v.dates.forEach((d, i) => assert.deepEqual(v.house.days[i], [...v.seats, ...v.others].reduce((a, r) => a.map((x, k) => x + r.days[i][k]), [0, 0, 0, 0, 0]), d));
  assert.deepEqual(v.house.total, [2, 1179, 4, 5, 20]);
  assert.equal(v.house.week, 7);
  assert.deepEqual([v.house.later[1], v.house.earlier[1]], [1102, 70], 'D1 to D3 are in the later week; D8 and D9 in the earlier; the day of the read (the worker run) in neither');
  assert.deepEqual(v.boxes.map((b) => [b.box, b.staleMs, b.leftOut]), [['boxa', null, false], ['boxb', null, false]]);
  // a box read 30 hours ago beside one read now: every box's newest day still shows, but D1 is not whole for the
  // late box, so there are 13 whole days and no comparison
  const old = checkBox(goodBox({ box: 'boxb', at: NOW - 30 * 3600000, labels: { ann: { [D(2)]: [0, 1000, 0, 0, 9] } }, skipped: {}, sessions: {} }), NOW).box;
  const v2 = usageView([lep, old], ['ann'], NOW);
  assert.equal(v2.dates.at(-1), D(0), 'the newest read ends the window, so boxa\'s today shows');
  assert.deepEqual(v2.house.days.at(-1), [0, 7, 0, 0, 1], 'today: the worker run');
  assert.deepEqual(v2.boxes.map((b) => [b.box, b.staleMs]), [['boxa', null], ['boxb', 30 * 3600000]]);
  assert.equal(30 * 3600000 > STALE_MS, true);
  assert.deepEqual([v2.house.whole, v2.house.week, v2.house.later], [13, 0, null], 'D1 had not ended when boxb was read');
  assert.equal(v2.seats.find((r) => r.name === 'ann').total[1], 1150, 'boxb\'s D2 and boxa\'s D1 and D9 all count');
  // a box not read for more than three days is left out of every count and named
  const gone = checkBox(goodBox({ box: 'retired', at: NOW - 4 * DAY, since: Date.UTC(2030, 0, 16) - 14 * DAY, labels: { ann: { [D(5)]: [0, 999, 0, 0, 1] } }, skipped: {}, sessions: {} }), NOW).box;
  assert.ok(gone, 'a good box');
  const v3 = usageView([lep, gone], ['ann'], NOW);
  assert.deepEqual(v3.boxes.find((b) => b.box === 'retired').leftOut, true);
  assert.equal(v3.seats.find((r) => r.name === 'ann').total[1], 150, 'only boxa counts');
  assert.equal(4 * DAY > LEFT_OUT_MS, true);
  assert.equal(usageView([], ['ann'], NOW).at, null);
  assert.equal(usageView([gone], ['ann'], NOW).at, null, 'nothing read in three days');
  // a box older than the window is not shown at all: a renamed or retired box falls away
  const ancient = checkBox(goodBox({ box: 'ancient', at: NOW - 20 * DAY, since: Date.UTC(2030, 0, 1) - 14 * DAY, labels: {}, skipped: {}, sessions: {} }), NOW).box;
  assert.ok(ancient, 'a good box');
  assert.deepEqual(usageView([lep, ancient], ['ann'], NOW).boxes.map((b) => b.box), ['boxa']);
});

/* --- through the board ------------------------------------------------------------------------------------ */
const H = { name: 'boss', role: 'human' };
function rig() {
  const clock = { t: NOW + 60000 };
  const app = makeApp({ publicUrl: 'http://board.example:8150' }, { now: () => clock.t, fetch: async (u) => { throw new Error('unexpected fetch ' + u); }, log: () => {} });
  app.store.human.signinCode(H.name, clock.t);
  const tok = {};
  for (const [n, r, o] of [['lead', 'foreman'], ['ann', 'seat'], ['walled', 'seat', 'own'], ['drill', 'reporter'], ['counter', 'collector']]) tok[n] = app.store.tokens.mint(n, r, clock.t, { scope: o || null });
  return { app, clock, tok, as: (n) => app.store.tokens.verify(tok[n]) };
}

test('the token counts: only the collector posts them, each box on its own, an older box never replaces a newer one, and seats read them', () => {
  const { app, as, clock } = rig();
  const c = as('counter');
  const r = app.api(c, 'POST', '/api/usage', { boxes: [goodBox(), goodBox({ box: 'boxb' })] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.stored, r.body.older], [['boxa', 'boxb'], []]);
  const again = app.api(c, 'POST', '/api/usage', { boxes: [goodBox({ at: NOW - 3600000 }), goodBox({ box: 'boxc' })] });
  assert.deepEqual([again.body.stored, again.body.older], [['boxc'], ['boxa']]);
  assert.equal(app.store.usage.get('boxa').at, NOW);
  for (const n of ['lead', 'ann', 'drill']) assert.equal(app.api(as(n), 'POST', '/api/usage', { boxes: [goodBox()] }).status, 403, n);
  assert.equal(app.api(H, 'POST', '/api/usage', { boxes: [goodBox()] }).status, 403);
  assert.equal(app.api(c, 'POST', '/api/usage', { boxes: [goodBox({ v: 2 })] }).status, 400);
  // a collector still does nothing else
  for (const [m, p] of [['GET', '/api/usage'], ['GET', '/api/me'], ['POST', '/api/usage/x'], ['GET', '/api/tickets']]) assert.equal(app.api(c, m, p, {}).status, 403, `${m} ${p}`);
  const v = app.api(as('ann'), 'GET', '/api/usage').body;
  assert.deepEqual(v.boxes.map((b) => b.box), ['boxa', 'boxb', 'boxc']);
  assert.equal(v.seats.find((x) => x.name === 'ann').total[4], 18);
  assert.equal(app.api(as('lead'), 'GET', '/api/usage').status, 200);
  assert.equal(app.api(H, 'GET', '/api/usage').status, 200);
  assert.equal(app.api(as('walled'), 'GET', '/api/usage').status, 403);
  assert.equal(app.api(as('drill'), 'GET', '/api/usage').status, 403);
  // the counts are not part of the record
  const b = exportBackup(app.store);
  assert.ok(b.text.trim().split('\n').every((l) => ['muster_backup', 'e', 'token', 'drill', 'trailer'].includes(Object.keys(JSON.parse(l))[0])));
  assert.doesNotMatch(b.text, /"labels"/);
  const fresh = openStore(':memory:');
  assert.equal(restoreBackup(b.text, fresh).ok, true);
  assert.deepEqual(fresh.usage.all(), []);
  clock.t = NOW + 2 * DAY;
  assert.ok(app.api(as('ann'), 'GET', '/api/usage').body.boxes.every((x) => x.staleMs >= DAY));
});

test('a board set never to count a name refuses a post that carries it, and the reducer\'s reading details reach the page', () => {
  const app = makeApp({ publicUrl: 'http://board.example:8150', usageNever: ['church'] }, { now: () => NOW + 60000, fetch: async () => { throw new Error('no'); }, log: () => {} });
  const c = app.store.tokens.verify(app.store.tokens.mint('counter', 'collector', NOW));
  const r = app.api(c, 'POST', '/api/usage', { boxes: [goodBox({ labels: { church: { [D(0)]: [1, 1, 1, 1, 1] } } })] });
  assert.equal(r.status, 400);
  assert.match(r.body.message, /church is never counted on this board/);
  const ok = app.api(c, 'POST', '/api/usage', { boxes: [goodBox({ orphans: 2, unreadableFiles: 1, unreadable: 3, named: { lanes: 4, entry: 1, sends: 0, unnamed: 2 } })] });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const page = views.usage(app.usageOf(), H);
  assert.match(page, /sessions named 4 by the lanes&#39; ids, 1 by their start, 2 unnamed; 3 unreadable lines, 1 unreadable log, 2 subagents with no session, not read/);
  assert.equal(app.api(c, 'POST', '/api/usage', { boxes: [goodBox({ named: { lanes: 'many' } })] }).status, 400);
});

test('a seat is a name with a seat token or one that talks on the hub, never the board, a channel or the human', () => {
  const { app, as } = rig();
  const hub = summarize([{ id: 1, from: 'quiet-seat', to: 'ann', ts: new Date(NOW - 3600000).toISOString() }, { id: 2, from: 'muster', to: 'ann', ts: new Date(NOW - 3600000).toISOString() },
    { id: 3, from: 'boss', to: 'ann', ts: new Date(NOW - 3600000).toISOString() }, { id: 4, from: 'ann', channel: 'ops', ts: new Date(NOW - 3600000).toISOString() }], NOW);
  app.store.hub.put(hub, NOW);
  app.store.meta.set('humans', JSON.stringify(['boss']));
  assert.equal(app.api(as('counter'), 'POST', '/api/usage', { boxes: [goodBox({ labels: { 'quiet-seat': { [D(0)]: [1, 1, 1, 1, 1] }, muster: { [D(0)]: [1, 1, 1, 1, 1] }, boss: { [D(0)]: [1, 1, 1, 1, 1] } } })] }).status, 200);
  const v = app.usageOf();
  assert.deepEqual(v.seats.map((r) => r.name).sort(), ['quiet-seat']);
  assert.deepEqual(v.others.map((r) => r.name).sort(), ['boss', 'muster']);
  assert.deepEqual(v.notCounted.filter((n) => n.why === 'no logs').map((n) => n.name).sort(), ['ann', 'lead', 'walled'], 'seats with tokens and no logs; never #ops, muster or boss');
});

test('the tokens page: the house sentence, each seat with its days, who is not counted, old boxes named, and the empty board', () => {
  const { app, as, clock } = rig();
  assert.match(views.usage(app.usageOf(), H), /No box has sent its numbers yet/);
  const lep = goodBox({ labels: { ann: { [D(1)]: [1, 3000000, 3, 4, 5], [D(9)]: [0, 1000000, 0, 0, 2], [D(0)]: [0, 500, 0, 0, 1] }, 'worker-run': { [D(0)]: [0, 7, 0, 0, 1] } } });
  assert.equal(app.api(as('counter'), 'POST', '/api/usage', { boxes: [lep] }).status, 200);
  const page = views.usage(app.usageOf(), H);
  assert.match(page, /3\.0 M output tokens in the 7 whole days to 01-19, up 200% from the 7 days before \(1\.0 M\)\. 01-20 so far: 507\./, 'the day still being counted holds ann\'s 500 and the worker run\'s 7');
  assert.match(page, /<b>boxa<\/b> <span class="at">2030-01-20 15:00Z<\/span><\/span><span class="sub">3 logs in 1\.5 s<\/span>/, 'how each box was read');
  assert.match(page, /<b>ann<\/b> <span class="small muted">boxa · 8 messages in 2 sessions<\/span><\/span><span class="pill">4\.0 M out<\/span>/);
  assert.match(page, /1 name<\/summary>|1 name the board does not know as a seat/);
  assert.match(page, /<b>church<\/b><\/span><span class="small muted">not counted, by the house rule; its known logs are not read past the line that names it/);
  assert.match(page, /<b>lead<\/b><\/span><span class="small muted">no numbers in these days on a box the board reads/);
  assert.match(page, />01-20 so far</);
  assert.match(page, /Days are UTC days\./);
  assert.match(page, /href="\/usage"[^>]*>Tokens</);
  assert.doesNotMatch(page, /may be out of date|Left out of every count/);
  // a box not read for four days beside a fresh one: left out of the counts, and named
  const retired = goodBox({ box: 'retired', at: NOW - 4 * DAY, since: Date.UTC(2030, 0, 16) - 14 * DAY, labels: { ann: { [D(5)]: [0, 999999, 0, 0, 1] } }, skipped: {}, sessions: {} });
  assert.equal(app.api(as('counter'), 'POST', '/api/usage', { boxes: [retired] }).status, 200);
  const both = views.usage(app.usageOf(), H);
  assert.match(both, /Left out of every count, not read for more than three days: retired \(last read <span class="at">2030-01-16 15:00Z<\/span>\)/);
  assert.match(both, /<span class="pill">4\.0 M out<\/span>/, 'its 999,999 are not in ann\'s count');
  clock.t = NOW + 2 * DAY;
  assert.match(views.usage(app.usageOf(), H), /boxa was last read 48 h ago, so its numbers may be out of date/);
  clock.t = NOW + 4 * DAY;
  const late = views.usage(app.usageOf(), H);
  assert.match(late, /No box has been read in the last three days/);
});

test('the collector names sessions from the lanes, gathers a box, writes only names and numbers, refuses an empty skip, and says which box it could not read', () => {
  const root = fixture(Date.now());
  const lanes = mkdtempSync(join(tmpdir(), 'usage-lanes-'));
  // a lane file's session_id names its session; these are not real ids, so only well-formed ones count
  const id = '0a1b2c3d-1111-4222-8333-444455556666';
  writeFileSync(join(lanes, 'frank.md'), `---\nlane: frank\nsession_id: ${id}\nstatus: active\n---\n- a line\n`);
  writeFileSync(join(lanes, 'junk.md'), '---\nsession_id: not-an-id\n---\n');
  writeFileSync(join(root, 'C--work', 'not-an-id.jsonl'), JSON.stringify({ type: 'assistant', requestId: 'rj', timestamp: new Date(Date.now() - 3600000).toISOString(), message: { id: 'j1', usage: { output_tokens: 1 } } }) + '\n');
  const proj = join(root, 'C--work');
  writeFileSync(join(proj, `${id}.jsonl`), JSON.stringify({ type: 'assistant', requestId: 'rf', timestamp: new Date(Date.now() - 3600000).toISOString(), message: { id: 'f1', usage: { input_tokens: 0, output_tokens: 11, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }) + '\n');
  const dir = mkdtempSync(join(tmpdir(), 'usage-out-'));
  const out = join(dir, 'post.json');
  const env = { ...process.env, USAGE_LOCAL: 'testbox', USAGE_PYTHON: PY, USAGE_ROOT: root, USAGE_REMOTES: '', USAGE_LANES: lanes, USAGE_SKIP: 'church' };
  const said = execFileSync(process.execPath, [COLLECTOR, '--out', out], { env, encoding: 'utf8' });
  assert.match(said, /^testbox: \d+ logs in [\d.]+ s, 7 seats, \d+ output tokens, not read: church, 4 unreadable lines, 1 subagent with no session; written to /, 'six names and the unnamed, here sessF and sessK with no lane ids passed');
  const text = readFileSync(out, 'utf8');
  assert.doesNotMatch(text + said, /SECRET|hello|filler|PRIVATE|hunter2|mallory/);
  const posts = JSON.parse(text);
  assert.equal(posts.length, 1, 'one post per box');
  assert.equal(posts[0].boxes[0].labels.junk, undefined, 'a lane file whose session_id is not an id names nothing');
  assert.deepEqual(Object.values(posts[0].boxes[0].labels.frank).map((v) => v[1]), [11], 'frank named by its lane\'s session id');
  assert.equal(checkPost(posts[0], Date.now()).ok, true);
  const run = (extra) => { try { execFileSync(process.execPath, [COLLECTOR, '--dry-run'], { env: { ...env, ...extra }, stdio: 'pipe' }); return { code: 0 }; } catch (e) { return { code: e.status, err: String(e.stderr), out: String(e.stdout) }; } };
  assert.match(run({ USAGE_SKIP: '' }).err, /an empty one is refused/);
  assert.match(run({ USAGE_SKIP: 'church;rm' }).err, /USAGE_SKIP names seats/);
  assert.match(run({ USAGE_LOCAL: '', USAGE_REMOTES: '' }).err, /no boxes/);
  assert.match(run({ USAGE_REMOTES: 'bad pair' }).err, /box=host pairs/);
  const partly = run({ USAGE_REMOTES: 'faraway=no-such-host.invalid' });
  assert.equal(partly.code, 3, 'one box read, one not: exit 3');
  assert.match(partly.out, /^testbox: .*; faraway: not read \(exit \d+\)/);
  const failed = run({ USAGE_PYTHON: 'no-such-python-here' });
  assert.match(failed.err, /testbox: not read \(ENOENT\)/, 'what failed is said, and nothing from the reducer\'s error stream');
  assert.notEqual(failed.code, 0);
});

test('the lanes\' ids: frontmatter only, history too, a skipped seat\'s ids and its own entries always win, and hundreds of ids still go', () => {
  const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { stdio: 'pipe' });
  const repo = mkdtempSync(join(tmpdir(), 'usage-repo-'));
  const lanes = join(repo, '.mind', 'sessions');
  mkdirSync(lanes, { recursive: true });
  git(repo, 'init', '-q');
  const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const C1 = id(1), C2 = id(2), F1 = id(3), A1 = id(4), A2 = id(5), X1 = id(6), D1 = id(7);
  const fm = (sid, body = '') => `---\nlane: x\nsession_id: ${sid}\nstatus: active\n---\n${body}`;
  // ann once held A1; its lane now says A2, and its notes quote dora's id. foxtrot once held church's id C1 too.
  writeFileSync(join(lanes, 'ann.md'), fm(A1, `- notes\nsession_id: ${D1}\n`));
  writeFileSync(join(lanes, 'church.md'), fm(C1));
  writeFileSync(join(lanes, 'foxtrot.md'), fm(C1));
  writeFileSync(join(lanes, 'notes.txt'), `---\nsession_id: ${C2}\n---\n`); // shaped like a lane, but not one
  git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'one');
  writeFileSync(join(lanes, 'ann.md'), fm(A2, `- notes\nsession_id: ${D1}\n`));
  writeFileSync(join(lanes, 'foxtrot.md'), fm(X1, `- notes\nsession_id: ${C1}\n`));
  git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'two');
  for (let i = 0; i < 700; i += 1) writeFileSync(join(lanes, `seat${i}.md`), fm(id(1000 + i)));
  // the logs, named by those ids
  const root = mkdtempSync(join(tmpdir(), 'usage-logs-'));
  const proj = join(root, 'C--work');
  mkdirSync(proj, { recursive: true });
  const ts = (h) => new Date(Date.now() - h * 3600000).toISOString();
  const use = (m, out) => JSON.stringify({ type: 'assistant', requestId: 'r' + m, timestamp: ts(1), message: { id: m, usage: { output_tokens: out } } });
  writeFileSync(join(proj, `${C1}.jsonl`), [BROKEN, use('c1', 100)].join('\n') + '\n'); // church's by its lane's id, though foxtrot once held it too, and it names itself nowhere: the skip wins, never opened
  writeFileSync(join(proj, `${X1}.jsonl`), [lane('church'), use('x1', 200)].join('\n') + '\n'); // foxtrot's id, but its own start says church: the skip wins
  writeFileSync(join(proj, `${A1}.jsonl`), use('a1', 3) + '\n'); // ann's old id, from the history
  writeFileSync(join(proj, `${C2}.jsonl`), [lane('dora'), use('c2', 4)].join('\n') + '\n'); // an id only a non-lane file holds: named by its own start
  writeFileSync(join(proj, `${D1}.jsonl`), [lane('dora'), use('d1', 5)].join('\n') + '\n'); // an id only ann's notes quote: named by its own start
  const dir = mkdtempSync(join(tmpdir(), 'usage-out-'));
  const out = join(dir, 'post.json');
  const env = { ...process.env, USAGE_LOCAL: 'testbox', USAGE_PYTHON: PY, USAGE_ROOT: root, USAGE_REMOTES: '', USAGE_LANES: lanes, USAGE_SKIP: 'church' };
  const said = execFileSync(process.execPath, [COLLECTOR, '--out', out], { env, encoding: 'utf8' });
  const b = JSON.parse(readFileSync(out, 'utf8'))[0].boxes[0];
  assert.deepEqual(Object.keys(b.labels).sort(), ['ann', 'dora'], said);
  assert.deepEqual(b.skipped, { church: 2 }, 'C1 by its lane\'s id, X1 by its own start');
  assert.equal(b.unreadable, 0, 'C1 was never opened: its broken first line was never read');
  assert.deepEqual(b.named, { lanes: 1, entry: 2, sends: 0, unnamed: 0 });
  assert.deepEqual(Object.values(b.labels.dora).map((v) => v[1]), [9], 'C2 and D1');
});

test('a box with more than 150 names sends 149 and counts the smallest together, so the board never refuses it for its size', () => {
  const root = mkdtempSync(join(tmpdir(), 'usage-many-'));
  const proj = join(root, 'C--work');
  mkdirSync(proj, { recursive: true });
  for (let i = 0; i < 160; i += 1) {
    writeFileSync(join(proj, `s${i}.jsonl`), [lane(`seat${i}`), JSON.stringify({ type: 'assistant', requestId: 'r' + i, timestamp: at(1), message: { id: 'm' + i, usage: { output_tokens: i + 1 } } })].join('\n') + '\n');
    touch(join(proj, `s${i}.jsonl`), NOW - 60000);
  }
  const r = reduce(root);
  assert.equal(Object.keys(r.labels).length, 150);
  assert.deepEqual(r.labels['more-names'], { [D(1)]: [0, 66, 0, 0, 11] }, 'the eleven smallest, 1 to 11');
  assert.equal(r.sessions['more-names'], 11);
  assert.equal(r.labels.seat0, undefined);
  assert.deepEqual(r.labels.seat159, { [D(1)]: [0, 160, 0, 0, 1] });
  assert.equal(checkBox({ ...r, at: NOW }, NOW).ok, true);
});

test('a church session\'s subagents follow it, even when a lane id says otherwise and its own log is older than the window', () => {
  const root = mkdtempSync(join(tmpdir(), 'usage-subs-'));
  const proj = join(root, 'C--work');
  for (const d of ['sessZ/subagents', 'sessY/subagents', 'sessW/subagents']) mkdirSync(join(proj, d), { recursive: true });
  const use = (m, out) => JSON.stringify({ type: 'assistant', requestId: 'r' + m, timestamp: at(1), message: { id: m, usage: { output_tokens: out } } });
  // Z: a lane id says foxtrot, its own start says church; read in the window
  writeFileSync(join(proj, 'sessZ.jsonl'), [lane('church'), use('z1', 111)].join('\n') + '\n');
  writeFileSync(join(proj, 'sessZ/subagents/a.jsonl'), use('z2', 222) + '\n');
  // Y: the same, but its own log is older than the window
  writeFileSync(join(proj, 'sessY.jsonl'), [lane('church'), use('y1', 1)].join('\n') + '\n');
  writeFileSync(join(proj, 'sessY/subagents/a.jsonl'), use('y2', 333) + '\n');
  // W: a lane id says foxtrot, its own log is older than the window and says nothing: foxtrot's
  writeFileSync(join(proj, 'sessW.jsonl'), use('w1', 1) + '\n');
  writeFileSync(join(proj, 'sessW/subagents/a.jsonl'), use('w2', 444) + '\n');
  for (const f of ['sessZ.jsonl', 'sessZ/subagents/a.jsonl', 'sessY/subagents/a.jsonl', 'sessW/subagents/a.jsonl']) touch(join(proj, f), NOW - 60000);
  for (const f of ['sessY.jsonl', 'sessW.jsonl']) touch(join(proj, f), NOW - 30 * DAY);
  const r = JSON.parse(execFileSync(PY, ['-I', REDUCER, '--box', 'test', '--root', root, '--now', String(NOW / 1000), '--names', b64({ sessZ: 'foxtrot', sessY: 'foxtrot', sessW: 'foxtrot' })], { encoding: 'utf8' }));
  assert.deepEqual(r.labels, { foxtrot: { [D(1)]: [0, 444, 0, 0, 1] } }, 'only W\'s subagent; nothing of Z or Y');
  assert.deepEqual(r.skipped, { church: 1 });
  assert.equal(r.orphans, 0);
});

test('a lane whose session_id sits low in its frontmatter still gives every id it held', () => {
  const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { stdio: 'pipe' });
  const repo = mkdtempSync(join(tmpdir(), 'usage-repo-'));
  const lanes = join(repo, 'lanes');
  mkdirSync(lanes, { recursive: true });
  git(repo, 'init', '-q');
  const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const fm = (sid) => `---\nlane: ann\nstatus: active\nstarted: x\nlast_active: y\nbox: b\nvendor: v\nsession_id: ${sid}\n---\n- line one\n- line two\n`;
  for (const n of [1, 2, 3]) { writeFileSync(join(lanes, 'ann.md'), fm(id(n))); git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'id ' + n); }
  const root = mkdtempSync(join(tmpdir(), 'usage-logs-'));
  const proj = join(root, 'C--work');
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, `${id(2)}.jsonl`), JSON.stringify({ type: 'assistant', requestId: 'r2', timestamp: new Date(Date.now() - 3600000).toISOString(), message: { id: 'm2', usage: { output_tokens: 7 } } }) + '\n');
  const dir = mkdtempSync(join(tmpdir(), 'usage-out-'));
  const out = join(dir, 'post.json');
  execFileSync(process.execPath, [COLLECTOR, '--out', out], { env: { ...process.env, USAGE_LOCAL: 'testbox', USAGE_PYTHON: PY, USAGE_ROOT: root, USAGE_REMOTES: '', USAGE_LANES: lanes, USAGE_SKIP: 'church' }, encoding: 'utf8' });
  const b = JSON.parse(readFileSync(out, 'utf8'))[0].boxes[0];
  assert.deepEqual(Object.keys(b.labels), ['ann'], 'the middle id, from the history');
  assert.deepEqual(b.named, { lanes: 1, entry: 0, sends: 0, unnamed: 0 });
});

test('agy stores: each seat\'s own store is read and names it, a copied conversation counts once, a step answered again after a rewind counts, a skip wins', () => {
  BASE = NOW;
  const root = mkdtempSync(join(tmpdir(), 'usage-agy-'));
  const claude = join(root, 'claude'), home = join(root, 'gemini');
  mkdirSync(claude);
  const U = (n) => `0000000${n}-0000-4000-8000-00000000000${n}`;
  const say = (i, ts, n = 100) => ({ step_index: i, type: 'PLANNER_RESPONSE', created_at: ts, model: 'gem-y', input_tokens: n, cache_read_tokens: 1000, output_tokens: 10 });
  const ask = (i, ts) => ({ step_index: i, type: 'USER_INPUT', created_at: ts, content: 'SECRET-WORDS' });
  const conv = (store, id, rows, age = 3600000) => { const d = join(home, store, 'brain', id, '.system_generated', 'logs'); mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'transcript.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n'); touch(join(d, 'transcript.jsonl'), NOW - age); };
  const old = [ask(0, at(1, 8)), say(1, at(1, 8)), say(2, at(1, 9))];
  conv('antigravity-cli', U(1), old, 7200000); // the shared store's copy, left behind by the move
  conv('antigravity-cli-agy-a', U(1), [...old, say(2, at(1, 10), 300), ask(3, at(0, 8)), say(4, at(0, 8))]); // step 2 answered again after a rewind
  conv('antigravity-cli-agy-a', U(2), [say(0, at(0, 9))]); // a helper's conversation in the seat's store
  conv('antigravity-cli-agy-b', U(3), [say(0, at(0, 9))]); // the lanes give this id another name: the store wins
  conv('antigravity-cli', U(4), [say(0, at(0, 9))]); // in the shared store only: still named by the lanes
  conv('antigravity-cli', U(5), [say(0, at(0, 9))]); // and with no name at all
  conv('antigravity-cli-church', U(6), [say(0, at(0, 9))]);
  conv('antigravity-cli', U(6), [say(0, at(0, 9))]);
  conv('antigravity-cli-agy-b', U(7), [say(0, at(0, 9))]); // a skipped seat's id in another seat's store
  conv('antigravity-ide', U(8), [say(0, at(0, 9))]); // not a store of the command line's
  const run = (...more) => JSON.parse(execFileSync(PY, ['-I', REDUCER, '--box', 'test', '--root', claude, '--now', String(NOW / 1000),
    '--names', b64({ [U(3)]: 'someone', [U(4)]: 'agy-c', [U(7)]: 'church' }), ...more], { encoding: 'utf8' }));
  const r = run('--agy-home', home);
  assert.ok(!JSON.stringify(r).includes('SECRET'));
  assert.deepEqual(r.labels, {
    'agy-a': { [D(1)]: [500, 30, 3000, 0, 3], [D(0)]: [200, 20, 2000, 0, 2] },
    'agy-b': { [D(0)]: [100, 10, 1000, 0, 1] },
    'agy-c': { [D(0)]: [100, 10, 1000, 0, 1] },
    'agy-unnamed': { [D(0)]: [100, 10, 1000, 0, 1] },
  });
  assert.deepEqual(r.turns, { 'agy-a': { [D(1)]: 1, [D(0)]: 1 } });
  assert.equal(r.sessions['agy-a'], 2);
  assert.deepEqual(r.skipped, { church: 2 });
  assert.equal(r.families.agy, 5, 'conversations, not copies');
  assert.deepEqual(run('--agy-home', 'none').labels, {});
  assert.deepEqual(run('--agy-home', join(root, 'nowhere')).labels, {});
});

test('codex and agy seats: tokens from running totals counted once, cached input apart, turns, named by lanes or the bridges, and no text out', () => {
  BASE = NOW;
  const root = mkdtempSync(join(tmpdir(), 'usage-cx-'));
  const claude = join(root, 'claude'), cx = join(root, 'codex'), ag = join(root, 'agy'), st = join(root, 'stewards');
  mkdirSync(claude);
  const U = (n) => `0000000${n}-0000-4000-8000-00000000000${n}`;
  const line = (ts, type, payload) => JSON.stringify({ timestamp: ts, type, payload });
  const meta = (id) => line(at(1, 9), 'session_meta', { id, base_instructions: { text: 'SECRET-WORDS' } });
  const ctx = (ts, model) => line(ts, 'turn_context', { model, turn_id: 't' });
  const tok = (ts, i, c, o) => line(ts, 'event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: i, cached_input_tokens: c, output_tokens: o, cache_write_input_tokens: 0 } } });
  const done = (ts, id) => line(ts, 'event_msg', { type: 'task_complete', turn_id: id, last_agent_message: 'SECRET-WORDS' });
  const day = join(cx, '2030', '01', '19');
  mkdirSync(day, { recursive: true });
  // seat A (named by a state file): two token events, one turn; then a resumed copy repeating the old totals and adding one more
  writeFileSync(join(day, `rollout-2030-01-19T09-00-00-${U(1)}.jsonl`), [meta(U(1)), ctx(at(1, 9), 'gpt-x'), tok(at(1, 10), 1000, 800, 50), tok(at(1, 10), 1000, 800, 50), tok(at(1, 11), 3000, 2500, 120), done(at(1, 11), 'turn1'), '{"type":"event_msg","payload":{"type":"token_count" broken SECRET-WORDS'].join('\n') + '\n');
  writeFileSync(join(day, `rollout-2030-01-19T12-00-00-${U(1)}.jsonl`), [meta(U(1)), ctx(at(1, 12), 'gpt-x'), tok(at(1, 12), 3000, 2500, 120), done(at(1, 11), 'turn1'), tok(at(0, 9), 4000, 3000, 200), done(at(0, 9), 'turn2')].join('\n') + '\n');
  // seat B named by its bridge log; C by a lane id; D by nothing
  writeFileSync(join(day, `rollout-2030-01-19T13-00-00-${U(2)}.jsonl`), [meta(U(2)), ctx(at(1, 13), 'gpt-x'), tok(at(1, 13), 500, 0, 10)].join('\n') + '\n');
  writeFileSync(join(day, `rollout-2030-01-19T14-00-00-${U(3)}.jsonl`), [meta(U(3)), ctx(at(1, 13), 'gpt-x'), tok(at(1, 13), 700, 100, 20)].join('\n') + '\n');
  writeFileSync(join(day, `rollout-2030-01-19T15-00-00-${U(4)}.jsonl`), [meta(U(4)), ctx(at(1, 13), 'gpt-x'), tok(at(1, 13), 90, 0, 9)].join('\n') + '\n');
  // agy: one conversation named by its bridge's state file, one in a skipped seat's lane
  const conv = (id, rows) => { const d = join(ag, id, '.system_generated', 'logs'); mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'transcript.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n'); };
  conv(U(5), [{ step_index: 0, type: 'USER_INPUT', created_at: at(0, 8), content: 'SECRET-WORDS' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: at(0, 8), model: 'gem-y', input_tokens: 600, cache_read_tokens: 4000, output_tokens: 70, thinking: 'SECRET-WORDS' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: at(0, 8), model: 'gem-y', input_tokens: 600, cache_read_tokens: 4000, output_tokens: 70 },
    { step_index: 2, type: 'USER_INPUT', created_at: at(0, 9), content: 'x' }]);
  conv(U(6), [{ step_index: 1, type: 'PLANNER_RESPONSE', created_at: at(0, 8), model: 'gem-y', input_tokens: 5, cache_read_tokens: 0, output_tokens: 5 }]);
  mkdirSync(join(st, 'chillacks', 'logs'), { recursive: true });
  mkdirSync(join(st, 'logs'), { recursive: true });
  writeFileSync(join(st, 'chillacks', 'logs', 'codex-codex-a.json'), JSON.stringify({ thread: U(1), beat: 1 }));
  writeFileSync(join(st, 'chillacks', 'logs', 'agy-agy-a.json'), JSON.stringify({ conversation: U(5), pid: 1 }));
  writeFileSync(join(st, 'logs', 'codex-b-bridge.log'), `codex-bridge: bound to thread ${U(2)} (SECRET-WORDS)\n`);
  for (const f of readdirSync(day)) touch(join(day, f), NOW - 3600000);
  for (const id of [U(5), U(6)]) touch(join(ag, id, '.system_generated', 'logs', 'transcript.jsonl'), NOW - 3600000);
  const r = JSON.parse(execFileSync(PY, ['-I', REDUCER, '--box', 'test', '--root', claude, '--codex-root', cx, '--agy-root', ag, '--stewards', st,
    '--now', String(NOW / 1000), '--names', b64({ [U(3)]: 'codex-c', [U(6)]: 'church' })], { encoding: 'utf8' }));
  assert.ok(!JSON.stringify(r).includes('SECRET'), 'only names and numbers leave the box');
  // A: 4000 in of which 3000 cached, 200 out, over three token events across two days; the copy's repeats add nothing
  assert.deepEqual(r.labels['codex-a'], { [D(1)]: [500, 120, 2500, 0, 2], [D(0)]: [500, 80, 500, 0, 1] });
  assert.deepEqual(r.turns['codex-a'], { [D(1)]: 1, [D(0)]: 1 }, 'a turn copied into the resumed file is counted once');
  assert.deepEqual(r.labels['codex-b'], { [D(1)]: [500, 10, 0, 0, 1] }, 'named by its bridge log');
  assert.deepEqual(r.labels['codex-c'], { [D(1)]: [600, 20, 100, 0, 1] }, 'named by a lane id');
  assert.deepEqual(r.labels['codex-unnamed'], { [D(1)]: [90, 9, 0, 0, 1] });
  assert.deepEqual(r.labels['agy-a'], { [D(0)]: [600, 70, 4000, 0, 1] }, 'a response logged twice counts once');
  assert.deepEqual(r.turns['agy-a'], { [D(0)]: 2 });
  assert.equal(r.labels.church, undefined, 'a skipped seat is never counted');
  assert.equal(r.skipped.church, 1);
  assert.deepEqual(Object.keys(r.priced['codex-a'][D(1)]), ['gpt-x']);
  assert.deepEqual(r.families, { codex: 5, agy: 1, codexUnreadable: 1, agyUnreadable: 0 });
  // a test's own --root never reads the machine's real codex or agy logs
  const alone = JSON.parse(execFileSync(PY, ['-I', REDUCER, '--box', 'test', '--root', claude, '--now', String(NOW / 1000)], { encoding: 'utf8' }));
  assert.deepEqual(alone.labels, {});
  assert.deepEqual(alone.families, { codex: 0, agy: 0, codexUnreadable: 0, agyUnreadable: 0 });
});
