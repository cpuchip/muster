/* usage.mjs: tokens per seat per day, from each box's Claude Code session logs, as numbers only.
 *
 * scripts/usage-reduce.py runs on each box (piped over ssh from the collector's box, installed nowhere) and reads that
 * box's logs: of each assistant message only its token counts and time, and of each session the seat its start line
 * names. scripts/usage-collector.mjs gathers the boxes and posts them with the collector token. The board keeps the
 * latest numbers for each box beside its log, not in it (they are counted again from the logs each day), so a box
 * that could not be reached keeps its last numbers and the page says how old they are. usageView() folds them into
 * the page: each seat per day, the house per day, and who is not counted.
 *
 * A box in the second shape (v: 2) also carries, per seat and day, the counts a price needs for each model (see
 * prices.mjs), the turns the harness ended, and the compactions with the size each recorded. The page prices them:
 * messages at the list, compactions as an estimate shown apart, and a model the list does not have is named, not
 * guessed. Codex and agy run on flat plans: their tokens never enter those dollars, and the ones with a list price get an
 * estimate of their own (plan). A seat's project is its team's (a box may carry the house's teams), else the one it holds most tickets in.
 */
import { dollars, compactDollars, isPlanModel, planDollars } from './prices.mjs';
export const DAY = 86400000;
export const DAYS = 15; // fourteen whole days and today so far
export const STALE_MS = 26 * 3600000; // a box whose numbers are older than a day and a bit is said to be old
export const LEFT_OUT_MS = 3 * DAY; // past this a box is left out of the totals (moved, renamed or gone) and named
const BOX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const LIMIT = { labels: 150, days: DAYS + 1, n: 1e13, keys: 8, compacted: 4, teams: 50, members: 100 };
export const MAX_POST = 5 * 1024 * 1024; // one box at every limit fits (measured about 4.5 MB); the collector posts each box on its own
const KINDS = ['in', 'out', 'cacheRead', 'cacheWrite', 'messages'];
const KEY = /^[a-z0-9][a-z0-9._-]{0,63}(\+fast)?(\+us)?(\+long)?$/; // each flag once, in the reducer's order
const TEAM = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const int = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const counts = (o) => !!o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length <= LIMIT.labels
  && Object.entries(o).every(([k, v]) => LABEL.test(k) && int(v, 1, 1e9));

/* one box's numbers as the reducer wrote them, checked whole; only the fields the board reads are kept. never: names
 * the board refuses to show (a seat the house never counts), so a collector set up wrong cannot put them on the page */
export function checkBox(b, now, never = []) {
  const no = (message) => ({ ok: false, message });
  if (!b || typeof b !== 'object' || Array.isArray(b) || (b.v !== 1 && b.v !== 2)) return no('a box\'s numbers are an object with v: 1 or v: 2');
  if (typeof b.box !== 'string' || !BOX.test(b.box)) return no('box is a short name');
  if (!int(b.at, 0, now + 10 * 60000) || b.at < now - 30 * DAY) return no('at is when the box was read, in ms, and not in the future');
  if (!int(b.since, 0, b.at) || b.since % DAY !== 0 || b.at - b.since > LIMIT.days * DAY) return no(`since is the start of a UTC day, at most ${LIMIT.days} days before at`);
  for (const k of ['files', 'bytes', 'repeated', 'unreadable']) if (!int(b[k], 0, 1e15)) return no(`${k} is a count`);
  for (const k of ['unreadableFiles', 'orphans', 'unplaced']) if (b[k] !== undefined && !int(b[k], 0, 1e15)) return no(`${k} is a count`);
  const N = b.named;
  if (N !== undefined && (!N || typeof N !== 'object' || Array.isArray(N) || !['lanes', 'entry', 'sends', 'unnamed'].every((k) => int(N[k] ?? 0, 0, 1e9)))) return no('named counts sessions by how each was named');
  if (!(typeof b.seconds === 'number' && b.seconds >= 0 && b.seconds < 1e5)) return no('seconds is how long the read took');
  if (!counts(b.skipped) || !counts(b.sessions)) return no('skipped and sessions count by seat name');
  const L = b.labels;
  if (!L || typeof L !== 'object' || Array.isArray(L) || Object.keys(L).length > LIMIT.labels) return no(`labels holds up to ${LIMIT.labels} seat names`);
  const from = dayOf(b.since), to = dayOf(b.at);
  const labels = {};
  for (const [name, days] of Object.entries(L)) {
    if (!LABEL.test(name) || !days || typeof days !== 'object' || Array.isArray(days) || Object.keys(days).length > LIMIT.days) return no('each label is a seat name with up to 15 days');
    if (never.includes(name)) return no(`${name} is never counted on this board`);
    labels[name] = {};
    for (const [d, v] of Object.entries(days)) {
      if (!DATE.test(d) || d < from || d > to) return no('each day is a date between since and at');
      if (!Array.isArray(v) || v.length !== KINDS.length || !v.every((x) => int(x, 0, LIMIT.n)) || v[4] < 1) return no('each day is [in, out, cache read, cache write, messages], whole numbers, at least one message');
      labels[name][d] = [...v];
    }
  }
  const kept = { v: b.v, box: b.box, at: b.at, since: b.since, files: b.files, bytes: b.bytes, repeated: b.repeated, unreadable: b.unreadable, seconds: b.seconds,
    unreadableFiles: b.unreadableFiles || 0, orphans: b.orphans || 0, unplaced: b.unplaced || 0, named: N ? { lanes: N.lanes || 0, entry: N.entry || 0, sends: N.sends || 0, unnamed: N.unnamed || 0 } : null,
    skipped: Object.fromEntries(Object.entries(b.skipped)), sessions: Object.fromEntries(Object.entries(b.sessions)), labels };
  if (b.v === 1) return { ok: true, box: kept };
  const obj = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
  // each table is by seat, then day; a seat and a day must both be in labels
  const each = (table, what, cell, anyDay = false) => {
    if (!obj(table)) return `${what} is by seat, then day`;
    const out = {};
    for (const [name, days] of Object.entries(table)) {
      if (!Object.hasOwn(labels, name) || !obj(days)) return `${what}: ${LABEL.test(name) ? name : 'a name'} is not a seat in labels`;
      out[name] = {};
      for (const [d, v] of Object.entries(days)) {
        // a price key stands beside a day's counts; a turn or a compaction may end on a day with no message of its own
        if (anyDay ? !DATE.test(d) || d < from || d > to : !Object.hasOwn(labels[name], d)) return `${what}: ${name} on ${DATE.test(d) ? d : 'a day'} has no counts in labels`;
        const c = cell(v, name, d);
        if (typeof c === 'string') return `${what}: ${name} on ${d}: ${c}`;
        out[name][d] = c;
      }
    }
    return out;
  };
  const priced = each(b.priced, 'priced', (v, name, d) => {
    if (!obj(v) || Object.keys(v).length < 1 || Object.keys(v).length > LIMIT.keys) return `1 to ${LIMIT.keys} price keys`;
    const sum = [0, 0, 0, 0, 0];
    const c = {};
    for (const [k, x] of Object.entries(v)) {
      if (!KEY.test(k)) return 'a price key is a model name, then +fast, +us or +long';
      if (!Array.isArray(x) || x.length !== 7 || !x.every((n) => int(n, 0, LIMIT.n)) || x[5] < 1 || x[6] > 100 * x[5]) return 'each key is [in, out, cache read, 5-minute write, 1-hour write, messages, web searches], at least one message and at most 100 searches a message';
      sum[0] += x[0]; sum[1] += x[1]; sum[2] += x[2]; sum[3] += x[3] + x[4]; sum[4] += x[5];
      c[k] = [...x];
    }
    // the price counts are the same messages as the day's counts, split by model
    if (sum.some((n, i) => n !== labels[name][d][i])) return 'its price keys do not add up to the day\'s counts';
    return c;
  });
  if (typeof priced === 'string') return no(priced);
  // every day of a seat's counts is priced
  for (const [name, days] of Object.entries(labels)) for (const d of Object.keys(days)) if (!priced[name] || !priced[name][d]) return no(`priced: ${name} on ${d} has counts and no price keys`);
  const turns = each(b.turns ?? {}, 'turns', (v) => (int(v, 1, 1e7) ? v : 'a count of turns'), true);
  if (typeof turns === 'string') return no(turns);
  const compacts = each(b.compacts ?? {}, 'compacts', (v) => {
    if (!obj(v) || Object.keys(v).length < 1 || Object.keys(v).length > LIMIT.compacted) return `1 to ${LIMIT.compacted} models`;
    const c = {};
    for (const [m, x] of Object.entries(v)) {
      if (!KEY.test(m) || !Array.isArray(x) || x.length !== 2 || !int(x[0], 1, 1e6) || !int(x[1], 0, LIMIT.n)) return 'each model is [compactions, the size they recorded]';
      c[m] = [...x];
    }
    return c;
  }, true);
  if (typeof compacts === 'string') return no(compacts);
  let teams = null;
  if (b.teams !== undefined) {
    const T = b.teams;
    if (!Array.isArray(T) || T.length > LIMIT.teams || !T.every((t) => obj(t) && typeof t.team === 'string' && TEAM.test(t.team) && (t.lead === null || (typeof t.lead === 'string' && LABEL.test(t.lead)))
      && Array.isArray(t.members) && t.members.length <= LIMIT.members && t.members.every((m) => typeof m === 'string' && LABEL.test(m)))) return no(`teams is up to ${LIMIT.teams} of { team, lead, members }`);
    for (const t of T) for (const m of [t.lead, ...t.members]) if (m && never.includes(m)) return no(`${m} is never counted on this board`);
    teams = T.map((t) => ({ team: t.team, lead: t.lead, members: [...t.members] }));
  }
  return { ok: true, box: { ...kept, priced, turns, compacts, ...(teams ? { teams } : {}) } };
}

/* a post: one box or several, each checked on its own */
export function checkPost(body, now, never = []) {
  const list = body && Array.isArray(body.boxes) ? body.boxes : null;
  if (!list || list.length < 1 || list.length > 20) return { ok: false, message: 'boxes is a list of 1 to 20 boxes\' numbers' };
  const out = [];
  for (const b of list) {
    const c = checkBox(b, now, never);
    if (!c.ok) return { ok: false, message: `${typeof b?.box === 'string' && BOX.test(b.box) ? b.box : 'a box'}: ${c.message}` };
    if (out.some((x) => x.box === c.box.box)) return { ok: false, message: `${c.box.box} is in the post twice` };
    out.push(c.box);
  }
  return { ok: true, boxes: out };
}

const zero = () => [0, 0, 0, 0, 0];
const add = (a, b) => { for (let i = 0; i < a.length; i += 1) a[i] += b[i]; return a; };
const PLAN_SEAT = /^(?:agy|codex)(?:$|[-_.])/i;
const isPlanKey = (key, seat) => PLAN_SEAT.test(seat) || isPlanModel(String(key).split('+')[0]);

/* the page: DAYS days of UTC dates ending on the day of the newest read, each seat per day, the house (every name,
 * seats and others) per day, and who is not counted. seats: the names the board knows as seats; a label that is not
 * one is listed under other names. The house's two weeks use whole days only, the days that had ended before every
 * box in the counts was read: earlier is the first seven, later the next seven, and when there are not fourteen such
 * days in the window there is no comparison. A box not read for LEFT_OUT_MS is left out of every count and named;
 * one older than the window is not shown at all (a box renamed or retired falls away). */
export function usageView(allBoxes, seats, now, days = DAYS, projectOf = null) {
  const shown = allBoxes.filter((b) => now - b.at <= days * DAY);
  const boxes = shown.filter((b) => now - b.at <= LEFT_OUT_MS);
  const read = boxes.length ? Math.max(...boxes.map((b) => b.at)) : null;
  const oldest = boxes.length ? Math.min(...boxes.map((b) => b.at)) : null;
  const end = dayOf(read ?? now);
  const dates = [];
  for (let i = days - 1; i >= 0; i -= 1) dates.push(dayOf(Date.parse(end + 'T00:00:00Z') - i * DAY));
  const known = new Set(seats);
  const rows = new Map(); // label -> { name, seat, boxes, sessions, byDay: Map(date -> [5]), cost: Map(date -> [messages $, compactions $]), turns, unpriced, unpricedByDay, planModels }
  const house = new Map(dates.map((d) => [d, zero()]));
  const houseCost = new Map(dates.map((d) => [d, [0, 0]]));
  const houseTurns = new Map(dates.map((d) => [d, 0]));
  const houseUnpricedDays = new Map(dates.map((d) => [d, 0]));
  const unpriced = new Map(); // model -> messages the list has no price for (excluding flat-plan Codex/agy models)
  const housePlan = new Map(dates.map((d) => [d, 0])); // what the flat-plan tokens would cost at list price, an estimate
  const planUnpriced = new Map(); // flat-plan model -> messages with no list price to estimate them at
  const unestimated = new Map(); // model -> compactions with no price to estimate them at
  const skipped = new Map();
  const boxList = [];
  const teams = new Map(); // team -> { team, lead, members }, from the newest box that carries it
  for (const b of [...shown].sort((x, y) => x.box.localeCompare(y.box))) {
    const leftOut = now - b.at > LEFT_OUT_MS;
    boxList.push({ box: b.box, v: b.v, at: b.at, files: b.files, bytes: b.bytes, seconds: b.seconds, unreadable: b.unreadable, unreadableFiles: b.unreadableFiles || 0, orphans: b.orphans || 0, unplaced: b.unplaced || 0,
      named: b.named || null, staleMs: now - b.at > STALE_MS ? now - b.at : null, leftOut });
    if (leftOut) continue;
    for (const [k, n] of Object.entries(b.skipped || {})) skipped.set(k, (skipped.get(k) || 0) + n);
    for (const t of b.teams || []) if (!teams.has(t.team) || teams.get(t.team).at < b.at) teams.set(t.team, { ...t, at: b.at });
    for (const [name, byDay] of Object.entries(b.labels)) {
      if (!rows.has(name)) rows.set(name, { name, seat: known.has(name), boxes: [], sessions: 0, byDay: new Map(dates.map((d) => [d, zero()])), cost: new Map(dates.map((d) => [d, [0, 0]])), turns: new Map(dates.map((d) => [d, 0])), unpriced: new Map(), unpricedByDay: new Map(dates.map((d) => [d, 0])), planModels: new Map(), planCost: new Map(dates.map((d) => [d, 0])), planUnpriced: new Map(), oldShape: [] });
      const r = rows.get(name);
      if (!r.boxes.includes(b.box)) r.boxes.push(b.box);
      if (b.v !== 2 && !r.oldShape.includes(b.box)) r.oldShape.push(b.box);
      r.sessions += b.sessions && Object.hasOwn(b.sessions, name) ? b.sessions[name] : 0;
      for (const [d, v] of Object.entries(byDay)) {
        if (!house.has(d)) continue; // outside the window shown
        add(r.byDay.get(d), v);
        add(house.get(d), v);
        if (b.v !== 2) continue;
        for (const [key, x] of Object.entries(b.priced[name][d])) {
          if (isPlanKey(key, name)) {
            r.planModels.set(key, (r.planModels.get(key) || 0) + x[5]);
            const est = planDollars(key, x);
            if (est === null) {
              r.planUnpriced.set(key, (r.planUnpriced.get(key) || 0) + x[5]);
              planUnpriced.set(key, (planUnpriced.get(key) || 0) + x[5]);
            } else {
              r.planCost.set(d, r.planCost.get(d) + est);
              housePlan.set(d, housePlan.get(d) + est);
            }
            continue;
          }
          const usd = dollars(key, x);
          if (usd === null) {
            r.unpriced.set(key, (r.unpriced.get(key) || 0) + x[5]);
            r.unpricedByDay.set(d, r.unpricedByDay.get(d) + x[5]);
            unpriced.set(key, (unpriced.get(key) || 0) + x[5]);
            houseUnpricedDays.set(d, houseUnpricedDays.get(d) + x[5]);
            continue;
          }
          r.cost.get(d)[0] += usd;
          houseCost.get(d)[0] += usd;
        }
        const n = b.turns[name] && Object.hasOwn(b.turns[name], d) ? b.turns[name][d] : 0;
        r.turns.set(d, r.turns.get(d) + n);
        houseTurns.set(d, houseTurns.get(d) + n);
        for (const [model, [n, size]] of Object.entries(b.compacts[name] && Object.hasOwn(b.compacts[name], d) ? b.compacts[name][d] : {})) {
          const usd = compactDollars(model, size);
          // a compaction with no model the list prices (none before it in its log, or past four models a day): named apart
          if (usd === null) { unestimated.set(model, (unestimated.get(model) || 0) + n); continue; }
          r.cost.get(d)[1] += usd;
          houseCost.get(d)[1] += usd;
        }
      }
    }
  }
  const total = (m) => [...m.values()].reduce((a, v) => add(a, v), zero());
  const cut = oldest === null ? 0 : dates.filter((d) => d < dayOf(oldest)).length; // days every counted box had finished
  const week = cut >= 14 ? 7 : 0;
  // dollars: each day messages plus the compaction estimate; the last whole week beside the one before it
  const costOf = (byDay, turnsByDay, unpricedByDay) => {
    const perDay = dates.map((d) => byDay.get(d));
    const t = perDay.reduce((a, v) => [a[0] + v[0], a[1] + v[1]], [0, 0]);
    const days = perDay.map((v) => v[0] + v[1]);
    const turns = dates.map((d) => turnsByDay.get(d));
    const nTurns = turns.reduce((a, n) => a + n, 0);
    const whole = days.slice(0, cut);
    const unpricedDays = dates.map((d) => (unpricedByDay ? unpricedByDay.get(d) : 0));
    const wholeUnpriced = unpricedDays.slice(0, cut);
    return { days, split: perDay.map((v) => [...v]), messages: t[0], compactions: t[1], total: t[0] + t[1], turns, nTurns, perTurn: nTurns && t[0] + t[1] > 0 ? (t[0] + t[1]) / nTurns : null,
      later: week ? whole.slice(-7).reduce((a, v) => a + v, 0) : null, earlier: week ? whole.slice(-14, -7).reduce((a, v) => a + v, 0) : null,
      unpricedDays, unpricedTotal: unpricedDays.reduce((a, n) => a + n, 0),
      unpricedLater: week ? wholeUnpriced.slice(-7).reduce((a, n) => a + n, 0) : 0,
      unpricedEarlier: week ? wholeUnpriced.slice(-14, -7).reduce((a, n) => a + n, 0) : 0 };
  };
  const planOf = (byDay, missing) => {
    const days = dates.map((d) => byDay.get(d));
    const whole = days.slice(0, cut);
    const sum = (list) => list.reduce((a, v) => a + v, 0);
    return { days, total: sum(days), later: week ? sum(whole.slice(-7)) : null, earlier: week ? sum(whole.slice(-14, -7)) : null, unpriced: Object.fromEntries([...missing].sort()) };
  };
  const shaped = [...rows.values()].map((r) => {
    const cost = costOf(r.cost, r.turns, r.unpricedByDay);
    const planModels = Object.fromEntries([...r.planModels].sort());
    const plan = Object.keys(planModels).length > 0 && cost.total === 0 && cost.unpricedTotal === 0;
    return { name: r.name, seat: r.seat, boxes: r.boxes.sort(), sessions: r.sessions,
      days: dates.map((d) => r.byDay.get(d)), total: total(r.byDay), cost,
      unpriced: Object.fromEntries([...r.unpriced].sort()), planModels, plan, planCost: planOf(r.planCost, r.planUnpriced), oldShape: r.oldShape.sort() };
  }).filter((r) => r.total[4] > 0)
    .sort((a, b) => b.total[1] - a.total[1] || a.name.localeCompare(b.name));
  const counted = new Set(shaped.map((r) => r.name));
  const notCounted = [
    ...[...skipped].map(([name, n]) => ({ name, why: 'skipped', sessions: n })),
    ...[...known].filter((n) => !counted.has(n) && !skipped.has(n)).sort().map((name) => ({ name, why: 'no logs' })),
  ];
  const houseDays = dates.map((d) => house.get(d));
  const whole = houseDays.slice(0, cut);
  const sum = (list) => list.reduce((a, v) => add(a, v), zero());
  // a project's cost is its seats' cost; each seat is in one project or none. A name a team lists is one of the house's
  // seats even when the board does not know it as one this week (no token, quiet on the hub), so it counts too
  const seatRows = shaped.filter((r) => r.seat);
  const teamList = [...teams.values()].map(({ at, ...t }) => t);
  const teamNames = new Set(teamList.flatMap((t) => [t.lead, ...t.members]).filter(Boolean));
  const placed = shaped.filter((r) => r.seat || teamNames.has(r.name));
  const byProject = new Map();
  const noProject = [];
  for (const r of placed) {
    const p = projectOf ? projectOf(r.name, teamList) : null;
    if (!p) { noProject.push(r.name); continue; }
    if (!byProject.has(p.name)) byProject.set(p.name, { name: p.name, seats: [], how: {}, cost: dates.map(() => [0, 0]), turns: new Map(dates.map((d) => [d, 0])), unpricedByDay: new Map(dates.map((d) => [d, 0])) });
    const g = byProject.get(p.name);
    g.seats.push(r.name);
    g.how[r.name] = p.how;
    dates.forEach((d, i) => { g.cost[i][0] += r.cost.split[i][0]; g.cost[i][1] += r.cost.split[i][1]; g.turns.set(d, g.turns.get(d) + r.cost.turns[i]); g.unpricedByDay.set(d, g.unpricedByDay.get(d) + r.cost.unpricedDays[i]); });
  }
  // cost per turn over a group counts only the names whose logs mark their turns: a name with dollars and no turns
  // (a run whose harness writes no end-of-turn entry) would otherwise be spread over other names' turns
  // and only the names with dollars: a Codex or agy seat's turns carry no price, and would read as free turns
  const perTurnOf = (rows) => {
    const marked = rows.filter((r) => r.cost.nTurns > 0 && r.cost.total > 0);
    const n = marked.reduce((a, r) => a + r.cost.nTurns, 0);
    return { perTurn: n ? marked.reduce((a, r) => a + r.cost.total, 0) / n : null, n, turnless: rows.filter((r) => !r.cost.nTurns && r.cost.total > 0).map((r) => r.name).sort() };
  };
  const projects = [...byProject.values()].map((g) => {
    const cost = costOf(new Map(dates.map((d, i) => [d, g.cost[i]])), g.turns, g.unpricedByDay);
    const members = placed.filter((r) => g.seats.includes(r.name));
    const pt = perTurnOf(members);
    const planOnly = members.length > 0 && members.every((r) => r.plan);
    return { name: g.name, seats: g.seats.sort(), how: g.how, cost: { ...cost, perTurn: pt.perTurn, nTurns: pt.n }, turnless: pt.turnless, planOnly, planEstimated: members.some((r) => r.planCost.total > 0) };
  }).sort((a, b) => b.cost.total - a.cost.total || a.name.localeCompare(b.name));
  const houseCostOf = costOf(houseCost, houseTurns, houseUnpricedDays);
  const housePt = perTurnOf(shaped);
  houseCostOf.nTurns = housePt.n; // the turns the cost per turn is over
  return {
    at: read, oldest, dates, kinds: KINDS, boxes: boxList,
    house: { days: houseDays, total: sum(houseDays), whole: cut, week, lastWhole: cut ? dates[cut - 1] : null,
      earlier: week ? sum(whole.slice(-14, -7)) : null, later: week ? sum(whole.slice(-7)) : null,
      cost: { ...houseCostOf, perTurn: housePt.perTurn }, turnless: housePt.turnless, plan: planOf(housePlan, planUnpriced) },
    seats: seatRows, others: shaped.filter((r) => !r.seat), notCounted,
    unpriced: Object.fromEntries([...unpriced].sort()), unestimated: Object.fromEntries([...unestimated].sort()), oldShape: boxList.filter((b) => !b.leftOut && b.v !== 2).map((b) => b.box),
    projects, noProject: noProject.sort(), teams: teamList,
  };
}
