import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newStore, submit, decide, replay, isStale, apply } from '../src/state.mjs';

const H = { name: 'boss', role: 'human' };
const F = { name: 'lead', role: 'foreman' };
const A = { name: 'ann', role: 'seat' };
const B = { name: 'bob', role: 'seat' };
const SVC = { name: 'board', role: 'service' };
const MIN = 60 * 1000;

function setup(check = { kind: 'review' }, extra = {}) {
  const S = newStore();
  const log = [];
  const go = (actor, req, now = 0) => {
    const r = submit(S, actor, req, now);
    if (r.ok) log.push(...r.events);
    return r;
  };
  const o = go(F, { kind: 'open', title: 'fix the thing', why: 'he said so', check, reviewer: 'bob', ...extra });
  assert.ok(o.ok, o.message);
  return { S, go, log, id: 'T1', t: () => S.tickets.get('T1') };
}
const ok = (r) => assert.ok(r.ok, r.message);
const no = (r, code) => { assert.equal(r.ok, false); if (code) assert.equal(r.code, code, r.message); };

test('open: only the foreman or the human opens; a check must be well formed', () => {
  const S = newStore();
  no(submit(S, A, { kind: 'open', title: 'x' }, 0), 'role');
  no(submit(S, F, { kind: 'open', title: 'x', check: { kind: 'shell', cmd: 'rm -rf /' } }, 0), 'bad_check');
  no(submit(S, F, { kind: 'open', title: 'x', check: { kind: 'commit', repo: 'r' } }, 0), 'bad_check');
  no(submit(S, F, { kind: 'open', title: 'x', check: { kind: 'review' }, reviewer: 'ann', worker: 'ann' }, 0), 'reviewer_is_worker');
  ok(submit(S, H, { kind: 'open', title: 'x' }, 0));
  assert.equal(S.tickets.get('T1').state, 'queued');
});

test('claim: a queued ticket is claimed once; the second claimant is refused', () => {
  const { go, t } = setup();
  ok(go(A, { kind: 'claim', ticket: 'T1', seq: 1 }));
  assert.equal(t().state, 'claimed');
  assert.equal(t().worker, 'ann');
  no(go(B, { kind: 'claim', ticket: 'T1', seq: 2 }), 'not_claimable');
});

test('race: two claims read the same seq; exactly one wins, the other gets stale_seq', () => {
  const { S } = setup({ kind: 'review' }, { reviewer: 'cat' });
  const r1 = decide(S, A, { kind: 'claim', ticket: 'T1', seq: 1 }, 0);
  const r2 = decide(S, B, { kind: 'claim', ticket: 'T1', seq: 1 }, 0);
  ok(r1); ok(r2); // both decided against the same view
  for (const e of r1.events) apply(S, e); // the first append lands
  const again = decide(S, B, { kind: 'claim', ticket: 'T1', seq: 1 }, 0); // the second is re-decided at append time
  no(again, 'stale_seq');
});

test('a seat may not claim a ticket assigned to another seat', () => {
  const { go } = setup({ kind: 'review' }, { worker: 'ann', reviewer: 'bob' });
  no(go(B, { kind: 'claim', ticket: 'T1', seq: 1 }), 'assigned');
  ok(go(A, { kind: 'claim', ticket: 'T1', seq: 1 }));
});

test('lease: heartbeat renews; expiry makes it stale; another seat takes over and the old worker is fenced', () => {
  const { go, S, t } = setup({ kind: 'review' }, { reviewer: 'cat' });
  ok(go(A, { kind: 'claim', ticket: 'T1', seq: 1 }, 0));
  const n1 = t().lease.n;
  ok(go(A, { kind: 'heartbeat', ticket: 'T1', seq: 2, lease: n1 }, 30 * MIN));
  assert.equal(isStale(t(), 89 * MIN), false);
  assert.equal(isStale(t(), 90 * MIN), true);
  no(go(B, { kind: 'claim', ticket: 'T1', seq: 3 }, 60 * MIN), 'not_claimable'); // not stale yet
  ok(go(B, { kind: 'claim', ticket: 'T1', seq: 3 }, 91 * MIN)); // takeover
  assert.equal(t().worker, 'bob');
  no(go(A, { kind: 'heartbeat', ticket: 'T1', seq: 4, lease: n1 }, 92 * MIN), 'not_holder');
  no(go(B, { kind: 'heartbeat', ticket: 'T1', seq: 4, lease: n1 }, 92 * MIN), 'fenced');
  ok(go(B, { kind: 'heartbeat', ticket: 'T1', seq: 4, lease: t().lease.n }, 92 * MIN));
  assert.equal(S.tickets.size, 1);
});

test('waiting on the human never goes stale: needs_human, blocked and claimed_done hold no running lease', () => {
  const { go, t } = setup();
  ok(go(A, { kind: 'claim', ticket: 'T1', seq: 1 }, 0));
  ok(go(A, { kind: 'request_approval', ticket: 'T1', seq: 2, lease: t().lease.n, what: 'ship?', options: ['yes', 'no'] }, 0));
  assert.equal(t().state, 'needs_human');
  assert.equal(isStale(t(), 1000 * MIN), false);
});

test('approvals: only the human decides; a seat cannot; the decision returns the ticket to claimed', () => {
  const { go, t } = setup();
  ok(go(A, { kind: 'claim', ticket: 'T1', seq: 1 }));
  ok(go(A, { kind: 'request_approval', ticket: 'T1', seq: 2, lease: t().lease.n, what: 'ship?', options: ['yes', 'no'] }));
  no(go(A, { kind: 'decide_approval', ticket: 'T1', seq: 3, approval: 'A1', choice: 'yes' }), 'role');
  no(go(B, { kind: 'decide_approval', ticket: 'T1', seq: 3, approval: 'A1', choice: 'yes' }), 'role');
  no(go(SVC, { kind: 'decide_approval', ticket: 'T1', seq: 3, approval: 'A1', choice: 'yes' }), 'role');
  no(go(H, { kind: 'decide_approval', ticket: 'T1', seq: 3, approval: 'A1', choice: 'maybe' }), 'bad_choice');
  ok(go(H, { kind: 'decide_approval', ticket: 'T1', seq: 3, approval: 'A1', choice: 'yes' }));
  assert.equal(t().state, 'claimed');
  assert.equal(t().decisions[0].by, 'boss');
});

test('grants: the foreman decides only under a live grant of the matching kind; only the human makes grants', () => {
  const { go, S, t } = setup();
  no(go(F, { kind: 'grant_create', kindName: 'releases', scope: 'green-gate releases' }), 'role');
  ok(go(H, { kind: 'grant_create', kindName: 'releases', scope: 'green-gate releases' }));
  ok(go(A, { kind: 'claim', ticket: 'T1', seq: 1 }));
  ok(go(A, { kind: 'request_approval', ticket: 'T1', seq: 2, lease: t().lease.n, what: 'tag it?', options: ['yes', 'no'], grantKind: 'docs' }));
  no(go(F, { kind: 'decide_approval', ticket: 'T1', seq: 3, approval: 'A1', choice: 'yes' }), 'no_grant');
  no(go(F, { kind: 'decide_approval', ticket: 'T1', seq: 3, approval: 'A1', choice: 'yes', grant: 'G1' }), 'outside_grant');
  ok(go(H, { kind: 'decide_approval', ticket: 'T1', seq: 3, approval: 'A1', choice: 'yes' }));
  ok(go(A, { kind: 'request_approval', ticket: 'T1', seq: 4, lease: t().lease.n, what: 'release?', options: ['yes', 'no'], grantKind: 'releases' }));
  ok(go(F, { kind: 'decide_approval', ticket: 'T1', seq: 5, approval: 'A2', choice: 'yes', grant: 'G1' }));
  assert.equal(t().decisions[1].under, 'G1');
  ok(go(H, { kind: 'grant_end', grant: 'G1' }));
  assert.equal(S.grants.get('G1').ended, true);
  ok(go(A, { kind: 'request_approval', ticket: 'T1', seq: 6, lease: t().lease.n, what: 'again?', options: ['yes', 'no'], grantKind: 'releases' }));
  no(go(F, { kind: 'decide_approval', ticket: 'T1', seq: 7, approval: 'A3', choice: 'yes', grant: 'G1' }), 'no_grant');
});

test('approval expiry: only the board expires it, only after its time; the ticket returns to claimed', () => {
  const { go, t } = setup();
  ok(go(A, { kind: 'claim', ticket: 'T1', seq: 1 }, 0));
  ok(go(A, { kind: 'request_approval', ticket: 'T1', seq: 2, lease: t().lease.n, what: 'x?', options: ['a', 'b'], expiresAt: 10 * MIN }, 0));
  no(go(SVC, { kind: 'approval_expire', ticket: 'T1' }, 5 * MIN), 'not_expired');
  no(go(F, { kind: 'approval_expire', ticket: 'T1' }, 11 * MIN), 'role');
  ok(go(SVC, { kind: 'approval_expire', ticket: 'T1' }, 11 * MIN));
  assert.equal(t().state, 'claimed');
});

test('done needs a check; the worker never reports its own check', () => {
  const { go, t } = setup(null);
  ok(go(A, { kind: 'claim', ticket: 'T1', seq: 1 }));
  no(go(A, { kind: 'done', ticket: 'T1', seq: 2, lease: t().lease.n }), 'no_check');
  no(go(A, { kind: 'set', ticket: 'T1', seq: 2, fields: { check: { kind: 'human' } } }), 'role');
  ok(go(F, { kind: 'set', ticket: 'T1', seq: 2, fields: { check: { kind: 'review' }, reviewer: 'bob' } }));
  ok(go(A, { kind: 'done', ticket: 'T1', seq: 3, lease: t().lease.n }));
  assert.equal(t().state, 'claimed_done');
  no(go(A, { kind: 'check_result', ticket: 'T1', seq: 4, pass: true }), 'own_work');
});

test('a review check is reported only by the assigned reviewer; a fail sends it back to claimed', () => {
  const { go, t } = setup({ kind: 'review' }, { reviewer: 'bob' });
  ok(go(A, { kind: 'claim', ticket: 'T1', seq: 1 }));
  ok(go(A, { kind: 'done', ticket: 'T1', seq: 2, lease: t().lease.n }));
  no(go({ name: 'cat', role: 'seat' }, { kind: 'check_result', ticket: 'T1', seq: 3, pass: true }), 'role');
  no(go(F, { kind: 'check_result', ticket: 'T1', seq: 3, pass: true }), 'role');
  no(go(SVC, { kind: 'check_result', ticket: 'T1', seq: 3, pass: true }), 'role');
  no(go(H, { kind: 'check_result', ticket: 'T1', seq: 3, pass: true }), 'role');
  ok(go(B, { kind: 'check_result', ticket: 'T1', seq: 3, pass: false, evidence: 'test 4 fails' }));
  assert.equal(t().state, 'claimed');
  assert.equal(t().lastCheck.pass, false);
  ok(go(A, { kind: 'done', ticket: 'T1', seq: 4, lease: t().lease.n }));
  ok(go(B, { kind: 'check_result', ticket: 'T1', seq: 5, pass: true, evidence: 'all green' }));
  assert.equal(t().state, 'checked_done');
});

test('commit and ci checks are reported only by the board; a human check only by the human', () => {
  for (const [check, good, bad] of [
    [{ kind: 'commit', repo: 'o/r', branch: 'main', commit: 'abc' }, SVC, H],
    [{ kind: 'ci', repo: 'o/r', workflow: 'ci', commit: 'abc' }, SVC, B],
    [{ kind: 'human' }, H, SVC],
  ]) {
    const { go, t } = setup(check);
    ok(go(A, { kind: 'claim', ticket: 'T1', seq: 1 }));
    ok(go(A, { kind: 'done', ticket: 'T1', seq: 2, lease: t().lease.n }));
    no(go(bad, { kind: 'check_result', ticket: 'T1', seq: 3, pass: true }), 'role');
    ok(go(good, { kind: 'check_result', ticket: 'T1', seq: 3, pass: true }));
    assert.equal(t().state, 'checked_done');
  }
});

test('the reviewer can never be the worker, at open or by a later change', () => {
  const { go } = setup({ kind: 'review' }, { worker: 'ann', reviewer: 'bob' });
  no(go(F, { kind: 'set', ticket: 'T1', seq: 1, fields: { reviewer: 'ann' } }), 'reviewer_is_worker');
  no(go(F, { kind: 'set', ticket: 'T1', seq: 1, fields: { worker: 'bob' } }), 'reviewer_is_worker');
});

test('block and unblock; fail and cancel are the foreman\'s or the human\'s', () => {
  const { go, t } = setup();
  ok(go(A, { kind: 'claim', ticket: 'T1', seq: 1 }));
  no(go(A, { kind: 'block', ticket: 'T1', seq: 2, lease: t().lease.n }), 'bad_request');
  ok(go(A, { kind: 'block', ticket: 'T1', seq: 2, lease: t().lease.n, reason: 'waiting on CI' }));
  assert.equal(t().state, 'blocked');
  ok(go(A, { kind: 'unblock', ticket: 'T1', seq: 3 }));
  assert.equal(t().state, 'claimed');
  no(go(A, { kind: 'cancel', ticket: 'T1', seq: 4 }), 'role');
  ok(go(F, { kind: 'cancel', ticket: 'T1', seq: 4, reason: 'not needed' }));
  assert.equal(t().state, 'canceled');
  no(go(H, { kind: 'fail', ticket: 'T1', seq: 5 }), 'closed');
});

test('only the worker, reviewer, foreman or human writes notes; a worker note renews the lease', () => {
  const { go, t } = setup();
  ok(go(A, { kind: 'claim', ticket: 'T1', seq: 1 }, 0));
  no(go({ name: 'cat', role: 'seat' }, { kind: 'note', ticket: 'T1', seq: 2, text: 'hi' }), 'role');
  const before = t().lease.expires;
  ok(go(A, { kind: 'note', ticket: 'T1', seq: 2, lease: t().lease.n, text: 'progress' }, 10 * MIN));
  assert.ok(t().lease.expires > before);
  ok(go(B, { kind: 'note', ticket: 'T1', seq: t().seq, text: 'reviewer here' }, 11 * MIN));
});

test('replay rebuilds the same store from the log', () => {
  const { go, log, S } = setup();
  ok(go(A, { kind: 'claim', ticket: 'T1', seq: 1 }));
  ok(go(H, { kind: 'grant_create', kindName: 'releases', scope: 'x' }));
  ok(go(A, { kind: 'request_approval', ticket: 'T1', seq: 2, lease: S.tickets.get('T1').lease.n, what: 'ok?', options: ['y', 'n'] }));
  const R = replay(log);
  assert.deepEqual(R.tickets.get('T1'), S.tickets.get('T1'));
  assert.deepEqual([...R.grants.values()], [...S.grants.values()]);
  assert.equal(R.nextTicket, S.nextTicket);
  assert.equal(R.nextApproval, S.nextApproval);
});

test('blockers: a ticket waits on its blockedBy tickets until each is checked_done', () => {
  const { go, S } = setup({ kind: 'review' }, { reviewer: 'cat' });
  no(go(F, { kind: 'open', title: 'second', blockedBy: ['T9'] }), 'bad_blocker');
  ok(go(F, { kind: 'open', title: 'second', blockedBy: ['T1'], check: { kind: 'human' } }));
  no(go(F, { kind: 'set', ticket: 'T2', seq: 1, fields: { blockedBy: ['T2'] } }), 'bad_blocker');
  no(go(B, { kind: 'claim', ticket: 'T2', seq: 1 }), 'blocked_by');
  ok(go(A, { kind: 'claim', ticket: 'T1', seq: 1 }));
  ok(go(A, { kind: 'done', ticket: 'T1', seq: 2, lease: S.tickets.get('T1').lease.n }));
  no(go(B, { kind: 'claim', ticket: 'T2', seq: 1 }), 'blocked_by');
  ok(go({ name: 'cat', role: 'seat' }, { kind: 'check_result', ticket: 'T1', seq: 3, pass: true }));
  ok(go(B, { kind: 'claim', ticket: 'T2', seq: 1 }));
});

test('a reviewer cannot claim the ticket it reviews', () => {
  const { go } = setup({ kind: 'review' }, { reviewer: 'bob' });
  no(go(B, { kind: 'claim', ticket: 'T1', seq: 1 }), 'reviewer_is_worker');
});

test('overturn: only the human, only a recorded decision, only once; the decision keeps what was asked', () => {
  const { go, t } = setup();
  ok(go(H, { kind: 'grant_create', kindName: 'releases', scope: 'green-gate releases' }));
  ok(go(A, { kind: 'claim', ticket: 'T1', seq: 1 }));
  ok(go(A, { kind: 'request_approval', ticket: 'T1', seq: 2, lease: t().lease.n, what: 'tag 1.0?', options: ['yes', 'no'], grantKind: 'releases' }));
  ok(go(F, { kind: 'decide_approval', ticket: 'T1', seq: 3, approval: 'A1', choice: 'yes', grant: 'G1', note: 'gates green' }));
  assert.equal(t().decisions[0].what, 'tag 1.0?');
  assert.equal(t().decisions[0].note, 'gates green');
  no(go(F, { kind: 'overturn', ticket: 'T1', seq: 4, approval: 'A1' }), 'role');
  no(go(H, { kind: 'overturn', ticket: 'T1', seq: 4, approval: 'A9' }), 'no_decision');
  ok(go(H, { kind: 'overturn', ticket: 'T1', seq: 4, approval: 'A1', note: 'not yet' }));
  assert.equal(t().decisions[0].overturned, true);
  no(go(H, { kind: 'overturn', ticket: 'T1', seq: 5, approval: 'A1' }), 'already');
});
