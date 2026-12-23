import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp } from '../src/app.mjs';
import { handle as mcpHandle } from '../src/mcp.mjs';
import * as views from '../src/views.mjs';
import { exportBackup, restoreBackup, verifyBackup, stateHash } from '../src/backup.mjs';
import { RULES, replay } from '../src/state.mjs';
import { openStore } from '../src/store.mjs';

const H = { name: 'human', role: 'human' };
const T0 = Date.parse('2026-12-20T18:00:00Z');
const ASK = { what: 'Ship it?', why: 'Ready.', options: ['Yes', 'No'], recommend: 'Yes', against: 'Could wait.' };

function rig(cfg = {}) {
  let t = T0;
  const app = makeApp({ asksAtOnce: 100, ...cfg }, { now: () => t });
  const lead = app.store.tokens.verify(app.store.tokens.mint('lead', 'foreman', t));
  const ann = app.store.tokens.verify(app.store.tokens.mint('ann', 'seat', t));
  assert.equal(app.api(lead, 'POST', '/api/projects', { name: 'alpha', lead: null }).status, 200);
  assert.equal(app.api(lead, 'POST', '/api/projects', { name: 'beta', lead: null }).status, 200);
  const tick = (ms) => { t += ms; };
  const makeTicket = (project = 'alpha', title = 'Work') => {
    const r = app.api(lead, 'POST', '/api/tickets', { title, project, worker: 'ann' });
    assert.equal(r.status, 200);
    assert.equal(app.api(ann, 'POST', `/api/tickets/${r.body.ticket.id}/claim`).status, 200);
    return r.body.ticket.id;
  };
  return { app, lead, ann, tick, now: () => t, makeTicket };
}

function mcpCall(app, actor, name, args) {
  const res = mcpHandle(app, actor, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const txt = res?.result?.content?.[0]?.text || '{}';
  return { isError: !!res?.result?.isError, body: JSON.parse(txt) };
}

test('T435 validation: ready_for accepts all 6 values on asks/to-dos/promote and MCP tools, refuses invalid values, and survives backup/restore', () => {
  const { app, lead, ann, makeTicket, now } = rig();
  const valid = ['decision', 'phone', 'office', 'quiet', 'setup', 'time'];

  // All 6 valid values accepted on POST /ask (regular ask + to-do) with zero ignored fields
  for (const tag of valid) {
    const id = makeTicket('alpha', 'ask-' + tag);
    const r = app.api(lead, 'POST', `/api/tickets/${id}/ask`, { ...ASK, what: `Ask ${tag}?`, ready_for: tag });
    assert.equal(r.status, 200, `expected 200 for ready_for=${tag}`);
    assert.equal(r.body.ignored, undefined, `ready_for must not be reported as ignored`);
    assert.equal(r.body.ticket.approval.ready_for, tag);
  }

  // Invalid values refused on POST /ask (both regular ask and to-do)
  const badId = makeTicket('alpha', 'bad-tags');
  for (const bad of ['later', '', 'DECISION', 'phone ', 42, {}, ['phone']]) {
    const r1 = app.api(lead, 'POST', `/api/tickets/${badId}/ask`, { ...ASK, ready_for: bad });
    assert.equal(r1.status, 400, `expected 400 for ask ready_for=${JSON.stringify(bad)}`);
    assert.equal(r1.body.code, 'bad_request');
    const r2 = app.api(lead, 'POST', `/api/tickets/${badId}/ask`, { action: true, what: 'Do thing', ready_for: bad });
    assert.equal(r2.status, 400, `expected 400 for todo ready_for=${JSON.stringify(bad)}`);
    assert.equal(r2.body.code, 'bad_request');
  }

  // MCP muster_ask & muster_todo accept valid ready_for and refuse invalid ready_for
  const mcpAskId = makeTicket('alpha', 'mcp-ask');
  const mBad = mcpCall(app, ann, 'muster_ask', { id: mcpAskId, what: 'Bad MCP?', options: ['A', 'B'], recommend: 'A', against: 'B', ready_for: 'bogus' });
  assert.equal(mBad.isError, true);
  assert.equal(mBad.body.code, 'bad_request');
  const mOk = mcpCall(app, ann, 'muster_ask', { id: mcpAskId, what: 'Phone MCP?', options: ['A', 'B'], recommend: 'A', against: 'B', ready_for: 'phone' });
  assert.equal(mOk.isError, false);
  assert.equal(mOk.body.ticket.approval.ready_for, 'phone');
  assert.equal(mOk.body.ignored, undefined);

  // Router may change ready_for when promoting, and refuse invalid ready_for on promote
  const askId = mOk.body.ticket.approval.id;
  const pBad = app.api(lead, 'POST', `/api/tickets/${mcpAskId}/promote`, { approval: askId, recommend: 'A', against: 'B', ready_for: 'nope' });
  assert.equal(pBad.status, 400);
  assert.equal(pBad.body.code, 'bad_request');
  const pChange = app.api(lead, 'POST', `/api/tickets/${mcpAskId}/promote`, { approval: askId, recommend: 'A', against: 'B', ready_for: 'office' });
  assert.equal(pChange.status, 200);
  assert.equal(pChange.body.ignored, undefined);
  assert.equal(pChange.body.ticket.approval.ready_for, 'office');

  // Router may set ready_for on an untagged ask/to-do when promoting (including via MCP muster_promote)
  const untagId = makeTicket('alpha', 'untagged-todo');
  const mTodo = mcpCall(app, ann, 'muster_todo', { id: untagId, what: 'Record audio clip', why: 'Need voice sample' });
  assert.equal(mTodo.isError, false);
  assert.equal(mTodo.body.ticket.approval.ready_for, undefined);
  const todoAskId = mTodo.body.ticket.approval.id;
  const mProm = mcpCall(app, lead, 'muster_promote', { id: untagId, approval: todoAskId, ready_for: 'quiet' });
  assert.equal(mProm.isError, false);
  assert.equal(mProm.body.ticket.approval.ready_for, 'quiet');

  // Promoting without ready_for preserves the earlier ready_for
  const keepId = makeTicket('alpha', 'keep-tag');
  const mKeep = mcpCall(app, ann, 'muster_todo', { id: keepId, what: 'Configure box', ready_for: 'setup' });
  assert.equal(mKeep.isError, false);
  const pKeep = app.api(lead, 'POST', `/api/tickets/${keepId}/promote`, { approval: mKeep.body.ticket.approval.id });
  assert.equal(pKeep.status, 200);
  assert.equal(pKeep.body.ticket.approval.ready_for, 'setup');

  // Backup and restore preserves ready_for from both request_approval and promote events
  const { text } = exportBackup(app.store, now());
  const fresh = openStore(':memory:');
  try {
    assert.equal(restoreBackup(text, fresh).ok, true);
    assert.equal(fresh.S.tickets.get(mcpAskId).approval.ready_for, 'office');
    assert.equal(fresh.S.tickets.get(untagId).approval.ready_for, 'quiet');
    assert.equal(fresh.S.tickets.get(keepId).approval.ready_for, 'setup');
  } finally {
    fresh.close();
  }
});

test('T435 sort and labels: home page and Yours to do sort by ready_for order then newest first (untagged ask as decision, untagged to-do between setup and time) and show exact plain labels', () => {
  const { app, lead, tick, makeTicket, now } = rig({ projects: ['alpha', 'beta'] });

  // Create asks in deliberately scrambled order + cross-project ages to prove ready_for > newest > project
  const askSpec = [
    ['t-time', 'alpha', 'time'],
    ['t-setup', 'alpha', 'setup'],
    ['t-quiet', 'alpha', 'quiet'],
    ['t-phone-old', 'beta', 'phone'],
    ['t-office', 'alpha', 'office'],
    ['t-untagged-old', 'beta', undefined],
    ['t-phone-new', 'alpha', 'phone'],
    ['t-decision-new', 'alpha', 'decision'],
  ];
  const askIds = {};
  for (const [label, proj, tag] of askSpec) {
    const id = makeTicket(proj, label);
    const body = { ...ASK, what: `Question ${label}?`, ...(tag ? { ready_for: tag } : {}) };
    assert.equal(app.api(lead, 'POST', `/api/tickets/${id}/ask`, body).status, 200);
    askIds[label] = id;
    tick(60_000);
  }

  // Create to-dos in deliberately scrambled order including two untagged to-dos (must land after setup, before time)
  const todoSpec = [
    ['d-time', 'alpha', 'time'],
    ['d-untagged-old', 'beta', undefined],
    ['d-setup', 'alpha', 'setup'],
    ['d-quiet', 'alpha', 'quiet'],
    ['d-untagged-new', 'alpha', undefined],
    ['d-office', 'alpha', 'office'],
    ['d-phone', 'alpha', 'phone'],
    ['d-decision', 'alpha', 'decision'],
  ];
  const todoIds = {};
  for (const [label, proj, tag] of todoSpec) {
    const id = makeTicket(proj, label);
    const body = { action: true, what: `Chore ${label}`, ...(tag ? { ready_for: tag } : {}) };
    assert.equal(app.api(lead, 'POST', `/api/tickets/${id}/ask`, body).status, 200);
    todoIds[label] = id;
    tick(60_000);
  }

  tick(25 * 60 * 60_000); // past "New today", so each sits in its own group (T497)
  const ex = app.exceptions();
  assert.deepEqual(
    ex.waiting.map((c) => c.title),
    ['t-decision-new', 't-untagged-old', 't-phone-new', 't-phone-old', 't-office', 't-quiet', 't-setup', 't-time'],
    'home page waiting must sort by ready_for order (untagged ask as decision), then newest first',
  );
  assert.deepEqual(
    ex.todo.map((c) => c.title),
    ['d-decision', 'd-phone', 'd-office', 'd-quiet', 'd-setup', 'd-untagged-new', 'd-untagged-old', 'd-time'],
    'Yours to do must sort by ready_for order with untagged to-dos after setup and before time, then newest first',
  );

  // Render home page HTML and verify every label and card order
  const html = views.home(ex, H);
  const expectedLabels = [
    ['Question t-untagged-old?', 'A decision'],
    ['Question t-decision-new?', 'A decision'],
    ['Question t-phone-old?', 'At your phone'],
    ['Question t-office?', 'In your office'],
    ['Question t-quiet?', 'A quiet room'],
    ['Question t-setup?', 'Setting something up'],
    ['Question t-time?', 'A block of time'],
    ['Chore d-decision', 'A decision'],
    ['Chore d-phone', 'At your phone'],
    ['Chore d-office', 'In your office'],
    ['Chore d-quiet', 'A quiet room'],
    ['Chore d-setup', 'Setting something up'],
    ['Chore d-untagged-old', 'not tagged'],
    ['Chore d-time', 'A block of time'],
  ];
  const cards = html.split('<article class="card yours"').slice(1);
  for (const [heading, label] of expectedLabels) {
    const card = cards.find((c) => c.includes(`<h3>${heading}</h3>`));
    assert.ok(card, `missing card for ${heading}`);
    assert.ok(card.includes(`>${label}<`), `card for ${heading} must show label "${label}"`);
  }

  // Verify visual DOM order on home page matches the sorted order
  const posOf = (s) => html.indexOf(`<h3>${s}</h3>`);
  assert.ok(posOf('Question t-decision-new?') < posOf('Question t-untagged-old?'));
  assert.ok(posOf('Question t-untagged-old?') < posOf('Question t-phone-new?'));
  assert.ok(posOf('Question t-phone-new?') < posOf('Question t-phone-old?'));
  assert.ok(posOf('Question t-phone-old?') < posOf('Question t-office?'));
  assert.ok(posOf('Question t-office?') < posOf('Question t-quiet?'));
  assert.ok(posOf('Question t-quiet?') < posOf('Question t-setup?'));
  assert.ok(posOf('Question t-setup?') < posOf('Question t-time?'));

  assert.ok(posOf('Chore d-decision') < posOf('Chore d-phone'));
  assert.ok(posOf('Chore d-phone') < posOf('Chore d-office'));
  assert.ok(posOf('Chore d-office') < posOf('Chore d-quiet'));
  assert.ok(posOf('Chore d-quiet') < posOf('Chore d-setup'));
  assert.ok(posOf('Chore d-setup') < posOf('Chore d-untagged-new'));
  assert.ok(posOf('Chore d-untagged-new') < posOf('Chore d-untagged-old'));
  assert.ok(posOf('Chore d-untagged-old') < posOf('Chore d-time'));
});

test('T436 tag action: sets ready_for only on any open ask/to-do at any stage (including human), enforces asker/lead/router/human auth, rejects closed/decided/invalid, records event and re-sorts', () => {
  const { app, lead, ann, tick, makeTicket, now } = rig();
  const projLead = app.store.tokens.verify(app.store.tokens.mint('projlead', 'seat', now()));
  const otherLead = app.store.tokens.verify(app.store.tokens.mint('otherlead', 'seat', now()));
  const bystander = app.store.tokens.verify(app.store.tokens.mint('bystander', 'seat', now()));
  const viewer = app.store.tokens.verify(app.store.tokens.mint('stage-board', 'viewer', now()));
  assert.equal(app.api(lead, 'POST', '/api/projects', { name: 'Room', lead: 'projlead' }).status, 200);
  assert.equal(app.api(lead, 'POST', '/api/projects', { name: 'Other', lead: 'otherlead' }).status, 200);

  // Ticket in Room: ann asks -> goes to lead -> promote to foreman -> promote to human (untagged)
  const t1 = makeTicket('Room', 'Human-stage ask');
  const askRes = app.api(ann, 'POST', `/api/tickets/${t1}/ask`, { ...ASK, what: 'Already with Michael?' });
  assert.equal(askRes.status, 200);
  const a1 = askRes.body.ticket.approval.id;
  assert.equal(askRes.body.ticket.approval.to, 'lead');

  // 1. Tag works at lead stage (by asker), foreman stage (by project lead), and human stage (by router and human)
  const tagLead = app.api(ann, 'POST', `/api/tickets/${t1}/tag`, { approval: a1, ready_for: 'phone' });
  assert.equal(tagLead.status, 200, 'asker must be able to tag at lead stage');
  assert.equal(tagLead.body.ticket.approval.ready_for, 'phone');
  assert.deepEqual(tagLead.body.events, ['tag_approval']);

  assert.equal(app.api(projLead, 'POST', `/api/tickets/${t1}/promote`, { approval: a1, recommend: 'Yes', against: 'Wait.' }).status, 200);
  const beforeTag = app.api(lead, 'GET', `/api/tickets/${t1}`).body.ticket.approval;
  assert.equal(beforeTag.to, 'human');
  const stageAtBefore = beforeTag.stageAt;
  tick(60_000);

  // Router re-tags ask already on Michael's list (also passes stray field 'what' to prove ready_for-only!)
  const tagHuman = app.api(lead, 'POST', `/api/tickets/${t1}/tag`, { approval: a1, ready_for: 'office', what: 'HIJACK?' });
  assert.equal(tagHuman.status, 200, 'router must be able to tag human-stage ask');
  assert.deepEqual(tagHuman.body.ignored, ['what']);
  assert.equal(tagHuman.body.ticket.approval.ready_for, 'office');
  assert.equal(tagHuman.body.ticket.approval.what, 'Already with Michael?', 'tag must only change ready_for');
  assert.equal(tagHuman.body.ticket.approval.stageAt, stageAtBefore, 'tag must not alter stageAt');
  assert.equal(tagHuman.body.ticket.approval.to, 'human');

  // Project lead and human can also tag human-stage ask; MCP muster_tag works too
  const tagByLead = app.api(projLead, 'POST', `/api/tickets/${t1}/tag`, { approval: a1, ready_for: 'quiet' });
  assert.equal(tagByLead.status, 200);
  assert.equal(tagByLead.body.ticket.approval.ready_for, 'quiet');

  const tagByHuman = app.api(H, 'POST', `/api/tickets/${t1}/tag`, { approval: a1, ready_for: 'setup' });
  assert.equal(tagByHuman.status, 200);
  assert.equal(tagByHuman.body.ticket.approval.ready_for, 'setup');

  const tagViaMcp = mcpCall(app, lead, 'muster_tag', { id: t1, approval: a1, ready_for: 'time' });
  assert.equal(tagViaMcp.isError, false);
  assert.equal(tagViaMcp.body.ticket.approval.ready_for, 'time');

  // 2. Unauthorized callers refused with 403 role
  for (const [who, actor] of [['bystander', bystander], ['otherLead', otherLead], ['viewer', viewer]]) {
    const r = app.api(actor, 'POST', `/api/tickets/${t1}/tag`, { approval: a1, ready_for: 'decision' });
    assert.equal(r.status, 403, `expected 403 for ${who}, got ${r.status}`);
    assert.equal(r.body.code, 'role');
  }
  // Even the worker cannot tag an ask made by someone else
  const tWorkerNotAsker = makeTicket('Other', 'Router asked');
  const dRouter = app.api(lead, 'POST', `/api/tickets/${tWorkerNotAsker}/ask`, { action: true, what: 'Setup device' });
  assert.equal(dRouter.status, 200);
  const dId = dRouter.body.ticket.approval.id;
  const workerTag = app.api(ann, 'POST', `/api/tickets/${tWorkerNotAsker}/tag`, { approval: dId, ready_for: 'setup' });
  assert.equal(workerTag.status, 403, 'worker who did not ask must not tag');
  assert.equal(workerTag.body.code, 'role');

  // 3. Invalid ready_for values refused with 400 bad_request
  for (const bad of ['bogus', '', null, undefined, 99, {}]) {
    const r = app.api(lead, 'POST', `/api/tickets/${t1}/tag`, { approval: a1, ready_for: bad });
    assert.equal(r.status, 400, `expected 400 for ready_for=${JSON.stringify(bad)}`);
    assert.equal(r.body.code, 'bad_request');
  }

  // 4. Event recorded with who, from, to; visible on ticket page; survives backup/restore
  const evs = app.store.eventsOf(t1).filter((e) => e.kind === 'tag_approval');
  assert.equal(evs.length, 5);
  assert.deepEqual(
    evs.map((e) => ({ by: e.by, approval: e.approval, from: e.from, to: e.to })),
    [
      { by: 'ann', approval: a1, from: null, to: 'phone' },
      { by: 'lead', approval: a1, from: 'phone', to: 'office' },
      { by: 'projlead', approval: a1, from: 'office', to: 'quiet' },
      { by: 'human', approval: a1, from: 'quiet', to: 'setup' },
      { by: 'lead', approval: a1, from: 'setup', to: 'time' },
    ],
  );
  const ticketHtml = views.ticket(app.api(H, 'GET', `/api/tickets/${t1}`).body.ticket, app.store.eventsOf(t1), now(), H);
  assert.match(ticketHtml, /tagged ask A1 as At your phone \(was not tagged\)/);
  assert.match(ticketHtml, /tagged ask A1 as In your office \(was At your phone\)/);

  // Re-tagging re-sorts Michael's home page immediately
  const t2 = makeTicket('Room', 'Second ask');
  const a2 = app.api(lead, 'POST', `/api/tickets/${t2}/ask`, { ...ASK, what: 'Desk work?', ready_for: 'office' }).body.ticket.approval.id;
  assert.deepEqual(app.exceptions().waiting.map((c) => c.id), [t2, t1]); // office before time
  assert.equal(app.api(lead, 'POST', `/api/tickets/${t1}/tag`, { approval: a1, ready_for: 'decision' }).status, 200);
  assert.deepEqual(app.exceptions().waiting.map((c) => c.id), [t1, t2]); // decision now before office

  // Backup and restore preserves tag_approval result
  const { text } = exportBackup(app.store, now());
  const fresh = openStore(':memory:');
  try {
    assert.equal(restoreBackup(text, fresh).ok, true);
    assert.equal(fresh.S.tickets.get(t1).approval.ready_for, 'decision');
  } finally {
    fresh.close();
  }

  // 5. Refused for decided, withdrawn, unknown, or closed-ticket asks
  assert.equal(app.api(H, 'POST', `/api/tickets/${t1}/decide`, { approval: a1, choice: 'Yes' }).status, 200);
  const tagDecided = app.api(lead, 'POST', `/api/tickets/${t1}/tag`, { approval: a1, ready_for: 'phone' });
  assert.equal(tagDecided.status, 409);
  assert.equal(tagDecided.body.code, 'no_approval');

  const tagUnknown = app.api(lead, 'POST', `/api/tickets/${t2}/tag`, { approval: 'A9999', ready_for: 'phone' });
  assert.equal(tagUnknown.status, 409);
  assert.equal(tagUnknown.body.code, 'no_approval');

  assert.equal(app.api(H, 'POST', `/api/tickets/${t2}/cancel`, { reason: 'done' }).status, 200);
  const tagClosed = app.api(lead, 'POST', `/api/tickets/${t2}/tag`, { approval: a2, ready_for: 'phone' });
  assert.equal(tagClosed.status, 409);
  assert.equal(tagClosed.body.code, 'no_approval');

  const tW = makeTicket('Room', 'Withdrawn ask');
  const aW = app.api(ann, 'POST', `/api/tickets/${tW}/ask`, { ...ASK, what: 'Withdraw me?' }).body.ticket.approval.id;
  assert.equal(app.api(ann, 'POST', `/api/tickets/${tW}/withdraw`, { approval: aW, reason: 'settled' }).status, 200);
  const tagWithdrawn = app.api(lead, 'POST', `/api/tickets/${tW}/tag`, { approval: aW, ready_for: 'phone' });
  assert.equal(tagWithdrawn.status, 409);
  assert.equal(tagWithdrawn.body.code, 'no_approval');
});

test('T436 rules 14: RULES is 14, ready_for hashes in stateHash, rules-13 backups still verify/restore, and newer-rules logs are refused whole without throwing', () => {
  assert.ok(RULES >= 14, 'RULES must be at least 14 for T432/T435/T436');

  const { app, lead, makeTicket, now } = rig();
  const id = makeTicket('alpha', 'Versioned ask');
  const aRes = app.api(lead, 'POST', `/api/tickets/${id}/ask`, { ...ASK, what: 'Ready?' });
  assert.equal(aRes.status, 200);
  const askId = aRes.body.ticket.approval.id;

  // Before any ready_for tag: rules 13 and rules 14 produce the exact same stateHash (no new fields on untagged tickets/asks)
  const beforeHash = stateHash(app.store.S);
  assert.equal(stateHash(app.store.S, 13), stateHash(app.store.S, 14));

  // A rules-13 backup (all events v:13, header rules:13) verifies and restores cleanly under rules 14
  const v13Events = app.store.allEvents().map((e) => ({ ...e, v: 13 }));
  const s13 = openStore(':memory:');
  try {
    s13.restoreAll({ tokens: [], drills: [], events: v13Events });
    const exp13 = exportBackup(s13, now());
    const asRules13 = exp13.text
      .replace(`"rules":${RULES}`, '"rules":13')
      .replace(exp13.trailer.state_sha256, stateHash(s13.S, 13));
    const v13 = verifyBackup(asRules13);
    assert.equal(v13.ok, true, v13.reason);
    const r13 = openStore(':memory:');
    try {
      assert.equal(restoreBackup(asRules13, r13).ok, true);
    } finally {
      r13.close();
    }
  } finally {
    s13.close();
  }

  // Tagging with ready_for records a tag_approval event at RULES and changes stateHash (proving ready_for is in the fingerprint)
  assert.equal(app.api(lead, 'POST', `/api/tickets/${id}/tag`, { approval: askId, ready_for: 'phone' }).status, 200);
  const tagEv = app.store.eventsOf(id).find((e) => e.kind === 'tag_approval');
  assert.equal(tagEv.v, RULES);
  assert.notEqual(stateHash(app.store.S), beforeHash, 'ready_for must be covered by stateHash');

  const exp = exportBackup(app.store, now());
  assert.match(exp.text.split('\n')[0], new RegExp(`"rules":${RULES}`));
  assert.equal(verifyBackup(exp.text).ok, true);

  // A copy on older rules refuses a log with a newer rules version whole (never throws unknown event)
  const nextRules = RULES + 1;
  const futureHeader = exp.text.replace(`"rules":${RULES}`, `"rules":${nextRules}`);
  const vFuture = verifyBackup(futureHeader);
  assert.equal(vFuture.ok, false);
  assert.match(vFuture.reason, new RegExp(`written under rules ${nextRules}; this muster reads rules 2 to ${RULES}\\. Update this copy of muster\\.`));

  // Even if a header claimed current rules, an event stamped v:RULES+1 is refused by replay as wrong rules (not unknown event)
  assert.throws(
    () => replay([{ kind: 'future_event', v: nextRules, at: now() }]),
    new RegExp(`written under other rules \\(rules ${nextRules}\\); this muster reads rules 2 to ${RULES}`),
  );
});

test('T497: his page puts what came in the last day on top, newest first, and folds the to-dos older than two weeks; each item shows once, and the lists of the API still hold all', () => {
  const DAY = 24 * 60 * 60_000;
  const { app, lead, tick, makeTicket } = rig({ asksAtOnce: 1 });
  const put = (what, more = {}) => {
    const r = app.api(lead, 'POST', `/api/tickets/${makeTicket('alpha', 'on ' + what)}/ask`, { ...(more.action ? { action: true } : ASK), what, ...more });
    assert.equal(r.status, 200); return r.body.ticket.approval.id;
  };
  const old = put('old chore', { action: true, ready_for: 'phone' }); tick(6 * DAY);
  const edge = put('edge chore', { action: true, ready_for: 'phone' }); tick(12 * DAY);
  const q1 = put('first question'); tick(60_000); const q2 = put('second question'); tick(60_000);
  const mid = put('this week chore', { action: true, ready_for: 'office' }); tick(2 * DAY - 120_000);
  const n1 = put('new chore', { action: true, ready_for: 'time' }); tick(60_000); const n2 = put('new question', { ready_for: 'setup' });
  // edge came exactly 14 days (and a minute) ago
  const at = () => { const ex = app.exceptions(); const ids = (l) => l.map((c) => c.approval.id); return { ex, his: Object.fromEntries(Object.entries(ex.his).filter(([k]) => k !== 'next').map(([k, l]) => [k, ids(l)])) }; };
  let { ex, his } = at();
  assert.deepEqual(his, { fresh: [n2, n1], asks: [q2], after: [q1], todo: [mid], older: [edge, old] });
  assert.deepEqual([...ex.waiting, ...ex.afterThese, ...ex.todo].map((c) => c.approval.id).sort(), [old, edge, q1, q2, mid, n1, n2].sort(), 'the lists keep every item');
  assert.equal(ex.waitingTotal, 3);
  const html = views.home(ex, H);
  for (const id of [old, edge, q1, q2, mid, n1, n2]) assert.equal(html.split(`id="${id}"`).length, 2, `${id} is on the page once, so a link to it lands`);
  const order = ['<h2>New today (2)</h2>', `id="${n2}"`, `id="${n1}"`, '<h2>Waiting longer</h2>', `id="${q2}"`, `id="${q1}"`, '<h2>Yours to do, when you can (3)</h2>', `id="${mid}"`, '<summary>Older (2)</summary>', `id="${edge}"`, `id="${old}"`].map((s) => html.indexOf(s));
  assert.ok(order.every((i) => i > 0)); assert.deepEqual(order, [...order].sort((a, b) => a - b));
  // the titles first, each a link to its card, so what is new is seen without scrolling through the cards
  assert.deepEqual([...html.match(/<ul class="rows toc">.*?<\/ul>/s)[0].matchAll(/href="([^"]+)">([^<]+)</g)].map((m) => [m[1], m[2]]), [['#' + n2, 'new question'], ['#' + n1, 'new chore']]);
  assert.match(html, /<h1>3 things wait on you<\/h1>/); assert.match(html, /href="#todo">4 to do, when you can</);
  // a day later nothing is new: no empty heading is left behind
  tick(DAY); ({ ex, his } = at());
  assert.deepEqual(his.fresh, []); assert.doesNotMatch(views.home(ex, H), /New today|Waiting longer/);
  // the fold's age is the board's to set
  const b = rig({ foldTodosAfterDays: 3 }); assert.equal(b.app.api(b.lead, 'POST', `/api/tickets/${b.makeTicket()}/ask`, { action: true, what: 'x' }).status, 200);
  b.tick(3 * DAY); assert.equal(b.app.exceptions().his.older.length, 0); b.tick(1); assert.equal(b.app.exceptions().his.older.length, 1);
});

test('T497: one Next card on top, chosen by the foreman, the human or a named seat; it moves the card, decides nothing, and goes with the answer', () => {
  const { app, lead, ann, tick, makeTicket, now } = rig({ nextSeats: ['host'] });
  const seat = (n, role = 'seat') => app.store.tokens.verify(app.store.tokens.mint(n, role, now()));
  const host = seat('host'); const next = (who, approval, method = 'POST') => app.api(who, method, '/api/next', { approval });
  const put = (body) => { const id = makeTicket(); const r = app.api(lead, 'POST', `/api/tickets/${id}/ask`, body); assert.equal(r.status, 200); return [id, r.body.ticket.approval.id]; };
  const [t1, q] = put({ ...ASK, what: 'the question?' }); tick(30 * 24 * 60 * 60_000);
  const [, d] = put({ action: true, what: 'the chore' }); const events = app.store.eventCount(); const mark = app.pageMark();
  const pageOf = () => views.home(app.exceptions(), H);
  assert.doesNotMatch(pageOf(), /id="next"/);
  for (const who of [ann, seat('v', 'viewer'), seat('c', 'collector'), seat('r', 'reporter')]) for (const m of ['GET', 'POST']) assert.equal(next(who, q, m).status, 403, `${who.name} ${m}`);
  for (const bad of [undefined, '', 'T1', 'a1', 7, ['A1'], 'A1 ']) assert.equal(next(lead, bad).status, 400, JSON.stringify(bad));
  assert.equal(next(lead, 'A999').status, 409);
  assert.doesNotMatch(pageOf(), /id="next"/, 'nothing refused changed the page');
  assert.equal(app.pageMark(), mark);

  assert.deepEqual(next(host, q).body.next, { approval: q, ticket: t1, by: 'host', at: now() });
  let html = pageOf();
  assert.ok(html.indexOf('<h2>Next</h2>') > 0 && html.indexOf('<h2>Next</h2>') < html.indexOf(`id="${q}"`) && html.indexOf(`id="${q}"`) < html.indexOf('<h2>New today (1)</h2>'));
  assert.equal(html.split(`id="${q}"`).length, 2, 'moved up, not shown twice'); assert.match(html, /<a href="\/s\/host">host<\/a> put this on top, /);
  assert.equal(app.firstAdvisorAsk(), q); assert.equal(app.store.eventCount(), events, 'no event: nothing was decided'); assert.notEqual(app.pageMark(), mark, 'and an open page still hears of it');
  assert.equal(app.exceptions().waitingTotal, 1); assert.match(html, /<h1>1 thing waits on you<\/h1>/);

  assert.equal(next(H, d).status, 200); html = pageOf(); // one at a time
  assert.match(html, /You put this on top/); assert.ok(html.indexOf(`id="${d}"`) < html.indexOf(`id="${q}"`)); assert.equal(html.match(/<h2>Next<\/h2>/g).length, 1);
  assert.equal(next(lead, null).body.next, null); assert.doesNotMatch(pageOf(), /id="next"/);

  next(lead, q); assert.equal(app.api(H, 'POST', `/api/tickets/${t1}/decide`, { approval: q, choice: 'Yes' }).status, 200);
  assert.doesNotMatch(pageOf(), /id="next"/); assert.equal(next(lead, null, 'GET').body.next, null);
  assert.equal(next(lead, q).status, 409, 'an answered ask cannot come back on top');
});
