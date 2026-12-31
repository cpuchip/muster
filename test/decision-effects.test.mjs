import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp } from '../src/app.mjs';
import { handle as mcpHandle } from '../src/mcp.mjs';
import * as views from '../src/views.mjs';
import { RULES } from '../src/state.mjs';
import { exportBackup, verifyBackup, restoreBackup } from '../src/backup.mjs';
import { openStore } from '../src/store.mjs';

const H = { name: 'boss', role: 'human' };

function rig() {
  const clock = { t: Date.UTC(2026, 11, 21, 3, 0, 0) };
  const sent = { dm: [], ntfy: [] };
  const fetchFake = async (url, init = {}) => {
    if (String(url).includes('/send')) {
      sent.dm.push(JSON.parse(init.body));
      return { ok: true, status: 200 };
    }
    if (String(url).startsWith('https://ntfy.example')) {
      sent.ntfy.push({ url, headers: init.headers, body: init.body });
      return { ok: true, status: 200 };
    }
    throw new Error('unexpected fetch ' + url);
  };
  const app = makeApp({
    publicUrl: 'http://board.example',
    projects: ['alpha', 'beta'],
    ntfy: { url: 'https://ntfy.example', topic: 'test' },
    chillacks: { url: 'http://hub.example', from: 'muster', token: 'ht' },
    wakeSettleSeconds: 0,
    wakeGapMinutes: 0,
    pageGapMinutes: 0,
  }, {
    now: () => clock.t,
    fetch: fetchFake,
    log: () => {},
  });
  app.store.human.signinCode(H.name, clock.t);
  const tokens = {
    lead: app.store.tokens.mint('lead', 'foreman', clock.t),
    ann: app.store.tokens.mint('ann', 'seat', clock.t),
    rev: app.store.tokens.mint('rev', 'seat', clock.t),
    cat: app.store.tokens.mint('cat', 'seat', clock.t),
  };
  const as = (who) => app.store.tokens.verify(tokens[who]);
  assert.equal(app.api(as('lead'), 'POST', '/api/projects', { name: 'alpha', lead: null }).status, 200);
  assert.equal(app.api(as('lead'), 'POST', '/api/projects', { name: 'beta', lead: 'ann' }).status, 200);
  return { app, as, clock, sent };
}

function mcpCall(app, actor, name, args) {
  const res = mcpHandle(app, actor, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return JSON.parse(res.result.content[0].text);
}

test('T447 T225 shape: human decision with effects sets check and reviewer atomically; own_work still holds for direct set', async () => {
  const { app, as, clock, sent } = rig();
  // Both foreman (lead) and project lead/worker (ann) work T1, leaving check and reviewer null
  const t1 = app.api(as('lead'), 'POST', '/api/tickets', { title: 'mirror check', project: 'beta', worker: 'lead' }).body.ticket.id;
  assert.equal(app.api(as('lead'), 'POST', `/api/tickets/${t1}/claim`).status, 200);
  assert.equal(app.api(as('lead'), 'POST', `/api/tickets/${t1}/reassign`, { to: 'ann' }).status, 200);
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${t1}/claim`).status, 200);
  assert.deepEqual(app.S.tickets.get(t1).workedBy, ['lead', 'ann']);
  assert.equal(app.S.tickets.get(t1).check, null);
  assert.equal(app.S.tickets.get(t1).reviewer, null);

  // Direct set is refused with own_work for both lead and ann
  assert.equal(app.api(as('lead'), 'POST', `/api/tickets/${t1}/set`, { fields: { check: { kind: 'review' }, reviewer: 'rev' } }).body.code, 'own_work');
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${t1}/set`, { fields: { check: { kind: 'review' }, reviewer: 'rev' } }).body.code, 'own_work');

  // Ask human who reviews, with structured effects on two of three options (via MCP muster_ask)
  const asked = mcpCall(app, as('lead'), 'muster_ask', {
    id: t1,
    what: 'Neither ann nor lead may set the check. Who checks it?',
    options: ['Review by rev', 'Ack it myself (nothing to judge)', 'Name another reviewer'],
    recommend: 'Review by rev',
    against: 'Ack mode skips an independent pass.',
    effects: {
      'Review by rev': { check: { kind: 'review' }, reviewer: 'rev' },
      'Ack it myself (nothing to judge)': { check: { kind: 'human', mode: 'ack' } },
    },
  });
  assert.equal(asked.ok, true);
  assert.equal(asked.ignored, undefined, 'effects must be recognized, not ignored');
  const a1 = asked.ticket.approval.id;
  assert.deepEqual(asked.ticket.approval.effects, {
    'Review by rev': { check: { kind: 'review' }, reviewer: 'rev' },
    'Ack it myself (nothing to judge)': { check: { kind: 'human', mode: 'ack' } },
  });

  // Card HTML surfaces what each option sets in plain words so nothing is hidden behind a button label
  const homeHtml = views.home(app.exceptions(), H);
  assert.match(homeHtml, /rev will review this work/);
  assert.match(homeHtml, /Nobody will check this work/);

  // Human decides 'Review by rev' -> check and reviewer apply immediately in the same event
  const dec = app.api(H, 'POST', `/api/tickets/${t1}/decide`, { approval: a1, choice: 'Review by rev' });
  assert.equal(dec.status, 200);
  const tk = dec.body.ticket;
  assert.equal(tk.state, 'claimed');
  assert.deepEqual(tk.check, { kind: 'review' });
  assert.equal(tk.checkBy, 'boss');
  assert.equal(tk.reviewer, 'rev');
  assert.equal(tk.reviewerBy, 'boss');
  assert.deepEqual(tk.decisions[0].applied, { check: { kind: 'review' }, reviewer: 'rev' });

  // Home justDecided strip, ticket history, and worker wake all report what was applied
  const afterHomeHtml = views.home(app.exceptions(), H);
  assert.match(afterHomeHtml, /rev will review this work/);
  const pageHtml = views.ticket({ ...app.card(app.S.tickets.get(t1)), told: [] }, app.store.eventsOf(t1), clock.t, H);
  assert.match(pageHtml, /rev will review this work/);
  await app.deliver();
  assert.ok(sent.dm.some((m) => m.to === 'ann' && /Applied: rev will review this work/.test(m.text)));

  // Worker can immediately file done and rev can review and close the ticket
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${t1}/done`, { evidence: 'verified clean' }).status, 200);
  const pass = app.api(as('rev'), 'POST', `/api/tickets/${t1}/check-result`, { pass: true, method: 'ran', evidence: 'checked and passes' });
  assert.equal(pass.status, 200);
  assert.equal(pass.body.ticket.state, 'checked_done');

  // RULES bumped to >= 15; backup verifies and restores applied check/reviewer identically
  assert.ok(RULES >= 15);
  const bak = exportBackup(app.store, clock.t);
  assert.match(bak.text.split('\n')[0], new RegExp('"rules":' + RULES));
  const ver = verifyBackup(bak.text);
  assert.equal(ver.ok, true, ver.reason);
  const fresh = openStore();
  const rest = restoreBackup(bak.text, fresh);
  assert.equal(rest.ok, true, rest.reason);
  const rTk = fresh.S.tickets.get(t1);
  assert.deepEqual(rTk.check, { kind: 'review' });
  assert.equal(rTk.checkBy, 'boss');
  assert.equal(rTk.reviewer, 'rev');
  assert.equal(rTk.reviewerBy, 'boss');
  assert.deepEqual(rTk.decisions[0].applied, { check: { kind: 'review' }, reviewer: 'rev' });
  fresh.close();
});

test('T447: ack effect sets onWord, no-effect option leaves check/reviewer null (own_work holds), and ends:true skips effects', () => {
  const { app, as } = rig();
  // 1. Ack effect on a ticket worked by ann alone enables worker-word close
  const t1 = app.api(as('lead'), 'POST', '/api/tickets', { title: 'solo ack', project: 'alpha', worker: 'ann' }).body.ticket.id;
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${t1}/claim`).status, 200);
  const a1 = app.api(as('lead'), 'POST', `/api/tickets/${t1}/ask`, {
    what: 'How to check?',
    options: ['Review by rev', 'Ack it myself'],
    recommend: 'Ack it myself',
    against: 'No peer review.',
    effects: {
      'Review by rev': { check: { kind: 'review' }, reviewer: 'rev' },
      'Ack it myself': { check: { kind: 'human', mode: 'ack' }, reviewer: null },
    },
  }).body.ticket.approval.id;
  const d1 = app.api(H, 'POST', `/api/tickets/${t1}/decide`, { approval: a1, choice: 'Ack it myself' });
  assert.equal(d1.status, 200);
  assert.deepEqual(d1.body.ticket.check, { kind: 'human', mode: 'ack' });
  assert.equal(d1.body.ticket.checkBy, 'boss');
  assert.equal(d1.body.ticket.reviewer, null);
  assert.equal(d1.body.ticket.reviewerBy, null, 'reviewer: null clears reviewerBy to null');
  const done1 = app.api(as('ann'), 'POST', `/api/tickets/${t1}/done`, { evidence: 'completed as asked' });
  assert.equal(done1.status, 200);
  assert.equal(done1.body.ticket.state, 'checked_done', 'human-applied ack mode lets solo worker close on word');

  // 2. Picking an option with no effect leaves check/reviewer null, and own_work still refuses direct set
  const t2 = app.api(as('lead'), 'POST', '/api/tickets', { title: 'undecided reviewer', project: 'beta', worker: 'ann' }).body.ticket.id;
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${t2}/claim`).status, 200);
  const a2 = app.api(as('lead'), 'POST', `/api/tickets/${t2}/ask`, {
    what: 'Who reviews?',
    options: ['Review by rev', 'Name another reviewer'],
    recommend: 'Review by rev',
    against: 'Takes a pass.',
    effects: { 'Review by rev': { check: { kind: 'review' }, reviewer: 'rev' } },
  }).body.ticket.approval.id;
  const d2 = app.api(H, 'POST', `/api/tickets/${t2}/decide`, { approval: a2, choice: 'Name another reviewer' });
  assert.equal(d2.status, 200);
  assert.equal(d2.body.ticket.check, null);
  assert.equal(d2.body.ticket.reviewer, null);
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${t2}/set`, { fields: { check: { kind: 'review' }, reviewer: 'rev' } }).body.code, 'own_work');

  // 3. ends: true cancels ticket without applying effects
  const t3 = app.api(as('lead'), 'POST', '/api/tickets', { title: 'canceled choice', project: 'alpha', worker: 'ann' }).body.ticket.id;
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${t3}/claim`).status, 200);
  const a3 = app.api(as('lead'), 'POST', `/api/tickets/${t3}/ask`, {
    what: 'Who reviews?',
    options: ['Review by rev', 'Skip'],
    recommend: 'Review by rev',
    against: 'Costs time.',
    effects: { 'Review by rev': { check: { kind: 'review' }, reviewer: 'rev' } },
  }).body.ticket.approval.id;
  const d3 = app.api(H, 'POST', `/api/tickets/${t3}/decide`, { approval: a3, choice: 'Review by rev', ends: true });
  assert.equal(d3.status, 200);
  assert.equal(d3.body.ticket.state, 'canceled');
  assert.equal(d3.body.ticket.check, null);
  assert.equal(d3.body.ticket.reviewer, null);
});

test('T447 validation & security: strict effects shape, human-only decide (never grant), reviewer_is_worker, no_seat', () => {
  const { app, as } = rig();
  assert.equal(app.api(H, 'POST', '/api/grants', { kind: 'checks', scope: 'pick checks' }).status, 200);
  const t1 = app.api(as('lead'), 'POST', '/api/tickets', { title: 'strict checks', project: 'alpha', worker: 'ann' }).body.ticket.id;
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${t1}/claim`).status, 200);

  const ask = (who, body) => app.api(as(who), 'POST', `/api/tickets/${t1}/ask`, {
    what: 'Who checks?',
    options: ['Opt A', 'Opt B'],
    recommend: 'Opt A',
    against: 'Risk.',
    ...body,
  });

  // Invalid shapes refused 400
  assert.equal(ask('lead', { effects: {} }).status, 400);
  assert.equal(ask('lead', { effects: [] }).status, 400);
  assert.equal(ask('lead', { effects: { 'Not An Option': { reviewer: 'rev' } } }).status, 400);
  assert.equal(ask('lead', { effects: { 'Opt A': {} } }).status, 400);
  assert.equal(ask('lead', { effects: { 'Opt A': { worker: 'cat' } } }).status, 400);
  assert.equal(ask('lead', { effects: { 'Opt A': { check: null } } }).status, 400);
  assert.equal(ask('lead', { effects: { 'Opt A': { check: { kind: 'bogus' } } } }).status, 400);
  assert.equal(ask('lead', { action: true, effects: { 'Opt A': { check: { kind: 'human', mode: 'ack' } } } }).status, 400);
  assert.equal(ask('lead', { grantKind: 'checks', effects: { 'Opt A': { check: { kind: 'review' }, reviewer: 'rev' } } }).status, 400);

  // Worker/workedBy cannot be named as reviewer in effects
  const selfRev = ask('lead', { effects: { 'Opt A': { check: { kind: 'review' }, reviewer: 'ann' } } });
  assert.equal(selfRev.status, 409);
  assert.equal(selfRev.body.code, 'reviewer_is_worker');

  // Nonexistent seat refused with 409 no_seat for steerer
  const ghost = ask('lead', { effects: { 'Opt A': { check: { kind: 'review' }, reviewer: 'ghost-seat' } } });
  assert.equal(ghost.status, 409);
  assert.equal(ghost.body.code, 'no_seat');

  // Worker seat asking with nonexistent reviewer gets caught on human decide (never sets non-seat reviewer)
  const workerAsk = ask('ann', { effects: { 'Opt A': { check: { kind: 'review' }, reviewer: 'ghost-seat' } } });
  assert.equal(workerAsk.status, 200);
  const aGhost = workerAsk.body.ticket.approval.id;
  // Foreman cannot decide an ask with effects (403 role)
  const foreDec = app.api(as('lead'), 'POST', `/api/tickets/${t1}/decide`, { approval: aGhost, choice: 'Opt A', grant: 'G1' });
  assert.equal(foreDec.status, 403);
  assert.equal(foreDec.body.code, 'role');
  // Human deciding the ghost reviewer option is refused with 409 no_seat
  const humGhost = app.api(H, 'POST', `/api/tickets/${t1}/decide`, { approval: aGhost, choice: 'Opt A' });
  assert.equal(humGhost.status, 409);
  assert.equal(humGhost.body.code, 'no_seat');
  // Human can still pick Opt B (no effect) cleanly
  assert.equal(app.api(H, 'POST', `/api/tickets/${t1}/decide`, { approval: aGhost, choice: 'Opt B' }).status, 200);

  // Foreman triage wake for an ask with effects does not advertise grant decisions
  const effWakeAsk = app.api(as('ann'), 'POST', `/api/tickets/${t1}/ask`, {
    what: 'Pick rev?',
    options: ['Rev', 'Other'],
    recommend: 'Rev',
    against: 'Time.',
    effects: { Rev: { check: { kind: 'review' }, reviewer: 'rev' } },
  });
  assert.equal(effWakeAsk.status, 200);
  const foreInbox = app.store.inbox.pending('lead').map((x) => x.text).join('\n');
  assert.doesNotMatch(foreInbox, /decide it under a grant/);
  assert.equal(app.api(H, 'POST', `/api/tickets/${t1}/decide`, { approval: effWakeAsk.body.ticket.approval.id, choice: 'Other' }).status, 200);

  // __proto__ as an option key stays an own property and applies cleanly (never mutates prototype)
  const protoEffects = JSON.parse('{"__proto__":{"check":{"kind":"review"},"reviewer":"rev"}}');
  const protoAsk = app.api(as('lead'), 'POST', `/api/tickets/${t1}/ask`, {
    what: 'Proto key?',
    options: ['__proto__', 'Other'],
    recommend: '__proto__',
    against: 'Weird label.',
    effects: protoEffects,
  });
  assert.equal(protoAsk.status, 200);
  assert.equal(Object.hasOwn(protoAsk.body.ticket.approval.effects, '__proto__'), true);
  assert.equal(Object.getPrototypeOf(protoAsk.body.ticket.approval.effects), Object.prototype);
  const protoDec = app.api(H, 'POST', `/api/tickets/${t1}/decide`, { approval: protoAsk.body.ticket.approval.id, choice: '__proto__' });
  assert.equal(protoDec.status, 200);
  assert.equal(protoDec.body.ticket.reviewer, 'rev');
  assert.equal(protoDec.body.ticket.reviewerBy, 'boss');

  // Missing choice with option literally named 'undefined' returns bad_choice (not no_seat)
  const undefAsk = app.api(as('ann'), 'POST', `/api/tickets/${t1}/ask`, {
    what: 'Undef option?',
    options: ['undefined', 'Other'],
    recommend: 'Other',
    against: 'None.',
    effects: { undefined: { check: { kind: 'review' }, reviewer: 'ghost-seat' } },
  });
  assert.equal(undefAsk.status, 200);
  const badChoice = app.api(H, 'POST', `/api/tickets/${t1}/decide`, { approval: undefAsk.body.ticket.approval.id });
  assert.equal(badChoice.status, 409);
  assert.equal(badChoice.body.code, 'bad_choice');
  assert.equal(app.api(H, 'POST', `/api/tickets/${t1}/decide`, { approval: undefAsk.body.ticket.approval.id, choice: 'Other' }).status, 200);

  // commit/ci effects render full repo/branch/commit/workflow target on the askCard (no hidden target)
  const tCommit = app.api(as('lead'), 'POST', '/api/tickets', { title: 'commit target', project: 'alpha', worker: 'ann' }).body.ticket.id;
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${tCommit}/claim`).status, 200);
  const commitAsk = app.api(as('lead'), 'POST', `/api/tickets/${tCommit}/ask`, {
    what: 'Check by commit or CI?',
    options: ['Use commit', 'Use CI'],
    recommend: 'Use commit',
    against: 'CI checks tests too.',
    effects: {
      'Use commit': { check: { kind: 'commit', repo: 'org/repo', branch: 'main', commit: 'deadbeef1234567890' } },
      'Use CI': { check: { kind: 'ci', repo: 'org/repo', workflow: 'build', commit: 'deadbeef1234567890' } },
    },
  });
  assert.equal(commitAsk.status, 200);
  const commitHome = views.home(app.exceptions(), H);
  assert.match(commitHome, /Checked by commit deadbeef1 on main \(org\/repo\)/);
  assert.match(commitHome, /Checked by CI &quot;build&quot; on deadbeef1 \(org\/repo\)/);
});
