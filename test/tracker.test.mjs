/* tracker.test.mjs: the board read like an issue tracker (epic T242): the ask on every card (T243 to T247 are its
 * children). Each rule here was written as a test and seen to fail before it was built. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp } from '../src/app.mjs';
import * as views from '../src/views.mjs';

const H = { name: 'boss', role: 'human' };
const ASK = { what: 'publish to the public site?', options: ['Yes', 'No'], recommend: 'Yes', against: 'it cannot be unpublished' };

/* a board with no pager and no room; the foreman's token is named lead; project beta's lead is bob */
function rig(cfg = {}) {
  const clock = { t: Date.UTC(2030, 0, 1, 12, 0, 0) };
  const app = makeApp({ publicUrl: 'http://board.example:8150', wakeSettleSeconds: 0, ...cfg },
    { now: () => clock.t, fetch: async () => ({ ok: false, status: 404, json: async () => null }), log: () => {} });
  app.store.human.signinCode(H.name, clock.t);
  const tok = {};
  for (const [n, r] of [['lead', 'foreman'], ['ann', 'seat'], ['bob', 'seat'], ['cat', 'seat'], ['drill', 'reporter']]) tok[n] = app.store.tokens.mint(n, r, clock.t);
  for (const [name, lead] of [['alpha', null], ['beta', 'bob']]) assert.equal(app.api(H, 'POST', '/api/projects', { name, lead }).status, 200);
  const as = (n) => app.store.tokens.verify(tok[n]);
  views.setRefs(app.refHref);
  return { app, clock, as, tok };
}
const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const refused = (r, status, code) => { assert.equal(r.status, status, JSON.stringify(r.body)); if (code) assert.equal(r.body.code, code); return r.body; };
const home = (app) => { views.setRefs(app.refHref); return views.home(app.exceptions(), H); };
const page = (app, id) => { views.setRefs(app.refHref); return views.ticket({ ...app.card(app.S.tickets.get(id)), told: app.toldOf(id) }, app.store.eventsOf(id), app.exceptions().at, H); };

/* --- T244: the ask on every card --------------------------------------------------------------- */

test('T244: a card for his check says which ask the work answered, the latest one decided; none, nothing', () => {
  const { app, as } = rig();
  const open = (title) => ok(app.api(as('lead'), 'POST', '/api/tickets', { title, project: 'alpha', worker: 'ann', check: { kind: 'human' } })).ticket.id;
  const t1 = open('asked and done');
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t1}/claim`));
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t1}/ask`, ASK));
  ok(app.api(H, 'POST', `/api/tickets/${t1}/decide`, { approval: 'A1', choice: 'Yes' }));
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t1}/ask`, { ...ASK, what: 'and the second?' }));
  ok(app.api(H, 'POST', `/api/tickets/${t1}/decide`, { approval: 'A2', choice: 'No' }));
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t1}/done`, { evidence: 'published' }));
  const t2 = open('never asked');
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t2}/claim`));
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t2}/done`, { evidence: 'did it' }));
  const h = home(app);
  const cardOf = (id) => h.match(new RegExp(`<article class="card yours"[^>]*data-path="/api/tickets/${id}/check-result">[\\s\\S]*?</article>`))[0];
  assert.match(cardOf(t1), new RegExp(`>${t1} · on A2</a>`)); // the latest decided ask, not the first
  assert.doesNotMatch(cardOf(t2), / · on A/); // no ask, nothing said
  // an ask that was taken back answered nothing, so it is not the one named
  const t3 = open('asked then withdrew');
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t3}/claim`));
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t3}/ask`, ASK));
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t3}/withdraw`, { approval: 'A3', reason: 'settled elsewhere' }));
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t3}/done`, { evidence: 'did it' }));
  assert.doesNotMatch(home(app).match(new RegExp(`<article class="card yours"[^>]*data-path="/api/tickets/${t3}/check-result">[\\s\\S]*?</article>`))[0], / · on A/);
});
