/* collection.mjs: generic private reading collection tab for Muster.
 *
 * Holds a single uploaded reading collection (grouped ideas, personal pages, research notes, etc.),
 * the signed-in owner's private marks and read state, sent notes, and sent picks snapshots.
 *
 * Security & durability invariants:
 * - Zero real names, years, or private content in this module.
 * - Own SQLite tables beside muster's log; never touches events, tickets, asks, or /events.
 * - One access guard for reading/marking/noting/sending picks (signed-in own-screen human cookie only),
 *   one upload guard (foreman token only), and an explicit list-of-one token-read exception
 *   (GET /api/collection/notes) scoped strictly per seat.
 * - Notes and sent picks write their DB row AND push a content-free knock into store.inbox in one
 *   SQLite transaction; zero note words and zero item titles ever enter store.inbox.
 * - Marks, notes, and sent picks travel in backup JSONL with trailer counts and hash; restoring a
 *   backup never re-knocks old items, and uploading texts after a restore re-attaches cleanly.
 */
import { createHash, randomUUID } from 'node:crypto';

import { trimUrl, isSafeHttpUrl } from './links.mjs';

export const COLLECTION_CSP = "default-src 'none'; img-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

/* Explicit list-of-one token-read exception: every other collection path refuses non-foreman tokens
 * (and upload refuses all non-foreman callers). Adding a second token-readable path requires editing this list. */
export const TOKEN_READ_PATHS = new Set(['/api/collection/notes']);

const COLLECTION_SCHEMA = `
CREATE TABLE IF NOT EXISTS collections (
  slug TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  intro TEXT NOT NULL DEFAULT '',
  default_section TEXT NOT NULL DEFAULT '',
  sections_json TEXT NOT NULL DEFAULT '[]',
  names_json TEXT NOT NULL DEFAULT '{}',
  kinds_json TEXT NOT NULL DEFAULT '{}',
  picks_recipients_json TEXT NOT NULL DEFAULT '[]',
  last_item_id TEXT NOT NULL DEFAULT '',
  sha256 TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS collection_items (
  id TEXT PRIMARY KEY,
  collection_slug TEXT NOT NULL,
  section TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT '',
  group_name TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  sentence TEXT NOT NULL DEFAULT '',
  first_step TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  cost_line TEXT NOT NULL DEFAULT '',
  cost_json TEXT NOT NULL DEFAULT 'null',
  seat_names_json TEXT NOT NULL DEFAULT '[]',
  entries_json TEXT NOT NULL DEFAULT '[]',
  fingerprint TEXT NOT NULL,
  hidden INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS collection_items_order ON collection_items(collection_slug, hidden, sort_order, id);
CREATE TABLE IF NOT EXISTS collection_marks (
  item_id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  read_at INTEGER,
  read_fingerprint TEXT,
  mark TEXT,
  mark_at INTEGER,
  mark_fingerprint TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS collection_notes (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  recipients_json TEXT NOT NULL DEFAULT '[]',
  knock_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS collection_notes_item ON collection_notes(item_id, created_at);
CREATE TABLE IF NOT EXISTS collection_picks_sent (
  id TEXT PRIMARY KEY,
  collection_slug TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL,
  counts_json TEXT NOT NULL DEFAULT '{}',
  picks_json TEXT NOT NULL DEFAULT '[]',
  recipients_json TEXT NOT NULL DEFAULT '[]',
  knock_ids_json TEXT NOT NULL DEFAULT '[]',
  sent_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS collection_picks_at ON collection_picks_sent(sent_at);
`;

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const ITEM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const NOTE_ID_RE = /^[A-Za-z0-9._-]{8,64}$/;
const SEAT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const MARKS = new Set(['love', 'maybe', 'not_for_us']);
const MARK_MODES = new Set(['full', 'voice']);
const MAX_ITEMS = 500;
const MAX_SECTIONS = 12;
const MAX_NOTE_LEN = 4000;
const MAX_BODY_LEN = 64000;

function canonicalJson(v) {
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined)
      .map((k) => JSON.stringify(k) + ':' + canonicalJson(v[k])).join(',') + '}';
  }
  return JSON.stringify(v === undefined ? null : v);
}

const sha256 = (s) => createHash('sha256').update(String(s), 'utf8').digest('hex');

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

const cleanStr = (v, max = 4000) => {
  if (typeof v !== 'string' || !v.isWellFormed()) return '';
  return v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);
};

const cleanInline = (v, max = 200) => cleanStr(v, max).replace(/\s+/g, ' ');

function safeJson(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

export function itemFingerprint(item) {
  return sha256(canonicalJson({
    section: item.section,
    kind: item.kind,
    group: item.group,
    title: item.title,
    sentence: item.sentence,
    firstStep: item.firstStep,
    body: item.body,
    costLine: item.costLine,
    cost: item.cost,
    seatNames: item.seatNames,
    entries: item.entries,
  }));
}

export function collectionBackupHash(marks, notes, picks) {
  return sha256(canonicalJson({
    marks: Array.isArray(marks) ? marks : [],
    notes: Array.isArray(notes) ? notes : [],
    picks: Array.isArray(picks) ? picks : [],
  }));
}

/* Safe Markdown -> HTML: escapes all HTML first, allows http/https links only, never emits raw HTML or external images.
 * Joins soft-wrapped lines before inline formatting (only two trailing spaces or blank lines break),
 * keeps blank-line-separated ordered/unordered items in one list (<ol start="N">), and folds indented continuation lines. */
export function renderSafeMarkdown(raw, opts = null) {
  const linkUrls = !(opts && opts.links === false);
  const src = String(raw ?? '').replace(/\u0000/g, '').replace(/\r\n?/g, '\n').trim(); // \u0000 marks our own slots below
  if (!src) return '';
  const BR_MARK = '\u0000BR\u0000';

  const inline = (text) => {
    const slots = [];
    const stash = (fragment) => {
      const idx = slots.length;
      slots.push(fragment);
      return `\u0000S${idx}\u0000`;
    };
    const emph = (s) => s
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^\w*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
    let out = esc(text).replace(/`([^`\n]+)`/g, (_, inner) => stash(`<code>${inner}</code>`));
    // Neutralize image syntax ![alt](url) to plain text so zero external images can load
    out = out.replace(/!\[([^\][\n]{0,500})\]\(([^)\s(\n]{1,2000})\)/g, '$1');
    // Allow http:// and https:// links only; stash emitted <a> so emphasis never rewrites href
    out = out.replace(/\[([^\][\n]{1,500})\]\((https?:\/\/[^\s)(\n]{1,2000})\)/g, (_, label, href) => (
      linkUrls
        ? stash(`<a href="${href}" target="_blank" rel="noreferrer noopener">${emph(label)}</a>`)
        : emph(label)
    ));
    if (linkUrls && /https?:\/\//i.test(out)) {
      let scanPos = 0;
      let curParity = 0;
      const advanceBold = (chunk) => {
        const nl = chunk.lastIndexOf('\n');
        const seg = nl === -1 ? chunk : chunk.slice(nl + 1);
        const cnt = (seg.match(/\*\*/g) || []).length;
        curParity = nl === -1 ? (curParity + cnt) % 2 : cnt % 2;
      };
      out = out.replace(/(^|[^\w:/])(https?:\/\/(?:[^\s\u0000<>"'`&]|&amp;)+)/gi, (m, pre, cand, off, str) => {
        const beforeEnd = off + pre.length;
        if (pre === ';' && /=(?:&quot;|&#39;)$/i.test(str.slice(Math.max(0, beforeEnd - 7), beforeEnd))) {
          advanceBold(str.slice(scanPos, beforeEnd));
          scanPos = beforeEnd;
          return m;
        }
        advanceBold(str.slice(scanPos, beforeEnd));
        const boldOpen = curParity === 1;
        let leadStars = 0;
        while (beforeEnd - 1 - leadStars >= 0 && str[beforeEnd - 1 - leadStars] === '*') leadStars += 1;
        const starBefore = (leadStars % 2) === 1;
        const rawCand = cand.replace(/&amp;/g, '&');
        const u = trimUrl(rawCand, boldOpen, starBefore);
        if (!u || !isSafeHttpUrl(u)) {
          scanPos = beforeEnd;
          return m;
        }
        scanPos = beforeEnd + cand.length;
        const tail = rawCand.slice(u.length);
        return `${pre}${stash(`<a class="url" href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(u)}</a>`)}${esc(tail)}`;
      });
    }
    out = emph(out);
    for (let pass = 0; pass < 2 && out.includes('\u0000S'); pass += 1) {
      out = out.replace(/\u0000S(\d+)\u0000/g, (_, n) => slots[Number(n)] || '');
    }
    return out.replaceAll(BR_MARK, '<br>');
  };

  const joinLines = (blockLines) => {
    let out = '';
    for (let k = 0; k < blockLines.length; k += 1) {
      const ln = blockLines[k];
      const hard = k < blockLines.length - 1 && ln.endsWith('  ');
      const trimmed = ln.trim();
      if (!trimmed) continue;
      out += trimmed;
      if (k < blockLines.length - 1) out += hard ? BR_MARK : ' ';
    }
    return inline(out.trim());
  };

  const isHeading = (l) => /^(#{1,6})\s+(.+)$/.exec(l.trim());
  const isFence = (l) => /^(`{3,})/.exec(l.trimStart());
  const isFenceClose = (l, ticks) => {
    const s = l.trim();
    if (s.length < ticks) return false;
    for (let k = 0; k < s.length; k += 1) if (s[k] !== '`') return false;
    return true;
  };
  const isHr = (l) => {
    const s = l.trim();
    if (s.length < 3) return false;
    let mark = '';
    let count = 0;
    for (let k = 0; k < s.length; k += 1) {
      const ch = s[k];
      if (ch === '-' || ch === '*' || ch === '_') {
        if (!mark) mark = ch;
        else if (ch !== mark) return false;
        count += 1;
      } else if (ch !== ' ' && ch !== '\t') return false;
    }
    return count >= 3;
  };
  const isQuote = (l) => l.trimStart().startsWith('>');
  const isUl = (l) => /^(\s*)[-*]\s+(.+)$/.exec(l);
  const isOl = (l) => /^(\s*)(\d+)\.\s+(.+)$/.exec(l);
  const isTableSep = (l) => {
    let s = l.trim();
    if (!s.includes('-')) return false;
    const hadOuterPipe = s.startsWith('|') && s.endsWith('|');
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|')) s = s.slice(0, -1);
    const parts = s.split('|');
    if (parts.length < 2 && !hadOuterPipe) return false;
    if (parts.length < 1) return false;
    return parts.every((c) => /^:?-{3,}:?$/.test(c.trim()));
  };
  const isTableStart = (idx) => idx + 1 < lines.length
    && lines[idx].includes('|')
    && isTableSep(lines[idx + 1]);
  const splitTableRow = (rowLine) => {
    let s = rowLine.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
    const cells = [];
    let cur = '';
    let inCode = false;
    for (let k = 0; k < s.length; k += 1) {
      const ch = s[k];
      if (ch === '\\' && s[k + 1] === '|') { cur += '|'; k += 1; continue; }
      if (ch === '`') { inCode = !inCode; cur += ch; continue; }
      if (ch === '|' && !inCode) { cells.push(cur.trim()); cur = ''; continue; }
      cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  };
  const isBlockStart = (l, idx = -1) => Boolean(
    isHeading(l) || isFence(l) || isHr(l) || isQuote(l) || isUl(l) || isOl(l)
    || (idx >= 0 && isTableStart(idx))
  );

  const lines = src.split('\n');
  const html = [];
  let i = 0;
  let docTableCells = 0;

  const consumeListItem = (firstText) => {
    const paras = [[firstText]];
    while (i < lines.length) {
      const ln = lines[i];
      if (!ln.trim()) {
        // Peek ahead: if followed by an indented non-list line, start a new paragraph inside this list item
        let j = i;
        while (j < lines.length && !lines[j].trim()) j += 1;
        if (j < lines.length && /^[ \t]{2,}\S/.test(lines[j]) && !isOl(lines[j]) && !isUl(lines[j]) && !isHeading(lines[j]) && !isQuote(lines[j]) && !isFence(lines[j]) && !isHr(lines[j])) {
          i = j;
          paras.push([lines[i].trim()]);
          i += 1;
          continue;
        }
        break;
      }
      if (isOl(ln) || isUl(ln) || isHeading(ln) || isQuote(ln) || isFence(ln) || isHr(ln) || isTableStart(i)) break;
      // Indented continuation or immediate soft wrap belongs to this list item
      paras[paras.length - 1].push(ln);
      i += 1;
    }
    if (paras.length === 1) return `<li>${joinLines(paras[0])}</li>`;
    return `<li>${paras.map((p) => `<p>${joinLines(p)}</p>`).join('')}</li>`;
  };

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i += 1; continue; }
    const f0 = isFence(line);
    if (f0) {
      const ticks = f0[1].length;
      i += 1;
      const codeLines = [];
      while (i < lines.length && !isFenceClose(lines[i], ticks)) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      html.push(`<pre class="col-md-pre"><code>${esc(codeLines.join('\n'))}</code></pre>`);
      continue;
    }
    const h = isHeading(line);
    if (h) {
      const depth = h[1].length;
      const lvl = Math.min(6, depth + 2);
      html.push(`<h${lvl} class="col-md-h col-md-h${depth}">${inline(h[2].trim())}</h${lvl}>`);
      i += 1;
      continue;
    }
    if (isHr(line)) {
      html.push('<hr class="col-md-hr">');
      i += 1;
      continue;
    }
    if (isTableStart(i)) {
      const MAX_TABLE_COLS = 50;
      const MAX_TABLE_CELLS = 20_000;
      const rawLines = [lines[i], lines[i + 1]];
      const headers = splitTableRow(lines[i]);
      i += 2;
      let tooBig = headers.length > MAX_TABLE_COLS || docTableCells + headers.length > MAX_TABLE_CELLS;
      const bodyRows = [];
      let maxBodyCols = 0;
      let totalCells = headers.length;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|') && !isFence(lines[i]) && !isHeading(lines[i]) && !isHr(lines[i])) {
        rawLines.push(lines[i]);
        if (!tooBig) {
          const row = splitTableRow(lines[i]);
          if (row.length > MAX_TABLE_COLS) {
            tooBig = true;
          } else {
            bodyRows.push(row);
            if (row.length > maxBodyCols) maxBodyCols = row.length;
            totalCells += row.length;
            const emittedCells = headers.length + bodyRows.length * maxBodyCols;
            if (docTableCells + totalCells > MAX_TABLE_CELLS || docTableCells + emittedCells > MAX_TABLE_CELLS) {
              tooBig = true;
            }
          }
        }
        i += 1;
      }
      if (tooBig) {
        html.push(`<pre class="col-md-pre"><code>${esc(rawLines.join('\n'))}</code></pre>`);
      } else {
        docTableCells += headers.length + bodyRows.length * maxBodyCols;
        const thead = `<thead><tr>${headers.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead>`;
        const tbody = bodyRows.length
          ? `<tbody>${bodyRows.map((r) => `<tr>${Array.from({ length: maxBodyCols }, (_, k) => `<td>${inline(r[k] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody>`
          : '';
        html.push(`<div class="col-md-table-wrap"><table class="col-md-table">${thead}${tbody}</table></div>`);
      }
      continue;
    }
    if (isQuote(line)) {
      const qParas = [[]];
      while (i < lines.length && isQuote(lines[i])) {
        const inner = lines[i].replace(/^\s*>\s?/, '');
        if (!inner.trim()) {
          if (qParas[qParas.length - 1].length) qParas.push([]);
        } else {
          qParas[qParas.length - 1].push(inner);
        }
        i += 1;
      }
      const qHtml = qParas.filter((p) => p.length).map((p) => joinLines(p)).join('<br><br>');
      html.push(`<blockquote class="col-md-q">${qHtml}</blockquote>`);
      continue;
    }
    const ul0 = isUl(line);
    if (ul0) {
      const items = [];
      for (;;) {
        const um = isUl(lines[i]);
        i += 1;
        items.push(consumeListItem(um[2]));
        let j = i;
        while (j < lines.length && !lines[j].trim()) j += 1;
        if (j < lines.length && isUl(lines[j])) { i = j; continue; }
        break;
      }
      html.push(`<ul class="col-md-ul">${items.join('')}</ul>`);
      continue;
    }
    const ol0 = isOl(line);
    if (ol0) {
      const startNum = Number(ol0[2]);
      const items = [];
      for (;;) {
        const om = isOl(lines[i]);
        i += 1;
        items.push(consumeListItem(om[3]));
        let j = i;
        while (j < lines.length && !lines[j].trim()) j += 1;
        if (j < lines.length && isOl(lines[j])) { i = j; continue; }
        break;
      }
      const startAttr = Number.isInteger(startNum) && startNum !== 1 ? ` start="${startNum}"` : '';
      html.push(`<ol class="col-md-ol"${startAttr}>${items.join('')}</ol>`);
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i], i)) {
      para.push(lines[i]);
      i += 1;
    }
    html.push(`<p>${joinLines(para)}</p>`);
  }
  return html.join('');
}

function normalizeCost(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {
    whose_minutes: cleanInline(raw.whose_minutes ?? raw.whoseMinutes ?? '', 60),
    first_step: cleanInline(raw.first_step ?? raw.firstStep ?? '', 120),
    whole_thing: cleanInline(raw.whole_thing ?? raw.wholeThing ?? '', 160),
    printer: cleanInline(raw.printer ?? '', 120),
    to_buy: cleanInline(raw.to_buy ?? raw.toBuy ?? '', 120),
    guessed_by: cleanInline(raw.guessed_by ?? raw.guessedBy ?? '', 64),
    note: cleanStr(raw.note ?? '', 400),
  };
  return Object.values(out).some(Boolean) ? out : null;
}

function normalizeNames(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  if (typeof raw.summary === 'string' && cleanInline(raw.summary, 60)) out.summary = cleanInline(raw.summary, 60);
  if (typeof raw.seats_words === 'string' && cleanInline(raw.seats_words, 60)) out.seats_words = cleanInline(raw.seats_words, 60);
  else if (typeof raw.seatsWords === 'string' && cleanInline(raw.seatsWords, 60)) out.seats_words = cleanInline(raw.seatsWords, 60);
  if (typeof raw.cost === 'string' && cleanInline(raw.cost, 80)) out.cost = cleanInline(raw.cost, 80);
  if (raw.from && typeof raw.from === 'object' && !Array.isArray(raw.from)) {
    const f = {};
    for (const [k, v] of Object.entries(raw.from)) {
      const ck = cleanInline(k, 40);
      const cv = cleanInline(v, 80);
      if (ck && cv) f[ck] = cv;
    }
    if (Object.keys(f).length) out.from = f;
  }
  return out;
}

function normalizeKinds(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const ck = cleanInline(k, 40);
    const cv = cleanInline(v, 80);
    if (ck && cv) out[ck] = cv;
  }
  return out;
}

function validateUpload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, message: 'collection payload must be a JSON object' };
  }
  const slug = typeof payload.slug === 'string' ? payload.slug.trim() : '';
  if (!SLUG_RE.test(slug)) return { ok: false, message: 'slug must be 1 to 48 lowercase letters, digits, - or _' };
  const label = cleanInline(payload.label, 40);
  if (!label) return { ok: false, message: 'label must be 1 to 40 characters' };
  const intro = cleanStr(payload.intro ?? '', 4000);
  if (!Array.isArray(payload.sections) || payload.sections.length === 0 || payload.sections.length > MAX_SECTIONS) {
    return { ok: false, message: `sections must be an array of 1 to ${MAX_SECTIONS} sections` };
  }
  const sections = [];
  const sectionIds = new Set();
  for (const s of payload.sections) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) return { ok: false, message: 'each section must be an object' };
    const sid = typeof s.id === 'string' ? s.id.trim() : '';
    const slabel = cleanInline(s.label, 40);
    const markMode = s.markMode === undefined ? 'full' : String(s.markMode);
    if (!SLUG_RE.test(sid) || !slabel || sectionIds.has(sid) || !MARK_MODES.has(markMode)) {
      return { ok: false, message: 'invalid section id, label, duplicate id, or markMode (full|voice)' };
    }
    sectionIds.add(sid);
    sections.push({ id: sid, label: slabel, markMode });
  }
  const rawDefault = typeof payload.defaultSection === 'string' ? payload.defaultSection.trim()
    : typeof payload.default_section === 'string' ? payload.default_section.trim() : '';
  const defaultSection = rawDefault && sectionIds.has(rawDefault) ? rawDefault : sections[0].id;
  const names = normalizeNames(payload.names);
  const kinds = normalizeKinds(payload.kinds);
  const rawRecip = Array.isArray(payload.picksRecipients) ? payload.picksRecipients
    : Array.isArray(payload.picks_recipients) ? payload.picks_recipients : [];
  const picksRecipients = [];
  for (const r of rawRecip) {
    if (picksRecipients.length >= 16) break;
    const rn = typeof r === 'string' ? r.trim() : '';
    if (SEAT_RE.test(rn) && !picksRecipients.includes(rn)) picksRecipients.push(rn);
  }
  if (!Array.isArray(payload.items) || payload.items.length > MAX_ITEMS) {
    return { ok: false, message: `items must be an array of at most ${MAX_ITEMS} items` };
  }
  const items = [];
  const seenIds = new Set();
  for (let idx = 0; idx < payload.items.length; idx += 1) {
    const raw = payload.items[idx];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, message: `item ${idx} must be an object` };
    }
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!ITEM_ID_RE.test(id)) return { ok: false, message: `item ${idx} has an invalid id` };
    if (seenIds.has(id)) return { ok: false, message: `duplicate item id: ${id}` };
    seenIds.add(id);
    const section = typeof raw.section === 'string' ? raw.section.trim() : '';
    if (!sectionIds.has(section)) return { ok: false, message: `item ${id} references unknown section "${section}"` };
    const title = cleanInline(raw.title, 200);
    if (!title) return { ok: false, message: `item ${id} requires a title` };
    const kind = cleanInline(raw.kind ?? '', 40);
    const group = cleanInline(raw.group ?? raw.group_name ?? '', 120);
    const sentence = cleanStr(raw.sentence ?? '', 2000);
    const firstStep = cleanStr(raw.firstStep ?? raw.first_step ?? '', 2000);
    const body = cleanStr(raw.body ?? '', MAX_BODY_LEN);
    const costLine = cleanStr(raw.costLine ?? raw.cost_line ?? '', 600);
    const cost = normalizeCost(raw.cost);
    const rawEntries = Array.isArray(raw.entries) ? raw.entries : Array.isArray(raw.seats) ? raw.seats : [];
    const entries = [];
    for (const e of rawEntries.slice(0, 64)) {
      if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
      const seat = typeof e.seat === 'string' ? e.seat.trim() : '';
      if (!SEAT_RE.test(seat)) continue;
      const words = cleanStr(e.words ?? '', 4000);
      const from = cleanInline(e.from ?? '', 40);
      const eStep = cleanStr(e.firstStep ?? e.first_step ?? '', 1000);
      if (!words && !eStep) continue;
      entries.push({ seat, from, words, ...(eStep ? { first_step: eStep } : {}) });
    }
    const rawSeatNames = Array.isArray(raw.seatNames) ? raw.seatNames
      : Array.isArray(raw.seat_names) ? raw.seat_names
      : entries.map((e) => e.seat);
    const seatNames = [];
    for (const sn of rawSeatNames) {
      const sClean = typeof sn === 'string' ? sn.trim() : '';
      if (SEAT_RE.test(sClean) && !seatNames.includes(sClean)) seatNames.push(sClean);
    }
    const sortOrder = Number.isInteger(raw.sortOrder) ? raw.sortOrder : Number.isInteger(raw.sort_order) ? raw.sort_order : idx;
    const item = { id, section, sortOrder, kind, group, title, sentence, firstStep, body, costLine, cost, seatNames, entries };
    item.fingerprint = itemFingerprint(item);
    items.push(item);
  }
  const digest = sha256(canonicalJson({ slug, label, intro, defaultSection, sections, names, kinds, picksRecipients, items: items.map((x) => ({ id: x.id, fingerprint: x.fingerprint })) }));
  return { ok: true, value: { slug, label, intro, defaultSection, sections, names, kinds, picksRecipients, items, sha256: digest } };
}

export function initCollectionStore(db, { tokens }) {
  db.exec(COLLECTION_SCHEMA);

  const getActiveRow = () => db.prepare('SELECT * FROM collections ORDER BY updated_at DESC LIMIT 1').get() || null;

  const parseCollectionRow = (row) => (row ? {
    slug: row.slug,
    label: row.label,
    intro: row.intro || '',
    defaultSection: row.default_section || '',
    sections: safeJson(row.sections_json, []),
    names: safeJson(row.names_json, {}),
    kinds: safeJson(row.kinds_json, {}),
    picksRecipients: safeJson(row.picks_recipients_json, []),
    lastItemId: row.last_item_id || '',
    sha256: row.sha256 || '',
    updatedAt: row.updated_at,
  } : null);

  const parseItemRow = (r) => ({
    id: r.id,
    collectionSlug: r.collection_slug,
    section: r.section,
    sortOrder: r.sort_order,
    kind: r.kind || '',
    group: r.group_name || '',
    title: r.title,
    sentence: r.sentence || '',
    firstStep: r.first_step || '',
    body: r.body || '',
    costLine: r.cost_line || '',
    cost: safeJson(r.cost_json, null),
    seatNames: safeJson(r.seat_names_json, []),
    entries: safeJson(r.entries_json, []),
    fingerprint: r.fingerprint,
    hidden: !!r.hidden,
    updatedAt: r.updated_at,
  });

  const parseMarkRow = (r) => ({
    itemId: r.item_id,
    title: r.title || '',
    readAt: r.read_at ?? null,
    readFingerprint: r.read_fingerprint ?? null,
    mark: r.mark ?? null,
    markAt: r.mark_at ?? null,
    markFingerprint: r.mark_fingerprint ?? null,
    updatedAt: r.updated_at,
  });

  /* Delivery status of a knock: told is true ONLY when every knock row in inbox has delivered != null and gave_up == null. */
  const knockState = (knockIds) => {
    if (!Array.isArray(knockIds) || knockIds.length === 0) return { state: 'restored', told: false, deliveredCount: 0, totalKnocks: 0 };
    const st = db.prepare('SELECT delivered, gave_up FROM inbox WHERE id = ?');
    let deliveredCount = 0;
    let gaveUpCount = 0;
    let foundCount = 0;
    for (const id of knockIds) {
      if (!Number.isInteger(id)) continue;
      const row = st.get(id);
      if (!row) continue;
      foundCount += 1;
      if (row.delivered != null && row.gave_up == null) deliveredCount += 1;
      else if (row.gave_up != null) gaveUpCount += 1;
    }
    if (foundCount === 0) return { state: 'restored', told: false, deliveredCount: 0, totalKnocks: 0 };
    if (deliveredCount === foundCount) return { state: 'told', told: true, deliveredCount, totalKnocks: foundCount };
    if (gaveUpCount > 0 && deliveredCount === 0) return { state: 'undelivered', told: false, deliveredCount, totalKnocks: foundCount };
    return { state: 'waiting', told: false, deliveredCount, totalKnocks: foundCount };
  };

  const parseNoteRow = (r) => {
    const recipients = safeJson(r.recipients_json, []);
    const knockIds = safeJson(r.knock_ids_json, []);
    const ks = knockState(knockIds);
    return {
      id: r.id,
      itemId: r.item_id,
      title: r.title || '',
      text: r.text,
      recipients,
      createdAt: r.created_at,
      told: ks.told,
      deliveryState: ks.state,
    };
  };

  const parsePicksRow = (r) => {
    const recipients = safeJson(r.recipients_json, []);
    const knockIds = safeJson(r.knock_ids_json, []);
    const ks = knockState(knockIds);
    return {
      id: r.id,
      collectionSlug: r.collection_slug || '',
      summary: r.summary,
      counts: safeJson(r.counts_json, {}),
      picks: safeJson(r.picks_json, []),
      recipients,
      sentAt: r.sent_at,
      told: ks.told,
      deliveryState: ks.state,
    };
  };

  const activeForemen = () => tokens.names('foreman');
  const activeSeatSet = () => new Set(tokens.names('seat'));
  const activeCrewSet = () => new Set([...tokens.names('seat'), ...tokens.names('foreman')]);

  function noteRecipientsFor(item) {
    const recips = new Set(activeForemen());
    const seats = Array.isArray(item.seatNames) ? item.seatNames : [];
    const activeSeats = activeSeatSet();
    if (seats.length === 1 && activeSeats.has(seats[0])) {
      recips.add(seats[0]);
    }
    return [...recips].sort();
  }

  function picksRecipientsFor(col) {
    const recips = new Set(activeForemen());
    const crew = activeCrewSet();
    const configured = col && Array.isArray(col.picksRecipients) ? col.picksRecipients : [];
    for (const s of configured) {
      if (crew.has(s)) recips.add(s);
    }
    return [...recips].sort();
  }

  function nav() {
    const row = getActiveRow();
    return row ? { slug: row.slug, label: row.label } : null;
  }

  function putCollection(payload, now = Date.now()) {
    const v = validateUpload(payload);
    if (!v.ok) return { ok: false, status: 400, code: 'bad_request', message: v.message };
    const data = v.value;
    const prev = getActiveRow();
    const uploadedIds = new Set(data.items.map((x) => x.id));

    db.exec('BEGIN');
    try {
      const keepLast = prev && prev.last_item_id && uploadedIds.has(prev.last_item_id) ? prev.last_item_id : '';
      // Single active collection slot: replace metadata while keeping all marks, notes, and picks untouched
      db.prepare('DELETE FROM collections WHERE slug != ?').run(data.slug);
      db.prepare(`INSERT INTO collections
        (slug, label, intro, default_section, sections_json, names_json, kinds_json, picks_recipients_json, last_item_id, sha256, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(slug) DO UPDATE SET
          label = excluded.label,
          intro = excluded.intro,
          default_section = excluded.default_section,
          sections_json = excluded.sections_json,
          names_json = excluded.names_json,
          kinds_json = excluded.kinds_json,
          picks_recipients_json = excluded.picks_recipients_json,
          last_item_id = excluded.last_item_id,
          sha256 = excluded.sha256,
          updated_at = excluded.updated_at`)
        .run(
          data.slug, data.label, data.intro, data.defaultSection,
          JSON.stringify(data.sections), JSON.stringify(data.names), JSON.stringify(data.kinds),
          JSON.stringify(data.picksRecipients), keepLast, data.sha256, now,
        );

      // Hide any existing item missing from this upload (never delete items or marks/notes)
      const existingRows = db.prepare('SELECT id FROM collection_items').all();
      const hideStmt = db.prepare('UPDATE collection_items SET hidden = 1, updated_at = ? WHERE id = ?');
      for (const r of existingRows) {
        if (!uploadedIds.has(r.id)) hideStmt.run(now, r.id);
      }

      const upsertItem = db.prepare(`INSERT INTO collection_items
        (id, collection_slug, section, sort_order, kind, group_name, title, sentence, first_step, body, cost_line, cost_json, seat_names_json, entries_json, fingerprint, hidden, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        ON CONFLICT(id) DO UPDATE SET
          collection_slug = excluded.collection_slug,
          section = excluded.section,
          sort_order = excluded.sort_order,
          kind = excluded.kind,
          group_name = excluded.group_name,
          title = excluded.title,
          sentence = excluded.sentence,
          first_step = excluded.first_step,
          body = excluded.body,
          cost_line = excluded.cost_line,
          cost_json = excluded.cost_json,
          seat_names_json = excluded.seat_names_json,
          entries_json = excluded.entries_json,
          fingerprint = excluded.fingerprint,
          hidden = 0,
          updated_at = excluded.updated_at`);
      const syncMarkTitle = db.prepare("UPDATE collection_marks SET title = ? WHERE item_id = ? AND (title IS NULL OR title = '')");
      const syncNoteTitle = db.prepare("UPDATE collection_notes SET title = ? WHERE item_id = ? AND (title IS NULL OR title = '')");

      for (const it of data.items) {
        upsertItem.run(
          it.id, data.slug, it.section, it.sortOrder, it.kind, it.group, it.title,
          it.sentence, it.firstStep, it.body, it.costLine, JSON.stringify(it.cost),
          JSON.stringify(it.seatNames), JSON.stringify(it.entries), it.fingerprint, now,
        );
        syncMarkTitle.run(it.title, it.id);
        syncNoteTitle.run(it.title, it.id);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    const hiddenCount = db.prepare('SELECT COUNT(*) c FROM collection_items WHERE hidden = 1').get().c;
    return {
      ok: true,
      slug: data.slug,
      label: data.label,
      sections: data.sections.length,
      itemCount: data.items.length,
      hiddenCount,
      sha256: data.sha256,
    };
  }

  /* Pure read: GET mutates nothing. */
  function getView() {
    const col = parseCollectionRow(getActiveRow());
    const marksRows = db.prepare('SELECT * FROM collection_marks ORDER BY item_id').all().map(parseMarkRow);
    const marksById = Object.fromEntries(marksRows.map((m) => [m.itemId, m]));
    const notesRows = db.prepare('SELECT * FROM collection_notes ORDER BY created_at, id').all().map(parseNoteRow);
    const notesByItem = {};
    for (const n of notesRows) {
      if (!notesByItem[n.itemId]) notesByItem[n.itemId] = [];
      notesByItem[n.itemId].push(n);
    }
    const picksRows = db.prepare('SELECT * FROM collection_picks_sent ORDER BY sent_at DESC, id DESC').all().map(parsePicksRow);
    if (!col) {
      return {
        ok: true,
        hasCollection: false,
        collection: null,
        items: [],
        hiddenItems: [],
        marks: marksById,
        notes: notesByItem,
        picksSent: picksRows,
        picksRecipients: [],
        stats: { total: 0, read: 0, love: 0, maybe: 0, not_for_us: 0, noted: 0 },
      };
    }
    const allItems = db.prepare('SELECT * FROM collection_items WHERE collection_slug = ? ORDER BY sort_order, id').all(col.slug).map(parseItemRow);
    const visible = [];
    const hiddenItems = [];
    const stats = { total: 0, read: 0, love: 0, maybe: 0, not_for_us: 0, noted: 0 };
    const sectionMode = new Map(col.sections.map((s) => [s.id, s.markMode || 'full']));

    const seenItemIds = new Set();
    for (const it of allItems) {
      seenItemIds.add(it.id);
      const m = marksById[it.id] || null;
      const itemNotes = notesByItem[it.id] || [];
      const changedSinceRead = Boolean(m && m.readAt && m.readFingerprint && m.readFingerprint !== it.fingerprint);
      const changedSinceMark = Boolean(m && m.mark && m.markFingerprint && m.markFingerprint !== it.fingerprint);
      const enriched = {
        ...it,
        markMode: sectionMode.get(it.section) || 'full',
        noteRecipients: noteRecipientsFor(it),
        changedSinceRead,
        changedSinceMark,
        changed: changedSinceRead || changedSinceMark,
        bodyHtml: it.body ? renderSafeMarkdown(it.body) : '',
        entriesHtml: it.entries.map((e) => ({
          ...e,
          wordsHtml: e.words ? renderSafeMarkdown(e.words) : '',
          firstStepHtml: e.first_step ? renderSafeMarkdown(e.first_step) : '',
        })),
      };
      if (!it.hidden) {
        visible.push(enriched);
        stats.total += 1;
        if (m && m.readAt) stats.read += 1;
        if (m && m.mark && Object.hasOwn(stats, m.mark)) stats[m.mark] += 1;
        if (itemNotes.length > 0) stats.noted += 1;
      } else if (m || itemNotes.length > 0) {
        hiddenItems.push(enriched);
      }
    }
    // Include any backed-up marks or notes whose item is absent from collection_items
    const orphanIds = new Set([...Object.keys(marksById), ...Object.keys(notesByItem)]);
    for (const oid of [...orphanIds].sort()) {
      if (seenItemIds.has(oid)) continue;
      const m = marksById[oid] || null;
      const itemNotes = notesByItem[oid] || [];
      if (!m && !itemNotes.length) continue;
      hiddenItems.push({
        id: oid,
        collectionSlug: col.slug,
        section: '',
        sortOrder: 999999,
        kind: '',
        group: '',
        title: (m && m.title) || (itemNotes[0] && itemNotes[0].title) || oid,
        sentence: '',
        firstStep: '',
        body: '',
        costLine: '',
        cost: null,
        seatNames: [],
        entries: [],
        fingerprint: '',
        hidden: true,
        updatedAt: (m && m.updatedAt) || (itemNotes[0] && itemNotes[0].createdAt) || 0,
        markMode: 'full',
        noteRecipients: activeForemen().sort(),
        changedSinceRead: false,
        changedSinceMark: false,
        changed: false,
        bodyHtml: '',
        entriesHtml: [],
      });
    }

    return {
      ok: true,
      hasCollection: true,
      collection: col,
      items: visible,
      hiddenItems,
      marks: marksById,
      notes: notesByItem,
      picksSent: picksRows,
      picksRecipients: picksRecipientsFor(col),
      stats,
    };
  }

  function setMark(input, now = Date.now()) {
    const col = parseCollectionRow(getActiveRow());
    if (!col) return { ok: false, status: 404, code: 'no_collection', message: 'no reading collection is loaded' };
    const itemId = typeof input.itemId === 'string' ? input.itemId.trim() : '';
    if (!ITEM_ID_RE.test(itemId)) return { ok: false, status: 400, code: 'bad_request', message: 'invalid itemId' };
    const row = db.prepare('SELECT * FROM collection_items WHERE id = ?').get(itemId);
    if (!row) return { ok: false, status: 404, code: 'not_found', message: 'no such item' };
    const item = parseItemRow(row);
    const sec = col.sections.find((s) => s.id === item.section);
    const markMode = sec ? (sec.markMode || 'full') : 'full';

    const hasMark = Object.hasOwn(input, 'mark');
    const hasRead = Object.hasOwn(input, 'read');
    if (!hasMark && !hasRead) return { ok: false, status: 400, code: 'bad_request', message: 'provide mark and/or read' };
    if (hasMark && input.mark !== null && !MARKS.has(input.mark)) {
      return { ok: false, status: 400, code: 'bad_request', message: 'mark must be love, maybe, not_for_us, or null' };
    }
    if (hasMark && input.mark === 'not_for_us' && markMode === 'voice') {
      return { ok: false, status: 400, code: 'bad_request', message: 'this section uses Read or Love it only' };
    }
    if (hasRead && typeof input.read !== 'boolean') {
      return { ok: false, status: 400, code: 'bad_request', message: 'read must be true or false' };
    }

    const renderedFp = typeof input.fingerprint === 'string' && SHA_RE.test(input.fingerprint) ? input.fingerprint : item.fingerprint;
    const prev = db.prepare('SELECT * FROM collection_marks WHERE item_id = ?').get(itemId);

    let readAt = prev ? prev.read_at : null;
    let readFp = prev ? prev.read_fingerprint : null;
    let mark = prev ? prev.mark : null;
    let markAt = prev ? prev.mark_at : null;
    let markFp = prev ? prev.mark_fingerprint : null;

    if (hasMark) {
      if (input.mark === null) {
        mark = null;
        markAt = null;
        markFp = null;
      } else {
        mark = input.mark;
        markAt = now;
        markFp = renderedFp;
        if (!readAt) {
          readAt = now;
          readFp = renderedFp;
        }
      }
    }
    if (hasRead) {
      if (input.read) {
        readAt = now;
        readFp = renderedFp;
      } else {
        readAt = null;
        readFp = null;
      }
    }

    db.exec('BEGIN');
    try {
      db.prepare(`INSERT INTO collection_marks
        (item_id, title, read_at, read_fingerprint, mark, mark_at, mark_fingerprint, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(item_id) DO UPDATE SET
          title = excluded.title,
          read_at = excluded.read_at,
          read_fingerprint = excluded.read_fingerprint,
          mark = excluded.mark,
          mark_at = excluded.mark_at,
          mark_fingerprint = excluded.mark_fingerprint,
          updated_at = excluded.updated_at`)
        .run(itemId, item.title, readAt, readFp, mark, markAt, markFp, now);
      db.prepare('UPDATE collections SET last_item_id = ? WHERE slug = ?').run(itemId, col.slug);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    const saved = parseMarkRow(db.prepare('SELECT * FROM collection_marks WHERE item_id = ?').get(itemId));
    return {
      ok: true,
      mark: saved,
      changedSinceRead: Boolean(saved.readAt && saved.readFingerprint && saved.readFingerprint !== item.fingerprint),
      changedSinceMark: Boolean(saved.mark && saved.markFingerprint && saved.markFingerprint !== item.fingerprint),
    };
  }

  function addNote(input, actorName, now = Date.now()) {
    const col = parseCollectionRow(getActiveRow());
    if (!col) return { ok: false, status: 404, code: 'no_collection', message: 'no reading collection is loaded' };
    const itemId = typeof input.itemId === 'string' ? input.itemId.trim() : '';
    if (!ITEM_ID_RE.test(itemId)) return { ok: false, status: 400, code: 'bad_request', message: 'invalid itemId' };
    const row = db.prepare('SELECT * FROM collection_items WHERE id = ?').get(itemId);
    if (!row) return { ok: false, status: 404, code: 'not_found', message: 'no such item' };
    const item = parseItemRow(row);
    const text = cleanStr(input.text ?? '', MAX_NOTE_LEN);
    if (!text) return { ok: false, status: 400, code: 'bad_request', message: 'write a note first' };
    let noteId = '';
    if (input.noteId !== undefined && input.noteId !== null && input.noteId !== '') {
      if (typeof input.noteId !== 'string' || !NOTE_ID_RE.test(input.noteId.trim())) {
        return { ok: false, status: 400, code: 'bad_request', message: 'invalid noteId' };
      }
      noteId = input.noteId.trim();
    } else {
      noteId = 'cn_' + randomUUID();
    }

    const recipients = noteRecipientsFor(item);
    const owner = cleanInline(actorName || 'The owner', 64) || 'The owner';
    // Content-free knock: zero words from the note and zero item titles ever enter store.inbox
    const knockText = `${owner} left a note for you in the reading collection`;

    db.exec('BEGIN');
    try {
      const existing = db.prepare('SELECT * FROM collection_notes WHERE id = ?').get(noteId);
      if (existing) {
        if (existing.item_id === itemId && existing.text === text) {
          db.exec('COMMIT');
          return { ok: true, deduped: true, note: parseNoteRow(existing) };
        }
        db.exec('ROLLBACK');
        return { ok: false, status: 409, code: 'note_id_conflict', message: 'that note id was already saved with different item or text' };
      }
      const knockIds = [];
      const pushKnock = db.prepare('INSERT INTO inbox (seat, ticket, kind, text, at) VALUES (?, NULL, ?, ?, ?)');
      for (const seat of recipients) {
        const res = pushKnock.run(seat, 'collection_note', knockText, now);
        knockIds.push(Number(res.lastInsertRowid));
      }
      db.prepare(`INSERT INTO collection_notes (id, item_id, title, text, recipients_json, knock_ids_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(noteId, itemId, item.title, text, JSON.stringify(recipients), JSON.stringify(knockIds), now);
      db.prepare('UPDATE collections SET last_item_id = ? WHERE slug = ?').run(itemId, col.slug);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    const saved = parseNoteRow(db.prepare('SELECT * FROM collection_notes WHERE id = ?').get(noteId));
    return { ok: true, deduped: false, note: saved };
  }

  const picksSig = (list) => (Array.isArray(list) ? list : [])
    .map((p) => `${String(p.itemId || '')}:${String(p.mark || '')}`)
    .sort()
    .join('|');

  function sendPicks(input, actorName, now = Date.now()) {
    const col = parseCollectionRow(getActiveRow());
    if (!col) return { ok: false, status: 404, code: 'no_collection', message: 'no reading collection is loaded' };
    let sendId = '';
    if (input && input.sendId !== undefined && input.sendId !== null && input.sendId !== '') {
      if (typeof input.sendId !== 'string' || !NOTE_ID_RE.test(input.sendId.trim())) {
        return { ok: false, status: 400, code: 'bad_request', message: 'invalid sendId' };
      }
      sendId = input.sendId.trim();
    } else {
      sendId = 'cp_' + randomUUID();
    }
    let shownSig = null;
    if (input && input.shown !== undefined) {
      if (!Array.isArray(input.shown)) {
        return { ok: false, status: 400, code: 'bad_request', message: 'shown must be an array of { itemId, mark }' };
      }
      for (const s of input.shown) {
        if (!s || typeof s !== 'object' || typeof s.itemId !== 'string' || !ITEM_ID_RE.test(s.itemId) || !MARKS.has(s.mark)) {
          return { ok: false, status: 400, code: 'bad_request', message: 'each shown pick must have a valid itemId and mark' };
        }
      }
      shownSig = picksSig(input.shown);
    }

    const items = db.prepare('SELECT id, section, title, hidden FROM collection_items WHERE collection_slug = ? ORDER BY sort_order, id').all(col.slug);
    const marksRows = db.prepare('SELECT * FROM collection_marks ORDER BY item_id').all();
    const marksMap = new Map(marksRows.map((m) => [m.item_id, m]));
    const picks = [];
    const counts = { total: 0, read: 0, love: 0, maybe: 0, not_for_us: 0 };
    const seen = new Set();
    for (const it of items) {
      const m = marksMap.get(it.id);
      if (!it.hidden) {
        counts.total += 1;
        if (m && m.read_at) counts.read += 1;
      }
      if (m && m.mark && MARKS.has(m.mark)) {
        if (!it.hidden) counts[m.mark] += 1;
        picks.push({ itemId: it.id, section: it.section, title: it.title, mark: m.mark, removed: !!it.hidden, markedAt: m.mark_at ?? m.updated_at });
        seen.add(it.id);
      }
    }
    // Include any marked item whose text isn't currently uploaded
    for (const m of marksRows) {
      if (seen.has(m.item_id) || !m.mark || !MARKS.has(m.mark)) continue;
      picks.push({ itemId: m.item_id, section: '', title: m.title || m.item_id, mark: m.mark, removed: true, markedAt: m.mark_at ?? m.updated_at });
    }

    const recipients = picksRecipientsFor(col);
    const summary = `${counts.love} love it, ${counts.maybe} maybe, ${counts.not_for_us} not for us (${counts.read} of ${counts.total} read)`;
    const owner = cleanInline(actorName || 'The owner', 64) || 'The owner';
    // Content-free knock: zero item titles and zero words ever enter store.inbox
    const knockText = `${owner} sent the picks`;
    const liveSig = picksSig(picks);

    db.exec('BEGIN');
    try {
      const existing = db.prepare('SELECT * FROM collection_picks_sent WHERE id = ?').get(sendId);
      if (existing) {
        const existingSig = picksSig(safeJson(existing.picks_json, []));
        if (shownSig !== null && existingSig !== shownSig) {
          db.exec('ROLLBACK');
          return { ok: false, status: 409, code: 'picks_changed', message: 'Your picks changed, look again.' };
        }
        db.exec('COMMIT');
        return { ok: true, deduped: true, sent: parsePicksRow(existing) };
      }
      if (shownSig !== null && shownSig !== liveSig) {
        db.exec('ROLLBACK');
        return { ok: false, status: 409, code: 'picks_changed', message: 'Your picks changed, look again.' };
      }
      const knockIds = [];
      const pushKnock = db.prepare('INSERT INTO inbox (seat, ticket, kind, text, at) VALUES (?, NULL, ?, ?, ?)');
      for (const seat of recipients) {
        const res = pushKnock.run(seat, 'collection_picks', knockText, now);
        knockIds.push(Number(res.lastInsertRowid));
      }
      db.prepare(`INSERT INTO collection_picks_sent
        (id, collection_slug, summary, counts_json, picks_json, recipients_json, knock_ids_json, sent_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(sendId, col.slug, summary, JSON.stringify(counts), JSON.stringify(picks), JSON.stringify(recipients), JSON.stringify(knockIds), now);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    const saved = parsePicksRow(db.prepare('SELECT * FROM collection_picks_sent WHERE id = ?').get(sendId));
    return { ok: true, deduped: false, sent: saved };
  }

  /* Single token-read exception (GET /api/collection/notes):
   * - seat: ONLY notes addressed to that seat (no total count hinting others exist), plus sent picks
   *   ONLY when addressed to that seat. Never unsent taps.
   * - foreman: all sent notes and all sent picks. Never unsent taps. */
  function notesForActor(actor) {
    const allNotes = db.prepare('SELECT id, item_id, title, text, recipients_json, created_at FROM collection_notes ORDER BY created_at, id').all()
      .map((r) => ({
        id: r.id,
        itemId: r.item_id,
        title: r.title || '',
        text: r.text,
        recipients: safeJson(r.recipients_json, []),
        createdAt: r.created_at,
      }));
    const allPicks = db.prepare('SELECT id, collection_slug, summary, counts_json, picks_json, recipients_json, sent_at FROM collection_picks_sent ORDER BY sent_at DESC, id DESC').all()
      .map((r) => ({
        id: r.id,
        collectionSlug: r.collection_slug || '',
        summary: r.summary,
        counts: safeJson(r.counts_json, {}),
        picks: safeJson(r.picks_json, []),
        recipients: safeJson(r.recipients_json, []),
        sentAt: r.sent_at,
      }));
    if (actor.role === 'foreman') {
      return { ok: true, notes: allNotes, picks: allPicks };
    }
    const seatName = actor.name;
    const ownNotes = allNotes
      .filter((n) => n.recipients.includes(seatName))
      .map(({ recipients: _r, ...rest }) => rest);
    const ownPicks = allPicks
      .filter((p) => p.recipients.includes(seatName))
      .map(({ recipients: _r, ...rest }) => rest);
    return { ok: true, notes: ownNotes, picks: ownPicks };
  }

  function dumpBackup() {
    const marks = db.prepare('SELECT item_id, title, read_at, read_fingerprint, mark, mark_at, mark_fingerprint, updated_at FROM collection_marks ORDER BY item_id').all()
      .map((r) => ({
        item_id: r.item_id,
        title: r.title || '',
        read_at: r.read_at ?? null,
        read_fingerprint: r.read_fingerprint ?? null,
        mark: r.mark ?? null,
        mark_at: r.mark_at ?? null,
        mark_fingerprint: r.mark_fingerprint ?? null,
        updated_at: r.updated_at,
      }));
    const notes = db.prepare('SELECT id, item_id, title, text, recipients_json, created_at FROM collection_notes ORDER BY created_at, id').all()
      .map((r) => ({
        id: r.id,
        item_id: r.item_id,
        title: r.title || '',
        text: r.text,
        recipients: safeJson(r.recipients_json, []),
        created_at: r.created_at,
      }));
    const picks = db.prepare('SELECT id, collection_slug, summary, counts_json, picks_json, recipients_json, sent_at FROM collection_picks_sent ORDER BY sent_at, id').all()
      .map((r) => ({
        id: r.id,
        collection_slug: r.collection_slug || '',
        summary: r.summary,
        counts: safeJson(r.counts_json, {}),
        picks: safeJson(r.picks_json, []),
        recipients: safeJson(r.recipients_json, []),
        sent_at: r.sent_at,
      }));
    return { marks, notes, picks };
  }

  /* Called inside store.restoreAll's transaction: restores marks, notes, and sent picks, never knocking inbox. */
  function loadBackup({ marks = [], notes = [], picks = [] } = {}) {
    const insMark = db.prepare(`INSERT OR REPLACE INTO collection_marks
      (item_id, title, read_at, read_fingerprint, mark, mark_at, mark_fingerprint, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const m of marks) {
      if (!m || typeof m.item_id !== 'string' || !ITEM_ID_RE.test(m.item_id) || !Number.isFinite(m.updated_at)) {
        throw new Error('the backup holds an invalid collection_mark line');
      }
      if (m.mark !== null && m.mark !== undefined && !MARKS.has(m.mark)) {
        throw new Error('the backup holds an invalid collection mark value');
      }
      insMark.run(
        m.item_id,
        typeof m.title === 'string' ? m.title.slice(0, 200) : '',
        Number.isFinite(m.read_at) ? m.read_at : null,
        typeof m.read_fingerprint === 'string' && SHA_RE.test(m.read_fingerprint) ? m.read_fingerprint : null,
        m.mark ?? null,
        Number.isFinite(m.mark_at) ? m.mark_at : null,
        typeof m.mark_fingerprint === 'string' && SHA_RE.test(m.mark_fingerprint) ? m.mark_fingerprint : null,
        m.updated_at,
      );
    }
    const insNote = db.prepare(`INSERT OR REPLACE INTO collection_notes
      (id, item_id, title, text, recipients_json, knock_ids_json, created_at)
      VALUES (?, ?, ?, ?, ?, '[]', ?)`);
    for (const n of notes) {
      if (!n || typeof n.id !== 'string' || !NOTE_ID_RE.test(n.id) || typeof n.item_id !== 'string' || !ITEM_ID_RE.test(n.item_id)
        || typeof n.text !== 'string' || !Number.isFinite(n.created_at)) {
        throw new Error('the backup holds an invalid collection_note line');
      }
      const recips = Array.isArray(n.recipients) ? n.recipients.filter((s) => typeof s === 'string' && SEAT_RE.test(s)) : [];
      insNote.run(n.id, n.item_id, typeof n.title === 'string' ? n.title.slice(0, 200) : '', n.text.slice(0, MAX_NOTE_LEN), JSON.stringify(recips), n.created_at);
    }
    const insPick = db.prepare(`INSERT OR REPLACE INTO collection_picks_sent
      (id, collection_slug, summary, counts_json, picks_json, recipients_json, knock_ids_json, sent_at)
      VALUES (?, ?, ?, ?, ?, ?, '[]', ?)`);
    for (const p of picks) {
      if (!p || typeof p.id !== 'string' || !NOTE_ID_RE.test(p.id) || typeof p.summary !== 'string' || !Number.isFinite(p.sent_at)) {
        throw new Error('the backup holds an invalid collection_picks line');
      }
      const recips = Array.isArray(p.recipients) ? p.recipients.filter((s) => typeof s === 'string' && SEAT_RE.test(s)) : [];
      const list = Array.isArray(p.picks) ? p.picks : [];
      const counts = p.counts && typeof p.counts === 'object' && !Array.isArray(p.counts) ? p.counts : {};
      insPick.run(p.id, typeof p.collection_slug === 'string' ? p.collection_slug.slice(0, 48) : '', p.summary.slice(0, 400), JSON.stringify(counts), JSON.stringify(list), JSON.stringify(recips), p.sent_at);
    }
  }

  return { nav, putCollection, getView, setMark, addNote, sendPicks, notesForActor, dumpBackup, loadBackup };
}

/* Single HTTP dispatcher for all /collection* and /api/collection* routes.
 * Returns true if the path belonged to the collection module (and was answered), false otherwise. */
export function handleCollectionRequest({ req, res, path, url, actor, via, stationState, body, app, theme, views, send, now, isHumanTransportAllowed, sameBoardRetry, doorFor, isSafeLocalPage, stripRetryParam, callEnabled = false, navLinks = [] }) {
  const isCollectionPage = path === '/collection' || path === '/collection/' || path === '/collection.css' || path === '/collection.js';
  const isCollectionApi = path === '/api/collection' || path.startsWith('/api/collection/');
  if (!isCollectionPage && !isCollectionApi) return false;

  const ownScreen = Boolean(via === 'cookie' && actor && actor.role === 'human' && !stationState.isStation && !stationState.locked);

  // 1. Upload: foreman token ONLY (never human cookie, never seat token, never station/house/unauth)
  if (path === '/api/collection' && req.method === 'PUT') {
    if (!actor) { send(res, 401, { ok: false, code: 'no_auth', message: 'send a foreman token as a Bearer token' }); return true; }
    if (via !== 'token' || actor.role !== 'foreman') {
      send(res, 403, { ok: false, code: 'role', message: 'only a foreman token may upload a reading collection' });
      return true;
    }
    const r = app.store.collection.putCollection(body, now());
    send(res, r.ok ? 200 : (r.status || 400), r);
    return true;
  }

  // 2. Explicit list-of-one token-read exception: GET /api/collection/notes (seat or foreman token ONLY)
  if (TOKEN_READ_PATHS.has(path)) {
    if (req.method !== 'GET') {
      send(res, 405, { ok: false, code: 'get_only', message: 'GET only' }, { Allow: 'GET' });
      return true;
    }
    if (!actor) { send(res, 401, { ok: false, code: 'no_auth', message: 'send a seat or foreman token as a Bearer token' }); return true; }
    if (via !== 'token' || (actor.role !== 'seat' && actor.role !== 'foreman')) {
      send(res, 403, { ok: false, code: 'role', message: 'only a seat or foreman token may read collection notes' });
      return true;
    }
    send(res, 200, app.store.collection.notesForActor(actor), { 'Cache-Control': 'private, no-store' });
    return true;
  }

  // 3. Every other collection path (page, assets, API) uses ONE own-screen guard, identical whether a collection exists or not
  if (isCollectionPage) {
    if (req.method !== 'GET') { send(res, 405, { ok: false, code: 'get_only', message: 'GET only' }, { Allow: 'GET' }); return true; }
    if (!isHumanTransportAllowed(req)) { send(res, 403, views.meshOnly('')); return true; }
    if (!actor) {
      if (path === '/collection.css' || path === '/collection.js') {
        send(res, 401, { ok: false, code: 'no_auth', message: 'sign in on your own screen first' });
        return true;
      }
      const retry = via === null ? sameBoardRetry(req.url, url) : '';
      const hasPasskeys = app.store.passkeys.countActive() > 0;
      const nextPath = isSafeLocalPage(req.url, url) ? (stripRetryParam(req.url, url) || (url.pathname + url.search)) : '/collection';
      send(res, 401, views.signedOut('', { retry, passkeyDoor: doorFor(req), hasPasskeys, nextPath, broadcastSignedOut: true }));
      return true;
    }
    if (!ownScreen) {
      if (path === '/collection.css' || path === '/collection.js') {
        send(res, 403, { ok: false, code: 'own_screen', message: 'Do this on your own screen.' });
        return true;
      }
      send(res, 403, views.signedOut('Do this on your own screen.'));
      return true;
    }
    if (path === '/collection.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      res.end(COLLECTION_CSS);
      return true;
    }
    if (path === '/collection.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      res.end(COLLECTION_JS);
      return true;
    }
    const clean = stripRetryParam(req.url, url);
    if (clean) { send(res, 303, '', { Location: clean }); return true; }
    const colNav = app.store.collection.nav();
    views.setCallEnabled(callEnabled);
    views.setNavLinks(navLinks);
    views.setCollectionNav(colNav);
    const title = colNav ? `${colNav.label} · muster` : 'Reading collection · muster';
    const head = (theme.hasStyle() ? '<link rel="stylesheet" href="/theme/style.css">' : '')
      + '<link rel="stylesheet" href="/collection.css">'
      + '<script src="/collection.js" defer></script>';
    const pageBody = `<div id="col-root" class="col-app" data-own-screen-guard="1" data-has-collection="${colNav ? '1' : '0'}"><div class="col-loading">Loading reading collection...</div></div>`;
    send(res, 200, views.collectionLayout(title, pageBody, { ...actor, ownScreen: true }, { wide: true, head }), {
      'Content-Security-Policy': COLLECTION_CSP,
      'Cache-Control': 'private, no-store',
    });
    return true;
  }

  // Remaining /api/collection* endpoints: ownScreen human cookie ONLY
  if (!actor) { send(res, 401, { ok: false, code: 'no_auth', message: 'sign in on your own screen first' }); return true; }
  if (!ownScreen) { send(res, 403, { ok: false, code: 'own_screen', message: 'Do this on your own screen.' }); return true; }

  if (path === '/api/collection' && req.method === 'GET') {
    send(res, 200, app.store.collection.getView(), { 'Cache-Control': 'private, no-store' });
    return true;
  }
  if (path === '/api/collection/mark' && req.method === 'POST') {
    const r = app.store.collection.setMark(body, now());
    send(res, r.ok ? 200 : (r.status || 400), r);
    return true;
  }
  if (path === '/api/collection/note' && req.method === 'POST') {
    const r = app.store.collection.addNote(body, actor.name, now());
    send(res, r.ok ? 200 : (r.status || 400), r);
    return true;
  }
  if (path === '/api/collection/send-picks' && req.method === 'POST') {
    const r = app.store.collection.sendPicks(body, actor.name, now());
    send(res, r.ok ? 200 : (r.status || 400), r);
    return true;
  }
  send(res, 404, { ok: false, code: 'not_found', message: 'no such collection endpoint' });
  return true;
}

export const COLLECTION_CSS = `
:root {
  --col-bg: #07111f;
  --col-surface: #0e1b30;
  --col-card: #13233b;
  --col-card-alt: #101e34;
  --col-dock: #0b1526;
  --col-ink: #edf2f7;
  --col-muted: #a9bdd4;
  --col-line: rgba(169, 189, 212, 0.22);
  --col-gold: #e2b857;
  --col-gold-soft: rgba(226, 184, 87, 0.16);
  --col-gold-ink: #07111f;
  --col-teal: #4ecdc4;
  --col-teal-soft: rgba(78, 205, 196, 0.15);
  --col-amber: #f3c16c;
  --col-amber-bg: rgba(243, 193, 108, 0.16);
  --col-bad: #f29494;
  --col-bad-bg: rgba(242, 148, 148, 0.16);
  --col-ok: #7be0a7;
  --col-ok-bg: rgba(123, 224, 167, 0.14);
}
html {
  scroll-padding-bottom: 160px;
}
body {
  background: var(--col-bg) !important;
  color: var(--col-ink) !important;
  padding-bottom: 168px !important;
}
body header.top {
  padding: 6px 0 4px !important;
}
body header.top .name {
  color: var(--col-gold) !important;
  font-size: 18px !important;
  min-height: 44px !important;
}
body header.top nav {
  border-bottom-color: var(--col-line) !important;
  flex-wrap: nowrap !important;
  overflow-x: auto !important;
  gap: 0 14px !important;
  scrollbar-width: none;
}
body header.top nav::-webkit-scrollbar { display: none; }
body header.top nav a {
  color: var(--col-muted) !important;
  white-space: nowrap !important;
  flex: 0 0 auto !important;
}
body header.top nav a.on {
  color: var(--col-ink) !important;
  border-color: var(--col-gold) !important;
}
body main.wide {
  padding-top: 8px !important;
  gap: 12px !important;
}
.col-app {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.col-loading, .col-empty {
  background: var(--col-surface);
  border: 1px solid var(--col-line);
  border-radius: 14px;
  padding: 24px;
  color: var(--col-ink);
}
.col-empty h1 {
  font-size: 22px;
  margin: 0 0 8px;
}
.col-empty p {
  color: var(--col-muted);
  line-height: 1.6;
}
.col-top {
  background: var(--col-surface);
  border: 1px solid var(--col-line);
  border-radius: 12px;
  padding: 6px 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.col-top-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: nowrap;
}
.col-sections {
  display: flex;
  gap: 6px;
  flex: 1 1 auto;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}
.col-sections::-webkit-scrollbar { display: none; }
.col-sec-btn {
  min-height: 44px;
  padding: 6px 9px;
  border-radius: 999px;
  border: 1px solid var(--col-line);
  background: transparent;
  color: var(--col-muted);
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
  flex: 0 0 auto;
  text-align: center;
}
.col-sec-btn.on {
  background: var(--col-gold);
  border-color: var(--col-gold);
  color: var(--col-gold-ink);
}
.col-prog {
  display: none;
  font-size: 12px;
  font-weight: 600;
  color: var(--col-gold);
  white-space: nowrap;
  flex: 0 0 auto;
}
.col-prog.unknown {
  color: var(--col-amber);
}
@media (min-width: 640px) {
  .col-prog { display: inline; }
}
.col-filter-toggle {
  min-height: 44px;
  padding: 6px 9px;
  border-radius: 10px;
  border: 1px solid var(--col-line);
  background: var(--col-card);
  color: var(--col-ink);
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
  flex: 0 0 auto;
  text-align: center;
}
.col-filter-toggle.active {
  border-color: var(--col-gold);
  color: var(--col-gold);
}
.col-drawer {
  border-top: 1px solid var(--col-line);
  padding-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.col-pill-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.col-pill-btn {
  min-height: 44px;
  padding: 6px 12px;
  border-radius: 999px;
  border: 1px solid var(--col-line);
  background: var(--col-card-alt);
  color: var(--col-muted);
  font-size: 13px;
  font-weight: 600;
  text-align: center;
}
.col-pill-btn.on {
  border-color: var(--col-teal);
  background: var(--col-teal-soft);
  color: var(--col-ink);
}
.col-drawer-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  justify-content: space-between;
}
.col-sort {
  width: auto;
  min-width: 11rem;
  min-height: 44px;
  background: var(--col-card-alt);
  color: var(--col-ink);
  border: 1px solid var(--col-line);
  border-radius: 8px;
  padding: 6px 10px;
  font-size: 14px;
}
.col-send-btn {
  min-height: 44px;
  padding: 8px 14px;
  border-radius: 10px;
  border: 1px solid var(--col-gold);
  background: var(--col-gold-soft);
  color: var(--col-gold);
  font-size: 14px;
  font-weight: 700;
  text-align: center;
}
.col-send-btn:hover {
  background: var(--col-gold);
  color: var(--col-gold-ink);
}
.col-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}
.col-main-col {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.col-sidebar {
  display: none;
}
.col-card {
  background: var(--col-card);
  border: 1px solid var(--col-line);
  border-radius: 14px;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-width: 68ch;
  width: 100%;
}
.col-card-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.col-badge {
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.03em;
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid var(--col-line);
  color: var(--col-muted);
  background: var(--col-surface);
}
.col-badge.kind {
  border-color: rgba(78, 205, 196, 0.45);
  color: var(--col-teal);
  background: var(--col-teal-soft);
}
.col-badge.group {
  border-color: rgba(226, 184, 87, 0.4);
  color: var(--col-gold);
  background: var(--col-gold-soft);
}
.col-badge.changed {
  border-color: rgba(243, 193, 108, 0.55);
  color: var(--col-amber);
  background: var(--col-amber-bg);
}
.col-read-toggle {
  margin-left: auto;
  min-height: 44px;
  padding: 4px 12px;
  border-radius: 999px;
  border: 1px solid var(--col-line);
  background: transparent;
  color: var(--col-muted);
  font-size: 13px;
  font-weight: 600;
  text-align: center;
}
.col-read-toggle.on {
  border-color: rgba(123, 224, 167, 0.5);
  background: var(--col-ok-bg);
  color: var(--col-ok);
}
.col-title {
  font-size: 20px;
  line-height: 1.22;
  font-weight: 700;
  margin: 0;
  color: var(--col-ink);
  overflow-wrap: anywhere;
}
.col-sec-label {
  font-size: 12px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--col-gold);
  margin: 0 0 4px;
}
.col-summary {
  background: var(--col-surface);
  border-left: 3px solid var(--col-gold);
  border-radius: 8px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.col-summary p {
  margin: 0;
  line-height: 1.6;
  color: var(--col-ink);
}
.col-step {
  font-size: 14px;
  color: var(--col-muted);
  line-height: 1.55;
}
.col-step strong {
  color: var(--col-ink);
}
.col-cost {
  background: var(--col-surface);
  border: 1px solid rgba(226, 184, 87, 0.35);
  border-radius: 10px;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.col-cost-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  font-size: 14px;
  color: var(--col-ink);
}
.col-cost-meta {
  font-size: 13px;
  color: var(--col-muted);
}
.col-cost-note {
  font-size: 13px;
  color: var(--col-amber);
  line-height: 1.5;
}
.col-faces {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.col-face-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px 4px 4px;
  border-radius: 999px;
  background: var(--col-surface);
  border: 1px solid var(--col-line);
  font-size: 13px;
  color: var(--col-ink);
}
@media (max-width: 639px) {
  .col-faces.compact-phone {
    flex-wrap: nowrap;
    overflow-x: auto;
    gap: 6px;
    scrollbar-width: none;
  }
  .col-faces.compact-phone::-webkit-scrollbar { display: none; }
  .col-faces.compact-phone .col-face-chip {
    padding: 2px;
    border: 0;
    background: transparent;
    flex: none;
  }
  .col-faces.compact-phone .col-face-name {
    display: none;
  }
}
.col-phone-picks-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  border-top: 1px solid var(--col-line);
  padding-top: 6px;
}
.col-phone-picks-bar .col-honest {
  font-size: 13px;
}
@media (min-width: 960px) {
  .col-phone-picks-bar { display: none; }
}
.col-last-send {
  background: var(--col-surface);
  border: 1px solid var(--col-line);
  border-radius: 14px;
  padding: 14px 16px;
  max-width: 68ch;
  width: 100%;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.col-auth a.col-btn-primary {
  margin-top: 12px;
  text-decoration: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.col-avatar {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  overflow: hidden;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: #1b3152;
  border: 1px solid rgba(226, 184, 87, 0.45);
  color: var(--col-gold);
  font-size: 11px;
  font-weight: 700;
  flex: none;
  position: relative;
}
.col-avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.col-entries {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.col-entry {
  background: var(--col-surface);
  border: 1px solid var(--col-line);
  border-left: 3px solid var(--col-teal);
  border-radius: 10px;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.col-entry-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.col-entry-seat {
  font-weight: 700;
  font-size: 14px;
  color: var(--col-ink);
}
.col-entry-from {
  font-size: 12px;
  color: var(--col-muted);
}
.col-prose {
  font-size: 16px;
  line-height: 1.62;
  color: var(--col-ink);
  overflow-wrap: anywhere;
}
.col-prose p { margin: 0 0 10px; }
.col-prose p:last-child { margin-bottom: 0; }
.col-prose ul, .col-prose ol { margin: 0 0 10px; padding-left: 22px; }
.col-prose li { margin: 4px 0; }
.col-prose blockquote {
  margin: 0 0 10px;
  padding: 8px 12px;
  border-left: 3px solid var(--col-gold);
  background: rgba(255, 255, 255, 0.03);
  color: var(--col-muted);
}
.col-prose code {
  background: rgba(255, 255, 255, 0.1);
  color: var(--col-gold);
  padding: 1px 5px;
  border-radius: 4px;
}
.col-prose a {
  color: var(--col-teal);
  min-height: 0;
  display: inline;
  text-decoration: underline;
}
.col-md-h {
  font-size: 17px;
  font-weight: 700;
  color: var(--col-gold);
  margin: 12px 0 6px;
}
.col-honest {
  font-size: 13px;
  line-height: 1.5;
  color: var(--col-muted);
  margin: 0;
}
.col-note-card {
  background: var(--col-surface);
  border: 1px solid var(--col-line);
  border-radius: 14px;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-width: 68ch;
  width: 100%;
}
.col-note-card textarea {
  background: var(--col-bg);
  color: var(--col-ink);
  border: 1px solid var(--col-line);
  border-radius: 10px;
  padding: 10px 12px;
  min-height: 68px;
  font: inherit;
  line-height: 1.5;
}
.col-note-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 12px;
  align-items: center;
  justify-content: space-between;
}
.col-note-send {
  min-height: 44px;
  padding: 8px 16px;
  border-radius: 10px;
  border: 1px solid var(--col-teal);
  background: var(--col-teal);
  color: #06141a;
  font-weight: 700;
  text-align: center;
}
.col-notes-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.col-saved-note {
  background: var(--col-card);
  border: 1px solid var(--col-line);
  border-radius: 10px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.col-saved-note-meta {
  font-size: 12px;
  color: var(--col-muted);
  display: flex;
  flex-wrap: wrap;
  gap: 6px 10px;
}
.col-told-ok {
  color: var(--col-ok);
  font-weight: 600;
}
.col-told-wait {
  color: var(--col-amber);
  font-weight: 600;
}
.col-err {
  background: var(--col-bad-bg);
  color: var(--col-bad);
  border: 1px solid rgba(242, 148, 148, 0.4);
  border-radius: 10px;
  padding: 10px 12px;
  font-size: 14px;
  font-weight: 600;
}
.col-dock {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 20;
  background: var(--col-dock);
  border-top: 1px solid rgba(226, 184, 87, 0.35);
  box-shadow: 0 -6px 20px rgba(0, 0, 0, 0.5);
  padding: 8px max(12px, env(safe-area-inset-right, 0px)) calc(8px + env(safe-area-inset-bottom, 0px)) max(12px, env(safe-area-inset-left, 0px));
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.col-dock-row {
  max-width: 1280px;
  width: 100%;
  margin: 0 auto;
  display: flex;
  gap: 6px;
  align-items: center;
}
.col-mark-btn {
  flex: 1 1 0;
  min-height: 44px;
  padding: 6px 8px;
  border-radius: 10px;
  border: 1px solid var(--col-line);
  background: var(--col-card);
  color: var(--col-ink);
  font-size: 14px;
  font-weight: 700;
  text-align: center;
}
.col-mark-btn.love.on {
  background: var(--col-gold);
  border-color: var(--col-gold);
  color: var(--col-gold-ink);
}
.col-mark-btn.maybe.on {
  background: var(--col-teal);
  border-color: var(--col-teal);
  color: #06141a;
}
.col-mark-btn.not_for_us.on {
  background: #475569;
  border-color: #94a3b8;
  color: #f8fafc;
}
.col-mark-btn.read.on {
  background: var(--col-ok-bg);
  border-color: var(--col-ok);
  color: var(--col-ok);
}
.col-mark-btn.note-jump {
  flex: 0.75 1 0;
  border-color: rgba(78, 205, 196, 0.45);
  color: var(--col-teal);
}
.col-nav-btn {
  min-height: 44px;
  padding: 6px 14px;
  border-radius: 10px;
  border: 1px solid var(--col-line);
  background: var(--col-surface);
  color: var(--col-ink);
  font-size: 14px;
  font-weight: 600;
  text-align: center;
  flex: 0 0 auto;
}
.col-nav-pos {
  flex: 1 1 auto;
  text-align: center;
  font-size: 13px;
  color: var(--col-muted);
}
.col-nav-pos.unknown {
  color: var(--col-amber);
  font-weight: 600;
}
.col-dock-status {
  max-width: 1280px;
  width: 100%;
  margin: 0 auto;
  font-size: 13px;
  color: var(--col-bad);
  font-weight: 600;
  text-align: center;
}
.col-sheet-backdrop {
  position: fixed;
  inset: 0;
  z-index: 40;
  background: rgba(4, 10, 20, 0.8);
  display: flex;
  align-items: flex-end;
  justify-content: center;
  padding: 16px;
}
.col-sheet {
  background: var(--col-surface);
  border: 1px solid rgba(226, 184, 87, 0.45);
  border-radius: 16px;
  padding: 20px;
  width: 100%;
  max-width: 560px;
  max-height: 82vh;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.col-sheet h2 {
  font-size: 18px;
  text-transform: none;
  letter-spacing: 0;
  color: var(--col-ink);
  margin: 0;
}
.col-sheet-list {
  margin: 0;
  padding-left: 18px;
  color: var(--col-ink);
  font-size: 14px;
  line-height: 1.5;
}
.col-sheet-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  justify-content: flex-end;
}
.col-btn-primary {
  min-height: 44px;
  padding: 10px 18px;
  border-radius: 10px;
  border: 1px solid var(--col-gold);
  background: var(--col-gold);
  color: var(--col-gold-ink);
  font-weight: 700;
  text-align: center;
}
.col-btn-ghost {
  min-height: 44px;
  padding: 10px 16px;
  border-radius: 10px;
  border: 1px solid var(--col-line);
  background: transparent;
  color: var(--col-ink);
  font-weight: 600;
  text-align: center;
}
@media (min-width: 960px) {
  body { padding-bottom: 120px; }
  .col-grid {
    grid-template-columns: minmax(0, 68ch) 310px;
    justify-content: center;
    gap: 24px;
  }
  .col-sidebar {
    display: flex;
    flex-direction: column;
    gap: 12px;
    position: sticky;
    top: 16px;
    background: var(--col-surface);
    border: 1px solid var(--col-line);
    border-radius: 14px;
    padding: 16px;
  }
  .col-sidebar h2 {
    font-size: 14px;
    color: var(--col-gold);
    margin: 0;
    text-transform: none;
    letter-spacing: 0.01em;
  }
  .col-side-counts {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
  .col-stat-box {
    background: var(--col-card);
    border: 1px solid var(--col-line);
    border-radius: 10px;
    padding: 8px 10px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .col-stat-box strong {
    font-size: 20px;
    color: var(--col-ink);
  }
  .col-stat-box span {
    font-size: 12px;
    color: var(--col-muted);
  }
  .col-side-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-height: 260px;
    overflow-y: auto;
  }
  .col-side-item {
    min-height: 44px;
    padding: 6px 10px;
    border-radius: 8px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--col-muted);
    font-size: 13px;
    text-align: left;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }
  .col-side-item span:last-child {
    white-space: nowrap;
    flex: none;
  }
  .col-side-item.on {
    background: var(--col-card);
    border-color: var(--col-gold);
    color: var(--col-ink);
    font-weight: 600;
  }
  .col-sheet-backdrop {
    align-items: center;
  }
}
`;

export const COLLECTION_JS = `(() => {
  const root = document.getElementById('col-root');
  if (!root) return;

  const DRAFT_PREFIX = 'muster-col-draft:';
  const OPINION_LINE = 'Nobody is told about your taps until you send them. A mark is an opinion: it starts nothing and spends nothing.';
  const MARK_LABELS = { love: 'Love it', maybe: 'Maybe', not_for_us: 'Not for us' };
  const POLL_MS = 30000;

  let dead = false;
  let pollTimer = null;
  let lastPollAt = 0;
  let noteInputEl = null;
  let noteInputItemId = '';
  let noteSendBtn = null;
  let composing = false;
  let renderPending = false;
  let pollRenderPending = false;
  let afterCompTasks = [];

  const state = {
    data: null,
    section: '',
    statusFilter: 'all',
    kindFilter: 'all',
    sortMode: 'mixed',
    drawerOpen: false,
    currentId: '',
    pinnedId: '',
    offline: false,
    dockError: '',
    noteError: '',
    sendingNote: false,
    pendingNoteByItem: {},
    sheetOpen: false,
    pendingSendId: '',
    pendingSendKey: '',
    sendingPicks: false,
    picksError: '',
    picksFeedback: '',
  };

  const el = (tag, attrs, ...children) => {
    const n = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'class') n.className = v;
        else if (k === 'text') n.textContent = v;
        else if (k === 'html') n.innerHTML = v;
        else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
        else n.setAttribute(k, v === true ? '' : String(v));
      }
    }
    for (const c of children) {
      if (c === undefined || c === null || c === false) continue;
      if (typeof c === 'string') n.appendChild(document.createTextNode(c));
      else n.appendChild(c);
    }
    return n;
  };

  const draftKey = (id) => DRAFT_PREFIX + id;
  const readDraft = (id) => { try { return sessionStorage.getItem(draftKey(id)) || ''; } catch { return ''; } };
  const writeDraft = (id, v) => {
    try {
      if (v) sessionStorage.setItem(draftKey(id), v);
      else sessionStorage.removeItem(draftKey(id));
    } catch {}
  };
  const clearAllDrafts = () => {
    try {
      for (const k of Object.keys(sessionStorage)) {
        if (k.indexOf(DRAFT_PREFIX) === 0) sessionStorage.removeItem(k);
      }
    } catch {}
  };

  const genId = (prefix) => {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return prefix + window.crypto.randomUUID();
    return prefix + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  };

  const initialsOf = (name) => {
    const parts = String(name || '?').split(/[-_\\s]+/).filter(Boolean);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return String(name || '?').slice(0, 2).toUpperCase();
  };

  const makeAvatar = (seatName) => {
    const wrap = el('span', { class: 'col-avatar', 'aria-hidden': 'true' });
    const img = document.createElement('img');
    img.src = '/theme/seats/' + encodeURIComponent(seatName);
    img.alt = '';
    img.loading = 'lazy';
    img.addEventListener('error', () => {
      img.remove();
      wrap.textContent = initialsOf(seatName);
    });
    wrap.appendChild(img);
    return wrap;
  };

  const fmtTime = (ms) => {
    if (!ms) return '';
    try { return new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }
    catch { return ''; }
  };

  const picksSig = (list) => (Array.isArray(list) ? list : [])
    .map((p) => String(p.itemId || '') + ':' + String(p.mark || ''))
    .sort()
    .join('|');

  function currentPicksList() {
    if (!state.data) return [];
    const marks = state.data.marks || {};
    const out = [];
    const seen = new Set();
    for (const it of state.data.items || []) {
      const m = marks[it.id];
      if (m && m.mark && MARK_LABELS[m.mark]) {
        out.push({ itemId: it.id, title: it.title, mark: m.mark, removed: false });
        seen.add(it.id);
      }
    }
    for (const it of state.data.hiddenItems || []) {
      if (seen.has(it.id)) continue;
      const m = marks[it.id];
      if (m && m.mark && MARK_LABELS[m.mark]) {
        out.push({ itemId: it.id, title: it.title || it.id, mark: m.mark, removed: true });
        seen.add(it.id);
      }
    }
    for (const [id, m] of Object.entries(marks)) {
      if (seen.has(id) || !m || !m.mark || !MARK_LABELS[m.mark]) continue;
      out.push({ itemId: id, title: m.title || id, mark: m.mark, removed: true });
      seen.add(id);
    }
    return out;
  }

  function stopPoll() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  function hasWaitingDeliveries() {
    if (!state.data) return false;
    for (const list of Object.values(state.data.notes || {})) {
      if (Array.isArray(list) && list.some((n) => n.deliveryState === 'waiting')) return true;
    }
    const lastSent = (state.data.picksSent || [])[0];
    if (lastSent && lastSent.deliveryState === 'waiting') return true;
    return false;
  }

  async function refreshDelivery(force) {
    if (dead || !state.data || !hasWaitingDeliveries()) { stopPoll(); return; }
    const nowMs = Date.now();
    if (!force && nowMs - lastPollAt < POLL_MS) return;
    lastPollAt = nowMs;
    try {
      const fresh = await apiJson('GET', '/api/collection');
      if (dead || !state.data) return;
      state.data.notes = fresh.notes || state.data.notes;
      state.data.picksSent = fresh.picksSent || state.data.picksSent;
      if (!hasWaitingDeliveries()) stopPoll();
      if (noteInputEl && document.activeElement === noteInputEl) {
        pollRenderPending = true;
        return;
      }
      render();
    } catch {
      /* ignore transient poll error */
    }
  }

  function schedulePoll() {
    if (dead || !hasWaitingDeliveries()) { stopPoll(); return; }
    if (!pollTimer) {
      lastPollAt = Date.now();
      pollTimer = setInterval(() => {
        if (document.visibilityState !== 'hidden') refreshDelivery(true);
      }, POLL_MS);
    }
  }

  const onTouchStart = (ev) => {
    if (dead || ev.touches.length !== 1) return;
    if (ev.target && ev.target.closest && ev.target.closest('textarea,input,select,button,.col-sections,.col-sheet,.col-faces')) return;
    touchX = ev.touches[0].clientX;
    touchY = ev.touches[0].clientY;
    touchActive = true;
  };
  const onTouchEnd = (ev) => {
    if (dead || !touchActive || touchX === null || !ev.changedTouches.length) return;
    touchActive = false;
    const dx = ev.changedTouches[0].clientX - touchX;
    const dy = ev.changedTouches[0].clientY - touchY;
    touchX = null; touchY = null;
    if (Math.abs(dx) >= 60 && Math.abs(dx) > Math.abs(dy) * 1.6) {
      goStep(dx < 0 ? 1 : -1);
    }
  };
  const onVisibility = () => {
    if (!dead && document.visibilityState === 'visible') refreshDelivery(false);
  };
  const onStationWipe = () => { killPage('station'); };

  function killPage(mode) {
    if (dead) return;
    dead = true;
    stopPoll();
    state.data = null;
    state.sheetOpen = false;
    state.pendingNoteByItem = {};
    state.pendingSendId = '';
    state.pendingSendKey = '';
    noteInputEl = null;
    noteInputItemId = '';
    noteSendBtn = null;
    composing = false;
    renderPending = false;
    pollRenderPending = false;
    afterCompTasks = [];
    clearAllDrafts();
    root.removeEventListener('touchstart', onTouchStart);
    root.removeEventListener('touchend', onTouchEnd);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('muster:station-wipe', onStationWipe);
    if (observer) { observer.disconnect(); observer = null; }
    if (mode === 'auth') {
      root.textContent = '';
      root.appendChild(el('section', { class: 'col-empty col-auth' },
        el('h1', { text: 'Sign in again' }),
        el('p', { text: 'Your sign-in ended or this screen was locked.' }),
        el('a', { class: 'col-btn-primary', href: '/', text: 'Sign in again' }),
      ));
    } else if (mode === 'station' && root.dataset.wiped !== '1') {
      root.dataset.wiped = '1';
      root.textContent = '';
      root.appendChild(el('h1', { text: 'Your own screen' }));
      root.appendChild(el('section', { class: 'card' }, el('p', { text: 'Do this on your own screen.' })));
    }
  }

  async function apiJson(method, url, body) {
    const opts = { method, cache: 'no-store', headers: { Accept: 'application/json' } };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const r = await fetch(url, opts);
    let j = null;
    try { j = await r.json(); } catch {}
    if (r.status === 401 || r.status === 403) {
      const code = (j && j.code) || '';
      killPage(code === 'station' || code === 'own_screen' ? 'station' : 'auth');
      const err = new Error((j && j.message) || 'Sign in again');
      err.status = r.status;
      err.code = code;
      throw err;
    }
    if (!r.ok || !j || j.ok === false) {
      const err = new Error((j && j.message) || ('Request failed (' + r.status + ')'));
      err.status = r.status;
      err.code = (j && j.code) || '';
      throw err;
    }
    return j;
  }

  function filteredItems() {
    if (!state.data || !state.data.hasCollection) return [];
    if (state.statusFilter === 'removed') {
      return [...(state.data.hiddenItems || [])];
    }
    const marks = state.data.marks || {};
    const notes = state.data.notes || {};
    const sectionItems = (state.data.items || []).filter((it) => it.section === state.section);
    const matches = (it) => {
      if (state.kindFilter !== 'all' && it.kind !== state.kindFilter) return false;
      if (state.statusFilter === 'unread') return !(marks[it.id] && marks[it.id].readAt);
      if (state.statusFilter === 'love') return Boolean(marks[it.id] && marks[it.id].mark === 'love');
      if (state.statusFilter === 'maybe') return Boolean(marks[it.id] && marks[it.id].mark === 'maybe');
      if (state.statusFilter === 'not_for_us') return Boolean(marks[it.id] && marks[it.id].mark === 'not_for_us');
      if (state.statusFilter === 'noted') return (notes[it.id] || []).length > 0;
      return true;
    };
    let list = sectionItems.filter((it) => matches(it) || (state.pinnedId && it.id === state.pinnedId));
    if (state.sortMode === 'title') list = [...list].sort((a, b) => a.title.localeCompare(b.title));
    else if (state.sortMode === 'seats') list = [...list].sort((a, b) => (b.seatNames.length - a.seatNames.length) || a.sortOrder - b.sortOrder);
    return list;
  }

  function currentItem(list) {
    if (!list.length) return null;
    const hit = list.find((x) => x.id === state.currentId);
    if (hit) { state.pinnedId = hit.id; return hit; }
    state.currentId = list[0].id;
    state.pinnedId = list[0].id;
    return list[0];
  }

  function recomputeStats() {
    if (!state.data || !state.data.hasCollection) return;
    const marks = state.data.marks || {};
    const notes = state.data.notes || {};
    const stats = { total: 0, read: 0, love: 0, maybe: 0, not_for_us: 0, noted: 0 };
    for (const it of state.data.items || []) {
      stats.total += 1;
      const m = marks[it.id];
      if (m && m.readAt) stats.read += 1;
      if (m && m.mark && Object.prototype.hasOwnProperty.call(stats, m.mark)) stats[m.mark] += 1;
      if ((notes[it.id] || []).length > 0) stats.noted += 1;
    }
    state.data.stats = stats;
  }

  async function saveMark(item, payload) {
    if (dead) return false;
    state.dockError = '';
    try {
      const res = await apiJson('POST', '/api/collection/mark', {
        itemId: item.id,
        fingerprint: item.fingerprint,
        ...payload,
      });
      if (dead || !state.data) return false;
      state.offline = false;
      state.data.marks[item.id] = res.mark;
      item.changedSinceRead = !!res.changedSinceRead;
      item.changedSinceMark = !!res.changedSinceMark;
      item.changed = item.changedSinceRead || item.changedSinceMark;
      recomputeStats();
      render();
      return true;
    } catch (err) {
      if (dead) return false;
      state.offline = !err.status;
      state.dockError = 'Not saved, tap to try again';
      render();
      return false;
    }
  }

  async function goStep(delta) {
    if (dead) return;
    const list = filteredItems();
    const cur = currentItem(list);
    if (!cur) return;
    const idx = list.findIndex((x) => x.id === cur.id);
    if (delta > 0) {
      const m = state.data.marks[cur.id];
      if (!m || !m.readAt) {
        const ok = await saveMark(cur, { read: true });
        if (!ok || dead) return;
      }
      if (idx >= list.length - 1) return;
    }
    const nextIdx = idx + delta;
    if (nextIdx >= 0 && nextIdx < list.length) {
      const targetId = list[nextIdx].id;
      state.pinnedId = '';
      state.currentId = targetId;
      state.noteError = '';
      state.dockError = '';
      render();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }

  function getOrCreateNoteInput(itemId) {
    if (noteInputEl && noteInputItemId === itemId) return noteInputEl;
    const ta = el('textarea', {
      id: 'col-note-input',
      placeholder: 'Write a note...',
      'aria-label': 'Note on this item',
    });
    ta.value = readDraft(itemId);
    ta.addEventListener('input', () => {
      writeDraft(itemId, ta.value);
      ta.style.height = 'auto';
      ta.style.height = Math.min(ta.scrollHeight + 2, 260) + 'px';
    });
    ta.addEventListener('compositionstart', () => { composing = true; });
    ta.addEventListener('compositionend', () => {
      composing = false;
      const tasks = afterCompTasks.splice(0);
      for (const fn of tasks) fn();
      if (renderPending && !dead) {
        renderPending = false;
        render();
      }
    });
    ta.addEventListener('blur', () => {
      if (pollRenderPending && !composing && !dead) {
        pollRenderPending = false;
        render();
      }
    });
    noteInputEl = ta;
    noteInputItemId = itemId;
    return ta;
  }

  async function submitNote(item, textarea) {
    if (dead || state.sendingNote) return;
    const sentRaw = textarea.value || '';
    const text = sentRaw.trim();
    if (!text) {
      state.noteError = 'Write a note first.';
      render();
      if (noteInputEl) noteInputEl.focus({ preventScroll: true });
      return;
    }
    state.sendingNote = true;
    state.noteError = '';
    const prev = state.pendingNoteByItem[item.id];
    const noteId = (prev && prev.text === text) ? prev.noteId : genId('cn_');
    state.pendingNoteByItem[item.id] = { noteId, text };
    // Keep focus inside the textarea while sending so dictation or continued typing never drops
    if (noteSendBtn) { noteSendBtn.disabled = true; noteSendBtn.textContent = 'Sending...'; }
    textarea.focus({ preventScroll: true });
    try {
      const res = await apiJson('POST', '/api/collection/note', {
        itemId: item.id,
        noteId,
        text,
      });
      if (dead || !state.data) return;
      state.offline = false;
      delete state.pendingNoteByItem[item.id];
      const applyFieldUpdate = () => {
        if (dead || !state.data) return;
        const liveTa = (noteInputEl && noteInputItemId === item.id) ? noteInputEl : textarea;
        const liveVal = liveTa.value || '';
        if (liveVal.trim() === text) {
          liveTa.value = '';
          writeDraft(item.id, '');
        } else if (liveVal.startsWith(sentRaw)) {
          const rest = liveVal.slice(sentRaw.length).replace(/^\\s+/, '');
          liveTa.value = rest;
          writeDraft(item.id, rest);
        } else {
          writeDraft(item.id, liveVal);
        }
      };
      if (composing) afterCompTasks.push(applyFieldUpdate);
      else applyFieldUpdate();
      if (!state.data.notes[item.id]) state.data.notes[item.id] = [];
      if (!state.data.notes[item.id].some((n) => n.id === res.note.id)) {
        state.data.notes[item.id].push(res.note);
      }
      recomputeStats();
      schedulePoll();
    } catch (err) {
      if (dead) return;
      if (err.code === 'note_id_conflict') delete state.pendingNoteByItem[item.id];
      state.offline = !err.status;
      state.noteError = err.status ? err.message : 'Not saved, tap to try again';
    } finally {
      state.sendingNote = false;
      if (!dead) render();
    }
  }

  function openSendSheet() {
    if (dead || !state.data) return;
    const picks = currentPicksList();
    const key = picksSig(picks);
    if (!state.pendingSendId || state.pendingSendKey !== key) {
      state.pendingSendId = genId('cp_');
      state.pendingSendKey = key;
    }
    state.sheetOpen = true;
    state.picksError = '';
    render();
  }

  async function confirmSendPicks() {
    if (dead || state.sendingPicks || !state.data) return;
    const picks = currentPicksList();
    const key = picksSig(picks);
    if (!state.pendingSendId || state.pendingSendKey !== key) {
      state.pendingSendId = genId('cp_');
      state.pendingSendKey = key;
    }
    state.sendingPicks = true;
    state.picksError = '';
    render();
    try {
      const res = await apiJson('POST', '/api/collection/send-picks', {
        sendId: state.pendingSendId,
        shown: picks.map((p) => ({ itemId: p.itemId, mark: p.mark })),
      });
      if (dead || !state.data) return;
      state.offline = false;
      state.pendingSendId = '';
      state.pendingSendKey = '';
      state.data.picksSent = [res.sent, ...(state.data.picksSent || []).filter((p) => p.id !== res.sent.id)];
      const rlist = Array.isArray(res.sent.recipients) ? res.sent.recipients : [];
      state.picksFeedback = res.sent.told
        ? (rlist.join(', ') + (rlist.length > 1 ? ' were told.' : ' was told.'))
        : 'Picks saved. Waiting to tell the crew.';
      state.sheetOpen = false;
      schedulePoll();
    } catch (err) {
      if (dead) return;
      if (err.status === 409 && err.code === 'picks_changed') {
        state.pendingSendId = '';
        state.pendingSendKey = '';
        try {
          const fresh = await apiJson('GET', '/api/collection');
          if (dead) return;
          state.data = fresh;
          const freshKey = picksSig(currentPicksList());
          state.pendingSendId = genId('cp_');
          state.pendingSendKey = freshKey;
        } catch {
          if (dead) return;
        }
        state.picksError = 'Your picks changed, look again.';
      } else {
        state.offline = !err.status;
        state.picksError = err.status ? err.message : 'Not sent, tap to try again';
      }
    } finally {
      state.sendingPicks = false;
      if (!dead) render();
    }
  }

  function renderCost(item, names) {
    if (!item.cost && !item.costLine) return null;
    const box = el('section', { class: 'col-cost' });
    box.appendChild(el('div', { class: 'col-sec-label', text: (names && names.cost) || "What it costs of yours (the seat's guess)" }));
    if (item.cost) {
      const c = item.cost;
      const bits = [];
      if (c.whose_minutes) bits.push(c.whose_minutes + ' time');
      if (c.first_step) bits.push('First step: ' + c.first_step);
      if (c.whole_thing) bits.push('Whole thing: ' + c.whole_thing);
      if (c.printer) bits.push('Printer: ' + c.printer);
      if (c.to_buy) bits.push('To buy: ' + c.to_buy);
      if (bits.length) {
        const g = el('div', { class: 'col-cost-grid' });
        for (const b of bits) g.appendChild(el('span', { text: b }));
        box.appendChild(g);
      }
      if (c.guessed_by) box.appendChild(el('div', { class: 'col-cost-meta', text: 'Guessed by ' + c.guessed_by }));
      if (c.note) box.appendChild(el('div', { class: 'col-cost-note', text: 'Note: ' + c.note }));
    } else {
      box.appendChild(el('p', { class: 'col-cost-meta', text: item.costLine }));
    }
    return box;
  }

  function renderNoteDelivery(note) {
    const recips = Array.isArray(note.recipients) && note.recipients.length ? note.recipients : [];
    const label = recips.length ? recips.join(', ') : 'crew';
    const verb = recips.length > 1 ? ' were told' : ' was told';
    if (note.told) return el('span', { class: 'col-told-ok', text: label + verb });
    if (note.deliveryState === 'waiting') return el('span', { class: 'col-told-wait', text: 'Saved, waiting to tell ' + label });
    if (note.deliveryState === 'undelivered') return el('span', { class: 'col-told-wait', text: 'Saved, not delivered yet' });
    return el('span', { text: 'Saved' });
  }

  function renderSendSheet() {
    if (!state.sheetOpen || !state.data) return null;
    const picks = currentPicksList();
    const byMark = { love: [], maybe: [], not_for_us: [] };
    const removed = [];
    for (const p of picks) {
      if (p.removed) removed.push(p);
      else if (byMark[p.mark]) byMark[p.mark].push(p.title);
    }
    const recips = state.data.picksRecipients || [];
    const sheet = el('div', { class: 'col-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Send your picks' },
      el('h2', { text: 'Send your picks to the crew' }),
      el('p', { class: 'col-honest', text: recips.length ? ('This goes to ' + recips.join(', ') + '.') : 'This saves a snapshot of your current picks.' }),
    );
    for (const key of ['love', 'maybe', 'not_for_us']) {
      const titles = byMark[key];
      const sec = el('div');
      sec.appendChild(el('div', { class: 'col-sec-label', text: MARK_LABELS[key] + ' (' + titles.length + ')' }));
      if (titles.length) {
        const ul = el('ul', { class: 'col-sheet-list' });
        for (const t of titles) ul.appendChild(el('li', { text: t }));
        sec.appendChild(ul);
      } else {
        sec.appendChild(el('p', { class: 'col-honest', text: 'None marked.' }));
      }
      sheet.appendChild(sec);
    }
    if (removed.length > 0) {
      const remSec = el('div');
      remSec.appendChild(el('div', { class: 'col-sec-label', text: 'No longer in the list (' + removed.length + ')' }));
      const ul = el('ul', { class: 'col-sheet-list' });
      for (const p of removed) ul.appendChild(el('li', { text: p.title + ' (' + MARK_LABELS[p.mark] + ')' }));
      remSec.appendChild(ul);
      sheet.appendChild(remSec);
    }
    if (state.picksError) sheet.appendChild(el('div', { class: 'col-err', role: 'alert', text: state.picksError }));
    sheet.appendChild(el('div', { class: 'col-sheet-actions' },
      el('button', { type: 'button', class: 'col-btn-ghost', text: 'Cancel', disabled: state.sendingPicks, onclick: () => { state.sheetOpen = false; state.picksError = ''; render(); } }),
      el('button', { type: 'button', class: 'col-btn-primary', text: state.sendingPicks ? 'Sending...' : 'Confirm and send picks', disabled: state.sendingPicks, onclick: confirmSendPicks }),
    ));
    return el('div', { class: 'col-sheet-backdrop', onclick: (ev) => { if (ev.target === ev.currentTarget && !state.sendingPicks) { state.sheetOpen = false; render(); } } }, sheet);
  }

  function render() {
    if (dead) return;
    if (composing) { renderPending = true; return; }
    renderPending = false;
    pollRenderPending = false;
    const activeWasNote = noteInputEl && document.activeElement === noteInputEl;
    const selStart = activeWasNote ? noteInputEl.selectionStart : null;
    const selEnd = activeWasNote ? noteInputEl.selectionEnd : null;

    root.textContent = '';
    if (!state.data) {
      root.appendChild(el('div', { class: 'col-loading', text: state.offline ? 'Could not reach the board. Reload when back online.' : 'Loading reading collection...' }));
      return;
    }
    if (!state.data.hasCollection) {
      root.appendChild(el('section', { class: 'col-empty' },
        el('h1', { text: 'Nothing to read here yet' }),
        el('p', { text: 'No reading collection has been uploaded to this board.' }),
      ));
      return;
    }

    const col = state.data.collection;
    const names = col.names || {};
    const kinds = col.kinds || {};
    const stats = state.data.stats || { total: 0, read: 0, love: 0, maybe: 0, not_for_us: 0, noted: 0 };
    const list = filteredItems();
    const item = currentItem(list);
    const hiddenCount = (state.data.hiddenItems || []).length;
    const activeFilters = (state.statusFilter !== 'all' ? 1 : 0) + (state.kindFilter !== 'all' ? 1 : 0) + (state.sortMode !== 'mixed' ? 1 : 0);

    const livePicks = currentPicksList();
    const lastSent = (state.data.picksSent || [])[0] || null;
    const lastSentSig = lastSent ? picksSig(lastSent.picks) : '';
    const liveSig = picksSig(livePicks);
    const hasUnsentMarks = livePicks.length > 0 && (!lastSent || liveSig !== lastSentSig);
    const sideHeading = !lastSent
      ? 'Your picks, not sent yet'
      : (liveSig === lastSentSig ? ('Your picks, sent ' + fmtTime(lastSent.sentAt)) : 'Your picks, changed since you sent them');

    // Compact 1-row top bar
    const topBar = el('section', { class: 'col-top', 'aria-label': 'Sections and filters' });
    const secRow = el('div', { class: 'col-sections', role: 'tablist' });
    for (const s of col.sections || []) {
      secRow.appendChild(el('button', {
        type: 'button',
        role: 'tab',
        'aria-selected': (s.id === state.section && state.statusFilter !== 'removed') ? 'true' : 'false',
        class: 'col-sec-btn' + (s.id === state.section && state.statusFilter !== 'removed' ? ' on' : ''),
        text: s.label,
        onclick: () => {
          state.section = s.id;
          if (state.statusFilter === 'removed') state.statusFilter = 'all';
          state.kindFilter = 'all';
          state.drawerOpen = false;
          state.currentId = '';
          state.pinnedId = '';
          state.noteError = '';
          render();
        },
      }));
    }
    const progText = state.offline ? 'Progress: not known' : (stats.read + ' of ' + stats.total + ' read');
    const topRow = el('div', { class: 'col-top-row' },
      secRow,
      el('span', { class: 'col-prog' + (state.offline ? ' unknown' : ''), text: progText }),
      el('button', {
        type: 'button',
        class: 'col-filter-toggle' + (activeFilters > 0 ? ' active' : ''),
        'aria-expanded': state.drawerOpen ? 'true' : 'false',
        text: activeFilters > 0 ? ('Filters (' + activeFilters + ')') : 'Filters',
        onclick: () => { state.drawerOpen = !state.drawerOpen; render(); },
      }),
    );
    topBar.appendChild(topRow);

    if (hasUnsentMarks) {
      topBar.appendChild(el('div', { class: 'col-phone-picks-bar' },
        el('span', { class: 'col-honest', text: livePicks.length + (livePicks.length === 1 ? ' pick not sent yet' : ' picks not sent yet') }),
        el('button', { type: 'button', class: 'col-send-btn', text: 'Send my picks', onclick: openSendSheet }),
      ));
    }

    if (state.drawerOpen) {
      const drawer = el('div', { class: 'col-drawer' });
      const statusPills = el('div', { class: 'col-pill-row' });
      const filterOpts = [['all', 'All'], ['unread', 'Unread'], ['love', 'Love it'], ['maybe', 'Maybe'], ['not_for_us', 'Not for us'], ['noted', 'Noted']];
      if (hiddenCount > 0) filterOpts.push(['removed', 'No longer in the list (' + hiddenCount + ')']);
      for (const [k, lbl] of filterOpts) {
        statusPills.appendChild(el('button', {
          type: 'button',
          class: 'col-pill-btn' + (state.statusFilter === k ? ' on' : ''),
          text: lbl,
          onclick: () => { state.statusFilter = k; state.currentId = ''; state.pinnedId = ''; render(); },
        }));
      }
      drawer.appendChild(statusPills);

      // Kind filter inside sections that have multiple kinds
      const secKinds = [...new Set((state.data.items || []).filter((x) => x.section === state.section && x.kind).map((x) => x.kind))];
      if (secKinds.length > 1 && state.statusFilter !== 'removed') {
        const kindRow = el('div', { class: 'col-pill-row' });
        kindRow.appendChild(el('button', {
          type: 'button',
          class: 'col-pill-btn' + (state.kindFilter === 'all' ? ' on' : ''),
          text: 'All kinds',
          onclick: () => { state.kindFilter = 'all'; state.currentId = ''; state.pinnedId = ''; render(); },
        }));
        for (const k of secKinds) {
          kindRow.appendChild(el('button', {
            type: 'button',
            class: 'col-pill-btn' + (state.kindFilter === k ? ' on' : ''),
            text: kinds[k] || k,
            onclick: () => { state.kindFilter = k; state.currentId = ''; state.pinnedId = ''; render(); },
          }));
        }
        drawer.appendChild(kindRow);
      }

      const sortSel = el('select', { class: 'col-sort', 'aria-label': 'Order', onchange: (ev) => { state.sortMode = ev.target.value; state.pinnedId = ''; render(); } },
        el('option', { value: 'mixed', text: 'Order: Mixed (default)', selected: state.sortMode === 'mixed' }),
        el('option', { value: 'title', text: 'Order: Title A-Z', selected: state.sortMode === 'title' }),
        el('option', { value: 'seats', text: 'Order: Most voices', selected: state.sortMode === 'seats' }),
      );
      drawer.appendChild(el('div', { class: 'col-drawer-meta' },
        sortSel,
        el('button', { type: 'button', class: 'col-send-btn', text: 'Send my picks', onclick: openSendSheet }),
      ));
      topBar.appendChild(drawer);
    }
    root.appendChild(topBar);

    if (state.picksFeedback) {
      root.appendChild(el('div', { class: 'col-cost', role: 'status', text: state.picksFeedback }));
    }

    const grid = el('div', { class: 'col-grid' });
    const mainCol = el('div', { class: 'col-main-col' });

    if (!item) {
      mainCol.appendChild(el('section', { class: 'col-empty' },
        el('h1', { text: 'No items match this filter' }),
        el('p', { text: 'Clear a filter or switch sections to keep reading.' }),
        el('button', { type: 'button', class: 'col-btn-ghost', text: 'Show all in this section', onclick: () => { state.statusFilter = 'all'; state.kindFilter = 'all'; state.pinnedId = ''; render(); } }),
      ));
    } else {
      const m = (state.data.marks || {})[item.id] || null;
      const isRead = Boolean(m && m.readAt);
      const idx = list.findIndex((x) => x.id === item.id);
      const isLast = idx >= list.length - 1;
      const card = el('article', { class: 'col-card', 'data-item-id': item.id });

      const badges = el('div', { class: 'col-card-badges' });
      if (item.hidden) badges.appendChild(el('span', { class: 'col-badge changed', text: 'No longer in the list' }));
      if (item.kind) badges.appendChild(el('span', { class: 'col-badge kind', text: kinds[item.kind] || item.kind }));
      if (item.group) badges.appendChild(el('span', { class: 'col-badge group', text: item.group }));
      if (item.changed) badges.appendChild(el('span', { class: 'col-badge changed', text: 'Changed since you read it' }));
      // Undoable Read chip on full-mode items only when already read; voice pages use the bottom bar Read button
      if (item.markMode !== 'voice' && isRead) {
        badges.appendChild(el('button', {
          type: 'button',
          class: 'col-read-toggle on',
          'aria-pressed': 'true',
          title: 'Tap to mark unread',
          text: 'Read ✓',
          onclick: () => saveMark(item, { read: false }),
        }));
      }
      if (badges.childNodes.length > 0) card.appendChild(badges);

      card.appendChild(el('h1', { class: 'col-title', text: item.title }));

      if (item.sentence || item.firstStep) {
        const sum = el('section', { class: 'col-summary' });
        sum.appendChild(el('div', { class: 'col-sec-label', text: names.summary || 'In short' }));
        if (item.sentence) sum.appendChild(el('p', { text: item.sentence }));
        if (item.firstStep) {
          sum.appendChild(el('p', { class: 'col-step' }, el('strong', { text: 'First small step: ' }), item.firstStep));
        }
        card.appendChild(sum);
      }

      const hasQuotes = Boolean(item.entriesHtml && item.entriesHtml.length > 0);
      if (item.seatNames && item.seatNames.length > 0) {
        const faces = el('div', { class: 'col-faces' + (hasQuotes ? ' compact-phone' : ''), 'aria-label': 'Contributing seats' });
        for (const sn of item.seatNames) {
          faces.appendChild(el('span', { class: 'col-face-chip', title: sn, 'aria-label': sn },
            makeAvatar(sn),
            el('span', { class: 'col-face-name', text: sn }),
          ));
        }
        card.appendChild(faces);
      }

      if (hasQuotes) {
        const entriesBox = el('section', { class: 'col-entries' });
        entriesBox.appendChild(el('div', { class: 'col-sec-label', text: names.seats_words || 'In their own words' }));
        for (const e of item.entriesHtml) {
          const fromText = (names.from && e.from && names.from[e.from]) || (e.from ? ('from ' + e.from) : '');
          const ent = el('div', { class: 'col-entry' },
            el('div', { class: 'col-entry-head' },
              makeAvatar(e.seat),
              el('span', { class: 'col-entry-seat', text: e.seat }),
              fromText ? el('span', { class: 'col-entry-from', text: fromText }) : null,
            ),
            e.wordsHtml ? el('div', { class: 'col-prose', html: e.wordsHtml }) : null,
            e.firstStepHtml ? el('div', { class: 'col-step' }, el('strong', { text: 'Own first step: ' }), el('span', { html: e.firstStepHtml })) : null,
          );
          entriesBox.appendChild(ent);
        }
        card.appendChild(entriesBox);
      }

      const costBlock = renderCost(item, names);
      if (costBlock) card.appendChild(costBlock);

      if (item.bodyHtml) {
        card.appendChild(el('div', { class: 'col-prose', html: item.bodyHtml }));
      }

      card.appendChild(el('p', { class: 'col-honest', text: OPINION_LINE }));
      mainCol.appendChild(card);

      // Note panel (preserving the textarea DOM element across renders so typing/dictation never drops)
      const itemNotes = (state.data.notes || {})[item.id] || [];
      const recips = item.noteRecipients || [];
      const noteCard = el('section', { class: 'col-note-card', id: 'col-note-panel' });
      noteCard.appendChild(el('div', { class: 'col-sec-label', text: 'Leave a note' }));
      const ta = getOrCreateNoteInput(item.id);
      noteCard.appendChild(ta);
      if (state.noteError) noteCard.appendChild(el('div', { class: 'col-err', role: 'alert', text: state.noteError }));
      noteSendBtn = el('button', {
        type: 'button',
        class: 'col-note-send',
        text: state.sendingNote ? 'Sending...' : 'Send note',
        disabled: state.sendingNote,
        onclick: () => submitNote(item, ta),
      });
      noteCard.appendChild(el('div', { class: 'col-note-actions' },
        el('p', { class: 'col-honest', text: 'This goes to the crew.' + (recips.length ? (' (' + recips.join(', ') + ')') : '') }),
        noteSendBtn,
      ));
      if (itemNotes.length > 0) {
        const nl = el('div', { class: 'col-notes-list' });
        for (const n of itemNotes) {
          nl.appendChild(el('div', { class: 'col-saved-note' },
            el('p', { text: n.text }),
            el('div', { class: 'col-saved-note-meta' },
              el('span', { text: fmtTime(n.createdAt) }),
              renderNoteDelivery(n),
            ),
          ));
        }
        noteCard.appendChild(nl);
      }
      mainCol.appendChild(noteCard);

      if (isLast) {
        mainCol.appendChild(el('section', { class: 'col-last-send' },
          el('p', { class: 'col-honest', text: 'End of this section.' }),
          el('button', { type: 'button', class: 'col-send-btn', text: 'Send my picks', onclick: openSendSheet }),
        ));
      }
    }

    grid.appendChild(mainCol);

    // Desktop sidebar
    const sidebar = el('aside', { class: 'col-sidebar', 'aria-label': 'Your picks summary' },
      el('h2', { text: sideHeading }),
      el('div', { class: 'col-side-counts' },
        el('div', { class: 'col-stat-box' }, el('strong', { text: String(stats.love) }), el('span', { text: 'Love it' })),
        el('div', { class: 'col-stat-box' }, el('strong', { text: String(stats.maybe) }), el('span', { text: 'Maybe' })),
        el('div', { class: 'col-stat-box' }, el('strong', { text: String(stats.not_for_us) }), el('span', { text: 'Not for us' })),
        el('div', { class: 'col-stat-box' }, el('strong', { text: String(stats.noted) }), el('span', { text: 'Noted' })),
      ),
      el('p', { class: 'col-honest', text: OPINION_LINE }),
      el('button', { type: 'button', class: 'col-send-btn', text: 'Send my picks', onclick: openSendSheet }),
      lastSent ? el('p', { class: 'col-honest', text: 'Last sent: ' + fmtTime(lastSent.sentAt) + ' (' + (lastSent.told ? (lastSent.recipients.join(', ') + (lastSent.recipients.length > 1 ? ' were told' : ' was told')) : 'saved') + ')' }) : null,
    );
    if (list.length > 0) {
      const sideList = el('div', { class: 'col-side-list' });
      const marks = state.data.marks || {};
      for (const it of list) {
        const im = marks[it.id];
        const tag = im && im.mark ? MARK_LABELS[im.mark] : (im && im.readAt ? 'Read' : '');
        sideList.appendChild(el('button', {
          type: 'button',
          class: 'col-side-item' + (item && it.id === item.id ? ' on' : ''),
          onclick: () => { state.pinnedId = ''; state.currentId = it.id; state.noteError = ''; render(); },
        }, el('span', { text: it.title }), tag ? el('span', { text: tag }) : null));
      }
      sidebar.appendChild(sideList);
    }
    grid.appendChild(sidebar);
    root.appendChild(grid);

    // Sticky solid bottom dock (mobile + desktop quick actions)
    if (item) {
      const m = (state.data.marks || {})[item.id] || null;
      const curMark = m ? m.mark : null;
      const isRead = Boolean(m && m.readAt);
      const idx = list.findIndex((x) => x.id === item.id);
      const isLast = idx >= list.length - 1;
      const dock = el('div', { class: 'col-dock', role: 'region', 'aria-label': 'Item actions' });
      const row1 = el('div', { class: 'col-dock-row' });
      if (item.markMode === 'voice') {
        row1.appendChild(el('button', {
          type: 'button',
          class: 'col-mark-btn read' + (isRead ? ' on' : ''),
          'aria-pressed': isRead ? 'true' : 'false',
          text: isRead ? 'Read ✓' : 'Read',
          onclick: () => saveMark(item, { read: !isRead }),
        }));
        row1.appendChild(el('button', {
          type: 'button',
          class: 'col-mark-btn love' + (curMark === 'love' ? ' on' : ''),
          'aria-pressed': curMark === 'love' ? 'true' : 'false',
          text: 'Love it',
          onclick: () => saveMark(item, { mark: curMark === 'love' ? null : 'love' }),
        }));
      } else {
        for (const k of ['love', 'maybe', 'not_for_us']) {
          row1.appendChild(el('button', {
            type: 'button',
            class: 'col-mark-btn ' + k + (curMark === k ? ' on' : ''),
            'aria-pressed': curMark === k ? 'true' : 'false',
            text: MARK_LABELS[k],
            onclick: () => saveMark(item, { mark: curMark === k ? null : k }),
          }));
        }
      }
      row1.appendChild(el('button', {
        type: 'button',
        class: 'col-mark-btn note-jump',
        text: 'Note',
        onclick: () => {
          const panel = document.getElementById('col-note-panel');
          const inp = document.getElementById('col-note-input');
          if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'center' });
          if (inp) inp.focus();
        },
      }));
      dock.appendChild(row1);

      const dockProg = state.offline ? 'Progress: not known' : ((idx + 1) + ' of ' + list.length + ' · ' + stats.read + ' of ' + stats.total + ' read');
      const nextLabel = isLast ? (isRead ? 'Done ✓' : 'Done') : 'Next →';
      const row2 = el('div', { class: 'col-dock-row' },
        el('button', { type: 'button', class: 'col-nav-btn', text: '← Prev', disabled: idx <= 0, onclick: () => goStep(-1) }),
        el('span', { class: 'col-nav-pos' + (state.offline ? ' unknown' : ''), text: dockProg }),
        el('button', { type: 'button', class: 'col-nav-btn', text: nextLabel, onclick: () => goStep(1) }),
      );
      dock.appendChild(row2);
      if (state.dockError) dock.appendChild(el('div', { class: 'col-dock-status', role: 'alert', text: state.dockError }));
      root.appendChild(dock);
    }

    const sheet = renderSendSheet();
    if (sheet) root.appendChild(sheet);

    if (activeWasNote && noteInputEl && document.contains(noteInputEl)) {
      noteInputEl.focus({ preventScroll: true });
      if (selStart !== null && selEnd !== null) {
        try { noteInputEl.setSelectionRange(selStart, selEnd); } catch {}
      }
    }
  }

  let touchX = null; let touchY = null; let touchActive = false;
  root.addEventListener('touchstart', onTouchStart, { passive: true });
  root.addEventListener('touchend', onTouchEnd, { passive: true });
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('muster:station-wipe', onStationWipe);

  let observer = null;
  if (window.MutationObserver) {
    observer = new MutationObserver(() => {
      if (dead) return;
      if (root.dataset.wiped === '1' || !document.getElementById('col-root') || !root.querySelector('.col-top,.col-loading,.col-empty,.col-auth')) {
        killPage('station');
      }
    });
    observer.observe(root, { childList: true });
  }

  async function load() {
    try {
      const data = await apiJson('GET', '/api/collection');
      if (dead) return;
      state.data = data;
      state.offline = false;
      if (data.hasCollection && data.collection) {
        const lastId = data.collection.lastItemId;
        const lastItem = lastId ? (data.items || []).find((x) => x.id === lastId) : null;
        if (lastItem) {
          state.section = lastItem.section;
          state.currentId = lastItem.id;
        } else {
          state.section = data.collection.defaultSection || (data.collection.sections[0] && data.collection.sections[0].id) || '';
          const first = (data.items || []).find((x) => x.section === state.section);
          state.currentId = first ? first.id : '';
        }
      }
      render();
      schedulePoll();
    } catch {
      if (dead) return;
      state.offline = true;
      render();
    }
  }
  load();
})();
`;
