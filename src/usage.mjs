/* usage.mjs: tokens per seat per day, from each box's Claude Code session logs, as numbers only.
 *
 * scripts/usage-reduce.py runs on each box (piped over ssh from the collector's box, installed nowhere) and reads that
 * box's logs: of each assistant message only its token counts and time, and of each session the seat its start line
 * names. scripts/usage-collector.mjs gathers the boxes and posts them with the collector token. The board keeps the
 * latest numbers for each box beside its log, not in it (they are counted again from the logs each day), so a box
 * that could not be reached keeps its last numbers and the page says how old they are. usageView() folds them into
 * the page: each seat per day, the house per day, and who is not counted.
 */
export const DAY = 86400000;
export const DAYS = 15; // fourteen whole days and today so far
export const STALE_MS = 26 * 3600000; // a box whose numbers are older than a day and a bit is said to be old
export const LEFT_OUT_MS = 3 * DAY; // past this a box is left out of the totals (moved, renamed or gone) and named
const BOX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const LIMIT = { labels: 150, days: DAYS + 1, n: 1e13 }; // a box at every limit still fits the board's 256 KB request
const KINDS = ['in', 'out', 'cacheRead', 'cacheWrite', 'messages'];
const int = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const counts = (o) => !!o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length <= LIMIT.labels
  && Object.entries(o).every(([k, v]) => LABEL.test(k) && int(v, 1, 1e9));

/* one box's numbers as the reducer wrote them, checked whole; only the fields the board reads are kept. never: names
 * the board refuses to show (a seat the house never counts), so a collector set up wrong cannot put them on the page */
export function checkBox(b, now, never = []) {
  const no = (message) => ({ ok: false, message });
  if (!b || typeof b !== 'object' || Array.isArray(b) || b.v !== 1) return no('a box\'s numbers are an object with v: 1');
  if (typeof b.box !== 'string' || !BOX.test(b.box)) return no('box is a short name');
  if (!int(b.at, 0, now + 10 * 60000) || b.at < now - 30 * DAY) return no('at is when the box was read, in ms, and not in the future');
  if (!int(b.since, 0, b.at) || b.since % DAY !== 0 || b.at - b.since > LIMIT.days * DAY) return no(`since is the start of a UTC day, at most ${LIMIT.days} days before at`);
  for (const k of ['files', 'bytes', 'repeated', 'unreadable']) if (!int(b[k], 0, 1e15)) return no(`${k} is a count`);
  for (const k of ['unreadableFiles', 'orphans']) if (b[k] !== undefined && !int(b[k], 0, 1e15)) return no(`${k} is a count`);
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
  return { ok: true, box: { v: 1, box: b.box, at: b.at, since: b.since, files: b.files, bytes: b.bytes, repeated: b.repeated, unreadable: b.unreadable, seconds: b.seconds,
    unreadableFiles: b.unreadableFiles || 0, orphans: b.orphans || 0, named: N ? { lanes: N.lanes || 0, entry: N.entry || 0, sends: N.sends || 0, unnamed: N.unnamed || 0 } : null,
    skipped: Object.fromEntries(Object.entries(b.skipped)), sessions: Object.fromEntries(Object.entries(b.sessions)), labels } };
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

/* the page: DAYS days of UTC dates ending on the day of the newest read, each seat per day, the house (every name,
 * seats and others) per day, and who is not counted. seats: the names the board knows as seats; a label that is not
 * one is listed under other names. The house's two weeks use whole days only, the days that had ended before every
 * box in the counts was read: earlier is the first seven, later the next seven, and when there are not fourteen such
 * days in the window there is no comparison. A box not read for LEFT_OUT_MS is left out of every count and named;
 * one older than the window is not shown at all (a box renamed or retired falls away). */
export function usageView(allBoxes, seats, now, days = DAYS) {
  const shown = allBoxes.filter((b) => now - b.at <= days * DAY);
  const boxes = shown.filter((b) => now - b.at <= LEFT_OUT_MS);
  const read = boxes.length ? Math.max(...boxes.map((b) => b.at)) : null;
  const oldest = boxes.length ? Math.min(...boxes.map((b) => b.at)) : null;
  const end = dayOf(read ?? now);
  const dates = [];
  for (let i = days - 1; i >= 0; i -= 1) dates.push(dayOf(Date.parse(end + 'T00:00:00Z') - i * DAY));
  const known = new Set(seats);
  const rows = new Map(); // label -> { name, seat, boxes, sessions, byDay: Map(date -> [5]) }
  const house = new Map(dates.map((d) => [d, zero()]));
  const skipped = new Map();
  const boxList = [];
  for (const b of [...shown].sort((x, y) => x.box.localeCompare(y.box))) {
    const leftOut = now - b.at > LEFT_OUT_MS;
    boxList.push({ box: b.box, at: b.at, files: b.files, bytes: b.bytes, seconds: b.seconds, unreadable: b.unreadable, unreadableFiles: b.unreadableFiles || 0, orphans: b.orphans || 0,
      named: b.named || null, staleMs: now - b.at > STALE_MS ? now - b.at : null, leftOut });
    if (leftOut) continue;
    for (const [k, n] of Object.entries(b.skipped || {})) skipped.set(k, (skipped.get(k) || 0) + n);
    for (const [name, byDay] of Object.entries(b.labels)) {
      if (!rows.has(name)) rows.set(name, { name, seat: known.has(name), boxes: [], sessions: 0, byDay: new Map(dates.map((d) => [d, zero()])) });
      const r = rows.get(name);
      if (!r.boxes.includes(b.box)) r.boxes.push(b.box);
      r.sessions += b.sessions && Object.hasOwn(b.sessions, name) ? b.sessions[name] : 0;
      for (const [d, v] of Object.entries(byDay)) {
        if (!house.has(d)) continue; // outside the window shown
        add(r.byDay.get(d), v);
        add(house.get(d), v);
      }
    }
  }
  const total = (m) => [...m.values()].reduce((a, v) => add(a, v), zero());
  const shaped = [...rows.values()].map((r) => ({ name: r.name, seat: r.seat, boxes: r.boxes.sort(), sessions: r.sessions,
    days: dates.map((d) => r.byDay.get(d)), total: total(r.byDay) })).filter((r) => r.total[4] > 0)
    .sort((a, b) => b.total[1] - a.total[1] || a.name.localeCompare(b.name));
  const counted = new Set(shaped.map((r) => r.name));
  const notCounted = [
    ...[...skipped].map(([name, n]) => ({ name, why: 'skipped', sessions: n })),
    ...[...known].filter((n) => !counted.has(n) && !skipped.has(n)).sort().map((name) => ({ name, why: 'no logs' })),
  ];
  const houseDays = dates.map((d) => house.get(d));
  const cut = oldest === null ? 0 : dates.filter((d) => d < dayOf(oldest)).length; // days every counted box had finished
  const whole = houseDays.slice(0, cut);
  const week = whole.length >= 14 ? 7 : 0;
  const sum = (list) => list.reduce((a, v) => add(a, v), zero());
  return {
    at: read, oldest, dates, kinds: KINDS, boxes: boxList,
    house: { days: houseDays, total: sum(houseDays), whole: cut, week, lastWhole: cut ? dates[cut - 1] : null,
      earlier: week ? sum(whole.slice(-14, -7)) : null, later: week ? sum(whole.slice(-7)) : null },
    seats: shaped.filter((r) => r.seat), others: shaped.filter((r) => !r.seat), notCounted,
  };
}
