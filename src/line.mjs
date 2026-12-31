/* line.mjs: the one plain line of some written words, as his page shows it. Pure. The page draws it, and the
 * rules read it when a ticket is to close on its worker's word: that line is then the ticket's whole account.
 *
 * The plain line of some written words: a fenced block is dropped whole, indented or not; a struck passage
 * (the old half of a correction) goes when it is a pair on one line or a block of whole lines with no other
 * strike inside it; bold marks go when they are a pair; list marks, code ticks and link targets go; a heading
 * is passed over when words follow it, and so is a quoted line, which is somebody else's words. "~~5 min",
 * "2**10" and "src/**" are left alone. The cut is by whole characters as a reader sees them, and by length. */
import { cutBeforeUrl } from './links.mjs';

let seg = null; // made on first use: loading this file asks nothing of the machine
const MAX_SCAN = 2000;
const FENCE_OPEN = /^[^\S\n]*(`{3,}|~{3,})/;
function stripFences(s) {
  const rows = s.split('\n');
  const out = [];
  for (let i = 0; i < rows.length; i++) {
    const m = FENCE_OPEN.exec(rows[i]);
    if (m) {
      const mark = m[1];
      let close = -1;
      for (let j = i + 1; j < rows.length; j++) {
        if (rows[j].trim() === mark) { close = j; break; }
      }
      if (close !== -1) { i = close; continue; }
    }
    out.push(rows[i]);
  }
  return out.join('\n');
}
const plain = (s) => stripFences(s)
  .replace(/^~~(?=\S)(?:(?!~~)[\s\S])*?(?<=\S)~~[^\S\n]*$/gm, '').replace(/~~(?=\S)[^\n]*?(?<=\S)~~/g, ' ')
  .replace(/(?<![\w*])\*\*(?=\S)([^*\n]+?)(?<=\S)\*\*(?![\w*])/g, '$1').replace(/`([^`\n]+)`/g, '$1').replace(/\[([^\]\n]+)\]\([^)\n]+\)/g, '$1');
export const firstLine = (s) => {
  // a rule line ("---", "* * *") is dropped before list marks are, or its own stars would read as a list
  const pick = (text) => text.split('\n').map((x) => x.replace(/\s+/g, ' ').trim())
    .filter((x) => x && !/^(?:`{3,}|~{3,}|-(?: ?-){2,}|\*(?: ?\*){2,})$/.test(x)).map((x) => x.replace(/^(?:[-*]\s+)+(?=\S)/, '')).filter((x) => !/^[-*]$/.test(x)); // a list mark with nothing after it is not words
  const raw = String(s || '').slice(0, MAX_SCAN);
  let lines = pick(plain(raw));
  if (!lines.length) lines = pick(raw.split('\n').filter((r) => !FENCE_OPEN.test(r)).join('\n').replace(/~~[\s\S]*?~~/g, ''));   // only a fenced block was written: its first line is the line
  const label = (x) => /^#{1,6}\s/.test(x);
  const words = lines.find((x) => !label(x) && !x.startsWith('>')) || lines.find((x) => !label(x)) || (lines[0] || '').replace(/^#{1,6}\s+/, '');
  seg ||= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const gs = [...seg.segment(words)].map((g) => g.segment);
  if (gs.length <= 140 && words.length <= 600) return words;
  let cut = ''; let k = 0;
  for (const g of gs) { if (k === 137 || cut.length + g.length > 600) break; cut += g; k += 1; }
  const { cut: safeEnd, cutMidUrl, urlEnd } = cutBeforeUrl(words, cut.length);
  if (cutMidUrl && safeEnd === 0) {
    if (urlEnd <= 600) return words.slice(0, urlEnd) + (urlEnd < words.length ? '...' : '');
    return 'a long link...';
  }
  return words.slice(0, safeEnd) + '...';
};
