/* theme.mjs: optional private theme directory for Muster pages (style.css, backdrop, seat portraits).
 *
 * The public Muster repo carries no crew names, portraits, or house style. An operator may point
 * `theme_dir` (or MUSTER_THEME_DIR) at a private folder on the server:
 *   <theme_dir>/style.css
 *   <theme_dir>/backdrop.{jpg,jpeg,png,webp}
 *   <theme_dir>/seats/<seat>.{jpg,jpeg,png,webp}
 *
 * Every lookup checks realpath containment against the resolved root so symlinks and traversal paths
 * can never escape the configured folder. When unconfigured or missing, every helper returns null/false.
 */
import { closeSync, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';

const SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const IMAGE_EXTS = [
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
];
const MAX_CSS_BYTES = 256 * 1024;
const MAX_JSON_BYTES = 256 * 1024;
const MAX_DECK_JSON_BYTES = 4 * 1024 * 1024;
const MAX_IMG_BYTES = 8 * 1024 * 1024;
const MAX_DECK_TRACK_BYTES = 32 * 1024 * 1024;
const DECK_ART_TYPES = {
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};
const DECK_TRACK_TYPES = {
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};
const CTRL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/g;

function cleanProfileText(raw, maxLen) {
  if (typeof raw !== 'string') return null;
  const s = raw.replace(CTRL_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  return s.slice(0, maxLen);
}

export function isInside(rootReal, targetReal) {
  const r = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const t = process.platform === 'win32' ? targetReal.toLowerCase() : targetReal;
  const prefix = r.endsWith(sep) ? r : r + sep;
  return t.startsWith(prefix);
}

function resolveDir(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const real = realpathSync(raw.trim());
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function containedFile(rootReal, candidate, maxBytes) {
  if (!rootReal) return null;
  try {
    const real = realpathSync(candidate);
    if (!isInside(rootReal, real)) return null;
    const st = statSync(real);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    return { file: real, size: st.size };
  } catch {
    return null;
  }
}

function readContainedFile(rootReal, candidate, maxBytes) {
  if (!rootReal) return null;
  let fd;
  try {
    const real = realpathSync(candidate);
    if (!isInside(rootReal, real)) return null;
    const st0 = statSync(real);
    if (!st0.isFile() || st0.size <= 0 || st0.size > maxBytes) return null;
    fd = openSync(real, 'r');
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(Math.max(st.size, 4096), 64 * 1024));
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    if (total <= 0) return null;
    return { bytes: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total) };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function hasImage(rootReal, baseNoExt) {
  for (const [ext] of IMAGE_EXTS) {
    if (containedFile(rootReal, baseNoExt + ext, MAX_IMG_BYTES)) return true;
  }
  return false;
}

function readImage(rootReal, baseNoExt) {
  for (const [ext, type] of IMAGE_EXTS) {
    const found = readContainedFile(rootReal, baseNoExt + ext, MAX_IMG_BYTES);
    if (found) return { type, bytes: found.bytes };
  }
  return null;
}

export function makeTheme(cfg = {}, deps = {}) {
  const rawDir = deps.themeDir !== undefined ? deps.themeDir
    : cfg.theme_dir !== undefined ? cfg.theme_dir
    : cfg.themeDir !== undefined ? cfg.themeDir
    : null;
  const root = () => resolveDir(rawDir);

  function readStyle() {
    const r = root();
    const f = readContainedFile(r, r ? join(r, 'style.css') : '', MAX_CSS_BYTES);
    return f ? { type: 'text/css; charset=utf-8', bytes: f.bytes } : null;
  }

  function hasStyle() {
    const r = root();
    return Boolean(r && containedFile(r, join(r, 'style.css'), MAX_CSS_BYTES));
  }

  function readBackdrop() {
    const r = root();
    if (!r) return null;
    return readImage(r, join(r, 'backdrop'));
  }

  function hasBackdrop() {
    const r = root();
    return Boolean(r && hasImage(r, join(r, 'backdrop')));
  }

  function readSeatPortrait(seat) {
    const name = String(seat || '');
    if (!SAFE_NAME_RE.test(name)) return null;
    const r = root();
    if (!r) return null;
    const seatsRoot = resolveDir(join(r, 'seats'));
    if (!seatsRoot || !isInside(r, seatsRoot)) return null;
    return readImage(seatsRoot, join(seatsRoot, name));
  }

  function hasSeatPortrait(seat) {
    const name = String(seat || '');
    if (!SAFE_NAME_RE.test(name)) return false;
    const r = root();
    if (!r) return false;
    const seatsRoot = resolveDir(join(r, 'seats'));
    if (!seatsRoot || !isInside(r, seatsRoot)) return false;
    return hasImage(seatsRoot, join(seatsRoot, name));
  }

  function readSeatClassicPortrait(seat) {
    const name = String(seat || '');
    if (!SAFE_NAME_RE.test(name)) return null;
    const r = root();
    if (!r) return null;
    const classicRoot = resolveDir(join(r, 'classic'));
    if (!classicRoot || !isInside(r, classicRoot)) return null;
    return readImage(classicRoot, join(classicRoot, name));
  }

  function hasSeatClassicPortrait(seat) {
    const name = String(seat || '');
    if (!SAFE_NAME_RE.test(name)) return false;
    const r = root();
    if (!r) return false;
    const classicRoot = resolveDir(join(r, 'classic'));
    if (!classicRoot || !isInside(r, classicRoot)) return false;
    return hasImage(classicRoot, join(classicRoot, name));
  }

  function readCrewProfiles() {
    const out = new Map();
    const r = root();
    if (!r) return out;
    const f = readContainedFile(r, join(r, 'crew.json'), MAX_JSON_BYTES);
    if (!f) return out;
    let raw;
    try {
      raw = JSON.parse(f.bytes.toString('utf8'));
    } catch {
      return out;
    }
    if (!raw || typeof raw !== 'object') return out;
    const addEntry = (seatName, info) => {
      const name = String(seatName || '').trim();
      if (!SAFE_NAME_RE.test(name) || !info || typeof info !== 'object' || Array.isArray(info)) return;
      const deck = cleanProfileText(info.deck, 60);
      const role = cleanProfileText(info.role, 140);
      const bio = cleanProfileText(info.bio, 300);
      const pronouns = cleanProfileText(info.pronouns, 40);
      if (!deck && !role && !bio && !pronouns) return;
      out.set(name, { deck, role, bio, pronouns });
    };
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (item && typeof item === 'object') addEntry(item.seat, item);
      }
      return out;
    }
    const bag = raw.seats && typeof raw.seats === 'object' && !Array.isArray(raw.seats) ? raw.seats : raw;
    for (const [k, v] of Object.entries(bag)) addEntry(k, v);
    return out;
  }

  function readAudioChapters(sha256) {
    const key = String(sha256 || '').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(key)) return null;
    const r = root();
    if (!r) return null;
    const f = readContainedFile(r, join(r, 'chapters.json'), MAX_JSON_BYTES);
    if (!f) return null;
    let raw;
    try {
      raw = JSON.parse(f.bytes.toString('utf8'));
    } catch {
      return null;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const bag = raw.recordings && typeof raw.recordings === 'object' && !Array.isArray(raw.recordings) ? raw.recordings : raw;
    const list = bag[key];
    if (!Array.isArray(list) || !list.length || list.length > 200) return null;
    const out = [];
    for (const ch of list) {
      if (!ch || typeof ch !== 'object' || Array.isArray(ch)) return null;
      if (typeof ch.start !== 'number' || !Number.isFinite(ch.start) || ch.start < 0) return null;
      if (typeof ch.end !== 'number' || !Number.isFinite(ch.end) || ch.end <= ch.start) return null;
      const seat = typeof ch.seat === 'string' && ch.seat.trim() ? ch.seat.trim().slice(0, 100) : null;
      out.push({ seat, start: ch.start, end: ch.end });
    }
    return out;
  }

  let deckCache = { file: null, mtimeMs: -1, size: -1, parsed: null, badKey: null };

  function readDeckConfig() {
    const r = root();
    if (!r) {
      deckCache = { file: null, mtimeMs: -1, size: -1, parsed: null, badKey: null };
      return null;
    }
    const deckRoot = resolveDir(join(r, 'deck'));
    if (!deckRoot || !isInside(r, deckRoot)) {
      deckCache = { file: null, mtimeMs: -1, size: -1, parsed: null, badKey: null };
      return null;
    }
    const candidate = join(deckRoot, 'deck.json');
    let real, st;
    try {
      real = realpathSync(candidate);
      if (!isInside(deckRoot, real)) return null;
      st = statSync(real);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_DECK_JSON_BYTES) {
        deckCache = { file: null, mtimeMs: -1, size: -1, parsed: null, badKey: null };
        return null;
      }
    } catch {
      deckCache = { file: null, mtimeMs: -1, size: -1, parsed: null, badKey: null };
      return null;
    }
    if (deckCache.parsed && deckCache.file === real && deckCache.mtimeMs === st.mtimeMs && deckCache.size === st.size) {
      return deckCache.parsed;
    }
    const key = `${real}:${st.mtimeMs}:${st.size}`;
    const f = readContainedFile(deckRoot, candidate, MAX_DECK_JSON_BYTES);
    if (!f) return deckCache.parsed;
    let raw;
    try {
      raw = JSON.parse(f.bytes.toString('utf8'));
    } catch (err) {
      if (deckCache.badKey !== key) {
        deckCache.badKey = key;
        console.error('[muster] deck.json parse failed; keeping previous valid deck:', err.message);
      }
      return deckCache.parsed;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.rooms) || !raw.rooms.length) {
      if (deckCache.badKey !== key) {
        deckCache.badKey = key;
        console.error('[muster] deck.json invalid (missing rooms array); keeping previous valid deck');
      }
      return deckCache.parsed;
    }
    deckCache = { file: real, mtimeMs: st.mtimeMs, size: st.size, parsed: raw, badKey: null };
    return raw;
  }

  function hasDeck() {
    return Boolean(readDeckConfig());
  }

  function readDeckArt(index) {
    if (!Number.isInteger(index) || index < 0) return null;
    const cfg = readDeckConfig();
    if (!cfg || !Array.isArray(cfg.art) || index >= cfg.art.length) return null;
    const entry = cfg.art[index];
    const fname = typeof entry === 'string' ? entry : (entry && typeof entry.file === 'string' ? entry.file : '');
    if (!SAFE_NAME_RE.test(fname)) return null;
    const dot = fname.lastIndexOf('.');
    const ext = dot >= 0 ? fname.slice(dot).toLowerCase() : '';
    const type = DECK_ART_TYPES[ext];
    if (!type) return null;
    const r = root();
    if (!r) return null;
    const artRoot = resolveDir(join(r, 'deck', 'art'));
    if (!artRoot || !isInside(r, artRoot)) return null;
    const f = readContainedFile(artRoot, join(artRoot, fname), MAX_IMG_BYTES);
    return f ? { type, bytes: f.bytes } : null;
  }

  function readDeckTrack(index) {
    if (!Number.isInteger(index) || index < 0) return null;
    const cfg = readDeckConfig();
    if (!cfg || !Array.isArray(cfg.tracks) || index >= cfg.tracks.length) return null;
    const entry = cfg.tracks[index];
    const fname = entry && typeof entry.file === 'string' ? entry.file : '';
    if (!SAFE_NAME_RE.test(fname)) return null;
    const dot = fname.lastIndexOf('.');
    const ext = dot >= 0 ? fname.slice(dot).toLowerCase() : '';
    const type = DECK_TRACK_TYPES[ext];
    if (!type) return null;
    const r = root();
    if (!r) return null;
    const tracksRoot = resolveDir(join(r, 'deck', 'tracks'));
    if (!tracksRoot || !isInside(r, tracksRoot)) return null;
    const f = containedFile(tracksRoot, join(tracksRoot, fname), MAX_DECK_TRACK_BYTES);
    return f ? { file: f.file, size: f.size, type, ext, idx: index } : null;
  }

  return {
    hasStyle,
    readStyle,
    hasBackdrop,
    readBackdrop,
    hasSeatPortrait,
    readSeatPortrait,
    hasSeatClassicPortrait,
    readSeatClassicPortrait,
    readCrewProfiles,
    readAudioChapters,
    hasDeck,
    readDeckConfig,
    readDeckArt,
    readDeckTrack,
  };
}
