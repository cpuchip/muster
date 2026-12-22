/* watchers.mjs: operational check-ins from periodic box watchers (T457 step 1).
 *
 * Each configured watcher entry ties ONE existing collector or reporter token name to ONE box, so a token can
 * report only for its own box (zero new tokens needed, zero seat tokens accepted). Check-ins live strictly in an
 * operational SQLite table and metadata (never in events, never in backups, RULES stays unchanged) and never touch
 * seat presence, heartbeats, leases, or T433 liberty qualification.
 *
 * An entry may name a seat in `tell`: silence and return then go to that seat as a wake of kind 'watcher', which stays
 * owed until the room hands it over, and never to the human's phone. Without `tell` the board pages, as before.
 *
 * `"only": true` on an entry keeps its token to check-ins: the board refuses it everywhere else (a collector may
 * otherwise post counts, box checks and sign-in dates too).
 */

const SAFE_ID = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const ALLOWED_TOP_KEYS = new Set(['boxes']);
const ALLOWED_ENTRY_KEYS = new Set(['box', 'token', 'watcher', 'everyMinutes', 'graceMinutes', 'tell', 'only']);
const ALLOWED_POST_KEYS = new Set(['watcher', 'box', 'everyMinutes', 'ok', 'checked', 'stalled']);

export function parseWatchersConfig(cfg = {}) {
  const near = Object.keys(cfg).find((k) => k !== 'watchers' && /^watch(er|rs)$/i.test(k));
  if (near) throw new Error(`watchers: config has "${near}", which the board would ignore; the setting is spelled watchers`);
  const raw = cfg.watchers;
  if (raw === undefined || raw === null || raw === false) return { entries: new Map() };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('watchers: config must be an object');
  for (const k of Object.keys(raw)) {
    if (!ALLOWED_TOP_KEYS.has(k)) throw new Error(`watchers: unknown key "${k}"`);
  }
  const list = raw.boxes;
  if (list === undefined || list === null) return { entries: new Map() };
  if (!Array.isArray(list)) throw new Error('watchers.boxes: must be an array');

  const entries = new Map();
  const seenTokens = new Map(); // watcher -> Map(token -> box)
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`watchers.boxes[${i}]: must be an object`);
    }
    for (const k of Object.keys(item)) {
      if (!ALLOWED_ENTRY_KEYS.has(k)) throw new Error(`watchers.boxes[${i}]: unknown key "${k}"`);
    }
    const box = typeof item.box === 'string' ? item.box.trim() : '';
    if (!SAFE_ID.test(box)) throw new Error(`watchers.boxes[${i}].box: must match ${SAFE_ID}`);
    const token = typeof item.token === 'string' ? item.token.trim() : '';
    if (!token || token.length > 64) throw new Error(`watchers.boxes[${i}].token: must be a non-empty token name`);
    const watcher = item.watcher === undefined ? 'stall-watch' : (typeof item.watcher === 'string' ? item.watcher.trim() : '');
    if (!SAFE_ID.test(watcher)) throw new Error(`watchers.boxes[${i}].watcher: must match ${SAFE_ID}`);

    const everyMinutes = item.everyMinutes === undefined ? 5 : item.everyMinutes;
    if (!Number.isInteger(everyMinutes) || everyMinutes < 1 || everyMinutes > 1440) {
      throw new Error(`watchers.boxes[${i}].everyMinutes: must be an integer from 1 to 1440`);
    }
    const graceMinutes = item.graceMinutes === undefined ? Math.max(15, everyMinutes * 3) : item.graceMinutes;
    if (!Number.isInteger(graceMinutes) || graceMinutes < 1 || graceMinutes > 2880) {
      throw new Error(`watchers.boxes[${i}].graceMinutes: must be an integer from 1 to 2880`);
    }

    const tell = item.tell === undefined ? null : item.tell;
    if (tell !== null && !(typeof tell === 'string' && SAFE_ID.test(tell))) {
      throw new Error(`watchers.boxes[${i}].tell: must be a seat name matching ${SAFE_ID}`);
    }

    if (item.only !== undefined && typeof item.only !== 'boolean') throw new Error(`watchers.boxes[${i}].only: must be true or false`);

    const key = `${watcher}:${box}`;
    if (entries.has(key)) throw new Error(`watchers.boxes[${i}]: duplicate watcher entry "${key}"`);
    let tokMap = seenTokens.get(watcher);
    if (!tokMap) { tokMap = new Map(); seenTokens.set(watcher, tokMap); }
    if (tokMap.has(token)) {
      throw new Error(`watchers.boxes[${i}]: token "${token}" may report for only one box (already tied to "${tokMap.get(token)}")`);
    }
    tokMap.set(token, box);
    entries.set(key, { key, watcher, box, token, everyMinutes, graceMinutes, tell, only: item.only === true });
  }
  return { entries };
}

export function checkWatcherPost(body, actor, watchersCfg, at) {
  if (!watchersCfg || !watchersCfg.entries || watchersCfg.entries.size === 0) {
    return { ok: false, status: 403, code: 'role', message: 'no watchers are configured on this board' };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, code: 'bad_request', message: 'body must be a JSON object' };
  }
  for (const k of Object.keys(body)) {
    if (!ALLOWED_POST_KEYS.has(k)) {
      return { ok: false, status: 400, code: 'bad_request', message: `unknown watcher check-in field "${k}"` };
    }
  }
  const watcher = body.watcher === undefined ? 'stall-watch' : (typeof body.watcher === 'string' ? body.watcher.trim() : '');
  if (!SAFE_ID.test(watcher)) return { ok: false, status: 400, code: 'bad_request', message: 'invalid watcher name' };
  const box = typeof body.box === 'string' ? body.box.trim() : '';
  if (!SAFE_ID.test(box)) return { ok: false, status: 400, code: 'bad_request', message: 'invalid box name' };
  if (typeof body.ok !== 'boolean') return { ok: false, status: 400, code: 'bad_request', message: 'ok must be true or false' };
  const checked = body.checked === undefined ? 0 : body.checked;
  if (!Number.isInteger(checked) || checked < 0 || checked > 10000) {
    return { ok: false, status: 400, code: 'bad_request', message: 'checked must be an integer from 0 to 10000' };
  }
  const stalled = body.stalled === undefined ? 0 : body.stalled;
  if (!Number.isInteger(stalled) || stalled < 0 || stalled > 10000) {
    return { ok: false, status: 400, code: 'bad_request', message: 'stalled must be an integer from 0 to 10000' };
  }
  if (body.everyMinutes !== undefined && (!Number.isInteger(body.everyMinutes) || body.everyMinutes < 1 || body.everyMinutes > 1440)) {
    return { ok: false, status: 400, code: 'bad_request', message: 'everyMinutes must be an integer from 1 to 1440' };
  }

  const key = `${watcher}:${box}`;
  const entry = watchersCfg.entries.get(key);
  if (!entry) {
    return { ok: false, status: 403, code: 'role', message: 'this box is not configured for watcher check-ins' };
  }
  if (actor.role !== 'collector' && actor.role !== 'reporter') {
    return { ok: false, status: 403, code: 'role', message: 'watcher check-ins require a configured collector or reporter token' };
  }
  if (actor.name !== entry.token) {
    return { ok: false, status: 403, code: 'role', message: 'this token may not report for that watcher box' };
  }

  return {
    ok: true,
    entry,
    row: {
      key,
      watcher,
      box,
      at,
      ok: body.ok,
      checked,
      stalled,
      by: actor.name,
    },
  };
}
