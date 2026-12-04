/* wake.mjs: who is told what when a ticket moves. Pure: events in, messages out.
 *
 * Rules: an event wakes only the seat it concerns, never everyone, and never the seat that caused it (one
 * exception: whoever closes a ticket on its own word is told what that released). Claims,
 * heartbeats, notes and links wake no one. A wake is a nudge, not a ruling: the ticket is the record, and a seat
 * acts on the ticket. The human is never "woken" here; he is paged, and only for what has reached him.
 */
import { openBlockers, leadOf, OPEN, WAITING, asksOf } from './state.mjs';

const label = (t) => `${t.id}${t.project ? ' (' + t.project + ')' : ''} "${t.title}"`;
/* the ask an event is about, on a ticket as it stood (T245: one of several, found by its id) */
const askIn = (t, id) => asksOf(t).find((x) => x.id === id) || null;
/* what the worker is told comes next once an ask closes: the work goes on, it still waits on other asks, or it is held */
const next = (t, goesOn) => (WAITING.has(t.state) ? ` It still waits on ${asksOf(t).map((x) => x.id).join(', ')}.` : t.state === 'blocked' ? ` It is held: ${t.blocked}.` : goesOn);

/* wakes(event, before, after, store, {foremen}) -> [{seat, ticket, kind, text}] */
export function wakes(e, before, after, S, { foremen = [] } = {}) {
  const out = [];
  // about is the ticket the wake is about when that is not the one the event happened on (a ticket that can start
  // because its blocker closed): it is filed there, so its seat is asked about the ticket it can act on
  const tell = (seat, kind, text, about) => {
    const ticket = about || e.ticket || null;
    if (seat && seat !== e.by && !out.some((w) => w.seat === seat && w.kind === kind && w.ticket === ticket)) out.push({ seat, ticket, kind, text });
  };
  if (e.kind === 'project_set') {
    if (e.project.lead) tell(e.project.lead, 'lead', `You lead the project "${e.project.name}": its seats' asks come to you first, and you assign and review its work.`);
    return out;
  }
  const t = after;
  if (!t) return out;
  const lead = leadOf(S, t.project);
  switch (e.kind) {
    case 'open':
      if (t.worker) tell(t.worker, 'assigned', `${label(t)} is assigned to you${e.by !== t.worker ? ' by ' + e.by : ''}.${t.check ? '' : ' It has no check yet.'}`);
      for (const r of t.readers || []) tell(r, 'read', `${label(t)}: you are asked for a second read. Write what you see as a note on ${t.id}. You do not pass or fail its check.`);
      break;
    case 'attach':
      // a file from the human reaches the seat that holds the work, with where to fetch it
      if (e.role === 'human') {
        const text = `${label(t)}: ${e.by} attached "${e.file.name}" (${e.file.type}, ${e.file.size} bytes). Fetch it: GET /api/tickets/${t.id}/files/${e.file.sha256}`;
        if (t.worker) tell(t.worker, 'file:' + e.file.sha256.slice(0, 8), text); else if (lead) tell(lead, 'file:' + e.file.sha256.slice(0, 8), text); else for (const f of foremen) tell(f, 'file:' + e.file.sha256.slice(0, 8), text);
      }
      break;
    case 'note':
      // skip-level: a note from the human is said to the seat that holds the work, in his words
      if (e.role === 'human') {
        const text = `${label(t)}: ${e.by} says, on the ticket (not a decision; nothing on it changed): "${e.text}". If he asked something, answer with a note on ${t.id}.`;
        if (t.worker) tell(t.worker, 'said', text); else if (lead) tell(lead, 'said', text); else for (const f of foremen) tell(f, 'said', text);
      }
      break;
    case 'set':
      if (e.fields && 'worker' in e.fields && e.fields.worker && e.fields.worker !== (before && before.worker)) {
        tell(e.fields.worker, 'assigned', `${label(t)} is assigned to you.`);
      }
      if (e.fields && 'reviewer' in e.fields && e.fields.reviewer && t.state === 'claimed_done' && t.check && t.check.kind === 'review') {
        tell(e.fields.reviewer, 'review', `${label(t)} is ready for your review.`);
      }
      // a newly named second reader: asked for its read, which is a note on the ticket; it never passes the check
      if (e.fields && Array.isArray(e.fields.readers)) {
        const had = (before && before.readers) || [];
        for (const r of e.fields.readers) if (!had.includes(r)) tell(r, 'read', `${label(t)}: you are asked for a second read${t.state === 'claimed_done' ? '; the work is done' : ''}. Write what you see as a note on ${t.id}. You do not pass or fail its check.`);
      }
      break;
    case 'reassign':
      tell(e.to, 'assigned', `${label(t)} is assigned to you${e.from ? ' (it was ' + e.from + "'s)" : ''}. Claim it when you start.`);
      if (e.from && e.from !== e.to) tell(e.from, 'reassigned', `${label(t)} was reassigned to ${e.to} by ${e.by}. It is no longer yours.`);
      break;
    case 'request_approval': {
      const a = e.approval;
      const text = a.action
        ? `${label(t)}: ${e.by} says this waits on something only the human can do: "${a.what}" (ask ${a.id}). Promote it if it is his to do, or answer it if it is not.`
        : `${label(t)}: ${e.by} asks "${a.what}" (ask ${a.id}; options: ${a.options.join(' | ')}${a.recommend ? '; recommends "' + a.recommend + '"' : ''}). Answer it if it is theirs to do, or promote it.`;
      if (a.to === 'lead') tell(lead, 'triage', text);
      else if (a.to === 'foreman') for (const f of foremen) tell(f, 'triage', text + (a.action ? '' : ' You may also decide it under a grant.'));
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
        for (const f of foremen) tell(f, 'triage', `${label(t)}: an ask came up to you${e.auto ? ' (its lead did not triage it in time)' : ' from ' + e.by}: "${what}" (ask ${e.approval}). ${ask && ask.action ? 'It is something for the human to do: promote it to him, or answer it if it is not his.' : 'Answer it, decide it under a grant, or promote it to the human.'}`);
      }
      break;
    case 'answer':
      tell(t.worker, 'answered', `${label(t)}: ${e.by} answered your ask: "${e.note}". It is yours to do.${next(t, '')}`);
      break;
    case 'decide_approval': {
      const asked = askIn(before, e.approval);
      const what = asked ? asked.what : '';
      const note = e.note ? ` Note: "${e.note}"` : '';
      const who = e.under ? `${e.by} decided under grant ${e.under}` : `${e.by} decided`;
      tell(t.worker, 'decided', `${label(t)}: ${who} "${what}": "${e.choice}".${note}${e.ends ? ' The ticket is canceled.' : next(t, ' Your lease is fresh; carry on.')}`);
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
          if (o.state === 'queued' && (o.blockedBy || []).includes(t.id) && openBlockers(S, o).length === 0) {
            const text = `${label(o)} can start: ${t.id} is done${e.how === 'none' ? '' : ' and checked'}.`;
            // whoever closed a ticket on its own word is still told what that released, its own next ticket included:
            // nobody else's act will tell it
            const say = (seat) => {
              if (seat !== e.by) tell(seat, 'unblocked', text, o.id);
              else if (e.how === 'none' && !out.some((w) => w.seat === seat && w.kind === 'unblocked' && w.ticket === o.id)) out.push({ seat, ticket: o.id, kind: 'unblocked', text });
            };
            if (o.worker) say(o.worker);
            else if (leadOf(S, o.project)) say(leadOf(S, o.project));
            else for (const f of foremen) say(f);
          }
        }
      }
      break;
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

export function wakeText(items, boardUrl) {
  const lines = items.map((i) => '- ' + i.text);
  const head = items.length === 1 ? '[muster] ' + items[0].text : `[muster] ${items.length} things for you:\n` + lines.join('\n');
  return head + '\nThis is a nudge from the board, not a ruling: the ticket is the record'
    + (boardUrl && items[0].ticket ? ` (${boardUrl.replace(/\/+$/, '')}/api/tickets/${items[0].ticket})` : '') + '. No reply needed.';
}
