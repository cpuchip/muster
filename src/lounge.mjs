/* lounge.mjs: Observation Lounge view for /reports?view=lounge and /reports/:day?view=lounge.
 *
 * Step 1 walls & rules:
 * - Real recorded crew voices only (/reports/:day/audio). Zero browser speechSynthesis,
 *   zero SpeechRecognition, zero microphone access.
 * - Beside a speaker stand ONLY that seat's REAL open asks read live from the board.
 *   Tapping an ask opens it on the board as it works today (/t/<ticket>#<ask>); no second
 *   way of answering (form-action 'none').
 * - Public Muster repo carries zero private seat names, portraits, voices, pronouns, or report text;
 *   portraits and optional profile metadata load from private theme_dir.
 * - Phone-first (360x601 and 411x687): >= 44px tap targets, >= 16px selects, touch-action: pan-y
 *   on big buttons so vertical finger swipes starting on any button scroll cleanly, MediaSession
 *   wired so audio keeps its place when the screen locks.
 */
import { asksOf, isDeferred, WAITING } from './state.mjs';
import { fmtClock, fmtLongDate, fmtShortDate } from './reports.mjs';
import { CLIENT_LINKIFY_JS, linkifyPlainText } from './links.mjs';

export const LOUNGE_CSP = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const enc = (s) => encodeURIComponent(String(s ?? ''));

function monogram(seat) {
  const clean = String(seat || '').replace(/[^A-Za-z0-9]/g, '');
  if (!clean) return '?';
  return clean.slice(0, 2).toUpperCase();
}

function safeJsonScript(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/* Collect ONLY real open human asks per seat from live board state.
 * Matches an ask to a seat when that seat asked it (a.by) or works its ticket (t.worker). */
export function loungeAsksBySeat(app, at = Date.now()) {
  const map = new Map();
  if (!app || !app.S || !app.S.tickets) return {};
  const add = (seat, item) => {
    if (!seat) return;
    let list = map.get(seat);
    if (!list) {
      list = [];
      map.set(seat, list);
    }
    if (!list.some((x) => x.id === item.id)) list.push(item);
  };
  for (const t of app.S.tickets.values()) {
    if (!WAITING.has(t.state)) continue;
    for (const a of asksOf(t)) {
      if (a.to !== 'human' || isDeferred(a, at)) continue;
      const item = {
        id: a.id,
        ticketId: t.id,
        title: t.title || t.id,
        what: a.what || '',
        by: a.by || null,
        at: Number(a.askedAt || a.stageAt || a.at || t.updated || 0),
        readyFor: a.ready_for || null,
        action: Boolean(a.action),
        href: `/t/${enc(t.id)}#${enc(a.id)}`,
      };
      if (a.by) add(a.by, item);
      if (t.worker) add(t.worker, item);
    }
  }
  const out = {};
  for (const [seat, list] of map.entries()) {
    list.sort((x, y) => (y.at - x.at) || String(y.id).localeCompare(String(x.id)));
    out[seat] = list;
  }
  return out;
}

function sectionHeading(raw) {
  const s = String(raw || '').trim().replace(/[-_]+/g, ' ');
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
}

/* Build chapters with start/end timestamps.
 * Never guesses speaker boundaries from word counts: start/end are populated ONLY when
 * measured chapters exist (either in entry.audioChapters or in private theme_dir chapters.json
 * keyed by entry.audioSha256). Without measured times, hasMeasuredTiming is false and the
 * player plays continuously with no end-of-speaker mark and no auto-pause. */
export function buildLoungeChapters(entry, { hasPortrait = () => false, crewProfiles = new Map(), externalChapters = null, knownSeats = null } = {}) {
  const items = Array.isArray(entry?.report) ? entry.report : [];
  const totalSec = entry?.hasAudio && Number.isFinite(entry.audioSeconds) && entry.audioSeconds > 0
    ? entry.audioSeconds
    : 0;
  const candidate = Array.isArray(entry?.audioChapters) && entry.audioChapters.length === items.length
    ? entry.audioChapters
    : (Array.isArray(externalChapters) && externalChapters.length === items.length ? externalChapters : null);
  const measured = totalSec > 0 && candidate ? candidate : null;
  const hasKnown = knownSeats instanceof Set && knownSeats.size > 0;

  const chapters = items.map((it, i) => {
    const isSeat = hasKnown ? knownSeats.has(it.seat) : true;
    const profile = isSeat && crewProfiles instanceof Map ? crewProfiles.get(it.seat) : null;
    const start = measured ? measured[i].start : null;
    const end = measured ? measured[i].end : null;
    return {
      index: i,
      seat: it.seat,
      isSeat,
      heading: isSeat ? it.seat : sectionHeading(it.seat),
      monogram: monogram(it.seat),
      hasPortrait: isSeat && Boolean(hasPortrait(it.seat)),
      portraitUrl: isSeat && hasPortrait(it.seat) ? `/theme/seats/${enc(it.seat)}` : null,
      deck: profile?.deck || null,
      role: profile?.role || null,
      pronouns: profile?.pronouns || null,
      text: it.text,
      start,
      end,
    };
  });
  return { chapters, hasMeasuredTiming: Boolean(measured), estimatedTiming: false };
}

export const LOUNGE_CSS = `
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
  --teal-bg:#0d2a2f;
}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:var(--bg);color:var(--ink);font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;font-size:16px;line-height:1.5;-webkit-text-size-adjust:100%;overflow-x:hidden}
a{color:var(--amber);text-decoration:none}
a:hover{text-decoration:underline}
a.url{color:var(--teal);text-decoration:underline;text-underline-offset:3px;overflow-wrap:anywhere;word-break:break-word;display:inline;padding:6px 2px;margin:-6px -2px;touch-action:pan-y}
.lg-shell{max-width:1040px;margin:0 auto;padding:12px 12px calc(28px + env(safe-area-inset-bottom,0px));display:flex;flex-direction:column;gap:12px}
.lg-panel{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:14px;min-width:0}
.lg-top{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.lg-title{font-weight:700;font-size:1rem;color:var(--amber);margin-right:auto;min-width:0}
.lg-link{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:0 13px;border-radius:10px;border:1px solid var(--line);background:var(--panel2);color:var(--ink);font-size:.92rem;font-weight:600;white-space:nowrap;touch-action:pan-y}
.lg-link:hover{border-color:#3a5580;text-decoration:none}
.lg-head-meta{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:6px 12px}
.lg-h1{margin:0;font-size:1.22rem;line-height:1.3}
.lg-sub{margin:4px 0 0;color:var(--muted);font-size:.88rem}
.lg-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:12px}
@media(min-width:860px){.lg-grid{grid-template-columns:minmax(0,1.45fr) minmax(0,1fr);align-items:start}}
.lg-player{display:flex;flex-direction:column;gap:12px}
.lg-scrub-wrap{display:flex;flex-direction:column;gap:6px}
.lg-bar-hit{position:relative;min-height:44px;display:flex;align-items:center;cursor:pointer;touch-action:pan-y;user-select:none}
.lg-bar-track{position:relative;width:100%;height:10px;border-radius:999px;background:#1a2942;overflow:visible}
.lg-bar-fill{position:absolute;left:0;top:0;bottom:0;width:0;border-radius:999px;background:linear-gradient(90deg,var(--teal),var(--amber))}
.lg-end-mark{position:absolute;top:-6px;bottom:-6px;width:4px;border-radius:2px;background:var(--teal);box-shadow:0 0 8px rgba(79,209,197,.7);transform:translateX(-50%);pointer-events:none}
.lg-times{display:flex;flex-wrap:wrap;justify-content:space-between;gap:6px;font-size:.85rem;color:var(--muted);font-variant-numeric:tabular-nums}
.lg-end-label{color:var(--teal);font-weight:600}
.lg-controls{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:8px}
.lg-btn{display:inline-flex;align-items:center;justify-content:center;min-height:46px;padding:0 10px;border-radius:11px;border:1px solid var(--line);background:var(--panel2);color:var(--ink);font:inherit;font-size:.95rem;font-weight:600;cursor:pointer;touch-action:pan-y;min-width:0}
.lg-btn:hover{border-color:#3a5580}
.lg-btn:disabled{opacity:.45;cursor:default}
.lg-btn-pri{background:var(--amber);color:var(--amber-ink);border-color:var(--amber);font-weight:700}
.lg-btn-pri:hover{filter:brightness(1.06)}
.lg-wait-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding-top:4px;border-top:1px solid rgba(36,54,82,.65)}
.lg-wait-label{font-size:.9rem;color:var(--muted)}
.lg-select{min-height:44px;padding:6px 12px;border-radius:10px;border:1px solid var(--line);background:var(--panel2);color:var(--ink);font-family:inherit;font-size:16px;touch-action:pan-y;max-width:100%}
.lg-banner{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px;border-radius:11px;border:1px solid var(--teal);background:var(--teal-bg);color:var(--ink);font-size:.92rem}
.lg-banner[hidden]{display:none}
.lg-banner-actions{display:flex;flex-wrap:wrap;gap:8px}
.lg-notice{padding:11px 13px;border-radius:11px;border:1px solid var(--line);background:var(--panel2);color:var(--muted);font-size:.92rem}
.lg-chapters{display:flex;gap:8px;overflow-x:auto;padding-bottom:6px;scrollbar-width:thin;scrollbar-color:var(--line) transparent;touch-action:pan-x pan-y}
.lg-chapters::-webkit-scrollbar{height:6px}
.lg-chapters::-webkit-scrollbar-track{background:transparent}
.lg-chapters::-webkit-scrollbar-thumb{background:var(--line);border-radius:999px}
.lg-more-btn{margin-top:8px;width:100%}
.lg-avatar[hidden],.lg-panel[hidden]{display:none}
.lg-chip{flex:none;display:inline-flex;align-items:center;gap:6px;min-height:44px;padding:0 13px;border-radius:999px;border:1px solid var(--line);background:var(--panel2);color:var(--ink);font:inherit;font-size:.9rem;font-weight:600;cursor:pointer;touch-action:pan-y;white-space:nowrap}
.lg-chip[aria-current="true"]{border-color:var(--amber);color:var(--amber);background:#1b2840}
.lg-speaker{display:flex;align-items:center;gap:14px;min-width:0}
.lg-avatar{width:76px;height:76px;flex:none;border-radius:16px;overflow:hidden;border:2px solid var(--amber);background:#17243b;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:1.2rem;color:var(--amber)}
.lg-avatar img{width:100%;height:100%;object-fit:cover;display:block}
.lg-speaker-meta{min-width:0;display:flex;flex-direction:column;gap:4px}
.lg-step-tag{font-size:.8rem;letter-spacing:.04em;text-transform:uppercase;color:var(--teal);font-weight:700}
.lg-seat-name{margin:0;font-size:1.25rem;line-height:1.2;word-break:break-word}
.lg-pills{display:flex;flex-wrap:wrap;gap:6px}
.lg-pill{display:inline-flex;align-items:center;padding:2px 9px;border-radius:999px;border:1px solid var(--line);background:var(--panel2);color:var(--muted);font-size:.8rem}
.lg-pill-pronoun{border-color:rgba(79,209,197,.45);color:var(--teal)}
.lg-text{margin:12px 0 0;font-size:1.03rem;line-height:1.65;color:var(--ink);white-space:pre-wrap;word-break:break-word}
.lg-aside-title{margin:0 0 10px;font-size:.98rem;color:var(--amber)}
.lg-ask-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px}
.lg-ask-card{background:var(--panel2);border:1px solid var(--line);border-radius:12px;padding:12px;display:flex;flex-direction:column;gap:8px;min-width:0}
.lg-ask-top{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:.82rem;color:var(--muted)}
.lg-ask-id{color:var(--teal);font-weight:700}
.lg-ask-what{margin:0;font-size:.96rem;color:var(--ink);word-break:break-word}
.lg-ask-title{margin:0;font-size:.84rem;color:var(--muted);word-break:break-word}
.lg-ask-open{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:0 14px;border-radius:10px;background:var(--amber);color:var(--amber-ink);font-weight:700;font-size:.92rem;align-self:flex-start;touch-action:pan-y}
.lg-ask-open:hover{text-decoration:none;filter:brightness(1.06)}
.lg-empty{margin:0;color:var(--muted);font-size:.92rem}
.lg-older{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
.lg-older-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px;border-radius:11px;border:1px solid var(--line);background:var(--panel2)}
.lg-next-wide{grid-column:span 4}
.lg-mt12{margin-top:12px}
.lg-newer{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;padding:10px 14px;border-radius:12px;border:1px solid var(--line);background:var(--panel);font-size:.92rem;color:var(--muted)}
.lg-newer-link{display:inline-flex;align-items:center;min-height:44px;padding:0 10px;border-radius:8px;border:1px solid var(--line);background:var(--panel2);color:var(--amber);font-weight:600;touch-action:pan-y}
.lg-newer-link:hover{border-color:#3a5580;text-decoration:none}
.lg-foot{margin:4px 0 0;text-align:center;color:var(--muted);font-size:.82rem}
`.trim();

export const LOUNGE_JS = `(function(){
  'use strict';
  var dataEl = document.getElementById('lounge-data');
  if (!dataEl) return;
  var state;
  try { state = JSON.parse(dataEl.textContent || '{}'); } catch { return; }
  var chapters = Array.isArray(state.chapters) ? state.chapters : [];
  if (!chapters.length) return;
  var allowLinks = !state.isStation;
${CLIENT_LINKIFY_JS}

  var WAIT_KEY = 'muster_lounge_wait';
  var POS_KEY = 'muster_lounge_pos_' + (state.day || 'latest');
  var SPEEDS = [1, 1.25, 1.5, 0.85];

  var audio = document.getElementById('lounge-audio');
  var barHit = document.getElementById('lounge-bar');
  var barFill = document.getElementById('lounge-bar-fill');
  var endMark = document.getElementById('lounge-end-mark');
  var timeCur = document.getElementById('lounge-time-cur');
  var timeEnd = document.getElementById('lounge-time-end');
  var timeTot = document.getElementById('lounge-time-tot');
  var btnPrev = document.getElementById('lounge-prev');
  var btnBack = document.getElementById('lounge-back');
  var btnPlay = document.getElementById('lounge-play');
  var btnSpeed = document.getElementById('lounge-speed');
  var btnNext = document.getElementById('lounge-next');
  var waitSel = document.getElementById('lounge-wait');
  var banner = document.getElementById('lounge-banner');
  var bannerMsg = document.getElementById('lounge-banner-msg');
  var bannerNext = document.getElementById('lounge-banner-next');
  var bannerStay = document.getElementById('lounge-banner-stay');
  var chipWrap = document.getElementById('lounge-chapters');
  var avatarEl = document.getElementById('lounge-avatar');
  var stepTag = document.getElementById('lounge-step-tag');
  var seatNameEl = document.getElementById('lounge-seat-name');
  var pillsEl = document.getElementById('lounge-pills');
  var textEl = document.getElementById('lounge-text');
  var asksTitle = document.getElementById('lounge-asks-title');
  var asksWrap = document.getElementById('lounge-asks');
  var asksPanel = document.getElementById('lounge-asks-panel');
  var expandedAsksSeat = null;

  var idx = 0;
  var speedIdx = 0;
  var waitMode = '5';
  var waitTimer = null;
  var waitLeft = 0;
  var pausedAtEndOfIdx = -1;
  var restoredOnce = false;
  var asksFetchSeq = 0;

  try {
    var savedWait = localStorage.getItem(WAIT_KEY);
    if (savedWait && ['0','3','5','10','manual'].indexOf(savedWait) !== -1) waitMode = savedWait;
  } catch {}
  if (waitSel) waitSel.value = waitMode;

  function fmt(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '0:00';
    var s = Math.floor(sec);
    var m = Math.floor(s / 60);
    var r = s % 60;
    return m + ':' + (r < 10 ? '0' : '') + r;
  }

  function totalDuration() {
    if (audio && Number.isFinite(audio.duration) && audio.duration > 0) return audio.duration;
    return Number.isFinite(state.audioSeconds) && state.audioSeconds > 0 ? state.audioSeconds : 0;
  }

  function clearWait() {
    if (waitTimer) { clearInterval(waitTimer); waitTimer = null; }
    if (banner) banner.hidden = true;
  }

  function savePos() {
    try {
      sessionStorage.setItem(POS_KEY, JSON.stringify({
        idx: idx,
        t: audio ? audio.currentTime : 0,
      }));
    } catch {}
  }

  function updateMediaSession() {
    if (!('mediaSession' in navigator) || !chapters[idx]) return;
    var ch = chapters[idx];
    try {
      var artwork = ch.portraitUrl ? [{ src: ch.portraitUrl, sizes: '256x256' }] : [];
      navigator.mediaSession.metadata = new MediaMetadata({
        title: ch.seat + ' (' + (idx + 1) + ' of ' + chapters.length + ')',
        artist: state.title || ('Crew report ' + (state.day || '')),
        album: 'Observation Lounge',
        artwork: artwork,
      });
      var dur = totalDuration();
      if (audio && dur > 0 && typeof navigator.mediaSession.setPositionState === 'function') {
        navigator.mediaSession.setPositionState({
          duration: dur,
          playbackRate: audio.playbackRate || 1,
          position: Math.min(dur, Math.max(0, audio.currentTime || 0)),
        });
      }
    } catch {}
  }

  function renderAsks(seat) {
    if (!asksWrap) return;
    var list = (state.asksBySeat && Array.isArray(state.asksBySeat[seat])) ? state.asksBySeat[seat] : [];
    if (asksTitle) {
      asksTitle.textContent = list.length
        ? (seat + ': ' + list.length + ' open ask' + (list.length === 1 ? '' : 's'))
        : ('Open asks for ' + seat);
    }
    asksWrap.textContent = '';
    if (!list.length) {
      var p = document.createElement('p');
      p.className = 'lg-empty';
      p.textContent = 'No open asks for ' + seat + ' right now.';
      asksWrap.appendChild(p);
      return;
    }
    var showAll = expandedAsksSeat === seat || list.length <= 3;
    var visible = showAll ? list : list.slice(0, 3);
    var ul = document.createElement('ul');
    ul.className = 'lg-ask-list';
    for (var i = 0; i < visible.length; i++) {
      var a = visible[i];
      var li = document.createElement('li');
      li.className = 'lg-ask-card';

      var top = document.createElement('div');
      top.className = 'lg-ask-top';
      var idSpan = document.createElement('span');
      idSpan.className = 'lg-ask-id';
      idSpan.textContent = a.id + ' · ' + a.ticketId;
      top.appendChild(idSpan);
      if (a.readyFor) {
        var rf = document.createElement('span');
        rf.textContent = '· ' + a.readyFor;
        top.appendChild(rf);
      }
      if (a.by && a.by !== seat) {
        var bySpan = document.createElement('span');
        bySpan.textContent = '· asked by ' + a.by;
        top.appendChild(bySpan);
      }
      li.appendChild(top);

      var what = document.createElement('p');
      what.className = 'lg-ask-what';
      appendLinkedText(what, a.what || a.title, allowLinks);
      li.appendChild(what);

      if (a.title && a.title !== a.what) {
        var ttl = document.createElement('p');
        ttl.className = 'lg-ask-title';
        ttl.textContent = a.title;
        li.appendChild(ttl);
      }

      var link = document.createElement('a');
      link.className = 'lg-ask-open';
      link.href = a.href;
      link.textContent = 'Open on board';
      li.appendChild(link);

      ul.appendChild(li);
    }
    asksWrap.appendChild(ul);
    if (!showAll) {
      var rem = list.length - visible.length;
      var more = document.createElement('button');
      more.type = 'button';
      more.className = 'lg-btn lg-more-btn';
      more.textContent = rem + ' more';
      more.addEventListener('click', function(){
        expandedAsksSeat = seat;
        renderAsks(seat);
      });
      asksWrap.appendChild(more);
    }
  }

  function renderChapter() {
    var ch = chapters[idx];
    if (!ch) return;
    var isSeat = ch.isSeat !== false;
    if (avatarEl) {
      avatarEl.hidden = !isSeat;
      avatarEl.textContent = '';
      if (isSeat) {
        if (ch.portraitUrl) {
          var img = document.createElement('img');
          img.src = ch.portraitUrl;
          img.alt = ch.seat;
          avatarEl.appendChild(img);
        } else {
          avatarEl.textContent = ch.monogram || '?';
        }
      }
    }
    if (stepTag) stepTag.textContent = (isSeat ? 'Speaker ' : 'Section ') + (idx + 1) + ' of ' + chapters.length;
    if (seatNameEl) seatNameEl.textContent = isSeat ? ch.seat : (ch.heading || ch.seat);
    if (pillsEl) {
      pillsEl.textContent = '';
      if (isSeat && ch.deck) {
        var d = document.createElement('span');
        d.className = 'lg-pill';
        d.textContent = ch.deck;
        pillsEl.appendChild(d);
      }
      if (isSeat && ch.pronouns) {
        var pr = document.createElement('span');
        pr.className = 'lg-pill lg-pill-pronoun';
        pr.textContent = ch.pronouns;
        pillsEl.appendChild(pr);
      }
      if (isSeat && ch.role) {
        var rl = document.createElement('span');
        rl.className = 'lg-pill';
        rl.textContent = ch.role;
        pillsEl.appendChild(rl);
      }
    }
    if (textEl) {
      textEl.textContent = '';
      appendLinkedText(textEl, ch.text || '', allowLinks);
    }
    if (chipWrap) {
      var btns = chipWrap.querySelectorAll('.lg-chip');
      for (var i = 0; i < btns.length; i++) {
        btns[i].setAttribute('aria-current', i === idx ? 'true' : 'false');
      }
    }
    if (btnPrev) btnPrev.disabled = idx <= 0;
    if (btnNext) btnNext.disabled = idx >= chapters.length - 1;
    if (asksPanel) asksPanel.hidden = !isSeat;
    if (isSeat) renderAsks(ch.seat);
    updateBar();
    updateMediaSession();
  }

  function refreshAsks() {
    var seq = ++asksFetchSeq;
    fetch('/api/lounge/asks', { cache: 'no-store' })
      .then(function(r){ return r.ok ? r.json() : null; })
      .then(function(data){
        if (seq !== asksFetchSeq || !data || !data.ok || !data.asksBySeat) return;
        state.asksBySeat = data.asksBySeat;
        var ch = chapters[idx];
        if (ch) renderAsks(ch.seat);
      })
      .catch(function(){});
  }

  function updateBar() {
    var dur = totalDuration();
    var ch = chapters[idx];
    var cur = audio ? (audio.currentTime || 0) : 0;
    if (barFill) {
      var pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
      barFill.style.width = pct.toFixed(2) + '%';
    }
    if (endMark) {
      if (state.hasMeasuredTiming && dur > 0 && ch && Number.isFinite(ch.end)) {
        var endPct = Math.min(100, Math.max(0, (ch.end / dur) * 100));
        endMark.style.left = endPct.toFixed(2) + '%';
        endMark.hidden = false;
      } else {
        endMark.hidden = true;
      }
    }
    if (timeCur) timeCur.textContent = fmt(cur);
    if (timeEnd) {
      timeEnd.textContent = (state.hasMeasuredTiming && ch && Number.isFinite(ch.end))
        ? ('Speaker ends ' + fmt(ch.end))
        : '';
    }
    if (timeTot) timeTot.textContent = dur > 0 ? fmt(dur) : '';
  }

  function syncPlayLabel() {
    if (!btnPlay || !audio) return;
    btnPlay.textContent = audio.paused ? 'Play' : 'Pause';
    btnPlay.setAttribute('aria-pressed', audio.paused ? 'false' : 'true');
  }

  function selectChapter(nextIdx, autoPlay) {
    if (nextIdx < 0 || nextIdx >= chapters.length) return;
    clearWait();
    pausedAtEndOfIdx = -1;
    idx = nextIdx;
    var ch = chapters[idx];
    if (audio && state.hasMeasuredTiming && ch && Number.isFinite(ch.start)) {
      try { audio.currentTime = ch.start; } catch {}
    }
    renderChapter();
    refreshAsks();
    savePos();
    if (audio && autoPlay) {
      var p = audio.play();
      if (p && typeof p.catch === 'function') p.catch(function(){});
    }
  }

  function chapterForTime(cur) {
    if (!state.hasMeasuredTiming) return -1;
    for (var i = 0; i < chapters.length; i++) {
      var c = chapters[i];
      if (!Number.isFinite(c.start) || !Number.isFinite(c.end)) continue;
      if (cur >= c.start && (cur < c.end || i === chapters.length - 1)) return i;
    }
    if (chapters.length && Number.isFinite(chapters[0].start) && cur < chapters[0].start) return 0;
    return -1;
  }

  function syncByTime(cur) {
    var target = chapterForTime(cur);
    if (target >= 0 && target !== idx) {
      idx = target;
      renderChapter();
      refreshAsks();
    }
  }

  function startAutoWait(finishedIdx) {
    if (!state.hasMeasuredTiming) return;
    if (finishedIdx >= chapters.length - 1) return;
    var nextCh = chapters[finishedIdx + 1];
    pausedAtEndOfIdx = finishedIdx;
    if (waitMode === '0') return;
    if (audio && !audio.paused) audio.pause();
    clearWait();
    if (!banner || !bannerMsg) return;
    if (waitMode === 'manual') {
      bannerMsg.textContent = 'End of ' + chapters[finishedIdx].seat + ': tap Next for ' + nextCh.seat + '.';
      banner.hidden = false;
      return;
    }
    waitLeft = parseInt(waitMode, 10) || 5;
    bannerMsg.textContent = 'Next: ' + nextCh.seat + ' in ' + waitLeft + 's…';
    banner.hidden = false;
    waitTimer = setInterval(function(){
      waitLeft -= 1;
      if (waitLeft <= 0) {
        clearWait();
        selectChapter(finishedIdx + 1, true);
      } else {
        bannerMsg.textContent = 'Next: ' + nextCh.seat + ' in ' + waitLeft + 's…';
      }
    }, 1000);
  }

  if (chipWrap) {
    chipWrap.addEventListener('click', function(ev) {
      var btn = ev.target && ev.target.closest ? ev.target.closest('.lg-chip') : null;
      if (!btn) return;
      var i = parseInt(btn.getAttribute('data-idx') || '', 10);
      if (Number.isInteger(i)) selectChapter(i, Boolean(audio && !audio.paused));
    });
  }
  if (btnPrev) btnPrev.addEventListener('click', function(){ selectChapter(idx - 1, Boolean(audio && !audio.paused)); });
  if (btnNext) btnNext.addEventListener('click', function(){ selectChapter(idx + 1, Boolean(audio && !audio.paused)); });
  if (btnBack && audio) {
    btnBack.addEventListener('click', function(){
      clearWait();
      pausedAtEndOfIdx = -1;
      audio.currentTime = Math.max(0, (audio.currentTime || 0) - 15);
      syncByTime(audio.currentTime || 0);
      updateBar();
      updateMediaSession();
      savePos();
    });
  }
  if (btnPlay && audio) {
    btnPlay.addEventListener('click', function(){
      clearWait();
      if (audio.paused) {
        var p = audio.play();
        if (p && typeof p.catch === 'function') p.catch(function(){});
      } else {
        audio.pause();
      }
    });
  }
  if (btnSpeed && audio) {
    btnSpeed.addEventListener('click', function(){
      speedIdx = (speedIdx + 1) % SPEEDS.length;
      audio.playbackRate = SPEEDS[speedIdx];
      btnSpeed.textContent = SPEEDS[speedIdx].toFixed(2).replace(/\\.00$/, '.0') + 'x';
      updateMediaSession();
    });
  }
  if (waitSel) {
    waitSel.addEventListener('change', function(){
      waitMode = waitSel.value;
      try { localStorage.setItem(WAIT_KEY, waitMode); } catch {}
    });
  }
  if (bannerNext) bannerNext.addEventListener('click', function(){ selectChapter(idx + 1, true); });
  if (bannerStay) bannerStay.addEventListener('click', function(){ clearWait(); });

  if (barHit && audio) {
    barHit.addEventListener('click', function(ev) {
      var dur = totalDuration();
      if (dur <= 0) return;
      var rect = barHit.getBoundingClientRect();
      if (!rect.width) return;
      var ratio = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
      clearWait();
      pausedAtEndOfIdx = -1;
      audio.currentTime = ratio * dur;
      syncByTime(audio.currentTime || 0);
      updateBar();
      updateMediaSession();
      savePos();
    });
  }

  function restoreSavedPosition() {
    if (restoredOnce || !audio) return;
    restoredOnce = true;
    try {
      var saved = JSON.parse(sessionStorage.getItem(POS_KEY) || 'null');
      if (saved && Number.isFinite(saved.t) && saved.t > 0 && saved.t < totalDuration()) {
        audio.currentTime = saved.t;
        if (state.hasMeasuredTiming) {
          syncByTime(saved.t);
        } else if (Number.isInteger(saved.idx) && saved.idx >= 0 && saved.idx < chapters.length) {
          idx = saved.idx;
          renderChapter();
        }
      }
    } catch {}
    updateBar();
    updateMediaSession();
  }

  function handleExternalSeek(newTime) {
    if (!audio) return;
    clearWait();
    pausedAtEndOfIdx = -1;
    var dur = totalDuration();
    var clamped = Math.max(0, dur > 0 ? Math.min(dur, newTime) : newTime);
    try { audio.currentTime = clamped; } catch {}
    syncByTime(clamped);
    updateBar();
    updateMediaSession();
    savePos();
  }

  if (audio) {
    audio.addEventListener('play', function(){ syncPlayLabel(); updateMediaSession(); });
    audio.addEventListener('pause', function(){ syncPlayLabel(); savePos(); });
    audio.addEventListener('loadedmetadata', restoreSavedPosition);
    audio.addEventListener('seeked', function(){
      syncByTime(audio.currentTime || 0);
      updateBar();
      updateMediaSession();
      savePos();
    });
    audio.addEventListener('timeupdate', function(){
      if (audio.paused || audio.seeking) return;
      var cur = audio.currentTime || 0;
      var ch = chapters[idx];
      if (state.hasMeasuredTiming && !document.hidden && ch && Number.isFinite(ch.end) && idx < chapters.length - 1 && cur >= ch.end - 0.08 && pausedAtEndOfIdx !== idx) {
        startAutoWait(idx);
      } else if (state.hasMeasuredTiming) {
        syncByTime(cur);
      }
      updateBar();
      updateMediaSession();
      savePos();
    });
    if ('mediaSession' in navigator) {
      try {
        navigator.mediaSession.setActionHandler('play', function(){ audio.play().catch(function(){}); });
        navigator.mediaSession.setActionHandler('pause', function(){ audio.pause(); });
        navigator.mediaSession.setActionHandler('previoustrack', function(){ selectChapter(idx - 1, !audio.paused); });
        navigator.mediaSession.setActionHandler('nexttrack', function(){ selectChapter(idx + 1, !audio.paused); });
        navigator.mediaSession.setActionHandler('seekbackward', function(d){ handleExternalSeek((audio.currentTime || 0) - ((d && d.seekOffset) || 15)); });
        navigator.mediaSession.setActionHandler('seekforward', function(d){ handleExternalSeek((audio.currentTime || 0) + ((d && d.seekOffset) || 15)); });
        navigator.mediaSession.setActionHandler('seekto', function(d){ if (d && Number.isFinite(d.seekTime)) handleExternalSeek(d.seekTime); });
      } catch {}
    }
  }

  document.addEventListener('visibilitychange', function(){
    if (document.hidden) {
      if (waitTimer && state.hasMeasuredTiming && idx < chapters.length - 1) {
        clearWait();
        selectChapter(idx + 1, true);
      }
      return;
    }
    if (audio && state.hasMeasuredTiming) syncByTime(audio.currentTime || 0);
    updateBar();
    updateMediaSession();
    refreshAsks();
  });

  renderChapter();
  syncPlayLabel();
  if (audio && audio.readyState >= 1) restoreSavedPosition();
})();
`;

export function loungePage(view, {
  hasPortrait = () => false,
  crewProfiles = new Map(),
  readAudioChapters = () => null,
  knownSeats = null,
  asksBySeat = {},
  isStation = false,
} = {}) {
  const allDays = [view?.current, ...(view?.older || [])].filter(Boolean);
  let entry = view?.current || null;
  let newerTextDays = [];
  if (!view?.requestedDay && allDays.length) {
    const audioIdx = allDays.findIndex((d) => !d.broken && !d.freeOnly && d.hasAudio);
    if (audioIdx > 0) {
      entry = allDays[audioIdx];
      newerTextDays = allDays.slice(0, audioIdx).filter((d) => !d.broken && !d.freeOnly).reverse();
    } else if (audioIdx === 0) {
      entry = allDays[0];
    }
  }
  const classicHref = view?.requestedDay ? `/reports/${enc(view.requestedDay)}` : '/reports';
  const header = `<header class="lg-panel lg-top">
<a class="lg-link" href="/">&#8592; Board</a>
<div class="lg-title">Observation Lounge</div>
<a class="lg-link" href="${esc(classicHref)}">Classic view</a>
<a class="lg-link" href="/crew">Crew</a>
</header>`;

  if (!entry || entry.broken || entry.freeOnly) {
    const msg = !entry
      ? 'No reviewed daily reports have been published yet.'
      : entry.freeOnly
        ? 'This day only has free-time audio; open the classic view to listen.'
        : "This report can't be shown.";
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Observation Lounge · muster</title><link rel="stylesheet" href="/lounge.css"></head>
<body><main class="lg-shell">${header}<section class="lg-panel"><h1 class="lg-h1">Observation Lounge</h1><p class="lg-sub">${esc(msg)}</p><p class="lg-mt12"><a class="lg-link" href="${esc(classicHref)}">Open classic view</a></p></section><p class="lg-foot">Behind board sign-in</p></main></body></html>`;
  }

  const externalChapters = entry.hasAudio && entry.audioSha256 ? readAudioChapters(entry.audioSha256) : null;
  const { chapters, hasMeasuredTiming } = buildLoungeChapters(entry, { hasPortrait, crewProfiles, externalChapters, knownSeats });
  const dateLabel = fmtShortDate(entry.day);
  const heading = entry.title ? `${entry.title} · ${dateLabel}` : `Crew report · ${dateLabel}`;

  const newerHtml = newerTextDays.length
    ? `<nav class="lg-newer" aria-label="Newer text-only reports"><span>Newer, to read:</span>${newerTextDays.map((d) =>
        `<a class="lg-newer-link" href="/reports/${enc(d.day)}?view=lounge">${esc(fmtShortDate(d.day))}</a>`,
      ).join('')}</nav>`
    : '';

  const first = chapters[0] || null;
  const chipsHtml = chapters.map((ch, i) =>
    `<button type="button" class="lg-chip" data-idx="${i}" aria-current="${i === 0 ? 'true' : 'false'}">${i + 1}. ${esc(ch.isSeat ? ch.seat : ch.heading)}</button>`,
  ).join('');

  const waitControlsHtml = hasMeasuredTiming
    ? `<div class="lg-wait-row">
  <label for="lounge-wait" class="lg-wait-label">Pause between speakers</label>
  <select id="lounge-wait" class="lg-select">
    <option value="0">0s (straight through)</option>
    <option value="3">3s pause</option>
    <option value="5" selected>5s pause</option>
    <option value="10">10s pause</option>
    <option value="manual">Manual (wait for me)</option>
  </select>
</div>
<div id="lounge-banner" class="lg-banner" hidden>
  <span id="lounge-banner-msg"></span>
  <div class="lg-banner-actions">
    <button type="button" id="lounge-banner-next" class="lg-btn lg-btn-pri">Next now</button>
    <button type="button" id="lounge-banner-stay" class="lg-btn">Stay here</button>
  </div>
</div>`
    : `<p class="lg-sub">Speaker times aren't measured for this recording yet; tap a speaker below to read along.</p>`;

  const audioControlsHtml = entry.hasAudio
    ? `<audio id="lounge-audio" preload="metadata" playsinline src="/reports/${enc(entry.day)}/audio"></audio>
<div class="lg-scrub-wrap">
  <div id="lounge-bar" class="lg-bar-hit" role="group" aria-label="Playback position">
    <div class="lg-bar-track">
      <div id="lounge-bar-fill" class="lg-bar-fill"></div>
      <div id="lounge-end-mark" class="lg-end-mark" title="End of current speaker" hidden></div>
    </div>
  </div>
  <div class="lg-times">
    <span id="lounge-time-cur">0:00</span>
    <span id="lounge-time-end" class="lg-end-label"></span>
    <span id="lounge-time-tot">${esc(fmtClock(entry.audioSeconds))}</span>
  </div>
</div>
<div class="lg-controls">
  <button type="button" id="lounge-prev" class="lg-btn">Prev</button>
  <button type="button" id="lounge-back" class="lg-btn">-15s</button>
  <button type="button" id="lounge-play" class="lg-btn lg-btn-pri" aria-pressed="false">Play</button>
  <button type="button" id="lounge-speed" class="lg-btn">1.0x</button>
  <button type="button" id="lounge-next" class="lg-btn">Next</button>
</div>
${waitControlsHtml}`
    : `<div class="lg-notice">No recording yet. Step through speakers below.</div>
<div class="lg-controls">
  <button type="button" id="lounge-prev" class="lg-btn">Prev</button>
  <button type="button" id="lounge-next" class="lg-btn lg-btn-pri lg-next-wide">Next speaker</button>
</div>`;

  const otherDays = allDays.filter((d) => d.day !== entry.day);
  const olderHtml = otherDays.length
    ? `<section class="lg-panel"><h2 class="lg-aside-title">Other days</h2><ul class="lg-older">${otherDays.slice(0, 6).map((d) =>
        `<li class="lg-older-row"><div><b>${esc(fmtLongDate(d.day))}</b><div class="lg-sub">${d.hasAudio ? 'Recorded audio' : 'No recording yet'}</div></div><a class="lg-link" href="/reports/${enc(d.day)}?view=lounge">Open</a></li>`,
      ).join('')}</ul></section>`
    : '';

  const payload = {
    day: entry.day,
    title: entry.title || '',
    hasAudio: Boolean(entry.hasAudio),
    audioSeconds: entry.audioSeconds || 0,
    hasMeasuredTiming,
    isStation: Boolean(isStation),
    chapters,
    asksBySeat,
  };

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(heading)} · Observation Lounge</title>
<link rel="stylesheet" href="/lounge.css">
</head><body>
<main class="lg-shell">
${header}
${newerHtml}
<section class="lg-panel lg-player">
  <div class="lg-head-meta">
    <h1 class="lg-h1">${esc(heading)}</h1>
    <span class="lg-sub">Checked by ${esc(entry.checkedBy)}</span>
  </div>
  ${audioControlsHtml}
  <div id="lounge-chapters" class="lg-chapters" aria-label="Speakers">${chipsHtml}</div>
</section>
<div class="lg-grid">
  <section class="lg-panel">
    <div class="lg-speaker">
      <div id="lounge-avatar" class="lg-avatar"${first && !first.isSeat ? ' hidden' : ''}>${first?.portraitUrl ? `<img src="${esc(first.portraitUrl)}" alt="${esc(first.seat)}">` : esc(first?.monogram || '?')}</div>
      <div class="lg-speaker-meta">
        <span id="lounge-step-tag" class="lg-step-tag">${first ? `${first.isSeat ? 'Speaker' : 'Section'} 1 of ${chapters.length}` : ''}</span>
        <h2 id="lounge-seat-name" class="lg-seat-name">${esc(first ? (first.isSeat ? first.seat : first.heading) : '')}</h2>
        <div id="lounge-pills" class="lg-pills"></div>
      </div>
    </div>
    <p id="lounge-text" class="lg-text">${linkifyPlainText(first?.text || '', { links: !isStation })}</p>
  </section>
  <aside id="lounge-asks-panel" class="lg-panel" aria-label="Open asks for speaker"${first && !first.isSeat ? ' hidden' : ''}>
    <h2 id="lounge-asks-title" class="lg-aside-title">Open asks</h2>
    <div id="lounge-asks"><p class="lg-empty">Loading…</p></div>
  </aside>
</div>
${olderHtml}
<p class="lg-foot">Behind board sign-in</p>
</main>
<script type="application/json" id="lounge-data">${safeJsonScript(payload)}</script>
<script src="/lounge.js"></script>
</body></html>`;
}
