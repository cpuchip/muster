/* wake.mjs: who is told what when a ticket moves. Pure: events in, messages out.
 *
 * Rules: an event wakes only the seat it concerns, never everyone, and never the seat that caused it (one
 * exception: whoever closes a ticket on its own word is told what that released). Claims,
 * heartbeats, notes and links wake no one. A wake is a nudge, not a ruling: the ticket is the record, and a seat
 * acts on the ticket. The human is never "woken" here; he is paged, and only for what has reached him.
 */
import { openBlockers, leadOf, OPEN, WAITING, asksOf, isWaitingTime, effectText } from './state.mjs';

const CTRL_OR_BREAK = /[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g;
const CTRL_KEEP_NL = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029]+/g;
export const sanitizeLine = (s) => String(s ?? '').replace(CTRL_OR_BREAK, ' ').trim();

const label = (t) => `${t.id}${t.project ? ' (' + t.project + ')' : ''} "${t.title}"`;
const readyAtTime = (t, at) => !Number.isFinite(t.notBefore) || at >= t.notBefore;
/* a ticket queued behind an open gate (directly or through chained gates) stays quiet until the gate opens */
function blockedByGate(S, t) {
  const seen = new Set();
  const stack = [...openBlockers(S, t)];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const b = S.tickets.get(id);
    if (!b) continue;
    if (b.gate === true) return true;
    for (const nextId of openBlockers(S, b)) stack.push(nextId);
  }
  return false;
}
const readyToAssign = (S, t, at) => readyAtTime(t, at) && !blockedByGate(S, t);
/* the ask an event is about, on a ticket as it stood (T245: one of several, found by its id) */
const askIn = (t, id) => asksOf(t).find((x) => x.id === id) || null;
/* what the worker is told comes next once an ask closes: the work goes on, it still waits on other asks, or it is held */
const next = (t, goesOn) => (WAITING.has(t.state) ? ` It still waits on ${asksOf(t).map((x) => x.id).join(', ')}.` : t.state === 'blocked' ? ` It is held: ${t.blocked}.` : goesOn);

/* wakes(event, before, after, store, {foremen, askerOf, reportMakers}) -> [{seat, ticket, kind, text}] */
export function wakes(e, before, after, S, { foremen = [], askerOf = null, reportMakers = null } = {}) {
  const out = [];
  // about is the ticket the wake is about when that is not the one the event happened on (a ticket that can start
  // because its blocker closed): it is filed there, so its seat is asked about the ticket it can act on
  const tell = (seat, kind, text, about) => {
    const ticket = about || e.ticket || null;
    if (seat && seat !== e.by && !out.some((w) => w.seat === seat && w.kind === kind && w.ticket === ticket)) out.push({ seat, ticket, kind, text: sanitizeLine(text) });
  };
  if (e.kind === 'project_set') {
    if (e.project.lead) tell(e.project.lead, 'lead', `You lead the project "${e.project.name}": its seats' asks come to you first, and you assign and review its work.`);
    return out;
  }
  if (e.kind === 'hold_grant') {
    const h = e.holding;
    if (h && h.request) {
      const until = new Date(h.until).toISOString().slice(0, 16).replace('T', ' ') + 'Z';
      tell(h.holder, 'hold_granted', `Holding ${h.id} on ${h.resource} is granted to you until ${until} (request ${h.request}${h.ticket ? ', ' + h.ticket : ''}). Terms: ${h.terms}`, h.ticket || null);
    }
    return out;
  }
  if (e.kind === 'hold_refuse') {
    const r = S.holdRequests && S.holdRequests.get(e.request);
    if (r) tell(r.seat, 'hold_refused', `Holding request ${r.id} for ${r.resource} was refused by ${e.by}: ${e.reason}`, r.ticket || null);
    return out;
  }
  if (e.kind === 'hold_queue_pause') {
    if (e.paused === true && e.failedCheck) {
      for (const f of foremen) tell(f, 'hold_check_failed', `Holding queue for ${e.resource} stopped: ${e.reason}. Nothing will be granted until the box is clean and you resume the queue.`, null);
    }
    return out;
  }
  const t = after;
  if (!t) return out;
  const lead = leadOf(S, t.project);
  switch (e.kind) {
    case 'open':
      if (readyToAssign(S, t, e.at)) {
        if (t.worker) tell(t.worker, 'assigned', `${label(t)} is assigned to you${e.by !== t.worker ? ' by ' + e.by : ''}.${t.check ? '' : ' It has no check yet.'}`);
        for (const r of t.readers || []) tell(r, 'read', `${label(t)}: you are asked for a second read. Write what you see as a note on ${t.id}. You do not pass or fail its check.`);
      }
      break;
    case 'attach':
      // a file from the human reaches the seat that holds the work, with where to fetch it
      if (e.role === 'human') {
        const text = `${label(t)}: ${e.by} attached "${e.file.name}" (${e.file.type}, ${e.file.size} bytes). Fetch it: GET /api/tickets/${t.id}/files/${e.file.sha256}`;
        if (t.worker) tell(t.worker, 'file:' + e.file.sha256.slice(0, 8), text); else if (lead) tell(lead, 'file:' + e.file.sha256.slice(0, 8), text); else for (const f of foremen) tell(f, 'file:' + e.file.sha256.slice(0, 8), text);
      }
      break;
    case 'note':
      // skip-level: a note from the human is said to the seat that holds the work (and the ask's asker), in his words
      if (e.role === 'human' && e.call === true) {
        // a record of a call, not something he says to the seat: the worker hears that it is there, once, without its words
        const text = `${label(t)}: ${e.by} kept a piece of a call on this ticket as a record${e.about ? ` (about ${e.about})` : ''}. It is not an answer and not an approval, and nothing on the ticket changed. No reply needed; read it on ${t.id} when you work on it.`;
        if (t.worker) tell(t.worker, 'call_record', text);
      } else if (e.role === 'human' && e.reportReply === true) {
        const text = `${label(t)}: ${e.by} replied on the report/episode (talk only, not a decision): "${e.text}". Reply with a note on ${t.id} if you want.`;
        let wokeAny = false;
        const wakeMaker = (seat) => {
          if (!seat || seat === e.by) return;
          tell(seat, 'said', text);
          wokeAny = true;
        };
        if (Array.isArray(reportMakers)) {
          for (const seat of reportMakers) wakeMaker(seat);
        } else {
          if (t.worker) wakeMaker(t.worker);
          if (t.reviewer) wakeMaker(t.reviewer);
        }
        if (!wokeAny) {
          if (lead) tell(lead, 'said', text);
          else for (const f of foremen) tell(f, 'said', text);
        }
      } else if (e.role === 'human') {
        const where = e.about ? `on ${e.about}` : 'on the ticket';
        const text = `${label(t)}: ${e.by} says, ${where} (not a decision; nothing on it changed): "${e.text}". If he asked something, answer with a note on ${t.id}.`;
        const isAskRef = typeof e.about === 'string' && /^[AD][1-9]\d*$/.test(e.about);
        const openAsk = isAskRef ? askIn(t, e.about) : null;
        const withdrawnAsk = isAskRef && !openAsk ? (t.withdrawn || []).find((x) => x.approval === e.about) : null;
        const droppedAsk = isAskRef && !openAsk && !withdrawnAsk ? (t.dropped || []).find((x) => x.approval === e.about) : null;
        const asker = (openAsk && openAsk.by) || (withdrawnAsk && withdrawnAsk.by) || (droppedAsk && droppedAsk.asker)
          || (isAskRef && typeof askerOf === 'function' ? askerOf(t.id, e.about) : null) || null;
        if (asker) tell(asker, 'said', text);
        if (t.worker) tell(t.worker, 'said', text);
        else if (!asker && lead) tell(lead, 'said', text);
        else if (!asker) for (const f of foremen) tell(f, 'said', text);
      }
      break;
    case 'set':
      if (e.fields && 'worker' in e.fields && e.fields.worker && e.fields.worker !== (before && before.worker) && readyToAssign(S, t, e.at)) {
        tell(e.fields.worker, 'assigned', `${label(t)} is assigned to you.`);
      }
      if (e.fields && ('notBefore' in e.fields || 'blockedBy' in e.fields) && t.state === 'queued' && t.gate !== true && readyAtTime(t, e.at) && openBlockers(S, t).length === 0 && before && (isWaitingTime(before, e.at) || blockedByGate(S, before))) {
        if (!out.some((w) => w.ticket === t.id && w.kind === 'assigned')) {
          const text = `${label(t)} is now ready. Claim it when you start.`;
          if (t.worker) tell(t.worker, 'scheduled', text);
          else if (lead) tell(lead, 'scheduled', text);
          else for (const f of foremen) tell(f, 'scheduled', text);
        }
        for (const r of t.readers || []) tell(r, 'read', `${label(t)}: you are asked for a second read. Write what you see as a note on ${t.id}. You do not pass or fail its check.`);
      }
      if (e.fields && 'reviewer' in e.fields && e.fields.reviewer && t.state === 'claimed_done' && t.check && t.check.kind === 'review') {
        tell(e.fields.reviewer, 'review', `${label(t)} is ready for your review.`);
      }
      // a newly named second reader: asked for its read once the ticket is not waiting on notBefore or a gate
      if (e.fields && Array.isArray(e.fields.readers) && (t.state !== 'queued' || readyToAssign(S, t, e.at))) {
        const had = (before && before.readers) || [];
        for (const r of e.fields.readers) if (!had.includes(r)) tell(r, 'read', `${label(t)}: you are asked for a second read${t.state === 'claimed_done' ? '; the work is done' : ''}. Write what you see as a note on ${t.id}. You do not pass or fail its check.`);
      }
      break;
    case 'reassign':
      if (readyToAssign(S, t, e.at)) tell(e.to, 'assigned', `${label(t)} is assigned to you${e.from ? ' (it was ' + e.from + "'s)" : ''}. Claim it when you start.`);
      if (e.from && e.from !== e.to) tell(e.from, 'reassigned', `${label(t)} was reassigned to ${e.to} by ${e.by}. It is no longer yours.`);
      break;
    case 'request_approval': {
      const a = e.approval;
      const text = a.action
        ? `${label(t)}: ${e.by} says this waits on something only the human can do: "${a.what}" (ask ${a.id}). Promote it if it is his to do, or answer it if it is not.`
        : `${label(t)}: ${e.by} asks "${a.what}" (ask ${a.id}; options: ${a.options.join(' | ')}${a.recommend ? '; recommends "' + a.recommend + '"' : ''}). Answer it if it is theirs to do, or promote it.`;
      if (a.to === 'lead') tell(lead, 'triage', text);
      else if (a.to === 'foreman') for (const f of foremen) tell(f, 'triage', text + (a.action || a.effects ? '' : ' You may also decide it under a grant.'));
      else {
        const g = a.grantKind && [...S.grants.values()].find((x) => !x.ended && x.kind === a.grantKind && (x.ends === null || x.ends === undefined || e.at < x.ends));
        if (g) for (const f of foremen) tell(f, 'grant_call', `${label(t)} asks "${a.what}". It is a ${g.kind} call, yours under grant ${g.id}.`);
      }
      break;
    }
    case 'promote':
      if (e.to === 'foreman') {
        const ask = askIn(t, e.approval);
        const what = ask ? ask.what : '';
        for (const f of foremen) tell(f, 'triage', `${label(t)}: an ask came up to you${e.auto ? ' (its lead did not triage it in time)' : ' from ' + e.by}: "${what}" (ask ${e.approval}). ${ask && ask.action ? 'It is something for the human to do: promote it to him, or answer it if it is not his.' : ask && ask.effects ? 'Answer it or promote it to the human.' : 'Answer it, decide it under a grant, or promote it to the human.'}`);
      }
      break;
    case 'answer':
      tell(t.worker, 'answered', `${label(t)}: ${e.by} answered your ask: "${e.note}". It is yours to do.${next(t, '')}`);
      break;
    case 'decide_approval': {
      const asked = askIn(before, e.approval);
      const what = asked ? asked.what : '';
      const note = e.note ? ` Note: "${e.note}"` : '';
      const applied = e.applied ? ` Applied: ${effectText(e.applied)}.` : '';
      const who = e.under ? `${e.by} decided under grant ${e.under}` : `${e.by} decided`;
      tell(t.worker, 'decided', `${label(t)}: ${who} "${what}": "${e.choice}".${applied}${note}${e.ends ? ' The ticket is canceled.' : next(t, ' Your lease is fresh; carry on.')}`);
      // his to-do done: every open ticket that waits on this one hears it now, not only when this one closes
      if (asked && asked.action && e.choice === 'Done') {
        for (const u of S.tickets.values()) {
          if (u.id === t.id || !OPEN.has(u.state) || !(u.blockedBy || []).includes(t.id)) continue;
          const to = u.worker || leadOf(S, u.project);
          if (to) tell(to, 'unblocked', `${label(u)} waits on ${t.id}: ${e.by} did "${what}" (${e.approval}).${note} Check whether yours can go on.`, u.id);
        }
      }
      // when he steps in on an ask that had not reached him, whoever held it is told it is off their list (that ask's
      // own stage: others on the ticket may stand elsewhere)
      if (e.role === 'human' && asked && (asked.to === 'lead' || asked.to === 'foreman')) {
        const off = `${label(t)}: ${e.by} stepped in and decided "${what}": "${e.choice}". It is off your list.`;
        if (asked.to === 'lead') tell(lead, 'stepped_in', off); else for (const f of foremen) tell(f, 'stepped_in', off);
      }
      break;
    }
    case 'overturn': {
      const d = t.decisions.find((x) => x.approval === e.approval);
      const was = d ? (d.answered ? ' (it had been answered as the seat\'s own to do)' : ` (was "${d.choice}")`) : '';
      const text = `${label(t)}: ${e.by} overturned the decision on "${d ? d.what : e.approval}"${was}.${e.note ? ` Note: "${e.note}"` : ''}${e.stop ? ' The ticket is held until he says go on.' : ''} Stop and read the ticket.`;
      tell(t.worker, 'overturned', text);
      tell(lead, 'overturned', text);
      for (const f of foremen) tell(f, 'overturned', text);
      break;
    }
    case 'withdraw_approval': {
      // whoever had the ask in front of them is told it is gone; the human is not woken, his card just leaves his page
      const off = `${label(t)}: ${e.by} took back the ask "${e.what}" (ask ${e.approval}): "${e.reason}". It is off your list.`;
      // (a router told "yours under grant" about an ask that went straight to him had it in front of them too)
      const back = askIn(before, e.approval);
      const granted = e.to === 'human' && back && back.grantKind;
      if (e.to === 'lead') tell(lead, 'withdrawn', off); else if (e.to === 'foreman' || granted) for (const f of foremen) tell(f, 'withdrawn', off);
      const rest = WAITING.has(t.state) ? ` It still waits on ${asksOf(t).map((x) => x.id).join(', ')}${e.held ? ', and is held once they close; ask again' : ''}.` : e.held ? ' The ticket is held again; ask again.' : next(t, ' Your lease is fresh; carry on.');
      if (t.worker !== e.by) tell(t.worker, 'withdrawn', `${label(t)}: ${e.by} took back the ask "${e.what}": "${e.reason}".${rest}`);
      break;
    }
    case 'defer_approval': {
      // Timed deferrals come back by themselves and stay silent. Own-words deferrals wait for the asking seat to
      // bring the card back when it fits, so tell the asker once with his words and how to bring it back.
      if (!e.clear && e.defer && e.defer.until === null && e.defer.when) {
        const ask = askIn(t, e.approval);
        const asker = (ask && ask.by) || (typeof askerOf === 'function' ? askerOf(t.id, e.approval) : null) || t.worker || lead;
        const what = ask ? ask.what : e.approval;
        tell(asker, 'deferred', `${label(t)}: ${e.by} put ${e.approval} ("${what}") off with his own words: "${e.defer.when}". It is not an answer and pages nobody. Bring it back when it fits with muster_resume (POST /api/tickets/${t.id}/defer {"approval": "${e.approval}", "clear": true}).`);
      }
      break;
    }
    case 'approval_expire':
      // with other asks still open, the hold waits for them (T245); the one that expired is named
      tell(t.worker, 'expired', WAITING.has(t.state) ? `${label(t)}: your ask ${e.approval} expired with no decision. The ticket is held once the other asks close (${asksOf(t).map((x) => x.id).join(', ')}); ask again. Silence is not a yes.`
        : `${label(t)}: your ask expired with no decision. The ticket is held; ask again. Silence is not a yes.`);
      break;
    case 'block':
      if (e.hold && e.hold.kind !== 'worker') tell(t.worker, 'held', `${label(t)} was put on hold by ${e.by}: ${e.reason}. Only they, or someone above them, lift it.`);
      break;
    case 'unblock':
      tell(t.worker, 'released', `${label(t)}: ${e.by} lifted the hold. It is yours again.`);
      break;
    case 'done':
      if (t.check && t.check.kind === 'review' && t.reviewer) tell(t.reviewer, 'review', `${label(t)} is ready for your review.`);
      for (const r of t.readers || []) {
        if (r === t.reviewer && t.check && t.check.kind === 'review') continue; // the review wake already reached it
        tell(r, 'read', `${label(t)} is done and ready for your second read. Write what you see as a note on ${t.id}.`);
      }
      break;
    case 'check_result':
      if (!e.pass) {
        tell(t.worker, 'check_failed', `${label(t)}: its check failed${e.evidence ? ': ' + e.evidence.slice(0, 400) : '.'} It is yours again.`);
      } else {
        tell(t.worker, 'passed', `${label(t)} passed its check (${e.how === 'forge' ? 'the forge' : e.by}). It is closed.`);
        for (const o of S.tickets.values()) {
          if (o.state === 'queued' && o.gate !== true && (o.blockedBy || []).includes(t.id) && openBlockers(S, o).length === 0 && readyAtTime(o, e.at)) {
            const text = `${label(o)} can start: ${t.id} is done${e.how === 'none' ? '' : ' and checked'}.`;
            // whoever closed a ticket on its own word is still told what that released, its own next ticket included:
            // nobody else's act will tell it
            const say = (seat) => {
              if (seat !== e.by) tell(seat, 'unblocked', text, o.id);
              else if (e.how === 'none' && !out.some((w) => w.seat === seat && w.kind === 'unblocked' && w.ticket === o.id)) out.push({ seat, ticket: o.id, kind: 'unblocked', text: sanitizeLine(text) });
            };
            if (o.worker) say(o.worker);
            else if (leadOf(S, o.project)) say(leadOf(S, o.project));
            else for (const f of foremen) say(f);
            if (Number.isFinite(o.notBefore)) {
              for (const r of o.readers || []) tell(r, 'read', `${label(o)}: you are asked for a second read. Write what you see as a note on ${o.id}. You do not pass or fail its check.`, o.id);
            }
          }
        }
      }
      break;
    case 'gate_close': {
      // a dated gate closed at its notBefore time: cascade wakes to queued tickets unblocked by it (and past their own notBefore)
      for (const o of S.tickets.values()) {
        if (o.state === 'queued' && o.gate !== true && (o.blockedBy || []).includes(t.id) && openBlockers(S, o).length === 0 && readyAtTime(o, e.at)) {
          const text = `${label(o)} can start: gate ${t.id} ("${t.title}") opened.`;
          if (o.worker) tell(o.worker, 'unblocked', text, o.id);
          else if (leadOf(S, o.project)) tell(leadOf(S, o.project), 'unblocked', text, o.id);
          else for (const f of foremen) tell(f, 'unblocked', text, o.id);
          for (const r of o.readers || []) tell(r, 'read', `${label(o)}: you are asked for a second read. Write what you see as a note on ${o.id}. You do not pass or fail its check.`, o.id);
        }
      }
      break;
    }
    case 'reopen': {
      const text = `${label(t)}: ${e.by} reopened it (it was ${e.from.replace('_', ' ')}).${e.note ? ` Note: "${e.note}"` : ''} It is done this time when he says so.`;
      tell(t.worker, 'reopened', text);
      tell(lead, 'reopened', text);
      for (const f of foremen) tell(f, 'reopened', text);
      break;
    }
    case 'cancel':
    case 'fail':
      tell(before && before.worker, e.kind === 'cancel' ? 'canceled' : 'failed',
        `${label(t)} was ${e.kind === 'cancel' ? 'canceled' : 'marked failed'} by ${e.by}: ${e.reason}`);
      break;
    default:
      break;
  }
  // asks a closing verb took with it (cancel, fail, an overturn that stops the work, a decision that ends the ticket):
  // each asker hears which of its asks were closed unanswered, by whom and why; none goes silently
  if (Array.isArray(e.dropped)) {
    const byAsker = new Map();
    for (const d of e.dropped) byAsker.set(d.asker, [...(byAsker.get(d.asker) || []), d]);
    for (const [asker, ds] of byAsker) {
      const named = ds.map((d) => `${d.approval} "${d.what}"`).join(', ');
      tell(asker, 'dropped', `${label(t)}: your ask${ds.length === 1 ? '' : 's'} ${named} ${ds.length === 1 ? 'was' : 'were'} closed unanswered by ${e.by}: ${ds[0].reason}. ${ds.length === 1 ? 'It is' : 'They are'} recorded on the ticket.`);
    }
  }
  return out;
}

/* wantsPage(event, after): does this event put something in front of the human? Only what has reached him:
 * an ask sent or promoted to him, or a ticket whose check is his. An ask still with a lead or the foreman pages
 * no one. */
export function wantsPage(e, after) {
  if (!after) return false;
  // something for him to do waits on his page without buzzing his phone: it is not holding a decision up
  if (e.kind === 'request_approval') return e.approval.to === 'human' && !e.approval.action;
  if (e.kind === 'promote') { const a = askIn(after, e.approval); return e.to === 'human' && !(a && a.action); }
  // an acknowledgement waits on his page without buzzing his phone
  if (e.kind === 'set') return after.state === 'claimed_done' && !!e.fields && !!e.fields.check && e.fields.check.kind === 'human' && e.fields.check.mode !== 'ack';
  return e.kind === 'done' && !!after.check && after.check.kind === 'human' && after.check.mode !== 'ack';
}

/* pageText(pending) -> {title, message}: several waiting items become one notification. It is given project
 * names and nothing else: no seat names, no ticket text, because a notification is stored on someone's server. */
export function pageText(pending) {
  const n = pending.length;
  const projects = [...new Set(pending.map((p) => p.project))];
  return {
    title: n === 1 ? '1 decision is waiting for you' : `${n} decisions are waiting for you`,
    message: projects.slice(0, 6).join(', ') + (projects.length > 6 ? ', and more' : ''),
  };
}

/* due(items, lastSent, now, gapMs): group undelivered items by target and return the targets whose gap has
 * passed, so a target gets at most one message per gap, carrying everything since its last. With settleMs a
 * target is also left alone while things are still arriving for it: its message goes when nothing new has come
 * for settleMs, or when its oldest item has waited maxWaitMs, whichever is first. A burst is one wake. */
export function due(items, lastSent, now, gapMs, keyOf = (i) => i.seat, { settleMs = 0, maxWaitMs = gapMs } = {}) {
  const groups = new Map();
  for (const i of items) {
    const k = keyOf(i);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(i);
  }
  const out = [];
  for (const [k, list] of groups) {
    const last = lastSent.get(k);
    const ats = list.map((i) => i.at || 0);
    const settled = !settleMs || now - Math.max(...ats) >= settleMs || now - Math.min(...ats) >= maxWaitMs;
    if ((last === undefined || now - last >= gapMs) && settled) out.push({ key: k, items: list });
  }
  return out;
}

/* New-work nudges that must not interrupt a seat already actively working a claimed ticket (E276).
 * Urgent or active-ticket signals (overturned, canceled, said, decided, answered, review, triage, etc.)
 * still reach a busy seat immediately. */
export const WORK_START_KINDS = new Set(['unblocked', 'scheduled', 'assigned', 'idle']);

const URGENT_KINDS = new Set(['overturned', 'canceled', 'failed', 'held', 'said', 'hold_check_failed', 'hub_back']);
const ACTIVE_KINDS = new Set([
  'decided', 'answered', 'check_failed', 'released', 'triage', 'grant_call',
  'review', 'reopened', 'withdrawn', 'expired', 'stepped_in', 'dropped', 'stale',
  'hold_granted', 'hold_overrun', 'hold_refused', 'watcher',
]);
const WORK_KINDS = new Set(['unblocked', 'scheduled', 'assigned', 'read', 'reassigned', 'lead', 'passed', 'unanswered']);

export function wakeTier(kind) {
  const k = String(kind || '');
  if (URGENT_KINDS.has(k) || k.startsWith('file:')) return 0;
  if (ACTIVE_KINDS.has(k)) return 1;
  if (WORK_KINDS.has(k)) return 2;
  return 3;
}

/* planPacedWakes: priority-ordered, busy-aware, per-seat and room-wide paced wake planner (E276).
 * Both deliver() and the board's visible wakeQueue() read this exact ordering so what the board shows
 * matches what goes out next.
 *
 * Ordering (most important first):
 *   1. wakeTier (urgent human/stops -> active decisions/reviews -> ready work/cascades -> idle nudges)
 *   2. projectOrder (Michael's configured project priority)
 *   3. downstream unblock leverage (tickets blocking more open tickets go first)
 *   4. oldest queued item first (at, then id)
 */
export function planPacedWakes(items, {
  S = null,
  now = Date.now(),
  lastSent = new Map(),
  roomSent = [],
  busySeats = new Set(),
  projectOrder = [],
  gapMs = 3 * 60 * 1000,
  settleMs = 0,
  maxWaitMs = gapMs,
  roomCap = 6,
  roomWindowMs = 60 * 1000,
  maxItemsPerDm = 10,
} = {}) {
  const blocksCount = new Map();
  if (S && S.tickets) {
    for (const u of S.tickets.values()) {
      if (!OPEN.has(u.state)) continue;
      for (const b of u.blockedBy || []) blocksCount.set(b, (blocksCount.get(b) || 0) + 1);
    }
  }
  const projRank = (ticketId) => {
    const t = S && ticketId ? S.tickets.get(ticketId) : null;
    if (!t || !t.project) return projectOrder.length;
    const i = projectOrder.indexOf(t.project);
    return i < 0 ? projectOrder.length : i;
  };
  const score = (i) => ({
    tier: wakeTier(i.kind),
    proj: projRank(i.ticket),
    leverage: blocksCount.get(i.ticket) || 0,
    at: i.at || 0,
    id: i.id || 0,
  });
  const cmpScore = (a, b) => (a.tier - b.tier) || (a.proj - b.proj) || (b.leverage - a.leverage) || (a.at - b.at) || (a.id - b.id);

  // Separate eligible items from work-start items held because their seat is already busy
  const eligible = new Map();
  const busyHeld = new Map();
  for (const item of items) {
    const heldByBusy = busySeats.has(item.seat) && WORK_START_KINDS.has(item.kind);
    const target = heldByBusy ? busyHeld : eligible;
    if (!target.has(item.seat)) target.set(item.seat, []);
    target.get(item.seat).push(item);
  }

  const recentRoom = roomSent.filter((ts) => ts > now - roomWindowMs);
  const roomSlots = Math.max(0, roomCap - recentRoom.length);
  const nextRoomSlotAt = recentRoom.length >= roomCap ? Math.min(...recentRoom) + roomWindowMs : now;

  const groups = [];
  for (const [seat, list] of eligible) {
    const sorted = [...list].sort((a, b) => cmpScore(score(a), score(b)));
    const top = score(sorted[0]);
    const ats = sorted.map((i) => i.at || 0);
    const maxAt = Math.max(...ats);
    const minAt = Math.min(...ats);
    const last = lastSent.get(seat);
    const seatReadyAt = last === undefined ? 0 : last + gapMs;
    const seatOk = last === undefined || now >= seatReadyAt;
    const settleReadyAt = top.tier === 0 || !settleMs ? 0 : Math.min(maxAt + settleMs, minAt + maxWaitMs);
    const settled = top.tier === 0 || !settleMs || now >= settleReadyAt;
    groups.push({ seat, items: sorted, score: top, busy: false, seatOk, seatReadyAt, settled, settleReadyAt });
  }
  for (const [seat, list] of busyHeld) {
    const sorted = [...list].sort((a, b) => cmpScore(score(a), score(b)));
    groups.push({ seat, items: sorted, score: score(sorted[0]), busy: true, seatOk: false, seatReadyAt: 0, settled: false, settleReadyAt: 0 });
  }

  groups.sort((a, b) => cmpScore(a.score, b.score) || a.seat.localeCompare(b.seat));

  const sendNow = [];
  const queue = [];
  let used = 0;
  for (const g of groups) {
    const project = S && g.items[0].ticket ? (S.tickets.get(g.items[0].ticket)?.project || null) : null;
    if (g.busy) {
      queue.push({ seat: g.seat, status: 'busy', tier: g.score.tier, project, readyAt: null, items: g.items });
      continue;
    }
    if (!g.seatOk) {
      queue.push({ seat: g.seat, status: 'paced_seat', tier: g.score.tier, project, readyAt: g.seatReadyAt, items: g.items });
      continue;
    }
    if (!g.settled) {
      queue.push({ seat: g.seat, status: 'settling', tier: g.score.tier, project, readyAt: g.settleReadyAt, items: g.items });
      continue;
    }
    if (used < roomSlots) {
      // Keep liberty and wait_alarm wakes standalone: if a seat has ticket wakes beside one, send ticket wakes
      // first and leave the standalone message for the next slot so it arrives cleanly with its own formatting.
      const isStandalone = (i) => i.kind === 'liberty' || i.kind === 'wait_alarm';
      const regular = g.items.filter((i) => !isStandalone(i));
      const standalone = g.items.filter(isStandalone);
      let batch; let rest;
      if (regular.length && standalone.length) {
        batch = maxItemsPerDm > 0 ? regular.slice(0, maxItemsPerDm) : regular;
        rest = [...(maxItemsPerDm > 0 ? regular.slice(maxItemsPerDm) : []), ...standalone];
      } else if (standalone.length > 1) {
        batch = [standalone[0]];
        rest = standalone.slice(1);
      } else {
        batch = maxItemsPerDm > 0 ? g.items.slice(0, maxItemsPerDm) : g.items;
        rest = maxItemsPerDm > 0 ? g.items.slice(maxItemsPerDm) : [];
      }
      sendNow.push({ key: g.seat, seat: g.seat, items: batch, tier: g.score.tier, project });
      used += 1;
      queue.push({ seat: g.seat, status: 'ready', tier: g.score.tier, project, readyAt: now, items: batch });
      if (rest.length) {
        queue.push({ seat: g.seat, status: 'paced_seat', tier: score(rest[0]).tier, project, readyAt: now + gapMs, items: rest });
      }
    } else {
      queue.push({ seat: g.seat, status: 'paced_room', tier: g.score.tier, project, readyAt: nextRoomSlotAt, items: g.items });
    }
  }

  queue.forEach((entry, i) => { entry.position = i + 1; });
  return { sendNow, queue, roomCap, roomUsed: recentRoom.length, nextRoomSlotAt };
}

export function wakeText(items, boardUrl) {
  const preserveNl = (i) => i.kind === 'liberty' || i.kind === 'wait_alarm';
  const oneMultiLine = items.length === 1 && preserveNl(items[0]);
  const clean = (i) => (preserveNl(i) ? String(i.text ?? '').replace(CTRL_KEEP_NL, ' ').trim() : sanitizeLine(i.text));
  const lines = items.map((i) => '- ' + clean(i));
  const head = items.length === 1 ? '[muster] ' + clean(items[0]) : `[muster] ${items.length} things for you:\n` + lines.join('\n');
  if (oneMultiLine) return head + '\nNo reply needed.';
  if (items.every((i) => i.kind === 'watcher' || i.kind === 'hub_back' || i.kind === 'wait_alarm' || i.kind === 'backup')) return head + '\nNo reply needed.'; // no ticket to point at
  const first = items.find((i) => i.ticket); // watcher news has no ticket and may sort first
  return head + '\nThis is a nudge from the board, not a ruling: the ticket is the record'
    + (boardUrl && first ? ` (${boardUrl.replace(/\/+$/, '')}/api/tickets/${first.ticket})` : '') + '. No reply needed.';
}
