/* reports.mjs: ticket-backed daily reports page (/reports, /reports/:day, /reports/:day/audio).
 *
 * Security & publication rules:
 * - No new upload route or token. Reports live as immutable attachments on peer-reviewed tickets
 *   labelled `crew-report` (configurable via cfg.report_label).
 * - Only tickets with the label, `check.kind === 'review'`, `state === 'checked_done'`,
 *   `closedHow === 'peer'`, `!closedSelf`, and a non-worker reviewer pass qualify.
 * - The passing check result must carry exactly one line of its own:
 *     crew-report-json: <64-hex sha256>
 *   matching an attached file on the same ticket. No such line, two lines, or a hash not attached
 *   to that ticket -> not shown.
 * - JSON size is checked against the recorded size (and blob size) BEFORE reading (max 64 KB).
 * - Only the winning passed JSON for each real calendar day (latest passing check wins) is shown;
 *   audio is served only if `audio.sha256` matches an `audio/mpeg` attachment on the same ticket.
 * - `sources` and all unknown keys are stripped server-side and never sent to the browser.
 * - Every rendered string is HTML-escaped plain text; only the single hash-pinned sign-out check script
 *   (`script-src 'sha256-<hash>'; connect-src 'self'`, no `'self'`, no `'unsafe-inline'`, no `'unsafe-hashes'`),
 *   zero `/api/` URLs, and zero file hashes in the rendered HTML.
 * - Public muster stays generic: zero private names, portraits, or house style in code
 *   (optional theme_dir stylesheet, backdrop, and seat portraits load from /theme/*).
 *
 * Episodes (/reports/log/:ticket, /reports/log/:ticket/audio): single stories beside the daily reports.
 * - The same gate, on tickets labelled `crew-log` (cfg.episode_label); the pass carries one line of its own:
 *     crew-log-json: <64-hex sha256>
 * - The JSON is { kind: "episode", day, title, lines: [{ seat, text }], audio: { seconds, sha256 } }. An episode
 *   is something to hear: one whose sound isn't attached to its own ticket isn't listed.
 * - A corrected episode is a new ticket with the same day and title; the latest pass wins.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const REPORT_LABEL = 'crew-report';
export const FREE_TIME_AUDIO_LABEL = 'free-time-audio';
export const EPISODE_LABEL = 'crew-log';
export const MAX_REPORT_JSON_BYTES = 64 * 1024;
export const MAX_SHORT_WORDS = 100;
export const OLDER_REPORTS_LIMIT = 5;
export const EPISODES_LIMIT = 3;
import { linkifyPlainText } from './links.mjs';

/* Single hash-pinned inline script so /reports pages empty themselves on sign-out and handle the
 * signed-in human's reply boxes without widening script-src to 'self' (which would allow attached
 * files served from this origin if ever treated as scripts). Only this exact text may run. */
export const REPORTS_SIGNOUT_SCRIPT = "(function(){var d=false;function cd(){try{if(typeof localStorage==='undefined')return;var k=[];for(var i=0;i<localStorage.length;i++){var n=localStorage.key(i);if(n&&n.indexOf('muster:report-reply:')===0)k.push(n)}for(var j=0;j<k.length;j++)localStorage.removeItem(k[j])}catch(_){}}function o(){if(d)return;d=true;document.querySelectorAll('audio,video').forEach(function(m){try{m.pause();m.removeAttribute('src')}catch(_){}});document.body.textContent='';location.replace('/')}function c(){if(d)return;fetch('/reports?signed-in',{cache:'no-store',credentials:'same-origin'}).then(function(r){if(r.status===401)o()}).catch(function(){})}try{var b=new BroadcastChannel('muster-session');b.onmessage=function(e){if(e&&e.data&&e.data.type==='signed_out'){if(e.data.byPerson===true)cd();c()}}}catch(_){}document.addEventListener('visibilitychange',function(){if(!document.hidden)c()});window.addEventListener('focus',c);window.addEventListener('pageshow',function(e){if(e&&e.persisted)c()});function mkId(){return 'r'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,10)}function initReplies(){if(typeof document==='undefined'||typeof document.querySelectorAll!=='function')return;var forms=document.querySelectorAll('[data-reply-form]');if(!forms||!forms.length)return;forms.forEach(function(form){var tid=form.getAttribute('data-reply-form');var ta=form.querySelector('textarea');var btn=form.querySelector('button[type=submit]');var st=form.querySelector('.reply-status');var box=form.closest('[data-reply-ticket]');var list=box?box.querySelector('[data-reply-list]'):null;if(!tid||!ta||!btn)return;var key='muster:report-reply:'+tid;var cid='';var sentText='';try{var saved=typeof localStorage!=='undefined'?localStorage.getItem(key):null;if(saved){var p=JSON.parse(saved);if(p&&typeof p.text==='string'){ta.value=p.text;cid=typeof p.clientId==='string'?p.clientId:'';sentText=typeof p.sentText==='string'?p.sentText:''}}}catch(_){}function saveDraft(){try{if(typeof localStorage==='undefined')return;if(!ta.value){localStorage.removeItem(key);cid='';sentText='';return}var cur=String(ta.value||'').trim();if(sentText&&cur!==sentText){cid=mkId();sentText=''}if(!cid)cid=mkId();localStorage.setItem(key,JSON.stringify({text:ta.value,clientId:cid,sentText:sentText}))}catch(_){}}function draw(items){if(!list||!Array.isArray(items))return;list.textContent='';for(var i=0;i<items.length;i++){var it=items[i];var li=document.createElement('li');li.className='reply-item'+(it.role==='human'?' reply-human':'');var who=document.createElement('span');who.className='reply-by';who.textContent=(it.by||'')+'. ';var body=document.createElement('span');body.className='reply-text';body.textContent=it.text||'';li.appendChild(who);li.appendChild(body);list.appendChild(li)}list.hidden=items.length===0}ta.addEventListener('input',saveDraft);form.addEventListener('submit',function(ev){ev.preventDefault();if(form.getAttribute('data-sending')==='1')return;var txt=String(ta.value||'').trim();if(!txt)return;if(sentText&&txt!==sentText){cid=mkId();sentText=''}if(!cid)cid=mkId();var sendId=cid;sentText=txt;saveDraft();form.setAttribute('data-sending','1');btn.disabled=true;if(st)st.textContent='Sending...';var ctrl=typeof AbortController!=='undefined'?new AbortController():null;var tmr=ctrl?setTimeout(function(){try{ctrl.abort()}catch(_){}},20000):null;var opts={method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({text:txt,clientId:sendId})};if(ctrl)opts.signal=ctrl.signal;fetch('/reports/reply/'+encodeURIComponent(tid),opts).then(function(r){if(tmr)clearTimeout(tmr);if(r.status===401){o();return null}return r.json().then(function(j){return{ok:r.ok,j:j}})}).then(function(res){form.removeAttribute('data-sending');btn.disabled=false;if(!res)return;if(res.ok&&res.j&&res.j.ok){if(res.j.replies)draw(res.j.replies);var nowTxt=String(ta.value||'').trim();if(nowTxt===txt){ta.value='';cid='';sentText='';try{if(typeof localStorage!=='undefined')localStorage.removeItem(key)}catch(_){}if(st)st.textContent='Sent'}else{cid=mkId();sentText='';saveDraft();if(st)st.textContent='Sent. What you typed since is still here.'}}else{if(st)st.textContent=(res.j&&res.j.message)?res.j.message:'Could not send yet. Your words are still in the box.'}}).catch(function(){if(tmr)clearTimeout(tmr);form.removeAttribute('data-sending');btn.disabled=false;if(st)st.textContent='Could not send yet. Your words are still in the box.'})})})}initReplies()})();";
const REPORTS_SCRIPT_HASH = createHash('sha256').update(REPORTS_SIGNOUT_SCRIPT, 'utf8').digest('base64');
export const REPORTS_CSP = `default-src 'none'; img-src 'self'; media-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'sha256-${REPORTS_SCRIPT_HASH}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'`;

const SHA_RE = /^[0-9a-f]{64}$/i;
const PASS_HASH_LINE_RE = /^[ \t]*crew-report-json:[ \t]*([0-9a-f]{64})[ \t]*$/i;
const PASS_EPISODE_LINE_RE = /^[ \t]*crew-log-json:[ \t]*([0-9a-f]{64})[ \t]*$/i;
const PASS_FREE_DAY_LINE_RE = /^[ \t]*free-time-day:[ \t]*(\d{4}-\d{2}-\d{2})[ \t]*$/i;
const PASS_FREE_AUDIO_LINE_RE = /^[ \t]*free-time-audio:[ \t]*([0-9a-f]{64})[ \t]*$/i;
const PASS_FREE_SECONDS_LINE_RE = /^[ \t]*free-time-seconds:[ \t]*(\d+(?:\.\d+)?)[ \t]*$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TICKET_REF_RE = /^[TE]\d+$/;
const SEAT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const REPORTS_CFG_KEYS = new Set(['project', 'reviewers']);
const CTRL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export function parseReportsConfig(cfg = {}) {
  if (cfg && typeof cfg === 'object') {
    const keep = new Set(['reports', 'report_label', 'free_time_audio_label', 'episode_label']);
    const near = Object.keys(cfg).find((k) => !keep.has(k) && /^(?:crew[_-]?)?reports?(?:[_-]?(?:project|reviewers?))?$/i.test(k));
    if (near) {
      throw new Error(`reports: config has "${near}", which the board would ignore; use "reports": { "project": "...", "reviewers": ["..."] }`);
    }
  }
  const raw = cfg && typeof cfg === 'object' ? cfg.reports : undefined;
  if (raw === undefined || raw === null) return { project: null, reviewers: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('reports: must be an object { project?, reviewers? }');
  }
  for (const k of Object.keys(raw)) {
    if (!REPORTS_CFG_KEYS.has(k)) throw new Error(`reports: unknown setting "${k}" (allowed: project, reviewers)`);
  }
  let project = null;
  if (raw.project !== undefined && raw.project !== null) {
    if (typeof raw.project !== 'string' || !raw.project.trim() || raw.project.trim().length > 60 || CTRL_RE.test(raw.project)) {
      throw new Error('reports.project: must be a single-line project name (1 to 60 characters)');
    }
    project = raw.project.trim();
  }
  let reviewers = null;
  if (raw.reviewers !== undefined && raw.reviewers !== null) {
    if (!Array.isArray(raw.reviewers) || raw.reviewers.length === 0 || raw.reviewers.length > 50
      || !raw.reviewers.every((x) => typeof x === 'string' && SEAT_NAME_RE.test(x))) {
      throw new Error('reports.reviewers: must be a non-empty list of valid seat names');
    }
    reviewers = [...new Set(raw.reviewers)];
  }
  return { project, reviewers };
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const enc = (s) => encodeURIComponent(String(s ?? ''));

export function isRealCalendarDate(raw) {
  if (typeof raw !== 'string') return false;
  const m = DATE_RE.exec(raw);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function onlySha(evidence, re) {
  if (typeof evidence !== 'string' || !evidence) return null;
  const found = [];
  for (const line of evidence.split(/\r?\n/)) {
    const m = re.exec(line);
    if (m) found.push(m[1].toLowerCase());
  }
  return found.length === 1 ? found[0] : null;
}

export const extractReportJsonSha = (evidence) => onlySha(evidence, PASS_HASH_LINE_RE);
export const extractEpisodeJsonSha = (evidence) => onlySha(evidence, PASS_EPISODE_LINE_RE);

export function extractFreeTimeAudioRef(evidence) {
  if (typeof evidence !== 'string' || !evidence) return null;
  const days = [];
  const shas = [];
  const secs = [];
  for (const line of evidence.split(/\r?\n/)) {
    const dm = PASS_FREE_DAY_LINE_RE.exec(line);
    if (dm) days.push(dm[1]);
    const am = PASS_FREE_AUDIO_LINE_RE.exec(line);
    if (am) shas.push(am[1].toLowerCase());
    const sm = PASS_FREE_SECONDS_LINE_RE.exec(line);
    if (sm) secs.push(Number(sm[1]));
  }
  if (days.length !== 1 || shas.length !== 1) return null;
  if (!isRealCalendarDate(days[0])) return null;
  let seconds = null;
  if (secs.length === 1 && Number.isFinite(secs[0]) && secs[0] >= 0 && secs[0] <= 86400) {
    seconds = secs[0];
  }
  return { day: days[0], audioSha: shas[0], seconds };
}

function cleanEntryList(raw, { withTickets = false } = {}) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    if (typeof item.seat !== 'string' || !item.seat.trim() || item.seat.length > 100) return null;
    if (typeof item.text !== 'string' || item.text.length > 16000) return null;
    const clean = { seat: item.seat.trim(), text: item.text.trim() };
    if (withTickets && Array.isArray(item.tickets)) {
      const tks = [];
      for (const tk of item.tickets) {
        if (typeof tk === 'string' && TICKET_REF_RE.test(tk.trim()) && tks.length < 24) {
          tks.push(tk.trim());
        }
      }
      if (tks.length) clean.tickets = tks;
    }
    out.push(clean);
  }
  return out;
}

function parseShort(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.text !== 'string') return null;
  const text = raw.text.trim();
  if (!text) return null;
  const words = text.split(/\s+/).length;
  if (words > MAX_SHORT_WORDS) return null;
  return text;
}

export function parseReportJson(buf) {
  let raw;
  try {
    raw = JSON.parse(Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf));
  } catch {
    return { ok: false, day: null, reason: 'invalid_json' };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, day: null, reason: 'invalid_json' };
  }
  if (!isRealCalendarDate(raw.day)) {
    return { ok: false, day: null, reason: 'invalid_day' };
  }
  const day = raw.day;
  let title = '';
  if (raw.title !== undefined && raw.title !== null) {
    if (typeof raw.title !== 'string') return { ok: false, day, reason: 'invalid_title' };
    title = raw.title.trim().slice(0, 200);
  }
  const short = parseShort(raw.short);
  const report = cleanEntryList(raw.report);
  if (!report) return { ok: false, day, reason: 'invalid_report' };

  const free = raw.free === undefined || raw.free === null ? [] : cleanEntryList(raw.free);
  if (!free) return { ok: false, day, reason: 'invalid_free' };

  const work = raw.work === undefined || raw.work === null ? [] : cleanEntryList(raw.work, { withTickets: true });
  if (!work) return { ok: false, day, reason: 'invalid_work' };

  let audio = null;
  if (raw.audio !== undefined && raw.audio !== null) {
    if (typeof raw.audio !== 'object' || Array.isArray(raw.audio)) {
      return { ok: false, day, reason: 'invalid_audio' };
    }
    if (typeof raw.audio.seconds !== 'number' || !Number.isFinite(raw.audio.seconds) || raw.audio.seconds < 0) {
      return { ok: false, day, reason: 'invalid_audio_seconds' };
    }
    if (typeof raw.audio.sha256 !== 'string' || !SHA_RE.test(raw.audio.sha256.trim())) {
      return { ok: false, day, reason: 'invalid_audio_sha' };
    }
    let chapters = null;
    if (raw.audio.chapters !== undefined && raw.audio.chapters !== null) {
      if (!Array.isArray(raw.audio.chapters) || raw.audio.chapters.length > 200) {
        return { ok: false, day, reason: 'invalid_audio_chapters' };
      }
      chapters = [];
      for (const ch of raw.audio.chapters) {
        if (!ch || typeof ch !== 'object' || Array.isArray(ch)) {
          return { ok: false, day, reason: 'invalid_audio_chapters' };
        }
        if (typeof ch.seat !== 'string' || !ch.seat.trim() || ch.seat.length > 100) {
          return { ok: false, day, reason: 'invalid_audio_chapters' };
        }
        if (typeof ch.start !== 'number' || !Number.isFinite(ch.start) || ch.start < 0) {
          return { ok: false, day, reason: 'invalid_audio_chapters' };
        }
        if (typeof ch.end !== 'number' || !Number.isFinite(ch.end) || ch.end < ch.start || ch.end > raw.audio.seconds + 5) {
          return { ok: false, day, reason: 'invalid_audio_chapters' };
        }
        chapters.push({ seat: ch.seat.trim(), start: ch.start, end: ch.end });
      }
    }
    audio = {
      seconds: raw.audio.seconds,
      sha256: raw.audio.sha256.trim().toLowerCase(),
      ...(chapters ? { chapters } : {}),
    };
  }
  return { ok: true, day, title, short, report, free, work, audio };
}

function estimateTextReadSeconds(text) {
  const t = String(text || '').trim();
  if (!t) return 0;
  const words = t.split(/\s+/).length;
  const rawSec = (words / 200) * 60;
  return Math.max(10, Math.round(rawSec / 5) * 5);
}

function estimateReadSeconds(report) {
  let words = 0;
  for (const item of report) {
    const t = String(item.text || '').trim();
    if (t) words += t.split(/\s+/).length;
  }
  if (words === 0) return 0;
  const rawSec = (words / 200) * 60;
  return Math.max(10, Math.round(rawSec / 5) * 5);
}

function ticketNum(id) {
  const m = /^T(\d+)$/.exec(String(id || ''));
  return m ? Number(m[1]) : 0;
}

function isPeerReviewedPass(t, label, { project = null, reviewers = null } = {}) {
  if (!Array.isArray(t.labels) || !t.labels.includes(label)) return false;
  if (project && t.project !== project) return false;
  if (!t.check || t.check.kind !== 'review') return false;
  if (t.state !== 'checked_done' || t.closedHow !== 'peer' || t.closedSelf) return false;
  const lc = t.lastCheck;
  if (!lc || lc.pass !== true || lc.self) return false;
  if (typeof lc.by !== 'string' || !lc.by.trim()) return false;
  if (Array.isArray(reviewers) && !reviewers.includes(lc.by)) return false;
  if (lc.by === t.worker || (Array.isArray(t.workedBy) && t.workedBy.includes(lc.by))) return false;
  return true;
}

function comparePassesDesc(a, b) {
  const dt = (Number(b.lc.at) || 0) - (Number(a.lc.at) || 0);
  if (dt !== 0) return dt;
  const dn = ticketNum(b.t.id) - ticketNum(a.t.id);
  if (dn !== 0) return dn;
  return String(b.t.id).localeCompare(String(a.t.id));
}

export function collectReports(S, blobs, { label = REPORT_LABEL, freeAudioLabel = FREE_TIME_AUDIO_LABEL, project = null, reviewers = null } = {}) {
  const scope = { project, reviewers };
  const candidates = [];
  const freeCandidates = [];
  for (const t of S.tickets.values()) {
    if (isPeerReviewedPass(t, label, scope)) {
      const lc = t.lastCheck;
      const jsonSha = extractReportJsonSha(lc.evidence);
      if (jsonSha) {
        const fileMeta = (t.files || []).find((f) => f && typeof f.sha256 === 'string' && f.sha256.toLowerCase() === jsonSha);
        if (fileMeta) candidates.push({ t, lc, jsonSha, fileMeta });
      }
    }
    if (freeAudioLabel && isPeerReviewedPass(t, freeAudioLabel, scope)) {
      const lc = t.lastCheck;
      const ref = extractFreeTimeAudioRef(lc.evidence);
      if (ref) {
        const af = (t.files || []).find(
          (f) => f && typeof f.sha256 === 'string' && f.sha256.toLowerCase() === ref.audioSha && f.type === 'audio/mpeg',
        );
        if (af) freeCandidates.push({ t, lc, ref, af });
      }
    }
  }

  candidates.sort(comparePassesDesc);
  freeCandidates.sort(comparePassesDesc);

  const byDay = new Map();
  const unplacedBroken = [];

  for (const { t, lc, jsonSha, fileMeta } of candidates) {
    // Check recorded file size BEFORE touching the blob store.
    if (!Number.isFinite(fileMeta.size) || fileMeta.size <= 0 || fileMeta.size > MAX_REPORT_JSON_BYTES) {
      unplacedBroken.push({ broken: true, day: null, checkedBy: lc.by, checkedAt: lc.at, reason: 'oversized' });
      continue;
    }
    const loc = blobs.where(jsonSha);
    if (!loc || !Number.isFinite(loc.size) || loc.size <= 0 || loc.size > MAX_REPORT_JSON_BYTES) {
      unplacedBroken.push({ broken: true, day: null, checkedBy: lc.by, checkedAt: lc.at, reason: loc ? 'oversized' : 'missing' });
      continue;
    }
    let buf;
    try {
      buf = loc.bytes !== undefined ? loc.bytes : readFileSync(loc.path);
    } catch {
      unplacedBroken.push({ broken: true, day: null, checkedBy: lc.by, checkedAt: lc.at, reason: 'unreadable' });
      continue;
    }
    if (!Buffer.isBuffer(buf) || buf.length > MAX_REPORT_JSON_BYTES) {
      unplacedBroken.push({ broken: true, day: null, checkedBy: lc.by, checkedAt: lc.at, reason: 'oversized' });
      continue;
    }

    const parsed = parseReportJson(buf);
    if (!parsed.ok) {
      if (parsed.day) {
        if (!byDay.has(parsed.day)) {
          byDay.set(parsed.day, {
            broken: true,
            freeOnly: false,
            day: parsed.day,
            checkedBy: lc.by,
            checkedAt: lc.at,
            reason: parsed.reason,
            hasAudio: false,
            audioSeconds: null,
            hasFreeAudio: false,
            freeAudioSeconds: null,
            freeAudioCheckedBy: null,
            seatCount: 0,
            readSeconds: 0,
            replacedCount: 0,
            previousCheckedBy: null,
            previousCheckedAt: null,
            _audioBlob: null,
            _freeAudioBlob: null,
          });
        }
      } else {
        unplacedBroken.push({ broken: true, day: null, checkedBy: lc.by, checkedAt: lc.at, reason: parsed.reason });
      }
      continue;
    }

    if (byDay.has(parsed.day)) {
      const winner = byDay.get(parsed.day);
      winner.replacedCount = (winner.replacedCount || 0) + 1;
      if (!winner.previousCheckedBy) {
        winner.previousCheckedBy = lc.by;
        winner.previousCheckedAt = lc.at;
      }
      continue;
    }

    let audioBlob = null;
    if (parsed.audio) {
      const af = (t.files || []).find(
        (f) => f && typeof f.sha256 === 'string' && f.sha256.toLowerCase() === parsed.audio.sha256 && f.type === 'audio/mpeg',
      );
      const aloc = af ? blobs.where(af.sha256.toLowerCase()) : null;
      if (af && aloc && Number.isFinite(aloc.size) && aloc.size > 0) {
        audioBlob = {
          type: 'audio/mpeg',
          size: aloc.size,
          ...(aloc.bytes !== undefined ? { bytes: aloc.bytes } : { file: aloc.path }),
        };
      }
    }

    byDay.set(parsed.day, {
      ticketId: t.id,
      broken: false,
      freeOnly: false,
      day: parsed.day,
      title: parsed.title,
      short: parsed.short,
      report: parsed.report,
      free: parsed.free,
      work: parsed.work,
      seatCount: parsed.report.length,
      readSeconds: parsed.short ? estimateTextReadSeconds(parsed.short) : estimateReadSeconds(parsed.report),
      hasAudio: Boolean(audioBlob),
      audioSeconds: audioBlob ? parsed.audio.seconds : null,
      audioSha256: audioBlob ? parsed.audio.sha256 : null,
      audioChapters: audioBlob && parsed.audio.chapters ? parsed.audio.chapters : null,
      hasFreeAudio: false,
      freeAudioSeconds: null,
      freeAudioCheckedBy: null,
      checkedBy: lc.by,
      checkedAt: lc.at,
      replacedCount: 0,
      previousCheckedBy: null,
      previousCheckedAt: null,
      _audioBlob: audioBlob,
      _freeAudioBlob: null,
    });
  }

  const seenFreeDays = new Set();
  for (const { t, lc, ref, af } of freeCandidates) {
    if (seenFreeDays.has(ref.day)) continue;
    const aloc = blobs.where(af.sha256.toLowerCase());
    if (!aloc || !Number.isFinite(aloc.size) || aloc.size <= 0) continue;
    const freeAudioBlob = {
      type: 'audio/mpeg',
      size: aloc.size,
      ...(aloc.bytes !== undefined ? { bytes: aloc.bytes } : { file: aloc.path }),
    };
    seenFreeDays.add(ref.day);
    const existing = byDay.get(ref.day);
    if (existing) {
      existing.hasFreeAudio = true;
      existing.freeAudioSeconds = ref.seconds;
      existing.freeAudioCheckedBy = lc.by;
      existing._freeAudioBlob = freeAudioBlob;
    } else {
      byDay.set(ref.day, {
        ticketId: t.id,
        broken: false,
        freeOnly: true,
        day: ref.day,
        title: '',
        short: null,
        report: [],
        free: [],
        work: [],
        seatCount: 0,
        readSeconds: 0,
        hasAudio: false,
        audioSeconds: null,
        hasFreeAudio: true,
        freeAudioSeconds: ref.seconds,
        freeAudioCheckedBy: lc.by,
        checkedBy: lc.by,
        checkedAt: lc.at,
        replacedCount: 0,
        previousCheckedBy: null,
        previousCheckedAt: null,
        _audioBlob: null,
        _freeAudioBlob: freeAudioBlob,
      });
    }
  }

  const days = [...byDay.values()].sort((a, b) => b.day.localeCompare(a.day));
  return { days, byDay, unplacedBroken };
}

/** What an episode's JSON says, or null when any part of it isn't what it must be. */
export function parseEpisodeJson(buf) {
  let raw;
  try { raw = JSON.parse(Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf)); } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.kind !== 'episode') return null;
  if (!isRealCalendarDate(raw.day) || typeof raw.title !== 'string' || !raw.title.trim()) return null;
  const lines = cleanEntryList(raw.lines);
  if (!lines || !lines.length || lines.some((l) => !l.text)) return null;
  const a = raw.audio;
  if (!a || typeof a !== 'object' || typeof a.seconds !== 'number' || !Number.isFinite(a.seconds) || a.seconds <= 0 || a.seconds > 86400) return null;
  if (typeof a.sha256 !== 'string' || !SHA_RE.test(a.sha256.trim())) return null;
  return { day: raw.day, title: raw.title.trim().slice(0, 200), lines, seconds: a.seconds, audioSha: a.sha256.trim().toLowerCase() };
}

/** Every episode that passed another seat's review, newest first: [{ id, day, title, seconds, seats, lines, checkedBy,
 * checkedAt, _audioBlob }]. Whoever shows a list needs no more than id, day, title, seconds and seats. */
export function collectEpisodes(S, blobs, { label = EPISODE_LABEL, project = null, reviewers = null } = {}) {
  const scope = { project, reviewers };
  const passed = [];
  for (const t of S.tickets.values()) {
    if (!isPeerReviewedPass(t, label, scope)) continue;
    const lc = t.lastCheck;
    const file = (sha) => (t.files || []).find((f) => f && typeof f.sha256 === 'string' && f.sha256.toLowerCase() === sha);
    const sha = extractEpisodeJsonSha(lc.evidence);
    const meta = sha ? file(sha) : null;
    if (!meta || !(meta.size > 0 && meta.size <= MAX_REPORT_JSON_BYTES)) continue;
    const loc = blobs.where(sha);
    if (!loc || !(loc.size > 0 && loc.size <= MAX_REPORT_JSON_BYTES)) continue;
    let ep;
    try { ep = parseEpisodeJson(loc.bytes !== undefined ? loc.bytes : readFileSync(loc.path)); } catch { continue; }
    const sound = ep ? file(ep.audioSha) : null;
    const at = sound && sound.type === 'audio/mpeg' ? blobs.where(ep.audioSha) : null;
    if (!at || !(at.size > 0)) continue;
    const { audioSha, ...rest } = ep;
    passed.push({
      t, lc,
      ep: {
        id: t.id, ...rest, seats: [...new Set(ep.lines.map((l) => l.seat))], checkedBy: lc.by, checkedAt: lc.at,
        _audioBlob: { type: 'audio/mpeg', size: at.size, ...(at.bytes !== undefined ? { bytes: at.bytes } : { file: at.path }) },
      },
    });
  }
  const seen = new Set();
  return passed.sort(comparePassesDesc)
    .filter(({ ep }) => { const k = `${ep.day} ${ep.title.toLowerCase()}`; return !seen.has(k) && seen.add(k); })
    .sort((a, b) => b.ep.day.localeCompare(a.ep.day) || comparePassesDesc(a, b))
    .map(({ ep }) => ep);
}

export function fmtShortDate(day) {
  const m = DATE_RE.exec(String(day || ''));
  if (!m) return String(day || '');
  return `${MONTHS_SHORT[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}`;
}

export function fmtLongDate(day) {
  const m = DATE_RE.exec(String(day || ''));
  if (!m) return String(day || '');
  return `${MONTHS_LONG[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}`;
}

export function fmtDurationWords(sec) {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '';
  const total = Math.round(sec);
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return s === 0 ? `${m}m` : `${m}m ${s}s`;
}

export function fmtClock(sec) {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '';
  const total = Math.round(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function monogram(name) {
  const clean = String(name || '?').trim();
  return (clean.charAt(0) || '?').toUpperCase();
}

const BASE_CSS = `
:root {
  --sb-navy-deep:      #0f172a;
  --sb-navy-surface:   rgba(15, 23, 42, 0.95);
  --sb-navy-card:      #1e293b;
  --sb-navy-hover:     rgba(30, 41, 59, 0.98);
  --sb-gold:           #d4a853;
  --sb-gold-bright:    #f0c96b;
  --sb-gold-fill:      #e5b95c;
  --sb-gold-border-hi: #f7dc94;
  --sb-teal:           #38b2ac;
  --sb-teal-fill:      #1d6f7a;
  --sb-teal-light:     #5eead4;
  --sb-text-primary:   #f8fafc;
  --sb-text-secondary: #cbd5e1;
  --sb-text-on-gold:   #091322;
  --sb-radius-lg:      16px;
  --sb-radius-md:      12px;
  --sb-radius-sm:      8px;
  --sb-border:         1.5px solid var(--sb-gold);
  --sb-border-subtle:  1px solid rgba(212, 168, 83, 0.32);
  --sb-font-sans:      system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  --sb-text-base:      15px;
  --sb-touch-min:      44px;
  --sb-shadow:         0 12px 32px rgba(0, 0, 0, 0.5);
  --sb-shadow-soft:    0 6px 18px rgba(0, 0, 0, 0.35);
  --sb-focus-ring:     0 0 0 3px #f7dc94, 0 0 0 5px #0f172a;
}
.sb-panel {
  position: relative;
  background: var(--sb-navy-surface);
  border: var(--sb-border);
  border-radius: var(--sb-radius-lg);
  color: var(--sb-text-primary);
  font-family: var(--sb-font-sans);
  font-size: var(--sb-text-base);
  box-shadow: var(--sb-shadow);
}
.sb-btn {
  background: var(--sb-navy-surface);
  color: var(--sb-text-primary);
  border: var(--sb-border);
  border-radius: var(--sb-radius-md);
  min-height: var(--sb-touch-min);
  min-width: var(--sb-touch-min);
  padding: 0 16px;
  font-family: var(--sb-font-sans);
  font-size: 14px;
  font-weight: 700;
  text-decoration: none;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  white-space: nowrap;
  flex-shrink: 0;
  box-shadow: var(--sb-shadow-soft);
}
.sb-btn:hover { background: var(--sb-navy-hover); }
.sb-btn.sb-pri {
  background: var(--sb-gold-fill);
  color: var(--sb-text-on-gold);
  border-color: var(--sb-gold-border-hi);
}
.sb-btn.sb-pri:hover { background: var(--sb-gold-bright); }
`;

const PAGE_CSS = `
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body {
  min-height: 100%;
  background: var(--sb-navy-deep);
  color: var(--sb-text-primary);
  font-family: var(--sb-font-sans);
  font-size: var(--sb-text-base);
  line-height: 1.5;
  color-scheme: dark;
}
:where(a, button, summary, audio):focus-visible {
  outline: 2.5px solid var(--sb-gold-border-hi);
  outline-offset: 2px;
  box-shadow: var(--sb-focus-ring);
}
.bg-backdrop {
  position: fixed; inset: 0; z-index: 0;
  background: url('/theme/backdrop') center/cover no-repeat;
  filter: blur(7px) brightness(0.32);
  transform: scale(1.05);
}
.reports-shell {
  position: relative; z-index: 2;
  max-width: 720px; min-height: 100vh; margin: 0 auto;
  padding: 12px max(12px, env(safe-area-inset-right, 0px)) 40px max(12px, env(safe-area-inset-left, 0px));
  display: flex; flex-direction: column; gap: 14px;
}
.top-line {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 6px 14px;
}
.top-title {
  font-size: 14px; font-weight: 800; letter-spacing: 0.08em;
  text-transform: uppercase; color: var(--sb-gold-bright);
  text-align: center; flex: 1; min-width: 0;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.top-link {
  color: var(--sb-gold-bright); font-size: 14px; font-weight: 700;
  text-decoration: none; min-height: 44px; padding: 0 6px;
  display: inline-flex; align-items: center; flex-shrink: 0;
}
.top-link:hover { text-decoration: underline; text-underline-offset: 3px; }
.report-card {
  padding: 18px 16px;
  display: flex; flex-direction: column; gap: 14px;
}
.report-head {
  display: flex; align-items: flex-start; justify-content: space-between;
  gap: 10px; flex-wrap: wrap;
}
.report-heading {
  font-size: 18px; font-weight: 800; color: var(--sb-gold-bright);
  line-height: 1.25; overflow-wrap: anywhere;
}
.report-meta {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
}
.report-pill {
  font-size: 13px; font-weight: 700; color: var(--sb-teal-light);
  background: rgba(29, 111, 122, 0.25);
  border: 1.5px solid var(--sb-teal);
  border-radius: 999px;
  padding: 4px 12px; white-space: nowrap;
}
.listen-link {
  display: inline-flex; align-items: center; justify-content: center;
  min-height: 44px; min-width: 44px; padding: 0 14px;
  border-radius: 999px;
  border: 1.5px solid var(--sb-gold);
  background: rgba(212, 168, 83, 0.16);
  color: var(--sb-gold-bright);
  font-size: 14px; font-weight: 800; text-decoration: none;
  white-space: nowrap;
}
.listen-link:hover { background: rgba(212, 168, 83, 0.28); text-decoration: underline; text-underline-offset: 3px; }
.checked-meta {
  font-size: 13px; color: var(--sb-text-secondary);
  margin-top: -6px;
}
.replaced-note {
  font-size: 13px; font-weight: 700; color: var(--sb-gold-bright);
  background: rgba(212, 168, 83, 0.14);
  border: 1px solid rgba(212, 168, 83, 0.45);
  border-radius: var(--sb-radius-sm);
  padding: 8px 10px; overflow-wrap: anywhere;
}
.short-block {
  display: flex; flex-direction: column; gap: 6px;
}
.short-label, .section-subhead {
  font-size: 12px; font-weight: 800; letter-spacing: 0.08em;
  text-transform: uppercase; color: var(--sb-gold);
}
.short-text {
  font-size: 15px; line-height: 1.5; color: var(--sb-text-primary);
  overflow-wrap: anywhere;
}
.entry-list {
  list-style: none; display: flex; flex-direction: column;
}
.entry-item {
  display: flex; align-items: flex-start; gap: 12px;
  padding: 14px 0;
  border-top: var(--sb-border-subtle);
}
.entry-item:first-child { border-top: 0; padding-top: 4px; }
.entry-item:last-child { padding-bottom: 2px; }
.avatar {
  width: 40px; height: 40px; border-radius: 50%; flex-shrink: 0;
  border: 1.5px solid var(--sb-gold);
  background: var(--sb-navy-card);
  color: var(--sb-gold-bright);
  font-weight: 800; font-size: 15px;
  display: flex; align-items: center; justify-content: center;
  overflow: hidden; margin-top: 2px;
}
.avatar img {
  width: 100%; height: 100%; object-fit: cover; display: block;
}
.entry-body {
  min-width: 0; flex: 1; overflow-wrap: anywhere;
}
a.url {
  color: var(--sb-teal-light); text-decoration: underline; text-underline-offset: 3px;
  overflow-wrap: anywhere; word-break: break-word; display: inline;
  padding: 6px 2px; margin: -6px -2px;
}
.seat-name {
  font-weight: 800; color: var(--sb-gold-bright);
}
.audio-card {
  padding: 16px;
  display: flex; flex-direction: column; gap: 10px;
  scroll-margin-top: 12px;
}
.audio-card-dual {
  padding: 12px 16px;
  gap: 10px;
}
.audio-track {
  display: flex; flex-direction: column; gap: 6px;
}
.audio-track + .audio-track {
  padding-top: 10px;
  border-top: var(--sb-border-subtle);
}
.audio-head {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
}
.audio-title {
  font-size: 15px; font-weight: 800; color: var(--sb-gold-bright);
}
.audio-len {
  font-size: 14px; font-weight: 700; color: var(--sb-text-secondary);
  font-variant-numeric: tabular-nums;
}
.audio-player {
  width: 100%; min-height: 44px;
}
details.extra-card {
  padding: 0; overflow: hidden;
}
details.extra-card > summary {
  list-style: none; cursor: pointer;
  min-height: 48px; padding: 12px 16px;
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  font-size: 14px; font-weight: 800; color: var(--sb-gold-bright);
}
details.extra-card > summary::-webkit-details-marker { display: none; }
details.extra-card > summary::after { content: 'Show'; color: var(--sb-teal-light); font-size: 13px; }
details.extra-card[open] > summary::after { content: 'Hide'; }
.extra-body {
  padding: 0 16px 16px;
  border-top: var(--sb-border-subtle);
  display: flex; flex-direction: column; gap: 14px;
}
.extra-subhead {
  font-size: 12px; font-weight: 800; letter-spacing: 0.08em;
  text-transform: uppercase; color: var(--sb-gold);
  margin-top: 12px;
}
.extra-list {
  list-style: none; display: flex; flex-direction: column; gap: 10px;
}
.extra-item {
  font-size: 14px; color: var(--sb-text-primary); overflow-wrap: anywhere;
  display: flex; flex-direction: column; gap: 4px;
}
.extra-text {
  line-height: 1.5;
}
.tk-row {
  display: flex; flex-wrap: wrap; gap: 6px;
}
.tk-chip {
  display: inline-flex; align-items: center; justify-content: center;
  min-height: 44px; min-width: 44px; padding: 0 10px;
  border: 1px solid rgba(56, 178, 172, 0.45);
  border-radius: var(--sb-radius-sm);
  background: rgba(29, 111, 122, 0.16);
  font-size: 13px; font-weight: 700; color: var(--sb-teal-light);
  text-decoration: none;
}
.tk-chip:hover { text-decoration: underline; background: rgba(29, 111, 122, 0.28); }
.section-label {
  font-size: 13px; font-weight: 800; letter-spacing: 0.08em;
  text-transform: uppercase; color: var(--sb-gold);
  padding: 4px 2px 0;
}
.older-list {
  list-style: none; display: flex; flex-direction: column; gap: 10px;
}
.older-row {
  padding: 12px 16px;
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
.older-info { min-width: 0; flex: 1; }
.older-day { font-size: 15px; font-weight: 800; color: var(--sb-text-primary); }
.older-sub { font-size: 13px; color: var(--sb-text-secondary); margin-top: 2px; }
.episode-row { padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
.episode-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.episode-title { font-size: 16px; font-weight: 800; color: var(--sb-text-primary); overflow-wrap: anywhere; }
.notice-card {
  padding: 16px;
  display: flex; flex-direction: column; gap: 8px;
}
.notice-card h2 { font-size: 16px; font-weight: 800; color: var(--sb-gold-bright); }
.notice-card p { font-size: 14px; color: var(--sb-text-secondary); }
.show-all-wrap { display: flex; justify-content: center; padding-top: 4px; }
.foot-note {
  text-align: center; font-size: 13px; color: var(--sb-text-secondary);
  padding: 6px 0;
}
.reply-box {
  margin-top: 10px;
  padding-top: 10px;
  border-top: var(--sb-border-subtle);
  display: flex; flex-direction: column; gap: 8px;
}
.reply-card {
  padding: 14px 16px;
}
.reply-card .reply-box {
  margin-top: 0; padding-top: 0; border-top: none;
}
.reply-form {
  display: flex; flex-direction: column; gap: 8px;
}
.reply-input {
  width: 100%;
  min-height: 54px;
  padding: 10px 12px;
  border: var(--sb-border-subtle);
  border-radius: var(--sb-radius-sm);
  background: rgba(15, 23, 42, 0.85);
  color: var(--sb-text-primary);
  font-family: var(--sb-font-sans);
  font-size: 16px;
  line-height: 1.45;
  resize: vertical;
}
.reply-input:focus-visible { outline: none; box-shadow: var(--sb-focus-ring); }
.reply-actions {
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
}
.reply-send {
  min-height: 44px;
  padding: 0 18px;
}
.reply-status {
  font-size: 13px; color: var(--sb-text-secondary);
}
.reply-thread {
  list-style: none;
  display: flex; flex-direction: column; gap: 8px;
  margin-top: 4px;
}
.reply-thread[hidden] { display: none; }
.reply-item {
  font-size: 14px; line-height: 1.5;
  padding: 8px 10px;
  border-radius: var(--sb-radius-sm);
  background: rgba(30, 41, 59, 0.72);
  overflow-wrap: anywhere;
}
.reply-item.reply-human {
  border-left: 3px solid var(--sb-gold);
}
.reply-by {
  font-weight: 800; color: var(--sb-gold-bright);
}
.older-row-wrap {
  padding: 12px 16px;
  display: flex; flex-direction: column; gap: 8px;
}
.older-row-top {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
`;

function renderReplyBox(ticketId, replies, { ownScreen = false, links = true, panel = false } = {}) {
  if (!ownScreen || !ticketId) return '';
  const items = Array.isArray(replies) ? replies : [];
  const rows = items.map((r) => `<li class="reply-item${r.role === 'human' ? ' reply-human' : ''}"><span class="reply-by">${esc(r.by)}.</span> <span class="reply-text">${linkifyPlainText(r.text, { links })}</span></li>`).join('');
  const inner = `<div class="reply-box" data-reply-ticket="${esc(ticketId)}">
<form class="reply-form" data-reply-form="${esc(ticketId)}">
<textarea class="reply-input" name="text" rows="2" placeholder="Write to the makers..." aria-label="Write to the makers"></textarea>
<div class="reply-actions"><button class="sb-btn sb-pri reply-send" type="submit">Send to the makers</button><span class="reply-status" aria-live="polite"></span></div>
</form>
<ul class="reply-thread" data-reply-list="${esc(ticketId)}"${items.length ? '' : ' hidden'}>${rows}</ul>
</div>`;
  return panel ? `<section class="sb-panel reply-card">${inner}</section>` : inner;
}

function avatarHtml(seat, hasPortrait) {
  if (hasPortrait(seat)) {
    return `<span class="avatar"><img src="/theme/seats/${enc(seat)}" alt="" loading="lazy"></span>`;
  }
  return `<span class="avatar" aria-hidden="true">${esc(monogram(seat))}</span>`;
}

function renderAudioSection(entry, { hasShort = false } = {}) {
  const hasMain = Boolean(entry.hasAudio);
  const hasFree = Boolean(entry.hasFreeAudio);
  if (!hasMain && !hasFree) return '';
  if (hasMain && !hasFree) {
    const audioTitle = hasShort ? 'Listen to the whole report' : 'Listen';
    return `<section id="listen" class="sb-panel audio-card">
<div class="audio-head"><span class="audio-title">${esc(audioTitle)}</span><span class="audio-len">${esc(fmtClock(entry.audioSeconds))}</span></div>
<audio class="audio-player" controls preload="metadata" src="/reports/${enc(entry.day)}/audio"></audio>
</section>`;
  }
  const freeLen = entry.freeAudioSeconds !== null && entry.freeAudioSeconds !== undefined
    ? `<span class="audio-len">${esc(fmtClock(entry.freeAudioSeconds))}</span>`
    : '';
  const freeTrack = `<div class="audio-track">
<div class="audio-head"><span class="audio-title">Free time</span>${freeLen}</div>
<audio class="audio-player" controls preload="metadata" src="/reports/${enc(entry.day)}/free-audio"></audio>
</div>`;
  if (!hasMain) {
    return `<section id="listen" class="sb-panel audio-card audio-card-dual">
${freeTrack}
</section>`;
  }
  const mainTrack = `<div class="audio-track">
<div class="audio-head"><span class="audio-title">Crew report</span><span class="audio-len">${esc(fmtClock(entry.audioSeconds))}</span></div>
<audio class="audio-player" controls preload="metadata" src="/reports/${enc(entry.day)}/audio"></audio>
</div>`;
  return `<section id="listen" class="sb-panel audio-card audio-card-dual">
${mainTrack}${freeTrack}
</section>`;
}

function replacedHtml(entry) {
  if (!entry || !(entry.replacedCount > 0)) return '';
  const howMany = entry.replacedCount === 1
    ? 'Replaced an earlier report for this day'
    : `Replaced ${entry.replacedCount} earlier reports for this day`;
  const prev = entry.previousCheckedBy ? ` (previous checked by ${entry.previousCheckedBy})` : '';
  return `<p class="replaced-note">${esc(howMany + prev)}.</p>`;
}

function renderReportCard(entry, hasPortrait, { links = true, ownScreen = false } = {}) {
  const rOpts = { links };
  const dateLabel = fmtShortDate(entry.day);
  const replyPanel = renderReplyBox(entry.ticketId, entry.replies, { ownScreen, links, panel: true });
  if (entry.freeOnly) {
    const heading = `Free time · ${dateLabel}`;
    const pill = entry.freeAudioSeconds !== null && entry.freeAudioSeconds !== undefined
      ? `Free time · ${fmtDurationWords(entry.freeAudioSeconds)}`
      : 'Free time';
    const audioHtml = renderAudioSection(entry);
    return `<section class="sb-panel report-card">
<div class="report-head"><h1 class="report-heading">${esc(heading)}</h1><div class="report-meta"><span class="report-pill">${esc(pill)}</span></div></div>
<p class="checked-meta">Checked by ${esc(entry.freeAudioCheckedBy || entry.checkedBy)}</p>
</section>${audioHtml}${replyPanel}`;
  }
  const heading = entry.title && !entry.broken ? `${entry.title} · ${dateLabel}` : dateLabel;
  if (entry.broken) {
    const freeAudioHtml = entry.hasFreeAudio ? renderAudioSection({ ...entry, hasAudio: false }) : '';
    return `<section class="sb-panel report-card">
<div class="report-head"><h1 class="report-heading">${esc(heading)}</h1></div>
<p class="checked-meta">Checked by ${esc(entry.checkedBy)}</p>${replacedHtml(entry)}
<p>This report can't be shown.</p>
</section>${freeAudioHtml}`;
  }

  const hasShort = Boolean(entry.short);
  const metaParts = [];
  if (entry.hasAudio && !hasShort) {
    if (entry.readSeconds > 0) metaParts.push(`<span class="report-pill">${esc(fmtDurationWords(entry.readSeconds))} read</span>`);
    metaParts.push(`<a class="listen-link" href="#listen">Listen ${esc(fmtDurationWords(entry.audioSeconds))}</a>`);
  } else if (!entry.hasAudio && entry.hasFreeAudio && !hasShort) {
    if (entry.readSeconds > 0) metaParts.push(`<span class="report-pill">${esc(fmtDurationWords(entry.readSeconds))} read</span>`);
    metaParts.push(`<a class="listen-link" href="#listen">Listen to free time</a>`);
  } else {
    const pillBits = [];
    if (entry.readSeconds > 0) pillBits.push(`${fmtDurationWords(entry.readSeconds)} read`);
    if (!entry.hasAudio && !entry.hasFreeAudio) pillBits.push('text only');
    if (pillBits.length) metaParts.push(`<span class="report-pill">${esc(pillBits.join(' · '))}</span>`);
  }

  const itemsHtml = entry.report.length
    ? `<ul class="entry-list">${entry.report.map((it) => `<li class="entry-item">${avatarHtml(it.seat, hasPortrait)}<div class="entry-body"><span class="seat-name">${esc(it.seat)}.</span> ${linkifyPlainText(it.text, rOpts)}</div></li>`).join('')}</ul>`
    : '<p class="checked-meta">No entries in this report.</p>';

  const audioHtml = renderAudioSection(entry, { hasShort });

  let extraHtml = '';
  const workCount = (entry.work || []).length;
  const freeCount = (entry.free || []).length;
  if (workCount > 0 || freeCount > 0) {
    const parts = [];
    if (workCount > 0) parts.push(`${workCount} work`);
    if (freeCount > 0) parts.push(`${freeCount} free time`);
    const workBlock = workCount > 0
      ? `<h2 class="extra-subhead">Work</h2><ul class="extra-list">${entry.work.map((w) => {
          const tks = (w.tickets || []).length
            ? `<div class="tk-row">${w.tickets.map((tk) => `<a class="tk-chip" href="/t/${enc(tk)}">${esc(tk)}</a>`).join('')}</div>`
            : '';
          return `<li class="extra-item"><div class="extra-text"><span class="seat-name">${esc(w.seat)}.</span> ${linkifyPlainText(w.text, rOpts)}</div>${tks}</li>`;
        }).join('')}</ul>`
      : '';
    const freeBlock = freeCount > 0
      ? `<h2 class="extra-subhead">Free time</h2><ul class="extra-list">${entry.free.map((f) => `<li class="extra-item"><div class="extra-text"><span class="seat-name">${esc(f.seat)}.</span> ${linkifyPlainText(f.text, rOpts)}</div></li>`).join('')}</ul>`
      : '';
    extraHtml = `<details class="sb-panel extra-card"><summary>More from this day (${esc(parts.join(' · '))})</summary><div class="extra-body">${workBlock}${freeBlock}</div></details>`;
  }

  if (hasShort) {
    const shortCard = `<section class="sb-panel report-card">
<div class="report-head"><h1 class="report-heading">${esc(heading)}</h1><div class="report-meta">${metaParts.join('')}</div></div>
<p class="checked-meta">Checked by ${esc(entry.checkedBy)}</p>${replacedHtml(entry)}
<div class="short-block"><h2 class="short-label">In short</h2><p class="short-text">${linkifyPlainText(entry.short, rOpts)}</p></div>
</section>`;
    const crewCard = `<section class="sb-panel report-card">
<h2 class="section-subhead">From the crew</h2>
${itemsHtml}
</section>`;
    return `${shortCard}${audioHtml}${crewCard}${extraHtml}${replyPanel}`;
  }

  return `<section class="sb-panel report-card">
<div class="report-head"><h1 class="report-heading">${esc(heading)}</h1><div class="report-meta">${metaParts.join('')}</div></div>
<p class="checked-meta">Checked by ${esc(entry.checkedBy)}</p>${replacedHtml(entry)}
${itemsHtml}
</section>${audioHtml}${extraHtml}${replyPanel}`;
}

function renderOlderList(older, { basePath = '/reports', showAll = false, totalCount = 0, ownScreen = false, links = true } = {}) {
  if (!older.length) return '';
  const visible = showAll ? older : older.slice(0, OLDER_REPORTS_LIMIT);
  const rows = visible.map((d) => {
    let sub;
    if (d.freeOnly) {
      sub = d.freeAudioSeconds !== null && d.freeAudioSeconds !== undefined
        ? `Free time · ${fmtDurationWords(d.freeAudioSeconds)} audio`
        : 'Free time audio';
    } else if (d.broken) {
      sub = d.hasFreeAudio ? "Can't be shown · free time audio" : "Can't be shown";
    } else {
      sub = `${d.seatCount} ${d.seatCount === 1 ? 'seat' : 'seats'} · ${d.hasAudio ? `${fmtDurationWords(d.audioSeconds)} audio` : 'text only'}`;
      if (d.hasFreeAudio) sub += ' · free time audio';
    }
    if (d.replacedCount > 0) sub += ' · replaced';
    const rBox = !d.broken ? renderReplyBox(d.ticketId, d.replies, { ownScreen, links }) : '';
    if (rBox) {
      return `<li class="sb-panel older-row-wrap"><div class="older-row-top"><div class="older-info"><div class="older-day">${esc(fmtLongDate(d.day))}</div><div class="older-sub">${esc(sub)}</div></div><a class="sb-btn" href="/reports/${enc(d.day)}">Read</a></div>${rBox}</li>`;
    }
    return `<li class="sb-panel older-row"><div class="older-info"><div class="older-day">${esc(fmtLongDate(d.day))}</div><div class="older-sub">${esc(sub)}</div></div><a class="sb-btn" href="/reports/${enc(d.day)}">Read</a></li>`;
  }).join('');
  const moreLink = !showAll && older.length > OLDER_REPORTS_LIMIT
    ? `<div class="show-all-wrap"><a class="sb-btn" href="${esc(basePath)}?all=1">Show all ${esc(totalCount)} reports</a></div>`
    : '';
  return `<h2 class="section-label">Older reports</h2><ul class="older-list">${rows}</ul>${moreLink}`;
}

function episodeSub(ep) {
  return `${fmtLongDate(ep.day)} · ${fmtDurationWords(ep.seconds)} · ${ep.seats.join(', ')}`;
}

/** It plays right in the list: from any page it is one tap to here and one more to hear it. */
function episodeRow(ep, { ownScreen = false, links = true } = {}) {
  const rBox = renderReplyBox(ep.id, ep.replies, { ownScreen, links });
  return `<li class="sb-panel episode-row">
<div class="episode-head"><div class="older-info"><div class="episode-title">${esc(ep.title)}</div><div class="older-sub">${esc(episodeSub(ep))}</div></div><a class="sb-btn" href="/reports/log/${enc(ep.id)}">Read</a></div>
<audio class="audio-player" controls preload="none" aria-label="Play ${esc(ep.title)}" src="/reports/log/${enc(ep.id)}/audio"></audio>${rBox}</li>`;
}

function renderEpisodes(episodes, { showAll = false, basePath = '/reports', onTop = false, title = 'Crew logs', ownScreen = false, links = true } = {}) {
  if (!episodes.length) return '';
  if (onTop) return `<h2 class="section-label" id="newest-log">Newest crew log</h2><ul class="older-list">${episodeRow(episodes[0], { ownScreen, links })}</ul>`;
  const rows = (showAll ? episodes : episodes.slice(0, EPISODES_LIMIT)).map((ep) => episodeRow(ep, { ownScreen, links })).join('');
  const more = !showAll && episodes.length > EPISODES_LIMIT
    ? `<div class="show-all-wrap"><a class="sb-btn" href="${esc(basePath)}?all=1#logs">Show all crew logs</a></div>`
    : '';
  return `<h2 class="section-label" id="logs">${esc(title)}</h2><ul class="older-list">${rows}</ul>${more}`;
}

function renderTopLinks(navLinks = [], ownScreen = false) {
  if (!ownScreen) return '';
  return (Array.isArray(navLinks) ? navLinks : [])
    .map((l) => `<a class="top-link" href="${esc(l.url)}" rel="noreferrer noopener">${esc(l.label)}</a>`)
    .join('');
}

export function episodePage(ep, { hasStyle = false, hasBackdrop = false, hasPortrait = () => false, navLinks = [], ownScreen = false, isStation = false } = {}) {
  const extra = renderTopLinks(navLinks, ownScreen);
  const rOpts = { links: !isStation };
  const lines = ep.lines.map((l) => `<li class="entry-item">${avatarHtml(l.seat, hasPortrait)}<div class="entry-body"><span class="seat-name">${esc(l.seat)}.</span> ${linkifyPlainText(l.text, rOpts)}</div></li>`).join('');
  const replyPanel = renderReplyBox(ep.id, ep.replies, { ownScreen, links: !isStation, panel: true });
  return shell(`${ep.title} · muster`, `<header class="sb-panel top-line"><a class="top-link" href="/reports">&#8592; Reports</a><div class="top-title">Crew log</div>${extra}<a class="top-link" href="/">Board</a></header>
<section class="sb-panel report-card">
<div class="report-head"><h1 class="report-heading">${esc(ep.title)}</h1></div>
<p class="checked-meta">${esc(episodeSub(ep))}. Checked by ${esc(ep.checkedBy)}</p>
</section>
<section id="listen" class="sb-panel audio-card">
<div class="audio-head"><span class="audio-title">Listen</span><span class="audio-len">${esc(fmtClock(ep.seconds))}</span></div>
<audio class="audio-player" controls preload="metadata" src="/reports/log/${enc(ep.id)}/audio"></audio>
</section>
<section class="sb-panel report-card"><h2 class="section-subhead">What they say</h2><ul class="entry-list">${lines}</ul></section>
${replyPanel}
<p class="foot-note">Behind board sign-in</p>`, { hasStyle, hasBackdrop });
}

function shell(title, body, { hasStyle = false, hasBackdrop = false } = {}) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(title)}</title><style>${BASE_CSS}</style>${hasStyle ? '<link rel="stylesheet" href="/theme/style.css">' : ''}<style>${PAGE_CSS}</style></head>
<body>${hasBackdrop ? '<div class="bg-backdrop" aria-hidden="true"></div>' : ''}<main class="reports-shell">${body}</main><script>${REPORTS_SIGNOUT_SCRIPT}</script></body></html>`;
}

export function reportsPage(view, { hasStyle = false, hasBackdrop = false, hasPortrait = () => false, navLinks = [], ownScreen = false, isStation = false } = {}) {
  const extra = renderTopLinks(navLinks, ownScreen);
  const loungeHref = view.requestedDay ? `/reports/${enc(view.requestedDay)}?view=lounge` : '/reports?view=lounge';
  const header = `<header class="sb-panel top-line"><a class="top-link" href="/">&#8592; Board</a><div class="top-title">Reports</div><a class="top-link" href="${esc(loungeHref)}">Lounge</a>${extra}<a class="top-link" href="/advisors">Advisors</a></header>`;

  // The newest log comes before a report that is no newer: a long report would push it out of sight.
  const all = view.episodes || [];
  const first = !view.requestedDay && all.length && (!view.current || all[0].day >= view.current.day);
  const newestHtml = first ? renderEpisodes(all, { onTop: true, ownScreen, links: !isStation }) : '';
  const episodesHtml = renderEpisodes(first ? all.slice(1) : all, {
    showAll: view.showAll,
    basePath: view.requestedDay ? `/reports/${enc(view.requestedDay)}` : '/reports',
    title: first ? 'Older crew logs' : 'Crew logs',
    ownScreen,
    links: !isStation,
  });

  if (!view.current) {
    const brokenNotice = view.unplacedBrokenCount > 0
      ? `<section class="sb-panel notice-card"><h1>This report can't be shown.</h1><p>A passed report failed validation or exceeded the size limit.</p><div class="show-all-wrap"><a class="sb-btn sb-pri" href="/">Back to board</a></div></section>`
      : `<section class="sb-panel notice-card"><h1>No reports yet</h1><p>No reviewed daily reports have been published yet.</p><div class="show-all-wrap"><a class="sb-btn sb-pri" href="/">Back to board</a></div></section>`;
    return shell('Reports · muster', `${header}${newestHtml}${brokenNotice}${episodesHtml}`, { hasStyle, hasBackdrop });
  }

  const mainCard = renderReportCard(view.current, hasPortrait, { links: !isStation, ownScreen });
  const brokenBanner = view.unplacedBrokenCount > 0
    ? `<section class="sb-panel notice-card"><h2>Another report can't be shown</h2><p>${esc(view.unplacedBrokenCount === 1 ? 'One passed report could not be read or exceeded the 64 KB limit.' : `${view.unplacedBrokenCount} passed reports could not be read or exceeded the 64 KB limit.`)}</p></section>`
    : '';
  const olderHtml = renderOlderList(view.older, {
    basePath: view.requestedDay ? `/reports/${enc(view.requestedDay)}` : '/reports',
    showAll: view.showAll,
    totalCount: view.totalCount,
    ownScreen,
    links: !isStation,
  });
  const title = view.requestedDay ? `Report ${view.requestedDay} · muster` : 'Reports · muster';
  return shell(title, `${header}${newestHtml}${mainCard}${brokenBanner}${episodesHtml}${olderHtml}<p class="foot-note">Behind board sign-in</p>`, { hasStyle, hasBackdrop });
}
