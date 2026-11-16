/* app.mjs: the board itself, with no HTTP in it. server.mjs and mcp.mjs both call api().
 *
 * act() is the one door for changes: decide, append, then queue the wakes and pages that follow from the rules.
 * tick() does what only a clock can: expire asks, take an untriaged ask to the human, notice stale leases,
 * verify commit and ci checks, deliver queued wakes and pages (each target at most once per gap), and write the
 * nightly backup.
 */
import { mkdirSync, writeFileSync, renameSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { openStore } from './store.mjs';
import { isStale, openBlockers, deadBlockers, OPEN, CLOSED } from './state.mjs';
import { wakes, wantsPage, pageText, due, wakeText } from './wake.mjs';
import { makeNtfy, makeChillacks } from './notify.mjs';
import { makeVerifier } from './checks.mjs';
import { exportBackup } from './backup.mjs';

export const BOARD = { name: 'board', role: 'service' };
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

const VERBS = {
  claim: 'claim', heartbeat: 'heartbeat', note: 'note', link: 'link', set: 'set', reassign: 'reassign',
  ask: 'request_approval', 'request-approval': 'request_approval', promote: 'promote', answer: 'answer',
  decide: 'decide_approval', overturn: 'overturn', reopen: 'reopen', block: 'block', unblock: 'unblock', done: 'done',
  'check-result': 'check_result', fail: 'fail', cancel: 'cancel',
};

export function makeApp(cfg = {}, deps = {}) {
  const now = deps.now || (() => Date.now());
  const log = deps.log || (() => {});
  const store = openStore(cfg.db || ':memory:', { leaseMs: (cfg.leaseMinutes || 60) * 60 * 1000, triageMs: (cfg.triageHours ?? 4) * HOUR });
  const S = store.S;
  const ntfy = makeNtfy(cfg.ntfy, deps);
  const dm = makeChillacks(cfg.chillacks, deps);
  const verify = makeVerifier(cfg.forge, deps);
  const wakeGap = (cfg.wakeGapMinutes ?? 3) * 60 * 1000;
  const pageGap = (cfg.pageGapMinutes ?? 5) * 60 * 1000;
  const projectOrder = Array.isArray(cfg.projects) ? cfg.projects.map(String) : [];
  const showAtOnce = cfg.asksAtOnce ?? 3;
  const lastWake = new Map();
  const staleTold = new Set();
  const nextVerify = new Map(); // ticket -> {at, wait}: the forge is asked again with a growing gap
  const urgentTold = new Set(); // one page per problem per day
  let urgent = [];
  let pageWanted = false;
  let lastPage; let lastUrgent;
  let ticking = false;

  const foremen = () => store.tokens.names('foreman');
  const rank = (t) => { const i = projectOrder.indexOf(t.project || ''); return i < 0 ? projectOrder.length : i; };
  /* what waits on the human: asks that reached him, and done tickets whose check is his; his projects first,
   * oldest first within a project */
  const waiting = () => [...S.tickets.values()]
    .filter((t) => t.state === 'needs_human' || (t.state === 'claimed_done' && t.check && t.check.kind === 'human'))
    .sort((a, b) => rank(a) - rank(b) || a.updated - b.updated);

  function act(actor, req) {
    const t = now();
    const r = store.submit(actor, req, t, { hasForeman: foremen().length > 0 });
    if (!r.ok) return r;
    // the event is the record and it is already down; a fault in telling people must not undo or hide it
    try {
      for (const e of r.events) {
        for (const w of wakes(e, r.before, r.ticket, S, { foremen: foremen() })) store.inbox.push(w.seat, w, t);
        if (wantsPage(e, r.ticket)) pageWanted = true;
      }
    } catch (err) { log('wakes failed after ' + r.events.map((e) => e.kind).join(',') + ': ' + err.message); }
    return r;
  }

  function problem(key, text) {
    const k = key + ':' + new Date(now()).toISOString().slice(0, 10);
    if (!urgentTold.has(k)) { urgentTold.add(k); urgent.push(text); }
  }

  /* --- views of the state ------------------------------------------------------------------------- */
  const brief = (t, at = now()) => ({ id: t.id, seq: t.seq, title: t.title, project: t.project, state: t.state, owner: t.owner,
    worker: t.worker, reviewer: t.reviewer, check: t.check, blockedBy: t.blockedBy || [], waitsOn: openBlockers(S, t), deadBlockers: deadBlockers(S, t),
    stale: isStale(t, at), lease: t.lease ? { n: t.lease.n, holder: t.lease.holder, expires: t.lease.expires } : null,
    approval: t.approval, blocked: t.blocked || null, lastCheck: t.lastCheck, closedHow: t.closedHow, closedWhy: t.closedWhy || null,
    selfOpened: !!t.selfOpened, reopened: t.reopened || 0, updated: t.updated, opened: t.opened });
  const full = (t) => ({ ...brief(t), why: t.why, labels: t.labels, parent: t.parent, decisions: t.decisions, workedBy: t.workedBy });

  function readyFor(actor) {
    const name = actor.name;
    const all = [...S.tickets.values()];
    const out = {
      mine: all.filter((t) => t.worker === name && OPEN.has(t.state) && t.state !== 'queued').map((t) => brief(t)),
      toReview: all.filter((t) => t.reviewer === name && t.state === 'claimed_done' && t.check && t.check.kind === 'review').map((t) => brief(t)),
      claimable: all.filter((t) => t.state === 'queued' && (!t.worker || t.worker === name) && t.reviewer !== name && openBlockers(S, t).length === 0).map((t) => brief(t)),
    };
    if (actor.role === 'foreman') {
      out.toTriage = all.filter((t) => t.state === 'needs_foreman').map((t) => brief(t));
      out.stale = all.filter((t) => isStale(t, now())).map((t) => brief(t));
    }
    return out;
  }

  function exceptions() {
    const at = now();
    const all = [...S.tickets.values()];
    const calls = [];
    let reviewsPassed = 0; let reviewsFailed = 0;
    for (const t of all) {
      for (const d of t.decisions) if ((d.under || d.answered) && at - d.at < 7 * DAY) calls.push({ ticket: brief(t, at), ...d });
    }
    for (const e of store.db.prepare("SELECT body FROM events WHERE kind = 'check_result' AND at >= ?").all(at - 7 * DAY)) {
      const c = JSON.parse(e.body);
      if (c.how === 'peer') { if (c.pass) reviewsPassed += 1; else reviewsFailed += 1; }
    }
    const lastBackup = store.drills.last('backup');
    const lastRestore = store.drills.last('restore');
    const problems = [];
    if (cfg.backupDir) {
      if (!lastBackup) problems.push('no backup has been written yet');
      else if (!lastBackup.pass) problems.push('the last backup failed');
      else if (at - lastBackup.at > 26 * HOUR) problems.push('no backup in the last 26 hours');
      if (!lastRestore) problems.push('no restore drill has ever passed');
      else if (!lastRestore.pass) problems.push('the last restore drill failed');
      else if (at - lastRestore.at > 8 * DAY) problems.push('no restore drill in the last 8 days');
    }
    const projects = new Map();
    for (const t of all) {
      const key = t.project || '';
      const p = projects.get(key) || { name: key, open: 0, waiting: 0, done: 0, total: 0 };
      p.total += 1;
      if (OPEN.has(t.state)) p.open += 1;
      if (t.state === 'needs_human') p.waiting += 1;
      if (t.state === 'checked_done') p.done += 1;
      projects.set(key, p);
    }
    const seen = new Map(store.seats.list().map((s) => [s.name, s]));
    const woken = store.inbox.countsSince(at - 7 * DAY);
    const w = waiting();
    return {
      at,
      waiting: w.slice(0, showAtOnce).map((t) => full(t)),
      waitingBehind: Math.max(0, w.length - showAtOnce),
      waitingTotal: w.length,
      withForeman: all.filter((t) => t.state === 'needs_foreman').length,
      calls: calls.sort((a, b) => b.at - a.at),
      stale: all.filter((t) => isStale(t, at)).map((t) => brief(t, at)),
      blocked: all.filter((t) => t.state === 'blocked').map((t) => brief(t, at)),
      deadBlocked: all.filter((t) => t.state === 'queued' && deadBlockers(S, t).length > 0).map((t) => brief(t, at)),
      unchecked: all.filter((t) => t.state === 'claimed_done' && !(t.check && t.check.kind === 'human') && at - t.updated > DAY).map((t) => brief(t, at)),
      failed: all.filter((t) => t.state === 'failed' && at - t.updated < 7 * DAY).map((t) => brief(t, at)),
      reviews: { passed: reviewsPassed, failed: reviewsFailed },
      backup: { last: lastBackup, restore: lastRestore, problems, configured: !!cfg.backupDir },
      projects: [...projects.values()].sort((a, b) => rank({ project: a.name }) - rank({ project: b.name }) || b.open - a.open || a.name.localeCompare(b.name)),
      seats: [...new Set([...seen.keys(), ...all.map((t) => t.worker).filter(Boolean)])].sort().map((name) => {
        const s = seen.get(name);
        return { name, vendor: s?.vendor || null, box: s?.box || null, lastSeen: s?.last_seen || null,
          live: !!s && at - s.last_seen < 10 * 60 * 1000, wakes: woken.get(name) || 0,
          open: all.filter((t) => t.worker === name && OPEN.has(t.state)).map((t) => brief(t, at)) };
      }),
    };
  }

  /* --- the API, as a function: (actor, method, path, body) -> {status, body} ----------------------- */
  function api(actor, method, path, body = {}) {
    const bad = (status, code, message) => ({ status, body: { ok: false, code, message } });
    if (!actor) return bad(401, 'no_auth', 'send a seat token as a Bearer token, or sign in');
    if (!body || typeof body !== 'object' || Array.isArray(body)) return bad(400, 'bad_request', 'the body is a JSON object');
    const seg = path.split('?')[0].split('/').filter(Boolean);
    const q = new URLSearchParams(path.includes('?') ? path.slice(path.indexOf('?') + 1) : '');
    if (seg[0] !== 'api') return bad(404, 'not_found', 'no such path');
    const reporterMay = (seg[1] === 'drills' && method === 'POST') || (seg[1] === 'backup' && method === 'GET');
    if (actor.role === 'reporter' && !reporterMay) return bad(403, 'role', 'a reporter token only fetches backups and records drills');
    if (actor.role === 'seat' || actor.role === 'foreman') store.seats.touch(actor.name, {}, now());
    const forbidden = new Set(['role', 'own_work', 'own_ask', 'no_grant', 'outside_grant']);
    const result = (r) => (r.ok ? { status: 200, body: { ok: true, ticket: r.ticket ? full(r.ticket) : null, events: r.events.map((e) => e.kind) } }
      : { status: r.code === 'no_ticket' ? 404 : forbidden.has(r.code) ? 403 : r.code === 'bad_request' ? 400 : 409, body: r });

    if (seg[1] === 'me' && method === 'GET') return { status: 200, body: { ok: true, name: actor.name, role: actor.role, ...readyFor(actor) } };

    if (seg[1] === 'tickets') {
      if (seg.length === 2 && method === 'GET') {
        let list = [...S.tickets.values()];
        for (const k of ['state', 'project', 'worker', 'reviewer']) if (q.get(k) !== null) list = list.filter((t) => String(t[k] ?? '') === q.get(k));
        if (q.get('open') === '1') list = list.filter((t) => OPEN.has(t.state));
        return { status: 200, body: { ok: true, tickets: list.map((t) => brief(t)) } };
      }
      if (seg.length === 2 && method === 'POST') return result(act(actor, { ...body, kind: 'open' }));
      const t = S.tickets.get(seg[2]);
      if (!t) return bad(404, 'no_ticket', 'no such ticket');
      if (seg.length === 3 && method === 'GET') return { status: 200, body: { ok: true, ticket: full(t), events: store.eventsOf(t.id) } };
      if (seg.length === 4 && method === 'POST' && VERBS[seg[3]]) {
        const req = { ...body, kind: VERBS[seg[3]], ticket: t.id };
        if (req.kind === 'request_approval' && body.expiresInMinutes !== undefined && body.expiresInMinutes !== null) {
          const m = body.expiresInMinutes;
          if (!Number.isFinite(m) || m < 5 || m > 60 * 24 * 30) return bad(400, 'bad_request', 'expiresInMinutes is a number from 5 to 43200, or left out for an ask that never expires');
          req.expiresAt = now() + m * 60 * 1000;
        }
        return result(act(actor, req));
      }
      return bad(404, 'not_found', 'no such ticket action');
    }

    if (seg[1] === 'approvals' && method === 'GET') return { status: 200, body: { ok: true, waiting: waiting().map((t) => full(t)) } };

    if (seg[1] === 'grants') {
      const out = (r, okBody) => (r.ok ? { status: 200, body: okBody(r) } : { status: r.code === 'role' ? 403 : r.code === 'bad_request' ? 400 : 409, body: r });
      if (seg.length === 2 && method === 'GET') return { status: 200, body: { ok: true, grants: [...S.grants.values()] } };
      if (seg.length === 2 && method === 'POST') return out(act(actor, { kind: 'grant_create', kindName: body.kind, scope: body.scope, ends: body.ends }), (r) => ({ ok: true, grant: r.events[0].grant }));
      if (seg.length === 4 && seg[3] === 'end' && method === 'POST') return out(act(actor, { kind: 'grant_end', grant: seg[2] }), () => ({ ok: true }));
    }

    if (seg[1] === 'heartbeat' && method === 'POST') {
      if (actor.role !== 'seat' && actor.role !== 'foreman') return bad(403, 'role', 'seats heartbeat');
      store.seats.touch(actor.name, { vendor: body.vendor, box: body.box }, now());
      const renewed = [];
      for (const t of S.tickets.values()) {
        if (t.state === 'claimed' && t.worker === actor.name && act(actor, { kind: 'heartbeat', ticket: t.id }).ok) renewed.push(t.id);
      }
      return { status: 200, body: { ok: true, renewed, inbox: store.inbox.pending(actor.name).length } };
    }

    if (seg[1] === 'inbox') {
      if (method === 'GET') return { status: 200, body: { ok: true, items: store.inbox.pending(actor.name) } };
      if (method === 'POST' && seg[2] === 'ack') return { status: 200, body: { ok: true, acked: store.inbox.ack(actor.name, Number.isFinite(body.upTo) ? body.upTo : 0, now()) } };
    }

    if (seg[1] === 'seats' && method === 'GET') return { status: 200, body: { ok: true, seats: exceptions().seats } };

    if (seg[1] === 'exceptions' && method === 'GET') {
      if (actor.role !== 'human' && actor.role !== 'foreman') return bad(403, 'role', 'the exceptions view is the human\'s and the foreman\'s');
      return { status: 200, body: { ok: true, ...exceptions() } };
    }

    if (seg[1] === 'backup' && method === 'GET') {
      // the whole record, for the machine that keeps the second copy: a reporter token or the human, never a seat
      if (actor.role !== 'reporter' && actor.role !== 'human') return bad(403, 'role', 'backups are fetched with a reporter token');
      return { status: 200, text: exportBackup(store, now()).text };
    }

    if (seg[1] === 'drills' && method === 'POST') {
      // a drill is the second machine's word, never a seat's or the foreman's
      if (actor.role !== 'reporter' && actor.role !== 'human') return bad(403, 'role', 'drills are recorded with a reporter token');
      if (body.kind !== 'restore') return bad(400, 'bad_request', 'kind must be restore');
      let detail = {};
      try { detail = JSON.parse(JSON.stringify(body.detail ?? {}).slice(0, 2000)); } catch { detail = { note: 'detail too large to keep' }; }
      store.drills.record('restore', body.pass === true, { ...(detail && typeof detail === 'object' && !Array.isArray(detail) ? detail : {}), by: actor.name }, now());
      if (body.pass !== true) problem('restore', 'A backup restore drill failed');
      return { status: 200, body: { ok: true } };
    }
    return bad(404, 'not_found', 'no such path');
  }

  /* --- the clock ---------------------------------------------------------------------------------- */
  async function deliver() {
    const at = now();
    if (dm) {
      for (const g of due(store.inbox.undelivered(), lastWake, at, wakeGap)) {
        lastWake.set(g.key, at); // a failed send also waits out the gap before it is tried again
        try {
          await dm(g.key, wakeText(g.items, cfg.publicUrl));
          store.inbox.markDelivered(g.items.map((i) => i.id), at);
        } catch (err) { log('wake failed for ' + g.key + ': ' + err.message); }
      }
    }
    if (!ntfy) return;
    // problems and decisions are separate notices with separate gaps, so neither can crowd the other out
    if (urgent.length && (lastUrgent === undefined || at - lastUrgent >= pageGap)) {
      const lines = urgent; urgent = []; lastUrgent = at;
      try {
        await ntfy({ title: lines.length === 1 ? lines[0] : `${lines.length} board problems`, message: lines.join('; '), priority: 4, tags: 'warning', click: cfg.publicUrl || '' });
      } catch (err) { urgent = lines.concat(urgent); log('page failed: ' + err.message); }
    }
    if (pageWanted && (lastPage === undefined || at - lastPage >= pageGap)) {
      const w = waiting();
      if (!w.length) { pageWanted = false; return; }
      lastPage = at;
      try {
        const { title, message } = pageText(w.map((t) => ({ project: t.project || 'no project' })));
        await ntfy({ title, message, priority: 3, tags: 'ballot_box_with_check', click: cfg.publicUrl || '' });
        pageWanted = false;
      } catch (err) { log('page failed: ' + err.message); }
    }
  }

  function writeBackup() {
    const at = now();
    const day = new Date(at).toISOString().slice(0, 10);
    store.meta.set('last_backup_try', at);
    try {
      mkdirSync(cfg.backupDir, { recursive: true });
      const { text, trailer } = exportBackup(store, at);
      const file = join(cfg.backupDir, `muster-${day}.jsonl`);
      writeFileSync(file + '.tmp', text);
      renameSync(file + '.tmp', file);
      const keep = cfg.backupKeep || 14;
      const old = readdirSync(cfg.backupDir).filter((f) => /^muster-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().reverse().slice(keep);
      for (const f of old) unlinkSync(join(cfg.backupDir, f));
      store.drills.record('backup', true, { file: `muster-${day}.jsonl`, ...trailer }, at);
      store.meta.set('last_backup_day', day);
      if (!store.meta.get('first_backup_at')) store.meta.set('first_backup_at', at);
      return { ok: true, file, trailer };
    } catch (err) {
      store.drills.record('backup', false, { error: String(err.message).slice(0, 300) }, at);
      problem('backup', 'The nightly backup failed');
      return { ok: false, error: err.message };
    }
  }

  async function tick() {
    if (ticking) return; // a slow hub or forge must not stack ticks and send things twice
    ticking = true;
    try {
      const at = now();
      for (const t of [...S.tickets.values()]) {
        if ((t.state === 'needs_human' || t.state === 'needs_foreman') && t.approval && t.approval.expires !== null && at >= t.approval.expires) {
          act(BOARD, { kind: 'approval_expire', ticket: t.id });
        } else if (t.state === 'needs_foreman' && t.approval && at - t.approval.askedAt >= S.triageMs) {
          act(BOARD, { kind: 'promote', ticket: t.id });
        }
        if (isStale(t, at)) {
          const key = `${t.id}:${t.lease.n}:${t.lease.expires}`;
          if (!staleTold.has(key)) {
            staleTold.add(key);
            for (const f of foremen()) if (f !== t.worker) store.inbox.push(f, { ticket: t.id, kind: 'stale', text: `${t.id}${t.project ? ' (' + t.project + ')' : ''} "${t.title}" is stale: ${t.worker}'s lease ran out. Reassign it or wait for its worker.` }, at);
          }
        }
        if (t.state === 'claimed_done' && t.check && (t.check.kind === 'commit' || t.check.kind === 'ci')) {
          const v = nextVerify.get(t.id) || { at: 0, wait: 60 * 1000 };
          if (at >= v.at) {
            nextVerify.set(t.id, { at: at + v.wait, wait: Math.min(v.wait * 2, 15 * 60 * 1000) });
            try {
              const got = await verify(t.check);
              if (got.pass !== null) { act(BOARD, { kind: 'check_result', ticket: t.id, pass: got.pass, evidence: got.evidence }); nextVerify.delete(t.id); }
            } catch (err) { log('check failed to run for ' + t.id + ': ' + err.message); }
          }
        } else nextVerify.delete(t.id);
      }
      if (cfg.backupDir) {
        const d = new Date(at);
        const lastTry = Number(store.meta.get('last_backup_try') || 0);
        if (store.meta.get('last_backup_day') !== d.toISOString().slice(0, 10) && d.getUTCHours() >= (cfg.backupHourUtc ?? 9) && at - lastTry >= HOUR) writeBackup();
        const x = exceptions().backup.problems;
        const first = Number(store.meta.get('first_backup_at') || 0);
        // a drill that was never set up is the commonest way to have no backup: say so after two days
        for (const p of x) if (/no backup in|no restore drill in/.test(p) || (/has ever passed/.test(p) && first && at - first > 2 * DAY)) problem(p, 'Backups need a look: ' + p);
      }
      await deliver();
    } finally { ticking = false; }
  }

  return { store, S, act, api, tick, deliver, writeBackup, exceptions, readyFor, full, brief, waiting, cfg };
}
