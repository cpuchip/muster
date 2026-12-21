import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp } from '../src/app.mjs';
import { handle as mcpHandle } from '../src/mcp.mjs';
import { RULES } from '../src/state.mjs';
import { exportBackup, verifyBackup, restoreBackup } from '../src/backup.mjs';
import { openStore } from '../src/store.mjs';

const MIN = 60 * 1000;
const H = { name: 'boss', role: 'human' };

function rig() {
  const clock = { t: Date.UTC(2026, 11, 21, 2, 0, 0) };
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
    projects: ['alpha', 'beta', 'gamma'],
    ntfy: { url: 'https://ntfy.example', topic: 'test' },
    chillacks: { url: 'http://hub.example', from: 'muster' },
    wakeSettleSeconds: 0,
    wakeGapMinutes: 0,
    pageGapMinutes: 0,
  }, {
    now: () => clock.t,
    fetch: fetchFake,
    log: () => {},
  });
  const tokens = {
    lead: app.store.tokens.mint('lead', 'foreman', clock.t),
    bob: app.store.tokens.mint('bob', 'seat', clock.t),
    otherLead: app.store.tokens.mint('otherlead', 'seat', clock.t),
    ann: app.store.tokens.mint('ann', 'seat', clock.t),
    cat: app.store.tokens.mint('cat', 'seat', clock.t),
    stage: app.store.tokens.mint('stage', 'viewer', clock.t),
  };
  const as = (who) => app.store.tokens.verify(tokens[who]);
  assert.equal(app.api(as('lead'), 'POST', '/api/projects', { name: 'alpha', lead: null }).status, 200);
  assert.equal(app.api(as('lead'), 'POST', '/api/projects', { name: 'beta', lead: 'bob' }).status, 200);
  assert.equal(app.api(as('lead'), 'POST', '/api/projects', { name: 'gamma', lead: 'otherlead' }).status, 200);
  return { app, as, clock, sent };
}

function mcpCall(app, actor, name, args) {
  const res = mcpHandle(app, actor, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return JSON.parse(res.result.content[0].text);
}

test('T446: asker promotes own ask straight to human from lead or foreman stage; recommend/against and ready_for enforced', async () => {
  const { app, as, clock, sent } = rig();
  // beta has project lead bob
  const t1 = app.api(as('lead'), 'POST', '/api/tickets', { title: 'seat ask on led project', project: 'beta', worker: 'ann', check: { kind: 'human' } }).body.ticket.id;
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${t1}/claim`).status, 200);
  const a1 = app.api(as('ann'), 'POST', `/api/tickets/${t1}/ask`, {
    what: 'Ship the new default?',
    options: ['Ship it', 'Hold'],
  }).body.ticket.approval.id;
  assert.equal(app.S.tickets.get(t1).state, 'needs_lead');

  // Missing recommendation or reason against is still refused (400 bad_request)
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${t1}/promote`, { approval: a1 }).status, 400);
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${t1}/promote`, { approval: a1, recommend: 'Ship it' }).status, 400);
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${t1}/promote`, { approval: a1, recommend: 'Invalid', against: 'Risk' }).status, 400);
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${t1}/promote`, { approval: a1, recommend: 'Ship it', against: '   ' }).status, 400);
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${t1}/promote`, { approval: a1, recommend: 'Ship it', against: 'Could regress edge cases', ready_for: 'bogus' }).status, 400);

  // Valid promote by asker from lead stage goes straight to human with ready_for
  const p1 = app.api(as('ann'), 'POST', `/api/tickets/${t1}/promote`, {
    approval: a1,
    recommend: 'Ship it',
    against: 'Could regress edge cases',
    ready_for: 'phone',
  });
  assert.equal(p1.status, 200);
  assert.equal(p1.body.ticket.state, 'needs_human');
  assert.equal(p1.body.ticket.approval.to, 'human');
  assert.equal(p1.body.ticket.approval.promotedBy, 'ann');
  assert.equal(p1.body.ticket.approval.ready_for, 'phone');
  await app.tick();
  assert.equal(sent.ntfy.length, 1, 'asker-promoted decision pages the human');

  // Already with human -> 409 wrong_state
  const again = app.api(as('ann'), 'POST', `/api/tickets/${t1}/promote`, {
    approval: a1, recommend: 'Ship it', against: 'Again',
  });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, 'wrong_state');

  // Asker promotes own to-do from lead stage straight to human without recommend/against, and without paging
  const d2 = app.api(as('ann'), 'POST', `/api/tickets/${t1}/ask`, {
    action: true, what: 'Plug in the test cable', ready_for: 'office',
  }).body.ticket.asks.find((x) => x.action).id;
  const p2 = app.api(as('ann'), 'POST', `/api/tickets/${t1}/promote`, { approval: d2 });
  assert.equal(p2.status, 200);
  assert.equal(p2.body.ticket.asks.find((x) => x.id === d2).to, 'human');
  await app.tick();
  assert.equal(sent.ntfy.length, 1, 'to-do promoted to human does not buzz phone');

  // Asker promotes own ask from foreman stage straight to human via MCP muster_promote (alpha has no lead)
  const t2 = app.api(as('lead'), 'POST', '/api/tickets', { title: 'no-lead project ask', project: 'alpha', worker: 'ann', check: { kind: 'human' } }).body.ticket.id;
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${t2}/claim`).status, 200);
  const a3 = app.api(as('ann'), 'POST', `/api/tickets/${t2}/ask`, {
    what: 'Rotate the staging key?',
    options: ['Rotate', 'Keep'],
    recommend: 'Rotate',
    against: 'Active sessions reconnect once',
  }).body.ticket.approval.id;
  assert.equal(app.S.tickets.get(t2).state, 'needs_foreman');

  const mcpRes = mcpCall(app, as('ann'), 'muster_promote', { id: t2, approval: a3, ready_for: 'setup' });
  assert.equal(mcpRes.ok, true);
  assert.equal(mcpRes.ticket.state, 'needs_human');
  assert.equal(mcpRes.ticket.approval.to, 'human');
  assert.equal(mcpRes.ticket.approval.promotedBy, 'ann');
  assert.equal(mcpRes.ticket.approval.ready_for, 'setup');

  // RULES stays 14 and backup/restore replays identically
  assert.equal(RULES, 14);
  const bak = exportBackup(app.store, clock.t);
  const ver = verifyBackup(bak.text);
  assert.equal(ver.ok, true, ver.reason);
  const fresh = openStore();
  const rest = restoreBackup(bak.text, fresh);
  assert.equal(rest.ok, true, rest.reason);
  assert.equal(fresh.S.tickets.get(t1).state, 'needs_human');
  assert.equal(fresh.S.tickets.get(t2).approval.promotedBy, 'ann');
  fresh.close();
});

test('T446: project lead promotes from lead or foreman stage straight to human; other seats and other leads are refused', async () => {
  const { app, as, clock } = rig();
  const t1 = app.api(as('lead'), 'POST', '/api/tickets', { title: 'beta work', project: 'beta', worker: 'ann', check: { kind: 'human' } }).body.ticket.id;
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${t1}/claim`).status, 200);
  const a1 = app.api(as('ann'), 'POST', `/api/tickets/${t1}/ask`, {
    what: 'Deploy feature flag?',
    options: ['Yes', 'No'],
  }).body.ticket.approval.id;
  assert.equal(app.S.tickets.get(t1).state, 'needs_lead');

  // Bystander seat on same project, lead of a different project (gamma), and viewer are all refused with 403 role
  for (const who of ['cat', 'otherLead', 'stage']) {
    const r = app.api(as(who), 'POST', `/api/tickets/${t1}/promote`, {
      approval: a1, recommend: 'Yes', against: 'Risk',
    });
    assert.equal(r.status, 403, `${who} must be refused promote`);
    assert.equal(r.body.code, 'role');
  }

  // Project lead bob promotes from lead stage straight to human (still needs recommend + against)
  assert.equal(app.api(as('bob'), 'POST', `/api/tickets/${t1}/promote`, { approval: a1 }).status, 400);
  const pLead = app.api(as('bob'), 'POST', `/api/tickets/${t1}/promote`, {
    approval: a1, recommend: 'Yes', against: 'Extra config to maintain', ready_for: 'decision',
  });
  assert.equal(pLead.status, 200);
  assert.equal(pLead.body.ticket.state, 'needs_human');
  assert.equal(pLead.body.ticket.approval.to, 'human');
  assert.equal(pLead.body.ticket.approval.promotedBy, 'bob');

  // Auto-promote from lead -> foreman is unchanged, and then project lead bob can promote from foreman -> human
  const t2 = app.api(as('lead'), 'POST', '/api/tickets', { title: 'auto-promote check', project: 'beta', worker: 'ann', check: { kind: 'human' } }).body.ticket.id;
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${t2}/claim`).status, 200);
  const a2 = app.api(as('ann'), 'POST', `/api/tickets/${t2}/ask`, {
    what: 'Use new layout?',
    options: ['New', 'Old'],
    recommend: 'New',
    against: 'Users relearn shortcuts',
  }).body.ticket.approval.id;
  assert.equal(app.S.tickets.get(t2).state, 'needs_lead');

  clock.t += 61 * MIN;
  await app.tick();
  assert.equal(app.S.tickets.get(t2).state, 'needs_foreman', 'auto-promote still steps lead -> foreman after 1h');

  // Bystander and other project lead are still refused at foreman stage
  assert.equal(app.api(as('cat'), 'POST', `/api/tickets/${t2}/promote`, { approval: a2 }).status, 403);
  assert.equal(app.api(as('otherLead'), 'POST', `/api/tickets/${t2}/promote`, { approval: a2 }).status, 403);

  // Ordinary asker cannot pass quiet: true on promote (403 role)
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${t2}/promote`, { approval: a2, quiet: true }).status, 403);

  // Project lead bob promotes from foreman stage straight to human
  const pFromForeman = app.api(as('bob'), 'POST', `/api/tickets/${t2}/promote`, { approval: a2, ready_for: 'quiet' });
  assert.equal(pFromForeman.status, 200);
  assert.equal(pFromForeman.body.ticket.state, 'needs_human');
  assert.equal(pFromForeman.body.ticket.approval.to, 'human');
  assert.equal(pFromForeman.body.ticket.approval.ready_for, 'quiet');

  // Ticket worker cannot promote an ask filed by someone else (e.g. project lead bob) on that ticket
  const aBob = app.api(as('bob'), 'POST', `/api/tickets/${t2}/ask`, {
    what: 'Lead question?', options: ['Yes', 'No'], recommend: 'Yes', against: 'Cost',
  }).body.ticket.asks.find((x) => x.by === 'bob').id;
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${t2}/promote`, { approval: aBob }).status, 403);

  // --own token promotes its own ask on its own ticket (200) and gets 404 on a foreign ticket
  const ownTok = app.store.tokens.verify(app.store.tokens.mint('walled', 'seat', clock.t, { scope: 'own' }));
  const tOwn = app.api(ownTok, 'POST', '/api/tickets', { title: 'walled work', project: 'alpha' }).body.ticket.id;
  assert.equal(app.api(ownTok, 'POST', `/api/tickets/${tOwn}/claim`).status, 200);
  const aOwn = app.api(ownTok, 'POST', `/api/tickets/${tOwn}/ask`, {
    what: 'Own question?', options: ['Go', 'Wait'], recommend: 'Go', against: 'Delay',
  }).body.ticket.approval.id;
  assert.equal(app.api(ownTok, 'POST', `/api/tickets/${t2}/promote`, { approval: aBob }).status, 404);
  const pOwn = app.api(ownTok, 'POST', `/api/tickets/${tOwn}/promote`, { approval: aOwn, ready_for: 'phone' });
  assert.equal(pOwn.status, 200);
  assert.equal(pOwn.body.ticket.state, 'needs_human');
  assert.equal(pOwn.body.ticket.approval.to, 'human');
});

test('T446: foreman keeps every power and auto-promote still climbs lead -> foreman -> human', async () => {
  const { app, as, clock } = rig();
  // Foreman promotes foreman-stage ask to human
  const t1 = app.api(as('lead'), 'POST', '/api/tickets', { title: 'foreman promote', project: 'alpha', worker: 'cat', check: { kind: 'human' } }).body.ticket.id;
  assert.equal(app.api(as('cat'), 'POST', `/api/tickets/${t1}/claim`).status, 200);
  const a1 = app.api(as('cat'), 'POST', `/api/tickets/${t1}/ask`, { what: 'Archive logs?', options: ['Yes', 'No'] }).body.ticket.approval.id;
  assert.equal(app.S.tickets.get(t1).state, 'needs_foreman');
  assert.equal(app.api(as('lead'), 'POST', `/api/tickets/${t1}/promote`, { approval: a1 }).status, 400);
  const pf = app.api(as('lead'), 'POST', `/api/tickets/${t1}/promote`, { approval: a1, recommend: 'Yes', against: 'Less history online', ready_for: 'time' });
  assert.equal(pf.status, 200);
  assert.equal(pf.body.ticket.state, 'needs_human');
  assert.equal(pf.body.ticket.approval.ready_for, 'time');

  // Auto-promote climbs lead -> foreman (1h) -> human (4h more) unchanged
  const t2 = app.api(as('lead'), 'POST', '/api/tickets', { title: 'clock climb', project: 'beta', worker: 'cat', check: { kind: 'human' } }).body.ticket.id;
  assert.equal(app.api(as('cat'), 'POST', `/api/tickets/${t2}/claim`).status, 200);
  app.api(as('cat'), 'POST', `/api/tickets/${t2}/ask`, { what: 'Auto climb?', options: ['Yes', 'No'], recommend: 'Yes', against: 'None' });
  assert.equal(app.S.tickets.get(t2).state, 'needs_lead');
  clock.t += 61 * MIN;
  await app.tick();
  assert.equal(app.S.tickets.get(t2).state, 'needs_foreman');
  clock.t += 241 * MIN;
  await app.tick();
  assert.equal(app.S.tickets.get(t2).state, 'needs_human');
});
