/* state.mjs: muster's ticket rules.
 *
 * Pure: no clock, no disk, no network. The server passes `now` (ms since the epoch) and the actor in, appends the
 * events decide() returns to the log, and rebuilds everything on start by replaying the log through apply(). The
 * same shape as chillacks's claims ledger, from which this borrows the idea.
 *
 * Roles: `seat` (a worker), `foreman` (opens, scopes, assigns; decides approvals only under a human grant),
 * `human` (decides anything), `service` (the board's own checkers and timers).
 */

export const STATES = ['queued', 'claimed', 'needs_human', 'blocked', 'claimed_done', 'checked_done', 'failed', 'canceled'];
export const OPEN = new Set(['queued', 'claimed', 'needs_human', 'blocked', 'claimed_done']);
export const CHECK_KINDS = new Set(['commit', 'ci', 'review', 'human']);
export const DEFAULT_LEASE_MS = 60 * 60 * 1000;
const SETTABLE = new Set(['title', 'why', 'project', 'labels', 'owner', 'reviewer', 'check', 'worker', 'blockedBy', 'parent']);

export function newStore({ leaseMs = DEFAULT_LEASE_MS } = {}) {
  return { tickets: new Map(), grants: new Map(), nextTicket: 1, nextApproval: 1, leaseMs };
}

const refuse = (code, message) => ({ ok: false, code, message });
const accept = (events) => ({ ok: true, events });

function canSteer(actor) { return actor.role === 'foreman' || actor.role === 'human'; }

/* blockedBy lists tickets that must be checked_done before this one can be claimed. */
function badBlockers(S, list, self) {
  if (!Array.isArray(list)) return 'blockedBy must be a list of ticket ids';
  for (const id of list) {
    if (id === self) return 'a ticket cannot block itself';
    if (!S.tickets.has(id)) return `no ticket ${id}`;
  }
  return null;
}

export function openBlockers(S, t) {
  return (t.blockedBy || []).filter((id) => { const b = S.tickets.get(id); return !b || b.state !== 'checked_done'; });
}

function validCheck(c) {
  if (!c || typeof c !== 'object' || !CHECK_KINDS.has(c.kind)) return false;
  if (c.kind === 'commit') return !!(c.repo && c.branch && c.commit);
  if (c.kind === 'ci') return !!(c.repo && c.workflow && c.commit);
  return true;
}

/* A claimed ticket is stale when its lease has run out. Stale is a flag shown to the human, not a state. */
export function isStale(t, now) {
  return t.state === 'claimed' && !!t.lease && now >= t.lease.expires;
}

/* decide(store, actor, req, now) -> {ok, events} | {ok:false, code, message}. It never changes the store. */
export function decide(S, actor, req, now) {
  if (!actor || !actor.name || !actor.role) return refuse('no_actor', 'every request names its actor and role');
  if (!['seat', 'foreman', 'human', 'service'].includes(actor.role)) return refuse('role', `a ${actor.role} does not work tickets`);
  if (req.kind === 'grant_create' || req.kind === 'grant_end') return decideGrant(S, actor, req, now);
  if (req.kind === 'open') {
    if (!canSteer(actor)) return refuse('role', 'only the foreman or the human opens tickets');
    if (!req.title) return refuse('bad_request', 'a ticket needs a title');
    if (req.check && !validCheck(req.check)) return refuse('bad_check', 'check must be commit, ci, review or human, with its fields');
    if (req.check && req.check.kind === 'review' && req.reviewer && req.worker && req.reviewer === req.worker) {
      return refuse('reviewer_is_worker', 'a ticket\'s reviewer cannot be its worker');
    }
    const id = 'T' + S.nextTicket;
    if (req.blockedBy) { const bad = badBlockers(S, req.blockedBy, id); if (bad) return refuse('bad_blocker', bad); }
    return accept([{ kind: 'open', ticket: id, seq: 0, by: actor.name, role: actor.role, at: now,
      fields: { title: req.title, why: req.why || '', project: req.project || '', labels: req.labels || [],
        owner: req.owner || actor.name, reviewer: req.reviewer || null, check: req.check || null, worker: req.worker || null,
        blockedBy: req.blockedBy || [], parent: req.parent || null } }]);
  }
  const t = S.tickets.get(req.ticket);
  if (!t) return refuse('no_ticket', `no ticket ${req.ticket}`);
  if (req.kind !== 'approval_expire' && req.seq !== t.seq) {
    return refuse('stale_seq', `ticket ${t.id} is at seq ${t.seq}, not ${req.seq}; read it again`);
  }
  const ev = (kind, extra = {}) => ({ kind, ticket: t.id, seq: t.seq, by: actor.name, role: actor.role, at: now, ...extra });
  const isWorker = t.worker === actor.name;
  const leaseOk = () => req.lease === (t.lease && t.lease.n);

  switch (req.kind) {
    case 'claim': {
      if (actor.role === 'service') return refuse('role', 'a service does not claim work');
      if (t.state === 'queued') {
        if (t.worker && t.worker !== actor.name && actor.role === 'seat') return refuse('assigned', `${t.id} is assigned to ${t.worker}`);
        const waiting = openBlockers(S, t);
        if (waiting.length) return refuse('blocked_by', `${t.id} waits on ${waiting.join(', ')}`);
        if (t.reviewer && t.reviewer === actor.name) return refuse('reviewer_is_worker', `${actor.name} is ${t.id}'s reviewer and cannot also work it`);
        return accept([ev('claim', { lease: { holder: actor.name, n: (t.lease ? t.lease.n : 0) + 1, expires: now + S.leaseMs } })]);
      }
      if (isStale(t, now) && t.lease.holder !== actor.name) {
        return accept([ev('takeover', { from: t.lease.holder, lease: { holder: actor.name, n: t.lease.n + 1, expires: now + S.leaseMs } })]);
      }
      return refuse('not_claimable', `${t.id} is ${t.state}${t.lease ? ' and held by ' + t.lease.holder : ''}`);
    }
    case 'heartbeat': {
      if (t.state !== 'claimed' || !isWorker) return refuse('not_holder', 'only the worker of a claimed ticket renews its lease');
      if (!leaseOk()) return refuse('fenced', `lease ${req.lease} was replaced by lease ${t.lease.n}`);
      return accept([ev('heartbeat', { expires: now + S.leaseMs })]);
    }
    case 'note':
    case 'link': {
      if (!OPEN.has(t.state) && !canSteer(actor)) return refuse('closed', `${t.id} is ${t.state}`);
      if (actor.role === 'seat' && !isWorker && t.reviewer !== actor.name) return refuse('role', 'only the worker, the reviewer, the foreman or the human writes on a ticket');
      if (isWorker && t.state === 'claimed' && !leaseOk()) return refuse('fenced', `lease ${req.lease} was replaced by lease ${t.lease.n}`);
      const extra = req.kind === 'note' ? { text: String(req.text || '') } : { url: String(req.url || ''), label: String(req.label || '') };
      const out = [ev(req.kind, extra)];
      if (isWorker && t.state === 'claimed') out.push({ ...ev('heartbeat', { expires: now + S.leaseMs }), seq: t.seq + 1 });
      return accept(out);
    }
    case 'set': {
      if (!canSteer(actor)) return refuse('role', 'only the foreman or the human changes a ticket\'s fields');
      const fields = req.fields || {};
      for (const k of Object.keys(fields)) if (!SETTABLE.has(k)) return refuse('bad_field', `${k} cannot be set`);
      if ('check' in fields && fields.check !== null && !validCheck(fields.check)) return refuse('bad_check', 'check must be commit, ci, review or human, with its fields');
      const reviewer = 'reviewer' in fields ? fields.reviewer : t.reviewer;
      const worker = 'worker' in fields ? fields.worker : t.worker;
      if (reviewer && worker && reviewer === worker) return refuse('reviewer_is_worker', 'a ticket\'s reviewer cannot be its worker');
      if ('blockedBy' in fields) { const bad = badBlockers(S, fields.blockedBy, t.id); if (bad) return refuse('bad_blocker', bad); }
      return accept([ev('set', { fields })]);
    }
    case 'request_approval': {
      if (t.state !== 'claimed') return refuse('wrong_state', `${t.id} is ${t.state}; approvals are asked from claimed`);
      if (!(isWorker || canSteer(actor))) return refuse('role', 'the worker, the foreman or the human asks for an approval');
      if (isWorker && !leaseOk()) return refuse('fenced', `lease ${req.lease} was replaced by lease ${t.lease.n}`);
      if (!req.what || !Array.isArray(req.options) || req.options.length < 2) return refuse('bad_request', 'an approval needs what and at least two options');
      const id = 'A' + S.nextApproval;
      return accept([ev('request_approval', { approval: { id, what: req.what, why: req.why || '', options: req.options,
        recommend: req.recommend ?? null, grantKind: req.grantKind || null, expires: req.expiresAt || null } })]);
    }
    case 'decide_approval': {
      if (t.state !== 'needs_human' || !t.approval || t.approval.id !== req.approval) return refuse('no_approval', `no open approval ${req.approval} on ${t.id}`);
      if (!t.approval.options.includes(req.choice)) return refuse('bad_choice', `choice must be one of: ${t.approval.options.join(' | ')}`);
      if (actor.role === 'human') {
        return accept([ev('decide_approval', { approval: t.approval.id, choice: req.choice, note: req.note || '', under: null, ends: !!req.ends })]);
      }
      if (actor.role === 'foreman') {
        const g = S.grants.get(req.grant);
        if (!g || g.ended) return refuse('no_grant', 'the foreman decides only under a live grant the human created');
        if (!t.approval.grantKind || t.approval.grantKind !== g.kind) return refuse('outside_grant', `grant ${g.id} covers ${g.kind}, this approval is ${t.approval.grantKind || 'unclassed'}`);
        return accept([ev('decide_approval', { approval: t.approval.id, choice: req.choice, note: req.note || '', under: g.id, ends: !!req.ends })]);
      }
      return refuse('role', 'only the human decides an approval, or the foreman under a grant');
    }
    case 'approval_expire': {
      if (actor.role !== 'service') return refuse('role', 'only the board expires an approval');
      if (t.state !== 'needs_human' || !t.approval || !t.approval.expires || now < t.approval.expires) return refuse('not_expired', 'nothing to expire');
      return accept([ev('approval_expire', { approval: t.approval.id })]);
    }
    case 'block':
    case 'unblock': {
      if (!(isWorker || canSteer(actor))) return refuse('role', 'the worker, the foreman or the human blocks or unblocks');
      if (req.kind === 'block') {
        if (t.state !== 'claimed') return refuse('wrong_state', `${t.id} is ${t.state}`);
        if (!req.reason) return refuse('bad_request', 'a block needs a reason');
        if (isWorker && !leaseOk()) return refuse('fenced', `lease ${req.lease} was replaced by lease ${t.lease.n}`);
        return accept([ev('block', { reason: String(req.reason) })]);
      }
      if (t.state !== 'blocked') return refuse('wrong_state', `${t.id} is ${t.state}`);
      return accept([ev('unblock', { lease: { holder: t.worker, n: t.lease.n + 1, expires: now + S.leaseMs } })]);
    }
    case 'done': {
      if (t.state !== 'claimed' || !isWorker) return refuse('not_holder', 'only the worker of a claimed ticket marks it done');
      if (!leaseOk()) return refuse('fenced', `lease ${req.lease} was replaced by lease ${t.lease.n}`);
      if (!t.check) return refuse('no_check', `${t.id} has no check; the foreman sets one before it can be done`);
      return accept([ev('done', { evidence: req.evidence || null })]);
    }
    case 'check_result': {
      if (t.state !== 'claimed_done') return refuse('wrong_state', `${t.id} is ${t.state}; results are for claimed_done`);
      if (!t.check) return refuse('no_check', `${t.id} has no check`);
      if (actor.name === t.worker) return refuse('own_work', 'a worker never reports the check on its own ticket');
      const k = t.check.kind;
      const allowed = (k === 'review' && actor.name === t.reviewer)
        || ((k === 'commit' || k === 'ci') && actor.role === 'service')
        || (k === 'human' && actor.role === 'human');
      if (!allowed) return refuse('role', `a ${k} check is reported by ${k === 'review' ? 'the assigned reviewer' : k === 'human' ? 'the human' : 'the board'}`);
      if (req.pass !== true && req.pass !== false) return refuse('bad_request', 'pass must be true or false');
      return accept([ev('check_result', { pass: req.pass, evidence: req.evidence || null,
        lease: req.pass ? null : { holder: t.worker, n: (t.lease ? t.lease.n : 0) + 1, expires: now + S.leaseMs } })]);
    }
    case 'overturn': {
      // the human overturns a call the foreman made under a grant: recorded, and the worker and foreman are told
      if (actor.role !== 'human') return refuse('role', 'only the human overturns a decision');
      const d = t.decisions.find((x) => x.approval === req.approval);
      if (!d) return refuse('no_decision', `no decision ${req.approval} on ${t.id}`);
      if (d.overturned) return refuse('already', `${req.approval} is already overturned`);
      return accept([ev('overturn', { approval: req.approval, note: String(req.note || '') })]);
    }
    case 'fail':
    case 'cancel': {
      if (!canSteer(actor)) return refuse('role', 'only the foreman or the human fails or cancels a ticket');
      if (!OPEN.has(t.state)) return refuse('closed', `${t.id} is ${t.state}`);
      return accept([ev(req.kind, { reason: String(req.reason || '') })]);
    }
    default:
      return refuse('bad_kind', `unknown request kind ${req.kind}`);
  }
}

function decideGrant(S, actor, req, now) {
  if (actor.role !== 'human') return refuse('role', 'only the human creates or ends a grant');
  if (req.kind === 'grant_create') {
    if (!req.kindName || !req.scope) return refuse('bad_request', 'a grant needs a kind name and a scope in words');
    const id = 'G' + (S.grants.size + 1);
    return accept([{ kind: 'grant_create', grant: { id, kind: req.kindName, scope: req.scope, ends: req.ends || null }, by: actor.name, role: actor.role, at: now }]);
  }
  const g = S.grants.get(req.grant);
  if (!g || g.ended) return refuse('no_grant', `no live grant ${req.grant}`);
  return accept([{ kind: 'grant_end', grantId: g.id, by: actor.name, role: actor.role, at: now }]);
}

/* apply(store, event): fold one event into the store. Used for live appends and for replay alike. */
export function apply(S, e) {
  if (e.kind === 'grant_create') { S.grants.set(e.grant.id, { ...e.grant, ended: false, at: e.at }); return; }
  if (e.kind === 'grant_end') { const g = S.grants.get(e.grantId); if (g) g.ended = true; return; }
  if (e.kind === 'open') {
    S.tickets.set(e.ticket, { id: e.ticket, seq: 1, state: 'queued', ...e.fields, lease: null, approval: null,
      lastCheck: null, opened: e.at, updated: e.at, decisions: [] });
    const n = Number(e.ticket.slice(1));
    if (n >= S.nextTicket) S.nextTicket = n + 1;
    return;
  }
  const t = S.tickets.get(e.ticket);
  if (!t) throw new Error(`apply: no ticket ${e.ticket}`);
  t.seq += 1;
  t.updated = e.at;
  switch (e.kind) {
    case 'claim': t.state = 'claimed'; t.worker = e.lease.holder; t.lease = e.lease; break;
    case 'takeover': t.worker = e.lease.holder; t.lease = e.lease; break;
    case 'heartbeat': t.lease = { ...t.lease, expires: e.expires }; break;
    case 'note': case 'link': break;
    case 'set': Object.assign(t, e.fields); break;
    case 'request_approval': {
      t.state = 'needs_human'; t.approval = e.approval;
      const n = Number(e.approval.id.slice(1));
      if (n >= S.nextApproval) S.nextApproval = n + 1;
      break;
    }
    case 'decide_approval':
      t.decisions.push({ approval: e.approval, what: t.approval ? t.approval.what : '', choice: e.choice, note: e.note || '',
        by: e.by, under: e.under, at: e.at });
      t.approval = null;
      t.state = e.ends ? 'canceled' : 'claimed';
      if (!e.ends) t.lease = { holder: t.worker, n: (t.lease ? t.lease.n : 0) + 1, expires: e.at + S.leaseMs };
      break;
    case 'approval_expire':
      t.approval = null; t.state = 'claimed';
      t.lease = { holder: t.worker, n: (t.lease ? t.lease.n : 0) + 1, expires: e.at + S.leaseMs };
      break;
    case 'block': t.state = 'blocked'; t.blocked = e.reason; t.lease = { ...t.lease, expires: Infinity }; break;
    case 'unblock': t.state = 'claimed'; t.blocked = null; t.lease = e.lease; break;
    case 'done': t.state = 'claimed_done'; t.lease = { ...t.lease, expires: Infinity }; break;
    case 'check_result':
      t.lastCheck = { pass: e.pass, by: e.by, evidence: e.evidence, at: e.at };
      if (e.pass) { t.state = 'checked_done'; t.lease = null; } else { t.state = 'claimed'; t.lease = e.lease; }
      break;
    case 'overturn': {
      const d = t.decisions.find((x) => x.approval === e.approval);
      if (d) { d.overturned = true; d.overturnNote = e.note; }
      break;
    }
    case 'fail': t.state = 'failed'; t.lease = null; break;
    case 'cancel': t.state = 'canceled'; t.lease = null; break;
    default: throw new Error(`apply: unknown event ${e.kind}`);
  }
}

/* replay(events, opts) -> store */
export function replay(events, opts = {}) {
  const S = newStore(opts);
  for (const e of events) apply(S, e);
  return S;
}

/* submit(store, actor, req, now) -> decide, then apply what it returns. The convenience the server and tests use. */
export function submit(S, actor, req, now) {
  const r = decide(S, actor, req, now);
  if (r.ok) for (const e of r.events) apply(S, e);
  return r;
}
