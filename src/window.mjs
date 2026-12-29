/* window.mjs: live read-only Galaxy Bridge Window (/window and /api/bridge/galaxy).
 *
 * Pure data assembly from Muster's in-memory ticket state plus optional local sky/window
 * configuration from theme_dir (realpath-contained, mtime-cached, graceful empty fallback).
 * Zero house project names, zero station code, zero write actions.
 */
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { apply, asksOf, isDeferred, newStore, OPEN } from './state.mjs';
import { isInside } from './theme.mjs';

export const WINDOW_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";

const MAX_SKY_BYTES = 16 * 1024 * 1024;
const MAX_CFG_BYTES = 64 * 1024;
const MAX_DUST_POINTS = 60_000;
const RGB_RE = /^\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*$/;
const REF_RE = /\b([TEAD]\d+)\b/g;

export const DEFAULT_PALETTE = [
  '255,214,140',
  '200,180,255',
  '150,225,225',
  '255,190,215',
  '255,240,205',
  '190,205,255',
  '170,200,255',
  '255,178,150',
  '180,235,185',
  '225,225,225',
];

/* Counted red-ring radius on the glass: base 4.3*u when nothing stands still behind it,
 * growing linearly as counted downstream open tickets wait on it. */
export function redRingRadius(holdsCount, u = 1) {
  const n = Number.isFinite(holdsCount) && holdsCount > 0 ? holdsCount : 0;
  return (n > 0 ? 5 + 1.3 * n : 4.3) * u;
}

/* Honest notice in the status subline for open jobs not plotted as stars; empty string at 0. */
export function formatHoldNotice(count) {
  const n = Number.isInteger(count) && count > 0 ? count : 0;
  return n > 0 ? `${n} more not shown as stars` : '';
}

/* Desktop popover placement: keeps #tip inside the viewport and strictly left of an open #drawer. */
export function placeTipRect({ starX, starY, cx, W, H, tipW, tipH, drawerLeft = null }) {
  const maxRight = Number.isFinite(drawerLeft) ? Math.max(28 + tipW, drawerLeft - 12) : W - 28;
  const lx = starX < cx ? starX + 26 : starX - tipW - 26;
  const ly = starY - 30;
  return {
    left: Math.max(28, Math.min(maxRight - tipW, lx)),
    top: Math.max(82, Math.min(H - tipH - 96, ly)),
  };
}

/* Pure deterministic galaxy layout shared directly with WINDOW_JS (no duplicate client copy).
 * - Each star draws random offsets strictly from its own ticket id, never from list order.
 * - Arm angles use coarse power-of-two buckets on pre-week project counts so mid-week arrivals
 *   do not turn existing arms; brand-new projects added mid-week stand at the rim until Monday.
 * - Radial progress scales against weekStart (Monday 00:00 in the board's local zone), leaving
 *   a rim band for the running week so the sky stays still all week and steps once on Monday. */
export function computeGalaxyLayout(snap) {
  const hashStr = (str) => {
    let h = 2166136261;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  };
  const makeRng = (seed) => {
    let a = (seed >>> 0) || 1;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  const armBucket = (n) => {
    const v = Number.isFinite(n) && n > 0 ? n : 0;
    if (v <= 16) return 16;
    let b = 16;
    while (b < v && b < 1048576) b *= 2;
    return b;
  };

  const order = Array.isArray(snap.order) ? snap.order : [];
  const labels = snap.labels && typeof snap.labels === 'object' ? snap.labels : {};
  const hues = snap.hues && typeof snap.hues === 'object' ? snap.hues : {};
  const hideLabels = Array.isArray(snap.hideLabels) ? snap.hideLabels : ['Intake'];
  const decidedWeek = Array.isArray(snap.decidedWeek) ? snap.decidedWeek : [];
  const freshMedia = Array.isArray(snap.freshMedia) ? snap.freshMedia : [];
  const blockedJobs = Array.isArray(snap.blockedJobs) ? snap.blockedJobs : [];
  const undrawnJobs = Array.isArray(snap.undrawnJobs) ? snap.undrawnJobs : blockedJobs;
  const rows = Array.isArray(snap.T) ? snap.T : [];

  const cnt = {};
  for (const t of rows) cnt[t[0]] = (cnt[t[0]] || 0) + 1;

  const estList = Array.isArray(snap.armEstablished)
    ? snap.armEstablished.filter((p) => order.includes(p))
    : order;
  const estSet = new Set(estList);
  const armCounts = snap.armCounts && typeof snap.armCounts === 'object' ? snap.armCounts : {};

  const base = {};
  const wide = {};
  let a0 = 0;
  const tot = estList.reduce((s, p) => s + Math.sqrt(armBucket(armCounts[p] || 0)) + 3, 0);
  if (tot > 0) {
    for (const p of estList) {
      const w = ((Math.sqrt(armBucket(armCounts[p] || 0)) + 3) / tot) * Math.PI * 2;
      base[p] = a0 + w / 2;
      wide[p] = w;
      a0 += w;
    }
  }
  // Projects opened during the running week sit deterministically at the rim without turning established arms.
  for (const p of order) {
    if (estSet.has(p)) continue;
    base[p] = (hashStr('arm:' + p) / 4294967296) * Math.PI * 2;
    wide[p] = Math.PI / 8;
  }

  const weekStart = Number.isFinite(snap.weekStart) ? snap.weekStart : (snap.now || 0);
  const weekEndH = (weekStart - (snap.t0 || 0)) / 36e5;
  const r0 = 0.13;
  const rWeek = 0.84;
  const rWeekRim = 0.90;
  const at = (p, r, sp) => {
    const bp = Object.prototype.hasOwnProperty.call(base, p) ? base[p] : 0;
    const wp = Object.prototype.hasOwnProperty.call(wide, p) ? wide[p] : Math.PI * 2;
    const th = bp + 2.5 * Math.log(Math.max(r, 0.06) / 0.13) + sp * wp;
    return [r * Math.cos(th), r * Math.sin(th)];
  };
  const radialFor = (h, noise, isNewProj) => {
    if (isNewProj) {
      return rWeek + (rWeekRim - rWeek) * Math.min(1, Math.max(0, h / 168)) + noise * 0.012;
    }
    if (weekEndH > 0 && h <= weekEndH) {
      return r0 + (rWeek - r0) * Math.pow(Math.min(1, Math.max(0, h / weekEndH)), 0.85) + noise * 0.018;
    }
    const sinceMonH = weekEndH > 0 ? Math.max(0, h - weekEndH) : Math.max(0, h);
    return rWeek + (rWeekRim - rWeek) * Math.min(1, sinceMonH / 168) + noise * 0.012;
  };

  const dust = [];
  const rawD = snap.D && typeof snap.D === 'object' ? snap.D : {};
  for (const p of order) {
    const arr = rawD[p];
    if (!Array.isArray(arr)) continue;
    const dRng = makeRng(hashStr('dust:' + p));
    const dGs = () => (dRng() + dRng() + dRng() + dRng() - 2) / 1.1;
    const spread = arr.length > 4000 ? 0.34 : 0.3;
    const isNewProj = !estSet.has(p);
    for (const h of arr) {
      const q = at(p, radialFor(h, dGs(), isNewProj), dGs() * spread);
      dust.push([q[0], q[1], p]);
    }
  }

  const stars = rows.filter((t) => t[1] < 4).map((t) => {
    const [p, k, h, id, title, asks, holds, holdIds] = t;
    const rng = makeRng(hashStr('star:' + id));
    const s = 0.75 + rng() * 0.5;
    const ph = rng() * 6.3;
    const rNoise = (rng() + rng() + rng() + rng() - 2) / 1.1;
    const aNoise = (rng() + rng() + rng() + rng() - 2) / 1.1;
    const rimAngle = (rng() - 0.5) * 0.72;
    const rimRad = rng();
    const isNewProj = !estSet.has(p);
    let q;
    if (k === 0) {
      q = at(p, radialFor(h, rNoise, isNewProj), aNoise * 0.27);
    } else if (k === 1) {
      q = at(p, 1.0 + 0.04 * rimRad, rimAngle);
    } else if (k === 2) {
      q = at(p, 0.92 + 0.04 * rimRad, rimAngle * 0.88 + 0.05);
    } else {
      q = at(p, 1.09 + 0.06 * rimRad, rimAngle);
    }
    return {
      x: q[0], y: q[1], X: 0, Y: 0, k, p, id, t: title,
      asks: Array.isArray(asks) ? asks : [],
      holds: Array.isArray(holds) ? holds : [],
      holdIds: Array.isArray(holdIds) ? holdIds : [],
      s,
      ph,
    };
  });

  return {
    order,
    labels,
    hues,
    hideLabels,
    cnt,
    base,
    wide,
    dust,
    stars,
    decidedWeek,
    freshMedia,
    blockedJobs,
    undrawnJobs,
  };
}

function parseColorTriple(raw) {
  if (typeof raw !== 'string') return null;
  const m = RGB_RE.exec(raw);
  if (!m) return null;
  const r = Number(m[1]);
  const g = Number(m[2]);
  const b = Number(m[3]);
  if (r > 255 || g > 255 || b > 255) return null;
  return `${r},${g},${b}`;
}

function cleanLabel(raw) {
  if (typeof raw !== 'string' || !raw.isWellFormed()) return '';
  return raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim().slice(0, 60);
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

function readContainedJson(rootReal, fileName, maxBytes, cache) {
  if (!rootReal) return null;
  try {
    const candidate = join(rootReal, fileName);
    const real = realpathSync(candidate);
    if (!isInside(rootReal, real)) return null;
    const st = statSync(real);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    if (cache.path === real && cache.mtimeMs === st.mtimeMs && cache.size === st.size) {
      return cache.value;
    }
    const parsed = JSON.parse(readFileSync(real, 'utf8'));
    cache.path = real;
    cache.mtimeMs = st.mtimeMs;
    cache.size = st.size;
    cache.value = parsed;
    return parsed;
  } catch {
    return null;
  }
}

function readDirectJson(filePath, maxBytes, cache) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  try {
    const real = realpathSync(filePath.trim());
    const st = statSync(real);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    if (cache.path === real && cache.mtimeMs === st.mtimeMs && cache.size === st.size) {
      return cache.value;
    }
    const parsed = JSON.parse(readFileSync(real, 'utf8'));
    cache.path = real;
    cache.mtimeMs = st.mtimeMs;
    cache.size = st.size;
    cache.value = parsed;
    return parsed;
  } catch {
    return null;
  }
}

function sanitizeSky(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { t0: null, D: {} };
  const t0 = typeof raw.t0 === 'number' && Number.isFinite(raw.t0) && raw.t0 > 0 ? Math.round(raw.t0) : null;
  const D = {};
  if (raw.D && typeof raw.D === 'object' && !Array.isArray(raw.D)) {
    let total = 0;
    for (const [k, arr] of Object.entries(raw.D)) {
      const name = cleanLabel(k);
      if (!name || !Array.isArray(arr)) continue;
      const pts = [];
      for (const v of arr) {
        if (total >= MAX_DUST_POINTS) break;
        if (typeof v === 'number' && Number.isFinite(v)) {
          pts.push(Math.round(v * 10) / 10);
          total += 1;
        }
      }
      if (pts.length) D[name] = pts;
    }
  }
  return { t0, D };
}

function sanitizeWindowCfg(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { order: [], labels: {}, hues: {}, hideLabels: null };
  }
  const order = Array.isArray(raw.order)
    ? raw.order.map(cleanLabel).filter(Boolean).slice(0, 64)
    : [];
  const labels = {};
  if (raw.labels && typeof raw.labels === 'object' && !Array.isArray(raw.labels)) {
    for (const [k, v] of Object.entries(raw.labels)) {
      const key = cleanLabel(k);
      const val = cleanLabel(v);
      if (key && val) labels[key] = val;
    }
  }
  const hues = {};
  if (raw.hues && typeof raw.hues === 'object' && !Array.isArray(raw.hues)) {
    for (const [k, v] of Object.entries(raw.hues)) {
      const key = cleanLabel(k);
      const rgb = parseColorTriple(v);
      if (key && rgb) hues[key] = rgb;
    }
  }
  const hideLabels = Array.isArray(raw.hideLabels)
    ? raw.hideLabels.map(cleanLabel).filter(Boolean).slice(0, 32)
    : null;
  return { order, labels, hues, hideLabels };
}

export function makeWindowAssets(cfg = {}, deps = {}) {
  const rawThemeDir = deps.themeDir !== undefined ? deps.themeDir
    : cfg.theme_dir !== undefined ? cfg.theme_dir
    : cfg.themeDir !== undefined ? cfg.themeDir
    : null;
  const winCfg = cfg.window && typeof cfg.window === 'object' && !Array.isArray(cfg.window) ? cfg.window : {};
  const explicitSkyFile = typeof deps.windowSkyFile === 'string' ? deps.windowSkyFile
    : typeof winCfg.skyFile === 'string' ? winCfg.skyFile
    : typeof cfg.window_sky_file === 'string' ? cfg.window_sky_file
    : null;

  const skyCache = { path: null, mtimeMs: -1, size: -1, value: null };
  const cfgCache = { path: null, mtimeMs: -1, size: -1, value: null };
  const staticCfg = sanitizeWindowCfg(winCfg);

  return {
    read() {
      const themeRoot = resolveDir(rawThemeDir);
      const rawSky = explicitSkyFile
        ? readDirectJson(explicitSkyFile, MAX_SKY_BYTES, skyCache)
        : readContainedJson(themeRoot, 'sky.json', MAX_SKY_BYTES, skyCache);
      const sky = sanitizeSky(rawSky);

      const rawFileCfg = readContainedJson(themeRoot, 'window.json', MAX_CFG_BYTES, cfgCache);
      const fileCfg = sanitizeWindowCfg(rawFileCfg);

      return {
        t0: sky.t0,
        D: sky.D,
        order: fileCfg.order.length ? fileCfg.order : staticCfg.order,
        labels: { ...staticCfg.labels, ...fileCfg.labels },
        hues: { ...staticCfg.hues, ...fileCfg.hues },
        hideLabels: fileCfg.hideLabels !== null ? fileCfg.hideLabels
          : staticCfg.hideLabels !== null ? staticCfg.hideLabels
          : ['Intake'],
      };
    },
  };
}

function undrawnKindOf(t, at) {
  if (!t) return null;
  if (t.state === 'blocked') return 'hold';
  if (t.state === 'needs_lead') return 'lead';
  if (t.state === 'needs_foreman') return 'foreman';
  if (t.state === 'failed') return 'failed';
  if (t.state === 'needs_human') {
    const humanAsks = asksOf(t).filter((a) => a.to === 'human');
    if (humanAsks.length > 0 && humanAsks.every((a) => isDeferred(a, at))) return 'deferred';
  }
  return null;
}

/* Find the timestamp of the event that put ticket `t` into its current undrawn category,
 * strictly from the ticket's own event log without adding any field to the folded state. */
function enteredUndrawnAt(app, t, targetKind, at) {
  const evs = app.store && typeof app.store.eventsOf === 'function' ? app.store.eventsOf(t.id) : [];
  if (!evs.length) return Number.isFinite(t.opened) ? t.opened : (t.updated || 0);
  const mini = newStore();
  let prevKind = null;
  let enteredAt = null;
  for (const e of evs) {
    try {
      apply(mini, e);
    } catch {
      continue;
    }
    const cur = mini.tickets.get(t.id);
    const curKind = undrawnKindOf(cur, at);
    if (curKind === targetKind && prevKind !== targetKind) {
      enteredAt = e.at;
    }
    prevKind = curKind;
  }
  if (Number.isFinite(enteredAt)) return enteredAt;
  if (targetKind === 'deferred') {
    const times = asksOf(t)
      .filter((a) => a.to === 'human' && a.deferred && Number.isFinite(a.deferred.at))
      .map((a) => a.deferred.at);
    if (times.length) return Math.min(...times);
  }
  return Number.isFinite(t.opened) ? t.opened : (t.updated || 0);
}

export function buildGalaxySnapshot(app, { now = Date.now(), humanName = '', assets = null } = {}) {
  const at = Number.isFinite(now) ? Math.round(now) : Date.now();
  const loaded = assets ? assets.read() : { t0: null, D: {}, order: [], labels: {}, hues: {}, hideLabels: ['Intake'] };
  const allTickets = [...app.S.tickets.values()];
  const wc = typeof app.weekClock === 'function' ? app.weekClock(at) : { weekStart: at, isMonday: false };

  // Galaxy origin t0: prefer sky.json t0 when present, else 1h before earliest ticket open time
  // (never dependent on `at`, so quiet ticks produce a stable ETag and answer 304 Not Modified).
  let earliest = Infinity;
  for (const t of allTickets) {
    if (Number.isFinite(t.opened) && t.opened < earliest) earliest = t.opened;
  }
  const fallbackT0 = Number.isFinite(earliest) ? earliest - 3600_000 : 0;
  const t0 = loaded.t0 !== null ? loaded.t0 : fallbackT0;

  // Identify active waiting-for-human tickets (needs_human with at least one non-deferred human ask).
  const activeAsksByTicket = new Map();
  const waitSet = new Set();
  const askToTicket = new Map();
  const epicToTicket = new Map();

  for (const t of allTickets) {
    if (t.epic === true) epicToTicket.set('E' + t.id.slice(1), t.id);
    if (t.state === 'needs_human') {
      const openHumanAsks = asksOf(t).filter((a) => a.to === 'human' && !isDeferred(a, at));
      if (openHumanAsks.length > 0) {
        waitSet.add(t.id);
        activeAsksByTicket.set(t.id, openHumanAsks);
        for (const a of openHumanAsks) askToTicket.set(a.id, t.id);
      }
    }
  }

  // Real-ties-only blocker counter: inspects ONLY t.blockedBy and ticket/ask refs inside t.blocked
  // on open tickets that are not themselves waiting on the human. Never reads title, why, notes, relates, or history.
  const holdsByWait = new Map();
  for (const t of allTickets) {
    if (!OPEN.has(t.state)) continue;
    if (waitSet.has(t.id)) continue;

    const refs = new Set();
    if (Array.isArray(t.blockedBy)) {
      for (const b of t.blockedBy) {
        if (typeof b === 'string' && b) refs.add(b);
      }
    }
    if (typeof t.blocked === 'string' && t.blocked) {
      REF_RE.lastIndex = 0;
      let m;
      while ((m = REF_RE.exec(t.blocked)) !== null) refs.add(m[1]);
    }

    for (const ref of refs) {
      const targetId = askToTicket.get(ref) || epicToTicket.get(ref) || ref;
      if (waitSet.has(targetId)) {
        let set = holdsByWait.get(targetId);
        if (!set) { set = new Set(); holdsByWait.set(targetId, set); }
        set.add(t.id);
      }
    }
  }

  const byId = new Map(allTickets.map((t) => [t.id, t]));
  const hours = (ms) => Math.round(((ms - t0) / 36e5) * 10) / 10;

  const T = [];
  const preWeekCounts = {};
  for (const t of allTickets) {
    const proj = t.project || 'General';
    if (Number.isFinite(t.opened) && t.opened < wc.weekStart) {
      preWeekCounts[proj] = (preWeekCounts[proj] || 0) + 1;
    }
    if (t.state === 'canceled') continue;
    let k = 4;
    if (t.state === 'checked_done') k = 0;
    else if (t.state === 'claimed' || t.state === 'claimed_done') k = 1;
    else if (waitSet.has(t.id)) k = 2;
    else if (t.state === 'queued') k = 3;

    const asks = k === 2
      ? (activeAsksByTicket.get(t.id) || []).map((a) => [a.id, a.ready_for || null])
      : [];

    const heldIdsRaw = [...(holdsByWait.get(t.id) || [])];
    const heldPairs = heldIdsRaw
      .map((hid) => ({ id: hid, title: byId.get(hid)?.title || hid }))
      .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id, 'en', { numeric: true }));

    // For finished stars, anchor to check/done time so later post-close notes do not shift the star.
    const starMs = k === 0
      ? (Number.isFinite(t.lastCheck?.at) ? t.lastCheck.at : (Number.isFinite(t.doneNote?.at) ? t.doneNote.at : (Number.isFinite(t.updated) ? t.updated : at)))
      : (Number.isFinite(t.updated) ? t.updated : at);

    T.push([
      proj,
      k,
      hours(starMs),
      t.id,
      t.title || t.id,
      asks,
      heldPairs.map((x) => x.title),
      heldPairs.map((x) => x.id),
    ]);
  }

  // Deterministic arm order, display labels, and starlight RGB hues (100% data-driven).
  const cfgProjectOrder = Array.isArray(app.cfg?.projectOrder) ? app.cfg.projectOrder : [];
  const discovered = new Set();
  for (const p of app.S.projects.keys()) discovered.add(p);
  for (const row of T) discovered.add(row[0]);
  for (const p of Object.keys(preWeekCounts)) discovered.add(p);
  for (const p of Object.keys(loaded.D)) discovered.add(p);

  const order = [];
  const seen = new Set();
  const pushOrder = (p) => {
    if (!p || seen.has(p)) return;
    seen.add(p);
    order.push(p);
  };
  for (const p of loaded.order) if (discovered.has(p)) pushOrder(p);
  for (const p of cfgProjectOrder) if (discovered.has(p)) pushOrder(p);
  for (const p of [...discovered].sort((a, b) => a.localeCompare(b))) pushOrder(p);

  // Established arms for this week: configured/dust arms or projects with tickets opened before weekStart.
  // Projects first opened during the running week sit at the rim until Monday 00:00 so existing arms do not turn.
  const loadedOrderSet = new Set(loaded.order);
  const cfgOrderSet = new Set(cfgProjectOrder);
  const armEstablished = [];
  const armCounts = {};
  for (const p of order) {
    const dustLen = Array.isArray(loaded.D[p]) ? loaded.D[p].length : 0;
    const preLen = preWeekCounts[p] || 0;
    if (preLen > 0 || dustLen > 0 || loadedOrderSet.has(p) || cfgOrderSet.has(p)) {
      armEstablished.push(p);
      armCounts[p] = preLen + dustLen;
    }
  }

  const labels = {};
  const hues = {};
  const estSet = new Set(armEstablished);
  const hueOrder = [...armEstablished, ...order.filter((p) => !estSet.has(p))];
  hueOrder.forEach((p, idx) => {
    labels[p] = loaded.labels[p] || p;
    hues[p] = loaded.hues[p] || DEFAULT_PALETTE[idx % DEFAULT_PALETTE.length];
  });

  // Live read-only drawers: decided alone (7 days) and unopened team media/reports.
  const ex = app.exceptions();
  const decidedWeek = (ex.calls || []).slice(0, 100).map((d) => ({
    id: d.approval || d.ticket.id,
    ticketId: d.ticket.id,
    project: d.ticket.project || 'General',
    by: d.by || '',
    under: d.under ? 'grant' : 'answered',
    choice: d.choice || '',
    what: d.what || d.ticket.title || d.ticket.id,
    note: d.note || '',
    at: d.at || 0,
    overturned: Boolean(d.overturned),
    href: `/t/${encodeURIComponent(d.ticket.id)}${d.approval ? '#' + encodeURIComponent(d.approval) : ''}`,
  }));

  const rawMedia = typeof app.unopenedMediaList === 'function' ? app.unopenedMediaList(humanName) : [];
  const freshMedia = rawMedia.slice(0, 60).map((m) => ({
    key: m.key,
    kind: m.kind,
    day: m.day,
    checkedAt: m.checkedAt,
    title: m.title,
    length: m.length || '',
    href: m.href,
  }));

  // Everything open that is not drawn as a star, plus failed: sorted longest-in-state first
  // using the ticket's own entry event (never last note/update).
  const oneLine = (s) => String(s ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  const KIND_ORDER = { hold: 0, lead: 1, foreman: 2, deferred: 3, failed: 4 };
  const undrawnJobs = [];
  for (const t of allTickets) {
    const kind = undrawnKindOf(t, at);
    if (!kind) continue;
    const since = enteredUndrawnAt(app, t, kind, at);
    let reason = '';
    if (kind === 'hold') {
      reason = oneLine(t.blocked);
    } else if (kind === 'lead') {
      reason = oneLine(asksOf(t).find((a) => a.to === 'lead')?.what || '');
    } else if (kind === 'foreman') {
      reason = oneLine(asksOf(t).find((a) => a.to === 'foreman')?.what || '');
    } else if (kind === 'deferred') {
      const a = asksOf(t).find((x) => x.to === 'human' && isDeferred(x, at));
      reason = oneLine(a?.deferred?.when || a?.deferred?.label || a?.what || '');
    } else if (kind === 'failed') {
      reason = oneLine(t.closedWhy || t.lastCheck?.evidence || '');
    }
    undrawnJobs.push({
      id: t.id,
      kind,
      project: t.project || 'General',
      title: t.title || t.id,
      reason,
      since,
      href: `/t/${encodeURIComponent(t.id)}`,
    });
  }
  undrawnJobs.sort((a, b) => (
    (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9)
    || (a.since - b.since)
    || a.id.localeCompare(b.id, 'en', { numeric: true })
  ));
  const blockedJobs = undrawnJobs.filter((x) => x.kind === 'hold');

  // Content fingerprint excludes `now` so unchanged ticks answer 304 Not Modified while X-Read-At stays fresh.
  const content = {
    t0,
    weekStart: wc.weekStart,
    isMonday: wc.isMonday,
    order,
    armEstablished,
    armCounts,
    labels,
    hues,
    hideLabels: loaded.hideLabels,
    T,
    D: loaded.D,
    decidedWeek,
    freshMedia,
    blockedJobs,
    undrawnJobs,
  };
  const digest = createHash('sha256').update(JSON.stringify(content)).digest('base64url').slice(0, 22);
  const etag = `"w-${digest}"`;

  return {
    etag,
    payload: {
      ok: true,
      seq: app.pageMark(),
      now: at,
      ...content,
    },
  };
}

export function windowPageHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>Bridge Window · muster</title>
<link rel="stylesheet" href="/window.css" />
</head>
<body>
<canvas id="c" role="img" aria-label="Out of the bridge window: a spiral galaxy of our work. Closer to the middle means finished longer ago. The same is in the lists below."></canvas>

<div id="hud-top">
  <div id="say">
    <div id="say-head" role="status" aria-live="polite">Reading the board…</div>
    <small id="say-sub"><span id="say-meta">Connecting to the board</span><span id="say-hold-wrap" hidden> · <button type="button" id="hold-link" class="hold-link" data-k="hold" aria-pressed="false"></button></span></small>
  </div>
</div>

<nav id="sill" aria-label="Bridge window controls">
  <button type="button" class="sill-btn r" data-k="2" aria-pressed="false"><b id="n2">0</b><span>waiting<br>for you</span></button>
  <button type="button" class="sill-btn w" data-k="1" aria-pressed="false"><b id="n1">0</b><span>being<br>worked on</span></button>
  <button type="button" class="sill-btn n" data-k="3" aria-pressed="false"><b id="n3">0</b><span>coming<br>next</span></button>
  <button type="button" class="sill-btn quiet" data-k="dec" aria-pressed="false"><b id="ndec">0</b><span>we <br>decided</span></button>
  <button type="button" class="sill-btn quiet" data-k="new" aria-pressed="false"><b id="nnew">0</b><span>new from <br>team</span></button>
</nav>

<section id="drawer" hidden aria-label="Bridge list">
  <header>
    <h2 id="drawer-title"></h2>
    <button type="button" id="drawer-close" aria-label="Close list">&times;</button>
  </header>
  <div id="drawer-body"></div>
</section>

<div id="tip" hidden role="dialog" aria-label="Selected star"></div>
<script src="/window.js" defer></script>
</body>
</html>
`;
}

export const WINDOW_CSS = `:root {
  --bg: #070911;
  --panel: rgba(12, 16, 29, 0.94);
  --card: rgba(20, 27, 46, 0.96);
  --ink: #f2ead9;
  --muted: #a9b2c6;
  --dim: #7b849b;
  --brass: #d9a45b;
  --brass-soft: rgba(217, 164, 91, 0.34);
  --red: #ff5b47;
  --red-soft: rgba(255, 91, 71, 0.2);
  --amber: #ffb64d;
  --amber-soft: rgba(255, 182, 77, 0.18);
  --teal: #6cd6c9;
  --teal-soft: rgba(108, 214, 201, 0.16);
  --line: rgba(255, 255, 255, 0.11);
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  height: 100%;
  background: var(--bg);
  color: var(--ink);
  font: 15px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  overflow: hidden;
}
button { font: inherit; color: inherit; cursor: pointer; }
canvas {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  display: block;
  touch-action: manipulation;
}

/* Top status strip inside the glass */
#hud-top {
  position: fixed;
  top: 24px;
  left: 50%;
  transform: translateX(-50%);
  width: min(760px, calc(100vw - 120px));
  text-align: center;
  pointer-events: none;
  z-index: 10;
}
#say {
  font: 600 20px/1.25 Georgia, "Times New Roman", serif;
  color: #fff5df;
  text-shadow: 0 2px 14px rgba(4, 6, 14, 0.95), 0 0 6px rgba(4, 6, 14, 0.9);
}
#say small {
  display: block;
  width: fit-content;
  max-width: 100%;
  margin: 5px auto 0;
  padding: 2px 10px;
  border-radius: 999px;
  font: 500 12.5px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  color: #b7bfd2;
  background: rgba(7, 10, 20, 0.56);
}
#hud-top.offline #say small {
  color: #ffd5cc;
  background: rgba(96, 22, 18, 0.88);
  border: 1px solid rgba(255, 91, 71, 0.65);
}
#say-hold-wrap[hidden] { display: none; }
.hold-link {
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  padding: 10px 8px;
  margin: -11px -4px;
  border: 0;
  background: transparent;
  color: #e6d4b3;
  font: inherit;
  border-radius: 8px;
  text-decoration: underline;
  text-decoration-color: rgba(217, 164, 91, 0.55);
  text-underline-offset: 2px;
}
.hold-link:hover,
.hold-link[aria-pressed="true"] {
  color: #fff2d4;
  background: rgba(217, 164, 91, 0.16);
}
.hold-link:focus-visible {
  outline: 2px solid var(--brass);
  outline-offset: -4px;
}

/* Bridge sill console at the bottom */
#sill {
  position: fixed;
  left: 50%;
  transform: translateX(-50%);
  bottom: 12px;
  z-index: 20;
  display: flex;
  align-items: stretch;
  gap: 10px;
  max-width: calc(100vw - 24px);
}
.sill-btn {
  min-width: 150px;
  min-height: 58px;
  padding: 7px 14px;
  border-radius: 12px;
  background: rgba(20, 18, 28, 0.92);
  border: 1px solid rgba(154, 120, 74, 0.45);
  display: flex;
  align-items: center;
  gap: 11px;
  text-align: left;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
  transition: border-color 0.15s ease, background 0.15s ease;
}
.sill-btn:hover,
.sill-btn[aria-pressed="true"] {
  border-color: var(--brass);
  background: rgba(34, 28, 44, 0.96);
}
.sill-btn b {
  font: 700 26px/1 Georgia, "Times New Roman", serif;
  min-width: 28px;
}
.sill-btn span {
  font-size: 13px;
  line-height: 1.22;
  color: #d6cebe;
}
.sill-btn.r b { color: var(--red); }
.sill-btn.w b { color: var(--amber); }
.sill-btn.n b { color: #a9b8dc; }
.sill-btn.quiet {
  min-width: 126px;
  border-color: rgba(255, 255, 255, 0.15);
  background: rgba(14, 18, 30, 0.88);
}
.sill-btn.quiet b { font-size: 21px; color: var(--teal); min-width: 20px; }

/* Side drawer over the glass */
#drawer {
  position: fixed;
  right: 32px;
  top: 78px;
  bottom: 88px;
  width: min(400px, calc(100vw - 32px));
  z-index: 30;
  background: var(--panel);
  border: 1px solid var(--brass-soft);
  border-radius: 14px;
  box-shadow: 0 22px 54px rgba(0, 0, 0, 0.65);
  backdrop-filter: blur(10px);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
#drawer[hidden] { display: none; }
#drawer header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 10px 8px 16px;
  border-bottom: 1px solid var(--line);
}
#drawer header h2 {
  margin: 0;
  font: 700 16px/1.2 Georgia, "Times New Roman", serif;
  color: #fff2d4;
}
#drawer-close {
  width: 44px;
  height: 44px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: var(--muted);
  font-size: 22px;
}
#drawer-close:hover { background: rgba(255, 255, 255, 0.08); color: #fff; }
#drawer-body {
  overflow-y: auto;
  padding: 10px 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.d-row {
  width: 100%;
  text-align: left;
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.d-row.click { cursor: pointer; }
.d-row.click:hover { border-color: var(--brass); }
.d-row.hot { border-color: rgba(255, 91, 71, 0.55); }
.d-title { font-size: 13.5px; }
.d-section-head {
  margin: 8px 2px 2px;
  font: 700 12.5px/1.2 Georgia, "Times New Roman", serif;
  color: #e6d4b3;
  letter-spacing: 0.02em;
}
.d-section-head:first-child { margin-top: 2px; }
.d-meta {
  display: flex;
  gap: 7px;
  flex-wrap: wrap;
  align-items: center;
  font-size: 12px;
  color: var(--muted);
}
.pill {
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  background: rgba(255, 255, 255, 0.09);
  color: var(--ink);
}
.pill.red { background: var(--red-soft); color: #ff9c8e; }
.pill.teal { background: var(--teal-soft); color: var(--teal); }
.pill.amber { background: var(--amber-soft); color: var(--amber); }

/* Anchored star popover card */
#tip {
  position: fixed;
  z-index: 35;
  width: min(350px, calc(100vw - 24px));
  background: var(--panel);
  border: 1.5px solid var(--brass);
  border-radius: 14px;
  padding: 13px 15px;
  box-shadow: 0 20px 48px rgba(0, 0, 0, 0.72);
  backdrop-filter: blur(10px);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
#tip[hidden] { display: none; }
.tip-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 8px;
}
.tip-title {
  margin: 4px 0 0;
  font-size: 15px;
  font-weight: 700;
  color: #fff;
}
.tip-x {
  min-width: 36px;
  min-height: 36px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.05);
  color: var(--muted);
  font-size: 18px;
}
.tip-holds {
  padding: 7px 9px;
  border-radius: 8px;
  background: var(--red-soft);
  border: 1px solid rgba(255, 91, 71, 0.4);
  color: #ffb6aa;
  font-size: 12.5px;
}
.btn-row { display: flex; gap: 7px; flex-wrap: wrap; align-items: center; }
.btn, a.btn {
  min-height: 38px;
  padding: 6px 12px;
  border-radius: 9px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(255, 255, 255, 0.07);
  color: var(--ink);
  font-size: 13px;
  font-weight: 700;
  text-decoration: none;
  display: inline-flex;
  align-items: center;
}
.btn.primary, a.btn.primary { background: #c9432f; border-color: #e35c47; color: #fff; }
.btn.teal, a.btn.teal { background: var(--teal-soft); border-color: rgba(108, 214, 201, 0.45); color: var(--teal); }
.tiny { font-size: 11.5px; color: var(--dim); }

@media (max-width: 900px) {
  #hud-top { top: 26px; width: calc(100vw - 44px); }
  #say { font-size: 16px; }
  #say small { font-size: 11.5px; }
  #sill {
    left: 8px;
    right: 8px;
    bottom: 8px;
    transform: none;
    flex-wrap: wrap;
    gap: 6px;
    max-width: none;
  }
  .sill-btn {
    min-width: 0;
    flex: 1 1 calc(33.33% - 6px);
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    gap: 2px;
    padding: 5px 4px;
    min-height: 54px;
  }
  .sill-btn b { font-size: 21px; min-width: 0; }
  .sill-btn span { font-size: 11px; }
  .sill-btn.quiet {
    flex: 1 1 calc(50% - 4px);
    flex-direction: row;
    gap: 7px;
    min-height: 44px;
    padding: 5px 10px;
  }
  .sill-btn.quiet b { font-size: 18px; }
  .sill-btn.quiet span { font-size: 12px; }
  .sill-btn.quiet span br { display: none; }
  #drawer {
    left: 8px;
    right: 8px;
    top: 84px;
    bottom: 120px;
    width: auto;
  }
  #tip {
    left: 8px !important;
    right: 8px !important;
    top: auto !important;
    bottom: 118px !important;
    width: auto !important;
    max-height: 46vh;
    overflow-y: auto;
  }
  .btn, a.btn, .tip-x { min-height: 44px; min-width: 44px; }
}
`;

export const WINDOW_JS = `(function () {
  'use strict';

  const POLL_MS = 30000;
  const AGE_TICK_MS = 10000;
  const WHERE = {
    decision: 'one tap',
    phone: 'on your phone',
    office: 'when you\\u2019re at your desk',
    quiet: 'in a quiet moment',
    setup: 'with a bit of setting up',
    time: 'when you have an evening',
  };

  let snap = null;
  let ORDER = [];
  let NAME = {};
  let HUE = {};
  let HIDE_LABELS = new Set(['Intake']);
  let cnt = {};
  let base = {};
  let wide = {};
  let dust = [];
  let ALL_STARS = [];
  let placedLabels = [];
  let decidedWeek = [];
  let freshMedia = [];
  let blockedJobs = [];
  let undrawnJobs = [];

  let activeDrawer = null;
  let selected = null;
  let hovered = null;
  let lastEtag = null;
  let lastReadAt = 0;
  let lastReadLocalMs = 0;
  let connState = 'loading'; // loading | live | offline | signed_out
  let pollTimer = null;
  let ageTimer = null;
  let rafId = null;
  let lastFrame = 0;
  let inFlight = false;
  let pollCount = 0;

  const c = document.getElementById('c');
  const ctx = c.getContext('2d');
  const hudTop = document.getElementById('hud-top');
  const sayHeadEl = document.getElementById('say-head');
  const sayMetaEl = document.getElementById('say-meta');
  const sayHoldWrap = document.getElementById('say-hold-wrap');
  const holdLinkBtn = document.getElementById('hold-link');
  const calmMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let W = 0, H = 0, R = 0, cx = 0, cy = 0, D = 1, ph = false;
  let bgCanvas = null, frameCanvas = null;

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
  const safeHref = (h) => (typeof h === 'string' && h.startsWith('/') && !h.startsWith('//') ? h : '/');
  const ofKind = (k) => ALL_STARS.filter((s) => s.k === k);
  const hotList = () => ofKind(2).filter((s) => s.holds.length > 0).sort((a, b) => b.holds.length - a.holds.length);
  const shortTitle = (s) => { const h = String(s || '').split(':')[0]; return h.includes(' ') ? h : String(s || ''); };
  const pillTitle = (s, maxLen) => {
    const base = shortTitle(s).trim();
    if (base.length <= maxLen) return base;
    const cut = base.slice(0, maxLen - 1);
    const sp = cut.lastIndexOf(' ');
    return (sp > maxLen * 0.55 ? cut.slice(0, sp) : cut).trimEnd() + '\\u2026';
  };
  const boardLink = (askId) => '/#' + encodeURIComponent(askId);
  const waitText = (s) => [...new Set((s.asks || []).map((q) => WHERE[q[1]]).filter(Boolean))].join(', ');
  const jobsWord = (n) => (n === 1 ? 'one other job' : n + ' other jobs');

  ${formatHoldNotice.toString()}

  ${redRingRadius.toString()}

  ${placeTipRect.toString()}

  ${computeGalaxyLayout.toString()}

  function hasMotion() {
    return !calmMotion && !document.hidden && (ofKind(1).length > 0 || hotList().length > 0);
  }

  function syncAnimation() {
    if (hasMotion()) {
      if (rafId === null) {
        lastFrame = 0;
        rafId = requestAnimationFrame(loop);
      }
    } else if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function fmtClock(ms) {
    if (!ms) return '';
    return new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  }

  function fmtAge(ms) {
    const sec = Math.max(0, Math.floor(ms / 1000));
    if (sec < 10) return 'just now';
    if (sec < 60) return sec + 's ago';
    const min = Math.floor(sec / 60);
    if (min < 60) return min + 'm ago';
    const hr = Math.floor(min / 60);
    return hr + 'h ago';
  }

  function computeLayout() {
    if (!snap) return;
    const layout = computeGalaxyLayout(snap);
    ORDER = layout.order;
    NAME = layout.labels;
    HUE = layout.hues;
    HIDE_LABELS = new Set(layout.hideLabels);
    cnt = layout.cnt;
    base = layout.base;
    wide = layout.wide;
    dust = layout.dust;
    ALL_STARS = layout.stars;
    decidedWeek = layout.decidedWeek;
    freshMedia = layout.freshMedia;
    blockedJobs = layout.blockedJobs;
    undrawnJobs = layout.undrawnJobs;
  }

  function Tproj(u, v) {
    const ca = Math.cos(-0.35), sa = Math.sin(-0.35);
    const y0 = v * (ph ? 1.18 : 0.58);
    return [cx + R * (u * ca - y0 * sa), cy + R * (u * sa + y0 * ca)];
  }

  function glow(g, X, Y, r, col, o) {
    const q = g.createRadialGradient(X, Y, 0, X, Y, r);
    q.addColorStop(0, 'rgba(' + col + ',' + o + ')');
    q.addColorStop(0.35, 'rgba(' + col + ',' + (o * 0.28) + ')');
    q.addColorStop(1, 'rgba(' + col + ',0)');
    g.fillStyle = q;
    g.beginPath();
    g.arc(X, Y, r, 0, Math.PI * 2);
    g.fill();
  }

  function makeSheet() {
    const b = document.createElement('canvas');
    b.width = c.width;
    b.height = c.height;
    const g = b.getContext('2d');
    g.scale(D, D);
    return [b, g];
  }

  function archPath(g, m) {
    const bottom = H - (ph ? 124 : 84) - m * 0.35;
    const top = m;
    const rad = Math.min(ph ? 46 : 138, (bottom - top) / 2);
    g.beginPath();
    g.moveTo(m, bottom);
    g.lineTo(m, top + rad);
    g.quadraticCurveTo(m, top, m + rad * 1.25, top);
    g.lineTo(W - m - rad * 1.25, top);
    g.quadraticCurveTo(W - m, top, W - m, top + rad);
    g.lineTo(W - m, bottom);
    g.quadraticCurveTo(W / 2, bottom + (ph ? 8 : 20), m, bottom);
  }

  function statusSubline(w1Count) {
    const age = lastReadLocalMs ? fmtAge(Date.now() - lastReadLocalMs) : '';
    const clock = lastReadAt ? fmtClock(lastReadAt) : '';
    if (connState === 'signed_out') {
      return lastReadAt
        ? 'Signed out \\u00b7 showing state read ' + clock + ' (' + age + '). Sign in again to refresh'
        : 'Signed out \\u00b7 sign in to read the board';
    }
    if (connState === 'offline') {
      return lastReadAt
        ? 'Board unreachable \\u00b7 showing state read ' + clock + ' (' + age + ')'
        : 'Board unreachable \\u00b7 could not read the board';
    }
    if (!snap) return 'Connecting to the board';
    const calmExtra = ofKind(2).length === 0 ? (w1Count + ' being worked on \\u00b7 ') : '';
    const mondayExtra = snap.isMonday ? ' \\u00b7 A new week. Last week\\u2019s stars have moved in.' : '';
    return 'Live \\u00b7 ' + calmExtra + 'read ' + clock + ' (' + age + ')' + mondayExtra;
  }

  function updateHud() {
    const w2 = ofKind(2), w1 = ofKind(1), w3 = ofKind(3);
    const setText = (el, val) => { if (el && el.textContent !== val) el.textContent = val; };
    setText(document.getElementById('n2'), String(w2.length));
    setText(document.getElementById('n1'), String(w1.length));
    setText(document.getElementById('n3'), String(w3.length));
    setText(document.getElementById('ndec'), String(decidedWeek.length));
    setText(document.getElementById('nnew'), String(freshMedia.length));

    hudTop.classList.toggle('offline', connState === 'offline' || connState === 'signed_out');
    hudTop.dataset.status = connState;
    hudTop.dataset.readAt = String(lastReadAt || 0);

    const hot = hotList();
    let headline = 'Reading the board\\u2026';
    if (snap) {
      if (!w2.length) {
        headline = 'Nothing waits for you.';
      } else if (hot.length && hot[0].holds.length >= 1) {
        const top = hot[0];
        headline = shortTitle(top.t) + ': ' + jobsWord(top.holds.length) + ' can\\u2019t go on without it.';
      } else {
        headline = w2.length + ' ' + (w2.length === 1 ? 'thing waits' : 'things wait') + ' for you. Nothing big stands still.';
      }
    } else if (connState === 'offline') {
      headline = 'Board unreachable.';
    } else if (connState === 'signed_out') {
      headline = 'Signed out.';
    }
    setText(sayHeadEl, headline);
    setText(sayMetaEl, statusSubline(w1.length));

    const holdText = snap ? formatHoldNotice(undrawnJobs.length) : '';
    if (holdText) {
      setText(holdLinkBtn, holdText);
      const pressed = String(activeDrawer === 'hold');
      if (holdLinkBtn && holdLinkBtn.getAttribute('aria-pressed') !== pressed) {
        holdLinkBtn.setAttribute('aria-pressed', pressed);
      }
      if (sayHoldWrap && sayHoldWrap.hidden) sayHoldWrap.hidden = false;
    } else {
      if (sayHoldWrap && !sayHoldWrap.hidden) sayHoldWrap.hidden = true;
      setText(holdLinkBtn, '');
    }
  }

  function build() {
    D = Math.min(2, devicePixelRatio || 1);
    W = innerWidth;
    H = innerHeight;
    ph = W < 900;
    c.width = W * D;
    c.height = H * D;
    R = ph ? W * 0.36 : Math.min(W * 0.33, H * 0.50);
    cx = W * 0.5;
    cy = ph ? H * 0.46 : H * 0.495;

    let g;
    [bgCanvas, g] = makeSheet();
    g.fillStyle = '#05070f';
    g.fillRect(0, 0, W, H);
    let seed = 99;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < (W * H) / 4200; i++) {
      g.fillStyle = 'rgba(200,210,240,' + (0.06 + rnd() * 0.25) + ')';
      g.fillRect(rnd() * W, rnd() * H, 1, 1);
    }
    g.globalCompositeOperation = 'lighter';
    glow(g, cx, cy, R * 0.8, '90,100,170', 0.17);
    glow(g, cx, cy, R * 0.27, '255,226,170', 0.5);
    const u = R / 430;
    for (const d of dust) {
      const [X, Y] = Tproj(d[0], d[1]);
      g.fillStyle = 'rgba(' + (HUE[d[2]] || '225,225,225') + ',0.2)';
      const z = Math.max(0.7, 1.15 * u);
      g.fillRect(X, Y, z, z);
    }
    for (let i = 0; i < dust.length; i += 9) {
      const d = dust[i], [X, Y] = Tproj(d[0], d[1]);
      glow(g, X, Y, 15 * u, HUE[d[2]] || '225,225,225', 0.035);
    }
    for (const s of ALL_STARS) {
      [s.X, s.Y] = Tproj(s.x, s.y);
      if (s.k !== 0) continue;
      const z = Math.max(0.95, 1.5 * u) * s.s;
      glow(g, s.X, s.Y, z * 4.6, HUE[s.p] || '225,225,225', 0.55);
      g.fillStyle = 'rgba(255,252,240,0.95)';
      g.beginPath();
      g.arc(s.X, s.Y, z * 0.8, 0, Math.PI * 2);
      g.fill();
    }
    g.globalCompositeOperation = 'source-over';

    // Arm labels strictly inside the clear glass bay, de-colliding with each other AND bright stars
    const safeLeft = ph ? 16 : Math.round(cx - W * 0.39);
    const safeRight = ph ? W - 16 : Math.round(cx + W * 0.39);
    const topSafe = ph ? 96 : 98;
    const botSafe = H - (ph ? 142 : 118);
    const labelH = 18;
    const uDraw = Math.max(0.8, R / 430);
    const brightStars = ALL_STARS
      .filter((s) => s.k === 1 || s.k === 2 || s.k === 3)
      .map((s) => ({
        X: s.X,
        Y: s.Y,
        r: s.k === 2 ? Math.max(14, redRingRadius(s.holds.length, uDraw) + 7) : 14,
      }));

    g.font = '600 ' + (ph ? 11 : 13) + 'px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    const rawLabels = [];
    for (const p of ORDER) {
      if (!cnt[p] || HIDE_LABELS.has(p)) continue;
      const n = ofKind(1).filter((s) => s.p === p).length;
      const th = (base[p] || 0) + 2.5 * Math.log(1 / 0.13);
      const k = ph ? 1.12 : 1.18;
      const [rawX, rawY] = Tproj(k * Math.cos(th), k * Math.sin(th));
      const text = (NAME[p] || p) + (n ? ' \\u00b7 ' + n : '');
      const tw = g.measureText(text).width + 14;
      const al = rawX < cx - 10 ? 'right' : 'left';
      const baseBx = al === 'left' ? rawX - 6 : rawX - tw + 8;
      const bx0 = Math.max(safeLeft, Math.min(safeRight - tw, baseBx));
      const by0 = Math.max(topSafe, Math.min(botSafe - labelH, rawY - 12));
      rawLabels.push({ p, text, bx0, by0, w: tw, h: labelH });
    }
    rawLabels.sort((a, b) => a.by0 - b.by0);

    const rectHitsStar = (bx, by, bw, bh, st) => {
      const nx = Math.max(bx, Math.min(st.X, bx + bw));
      const ny = Math.max(by, Math.min(st.Y, by + bh));
      return Math.hypot(st.X - nx, st.Y - ny) < st.r;
    };
    const rectHitsRect = (ax, ay, aw, ah, b) => (
      ax < b.x + b.w + 6 && b.x < ax + aw + 6 && ay < b.y + b.h + 4 && b.y < ay + ah + 4
    );

    const dys = [0, -24, 24, -44, 44, -64, 64, -84, 84, -104, 104];
    const dxs = [0, -22, 22, -46, 46, -72, 72];
    placedLabels = [];
    for (const l of rawLabels) {
      let best = null;
      for (const dy of dys) {
        for (const dx of dxs) {
          const bx = Math.max(safeLeft, Math.min(safeRight - l.w, l.bx0 + dx));
          const by = Math.max(topSafe, Math.min(botSafe - l.h, l.by0 + dy));
          let starHits = 0;
          for (const st of brightStars) if (rectHitsStar(bx, by, l.w, l.h, st)) starHits += 1;
          let lblHits = 0;
          for (const pl of placedLabels) if (rectHitsRect(bx, by, l.w, l.h, pl)) lblHits += 1;
          const dist = Math.hypot(bx - l.bx0, by - l.by0);
          const score = starHits * 10000 + lblHits * 1000 + dist;
          if (!best || score < best.score) best = { x: bx, y: by, score };
        }
      }
      placedLabels.push({ p: l.p, text: l.text, x: best.x, y: best.y, w: l.w, h: l.h });
    }

    for (const l of placedLabels) {
      g.fillStyle = 'rgba(7, 10, 20, 0.78)';
      g.beginPath();
      if (typeof g.roundRect === 'function') g.roundRect(l.x, l.y, l.w, l.h, 9);
      else g.rect(l.x, l.y, l.w, l.h);
      g.fill();
      g.textAlign = 'left';
      g.fillStyle = 'rgb(' + (HUE[l.p] || '225,225,225') + ')';
      g.fillText(l.text, l.x + 7, l.y + 13);
    }

    // Ship window frame + counted-urgency sill lighting
    [frameCanvas, g] = makeSheet();
    const m = ph ? 8 : 18;
    const wall = g.createLinearGradient(0, 0, 0, H);
    wall.addColorStop(0, '#17121b');
    wall.addColorStop(0.68, '#261a1c');
    wall.addColorStop(1, '#100c14');
    g.fillStyle = wall;
    g.fillRect(0, 0, W, H);
    g.globalCompositeOperation = 'destination-out';
    archPath(g, m);
    g.fill();
    g.globalCompositeOperation = 'source-over';

    archPath(g, m);
    g.lineWidth = ph ? 5 : 9;
    g.strokeStyle = '#472d23';
    g.stroke();
    g.lineWidth = 1.5;
    g.strokeStyle = '#dca45d';
    g.stroke();

    if (!ph) {
      for (const s of [-1, 1]) {
        g.beginPath();
        g.moveTo(cx + s * W * 0.425, m);
        g.quadraticCurveTo(cx + s * W * 0.458, H * 0.5, cx + s * W * 0.435, H - 82);
        g.lineWidth = 11;
        g.strokeStyle = '#2a1b1b';
        g.stroke();
        g.lineWidth = 1.2;
        g.strokeStyle = '#a87843';
        g.stroke();
      }
    }

    const hotCount = hotList().length;
    const waitCount = ofKind(2).length;
    const sillCol = hotCount > 0 ? '255, 82, 62' : waitCount > 0 ? '255, 184, 86' : '108, 214, 201';
    const sillAlpha = hotCount > 0 ? 0.30 : waitCount > 0 ? 0.22 : 0.18;
    const sillTop = H - (ph ? 132 : 94);
    const sillGrad = g.createLinearGradient(0, sillTop, 0, H);
    sillGrad.addColorStop(0, 'rgba(' + sillCol + ', ' + sillAlpha + ')');
    sillGrad.addColorStop(1, 'rgba(' + sillCol + ', 0)');
    g.fillStyle = sillGrad;
    g.fillRect(0, sillTop, W, H - sillTop);

    g.strokeStyle = 'rgba(' + sillCol + ', ' + (hotCount > 0 ? 0.72 : 0.45) + ')';
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(m + 24, H - (ph ? 122 : 82));
    g.quadraticCurveTo(W / 2, H - (ph ? 114 : 66), W - m - 24, H - (ph ? 122 : 82));
    g.stroke();

    updateHud();
    draw(performance.now());
    syncAnimation();
  }

  function draw(t) {
    if (!bgCanvas || !frameCanvas) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(bgCanvas, 0, 0);
    ctx.scale(D, D);
    const u = Math.max(0.8, R / 430);
    const byId = new Map(ALL_STARS.map((s) => [s.id, s]));
    const byTitle = new Map(ALL_STARS.map((s) => [s.t, s]));
    const filterK = typeof activeDrawer === 'number' ? activeDrawer : 0;

    if (filterK) {
      ctx.fillStyle = 'rgba(5, 7, 15, 0.42)';
      ctx.fillRect(0, 0, W, H);
    }
    const al = (k) => (filterK && filterK !== k ? 0.18 : 1);

    // Hairline dashed dependency tethers from counted red blockers to visible held stars
    for (const s of ofKind(2)) {
      if (!s.holds.length) continue;
      const emphasized = selected?.id === s.id || hovered?.id === s.id;
      ctx.save();
      ctx.strokeStyle = emphasized ? 'rgba(255, 118, 96, 0.76)' : 'rgba(255, 91, 71, 0.30)';
      ctx.lineWidth = emphasized ? 1.6 : 1;
      ctx.setLineDash([4, 4]);
      const targets = s.holdIds.length
        ? s.holdIds.map((hid) => byId.get(hid)).filter(Boolean)
        : s.holds.map((ht) => byTitle.get(ht)).filter(Boolean);
      for (const target of targets) {
        ctx.beginPath();
        ctx.moveTo(s.X, s.Y);
        ctx.lineTo(target.X, target.Y);
        ctx.stroke();
      }
      ctx.restore();
    }

    for (const s of ofKind(3)) {
      ctx.globalAlpha = al(3);
      ctx.strokeStyle = 'rgba(165, 182, 224, 0.8)';
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.arc(s.X, s.Y, 2.7 * u, 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.globalCompositeOperation = 'lighter';
    for (const s of ofKind(1)) {
      ctx.globalAlpha = al(1);
      const b = calmMotion ? 1 : 0.78 + 0.22 * Math.sin(t / 900 + s.ph);
      glow(ctx, s.X, s.Y, 17 * u, '255,156,48', 0.88 * b);
      ctx.fillStyle = '#ffe5b8';
      ctx.beginPath();
      ctx.arc(s.X, s.Y, 2.3 * u, 0, Math.PI * 2);
      ctx.fill();
    }

    for (const s of ofKind(2)) {
      const n = s.holds.length;
      ctx.globalAlpha = al(2);
      if (n) {
        const b = calmMotion ? 1 : 0.74 + 0.26 * Math.sin(t / 540);
        glow(ctx, s.X, s.Y, (20 + 9 * n) * u, '255,60,40', Math.min(1, 0.6 + 0.12 * n) * b);
      } else {
        glow(ctx, s.X, s.Y, 12 * u, '255,70,50', 0.34);
      }
    }
    ctx.globalCompositeOperation = 'source-over';
    for (const s of ofKind(2)) {
      const n = s.holds.length;
      ctx.globalAlpha = al(2) * (n ? 1 : 0.94);
      ctx.strokeStyle = n ? '#ff4a35' : '#f05c48';
      ctx.lineWidth = n ? 2 + 0.5 * n : 1.85;
      ctx.beginPath();
      ctx.arc(s.X, s.Y, redRingRadius(n, u), 0, Math.PI * 2);
      ctx.stroke();
      if (n > 1) {
        ctx.fillStyle = '#fff1ea';
        ctx.beginPath();
        ctx.arc(s.X, s.Y, 3 * u, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    ctx.globalAlpha = 1;
    if (selected) {
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(selected.X, selected.Y, 15 * u, 0, Math.PI * 2);
      ctx.stroke();
    }

    const topHot = hotList()[0];
    if (!ph && topHot && topHot.holds.length > 1 && !filterK && !selected) {
      const txt = pillTitle(topHot.t, 38) + ' \\u00b7 stops ' + topHot.holds.length;
      ctx.font = '600 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      const tw = ctx.measureText(txt).width + 18;
      const safeLeft = Math.round(cx - W * 0.39);
      const safeRight = Math.round(cx + W * 0.39);
      const onRight = topHot.X < cx + 80;
      const rawBx = onRight ? topHot.X + 20 * u : topHot.X - 20 * u - tw;
      const bx = Math.max(safeLeft, Math.min(safeRight - tw, rawBx));
      const by = Math.max(92, Math.min(H - 114, topHot.Y - 12));
      ctx.fillStyle = 'rgba(28, 12, 16, 0.88)';
      ctx.strokeStyle = 'rgba(255, 91, 71, 0.65)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      if (typeof ctx.roundRect === 'function') ctx.roundRect(bx, by, tw, 24, 12);
      else ctx.rect(bx, by, tw, 24);
      ctx.fill();
      ctx.stroke();
      ctx.textAlign = 'left';
      ctx.fillStyle = '#ffc3b8';
      ctx.fillText(txt, bx + 9, by + 16);
    }

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(frameCanvas, 0, 0);
  }

  function showStar(s) {
    selected = s;
    const tip = document.getElementById('tip');
    if (!s) {
      tip.hidden = true;
      draw(performance.now());
      return;
    }
    const kindWord = ['Finished', 'Being worked on', 'Waiting for you', 'Coming next'][s.k] || '';
    const wt = s.k === 2 && waitText(s) ? ' \\u00b7 ' + waitText(s) : '';
    const askLinks = s.k === 2
      ? s.asks.map((q) => '<a class="btn primary" href="' + esc(boardLink(q[0])) + '">' + esc(s.asks.length > 1 ? 'Open card ' + q[0] : 'Open the card') + '</a>').join('')
      : '';
    const ticketHref = '/t/' + encodeURIComponent(s.id);
    const pillClass = s.k === 2 ? 'red' : s.k === 1 ? 'amber' : '';
    const holdsHtml = s.holds.length
      ? '<div class="tip-holds"><strong>Stands still until then (' + s.holds.length + '):</strong> ' + esc(s.holds.map(shortTitle).join('; ')) + '</div>'
      : '';
    const actionHtml = s.k === 2
      ? '<div class="btn-row">' + (askLinks || '<a class="btn primary" href="' + esc(ticketHref) + '">Open ' + esc(s.id) + '</a>') + '</div>'
      : '<div class="btn-row"><a class="btn" href="' + esc(ticketHref) + '">Open ' + esc(s.id) + '</a></div><div class="tiny">' + esc(s.k === 1 ? 'Claimed on the board.' : s.k === 3 ? 'Queued ahead of the rim.' : 'Finished on the board. Closer to the middle means finished longer ago.') + '</div>';

    tip.innerHTML =
      '<div class="tip-head">' +
        '<div>' +
          '<div class="d-meta">' +
            '<span class="pill ' + pillClass + '">' + esc(NAME[s.p] || s.p) + '</span>' +
            '<span>' + esc(s.id + ' \\u00b7 ' + kindWord + wt) + '</span>' +
          '</div>' +
          '<h3 class="tip-title">' + esc(s.t) + '</h3>' +
        '</div>' +
        '<button type="button" class="tip-x" id="tip-close" aria-label="Close card">&times;</button>' +
      '</div>' +
      holdsHtml +
      actionHtml;

    tip.hidden = false;
    if (!ph) {
      const r = tip.getBoundingClientRect();
      const dr = document.getElementById('drawer');
      const drawerLeft = dr && !dr.hidden ? dr.getBoundingClientRect().left : null;
      const pos = placeTipRect({
        starX: s.X,
        starY: s.Y,
        cx,
        W,
        H,
        tipW: r.width,
        tipH: r.height,
        drawerLeft,
      });
      tip.style.left = pos.left + 'px';
      tip.style.top = pos.top + 'px';
    }
    draw(performance.now());
  }

  function renderDrawer() {
    const dr = document.getElementById('drawer');
    if (activeDrawer === null) {
      dr.hidden = true;
      return;
    }
    const titleEl = document.getElementById('drawer-title');
    const bodyEl = document.getElementById('drawer-body');

    if (typeof activeDrawer === 'number') {
      titleEl.textContent = { 2: 'Waiting for you', 1: 'Being worked on', 3: 'Coming next' }[activeDrawer] || '';
      const list = ofKind(activeDrawer).sort((a, b) => b.holds.length - a.holds.length || a.p.localeCompare(b.p) || a.id.localeCompare(b.id, 'en', { numeric: true }));
      bodyEl.innerHTML = list.length ? list.map((s) =>
        '<button type="button" class="d-row click' + (s.holds.length ? ' hot' : '') + '" data-focus-star="' + esc(s.id) + '">' +
          '<div class="d-meta">' +
            '<span class="pill' + (s.holds.length ? ' red' : '') + '">' + esc(NAME[s.p] || s.p) + '</span>' +
            '<span>' + esc(s.id) + '</span>' +
            (s.holds.length ? '<span class="pill red">stops ' + s.holds.length + '</span>' : '') +
          '</div>' +
          '<strong class="d-title">' + esc(s.t) + '</strong>' +
        '</button>'
      ).join('') : '<div class="d-row"><div class="tiny">Nothing here right now.</div></div>';
    } else if (activeDrawer === 'dec') {
      titleEl.textContent = 'We decided (7 days)';
      bodyEl.innerHTML = decidedWeek.length ? decidedWeek.map((d) =>
        '<div class="d-row">' +
          '<div class="d-meta"><span class="pill">' + esc(NAME[d.project] || d.project) + '</span><span>' + esc(d.by + ' \\u00b7 ' + d.under) + '</span>' + (d.overturned ? '<span class="pill red">Overturned</span>' : '') + '</div>' +
          '<strong class="d-title">' + esc(d.what) + '</strong>' +
          (d.choice ? '<div class="tiny">Choice: ' + esc(d.choice) + (d.note ? ' \\u00b7 ' + esc(d.note) : '') + '</div>' : (d.note ? '<div class="tiny">' + esc(d.note) + '</div>' : '')) +
          '<div class="btn-row"><a class="btn" href="' + esc(safeHref(d.href)) + '">Open ' + esc(d.ticketId) + '</a></div>' +
        '</div>'
      ).join('') : '<div class="d-row"><div class="tiny">Nothing decided without you in the last 7 days.</div></div>';
    } else if (activeDrawer === 'new') {
      titleEl.textContent = 'New from the team';
      bodyEl.innerHTML = freshMedia.length ? freshMedia.map((m) =>
        '<div class="d-row">' +
          '<div class="d-meta"><span class="pill teal">' + esc(m.kind === 'episode' ? 'Crew log' : 'Report') + '</span><span>' + esc(m.day + (m.length ? ' \\u00b7 ' + m.length : '')) + '</span></div>' +
          '<strong class="d-title">' + esc(m.title) + '</strong>' +
          '<div class="btn-row"><a class="btn teal" href="' + esc(safeHref(m.href)) + '">Open</a></div>' +
        '</div>'
      ).join('') : '<div class="d-row"><div class="tiny">No unopened reports or crew logs right now.</div></div>';
    } else if (activeDrawer === 'hold') {
      titleEl.textContent = 'Not shown as stars (' + undrawnJobs.length + ')';
      const sections = [
        ['hold', 'On hold', 'No reason written.'],
        ['lead', 'Waiting for a lead', ''],
        ['foreman', 'Waiting for the router', ''],
        ['deferred', 'Put off by you', ''],
        ['failed', 'Failed', ''],
      ];
      const parts = [];
      for (const [kind, heading, emptyDetail] of sections) {
        const items = undrawnJobs.filter((b) => (b.kind || 'hold') === kind);
        if (!items.length) continue;
        parts.push('<h3 class="d-section-head">' + esc(heading + ' (' + items.length + ')') + '</h3>');
        for (const b of items) {
          const detail = b.reason || emptyDetail;
          parts.push(
            '<div class="d-row">' +
              '<div class="d-meta"><span class="pill">' + esc(NAME[b.project] || b.project) + '</span><span>' + esc(b.id) + '</span></div>' +
              '<strong class="d-title">' + esc(b.title) + '</strong>' +
              (detail ? '<div class="tiny">' + esc(detail) + '</div>' : '') +
              '<div class="btn-row"><a class="btn" href="' + esc(safeHref(b.href)) + '">Open ' + esc(b.id) + '</a></div>' +
            '</div>'
          );
        }
      }
      bodyEl.innerHTML = parts.length ? parts.join('') : '<div class="d-row"><div class="tiny">Everything open is shown on the glass.</div></div>';
    }
    dr.hidden = false;
    if (ph) {
      const hudBot = Math.ceil(hudTop.getBoundingClientRect().bottom + 8);
      dr.style.top = Math.max(84, Math.min(180, hudBot)) + 'px';
    } else {
      dr.style.top = '';
    }
  }

  function openDrawer(k) {
    activeDrawer = activeDrawer === k ? null : k;
    showStar(null);
    document.querySelectorAll('#sill .sill-btn').forEach((b) => {
      const bk = b.dataset.k === 'dec' || b.dataset.k === 'new' ? b.dataset.k : +b.dataset.k;
      b.setAttribute('aria-pressed', String(bk === activeDrawer));
    });
    const hl = document.querySelector('.hold-link');
    if (hl) hl.setAttribute('aria-pressed', String(activeDrawer === 'hold'));
    renderDrawer();
    draw(performance.now());
  }

  function applySnapshot(nextSnap, readAt) {
    const prevSelectedId = selected ? selected.id : null;
    snap = nextSnap;
    lastReadAt = readAt;
    lastReadLocalMs = Date.now();
    connState = 'live';
    computeLayout();
    build();
    if (activeDrawer !== null) renderDrawer();
    if (prevSelectedId) {
      const nextStar = ALL_STARS.find((x) => x.id === prevSelectedId) || null;
      showStar(nextStar);
    }
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    pollTimer = null;
    if (document.hidden) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (!document.hidden) refresh();
    }, POLL_MS);
  }

  function startAgeTicker() {
    clearInterval(ageTimer);
    ageTimer = null;
    if (document.hidden) return;
    ageTimer = setInterval(() => {
      if (!document.hidden) updateHud();
    }, AGE_TICK_MS);
  }

  async function refresh() {
    if (document.hidden || inFlight) return;
    inFlight = true;
    pollCount += 1;
    try {
      const headers = { Accept: 'application/json' };
      if (lastEtag) headers['If-None-Match'] = lastEtag;
      const res = await fetch('/api/bridge/galaxy', {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers,
      });
      if (res.status === 304) {
        const hdrRead = Number(res.headers.get('X-Read-At') || 0);
        lastReadAt = hdrRead > 0 ? hdrRead : Date.now();
        lastReadLocalMs = Date.now();
        connState = 'live';
        updateHud();
        return;
      }
      if (res.status === 401 || res.status === 403) {
        connState = 'signed_out';
        updateHud();
        return;
      }
      if (!res.ok) {
        connState = 'offline';
        updateHud();
        return;
      }
      const data = await res.json();
      if (!data || data.ok !== true) {
        connState = 'offline';
        updateHud();
        return;
      }
      const nextEtag = res.headers.get('ETag');
      if (nextEtag) lastEtag = nextEtag;
      const hdrRead = Number(res.headers.get('X-Read-At') || 0);
      const readAt = hdrRead > 0 ? hdrRead : (Number(data.now) || Date.now());
      applySnapshot(data, readAt);
    } catch {
      connState = 'offline';
      updateHud();
    } finally {
      inFlight = false;
      schedulePoll();
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearTimeout(pollTimer);
      pollTimer = null;
      clearInterval(ageTimer);
      ageTimer = null;
      syncAnimation();
    } else {
      startAgeTicker();
      syncAnimation();
      refresh();
    }
  });

  document.addEventListener('click', (e) => {
    const hl = e.target.closest('.hold-link');
    if (hl) {
      openDrawer('hold');
      return;
    }
    const sb = e.target.closest('#sill .sill-btn');
    if (sb) {
      const k = sb.dataset.k === 'dec' || sb.dataset.k === 'new' ? sb.dataset.k : +sb.dataset.k;
      openDrawer(k);
      return;
    }
    if (e.target.id === 'drawer-close') { openDrawer(activeDrawer); return; }
    if (e.target.id === 'tip-close') { showStar(null); return; }
    const fs = e.target.closest('[data-focus-star]');
    if (fs) {
      const s = ALL_STARS.find((x) => x.id === fs.dataset.focusStar);
      if (ph && activeDrawer !== null) openDrawer(activeDrawer);
      if (s) showStar(s);
    }
  });

  c.addEventListener('pointermove', (e) => {
    if (ph) return;
    let best = null, bd = 1e9;
    for (const s of ALL_STARS) {
      const d = Math.hypot(s.X - e.clientX, s.Y - e.clientY) - (s.k === 2 ? 12 : s.k ? 4 : 0);
      if (d < bd) { bd = d; best = s; }
    }
    hovered = bd < 18 ? best : null;
  });

  c.addEventListener('pointerdown', (e) => {
    let best = null, bd = 1e9;
    for (const s of ALL_STARS) {
      const d = Math.hypot(s.X - e.clientX, s.Y - e.clientY) - (s.k === 2 ? 14 : s.k ? 6 : 0);
      if (d < bd) { bd = d; best = s; }
    }
    showStar(bd < 20 ? best : null);
  });

  addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (selected) showStar(null);
      else if (activeDrawer !== null) openDrawer(activeDrawer);
    }
  });
  addEventListener('resize', () => { showStar(null); build(); });

  // Read-only inspector for verification without altering rendering behavior.
  Object.defineProperty(window, '__musterWindow', {
    value: () => {
      const u = Math.max(0.8, R / 430);
      return {
        status: connState,
        lastReadAt,
        pollCount,
        labels: placedLabels.map((l) => ({ text: l.text, x: l.x, y: l.y, w: l.w, h: l.h })),
        stars: ALL_STARS.map((s) => ({
          id: s.id,
          kind: s.k,
          project: s.p,
          holds: s.holds.length,
          ringRadius: s.k === 2 ? redRingRadius(s.holds.length, u) : null,
          X: s.X,
          Y: s.Y,
        })),
      };
    },
    configurable: false,
    writable: false,
  });

  build();
  if (!document.hidden) {
    startAgeTicker();
    refresh();
  }

  function loop(t) {
    rafId = null;
    if (!hasMotion()) return;
    if (t - lastFrame > 66) { lastFrame = t; draw(t); }
    rafId = requestAnimationFrame(loop);
  }
  syncAnimation();
})();
`;
