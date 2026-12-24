/* ship.mjs: the signed-in 5-room shell (Map B) on the board's own origin.
 *
 * Bridge and Log Room are live first; Projects, Engineering, and Crew Quarters carry read-only summaries
 * ready for follow-on room work. The existing board at / and /call remain untouched.
 */
import { buildAsksSnapshot } from './call.mjs';
import { fmtDurationWords, fmtShortDate } from './reports.mjs';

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

export const SHIP_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; media-src 'self'; connect-src 'self'; frame-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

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
<style>
body{margin:0;padding:12px 14px;background:#0f1828;color:#e6edf7;font:14px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;word-wrap:break-word;overflow-wrap:anywhere}
p{margin:0 0 8px}p:last-child{margin-bottom:0}
h1,h2,h3,h4{margin:0 0 8px;color:#f3c86b;font-weight:700}
pre,code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12.5px;background:#08101d;border-radius:6px}
code{padding:1px 5px}pre{padding:8px 10px;overflow-x:auto}
ul,ol{margin:0 0 8px;padding-left:20px}
</style>
</head>
<body>${clean}</body>
</html>`;
}

function cleanLine(s, max = 180) {
  return String(s ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function buildShipAsks(app, callSnap) {
  const base = buildAsksSnapshot(app, callSnap.cards || []);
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
  const callSnap = opts.callEnabled && callHub ? callHub.snapshot() : { active: false, callId: null, updatedAt: null, seats: [], talking: false, speaking: null, lastMinute: false, endsAt: null, pending: null, lines: [], show: null, cards: [] };
  const ex = app.exceptions();
  const asks = buildShipAsks(app, callSnap);
  const statuses = buildShipStatuses(ex);
  const logs = buildShipLogs(app);
  const seatMedia = app.seatLatestMedia ? app.seatLatestMedia() : new Map();

  const crew = (ex.seats || [])
    .filter((s) => s.holdsToken || s.live || (s.open && s.open.length > 0))
    .map((s) => ({
      name: s.name,
      box: s.box || null,
      live: Boolean(s.live),
      lastSeen: s.lastSeen || null,
      openCount: Array.isArray(s.open) ? s.open.length : 0,
      leads: Array.isArray(s.leads) ? s.leads : [],
      href: '/s/' + encodeURIComponent(s.name),
      latestMedia: seatMedia.get(s.name) || null,
    }))
    .sort((a, b) => (b.live ? 1 : 0) - (a.live ? 1 : 0) || b.openCount - a.openCount || a.name.localeCompare(b.name));

  const projects = (ex.projects || []).map((p) => ({
    name: p.name,
    lead: p.lead || null,
    open: p.open || 0,
    waiting: p.waiting || 0,
    done: p.done || 0,
    total: p.total || 0,
    href: '/p/' + encodeURIComponent(p.name),
  }));

  const problems = (ex.backup && Array.isArray(ex.backup.problems)) ? ex.backup.problems : [];
  const forgeUnseen = (ex.forge && Array.isArray(ex.forge.unseen)) ? ex.forge.unseen : [];
  const engineering = {
    problems,
    forgeUnseen: forgeUnseen.map((u) => ({ repo: u.repo, count: u.count, text: u.text })),
    rateLimitedUntil: (ex.forge && ex.forge.rateLimitedUntil) || null,
    staleCount: (ex.stale || []).length,
    uncheckedCount: (ex.unchecked || []).length,
    wakeCount: (ex.wakeQueue && Array.isArray(ex.wakeQueue.queued)) ? ex.wakeQueue.queued.length : 0,
    boxes: (ex.claudeAuth && Array.isArray(ex.claudeAuth.boxes))
      ? ex.claudeAuth.boxes.map((b) => ({ name: b.box, status: b.status, loggedIn: b.loggedIn !== false }))
      : [],
  };
  const engIssues = problems.length + forgeUnseen.length + engineering.staleCount;

  return {
    ok: true,
    at: ex.at || Date.now(),
    human: opts.humanName || '',
    isStation: !!opts.isStation,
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
      projects: projects.length,
      engineering: engIssues,
      crew: crew.filter((c) => c.live).length,
    },
    rooms: SHIP_ROOMS.map((r) => ({ id: r.id, label: r.label, path: r.path })),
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
html,body{margin:0;padding:0;background:var(--bg);color:var(--ink);font:15px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;min-height:100%;overflow-x:hidden}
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
.ask-why,.ask-against{margin:0;font-size:13.5px;color:#c3d2e8;white-space:pre-wrap;overflow-wrap:anywhere}
.ask-against{color:#d8c4a0}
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
.conn-banner{position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:80;max-width:min(680px,calc(100vw - 24px));width:max-content;padding:11px 16px;border-radius:12px;border:1px solid rgba(248,113,113,.85);background:#2a1218;color:#fecaca;font-size:14px;font-weight:700;box-shadow:0 8px 24px rgba(0,0,0,.55)}
.conn-banner[hidden]{display:none}
.room-pill.warn{border-color:rgba(248,113,113,.65);color:#fecaca;background:rgba(248,113,113,.14)}
.call-strip.offline{border-color:rgba(248,113,113,.45);color:#fecaca}
.asks-banner{position:fixed;bottom:16px;left:50%;transform:translateX(-50%);z-index:75;max-width:min(420px,calc(100vw - 24px));width:max-content}
.asks-banner[hidden]{display:none}
.asks-pending-btn{min-height:44px;padding:10px 20px;border-radius:999px;border:1.5px solid var(--amber);background:#1d1a10;color:var(--amber);font-weight:750;font-size:14px;text-align:center;box-shadow:0 8px 24px rgba(0,0,0,.55)}
.asks-pending-btn:hover{background:#2d2614}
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
  .bridge-grid,.logs-grid,.log-preview-grid{grid-template-columns:1fr}
}
@media (max-width: 760px){
  .ship-wrap{padding:10px 10px 84px}
  .asks-banner{bottom:72px}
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
  const isStation = cfg.station === '1';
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
  const orphanDrafts = new Map(); // key -> { key, what, note, confirmNote }
  const closedNotices = new Map(); // key -> { key, what, node }
  const localDecided = new Map();
  let latestJustDecided = [];
  let lastAsksSig = null;
  let lastDecidedSig = null;

  const $ = (id) => document.getElementById(id);
  const mobileTitle = $('ship-mobile-title');
  const connBanner = $('ship-conn-banner');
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

  async function fetchState(apply = true) {
    if (locked) return null;
    try {
      const r = await fetch('/api/ship/state', { credentials: 'same-origin', cache: 'no-store' });
      const j = await r.json().catch(() => ({}));
      if (r.status === 401 && j && j.code === 'station_locked') {
        engageLock(j.message);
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
  }

  function applyCounts(counts) {
    if (!counts || typeof counts !== 'object' || disconnectedSince !== null) return;
    for (const r of VALID_ROOMS) {
      const n = Number(counts[r] || 0);
      const txt = n > 0 ? String(n) : '';
      document.querySelectorAll('[data-room-badge="' + r + '"]').forEach((node) => { node.textContent = txt; });
    }
  }

  function applyCall(call) {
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

  function renderDecidedInlineCard(rec) {
    const list = $('bridge-asks-list');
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
    info.appendChild(document.createTextNode(parts.join(' · ')));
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
      const e = askNodes.get(rec.key);
      if (e && list && e.node.parentNode === list) e.node.remove();
      askNodes.delete(rec.key);
      if (list && !list.querySelector('.ask-card')) {
        list.textContent = '';
        list.appendChild(el('div', 'room-empty', 'Nothing waiting on you right now.'));
      }
    });
    sub.appendChild(dismiss);
    card.appendChild(sub);
    return card;
  }

  function showPageAlert(msg) {
    const box = $('bridge-asks-alert');
    if (!box) return;
    if (!msg) {
      box.hidden = true;
      box.textContent = '';
      return;
    }
    box.textContent = msg;
    box.hidden = false;
  }

  function renderOrphanDrafts() {
    const box = $('bridge-asks-orphans');
    if (!box) return;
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
    if (opts.clearNoteInput) rec.noteInput.value = '';
    if (opts.clearConfirmNote) rec.confirmNote.value = '';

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
    savedDrafts.delete(key);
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

  function createAskCard(a, opts = {}) {
    const key = opts.key || askKey(a);
    const carry = opts.carry !== undefined ? opts.carry : (savedDrafts.get(key) || null);
    const card = el('article', 'ask-card' + (a.pinned ? ' pinned' : ''));
    card.dataset.askId = a.id;
    card.dataset.cardKey = key;

    const meta = el('div', 'ask-meta');
    if (a.pinned) meta.appendChild(el('span', 'ask-pin', 'On this call'));
    const whoParts = [];
    if (a.worker) whoParts.push(a.worker);
    if (a.recommend) whoParts.push('recommends ' + a.recommend);
    if (whoParts.length) meta.appendChild(el('span', '', whoParts.join(' · ')));
    if (a.id) {
      const advLink = el('a', '', 'Advisors');
      advLink.href = '/advisors/' + encodeURIComponent(a.id);
      meta.appendChild(advLink);
    }
    card.appendChild(meta);

    const whatP = el('p', 'ask-what');
    if (a.ticketId) {
      const qLink = el('a', '', a.what || a.ticketTitle);
      qLink.href = '/t/' + encodeURIComponent(a.ticketId);
      whatP.appendChild(qLink);
    } else {
      whatP.textContent = a.what || a.ticketTitle;
    }
    card.appendChild(whatP);
    if (a.why) card.appendChild(el('p', 'ask-why', a.why));
    if (a.against) card.appendChild(el('p', 'ask-against', 'Against: ' + a.against));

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
      if (cur.note || cur.confirmNote) savedDrafts.set(key, cur);
      else savedDrafts.delete(key);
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
      if (cur.note || cur.confirmNote) savedDrafts.set(key, cur);
      else savedDrafts.delete(key);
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
      btnYes,
      btnNo,
      noteInput,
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
      const b = el('button', 'btn' + (isRec ? ' btn-rec' : '') + (eff ? ' btn-has-eff' : ''));
      b.type = 'button';
      b.appendChild(el('span', 'opt-text', opt + (isRec ? ' (recommended)' : '')));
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

      const r = await postJson('/api/tickets/' + encodeURIComponent(a.ticketId) + '/decide', {
        approval: a.id,
        choice,
        note: sentNote,
      });
      if (r.ok) {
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
      if (!text) return;
      op.noteSending = true;
      op.noteError = '';
      op.noteSaved = '';
      showPageAlert('');
      syncAskCards(key);

      const r = await postJson('/api/tickets/' + encodeURIComponent(a.ticketId) + '/note', { text });
      op.noteSending = false;
      if (r.ok) {
        const cur = savedDrafts.get(key);
        if (cur) { cur.note = ''; if (!cur.confirmNote) savedDrafts.delete(key); }
        op.noteSaved = 'Note saved.';
        op.noteError = '';
        syncAskCards(key, { clearNoteInput: true });
      } else {
        op.noteError = 'Could not save your note: ' + formatFailReason(r) + ' Your words are still here; tap Try again.';
        const shownOnCard = syncAskCards(key);
        if (!shownOnCard) showPageAlert(op.noteError);
      }
    });

    card.appendChild(optsBox);
    card.appendChild(confirmBar);
    card.appendChild(noteRow);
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

  function markCardClosedInPlace(key, entry, { keepHeight = false, dismissible = false } = {}) {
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
        closedNotices.delete(key);
        askNodes.delete(key);
        if (node.parentNode) node.remove();
        schedulePendingFlush(20);
      });
      actions.appendChild(dismiss);
      node.appendChild(actions);
      closedNotices.set(key, { key, what, node });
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
    const draft = savedDrafts.get(key);
    if (draft && ((draft.note && draft.note.trim()) || (draft.confirmNote && draft.confirmNote.trim()))) return true;
    const op = askOps.get(key);
    if (op && (op.decideSending || op.noteSending || op.decideError || op.noteError)) return true;
    return false;
  }

  function schedulePendingFlush(delayMs = 150) {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (locked || !pendingAsksSnap) return;
      const list = $('bridge-asks-list');
      if (!list) return;
      const displayedEntries = [...list.children]
        .map((n) => (n.dataset && n.dataset.cardKey ? [n.dataset.cardKey, askNodes.get(n.dataset.cardKey)] : null))
        .filter((x) => x && x[1]);
      if (displayedEntries.some(([k, e]) => isCardInUse(k, e))) return;
      const snap = pendingAsksSnap;
      pendingAsksSnap = null;
      lastAsksSig = null;
      renderBridgeAsks(snap, { forceFlush: false });
    }, delayMs);
  }

  function updatePendingBanner(count) {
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
      const snap = pendingAsksSnap || (latestSnap && latestSnap.asks);
      pendingAsksSnap = null;
      box.hidden = true;
      if (snap) {
        lastAsksSig = null;
        renderBridgeAsks(snap, { forceFlush: true });
      }
    });
    box.appendChild(btn);
    box.hidden = false;
  }

  function renderBridgeAsks(asks, opts = {}) {
    const list = $('bridge-asks-list');
    const pill = $('bridge-asks-pill');
    const moreBtn = $('bridge-asks-more');
    const behindBox = $('bridge-asks-behind');
    const decidedBox = $('bridge-asks-decided');
    if (!list || !pill) return;

    const all = Array.isArray(asks && asks.items) ? asks.items : [];
    const waitingBehind = Number((asks && asks.waitingBehind) || 0);
    const justDecided = Array.isArray(asks && asks.justDecided) ? asks.justDecided : [];
    const openIdSet = new Set(Array.isArray(asks && asks.openIds) ? asks.openIds : []);
    latestJustDecided = justDecided;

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
      if (!hasText) { savedDrafts.delete(key); continue; }
      if (!isStillOpen(key) && !localDecided.has(key)) {
        const op = askOps.get(key);
        if (op && (op.decideSending || op.noteSending)) continue;
        const entry = askNodes.get(key);
        const oldAsk = entry && entry.ask;
        orphanDrafts.set(key, {
          key,
          what: (oldAsk && (oldAsk.what || oldAsk.ticketTitle)) || '',
          note: draft.note || '',
          confirmNote: draft.confirmNote || '',
        });
        savedDrafts.delete(key);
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
        const entry = askNodes.get(key);
        const nextSig = 'decided:' + JSON.stringify(rec.told) + '|' + rec.note + '|' + rec.applied;
        if (entry && entry.decided && entry.sig !== nextSig) {
          const fresh = renderDecidedInlineCard(rec);
          if (entry.node.parentNode === list) list.replaceChild(fresh, entry.node);
          entry.node = fresh;
          entry.sig = nextSig;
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
      .map((n) => (n.dataset && n.dataset.cardKey ? [n.dataset.cardKey, askNodes.get(n.dataset.cardKey)] : null))
      .filter((x) => x && x[1]);
    const inUseEntries = displayedEntries.filter(([k, e]) => isCardInUse(k, e));
    const anyInUse = inUseEntries.length > 0;

    if (anyInUse && !opts.forceFlush) {
      pendingAsksSnap = asks;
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
              markCardClosedInPlace(k, entry, { keepHeight: hasOtherInUse, dismissible: hadConfirm && !hasOtherInUse });
              displayedKeys.add(k);
            } else {
              if (entry.node.parentNode === list) entry.node.remove();
              askNodes.delete(k);
              if (entry.cardRec && cardInstances.has(k)) cardInstances.get(k).delete(entry.cardRec);
            }
          }
        }
      }
      // Count only truly new questions not already known before the card entered use.
      const newCount = all.filter((a) => {
        const k = askKey(a);
        return !displayedKeys.has(k) && !knownAskKeys.has(k) && !localDecided.has(k);
      }).length;
      updatePendingBanner(newCount);
    } else {
      pendingAsksSnap = null;
      updatePendingBanner(0);

      // Update knownAskKeys now that the list is flushing.
      knownAskKeys.clear();
      for (const a of all) knownAskKeys.add(askKey(a));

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
      const restSlice = showAllAsks ? rest : rest.slice(0, Math.max(3 - pinnedInUse.length, opts.forceFlush ? 3 : 3 - pinnedInUse.length));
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

      const sig = JSON.stringify({ visible, showAllAsks, local: [...localDecided.keys()], closed: [...closedNotices.keys()] });
      if (sig !== lastAsksSig) {
        lastAsksSig = sig;
        const keepKeys = new Set();
        const ordered = [];
        for (const a of visible) {
          const key = askKey(a);
          keepKeys.add(key);
          if (localDecided.has(key)) {
            const entry = askNodes.get(key);
            if (entry) ordered.push(entry.node);
            continue;
          }
          const aSig = JSON.stringify(a);
          const existing = askNodes.get(key);
          if (existing && !existing.decided && !existing.closed && existing.sig === aSig) {
            ordered.push(existing.node);
          } else if (existing && !existing.decided && !existing.closed && existing.cardRec && JSON.stringify({ ...existing.ask, pinned: a.pinned }) === aSig) {
            updateCardPinInPlace(existing, a);
            ordered.push(existing.node);
          } else {
            if (existing && existing.cardRec && cardInstances.has(key)) cardInstances.get(key).delete(existing.cardRec);
            const cardRec = createAskCard(a, { key });
            askNodes.set(key, { node: cardRec.node, sig: aSig, ask: a, decided: false, closed: false, cardRec });
            ordered.push(cardRec.node);
          }
        }
        for (const [key, rec] of localDecided) {
          if (!keepKeys.has(key)) {
            keepKeys.add(key);
            let entry = askNodes.get(key);
            if (!entry) {
              const node = renderDecidedInlineCard(rec);
              entry = { node, sig: 'decided:' + JSON.stringify(rec.told) + '|' + rec.note + '|' + (rec.applied || ''), ask: rec.ask, decided: true, closed: false, cardRec: null };
              askNodes.set(key, entry);
            }
            ordered.unshift(entry.node);
          }
        }
        for (const [key, notice] of closedNotices) {
          if (!keepKeys.has(key)) {
            keepKeys.add(key);
            ordered.unshift(notice.node);
          }
        }
        for (const [key, entry] of [...askNodes.entries()]) {
          const op = askOps.get(key);
          if (!keepKeys.has(key) && !(op && (op.decideSending || op.noteSending))) {
            if (op && (op.decideError || op.noteError) && !byApproval.has(key)) {
              showPageAlert(op.decideError || op.noteError);
            }
            if (entry.cardRec && cardInstances.has(key)) cardInstances.get(key).delete(entry.cardRec);
            askNodes.delete(key);
          }
        }
        if (!ordered.length) {
          list.textContent = '';
          list.appendChild(el('div', 'room-empty', 'Nothing waiting on you right now.'));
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
      const a = el('a', 'crew-pill');
      a.href = c.href;
      a.appendChild(el('span', 'crew-dot' + (c.live ? ' live' : '')));
      a.appendChild(document.createTextNode(c.name));
      wrap.appendChild(a);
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
      if (today.summary) stack.appendChild(el('p', 'ask-why', today.summary));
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
          li.appendChild(document.createTextNode(w.text));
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

  function renderProjectsRoom(projects) {
    const box = $('projects-room-body');
    if (!box) return;
    box.textContent = '';
    const list = Array.isArray(projects) ? projects : [];
    if (!list.length) {
      box.appendChild(el('div', 'room-empty', 'No projects registered yet.'));
      return;
    }
    const grid = el('div', 'summary-grid');
    for (const p of list) {
      const card = el('div', 'summary-card');
      const h = el('h3', '');
      const a = el('a', '', p.name);
      a.href = p.href;
      h.appendChild(a);
      card.appendChild(h);
      const bits = [p.open + ' open', p.done + ' done'];
      if (p.waiting > 0) bits.unshift(p.waiting + ' waiting');
      if (p.lead) bits.push('lead: ' + p.lead);
      card.appendChild(el('div', 'summary-meta', bits.join(' · ')));
      grid.appendChild(card);
    }
    box.appendChild(grid);
  }

  function renderEngineeringRoom(eng) {
    const box = $('engineering-room-body');
    if (!box) return;
    box.textContent = '';
    if (!eng) {
      box.appendChild(el('div', 'room-empty', 'No system telemetry yet.'));
      return;
    }
    const stack = el('div', 'asks-stack');
    const summary = el('div', 'summary-grid');
    const addMetric = (title, value) => {
      const c = el('div', 'summary-card');
      c.appendChild(el('h3', '', title));
      c.appendChild(el('div', 'summary-meta', value));
      summary.appendChild(c);
    };
    addMetric('Stale work', eng.staleCount ? eng.staleCount + ' stale' : 'None');
    addMetric('Unchecked > 1d', eng.uncheckedCount ? eng.uncheckedCount + ' waiting' : 'None');
    addMetric('Wake queue', eng.wakeCount ? (eng.wakeCount === 1 ? '1 seat waiting' : eng.wakeCount + ' seats waiting') : 'Clear');
    if (eng.boxes && eng.boxes.length) {
      for (const b of eng.boxes) addMetric(b.name, b.status || (b.loggedIn ? 'ok' : 'signed out'));
    }
    stack.appendChild(summary);
    if (eng.problems && eng.problems.length) {
      for (const p of eng.problems) stack.appendChild(el('div', 'status-msg err', p));
    }
    if (eng.forgeUnseen && eng.forgeUnseen.length) {
      for (const u of eng.forgeUnseen) stack.appendChild(el('div', 'status-row', u.repo + ' (' + u.count + '): ' + u.text));
    }
    box.appendChild(stack);
  }

  function renderCrewRoom(crew, nowMs) {
    const box = $('crew-room-body');
    if (!box) return;
    box.textContent = '';
    const list = Array.isArray(crew) ? crew : [];
    if (!list.length) {
      box.appendChild(el('div', 'room-empty', 'No crew registered yet.'));
      return;
    }
    const grid = el('div', 'summary-grid');
    for (const c of list) {
      const card = el('div', 'summary-card');
      const h = el('h3', '');
      h.appendChild(el('span', 'crew-dot' + (c.live ? ' live' : '')));
      h.appendChild(document.createTextNode(' '));
      const a = el('a', '', c.name);
      a.href = c.href;
      h.appendChild(a);
      card.appendChild(h);
      const bits = [c.live ? 'on watch' : (c.lastSeen ? 'seen ' + fmtAge(c.lastSeen, nowMs) : 'quiet')];
      if (c.box) bits.push(c.box);
      if (c.openCount > 0) bits.push(c.openCount + ' open');
      if (c.leads && c.leads.length) bits.push('leads ' + c.leads.join(', '));
      card.appendChild(el('div', 'summary-meta', bits.join(' · ')));
      if (c.latestMedia && c.latestMedia.href) {
        const m = el('div', 'summary-meta');
        const ma = el('a', '', (c.latestMedia.kind === 'episode' ? 'Latest episode: ' : 'Latest log: ') + c.latestMedia.title);
        ma.href = c.latestMedia.href;
        m.appendChild(ma);
        card.appendChild(m);
      }
      grid.appendChild(card);
    }
    box.appendChild(grid);
  }

  function applySnapshot(snap) {
    if (!snap || locked) return;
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
    renderProjectsRoom(snap.projects);
    renderEngineeringRoom(snap.engineering);
    renderCrewRoom(snap.crew, snap.at);
  }

  function engageLock(message) {
    if (locked) return;
    locked = true;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (es) { try { es.close(); } catch {} es = null; }
    document.querySelectorAll('audio').forEach((a) => { try { a.pause(); a.removeAttribute('src'); } catch {} });
    if (roomsBox) {
      roomsBox.querySelectorAll('[data-room-body]').forEach((node) => { node.textContent = ''; });
    }
    askNodes.clear();
    cardInstances.clear();
    askOps.clear();
    localDecided.clear();
    savedDrafts.clear();
    orphanDrafts.clear();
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

  document.querySelectorAll('[data-room-link]').forEach((node) => {
    node.addEventListener('click', (ev) => {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button !== 0) return;
      ev.preventDefault();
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

  if (isStation) {
    ['pointerdown', 'keydown'].forEach((evName) => {
      window.addEventListener(evName, sendTouch, { passive: true });
    });
  }

  const signoutBtn = $('ship-signout');
  if (signoutBtn) {
    signoutBtn.addEventListener('click', async () => {
      signoutBtn.disabled = true;
      try {
        await fetch('/api/signout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', credentials: 'same-origin' });
      } finally {
        location.href = '/ship';
      }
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

  function connect() {
    if (locked) return;
    try {
      es = new EventSource('/ship/events?room=' + encodeURIComponent(activeRoom));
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
    es.addEventListener('room', (ev) => {
      if (locked) return;
      try {
        const d = JSON.parse(ev.data);
        if (d && VALID_ROOMS.includes(d.room)) setRoom(d.room, true);
      } catch {}
    });
    es.onerror = () => {
      if (locked) return;
      fetchState(true).then((j) => { if (!j && !locked) markDisconnected(); });
    };
  }

  // Shared card builder for follow-on rooms so every room uses per-card confirm and ask-level send state.
  window.ShipUI = { createAskCard, syncAskCards };

  setRoom(activeRoom, false);
  connect();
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
          <div class="asks-banner" id="bridge-asks-pending" hidden></div>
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
    <div class="room-frame">
      <div class="room-head"><h2 class="room-title">Crew Quarters</h2></div>
      <div id="crew-room-body" data-room-body="crew"><div class="room-empty">Loading crew...</div></div>
    </div>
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
      <a class="ship-signout" href="/screens">Screens</a>
      <button type="button" class="ship-signout" id="ship-signout">Sign out</button>
    </div>
  </header>
  <div class="conn-banner" id="ship-conn-banner" role="alert" hidden></div>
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
