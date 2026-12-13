/* preview-links.test.mjs: ticket preview links on askCard, checkCard and ticket page (T309, L1-L5). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp } from '../src/app.mjs';
import * as views from '../src/views.mjs';
import { handle as mcpHandle } from '../src/mcp.mjs';
import { exportBackup, verifyBackup, restoreBackup, stateHash } from '../src/backup.mjs';
import { openStore } from '../src/store.mjs';
import { LIMITS, RULES } from '../src/state.mjs';

const H = { name: 'boss', role: 'human' };

function rig() {
  const clock = { t: Date.UTC(2030, 0, 1, 12, 0, 0) };
  const app = makeApp(
    {
      ntfy: { url: 'https://ntfy.example', topic: 'top', token: 'tk' },
      chillacks: { url: 'http://hub.example', from: 'board-bot', token: 'ht' },
      publicUrl: 'http://board.example:8150',
      wakeSettleSeconds: 0,
    },
    { now: () => clock.t, fetch: async () => ({ ok: true, status: 200 }), log: () => {} },
  );
  app.store.human.signinCode(H.name, clock.t);
  const tok = {};
  for (const [n, r] of [
    ['router', 'foreman'],
    ['lead', 'seat'],
    ['worker', 'seat'],
    ['other', 'seat'],
    ['rev', 'seat'],
    ['rdr', 'seat'],
  ]) {
    tok[n] = app.store.tokens.mint(n, r, clock.t);
  }
  const as = (n) => app.store.tokens.verify(tok[n]);
  assert.equal(app.api(H, 'POST', '/api/projects', { name: 'alpha', lead: 'lead', quiet: true }).status, 200);
  views.setRefs(app.refHref);
  return { app, clock, as };
}

const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const err = (r, status, code) => {
  assert.equal(r.status, status, JSON.stringify(r.body));
  if (code) assert.equal(r.body.code, code, JSON.stringify(r.body));
  return r.body;
};

/* --- L2: who may set, replace semantics, clear with [], event history, and worker restriction (L4) --- */

test('L2 & L4: worker, lead, router and human set/replace/clear preview; other seats refused; worker cannot set other fields', () => {
  const { app, as, clock } = rig();
  const t = ok(app.api(as('router'), 'POST', '/api/tickets', {
    title: 'Build lesson view', why: 'Needs visual review', project: 'alpha',
    worker: 'worker', reviewer: 'rev', readers: ['rdr'], check: { kind: 'human' }, quiet: true,
  })).ticket;
  ok(app.api(as('worker'), 'POST', `/api/tickets/${t.id}/claim`));

  // Worker sets 2 preview links
  clock.t += 1000;
  const r1 = ok(app.api(as('worker'), 'POST', `/api/tickets/${t.id}/set`, {
    fields: {
      preview: [
        { label: 'Lesson 1', url: 'https://preview.example/lesson-1' },
        { label: 'Lesson 2', url: 'https://preview.example/lesson-2' },
      ],
    },
  }));
  assert.deepEqual(r1.ticket.preview, [
    { label: 'Lesson 1', url: 'https://preview.example/lesson-1' },
    { label: 'Lesson 2', url: 'https://preview.example/lesson-2' },
  ]);

  // Setting again REPLACES the whole list (does not append)
  clock.t += 1000;
  const r2 = ok(app.api(as('worker'), 'POST', `/api/tickets/${t.id}/set`, {
    fields: { preview: [{ label: 'Updated cut', url: 'https://preview.example/cut-2' }] },
  }));
  assert.deepEqual(r2.ticket.preview, [{ label: 'Updated cut', url: 'https://preview.example/cut-2' }]);

  // Lead, router, and human may each replace preview
  clock.t += 1000;
  ok(app.api(as('lead'), 'POST', `/api/tickets/${t.id}/set`, {
    fields: { preview: [{ label: 'Lead link', url: 'https://preview.example/lead' }] },
  }));
  clock.t += 1000;
  ok(app.api(as('router'), 'POST', `/api/tickets/${t.id}/set`, {
    fields: { preview: [{ label: 'Router link', url: 'https://preview.example/router' }] },
  }));
  clock.t += 1000;
  ok(app.api(H, 'POST', `/api/tickets/${t.id}/set`, {
    fields: { preview: [{ label: 'Human link', url: 'https://preview.example/human' }] },
  }));

  // Any other seat (bystander, reviewer, second reader) is refused
  for (const who of ['other', 'rev', 'rdr']) {
    err(
      app.api(as(who), 'POST', `/api/tickets/${t.id}/set`, {
        fields: { preview: [{ label: 'Nope', url: 'https://preview.example/nope' }] },
      }),
      403,
      'role',
    );
  }

  // L4: worker still CANNOT set any other field alone or alongside preview
  err(app.api(as('worker'), 'POST', `/api/tickets/${t.id}/set`, { fields: { title: 'Hijack' } }), 403, 'role');
  err(app.api(as('worker'), 'POST', `/api/tickets/${t.id}/set`, {
    fields: { preview: [{ label: 'Ok', url: 'https://preview.example/ok' }], title: 'Sneak' },
  }), 403, 'role');

  // Empty list clears preview
  clock.t += 1000;
  const rClear = ok(app.api(as('worker'), 'POST', `/api/tickets/${t.id}/set`, { fields: { preview: [] } }));
  assert.deepEqual(rClear.ticket.preview, []);

  // Each change is recorded as a set event in history with who and when
  const evs = app.store.eventsOf(t.id).filter((e) => e.kind === 'set' && e.fields && 'preview' in e.fields);
  assert.equal(evs.length, 6);
  assert.deepEqual(evs.map((e) => e.by), ['worker', 'worker', 'lead', 'router', 'boss', 'worker']);
  assert.ok(evs.every((e) => Number.isFinite(e.at)));

  // MCP muster_set also lets the worker update preview
  const mcpRes = mcpHandle(app, as('worker'), {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'muster_set', arguments: { id: t.id, fields: { preview: [{ label: 'Via MCP', url: 'https://preview.example/mcp' }] } } },
  });
  const parsed = JSON.parse(mcpRes.result.content[0].text);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.ticket.preview, [{ label: 'Via MCP', url: 'https://preview.example/mcp' }]);
});

/* --- L3: validation (http/https only, <=4 entries, label 1..40, url <= LIMITS.url, atomic refusal) --- */

test('L3: preview validates scheme, count, label and url limits, refusing whole set on any bad entry', () => {
  const { app, as } = rig();
  const t = ok(app.api(as('router'), 'POST', '/api/tickets', {
    title: 'Validate previews', project: 'alpha', worker: 'worker', check: { kind: 'human' }, quiet: true,
  })).ticket;
  ok(app.api(as('worker'), 'POST', `/api/tickets/${t.id}/claim`));

  const initial = [{ label: 'Good', url: 'https://preview.example/good' }];
  ok(app.api(as('worker'), 'POST', `/api/tickets/${t.id}/set`, { fields: { preview: initial } }));

  const badInputs = [
    ['non-array', 'https://preview.example/x'],
    ['null', null],
    ['javascript scheme', [{ label: 'XSS', url: 'javascript:alert(1)' }]],
    ['data scheme', [{ label: 'Data', url: 'data:text/html,<h1>hi</h1>' }]],
    ['file scheme', [{ label: 'File', url: 'file:///etc/passwd' }]],
    ['ftp scheme', [{ label: 'FTP', url: 'ftp://preview.example/file' }]],
    ['url with space', [{ label: 'Space', url: 'https://preview.example/a b' }]],
    ['empty label', [{ label: '   ', url: 'https://preview.example/a' }]],
    ['label > 40 chars', [{ label: 'a'.repeat(41), url: 'https://preview.example/a' }]],
    ['url > LIMITS.url', [{ label: 'Long', url: 'https://preview.example/' + 'x'.repeat(LIMITS.url) }]],
    ['more than 4 entries', [
      { label: '1', url: 'https://preview.example/1' },
      { label: '2', url: 'https://preview.example/2' },
      { label: '3', url: 'https://preview.example/3' },
      { label: '4', url: 'https://preview.example/4' },
      { label: '5', url: 'https://preview.example/5' },
    ]],
    ['mixed good + bad entry refuses whole set', [
      { label: 'Valid', url: 'https://preview.example/valid' },
      { label: 'Bad', url: 'javascript:void(0)' },
    ]],
  ];

  for (const [desc, bad] of badInputs) {
    const r = err(app.api(as('worker'), 'POST', `/api/tickets/${t.id}/set`, { fields: { preview: bad } }), 400, 'bad_request');
    assert.ok(r.message.length > 0, `expected reason for ${desc}`);
  }

  // Previous valid preview list stayed untouched after every bad attempt
  assert.deepEqual(ok(app.api(as('worker'), 'GET', `/api/tickets/${t.id}`)).ticket.preview, initial);

  // Exactly 4 entries with 40-char label and http/https are accepted
  const maxGood = [
    { label: 'L'.repeat(40), url: 'http://preview.example:8080/one' },
    { label: 'Two', url: 'https://preview.example/two?x=1&y=2' },
    { label: 'Three', url: 'https://preview.example/three#sec' },
    { label: 'Four', url: 'https://preview.example/four' },
  ];
  const rMax = ok(app.api(as('worker'), 'POST', `/api/tickets/${t.id}/set`, { fields: { preview: maxGood } }));
  assert.equal(rMax.ticket.preview.length, 4);
});

/* --- L1 & L3: placement under title before why/evidence on askCard, checkCard, ticket page; escaping; no empty box --- */

test('L1 & L3: previews render under title before why/evidence on askCard, checkCard and ticket page, escaped, with rel noreferrer noopener', () => {
  const { app, as, clock } = rig();
  const t = ok(app.api(as('router'), 'POST', '/api/tickets', {
    title: 'Interactive lesson set', why: 'TICKET_WHY_MARKER', project: 'alpha',
    worker: 'worker', check: { kind: 'human' }, quiet: true,
  })).ticket;
  ok(app.api(as('worker'), 'POST', `/api/tickets/${t.id}/claim`));
  // Add an ordinary link to confirm existing links stay as they are
  ok(app.api(as('worker'), 'POST', `/api/tickets/${t.id}/link`, { url: 'https://docs.example/spec', label: 'Spec doc' }));

  // Ask with NO previews yet -> zero .previews box rendered on askCard or ticket page
  ok(app.api(as('worker'), 'POST', `/api/tickets/${t.id}/ask`, {
    what: 'Ready for Lesson 1 review?',
    why: 'ASK_WHY_MARKER',
    options: ['Ship it', 'Revise'],
    recommend: 'Ship it',
    against: 'May want one more pass.',
  }));
  ok(app.api(as('lead'), 'POST', `/api/tickets/${t.id}/promote`, {
    approval: 'A1', recommend: 'Ship it', against: 'May want one more pass.',
  }));
  ok(app.api(as('router'), 'POST', `/api/tickets/${t.id}/promote`, {
    approval: 'A1', recommend: 'Ship it', against: 'May want one more pass.',
  }));

  const homeNoPreview = views.home(app.exceptions(), H);
  assert.ok(!homeNoPreview.includes('class="previews"'), 'no empty previews box when ticket has no previews');
  const ticketNoPreview = views.ticket({ ...app.card(app.S.tickets.get(t.id)), told: [] }, app.store.eventsOf(t.id), clock.t, H);
  assert.ok(!ticketNoPreview.includes('class="previews"'), 'no empty previews box on ticket page');

  // Set 2 previews including HTML metacharacters to verify escaping
  const evilLabel = 'Cut <script>1</script> & "A"';
  const evilUrl = 'https://preview.example/v1?a=1&b="><script>';
  ok(app.api(as('worker'), 'POST', `/api/tickets/${t.id}/set`, {
    fields: {
      preview: [
        { label: evilLabel, url: evilUrl },
        { label: 'Draft B', url: 'https://preview.example/v2' },
      ],
    },
  }));

  // 1. askCard on home page: previews sit AFTER <h3> and BEFORE ASK_WHY_MARKER
  const homeAsk = views.home(app.exceptions(), H);
  const h3Idx = homeAsk.indexOf('<h3>Ready for Lesson 1 review?</h3>');
  const prevIdx = homeAsk.indexOf('class="previews"');
  const whyIdx = homeAsk.indexOf('ASK_WHY_MARKER');
  assert.ok(h3Idx > 0 && prevIdx > h3Idx && whyIdx > prevIdx, `expected h3 < previews < why (${h3Idx}, ${prevIdx}, ${whyIdx})`);
  assert.ok(homeAsk.includes('rel="noreferrer noopener"'));
  assert.ok(homeAsk.includes('Cut &lt;script&gt;1&lt;/script&gt; &amp; &quot;A&quot;'));
  assert.ok(!homeAsk.includes('<script>1</script>'));
  assert.ok(homeAsk.includes('https://preview.example/v1?a=1&amp;b=&quot;&gt;&lt;script&gt;'));
  // Existing links list still present in context
  assert.ok(homeAsk.includes('Spec doc'));

  // 2. ticket page: previews sit AFTER <h1> and BEFORE TICKET_WHY_MARKER, and existing Links stays
  const ticketHtml = views.ticket({ ...app.card(app.S.tickets.get(t.id)), told: [] }, app.store.eventsOf(t.id), clock.t, H);
  const h1Idx = ticketHtml.indexOf('<h1>Interactive lesson set</h1>');
  const tPrevIdx = ticketHtml.indexOf('class="previews"');
  const tWhyIdx = ticketHtml.indexOf('TICKET_WHY_MARKER');
  assert.ok(h1Idx > 0 && tPrevIdx > h1Idx && tWhyIdx > tPrevIdx, `expected h1 < previews < why (${h1Idx}, ${tPrevIdx}, ${tWhyIdx})`);
  assert.ok(ticketHtml.includes('<dt>Links</dt>'));
  assert.ok(ticketHtml.includes('Spec doc'));

  // 3. checkCard on home page: decide ask, mark done, verify previews sit AFTER <h3> and BEFORE evidence
  ok(app.api(H, 'POST', `/api/tickets/${t.id}/decide`, { approval: 'A1', choice: 'Ship it' }));
  ok(app.api(as('worker'), 'POST', `/api/tickets/${t.id}/done`, { evidence: 'CHECK_EVIDENCE_MARKER' }));
  const homeCheck = views.home(app.exceptions(), H);
  const cH3Idx = homeCheck.indexOf('<h3>Interactive lesson set</h3>');
  const cPrevIdx = homeCheck.indexOf('class="previews"');
  const cEvIdx = homeCheck.indexOf('CHECK_EVIDENCE_MARKER');
  assert.ok(cH3Idx > 0 && cPrevIdx > cH3Idx && cEvIdx > cPrevIdx, `expected h3 < previews < evidence (${cH3Idx}, ${cPrevIdx}, ${cEvIdx})`);

  // CSS defines min-height >= 44px on preview buttons
  const mh = /a\.preview-btn\{[^}]*min-height:(\d+)px/.exec(homeCheck);
  assert.ok(mh && Number(mh[1]) >= 44, `expected preview-btn min-height >= 44px, got ${mh && mh[0]}`);
});

/* --- L4: old records fold unchanged (no stray preview key) and rules 13 backup/restore round-trips --- */

test('L4: old tickets without preview fold unchanged, RULES 13 hashes preview, and stateHash under rules 12 drops preview', () => {
  assert.ok(RULES >= 13, `expected RULES >= 13, got ${RULES}`);
  const { app, as, clock } = rig();
  const plain = ok(app.api(as('router'), 'POST', '/api/tickets', {
    title: 'Plain ticket without preview', project: 'alpha', worker: 'worker', quiet: true,
  })).ticket;
  assert.equal('preview' in app.S.tickets.get(plain.id), false, 'raw ticket without preview has no preview key');
  assert.deepEqual(plain.preview, []);
  // Without preview on any ticket, rules 12 and rules 13 state hashes are identical
  assert.equal(stateHash(app.S, 12), stateHash(app.S, 13));

  const withPrev = ok(app.api(as('router'), 'POST', '/api/tickets', {
    title: 'With preview', project: 'alpha', worker: 'worker',
    preview: [{ label: 'Live build', url: 'https://preview.example/live' }], quiet: true,
  })).ticket;
  assert.deepEqual(withPrev.preview, [{ label: 'Live build', url: 'https://preview.example/live' }]);

  // Under rules 12, stateHash drops preview (matching a state without preview); under rules 13, preview is hashed
  const strippedTickets = new Map([...app.S.tickets].map(([id, t]) => {
    const c = { ...t };
    delete c.preview;
    return [id, c];
  }));
  assert.equal(stateHash(app.S, 12), stateHash({ ...app.S, tickets: strippedTickets }, 12));
  assert.notEqual(stateHash(app.S, 12), stateHash(app.S, 13));

  const { text } = exportBackup(app.store, clock.t);
  assert.ok(text.startsWith(`{"muster_backup":3,"rules":${RULES},`));
  const v = verifyBackup(text);
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.match(verifyBackup(text.replace(`"rules":${RULES}`, '"rules":12')).reason, /replayed state does not match/);
  const fresh = openStore(':memory:');
  const r = restoreBackup(text, fresh);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(stateHash(fresh.S), stateHash(app.store.S));
  assert.deepEqual(fresh.S.tickets.get(withPrev.id).preview, [{ label: 'Live build', url: 'https://preview.example/live' }]);
  assert.equal('preview' in fresh.S.tickets.get(plain.id), false);
});
