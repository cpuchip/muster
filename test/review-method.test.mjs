/* Review pass verification method ("ran" vs "read", RULES 17) tests. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeApp } from '../src/app.mjs';
import { RULES, apply, newStore } from '../src/state.mjs';
import * as views from '../src/views.mjs';
import { handle as mcpHandle } from '../src/mcp.mjs';

const H = { name: 'boss', role: 'human' };
const T0 = Date.UTC(2027, 0, 5, 12, 0, 0);

function rig() {
  const clock = { t: T0 };
  const app = makeApp({
    publicUrl: 'http://board.example:8150',
    wakeSettleSeconds: 0,
    unansweredMinutes: 0,
  }, { now: () => clock.t, log: () => {} });
  app.store.human.signinCode(H.name, clock.t);
  const tok = {};
  for (const [n, role] of [['lead', 'foreman'], ['ann', 'seat'], ['bob', 'seat']]) {
    tok[n] = app.store.tokens.verify(app.store.tokens.mint(n, role, clock.t));
  }
  assert.equal(app.api(H, 'POST', '/api/projects', { name: 'alpha', lead: null }).status, 200);
  const openDone = (check = { kind: 'review' }, reviewer = 'bob') => {
    const o = app.api(tok.lead, 'POST', '/api/tickets', { title: 'job', project: 'alpha', worker: 'ann', reviewer, check });
    assert.equal(o.status, 200);
    const id = o.body.ticket.id;
    assert.equal(app.api(tok.ann, 'POST', `/api/tickets/${id}/claim`, {}).status, 200);
    assert.equal(app.api(tok.ann, 'POST', `/api/tickets/${id}/done`, { evidence: 'built' }).status, 200);
    return id;
  };
  return { app, clock, tok, openDone };
}

test('RULES is 17 and peer pass requires method "ran" or "read" with exact refusal guidance', () => {
  assert.equal(RULES, 17);
  const r = rig();
  const id = r.openDone();

  const noMethod = r.app.api(r.tok.bob, 'POST', `/api/tickets/${id}/check-result`, { pass: true, evidence: 'looks good' });
  assert.equal(noMethod.status, 400);
  assert.match(noMethod.body.message, /a passing review must say how you checked it: send method "ran" \(you ran it\) or "read" \(you read it only\)/);

  const badMethod = r.app.api(r.tok.bob, 'POST', `/api/tickets/${id}/check-result`, { pass: true, evidence: 'looks good', method: 'skimmed' });
  assert.equal(badMethod.status, 400);
  assert.match(badMethod.body.message, /send method "ran"/);

  // Fail without method stays allowed
  const failRes = r.app.api(r.tok.bob, 'POST', `/api/tickets/${id}/check-result`, { pass: false, evidence: 'found a bug' });
  assert.equal(failRes.status, 200);

  // Re-submit done, then pass with method: "ran"
  assert.equal(r.app.api(r.tok.ann, 'POST', `/api/tickets/${id}/done`, { evidence: 'fixed' }).status, 200);
  const passRan = r.app.api(r.tok.bob, 'POST', `/api/tickets/${id}/check-result`, { pass: true, evidence: 'all tests green', method: 'ran' });
  assert.equal(passRan.status, 200);
  assert.equal(passRan.body.ticket.lastCheck.method, 'ran');

  const html = views.ticket({ ...r.app.card(r.app.S.tickets.get(id)), told: [] }, r.app.store.eventsOf(id), r.clock.t, H);
  assert.match(html, /checked by bob \(ran it\)/);
  assert.match(html, /passed \(ran it\)/);
});

test('peer pass with method "read" renders (read it), MCP muster_review forwards method, and non-peer rejects method', async () => {
  const r = rig();
  const id = r.openDone();

  // MCP without method is refused
  const mcpFail = await mcpHandle(r.app, r.tok.bob, {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'muster_review', arguments: { id, pass: true, evidence: 'read whole' } },
  });
  assert.equal(mcpFail.result.isError, true);
  assert.match(JSON.parse(mcpFail.result.content[0].text).message, /send method "ran"/);

  // MCP with method: "read" passes
  const mcpOk = await mcpHandle(r.app, r.tok.bob, {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'muster_review', arguments: { id, pass: true, evidence: 'read whole', method: 'read' } },
  });
  assert.ok(!mcpOk.result.isError, JSON.stringify(mcpOk));
  assert.equal(r.app.S.tickets.get(id).lastCheck.method, 'read');
  const html = views.ticket({ ...r.app.card(r.app.S.tickets.get(id)), told: [] }, r.app.store.eventsOf(id), r.clock.t, H);
  assert.match(html, /checked by bob \(read it\)/);

  // Human check rejects method, succeeds without it
  const id2 = r.openDone({ kind: 'human' }, null);
  const hBad = r.app.api(H, 'POST', `/api/tickets/${id2}/check-result`, { pass: true, evidence: 'ok', method: 'ran' });
  assert.equal(hBad.status, 400);
  const hOk = r.app.api(H, 'POST', `/api/tickets/${id2}/check-result`, { pass: true, evidence: 'ok' });
  assert.equal(hOk.status, 200);
  assert.equal(hOk.body.ticket.lastCheck.method, undefined);
});

test('historical RULES 16 check_result events without method replay cleanly under RULES 17', () => {
  const S = newStore();
  apply(S, { kind: 'project_set', v: 16, by: 'boss', role: 'human', at: T0, project: 'alpha', lead: null });
  apply(S, {
    kind: 'open', ticket: 'T1', seq: 0, v: 16, by: 'lead', role: 'foreman', at: T0,
    fields: { title: 'old', why: '', project: 'alpha', labels: [], owner: 'lead', worker: 'ann', reviewer: 'bob', check: { kind: 'review' }, blockedBy: [], parent: null },
  });
  apply(S, { kind: 'claim', ticket: 'T1', seq: 1, v: 16, by: 'ann', role: 'seat', at: T0 + 1000, lease: { holder: 'ann', n: 1, expires: T0 + 3600000 } });
  apply(S, { kind: 'done', ticket: 'T1', seq: 2, v: 16, by: 'ann', role: 'seat', at: T0 + 2000, evidence: 'ok', skipped: '' });
  apply(S, { kind: 'check_result', ticket: 'T1', seq: 3, v: 16, by: 'bob', role: 'seat', at: T0 + 3000, pass: true, evidence: 'ok', how: 'peer', self: false, lease: null });
  const t = S.tickets.get('T1');
  assert.equal(t.state, 'checked_done');
  assert.equal(t.lastCheck.by, 'bob');
  assert.equal(t.lastCheck.method, undefined);
});
