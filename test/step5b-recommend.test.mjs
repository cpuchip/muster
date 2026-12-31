import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeServer } from '../src/server.mjs';
import { RULES } from '../src/state.mjs';
import { buildShipSnapshot, SHIP_JS } from '../src/ship.mjs';
import { buildAsksSnapshot, CALL_JS } from '../src/call.mjs';
import * as views from '../src/views.mjs';

test('step5b point 1: changed recommendation names who recommends on Bridge, Projects, Call, and Short list', async () => {
  assert.equal(RULES, 17);
  let clock = 1798170000000;
  const srv = makeServer({ callScreen: { enabled: true } }, { now: () => clock });
  const app = srv.app;
  const H = { name: 'owner1', role: 'human' };
  const F = { name: 'lead1', role: 'foreman' };
  const W = { name: 'crew1', role: 'seat' };
  app.store.tokens.mint('lead1', 'foreman', clock);
  app.store.tokens.mint('crew1', 'seat', clock);
  app.api(H, 'POST', '/api/projects', { name: 'Yard', lead: 'lead1' });
  const t = app.api(F, 'POST', '/api/tickets', { title: 'Ship check', why: 'w', project: 'Yard', worker: 'crew1' }).body.ticket;
  app.api(W, 'POST', `/api/tickets/${t.id}/claim`, {});
  const askRes = app.api(W, 'POST', `/api/tickets/${t.id}/ask`, {
    what: 'Ship now or keep testing?',
    why: 'Need another pass',
    against: 'Hold could delay launch',
    options: ['Keep testing', 'Ship now'],
    recommend: 'Keep testing',
  });
  assert.equal(askRes.status, 200);
  const askId = askRes.body.ticket.approval.id;

  // Promoter changes recommendation to Ship now and takes it to the human.
  assert.equal(app.api(F, 'POST', `/api/tickets/${t.id}/promote`, { approval: askId, recommend: 'Ship now' }).status, 200);
  assert.equal(app.api(F, 'POST', `/api/tickets/${t.id}/promote`, { approval: askId, recommend: 'Ship now' }).status, 200);

  // 1. Call snapshot and Bridge snapshot carry honest attribution.
  const callSnap = buildAsksSnapshot(app, []);
  const callCard = callSnap.waiting.find((c) => c.id === askId);
  assert.ok(callCard);
  assert.equal(callCard.forSeat, 'crew1');
  assert.equal(callCard.recommendSeat, 'lead1');
  assert.equal(callCard.askedRecommend, 'Keep testing');
  assert.equal(callCard.recommend, 'Ship now');

  const shipSnap = buildShipSnapshot(app, null, { humanName: 'owner1', callEnabled: false });
  const bridgeCard = shipSnap.asks.items.find((c) => c.id === askId);
  assert.ok(bridgeCard);
  assert.equal(bridgeCard.forSeat, 'crew1');
  assert.equal(bridgeCard.recommendSeat, 'lead1');
  assert.equal(bridgeCard.askedRecommend, 'Keep testing');

  const projYard = shipSnap.projects.find((p) => p.name === 'Yard');
  const projCard = projYard && projYard.asks.find((c) => c.id === askId);
  assert.ok(projCard);
  assert.equal(projCard.forSeat, 'crew1');
  assert.equal(projCard.recommendSeat, 'lead1');
  assert.equal(projCard.askedRecommend, 'Keep testing');

  // 2. Short list (/) names who recommends instead of generic RECOMMENDED.
  const homeHtml = views.home(app.exceptions(), { ...H, ownScreen: true }, { transportOk: true });
  assert.ok(homeHtml.includes('RECOMMENDED BY lead1'), 'Short list button tag must name lead1');
  assert.ok(homeHtml.includes('lead1 recommends "Ship now"'), 'Short list note must name lead1');

  // 3. Client bundles parse and use recommendSeat.
  new Function(SHIP_JS);
  new Function(CALL_JS);
  assert.ok(SHIP_JS.includes('recommendSeat'));
  assert.ok(CALL_JS.includes('recommendSeat'));
});
