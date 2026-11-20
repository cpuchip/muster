/* stats.mjs: the numbers a trial is judged by, counted from the event log and nothing else. */

export function statsOf(store, since = 0) {
  const out = { since, tickets: { opened: 0, bySeatForItself: 0, bySteerer: 0, byHuman: 0 },
    closed: { forge: 0, peer: 0, human: 0, none: 0, onItsOwnCheck: 0, failed: 0, canceled: 0, reopened: 0 },
    asks: { made: 0, answeredByLead: 0, answeredByForeman: 0, decidedUnderGrant: 0, decidedByHuman: 0, expired: 0, reachedHuman: 0, autoPromoted: 0, overturned: 0, takenBack: 0 },
    reviews: { passed: 0, sentBack: 0 }, bySeat: {} };
  const seat = (n) => (out.bySeat[n] ||= { opened: 0, claimed: 0, done: 0 });
  for (const e of store.allEvents()) {
    if (e.at < since) continue;
    if (e.kind === 'open') {
      out.tickets.opened += 1;
      if (e.role === 'human') out.tickets.byHuman += 1; else if (e.selfOpened && e.role === 'seat') { out.tickets.bySeatForItself += 1; seat(e.by).opened += 1; } else out.tickets.bySteerer += 1; // the foreman's own tickets are not a seat's
    } else if (e.kind === 'claim') seat(e.by).claimed += 1;
    else if (e.kind === 'done') seat(e.by).done += 1;
    else if (e.kind === 'check_result') {
      if (e.how === 'peer') { if (e.pass) out.reviews.passed += 1; else out.reviews.sentBack += 1; }
      if (e.pass) { out.closed[e.how] += 1; if (e.self) out.closed.onItsOwnCheck += 1; }
    } else if (e.kind === 'fail') out.closed.failed += 1;
    else if (e.kind === 'cancel') out.closed.canceled += 1;
    else if (e.kind === 'reopen') out.closed.reopened += 1;
    else if (e.kind === 'request_approval') { out.asks.made += 1; if (e.approval.to === 'human') out.asks.reachedHuman += 1; }
    else if (e.kind === 'promote') { if (e.to === 'human') out.asks.reachedHuman += 1; if (e.auto) out.asks.autoPromoted += 1; }
    else if (e.kind === 'answer') { if (e.role === 'foreman') out.asks.answeredByForeman += 1; else out.asks.answeredByLead += 1; }
    else if (e.kind === 'decide_approval') { if (e.under) out.asks.decidedUnderGrant += 1; else out.asks.decidedByHuman += 1; }
    else if (e.kind === 'approval_expire') out.asks.expired += 1;
    else if (e.kind === 'withdraw_approval') out.asks.takenBack += 1;
    else if (e.kind === 'overturn') out.asks.overturned += 1;
  }
  return out;
}
