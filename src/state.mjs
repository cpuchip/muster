/* state.mjs: muster's ticket rules.
 *
 * Pure: no clock, no disk, no network. The server passes `now` (ms since the epoch) and the actor in, appends the
 * events decide() returns to the log, and rebuilds everything on start by replaying the log through apply().
 * Two properties everything else leans on:
 *   - apply() reads nothing but the event, so a replay is the same state on any machine with any settings;
 *   - decide() builds every event from values it has checked (short, well-formed strings; finite numbers), so
 *     nothing a caller sends can sit in the log and break a later reader.
 *
 * Roles: `seat` (a worker), `foreman` (opens, scopes, assigns, triages asks; decides them only under a grant the
 * human made), `human` (decides anything), `service` (the board's own checker and clock, never a token).
 */

export const STATES = ['queued', 'claimed', 'needs_foreman', 'needs_human', 'blocked', 'claimed_done', 'checked_done', 'failed', 'canceled'];
export const OPEN = new Set(['queued', 'claimed', 'needs_foreman', 'needs_human', 'blocked', 'claimed_done']);
export const CLOSED = new Set(['checked_done', 'failed', 'canceled']);
export const CHECK_KINDS = new Set(['commit', 'ci', 'review', 'human']);
export const DEFAULT_LEASE_MS = 60 * 60 * 1000;
export const DEFAULT_TRIAGE_MS = 4 * 60 * 60 * 1000;
export const RESERVED_NAMES = new Set(['board', 'human', 'service', 'system']);
/* An ask must fit a phone screen. */
export const LIMITS = { title: 200, why: 2000, project: 60, label: 40, labels: 10, note: 4000, url: 500, linkLabel: 100,
  what: 200, askWhy: 600, against: 600, option: 60, options: 4, reason: 500, evidence: 1000, decisionNote: 1000, scope: 300, kind: 40, blockers: 20 };

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const TICKET = /^T[1-9][0-9]{0,8}$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*\/[A-Za-z0-9_][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*$/;
const SHA = /^[0-9a-fA-F]{7,40}$/;
const REF = /^[A-Za-z0-9_][A-Za-z0-9_\/-]*(\.[A-Za-z0-9_\/-]+)*$/;
const WORKFLOW = /^[A-Za-z0-9][A-Za-z0-9_. -]{0,99}$/;
const SETTABLE = new Set(['title', 'why', 'project', 'labels', 'owner', 'reviewer', 'check', 'worker', 'blockedBy', 'parent']);

export function newStore({ leaseMs = DEFAULT_LEASE_MS, triageMs = DEFAULT_TRIAGE_MS } = {}) {
  return { tickets: new Map(), grants: new Map(), nextTicket: 1, nextApproval: 1, leaseMs, triageMs };
}

const refuse = (code, message) => ({ ok: false, code, message });
const accept = (events) => ({ ok: true, events });
export const validName = (v) => typeof v === 'string' && NAME.test(v) && !RESERVED_NAMES.has(v.toLowerCase());

/* text(v, max): a well-formed string no longer than max. need=true also refuses an empty one. */
function text(v, max, need = false) {
  return typeof v === 'string' && v.length <= max && v.isWellFormed() && (!need || v.trim().length > 0);
}
const optText = (v, max) => v === undefined || v === null || text(v, max);
const canSteer = (actor) => actor.role === 'foreman' || actor.role === 'human';

/* cleanCheck: a check rebuilt from checked parts, or null if it is not one. */
function cleanCheck(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c) || !CHECK_KINDS.has(c.kind)) return null;
  if (c.kind === 'commit') {
    if (!text(c.repo, 140) || !REPO.test(c.repo) || !text(c.branch, 200) || !REF.test(c.branch) || !text(c.commit, 40) || !SHA.test(c.commit)) return null;
    return { kind: 'commit', repo: c.repo, branch: c.branch, commit: c.commit };
  }
  if (c.kind === 'ci') {
    if (!text(c.repo, 140) || !REPO.test(c.repo) || !text(c.workflow, 100) || !WORKFLOW.test(c.workflow) || !text(c.commit, 40) || !SHA.test(c.commit)) return null;
    return { kind: 'ci', repo: c.repo, workflow: c.workflow, commit: c.commit };
  }
  return { kind: c.kind };
}

/* cleanFields: the settable fields of a ticket, each checked; returns {fields} or {error}. */
function cleanFields(S, raw, selfId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'fields must be an object' };
  const out = {};
  for (const k of Object.keys(raw)) {
    const v = raw[k];
    if (!SETTABLE.has(k)) return { error: `${k} cannot be set` };
    if (k === 'title') { if (!text(v, LIMITS.title, true)) return { error: `title is 1 to ${LIMITS.title} characters` }; out.title = v; }
    if (k === 'why') { if (!text(v, LIMITS.why)) return { error: `why is at most ${LIMITS.why} characters` }; out.why = v; }
    if (k === 'project') { if (!text(v, LIMITS.project)) return { error: `project is at most ${LIMITS.project} characters` }; out.project = v; }
    if (k === 'labels') {
      if (!Array.isArray(v) || v.length > LIMITS.labels || !v.every((x) => text(x, LIMITS.label, true))) return { error: 'labels is a short list of short strings' };
      out.labels = [...v];
    }
    if (k === 'owner' || k === 'worker' || k === 'reviewer') {
      if (v !== null && !(k === 'owner' ? (typeof v === 'string' && NAME.test(v)) : validName(v))) return { error: `${k} is a seat name, or null` };
      out[k] = v;
    }
    if (k === 'check') {
      if (v === null) out.check = null;
      else { const c = cleanCheck(v); if (!c) return { error: 'check must be commit, ci, review or human, with its fields' }; out.check = c; }
    }
    if (k === 'blockedBy') {
      if (!Array.isArray(v) || v.length > LIMITS.blockers) return { error: 'blockedBy is a list of ticket ids' };
      for (const id of v) {
        if (typeof id !== 'string' || !TICKET.test(id)) return { error: 'blockedBy is a list of ticket ids' };
        if (id === selfId) return { error: 'a ticket cannot block itself' };
        if (!S.tickets.has(id)) return { error: `no ticket ${id}` };
      }
      out.blockedBy = [...new Set(v)];
    }
    if (k === 'parent') {
      if (v !== null && (typeof v !== 'string' || !TICKET.test(v) || !S.tickets.has(v) || v === selfId)) return { error: 'parent is an existing ticket id, or null' };
      out.parent = v;
    }
  }
  return { fields: out };
}

/* A ticket waits on its blockedBy tickets until each is checked_done. */
export function openBlockers(S, t) {
  return (t.blockedBy || []).filter((id) => { const b = S.tickets.get(id); return !b || b.state !== 'checked_done'; });
}
/* ...and can never start while one of them is failed or canceled; that is shown to the human. */
export function deadBlockers(S, t) {
  return (t.blockedBy || []).filter((id) => { const b = S.tickets.get(id); return b && (b.state === 'failed' || b.state === 'canceled'); });
}

/* A claimed ticket is stale when its lease has run out. Stale is a flag, not a state. Held tickets (waiting on
 * someone, blocked, or done and unchecked) carry a lease with no expiry and are never stale. */
export function isStale(t, now) {
  return t.state === 'claimed' && !!t.lease && t.lease.expires !== null && now >= t.lease.expires;
}

const liveGrant = (g, now) => !!g && !g.ended && (g.ends === null || g.ends === undefined || now < g.ends);

/* decide(store, actor, req, now, ctx) -> {ok, events} | {ok:false, code, message}. It never changes the store.
 * ctx.hasForeman says whether a foreman exists to triage a seat's ask. */
export function decide(S, actor, req, now, ctx = {}) {
  if (!actor || typeof actor.name !== 'string' || !actor.role) return refuse('no_actor', 'every request names its actor and role');
  if (!['seat', 'foreman', 'human', 'service'].includes(actor.role)) return refuse('role', `a ${actor.role} does not work tickets`);
  if (!req || typeof req !== 'object' || typeof req.kind !== 'string') return refuse('bad_request', 'a request is an object with a kind');
  if (!Number.isFinite(now)) return refuse('bad_request', 'no clock');
  if (req.kind === 'grant_create' || req.kind === 'grant_end') return decideGrant(S, actor, req, now);
  const newLease = (holder, n) => ({ holder, n, expires: now + S.leaseMs });

  if (req.kind === 'open') {
    if (actor.role === 'service') return refuse('role', 'the board does not open tickets');
    const { title, why, project, labels, owner, worker, reviewer, check, blockedBy, parent } = req;
    const raw = { title, why: why ?? '', project: project ?? '', labels: labels ?? [], owner: owner ?? actor.name,
      worker: worker ?? null, reviewer: reviewer ?? null, check: check ?? null, blockedBy: blockedBy ?? [], parent: parent ?? null };
    const id = 'T' + S.nextTicket;
    const c = cleanFields(S, raw, id);
    if (c.error) return refuse('bad_request', c.error);
    const f = c.fields;
    let selfOpened = false;
    if (actor.role === 'seat') {
      // a seat may open a ticket in its own sphere: for itself, with a check the board verifies, or none yet
      if (f.worker !== null && f.worker !== actor.name) return refuse('role', 'a seat opens tickets only for itself; the foreman assigns others');
      if (f.reviewer !== null) return refuse('role', 'the foreman or the human names a reviewer');
      if (f.check && f.check.kind !== 'commit' && f.check.kind !== 'ci') return refuse('role', 'a seat may set only a commit or ci check on its own ticket');
      f.worker = actor.name; f.owner = actor.name; selfOpened = true;
    }
    if (f.reviewer && f.worker && f.reviewer === f.worker) return refuse('reviewer_is_worker', 'a ticket\'s reviewer cannot be its worker');
    return accept([{ kind: 'open', ticket: id, seq: 0, by: actor.name, role: actor.role, at: now, fields: f, selfOpened }]);
  }

  if (typeof req.ticket !== 'string') return refuse('no_ticket', 'no ticket named');
  const t = S.tickets.get(req.ticket);
  if (!t) return refuse('no_ticket', `no ticket ${String(req.ticket).slice(0, 20)}`);
  const clock = req.kind === 'approval_expire' || (req.kind === 'promote' && actor.role === 'service');
  if (!clock && req.seq !== t.seq) return refuse('stale_seq', `ticket ${t.id} is at seq ${t.seq}; read it again`);
  const ev = (kind, extra = {}) => ({ kind, ticket: t.id, seq: t.seq, by: actor.name, role: actor.role, at: now, ...extra });
  const isWorker = t.worker === actor.name && actor.role !== 'human' && actor.role !== 'service';
  const worked = t.workedBy.includes(actor.name) && actor.role !== 'human';
  const leaseOk = () => !!t.lease && req.lease === t.lease.n;
  const fenced = () => refuse('fenced', `that lease was replaced; ${t.id} is at lease ${t.lease ? t.lease.n : 'none'}`);
  const nextLease = (holder) => newLease(holder, (t.lease ? t.lease.n : 0) + 1);

  switch (req.kind) {
    case 'claim': {
      if (actor.role !== 'seat' && actor.role !== 'foreman') return refuse('role', 'seats claim work');
      if (t.state !== 'queued') return refuse('not_claimable', `${t.id} is ${t.state}${t.worker ? ' with ' + t.worker : ''}; a stale ticket is reassigned by the foreman, not taken`);
      if (t.worker && t.worker !== actor.name) return refuse('assigned', `${t.id} is assigned to ${t.worker}`);
      const waiting = openBlockers(S, t);
      if (waiting.length) return refuse('blocked_by', `${t.id} waits on ${waiting.join(', ')}`);
      if (t.reviewer === actor.name) return refuse('reviewer_is_worker', `${actor.name} is ${t.id}'s reviewer and cannot also work it`);
      return accept([ev('claim', { lease: nextLease(actor.name) })]);
    }
    case 'heartbeat': {
      if (t.state !== 'claimed' || !isWorker) return refuse('not_holder', 'only the worker of a claimed ticket renews its lease');
      if (!leaseOk()) return fenced();
      return accept([ev('heartbeat', { expires: now + S.leaseMs })]);
    }
    case 'note':
    case 'link': {
      if (!OPEN.has(t.state) && !canSteer(actor)) return refuse('closed', `${t.id} is ${t.state}`);
      if (actor.role === 'service') return refuse('role', 'the board does not write notes');
      if (actor.role === 'seat' && !isWorker && t.reviewer !== actor.name) return refuse('role', 'only the worker, the reviewer, the foreman or the human writes on a ticket');
      if (isWorker && t.state === 'claimed' && !leaseOk()) return fenced();
      let extra;
      if (req.kind === 'note') {
        if (!text(req.text, LIMITS.note, true)) return refuse('bad_request', `a note is 1 to ${LIMITS.note} characters`);
        extra = { text: req.text };
      } else {
        if (!text(req.url, LIMITS.url, true) || !/^https?:\/\/[^\s]+$/.test(req.url)) return refuse('bad_request', 'a link is an http or https address');
        if (!optText(req.label, LIMITS.linkLabel)) return refuse('bad_request', 'a link label is a short string');
        extra = { url: req.url, label: req.label || '' };
      }
      const out = [ev(req.kind, extra)];
      if (isWorker && t.state === 'claimed') out.push({ ...ev('heartbeat', { expires: now + S.leaseMs }), seq: t.seq + 1 });
      return accept(out);
    }
    case 'set': {
      if (!canSteer(actor)) return refuse('role', 'only the foreman or the human changes a ticket\'s fields');
      const c = cleanFields(S, req.fields, t.id);
      if (c.error) return refuse('bad_request', c.error);
      const f = c.fields;
      if (Object.keys(f).length === 0) return refuse('bad_request', 'nothing to set');
      if ('worker' in f && t.state !== 'queued') return refuse('wrong_state', `${t.id} is ${t.state}; use reassign to move work that has started`);
      if (('check' in f || 'reviewer' in f) && worked) return refuse('own_work', `${actor.name} worked ${t.id}; someone else sets its check and its reviewer`);
      if ('check' in f && t.check && t.check.kind === 'human' && actor.role !== 'human') return refuse('role', 'only the human takes a ticket out of his own hands');
      const reviewer = 'reviewer' in f ? f.reviewer : t.reviewer;
      const worker = 'worker' in f ? f.worker : t.worker;
      if (reviewer && worker && reviewer === worker) return refuse('reviewer_is_worker', 'a ticket\'s reviewer cannot be its worker');
      if (reviewer && t.workedBy.includes(reviewer)) return refuse('reviewer_is_worker', `${reviewer} worked ${t.id} and cannot review it`);
      return accept([ev('set', { fields: f })]);
    }
    case 'reassign': {
      // no seat takes a sibling's ticket by itself; the foreman or the human moves it
      if (!canSteer(actor)) return refuse('role', 'only the foreman or the human reassigns a ticket');
      if (!['queued', 'claimed', 'blocked'].includes(t.state)) return refuse('wrong_state', `${t.id} is ${t.state}`);
      if (!validName(req.to)) return refuse('bad_request', 'reassign to a seat name');
      if (req.to === t.reviewer) return refuse('reviewer_is_worker', `${req.to} is ${t.id}'s reviewer`);
      if (req.to === t.worker && t.state === 'queued') return refuse('bad_request', `${t.id} is already ${req.to}'s`);
      return accept([ev('reassign', { to: req.to, from: t.worker })]);
    }
    case 'request_approval': {
      if (t.state !== 'claimed') return refuse('wrong_state', `${t.id} is ${t.state}; asks are made from claimed`);
      if (actor.role === 'service') return refuse('role', 'the board does not ask');
      if (!(isWorker || canSteer(actor))) return refuse('role', 'the worker, the foreman or the human asks');
      if (isWorker && !leaseOk()) return fenced();
      if (!text(req.what, LIMITS.what, true)) return refuse('bad_request', `what is asked must fit a phone: 1 to ${LIMITS.what} characters`);
      if (!optText(req.why, LIMITS.askWhy) || !optText(req.against, LIMITS.against)) return refuse('bad_request', `why and against are at most ${LIMITS.askWhy} characters each`);
      const o = req.options;
      if (!Array.isArray(o) || o.length < 2 || o.length > LIMITS.options || !o.every((x) => text(x, LIMITS.option, true)) || new Set(o).size !== o.length) {
        return refuse('bad_request', `an ask has 2 to ${LIMITS.options} different short options`);
      }
      const recommend = req.recommend ?? null;
      if (recommend !== null && !o.includes(recommend)) return refuse('bad_request', 'the recommendation must be one of the options');
      const grantKind = req.grantKind ?? null;
      if (grantKind !== null && !(text(grantKind, LIMITS.kind, true) && NAME.test(grantKind))) return refuse('bad_request', 'grantKind is a short name');
      const expires = req.expiresAt ?? null;
      if (expires !== null && !(Number.isFinite(expires) && expires >= now + 5 * 60 * 1000)) return refuse('bad_request', 'an ask expires at least five minutes from now, or never');
      const to = actor.role === 'seat' && ctx.hasForeman ? 'foreman' : 'human';
      const against = req.against || '';
      if (to === 'human' && (recommend === null || !against.trim())) {
        return refuse('bad_request', 'an ask that goes to the human carries a recommendation and the strongest reason against it');
      }
      return accept([ev('request_approval', { approval: { id: 'A' + S.nextApproval, by: actor.name, what: req.what, why: req.why || '',
        options: [...o], recommend, against, grantKind, expires, to, askedAt: now } })]);
    }
    case 'promote': {
      // the foreman takes an ask to the human; the board does it by itself if the ask sat untriaged too long
      if (t.state !== 'needs_foreman' || !t.approval) return refuse('wrong_state', `${t.id} has no ask with the foreman`);
      const a = t.approval;
      if (actor.role === 'service') {
        if (now - a.askedAt < S.triageMs) return refuse('not_due', 'the foreman still has time');
        return accept([ev('promote', { recommend: a.recommend, against: a.against, auto: true })]);
      }
      if (!canSteer(actor)) return refuse('role', 'the foreman or the human promotes an ask');
      const recommend = req.recommend ?? a.recommend;
      const against = req.against ?? a.against;
      if (recommend === null || !a.options.includes(recommend)) return refuse('bad_request', 'promote with a recommendation that is one of the options');
      if (!text(against, LIMITS.against, true)) return refuse('bad_request', `promote with the strongest reason against the recommendation (up to ${LIMITS.against} characters)`);
      return accept([ev('promote', { recommend, against, auto: false })]);
    }
    case 'answer': {
      // the foreman's "this one is yours to do": execution with a green check is act and report, not an ask
      if (t.state !== 'needs_foreman' || !t.approval) return refuse('wrong_state', `${t.id} has no ask with the foreman`);
      if (actor.role !== 'foreman') return refuse('role', 'the foreman answers an ask; the human decides it');
      if (t.approval.by === actor.name) return refuse('own_ask', 'the asker never answers its own ask');
      if (!text(req.note, LIMITS.decisionNote, true)) return refuse('bad_request', 'an answer says why, in words');
      return accept([ev('answer', { approval: t.approval.id, note: req.note, lease: nextLease(t.worker) })]);
    }
    case 'decide_approval': {
      if ((t.state !== 'needs_human' && t.state !== 'needs_foreman') || !t.approval || t.approval.id !== req.approval) return refuse('no_approval', `no open ask ${String(req.approval).slice(0, 12)} on ${t.id}`);
      if (typeof req.choice !== 'string' || !t.approval.options.includes(req.choice)) return refuse('bad_choice', `choice must be one of: ${t.approval.options.join(' | ')}`);
      if (!optText(req.note, LIMITS.decisionNote)) return refuse('bad_request', `a note is at most ${LIMITS.decisionNote} characters`);
      const ends = req.ends === true;
      const base = { approval: t.approval.id, choice: req.choice, note: req.note || '', ends, lease: ends ? null : nextLease(t.worker) };
      if (actor.role === 'human') return accept([ev('decide_approval', { ...base, under: null })]);
      if (actor.role === 'foreman') {
        const g = typeof req.grant === 'string' ? S.grants.get(req.grant) : null;
        if (!liveGrant(g, now)) return refuse('no_grant', 'the foreman decides only under a live grant the human created');
        if (!t.approval.grantKind || t.approval.grantKind !== g.kind) return refuse('outside_grant', `grant ${g.id} covers ${g.kind}; this ask is ${t.approval.grantKind || 'unclassed'}`);
        if (t.approval.by === actor.name) return refuse('own_ask', 'the asker never decides its own ask');
        return accept([ev('decide_approval', { ...base, under: g.id })]);
      }
      return refuse('role', 'only the human decides an ask, or the foreman under a grant');
    }
    case 'approval_expire': {
      if (actor.role !== 'service') return refuse('role', 'only the board expires an ask');
      if ((t.state !== 'needs_human' && t.state !== 'needs_foreman') || !t.approval || t.approval.expires === null || now < t.approval.expires) return refuse('not_expired', 'nothing to expire');
      // silence is never leave to go on: the ticket is blocked until the ask is made again
      return accept([ev('approval_expire', { approval: t.approval.id, reason: `the ask "${t.approval.what}" expired with no decision; ask again` })]);
    }
    case 'block':
    case 'unblock': {
      if (actor.role === 'service') return refuse('role', 'the board does not block');
      if (!(isWorker || canSteer(actor))) return refuse('role', 'the worker, the foreman or the human blocks or unblocks');
      if (req.kind === 'block') {
        if (t.state !== 'claimed') return refuse('wrong_state', `${t.id} is ${t.state}`);
        if (!text(req.reason, LIMITS.reason, true)) return refuse('bad_request', 'a block needs a reason');
        if (isWorker && !leaseOk()) return fenced();
        return accept([ev('block', { reason: req.reason })]);
      }
      if (t.state !== 'blocked') return refuse('wrong_state', `${t.id} is ${t.state}`);
      return accept([ev('unblock', { lease: nextLease(t.worker) })]);
    }
    case 'done': {
      if (t.state !== 'claimed' || !isWorker) return refuse('not_holder', 'only the worker of a claimed ticket marks it done');
      if (!leaseOk()) return fenced();
      if (!t.check) return refuse('no_check', `${t.id} has no check; one is set before it can be done`);
      if (!optText(req.evidence, LIMITS.evidence) || !optText(req.skipped, LIMITS.evidence)) return refuse('bad_request', `evidence and skipped are at most ${LIMITS.evidence} characters`);
      return accept([ev('done', { evidence: req.evidence || '', skipped: req.skipped || '' })]);
    }
    case 'check_result': {
      if (t.state !== 'claimed_done') return refuse('wrong_state', `${t.id} is ${t.state}; results are for claimed_done`);
      if (!t.check) return refuse('no_check', `${t.id} has no check`);
      if (t.workedBy.includes(actor.name) && actor.role !== 'human') return refuse('own_work', 'no one reports the check on a ticket they worked');
      const k = t.check.kind;
      const allowed = (k === 'review' && actor.name === t.reviewer && actor.role !== 'service' && actor.role !== 'human')
        || ((k === 'commit' || k === 'ci') && actor.role === 'service')
        || (k === 'human' && actor.role === 'human');
      if (!allowed) return refuse('role', `a ${k} check is reported by ${k === 'review' ? 'the assigned reviewer' : k === 'human' ? 'the human' : 'the board'}`);
      if (req.pass !== true && req.pass !== false) return refuse('bad_request', 'pass must be true or false');
      if (!optText(req.evidence, LIMITS.evidence)) return refuse('bad_request', `evidence is at most ${LIMITS.evidence} characters`);
      if (k === 'review' && !(req.evidence || '').trim()) return refuse('bad_request', 'a review says what it saw: evidence is required');
      return accept([ev('check_result', { pass: req.pass, evidence: req.evidence || '', how: k === 'review' ? 'peer' : k === 'human' ? 'human' : 'forge',
        lease: req.pass ? null : nextLease(t.worker) })]);
    }
    case 'overturn': {
      if (actor.role !== 'human') return refuse('role', 'only the human overturns a decision');
      const d = t.decisions.find((x) => x.approval === req.approval);
      if (!d) return refuse('no_decision', `no decision ${String(req.approval).slice(0, 12)} on ${t.id}`);
      if (d.overturned) return refuse('already', 'that decision is already overturned');
      if (!optText(req.note, LIMITS.decisionNote)) return refuse('bad_request', `a note is at most ${LIMITS.decisionNote} characters`);
      return accept([ev('overturn', { approval: d.approval, note: req.note || '' })]);
    }
    case 'reopen': {
      // his discernment overrules any or all of us, a passed check included
      if (actor.role !== 'human') return refuse('role', 'only the human reopens a closed ticket');
      if (!CLOSED.has(t.state)) return refuse('wrong_state', `${t.id} is ${t.state}, not closed`);
      if (!optText(req.note, LIMITS.decisionNote)) return refuse('bad_request', `a note is at most ${LIMITS.decisionNote} characters`);
      return accept([ev('reopen', { note: req.note || '', from: t.state })]);
    }
    case 'fail':
    case 'cancel': {
      if (!canSteer(actor)) return refuse('role', 'only the foreman or the human fails or cancels a ticket');
      if (!OPEN.has(t.state)) return refuse('closed', `${t.id} is ${t.state}`);
      if (!text(req.reason, LIMITS.reason, true)) return refuse('bad_request', 'say why, in words');
      return accept([ev(req.kind, { reason: req.reason })]);
    }
    default:
      return refuse('bad_kind', 'unknown request kind');
  }
}

function decideGrant(S, actor, req, now) {
  if (actor.role !== 'human') return refuse('role', 'only the human creates or ends a grant');
  if (req.kind === 'grant_create') {
    if (!text(req.kindName, LIMITS.kind, true) || !NAME.test(req.kindName)) return refuse('bad_request', 'a grant kind is a short name (letters, digits, - and _)');
    if (!text(req.scope, LIMITS.scope, true)) return refuse('bad_request', 'a grant says its scope in words');
    const ends = req.ends ?? null;
    if (ends !== null && !(Number.isFinite(ends) && ends > now)) return refuse('bad_request', 'a grant ends at a time after now, or never');
    return accept([{ kind: 'grant_create', grant: { id: 'G' + (S.grants.size + 1), kind: req.kindName, scope: req.scope, ends }, by: actor.name, role: actor.role, at: now }]);
  }
  const g = typeof req.grant === 'string' ? S.grants.get(req.grant) : null;
  if (!g || g.ended) return refuse('no_grant', 'no live grant by that id');
  return accept([{ kind: 'grant_end', grantId: g.id, by: actor.name, role: actor.role, at: now }]);
}

/* apply(store, event): fold one event into the store. It reads only the event and the store's tickets and
 * grants, never a setting, so live state and replayed state are the same. */
export function apply(S, e) {
  if (e.kind === 'grant_create') { S.grants.set(e.grant.id, { ...e.grant, ended: false, at: e.at }); return; }
  if (e.kind === 'grant_end') { const g = S.grants.get(e.grantId); if (g) g.ended = true; return; }
  if (e.kind === 'open') {
    S.tickets.set(e.ticket, { id: e.ticket, seq: 1, state: 'queued', ...e.fields, selfOpened: !!e.selfOpened, lease: null, approval: null,
      lastCheck: null, closedHow: null, closedWhy: null, blocked: null, opened: e.at, updated: e.at, decisions: [], workedBy: [], reopened: 0 });
    const n = Number(e.ticket.slice(1));
    if (n >= S.nextTicket) S.nextTicket = n + 1;
    return;
  }
  const t = S.tickets.get(e.ticket);
  if (!t) throw new Error(`apply: no ticket ${e.ticket}`);
  t.seq += 1;
  t.updated = e.at;
  const hold = () => { if (t.lease) t.lease = { ...t.lease, expires: null }; };
  switch (e.kind) {
    case 'claim':
      t.state = 'claimed'; t.worker = e.lease.holder; t.lease = e.lease;
      if (!t.workedBy.includes(t.worker)) t.workedBy.push(t.worker);
      break;
    case 'heartbeat': t.lease = { ...t.lease, expires: e.expires }; break;
    case 'note': case 'link': break;
    case 'set': Object.assign(t, e.fields); break;
    case 'reassign': t.worker = e.to; t.state = 'queued'; t.lease = t.lease ? { ...t.lease, holder: null, expires: null } : null; t.blocked = null; break;
    case 'request_approval': {
      t.state = e.approval.to === 'foreman' ? 'needs_foreman' : 'needs_human'; t.approval = e.approval; hold();
      const n = Number(e.approval.id.slice(1));
      if (n >= S.nextApproval) S.nextApproval = n + 1;
      break;
    }
    case 'promote':
      t.approval = { ...t.approval, recommend: e.recommend, against: e.against, to: 'human', promotedBy: e.by, auto: !!e.auto, promotedAt: e.at };
      t.state = 'needs_human';
      break;
    case 'answer':
      t.decisions.push({ approval: e.approval, what: t.approval ? t.approval.what : '', choice: null, answered: true, note: e.note, by: e.by, under: null, at: e.at });
      t.approval = null; t.state = 'claimed'; t.lease = e.lease;
      break;
    case 'decide_approval':
      t.decisions.push({ approval: e.approval, what: t.approval ? t.approval.what : '', choice: e.choice, note: e.note || '', by: e.by, under: e.under, at: e.at });
      t.approval = null;
      if (e.ends) { t.state = 'canceled'; t.lease = null; } else { t.state = 'claimed'; t.lease = e.lease; }
      break;
    case 'approval_expire': t.approval = null; t.state = 'blocked'; t.blocked = e.reason; hold(); break;
    case 'block': t.state = 'blocked'; t.blocked = e.reason; hold(); break;
    case 'unblock': t.state = 'claimed'; t.blocked = null; t.lease = e.lease; break;
    case 'done': t.state = 'claimed_done'; hold(); break;
    case 'check_result':
      t.lastCheck = { pass: e.pass, by: e.by, evidence: e.evidence, how: e.how, at: e.at };
      if (e.pass) { t.state = 'checked_done'; t.lease = null; t.closedHow = e.how; } else { t.state = 'claimed'; t.lease = e.lease; }
      break;
    case 'overturn': {
      const d = t.decisions.find((x) => x.approval === e.approval);
      if (d) { d.overturned = true; d.overturnNote = e.note; }
      break;
    }
    case 'reopen': t.state = 'queued'; t.lease = null; t.closedHow = null; t.closedWhy = null; t.blocked = null; t.reopened += 1; break;
    case 'fail': t.state = 'failed'; t.lease = null; t.closedWhy = e.reason; break;
    case 'cancel': t.state = 'canceled'; t.lease = null; t.closedWhy = e.reason; break;
    default: throw new Error(`apply: unknown event ${e.kind}`);
  }
}

/* replay(events, opts) -> store */
export function replay(events, opts = {}) {
  const S = newStore(opts);
  for (const e of events) apply(S, e);
  return S;
}

/* submit(store, actor, req, now, ctx) -> decide, then apply what it returns. For tests and small tools. */
export function submit(S, actor, req, now, ctx = {}) {
  const r = decide(S, actor, req, now, ctx);
  if (r.ok) for (const e of r.events) apply(S, e);
  return r;
}
