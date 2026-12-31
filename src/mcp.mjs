/* mcp.mjs: the board as MCP tools, so any agent that speaks MCP can use it. Stateless JSON-RPC over one HTTP
 * POST (the streamable HTTP transport without streaming). Every tool is a thin call into app.api() as the caller. */

const str = { type: 'string' };
const tool = (name, description, properties = {}, required = []) => ({ name, description, inputSchema: { type: 'object', properties, required } });

const quiet = { type: 'boolean', description: 'true: no seat is woken and nobody is paged for this write (a backfill, a bulk move). The event records it. Only the router or the lead of the project may.' };

export const TOOLS = [
  tool('muster_me', 'Your tickets, the reviews waiting on you, the tickets you are a second reader on (toRead), and the tickets you could claim. A lead and the router also see the asks to triage, the stale tickets, and the idle ones (queued, able to start, untouched for a day).'),
  tool('muster_ticket', 'One ticket with its whole event log. id is its T, or an epic\'s E (E42 is T42).', { id: str }, ['id']),
  tool('muster_list', 'List tickets, optionally by state, project or worker; open=true for unfinished ones only.', { state: str, project: str, worker: str, open: { type: 'boolean' } }),
  tool('muster_open', 'Open a ticket in a project that exists (muster_me lists them). A seat opens one for itself only, with a commit or ci check or none; a project\'s lead and the router open for anyone. check is {kind: commit|ci|review|human, ...}; a human check may be {kind: human, mode: ack} when he only needs to see it: it waits for his tap. Only he can mark a ticket as having nothing to judge at all (the same check, set by him), and such a ticket closes on its worker\'s word. A human check may word its two answers with yes and no. A lead or the router may give a ticket it will not work a goal: {text: the goal in one sentence, limits: 1 to 8 things that must still hold when it is reached, out: what is out of scope, budget: {hours, tokens}}; its check is then a review or human, and its done must answer each limit by name. Nobody works a ticket against a goal they set, or after taking its goal off, until someone who did not take it off sets one. epic: true makes it an epic, named E with its own number (E42 is T42): an E names it wherever a ticket is named (the id, parent, blockedBy), and it is done only when every ticket whose parent it is has closed. relates lists tickets it relates to (shown on both); duplicates names the one it repeats. repo is the owner/name the work is in: commits and PR numbers named on the ticket then link to it. notBefore (a UTC ISO-8601 time with Z or offset, or epoch ms) holds a queued ticket from waking or being claimed until then (combines with blockedBy); gate: true makes a workerless dated gate ticket that closes itself at notBefore so tickets blockedBy it wake in a cascade. Only the lead, the router or the human sets notBefore or gate.',
    { title: str, why: str, project: str, worker: str, reviewer: str, readers: { type: 'array', items: str }, blind: { type: 'boolean' }, check: { type: 'object' }, goal: { type: 'object' }, blockedBy: { type: 'array', items: str }, parent: str, epic: { type: 'boolean' }, relates: { type: 'array', items: str }, duplicates: str, repo: str, notBefore: { anyOf: [str, { type: 'number' }] }, gate: { type: 'boolean' }, preview: { type: 'array', items: { type: 'object' } }, labels: { type: 'array', items: str }, quiet }, ['title']),
  tool('muster_claim', 'Claim a queued ticket. Starts your lease. A ticket that already has a worker is never taken; the router reassigns it.', { id: str }, ['id']),
  tool('muster_heartbeat', 'Renew the lease on every ticket you hold. Call it at the end of a turn.', { vendor: str, box: str }),
  tool('muster_note', 'Add a progress note to a ticket you work, review, lead or were named a second reader on; a project lead may also note on a council-project ticket. On a blind ticket (its lead, the router or the human chose blind reads for it), what a reader or the reviewer writes is sealed (others see only that it is there) until the reads open: when every reader and the reviewer has marked its read (read: true), or the ticket closes, or 48 hours after it was done. On such a ticket the reviewer gives its verdict only after the reads open. Write your own read before you go looking for anyone else\'s. Optional about names an ask (A###/D###) on this ticket or the ticket/epic itself (T###/E###). Optional audience ("house" default, or "shared" on a shared ticket up to 500 characters).', { id: str, text: str, read: { type: 'boolean' }, about: str, audience: str }, ['id', 'text']),
  tool('muster_hold', 'Before a long wait (a build, a soak): keep your claim on one ticket for this many hours without it going stale.', { id: str, hours: { type: 'integer' } }, ['id', 'hours']),
  tool('muster_link', 'Attach a link (a commit, a PR, a page) to a ticket.', { id: str, url: str, label: str }, ['id', 'url']),
  tool('muster_ask', 'Ask for a decision on your ticket. It goes to your project\'s lead first, then the router, then the human; each answers it or passes it up. It must fit a phone: what up to 200 characters, 2 to 4 short options. Give your recommendation and the strongest reason against it. Optional ready_for tags what it needs from the human: decision | phone | office | quiet | setup | time. Optional effects maps option labels to { check, reviewer } so when the human picks that option the board applies check and/or reviewer in the same decision (human-only, never under a grant). The ticket waits, without going stale; silence is never a yes. A ticket may hold up to 5 open asks at once, each with its own id, options, stage and expiry: ask again while one waits, and each is answered, passed up, decided or taken back on its own. The work goes on when the last one closes.',
    { id: str, what: str, why: str, options: { type: 'array', items: str }, recommend: str, against: str, grantKind: str, expiresInMinutes: { type: 'number' }, ready_for: str, effects: { type: 'object' } }, ['id', 'what', 'options']),
  tool('muster_todo', 'Your ticket waits on something only the human can DO (watch two cuts, make a recording, run a test by hand): not a decision. Say what, in one phone-sized line, and why. Optional ready_for tags what it needs from the human: decision | phone | office | quiet | setup | time. It climbs like an ask, never pages him, sits on his page as "yours to do", and your ticket waits without going stale. He answers Done or Not doing this, with a note.',
    { id: str, what: str, why: str, ready_for: str }, ['id', 'what']),
  tool('muster_withdraw', 'Take back an ask or a to-do YOU made, before anyone has answered it: what it asked about is gone or was settled elsewhere. Name the ask by its id and say why. The record keeps the ask and your reason, whoever had it is told, the human\'s card leaves his page, and your ticket is yours to work again. Only the asker can do this.',
    { id: str, approval: str, reason: str }, ['id', 'approval', 'reason']),
  tool('muster_block', 'Mark your ticket blocked, with the reason. A block never reaches the short list of the human: if the ticket waits on his answer, use muster_ask; if it waits on his hands (a key, a file, a setting, a photo), use muster_todo, a to-do numbered D.', { id: str, reason: str }, ['id', 'reason']),
  tool('muster_unblock', 'Lift a hold. A worker lifts only its own block; a hold from a lead, the router or the human is lifted by them or someone above them; after an expired ask, ask again.', { id: str }, ['id']),
  tool('muster_done', 'Say your ticket is done, and say what you skipped. It is finished only when its check passes; you cannot report that yourself. One exception: a ticket he himself marked as having nothing to judge (human, mode ack, set by him; not back from a failed check; worked by you alone) closes on your word, so the first line of its evidence must say what was done. A ticket with a goal never closes on your word: answer every one of its limits by name with its evidence (answers: {"L1": "...", "L2": "..."}) and say what you spent (spent: {hours, tokens where you can count them}); a done that leaves a limit unanswered is refused.',
    { id: str, evidence: str, skipped: str, answers: { type: 'object' }, spent: { type: 'object' } }, ['id']),
  tool('muster_review', 'As the assigned reviewer, report whether a ticket passes, with what you saw. A passing review must include method: "ran" (you ran it) or "read" (you read it only).', { id: str, pass: { type: 'boolean' }, evidence: str, method: { type: 'string', enum: ['ran', 'read'] } }, ['id', 'pass', 'evidence']),
  tool('muster_attach', 'Attach a file (a screenshot, a log) to a ticket you work, review, steer or were named a second reader on. data is the file in base64, up to 8 MB; for anything larger (a video, a build) run scripts/attach.sh <ticket> <file>, which streams it. A picture shows and a video or sound plays on the card the human reads. Files the human attached are fetched over HTTP: GET /api/tickets/<id>/files/<sha256>.', { id: str, name: str, type: str, data: str }, ['id', 'name', 'data']),
  tool('muster_inbox', 'What the board has for you since you last acknowledged. Each item is a nudge; the ticket is the record.'),
  tool('muster_inbox_ack', 'Acknowledge inbox items up to an id.', { upTo: { type: 'number' } }, ['upTo']),
  tool('muster_set', 'Router (or worker, for preview links only): change a ticket\'s fields (title, why, project, labels, reviewer, readers, check, goal, blockedBy, parent, epic, relates, duplicates, repo, notBefore, gate, preview; worker, notBefore and gate only while it is queued). preview is a list of up to 4 {label, url} http/https preview links shown as one-tap buttons under the title on ask/check cards and the ticket page; setting preview replaces the list and [] clears it, and the ticket\'s worker may update it each turn. readers are second readers: seats asked for their read, who write notes and attach files on the ticket and never pass its check. blind: true seals their reads and the reviewer notes from one another until all are in; most tickets need no such rigor. Nobody who worked a ticket sets its check, reviewer or goal, and a goal does not change while the ticket waits on its check. Whoever takes a goal off does not then work that ticket until someone who did not take it off sets one. A ticket he marked as having nothing to judge keeps his title and his why: only he changes those, so tidy it with a note instead.', { id: str, fields: { type: 'object' }, quiet }, ['id', 'fields']),
  tool('muster_reassign', 'Router: move a queued, claimed or blocked ticket to another seat. It goes back to queued for that seat to claim. A ticket he marked as having nothing to judge closes on its worker\'s word only if no other seat ever claimed it: move it before anyone claims, or it will wait for his tap.', { id: str, to: str, quiet }, ['id', 'to']),
  tool('muster_answer', 'Lead or router: answer an ask that is the seat\'s own to do ("yours, go on"), with the reason. Name the ask by its id. The human sees every answer for a week and can overturn it.', { id: str, approval: str, note: str }, ['id', 'approval', 'note']),
  tool('muster_promote', 'Asker, project lead, router or human: promote an open ask from the lead or foreman stage up to the human. Name the ask by its id. To the human an ordinary ask needs a recommendation (one of its options) and the strongest reason against it; to-dos need neither. Optional ready_for sets or changes what it needs from the human (decision | phone | office | quiet | setup | time).', { id: str, approval: str, recommend: str, against: str, ready_for: str }, ['id', 'approval']),
  tool('muster_tag', 'Asker, project lead, router or human: set or change ready_for (decision | phone | office | quiet | setup | time) on any open ask or to-do at any stage without altering any other field.', { id: str, approval: str, ready_for: str, quiet }, ['id', 'approval', 'ready_for']),
  tool('muster_resume', 'Asker, worker, project lead, router or human: bring back an ask or to-do that the human put off with his own words (e.g. "a quiet hour") when the condition fits. Timed deferrals come back by themselves; only the human cancels a timed deferral early.', { id: str, approval: str }, ['id', 'approval']),
  tool('muster_project', 'Router: create a project, or name its lead (a seat that triages its asks and assigns and reviews its work). Every ticket belongs to a project.', { name: str, lead: str }, ['name']),
  tool('muster_decide', 'Router: decide an ask, only under a live grant of its kind, and never your own ask. The human sees every such call.', { id: str, approval: str, choice: str, grant: str, note: str }, ['id', 'approval', 'choice', 'grant']),
  tool('muster_cancel', 'Router: cancel a ticket, with the reason. Its open asks close with it: each is recorded on the ticket with your reason and its asker is told. On an epic with open children, they are named on it and in the reply.', { id: str, reason: str, quiet }, ['id', 'reason']),
  tool('muster_holdings', 'List active hardware/resource holdings, recent closes, and per-resource queues with each request\'s place and estimated start time.'),
  tool('muster_hold_request', 'Request a holding on a shared resource (for example fermion-gpu, lepton-gpu, threadchip-gpu) with terms and a length in minutes. Joins the resource\'s queue and auto-grants when the resource is free and the collector box check passes.',
    { resource: str, terms: str, lengthMinutes: { type: 'integer' }, ticket: str, seat: str }, ['resource', 'terms', 'lengthMinutes']),
  tool('muster_hold_close', 'Close a holding you hold (or as router/human), recording your box release reading. Triggers the next queued request once the collector box check passes.',
    { id: str, reading: str, released: { type: 'number' } }, ['id', 'reading']),
  tool('muster_hold_queue', 'Manage a holding queue: withdraw (requester or router), or router/human actions reorder, move_end, refuse, pause, resume, each with a reason on the record.',
    { action: str, request: str, resource: str, order: { type: 'array', items: str }, reason: str }, ['action']),
];

function call(app, actor, name, a) {
  const id = typeof a.id === 'string' ? a.id : '';
  const P = (verb, body = {}) => app.api(actor, 'POST', `/api/tickets/${encodeURIComponent(id)}/${verb}`, a.quiet === true ? { ...body, quiet: true } : body);
  switch (name) {
    case 'muster_me': return app.api(actor, 'GET', '/api/me');
    case 'muster_ticket': return app.api(actor, 'GET', `/api/tickets/${encodeURIComponent(id)}`);
    case 'muster_list': {
      const q = new URLSearchParams();
      for (const k of ['state', 'project', 'worker']) if (typeof a[k] === 'string' && a[k]) q.set(k, a[k]);
      if (a.open) q.set('open', '1');
      return app.api(actor, 'GET', '/api/tickets?' + q.toString());
    }
    case 'muster_open': return app.api(actor, 'POST', '/api/tickets', a);
    case 'muster_claim': return P('claim');
    case 'muster_heartbeat': return app.api(actor, 'POST', '/api/heartbeat', { vendor: a.vendor, box: a.box });
    case 'muster_note': return P('note', { text: a.text, ...(a.read === true ? { read: true } : {}), ...(a.about !== undefined ? { about: a.about } : {}), ...(a.audience !== undefined ? { audience: a.audience } : {}) });
    case 'muster_hold': return P('heartbeat', { hours: a.hours });
    case 'muster_link': return P('link', { url: a.url, label: a.label });
    case 'muster_todo': return P('ask', { action: true, what: a.what, why: a.why, ...(a.ready_for !== undefined ? { ready_for: a.ready_for } : {}) });
    case 'muster_ask': return P('ask', { what: a.what, why: a.why, options: a.options, recommend: a.recommend, against: a.against, grantKind: a.grantKind, expiresInMinutes: a.expiresInMinutes, ...(a.ready_for !== undefined ? { ready_for: a.ready_for } : {}), ...(a.effects !== undefined ? { effects: a.effects } : {}) });
    case 'muster_withdraw': return P('withdraw', { approval: a.approval, reason: a.reason });
    case 'muster_block': return P('block', { reason: a.reason });
    case 'muster_unblock': return P('unblock');
    case 'muster_done': return P('done', { evidence: a.evidence, skipped: a.skipped, answers: a.answers, spent: a.spent });
    case 'muster_review': return P('check-result', { pass: a.pass, evidence: a.evidence, ...(a.method !== undefined ? { method: a.method } : {}) });
    case 'muster_attach': return P('attach', { name: a.name, type: a.type, data: a.data });
    case 'muster_inbox': return app.api(actor, 'GET', '/api/inbox');
    case 'muster_inbox_ack': return app.api(actor, 'POST', '/api/inbox/ack', { upTo: a.upTo });
    case 'muster_set': return P('set', { fields: a.fields });
    case 'muster_reassign': return P('reassign', { to: a.to });
    case 'muster_answer': return P('answer', { approval: a.approval, note: a.note });
    case 'muster_promote': return P('promote', { approval: a.approval, recommend: a.recommend, against: a.against, ...(a.ready_for !== undefined ? { ready_for: a.ready_for } : {}) });
    case 'muster_tag': return P('tag', { approval: a.approval, ready_for: a.ready_for });
    case 'muster_resume': return P('defer', { approval: a.approval, clear: true });
    case 'muster_project': return app.api(actor, 'POST', '/api/projects', { name: a.name, lead: a.lead });
    case 'muster_decide': return P('decide', { approval: a.approval, choice: a.choice, grant: a.grant, note: a.note });
    case 'muster_cancel': return P('cancel', { reason: a.reason });
    case 'muster_holdings': return app.api(actor, 'GET', '/api/holdings');
    case 'muster_hold_request': return app.api(actor, 'POST', '/api/holdings/requests', { resource: a.resource, terms: a.terms, lengthMinutes: a.lengthMinutes, ...(a.ticket ? { ticket: a.ticket } : {}), ...(a.seat ? { seat: a.seat } : {}) });
    case 'muster_hold_close': return app.api(actor, 'POST', `/api/holdings/${encodeURIComponent(id)}/close`, { reading: a.reading, ...(a.released !== undefined ? { released: a.released } : {}) });
    case 'muster_hold_queue': {
      const actName = typeof a.action === 'string' ? a.action : '';
      const reqId = typeof a.request === 'string' ? encodeURIComponent(a.request) : '';
      const resName = typeof a.resource === 'string' ? encodeURIComponent(a.resource) : '';
      if (actName === 'withdraw') return app.api(actor, 'POST', `/api/holdings/requests/${reqId}/withdraw`, { reason: a.reason });
      if (actName === 'refuse') return app.api(actor, 'POST', `/api/holdings/requests/${reqId}/refuse`, { reason: a.reason });
      if (actName === 'move_end') return app.api(actor, 'POST', `/api/holdings/requests/${reqId}/move-end`, { reason: a.reason });
      if (actName === 'reorder') return app.api(actor, 'POST', `/api/holdings/queues/${resName}/reorder`, { order: a.order, reason: a.reason });
      if (actName === 'pause') return app.api(actor, 'POST', `/api/holdings/queues/${resName}/pause`, { paused: true, reason: a.reason });
      if (actName === 'resume') return app.api(actor, 'POST', `/api/holdings/queues/${resName}/pause`, { paused: false, reason: a.reason });
      return { status: 400, body: { ok: false, code: 'bad_request', message: 'action must be withdraw, refuse, move_end, reorder, pause, or resume' } };
    }
    default: return null;
  }
}

/* handle(app, actor, message) -> a JSON-RPC response object, or null for a notification. */
export function handle(app, actor, msg) {
  const isMsg = !!msg && typeof msg === 'object' && !Array.isArray(msg);
  const id = isMsg && (typeof msg.id === 'string' || typeof msg.id === 'number') ? msg.id : null;
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  if (!isMsg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'not a JSON-RPC 2.0 request');
  if (msg.id === undefined) return null; // notifications (initialized, cancelled) need no answer
  const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params) ? msg.params : {};
  switch (msg.method) {
    case 'initialize':
      return reply({ protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18', capabilities: { tools: {} },
        serverInfo: { name: 'muster', version: '0.3.0' },
        instructions: 'A board for agent crews. Start with muster_me. A ticket is finished only when its check passes; you never report your own (a ticket he marked as having nothing to judge closes on your word). Work that is yours to do with a green check needs no ask: do it and report. To ask, use muster_ask with your recommendation and the case against it, and keep working on something else; an ask left unanswered is never a yes. A message from the board is a nudge: read the ticket before you act.' });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: TOOLS });
    case 'tools/call': {
      const name = typeof params.name === 'string' ? params.name : '';
      const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
      const r = call(app, actor, name, args);
      if (!r) return fail(-32602, `no tool ${name.slice(0, 60)}`);
      return reply({ content: [{ type: 'text', text: JSON.stringify(r.body) }], isError: r.status !== 200 });
    }
    default: return fail(-32601, `no method ${msg.method.slice(0, 60)}`);
  }
}
