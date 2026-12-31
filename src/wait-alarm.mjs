/* wait-alarm.mjs: daily digest of waiting work, silent-scanner detection, and Sunday-excluding clocks.
 *
 * Pure helpers (no disk or network). Operational scanner reports live only in store.meta, never in the
 * append-only event log. Wait digests go to seats/leads over the room and never page the human's phone.
 */
import { leadOf } from './state.mjs';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const CTRL_RE = /[\u0000-\u001f\u007f]/;
const ALLOWED_KINDS = new Set(['branch', 'retired_board', 'scan_warning']);
const ALLOWED_CFG_KEYS = new Set(['enabled', 'hour', 'tz', 'weeklyDay', 'staleHours', 'boxes']);
const WEEKDAY_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function cleanSingleLine(val, field, max, bad) {
  if (typeof val !== 'string' || !val.isWellFormed() || CTRL_RE.test(val)) {
    throw bad(`${field} must be a single-line string without control characters`);
  }
  const s = val.trim();
  if (!s || s.length > max) throw bad(`${field} must be 1 to ${max} characters`);
  return s;
}

export function parseWaitAlarmConfig(cfg, fallbackTz = 'UTC') {
  if (!cfg || typeof cfg !== 'object') return null;
  const nearMiss = Object.keys(cfg).find((k) => k !== 'waitAlarm' && /^wait[_-]?alarms?$/i.test(k));
  if (nearMiss) throw new Error(`waitAlarm: the config has "${nearMiss}", which the board would ignore; the setting is spelled waitAlarm`);
  const raw = cfg.waitAlarm;
  if (raw === undefined || raw === null) return null;
  const bad = (why) => new Error('waitAlarm: ' + why);
  if (typeof raw !== 'object' || Array.isArray(raw)) throw bad('must be an object');
  const extra = Object.keys(raw).filter((k) => !ALLOWED_CFG_KEYS.has(k));
  if (extra.length) throw bad(`unknown setting "${extra[0]}"`);
  const enabled = raw.enabled !== undefined ? raw.enabled : true;
  if (typeof enabled !== 'boolean') throw bad('enabled must be true or false');
  let hour = 14;
  if (raw.hour !== undefined && raw.hour !== null) {
    if (!Number.isInteger(raw.hour) || raw.hour < 0 || raw.hour > 23) throw bad('hour must be an integer 0 to 23');
    hour = raw.hour;
  }
  let weeklyDay = 1; // Monday
  if (raw.weeklyDay !== undefined && raw.weeklyDay !== null) {
    if (!Number.isInteger(raw.weeklyDay) || raw.weeklyDay < 1 || raw.weeklyDay > 6) {
      throw bad('weeklyDay must be an integer 1 (Mon) to 6 (Sat); Sunday is closed');
    }
    weeklyDay = raw.weeklyDay;
  }
  let staleHours = 36;
  if (raw.staleHours !== undefined && raw.staleHours !== null) {
    if (typeof raw.staleHours !== 'number' || !Number.isFinite(raw.staleHours) || raw.staleHours <= 0) {
      throw bad('staleHours must be a positive number');
    }
    staleHours = raw.staleHours;
  }
  const tz = raw.tz !== undefined && raw.tz !== null
    ? cleanSingleLine(raw.tz, 'tz', 60, bad)
    : (fallbackTz || 'UTC');
  let clockFmt; let timeFmt;
  try {
    clockFmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      weekday: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    timeFmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short',
    });
  } catch {
    throw bad(`tz "${tz}" is not a time zone this machine knows`);
  }
  const boxes = [];
  if (raw.boxes !== undefined && raw.boxes !== null) {
    if (!Array.isArray(raw.boxes)) throw bad('boxes must be an array');
    const seen = new Set();
    for (const entry of raw.boxes) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw bad('each boxes entry must be an object');
      const box = cleanSingleLine(entry.box, 'boxes[].box', 64, bad);
      if (/\s/.test(box)) throw bad('boxes[].box must not contain spaces');
      if (seen.has(box)) throw bad(`duplicate box "${box}"`);
      seen.add(box);
      let lead = null;
      if (entry.lead !== undefined && entry.lead !== null && entry.lead !== '') {
        lead = cleanSingleLine(entry.lead, 'boxes[].lead', 64, bad);
        if (/\s/.test(lead)) throw bad('boxes[].lead must be a seat name without spaces');
      }
      boxes.push({ box, lead });
    }
  }
  return { enabled, hour, weeklyDay, staleMs: staleHours * HOUR, tz, clockFmt, timeFmt, boxes };
}

export function localClockParts(ms, clockFmt) {
  const p = {};
  for (const part of clockFmt.formatToParts(new Date(ms))) {
    if (part.type !== 'literal') p[part.type] = part.value;
  }
  const y = Number(p.year);
  const m = Number(p.month);
  const d = Number(p.day);
  const hh = Number(p.hour) === 24 ? 0 : Number(p.hour);
  const mm = Number(p.minute);
  const ss = Number(p.second);
  const weekday = WEEKDAY_MAP[p.weekday] ?? 0;
  const day = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  // ISO week key (YYYY-Www) derived from the local calendar date
  const dt = new Date(Date.UTC(y, m - 1, d));
  const isoDay = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - isoDay);
  const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((dt - yearStart) / DAY) + 1) / 7);
  const isoWeek = `${dt.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
  return { y, m, d, hh, mm, ss, weekday, day, isoWeek };
}

function localMidnightMs(y, m, d, clockFmt, cache) {
  const k = `${y}-${m}-${d}`;
  if (cache && cache.has(k)) return cache.get(k);
  const target = Date.UTC(y, m - 1, d, 0, 0, 0, 0);
  let guess = target;
  for (let i = 0; i < 4; i++) {
    const p = localClockParts(guess, clockFmt);
    const got = Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss, 0);
    const diff = got - target;
    if (diff === 0) break;
    guess -= diff;
  }
  if (cache) cache.set(k, guess);
  return guess;
}

/* elapsedExcludingSundaysMs(fromMs, toMs, clockFmt): exact elapsed ms in [fromMs, toMs] with every
 * wall-clock Sunday in the configured timezone removed, so Monday never counts Sunday as waiting time. */
export function elapsedExcludingSundaysMs(fromMs, toMs, clockFmt, cache = null) {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return 0;
  let total = 0;
  let cur = fromMs;
  // Cap iterations defensively at 10 years of days
  for (let guard = 0; guard < 4000 && cur < toMs; guard++) {
    const p = localClockParts(cur, clockFmt);
    const nextDate = new Date(Date.UTC(p.y, p.m - 1, p.d + 1));
    let nextMid = localMidnightMs(nextDate.getUTCFullYear(), nextDate.getUTCMonth() + 1, nextDate.getUTCDate(), clockFmt, cache);
    if (nextMid <= cur) nextMid = cur + HOUR;
    const segEnd = Math.min(toMs, nextMid);
    if (p.weekday !== 0) total += (segEnd - cur);
    cur = segEnd;
  }
  return total;
}

export function checkWaitItemsPost(body, at) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, message: 'body must be an object' };
  }
  const bad = (message) => ({ ok: false, message });
  const checkStr = (val, field, max) => {
    if (typeof val !== 'string' || !val.isWellFormed() || CTRL_RE.test(val)) {
      return { ok: false, message: `${field} must be a single-line string without control characters` };
    }
    const s = val.trim();
    if (!s || s.length > max) return { ok: false, message: `${field} must be 1 to ${max} characters` };
    return { ok: true, value: s };
  };
  const bx = checkStr(body.box, 'box', 64);
  if (!bx.ok) return bx;
  if (/\s/.test(bx.value)) return bad('box must not contain spaces');
  if (!Array.isArray(body.items)) return bad('items must be an array');
  if (body.items.length > 100) return bad('at most 100 wait items per box');

  const items = [];
  for (let i = 0; i < body.items.length; i++) {
    const raw = body.items[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bad(`items[${i}] must be an object`);
    const kind = checkStr(raw.kind, `items[${i}].kind`, 64);
    if (!kind.ok) return kind;
    if (!ALLOWED_KINDS.has(kind.value)) {
      return bad(`items[${i}].kind must be branch, retired_board, or scan_warning`);
    }
    const label = checkStr(raw.label, `items[${i}].label`, 160);
    if (!label.ok) return label;
    let repo = null;
    if (raw.repo !== undefined && raw.repo !== null && raw.repo !== '') {
      const r = checkStr(raw.repo, `items[${i}].repo`, 64);
      if (!r.ok) return r;
      repo = r.value;
    }
    let lead = null;
    if (raw.lead !== undefined && raw.lead !== null && raw.lead !== '') {
      const l = checkStr(raw.lead, `items[${i}].lead`, 64);
      if (!l.ok) return l;
      if (/\s/.test(l.value)) return bad(`items[${i}].lead must be a seat name without spaces`);
      lead = l.value;
    }
    let key = `${kind.value}:${bx.value}:${repo || ''}:${label.value}`;
    if (raw.key !== undefined && raw.key !== null && raw.key !== '') {
      const k = checkStr(raw.key, `items[${i}].key`, 120);
      if (!k.ok) return k;
      key = k.value;
    }
    let days = null;
    if (raw.days !== undefined && raw.days !== null) {
      if (typeof raw.days !== 'number' || !Number.isFinite(raw.days) || raw.days < 0) {
        return bad(`items[${i}].days must be a non-negative number`);
      }
      days = Math.floor(raw.days);
    }
    items.push({ kind: kind.value, label: label.value, repo, lead, key, days });
  }
  return { ok: true, report: { box: bx.value, at, items } };
}

export function collectWaitItems({ S, eventsOf, waitReports, waitCfg, foremen, humanNames = new Set(), knownSeats = null, startedAt, at }) {
  const bySeat = new Map();
  const isHuman = (name) => Boolean(name && humanNames.has(name));
  const isValidSeat = (name) => Boolean(name && !isHuman(name) && (!knownSeats || knownSeats.has(name)));
  const add = (seat, key, text) => {
    if (!seat || isHuman(seat)) return;
    let list = bySeat.get(seat);
    if (!list) { list = []; bySeat.set(seat, list); }
    if (!list.some((x) => x.key === key)) list.push({ key, text });
  };
  const addLeadOrForemen = (project, key, text) => {
    const lead = leadOf(S, project);
    if (lead && !isHuman(lead)) add(lead, key, text);
    else for (const f of foremen) add(f, key, text);
  };
  const addTargetOrForemen = (seat, key, text) => {
    if (seat && !isHuman(seat)) add(seat, key, text);
    else for (const f of foremen) add(f, key, text);
  };
  const fmtWhen = (ms) => waitCfg.timeFmt.format(new Date(ms));
  const midCache = new Map();

  for (const t of S.tickets.values()) {
    if (t.state === 'claimed_done' && (!t.check || t.check.kind === 'review')) {
      const evs = eventsOf(t.id);
      const tag = `${t.id}${t.project ? ` (${t.project})` : ''} "${t.title}"`;
      const doneEv = evs.findLast((e) => e.kind === 'done');
      const since = doneEv ? doneEv.at : (t.doneNote ? t.doneNote.at : t.updated);
      const elapsed = elapsedExcludingSundaysMs(since, at, waitCfg.clockFmt, midCache);
      const days = Math.floor(elapsed / DAY);
      if (days >= 3) {
        if (!t.reviewer) {
          addLeadOrForemen(t.project, `done_no_rev:${t.id}`, `${tag}: done ${days}d with no reviewer`);
        } else if (isHuman(t.reviewer)) {
          addLeadOrForemen(t.project, `done_rev_lead:${t.id}`, `${tag}: waiting on reviewer ${t.reviewer} (${days}d)`);
        } else {
          add(t.reviewer, `done_rev:${t.id}`, `${tag}: waiting for your review (${days}d)`);
          if (days >= 5) {
            const lead = leadOf(S, t.project);
            if (lead && lead !== t.reviewer && !isHuman(lead)) {
              add(lead, `done_rev_lead:${t.id}`, `${tag}: waiting on reviewer ${t.reviewer} (${days}d)`);
            } else if (!lead || isHuman(lead)) {
              for (const f of foremen) {
                if (f !== t.reviewer) add(f, `done_rev_lead:${t.id}`, `${tag}: waiting on reviewer ${t.reviewer} (${days}d)`);
              }
            }
          }
        }
      }
    } else if (t.state === 'blocked') {
      if (Number.isFinite(t.notBefore) && t.notBefore > at) continue;
      const evs = eventsOf(t.id);
      const tag = `${t.id}${t.project ? ` (${t.project})` : ''} "${t.title}"`;
      const blockEv = evs.findLast((e) => e.kind === 'block' || e.kind === 'approval_expire' || (e.kind === 'overturn' && e.stop));
      const since = blockEv ? blockEv.at : t.updated;
      const elapsed = elapsedExcludingSundaysMs(since, at, waitCfg.clockFmt, midCache);
      const days = Math.floor(elapsed / DAY);
      if (days >= 14) {
        addLeadOrForemen(t.project, `blocked:${t.id}`, `${tag}: blocked ${days}d`);
      }
    }
  }

  // Expected boxes: silent or never-reported scanner is loud; reported on time emits no "no scan" line
  const boxLead = new Map(waitCfg.boxes.map((b) => [b.box, b.lead]));
  const staleBoxes = new Set();
  for (const { box, lead } of waitCfg.boxes) {
    const rep = waitReports.get(box);
    if (!rep) {
      staleBoxes.add(box);
      addTargetOrForemen(lead, `scan_missing:${box}`, `no scan from ${box} since ${fmtWhen(startedAt)} (never reported)`);
    } else if (at - rep.at > waitCfg.staleMs) {
      staleBoxes.add(box);
      addTargetOrForemen(lead, `scan_stale:${box}`, `no scan from ${box} since ${fmtWhen(rep.at)}`);
    }
  }

  // Fresh scanner items (only configured boxes; only known non-human seats, else the box's lead)
  for (const [box, rep] of waitReports) {
    if (!boxLead.has(box)) continue;
    if (staleBoxes.has(box) || at - rep.at > waitCfg.staleMs) continue;
    const fallbackLead = boxLead.get(box) || null;
    for (const item of rep.items || []) {
      const prefix = item.repo ? `${box}/${item.repo}` : box;
      const suffix = Number.isInteger(item.days) ? ` (${item.days}d)` : '';
      const target = isValidSeat(item.lead) ? item.lead : fallbackLead;
      addTargetOrForemen(target, item.key, `${prefix}: ${item.label}${suffix}`);
    }
  }

  return bySeat;
}

export function buildWaitDigest({ items, seenKeys = [], isWeekly = false }) {
  const currentKeys = new Set(items.map((i) => i.key));
  const keptSeen = seenKeys.filter((k) => currentKeys.has(k));
  const seenSet = new Set(keptSeen);
  if (items.length === 0) return { send: false, text: null, nextSeen: [] };

  const fresh = items.filter((i) => !seenSet.has(i.key));
  const olderCount = items.length - fresh.length;
  if (!isWeekly && fresh.length === 0) {
    return { send: false, text: null, nextSeen: keptSeen };
  }

  const shown = isWeekly ? items : fresh;
  const header = isWeekly ? `Weekly waiting-work digest (${shown.length}):` : `Waiting work (${fresh.length} new):`;
  const lines = [header, ...shown.map((i) => `- ${i.text}`)];
  if (!isWeekly && olderCount > 0) lines.push(`and ${olderCount} as before`);
  return {
    send: true,
    text: lines.join('\n'),
    nextSeen: items.map((i) => i.key),
  };
}
