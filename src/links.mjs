/* links.mjs: safe plain-text http/https URL detection shared across server HTML and client DOM views.
 *
 * Rules:
 * - Only http:// and https:// URLs become links; unsafe schemes (javascript:, data:, file:, ftp:, mailto:),
 *   credentials (user:pass@), control/bidi/format characters, backslashes, and IDN/homograph/numeric/percent hosts
 *   stay plain text.
 * - Verbatim URL text is shown (never hidden behind another label).
 * - Trailing sentence punctuation and unmatched closing brackets stay outside; balanced brackets stay inside.
 * - Inline `code` spans stay plain text.
 * - Linear time on pathological bracket/asterisk inputs.
 * - Shared station screens pass links: false and emit zero external target="_blank" links.
 */

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function trimUrl(cand, boldOpen = false, starBefore = false) {
  let end = cand.length;
  let matched = null;
  const ensureMatched = () => {
    if (matched) return;
    matched = new Uint8Array(end);
    let p = 0; let b = 0; let c = 0;
    for (let i = 0; i < end; i += 1) {
      const ch = cand[i];
      if (ch === '(') p += 1;
      else if (ch === ')' && p > 0) { p -= 1; matched[i] = 1; }
      else if (ch === '[') b += 1;
      else if (ch === ']' && b > 0) { b -= 1; matched[i] = 1; }
      else if (ch === '{') c += 1;
      else if (ch === '}' && c > 0) { c -= 1; matched[i] = 1; }
    }
  };
  let bold = boldOpen;
  let star = starBefore;
  while (end > 0) {
    const last = cand[end - 1];
    if (/[.,;:!?\u201d\u2019\u00ab\u00bb\u2026]/.test(last)) { end -= 1; continue; }
    if (last === ')' || last === ']' || last === '}') {
      ensureMatched();
      if (!matched[end - 1]) { end -= 1; continue; }
    }
    if (bold && end >= 2 && cand[end - 1] === '*' && cand[end - 2] === '*') { end -= 2; bold = false; continue; }
    if (star && last === '*') { end -= 1; star = false; continue; }
    break;
  }
  return end === cand.length ? cand : cand.slice(0, end);
}

export function isSafeHttpUrl(u) {
  if (/[\p{Cc}\p{Cf}]/u.test(u)) return false;
  const authMatch = /^https?:\/\/([^/?#]+)/i.exec(u);
  if (!authMatch) return false;
  const rawAuth = authMatch[1];
  if (rawAuth.includes('@') || rawAuth.includes('\\')) return false;
  let rawHost = '';
  if (rawAuth.startsWith('[')) {
    const hm = /^(\[[^\]]+\])(?::\d+)?$/.exec(rawAuth);
    if (!hm) return false;
    rawHost = hm[1];
  } else {
    const hm = /^([^:]+)(?::\d+)?$/.exec(rawAuth);
    if (!hm) return false;
    rawHost = hm[1];
  }
  try {
    const parsed = new URL(u);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!parsed.hostname || !/[a-z0-9]/i.test(parsed.hostname)) return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.hostname.startsWith('.') || parsed.hostname.endsWith('.')) return false;
    if (rawHost.toLowerCase() !== parsed.hostname) return false;
    return true;
  } catch {
    return false;
  }
}

export const URL_CAND_RE = /(^|[^\w:/])(https?:\/\/[^\s<>"'`]+)/gi;

/* When shortening a single-line string at cutIdx, never cut inside an http(s) URL.
 * If cutIdx falls strictly inside a URL (uStart < cutIdx < uEnd), back up to before the URL
 * (trimming spaces before it) and report cutMidUrl: true and urlEnd so callers can handle
 * URL-at-start cleanly without truncating any address. */
export function cutBeforeUrl(text, cutIdx) {
  const s = String(text ?? '');
  if (cutIdx >= s.length || !/https?:\/\//i.test(s)) return { cut: Math.min(cutIdx, s.length), cutMidUrl: false, urlEnd: 0 };
  const re = new RegExp(URL_CAND_RE.source, 'gi');
  let m;
  while ((m = re.exec(s)) !== null) {
    const uStart = m.index + m[1].length;
    if (uStart >= cutIdx) break;
    const cand = m[2];
    const u = trimUrl(cand, false, false);
    const uEnd = uStart + (u ? u.length : cand.length);
    if (uStart < cutIdx && cutIdx < uEnd) {
      let end = uStart;
      while (end > 0 && /\s/.test(s[end - 1])) end -= 1;
      return { cut: end, cutMidUrl: true, urlEnd: uEnd };
    }
  }
  return { cut: cutIdx, cutMidUrl: false, urlEnd: 0 };
}

/* Escape plain text and turn bare http(s) URLs (outside inline `code` spans) into safe new-tab links.
 * Returns plain escaped text when opts.links === false (station views). */
export function linkifyPlainText(s, opts = null) {
  const str = String(s ?? '');
  if ((opts && opts.links === false) || !/https?:\/\//i.test(str)) return esc(str);
  let lineBoldParity = 0;
  return str.split(/(`[^`\n]+`)/).map((part, i) => {
    if (i % 2) return esc(part);
    let out = '';
    let last = 0;
    let scanPos = 0;
    let curParity = lineBoldParity;
    const advanceBold = (chunk) => {
      const nl = chunk.lastIndexOf('\n');
      const seg = nl === -1 ? chunk : chunk.slice(nl + 1);
      const cnt = (seg.match(/\*\*/g) || []).length;
      curParity = nl === -1 ? (curParity + cnt) % 2 : cnt % 2;
    };
    const re = new RegExp(URL_CAND_RE.source, 'gi');
    let m;
    while ((m = re.exec(part)) !== null) {
      const pre = m[1];
      const cand = m[2];
      const beforeEnd = m.index + pre.length;
      advanceBold(part.slice(scanPos, beforeEnd));
      const boldOpen = curParity === 1;
      let leadStars = 0;
      while (beforeEnd - 1 - leadStars >= 0 && part[beforeEnd - 1 - leadStars] === '*') leadStars += 1;
      const starBefore = (leadStars % 2) === 1;
      const u = trimUrl(cand, boldOpen, starBefore);
      if (!u || !isSafeHttpUrl(u)) {
        scanPos = beforeEnd;
        continue;
      }
      scanPos = beforeEnd + u.length;
      out += esc(part.slice(last, beforeEnd));
      out += `<a class="url" href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(u)}</a>`;
      last = beforeEnd + u.length;
    }
    advanceBold(part.slice(scanPos));
    lineBoldParity = curParity;
    out += esc(part.slice(last));
    return out;
  }).join('');
}

/* Browser-side equivalent of linkifyPlainText using safe DOM nodes (never innerHTML).
 * Defines appendLinkedText(parent, text, allowLinks) and stripLinkedUrls(root). */
export const CLIENT_LINKIFY_JS = `
  function trimSafeUrl(cand, boldOpen, starBefore) {
    var end = cand.length;
    var matched = null;
    function ensureMatched() {
      if (matched) return;
      matched = new Uint8Array(end);
      var p = 0, b = 0, c = 0;
      for (var i = 0; i < end; i += 1) {
        var ch = cand[i];
        if (ch === '(') p += 1;
        else if (ch === ')' && p > 0) { p -= 1; matched[i] = 1; }
        else if (ch === '[') b += 1;
        else if (ch === ']' && b > 0) { b -= 1; matched[i] = 1; }
        else if (ch === '{') c += 1;
        else if (ch === '}' && c > 0) { c -= 1; matched[i] = 1; }
      }
    }
    var bold = boldOpen;
    var star = starBefore;
    while (end > 0) {
      var last = cand[end - 1];
      if (/[.,;:!?\\u201d\\u2019\\u00ab\\u00bb\\u2026]/.test(last)) { end -= 1; continue; }
      if (last === ')' || last === ']' || last === '}') {
        ensureMatched();
        if (!matched[end - 1]) { end -= 1; continue; }
      }
      if (bold && end >= 2 && cand[end - 1] === '*' && cand[end - 2] === '*') { end -= 2; bold = false; continue; }
      if (star && last === '*') { end -= 1; star = false; continue; }
      break;
    }
    return end === cand.length ? cand : cand.slice(0, end);
  }
  function isSafeClientHttpUrl(u) {
    if (/[\\p{Cc}\\p{Cf}]/u.test(u)) return false;
    var authMatch = /^https?:\\/\\/([^/?#]+)/i.exec(u);
    if (!authMatch) return false;
    var rawAuth = authMatch[1];
    if (rawAuth.indexOf('@') !== -1 || rawAuth.indexOf('\\\\') !== -1) return false;
    var rawHost = '';
    if (rawAuth.charAt(0) === '[') {
      var hm6 = /^(\\[[^\\]]+\\])(?::\\d+)?$/.exec(rawAuth);
      if (!hm6) return false;
      rawHost = hm6[1];
    } else {
      var hm4 = /^([^:]+)(?::\\d+)?$/.exec(rawAuth);
      if (!hm4) return false;
      rawHost = hm4[1];
    }
    try {
      var parsed = new URL(u);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      if (!parsed.hostname || !/[a-z0-9]/i.test(parsed.hostname)) return false;
      if (parsed.username || parsed.password) return false;
      if (parsed.hostname.charAt(0) === '.' || parsed.hostname.charAt(parsed.hostname.length - 1) === '.') return false;
      if (rawHost.toLowerCase() !== parsed.hostname) return false;
      return true;
    } catch (_) {
      return false;
    }
  }
  function appendLinkedText(parent, text, allowLinks) {
    var str = String(text == null ? '' : text);
    if (!allowLinks || !/https?:\\/\\//i.test(str)) {
      if (str) parent.appendChild(document.createTextNode(str));
      return;
    }
    var parts = str.split(/(\`[^\`\\n]+\`)/);
    var lineBoldParity = 0;
    for (var pi = 0; pi < parts.length; pi += 1) {
      var part = parts[pi];
      if (!part) continue;
      if (pi % 2 === 1) {
        parent.appendChild(document.createTextNode(part));
        continue;
      }
      var last = 0;
      var scanPos = 0;
      var curParity = lineBoldParity;
      var advanceBold = function(chunk) {
        var nl = chunk.lastIndexOf('\\n');
        var seg = nl === -1 ? chunk : chunk.slice(nl + 1);
        var cnt = (seg.match(/\\*\\*/g) || []).length;
        curParity = nl === -1 ? (curParity + cnt) % 2 : cnt % 2;
      };
      var re = /(^|[^\\w:/])(https?:\\/\\/[^\\s<>"'\`]+)/gi;
      var m;
      while ((m = re.exec(part)) !== null) {
        var pre = m[1];
        var cand = m[2];
        var beforeEnd = m.index + pre.length;
        advanceBold(part.slice(scanPos, beforeEnd));
        var boldOpen = curParity === 1;
        var leadStars = 0;
        while (beforeEnd - 1 - leadStars >= 0 && part[beforeEnd - 1 - leadStars] === '*') leadStars += 1;
        var starBefore = (leadStars % 2) === 1;
        var u = trimSafeUrl(cand, boldOpen, starBefore);
        if (!u || !isSafeClientHttpUrl(u)) {
          scanPos = beforeEnd;
          continue;
        }
        scanPos = beforeEnd + u.length;
        if (beforeEnd > last) parent.appendChild(document.createTextNode(part.slice(last, beforeEnd)));
        var a = document.createElement('a');
        a.className = 'url';
        a.href = u;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = u;
        a.addEventListener('click', function(ev) { ev.stopPropagation(); });
        parent.appendChild(a);
        last = beforeEnd + u.length;
      }
      advanceBold(part.slice(scanPos));
      lineBoldParity = curParity;
      if (last < part.length) parent.appendChild(document.createTextNode(part.slice(last)));
    }
  }
  function stripLinkedUrls(root) {
    var nodes = (root || document).querySelectorAll('a.url');
    for (var i = 0; i < nodes.length; i += 1) {
      nodes[i].replaceWith(document.createTextNode(nodes[i].textContent || ''));
    }
  }
`;
