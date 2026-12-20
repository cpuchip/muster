import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeApp } from '../src/app.mjs';
import { makeServer } from '../src/server.mjs';
import { TOKEN_ROLES } from '../src/store.mjs';
import { exportBackup } from '../src/backup.mjs';

const T0 = Date.parse('2026-12-20T18:00:00Z');

test('T432 viewer role: in TOKEN_ROLES, reads tickets/projects/holdings, refused every write (403 role), never touched as a seat or listed in seatNames', async () => {
  assert.ok(TOKEN_ROLES.includes('viewer'), 'TOKEN_ROLES must include viewer');

  let t = T0;
  const app = makeApp({}, { now: () => t });
  const leadTok = app.store.tokens.mint('lead', 'foreman', t);
  const annTok = app.store.tokens.mint('ann', 'seat', t);
  const bobTok = app.store.tokens.mint('bob', 'seat', t);
  const viewerTok = app.store.tokens.mint('stage-board', 'viewer', t);
  const as = (tok) => app.store.tokens.verify(tok);
  const lead = as(leadTok);
  const ann = as(annTok);
  const bob = as(bobTok);
  const viewer = as(viewerTok);
  assert.deepEqual(viewer, { name: 'stage-board', role: 'viewer' });

  // --own scope is for seat tokens only, never viewer
  assert.throws(() => app.store.tokens.mint('stage-own', 'viewer', t, { scope: 'own' }), /seat/);

  // Seed a project, a ticket (plus a blind ticket with a sealed reader note), and a holding
  assert.equal(app.api(lead, 'POST', '/api/projects', { name: 'Room', lead: 'ann' }).status, 200);
  const opened = app.api(lead, 'POST', '/api/tickets', { title: 'Paint the stage', project: 'Room', worker: 'ann' });
  assert.equal(opened.status, 200);
  const tid = opened.body.ticket.id;
  assert.equal(app.api(ann, 'POST', `/api/tickets/${tid}/claim`).status, 200);

  const blindOpen = app.api(lead, 'POST', '/api/tickets', {
    title: 'Blind check',
    project: 'Room',
    worker: 'ann',
    reviewer: 'lead',
    readers: ['bob'],
    blind: true,
    check: { kind: 'review' },
  });
  assert.equal(blindOpen.status, 200);
  const btid = blindOpen.body.ticket.id;
  assert.equal(app.api(bob, 'POST', `/api/tickets/${btid}/note`, { text: 'sealed-secret-review', read: true }).status, 200);

  assert.equal(app.api(lead, 'POST', '/api/holdings', { resource: 'box-a-gpu', holder: 'ann', terms: 'test', until: t + 3600_000 }).status, 200);

  // Allowed GET endpoints for viewer
  const rTickets = app.api(viewer, 'GET', '/api/tickets');
  assert.equal(rTickets.status, 200);
  assert.equal(rTickets.body.ok, true);
  assert.ok(rTickets.body.tickets.some((x) => x.id === tid));

  const rTicketsOpen = app.api(viewer, 'GET', '/api/tickets?open=1');
  assert.equal(rTicketsOpen.status, 200);
  assert.ok(rTicketsOpen.body.tickets.some((x) => x.id === tid));

  const rOne = app.api(viewer, 'GET', `/api/tickets/${tid}`);
  assert.equal(rOne.status, 200);
  assert.equal(rOne.body.ticket.id, tid);

  // Sealed blind notes remain sealed from viewer
  const rBlind = app.api(viewer, 'GET', `/api/tickets/${btid}`);
  assert.equal(rBlind.status, 200);
  const sealedNote = rBlind.body.events.find((e) => e.kind === 'note' && e.sealed);
  assert.ok(sealedNote);
  assert.equal(sealedNote.text, null);

  const rProjects = app.api(viewer, 'GET', '/api/projects');
  assert.equal(rProjects.status, 200);
  assert.ok(rProjects.body.projects.some((p) => p.name === 'Room'));

  const rHoldings = app.api(viewer, 'GET', '/api/holdings');
  assert.equal(rHoldings.status, 200);
  assert.equal(rHoldings.body.held.length, 1);

  // Every write is refused with 403 role
  const writes = [
    ['POST', '/api/tickets', { title: 'nope', project: 'Room' }],
    ['POST', `/api/tickets/${tid}/note`, { text: 'nope' }],
    ['POST', `/api/tickets/${tid}/claim`, {}],
    ['POST', `/api/tickets/${tid}/ask`, { what: 'nope?', options: ['A', 'B'] }],
    ['POST', `/api/tickets/${tid}/set`, { fields: { title: 'nope' } }],
    ['POST', `/api/tickets/${tid}/block`, { reason: 'nope' }],
    ['POST', `/api/tickets/${tid}/attach`, { name: 'a.txt', type: 'text/plain', data: Buffer.from('hi').toString('base64') }],
    ['POST', '/api/projects', { name: 'Bad' }],
    ['POST', '/api/holdings', { resource: 'box-a-gpu', holder: 'ann', terms: 'no', until: t + 60_000 }],
    ['POST', '/api/holdings/requests', { resource: 'box-a-gpu', terms: 'no', lengthMinutes: 10 }],
    ['POST', '/api/holdings/check', { resource: 'box-a-gpu', pass: true }],
    ['POST', '/api/heartbeat', { box: 'box-a' }],
    ['POST', '/api/inbox/ack', { upTo: 1 }],
    ['POST', '/api/grants', { kind: 'x', scope: 'y' }],
    ['PUT', '/api/days/2026-12-20', { lines: ['nope'] }],
    ['POST', '/api/drills', { kind: 'restore', pass: true }],
    ['POST', '/api/hub', {}],
    ['POST', '/api/usage', {}],
    ['POST', '/api/claude-auth', { boxes: [] }],
    ['POST', '/api/intake', { text: 'nope' }],
  ];
  for (const [m, p, b] of writes) {
    const res = app.api(viewer, m, p, b);
    assert.equal(res.status, 403, `expected 403 on ${m} ${p}, got ${res.status}`);
    assert.equal(res.body.code, 'role', `expected role error on ${m} ${p}, got ${res.body.code}`);
  }
  const up = app.mayUpload(viewer, tid, 10);
  assert.equal(up.ok, false);
  assert.equal(up.status, 403);
  assert.equal(up.body.code, 'role');

  // Non-allowlisted GET endpoints are also refused with 403 role
  for (const p of ['/api/backup', '/api/backup/files', '/api/exceptions', '/api/stats', '/api/wakes', '/api/seats', '/api/me', '/api/inbox', '/api/claude-auth', '/api/approvals', '/api/grants', '/api/days', '/api/hub', '/api/usage']) {
    const res = app.api(viewer, 'GET', p);
    assert.equal(res.status, 403, `expected 403 on GET ${p}, got ${res.status}`);
    assert.equal(res.body.code, 'role', `expected role error on GET ${p}, got ${res.body.code}`);
  }

  // Never touched as a seat and never listed in seatNames / seats / seatView / intakeNames
  assert.equal(app.store.seats.list().some((s) => s.name === 'stage-board'), false, 'viewer must never be touched in seats');
  assert.equal(app.exceptions().seats.some((s) => s.name === 'stage-board'), false, 'viewer must never appear in exceptions().seats');
  assert.equal(app.api(lead, 'GET', '/api/seats').body.seats.some((s) => s.name === 'stage-board'), false, 'viewer must never appear in GET /api/seats');
  assert.equal(app.intakeNames().seats.includes('stage-board'), false, 'viewer must never appear in intakeNames().seats');
  assert.equal(app.seatView('stage-board'), null, 'viewer must not have a seatView');
  const assignViewer = app.api(lead, 'POST', '/api/tickets', { title: 'bad assign', project: 'Room', worker: 'stage-board' });
  assert.equal(assignViewer.status, 409);
  assert.equal(assignViewer.body.code, 'no_seat');

  // Viewer tokens are not exported in backups (like collector tokens)
  const bkp = exportBackup(app.store, t).text;
  assert.ok(!bkp.includes('stage-board'), 'viewer token must not appear in backup');

  // HTTP server path: viewer can GET allowed endpoints, gets 403 on pages and upload
  const s = makeServer({}, { now: () => t });
  const srvLead = s.app.store.tokens.mint('lead', 'foreman', t);
  const srvViewer = s.app.store.tokens.mint('stage-board', 'viewer', t);
  s.app.api(s.app.store.tokens.verify(srvLead), 'POST', '/api/projects', { name: 'Room', lead: null });
  const tOpen = s.app.api(s.app.store.tokens.verify(srvLead), 'POST', '/api/tickets', { title: 'Stage', project: 'Room' }).body.ticket;
  const addr = await s.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    assert.equal((await fetch(`${base}/api/tickets`, { headers: { Authorization: 'Bearer ' + srvViewer } })).status, 200);
    assert.equal((await fetch(`${base}/api/tickets/${tOpen.id}`, { headers: { Authorization: 'Bearer ' + srvViewer } })).status, 200);
    assert.equal((await fetch(`${base}/api/projects`, { headers: { Authorization: 'Bearer ' + srvViewer } })).status, 200);
    assert.equal((await fetch(`${base}/api/holdings`, { headers: { Authorization: 'Bearer ' + srvViewer } })).status, 200);
    const badPost = await fetch(`${base}/api/tickets`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + srvViewer, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'no', project: 'Room' }),
    });
    assert.equal(badPost.status, 403);
    assert.equal((await badPost.json()).code, 'role');
    assert.equal((await fetch(`${base}/`, { headers: { Authorization: 'Bearer ' + srvViewer } })).status, 403);
    const badUpload = await fetch(`${base}/api/tickets/${tOpen.id}/upload?name=x.txt`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + srvViewer, 'Content-Type': 'text/plain', 'Content-Length': '2' },
      body: 'hi',
    });
    assert.equal(badUpload.status, 403);
    assert.equal((await badUpload.json()).code, 'role');
    assert.equal(s.app.store.seats.list().some((x) => x.name === 'stage-board'), false);
  } finally {
    await s.close();
  }
});

test('T432 CLI mints a viewer token with --role viewer --out', () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-viewer-cli-'));
  const db = join(dir, 'muster.db');
  const out = join(dir, 'stage-board-token');
  try {
    const stdout = execFileSync(process.execPath, [
      '--disable-warning=ExperimentalWarning',
      join(process.cwd(), 'bin', 'muster.mjs'),
      'token', 'mint', 'stage-board', '--role', 'viewer', '--out', out, '--db', db,
    ], { encoding: 'utf8' });
    assert.equal(stdout.trim(), '', 'mint with --out must not print the secret');
    const secret = readFileSync(out, 'utf8').trim();
    assert.match(secret, /^mst_/);
    if (process.platform !== 'win32') {
      assert.equal(statSync(out).mode & 0o777, 0o600);
    }
    const listOut = execFileSync(process.execPath, [
      '--disable-warning=ExperimentalWarning',
      join(process.cwd(), 'bin', 'muster.mjs'),
      'token', 'list', '--db', db,
    ], { encoding: 'utf8' });
    assert.match(listOut, /stage-board\tviewer\tactive/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
