import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { makeServer } from '../src/server.mjs';
import { RULES } from '../src/state.mjs';

function req(port, method, reqPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const raw = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const h = { ...headers };
    if (raw !== null && !h['Content-Type']) h['Content-Type'] = 'application/json';
    if (raw !== null) h['Content-Length'] = Buffer.byteLength(raw);
    const r = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    r.on('error', reject);
    if (raw !== null) r.write(raw);
    r.end();
  });
}

async function signIn(port, srv, name = 'owner1', clock = Date.now(), opts = {}) {
  const code = srv.app.store.human.signinCode(name, clock, undefined, opts);
  const r = await req(port, 'POST', '/signin', {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `code=${encodeURIComponent(code)}`,
  });
  assert.equal(r.status, 303);
  const sc = r.headers['set-cookie'];
  const cookie = (Array.isArray(sc) ? sc[0] : sc).split(';')[0];
  const rawVal = cookie.split('=')[1];
  const info = srv.app.store.human.sessionInfo(rawVal);
  return { cookie, sid: info.sid, info };
}

test('shared station allowlist: reads rooms and tickets, writes notes, touches, and signs itself out; other routes answer 403 station', async () => {
  assert.equal(RULES, 16);
  let clock = 1798173000000;
  const srv = makeServer({ stationIdleMs: 5000, callScreen: { enabled: true } }, { now: () => clock });
  const app = srv.app;
  const H = { name: 'owner1', role: 'human' };
  const F = { name: 'lead1', role: 'foreman' };
  const W = { name: 'crew1', role: 'seat' };
  app.store.tokens.mint('lead1', 'foreman', clock);
  app.store.tokens.mint('crew1', 'seat', clock);
  app.api(H, 'POST', '/api/projects', { name: 'Deck', lead: 'lead1' });
  const t = app.api(F, 'POST', '/api/tickets', { title: 'Deck note test', why: 'w', project: 'Deck', worker: 'crew1' }).body.ticket;

  const { port } = await srv.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  try {
    const own = await signIn(port, srv, 'owner1', clock, { station: false });
    const station = await signIn(port, srv, 'owner1', clock, { station: true });
    const feedTok = app.store.tokens.mint('spin-desk', 'call_feed', clock);

    // Pair a House screen from own screen.
    const p1 = await req(port, 'POST', '/house/pair/start', { headers: { Origin: origin }, body: { name: 'Spare' } });
    const ap = await req(port, 'POST', `/api/house-screens/pair/${p1.json.requestId}/approve`, {
      headers: { Cookie: own.cookie, Origin: origin },
      body: { code: p1.json.code, name: 'Spare', room: 'bridge' },
    });
    assert.equal(ap.status, 200);
    const spareId = ap.json.screen.id;

    // Allowed reads on a station: the five rooms, tickets, projects, crew, reports, canvas notice.
    for (const p of ['/ship', '/ship/bridge', '/ship/logs', '/ship/projects', '/ship/engineering', '/ship/crew', '/api/ship/state', '/', '/tickets', `/t/${t.id}`, '/p', '/p/Deck', '/crew', '/s/crew1', '/reports', '/canvas', '/call', '/api/tickets', `/api/tickets/${t.id}`]) {
      const r = await req(port, 'GET', p, { headers: { Cookie: station.cookie } });
      assert.equal(r.status, 200, `station GET ${p} should be 200, got ${r.status}`);
    }

    // Allowed writes on a station: touch and note.
    const touchR = await req(port, 'POST', '/api/ship/touch', { headers: { Cookie: station.cookie, Origin: origin }, body: {} });
    assert.equal(touchR.status, 200);
    const noteR = await req(port, 'POST', `/api/tickets/${t.id}/note`, { headers: { Cookie: station.cookie, Origin: origin }, body: { text: 'Checked on station' } });
    assert.equal(noteR.status, 200);

    // Non-allowed pages and APIs (including any future unlisted route) answer 403 station.
    const refusedPages = ['/screens', '/house-screens', '/usage', '/sessions', '/grants', '/new', '/future-owner-page'];
    for (const p of refusedPages) {
      const r = await req(port, 'GET', p, { headers: { Cookie: station.cookie } });
      assert.equal(r.status, 403, `station GET ${p} must be 403, got ${r.status}`);
      assert.ok(r.text.includes('Do this on your own screen'), `station GET ${p} wording`);
    }

    const refusedApis = [
      ['GET', '/house-screens.js'],
      ['GET', '/house-screens.css'],
      ['GET', '/api/screens'],
      ['POST', '/api/screens/move', { screen: 'Spare', room: 'logs' }],
      ['POST', `/api/screens/${own.sid}/name`, { name: 'Renamed' }],
      ['GET', '/api/house-screens'],
      ['POST', `/api/house-screens/${spareId}/name`, { name: 'Renamed' }],
      ['POST', `/api/house-screens/${spareId}/room`, { room: 'logs' }],
      ['POST', `/api/house-screens/${spareId}/share`, { title: 't', body: 'b' }],
      ['POST', `/api/house-screens/${spareId}/unshare`, {}],
      ['POST', `/api/house-screens/${spareId}/revoke`, {}],
      ['GET', '/api/usage'],
      ['GET', '/api/passkeys'],
      ['POST', '/api/passkeys/register/start', { name: 'key1' }],
      ['POST', '/api/passkeys/register/finish', {}],
      ['POST', '/api/passkeys/stepup/start', {}],
      ['POST', '/api/passkeys/pk_0000000000000000/rename', { name: 'key1' }],
      ['POST', '/api/passkeys/pk_0000000000000000/revoke', {}],
      ['POST', `/api/sessions/${own.sid}/revoke`, {}],
      ['POST', '/api/signout-all', {}],
      ['POST', '/api/grants', { kind: 'deploy', scope: 'all' }],
      ['POST', '/api/claude-auth/box1/start', {}],
      ['POST', '/api/projects', { name: 'NewProj' }],
      ['POST', '/api/tickets', { title: 'x', project: 'Deck' }],
      ['POST', `/api/tickets/${t.id}/defer`, { when: 'later' }],
      ['POST', `/api/tickets/${t.id}/cancel`, { reason: 'no' }],
      ['POST', '/api/future-unlisted-action', {}],
    ];
    for (const [m, p, b] of refusedApis) {
      const r = await req(port, 'POST' === m ? 'POST' : 'GET', p, {
        headers: { Cookie: station.cookie, ...(m === 'POST' ? { Origin: origin } : {}) },
        body: b,
      });
      assert.equal(r.status, 403, `station ${m} ${p} must be 403, got ${r.status}`);
      assert.equal(r.json && r.json.code, 'station', `station ${m} ${p} code must be station`);
      assert.ok((r.json && r.json.message || '').includes('Do this on your own screen'), `station ${m} ${p} message`);
    }

    // Voice token (call_feed) keeps its screen list and move access.
    assert.equal((await req(port, 'GET', '/api/screens', { headers: { Authorization: `Bearer ${feedTok}` } })).status, 200);
    assert.equal((await req(port, 'POST', '/api/screens/move', { headers: { Authorization: `Bearer ${feedTok}` }, body: { screen: 'Spare', room: 'logs' } })).status, 200);

    // Owner's own screen keeps access to owner pages and APIs.
    for (const p of ['/screens', '/usage', '/sessions', '/grants', '/api/screens', '/api/passkeys']) {
      assert.equal((await req(port, 'GET', p, { headers: { Cookie: own.cookie } })).status, 200, `own GET ${p}`);
    }

    // Station signs itself out only; owner's own screen stays signed in.
    const so = await req(port, 'POST', '/api/signout', { headers: { Cookie: station.cookie, Origin: origin }, body: {} });
    assert.equal(so.status, 200);
    assert.equal((await req(port, 'GET', '/api/ship/state', { headers: { Cookie: station.cookie } })).status, 401);
    assert.equal((await req(port, 'GET', '/api/ship/state', { headers: { Cookie: own.cookie } })).status, 200);
  } finally {
    await srv.close();
  }
});

test('shared station decisions: plain option allowed, option carrying a board effect or ticket end refused with 403 station', async () => {
  let clock = 1798174000000;
  const srv = makeServer({ stationIdleMs: 5000, callScreen: { enabled: true } }, { now: () => clock });
  const app = srv.app;
  const H = { name: 'owner1', role: 'human' };
  const F = { name: 'lead1', role: 'foreman' };
  const W = { name: 'crew1', role: 'seat' };
  app.store.tokens.mint('lead1', 'foreman', clock);
  app.store.tokens.mint('crew1', 'seat', clock);
  app.store.tokens.mint('rev1', 'seat', clock);
  app.api(H, 'POST', '/api/projects', { name: 'Deck', lead: 'lead1' });

  const makeAskTicket = () => {
    const t = app.api(F, 'POST', '/api/tickets', { title: 'Choice with effect', why: 'w', project: 'Deck', worker: 'crew1' }).body.ticket;
    app.api(W, 'POST', `/api/tickets/${t.id}/claim`, {});
    const ask = app.api(W, 'POST', `/api/tickets/${t.id}/ask`, {
      what: 'Proceed with review or keep working?',
      why: 'Ready for choice',
      against: 'Could wait',
      options: ['Keep working', 'Ship with review'],
      recommend: 'Keep working',
      effects: { 'Ship with review': { reviewer: 'rev1' } },
    }).body.ticket.approval;
    app.api(F, 'POST', `/api/tickets/${t.id}/promote`, { approval: ask.id });
    app.api(F, 'POST', `/api/tickets/${t.id}/promote`, { approval: ask.id });
    return { t, ask };
  };

  const { t: t1, ask: a1 } = makeAskTicket();
  const { t: t2, ask: a2 } = makeAskTicket();

  const { port } = await srv.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  try {
    const own = await signIn(port, srv, 'owner1', clock, { station: false });
    const station = await signIn(port, srv, 'owner1', clock, { station: true });

    // Station cannot pick an option carrying an effect.
    const effRes = await req(port, 'POST', `/api/tickets/${t1.id}/decide`, {
      headers: { Cookie: station.cookie, Origin: origin },
      body: { approval: a1.id, choice: 'Ship with review' },
    });
    assert.equal(effRes.status, 403);
    assert.equal(effRes.json.code, 'station');
    assert.ok(effRes.json.message.includes('Do this on your own screen'));

    // Station cannot end the ticket via decide.
    const endRes = await req(port, 'POST', `/api/tickets/${t1.id}/decide`, {
      headers: { Cookie: station.cookie, Origin: origin },
      body: { approval: a1.id, choice: 'Keep working', ends: true },
    });
    assert.equal(endRes.status, 403);
    assert.equal(endRes.json.code, 'station');

    // Station CAN pick a plain option with no effect.
    const plainRes = await req(port, 'POST', `/api/tickets/${t1.id}/decide`, {
      headers: { Cookie: station.cookie, Origin: origin },
      body: { approval: a1.id, choice: 'Keep working' },
    });
    assert.equal(plainRes.status, 200);

    // Owner's own screen CAN pick the effect-carrying option.
    const ownEffRes = await req(port, 'POST', `/api/tickets/${t2.id}/decide`, {
      headers: { Cookie: own.cookie, Origin: origin },
      body: { approval: a2.id, choice: 'Ship with review' },
    });
    assert.equal(ownEffRes.status, 200);

    // Station pages omit own-screen controls and render effect options as non-buttons.
    const stShip = await req(port, 'GET', '/ship', { headers: { Cookie: station.cookie } });
    assert.equal(stShip.text.includes('href="/screens"'), false);
    const stCall = await req(port, 'GET', '/call', { headers: { Cookie: station.cookie } });
    assert.equal(stCall.text.includes('id="say-form"'), false);
    assert.equal(stCall.text.includes('id="btn-signout-all"'), false);
    const stHome = await req(port, 'GET', '/', { headers: { Cookie: station.cookie } });
    assert.equal(stHome.text.includes('<a href="/grants"'), false);
    assert.equal(stHome.text.includes('<a href="/usage"'), false);
    assert.equal(stHome.text.includes('<a href="/new"'), false);
    assert.equal(stHome.text.includes('data-pick="Ship with review"'), false);
  } finally {
    await srv.close();
  }
});

test('shared station sign in again: stays a station and never grants own-screen access', async () => {
  let clock = 1798175000000;
  const srv = makeServer({ stationIdleMs: 5000, callScreen: { enabled: true } }, { now: () => clock });
  const { port } = await srv.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  try {
    const own = await signIn(port, srv, 'owner1', clock, { station: false });
    const station = await signIn(port, srv, 'owner1', clock, { station: true });

    // Redeeming a one-time link from a station browser produces a station session, not an own-screen session.
    const linkCode = srv.app.store.human.signinCode('owner1', clock, undefined, { station: false });
    const reSign = await req(port, 'POST', '/signin', {
      headers: { Cookie: station.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `code=${encodeURIComponent(linkCode)}`,
    });
    assert.equal(reSign.status, 303);
    assert.equal(reSign.headers.location, '/ship');
    const sc = reSign.headers['set-cookie'];
    const newCookie = (Array.isArray(sc) ? sc[0] : sc).split(';')[0];
    const newInfo = srv.app.store.human.sessionInfo(newCookie.split('=')[1]);
    assert.equal(newInfo.isStation, true);

    // The re-signed-in station still gets 403 station on own-screen routes.
    const afterGrants = await req(port, 'GET', '/grants', { headers: { Cookie: newCookie } });
    assert.equal(afterGrants.status, 403);
    const afterPk = await req(port, 'POST', '/api/passkeys/register/start', {
      headers: { Cookie: newCookie, Origin: origin },
      body: { name: 'x' },
    });
    assert.equal(afterPk.status, 403);
    assert.equal(afterPk.json.code, 'station');

    // Locked station cannot sign out other sessions via /api/signout-all.
    clock += 10_000;
    const lockSoAll = await req(port, 'POST', '/api/signout-all', {
      headers: { Cookie: newCookie, Origin: origin },
      body: {},
    });
    assert.ok(lockSoAll.status === 401 || lockSoAll.status === 403);
    assert.equal((await req(port, 'GET', '/api/ship/state', { headers: { Cookie: own.cookie } })).status, 200);
  } finally {
    await srv.close();
  }
});
