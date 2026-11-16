import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newStore, submit, decide, replay, isStale, apply, deadBlockers } from '../src/state.mjs';

const H = { name: 'boss', role: 'human' };
const F = { name: 'lead', role: 'foreman' };
const A = { name: 'ann', role: 'seat' };
const B = { name: 'bob', role: 'seat' };
const C = { name: 'cat', role: 'seat' };
const SVC = { name: 'board', role: 'service' };
const MIN = 60 * 1000;
const T0 = 1_000_000_000_000;
const ASK = { what: 'ship it?', options: ['yes', 'no'], recommend: 'yes', against: 'it is Friday' };

/* a store with one ticket; go() fills in seq and lease the way the server does, unless the test gives them */
function setup(check = { kind: 'review' }, extra = {}, ctx = { hasForeman: true }) {
  const S = newStore();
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
  const o = go(F, { kind: 'open', title: 'fix the thing', why: 'he said so', check, reviewer: 'bob', ...extra });
  assert.ok(o.ok, o.message);
  return { S, go, log, t: () => S.tickets.get('T1') };
}
const ok = (r) => { assert.ok(r.ok, r.message); return r; };
const no = (r, code) => { assert.equal(r.ok, false, 'expected a refusal'); if (code) assert.equal(r.code, code, r.message); };

test('open: the foreman or the human opens for anyone; a check must be well formed', () => {
  const S = newStore();
  no(submit(S, F, { kind: 'open', title: 'x', check: { kind: 'shell', cmd: 'rm -rf /' } }, T0), 'bad_request');
  no(submit(S, F, { kind: 'open', title: 'x', check: { kind: 'commit', repo: 'r' } }, T0), 'bad_request');
  no(submit(S, F, { kind: 'open', title: 'x', check: { kind: 'commit', repo: '../..', branch: 'main', commit: 'abc1234' } }, T0), 'bad_request');
  no(submit(S, F, { kind: 'open', title: 'x', check: { kind: 'commit', repo: 'o/r', branch: 'a..b', commit: 'abc1234' } }, T0), 'bad_request');
  no(submit(S, F, { kind: 'open', title: 'x', check: { kind: 'review' }, reviewer: 'ann', worker: 'ann' }, T0), 'reviewer_is_worker');
  no(submit(S, F, { kind: 'open', title: 'x', worker: 'board' }, T0), 'bad_request'); // a reserved name
  no(submit(S, SVC, { kind: 'open', title: 'x' }, T0), 'role');
  ok(submit(S, H, { kind: 'open', title: 'x', check: { kind: 'commit', repo: 'o/r.js', branch: 'release/1.x', commit: 'abc1234' } }, T0));
  assert.equal(S.tickets.get('T1').state, 'queued');
  assert.deepEqual(Object.keys(S.tickets.get('T1').check), ['kind', 'repo', 'branch', 'commit']); // rebuilt, nothing extra kept
});

test('open: a seat opens only for itself, with a check the board verifies or none', () => {
  const S = newStore();
  no(submit(S, A, { kind: 'open', title: 'x', worker: 'bob' }, T0), 'role');
  no(submit(S, A, { kind: 'open', title: 'x', reviewer: 'bob' }, T0), 'role');
  no(submit(S, A, { kind: 'open', title: 'x', check: { kind: 'review' } }, T0), 'role');
  no(submit(S, A, { kind: 'open', title: 'x', check: { kind: 'human' } }, T0), 'role');
  ok(submit(S, A, { kind: 'open', title: 'my own', check: { kind: 'commit', repo: 'o/r', branch: 'main', commit: 'abc1234' } }, T0));
  const t = S.tickets.get('T1');
  assert.equal(t.worker, 'ann'); assert.equal(t.owner, 'ann'); assert.equal(t.selfOpened, true);
});

test('nothing a caller sends can sit in the log as a trap: every field is a short, well-formed string', () => {
  const { go, t } = setup();
  let deep = 'x'; for (let i = 0; i < 3000; i++) deep = [deep];
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  for (const bad of [deep, { toString: 0 }, 5, null, 'x'.repeat(201), '\ud800', '']) {
    no(go(A, { kind: 'request_approval', ticket: 'T1', ...ASK, what: bad }), 'bad_request');
  }
  no(go(A, { kind: 'request_approval', ticket: 'T1', ...ASK, options: ['yes', deep] }), 'bad_request');
  no(go(A, { kind: 'request_approval', ticket: 'T1', ...ASK, options: ['a', 'b', 'c', 'd', 'e'] }), 'bad_request');
  no(go(A, { kind: 'request_approval', ticket: 'T1', ...ASK, options: ['yes', 'yes'] }), 'bad_request');
  no(go(A, { kind: 'request_approval', ticket: 'T1', ...ASK, recommend: 'maybe' }), 'bad_request');
  no(go(A, { kind: 'request_approval', ticket: 'T1', ...ASK, why: 'y'.repeat(601) }), 'bad_request');
  no(go(A, { kind: 'request_approval', ticket: 'T1', ...ASK, expiresAt: Infinity }), 'bad_request');
  no(go(A, { kind: 'request_approval', ticket: 'T1', ...ASK, expiresAt: 1 }), 'bad_request'); // already past
  no(go(A, { kind: 'request_approval', ticket: 'T1', ...ASK, expiresAt: T0 + MIN }), 'bad_request'); // under five minutes
  no(go(A, { kind: 'note', ticket: 'T1', text: deep }), 'bad_request');
  no(go(A, { kind: 'note', ticket: 'T1', text: '' }), 'bad_request');
  no(go(A, { kind: 'link', ticket: 'T1', url: 'javascript:alert(1)' }), 'bad_request');
  no(go(A, { kind: 'done', ticket: 'T1', evidence: { a: 1 } }), 'bad_request');
  no(go(F, { kind: 'set', ticket: 'T1', fields: { project: 5 } }), 'bad_request');
  no(go(F, { kind: 'set', ticket: 'T1', fields: { project: 'ok\udc00' } }), 'bad_request');
  no(go(F, { kind: 'set', ticket: 'T1', fields: { state: 'checked_done' } }), 'bad_request');
  no(go(F, { kind: 'set', ticket: 'T1', fields: { labels: [1] } }), 'bad_request');
  no(go(F, { kind: 'set', ticket: 'T1', fields: [] }), 'bad_request');
  no(submit(newStore(), F, { kind: 'open', title: 7 }, T0), 'bad_request');
  no(submit(newStore(), F, 'open', T0), 'bad_request');
  no(submit(newStore(), F, { kind: 'open', title: 'x' }, NaN), 'bad_request');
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
  const r1 = decide(S, A, { kind: 'claim', ticket: 'T1', seq: 1 }, T0);
  const r2 = decide(S, B, { kind: 'claim', ticket: 'T1', seq: 1 }, T0);
  ok(r1); ok(r2);
  for (const e of r1.events) apply(S, e);
  no(decide(S, B, { kind: 'claim', ticket: 'T1', seq: 1 }, T0), 'stale_seq');
  no(decide(S, B, { kind: 'claim', ticket: 'T1', seq: 2 }, T0), 'not_claimable');
});

test('a seat may not claim a ticket assigned to another, nor the ticket it reviews', () => {
  const { go } = setup({ kind: 'review' }, { worker: 'ann', reviewer: 'bob' });
  no(go(C, { kind: 'claim', ticket: 'T1' }), 'assigned');
  const r = setup({ kind: 'review' }, { reviewer: 'bob' });
  no(r.go(B, { kind: 'claim', ticket: 'T1' }), 'reviewer_is_worker');
});

test('lease: a heartbeat renews it; when it runs out the ticket is stale, and only reassigning moves it', () => {
  const { go, t } = setup({ kind: 'review' }, { reviewer: 'cat' });
  ok(go(A, { kind: 'claim', ticket: 'T1' }, T0));
  const n1 = t().lease.n;
  ok(go(A, { kind: 'heartbeat', ticket: 'T1' }, T0 + 30 * MIN));
  assert.equal(isStale(t(), T0 + 89 * MIN), false);
  assert.equal(isStale(t(), T0 + 90 * MIN), true);
  no(go(A, { kind: 'heartbeat', ticket: 'T1', lease: n1 + 5 }), 'fenced');
  no(go(B, { kind: 'reassign', ticket: 'T1', to: 'bob' }), 'role');
  no(go(F, { kind: 'reassign', ticket: 'T1', to: 'cat' }), 'reviewer_is_worker');
  ok(go(F, { kind: 'reassign', ticket: 'T1', to: 'bob' }, T0 + 91 * MIN));
  assert.equal(t().state, 'queued'); assert.equal(t().worker, 'bob');
  no(go(A, { kind: 'heartbeat', ticket: 'T1' }, T0 + 92 * MIN), 'not_holder'); // the old worker is out
  no(go(A, { kind: 'note', ticket: 'T1', text: 'still here' }, T0 + 92 * MIN), 'role');
  no(go(A, { kind: 'claim', ticket: 'T1' }, T0 + 92 * MIN), 'assigned');
  ok(go(B, { kind: 'claim', ticket: 'T1' }, T0 + 92 * MIN));
  assert.ok(t().lease.n > n1);
  ok(go(B, { kind: 'heartbeat', ticket: 'T1' }, T0 + 93 * MIN)); // the new worker is not fenced
  ok(go(B, { kind: 'note', ticket: 'T1', text: 'picked up' }, T0 + 94 * MIN));
  assert.deepEqual(t().workedBy, ['ann', 'bob']);
  no(go(F, { kind: 'set', ticket: 'T1', fields: { reviewer: 'ann' } }), 'reviewer_is_worker'); // ann worked it once: never its reviewer
});

test('set cannot move work that has started; that is what reassign is for', () => {
  const { go } = setup({ kind: 'review' }, { reviewer: 'cat' });
  ok(go(F, { kind: 'set', ticket: 'T1', fields: { worker: 'bob' } })); // queued: fine
  ok(go(B, { kind: 'claim', ticket: 'T1' }));
  no(go(F, { kind: 'set', ticket: 'T1', fields: { worker: 'ann' } }), 'wrong_state');
});

test('asks: a seat\'s ask goes to the foreman first; he answers, decides under a grant, or promotes it', () => {
  const { go, t } = setup();
  ok(go(H, { kind: 'grant_create', kindName: 'releases', scope: 'green-gate releases' }));
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'may I rename the file?', options: ['yes', 'no'] }));
  assert.equal(t().state, 'needs_foreman');
  assert.equal(isStale(t(), T0 + 1000 * MIN), false); // waiting is never stale
  no(go(A, { kind: 'answer', ticket: 'T1', note: 'sure' }), 'role');
  no(go(A, { kind: 'promote', ticket: 'T1', recommend: 'yes', against: 'x' }), 'role');
  no(go(F, { kind: 'answer', ticket: 'T1', note: '' }), 'bad_request');
  ok(go(F, { kind: 'answer', ticket: 'T1', note: 'yours to do: it is inside your ticket' }));
  assert.equal(t().state, 'claimed');
  assert.equal(t().decisions[0].answered, true);
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'publish under his name?', options: ['yes', 'no'] }));
  no(go(F, { kind: 'promote', ticket: 'T1' }), 'bad_request'); // no recommendation
  no(go(F, { kind: 'promote', ticket: 'T1', recommend: 'yes' }), 'bad_request'); // no case against
  no(go(F, { kind: 'promote', ticket: 'T1', recommend: 'perhaps', against: 'x' }), 'bad_request');
  no(go(SVC, { kind: 'promote', ticket: 'T1' }, T0 + 60 * MIN), 'not_due');
  ok(go(F, { kind: 'promote', ticket: 'T1', recommend: 'yes', against: 'it cannot be unpublished' }));
  assert.equal(t().state, 'needs_human');
  assert.equal(t().approval.against, 'it cannot be unpublished');
  ok(go(H, { kind: 'decide_approval', ticket: 'T1', approval: 'A2', choice: 'yes', note: 'go' }));
  assert.equal(t().state, 'claimed');
});

test('an ask the foreman leaves untriaged reaches the human by itself after four hours', () => {
  const { go, t } = setup();
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'ok?', options: ['y', 'n'] }));
  no(go(SVC, { kind: 'promote', ticket: 'T1' }, T0 + 239 * MIN), 'not_due');
  ok(go(SVC, { kind: 'promote', ticket: 'T1' }, T0 + 240 * MIN));
  assert.equal(t().state, 'needs_human'); assert.equal(t().approval.auto, true);
});

test('with no foreman, or from the foreman, an ask goes straight to the human and must carry both sides', () => {
  const { go, t } = setup({ kind: 'review' }, {}, { hasForeman: false });
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  no(go(A, { kind: 'request_approval', ticket: 'T1', what: 'ok?', options: ['y', 'n'] }), 'bad_request');
  no(go(A, { kind: 'request_approval', ticket: 'T1', what: 'ok?', options: ['y', 'n'], recommend: 'y' }), 'bad_request');
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'ok?', options: ['y', 'n'], recommend: 'y', against: 'it costs a day' }));
  assert.equal(t().state, 'needs_human');
  const r = setup();
  ok(r.go(A, { kind: 'claim', ticket: 'T1' }));
  ok(r.go(F, { kind: 'request_approval', ticket: 'T1', ...ASK }));
  assert.equal(r.t().state, 'needs_human');
});

test('approvals: only the human decides; a seat, the board and an ungranted foreman cannot', () => {
  const { go, t } = setup();
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  ok(go(F, { kind: 'request_approval', ticket: 'T1', ...ASK }));
  for (const who of [A, B, SVC]) no(go(who, { kind: 'decide_approval', ticket: 'T1', approval: 'A1', choice: 'yes' }), 'role');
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
  ok(go(H, { kind: 'grant_end', grant: 'G1' }));
  assert.equal(S.grants.get('G1').ended, true);
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'release?', options: ['yes', 'no'], grantKind: 'releases' }));
  no(go(F, { kind: 'decide_approval', ticket: 'T1', approval: 'A3', choice: 'yes', grant: 'G1' }), 'no_grant');
});

test('an expired ask blocks the ticket; silence is never leave to go on', () => {
  const { go, t } = setup();
  ok(go(A, { kind: 'claim', ticket: 'T1' }, T0));
  ok(go(F, { kind: 'request_approval', ticket: 'T1', ...ASK, expiresAt: T0 + 10 * MIN }, T0));
  no(go(SVC, { kind: 'approval_expire', ticket: 'T1' }, T0 + 5 * MIN), 'not_expired');
  no(go(F, { kind: 'approval_expire', ticket: 'T1' }, T0 + 11 * MIN), 'role');
  ok(go(SVC, { kind: 'approval_expire', ticket: 'T1' }, T0 + 11 * MIN));
  assert.equal(t().state, 'blocked');
  assert.match(t().blocked, /expired with no decision/);
  no(go(A, { kind: 'done', ticket: 'T1' }, T0 + 12 * MIN), 'not_holder'); // it cannot just carry on
  assert.equal(isStale(t(), T0 + 5000 * MIN), false);
});

test('done needs a check; no one who worked a ticket reports its check, sets its check, or reviews it', () => {
  const { go, t } = setup(null, { reviewer: null });
  ok(go(F, { kind: 'claim', ticket: 'T1' })); // the foreman works this one itself
  no(go(F, { kind: 'done', ticket: 'T1' }), 'no_check');
  no(go(F, { kind: 'set', ticket: 'T1', fields: { check: { kind: 'review' }, reviewer: 'bob' } }), 'own_work');
  ok(go(H, { kind: 'set', ticket: 'T1', fields: { check: { kind: 'review' }, reviewer: 'bob' } }));
  ok(go(F, { kind: 'done', ticket: 'T1' }));
  assert.equal(t().state, 'claimed_done');
  no(go(F, { kind: 'check_result', ticket: 'T1', pass: true, evidence: 'looks fine' }), 'own_work');
  // the swap: hand the ticket away, then become its reviewer
  no(go(F, { kind: 'set', ticket: 'T1', fields: { reviewer: 'lead' } }), 'own_work');
  no(go(H, { kind: 'set', ticket: 'T1', fields: { reviewer: 'lead' } }), 'reviewer_is_worker'); // even the human cannot make a worker the reviewer
  const other = { name: 'lead2', role: 'foreman' };
  no(go(other, { kind: 'set', ticket: 'T1', fields: { reviewer: 'lead' } }), 'reviewer_is_worker');
  ok(go(B, { kind: 'check_result', ticket: 'T1', pass: true, evidence: 'ran it: green' }));
  assert.equal(t().state, 'checked_done');
});

test('only the human takes a ticket out of his own hands', () => {
  const { go } = setup({ kind: 'human' }, { reviewer: null });
  no(go(F, { kind: 'set', ticket: 'T1', fields: { check: { kind: 'review' }, reviewer: 'bob' } }), 'role');
  ok(go(H, { kind: 'set', ticket: 'T1', fields: { check: { kind: 'review' }, reviewer: 'bob' } }));
});

test('a review is reported only by the assigned reviewer, with what it saw; a fail sends it back', () => {
  const { go, t } = setup({ kind: 'review' }, { reviewer: 'bob' });
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  ok(go(A, { kind: 'done', ticket: 'T1', evidence: 'commit abc', skipped: 'the slow test' }));
  for (const who of [C, F, SVC, H]) no(go(who, { kind: 'check_result', ticket: 'T1', pass: true, evidence: 'x' }), 'role');
  no(go(A, { kind: 'check_result', ticket: 'T1', pass: true, evidence: 'x' }), 'own_work');
  no(go(B, { kind: 'check_result', ticket: 'T1', pass: true }), 'bad_request'); // a review says what it saw
  no(go(B, { kind: 'check_result', ticket: 'T1', pass: 'yes', evidence: 'x' }), 'bad_request');
  ok(go(B, { kind: 'check_result', ticket: 'T1', pass: false, evidence: 'test 4 fails' }));
  assert.equal(t().state, 'claimed'); assert.equal(t().lastCheck.pass, false);
  ok(go(A, { kind: 'done', ticket: 'T1' }));
  ok(go(B, { kind: 'check_result', ticket: 'T1', pass: true, evidence: 'all green' }));
  assert.equal(t().state, 'checked_done'); assert.equal(t().closedHow, 'peer');
});

test('commit and ci checks are reported only by the board; a human check only by the human', () => {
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
  }
});

test('the human can reopen anything closed and overturn a call; nobody else can', () => {
  const { go, t } = setup({ kind: 'review' }, { reviewer: 'bob' });
  ok(go(H, { kind: 'grant_create', kindName: 'releases', scope: 'x' }));
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  ok(go(A, { kind: 'request_approval', ticket: 'T1', what: 'tag 1.0?', options: ['yes', 'no'], grantKind: 'releases' }));
  ok(go(F, { kind: 'decide_approval', ticket: 'T1', approval: 'A1', choice: 'yes', grant: 'G1', note: 'gates green' }));
  assert.equal(t().decisions[0].what, 'tag 1.0?');
  no(go(F, { kind: 'overturn', ticket: 'T1', approval: 'A1' }), 'role');
  no(go(H, { kind: 'overturn', ticket: 'T1', approval: 'A9' }), 'no_decision');
  ok(go(H, { kind: 'overturn', ticket: 'T1', approval: 'A1', note: 'not yet' }));
  no(go(H, { kind: 'overturn', ticket: 'T1', approval: 'A1' }), 'already');
  ok(go(A, { kind: 'done', ticket: 'T1' }));
  ok(go(B, { kind: 'check_result', ticket: 'T1', pass: true, evidence: 'ok' }));
  no(go(F, { kind: 'reopen', ticket: 'T1' }), 'role');
  no(go(F, { kind: 'cancel', ticket: 'T1', reason: 'x' }), 'closed');
  ok(go(H, { kind: 'reopen', ticket: 'T1', note: 'it is not right on my phone' }));
  assert.equal(t().state, 'queued'); assert.equal(t().worker, 'ann'); assert.equal(t().closedHow, null);
  no(go(H, { kind: 'reopen', ticket: 'T1' }), 'wrong_state');
});

test('block and unblock; fail and cancel are the foreman\'s or the human\'s and say why', () => {
  const { go, t } = setup();
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  no(go(A, { kind: 'block', ticket: 'T1' }), 'bad_request');
  ok(go(A, { kind: 'block', ticket: 'T1', reason: 'waiting on CI' }));
  assert.equal(t().state, 'blocked'); assert.equal(isStale(t(), T0 + 999 * MIN), false);
  ok(go(A, { kind: 'unblock', ticket: 'T1' }));
  assert.equal(t().state, 'claimed'); assert.ok(Number.isFinite(t().lease.expires));
  no(go(A, { kind: 'cancel', ticket: 'T1', reason: 'x' }), 'role');
  no(go(F, { kind: 'cancel', ticket: 'T1' }), 'bad_request');
  ok(go(F, { kind: 'cancel', ticket: 'T1', reason: 'not needed' }));
  assert.equal(t().state, 'canceled'); assert.equal(t().closedWhy, 'not needed');
  no(go(H, { kind: 'fail', ticket: 'T1', reason: 'x' }), 'closed');
});

test('blockers: a ticket waits until each is checked; a dead blocker is reported, not hidden', () => {
  const { go, S } = setup({ kind: 'review' }, { reviewer: 'cat' });
  no(go(F, { kind: 'open', title: 'second', blockedBy: ['T9'] }), 'bad_request');
  ok(go(F, { kind: 'open', title: 'second', blockedBy: ['T1'], check: { kind: 'human' } }));
  no(go(F, { kind: 'set', ticket: 'T2', fields: { blockedBy: ['T2'] } }), 'bad_request');
  no(go(B, { kind: 'claim', ticket: 'T2' }), 'blocked_by');
  ok(go(A, { kind: 'claim', ticket: 'T1' }));
  ok(go(A, { kind: 'done', ticket: 'T1' }));
  no(go(B, { kind: 'claim', ticket: 'T2' }), 'blocked_by');
  ok(go(C, { kind: 'check_result', ticket: 'T1', pass: true, evidence: 'ok' }));
  ok(go(B, { kind: 'claim', ticket: 'T2' }));
  ok(go(F, { kind: 'open', title: 'third', blockedBy: ['T2'] }));
  ok(go(F, { kind: 'cancel', ticket: 'T2', reason: 'dropped' }));
  assert.deepEqual(deadBlockers(S, S.tickets.get('T3')), ['T2']);
});

test('only the worker, reviewer, foreman or human writes notes; a worker note renews the lease', () => {
  const { go, t } = setup();
  ok(go(A, { kind: 'claim', ticket: 'T1' }, T0));
  no(go(C, { kind: 'note', ticket: 'T1', text: 'hi' }), 'role');
  const before = t().lease.expires;
  ok(go(A, { kind: 'note', ticket: 'T1', text: 'progress' }, T0 + 10 * MIN));
  assert.ok(t().lease.expires > before);
  ok(go(B, { kind: 'note', ticket: 'T1', text: 'reviewer here' }, T0 + 11 * MIN));
  ok(go(A, { kind: 'link', ticket: 'T1', url: 'https://example.com/pr/1', label: 'the PR' }, T0 + 12 * MIN));
});

test('replay rebuilds the same store from the log, whatever the lease setting of the machine that replays it', () => {
  const S = newStore({ leaseMs: 30 * MIN });
  const log = [];
  const go = (actor, req, now) => {
    const r = { ...req }; const t = r.ticket ? S.tickets.get(r.ticket) : null;
    if (t) { r.seq = t.seq; if (t.lease && t.lease.holder === actor.name) r.lease = t.lease.n; }
    const res = ok(submit(S, actor, r, now, { hasForeman: true })); log.push(...res.events); return res;
  };
  go(F, { kind: 'open', title: 'x', check: { kind: 'review' }, reviewer: 'bob' }, T0);
  go(H, { kind: 'grant_create', kindName: 'releases', scope: 'x' }, T0);
  go(A, { kind: 'claim', ticket: 'T1' }, T0);
  go(A, { kind: 'request_approval', ticket: 'T1', what: 'ok?', options: ['y', 'n'] }, T0);
  go(F, { kind: 'answer', ticket: 'T1', note: 'yours' }, T0 + MIN);
  go(F, { kind: 'request_approval', ticket: 'T1', ...ASK }, T0 + 2 * MIN);
  go(H, { kind: 'decide_approval', ticket: 'T1', approval: 'A2', choice: 'yes' }, T0 + 3 * MIN);
  go(A, { kind: 'block', ticket: 'T1', reason: 'r' }, T0 + 4 * MIN);
  go(A, { kind: 'unblock', ticket: 'T1' }, T0 + 5 * MIN);
  go(A, { kind: 'done', ticket: 'T1' }, T0 + 6 * MIN);
  go(B, { kind: 'check_result', ticket: 'T1', pass: false, evidence: 'no' }, T0 + 7 * MIN);
  go(A, { kind: 'heartbeat', ticket: 'T1' }, T0 + 8 * MIN); // the last lease comes from a heartbeat made under a 30-minute setting
  const roundTrip = JSON.parse(JSON.stringify(log)); // what a backup holds
  for (const opts of [{ leaseMs: 30 * MIN }, {}, { leaseMs: 5 * MIN }]) {
    const R = replay(roundTrip, opts);
    assert.deepEqual(R.tickets.get('T1'), S.tickets.get('T1'));
    assert.deepEqual([...R.grants.values()], [...S.grants.values()]);
    assert.equal(R.nextTicket, S.nextTicket); assert.equal(R.nextApproval, S.nextApproval);
  }
});
