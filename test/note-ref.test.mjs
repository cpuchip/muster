/* note-ref.test.mjs: T280: a follow-up/note written from an ask card, ticket or epic carries its id (about: A###/D###/T###/E###)
 * in both the stored note event and the nudge to the seat; a plain note with no about stays unchanged and never infers an id. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../src/store.mjs';
import { verifyBackup, restoreBackup, exportBackup } from '../src/backup.mjs';
import { makeApp } from '../src/app.mjs';
import * as views from '../src/views.mjs';
import { handle as mcpHandle } from '../src/mcp.mjs';

const H = { name: 'boss', role: 'human' };
const MIN = 60 * 1000;
const ASK = { what: 'ship this now?', options: ['Yes', 'No'], recommend: 'Yes', against: 'more testing first' };

function rig() {
  const clock = { t: Date.UTC(2030, 0, 1, 12, 0, 0) };
  const sent = { dm: [] };
  const fetchFake = async (url, init = {}) => {
    if (String(url).includes('/send')) {
      sent.dm.push({ ...JSON.parse(init.body), at: clock.t });
      return { ok: true, status: 200 };
    }
    return { ok: true, status: 200 };
  };
  const app = makeApp(
    {
      chillacks: { url: 'http://hub.example', from: 'board-bot', token: 'ht' },
      publicUrl: 'http://board.example:8150',
      wakeSettleSeconds: 0,
      wakeGapMinutes: 1,
    },
    { now: () => clock.t, fetch: fetchFake, log: () => {} },
  );
  app.store.human.signinCode(H.name, clock.t);
  const tok = {};
  for (const [n, r] of [['lead', 'foreman'], ['ann', 'seat'], ['bob', 'seat'], ['cat', 'seat']]) {
    tok[n] = app.store.tokens.mint(n, r, clock.t);
  }
  assert.equal(app.api(H, 'POST', '/api/projects', { name: 'alpha', lead: null, quiet: true }).status, 200);
  const as = (n) => app.store.tokens.verify(tok[n]);
  views.setRefs(app.refHref);
  return { app, clock, as, sent };
}

const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const refused = (r, status, code) => {
  assert.equal(r.status, status, JSON.stringify(r.body));
  if (code) assert.equal(r.body.code, code);
  return r.body;
};
const homeHtml = (app) => { views.setRefs(app.refHref); return views.home(app.exceptions(), H); };
const ticketHtml = (app, id) => {
  views.setRefs(app.refHref);
  return views.ticket({ ...app.card(app.S.tickets.get(id)), told: app.toldOf(id) }, app.store.eventsOf(id), app.exceptions().at, H);
};

/* --- Case 1: Ask card (A### and to-do D###) ------------------------------------------------------ */

test('T280 case 1 (ask card): follow-up carries ask id in event, nudge, card HTML, and ticket log without touching other open asks', async () => {
  const { app, as, clock, sent } = rig();
  const t = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'multi-ask ticket', project: 'alpha', worker: 'ann', check: { kind: 'human' }, quiet: true })).ticket;
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/claim`));
  // Two open asks on the same ticket (the 12-07 A186 scenario): A1 and D2 (a to-do)
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/ask`, { ...ASK, what: 'first ask?' }));
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/ask`, { action: true, what: 'second todo' }));
  ok(app.api(as('lead'), 'POST', `/api/tickets/${t.id}/promote`, { approval: 'A1', recommend: 'Yes', against: 'risk' }));
  ok(app.api(as('lead'), 'POST', `/api/tickets/${t.id}/promote`, { approval: 'D2' }));

  // Card HTML on Home and Ticket page carries data-about="A1" and data-about="D2" on follow-up buttons,
  // and the client script forwards b.dataset.about in the POST body
  const home = homeHtml(app);
  assert.match(home, new RegExp(`data-about="A1"[^>]*data-follow="/api/tickets/${t.id}/note"`));
  assert.match(home, new RegExp(`data-about="D2"[^>]*data-follow="/api/tickets/${t.id}/note"`));
  assert.match(home, /if\(b\.dataset\.about\)body\.about=b\.dataset\.about/);
  const tpageBefore = ticketHtml(app, t.id);
  assert.match(tpageBefore, new RegExp(`data-about="A1"[^>]*data-follow="/api/tickets/${t.id}/note"`));

  // Human posts follow-up from A1's card (about: 'A1')
  const res = ok(app.api(H, 'POST', `/api/tickets/${t.id}/note`, { text: 'Wait until Monday for this one.', about: 'A1' }));
  assert.equal(res.ignored, undefined);

  // Stored event carries about: 'A1' and preserves existing fields (L4)
  const noteEv = app.store.eventsOf(t.id).findLast((e) => e.kind === 'note');
  assert.equal(noteEv.about, 'A1');
  assert.equal(noteEv.text, 'Wait until Monday for this one.');
  assert.equal(noteEv.by, 'boss');
  assert.equal(noteEv.role, 'human');

  // Nudge to the asking seat names A1 and does NOT mention D2
  await app.tick();
  const said = sent.dm.find((m) => m.to === 'ann' && m.text.includes('Wait until Monday'));
  assert.ok(said, 'asking seat ann should receive nudge');
  assert.match(said.text, /boss says, on A1 \(not a decision; nothing on it changed\): "Wait until Monday for this one\."/);
  assert.ok(!said.text.includes('D2'), 'nudge must not mention unrelated open ask D2');

  // Also test to-do card (D2)
  clock.t += 2 * MIN;
  ok(app.api(H, 'POST', `/api/tickets/${t.id}/note`, { text: 'Will record this tonight.', about: 'D2' }));
  const todoEv = app.store.eventsOf(t.id).findLast((e) => e.kind === 'note');
  assert.equal(todoEv.about, 'D2');
  await app.tick();
  const todoSaid = sent.dm.find((m) => m.to === 'ann' && m.text.includes('Will record this tonight.'));
  assert.ok(todoSaid);
  assert.match(todoSaid.text, /boss says, on D2 \(not a decision; nothing on it changed\): "Will record this tonight\."/);

  // Ticket log and card talk display the ask reference
  assert.match(ticketHtml(app, t.id), /on <a class="ref" href="[^"]*#A1">A1<\/a> · Wait until Monday for this one\./);
  assert.match(homeHtml(app), /on A1/);
});

/* --- Case 2: Ticket (T###) ----------------------------------------------------------------------- */

test('T280 case 2 (ticket): note from ticket page or check card carries T### in event, nudge, and HTML', async () => {
  const { app, as, sent } = rig();
  const t = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'regular ticket', project: 'alpha', worker: 'ann', check: { kind: 'human' }, quiet: true })).ticket;
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/claim`));
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/done`, { evidence: 'built it' }));

  // Check card follow-up button and ticket page sayBox both carry T1
  assert.match(homeHtml(app), new RegExp(`data-about="${t.id}"[^>]*data-follow="/api/tickets/${t.id}/note"`));
  const tpage = ticketHtml(app, t.id);
  assert.match(tpage, new RegExp(`<input type="hidden" name="about" value="${t.id}">`));

  // Human posts note with about: 'T1'
  const res = ok(app.api(H, 'POST', `/api/tickets/${t.id}/note`, { text: 'Please add a timing table.', about: t.id }));
  assert.equal(res.ignored, undefined);

  const noteEv = app.store.eventsOf(t.id).findLast((e) => e.kind === 'note');
  assert.equal(noteEv.about, t.id);
  assert.equal(noteEv.text, 'Please add a timing table.');

  await app.tick();
  const said = sent.dm.find((m) => m.to === 'ann' && m.text.includes('Please add a timing table.'));
  assert.ok(said);
  assert.match(said.text, new RegExp(`boss says, on ${t.id} \\(not a decision; nothing on it changed\\): "Please add a timing table\\."`));
  assert.match(ticketHtml(app, t.id), new RegExp(`on <a class="ref" href="/t/${t.id}">${t.id}</a> · Please add a timing table\\.`));
});

/* --- Case 3: Epic (E###) ------------------------------------------------------------------------- */

test('T280 case 3 (epic): note from epic page or epic check card carries E### in event, nudge, and HTML', async () => {
  const { app, as, sent } = rig();
  const e = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'big epic', project: 'alpha', worker: 'bob', epic: true, check: { kind: 'human' }, quiet: true })).ticket;
  const ename = 'E' + e.id.slice(1);
  ok(app.api(as('bob'), 'POST', `/api/tickets/${e.id}/claim`));
  ok(app.api(as('bob'), 'POST', `/api/tickets/${e.id}/done`, { evidence: 'epic ready' }));

  // Epic check card follow-up button and epic page sayBox both carry E1
  assert.match(homeHtml(app), new RegExp(`data-about="${ename}"[^>]*data-follow="/api/tickets/${e.id}/note"`));
  const epage = ticketHtml(app, e.id);
  assert.match(epage, new RegExp(`<input type="hidden" name="about" value="${ename}">`));
  assert.match(epage, new RegExp(`Say to bob about ${ename} \\(this decides nothing\\)`));

  // Human posts note via E-name with about: 'E1'
  const res = ok(app.api(H, 'POST', `/api/tickets/${ename}/note`, { text: 'Split Phase 2 out.', about: ename }));
  assert.equal(res.ignored, undefined);

  const noteEv = app.store.eventsOf(e.id).findLast((e2) => e2.kind === 'note');
  assert.equal(noteEv.about, ename);
  assert.equal(noteEv.text, 'Split Phase 2 out.');

  await app.tick();
  const said = sent.dm.find((m) => m.to === 'bob' && m.text.includes('Split Phase 2 out.'));
  assert.ok(said);
  assert.match(said.text, new RegExp(`boss says, on ${ename} \\(not a decision; nothing on it changed\\): "Split Phase 2 out\\."`));
  assert.match(ticketHtml(app, e.id), new RegExp(`on <a class="ref" href="/t/${e.id}">${ename}</a> · Split Phase 2 out\\.`));
});

/* --- Case 4: Plain note (L1 + L2 + L4) ----------------------------------------------------------- */

test('T280 case 4 (plain note, L1/L2/L4): note without about never infers ask/ticket/epic, stays unchanged, and does not rewrite past notes', async () => {
  const { app, as, clock, sent } = rig();
  const t = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'plain check', project: 'alpha', worker: 'ann', quiet: true })).ticket;
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/claim`));
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/ask`, { ...ASK, what: 'open ask?' }));

  // Plain note written WITHOUT about, even while A1 is open AND the text literally names A1 and T1!
  ok(app.api(H, 'POST', `/api/tickets/${t.id}/note`, { text: 'Regarding A1 and T1, check the logs.' }));
  const plainEv = app.store.eventsOf(t.id).findLast((e) => e.kind === 'note');
  assert.equal('about' in plainEv, false, 'plain note must not carry an about field');
  assert.equal(plainEv.about, undefined);

  await app.tick();
  const said = sent.dm.find((m) => m.to === 'ann' && m.text.includes('Regarding A1 and T1'));
  assert.ok(said);
  assert.match(
    said.text,
    /T1 \(alpha\) "plain check": boss says, on the ticket \(not a decision; nothing on it changed\): "Regarding A1 and T1, check the logs\."\. If he asked something, answer with a note on T1\./,
  );

  // Adding a later note WITH about: 'A1' does not rewrite the earlier plain note (L4)
  clock.t += 2 * MIN;
  ok(app.api(H, 'POST', `/api/tickets/${t.id}/note`, { text: 'Specific to A1.', about: 'A1' }));
  const notes = ok(app.api(as('ann'), 'GET', `/api/tickets/${t.id}`)).events.filter((e) => e.kind === 'note');
  assert.equal(notes.length, 2);
  assert.equal('about' in notes[0], false, 'past note must not be rewritten');
  assert.equal(notes[1].about, 'A1');
});

/* --- Validation, asking-seat delivery, MCP, and backup/restore ----------------------------------- */

test('T280 validation, asker delivery on reassigned ticket, MCP muster_note, and backup/restore', async () => {
  const { app, as, clock, sent } = rig();
  const t1 = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'first', project: 'alpha', worker: 'ann', quiet: true })).ticket;
  const t2 = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'second', project: 'alpha', worker: 'bob', quiet: true })).ticket;
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t1.id}/claim`));
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t1.id}/ask`, { ...ASK, what: 'ann asks?' })); // A1 on T1
  ok(app.api(as('bob'), 'POST', `/api/tickets/${t2.id}/claim`));
  ok(app.api(as('bob'), 'POST', `/api/tickets/${t2.id}/ask`, { ...ASK, what: 'bob asks?' })); // A2 on T2

  // Invalid about values refused 400 bad_request
  for (const bad of ['', '   ', 123, true, {}, 'A999', 'A2', t2.id, 'E1', 'random']) {
    refused(app.api(H, 'POST', `/api/tickets/${t1.id}/note`, { text: 'bad ref', about: bad }), 400, 'bad_request');
  }
  // about: null treated as plain note (no about stored)
  ok(app.api(H, 'POST', `/api/tickets/${t1.id}/note`, { text: 'null ref', about: null }));
  assert.equal('about' in app.store.eventsOf(t1.id).findLast((e) => e.kind === 'note'), false);

  // MCP muster_note passes about through
  const mcpRes = mcpHandle(app, as('ann'), {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'muster_note', arguments: { id: t1.id, text: 'extra context for A1', about: 'A1' } },
  });
  assert.equal(mcpRes.result.isError, false);
  assert.equal(app.store.eventsOf(t1.id).findLast((e) => e.kind === 'note').about, 'A1');

  // If ask was answered/decided by lead and ticket reassigned to cat, a human note about A1 still reaches ann (the asker)
  ok(app.api(as('lead'), 'POST', `/api/tickets/${t1.id}/answer`, { approval: 'A1', note: 'yours', quiet: true }));
  ok(app.api(as('lead'), 'POST', `/api/tickets/${t1.id}/reassign`, { to: 'cat', quiet: true }));
  clock.t += 2 * MIN;
  ok(app.api(H, 'POST', `/api/tickets/${t1.id}/note`, { text: 'follow-up on A1 after move', about: 'A1' }));
  await app.tick();
  assert.ok(sent.dm.some((m) => m.to === 'ann' && /boss says, on A1.*follow-up on A1 after move/.test(m.text)));

  // Backup / verify / restore preserves about on note events
  const b = exportBackup(app.store, clock.t);
  const v = verifyBackup(b.text);
  assert.equal(v.ok, true, v.reason);
  const fresh = openStore(':memory:');
  assert.equal(restoreBackup(b.text, fresh).ok, true);
  assert.equal(fresh.eventsOf(t1.id).findLast((e) => e.kind === 'note').about, 'A1');
});

test('T280 blind review low (3): sealed read hides its about id until reads open', () => {
  const { app, as } = rig();
  const t = ok(app.api(as('lead'), 'POST', '/api/tickets', {
    title: 'blind with about', project: 'alpha', worker: 'ann', reviewer: 'bob', readers: ['cat'], blind: true, check: { kind: 'review' }, quiet: true,
  })).ticket;
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/claim`));
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/ask`, { ...ASK, what: 'which path?' }));
  ok(app.api(as('cat'), 'POST', `/api/tickets/${t.id}/note`, { text: 'sealed finding', read: true, about: 'A1' }));

  // Before reads open: another seat (bob, ann) sees text: null and NO about; author (cat) and human still see about: 'A1'
  const bobNote = ok(app.api(as('bob'), 'GET', `/api/tickets/${t.id}`)).events.findLast((e) => e.kind === 'note');
  assert.equal(bobNote.text, null);
  assert.equal('about' in bobNote, false);
  const catNote = ok(app.api(as('cat'), 'GET', `/api/tickets/${t.id}`)).events.findLast((e) => e.kind === 'note');
  assert.equal(catNote.about, 'A1');
  const humanNote = ok(app.api(H, 'GET', `/api/tickets/${t.id}`)).events.findLast((e) => e.kind === 'note');
  assert.equal(humanNote.about, 'A1');

  // Once reads open, bob sees both text and about: 'A1'
  ok(app.api(H, 'POST', `/api/tickets/${t.id}/open-reads`));
  const bobAfter = ok(app.api(as('bob'), 'GET', `/api/tickets/${t.id}`)).events.findLast((e) => e.kind === 'note');
  assert.equal(bobAfter.text, 'sealed finding');
  assert.equal(bobAfter.about, 'A1');
});
