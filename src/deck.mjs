/* deck.mjs: Data-driven 16-bit Observation Deck engine for /deck (behind human sign-in).
 *
 * Public repo rules:
 * - Zero private seat names, stories, sprites, or house words live here. Everything comes from
 *   the private theme folder (<theme_dir>/deck/deck.json, art/, tracks/).
 * - One allowlist function (buildDeckSnapshot) chooses every field sent to the browser.
 * - Read-only (GET only, form-action 'none'). Waiting questions link to /t/<id>#<ask>.
 * - Client renders all user/theme text with textContent or fillText only (zero markup injection).
 * - Polls /api/deck/state every 30 s only while visible; pauses RAF and audio when hidden or
 *   when a call is active. Sound starts off and plays only after a user tap.
 */
import { loungeAsksBySeat } from './lounge.mjs';
import { WAITING } from './state.mjs';

export const DECK_CSP = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";

export const DECK_LIMITS = {
  blocksPerBook: 1000,
  paraChars: 16000,
  listItems: 200,
  listItemChars: 4000,
  pairLines: 200,
  spokenLineChars: 4000,
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const enc = (s) => encodeURIComponent(String(s ?? ''));

function safeJsonScript(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function cleanStr(v, maxLen = 200) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim().slice(0, maxLen);
}

function num(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function sanitizeTag(raw) {
  return raw === 'shared-ship-draft' ? 'shared-ship-draft' : 'house-only';
}

const HEX_COL_RE = /^#[0-9a-fA-F]{3,8}$/;

function sanitizePixels(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw.slice(0, 60)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (typeof entry.c !== 'string' || !HEX_COL_RE.test(entry.c)) continue;
    const when = entry.when === 'near' || entry.when === 'away' ? entry.when : 'always';
    let beat = null;
    if (Array.isArray(entry.beat) && entry.beat.length === 3) {
      const [per, from, to] = entry.beat;
      if (
        typeof per === 'number' && Number.isFinite(per) && per > 0 && per <= 120
        && typeof from === 'number' && Number.isFinite(from) && from >= 0 && from < per
        && typeof to === 'number' && Number.isFinite(to) && to > from && to <= per
      ) {
        beat = [per, from, to];
      }
    }
    if (!Array.isArray(entry.r)) continue;
    const rects = [];
    for (const rc of entry.r.slice(0, 80)) {
      if (!Array.isArray(rc) || rc.length !== 4) continue;
      const [x, y, w, h] = rc;
      if (
        typeof x !== 'number' || !Number.isFinite(x) || x < -48 || x > 48
        || typeof y !== 'number' || !Number.isFinite(y) || y < -48 || y > 48
        || typeof w !== 'number' || !Number.isFinite(w) || w < 1 || w > 48
        || typeof h !== 'number' || !Number.isFinite(h) || h < 1 || h > 48
      ) continue;
      rects.push([Math.round(x), Math.round(y), Math.round(w), Math.round(h)]);
    }
    if (rects.length) out.push({ c: entry.c, when, beat, r: rects });
  }
  return out;
}

function sanitizeSprite(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { base: true, hair: '#64748b', coat: '#334155', stripe: '#cbd5e1', skin: '#f1c27d', pixels: [] };
  }
  const col = (c, d) => (typeof c === 'string' && HEX_COL_RE.test(c) ? c : d);
  return {
    base: raw.base !== false,
    hair: col(raw.hair, '#64748b'),
    coat: col(raw.coat, '#334155'),
    stripe: col(raw.stripe, '#cbd5e1'),
    skin: col(raw.skin, '#f1c27d'),
    pixels: sanitizePixels(raw.pixels),
  };
}

function sanitizeToy(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.kind !== 'power-walk') return null;
  const n = raw.n;
  const power = raw.power;
  if (!Number.isInteger(n) || n < 2 || n > 5000) return null;
  if (!Number.isInteger(power) || power < 1 || power > 5) return null;
  const label = cleanStr(raw.label || `Trace ${n} Steps`, 80);
  return { kind: 'power-walk', n, power, label };
}

function sanitizeBlocks(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const b of raw.slice(0, DECK_LIMITS.blocksPerBook)) {
    if (!b || typeof b !== 'object') continue;
    const t = b.type;
    if (t === 'h2' || t === 'h3' || t === 'p' || t === 'pre') {
      out.push({ type: t, text: typeof b.text === 'string' ? b.text.slice(0, DECK_LIMITS.paraChars) : '' });
    } else if (t === 'ul' || t === 'ol') {
      const items = Array.isArray(b.items) ? b.items.slice(0, DECK_LIMITS.listItems).map((x) => String(x ?? '').slice(0, DECK_LIMITS.listItemChars)) : [];
      out.push({ type: t, items });
    } else if (t === 'table') {
      const headers = Array.isArray(b.headers) ? b.headers.slice(0, 12).map((x) => String(x ?? '').slice(0, 400)) : [];
      const rows = Array.isArray(b.rows)
        ? b.rows.slice(0, 200).map((r) => (Array.isArray(r) ? r.slice(0, 12).map((x) => String(x ?? '').slice(0, 400)) : []))
        : [];
      out.push({ type: 'table', headers, rows });
    }
  }
  return out;
}

function seatTicketStatus(app) {
  const map = new Map();
  if (!app || !app.S || !app.S.tickets) return map;
  for (const t of app.S.tickets.values()) {
    if (!t.worker) continue;
    const isClaimed = t.state === 'claimed';
    const isWaiting = WAITING.has(t.state);
    if (!isClaimed && !isWaiting) continue;
    const prev = map.get(t.worker);
    const updated = Number(t.updated || 0);
    const rank = isClaimed ? 2 : 1;
    if (!prev || rank > prev.rank || (rank === prev.rank && updated > prev.updated)) {
      map.set(t.worker, {
        claimed: isClaimed,
        waiting: isWaiting,
        ticket: {
          id: t.id,
          title: cleanStr(t.title || t.id, 180),
          href: `/t/${enc(t.id)}`,
        },
        updated,
        rank,
      });
    }
  }
  return map;
}

/* Lightweight 30 s poll payload: ONLY what changes (callActive + per-seat ticket & asks). */
export function buildDeckPollSnapshot(app, theme, callHub = null, at = Date.now()) {
  const cfg = theme && typeof theme.readDeckConfig === 'function' ? theme.readDeckConfig() : null;
  if (!cfg) return { configured: false };
  const statusMap = seatTicketStatus(app);
  const asksMap = loungeAsksBySeat(app, at);
  const callActive = Boolean(callHub && typeof callHub.snapshot === 'function' && callHub.snapshot().active);
  const seats = {};
  for (const rm of cfg.rooms.slice(0, 12)) {
    for (const s of (Array.isArray(rm?.seats) ? rm.seats : []).slice(0, 40)) {
      const id = cleanStr(s?.id, 64);
      if (!id) continue;
      const st = statusMap.get(id) || null;
      const asks = (asksMap[id] || []).slice(0, 12).map((a) => ({
        id: a.id,
        ticketId: a.ticketId,
        title: cleanStr(a.title, 140),
        what: cleanStr(a.what, 400),
        href: a.href,
      }));
      seats[id] = {
        claimed: Boolean(st && st.claimed),
        waiting: Boolean(st && st.waiting),
        ticket: st ? st.ticket : null,
        asks,
      };
    }
  }
  return { configured: true, at, callActive, seats };
}

/* Single server allowlist function (guardrail #5): builds ONLY allowlisted fields for initial page load. */
export function buildDeckSnapshot(app, theme, callHub = null, at = Date.now()) {
  const cfg = theme && typeof theme.readDeckConfig === 'function' ? theme.readDeckConfig() : null;
  if (!cfg) return { configured: false };

  const statusMap = seatTicketStatus(app);
  const asksMap = loungeAsksBySeat(app, at);
  const profiles = theme && typeof theme.readCrewProfiles === 'function' ? theme.readCrewProfiles() : new Map();
  const hasPortrait = theme && typeof theme.hasSeatPortrait === 'function' ? (id) => Boolean(theme.hasSeatPortrait(id)) : () => false;
  const artCount = Array.isArray(cfg.art) ? cfg.art.length : 0;
  const callActive = Boolean(callHub && typeof callHub.snapshot === 'function' && callHub.snapshot().active);

  const books = (Array.isArray(cfg.books) ? cfg.books : []).slice(0, 200).map((b, i) => {
    const artIdx = Number.isInteger(b?.artIdx) && b.artIdx >= 0 && b.artIdx < artCount ? b.artIdx : null;
    return {
      id: cleanStr(b?.id || `book-${i}`, 80),
      title: cleanStr(b?.title || 'Untitled', 160),
      author: cleanStr(b?.author || '', 120),
      authors: Array.isArray(b?.authors) ? b.authors.slice(0, 8).map((a) => cleanStr(a, 64)).filter(Boolean) : [],
      date: cleanStr(b?.date || '', 32),
      summary: cleanStr(b?.summary || '', 260),
      section: cleanStr(b?.section || '', 60),
      tag: sanitizeTag(b?.tag),
      spine: typeof b?.spine === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(b.spine) ? b.spine : '#56b6c2',
      artUrl: artIdx !== null ? `/deck/art/${artIdx}` : null,
      artAlt: cleanStr(b?.artAlt || '', 200),
      toy: sanitizeToy(b?.toy),
      blocks: sanitizeBlocks(b?.blocks),
    };
  });

  const tracks = (Array.isArray(cfg.tracks) ? cfg.tracks : []).slice(0, 32).map((t, idx) => ({
    idx,
    title: cleanStr(t?.title || `Track ${idx + 1}`, 120),
    subtitle: cleanStr(t?.subtitle || '', 140),
    url: `/deck/tracks/${idx}`,
  }));

  const pairs = (Array.isArray(cfg.pairs) ? cfg.pairs : []).slice(0, 40).map((p, i) => ({
    id: cleanStr(p?.id || `pair-${i}`, 80),
    title: cleanStr(p?.title || 'Pair piece', 140),
    authors: cleanStr(p?.authors || '', 120),
    summary: cleanStr(p?.summary || '', 400),
    bookId: p?.bookId ? cleanStr(p.bookId, 80) : null,
    lines: Array.isArray(p?.lines)
      ? p.lines.slice(0, DECK_LIMITS.pairLines).map((ln) => ({ speaker: cleanStr(ln?.speaker || '', 64), text: cleanStr(ln?.text || '', DECK_LIMITS.spokenLineChars) }))
      : [],
  }));

  const rooms = cfg.rooms.slice(0, 12).map((rm, rIdx) => {
    const rw = Math.max(240, Math.min(480, Math.floor(num(rm?.width, 320))));
    const rh = Math.max(180, Math.min(360, Math.floor(num(rm?.height, 224))));
    const seats = (Array.isArray(rm?.seats) ? rm.seats : []).slice(0, 40).map((s) => {
      const id = cleanStr(s?.id, 64);
      const prof = profiles.get(id) || null;
      const st = statusMap.get(id) || null;
      const asks = (asksMap[id] || []).slice(0, 12).map((a) => ({
        id: a.id,
        ticketId: a.ticketId,
        title: cleanStr(a.title, 140),
        what: cleanStr(a.what, 400),
        href: a.href,
      }));
      const card = s?.card && typeof s.card === 'object' && !Array.isArray(s.card)
        ? {
            voice: cleanStr(s.card.voice, 400),
            traits: cleanStr(s.card.traits, 240),
            sample: cleanStr(s.card.sample, 300),
            quirk: cleanStr(s.card.quirk, 240),
          }
        : null;
      return {
        id,
        name: cleanStr(s?.name || id, 64),
        pronouns: cleanStr(s?.pronouns || prof?.pronouns || '', 40),
        role: cleanStr(s?.role || prof?.role || '', 140),
        bio: !card && prof?.bio ? prof.bio : '',
        x: Math.max(16, Math.min(rw - 16, Math.floor(num(s?.x, 160)))),
        y: Math.max(48, Math.min(rh - 16, Math.floor(num(s?.y, 120)))),
        sketch: Boolean(s?.sketch),
        portraitUrl: s?.portraitApproved === true && hasPortrait(id) ? `/theme/seats/${enc(id)}` : null,
        sprite: sanitizeSprite(s?.sprite),
        card,
        bookId: s?.bookId ? cleanStr(s.bookId, 80) : null,
        claimed: Boolean(st && st.claimed),
        waiting: Boolean(st && st.waiting),
        ticket: st ? st.ticket : null,
        asks,
      };
    });

    const doors = (Array.isArray(rm?.doors) ? rm.doors : []).slice(0, 8).map((d) => ({
      id: cleanStr(d?.id || '', 64),
      label: cleanStr(d?.label || 'Door', 48),
      x: Math.floor(num(d?.x, 160)),
      y: Math.floor(num(d?.y, 110)),
      w: Math.max(16, Math.min(48, Math.floor(num(d?.w, 24)))),
      h: Math.max(16, Math.min(48, Math.floor(num(d?.h, 28)))),
      toRoom: cleanStr(d?.toRoom || '', 64),
      toX: Math.floor(num(d?.toX, 160)),
      toY: Math.floor(num(d?.toY, 150)),
    }));

    const props = (Array.isArray(rm?.props) ? rm.props : []).slice(0, 20).map((pr) => ({
      id: cleanStr(pr?.id || '', 64),
      kind: cleanStr(pr?.kind || 'note', 32),
      label: cleanStr(pr?.label || '', 48),
      x: Math.floor(num(pr?.x, 160)),
      y: Math.floor(num(pr?.y, 120)),
      title: cleanStr(pr?.title || '', 120),
      text: cleanStr(pr?.text || '', 400),
      pixels: sanitizePixels(pr?.pixels),
    }));

    return {
      id: cleanStr(rm?.id || `room-${rIdx}`, 64),
      title: cleanStr(rm?.title || 'Observation Deck', 80),
      subtitle: cleanStr(rm?.subtitle || '', 120),
      width: rw,
      height: rh,
      spawnX: Math.floor(num(rm?.spawnX, Math.floor(rw / 2))),
      spawnY: Math.floor(num(rm?.spawnY, Math.floor(rh * 0.72))),
      hasWindow: rm?.hasWindow !== false,
      hasTable: rm?.hasTable !== false,
      tableX: Math.floor(num(rm?.tableX, Math.floor(rw / 2))),
      tableY: Math.floor(num(rm?.tableY, Math.floor(rh * 0.56))),
      tableTitle: cleanStr(rm?.tableTitle || 'Round Table', 80),
      tableNote: cleanStr(rm?.tableNote || '', 300),
      hasShelf: Boolean(rm?.hasShelf),
      shelfX: Math.floor(num(rm?.shelfX, 22)),
      shelfY: Math.floor(num(rm?.shelfY, 44)),
      hasPhono: Boolean(rm?.hasPhono),
      phonoX: Math.floor(num(rm?.phonoX, rw - 52)),
      phonoY: Math.floor(num(rm?.phonoY, 46)),
      seats,
      doors,
      props,
    };
  });

  return {
    configured: true,
    title: cleanStr(cfg.title || 'Observation Deck', 80),
    at,
    callActive,
    rooms,
    books,
    tracks,
    pairs,
  };
}

export const DECK_CSS = `:root{--bg:#0b1020;--panel:#131b30;--ink:#f1f5f9;--muted:#94a3b8;--gold:#facc15;--teal:#56b6c2;--border:#263455;--ok:#4ade80;--warn:#f59e0b}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{margin:0;padding:0;height:100%;background:var(--bg);color:var(--ink);font-family:system-ui,-apple-system,Segoe UI,sans-serif;overflow:hidden}
.app{display:flex;flex-direction:column;height:100dvh;max-width:960px;margin:0 auto}
.topbar{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;background:#0f172a;border-bottom:1px solid var(--border);flex-shrink:0}
.brand{display:flex;align-items:center;gap:8px;min-width:0}
.back-link{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:0 10px;border-radius:8px;background:#162038;border:1px solid var(--border);color:var(--gold);font-weight:700;font-size:13px;text-decoration:none;flex-shrink:0}
.title-wrap{min-width:0}
.title{font-weight:700;font-size:15px;color:var(--gold);letter-spacing:.2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.subtitle{font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.top-actions{display:flex;gap:6px;flex-shrink:0}
button.ctrl{min-height:44px;min-width:44px;padding:6px 10px;border-radius:8px;border:1px solid var(--border);background:#162038;color:var(--ink);font-size:13px;font-weight:600;cursor:pointer;white-space:nowrap}
button.ctrl[aria-pressed="true"]{background:#1e3a5f;border-color:var(--teal);color:var(--gold)}
.stage-wrap{flex:1;display:flex;align-items:stretch;justify-content:center;min-height:0;position:relative;overflow:hidden;background:#090d1a}
canvas#deckCanvas{width:100%;height:100%;display:block;touch-action:none;cursor:pointer}
.hintbar{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:6px 10px;background:#0f172a;border-top:1px solid var(--border);font-size:12px;color:var(--muted);flex-shrink:0}
.hint-text{min-width:0;overflow:hidden;text-overflow:ellipsis}
.quick-btns{display:flex;gap:6px;flex-shrink:0}
.drawer-backdrop{position:fixed;inset:0;background:rgba(4,8,18,.78);display:none;align-items:flex-end;justify-content:center;z-index:20;padding:10px}
.drawer-backdrop.open{display:flex}
.drawer{width:100%;max-width:600px;max-height:86dvh;background:var(--panel);border:2px solid var(--gold);border-radius:12px;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 16px 40px rgba(0,0,0,.65)}
.drawer-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:12px 14px;background:#0f172a;border-bottom:1px solid var(--border)}
.drawer-head>div{min-width:0}
.drawer-title{font-weight:700;font-size:16px;color:var(--gold);overflow-wrap:anywhere}
.drawer-sub{font-size:12px;color:var(--muted);margin-top:2px;overflow-wrap:anywhere}
.drawer-close{min-height:44px;min-width:44px;padding:0 12px;border-radius:8px;border:1px solid var(--border);background:#1b2642;color:var(--ink);font-size:14px;font-weight:700;cursor:pointer;flex-shrink:0}
.drawer-body{padding:14px;overflow-y:auto;-webkit-overflow-scrolling:touch;font-size:14px;line-height:1.55;color:var(--ink)}
.pill{display:inline-block;padding:2px 9px;border-radius:999px;font-size:11px;font-weight:700;border:1px solid var(--border);background:#162038;color:var(--teal);margin-right:6px;margin-bottom:8px}
.pill.house{color:#f59e0b;border-color:#92400e}
.pill.live{color:var(--ok);border-color:#166534;background:#0b2618}
.pill.ask{color:#fbbf24;border-color:#b45309;background:#291a08}
.seat-head-row{display:flex;align-items:center;gap:12px;margin-bottom:12px}
.seat-portrait{width:72px;height:72px;border-radius:10px;object-fit:cover;border:1px solid var(--border);flex-shrink:0;background:#0c1324}
.card-block{background:#0e1526;border:1px solid var(--border);border-radius:8px;padding:10px 12px;margin-bottom:10px}
.card-label{font-size:11px;text-transform:uppercase;letter-spacing:.6px;color:var(--muted);margin-bottom:4px}
.card-link{color:var(--gold);font-weight:600;text-decoration:none;display:inline-block;padding:4px 0}
.card-link:hover{text-decoration:underline}
.sample-quote{font-style:italic;color:#fde68a}
.book-btn{display:flex;align-items:center;gap:10px;width:100%;text-align:left;min-height:48px;padding:10px 12px;margin-bottom:8px;border-radius:8px;border:1px solid var(--border);background:#0e1526;color:var(--ink);cursor:pointer}
.book-spine{width:10px;height:36px;border-radius:3px;flex-shrink:0}
.book-img{display:block;width:100%;height:auto;border-radius:8px;border:1px solid var(--border);background:#0b1020;margin:8px 0 12px;cursor:zoom-in}
.art-lightbox{position:fixed;inset:0;background:rgba(4,8,18,.94);z-index:40;display:none;flex-direction:column}
.art-lightbox.open{display:flex}
.art-lb-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;background:#0f172a;border-bottom:1px solid var(--border);flex-shrink:0}
.art-lb-title{font-size:13px;font-weight:700;color:var(--gold);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.art-lb-scroll{flex:1;overflow:auto;-webkit-overflow-scrolling:touch;touch-action:pan-x pan-y pinch-zoom;padding:12px}
.art-lb-img{display:block;width:220%;max-width:none;height:auto;border-radius:8px;background:#0b1020}
.book-content h2{font-size:15px;color:var(--gold);margin:14px 0 6px}
.book-content h3{font-size:14px;color:var(--teal);margin:12px 0 4px}
.book-content p{margin:0 0 10px;line-height:1.6}
.book-content ul,.book-content ol{margin:0 0 10px;padding-left:20px}
.book-content li{margin:0 0 6px;line-height:1.55}
.book-content code{background:#162038;color:#fde68a;padding:1px 5px;border-radius:4px;font-family:ui-monospace,Consolas,monospace;font-size:12.5px}
.book-content pre{background:#0b1020;border:1px solid var(--border);border-radius:8px;padding:10px;overflow-x:auto;font-family:ui-monospace,Consolas,monospace;font-size:12px;line-height:1.45;color:#cbd5e1;margin:0 0 10px}
.book-table-wrap{overflow-x:auto;margin:10px 0 12px;border:1px solid var(--border);border-radius:8px}
.book-content table{width:100%;border-collapse:collapse;font-size:12px}
.book-content th,.book-content td{padding:6px 8px;border-bottom:1px solid var(--border);text-align:right}
.book-content th:first-child,.book-content td:first-child{text-align:left}
.book-content th{background:#162038;color:var(--gold);font-weight:700}
.book-content tr:last-child td{border-bottom:0}
.toy-box{background:#0b1020;border:1px solid var(--border);border-radius:8px;padding:10px;margin:10px 0;text-align:center}
canvas#toyCanvas{width:100%;max-width:300px;height:auto;border-radius:6px;background:#0a0f1d;display:block;margin:8px auto 0}
.pair-line{margin:0 0 8px;line-height:1.5}
.pair-speaker{color:var(--gold);font-weight:700;margin-right:6px}
.section-hd{font-size:12px;text-transform:uppercase;letter-spacing:.7px;color:var(--teal);margin:12px 0 6px;font-weight:700}
.filter-row{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px}
.empty-main{padding:20px;max-width:560px;margin:0 auto}
`;

export const DECK_JS = `(() => {
  const dataEl = document.getElementById("deck-data");
  if (!dataEl) return;
  let DATA = JSON.parse(dataEl.textContent);
  if (!DATA || !DATA.configured || !DATA.rooms || !DATA.rooms.length) return;

  const canvas = document.getElementById("deckCanvas");
  const ctx = canvas.getContext("2d");
  const stageWrap = document.getElementById("stageWrap");
  const btnAvatar = document.getElementById("btnAvatar");
  const btnSound = document.getElementById("btnSound");
  const btnBooks = document.getElementById("btnBooks");
  const btnMusic = document.getElementById("btnMusic");
  const btnRooms = document.getElementById("btnRooms");
  const roomTitleEl = document.getElementById("roomTitle");
  const roomSubEl = document.getElementById("roomSub");
  const backdrop = document.getElementById("backdrop");
  const drawerTitle = document.getElementById("drawerTitle");
  const drawerSub = document.getElementById("drawerSub");
  const drawerBody = document.getElementById("drawerBody");
  const drawerClose = document.getElementById("drawerClose");

  let roomIdx = 0;
  function curRoom() { return DATA.rooms[roomIdx] || DATA.rooms[0]; }

  const off = document.createElement("canvas");
  const octx = off.getContext("2d");
  octx.imageSmoothingEnabled = false;

  const AVATARS = [
    { name: "Gold", coat: "#eab308", stripe: "#fef08a", hair: "#475569", skin: "#f1c27d" },
    { name: "Teal", coat: "#14b8a6", stripe: "#99f6e4", hair: "#334155", skin: "#f1c27d" },
    { name: "Navy", coat: "#3b82f6", stripe: "#fde047", hair: "#1e293b", skin: "#f1c27d" },
  ];
  let avatarIdx = 0;
  let soundOn = false;
  let audioCtx = null;
  const bgAudio = new Audio();
  bgAudio.loop = true;
  let currentTrackIdx = null;

  const player = { x: curRoom().spawnX, y: curRoom().spawnY, tx: curRoom().spawnX, ty: curRoom().spawnY, facing: "up", step: 0, lookDx: 0 };
  let pendingAction = null;
  let backdropPointerDown = false;
  let rafId = null;
  let lastTs = 0;
  let timeSec = 0;
  let roomFade = 0;
  const dustPuffs = [];
  let dustClock = 0;
  const BLINK_PRIMES = [3.1, 3.7, 4.1, 4.3, 4.7, 5.3, 5.9, 6.1];
  const reduceMotion = Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const motes = Array.from({ length: 6 }, (_, i) => ({
    bx: 34 + i * 48,
    by: 78 + (i % 3) * 44,
    phase: i * 1.37,
    speed: 0.35 + (i % 3) * 0.12,
  }));

  function hasCustomEyePixels(pixels) {
    if (!Array.isArray(pixels)) return false;
    for (const entry of pixels) {
      if (!entry || !Array.isArray(entry.r)) continue;
      for (const rc of entry.r) {
        if (!Array.isArray(rc) || rc.length < 4) continue;
        const x0 = rc[0], y0 = rc[1], x1 = x0 + rc[2] - 1, y1 = y0 + rc[3] - 1;
        if (x1 >= -3 && x0 <= 2 && y1 >= -15 && y0 <= -14) return true;
      }
    }
    return false;
  }

  function formatUnreadBadge(n) {
    return n === 1 ? "1 new reply" : n + " new replies";
  }

  function pickJumpSpot(seat, r) {
    const candidates = [
      [seat.x, seat.y + 30],
      [seat.x, seat.y - 28],
      [seat.x - 24, seat.y],
      [seat.x + 24, seat.y],
      [seat.x - 22, seat.y + 22],
      [seat.x + 22, seat.y + 22],
    ];
    const others = (r.seats || []).filter((o) => o.id !== seat.id);
    let best = clampPos(seat.x, seat.y + 30, r);
    let bestMin = -1;
    for (const [cx, cy] of candidates) {
      const pt = clampPos(cx, cy, r);
      const minD = others.length
        ? Math.min(...others.map((o) => Math.hypot(pt[0] - o.x, pt[1] - o.y)))
        : 999;
      if (minD >= 20) return pt;
      if (minD > bestMin) { bestMin = minD; best = pt; }
    }
    return best;
  }

  const cam = { scale: 2, ox: 0, oy: 0, cssW: 360, cssH: 480, dpr: 1 };

  const stars = (() => {
    let seed = 20270101;
    const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    return Array.from({ length: 48 }, () => ({
      rx: rnd(),
      ry: rnd(),
      phase: rnd() * Math.PI * 2,
      gold: rnd() < 0.22,
    }));
  })();

  const hintTextEl = document.getElementById("hintText");

  function syncRoomHeader() {
    const r = curRoom();
    roomTitleEl.textContent = r.title || DATA.title || "Observation Deck";
    const claimedCount = r.seats.filter((s) => s.claimed).length;
    const waitingCount = r.seats.filter((s) => !s.claimed && s.waiting).length;
    const subParts = [];
    if (r.subtitle) subParts.push(r.subtitle);
    if (claimedCount) subParts.push(claimedCount === 1 ? "1 has a ticket in hand" : claimedCount + " have a ticket in hand");
    else if (waitingCount) subParts.push(waitingCount + " waiting");
    else subParts.push("Quiet deck");
    if (DATA.callActive) subParts.push("Call active (muted)");
    roomSubEl.textContent = subParts.join(" · ");
    if (hintTextEl) {
      hintTextEl.textContent = r.doors && r.doors.length
        ? "Tap floor to walk, or tap a seat, door, Books, or Music."
        : "Tap floor to walk, or tap a seat, Books, or Music.";
    }
    if (off.width !== r.width || off.height !== r.height) {
      off.width = r.width;
      off.height = r.height;
      octx.imageSmoothingEnabled = false;
    }
  }

  function enterRoom(id, spawnX, spawnY, opts = {}) {
    const idx = DATA.rooms.findIndex((r) => r.id === id);
    if (idx < 0) return false;
    roomIdx = idx;
    const r = curRoom();
    player.x = player.tx = Number.isFinite(spawnX) ? spawnX : r.spawnX;
    player.y = player.ty = Number.isFinite(spawnY) ? spawnY : r.spawnY;
    pendingAction = null;
    dustPuffs.length = 0;
    syncRoomHeader();
    if (!opts.silent) {
      if (!reduceMotion) roomFade = 1;
      currentState = { deck: "room", room: r.id, depth: 0 };
      replaceHistory(currentState, formatHash(r.id));
    }
    return true;
  }

  function updateCamera() {
    const r = curRoom();
    const rect = stageWrap.getBoundingClientRect();
    const cssW = Math.max(200, Math.round(rect.width));
    const cssH = Math.max(200, Math.round(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const pw = Math.round(cssW * dpr);
    const ph = Math.round(cssH * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    cam.cssW = cssW;
    cam.cssH = cssH;
    cam.dpr = dpr;
    const fitW = cssW / r.width;
    const fitH = cssH / r.height;
    const scale = cssW < 520 ? Math.max(fitH, 1.9) : Math.min(fitW, fitH);
    cam.scale = scale;
    const viewW = cssW / scale;
    const viewH = cssH / scale;
    cam.ox = viewW >= r.width ? (r.width - viewW) / 2 : Math.max(0, Math.min(r.width - viewW, player.x - viewW / 2));
    cam.oy = viewH >= r.height ? (r.height - viewH) / 2 : Math.max(0, Math.min(r.height - viewH, player.y - viewH / 2));
  }

  function screenToWorld(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: cam.ox + (clientX - rect.left) / cam.scale,
      y: cam.oy + (clientY - rect.top) / cam.scale,
    };
  }

  function clearEl(el) { while (el.firstChild) el.removeChild(el.firstChild); }

  function appendInline(parent, text) {
    const re = /(\\x2a\\x2a[^*]+\\x2a\\x2a|\x60[^\x60]+\x60|\\x2a[^*]+\\x2a)/g;
    let last = 0, m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      const tok = m[0];
      let el;
      if (tok.startsWith("**")) {
        el = document.createElement("strong");
        appendInline(el, tok.slice(2, -2));
      } else if (tok.startsWith("\x60")) {
        el = document.createElement("code");
        el.textContent = tok.slice(1, -1);
      } else {
        el = document.createElement("em");
        appendInline(el, tok.slice(1, -1));
      }
      parent.appendChild(el);
      last = m.index + tok.length;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  }

  function renderBookBlocks(parent, blocks) {
    const wrap = document.createElement("div");
    wrap.className = "book-content";
    for (const blk of blocks || []) {
      if (blk.type === "h2" || blk.type === "h3") {
        const h = document.createElement(blk.type);
        appendInline(h, blk.text);
        wrap.appendChild(h);
      } else if (blk.type === "p") {
        const p = document.createElement("p");
        appendInline(p, blk.text);
        wrap.appendChild(p);
      } else if (blk.type === "pre") {
        const pre = document.createElement("pre");
        pre.textContent = blk.text;
        wrap.appendChild(pre);
      } else if (blk.type === "ul" || blk.type === "ol") {
        const list = document.createElement(blk.type);
        for (const item of blk.items || []) {
          const li = document.createElement("li");
          appendInline(li, item);
          list.appendChild(li);
        }
        wrap.appendChild(list);
      } else if (blk.type === "table") {
        const tw = document.createElement("div");
        tw.className = "book-table-wrap";
        const tbl = document.createElement("table");
        const thead = document.createElement("thead");
        const hr = document.createElement("tr");
        for (const hc of blk.headers || []) {
          const th = document.createElement("th");
          appendInline(th, hc);
          hr.appendChild(th);
        }
        thead.appendChild(hr);
        tbl.appendChild(thead);
        const tbody = document.createElement("tbody");
        for (const row of blk.rows || []) {
          const tr = document.createElement("tr");
          for (const cell of row) {
            const td = document.createElement("td");
            appendInline(td, cell);
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
        tbl.appendChild(tbody);
        tw.appendChild(tbl);
        wrap.appendChild(tw);
      }
    }
    parent.appendChild(wrap);
  }

  function openDrawer(title, sub, buildFn) {
    pendingAction = null;
    backdropPointerDown = false;
    drawerTitle.textContent = title;
    drawerSub.textContent = sub || "";
    clearEl(drawerBody);
    buildFn(drawerBody);
    backdrop.classList.add("open");
    backdrop.setAttribute("aria-hidden", "false");
    drawerBody.scrollTop = 0;
  }

  function closeDrawerDom() {
    backdropPointerDown = false;
    backdrop.classList.remove("open");
    backdrop.setAttribute("aria-hidden", "true");
  }

  const artLb = document.getElementById("artLightbox");
  const artLbImg = document.getElementById("artLbImg");
  const artLbTitle = document.getElementById("artLbTitle");
  const artLbClose = document.getElementById("artLbClose");
  function showArtLightboxDom(src, title) {
    if (!artLb || !artLbImg) return;
    artLbTitle.textContent = title || "Drawing";
    artLbImg.src = src;
    artLbImg.alt = title || "Drawing";
    artLb.classList.add("open");
    artLb.setAttribute("aria-hidden", "false");
  }
  function closeArtLightboxDom() {
    if (!artLb) return;
    artLb.classList.remove("open");
    artLb.setAttribute("aria-hidden", "true");
  }

  function parseHash() {
    const raw = (window.location.hash || "").replace(/^#/, "");
    const params = new URLSearchParams(raw);
    return { room: params.get("room") || "", book: params.get("book") || "" };
  }

  function formatHash(roomId, bookId) {
    let h = "#room=" + encodeURIComponent(roomId);
    if (bookId) h += "&book=" + encodeURIComponent(bookId);
    return h;
  }

  function replaceHistory(st, hash) {
    try { window.history.replaceState(st, "", hash); } catch {}
  }

  function pushHistory(st, hash) {
    try { window.history.pushState(st, "", hash); } catch {}
  }

  let currentState = { deck: "room", room: curRoom().id, depth: 0 };
  let pendingRoomSwitch = null;
  let goingBack = false;
  let goingBackTimer = null;
  let bookshelfScrollTop = 0;

  function triggerBack() {
    if (goingBack) return;
    goingBack = true;
    clearTimeout(goingBackTimer);
    goingBackTimer = setTimeout(() => { goingBack = false; }, 500);
    window.history.back();
  }

  function stepBack() {
    if (currentState && currentState.depth > 0) {
      triggerBack();
      return;
    }
    if (artLb && artLb.classList.contains("open")) {
      closeArtLightboxDom();
      return;
    }
    if (backdrop.classList.contains("open")) {
      closeDrawerDom();
      currentState = { deck: "room", room: curRoom().id, depth: 0 };
      replaceHistory(currentState, formatHash(curRoom().id));
    }
  }

  function openArtLightbox(src, title) {
    if (!artLb || !artLbImg) return;
    showArtLightboxDom(src, title);
    const next = {
      deck: "lightbox",
      room: curRoom().id,
      bookId: currentState.bookId || null,
      from: currentState.from || "direct",
      src,
      title: title || "Drawing",
      depth: currentState.deck === "lightbox" ? currentState.depth : (currentState.depth || 0) + 1,
    };
    if (currentState.deck === "lightbox") replaceHistory(next, window.location.hash || formatHash(curRoom().id, next.bookId));
    else pushHistory(next, window.location.hash || formatHash(curRoom().id, next.bookId));
    currentState = next;
  }

  if (artLbClose) artLbClose.addEventListener("click", stepBack);
  drawerClose.addEventListener("click", stepBack);
  backdrop.addEventListener("pointerdown", (e) => {
    backdropPointerDown = (e.target === backdrop);
  });
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop && backdropPointerDown) stepBack();
    backdropPointerDown = false;
  });
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if ((artLb && artLb.classList.contains("open")) || backdrop.classList.contains("open")) {
      e.preventDefault();
      stepBack();
    }
  });

  function addBlock(parent, label, content, cls = "") {
    if (!content) return;
    const box = document.createElement("div");
    box.className = "card-block";
    const lbl = document.createElement("div");
    lbl.className = "card-label";
    lbl.textContent = label;
    const body = document.createElement("div");
    if (cls) body.className = cls;
    body.textContent = content;
    box.appendChild(lbl);
    box.appendChild(body);
    parent.appendChild(box);
  }

  function playSoftChime() {
    if (!soundOn || DATA.callActive) return;
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(520, audioCtx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(220, audioCtx.currentTime + 0.07);
      gain.gain.setValueAtTime(0.12, audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.08);
      osc.connect(gain); gain.connect(audioCtx.destination);
      osc.start(); osc.stop(audioCtx.currentTime + 0.09);
    } catch {}
  }

  function renderSeat(seat) {
    const head = seat.pronouns ? seat.name + " (" + seat.pronouns + ")" : seat.name;
    const statusSub = seat.claimed && seat.ticket
      ? "Ticket in hand: " + seat.ticket.id
      : seat.waiting && seat.ticket
        ? "Waiting: " + seat.ticket.id
        : "At the bench";
    const statusLabel = seat.claimed ? "Ticket in hand" : seat.waiting ? "Waiting" : "Quiet";
    const statusClass = seat.claimed ? "pill live" : seat.waiting ? "pill ask" : "pill";
    openDrawer(head, (seat.role ? seat.role + " · " : "") + statusSub, (body) => {
      if (seat.portraitUrl) {
        const row = document.createElement("div");
        row.className = "seat-head-row";
        const img = document.createElement("img");
        img.className = "seat-portrait";
        img.src = seat.portraitUrl;
        img.alt = seat.name;
        row.appendChild(img);
        const pills = document.createElement("div");
        const st = document.createElement("span");
        st.className = statusClass;
        st.textContent = statusLabel;
        pills.appendChild(st);
        if (seat.asks && seat.asks.length) {
          const ap = document.createElement("span");
          ap.className = "pill ask";
          ap.textContent = seat.asks.length + " waiting";
          pills.appendChild(ap);
        }
        row.appendChild(pills);
        body.appendChild(row);
      } else {
        const st = document.createElement("span");
        st.className = statusClass;
        st.textContent = statusLabel;
        body.appendChild(st);
        if (seat.sketch) {
          const sk = document.createElement("span");
          sk.className = "pill";
          sk.textContent = "First sketch";
          body.appendChild(sk);
        }
      }

      if (seat.ticket && (seat.claimed || seat.waiting)) {
        const box = document.createElement("div");
        box.className = "card-block";
        const lbl = document.createElement("div");
        lbl.className = "card-label";
        lbl.textContent = seat.claimed ? "Ticket in hand" : "Waiting";
        const a = document.createElement("a");
        a.className = "card-link";
        a.href = seat.ticket.href;
        a.textContent = seat.ticket.id + ": " + seat.ticket.title;
        box.appendChild(lbl);
        box.appendChild(a);
        body.appendChild(box);
      }

      if (seat.asks && seat.asks.length) {
        const box = document.createElement("div");
        box.className = "card-block";
        const lbl = document.createElement("div");
        lbl.className = "card-label";
        lbl.textContent = "Waiting on you (opens on board)";
        box.appendChild(lbl);
        for (const ask of seat.asks) {
          const a = document.createElement("a");
          a.className = "card-link";
          a.href = ask.href;
          a.textContent = ask.ticketId + ": " + (ask.what || ask.title);
          box.appendChild(a);
          box.appendChild(document.createElement("br"));
        }
        body.appendChild(box);
      }

      if (seat.card) {
        addBlock(body, "Voice & Persona", seat.card.voice);
        addBlock(body, "Traits", seat.card.traits);
        if (seat.card.sample) addBlock(body, "Sample line", '"' + seat.card.sample + '"', "sample-quote");
        addBlock(body, "Lounge quirk", seat.card.quirk);
      } else if (seat.bio) {
        addBlock(body, "About", seat.bio);
      }

      const ownBook = seat.bookId
        ? DATA.books.find((b) => b.id === seat.bookId)
        : DATA.books.find((b) => (b.authors && b.authors.includes(seat.id)) || b.author.includes(seat.id));
      if (ownBook) {
        const btn = document.createElement("button");
        btn.className = "ctrl";
        btn.type = "button";
        btn.textContent = "Read: " + ownBook.title;
        btn.addEventListener("click", () => openBook(ownBook, "seat"));
        body.appendChild(btn);
      }
    });
  }

  function openSeat(seat) {
    playSoftChime();
    renderSeat(seat);
    const next = { deck: "seat", room: curRoom().id, seatId: seat.id, depth: 1 };
    if (currentState.deck === "seat" && currentState.seatId === seat.id) replaceHistory(next, formatHash(curRoom().id));
    else pushHistory(next, formatHash(curRoom().id));
    currentState = next;
  }

  function renderBook(book, from) {
    openDrawer(book.title, (book.author ? book.author + " · " : "") + (book.date || ""), (body) => {
      const tag = document.createElement("span");
      tag.className = "pill house";
      tag.textContent = book.tag || "house-only";
      body.appendChild(tag);

      const back = document.createElement("button");
      back.className = "ctrl";
      back.type = "button";
      back.textContent = "All Books";
      back.style.marginBottom = "10px";
      back.addEventListener("click", () => {
        if (from === "books" && currentState.depth > 0) stepBack();
        else openBookshelf({ replace: currentState.depth > 0 });
      });
      body.appendChild(back);

      if (book.artUrl) {
        const img = document.createElement("img");
        img.className = "book-img";
        img.src = book.artUrl;
        img.alt = book.artAlt || book.title;
        img.title = "Tap to enlarge drawing";
        img.addEventListener("click", () => openArtLightbox(book.artUrl, book.title));
        body.appendChild(img);
        const hint = document.createElement("div");
        hint.style.fontSize = "11px";
        hint.style.color = "#94a3b8";
        hint.style.margin = "-6px 0 10px";
        hint.textContent = "Tap drawing to open large (pinch or swipe sideways).";
        body.appendChild(hint);
      }

      if (book.toy && book.toy.kind === "power-walk") {
        const toyCfg = book.toy;
        const toy = document.createElement("div");
        toy.className = "toy-box";
        const btn = document.createElement("button");
        btn.className = "ctrl";
        btn.type = "button";
        btn.textContent = toyCfg.label || ("Trace " + toyCfg.n + " Steps");
        const tc = document.createElement("canvas");
        tc.id = "toyCanvas";
        tc.width = 300;
        tc.height = 240;
        toy.appendChild(btn);
        toy.appendChild(tc);
        body.appendChild(toy);

        const tctx = tc.getContext("2d");
        let pts = null, traceRaf = null;
        function modPow(base, exp, mod) {
          let res = 1;
          let b = base % mod;
          for (let e = 0; e < exp; e++) res = (res * b) % mod;
          return res;
        }
        function computePts() {
          if (pts) return pts;
          const p = toyCfg.n;
          const pw = toyCfg.power;
          let x = 0, y = 0;
          const out = [[0, 0]];
          let minX = 0, maxX = 0, minY = 0, maxY = 0;
          for (let k = 0; k < p; k++) {
            const c = modPow(k, pw, p);
            const ang = (2 * Math.PI * c) / p;
            x += Math.cos(ang);
            y += Math.sin(ang);
            out.push([x, y]);
            if (x < minX) minX = x; if (x > maxX) maxX = x;
            if (y < minY) minY = y; if (y > maxY) maxY = y;
          }
          const span = Math.max(maxX - minX, maxY - minY) || 1;
          pts = out.map(([px, py]) => [
            150 + ((px - (minX + maxX) / 2) / span) * 210,
            120 - ((py - (minY + maxY) / 2) / span) * 195,
          ]);
          return pts;
        }
        function startTrace() {
          if (traceRaf) cancelAnimationFrame(traceRaf);
          const arr = computePts();
          tctx.fillStyle = "#0a0f1d";
          tctx.fillRect(0, 0, tc.width, tc.height);
          let k = 1;
          const stepN = Math.max(1, Math.ceil(arr.length / 72));
          function tick() {
            const end = Math.min(arr.length, k + stepN);
            for (; k < end; k++) {
              const t = k / arr.length;
              tctx.strokeStyle = "hsl(" + Math.round(40 + t * 220) + ", 85%, 62%)";
              tctx.lineWidth = 1.2;
              tctx.beginPath();
              tctx.moveTo(arr[k - 1][0], arr[k - 1][1]);
              tctx.lineTo(arr[k][0], arr[k][1]);
              tctx.stroke();
            }
            if (k < arr.length && backdrop.classList.contains("open")) {
              traceRaf = requestAnimationFrame(tick);
            }
          }
          traceRaf = requestAnimationFrame(tick);
        }
        btn.addEventListener("click", startTrace);
      }

      if (book.blocks && book.blocks.length) {
        renderBookBlocks(body, book.blocks);
      } else if (book.summary) {
        const p = document.createElement("p");
        p.textContent = book.summary;
        body.appendChild(p);
      }
    });
  }

  function openBook(book, from = "direct") {
    if (currentState.deck === "books") bookshelfScrollTop = drawerBody.scrollTop;
    renderBook(book, from);
    const same = currentState.deck === "book" && currentState.bookId === book.id;
    const next = {
      deck: "book",
      room: curRoom().id,
      bookId: book.id,
      from,
      depth: same ? currentState.depth : (currentState.depth || 0) + 1,
    };
    const hash = formatHash(curRoom().id, book.id);
    if (same) replaceHistory(next, hash);
    else pushHistory(next, hash);
    currentState = next;
  }

  let bookFilter = "all";
  function renderBookshelf() {
    openDrawer("Bookshelf", DATA.books.length + " pieces · house-only by default", (body) => {
      const sections = [];
      for (const b of DATA.books) {
        const s = b.section || "Stories";
        if (!sections.includes(s)) sections.push(s);
      }
      if (sections.length > 1) {
        const row = document.createElement("div");
        row.className = "filter-row";
        for (const opt of ["all", ...sections]) {
          const fb = document.createElement("button");
          fb.className = "ctrl";
          fb.type = "button";
          fb.setAttribute("aria-pressed", bookFilter === opt ? "true" : "false");
          fb.textContent = opt === "all" ? "All (" + DATA.books.length + ")" : opt;
          fb.addEventListener("click", () => { bookFilter = opt; bookshelfScrollTop = 0; renderBookshelf(); });
          row.appendChild(fb);
        }
        body.appendChild(row);
      }
      const list = bookFilter === "all" ? DATA.books : DATA.books.filter((b) => (b.section || "Stories") === bookFilter);
      for (const book of list) {
        const btn = document.createElement("button");
        btn.className = "book-btn";
        btn.type = "button";
        const sp = document.createElement("span");
        sp.className = "book-spine";
        sp.style.background = book.spine || "#56b6c2";
        const info = document.createElement("div");
        const t = document.createElement("div");
        t.style.fontWeight = "700";
        t.textContent = book.title;
        const m = document.createElement("div");
        m.style.fontSize = "12px";
        m.style.color = "#94a3b8";
        m.textContent = [book.author, book.date, book.tag].filter(Boolean).join(" · ");
        info.appendChild(t);
        info.appendChild(m);
        btn.appendChild(sp);
        btn.appendChild(info);
        btn.addEventListener("click", () => openBook(book, "books"));
        body.appendChild(btn);
      }
    });
  }

  function openBookshelf(opts = {}) {
    bookshelfScrollTop = 0;
    renderBookshelf();
    const replace = Boolean(opts && opts.replace) || currentState.deck === "books";
    const next = {
      deck: "books",
      room: curRoom().id,
      depth: replace ? Math.max(1, currentState.depth || 1) : 1,
    };
    if (replace) replaceHistory(next, formatHash(curRoom().id));
    else pushHistory(next, formatHash(curRoom().id));
    currentState = next;
  }

  function renderTable() {
    const r = curRoom();
    openDrawer(r.tableTitle || "Round Table", r.tableNote || "Pairs and shared pieces", (body) => {
      if (DATA.pairs && DATA.pairs.length) {
        for (const pair of DATA.pairs) {
          const box = document.createElement("div");
          box.className = "card-block";
          const lbl = document.createElement("div");
          lbl.className = "card-label";
          lbl.textContent = pair.title + (pair.authors ? " · " + pair.authors : "");
          box.appendChild(lbl);
          if (pair.summary) {
            const p = document.createElement("p");
            p.style.margin = "0 0 8px";
            p.textContent = pair.summary;
            box.appendChild(p);
          }
          for (const ln of pair.lines || []) {
            const div = document.createElement("div");
            div.className = "pair-line";
            const sp = document.createElement("span");
            sp.className = "pair-speaker";
            sp.textContent = ln.speaker + ":";
            div.appendChild(sp);
            div.appendChild(document.createTextNode(ln.text));
            box.appendChild(div);
          }
          if (pair.bookId) {
            const linked = DATA.books.find((b) => b.id === pair.bookId);
            if (linked) {
              const btn = document.createElement("button");
              btn.className = "ctrl";
              btn.type = "button";
              btn.textContent = "Read full piece";
              btn.addEventListener("click", () => openBook(linked, "table"));
              box.appendChild(btn);
            }
          }
          body.appendChild(box);
        }
      } else {
        const p = document.createElement("p");
        p.textContent = r.tableNote || "A quiet round table in the center of the deck.";
        body.appendChild(p);
      }
    });
  }

  function openTable() {
    renderTable();
    const next = { deck: "table", room: curRoom().id, depth: 1 };
    if (currentState.deck === "table") replaceHistory(next, formatHash(curRoom().id));
    else pushHistory(next, formatHash(curRoom().id));
    currentState = next;
  }

  function renderMusic() {
    openDrawer("Phonograph", DATA.callActive ? "Quiet while a call is on" : "Sound starts off · crew-made tunes only", (body) => {
      if (DATA.callActive) {
        const note = document.createElement("p");
        note.textContent = "A call is active on the board right now, so deck audio stays quiet.";
        body.appendChild(note);
        return;
      }
      if (!DATA.tracks || !DATA.tracks.length) {
        const note = document.createElement("p");
        note.textContent = "No tunes are in the theme folder yet.";
        body.appendChild(note);
        return;
      }
      for (const tr of DATA.tracks) {
        const btn = document.createElement("button");
        btn.className = "book-btn";
        btn.type = "button";
        const info = document.createElement("div");
        const t = document.createElement("div");
        t.style.fontWeight = "700";
        t.textContent = (currentTrackIdx === tr.idx && !bgAudio.paused ? "Pause: " : "Play: ") + tr.title;
        const m = document.createElement("div");
        m.style.fontSize = "12px";
        m.style.color = "#94a3b8";
        m.textContent = tr.subtitle;
        info.appendChild(t); info.appendChild(m);
        btn.appendChild(info);
        btn.addEventListener("click", () => {
          if (DATA.callActive) return;
          if (currentTrackIdx === tr.idx && !bgAudio.paused) {
            bgAudio.pause();
            currentTrackIdx = null;
            renderMusic();
            return;
          }
          soundOn = true;
          btnSound.setAttribute("aria-pressed", "true");
          btnSound.textContent = "Sound: On";
          currentTrackIdx = tr.idx;
          bgAudio.src = tr.url;
          bgAudio.volume = 0.45;
          bgAudio.play().catch(() => {});
          renderMusic();
        });
        body.appendChild(btn);
      }
    });
  }

  function openMusic() {
    renderMusic();
    const next = { deck: "music", room: curRoom().id, depth: 1 };
    if (currentState.deck === "music") replaceHistory(next, formatHash(curRoom().id));
    else pushHistory(next, formatHash(curRoom().id));
    currentState = next;
  }

  function renderRoomsMenu() {
    openDrawer("Rooms & Crew", "Walk through any door or jump straight to a bench", (body) => {
      const rmHd = document.createElement("div");
      rmHd.className = "section-hd";
      rmHd.textContent = "Rooms";
      body.appendChild(rmHd);

      for (const rm of DATA.rooms) {
        const btn = document.createElement("button");
        btn.className = "book-btn";
        btn.type = "button";
        const info = document.createElement("div");
        const t = document.createElement("div");
        t.style.fontWeight = "700";
        t.textContent = rm.title + (rm.id === curRoom().id ? " (here)" : "");
        const m = document.createElement("div");
        m.style.fontSize = "12px";
        m.style.color = "#94a3b8";
        m.textContent = rm.seats.length + " seats" + (rm.subtitle ? " · " + rm.subtitle : "");
        info.appendChild(t); info.appendChild(m);
        btn.appendChild(info);
        btn.addEventListener("click", () => {
          if (currentState.depth > 0) {
            if (goingBack) return;
            pendingRoomSwitch = { id: rm.id, x: rm.spawnX, y: rm.spawnY };
            triggerBack();
          } else {
            closeDrawerDom();
            enterRoom(rm.id, rm.spawnX, rm.spawnY);
          }
        });
        body.appendChild(btn);
      }

      const allCrew = [];
      for (const rm of DATA.rooms) {
        for (const s of rm.seats || []) {
          const unread = (DATA.unread && DATA.unread[s.id]) || 0;
          const rank = unread > 0 ? 4 : ((s.asks && s.asks.length) || s.waiting) ? 3 : s.claimed ? 2 : 1;
          allCrew.push({ rm, seat: s, unread, rank });
        }
      }
      if (allCrew.length) {
        allCrew.sort((a, b) => b.rank - a.rank || a.seat.name.localeCompare(b.seat.name));
        const crHd = document.createElement("div");
        crHd.className = "section-hd";
        crHd.textContent = "Find a crew member (" + allCrew.length + ")";
        body.appendChild(crHd);

        for (const item of allCrew) {
          const { rm, seat, unread } = item;
          const btn = document.createElement("button");
          btn.className = "book-btn";
          btn.type = "button";
          const info = document.createElement("div");
          const t = document.createElement("div");
          t.style.fontWeight = "700";
          const badge = unread > 0
            ? " · " + formatUnreadBadge(unread)
            : ((seat.asks && seat.asks.length) || seat.waiting)
              ? " · waiting"
              : seat.claimed
                ? " · ticket in hand"
                : "";
          t.textContent = seat.name + badge;
          const m = document.createElement("div");
          m.style.fontSize = "12px";
          m.style.color = "#94a3b8";
          m.textContent = rm.title + (seat.ticket && (seat.claimed || seat.waiting) ? " · " + seat.ticket.id : "");
          info.appendChild(t); info.appendChild(m);
          btn.appendChild(info);
          btn.addEventListener("click", () => {
            const [jx, jy] = pickJumpSpot(seat, rm);
            if (rm.id !== curRoom().id) {
              enterRoom(rm.id, jx, jy, { silent: true });
              if (!reduceMotion) roomFade = 1;
            } else {
              player.x = player.tx = jx;
              player.y = player.ty = jy;
              pendingAction = null;
            }
            if (currentState.depth > 0) {
              renderSeat(seat);
              currentState = { deck: "seat", room: rm.id, seatId: seat.id, depth: 1 };
              replaceHistory(currentState, formatHash(rm.id));
            } else {
              openSeat(seat);
            }
          });
          body.appendChild(btn);
        }
      }
    });
  }

  function openRoomsMenu() {
    renderRoomsMenu();
    const next = { deck: "rooms", room: curRoom().id, depth: 1 };
    if (currentState.deck === "rooms") replaceHistory(next, formatHash(curRoom().id));
    else pushHistory(next, formatHash(curRoom().id));
    currentState = next;
  }

  function renderProp(pr) {
    openDrawer(pr.title || pr.label || "Desk", curRoom().title, (b) => {
      const p = document.createElement("p"); p.textContent = pr.text || ""; b.appendChild(p);
    });
  }

  function openProp(pr, propIdx) {
    renderProp(pr);
    const next = { deck: "prop", room: curRoom().id, propIdx, depth: 1 };
    if (currentState.deck === "prop" && currentState.propIdx === propIdx) replaceHistory(next, formatHash(curRoom().id));
    else pushHistory(next, formatHash(curRoom().id));
    currentState = next;
  }

  function applyHistoryState(st) {
    pendingAction = null;
    if (!st || !st.deck) {
      const h = parseHash();
      const targetRoom = DATA.rooms.some((r) => r.id === h.room) ? h.room : DATA.rooms[0].id;
      if (targetRoom !== curRoom().id) enterRoom(targetRoom, undefined, undefined, { silent: true });
      const book = h.book ? DATA.books.find((b) => b.id === h.book) : null;
      closeArtLightboxDom();
      if (book) {
        renderBook(book, "direct");
        currentState = { deck: "book", room: curRoom().id, bookId: book.id, from: "direct", depth: 0 };
        replaceHistory(currentState, formatHash(curRoom().id, book.id));
      } else {
        closeDrawerDom();
        currentState = { deck: "room", room: curRoom().id, depth: 0 };
        replaceHistory(currentState, formatHash(curRoom().id));
      }
      return;
    }

    const stayInCurrentRoom = st.deck === "room" && currentState.depth > 0 && !pendingRoomSwitch;
    const validRoom = stayInCurrentRoom
      ? curRoom().id
      : (DATA.rooms.some((r) => r.id === st.room) ? st.room : DATA.rooms[0].id);
    if (validRoom !== curRoom().id) enterRoom(validRoom, undefined, undefined, { silent: true });

    if (st.deck === "room") {
      closeArtLightboxDom();
      closeDrawerDom();
      if (pendingRoomSwitch) {
        const sw = pendingRoomSwitch;
        pendingRoomSwitch = null;
        enterRoom(sw.id, sw.x, sw.y);
        return;
      }
      currentState = { deck: "room", room: curRoom().id, depth: 0 };
      if (st.room !== curRoom().id) replaceHistory(currentState, formatHash(curRoom().id));
      return;
    }

    pendingRoomSwitch = null;

    if (st.deck === "lightbox") {
      const book = st.bookId ? DATA.books.find((b) => b.id === st.bookId) : null;
      if (book) renderBook(book, st.from || "direct");
      if (st.src) {
        showArtLightboxDom(st.src, st.title || "Drawing");
        currentState = { ...st, room: curRoom().id };
        return;
      }
    }

    closeArtLightboxDom();

    if (st.deck === "seat") {
      const seat = curRoom().seats.find((s) => s.id === st.seatId);
      if (seat) { renderSeat(seat); currentState = { ...st, room: curRoom().id }; return; }
    } else if (st.deck === "books") {
      renderBookshelf();
      drawerBody.scrollTop = bookshelfScrollTop;
      currentState = { ...st, room: curRoom().id };
      return;
    } else if (st.deck === "book") {
      const book = DATA.books.find((b) => b.id === st.bookId);
      if (book) { renderBook(book, st.from || "direct"); currentState = { ...st, room: curRoom().id }; return; }
    } else if (st.deck === "table") {
      renderTable();
      currentState = { ...st, room: curRoom().id };
      return;
    } else if (st.deck === "music") {
      renderMusic();
      currentState = { ...st, room: curRoom().id };
      return;
    } else if (st.deck === "rooms") {
      renderRoomsMenu();
      currentState = { ...st, room: curRoom().id };
      return;
    } else if (st.deck === "prop") {
      const pr = (curRoom().props || [])[st.propIdx];
      if (pr) { renderProp(pr); currentState = { ...st, room: curRoom().id }; return; }
    }

    closeDrawerDom();
    currentState = { deck: "room", room: curRoom().id, depth: 0 };
    replaceHistory(currentState, formatHash(curRoom().id));
  }

  window.addEventListener("popstate", (e) => {
    goingBack = false;
    clearTimeout(goingBackTimer);
    applyHistoryState(e.state);
  });

  btnAvatar.addEventListener("click", () => {
    avatarIdx = (avatarIdx + 1) % AVATARS.length;
    btnAvatar.textContent = AVATARS[avatarIdx].name;
  });

  btnSound.addEventListener("click", () => {
    soundOn = !soundOn;
    btnSound.setAttribute("aria-pressed", soundOn ? "true" : "false");
    btnSound.textContent = soundOn ? "Sound" : "Muted";
    if (!soundOn) { bgAudio.pause(); currentTrackIdx = null; }
  });

  btnBooks.addEventListener("click", openBookshelf);
  btnMusic.addEventListener("click", openMusic);
  if (btnRooms) {
    if (DATA.rooms.length > 1) {
      btnRooms.hidden = false;
      btnRooms.addEventListener("click", openRoomsMenu);
    } else {
      btnRooms.hidden = true;
    }
  }

  canvas.addEventListener("pointerdown", (e) => {
    if (backdrop.classList.contains("open")) return;
    const r = curRoom();
    const pt = screenToWorld(e.clientX, e.clientY);

    for (const d of r.doors || []) {
      if (pt.x >= d.x - 8 && pt.x <= d.x + d.w + 8 && pt.y >= d.y - 8 && pt.y <= d.y + d.h + 8) {
        player.tx = Math.max(16, Math.min(r.width - 16, d.x + d.w / 2));
        player.ty = Math.max(54, Math.min(r.height - 14, d.y + d.h + 6));
        pendingAction = () => enterRoom(d.toRoom, d.toX, d.toY);
        return;
      }
    }
    if (r.hasShelf && pt.x >= r.shelfX - 8 && pt.x <= r.shelfX + 54 && pt.y >= r.shelfY - 8 && pt.y <= r.shelfY + 34) {
      player.tx = r.shelfX + 24; player.ty = r.shelfY + 34;
      pendingAction = openBookshelf;
      return;
    }
    if (r.hasPhono && pt.x >= r.phonoX - 10 && pt.x <= r.phonoX + 34 && pt.y >= r.phonoY - 10 && pt.y <= r.phonoY + 32) {
      player.tx = r.phonoX + 10; player.ty = r.phonoY + 32;
      pendingAction = openMusic;
      return;
    }
    for (const s of r.seats) {
      if (Math.hypot(pt.x - s.x, pt.y - s.y) < 20) {
        player.tx = s.x; player.ty = Math.min(r.height - 14, s.y + 30);
        pendingAction = () => openSeat(s);
        return;
      }
    }
    const props = r.props || [];
    for (let pi = 0; pi < props.length; pi++) {
      const pr = props[pi];
      if (Math.hypot(pt.x - pr.x, pt.y - pr.y) < 16) {
        player.tx = pr.x; player.ty = Math.min(r.height - 16, pr.y + 16);
        pendingAction = () => openProp(pr, pi);
        return;
      }
    }
    if (r.hasTable && Math.hypot(pt.x - r.tableX, pt.y - r.tableY) < 26) {
      player.tx = r.tableX; player.ty = Math.min(r.height - 16, r.tableY + 32);
      pendingAction = openTable;
      return;
    }
    player.tx = Math.max(16, Math.min(r.width - 16, pt.x));
    player.ty = Math.max(54, Math.min(r.height - 14, pt.y));
    pendingAction = null;
  });

  function drawPixels(gx, gy, pixels, near, tSec) {
    if (!pixels || !pixels.length) return;
    for (const entry of pixels) {
      if (entry.when === "near" && !near) continue;
      if (entry.when === "away" && near) continue;
      if (entry.beat) {
        const phase = tSec % entry.beat[0];
        if (phase < entry.beat[1] || phase >= entry.beat[2]) continue;
      }
      octx.fillStyle = entry.c;
      for (const rc of entry.r) {
        octx.fillRect(gx + rc[0], gy + rc[1], rc[2], rc[3]);
      }
    }
  }

  function drawSprite(x, y, sp, opts = {}) {
    const px = Math.round(x), py = Math.round(y);
    const bob = opts.walking
      ? Math.round(Math.sin(opts.step * 10) * 1)
      : (reduceMotion ? 0 : Math.round(Math.sin(timeSec * 2 + px) * 0.4));
    const gx = px, gy = py + 8 + bob;
    octx.fillStyle = "rgba(0,0,0,0.4)";
    octx.fillRect(px - 6, py + 7, 12, 3);
    if (sp.base !== false) {
      octx.fillStyle = "#1e293b";
      octx.fillRect(px - 4, py + 4, 3, 4);
      octx.fillRect(px + 1, py + 4, 3, 4);
      octx.fillStyle = sp.coat;
      octx.fillRect(px - 5, py - 3 + bob, 10, 8);
      octx.fillStyle = sp.stripe;
      octx.fillRect(px - 1, py - 3 + bob, 2, 7);
      octx.fillStyle = sp.skin;
      octx.fillRect(px - 4, py - 9 + bob, 8, 6);
      octx.fillStyle = sp.hair;
      octx.fillRect(px - 5, py - 11 + bob, 10, 3);
      const customEyes = hasCustomEyePixels(sp.pixels);
      const seed = Number.isInteger(opts.seed) ? opts.seed : (px * 7 + py * 13);
      const period = BLINK_PRIMES[Math.abs(seed) % BLINK_PRIMES.length];
      const phase = (timeSec + (Math.abs(seed) % 19) * 0.23) % period;
      const blinking = !customEyes && !reduceMotion && phase < 0.14;
      const gdx = customEyes ? 0 : (opts.gazeDx === -1 ? -1 : opts.gazeDx === 1 ? 1 : 0);
      octx.fillStyle = "#0f172a";
      if (blinking) {
        octx.fillRect(px - 2 + gdx, py - 6 + bob, 1, 1);
        octx.fillRect(px + 1 + gdx, py - 6 + bob, 1, 1);
      } else {
        octx.fillRect(px - 2 + gdx, py - 7 + bob, 1, 2);
        octx.fillRect(px + 1 + gdx, py - 7 + bob, 1, 2);
      }
    }
    if (sp.pixels && sp.pixels.length) {
      drawPixels(gx, gy, sp.pixels, Boolean(opts.near), timeSec);
    }
    if (opts.working) {
      const pulse = Math.sin(timeSec * 4 + px) > -0.2;
      octx.fillStyle = pulse ? "#4ade80" : "#16a34a";
      octx.fillRect(px + 6, py - 11 + bob, 3, 3);
    }
    if (opts.hasAsks) {
      octx.fillStyle = "#facc15";
      octx.fillRect(px - 8, py - 11 + bob, 3, 3);
    }
  }

  function drawSharpLabel(wx, wy, text, color = "#e2e8f0", dyPx = 12) {
    const sx = (wx - cam.ox) * cam.scale * cam.dpr;
    const sy = (wy - cam.oy) * cam.scale * cam.dpr + dyPx * cam.dpr;
    const fontSize = Math.round(11 * cam.dpr);
    ctx.font = "700 " + fontSize + "px system-ui, -apple-system, Segoe UI, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const tw = ctx.measureText(text).width;
    const padX = 5 * cam.dpr;
    const padY = 2 * cam.dpr;
    ctx.fillStyle = "rgba(11, 16, 32, 0.84)";
    ctx.beginPath();
    ctx.roundRect(sx - tw / 2 - padX, sy - padY, tw + padX * 2, fontSize + padY * 2, 4 * cam.dpr);
    ctx.fill();
    ctx.fillStyle = color;
    ctx.fillText(text, sx, sy);
  }

  function drawRoomToBuffer() {
    const r = curRoom();
    octx.fillStyle = "#16213e";
    octx.fillRect(0, 0, r.width, 50);
    octx.fillStyle = "#2b3a55";
    octx.fillRect(0, 48, r.width, 4);

    if (r.hasWindow) {
      const wx = Math.floor(r.width / 2) - 96;
      octx.fillStyle = "#ca8a04";
      octx.fillRect(wx, 8, 192, 34);
      octx.fillStyle = "#060914";
      octx.fillRect(wx + 2, 10, 188, 30);
      octx.fillStyle = "#4b3818";
      octx.fillRect(wx + 64, 10, 1, 30);
      octx.fillRect(wx + 128, 10, 1, 30);
      for (const st of stars) {
        const bright = reduceMotion ? st.gold : (Math.sin(timeSec * 1.8 + st.phase) > 0.25);
        octx.fillStyle = st.gold ? (bright ? "#fde047" : "#a16207") : (bright ? "#f8fafc" : "#64748b");
        octx.fillRect(wx + 4 + Math.floor(st.rx * 184), 12 + Math.floor(st.ry * 25), 1, 1);
      }
    }

    octx.fillStyle = "#241d18";
    octx.fillRect(0, 52, r.width, r.height - 52);
    octx.fillStyle = "#1c1612";
    for (let y = 58; y < r.height; y += 8) octx.fillRect(0, y, r.width, 1);

    if (r.hasShelf) {
      octx.fillStyle = "#5c3a21";
      octx.fillRect(r.shelfX, r.shelfY, 46, 26);
      octx.fillStyle = "#3b2313";
      octx.fillRect(r.shelfX + 2, r.shelfY + 2, 42, 22);
      const colors = ["#56b6c2", "#facc15", "#f97316", "#a855f7", "#38bdf8", "#4ade80"];
      for (let i = 0; i < Math.min(8, DATA.books.length); i++) {
        octx.fillStyle = DATA.books[i].spine || colors[i % colors.length];
        octx.fillRect(r.shelfX + 4 + (i % 4) * 10, r.shelfY + 4 + Math.floor(i / 4) * 10, 7, 8);
      }
    }

    if (r.hasPhono) {
      octx.fillStyle = "#5c3a21";
      octx.fillRect(r.phonoX, r.phonoY + 10, 22, 14);
      octx.fillStyle = "#eab308";
      octx.fillRect(r.phonoX + 4, r.phonoY + 2, 14, 8);
      octx.fillStyle = "#fef08a";
      octx.fillRect(r.phonoX + 8, r.phonoY + 4, 6, 4);
    }

    for (const d of r.doors || []) {
      octx.fillStyle = "#ca8a04";
      octx.fillRect(d.x - 1, d.y - 1, d.w + 2, d.h + 2);
      octx.fillStyle = "#0f172a";
      octx.fillRect(d.x, d.y, d.w, d.h);
      const doorPulse = reduceMotion ? 0.85 : (0.68 + 0.32 * Math.sin(timeSec * 2.2 + d.x));
      octx.fillStyle = "rgba(56, 189, 248, " + doorPulse.toFixed(2) + ")";
      octx.fillRect(d.x + 3, d.y + 3, d.w - 6, 3);
    }

    if (r.hasTable) {
      if (!reduceMotion) {
        const glowA = 0.05 + 0.03 * Math.sin(timeSec * 1.6);
        octx.fillStyle = "rgba(250, 204, 21, " + glowA.toFixed(3) + ")";
        octx.beginPath(); octx.ellipse(r.tableX, r.tableY, 52, 30, 0, 0, Math.PI * 2); octx.fill();
      }
      octx.fillStyle = "#1a2847";
      octx.beginPath(); octx.ellipse(r.tableX, r.tableY, 44, 24, 0, 0, Math.PI * 2); octx.fill();
      octx.strokeStyle = "#ca8a04"; octx.lineWidth = 1; octx.stroke();
      for (let i = 0; i < 6; i++) {
        const a = (i * Math.PI * 2) / 6 - Math.PI / 2;
        const cx = Math.round(r.tableX + Math.cos(a) * 29);
        const cy = Math.round(r.tableY - 2 + Math.sin(a) * 16);
        octx.fillStyle = "#7c4d2b";
        octx.fillRect(cx - 4, cy - 3, 8, 6);
        octx.fillStyle = "#a16207";
        octx.fillRect(cx - 3, cy - 2, 6, 4);
      }
      octx.fillStyle = "#6b4423";
      octx.beginPath(); octx.ellipse(r.tableX, r.tableY - 2, 22, 13, 0, 0, Math.PI * 2); octx.fill();
      octx.strokeStyle = "#b45309"; octx.stroke();
    }

    for (const pr of r.props || []) {
      const nearProp = Math.hypot(player.x - pr.x, player.y - pr.y) < 34;
      if (pr.pixels && pr.pixels.length) {
        drawPixels(Math.round(pr.x), Math.round(pr.y), pr.pixels, nearProp, timeSec);
      } else {
        octx.fillStyle = "#475569";
        octx.fillRect(pr.x - 6, pr.y - 4, 12, 8);
        octx.fillStyle = "#facc15";
        octx.fillRect(pr.x - 2, pr.y - 2, 4, 4);
      }
    }

    if (!reduceMotion) {
      for (const m of motes) {
        const mx = Math.round(m.bx + Math.sin(timeSec * m.speed + m.phase) * 14);
        const my = Math.round(m.by + Math.cos(timeSec * (m.speed * 0.8) + m.phase) * 6);
        const ma = 0.14 + 0.12 * Math.sin(timeSec * 1.3 + m.phase);
        octx.fillStyle = "rgba(253, 224, 71, " + ma.toFixed(2) + ")";
        octx.fillRect(mx, my, 1, 1);
      }
    }

    for (const puff of dustPuffs) {
      const alpha = Math.max(0, 1 - puff.age / 0.42) * 0.45;
      octx.fillStyle = "rgba(250, 204, 21, " + alpha.toFixed(2) + ")";
      octx.fillRect(Math.round(puff.x), Math.round(puff.y), 2, 2);
    }

    const actors = [
      ...r.seats.map((s, si) => {
        const dxs = player.x - s.x;
        const distS = Math.hypot(dxs, player.y - s.y);
        const gazeDx = distS < 56 ? (dxs < -10 ? -1 : dxs > 10 ? 1 : 0) : 0;
        return { y: s.y, draw: () => drawSprite(s.x, s.y, s.sprite, {
          near: distS < 38,
          gazeDx,
          seed: si + roomIdx * 31,
          working: s.claimed,
          hasAsks: Boolean((s.asks && s.asks.length) || s.waiting),
        }) };
      }),
      { y: player.y, draw: () => drawSprite(player.x, player.y, AVATARS[avatarIdx], {
        walking: Math.hypot(player.tx - player.x, player.ty - player.y) > 1.5,
        step: player.step,
        gazeDx: player.lookDx,
        seed: 99,
      }) },
    ];
    actors.sort((a, b) => a.y - b.y);
    for (const a of actors) a.draw();
  }

  function clampPos(nx, ny, r) {
    let x = Math.max(16, Math.min(r.width - 16, nx));
    let y = Math.max(54, Math.min(r.height - 14, ny));
    if (r.hasTable) {
      const rx = 28, ry = 18;
      const dx = (x - r.tableX) / rx;
      const dy = (y - (r.tableY - 2)) / ry;
      const d = Math.hypot(dx, dy);
      if (d < 1) {
        const ang = d > 0.001 ? Math.atan2(dy, dx) : Math.PI / 2;
        x = r.tableX + Math.cos(ang) * rx;
        y = (r.tableY - 2) + Math.sin(ang) * ry;
      }
    }
    return [x, y];
  }

  function stepFrame(ts) {
    const dt = lastTs ? Math.min(0.05, (ts - lastTs) / 1000) : 0.016;
    lastTs = ts;
    timeSec += dt;

    const r = curRoom();
    const [gx, gy] = clampPos(player.tx, player.ty, r);
    const dx = gx - player.x;
    const dy = gy - player.y;
    const dist = Math.hypot(dx, dy);
    if (dist > 1.5) {
      const go = Math.min(76 * dt, dist);
      let [nx, ny] = clampPos(player.x + (dx / dist) * go, player.y + (dy / dist) * go, r);
      if (r.hasTable && Math.hypot(nx - player.x, ny - player.y) < go * 0.35) {
        const sx = player.x - r.tableX, sy = player.y - (r.tableY - 2);
        const len = Math.hypot(sx, sy) || 1;
        const side = sx * dy - sy * dx < 0 ? -1 : 1;
        [nx, ny] = clampPos(player.x - (sy / len) * go * side, player.y + (sx / len) * go * side, r);
      }
      player.x = nx;
      player.y = ny;
      player.step += dt;
      player.lookDx = dx < -2 ? -1 : dx > 2 ? 1 : 0;
      if (!reduceMotion) {
        dustClock += dt;
        if (dustClock >= 0.18) {
          dustClock = 0;
          dustPuffs.push({ x: player.x - 1, y: player.y + 6, age: 0 });
          if (dustPuffs.length > 10) dustPuffs.shift();
        }
      }
    } else {
      player.lookDx = 0;
      if (pendingAction) {
        const fn = pendingAction;
        pendingAction = null;
        fn();
      }
    }
    for (let i = dustPuffs.length - 1; i >= 0; i--) {
      dustPuffs[i].age += dt;
      dustPuffs[i].y -= 6 * dt;
      if (dustPuffs[i].age >= 0.42) dustPuffs.splice(i, 1);
    }
    if (roomFade > 0) roomFade = Math.max(0, roomFade - dt / 0.18);

    updateCamera();
    drawRoomToBuffer();

    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = "#090d1a";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(
      off, 0, 0, r.width, r.height,
      -cam.ox * cam.scale * cam.dpr,
      -cam.oy * cam.scale * cam.dpr,
      r.width * cam.scale * cam.dpr,
      r.height * cam.scale * cam.dpr
    );

    if (r.hasShelf) drawSharpLabel(r.shelfX + 23, r.shelfY - 3, "BOOKS", "#facc15", -6);
    if (r.hasPhono) drawSharpLabel(r.phonoX + 11, r.phonoY - 3, "MUSIC", "#facc15", -6);
    for (const d of r.doors || []) drawSharpLabel(d.x + d.w / 2, d.y - 4, d.label, "#38bdf8", -6);
    for (const s of r.seats) drawSharpLabel(s.x, s.y, s.name, s.claimed ? "#86efac" : s.waiting ? "#fde68a" : "#e2e8f0", 12);
    drawSharpLabel(player.x, player.y, "You", "#fde68a", 12);

    if (roomFade > 0) {
      ctx.fillStyle = "rgba(6, 9, 20, " + roomFade.toFixed(2) + ")";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }

    rafId = requestAnimationFrame(stepFrame);
  }

  async function pollState() {
    if (document.hidden) return;
    try {
      const res = await fetch("/api/deck/state", { cache: "no-store" });
      if (!res.ok) return;
      const fresh = await res.json();
      if (!fresh || !fresh.configured) return;
      DATA.callActive = Boolean(fresh.callActive);
      if (DATA.callActive && !bgAudio.paused) { bgAudio.pause(); currentTrackIdx = null; }
      const seatMap = fresh.seats || {};
      for (const localRm of DATA.rooms || []) {
        for (const ls of localRm.seats || []) {
          const fs = seatMap[ls.id];
          if (!fs) continue;
          ls.claimed = Boolean(fs.claimed);
          ls.waiting = Boolean(fs.waiting);
          ls.ticket = fs.ticket || null;
          ls.asks = Array.isArray(fs.asks) ? fs.asks : [];
        }
      }
      syncRoomHeader();
    } catch {}
  }

  setInterval(pollState, 30000);

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      bgAudio.pause();
      currentTrackIdx = null;
      if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    } else if (!rafId) {
      lastTs = 0;
      rafId = requestAnimationFrame(stepFrame);
      pollState();
    }
  });

  syncRoomHeader();
  applyHistoryState(window.history.state);
  rafId = requestAnimationFrame(stepFrame);
})();
`;

export function deckPage(snapshot, _who, { hasThemeStyle = false } = {}) {
  const themeLink = hasThemeStyle ? '<link rel="stylesheet" href="/theme/style.css">' : '';
  if (!snapshot || !snapshot.configured) {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Observation Deck</title><link rel="stylesheet" href="/deck.css">${themeLink}</head>
<body><div class="app"><header class="topbar"><div class="brand"><a class="back-link" href="/">muster</a><div class="title-wrap"><div class="title">Observation Deck</div></div></div></header>
<main class="empty-main"><p>The deck has no rooms configured in the theme folder yet.</p></main></div></body></html>`;
  }
  const title = snapshot.title || 'Observation Deck';
  const bookCount = Array.isArray(snapshot.books) ? snapshot.books.length : 0;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(title)}</title><link rel="stylesheet" href="/deck.css">${themeLink}</head>
<body><div class="app">
<header class="topbar">
  <div class="brand">
    <a class="back-link" href="/">muster</a>
    <div class="title-wrap">
      <div class="title" id="roomTitle">${esc(title)}</div>
      <div class="subtitle" id="roomSub"></div>
    </div>
  </div>
  <div class="top-actions">
    <button class="ctrl" id="btnAvatar" type="button" aria-label="Change coat">Gold</button>
    <button class="ctrl" id="btnSound" type="button" aria-pressed="false">Muted</button>
  </div>
</header>
<div class="stage-wrap" id="stageWrap">
  <canvas id="deckCanvas" aria-label="16-bit Observation Deck"></canvas>
</div>
<footer class="hintbar">
  <span class="hint-text" id="hintText">Tap floor to walk, or tap a seat, Books, or Music.</span>
  <div class="quick-btns">
    <button class="ctrl" id="btnRooms" type="button" hidden>Rooms</button>
    <button class="ctrl" id="btnBooks" type="button">Books (${bookCount})</button>
    <button class="ctrl" id="btnMusic" type="button">Music</button>
  </div>
</footer>
</div>
<div class="drawer-backdrop" id="backdrop" aria-hidden="true">
  <div class="drawer" role="dialog" aria-modal="true" aria-labelledby="drawerTitle">
    <div class="drawer-head">
      <div><div class="drawer-title" id="drawerTitle"></div><div class="drawer-sub" id="drawerSub"></div></div>
      <button class="drawer-close" id="drawerClose" type="button">Close</button>
    </div>
    <div class="drawer-body" id="drawerBody"></div>
  </div>
</div>
<div class="art-lightbox" id="artLightbox" aria-hidden="true">
  <div class="art-lb-bar">
    <span class="art-lb-title" id="artLbTitle">Drawing</span>
    <button class="drawer-close" id="artLbClose" type="button">Close</button>
  </div>
  <div class="art-lb-scroll">
    <img class="art-lb-img" id="artLbImg" alt="">
  </div>
</div>
<script id="deck-data" type="application/json">${safeJsonScript(snapshot)}</script>
<script src="/deck.js" defer></script>
</body></html>`;
}

export function hasCustomEyePixels(pixels) {
  if (!Array.isArray(pixels)) return false;
  for (const entry of pixels) {
    if (!entry || !Array.isArray(entry.r)) continue;
    for (const rc of entry.r) {
      if (!Array.isArray(rc) || rc.length < 4) continue;
      const x0 = rc[0], y0 = rc[1], x1 = x0 + rc[2] - 1, y1 = y0 + rc[3] - 1;
      if (x1 >= -3 && x0 <= 2 && y1 >= -15 && y0 <= -14) return true;
    }
  }
  return false;
}

export function formatUnreadBadge(n) {
  return n === 1 ? "1 new reply" : `${n} new replies`;
}

export function sortDeckCrew(rooms, unreadMap = null) {
  const allCrew = [];
  for (const rm of rooms || []) {
    for (const s of rm.seats || []) {
      const unread = (unreadMap && unreadMap[s.id]) || 0;
      const rank = unread > 0 ? 4 : ((s.asks && s.asks.length) || s.waiting) ? 3 : s.claimed ? 2 : 1;
      allCrew.push({ roomId: rm.id, seat: s, unread, rank });
    }
  }
  allCrew.sort((a, b) => b.rank - a.rank || String(a.seat.name || "").localeCompare(String(b.seat.name || "")));
  return allCrew;
}

export function pickJumpSpot(seat, room) {
  const clamp = (nx, ny) => {
    let x = Math.max(16, Math.min((room.width || 320) - 16, nx));
    let y = Math.max(54, Math.min((room.height || 224) - 14, ny));
    if (room.hasTable) {
      const rx = 28, ry = 18;
      const dx = (x - room.tableX) / rx;
      const dy = (y - (room.tableY - 2)) / ry;
      const d = Math.hypot(dx, dy);
      if (d < 1) {
        const ang = d > 0.001 ? Math.atan2(dy, dx) : Math.PI / 2;
        x = room.tableX + Math.cos(ang) * rx;
        y = (room.tableY - 2) + Math.sin(ang) * ry;
      }
    }
    return [x, y];
  };
  const candidates = [
    [seat.x, seat.y + 30],
    [seat.x, seat.y - 28],
    [seat.x - 24, seat.y],
    [seat.x + 24, seat.y],
    [seat.x - 22, seat.y + 22],
    [seat.x + 22, seat.y + 22],
  ];
  const others = (room.seats || []).filter((o) => o.id !== seat.id);
  let best = clamp(seat.x, seat.y + 30);
  let bestMin = -1;
  for (const [cx, cy] of candidates) {
    const pt = clamp(cx, cy);
    const minD = others.length
      ? Math.min(...others.map((o) => Math.hypot(pt[0] - o.x, pt[1] - o.y)))
      : 999;
    if (minD >= 20) return pt;
    if (minD > bestMin) { bestMin = minD; best = pt; }
  }
  return best;
}
