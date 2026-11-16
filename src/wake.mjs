/* wake.mjs: who is told what when a ticket moves. Pure: events in, messages out.
 *
 * Rules: an event wakes only the seat it concerns, never everyone, and never the seat that caused it. Claims,
 * heartbeats, notes and links wake no one. The human is never "woken" here; he is paged (pages()).
 */
import { openBlockers } from './state.mjs';

const label = (t) => `${t.id}${t.project ? ' (' + t.project + ')' : ''} "${t.title}"`;

/* wakes(event, before, after, store, {foremen}) -> [{seat, ticket, kind, text}] */
export function wakes(e, before, after, S, { foremen = [] } = {}) {
  const out = [];
  const tell = (seat, kind, text) => {
    if (seat && seat !== e.by && !out.some((w) => w.seat === seat && w.kind === kind)) out.push({ seat, ticket: e.ticket, kind, text });
  };
  const t = after;
  if (!t) return out;
  switch (e.kind) {
    case 'open':
      if (t.worker) tell(t.worker, 'assigned', `${label(t)} is assigned to you.`);
      break;
    case 'set':
      if (e.fields && 'worker' in e.fields && e.fields.worker && e.fields.worker !== (before && before.worker)) {
        tell(e.fields.worker, 'assigned', `${label(t)} is assigned to you.`);
      }
      if (e.fields && 'reviewer' in e.fields && e.fields.reviewer && t.state === 'claimed_done') {
        tell(e.fields.reviewer, 'review', `${label(t)} is ready for your review.`);
      }
      break;
    case 'request_approval': {
      const g = e.approval.grantKind && [...S.grants.values()].find((x) => !x.ended && x.kind === e.approval.grantKind);
      if (g) for (const f of foremen) tell(f, 'grant_call', `${label(t)} asks: "${e.approval.what}". It is a ${g.kind} call, yours under grant ${g.id}.`);
      break;
    }
    case 'decide_approval': {
      const what = before && before.approval ? before.approval.what : '';
      const note = e.note ? ` Note: "${e.note}"` : '';
      const who = e.under ? `${e.by} decided under grant ${e.under}` : `${e.by} decided`;
      tell(t.worker, 'decided', `${label(t)}: ${who} "${what}": "${e.choice}".${note}${e.ends ? ' The ticket is canceled.' : ''}`);
      break;
    }
    case 'overturn': {
      const d = t.decisions.find((x) => x.approval === e.approval);
      const text = `${label(t)}: ${e.by} overturned the decision on "${d ? d.what : e.approval}"${d ? ` (was "${d.choice}")` : ''}.${e.note ? ` Note: "${e.note}"` : ''}`;
      tell(t.worker, 'overturned', text);
      for (const f of foremen) tell(f, 'overturned', text);
      break;
    }
    case 'approval_expire': {
      const what = before && before.approval ? before.approval.what : '';
      const text = `${label(t)}: the approval "${what}" expired with no decision. Ask again or go on without it.`;
      tell(t.worker, 'expired', text);
      for (const f of foremen) tell(f, 'expired', text);
      break;
    }
    case 'done':
      if (t.check && t.check.kind === 'review' && t.reviewer) tell(t.reviewer, 'review', `${label(t)} is ready for your review.`);
      break;
    case 'check_result':
      if (!e.pass) {
        tell(t.worker, 'check_failed', `${label(t)}: its check failed${e.evidence ? ': ' + String(e.evidence).slice(0, 400) : '.'} It is yours again.`);
      } else {
        for (const o of S.tickets.values()) {
          if (o.state === 'queued' && (o.blockedBy || []).includes(t.id) && openBlockers(S, o).length === 0) {
            const text = `${label(o)} can start: ${t.id} is done and checked.`;
            if (o.worker) tell(o.worker, 'unblocked', text); else for (const f of foremen) tell(f, 'unblocked', text);
          }
        }
      }
      break;
    case 'takeover':
      tell(e.from, 'taken_over', `${label(t)}: your lease ran out and ${e.by} took it over.`);
      break;
    case 'cancel':
    case 'fail':
      tell(before && before.worker, e.kind === 'cancel' ? 'canceled' : 'failed',
        `${label(t)} was ${e.kind === 'cancel' ? 'canceled' : 'marked failed'} by ${e.by}${e.reason ? ': ' + e.reason : '.'}`);
      break;
    default:
      break;
  }
  return out;
}

/* pages(event, after): what the human's phone is told. Counts and project names only: no seat names, no ticket
 * text, because a notification is stored on someone's server. */
export function pages(e, after) {
  const t = after;
  if (!t) return [];
  if (e.kind === 'request_approval') return [{ kind: 'approval', project: t.project || 'no project' }];
  if (e.kind === 'done' && t.check && t.check.kind === 'human') return [{ kind: 'approval', project: t.project || 'no project' }];
  return [];
}

/* pageText(pending) -> {title, message}: several waiting items become one notification. */
export function pageText(pending) {
  const n = pending.length;
  const projects = [...new Set(pending.map((p) => p.project))];
  return {
    title: n === 1 ? '1 decision is waiting for you' : `${n} decisions are waiting for you`,
    message: projects.slice(0, 6).join(', ') + (projects.length > 6 ? ', and more' : ''),
  };
}

/* due(items, lastSent, now, gapMs): group undelivered items by target and return the targets whose gap has
 * passed, so a target gets at most one message per gap, carrying everything since its last. */
export function due(items, lastSent, now, gapMs, keyOf = (i) => i.seat) {
  const groups = new Map();
  for (const i of items) {
    const k = keyOf(i);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(i);
  }
  const out = [];
  for (const [k, list] of groups) {
    const last = lastSent.get(k);
    if (last === undefined || now - last >= gapMs) out.push({ key: k, items: list });
  }
  return out;
}

export function wakeText(items, boardUrl) {
  const lines = items.map((i) => '- ' + i.text);
  const head = items.length === 1 ? '[muster] ' + items[0].text : `[muster] ${items.length} things for you:\n` + lines.join('\n');
  return head + (boardUrl ? `\nBoard: ${boardUrl}` : '') + '\nNo reply needed; the ticket shows what you do next.';
}
