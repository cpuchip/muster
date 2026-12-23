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
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';

const SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const IMAGE_EXTS = [
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
];
const MAX_CSS_BYTES = 256 * 1024;
const MAX_IMG_BYTES = 8 * 1024 * 1024;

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

function findImage(rootReal, baseNoExt) {
  for (const [ext, type] of IMAGE_EXTS) {
    const found = containedFile(rootReal, baseNoExt + ext, MAX_IMG_BYTES);
    if (found) return { ...found, type };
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
    const f = containedFile(r, r ? join(r, 'style.css') : '', MAX_CSS_BYTES);
    if (!f) return null;
    try {
      return { type: 'text/css; charset=utf-8', bytes: readFileSync(f.file) };
    } catch {
      return null;
    }
  }

  function hasStyle() {
    const r = root();
    return Boolean(r && containedFile(r, join(r, 'style.css'), MAX_CSS_BYTES));
  }

  function readBackdrop() {
    const r = root();
    if (!r) return null;
    return findImage(r, join(r, 'backdrop'));
  }

  function hasBackdrop() {
    return Boolean(readBackdrop());
  }

  function readSeatPortrait(seat) {
    const name = String(seat || '');
    if (!SAFE_NAME_RE.test(name)) return null;
    const r = root();
    if (!r) return null;
    const seatsRoot = resolveDir(join(r, 'seats'));
    if (!seatsRoot || !isInside(r, seatsRoot)) return null;
    return findImage(seatsRoot, join(seatsRoot, name));
  }

  function hasSeatPortrait(seat) {
    return Boolean(readSeatPortrait(seat));
  }

  return { hasStyle, readStyle, hasBackdrop, readBackdrop, hasSeatPortrait, readSeatPortrait };
}
