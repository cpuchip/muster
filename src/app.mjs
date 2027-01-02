/* app.mjs: the board itself, with no HTTP in it. server.mjs and mcp.mjs both call api().
 *
 * act() is the one door for changes: decide, append, then queue the wakes and pages that follow from the rules.
 * tick() does what only a clock can: expire asks, move an untriaged ask one step up, notice stale leases,
 * verify commit and ci checks, deliver queued wakes and pages (each target at most once per gap), and write the
 * nightly backup.
 */
import { mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, unlinkSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { openStore, sha256OfFile } from './store.mjs';
import { isStale, isIdle, idleSince, IDLE_MS, isWaitingTime, isDeferred, openBlockers, deadBlockers, leadOf, OPEN, CLOSED, decide, onWord, strayFields, cannotWork, ticketRef, epicName, asksOf, WAITING, activeHolding, lastClosedHolding, queuedHoldRequests, normalizeGpus, checkGpuResource, hasControl, LIMITS } from './state.mjs';
import { firstLine } from './line.mjs';
import { wakes, wantsPage, pageText, due, wakeText, planPacedWakes, WORK_START_KINDS } from './wake.mjs';
import { makeNtfy, makeChillacks } from './notify.mjs';
import { makeVerifier } from './checks.mjs';
import { exportBackup, filesOf } from './backup.mjs';
import { statsOf } from './stats.mjs';
import { checkSnapshot, hubView, WINDOWS } from './hub.mjs';
import { checkPost, usageView } from './usage.mjs';
import { parseClaudeAuthConfig, checkStatusPost, buildClaudeAuthView, MAX_EXPIRY_MS } from './claude-auth.mjs';
import { parseLibertyConfig, localClock, selectLibertySeats } from './liberty.mjs';
import { parseWatchersConfig, checkWatcherPost } from './watchers.mjs';
import { parseWaitAlarmConfig, localClockParts, checkWaitItemsPost, collectWaitItems, buildWaitDigest } from './wait-alarm.mjs';
import { FREE_TIME_AUDIO_LABEL, REPORT_LABEL, EPISODE_LABEL, parseReportsConfig, collectEpisodes, collectReports, fmtDurationWords, fmtShortDate, isRealCalendarDate } from './reports.mjs';
import { parseSharedProjects, generateSharedRef, buildOutwardPayload } from './outward.mjs';

export const BOARD = { name: 'board', role: 'service' };
export const STATION_CALL_NOTE = 'A note from a call. Read it on your own screen.';
const callNoteDay = (at) => (Number.isFinite(at) ? new Date(at).toISOString().slice(0, 10) : '');

/* One shared station gate where tickets, events, and talk leave the server:
 * every note kept from a call (call: true) keeps its existence and day, never its words. */
export function redactCallNoteForStation(item) {
  if (!item || typeof item !== 'object') return item;
  if (item.call === true && (item.kind === 'note' || (item.kind === undefined && typeof item.text === 'string'))) {
    return { ...item, text: STATION_CALL_NOTE, callRedacted: true, day: callNoteDay(item.at) };
  }
  return item;
}

export function sanitizeForStation(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(sanitizeForStation);
  if (value.call === true && (value.kind === 'note' || (value.kind === undefined && typeof value.text === 'string'))) {
    return redactCallNoteForStation(value);
  }
  let changed = false;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const sv = sanitizeForStation(v);
    if (sv !== v) changed = true;
    out[k] = sv;
  }
  return changed ? out : value;
}
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;

const VERBS = {
  claim: 'claim', heartbeat: 'heartbeat', note: 'note', link: 'link', set: 'set', reassign: 'reassign',
  ask: 'request_approval', 'request-approval': 'request_approval', promote: 'promote', tag: 'tag_approval', defer: 'defer_approval', answer: 'answer', withdraw: 'withdraw_approval',
  decide: 'decide_approval', overturn: 'overturn', reopen: 'reopen', block: 'block', unblock: 'unblock', done: 'done',
  'check-result': 'check_result', fail: 'fail', cancel: 'cancel', 'open-reads': 'reads_open',
};
/* a setting that is not a positive number falls back to its default, so a typo cannot make a lease that never ends */
const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : d);

/* quietHours: { from: "23:00", to: "07:00", tz: "America/Chicago" } -> (at) => is this moment inside the window.
 * The window is read on the wall clock of its zone, so it keeps its hours through daylight time, and it may cross
 * midnight. No setting means no quiet hours. A setting that cannot be read throws: a typo must stop the board at
 * start, not turn the nights loud. */
export function quietWindow(q) {
  if (q === undefined || q === null) return null;
  const bad = (why) => new Error('quietHours: ' + why + '; it reads { "from": "23:00", "to": "07:00", "tz": "America/Chicago" }');
  if (typeof q !== 'object' || Array.isArray(q)) throw bad('not an object');
  const extra = Object.keys(q).filter((k) => !['from', 'to', 'tz'].includes(k));
  if (extra.length) throw bad('it has "' + extra[0] + '", which is not from, to or tz');
  const mins = (s, name) => {
    const m = typeof s === 'string' ? /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s) : null;
    if (!m) throw bad(name + ' is not a time like 23:00');
    return Number(m[1]) * 60 + Number(m[2]);
  };
  const from = mins(q.from, 'from'); const to = mins(q.to, 'to');
  if (from === to) throw bad('from and to are the same time');
  if (typeof q.tz !== 'string' || !q.tz) throw bad('tz is missing');
  let clock;
  try { clock = new Intl.DateTimeFormat('en-GB', { timeZone: q.tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); } catch { throw bad('tz "' + q.tz + '" is not a time zone this machine knows'); }
  const inside = (at) => {
    const p = clock.formatToParts(new Date(at));
    const m = Number(p.find((x) => x.type === 'hour').value) * 60 + Number(p.find((x) => x.type === 'minute').value);
    return from < to ? m >= from && m < to : m >= from || m < to;
  };
  inside.text = `from ${q.from} to ${q.to} ${q.tz}`;
  return inside;
}

/* parseHubOutageConfig(chillacksCfg, fallbackTz): optional hub outage pager settings under chillacks.outage.
 * Rejects unknown keys and bad values at startup so a typo never silences an outage alert. */
function parseHubOutageConfig(chillacksCfg, fallbackTz) {
  if (!chillacksCfg || typeof chillacksCfg !== 'object' || Array.isArray(chillacksCfg)) return null;
  const raw = chillacksCfg.outage;
  if (raw === undefined || raw === null) return null;
  const bad = (why) => new Error('chillacks.outage: ' + why);
  if (typeof raw !== 'object' || Array.isArray(raw)) throw bad('must be an object');
  const allowed = new Set(['afterMinutes', 'hubName', 'meeting', 'lead', 'notifyBack', 'message', 'tz']);
  const extra = Object.keys(raw).filter((k) => !allowed.has(k));
  if (extra.length) throw bad(`unknown setting "${extra[0]}"`);
  let afterMinutes = 60;
  if (raw.afterMinutes !== undefined && raw.afterMinutes !== null) {
    if (typeof raw.afterMinutes !== 'number' || !Number.isFinite(raw.afterMinutes) || raw.afterMinutes <= 0) {
      throw bad('afterMinutes must be a positive number');
    }
    afterMinutes = raw.afterMinutes;
  }
  const cleanStr = (val, field, max = 120) => {
    if (val === undefined || val === null) return null;
    if (typeof val !== 'string' || !val.isWellFormed() || /[\u0000-\u001f\u007f]/.test(val)) {
      throw bad(`${field} must be a single-line string without control characters`);
    }
    const trimmed = val.trim();
    if (!trimmed || trimmed.length > max) throw bad(`${field} must be 1 to ${max} characters`);
    return trimmed;
  };
  const hubName = cleanStr(raw.hubName, 'hubName', 60);
  const meeting = cleanStr(raw.meeting, 'meeting', 60);
  const lead = cleanStr(raw.lead, 'lead', 60);
  const message = cleanStr(raw.message, 'message', 300);
  let notifyBack = null;
  if (raw.notifyBack !== undefined && raw.notifyBack !== null) {
    if (!Array.isArray(raw.notifyBack)) throw bad('notifyBack must be an array of seat names');
    const seen = new Set();
    notifyBack = [];
    for (const item of raw.notifyBack) {
      const s = cleanStr(item, 'notifyBack entry', 60);
      if (!s || /\s/.test(s)) throw bad('notifyBack entries must be non-empty seat names');
      if (!seen.has(s)) { seen.add(s); notifyBack.push(s); }
    }
  }
  const tz = cleanStr(raw.tz, 'tz', 60) || fallbackTz || 'UTC';
  let timeFmt;
  try {
    timeFmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short',
    });
  } catch {
    throw bad(`tz "${tz}" is not a time zone this machine knows`);
  }
  return { afterMs: afterMinutes * MIN, hubName, meeting, lead, notifyBack, message, tz, timeFmt };
}

/* parseBackupAlertSeats(cfg): optional two-seat routing map for backup/drill/missing-file alerts.
 * Each entry maps a copy name (or "backup", "files", "_default") to two distinct seat names. */
function parseBackupAlertSeats(cfg) {
  if (!cfg || typeof cfg !== 'object') return null;
  const nearMiss = Object.keys(cfg).find((k) => k !== 'backupAlertSeats' && /^backup[_-]?alert[_-]?seats?$/i.test(k));
  if (nearMiss) throw new Error(`backupAlertSeats: the config has "${nearMiss}", which the board would ignore; the setting is spelled backupAlertSeats`);
  const raw = cfg.backupAlertSeats;
  if (raw === undefined || raw === null) return null;
  const bad = (why) => new Error('backupAlertSeats: ' + why);
  if (typeof raw !== 'object' || Array.isArray(raw)) throw bad('must be an object mapping copy keys to [seat1, seat2]');
  const out = new Map();
  for (const [key, val] of Object.entries(raw)) {
    if (!key || /[\u0000-\u001f\u007f]/.test(key) || key.length > 64) throw bad(`bad key "${String(key).slice(0, 40)}"`);
    if (!Array.isArray(val) || val.length !== 2) throw bad(`"${key}" must name two distinct seat names`);
    const cleaned = val.map((s) => (typeof s === 'string' && s.isWellFormed() && !/[\u0000-\u001f\u007f\s]/.test(s) ? s.trim() : ''));
    if (!cleaned[0] || !cleaned[1] || cleaned[0] === cleaned[1]) throw bad(`"${key}" must name two distinct seat names`);
    out.set(key, cleaned);
  }
  return out;
}

export function makeApp(cfg = {}, deps = {}) {
  // where each ticket stands, in one line, kept until the ticket's next event (the home page asks on every draw)
  const lastLines = new Map();
  const now = deps.now || (() => Date.now());
  const startedAt = now();
  const log = deps.log || (() => {});
  // a near miss in the name ("quiteHours") would be ignored and the nights would be loud, so it stops the board too
  const nearMiss = Object.keys(cfg).find((k) => k !== 'quietHours' && /qui(et|te).?hour/i.test(k));
  if (nearMiss) throw new Error('quietHours: the config has "' + nearMiss + '", which the board would ignore; the setting is spelled quietHours');
  const nearGpu = Object.keys(cfg).find((k) => k !== 'gpus' && k !== 'gpusFile' && /^gpus?([_-]?file)?$/i.test(k));
  if (nearGpu) throw new Error('gpus: the config has "' + nearGpu + '", which the board would ignore; use "gpus" or "gpusFile"');
  const nearClaudeAuth = Object.keys(cfg).find((k) => k !== 'claudeAuth' && /^claude[_-]?auth$/i.test(k));
  if (nearClaudeAuth) throw new Error('claudeAuth: the config has "' + nearClaudeAuth + '", which the board would ignore; the setting is spelled claudeAuth');
  const claudeAuthCfg = parseClaudeAuthConfig(cfg);
  const libertyCfg = parseLibertyConfig(cfg);
  const watchersCfg = parseWatchersConfig(cfg);
  const reportsCfg = parseReportsConfig(cfg);
  const sharedProjects = parseSharedProjects(cfg);
  const checkInOnly = new Set([...watchersCfg.entries.values()].filter((e) => e.only).map((e) => e.token));
  if (cfg.gpus !== undefined && cfg.gpus !== null && cfg.gpusFile !== undefined && cfg.gpusFile !== null) {
    throw new Error('gpus: set either "gpus" or "gpusFile" in config, not both');
  }
  const gpus = (() => {
    if (cfg.gpusFile !== undefined && cfg.gpusFile !== null) {
      if (typeof cfg.gpusFile !== 'string' || !cfg.gpusFile.trim()) throw new Error('gpusFile: must be a file path');
      const parsed = JSON.parse(readFileSync(cfg.gpusFile, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? parsed.gpus : null;
      return normalizeGpus(list);
    }
    return normalizeGpus(cfg.gpus);
  })();
  const quietHours = quietWindow(cfg.quietHours);
  const pagesQuiet = (at = now()) => !!quietHours && quietHours(at);
  if (quietHours) log('pages keep quiet ' + quietHours.text + ': nothing goes to the phone inside it, and what is owed goes out when it ends');
  // local wall clock for "Not now" presets (tonight, tomorrow, next week, after a date)
  const deferTz = typeof cfg.tz === 'string' && cfg.tz.trim()
    ? cfg.tz.trim()
    : (cfg.quietHours && typeof cfg.quietHours.tz === 'string' && cfg.quietHours.tz.trim())
      || (libertyCfg && typeof libertyCfg.tz === 'string' && libertyCfg.tz.trim())
      || 'UTC';
  let deferClock;
  try {
    deferClock = new Intl.DateTimeFormat('en-GB', {
      timeZone: deferTz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
  } catch {
    throw new Error('tz "' + deferTz + '" is not a time zone this machine knows');
  }
  const localParts = (at) => {
    const p = {};
    for (const part of deferClock.formatToParts(new Date(at))) if (part.type !== 'literal') p[part.type] = Number(part.value);
    return { y: p.year, m: p.month, d: p.day, hh: p.hour === 24 ? 0 : p.hour, mm: p.minute, ss: p.second };
  };
  const addCalendarDays = (y, m, d, delta) => {
    const dt = new Date(Date.UTC(y, m - 1, d + delta));
    return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
  };
  const localWallMs = (y, m, d, hh, mm) => {
    const target = Date.UTC(y, m - 1, d, hh, mm, 0, 0);
    let guess = target;
    for (let i = 0; i < 3; i++) {
      const p = localParts(guess);
      const got = Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss, 0);
      const diff = got - target;
      if (diff === 0) break;
      guess -= diff;
    }
    return guess;
  };
  const weekClock = (at = now()) => {
    const p = localParts(at);
    const dow = new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay();
    const daysSinceMon = (dow + 6) % 7;
    const mon = addCalendarDays(p.y, p.m, p.d, -daysSinceMon);
    return { weekStart: localWallMs(mon.y, mon.m, mon.d, 0, 0), isMonday: dow === 1 };
  };
  const resolveDefer = (body, at) => {
    if (body.clear !== undefined && typeof body.clear !== 'boolean') {
      return { ok: false, message: 'clear must be true or false' };
    }
    const hasPreset = body.preset !== undefined && body.preset !== null && body.preset !== '';
    const hasDate = body.date !== undefined && body.date !== null && body.date !== '';
    const hasUntil = body.until !== undefined && body.until !== null;
    const hasWhen = body.when !== undefined && body.when !== null && body.when !== '';
    if (body.clear === true) {
      if (hasPreset || hasDate || hasUntil || hasWhen || (body.label !== undefined && body.label !== null && body.label !== '')) {
        return { ok: false, message: 'clear cannot be combined with a time or words' };
      }
      return { ok: true, fields: { clear: true } };
    }
    const count = [hasPreset, hasDate, hasUntil, hasWhen].filter(Boolean).length;
    if (count > 1) return { ok: false, message: 'pick one of: preset, date, until, or when' };
    if (hasPreset) {
      const p = typeof body.preset === 'string' ? body.preset.trim().toLowerCase() : '';
      const cur = localParts(at);
      if (p === 'tonight') {
        const mins = cur.hh * 60 + cur.mm;
        let until; let label;
        if (mins < 18 * 60 + 30) {
          until = localWallMs(cur.y, cur.m, cur.d, 19, 0);
          label = 'tonight';
        } else if (mins < 20 * 60 + 30) {
          until = localWallMs(cur.y, cur.m, cur.d, 21, 0);
          label = 'later tonight';
        } else {
          const next = addCalendarDays(cur.y, cur.m, cur.d, 1);
          until = localWallMs(next.y, next.m, next.d, 8, 0);
          label = 'tomorrow morning';
        }
        return { ok: true, fields: { until, label } };
      }
      if (p === 'tomorrow') {
        if (cur.hh < 4) {
          return { ok: true, fields: { until: localWallMs(cur.y, cur.m, cur.d, 8, 0), label: 'this morning' } };
        }
        const next = addCalendarDays(cur.y, cur.m, cur.d, 1);
        return { ok: true, fields: { until: localWallMs(next.y, next.m, next.d, 8, 0), label: 'tomorrow' } };
      }
      if (p === 'next_week' || p === 'next week') {
        const next = addCalendarDays(cur.y, cur.m, cur.d, 7);
        return { ok: true, fields: { until: localWallMs(next.y, next.m, next.d, 8, 0), label: 'next week' } };
      }
      return { ok: false, message: 'preset must be tonight, tomorrow, or next_week' };
    }
    if (hasDate) {
      if (!isRealCalendarDate(body.date)) return { ok: false, message: 'date must be a real calendar date like 2026-12-31' };
      const [y, m, d] = body.date.split('-').map(Number);
      const next = addCalendarDays(y, m, d, 1);
      const until = localWallMs(next.y, next.m, next.d, 8, 0);
      if (until <= at) return { ok: false, message: 'pick a date that has not already passed' };
      return { ok: true, fields: { until, label: 'after ' + body.date } };
    }
    const fields = {};
    if (hasUntil) fields.until = body.until;
    if (hasWhen) fields.when = body.when;
    if (body.label !== undefined && body.label !== null) fields.label = body.label;
    return { ok: true, fields };
  };
  const store = openStore(cfg.db || ':memory:', { filesDir: cfg.filesDir, leaseMs: num(cfg.leaseMinutes, 60) * MIN, triageMs: num(cfg.triageHours, 4) * HOUR, leadTriageMs: num(cfg.leadTriageHours, 1) * HOUR });
  const S = store.S;
  if (reportsCfg.project || reportsCfg.reviewers) {
    const missing = [];
    if (reportsCfg.project && !S.projects.has(reportsCfg.project)) {
      missing.push(`project "${reportsCfg.project}"`);
    }
    if (reportsCfg.reviewers) {
      const knownSeats = new Set(store.tokens.list().filter((r) => r.role === 'seat' || r.role === 'foreman').map((r) => r.name));
      for (const t of S.tickets.values()) {
        if (t && t.lastCheck && t.lastCheck.pass && t.lastCheck.by) knownSeats.add(t.lastCheck.by);
      }
      const unknownSeats = reportsCfg.reviewers.filter((s) => !knownSeats.has(s));
      if (unknownSeats.length) {
        missing.push((unknownSeats.length === 1 ? 'seat ' : 'seats ') + unknownSeats.map((s) => `"${s}"`).join(', '));
      }
    }
    if (missing.length) {
      log(`reports: warning: config names ${missing.join(' and ')} not known to the board; reports matching only those will not appear`);
    }
  }
  const ntfy = makeNtfy(cfg.ntfy, deps);
  const dm = makeChillacks(cfg.chillacks, deps);
  const hubOutageCfg = parseHubOutageConfig(cfg.chillacks, deferTz);
  const waitAlarmCfg = parseWaitAlarmConfig(cfg, deferTz);
  const backupAlertSeats = parseBackupAlertSeats(cfg);
  const verify = makeVerifier(cfg.forge, deps);
  const wakeGap = num(cfg.wakeGapMinutes, 3) * MIN;
  // a wake waits until its seat's burst has been quiet this long (or the gap has passed), so five events are one wake
  const wakeSettle = (typeof cfg.wakeSettleSeconds === 'number' && cfg.wakeSettleSeconds >= 0 ? cfg.wakeSettleSeconds : 45) * 1000;
  // paced room-wide wake limits (E276): at most wakeRoomCap seat DMs per wakeRoomWindowMs across the room
  const wakeRoomCap = Math.max(1, Math.floor(num(cfg.wakeRoomPerMinute, 6)));
  const wakeRoomWindowMs = num(cfg.wakeRoomWindowSeconds, 60) * 1000;
  const wakeMaxItems = Math.max(1, Math.floor(num(cfg.wakeMaxItemsPerDm, 10)));
  const boxCheckMaxAgeMs = num(cfg.boxCheckMaxAgeMinutes, 10) * MIN;
  const holdOverrunForemanMs = num(cfg.holdOverrunForemanMinutes, 15) * MIN;
  const pageGap = num(cfg.pageGapMinutes, 5) * MIN;
  const projectOrder = Array.isArray(cfg.projects) ? cfg.projects.map(String) : [];
  const showAtOnce = num(cfg.asksAtOnce, 3);
  const repos = cfg.forge && Array.isArray(cfg.forge.repos) ? cfg.forge.repos : null;
  /* the forge's web address, where a commit or a pull request named on a ticket with a repo links (T247): forge.web when
   * it is set; else GitHub's, when the forge set is GitHub's own API (the one the checks speak by default, and the one a
   * check's commit already links to); else none, and they stay text. A web address that is not one stops the board at
   * start, so a typo cannot put a bad link on his page */
  const forgeWeb = (() => {
    const f = cfg.forge;
    if (!f || typeof f !== 'object' || Array.isArray(f)) return null;
    if (f.web !== undefined && f.web !== null) {
      if (typeof f.web !== 'string' || !/^https?:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[A-Za-z0-9._~\/-]*)?$/.test(f.web)) throw new Error('forge.web is the forge\'s web address, like "https://github.com"');
      return f.web.replace(/\/+$/, '');
    }
    return (typeof f.api === 'string' && f.api ? f.api : 'https://api.github.com').replace(/\/+$/, '') === 'https://api.github.com' ? 'https://github.com' : null;
  })();
  const lastWake = new Map();
  let roomWakeTimes = []; // timestamps of room-wide DM sends within wakeRoomWindowMs (E276)
  let quietNow = false; // set for the length of one api() call whose body said quiet: true
  const listeners = new Set(); // told after every write, so an open page can show it
  const notifyListeners = () => {
    for (const fn of listeners) { try { fn(); } catch (err) { log('a listener failed: ' + err.message); } }
  };
  const wakeFails = new Map(); // seat -> consecutive HTTP 400 (refused seat name) failures
  const hubFailedSeats = new Set(); // seats whose lastWake was stamped by a hub-level outage failure
  const loadHubOutage = () => {
    const empty = { downSince: null, pagedAt: null, lastErrorAt: null, lastError: null, lastStatus: null };
    try {
      const raw = JSON.parse(store.meta.get('hub_outage') || 'null');
      if (!raw || typeof raw !== 'object') return empty;
      return {
        downSince: Number.isFinite(raw.downSince) ? raw.downSince : null,
        pagedAt: Number.isFinite(raw.pagedAt) ? raw.pagedAt : null,
        lastErrorAt: Number.isFinite(raw.lastErrorAt) ? raw.lastErrorAt : null,
        lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
        lastStatus: Number.isInteger(raw.lastStatus) ? raw.lastStatus : null,
      };
    } catch { return empty; }
  };
  let hubOutage = loadHubOutage();
  const saveHubOutage = () => store.meta.set('hub_outage', JSON.stringify(hubOutage));
  const formatOutageTime = (ms) => (hubOutageCfg ? hubOutageCfg.timeFmt.format(new Date(ms)) : new Date(ms).toISOString().slice(11, 16) + 'Z');
  const isAuthRefusal = (status) => status === 401 || status === 403;
  const isPerSendRefusal = (err) => !!(err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500
    && err.status !== 401 && err.status !== 403 && err.status !== 408 && err.status !== 429);
  const formatOutagePage = (downSince, lastStatus) => {
    const since = formatOutageTime(downSince);
    const where = hubOutageCfg && hubOutageCfg.hubName ? `the hub on ${hubOutageCfg.hubName}` : 'the message hub';
    if (isAuthRefusal(lastStatus)) {
      const parts = [`${where} is refusing the board's token (HTTP ${lastStatus}) since ${since}`];
      if (hubOutageCfg && hubOutageCfg.meeting) parts.push(`the seats meet on ${hubOutageCfg.meeting}`);
      if (hubOutageCfg && hubOutageCfg.lead) parts.push(`${hubOutageCfg.lead} leads`);
      return { title: 'Message hub refusing the board', message: parts.join(', ') };
    }
    if (hubOutageCfg && hubOutageCfg.message) {
      return { title: 'Message hub unreachable', message: hubOutageCfg.message.replace(/\{since\}/g, since) };
    }
    const parts = [`${where} is gone since ${since}`];
    if (hubOutageCfg && hubOutageCfg.meeting) parts.push(`the seats meet on ${hubOutageCfg.meeting}`);
    if (hubOutageCfg && hubOutageCfg.lead) parts.push(`${hubOutageCfg.lead} leads`);
    return { title: 'Message hub unreachable', message: parts.join(', ') };
  };
  const formatOutageBack = (downSince, at, lastStatus) => {
    const since = formatOutageTime(downSince);
    const mins = Math.max(1, Math.round((at - downSince) / MIN));
    const where = hubOutageCfg && hubOutageCfg.hubName ? `the hub on ${hubOutageCfg.hubName}` : 'the message hub';
    if (isAuthRefusal(lastStatus)) {
      return `${where} is accepting the board again (was refusing it since ${since}, ${mins} min).`;
    }
    return `${where} is back (was gone since ${since}, ${mins} min).`;
  };
  const recordHubUp = (at) => {
    if (hubOutage.downSince === null) return null;
    const downSince = hubOutage.downSince;
    const lastStatus = hubOutage.lastStatus;
    const confirmedSpan = hubOutage.lastErrorAt !== null ? hubOutage.lastErrorAt - downSince : 0;
    const wasLong = !!hubOutageCfg && (hubOutage.pagedAt !== null || confirmedSpan >= hubOutageCfg.afterMs);
    hubOutage = { downSince: null, pagedAt: null, lastErrorAt: null, lastError: null, lastStatus: null };
    saveHubOutage();
    for (const seat of hubFailedSeats) lastWake.delete(seat);
    hubFailedSeats.clear();
    return wasLong ? { downSince, lastStatus } : null;
  };
  const recordHubDown = (at, err) => {
    if (hubOutage.downSince === null) {
      hubOutage.downSince = at;
      hubOutage.pagedAt = null;
    }
    hubOutage.lastErrorAt = at;
    hubOutage.lastError = String((err && err.message) || 'unreachable').slice(0, 160);
    hubOutage.lastStatus = err && Number.isInteger(err.status) ? err.status : null;
    saveHubOutage();
  };
  // a watcher's news for a seat (`tell`) stays owed until the room hands it over. Each try is kept by the room for good,
  // so a seat that is away is tried again only this often, or as soon as another wake has reached it
  const WATCHER_RETRY = 30 * MIN;
  const watcherRetryAt = new Map(); // seat -> when its watcher news may be sent again
  const watcherWaits = (i, at) => i.kind === 'watcher' && at < (watcherRetryAt.get(i.seat) || 0);
  if (!dm && [...watchersCfg.entries.values()].some((e) => e.tell)) log('watchers: "tell" is set but the board has no room to send through; that news waits in the seat\'s inbox');
  // how long a seat has to act on a wake before the router hears (0 turns it off), and which wakes expect an act
  const unansweredMs = cfg.unansweredMinutes === 0 ? 0 : num(cfg.unansweredMinutes, 30) * MIN;
  const ACT_KINDS = new Set(['assigned', 'review', 'said', 'decided', 'check_failed', 'triage', 'answered', 'unblocked', 'reopened']);
  const expectsAct = (kind) => ACT_KINDS.has(kind) || String(kind).startsWith('file:');
  const FORGE_UNAUTH_CAP = 20;
  const FORGE_UNSEEN_WAIT = DAY;
  const FORGE_MAX_WAIT = 15 * MIN;
  // Persisted forge rate-limit and unseen-repo guard (T506): survives restarts so a deploy never re-hammers GitHub.
  const loadForgeGuard = () => {
    const empty = { tokenHash: verify.tokenFingerprint(), rateLimitedUntil: 0, recent: [], repos: {}, tickets: {} };
    try {
      const raw = JSON.parse(store.meta.get('forge_guard') || 'null');
      if (!raw || typeof raw !== 'object') return empty;
      return {
        tokenHash: typeof raw.tokenHash === 'string' ? raw.tokenHash : '',
        rateLimitedUntil: Number.isFinite(raw.rateLimitedUntil) ? raw.rateLimitedUntil : 0,
        recent: Array.isArray(raw.recent) ? raw.recent.filter((x) => Number.isFinite(x)) : [],
        repos: raw.repos && typeof raw.repos === 'object' && !Array.isArray(raw.repos) ? raw.repos : {},
        tickets: raw.tickets && typeof raw.tickets === 'object' && !Array.isArray(raw.tickets) ? raw.tickets : {},
      };
    } catch { return empty; }
  };
  let forgeGuard = loadForgeGuard();
  const saveForgeGuard = () => store.meta.set('forge_guard', JSON.stringify(forgeGuard));
  const bumpForgeMark = () => {
    store.meta.set('forge_n', String(Number(store.meta.get('forge_n') || 0) + 1));
    for (const fn of listeners) { try { fn(); } catch (err) { log('a listener failed: ' + err.message); } }
  };
  const syncForgeToken = (at = now()) => {
    const fp = verify.tokenFingerprint();
    if (fp === forgeGuard.tokenHash) return false;
    const hadNotice = Object.values(forgeGuard.repos).some((r) => r && r.status === 'unseen') || forgeGuard.rateLimitedUntil > at;
    forgeGuard.tokenHash = fp;
    forgeGuard.repos = {};
    forgeGuard.rateLimitedUntil = 0;
    forgeGuard.tickets = {};
    saveForgeGuard();
    if (hadNotice) bumpForgeMark();
    return true;
  };
  const clearExpiredRateLimit = (at = now()) => {
    if (forgeGuard.rateLimitedUntil > 0 && at >= forgeGuard.rateLimitedUntil) {
      forgeGuard.rateLimitedUntil = 0;
      saveForgeGuard();
      bumpForgeMark();
    }
  };
  syncForgeToken(now());
  clearExpiredRateLimit(now());
  const forgeCheckProblem = (t, at = now()) => {
    if (!t || t.state !== 'claimed_done' || !t.check || (t.check.kind !== 'commit' && t.check.kind !== 'ci') || !t.check.repo) return null;
    const rs = forgeGuard.repos[t.check.repo.toLowerCase()];
    if (rs && rs.status === 'unseen') return "the board can't see this repo";
    if (forgeGuard.rateLimitedUntil > at) return 'GitHub rate limit reached; waiting for reset';
    return null;
  };
  const urgentTold = new Set(); // one page per problem per day
  // problems he has not been told yet. Kept in the record's meta, like the page that is owed, so one that is
  // raised in his quiet hours is still told in the morning if the board restarts in between
  let urgent = (() => { try { const v = JSON.parse(store.meta.get('urgent_owed') || '[]'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; } catch { return []; } })();
  const keepUrgent = () => store.meta.set('urgent_owed', JSON.stringify(urgent));
  let lastPage; let lastUrgent;
  let ticking = false;

  const foremen = () => store.tokens.names('foreman');
  /* Which ticket holds each ask. Asks are numbered across the whole board (A1, A2, ...), so a note may name one
   * that sits on another ticket; a page turns "A21" or "T47" into a link only when there is such a thing. */
  const askAt = new Map();
  for (const e of store.allEvents()) if (e.kind === 'request_approval' && e.approval) askAt.set(e.approval.id, e.ticket);
  // an E links only when it names an epic (T243): the E of any other ticket is just text
  const refHref = (id) => (id[0] === 'T' ? (S.tickets.has(id) ? '/t/' + id : null) : id[0] === 'E' ? (S.tickets.get('T' + id.slice(1))?.epic === true ? '/t/T' + id.slice(1) : null) : askAt.has(id) ? `/t/${askAt.get(id)}#${id}` : null);
  /* who hears of an idle ticket, in order: its worker, its project's lead, the router. A name is in it once. */
  const idleChain = (t) => {
    const lead = leadOf(S, t.project);
    const rest = foremen().filter((f) => f !== t.worker && f !== lead);
    return [t.worker ? [t.worker] : null, lead && lead !== t.worker ? [lead] : null, rest.length ? rest : null].filter(Boolean);
  };
  const council = typeof cfg.councilProject === 'string' && cfg.councilProject ? cfg.councilProject : null;
  const maxHoldMs = Math.min(Math.max(num(cfg.maxHoldHours, 12), 1), 72) * HOUR;
  // how large one attached file may be, and how much all of them together may take on the disk
  const maxFileBytes = Math.round(Math.min(Math.max(num(cfg.maxFileMb, 512), 1), 16384) * 1024 * 1024);
  const maxFilesBytes = Math.round(Math.max(num(cfg.maxFilesGb, 20), 0.001) * 1024 * 1024 * 1024);
  const asksOnTicket = (id) => store.eventsOf(id).filter((e) => e.kind === 'request_approval' && e.approval).map((e) => e.approval.id);
  const askerOf = (ticketId, askId) => {
    const ev = store.eventsOf(ticketId).find((e) => e.kind === 'request_approval' && e.approval && e.approval.id === askId);
    return ev ? ev.by : null;
  };
  const makeSharedRef = () => {
    const used = new Set();
    for (const tk of S.tickets.values()) if (tk && tk.shared_ref) used.add(tk.shared_ref);
    return generateSharedRef(used);
  };
  const ctx = () => ({ hasForeman: foremen().length > 0, repos, council, maxHoldMs, maxFileBytes, humans: store.human.names(), asksOnTicket, gpus, sharedProjects, makeSharedRef });
  const rank = (t) => { const i = projectOrder.indexOf(t.project || ''); return i < 0 ? projectOrder.length : i; };
  /* what waits on the human, as items {t, a}: each ask that reached him (a; T245: one card per ask, not one per ticket,
   * so a ticket with two asks with him is two cards), and each done ticket whose check is his (a null); his projects
   * first, oldest first within a project. Things to see come after things to decide */
  const fyi = (x) => (!x.a && x.t.state === 'claimed_done' && x.t.check && x.t.check.mode === 'ack' ? 1 : 0);
  const hisCheck = (t) => t.state === 'claimed_done' && !!t.check && t.check.kind === 'human';
  /* the open asks for which pick(a) holds, ticket by ticket in the board's order, as items */
  const asksWhere = (pick, checks = false) => {
    const out = [];
    for (const t of S.tickets.values()) {
      if (WAITING.has(t.state)) { for (const a of asksOf(t)) if (pick(a)) out.push({ t, a }); }
      else if (checks && hisCheck(t)) out.push({ t, a: null });
    }
    return out;
  };
  // a block whose reason says it waits on him (his name, or "his word", "his go", "his read" and the like): his page
  // lists it, and the seat is told to make it an ask or a to-do so it reaches his short list (Michael, 2026-12-02:
  // "there seems to be issues blocked on me but are not on my short list")
  // phrases, not his bare name: "Michael emailed ESA" or "the changes Michael agreed" wait on someone else, and
  // "Nothing here waits on you" waits on no one (checked against the 24 blocked tickets on 2026-12-02: 13 flagged, all his)
  const namesHim = (reason) => {
    const s = String(reason || '');
    const N = store.human.names().filter(Boolean).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') || 'the human';
    const pats = [`\\b(waits?|waiting) (on|for) (${N}|him|you)\\b`, `\\b(parked|held|waits?) on (${N}'s|his)\\b`,
      `\\b(${N}'s|his) (go|word|read|reads|answer|answers|call|decision|pick|yes)\\b`, `\\bwith (${N}|him) to (read|decide|answer)\\b`,
      '\\buntil he (picks|says|decides|reads)\\b', `\\bon (${N}|him) (putting|picking|to)\\b`, `\\bthen on (${N}'s|his)\\b`];
    return pats.some((p) => [...s.matchAll(new RegExp(p, 'gi'))].some((m) => !/\bnothing\b[^.]{0,20}$/i.test(s.slice(Math.max(0, m.index - 25), m.index))));
  };
  // what is his to do, not to decide: kept apart from the short list. Both lists sort by ready_for
  // (decision | phone | office | quiet | setup | [untagged to-do] | time), then newest first (T497), then project order.
  // An untagged ask counts as decision; an untagged to-do sorts after setup and before time (T435).
  // a card keeps its place when something is said on it: it is ordered by when it came to him, not by its last event
  const READY_RANK = { decision: 0, phone: 1, office: 2, quiet: 3, setup: 4, time: 6 };
  const readyRank = (x) => {
    if (!x.a) return READY_RANK.decision;
    if (x.a.ready_for && Object.hasOwn(READY_RANK, x.a.ready_for)) return READY_RANK[x.a.ready_for];
    return x.a.action ? 5 : READY_RANK.decision;
  };
  const returnedAtOf = (a, at) => {
    if (!a) return null;
    if (a.deferred && a.deferred.until !== null && at >= a.deferred.until) return a.deferred.until;
    if (Number.isFinite(a.returnedAt)) return a.returnedAt;
    return null;
  };
  const cameAt = (x, at = now()) => {
    if (x.a) return Math.max(x.a.stageAt, returnedAtOf(x.a, at) || 0);
    return x.t.doneNote ? x.t.doneNote.at : x.t.updated;
  };
  const byPlaceAt = (at) => (x, y) => readyRank(x) - readyRank(y) || cameAt(y, at) - cameAt(x, at) || rank(x.t) - rank(y.t);
  const todos = (at = now()) => asksWhere((a) => a.to === 'human' && a.action === true && !isDeferred(a, at)).sort(byPlaceAt(at));
  const waiting = (at = now()) => asksWhere((a) => a.to === 'human' && a.action !== true && !isDeferred(a, at), true).sort((x, y) => fyi(x) - fyi(y) || byPlaceAt(at)(x, y));
  const deferred = (at = now()) => asksWhere((a) => a.to === 'human' && isDeferred(a, at)).sort((x, y) => {
    const xu = x.a.deferred.until; const yu = y.a.deferred.until;
    if (xu !== null && yu !== null) return xu - yu || askNo(x) - askNo(y);
    if (xu !== null) return -1;
    if (yu !== null) return 1;
    return (y.a.deferred.at || 0) - (x.a.deferred.at || 0) || askNo(y) - askNo(x);
  });
  /* his page, top to bottom (T497): what reached him in the last day, questions and to-dos together, newest first;
   * then the other questions; then the other to-dos; then the to-dos that have waited longer than foldAfter, folded.
   * Each item is in exactly one group. The groups place things and nothing else: every count and every list of the
   * API still holds all of them */
  const foldAfter = num(cfg.foldTodosAfterDays, 14) * DAY;
  const askNo = (x) => (x.a ? Number(x.a.id.slice(1)) : 0);
  /* the one card on top of his page (T497): an ask or to-do already with him, put there by the foreman, by him, or by
   * a seat named in nextSeats (the one that is with him). One at a time, a new choice replaces the old. It is a
   * pointer and not an event: it decides nothing, pages nobody, and is gone once the ask is answered or taken back */
  const nextSeats = new Set(Array.isArray(cfg.nextSeats) ? cfg.nextSeats.filter((n) => typeof n === 'string' && n) : []);
  const mayNext = (actor) => actor.role === 'human' || actor.role === 'foreman' || (actor.role === 'seat' && nextSeats.has(actor.name));
  const nextChoice = (at = now()) => {
    let c = null; try { c = JSON.parse(store.meta.get('next_up') || 'null'); } catch { /* none */ }
    const item = c && [...waiting(at), ...todos(at)].find((x) => x.a && x.a.id === c.approval);
    return item ? { item, approval: c.approval, by: c.by, at: c.at } : null;
  };
  const setNext = (actor, approval) => {
    store.meta.set('next_up', approval === null ? 'null' : JSON.stringify({ approval, by: actor.name, at: now() }));
    store.meta.set('next_n', String(Number(store.meta.get('next_n') || 0) + 1));
    for (const fn of listeners) { try { fn(); } catch (err) { log('a listener failed: ' + err.message); } }
  };
  // strictly monotonic mark an open page compares to know it is behind (never goes down)
  const pageMark = () => {
    clearExpiredRateLimit(now());
    return store.eventCount() + Number(store.meta.get('next_n') || 0) + Number(store.meta.get('defer_n') || 0) + Number(store.meta.get('forge_n') || 0);
  };
  const hisPage = (at) => {
    const next = nextChoice(at); const rest = (x) => !next || !x.a || x.a.id !== next.approval;
    const w = waiting(at).filter(rest); const td = todos(at).filter(rest);
    const byPlace = byPlaceAt(at);
    const isNew = (x) => at - cameAt(x, at) < DAY;
    const isOld = (x) => at - cameAt(x, at) > foldAfter;
    return {
      next,
      fresh: [...w, ...td].filter(isNew).sort((x, y) => cameAt(y, at) - cameAt(x, at) || askNo(y) - askNo(x) || byPlace(x, y)),
      asks: w.filter((x) => !isNew(x)),
      todo: td.filter((x) => !isNew(x) && !isOld(x)),
      older: td.filter((x) => !isNew(x) && isOld(x)),
    };
  };
  const activeCards = (at = now(), opts = {}) => {
    const useAt = typeof at === 'number' ? at : now();
    const useOpts = (at && typeof at === 'object') ? at : (opts || {});
    const was = linkIx; linkIx = buildLinkIx();
    try {
      const next = nextChoice(useAt);
      const byPlace = byPlaceAt(useAt);
      const list = [...waiting(useAt), ...todos(useAt)].sort((x, y) => cameAt(y, useAt) - cameAt(x, useAt) || askNo(y) - askNo(x) || byPlace(x, y));
      const out = list.map((x) => {
        const isNext = !!(next && x.a && x.a.id === next.approval);
        return { ...card(x.t, x.a, useOpts), ...(isNext ? { isNext: true, chosenBy: next.by, chosenAt: next.at } : {}) };
      });
      return useOpts.forStation ? sanitizeForStation(out) : out;
    } finally { linkIx = was; }
  };
  const triaging = (stage) => asksWhere((a) => a.to === stage);
  // a lead's or the router's tickets to triage, each once, carrying the first ask at that stage as its approval
  const triageFor = (stage, keep = () => true) => {
    const seen = new Map();
    for (const { t, a } of triaging(stage)) if (keep(t) && !seen.has(t.id)) seen.set(t.id, { ...brief(t), approval: a });
    return [...seen.values()];
  };
  // a page that is owed survives a restart
  const pageWanted = () => store.meta.get('page_wanted') === '1';
  const wantPage = (v) => store.meta.set('page_wanted', v ? '1' : '0');

  /* a name the board has no seat for: nobody holds a seat's or the router's token under it. A ticket given to such
   * a worker or reviewer could never be claimed, passed or failed by it, and would sit until someone noticed. This
   * is asked here and not in the rules, because the rules replay old events and do not know who holds a token */
  const seatNames = () => store.tokens.list().filter((r) => !r.revoked && (r.role === 'seat' || r.role === 'foreman')).map((r) => r.name);
  const noSeat = (actor, req) => {
    if (!req || typeof req !== 'object') return null;
    const f = req.kind === 'set' && req.fields && typeof req.fields === 'object' && !Array.isArray(req.fields) ? req.fields : null;
    const tk = typeof req.ticket === 'string' ? S.tickets.get(req.ticket) : null;
    // a set that repeats the name a ticket already carries names nobody new, so it is not asked about
    const readers = (list) => (Array.isArray(list) ? list : []).map((n) => ['reader', n]);
    const effectReviewers = () => {
      if (req.kind === 'request_approval' && req.effects && typeof req.effects === 'object' && !Array.isArray(req.effects)) {
        return Object.values(req.effects)
          .filter((eff) => eff && typeof eff === 'object' && typeof eff.reviewer === 'string' && eff.reviewer)
          .map((eff) => ['reviewer', eff.reviewer]);
      }
      if (req.kind === 'decide_approval' && actor && actor.role === 'human' && req.ends !== true && tk) {
        const asks = Array.isArray(tk.asks) ? tk.asks : (tk.approval ? [tk.approval] : []);
        const a = asks.find((x) => x.id === req.approval);
        const eff = a && a.effects && typeof req.choice === 'string' && Object.hasOwn(a.effects, req.choice) ? a.effects[req.choice] : null;
        if (eff && typeof eff.reviewer === 'string' && eff.reviewer && tk.reviewer !== eff.reviewer) {
          return [['reviewer', eff.reviewer]];
        }
      }
      return [];
    };
    const named = (req.kind === 'open' ? [['worker', req.worker], ['reviewer', req.reviewer], ...readers(req.readers)]
      : f ? [['worker', f.worker], ['reviewer', f.reviewer], ...readers(f.readers)]
      : req.kind === 'reassign' ? [['worker', req.to]]
      : effectReviewers())
      .filter(([k, n]) => typeof n === 'string' && n && !(f && tk && (k === 'reader' ? (tk.readers || []).includes(n) : tk[k] === n)));
    if (!named.length) return null;
    // only those who may give a ticket to a seat are told a name is no seat; anyone else meets the rules' own
    // refusal, so the answer does not tell a seat which names exist
    const p = S.projects.get(tk ? tk.project : req.project);
    if (!(actor && (actor.role === 'human' || actor.role === 'foreman' || (p && p.lead === actor.name)))) return null;
    const names = seatNames();
    return named.find(([, n]) => !names.includes(n)) || null;
  };

  function act(actor, req, extraCtx = null) {
    const t = now();
    const lost = noSeat(actor, req);
    if (lost) {
      return { ok: false, code: 'no_seat', message: `the board has no seat named ${String(lost[1]).slice(0, 64)}, so it could never ${lost[0] === 'reviewer' ? 'pass or fail' : lost[0] === 'reader' ? 'write on' : 'claim'} this ticket; name a seat that holds a board token (GET /api/seats marks them holdsToken)` };
    }
    if (quietNow) {
      // a quiet write wakes no seat and pages nobody: for backfills and bulk moves, by those who steer
      const tk = req && typeof req.ticket === 'string' ? S.tickets.get(req.ticket) : null;
      const p = S.projects.get(tk ? tk.project : req && req.project);
      if (!(actor.role === 'human' || actor.role === 'foreman' || (actor.role === 'seat' && p && p.lead === actor.name))) {
        return { ok: false, code: 'role', message: 'only the human, the router or the project lead writes quietly; leave quiet out' };
      }
    }
    const baseCtx = quietNow ? { ...ctx(), quiet: true } : ctx();
    let mergedCtx = extraCtx ? { ...baseCtx, ...extraCtx } : baseCtx;
    if (req && req.kind === 'note' && actor && actor.role !== 'human' && typeof req.ticket === 'string') {
      const tk = S.tickets.get(req.ticket);
      if (tk && !OPEN.has(tk.state)) {
        const hasHumanReply = store.eventsOf(tk.id).some((ev) => ev.kind === 'note' && ev.role === 'human' && ev.reportReply === true);
        if (hasHumanReply) {
          const target = reportReplyTarget(tk.id);
          if (target && target.makers.length) mergedCtx = { ...mergedCtx, reportMakers: target.makers };
        }
      }
    }
    const r = store.submit(actor, req, t, mergedCtx);
    if (!r.ok) return r;
    // the event is the record and it is already down; a fault in telling people must not undo or hide it
    try {
      if (actor.role === 'seat' || actor.role === 'foreman') store.meta.set('last_seat_write', t);
      if (actor.role === 'human') store.meta.set('last_human_act', t);
      for (const e of r.events) {
        if (e.kind === 'heartbeat' && r.ticket) {
          const hit = lastLines.get(r.ticket.id);
          if (hit && hit.seq === r.ticket.seq - 1) hit.seq = r.ticket.seq;
        }
        // an ask taken back or put off from his page: if nothing that pages is left waiting, the page that was owed is not sent
        if (e.kind === 'request_approval' && e.approval) askAt.set(e.approval.id, e.ticket);
        if (e.kind === 'withdraw_approval' && e.to === 'human' && pageWanted() && !waiting(t).some((x) => !fyi(x))) wantPage(false);
        if (e.kind === 'defer_approval' && !e.clear) {
          if (pageWanted() && !waiting(t).some((x) => !fyi(x))) wantPage(false);
          let curNext = null; try { curNext = JSON.parse(store.meta.get('next_up') || 'null'); } catch { /* none */ }
          if (curNext && curNext.approval === e.approval) {
            store.meta.set('next_up', 'null');
            store.meta.set('next_n', String(Number(store.meta.get('next_n') || 0) + 1));
          }
        }
        if (e.quiet) continue;
        const wakeMakers = (e.kind === 'note' && e.role === 'human' && e.reportReply === true && r.ticket)
          ? (extraCtx && Array.isArray(extraCtx.reportWakeSeats) ? extraCtx.reportWakeSeats : (reportReplyTarget(r.ticket.id)?.wakeSeats || []))
          : null;
        for (const w of wakes(e, r.before, r.ticket, S, { foremen: foremen(), askerOf, reportMakers: wakeMakers })) {
          store.inbox.push(w.seat, w, t);
          if (w.ticket && (w.kind === 'assigned' || w.kind === 'unblocked' || w.kind === 'scheduled')) {
            const wt = S.tickets.get(w.ticket);
            if (wt && Number.isFinite(wt.notBefore) && t >= wt.notBefore) {
              store.meta.set('wake_at_told_' + wt.id, String(wt.notBefore));
            }
          }
        }
        if (wantsPage(e, r.ticket)) wantPage(true);
      }
    } catch (err) { log('wakes failed after ' + r.events.map((e) => e.kind).join(',') + ': ' + err.message); }
    for (const fn of listeners) { try { fn(); } catch (err) { log('a listener failed: ' + err.message); } }
    return r;
  }

  function queueUrgent(text) {
    if (!urgent.includes(text)) { urgent.push(text); keepUrgent(); }
  }

  /* Security alert whenever a passkey is added (T502 / T496): tries to page immediately via ntfy,
   * never carries credential IDs or secrets, and falls back to queueUrgent if sending fails. */
  async function notifyPasskeyAdded({ name, addedFrom }) {
    const label = String(name || 'unnamed').slice(0, 60);
    const from = String(addedFrom || 'browser').slice(0, 80);
    const msg = `Passkey "${label}" was added (from ${from}). Open Setup to review or remove it.`;
    if (!ntfy) return false;
    try {
      await ntfy({ title: 'New passkey added to muster', message: msg, priority: 4, tags: 'key,warning', click: cfg.publicUrl || '' });
      return true;
    } catch (err) {
      log('passkey alert page failed: ' + err.message);
      queueUrgent(`New passkey "${label}" added (from ${from})`);
      return false;
    }
  }

  async function notifyPasskeyRemoved({ name, removedFrom }) {
    const label = String(name || 'unnamed').slice(0, 60);
    const from = String(removedFrom || 'browser').slice(0, 80);
    const msg = `Passkey "${label}" was removed (from ${from}). Open Setup if you did not do this.`;
    if (!ntfy) return false;
    try {
      await ntfy({ title: 'Passkey removed from muster', message: msg, priority: 4, tags: 'key,warning', click: cfg.publicUrl || '' });
      return true;
    } catch (err) {
      log('passkey removal alert page failed: ' + err.message);
      queueUrgent(`Passkey "${label}" removed (from ${from})`);
      return false;
    }
  }

  /* a watcher went silent or came back: the seat its entry names, or the human's page when it names none */
  function watcherNews(entry, text) {
    if (entry.tell) store.inbox.push(entry.tell, { ticket: null, kind: 'watcher', text }, now());
    else queueUrgent(text);
  }

  const loadBackupAlerts = () => {
    try {
      const raw = JSON.parse(store.meta.get('backup_alerts') || '{}');
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch { return {}; }
  };
  let backupAlerts = loadBackupAlerts();
  const saveBackupAlerts = () => store.meta.set('backup_alerts', JSON.stringify(backupAlerts));
  const seatsForBackupKey = (key) => {
    if (!backupAlertSeats) return null;
    return backupAlertSeats.get(key) || backupAlertSeats.get('_default') || null;
  };
  const raiseBackupAlert = (key, kind, text, at = now(), { sweep = false } = {}) => {
    const seats = seatsForBackupKey(key);
    if (!seats) { problem(key, text); return; }
    const day = new Date(at).toISOString().slice(0, 10);
    const prev = backupAlerts[key];
    if (!prev) {
      const inboxIds = seats.map((seat) => store.inbox.push(seat, { ticket: null, kind: 'backup', text }, at));
      backupAlerts[key] = { kind, text, since: at, lastSeatDay: day, inboxIds, reachedAt: null, hubEscalatedAt: null, redEscalatedAt: null, sweep: Boolean(sweep) };
      saveBackupAlerts();
      return;
    }
    prev.text = text;
    if (!sweep) prev.sweep = false;
    if (prev.lastSeatDay !== day) {
      prev.lastSeatDay = day;
      prev.inboxIds = seats.map((seat) => store.inbox.push(seat, { ticket: null, kind: 'backup', text }, at));
    }
    saveBackupAlerts();
  };
  const healBackupAlert = (key, recoveryText, at = now()) => {
    if (!backupAlertSeats || !backupAlerts[key]) return;
    delete backupAlerts[key];
    saveBackupAlerts();
    const seats = seatsForBackupKey(key);
    if (seats && recoveryText) {
      for (const seat of seats) store.inbox.push(seat, { ticket: null, kind: 'backup', text: recoveryText }, at);
    }
  };
  function problem(key, text) {
    const k = key + ':' + new Date(now()).toISOString().slice(0, 10);
    if (!urgentTold.has(k)) { urgentTold.add(k); queueUrgent(text); }
  }

  /* blind reads (rules 10, T214): a sealed note stays sealed until the reads open. They open when every named reader
   * has marked a read and the reviewer has reported, or the ticket is closed, or 48 hours after the work was said done,
   * or when he opens them. Before that only its author and the human see its text; everyone sees that it is there. */
  const READS_WAIT = 48 * HOUR;
  // where this round began, by its place in the log: the ticket was opened blind, or a set made it blind from not blind
  const roundStart = (evs) => {
    let start = 0; let blind = false;
    evs.forEach((e, i) => {
      if (e.kind === 'open') { blind = !!(e.fields && e.fields.blind === true); if (blind) start = i; }
      else if (e.kind === 'set' && e.fields && 'blind' in e.fields) { const now = e.fields.blind === true; if (now && !blind) start = i; blind = now; }
    });
    return start;
  };
  // why the reads should open now, or null. Only this round counts, and a round with nothing sealed has nothing to open
  const opensNow = (t, evs, at = now()) => {
    const start = roundStart(evs);
    const round = evs.slice(start);
    if (!round.some((e) => e.sealed)) return null;
    if (CLOSED.has(t.state)) return 'closed';
    const readers = t.readers || [];
    if (!readers.length) return 'no readers left';
    const marked = (who) => round.some((e) => e.kind === 'note' && e.by === who && e.read === true);
    const reviewer = t.check && t.check.kind === 'review' && t.reviewer;
    if (readers.every(marked) && (!reviewer || marked(t.reviewer))) return 'all in';
    // 48 hours from this round's done, or from the round's start when the work was already done before it
    const done = round.find((e) => e.kind === 'done');
    const base = done ? done.at : evs.slice(0, start).some((e) => e.kind === 'done') ? evs[start].at : null;
    return base !== null && at - base >= READS_WAIT ? '48 hours after done' : null;
  };
  // open for good once the board writes reads_open (tick); until the tick runs, a condition that holds opens them already
  const readsOpen = (t, evs, at = now()) => t.blind !== true || !!t.readsOpened || !!opensNow(t, evs, at);
  // only this round's sealed notes stay sealed: what an earlier round showed is never sealed again
  const sealedFor = (actor, t, evs) => {
    if ((actor && actor.role === 'human') || readsOpen(t, evs)) return evs;
    const me = actor ? actor.name : null;
    const reader = !!me && (t.readers || []).includes(me);
    const start = roundStart(evs);
    // a reader's read: sealed from all but its author. Whatever the reviewer writes, its read too: from the readers only,
    // since the worker is not one of the reviewers kept apart and keeps the reviewer's word
    return evs.map((e, i) => {
      if (i >= start && e.sealed && e.by !== me && ((e.read === true && e.by !== t.reviewer) || reader)) {
        const { about: _a, ...rest } = e;
        return { ...rest, text: null };
      }
      return e;
    });
  };
  const eventsFor = (actor, t) => {
    const evs = sealedFor(actor, t, store.eventsOf(t.id));
    return actor && actor.isStation === true ? sanitizeForStation(evs) : evs;
  };
  const shown = (t, evs) => {
    if (readsOpen(t, evs)) return () => true;
    const hide = new Set(evs.slice(roundStart(evs)).filter((e) => e.sealed));
    return (e) => !hide.has(e);
  };
  /* a card on his page: the ticket whole, how much has happened on it, and what was said on it since it came
   * to him (the ask, or the worker saying it was done), so a follow-up and its reply are read where he decides */
  const talkOf = (t, a = null, opts = {}) => {
    const ev = store.eventsOf(t.id);
    let from = 0;
    // a card for one ask of several is talked on from that ask (T245)
    const came = (e) => (a ? e.kind === 'request_approval' && !!e.approval && e.approval.id === a.id : e.kind === 'request_approval' || e.kind === 'done');
    for (let i = ev.length - 1; i >= 0; i--) if (came(ev[i])) { from = i; break; }
    const ok = shown(t, ev); // a sealed read stays off the cards until the reads open; it is on the ticket's own page
    const items = ev.slice(from + 1).filter((e) => e.kind === 'note' && ok(e)).slice(-6).map((e) => ({ by: e.by, human: e.role === 'human', text: e.text, at: e.at, ...(e.about ? { about: e.about } : {}), ...(e.call ? { call: true } : {}) }));
    return opts && opts.forStation ? sanitizeForStation(items) : items;
  };
  // what waits on this ticket: open tickets that name it as a blocker, so his card shows what his answer frees
  /* the ask the work went on, for a card: the latest decided or answered since the ticket was last reopened, and not
   * overturned; null when none (T244, and the outside reader: an overturned decision, or one from before a reopen, is
   * not what the work stands on) */
  const onAskOf = (t, ev) => {
    for (let i = ev.length - 1; i >= 0; i--) {
      const e = ev[i];
      if (e.kind === 'reopen') return null;
      if (e.kind === 'decide_approval' || e.kind === 'answer') { const d = t.decisions.find((x) => x.approval === e.approval); if (d && !d.overturned) return e.approval; }
    }
    return null;
  };
  /* the links read from the other side, every ticket at once, in the board's order: who names each ticket as its parent,
   * its blocker, a relation or what it duplicates. Built once per page of cards (his page has a card per ask, so a pass
   * per card would cost his phone a pass over the board per card); outside a page, once per ticket read */
  let linkIx = null;
  const buildLinkIx = () => {
    const ix = new Map(); const order = new Map(); let n = 0;
    const at = (id) => { let x = ix.get(id); if (!x) ix.set(id, (x = { children: [], blocks: [], relatedBy: [], duplicatedBy: [] })); return x; };
    for (const u of S.tickets.values()) {
      order.set(u.id, n++);
      if (u.parent) at(u.parent).children.push(u);
      for (const b of u.blockedBy || []) at(b).blocks.push(u);
      for (const r of u.relates || []) at(r).relatedBy.push(u);
      if (u.duplicates) at(u.duplicates).duplicatedBy.push(u);
    }
    return { ix, order };
  };
  const linksFrom = () => linkIx || buildLinkIx();
  const NONE = { children: [], blocks: [], relatedBy: [], duplicatedBy: [] };
  const waitingOn = (t, L = linksFrom()) => (L.ix.get(t.id) || NONE).blocks.filter((u) => u.id !== t.id && OPEN.has(u.state)).map((u) => ({ id: u.id, title: u.title, state: u.state }));
  /* every ticket this one names or is named by, read both ways, for a card and a ticket's page (T243, T246): the one
   * above it and the ones under it; what it waits on and what waits on it (blocks is blockedBy read from the blocker);
   * what it relates to, either side having named the other; what it duplicates and what duplicates it */
  /* every ticket under this one at any depth, walked from the link index (never a board scan per child), stopped at
   * the board's ticket count even though state.mjs refuses parent cycles. under names the direct children that carry
   * deeper tickets under them, in board order, so the page can say what its count includes */
  const childrenAll = (t, L) => {
    const direct = (L.ix.get(t.id) || NONE).children.filter((u) => u.id !== t.id);
    const seen = new Set([t.id]);
    const limit = S.tickets.size;
    let total = 0; let closed = 0; let steps = 0;
    const under = [];
    for (const k of direct) {
      if (seen.has(k.id) || steps >= limit) continue;
      seen.add(k.id);
      const stack = [k];
      let deeper = false;
      while (stack.length && steps < limit) {
        const u = stack.pop();
        steps += 1;
        total += 1;
        if (CLOSED.has(u.state)) closed += 1;
        if (u.id !== k.id) deeper = true;
        for (const c of (L.ix.get(u.id) || NONE).children) {
          if (seen.has(c.id)) continue;
          seen.add(c.id);
          stack.push(c);
        }
      }
      if (deeper) under.push(epicName(k));
    }
    return { total, closed, under };
  };
  const linkOf = (u) => ({ id: u.id, name: epicName(u), title: u.title, state: u.state, worker: u.worker || null });
  const linksOf = (t, L = linksFrom()) => {
    const back = L.ix.get(t.id) || NONE;
    const other = (u) => u.id !== t.id;
    // a relation either side named, once, in the board's order
    const rel = new Map(back.relatedBy.filter(other).map((u) => [u.id, u]));
    for (const id of t.relates || []) { const u = S.tickets.get(id); if (u && u.id !== t.id) rel.set(u.id, u); }
    const relates = [...rel.values()].sort((a, b) => L.order.get(a.id) - L.order.get(b.id));
    const named = (id) => { const u = id ? S.tickets.get(id) : null; return u ? linkOf(u) : null; };
    return { children: back.children.filter(other).map(linkOf), childrenAll: childrenAll(t, L), blocks: back.blocks.filter(other).map(linkOf), relates: relates.map(linkOf),
      duplicatedBy: back.duplicatedBy.filter(other).map(linkOf),
      parentTicket: named(t.parent), duplicatesTicket: named(t.duplicates), blockedByTickets: (t.blockedBy || []).map(named).filter(Boolean) };
  };
  // whether preview links changed after this ask was sent (by event order, so same-ms updates still count)
  const previewChangedSinceAsk = (ev, a) => {
    if (!a || !a.id) return null;
    let askIdx = -1;
    for (let i = ev.length - 1; i >= 0; i--) {
      if (ev[i].kind === 'request_approval' && ev[i].approval && ev[i].approval.id === a.id) { askIdx = i; break; }
    }
    if (askIdx < 0) return null;
    let lastSet = null;
    for (let i = askIdx + 1; i < ev.length; i++) {
      const e = ev[i];
      if (e.kind === 'set' && e.fields && Object.hasOwn(e.fields, 'preview')) lastSet = e;
    }
    return lastSet ? { at: lastSet.at, by: lastSet.by } : null;
  };
  // a card for one ask of several carries that ask as its approval (T245)
  const card = (t, a = null, opts = {}) => {
    const L = linksFrom(); const ev = store.eventsOf(t.id);
    const previewChanged = a ? previewChangedSinceAsk(ev, a) : null;
    const attr = a ? askAttribution(t.id, a) : null;
    const enriched = a && attr ? { ...a, forSeat: attr.forSeat, recommendSeat: attr.recommendSeat, askedRecommend: attr.askedRecommend } : a;
    const out = { ...full(t), ...(enriched ? { approval: enriched, ask: enriched } : {}), ...(previewChanged ? { previewChanged } : {}), eventCount: ev.length, onAsk: onAskOf(t, ev), talk: talkOf(t, a, opts), waitingOnThis: waitingOn(t, L), ...linksOf(t, L) };
    return opts && opts.forStation ? sanitizeForStation(out) : out;
  };

  /* one wake as a page shows it: who the board told, about what, and when. sent is when the room took the
   * message (null while it waits its turn or the room is away); gaveUp is when the room refused the name five
   * times; acked is when the seat cleared its inbox past it. next is that seat's first act on the ticket after it
   * was told: being sent a wake is not acting on it, and a seat that is signed out still takes messages. A
   * heartbeat is not an act: a seat's keepalive renews every ticket it holds. room is whether this board has a
   * room to send through at all; old marks a line from before the board kept a give-up apart from a send */
  const gaveUpFrom = Number(store.meta.get('gave_up_from') || 0);
  /* A shared station sees that a seat was told, about which ticket and when, never the words: whatever a later feature
   * puts into the inbox stays off it by itself. */
  const wakeRow = (r, evs, forStation = false) => {
    const t = r.ticket ? S.tickets.get(r.ticket) : null;
    return { id: r.id, seat: r.seat, ticket: r.ticket || null, kind: r.kind, text: forStation ? '' : r.text, ...(forStation ? { hidden: true } : {}), at: r.at,
      sent: r.gave_up ? null : r.delivered || null, gaveUp: r.gave_up || null, acked: r.acked || null,
      room: !!dm, old: !r.gave_up && !!r.delivered && r.delivered <= gaveUpFrom, open: !!t && OPEN.has(t.state),
      routerTold: r.nudged > 0 ? r.nudged : null,
      next: evs ? (evs.find((e) => e.by === r.seat && e.at >= r.at && e.kind !== 'heartbeat')?.at ?? null) : null };
  };
  const toldOf = (id, { forStation = false } = {}) => { const evs = store.eventsOf(id); return store.inbox.ofTicket(id).map((r) => wakeRow(r, evs, forStation)); };

  /* --- views of the state ------------------------------------------------------------------------- */
  const brief = (t, at = now()) => ({ id: t.id, name: epicName(t), epic: t.epic === true, gate: t.gate === true, notBefore: Number.isFinite(t.notBefore) ? t.notBefore : null, waitingTime: isWaitingTime(t, at),
    seq: t.seq, title: t.title, project: t.project, lead: leadOf(S, t.project), state: t.state, owner: t.owner,
    worker: t.worker, reviewer: t.reviewer, check: t.check, blockedBy: t.blockedBy || [], waitsOn: openBlockers(S, t), deadBlockers: deadBlockers(S, t),
    stale: isStale(t, at), idle: isIdle(S, t, at), idleSince: isIdle(S, t, at) ? idleSince(S, t) : null, lease: t.lease ? { n: t.lease.n, holder: t.lease.holder, expires: t.lease.expires } : null,
    approval: t.approval, asks: asksOf(t), blocked: t.blocked || null, hold: t.hold || null, lastCheck: t.lastCheck, closedHow: t.closedHow, closedSelf: !!t.closedSelf, closedWhy: t.closedWhy || null,
    selfOpened: !!t.selfOpened, reopened: t.reopened || 0, updated: t.updated, opened: t.opened, fileCount: (t.files || []).length,
    // true when the ticket closed on its worker's word, or is open and will; one that waits for his tap is not
    onWord: t.state === 'checked_done' ? t.closedHow === 'none' : !['claimed_done', 'failed', 'canceled'].includes(t.state) && onWord(t, store.human.names()),
    ...((cp) => (cp ? { checkProblem: cp } : {}))(forgeCheckProblem(t, at)) });

  /* seats actively holding a non-stale claimed ticket right now: new-work wakes wait until they free up (E276) */
  const busySeatsAt = (at = now()) => {
    const busy = new Set();
    for (const t of S.tickets.values()) {
      if (t.worker && t.state === 'claimed' && !isStale(t, at)) busy.add(t.worker);
    }
    return busy;
  };
  /* A held work-start wake whose ticket closed, or a held day-idle nudge whose ticket is no longer in the same
   * idle silence (claimed, blocked, noted, given a worker, or otherwise touched at or after the item was queued; T284). */
  const obsoleteWake = (i, at) => {
    if (!WORK_START_KINDS.has(i.kind) || !i.ticket) return false;
    const tk = S.tickets.get(i.ticket);
    if (!tk) return false;
    if (CLOSED.has(tk.state)) return true;
    if (i.kind === 'idle') return !isIdle(S, tk, at) || idleSince(S, tk) >= i.at;
    return false;
  };
  /* the paced wake queue and its exact send order, visible on the board and at GET /api/wakes (E276) */
  const wakeQueue = (at = now()) => {
    const items = store.inbox.undelivered().filter((i) => !obsoleteWake(i, at) && !watcherWaits(i, at));
    const plan = planPacedWakes(items, {
      S, now: at, lastSent: lastWake, roomSent: roomWakeTimes, busySeats: busySeatsAt(at),
      projectOrder, gapMs: wakeGap, settleMs: wakeSettle, maxWaitMs: wakeGap,
      roomCap: wakeRoomCap, roomWindowMs: wakeRoomWindowMs, maxItemsPerDm: wakeMaxItems,
    });
    return {
      at, roomCap: plan.roomCap, roomUsed: plan.roomUsed, nextRoomSlotAt: plan.nextRoomSlotAt,
      perSeatGapMs: wakeGap, roomWindowMs: wakeRoomWindowMs,
      queued: plan.queue.map((q) => ({
        position: q.position, seat: q.seat, status: q.status, tier: q.tier, project: q.project, readyAt: q.readyAt,
        count: q.items.length,
        items: q.items.map((i) => ({ id: i.id, ticket: i.ticket || null, kind: i.kind, text: i.text, at: i.at })),
      })),
    };
  };
  /* one date across every seat that wrote it, and the dates near it that have days */
  const daysView = (date) => {
    const all = [...S.days.values()];
    const dates = [...new Set(all.map((d) => d.date))].sort().reverse();
    const d = typeof date === 'string' && dates.includes(date) ? date : dates[0] || null;
    return { at: now(), date: d, dates: dates.slice(0, 14), days: all.filter((x) => x.date === d).sort((a, b) => a.seat.localeCompare(b.seat)) };
  };
  /* validate a collector-posted box check reading (E276 Phase 1b): typed data only, never instructions */
  function checkBoxReading(body, actorName, at) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, message: 'body must be an object' };
    const resource = typeof body.resource === 'string' && body.resource.isWellFormed() ? body.resource.trim() : '';
    if (!resource || resource.length > 80) return { ok: false, message: 'resource is 1 to 80 characters' };
    if (hasControl(body.resource)) return { ok: false, message: 'resource must be a single line with no control characters' };
    const gpuCheck = checkGpuResource(resource, gpus);
    if (!gpuCheck.ok) return { ok: false, message: gpuCheck.message };
    if (typeof body.pass !== 'boolean') return { ok: false, message: 'pass must be true or false' };
    const summary = typeof body.summary === 'string' && body.summary.isWellFormed() ? body.summary.trim() : '';
    if (!summary || summary.length > 400) return { ok: false, message: 'summary is 1 to 400 characters' };
    if (hasControl(body.summary)) return { ok: false, message: 'summary must be a single line with no control characters' };
    const checkAt = body.at === undefined || body.at === null ? at : body.at;
    if (!Number.isFinite(checkAt) || checkAt > at + 2 * MIN || checkAt < at - DAY) {
      return { ok: false, message: 'at must be a timestamp within the last 24 hours (and not in the future)' };
    }
    const metrics = {};
    if (body.metrics !== undefined && body.metrics !== null) {
      if (typeof body.metrics !== 'object' || Array.isArray(body.metrics)) return { ok: false, message: 'metrics must be a flat object of numbers or booleans' };
      const keys = Object.keys(body.metrics);
      if (keys.length > 16) return { ok: false, message: 'metrics has at most 16 entries' };
      for (const k of keys) {
        if (!/^[A-Za-z0-9_.-]{1,40}$/.test(k)) return { ok: false, message: `bad metric name "${k.slice(0, 40)}"` };
        const v = body.metrics[k];
        if (!((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean')) {
          return { ok: false, message: `metric "${k}" must be a finite number or boolean` };
        }
        metrics[k] = v;
      }
    }
    return { ok: true, check: { resource, pass: body.pass, summary, at: checkAt, by: actorName, metrics } };
  }

  /* advanceHoldQueue(resource, at): auto-grant the next queued request once the resource is idle, unpaused,
   * and has a fresh post-close collector box check; if that box check failed, stop the queue and notify the foreman. */
  function advanceHoldQueue(resource, at = now()) {
    if (activeHolding(S, resource)) return { action: 'held' };
    const q = S.holdQueues.get(resource);
    if (q && q.paused) return { action: 'paused' };
    const pending = queuedHoldRequests(S, resource);
    if (!pending.length) return { action: 'empty' };
    const chk = store.boxChecks.get(resource);
    const prev = lastClosedHolding(S, resource);
    const recv = chk ? (chk.received ?? chk.at) : 0;
    if (!chk || at - chk.at > boxCheckMaxAgeMs || at - recv > boxCheckMaxAgeMs) return { action: 'waiting_check' };
    // Both collector reading time AND board receipt time must be at or after the previous close (guards against fast collector clocks)
    if (prev && (chk.at < prev.closed.verifiedAt || recv < prev.closed.verifiedAt)) return { action: 'waiting_check' };
    // An older failing check from before the foreman resumed is superseded: wait for a post-resume check
    if (!chk.pass && q && q.lastResumedAt && (chk.at < q.lastResumedAt || recv < q.lastResumedAt)) return { action: 'waiting_check' };
    if (!chk.pass) {
      const r = act(BOARD, {
        kind: 'hold_queue_pause',
        resource,
        paused: true,
        reason: 'box check failed: ' + chk.summary,
        failedCheck: { at: chk.at, by: chk.by, summary: chk.summary, metrics: chk.metrics || {} },
      });
      return r.ok ? { action: 'failed_check', resource, summary: chk.summary } : { action: 'error', error: r.message };
    }
    const nextReq = pending[0];
    const r = act(BOARD, {
      kind: 'hold_grant',
      resource,
      holder: nextReq.seat,
      terms: nextReq.terms,
      from: at,
      until: at + nextReq.lengthMs,
      request: nextReq.id,
      ticket: nextReq.ticket || null,
      boxCheck: { at: chk.at, by: chk.by, summary: chk.summary, metrics: chk.metrics || {} },
    });
    return r.ok ? { action: 'granted', request: nextReq.id, holding: r.events[0].holding.id } : { action: 'error', error: r.message };
  }

  /* what is held now (overdue first, then by when it ends), what closed in the last 7 days, and per-resource queues */
  const holdingsView = (at = now()) => {
    const all = [...S.holdings.values()];
    const held = all.filter((h) => !h.closed).map((h) => ({ ...h, overdue: h.until < at })).sort((a, b) => (b.overdue - a.overdue) || (a.until - b.until));
    const recent = all.filter((h) => h.closed && at - h.closed.verifiedAt < 7 * DAY).sort((a, b) => b.closed.verifiedAt - a.closed.verifiedAt)
      .map((h) => ({ ...h, late: h.closed.released > h.until }));
    const resources = new Set([
      ...held.map((h) => h.resource),
      ...[...S.holdRequests.values()].filter((r) => r.state === 'queued').map((r) => r.resource),
      ...S.holdQueues.keys(),
      ...store.boxChecks.all().map((c) => c.resource),
    ]);
    const queues = [...resources].sort((a, b) => a.localeCompare(b)).map((resource) => {
      const active = activeHolding(S, resource);
      const q = S.holdQueues.get(resource) || null;
      const paused = !!(q && q.paused);
      const chk = store.boxChecks.get(resource);
      const prev = lastClosedHolding(S, resource);
      const reqs = queuedHoldRequests(S, resource);
      let cursor = active ? Math.max(at, active.until) : at;
      const requests = reqs.map((r, idx) => {
        const estimatedStartAt = paused ? null : cursor;
        cursor += r.lengthMs;
        return {
          id: r.id, resource: r.resource, seat: r.seat, terms: r.terms, lengthMs: r.lengthMs,
          ticket: r.ticket || null, place: idx + 1, estimatedStartAt, at: r.at, by: r.by,
        };
      });
      const recv = chk ? (chk.received ?? chk.at) : 0;
      const checkValid = !!chk && at - chk.at <= boxCheckMaxAgeMs && at - recv <= boxCheckMaxAgeMs
        && (!prev || (chk.at >= prev.closed.verifiedAt && recv >= prev.closed.verifiedAt))
        && !(!chk.pass && q && q.lastResumedAt && (chk.at < q.lastResumedAt || recv < q.lastResumedAt));
      const waitingForCheck = !active && !paused && requests.length > 0 && !checkValid;
      return {
        resource,
        heldBy: active ? { id: active.id, holder: active.holder, until: active.until, overdue: active.until < at } : null,
        paused,
        pauseReason: paused ? q.reason : null,
        failedCheck: paused && q.failedCheck ? q.failedCheck : null,
        lastReorder: q && q.lastReorder ? q.lastReorder : null,
        lastCheck: chk || null,
        waitingForCheck,
        requests,
      };
    });
    return { at, held, recent, queues };
  };
  // the children an epic was closed over, as read now: only those still open (the record keeps all it named)
  const stillOpen = (ids) => { const open = (ids || []).filter((id) => { const u = S.tickets.get(id); return !!u && OPEN.has(u.state); }); return open.length ? open : null; };
  const full = (t) => ({ ...brief(t), why: t.why, labels: t.labels, parent: t.parent, decisions: t.decisions, workedBy: t.workedBy, checkBy: t.checkBy, reviewerBy: t.reviewerBy, readers: t.readers || [], blind: t.blind === true, readsOpened: !!t.readsOpened, links: t.links || [], preview: t.preview || [], doneNote: t.doneNote || null, files: t.files || [], withdrawn: t.withdrawn || [], goal: t.goal || null, goalBy: t.goalBy || null, goalLiftedBy: t.goalLiftedBy || null,
    relates: t.relates || [], duplicates: t.duplicates || null, repo: t.repo || null, heldAfter: t.heldAfter || null, dropped: t.dropped || [], leftOpen: stillOpen(t.leftOpen),
    ...(t.shared !== undefined ? { shared: t.shared === true } : {}),
    ...(t.shared_ref ? { shared_ref: t.shared_ref } : {}),
    ...(t.shared_title !== undefined ? { shared_title: t.shared_title } : {}),
    ...(t.shared_wait !== undefined ? { shared_wait: t.shared_wait } : {}),
    ...(t.shared_with !== undefined ? { shared_with: t.shared_with } : {}),
    ...(t.shared_ask !== undefined ? { shared_ask: t.shared_ask } : {}),
    ...(t.shared_question !== undefined ? { shared_question: t.shared_question } : {}),
    ...(t.shared_choices !== undefined ? { shared_choices: t.shared_choices } : {}),
    ...(t.shared_against !== undefined ? { shared_against: t.shared_against } : {}),
    ...(Array.isArray(t.shared_retracted_notes) && t.shared_retracted_notes.length ? { shared_retracted_notes: t.shared_retracted_notes } : {}) });
  const projectsList = () => [...S.projects.values()].map((p) => ({ name: p.name, lead: p.lead }));

  function readyFor(actor) {
    const at = now();
    const name = actor.name;
    const all = [...S.tickets.values()];
    const leads = [...S.projects.values()].filter((p) => p.lead === name).map((p) => p.name);
    const out = {
      mine: all.filter((t) => t.worker === name && OPEN.has(t.state) && t.state !== 'queued').map((t) => brief(t, at)),
      toReview: all.filter((t) => t.reviewer === name && t.state === 'claimed_done' && t.check && t.check.kind === 'review').map((t) => brief(t, at)),
      toRead: all.filter((t) => (t.readers || []).includes(name) && OPEN.has(t.state)).map((t) => brief(t, at)),
      // a seat limited to its own tickets is offered only what was assigned to it, never the open pool;
      // gates and tickets still waiting on notBefore are never offered as claimable (E276)
      claimable: all.filter((t) => t.state === 'queued' && t.gate !== true && !isWaitingTime(t, at) && (actor.scope === 'own' ? t.worker === name : (!t.worker || t.worker === name)) && !cannotWork(t, name) && openBlockers(S, t).length === 0).map((t) => brief(t, at)),
    };
    if (leads.length) {
      out.leads = leads;
      // a ticket with an ask at its stage, by the first such ask (T245: others on it may be at other stages)
      out.toTriage = triageFor('lead', (t) => leads.includes(t.project));
      out.stale = all.filter((t) => isStale(t, now()) && leads.includes(t.project)).map((t) => brief(t));
      out.idle = all.filter((t) => isIdle(S, t, now()) && leads.includes(t.project)).map((t) => brief(t));
    }
    if (actor.role === 'foreman') {
      out.toTriage = triageFor('foreman');
      out.stale = all.filter((t) => isStale(t, now())).map((t) => brief(t));
      out.idle = all.filter((t) => isIdle(S, t, now())).map((t) => brief(t));
    }
    return out;
  }

  // his page: the links read from the other side are indexed once for all its cards (the board does not change while
  // it is built: this runs start to end with no wait in it)
  function exceptions(opts = {}) {
    const was = linkIx; linkIx = buildLinkIx();
    try {
      const out = exceptionsNow(opts);
      return opts && opts.forStation ? sanitizeForStation(out) : out;
    } finally { linkIx = was; }
  }
  function exceptionsNow(opts = {}) {
    const at = now();
    clearExpiredRateLimit(at);
    const all = [...S.tickets.values()];
    const calls = [];
    let reviewsPassed = 0; let reviewsFailed = 0; let selfChecked = 0; let onTheirWord = 0;
    for (const t of all) {
      for (const d of t.decisions) if ((d.under || d.answered) && at - d.at < 7 * DAY) calls.push({ ticket: brief(t, at), ...d });
    }
    for (const e of store.db.prepare("SELECT body FROM events WHERE kind = 'check_result' AND at >= ?").all(at - 7 * DAY)) {
      const c = JSON.parse(e.body);
      if (c.how === 'peer') { if (c.pass) reviewsPassed += 1; else reviewsFailed += 1; }
      if (c.pass && c.self) selfChecked += 1;
      if (c.pass && c.how === 'none') onTheirWord += 1;
    }
    const lastBackup = store.drills.last('backup');
    const lastRestore = store.drills.last('restore');
    const problems = [];
    if (cfg.backupDir) {
      if (!lastBackup) problems.push('no backup has been written yet');
      else if (!lastBackup.pass) problems.push('the last backup failed');
      else if (at - lastBackup.at > 26 * HOUR) problems.push('no backup in the last 26 hours');
      if (store.blobs.usage().bytes > 0.8 * maxFilesBytes) problems.push('attached files have used over four fifths of the disk they are allowed');
      if (!lastRestore) problems.push('no restore drill has ever passed');
      else if (!lastRestore.pass) problems.push('the last restore drill failed');
      else if (at - lastRestore.at > 8 * DAY) problems.push('no restore drill in the last 8 days');
    }
    // each copy is a reporter token, and says how often it runs (every, in hours; 24 when it does not say). One
    // that stops is a gap the board-wide lines above miss while another copy still reports.
    const each = store.drills.lastEach('restore');
    const copies = store.tokens.list().filter((r) => !r.revoked && r.role === 'reporter').map((r) => {
      const d = each.get(r.name);
      const every = d && Number.isInteger(d.detail.every) ? d.detail.every : 24;
      return { name: r.name, since: r.created, at: d ? d.at : null, pass: d ? d.pass : null, every, graceMs: every * HOUR + Math.max(2 * HOUR, every * HOUR / 2) };
    });
    if (cfg.backupDir && lastRestore) {
      for (const c of copies) {
        if (c.at === null) { if (at - c.since > 2 * DAY) problems.push(`the copy ${c.name} has never reported a restore drill`); continue; }
        if (!c.pass && lastRestore.detail.by !== c.name) problems.push(`the copy ${c.name}'s last restore drill failed`);
        if (at - c.at > c.graceMs) problems.push(`the copy ${c.name} has reported no restore drill in ${Math.round(c.graceMs / HOUR)} hours`);
      }
    }
    const projects = new Map();
    for (const p of S.projects.values()) projects.set(p.name, { name: p.name, lead: p.lead, open: 0, waiting: 0, done: 0, total: 0 });
    for (const t of all) {
      const p = projects.get(t.project);
      if (!p) continue;
      p.total += 1;
      if (OPEN.has(t.state)) p.open += 1;
      if (t.state === 'needs_human' && asksOf(t).some((a) => a.to === 'human' && !isDeferred(a, at))) p.waiting += 1;
      if (t.state === 'checked_done') p.done += 1;
    }
    const seen = new Map(store.seats.list().map((s) => [s.name, s]));
    const holders = seatNames();
    const woken = store.inbox.countsSince(at - 7 * DAY);
    const w = waiting(at); const pg = hisPage(at); const tdAll = todos(at); const defAll = deferred(at);
    const lastSeat = Number(store.meta.get('last_seat_write') || 0) || null;
    const lastHuman = Number(store.meta.get('last_human_act') || 0) || null;
    /* the whole house, under what waits on him (T69: "short list needs to have everything else on it after the
     * few urgent items"). One line per ticket, so he reads what is going on without opening a card or a chat.
     * The one plain line of some written words is firstLine (line.mjs). */
    /* where a ticket stands, in one line: the last event that moved it or said something, whatever its kind and
     * whoever made it, he included (a lead's, a reviewer's or the router's note is the line too, under its
     * writer's name). A file, a link, a field edit and his own note move nothing and are passed over; so is a
     * note that was only struck text. Every other event stops the walk, with its own words when it has any, so
     * the line can never be older than where the ticket stands. touched is the last thing anyone did on the
     * ticket that was not a keepalive (a heartbeat touches every ticket a seat holds): the row's age and place */
    const SAID = { done: ['done: ', 'marked it done', 'evidence'], unblock: [null, 'lifted the hold on it'], answer: ['answered the ask: ', 'answered the ask', 'note'],
      withdraw_approval: ['took back its ask: ', 'took back its ask', 'reason'], decide_approval: ['decided: ', 'decided it', 'choice'], claim: [null, 'took it up'],
      reopen: ['reopened it: ', 'reopened it', 'note'], block: ['parked it: ', 'parked it', 'reason'], gate_close: [null, 'gate opened at its scheduled time'] };
    const PASSED_OVER = new Set(['attach', 'link', 'set', 'tag_approval']);
    const story = (t) => {
      const hit = lastLines.get(t.id);
      if (hit && hit.seq === t.seq) return hit;
      const ev = store.eventsOf(t.id);
      const ok = shown(t, ev);
      let last = null; let touched = null; let emptyNotes = 0;
      const MAX_EMPTY_NOTES = 5;
      for (let i = ev.length - 1; i >= 0 && !last; i--) {
        const e = ev[i];
        if (e.kind === 'heartbeat') continue;
        if (touched === null) touched = e.at;
        if (PASSED_OVER.has(e.kind)) continue;
        if (e.kind === 'note') {
          if (e.role === 'human' || e.call === true || !ok(e) || emptyNotes >= MAX_EMPTY_NOTES) continue;
          const l = firstLine(e.text);
          if (l) last = { by: e.by, you: false, text: l, at: e.at };
          else emptyNotes += 1;
          continue;
        }
        const [lead, bare, field] = e.kind === 'check_result' ? (e.pass ? ['passed its check: ', 'passed its check', 'evidence'] : ['sent back: ', 'sent it back', 'evidence'])
          : e.kind === 'defer_approval' ? (e.clear ? [null, 'brought an ask back'] : [null, e.defer && e.defer.when ? 'put an ask off: ' + e.defer.when : 'put an ask off'])
          : SAID[e.kind] || [null, e.kind.replace(/_/g, ' ')];
        const l = lead && field ? firstLine(e[field]) : '';
        last = { by: e.by, you: e.role === 'human', text: l ? lead + l : bare, at: e.at };
      }
      const kept = { seq: t.seq, last, touched: touched === null ? t.opened : touched };
      lastLines.set(t.id, kept);
      return kept;
    };
    const house = (t) => { const s = story(t); return { ...brief(t, at), last: s.last, touched: s.touched }; };
    const num = (a, b) => a.id.localeCompare(b.id, 'en', { numeric: true });
    const byTouched = (a, b) => (b.touched - a.touched) || num(a, b);
    const closedAt = (t) => (t.lastCheck && t.lastCheck.pass ? t.lastCheck.at : t.updated);
    // a ticket given to a name with no token has its own section, which asks him to give it to another seat: it is not house news
    const noSeat = (t) => [t.worker, t.reviewer, ...(t.readers || [])].some((n) => n && !holders.includes(n));
    const forgeUnseenMap = new Map();
    for (const t of all) {
      if (t.state !== 'claimed_done' || !t.check || (t.check.kind !== 'commit' && t.check.kind !== 'ci') || !t.check.repo) continue;
      const rk = t.check.repo.toLowerCase();
      const rs = forgeGuard.repos[rk];
      if (!rs || rs.status !== 'unseen') continue;
      if (!forgeUnseenMap.has(rk)) {
        forgeUnseenMap.set(rk, { repo: t.check.repo, tickets: [], at: rs.at, nextAt: rs.nextAt, text: "the board can't see this repo" });
      }
      forgeUnseenMap.get(rk).tickets.push(t.id);
    }
    const forgeUnseen = [...forgeUnseenMap.values()].map((u) => ({ ...u, count: u.tickets.length })).sort((a, b) => b.count - a.count || a.repo.localeCompare(b.repo));
    const forgeRecent = forgeGuard.recent.filter((ts) => at - ts < HOUR);
    return {
      at,
      forge: {
        unseen: forgeUnseen,
        rateLimitedUntil: forgeGuard.rateLimitedUntil > at ? forgeGuard.rateLimitedUntil : null,
        recentUnauth: forgeGuard.tokenHash ? 0 : forgeRecent.length,
        unauthCap: FORGE_UNAUTH_CAP,
      },
      // held by a seat now, or done and with a seat or the forge to check: not his, and nowhere else on his page.
      // One whose worker went quiet, or that has sat unchecked for a day, has its own section and is not "in work"
      working: all.filter((t) => !noSeat(t) && ((t.state === 'claimed' && !isStale(t, at)) || (t.state === 'claimed_done' && !(t.check && t.check.kind === 'human') && at - t.updated <= DAY)))
        .map(house).sort(byTouched),
      // nobody has taken it yet; it says so when it waits on another ticket. One that waits on a dead ticket, or
      // has sat untouched for a day, has its own section
      queuedUp: all.filter((t) => t.state === 'queued' && !noSeat(t) && deadBlockers(S, t).length === 0 && !isIdle(S, t, at))
        .sort((a, b) => b.opened - a.opened || num(a, b)).map((t) => brief(t, at)),
      // closed in the last two days, counted from the check that closed it (a later note on a closed ticket does
      // not bring it back), with the worker's own first line of evidence
      finished: all.filter((t) => t.state === 'checked_done' && at - closedAt(t) < 2 * DAY).sort((a, b) => closedAt(b) - closedAt(a) || num(a, b))
        .map((t) => ({ ...brief(t, at), closedAt: closedAt(t), result: t.doneNote ? firstLine(t.doneNote.evidence) : '', skipped: t.doneNote && t.doneNote.skipped ? firstLine(t.doneNote.skipped) : '' })),
      // a board nobody writes to looks the same as a healthy one unless it says when it was last used
      pulse: { lastSeatWrite: lastSeat, lastHumanAct: lastHuman, quiet: all.length > 0 && (!lastSeat || at - lastSeat > 3 * DAY) },
      waiting: w.slice(0, showAtOnce).map((x) => card(x.t, x.a, opts)),
      afterThese: w.slice(showAtOnce).map((x) => ({ ...brief(x.t, at), ...(x.a ? { approval: x.a } : {}) })),
      todo: tdAll.map((x) => card(x.t, x.a, opts)),
      deferred: defAll.map((x) => card(x.t, x.a, opts)),
      his: { next: pg.next ? { ...card(pg.next.item.t, pg.next.item.a, opts), chosenBy: pg.next.by, chosenAt: pg.next.at } : null, fresh: pg.fresh.map((x) => card(x.t, x.a, opts)), asks: pg.asks.slice(0, showAtOnce).map((x) => card(x.t, x.a, opts)),
        after: pg.asks.slice(showAtOnce).map((x) => ({ ...brief(x.t, at), ...(x.a ? { approval: x.a } : {}) })),
        todo: pg.todo.map((x) => card(x.t, x.a, opts)), older: pg.older.map((x) => card(x.t, x.a, opts)) },
      // what he decided in the last hour stays in sight, so a decision is never a card that just vanished
      justDecided: all.flatMap((t) => t.decisions.filter((d) => d.byHuman && at - d.at < HOUR).map((d) => ({ ticket: brief(t, at), ...d,
        // the wakes this very decision queued (same instant, kind decided): never a later note's or a new worker's
        told: toldOf(t.id, opts).filter((w) => w.kind === 'decided' && w.at === d.at) }))).sort((a, b) => b.at - a.at),
      // each ask still with a lead or the router, on its own clock (T245)
      inFlight: asksWhere((a) => a.to === 'lead' || a.to === 'foreman').map(({ t, a }) => ({ ...brief(t, at), approval: a,
        holder: a.to === 'lead' ? leadOf(S, t.project) : 'the router', climbsAt: a.stageAt + (a.to === 'lead' ? S.leadTriageMs : S.triageMs) })),
      waitingBehind: Math.max(0, w.length - showAtOnce),
      waitingTotal: w.length,
      withForeman: triaging('foreman').length,
      withLead: triaging('lead').length,
      calls: calls.sort((a, b) => b.at - a.at),
      stale: all.filter((t) => isStale(t, at)).map((t) => brief(t, at)),
      idle: all.filter((t) => isIdle(S, t, at)).map((t) => brief(t, at)),
      // open tickets whose worker or reviewer holds no seat (a token taken away, a ticket reopened): nobody can
      // take them until they are given to another seat
      seatless: all.filter((t) => OPEN.has(t.state) && [t.worker, t.reviewer, ...(t.readers || [])].some((n) => n && !holders.includes(n)))
        .map((t) => ({ ...brief(t, at), noSeat: [t.worker, t.reviewer, ...(t.readers || [])].filter((n) => n && !holders.includes(n)) })),
      // every held ticket, as before; his page splits it by who can lift the hold. reason is why, whole and uncut, as the
      // board has always shown it: a seat's reason may be addressed to him, and its last line may be the one that is
      blocked: all.filter((t) => t.state === 'blocked').map((t) => ({ ...brief(t, at), reason: t.blocked || '', seatless: noSeat(t),
        // his: a hold only he can lift. ranOut: an ask expired with no decision; the seat may ask again, or he may lift it
        his: !!t.hold && ['human', 'overturn'].includes(t.hold.kind), ranOut: !!t.hold && t.hold.kind === 'expired',
        onHim: !(t.hold && ['human', 'overturn', 'expired'].includes(t.hold.kind)) && namesHim(t.blocked) })),
      deadBlocked: all.filter((t) => t.state === 'queued' && deadBlockers(S, t).length > 0).map((t) => brief(t, at)),
      unchecked: all.filter((t) => t.state === 'claimed_done' && !(t.check && t.check.kind === 'human') && at - t.updated > DAY).map((t) => brief(t, at)),
      failed: all.filter((t) => t.state === 'failed' && at - t.updated < 7 * DAY).map((t) => brief(t, at)),
      reviews: { passed: reviewsPassed, failed: reviewsFailed, selfChecked, onTheirWord },
      backup: { last: lastBackup, restore: lastRestore, problems, configured: !!cfg.backupDir, copies: copies.map(({ graceMs, ...c }) => c) },
      files: { ...store.blobs.usage(), cap: maxFilesBytes, most: maxFileBytes },
      projects: [...projects.values()].sort((a, b) => rank({ project: a.name }) - rank({ project: b.name }) || b.open - a.open || a.name.localeCompare(b.name)),
      wakeQueue: wakeQueue(at),
      claudeAuth: claudeAuthOf(at),
      // every seat that holds a token is listed, seen or not. holdsToken marks the names a ticket can be given to:
      // a name seen once, or a worker on an old ticket, stays listed after its token is gone
      seats: [...new Set([...seen.keys(), ...holders, ...all.map((t) => t.worker).filter(Boolean)])].sort().map((name) => {
        const s = seen.get(name);
        return { name, vendor: s?.vendor || null, box: s?.box || null, lastSeen: s?.last_seen || null,
          live: !!s && at - s.last_seen < 10 * MIN, holdsToken: holders.includes(name), wakes: woken.get(name) || 0,
          leads: [...S.projects.values()].filter((p) => p.lead === name).map((p) => p.name),
          open: all.filter((t) => t.worker === name && OPEN.has(t.state)).map((t) => brief(t, at)),
          lastDay: [...S.days.values()].filter((d) => d.seat === name).map((d) => d.date).sort().pop() || null };
      }),
    };
  }

  const stats = (since = 0) => statsOf(store, since);

  /* one project, and one seat, as the human opens them */
  function projectView(name) {
    const p = S.projects.get(name);
    if (!p) return null;
    const at = now();
    return { at, name: p.name, lead: p.lead, tickets: [...S.tickets.values()].filter((t) => t.project === name).sort((a, b) => b.updated - a.updated).map((t) => brief(t, at)) };
  }
  function seatView(name, { forStation = false } = {}) {
    const at = now();
    const all = [...S.tickets.values()];
    const s = exceptions().seats.find((x) => x.name === name);
    const touches = all.some((t) => t.worker === name || t.reviewer === name || (t.readers || []).includes(name) || t.workedBy.includes(name));
    if (!s && !touches && !store.tokens.list().some((r) => r.name === name && r.role !== 'collector' && r.role !== 'viewer' && r.role !== 'call_feed')) return null;
    return { at, name, vendor: s?.vendor || null, box: s?.box || null, lastSeen: s?.lastSeen || null, live: !!s?.live, wakes: s?.wakes || 0,
      leads: [...S.projects.values()].filter((p) => p.lead === name).map((p) => p.name),
      holds: all.filter((t) => t.worker === name && OPEN.has(t.state)).map((t) => brief(t, at)),
      reviews: all.filter((t) => t.reviewer === name && t.state === 'claimed_done').map((t) => brief(t, at)),
      reads: all.filter((t) => (t.readers || []).includes(name) && OPEN.has(t.state)).map((t) => brief(t, at)),
      closed: all.filter((t) => t.worker === name && !OPEN.has(t.state)).sort((a, b) => b.updated - a.updated).slice(0, 10).map((t) => brief(t, at)),
      days: [...S.days.values()].filter((d) => d.seat === name).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 7),
      latestMedia: seatLatestMedia().get(name) || null,
      wakeLog: store.inbox.ofSeat(name, 10).map((r) => wakeRow(r, r.ticket && S.tickets.has(r.ticket) ? store.eventsOf(r.ticket) : null, forStation)) };
  }

  /* honest attribution for an ask: trace who actually wrote the against text and who set the
   * current recommendation from the ticket's event log, never lending one seat's words or
   * recommendation to another seat */
  function askAttribution(ticketId, ask) {
    const forSeat = ask.by || null;
    let againstSeat = null;
    let prevAgainst = '';
    let recommendSeat = null;
    let prevRecommend = '';
    let askedRecommend = null;
    let seen = false;
    for (const e of store.eventsOf(ticketId)) {
      if (e.kind === 'request_approval' && e.approval && e.approval.id === ask.id) {
        seen = true;
        prevAgainst = String(e.approval.against || '');
        againstSeat = prevAgainst.trim() ? (e.by || forSeat) : null;
        prevRecommend = String(e.approval.recommend || '');
        askedRecommend = prevRecommend.trim() ? prevRecommend : null;
        recommendSeat = askedRecommend ? (e.by || forSeat) : null;
      } else if (seen && e.kind === 'promote' && !e.auto && (e.approval === ask.id || !e.approval)) {
        const nextAgainst = String(e.against || '');
        if (nextAgainst !== prevAgainst) {
          prevAgainst = nextAgainst;
          againstSeat = nextAgainst.trim() ? (e.by || forSeat) : null;
        }
        const nextRecommend = String(e.recommend || '');
        if (nextRecommend && nextRecommend !== prevRecommend) {
          prevRecommend = nextRecommend;
          recommendSeat = e.by || forSeat;
        }
      }
    }
    if (!String(ask.against || '').trim()) againstSeat = null;
    else if (!againstSeat) againstSeat = forSeat;
    if (!String(ask.recommend || '').trim()) recommendSeat = null;
    else if (!recommendSeat) recommendSeat = forSeat;
    return { forSeat, againstSeat, recommendSeat, askedRecommend };
  }

  /* who has a hand in an ask: those who wrote it and the ticket's worker first (`wrote`), then who checks and reads it */
  function crewOf(t, wrote) {
    const out = new Map();
    const add = (seat, why, first) => { if (seat && !out.has(seat)) out.set(seat, { seat, why, first }); };
    for (const [seat, why] of wrote) add(seat, why, true);
    add(t.worker, 'works on it', true);
    add(t.reviewer, 'checks it', false);
    for (const r of t.readers || []) add(r, 'reads it', false);
    const p = S.projects.get(t.project);
    add(p && p.lead, 'leads the project', false);
    const humans = new Set(store.human.names());
    return [...out.values()].filter((c) => !humans.has(c.seat));
  }

  function nextHumanAskId(excludeId = null) {
    // in the order his page shows them
    const pg = hisPage(now());
    for (const { a } of [...(pg.next ? [pg.next.item] : []), ...pg.fresh, ...pg.asks, ...pg.todo, ...pg.older]) if (a && a.id !== excludeId) return a.id;
    return null;
  }

  function firstAdvisorAsk() {
    return nextHumanAskId(null);
  }

  function reportLabels() {
    const label = typeof cfg.report_label === 'string' && cfg.report_label.trim() ? cfg.report_label.trim() : REPORT_LABEL;
    const freeAudioLabel = typeof cfg.free_time_audio_label === 'string' && cfg.free_time_audio_label.trim()
      ? cfg.free_time_audio_label.trim()
      : FREE_TIME_AUDIO_LABEL;
    return { label, freeAudioLabel, project: reportsCfg.project, reviewers: reportsCfg.reviewers };
  }

  function episodes() {
    const label = typeof cfg.episode_label === 'string' && cfg.episode_label.trim() ? cfg.episode_label.trim() : EPISODE_LABEL;
    return collectEpisodes(S, store.blobs, { label, project: reportsCfg.project, reviewers: reportsCfg.reviewers });
  }

  /** The list for a page: no sound, no path. `lines` stay out too, except where one episode is read. */
  const episodeList = ({ includeReplies = false } = {}) => episodes().map(({ _audioBlob, lines, ...ep }) => (
    includeReplies ? { ...ep, replies: reportRepliesOf(ep.id) } : ep
  ));

  function episodeView(id, { includeReplies = false } = {}) {
    const ep = episodes().find((e) => e.id === String(id || '').toUpperCase());
    if (!ep) return null;
    const { _audioBlob, ...pub } = ep;
    return includeReplies ? { ...pub, replies: reportRepliesOf(ep.id) } : pub;
  }

  function reportReplyTarget(ticketId) {
    const id = String(ticketId || '').toUpperCase();
    if (!/^T\d+$/.test(id)) return null;
    const t = S.tickets.get(id);
    if (!t) return null;
    const knownSeats = new Set([...store.tokens.names('seat'), ...store.tokens.names('foreman')]);
    const onlyReal = (list) => [...new Set(list.filter((s) => typeof s === 'string' && knownSeats.has(s)))];
    const ep = episodes().find((e) => e.id === id);
    if (ep) {
      const makers = onlyReal([t.worker, t.reviewer, ...(ep.lines || []).map((l) => l.seat)]);
      return { ticket: t, kind: 'episode', makers, wakeSeats: makers };
    }
    const { days } = collectReports(S, store.blobs, reportLabels());
    const rep = days.find((d) => d.ticketId === id);
    if (rep) {
      const lineSeats = [
        ...(rep.report || []).map((x) => x.seat),
        ...(rep.free || []).map((x) => x.seat),
        ...(rep.work || []).map((x) => x.seat),
      ];
      const makers = onlyReal([t.worker, t.reviewer, ...lineSeats]);
      const wakeSeats = onlyReal([t.worker, t.reviewer]);
      return { ticket: t, kind: 'report', makers, wakeSeats };
    }
    return null;
  }

  function reportRepliesOf(ticketId) {
    const id = String(ticketId || '').toUpperCase();
    if (!id) return [];
    const evs = store.eventsOf(id);
    let closedSeq = 0;
    for (const e of evs) {
      if (e.kind === 'check_result' && e.pass === true && e.seq > closedSeq) closedSeq = e.seq;
    }
    const notes = evs.filter((e) => e.seq > closedSeq && e.kind === 'note' && e.call !== true);
    const firstHuman = notes.findIndex((e) => e.role === 'human');
    if (firstHuman < 0) return [];
    return notes.slice(firstHuman).map((e) => ({
      seq: e.seq,
      by: e.by,
      role: e.role,
      at: e.at,
      text: e.text,
    }));
  }

  function replyToReport(actor, ticketId, { text, clientId } = {}) {
    if (!actor || actor.role !== 'human') {
      return { ok: false, status: 403, code: 'role', message: 'only the signed-in human may reply here' };
    }
    const target = reportReplyTarget(ticketId);
    if (!target) {
      return { ok: false, status: 404, code: 'not_found', message: 'no such report or episode' };
    }
    const cleanText = typeof text === 'string' ? text.trim() : '';
    if (!cleanText || cleanText.length > LIMITS.note) {
      return { ok: false, status: 400, code: 'bad_request', message: `a reply is 1 to ${LIMITS.note} characters` };
    }
    let cleanClientId = null;
    if (clientId !== undefined && clientId !== null && clientId !== '') {
      if (typeof clientId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(clientId)) {
        return { ok: false, status: 400, code: 'bad_request', message: 'invalid clientId' };
      }
      cleanClientId = clientId;
      const existing = store.eventsOf(target.ticket.id).find(
        (e) => e.kind === 'note' && e.role === 'human' && e.clientId === cleanClientId,
      );
      if (existing) {
        if (existing.text === cleanText) {
          return { ok: true, status: 200, duplicate: true, replies: reportRepliesOf(target.ticket.id) };
        }
        // An id belongs to one exact text: never silently drop changed text
        cleanClientId = null;
      }
    }
    const res = act(
      actor,
      {
        kind: 'note',
        ticket: target.ticket.id,
        text: cleanText,
        reportReply: true,
        ...(cleanClientId ? { clientId: cleanClientId } : {}),
      },
      { reportMakers: target.makers, reportWakeSeats: target.wakeSeats },
    );
    if (!res.ok) {
      return { ok: false, status: 400, code: res.code || 'bad_request', message: res.message || 'could not save reply' };
    }
    return { ok: true, status: 200, duplicate: false, replies: reportRepliesOf(target.ticket.id) };
  }

  function episodeAudio(id) {
    const ep = episodes().find((e) => e.id === String(id || '').toUpperCase());
    return ep ? { id: ep.id, day: ep.day, ...ep._audioBlob } : null;
  }

  const MEDIA_KEY_RE = /^(?:report:\d{4}-\d{2}-\d{2}|log:T\d+)$/;
  function openedMediaOf(humanName) {
    if (!humanName) return {};
    try {
      const raw = store.meta.get('reports_opened:' + humanName);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  function markMediaOpened(humanName, key) {
    if (!humanName || !MEDIA_KEY_RE.test(String(key || ''))) return false;
    const map = openedMediaOf(humanName);
    map[key] = now();
    const entries = Object.entries(map).filter(([k, v]) => MEDIA_KEY_RE.test(k) && Number.isFinite(v));
    if (entries.length > 200) {
      entries.sort((a, b) => b[1] - a[1]);
      entries.length = 200;
    }
    store.meta.set('reports_opened:' + humanName, JSON.stringify(Object.fromEntries(entries)));
    return true;
  }

  function unopenedMediaList(humanName) {
    const opened = openedMediaOf(humanName);
    const { days } = collectReports(S, store.blobs, reportLabels());
    const eps = episodeList();
    const items = [];
    for (const ep of eps) {
      const key = 'log:' + ep.id;
      const checkedAt = Number(ep.checkedAt) || 0;
      if (Number(opened[key]) >= checkedAt) continue;
      items.push({
        key,
        kind: 'episode',
        day: ep.day,
        checkedAt,
        title: ep.title,
        length: fmtDurationWords(ep.seconds),
        href: `/reports/log/${encodeURIComponent(ep.id)}#listen`,
        audioSrc: `/reports/log/${encodeURIComponent(ep.id)}/audio`,
      });
    }
    for (const d of days) {
      if (d.broken) continue;
      const key = 'report:' + d.day;
      const checkedAt = Number(d.checkedAt) || 0;
      if (Number(opened[key]) >= checkedAt) continue;
      const hasAudio = Boolean(d.hasAudio || d.hasFreeAudio);
      const length = d.hasAudio && d.audioSeconds !== null && d.audioSeconds !== undefined
        ? fmtDurationWords(d.audioSeconds)
        : d.hasFreeAudio && d.freeAudioSeconds !== null && d.freeAudioSeconds !== undefined
          ? fmtDurationWords(d.freeAudioSeconds)
          : (d.readSeconds ? `${fmtDurationWords(d.readSeconds)} read` : '');
      const title = d.freeOnly
        ? `Free time · ${fmtShortDate(d.day)}`
        : (d.title || `Daily report · ${fmtShortDate(d.day)}`);
      items.push({
        key,
        kind: 'report',
        day: d.day,
        checkedAt,
        title,
        length,
        href: `/reports/${encodeURIComponent(d.day)}${hasAudio ? '#listen' : ''}`,
        audioSrc: d.hasAudio ? `/reports/${encodeURIComponent(d.day)}/audio` : d.hasFreeAudio ? `/reports/${encodeURIComponent(d.day)}/free-audio` : null,
      });
    }
    items.sort((a, b) => b.day.localeCompare(a.day) || b.checkedAt - a.checkedAt || (a.kind === 'episode' ? -1 : 1));
    return items;
  }

  function unopenedMedia(humanName) {
    const items = unopenedMediaList(humanName);
    return items.length ? { ...items[0], moreCount: items.length - 1 } : null;
  }

  function seatLatestMedia() {
    const { days } = collectReports(S, store.blobs, reportLabels());
    const eps = episodeList();
    const out = new Map();
    for (const ep of eps) {
      const info = {
        kind: 'episode',
        title: ep.title,
        day: ep.day,
        length: fmtDurationWords(ep.seconds),
        href: `/reports/log/${encodeURIComponent(ep.id)}#listen`,
        hasAudio: true,
      };
      for (const s of ep.seats || []) {
        if (!out.has(s)) out.set(s, info);
      }
    }
    for (const d of days) {
      if (d.broken) continue;
      const hasAudio = Boolean(d.hasAudio || d.hasFreeAudio);
      const len = d.hasAudio && d.audioSeconds !== null && d.audioSeconds !== undefined
        ? fmtDurationWords(d.audioSeconds)
        : d.hasFreeAudio && d.freeAudioSeconds !== null && d.freeAudioSeconds !== undefined
          ? fmtDurationWords(d.freeAudioSeconds)
          : (d.readSeconds ? `${fmtDurationWords(d.readSeconds)} read` : '');
      const info = {
        kind: 'report',
        title: d.title || fmtShortDate(d.day),
        day: d.day,
        length: len,
        href: `/reports/${encodeURIComponent(d.day)}${hasAudio ? '#listen' : ''}`,
        hasAudio,
      };
      for (const list of [d.report || [], d.work || [], d.free || []]) {
        for (const item of list) {
          if (item && item.seat && !out.has(item.seat)) out.set(item.seat, info);
        }
      }
    }
    return out;
  }

  function reportsView({ day = null, showAll = false, includeReplies = false } = {}) {
    const { days, byDay, unplacedBroken } = collectReports(S, store.blobs, reportLabels());
    const stripPrivate = (entry) => {
      if (!entry) return null;
      const { _audioBlob, _freeAudioBlob, ...pub } = entry;
      return includeReplies && pub.ticketId ? { ...pub, replies: reportRepliesOf(pub.ticketId) } : pub;
    };
    if (day !== null && day !== '') {
      if (!isRealCalendarDate(day)) return { found: false };
      const chosen = byDay.get(day);
      if (!chosen) return { found: false };
      const older = days.filter((d) => d.day !== day).map(stripPrivate);
      return {
        found: true,
        requestedDay: day,
        current: stripPrivate(chosen),
        episodes: episodeList({ includeReplies }),
        older,
        showAll: Boolean(showAll),
        totalCount: days.length,
        unplacedBrokenCount: unplacedBroken.length,
      };
    }
    const current = days.length ? stripPrivate(days[0]) : null;
    const older = days.slice(1).map(stripPrivate);
    return {
      found: true,
      requestedDay: null,
      current,
      episodes: episodeList({ includeReplies }),
      older,
      showAll: Boolean(showAll),
      totalCount: days.length,
      unplacedBrokenCount: unplacedBroken.length,
    };
  }

  function reportAudio(day) {
    if (!isRealCalendarDate(day)) return null;
    const { byDay } = collectReports(S, store.blobs, reportLabels());
    const entry = byDay.get(day);
    if (!entry || entry.broken || !entry._audioBlob) return null;
    return { day: entry.day, ...entry._audioBlob };
  }

  function reportFreeAudio(day) {
    if (!isRealCalendarDate(day)) return null;
    const { byDay } = collectReports(S, store.blobs, reportLabels());
    const entry = byDay.get(day);
    if (!entry || !entry._freeAudioBlob) return null;
    return { day: entry.day, ...entry._freeAudioBlob };
  }

  function advisorView(rawId, opts = {}) {
    const id = String(rawId || '').trim().toUpperCase();
    if (!/^[AD]\d+$/.test(id)) return null;
    const at = now();
    for (const t of S.tickets.values()) {
      const openAsk = asksOf(t).find((x) => x.id === id);
      if (openAsk) {
        const { forSeat, againstSeat, recommendSeat, askedRecommend } = askAttribution(t.id, openAsk);
        const allFiles = t.files || [];
        const images = allFiles.filter((f) => /^image\/(png|jpeg|gif|webp)$/.test(f.type));
        const askedAt = Number(openAsk.askedAt || 0);
        const notesSinceAskCount = store.eventsOf(t.id).filter((e) => e.kind === 'note' && e.at >= askedAt).length;
        const out = {
          kind: 'open',
          id: openAsk.id,
          stage: openAsk.to,
          ticket: card(t, openAsk, opts),
          ask: openAsk,
          forSeat,
          againstSeat,
          recommendSeat,
          askedRecommend,
          images,
          otherFilesCount: allFiles.length - images.length,
          previewCount: (t.preview || []).length,
          notesSinceAskCount,
          crew: crewOf(t, [[forSeat, 'asked'], [againstSeat, 'wrote the other side'], [recommendSeat, 'recommends']]),
          nextAskId: nextHumanAskId(openAsk.id),
        };
        return opts && opts.forStation ? sanitizeForStation(out) : out;
      }
      const decided = (t.decisions || []).find((d) => d.approval === id);
      if (decided) {
        return { kind: 'decided', id, ticket: brief(t, at), decision: decided, nextAskId: nextHumanAskId(id) };
      }
      const withdrawn = (t.withdrawn || []).find((w) => w.approval === id);
      if (withdrawn) {
        return { kind: 'withdrawn', id, ticket: brief(t, at), withdrawn, nextAskId: nextHumanAskId(id) };
      }
    }
    return null;
  }

  /* a file as it arrives: {name, type, data} with the bytes in base64. Stored by hash; returns what the event needs. */
  function putFile(f) {
    const no = { ok: false, message: 'a file is sent as {name, type, data}, the data in base64, up to 8 MB' };
    if (!f || typeof f !== 'object' || Array.isArray(f) || typeof f.data !== 'string' || typeof f.name !== 'string' || f.data.length > 12 * 1024 * 1024) return no;
    const buf = Buffer.from(f.data, 'base64');
    if (!buf.length || buf.length > 8 * 1024 * 1024) return no;
    const type = typeof f.type === 'string' && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(f.type) ? f.type : 'application/octet-stream';
    return { ok: true, file: { name: f.name.slice(0, 120) || 'file', type, size: buf.length, sha256: store.blobs.put(buf, now()) } };
  }
  /* A large file arrives as the raw body of one request. mayUpload says, before a byte is read, whether this
   * caller may put a file of this size on this ticket (the same rule an attach is decided by, the board's size
   * limits, and what an own-scope token may see). attachUpload records it once the server has it on disk. */
  const cleanType = (type) => (typeof type === 'string' && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(type.split(';')[0].trim()) ? type.split(';')[0].trim().toLowerCase() : 'application/octet-stream');
  const cleanName = (name) => (typeof name === 'string' && name.isWellFormed() ? name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\\/]/g, '_').trim().slice(0, 120) : '') || 'file';
  function mayUpload(actor, id, size) {
    const no = (status, code, message) => ({ ok: false, status, body: { ok: false, code, message } });
    if (!actor) return no(401, 'no_auth', 'send a seat token as a Bearer token, or sign in');
    if (actor.role === 'reporter') return no(403, 'role', 'a reporter token only fetches backups and reports drills');
    if (actor.role !== 'seat' && actor.role !== 'foreman' && actor.role !== 'human') return no(403, 'role', 'seats, the router and the human attach files');
    // a ticket is named by its T or, for an epic, its E, as everywhere else
    const ref = ticketRef(S, id);
    const t = ref.t && !ref.code ? ref.t : null;
    const own = actor.scope === 'own';
    if (!t || (own && !(t.worker === actor.name || t.reviewer === actor.name || (t.readers || []).includes(actor.name) || t.owner === actor.name || t.workedBy.includes(actor.name)))) return no(404, 'no_ticket', 'no such ticket');
    if (!Number.isInteger(size) || size < 1) return no(411, 'bad_request', 'send the file as the body, with its Content-Length');
    const r = decide(S, actor, { kind: 'attach', ticket: t.id, seq: t.seq, file: { name: 'x', type: 'application/octet-stream', size, sha256: '0'.repeat(64) } }, now(), ctx());
    if (!r.ok) return no(r.code === 'too_large' ? 413 : r.code === 'role' ? 403 : r.code === 'bad_request' ? 400 : 409, r.code, r.message);
    const used = store.blobs.usage().bytes;
    if (used + size > maxFilesBytes) return no(507, 'disk_full', `attached files may take ${(maxFilesBytes / 1073741824).toFixed(1)} GB on this board and ${(used / 1073741824).toFixed(1)} GB is used; this file does not fit. Tell the router.`);
    return { ok: true };
  }
  function attachUpload(actor, id, { name, type, size, sha256: sha }, quiet = false) {
    let r;
    quietNow = quiet === true; // an upload does not pass through api(), so it says for itself whether it is quiet
    try { r = act(actor, { kind: 'attach', ticket: id, file: { name: cleanName(name), type: cleanType(type), size, sha256: sha } }); } finally { quietNow = false; }
    return r.ok ? { status: 200, body: { ok: true, ticket: full(r.ticket), events: r.events.map((e) => e.kind), file: { name: cleanName(name), type: cleanType(type), size, sha256: sha } } }
      : { status: r.code === 'too_large' ? 413 : r.code === 'role' ? 403 : r.code === 'no_ticket' ? 404 : r.code === 'bad_request' ? 400 : 409, body: r };
  }
  /* who may be named on an intake: every seat and foreman with a token, and any box the config maps to its seat */
  function intakeNames() {
    const seats = [...new Set(store.tokens.list().filter((r) => !r.revoked && (r.role === 'seat' || r.role === 'foreman')).map((r) => r.name))].sort();
    const boxes = cfg.boxes && typeof cfg.boxes === 'object' && !Array.isArray(cfg.boxes) ? cfg.boxes : {};
    // the box a seat lives on: what the seat itself last reported with its heartbeat, else what the config says
    const told = new Map(store.seats.list().map((s) => [s.name, s.box]));
    const fixed = cfg.seatBoxes && typeof cfg.seatBoxes === 'object' && !Array.isArray(cfg.seatBoxes) ? cfg.seatBoxes : {};
    const boxOf = (n) => told.get(n) || (typeof fixed[n] === 'string' ? fixed[n] : '') || '';
    const by = new Map();
    for (const n of seats) { const b = boxOf(n); if (!by.has(b)) by.set(b, []); by.get(b).push(n); }
    const groups = [...by].sort((a, b) => (a[0] === '' ? 1 : b[0] === '' ? -1 : a[0].localeCompare(b[0]))).map(([box, list]) => ({ box, seats: list }));
    const leads = {};
    for (const p of S.projects.values()) if (p.lead) leads[p.lead] = leads[p.lead] ? leads[p.lead] + ', ' + p.name : p.name;
    const projects = [...S.projects.keys()].sort((a, b) => rank({ project: a }) - rank({ project: b }) || a.localeCompare(b));
    return { seats, boxes, groups, leads, projects };
  }

  /* --- the API, as a function: (actor, method, path, body) -> {status, body} ----------------------- */
  /* quiet: true in the body of a write tells nobody about it: no seat is woken and nobody is paged. The event
   * itself carries quiet: true, so the record says no one was told. */
  const bad = (status, code, message) => ({ status, body: { ok: false, code, message } });

  /* One shared gate for reading an attached ticket file: used by both /api/tickets/:id/files/:sha256
   * and the on-board viewer/frame addresses so every caller gets the exact same access answer. */
  function readTicketFile(actor, ref, sha256) {
    if (!actor) return bad(401, 'no_auth', 'send a Bearer token or sign in on a browser');
    if (actor.role === 'call_feed') return bad(403, 'role', 'a call_feed token only feeds, clears and reads typed call messages');
    if (actor.role === 'outward') return bad(403, 'role', 'an outward token only reads GET /api/outward');
    if (checkInOnly.has(actor.name) && actor.role !== 'human') return bad(403, 'role', 'this token only posts watcher check-ins');
    if (actor.role === 'collector') return bad(403, 'role', 'a collector token only posts the hub counts, the token counts, box checks, and Claude sign-in dates');
    if (actor.role === 'reporter') return bad(403, 'role', 'a reporter token only fetches backups and records drills');
    if (actor.role === 'viewer') return bad(403, 'role', 'a viewer token only reads tickets, projects and holdings');
    if (actor.role !== 'human' && actor.role !== 'seat' && actor.role !== 'foreman') {
      return bad(403, 'role', 'this token cannot read ticket files');
    }
    const own = actor.scope === 'own';
    const mine = (t) => t.worker === actor.name || t.reviewer === actor.name || (t.readers || []).includes(actor.name) || t.owner === actor.name || t.workedBy.includes(actor.name);
    let decodedRef = String(ref || '');
    try { decodedRef = decodeURIComponent(decodedRef); } catch { decodedRef = ''; }
    const found = ticketRef(S, decodedRef);
    const t = found.t || null;
    if (!t || (own && !mine(t))) return bad(404, 'no_ticket', 'no such ticket');
    if (found.code === 'not_epic') return bad(404, 'not_epic', found.error);
    let decodedSha = String(sha256 || '');
    try { decodedSha = decodeURIComponent(decodedSha); } catch { decodedSha = ''; }
    const f = (t.files || []).find((x) => x.sha256 === decodedSha);
    const w = f ? store.blobs.where(f.sha256) : null;
    if (!w) return bad(404, 'no_file', 'no such file on this ticket');
    return { status: 200, ticket: t, meta: f, ...(w.path ? { file: w.path } : { bytes: w.bytes }), size: w.size, type: f.type, name: f.name };
  }

  function api(actor, method, path, body = {}) {
    quietNow = method === 'POST' && !!body && typeof body === 'object' && body.quiet === true;
    try {
      const out = apiInner(actor, method, path, body);
      if (actor && actor.isStation === true && out && out.body && typeof out.body === 'object') {
        return { ...out, body: sanitizeForStation(out.body) };
      }
      return out;
    } finally { quietNow = false; }
  }
  function apiInner(actor, method, path, body = {}) {
    const bad = (status, code, message) => ({ status, body: { ok: false, code, message } });
    if (!actor) return bad(401, 'no_auth', 'send a seat token as a Bearer token, or sign in');
    if (!body || typeof body !== 'object' || Array.isArray(body)) return bad(400, 'bad_request', 'the body is a JSON object');
    const seg = path.split('?')[0].split('/').filter(Boolean);
    const q = new URLSearchParams(path.includes('?') ? path.slice(path.indexOf('?') + 1) : '');
    if (seg[0] !== 'api') return bad(404, 'not_found', 'no such path');
    // a call_feed token only speaks for the call desk: its feed, typed messages, requests and summary (handled in server.mjs) and touches nothing else
    if (actor.role === 'call_feed') return bad(403, 'role', 'a call_feed token only speaks for the call desk: its feed, typed messages, requests and summary');
    // outward shared lines (GET /api/outward): read-only endpoint, accessible only by an outward token or a lead/foreman/human for preview
    if (seg[1] === 'outward') {
      if (seg.length === 2) {
        if (method !== 'GET') return actor.role === 'outward' ? bad(403, 'role', 'an outward token only reads GET /api/outward') : bad(405, 'bad_method', 'GET required');
        const isLead = actor.role === 'seat' && [...S.projects.values()].some((p) => p.lead === actor.name);
        const mayOutward = actor.role === 'outward' || actor.role === 'human' || actor.role === 'foreman' || isLead;
        if (!mayOutward || (checkInOnly.has(actor.name) && actor.role !== 'human')) {
          return bad(403, 'role', 'only an outward token or a lead may read /api/outward');
        }
        return {
          status: 200,
          outward: true,
          body: buildOutwardPayload(S, store.eventsOf, sharedProjects, now(), {
            onOverflow: (dropped, total) => log(`outward: capped at 40 lines (${dropped} of ${total} dropped, done first)`),
          }),
        };
      }
      if (actor.role === 'outward') return bad(403, 'role', 'an outward token only reads GET /api/outward');
      return bad(404, 'not_found', 'no such path');
    }
    if (actor.role === 'outward') return bad(403, 'role', 'an outward token only reads GET /api/outward');
    // a token an entry marks `only` does check-ins and nothing else, whatever its role may do
    if (checkInOnly.has(actor.name) && actor.role !== 'human' && !(seg[1] === 'watchers' && seg.length === 2 && method === 'POST')) {
      return bad(403, 'role', 'this token only posts watcher check-ins');
    }
    // periodic box watcher check-ins (T457 step 1): handled before role gates and before seats.touch so a seat token
    // reporting for its box never counts as seat presence, heartbeat, lease renewal, or T433 liberty activity
    if (seg[1] === 'watchers' && seg.length === 2 && method === 'POST') {
      if (actor.role === 'viewer') return bad(403, 'role', 'a viewer token only reads tickets, projects and holdings');
      const at = now();
      const c = checkWatcherPost(body, actor, watchersCfg, at);
      if (!c.ok) return bad(c.status, c.code, c.message);
      store.watchers.put(c.row, at);
      const stateKey = `watcher_state_${c.row.key}`;
      if (store.meta.get(stateKey) === 'down' && c.row.ok) {
        store.meta.set(stateKey, 'up');
        watcherNews(c.entry, `${c.row.box}: ${c.row.watcher} is reporting again`);
      }
      return { status: 200, body: { ok: true, watcher: c.row.watcher, box: c.row.box, received: at } };
    }
    // a collector token posts the hub's counts, token counts, box checks, and dates-only Claude auth expiry, and does nothing else
    const collectorMay = method === 'POST' && (((seg[1] === 'hub' || seg[1] === 'usage' || seg[1] === 'claude-auth') && seg.length === 2) || (seg[1] === 'holdings' && seg[2] === 'check' && seg.length === 3));
    if (actor.role === 'collector' && !collectorMay) return bad(403, 'role', 'a collector token only posts the hub counts, the token counts, box checks, and Claude sign-in dates');
    const reporterMay = (seg[1] === 'drills' && method === 'POST')
      || (seg[1] === 'backup' && method === 'GET')
      || (seg[1] === 'wait-items' && seg.length === 2 && method === 'POST');
    if (seg[1] === 'backup' && seg[2] === 'files' && method === 'GET') {
      // the attached files (and crew room pictures), for the machine that keeps the second copy: the list, then each file by its sha256
      if (actor.role !== 'reporter' && actor.role !== 'human') return bad(403, 'role', 'backups are fetched with a reporter token');
      const named = filesOf(store.allEvents(), store.crewRooms ? store.crewRooms.dumpBackup() : []);
      if (seg.length === 3) return { status: 200, body: { ok: true, files: named.map((f) => ({ sha256: f.sha256, size: f.size })) } };
      const f = named.find((x) => x.sha256 === seg[3]);
      const w = f ? store.blobs.where(f.sha256) : null;
      if (!w) return bad(404, 'no_file', 'no such file');
      return { status: 200, ...(w.path ? { file: w.path } : { bytes: w.bytes }), size: w.size, type: 'application/octet-stream', name: f.sha256 };
    }
    if (actor.role === 'reporter' && !reporterMay) return bad(403, 'role', 'a reporter token only fetches backups and records drills');
    // a viewer token is read-only (stage painter, dashboards): GET tickets, one ticket, projects and holdings only; never writes and never counts as a seat
    const viewerMay = method === 'GET' && (
      (seg[1] === 'tickets' && (seg.length === 2 || seg.length === 3)) ||
      (seg[1] === 'projects' && seg.length === 2) ||
      (seg[1] === 'holdings' && seg.length === 2)
    );
    if (actor.role === 'viewer' && !viewerMay) return bad(403, 'role', 'a viewer token only reads tickets, projects and holdings');
    if (actor.role === 'seat' || actor.role === 'foreman') store.seats.touch(actor.name, {}, now());
    const forbidden = new Set(['role', 'own_work', 'own_ask', 'own_reviewer', 'no_grant', 'outside_grant', 'held']);
    const status = (r) => (r.code === 'no_ticket' || r.code === 'no_request' ? 404 : forbidden.has(r.code) ? 403 : r.code === 'bad_request' ? 400 : 409);
    const result = (r) => (r.ok ? { status: 200, body: { ok: true, ticket: r.ticket ? full(r.ticket) : null, events: r.events.map((e) => e.kind) } } : { status: status(r), body: r });
    // a key the verb does not read was dropped: the reply names it, so a misspelt field is seen at once
    const told = (req, out) => { const s = out.body.ok ? strayFields(req) : []; if (s.length) out.body.ignored = s; return out; };

    // a token limited to its own tickets: every other ticket is, to it, a ticket that does not exist
    const own = actor.scope === 'own';
    const mine = (t) => t.worker === actor.name || t.reviewer === actor.name || (t.readers || []).includes(actor.name) || t.owner === actor.name || t.workedBy.includes(actor.name);

    if (seg[1] === 'me' && method === 'GET') return { status: 200, body: { ok: true, name: actor.name, role: actor.role, projects: projectsList(), ...readyFor(actor) } };

    if (seg[1] === 'projects') {
      if (seg.length === 2 && method === 'GET') return { status: 200, body: { ok: true, projects: projectsList() } };
      if (seg.length === 2 && method === 'POST') {
        const r = act(actor, { kind: 'project_set', name: body.name, lead: body.lead });
        return r.ok ? { status: 200, body: { ok: true, project: r.events[0].project } } : { status: status(r), body: r };
      }
    }

    if (seg[1] === 'tickets') {
      if (seg.length === 2 && method === 'GET') {
        let list = [...S.tickets.values()].filter((t) => !own || mine(t));
        for (const k of ['state', 'project', 'worker', 'reviewer']) if (q.get(k) !== null) list = list.filter((t) => String(t[k] ?? '') === q.get(k));
        if (q.get('open') === '1') list = list.filter((t) => OPEN.has(t.state));
        return { status: 200, body: { ok: true, tickets: list.map((t) => brief(t)) } };
      }
      if (seg.length === 2 && method === 'POST') {
        const req = { ...body, kind: 'open' };
        const out = told(req, result(act(actor, req)));
        // done is refused while a ticket has no check, so say it now rather than at the end of the work (not on a gate, which closes itself)
        if (out.body.ok && out.body.ticket && !out.body.ticket.check && !out.body.ticket.gate) out.body.warning = out.body.ticket.goal
          ? `${out.body.ticket.id} has a goal and no check, so done is refused until its lead, the router or the human sets a review or human check: someone reads the answers to its limits`
          : `${out.body.ticket.id} has no check, so done is refused until one is set: its worker may add a commit or ci check, and its lead, the router or the human may set any`;
        return out;
      }
      // a ticket is named by its T, or an epic by its E (T243); a token limited to its own tickets learns nothing from either
      let ref = seg[2] || '';
      try { ref = decodeURIComponent(ref); } catch { ref = ''; }
      const found = ticketRef(S, ref);
      const t = found.t || null;
      if (!t || (own && !mine(t))) return bad(404, 'no_ticket', 'no such ticket');
      if (found.code === 'not_epic') return bad(404, 'not_epic', found.error);
      if (seg.length === 3 && method === 'GET') {
        const evs = store.eventsOf(t.id);
        return { status: 200, body: { ok: true, ticket: full(t), events: eventsFor(actor, t), readsOpen: t.blind === true ? readsOpen(t, evs) : null,
        // a token limited to its own tickets sees only what it was told itself: a wake filed here can name another ticket
        told: toldOf(t.id, { forStation: actor.isStation === true }).filter((w) => !own || w.seat === actor.name) } };
      }
      if (seg.length === 5 && seg[3] === 'files' && method === 'GET') {
        const resFile = readTicketFile(actor, seg[2], seg[4]);
        if (resFile.status !== 200) return resFile;
        return { status: 200, ...(resFile.file ? { file: resFile.file } : { bytes: resFile.bytes }), size: resFile.size, type: resFile.type, name: resFile.name };
      }
      if (seg.length === 6 && seg[3] === 'note' && seg[5] === 'house' && method === 'POST') {
        const seq = Number(seg[4]);
        if (!Number.isInteger(seq) || seq < 1 || String(seq) !== seg[4]) return bad(400, 'bad_request', 'note seq must be a positive integer');
        const noteEv = store.eventsOf(t.id).find((e) => e.seq === seq && e.kind === 'note');
        if (!noteEv || noteEv.audience !== 'shared') return bad(404, 'no_note', 'no such shared note on this ticket');
        const isLead = actor.role === 'seat' && leadOf(S, t.project) === actor.name;
        const isWriter = noteEv.by === actor.name;
        const mayRetract = isWriter || isLead || actor.role === 'foreman' || actor.role === 'human';
        if (!mayRetract) return bad(403, 'role', 'only the note writer, the project lead, the router or the human may take back a shared note');
        const prev = Array.isArray(t.shared_retracted_notes) ? t.shared_retracted_notes : [];
        if (prev.includes(seq)) return { status: 200, body: { ok: true, ticket: full(t), seq, alreadyRetracted: true } };
        const extraCtx = { viaRetractNoteRoute: true, ...(isWriter ? { retractNoteAuthor: actor.name } : {}) };
        const r = act(actor, { kind: 'set', ticket: t.id, fields: { shared_retracted_notes: [...prev, seq] } }, extraCtx);
        if (!r.ok) return { status: status(r), body: r };
        return { status: 200, body: { ok: true, ticket: full(S.tickets.get(t.id)), seq } };
      }
      if (seg.length === 4 && seg[3] === 'attach' && method === 'POST') {
        const p = putFile(body);
        if (!p.ok) return bad(400, 'bad_request', p.message);
        return result(act(actor, { kind: 'attach', ticket: t.id, file: p.file }));
      }
      if (seg.length === 4 && method === 'POST' && VERBS[seg[3]]) {
        const req = { ...body, kind: VERBS[seg[3]], ticket: t.id };
        if (actor && actor.isStation === true && req.kind === 'note' && (req.audience === 'shared' || req.call === true)) {
          return bad(403, 'station', 'Do this on your own screen.');
        }
        if (req.kind === 'defer_approval') {
          if (body.clear === true || actor.role === 'human') {
            const res = resolveDefer(body, now());
            if (!res.ok) return bad(400, 'bad_request', res.message);
            delete req.preset;
            delete req.date;
            delete req.until;
            delete req.when;
            delete req.label;
            delete req.clear;
            Object.assign(req, res.fields);
          } else {
            delete req.preset;
            delete req.date;
          }
        }
        if (req.kind === 'request_approval' && body.expiresInMinutes !== undefined && body.expiresInMinutes !== null) {
          const m = body.expiresInMinutes;
          if (!Number.isFinite(m) || m < 5 || m > 60 * 24 * 30) return bad(400, 'bad_request', 'expiresInMinutes is a number from 5 to 43200, or left out for an ask that never expires');
          req.expiresAt = now() + m * MIN;
        }
        const out = told(req, result(act(actor, req)));
        if (out.body.ok && req.kind === 'block' && actor.role !== 'human' && namesHim(req.reason)) {
          out.body.hint = `This block says it waits on ${store.human.names()[0] || 'the human'}. A block does not reach his short list. If it needs his answer, ask (POST /api/tickets/${t.id}/ask with options); if it needs his hands (a key, a file, a setting), ask with action: true, a to-do. He sees blocked tickets that name him under "Blocked on you", but nothing there pages him.`;
        }
        return out;
      }
      return bad(404, 'not_found', 'no such ticket action');
    }

    if (seg[1] === 'next' && seg.length === 2) {
      if (!mayNext(actor)) return bad(403, 'role', 'the card on top of his page is chosen by the foreman, by the human, or by a seat named in nextSeats');
      if (method === 'POST') {
        const id = body.approval;
        if (id !== null && (typeof id !== 'string' || !/^[AD]\d+$/.test(id))) return bad(400, 'bad_request', 'approval is the id of an ask or to-do that is with him (A12 or D12), or null for none');
        if (id !== null && ![...waiting(), ...todos()].some((x) => x.a && x.a.id === id)) return bad(409, 'not_with_him', `${id} is not an open ask or to-do on his page`);
        setNext(actor, id);
      } else if (method !== 'GET') return bad(405, 'bad_method', 'GET or POST');
      const n = nextChoice();
      return { status: 200, body: { ok: true, next: n ? { approval: n.approval, ticket: n.item.t.id, by: n.by, at: n.at } : null } };
    }

    if (seg[1] === 'intake') {
      // the human hands something in: text, images or files, for a named seat or box, or for nobody named
      if (actor.role !== 'human') return bad(403, 'role', 'intake is how the human hands something in; a seat opens a ticket');
      const who = intakeNames();
      if (method === 'GET') return { status: 200, body: { ok: true, ...who } };
      if (method !== 'POST') return bad(404, 'not_found', 'no such path');
      const said = typeof body.text === 'string' && body.text.isWellFormed() ? body.text.trim() : '';
      const files = Array.isArray(body.files) ? body.files : [];
      if (!said && !files.length) return bad(400, 'bad_request', 'say something or add a file');
      if (files.length > 10) return bad(400, 'bad_request', 'at most ten files at a time');
      let to = typeof body.to === 'string' ? body.to.trim() : '';
      if (to && Object.hasOwn(who.boxes, to)) to = String(who.boxes[to]);
      if (to && !who.seats.includes(to)) return bad(400, 'bad_request', `no seat or box named "${to.slice(0, 40)}". Known: ${[...who.seats, ...Object.keys(who.boxes)].sort().join(', ')}`);
      // a project he picked: it lands there, and with no seat named it goes to that project's lead
      const wanted = typeof body.project === 'string' ? body.project.trim() : '';
      if (wanted && !S.projects.has(wanted)) return bad(400, 'bad_request', `no project named "${wanted.slice(0, 40)}". Known: ${who.projects.join(', ')}`);
      // (a lead the board has no seat for cannot take it either, so it goes on to the router)
      if (!to && wanted) { const l = S.projects.get(wanted).lead; to = l && seatNames().includes(l) ? l : ''; }
      if (!to) to = foremen()[0] || '';
      if (!to) return bad(409, 'no_foreman', 'there is no router to take it; name a seat');
      const put = files.map(putFile);
      const badFile = put.find((x) => !x.ok);
      if (badFile) return bad(400, 'bad_request', badFile.message);
      if (said.length > 2000) put.push(putFile({ name: 'what-you-wrote.txt', type: 'text/plain', data: Buffer.from(said, 'utf8').toString('base64') }));
      // it lands in the project its receiver leads, or in the intake project the foreman sorts
      const led = [...S.projects.values()].find((p) => p.lead === to);
      const project = wanted || (led ? led.name : (typeof cfg.intakeProject === 'string' && cfg.intakeProject ? cfg.intakeProject : 'Intake'));
      if (!S.projects.has(project)) { const p = act(actor, { kind: 'project_set', name: project, lead: null }); if (!p.ok) return { status: status(p), body: p }; }
      const first = said.split(/[\r\n\u2028\u2029]/)[0].replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ').trim();
      const title = (first || 'From you: ' + cleanName(put[0].file.name)).slice(0, 200);
      const r = act(actor, { kind: 'open', title, why: said.slice(0, 2000), project, worker: to, labels: ['intake'], check: { kind: 'human', mode: 'ack' } });
      if (!r.ok) return { status: status(r), body: r };
      for (const p of put) act(actor, { kind: 'attach', ticket: r.ticket.id, file: p.file });
      return { status: 200, body: { ok: true, ticket: full(S.tickets.get(r.ticket.id)), to } };
    }

    if (seg[1] === 'approvals' && method === 'GET') {
      const at = now();
      return {
        status: 200,
        body: {
          ok: true,
          waiting: waiting(at).concat(todos(at)).filter((x) => !own || mine(x.t)).map((x) => ({ ...full(x.t), ...(x.a ? { approval: x.a } : {}) })),
          deferred: deferred(at).filter((x) => !own || mine(x.t)).map((x) => ({ ...full(x.t), approval: x.a })),
        },
      };
    }

    if (seg[1] === 'grants') {
      const out = (r, okBody) => (r.ok ? { status: 200, body: okBody(r) } : { status: status(r), body: r });
      if (seg.length === 2 && method === 'GET') return { status: 200, body: { ok: true, grants: [...S.grants.values()] } };
      if (seg.length === 2 && method === 'POST') return out(act(actor, { kind: 'grant_create', kindName: body.kind, scope: body.scope, ends: body.ends }), (r) => ({ ok: true, grant: r.events[0].grant }));
      if (seg.length === 4 && seg[3] === 'end' && method === 'POST') return out(act(actor, { kind: 'grant_end', grant: seg[2] }), () => ({ ok: true }));
    }

    if (seg[1] === 'days') {
      // a seat reads and writes only its own days; the human reads every seat's
      const mineOnly = actor.role !== 'human';
      if (seg.length === 2 && method === 'GET') {
        const list = [...S.days.values()].filter((d) => !mineOnly || d.seat === actor.name);
        const dates = [...new Set(list.map((d) => d.date))].sort().reverse();
        return { status: 200, body: { ok: true, dates: dates.map((date) => ({ date, seats: list.filter((d) => d.date === date).map((d) => d.seat).sort() })) } };
      }
      if (seg.length === 3 && method === 'GET') {
        const v = daysView(seg[2]);
        return { status: 200, body: { ok: true, date: v.date, days: v.days.filter((d) => !mineOnly || d.seat === actor.name) } };
      }
      if (seg.length === 3 && (method === 'PUT' || method === 'POST')) {
        const req = { ...body, kind: 'day_set', date: seg[2] };
        const r = act(actor, req);
        return told(req, r.ok ? { status: 200, body: { ok: true, day: S.days.get(actor.name + '/' + seg[2]) } } : { status: status(r), body: r });
      }
      return bad(404, 'not_found', 'no such days path');
    }

    if (seg[1] === 'holdings') {
      const out = (req, okBody) => { const r = act(actor, req); return told(req, r.ok ? { status: 200, body: okBody(r) } : { status: status(r), body: r }); };
      if (seg.length === 2 && method === 'GET') {
        const v = holdingsView();
        // a token limited to its own work sees only what it holds and requests itself
        const keep = (h) => !own || h.holder === actor.name;
        const queues = own
          ? v.queues
              .map((q) => ({
                ...q,
                heldBy: q.heldBy && q.heldBy.holder === actor.name ? q.heldBy : null,
                lastReorder: null,
                requests: q.requests.filter((r) => r.seat === actor.name),
              }))
              .filter((q) => q.heldBy || q.requests.length)
          : v.queues;
        return { status: 200, body: { ok: true, at: v.at, held: v.held.filter(keep), recent: v.recent.filter(keep), queues } };
      }
      if (seg.length === 3 && seg[2] === 'check' && method === 'POST') {
        if (actor.role !== 'collector') return bad(403, 'role', 'box checks are posted by a collector token');
        const c = checkBoxReading(body, actor.name, now());
        if (!c.ok) return bad(400, 'bad_request', c.message);
        const prev = store.boxChecks.get(c.check.resource);
        if (prev && prev.at > c.check.at) return bad(409, 'stale', `the board holds a newer check for ${c.check.resource} (${new Date(prev.at).toISOString()})`);
        store.boxChecks.put(c.check, now());
        const queueAction = advanceHoldQueue(c.check.resource, now());
        return { status: 200, body: { ok: true, check: c.check, queueAction } };
      }
      if (seg.length === 3 && seg[2] === 'requests' && method === 'POST') {
        if (own && body.ticket !== undefined && body.ticket !== null) {
          const ref = ticketRef(S, body.ticket);
          if (!ref.t || ref.code || !mine(ref.t)) return bad(400, 'bad_request', 'no such ticket');
        }
        const req = { ...body, kind: 'hold_request' };
        const r = act(actor, req);
        if (!r.ok) return told(req, { status: status(r), body: r });
        const made = S.holdRequests.get(r.events[0].request.id);
        const queueAction = advanceHoldQueue(made.resource, now());
        const latest = S.holdRequests.get(made.id);
        return told(req, { status: 200, body: { ok: true, request: latest, queueAction, ...(latest.holdingId ? { holding: S.holdings.get(latest.holdingId) } : {}) } });
      }
      if (seg.length === 5 && seg[2] === 'requests' && method === 'POST') {
        const reqId = seg[3];
        if (seg[4] === 'withdraw') return out({ ...body, kind: 'hold_withdraw', request: reqId }, () => ({ ok: true, request: S.holdRequests.get(reqId) }));
        if (seg[4] === 'refuse') return out({ ...body, kind: 'hold_refuse', request: reqId }, () => ({ ok: true, request: S.holdRequests.get(reqId) }));
        if (seg[4] === 'move-end') return out({ ...body, kind: 'hold_reorder', request: reqId, toEnd: true }, (r) => ({ ok: true, resource: r.events[0].resource, order: r.events[0].order }));
      }
      if (seg.length === 5 && seg[2] === 'queues' && method === 'POST') {
        let resource = '';
        try { resource = decodeURIComponent(seg[3]); } catch { resource = ''; }
        if (seg[4] === 'reorder') return out({ ...body, kind: 'hold_reorder', resource }, (r) => ({ ok: true, resource: r.events[0].resource, order: r.events[0].order }));
        if (seg[4] === 'pause') {
          const req = { ...body, kind: 'hold_queue_pause', resource };
          const r = act(actor, req);
          if (!r.ok) return told(req, { status: status(r), body: r });
          const queueAction = !r.events[0].paused ? advanceHoldQueue(r.events[0].resource, now()) : { action: 'paused' };
          return told(req, { status: 200, body: { ok: true, queue: S.holdQueues.get(r.events[0].resource), queueAction } });
        }
      }
      if (seg.length === 2 && method === 'POST') return out({ ...body, kind: 'hold_grant' }, (r) => ({ ok: true, holding: S.holdings.get(r.events[0].holding.id) }));
      if (seg.length === 4 && method === 'POST' && seg[3] === 'extend') {
        return out({ ...body, kind: 'hold_extend', holding: seg[2] }, () => ({ ok: true, holding: S.holdings.get(seg[2]) }));
      }
      if (seg.length === 4 && method === 'POST' && seg[3] === 'close') {
        const req = { ...body, kind: 'hold_close', holding: seg[2] };
        const r = act(actor, req);
        if (!r.ok) return told(req, { status: status(r), body: r });
        const h = S.holdings.get(seg[2]);
        const queueAction = advanceHoldQueue(h.resource, now());
        return told(req, { status: 200, body: { ok: true, holding: h, queueAction } });
      }
      return bad(404, 'not_found', 'no such holdings path');
    }

    if (seg[1] === 'hub' && seg.length === 2) {
      if (method === 'POST') {
        if (actor.role !== 'collector') return bad(403, 'role', 'the hub counts are posted by the collector');
        const c = checkSnapshot(body, now());
        if (!c.ok) return bad(400, 'bad_request', c.message);
        const prev = store.hub.get();
        if (prev && prev.at > c.snap.at) return bad(409, 'stale', `the board holds counts to ${new Date(prev.at).toISOString()}, later than these`);
        store.hub.put(c.snap, now());
        return { status: 200, body: { ok: true, at: c.snap.at, hours: c.snap.hours.length, open: c.snap.open.length } };
      }
      if (method === 'GET') {
        if (own) return bad(403, 'role', 'a token limited to its own tickets does not read the hub counts');
        const w = q.get('window') || '24h';
        if (!Object.hasOwn(WINDOWS, w)) return bad(400, 'bad_request', `window is one of ${Object.keys(WINDOWS).join(', ')}`);
        return { status: 200, body: { ok: true, ...hubView(store.hub.get(), WINDOWS[w], now()) } };
      }
    }

    if (seg[1] === 'usage' && seg.length === 2) {
      if (method === 'POST') {
        if (actor.role !== 'collector') return bad(403, 'role', 'the token counts are posted by the collector');
        const c = checkPost(body, now(), Array.isArray(cfg.usageNever) ? cfg.usageNever : []);
        if (!c.ok) return bad(400, 'bad_request', c.message);
        // each box on its own: an older count for a box never replaces a newer one, and the others still land
        const stored = [], older = [];
        for (const b of c.boxes) {
          const prev = store.usage.get(b.box);
          if (prev && prev.at > b.at) older.push(b.box); else { store.usage.put(b, now()); stored.push(b.box); }
        }
        return { status: 200, body: { ok: true, stored, older } };
      }
      if (method === 'GET') {
        if (own) return bad(403, 'role', 'a token limited to its own tickets does not read the token counts');
        return { status: 200, body: { ok: true, ...usageOf() } };
      }
    }

    if (seg[1] === 'claude-auth') {
      if (seg.length === 2 && method === 'POST') {
        if (actor.role !== 'collector') return bad(403, 'role', 'Claude sign-in dates are posted by a collector token');
        const allowedFor = (boxCfg) => {
          const expected = boxCfg.collector || claudeAuthCfg.collector;
          return !expected || actor.name === expected;
        };
        if (claudeAuthCfg.boxes.size === 0) {
          if (claudeAuthCfg.collector && actor.name !== claudeAuthCfg.collector) {
            return bad(403, 'role', 'only the configured claudeAuth.collector token may post Claude sign-in dates');
          }
        } else {
          let canPostAny = false;
          for (const boxCfg of claudeAuthCfg.boxes.values()) {
            if (allowedFor(boxCfg)) { canPostAny = true; break; }
          }
          if (!canPostAny) {
            return bad(403, 'role', 'only a configured claudeAuth collector token may post Claude sign-in dates');
          }
        }
        const c = checkStatusPost(body, now(), { allowedBoxes: claudeAuthCfg.boxes });
        if (!c.ok) return bad(400, 'bad_request', c.message);
        for (const b of c.boxes) {
          const boxCfg = claudeAuthCfg.boxes.get(b.box);
          if (!boxCfg || !allowedFor(boxCfg)) {
            return bad(403, 'role', 'this collector token may not post Claude sign-in dates for that box');
          }
        }
        const atNow = now();
        const stored = [];
        const older = [];
        for (const b of c.boxes) {
          const prev = store.claudeAuth.get(b.box);
          if (prev && prev.checkedAt > b.checkedAt) {
            older.push(b.box);
            continue;
          }
          const keepRenewed = prev && Number.isFinite(prev.renewedAt) && b.loggedIn && Number.isFinite(b.expiresAt) && b.expiresAt === prev.expiresAt;
          store.claudeAuth.put({
            ...b,
            ...(keepRenewed ? { renewedAt: prev.renewedAt, previousExpiresAt: prev.previousExpiresAt } : {}),
          }, atNow);
          stored.push(b.box);
        }
        return { status: 200, body: { ok: true, stored, older } };
      }
      if (seg.length === 2 && method === 'GET') {
        if (actor.role !== 'human') return bad(403, 'role', 'Claude sign-in status and renewal are for the signed-in human only');
        return { status: 200, body: { ok: true, ...claudeAuthOf() } };
      }
      if (actor.role !== 'human') return bad(403, 'role', 'Claude sign-in renewal is for the signed-in human only');
      return bad(404, 'not_found', 'no such claude-auth path');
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
      if (method === 'POST' && seg[2] === 'ack') {
        const ackAt = now();
        const upTo = Number.isFinite(body.upTo) ? body.upTo : 0;
        const acked = store.inbox.ack(actor.name, upTo, ackAt);
        if (acked > 0) {
          if (backupAlertSeats) {
            let changed = false;
            for (const entry of Object.values(backupAlerts)) {
              if (entry.reachedAt) continue;
              const rows = store.inbox.byIds(entry.inboxIds || []);
              if (rows.some((r) => r.acked !== null)) { entry.reachedAt = ackAt; changed = true; }
            }
            if (changed) saveBackupAlerts();
          }
          notifyListeners();
        }
        return { status: 200, body: { ok: true, acked } };
      }
    }

    if (seg[1] === 'seats' && method === 'GET') return { status: 200, body: { ok: true, seats: exceptions().seats.filter((s) => !own || s.name === actor.name) } };

    if ((seg[1] === 'exceptions' || seg[1] === 'stats' || seg[1] === 'wakes' || seg[1] === 'watchers') && method === 'GET') {
      if (actor.role !== 'human' && actor.role !== 'foreman') return bad(403, 'role', 'this view is the human\'s and the router\'s');
      if (seg[1] === 'stats') return { status: 200, body: { ok: true, ...stats(now() - num(Number(q.get('days')), 7) * DAY) } };
      if (seg[1] === 'wakes') return { status: 200, body: { ok: true, ...wakeQueue() } };
      if (seg[1] === 'watchers') return { status: 200, body: { ok: true, watchers: watchersView(now()) } };
      const ex = exceptions();
      if (actor.role !== 'human') delete ex.claudeAuth;
      return { status: 200, body: { ok: true, ...ex } };
    }

    if (seg[1] === 'backup' && method === 'GET') {
      // the whole record, for the machine that keeps the second copy: a reporter token or the human, never a seat
      if (actor.role !== 'reporter' && actor.role !== 'human') return bad(403, 'role', 'backups are fetched with a reporter token');
      return { status: 200, text: exportBackup(store, now()).text };
    }

    if (seg[1] === 'wait-items' && seg.length === 2 && method === 'POST') {
      if (actor.role !== 'reporter' && actor.role !== 'human') return bad(403, 'role', 'wait items are posted with a reporter token');
      const c = checkWaitItemsPost(body, now());
      if (!c.ok) return bad(400, 'bad_request', c.message);
      if (!waitAlarmCfg || !waitAlarmCfg.boxes.some((b) => b.box === c.report.box)) {
        return bad(400, 'bad_request', `unknown wait-alarm box "${c.report.box}"`);
      }
      const seatSet = new Set(knownSeats());
      const humanSet = new Set(store.human.names());
      for (const item of c.report.items) {
        if (item.lead && (humanSet.has(item.lead) || !seatSet.has(item.lead))) {
          item.lead = null;
        }
      }
      store.meta.set('wait_items:' + c.report.box, JSON.stringify(c.report));
      let knownBoxes = [];
      try { knownBoxes = JSON.parse(store.meta.get('wait_items_boxes') || '[]'); } catch { knownBoxes = []; }
      if (!Array.isArray(knownBoxes)) knownBoxes = [];
      if (!knownBoxes.includes(c.report.box)) {
        knownBoxes.push(c.report.box);
        store.meta.set('wait_items_boxes', JSON.stringify(knownBoxes));
      }
      return { status: 200, body: { ok: true, box: c.report.box, count: c.report.items.length } };
    }

    if (seg[1] === 'drills' && method === 'POST') {
      // a drill is the second machine's word, never a seat's or the foreman's
      if (actor.role !== 'reporter' && actor.role !== 'human') return bad(403, 'role', 'drills are recorded with a reporter token');
      if (body.kind !== 'restore') return bad(400, 'bad_request', 'kind must be restore');
      let detail = {};
      try { detail = JSON.parse(JSON.stringify(body.detail ?? {}).slice(0, 2000)); } catch { detail = { note: 'detail too large to keep' }; }
      if (body.every !== undefined && !(Number.isInteger(body.every) && body.every >= 1 && body.every <= 168)) return bad(400, 'bad_request', 'every is how often this copy runs, in whole hours from 1 to 168');
      const kept = { ...(detail && typeof detail === 'object' && !Array.isArray(detail) ? detail : {}), by: actor.name };
      if (body.every !== undefined) kept.every = body.every; else delete kept.every;
      const at = now();
      store.drills.record('restore', body.pass === true, kept, at);
      if (body.pass !== true) {
        const errPart = typeof kept.error === 'string' && kept.error.trim() ? `: ${kept.error.trim().slice(0, 160)}` : '';
        if (backupAlertSeats) {
          raiseBackupAlert(actor.name, 'drill', `${actor.name}: restore check failed (unproven copy)${errPart}`, at);
        } else {
          problem('restore', 'A backup restore drill failed');
        }
      } else if (backupAlertSeats) {
        healBackupAlert(actor.name, `${actor.name}: restore check passed (recovered and green again)`, at);
      }
      return { status: 200, body: { ok: true } };
    }
    return bad(404, 'not_found', 'no such path');
  }

  /* --- the clock ---------------------------------------------------------------------------------- */
  async function deliver() {
    const at = now();
    roomWakeTimes = roomWakeTimes.filter((ts) => ts > at - wakeRoomWindowMs);
    let triedHub = false;
    let confirmedHubDown = false;
    let recoveredOutage = null;
    if (dm) {
      const raw = store.inbox.undelivered();
      // Drop obsolete work-start wakes (closed tickets, or day-idle nudges whose ticket is no longer idle; T284)
      const obsoleteIds = [];
      const live = [];
      for (const i of raw) {
        if (obsoleteWake(i, at)) obsoleteIds.push(i.id);
        else if (!watcherWaits(i, at)) live.push(i);
      }
      if (obsoleteIds.length) {
        store.inbox.markDelivered(obsoleteIds, at);
        store.inbox.settle(obsoleteIds.map((id) => [id, 0]));
      }
      const plan = planPacedWakes(live, {
        S, now: at, lastSent: lastWake, roomSent: roomWakeTimes, busySeats: busySeatsAt(at),
        projectOrder, gapMs: wakeGap, settleMs: wakeSettle, maxWaitMs: wakeGap,
        roomCap: wakeRoomCap, roomWindowMs: wakeRoomWindowMs, maxItemsPerDm: wakeMaxItems,
      });
      const attemptSend = async (g) => {
        triedHub = true;
        lastWake.set(g.key, at); // a failed send also waits out the gap before it is tried again
        try {
          const handed = await dm(g.key, wakeText(g.items, cfg.publicUrl));
          roomWakeTimes.push(at); // only successful sends consume room-wide wake slots
          const owed = handed === 0 ? g.items.filter((i) => i.kind === 'watcher') : [];
          const delivered = g.items.filter((i) => !owed.includes(i));
          const deliveredIds = delivered.map((i) => i.id);
          store.inbox.markDelivered(deliveredIds, at);
          if (backupAlertSeats && handed !== 0 && deliveredIds.length) {
            const idSet = new Set(deliveredIds);
            let changed = false;
            for (const entry of Object.values(backupAlerts)) {
              if (!entry.reachedAt && (entry.inboxIds || []).some((id) => idSet.has(id))) {
                entry.reachedAt = at;
                changed = true;
              }
            }
            if (changed) saveBackupAlerts();
          }
          if (delivered.some((i) => i.kind === 'decided')) notifyListeners();
          if (owed.length) { watcherRetryAt.set(g.key, at + WATCHER_RETRY); log(g.key + ' is away; its watcher news stays owed'); }
          else if (handed !== 0) watcherRetryAt.delete(g.key); // a wake nobody got says nothing about the seat being back
          wakeFails.delete(g.key);
          hubFailedSeats.delete(g.key);
          const rec = recordHubUp(at);
          if (rec && !recoveredOutage) recoveredOutage = rec;
          return 'ok';
        } catch (err) {
          // Per-seat / per-message 4xx refusals (e.g. 400 unknown seat, 413 payload too large) mean the hub
          // itself is up; only those count toward giving up on that seat. 401/403 (auth), 408/429/5xx,
          // timeouts, and network errors are hub-level failures and never spend tries.
          if (isPerSendRefusal(err)) {
            const rec = recordHubUp(at);
            if (rec && !recoveredOutage) recoveredOutage = rec;
            const n = (wakeFails.get(g.key) || 0) + 1;
            wakeFails.set(g.key, n);
            log('wake failed for ' + g.key + ': ' + err.message);
            if (n >= 5) { // a name or message the hub will not take: stop sending; the items still wait in the seat's inbox
              const gaveUp = g.items.filter((i) => i.kind !== 'watcher');
              store.inbox.markGaveUp(gaveUp.map((i) => i.id), at);
              if (gaveUp.some((i) => i.kind === 'decided')) notifyListeners();
              watcherRetryAt.set(g.key, at + WATCHER_RETRY); // never given up on: tried again, less often
              wakeFails.delete(g.key);
              log('gave up waking ' + g.key + ' after 5 tries; its items stay in its inbox');
            }
            return 'bad_seat';
          }
          confirmedHubDown = true;
          hubFailedSeats.add(g.key);
          recordHubDown(at, err);
          if (g.items.every((i) => i.kind === 'watcher')) {
            watcherRetryAt.set(g.key, at + WATCHER_RETRY); // watcher news backs off to 30 min instead of hammering a down hub
          }
          if (isAuthRefusal(err && err.status)) {
            log('wake failed for ' + g.key + ': ' + err.message + ' (board token rejected by hub; waiting, not giving up)');
          } else {
            log('wake failed for ' + g.key + ': ' + err.message + ' (hub unreachable; waiting, not giving up)');
          }
          return 'hub_down';
        }
      };
      for (const g of plan.sendNow) {
        const outcome = await attemptSend(g);
        if (outcome === 'hub_down') break; // do not stall the tick trying more seats against a dead hub
      }
      // Before paging for a >= afterMs outage, the board MUST verify on this tick that the hub is still
      // failing: try a waiting wake if one exists, otherwise ask the hub a harmless read-only GET /roster.
      if (hubOutageCfg && ntfy && !pagesQuiet(at) && hubOutage.downSince !== null && hubOutage.pagedAt === null
          && at - hubOutage.downSince >= hubOutageCfg.afterMs && !triedHub) {
        let probedViaWake = false;
        if (live.length > 0) {
          const probePlan = planPacedWakes(live, {
            S, now: at, lastSent: new Map(), roomSent: roomWakeTimes, busySeats: busySeatsAt(at),
            projectOrder, gapMs: wakeGap, settleMs: 0, maxWaitMs: wakeGap,
            roomCap: Math.max(1, wakeRoomCap), roomWindowMs: wakeRoomWindowMs, maxItemsPerDm: wakeMaxItems,
          });
          if (probePlan.sendNow.length > 0) {
            probedViaWake = true;
            await attemptSend(probePlan.sendNow[0]);
          }
        }
        if (!probedViaWake && typeof dm.probe === 'function') {
          triedHub = true;
          try {
            await dm.probe();
            const rec = recordHubUp(at);
            if (rec && !recoveredOutage) recoveredOutage = rec;
          } catch (err) {
            confirmedHubDown = true;
            recordHubDown(at, err);
          }
        }
      }
      // If a long outage just ended, tell only the configured recovery seats (never the phone).
      if (recoveredOutage && hubOutageCfg) {
        const targets = hubOutageCfg.notifyBack !== null ? hubOutageCfg.notifyBack : foremen();
        const backText = formatOutageBack(recoveredOutage.downSince, at, recoveredOutage.lastStatus);
        const body = wakeText([{ ticket: null, kind: 'hub_back', text: backText }], cfg.publicUrl);
        for (const seat of targets) {
          try {
            await dm(seat, body);
          } catch (err) {
            // If the hub flapped right back down, keep the notice in the seat's inbox for the next recovery.
            store.inbox.push(seat, { ticket: null, kind: 'hub_back', text: backText }, at);
            if (!isPerSendRefusal(err)) recordHubDown(at, err);
            log('hub-back notice failed for ' + seat + ': ' + err.message);
          }
        }
      }
    }
    if (!ntfy) return;
    // inside his quiet hours nothing is sent. Nothing is dropped either: the page that is owed stays owed (it is in
    // the record) and problems stay queued, so both go out on the first tick after the window ends
    if (pagesQuiet(at)) return;
    // Hub outage page: once per outage after afterMs of continuous silence, outside quiet hours, ONLY if confirmed down this tick.
    if (confirmedHubDown && hubOutageCfg && hubOutage.downSince !== null && hubOutage.pagedAt === null
        && at - hubOutage.downSince >= hubOutageCfg.afterMs) {
      try {
        const pg = formatOutagePage(hubOutage.downSince, hubOutage.lastStatus);
        await ntfy({
          title: pg.title,
          message: pg.message,
          priority: 4,
          tags: 'warning',
          click: cfg.publicUrl || '',
        });
        hubOutage.pagedAt = at;
        saveHubOutage();
      } catch (err) { log('page failed: ' + err.message); }
    }
    // Two-seat backup & missing-file escalations (checked live outside quiet hours so healed overnight issues drop silently).
    if (backupAlertSeats) {
      for (const [key, entry] of Object.entries(backupAlerts)) {
        // 2h hub-down / unreachable-seats escalation: handed to nobody (delivered_to: 0) does NOT count as reached;
        // a seat counts as reached only when the hub handed it to a live listener (reachedAt) or the seat acked its inbox.
        if (!entry.hubEscalatedAt && at - entry.since >= 2 * HOUR) {
          const rows = store.inbox.byIds(entry.inboxIds || []);
          const reachedAny = Boolean(entry.reachedAt) || rows.some((r) => r.acked !== null);
          if (!reachedAny) {
            try {
              await ntfy({
                title: 'Backup alert (seats unreachable)',
                message: `Could not reach either seat for ${key} in 2 h: ${entry.text}`,
                priority: 4,
                tags: 'warning',
                click: cfg.publicUrl || '',
              });
              entry.hubEscalatedAt = at;
              saveBackupAlerts();
            } catch (err) { log('page failed: ' + err.message); }
          }
        }
        // Still-red escalation: 4h for missing attached files, 24h for backup/restore drills.
        const redWait = entry.kind === 'files' ? 4 * HOUR : DAY;
        if (!entry.redEscalatedAt && at - entry.since >= redWait) {
          try {
            await ntfy({
              title: entry.kind === 'files' ? 'Missing attached files' : 'Backup needs attention',
              message: entry.text,
              priority: 4,
              tags: 'warning',
              click: cfg.publicUrl || '',
            });
            entry.redEscalatedAt = at;
            saveBackupAlerts();
          } catch (err) { log('page failed: ' + err.message); }
        }
      }
    }
    // problems and decisions are separate notices with separate gaps, so neither can crowd the other out
    if (urgent.length && (lastUrgent === undefined || at - lastUrgent >= pageGap)) {
      const lines = urgent; urgent = []; lastUrgent = at;
      try {
        await ntfy({ title: lines.length === 1 ? lines[0] : `${lines.length} board problems`, message: lines.join('; '), priority: 4, tags: 'warning', click: cfg.publicUrl || '' });
      } catch (err) { urgent = lines.concat(urgent); log('page failed: ' + err.message); }
      keepUrgent();
    }
    if (pageWanted() && (lastPage === undefined || at - lastPage >= pageGap)) {
      const w = waiting();
      if (!w.length) { wantPage(false); return; }
      lastPage = at;
      try {
        const { title, message } = pageText(w.map((x) => ({ project: x.t.project || 'no project' })));
        await ntfy({ title, message, priority: 3, tags: 'ballot_box_with_check', click: cfg.publicUrl || '' });
        wantPage(false);
      } catch (err) { log('page failed: ' + err.message); }
    }
    const claudeDue = claudeAuthOf(at).due;
    if (claudeDue.length) {
      const lastClaudePage = Number(store.meta.get('claude_auth_last_page') || 0);
      if (!lastClaudePage || at - lastClaudePage >= DAY) {
        const anyRenew = claudeDue.some((b) => b.canRenew);
        try {
          await ntfy({
            title: claudeDue.length === 1 ? '1 Claude sign-in needs renewal' : `${claudeDue.length} Claude sign-ins need renewal`,
            message: claudeDue.length === 1
              ? (anyRenew ? 'One box expires soon. Open the board on your phone to renew.' : 'One box expires soon. Open the board to check.')
              : (anyRenew ? `${claudeDue.length} boxes expire soon. Open the board on your phone to renew.` : `${claudeDue.length} boxes expire soon. Open the board to check.`),
            priority: 3,
            tags: 'key',
            click: cfg.publicUrl || '',
          });
          store.meta.set('claude_auth_last_page', String(at));
        } catch (err) { log('page failed: ' + err.message); }
      }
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
      const keep = num(cfg.backupKeep, 14);
      const old = readdirSync(cfg.backupDir).filter((f) => /^muster-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().reverse().slice(keep);
      for (const f of old) unlinkSync(join(cfg.backupDir, f));
      // each attached file once, by its sha256, beside the nightly files; never pruned, since any kept backup may name it
      const filesDir = join(cfg.backupDir, 'files');
      mkdirSync(filesDir, { recursive: true });
      const have = new Set(readdirSync(filesDir));
      let wrote = 0; let lost = 0;
      const namedFiles = filesOf(store.allEvents(), store.crewRooms ? store.crewRooms.dumpBackup() : []);
      for (const f of namedFiles) {
        // a kept copy is trusted by its bytes, not its name: one that no longer hashes to its name is written again
        if (have.has(f.sha256) && sha256OfFile(join(filesDir, f.sha256)) === f.sha256) continue;
        const w = store.blobs.where(f.sha256);
        if (!w) { lost += 1; continue; }
        if (w.path) copyFileSync(w.path, join(filesDir, f.sha256 + '.tmp')); else writeFileSync(join(filesDir, f.sha256 + '.tmp'), w.bytes);
        renameSync(join(filesDir, f.sha256 + '.tmp'), join(filesDir, f.sha256)); wrote += 1;
      }
      if (lost) {
        const msg = `${lost} attached file${lost === 1 ? ' is' : 's are'} named in the log but missing from the board`;
        if (backupAlertSeats) raiseBackupAlert('files', 'files', msg, at);
        else problem('files', msg);
      } else if (backupAlertSeats) {
        healBackupAlert('files', 'All attached files are present again (recovered)', at);
      }
      store.drills.record('backup', true, { file: `muster-${day}.jsonl`, ...trailer, files: namedFiles.length, filesWritten: wrote, filesLost: lost }, at);
      store.meta.set('last_backup_day', day);
      if (!store.meta.get('first_backup_at')) store.meta.set('first_backup_at', at);
      if (backupAlertSeats) healBackupAlert('backup', 'Nightly backup succeeded (recovered)', at);
      return { ok: true, file, trailer };
    } catch (err) {
      store.drills.record('backup', false, { error: String(err.message).slice(0, 300) }, at);
      if (backupAlertSeats) raiseBackupAlert('backup', 'backup', `nightly backup failed (unproven copy): ${String(err.message).slice(0, 160)}`, at);
      else problem('backup', 'The nightly backup failed');
      return { ok: false, error: err.message };
    }
  }

  async function tick() {
    if (ticking) return; // a slow hub or forge must not stack ticks
    ticking = true;
    try {
      const at = now();
      // 1. Dated gate tickets close themselves at notBefore once any blockers are done (loop handles chained gates, E276)
      for (let pass = 0; pass <= S.tickets.size; pass++) {
        let closedAny = false;
        for (const t of [...S.tickets.values()]) {
          if (t.gate === true && t.state === 'queued' && Number.isFinite(t.notBefore) && at >= t.notBefore && openBlockers(S, t).length === 0) {
            if (act(BOARD, { kind: 'gate_close', ticket: t.id }).ok) closedAny = true;
          }
        }
        if (!closedAny) break;
      }
      // 1b. Holding overruns (tell holder once, then foreman; never preempt) and idle holding queues (E276 Phase 1b)
      for (const h of S.holdings.values()) {
        if (h.closed || at < h.until) continue;
        const key = 'hold_overrun_told_' + h.id;
        const mark = String(store.meta.get(key) || '').split('|');
        const sameUntil = mark[0] === String(h.until);
        const toldHolder = sameUntil ? Number(mark[1]) || 0 : 0;
        const toldForeman = sameUntil ? Number(mark[2]) || 0 : 0;
        const waitingCount = queuedHoldRequests(S, h.resource).length;
        const tail = waitingCount ? ` ${waitingCount} request${waitingCount === 1 ? ' waits' : 's wait'} in line (never preempted).` : '';
        if (!toldHolder) {
          store.meta.set(key, `${h.until}|${at}|0`);
          const untilIso = new Date(h.until).toISOString().slice(0, 16).replace('T', ' ') + 'Z';
          store.inbox.push(h.holder, {
            ticket: h.ticket || null,
            kind: 'hold_overrun',
            text: `Holding ${h.id} on ${h.resource} ran past its end (${untilIso}). Close it with your box reading when done, or ask the router to extend.${tail}`,
          }, at);
        } else if (!toldForeman && at - toldHolder >= holdOverrunForemanMs) {
          const up = foremen().filter((f) => f !== h.holder);
          if (up.length) {
            store.meta.set(key, `${h.until}|${toldHolder}|${at}`);
            for (const f of up) {
              store.inbox.push(f, {
                ticket: h.ticket || null,
                kind: 'hold_overrun',
                text: `Holding ${h.id} on ${h.resource} (${h.holder}) is past its end; holder was told ${Math.round((at - toldHolder) / MIN)} min ago.${tail}`,
              }, at);
            }
          }
        }
      }
      const queuedResources = new Set([...S.holdRequests.values()].filter((r) => r.state === 'queued').map((r) => r.resource));
      for (const res of queuedResources) advanceHoldQueue(res, at);
      syncForgeToken(at);
      clearExpiredRateLimit(at);
      const forgeCandidates = [];
      for (const t of [...S.tickets.values()]) {
        // 2. Queued non-gate ticket whose notBefore has now passed (and blockers are done) wakes once (E276)
        if (t.state === 'queued' && t.gate !== true && Number.isFinite(t.notBefore) && at >= t.notBefore && openBlockers(S, t).length === 0) {
          const key = 'wake_at_told_' + t.id;
          if (store.meta.get(key) !== String(t.notBefore)) {
            store.meta.set(key, String(t.notBefore));
            const lead = leadOf(S, t.project);
            const text = `${t.id}${t.project ? ' (' + t.project + ')' : ''} "${t.title}" is now ready (wakes at ${new Date(t.notBefore).toISOString()}). Claim it when you start.`;
            const targets = t.worker ? [t.worker] : lead ? [lead] : foremen();
            for (const seat of targets) store.inbox.push(seat, { ticket: t.id, kind: 'scheduled', text }, at);
            for (const r of t.readers || []) {
              store.inbox.push(r, { ticket: t.id, kind: 'read', text: `${t.id}${t.project ? ' (' + t.project + ')' : ''} "${t.title}": you are asked for a second read. Write what you see as a note on ${t.id}. You do not pass or fail its check.` }, at);
            }
          }
        }
        // blind reads open for good the first time a condition holds, so nothing shown is ever sealed again
        if (t.blind === true && !t.readsOpened) { const why = opensNow(t, store.eventsOf(t.id), at); if (why) act(BOARD, { kind: 'reads_open', ticket: t.id, why }); }
        // each open ask expires, or climbs a step, on its own clock (T245); deferred asks never expire while deferred,
        // and timed deferrals notify open pages when their hour arrives (T498)
        if (WAITING.has(t.state)) for (const a of [...asksOf(t)]) {
          if (a.deferred && a.deferred.until !== null && at >= a.deferred.until) {
            const dk = 'defer_woke_' + a.id;
            if (store.meta.get(dk) !== String(a.deferred.at)) {
              store.meta.set(dk, String(a.deferred.at));
              store.meta.set('defer_n', String(Number(store.meta.get('defer_n') || 0) + 1));
              for (const fn of listeners) { try { fn(); } catch (err) { log('a listener failed: ' + err.message); } }
            }
          }
          if (a.expires !== null && a.expires !== undefined && at >= a.expires && !isDeferred(a, at)) {
            act(BOARD, { kind: 'approval_expire', ticket: t.id, approval: a.id });
          } else if ((a.to === 'lead' && at - a.stageAt >= S.leadTriageMs) || (a.to === 'foreman' && at - a.stageAt >= S.triageMs)) {
            act(BOARD, { kind: 'promote', ticket: t.id, approval: a.id });
          }
        }
        if (isStale(t, at)) {
          // the worker hears first: it is the one that can say "still on it" in a line. Its lead, or the router,
          // hears an hour after the worker was told, and only if the lease is still lapsed (the council's ruling,
          // T57). The marks are kept on disk, like the idle marks, so a restart tells nobody a second time
          const lease = `${t.lease.n}:${t.lease.expires}`;
          const mark = String(store.meta.get('stale_told_' + t.id) || '').split('|');
          const toldWorker = mark[0] === lease ? Number(mark[1]) || 0 : 0;
          const toldUp = mark[0] === lease ? Number(mark[2]) || 0 : 0;
          const lead = leadOf(S, t.project);
          const up = lead && lead !== t.worker ? [lead] : foremen().filter((f) => f !== t.worker);
          if (!toldWorker) {
            store.meta.set('stale_told_' + t.id, `${lease}|${at}|0`);
            // a ticket handed back with no wake-up started a lease its worker never heard of: it is told so
            const evs = store.eventsOf(t.id);
            const i = evs.findLastIndex((e) => e.lease && e.lease.n === t.lease.n && e.lease.holder === t.worker);
            const unheard = i >= 0 && evs[i].quiet === true && evs[i].by !== t.worker && !evs.slice(i + 1).some((e) => e.by === t.worker || e.quiet !== true);
            store.inbox.push(t.worker, { ticket: t.id, kind: 'stale', text: unheard ? `${t.id} (${t.project}) "${t.title}" came back to you from ${evs[i].by} with no wake-up, and its hour has run out. It is yours: read ${t.id}.`
              : `${t.id} (${t.project}) "${t.title}": your lease ran out. If you are on it, a heartbeat or a note keeps it; if it waits on something, say what on ${t.id}.${up.length ? ` ${up.join(' and ')} will hear in an hour if it is still lapsed.` : ''}` }, at);
          } else if (!toldUp && up.length && at - toldWorker >= HOUR) { // with nobody above, the mark is not spent
            store.meta.set('stale_told_' + t.id, `${lease}|${toldWorker}|${at}`);
            for (const f of up) store.inbox.push(f, { ticket: t.id, kind: 'stale', text: `${t.id} (${t.project}) "${t.title}" is stale: ${t.worker}'s lease ran out, the board queued a nudge to ${t.worker} ${Math.round((at - toldWorker) / MIN)} min ago, and it is still lapsed. Reassign it or wait for its worker.` }, at);
          }
        }
        // a queued ticket nobody picks up: its seat is told once per silence. The mark is kept on disk, so a
        // restart of the board does not wake every seat that has a parked ticket.
        // One step a day: the worker after one day, its lead after two, the router after three, each once. So a
        // seat that is not running, or a name nobody answers to, does not bury the ticket. With nobody to tell,
        // no mark is spent, and whoever is named later hears of it. A step waits a day after the step before it,
        // by the time that step was really told: after an outage the worker still gets its day before its lead hears.
        if (isIdle(S, t, at)) {
          const since = idleSince(S, t);
          const chain = idleChain(t);
          const mark = String(store.meta.get('idle_told_' + t.id) || '').split(':');
          const told = mark[0] === String(since) ? Number(mark[1]) || 0 : 0;
          // a mark written before the time was kept has no third part: count that step from where it was due
          const last = told ? Number(mark[2]) || since + told * IDLE_MS : since;
          if (told < chain.length && at - last >= IDLE_MS) {
            store.meta.set('idle_told_' + t.id, `${since}:${told + 1}:${at}`);
            const what = `${t.id} (${t.project}) "${t.title}"`;
            const n = Math.floor((at - since) / IDLE_MS);
            const days = n === 1 ? 'a day' : `${n} days`;
            const text = t.worker && told === 0 ? `${what} is assigned to you and nothing has happened on it for ${days}. Claim it, or put a note on ${t.id} saying what it waits for.`
              : t.worker ? `${what} is assigned to ${t.worker}, who was told, and nothing has happened on it for ${days}. Reassign it, or put a note on ${t.id} saying what it waits for.`
                : `${what} has no worker and nothing has happened on it for ${days}. Name a worker, claim it, or put a note on ${t.id} saying what it waits for.`;
            for (const f of chain[told]) store.inbox.push(f, { ticket: t.id, kind: 'idle', text }, at);
          }
        }
        if (t.state === 'claimed_done' && t.check && (t.check.kind === 'commit' || t.check.kind === 'ci')) {
          forgeCandidates.push(t);
        } else if (forgeGuard.tickets[t.id]) {
          delete forgeGuard.tickets[t.id];
          saveForgeGuard();
        }
      }
      // Fair forge scheduling (T506): ask tickets that waited longest since their last question first (never-asked first)
      // so repeated waiting checks cannot starve newer tickets under the 20/hr unauthenticated cap.
      forgeCandidates.sort((a, b) => {
        const la = (forgeGuard.tickets[a.id] && forgeGuard.tickets[a.id].lastAt) || 0;
        const lb = (forgeGuard.tickets[b.id] && forgeGuard.tickets[b.id].lastAt) || 0;
        return la - lb || a.id.localeCompare(b.id, 'en', { numeric: true });
      });
      for (const t of forgeCandidates) {
        if (t.state !== 'claimed_done' || !t.check || (t.check.kind !== 'commit' && t.check.kind !== 'ci')) continue;
        const hasToken = !!forgeGuard.tokenHash;
        const repo = t.check.repo || '';
        const repoKey = repo.toLowerCase();
        const repoState = repoKey ? forgeGuard.repos[repoKey] : null;
        // Rate limit applies both without and with a token: wait for GitHub's own reset time.
        if (forgeGuard.rateLimitedUntil > at) break;
        // After a confirmed unseen 404 (without token) or permission-denied 403 (with token), ask at most once a day.
        if (repoState && repoState.status === 'unseen' && at < repoState.nextAt) continue;
        const v = forgeGuard.tickets[t.id] || { at: 0, wait: MIN, lastAt: 0 };
        const unseenDue = !!(repoState && repoState.status === 'unseen' && at >= repoState.nextAt);
        if (!unseenDue && at < v.at) continue;
        if (!hasToken) {
          forgeGuard.recent = forgeGuard.recent.filter((ts) => at - ts < HOUR);
          if (forgeGuard.recent.length >= FORGE_UNAUTH_CAP) break;
          forgeGuard.recent.push(at);
        }
        forgeGuard.tickets[t.id] = { at: at + v.wait, wait: Math.min(v.wait * 2, FORGE_MAX_WAIT), lastAt: at };
        saveForgeGuard();
        const seq = t.seq; // the answer counts only for the check that was asked about
        try {
          const got = await verify(t.check);
          let markChanged = false;
          if (got.rateLimitedUntil && got.rateLimitedUntil > at) {
            if (got.rateLimitedUntil > forgeGuard.rateLimitedUntil) {
              log(`forge: rate limited (${got.status}); waiting until ${new Date(got.rateLimitedUntil).toISOString()}`);
              markChanged = true;
            }
            forgeGuard.rateLimitedUntil = Math.max(forgeGuard.rateLimitedUntil, got.rateLimitedUntil);
          }
          if (got.status === 404 && !got.hasToken && repoKey) {
            const prev = forgeGuard.repos[repoKey];
            if (!prev || prev.status !== 'ok' || at >= prev.nextAt) {
              // Distinguish an unseen private repo from a not-yet-pushed commit on a public repo by probing /repos/<repo> once.
              forgeGuard.recent = forgeGuard.recent.filter((ts) => at - ts < HOUR);
              if (forgeGuard.rateLimitedUntil <= at && forgeGuard.recent.length < FORGE_UNAUTH_CAP) {
                forgeGuard.recent.push(at);
                saveForgeGuard();
                const pr = await verify.repoStatus(repo);
                if (pr.rateLimitedUntil && pr.rateLimitedUntil > at) {
                  if (pr.rateLimitedUntil > forgeGuard.rateLimitedUntil) {
                    log(`forge: rate limited (${pr.status}); waiting until ${new Date(pr.rateLimitedUntil).toISOString()}`);
                    markChanged = true;
                  }
                  forgeGuard.rateLimitedUntil = Math.max(forgeGuard.rateLimitedUntil, pr.rateLimitedUntil);
                } else if (pr.status === 404) {
                  if (!prev || prev.status !== 'unseen') {
                    log(`forge: ${repo}: the board can't see this repo (404); will try again in 24h or when a token changes`);
                    markChanged = true;
                  }
                  forgeGuard.repos[repoKey] = { status: 'unseen', at, nextAt: at + FORGE_UNSEEN_WAIT };
                } else if (pr.status === 200) {
                  if (prev && prev.status === 'unseen') markChanged = true;
                  forgeGuard.repos[repoKey] = { status: 'ok', at, nextAt: at + FORGE_UNSEEN_WAIT };
                }
              }
            }
          } else if (got.status === 403 && got.hasToken && !got.rateLimitedUntil && repoKey) {
            const prev = forgeGuard.repos[repoKey];
            if (!prev || prev.status !== 'unseen') {
              log(`forge: ${repo}: the board can't see this repo (403); will try again in 24h or when a token changes`);
              markChanged = true;
            }
            forgeGuard.repos[repoKey] = { status: 'unseen', at, nextAt: at + FORGE_UNSEEN_WAIT };
          } else if (got.status === 200 && repoKey) {
            if (forgeGuard.repos[repoKey] && forgeGuard.repos[repoKey].status === 'unseen') markChanged = true;
            forgeGuard.repos[repoKey] = { status: 'ok', at, nextAt: at + FORGE_UNSEEN_WAIT };
          }
          // an epic's pass waits on its open children (T243): the forge is asked again on its growing gap, not every tick
          if (got.pass !== null) {
            const r = act(BOARD, { kind: 'check_result', ticket: t.id, seq, pass: got.pass, evidence: got.evidence });
            if (r.ok || r.code !== 'open_children') delete forgeGuard.tickets[t.id];
          }
          saveForgeGuard();
          if (markChanged) bumpForgeMark();
        } catch (err) { log('check failed to run for ' + t.id + ': ' + err.message); }
      }
      // sent and nothing since (the council's ruling, T57): the room took a wake that expects an act, and half an
      // hour after the seat could act it has written nothing on the ticket. The router is told once per silence.
      // A seat that is signed out still takes messages, so this is the only place such a seat shows. With no
      // router there is nobody to tell, so nothing is marked either. While anyone else keeps writing on the
      // ticket the half hour starts again: someone is on it. A fault in this sweep must not stop the wakes that
      // follow it from going out, and each row is marked as it is decided, so a fault repeats nothing
      // Narrowed on Michael's word (2026-12-01, "Make the board nudge change"), after the count that put a fifth of the
      // router's week in these lines, most of them about a reviewer working through its queue: a seat the board has
      // heard from in that time is awake, and nobody is told; a silent seat is told about at most once a day, every
      // silent ticket of its in that one message. His own words to a seat (said, his files) are told as before.
      if (unansweredMs && foremen().length) try {
        let all = null;
        const toldToday = new Set(store.inbox.toldSince(at - DAY));
        const seenAt = new Map(store.seats.list().map((x) => [x.name, x.last_seen]));
        const settle = (r, v) => store.inbox.settle([[r.id, v]]);
        for (const r of store.inbox.unsettled(at - unansweredMs)) {
          const t = r.ticket ? S.tickets.get(r.ticket) : null;
          if (!t || !OPEN.has(t.state) || !expectsAct(r.kind) || foremen().includes(r.seat)) { settle(r, 0); continue; }
          const lead = leadOf(S, t.project);
          // whom the ticket asks now: its worker, or its lead while it has no worker. His words and his files can be
          // answered with a note in any open state; the other kinds wait until the seat can move the ticket.
          // gone: the ticket moved on or the role changed, and nothing is expected of this seat. later: it is still
          // the one, and has to wait on someone else first
          const asked = t.worker ? t.worker === r.seat : lead === r.seat;
          const words = r.kind === 'said' || String(r.kind).startsWith('file:');
          const role = r.kind === 'review' ? (t.reviewer !== r.seat || !t.check || t.check.kind !== 'review' ? 'gone' : t.state === 'claimed_done' ? 'now' : 'later')
            : r.kind === 'triage' ? (asksOf(t).some((a) => a.to === 'lead') && WAITING.has(t.state) && lead === r.seat ? 'now' : 'gone')
            : !asked ? 'gone'
            : words || t.state === 'claimed' || (t.state === 'queued' && t.gate !== true && !isWaitingTime(t, at) && openBlockers(S, t).length === 0) ? 'now' : 'later';
          if (role === 'gone') { settle(r, 0); continue; }
          if (role === 'later') continue; // looked at again when that changes
          const evs = store.eventsOf(t.id);
          const acted = (since) => evs.some((e) => e.by === r.seat && e.at >= since && e.kind !== 'heartbeat');
          if (acted(r.at)) { settle(r, 0); continue; }
          // the half hour runs from when the seat could act: the room taking the wake, the last thing anyone else
          // did on the ticket (a decision, a lifted hold), the closing of the last ticket it waited on, or notBefore,
          // whichever is latest. Time spent held or waiting on notBefore is not the seat's
          const other = evs.findLast((e) => e.by !== r.seat && e.kind !== 'heartbeat');
          const freed = Math.max(0, Number.isFinite(t.notBefore) ? t.notBefore : 0, ...(t.blockedBy || []).map((b) => { const x = S.tickets.get(b); return x && !OPEN.has(x.state) ? x.updated : 0; }));
          const from = Math.max(r.delivered, other ? other.at : 0, freed);
          if (at - from < unansweredMs) continue;
          // one silence, one line: if the router was already told about an earlier wake to this seat on this ticket and
          // the seat has written nothing since that wake, this one carries the same mark and nobody is told again
          const earlier = store.inbox.ofTicket(t.id).filter((x) => x.seat === r.seat && x.nudged > 0 && x.id !== r.id).at(-1);
          if (earlier && !acted(earlier.at)) { settle(r, earlier.nudged); continue; }
          {
            if (all === null) all = store.allEvents();
            // what the board has heard from the seat in the time it could act, and no further back
            const busy = all.some((e) => e.by === r.seat && e.at > from && e.kind !== 'heartbeat');
            const called = (seenAt.get(r.seat) || 0) > from; // any call a seat makes to the board is noted
            if (!words && (busy || called)) { settle(r, 0); continue; } // awake: the ticket waits its turn
            if (!words && toldToday.has(r.seat)) continue; // looked at again once a day has passed
            const sentAgo = Math.round((at - r.delivered) / MIN); const freeAgo = Math.round((at - from) / MIN);
            const text = `${r.seat} was sent a wake about ${t.id} (${t.project}) "${t.title}" (${r.kind}) ${sentAgo} min ago${freeAgo < sentAgo ? `, could act on it from ${freeAgo} min ago,` : ''} and has written nothing on it since. `
              + (busy ? 'It has written elsewhere on the board in that time, so it is awake and busy.'
                : called ? 'It has written nothing anywhere on the board in that time, but it has called the board (a keepalive or a read), so it is taking turns.'
                  : 'The board has heard nothing from it in that time: no event and no call. It may be signed out; read its session record before sending it more.');
            for (const f of foremen()) store.inbox.push(f, { ticket: t.id, kind: 'unanswered', text }, at);
          }
          settle(r, at);
        }
      } catch (err) { log('the sent-and-nothing-since sweep failed: ' + err.message); }
      if (libertyCfg.enabled) try {
        const { day, minute } = localClock(at, libertyCfg.tz);
        if (minute >= libertyCfg.targetMinute && store.meta.get('liberty_last_day') !== day) {
          let sentMap = {};
          try {
            const parsed = JSON.parse(store.meta.get('liberty_sent') || '{}');
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) sentMap = parsed;
          } catch { sentMap = {}; }
          const deliveredMap = store.inbox.lastLibertyDelivered ? store.inbox.lastLibertyDelivered() : {};
          const activeSeats = seatNames();
          const activeSeatSet = new Set(activeSeats);
          const nonSeats = store.tokens.list().filter((r) => !activeSeatSet.has(r.name)).map((r) => r.name);
          const dueSeats = selectLibertySeats({
            seats: activeSeats,
            humans: store.human.names(),
            nonSeats,
            boardName: cfg.chillacks && typeof cfg.chillacks.from === 'string' ? cfg.chillacks.from : null,
            events: store.allEvents(),
            hub: store.hub.get(),
            libertySent: sentMap,
            deliveredLiberty: deliveredMap,
            cfg: libertyCfg,
            at,
            localDay: day,
          });
          for (const seat of dueSeats) {
            store.inbox.push(seat, { ticket: null, kind: 'liberty', text: libertyCfg.brief }, at);
            sentMap[seat] = { day, at };
            store.meta.set('liberty_sent', JSON.stringify(sentMap));
          }
          store.meta.set('liberty_last_day', day);
        }
      } catch (err) { log('liberty sweep failed: ' + err.message); }
      if (watchersCfg.entries.size) try {
        for (const entry of watchersCfg.entries.values()) {
          const stateKey = `watcher_state_${entry.key}`;
          const sinceKey = `watcher_since_${entry.key}`;
          if (!store.meta.get(sinceKey)) store.meta.set(sinceKey, String(at));
          const firstSeen = Number(store.meta.get(sinceKey)) || at;
          const row = store.watchers.get(entry.watcher, entry.box);
          const alertState = store.meta.get(stateKey) || 'up';
          const graceMs = entry.graceMinutes * MIN;
          if (row) {
            const silentSince = Math.max(row.received, startedAt);
            if (at - silentSince > graceMs) {
              if (alertState !== 'down') {
                store.meta.set(stateKey, 'down');
                const mins = Math.round((at - row.received) / MIN);
                watcherNews(entry, `${entry.box}: ${entry.watcher} stopped reporting (last check-in ${mins} min ago)`);
              }
            } else if (alertState === 'down' && row.ok && at - row.received <= graceMs) {
              store.meta.set(stateKey, 'up');
              watcherNews(entry, `${entry.box}: ${entry.watcher} is reporting again`);
            }
          } else {
            const silentSince = Math.max(firstSeen, startedAt);
            if (at - silentSince > graceMs && alertState !== 'down') {
              store.meta.set(stateKey, 'down');
              const mins = Math.round((at - firstSeen) / MIN);
              watcherNews(entry, `${entry.box}: ${entry.watcher} has never reported (${mins} min since watch started)`);
            }
          }
        }
      } catch (err) { log('watcher sweep failed: ' + err.message); }
      if (cfg.backupDir) {
        const d = new Date(at);
        const lastTry = Number(store.meta.get('last_backup_try') || 0);
        if (store.meta.get('last_backup_day') !== d.toISOString().slice(0, 10) && d.getUTCHours() >= (Number.isFinite(cfg.backupHourUtc) ? cfg.backupHourUtc : 9) && at - lastTry >= HOUR) writeBackup();
        const x = exceptions().backup.problems;
        const first = Number(store.meta.get('first_backup_at') || 0);
        // a drill that was never set up is the commonest way to have no backup: say so after two days
        const activeSweepKeys = new Set();
        for (const p of x) {
          if (/no backup in|no restore drill in|has never reported a restore drill/.test(p) || (/has ever passed/.test(p) && first && at - first > 2 * DAY)) {
            if (backupAlertSeats) {
              const copyMatch = /^the copy ([A-Za-z0-9_.-]+)(?:'s)?\b/.exec(p);
              const alertKey = copyMatch ? copyMatch[1] : (/^no backup in\b/i.test(p) ? 'backup' : 'restore');
              activeSweepKeys.add(alertKey);
              const kindLabel = /failed|has ever passed|unproven/i.test(p) ? 'restore check failed (unproven copy)' : 'missing or stale copy';
              raiseBackupAlert(alertKey, 'drill', `${alertKey}: ${kindLabel}: ${p}`, at, { sweep: true });
            } else {
              problem(p, 'Backups need a look: ' + p);
            }
          }
        }
        if (backupAlertSeats) {
          for (const key of Object.keys(backupAlerts)) {
            if (backupAlerts[key].sweep === true && !activeSweepKeys.has(key)) {
              if (key === 'restore' && store.drills.last('restore')?.pass !== true) {
                delete backupAlerts[key];
                saveBackupAlerts();
              } else {
                healBackupAlert(key, `${key}: backup copy is reporting on time again (recovered)`, at);
              }
            }
          }
        }
      }
      if (waitAlarmCfg && waitAlarmCfg.enabled) try {
        const local = localClockParts(at, waitAlarmCfg.clockFmt);
        // Closed Sundays send nothing; ordinary days send at or after waitAlarmCfg.hour.
        if (local.weekday !== 0 && local.hh >= waitAlarmCfg.hour) {
          const waitReports = new Map();
          let boxList = [];
          try { boxList = JSON.parse(store.meta.get('wait_items_boxes') || '[]'); } catch { boxList = []; }
          if (Array.isArray(boxList)) {
            for (const bx of boxList) {
              try {
                const rep = JSON.parse(store.meta.get('wait_items:' + bx) || 'null');
                if (rep && typeof rep === 'object' && typeof rep.box === 'string' && Number.isFinite(rep.at)) {
                  waitReports.set(rep.box, rep);
                }
              } catch { /* ignore corrupt meta */ }
            }
          }
          let waitStartedAt = Number(store.meta.get('wait_alarm_started_at') || 0);
          if (!waitStartedAt) {
            waitStartedAt = at;
            store.meta.set('wait_alarm_started_at', String(at));
          }
          const bySeat = collectWaitItems({
            S, eventsOf: store.eventsOf, waitReports, waitCfg: waitAlarmCfg,
            foremen: foremen(), humanNames: new Set(store.human.names()),
            knownSeats: new Set(knownSeats()), startedAt: waitStartedAt, at,
          });
          let trackedSeats = [];
          try { trackedSeats = JSON.parse(store.meta.get('wait_alarm_seats') || '[]'); } catch { trackedSeats = []; }
          if (!Array.isArray(trackedSeats)) trackedSeats = [];
          const allSeats = new Set([...trackedSeats, ...bySeat.keys()]);
          let seatsChanged = false;
          for (const seat of allSeats) {
            if (!trackedSeats.includes(seat)) { trackedSeats.push(seat); seatsChanged = true; }
            if (store.meta.get('wait_alarm_day:' + seat) === local.day) continue;
            let seenKeys = [];
            try { seenKeys = JSON.parse(store.meta.get('wait_alarm_seen:' + seat) || '[]'); } catch { seenKeys = []; }
            if (!Array.isArray(seenKeys)) seenKeys = [];
            const isWeekly = local.weekday === waitAlarmCfg.weeklyDay && store.meta.get('wait_alarm_week:' + seat) !== local.isoWeek;
            const digest = buildWaitDigest({ items: bySeat.get(seat) || [], seenKeys, isWeekly });
            store.meta.set('wait_alarm_seen:' + seat, JSON.stringify(digest.nextSeen));
            store.meta.set('wait_alarm_day:' + seat, local.day);
            if (isWeekly) store.meta.set('wait_alarm_week:' + seat, local.isoWeek);
            if (digest.send) {
              store.inbox.push(seat, { ticket: null, kind: 'wait_alarm', text: digest.text }, at);
            }
          }
          if (seatsChanged) store.meta.set('wait_alarm_seats', JSON.stringify(trackedSeats));
        }
      } catch (err) { log('wait-alarm sweep failed: ' + err.message); }
      await deliver();
    } finally { ticking = false; }
  }

  const onChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
  const hubOf = (w) => hubView(store.hub.get(), Object.hasOwn(WINDOWS, w) ? WINDOWS[w] : WINDOWS['24h'], now());
  /* who counts as a seat on the tokens page: a name with a seat's or the router's token, or one that talks on the hub
   * (not a channel, not the board or the hub themselves, not the human) */
  const knownSeats = () => {
    const hub = store.hub.get();
    let humans = [];
    try { humans = JSON.parse(store.meta.get('humans') || '[]'); } catch { humans = []; }
    const talk = hub ? hub.names.filter((n) => !n.startsWith('#') && !(hub.services || []).includes(n)) : [];
    return [...new Set([...seatNames(), ...talk])].filter((n) => !humans.includes(n));
  };
  /* the project a seat's cost counts toward on the tokens page: its team's, when a team the boxes carry has a board
   * project of the same name; else the project it is worker or owner on the most tickets of (a tie goes to one it
   * leads, then by name); else none. how says which rule placed it, for the page. */
  const projectOf = (name, teams) => {
    const named = new Map([...S.projects.keys()].map((p) => [p.toLowerCase(), p]));
    for (const t of teams) {
      if (named.has(t.team.toLowerCase()) && (t.lead === name || t.members.includes(name))) return { name: named.get(t.team.toLowerCase()), how: 'team' };
    }
    const n = new Map();
    for (const t of S.tickets.values()) if (t.project && (t.worker === name || t.owner === name)) n.set(t.project, (n.get(t.project) || 0) + 1);
    if (!n.size) return null;
    const leads = (p) => (S.projects.get(p)?.lead === name ? 1 : 0);
    const [best] = [...n].sort((a, b) => b[1] - a[1] || leads(b[0]) - leads(a[0]) || a[0].localeCompare(b[0]));
    return { name: best[0], how: 'tickets' };
  };
  const usageOf = () => usageView(store.usage.all(), knownSeats(), now(), undefined, projectOf);
  const claudeAuthOf = (at = now()) => buildClaudeAuthView(store.claudeAuth.all(), claudeAuthCfg, at);
  const watchersView = (at = now()) => [...watchersCfg.entries.values()].map((entry) => {
    const row = store.watchers.get(entry.watcher, entry.box);
    const alertState = store.meta.get(`watcher_state_${entry.key}`) || 'up';
    const graceMs = entry.graceMinutes * MIN;
    return {
      watcher: entry.watcher,
      box: entry.box,
      everyMinutes: entry.everyMinutes,
      graceMinutes: entry.graceMinutes,
      tell: entry.tell,
      lastAt: row ? row.received : null,
      ok: row ? row.ok : null,
      checked: row ? row.checked : null,
      stalled: row ? row.stalled : null,
      stale: row ? (at - row.received > graceMs) : (alertState === 'down'),
      alertState,
    };
  });
  function recordClaudeRenew(box, status, at = now(), opts = {}) {
    const boxCfg = claudeAuthCfg.boxes.get(box);
    if (boxCfg && boxCfg.statusOnly) {
      return { ok: false, code: 'no_box', message: 'no renew helper is configured for this box' };
    }
    if (!status || status.loggedIn !== true || typeof status.expiresAt !== 'number' || !Number.isFinite(status.expiresAt)) {
      return { ok: false, code: 'status_unverified', message: 'Sign-in did not verify a logged-in status with an expiry date.' };
    }
    const expiresAt = Math.round(status.expiresAt);
    if (expiresAt <= at || expiresAt > at + MAX_EXPIRY_MS) {
      return { ok: false, code: 'status_unverified', message: 'Sign-in did not verify a valid future expiry date.' };
    }
    const prev = store.claudeAuth.get(box);
    const hasBaseline = opts && typeof opts === 'object' && Object.hasOwn(opts, 'baselineExpiresAt');
    const baseline = hasBaseline
      ? (Number.isFinite(opts.baselineExpiresAt) ? Math.round(opts.baselineExpiresAt) : null)
      : (prev && Number.isFinite(prev.expiresAt) ? prev.expiresAt : null);
    if (baseline !== null && expiresAt <= baseline) {
      return { ok: false, code: 'status_unverified', message: 'Sign-in finished, but the expiry date did not advance past the previous one. Tap Renew to try again.' };
    }
    const checkedAt = Number.isFinite(status.checkedAt) ? Math.round(status.checkedAt) : at;
    store.claudeAuth.put({
      box,
      loggedIn: true,
      expiresAt,
      checkedAt,
      renewedAt: at,
      previousExpiresAt: baseline,
    }, at);
    return { ok: true, box, loggedIn: true, expiresAt, checkedAt };
  }
  return { store, S, forgeWeb, act, api, readTicketFile, eventsFor, holdingsView, watchersView, daysView, hubOf, usageOf, claudeAuthCfg, claudeAuthOf, recordClaudeRenew, notifyPasskeyAdded, notifyPasskeyRemoved, wakeQueue, onChange, tick, deliver, writeBackup, exceptions, activeCards, stats, projectView, seatView, askAttribution, advisorView, firstAdvisorAsk, pageMark, reportsView, episodeList, episodeView, episodeAudio, replyToReport, unopenedMedia, unopenedMediaList, markMediaOpened, seatLatestMedia, reportAudio, reportFreeAudio, intakeNames, readyFor, full, brief, card, toldOf, waiting, mayUpload, attachUpload, refHref, pagesQuiet, weekClock, cfg };
}
