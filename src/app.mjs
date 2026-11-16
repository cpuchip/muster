/* app.mjs: the board itself, with no HTTP in it. server.mjs and mcp.mjs both call api().
 *
 * act() is the one door for changes: decide, append, then queue the wakes and pages that follow from the rules.
 * tick() does what only a clock can: expire approvals, notice stale leases, verify commit and ci checks,
 * deliver queued wakes and pages (each target at most once per gap), and write the nightly backup.
 */
import { mkdirSync, writeFileSync, renameSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { openStore } from './store.mjs';
import { isStale, openBlockers, OPEN } from './state.mjs';
import { wakes, wantsPage, pageText, due, wakeText } from './wake.mjs';
import { makeNtfy, makeChillacks } from './notify.mjs';
import { makeVerifier } from './checks.mjs';
import { exportBackup } from './backup.mjs';

export const BOARD = { name: 'board', role: 'service' };
const DAY = 24 * 60 * 60 * 1000;

const VERBS = {
  claim: 'claim', heartbeat: 'heartbeat', note: 'note', link: 'link', set: 'set', 'request-approval': 'request_approval',
  decide: 'decide_approval', overturn: 'overturn', block: 'block', unblock: 'unblock', done: 'done',
  'check-result': 'check_result', fail: 'fail', cancel: 'cancel',
};

export function makeApp(cfg = {}, deps = {}) {
  const now = deps.now || (() => Date.now());
  const log = deps.log || (() => {});
  const store = openStore(cfg.db || ':memory:', { leaseMs: (cfg.leaseMinutes || 60) * 60 * 1000 });
  const S = store.S;
  const ntfy = makeNtfy(cfg.ntfy, deps);
  const dm = makeChillacks(cfg.chillacks, deps);
  const verify = makeVerifier(cfg.forge, deps);
  const wakeGap = (cfg.wakeGapMinutes ?? 3) * 60 * 1000;
  const pageGap = (cfg.pageGapMinutes ?? 5) * 60 * 1000;
  const lastWake = new Map();
  const staleTold = new Set();
  let pageWanted = false;
  let urgent = [];
  let lastPage;

  const foremen = () => store.tokens.names('foreman');
  const waiting = () => [...S.tickets.values()].filter((t) => t.state === 'needs_human' || (t.state === 'claimed_done' && t.check && t.check.kind === 'human'));

  function act(actor, req) {
    const t = now();
    const r = store.submit(actor, req, t);
    if (!r.ok) return r;
    for (const e of r.events) {
      for (const w of wakes(e, r.before, r.ticket, S, { foremen: foremen() })) store.inbox.push(w.seat, w, t);
      if (wantsPage(e, r.ticket)) pageWanted = true;
    }
    return r;
  }

  /* --- views of the state ------------------------------------------------------------------------- */
  const brief = (t, at = now()) => ({ id: t.id, seq: t.seq, title: t.title, project: t.project, state: t.state, owner: t.owner,
    worker: t.worker, reviewer: t.reviewer, check: t.check, blockedBy: t.blockedBy || [], waitsOn: openBlockers(S, t),
    stale: isStale(t, at), lease: t.lease ? { n: t.lease.n, holder: t.lease.holder, expires: t.lease.expires === Infinity ? null : t.lease.expires } : null,
    approval: t.approval, blocked: t.blocked || null, lastCheck: t.lastCheck, updated: t.updated, opened: t.opened });
  const full = (t) => ({ ...brief(t), why: t.why, labels: t.labels, parent: t.parent, decisions: t.decisions });

  function readyFor(name) {
    const all = [...S.tickets.values()];
    return {
      mine: all.filter((t) => t.worker === name && ['claimed', 'needs_human', 'blocked', 'claimed_done'].includes(t.state)).map((t) => brief(t)),
      toReview: all.filter((t) => t.reviewer === name && t.state === 'claimed_done' && t.check && t.check.kind === 'review').map((t) => brief(t)),
      claimable: all.filter((t) => t.state === 'queued' && (!t.worker || t.worker === name) && t.reviewer !== name && openBlockers(S, t).length === 0).map((t) => brief(t)),
    };
  }

  function exceptions() {
    const at = now();
    const all = [...S.tickets.values()];
    const calls = [];
    for (const t of all) for (const d of t.decisions) if (d.under && at - d.at < 7 * DAY) calls.push({ ticket: brief(t, at), ...d });
    const lastBackup = store.drills.last('backup');
    const lastRestore = store.drills.last('restore');
    const problems = [];
    if (cfg.backupDir) {
      if (!lastBackup) problems.push('no backup has been written yet');
      else if (!lastBackup.pass) problems.push('the last backup failed');
      else if (at - lastBackup.at > 26 * 60 * 60 * 1000) problems.push('no backup in the last 26 hours');
      if (!lastRestore) problems.push('no restore drill has ever passed');
      else if (!lastRestore.pass) problems.push('the last restore drill failed');
      else if (at - lastRestore.at > 8 * DAY) problems.push('no restore drill in the last 8 days');
    }
    const projects = new Map();
    for (const t of all) {
      const p = projects.get(t.project || '') || { name: t.project || '', open: 0, waiting: 0, done: 0, total: 0 };
      p.total += 1;
      if (OPEN.has(t.state)) p.open += 1;
      if (t.state === 'needs_human') p.waiting += 1;
      if (t.state === 'checked_done') p.done += 1;
      projects.set(t.project || '', p);
    }
    const seen = new Map(store.seats.list().map((s) => [s.name, s]));
    return {
      at,
      waiting: waiting().sort((a, b) => a.updated - b.updated).map((t) => full(t)),
      calls: calls.sort((a, b) => b.at - a.at),
      stale: all.filter((t) => isStale(t, at)).map((t) => brief(t, at)),
      blocked: all.filter((t) => t.state === 'blocked').map((t) => brief(t, at)),
      unchecked: all.filter((t) => t.state === 'claimed_done' && !(t.check && t.check.kind === 'human') && at - t.updated > DAY).map((t) => brief(t, at)),
      failed: all.filter((t) => t.state === 'failed' && at - t.updated < 7 * DAY).map((t) => brief(t, at)),
      backup: { last: lastBackup, restore: lastRestore, problems, configured: !!cfg.backupDir },
      projects: [...projects.values()].sort((a, b) => b.open - a.open || a.name.localeCompare(b.name)),
      seats: [...new Set([...seen.keys(), ...all.map((t) => t.worker).filter(Boolean)])].sort().map((name) => {
        const s = seen.get(name);
        return { name, vendor: s?.vendor || null, box: s?.box || null, lastSeen: s?.last_seen || null,
          live: !!s && at - s.last_seen < 10 * 60 * 1000,
          open: all.filter((t) => t.worker === name && OPEN.has(t.state)).map((t) => brief(t, at)) };
      }),
    };
  }

  /* --- the API, as a function: (actor, method, path, body) -> {status, body} ----------------------- */
  function api(actor, method, path, body = {}) {
    const bad = (status, code, message) => ({ status, body: { ok: false, code, message } });
    if (!actor) return bad(401, 'no_auth', 'send a seat token as a Bearer token, or sign in');
    const seg = path.split('?')[0].split('/').filter(Boolean); // ['api', ...]
    const q = new URLSearchParams(path.includes('?') ? path.slice(path.indexOf('?') + 1) : '');
    if (seg[0] !== 'api') return bad(404, 'not_found', 'no such path');
    const reporterMay = (seg[1] === 'drills' && method === 'POST') || (seg[1] === 'backup' && method === 'GET');
    if (actor.role === 'reporter' && !reporterMay) return bad(403, 'role', 'a reporter token only fetches backups and records drills');
    if (actor.role === 'seat' || actor.role === 'foreman') store.seats.touch(actor.name, {}, now());
    const result = (r) => (r.ok ? { status: 200, body: { ok: true, ticket: r.ticket ? full(r.ticket) : null, events: r.events.map((e) => e.kind) } }
      : { status: r.code === 'no_ticket' ? 404 : (r.code === 'role' || r.code === 'own_work') ? 403 : 409, body: r });

    if (seg[1] === 'me' && method === 'GET') return { status: 200, body: { ok: true, name: actor.name, role: actor.role, ...readyFor(actor.name) } };

    if (seg[1] === 'tickets') {
      if (seg.length === 2 && method === 'GET') {
        let list = [...S.tickets.values()];
        for (const k of ['state', 'project', 'worker', 'reviewer']) if (q.get(k) !== null) list = list.filter((t) => String(t[k] ?? '') === q.get(k));
        if (q.get('open') === '1') list = list.filter((t) => OPEN.has(t.state));
        return { status: 200, body: { ok: true, tickets: list.map((t) => brief(t)) } };
      }
      if (seg.length === 2 && method === 'POST') return result(act(actor, { ...body, kind: 'open' }));
      const t = S.tickets.get(seg[2]);
      if (!t) return bad(404, 'no_ticket', `no ticket ${seg[2]}`);
      if (seg.length === 3 && method === 'GET') return { status: 200, body: { ok: true, ticket: full(t), events: store.eventsOf(t.id) } };
      if (seg.length === 4 && method === 'POST' && VERBS[seg[3]]) {
        const req = { ...body, kind: VERBS[seg[3]], ticket: t.id };
        if (req.kind === 'request_approval' && Number(body.expiresInMinutes) > 0) req.expiresAt = now() + Number(body.expiresInMinutes) * 60 * 1000;
        return result(act(actor, req));
      }
      return bad(404, 'not_found', 'no such ticket action');
    }

    if (seg[1] === 'approvals' && method === 'GET') return { status: 200, body: { ok: true, waiting: waiting().map((t) => full(t)) } };

    if (seg[1] === 'grants') {
      if (seg.length === 2 && method === 'GET') return { status: 200, body: { ok: true, grants: [...S.grants.values()] } };
      if (seg.length === 2 && method === 'POST') {
        const r = act(actor, { kind: 'grant_create', kindName: body.kind, scope: body.scope, ends: body.ends });
        return r.ok ? { status: 200, body: { ok: true, grant: r.events[0].grant } } : { status: r.code === 'role' ? 403 : 409, body: r };
      }
      if (seg.length === 4 && seg[3] === 'end' && method === 'POST') {
        const r = act(actor, { kind: 'grant_end', grant: seg[2] });
        return r.ok ? { status: 200, body: { ok: true } } : { status: r.code === 'role' ? 403 : 409, body: r };
      }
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
      if (method === 'POST' && seg[2] === 'ack') return { status: 200, body: { ok: true, acked: store.inbox.ack(actor.name, Number(body.upTo) || 0, now()) } };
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
      if (!['reporter', 'foreman', 'human'].includes(actor.role)) return bad(403, 'role', 'drills are recorded by a reporter token');
      if (body.kind !== 'restore' && body.kind !== 'copy') return bad(400, 'bad_request', 'kind must be restore or copy');
      store.drills.record(body.kind, body.pass === true, { ...(body.detail || {}), by: actor.name }, now());
      if (body.pass !== true) urgent.push(`A backup ${body.kind} drill failed`);
      return { status: 200, body: { ok: true } };
    }
    return bad(404, 'not_found', 'no such path');
  }

  /* --- the clock ---------------------------------------------------------------------------------- */
  async function deliver() {
    const at = now();
    const pendingWakes = store.inbox.undelivered();
    if (dm) {
      for (const g of due(pendingWakes, lastWake, at, wakeGap)) {
        try {
          await dm(g.key, wakeText(g.items, cfg.publicUrl));
          store.inbox.markDelivered(g.items.map((i) => i.id), at);
          lastWake.set(g.key, at);
        } catch (err) { log('wake failed for ' + g.key + ': ' + err.message); }
      }
    }
    if (ntfy && (pageWanted || urgent.length) && (lastPage === undefined || at - lastPage >= pageGap)) {
      const w = waiting();
      try {
        if (urgent.length) {
          await ntfy({ title: urgent.length === 1 ? urgent[0] : `${urgent.length} board problems`, message: urgent.join('; '), priority: 4, tags: 'warning', click: cfg.publicUrl || '' });
          urgent = [];
          lastPage = at;
        } else if (w.length) {
          const { title, message } = pageText(w.map((t) => ({ project: t.project || 'no project' })));
          await ntfy({ title, message, priority: 3, tags: 'ballot_box_with_check', click: cfg.publicUrl || '' });
          lastPage = at;
        }
        pageWanted = false;
      } catch (err) { log('page failed: ' + err.message); }
    }
  }

  function writeBackup() {
    const at = now();
    const day = new Date(at).toISOString().slice(0, 10);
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
      return { ok: true, file, trailer };
    } catch (err) {
      store.drills.record('backup', false, { error: err.message }, at);
      urgent.push('The nightly backup failed');
      return { ok: false, error: err.message };
    }
  }

  async function tick() {
    const at = now();
    for (const t of [...S.tickets.values()]) {
      if (t.state === 'needs_human' && t.approval && t.approval.expires && at >= t.approval.expires) act(BOARD, { kind: 'approval_expire', ticket: t.id });
      if (isStale(t, at)) {
        const key = t.id + ':' + t.lease.n;
        if (!staleTold.has(key)) {
          staleTold.add(key);
          for (const f of foremen()) if (f !== t.worker) store.inbox.push(f, { ticket: t.id, kind: 'stale', text: `${t.id}${t.project ? ' (' + t.project + ')' : ''} "${t.title}" is stale: its worker's lease ran out.` }, at);
        }
      }
      if (t.state === 'claimed_done' && t.check && (t.check.kind === 'commit' || t.check.kind === 'ci')) {
        try {
          const v = await verify(t.check);
          if (v.pass !== null) act(BOARD, { kind: 'check_result', ticket: t.id, pass: v.pass, evidence: v.evidence });
        } catch (err) { log('check failed to run for ' + t.id + ': ' + err.message); }
      }
    }
    if (cfg.backupDir) {
      const d = new Date(at);
      if (store.meta.get('last_backup_day') !== d.toISOString().slice(0, 10) && d.getUTCHours() >= (cfg.backupHourUtc ?? 9)) writeBackup();
    }
    await deliver();
  }

  return { store, S, act, api, tick, deliver, writeBackup, exceptions, readyFor, full, brief, waiting, cfg };
}
