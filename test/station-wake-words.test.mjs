import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeServer } from '../src/server.mjs';

const WORDS = 'WORDS_FOR_THE_SEAT_3310';
const LOOSE = 'WORDS_WITHOUT_A_TICKET_3311';

test('a shared station sees that a seat was told, about what and when, never the words it was sent', async () => {
  const srv = makeServer({ db: ':memory:' });
  const { app } = srv;
  const { port } = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  try {
    app.store.tokens.mint('router', 'foreman');
    app.store.tokens.mint('painter', 'seat');
    const router = { name: 'router', role: 'foreman' };
    assert.equal(app.api(router, 'POST', '/api/projects', { name: 'garden' }).body.ok, true);
    const id = app.api(router, 'POST', '/api/tickets', { title: 'Paint the gate', project: 'garden', worker: 'painter' }).body.ticket.id;
    app.store.inbox.push('painter', { ticket: id, kind: 'later_feature', text: WORDS }, Date.now());
    app.store.inbox.push('painter', { ticket: null, kind: 'no_ticket', text: LOOSE }, Date.now());

    const signIn = async (station) => {
      const code = app.store.human.signinCode('owner', Date.now(), undefined, { station });
      const r = await fetch(base + '/signin', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base }, body: new URLSearchParams({ code }) });
      return r.headers.getSetCookie().map((c) => c.split(';')[0]).filter((c) => !c.endsWith('=')).join('; ');
    };
    const own = await signIn(false);
    const station = await signIn(true);
    const get = async (path, cookie) => {
      const r = await fetch(base + path, { headers: { cookie } });
      assert.equal(r.status, 200, path);
      return r.text();
    };

    for (const path of ['/s/painter', `/t/${id}`, `/api/tickets/${id}`]) {
      assert.ok((await get(path, own)).includes(WORDS), `the owner's own screen keeps the words at ${path}`);
      const seen = await get(path, station);
      assert.ok(!seen.includes(WORDS), `a station gets no words at ${path}`);
      assert.ok(seen.includes('later_feature'), `a station still sees the kind at ${path}`);
    }
    assert.ok((await get('/s/painter', own)).includes(LOOSE));
    const seat = await get('/s/painter', station);
    assert.ok(!seat.includes(LOOSE));
    assert.ok(seat.includes('no_ticket') && !seat.includes('What it was sent'), 'and no empty box to open');
  } finally {
    srv.server?.closeAllConnections?.();
    await srv.close();
  }
});
