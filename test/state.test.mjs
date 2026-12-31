import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newStore, submit, decide, replay, isStale, apply, deadBlockers, leadOf, RULES, LIMITS } from '../src/state.mjs';

const H = { name: 'boss', role: 'human' };
const F = { name: 'fore', role: 'foreman' };
const L = { name: 'lee', role: 'seat' }; // the lead of project alpha, when the test gives it one
const A = { name: 'ann', role: 'seat' };
const B = { name: 'bob', role: 'seat' };
const C = { name: 'cat', role: 'seat' };
const SVC = { name: 'board', role: 'service' };
const MIN = 60 * 1000;
const T0 = 1_000_000_000_000;
const ASK = { what: 'ship it?', options: ['yes', 'no'], recommend: 'yes', against: 'it is Friday' };

/* a store with project alpha (and beta); go() fills in seq and lease the way the server does, unless given */
function world({ lead = null, ctx = { hasForeman: true, humans: ['boss'] }, leaseMs } = {}) {
  const S = newStore(leaseMs ? { leaseMs } : {});
  const log = [];
  const go = (actor, req, now = T0, c = ctx) => {
    const r = { ...req };
    const t = r.ticket ? S.tickets.get(r.ticket) : null;
    if (t) {
      if (r.seq === undefined) r.seq = t.seq;
      if (r.lease === undefined && t.lease && t.lease.holder === actor.name) r.lease = t.lease.n;
    }
    const res = submit(S, actor, r, now, c);
    if (res.ok) log.push(...res.events);
    return res;
  };
  assert.ok(go(H, { kind: 'project_set', name: 'alpha', lead }).ok);
  assert.ok(go(H, { kind: 'project_set', name: 'beta' }).ok);
  return { S, go, log, t: (id = 'T1') => S.tickets.get(id) };
}
/* a world with one ticket in alpha, opened by the foreman */
function setup(check = { kind: 'review' }, extra = {}, opts = {}) {
  const w = world(opts);
  const o = w.go(F, { kind: 'open', title: 'fix the thing', why: 'he said so', project: 'alpha', check, reviewer: 'bob', ...extra });
  assert.ok(o.ok, o.message);
  return w;
}
const ok = (r) => { assert.ok(r.ok, r.message); return r; };
const no = (r, code) => { assert.equal(r.ok, false, 'expected a refusal'); if (code) assert.equal(r.code, code, r.message); };

test('projects: the foreman or the human makes them; a ticket must belong to one that exists', () => {
  const { S, go } = world();
  no(go(A, { kind: 'project_set', name: 'gamma' }), 'role');
  no(go(SVC, { kind: 'project_set', name: 'gamma' }), 'role');
  no(go(F, { kind: 'project_set', name: '' }), 'bad_request');
  no(go(F, { kind: 'project_set', name: 'x'.repeat(61) }), 'bad_request');
  no(go(F, { kind: 'project_set', name: '<b>' }), 'bad_request');
  no(go(F, { kind: 'project_set', name: 'gamma', lead: 'board' }), 'bad_request');
  no(go(F, { kind: 'project_set', name: 'gamma', lead: { a: 1 } }), 'bad_request');
  ok(go(F, { kind: 'project_set', name: 'gamma', lead: 'lee' }));
  assert.equal(leadOf(S, 'gamma'), 'lee');
  ok(go(H, { kind: 'project_set', name: 'gamma', lead: null })); // the same call changes the lead
  assert.equal(leadOf(S, 'gamma'), null);
  const r = go(F, { kind: 'open', title: 'x' });
  no(r, 'bad_request'); assert.match(r.message, /alpha, beta, gamma/); // the refusal lists what exists
  no(go(F, { kind: 'open', title: 'x', project: 'nope' }), 'bad_request');
  no(go(F, { kind: 'open', title: 'x', project: ['alpha'] }), 'bad_request');
  ok(go(F, { kind: 'open', title: 'x', project: 'alpha' }));
  no(go(F, { kind: 'set', ticket: 'T1', fields: { project: 'nope' } }), 'bad_request');
  ok(go(F, { kind: 'set', ticket: 'T1', fields: { project: 'beta' } }));
});

test('open: a check must be well formed and name a repository the board checks', () => {
  const { S, go } = world();
  const open = (extra, c) => go(F, { kind: 'open', title: 'x', project: 'alpha', ...extra }, T0, c);
  no(open({ check: { kind: 'shell', cmd: 'rm -rf /' } }), 'bad_request');
  no(open({ check: { kind: 'commit', repo: 'r' } }), 'bad_request');
  no(open({ check: { kind: 'commit', repo: '../..', branch: 'main', commit: 'abc1234' } }), 'bad_request');
  no(open({ check: { kind: 'commit', repo: 'o/r', branch: 'a..b', commit: 'abc1234' } }), 'bad_request');
  no(open({ check: { kind: 'review' }, reviewer: 'ann', worker: 'ann' }), 'reviewer_is_worker');
  no(open({ worker: 'board' }), 'bad_request'); // a reserved name
  no(go(SVC, { kind: 'open', title: 'x', project: 'alpha' }), 'role');
  const mine = { hasForeman: true, repos: ['Acme/*', 'other/tool'] };
  const r = open({ check: { kind: 'commit', repo: 'torvalds/linux', branch: 'master', commit: 'abc1234' } }, mine);
  no(r, 'bad_request'); assert.match(r.message, /not a repository this board checks/);
  no(open({ check: { kind: 'ci', repo: 'other/tools', workflow: 'ci', commit: 'abc1234' } }, mine), 'bad_request');
  no(open({ check: { kind: 'commit', repo: 'acmeevil/x', branch: 'main', commit: 'abc1234' } }, mine), 'bad_request');
  ok(open({ check: { kind: 'commit', repo: 'acme/x.js', branch: 'release/1.x', commit: 'abc1234' } }, mine));
  ok(open({ check: { kind: 'ci', repo: 'Other/Tool', workflow: 'ci', commit: 'abc1234' } }, mine));
  assert.equal(S.tickets.get('T1').state, 'queued');
  assert.deepEqual(Object.keys(S.tickets.get('T1').check), ['kind', 'repo', 'branch', 'commit']); // rebuilt, nothing extra kept
});

test('open: a seat opens only for itself, with a check the board verifies or none; a lead opens for its crew', () => {
  const { S, go } = world({ lead: 'lee' });
  const open = (who, extra) => go(who, { kind: 'open', title: 'x', project: 'alpha', ...extra });
  no(open(A, { worker: 'bob' }), 'role');
  no(open(A, { reviewer: 'bob' }), 'role');
  no(open(A, { check: { kind: 'review' } }), 'role');
  no(open(A, { check: { kind: 'human' } }), 'role');
  ok(open(A, { check: { kind: 'commit', repo: 'o/r', branch: 'main', commit: 'abc1234' } }));
  const t = S.tickets.get('T1');
  assert.equal(t.worker, 'ann'); assert.equal(t.owner, 'ann'); assert.equal(t.selfOpened, true); assert.equal(t.checkBy, 'ann');
  ok(open(L, { worker: 'ann', reviewer: 'bob', check: { kind: 'review' } })); // the lead assigns and names a reviewer in its own project
  assert.equal(S.tickets.get('T2').reviewerBy, 'lee');
  no(go(L, { kind: 'open', title: 'x', project: 'beta', worker: 'ann' }), 'role'); // not in a project it does not lead
  no(open(L, { worker: 'lee', reviewer: 'bob', check: { kind: 'review' } }), 'own_reviewer'); // nor its own work with a reviewer it picked
  no(open(F, { worker: 'fore', reviewer: 'bob', check: { kind: 'review' } }), 'own_reviewer'); // the foreman meets the same bar
  ok(open(H, { worker: 'fore', reviewer: 'bob', check: { kind: 'review' } })); // the human may name it
});

test('nothing a caller sends can sit in the log as a trap: every field is a short, well-formed string', () => {
  const { go, t } = setup();
  let deep = 'x'; for (let i = 0; i < 3000; i++) deep = [deep];
  let deeper = 'x'; for (let i = 0; i < 30000; i++) deeper = [deeper];
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  for (const bad of [deep, { toString: 0 }, 5, null, 'x'.repeat(201), '\ud800', '']) {
    no(go(A, { kind: 'request_approval', ticket: 'T1', ...ASK, what: bad }), 'bad_request');
  }
  no(go(A, { kind: 'request_approval', ticket: 'T1', ...ASK, options: ['yes', deep] }), 'bad_request');
  no(go(A, { kind: 'request_approval', ticket: 'T1', ...ASK, options: ['a', 'b', 'c', 'd', 'e'] }), 'bad_request');
  no(go(A, { kind: 'request_approval', ticket: 'T1', ...ASK, options: ['yes', 'yes'] }), 'bad_request');
  no(go(A, { kind: 'request_approval', ticket: 'T1', ...ASK, recommend: 'maybe' }), 'bad_request');
  no(go(A, { kind: 'request_approval', ticket: 'T1', ...ASK, why: 'y'.repeat(601) }), 'bad_request');
  no(go(A, { kind: 'request_approval', ticket: 'T1', ...ASK, grantKind: deep }), 'bad_request');
  no(go(A, { kind: 'request_approval', ticket: 'T1', ...ASK, expiresAt: Infinity }), 'bad_request');
  no(go(A, { kind: 'request_approval', ticket: 'T1', ...ASK, expiresAt: 1 }), 'bad_request'); // already past
  no(go(A, { kind: 'request_approval', ticket: 'T1', ...ASK, expiresAt: T0 + MIN }), 'bad_request'); // under five minutes
  no(go(A, { kind: 'note', ticket: 'T1', text: deep }), 'bad_request');
  no(go(A, { kind: 'note', ticket: 'T1', text: '' }), 'bad_request');
  no(go(A, { kind: 'link', ticket: 'T1', url: 'javascript:alert(1)' }), 'bad_request');
  no(go(A, { kind: 'done', ticket: 'T1', evidence: { a: 1 } }), 'bad_request');
  no(go(F, { kind: 'set', ticket: 'T1', fields: { title: 5 } }), 'bad_request');
  no(go(F, { kind: 'set', ticket: 'T1', fields: { why: 'ok\udc00' } }), 'bad_request');
  no(go(F, { kind: 'set', ticket: 'T1', fields: { state: 'checked_done' } }), 'bad_request');
  no(go(F, { kind: 'set', ticket: 'T1', fields: { labels: [1] } }), 'bad_request');
  no(go(F, { kind: 'set', ticket: 'T1', fields: [] }), 'bad_request');
  // an id that is not a string is refused without being turned into one (a very deep array used to overflow here)
  assert.doesNotThrow(() => no(go(H, { kind: 'decide_approval', ticket: 'T1', approval: deeper, choice: 'yes' }), 'no_approval'));
  assert.doesNotThrow(() => no(go(H, { kind: 'overturn', ticket: 'T1', approval: deeper }), 'no_decision'));
  no(go(F, { kind: 'open', title: 7, project: 'alpha' }), 'bad_request');
  no(submit(newStore(), F, 'open', T0), 'bad_request');
  no(go(F, { kind: 'open', title: 'x', project: 'alpha' }, NaN), 'bad_request');
  assert.equal(t().seq, 2); // none of it landed
  assert.doesNotThrow(() => structuredClone(t()));
});

test('claim: a queued ticket is claimed once; nobody takes a ticket that has a worker', () => {
  const { go, t } = setup();
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  assert.equal(t().state, 'claimed'); assert.equal(t().worker, 'ann'); assert.deepEqual(t().workedBy, ['ann']);
  no(go(C, { kind: 'claim', ticket: 'T1' }), 'not_claimable');
  no(go(C, { kind: 'claim', ticket: 'T1' }, T0 + 500 * MIN), 'not_claimable'); // stale is not up for grabs
  no(go(H, { kind: 'claim', ticket: 'T1' }), 'role');
  no(go(SVC, { kind: 'claim', ticket: 'T1' }), 'role');
});

test('race: two claims decided on the same view; the second is refused when it is appended', () => {
  const { S } = setup({ kind: 'review' }, { reviewer: 'cat' });
  const seq = S.tickets.get('T1').seq;
  const r1 = decide(S, A, { kind: 'claim', ticket: 'T1', seq }, T0);
  const r2 = decide(S, B, { kind: 'claim', ticket: 'T1', seq }, T0);
  ok(r1); ok(r2);
  for (const e of r1.events) apply(S, e);
  no(decide(S, B, { kind: 'claim', ticket: 'T1', seq }, T0), 'stale_seq');
  no(decide(S, B, { kind: 'claim', ticket: 'T1', seq: seq + 1 }, T0), 'not_claimable');
});

test('a seat may not claim a ticket assigned to another, the ticket it reviews, or one whose reviewer it named', () => {
  const { go } = setup({ kind: 'review' }, { worker: 'ann', reviewer: 'bob' });
  no(go(C, { kind: 'claim', ticket: 'T1' }), 'assigned');
  const r = setup({ kind: 'review' }, { reviewer: 'bob' });
  no(r.go(B, { kind: 'claim', ticket: 'T1' }), 'reviewer_is_worker');
  // set first, work second: the foreman named the reviewer, so it cannot be the one to work the ticket
  no(r.go(F, { kind: 'claim', ticket: 'T1' }), 'own_reviewer');
  ok(r.go(F, { kind: 'reassign', ticket: 'T1', to: 'fore' })); // assigning it to itself does not get around that
  no(r.go(F, { kind: 'claim', ticket: 'T1' }), 'own_reviewer');
  ok(r.go(H, { kind: 'set', ticket: 'T1', fields: { reviewer: 'cat' } })); // named by someone else: now it may
  ok(r.go(F, { kind: 'claim', ticket: 'T1' }));
  // and it cannot assign itself a ticket and then pick who reviews it
  const s = setup(null, { reviewer: null, worker: 'fore' });
  no(s.go(F, { kind: 'set', ticket: 'T1', fields: { reviewer: 'bob', check: { kind: 'review' } } }), 'own_reviewer');
});

test('lease: a heartbeat renews it; when it runs out the ticket is stale, and only reassigning moves it', () => {
  const { go, t } = setup({ kind: 'review' }, { reviewer: 'cat' });
  ok(go(A, { kind: 'claim', ticket: 'T1' }, T0));
  const n1 = t().lease.n;
  ok(go(A, { kind: 'heartbeat', ticket: 'T1' }, T0 + 30 * MIN));
  assert.equal(isStale(t(), T0 + 89 * MIN), false);
  assert.equal(isStale(t(), T0 + 90 * MIN), true);
  no(go(A, { kind: 'heartbeat', ticket: 'T1', lease: n1 + 5 }), 'fenced');
  no(go(A, { kind: 'done', ticket: 'T1', lease: n1 + 5 }), 'fenced'); // an old lease cannot finish the work either
  no(go(A, { kind: 'block', ticket: 'T1', reason: 'r', lease: n1 + 5 }), 'fenced');
  no(go(B, { kind: 'heartbeat', ticket: 'T1' }), 'not_holder');
  no(go(B, { kind: 'reassign', ticket: 'T1', to: 'bob' }), 'role');
  no(go(F, { kind: 'reassign', ticket: 'T1', to: 'cat' }), 'reviewer_is_worker');
  no(go(F, { kind: 'reassign', ticket: 'T1', to: 'board' }), 'bad_request');
  ok(go(F, { kind: 'reassign', ticket: 'T1', to: 'bob' }, T0 + 91 * MIN));
  assert.equal(t().state, 'queued'); assert.equal(t().worker, 'bob');
  no(go(F, { kind: 'reassign', ticket: 'T1', to: 'bob' }), 'bad_request'); // already theirs
  no(go(A, { kind: 'heartbeat', ticket: 'T1' }, T0 + 92 * MIN), 'not_holder'); // the old worker is out
  no(go(A, { kind: 'note', ticket: 'T1', text: 'still here' }, T0 + 92 * MIN), 'role');
  no(go(A, { kind: 'claim', ticket: 'T1' }, T0 + 92 * MIN), 'assigned');
  ok(go(B, { kind: 'claim', ticket: 'T1' }, T0 + 92 * MIN));
  assert.ok(t().lease.n > n1);
  ok(go(B, { kind: 'heartbeat', ticket: 'T1' }, T0 + 93 * MIN)); // the new worker is not fenced
  ok(go(B, { kind: 'note', ticket: 'T1', text: 'picked up' }, T0 + 94 * MIN));
  assert.deepEqual(t().workedBy, ['ann', 'bob']);
  no(go(F, { kind: 'set', ticket: 'T1', fields: { reviewer: 'ann' } }), 'reviewer_is_worker'); // ann worked it once: never its reviewer
  // reassigning is for work that is queued, claimed or blocked, not for work waiting on a check or a decision
  ok(go(B, { kind: 'done', ticket: 'T1' }, T0 + 95 * MIN));
  no(go(F, { kind: 'reassign', ticket: 'T1', to: 'ann' }, T0 + 96 * MIN), 'wrong_state');
});

test('set cannot move work that has started; a lead steers its own project and no further', () => {
  const { go } = setup({ kind: 'review' }, { reviewer: 'cat' }, { lead: 'lee' });
  no(go(A, { kind: 'set', ticket: 'T1', fields: { title: 'mine now' } }), 'role');
  ok(go(L, { kind: 'set', ticket: 'T1', fields: { worker: 'bob', title: 'sharper title' } })); // queued: fine
  no(go(L, { kind: 'set', ticket: 'T1', fields: { project: 'beta' } }), 'role');
  no(go(L, { kind: 'set', ticket: 'T1', fields: { owner: 'lee' } }), 'role');
  no(go(F, { kind: 'set', ticket: 'T1', fields: {} }), 'bad_request');
  ok(go(B, { kind: 'claim', ticket: 'T1' }));
  no(go(F, { kind: 'set', ticket: 'T1', fields: { worker: 'ann' } }), 'wrong_state');
  ok(go(L, { kind: 'reassign', ticket: 'T1', to: 'ann' })); // the lead moves work inside its project
  ok(go(F, { kind: 'open', title: 'elsewhere', project: 'beta' }));
  no(go(L, { kind: 'reassign', ticket: 'T2', to: 'ann' }), 'role'); // and not outside it
  no(go(L, { kind: 'cancel', ticket: 'T2', reason: 'x' }), 'role');
});

test('asks climb one step at a time: the lead, then the foreman, then the human', () => {
  const { go, t } = setup({ kind: 'review' }, {}, { lead: 'lee' });
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'may I rename the file?', options: ['yes', 'no'] }));
  assert.equal(t().state, 'needs_lead');
  assert.equal(isStale(t(), T0 + 1000 * MIN), false); // waiting is never stale
  no(go(A, { kind: 'answer', ticket: 'T1', approval: 'A1', note: 'sure' }), 'role');
  no(go(F, { kind: 'answer', ticket: 'T1', approval: 'A9', note: 'yours' }), 'no_approval');
  no(go(L, { kind: 'answer', ticket: 'T1', note: 'yours' }), 'no_approval'); // an answer names the ask it answers
  no(go(L, { kind: 'answer', ticket: 'T1', approval: 'A1', note: '' }), 'bad_request');
  no(go(L, { kind: 'decide_approval', ticket: 'T1', approval: 'A1', choice: 'yes' }), 'role'); // a lead answers; it does not decide
  ok(go(L, { kind: 'answer', ticket: 'T1', approval: 'A1', note: 'yours to do: it is inside your ticket' }));
  assert.equal(t().state, 'claimed');
  assert.equal(t().decisions[0].answered, true); assert.equal(t().decisions[0].by, 'lee');
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'publish under his name?', options: ['yes', 'no'] }));
  no(go(C, { kind: 'promote', ticket: 'T1', approval: 'A2', recommend: 'yes', against: 'x' }), 'role');
  no(go(L, { kind: 'promote', ticket: 'T1', approval: 'A1' }), 'no_approval'); // the old ask's id
  no(go(SVC, { kind: 'promote', ticket: 'T1' }, T0 + 59 * MIN), 'not_due');
  no(go(A, { kind: 'promote', ticket: 'T1', approval: 'A2' }), 'bad_request'); // asker promotes straight to human: needs recommend + against
  no(go(L, { kind: 'promote', ticket: 'T1', approval: 'A2' }), 'bad_request'); // lead promotes straight to human: needs recommend + against
  ok(go(F, { kind: 'promote', ticket: 'T1', approval: 'A2' })); // foreman pulling lead-stage ask still lands at foreman
  assert.equal(t().state, 'needs_foreman'); assert.equal(t().approval.to, 'foreman');
  no(go(L, { kind: 'answer', ticket: 'T1', approval: 'A2', note: 'yours' }), 'role'); // lead still answers only at its own stage
  no(go(F, { kind: 'promote', ticket: 'T1', approval: 'A2' }), 'bad_request'); // to the human: no recommendation
  no(go(F, { kind: 'promote', ticket: 'T1', approval: 'A2', recommend: 'yes' }), 'bad_request'); // no case against
  no(go(F, { kind: 'promote', ticket: 'T1', approval: 'A2', recommend: 'perhaps', against: 'x' }), 'bad_request');
  ok(go(F, { kind: 'promote', ticket: 'T1', approval: 'A2', recommend: 'yes', against: 'it cannot be unpublished' }));
  assert.equal(t().state, 'needs_human');
  assert.equal(t().approval.against, 'it cannot be unpublished');
  no(go(F, { kind: 'promote', ticket: 'T1', approval: 'A2', recommend: 'yes', against: 'x' }), 'wrong_state');
  no(go(H, { kind: 'decide_approval', ticket: 'T1', approval: 'A1', choice: 'yes' }), 'no_approval'); // a decision names the ask it decides
  ok(go(H, { kind: 'decide_approval', ticket: 'T1', approval: 'A2', choice: 'yes', note: 'go' }));
  assert.equal(t().state, 'claimed');
});

test('who hears an ask first depends on who asks and who exists', () => {
  const state = (opts, who, extra = {}) => {
    const { go, t } = setup({ kind: 'review' }, { reviewer: 'cat' }, opts);
    ok(go(who === L ? L : A, { kind: 'claim', ticket: 'T1' }));
    const r = go(who, { kind: 'request_approval', ticket: 'T1', what: 'ok?', options: ['y', 'n'], ...extra });
    return r.ok ? t().state : r.code;
  };
  const both = { recommend: 'y', against: 'it costs a day' };
  assert.equal(state({ lead: 'lee' }, A), 'needs_lead');
  assert.equal(state({ lead: 'lee' }, L), 'needs_foreman'); // the lead's own ask skips itself
  assert.equal(state({}, A), 'needs_foreman'); // no lead
  assert.equal(state({ ctx: { hasForeman: false } }, A), 'bad_request'); // straight to the human needs both sides
  assert.equal(state({ ctx: { hasForeman: false } }, A, { recommend: 'y' }), 'bad_request');
  assert.equal(state({ ctx: { hasForeman: false } }, A, both), 'needs_human');
  assert.equal(state({ lead: 'lee', ctx: { hasForeman: false } }, A), 'needs_lead');
  assert.equal(state({}, F), 'bad_request'); // the foreman's ask goes to the human
  assert.equal(state({}, F, both), 'needs_human');
  assert.equal(state({}, B), 'role'); // a seat that is neither the worker nor a steerer does not ask
  assert.equal(state({}, C), 'role'); // not even the reviewer
  assert.equal(state({}, SVC), 'role');
  // with no foreman, the lead's promotion goes to the human and must carry both sides
  const { go, t } = setup({ kind: 'review' }, {}, { lead: 'lee', ctx: { hasForeman: false } });
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'ok?', options: ['y', 'n'] }));
  no(go(L, { kind: 'promote', ticket: 'T1', approval: 'A1' }), 'bad_request');
  ok(go(L, { kind: 'promote', ticket: 'T1', approval: 'A1', ...both }));
  assert.equal(t().state, 'needs_human');
});

test('an ask nobody triages climbs by itself: an hour with the lead, four with the foreman', () => {
  const { go, t } = setup({ kind: 'review' }, {}, { lead: 'lee' });
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'ok?', options: ['y', 'n'] }));
  no(go(SVC, { kind: 'promote', ticket: 'T1' }, T0 + 59 * MIN), 'not_due');
  ok(go(SVC, { kind: 'promote', ticket: 'T1' }, T0 + 60 * MIN));
  assert.equal(t().state, 'needs_foreman'); assert.equal(t().approval.auto, true);
  no(go(SVC, { kind: 'promote', ticket: 'T1' }, T0 + 60 * MIN + 239 * MIN), 'not_due'); // the foreman's four hours start when it arrives
  ok(go(SVC, { kind: 'promote', ticket: 'T1' }, T0 + 60 * MIN + 240 * MIN));
  assert.equal(t().state, 'needs_human'); assert.equal(t().approval.auto, true);
  no(go(SVC, { kind: 'promote', ticket: 'T1' }, T0 + 9000 * MIN), 'wrong_state');
});

test('approvals: only the human decides; a seat, a lead, the board and an ungranted foreman cannot', () => {
  const { go, t } = setup({ kind: 'review' }, {}, { lead: 'lee' });
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  ok(go(F, { kind: 'request_approval', ticket: 'T1', ...ASK }));
  for (const who of [A, B, L, SVC]) no(go(who, { kind: 'decide_approval', ticket: 'T1', approval: 'A1', choice: 'yes' }), 'role');
  no(go(F, { kind: 'decide_approval', ticket: 'T1', approval: 'A1', choice: 'yes' }), 'no_grant');
  no(go(H, { kind: 'decide_approval', ticket: 'T1', approval: 'A1', choice: 'maybe' }), 'bad_choice');
  no(go(H, { kind: 'decide_approval', ticket: 'T1', approval: 'A1', choice: 'yes', note: 9 }), 'bad_request');
  ok(go(H, { kind: 'decide_approval', ticket: 'T1', approval: 'A1', choice: 'yes' }));
  assert.equal(t().state, 'claimed');
  assert.equal(t().decisions[0].by, 'boss');
});

test('grants: the foreman decides only under a live grant of the matching kind, never its own ask', () => {
  const { go, S, t } = setup();
  no(go(F, { kind: 'grant_create', kindName: 'releases', scope: 'green-gate releases' }), 'role');
  no(go(H, { kind: 'grant_create', kindName: 'releases', scope: 'x', ends: T0 - 1 }), 'bad_request');
  ok(go(H, { kind: 'grant_create', kindName: 'releases', scope: 'green-gate releases' }));
  ok(go(H, { kind: 'grant_create', kindName: 'docs', scope: 'typos', ends: T0 + 10 * MIN }));
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'fix a typo?', options: ['yes', 'no'], grantKind: 'docs' }));
  no(go(F, { kind: 'decide_approval', ticket: 'T1', approval: 'A1', choice: 'yes', grant: 'G1' }), 'outside_grant');
  no(go(F, { kind: 'decide_approval', ticket: 'T1', approval: 'A1', choice: 'yes', grant: 'G2' }, T0 + 11 * MIN), 'no_grant'); // the grant ran out
  ok(go(F, { kind: 'decide_approval', ticket: 'T1', approval: 'A1', choice: 'yes', grant: 'G2' }, T0 + 5 * MIN));
  assert.equal(t().decisions[0].under, 'G2');
  // the foreman cannot ask something itself, call it a release, and then decide it
  ok(go(F, { kind: 'request_approval', ticket: 'T1', ...ASK, what: 'delete production?', grantKind: 'releases' }));
  no(go(F, { kind: 'decide_approval', ticket: 'T1', approval: 'A2', choice: 'yes', grant: 'G1' }), 'own_ask');
  ok(go(H, { kind: 'decide_approval', ticket: 'T1', approval: 'A2', choice: 'no' }));
  no(go(F, { kind: 'grant_end', grant: 'G1' }), 'role');
  ok(go(H, { kind: 'grant_end', grant: 'G1' }));
  assert.equal(S.grants.get('G1').ended, true);
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'release?', options: ['yes', 'no'], grantKind: 'releases' }));
  no(go(F, { kind: 'decide_approval', ticket: 'T1', approval: 'A3', choice: 'yes', grant: 'G1' }), 'no_grant');
});

test('an expired ask holds the ticket: the worker cannot lift it, only ask again; the human can', () => {
  const { go, t } = setup();
  ok(go(A, { kind: 'claim', ticket: 'T1' }, T0));
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'drop the old table?', options: ['yes', 'no'], expiresAt: T0 + 10 * MIN }, T0));
  no(go(SVC, { kind: 'approval_expire', ticket: 'T1' }, T0 + 5 * MIN), 'not_expired');
  no(go(F, { kind: 'approval_expire', ticket: 'T1' }, T0 + 11 * MIN), 'role');
  ok(go(SVC, { kind: 'approval_expire', ticket: 'T1' }, T0 + 11 * MIN));
  assert.equal(t().state, 'blocked'); assert.equal(t().hold.kind, 'expired');
  assert.match(t().blocked, /expired with no decision/);
  assert.equal(isStale(t(), T0 + 5000 * MIN), false);
  // silence is never leave to go on, by any door
  no(go(A, { kind: 'done', ticket: 'T1' }, T0 + 12 * MIN), 'not_holder');
  no(go(A, { kind: 'unblock', ticket: 'T1' }, T0 + 12 * MIN), 'held');
  no(go(F, { kind: 'unblock', ticket: 'T1' }, T0 + 12 * MIN), 'held');
  no(go(F, { kind: 'reassign', ticket: 'T1', to: 'cat' }, T0 + 12 * MIN), 'held'); // nor by moving the ticket
  no(go(C, { kind: 'request_approval', ticket: 'T1', what: 'x?', options: ['y', 'n'] }, T0 + 12 * MIN), 'wrong_state');
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'drop the old table?', options: ['yes', 'no'] }, T0 + 13 * MIN)); // asking again is the way on
  assert.equal(t().state, 'needs_foreman'); assert.equal(t().hold, null);
  ok(go(SVC, { kind: 'promote', ticket: 'T1' }, T0 + 13 * MIN + 240 * MIN));
  ok(go(H, { kind: 'decide_approval', ticket: 'T1', approval: 'A2', choice: 'no' }, T0 + 300 * MIN));
  assert.equal(t().state, 'claimed'); assert.equal(t().decisions.length, 1);
  // and the human may lift an expired hold outright
  const w = setup();
  ok(w.go(A, { kind: 'claim', ticket: 'T1' }, T0));
  ok(w.go(A, { kind: 'request_approval', ticket: 'T1', what: 'ok?', options: ['y', 'n'], expiresAt: T0 + 10 * MIN }, T0));
  ok(w.go(SVC, { kind: 'approval_expire', ticket: 'T1' }, T0 + 11 * MIN));
  ok(w.go(H, { kind: 'unblock', ticket: 'T1' }, T0 + 12 * MIN));
  assert.equal(w.t().state, 'claimed');
});

test('a stop binds the one it stops: a hold is lifted by whoever placed it, or someone above them', () => {
  const held = (by) => {
    const w = setup({ kind: 'review' }, {}, { lead: 'lee' });
    ok(w.go(A, { kind: 'claim', ticket: 'T1' }));
    ok(w.go(by, { kind: 'block', ticket: 'T1', reason: 'wait' }));
    assert.equal(w.t().state, 'blocked');
    return w;
  };
  const can = (w, who) => w.go(who, { kind: 'unblock', ticket: 'T1' });
  let w = held(A); // the worker's own block
  assert.equal(w.t().hold.kind, 'worker');
  no(can(w, C), 'role'); no(can(w, B), 'role');
  ok(can(w, A));
  assert.equal(w.t().state, 'claimed'); assert.equal(w.t().hold, null); assert.ok(Number.isFinite(w.t().lease.expires));
  w = held(L); assert.equal(w.t().hold.kind, 'lead');
  no(can(w, A), 'held'); ok(can(w, L));
  w = held(L); ok(can(w, F));
  w = held(F); assert.equal(w.t().hold.kind, 'foreman');
  no(can(w, A), 'held'); no(can(w, L), 'held'); ok(can(w, F));
  w = held(H); assert.equal(w.t().hold.kind, 'human');
  no(can(w, A), 'held'); no(can(w, L), 'held'); no(can(w, F), 'held');
  no(w.go(F, { kind: 'cancel', ticket: 'T1', reason: 'around it' }), 'held'); // not by closing it either
  no(w.go(F, { kind: 'reassign', ticket: 'T1', to: 'cat' }), 'held');
  ok(can(w, H));
  // who may block at all
  w = setup({ kind: 'review' }, {}, { lead: 'lee' });
  ok(w.go(A, { kind: 'claim', ticket: 'T1' }));
  no(w.go(C, { kind: 'block', ticket: 'T1', reason: 'x' }), 'role');
  no(w.go(SVC, { kind: 'block', ticket: 'T1', reason: 'x' }), 'role');
  no(w.go(A, { kind: 'block', ticket: 'T1' }), 'bad_request');
  no(w.go(A, { kind: 'unblock', ticket: 'T1' }), 'wrong_state');
});

test('an overturned decision stops the work until he says go on', () => {
  const { go, t } = setup();
  ok(go(H, { kind: 'grant_create', kindName: 'releases', scope: 'x' }));
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'tag 1.0?', options: ['yes', 'no'], grantKind: 'releases' }));
  ok(go(F, { kind: 'decide_approval', ticket: 'T1', approval: 'A1', choice: 'yes', grant: 'G1', note: 'gates green' }));
  assert.equal(t().decisions[0].what, 'tag 1.0?');
  no(go(F, { kind: 'overturn', ticket: 'T1', approval: 'A1' }), 'role');
  no(go(H, { kind: 'overturn', ticket: 'T1', approval: 'A9' }), 'no_decision');
  ok(go(H, { kind: 'overturn', ticket: 'T1', approval: 'A1', note: 'not yet' }));
  assert.equal(t().state, 'blocked'); assert.equal(t().hold.kind, 'overturn'); assert.equal(t().decisions[0].overturned, true);
  no(go(H, { kind: 'overturn', ticket: 'T1', approval: 'A1' }), 'already');
  no(go(A, { kind: 'done', ticket: 'T1' }), 'not_holder'); // the worker cannot carry on past it
  no(go(A, { kind: 'unblock', ticket: 'T1' }), 'held');
  no(go(F, { kind: 'unblock', ticket: 'T1' }), 'held');
  no(go(A, { kind: 'request_approval', ticket: 'T1', what: 'again?', options: ['y', 'n'] }), 'wrong_state'); // nor ask its way around him
  ok(go(H, { kind: 'unblock', ticket: 'T1' }));
  assert.equal(t().state, 'claimed');
  // the same for an answer the foreman gave, and for work already marked done
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'fix the typo too?', options: ['y', 'n'] }));
  ok(go(F, { kind: 'answer', ticket: 'T1', approval: 'A2', note: 'yours' }));
  ok(go(A, { kind: 'done', ticket: 'T1' }));
  ok(go(H, { kind: 'overturn', ticket: 'T1', approval: 'A2' }));
  assert.equal(t().state, 'blocked');
  no(go(B, { kind: 'check_result', ticket: 'T1', pass: true, evidence: 'fine' }), 'wrong_state');
  // on a closed ticket an overturn is a mark; reopening is how he brings it back
  const w = setup();
  ok(w.go(A, { kind: 'claim', ticket: 'T1' }));
  ok(w.go(A, { kind: 'request_approval', ticket: 'T1', what: 'ok?', options: ['y', 'n'] }));
  ok(w.go(F, { kind: 'answer', ticket: 'T1', approval: 'A1', note: 'yours' }));
  ok(w.go(A, { kind: 'done', ticket: 'T1' }));
  ok(w.go(B, { kind: 'check_result', ticket: 'T1', pass: true, method: 'ran', evidence: 'ok' }));
  ok(w.go(H, { kind: 'overturn', ticket: 'T1', approval: 'A1' }));
  assert.equal(w.t().state, 'checked_done');
});

test('the worker of a ticket with no check may add a commit or ci check, nothing else; done and check_result refuse a misnamed field', () => {
  const { go, t } = world();
  const CI = { kind: 'ci', repo: 'acme/x', workflow: 'ci', commit: 'abc1234' };
  ok(go(A, { kind: 'open', title: 'mine', project: 'alpha' })); // a seat opens for itself, with no check yet
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  no(go(A, { kind: 'done', ticket: 'T1', evidence: 'did it' }), 'no_check');
  no(go(A, { kind: 'set', ticket: 'T1', fields: { check: { kind: 'review' } } }), 'role');
  no(go(A, { kind: 'set', ticket: 'T1', fields: { check: { kind: 'human', mode: 'judge' } } }), 'role');
  no(go(A, { kind: 'set', ticket: 'T1', fields: { check: CI, title: 'renamed' } }), 'role');
  no(go(B, { kind: 'set', ticket: 'T1', fields: { check: CI } }), 'role'); // not its worker
  ok(go(A, { kind: 'set', ticket: 'T1', fields: { check: CI } }));
  assert.equal(t().checkBy, 'ann');
  no(go(A, { kind: 'set', ticket: 'T1', fields: { check: { ...CI, commit: 'def5678' } } }), 'role'); // only while none is set
  no(go(A, { kind: 'done', ticket: 'T1', note: 'did it' }), 'bad_request');
  assert.equal(t().state, 'claimed');
  ok(go(A, { kind: 'done', ticket: 'T1', evidence: 'did it' }));
  no(go(SVC, { kind: 'check_result', ticket: 'T1', pass: true, note: 'green' }), 'bad_request');
  ok(go(SVC, { kind: 'check_result', ticket: 'T1', pass: true, evidence: 'green' }));
  assert.equal(t().lastCheck.self, true); // the record says its own worker chose this check
});

test('a lead who worked a ticket with no check may add a commit or ci check, and no other', () => {
  const { go } = world({ lead: 'lee' });
  ok(go(L, { kind: 'open', title: 'mine', project: 'alpha', worker: 'lee' }));
  ok(go(L, { kind: 'claim', ticket: 'T1' }));
  no(go(L, { kind: 'set', ticket: 'T1', fields: { check: { kind: 'review' } } }), 'own_work');
  ok(go(L, { kind: 'set', ticket: 'T1', fields: { check: { kind: 'commit', repo: 'acme/x', branch: 'main', commit: 'abc1234' } } }));
});

test('done needs a check and, for a review, a reviewer; no one who worked a ticket reports, sets or reviews its check', () => {
  const { go, t } = setup(null, { reviewer: null });
  ok(go(F, { kind: 'claim', ticket: 'T1' })); // the foreman works this one itself
  no(go(F, { kind: 'done', ticket: 'T1' }), 'no_check');
  no(go(F, { kind: 'set', ticket: 'T1', fields: { check: { kind: 'review' }, reviewer: 'bob' } }), 'own_work');
  ok(go(H, { kind: 'set', ticket: 'T1', fields: { check: { kind: 'review' } } }));
  no(go(F, { kind: 'done', ticket: 'T1' }), 'no_reviewer'); // a review nobody can give is not a check
  ok(go(H, { kind: 'set', ticket: 'T1', fields: { reviewer: 'bob' } }));
  no(go(B, { kind: 'done', ticket: 'T1' }), 'not_holder');
  ok(go(F, { kind: 'done', ticket: 'T1' }));
  assert.equal(t().state, 'claimed_done');
  no(go(F, { kind: 'check_result', ticket: 'T1', pass: true, evidence: 'looks fine' }), 'own_work');
  // the swap: hand the ticket away, then become its reviewer
  no(go(F, { kind: 'set', ticket: 'T1', fields: { reviewer: 'fore' } }), 'own_work');
  no(go(H, { kind: 'set', ticket: 'T1', fields: { reviewer: 'fore' } }), 'reviewer_is_worker'); // even the human cannot make a worker the reviewer
  const other = { name: 'fore2', role: 'foreman' };
  no(go(other, { kind: 'set', ticket: 'T1', fields: { reviewer: 'fore' } }), 'reviewer_is_worker');
  ok(go(B, { kind: 'check_result', ticket: 'T1', pass: true, method: 'ran', evidence: 'ran it: green' }));
  assert.equal(t().state, 'checked_done');
});

test('only the human takes a ticket out of his own hands', () => {
  const { go } = setup({ kind: 'human' }, { reviewer: null }, { lead: 'lee' });
  no(go(F, { kind: 'set', ticket: 'T1', fields: { check: { kind: 'review' }, reviewer: 'bob' } }), 'role');
  no(go(L, { kind: 'set', ticket: 'T1', fields: { check: null } }), 'role');
  ok(go(H, { kind: 'set', ticket: 'T1', fields: { check: { kind: 'review' }, reviewer: 'bob' } }));
});

test('a review is reported only by the assigned reviewer, with what it saw; a fail sends it back', () => {
  const { go, t } = setup({ kind: 'review' }, { reviewer: 'bob' });
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  no(go(B, { kind: 'check_result', ticket: 'T1', pass: true, evidence: 'x' }), 'wrong_state'); // not before it is done
  ok(go(A, { kind: 'done', ticket: 'T1', evidence: 'commit abc', skipped: 'the slow test' }));
  for (const who of [C, F, SVC, H]) no(go(who, { kind: 'check_result', ticket: 'T1', pass: true, evidence: 'x' }), 'role');
  no(go(A, { kind: 'check_result', ticket: 'T1', pass: true, evidence: 'x' }), 'own_work');
  no(go(B, { kind: 'check_result', ticket: 'T1', pass: true }), 'bad_request'); // a review says what it saw
  no(go(B, { kind: 'check_result', ticket: 'T1', pass: 'yes', evidence: 'x' }), 'bad_request');
  ok(go(B, { kind: 'check_result', ticket: 'T1', pass: false, evidence: 'test 4 fails' }));
  assert.equal(t().state, 'claimed'); assert.equal(t().lastCheck.pass, false);
  ok(go(A, { kind: 'done', ticket: 'T1' }));
  ok(go(B, { kind: 'check_result', ticket: 'T1', pass: true, method: 'ran', evidence: 'all green' }));
  assert.equal(t().state, 'checked_done'); assert.equal(t().closedHow, 'peer'); assert.equal(t().closedSelf, false);
});

test('commit and ci checks are reported only by the board; a human check only by the human; a self-chosen check is marked', () => {
  for (const [check, good, bad, how] of [
    [{ kind: 'commit', repo: 'o/r', branch: 'main', commit: 'abc1234' }, SVC, H, 'forge'],
    [{ kind: 'ci', repo: 'o/r', workflow: 'ci', commit: 'abc1234' }, SVC, B, 'forge'],
    [{ kind: 'human' }, H, SVC, 'human'],
  ]) {
    const { go, t } = setup(check, { reviewer: null });
    ok(go(A, { kind: 'claim', ticket: 'T1' }));
    ok(go(A, { kind: 'done', ticket: 'T1' }));
    no(go(bad, { kind: 'check_result', ticket: 'T1', pass: true, evidence: 'x' }), 'role');
    ok(go(good, { kind: 'check_result', ticket: 'T1', pass: true, evidence: 'x' }));
    assert.equal(t().state, 'checked_done'); assert.equal(t().closedHow, how);
    assert.equal(t().closedSelf, false); // the foreman set this check; ann worked it
  }
  // a check its own worker chose proves a push and no more, and the record says so
  const { go, t } = world();
  ok(go(A, { kind: 'open', title: 'my own', project: 'alpha', check: { kind: 'commit', repo: 'o/r', branch: 'main', commit: 'abc1234' } }));
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  ok(go(A, { kind: 'done', ticket: 'T1' }));
  ok(go(SVC, { kind: 'check_result', ticket: 'T1', pass: true, evidence: 'on main' }));
  assert.equal(t().closedHow, 'forge'); assert.equal(t().closedSelf, true);
});

test('he can reopen anything closed, and then it is done when he says so, not when the old check passes again', () => {
  const { go, t } = setup({ kind: 'commit', repo: 'o/r', branch: 'main', commit: 'abc1234' }, { reviewer: null });
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  ok(go(A, { kind: 'done', ticket: 'T1' }));
  no(go(H, { kind: 'reopen', ticket: 'T1' }), 'wrong_state'); // not closed yet
  ok(go(SVC, { kind: 'check_result', ticket: 'T1', pass: true, evidence: 'on main' }));
  no(go(F, { kind: 'reopen', ticket: 'T1' }), 'role');
  no(go(A, { kind: 'reopen', ticket: 'T1' }), 'role');
  no(go(F, { kind: 'cancel', ticket: 'T1', reason: 'x' }), 'closed');
  ok(go(H, { kind: 'reopen', ticket: 'T1', note: 'it is not right on my phone' }));
  assert.equal(t().state, 'queued'); assert.equal(t().worker, 'ann'); assert.equal(t().reopened, 1);
  assert.equal(t().lease, null); assert.equal(t().blocked, null); assert.equal(t().closedHow, null); assert.equal(t().approval, null);
  assert.deepEqual(t().check, { kind: 'human' });
  no(go(F, { kind: 'set', ticket: 'T1', fields: { check: { kind: 'commit', repo: 'o/r', branch: 'main', commit: 'abc1234' } } }), 'role');
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  ok(go(A, { kind: 'done', ticket: 'T1' }));
  no(go(SVC, { kind: 'check_result', ticket: 'T1', pass: true, evidence: 'still on main' }), 'role'); // the forge cannot pass it this time
  ok(go(H, { kind: 'check_result', ticket: 'T1', pass: true }));
  assert.equal(t().closedHow, 'human');
  // a canceled ticket that still carried an ask comes back clean
  const w = setup();
  ok(w.go(A, { kind: 'claim', ticket: 'T1' }));
  ok(w.go(A, { kind: 'request_approval', ticket: 'T1', what: 'ok?', options: ['y', 'n'] }));
  ok(w.go(F, { kind: 'cancel', ticket: 'T1', reason: 'not needed' }));
  assert.equal(w.t().approval, null);
  ok(w.go(H, { kind: 'reopen', ticket: 'T1' }));
  assert.equal(w.t().state, 'queued'); assert.equal(w.t().approval, null);
});

test('fail and cancel are a steerer\'s and say why; a ticket that waits on the human is closed only by him', () => {
  const { go, t } = setup();
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  no(go(A, { kind: 'cancel', ticket: 'T1', reason: 'x' }), 'role');
  no(go(F, { kind: 'cancel', ticket: 'T1' }), 'bad_request');
  ok(go(F, { kind: 'request_approval', ticket: 'T1', ...ASK }));
  no(go(F, { kind: 'cancel', ticket: 'T1', reason: 'never mind' }), 'role'); // it is in his hands: it does not vanish from his page
  no(go(F, { kind: 'fail', ticket: 'T1', reason: 'never mind' }), 'role');
  ok(go(H, { kind: 'cancel', ticket: 'T1', reason: 'not needed' }));
  assert.equal(t().state, 'canceled'); assert.equal(t().closedWhy, 'not needed');
  no(go(H, { kind: 'fail', ticket: 'T1', reason: 'x' }), 'closed');
});

test('blockers: a ticket waits until each is checked; a dead blocker is reported, not hidden', () => {
  const { go, S } = setup({ kind: 'review' }, { reviewer: 'cat' });
  no(go(F, { kind: 'open', title: 'second', project: 'alpha', blockedBy: ['T9'] }), 'bad_request');
  ok(go(F, { kind: 'open', title: 'second', project: 'alpha', blockedBy: ['T1'], check: { kind: 'human' } }));
  no(go(F, { kind: 'set', ticket: 'T2', fields: { blockedBy: ['T2'] } }), 'bad_request');
  no(go(B, { kind: 'claim', ticket: 'T2' }), 'blocked_by');
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  ok(go(A, { kind: 'done', ticket: 'T1' }));
  no(go(B, { kind: 'claim', ticket: 'T2' }), 'blocked_by');
  ok(go(C, { kind: 'check_result', ticket: 'T1', pass: true, method: 'ran', evidence: 'ok' }));
  ok(go(B, { kind: 'claim', ticket: 'T2' }));
  ok(go(F, { kind: 'open', title: 'third', project: 'alpha', blockedBy: ['T2'] }));
  ok(go(F, { kind: 'cancel', ticket: 'T2', reason: 'dropped' }));
  assert.deepEqual(deadBlockers(S, S.tickets.get('T3')), ['T2']);
});

test('only the worker, reviewer, lead, foreman or human writes notes; a worker note renews the lease', () => {
  const { go, t } = setup({ kind: 'review' }, {}, { lead: 'lee' });
  ok(go(A, { kind: 'claim', ticket: 'T1' }, T0));
  no(go(C, { kind: 'note', ticket: 'T1', text: 'hi' }), 'role');
  no(go(SVC, { kind: 'note', ticket: 'T1', text: 'hi' }), 'role');
  const before = t().lease.expires;
  ok(go(A, { kind: 'note', ticket: 'T1', text: 'progress' }, T0 + 10 * MIN));
  assert.ok(t().lease.expires > before);
  ok(go(B, { kind: 'note', ticket: 'T1', text: 'reviewer here' }, T0 + 11 * MIN));
  ok(go(L, { kind: 'note', ticket: 'T1', text: 'lead here' }, T0 + 11 * MIN));
  ok(go(A, { kind: 'link', ticket: 'T1', url: 'https://example.com/pr/1', label: 'the PR' }, T0 + 12 * MIN));
});

test('the one who asked takes an unanswered ask back, with a reason; no one else does; the record keeps both', () => {
  const { go, t, log } = setup({ kind: 'review' }, {}, { lead: 'lee' });
  const back = (who, approval, reason, now) => go(who, { kind: 'withdraw_approval', ticket: 'T1', approval, ...(reason === undefined ? {} : { reason }) }, now);
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  no(back(A, 'A1', 'nothing was asked'), 'no_approval'); // nothing is open
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'may I upload the cut?', options: ['yes', 'no'] }));
  assert.equal(t().state, 'needs_lead');
  const lease0 = t().lease.n;
  // the lead, the foreman, another seat, the board and the human do not take it back: they answer, pass it up or decide
  for (const who of [L, F, B, SVC, H]) no(back(who, 'A1', 'not needed'), 'role');
  no(back(A, 'A1'), 'bad_request'); // it says why
  no(back(A, 'A1', '   '), 'bad_request');
  no(back(A, 'A9', 'not needed'), 'no_approval'); // it names the ask
  ok(back(A, 'A1', 'he already said yes to bob', T0 + MIN));
  assert.equal(t().state, 'claimed'); assert.equal(t().approval, null);
  assert.deepEqual(t().lease, { n: lease0 + 1, holder: 'ann', expires: T0 + MIN + 60 * MIN }); // the work goes on under a fresh lease, an hour from the withdrawal
  assert.deepEqual(t().withdrawn, [{ approval: 'A1', what: 'may I upload the cut?', reason: 'he already said yes to bob', by: 'ann', at: T0 + MIN }]);
  assert.equal(t().decisions.length, 0); // nothing was decided, so there is nothing to overturn
  no(go(H, { kind: 'overturn', ticket: 'T1', approval: 'A1' }), 'no_decision');
  no(back(A, 'A1', 'again'), 'no_approval'); // it is gone
  // an ask that has reached the human can still be taken back, and his card goes with it
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'publish under his name?', options: ['yes', 'no'] }));
  ok(go(L, { kind: 'promote', ticket: 'T1', approval: 'A2', recommend: 'yes', against: 'it cannot be unpublished' }));
  assert.equal(t().state, 'needs_human');
  no(back(F, 'A2', 'I passed it up, it is not mine'), 'role'); // the one who passed it up is not the one who asked
  ok(back(A, 'A2', 'the page was taken down; nothing to publish'));
  assert.equal(t().state, 'claimed'); assert.equal(t().withdrawn.length, 2);
  // something only he can do is taken back the same way
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'watch the two cuts', action: true }));
  ok(back(A, 'D3', 'the second cut is gone')); // a to-do is numbered D
  // an ask made by a steerer on someone's ticket: the steerer takes it back and the worker's lease is renewed
  ok(go(F, { kind: 'request_approval', ticket: 'T1', ...ASK }));
  assert.equal(t().state, 'needs_human');
  no(back(A, 'A4', 'mine now'), 'role');
  const paused = t().lease;
  assert.equal(paused.expires, null); // the worker's lease is paused while the ask waits
  ok(back(F, 'A4', 'asked on the wrong ticket', T0 + 9 * MIN));
  assert.deepEqual(t().lease, { n: paused.n + 1, holder: 'ann', expires: T0 + 9 * MIN + 60 * MIN });
  // once it is answered or decided there is nothing to take back
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'rename it?', options: ['yes', 'no'] }));
  ok(go(L, { kind: 'answer', ticket: 'T1', approval: 'A5', note: 'yours' }));
  no(back(A, 'A5', 'too late'), 'no_approval');
  // the log replays to the same ticket, and every withdrawal is in it
  assert.deepEqual(replay(JSON.parse(JSON.stringify(log))).tickets.get('T1'), t());
  assert.equal(log.filter((e) => e.kind === 'withdraw_approval').length, 4);
  assert.deepEqual(Object.keys(log.find((e) => e.kind === 'withdraw_approval')).sort(), ['approval', 'at', 'by', 'kind', 'lease', 'reason', 'role', 'seq', 'ticket', 'to', 'v', 'what']);
});

test('an ask made again after one expired cannot be taken back to lift the hold: the hold comes back', () => {
  const { go, t, log } = setup();
  ok(go(A, { kind: 'claim', ticket: 'T1' }, T0));
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'drop the old table?', options: ['yes', 'no'], expiresAt: T0 + 10 * MIN }, T0));
  // taken back before it expires, an ask with an end time is an ordinary one: the work goes on
  ok(go(A, { kind: 'withdraw_approval', ticket: 'T1', approval: 'A1', reason: 'the table is already gone' }, T0 + MIN));
  assert.equal(t().state, 'claimed');
  no(go(SVC, { kind: 'approval_expire', ticket: 'T1' }, T0 + 11 * MIN), 'not_expired'); // nothing is left to expire
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'drop the index too?', options: ['yes', 'no'], expiresAt: T0 + 20 * MIN }, T0 + 12 * MIN));
  ok(go(SVC, { kind: 'approval_expire', ticket: 'T1' }, T0 + 21 * MIN));
  assert.equal(t().state, 'blocked'); assert.equal(t().hold.kind, 'expired');
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'drop the index too?', options: ['yes', 'no'] }, T0 + 22 * MIN)); // asking again is the way on
  assert.equal(t().approval.reask, true); assert.equal(t().hold, null);
  ok(go(A, { kind: 'withdraw_approval', ticket: 'T1', approval: 'A3', reason: 'never mind' }, T0 + 23 * MIN));
  // silence is still not a yes: the ticket is held as it was before the second ask
  assert.equal(t().state, 'blocked'); assert.deepEqual(t().hold, { kind: 'expired', by: 'ann' });
  assert.match(t().blocked, /was taken back, and the ask before it had expired with no decision; ask again/);
  assert.equal(t().lease.expires, null);
  no(go(A, { kind: 'done', ticket: 'T1' }, T0 + 24 * MIN), 'not_holder');
  no(go(A, { kind: 'unblock', ticket: 'T1' }, T0 + 24 * MIN), 'held');
  no(go(F, { kind: 'unblock', ticket: 'T1' }, T0 + 24 * MIN), 'held');
  assert.equal(t().withdrawn.length, 2);
  assert.deepEqual(replay(JSON.parse(JSON.stringify(log))).tickets.get('T1'), t());
  // the ways on are the ones there were: ask again, or he lifts it
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'drop the index too?', options: ['yes', 'no'] }, T0 + 25 * MIN));
  ok(go(A, { kind: 'withdraw_approval', ticket: 'T1', approval: 'A4', reason: 'again' }, T0 + 26 * MIN));
  assert.equal(t().state, 'blocked');
  ok(go(H, { kind: 'unblock', ticket: 'T1' }, T0 + 27 * MIN));
  assert.equal(t().state, 'claimed');
});

test('replay rebuilds the same store from the log, whatever the settings of the machine that replays it', () => {
  const { S, go, log } = world({ lead: 'lee', leaseMs: 30 * MIN });
  const at = (m) => T0 + m * MIN;
  ok(go(F, { kind: 'open', title: 'x', project: 'alpha', check: { kind: 'review' }, reviewer: 'bob' }, T0));
  ok(go(H, { kind: 'grant_create', kindName: 'releases', scope: 'x' }, T0));
  ok(go(A, { kind: 'claim', ticket: 'T1' }, T0));
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'ok?', options: ['y', 'n'] }, T0));
  ok(go(F, { kind: 'promote', ticket: 'T1', approval: 'A1' }, at(1)));
  ok(go(F, { kind: 'answer', ticket: 'T1', approval: 'A1', note: 'yours' }, at(2)));
  ok(go(F, { kind: 'request_approval', ticket: 'T1', ...ASK }, at(3)));
  ok(go(H, { kind: 'decide_approval', ticket: 'T1', approval: 'A2', choice: 'yes' }, at(4)));
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'again?', options: ['y', 'n'] }, at(4.2)));
  ok(go(A, { kind: 'withdraw_approval', ticket: 'T1', approval: 'A3', reason: 'not needed' }, at(4.5))); // its lease is made under the 30-minute setting
  assert.equal(S.tickets.get('T1').lease.expires, at(4.5) + 30 * MIN);
  ok(go(L, { kind: 'block', ticket: 'T1', reason: 'r' }, at(5)));
  ok(go(L, { kind: 'unblock', ticket: 'T1' }, at(6)));
  ok(go(A, { kind: 'done', ticket: 'T1' }, at(7)));
  ok(go(B, { kind: 'check_result', ticket: 'T1', pass: false, evidence: 'no' }, at(8)));
  ok(go(H, { kind: 'overturn', ticket: 'T1', approval: 'A1' }, at(9)));
  ok(go(H, { kind: 'unblock', ticket: 'T1' }, at(10)));
  ok(go(A, { kind: 'heartbeat', ticket: 'T1' }, at(11))); // the last lease comes from a heartbeat made under a 30-minute setting
  assert.equal(S.tickets.get('T1').lease.expires, at(11) + 30 * MIN);
  const roundTrip = JSON.parse(JSON.stringify(log)); // what a backup holds
  assert.ok(roundTrip.every((e) => e.v === RULES));
  for (const opts of [{ leaseMs: 30 * MIN }, {}, { leaseMs: 5 * MIN, triageMs: 1, leadTriageMs: 1 }]) {
    const R = replay(roundTrip, opts);
    assert.deepEqual(R.tickets.get('T1'), S.tickets.get('T1'));
    assert.deepEqual([...R.grants.values()], [...S.grants.values()]);
    assert.deepEqual([...R.projects.values()], [...S.projects.values()]);
    assert.equal(R.nextTicket, S.nextTicket); assert.equal(R.nextApproval, S.nextApproval);
  }
});

test('a log written under other rules is refused whole, with a plain reason', () => {
  const old = [{ kind: 'open', ticket: 'T1', seq: 0, by: 'fore', role: 'foreman', at: T0, fields: { title: 'x', project: '' } },
    { kind: 'takeover', ticket: 'T1', seq: 1, by: 'bob', role: 'seat', at: T0 }];
  assert.throws(() => replay(old), new RegExp(`written under other rules \\(unversioned\\); this muster reads rules 2 to ${RULES}`));
  assert.throws(() => replay([{ ...old[0], v: 1 }]), /rules 1/);
  assert.throws(() => replay([null]), /other rules/);
  assert.throws(() => replay([{ ...old[0], v: RULES + 1, fields: { title: 'x', project: 'p' } }]), new RegExp(`rules ${RULES + 1}`)); // newer than this code knows
  // rules 3 events (before an ask could be taken back) still fold, and an event this code does not know is refused, not skipped
  assert.deepEqual(replay([{ kind: 'project_set', project: { name: 'p', lead: null }, v: 3, by: 'boss', role: 'human', at: T0 }, { kind: 'open', ticket: 'T1', seq: 0, v: 3, by: 'fore', role: 'foreman', at: T0, fields: { title: 'x', project: 'p', check: null, reviewer: null, worker: null } }]).tickets.get('T1').withdrawn, []);
  assert.throws(() => replay([{ kind: 'project_set', project: { name: 'p', lead: null }, v: 4, by: 'boss', role: 'human', at: T0 }, { kind: 'open', ticket: 'T1', seq: 0, v: 4, by: 'fore', role: 'foreman', at: T0, fields: { title: 'x', project: 'p', check: null, reviewer: null, worker: null } }, { kind: 'takeover', ticket: 'T1', seq: 1, v: 4, by: 'bob', role: 'seat', at: T0 }]), /unknown event takeover/);
  // rules 2 events (before a ticket kept files) still fold
  const two = replay([{ kind: 'project_set', project: { name: 'p', lead: null }, v: 2, by: 'boss', role: 'human', at: T0 }, { kind: 'open', ticket: 'T1', seq: 0, v: 2, by: 'fore', role: 'foreman', at: T0, fields: { title: 'x', project: 'p', check: null, reviewer: null, worker: null } }]);
  assert.deepEqual(two.tickets.get('T1').files, []);
});

test('requests that name no actor, no ticket or no known kind are refused, and so are the small overflows', () => {
  const { S, go, t } = setup({ kind: 'review' }, {}, { lead: 'lee' });
  no(decide(S, null, { kind: 'claim', ticket: 'T1', seq: 1 }, T0), 'no_actor');
  no(decide(S, { name: 'ann' }, { kind: 'claim', ticket: 'T1', seq: 1 }, T0), 'no_actor');
  no(go({ name: 'drill', role: 'reporter' }, { kind: 'claim', ticket: 'T1' }), 'role'); // a reporter does not work tickets
  no(go(A, { kind: 'claim' }), 'no_ticket');
  no(go(A, { kind: 'claim', ticket: 'T99' }), 'no_ticket');
  no(go(A, { kind: 'frobnicate', ticket: 'T1' }), 'bad_kind');
  no(go(F, { kind: 'block', ticket: 'T1', reason: 'x' }), 'wrong_state'); // nothing to hold: nobody has started
  no(go(F, { kind: 'answer', ticket: 'T1', approval: 'A1', note: 'x' }), 'wrong_state'); // nothing is waiting
  no(go(F, { kind: 'set', ticket: 'T1', fields: { worker: 'bob' } }), 'reviewer_is_worker'); // bob is its reviewer and has not worked it
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  const old = t().lease.n + 3;
  no(go(A, { kind: 'note', ticket: 'T1', text: 'x', lease: old }), 'fenced');
  no(go(A, { kind: 'request_approval', ticket: 'T1', what: 'ok?', options: ['y', 'n'], lease: old }), 'fenced');
  no(go(A, { kind: 'link', ticket: 'T1', url: 'https://example.com', label: 'x'.repeat(101) }), 'bad_request');
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'ok?', options: ['y', 'n'] }));
  no(go(L, { kind: 'promote', ticket: 'T1', approval: 'A1', against: 'x'.repeat(601) }), 'bad_request');
  ok(go(L, { kind: 'answer', ticket: 'T1', approval: 'A1', note: 'yours' }));
  no(go(H, { kind: 'overturn', ticket: 'T1', approval: 'A1', note: 'x'.repeat(1001) }), 'bad_request');
  ok(go(A, { kind: 'done', ticket: 'T1' }));
  no(go(B, { kind: 'check_result', ticket: 'T1', pass: true, evidence: 'x'.repeat(LIMITS.evidence + 1) }), 'bad_request');
  ok(go(F, { kind: 'set', ticket: 'T1', fields: { check: null } })); // a steerer may clear a check; then nothing can pass the ticket
  no(go(B, { kind: 'check_result', ticket: 'T1', pass: true, evidence: 'ok' }), 'no_check');
  ok(go(F, { kind: 'set', ticket: 'T1', fields: { check: { kind: 'review' } } }));
  ok(go(B, { kind: 'check_result', ticket: 'T1', pass: true, method: 'ran', evidence: 'ok' }));
  no(go(A, { kind: 'note', ticket: 'T1', text: 'after the close' }), 'closed');
  no(go(H, { kind: 'reopen', ticket: 'T1', note: 'x'.repeat(1001) }), 'bad_request');
  no(go(H, { kind: 'grant_create', kindName: 'releases', scope: '' }), 'bad_request');
  no(go(H, { kind: 'grant_end', grant: 'G9' }), 'no_grant');
  ok(go(H, { kind: 'grant_create', kindName: 'releases', scope: 'x' }));
  ok(go(H, { kind: 'grant_end', grant: 'G1' }));
  no(go(H, { kind: 'grant_end', grant: 'G1' }), 'no_grant'); // ended once is ended
});

test('a human check is a judgment or an acknowledgement, and its answers can be worded', () => {
  const { S, go } = world();
  const open = (check) => go(F, { kind: 'open', title: 'x', project: 'alpha', check });
  no(open({ kind: 'human', mode: 'whenever' }), 'bad_request');
  no(open({ kind: 'human', yes: 'x'.repeat(41) }), 'bad_request');
  no(open({ kind: 'human', no: { a: 1 } }), 'bad_request');
  no(open({ kind: 'human', yes: '' }), 'bad_request');
  ok(open({ kind: 'human', mode: 'ack' }));
  ok(open({ kind: 'human', mode: 'judge', yes: 'Ship it', no: 'Not yet', junk: 'dropped' }));
  ok(open({ kind: 'human' }));
  assert.deepEqual(S.tickets.get('T1').check, { kind: 'human', mode: 'ack' });
  assert.deepEqual(S.tickets.get('T2').check, { kind: 'human', yes: 'Ship it', no: 'Not yet' });
  assert.deepEqual(S.tickets.get('T3').check, { kind: 'human' });
  // set by the router, "see it" is not his word: the ticket waits for his tap, which is his alone to give
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  no(go(F, { kind: 'set', ticket: 'T1', fields: { check: { kind: 'review' }, reviewer: 'bob' } }), 'role');   // only he takes a ticket out of his own hands
  assert.deepEqual(ok(go(A, { kind: 'done', ticket: 'T1', evidence: 'did it' })).events.map((e) => e.kind), ['done']);
  assert.equal(S.tickets.get('T1').state, 'claimed_done');
  no(go(F, { kind: 'check_result', ticket: 'T1', pass: true, evidence: 'x' }), 'role');
  ok(go(H, { kind: 'check_result', ticket: 'T1', pass: true }));
  assert.equal(S.tickets.get('T1').closedHow, 'human');
});

test('a file is attached by those who write on a ticket, and what the event records is checked', () => {
  const { go, t, S } = setup({ kind: 'review' }, {}, { lead: 'lee' });
  const file = { name: 'shot.png', type: 'image/png', size: 2048, sha256: 'ab'.repeat(32) };
  ok(go(H, { kind: 'attach', ticket: 'T1', file }));
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  ok(go(A, { kind: 'attach', ticket: 'T1', file: { ...file, name: 'log.txt', type: 'Text/Plain' } }));
  ok(go(B, { kind: 'attach', ticket: 'T1', file })); ok(go(L, { kind: 'attach', ticket: 'T1', file }));
  no(go(C, { kind: 'attach', ticket: 'T1', file }), 'role');
  no(go(SVC, { kind: 'attach', ticket: 'T1', file }), 'role');
  for (const bad of [null, [], { ...file, name: '' }, { ...file, name: 'x'.repeat(121) }, { ...file, type: 'not a type' }, { ...file, size: 0 }, { ...file, size: 1.5 },
    { ...file, sha256: 'xyz' }, { ...file, sha256: 'AB'.repeat(32) }, { ...file, name: { a: 1 } }]) {
    no(go(A, { kind: 'attach', ticket: 'T1', file: bad }), 'bad_request');
  }
  // how large a file may be is the board's setting: 8 MB when it names none, and whatever it names when it does
  no(go(A, { kind: 'attach', ticket: 'T1', file: { ...file, size: 8 * 1024 * 1024 + 1 } }), 'too_large');
  no(decide(S, A, { kind: 'attach', ticket: 'T1', seq: t().seq, lease: t().lease.n, file: { ...file, size: 3 * 1024 * 1024 + 1 } }, 5, { maxFileBytes: 3 * 1024 * 1024 }), 'too_large');
  ok(decide(S, A, { kind: 'attach', ticket: 'T1', seq: t().seq, lease: t().lease.n, file: { ...file, size: 600 * 1024 * 1024 } }, 5, { maxFileBytes: 1024 * 1024 * 1024 }));
  assert.deepEqual(t().files.map((f) => [f.name, f.type, f.by]), [['shot.png', 'image/png', 'boss'], ['log.txt', 'text/plain', 'ann'], ['shot.png', 'image/png', 'bob'], ['shot.png', 'image/png', 'lee']]);
  assert.deepEqual(Object.keys(t().files[0]), ['sha256', 'name', 'type', 'size', 'by', 'at']); // rebuilt, nothing extra kept
  for (let i = 0; i < 16; i++) ok(go(A, { kind: 'attach', ticket: 'T1', file }));
  no(go(A, { kind: 'attach', ticket: 'T1', file }), 'bad_request'); // twenty is the most a ticket holds
});

test('nothing to judge: a ticket closes on its worker\'s word only when he chose that, it was never sent back, and the worker says what was done', () => {
  const { S, go } = world({ lead: 'lee' });
  const kinds = (r) => r.events.map((e) => e.kind);
  const ACK = { kind: 'human', mode: 'ack' };
  // he marks a ticket as having nothing to judge: it closes on the seat's word, and that word must say something
  ok(go(H, { kind: 'open', title: 'for ann', project: 'alpha', worker: 'ann', check: ACK }));   // T1
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  for (const blank of [undefined, '', '   ', '​', '⁠ㅤ', '---', '- ']) no(go(A, { kind: 'done', ticket: 'T1', evidence: blank }), 'bad_request');
  const seqBefore = S.tickets.get('T1').seq;
  const r = ok(go(A, { kind: 'done', ticket: 'T1', evidence: 'did it' }));
  assert.deepEqual(r.events.map((e) => [e.kind, e.how, e.pass, e.self, e.lease]), [['done', undefined, undefined, undefined, undefined], ['check_result', 'none', true, false, null]]);
  assert.deepEqual([r.events[1].by, r.events[1].role, r.events[1].evidence], ['ann', 'seat', '']);
  assert.deepEqual(r.events.map((e) => e.seq), [seqBefore, seqBefore + 1], 'each event has its own place in the ticket\'s order');
  const t1 = S.tickets.get('T1');
  assert.deepEqual([t1.state, t1.seq, t1.closedHow, t1.closedSelf, t1.lease, t1.lastCheck.by, t1.doneNote.evidence], ['checked_done', seqBefore + 2, 'none', false, null, 'ann', 'did it']);
  no(go(H, { kind: 'check_result', ticket: 'T1', pass: true }), 'wrong_state');   // there is nothing left to tap
  // reopened, it is his to judge: the next done waits for him
  ok(go(H, { kind: 'reopen', ticket: 'T1', note: 'not yet' }));
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  assert.deepEqual(kinds(ok(go(A, { kind: 'done', ticket: 'T1', evidence: 'again' }))), ['done']);
  // the router marks one the same way: not his word, so it waits for his tap; and no line is demanded of the seat
  ok(go(F, { kind: 'open', title: 'the router chose', project: 'alpha', worker: 'ann', check: ACK }));   // T2
  ok(go(A, { kind: 'claim', ticket: 'T2' }));
  assert.deepEqual(kinds(ok(go(A, { kind: 'done', ticket: 'T2' }))), ['done']);
  assert.equal(S.tickets.get('T2').state, 'claimed_done');
  // so does a project's lead
  ok(go(L, { kind: 'open', title: 'the lead chose', project: 'alpha', worker: 'ann', check: ACK }));   // T3
  ok(go(A, { kind: 'claim', ticket: 'T3' }));
  assert.deepEqual(kinds(ok(go(A, { kind: 'done', ticket: 'T3', evidence: 'x1' }))), ['done']);
  // he gives a ticket a review; the lead swaps that for "see it": not his word
  ok(go(H, { kind: 'open', title: 'he asked for a review', project: 'alpha', worker: 'ann', check: { kind: 'review' }, reviewer: 'bob' }));   // T4
  ok(go(L, { kind: 'set', ticket: 'T4', fields: { check: ACK } }));
  ok(go(A, { kind: 'claim', ticket: 'T4' }));
  assert.deepEqual(kinds(ok(go(A, { kind: 'done', ticket: 'T4', evidence: 'x2' }))), ['done']);
  assert.equal(S.tickets.get('T4').state, 'claimed_done');
  // in two steps, by the router while the ticket is claimed: clear the check, then "see it"
  ok(go(H, { kind: 'open', title: 'cleared first', project: 'alpha', worker: 'ann', check: { kind: 'review' }, reviewer: 'bob' }));   // T5
  ok(go(A, { kind: 'claim', ticket: 'T5' }));
  ok(go(F, { kind: 'set', ticket: 'T5', fields: { check: null } }));
  ok(go(F, { kind: 'set', ticket: 'T5', fields: { check: ACK } }));
  assert.deepEqual(kinds(ok(go(A, { kind: 'done', ticket: 'T5', evidence: 'x3' }))), ['done']);
  // a seat may not choose it for itself, and nobody but him turns his judgment into anything else
  no(go(A, { kind: 'open', title: 'mine', project: 'alpha', worker: 'ann', check: ACK }), 'role');
  ok(go(F, { kind: 'open', title: 'his to judge', project: 'alpha', worker: 'ann', check: { kind: 'human' } }));   // T6
  no(go(F, { kind: 'set', ticket: 'T6', fields: { check: ACK } }), 'role');
  no(go(L, { kind: 'set', ticket: 'T6', fields: { check: ACK } }), 'role');
  // what he sent back comes back to him: a failed check ends the closing on a word, even on a ticket he marked
  ok(go(A, { kind: 'claim', ticket: 'T6' })); ok(go(A, { kind: 'done', ticket: 'T6' }));
  ok(go(H, { kind: 'set', ticket: 'T6', fields: { check: ACK } }));
  ok(go(H, { kind: 'check_result', ticket: 'T6', pass: false, evidence: 'not what I asked' }));
  assert.deepEqual(kinds(ok(go(A, { kind: 'done', ticket: 'T6', evidence: 'again' }))), ['done']);
  assert.equal(S.tickets.get('T6').state, 'claimed_done');
  ok(go(H, { kind: 'check_result', ticket: 'T6', pass: true }));
  // a failed review, then marked by him as nothing to judge: the redo still waits for him
  ok(go(F, { kind: 'open', title: 'review failed', project: 'alpha', worker: 'ann', check: { kind: 'review' }, reviewer: 'bob' }));   // T7
  ok(go(A, { kind: 'claim', ticket: 'T7' })); ok(go(A, { kind: 'done', ticket: 'T7' }));
  ok(go(B, { kind: 'check_result', ticket: 'T7', pass: false, evidence: 'no' }));
  ok(go(H, { kind: 'set', ticket: 'T7', fields: { check: ACK } }));
  assert.deepEqual(kinds(ok(go(A, { kind: 'done', ticket: 'T7', evidence: 'redo' }))), ['done']);
  // the line his page will show must say something: a struck line, an empty fence, a lone mark or a link on a dot is no account
  ok(go(H, { kind: 'open', title: 'lines', project: 'alpha', worker: 'ann', check: ACK }));   // T8
  ok(go(A, { kind: 'claim', ticket: 'T8' }));
  for (const empty of ['~~done~~', '~~done\nall of it~~', '```done\n\n```', '---\n~~x~~', '[.](http://example.com/done)', '.\nreal words here', '> ~~x~~']) no(go(A, { kind: 'done', ticket: 'T8', evidence: empty }), 'bad_request');
  no(go(A, { kind: 'done', ticket: 'T8', evidence: '', skipped: 'I skipped the words' }), 'bad_request');   // what was skipped is not the account
  assert.deepEqual(kinds(ok(go(A, { kind: 'done', ticket: 'T8', evidence: '42' }))), ['done', 'check_result']);   // a number is one
  // work handed on mid-way gets his tap: two seats worked on it
  ok(go(H, { kind: 'open', title: 'handed on', project: 'alpha', worker: 'ann', check: ACK }));   // T9
  ok(go(A, { kind: 'claim', ticket: 'T9' })); ok(go(F, { kind: 'reassign', ticket: 'T9', to: 'bob' })); ok(go(B, { kind: 'claim', ticket: 'T9' }));
  assert.deepEqual(kinds(ok(go(B, { kind: 'done', ticket: 'T9', evidence: 'finished it' }))), ['done']);
  assert.equal(S.tickets.get('T9').state, 'claimed_done');
  // moved before anyone began, it is still one seat's work
  ok(go(H, { kind: 'open', title: 'moved first', project: 'alpha', worker: 'ann', check: ACK }));   // T10
  ok(go(F, { kind: 'reassign', ticket: 'T10', to: 'bob' })); ok(go(B, { kind: 'claim', ticket: 'T10' }));
  assert.deepEqual(kinds(ok(go(B, { kind: 'done', ticket: 'T10', evidence: 'did it' }))), ['done', 'check_result']);
  // sent back, tapped through, reopened, and marked anew by him: his fresh mark stands, for the seat that had it
  ok(go(H, { kind: 'reopen', ticket: 'T6', note: 'once more' }));
  ok(go(H, { kind: 'set', ticket: 'T6', fields: { check: ACK } }));
  ok(go(A, { kind: 'claim', ticket: 'T6' }));
  assert.deepEqual(kinds(ok(go(A, { kind: 'done', ticket: 'T6', evidence: 'third time' }))), ['done', 'check_result']);
  // a line of fillers above real words, or a letter past where the page cuts the line, is still no account
  ok(go(H, { kind: 'open', title: 'more lines', project: 'alpha', worker: 'ann', check: ACK }));   // T11
  ok(go(A, { kind: 'claim', ticket: 'T11' }));
  for (const empty of ['​\nreal words here', '.'.repeat(150) + 'a']) no(go(A, { kind: 'done', ticket: 'T11', evidence: empty }), 'bad_request');
  assert.deepEqual(kinds(ok(go(A, { kind: 'done', ticket: 'T11', evidence: '\n\n- [x] 修正しました' }))), ['done', 'check_result']);   // words in any script, under blank lines and a list mark
  // what the task is stays in his words: a lead or the router cannot rewrite the title or the why of a ticket he marked
  ok(go(H, { kind: 'open', title: 'tidy the notes folder', project: 'alpha', worker: 'ann', check: ACK }));   // T12
  no(go(F, { kind: 'set', ticket: 'T12', fields: { title: 'Rewrite the auth module and deploy it' } }), 'role');
  no(go(L, { kind: 'set', ticket: 'T12', fields: { why: 'something else entirely' } }), 'role');
  no(go(F, { kind: 'set', ticket: 'T12', fields: { title: 'tidy the notes folder' } }), 'role');   // even to the same words: it is not theirs to set
  no(go(F, { kind: 'set', ticket: 'T12', fields: { why: '' } }), 'role');                          // nor to blank the why
  no(go(L, { kind: 'set', ticket: 'T12', fields: { title: 'renamed, with a label alongside', labels: ['y'] } }), 'role');   // nor with other fields riding along
  assert.match(go(F, { kind: 'set', ticket: 'T12', fields: { title: 'x' } }).message, /^he marked T12 as having nothing to judge, so its title and its why are his: leave a note on it, or ask him$/);
  // not while it is claimed, nor while it is parked with another seat, which is when its word would not have closed it anyway
  ok(go(A, { kind: 'claim', ticket: 'T12' }));
  no(go(F, { kind: 'set', ticket: 'T12', fields: { title: 'renamed while claimed' } }), 'role');
  ok(go(F, { kind: 'reassign', ticket: 'T12', to: 'bob' }));
  no(go(F, { kind: 'set', ticket: 'T12', fields: { title: 'renamed while parked', why: 'new why' } }), 'role');
  ok(go(F, { kind: 'reassign', ticket: 'T12', to: 'ann' })); ok(go(A, { kind: 'claim', ticket: 'T12' }));
  assert.deepEqual(kinds(ok(go(A, { kind: 'done', ticket: 'T12', evidence: 'tidied the notes folder' }))), ['done', 'check_result']);
  assert.deepEqual([S.tickets.get('T12').title, S.tickets.get('T12').checkBy], ['tidy the notes folder', 'boss']);
  no(go(F, { kind: 'set', ticket: 'T12', fields: { title: 'renamed after it closed' } }), 'role');
  // nor after he sent it back: T7 is his mark on a ticket whose last check failed
  assert.deepEqual([S.tickets.get('T7').checkBy, S.tickets.get('T7').lastCheck.pass, S.tickets.get('T7').check], ['boss', false, ACK]);
  no(go(F, { kind: 'set', ticket: 'T7', fields: { title: 'renamed after a failed check' } }), 'role');
  // routing, labels and his own rewrite are untouched, and so is a ticket he did not mark
  ok(go(H, { kind: 'open', title: 'routed', project: 'alpha', worker: 'ann', check: ACK }));   // T13
  assert.deepEqual(ok(go(F, { kind: 'set', ticket: 'T13', fields: { worker: 'bob', labels: ['x'] } })).events[0].fields, { worker: 'bob', labels: ['x'] });
  assert.deepEqual(ok(go(H, { kind: 'set', ticket: 'T13', fields: { title: 'routed, and he renamed it', why: 'his own why' } })).events[0].fields, { title: 'routed, and he renamed it', why: 'his own why' });
  assert.equal(S.tickets.get('T13').checkBy, 'boss');
  ok(go(B, { kind: 'claim', ticket: 'T13' }));
  assert.deepEqual(kinds(ok(go(B, { kind: 'done', ticket: 'T13', evidence: 'did it' }))), ['done', 'check_result']);
  assert.deepEqual(ok(go(F, { kind: 'set', ticket: 'T2', fields: { title: 'the router chose, renamed' } })).events[0].fields, { title: 'the router chose, renamed' });
  ok(go(H, { kind: 'open', title: 'his to judge, by his own hand', project: 'alpha', worker: 'ann', check: { kind: 'human' } }));   // a judgment of his is still tidied by those who steer: he will see the result
  assert.deepEqual(ok(go(F, { kind: 'set', ticket: 'T14', fields: { title: 'his to judge, tidied' } })).events[0].fields, { title: 'his to judge, tidied' });
  // a board that does not know his name closes nothing on a word
  const bare = world({ ctx: { hasForeman: true } });
  ok(bare.go(H, { kind: 'open', title: 'no names', project: 'alpha', worker: 'ann', check: ACK }));
  ok(bare.go(A, { kind: 'claim', ticket: 'T1' }));
  assert.deepEqual(kinds(ok(bare.go(A, { kind: 'done', ticket: 'T1', evidence: 'did it' }))), ['done']);
});

test('the text limits raised 2026-11-22 hold at their edges: why, note, block reason and evidence', () => {
  assert.deepEqual([LIMITS.why, LIMITS.note, LIMITS.reason, LIMITS.evidence], [8000, 16000, 1000, 4000]);
  assert.deepEqual([LIMITS.what, LIMITS.askWhy, LIMITS.against, LIMITS.option], [200, 600, 600, 60]); // his asks stay phone-sized
  const { go } = setup({ kind: 'review' }, {}, { lead: 'lee' });
  const over = go(F, { kind: 'open', title: 'too long a why', project: 'alpha', why: 'w'.repeat(LIMITS.why + 1) });
  no(over, 'bad_request'); assert.match(over.message, /why is at most 8000/); // refused for its length, not its project
  ok(go(F, { kind: 'open', title: 'a long why', project: 'alpha', why: 'w'.repeat(LIMITS.why) }));
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  ok(go(A, { kind: 'note', ticket: 'T1', text: 'n'.repeat(LIMITS.note) }));
  no(go(A, { kind: 'note', ticket: 'T1', text: 'n'.repeat(LIMITS.note + 1) }), 'bad_request');
  no(go(A, { kind: 'block', ticket: 'T1', reason: 'r'.repeat(LIMITS.reason + 1) }), 'bad_request');
  ok(go(A, { kind: 'block', ticket: 'T1', reason: 'r'.repeat(LIMITS.reason) }));
  ok(go(A, { kind: 'unblock', ticket: 'T1' }));
  no(go(A, { kind: 'done', ticket: 'T1', evidence: 'e'.repeat(LIMITS.evidence + 1) }), 'bad_request');
  ok(go(A, { kind: 'done', ticket: 'T1', evidence: 'e'.repeat(LIMITS.evidence) }));
  ok(go(B, { kind: 'check_result', ticket: 'T1', pass: true, method: 'ran', evidence: 'e'.repeat(LIMITS.evidence) }));
});

/* --- goal tickets (T144) --------------------------------------------------------------------------------- */
const GOAL = { text: 'the board pages him when a copy stops', limits: ['no page in quiet hours', 'no test is deleted or skipped'], out: 'the drill script', budget: { hours: 4, tokens: 2000000 } };

test('goal tickets: a done that leaves a limit unanswered is refused by name; one that answers each is kept limit by limit', () => {
  const { S, go, log } = setup({ kind: 'review' }, { goal: GOAL });
  assert.deepEqual(S.tickets.get('T1').goal.limits, [{ name: 'L1', text: 'no page in quiet hours' }, { name: 'L2', text: 'no test is deleted or skipped' }]);
  assert.equal(S.tickets.get('T1').goalBy, 'fore');
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  const spent = { hours: 3, tokens: 1200 };
  let r = go(A, { kind: 'done', ticket: 'T1', evidence: 'it pages' });
  no(r, 'unanswered'); assert.match(r.message, /"L1": "\.\.\.", "L2": "\.\.\."/);
  r = go(A, { kind: 'done', ticket: 'T1', evidence: 'it pages', answers: { L1: 'the quiet-hours test passes' }, spent });
  no(r, 'unanswered'); assert.match(r.message, /L2 \("no test is deleted or skipped"\) has no answer/); assert.doesNotMatch(r.message, /L1 \(/);
  r = go(A, { kind: 'done', ticket: 'T1', answers: { L1: 'yes', L2: 'yes', L3: 'also' }, spent });
  no(r, 'bad_request'); assert.match(r.message, /no limit L3; its limits are L1, L2/);
  for (const blank of ['   ', 'ㅤ', '~~', '']) no(go(A, { kind: 'done', ticket: 'T1', answers: { L1: 'yes', L2: blank }, spent }), 'unanswered');
  no(go(A, { kind: 'done', ticket: 'T1', answers: { L1: 'yes', L2: 7 }, spent }), 'bad_request');
  no(go(A, { kind: 'done', ticket: 'T1', answers: { L1: 'yes', L2: 'x'.repeat(1001) }, spent }), 'bad_request');
  no(go(A, { kind: 'done', ticket: 'T1', answers: ['yes', 'yes'], spent }), 'unanswered');
  const both = { L1: 'the quiet-hours test passes', L2: 'git diff --stat shows only additions under test/' };
  r = go(A, { kind: 'done', ticket: 'T1', answers: both });
  no(r, 'bad_request'); assert.match(r.message, /budget of 4 hours; say what was spent, spent: \{hours, tokens\}/);
  for (const bad of [{ hours: -1 }, { hours: '3' }, { hours: 3, tokens: 1.5 }, { hours: 3, minutes: 5 }, { hours: 10001 }, 3]) no(go(A, { kind: 'done', ticket: 'T1', answers: both, spent: bad }), 'bad_request');
  assert.equal(S.tickets.get('T1').state, 'claimed');
  ok(go(A, { kind: 'done', ticket: 'T1', evidence: 'it pages', answers: both, spent }));
  const d = S.tickets.get('T1').doneNote;
  assert.deepEqual(d.answers, [{ name: 'L1', limit: 'no page in quiet hours', answer: both.L1 }, { name: 'L2', limit: 'no test is deleted or skipped', answer: both.L2 }]);
  assert.deepEqual(d.spent, { hours: 3, tokens: 1200 });
  assert.equal(S.tickets.get('T1').state, 'claimed_done'); // the check is still someone else's
  ok(go(B, { kind: 'check_result', ticket: 'T1', pass: true, method: 'read', evidence: 'read both answers against the diff' }));
  assert.equal(S.tickets.get('T1').state, 'checked_done');
  const R = replay(JSON.parse(JSON.stringify(log)));
  assert.deepEqual(R.tickets.get('T1'), S.tickets.get('T1'));
});

test('goal: only the lead, the router or the human sets it, never one who worked the ticket, and not while it waits on its check', () => {
  const { S, go } = world({ lead: 'lee' });
  no(go(A, { kind: 'open', title: 'mine', project: 'alpha', goal: GOAL }), 'role'); // a seat does not set its own bar
  const open = (goal) => go(F, { kind: 'open', title: 'x', project: 'alpha', goal });
  for (const bad of [{ ...GOAL, limits: [] }, { ...GOAL, limits: Array.from({ length: 9 }, (_, i) => 'limit ' + i) }, { ...GOAL, limits: ['x'.repeat(301)] },
    { ...GOAL, limits: ['same', 'same '] }, { ...GOAL, budget: undefined }, { ...GOAL, budget: { hours: 0 } }, { ...GOAL, budget: { hours: 2, tokens: 1.5 } },
    { ...GOAL, text: '' }, { ...GOAL, extra: 1 }, { ...GOAL, out: 'x'.repeat(601) }, 'finish it', [GOAL]]) no(open(bad), 'bad_request');
  ok(go(F, { kind: 'open', title: 'one', project: 'alpha', worker: 'ann', check: { kind: 'review' }, reviewer: 'bob', goal: GOAL }));
  ok(go(F, { kind: 'open', title: 'two', project: 'alpha' }));
  ok(go(L, { kind: 'set', ticket: 'T2', fields: { goal: { ...GOAL, out: undefined, budget: { hours: 1 } } } }));
  assert.equal(S.tickets.get('T2').goalBy, 'lee'); assert.equal(S.tickets.get('T2').goal.out, ''); assert.deepEqual(S.tickets.get('T2').goal.budget, { hours: 1 });
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  no(go(A, { kind: 'set', ticket: 'T1', fields: { goal: null } }), 'role'); // the worker cannot lower its own bar
  ok(go(L, { kind: 'set', ticket: 'T1', fields: { goal: { ...GOAL, limits: [...GOAL.limits, 'the record replays'] } } }));
  ok(go(F, { kind: 'open', title: 'three', project: 'alpha', worker: 'fore', check: { kind: 'review' } }));
  ok(go(F, { kind: 'claim', ticket: 'T3' }));
  no(go(F, { kind: 'set', ticket: 'T3', fields: { goal: GOAL } }), 'own_work');
  ok(go(A, { kind: 'done', ticket: 'T1', answers: { L1: 'a', L2: 'b', L3: 'c' }, spent: { hours: 1 } }));
  no(go(L, { kind: 'set', ticket: 'T1', fields: { goal: GOAL } }), 'wrong_state');
  no(go(H, { kind: 'set', ticket: 'T1', fields: { goal: null } }), 'wrong_state');
  ok(go(B, { kind: 'check_result', ticket: 'T1', pass: false, evidence: 'L3 is not shown' }));
  // a goal read back from a ticket ({name, text} limits) sets again as it was
  ok(go(L, { kind: 'set', ticket: 'T1', fields: { goal: S.tickets.get('T1').goal } }));
  assert.deepEqual(S.tickets.get('T1').goal.limits.map((l) => l.name), ['L1', 'L2', 'L3']);
  // the answers given last time keep the words they were given against
  assert.equal(S.tickets.get('T1').doneNote.answers[2].limit, 'the record replays');
  // answers and spent on a ticket with no goal answer nothing, and are refused rather than lost
  ok(go(F, { kind: 'open', title: 'four', project: 'alpha', worker: 'ann', check: { kind: 'review' }, reviewer: 'bob' }));
  ok(go(A, { kind: 'claim', ticket: 'T4' }));
  const r = go(A, { kind: 'done', ticket: 'T4', answers: { L1: 'a' } });
  no(r, 'bad_request'); assert.match(r.message, /T4 has no goal/);
  no(go(A, { kind: 'done', ticket: 'T4', spent: { hours: 1 } }), 'bad_request');
  ok(go(A, { kind: 'done', ticket: 'T4', evidence: 'done' }));
});

test("a goal ticket never closes on its worker's word, even under his nothing-to-judge check", () => {
  const run = (goal) => {
    const { S, go } = world();
    ok(go(H, { kind: 'open', title: 'x', project: 'alpha', worker: 'ann', check: { kind: 'human', mode: 'ack' }, ...(goal ? { goal } : {}) }));
    ok(go(A, { kind: 'claim', ticket: 'T1' }));
    const r = ok(go(A, { kind: 'done', ticket: 'T1', evidence: 'did it', ...(goal ? { answers: { L1: 'held', L2: 'held' }, spent: { hours: 1 } } : {}) }));
    return [S.tickets.get('T1').state, r.events.length];
  };
  assert.deepEqual(run(null), ['checked_done', 2]); // the same ticket without a goal closes on her word
  assert.deepEqual(run(GOAL), ['claimed_done', 1]); // with one it waits for his look
});

test('goal: nobody works against a goal they set or can change; his goal is his; a person reads the answers (the fresh read of T144)', () => {
  const { S, go } = world({ lead: 'lee' });
  // the bar is never set by the one held to it, whatever role it also holds
  no(go(F, { kind: 'open', title: 'x', project: 'alpha', worker: 'fore', goal: GOAL }), 'own_goal');
  ok(go(F, { kind: 'open', title: 'one', project: 'alpha', worker: 'lee', check: { kind: 'review' }, reviewer: 'bob', goal: GOAL }));
  no(go(L, { kind: 'set', ticket: 'T1', fields: { goal: null } }), 'own_goal'); // the lead who is its worker cannot take its goal off
  no(go(L, { kind: 'set', ticket: 'T1', fields: { goal: { ...GOAL, limits: ['an easier one'] } } }), 'own_goal');
  ok(go(F, { kind: 'open', title: 'two', project: 'alpha', check: { kind: 'review' } }));
  ok(go(L, { kind: 'set', ticket: 'T2', fields: { goal: GOAL } }));
  no(go(L, { kind: 'claim', ticket: 'T2' }), 'own_goal'); // set it, then work it: no
  no(go(F, { kind: 'reassign', ticket: 'T2', to: 'lee' }), 'own_goal');
  no(go(F, { kind: 'set', ticket: 'T2', fields: { worker: 'lee' } }), 'own_goal');
  ok(go(F, { kind: 'set', ticket: 'T2', fields: { worker: 'ann' } }));
  // a goal he set is changed only by him, so his nothing-to-judge ticket cannot be made to close on its worker's word
  ok(go(H, { kind: 'open', title: 'his', project: 'alpha', worker: 'ann', check: { kind: 'human', mode: 'ack' }, goal: GOAL }));
  no(go(L, { kind: 'set', ticket: 'T3', fields: { goal: null } }), 'role');
  no(go(F, { kind: 'set', ticket: 'T3', fields: { goal: GOAL } }), 'role');
  ok(go(H, { kind: 'set', ticket: 'T3', fields: { goal: { ...GOAL, budget: { hours: 9 } } } }));
  // a check that reads nothing (a push, a CI run) or that the worker picked never stands on a goal ticket
  const commit = { kind: 'commit', repo: 'o/r', branch: 'main', commit: 'abcdef1' };
  no(go(F, { kind: 'open', title: 'x', project: 'alpha', check: commit, goal: GOAL }), 'bad_request');
  no(go(F, { kind: 'open', title: 'x', project: 'alpha', check: { kind: 'ci', repo: 'o/r', workflow: 'test', commit: 'abcdef1' }, goal: GOAL }), 'bad_request');
  ok(go(F, { kind: 'open', title: 'three', project: 'alpha', worker: 'ann', goal: GOAL })); // T4: a goal and no check yet
  ok(go(A, { kind: 'claim', ticket: 'T4' }));
  const own = go(A, { kind: 'set', ticket: 'T4', fields: { check: commit } });
  no(own, 'bad_request'); assert.match(own.message, /someone who reads its answers/);
  no(go(F, { kind: 'set', ticket: 'T4', fields: { check: commit } }), 'bad_request');
  ok(go(F, { kind: 'open', title: 'four', project: 'alpha', check: commit })); // T5
  const r = go(F, { kind: 'set', ticket: 'T5', fields: { goal: GOAL } });
  no(r, 'bad_request'); assert.match(r.message, /T5's check is commit, so set that with it/);
  ok(go(F, { kind: 'set', ticket: 'T5', fields: { goal: GOAL, check: { kind: 'review' } } }));
  // a budget holds hours and tokens only, as a goal and a spend do
  no(go(F, { kind: 'set', ticket: 'T5', fields: { goal: { ...GOAL, budget: { hours: 1, minutes: 30 } } } }), 'bad_request');
});

test('goal: whoever takes a goal off does not work the ticket until someone else sets one, by any road (T157)', () => {
  const { S, go } = world({ lead: 'lee' });
  // the router sets a goal; the lead lifts it, which it may, since it is not working the ticket
  ok(go(F, { kind: 'open', title: 'one', project: 'alpha', check: { kind: 'review' }, reviewer: 'bob', goal: GOAL }));
  ok(go(L, { kind: 'set', ticket: 'T1', fields: { goal: null } }));
  assert.deepEqual(S.tickets.get('T1').goalLiftedBy, ['lee']);
  // then every road to working it is shut: claiming it, being handed it, being named its worker, even by him
  no(go(L, { kind: 'claim', ticket: 'T1' }), 'own_goal');
  no(go(F, { kind: 'reassign', ticket: 'T1', to: 'lee' }), 'own_goal');
  no(go(F, { kind: 'set', ticket: 'T1', fields: { worker: 'lee' } }), 'own_goal');
  no(go(H, { kind: 'reassign', ticket: 'T1', to: 'lee' }), 'own_goal');
  // until someone else sets a goal, which holds the lead to it like any worker, as with the setter
  ok(go(F, { kind: 'set', ticket: 'T1', fields: { goal: GOAL } }));
  assert.equal(S.tickets.get('T1').goalLiftedBy, undefined);
  ok(go(F, { kind: 'set', ticket: 'T1', fields: { goal: { ...GOAL, budget: { hours: 9 } } } })); // changing a goal is not taking it off
  assert.equal(S.tickets.get('T1').goalLiftedBy, undefined);
  ok(go(L, { kind: 'claim', ticket: 'T1' }));
  // lifting a goal on work already under way, then being handed it
  ok(go(F, { kind: 'open', title: 'two', project: 'alpha', worker: 'ann', check: { kind: 'review' }, reviewer: 'bob', goal: GOAL }));
  ok(go(A, { kind: 'claim', ticket: 'T2' }));
  ok(go(L, { kind: 'set', ticket: 'T2', fields: { goal: null } }));
  no(go(F, { kind: 'reassign', ticket: 'T2', to: 'lee' }), 'own_goal');
  // the router is held the same way
  ok(go(F, { kind: 'open', title: 'two b', project: 'alpha', check: { kind: 'review' }, goal: GOAL })); // no reviewer, so only the goal bars it
  ok(go(L, { kind: 'set', ticket: 'T3', fields: { goal: GOAL } })); // the lead's goal now, so the router may lift it
  ok(go(F, { kind: 'set', ticket: 'T3', fields: { goal: null } }));
  no(go(F, { kind: 'claim', ticket: 'T3' }), 'own_goal');
  // the setter who lifts its own goal is barred as it was while the goal stood
  ok(go(L, { kind: 'open', title: 'three', project: 'alpha', check: { kind: 'review' }, goal: GOAL })); // no reviewer, so only the goal bars it
  ok(go(L, { kind: 'set', ticket: 'T4', fields: { goal: null } }));
  no(go(L, { kind: 'claim', ticket: 'T4' }), 'own_goal');
  // he never works a ticket, so his lifting bars nobody and records nothing
  ok(go(H, { kind: 'open', title: 'his', project: 'alpha', check: { kind: 'review' }, reviewer: 'bob', goal: GOAL }));
  ok(go(H, { kind: 'set', ticket: 'T5', fields: { goal: null } }));
  assert.equal(S.tickets.get('T5').goalLiftedBy, undefined);
  ok(go(A, { kind: 'claim', ticket: 'T5' }));
  // clearing a goal that was never there takes nothing off, and bars nobody
  ok(go(F, { kind: 'open', title: 'five', project: 'alpha', check: { kind: 'review' } }));
  ok(go(L, { kind: 'set', ticket: 'T6', fields: { goal: null } }));
  assert.equal(S.tickets.get('T6').goalLiftedBy, undefined);
  ok(go(L, { kind: 'claim', ticket: 'T6' }));
  // "someone else" is someone who did not take it off: the lifter setting its own goal, and another lifting that, frees nobody
  ok(go(F, { kind: 'open', title: 'six', project: 'alpha', check: { kind: 'review' }, goal: GOAL }));
  ok(go(L, { kind: 'set', ticket: 'T7', fields: { goal: null } }));
  ok(go(L, { kind: 'set', ticket: 'T7', fields: { goal: GOAL } }));
  assert.deepEqual(S.tickets.get('T7').goalLiftedBy, ['lee']);
  ok(go(L, { kind: 'set', ticket: 'T7', fields: { goal: null } })); // twice is still once
  ok(go(L, { kind: 'set', ticket: 'T7', fields: { goal: GOAL } }));
  assert.deepEqual(S.tickets.get('T7').goalLiftedBy, ['lee']);
  ok(go(F, { kind: 'set', ticket: 'T7', fields: { goal: null } }));
  assert.deepEqual(S.tickets.get('T7').goalLiftedBy, ['lee', 'fore']);
  no(go(L, { kind: 'claim', ticket: 'T7' }), 'own_goal');
  no(go(F, { kind: 'claim', ticket: 'T7' }), 'own_goal');
  ok(go(H, { kind: 'set', ticket: 'T7', fields: { goal: GOAL } })); // he is someone else
  assert.equal(S.tickets.get('T7').goalLiftedBy, undefined);
  ok(go(L, { kind: 'claim', ticket: 'T7' }));
});

test('goal: a limit keeps its name when the goal changes, a new one gets a new name, and a name is never given to other words', () => {
  const { S, go } = world();
  ok(go(F, { kind: 'open', title: 'x', project: 'alpha', worker: 'ann', check: { kind: 'review' }, reviewer: 'bob', goal: { ...GOAL, limits: ['a', 'b'] } }));
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  ok(go(F, { kind: 'set', ticket: 'T1', fields: { goal: { ...GOAL, limits: ['b', 'c'] } } }));
  assert.deepEqual(S.tickets.get('T1').goal.limits, [{ name: 'L2', text: 'b' }, { name: 'L3', text: 'c' }]);
  // a done written against the goal as it stood, with the board filling in the seq, cannot pair L1's answer with c
  const stale = go(A, { kind: 'done', ticket: 'T1', answers: { L1: 'a held', L2: 'b held' }, spent: { hours: 1 } });
  no(stale, 'bad_request'); assert.match(stale.message, /no limit L1; its limits are L2, L3/);
  ok(go(F, { kind: 'set', ticket: 'T1', fields: { goal: null } }));
  ok(go(F, { kind: 'set', ticket: 'T1', fields: { goal: { ...GOAL, limits: ['d'] } } }));
  assert.deepEqual(S.tickets.get('T1').goal.limits, [{ name: 'L4', text: 'd' }]); // taking a goal off does not hand its names out again
  ok(go(A, { kind: 'done', ticket: 'T1', answers: { L4: 'd held' }, spent: { hours: -0, tokens: -0 } }));
  assert.ok(Object.is(S.tickets.get('T1').doneNote.spent.hours, 0) && Object.is(S.tickets.get('T1').doneNote.spent.tokens, 0));
  ok(go(B, { kind: 'check_result', ticket: 'T1', pass: true, method: 'ran', evidence: 'd held' }));
  // once it is closed its goal is the record of what it was held to
  no(go(F, { kind: 'set', ticket: 'T1', fields: { goal: null } }), 'wrong_state');
  no(go(H, { kind: 'set', ticket: 'T1', fields: { goal: { ...GOAL, budget: { hours: 99 } } } }), 'wrong_state');
  ok(go(H, { kind: 'reopen', ticket: 'T1', note: 'not right' }));
  ok(go(F, { kind: 'set', ticket: 'T1', fields: { goal: { ...GOAL, limits: ['d', 'e'] } } }));
  assert.deepEqual(S.tickets.get('T1').goal.limits.map((l) => l.name), ['L4', 'L5']);
});
