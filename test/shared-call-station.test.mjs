import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeServer } from '../src/server.mjs';
import { buildOutwardPayload } from '../src/outward.mjs';

const t0 = Date.parse('2026-12-28T10:00:00Z');

async function boot() {
  const dir = mkdtempSync(join(tmpdir(), 'muster-shared-call-station-'));
  const srv = makeServer(
    { db: join(dir, 'b.db'), humanRequireMeshOrHttps: false, sharedProjects: ['Open'] },
    { now: () => t0, log: () => {} },
  );
  const { port } = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  const s = srv.app.store;
  const alice = s.tokens.mint('Alice', 'seat', t0);
  const bob = s.tokens.mint('Bob', 'seat', t0);
  const cora = s.tokens.mint('Cora', 'foreman', t0);
  const out = s.tokens.mint('Guest', 'outward', t0);
  const owner = s.human.redeem(s.human.signinCode('Owner', t0), t0, undefined, { label: 'Desk' }).session;
  const station = s.human.redeem(s.human.signinCode('Owner', t0, undefined, { station: true }), t0, undefined, { label: 'Hall' }).session;

  const go = async (method, path, headers, body) => {
    const r = await fetch(base + path, {
      method,
      headers: { ...headers, Origin: base, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'manual',
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json };
  };

  const C = (x) => ({ Cookie: `muster_session=${x}` });
  const T = (x) => ({ Authorization: `Bearer ${x}` });

  srv.app.act({ name: 'Owner', role: 'human' }, { kind: 'project_set', name: 'Open', lead: 'Alice' });
  const opened = srv.app.act({ name: 'Cora', role: 'foreman' }, {
    kind: 'open', title: 'Joint work', why: 'w', project: 'Open', worker: 'Alice', reviewer: 'Bob', check: { kind: 'review' },
  });
  assert.equal(opened.ok, true);
  const id = opened.ticket.id;
  const sh = await go('POST', `/api/tickets/${id}/set`, T(cora), { fields: { shared: true, shared_title: 'Joint work' } });
  assert.equal(sh.status, 200);

  return { srv, id, out, owner, station, go, C, T, alice, bob, cora };
}

test('call note with audience shared is refused and never leaves in outward payload', async () => {
  const { srv, id, out, owner, go, C, T } = await boot();
  try {
    const r = await go('POST', `/api/tickets/${id}/note`, C(owner), {
      text: 'PRIVATE CALL WORDS',
      call: true,
      audience: 'shared',
    });
    assert.equal(r.status, 400);
    assert.equal(r.json?.ok, false);
    assert.match(String(r.json?.message || ''), /call/i);

    const outward = await go('GET', '/api/outward', T(out));
    assert.equal(outward.status, 200);
    const notes = outward.json.lines.flatMap((l) => l.notes.map((n) => n.text));
    assert.deepEqual(notes, []);

    // Defense-in-depth: even if an event in storage carried both call:true and audience:'shared',
    // buildOutwardPayload never emits a call note outward.
    const fakeTickets = new Map([
      ['T1', { id: 'T1', project: 'Open', state: 'claimed', shared: true, shared_ref: '0123456789abcdef', shared_title: 'Joint work' }],
    ]);
    const payload = buildOutwardPayload(
      { tickets: fakeTickets },
      () => [
        { seq: 1, kind: 'note', audience: 'shared', call: true, text: 'LEAKED CALL' },
        { seq: 2, kind: 'note', audience: 'shared', text: 'OK SHARED' },
      ],
      new Set(['Open']),
      t0,
    );
    assert.deepEqual(payload.lines[0].notes, [{ text: 'OK SHARED' }]);
  } finally {
    await srv.close();
  }
});

test('shared station cannot post a shared note and does not see the audience control', async () => {
  const { srv, id, out, owner, station, go, C, T } = await boot();
  try {
    const refused = await go('POST', `/api/tickets/${id}/note`, C(station), {
      text: 'FROM THE HALL',
      audience: 'shared',
    });
    assert.equal(refused.status, 403);
    assert.equal(refused.json?.code, 'station');

    const outward = await go('GET', '/api/outward', T(out));
    assert.equal(outward.status, 200);
    assert.deepEqual(outward.json.lines.flatMap((l) => l.notes.map((n) => n.text)), []);

    // Plain in-house note from a station still succeeds.
    const plain = await go('POST', `/api/tickets/${id}/note`, C(station), {
      text: 'plain from the hall',
    });
    assert.equal(plain.status, 200);

    // Station ticket page omits the audience control and Keep in house button; owner page keeps audience control.
    const stationPage = await go('GET', `/t/${id}`, C(station));
    assert.equal(stationPage.status, 200);
    assert.equal(/name="audience"/.test(stationPage.text), false);
    assert.equal(/data-aud="shared"/.test(stationPage.text), false);
    assert.equal(/Keep in house/.test(stationPage.text), false);

    const ownerPage = await go('GET', `/t/${id}`, C(owner));
    assert.equal(ownerPage.status, 200);
    assert.equal(/name="audience"/.test(ownerPage.text), true);
    assert.equal(/data-aud="shared"/.test(ownerPage.text), true);
  } finally {
    await srv.close();
  }
});
