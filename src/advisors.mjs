/* advisors.mjs: responsive advisor decision page (/advisors/:askId).
 *
 * General, themeable layout with built-in neutral defaults that can be overridden by an optional
 * private stylesheet at /theme/style.css and seat portraits at /theme/seats/<name>.
 *
 * Security & attribution rules:
 * - Every seat and board string is rendered as plain escaped text (and textContent in JS), never HTML.
 * - Zero external loads: every image and stylesheet comes strictly from this board ('self').
 * - Honest attribution: each advisor figure carries only what that seat actually wrote. When one seat
 *   wrote both sides, one figure carries both bubbles; when no against note exists, that side stays empty.
 * - Two-tap confirmation: tapping an option selects it and reveals a separate confirm bar; only the
 *   signed-in human session posts to /api/tickets/<id>/decide (same endpoint and checks as the short list).
 * - "Talk about this" (only where the call screen is on) asks the call desk to call the seats he ticks. It opens no
 *   microphone and answers nothing; the answer is still a tap here.
 */

import { effectText } from './state.mjs';
import { linkifyPlainText } from './links.mjs';
import { PASTE_CSS, CLIENT_PASTE_JS } from './paste.mjs';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const enc = (s) => encodeURIComponent(String(s ?? ''));
const jsJson = (v) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

const BASE_CSS = `
:root {
  --sb-navy-deep:      #0f172a;
  --sb-navy-surface:   rgba(15, 23, 42, 0.95);
  --sb-navy-card:      #1e293b;
  --sb-navy-hover:     rgba(30, 41, 59, 0.98);
  --sb-gold:           #d4a853;
  --sb-gold-bright:    #f0c96b;
  --sb-gold-fill:      #e5b95c;
  --sb-gold-glow:      #fff4cf;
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
  --sb-border-subtle:  1px solid rgba(212, 168, 83, 0.38);
  --sb-font-sans:      system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  --sb-text-base:      14px;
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
  padding: 0 14px;
  font-family: var(--sb-font-sans);
  font-size: var(--sb-text-base);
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
.sb-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.sb-btn.sb-pri, .sb-btn.on {
  background: var(--sb-gold-fill);
  color: var(--sb-text-on-gold);
  border-color: var(--sb-gold-border-hi);
}
.sb-btn.sb-pri:hover, .sb-btn.on:hover { background: var(--sb-gold-bright); color: var(--sb-text-on-gold); }
.sb-berry {
  width: 11px; height: 11px; border-radius: 50%;
  background: var(--sb-navy-card);
  border: 1.8px solid var(--sb-gold);
  display: inline-block; flex-shrink: 0;
}
.sb-berry.lit { background: var(--sb-gold-glow); border-color: var(--sb-gold-border-hi); }
.sb-berry.teal { background: var(--sb-teal); border-color: var(--sb-teal-light); }
`;

const PAGE_CSS = `
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body {
  min-height: 100%;
  background: var(--sb-navy-deep);
  color: var(--sb-text-primary);
  font-family: var(--sb-font-sans);
  font-size: var(--sb-text-base);
  line-height: 1.45;
}
:where(a, button, textarea, input, [tabindex]):focus-visible {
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
.council-shell {
  position: relative; z-index: 2;
  max-width: 1400px; min-height: 100vh; height: 100vh; margin: 0 auto;
  padding: 12px 18px 14px;
  display: flex; flex-direction: column; gap: 10px;
}
.top-line {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 6px 14px; flex-shrink: 0; flex-wrap: wrap;
}
.top-brand { display: flex; align-items: center; gap: 10px; min-width: 0; flex: 1; }
.top-brand h1 {
  font-size: 15px; font-weight: 800; letter-spacing: 0.05em;
  text-transform: uppercase; color: var(--sb-gold-bright);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.top-links { display: flex; align-items: center; gap: 10px; flex-shrink: 0; }
.back-link {
  color: var(--sb-gold-bright); font-size: 14px; font-weight: 700;
  text-decoration: underline; text-underline-offset: 3px;
  min-height: 44px; padding: 0 8px; display: inline-flex; align-items: center; flex-shrink: 0;
}
.q-bar {
  padding: 10px 16px; flex-shrink: 0;
  display: flex; flex-direction: column; gap: 4px;
}
.q-meta { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.q-tag {
  font-size: 14px; font-weight: 800; letter-spacing: 0.06em; text-transform: uppercase;
  color: var(--sb-gold-bright);
}
.q-sub { font-size: 14px; color: var(--sb-text-secondary); }
.q-text { font-size: 16px; font-weight: 700; color: var(--sb-text-primary); line-height: 1.38; white-space: pre-wrap; }
.notice-banner {
  padding: 8px 14px; border-left: 4px solid var(--sb-teal);
  background: rgba(56, 178, 172, 0.14); border-radius: 0 10px 10px 0;
  font-size: 14px; color: var(--sb-text-primary); flex-shrink: 0;
}

/* Stage: 3 columns (two advisors + pics), 2 columns (no-pic or single-seat + pics), 1 column (single-seat + no-pic) */
.stage {
  flex: 1; min-height: 0;
  display: grid;
  grid-template-columns: 360px 1fr 360px;
  grid-template-rows: minmax(0, 1fr);
  gap: 14px;
  align-items: stretch;
}
.stage.no-pic {
  grid-template-columns: 1fr 1fr;
  max-width: 1120px; width: 100%; margin: 0 auto;
}
.stage.single-seat {
  grid-template-columns: 560px 1fr;
}
.stage.single-seat.no-pic {
  grid-template-columns: 1fr;
  max-width: 860px; width: 100%; margin: 0 auto;
}

.advisor-col { display: flex; flex-direction: column; min-height: 0; gap: 8px; overflow: hidden; }
.advisor-stage-fig {
  display: flex; flex-direction: column;
  flex: 1 1 180px; min-height: 96px;
  border-radius: var(--sb-radius-lg);
  border: 1.5px solid var(--sb-gold);
  overflow: hidden;
  background: #101e34;
  box-shadow: var(--sb-shadow);
}
.advisor-col.against .advisor-stage-fig { border-color: var(--sb-teal); }
.advisor-img-box {
  flex: 1; min-height: 0; overflow: hidden;
  display: flex; align-items: center; justify-content: center;
  background: radial-gradient(circle at 50% 35%, #1c3152 0%, #0b1526 85%);
}
.advisor-img-box img {
  width: 100%; height: 100%;
  object-fit: contain; object-position: center center;
  display: block;
}
.advisor-col.right-facing .advisor-img-box img { transform: scaleX(-1); }
.seat-fallback {
  width: 100%; height: 100%; min-height: 120px;
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px;
  padding: 16px; text-align: center;
}
.seat-monogram {
  width: 68px; height: 68px; border-radius: 50%;
  border: 2px solid var(--sb-gold);
  background: var(--sb-navy-card);
  color: var(--sb-gold-bright);
  font-size: 24px; font-weight: 800; text-transform: uppercase;
  display: flex; align-items: center; justify-content: center;
}
.advisor-col.against .seat-monogram { border-color: var(--sb-teal); color: var(--sb-teal-light); }
.advisor-nameplate {
  flex-shrink: 0;
  background: rgba(11, 21, 38, 0.96);
  border-top: 1px solid rgba(212, 168, 83, 0.45);
  padding: 6px 12px;
  display: flex; justify-content: space-between; align-items: center; gap: 8px;
}
.advisor-nameplate strong { font-size: 15px; color: var(--sb-text-primary); }
.advisor-nameplate span { font-size: 14px; color: var(--sb-gold-bright); font-weight: 700; }
.advisor-col.against .advisor-nameplate span { color: var(--sb-teal-light); }

.bubble-box {
  display: flex; flex-direction: column;
  flex: 0 1 auto; min-height: 0;
  background: rgba(11, 21, 38, 0.96);
  border: 1.5px solid var(--sb-gold);
  border-radius: 20px 6px 20px 6px;
  box-shadow: var(--sb-shadow);
  overflow: hidden;
}
.bubble-box.against {
  border-color: var(--sb-teal);
  border-radius: 6px 20px 6px 20px;
}
.speech-bubble {
  padding: 10px 14px;
  overflow-y: auto; flex: 1 1 auto; min-height: 76px;
}
.bubble-hdr {
  display: flex; align-items: center; gap: 8px; margin-bottom: 5px;
  font-size: 14px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.04em;
  color: var(--sb-gold-bright);
}
.bubble-box.against .bubble-hdr { color: var(--sb-teal-light); }
.speech-bubble p { font-size: 14px; color: var(--sb-text-primary); line-height: 1.46; white-space: pre-wrap; overflow-wrap: anywhere; }
a.url { color: var(--sb-gold-bright); text-decoration: underline; text-underline-offset: 3px; overflow-wrap: anywhere; word-break: break-word; display: inline; padding: 6px 2px; margin: -6px -2px; }
.bubble-box.against a.url { color: var(--sb-teal-light); }
.more-mark {
  flex-shrink: 0;
  padding: 4px 12px;
  border-top: 1px solid rgba(212, 168, 83, 0.45);
  background: rgba(24, 42, 72, 0.95);
  color: var(--sb-gold-bright);
  font-size: 14px; font-weight: 700; text-align: center;
}
.bubble-box.against .more-mark { border-top-color: rgba(56, 178, 172, 0.45); color: var(--sb-teal-light); }
.more-mark[hidden] { display: none; }
.bubble-stack-wrap { display: flex; flex-direction: column; min-height: 0; }
.bubble-stack { display: flex; flex-direction: column; gap: 10px; flex: 1 1 auto; min-height: 0; overflow-y: auto; }
.bubble-stack .bubble-box { flex: 0 0 auto; }
.bubble-stack .speech-bubble { overflow-y: visible; }
.single-wrap { display: grid; grid-template-columns: 270px 1fr; gap: 12px; height: 100%; min-height: 0; }

/* Center Attached Pictures */
.center-focus {
  padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; min-height: 0;
}
.center-hdr {
  display: flex; justify-content: space-between; align-items: center; gap: 8px;
  font-size: 14px; font-weight: 800; color: var(--sb-gold-bright); text-transform: uppercase;
  flex-shrink: 0; flex-wrap: wrap;
}
.center-img-btn {
  flex: 1; min-height: 0; width: 100%; background: #091322;
  border: var(--sb-border-subtle); border-radius: var(--sb-radius-sm);
  overflow: hidden; cursor: pointer; padding: 0; display: block;
}
.center-img-btn img { width: 100%; height: 100%; object-fit: contain; display: block; }
.pic-thumbs { display: flex; gap: 6px; flex-wrap: wrap; flex-shrink: 0; }
.pic-thumb-btn {
  min-height: 44px; padding: 0 12px;
  background: var(--sb-navy-card); color: var(--sb-text-primary);
  border: 1.5px solid rgba(212, 168, 83, 0.55); border-radius: var(--sb-radius-sm);
  font-size: 14px; font-weight: 700; cursor: pointer;
}
.pic-thumb-btn.on { background: var(--sb-gold-fill); color: var(--sb-text-on-gold); border-color: var(--sb-gold-border-hi); }

/* Bottom Answer Bar */
.answer-dock {
  padding: 10px 14px; flex-shrink: 0;
  display: flex; flex-direction: column; gap: 8px;
}
.answer-row {
  display: flex; flex-wrap: wrap; gap: 8px; align-items: stretch; justify-content: center;
}
.ans-opt {
  background: var(--sb-navy-card);
  color: var(--sb-text-primary);
  border: 1.5px solid var(--sb-gold);
  border-radius: var(--sb-radius-md);
  min-height: 46px; padding: 8px 14px;
  font-size: 14px; font-weight: 700; cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center; gap: 8px;
  text-align: left; max-width: 100%;
}
.ans-opt:hover { background: var(--sb-navy-hover); }
.ans-opt.selected { border-color: var(--sb-gold-border-hi); box-shadow: 0 0 0 2px var(--sb-gold-bright); }
.ans-eff { font-size: 14px; font-weight: 400; color: var(--sb-text-secondary); }
.rec-tag {
  font-size: 14px; font-weight: 700; color: var(--sb-gold-bright);
  display: inline-flex; align-items: center; gap: 5px; flex-shrink: 0;
}
.confirm-bar {
  display: none; flex-direction: column; align-items: stretch; gap: 8px;
  padding-bottom: 8px; border-bottom: 1px solid rgba(212, 168, 83, 0.35);
}
.confirm-bar.show { display: flex; }
.confirm-top {
  display: flex; align-items: center; justify-content: center; gap: 10px; flex-wrap: wrap;
}
.confirm-label { font-weight: 700; color: var(--sb-gold-bright); font-size: 14px; }
.confirm-note {
  width: 100%; max-width: 680px; margin: 0 auto;
  min-height: 44px; padding: 8px 10px;
  border-radius: var(--sb-radius-sm); border: var(--sb-border-subtle);
  background: var(--sb-navy-card); color: var(--sb-text-primary);
  font-family: var(--sb-font-sans); font-size: 14px; resize: vertical;
}
.confirm-opts {
  display: flex; align-items: center; justify-content: center; gap: 12px; flex-wrap: wrap;
}
.hush-label {
  display: inline-flex; align-items: center; gap: 8px;
  min-height: 44px; font-size: 14px; color: var(--sb-text-secondary); cursor: pointer;
}
.hush-label input { width: 18px; height: 18px; }
.err-line {
  text-align: center; font-size: 14px; font-weight: 700; color: #fca5a5;
}
.err-line[hidden] { display: none; }

.phone-tabs { display: none; gap: 8px; }
.phone-tabs button { flex: 1; }
.phone-seat-bar {
  width: 100%; padding: 8px 14px; text-align: center;
  font-size: 14px; font-weight: 800; color: var(--sb-gold-bright);
  letter-spacing: 0.04em;
}
.phone-all-toggle { display: none; }

.lightbox {
  position: fixed; inset: 0; z-index: 40;
  background: rgba(6, 12, 22, 0.94);
  display: none; flex-direction: column; align-items: center; justify-content: center;
  padding: 16px; gap: 12px;
}
.lightbox.show { display: flex; }
.lightbox img { max-width: 100%; max-height: 82vh; border: 1.5px solid var(--sb-gold); border-radius: var(--sb-radius-md); }

.status-card {
  padding: 20px; max-width: 760px; width: 100%; margin: 24px auto;
  display: flex; flex-direction: column; gap: 12px;
}
.status-card h2 { font-size: 20px; color: var(--sb-gold-bright); }
.status-card p { font-size: 14px; color: var(--sb-text-primary); white-space: pre-wrap; }
.status-actions { display: flex; gap: 10px; flex-wrap: wrap; padding-top: 6px; }

/* Phone (<= 900px): nameplate strictly below face; sticky answer bar capped <= 1/3 screen height */
@media (max-width: 900px) {
  html, body { height: auto; }
  .council-shell {
    height: auto; min-height: 100vh;
    padding: 8px 10px 230px;
    gap: 10px;
  }
  .top-line { padding: 4px 12px; }
  .q-bar { padding: 10px 12px; }
  .q-text { font-size: 15px; }
  .stage, .stage.single-seat, .stage.no-pic, .stage.single-seat.no-pic {
    display: flex; flex-direction: column; gap: 10px;
  }
  .phone-tabs { display: flex; }
  .advisor-stage-fig { flex: none; }
  .advisor-nameplate { display: none; }
  .advisor-img-box { height: 185px; flex: none; background: #14243d; }
  .advisor-img-box img { object-fit: contain; object-position: center center; }
  .bubble-box { flex: none; }
  .speech-bubble { overflow-y: visible; min-height: 0; }
  .more-mark { display: none !important; }
  .single-wrap { display: flex; flex-direction: column; }
  .advisor-col.phone-hidden { display: none; }
  .center-focus { padding: 10px 12px; }
  .center-img-btn { height: 124px; flex: none; }

  .answer-dock {
    position: fixed; left: 0; right: 0; bottom: 0; z-index: 25;
    border-radius: 18px 18px 0 0; border-bottom: none;
    padding: 10px 10px 12px;
    background: rgba(11, 21, 38, 0.98);
    max-height: 33vh;
    overflow-y: auto;
  }
  .answer-dock.expanded, .answer-dock.confirming { max-height: 78vh; }
  .answer-row { flex-direction: column; align-items: stretch; gap: 7px; }
  .ans-opt { width: 100%; min-height: 44px; justify-content: space-between; }
  .answer-dock.compact-phone .ans-opt:not(.is-featured) { display: none; }
  .answer-dock.compact-phone.expanded .ans-opt { display: inline-flex; }
  .answer-dock.compact-phone .phone-all-toggle { display: inline-flex; width: 100%; }
}
.q-bar { position: relative; z-index: 12; }
.talk-open { align-self: flex-start; }
.talk-panel {
  position: absolute; left: 0; top: calc(100% + 6px); z-index: 20; width: min(560px, 100%); max-height: 60vh; overflow-y: auto;
  padding: 14px; display: flex; flex-direction: column; gap: 10px; background: rgba(11, 21, 38, 0.99);
}
.talk-panel[hidden], .talk-more[hidden], #talk-page[hidden] { display: none; }
.talk-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 16px; }
.talk-line { font-size: 14px; color: var(--sb-text-secondary); }
.talk-line.on { color: var(--sb-teal-light); font-weight: 700; }
.talk-line.bad { color: #fca5a5; }
.talk-picks { display: flex; flex-direction: column; gap: 6px; }
.talk-pick { display: flex; align-items: center; gap: 10px; min-height: 44px; padding: 4px 10px; cursor: pointer;
  border: var(--sb-border-subtle); border-radius: var(--sb-radius-sm); }
.talk-pick input { width: 20px; height: 20px; accent-color: var(--sb-gold-fill); }
.talk-pick span { color: var(--sb-text-secondary); font-size: 13px; }
.talk-pick.off { opacity: 0.6; cursor: default; }
.talk-more summary { min-height: 44px; display: flex; align-items: center; cursor: pointer; color: var(--sb-gold-bright); }
.talk-go { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
@media (max-width: 900px) {
  .talk-panel { position: static; width: 100%; max-height: none; margin-top: 8px; }
  .talk-open { align-self: stretch; }
}
@media (max-height: 680px) and (min-width: 901px) {
  .council-shell { padding: 8px 14px 10px; gap: 6px; }
  .top-line { padding: 4px 12px; }
  .q-bar { padding: 6px 12px; gap: 2px; }
  .q-text { font-size: 15px; line-height: 1.3; }
  .stage { gap: 10px; }
  .advisor-col { gap: 6px; }
  .advisor-stage-fig { flex: 0 1 92px; min-height: 76px; }
  .advisor-nameplate { padding: 3px 10px; }
  .speech-bubble { min-height: 54px; padding: 8px 12px; }
  .answer-dock { padding: 8px 12px; gap: 6px; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition-duration: 0.01ms !important; animation-duration: 0.01ms !important; }
}
${PASTE_CSS}
`;

function figureHtml(seat, roleLabel, hasPortrait) {
  const mono = (seat || '?').slice(0, 2);
  const media = hasPortrait
    ? `<img src="/theme/seats/${enc(seat)}" alt="${esc(seat)}">`
    : `<div class="seat-fallback"><div class="seat-monogram" aria-hidden="true">${esc(mono)}</div><strong>${esc(seat)}</strong></div>`;
  return `<div class="advisor-stage-fig"><div class="advisor-img-box">${media}</div><div class="advisor-nameplate"><strong>${esc(seat)}</strong><span>${esc(roleLabel)}</span></div></div>`;
}

function bubbleHtml(title, body, isAgainst, { id = '', scrollable = true, linkUrls = true } = {}) {
  const boxCls = isAgainst ? 'bubble-box against' : 'bubble-box';
  const dot = isAgainst ? 'sb-berry teal' : 'sb-berry lit';
  const scrollAttr = scrollable ? ` tabindex="0" role="region" aria-label="${esc(title)}" data-scroll-box` : '';
  const mark = scrollable ? '<div class="more-mark" data-more-mark hidden>More below (scroll or arrow keys) &#8595;</div>' : '';
  return `<div class="${boxCls}"${id ? ` id="${esc(id)}"` : ''}><div class="speech-bubble"${scrollAttr}><div class="bubble-hdr"><span class="${dot}" aria-hidden="true"></span><span>${esc(title)}</span></div><p>${linkifyPlainText(body, { links: linkUrls })}</p></div>${mark}</div>`;
}

function shell(title, body, { hasStyle = false, hasBackdrop = false, script = '', isStation = false } = {}) {
  const liteScript = !script
    ? `(function(){var done=false,es=null,gr=null,saw=false,tid='al-'+Math.random().toString(36).slice(2)+'-'+Date.now(),bc=typeof BroadcastChannel==='function'?new BroadcastChannel('muster-session'):null;function post(m){try{if(bc)bc.postMessage(Object.assign({id:tid},m))}catch(_){}}if(document.body.dataset.station==='1')post({type:'station'});function cls(){if(gr){clearTimeout(gr);gr=null}if(es){try{es.close()}catch(_){}es=null}}function out(){if(done)return;done=true;cls();document.body.textContent='';location.replace('/')}function chk(){if(done)return;fetch('/api/ship/state',{cache:'no-store'}).then(function(r){if(r.status===401)return r.json().catch(function(){return null}).then(function(j){if(!(j&&j.code==='station_locked'))out()});if(r.ok)open()}).catch(function(){open()})}function open(){if(!window.EventSource||document.hidden||done)return;if(es&&es.readyState!==2)return;if(es)cls();es=new EventSource('/events');es.addEventListener('signout',out);es.onerror=function(){if(!document.hidden&&!done)fetch('/api/ship/state',{cache:'no-store'}).then(function(r){if(r.status===401)r.json().catch(function(){return null}).then(function(j){if(!(j&&j.code==='station_locked'))out()})}).catch(function(){})}}if(bc){bc.onmessage=function(ev){var d=ev&&ev.data;if(!d||d.id===tid)return;if(d.type==='tab_active'){if(document.hidden){if(saw)cls();else saw=true}return}if(d.type==='signed_out'){cls();chk()}}}document.addEventListener('visibilitychange',function(){if(document.hidden){saw=false;if(es&&!gr)gr=setTimeout(cls,10000);return}if(gr){clearTimeout(gr);gr=null}post({type:'tab_active',kind:'page'});if(!es||es.readyState!==1)chk()});window.addEventListener('pagehide',cls);window.addEventListener('pageshow',function(ev){if(ev&&ev.persisted){if(gr){clearTimeout(gr);gr=null}post({type:'tab_active',kind:'page'});chk()}});if(!document.hidden){post({type:'tab_active',kind:'page'});open()}})();`
    : '';
  const finalScript = script || liteScript;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(title)}</title><style>${BASE_CSS}</style>${hasStyle ? '<link rel="stylesheet" href="/theme/style.css">' : ''}<style>${PAGE_CSS}</style></head>
<body data-station="${isStation ? '1' : '0'}">${hasBackdrop ? '<div class="bg-backdrop" aria-hidden="true"></div>' : ''}<main class="council-shell">${body}</main>${finalScript ? `<script>${finalScript}</script>` : ''}</body></html>`;
}

export function advisorsEmpty({ hasStyle = false, hasBackdrop = false } = {}) {
  const body = `<header class="sb-panel top-line"><div class="top-brand"><h1>Advisors</h1></div><div class="top-links"><a class="back-link" href="/">Short list</a></div></header>
<section class="sb-panel status-card"><h2>Nothing waits on you</h2><p>There are no open questions waiting for a decision right now.</p>
<div class="status-actions"><a class="sb-btn sb-pri" href="/">Back to short list</a></div></section>`;
  return shell('Advisors · muster', body, { hasStyle, hasBackdrop });
}

export function advisorsPage(view, { hasStyle = false, hasBackdrop = false, hasPortrait = () => false, canTalk = false, isStation = false } = {}) {
  const tid = view.ticket.id;
  const tName = view.ticket.name || tid;
  const header = `<header class="sb-panel top-line"><div class="top-brand"><h1>Ask ${esc(view.id)} · ${esc(tName)}</h1></div>
<div class="top-links"><a class="back-link" href="/t/${enc(tid)}">Back to ticket</a><a class="back-link" href="/">Short list</a></div></header>`;

  const rOpts = { links: !isStation };
  if (view.kind === 'decided') {
    const d = view.decision;
    const body = `${header}<section class="sb-panel status-card"><h2>${d.answered ? 'Already answered' : 'Already decided'}</h2>
<p>${linkifyPlainText(d.what || view.ticket.title, rOpts)}</p>
<p>${d.choice ? `Choice: ${esc(d.choice)}` : 'Answered without a choice'}${d.applied ? ` · ${esc(effectText(d.applied))}` : ''} · by ${esc(d.by || 'unknown')}</p>
${d.note ? `<p>Note: ${linkifyPlainText(d.note, rOpts)}</p>` : ''}
<div class="status-actions">${view.nextAskId ? `<a class="sb-btn sb-pri" href="/advisors/${enc(view.nextAskId)}">Next open ask (${esc(view.nextAskId)})</a>` : ''}
<a class="sb-btn" href="/t/${enc(tid)}">Open ticket ${esc(tName)}</a><a class="sb-btn" href="/">Short list</a></div></section>`;
    return shell(`Ask ${view.id} · muster`, body, { hasStyle, hasBackdrop, isStation });
  }

  if (view.kind === 'withdrawn') {
    const w = view.withdrawn;
    const body = `${header}<section class="sb-panel status-card"><h2>Ask withdrawn</h2>
<p>${linkifyPlainText(w.what || view.ticket.title, rOpts)}</p>
<p>Withdrawn by ${esc(w.by || 'unknown')}${w.reason ? `: ${linkifyPlainText(w.reason, rOpts)}` : ''}</p>
<div class="status-actions">${view.nextAskId ? `<a class="sb-btn sb-pri" href="/advisors/${enc(view.nextAskId)}">Next open ask (${esc(view.nextAskId)})</a>` : ''}
<a class="sb-btn" href="/t/${enc(tid)}">Open ticket ${esc(tName)}</a><a class="sb-btn" href="/">Short list</a></div></section>`;
    return shell(`Ask ${view.id} · muster`, body, { hasStyle, hasBackdrop, isStation });
  }

  const a = view.ask;
  const forSeat = view.forSeat || a.by || 'asker';
  const hasAgainst = Boolean(a.against && a.against.trim());
  const againstSeat = hasAgainst ? (view.againstSeat || forSeat) : null;
  const recommendSeat = a.recommend && !a.action ? (view.recommendSeat || forSeat) : null;
  const recommendByOther = Boolean(recommendSeat && recommendSeat !== forSeat);
  const twoDifferent = Boolean(hasAgainst && againstSeat && againstSeat !== forSeat);
  const singleSeat = !twoDifferent;
  const images = view.images || [];
  const hasPics = images.length > 0;
  const initialPic = hasPics ? images.length - 1 : 0;
  const stageClasses = ['stage', singleSeat ? 'single-seat' : '', hasPics ? '' : 'no-pic', twoDifferent ? 'has-tabs' : ''].filter(Boolean).join(' ');

  const forTitle = a.action
    ? 'What is needed'
    : recommendByOther
      ? (view.askedRecommend && view.askedRecommend !== a.recommend ? `Asker's case · originally ${view.askedRecommend}` : "Asker's case")
      : (a.recommend ? `For · ${a.recommend}` : 'For');
  const forBody = (a.why && a.why.trim()) ? a.why : (a.recommend && !recommendByOther ? `Recommends: ${a.recommend}` : 'No additional reason given.');

  let centerHtml = '';
  if (hasPics) {
    const first = images[initialPic];
    const firstUrl = `/api/tickets/${enc(tid)}/files/${enc(first.sha256)}`;
    const thumbs = images.length > 1
      ? `<div class="pic-thumbs" id="pic-thumbs">${images.map((img, i) => `<button type="button" class="pic-thumb-btn${i === initialPic ? ' on' : ''}" data-pic-idx="${i}">Pic ${i + 1}</button>`).join('')}</div>`
      : '';
    centerHtml = `<article class="sb-panel center-focus"><div class="center-hdr"><span id="pic-name">${esc(first.name)}</span><span>${images.length > 1 ? `${images.length} pictures · Tap to enlarge` : 'Tap to enlarge'}</span></div>
<button type="button" class="center-img-btn" id="center-img-btn" aria-label="Open picture larger"><img id="center-img" src="${firstUrl}" alt="${esc(first.name)}"></button>${thumbs}</article>`;
  }

  let stageInner = '';
  if (twoDifferent) {
    const leftRole = recommendByOther ? 'Asker' : 'For';
    stageInner = `<div class="advisor-col" id="col-for">${figureHtml(forSeat, leftRole, hasPortrait(forSeat))}${bubbleHtml(forTitle, forBody, false, { linkUrls: !isStation })}</div>`
      + centerHtml
      + `<div class="advisor-col against right-facing phone-hidden" id="col-against">${figureHtml(againstSeat, 'Against', hasPortrait(againstSeat))}${bubbleHtml('Against', a.against, true, { linkUrls: !isStation })}</div>`;
  } else {
    const roleLabel = hasAgainst ? 'both sides' : (a.action || recommendByOther ? 'Asker' : 'For');
    const bubbles = bubbleHtml(forTitle, forBody, false, { id: 'col-for', scrollable: false, linkUrls: !isStation }) + (hasAgainst ? bubbleHtml('Against', a.against, true, { id: 'col-against', scrollable: false, linkUrls: !isStation }) : '');
    stageInner = `<div class="single-wrap">${figureHtml(forSeat, roleLabel, hasPortrait(forSeat))}<div class="bubble-stack-wrap"><div class="bubble-stack" tabindex="0" role="region" aria-label="Advisor reasons" data-scroll-box>${bubbles}</div><div class="more-mark" data-more-mark hidden>More below (scroll or arrow keys) &#8595;</div></div></div>${centerHtml}`;
  }

  const order = a.recommend && a.options.includes(a.recommend)
    ? [a.recommend, ...a.options.filter((o) => o !== a.recommend)]
    : [...a.options];
  const featuredOpt = a.recommend && a.options.includes(a.recommend) ? a.recommend : order[0];
  const needsCompactPhone = order.length >= 4 || order.some((o) => o.length > 36);
  const recLabel = recommendByOther ? `recommended by ${recommendSeat}` : 'recommended';

  const optionBtns = order.map((opt, idx) => {
    const isRec = Boolean(a.recommend === opt && !a.action);
    const isFeatured = opt === featuredOpt;
    const eff = a.effects && Object.hasOwn(a.effects, opt) ? effectText(a.effects[opt]) : '';
    if (isStation && eff) {
      return `<div class="ans-opt${isRec ? ' is-rec' : ''}${isFeatured ? ' is-featured' : ''}" aria-disabled="true"><span>${esc(opt)}</span><span class="ans-eff">${esc(eff)} · Do this on your own screen</span></div>`;
    }
    return `<button type="button" class="ans-opt${isRec ? ' is-rec' : ''}${isFeatured ? ' is-featured' : ''}" data-opt-idx="${idx}"><span>${esc(opt)}</span>${eff ? `<span class="ans-eff">${esc(eff)}</span>` : ''}${isRec ? `<span class="rec-tag"><span class="sb-berry lit" aria-hidden="true"></span><span>${esc(recLabel)}</span></span>` : ''}</button>`;
  }).join('');

  const stageNote = view.stage && view.stage !== 'human'
    ? `<div class="notice-banner">This ask is currently with ${esc(view.stage === 'lead' ? (view.ticket.lead || 'its lead') : 'the router')}. Deciding here steps in now and tells them.</div>`
    : a.action
      ? `<div class="notice-banner">For you to do, not to decide. ${esc(view.ticket.worker || 'The seat')} works on other things until you answer.</div>`
      : '';
  const recNote = recommendByOther
    ? `<div class="notice-banner" id="rec-by-banner">Recommended by <strong>${esc(recommendSeat)}</strong>: ${esc(a.recommend)}</div>`
    : '';

  const contextLinks = [];
  if (view.otherFilesCount > 0) contextLinks.push(`<a class="back-link" style="min-height:0;padding:0" href="/t/${enc(tid)}#files">${view.otherFilesCount} other file${view.otherFilesCount === 1 ? '' : 's'} on ticket</a>`);
  if (view.previewCount > 0) contextLinks.push(`<a class="back-link" style="min-height:0;padding:0" href="/t/${enc(tid)}">${view.previewCount} preview link${view.previewCount === 1 ? '' : 's'}${view.ticket && view.ticket.previewChanged ? ' (changed after ask)' : ''}</a>`);
  if (view.notesSinceAskCount > 0) contextLinks.push(`<a class="back-link" style="min-height:0;padding:0" href="/t/${enc(tid)}">${view.notesSinceAskCount} note${view.notesSinceAskCount === 1 ? '' : 's'} since ask</a>`);
  const extraMeta = contextLinks.length ? ` · ${contextLinks.join(' · ')}` : '';

  const singleHeaderLabel = hasAgainst ? `${forSeat} · For & Against` : (a.action ? `Asked by ${forSeat}` : (recommendByOther ? `Asker (${forSeat})` : `For (${forSeat})`));
  const leftTabLabel = recommendByOther ? `Asker (${forSeat})` : `For (${forSeat})`;
  const phoneTabs = twoDifferent
    ? `<div class="phone-tabs has-both" role="tablist" aria-label="Advisor views"><button type="button" class="sb-btn sb-pri" id="tab-for" role="tab" aria-selected="true">${esc(leftTabLabel)}</button><button type="button" class="sb-btn" id="tab-against" role="tab" aria-selected="false">Against (${esc(againstSeat)})</button></div>`
    : `<div class="phone-tabs single-seat-row"><div class="sb-panel phone-seat-bar">${esc(singleHeaderLabel)}</div></div>`;

  const body = `${header}
<section class="sb-panel q-bar"><div class="q-meta"><span class="q-tag">${a.action ? 'To-do' : 'Question'}</span><span class="q-sub">On ${esc(tName)}: ${esc(view.ticket.title)}${extraMeta}</span></div><p class="q-text">${linkifyPlainText(a.what, rOpts)}</p>${canTalk ? '<button type="button" class="sb-btn talk-open" id="talk-open" aria-expanded="false" aria-controls="talk-panel">Talk about this</button>' : ''}
${canTalk ? `<section class="sb-panel talk-panel" id="talk-panel" aria-label="Talk about this" hidden>
  <div class="talk-head"><strong id="talk-title">Who should be on the call?</strong><button type="button" class="sb-btn" id="talk-close">Close</button></div>
  <p class="talk-line" id="talk-line" role="status">Asking the desk...</p>
  <div class="talk-picks" id="talk-picks"></div>
  <details class="talk-more" id="talk-more" hidden><summary>Someone else</summary><div class="talk-picks" id="talk-others"></div></details>
  <div class="talk-go"><button type="button" class="sb-btn sb-pri" id="talk-call" disabled>Call them</button><a class="back-link" id="talk-page" href="/call" hidden>Open the call page</a></div>
</section>` : ''}</section>
${stageNote}${recNote}
${phoneTabs}
<section class="${stageClasses}" id="council-stage" aria-label="Advisors">${stageInner}</section>
<section class="sb-panel answer-dock${needsCompactPhone ? ' compact-phone' : ''}" id="answer-dock" aria-label="Choose an answer">
  <div class="confirm-bar" id="confirm-bar" aria-live="polite">
    <div class="confirm-top"><span class="confirm-label" id="confirm-label"></span></div>
    <textarea class="confirm-note" id="confirm-note" rows="1" aria-label="Optional note" placeholder="Optional note to ${esc(view.ticket.worker || forSeat)}"></textarea>
    <div class="confirm-opts">
      <label class="hush-label"><input type="checkbox" id="hush"> No wake-up: do not wake any seat for this</label>
      <button type="button" class="sb-btn sb-pri" id="btn-confirm">Send answer</button>
      <button type="button" class="sb-btn" id="btn-cancel">Cancel</button>
    </div>
  </div>
  <p class="err-line" id="err-line" hidden role="alert"></p>
  <div class="answer-row" id="answer-row">${optionBtns}</div>
  ${needsCompactPhone ? `<button type="button" class="sb-btn phone-all-toggle" id="btn-all-answers">All answers (${order.length})</button>` : ''}
</section>
<div class="lightbox" id="lightbox" role="dialog" aria-modal="true" aria-label="Enlarged picture">
  <img id="lb-img" alt="Enlarged preview">
  <button type="button" class="sb-btn sb-pri" id="lb-close">Close picture</button>
</div>`;

  const clientData = {
    decidePath: `/api/tickets/${enc(tid)}/decide`,
    uploadPath: `/api/tickets/${enc(tid)}/upload`,
    approval: a.id,
    crew: canTalk ? view.crew || [] : null,
    initialPic,
    options: order.map((opt) => ({
      text: opt,
      effect: a.effects && Object.hasOwn(a.effects, opt) ? effectText(a.effects[opt]) : '',
    })),
    pics: images.map((img) => ({
      name: img.name,
      url: `/api/tickets/${enc(tid)}/files/${enc(img.sha256)}`,
    })),
  };

  const script = `(function(){
var D=${jsJson(clientData)};
var activePic=D.initialPic||0,picked=null,sending=false,armTimer=null,armed=false;
var tabFor=document.getElementById('tab-for'),tabAg=document.getElementById('tab-against');
function setTab(which){
  var f=document.getElementById('col-for'),a=document.getElementById('col-against');
  if(!f||!a||!tabFor||!tabAg)return;
  var isFor=which==='for';
  f.classList.toggle('phone-hidden',!isFor);a.classList.toggle('phone-hidden',isFor);
  tabFor.classList.toggle('sb-pri',isFor);tabAg.classList.toggle('sb-pri',!isFor);
  tabFor.setAttribute('aria-selected',isFor?'true':'false');tabAg.setAttribute('aria-selected',isFor?'false':'true');
}
if(tabFor)tabFor.addEventListener('click',function(){setTab('for')});
if(tabAg)tabAg.addEventListener('click',function(){setTab('against')});
var cBtn=document.getElementById('center-img-btn'),cImg=document.getElementById('center-img'),pName=document.getElementById('pic-name');
var lb=document.getElementById('lightbox'),lbImg=document.getElementById('lb-img'),lbClose=document.getElementById('lb-close');
if(cBtn&&lb&&lbImg){cBtn.addEventListener('click',function(){if(!D.pics[activePic])return;lbImg.src=D.pics[activePic].url;lbImg.alt=D.pics[activePic].name;lb.classList.add('show')});}
if(lbClose&&lb){lbClose.addEventListener('click',function(){lb.classList.remove('show')});}
if(lb){lb.addEventListener('click',function(ev){if(ev.target===lb)lb.classList.remove('show')});}
var thumbs=document.getElementById('pic-thumbs');
if(thumbs&&cImg&&pName){thumbs.addEventListener('click',function(ev){
  var b=ev.target.closest('[data-pic-idx]');if(!b)return;
  var i=Number(b.dataset.picIdx);if(!D.pics[i])return;
  activePic=i;cImg.src=D.pics[i].url;cImg.alt=D.pics[i].name;pName.textContent=D.pics[i].name;
  thumbs.querySelectorAll('.pic-thumb-btn').forEach(function(x,j){x.classList.toggle('on',j===i)});
});}
var dock=document.getElementById('answer-dock'),row=document.getElementById('answer-row'),btnAll=document.getElementById('btn-all-answers');
function syncMore(){
  document.querySelectorAll('[data-scroll-box]').forEach(function(box){
    var mark=box.parentElement&&box.parentElement.querySelector('[data-more-mark]');
    if(!mark)return;
    var more=box.scrollHeight-box.clientHeight-box.scrollTop>2;
    mark.hidden=!more;
  });
}
document.querySelectorAll('[data-scroll-box]').forEach(function(box){box.addEventListener('scroll',syncMore,{passive:true})});
window.addEventListener('resize',syncMore);
syncMore();
if(window.requestAnimationFrame)requestAnimationFrame(syncMore);
var bar=document.getElementById('confirm-bar'),lbl=document.getElementById('confirm-label'),noteEl=document.getElementById('confirm-note');
var btnGo=document.getElementById('btn-confirm'),btnNo=document.getElementById('btn-cancel'),errEl=document.getElementById('err-line'),hushEl=document.getElementById('hush');
${CLIENT_PASTE_JS}
var noteTray=noteEl?attachPasteTray(noteEl,{isStation:function(){return document.body.dataset.station==='1'}}):null;
function showErr(m){if(!errEl)return;errEl.textContent=m||'';errEl.hidden=!m}
function clearPick(){
  if(sending)return;
  if(armTimer){clearTimeout(armTimer);armTimer=null}
  picked=null;armed=false;showErr('');
  if(btnGo){btnGo.disabled=true;btnGo.textContent='Send answer'}
  if(row)row.querySelectorAll('.ans-opt').forEach(function(x){x.classList.remove('selected')});
  if(bar)bar.classList.remove('show');
  if(dock)dock.classList.remove('confirming');
}
var tOpen=document.getElementById('talk-open'),tPanel=document.getElementById('talk-panel');
if(D.crew&&tOpen&&tPanel){(function(){
  var line=document.getElementById('talk-line'),picks=document.getElementById('talk-picks'),others=document.getElementById('talk-others');
  var more=document.getElementById('talk-more'),go=document.getElementById('talk-call'),pageLink=document.getElementById('talk-page'),title=document.getElementById('talk-title');
  var ticked=null,desk=null,mine=null,open=false,lost=false,busy=false,timer=null,drawn='',said='';
  var WHY={lapsed:"The desk didn't pick up, so nobody was called. Try again.",too_many:'That is more than one call holds. Nobody was called.',
    nobody:'None of them is connected right now. Nobody was called.',busy:"You had words waiting at the desk, so nobody was called. Send them or drop them, then try again."};
  function names(l){return l.length<2?(l[0]||''):l.slice(0,-1).join(', ')+' and '+l[l.length-1]}
  function onIt(){return desk&&desk.call?desk.call.seats:[]}
  function count(){return Object.keys(ticked||{}).filter(function(s){return ticked[s]&&onIt().indexOf(s)<0})}
  function tell(text,cls){if(line.textContent!==text)line.textContent=text;line.className='talk-line'+(cls?' '+cls:'')}
  function pick(seat,why,can){
    var l=document.createElement('label'),i=document.createElement('input'),b=document.createElement('strong'),w=document.createElement('span');
    var there=onIt().indexOf(seat)>=0;
    i.type='checkbox';i.checked=there||(can&&!!ticked[seat]);i.disabled=!can||there;
    b.textContent=seat;w.textContent=there?'on the call':(can?why:"can't be called from the desk");
    l.className='talk-pick'+(can?'':' off');l.appendChild(i);l.appendChild(b);l.appendChild(w);
    i.addEventListener('change',function(){
      if(i.checked&&count().length>=desk.most){i.checked=false;said='At most '+desk.most+' at once.';show();return}
      said='';ticked[seat]=i.checked;show();
    });
    return l;
  }
  function show(){
    if(!desk)return;
    var on=onIt(),about=desk.call&&desk.call.about.indexOf(D.approval)>=0,w=desk.want&&desk.want.id===mine?desk.want:null;
    // the board forgot a request the desk had not picked up yet: it was restarted
    if(w)open=w.state==='waiting';
    else if(open){open=false;lost=true}
    if(w||about)lost=false; // the desk had it after all
    if(!ticked&&desk.here){
      ticked={};var room=desk.most;
      D.crew.forEach(function(c){if(c.first&&room>0&&desk.seats.indexOf(c.seat)>=0){ticked[c.seat]=true;room--}});
    }
    var sig=JSON.stringify([desk.here,desk.seats,on]);
    if(sig!==drawn){
      drawn=sig;picks.textContent='';others.textContent='';
      if(desk.here){
        var known={};
        D.crew.forEach(function(c){known[c.seat]=1;picks.appendChild(pick(c.seat,c.why,desk.seats.indexOf(c.seat)>=0))});
        on.forEach(function(s){if(!known[s]){known[s]=1;picks.appendChild(pick(s,'',true))}});
        desk.seats.forEach(function(s){if(!known[s])others.appendChild(pick(s,'',true))});
      }
      more.hidden=!others.childNodes.length;
    }
    title.textContent=on.length?'Bring someone into the call?':'Who should be on the call?';
    go.textContent=busy||(w&&w.state==='waiting')?'Calling...':(on.length?(count().length||about?'Bring them in':'Talk about this too'):'Call them');
    go.disabled=!desk.here||busy||!!(w&&w.state==='waiting')||(!count().length&&(!on.length||about));
    pageLink.hidden=!on.length;
    if(said)tell(said,'bad');
    else if(lost)tell('The board lost that request on the way. If nobody answers at your desk, try again.','bad');
    else if(!desk.here)tell("The call program isn't running at your desk, so nobody can be called from here.",'bad');
    else if(w&&w.state==='waiting')tell('Calling...');
    else if(w&&w.state==='refused')tell(WHY[w.why]||'Nobody was called.','bad');
    else if(about)tell("You're on with "+names(on)+' about this. Hold the talk key at your desk and speak. Your answer is still a tap here.','on');
    else if(on.length)tell("You're on with "+names(on)+". They stay on, and the call is about this question too.");
    else tell('This calls them at your desk. The microphone stays closed until you hold the talk key there.');
  }
  async function look(){
    clearTimeout(timer);
    if(tPanel.hidden)return;
    try{var r=await fetch('/api/call/desk',{cache:'no-store'});var j=await r.json();if(!r.ok)throw new Error(j.message||'refused');desk=j;show();}
    catch(e){desk=null;drawn='';go.disabled=true;tell(e&&e.message&&!(e instanceof TypeError)?e.message:'The board did not answer.','bad');}
    if(!tPanel.hidden)timer=setTimeout(look,document.hidden?10000:2000);
  }
  tOpen.addEventListener('click',function(){tPanel.hidden=!tPanel.hidden;tOpen.setAttribute('aria-expanded',tPanel.hidden?'false':'true');said='';lost=false;if(!tPanel.hidden)look()});
  document.getElementById('talk-close').addEventListener('click',function(){tPanel.hidden=true;tOpen.setAttribute('aria-expanded','false');tOpen.focus()});
  go.addEventListener('click',async function(){
    if(busy||!desk)return;
    var seats=count();if(!seats.length)seats=onIt().slice(0,desk.most);
    busy=true;said='';show();
    try{
      var r=await fetch('/api/call/talk',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({about:D.approval,seats:seats})});
      var j={};try{j=await r.json()}catch(_){}
      if(r.ok&&j.want){mine=j.want.id;desk.want=j.want}else if(!r.ok)said=j.message||'Nobody was called.';
    }catch(_){said='The board did not answer. Nobody was called.'}
    busy=false;show();clearTimeout(timer);timer=setTimeout(look,700);
  });
})();}
document.addEventListener('keydown',function(ev){
  if(ev.key!=='Escape')return;
  if(lb&&lb.classList.contains('show')){lb.classList.remove('show');return;}
  if(picked)clearPick();
});
document.addEventListener('click',function(ev){
  if(!picked||sending)return;
  if(dock&&dock.contains(ev.target))return;
  if(lb&&lb.contains(ev.target))return;
  clearPick();
});
if(btnAll&&dock){btnAll.addEventListener('click',function(){
  var exp=dock.classList.toggle('expanded');
  btnAll.textContent=exp?'Hide extra answers':'All answers ('+D.options.length+')';
});}
if(row){row.addEventListener('click',function(ev){
  if(sending)return;
  var b=ev.target.closest('[data-opt-idx]');if(!b)return;
  var i=Number(b.dataset.optIdx);if(!D.options[i])return;
  picked=D.options[i];showErr('');
  if(armTimer){clearTimeout(armTimer);armTimer=null}
  armed=false;
  if(btnGo){btnGo.disabled=true;btnGo.textContent='Send answer'}
  row.querySelectorAll('.ans-opt').forEach(function(x){x.classList.toggle('selected',x===b)});
  if(lbl)lbl.textContent='Confirm: "'+picked.text+'"?'+(picked.effect?' Also: '+picked.effect+'.':'');
  if(bar)bar.classList.add('show');
  if(dock)dock.classList.add('confirming');
  armTimer=setTimeout(function(){armTimer=null;if(picked&&!sending){armed=true;if(btnGo)btnGo.disabled=false}},450);
});}
if(btnNo){btnNo.addEventListener('click',clearPick);}
if(btnGo){btnGo.disabled=true;btnGo.addEventListener('click',async function(){
  if(sending||!picked||!armed)return;
  sending=true;showErr('');btnGo.disabled=true;btnGo.textContent='Sending...';
  try{
    if(noteTray&&noteTray.hasPending()&&D.uploadPath){
      btnGo.textContent='Uploading pictures...';
      await noteTray.uploadAll(D.uploadPath,{quiet:!!(hushEl&&hushEl.checked)});
      btnGo.textContent='Sending...';
    }
    var body={approval:D.approval,choice:picked.text,note:(noteEl&&noteEl.value)||''};
    if(hushEl&&hushEl.checked)body.quiet=true;
    var r;
    try{r=await fetch(D.decidePath,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});}
    catch(_){throw {net:true};}
    var j={};try{j=await r.json()}catch(_){}
    if(!r.ok)throw new Error(j.message||('refused ('+r.status+')'));
    if(noteTray)noteTray.clear();
    location.reload();
  }catch(e){
    sending=false;btnGo.disabled=false;btnGo.textContent='Send answer';
    if(e&&e.net){showErr('The board did not answer. Reload to see if it arrived.');}
    else{showErr((e&&e.message?e.message:'Send failed')+'. Your choice was not sent.');}
  }
});}
var tabId='a-'+Math.random().toString(36).slice(2)+'-'+Date.now(),bc=typeof BroadcastChannel==='function'?new BroadcastChannel('muster-session'):null;
function bcPost(m){try{if(bc)bc.postMessage(Object.assign({id:tabId},m))}catch(_){}}
if(document.body.dataset.station==='1')bcPost({type:'station'});
var aes=null,stWait=false,signedOutNow=false,graceTimer=null,sawActiveHidden=false;
function closeAes(){if(graceTimer){clearTimeout(graceTimer);graceTimer=null}if(aes){try{aes.close()}catch(_){}aes=null}}
function wipeSignedOut(){if(signedOutNow)return;signedOutNow=true;closeAes();if(noteTray)noteTray.clear();try{document.querySelectorAll('input,textarea').forEach(function(e){e.value=''})}catch(_){}document.body.textContent='';location.replace('/')}
function onStation(){if(document.body.dataset.station==='1')return;if(noteTray)noteTray.clear();document.querySelectorAll('a.url').forEach(function(a){a.replaceWith(document.createTextNode(a.textContent||''))});if(row){row.querySelectorAll('[data-opt-idx]').forEach(function(b){var idx=Number(b.dataset.optIdx);if(D.options[idx]&&D.options[idx].effect){var box=document.createElement('div');box.className=b.className;box.setAttribute('aria-disabled','true');box.textContent=D.options[idx].text+' · '+D.options[idx].effect+' · Do this on your own screen';b.replaceWith(box);}});}if(picked&&picked.effect)clearPick();if(stWait)return;stWait=true;var tries=0;(function poll(){tries+=1;fetch('/api/ship/state',{cache:'no-store'}).then(function(r){if(r.status===401){document.body.dataset.station='1';location.reload();return null}return r.ok?r.json().catch(function(){return null}):null}).then(function(j){if(j&&j.isStation){document.body.dataset.station='1';location.reload();return}if(tries<30)setTimeout(poll,100)}).catch(function(){if(tries<30)setTimeout(poll,100)})})()}
function openAes(){if(!window.EventSource||document.hidden||signedOutNow)return;if(aes&&aes.readyState!==2)return;if(aes)closeAes();aes=new EventSource('/events');aes.addEventListener('station',function(){bcPost({type:'station'});onStation()});aes.addEventListener('signout',wipeSignedOut);aes.onerror=function(){if(document.hidden||signedOutNow)return;fetch('/api/ship/state',{cache:'no-store'}).then(function(r){if(r.status===401)r.json().catch(function(){return null}).then(function(j){if(!(j&&j.code==='station_locked'))wipeSignedOut()})}).catch(function(){})}}
function checkAdv(){if(signedOutNow)return;fetch('/api/ship/state',{cache:'no-store'}).then(function(r){if(r.status===401){return r.json().catch(function(){return null}).then(function(j){if(j&&j.code==='station_locked'){document.body.dataset.station='1';location.reload();return}wipeSignedOut()})}if(r.ok){return r.json().catch(function(){return null}).then(function(j){if(j&&j.isStation&&document.body.dataset.station!=='1'){onStation();return}openAes()})}openAes()}).catch(function(){openAes()})}
if(bc){bc.onmessage=function(ev){var d=ev&&ev.data;if(!d||d.id===tabId)return;if(d.type==='tab_active'){if(document.hidden){if(sawActiveHidden)closeAes();else sawActiveHidden=true}return}if(d.type==='station'){if(document.body.dataset.station!=='1')onStation();return}if(d.type==='signed_out'){closeAes();fetch('/api/ship/state',{cache:'no-store'}).then(function(r){if(r.status===401)r.json().catch(function(){return null}).then(function(j){if(!(j&&j.code==='station_locked'))wipeSignedOut()})}).catch(function(){})}}}
document.addEventListener('visibilitychange',function(){if(document.hidden){sawActiveHidden=false;if(aes&&!graceTimer)graceTimer=setTimeout(closeAes,10000);return}if(graceTimer){clearTimeout(graceTimer);graceTimer=null}bcPost({type:'tab_active',kind:'page'});if(!aes||aes.readyState!==1)checkAdv()});
window.addEventListener('pagehide',closeAes);
window.addEventListener('pageshow',function(ev){if(ev&&ev.persisted){if(graceTimer){clearTimeout(graceTimer);graceTimer=null}bcPost({type:'tab_active',kind:'page'});checkAdv()}});
if(!document.hidden){bcPost({type:'tab_active',kind:'page'});openAes()}
})();`;

  return shell(`Ask ${view.id} · ${tName} · muster`, body, { hasStyle, hasBackdrop, script, isStation });
}
