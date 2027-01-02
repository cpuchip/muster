/* ship.mjs: the signed-in 5-room shell (Map B) on the board's own origin.
 *
 * Bridge and Log Room are live first; Projects, Engineering, and Crew Quarters carry read-only summaries
 * ready for follow-on room work. The existing board at / and /call remain untouched.
 */
import { createHash } from 'node:crypto';
import { buildAsksSnapshot } from './call.mjs';
import { fmtDurationWords, fmtShortDate } from './reports.mjs';
import { asksOf, effectText, isDeferred, WAITING } from './state.mjs';
import { sanitizeForStation } from './app.mjs';
import { filterHouseRoomItems, isEffectiveHouse, serializeRoomItem } from './crew-rooms.mjs';
import { CLIENT_LINKIFY_JS, cutBeforeUrl } from './links.mjs';
import { PASTE_CSS, CLIENT_PASTE_JS } from './paste.mjs';

export const STATION_IDLE_MS = 30 * 60 * 1000;
const STATUS_WINDOW_MS = 24 * 60 * 60 * 1000;
const STATUS_RECENT_MAX = 7;
const STATUS_OLDER_MAX = 20;

export const SHIP_ROOMS = [
  { id: 'bridge', label: 'Bridge', phoneLabel: 'Bridge', path: '/ship/bridge', desc: 'Waiting questions, recent statuses, and crew on watch.' },
  { id: 'logs', label: 'Log Room', phoneLabel: 'Logs', path: '/ship/logs', desc: 'Crew logs, daily work logs, and free-time notes.' },
  { id: 'projects', label: 'Projects', phoneLabel: 'Projects', path: '/ship/projects', desc: 'Active projects and open work.' },
  { id: 'engineering', label: 'Engineering', phoneLabel: 'Engineering', path: '/ship/engineering', desc: 'Systems, checks, and machines.' },
  { id: 'crew', label: 'Crew Quarters', phoneLabel: 'Crew', path: '/ship/crew', desc: 'Crew rooms and recent handoffs.' },
];

export const SHIP_ROOM_IDS = new Set(SHIP_ROOMS.map((r) => r.id));

const SEAT_FRAME_CSS = `
body{margin:0;padding:12px 14px;background:#0f1828;color:#e6edf7;font:14px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;word-wrap:break-word;overflow-wrap:anywhere}
p{margin:0 0 8px}p:last-child{margin-bottom:0}
h1,h2,h3,h4{margin:0 0 8px;color:#f3c86b;font-weight:700}
pre,code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12.5px;background:#08101d;border-radius:6px}
code{padding:1px 5px}pre{padding:8px 10px;overflow-x:auto}
ul,ol{margin:0 0 8px;padding-left:20px}
`;

export const SEAT_FRAME_STYLE_HASH = 'sha256-' + createHash('sha256').update(SEAT_FRAME_CSS, 'utf8').digest('base64');

export const SHIP_CSP = `default-src 'none'; script-src 'self'; style-src 'self' '${SEAT_FRAME_STYLE_HASH}'; img-src 'self'; media-src 'self'; connect-src 'self'; frame-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`;

const FRAME_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; base-uri 'none'; form-action 'none'";

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function parseShipRoom(pathname) {
  if (pathname === '/ship' || pathname === '/ship/') return 'bridge';
  const m = /^\/ship\/([a-z]+)\/?$/.exec(String(pathname || ''));
  if (!m) return null;
  return SHIP_ROOM_IDS.has(m[1]) ? m[1] : null;
}

/* Defense-in-depth sanitizer for seat-authored HTML placed inside the sandboxed frame.
 * Even if an attacker bypassed any regex here, the iframe carries sandbox="" (no scripts, no same-origin,
 * no top-navigation, no popups, no forms) and the frame's own meta CSP blocks all network loads. */
export function sanitizeSeatHtml(raw) {
  let s = typeof raw === 'string' ? raw : String(raw ?? '');
  s = s.slice(0, 64 * 1024);
  s = s.replace(/<(script|iframe|object|embed|applet|svg|math|form|textarea|select|button|style|title|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  s = s.replace(/<\/?(script|iframe|object|embed|applet|svg|math|form|input|button|select|textarea|meta|base|link|style|img|video|audio|source|track|picture|portal|frame|frameset)\b[^>]*>/gi, '');
  s = s.replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  s = s.replace(/\s+(href|src|xlink:href|action|formaction|poster|srcset|background|ping|target)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  return s;
}

export function seatFrameSrcdoc(rawHtml, title = 'Seat note') {
  const clean = sanitizeSeatHtml(rawHtml);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}">
<title>${esc(title)}</title>
<style>${SEAT_FRAME_CSS}</style>
</head>
<body>${clean}</body>
</html>`;
}

export function cleanLine(s, max = 180) {
  const flat = String(s ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const { cut, cutMidUrl } = cutBeforeUrl(flat, max);
  if (cutMidUrl) {
    if (cut === 0) return 'a long link...';
    return flat.slice(0, cut) + '...';
  }
  return flat.slice(0, max);
}

function buildShipAsks(app, callSnap, opts = {}) {
  const base = buildAsksSnapshot(app, callSnap.cards || [], opts);
  const seen = new Set();
  const items = [];
  const pushCard = (c) => {
    if (!c) return;
    const key = c.id || ('t:' + c.ticketId);
    if (seen.has(key)) return;
    seen.add(key);
    items.push(c);
  };
  for (const c of base.pinned || []) pushCard(c);
  for (const c of base.waiting || []) pushCard(c);
  return {
    items,
    total: items.length,
    waitingBehind: Number(base.waitingBehind || 0),
    justDecided: base.justDecided || [],
    openIds: base.openIds || [],
  };
}

function buildShipStatuses(ex) {
  const at = ex.at || Date.now();
  const bySeat = new Map();
  const consider = (seat, text, ts, ticketId, ticketName) => {
    const name = cleanLine(seat, 64);
    const body = cleanLine(text, 180);
    if (!name || !body || !Number.isFinite(ts) || ts <= 0) return;
    const prev = bySeat.get(name);
    if (!prev || ts > prev.at) {
      bySeat.set(name, { seat: name, text: body, at: ts, ticketId: ticketId || '', ticketName: ticketName || ticketId || '' });
    }
  };
  for (const t of ex.working || []) {
    if (t.last && !t.last.you && t.last.text) {
      consider(t.last.by || t.worker, t.last.text, t.last.at || t.touched, t.id, t.name);
    } else if (t.worker && t.title) {
      consider(t.worker, t.title, t.touched || t.updated, t.id, t.name);
    }
  }
  for (const t of ex.finished || []) {
    if (t.worker && (t.result || t.title)) {
      consider(t.worker, t.result || t.title, t.closedAt || t.updated, t.id, t.name);
    }
  }
  for (const t of ex.blocked || []) {
    if (t.worker && t.reason) {
      consider(t.worker, t.reason, t.updated, t.id, t.name);
    }
  }
  for (const t of ex.stale || []) {
    if (t.worker && t.title) {
      consider(t.worker, t.title, t.updated, t.id, t.name);
    }
  }
  const all = [...bySeat.values()].sort((a, b) => b.at - a.at || a.seat.localeCompare(b.seat));
  const fresh = all.filter((s) => at - s.at <= STATUS_WINDOW_MS);
  const recent = fresh.slice(0, STATUS_RECENT_MAX);
  const recentSeats = new Set(recent.map((s) => s.seat));
  const older = all.filter((s) => !recentSeats.has(s.seat)).slice(0, STATUS_OLDER_MAX);
  return { recent, older };
}

function buildShipLogs(app) {
  let episodes = [];
  try {
    const raw = app.episodeList ? app.episodeList() : [];
    episodes = raw.slice(0, 20).map((ep) => ({
      id: ep.id,
      key: 'log:' + ep.id,
      day: ep.day,
      shortDate: fmtShortDate(ep.day),
      title: ep.title,
      seconds: ep.seconds,
      length: fmtDurationWords(ep.seconds),
      seats: Array.isArray(ep.seats) ? ep.seats : [],
      lineCount: Array.isArray(ep.lines) ? ep.lines.length : 0,
      checkedBy: ep.checkedBy || '',
      href: '/reports/log/' + encodeURIComponent(ep.id),
      audioSrc: '/reports/log/' + encodeURIComponent(ep.id) + '/audio',
    }));
  } catch { episodes = []; }

  let today = null;
  let days = [];
  try {
    const rv = app.reportsView ? app.reportsView({ showAll: true }) : null;
    if (rv && rv.current && !rv.current.broken) {
      const c = rv.current;
      const workItems = (c.report && c.report.length ? c.report : c.work || []).slice(0, 12).map((w) => ({
        seat: w.seat || '',
        text: cleanLine(w.text || w.summary || '', 400),
      })).filter((w) => w.text);
      const freeItems = (c.free || []).slice(0, 12).map((w) => ({
        seat: w.seat || '',
        text: cleanLine(w.text || w.summary || '', 400),
      })).filter((w) => w.text);
      today = {
        day: c.day,
        key: 'report:' + c.day,
        shortDate: fmtShortDate(c.day),
        title: c.title || ('Daily report · ' + fmtShortDate(c.day)),
        summary: cleanLine(c.short || c.summary || '', 300),
        freeOnly: Boolean(c.freeOnly),
        workCount: workItems.length,
        freeCount: freeItems.length,
        work: workItems,
        free: freeItems,
        hasAudio: Boolean(c.hasAudio),
        audioLength: c.hasAudio && Number.isFinite(c.audioSeconds) ? fmtDurationWords(c.audioSeconds) : '',
        audioSrc: c.hasAudio ? '/reports/' + encodeURIComponent(c.day) + '/audio' : null,
        hasFreeAudio: Boolean(c.hasFreeAudio),
        freeAudioLength: c.hasFreeAudio && Number.isFinite(c.freeAudioSeconds) ? fmtDurationWords(c.freeAudioSeconds) : '',
        freeAudioSrc: c.hasFreeAudio ? '/reports/' + encodeURIComponent(c.day) + '/free-audio' : null,
        href: '/reports/' + encodeURIComponent(c.day),
      };
    }
    if (rv) {
      const allDays = [rv.current, ...(Array.isArray(rv.older) ? rv.older : [])].filter((d) => d && !d.broken);
      days = allDays.slice(0, 20).map((d) => ({
        day: d.day,
        shortDate: fmtShortDate(d.day),
        title: d.title || ('Daily report · ' + fmtShortDate(d.day)),
        hasAudio: Boolean(d.hasAudio),
        hasFreeAudio: Boolean(d.hasFreeAudio),
        freeOnly: Boolean(d.freeOnly),
        href: '/reports/' + encodeURIComponent(d.day),
      }));
    }
  } catch { today = null; days = []; }

  return { episodes, today, days };
}

export function buildShipSnapshot(app, callHub, opts = {}) {
  const isStation = Boolean(opts.isStation);
  const houseView = Boolean(opts.houseView || isStation);
  const callSnap = opts.callEnabled && callHub ? (isStation ? callHub.stationSnapshot() : callHub.snapshot()) : { active: false, callId: null, updatedAt: null, seats: [], talking: false, speaking: null, lastMinute: false, endsAt: null, pending: null, lines: [], show: null, cards: [] };
  const ex = app.exceptions({ forStation: isStation });
  const asks = buildShipAsks(app, callSnap, { forStation: isStation });
  const statuses = buildShipStatuses(ex);
  const logs = buildShipLogs(app);
  const seatMedia = app.seatLatestMedia ? app.seatLatestMedia() : new Map();

  const allRoomItems = app.store && app.store.crewRooms ? app.store.crewRooms.listAll() : [];
  const visibleRoomItems = houseView ? filterHouseRoomItems(allRoomItems) : allRoomItems;
  const snapHumanName = opts.humanName || (app.store && app.store.human && app.store.human.names ? app.store.human.names()[0] : '');
  const roomItemsBySeat = new Map();
  for (const rawItem of visibleRoomItems) {
    const it = serializeRoomItem(rawItem, { humanName: snapHumanName });
    const enriched = {
      ...it,
      srcdoc: it.html ? seatFrameSrcdoc(it.html, it.title) : null,
    };
    let arr = roomItemsBySeat.get(it.seat);
    if (!arr) { arr = []; roomItemsBySeat.set(it.seat, arr); }
    arr.push(enriched);
  }

  const crew = (ex.seats || [])
    .filter((s) => s.holdsToken || s.live || (s.open && s.open.length > 0) || roomItemsBySeat.has(s.name))
    .map((s) => {
      const items = roomItemsBySeat.get(s.name) || [];
      if (houseView) {
        return {
          name: s.name,
          roomCount: items.length,
          room: { items },
        };
      }
      return {
        name: s.name,
        box: s.box || null,
        live: Boolean(s.live),
        lastSeen: s.lastSeen || null,
        openCount: Array.isArray(s.open) ? s.open.length : 0,
        leads: Array.isArray(s.leads) ? s.leads : [],
        href: '/s/' + encodeURIComponent(s.name),
        latestMedia: seatMedia.get(s.name) || null,
        roomCount: items.length,
        room: { items },
      };
    })
    .sort((a, b) => (b.roomCount > 0 ? 1 : 0) - (a.roomCount > 0 ? 1 : 0) || (b.live ? 1 : 0) - (a.live ? 1 : 0) || (b.openCount || 0) - (a.openCount || 0) || a.name.localeCompare(b.name));

  const projects = buildShipProjects(app, ex, callSnap);
  const engineering = buildShipEngineering(app, ex);
  const engIssues = engineering.issueCount;

  const out = {
    ok: true,
    at: ex.at || Date.now(),
    human: opts.humanName || '',
    isStation,
    houseView,
    locked: false,
    idleMs: opts.idleMs ?? STATION_IDLE_MS,
    idleRemainingMs: opts.idleRemainingMs ?? null,
    callEnabled: !!opts.callEnabled,
    call: callSnap,
    asks,
    statuses,
    logs,
    crew,
    projects,
    engineering,
    counts: {
      bridge: asks.total,
      logs: logs.episodes.length + logs.days.length,
      projects: projects.reduce((sum, p) => sum + ((p.asks && p.asks.length) || 0), 0),
      engineering: engIssues,
      crew: crew.filter((c) => c.live).length,
    },
    rooms: SHIP_ROOMS.map((r) => ({ id: r.id, label: r.label, path: r.path })),
  };
  return isStation ? sanitizeForStation(out) : out;
}

function buildShipProjects(app, ex, callSnap) {
  const at = ex.at || Date.now();
  const pinnedIds = new Set(Array.isArray(callSnap && callSnap.cards) ? callSnap.cards : []);
  const byProject = new Map();
  for (const p of ex.projects || []) {
    byProject.set(p.name, {
      name: p.name,
      lead: p.lead || null,
      open: p.open || 0,
      waiting: p.waiting || 0,
      done: p.done || 0,
      total: p.total || 0,
      href: '/p/' + encodeURIComponent(p.name),
      asks: [],
      snoozed: [],
      notes: [],
    });
  }

  // Pull ALL open, non-deferred human asks from the board (never capped by the Bridge's asksAtOnce slice).
  if (app.S && app.S.tickets) {
    const allAsks = [];
    for (const t of app.S.tickets.values()) {
      if (!WAITING.has(t.state)) continue;
      const entry = t.project ? byProject.get(t.project) : null;
      if (!entry) continue;
      for (const a of asksOf(t)) {
        if (!a || a.to !== 'human' || !a.id || isDeferred(a, at)) continue;
        const options = Array.isArray(a.options) ? a.options.map(String) : [];
        let effects = null;
        if (a.effects && typeof a.effects === 'object') {
          const map = {};
          for (const opt of options) {
            if (Object.hasOwn(a.effects, opt)) {
              const txt = effectText(a.effects[opt]);
              if (txt) Object.defineProperty(map, opt, { value: txt, enumerable: true, writable: true, configurable: true });
            }
          }
          if (Object.keys(map).length) effects = map;
        }
        const attr = typeof app.askAttribution === 'function' ? app.askAttribution(t.id, a) : null;
        const askerSeat = (attr && attr.forSeat) || a.by || t.worker || t.lead || '';
        const recSeat = (attr && attr.recommendSeat) || (a.recommend ? askerSeat : '');
        const files = Array.isArray(t.files)
          ? t.files
            .filter((f) => f && typeof f.sha256 === 'string' && /^[0-9a-f]{64}$/.test(f.sha256) && typeof f.name === 'string' && f.name)
            .map((f) => ({
              sha256: f.sha256,
              name: f.name,
              type: typeof f.type === 'string' ? f.type : 'application/octet-stream',
              size: Number.isFinite(f.size) ? f.size : 0,
              by: typeof f.by === 'string' ? f.by : '',
            }))
          : [];
        allAsks.push({
          project: t.project,
          at: a.at || t.updated || 0,
          card: {
            id: a.id,
            ticketId: t.id,
            ticketName: t.name || t.id,
            ticketTitle: t.title || '',
            what: a.what || '',
            why: a.why || '',
            against: a.against || '',
            options,
            effects,
            files,
            recommend: a.recommend || null,
            forSeat: askerSeat,
            recommendSeat: recSeat,
            askedRecommend: (attr && attr.askedRecommend) || null,
            action: Boolean(a.action),
            worker: a.by || t.worker || t.lead || '',
            pinned: pinnedIds.has(a.id),
          },
        });
      }
    }
    allAsks.sort((x, y) => (y.card.pinned ? 1 : 0) - (x.card.pinned ? 1 : 0) || (y.at - x.at));
    for (const row of allAsks) {
      const entry = byProject.get(row.project);
      if (entry) entry.asks.push(row.card);
    }
  }

  for (const d of ex.deferred || []) {
    const entry = d && d.project ? byProject.get(d.project) : null;
    const a = d && d.approval;
    if (!entry || !a || !a.id) continue;
    entry.snoozed.push({
      id: a.id,
      ticketId: d.id,
      what: cleanLine(a.what || d.title || '', 200),
      worker: d.worker || d.lead || '',
      until: a.deferred && Number.isFinite(a.deferred.until) ? a.deferred.until : null,
      when: cleanLine(a.deferred && a.deferred.when ? a.deferred.when : '', 120),
      at: (a.deferred && Number.isFinite(a.deferred.at) ? a.deferred.at : d.updated) || 0,
    });
  }

  const seenNoteTicket = new Map();
  const addNoteItem = (pname, item) => {
    const entry = pname ? byProject.get(pname) : null;
    if (!entry || !item.title) return;
    let seen = seenNoteTicket.get(pname);
    if (!seen) { seen = new Set(); seenNoteTicket.set(pname, seen); }
    if (seen.has(item.ticketId)) return;
    seen.add(item.ticketId);
    entry.notes.push(item);
  };

  for (const t of ex.working || []) {
    addNoteItem(t.project, {
      ticketId: t.id,
      title: cleanLine(t.title, 160),
      state: 'in work',
      by: (t.last && t.last.by) || t.worker || '',
      text: cleanLine((t.last && t.last.text) || '', 200),
      at: (t.last && t.last.at) || t.touched || t.updated || 0,
    });
  }
  for (const t of ex.stale || []) {
    addNoteItem(t.project, {
      ticketId: t.id,
      title: cleanLine(t.title, 160),
      state: 'in work',
      by: (t.last && t.last.by) || t.worker || '',
      text: cleanLine((t.last && t.last.text) || '', 200),
      at: (t.last && t.last.at) || t.touched || t.updated || 0,
    });
  }
  for (const t of ex.checks || []) {
    addNoteItem(t.project, {
      ticketId: t.id,
      title: cleanLine(t.title, 160),
      state: 'waiting check',
      by: t.worker || '',
      text: cleanLine((t.doneNote && t.doneNote.evidence) || '', 200),
      at: t.updated || 0,
    });
  }
  for (const t of ex.lead || []) {
    addNoteItem(t.project, {
      ticketId: t.id,
      title: cleanLine(t.title, 160),
      state: 'with lead',
      by: t.worker || t.lead || '',
      text: cleanLine((t.approval && t.approval.what) || '', 200),
      at: t.updated || 0,
    });
  }
  for (const t of ex.foreman || []) {
    addNoteItem(t.project, {
      ticketId: t.id,
      title: cleanLine(t.title, 160),
      state: 'with router',
      by: t.worker || '',
      text: cleanLine((t.approval && t.approval.what) || '', 200),
      at: t.updated || 0,
    });
  }
  for (const t of ex.blocked || []) {
    addNoteItem(t.project, {
      ticketId: t.id,
      title: cleanLine(t.title, 160),
      state: 'blocked',
      by: t.worker || '',
      text: cleanLine(t.reason || '', 200),
      at: t.updated || 0,
    });
  }
  for (const t of ex.queuedUp || []) {
    addNoteItem(t.project, {
      ticketId: t.id,
      title: cleanLine(t.title, 160),
      state: 'queued',
      by: t.worker || '',
      text: '',
      at: t.updated || t.opened || 0,
    });
  }
  if (app.S && app.S.tickets) {
    for (const t of app.S.tickets.values()) {
      if (t.state === 'claimed' || t.state === 'claimed_done') {
        addNoteItem(t.project, {
          ticketId: t.id,
          title: cleanLine(t.title, 160),
          state: t.state === 'claimed_done' ? 'waiting check' : 'in work',
          by: t.worker || '',
          text: '',
          at: t.updated || t.opened || 0,
        });
      }
    }
  }
  for (const t of ex.finished || []) {
    addNoteItem(t.project, {
      ticketId: t.id,
      title: cleanLine(t.title, 160),
      state: 'done',
      by: t.worker || '',
      text: cleanLine(t.result || '', 200),
      at: t.closedAt || t.updated || 0,
    });
  }

  for (const entry of byProject.values()) {
    entry.notes.sort((a, b) => (b.at || 0) - (a.at || 0));
    entry.notes = entry.notes.slice(0, 12);
    entry.snoozedCount = entry.snoozed.length;
  }

  return [...byProject.values()];
}

function buildShipEngineering(app, ex) {
  const at = ex.at || Date.now();
  const problems = (ex.backup && Array.isArray(ex.backup.problems))
    ? ex.backup.problems.map((p) => cleanLine(p, 180)).filter(Boolean)
    : [];
  const forgeUnseen = (ex.forge && Array.isArray(ex.forge.unseen))
    ? ex.forge.unseen.map((u) => ({ repo: cleanLine(u.repo, 120), count: u.count || 0, text: cleanLine(u.text, 160) }))
    : [];
  const boxes = (ex.claudeAuth && Array.isArray(ex.claudeAuth.boxes))
    ? ex.claudeAuth.boxes.map((b) => {
      let status = 'signed in';
      if (b.loggedIn === null || b.loggedIn === undefined) status = 'not checked yet';
      else if (b.loggedIn === false) status = 'signed out';
      else if (b.expired) status = 'sign-in expired';
      else if (b.unknownExpiry) status = 'sign-in expiry unknown';
      else if (b.due) status = 'sign-in due soon';
      return {
        name: cleanLine(b.box, 64),
        status,
        loggedIn: b.loggedIn === true ? true : (b.loggedIn === false ? false : null),
        due: Boolean(b.due),
        expired: Boolean(b.expired),
        unknownExpiry: Boolean(b.unknownExpiry),
        expiresAt: Number.isFinite(b.expiresAt) ? b.expiresAt : null,
        checkedAt: Number.isFinite(b.checkedAt) ? b.checkedAt : null,
      };
    })
    : [];

  const sourceErrors = [];
  let rawWatchers = [];
  try {
    if (typeof app.watchersView !== 'function') throw new Error('watchersView unavailable');
    rawWatchers = app.watchersView(at);
    if (!Array.isArray(rawWatchers)) throw new Error('watchersView returned non-array');
  } catch {
    rawWatchers = [];
    sourceErrors.push({ name: 'Watchers', message: "Couldn't read the watchers" });
  }

  const services = rawWatchers.map((w) => {
    let status = 'up';
    if (w.alertState === 'down') status = 'down';
    else if (w.stale) status = 'stale';
    else if (w.ok === false) status = 'attention';
    else if (w.lastAt === null) status = 'never_seen';
    return {
      name: cleanLine(w.watcher, 64),
      box: cleanLine(w.box, 64),
      status,
      lastAt: Number.isFinite(w.lastAt) ? w.lastAt : null,
      everyMinutes: Number.isFinite(w.everyMinutes) ? w.everyMinutes : null,
      checked: Number.isFinite(w.checked) ? w.checked : null,
      stalled: Number.isFinite(w.stalled) ? w.stalled : null,
    };
  });

  // Group machine state purely from what the board already knows (seats, claudeAuth, watchers) - zero URLs or IPs.
  // Watcher faults appear once on their own service card; unknown sign-in expiry goes to the grey untracked strip.
  const machineMap = new Map();
  const ensureMachine = (rawName) => {
    const name = cleanLine(rawName, 64);
    if (!name) return null;
    let m = machineMap.get(name);
    if (!m) {
      m = {
        name,
        authStatus: null,
        loggedIn: null,
        authDue: false,
        authExpired: false,
        authUnknownExpiry: false,
        expiresAt: null,
        liveSeats: 0,
        totalSeats: 0,
        lastSeen: null,
        watchersUp: 0,
        watchersDown: 0,
        watchersNeverSeen: 0,
        status: 'ok',
      };
      machineMap.set(name, m);
    }
    return m;
  };
  for (const b of boxes) {
    const m = ensureMachine(b.name);
    if (!m) continue;
    m.authStatus = b.status;
    m.loggedIn = b.loggedIn;
    m.authDue = Boolean(b.due);
    m.authExpired = Boolean(b.expired);
    m.authUnknownExpiry = Boolean(b.unknownExpiry);
    m.expiresAt = b.expiresAt;
  }
  for (const s of ex.seats || []) {
    if (!s || !s.box) continue;
    const m = ensureMachine(s.box);
    if (!m) continue;
    m.totalSeats += 1;
    if (s.live) m.liveSeats += 1;
    if (Number.isFinite(s.lastSeen) && (!m.lastSeen || s.lastSeen > m.lastSeen)) m.lastSeen = s.lastSeen;
  }
  for (const w of services) {
    const m = ensureMachine(w.box);
    if (!m) continue;
    if (w.status === 'up') m.watchersUp += 1;
    else if (w.status === 'down' || w.status === 'stale' || w.status === 'attention') m.watchersDown += 1;
    else if (w.status === 'never_seen') m.watchersNeverSeen += 1;
  }
  const machines = [...machineMap.values()].map((m) => {
    const reasons = [];
    if (m.loggedIn === false) reasons.push('Signed out');
    else if (m.authExpired) reasons.push('Sign-in expired');
    else if (!m.authUnknownExpiry && m.authDue) reasons.push('Sign-in due soon');
    if (reasons.length > 0) m.status = 'attention';
    else if (m.authUnknownExpiry) m.status = 'quiet';
    else if (m.totalSeats === 0 && m.watchersUp === 0 && m.watchersNeverSeen > 0 && m.loggedIn === null) m.status = 'never_seen';
    else if (m.totalSeats === 0 && m.watchersUp === 0 && m.loggedIn === null) m.status = 'quiet';
    else if (m.totalSeats > 0 && m.liveSeats === 0 && m.watchersUp === 0 && m.loggedIn !== true) m.status = 'quiet';
    else m.status = 'ok';
    m.attentionReasons = reasons;
    return m;
  }).sort((a, b) => a.name.localeCompare(b.name));

  // Shared GPU and hardware holdings from the board's own holdingsView (no ticket numbers, no IPs, no free-text terms).
  let gpus = [];
  try {
    if (typeof app.holdingsView !== 'function') throw new Error('holdingsView unavailable');
    const hv = app.holdingsView(at);
    if (!hv || !Array.isArray(hv.queues)) throw new Error('holdingsView returned invalid shape');
    gpus = hv.queues.map((q) => ({
      resource: cleanLine(q.resource, 64),
      state: q.heldBy ? 'held' : 'free',
      holder: q.heldBy ? cleanLine(q.heldBy.holder, 64) : null,
      until: q.heldBy && Number.isFinite(q.heldBy.until) ? q.heldBy.until : null,
      overdue: Boolean(q.heldBy && q.heldBy.overdue),
      manualQueue: Boolean(q.paused),
      failedCheck: Boolean(q.failedCheck),
      waitingForCheck: Boolean(q.waitingForCheck),
      checkPass: q.lastCheck && typeof q.lastCheck.pass === 'boolean' ? q.lastCheck.pass : null,
      checkAt: q.lastCheck && Number.isFinite(q.lastCheck.at) ? q.lastCheck.at : null,
      queue: Array.isArray(q.requests)
        ? q.requests.slice(0, 8).map((r) => ({
          seat: cleanLine(r.seat, 64),
          lengthMs: Number.isFinite(r.lengthMs) ? r.lengthMs : null,
          place: r.place || 0,
        }))
        : [],
    }));
  } catch {
    gpus = [];
    sourceErrors.push({ name: 'Shared hardware', message: "Couldn't read the shared hardware" });
  }

  const backup = ex.backup ? {
    configured: Boolean(ex.backup.configured),
    lastAt: ex.backup.last && Number.isFinite(ex.backup.last.at) ? ex.backup.last.at : null,
    restoreAt: ex.backup.restore && Number.isFinite(ex.backup.restore.at) ? ex.backup.restore.at : null,
    problems,
    copies: Array.isArray(ex.backup.copies)
      ? ex.backup.copies.map((c) => ({
        name: cleanLine(c.name || '', 64),
        ok: !c.stale && c.ok !== false,
        lastAt: Number.isFinite(c.at) ? c.at : (Number.isFinite(c.lastAt) ? c.lastAt : null),
      }))
      : [],
  } : { configured: false, lastAt: null, restoreAt: null, problems, copies: [] };

  const storage = ex.files ? {
    bytes: Number.isFinite(ex.files.bytes) ? ex.files.bytes : 0,
    cap: Number.isFinite(ex.files.cap) ? ex.files.cap : 0,
    count: Number.isFinite(ex.files.count) ? ex.files.count : 0,
  } : { bytes: 0, cap: 0, count: 0 };

  const staleCount = (ex.stale || []).length;
  const uncheckedCount = (ex.unchecked || []).length;
  const wakeQueued = (ex.wakeQueue && Array.isArray(ex.wakeQueue.queued)) ? ex.wakeQueue.queued : [];
  const wakeCount = wakeQueued.length;
  const WAKE_STALE_MS = 60 * 60 * 1000;
  const wakeStaleSeats = wakeQueued.filter((q) => Array.isArray(q.items) && q.items.some((i) => Number.isFinite(i.at) && (at - i.at) > WAKE_STALE_MS)).length;
  const faultWatchers = services.filter((w) => w.status === 'down' || w.status === 'stale' || w.status === 'attention').length;
  const gpuAlerts = gpus.filter((g) => g.overdue || g.failedCheck).length;
  const machineAlerts = machines.filter((m) => m.status === 'attention').length;
  const backupAlert = problems.length > 0 ? 1 : 0;
  const rateLimitedUntil = (ex.forge && ex.forge.rateLimitedUntil) || null;
  const forgeAlert = (rateLimitedUntil || forgeUnseen.length > 0) ? 1 : 0;
  // Exact 1-to-1 match with Needs attention cards (waiting messages count only when waiting over an hour).
  const issueCount = sourceErrors.length + machineAlerts + gpuAlerts + faultWatchers + (staleCount > 0 ? 1 : 0) + (uncheckedCount > 0 ? 1 : 0) + (wakeStaleSeats > 0 ? 1 : 0) + backupAlert + forgeAlert;

  return {
    sourceErrors,
    problems,
    forgeUnseen,
    rateLimitedUntil,
    staleCount,
    uncheckedCount,
    wakeCount,
    wakeStaleSeats,
    boxes,
    machines,
    gpus,
    services,
    backup,
    storage,
    issueCount,
  };
}

function roomIcon(id) {
  switch (id) {
    case 'bridge':
      return '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="10" cy="10" r="2.2" fill="currentColor"/><path d="M10 3v3M10 14v3M3 10h3M14 10h3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
    case 'logs':
      return '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="4" y="3" width="12" height="14" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M7 7h6M7 10.5h6M7 14h4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
    case 'projects':
      return '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="3" y="4" width="6" height="5" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.5"/><rect x="11" y="4" width="6" height="5" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.5"/><rect x="3" y="11" width="6" height="5" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.5"/><rect x="11" y="11" width="6" height="5" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>';
    case 'engineering':
      return '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 6h12M4 10h12M4 14h12" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><circle cx="7" cy="6" r="1.8" fill="currentColor"/><circle cx="13" cy="10" r="1.8" fill="currentColor"/><circle cx="9" cy="14" r="1.8" fill="currentColor"/></svg>';
    case 'crew':
      return '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="7.5" cy="7" r="2.5" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="13.5" cy="7.5" r="2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M3.5 16c.5-2.6 2.2-4 4-4s3.5 1.4 4 4M11.5 15.5c.4-1.8 1.4-2.8 2.8-2.8 1.1 0 2 .8 2.3 2.3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
    default:
      return '';
  }
}

export const SHIP_CSS = `
:root{
  --bg:#09111f;
  --panel:#0e1829;
  --panel2:#132138;
  --ink:#eef3fb;
  --muted:#95a8c5;
  --line:#243652;
  --amber:#e8bd63;
  --amber-ink:#111722;
  --teal:#4fd1c5;
  --green:#3ddc97;
  --green-bg:#0d2922;
  --red:#f87171;
  --red-bg:#2c1419;
}
*{box-sizing:border-box}
html{scroll-padding-top:68px}
html,body{margin:0;padding:0;background:var(--bg);color:var(--ink);font:15px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;min-height:100%;overflow-x:clip}
a{color:var(--teal);text-decoration:none}
a:hover{text-decoration:underline}
button{font:inherit;color:inherit;cursor:pointer}
.ship-wrap{max-width:1360px;margin:0 auto;padding:14px 16px 28px}
.ship-top{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding-bottom:12px;border-bottom:1px solid var(--line)}
.ship-nav-desk{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ship-door{display:inline-flex;align-items:center;gap:7px;padding:9px 15px;min-height:42px;border-radius:999px;border:1px solid var(--line);background:var(--panel);color:var(--ink);font-weight:650;font-size:14px;text-decoration:none}
.ship-door:hover{border-color:#3a5580;text-decoration:none}
.ship-door.active{background:var(--amber);color:var(--amber-ink);border-color:var(--amber)}
.ship-door .badge{display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:20px;padding:0 6px;border-radius:999px;background:#163044;color:var(--teal);font-size:12px;font-weight:700}
.ship-door.active .badge{background:rgba(17,23,34,.18);color:var(--amber-ink)}
.ship-door .badge:empty{display:none}
.ship-mobile-title{display:none;font-size:18px;font-weight:750;color:var(--amber);letter-spacing:.01em}
.ship-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ship-pill{display:inline-flex;align-items:center;gap:6px;padding:7px 13px;min-height:38px;border-radius:999px;border:1px solid rgba(232,189,99,.45);background:rgba(232,189,99,.1);color:var(--amber);font-size:13px;font-weight:650}
.ship-signout{padding:7px 12px;min-height:38px;border-radius:999px;border:1px solid var(--line);background:transparent;color:var(--muted);font-size:13px;font-weight:600}
.ship-signout:hover{color:var(--ink);border-color:#3d567c}
.call-strip{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:46px;margin:12px 0 14px;padding:10px 14px;border-radius:12px;border:1px solid var(--line);background:var(--panel);font-size:14px}
.call-strip.live{border-color:rgba(61,220,151,.55);background:var(--green-bg)}
.call-strip-main{display:flex;align-items:center;gap:8px;min-width:0;flex:1;overflow:hidden}
.call-dot{width:9px;height:9px;border-radius:50%;background:var(--muted);flex:none}
.call-strip.live .call-dot{background:var(--green)}
.call-strip-text{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:600}
.call-strip-link{flex:none;font-weight:650;font-size:13px;color:var(--teal);padding:5px 10px;border-radius:8px;border:1px solid rgba(79,209,197,.35)}
.call-strip-link:hover{text-decoration:none;background:rgba(79,209,197,.1)}
.ship-rooms{min-height:340px}
.ship-room{display:none}
.ship-room.active{display:block}
.bridge-grid{display:grid;grid-template-columns:minmax(0,1.25fr) minmax(0,.85fr);gap:14px;align-items:start}
.bridge-col{display:flex;flex-direction:column;gap:14px;min-width:0}
.room-frame{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:16px;min-width:0}
.room-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:12px;flex-wrap:wrap}
.room-title{margin:0;font-size:13.5px;font-weight:750;letter-spacing:.07em;text-transform:uppercase;color:var(--amber)}
.room-pill{display:inline-flex;align-items:center;padding:3px 10px;border-radius:999px;border:1px solid rgba(232,189,99,.45);background:rgba(232,189,99,.12);color:var(--amber);font-size:12px;font-weight:700}
.room-pill.ok{border-color:rgba(61,220,151,.45);background:var(--green-bg);color:var(--green)}
.room-action{background:none;border:none;color:var(--teal);font-size:13.5px;font-weight:650;padding:4px 6px;min-height:34px;border-radius:6px}
.room-action:hover{background:rgba(79,209,197,.1)}
.room-empty{padding:14px;border-radius:10px;border:1px dashed var(--line);background:var(--panel2);color:var(--muted);font-size:14px}
.asks-stack{display:flex;flex-direction:column;gap:10px;min-width:0}
.ask-card{background:var(--panel2);border:1px solid var(--line);border-radius:12px;padding:13px 14px;display:flex;flex-direction:column;gap:8px;min-width:0}
.ask-card.pinned{border-color:var(--amber)}
.ask-card.decided-inline{border-color:var(--green);background:var(--green-bg)}
.ask-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12.5px;color:var(--muted)}
.ask-pin{padding:2px 7px;border-radius:999px;background:var(--amber);color:var(--amber-ink);font-size:11px;font-weight:750;text-transform:uppercase}
.ask-what{margin:0;font-size:16px;font-weight:700;color:var(--ink);overflow-wrap:anywhere}
.ask-what a{color:var(--ink);text-decoration:none}
.ask-what a:hover{color:var(--teal);text-decoration:underline}
.ask-what a.url,a.url{color:var(--teal);text-decoration:underline;text-underline-offset:3px;overflow-wrap:anywhere;word-break:break-word;display:inline;padding:6px 2px;margin:-6px -2px}
${PASTE_CSS}
.ask-why,.ask-against{margin:0;font-size:13.5px;color:#c3d2e8;white-space:pre-wrap;overflow-wrap:anywhere}
.ask-against{color:#d8c4a0}
.ask-files{border:1px solid rgba(79,209,197,.42);background:rgba(79,209,197,.08);border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:8px;min-width:0}
.ask-files-lab{display:block;font-size:12.5px;font-weight:700;color:var(--teal);letter-spacing:.02em}
.ask-files-more{margin:0;font-size:13px;color:var(--muted)}
.ask-files-more a{display:inline-flex;align-items:center;min-height:44px;font-weight:600}
.ask-file{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;min-width:0}
.ask-file-open{flex:1 1 11rem;min-width:0;display:flex;flex-direction:column;align-items:flex-start;justify-content:center;min-height:44px;padding:8px 12px;border-radius:9px;border:1px solid rgba(79,209,197,.55);background:var(--panel);color:var(--ink);text-decoration:none;overflow-wrap:anywhere}
.ask-file-open:hover{border-color:var(--teal);background:#14263f;text-decoration:none}
.ask-file-name{font-size:14px;font-weight:650;color:var(--ink);overflow-wrap:anywhere}
.ask-file-sub{font-size:12.5px;color:var(--muted);overflow-wrap:anywhere}
.ask-file-dl{display:inline-flex;align-items:center;justify-content:center;min-height:44px;min-width:44px;padding:0 12px;border-radius:9px;border:1px solid var(--line);background:var(--panel);color:var(--teal);font-size:13px;font-weight:650;text-decoration:none;flex:none}
.ask-file-dl:hover{border-color:var(--teal);text-decoration:none}
.ask-media{margin:0;display:flex;flex-direction:column;gap:6px;min-width:0}
.ask-media-link{display:block;min-height:0}
.ask-media img,.ask-media video{max-width:100%;max-height:55vh;border-radius:8px;border:1px solid var(--line);display:block}
.ask-media audio{width:100%;min-height:44px;display:block}
.ask-media-cap{display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;font-size:12.5px;color:var(--muted);overflow-wrap:anywhere}
.ask-opts{display:flex;flex-wrap:wrap;gap:8px;margin-top:2px}
.btn{display:inline-flex;align-items:center;justify-content:center;min-height:44px;min-width:44px;padding:8px 15px;border-radius:999px;border:1px solid var(--line);background:var(--panel);color:var(--ink);font-size:14px;font-weight:650;text-decoration:none}
.btn:hover{border-color:#3d5a87;text-decoration:none}
.btn:disabled{opacity:.55;cursor:not-allowed}
.btn-rec,.btn-primary{background:var(--amber);color:var(--amber-ink);border-color:var(--amber);font-weight:750}
.btn-rec:hover,.btn-primary:hover{border-color:#f4cf7a}
.btn-has-eff{flex-direction:column;align-items:flex-start;text-align:left;gap:2px;border-radius:14px;padding:9px 15px;max-width:100%;overflow-wrap:anywhere}
.opt-eff{font-size:12px;font-weight:550;opacity:.88;overflow-wrap:anywhere}
.btn-secondary{background:var(--panel2);border-color:var(--line);color:var(--ink);border-radius:10px}
.confirm-bar{margin-top:4px;padding:11px 12px;border-radius:10px;background:var(--panel);border:1px solid var(--amber);display:flex;flex-direction:column;gap:8px}
.confirm-bar[hidden],.note-saved[hidden],.status-msg:empty,.audio-wrap[hidden]{display:none}
.confirm-label{font-size:14px;font-weight:700;color:var(--ink)}
.confirm-eff{display:block;margin-top:3px;font-size:13px;font-weight:600;color:var(--amber)}
.confirm-note,.note-input{width:100%;min-height:44px;padding:8px 11px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink);font:inherit;font-size:14px}
.confirm-btns{display:flex;gap:8px;flex-wrap:wrap}
.note-row{display:flex;gap:8px;margin-top:2px}
.note-row input{flex:1 1 auto;min-width:0}
.note-saved{padding:8px 10px;border-radius:8px;border:1px solid rgba(61,220,151,.55);background:var(--green-bg);color:var(--ink);font-size:13px;overflow-wrap:anywhere}
.status-msg{font-size:13px;color:var(--muted)}
.status-msg.err{color:var(--red);padding:8px 10px;border-radius:8px;border:1px solid rgba(248,113,113,.55);background:var(--red-bg)}
.decided-main{margin:0;font-size:15px;color:var(--ink);overflow-wrap:anywhere}
.decided-main strong{color:var(--green)}
.decided-sub{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:13px;color:var(--muted);overflow-wrap:anywhere}
.decided-head{margin:12px 0 6px;font-size:12px;font-weight:750;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
.decided-list{display:flex;flex-direction:column;gap:8px}
.decided-list:empty{display:none}
.decided-item{padding:10px 12px;border-radius:10px;border:1px solid rgba(61,220,151,.45);background:var(--green-bg);display:flex;flex-direction:column;gap:4px;font-size:14px;overflow-wrap:anywhere}
.decided-item strong{color:var(--green)}
.decided-item-sub{font-size:12.5px;color:var(--muted)}
.more-btn{margin-top:10px;background:none;border:none;color:var(--teal);font-weight:650;font-size:14px;padding:6px 4px;min-height:40px;text-align:left}
.more-btn:hover{text-decoration:underline}
.ship-status-bar{position:sticky;top:0;z-index:65;min-height:46px;margin:8px 0 10px;padding:5px 12px;border-radius:10px;border:1px solid var(--line);background:var(--panel);display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.ship-status-bar.offline{border-color:rgba(248,113,113,.85);background:#2a1218}
.ship-rail-ok{display:inline-flex;align-items:center;gap:7px;font-size:13px;font-weight:600;color:var(--muted)}
.ship-rail-ok[hidden]{display:none}
.rail-dot{width:8px;height:8px;border-radius:50%;background:var(--green);flex:none}
.conn-banner{color:#fecaca;font-size:13px;font-weight:700;line-height:1.25;min-width:0;flex:1 1 auto;overflow-wrap:anywhere}
.conn-banner[hidden]{display:none}
.ship-status-actions{display:flex;align-items:center;gap:8px;flex:0 0 auto;flex-wrap:wrap}
.room-pill.warn{border-color:rgba(248,113,113,.65);color:#fecaca;background:rgba(248,113,113,.14)}
.call-strip.offline{border-color:rgba(248,113,113,.45);color:#fecaca}
.asks-banner,.voice-hold-banner{display:inline-flex;align-items:center;gap:6px}
.asks-banner[hidden],.voice-hold-banner[hidden]{display:none}
.asks-pending-btn{min-height:34px;padding:5px 14px;border-radius:999px;border:1.5px solid var(--amber);background:#1d1a10;color:var(--amber);font-weight:750;font-size:13px;text-align:center}
.asks-pending-btn:hover{background:#2d2614}
.voice-hold-stay{min-height:34px;padding:5px 11px;border-radius:999px;border:1px solid var(--line);background:var(--panel2);color:var(--muted);font-size:12.5px;font-weight:650}
.voice-hold-stay:hover{color:var(--ink)}
.station-hint{margin:8px 0 0;font-size:13px;color:var(--muted)}
.ask-card.closed-placeholder{border-style:dashed;border-color:var(--line);background:var(--panel2);justify-content:center;gap:8px;opacity:.92}
.closed-msg{margin:0;font-size:14px;font-weight:650;color:var(--amber)}
.closed-sub{margin:0;font-size:13px;color:var(--muted);overflow-wrap:anywhere}
.asks-alert{margin-bottom:10px;padding:10px 12px;border-radius:10px;border:1px solid rgba(248,113,113,.6);background:rgba(248,113,113,.12);color:#fecaca;font-size:13.5px;overflow-wrap:anywhere}
.asks-alert[hidden]{display:none}
.asks-orphans{display:flex;flex-direction:column;gap:8px;margin-bottom:10px}
.asks-orphans:empty{display:none}
.orphan-draft{padding:11px 12px;border-radius:10px;border:1px solid var(--amber);background:rgba(232,189,99,.1);display:flex;flex-direction:column;gap:8px}
.orphan-head{font-size:13.5px;font-weight:700;color:var(--amber);overflow-wrap:anywhere}
.orphan-what{font-size:13px;color:var(--muted);overflow-wrap:anywhere}
.orphan-text{width:100%;min-height:54px;padding:8px 10px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink);font:inherit;font-size:13.5px;resize:vertical}
.orphan-actions{display:flex;justify-content:flex-end}
.asks-behind{margin-top:8px;font-size:13px;color:var(--muted)}
.asks-behind[hidden]{display:none}
.status-list{display:flex;flex-direction:column;gap:8px}
.status-row{display:flex;align-items:baseline;justify-content:space-between;gap:10px;padding:10px 12px;border-radius:10px;border:1px solid var(--line);background:var(--panel2);min-width:0}
.status-main{min-width:0;flex:1;overflow-wrap:anywhere;font-size:14px}
.status-seat{color:var(--teal);font-weight:700;margin-right:8px}
.status-age{flex:none;font-size:12px;color:var(--muted);white-space:nowrap}
.log-preview-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.media-card{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border-radius:12px;border:1px solid var(--line);background:var(--panel2);min-width:0}
.media-top{display:flex;align-items:center;justify-content:space-between;gap:10px}
.media-info{min-width:0;flex:1}
.media-title{margin:0;font-size:15px;font-weight:700;color:var(--ink);overflow-wrap:anywhere}
.media-sub{margin:2px 0 0;font-size:13px;color:var(--muted);overflow-wrap:anywhere}
.audio-wrap audio{width:100%;height:40px;display:block}
.crew-pills{display:flex;flex-wrap:wrap;gap:8px}
.crew-pill{display:inline-flex;align-items:center;gap:7px;padding:7px 12px;min-height:38px;border-radius:10px;border:1px solid var(--line);background:var(--panel2);color:var(--ink);font-size:13.5px;font-weight:650;text-decoration:none}
.crew-pill:hover{border-color:#3a5580;text-decoration:none}
.crew-dot{width:8px;height:8px;border-radius:50%;background:var(--muted);flex:none}
.crew-dot.live{background:var(--green)}
.logs-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:14px;align-items:start}
.entry-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
.entry-row{padding:10px 12px;border-radius:10px;border:1px solid var(--line);background:var(--panel2);font-size:14px;overflow-wrap:anywhere}
.entry-seat{color:var(--teal);font-weight:700;margin-right:6px}
.summary-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:10px}
.summary-card{padding:12px 14px;border-radius:12px;border:1px solid var(--line);background:var(--panel2);display:flex;flex-direction:column;gap:6px;min-width:0}
.summary-card h3{margin:0;font-size:15px;color:var(--ink);overflow-wrap:anywhere}
.summary-meta{font-size:13px;color:var(--muted)}
.proj-tabs{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:14px}
.proj-tab{display:inline-flex;align-items:center;gap:7px;padding:8px 14px;min-height:44px;border-radius:999px;border:1px solid var(--line);background:var(--panel);color:var(--ink);font-size:14px;font-weight:650}
.proj-tab:hover{border-color:#3a5580}
.proj-tab.active{background:var(--amber);color:var(--amber-ink);border-color:var(--amber);font-weight:750}
.proj-tab .badge{display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:20px;padding:0 6px;border-radius:999px;background:#163044;color:var(--teal);font-size:12px;font-weight:700}
.proj-tab.active .badge{background:rgba(17,23,34,.18);color:var(--amber-ink)}
.proj-tab .badge.wait{background:rgba(232,189,99,.22);color:var(--amber)}
.proj-tab.active .badge.wait{background:rgba(17,23,34,.22);color:var(--amber-ink)}
.proj-head-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:14px;padding:13px 16px;border-radius:14px;border:1px solid var(--line);background:var(--panel)}
.proj-head-main{display:flex;flex-direction:column;gap:3px;min-width:0}
.proj-name{margin:0;font-size:18px;font-weight:750;color:var(--amber);overflow-wrap:anywhere}
.proj-stats{font-size:13.5px;color:var(--muted)}
.snooze-row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:11px 13px;border-radius:11px;border:1px solid var(--line);background:var(--panel2)}
.snooze-info{min-width:0;flex:1 1 200px;display:flex;flex-direction:column;gap:3px}
.snooze-what{font-size:14.5px;font-weight:650;color:var(--ink);overflow-wrap:anywhere}
.snooze-what a{color:var(--ink)}
.snooze-what a:hover{color:var(--teal)}
.snooze-meta{font-size:12.5px;color:var(--muted)}
.state-tag{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;font-size:11.5px;font-weight:700;border:1px solid var(--line);background:var(--panel);color:var(--muted);flex:none}
.state-tag.ok{border-color:rgba(61,220,151,.45);background:var(--green-bg);color:var(--green)}
.state-tag.warn{border-color:rgba(232,189,99,.5);background:rgba(232,189,99,.14);color:var(--amber)}
.state-tag.bad{border-color:rgba(248,113,113,.55);background:var(--red-bg);color:var(--red)}
.note-item{display:flex;flex-direction:column;gap:5px;padding:11px 13px;border-radius:11px;border:1px solid var(--line);background:var(--panel2);min-width:0}
.note-item-top{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.note-item-title{font-size:14.5px;font-weight:650;color:var(--ink);overflow-wrap:anywhere}
.note-item-title a{color:var(--ink)}
.note-item-title a:hover{color:var(--teal)}
.note-item-body{font-size:13.5px;color:#c3d2e8;overflow-wrap:anywhere}
.note-item-meta{font-size:12px;color:var(--muted)}
.eng-sections{display:flex;flex-direction:column;gap:14px}
.eng-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.eng-queue{margin:4px 0 0;padding:0;list-style:none;display:flex;flex-direction:column;gap:4px}
.eng-queue li{font-size:12.5px;color:#c3d2e8;padding:4px 8px;border-radius:6px;background:var(--panel);border:1px solid var(--line);overflow-wrap:anywhere}
.eng-ok-toggle{width:100%;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:12px 15px;min-height:46px;border-radius:12px;border:1px solid rgba(61,220,151,.4);background:var(--green-bg);color:var(--green);font-size:14.5px;font-weight:700;text-align:left}
.eng-ok-toggle:hover{border-color:var(--green)}
.eng-ok-body{margin-top:12px;display:flex;flex-direction:column;gap:12px}
.eng-ok-body[hidden]{display:none}
.eng-info-list{display:flex;flex-direction:column;gap:8px}
.eng-info-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 13px;border-radius:10px;border:1px solid var(--line);background:var(--panel2);font-size:13.5px;color:var(--muted);flex-wrap:wrap}
.eng-info-row strong{color:var(--ink)}
.note-toggle-btn{align-self:flex-start;background:none;border:none;color:var(--teal);font-size:13px;font-weight:650;padding:4px 0;min-height:34px}
.note-toggle-btn:hover{text-decoration:underline}
.room-caption{margin:0 0 12px;font-size:13.5px;color:var(--muted);font-style:italic}
.crew-room-shell{position:relative;border-radius:14px}
.crew-room-shell.touch-lamp-glow .proj-head-bar{background:radial-gradient(ellipse 60% 130% at 24% -20%,rgba(235,164,74,.26),transparent 65%),radial-gradient(ellipse 50% 120% at 78% -20%,rgba(79,165,214,.2),transparent 65%),var(--panel);border-color:rgba(232,189,99,.42)}
.crew-room-shell.touch-amber-glow .proj-head-bar{background:radial-gradient(ellipse 70% 130% at 50% -25%,rgba(232,189,99,.24),transparent 70%),var(--panel);border-color:rgba(232,189,99,.42)}
.crew-room-shell.touch-teal-glow .proj-head-bar{background:radial-gradient(ellipse 70% 130% at 50% -25%,rgba(79,209,197,.22),transparent 70%),var(--panel);border-color:rgba(79,209,197,.4)}
.crew-room-shell.touch-rose-glow .proj-head-bar{background:radial-gradient(ellipse 70% 130% at 50% -25%,rgba(244,114,142,.22),transparent 70%),var(--panel);border-color:rgba(244,114,142,.4)}
.feature-card{background:var(--panel2);border:1px solid var(--line);border-radius:12px;overflow:hidden;display:flex;flex-direction:column}
.feature-img{width:100%;height:auto;max-height:480px;object-fit:cover;display:block;background:#09111f;border-bottom:1px solid var(--line)}
.feature-img[hidden]{display:none}
.feature-pairs{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px 20px;padding:14px 16px}
.feature-pair{display:flex;flex-direction:column;gap:3px;min-width:0}
.feature-pair-head{margin:0;font-size:14px;font-weight:700;color:var(--amber);overflow-wrap:anywhere}
.feature-pair-text{margin:0;font-size:13.5px;color:#d4e0f2;line-height:1.45;overflow-wrap:anywhere}
.feature-prose{padding:14px 16px;font-size:14px;color:#d4e0f2;white-space:pre-line;line-height:1.5}
.shelf-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:12px;align-items:stretch}
.shelf-card{background:var(--panel2);border:1px solid var(--line);border-radius:12px;overflow:hidden;display:flex;flex-direction:column;min-width:0;height:100%}
.shelf-img{width:100%;aspect-ratio:16/9;object-fit:cover;display:block;background:#09111f;border-bottom:1px solid var(--line)}
.shelf-img[hidden]{display:none}
.shelf-body{padding:12px 14px;display:flex;flex-direction:column;gap:6px;min-width:0;flex:1}
.shelf-title-row{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}
.shelf-title{margin:0;font-size:15px;font-weight:700;color:var(--ink);overflow-wrap:anywhere}
.shelf-text{margin:0;font-size:13.5px;color:#c3d2e8;white-space:pre-wrap;overflow-wrap:anywhere}
.room-footnote{margin-top:12px;font-size:12.5px;color:var(--muted)}
.seat-frame{width:100%;min-height:140px;border:1px solid var(--line);border-radius:10px;background:#0f1828;display:block}
.ship-nav-phone{display:none}
.lock-cover{position:fixed;inset:0;z-index:9999;background:rgba(9,17,31,.98);display:flex;align-items:center;justify-content:center;padding:20px}
.lock-cover[hidden]{display:none}
.lock-card{max-width:420px;width:100%;background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:24px;text-align:center}
.lock-card h1{margin:0 0 10px;font-size:20px;color:var(--amber)}
.lock-card p{margin:0 0 16px;color:var(--muted);font-size:14px}
.lock-actions{display:flex;flex-direction:column;gap:10px}
.lock-err{margin:10px 0 0;color:var(--red);font-size:13px}
.lock-err:empty{display:none}
@media (max-width: 900px){
  .bridge-grid,.logs-grid,.log-preview-grid,.feature-pairs{grid-template-columns:1fr}
}
@media (max-width: 760px){
  .ship-wrap{padding:10px 10px 84px}
  .ship-status-bar{padding:5px 10px;min-height:44px}
  .conn-banner{font-size:12px}
  .ship-nav-desk{display:none}
  .ship-mobile-title{display:block}
  .ship-pill{font-size:12px;padding:6px 10px;min-height:34px}
  .ship-signout{font-size:12px;padding:6px 10px;min-height:34px}
  .call-strip{margin:10px 0 12px;padding:9px 11px;min-height:44px;font-size:13px}
  .room-frame{padding:13px}
  .ship-nav-phone{position:fixed;left:0;right:0;bottom:0;z-index:50;display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:4px;padding:6px 6px calc(6px + env(safe-area-inset-bottom,0px));background:#0a1323;border-top:1px solid var(--line)}
  .phone-door{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;min-height:52px;padding:5px 2px;border-radius:10px;border:1px solid var(--line);background:var(--panel);color:var(--ink);text-decoration:none;min-width:0}
  .phone-door:hover{text-decoration:none}
  .phone-door.active{background:var(--amber);color:var(--amber-ink);border-color:var(--amber)}
  .phone-door svg{width:17px;height:17px;flex:none}
  .phone-door-lbl{font-size:10.5px;font-weight:650;line-height:1.1;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .phone-door-count{font-size:10px;font-weight:700;color:var(--teal);line-height:1}
  .phone-door.active .phone-door-count{color:var(--amber-ink)}
  .phone-door-count:empty{display:none}
}
`;

export const SHIP_JS = `(() => {
  'use strict';
  const cfg = document.body.dataset;
  const VALID_ROOMS = ['bridge', 'logs', 'projects', 'engineering', 'crew'];
  const ROOM_TITLES = {
    bridge: 'Bridge',
    logs: 'Log Room',
    projects: 'Projects',
    engineering: 'Engineering',
    crew: 'Crew Quarters',
  };
  let activeRoom = VALID_ROOMS.includes(cfg.room) ? cfg.room : 'bridge';
  let isStation = cfg.station === '1';
  let stationTouchBound = false;
${CLIENT_LINKIFY_JS}
${CLIENT_PASTE_JS}
  let locked = false;
  let es = null;
  let lastTouchSent = 0;

  let latestSnap = null;
  let everConnected = false;
  let disconnectedSince = null;
  let reconnectTimer = null;
  let showAllAsks = false;
  let showOlderStatuses = false;
  let pendingAsksSnap = null;
  let flushTimer = null;
  const knownAskKeys = new Set();
  const askNodes = new Map();
  const cardInstances = new Map(); // key -> Set<cardRec>
  const askOps = new Map(); // key -> { decideSending, decideChoice, decideError, noteSending, noteError, noteSaved }
  const savedDrafts = new Map(); // key -> { note, confirmNote }
  const SHIP_DRAFT_PREFIX = 'muster-note-draft:ship|';
  function deleteShipDraft(key) {
    savedDrafts.delete(key);
    try { sessionStorage.removeItem(SHIP_DRAFT_PREFIX + key); } catch {}
  }
  function saveShipDraft(key, draft) {
    if (!draft || (!draft.note && !draft.confirmNote)) {
      deleteShipDraft(key);
      return;
    }
    savedDrafts.set(key, draft);
    if (isStation) return;
    try {
      sessionStorage.setItem(SHIP_DRAFT_PREFIX + key, JSON.stringify({
        note: typeof draft.note === 'string' ? draft.note : '',
        confirmNote: typeof draft.confirmNote === 'string' ? draft.confirmNote : '',
      }));
    } catch {}
  }
  function loadShipDrafts() {
    if (isStation) {
      try {
        for (const k of Object.keys(sessionStorage)) {
          if (k.indexOf(SHIP_DRAFT_PREFIX) === 0) sessionStorage.removeItem(k);
        }
      } catch {}
      return;
    }
    try {
      for (const k of Object.keys(sessionStorage)) {
        if (k.indexOf(SHIP_DRAFT_PREFIX) !== 0) continue;
        const dk = k.slice(SHIP_DRAFT_PREFIX.length);
        if (!dk) continue;
        const raw = sessionStorage.getItem(k);
        if (!raw) continue;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') continue;
        const note = typeof parsed.note === 'string' ? parsed.note : '';
        const confirmNote = typeof parsed.confirmNote === 'string' ? parsed.confirmNote : '';
        if (note || confirmNote) savedDrafts.set(dk, { note, confirmNote });
      }
    } catch {}
  }
  loadShipDrafts();
  const orphanDrafts = new Map(); // key -> { key, what, note, confirmNote }
  const closedNotices = new Map(); // key -> { key, what, node }
  const localDecided = new Map();
  let latestJustDecided = [];
  let lastAsksSig = null;
  let lastDecidedSig = null;
  let selectedProject = null;
  let selectedSeat = null;
  const projAskNodes = new Map();
  const projKnownAskKeys = new Set();
  const projClosedNotices = new Map();
  let lastProjTabsSig = null;
  let lastProjHeadSig = null;
  let lastProjSnoozeSig = null;
  let lastProjNotesSig = null;
  const expandedNotes = new Set();
  let engOkExpanded = false;
  const unsnoozing = new Set();

  const bridgeCtx = {
    room: 'bridge',
    listEl: () => $('bridge-asks-list'),
    pillEl: () => $('bridge-asks-pill'),
    moreBtn: () => $('bridge-asks-more'),
    behindBox: () => $('bridge-asks-behind'),
    decidedBox: () => $('bridge-asks-decided'),
    nodes: askNodes,
    knownKeys: knownAskKeys,
    closedNotices,
    emptyText: 'Nothing waiting on you right now.',
    allLocalDecided: true,
    sliceEnabled: true,
    pendingSnap: null,
    pendingCount: 0,
    lastSig: null,
  };
  const projCtx = {
    room: 'projects',
    listEl: () => $('proj-asks-list'),
    pillEl: () => $('proj-asks-pill'),
    moreBtn: () => null,
    behindBox: () => null,
    decidedBox: () => null,
    nodes: projAskNodes,
    knownKeys: projKnownAskKeys,
    closedNotices: projClosedNotices,
    emptyText: 'No open questions in this project.',
    allLocalDecided: false,
    sliceEnabled: false,
    pendingSnap: null,
    pendingCount: 0,
    lastSig: null,
  };

  const $ = (id) => document.getElementById(id);
  const mobileTitle = $('ship-mobile-title');
  const statusBar = $('ship-status-bar');
  const railOk = $('ship-rail-ok');
  const connBanner = $('ship-conn-banner');
  const voiceHoldBox = $('ship-voice-hold');
  let pendingVoiceRoom = null;
  let lastCrewSig = null;
  let lastCrewItemIds = new Set();
  let pendingCrewSnap = null;
  let crewSelTimer = null;
  const callStrip = $('call-strip');
  const callText = $('call-strip-text');
  const roomsBox = $('ship-rooms');
  const lockCover = $('ship-lock-cover');
  const lockMsg = $('ship-lock-msg');
  const lockErr = $('ship-lock-err');
  const lockUnlockBtn = $('ship-unlock-passkey');

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = String(text);
    return n;
  }

  function askKey(a) {
    return (a && a.id) || ('t:' + ((a && a.ticketId) || ''));
  }

  function getOp(key) {
    let op = askOps.get(key);
    if (!op) {
      op = { decideSending: false, decideChoice: null, decideError: '', noteSending: false, noteError: '', noteSaved: '' };
      askOps.set(key, op);
    }
    return op;
  }

  function fmtAge(ms, nowMs) {
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const sec = Math.max(0, Math.round(((nowMs || Date.now()) - ms) / 1000));
    if (sec < 60) return 'just now';
    const min = Math.floor(sec / 60);
    if (min < 60) return min + 'm ago';
    const hr = Math.floor(min / 60);
    if (hr < 48) return hr + 'h ago';
    return Math.floor(hr / 24) + 'd ago';
  }

  function fmtHHMM(ms) {
    if (!Number.isFinite(ms)) return '';
    const dt = new Date(ms);
    return String(dt.getHours()).padStart(2, '0') + ':' + String(dt.getMinutes()).padStart(2, '0');
  }

  function fmtClock(ms) {
    const hm = fmtHHMM(ms);
    return hm ? ' at ' + hm : '';
  }

  function scheduleReconnect() {
    if (locked || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (locked || disconnectedSince === null) return;
      fetchState(true).then((j) => { if (!j && !locked) scheduleReconnect(); });
    }, 5000);
  }

  function markDisconnected() {
    if (locked) return;
    if (disconnectedSince === null) disconnectedSince = Date.now();
    if (connBanner) {
      connBanner.textContent = 'No connection since ' + fmtHHMM(disconnectedSince) + ', this may be out of date.';
      connBanner.hidden = false;
    }
    if (railOk) railOk.hidden = true;
    if (statusBar) statusBar.classList.add('offline');
    const pill = $('bridge-asks-pill');
    if (pill) {
      pill.textContent = 'No connection';
      pill.className = 'room-pill warn';
    }
    document.querySelectorAll('[data-room-badge]').forEach((node) => { node.textContent = ''; });
    if (callStrip && callText && !callStrip.hidden) {
      callStrip.classList.remove('live');
      callStrip.classList.add('offline');
      callText.textContent = 'Call status unknown (no connection)';
    }
    if (!everConnected) {
      const list = $('bridge-asks-list');
      if (list && !list.querySelector('.ask-card')) {
        list.textContent = '';
        list.appendChild(el('div', 'room-empty', 'No connection to the board.'));
      }
    }
    scheduleReconnect();
  }

  function markConnected() {
    if (disconnectedSince !== null) {
      disconnectedSince = null;
      lastAsksSig = null;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (connBanner) {
      connBanner.hidden = true;
      connBanner.textContent = '';
    }
    if (railOk) railOk.hidden = false;
    if (statusBar) statusBar.classList.remove('offline');
    if (callStrip) callStrip.classList.remove('offline');
  }

  function deliverySentence(d) {
    const told = Array.isArray(d && d.told) ? d.told : [];
    if (!told.length) {
      return d && d.worker ? 'Saved on the board.' : 'Saved on the board (no seat holds it).';
    }
    return told.map((w) => {
      const seat = w.seat || 'the seat';
      if (w.gaveUp) return 'Could not reach ' + seat + '; waits in its inbox.';
      if (w.acked) return seat + ' has it.';
      if (w.sent) return seat + ' was sent it' + fmtClock(w.sent) + '.';
      if (!w.room) return 'Saved on the board; waits in ' + seat + "'s inbox.";
      return 'It is on its way to ' + seat + '.';
    }).join(' ');
  }

  function formatFailReason(r) {
    const raw = (r && r.data && r.data.message) || ('Failed (' + (r ? r.status : 0) + ')');
    const trimmed = String(raw).trim();
    return /[.!?]$/.test(trimmed) ? trimmed : trimmed + '.';
  }

  async function postJson(path, body) {
    let res;
    try {
      res = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
        credentials: 'same-origin',
      });
    } catch {
      markDisconnected();
      return { status: 0, ok: false, data: { message: 'The board did not answer.' } };
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && data && data.code === 'station_locked') engageLock(data.message);
    return { status: res.status, ok: res.ok, data };
  }

  const houseViewQuery = (typeof location !== 'undefined' && new URLSearchParams(location.search).get('view') === 'house') ? '?view=house' : '';

  async function fetchState(apply = true) {
    if (locked) return null;
    try {
      const r = await fetch('/api/ship/state' + houseViewQuery, { credentials: 'same-origin', cache: 'no-store' });
      const j = await r.json().catch(() => ({}));
      if (r.status === 401 && j && j.code === 'station_locked') {
        engageLock(j.message);
        return null;
      }
      if (r.status === 401) {
        wipeSignedOut();
        return null;
      }
      if (!r.ok || !j || !j.ok) {
        if (apply) markDisconnected();
        return null;
      }
      markConnected();
      if (apply) applySnapshot(j);
      return j;
    } catch {
      if (apply) markDisconnected();
      return null;
    }
  }

  function setRoom(room, push) {
    if (!VALID_ROOMS.includes(room) || locked) return;
    activeRoom = room;
    document.body.dataset.room = room;
    for (const r of VALID_ROOMS) {
      const panel = $('room-' + r);
      if (panel) panel.classList.toggle('active', r === room);
    }
    document.querySelectorAll('[data-room-link]').forEach((node) => {
      const on = node.getAttribute('data-room-link') === room;
      node.classList.toggle('active', on);
      if (on) node.setAttribute('aria-current', 'page');
      else node.removeAttribute('aria-current');
    });
    if (mobileTitle) mobileTitle.textContent = ROOM_TITLES[room] || 'Bridge';
    document.title = (ROOM_TITLES[room] || 'Bridge') + ' - muster';
    if (push) {
      const target = '/ship/' + room;
      if (location.pathname !== target) history.pushState({ room }, '', target);
    }
    syncPendingBannerForRoom();
  }

  function applyCounts(counts) {
    if (!counts || typeof counts !== 'object' || disconnectedSince !== null) return;
    for (const r of VALID_ROOMS) {
      const n = Number(counts[r] || 0);
      const txt = n > 0 ? String(n) : '';
      document.querySelectorAll('[data-room-badge="' + r + '"]').forEach((node) => { node.textContent = txt; });
    }
  }

  let shipCallActive = false;
  function applyCall(call) {
    shipCallActive = Boolean(call && call.active);
    if (!shipCallActive && document.hidden && es && !graceTimer) {
      if (sawActiveHidden) closeStream();
      else graceTimer = setTimeout(closeStream, 10000);
    }
    if (!callStrip || !callText) return;
    if (latestSnap && latestSnap.callEnabled === false) {
      callStrip.hidden = true;
      return;
    }
    callStrip.hidden = false;
    if (disconnectedSince !== null) return;
    if (!call || !call.active) {
      callStrip.classList.remove('live');
      callText.textContent = 'No call is on';
      return;
    }
    callStrip.classList.add('live');
    if (call.station) {
      callText.textContent = 'A call is on';
      return;
    }
    const seats = Array.isArray(call.seats) && call.seats.length
      ? call.seats.map((s) => (typeof s === 'string' ? s : (s && s.name) || '')).filter(Boolean).join(', ')
      : 'active';
    const parts = ['Call live: ' + (seats || 'active')];
    if (call.speaking) parts.push('speaking: ' + call.speaking);
    else if (call.talking) parts.push('listening');
    else if (call.pending && call.pending.mode === 'countdown') parts.push('sending soon');
    else if (call.pending && call.pending.mode === 'held') parts.push('words held');
    callText.textContent = parts.join(' · ');
  }

  function makePlayCard({ title, sub, audioSrc, openKey, href, linkLabel, primary }) {
    const card = el('div', 'media-card');
    const top = el('div', 'media-top');
    const info = el('div', 'media-info');
    info.appendChild(el('p', 'media-title', title));
    if (sub) info.appendChild(el('p', 'media-sub', sub));
    top.appendChild(info);
    let audioWrap = null;
    if (audioSrc) {
      const playBtn = el('button', 'btn' + (primary ? ' btn-primary' : ''), 'Play');
      playBtn.type = 'button';
      audioWrap = el('div', 'audio-wrap');
      audioWrap.hidden = true;
      playBtn.addEventListener('click', () => {
        sendTouch();
        audioWrap.hidden = false;
        let audio = audioWrap.querySelector('audio');
        if (!audio) {
          audio = document.createElement('audio');
          audio.controls = true;
          audio.preload = 'none';
          audio.src = audioSrc;
          audioWrap.appendChild(audio);
        }
        playBtn.textContent = 'Playing';
        if (openKey) postJson('/api/reports/opened', { key: openKey }).catch(() => {});
        const p = audio.play();
        if (p && typeof p.catch === 'function') p.catch(() => { playBtn.textContent = 'Play'; });
      });
      top.appendChild(playBtn);
    } else if (href) {
      const openA = el('a', 'btn', linkLabel || 'Open');
      openA.href = href;
      top.appendChild(openA);
    }
    card.appendChild(top);
    if (audioWrap) card.appendChild(audioWrap);
    if (href && audioSrc) {
      const foot = el('div', 'ask-meta');
      const a = el('a', '', linkLabel || 'Open');
      a.href = href;
      foot.appendChild(a);
      card.appendChild(foot);
    }
    return card;
  }

  function renderDecidedInlineCard(rec, ctx = bridgeCtx) {
    const card = el('article', 'ask-card decided-inline');
    card.setAttribute('role', 'status');
    card.dataset.askId = (rec.ask && rec.ask.id) || '';
    card.dataset.cardKey = rec.key;

    const main = el('p', 'decided-main');
    main.appendChild(document.createTextNode('You chose: '));
    main.appendChild(el('strong', '', rec.choice));
    const end = /[.!?]$/.test(rec.choice) ? ' ' : '. ';
    main.appendChild(document.createTextNode(end + (rec.applied ? rec.applied + '. ' : '') + deliverySentence(rec)));
    card.appendChild(main);

    const sub = el('div', 'decided-sub');
    const info = el('span', '');
    const parts = [];
    const what = rec.what || (rec.ask && (rec.ask.what || rec.ask.ticketTitle)) || '';
    if (what) parts.push(what);
    if (rec.note) parts.push('note "' + rec.note + '"');
    appendLinkedText(info, parts.join(' · '), !isStation);
    const tid = (rec.ask && rec.ask.ticketId) || rec.ticketId || '';
    if (tid) {
      if (parts.length) info.appendChild(document.createTextNode(' · '));
      const link = el('a', '', 'Open details');
      link.href = '/t/' + encodeURIComponent(tid);
      info.appendChild(link);
    }
    sub.appendChild(info);

    const dismiss = el('button', 'btn', 'Dismiss');
    dismiss.type = 'button';
    dismiss.addEventListener('click', () => {
      localDecided.delete(rec.key);
      for (const c of [bridgeCtx, projCtx]) {
        const clist = c.listEl();
        const e = c.nodes.get(rec.key);
        if (e && clist && e.node.parentNode === clist) e.node.remove();
        c.nodes.delete(rec.key);
        if (clist && !clist.querySelector('.ask-card')) {
          clist.textContent = '';
          clist.appendChild(el('div', 'room-empty', c.emptyText));
        }
      }
      schedulePendingFlush(20);
    });
    sub.appendChild(dismiss);
    card.appendChild(sub);
    return card;
  }

  function showPageAlert(msg) {
    for (const id of ['bridge-asks-alert', 'proj-asks-alert']) {
      const box = $(id);
      if (!box) continue;
      if (!msg) {
        box.hidden = true;
        box.textContent = '';
      } else {
        box.textContent = msg;
        box.hidden = false;
      }
    }
  }

  function renderOrphanDrafts() {
    for (const id of ['bridge-asks-orphans', 'proj-asks-orphans']) {
      const box = $(id);
      if (!box) continue;
      box.textContent = '';
      for (const [key, item] of orphanDrafts) {
        const card = el('div', 'orphan-draft');
        card.dataset.orphanKey = key;
        card.appendChild(el('div', 'orphan-head', 'This question left the list (answered, withdrawn or put off).'));
        if (item.what) card.appendChild(el('div', 'orphan-what', item.what));
        const parts = [];
        if (item.confirmNote && item.confirmNote.trim()) parts.push(item.confirmNote);
        if (item.note && item.note.trim()) parts.push(item.note);
        const ta = document.createElement('textarea');
        ta.className = 'orphan-text';
        ta.readOnly = true;
        ta.value = parts.join('\\n');
        ta.setAttribute('aria-label', 'Saved typed text from closed question');
        card.appendChild(ta);
        const actions = el('div', 'orphan-actions');
        const dismiss = el('button', 'btn', 'Dismiss');
        dismiss.type = 'button';
        dismiss.addEventListener('click', () => {
          orphanDrafts.delete(key);
          renderOrphanDrafts();
        });
        actions.appendChild(dismiss);
        card.appendChild(actions);
        box.appendChild(card);
      }
    }
  }

  function liveCardInstances(key) {
    const set = cardInstances.get(key);
    if (!set) return [];
    const alive = [];
    for (const rec of [...set]) {
      if (rec.node && rec.node.isConnected) alive.push(rec);
      else set.delete(rec);
    }
    if (!set.size) cardInstances.delete(key);
    return alive;
  }

  function syncCardRec(rec, op, opts = {}) {
    const decideBusy = op.decideSending;
    const noteBusy = op.noteSending;
    rec.btnYes.disabled = decideBusy;
    rec.btnNo.disabled = decideBusy;
    rec.confirmNote.disabled = decideBusy;
    for (const b of rec.optButtons) b.disabled = decideBusy;
    if (decideBusy) {
      rec.btnYes.textContent = 'Sending';
    } else if (op.decideError) {
      rec.btnYes.textContent = 'Try again';
    } else {
      rec.btnYes.textContent = 'Confirm';
    }

    rec.noteBtn.disabled = noteBusy;
    rec.noteInput.disabled = noteBusy;
    if (noteBusy) {
      rec.noteBtn.textContent = 'Sending';
    } else if (op.noteError) {
      rec.noteBtn.textContent = 'Try again';
    } else {
      rec.noteBtn.textContent = 'Note';
    }
    if (opts.clearNoteInput) {
      rec.noteInput.value = '';
      if (document.activeElement === rec.noteInput) rec.noteInput.blur();
    } else if (document.activeElement !== rec.noteInput) {
      const d = savedDrafts.get(rec.key);
      const wantNote = d && typeof d.note === 'string' ? d.note : '';
      if (rec.noteInput.value !== wantNote) rec.noteInput.value = wantNote;
    }
    if (opts.clearConfirmNote) {
      rec.confirmNote.value = '';
    } else if (document.activeElement !== rec.confirmNote) {
      const d = savedDrafts.get(rec.key);
      const wantConfirm = d && typeof d.confirmNote === 'string' ? d.confirmNote : '';
      if (rec.confirmNote.value !== wantConfirm) rec.confirmNote.value = wantConfirm;
    }

    rec.noteSaved.textContent = op.noteSaved || '';
    rec.noteSaved.hidden = !op.noteSaved;

    const errText = op.decideError || op.noteError || '';
    if (errText) {
      rec.statusMsg.className = 'status-msg err';
      rec.statusMsg.setAttribute('role', 'alert');
      rec.statusMsg.textContent = errText;
    } else {
      rec.statusMsg.className = 'status-msg';
      rec.statusMsg.removeAttribute('role');
      rec.statusMsg.textContent = '';
    }
  }

  function syncAskCards(key, opts = {}) {
    const op = getOp(key);
    const alive = liveCardInstances(key);
    for (const rec of alive) syncCardRec(rec, op, opts);
    return alive.length > 0;
  }

  function showDecidedInPlace(a, key, card, { choice, note, srv }) {
    const list = $('bridge-asks-list');
    deleteShipDraft(key);
    orphanDrafts.delete(key);
    askOps.delete(key);
    renderOrphanDrafts();
    showPageAlert('');
    const rec = {
      key,
      ask: a,
      ticketId: a.ticketId,
      ticketName: a.ticketName,
      worker: a.worker,
      what: (srv && srv.what) || a.what || a.ticketTitle,
      choice: (srv && srv.choice) || choice,
      applied: (srv && srv.applied) || (a.effects && Object.hasOwn(a.effects, choice) ? a.effects[choice] : ''),
      note: (srv && typeof srv.note === 'string' && srv.note) ? srv.note : (note || ''),
      at: (srv && srv.at) || Date.now(),
      told: (srv && Array.isArray(srv.told))
        ? srv.told
        : (a.worker ? [{ seat: a.worker, sent: null, acked: null, gaveUp: null, room: true }] : []),
    };
    localDecided.set(key, rec);
    const decidedNode = renderDecidedInlineCard(rec);
    const entry = askNodes.get(key);
    const oldNode = (entry && entry.node) || card;
    if (list && oldNode && oldNode.parentNode === list) {
      list.replaceChild(decidedNode, oldNode);
    }
    askNodes.set(key, {
      node: decidedNode,
      sig: 'decided:' + JSON.stringify(rec.told) + '|' + rec.note + '|' + rec.applied,
      ask: a,
      decided: true,
      cardRec: null,
    });
    // Also replace any secondary card instances rendered for this ask in other rooms.
    for (const inst of liveCardInstances(key)) {
      if (inst.node !== oldNode && inst.node.parentNode) {
        inst.node.parentNode.replaceChild(renderDecidedInlineCard(rec), inst.node);
      }
    }
    cardInstances.delete(key);
  }

  function viewableFileKind(name) {
    const n = String(name || '').trim().toLowerCase();
    if (n.endsWith('.md') || n.endsWith('.markdown')) return 'markdown';
    if (n.endsWith('.txt')) return 'text';
    if (n.endsWith('.html') || n.endsWith('.htm')) return 'html';
    return null;
  }

  function formatFileSize(n) {
    const v = Number(n) || 0;
    if (v < 1024) return v + ' B';
    if (v < 1048576) return (v / 1024).toFixed(1) + ' KB';
    return (v / 1048576).toFixed(1) + ' MB';
  }

  function renderAskFiles(a, backPath) {
    const fs = Array.isArray(a && a.files)
      ? a.files.filter((f) => f && typeof f.sha256 === 'string' && /^[0-9a-f]{64}$/.test(f.sha256) && f.name)
      : [];
    if (!fs.length || !a.ticketId) return null;
    const wrap = el('div', 'ask-files');
    wrap.setAttribute('aria-label', 'Files on this card');
    const by = [...new Set(fs.map((f) => f.by).filter(Boolean))];
    const labText = fs.length + ' file' + (fs.length === 1 ? '' : 's') + (by.length === 1 ? ' from ' + by[0] : '');
    wrap.appendChild(el('span', 'ask-files-lab', labText));
    if (fs.length > 4) {
      const more = el('p', 'ask-files-more');
      const earlier = fs.length - 4;
      more.appendChild(document.createTextNode(earlier + ' earlier file' + (earlier === 1 ? '' : 's') + ' on '));
      const tLink = el('a', '', 'the ticket');
      tLink.href = '/t/' + encodeURIComponent(a.ticketId);
      more.appendChild(tLink);
      wrap.appendChild(more);
    }
    const back = backPath && backPath.startsWith('/ship') ? backPath : '/ship';
    for (const f of fs.slice(-4)) {
      const rawUrl = '/api/tickets/' + encodeURIComponent(a.ticketId) + '/files/' + encodeURIComponent(f.sha256);
      const dlUrl = rawUrl + '?download=1';
      const type = String(f.type || 'application/octet-stream');
      const subParts = [type, formatFileSize(f.size)];
      if (f.by) subParts.push('from ' + f.by);
      const subText = subParts.join(' · ');

      const makeMediaCap = () => {
        const cap = el('figcaption', 'ask-media-cap');
        const info = el('span', '');
        const nm = el('span', 'ask-file-name', f.name);
        info.appendChild(nm);
        info.appendChild(document.createTextNode(' · ' + formatFileSize(f.size) + (f.by ? ' · from ' + f.by : '')));
        cap.appendChild(info);
        const dl = el('a', 'ask-file-dl', 'Download');
        dl.href = dlUrl;
        dl.setAttribute('download', '');
        cap.appendChild(dl);
        return cap;
      };

      if (/^image\\/(png|jpeg|gif|webp)$/i.test(type)) {
        const fig = el('figure', 'ask-media');
        const aImg = el('a', 'ask-media-link');
        aImg.href = rawUrl;
        const img = document.createElement('img');
        img.src = rawUrl;
        img.alt = f.name;
        img.loading = 'lazy';
        aImg.appendChild(img);
        fig.appendChild(aImg);
        fig.appendChild(makeMediaCap());
        wrap.appendChild(fig);
        continue;
      }
      if (/^video\\/(mp4|webm)$/i.test(type)) {
        const fig = el('figure', 'ask-media');
        const vid = document.createElement('video');
        vid.controls = true;
        vid.playsInline = true;
        vid.preload = 'metadata';
        vid.src = rawUrl;
        vid.setAttribute('aria-label', f.name);
        fig.appendChild(vid);
        fig.appendChild(makeMediaCap());
        wrap.appendChild(fig);
        continue;
      }
      if (/^audio\\/(mpeg|mp4|wav|x-wav|ogg|webm)$/i.test(type)) {
        const fig = el('figure', 'ask-media');
        const aud = document.createElement('audio');
        aud.controls = true;
        aud.preload = 'none';
        aud.src = rawUrl;
        aud.setAttribute('aria-label', f.name);
        fig.appendChild(aud);
        fig.appendChild(makeMediaCap());
        wrap.appendChild(fig);
        continue;
      }

      const row = el('div', 'ask-file');
      const openLink = el('a', 'ask-file-open');
      if (viewableFileKind(f.name)) {
        openLink.href = '/t/' + encodeURIComponent(a.ticketId) + '/files/' + encodeURIComponent(f.sha256) + '?back=' + encodeURIComponent(back);
        openLink.setAttribute('data-file-view', '1');
      } else {
        openLink.href = rawUrl;
      }
      openLink.appendChild(el('span', 'ask-file-name', f.name));
      openLink.appendChild(el('span', 'ask-file-sub', subText));
      row.appendChild(openLink);
      const dl = el('a', 'ask-file-dl', 'Download');
      dl.href = dlUrl;
      dl.setAttribute('download', '');
      row.appendChild(dl);
      wrap.appendChild(row);
    }
    return wrap;
  }

  function createAskCard(a, opts = {}) {
    const key = opts.key || askKey(a);
    const carry = opts.carry !== undefined ? opts.carry : (savedDrafts.get(key) || null);
    const card = el('article', 'ask-card' + (a.pinned ? ' pinned' : ''));
    card.dataset.askId = a.id;
    card.dataset.cardKey = key;

    const meta = el('div', 'ask-meta');
    if (a.pinned) meta.appendChild(el('span', 'ask-pin', 'On this call'));
    const asker = a.forSeat || a.worker || '';
    const recSeat = a.recommendSeat || asker;
    const recChanged = Boolean(a.recommend && recSeat && asker && recSeat !== asker);
    const whoParts = [];
    if (asker) whoParts.push(asker);
    if (a.recommend) {
      if (recChanged) {
        const orig = a.askedRecommend && a.askedRecommend !== a.recommend ? ' (originally ' + a.askedRecommend + ')' : '';
        whoParts.push(recSeat + ' recommends ' + a.recommend + orig);
      } else if (recSeat && !asker) {
        whoParts.push(recSeat + ' recommends ' + a.recommend);
      } else {
        whoParts.push('recommends ' + a.recommend);
      }
    }
    if (whoParts.length) meta.appendChild(el('span', '', whoParts.join(' · ')));
    if (a.ticketId) {
      const tLink = el('a', '', a.ticketName || a.ticketId);
      tLink.href = '/t/' + encodeURIComponent(a.ticketId);
      meta.appendChild(tLink);
    }
    if (a.id) {
      const advLink = el('a', '', 'Advisors');
      advLink.href = '/advisors/' + encodeURIComponent(a.id);
      meta.appendChild(advLink);
    }
    card.appendChild(meta);

    const whatP = el('p', 'ask-what');
    appendLinkedText(whatP, a.what || a.ticketTitle, !isStation);
    card.appendChild(whatP);
    if (a.why) {
      const whyP = el('p', 'ask-why');
      appendLinkedText(whyP, a.why, !isStation);
      card.appendChild(whyP);
    }
    if (a.against) {
      const agP = el('p', 'ask-against');
      agP.appendChild(document.createTextNode('Against: '));
      appendLinkedText(agP, a.against, !isStation);
      card.appendChild(agP);
    }
    const filesBox = renderAskFiles(a, opts.backPath || (location.pathname && location.pathname.startsWith('/ship') ? location.pathname : '/ship'));
    if (filesBox) card.appendChild(filesBox);

    const optsBox = el('div', 'ask-opts');
    const optButtons = [];
    const statusMsg = el('div', 'status-msg');
    const noteSaved = el('div', 'note-saved');
    noteSaved.setAttribute('role', 'status');

    const confirmBar = el('div', 'confirm-bar');
    confirmBar.hidden = true;
    const confirmLabel = el('div', 'confirm-label');
    const confirmNote = document.createElement('input');
    confirmNote.type = 'text';
    confirmNote.className = 'confirm-note';
    confirmNote.placeholder = 'Optional short note...';
    if (carry && typeof carry.confirmNote === 'string') confirmNote.value = carry.confirmNote;
    confirmNote.addEventListener('input', () => {
      const cur = savedDrafts.get(key) || { note: '', confirmNote: '' };
      cur.confirmNote = confirmNote.value;
      saveShipDraft(key, cur);
      for (const inst of liveCardInstances(key)) {
        if (inst.confirmNote !== confirmNote && inst.confirmNote.value !== confirmNote.value) {
          inst.confirmNote.value = confirmNote.value;
        }
      }
    });
    const confirmBtns = el('div', 'confirm-btns');
    const btnYes = el('button', 'btn btn-primary', 'Confirm');
    btnYes.type = 'button';
    const btnNo = el('button', 'btn', 'Cancel');
    btnNo.type = 'button';
    confirmBtns.appendChild(btnYes);
    confirmBtns.appendChild(btnNo);
    confirmBar.appendChild(confirmLabel);
    confirmBar.appendChild(confirmNote);
    const confirmTray = attachPasteTray(confirmNote, { isStation: () => isStation });
    confirmBar.appendChild(confirmBtns);

    const noteRow = el('div', 'note-row');
    const noteInput = document.createElement('input');
    noteInput.type = 'text';
    noteInput.className = 'note-input';
    noteInput.placeholder = "Add a note (this doesn't answer the question)";
    if (carry && typeof carry.note === 'string') noteInput.value = carry.note;
    noteInput.addEventListener('input', () => {
      const cur = savedDrafts.get(key) || { note: '', confirmNote: '' };
      cur.note = noteInput.value;
      saveShipDraft(key, cur);
      for (const inst of liveCardInstances(key)) {
        if (inst.noteInput !== noteInput && inst.noteInput.value !== noteInput.value) {
          inst.noteInput.value = noteInput.value;
        }
      }
    });
    const noteBtn = el('button', 'btn', 'Note');
    noteBtn.type = 'button';
    noteRow.appendChild(noteInput);
    noteRow.appendChild(noteBtn);

    // Per-card confirm record: this card sends ONLY the question and choice shown on this card.
    const cardRec = {
      key,
      ask: a,
      node: card,
      meta,
      selectedChoice: null,
      optButtons,
      confirmBar,
      confirmLabel,
      confirmNote,
      confirmTray,
      btnYes,
      btnNo,
      noteInput,
      noteTray: null,
      noteBtn,
      noteSaved,
      statusMsg,
    };

    function effectFor(choice) {
      return a.effects && Object.hasOwn(a.effects, choice) ? a.effects[choice] : '';
    }

    function setConfirmLabel(choice) {
      confirmLabel.textContent = '';
      confirmLabel.appendChild(document.createTextNode('Confirm "' + choice + '"?'));
      const eff = effectFor(choice);
      if (eff) confirmLabel.appendChild(el('span', 'confirm-eff', 'Also: ' + eff + '.'));
    }

    function showConfirm(choice) {
      const op = getOp(key);
      if (op.decideSending) return;
      cardRec.selectedChoice = choice;
      const d = savedDrafts.get(key);
      if (d && typeof d.confirmNote === 'string' && confirmNote.value !== d.confirmNote) {
        confirmNote.value = d.confirmNote;
      }
      setConfirmLabel(choice);
      op.decideError = '';
      confirmBar.hidden = false;
      syncAskCards(key);
    }

    const existingOp = askOps.get(key);
    if (existingOp && existingOp.decideChoice && (existingOp.decideSending || existingOp.decideError)) {
      cardRec.selectedChoice = existingOp.decideChoice;
      setConfirmLabel(existingOp.decideChoice);
      confirmBar.hidden = false;
    }

    for (const opt of a.options || []) {
      const isRec = a.recommend === opt;
      const eff = effectFor(opt);
      const recTag = isRec ? (recChanged ? ' (recommended by ' + recSeat + ')' : ' (recommended)') : '';
      if (isStation && eff) {
        const box = el('div', 'btn btn-has-eff station-blocked');
        box.setAttribute('aria-disabled', 'true');
        box.appendChild(el('span', 'opt-text', opt + recTag));
        box.appendChild(el('span', 'opt-eff', eff + ' · Do this on your own screen'));
        optsBox.appendChild(box);
        continue;
      }
      const b = el('button', 'btn' + (isRec ? ' btn-rec' : '') + (eff ? ' btn-has-eff' : ''));
      b.type = 'button';
      b.appendChild(el('span', 'opt-text', opt + recTag));
      if (eff) b.appendChild(el('span', 'opt-eff', eff));
      b.addEventListener('click', () => { sendTouch(); showConfirm(opt); });
      optButtons.push(b);
      optsBox.appendChild(b);
    }

    btnNo.addEventListener('click', () => {
      const op = getOp(key);
      if (op.decideSending) return;
      cardRec.selectedChoice = null;
      op.decideChoice = null;
      op.decideError = '';
      confirmBar.hidden = true;
      syncAskCards(key);
      schedulePendingFlush(20);
    });

    btnYes.addEventListener('click', async () => {
      const op = getOp(key);
      const choice = cardRec.selectedChoice;
      if (op.decideSending || !choice) return;
      const sentNote = confirmNote.value.trim();
      op.decideSending = true;
      op.decideChoice = choice;
      op.decideError = '';
      showPageAlert('');
      syncAskCards(key);

      if (confirmTray && confirmTray.hasPending()) {
        try {
          await confirmTray.uploadAll('/api/tickets/' + encodeURIComponent(a.ticketId) + '/upload');
        } catch (err) {
          op.decideSending = false;
          op.decideError = 'Could not send your picture: ' + (err && err.message ? err.message : 'upload failed') + ' Your words and picture are still here; tap Try again.';
          const shownOnCard = syncAskCards(key);
          if (!shownOnCard) showPageAlert(op.decideError);
          return;
        }
      }

      const r = await postJson('/api/tickets/' + encodeURIComponent(a.ticketId) + '/decide', {
        approval: a.id,
        choice,
        note: sentNote,
      });
      if (r.ok) {
        if (confirmTray) confirmTray.clear();
        const fresh = await fetchState(false);
        const freshDecided = fresh && fresh.asks && Array.isArray(fresh.asks.justDecided) ? fresh.asks.justDecided : [];
        const srv = freshDecided.find((d) => d.approval === a.id) || latestJustDecided.find((d) => d.approval === a.id) || null;
        showDecidedInPlace(a, key, card, { choice, note: sentNote, srv });
        if (typeof opts.onDecided === 'function') opts.onDecided({ ask: a, choice, note: sentNote, srv });
        if (fresh) {
          lastAsksSig = null;
          applySnapshot(fresh);
        } else {
          lastAsksSig = null;
          fetchState(true);
        }
        return;
      }
      if (r.status === 0 || r.status === 409) {
        const chk = await fetchState(false);
        const chkDecided = chk && chk.asks && Array.isArray(chk.asks.justDecided) ? chk.asks.justDecided : [];
        const srv = chkDecided.find((d) => d.approval === a.id) || latestJustDecided.find((d) => d.approval === a.id) || null;
        if (srv) {
          showDecidedInPlace(a, key, card, { choice: srv.choice || choice, note: srv.note || '', srv });
          if (typeof opts.onDecided === 'function') opts.onDecided({ ask: a, choice: srv.choice || choice, note: srv.note || '', srv });
          if (chk) { lastAsksSig = null; applySnapshot(chk); }
          return;
        }
      }
      op.decideSending = false;
      op.decideError = 'Could not send your answer: ' + formatFailReason(r) + ' Your words are still here; tap Try again.';
      const shownOnCard = syncAskCards(key);
      if (!shownOnCard) showPageAlert(op.decideError);
    });

    noteBtn.addEventListener('click', async () => {
      const op = getOp(key);
      if (op.noteSending) return;
      const text = noteInput.value.trim();
      const hasPics = !!(cardRec.noteTray && cardRec.noteTray.hasPending());
      if (!text && !hasPics) return;
      op.noteSending = true;
      op.noteError = '';
      op.noteSaved = '';
      showPageAlert('');
      syncAskCards(key);

      if (hasPics) {
        try {
          await cardRec.noteTray.uploadAll('/api/tickets/' + encodeURIComponent(a.ticketId) + '/upload');
        } catch (err) {
          op.noteSending = false;
          op.noteError = 'Could not send your picture: ' + (err && err.message ? err.message : 'upload failed') + ' Your words and picture are still here; tap Try again.';
          const shownOnCard = syncAskCards(key);
          if (!shownOnCard) showPageAlert(op.noteError);
          return;
        }
      }
      if (!text) {
        op.noteSending = false;
        if (cardRec.noteTray) cardRec.noteTray.clear();
        op.noteSaved = 'Picture attached.';
        op.noteError = '';
        syncAskCards(key);
        schedulePendingFlush(20);
        return;
      }

      const r = await postJson('/api/tickets/' + encodeURIComponent(a.ticketId) + '/note', { text });
      op.noteSending = false;
      if (r.ok) {
        if (cardRec.noteTray) cardRec.noteTray.clear();
        const cur = savedDrafts.get(key);
        if (cur) { cur.note = ''; saveShipDraft(key, cur); }
        op.noteSaved = 'Note saved.';
        op.noteError = '';
        syncAskCards(key, { clearNoteInput: true });
        schedulePendingFlush(20);
      } else {
        op.noteError = 'Could not save your note: ' + formatFailReason(r) + ' Your words are still here; tap Try again.';
        const shownOnCard = syncAskCards(key);
        if (!shownOnCard) showPageAlert(op.noteError);
      }
    });

    card.appendChild(optsBox);
    card.appendChild(confirmBar);
    card.appendChild(noteRow);
    cardRec.noteTray = attachPasteTray(noteInput, { isStation: () => isStation, afterEl: noteRow });
    card.appendChild(noteSaved);
    card.appendChild(statusMsg);

    if (!cardInstances.has(key)) cardInstances.set(key, new Set());
    cardInstances.get(key).add(cardRec);
    syncCardRec(cardRec, getOp(key));
    return cardRec;
  }

  function updateCardPinInPlace(entry, nextAsk) {
    if (!entry || !entry.cardRec) return;
    const pinned = Boolean(nextAsk && nextAsk.pinned);
    entry.node.classList.toggle('pinned', pinned);
    const meta = entry.cardRec.meta;
    if (meta) {
      const curPin = meta.querySelector('.ask-pin');
      if (pinned && !curPin) {
        meta.insertBefore(el('span', 'ask-pin', 'On this call'), meta.firstChild);
      } else if (!pinned && curPin) {
        curPin.remove();
      }
    }
    // Update only the pinned flag in entry.ask/entry.sig so any real content change
    // (recommend, against, why, options, effects) still redraws once the card is free.
    entry.ask = { ...entry.ask, pinned };
    entry.cardRec.ask = entry.ask;
    entry.sig = JSON.stringify(entry.ask);
  }

  function markCardClosedInPlace(ctx, key, entry, { keepHeight = false, dismissible = false } = {}) {
    if (!entry || !entry.node) return;
    const prevH = keepHeight ? entry.node.getBoundingClientRect().height : 0;
    const node = entry.node;
    if (entry.cardRec && cardInstances.has(key)) cardInstances.get(key).delete(entry.cardRec);
    node.className = 'ask-card closed-placeholder';
    node.setAttribute('role', 'status');
    if (prevH > 0) node.style.minHeight = prevH.toFixed(2) + 'px';
    node.textContent = '';
    node.appendChild(el('p', 'closed-msg', 'This question left the list (answered, withdrawn or put off).'));
    const what = (entry.ask && (entry.ask.what || entry.ask.ticketTitle)) || '';
    if (what) node.appendChild(el('p', 'closed-sub', what));
    if (dismissible) {
      const actions = el('div', 'orphan-actions');
      const dismiss = el('button', 'btn', 'Dismiss');
      dismiss.type = 'button';
      dismiss.addEventListener('click', () => {
        ctx.closedNotices.delete(key);
        ctx.nodes.delete(key);
        if (node.parentNode) node.remove();
        const clist = ctx.listEl();
        if (clist && !clist.querySelector('.ask-card')) {
          clist.textContent = '';
          clist.appendChild(el('div', 'room-empty', ctx.emptyText));
        }
        schedulePendingFlush(20);
      });
      actions.appendChild(dismiss);
      node.appendChild(actions);
      ctx.closedNotices.set(key, { key, what, node });
    }
    entry.closed = true;
    entry.closedDismissible = dismissible;
    entry.cardRec = null;
  }

  function isCardInUse(key, entry) {
    if (!entry || entry.decided || entry.closed || !entry.node || !entry.node.isConnected) return false;
    const active = document.activeElement;
    if (active && entry.node.contains(active)) return true;
    if (entry.cardRec && entry.cardRec.selectedChoice) return true;
    if (entry.cardRec && ((entry.cardRec.confirmTray && entry.cardRec.confirmTray.hasPending()) || (entry.cardRec.noteTray && entry.cardRec.noteTray.hasPending()))) return true;
    const draft = savedDrafts.get(key);
    if (draft && ((draft.note && draft.note.trim()) || (draft.confirmNote && draft.confirmNote.trim()))) return true;
    const op = askOps.get(key);
    if (op && (op.decideSending || op.noteSending || op.decideError || op.noteError)) return true;
    return false;
  }

  function flushCtxIfFree(ctx) {
    if (locked || !ctx.pendingSnap) return;
    const list = ctx.listEl();
    if (!list) return;
    const displayedEntries = [...list.children]
      .map((n) => (n.dataset && n.dataset.cardKey ? [n.dataset.cardKey, ctx.nodes.get(n.dataset.cardKey)] : null))
      .filter((x) => x && x[1]);
    if (displayedEntries.some(([k, e]) => isCardInUse(k, e))) return;
    const snap = ctx.pendingSnap;
    ctx.pendingSnap = null;
    ctx.lastSig = null;
    if (ctx === bridgeCtx) {
      pendingAsksSnap = null;
      lastAsksSig = null;
    }
    renderAskList(ctx, snap, { forceFlush: false });
  }

  function hasActiveCardInCurrentRoom() {
    const ctx = activeRoom === 'projects' ? projCtx : (activeRoom === 'bridge' ? bridgeCtx : null);
    if (!ctx) return false;
    const list = ctx.listEl();
    if (!list) return false;
    for (const n of list.children) {
      const k = n.dataset && n.dataset.cardKey;
      if (!k) continue;
      const e = ctx.nodes.get(k);
      if (e && isCardInUse(k, e)) return true;
    }
    return false;
  }

  function renderVoiceHoldBanner() {
    if (!voiceHoldBox) return;
    voiceHoldBox.textContent = '';
    if (!pendingVoiceRoom || pendingVoiceRoom.room === activeRoom) {
      pendingVoiceRoom = null;
      voiceHoldBox.hidden = true;
      return;
    }
    const target = pendingVoiceRoom;
    const goBtn = el('button', 'asks-pending-btn', 'Voice: Switch to ' + target.roomLabel);
    goBtn.type = 'button';
    goBtn.addEventListener('click', () => {
      pendingVoiceRoom = null;
      voiceHoldBox.hidden = true;
      setRoom(target.room, true);
    });
    const stayBtn = el('button', 'voice-hold-stay', 'Stay');
    stayBtn.type = 'button';
    stayBtn.addEventListener('click', () => {
      pendingVoiceRoom = null;
      voiceHoldBox.hidden = true;
    });
    voiceHoldBox.appendChild(goBtn);
    voiceHoldBox.appendChild(stayBtn);
    voiceHoldBox.hidden = false;
  }

  function schedulePendingFlush(delayMs = 150) {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (locked) return;
      flushCtxIfFree(bridgeCtx);
      flushCtxIfFree(projCtx);
      if (pendingVoiceRoom && !hasActiveCardInCurrentRoom()) {
        const next = pendingVoiceRoom;
        pendingVoiceRoom = null;
        renderVoiceHoldBanner();
        setRoom(next.room, true);
      }
    }, delayMs);
  }

  function syncPendingBannerForRoom() {
    const ctx = activeRoom === 'projects' ? projCtx : (activeRoom === 'bridge' ? bridgeCtx : null);
    const count = ctx ? ctx.pendingCount : 0;
    const box = $('bridge-asks-pending');
    if (!box) return;
    box.textContent = '';
    if (!count || count <= 0) {
      box.hidden = true;
      return;
    }
    const btn = el('button', 'asks-pending-btn', count === 1 ? '1 new question' : count + ' new questions');
    btn.type = 'button';
    btn.addEventListener('click', () => {
      bridgeCtx.pendingCount = 0;
      projCtx.pendingCount = 0;
      const bSnap = bridgeCtx.pendingSnap || pendingAsksSnap || (latestSnap && latestSnap.asks);
      bridgeCtx.pendingSnap = null;
      pendingAsksSnap = null;
      const pSnap = projCtx.pendingSnap;
      projCtx.pendingSnap = null;
      box.hidden = true;
      if (bSnap) {
        bridgeCtx.lastSig = null;
        lastAsksSig = null;
        renderAskList(bridgeCtx, bSnap, { forceFlush: true });
      }
      if (pSnap) {
        projCtx.lastSig = null;
        renderAskList(projCtx, pSnap, { forceFlush: true });
      } else if (latestSnap && latestSnap.projects) {
        projCtx.lastSig = null;
        renderProjectsRoom(latestSnap.projects, latestSnap.at, { forceFlush: true });
      }
    });
    box.appendChild(btn);
    box.hidden = false;
  }

  function updatePendingBanner(count) {
    bridgeCtx.pendingCount = Number(count) || 0;
    if (bridgeCtx.pendingCount === 0 && activeRoom !== 'projects') projCtx.pendingCount = 0;
    syncPendingBannerForRoom();
  }

  function renderAskList(ctx, asks, opts = {}) {
    const list = ctx.listEl();
    const pill = ctx.pillEl();
    const moreBtn = ctx.moreBtn();
    const behindBox = ctx.behindBox();
    const decidedBox = ctx.decidedBox();
    if (!list || !pill) return;

    const all = Array.isArray(asks && asks.items) ? asks.items : [];
    const waitingBehind = Number((asks && asks.waitingBehind) || 0);
    const justDecided = Array.isArray(asks && asks.justDecided) ? asks.justDecided : [];
    const openIdSet = new Set(Array.isArray(asks && asks.openIds) ? asks.openIds : []);
    if (ctx === bridgeCtx) latestJustDecided = justDecided;

    const allByKey = new Map();
    for (const a of all) allByKey.set(askKey(a), a);
    const isStillOpen = (k) => allByKey.has(k) || openIdSet.has(k);

    const byApproval = new Map();
    for (const d of justDecided) if (d.approval) byApproval.set(d.approval, d);

    // Clear stale send errors for any question we now know was answered elsewhere.
    for (const [k, op] of [...askOps.entries()]) {
      if (byApproval.has(k) && !op.decideSending && !op.noteSending) {
        op.decideError = '';
        op.noteError = '';
      }
    }

    // Preserve any typed text whose question truly left the open list (not merely pushed behind asksAtOnce).
    let orphansChanged = false;
    for (const [key, draft] of [...savedDrafts.entries()]) {
      const hasText = Boolean((draft.note && draft.note.trim()) || (draft.confirmNote && draft.confirmNote.trim()));
      if (!hasText) { deleteShipDraft(key); continue; }
      if (!isStillOpen(key) && !localDecided.has(key)) {
        const op = askOps.get(key);
        if (op && (op.decideSending || op.noteSending)) continue;
        const entry = askNodes.get(key) || projAskNodes.get(key);
        const oldAsk = entry && entry.ask;
        orphanDrafts.set(key, {
          key,
          what: (oldAsk && (oldAsk.what || oldAsk.ticketTitle)) || '',
          note: draft.note || '',
          confirmNote: draft.confirmNote || '',
        });
        deleteShipDraft(key);
        orphansChanged = true;
      }
    }
    if (orphansChanged) renderOrphanDrafts();

    // Refresh any in-place decided cards with live delivery status.
    for (const [key, rec] of localDecided) {
      const srv = byApproval.get(key);
      if (srv) {
        rec.told = srv.told || rec.told;
        rec.choice = srv.choice || rec.choice;
        rec.applied = srv.applied || rec.applied || '';
        rec.note = srv.note || rec.note;
      }
      const entry = ctx.nodes.get(key);
      if (entry) {
        const nextSig = 'decided:' + JSON.stringify(rec.told) + '|' + rec.note + '|' + (rec.applied || '');
        if (!entry.decided || entry.sig !== nextSig || entry.node.parentNode !== list) {
          const fresh = renderDecidedInlineCard(rec, ctx);
          const existingDom = list.querySelector('[data-card-key="' + key.replace(/"/g, '') + '"]');
          if (existingDom && existingDom.parentNode === list) list.replaceChild(fresh, existingDom);
          else if (entry.node && entry.node.parentNode === list) list.replaceChild(fresh, entry.node);
          entry.node = fresh;
          entry.sig = nextSig;
          entry.decided = true;
          entry.cardRec = null;
        }
      }
    }

    if (disconnectedSince === null) {
      if (all.length > 0) {
        pill.textContent = all.length + ' waiting';
        pill.className = 'room-pill';
      } else if (waitingBehind > 0) {
        pill.textContent = 'Nothing right now';
        pill.className = 'room-pill';
      } else {
        pill.textContent = 'All clear';
        pill.className = 'room-pill ok';
      }
    }

    if (behindBox) {
      if (waitingBehind > 0) {
        behindBox.textContent = all.length > 0
          ? (waitingBehind === 1 ? '1 more comes after these' : waitingBehind + ' more come after these')
          : (waitingBehind + ' more to come');
        behindBox.hidden = false;
      } else {
        behindBox.textContent = '';
        behindBox.hidden = true;
      }
    }

    const displayedEntries = [...list.children]
      .map((n) => (n.dataset && n.dataset.cardKey ? [n.dataset.cardKey, ctx.nodes.get(n.dataset.cardKey)] : null))
      .filter((x) => x && x[1]);
    const inUseEntries = displayedEntries.filter(([k, e]) => isCardInUse(k, e));
    const anyInUse = inUseEntries.length > 0;

    if (anyInUse && !opts.forceFlush) {
      ctx.pendingSnap = asks;
      if (ctx === bridgeCtx) pendingAsksSnap = asks;
      const displayedKeys = new Set();
      const otherInUse = (k) => inUseEntries.some(([ik]) => ik !== k);
      for (const [k, entry] of displayedEntries) {
        if (entry.decided || entry.closed) {
          displayedKeys.add(k);
          continue;
        }
        const nextAsk = allByKey.get(k);
        if (nextAsk) {
          displayedKeys.add(k);
          updateCardPinInPlace(entry, nextAsk);
          syncAskCards(k);
        } else if (openIdSet.has(k)) {
          // Still open on the server (pushed behind asksAtOnce while user is working on it): keep live in place.
          displayedKeys.add(k);
          syncAskCards(k);
        } else {
          const op = askOps.get(k);
          if (op && (op.decideSending || op.noteSending)) {
            displayedKeys.add(k);
          } else {
            if (op && (op.decideError || op.noteError) && !byApproval.has(k)) {
              showPageAlert(op.decideError || op.noteError);
            }
            const hadConfirm = Boolean(entry.cardRec && entry.cardRec.selectedChoice);
            const hasOtherInUse = otherInUse(k);
            if (hasOtherInUse || hadConfirm) {
              // Preserve exact vertical height so cards in use below move 0 px, and tell user if their open confirm left.
              markCardClosedInPlace(ctx, k, entry, { keepHeight: hasOtherInUse, dismissible: hadConfirm && !hasOtherInUse });
              displayedKeys.add(k);
            } else {
              if (entry.node.parentNode === list) entry.node.remove();
              ctx.nodes.delete(k);
              if (entry.cardRec && cardInstances.has(k)) cardInstances.get(k).delete(entry.cardRec);
            }
          }
        }
      }
      // Count only truly new questions not already known before the card entered use.
      ctx.pendingCount = all.filter((a) => {
        const k = askKey(a);
        return !displayedKeys.has(k) && !ctx.knownKeys.has(k) && !localDecided.has(k);
      }).length;
      syncPendingBannerForRoom();
    } else {
      ctx.pendingSnap = null;
      ctx.pendingCount = 0;
      if (ctx === bridgeCtx) pendingAsksSnap = null;
      syncPendingBannerForRoom();

      // Update knownKeys now that the list is flushing.
      ctx.knownKeys.clear();
      for (const a of all) ctx.knownKeys.add(askKey(a));

      // Under forceFlush (banner tap), keep in-use cards visible on top and put new/remaining cards right under them.
      const pinnedInUse = [];
      const pinnedInUseKeys = new Set();
      if (opts.forceFlush) {
        for (const [k, entry] of inUseEntries) {
          if (isStillOpen(k) && !localDecided.has(k)) {
            const a = allByKey.get(k) || entry.ask;
            if (a) {
              pinnedInUse.push(a);
              pinnedInUseKeys.add(k);
            }
          }
        }
      }

      const rest = all.filter((a) => !pinnedInUseKeys.has(askKey(a)));
      const restSlice = (!ctx.sliceEnabled || showAllAsks)
        ? rest
        : rest.slice(0, Math.max(3 - pinnedInUse.length, opts.forceFlush ? 3 : 3 - pinnedInUse.length));
      const visible = pinnedInUse.concat(restSlice);
      const hiddenCount = Math.max(0, all.length - visible.length);
      if (moreBtn) {
        if (hiddenCount > 0) {
          moreBtn.hidden = false;
          moreBtn.textContent = 'Show ' + hiddenCount + ' more waiting';
        } else if (showAllAsks && all.length > 3) {
          moreBtn.hidden = false;
          moreBtn.textContent = 'Show fewer';
        } else {
          moreBtn.hidden = true;
        }
      }

      const localKeys = ctx.allLocalDecided
        ? [...localDecided.keys()]
        : [...ctx.nodes.keys()].filter((k) => localDecided.has(k));
      const sig = JSON.stringify({ visible, showAllAsks: ctx.sliceEnabled ? showAllAsks : true, local: localKeys, closed: [...ctx.closedNotices.keys()], proj: ctx === projCtx ? selectedProject : '' });
      const prevSig = ctx === bridgeCtx ? lastAsksSig : ctx.lastSig;
      if (sig !== prevSig) {
        ctx.lastSig = sig;
        if (ctx === bridgeCtx) lastAsksSig = sig;
        const keepKeys = new Set();
        const ordered = [];
        for (const a of visible) {
          const key = askKey(a);
          keepKeys.add(key);
          if (localDecided.has(key)) {
            const entry = ctx.nodes.get(key);
            if (entry) ordered.push(entry.node);
            continue;
          }
          const aSig = JSON.stringify(a);
          const existing = ctx.nodes.get(key);
          if (existing && !existing.decided && !existing.closed && existing.sig === aSig) {
            ordered.push(existing.node);
          } else if (existing && !existing.decided && !existing.closed && existing.cardRec && JSON.stringify({ ...existing.ask, pinned: a.pinned }) === aSig) {
            updateCardPinInPlace(existing, a);
            ordered.push(existing.node);
          } else {
            if (existing && existing.cardRec && cardInstances.has(key)) cardInstances.get(key).delete(existing.cardRec);
            const backPath = ctx === projCtx ? '/ship/projects' : (location.pathname === '/ship' ? '/ship' : '/ship/bridge');
            const cardRec = createAskCard(a, { key, backPath });
            ctx.nodes.set(key, { node: cardRec.node, sig: aSig, ask: a, decided: false, closed: false, cardRec });
            ordered.push(cardRec.node);
          }
        }
        for (const key of localKeys) {
          const rec = localDecided.get(key);
          if (rec && !keepKeys.has(key)) {
            keepKeys.add(key);
            let entry = ctx.nodes.get(key);
            if (!entry) {
              const node = renderDecidedInlineCard(rec, ctx);
              entry = { node, sig: 'decided:' + JSON.stringify(rec.told) + '|' + rec.note + '|' + (rec.applied || ''), ask: rec.ask, decided: true, closed: false, cardRec: null };
              ctx.nodes.set(key, entry);
            }
            ordered.unshift(entry.node);
          }
        }
        for (const [key, notice] of ctx.closedNotices) {
          if (!keepKeys.has(key)) {
            keepKeys.add(key);
            ordered.unshift(notice.node);
          }
        }
        for (const [key, entry] of [...ctx.nodes.entries()]) {
          const op = askOps.get(key);
          if (!keepKeys.has(key) && !(op && (op.decideSending || op.noteSending))) {
            if (op && (op.decideError || op.noteError) && !byApproval.has(key)) {
              showPageAlert(op.decideError || op.noteError);
            }
            if (entry.cardRec && cardInstances.has(key)) cardInstances.get(key).delete(entry.cardRec);
            ctx.nodes.delete(key);
          }
        }
        if (!ordered.length) {
          list.textContent = '';
          list.appendChild(el('div', 'room-empty', ctx.emptyText));
        } else {
          const curNodes = [...list.children];
          const sameOrder = curNodes.length === ordered.length && curNodes.every((n, i) => n === ordered[i]);
          if (!sameOrder) {
            list.textContent = '';
            for (const n of ordered) list.appendChild(n);
          }
        }
      }
    }

    if (decidedBox) {
      const shownOutside = justDecided.filter((d) => !localDecided.has(d.approval));
      const dSig = JSON.stringify(shownOutside);
      if (dSig !== lastDecidedSig) {
        lastDecidedSig = dSig;
        decidedBox.textContent = '';
        if (shownOutside.length) {
          decidedBox.appendChild(el('h3', 'decided-head', 'Decided in the last hour'));
          for (const d of shownOutside) {
            const item = el('div', 'decided-item');
            const p = el('div', '');
            p.appendChild(document.createTextNode('You chose: '));
            p.appendChild(el('strong', '', d.choice || ''));
            const end = /[.!?]$/.test(d.choice || '') ? ' ' : '. ';
            p.appendChild(document.createTextNode(end + (d.applied ? d.applied + '. ' : '') + deliverySentence(d)));
            item.appendChild(p);
            const sub = el('div', 'decided-item-sub');
            const bits = [];
            if (d.what) bits.push(d.what);
            if (d.note) bits.push('note "' + d.note + '"');
            sub.appendChild(document.createTextNode(bits.join(' · ')));
            if (d.ticketId) {
              if (bits.length) sub.appendChild(document.createTextNode(' · '));
              const a = el('a', '', 'Open details');
              a.href = '/t/' + encodeURIComponent(d.ticketId);
              sub.appendChild(a);
            }
            item.appendChild(sub);
            decidedBox.appendChild(item);
          }
        }
      }
    }
  }

  function renderBridgeAsks(asks, opts = {}) {
    renderAskList(bridgeCtx, asks, opts);
  }

  function renderBridgeStatuses(statuses, nowMs) {
    const box = $('bridge-statuses-list');
    const olderBtn = $('bridge-statuses-older');
    if (!box) return;
    const recent = Array.isArray(statuses && statuses.recent) ? statuses.recent : [];
    const older = Array.isArray(statuses && statuses.older) ? statuses.older : [];
    if (olderBtn) {
      olderBtn.hidden = older.length === 0;
      olderBtn.textContent = showOlderStatuses ? 'Hide older' : 'Older (' + older.length + ')';
    }
    const items = showOlderStatuses ? recent.concat(older) : recent;
    box.textContent = '';
    if (!items.length) {
      box.appendChild(el('div', 'room-empty', 'No statuses left in the last day.'));
      return;
    }
    for (const s of items) {
      const row = el('div', 'status-row');
      const main = el('div', 'status-main');
      main.appendChild(el('span', 'status-seat', s.seat));
      if (s.ticketId) {
        const a = el('a', '', s.text);
        a.href = '/t/' + encodeURIComponent(s.ticketId);
        main.appendChild(a);
      } else {
        main.appendChild(document.createTextNode(s.text));
      }
      row.appendChild(main);
      row.appendChild(el('span', 'status-age', fmtAge(s.at, nowMs)));
      box.appendChild(row);
    }
  }

  function renderBridgeLogs(logs) {
    const box = $('bridge-logs-preview');
    if (!box) return;
    // Avoid rebuilding if an inline audio player is currently open/playing inside the preview.
    if (box.querySelector('audio')) return;
    box.textContent = '';
    const eps = Array.isArray(logs && logs.episodes) ? logs.episodes : [];
    const today = logs && logs.today ? logs.today : null;
    const cards = [];
    if (eps.length) {
      const ep = eps[0];
      cards.push(makePlayCard({
        title: ep.title,
        sub: [ep.shortDate, ep.length, ep.seats.join(', ')].filter(Boolean).join(' · '),
        audioSrc: ep.audioSrc,
        openKey: ep.key,
        href: ep.href,
        linkLabel: 'Open transcript',
        primary: true,
      }));
    } else if (today && !today.freeOnly) {
      cards.push(makePlayCard({
        title: "Today's Work Log",
        sub: [today.shortDate, today.audioLength || (today.workCount ? today.workCount + (today.workCount === 1 ? ' crew note' : ' crew notes') : '')].filter(Boolean).join(' · '),
        audioSrc: today.audioSrc,
        openKey: today.key,
        href: today.href,
        linkLabel: 'Open report',
        primary: true,
      }));
    }
    if (today && (today.hasFreeAudio || today.freeCount > 0)) {
      cards.push(makePlayCard({
        title: "Today's Free Time",
        sub: [today.freeCount ? today.freeCount + (today.freeCount === 1 ? ' crew note' : ' crew notes') : '', today.freeAudioLength].filter(Boolean).join(' · '),
        audioSrc: today.freeAudioSrc,
        openKey: today.key,
        href: today.href,
        linkLabel: 'Open notes',
        primary: false,
      }));
    } else if (eps.length && today && !today.freeOnly) {
      cards.push(makePlayCard({
        title: "Today's Work Log",
        sub: [today.shortDate, today.audioLength || (today.workCount ? today.workCount + (today.workCount === 1 ? ' crew note' : ' crew notes') : '')].filter(Boolean).join(' · '),
        audioSrc: today.audioSrc,
        openKey: today.key,
        href: today.href,
        linkLabel: 'Open report',
        primary: false,
      }));
    }
    if (!cards.length) {
      box.appendChild(el('div', 'room-empty', 'No report has been passed by a reviewer yet.'));
      return;
    }
    const grid = el('div', 'log-preview-grid');
    for (const c of cards.slice(0, 2)) grid.appendChild(c);
    box.appendChild(grid);
  }

  function renderBridgeCrew(crew) {
    const box = $('bridge-crew-pills');
    if (!box) return;
    const list = Array.isArray(crew) ? crew : [];
    box.textContent = '';
    if (!list.length) {
      box.appendChild(el('div', 'room-empty', 'No crew registered yet.'));
      return;
    }
    const wrap = el('div', 'crew-pills');
    for (const c of list.slice(0, 12)) {
      const btn = el('button', 'crew-pill');
      btn.type = 'button';
      btn.appendChild(el('span', 'crew-dot' + (c.live ? ' live' : '')));
      btn.appendChild(document.createTextNode(c.name));
      btn.addEventListener('click', () => {
        selectedSeat = c.name;
        setRoom('crew', true);
        sendTouch();
        if (latestSnap) renderCrewRoom(latestSnap.crew, latestSnap.at);
      });
      wrap.appendChild(btn);
    }
    box.appendChild(wrap);
  }

  function renderLogRoom(logs) {
    const box = $('logs-room-body');
    if (!box || box.querySelector('audio')) return;
    box.textContent = '';
    const eps = Array.isArray(logs && logs.episodes) ? logs.episodes : [];
    const today = logs && logs.today ? logs.today : null;
    const days = Array.isArray(logs && logs.days) ? logs.days : [];

    if (!eps.length && !today && !days.length) {
      box.appendChild(el('div', 'room-empty', 'No report has been passed by a reviewer yet.'));
      return;
    }

    const grid = el('div', 'logs-grid');
    const left = el('div', 'bridge-col');
    const right = el('div', 'bridge-col');

    if (eps.length) {
      const sec = el('div', 'room-frame');
      const hd = el('div', 'room-head');
      hd.appendChild(el('h3', 'room-title', 'Crew logs'));
      hd.appendChild(el('span', 'room-pill', eps.length === 1 ? '1 episode' : eps.length + ' episodes'));
      sec.appendChild(hd);
      const stack = el('div', 'asks-stack');
      for (let i = 0; i < eps.length; i++) {
        const ep = eps[i];
        stack.appendChild(makePlayCard({
          title: ep.title,
          sub: [ep.shortDate, ep.length, ep.seats.join(', ')].filter(Boolean).join(' · '),
          audioSrc: ep.audioSrc,
          openKey: ep.key,
          href: ep.href,
          linkLabel: 'Open transcript',
          primary: i === 0,
        }));
      }
      sec.appendChild(stack);
      left.appendChild(sec);
    }

    if (today) {
      const sec = el('div', 'room-frame');
      const hd = el('div', 'room-head');
      hd.appendChild(el('h3', 'room-title', today.title));
      const allLink = el('a', 'room-action', 'Full report');
      allLink.href = today.href;
      hd.appendChild(allLink);
      sec.appendChild(hd);
      const stack = el('div', 'asks-stack');
      if (today.summary) {
        const sp = el('p', 'ask-why');
        appendLinkedText(sp, today.summary, !isStation);
        stack.appendChild(sp);
      }
      if (today.audioSrc) {
        stack.appendChild(makePlayCard({
          title: "Today's Work Log",
          sub: [today.shortDate, today.audioLength].filter(Boolean).join(' · '),
          audioSrc: today.audioSrc,
          openKey: today.key,
          href: today.href,
          linkLabel: 'Open report',
          primary: !eps.length,
        }));
      }
      if (today.work && today.work.length) {
        const ul = el('ul', 'entry-list');
        for (const w of today.work) {
          const li = el('li', 'entry-row');
          if (w.seat) li.appendChild(el('span', 'entry-seat', w.seat));
          appendLinkedText(li, w.text, !isStation);
          ul.appendChild(li);
        }
        stack.appendChild(ul);
      }
      if (today.hasFreeAudio || (today.free && today.free.length)) {
        stack.appendChild(el('h4', 'decided-head', 'Free time'));
        if (today.freeAudioSrc) {
          stack.appendChild(makePlayCard({
            title: "Today's Free Time",
            sub: [today.freeCount ? today.freeCount + (today.freeCount === 1 ? ' crew note' : ' crew notes') : '', today.freeAudioLength].filter(Boolean).join(' · '),
            audioSrc: today.freeAudioSrc,
            openKey: today.key,
            href: today.href,
            linkLabel: 'Open notes',
            primary: false,
          }));
        }
        if (today.free && today.free.length) {
          const ul = el('ul', 'entry-list');
          for (const w of today.free) {
            const li = el('li', 'entry-row');
            if (w.seat) li.appendChild(el('span', 'entry-seat', w.seat));
            li.appendChild(document.createTextNode(w.text));
            ul.appendChild(li);
          }
          stack.appendChild(ul);
        }
      }
      sec.appendChild(stack);
      (eps.length ? right : left).appendChild(sec);
    }

    if (days.length) {
      const sec = el('div', 'room-frame');
      const hd = el('div', 'room-head');
      hd.appendChild(el('h3', 'room-title', 'Daily reports'));
      const repLink = el('a', 'room-action', 'All reports');
      repLink.href = '/reports';
      hd.appendChild(repLink);
      sec.appendChild(hd);
      const stack = el('div', 'status-list');
      for (const d of days) {
        const row = el('div', 'status-row');
        const main = el('div', 'status-main');
        const a = el('a', '', d.title);
        a.href = d.href;
        main.appendChild(a);
        row.appendChild(main);
        const badges = [];
        if (d.hasAudio) badges.push('audio');
        if (d.hasFreeAudio) badges.push('free time');
        row.appendChild(el('span', 'status-age', badges.join(' · ') || d.shortDate));
        stack.appendChild(row);
      }
      sec.appendChild(stack);
      right.appendChild(sec);
    } else if (!today) {
      const sec = el('div', 'room-frame');
      const hd = el('div', 'room-head');
      hd.appendChild(el('h3', 'room-title', 'Daily reports'));
      sec.appendChild(hd);
      sec.appendChild(el('div', 'room-empty', 'No report has been passed by a reviewer yet.'));
      right.appendChild(sec);
    }

    if (left.children.length) grid.appendChild(left);
    if (right.children.length) grid.appendChild(right);
    box.appendChild(grid);
  }

  function fmtBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  }

  function fmtDurWords(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const min = Math.max(1, Math.round(ms / 60000));
    if (min < 60) return min === 1 ? '1 minute' : min + ' minutes';
    const hr = Math.floor(min / 60);
    const rem = min % 60;
    const hrTxt = hr === 1 ? '1 hour' : hr + ' hours';
    return rem ? hrTxt + ' ' + (rem === 1 ? '1 minute' : rem + ' minutes') : hrTxt;
  }

  function fmtAgeWords(ms, nowMs) {
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const sec = Math.max(0, Math.round(((nowMs || Date.now()) - ms) / 1000));
    if (sec < 60) return 'just now';
    const min = Math.floor(sec / 60);
    if (min < 60) return (min === 1 ? '1 minute' : min + ' minutes') + ' ago';
    const hr = Math.floor(min / 60);
    if (hr < 48) return (hr === 1 ? '1 hour' : hr + ' hours') + ' ago';
    const d = Math.floor(hr / 24);
    return (d === 1 ? '1 day' : d + ' days') + ' ago';
  }

  function fmtDateShort(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const d = new Date(ms);
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return months[d.getMonth()] + ' ' + d.getDate();
  }

  function ensureProjectsScaffold(box) {
    let tabs = $('proj-tabs');
    if (tabs && tabs.parentNode === box) {
      return {
        tabs,
        headBar: $('proj-head-bar'),
        asksPill: $('proj-asks-pill'),
        asksList: $('proj-asks-list'),
        snoozePill: $('proj-snooze-pill'),
        snoozeBody: $('proj-snooze-body'),
        notesPill: $('proj-notes-pill'),
        notesBody: $('proj-notes-body'),
      };
    }
    box.textContent = '';
    tabs = el('div', 'proj-tabs');
    tabs.id = 'proj-tabs';
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', 'Projects');
    box.appendChild(tabs);

    const headBar = el('div', 'proj-head-bar');
    headBar.id = 'proj-head-bar';
    box.appendChild(headBar);

    const grid = el('div', 'bridge-grid');
    const left = el('div', 'bridge-col');
    const right = el('div', 'bridge-col');

    const asksFrame = el('div', 'room-frame');
    const asksHead = el('div', 'room-head');
    asksHead.appendChild(el('h3', 'room-title', 'Open questions'));
    const asksPill = el('span', 'room-pill', 'All clear');
    asksPill.id = 'proj-asks-pill';
    asksHead.appendChild(asksPill);
    asksFrame.appendChild(asksHead);
    const asksAlert = el('div', 'asks-alert');
    asksAlert.id = 'proj-asks-alert';
    asksAlert.setAttribute('data-room-body', 'proj-alert');
    asksAlert.setAttribute('role', 'alert');
    asksAlert.hidden = true;
    asksFrame.appendChild(asksAlert);
    const asksOrphans = el('div', 'asks-orphans');
    asksOrphans.id = 'proj-asks-orphans';
    asksOrphans.setAttribute('data-room-body', 'proj-orphans');
    asksOrphans.setAttribute('role', 'status');
    asksFrame.appendChild(asksOrphans);
    const asksList = el('div', 'asks-stack');
    asksList.id = 'proj-asks-list';
    asksList.addEventListener('focusout', () => {
      schedulePendingFlush(150);
    });
    asksFrame.appendChild(asksList);
    left.appendChild(asksFrame);

    const snoozeFrame = el('div', 'room-frame');
    const snoozeHead = el('div', 'room-head');
    snoozeHead.appendChild(el('h3', 'room-title', 'Snoozed'));
    const snoozePill = el('span', 'room-pill ok', 'None');
    snoozePill.id = 'proj-snooze-pill';
    snoozeHead.appendChild(snoozePill);
    snoozeFrame.appendChild(snoozeHead);
    const snoozeBody = el('div', '');
    snoozeBody.id = 'proj-snooze-body';
    snoozeFrame.appendChild(snoozeBody);
    left.appendChild(snoozeFrame);

    const notesFrame = el('div', 'room-frame');
    const notesHead = el('div', 'room-head');
    notesHead.appendChild(el('h3', 'room-title', 'Notes and active work'));
    const notesPill = el('span', 'room-pill ok', 'Quiet');
    notesPill.id = 'proj-notes-pill';
    notesHead.appendChild(notesPill);
    notesFrame.appendChild(notesHead);
    const notesBody = el('div', '');
    notesBody.id = 'proj-notes-body';
    notesFrame.appendChild(notesBody);
    right.appendChild(notesFrame);

    grid.appendChild(left);
    grid.appendChild(right);
    box.appendChild(grid);
    renderOrphanDrafts();
    return { tabs, headBar, asksPill, asksList, snoozePill, snoozeBody, notesPill, notesBody };
  }

  function resetProjectsSigs() {
    lastProjTabsSig = null;
    lastProjHeadSig = null;
    projCtx.lastSig = null;
    lastProjSnoozeSig = null;
    lastProjNotesSig = null;
  }

  function renderProjectsRoom(projects, nowMs, opts = {}) {
    const box = $('projects-room-body');
    if (!box) return;
    const list = Array.isArray(projects) ? projects : [];
    if (!list.length) {
      box.textContent = '';
      box.appendChild(el('div', 'room-empty', 'No projects registered yet.'));
      resetProjectsSigs();
      projAskNodes.clear();
      projKnownAskKeys.clear();
      projClosedNotices.clear();
      projCtx.pendingSnap = null;
      projCtx.pendingCount = 0;
      syncPendingBannerForRoom();
      return;
    }

    if (!selectedProject || !list.some((p) => p.name === selectedProject)) {
      const firstWaiting = list.find((p) => (p.asks && p.asks.length > 0) || p.waiting > 0);
      selectedProject = (firstWaiting || list[0]).name;
    }
    const proj = list.find((p) => p.name === selectedProject) || list[0];
    const ui = ensureProjectsScaffold(box);

    // 1. Project tabs (badge shown ONLY for questions waiting on the human).
    const tabsSig = JSON.stringify({
      selected: proj.name,
      items: list.map((p) => [p.name, (p.asks && p.asks.length) || 0]),
    });
    if (tabsSig !== lastProjTabsSig) {
      lastProjTabsSig = tabsSig;
      ui.tabs.textContent = '';
      for (const p of list) {
        const on = p.name === proj.name;
        const btn = el('button', 'proj-tab' + (on ? ' active' : ''));
        btn.type = 'button';
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
        btn.dataset.projectTab = p.name;
        btn.appendChild(el('span', '', p.name));
        const waitN = (p.asks && p.asks.length) || 0;
        if (waitN > 0) btn.appendChild(el('span', 'badge wait', String(waitN)));
        btn.addEventListener('click', () => {
          if (selectedProject === p.name) return;
          selectedProject = p.name;
          for (const [k, e] of projAskNodes) {
            if (e && e.cardRec && cardInstances.has(k)) cardInstances.get(k).delete(e.cardRec);
          }
          projAskNodes.clear();
          projKnownAskKeys.clear();
          projClosedNotices.clear();
          projCtx.pendingSnap = null;
          projCtx.pendingCount = 0;
          resetProjectsSigs();
          syncPendingBannerForRoom();
          sendTouch();
          if (latestSnap) renderProjectsRoom(latestSnap.projects, latestSnap.at, { forceFlush: true });
        });
        ui.tabs.appendChild(btn);
      }
    }

    // 2. Single-project header bar (plain counts, omit zeros).
    const askCount = (proj.asks && proj.asks.length) || 0;
    const snoozeCount = (proj.snoozed && proj.snoozed.length) || 0;
    const headSig = JSON.stringify([proj.name, proj.lead, askCount, proj.open, snoozeCount, proj.done, proj.href]);
    if (headSig !== lastProjHeadSig) {
      lastProjHeadSig = headSig;
      ui.headBar.textContent = '';
      const headMain = el('div', 'proj-head-main');
      headMain.appendChild(el('h2', 'proj-name', proj.name));
      const statBits = [];
      if (proj.lead) statBits.push('Lead: ' + proj.lead);
      if (askCount > 0) statBits.push(askCount === 1 ? '1 open question' : askCount + ' open questions');
      if (proj.open > 0) statBits.push(proj.open === 1 ? '1 ticket open' : proj.open + ' tickets open');
      if (snoozeCount > 0) statBits.push(snoozeCount + ' snoozed');
      if (proj.done > 0) statBits.push(proj.done + ' done');
      headMain.appendChild(el('div', 'proj-stats', statBits.join(' · ') || 'All clear'));
      ui.headBar.appendChild(headMain);
      if (proj.href) {
        const boardLink = el('a', 'call-strip-link', 'Open on the board');
        boardLink.href = proj.href;
        ui.headBar.appendChild(boardLink);
      }
    }

    // 3. Open questions panel: runs through the exact same renderAskList as the Bridge.
    renderAskList(projCtx, {
      items: Array.isArray(proj.asks) ? proj.asks : [],
      waitingBehind: 0,
      justDecided: (latestSnap && latestSnap.asks && latestSnap.asks.justDecided) || latestJustDecided,
      openIds: (latestSnap && latestSnap.asks && latestSnap.asks.openIds) || [],
    }, opts);

    // 4. Snoozed panel: rebuild only when snoozed list changes.
    const snoozed = Array.isArray(proj.snoozed) ? proj.snoozed : [];
    const snoozeSig = JSON.stringify({ proj: proj.name, snoozed });
    if (snoozeSig !== lastProjSnoozeSig) {
      lastProjSnoozeSig = snoozeSig;
      ui.snoozePill.textContent = snoozeCount > 0 ? String(snoozeCount) : 'None';
      ui.snoozePill.className = 'room-pill' + (snoozeCount === 0 ? ' ok' : '');
      ui.snoozeBody.textContent = '';
      if (!snoozed.length) {
        ui.snoozeBody.appendChild(el('div', 'room-empty', 'Nothing snoozed in this project.'));
      } else {
        const sList = el('div', 'asks-stack');
        for (const s of snoozed) {
          const row = el('div', 'snooze-row');
          const info = el('div', 'snooze-info');
          const whatDiv = el('div', 'snooze-what');
          appendLinkedText(whatDiv, s.what, !isStation);
          info.appendChild(whatDiv);
          const mBits = [];
          if (s.worker) mBits.push(s.worker);
          if (s.until) mBits.push('Until ' + fmtDateShort(s.until));
          else if (s.when) mBits.push(s.when);
          else mBits.push('Put off');
          const sm = el('div', 'snooze-meta');
          if (s.ticketId) {
            const ta = el('a', '', s.ticketId);
            ta.href = '/t/' + encodeURIComponent(s.ticketId);
            sm.appendChild(ta);
            if (mBits.length) sm.appendChild(document.createTextNode(' · '));
          }
          appendLinkedText(sm, mBits.join(' · '), !isStation);
          info.appendChild(sm);
          const bringErr = el('div', 'status-msg');
          info.appendChild(bringErr);
          row.appendChild(info);

          if (isStation) {
            row.appendChild(el('span', 'snooze-meta', 'Do this on your own screen'));
          } else {
            const bringBtn = el('button', 'btn', 'Bring back');
            bringBtn.type = 'button';
            const uKey = s.ticketId + ':' + s.id;
            bringBtn.disabled = unsnoozing.has(uKey);
            bringBtn.addEventListener('click', async () => {
              if (unsnoozing.has(uKey)) return;
              unsnoozing.add(uKey);
              bringBtn.disabled = true;
              bringBtn.textContent = 'Bringing back';
              bringErr.className = 'status-msg';
              bringErr.removeAttribute('role');
              bringErr.textContent = '';
              sendTouch();
              const r = await postJson('/api/tickets/' + encodeURIComponent(s.ticketId) + '/defer', {
                approval: s.id,
                clear: true,
              });
              unsnoozing.delete(uKey);
              if (r.ok) {
                lastProjSnoozeSig = null;
                projCtx.lastSig = null;
                lastAsksSig = null;
                fetchState(true);
              } else {
                bringBtn.disabled = false;
                bringBtn.textContent = 'Try again';
                bringErr.className = 'status-msg err';
                bringErr.setAttribute('role', 'alert');
                bringErr.textContent = 'Could not bring back: ' + formatFailReason(r);
              }
            });
            row.appendChild(bringBtn);
          }
          sList.appendChild(row);
        }
        ui.snoozeBody.appendChild(sList);
      }
    }

    // 5. Notes and active work panel: title, state, who, when by default; seat-written note text on a tap.
    const notes = Array.isArray(proj.notes) ? proj.notes : [];
    const hasOpen = Number(proj.open || 0) > 0 || askCount > 0;
    const notesSig = JSON.stringify({ proj: proj.name, open: proj.open || 0, askCount, notes, expanded: [...expandedNotes] });
    if (notesSig !== lastProjNotesSig) {
      lastProjNotesSig = notesSig;
      ui.notesPill.textContent = notes.length ? String(notes.length) : (hasOpen ? 'Active' : 'Quiet');
      ui.notesPill.className = 'room-pill' + (notes.length === 0 && !hasOpen ? ' ok' : '');
      ui.notesBody.textContent = '';
      if (!notes.length) {
        ui.notesBody.appendChild(el('div', 'room-empty', hasOpen ? 'Open work is waiting on your answer above.' : 'No recent notes or active work in this project.'));
      } else {
        const nList = el('div', 'asks-stack');
        for (const n of notes) {
          const card = el('div', 'note-item');
          const top = el('div', 'note-item-top');
          const titleDiv = el('div', 'note-item-title');
          if (n.ticketId) {
            const a = el('a', '', n.title);
            a.href = '/t/' + encodeURIComponent(n.ticketId);
            titleDiv.appendChild(a);
          } else {
            titleDiv.textContent = n.title;
          }
          top.appendChild(titleDiv);
          const tagCls = n.state === 'done' ? ' ok' : (n.state === 'blocked' ? ' bad' : (n.state === 'in work' ? ' warn' : ''));
          top.appendChild(el('span', 'state-tag' + tagCls, n.state));
          card.appendChild(top);

          const metaBits = [];
          if (n.by) metaBits.push(n.by);
          const age = fmtAge(n.at, nowMs);
          if (age) metaBits.push(age);
          if (metaBits.length) card.appendChild(el('div', 'note-item-meta', metaBits.join(' · ')));

          if (n.text) {
            const nKey = proj.name + ':' + (n.ticketId || n.title);
            const isOpen = expandedNotes.has(nKey);
            const bodyEl = el('div', 'note-item-body');
            appendLinkedText(bodyEl, n.text, !isStation);
            bodyEl.hidden = !isOpen;
            const tBtn = el('button', 'note-toggle-btn', isOpen ? 'Hide note' : 'Show note');
            tBtn.type = 'button';
            tBtn.addEventListener('click', () => {
              if (expandedNotes.has(nKey)) expandedNotes.delete(nKey);
              else expandedNotes.add(nKey);
              const nowOpen = expandedNotes.has(nKey);
              bodyEl.hidden = !nowOpen;
              tBtn.textContent = nowOpen ? 'Hide note' : 'Show note';
              sendTouch();
            });
            card.appendChild(tBtn);
            card.appendChild(bodyEl);
          }
          nList.appendChild(card);
        }
        ui.notesBody.appendChild(nList);
      }
    }
  }

  function renderEngineeringRoom(eng, nowMs) {
    const box = $('engineering-room-body');
    if (!box) return;
    box.textContent = '';
    if (!eng) {
      box.appendChild(el('div', 'room-empty', 'No system state reported yet.'));
      return;
    }

    const attentionCards = [];
    const untrackedRows = []; // off, unknown, not set up, or never seen: never counted as OK
    const okCards = [];
    const makeCard = (title, meta, tagCls, tagTxt, queueItems) => {
      const card = el('div', 'summary-card');
      const top = el('div', 'eng-card-head');
      top.appendChild(el('h3', '', title));
      if (tagTxt) top.appendChild(el('span', 'state-tag' + (tagCls || ''), tagTxt));
      card.appendChild(top);
      card.appendChild(el('div', 'summary-meta', meta));
      if (queueItems && queueItems.length) {
        const ul = el('ul', 'eng-queue');
        for (const line of queueItems) ul.appendChild(el('li', '', line));
        card.appendChild(ul);
      }
      return card;
    };
    const addUntracked = (title, detail, tagTxt) => {
      const row = el('div', 'eng-info-row');
      const main = el('span', '');
      main.appendChild(el('strong', '', title));
      main.appendChild(document.createTextNode(': ' + detail));
      row.appendChild(main);
      if (tagTxt) row.appendChild(el('span', 'state-tag', tagTxt));
      untrackedRows.push(row);
    };

    // 0. Source read errors: a missing source never looks like a quiet house.
    for (const se of (eng.sourceErrors || [])) {
      attentionCards.push(makeCard(se.name || 'System source', se.message || "Couldn't read source", ' bad', 'Unreadable'));
    }

    // 1. Machines (confirmed sign-in faults only; unknown expiry and unchecked go to grey untracked strip)
    for (const m of (eng.machines || [])) {
      const bits = [];
      if (m.status === 'attention' && m.attentionReasons && m.attentionReasons.length) {
        bits.push(m.attentionReasons.join('; '));
      }
      if (m.totalSeats > 0) bits.push(m.liveSeats + ' of ' + m.totalSeats + ' crew online');
      if (m.authStatus && m.status !== 'attention') bits.push('Sign-in: ' + m.authStatus);
      if (m.watchersUp > 0 && m.watchersDown === 0) bits.push(m.watchersUp + ' service' + (m.watchersUp === 1 ? '' : 's') + ' up');
      if (m.watchersNeverSeen > 0) bits.push(m.watchersNeverSeen + ' service' + (m.watchersNeverSeen === 1 ? '' : 's') + ' never checked in');
      if (m.lastSeen) bits.push('seen ' + fmtAgeWords(m.lastSeen, nowMs));
      const isBad = m.status === 'attention';
      const isUntracked = !isBad && (m.status === 'quiet' || m.status === 'never_seen' || m.authStatus === 'not checked yet' || m.authUnknownExpiry);
      if (isBad) {
        attentionCards.push(makeCard(m.name, bits.join(' · ') || 'Needs attention', ' bad', 'Needs attention'));
      } else if (isUntracked) {
        const isNothingHeard = m.status === 'quiet' && !m.authUnknownExpiry && m.authStatus !== 'not checked yet';
        const tag = m.authUnknownExpiry ? 'Unknown' : (m.status === 'never_seen' ? 'Never checked in' : (m.authStatus === 'not checked yet' ? 'Not checked' : 'Nothing heard'));
        if (isNothingHeard) {
          const nhBits = [];
          if (m.lastSeen) nhBits.push('Nothing heard since ' + fmtHHMM(m.lastSeen) + ' (' + fmtAgeWords(m.lastSeen, nowMs) + ')');
          else nhBits.push('Nothing heard from this box yet');
          if (m.totalSeats > 0) nhBits.push(m.liveSeats + ' of ' + m.totalSeats + ' crew online');
          if (m.authStatus) nhBits.push('Sign-in: ' + m.authStatus);
          addUntracked(m.name, nhBits.join(' · '), tag);
        } else {
          addUntracked(m.name, bits.join(' · ') || 'not checked yet', tag);
        }
      } else {
        okCards.push(makeCard(m.name, bits.join(' · ') || 'OK', ' ok', 'OK'));
      }
    }

    // 2. GPUs and shared hardware
    for (const g of (eng.gpus || [])) {
      const isBad = Boolean(g.overdue || g.failedCheck);
      let tagCls = ' ok';
      let tagTxt = 'Free';
      if (g.overdue) { tagCls = ' bad'; tagTxt = 'Overdue'; }
      else if (g.failedCheck) { tagCls = ' bad'; tagTxt = 'Check failed'; }
      else if (g.state === 'held') { tagCls = ' warn'; tagTxt = 'In use'; }

      const bits = [];
      if (g.state === 'held' && g.holder) {
        const leftMs = g.until ? g.until - (nowMs || Date.now()) : 0;
        bits.push('Held by ' + g.holder + (g.overdue ? ' (overdue)' : (leftMs > 0 ? ' (' + fmtDurWords(leftMs) + ' left)' : '')));
      } else {
        bits.push('Free');
      }
      if (g.manualQueue) bits.push('given out by hand');
      if (g.waitingForCheck) bits.push('waiting for hardware check');
      else if (g.checkPass === true) bits.push('last check passed ' + fmtAgeWords(g.checkAt, nowMs));
      else if (g.checkPass === false) bits.push('last check failed ' + fmtAgeWords(g.checkAt, nowMs));

      const qLines = (g.queue || []).map((r, idx) => {
        const prefix = idx === 0 ? 'Next: ' : (idx + 1) + ': ';
        const parts = [prefix + r.seat];
        if (r.lengthMs) parts.push(fmtDurWords(r.lengthMs));
        return parts.join(', ');
      });

      if (isBad) {
        attentionCards.push(makeCard(g.resource, bits.join(' · '), tagCls, tagTxt, qLines));
      } else if (g.waitingForCheck) {
        addUntracked(g.resource, bits.join(' · '), 'Unchecked');
      } else {
        okCards.push(makeCard(g.resource, bits.join(' · '), tagCls, tagTxt, qLines));
      }
    }

    // 3. Services (watchers)
    for (const s of (eng.services || [])) {
      const isBad = s.status === 'down' || s.status === 'stale' || s.status === 'attention';
      let tagCls = ' ok';
      let tagTxt = 'Up';
      if (s.status === 'down') { tagCls = ' bad'; tagTxt = 'Down'; }
      else if (s.status === 'stale') { tagCls = ' bad'; tagTxt = 'Stale'; }
      else if (s.status === 'attention') { tagCls = ' bad'; tagTxt = 'Fault'; }
      else if (s.status === 'never_seen' || s.status === 'quiet') { tagCls = ''; tagTxt = 'Never seen'; }

      const bits = [];
      if (s.status === 'attention') bits.push('Reported a fault');
      else if (s.status === 'down') bits.push('Service is down');
      else if (s.status === 'stale') bits.push('Stopped reporting');
      else if (s.status === 'never_seen' || s.status === 'quiet') bits.push('never checked in');
      if (s.box) bits.push('on ' + s.box);
      if (s.checked !== null) bits.push(s.checked + ' checked');
      if (s.stalled) bits.push(s.stalled + ' stalled');
      if (s.lastAt) bits.push(fmtAgeWords(s.lastAt, nowMs));

      if (isBad) {
        attentionCards.push(makeCard(s.name, bits.join(' · '), tagCls, tagTxt));
      } else if (s.status === 'never_seen' || s.status === 'quiet') {
        addUntracked(s.name, bits.join(' · '), 'Never seen');
      } else {
        okCards.push(makeCard(s.name, bits.join(' · '), tagCls, tagTxt));
      }
    }

    // 4. Board health checks in plain language
    if (eng.staleCount > 0) {
      attentionCards.push(makeCard('Work that has gone quiet', eng.staleCount + ' item' + (eng.staleCount === 1 ? '' : 's') + ' went quiet', ' warn', String(eng.staleCount)));
    } else {
      okCards.push(makeCard('Work that has gone quiet', 'None', ' ok', 'Clear'));
    }

    if (eng.uncheckedCount > 0) {
      attentionCards.push(makeCard('Waiting for a check over a day', eng.uncheckedCount + ' waiting', ' warn', String(eng.uncheckedCount)));
    } else {
      okCards.push(makeCard('Waiting for a check over a day', 'None', ' ok', 'Clear'));
    }

    // Waiting messages are normal unless at least one has waited over an hour.
    if (eng.wakeStaleSeats > 0) {
      attentionCards.push(makeCard('Messages waiting for the crew', eng.wakeStaleSeats + (eng.wakeStaleSeats === 1 ? ' seat waiting over an hour' : ' seats waiting over an hour'), ' warn', String(eng.wakeStaleSeats)));
    } else if (eng.wakeCount > 0) {
      okCards.push(makeCard('Messages waiting for the crew', eng.wakeCount === 1 ? '1 seat waiting' : eng.wakeCount + ' seats waiting', ' ok', String(eng.wakeCount)));
    } else {
      okCards.push(makeCard('Messages waiting for the crew', 'Clear', ' ok', 'Clear'));
    }

    if (eng.backup) {
      const bBad = eng.backup.problems && eng.backup.problems.length > 0;
      if (bBad) {
        const bBits = [];
        bBits.push(eng.backup.lastAt ? 'Last backup ' + fmtAgeWords(eng.backup.lastAt, nowMs) : 'No backup yet');
        if (eng.backup.restoreAt) bBits.push('test restore ' + fmtAgeWords(eng.backup.restoreAt, nowMs));
        attentionCards.push(makeCard('Backups', bBits.join(' · '), ' bad', 'Needs attention'));
      } else if (!eng.backup.configured) {
        addUntracked('Backups', 'not set up', 'Off');
      } else if (!eng.backup.lastAt) {
        addUntracked('Backups', 'no backup yet', 'Not yet');
      } else {
        const bBits = ['Last backup ' + fmtAgeWords(eng.backup.lastAt, nowMs)];
        if (eng.backup.restoreAt) bBits.push('test restore ' + fmtAgeWords(eng.backup.restoreAt, nowMs));
        okCards.push(makeCard('Backups', bBits.join(' · '), ' ok', 'OK'));
      }
    }

    if (eng.storage && eng.storage.cap > 0) {
      okCards.push(makeCard('Board storage', fmtBytes(eng.storage.bytes) + ' of ' + fmtBytes(eng.storage.cap) + ' (' + eng.storage.count + ' files)', ' ok', 'OK'));
    }

    if (eng.rateLimitedUntil) {
      attentionCards.push(makeCard('Code storage checks', 'Slowed until ' + fmtClock(eng.rateLimitedUntil).trim(), ' warn', 'Slowed'));
    } else if (eng.forgeUnseen && eng.forgeUnseen.length) {
      const n = eng.forgeUnseen.length;
      attentionCards.push(makeCard('Code storage checks', 'The board cannot read ' + n + ' code repositor' + (n === 1 ? 'y' : 'ies'), ' warn', 'Needs attention'));
    } else {
      okCards.push(makeCard('Code storage checks', 'All clear', ' ok', 'OK'));
    }

    const sections = el('div', 'eng-sections');

    // Attention-first section: count matches top-bar Engineering badge 1-to-1.
    const alertCount = attentionCards.length;
    if (alertCount > 0) {
      const attFrame = el('div', 'room-frame');
      const attHead = el('div', 'room-head');
      attHead.appendChild(el('h3', 'room-title', 'Needs attention'));
      attHead.appendChild(el('span', 'room-pill', alertCount === 1 ? '1 item' : alertCount + ' items'));
      attFrame.appendChild(attHead);
      const stack = el('div', 'asks-stack');
      const grid = el('div', 'summary-grid');
      for (const c of attentionCards) grid.appendChild(c);
      stack.appendChild(grid);
      if (eng.problems && eng.problems.length) {
        for (const p of eng.problems) stack.appendChild(el('div', 'status-msg err', p));
      }
      if (eng.forgeUnseen && eng.forgeUnseen.length) {
        for (const u of eng.forgeUnseen) stack.appendChild(el('div', 'status-row', u.repo + ' (' + u.count + '): ' + u.text));
      }
      attFrame.appendChild(stack);
      sections.appendChild(attFrame);
    }

    // Off / unknown / not set up / never seen: always outside the green OK fold
    if (untrackedRows.length > 0) {
      const infoFrame = el('div', 'room-frame');
      infoFrame.id = 'eng-untracked';
      const infoList = el('div', 'eng-info-list');
      for (const r of untrackedRows) infoList.appendChild(r);
      infoFrame.appendChild(infoList);
      sections.appendChild(infoFrame);
    }

    // Green items folded into one line ("N things OK") that stays open across SSE updates.
    const okFrame = el('div', 'room-frame');
    const okCount = okCards.length;
    const toggleBtn = el('button', 'eng-ok-toggle');
    toggleBtn.type = 'button';
    toggleBtn.id = 'eng-ok-toggle';
    toggleBtn.setAttribute('aria-expanded', engOkExpanded ? 'true' : 'false');
    const lblText = (alertCount === 0 && untrackedRows.length === 0 ? 'All ' : '') + okCount + (okCount === 1 ? ' thing OK' : ' things OK');
    toggleBtn.appendChild(el('span', '', lblText));
    toggleBtn.appendChild(el('span', '', engOkExpanded ? 'Hide' : 'Show'));

    const okBody = el('div', 'eng-ok-body');
    okBody.id = 'eng-ok-body';
    okBody.hidden = !engOkExpanded;
    const okGrid = el('div', 'summary-grid');
    for (const c of okCards) okGrid.appendChild(c);
    okBody.appendChild(okGrid);

    toggleBtn.addEventListener('click', () => {
      engOkExpanded = !engOkExpanded;
      toggleBtn.setAttribute('aria-expanded', engOkExpanded ? 'true' : 'false');
      toggleBtn.lastChild.textContent = engOkExpanded ? 'Hide' : 'Show';
      okBody.hidden = !engOkExpanded;
      sendTouch();
    });

    okFrame.appendChild(toggleBtn);
    okFrame.appendChild(okBody);
    sections.appendChild(okFrame);

    box.appendChild(sections);
  }

  function hasSelectionIn(node) {
    if (!node || !window.getSelection) return false;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
    const a = sel.anchorNode;
    const f = sel.focusNode;
    return Boolean((a && node.contains(a)) || (f && node.contains(f)));
  }

  function renderCrewRoom(crew, nowMs, opts = {}) {
    const box = $('crew-room-body');
    if (!box) return;
    const list = Array.isArray(crew) ? crew : [];
    const houseView = Boolean(latestSnap && latestSnap.houseView);
    const ownerName = (latestSnap && latestSnap.human) ? latestSnap.human : 'the signed-in human';
    if (!list.length) {
      const emptySig = 'empty:' + houseView;
      if (!opts.force && emptySig === lastCrewSig) return;
      lastCrewSig = emptySig;
      lastCrewItemIds = new Set();
      pendingCrewSnap = null;
      box.textContent = '';
      box.appendChild(el('div', 'room-empty', 'No crew registered yet.'));
      return;
    }

    if (!selectedSeat || !list.some((c) => c.name === selectedSeat)) {
      const firstFurnished = list.find((c) => c.roomCount > 0);
      selectedSeat = (firstFurnished || list[0]).name;
    }
    const seat = list.find((c) => c.name === selectedSeat) || list[0];
    const items = (seat.room && Array.isArray(seat.room.items)) ? seat.room.items : [];
    const nextItemIds = new Set(items.map((it) => it.id));
    const itemRemoved = [...lastCrewItemIds].some((id) => !nextItemIds.has(id));
    const seatAge = !houseView && !seat.live && seat.lastSeen ? fmtAge(seat.lastSeen, nowMs) : '';
    const crewSig = JSON.stringify({
      selected: seat.name,
      houseView,
      ownerName,
      seatAge,
      tabs: list.map((c) => [c.name, !!c.live, c.roomCount || 0]),
      seatMeta: { live: !!seat.live, openCount: seat.openCount || 0, leads: seat.leads || [], latestMedia: seat.latestMedia || null, href: seat.href || '' },
      items,
    });
    if (!opts.force && crewSig === lastCrewSig) return;
    // Preserve active text selection across board updates, except on houseView / item removal (instant takedown).
    if (!opts.force && !houseView && !itemRemoved && hasSelectionIn(box)) {
      pendingCrewSnap = { crew, nowMs };
      return;
    }
    lastCrewSig = crewSig;
    lastCrewItemIds = nextItemIds;
    pendingCrewSnap = null;
    box.textContent = '';

    // 1. Crew room selector pills (furnished rooms first, then rest of crew).
    const tabs = el('div', 'proj-tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', 'Crew rooms');
    for (const c of list) {
      const on = c.name === seat.name;
      const btn = el('button', 'proj-tab' + (on ? ' active' : ''));
      btn.type = 'button';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
      btn.dataset.crewTab = c.name;
      if (!houseView) btn.appendChild(el('span', 'crew-dot' + (c.live ? ' live' : '')));
      btn.appendChild(el('span', '', c.name));
      if (c.roomCount > 0) btn.appendChild(el('span', 'badge', String(c.roomCount)));
      btn.addEventListener('click', () => {
        if (selectedSeat === c.name) return;
        selectedSeat = c.name;
        lastCrewSig = null;
        pendingCrewSnap = null;
        sendTouch();
        if (latestSnap) renderCrewRoom(latestSnap.crew, latestSnap.at, { force: true });
      });
      tabs.appendChild(btn);
    }
    box.appendChild(tabs);

    // 2. Selected seat header (with optional room-level warm touch and single room visibility badge).
    const visibleItems = items;
    const ALLOWED_TOUCHES = new Set(['lamp-glow', 'amber-glow', 'teal-glow', 'rose-glow']);
    const touchItem = visibleItems.find((it) => it.kind === 'touch');
    const touchCode = touchItem ? String(touchItem.body || touchItem.title || '').trim().toLowerCase() : '';
    const shell = el('div', 'crew-room-shell' + (ALLOWED_TOUCHES.has(touchCode) ? ' touch-' + touchCode : ''));

    const contentItems = visibleItems.filter((it) => it.kind !== 'touch');
    const allSignedInOnly = !houseView && contentItems.length > 0 && contentItems.every((it) => it.visibility !== 'house' && it.visibility !== 'house_pending');
    const allHouse = contentItems.length > 0 && contentItems.every((it) => it.visibility === 'house');

    const ownScreensLabel = 'Only ' + ownerName + ', on their own screens';
    const houseScreensLabel = 'Also on shared house screens, after another seat has read it';

    const headBar = el('div', 'proj-head-bar');
    const headMain = el('div', 'proj-head-main');
    headMain.appendChild(el('h2', 'proj-name', seat.name));
    if (!houseView) {
      const metaBits = [seat.live ? 'on watch' : (seat.lastSeen ? 'seen ' + fmtAge(seat.lastSeen, nowMs) : 'quiet')];
      if (seat.openCount > 0) metaBits.push(seat.openCount + ' open');
      if (seat.leads && seat.leads.length) metaBits.push('leads ' + seat.leads.join(', '));
      headMain.appendChild(el('div', 'proj-stats', metaBits.join(' · ')));
    }
    headBar.appendChild(headMain);
    if (!houseView || contentItems.length > 0) {
      const linksWrap = el('div', 'ship-meta');
      if (houseView) linksWrap.appendChild(el('span', 'state-tag ok', 'House view'));
      else if (allSignedInOnly) linksWrap.appendChild(el('span', 'state-tag', ownScreensLabel));
      else if (allHouse) linksWrap.appendChild(el('span', 'state-tag ok', houseScreensLabel));
      if (!houseView) {
        if (seat.latestMedia && seat.latestMedia.href) {
          const ma = el('a', 'call-strip-link', seat.latestMedia.kind === 'episode' ? 'Latest episode' : 'Latest log');
          ma.href = seat.latestMedia.href;
          linksWrap.appendChild(ma);
        }
        const pageLink = el('a', 'call-strip-link', 'Seat page');
        pageLink.href = seat.href;
        linksWrap.appendChild(pageLink);
      }
      headBar.appendChild(linksWrap);
    }
    shell.appendChild(headBar);

    // 3. Empty room: calm, asks for nothing.
    if (!contentItems.length) {
      const emptyFrame = el('div', 'room-frame');
      emptyFrame.appendChild(el('div', 'room-empty', houseView ? 'Nothing marked for House screens yet.' : 'This room is empty.'));
      shell.appendChild(emptyFrame);
      box.appendChild(shell);
      return;
    }

    // Show per-card visibility pill only when items in the room have mixed visibility.
    const visTag = (it) => {
      if (houseView || allSignedInOnly || allHouse) return null;
      if (it.visibility === 'house') {
        const lbl = it.reviewedBy ? houseScreensLabel + ' · read by ' + it.reviewedBy : houseScreensLabel;
        return el('span', 'state-tag ok', lbl);
      }
      if (it.visibility === 'house_pending') return el('span', 'state-tag warn', 'Waiting for another seat to read');
      return el('span', 'state-tag', ownScreensLabel);
    };

    const allowCrewLinks = !isStation && !houseView;
    const features = contentItems.filter((it) => it.kind === 'feature');
    const captions = contentItems.filter((it) => it.kind === 'caption');
    const shelf = contentItems.filter((it) => it.kind === 'shelf');
    const logs = contentItems.filter((it) => it.kind === 'log');
    const freetime = contentItems.filter((it) => it.kind === 'freetime');
    const notes = contentItems.filter((it) => it.kind === 'note');

    const sections = el('div', 'eng-sections');

    // Full-width featured showcase card(s) on top (e.g. "The shelf").
    for (const feat of features) {
      const sec = el('div', 'room-frame');
      const hd = el('div', 'room-head');
      hd.appendChild(el('h3', 'room-title', feat.title));
      const fTag = visTag(feat);
      if (fTag) hd.appendChild(fTag);
      sec.appendChild(hd);
      const card = el('article', 'feature-card');
      if (feat.mediaSrc) {
        const img = document.createElement('img');
        img.className = 'feature-img';
        img.alt = feat.mediaAlt || feat.title;
        img.src = feat.mediaSrc;
        img.addEventListener('error', () => { img.hidden = true; });
        card.appendChild(img);
      }
      if (feat.body) {
        const rawLines = feat.body.split('\\n').map((l) => l.trim()).filter(Boolean);
        const pairLines = rawLines.filter((l) => l.includes(' :: '));
        if (pairLines.length === rawLines.length && pairLines.length > 0) {
          const grid = el('div', 'feature-pairs');
          for (const line of pairLines) {
            const idx = line.indexOf(' :: ');
            const head = line.slice(0, idx).trim();
            const text = line.slice(idx + 4).trim();
            const pair = el('div', 'feature-pair');
            pair.appendChild(el('p', 'feature-pair-head', head));
            if (text) {
              const pt = el('p', 'feature-pair-text');
              appendLinkedText(pt, text, allowCrewLinks);
              pair.appendChild(pt);
            }
            grid.appendChild(pair);
          }
          card.appendChild(grid);
        } else {
          const fp = el('div', 'feature-prose');
          appendLinkedText(fp, feat.body, allowCrewLinks);
          card.appendChild(fp);
        }
      }
      sec.appendChild(card);
      sections.appendChild(sec);
    }

    if (shelf.length || captions.length) {
      const sec = el('div', 'room-frame');
      const hd = el('div', 'room-head');
      hd.appendChild(el('h3', 'room-title', features.length ? 'Releases' : 'Completed projects and shelf'));
      hd.appendChild(el('span', 'room-pill', String(shelf.length)));
      sec.appendChild(hd);
      for (const cap of captions) {
        const cp = el('p', 'room-caption');
        appendLinkedText(cp, cap.body || cap.title, allowCrewLinks);
        sec.appendChild(cp);
      }
      if (shelf.length) {
        const grid = el('div', 'shelf-grid');
        for (const it of shelf) {
          const card = el('article', 'shelf-card');
          if (it.mediaSrc) {
            const img = document.createElement('img');
            img.className = 'shelf-img';
            img.loading = 'lazy';
            img.alt = it.mediaAlt || it.title;
            img.src = it.mediaSrc;
            img.addEventListener('error', () => { img.hidden = true; });
            card.appendChild(img);
          }
          const body = el('div', 'shelf-body');
          const trow = el('div', 'shelf-title-row');
          trow.appendChild(el('h4', 'shelf-title', it.title));
          const vt = visTag(it);
          if (vt) trow.appendChild(vt);
          body.appendChild(trow);
          if (it.body) {
            const st = el('p', 'shelf-text');
            appendLinkedText(st, it.body, allowCrewLinks);
            body.appendChild(st);
          }
          if (it.linkUrl) {
            const a = el('a', '', it.linkLabel || 'Open link');
            a.href = it.linkUrl;
            a.rel = 'noreferrer noopener';
            a.target = '_blank';
            body.appendChild(a);
          }
          card.appendChild(body);
          grid.appendChild(card);
        }
        sec.appendChild(grid);
      }
      sections.appendChild(sec);
    }

    if (logs.length || freetime.length) {
      const twoCol = el('div', logs.length && freetime.length ? 'bridge-grid' : 'eng-sections');
      if (logs.length) {
        const sec = el('div', 'room-frame');
        const hd = el('div', 'room-head');
        hd.appendChild(el('h3', 'room-title', 'Personal log'));
        hd.appendChild(el('span', 'room-pill', String(logs.length)));
        sec.appendChild(hd);
        const stack = el('div', 'asks-stack');
        for (const it of logs) {
          const row = el('div', 'note-item');
          const top = el('div', 'note-item-top');
          top.appendChild(el('div', 'note-item-title', it.title));
          const vt = visTag(it);
          if (vt) top.appendChild(vt);
          row.appendChild(top);
          if (it.body) {
            const nb = el('div', 'note-item-body');
            appendLinkedText(nb, it.body, allowCrewLinks);
            row.appendChild(nb);
          }
          stack.appendChild(row);
        }
        sec.appendChild(stack);
        twoCol.appendChild(sec);
      }
      if (freetime.length) {
        const sec = el('div', 'room-frame');
        const hd = el('div', 'room-head');
        hd.appendChild(el('h3', 'room-title', 'Free time'));
        hd.appendChild(el('span', 'room-pill', String(freetime.length)));
        sec.appendChild(hd);
        const stack = el('div', 'asks-stack');
        for (const it of freetime) {
          const row = el('div', 'note-item');
          const top = el('div', 'note-item-top');
          top.appendChild(el('div', 'note-item-title', it.title));
          const vt = visTag(it);
          if (vt) top.appendChild(vt);
          row.appendChild(top);
          if (it.body) {
            const nb = el('div', 'note-item-body');
            appendLinkedText(nb, it.body, allowCrewLinks);
            row.appendChild(nb);
          }
          if (it.linkUrl) {
            const a = el('a', '', it.linkLabel || 'Open link');
            a.href = it.linkUrl;
            a.rel = 'noreferrer noopener';
            a.target = '_blank';
            row.appendChild(a);
          }
          stack.appendChild(row);
        }
        sec.appendChild(stack);
        twoCol.appendChild(sec);
      }
      sections.appendChild(twoCol);
    }

    if (notes.length) {
      const sec = el('div', 'room-frame');
      const hd = el('div', 'room-head');
      hd.appendChild(el('h3', 'room-title', 'Room notes'));
      hd.appendChild(el('span', 'room-pill', String(notes.length)));
      sec.appendChild(hd);
      const stack = el('div', 'asks-stack');
      for (const it of notes) {
        const row = el('div', 'note-item');
        const top = el('div', 'note-item-top');
        top.appendChild(el('div', 'note-item-title', it.title));
        const vt = visTag(it);
        if (vt) top.appendChild(vt);
        row.appendChild(top);
        if (it.body) {
          const nb = el('div', 'note-item-body');
          appendLinkedText(nb, it.body, allowCrewLinks);
          row.appendChild(nb);
        }
        if (it.srcdoc) {
          const fr = document.createElement('iframe');
          fr.className = 'seat-frame';
          fr.setAttribute('sandbox', '');
          fr.title = it.title;
          fr.srcdoc = it.srcdoc;
          row.appendChild(fr);
        }
        stack.appendChild(row);
      }
      sec.appendChild(stack);
      sections.appendChild(sec);
    }

    shell.appendChild(sections);
    if (!houseView) shell.appendChild(el('p', 'room-footnote', 'Items and their pictures travel in board backups; removing an item clears it from every open screen right away, though older backups keep prior copies.'));
    box.appendChild(shell);
  }

  function clearMusterSessionDrafts() {
    try {
      for (const k of Object.keys(sessionStorage)) {
        if (k.indexOf('muster-col-draft:') === 0 || k.indexOf('muster-note-draft:') === 0 || k === 'muster-return') {
          sessionStorage.removeItem(k);
        }
      }
      for (const k of Object.keys(localStorage)) {
        if (k.indexOf('muster:report-reply:') === 0) {
          localStorage.removeItem(k);
        }
      }
    } catch {}
  }

  function applyStationMode() {
    savedDrafts.clear();
    clearMusterSessionDrafts();
    for (const set of cardInstances.values()) {
      for (const rec of set) {
        if (rec.confirmTray) rec.confirmTray.clear();
        if (rec.noteTray) rec.noteTray.clear();
      }
    }
    stripLinkedUrls(document);
    document.querySelectorAll('.ship-meta a[href="/screens"]').forEach((a) => a.remove());
    if (isStation) return;
    isStation = true;
    document.body.dataset.station = '1';
    if (!stationTouchBound) {
      stationTouchBound = true;
      ['pointerdown', 'keydown'].forEach((evName) => {
        window.addEventListener(evName, sendTouch, { passive: true });
      });
    }
    askNodes.clear();
    projAskNodes.clear();
    cardInstances.clear();
    lastAsksSig = null;
    projCtx.lastSig = null;
    lastProjSnoozeSig = null;
    if (latestSnap) {
      renderBridgeAsks(latestSnap.asks, { forceFlush: true });
      renderProjectsRoom(latestSnap.projects, latestSnap.at, { forceFlush: true });
    }
  }

  function applySnapshot(snap) {
    if (!snap || locked) return;
    if (snap.isStation) applyStationMode();
    everConnected = true;
    markConnected();
    latestSnap = snap;
    applyCounts(snap.counts);
    applyCall(snap.call);
    renderBridgeAsks(snap.asks);
    renderBridgeStatuses(snap.statuses, snap.at);
    renderBridgeLogs(snap.logs);
    renderBridgeCrew(snap.crew);
    renderLogRoom(snap.logs);
    renderProjectsRoom(snap.projects, snap.at);
    renderEngineeringRoom(snap.engineering, snap.at);
    renderCrewRoom(snap.crew, snap.at);
  }

  function engageLock(message) {
    if (locked) return;
    locked = true;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (crewSelTimer) { clearTimeout(crewSelTimer); crewSelTimer = null; }
    pendingVoiceRoom = null;
    renderVoiceHoldBanner();
    lastCrewSig = null;
    lastCrewItemIds = new Set();
    pendingCrewSnap = null;
    if (es) { try { es.close(); } catch {} es = null; }
    document.querySelectorAll('audio').forEach((a) => { try { a.pause(); a.removeAttribute('src'); } catch {} });
    if (roomsBox) {
      roomsBox.querySelectorAll('[data-room-body]').forEach((node) => { node.textContent = ''; });
    }
    askNodes.clear();
    projAskNodes.clear();
    projKnownAskKeys.clear();
    projClosedNotices.clear();
    bridgeCtx.pendingSnap = null;
    bridgeCtx.pendingCount = 0;
    bridgeCtx.lastSig = null;
    projCtx.pendingSnap = null;
    projCtx.pendingCount = 0;
    projCtx.lastSig = null;
    resetProjectsSigs();
    cardInstances.clear();
    askOps.clear();
    localDecided.clear();
    savedDrafts.clear();
    orphanDrafts.clear();
    clearMusterSessionDrafts();
    closedNotices.clear();
    knownAskKeys.clear();
    pendingAsksSnap = null;
    renderOrphanDrafts();
    showPageAlert('');
    updatePendingBanner(0);
    const behindBox = $('bridge-asks-behind');
    if (behindBox) { behindBox.textContent = ''; behindBox.hidden = true; }
    const moreBtn = $('bridge-asks-more');
    if (moreBtn) { moreBtn.textContent = ''; moreBtn.hidden = true; }
    const pill = $('bridge-asks-pill');
    if (pill) { pill.textContent = 'Locked'; pill.className = 'room-pill'; }
    if (connBanner) { connBanner.textContent = ''; connBanner.hidden = true; }
    if (railOk) railOk.hidden = true;
    if (statusBar) statusBar.classList.remove('offline');
    if (callText) callText.textContent = 'Locked';
    if (callStrip) { callStrip.classList.remove('live'); callStrip.classList.remove('offline'); }
    if (lockMsg && message) lockMsg.textContent = message;
    if (lockCover) lockCover.hidden = false;
  }

  function sendTouch() {
    if (!isStation || locked) return;
    const t = Date.now();
    if (t - lastTouchSent < 30000) return;
    lastTouchSent = t;
    fetch('/api/ship/touch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      credentials: 'same-origin',
    }).then((r) => {
      if (r.status === 401) {
        return r.json().catch(() => ({})).then((j) => {
          if (j && j.code === 'station_locked') engageLock(j.message);
        });
      }
    }).catch(() => {});
  }

  document.addEventListener('selectionchange', () => {
    if (!pendingCrewSnap || locked) return;
    if (crewSelTimer) clearTimeout(crewSelTimer);
    crewSelTimer = setTimeout(() => {
      crewSelTimer = null;
      if (!pendingCrewSnap || locked) return;
      const box = $('crew-room-body');
      if (hasSelectionIn(box)) return;
      const next = pendingCrewSnap;
      pendingCrewSnap = null;
      renderCrewRoom(next.crew, next.nowMs);
    }, 150);
  });

  document.querySelectorAll('[data-room-link]').forEach((node) => {
    node.addEventListener('click', (ev) => {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button !== 0) return;
      ev.preventDefault();
      pendingVoiceRoom = null;
      renderVoiceHoldBanner();
      setRoom(node.getAttribute('data-room-link'), true);
      sendTouch();
    });
  });

  document.querySelectorAll('[data-jump-room]').forEach((node) => {
    node.addEventListener('click', () => {
      setRoom(node.getAttribute('data-jump-room'), true);
      sendTouch();
    });
  });

  const asksListEl = $('bridge-asks-list');
  if (asksListEl) {
    asksListEl.addEventListener('focusout', () => {
      schedulePendingFlush(150);
    });
  }

  const moreBtn = $('bridge-asks-more');
  if (moreBtn) {
    moreBtn.addEventListener('click', () => {
      showAllAsks = !showAllAsks;
      lastAsksSig = null;
      sendTouch();
      const snap = pendingAsksSnap || (latestSnap && latestSnap.asks);
      if (snap) renderBridgeAsks(snap, { forceFlush: true });
    });
  }

  const olderBtn = $('bridge-statuses-older');
  if (olderBtn) {
    olderBtn.addEventListener('click', () => {
      showOlderStatuses = !showOlderStatuses;
      sendTouch();
      if (latestSnap) renderBridgeStatuses(latestSnap.statuses, latestSnap.at);
    });
  }

  window.addEventListener('popstate', () => {
    const m = /^\\/ship\\/([a-z]+)/.exec(location.pathname);
    setRoom(m && VALID_ROOMS.includes(m[1]) ? m[1] : 'bridge', false);
  });

  if (isStation && !stationTouchBound) {
    stationTouchBound = true;
    ['pointerdown', 'keydown'].forEach((evName) => {
      window.addEventListener(evName, sendTouch, { passive: true });
    });
  }

  const signoutBtn = $('ship-signout');
  if (signoutBtn) {
    signoutBtn.addEventListener('click', async () => {
      signoutBtn.disabled = true;
      clearMusterSessionDrafts();
      try {
        const r = await fetch('/api/signout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', credentials: 'same-origin' });
        if (r.ok || r.status === 401) {
          bcPost({ type: 'signed_out', byPerson: true });
          wipeSignedOut();
          return;
        }
      } catch {}
      signoutBtn.disabled = false;
    });
  }

  function b64uToBuf(s) {
    const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out.buffer;
  }
  function bufToB64u(buf) {
    const b = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return btoa(s).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  }

  if (lockUnlockBtn) {
    lockUnlockBtn.addEventListener('click', async () => {
      if (lockErr) lockErr.textContent = '';
      lockUnlockBtn.disabled = true;
      try {
        const sRes = await fetch('/api/passkeys/login/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
          credentials: 'same-origin',
        });
        const sj = await sRes.json().catch(() => ({}));
        if (!sRes.ok || !sj.ok) throw new Error(sj.message || 'Could not start passkey sign-in.');
        const pubKey = {
          challenge: b64uToBuf(sj.options.challenge),
          rpId: sj.options.rpId,
          timeout: sj.options.timeout || 120000,
          userVerification: 'required',
        };
        const cred = await navigator.credentials.get({ publicKey: pubKey });
        const fRes = await fetch('/api/passkeys/login/finish', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            attemptId: sj.attemptId,
            credentialId: bufToB64u(cred.rawId),
            station: isStation,
            response: {
              clientDataJSON: bufToB64u(cred.response.clientDataJSON),
              authenticatorData: bufToB64u(cred.response.authenticatorData),
              signature: bufToB64u(cred.response.signature),
            },
          }),
          credentials: 'same-origin',
        });
        const fj = await fRes.json().catch(() => ({}));
        if (!fRes.ok || !fj.ok) throw new Error(fj.message || 'Unlock did not succeed.');
        location.reload();
      } catch (err) {
        if (lockErr) lockErr.textContent = (err && err.message) || 'Could not unlock.';
        lockUnlockBtn.disabled = false;
      }
    });
  }

  const tabId = 'sh-' + Math.random().toString(36).slice(2) + '-' + Date.now();
  const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel('muster-session') : null;
  const bcPost = (m) => { try { if (bc) bc.postMessage(Object.assign({ id: tabId }, m)); } catch {} };
  let graceTimer = null;
  let signedOutNow = false;
  let sawActiveHidden = false;

  if (isStation) bcPost({ type: 'station' });

  function closeStream() {
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
    if (es) { try { es.close(); } catch {} es = null; }
  }

  function wipeSignedOut() {
    if (signedOutNow) return;
    signedOutNow = true;
    closeStream();
    try { for (const set of cardInstances.values()) for (const rec of set) { if (rec.confirmTray) rec.confirmTray.clear(); if (rec.noteTray) rec.noteTray.clear(); } } catch {}
    try { document.querySelectorAll('iframe').forEach((f) => { try { f.src = 'about:blank'; } catch {} f.remove(); }); } catch {}
    try { document.querySelectorAll('audio,video').forEach((m) => { try { m.pause(); m.removeAttribute('src'); } catch {} }); } catch {}
    try { document.querySelectorAll('input,textarea').forEach((e) => { e.value = ''; }); } catch {}
    try { for (const st of [sessionStorage, localStorage]) for (const k of Object.keys(st)) if (k.indexOf('muster-') === 0) st.removeItem(k); } catch {}
    document.body.textContent = '';
    location.replace('/');
  }

  function connect() {
    if (locked || signedOutNow || document.hidden) return;
    if (es && es.readyState !== 2) return;
    if (es) closeStream();
    try {
      es = new EventSource('/ship/events?room=' + encodeURIComponent(activeRoom) + houseViewQuery.replace('?', '&'));
    } catch {
      markDisconnected();
      return;
    }
    es.onopen = () => {
      if (locked) return;
      if (disconnectedSince !== null) fetchState(true);
    };
    es.addEventListener('snapshot', (ev) => {
      try { applySnapshot(JSON.parse(ev.data)); } catch {}
    });
    es.addEventListener('update', (ev) => {
      try { applySnapshot(JSON.parse(ev.data)); } catch {}
    });
    es.addEventListener('call', (ev) => {
      try {
        markConnected();
        applyCall(JSON.parse(ev.data));
      } catch {}
    });
    es.addEventListener('counts', (ev) => {
      try {
        markConnected();
        applyCounts(JSON.parse(ev.data));
      } catch {}
    });
    es.addEventListener('locked', (ev) => {
      let msg = 'Station screen locked after 30 minutes idle. Sign in again to unlock.';
      try { const d = JSON.parse(ev.data); if (d && d.message) msg = d.message; } catch {}
      engageLock(msg);
    });
    es.addEventListener('station', () => {
      bcPost({ type: 'station' });
      if (!locked) applyStationMode();
    });
    es.addEventListener('signout', wipeSignedOut);
    es.addEventListener('room', (ev) => {
      if (locked) return;
      try {
        const d = JSON.parse(ev.data);
        if (!d || !VALID_ROOMS.includes(d.room)) return;
        if (d.by === 'voice' && d.room !== activeRoom && hasActiveCardInCurrentRoom()) {
          pendingVoiceRoom = { room: d.room, roomLabel: d.roomLabel || ROOM_TITLES[d.room] || d.room };
          renderVoiceHoldBanner();
          return;
        }
        pendingVoiceRoom = null;
        renderVoiceHoldBanner();
        setRoom(d.room, true);
      } catch {}
    });
    es.onerror = () => {
      if (locked || document.hidden) return;
      fetchState(true).then((j) => { if (!j && !locked) markDisconnected(); });
    };
  }

  if (bc) {
    bc.onmessage = (ev) => {
      const d = ev && ev.data;
      if (!d || d.id === tabId) return;
      if (d.type === 'tab_active') {
        if (document.hidden) {
          if (shipCallActive) {
            if (d.kind === 'ship') closeStream();
          } else if (sawActiveHidden) {
            closeStream();
          } else {
            sawActiveHidden = true;
          }
        }
        return;
      }
      if (d.type === 'station') {
        if (!isStation && !locked) applyStationMode();
        return;
      }
      if (d.type === 'signed_out') {
        closeStream();
        fetch('/api/ship/state' + houseViewQuery, { credentials: 'same-origin', cache: 'no-store' }).then(async (r) => {
          if (r.status === 401) {
            const j = await r.json().catch(() => null);
            if (!(j && j.code === 'station_locked')) wipeSignedOut();
          }
        }).catch(() => {});
      }
    };
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      sawActiveHidden = false;
      if (!shipCallActive && es && !graceTimer) graceTimer = setTimeout(closeStream, 10000);
      return;
    }
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
    bcPost({ type: 'tab_active', kind: 'ship' });
    if (!locked && !signedOutNow && (!es || es.readyState !== 1)) {
      fetchState(true);
      connect();
    }
  });

  window.addEventListener('pagehide', closeStream);
  window.addEventListener('pageshow', (ev) => {
    if (ev && ev.persisted && !locked) {
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
      bcPost({ type: 'tab_active', kind: 'ship' });
      fetchState(true);
      connect();
    }
  });

  // Shared card builder for follow-on rooms so every room uses per-card confirm and ask-level send state.
  window.ShipUI = { createAskCard, syncAskCards };

  setRoom(activeRoom, false);
  if (!document.hidden) {
    bcPost({ type: 'tab_active', kind: 'ship' });
    connect();
  }
})();
`;

export function shipPageHtml({ room = 'bridge', humanName = '', isStation = false, hasThemeStyle = false, passkeyDoor = null, hasPasskeys = false, callEnabled = false } = {}) {
  const active = SHIP_ROOM_IDS.has(room) ? room : 'bridge';
  const activeMeta = SHIP_ROOMS.find((r) => r.id === active) || SHIP_ROOMS[0];
  const canPasskey = !!(passkeyDoor && passkeyDoor.allowed && hasPasskeys);
  const deskDoors = SHIP_ROOMS.map((r) => {
    const on = r.id === active;
    return `<a class="ship-door${on ? ' active' : ''}" href="${r.path}" data-room-link="${r.id}"${on ? ' aria-current="page"' : ''}><span>${esc(r.label)}</span><span class="badge" data-room-badge="${r.id}"></span></a>`;
  }).join('');
  const phoneDoors = SHIP_ROOMS.map((r) => {
    const on = r.id === active;
    return `<a class="phone-door${on ? ' active' : ''}" href="${r.path}" data-room-link="${r.id}"${on ? ' aria-current="page"' : ''}>${roomIcon(r.id)}<span class="phone-door-lbl">${esc(r.phoneLabel)}</span><span class="phone-door-count" data-room-badge="${r.id}"></span></a>`;
  }).join('');

  const bridgeHtml = `<section class="ship-room${active === 'bridge' ? ' active' : ''}" id="room-bridge" data-room="bridge" aria-label="Bridge">
    <div class="bridge-grid">
      <div class="bridge-col">
        <div class="room-frame">
          <div class="room-head">
            <h2 class="room-title">Needs you</h2>
            <span class="room-pill" id="bridge-asks-pill">Loading...</span>
          </div>
          <div class="asks-alert" id="bridge-asks-alert" data-room-body="bridge-alert" role="alert" hidden></div>
          <div class="asks-orphans" id="bridge-asks-orphans" data-room-body="bridge-orphans" role="status"></div>
          <div class="asks-stack" id="bridge-asks-list" data-room-body="bridge-asks"><div class="room-empty">Loading open questions...</div></div>
          <button type="button" class="more-btn" id="bridge-asks-more" hidden></button>
          <div class="asks-behind" id="bridge-asks-behind" hidden></div>
          <div class="decided-list" id="bridge-asks-decided" data-room-body="bridge-decided"></div>
        </div>
        <div class="room-frame">
          <div class="room-head">
            <h2 class="room-title">Log Room</h2>
            <button type="button" class="room-action" data-jump-room="logs">All days</button>
          </div>
          <div id="bridge-logs-preview" data-room-body="bridge-logs"><div class="room-empty">Loading logs...</div></div>
        </div>
      </div>
      <div class="bridge-col">
        <div class="room-frame">
          <div class="room-head">
            <h2 class="room-title">Statuses left for you (1 day)</h2>
            <button type="button" class="room-action" id="bridge-statuses-older" hidden>Older</button>
          </div>
          <div class="status-list" id="bridge-statuses-list" data-room-body="bridge-statuses"><div class="room-empty">Loading statuses...</div></div>
        </div>
        <div class="room-frame">
          <div class="room-head">
            <h2 class="room-title">Crew Quarters</h2>
            <button type="button" class="room-action" data-jump-room="crew">Open all rooms</button>
          </div>
          <div id="bridge-crew-pills" data-room-body="bridge-crew"><div class="room-empty">Loading crew...</div></div>
        </div>
      </div>
    </div>
  </section>`;

  const logsHtml = `<section class="ship-room${active === 'logs' ? ' active' : ''}" id="room-logs" data-room="logs" aria-label="Log Room">
    <div id="logs-room-body" data-room-body="logs"><div class="room-empty">Loading Log Room...</div></div>
  </section>`;

  const projectsHtml = `<section class="ship-room${active === 'projects' ? ' active' : ''}" id="room-projects" data-room="projects" aria-label="Projects">
    <div class="room-frame">
      <div class="room-head"><h2 class="room-title">Projects</h2></div>
      <div id="projects-room-body" data-room-body="projects"><div class="room-empty">Loading projects...</div></div>
    </div>
  </section>`;

  const engineeringHtml = `<section class="ship-room${active === 'engineering' ? ' active' : ''}" id="room-engineering" data-room="engineering" aria-label="Engineering">
    <div class="room-frame">
      <div class="room-head"><h2 class="room-title">Engineering</h2></div>
      <div id="engineering-room-body" data-room-body="engineering"><div class="room-empty">Loading systems...</div></div>
    </div>
  </section>`;

  const crewHtml = `<section class="ship-room${active === 'crew' ? ' active' : ''}" id="room-crew" data-room="crew" aria-label="Crew Quarters">
    <div id="crew-room-body" data-room-body="crew"><div class="room-empty">Loading crew...</div></div>
  </section>`;

  const pillLabel = isStation
    ? `Signed in: ${humanName} · Station`
    : `Signed in: ${humanName}`;
  const callStripHtml = callEnabled
    ? `<div class="call-strip" id="call-strip" role="status" aria-live="polite">
    <div class="call-strip-main">
      <span class="call-dot" aria-hidden="true"></span>
      <span class="call-strip-text" id="call-strip-text">Connecting...</span>
    </div>
    <a class="call-strip-link" href="/call">Open call</a>
  </div>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(activeMeta.label)} - muster</title>
<link rel="stylesheet" href="/ship.css">
${hasThemeStyle ? '<link rel="stylesheet" href="/theme/style.css">' : ''}
</head>
<body data-room="${esc(active)}" data-station="${isStation ? '1' : '0'}">
<main>
<div class="ship-wrap">
  <header class="ship-top">
    <nav class="ship-nav-desk" aria-label="Rooms">${deskDoors}</nav>
    <div class="ship-mobile-title" id="ship-mobile-title">${esc(activeMeta.label)}</div>
    <div class="ship-meta">
      <span class="ship-pill" id="ship-pill">${esc(pillLabel)}</span>
      ${isStation ? '' : '<a class="ship-signout" href="/screens">Screens</a>'}
      <button type="button" class="ship-signout" id="ship-signout">Sign out</button>
    </div>
  </header>
  ${isStation ? '<p class="station-hint">A screen others walk past should be a paired House screen instead.</p>' : ''}
  <div class="ship-status-bar" id="ship-status-bar">
    <span class="ship-rail-ok" id="ship-rail-ok"><span class="rail-dot" aria-hidden="true"></span><span>Connected</span></span>
    <div class="conn-banner" id="ship-conn-banner" role="alert" hidden></div>
    <div class="ship-status-actions">
      <div class="asks-banner" id="bridge-asks-pending" hidden></div>
      <div class="voice-hold-banner" id="ship-voice-hold" hidden></div>
    </div>
  </div>
  ${callStripHtml}
  <div class="ship-rooms" id="ship-rooms">
    ${bridgeHtml}
    ${logsHtml}
    ${projectsHtml}
    ${engineeringHtml}
    ${crewHtml}
  </div>
</div>
<nav class="ship-nav-phone" aria-label="Rooms">${phoneDoors}</nav>
<div class="lock-cover" id="ship-lock-cover" hidden role="dialog" aria-modal="true" aria-labelledby="ship-lock-title">
  <div class="lock-card">
    <h1 id="ship-lock-title">Station locked</h1>
    <p id="ship-lock-msg">Station screen locked after 30 minutes idle. Sign in again to unlock.</p>
    <div class="lock-actions">
      ${canPasskey ? '<button type="button" class="btn btn-primary" id="ship-unlock-passkey">Unlock with passkey</button>' : ''}
      <a class="btn btn-secondary" href="/ship">Reload to sign in</a>
    </div>
    <p class="lock-err" id="ship-lock-err" role="alert"></p>
  </div>
</div>
</main>
<script src="/ship.js" defer></script>
</body>
</html>`;
}

export function shipLockedHtml({ passkeyDoor = null, hasPasskeys = false, nextPath = '/ship' } = {}) {
  const canPasskey = !!(passkeyDoor && passkeyDoor.allowed && hasPasskeys);
  const unlockScript = canPasskey ? `<script>
(() => {
  const btn = document.getElementById('ship-unlock-passkey');
  const errEl = document.getElementById('ship-lock-err');
  if (!btn) return;
  const b64uToBuf = (s) => { const p = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : ''; const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + p); const o = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) o[i] = b.charCodeAt(i); return o.buffer; };
  const bufToB64u = (buf) => { const b = new Uint8Array(buf); let s = ''; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, ''); };
  btn.addEventListener('click', async () => {
    if (errEl) errEl.textContent = '';
    btn.disabled = true;
    try {
      const sRes = await fetch('/api/passkeys/login/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', credentials: 'same-origin' });
      const sj = await sRes.json().catch(() => ({}));
      if (!sRes.ok || !sj.ok) throw new Error(sj.message || 'Could not start passkey sign-in.');
      const cred = await navigator.credentials.get({ publicKey: { challenge: b64uToBuf(sj.options.challenge), rpId: sj.options.rpId, timeout: sj.options.timeout || 120000, userVerification: 'required' } });
      const fRes = await fetch('/api/passkeys/login/finish', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
        body: JSON.stringify({
          attemptId: sj.attemptId, credentialId: bufToB64u(cred.rawId), station: true,
          response: { clientDataJSON: bufToB64u(cred.response.clientDataJSON), authenticatorData: bufToB64u(cred.response.authenticatorData), signature: bufToB64u(cred.response.signature) },
        }),
      });
      const fj = await fRes.json().catch(() => ({}));
      if (!fRes.ok || !fj.ok) throw new Error(fj.message || 'Unlock did not succeed.');
      location.href = ${JSON.stringify(nextPath)};
    } catch (e) {
      if (errEl) errEl.textContent = (e && e.message) || 'Could not unlock.';
      btn.disabled = false;
    }
  });
})();
</script>` : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Station locked - muster</title>
<style>
*{box-sizing:border-box}
html,body{margin:0;padding:0;min-height:100%;background:#09111f;color:#eef3fb;font:15px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;display:flex;align-items:center;justify-content:center}
.lock-card{max-width:420px;width:calc(100% - 32px);background:#0e1829;border:1px solid #243652;border-radius:16px;padding:24px;text-align:center}
h1{margin:0 0 10px;font-size:20px;color:#e8bd63}
p{margin:0 0 16px;color:#95a8c5;font-size:14px}
.actions{display:flex;flex-direction:column;gap:10px}
.btn-primary{padding:12px 16px;min-height:46px;border-radius:10px;border:1px solid #e8bd63;background:#e8bd63;color:#111722;font:inherit;font-weight:700;cursor:pointer}
.btn-secondary{padding:10px 14px;min-height:44px;border-radius:10px;border:1px solid #243652;background:#132138;color:#eef3fb;font-weight:600;text-decoration:none;display:inline-flex;align-items:center;justify-content:center}
.err{margin:10px 0 0;color:#f87171;font-size:13px}.err:empty{display:none}
</style>
</head>
<body>
<main>
<div class="lock-card" role="dialog" aria-modal="true" aria-labelledby="ship-lock-title">
  <h1 id="ship-lock-title">Station locked</h1>
  <p>This station screen locked after 30 minutes idle. Sign in again to unlock.</p>
  <p class="station-hint">A screen others walk past should be a paired House screen instead.</p>
  <div class="actions">
    ${canPasskey ? '<button type="button" class="btn-primary" id="ship-unlock-passkey">Unlock with passkey</button>' : ''}
    <a class="btn-secondary" href="${esc(nextPath)}">Try again</a>
  </div>
  <p class="err" id="ship-lock-err" role="alert"></p>
</div>
</main>
${unlockScript}
</body>
</html>`;
}
