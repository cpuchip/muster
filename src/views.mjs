/* views.mjs: the pages the human reads, rendered on the server, for a phone.
 *
 * The seats are the board's first users and never see these pages; this is the human's way in. Its first screen is
 * the short list: what waits on him, each card whole and linked to its full context (the ticket, its project, the
 * seat, and whatever the ticket links). From there every element is a link to its own page, and every page lets him
 * act on what it shows, as he would walk up to any seat.
 *
 * Every value from a ticket is escaped; the only script is the small one at the foot of the layout. */

import { createHash } from 'node:crypto';
import { LIMITS, READY_FOR_LABELS, effectText, isDeferred } from './state.mjs';
import { SOURCE as PRICE_SOURCE, READ as PRICE_READ, GOOGLE_SOURCE, GOOGLE_READ, planName } from './prices.mjs';
import { renderSafeMarkdown } from './collection.mjs';
import { trimUrl, isSafeHttpUrl, URL_CAND_RE, linkifyPlainText } from './links.mjs';
import { PASTE_CSS, CLIENT_PASTE_JS } from './paste.mjs';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const enc = (s) => encodeURIComponent(String(s ?? ''));
/* A ticket, an epic or an ask named in running text ("T47", "E42", "A21") becomes a link when the board has one by that name.
 * The server says what exists (setRefs) before it draws a page; with nothing set, text stays text. An ask's
 * link goes to its ticket, at the ask. Not inside `code`, a path or a longer word. */
let refHref = () => null;
export const setRefs = (f) => { refHref = typeof f === 'function' ? f : () => null; };
const refs = (s) => s.replace(/(^|[^\w/#.:=-])([TADE][1-9]\d{0,5})(?![\w-])/g, (m, pre, id) => { const h = refHref(id); return h ? `${pre}<a class="ref" href="${esc(h)}">${id}</a>` : m; });
/* text people wrote, shown as they laid it out: line breaks and blank lines stay, a line that starts "- " or
 * "* " gets a bullet, **bold** and `code` are read, and a ticket or ask that is named is linked. Nothing else
 * is markup, and everything is escaped first. */
/* On a ticket that names its repo (T247), a commit (7 to 40 hex digits holding a letter and a digit, alone as a word
 * or as the whole of a `code` span) and a pull request ("PR 12", "PR #12", "#12") link to the forge, when
 * the board knows the forge's web address (setForge). Not inside a path, an address or a longer word; with no address
 * or no repo, they stay text. */
let forgeWeb = null;
export const setForge = (base) => { forgeWeb = typeof base === 'string' && base ? base : null; };
let callNavEnabled = false;
export const setCallEnabled = (on) => { callNavEnabled = Boolean(on); };
let extraNavLinks = [];
export const setNavLinks = (links) => {
  extraNavLinks = Array.isArray(links)
    ? links.filter((l) => l && typeof l.label === 'string' && l.label && typeof l.url === 'string' && /^https?:\/\//i.test(l.url))
    : [];
};
let collectionNav = null;
export const setCollectionNav = (c) => {
  collectionNav = c && typeof c.label === 'string' && c.label ? { label: c.label } : null;
};
let deckNavEnabled = false;
export const setDeckEnabled = (on) => { deckNavEnabled = Boolean(on); };
// a word that names a ticket or an ask the board knows (D123456 is also hex) is that, not a commit: the two passes
// never both link one word, so no link sits inside another
const REF_WORD = /^[TADE][1-9]\d{0,5}$/;
const SHA_WORD =/^(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}$/i;
const forgeLink = (repo, path, text) => `<a class="ref" href="${esc(forgeWeb + '/' + repo + path)}" rel="noreferrer noopener">${text}</a>`;
const forgeRefs = (s, repo) => (!forgeWeb || !repo ? s : s.replace(/(^|[^\w/#.:=&;-])(?:((?:PR)\s?#?|#)(\d{1,6})|([0-9a-f]{7,40}))(?![\w-])/gi,
  (m, pre, lead, n, sha) => (n ? `${pre}${forgeLink(repo, '/pull/' + n, lead + n)}` : SHA_WORD.test(sha) && !(REF_WORD.test(sha) && refHref(sha)) ? `${pre}${forgeLink(repo, '/commit/' + sha, sha)}` : m)));
const codeSpan = (inner, repo) => `<code>${forgeWeb && repo && SHA_WORD.test(inner) ? forgeLink(repo, '/commit/' + inner, inner) : inner}</code>`;
export const rich = (s, repo = null, opts = null) => {
  const linkUrls = !(opts && opts.links === false);
  const norm = String(s ?? '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  let sent = '\x00';
  while (norm.includes(sent)) sent += '\x00';
  const urlTags = [];
  let lineBoldParity = 0;
  const rendered = norm.split(/(`[^`\n]+`)/).map((part, i) => {
    if (i % 2) return codeSpan(esc(part.slice(1, -1)), repo);
    let raw = part;
    let scanPos = 0;
    let curParity = lineBoldParity;
    const advanceBold = (chunk) => {
      const nl = chunk.lastIndexOf('\n');
      const seg = nl === -1 ? chunk : chunk.slice(nl + 1);
      const cnt = (seg.match(/\*\*/g) || []).length;
      curParity = nl === -1 ? (curParity + cnt) % 2 : cnt % 2;
    };
    if (linkUrls && /https?:\/\//i.test(raw)) {
      raw = raw.replace(new RegExp(URL_CAND_RE.source, 'gi'), (m, pre, cand, off, str) => {
        const beforeEnd = off + pre.length;
        advanceBold(str.slice(scanPos, beforeEnd));
        const boldOpen = curParity === 1;
        let leadStars = 0;
        while (beforeEnd - 1 - leadStars >= 0 && str[beforeEnd - 1 - leadStars] === '*') leadStars += 1;
        const starBefore = (leadStars % 2) === 1;
        const u = trimUrl(cand, boldOpen, starBefore);
        if (!u || !isSafeHttpUrl(u)) {
          scanPos = beforeEnd;
          return m;
        }
        scanPos = beforeEnd + u.length;
        const tail = cand.slice(u.length);
        const idx = urlTags.length;
        urlTags.push(`<a class="url" href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(u)}</a>`);
        return `${pre}${sent}U${idx}${sent}${tail}`;
      });
    }
    advanceBold(part.slice(scanPos));
    lineBoldParity = curParity;
    return refs(forgeRefs(esc(raw), repo));
  }).join('')
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/^[ \t]*[-*][ \t]+(?=\S)/gm, '\u2022 ')
    .replace(/\n/g, '<br>');
  if (!urlTags.length) return rendered;
  const phRe = new RegExp(`${sent}U(\\d+)${sent}`, 'g');
  return rendered.replace(phRe, (_, idx) => urlTags[Number(idx)]);
};

/* Split long written text for an inline preview without cutting mid-word, mid-link, mid-bold, mid-code or mid-grapheme.
 * Returns { head, rest, sep } where rich(head, repo) + sep.replace(/\n/g, '<br>') + rich(rest, repo) === rich(raw, repo). */
let previewSeg = null;
export function splitPreview(raw, max = 400) {
  const norm = String(raw ?? '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (norm.length <= max) return { head: norm, rest: '', sep: '' };
  const nlAfter = norm.indexOf('\n', max);
  const scan = nlAfter === -1 ? norm : norm.slice(0, nlAfter);
  const spans = [];
  const codeRanges = [];
  for (const m of scan.matchAll(/`[^`\n]+`/g)) {
    if (m.index >= max) break;
    const r = [m.index, m.index + m[0].length];
    codeRanges.push(r);
    spans.push(r);
  }
  const inCode = (pos) => codeRanges.some(([s, e]) => pos >= s && pos < e);
  for (const [re, isUrl] of [[/\*\*[^*\n]+\*\*/g, false], [/\[[^\[\]\n]+\]\([^)\n]+\)/g, false], [/https?:\/\/[^\s`]+/gi, true], [/\bPR\s+#?\d{1,6}\b/gi, false]]) {
    for (const m of scan.matchAll(re)) {
      if (m.index >= max) break;
      if (!inCode(m.index)) {
        let s = m.index;
        if (isUrl) while (s > 0 && !/[\s`]/.test(scan[s - 1])) s -= 1;
        spans.push([s, m.index + m[0].length, isUrl]);
      }
    }
  }
  const spanAt = (pos) => {
    let minS = Infinity; let maxE = -1; let anyUrl = false;
    for (const [s, e, isUrl] of spans) {
      if (s < pos && pos < e) {
        if (s < minS) minS = s;
        if (e > maxE) maxE = e;
        if (isUrl) anyUrl = true;
      }
    }
    return maxE === -1 ? null : [minS, maxE, anyUrl];
  };
  const trimRight = (pos) => {
    let i = pos;
    while (i > 0 && /[ \t\n]/.test(norm[i - 1])) i -= 1;
    return i;
  };
  const trimLeft = (pos) => {
    let i = pos;
    while (i < norm.length && /[ \t\n]/.test(norm[i])) i += 1;
    return i;
  };
  // Cutting mid-line right before "- x" or "* x" (e.g. "a - b") would make rich(rest) render a bogus bullet.
  const makesFalseBullet = (pos) => {
    const hEnd = trimRight(pos);
    const rStart = trimLeft(pos);
    if (hEnd <= 0 || rStart >= norm.length) return false;
    if (norm.slice(hEnd, rStart).includes('\n')) return false;
    return /^[-*][ \t]+(?=\S)/.test(norm.slice(rStart, rStart + 32));
  };
  // Avoid leaving a bare list marker ("- " or "* ") stranded at the end of head.
  const leavesDanglingBullet = (pos) => {
    const hEnd = trimRight(pos);
    return /(?:^|\n)[ \t]*[-*]$/.test(norm.slice(0, hEnd));
  };
  // Prefer a line end (or paragraph break) reasonably close to max, else back up from max to a space.
  let cut = max;
  const paraCut = norm.lastIndexOf('\n\n', max);
  if (paraCut >= Math.floor(max * 0.65) && !spanAt(paraCut)) {
    cut = paraCut;
  } else {
    const lineCut = norm.lastIndexOf('\n', max);
    if (lineCut >= Math.floor(max * 0.75) && !spanAt(lineCut)) {
      cut = lineCut;
    }
  }
  while (cut > 0) {
    const sp = spanAt(cut);
    if (sp) { cut = sp[0]; continue; }
    if (cut < norm.length && !/\s/.test(norm[cut - 1]) && !/\s/.test(norm[cut])) {
      cut -= 1;
      continue;
    }
    if (makesFalseBullet(cut) || leavesDanglingBullet(cut)) {
      const hEnd = trimRight(cut);
      cut = hEnd > 0 ? hEnd - 1 : 0;
      continue;
    }
    break;
  }
  if (cut <= 0) {
    const sp0 = spanAt(max);
    if (sp0 && (sp0[2] || (sp0[1] < norm.length && sp0[1] <= max * 2))) {
      cut = sp0[1];
      while (cut < norm.length) {
        const sp = spanAt(cut);
        if (sp) { cut = sp[1]; continue; }
        if (makesFalseBullet(cut)) {
          cut = trimLeft(cut);
          while (cut < norm.length && !/\s/.test(norm[cut])) cut += 1;
          continue;
        }
        break;
      }
      if (cut >= norm.length) return { head: norm, rest: '', sep: '' };
    } else {
      // Single unbroken token longer than max (e.g. a 5000-char word or emoji run): cut on a grapheme boundary <= max.
      previewSeg ||= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
      let gCut = 0;
      for (const g of previewSeg.segment(norm.slice(0, max + 64))) {
        const next = g.index + g.segment.length;
        if (next > max) break;
        gCut = next;
      }
      cut = gCut > 0 ? gCut : max;
    }
  }
  const hEnd = trimRight(cut);
  const rStart = trimLeft(cut);
  const head = norm.slice(0, hEnd);
  const sep = norm.slice(hEnd, rStart);
  const rest = norm.slice(rStart);
  if (!head || !rest) return { head: norm, rest: '', sep: '' };
  return { head, rest, sep };
}

export function ago(at, now) {
  if (!at) return 'never';
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 90) return 'just now';
  const m = Math.round(s / 60);
  if (m < 90) return m + ' min ago';
  const h = Math.round(m / 60);
  if (h < 36) return h + ' h ago';
  return Math.round(h / 24) + ' days ago';
}
const span = (ms) => { const m = Math.max(1, Math.round(ms / 60000)); return m < 90 ? m + ' min' : Math.round(m / 60) + ' h'; };
const when = (at, now) => (at ? ago(at, now) : 'never');

const CSS = `
:root{--bg:#f3f5f4;--surface:#fff;--ink:#17201d;--muted:#5d6b66;--line:#dbe2df;--accent:#1f6f5b;--accent-ink:#fff;--accent-soft:#e4f1ec;
--wait:#8a5a0c;--wait-bg:#f9efd9;--hold:#5a4a8a;--hold-bg:#ece8f6;--bad:#a1302a;--bad-bg:#f8e2df;--ok:#256b45;--ok-bg:#e1f1e7;
--sans:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;--mono:ui-monospace,"Cascadia Mono",Consolas,monospace}
@media (prefers-color-scheme:dark){:root{--bg:#101513;--surface:#18201d;--ink:#e3eae7;--muted:#98a8a1;--line:#2a3531;--accent:#74c7a9;--accent-ink:#0d1a15;--accent-soft:#1c3129;
--wait:#e6bf73;--wait-bg:#3a2e17;--hold:#c3b5ee;--hold-bg:#29233d;--bad:#f0a29b;--bad-bg:#3d1f1c;--ok:#86d3a3;--ok-bg:#1b3225;color-scheme:dark}}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:var(--bg);color:var(--ink);font:400 16px/1.5 var(--sans);padding:0 max(16px,env(safe-area-inset-right,0px)) 64px max(16px,env(safe-area-inset-left,0px))}
main,header.top{max-width:720px;margin:0 auto}
header.top{padding:16px 0 8px}
header.top .name{font-weight:600;font-size:20px;color:var(--ink);text-decoration:none}
nav{display:flex;flex-wrap:wrap;gap:0 16px;border-bottom:1px solid var(--line)}
nav a{color:var(--muted);text-decoration:none;min-height:44px;display:inline-flex;align-items:center;border-bottom:2px solid transparent;font-size:14px}
nav a.on{color:var(--ink);border-color:var(--accent);font-weight:600}
header.top nav{position:relative;flex-wrap:nowrap;align-items:center;gap:0 14px}
header.top nav>a{white-space:nowrap;flex:0 0 auto}
.nav-more{position:relative;flex:0 0 auto}
.nav-more>summary{list-style:none;cursor:pointer;color:var(--muted);min-height:44px;display:inline-flex;align-items:center;gap:4px;border-bottom:2px solid transparent;font-size:14px;white-space:nowrap;user-select:none}
.nav-more>summary::-webkit-details-marker{display:none}
.nav-more>summary::after{content:'\\25BE';font-size:11px;line-height:1}
.nav-more[open]>summary::after{content:'\\25B4'}
.nav-more>summary.on{color:var(--ink);border-color:var(--accent);font-weight:600}
.nav-more-list{position:absolute;top:calc(100% + 1px);left:0;min-width:184px;max-width:min(240px,calc(100vw - 32px));max-height:min(480px,calc(100vh - 110px));max-height:min(480px,calc(100dvh - 110px));overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch;background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:4px 0;box-shadow:0 10px 28px rgba(0,0,0,.18);z-index:60;display:flex;flex-direction:column}
.nav-more-list a{color:var(--muted);text-decoration:none;min-height:44px;padding:0 14px;display:flex;align-items:center;font-size:14px;white-space:nowrap;border-bottom:none}
.nav-more-list a:hover,.nav-more-list a:focus-visible{background:color-mix(in srgb,var(--accent) 10%,transparent);color:var(--ink)}
.nav-more-list a.on{color:var(--ink);font-weight:600;background:color-mix(in srgb,var(--accent) 14%,transparent);border-bottom:none}
@media (max-width:480px){header.top nav{gap:0 9px}header.top nav>a,.nav-more>summary{font-size:13px}.nav-more{margin-left:auto}.nav-more>summary{max-width:86px;overflow:hidden;text-overflow:ellipsis}.nav-more-list{left:auto;right:0}}
main{display:flex;flex-direction:column;gap:32px;padding-top:16px}
h1{font-size:25px;font-weight:600;line-height:1.2;margin:0;text-wrap:balance}
h2{font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:0 0 8px}
h3{font-size:20px;font-weight:600;line-height:1.25;margin:0;text-wrap:balance;overflow-wrap:anywhere}
p{margin:0}
a{color:var(--accent);display:inline-flex;align-items:center;min-height:44px}
.muted{color:var(--muted)}
.small{font-size:14px}
.mono{font-family:var(--mono);font-size:.9em}
.stack{display:flex;flex-direction:column;gap:12px}
.card{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:16px;min-width:0;display:flex;flex-direction:column;gap:12px}
.card.yours{border-left:4px solid var(--wait)}
.meta{font-size:14px;color:var(--muted);display:flex;flex-wrap:wrap;gap:0 12px;align-items:center}
.meta a,.chips a,.chips summary,a.tap{display:inline-flex;align-items:center;min-height:44px}
.against,.skipped{background:var(--wait-bg);border-radius:8px;padding:12px;overflow-wrap:anywhere}
.previews{display:flex;flex-wrap:wrap;gap:8px}
.preview-warn{flex-basis:100%;margin:0;padding:8px 10px;border-radius:8px;background:var(--wait-bg);color:var(--wait);font-size:13px;font-weight:600;overflow-wrap:anywhere}
a.preview-btn{display:inline-flex;align-items:center;justify-content:space-between;gap:8px;min-height:48px;padding:10px 14px;border-radius:8px;border:1px solid var(--accent);background:var(--accent-soft);color:var(--ink);font-weight:600;text-decoration:none;overflow-wrap:anywhere;flex:1 1 11rem;min-width:0}
a.preview-btn.preview-changed{border-color:var(--wait);background:var(--wait-bg)}
a.preview-btn:hover{background:var(--accent);color:var(--accent-ink)}
a.preview-btn:hover .preview-go,a.preview-btn:hover .preview-url{color:var(--accent-ink)}
.preview-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 auto}
.preview-url{font-family:var(--mono);font-size:12px;font-weight:400;color:var(--muted);overflow-wrap:anywhere;word-break:break-word}
.preview-go{color:var(--accent);font-weight:700;flex-shrink:0}
ol.limits{margin:0;padding-left:1.4em}ol.limits li{margin:6px 0;overflow-wrap:anywhere}.answer{background:var(--ok-bg);border-radius:8px;padding:8px 10px;margin-top:4px}.answer .lab{color:var(--ok)}
.lab{display:block;font-size:13px;font-weight:600;color:var(--wait);letter-spacing:.02em}
.opts{display:flex;flex-direction:column;gap:8px}
button{font:inherit;border-radius:8px;border:1px solid var(--line);background:var(--surface);color:var(--ink);padding:10px 16px;min-height:48px;cursor:pointer;text-align:left}
.opts button{width:100%;overflow-wrap:anywhere}
button.rec{border-color:var(--accent);background:var(--accent-soft)}
button .tag{display:block;font-size:13px;font-weight:600;color:var(--accent);letter-spacing:.06em}
button .eff{display:block;font-size:13px;color:var(--wait);font-weight:600;margin-top:2px}
button.go{background:var(--accent);color:var(--accent-ink);border-color:var(--accent);font-weight:600;text-align:center}
button.quiet{color:var(--muted);min-height:44px}
button:focus-visible,a:focus-visible,textarea:focus-visible,input:focus-visible,select:focus-visible,summary:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
button:disabled{opacity:.6}
textarea,input[type=text],select{font:inherit;width:100%;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink);padding:10px 12px;min-height:44px}
textarea{resize:vertical;min-height:48px}
label{font-size:14px;color:var(--muted);display:block;margin-bottom:4px}
form.card label{margin-top:4px}
.confirm{display:flex;flex-direction:column;gap:8px}
.aud-banner{border-radius:8px;padding:10px 12px;font-size:14px;border:1px solid var(--line);overflow-wrap:anywhere}
.aud-banner.aud-house{background:var(--bg);color:var(--muted);border-color:var(--line)}
.aud-banner.aud-shared{background:#10303a;color:#e9edf4;border-color:#63e0c8}
.aud-btns{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.aud-btn{min-height:44px;padding:10px 12px;text-align:center;font-weight:600;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink)}
.aud-btn.aud-home.on{background:var(--surface);border:2px solid var(--accent)}
.aud-btn.aud-both.on{background:#1c6f78;border:2px solid #63e0c8;color:#fff}
form.card.is-shared-note{border-color:#63e0c8}
.sending{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:center;background:var(--accent-soft);border-radius:8px;padding:8px 12px}
.err{color:var(--bad);font-size:14px}
.chips{display:flex;flex-wrap:wrap;gap:0 16px;font-size:14px;align-items:flex-start}
.chips details{min-width:0}.chips details a{display:flex;overflow-wrap:anywhere}
.chips .when{display:inline-block;overflow-wrap:anywhere}
.chips .tlinks{display:inline-block;overflow-wrap:anywhere;padding:10px 0}.chips .tlinks a{display:inline;min-height:0;font-weight:600;padding:8px 2px;margin:-8px -2px}
dd a.tap{display:flex}
summary{cursor:pointer;color:var(--accent)}
ul.day{margin:4px 0 0;padding-left:20px}ul.day li{margin:2px 0;overflow-wrap:anywhere}
ul.rows{list-style:none;margin:0;padding:0;background:var(--surface);border:1px solid var(--line);border-radius:12px}
ul.rows li{padding:4px 16px;border-top:1px solid var(--line);display:flex;flex-wrap:wrap;gap:0 12px;align-items:center;min-width:0;min-height:48px}
ul.rows li:first-child{border-top:0}
ul.rows .t{flex:1 1 14rem;min-width:0;overflow-wrap:anywhere}
ul.rows .t a{display:inline-flex;min-height:44px;align-items:center}
ul.rows .sub{flex-basis:100%;font-size:14px;color:var(--muted);padding-bottom:8px;overflow-wrap:anywhere}
.pill{font-size:13px;font-weight:600;padding:2px 8px;border-radius:999px;background:var(--bg);color:var(--muted);border:1px solid var(--line);white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}
.pill.wait{background:var(--wait-bg);color:var(--wait);border-color:transparent}.pill.hold{background:var(--hold-bg);color:var(--hold);border-color:transparent}
.pill.bad{background:var(--bad-bg);color:var(--bad);border-color:transparent}.pill.ok{background:var(--ok-bg);color:var(--ok);border-color:transparent}
.calm{background:var(--ok-bg);color:var(--ok);border-radius:12px;padding:12px 16px}
.warn{background:var(--bad-bg);color:var(--bad);border-radius:12px;padding:12px 16px}
figure.media{margin:0;display:grid;gap:4px}figure.media img,figure.media video{max-width:100%;max-height:70vh;border-radius:8px;border:1px solid var(--line);background:#000;display:block}
figure.media img{background:none}figure.media audio{width:100%}figure.media p{margin:0}
.talk{border-left:3px solid var(--line);padding-left:12px;display:grid;gap:6px;overflow-wrap:anywhere}.talk p{margin:0}
.said{display:flex;flex-direction:column;gap:2px;min-width:0}
.said:has(>details.note-more[open])>.talk-preview{display:none}
details.note-more>summary{min-height:44px;display:inline-flex;align-items:center;gap:6px;font-size:14px;font-weight:600;width:fit-content;list-style:none}
details.note-more>summary::-webkit-details-marker{display:none}
details.note-more>summary::before{content:'\\25B8';font-size:12px}
details.note-more[open]>summary::before{content:'\\25BE'}
details.note-more[open]>summary .more-open,details.note-more:not([open])>summary .more-close{display:none}
.talk-full{margin-top:2px;overflow-wrap:anywhere}
.opts button.follow{border:0;background:none;padding:8px 0;text-align:left;text-decoration:underline}
.strip{background:var(--ok-bg);border-radius:12px;padding:8px 16px;overflow-wrap:anywhere}
.strip a{display:inline-flex;min-height:44px;align-items:center}
.tally{display:flex;flex-wrap:wrap;gap:4px;align-items:center;font-size:14px;color:var(--muted)}
.tally i{width:11px;height:11px;border-radius:3px;border:1px solid var(--muted);display:inline-block}.tally i.d{background:var(--ok);border-color:var(--ok)}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:12px}
.proj{text-decoration:none;color:inherit;gap:4px;display:flex;align-items:stretch}.proj b{overflow-wrap:anywhere}.proj span{font-size:14px;color:var(--muted)}
dl.kv{display:grid;grid-template-columns:minmax(0,7rem) minmax(0,1fr);gap:4px 12px;margin:0}
dl.kv dt{color:var(--muted);font-size:14px;padding-top:2px}dl.kv dd{margin:0;overflow-wrap:anywhere}
.at{white-space:nowrap}
ol.log{list-style:none;margin:0;padding:0}
ol.log li{padding:8px 0;border-top:1px solid var(--line);overflow-wrap:anywhere}
ol.log li:first-child{border-top:0}
details.more>summary{min-height:44px;display:flex;align-items:center}
code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.92em;background:var(--line);border-radius:4px;padding:0 4px}
label.hush{display:flex;align-items:center;gap:8px;min-height:44px;font-size:14px;color:var(--muted)}label.hush input{width:20px;height:20px;flex:none}
.fresh{position:fixed;left:0;right:0;bottom:0;padding:10px max(16px,env(safe-area-inset-right,0px)) calc(10px + env(safe-area-inset-bottom,0px)) max(16px,env(safe-area-inset-left,0px));background:var(--surface);border-top:1px solid var(--line);display:flex;align-items:center;justify-content:space-between;gap:12px;z-index:5;font-size:14px}
.fresh button{min-height:44px;flex:none}
.filters .pick{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:4px 12px}.filters .pick>div{min-width:0}
.filters .find{display:flex;gap:8px}.filters .find input{flex:1 1 auto;min-width:0}.filters .find button{flex:none}
a.ref{display:inline;min-height:0;font-weight:600;padding:8px 2px;margin:-8px -2px}
a.url{display:inline;min-height:0;padding:8px 2px;margin:-8px -2px;overflow-wrap:anywhere;word-break:break-word}
.num{font-family:var(--mono);font-size:13px;font-weight:600;color:var(--ink);background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:1px 6px;white-space:nowrap}
.meta a.num{min-height:0;display:inline-block;text-decoration:none}
ol.log li:target,article.card:target{outline:2px solid var(--accent);outline-offset:2px;border-radius:8px}
ol.log li,article.card{scroll-margin-top:12px}
.files{border:1px solid var(--accent);background:var(--accent-soft);border-radius:8px;padding:12px;display:flex;flex-direction:column;gap:12px;min-width:0}
.files .lab{color:var(--accent)}
.file{display:flex;flex-wrap:wrap;gap:4px 12px;align-items:center;min-width:0}
.file .open{flex:1 1 12rem;min-width:0;display:flex;flex-direction:column;align-items:flex-start;justify-content:center;min-height:48px;padding:8px 12px;border:1px solid var(--accent);border-radius:8px;background:var(--surface);text-decoration:none;overflow-wrap:anywhere}
.file .open b{color:var(--ink);font-weight:600}
figure.media .name{font-weight:600;color:var(--ink);overflow-wrap:anywhere}
ul.toc li{padding:0 16px 8px}ul.toc a{min-height:44px;display:flex;align-items:center;overflow-wrap:anywhere}
body.wide main,body.wide header.top{max-width:1280px}
.canvas-bar{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center}
.canvas-bar label{margin:0;white-space:nowrap}
.canvas-bar select{width:auto;min-width:12rem;flex:0 1 18rem}
.canvas-frame{width:100%;height:calc(100dvh - 190px);min-height:480px;border:1px solid var(--line);border-radius:12px;background:var(--surface);display:block}
.renew-step{display:flex;flex-direction:column;gap:10px}
.view-tabs{display:flex;flex-wrap:wrap;gap:8px}
.view-tabs a.tab{min-height:44px;padding:8px 14px;border-radius:999px;border:1px solid var(--line);background:var(--surface);color:var(--muted);text-decoration:none;font-size:14px;font-weight:600}
.view-tabs a.tab.on{border-color:var(--accent);background:var(--accent-soft);color:var(--ink)}
.defer-bar{background:var(--wait-bg);border-radius:8px;padding:10px 12px;display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center;justify-content:space-between}
.defer-bar .small{flex:1 1 12rem;min-width:0;overflow-wrap:anywhere}
.defer-bar button{min-height:44px;flex:0 0 auto}
.defer-box{background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:12px;display:flex;flex-direction:column;gap:8px}
.defer-presets{display:flex;flex-wrap:wrap;gap:8px}
.defer-presets button{min-height:44px;flex:1 1 6.5rem;text-align:center}
.defer-row{display:flex;flex-wrap:wrap;gap:8px;align-items:stretch}
.defer-row input[type=date],.defer-row input[type=text]{flex:1 1 10rem;min-width:0;min-height:44px;font:inherit;border:1px solid var(--line);border-radius:8px;background:var(--surface);color:var(--ink);padding:8px 10px}
.defer-row button{min-height:44px;flex:0 0 auto;text-align:center}
.listen-strip{background:var(--accent-soft);border:1px solid var(--accent);border-radius:12px;padding:8px 14px;display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px}
.listen-strip .listen-title{flex:1 1 11rem;min-width:0;min-height:44px;display:inline-flex;align-items:center;color:var(--ink);text-decoration:none;font-weight:600;overflow-wrap:anywhere}
.listen-strip .listen-title:hover{text-decoration:underline}
.listen-strip .listen-play,.listen-strip a.listen-go{min-height:44px;padding:8px 16px;flex:0 0 auto;border-radius:8px;font-weight:600;text-decoration:none}
.listen-strip a.listen-go{background:var(--accent);color:var(--accent-ink);display:inline-flex;align-items:center;justify-content:center}
.listen-strip audio.listen-audio{width:100%;min-height:44px}
.doc-bar{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center;justify-content:space-between}
a.doc-back{display:inline-flex;align-items:center;min-height:44px;padding:8px 14px;border-radius:8px;border:1px solid var(--accent);background:var(--accent-soft);color:var(--ink);font-weight:600;text-decoration:none}
a.doc-back:hover{background:var(--accent);color:var(--accent-ink)}
.doc-body{min-width:0;max-width:100%;overflow-wrap:anywhere}
.doc-md{gap:10px}
.doc-md .col-md-h{margin:8px 0 2px;line-height:1.25;color:var(--ink);font-weight:600;text-transform:none;letter-spacing:0;overflow-wrap:anywhere}
.doc-md .col-md-h1{font-size:22px}.doc-md .col-md-h2{font-size:19px}.doc-md .col-md-h3{font-size:17px}.doc-md .col-md-h4,.doc-md .col-md-h5,.doc-md .col-md-h6{font-size:15px;color:var(--muted)}
.doc-md p{margin:0;overflow-wrap:anywhere}
.doc-md a{display:inline;min-height:0;text-decoration:underline;overflow-wrap:anywhere}
.doc-md ul.col-md-ul,.doc-md ol.col-md-ol{margin:0;padding-left:1.4em;display:flex;flex-direction:column;gap:4px}
.doc-md li{overflow-wrap:anywhere}
.doc-md blockquote.col-md-q{margin:0;padding:4px 0 4px 12px;border-left:3px solid var(--accent);color:var(--muted);overflow-wrap:anywhere}
.doc-md pre.col-md-pre,.doc-txt{margin:0;padding:12px;border-radius:8px;background:var(--bg);border:1px solid var(--line);font:400 14px/1.5 var(--mono);max-width:100%;overflow-x:auto}
.doc-md pre.col-md-pre code{background:none;padding:0;font-size:inherit;white-space:pre}
.doc-txt{white-space:pre-wrap;overflow-wrap:anywhere}
.doc-txt a.url{padding:4px 0;margin:-4px 0}
.doc-md hr.col-md-hr{border:0;border-top:1px solid var(--line);margin:4px 0}
.doc-md .col-md-table-wrap{max-width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch;border:1px solid var(--line);border-radius:8px}
.doc-md table.col-md-table{border-collapse:collapse;width:100%;font-size:14px}
.doc-md table.col-md-table th,.doc-md table.col-md-table td{padding:8px 10px;border-bottom:1px solid var(--line);border-right:1px solid var(--line);text-align:left;vertical-align:top;overflow-wrap:anywhere}
.doc-md table.col-md-table th:last-child,.doc-md table.col-md-table td:last-child{border-right:0}
.doc-md table.col-md-table tr:last-child td{border-bottom:0}
.doc-md table.col-md-table th{background:var(--bg);font-weight:600}
.doc-frame{width:100%;height:calc(100dvh - 220px);min-height:460px;border:1px solid var(--line);border-radius:12px;background:#fff;display:block}
.doc-notice{margin:0;padding:10px 14px;border-radius:10px;border:1px solid var(--line);background:var(--surface);color:var(--muted);font-size:14px;overflow-wrap:anywhere}
.doc-notice a{display:inline;min-height:0;text-decoration:underline;color:var(--ink);font-weight:600}
.crew-bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.crew-card-head{display:flex;align-items:flex-start;gap:12px;min-width:0}
.crew-portraits{display:flex;gap:8px;flex:none}
.crew-av{width:64px;height:64px;border-radius:12px;overflow:hidden;border:1px solid var(--line);background:var(--bg);display:flex;flex-direction:column;align-items:center;justify-content:center;font-weight:700;color:var(--muted);flex:none}
.crew-av img{width:100%;height:100%;object-fit:cover;display:block}
.crew-av-wrap{display:flex;flex-direction:column;align-items:center;gap:3px}
.crew-av-cap{font-size:.72rem;color:var(--muted)}
.crew-info{min-width:0;flex:1 1 auto;display:flex;flex-direction:column;gap:4px}
.crew-bio{margin:2px 0 0;color:var(--muted);font-size:.9rem;overflow-wrap:anywhere}
.crew-tickets{margin-top:4px}
.crew-tickets summary{min-height:44px;display:inline-flex;align-items:center;cursor:pointer;color:var(--muted);font-size:.9rem;font-weight:600}
${PASTE_CSS}
.bg-cover{position:fixed;inset:0;z-index:9999;background:var(--bg,#121212);color:var(--ink,#f2f2f2);display:flex;align-items:center;justify-content:center;padding:24px;text-align:center}
.bg-cover[hidden]{display:none}
.bg-cover-box{max-width:26rem;display:grid;gap:12px;justify-items:center}
`;

const JS = `
/* T251: keep what he is reading in place when the page reloads after a send or redraws under him. A mark is the
   innermost id'd element or card on screen, keyed with its tag so an ask's card is never confused with the log line
   that takes its id once answered; a wrapper that holds marks is skipped, since its top does not move. */
const SEL='main [id],main [data-card]';
function key(e){return e.id?'#'+e.id+'@'+e.tagName:(e.dataset.path?e.dataset.path+'|'+(e.dataset.approval||''):'')}
function marks(){const out=[];for(const e of document.querySelectorAll(SEL)){const k=key(e);if(!k)continue;const r=e.getBoundingClientRect();
if(r.bottom<=0||r.height<=0)continue;if([...e.querySelectorAll(SEL)].some((c)=>c.getBoundingClientRect().height>0))continue;out.push([k,r.top]);if(out.length>=8)break}return out}
function find(k){if(k.charAt(0)==='#'){const i=k.lastIndexOf('@'),e=document.getElementById(k.slice(1,i));return e&&e.tagName===k.slice(i+1)?e:null}
const i=k.indexOf('|'),p=k.slice(0,i),a=k.slice(i+1);for(const e of document.querySelectorAll('main [data-card]'))if(e.dataset.path===p&&(e.dataset.approval||'')===a)return e;return null}
function hold(ms){for(const m of ms){const e=find(m[0]);if(e&&e.getBoundingClientRect().height>0){scrollBy(0,e.getBoundingClientRect().top-m[1]);return true}}return false}
function held(){try{const h=JSON.parse(sessionStorage.getItem('muster-hold')||'null');return h&&Date.now()-h.t<15000?h:null}catch(e){return null}}
function retHeld(){try{const h=JSON.parse(sessionStorage.getItem('muster-return')||'null');return h&&Date.now()-h.t<1800000?h:null}catch(e){return null}}
function isStationPage(){return !!(document.body&&document.body.dataset.station==='1')}
${CLIENT_PASTE_JS}
function ticketUploadPath(path){const m=/^\\/api\\/tickets\\/([^/]+)\\//.exec(String(path||''));return m?'/api/tickets/'+m[1]+'/upload':''}
function bindPasteBoxes(scope){if(isStationPage())return;(scope||document).querySelectorAll('textarea').forEach((ta)=>{const f=ta.closest('form[data-intake],form[data-post="/api/tickets"],form[data-post^="/api/tickets/"]');const c=ta.closest('[data-card]');if(!f&&!(c&&ticketUploadPath(c.dataset.path)))return;if(ta.required)ta.dataset.origReq='1';attachPasteTray(ta,{isStation:isStationPage,onChange:(items)=>{if(ta.dataset.origReq==='1')ta.required=items.length===0}})})}
function clearPasteTrays(scope){(scope||document).querySelectorAll('textarea').forEach((ta)=>{if(ta._pasteTray)ta._pasteTray.clear()})}
function clearStoredDrafts(includeReturn){try{for(const k of Object.keys(sessionStorage))if(k.indexOf('muster-col-draft:')===0||k.indexOf('muster-note-draft:')===0||(includeReturn&&k==='muster-return'))sessionStorage.removeItem(k)}catch(e){}if(includeReturn){try{for(const k of Object.keys(localStorage))if(k.indexOf('muster:report-reply:')===0)localStorage.removeItem(k)}catch(e){}}}
function draftKey(ta){if(!ta||ta.tagName!=='TEXTAREA')return '';const c=ta.closest('[data-card]');if(c)return 'muster-note-draft:'+location.pathname+location.search+'|c|'+key(c);const f=ta.closest('form[data-post]');if(f)return 'muster-note-draft:'+location.pathname+location.search+'|f|'+(f.dataset.post||'')+'|'+(ta.id||ta.name||'text');const fi=ta.closest('form[data-intake]');if(fi)return 'muster-note-draft:'+location.pathname+location.search+'|i|'+(ta.id||ta.name||'text');return ''}
function saveDraft(ta){if(isStationPage())return;const k=draftKey(ta);if(!k)return;try{if(ta.value)sessionStorage.setItem(k,ta.value);else sessionStorage.removeItem(k)}catch(e){}}
function clearDraft(scope){if(!scope)return;scope.querySelectorAll('textarea').forEach((ta)=>{const k=draftKey(ta);if(k)try{sessionStorage.removeItem(k)}catch(e){}})}
function restoreDrafts(){if(isStationPage()){clearStoredDrafts(false);return}document.querySelectorAll('textarea').forEach((ta)=>{const k=draftKey(ta);if(!k||ta.value)return;try{const v=sessionStorage.getItem(k);if(v){ta.value=v;grow(ta)}}catch(e){}})}
function again(){try{if(location.hash)history.replaceState(history.state,'',location.pathname+location.search);
sessionStorage.setItem('muster-hold',JSON.stringify({u:location.pathname+location.search,y:scrollY,m:marks(),t:Date.now()}));history.scrollRestoration='manual'}catch(e){}location.reload()}
(function(){const h=held();try{sessionStorage.removeItem('muster-hold')}catch(e){}const rh=!h?retHeld():null;const u=location.pathname+location.search;
const use=h&&h.u===u&&!location.hash?h:(rh&&rh.u===u?rh:null);if(rh&&rh.u===u)try{sessionStorage.removeItem('muster-return')}catch(e){}
if(!use)return;
if(!hold(use.m||[]))scrollTo(0,use.y||0);let at=scrollY,moved=false;addEventListener('scroll',()=>{if(Math.abs(scrollY-at)>2)moved=true},{passive:true});
addEventListener('load',()=>{if(!moved){hold(use.m||[]);at=scrollY}})})();
addEventListener('pagehide',()=>{if(!held())try{history.scrollRestoration='auto'}catch(e){}});
function hushOn(card){const h=document.getElementById('hush');if(h&&h.checked)return true;const c=card&&card.querySelector('input.hushbox');return !!(c&&c.checked)}
async function post(path, body, keep, card){if(hushOn(card))body=Object.assign({},body||{},{quiet:true});
const r=await fetch(path,{method:'POST',keepalive:!!keep,headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{})});
let j={};try{j=await r.json()}catch(e){}if(!r.ok)throw new Error(j.message||('refused ('+r.status+')'));return j}
function say(card,msg){const e=card.querySelector('.err');if(e){e.textContent=msg;e.hidden=!msg}}
function pick(card,b){const kind=card.dataset.kind,ta=card.querySelector('textarea'),note=(ta&&ta.value)||'';say(card,'');
if(kind==='check'&&b.dataset.pick==='fail'&&!note.trim()){say(card,'Say what is not right, so the seat knows what to change.');return}
const body=kind==='approval'?{approval:card.dataset.approval,choice:b.dataset.pick,note:note}:{pass:b.dataset.pick==='pass',evidence:note};
const opts=card.querySelector('.opts'),bar=card.querySelector('.sending'),what=bar.querySelector('.what');let n=5;
const eff=b.dataset.effect?' ('+b.dataset.effect+')':'';
opts.hidden=true;bar.hidden=false;const tick=()=>{what.textContent='Sending "'+b.dataset.label+'"'+eff+' in '+n+' s.'};tick();
card._send=async(keep)=>{clearInterval(card._t);card._send=null;what.textContent='Sending...';
if(keep){clearDraft(card);post(card.dataset.path,body,true,card).catch(()=>{});return}
try{const tray=ta&&ta._pasteTray,up=ticketUploadPath(card.dataset.path);if(tray&&tray.hasPending()&&up){card._keepSend=()=>{clearDraft(card);post(card.dataset.path,body,true,card).catch(()=>{})};what.textContent='Uploading pictures...';await tray.uploadAll(up,{quiet:hushOn(card)});what.textContent='Sending...'}card._keepSend=null;await post(card.dataset.path,body,false,card);if(tray)tray.clear();clearDraft(card);again()}catch(e){card._keepSend=null;bar.hidden=true;opts.hidden=false;say(card,e.message+' Your choice was not sent.')}};
card._t=setInterval(()=>{n-=1;if(n<=0)card._send();else tick()},1000)}
function undo(card){clearInterval(card._t);card._send=null;card._keepSend=null;card.querySelector('.sending').hidden=true;card.querySelector('.opts').hidden=false}
addEventListener('pagehide',()=>{document.querySelectorAll('[data-card]').forEach((c)=>{if(c._send)c._send(true);else if(c._keepSend){const fn=c._keepSend;c._keepSend=null;fn()}})});
document.addEventListener('click',async(ev)=>{if(ev.target.closest('a.url')){ev.stopPropagation();return}
const fl=ev.target.closest('a[data-file-view]');if(fl){try{const here=location.pathname+location.search;sessionStorage.setItem('muster-return',JSON.stringify({u:here,y:scrollY,m:marks(),t:Date.now()}))}catch(e){}return}
const b=ev.target.closest('button');if(!b)return;const card=b.closest('[data-card]');
if(b.dataset.fresh!==undefined){fresh(true);return}
if(b.dataset.listenPlay){const strip=b.closest('.listen-strip');const au=strip&&strip.querySelector('audio.listen-audio');const src=b.dataset.listenPlay;
if(au&&typeof src==='string'&&src.indexOf('/reports/')===0){if(!au.getAttribute('src')){au.src=src;au.hidden=false;
au.addEventListener('play',()=>{b.textContent='Pause'});au.addEventListener('pause',()=>{b.textContent='Play'});au.addEventListener('ended',()=>{b.textContent='Play'});
if(b.dataset.listenKey)fetch('/api/reports/opened',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key:b.dataset.listenKey})}).catch(()=>{})}
if(au.paused){au.play().catch(()=>{})}else{au.pause()}}return}
if(b.dataset.renewStart){const rc=b.closest('[data-renew-box]');if(!rc)return;say(rc,'');b.disabled=true;const orig=b.textContent;b.textContent='Starting...';rc.classList.add('renew-active');
try{const r=await fetch('/api/claude-auth/'+encodeURIComponent(b.dataset.renewStart)+'/start',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
let j={};try{j=await r.json()}catch(e){}if(!r.ok||!j.ok)throw new Error(j.message||('refused ('+r.status+')'));
if(typeof j.url!=='string'||j.url.indexOf('https://claude.ai/oauth/authorize?')!==0)throw new Error('Invalid sign-in link returned.');
rc.dataset.attemptId=j.attemptId||'';const lnk=rc.querySelector('.renew-link');if(lnk)lnk.href=j.url;
const mode=rc.querySelector('.renew-mode');if(mode){mode.textContent=j.wasSignedOut?'Box was signed out before this attempt: signing in will accept any Claude account.':'Renewal checks that sign-in stays on the same Claude account.';mode.hidden=false}
const step=rc.querySelector('.renew-step');if(step)step.hidden=false;const sWrap=rc.querySelector('.renew-start-wrap');if(sWrap)sWrap.hidden=true;
const inp=rc.querySelector('.renew-code');if(inp)inp.value='';b.disabled=false;b.textContent=orig}
catch(e){rc.classList.remove('renew-active');b.disabled=false;b.textContent=orig;say(rc,e.message)}return}
if(b.dataset.renewComplete){const rc=b.closest('[data-renew-box]');if(!rc)return;say(rc,'');const inp=rc.querySelector('.renew-code');const code=((inp&&inp.value)||'').trim();
if(!code){say(rc,'Paste the code from Anthropic first.');if(inp)inp.focus();return}
if(inp)inp.value='';b.disabled=true;const orig=b.textContent;b.textContent='Finishing...';const box=b.dataset.renewComplete;const attemptId=rc.dataset.attemptId||'';
try{const r=await fetch('/api/claude-auth/'+encodeURIComponent(box)+'/complete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({attemptId:attemptId,code:code})});
let j={};try{j=await r.json()}catch(e){}if(!r.ok||!j.ok)throw new Error(j.message||('refused ('+r.status+')'));
if(j.loggedIn!==true||typeof j.expiresAt!=='number'||!isFinite(j.expiresAt))throw new Error('Sign-in did not verify a new expiry date.');
rc.classList.remove('renew-active');const st=document.createElement('div');st.className='strip';st.setAttribute('role','status');
const exp=new Date(j.expiresAt).toISOString().replace('T',' ').slice(0,16)+'Z';
const bb=document.createElement('b');bb.textContent=box;
if(j.wasSignedOut){st.append('Signed in Claude on ',bb,' (started signed out; any account accepted) \u00b7 expires '+exp)}
else{st.append('Renewed Claude sign-in on ',bb,' (same account verified) \u00b7 expires '+exp)}
rc.replaceWith(st)}
catch(e){b.disabled=false;b.textContent=orig;const step=rc.querySelector('.renew-step');const sWrap=rc.querySelector('.renew-start-wrap');
if(step)step.hidden=true;if(sWrap)sWrap.hidden=false;delete rc.dataset.attemptId;rc.classList.remove('renew-active');say(rc,e.message)}return}
if(b.dataset.renewCancel){const rc=b.closest('[data-renew-box]');if(!rc)return;say(rc,'');const box=b.dataset.renewCancel;const attemptId=rc.dataset.attemptId||'';
delete rc.dataset.attemptId;rc.classList.remove('renew-active');const step=rc.querySelector('.renew-step');const sWrap=rc.querySelector('.renew-start-wrap');const inp=rc.querySelector('.renew-code');
if(inp)inp.value='';if(step)step.hidden=true;if(sWrap)sWrap.hidden=false;
fetch('/api/claude-auth/'+encodeURIComponent(box)+'/cancel',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({attemptId:attemptId})}).catch(()=>{});return}
if(b.dataset.attach){const pickFile=document.createElement('input');pickFile.type='file';pickFile.multiple=true;pickFile.onchange=async()=>{const fs=[...pickFile.files];if(!fs.length)return;
b.disabled=true;const label=b.dataset.label||b.textContent;b.dataset.label=label;let n=0;
try{for(const f of fs){n+=1;b.textContent='Sending '+n+' of '+fs.length+'...';
const r=await fetch(b.dataset.attach+'?name='+encodeURIComponent(f.name)+(hushOn(card)?'&quiet=1':''),{method:'POST',headers:{'Content-Type':f.type||'application/octet-stream'},body:f});
let j={};try{j=await r.json()}catch(e){}if(!r.ok)throw new Error(f.name+': '+(j.message||('refused ('+r.status+')')))}
b.textContent='Added '+fs.length+(fs.length===1?' file':' files')+'. Add another';b.disabled=false;fresh(false)}
catch(e){line(b,e.message+(n>1?' ('+(n-1)+' sent before it)':''));b.disabled=false;b.textContent=label}};pickFile.click();return}
if(b.dataset.pick!==undefined&&card){pick(card,b);return}
if(b.dataset.undo!==undefined&&card){undo(card);return}
if(b.dataset.deferOpen!==undefined&&card){const box=card.querySelector('.defer-box');if(box){say(card,'');box.hidden=false;b.hidden=true}return}
if(b.dataset.deferClose!==undefined&&card){const box=card.querySelector('.defer-box');const trig=card.querySelector('[data-defer-open]');if(box){box.querySelectorAll('input').forEach((i)=>{i.value=''});box.hidden=true}if(trig)trig.hidden=false;say(card,'');return}
if(b.dataset.deferClear&&card){say(card,'');b.disabled=true;
try{await post(b.dataset.deferClear,{approval:card.dataset.approval,clear:true},false,card);again()}catch(e){b.disabled=false;say(card,e.message)}return}
if((b.dataset.deferPreset||b.dataset.deferDate!==undefined||b.dataset.deferWhen!==undefined)&&card){const box=card.querySelector('.defer-box');say(card,'');
const body={approval:card.dataset.approval};
if(b.dataset.deferPreset){body.preset=b.dataset.deferPreset}
else if(b.dataset.deferDate!==undefined){const di=box&&box.querySelector('input.defer-date');const v=((di&&di.value)||'').trim();if(!v){say(card,'Pick a date first.');if(di)di.focus();return}body.date=v}
else{const wi=box&&box.querySelector('input.defer-when');const v=((wi&&wi.value)||'').trim();if(!v){say(card,'Say when to bring it back (for example "a quiet hour").');if(wi)wi.focus();return}body.when=v}
const btns=box?[...box.querySelectorAll('button')]:[b];btns.forEach((x)=>{x.disabled=true});
try{await post(box.dataset.deferPath,body,false,card);again()}catch(e){btns.forEach((x)=>{x.disabled=false});say(card,e.message)}return}
if(b.dataset.follow&&card){const ta=card.querySelector('textarea');const text=(ta.value||'').trim();const tray=ta&&ta._pasteTray;const hasPics=!!(tray&&tray.hasPending());say(card,'');
if(!text&&!hasPics){say(card,'Write the follow-up first. It is sent as a note and decides nothing.');ta.focus();return}
const body={text:text};if(b.dataset.about)body.about=b.dataset.about;
b.disabled=true;try{const up=ticketUploadPath(b.dataset.follow);if(hasPics&&up)await tray.uploadAll(up,{quiet:hushOn(card)});if(text)await post(b.dataset.follow,body,false,card);if(tray)tray.clear();clearDraft(card);again()}catch(e){say(card,e.message+' Your follow-up was not sent.');b.disabled=false}return}
if(b.dataset.reveal&&card){card.querySelector('.confirm').hidden=false;b.hidden=true;return}
if(b.classList.contains('go')&&card&&card.dataset.path&&!b.closest('form')&&!b.dataset.post&&!b.dataset.deferClear){say(card,'');b.disabled=true;const ta=card.querySelector('textarea');const note=(ta&&ta.value)||'';const tray=ta&&ta._pasteTray;
const k=card.dataset.kind;const body=k==='overturn'?{approval:card.dataset.approval,note:note}:k==='reopen'?{note:note}:{};
try{const up=ticketUploadPath(card.dataset.path);if(tray&&tray.hasPending()&&up)await tray.uploadAll(up,{quiet:hushOn(card)});await post(card.dataset.path,body,false,card);if(tray)tray.clear();clearDraft(card);again()}catch(e){say(card,e.message);b.disabled=false}return}
if(b.dataset.pkRegister!==undefined){const box=b.closest('[data-pk-add]');if(!box)return;const errEl=box.querySelector('.pk-err'),stEl=box.querySelector('.pk-status'),inp=box.querySelector('#pk-new-name');
const showErr=(m)=>{if(errEl){errEl.textContent=m;errEl.hidden=!m}};const showSt=(m)=>{if(stEl){stEl.textContent=m;stEl.hidden=!m}};
showErr('');showSt('');
if(!window.PublicKeyCredential||!navigator.credentials){showErr('This browser does not support passkeys.');return}
const name=((inp&&inp.value)||'').trim();if(!name){showErr('Enter a short name for this passkey first.');if(inp)inp.focus();return}
const b64ToBuf=(s)=>{const p=s.replace(/-/g,'+').replace(/_/g,'/');const bin=atob(p+'==='.slice((p.length+3)%4));const u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);return u};
const bufToB64=(buf)=>{const u=new Uint8Array(buf);let s='';for(let i=0;i<u.length;i++)s+=String.fromCharCode(u[i]);return btoa(s).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'')};
b.disabled=true;box.classList.add('pk-busy');
try{let stepUpToken=null;
if(b.dataset.pkStepup==='1'){showSt('Verify your fingerprint first...');
const su1=await post('/api/passkeys/stepup/start',{});
const opts=su1.options;
const assertion=await navigator.credentials.get({publicKey:{challenge:b64ToBuf(opts.challenge),rpId:opts.rpId,timeout:opts.timeout||120000,userVerification:'required',allowCredentials:(opts.allowCredentials||[]).map((c)=>({id:b64ToBuf(c.id),type:'public-key',transports:c.transports}))}});
if(!assertion)throw new Error('Fingerprint check was canceled.');
const su2=await post('/api/passkeys/stepup/finish',{attemptId:su1.attemptId,credentialId:assertion.id,response:{clientDataJSON:bufToB64(assertion.response.clientDataJSON),authenticatorData:bufToB64(assertion.response.authenticatorData),signature:bufToB64(assertion.response.signature)}});
stepUpToken=su2.stepUpToken}
showSt('Now create the new passkey on your device...');
const reg1=await post('/api/passkeys/register/start',{name:name,...(stepUpToken?{stepUpToken:stepUpToken}:{})});
const ro=reg1.options;
const cred=await navigator.credentials.create({publicKey:{challenge:b64ToBuf(ro.challenge),rp:ro.rp,user:{id:b64ToBuf(ro.user.id),name:ro.user.name,displayName:ro.user.displayName},pubKeyCredParams:ro.pubKeyCredParams,timeout:ro.timeout||120000,attestation:ro.attestation||'none',authenticatorSelection:ro.authenticatorSelection,excludeCredentials:(ro.excludeCredentials||[]).map((c)=>({id:b64ToBuf(c.id),type:'public-key',transports:c.transports}))}});
if(!cred)throw new Error('Passkey creation was canceled.');
const transports=typeof cred.response.getTransports==='function'?cred.response.getTransports():[];
showSt('Saving passkey...');
await post('/api/passkeys/register/finish',{attemptId:reg1.attemptId,response:{clientDataJSON:bufToB64(cred.response.clientDataJSON),attestationObject:bufToB64(cred.response.attestationObject),transports:transports}});
box.classList.remove('pk-busy');again()}
catch(e){box.classList.remove('pk-busy');b.disabled=false;showSt('');showErr(e&&e.message?e.message:'Passkey setup did not finish.')}return}
if(b.dataset.signout){b.disabled=true;clearStoredDrafts(true);try{await post(b.dataset.signout,{});bcPost({type:'signed_out'});wipeSignedOut()}catch(e){line(b,e.message);b.disabled=false}return}
if(b.dataset.aud){const form=b.closest('form');if(!form)return;const aud=b.dataset.aud==='shared'?'shared':'house';const inp=form.elements&&form.elements.audience;if(inp)inp.value=aud;
form.querySelectorAll('button[data-aud]').forEach((x)=>{const on=x.dataset.aud===aud;x.classList.toggle('on',on);x.setAttribute('aria-pressed',on?'true':'false')});
const bn=form.querySelector('.aud-banner');if(bn){bn.className='aud-banner '+(aud==='shared'?'aud-shared':'aud-house');bn.textContent=aud==='shared'?bn.dataset.sharedText:bn.dataset.houseText}
const ta=form.querySelector('textarea[name="text"]');if(ta){ta.maxLength=aud==='shared'?500:Number(ta.dataset.houseMax||16000)}
form.classList.toggle('is-shared-note',aud==='shared');return}
if(b.dataset.post){b.disabled=true;try{await post(b.dataset.post,JSON.parse(b.dataset.body||'{}'),false,card);again()}catch(e){if(card)say(card,e.message);else line(b,e.message);b.disabled=false}}});
function line(el,msg){let p=el.parentNode.querySelector('.err');if(!p){p=document.createElement('p');p.className='err';el.parentNode.appendChild(p)}p.textContent=msg;p.hidden=false}
document.addEventListener('submit',async(ev)=>{const f=ev.target;if(!f.matches||!f.matches('form[data-post]'))return;ev.preventDefault();const b={};
new FormData(f).forEach((v,k)=>{if(k.indexOf('.')>0){const p=k.split('.');b[p[0]]=b[p[0]]||{};b[p[0]][p[1]]=v===''?null:v}else b[k]=v===''?null:v});
if(f.dataset.check){if(b.check==='later')delete b.check;else if(b.check==='ack')b.check={kind:'human',mode:'ack'};else b.check={kind:b.check}}
const btn=f.querySelector('button[type="submit"]')||f.querySelector('button');btn.disabled=true;
const ta=f.querySelector('textarea');const tray=ta&&ta._pasteTray;const hasPics=!!(tray&&tray.hasPending());const up=ticketUploadPath(f.dataset.post);
try{
if(f.dataset.post==='/api/tickets'){
let tid=f.dataset.createdTicket||'';
const curTitle=String(b.title||'').trim(),curWhy=String(b.why||'').trim();
const isRetry=!!tid;
if(!tid){const created=await post(f.dataset.post,b,false,f);tid=(created&&created.ticket&&created.ticket.id)||'';if(tid){f.dataset.createdTicket=tid;f.dataset.createdWords=JSON.stringify({title:curTitle,why:curWhy})}}
if(hasPics&&tid){try{await tray.uploadAll('/api/tickets/'+encodeURIComponent(tid)+'/upload',{quiet:hushOn(f)})}catch(ue){throw new Error('Ticket '+tid+' is open, only the picture is missing ('+ue.message+')')}}
if(isRetry&&tid){let prev={title:'',why:''};try{prev=JSON.parse(f.dataset.createdWords||'{}')||prev}catch(_){}
const parts=[];if(curTitle&&curTitle!==(prev.title||''))parts.push(curTitle);if(curWhy&&curWhy!==(prev.why||''))parts.push(curWhy);
if(parts.length){await post('/api/tickets/'+encodeURIComponent(tid)+'/note',{text:parts.join('\\n\\n')},false,f);f.dataset.createdWords=JSON.stringify({title:curTitle,why:curWhy})}}
if(tray)tray.clear();delete f.dataset.createdTicket;delete f.dataset.createdWords;clearDraft(f);again();return}
if(hasPics&&up)await tray.uploadAll(up,{quiet:hushOn(f)});
const isNoteForm=/^\\/api\\/tickets\\/[^/]+\\/note$/.test(f.dataset.post||'');
if(!isNoteForm||(b.text&&String(b.text).trim()))await post(f.dataset.post,b,false,f);
if(tray)tray.clear();clearDraft(f);
if(hasPics){again()}else if(f.dataset.done){f.reset();const hb=f.querySelector('button[data-aud="house"]');if(hb)hb.click();const d=f.querySelector('.done');if(d){d.textContent=f.dataset.done;d.hidden=false}btn.disabled=false}else again()
}catch(e){line(btn,e.message);btn.disabled=false}});
document.addEventListener('submit',async(ev)=>{const nf=ev.target;if(!nf.matches||!nf.matches('form[data-intake]'))return;ev.preventDefault();const btn=nf.querySelector('button');btn.disabled=true;btn.textContent='Sending...';
const ta=nf.querySelector('textarea');const tray=ta&&ta._pasteTray;
try{const files=[];for(const f of nf.querySelector('[type=file]').files){if(f.size>8*1024*1024)throw new Error(f.name+' is over 8 MB');
const buf=new Uint8Array(await f.arrayBuffer());let s='';for(let i=0;i<buf.length;i+=32768)s+=String.fromCharCode.apply(null,buf.subarray(i,i+32768));
files.push({name:f.name,type:f.type||'application/octet-stream',data:btoa(s)})}
if(tray&&tray.hasPending()){const pasted=await tray.toBase64List();for(const pf of pasted)files.push(pf)}
if(files.length>10)throw new Error('At most ten files at a time');
const d=new FormData(nf);const j=await post('/api/intake',{text:d.get('text'),to:d.get('to')||'',project:d.get('project')||'',files:files});if(tray)tray.clear();clearDraft(nf);location.href='/t/'+j.ticket.id}
catch(e){line(btn,e.message);btn.disabled=false;btn.textContent='Send'}});
function grow(a){a.style.height='auto';a.style.height=Math.min(a.scrollHeight+2,Math.round(innerHeight*0.7))+'px'}
document.addEventListener('input',(ev)=>{if(ev.target.tagName==='TEXTAREA')grow(ev.target)});
document.addEventListener('input',(ev)=>{if(ev.target.tagName==='TEXTAREA')saveDraft(ev.target)});
restoreDrafts();bindPasteBoxes();
document.addEventListener('change',(ev)=>{const f=ev.target.tagName==='SELECT'&&ev.target.closest('form[data-auto]');if(f)f.submit()});
/* a link to one card (/#D12) or fold (/#put-off) opens the folds it sits in, then goes to it */
function toHash(){let e=null;try{e=document.getElementById(decodeURIComponent(location.hash.slice(1)))}catch(x){}if(!e||!location.hash)return;let shut=false;
if(e.tagName==='DETAILS'&&!e.open){e.open=true;shut=true}
for(let p=e.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS'&&!p.open){p.open=true;shut=true}if(shut)e.scrollIntoView()}
addEventListener('hashchange',toHash);toHash();
const main=document.querySelector('main');let stale=false,busy=false;
function idle(){const a=document.activeElement;if(a&&/^(TEXTAREA|INPUT|SELECT)$/.test(a.tagName))return false;
if([...document.querySelectorAll('textarea,input[type=text],input[type=date]')].some((e)=>e.value!==e.defaultValue))return false;
if([...document.querySelectorAll('input[type=checkbox]')].some((e)=>e.checked!==e.defaultChecked))return false;
if([...document.querySelectorAll('input[type=file]')].some((e)=>e.files&&e.files.length))return false;
if(document.querySelector('.paste-tray:not([hidden])'))return false;
if([...document.querySelectorAll('video,audio')].some((m)=>m.currentTime>0&&!m.ended))return false;
if(document.querySelector('.sending:not([hidden]),.confirm:not([hidden]),.defer-box:not([hidden]),.renew-active,.pk-busy'))return false;
return !document.fullscreenElement}
function bar(on){let b=document.querySelector('.fresh');if(!on){if(b)b.remove();return}if(b)return;
b=document.createElement('div');b.className='fresh';b.setAttribute('role','status');
b.innerHTML='<span>Something changed on the board. It shows when you are done here.</span><button type="button" data-fresh>Show it now</button>';document.body.appendChild(b)}
async function fresh(force){if(busy)return;if(!force&&!idle()){stale=true;bar(true);return}busy=true;
try{const r=await fetch(location.href,{headers:{Accept:'text/html'}});if(r.ok&&!r.redirected){const d=new DOMParser().parseFromString(await r.text(),'text/html');const m=d.querySelector('main');
if(m&&(d.body.dataset.b||'')!==(document.body.dataset.b||'')){if(force||idle()){again();return}stale=true;bar(true)}
else if(m&&(force||idle())){const dk=(r)=>{let i=0;return [...r.querySelectorAll('details')].map((x)=>[x,x.dataset.k||'#'+(i++)])};const open=new Set(dk(main).filter((q)=>q[0].open).map((q)=>q[1]));const ms=marks(),top=scrollY<=4;
const savedTrays=new Map(),savedTexts=new Map(),savedForms=new Map();
main.querySelectorAll('textarea').forEach((ta)=>{const k=draftKey(ta);if(!k)return;if(ta.value){saveDraft(ta);savedTexts.set(k,ta.value)}if(ta._pasteTray&&ta._pasteTray.items.length)savedTrays.set(k,ta._pasteTray.items.slice())});
main.querySelectorAll('form[data-post="/api/tickets"]').forEach((pf)=>{const ti=pf.querySelector('input[name="title"]'),wi=pf.querySelector('input[name="worker"]');savedForms.set(pf.dataset.post,{title:ti?ti.value:'',worker:wi?wi.value:'',createdTicket:pf.dataset.createdTicket||'',createdWords:pf.dataset.createdWords||''})});
main.innerHTML=m.innerHTML;main.dataset.n=m.dataset.n||'';bindPasteBoxes(main);restoreDrafts();
main.querySelectorAll('textarea').forEach((ta)=>{const k=draftKey(ta);if(!k)return;if(!ta.value&&savedTexts.has(k)){ta.value=savedTexts.get(k);grow(ta)}if(ta._pasteTray&&savedTrays.has(k))ta._pasteTray.restore(savedTrays.get(k))});
main.querySelectorAll('form[data-post="/api/tickets"]').forEach((pf)=>{const sf=savedForms.get(pf.dataset.post);if(!sf)return;const ti=pf.querySelector('input[name="title"]'),wi=pf.querySelector('input[name="worker"]');if(ti&&!ti.value&&sf.title)ti.value=sf.title;if(wi&&!wi.value&&sf.worker)wi.value=sf.worker;if(sf.createdTicket)pf.dataset.createdTicket=sf.createdTicket;if(sf.createdWords)pf.dataset.createdWords=sf.createdWords});
dk(main).forEach((q)=>{if(open.has(q[1]))q[0].open=true});/* at the very top he stays there, so a card put on top is seen; anywhere else his place is kept */if(top)scrollTo(0,0);else hold(ms);stale=false;bar(false)}else if(m){stale=true;bar(true)}}}catch(e){}busy=false}
const cg=document.querySelector('[data-canvas-guard]');
const og=document.querySelector('[data-own-screen-guard]');
const stripStationNav=()=>{document.querySelectorAll('header.top nav a[rel],header.top nav a[href="/new"],header.top nav a[href="/collection"],header.top nav a[href="/deck"],header.top nav a[href="/usage"],header.top nav a[href="/grants"]').forEach((a)=>a.remove());document.querySelectorAll('header.top nav details.nav-more').forEach((d)=>{d.removeAttribute('open');if(!d.querySelector('a')){d.remove();return}if(!d.querySelector('a.on')){const s=d.querySelector('summary');if(s){s.classList.remove('on');s.textContent='More'}}});clearStoredDrafts(true)};
document.addEventListener('click',(e)=>{document.querySelectorAll('header.top nav details.nav-more[open]').forEach((d)=>{if(!d.contains(e.target))d.removeAttribute('open')})});
document.addEventListener('keydown',(e)=>{if(e.key==='Escape')document.querySelectorAll('header.top nav details.nav-more[open]').forEach((d)=>{d.removeAttribute('open');const s=d.querySelector('summary');if(s)s.focus()})});
const stripOwnerControls=()=>{stripStationNav();clearPasteTrays(document);document.querySelectorAll('a.url').forEach((a)=>{a.replaceWith(document.createTextNode(a.textContent||''))});document.querySelectorAll('textarea').forEach((ta)=>{ta.value=''});document.querySelectorAll('[data-call-note]').forEach((n)=>{const d=n.dataset.callDay||'';n.textContent=(d?d+': ':'')+'A note from a call. Read it on your own screen.'});document.querySelectorAll('[data-defer-open],.defer-box,[data-defer-clear],[data-attach],[data-effect],form[data-post="/api/tickets"],form[data-post="/api/projects"],[data-kind="unblock"],[data-kind="reopen"],[data-kind="overturn"],[data-kind="check"] button,form[data-post$="/block"],form[data-post$="/reassign"],form[data-post$="/set"],form[data-post$="/cancel"],button[data-post$="/set"],button[data-post$="/open-reads"]').forEach((n)=>n.remove())};
const tabId='v-'+Math.random().toString(36).slice(2)+'-'+Date.now();
const bc=typeof BroadcastChannel==='function'?new BroadcastChannel('muster-session'):null;
const bcPost=(m)=>{try{if(bc)bc.postMessage(Object.assign({id:tabId},m))}catch(e){}};
if(document.body.dataset.station==='1')bcPost({type:'station'});
let es=null,stWait=false,signedOutNow=false,graceTimer=null,sawActiveHidden=false,wasHidden=!!document.hidden,bgCover=null,bgCoverMsg=null,bgCoverRetry=null,bgCheckSeq=0;
const clearBoardStorage=()=>{try{for(const st of [sessionStorage,localStorage])for(const k of Object.keys(st))if(k.indexOf('muster-')===0)st.removeItem(k)}catch(e){}};
const wipeSignedOut=()=>{if(signedOutNow)return;signedOutNow=true;closeEs();clearBoardStorage();
try{clearPasteTrays(document)}catch(e){}
try{document.querySelectorAll('iframe').forEach((f)=>{try{f.src='about:blank'}catch(e){}f.remove()})}catch(e){}
try{document.querySelectorAll('input,textarea').forEach((el)=>{el.value=''})}catch(e){}
try{document.querySelectorAll('audio,video').forEach((m)=>{try{m.pause();m.removeAttribute('src')}catch(e){}})}catch(e){}
document.body.textContent='';location.replace('/')};
const setCover=(mode,msg)=>{if(!(cg||og))return;if(!mode){if(bgCover){bgCover.hidden=true;bgCover.dataset.bgCover=''}return}
if(!bgCover){bgCover=document.createElement('div');bgCover.className='bg-cover';bgCover.setAttribute('role','status');bgCover.setAttribute('aria-live','polite');
const box=document.createElement('div');box.className='bg-cover-box';bgCoverMsg=document.createElement('p');bgCoverRetry=document.createElement('button');
bgCoverRetry.type='button';bgCoverRetry.className='quiet';bgCoverRetry.textContent='Try again';bgCoverRetry.hidden=true;
bgCoverRetry.addEventListener('click',()=>{checkReturn(true)});box.appendChild(bgCoverMsg);box.appendChild(bgCoverRetry);bgCover.appendChild(box);document.body.appendChild(bgCover)}
bgCover.dataset.bgCover=mode;bgCoverMsg.textContent=msg||'Checking this screen...';bgCoverRetry.hidden=(mode!=='offline');bgCover.hidden=false};
const closeEs=()=>{if(graceTimer){clearTimeout(graceTimer);graceTimer=null}if(es){try{es.close()}catch(e){}es=null}};
const waitStationReload=()=>{stripOwnerControls();if(stWait)return;stWait=true;let tries=0;const poll=()=>{tries+=1;fetch('/api/ship/state',{cache:'no-store'}).then(async(r)=>{if(r.status===401){document.body.dataset.station='1';location.reload();return}if(r.ok){const j=await r.json().catch(()=>null);if(j&&j.isStation){document.body.dataset.station='1';location.reload();return}}if(tries<30)setTimeout(poll,100)}).catch(()=>{if(tries<30)setTimeout(poll,100)})};poll()};
const wipeCanvas=()=>{if(!cg)return;setCover(null);cg.querySelectorAll('iframe').forEach((f)=>{try{f.src='about:blank'}catch(e){}f.remove()});
stripStationNav();cg.textContent='';const h=document.createElement('h1');h.textContent='Canvas';
const sec=document.createElement('section');sec.className='card';
const p=document.createElement('p');p.textContent="The canvas isn't shown on shared screens.";
sec.appendChild(p);cg.appendChild(h);cg.appendChild(sec);closeEs()};
const wipeOwn=()=>{if(!og)return;setCover(null);og.dataset.wiped='1';try{window.dispatchEvent(new CustomEvent('muster:station-wipe'))}catch(e){}stripStationNav();og.textContent='';
const h=document.createElement('h1');h.textContent='Your own screen';
const sec=document.createElement('section');sec.className='card';
const p=document.createElement('p');p.textContent='Do this on your own screen.';
sec.appendChild(p);og.appendChild(h);og.appendChild(sec);closeEs()};
const applyStation=()=>{if(cg){wipeCanvas();return}if(og){wipeOwn();return}if(document.body.dataset.station!=='1')waitStationReload()};
const wantsEs=!!(window.EventSource&&(cg||og||(main&&main.dataset.n!==undefined)||document.querySelector('header.top nav')));
const openEs=()=>{if(!wantsEs||document.hidden||signedOutNow)return;if(cg&&!cg.querySelector('iframe')&&!cg.querySelector('[data-mixed-fallback]')&&cg.textContent.indexOf('shared screens')>=0)return;
if(og&&og.dataset.wiped==='1')return;if(es&&es.readyState!==2)return;if(es)closeEs();
es=new EventSource('/events');
if(main&&main.dataset.n!==undefined){es.onmessage=(ev)=>{if(String(ev.data)!==String(main.dataset.n))fresh(false)}}
es.addEventListener('station',()=>{bcPost({type:'station'});applyStation()});
es.addEventListener('signout',wipeSignedOut);
es.onerror=()=>{if(document.hidden||signedOutNow)return;fetch('/api/ship/state',{cache:'no-store'}).then(async(r)=>{
if(r.status===401){const j=await r.json().catch(()=>null);if(j&&j.code==='station_locked'){if(cg)wipeCanvas();else if(og)wipeOwn();else{document.body.dataset.station='1';location.reload()}return}wipeSignedOut();return}
if((cg||og)&&r.ok){const j=await r.json().catch(()=>null);if(j&&j.isStation){if(cg)wipeCanvas();else wipeOwn()}}}).catch(()=>{})}};
const checkReturn=(forceCover)=>{if(signedOutNow)return;const seq=++bgCheckSeq;const needsCover=!!(cg||og)&&!(og&&og.dataset.wiped==='1');
if(needsCover&&(forceCover||wasHidden))setCover('checking','Checking this screen...');
fetch('/api/ship/state',{cache:'no-store'}).then(async(r)=>{if(seq!==bgCheckSeq||signedOutNow)return;
if(r.status===401){const j=await r.json().catch(()=>null);if(j&&j.code==='station_locked'){if(cg)wipeCanvas();else if(og)wipeOwn();else{document.body.dataset.station='1';location.reload()}return}
wipeSignedOut();return}
if(r.ok){const j=await r.json().catch(()=>null);if(j&&j.isStation){if(document.body.dataset.station!=='1'||cg||og)applyStation();else setCover(null);return}
setCover(null);openEs();return}
if(needsCover)setCover('offline','Could not reach the board. Reload when it is back.');else openEs()
}).catch(()=>{if(seq!==bgCheckSeq||signedOutNow)return;if(needsCover)setCover('offline','Could not reach the board. Reload when it is back.');else openEs()})};
if(main&&main.dataset.n!==undefined)setInterval(()=>{if(!document.hidden&&stale)fresh(false)},4000);
if(bc){bc.onmessage=(ev)=>{const d=ev&&ev.data;if(!d||d.id===tabId)return;
if(d.type==='tab_active'){if(document.hidden){if(sawActiveHidden)closeEs();else sawActiveHidden=true}return}
if(d.type==='station'){if(document.body.dataset.station!=='1')applyStation();return}
if(d.type==='signed_out'){closeEs();fetch('/api/ship/state',{cache:'no-store'}).then(async(r)=>{if(r.status===401){const j=await r.json().catch(()=>null);if(!(j&&j.code==='station_locked'))wipeSignedOut()}}).catch(()=>{})}}}
document.addEventListener('visibilitychange',()=>{if(document.hidden){wasHidden=true;sawActiveHidden=false;
if((cg||og)&&!(og&&og.dataset.wiped==='1'))setCover('checking','Checking this screen...');
if(es&&!graceTimer)graceTimer=setTimeout(closeEs,10000);return}
if(graceTimer){clearTimeout(graceTimer);graceTimer=null}bcPost({type:'tab_active',kind:'page'});
if(cg||og){checkReturn(true);wasHidden=false;return}
wasHidden=false;if(!es||es.readyState!==1)checkReturn(false)});
addEventListener('pagehide',closeEs);
addEventListener('pageshow',(ev)=>{if(ev&&ev.persisted){if(graceTimer){clearTimeout(graceTimer);graceTimer=null}bcPost({type:'tab_active',kind:'page'});checkReturn(true)}});
if(document.hidden){if(cg||og)setCover('checking','Checking this screen...')}else{bcPost({type:'tab_active',kind:'page'});openEs()}
if(location.protocol==='https:'){document.querySelectorAll('iframe.canvas-frame[data-http-url]').forEach((f)=>{const w=f.parentNode&&f.parentNode.querySelector('[data-mixed-fallback]');if(w)w.hidden=false;f.remove()})}
`;

/* a fingerprint of the style and script this build serves: an open page compares it with the one it was loaded with */
const BUILD = createHash('sha256').update(CSS + JS).digest('hex').slice(0, 12);

/* A page opened before pages carried a build mark has a script that only swaps <main> and can never learn of a
 * newer one. This element rides in with the swapped <main>; its image is refused by the page's own rules, and
 * the error handler loads the page whole, once, if the body has no build mark. On a current page it does
 * nothing. Added 2026-11-17 for pages open across that day's deploy; take it out a release later. */
const BRIDGE = '<img hidden alt="" src="x:" onerror="if(!document.body.dataset.b)location.reload()">';

function layout(title, active, body, who, { wide = false, head = '' } = {}) {
  const showExternalNav = Boolean(who && who.role === 'human' && who.ownScreen === true);
  const isStation = Boolean(who && who.isStation === true);
  const primaryNav = [
    ['/', 'Short list'],
    ...(!isStation ? [['/new', 'New']] : []),
    ['/reports', 'Reports'],
    ['/crew', 'Crew'],
    ...(callNavEnabled ? [['/call', 'Call']] : []),
  ];
  const moreNav = [
    ['/p', 'Projects'],
    ['/tickets', 'Tickets'],
    ...(showExternalNav ? extraNavLinks.map((l) => [l.url, l.label, true]) : []),
    ...(showExternalNav && collectionNav ? [['/collection', collectionNav.label]] : []),
    ...(showExternalNav && deckNavEnabled ? [['/deck', 'Deck']] : []),
    ['/holdings', 'Holdings'],
    ['/hub', 'Hub'],
    ['/canvas', 'Canvas'],
    ...(!isStation ? [['/usage', 'Tokens'], ['/grants', 'Setup']] : []),
  ];
  const renderNavItem = ([h, l, ext]) => ext
    ? `<a href="${esc(h)}" rel="noreferrer noopener">${esc(l)}</a>`
    : `<a href="${h}"${active === h ? ' class="on" aria-current="page"' : ''}>${esc(l)}</a>`;
  const activeMore = moreNav.find(([h, , ext]) => !ext && active === h);
  const moreHtml = moreNav.length
    ? `<details class="nav-more"><summary${activeMore ? ' class="on"' : ''}>${esc(activeMore ? activeMore[1] : 'More')}</summary><div class="nav-more-list">${moreNav.map(renderNavItem).join('')}</div></details>`
    : '';
  const nav = primaryNav.map(renderNavItem).join('') + moreHtml;
  // any page with a form or a one-tap action on it carries one No wake-up box, unless the page placed its own (cards carry theirs)
  // (a form that only asks to see something, method="get", is not an action and gets no box)
  const hush = who && !body.includes('id="hush"') && /<form(?! method="get")|data-post=/.test(body)
    ? '<label class="hush"><input type="checkbox" id="hush"> No wake-up: do not wake any seat for what I do on this page</label>' : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">${head}
<title>${esc(title)}</title><style>${CSS}</style></head><body data-b="${BUILD}" data-station="${isStation ? '1' : '0'}"${wide ? ' class="wide"' : ''}>
<header class="top"><a class="name" href="/">muster</a>${who ? `<nav aria-label="Pages">${nav}</nav>` : ''}</header>
<main${wide ? ' class="wide"' : ''}>${hush}${body}${who ? BRIDGE : ''}</main>${who ? `<script>${JS}</script>` : ''}</body></html>`;
}

export function collectionLayout(title, body, who, opts = {}) {
  return layout(title, '/collection', body, who, opts);
}

/* every project, seat and ticket is a link to its own page */
const pLink = (name) => (name ? `<a href="/p/${enc(name)}">${esc(name)}</a>` : '<span>no project</span>');
const sLink = (name) => (name ? `<a href="/s/${enc(name)}">${esc(name)}</a>` : '');
const tLink = (id, text) => `<a href="/t/${esc(id)}">${text === undefined ? esc(id) : text}</a>`;
/* the name a ticket is read by: an epic's E (T243), else its T, which stays its id and its address */
const nm = (t) => t.name || t.id;

/* who stood behind a closed ticket: the forge (a commit or a CI run the board read), a peer, the human, or a timed gate */
const methodWords = (m) => (m === 'ran' ? ' (ran it)' : m === 'read' ? ' (read it)' : '');
const checkedBy = (t) => ({ forge: t.closedSelf ? 'checked by the forge, on a check its worker chose' : 'checked by the forge',
  peer: 'checked by ' + (t.lastCheck ? t.lastCheck.by : 'a peer') + methodWords(t.lastCheck && t.lastCheck.method), human: 'checked by you', none: 'not checked, on its worker\'s word',
  gate: 'gate opened on schedule' }[t.closedHow] || 'checked');
const utcShort = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + 'Z' : '');
const holdWords = (t) => (!t.hold ? '' : t.hold.kind === 'expired' ? 'an ask expired with no decision' : t.hold.kind === 'overturn' ? 'you overturned a decision; it waits for you'
  : t.hold.kind === 'worker' ? 'blocked by its worker' : 'held by ' + t.hold.by);

/* a pill is color plus words, and the words name the person */
function pillFor(t, now) {
  if (t.stale) return `<span class="pill bad">stale${t.lease && t.lease.expires ? ' ' + span(now - t.lease.expires) : ''}</span>`;
  if (t.idle) return `<span class="pill bad">queued${t.worker ? ' for ' + esc(t.worker) : ''}, untouched ${span(now - (t.idleSince || t.updated))}</span>`;
  const a = t.approval;
  switch (t.state) {
    case 'needs_human': return '<span class="pill wait">yours</span>';
    case 'needs_lead': return `<span class="pill">with ${esc(t.lead || 'its lead')}</span>`;
    case 'needs_foreman': return '<span class="pill">with the router</span>';
    case 'blocked': return t.hold && t.hold.kind !== 'worker' ? `<span class="pill hold">${esc(holdWords(t))}</span>` : '<span class="pill">blocked by its worker</span>';
    case 'claimed_done': return t.check && t.check.kind === 'human' ? `<span class="pill wait">${t.check.mode === 'ack' ? 'done, for you to see' : 'done, yours to check'}</span>`
      : `<span class="pill">done, waits on ${esc(t.check && t.check.kind === 'review' ? (t.reviewer || 'a reviewer') : 'the forge')}</span>`;
    case 'checked_done': return `<span class="pill ok">done · ${esc(checkedBy(t))}</span>`;
    case 'failed': return '<span class="pill bad">failed</span>';
    case 'canceled': return '<span class="pill bad">canceled</span>';
    case 'claimed': return `<span class="pill">with ${esc(t.worker || 'a seat')}</span>`;
    default:
      if (t.gate && t.notBefore) return `<span class="pill wait">gate · wakes at ${esc(utcShort(t.notBefore))}</span>`;
      if (t.waitingTime && t.notBefore) return `<span class="pill wait">wakes at ${esc(utcShort(t.notBefore))}</span>`;
      return `<span class="pill">${esc(a ? 'asked' : 'queued' + (t.worker ? ' for ' + t.worker : ''))}</span>`;
  }
}

const row = (t, now, sub = '', id = '') => `<li${id ? ` id="${esc(id)}"` : ''}><span class="t">${tLink(t.id, esc(nm(t)))} ${esc(t.title)}</span>
<span class="small muted">${pLink(t.project)}${t.worker ? ' · ' + sLink(t.worker) : ''} · ${ago(t.updated, now)}${t.fileCount ? ` · ${t.fileCount} file${t.fileCount === 1 ? '' : 's'}` : ''}</span>${pillFor(t, now)}${sub ? `<span class="sub">${sub}</span>` : ''}</li>`;
const section = (title, inner) => (inner ? `<section><h2>${esc(title)}</h2>${inner}</section>` : '');
const stampOf = (at) => `<span class="at">${esc(new Date(at).toISOString().replace('T', ' ').slice(0, 16))}Z</span>`;
/* where one wake stands, in words. Sent means the room took it; every other line says why it did not go, and
 * names no cause the record does not hold (five failed tries, not why they failed) */
function wakeWent(w, now) {
  const cleared = w.acked ? stampOf(w.acked) : '';
  if (w.gaveUp) return `<span class="pill bad">not sent</span> five tries to send it failed${cleared ? `; the seat cleared it from its inbox ${cleared}` : ', so it waits in the seat\'s inbox'}`;
  if (w.sent) return `sent ${stampOf(w.sent)}${cleared ? ` \u00b7 cleared from its inbox ${cleared}` : ''}`;
  if (cleared) return `<span class="pill">not sent</span> the seat cleared it from its inbox ${cleared} before it went`;
  if (!w.room) return `<span class="pill bad">not sent</span> no room is set up, so it waits in the seat's inbox`;
  return `<span class="pill wait">waiting to go</span> queued ${ago(w.at, now)}`;
}
/* one wake as a line he can open: who was told, when it went, what that seat did on the ticket next, and (on tap)
 * the words it was sent. on is 'ticket' for a ticket's own page and 'seat' for a seat's page */
function wakeLine(w, now, on, isStation = false) {
  const who = on === 'ticket' ? sLink(w.seat) || esc(w.seat) : w.ticket ? tLink(w.ticket) : 'no ticket';
  const there = on === 'ticket' ? 'here' : 'there';
  const next = !w.ticket ? '' : w.next ? ` · next acted ${there} ${stampOf(w.next)}` : w.sent && w.open ? ` · <b>nothing from it ${there} since</b>` : '';
  return `<li><div class="t">${who} <span class="pill">${esc(w.kind)}</span></div>
<div class="sub">${wakeWent(w, now)}${next}${w.routerTold ? ` · the router was told ${stampOf(w.routerTold)} that nothing followed` : ''}
${w.hidden ? '' : `<details><summary>What it was sent</summary>${rich(w.text, null, { links: !isStation })}</details>`}</div></li>`;
}
/* the list, with what "sent" means under it; and, when a line is old enough, that the board did not yet keep a
 * give-up apart from a send */
const wakeList = (list, now, on, isStation = false) => (list && list.length ? `<ul class="rows">${list.map((w) => wakeLine(w, now, on, isStation)).join('')}</ul>
<p class="small muted">Sent means the room took the message for that seat. A seat that is signed out still takes messages, so read what it did next.</p>${list.some((w) => w.old)
    ? '<p class="small muted">The oldest lines here are from before the board recorded a send it gave up on, so one of them marked sent may never have gone.</p>' : ''}` : '');
/* after he decides: what happened to the wakes that decision queued, one clause per seat */
const toldWords = (d) => (!(d.told || []).length ? (d.ticket.worker ? 'nobody was woken' : 'no seat holds it')
  : d.told.map((w) => (w.gaveUp ? `five tries to reach ${esc(w.seat)} failed, so it waits in its inbox` : w.sent ? `${esc(w.seat)} was sent it ${stampOf(w.sent)}`
    : w.acked ? `${esc(w.seat)} cleared it from its inbox before it went` : !w.room ? `no room is set up, so it waits in ${esc(w.seat)}'s inbox` : `waiting to go to ${esc(w.seat)}`)).join(' · '));
const rows = (list, now, sub, idOf) => (list.length ? `<ul class="rows">${list.map((t) => row(t, now, sub ? sub(t) : '', idOf ? idOf(t) : '')).join('')}</ul>` : '');

/* what "done" means for a ticket, with a link to the commit when the forge is the judge */
function checkWords(t) {
  const c = t.check;
  if (!c) return t.gate && t.notBefore ? `gate closes itself at ${esc(utcShort(t.notBefore))}` : 'no check set yet';
  const commit = (c.kind === 'commit' || c.kind === 'ci') ? `<a href="https://github.com/${esc(c.repo)}/commit/${esc(c.commit)}" rel="noreferrer noopener">${esc(c.commit.slice(0, 9))}</a>` : '';
  if (c.kind === 'commit') return `commit ${commit} is on ${esc(c.branch)} of ${esc(c.repo)}`;
  if (c.kind === 'ci') return `"${esc(c.workflow)}" passes on ${commit} in ${esc(c.repo)}`;
  if (c.kind === 'review') return t.reviewer ? `${sLink(t.reviewer)} reviews it` : 'a review, by a reviewer not yet named';
  return c.mode === 'ack' ? (t.onWord ? 'its worker says so; nobody is asked to check it' : 'you have seen it') : 'you say it is right';
}

/* the context row: the ticket's history, what it links, and what done means. Real links, with or without script. */
/* the tickets a ticket is linked to, in short, for a card (T246): part of, blocked by, blocks, relates, duplicates,
 * duplicated by, each by the name it is read by. Nothing when it has none */
const LINK_KINDS = [['parentTicket', 'part of'], ['blockedByTickets', 'blocked by'], ['blocks', 'blocks'], ['relates', 'relates'], ['duplicatesTicket', 'duplicates'], ['duplicatedBy', 'duplicated by']];
const ticketLinks = (t) => {
  const parts = LINK_KINDS.map(([k, words]) => { const v = t[k]; const list = Array.isArray(v) ? v : v ? [v] : []; return list.length ? `${words} ${list.map((u) => tLink(u.id, esc(u.name || u.id))).join(', ')}` : ''; }).filter(Boolean);
  if (t.repo) parts.push('in ' + repoLink(t.repo));
  return parts.length ? `<span class="tlinks muted">${parts.join(' · ')}</span>` : '';
};
function context(t) {
  const links = (t.links || []).map((l) => `<a href="${esc(l.url)}" rel="noreferrer noopener">${esc(l.label || l.url)}</a>`).join('');
  return `<div class="chips">${tLink(t.id, `Ticket ${esc(t.id)}${t.eventCount ? ': ' + t.eventCount + ' events' : ''}`)}${ticketLinks(t)}
${links ? `<details data-k="links-${esc(t.id)}"><summary>${t.links.length} link${t.links.length === 1 ? '' : 's'}</summary>${links}</details>` : ''}
<span class="when muted">Done when: ${checkWords(t)}</span></div>`;
}

/* plain label for what an ask or to-do needs from the human (T435); untagged asks count as decision, untagged to-dos say 'not tagged' */
const readyLabel = (a) => {
  if (a.ready_for && Object.hasOwn(READY_FOR_LABELS, a.ready_for)) return READY_FOR_LABELS[a.ready_for];
  return a.action ? 'not tagged' : READY_FOR_LABELS.decision;
};
const readyPill = (a) => `<span class="pill" data-ready-for="${esc(a.ready_for || (a.action ? 'untagged' : 'decision'))}">${esc(readyLabel(a))}</span>`;

/* a ticket's open asks (T245), those at the stages named when stages are given */
const asksAt = (t, stages = null) => (Array.isArray(t.asks) ? t.asks : t.approval ? [t.approval] : []).filter((a) => !stages || stages.includes(a.to));
const where = (t, a, now) => {
  // the ask the work went on comes with the card (onAsk, read from its events): the latest decided or answered since
  // the ticket was last reopened, and not overturned (the outside reader)
  const on = a ? null : t.onAsk || null;
  return `<div class="meta"><a class="num" href="/t/${esc(t.id)}" aria-label="${t.epic ? 'Epic' : 'Ticket'} ${esc(nm(t))}${a ? ', ask ' + esc(a.id) : on ? ', on ask ' + esc(on) : ''}">${esc(nm(t))}${a ? ' · ask ' + esc(a.id) : on ? ' · on ' + esc(on) : ''}</a>${pLink(t.project)}${sLink(a ? a.by : t.worker)}<span>${a ? 'asked ' + ago(a.askedAt, now) : 'done ' + ago(t.updated, now)}</span>${a ? readyPill(a) : ''}</div>`;
};
/* Which attached files open on the board itself, by filename ending: Markdown, plain text, or closed HTML. */
export function viewableFileKind(name) {
  const n = String(name || '').trim().toLowerCase();
  if (n.endsWith('.md') || n.endsWith('.markdown')) return 'markdown';
  if (n.endsWith('.txt')) return 'text';
  if (n.endsWith('.html') || n.endsWith('.htm')) return 'html';
  return null;
}

/* one attached file, shown where he is reading: a picture as a picture, a video or a sound with its player,
 * Markdown/text/HTML on the board itself, anything else as a link that downloads it */
function media(t, f, backHref = '') {
  const url = `/api/tickets/${esc(t.id)}/files/${esc(f.sha256)}`;
  const cap = `<p class="small muted"><span class="name">${esc(f.name)}</span> · ${fileSize(f.size)} · from ${esc(f.by)} · <a class="tap" href="${url}?download=1" download>Download</a></p>`;
  if (/^image\/(png|jpeg|gif|webp)$/.test(f.type)) return `<figure class="media"><a href="${url}" style="display:block;min-height:0"><img src="${url}" alt="${esc(f.name)}" loading="lazy"></a>${cap}</figure>`;
  if (/^video\/(mp4|webm)$/.test(f.type)) return `<figure class="media"><video controls playsinline preload="metadata" src="${url}" aria-label="${esc(f.name)}"></video>${cap}</figure>`;
  if (/^audio\/(mpeg|mp4|wav|x-wav|ogg|webm)$/.test(f.type)) return `<figure class="media"><audio controls preload="none" src="${url}" aria-label="${esc(f.name)}"></audio>${cap}</figure>`;
  if (viewableFileKind(f.name)) {
    const viewUrl = `/t/${enc(t.id)}/files/${enc(f.sha256)}${backHref ? '?back=' + enc(backHref) : ''}`;
    return `<div class="file"><a class="open" href="${viewUrl}" data-file-view="1"><b>${esc(f.name)}</b><span class="small muted">${esc(f.type)} · ${fileSize(f.size)} · from ${esc(f.by)}</span></a><a class="tap" href="${url}?download=1" download>Download</a></div>`;
  }
  return `<div class="file"><a class="open" href="${url}"><b>${esc(f.name)}</b><span class="small muted">${esc(f.type)} · ${fileSize(f.size)} · from ${esc(f.by)}</span></a><a class="tap" href="${url}?download=1" download>Download</a></div>`;
}
/* who put the files there, for the label: one name when they all came from one hand */
const filesLabel = (fs) => { const by = [...new Set(fs.map((f) => f.by))]; return `${fs.length} file${fs.length === 1 ? '' : 's'}${by.length === 1 ? ' from ' + esc(by[0]) : ''}`; };
/* the files on a card: what the seat is showing him, newest last; a long list keeps its older ones a tap away */
function shown(t, backHref = '') {
  const fs = t.files || [];
  if (!fs.length) return '';
  const last = fs.slice(-4).map((f) => media(t, f, backHref)).join('');
  return `<div class="files shown" aria-label="Files on this card"><span class="lab">${filesLabel(fs)}</span>${fs.length > 4 ? `<p class="small muted">${fs.length - 4} earlier file${fs.length - 4 === 1 ? '' : 's'} on ${tLink(t.id, 'the ticket')}</p>` : ''}${last}</div>`;
}
/* what was said on a card since it came to him, and the way to say more without answering */
const utcDay = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : '');
function talk(t, now, isStation = false, scope = t.id) {
  const seenAt = new Map();
  const lines = (t.talk || []).map((n) => {
    if (n.callRedacted) {
      return `<p data-call-note="1"><span class="small muted">${esc(n.day || utcDay(n.at))}${n.about ? ' · on ' + esc(n.about) : ''}:</span> ${esc(n.text)}</p>`;
    }
    // the mark sits on what holds the whole note, the folded part too: a page that turns out to be a station blanks it
    const callAttr = n.call ? ` data-call-note="1" data-call-day="${esc(utcDay(n.at))}"` : '';
    const who = `<span class="small muted">${n.call ? 'From a call, kept by you' : n.human ? 'You' : esc(n.by)}${n.about ? ' · on ' + esc(n.about) : ''} · ${ago(n.at, now)}:</span>`;
    if (isStation) {
      return `<p${callAttr}>${who} ${rich(n.text.length > 400 ? n.text.slice(0, 400) + '...' : n.text, t.repo, { links: false })}</p>`;
    }
    const parts = splitPreview(n.text, 400);
    if (!parts.rest) return `<p${callAttr}>${who} ${rich(n.text, t.repo)}</p>`;
    const atKey = String(n.at ?? '');
    const dup = seenAt.get(atKey) || 0;
    seenAt.set(atKey, dup + 1);
    const dk = dup ? `talk-${scope}-${atKey}-${dup}` : `talk-${scope}-${atKey}`;
    const dots = parts.head.endsWith('.') ? ' ...' : '...';
    return `<div class="said"${callAttr}><p class="talk-preview">${who} ${rich(parts.head, t.repo)}${dots}</p>`
      + `<details class="note-more" data-k="${esc(dk)}"><summary><span class="more-open">Show all</span><span class="more-close">Show less</span></summary><p class="talk-full">${who} ${rich(n.text, t.repo)}</p></details></div>`;
  }).join('');
  return lines ? `<div class="talk" aria-label="Said on this card">${lines}</div>` : '';
}
const followBtn = (t, about = null, isStation = false) => `<button type="button" class="quiet follow"${about ? ` data-about="${esc(about)}"` : ''} data-follow="/api/tickets/${esc(t.id)}/note">Send this as a follow-up, without answering</button>`
  + (isStation ? '' : `<button type="button" class="quiet follow" data-attach="/api/tickets/${esc(t.id)}/upload">Add a picture or file</button>`)
  + `<label class="hush"><input type="checkbox" class="hushbox"> No wake-up: do not wake ${esc(t.worker || 'the seat')} for this</label>`;
const sendBar = '<div class="sending" hidden><span class="what" aria-live="polite"></span><button type="button" class="quiet" data-undo>Undo</button></div><p class="err" hidden role="alert"></p>';

/* front-and-center preview buttons under a card or ticket title (T309, T528): one tap to open, shows full address and post-ask change notice */
function previewsBlock(t) {
  const list = Array.isArray(t.preview)
    ? t.preview.filter((p) => p && typeof p.url === 'string' && /^https?:\/\//i.test(p.url) && typeof p.label === 'string' && p.label)
    : [];
  if (!list.length) return '';
  const changed = t.previewChanged && typeof t.previewChanged === 'object' ? t.previewChanged : null;
  const warn = changed
    ? `<p class="preview-warn">Preview link changed after this ask was sent${changed.by ? ` (by ${esc(changed.by)})` : ''}.</p>`
    : '';
  const btns = list.map((p) => `<a class="preview-btn${changed ? ' preview-changed' : ''}" href="${esc(p.url)}" target="_blank" rel="noreferrer noopener"><span class="preview-main"><span class="preview-lab">${esc(p.label)}</span><span class="preview-url">${esc(p.url)}</span></span><span class="preview-go" aria-hidden="true">&#8599;</span></a>`).join('');
  return `<div class="previews" aria-label="Preview links">${warn}${btns}</div>`;
}

/* an ask, whole: what, why, the case against, the options with the recommended one first, a note, the context */
function askCard(t, now, isStation = false, pageBase = '') {
  const a = t.approval;
  const rOpts = { links: !isStation };
  const route = a.auto ? 'came up on its own: nobody triaged it in time' : a.promotedBy ? 'via ' + esc(a.promotedBy) : '';
  const def = isDeferred(a, now) ? a.deferred : null;
  const deferPath = `/api/tickets/${esc(t.id)}/defer`;
  const todayIso = new Date(now).toISOString().slice(0, 10);
  const deferBar = def
    ? `<div class="defer-bar"><span class="small">${def.until !== null
      ? `<b>Put off until ${esc(def.label ? `${def.label} (${utcShort(def.until)})` : utcShort(def.until))}.</b> Comes back by itself.`
      : `<b>Put off:</b> &quot;${linkifyPlainText(def.when, rOpts)}&quot;. ${esc(a.by || t.worker || 'The asking seat')} can bring it back when it fits.`}</span>`
      + (isStation ? '<span class="small muted">Do this on your own screen.</span>' : `<button type="button" class="go" data-defer-clear="${deferPath}">Bring back</button>`) + '</div>'
    : (a.deferred && a.deferred.until !== null && now >= a.deferred.until)
      ? `<p class="small"><span class="pill wait">Back on your list</span>${a.deferred.label ? ` was put off until ${esc(a.deferred.label)}` : ''}, back ${ago(a.deferred.until, now)}</p>`
      : Number.isFinite(a.returnedAt)
        ? `<p class="small"><span class="pill wait">Back on your list</span> brought back by ${esc(a.returnedBy || 'a seat')}${a.returnedFrom ? ` (was put off: &quot;${linkifyPlainText(a.returnedFrom, rOpts)}&quot;)` : ''}, ${ago(a.returnedAt, now)}</p>`
        : '';
  const deferControls = (def || isStation)
    ? ''
    : `<button type="button" class="quiet" data-defer-open>Not now</button>`
      + `<div class="defer-box" data-defer-path="${deferPath}" hidden><p class="small muted">Not an answer. Leaves your list until then; nobody nudges.</p>`
      + `<div class="defer-presets"><button type="button" data-defer-preset="tonight">Tonight</button><button type="button" data-defer-preset="tomorrow">Tomorrow</button><button type="button" data-defer-preset="next_week">Next week</button></div>`
      + `<div class="defer-row"><input type="date" class="defer-date" aria-label="After date" min="${esc(todayIso)}"><button type="button" data-defer-date>After date</button></div>`
      + `<div class="defer-row"><input type="text" class="defer-when" aria-label="Or in your own words" maxlength="${LIMITS.deferWhen}" placeholder="Or your own words (e.g. a quiet hour)"><button type="button" data-defer-when>Put off</button></div>`
      + `<button type="button" class="quiet" data-defer-close>Cancel</button></div>`;
  const asker = a.forSeat || a.by || t.worker || '';
  const recSeat = a.recommendSeat || asker;
  const recChanged = Boolean(a.recommend && recSeat && asker && recSeat !== asker);
  const recNote = recChanged
    ? `<p class="small muted">${esc(recSeat)} recommends "${esc(a.recommend)}"${a.askedRecommend && a.askedRecommend !== a.recommend ? ` (${esc(asker)} originally recommended "${esc(a.askedRecommend)}")` : ''}.</p>`
    : '';
  const order = a.recommend ? [a.recommend, ...a.options.filter((o) => o !== a.recommend)] : a.options;
  const opts = order.map((o) => {
    const eff = a.effects && Object.hasOwn(a.effects, o) ? effectText(a.effects[o]) : '';
    const recLabel = recChanged ? `RECOMMENDED BY ${esc(recSeat)}` : 'RECOMMENDED';
    if (isStation && eff) {
      return `<div class="small muted" aria-disabled="true">${esc(o)} · ${esc(eff)} · Do this on your own screen</div>`;
    }
    return `<button type="button" data-pick="${esc(o)}" data-label="${esc(o)}"${eff ? ` data-effect="${esc(eff)}"` : ''}${a.recommend === o ? ' class="rec"' : ''}>${a.recommend === o && !a.action ? `<span class="tag">${recLabel}</span>` : ''}${esc(o)}${eff ? `<span class="eff">${esc(eff)}</span>` : ''}</button>`;
  }).join('');
  const why = !a.why ? '' : isStation
    ? (a.why.length > 300 ? `<p>${rich(a.why.slice(0, 300), t.repo, { links: false })}</p><details data-k="why-${esc(a.id)}"><summary>the rest</summary><p>${rich(a.why.slice(300), t.repo, { links: false })}</p></details>` : `<p>${rich(a.why, t.repo, { links: false })}</p>`)
    : (() => {
      const wp = splitPreview(a.why, 300);
      if (!wp.rest) return `<p>${rich(a.why, t.repo)}</p>`;
      const dots = wp.head.endsWith('.') ? ' ...' : '...';
      return `<div class="said"><p class="talk-preview">${rich(wp.head, t.repo)}${dots}</p><details class="note-more" data-k="why-${esc(a.id)}"><summary><span class="more-open">Show all</span><span class="more-close">Show less</span></summary><p class="talk-full">${rich(a.why, t.repo)}</p></details></div>`;
    })();
  return `<article class="card yours" id="${esc(a.id)}" data-card data-kind="approval" data-approval="${esc(a.id)}" data-path="/api/tickets/${esc(t.id)}/decide">
${where(t, a, now)}${t.isNext ? '<p class="small"><span class="pill wait">Next</span></p>' : ''}${route ? `<p class="small muted">${route}</p>` : ''}${recNote}${deferBar}
<h3>${linkifyPlainText(a.what, rOpts)}</h3>${previewsBlock(t)}${why}
${(t.waitingOnThis || []).length ? `<p class="small">Waiting on this: ${t.waitingOnThis.map((u) => `${tLink(u.id)} ${esc(u.title)}`).join('; ')}</p>` : ''}${shown(t, pageBase ? `${pageBase}#${a.id}` : `/t/${t.id}#${a.id}`)}${a.action ? `<p class="small muted">For you to do, not to decide. ${esc(t.worker || 'The seat')} works on other things until you have.</p>` : ''}
${a.against ? `<div class="against"><span class="lab">Against${a.recommend ? ' "' + esc(a.recommend) + '"' : ''}:</span> ${rich(a.against, t.repo, rOpts)}</div>` : ''}
${talk(t, now, isStation, a.id)}<div class="opts">${opts}${deferControls}<textarea rows="1" aria-label="Note to ${esc(t.worker || 'the seat')}" placeholder="Note to ${esc(t.worker || 'the seat')} (optional)"></textarea>${followBtn(t, a.id, isStation)}</div>
${sendBar}<p class="small muted">On: ${esc(t.title)} · <a href="/advisors/${esc(a.id)}">Advisor view</a></p>${context(t)}</article>`;
}

/* a goal, with each limit and, once the ticket is done, the answer to it and what was spent against the budget. While it
 * is done (waiting on its check, or checked) the limits shown are the words each answer was given against */
const hrs = (h) => `${Math.round(h * 100) / 100} h`;
function goalBlock(t, isStation = false) {
  const g = t.goal;
  const rOpts = { links: !isStation };
  const d = ['claimed_done', 'checked_done'].includes(t.state) && t.doneNote && t.doneNote.answers ? t.doneNote : null;
  const limits = d ? d.answers.map((a) => `<li><b>${esc(a.name)}</b> ${rich(a.limit, null, rOpts)}<div class="answer"><span class="lab">${esc(d.by)} answers:</span> ${rich(a.answer, t.repo, rOpts)}</div></li>`)
    : g.limits.map((l) => `<li><b>${esc(l.name)}</b> ${rich(l.text, null, rOpts)}</li>`);
  const b = g.budget;
  const over = d && d.spent && (d.spent.hours > b.hours || (b.tokens && d.spent.tokens > b.tokens));
  const tok = (n) => Number(n).toLocaleString('en-US') + ' tokens';
  const spend = d && d.spent ? `<p>Spent ${hrs(d.spent.hours)} of ${hrs(b.hours)}${d.spent.tokens !== undefined ? ', ' + tok(d.spent.tokens) + (b.tokens ? ' of ' + tok(b.tokens) : '') : b.tokens ? ' (tokens not counted; the budget was ' + tok(b.tokens) + ')' : ''}${over ? ' <span class="pill bad">over budget</span>' : ''}</p>`
    : `<p class="small muted">Budget: ${hrs(b.hours)}${b.tokens ? ', ' + tok(b.tokens) : ''}</p>`;
  return `<section class="card goal" aria-label="The goal"><span class="lab">Goal${t.goalBy ? ', set by ' + esc(t.goalBy) : ''}</span><p><b>${rich(g.text, null, rOpts)}</b></p>
<p class="small muted">What must still hold when it is reached:</p><ol class="limits">${limits.join('')}</ol>
${g.out ? `<p class="small muted">Out of scope: ${rich(g.out, null, rOpts)}</p>` : ''}${spend}</section>`;
}

/* a ticket that is done when he says so: what the worker says it did, what it skipped, and two plain options */
function checkCard(t, now, isStation = false, pageBase = '') {
  const d = t.doneNote;
  const rOpts = { links: !isStation };
  const ack = t.check && t.check.mode === 'ack';
  const yes = (t.check && t.check.yes) || (ack ? 'Got it' : 'Looks right');
  const no = (t.check && t.check.no) || (ack ? 'Not what I asked' : 'Send it back');
  const controls = isStation
    ? `<p class="small muted">Do this on your own screen.</p>`
    : `<div class="opts"><button type="button" data-pick="pass" data-label="${esc(yes)}">${esc(yes)}</button><button type="button" data-pick="fail" data-label="${esc(no)}">${esc(no)}</button>
<textarea rows="1" aria-label="Note to ${esc(t.worker || 'the seat')}" placeholder="Note (needed if it is not right)"></textarea>${followBtn(t, nm(t))}</div>`;
  return `<article class="card yours" id="check-${esc(t.id)}" data-card data-kind="check" data-path="/api/tickets/${esc(t.id)}/check-result">
${where(t, null, now)}<h3>${esc(t.title)}</h3>${previewsBlock(t)}
${d && d.evidence ? `<p><span class="small muted">${esc(d.by)} says:</span> ${rich(d.evidence, t.repo, rOpts)}</p>` : `<p class="small muted">The worker gave no evidence.</p>`}
<p class="small muted">${ack ? 'For you to see. It closes when you have.' : 'It is done when you say it is right.'}</p>
${d && d.skipped ? `<div class="skipped"><span class="lab">Skipped:</span> ${rich(d.skipped, t.repo, rOpts)}</div>` : ''}
${t.goal ? goalBlock(t, isStation) : ''}
${shown(t, pageBase ? `${pageBase}#check-${t.id}` : `/t/${t.id}#check-${t.id}`)}${talk(t, now, isStation, t.id)}${controls}
${sendBar}${context(t)}</article>`;
}

/* Say: a note from him on a ticket. It decides nothing and moves nothing; the seat is told in his words.
 * On a shared ticket, two buttons under the box choose "Only us" (first, default) or "Both teams", and a live
 * banner above the box says who can read it before sending. */
const sayBox = (t, isStation = false) => {
  const whoLabel = esc(t.worker || t.lead || 'the router');
  if (t.shared === true && !isStation) {
    const houseText = 'Only us: only our team can read this note.';
    const sharedText = 'Both teams: the other team can read this note. Taking it back removes it from the shared page, but what was read stays read and copies may remain in backups.';
    return `<form class="card" data-post="/api/tickets/${esc(t.id)}/note" data-done="Sent. ${esc(t.worker || t.lead || 'The router')} is told within a few minutes.">
<input type="hidden" name="about" value="${esc(nm(t))}">
<input type="hidden" name="audience" value="house">
<p class="aud-banner aud-house" id="aud-banner-${esc(t.id)}" role="status" data-house-text="${esc(houseText)}" data-shared-text="${esc(sharedText)}">${esc(houseText)}</p>
<label for="say-${esc(t.id)}">Say to ${whoLabel} about ${esc(nm(t))} (this decides nothing)</label>
<textarea id="say-${esc(t.id)}" name="text" rows="2" required maxlength="${LIMITS.note}" data-house-max="${LIMITS.note}" aria-describedby="aud-banner-${esc(t.id)}"></textarea>
<div class="aud-btns" role="group" aria-label="Who can read this note"><button type="button" class="aud-btn aud-home on" data-aud="house" aria-pressed="true">Only us</button><button type="button" class="aud-btn aud-both" data-aud="shared" aria-pressed="false">Both teams</button></div>
<button type="submit" class="go">Send to ${whoLabel}</button><p class="done small" hidden role="status"></p></form>`;
  }
  return `<form class="card" data-post="/api/tickets/${esc(t.id)}/note" data-done="Sent. ${esc(t.worker || t.lead || 'The router')} is told within a few minutes.">
<input type="hidden" name="about" value="${esc(nm(t))}">
<label for="say-${esc(t.id)}">Say to ${whoLabel} about ${esc(nm(t))} (this decides nothing)</label>
<textarea id="say-${esc(t.id)}" name="text" rows="2" required maxlength="${LIMITS.note}"></textarea>
<button type="submit" class="go">Send to ${whoLabel}</button><p class="done small" hidden role="status"></p></form>`;
};

/* the page a sign-in link opens: one button. The code is spent only when the button is pressed. */
export function signinConfirm(code) {
  return layout('muster', '', `<h1>Sign in</h1><p>This link signs this browser in to the board. It works once.</p>
<form method="post" action="/signin"><input type="hidden" name="code" value="${esc(code)}"><div class="confirm"><button type="submit" class="go">Sign in</button></div></form>`, null);
}

export function signedOut(message = '', { retry = '', passkeyDoor = null, hasPasskeys = false, nextPath = '/', broadcastSignedOut = false } = {}) {
  const safe = typeof retry === 'string' && retry.startsWith('/') && !retry.startsWith('//') && !retry.includes('\\') ? retry : '';
  const safeNext = typeof nextPath === 'string' && nextPath.startsWith('/') && !nextPath.startsWith('//') && !nextPath.includes('\\') ? nextPath : '/';
  const head = safe ? `<noscript><meta http-equiv="refresh" content="0;url=${esc(safe.replace(/;/g, '%3B').replace(/'/g, '%27'))}"></noscript>` : '';
  const jsLit = safe ? JSON.stringify(safe).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029') : '';
  const bounce = safe ? `<script>(function(){try{var u=new URL(${jsLit}+location.hash,location.origin);if(u.origin===location.origin)location.replace(u.href);}catch(_){}})();</script>` : '';
  const bcSignout = broadcastSignedOut ? '<script>(function(){try{for(var i=localStorage.length-1;i>=0;i--){var k=localStorage.key(i);if(k&&k.indexOf("muster:report-reply:")===0)localStorage.removeItem(k);}}catch(_){}try{var c=new BroadcastChannel("muster-session");c.postMessage({type:"signed_out"});c.close();}catch(_){}})();</script>' : '';
  const nextLit = JSON.stringify(safeNext).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const pkBlock = hasPasskeys && passkeyDoor && passkeyDoor.allowed
    ? `<section class="card"><div class="opts"><button type="button" class="go" id="pk-login-btn">Sign in with fingerprint / passkey</button></div><p class="small muted">Uses your phone, tablet, or laptop passkey.</p><p class="err" id="pk-login-err" hidden role="alert"></p></section>`
      + `<script>(function(){var btn=document.getElementById('pk-login-btn'),err=document.getElementById('pk-login-err');if(!btn)return;`
      + `function b64ToBuf(s){var p=s.replace(/-/g,'+').replace(/_/g,'/');var bin=atob(p+'==='.slice((p.length+3)%4));var u=new Uint8Array(bin.length);for(var i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);return u}`
      + `function bufToB64(b){var u=new Uint8Array(b),s='';for(var i=0;i<u.length;i++)s+=String.fromCharCode(u[i]);return btoa(s).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'')}`
      + `btn.addEventListener('click',async function(){err.hidden=true;err.textContent='';if(!window.PublicKeyCredential||!navigator.credentials){err.textContent='This browser does not support passkeys.';err.hidden=false;return}`
      + `btn.disabled=true;var orig=btn.textContent;btn.textContent='Checking passkey...';`
      + `try{var r1=await fetch('/api/passkeys/login/start',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});var j1={};try{j1=await r1.json()}catch(_){}if(!r1.ok||!j1.ok)throw new Error(j1.message||('refused ('+r1.status+')'));`
      + `var o=j1.options;var cred=await navigator.credentials.get({publicKey:{challenge:b64ToBuf(o.challenge),rpId:o.rpId,timeout:o.timeout||120000,userVerification:'required'}});`
      + `if(!cred)throw new Error('Sign-in was canceled.');`
      + `var r2=await fetch('/api/passkeys/login/finish',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({attemptId:j1.attemptId,credentialId:cred.id,response:{clientDataJSON:bufToB64(cred.response.clientDataJSON),authenticatorData:bufToB64(cred.response.authenticatorData),signature:bufToB64(cred.response.signature)}})});`
      + `var j2={};try{j2=await r2.json()}catch(_){}if(!r2.ok||!j2.ok)throw new Error(j2.message||('refused ('+r2.status+')'));`
      + `var dest=new URL(${nextLit},location.origin);location.replace(dest.origin===location.origin?dest.href:'/');`
      + `}catch(e){btn.disabled=false;btn.textContent=orig;err.textContent=(e&&e.message)||'Passkey sign-in failed.';err.hidden=false}});})();</script>`
    : (hasPasskeys && passkeyDoor && !passkeyDoor.allowed && passkeyDoor.reason
      ? `<p class="small muted">${esc(passkeyDoor.reason)}</p>`
      : '');
  return layout('muster', '', `<h1>Sign in</h1>${pkBlock}<p>${hasPasskeys ? 'Or use a one-time sign-in link (stays available as the way back).' : 'This board is read with a one-time sign-in link.'}</p>
<p class="muted">Ask the board's operator for one (<span class="mono">muster signin</span>). A link works once and for 15 minutes.</p>${message ? `<p class="err">${esc(message)}</p>` : ''}${bcSignout}${bounce}`, null, { head });
}

export function meshOnly(publicUrl = '') {
  const safe = typeof publicUrl === 'string' && /^https?:\/\/[^\s"'<>]+$/i.test(publicUrl.trim()) ? publicUrl.trim() : '';
  const link = safe ? `<p>Open the board at <a href="${esc(safe)}">${esc(safe)}</a>.</p>` : '';
  return layout('muster', '', `<h1>Mesh or HTTPS required</h1><p>Open the board over the NetBird mesh or HTTPS to sign in or use browser pages. Plain LAN HTTP is refused for human sessions.</p>${link}<p class="muted">Seat tokens on the LAN are unchanged.</p>`, null);
}

export function stationOnly(who) {
  return layout('Your own screen', '', '<div class="stack"><h1>Your own screen</h1><section class="card"><p>Do this on your own screen.</p><p class="small"><a class="tap" href="/ship">Back to Ship</a></p></section></div>', who);
}

/* a list that shows its first few rows and folds the rest, so a long section never pushes the next one off a phone.
 * The fold carries a name (data-k): the page keeps an open fold open across a redraw by that name */
const fold = (list, now, sub, show = 5, key = '') => (!list.length ? '' : rows(list.slice(0, show), now, sub)
  + (list.length > show ? `<details class="more"${key ? ` data-k="${esc(key)}"` : ''}><summary>${list.length - show} more</summary>${rows(list.slice(show), now, sub)}</details>` : ''));
/* why a ticket is held, in one line. The pill already says "blocked by its worker", so the holder is named here
 * only when it is someone else */
const heldWhy = (t, rOpts) => `${t.hold && t.hold.kind !== 'worker' ? esc(holdWords(t)) + ': ' : ''}${linkifyPlainText(t.reason || 'no reason given', rOpts)}`;
/* the whole house, under what waits on him and under what is stuck: what seats hold now, what closed in the last
 * two days, what nobody has taken, and what a seat or a lead has parked. Each row carries one plain line saying
 * where the ticket stands, so he need not open a card or a chat to know what is going on. The board asks him for
 * nothing here, but a seat's words may: so the heading claims nothing, and parked work shows its reasons open.
 * A hold only he can lift is not here; it has its own section above */
function house(x, now, isStation = false) {
  const rOpts = { links: !isStation };
  // who, and the words; with the line's own age when something lesser (a file, a link) touched the ticket since
  const said = (t) => `${t.checkProblem ? esc(t.checkProblem) + ' · ' : ''}${t.last.you ? 'you' : esc(t.last.by)}${t.touched - t.last.at > 90000 ? ', ' + ago(t.last.at, now) : ''}: ${linkifyPlainText(t.last.text, rOpts)}`;
  const working = (x.working || []).map((t) => ({ ...t, updated: t.touched })); const queued = x.queuedUp || [];
  // a finished row's age is the age of its close, not of a note someone filed on it afterwards
  const finished = (x.finished || []).map((t) => ({ ...t, updated: t.closedAt || t.updated }));
  // parked work is never folded and its reason never cut: any of them may be the one a seat addressed to him
  const parked = (x.blocked || []).filter((t) => !t.his && !t.ranOut && !t.seatless)
    .sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id, 'en', { numeric: true }));
  if (!working.length && !queued.length && !finished.length && !parked.length) return '';
  return `<section class="stack" aria-label="The rest of the house"><h2>Everything else</h2><p class="small muted">What the seats are doing.</p></section>
${section(`In work now (${working.length})`, fold(working, now, said, 6, 'house-work'))}
${section(`Finished in the last two days (${finished.length})`, fold(finished, now, (t) => (t.result ? linkifyPlainText(t.result, rOpts) : 'closed with no evidence line') + (t.skipped ? ' · Skipped: ' + linkifyPlainText(t.skipped, rOpts) : ''), 4, 'house-done'))}
${section(`Queued (${queued.length})`, fold(queued, now, (t) => [t.gate ? `gate · wakes at ${esc(utcShort(t.notBefore))}` : t.waitingTime && t.notBefore ? `wakes at ${esc(utcShort(t.notBefore))} (in ${span(t.notBefore - now)})` : '', !t.gate && !t.worker ? 'no worker yet' : '', t.waitsOn.length ? `waits on ${t.waitsOn.map((id) => tLink(id)).join(', ')}` : ''].filter(Boolean).join(' · '), 3, 'house-queued'))}
${section(`Parked (${parked.length})`, rows(parked, now, (t) => heldWhy(t, rOpts)))}`;
}

const QUEUE_STATUS = {
  ready: ['ready now', ' ok'],
  paced_room: ['paced (room cap)', ' wait'],
  paced_seat: ['paced (seat gap)', ' wait'],
  busy: ['seat busy', ' hold'],
  settling: ['settling', ''],
};
function wakeQueueBlock(q, now) {
  if (!q || !q.queued || !q.queued.length) return '';
  const items = q.queued.map((entry) => {
    const [label, cls] = QUEUE_STATUS[entry.status] || [entry.status, ''];
    const tickets = [...new Set(entry.items.map((i) => i.ticket).filter(Boolean))].map((id) => tLink(id)).join(', ');
    const kinds = [...new Set(entry.items.map((i) => i.kind))].join(', ');
    const nextIn = entry.readyAt && entry.readyAt > now ? ` · next in ${span(entry.readyAt - now)}` : '';
    return `<li><span class="t"><span class="mono">#${entry.position}</span> ${sLink(entry.seat) || esc(entry.seat)}${tickets ? ' · ' + tickets : ''}</span><span class="pill${cls}">${esc(label)}</span><span class="sub">${entry.count} wake${entry.count === 1 ? '' : 's'} (${esc(kinds)})${entry.project ? ' · ' + pLink(entry.project) : ''}${nextIn}</span></li>`;
  }).join('');
  return `<section class="stack" id="wake-queue"><h2>Wake queue (${q.queued.length})</h2><p class="small muted">Room pace: ${q.roomUsed} of ${q.roomCap} wakes sent in the last ${Math.round((q.roomWindowMs || 60000) / 1000)} s. Most important first; busy seats wait until free.</p><ul class="rows">${items}</ul></section>`;
}

function renewCard(b, now, { transportOk = true, meshUrl = null } = {}) {
  const pillCls = b.loggedIn === false || b.expired ? 'bad' : 'wait';
  const statusText = b.loggedIn === false
    ? (b.canRenew ? 'Signed out (no prior account; any Claude account will be accepted).' : 'Signed out.')
    : b.unknownExpiry
      ? 'Signed in, but no expiry date could be read.'
      : b.expiresAt
        ? (b.expired ? `Expired ${utcShort(b.expiresAt)}.` : `Expires ${utcShort(b.expiresAt)} (${span(Math.max(60000, b.expiresAt - now))}).`)
        : 'No expiry recorded yet.';
  if (!b.canRenew) {
    return `<article class="card yours" data-renew-box="${esc(b.box)}">
<div class="meta"><span class="pill ${pillCls}">Claude sign-in</span><b>${esc(b.box)}</b>${b.expiresAt ? `<span>${esc(utcShort(b.expiresAt))}</span>` : ''}</div>
<h3>Claude sign-in on ${esc(b.box)}</h3>
<p class="small muted">${esc(statusText)} Sign in on ${esc(b.box)} directly to renew it.</p></article>`;
  }
  const action = !transportOk
    ? `<div class="warn">Open the board over the NetBird mesh or HTTPS to renew this sign-in.${meshUrl ? ` <a href="${esc(meshUrl)}">Open over mesh</a>` : ''}</div>`
    : `<div class="opts renew-start-wrap"><button type="button" class="go" data-renew-start="${esc(b.box)}">Renew ${esc(b.box)}</button></div>
<div class="renew-step" hidden><p class="small muted renew-mode" hidden></p><a class="preview-btn renew-link" href="#" target="_blank" rel="noreferrer noopener"><span class="preview-lab">1. Open Anthropic sign-in</span><span class="preview-go" aria-hidden="true">&#8599;</span></a>
<label for="rc-${esc(b.box)}">2. Paste the code Anthropic gives you</label><input id="rc-${esc(b.box)}" type="text" class="renew-code" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="Paste code here">
<div class="opts"><button type="button" class="go" data-renew-complete="${esc(b.box)}">Finish sign-in</button><button type="button" class="quiet" data-renew-cancel="${esc(b.box)}">Cancel</button></div></div>`;
  return `<article class="card yours" data-renew-box="${esc(b.box)}">
<div class="meta"><span class="pill ${pillCls}">Claude sign-in</span><b>${esc(b.box)}</b>${b.expiresAt ? `<span>${esc(utcShort(b.expiresAt))}</span>` : ''}</div>
<h3>Renew Claude sign-in on ${esc(b.box)}</h3>
<p class="small muted">${esc(statusText)} The sign-in link and code stay in memory only and are never saved to the board.</p>
${action}<p class="err" hidden role="alert"></p></article>`;
}

function listenStrip(m) {
  if (!m) return '';
  const meta = [m.length, m.moreCount > 0 ? `+${m.moreCount} more` : ''].filter(Boolean).join(' · ');
  const action = m.audioSrc
    ? `<button type="button" class="go listen-play" data-listen-play="${esc(m.audioSrc)}" data-listen-key="${esc(m.key)}">Play</button><audio class="listen-audio" controls preload="none" hidden></audio>`
    : `<a class="listen-go" href="${esc(m.href)}">Read</a>`;
  return `<div class="listen-strip" role="region" aria-label="New report or episode" data-listen-key="${esc(m.key)}"><a class="listen-title" href="${esc(m.href)}">${esc(m.title)}</a>${meta ? `<span class="small muted">${esc(meta)}</span>` : ''}${action}</div>`;
}

export function home(x, who, opts = {}) {
  const now = x.at;
  const isStation = Boolean(who && who.isStation === true);
  const rOpts = { links: !isStation };
  const by = opts.by === 'project' || opts.by === 'seat' ? opts.by : 'now';
  const listenHtml = listenStrip(opts.unopenedMedia);
  const ca = x.claudeAuth || { due: [], recentlyRenewed: [], boxes: [], meshUrl: null };
  const transportOk = opts.transportOk !== false;
  const renewCards = isStation ? '' : (ca.due || []).map((b) => renewCard(b, now, { transportOk, meshUrl: ca.meshUrl })).join('');
  const renewedStrips = (ca.recentlyRenewed || []).map((b) => `<div class="strip">Renewed Claude sign-in on <b>${esc(b.box)}</b> · expires ${esc(utcShort(b.expiresAt))}</div>`).join('');
  const n = x.waitingTotal + (isStation ? 0 : (ca.due || []).length);
  const homeBase = by === 'now' ? '/' : `/?by=${by}`;
  // one card per ask that reached him (T245: a card carries its own ask), and one per done ticket whose check is his
  const his = x.his; const cardOf = (t) => (t.ask ? askCard(t, now, isStation, homeBase) : checkCard(t, now, isStation, homeBase));
  const deferredList = Array.isArray(x.deferred) ? x.deferred : [];
  const putOffBlock = deferredList.length
    ? `<section class="stack" aria-label="Put off for later"><details class="more" id="put-off" data-k="put-off"><summary>Put off for later (${deferredList.length})</summary><p class="small muted">Not answered. Timed cards come back by themselves; cards with your own words wait for the asking seat or your tap on Bring back.</p><div class="stack">${deferredList.map(cardOf).join('')}</div></details></section>`
    : '';
  const tabs = `<div class="view-tabs" role="navigation" aria-label="List view"><a href="/" class="tab${by === 'now' ? ' on' : ''}"${by === 'now' ? ' aria-current="page"' : ''}>Now</a><a href="/?by=project" class="tab${by === 'project' ? ' on' : ''}"${by === 'project' ? ' aria-current="page"' : ''}>By project</a><a href="/?by=seat" class="tab${by === 'seat' ? ' on' : ''}"${by === 'seat' ? ' aria-current="page"' : ''}>By seat</a></div>`;
  const decided = x.justDecided.map((d) => `<div class="strip">You chose: <b>${esc(d.choice)}</b> on "${linkifyPlainText(d.what, rOpts)}"${d.applied ? ` · ${esc(effectText(d.applied))}` : ''}${d.note ? ` · note "${linkifyPlainText(d.note, rOpts)}"` : ''} · ${toldWords(d)} · ${tLink(d.ticket.id, 'Open ' + esc(d.ticket.id))}</div>`).join('');
  const tally = n + x.justDecided.length ? `<div class="tally" aria-hidden="true">${x.justDecided.map(() => '<i class="d"></i>').join('')}${Array.from({ length: n }, () => '<i></i>').join('')}</div>` : '';
  const restTodo = his.todo.length + his.older.length;
  const subLinks = [
    by === 'now' && x.todo && x.todo.length ? `<a class="tap" href="#${restTodo ? 'todo' : his.fresh.some((t) => t.ask && t.ask.action) ? 'new' : 'next'}">${x.todo.length} to do, when you can</a>` : '',
    deferredList.length ? `<a class="tap" href="#put-off">${deferredList.length} put off</a>` : '',
  ].filter(Boolean).join(' · ');

  if (by === 'project' || by === 'seat') {
    const allActive = Array.isArray(opts.activeCards) ? opts.activeCards : [];
    const grouped = new Map();
    for (const item of allActive) {
      const k = by === 'project'
        ? (item.project || '')
        : (item.ask ? item.ask.by : (item.worker || ''));
      if (!grouped.has(k)) grouped.set(k, []);
      grouped.get(k).push(item);
    }
    const projIdx = new Map((x.projects || []).map((p, i) => [p.name, i]));
    const keys = [...grouped.keys()].sort((a, b) => {
      if (!a && b) return 1;
      if (a && !b) return -1;
      if (by === 'project') {
        const ai = projIdx.has(a) ? projIdx.get(a) : projIdx.size;
        const bi = projIdx.has(b) ? projIdx.get(b) : projIdx.size;
        return ai - bi || a.localeCompare(b);
      }
      return grouped.get(b).length - grouped.get(a).length || a.localeCompare(b);
    });
    const groupsHtml = keys.map((k) => {
      const items = grouped.get(k);
      const head = by === 'project'
        ? (k ? `${pLink(k)} (${items.length})` : `No project (${items.length})`)
        : (k ? `${sLink(k)} (${items.length})` : `Unassigned (${items.length})`);
      return `<section class="stack" data-group-${by}="${esc(k || 'none')}"><h2>${head}</h2>${items.map(cardOf).join('')}</section>`;
    }).join('');
    const totalCount = allActive.length + (ca.due || []).length;
    const summaryLine = allActive.length
      ? `<p class="small muted">${allActive.length} open item${allActive.length === 1 ? '' : 's'} across ${keys.length} ${by}${keys.length === 1 ? '' : 's'} (questions and to-dos together; newest first in each ${by}).</p>`
      : (!renewCards ? '<p class="calm">Nothing waits on you right now.</p>' : '');
    const body = `${listenHtml}<div class="stack"><h1>${n ? (n === 1 ? '1 thing waits on you' : n + ' things wait on you') : 'Nothing waits on you'}</h1>${tally}${tabs}${subLinks ? `<p class="small">${subLinks}</p>` : ''}${summaryLine}</div>
${renewCards ? `<section class="stack" aria-label="Claude sign-ins"><h2>Claude sign-in (${(ca.due || []).length})</h2>${renewCards}</section>` : ''}
${groupsHtml}
${renewedStrips ? `<section class="stack"><h2>Renewed recently</h2>${renewedStrips}</section>` : ''}
${decided ? `<section class="stack"><h2>Decided in the last hour</h2>${decided}</section>` : ''}
${putOffBlock}
<p class="small muted" data-active-total="${totalCount}"><a class="tap" href="/">Back to Now view</a> for the rest of the house.</p>`;
    return layout(by === 'project' ? 'By project · muster' : 'By seat · muster', '/', body, who);
  }

  const cards = renewCards + his.asks.map(cardOf).join('');
  // the first few cards of a group, and the rest of it behind one tap
  const few = (list, show, key, more) => list.slice(0, show).map(cardOf).join('')
    + (list.length > show ? `<details class="more" data-k="${key}"><summary>${list.length - show} ${more}</summary><div class="stack">${list.slice(show).map(cardOf).join('')}</div></details>` : '');
  const nextBlock = his.next ? `<section class="stack" id="next" aria-label="Next"><h2>Next</h2><p class="small muted">${his.next.chosenBy === who?.name ? 'You' : sLink(his.next.chosenBy)} put this on top, ${ago(his.next.chosenAt, now)}.</p>${askCard(his.next, now, isStation, homeBase)}</section>` : '';
  const newBlock = his.fresh.length ? `<section class="stack" id="new" aria-label="New today"><h2>New today (${his.fresh.length})</h2>${his.fresh.length > 1 ? `<ul class="rows toc">${his.fresh.map((t) => `<li><a href="${t.ask ? '#' + esc(t.ask.id) : '/t/' + esc(t.id)}">${esc(t.ask ? t.ask.what : t.title)}</a><span class="small muted">${t.ask ? esc(t.ask.id) + (t.ask.action ? ' · to do' : ' · question') : esc(nm(t)) + ' · yours to check'}</span></li>`).join('')}</ul>` : ''}${few(his.fresh, 5, 'new-more', 'more from today')}</section>` : '';
  const todoBlock = restTodo ? `<section class="stack" id="todo" aria-label="Yours to do"><h2>Yours to do, when you can (${restTodo})</h2><p class="small muted">Nothing here is a decision and nothing here pages you.</p>${few(his.todo, 3, 'todo-more', 'more to do')}${his.older.length ? `<details class="more" data-k="todo-older"><summary>Older (${his.older.length})</summary><div class="stack">${his.older.map(cardOf).join('')}</div></details>` : ''}</section>` : '';
  const calls = x.calls.map((c) => `<li data-card data-kind="overturn" data-approval="${esc(c.approval)}" data-path="/api/tickets/${esc(c.ticket.id)}/overturn" style="display:block;padding:8px 16px">
<div class="meta">${pLink(c.ticket.project)}${tLink(c.ticket.id)}<span>${sLink(c.by)} ${c.answered ? 'answered it as the seat\'s own to do' : 'under ' + esc(c.under)}, ${ago(c.at, now)}</span></div>
<div>${linkifyPlainText(c.what, rOpts)}${c.answered ? '' : `: <b>${esc(c.choice)}</b>`}${c.note ? ` <span class="muted">(${linkifyPlainText(c.note, rOpts)})</span>` : ''}</div>
${c.overturned ? '<span class="pill bad">overturned</span>' : (isStation ? '<span class="small muted">Do this on your own screen.</span>' : `<button type="button" class="quiet" data-reveal="1">Overturn</button>
<div class="confirm" hidden><textarea aria-label="Why" placeholder="Why (the seat, its lead and the router are told; the work stops until you say go on)"></textarea><button type="button" class="go">Overturn it</button></div><p class="err" hidden role="alert"></p>`)}</li>`).join('');
  const trouble = x.stale.length + x.idle.length + (x.seatless || []).length + x.blocked.length + x.deadBlocked.length + x.unchecked.length + x.failed.length + x.backup.problems.length + (x.door ? x.door.problems.length : 0) + (x.forge && x.forge.unseen ? x.forge.unseen.length : 0);
  const forgeWarn = (() => {
    if (!x.forge) return '';
    const bits = [];
    if (x.forge.unseen && x.forge.unseen.length) {
      const total = x.forge.unseen.reduce((a, u) => a + u.count, 0);
      const names = x.forge.unseen.map((u) => `${esc(u.repo)} (${u.count})`).join(', ');
      bits.push(`<div class="warn">${total} finished ticket${total === 1 ? '' : 's'} cannot be verified because the board can't see this repo: ${names}.</div>`);
    }
    if (x.forge.rateLimitedUntil && x.forge.rateLimitedUntil > now) {
      bits.push(`<div class="warn">GitHub rate limit reached; forge checks paused until ${esc(utcShort(x.forge.rateLimitedUntil))}.</div>`);
    }
    return bits.length ? `<section><h2>Forge checks</h2>${bits.join('')}</section>` : '';
  })();
  const rv = x.reviews;
  const body = `${listenHtml}<div class="stack"><h1>${n ? (n === 1 ? '1 thing waits on you' : n + ' things wait on you') : 'Nothing waits on you'}</h1>${tally}${tabs}${subLinks ? `<p class="small">${subLinks}</p>` : ''}</div>
${nextBlock}
${newBlock}
${cards ? `<section class="stack" aria-label="Your short list">${his.fresh.length || his.next ? '<h2>Waiting longer</h2>' : ''}${cards}</section>` : (trouble || his.fresh.length || his.next || (x.todo && x.todo.length) || deferredList.length ? '' : '<p class="calm">Nothing is stuck. The crew is working.</p>')}
${renewedStrips ? `<section class="stack"><h2>Renewed recently</h2>${renewedStrips}</section>` : ''}
${section('After these', rows(his.after, now, (t) => (t.approval ? linkifyPlainText(t.approval.what, rOpts) : 'done: yours to check'), (t) => (t.approval ? t.approval.id : '')))}
${decided ? `<section class="stack"><h2>Decided in the last hour</h2>${decided}</section>` : ''}
${todoBlock}
${putOffBlock}
${section('With a lead or the router, not yet yours', rows(x.inFlight, now, (t) => `${esc(t.approval.by)} asks: ${linkifyPlainText(t.approval.what, rOpts)} · with ${esc(t.holder || 'its lead')} · climbs in ${span(t.climbsAt - now)}`))}
${section('Held, and only you can lift it', rows(x.blocked.filter((t) => t.his), now, (t) => heldWhy(t, rOpts)))}
${section('Blocked on you: a seat parked it waiting on you, with no ask', rows(x.blocked.filter((t) => t.onHim), now, (t) => linkifyPlainText(t.reason, rOpts)))}
${section('An ask ran out with no answer', rows(x.blocked.filter((t) => t.ranOut), now, (t) => heldWhy(t, rOpts)))}
${x.door && x.door.problems.length ? `<section><h2>The HTTPS address</h2><div class="warn">${x.door.problems.map(esc).join('; ')}. The http address still works.</div></section>` : ''}
${forgeWarn}
${x.backup.problems.length ? `<section><h2>Backups</h2><div class="warn">${x.backup.problems.map(esc).join('; ')}.</div></section>` : ''}
${section('Stale: the worker went quiet', rows(x.stale, now))}
${section('Given to a name the board has no seat for', rows(x.seatless || [], now, (t) => `${t.noSeat.map(esc).join(' and ')} hold${t.noSeat.length === 1 ? 's' : ''} no board token, so nobody can take it. Open it and give it to another seat.${t.state === 'blocked' && t.blocked ? ' It was parked: ' + linkifyPlainText(t.blocked, rOpts) : ''}`))}
${section('Could start, and nobody has touched it for over a day', rows(x.idle, now, (t) => (t.worker ? `assigned to ${esc(t.worker)}; told after a day, then its lead, then the router` : t.lead ? `no worker; its lead ${esc(t.lead)} is told, then the router` : 'no worker and no lead; the router is told')))}
${section('Cannot start: waits on a ticket that was canceled or failed', rows(x.deadBlocked, now, (t) => 'waits on ' + t.deadBlockers.map((id) => tLink(id)).join(', ')))}
${section('Marked done, not yet checked for over a day', rows(x.unchecked, now, (t) => (t.checkProblem ? esc(t.checkProblem) : '')))}
${section('Failed this week', rows(x.failed, now))}
${house(x, now, isStation)}
${wakeQueueBlock(x.wakeQueue, now)}
${section('Calls made in your name (7 days)', calls ? `<ul class="rows">${calls}</ul>` : '')}
<section class="stack"><h2>The board</h2>
<p class="small ${x.pulse.quiet ? 'err' : 'muted'}">Last write by a seat: ${when(x.pulse.lastSeatWrite, now)}. Your last decision here: ${when(x.pulse.lastHumanAct, now)}.${x.pulse.quiet ? ' No seat has written in three days: the board is not being used.' : ''}</p>
${rv.passed + rv.failed ? `<p class="small muted">Peer reviews this week: ${rv.passed} passed, ${rv.failed} sent back.${rv.failed === 0 && rv.passed >= 5 ? ' Not one was sent back. When everyone agrees, look at one yourself.' : ''}</p>` : ''}
${rv.onTheirWord ? `<p class="small muted">${rv.onTheirWord} closed this week on ${rv.onTheirWord === 1 ? 'its' : 'their'} worker's word, on ${rv.onTheirWord === 1 ? 'a ticket' : 'tickets'} you marked as having nothing to judge. Nobody checked ${rv.onTheirWord === 1 ? 'it' : 'those'}.</p>` : ''}
${rv.selfChecked ? `<p class="small muted">${rv.selfChecked} closed this week on a forge check its own worker chose. That proves a push, not more.</p>` : ''}
${x.backup.configured && !x.backup.problems.length ? `<p class="small muted">Last backup ${ago(x.backup.last?.at, now)}; last restore drill ${ago(x.backup.restore?.at, now)}.${(x.backup.copies || []).length ? ' Copies: ' + x.backup.copies.map((c) => `${esc(c.name)} ${c.at === null ? 'not yet' : ago(c.at, now)}${c.every === 24 ? '' : ` (every ${c.every} h)`}`).join(', ') + '.' : ''}</p>` : ''}</section>
${section('Projects', projectGrid(x.projects))}`;
  return layout('muster', '/', body, who);
}

const projectGrid = (list) => (list.length ? `<div class="grid">${list.map((p) => `<a class="card proj" href="/p/${enc(p.name)}"><b>${esc(p.name)}</b>
<span>${p.lead ? 'lead ' + esc(p.lead) : 'no lead'}</span><span>${p.open} open${p.waiting ? ' · ' + p.waiting + ' yours' : ''} · ${p.done} done</span></a>`).join('')}</div>` : '<p class="muted">No projects yet. Make one on the Setup page.</p>');

export function projects(x, who) {
  return layout('Projects', '/p', `<h1>Projects</h1>${projectGrid(x.projects)}`, who);
}

const openForm = (project, worker) => `<form class="card" data-post="/api/tickets" data-check="1"><input type="hidden" name="project" value="${esc(project)}">
<label for="o-title">Open a ticket${worker ? ' for ' + esc(worker) : ' in ' + esc(project)}</label><input id="o-title" type="text" name="title" required maxlength="200" placeholder="What is to be done">
${worker ? `<input type="hidden" name="worker" value="${esc(worker)}">` : '<label for="o-worker">For (a seat\'s name; empty for anyone)</label><input id="o-worker" type="text" name="worker" maxlength="64">'}
<label for="o-why">Why (optional)</label><textarea id="o-why" name="why" rows="2" maxlength="${LIMITS.why}"></textarea>
<label for="o-check">Done when</label><select id="o-check" name="check"><option value="human">I say it is right</option><option value="ack">the seat says it is done (nothing for me to judge or tap)</option><option value="later">its lead or the router sets a check</option></select>
<button type="submit" class="go">Open it</button></form>`;

export function project(v, who) {
  const now = v.at;
  const isStation = Boolean(who && who.isStation === true);
  const rOpts = { links: !isStation };
  const isOpen = (t) => !['checked_done', 'failed', 'canceled'].includes(t.state);
  const yours = v.tickets.filter((t) => t.state === 'needs_human' || (t.state === 'claimed_done' && t.check && t.check.kind === 'human'));
  // a ticket with an ask still with its lead or the router, whatever stage its other asks are at (T245)
  const asks = v.tickets.filter((t) => asksAt(t, ['lead', 'foreman']).length);
  const open = v.tickets.filter((t) => isOpen(t) && !yours.includes(t) && !asks.includes(t));
  const closed = v.tickets.filter((t) => !isOpen(t)).slice(0, 10);
  const actSec = isStation ? '' : `<section class="stack"><h2>Act on this project</h2>${openForm(v.name, '')}
<form class="card" data-post="/api/projects"><input type="hidden" name="name" value="${esc(v.name)}"><label for="p-lead">Lead (a seat's name; empty for none)</label>
<input id="p-lead" type="text" name="lead" maxlength="64" value="${esc(v.lead || '')}"><button type="submit" class="go">Set the lead</button></form></section>`;
  const body = `<div class="stack"><h1>${esc(v.name)}</h1><p class="meta"><span>Lead: ${v.lead ? sLink(v.lead) : 'none; asks go to the router'}</span></p></div>
${section('Yours', rows(yours, now, (t) => (asksAt(t, ['human']).map((a) => linkifyPlainText(a.what, rOpts)).join('; ') || 'done: yours to check')))}
${section('Asks with its lead or the router', rows(asks, now, (t) => asksAt(t, ['lead', 'foreman']).map((a) => `${esc(a.by)} asks: ${linkifyPlainText(a.what, rOpts)}`).join('; ')))}
${section('Open', rows(open, now, (t) => (t.state === 'blocked' ? esc(holdWords(t)) + (t.blocked ? ': ' + linkifyPlainText(t.blocked, rOpts) : '') : '')) || '<p class="muted">Nothing open.</p>')}
${section('Closed (latest 10)', rows(closed, now))}
${actSec}`;
  return layout(v.name, '/p', body, who);
}

function mediaLinkLine(m) {
  if (!m) return '';
  const prefix = m.kind === 'episode' ? 'Latest episode' : 'Latest log';
  const suffix = m.length ? ` (${m.length})` : '';
  return `<p class="small"><a class="tap" href="${esc(m.href)}">${prefix}: ${esc(m.title)}${esc(suffix)}</a></p>`;
}

export function seat(v, who) {
  const now = v.at;
  const isStation = Boolean(who && who.isStation === true);
  const rOpts = { links: !isStation };
  const giveWork = isStation ? '' : `<section class="stack"><h2>Give it work</h2>${v.leads.length ? openForm(v.leads[0], v.name) : `<p class="small muted">Open a ticket for ${esc(v.name)} from a project's page.</p>`}</section>`;
  const body = `<div class="stack"><h1>${esc(v.name)}</h1><p class="meta"><span class="pill ${v.live ? 'ok' : ''}">${v.live ? 'live' : 'quiet'}</span>
<span>${[v.vendor, v.box].filter(Boolean).map(esc).join(' on ')}</span><span>seen ${ago(v.lastSeen, now)}</span><span>woken ${v.wakes} time${v.wakes === 1 ? '' : 's'} this week</span>
${v.leads.length ? `<span>leads ${v.leads.map(pLink).join(', ')}</span>` : ''}</p>${mediaLinkLine(v.latestMedia)}</div>
${section('What it holds', rows(v.holds, now, (t) => (asksAt(t).length ? `asks: ${asksAt(t).map((a) => linkifyPlainText(a.what, rOpts)).join('; ')}` : t.state === 'blocked' ? esc(holdWords(t)) : '')) || '<p class="muted">Nothing open. Open a ticket for it below.</p>')}
${v.days && v.days.length ? `<section class="stack"><h2>Its days</h2>${v.days.map((d) => dayCard(d, true, isStation)).join('')}</section>` : ''}
${section('Reviews it owes', rows(v.reviews, now))}
${section('Closed lately', rows(v.closed, now))}
${section('What the board told it lately', wakeList(v.wakeLog, now, 'seat', isStation))}
<p class="small muted">To say something to ${esc(v.name)}, open one of its tickets: what you say there reaches it in your words.</p>
${giveWork}`;
  return layout(v.name, '/crew', body, who);
}

/* intake: he hands something in. Text, pictures or files; for a seat or a box, or for nobody named. */
export function intake(names, who) {
  const tag = (n) => (names.leads && names.leads[n] ? ' \u00b7 leads ' + names.leads[n] : '');
  const opt = (n) => `<option value="${esc(n)}">${esc(n + tag(n))}</option>`;
  const groups = (names.groups || []).map((g) => `<optgroup label="${esc(g.box || 'Box not on record')}">${g.seats.map(opt).join('')}</optgroup>`).join('');
  const projects = (names.projects || []).map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
  const body = `<div class="stack"><h1>Hand something in</h1><p class="muted small">Write it, or add pictures or files, or both. Pick a seat to send it straight there. Leave that alone and it goes to the lead of the project you pick, or to the router, who sorts it.</p></div>
<form class="card" data-intake><label for="i-text">What is it?</label><textarea id="i-text" name="text" rows="5" maxlength="20000" placeholder="An idea, a bug, a thing to look at..."></textarea>
<label for="i-files">Pictures or files (up to ten, 8 MB each)</label><input id="i-files" type="file" name="files" multiple style="font:inherit;width:100%;min-height:44px">
<label for="i-to">For (optional)</label><select id="i-to" name="to"><option value="">Nobody named</option>${groups}</select>
<label for="i-project">Project (optional)</label><select id="i-project" name="project"><option value="">Where its receiver works, or Intake</option>${projects}</select>
<label class="hush"><input type="checkbox" id="hush"> No wake-up: do not wake the seat for this</label>
<button type="submit" class="go">Send</button></form>
<p class="small muted">It becomes a ticket you can follow. When the seat has dealt with it, it is listed on your short list as finished, with what was done, and asks nothing more of you. If the work changed hands part way, it comes to you as a card to see instead. Reopen it if it is not right.</p>`;
  return layout('Hand something in', '/new', `<div data-own-screen-guard="1">${body}</div>`, who);
}

const fileSize = (n) => (n < 1024 ? n + ' B' : n < 1048576 ? Math.round(n / 1024) + ' KB' : (n / 1048576).toFixed(1) + ' MB');
const filesBlock = (t) => ((t.files || []).length ? `<section class="stack" id="files"><h2>Files (${t.files.length})</h2><div class="files"><span class="lab">${filesLabel(t.files)}</span>${t.files.map((f) => media(t, f, `/t/${t.id}#files`)).join('')}</div></section>` : '');

/* the Tickets page's status list, in his words, and which tickets each one means */
const ENDED = ['checked_done', 'failed', 'canceled'];
const STATUS = [
  ['open', 'Open', (t) => !ENDED.includes(t.state)],
  ['you', 'Waiting on you', (t) => t.state === 'needs_human' || (t.state === 'claimed_done' && !!t.check && t.check.kind === 'human')],
  ['work', 'Being worked on', (t) => t.state === 'claimed'],
  ['queued', 'Queued', (t) => t.state === 'queued'],
  ['stuck', 'Asked or blocked', (t) => ['needs_lead', 'needs_foreman', 'blocked'].includes(t.state)],
  ['check', 'Done, waiting on a check', (t) => t.state === 'claimed_done'],
  ['closed', 'Closed', (t) => ENDED.includes(t.state)],
];

/* Every ticket, narrowed by what he picked: words in the title (or a ticket's number), a status, a project, a seat.
 * The form is a plain GET, so it works with no script and a narrowed list is a link he can keep. */
export function tickets(all, now, pick, who, projects = []) {
  const status = STATUS.find(([v]) => v === pick.s);
  const q = pick.q.toLowerCase();
  const num = /^[te]?\d+$/.test(q) ? 'T' + q.replace(/^[te]/, '') : ''; // a number, its T or an epic's E
  const byNum = (t) => t.id === num && (!q.startsWith('e') || t.epic === true); // an E names only an epic
  const list = all.filter((t) => (!q || String(t.title || '').toLowerCase().includes(q) || byNum(t))
    && (!status || status[2](t)) && (!pick.project || (t.project || '') === pick.project) && (!pick.seat || t.worker === pick.seat));
  const narrowed = !!(q || status || pick.project || pick.seat);
  const opt = (v, label, cur) => `<option value="${esc(v)}"${v && v === cur ? ' selected' : ''}>${esc(label)}</option>`;
  const names = (xs) => [...new Set(xs.filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const form = `<form method="get" action="/tickets" class="card filters" data-auto>
<label for="f-q">Words in the title, or a ticket number</label><div class="find"><input id="f-q" type="text" name="q" value="${esc(pick.q)}" maxlength="80" autocomplete="off" enterkeyhint="search"><button type="submit" class="go">Show</button></div>
<div class="pick"><div><label for="f-s">Status</label><select id="f-s" name="s">${opt('', 'Any status', '')}${STATUS.map(([v, l]) => opt(v, l, pick.s)).join('')}</select></div>
<div><label for="f-p">Project</label><select id="f-p" name="project">${opt('', 'Any project', '')}${names([...projects, ...all.map((t) => t.project)]).map((p) => opt(p, p, pick.project)).join('')}</select></div>
<div><label for="f-w">Seat</label><select id="f-w" name="seat">${opt('', 'Any seat', '')}${names(all.map((t) => t.worker)).map((w) => opt(w, w, pick.seat)).join('')}</select></div></div></form>`;
  const count = narrowed
    ? `<p class="small muted count">${list.length} of ${all.length} tickets. <a class="tap" href="/tickets">Clear filters</a></p>${list.length ? '' : '<p class="muted">Nothing matches.</p>'}`
    : `<p class="small muted count">${all.length} ticket${all.length === 1 ? '' : 's'}</p>`;
  const newest = (a, b) => b.updated - a.updated;
  const open = list.filter((t) => !ENDED.includes(t.state)).sort(newest);
  const ended = list.filter((t) => ENDED.includes(t.state)).sort(newest);
  const most = narrowed ? 200 : 50;
  const body = `<h1>Tickets</h1>${form}<div class="stack">${count}</div>
${section('Open', rows(open, now) || (narrowed ? '' : '<p class="muted">Nothing open.</p>'))}
${section(ended.length > most ? `Closed (latest ${most} of ${ended.length})` : 'Closed', rows(ended.slice(0, most), now))}`;
  return layout('Tickets', '/tickets', body, who);
}

export function crew(x, who, opts = {}) {
  const now = x.at;
  const seatMedia = opts.seatMedia instanceof Map ? opts.seatMedia : new Map();
  const hasPortrait = typeof opts.hasPortrait === 'function' ? opts.hasPortrait : () => false;
  const hasClassicPortrait = typeof opts.hasClassicPortrait === 'function' ? opts.hasClassicPortrait : () => false;
  const crewProfiles = opts.crewProfiles instanceof Map ? opts.crewProfiles : new Map();
  const showClassic = Boolean(opts.showClassic);
  const anyClassic = x.seats.some((s) => hasClassicPortrait(s.name));
  const classicToggle = anyClassic
    ? (showClassic
      ? '<a class="tap" href="/crew">Hide classic portraits</a>'
      : '<a class="tap" href="/crew?classic=1">Show classic portraits</a>')
    : '';
  const body = `<h1>Meet the crew</h1><p class="crew-bar"><a class="tap" href="/days">Daily pages</a><a class="tap" href="/reports?view=lounge">Observation Lounge</a>${classicToggle}</p><section class="stack">${x.seats.map((s) => {
    const profile = crewProfiles.get(s.name) || null;
    const hasCurr = hasPortrait(s.name);
    const hasOld = hasClassicPortrait(s.name);
    const mono = esc(String(s.name || '?').replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?');
    const currBox = hasCurr
      ? `<div class="crew-av-wrap"><span class="crew-av"><img src="/theme/seats/${enc(s.name)}" alt="${esc(s.name)}" loading="lazy"></span>${showClassic && hasOld ? '<span class="crew-av-cap">Current</span>' : ''}</div>`
      : `<div class="crew-av-wrap"><span class="crew-av" aria-hidden="true">${mono}</span>${showClassic && hasOld ? '<span class="crew-av-cap">Current</span>' : ''}</div>`;
    const oldBox = showClassic && hasOld
      ? `<div class="crew-av-wrap"><span class="crew-av"><img src="/theme/classic/${enc(s.name)}" alt="${esc(s.name)} (classic)" loading="lazy"></span><span class="crew-av-cap">Classic</span></div>`
      : '';
    const profilePills = [
      profile?.deck ? `<span class="pill">${esc(profile.deck)}</span>` : '',
      profile?.pronouns ? `<span class="pill">${esc(profile.pronouns)}</span>` : '',
      !showClassic && hasOld ? '<span class="pill">classic kept</span>' : '',
    ].filter(Boolean).join('');
    const roleLine = [profile?.role, profile?.bio].filter(Boolean).join(' · ');
    return `<article class="card"><div class="crew-card-head"><div class="crew-portraits">${currBox}${oldBox}</div><div class="crew-info"><div class="meta"><b style="color:var(--ink)">${sLink(s.name)}</b>${profilePills}${s.lastDay ? `<a href="${dayLink(s.lastDay, s.name)}">day ${esc(s.lastDay)}</a>` : ''}
<span class="pill ${s.live ? 'ok' : ''}">${s.live ? 'live' : 'quiet'}</span>${s.holdsToken === false ? '<span class="pill bad">no token: cannot be given work</span>' : ''}<span>${[s.vendor, s.box].filter(Boolean).map(esc).join(' on ') || ''}</span><span>seen ${ago(s.lastSeen, now)}</span><span>woken ${s.wakes} time${s.wakes === 1 ? '' : 's'} this week</span>${s.leads.length ? `<span>leads ${s.leads.map(pLink).join(', ')}</span>` : ''}</div>${roleLine ? `<p class="crew-bio">${esc(roleLine)}</p>` : ''}${mediaLinkLine(seatMedia.get(s.name))}</div></div>
${s.open.length ? `<details class="crew-tickets"><summary>${s.open.length} open ticket${s.open.length === 1 ? '' : 's'}</summary><ul class="rows" style="border:0">${s.open.map((t) => row(t, now)).join('')}</ul></details>` : '<p class="small muted">No open tickets.</p>'}</article>`;
  }).join('') || '<p class="muted">No seat has checked in yet.</p>'}</section>`;
  return layout('Crew', '/crew', body, who);
}

/* a seat's day: its lines by kind, then each journal entry folded, with the tickets it worked */
const DAY_HEAD = [['bet', 'Bets'], ['choice', 'Choices'], ['unsure', 'Unsure'], ['ask', 'Asks for you']];
const dayLink = (d, seat) => `/days?d=${enc(d)}#${enc(seat)}`;
function dayCard(d, withAsks = true, isStation = false) {
  const rOpts = { links: !isStation };
  const groups = DAY_HEAD.filter(([k]) => withAsks || k !== 'ask').map(([k, head]) => [head, d.lines.filter((l) => l.kind === k)]).filter(([, ls]) => ls.length);
  return `<article class="card" id="${esc(d.seat)}"><div class="meta"><b style="color:var(--ink)">${sLink(d.seat)}</b><span>${esc(d.date)}</span><span>written ${stampOf(d.at)}</span></div>
${groups.map(([head, ls]) => `<div><b>${head}</b><ul class="day">${ls.map((l) => `<li>${rich(l.text, null, rOpts)}</li>`).join('')}</ul></div>`).join('')}
${d.journals.map((j, i) => `<details data-k="j-${esc(d.seat)}-${esc(d.date)}-${i}"><summary>${esc(j.title)}</summary>${j.tickets.length ? `<p class="small muted">worked ${j.tickets.map((t) => tLink(t)).join(', ')}</p>` : ''}<div>${rich(j.text, null, rOpts)}</div></details>`).join('')}</article>`;
}

/* one date across every seat that wrote it: what they ask of him first, then each seat's day */
export function days(x, who) {
  const isStation = Boolean(who && who.isStation === true);
  if (!x.date) return layout('Days', '/crew', '<h1>Days</h1><p class="muted">No seat has written a day yet.</p>', who);
  const asks = x.days.flatMap((d) => d.lines.filter((l) => l.kind === 'ask').map((l) => `<li><span class="t">${rich(l.text, null, { links: !isStation })}</span><span class="small muted">${sLink(d.seat)}</span></li>`));
  const nav = x.dates.map((d) => (d === x.date ? `<b>${esc(d)}</b>` : `<a href="/days?d=${enc(d)}">${esc(d)}</a>`)).join(' · ');
  const body = `<h1>Days</h1><p class="small muted">${nav}</p>
${asks.length ? `<section><h2>Asks for you</h2><ul class="rows">${asks.join('')}</ul></section>` : ''}
<section class="stack"><h2>${esc(x.date)}: ${x.days.length} seat${x.days.length === 1 ? '' : 's'}</h2>${x.days.map((d) => dayCard(d, false, isStation)).join('')}</section>`;
  return layout('Days', '/crew', body, who);
}

/* who holds which shared card or box: what is held now, overdue first, and what was closed in the last 7 days */
export function holdings(x, who) {
  const at = x.at;
  const rOpts = { links: !(who && who.isStation === true) };
  const claim = (h) => (h.claim ? ` · claim #${esc(h.claim)}` : '');
  const ext = (h) => (h.extended.length ? ` · extended ${h.extended.length} time${h.extended.length === 1 ? '' : 's'}` : '');
  const held = x.held.map((h) => `<li><span class="t"><b>${esc(h.resource)}</b> ${sLink(h.holder)}</span>
<span class="small muted">${esc(h.id)}${h.request ? ` · req ${esc(h.request)}` : ''}${h.ticket ? ` · <a href="/t/${enc(h.ticket)}">${esc(h.ticket)}</a>` : ''} · since ${stampOf(h.from)} · until ${stampOf(h.until)}${claim(h)}${ext(h)}</span>
${h.overdue ? `<span class="pill bad">overdue ${span(at - h.until)}</span>` : `<span class="pill ok">ends in ${span(h.until - at)}</span>`}
<span class="sub">${rich(h.terms, null, rOpts)}</span></li>`).join('');
  const queues = (x.queues || []).filter((q) => q.requests.length || q.paused || q.waitingForCheck || q.lastCheck).map((q) => {
    const statusPill = q.paused
      ? `<span class="pill bad">paused</span>`
      : q.waitingForCheck
        ? `<span class="pill wait">waiting for box check</span>`
        : q.heldBy
          ? `<span class="pill">${esc(q.heldBy.holder)} holds until ${utcShort(q.heldBy.until)}</span>`
          : `<span class="pill ok">idle</span>`;
    const checkLine = q.lastCheck
      ? `<span class="small muted">last check (${stampOf(q.lastCheck.at)}, ${q.lastCheck.pass ? 'pass' : 'FAIL'}): ${esc(q.lastCheck.summary)}</span>`
      : '';
    const pauseLine = q.paused ? `<span class="sub"><b>Paused:</b> ${esc(q.pauseReason || 'no reason')}</span>` : '';
    const reorderLine = q.lastReorder ? `<span class="small muted">reordered by ${esc(q.lastReorder.by)}: ${esc(q.lastReorder.reason)}</span>` : '';
    const rows = q.requests.map((r) => {
      const est = r.estimatedStartAt === null ? 'paused' : (r.estimatedStartAt <= at ? 'next (ready)' : `est. ${utcShort(r.estimatedStartAt)}`);
      const lenMin = Math.round(r.lengthMs / 60000);
      return `<li><span class="t"><b>#${r.place}</b> ${esc(r.id)} · ${sLink(r.seat)} · ${lenMin} min${r.ticket ? ` · <a href="/t/${enc(r.ticket)}">${esc(r.ticket)}</a>` : ''}</span>
<span class="pill${r.estimatedStartAt === null ? ' bad' : ''}">${esc(est)}</span>
<span class="sub">${rich(r.terms, null, rOpts)}</span></li>`;
    }).join('');
    return `<div class="card" style="margin-bottom:10px"><h3>${esc(q.resource)} ${statusPill}</h3>${pauseLine}${checkLine ? `<div>${checkLine}</div>` : ''}${reorderLine ? `<div>${reorderLine}</div>` : ''}<ul class="rows">${rows || '<li class="muted">No requests queued.</li>'}</ul></div>`;
  }).join('');
  const recent = x.recent.map((h) => `<li><span class="t"><b>${esc(h.resource)}</b> ${sLink(h.holder)}</span>
<span class="small muted">${esc(h.id)} · ${stampOf(h.from)} to ${stampOf(h.until)} · released ${stampOf(h.closed.released)} · checked ${stampOf(h.closed.verifiedAt)}${claim(h)}${ext(h)}</span>
${h.late ? `<span class="pill wait">released ${span(h.closed.released - h.until)} late</span>` : '<span class="pill">in time</span>'}
<span class="sub">${rich(h.closed.reading, null, rOpts)}</span></li>`).join('');
  const overdue = x.held.filter((h) => h.overdue).length;
  const pausedCount = (x.queues || []).filter((q) => q.paused).length;
  const body = `<h1>Holdings</h1><p class="muted small" style="margin-bottom:8px">Who holds a shared card or box, and who is waiting in line. When a holding closes and the collector box check passes, the next request is granted automatically.</p>
${overdue ? `<p class="warn">${overdue} holding${overdue === 1 ? ' is' : 's are'} past ${overdue === 1 ? 'its' : 'their'} end with no close.</p>` : ''}
${pausedCount ? `<p class="warn">${pausedCount} holding queue${pausedCount === 1 ? ' is' : 's are'} paused.</p>` : ''}
<section><h2>Held now</h2><ul class="rows">${held || '<li class="muted">Nothing is held.</li>'}</ul></section>
<section><h2>Queues</h2>${queues || '<p class="muted">No holding requests queued.</p>'}</section>
<section><h2>Last 7 days</h2><ul class="rows">${recent || '<li class="muted">Nothing closed in the last 7 days.</li>'}</ul></section>`;
  return layout('Holdings', '/holdings', body, who);
}

/* the hub page: who has been talking to whom on the hub, by name and count, and the direct messages nobody answered */
const HUB_WINDOWS = [['6h', 6 * 3600000, '6 hours'], ['24h', 24 * 3600000, '24 hours'], ['7d', 7 * 24 * 3600000, '7 days']];
const nOf = (n, one, many) => `${n} ${n === 1 ? one : many}`;
function hubGraph(x) {
  const W = 720, Hh = 600, cx = 360, cy = 300, R = 205;
  const nodes = x.nodes;
  if (!nodes.length) return '';
  const pos = new Map(nodes.map((n, i) => { const a = -Math.PI / 2 + (2 * Math.PI * i) / nodes.length; return [n.name, { a, x: cx + R * Math.cos(a), y: cy + R * Math.sin(a) }]; }));
  const maxT = Math.max(1, ...x.pairs.map((p) => p.total));
  const maxN = Math.max(1, ...nodes.map((n) => n.sent + n.got));
  const f = (v) => v.toFixed(1);
  const lines = [...x.pairs].sort((p, q) => p.total - q.total).map((p) => {
    const a = pos.get(p.a), b = pos.get(p.b);
    const w = 1 + 7 * Math.log1p(p.total) / Math.log1p(maxT);
    return `<line x1="${f(a.x)}" y1="${f(a.y)}" x2="${f(b.x)}" y2="${f(b.y)}" style="stroke:var(${p.open ? '--wait' : '--accent'});stroke-width:${f(w)};stroke-opacity:${p.open ? 0.9 : 0.5};stroke-linecap:round"><title>${esc(p.a)} and ${esc(p.b)}: ${p.total}${p.open ? `, ${p.open} unanswered` : ''}</title></line>`;
  }).join('');
  const dots = nodes.map((n) => {
    const p = pos.get(n.name);
    const r = 4 + 9 * Math.sqrt((n.sent + n.got) / maxN);
    const c = Math.cos(p.a), s = Math.sin(p.a);
    const anchor = c > 0.3 ? 'start' : c < -0.3 ? 'end' : 'middle';
    const lx = cx + (R + r + 8) * c, ly = cy + (R + r + 8) * s + (anchor === 'middle' ? (s > 0 ? 14 : -6) : 5);
    return `<g><circle cx="${f(p.x)}" cy="${f(p.y)}" r="${f(r)}" style="fill:var(--surface);stroke:var(${n.open ? '--wait' : '--accent'});stroke-width:${n.open ? 3 : 2}"/>`
      + `<text x="${f(lx)}" y="${f(ly)}" text-anchor="${anchor}" style="fill:var(--ink);font:13px var(--sans)">${esc(n.name.length > 20 ? n.name.slice(0, 19) + '…' : n.name)}</text>`
      + `<title>${esc(n.name)}: sent ${n.sent}, received ${n.got}${n.open ? `, ${n.open} unanswered to it` : ''}</title></g>`;
  }).join('');
  return `<svg viewBox="0 0 ${W} ${Hh}" width="100%" role="img" aria-label="Who talked to whom: ${nOf(nodes.length, 'name', 'names')}, ${nOf(x.pairs.length, 'pair', 'pairs')}; the list below has every number" style="display:block;max-width:100%;height:auto">${lines}${dots}</svg>`;
}
export function hub(x, who) {
  const now = x.at || 0;
  const nav = HUB_WINDOWS.map(([k, ms, l]) => (ms === x.window ? `<b>${l}</b>` : `<a href="/hub?w=${k}">${l}</a>`)).join(' · ');
  const head = `<div class="stack" style="gap:8px"><h1>Hub</h1><p class="muted small">Who has been talking to whom on the hub, by name and count, and the direct messages nobody answered. The board never sees what a message says.</p><p class="small">${nav}</p></div>`;
  if (!x.at) return layout('Hub', '/hub', `${head}<p class="calm">The collector has not posted any counts yet.</p>`, who);
  const t = x.totals;
  const side = (from, to, c) => {
    if (to.startsWith('#')) return c.ch ? `${esc(from)} in ${esc(to)}: ${nOf(c.ch, 'message', 'messages')}` : '';
    const parts = [c.dm ? nOf(c.dm, 'message', 'messages') : '', c.ack ? nOf(c.ack, 'ack', 'acks') : ''].filter(Boolean).join(', ');
    return parts ? `${esc(from)} to ${esc(to)}: ${parts}` : '';
  };
  const pairRow = (p) => {
    const s = [side(p.a, p.b, p.ab), side(p.b, p.a, p.ba)].filter(Boolean).join(' · ');
    return `<li><span class="t"><b>${esc(p.a)}</b> and <b>${esc(p.b)}</b></span>${p.open ? `<span class="pill wait">${p.open} unanswered</span>` : ''}<span class="pill">${p.total}</span><span class="sub">${s}${p.last ? ` · ${nOf(p.last, 'reply', 'replies')} not answered back` : ''}</span></li>`;
  };
  const top = x.pairs.slice(0, 25).map(pairRow).join('');
  const rest = x.pairs.slice(25);
  const more = rest.length ? `<details class="more"><summary>${nOf(rest.length, 'more pair', 'more pairs')}</summary><ul class="rows">${rest.map(pairRow).join('')}</ul></details>` : '';
  const item = (o) => `<li><span class="t">${o.id !== null ? `<span class="num">#${esc(o.id)}</span> ` : ''}<b>${esc(o.from)}</b> to <b>${esc(o.to)}</b></span>
<span class="small muted">sent ${stampOf(o.at)}, ${esc(ago(o.at, now))}</span>${o.pastWindow ? `<span class="pill bad">no answer in ${span(x.answerMs)}</span>` : o.fresh ? '<span class="pill">just sent</span>' : '<span class="pill wait">no answer yet</span>'}</li>`;
  const open = x.open.filter((o) => !o.reply).map(item).join('');
  const last = x.open.filter((o) => o.reply);
  const left = Object.entries(x.skipped || {}).map(([k, n]) => `${esc(k)} ${n}`).join(', ');
  const body = `${head}
<p class="small">Counted from the hub's archive at ${stampOf(x.at)}, since ${stampOf(x.since)}: ${nOf(t.dm, 'direct message', 'direct messages')}, ${nOf(t.ack, 'ack', 'acks')} and ${nOf(t.ch, 'channel message', 'channel messages')}.</p>
${x.staleMs ? `<p class="warn">The collector last posted ${span(x.staleMs)} ago, so these counts may be out of date.</p>` : ''}
${x.pairs.length ? `<section><h2>Who talked to whom</h2>${hubGraph(x)}<p class="small muted">A line's width follows how many messages the pair sent each other; amber marks a pair, or a name, with a direct message that opened an exchange and has had no answer for an hour or more.</p></section>
<section><h2>Pairs</h2><ul class="rows">${top}</ul>${more}</section>` : '<p class="calm">Nobody talked on the hub in this window.</p>'}
<section><h2>Unanswered</h2><ul class="rows">${open || '<li class="muted">Every direct message that opened an exchange in this window was answered.</li>'}</ul>
${last.length ? `<details class="more"><summary>${nOf(last.length, 'reply', 'replies')} not answered back</summary><p class="small muted">Each was the last word in an exchange: its recipient had written first. The room's norm is that silence acknowledges, so these are usually fine.</p><ul class="rows">${last.map(item).join('')}</ul></details>` : ''}</section>
<p class="small muted">A direct message counts as answered when its recipient acks it, or sends its sender a message or an ack within ${span(x.answerMs)} after it. A message that only reports often needs no answer, so a mark here is something to look at. ${(x.services || []).length ? `Messages to or from ${esc(x.services.join(' and '))} are never marked, since they ask for no reply. ` : ''}Left out of every window, over the whole 7 days: ${left || 'nothing'}.</p>`;
  return layout('Hub', '/hub', body, who);
}

/* the tokens page: tokens each seat used per day, from the session logs on each box, as numbers only */
const tok = (n) => (n >= 1e9 ? (n / 1e9).toFixed(1) + ' B' : n >= 1e6 ? (n / 1e6).toFixed(1) + ' M' : n >= 1e3 ? Math.round(n / 1e3) + ' k' : String(n));
const KIND_WORDS = ['input', 'output', 'cache read', 'cache write', 'messages'];
function bars(values, { w, h, label, today = true, fmt = tok, title = null, mark = null }) {
  const max = Math.max(1, ...values);
  const n = values.length, gap = 2, bw = (w - gap * (n - 1)) / n;
  const f = (v) => v.toFixed(1);
  return `<svg viewBox="0 0 ${w} ${h + 1}" width="100%" role="img" aria-label="${esc(label)}" style="display:block;max-width:100%;height:auto"><rect x="0" y="${h}" width="${w}" height="1" style="fill:var(--line)"/>${values.map((v, i) => {
    const marked = Boolean(mark && mark[i]);
    const bh = v ? Math.max(1.5, (h - 2) * v / max) : marked ? 3 : 0;
    const last = today && i === n - 1;
    const fill = marked ? 'var(--wait)' : 'var(--accent)';
    return `<rect x="${f(i * (bw + gap))}" y="${f(h - bh)}" width="${f(bw)}" height="${f(bh)}" rx="1.5" style="fill:${fill};opacity:${last ? 0.45 : 0.85}"><title>${esc(title ? title(v, i) : fmt(v))}</title></rect>`;
  }).join('')}</svg>`;
}
function dayTable(dates, days) {
  return `<p class="small muted" style="margin:4px 0">out is output, in is input; write and read are the cache's.</p><div style="overflow-x:auto"><table class="small" style="border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums;white-space:nowrap"><thead><tr>${['day', 'out', 'write', 'in', 'read', 'msgs'].map((h, i) => `<th style="text-align:${i ? 'right' : 'left'};padding:4px 6px;color:var(--muted);font-weight:600">${h}</th>`).join('')}</tr></thead><tbody>${dates.map((d, i) => {
    const v = days[i];
    return `<tr style="border-top:1px solid var(--line)"><td style="padding:4px 6px;white-space:nowrap">${esc(d.slice(5))}${i === dates.length - 1 ? ' so far' : ''}</td>${[1, 3, 0, 2, 4].map((k) => `<td style="text-align:right;padding:4px 6px">${k === 4 ? v[k] : tok(v[k])}</td>`).join('')}</tr>`;
  }).reverse().join('')}</tbody></table></div>`;
}
const usd = (n) => (n === null || n === undefined ? '' : n < 100 ? '$' + n.toFixed(2) : '$' + Math.round(n).toLocaleString('en-US'));
const pct = (later, earlier) => {
  if (!earlier) return '';
  const ch = Math.round(100 * (later - earlier) / earlier);
  return Math.abs(ch) < 3 ? 'about the same as' : ch < 0 ? `down ${-ch}% from` : `up ${ch}% from`;
};
function costTable(head, rows) {
  const th = head.map((h, i) => `<th style="text-align:${i ? 'right' : 'left'};padding:4px 6px;color:var(--muted);font-weight:600">${h}</th>`).join('');
  return `<div style="overflow-x:auto"><table class="small" style="border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums"><thead><tr>${th}</tr></thead><tbody>${rows.map((r) => `<tr style="border-top:1px solid var(--line)">${r.map((c, i) => `<td style="text-align:${i ? 'right' : 'left'};padding:4px 6px;${i ? 'white-space:nowrap' : ''}">${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}
/* a flat plan's tokens at list price: always "about", never "$0.00", and it says when a model in it has no price */
const about = (n) => (n < 0.01 ? 'under $0.01' : `about ${usd(n)}`);
const planWords = (p) => (!p || !p.total ? 'plan, not priced' : `plan, ${about(p.total)} at list price${Object.keys(p.unpriced).length ? ' (not all estimated)' : ''}`);
function planSection(x) {
  const p = x.house.plan;
  const rows = [...(x.seats || []), ...(x.others || [])].filter((r) => r.planCost && r.planCost.total > 0)
    .sort((a, b) => b.planCost.total - a.planCost.total || a.name.localeCompare(b.name));
  if (!p || !rows.length) return '';
  const h = x.house, last = x.dates.length - 1;
  const cell = (n) => (!n ? '' : n < 0.01 ? about(n) : usd(n)); // the heading says it is an estimate
  const missing = Object.entries(p.unpriced);
  const trend = h.week && p.earlier ? pct(p.later, p.earlier) : '';
  const sentence = h.week && p.later
    ? `${about(p.later)} in the ${h.week} whole days to ${esc(h.lastWhole.slice(5))}${trend ? `, ${trend} the ${h.week} days before (${about(p.earlier)})` : ''}; ${about(p.total)} in these ${x.dates.length} days.`
    : `${about(p.total)} in these ${x.dates.length} days.`;
  return `<section><h2>Plan seats at list price, an estimate</h2>
<p>${sentence[0].toUpperCase() + sentence.slice(1)}${p.days[last] ? ` ${esc(x.dates[last].slice(5))} so far: ${about(p.days[last])}.` : ''}</p>
<p class="small muted">Nobody pays this, and it is in none of the dollars above: these seats run on a flat plan. It is what their tokens would cost at the makers' list prices: Google's standard tier (${esc(GOOGLE_SOURCE)}, read ${esc(GOOGLE_READ)}), and the list above for a Claude model run through agy. agy logs no cache writes, so its Claude tokens read a little low.</p>
${missing.length ? `<p class="small muted">No list price here, so not in the estimate: ${missing.map(([k, n]) => `${esc(k)} (${nOf(n, 'message', 'messages')})`).join(', ')}.</p>` : ''}
${costTable(['seat', h.week ? `${h.week} days` : '', `${x.dates.length} days`, 'turns'], rows.map((r) => [`<b>${esc(r.name)}</b> <span class="muted">${esc([...new Set(Object.keys(r.planModels).map(planName))].join(', '))}</span>`, h.week ? cell(r.planCost.later) : '', cell(r.planCost.total) + (Object.keys(r.planCost.unpriced).length ? ' <span class="muted">(not all estimated)</span>' : ''), r.cost.nTurns ? r.cost.nTurns.toLocaleString('en-US') : '']))}
<details class="more"><summary>Each day</summary>${costTable(['day', 'estimate'], p.days.map((v, i) => [esc(x.dates[i].slice(5)) + (i === last ? ' so far' : ''), cell(v)]).reverse())}</details></section>`;
}
function costSection(x) {
  const c = x.house.cost;
  const hasPlanSeat = (x.seats || []).some((r) => r.plan);
  if (!c || (!c.total && !Object.keys(x.unpriced || {}).length && !hasPlanSeat)) return x.oldShape && x.oldShape.length ? `<section><h2>Cost at API prices</h2><p class="calm">No box has sent the counts a price needs yet.</p></section>` : '';
  const lastIdx = x.dates.length - 1;
  const last = esc(x.dates[lastIdx].slice(5));
  const h = x.house;
  const uDays = c.unpricedDays || [];
  const fmtPeriod = (amount, uCount) => (uCount ? (amount ? `${usd(amount)} (not all priced)` : 'not all priced') : usd(amount));
  const fmtCell = (amount, uCount) => (uCount ? (amount ? `${usd(amount)} <span class="muted">(not all priced)</span>` : '<span class="muted">not all priced</span>') : usd(amount));
  const trend = h.week && !c.unpricedLater && !c.unpricedEarlier ? pct(c.later, c.earlier) : '';
  const onlyPlan = !c.total && !c.unpricedTotal && hasPlanSeat;
  const sentence = onlyPlan
    ? `No priced Claude tokens in these ${x.dates.length} days (flat-plan seats are counted below).`
    : h.week
      ? (c.unpricedLater && !c.later
        ? `In the ${h.week} whole days to ${esc(h.lastWhole.slice(5))}: not all priced.`
        : `${fmtPeriod(c.later, c.unpricedLater)} in the ${h.week} whole days to ${esc(h.lastWhole.slice(5))}${trend ? `, ${trend} the ${h.week} days before (${usd(c.earlier)})` : ''}.`)
      : (c.unpricedTotal && !c.total
        ? `In these ${x.dates.length} days: not all priced.`
        : `${fmtPeriod(c.total, c.unpricedTotal)} in these ${x.dates.length} days.`);
  const turnLine = c.nTurns ? ` Over the ${x.dates.length} days, ${usd(c.perTurn)} a turn across ${c.nTurns.toLocaleString('en-US')} turns${h.turnless && h.turnless.length ? `, counting only the names whose logs mark their turns (${h.turnless.length <= 4 ? `not ${esc(h.turnless.join(', '))}` : `${h.turnless.length} names with dollars and no turns recorded are left out of it`})` : ''}.` : '';
  const perTurn = (k) => (k.perTurn === null ? '' : usd(k.perTurn));
  const projects = (x.projects || []).map((p) => {
    const label = `<b>${esc(p.name)}</b> <span class="muted">${esc(p.seats.map((s) => (p.how[s] === 'team' ? s : s + '*')).join(', '))}</span>`;
    if (p.planOnly) return [label, '', `<span class="muted">plan, ${p.planEstimated ? 'estimated below' : 'not priced'}</span>`, '', ''];
    return [label,
      h.week ? fmtCell(p.cost.later, p.cost.unpricedLater) : '',
      fmtCell(p.cost.total, p.cost.unpricedTotal),
      p.cost.nTurns ? p.cost.nTurns.toLocaleString('en-US') : '',
      perTurn(p.cost)];
  });
  const seatRank = (r) => (r.cost.total > 0 ? 0 : r.cost.unpricedTotal > 0 ? 1 : 2);
  const seats = x.seats.filter((r) => r.cost.total || r.cost.unpricedTotal || r.plan)
    .sort((a, b) => seatRank(a) - seatRank(b) || b.cost.total - a.cost.total || a.name.localeCompare(b.name))
    .map((r) => {
      if (r.plan) return [`<b>${esc(r.name)}</b>`, '', `<span class="muted">plan, ${r.planCost && r.planCost.total > 0 ? 'estimated below' : 'not priced'}</span>`, r.cost.nTurns ? r.cost.nTurns.toLocaleString('en-US') : '', ''];
      return [`<b>${esc(r.name)}</b>`,
        h.week ? fmtCell(r.cost.later, r.cost.unpricedLater) : '',
        fmtCell(r.cost.total, r.cost.unpricedTotal),
        r.cost.nTurns ? r.cost.nTurns.toLocaleString('en-US') : '',
        perTurn(r.cost)];
    });
  const cols = [h.week ? `${h.week} days` : '', `${x.dates.length} days`, 'turns', 'per turn'];
  const unpriced = Object.entries(x.unpriced || {});
  const unestimated = Object.entries(x.unestimated || {});
  const why = (k) => (k === 'other-model' ? 'other-model, models past eight on a seat\'s day or a name not shaped like a model' : k);
  const whyC = (k) => (k === 'other-model' ? 'other-model, a compaction with no message before it in its log, or past four models on a seat\'s day' : k);
  const days = c.split.map((v, i) => [esc(x.dates[i].slice(5)) + (i === lastIdx ? ' so far' : ''), fmtCell(v[0], uDays[i]), v[1] ? usd(v[1]) : '', c.turns[i] ? String(c.turns[i]) : '']).reverse();
  const todayLine = onlyPlan ? '' : ` ${last} so far: ${fmtPeriod(c.days[lastIdx], uDays[lastIdx])}.`;
  return `<section><h2>Cost at API prices</h2>
<p>${sentence}${todayLine}${turnLine}</p>
${onlyPlan ? '' : bars(c.days, { w: 720, h: 90, label: 'cost per day at API prices; the list below has every number', fmt: usd, mark: uDays, title: (v, i) => (uDays[i] ? (v ? `${usd(v)}, not all priced` : 'not all priced') : usd(v)) })}
<p class="small muted">What the API would charge for the same tokens at its published list (${esc(PRICE_SOURCE)}, read ${esc(PRICE_READ)}), not what a plan costs. A turn is one stretch of work from a prompt or a wake to the seat going idle, counted when Claude Code writes its end, so a turn cut off before its end is not counted and the cost per turn can read a little high. Each message is priced from its own counts. Compactions, ${usd(c.compactions)} of the ${x.dates.length} days, are an estimate: the log has no usage for the call, so each is priced at the size it records and the model's input price, which against Claude Code's own counter on fermion's long sessions came to about four fifths of what it counted beyond the messages (measured 2026-11-27). Calls the log does not hold at all are not counted.</p>
${unpriced.length ? `<p class="warn">Not priced: ${unpriced.map(([k, n]) => `${esc(why(k))} (${nOf(n, 'message', 'messages')})`).join(', ')}. The list has no price for these, so they are left out of the dollars; their tokens are counted below.</p>` : ''}
${unestimated.length ? `<p class="warn">Compactions not estimated, with no model the list prices to estimate them at: ${unestimated.map(([k, n]) => `${esc(whyC(k))} (${nOf(n, 'compaction', 'compactions')})`).join(', ')}.</p>` : ''}
${x.oldShape && x.oldShape.length ? `<p class="warn">${esc(x.oldShape.join(', '))} sent ${x.oldShape.length === 1 ? 'its' : 'their'} numbers without what a price needs, so ${x.oldShape.length === 1 ? 'its' : 'their'} tokens count and ${x.oldShape.length === 1 ? 'its' : 'their'} dollars do not.</p>` : ''}
${onlyPlan ? '' : `<details class="more"><summary>Each day</summary>${costTable(['day', 'messages', 'compactions', 'turns'], days)}</details>`}
${projects.length ? `<h3>Projects</h3>${costTable(['project and its seats', ...cols], projects)}<p class="small muted">A seat counts toward its team's project. A seat marked * is in no team that has a project of the same name, so it counts toward the project it is worker or owner on the most tickets of (a tie goes to one it leads).${x.noProject && x.noProject.length ? ` In no project: ${esc(x.noProject.join(', '))}.` : ''}</p>` : ''}
${seats.length ? `<h3>Seats</h3>${costTable(['seat', ...cols], seats)}` : ''}</section>`;
}
export function usage(x, who) {
  const head = `<div class="stack" style="gap:8px"><h1>Tokens</h1><p class="muted small">Tokens each seat used per day, read from its Claude Code, Codex or agy logs on each box, and what the Claude tokens would cost at API prices (Codex and agy run on flat plans: their tokens are counted, and what agy's would cost is an estimate of its own). Only names, model names, days and numbers leave a box. Output is what the model wrote; cache reads are the context it read again on each turn, by far the largest count and the cheapest.</p></div>`;
  if (!x.at) return layout('Tokens', '/usage', `<div data-own-screen-guard="1">${head}<p class="calm">${x.boxes.length ? 'No box has been read in the last three days.' : 'No box has sent its numbers yet.'}</p></div>`, who);
  const now = x.at;
  const boxes = x.boxes.map((b) => `${esc(b.box)} ${stampOf(b.at)}`).join(' · ');
  const stale = x.boxes.filter((b) => b.staleMs && !b.leftOut);
  const gone = x.boxes.filter((b) => b.leftOut);
  const last = esc(x.dates[x.dates.length - 1].slice(5));
  const h = x.house;
  const ch = h.week && h.earlier[1] ? Math.round(100 * (h.later[1] - h.earlier[1]) / h.earlier[1]) : null;
  const trend = ch === null ? '' : Math.abs(ch) < 3 ? 'about the same as' : ch < 0 ? `down ${-ch}% from` : `up ${ch}% from`;
  const seatNote = (r) => {
    if (r.plan) {
      const models = Object.keys(r.planModels || {});
      return `${models.length ? ` · ${esc(models.join(', '))},` : ' ·'} ${planWords(r.planCost)}`;
    }
    if (r.unpriced && Object.keys(r.unpriced).length && !(r.cost && r.cost.total)) {
      return ` · ${esc(Object.keys(r.unpriced).join(', '))}, not priced`;
    }
    return '';
  };
  const seatRow = (r) => `<li><span class="t"><b>${esc(r.name)}</b> <span class="small muted">${esc(r.boxes.join(', '))} · ${r.total[4]} messages${r.sessions > 1 ? ` in ${r.sessions} sessions` : ''}${r.cost && r.cost.turns && r.cost.turns.some((n) => n) ? ` · ${nOf(r.cost.turns.reduce((a, n) => a + n, 0), 'turn', 'turns')}` : ''}${seatNote(r)}</span></span><span class="pill">${tok(r.total[1])} out</span>
<span class="sub" style="min-width:0"><span style="display:block;max-width:240px">${bars(r.days.map((v) => v[1]), { w: 240, h: 28, label: `${r.name}: output per day` })}</span><details class="more"><summary>Each day</summary>${dayTable(x.dates, r.days)}</details></span></li>`;
  const notWhy = { skipped: 'not counted, by the house rule; its known logs are not read past the line that names it', 'no logs': 'no numbers in these days on a box the board reads' };
  const readOf = (b) => {
    const n = b.named;
    const how = n ? [n.lanes && `${n.lanes} by the lanes' ids`, n.entry && `${n.entry} by their start`, n.sends && `${n.sends} by their sends`, n.unnamed && `${n.unnamed} unnamed`].filter(Boolean).join(', ') : '';
    const odd = [b.unreadable && `${b.unreadable} unreadable line${b.unreadable === 1 ? '' : 's'}`, b.unreadableFiles && `${b.unreadableFiles} unreadable log${b.unreadableFiles === 1 ? '' : 's'}`, b.orphans && `${b.orphans} subagent${b.orphans === 1 ? '' : 's'} with no session, not read`,
      b.unplaced && `${b.unplaced} turn${b.unplaced === 1 ? '' : 's'} or compaction${b.unplaced === 1 ? '' : 's'} of a seat with no message in these days, not counted`].filter(Boolean).join(', ');
    return `<li><span class="t"><b>${esc(b.box)}</b> ${stampOf(b.at)}</span><span class="sub">${b.files} logs in ${b.seconds} s${how ? `; sessions named ${esc(how)}` : ''}${odd ? `; ${esc(odd)}` : ''}</span></li>`;
  };
  const body = `${head}
<p class="small">Read ${boxes}.</p>
${stale.length ? `<p class="warn">${stale.map((b) => `${esc(b.box)} was last read ${span(b.staleMs)} ago`).join('; ')}, so its numbers may be out of date.</p>` : ''}
${gone.length ? `<p class="warn">Left out of every count, not read for more than three days: ${gone.map((b) => `${esc(b.box)} (last read ${stampOf(b.at)})`).join(', ')}.</p>` : ''}
${costSection(x)}
${planSection(x)}
<section><h2>The house</h2>
<p>${h.week ? `${tok(h.later[1])} output tokens in the ${h.week} whole days to ${esc(h.lastWhole.slice(5))}${trend ? `, ${trend} the ${h.week} days before (${tok(h.earlier[1])})` : ''}.` : 'The two weeks are compared once every box has two whole weeks read.'} ${last} so far: ${tok(h.days[h.days.length - 1][1])}.</p>
${bars(h.days.map((v) => v[1]), { w: 720, h: 120, label: 'house output per day; the list below has every number' })}
<p class="small muted">Output per day, ${esc(x.dates[0].slice(5))} to ${last}; the paler last bar is a day still being counted. Every name counts toward the house, seats and others.</p>
<details class="more"><summary>Each day, every kind</summary>${dayTable(x.dates, h.days)}</details></section>
<section><h2>Seats</h2><ul class="rows">${x.seats.map(seatRow).join('') || '<li class="muted">No seat has numbers yet.</li>'}</ul></section>
${x.others.length ? `<section><h2>Other names</h2><details class="more"><summary>${nOf(x.others.length, 'name', 'names')} the board does not know as a seat (no board token, and no talk on the hub this week): worker runs named for their task, sessions that never named their seat, and quiet seats</summary><ul class="rows">${x.others.map(seatRow).join('')}</ul></details></section>` : ''}
${x.notCounted.length ? `<section><h2>Not counted</h2><ul class="rows">${x.notCounted.map((n) => `<li><span class="t"><b>${esc(n.name)}</b></span><span class="small muted">${esc(notWhy[n.why] || n.why)}</span></li>`).join('')}</ul></section>` : ''}
<section><h2>How each box was read</h2><details class="more"><summary>${nOf(x.boxes.length, 'box', 'boxes')}</summary><ul class="rows">${x.boxes.map(readOf).join('')}</ul></details></section>
<p class="small muted">Days are UTC days. A message logged more than once is counted once. A subagent counts toward the seat that started it. A session is named by the session ids the lanes record, or else by the lane its start says it claimed, or else by the name it sends as on the hub.</p>`;
  return layout('Tokens', '/usage', `<div data-own-screen-guard="1">${body}</div>`, who);
}

function passkeysBlock({ passkeys = [], sessions = [], door = null, freshLinkRequired = false }, now) {
  const pkRows = passkeys.map((p) => `<li data-card data-kind="pk-revoke" data-path="/api/passkeys/${esc(p.id)}/revoke">
<span class="t"><b>${esc(p.name)}</b>${p.backupState ? ' <span class="pill ok">synced</span>' : ''}</span>
<span class="small muted">added ${ago(p.addedAt, now)}${p.addedFrom ? ' from ' + esc(p.addedFrom) : ''}${p.lastUsedAt ? ' · last used ' + ago(p.lastUsedAt, now) : ' · not used yet'}</span>
<button type="button" class="quiet" data-reveal="1">Remove</button>
<div class="confirm" hidden><button type="button" class="go">Confirm remove</button></div><p class="err" hidden role="alert"></p>
<span class="sub"><details class="more"><summary>Rename</summary><form class="card" data-post="/api/passkeys/${esc(p.id)}/rename"><label for="pkr-${esc(p.id)}">New name</label><input id="pkr-${esc(p.id)}" type="text" name="name" required maxlength="60" value="${esc(p.name)}"><button type="submit" class="go">Save name</button></form></details></span></li>`).join('');
  const addBox = door && !door.allowed
    ? `<div class="card"><p class="small muted">${esc(door.reason)}</p></div>`
    : freshLinkRequired
      ? `<div class="card"><p class="small muted">All earlier passkeys were removed. Sign in with a fresh one-time link (within 15 minutes) to add a new passkey.</p></div>`
      : `<div class="card" data-pk-add><label for="pk-new-name">Add a passkey (name this device or password manager)</label>
<input id="pk-new-name" type="text" maxlength="60" placeholder="e.g. Pixel 9 or Laptop" autocomplete="off">
${passkeys.length ? '<p class="small muted">Adding another passkey asks for your fingerprint again first. Your phone is alerted whenever a passkey is added or removed.</p>' : '<p class="small muted">Your phone is alerted whenever a passkey is added or removed.</p>'}
<button type="button" class="go" data-pk-register data-pk-stepup="${passkeys.length ? '1' : '0'}">Add passkey</button>
<p class="small muted pk-status" hidden role="status"></p><p class="err pk-err" hidden role="alert"></p></div>`;
  const sesRows = sessions.map((s) => `<li><span class="t"><b>${esc(s.label || 'Browser')}</b>${s.current ? ' <span class="pill ok">this browser</span>' : ''}</span>
<span class="small muted">signed in ${ago(s.created, now)}${s.addedFrom ? ' via ' + esc(s.addedFrom) : ''} · expires ${utcShort(s.expires)}</span>
<button type="button" class="quiet" data-post="/api/sessions/${esc(s.sid)}/revoke">Sign out</button></li>`).join('');
  return `<section class="stack" id="passkeys"><h2>Passkeys (${passkeys.length})</h2>
<p class="muted small">Sign in with your fingerprint or screen lock on phone, tablet, and laptop. One-time links stay available as the way back. If you lose a phone: remove its passkey here, sign out its browser below, then make a new passkey; signing the phone out in your Google account comes second.</p>
<ul class="rows">${pkRows || '<li class="muted">No passkeys yet.</li>'}</ul>${addBox}</section>
<section class="stack" id="sessions"><h2>Signed-in browsers (${sessions.length})</h2>
<ul class="rows">${sesRows || '<li class="muted">No active browser sessions.</li>'}</ul>
<div class="opts"><button type="button" class="quiet" data-signout="/api/signout">Sign out this browser</button><button type="button" class="quiet" data-signout="/api/signout-all">Sign out everywhere</button></div>
<p class="small muted">Sign out everywhere ends every browser session immediately. To shut out a lost phone completely, also remove its passkey above and revoke its app certificate on the portal.</p></section>`;
}

export function sessions(data, now, who) {
  const body = `<h1>Devices and passkeys</h1>${passkeysBlock(data, now)}<p class="small muted"><a class="tap" href="/grants">Back to Setup</a></p>`;
  return layout('Devices and passkeys', '/grants', `<div data-own-screen-guard="1">${body}</div>`, who);
}

export function grants(list, now, who, projects = [], opts = {}) {
  const ca = opts.claudeAuth && Array.isArray(opts.claudeAuth.boxes) ? opts.claudeAuth : null;
  const transportOk = opts.transportOk !== false;
  const pkSection = opts.passkeys !== undefined
    ? passkeysBlock({ passkeys: opts.passkeys, sessions: opts.sessions || [], door: opts.passkeyDoor || null, freshLinkRequired: !!opts.freshLinkRequired }, now)
    : '';
  const claudeSection = ca && ca.boxes.length
    ? `<section class="stack"><h2>Claude sign-ins</h2><p class="muted small">Dates-only status per box. A renew card appears on your short list ${ca.warnDays} days before expiry.</p>
<ul class="rows">${ca.boxes.map((b) => {
  const pill = b.loggedIn === false ? '<span class="pill bad">signed out</span>'
    : b.expired ? '<span class="pill bad">expired</span>'
      : b.unknownExpiry ? '<span class="pill wait">no expiry date</span>'
        : b.due ? '<span class="pill wait">due soon</span>'
          : b.loggedIn === true && b.expiresAt !== null ? '<span class="pill ok">ok</span>'
            : '<span class="pill">not checked</span>';
  const detail = b.expiresAt ? `expires ${utcShort(b.expiresAt)}` : (b.loggedIn === false ? 'signed out' : b.unknownExpiry ? 'signed in, no expiry date' : 'no date yet');
  const mode = b.canRenew ? '' : ' · status only';
  const checked = b.checkedAt ? ` · checked ${ago(b.checkedAt, now)}` : '';
  const early = b.canRenew ? `<span class="sub"><details class="more"><summary>Renew ${esc(b.box)}</summary>${renewCard(b, now, { transportOk, meshUrl: ca.meshUrl })}</details></span>` : '';
  return `<li><span class="t"><b>${esc(b.box)}</b></span><span class="small muted">${esc(detail)}${esc(mode)}${esc(checked)}</span>${pill}${early}</li>`;
}).join('')}</ul></section>`
    : '';
  const d = opts.door;
  const doorSection = d ? `<section><h2>HTTPS address</h2><ul class="rows"><li><span class="t"><a href="${esc(d.origin)}/">${esc(d.origin)}</a></span><span class="small muted">${d.until ? `certificate good until ${utcShort(d.until)}, ${d.days} day${d.days === 1 ? '' : 's'} left` : 'no date for its certificate'}</span>${d.problems.length ? `<span class="pill bad">needs a look</span><span class="sub">${d.problems.map(esc).join('; ')}</span>` : '<span class="pill ok">ok</span>'}</li></ul></section>` : '';
  const body = `<h1>Setup</h1>${doorSection}${pkSection}${claudeSection}<section><h2>Grants</h2><p class="muted small" style="margin-bottom:8px">A grant lets the router decide one kind of ask for you. Every call it makes shows on the short list page for a week, and you can overturn it.</p>
<ul class="rows">${list.map((g) => `<li><span class="t"><b>${esc(g.kind)}</b> <span class="muted">${esc(g.scope)}</span></span><span class="small muted">${esc(g.id)} · ${ago(g.at, now)}</span>
${g.ended ? '<span class="pill bad">ended</span>' : `<button type="button" class="quiet" data-post="/api/grants/${esc(g.id)}/end">End it</button>`}</li>`).join('') || '<li class="muted">No grants. The router decides nothing.</li>'}</ul></section>
<section><h2>New grant</h2><form data-post="/api/grants" class="card"><label for="g-kind">Kind (a short name seats put on their asks)</label><input id="g-kind" type="text" name="kind" required maxlength="40">
<label for="g-scope">Scope, in your words</label><input id="g-scope" type="text" name="scope" required maxlength="300">
<button type="submit" class="go">Create grant</button></form></section>
<section><h2>Projects</h2><p class="muted small" style="margin-bottom:8px">Every ticket belongs to a project. A project's lead hears its seats' asks first and assigns and reviews its work.</p>
<ul class="rows">${projects.map((p) => `<li><span class="t"><a href="/p/${enc(p.name)}"><b>${esc(p.name)}</b></a></span><span class="small muted">${p.lead ? 'lead ' + esc(p.lead) : 'no lead: asks go to the router'}</span></li>`).join('') || '<li class="muted">No projects yet. Nothing can be opened until there is one.</li>'}</ul>
<form data-post="/api/projects" class="card" style="margin-top:12px"><label for="p-name">Project name (new, or an existing one to change its lead)</label><input id="p-name" type="text" name="name" required maxlength="60">
<label for="p-lead">Lead (a seat's name; leave empty for none)</label><input id="p-lead" type="text" name="lead" maxlength="64">
<button type="submit" class="go">Save project</button></form></section>`;
  return layout('Setup', '/grants', `<div data-own-screen-guard="1">${body}</div>`, who);
}

/* the tickets under this one, each with where it stands, and how many of them are closed: an epic's progress (T243).
 * The count and progress bar roll up every ticket under it at any depth; the list shows only its direct children,
 * open ones first, in number order */
const STATE_WORDS = { queued: 'queued', claimed: 'being worked', needs_lead: 'asked, with its lead', needs_foreman: 'asked, with the router', needs_human: 'waits on you',
  blocked: 'blocked', claimed_done: 'done, not yet checked', checked_done: 'done', failed: 'failed', canceled: 'canceled' };
function childrenBlock(t, now) {
  const kids = t.children || [];
  if (!kids.length) return '';
  const all = t.epic ? t.childrenAll : null; // only an epic rolls up; any other ticket counts its direct children
  const total = all ? all.total : kids.length;
  const closed = all ? all.closed : kids.filter((k) => ENDED.includes(k.state)).length;
  const under = all && all.under && all.under.length ? all.under : [];
  const names = under.length <= 1 ? under[0] || '' : `${under.slice(0, -1).join(', ')} and ${under[under.length - 1]}`;
  const words = `${closed} of ${total} closed${names ? ', counting the tickets under ' + names : ''}`;
  const order = [...kids].sort((a, b) => ENDED.includes(a.state) - ENDED.includes(b.state) || Number(a.id.slice(1)) - Number(b.id.slice(1)));
  const pill = (k) => `<span class="pill${k.state === 'checked_done' ? ' ok' : k.state === 'failed' || k.state === 'canceled' ? ' bad' : k.state === 'needs_human' ? ' wait' : ''}">${esc(STATE_WORDS[k.state] || k.state)}${k.worker && !ENDED.includes(k.state) ? ', with ' + esc(k.worker) : ''}</span>`;
  return `<section class="stack" id="children"><h2>Children (${esc(words)})</h2>${t.epic ? `<progress max="${total}" value="${closed}" aria-label="${esc(words)}" style="width:100%"></progress>` : ''}
<ul class="rows">${order.map((k) => `<li><span class="t">${tLink(k.id, esc(k.name || k.id))} ${esc(k.title)}</span>${pill(k)}</li>`).join('')}</ul></section>`;
}

/* every ticket this one is linked to, by kind, on its page (T243, T246): each with its title and, once closed, how */
const LINK_LINES = [['parentTicket', 'Parent'], ['blockedByTickets', 'Blocked by'], ['blocks', 'Blocks'], ['relates', 'Relates to'], ['duplicatesTicket', 'Duplicates'], ['duplicatedBy', 'Duplicated by']];
const repoLink = (repo) => (forgeWeb ? `<a href="${esc(forgeWeb + '/' + repo)}" rel="noreferrer noopener">${esc(repo)}</a>` : esc(repo));
const linkLines = (t) => (t.repo ? `<dt>Repo</dt><dd>${repoLink(t.repo)}</dd>` : '') + LINK_LINES.map(([k, head]) => {
  const v = t[k]; const list = Array.isArray(v) ? v : v ? [v] : [];
  return list.length ? `<dt>${head}</dt><dd>${list.map((u) => `${tLink(u.id, esc(u.name || u.id))} ${esc(u.title)}${ENDED.includes(u.state) ? ` <span class="small muted">(${esc(STATE_WORDS[u.state])})</span>` : ''}`).join('<br>')}</dd>` : '';
}).join('');

export function ticket(t, events, now, who) {
  // every open ask (T245): those with him are cards on this page, those with a lead or the router are a step in away
  const waitingNow = ['needs_lead', 'needs_foreman', 'needs_human'].includes(t.state);
  const his = waitingNow ? asksAt(t, ['human']) : [];
  const early = waitingNow ? asksAt(t, ['lead', 'foreman']) : [];
  const cardAsks = new Set([...his, ...early].map((a) => a.id));
  const retractedNotes = new Set(Array.isArray(t.shared_retracted_notes) ? t.shared_retracted_notes : []);
  const isStationView = Boolean(who && who.isStation === true);
  const line = (e) => {
    if (e.kind === 'link') return `<li><span class="small muted">${esc(new Date(e.at).toISOString().replace('T', ' ').slice(0, 16))}Z · ${sLink(e.by)}</span><br>linked <a href="${esc(e.url)}" rel="noreferrer noopener">${esc(e.label || e.url)}</a></li>`;
    const stamp = `<span class="small muted">${esc(new Date(e.at).toISOString().replace('T', ' ').slice(0, 16))}Z · ${e.role === 'human' ? 'you' : sLink(e.by) || esc(e.by)}${e.quiet ? ' \u00b7 quiet: no one was told' : ''}</span>`;
    if (e.kind === 'attach' && e.file) {
      const fHref = viewableFileKind(e.file.name)
        ? `/t/${enc(t.id)}/files/${enc(e.file.sha256)}?back=${enc(`/t/${t.id}#files`)}`
        : `/api/tickets/${esc(t.id)}/files/${esc(e.file.sha256)}`;
      return `<li>${stamp}<br>attached <a class="ref" href="${fHref}"${viewableFileKind(e.file.name) ? ' data-file-view="1"' : ''}>${esc(e.file.name)}</a> (${fileSize(e.file.size)})</li>`;
    }
    const ask = e.kind === 'request_approval' ? e.approval?.id : e.approval; // the ask this line is about, when it is about one
    const n = typeof ask === 'string' ? ask : '';
    const noteTag = e.audience === 'shared' ? (retractedNotes.has(e.seq) ? '[taken back · only us] ' : '[both teams] ') : '';
    const retractForm = !isStationView && e.kind === 'note' && e.audience === 'shared' && !retractedNotes.has(e.seq)
      ? `<form class="inline" data-post="/api/tickets/${esc(t.id)}/note/${e.seq}/house"><button type="submit" class="quiet">Keep in house</button></form>`
      : '';
    const d = { open: e.selfOpened ? 'opened it for itself' : 'opened', claim: 'claimed', heartbeat: 'still on it',
      note: e.callRedacted
        ? `${e.about ? `on ${e.about} · ` : ''}${e.text}`
        : `${noteTag}${e.call ? 'from a call · ' : ''}${e.about ? `on ${e.about} · ` : ''}${e.read ? 'its read' : ''}${e.sealed ? `${e.read ? ', ' : ''}sealed from the others until the reads open` : ''}${e.read || e.sealed ? ' · ' : ''}${e.text ?? '(sealed)'}`,
      reads_open: `opened the sealed reads${e.why ? ' (' + e.why + ')' : ''}`,
      set: (() => {
        const ks = Object.keys(e.fields || {});
        if (ks.length === 1 && ks[0] === 'preview') {
          const p = Array.isArray(e.fields.preview) ? e.fields.preview : [];
          return p.length ? `changed preview (${p.map((x) => x.label).join(', ')})` : 'changed preview (cleared)';
        }
        return 'changed ' + ks.join(', ');
      })(), reassign: `reassigned${e.from ? ' from ' + e.from : ''} to ${e.to}`,
      request_approval: `asked ${e.approval?.to === 'foreman' ? 'the router' : e.approval?.to === 'lead' ? 'its lead' : 'you'}${n ? ' (ask ' + n + ')' : ''}: ${e.approval?.what}`,
      promote: e.auto ? `nobody triaged ${n ? 'ask ' + n : 'it'} in time; it went up to ${e.to === 'human' ? 'you' : 'the router'}` : e.to === 'human' ? `took ${n ? 'ask ' + n : 'the ask'} to you${e.recommend ? ', recommending "' + e.recommend + '"' : ''}` : `passed ${n ? 'ask ' + n : 'the ask'} up to the router`,
      tag_approval: `tagged${n ? ' ask ' + n : ''} as ${READY_FOR_LABELS[e.to] || e.to} (was ${e.from ? (READY_FOR_LABELS[e.from] || e.from) : 'not tagged'})`,
      defer_approval: e.clear
        ? `brought${n ? ' ask ' + n : ' the ask'} back to his list`
        : e.defer && e.defer.until !== null
          ? `put${n ? ' ask ' + n : ' the ask'} off until ${e.defer.label ? e.defer.label + ' (' + utcShort(e.defer.until) + ')' : utcShort(e.defer.until)}`
          : `put${n ? ' ask ' + n : ' the ask'} off: "${e.defer?.when || ''}"`,
      answer: `answered ${n ? 'ask ' + n : 'the ask'} as the seat's own to do · ${e.note}`,
      decide_approval: `decided${n ? ' ask ' + n : ''}: ${e.choice}${e.under ? ' (under ' + e.under + ')' : ''}${e.applied ? ' · ' + effectText(e.applied) : ''}${e.note ? ' · ' + e.note : ''}`,
      withdraw_approval: `took back its ask${n ? ' ' + n : ''} (${e.what}): ${e.reason}`,
      approval_expire: `${n ? 'ask ' + n : 'the ask'} expired with no decision; the ticket is held`, block: `${e.hold && e.hold.kind !== 'worker' ? 'put it on hold' : 'blocked'}: ${e.reason}`, unblock: 'lifted the hold',
      done: `marked done${e.evidence ? ' · ' + e.evidence : ''}${e.skipped ? ' · skipped: ' + e.skipped : ''}${e.answers ? ` · answered ${e.answers.length} limit${e.answers.length === 1 ? '' : 's'}, spent ${hrs(e.spent.hours)}` : ''}`,
      check_result: e.how === 'none' ? 'closed on its worker\'s word: nobody was asked to check it' : `check ${e.pass ? 'passed' : 'failed'} (${e.how === 'forge' ? 'the forge' : e.how === 'peer' ? 'a peer' : 'you'}${methodWords(e.method)})${e.evidence ? ' · ' + e.evidence : ''}`,
      overturn: `overturned ${e.approval}${e.note ? ' · ' + e.note : ''}${e.stop ? ' · the ticket is held' : ''}`, reopen: `reopened${e.note ? ' · ' + e.note : ''}`,
      gate_close: 'gate opened at its scheduled time',
      fail: `failed${e.reason ? ': ' + e.reason : ''}`, cancel: `canceled${e.reason ? ': ' + e.reason : ''}` }[e.kind] || e.kind;
    // the place an "A21" link lands: the ask's own card when it is open on this page, else the line where it was asked
    const callLiAttr = e.kind === 'note' && e.call ? ` data-call-note="1" data-call-day="${esc(e.day || utcDay(e.at))}"` : '';
    return `<li${e.kind === 'request_approval' && n && !cardAsks.has(n) ? ` id="${esc(n)}"` : ''}${callLiAttr}>${stamp}<br>${rich(d, t.repo, { links: !isStationView })}${retractForm}</li>`;
  };
  const shown = events.filter((e) => e.kind !== 'heartbeat');
  const closed = ['checked_done', 'failed', 'canceled'].includes(t.state);
  const isStation = isStationView;
  const rOpts = { links: !isStation };
  const path = `/api/tickets/${esc(t.id)}`;
  const act = (label, form) => `<details class="more"><summary>${label}</summary>${form}</details>`;
  const more = (closed || isStation) ? '' : `<section class="stack"><h2>More you can do</h2>
${t.state === 'claimed' ? act('Put it on hold', `<form class="card" data-post="${path}/block"><label for="a-hold">Why (the worker is told; only you can lift it)</label><input id="a-hold" type="text" name="reason" required maxlength="500"><button type="submit" class="go">Hold it</button></form>`) : ''}
${['queued', 'claimed', 'blocked'].includes(t.state) ? act('Give it to another seat', `<form class="card" data-post="${path}/reassign"><label for="a-to">To (a seat's name; both seats are told)</label><input id="a-to" type="text" name="to" required maxlength="64"><button type="submit" class="go">Reassign</button></form>`) : ''}
${t.state === 'claimed_done' && t.check && t.check.kind !== 'human' ? act('Take the check into your own hands', `<div class="card"><p class="small muted">It will be done when you say so, not when ${t.check.kind === 'review' ? esc(t.reviewer || 'a reviewer') + ' passes it' : 'the forge sees the commit'}.</p><button type="button" class="go" data-post="${path}/set" data-body='{"fields":{"check":{"kind":"human"}}}'>Make it mine to check</button></div>`) : ''}
${t.blind && !t.readsOpened && events.some((e) => e.sealed) ? act('Open the sealed reads now', `<div class="card"><p class="small muted">They open by themselves when every reader and the reviewer is in, when the ticket closes, or 48 hours after the work was done. Until then each reader sees only its own.</p><button type="button" class="go" data-post="${path}/open-reads">Open them for everyone</button></div>`) : ''}
${act('Name a reviewer', `<form class="card" data-post="${path}/set"><label for="a-rev">Reviewer (a seat that has not worked it)</label><input id="a-rev" type="text" name="fields.reviewer" required maxlength="64"><button type="submit" class="go">Set the reviewer</button></form>`)}
${act('Cancel it', `<form class="card" data-post="${path}/cancel"><label for="a-cancel">Why (the worker is told)</label><input id="a-cancel" type="text" name="reason" required maxlength="500"><button type="submit" class="go">Cancel the ticket</button></form>`)}</section>`;
  const body = `<div class="stack"><p class="meta"><span class="num">${esc(nm(t))}</span>${t.epic ? `<span>epic, ticket ${esc(t.id)}</span>` : ''}${pLink(t.project)}${pillFor(t, now)}${t.shared === true ? '<span class="pill ok">shared</span>' : ''}${(t.files || []).length ? `<a href="#files">${t.files.length} file${t.files.length === 1 ? '' : 's'}</a>` : ''}</p><h1>${esc(t.title)}</h1>${previewsBlock(t)}${t.why ? `<p>${rich(t.why, t.repo, rOpts)}</p>` : ''}</div>
${t.goal && !(t.state === 'claimed_done' && t.check && t.check.kind === 'human') ? goalBlock(t, isStation) : ''}
${t.goalLiftedBy && t.goalLiftedBy.length ? `<p class="small muted">A goal was taken off this ticket by ${esc(t.goalLiftedBy.join(' and '))}, and ${t.goalLiftedBy.length === 1 ? 'it does' : 'they do'} not work it until someone who did not take it off sets one.</p>` : ''}
${his.length ? `<section class="stack" aria-label="${his.length === 1 ? 'The ask' : 'The asks'}">${his.map((a) => askCard({ ...t, approval: a }, now, isStation)).join('')}</section>` : ''}
${t.state === 'claimed_done' && t.check && t.check.kind === 'human' ? `<section class="stack">${checkCard(t, now, isStation)}</section>` : ''}
${early.map((a) => `<section><details class="more"><summary>Step in: decide this now (it is with ${esc(a.to === 'lead' ? (t.lead || 'its lead') : 'the router')}, who will be told)</summary>${askCard({ ...t, approval: a }, now, isStation)}</details></section>`).join('')}
${childrenBlock(t, now)}${filesBlock(t)}
<section class="card"><dl class="kv">${linkLines(t)}<dt>Owner</dt><dd>${sLink(t.owner) || esc(t.owner || '')}${t.selfOpened ? ' (opened it for itself)' : ''}</dd><dt>Lead</dt><dd>${t.lead ? sLink(t.lead) : 'none'}</dd><dt>Worker</dt><dd>${t.worker ? sLink(t.worker) : 'unclaimed'}</dd><dt>Reviewer</dt><dd>${t.reviewer ? sLink(t.reviewer) : 'none'}</dd>${(t.readers || []).length ? `<dt>Second readers</dt><dd>${t.readers.map((n) => sLink(n)).join(', ')}${t.blind ? ' (blind reads)' : ''}</dd>` : ''}
<dt>Done when</dt><dd>${checkWords(t)}</dd>${t.checkProblem ? `<dt>Check status</dt><dd><span class="pill bad">${esc(t.checkProblem)}</span></dd>` : ''}${t.gate ? `<dt>Gate</dt><dd>dated gate · closes itself at ${esc(utcShort(t.notBefore))}</dd>` : ''}${t.notBefore ? `<dt>Wakes at</dt><dd>${esc(utcShort(t.notBefore))}${t.waitingTime ? ` (in ${span(t.notBefore - now)})` : ''}</dd>` : ''}${t.waitsOn.length ? `<dt>Waits on</dt><dd>${t.waitsOn.map((id) => tLink(id)).join(', ')}</dd>` : ''}
${t.state === 'blocked' ? `<dt>${t.hold && t.hold.kind !== 'worker' ? 'Held' : 'Blocked'}</dt><dd>${esc(holdWords(t))}${t.blocked ? ': ' + linkifyPlainText(t.blocked, rOpts) : ''}</dd>` : ''}${t.heldAfter ? `<dt>Held once its asks close</dt><dd>${esc(holdWords({ hold: t.heldAfter }))}: ${linkifyPlainText(t.heldAfter.reason, rOpts)}</dd>` : ''}${(t.dropped || []).length ? `<dt>Asks closed unanswered</dt><dd>${t.dropped.map((d) => `${esc(d.approval)} &quot;${linkifyPlainText(d.what, rOpts)}&quot; (asked by ${esc(d.asker)}), by ${esc(d.by)}: ${linkifyPlainText(d.reason, rOpts)}`).join('<br>')}</dd>` : ''}${(t.leftOpen || []).length ? `<dt>Closed with children open</dt><dd>${t.leftOpen.map((id) => tLink(id)).join(', ')}</dd>` : ''}${t.lastCheck && t.lastCheck.how !== 'none' ? `<dt>Last check</dt><dd>${t.lastCheck.pass ? 'passed' : 'failed'}${methodWords(t.lastCheck.method)} · ${rich(t.lastCheck.evidence || '', t.repo, rOpts)}</dd>` : ''}
${t.state === 'checked_done' ? `<dt>Closed</dt><dd>${esc(checkedBy(t))}${t.lastCheck && t.closedHow !== 'peer' ? ' (' + esc(t.lastCheck.by) + ')' : ''}</dd>` : ''}${t.closedWhy ? `<dt>Why</dt><dd>${linkifyPlainText(t.closedWhy, rOpts)}</dd>` : ''}
${t.reopened ? `<dt>Reopened</dt><dd>${t.reopened} time${t.reopened === 1 ? '' : 's'}</dd>` : ''}
${(t.links || []).length ? `<dt>Links</dt><dd>${t.links.map((l) => `<a class="tap" href="${esc(l.url)}" rel="noreferrer noopener">${esc(l.label || l.url)}</a>`).join('')}</dd>` : ''}</dl></section>
${(closed || isStation) ? '' : `<div class="opts"><button type="button" class="quiet follow" data-attach="${path}/upload">Add a picture or file</button></div>`}
${(t.state === 'blocked' && !isStation) ? `<section class="card" data-card data-kind="unblock" data-path="/api/tickets/${esc(t.id)}/unblock"><button type="button" class="quiet" data-reveal="1">Let it go on</button>
<div class="confirm" hidden><button type="button" class="go">Lift the hold</button></div><p class="err" hidden role="alert"></p></section>` : ''}
${(closed && !isStation) ? `<section class="card" data-card data-kind="reopen" data-path="/api/tickets/${esc(t.id)}/reopen"><button type="button" class="quiet" data-reveal="1">Reopen it</button>
<div class="confirm" hidden><textarea aria-label="Why" placeholder="What is not right (the seat, its lead and the router are told)"></textarea><button type="button" class="go">Reopen</button></div><p class="err" hidden role="alert"></p></section>` : ''}
<label class="hush"><input type="checkbox" id="hush"> No wake-up: do not wake any seat for what I do on this page</label>
${closed ? '' : `<section>${sayBox(t, isStation)}</section>`}${more}
${section('Who was told', wakeList(t.told, now, 'ticket', isStation))}
<section><h2>What happened</h2><ol class="log">${shown.map(line).join('')}</ol>${events.length !== shown.length ? `<p class="small muted">${events.length - shown.length} heartbeats not shown.</p>` : ''}</section>`;
  return layout(`${nm(t)} ${t.title}`, '', body, who);
}

/* Canvas page (T419): frames one canvas surface with a picker from GET <canvas>/api/surfaces.
 * The canvas address comes from config (canvas_url / MUSTER_CANVAS_URL / ~/.muster/canvas-url), never code.
 * Uses the wide layout (no main[data-n]) so board ticket events do not reload the live canvas frame. */
export function canvas(v, who) {
  if (v.stationBlocked) {
    const body = `<div class="stack"><h1>Canvas</h1>
<section class="card"><p>The canvas isn't shown on shared screens.</p></section></div>`;
    return layout('Canvas · muster', '/canvas', body, who);
  }
  if (!v.canvas) {
    const body = `<div class="stack"><h1>Canvas</h1>
<section class="card"><p>Canvas is not configured on this board.</p>
<p class="small muted">Set <code>canvas_url</code> in <code>muster.config.json</code> (or <code>MUSTER_CANVAS_URL</code>), or write the canvas address on the first line of <code>~/.muster/canvas-url</code>.</p></section></div>`;
    return layout('Canvas · muster', '/canvas', body, who);
  }
  const list = Array.isArray(v.surfaces) ? [...v.surfaces] : [];
  if (!v.invalidSurface && !list.some((s) => s.name === v.surface)) {
    list.unshift({ name: v.surface, count: null });
  }
  if (!list.length) list.push({ name: 'house', count: null });
  const optionLabel = (s) => (s.count === null ? s.name : `${s.name} (${s.count} ${s.count === 1 ? 'panel' : 'panels'})`);
  const options = list
    .map((s) => `<option value="${esc(s.name)}"${!v.invalidSurface && s.name === v.surface ? ' selected' : ''}>${esc(optionLabel(s))}</option>`)
    .join('');
  const directUrl = !v.invalidSurface ? `${v.canvas.url}/s/${enc(v.surface)}` : null;
  const embedUrl = !v.invalidSurface ? `${directUrl}?embed=1` : null;
  const mixedBox = (hidden) => `<section class="card"${hidden ? ' data-mixed-fallback hidden' : ''}>
<div class="warn">This board is open over HTTPS, while the configured canvas address uses HTTP, so browsers block an embedded frame as mixed content.</div>
<p class="small muted">Open the surface directly in a new tab, or point <code>canvas_url</code> at an HTTPS canvas address once available.</p>
${directUrl ? `<div class="previews"><a class="preview-btn" href="${esc(directUrl)}" target="_blank" rel="noreferrer noopener"><span>Open ${esc(v.surface)} canvas</span><span class="preview-go" aria-hidden="true">&#8599;</span></a></div>` : ''}</section>`;

  const picker = `<form method="get" action="/canvas" data-auto class="canvas-bar">
<label for="canvas-surface">Surface</label>
<select id="canvas-surface" name="surface" aria-label="Canvas surface">${options}</select>
<noscript><button type="submit">Show</button></noscript>
${directUrl ? `<a class="small" href="${esc(directUrl)}" target="_blank" rel="noreferrer noopener">Open in new tab</a>` : ''}
</form>`;

  let content;
  if (v.invalidSurface) {
    content = `<div class="warn">That surface name is not valid. Use lowercase letters, digits, hyphens or underscores (for example <code>house</code>).</div>`;
  } else if (v.mixedContent) {
    content = mixedBox(false);
  } else {
    content = `<iframe class="canvas-frame" title="Canvas: ${esc(v.surface)}" src="${esc(embedUrl)}"${v.canvas.protocol === 'http:' ? ` data-http-url="${esc(directUrl)}"` : ''}></iframe>${v.canvas.protocol === 'http:' ? mixedBox(true) : ''}`;
  }

  const fetchNote = v.fetchError
    ? `<p class="small muted">Could not load the surface list from the canvas server (${esc(v.fetchError)}); showing <code>${esc(v.invalidSurface ? 'house' : v.surface)}</code> directly.</p>`
    : '';

  const body = `<div class="stack" data-canvas-guard="1"><h1>Canvas</h1>${picker}${fetchNote}${content}</div>`;
  return layout('Canvas · muster', '/canvas', body, who, { wide: true });
}

/* On-board viewer for attached Markdown, plain text, and sandboxed HTML files. */
export function fileView({ ticket: t, file: f, kind, text = '', hasScripts = false, plainFallback = false, error = '', backHref = '' }, who) {
  const isStation = Boolean(who && who.isStation === true);
  const safeBack = backHref || `/t/${enc(t.id)}`;
  const downloadUrl = `/api/tickets/${enc(t.id)}/files/${enc(f.sha256)}?download=1`;
  const frameUrl = `/t/${enc(t.id)}/files/${enc(f.sha256)}/frame`;
  const bar = `<div class="doc-bar"><a class="doc-back" href="${esc(safeBack)}" data-viewer-back="1">Back to the card</a><a class="tap" href="${downloadUrl}" download>Download</a></div>`;
  const head = `<div class="stack">${bar}<p class="meta"><span class="num">${esc(nm(t))}</span>${tLink(t.id, esc(t.title))}<span>${fileSize(f.size)} · from ${esc(f.by)}</span></p><h1>${esc(f.name)}</h1></div>`;
  let content = '';
  if (error) {
    content = `<section class="card"><div class="warn">${esc(error)}</div><p><a class="tap" href="${downloadUrl}" download>Download ${esc(f.name)}</a></p></section>`;
  } else if (kind === 'markdown') {
    content = `<article class="card doc-body doc-md">${renderSafeMarkdown(text, { links: !isStation }) || '<p class="muted">This file is empty.</p>'}</article>`;
  } else if (kind === 'text') {
    const note = plainFallback
      ? `<p class="doc-notice">This Markdown file is over 512 KB, so the board shows it as plain text. Use <a href="${downloadUrl}" download>Download</a> to open it.</p>`
      : '';
    content = `${note}<article class="card doc-body"><pre class="doc-txt">${linkifyPlainText(text, { links: !isStation })}</pre></article>`;
  } else if (kind === 'html') {
    const selfUrl = `/t/${enc(t.id)}/files/${enc(f.sha256)}${backHref ? `?back=${enc(backHref)}` : ''}`;
    const notice = hasScripts
      ? `<p class="doc-notice">Scripts are turned off in this view. If this page needs them to work, use <a href="${downloadUrl}" download>Download</a> to open it.</p>`
      : '';
    const hint = `<p class="doc-notice doc-frame-hint">Links to other pages don't open here. Tapped one? <a href="${esc(selfUrl)}">Open again</a>.</p>`;
    content = `${notice}<iframe class="doc-frame" title="${esc(f.name)}" src="${frameUrl}" sandbox="" referrerpolicy="no-referrer"></iframe>${hint}`;
  } else {
    content = `<section class="card"><div class="warn">This file type cannot be opened on the board. Use Download instead.</div><p><a class="tap" href="${downloadUrl}" download>Download ${esc(f.name)}</a></p></section>`;
  }
  return layout(`${f.name} · ${nm(t)}`, '', `${head}${content}${bar}`, who, { wide: kind === 'html' && !error });
}
