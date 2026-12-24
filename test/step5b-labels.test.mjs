import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeServer } from '../src/server.mjs';
import { buildShipSnapshot, SHIP_JS } from '../src/ship.mjs';

test('step5b point 3: project with claimed work shows active state and never-seen watcher never says Quiet', async () => {
  let clock = 1798172000000;
  const srv = makeServer({
    watchers: { boxes: [{ box: 'box-b', token: 'watcher-b', watcher: 'stall-watch', everyMinutes: 5, graceMinutes: 20 }] },
  }, { now: () => clock });
  const app = srv.app;
  const H = { name: 'owner1', role: 'human' };
  const F = { name: 'lead1', role: 'foreman' };
  const W = { name: 'crew1', role: 'seat' };
  app.store.tokens.mint('lead1', 'foreman', clock);
  app.store.tokens.mint('crew1', 'seat', clock);
  app.api(H, 'POST', '/api/projects', { name: 'Bridge', lead: 'lead1' });

  // Claimed ticket with a stale lease (past 30 min) and no notes: still active open work in Bridge!
  const t = app.api(F, 'POST', '/api/tickets', { title: 'Deck task', why: 'w', project: 'Bridge', worker: 'crew1' }).body.ticket;
  app.api(W, 'POST', `/api/tickets/${t.id}/claim`, {});
  clock += 35 * 60 * 1000;

  const snap = buildShipSnapshot(app, null, { humanName: 'owner1', callEnabled: false });
  const bridgeProj = snap.projects.find((p) => p.name === 'Bridge');
  assert.ok(bridgeProj);
  assert.equal(bridgeProj.open, 1);
  assert.ok(bridgeProj.notes.some((n) => n.ticketId === t.id), 'claimed/stale ticket must appear in project active work');

  // Watcher that never checked in must NOT have status "quiet".
  const svc = snap.engineering.services.find((s) => s.name === 'stall-watch');
  assert.ok(svc);
  assert.equal(svc.status, 'never_seen');

  const boxB = snap.engineering.machines.find((m) => m.name === 'box-b');
  assert.ok(boxB);
  assert.equal(boxB.watchersNeverSeen, 1);
  assert.equal(boxB.status, 'never_seen');

  new Function(SHIP_JS);
  assert.ok(SHIP_JS.includes('Open work is waiting on your answer above.'));
  assert.ok(SHIP_JS.includes('Never checked in'));
});
