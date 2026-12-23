/* liberty.mjs: daily free-time wake for seats that worked or spoke within the lookback window (T433).
 *
 * Pure: config validation, local-time clock formatting, and non-recursive seat qualification.
 * Liberty wakes carry no ticket, no lease, and no follow-up; they live in inbox/meta (operational only, no RULES change).
 */

const HOUR = 60 * 60 * 1000;
const SEAT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ALLOWED_KEYS = new Set(['enabled', 'at', 'tz', 'windowHours', 'cooldownHours', 'exclude', 'brief']);
const RESERVED_SERVICES = ['muster', 'chillacks', 'board', 'hub', 'human', 'service', 'system'];
const INFRA_NAME_RE = /(?:^|[-_.])(relay|bridge)s?(?:$|[-_.])/i;

const lowerSet = (arr) => new Set((arr || []).filter((x) => typeof x === 'string' && x).map((x) => x.toLowerCase()));

export const DEFAULT_LIBERTY_BRIEF =
  'Liberty time: this time is yours, with no ticket and no lease attached. '
  + 'Pick something you can finish without the human; it does not need to be useful to the human or come from the task list. '
  + 'If you need a tool or purchase, file an ask on the board to check budget, never buy anything yourself. '
  + 'Shared box or GPU work still needs a holding. '
  + 'Write what you did in your notes. "Nothing today" is a fine answer.';

function parseClockMinute(raw) {
  if (typeof raw !== 'string') return null;
  const m = /^(\d{2}):(\d{2})$/.exec(raw.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

export function localClock(at, tz) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = fmt.formatToParts(new Date(at));
  const get = (type) => parts.find((p) => p.type === type)?.value || '';
  const day = `${get('year')}-${get('month')}-${get('day')}`;
  const minute = (Number(get('hour')) % 24) * 60 + Number(get('minute'));
  return { day, minute };
}

export function parseLibertyConfig(cfg = {}) {
  if (cfg && typeof cfg === 'object') {
    const near = Object.keys(cfg).find((k) => k !== 'liberty' && /^libe?r(t|y)/i.test(k));
    if (near) throw new Error(`liberty: the config has "${near}", which the board would ignore; the setting is spelled liberty`);
  }
  const raw = cfg && typeof cfg === 'object' ? cfg.liberty : undefined;
  const off = {
    enabled: false,
    at: null,
    targetMinute: null,
    tz: null,
    windowHours: 18,
    cooldownHours: 2,
    exclude: [],
    brief: DEFAULT_LIBERTY_BRIEF,
  };
  if (raw === undefined || raw === null || raw === false) return off;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('liberty: must be an object { enabled, at, tz, windowHours } or false');
  }
  for (const k of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(k)) throw new Error(`liberty: unknown setting "${k}"`);
  }
  const enabled = raw.enabled === undefined ? true : raw.enabled;
  if (typeof enabled !== 'boolean') throw new Error('liberty.enabled: must be true or false');

  let atStr = null;
  let targetMinute = null;
  if (raw.at !== undefined && raw.at !== null && raw.at !== '') {
    targetMinute = parseClockMinute(raw.at);
    if (targetMinute === null) throw new Error('liberty.at: must be "HH:MM" on a 24-hour clock (e.g. "21:00")');
    atStr = raw.at.trim();
  } else if (enabled) {
    throw new Error('liberty.at: must be "HH:MM" on a 24-hour clock (e.g. "21:00")');
  }

  let tz = null;
  if (raw.tz !== undefined && raw.tz !== null && raw.tz !== '') {
    if (typeof raw.tz !== 'string' || !raw.tz.trim()) {
      throw new Error('liberty.tz: must be an IANA time zone name (e.g. "America/Chicago")');
    }
    tz = raw.tz.trim();
    try {
      new Intl.DateTimeFormat('en-CA', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    } catch {
      throw new Error(`liberty.tz: "${tz}" is not a time zone this machine knows`);
    }
  } else if (enabled) {
    throw new Error('liberty.tz: must be an IANA time zone name (e.g. "America/Chicago")');
  }

  const windowHours = raw.windowHours === undefined ? 18 : raw.windowHours;
  if (typeof windowHours !== 'number' || !Number.isFinite(windowHours) || windowHours < 1 || windowHours > 24) {
    throw new Error('liberty.windowHours: must be a number from 1 to 24');
  }

  const cooldownHours = raw.cooldownHours === undefined ? 2 : raw.cooldownHours;
  if (typeof cooldownHours !== 'number' || !Number.isFinite(cooldownHours) || cooldownHours < 1 || cooldownHours > 12) {
    throw new Error('liberty.cooldownHours: must be a number from 1 to 12');
  }

  let exclude = [];
  if (raw.exclude !== undefined && raw.exclude !== null) {
    if (!Array.isArray(raw.exclude) || raw.exclude.length > 100 || !raw.exclude.every((x) => typeof x === 'string' && SEAT_RE.test(x))) {
      throw new Error('liberty.exclude: must be a list of valid seat names');
    }
    exclude = [...new Set(raw.exclude)];
  }

  let brief = DEFAULT_LIBERTY_BRIEF;
  if (raw.brief !== undefined && raw.brief !== null) {
    if (typeof raw.brief !== 'string' || !raw.brief.trim() || raw.brief.length > 2000) {
      throw new Error('liberty.brief: must be 1 to 2000 characters');
    }
    brief = raw.brief.trim();
  }

  return {
    enabled,
    at: atStr,
    targetMinute,
    tz,
    windowHours,
    cooldownHours,
    exclude,
    brief,
  };
}

/* Select seats that qualify for today's liberty wake:
 * - Eligible candidates are unrevoked seat/foreman token holders (seats) PLUS hub speakers without a board token
 *   (T469), excluding humans, board/hub services, relays/bridges, non-seat or revoked-only tokens (nonSeats),
 *   channels, and cfg.exclude.
 * - Must not already have received a liberty wake for localDay.
 * - Must have non-heartbeat board ticket activity OR non-ack hub speech (not addressed to a service)
 *   strictly within [windowStart, at], where windowStart = max(at - windowMs, lastLibertyAt + cooldownMs).
 *   This guarantees liberty wakes and liberty-session activity never recursively trigger tomorrow's wake. */
export function selectLibertySeats({
  seats = [],
  humans = [],
  nonSeats = [],
  boardName = null,
  events = [],
  hub = null,
  libertySent = {},
  deliveredLiberty = {},
  cfg,
  at,
  localDay,
}) {
  if (!cfg || !cfg.enabled) return [];
  const humanLower = lowerSet(humans);
  const excludeLower = lowerSet(cfg.exclude);
  const nonSeatLower = lowerSet(nonSeats);
  const windowMs = cfg.windowHours * HOUR;
  const cooldownMs = cfg.cooldownHours * HOUR;
  const serviceLower = lowerSet([
    ...RESERVED_SERVICES,
    ...(hub && Array.isArray(hub.services) ? hub.services : []),
    ...(typeof boardName === 'string' && boardName ? [boardName] : []),
  ]);

  const isEligible = (name, fromBoardToken) => {
    if (typeof name !== 'string' || !name || name.startsWith('#') || !SEAT_RE.test(name)) return false;
    const low = name.toLowerCase();
    if (humanLower.has(low) || excludeLower.has(low) || serviceLower.has(low)) return false;
    if (!fromBoardToken && (nonSeatLower.has(low) || INFRA_NAME_RE.test(name))) return false;
    return true;
  };

  const boardSeatSet = new Set();
  const candidateSet = new Set();
  for (const s of seats) {
    if (isEligible(s, true)) {
      boardSeatSet.add(s);
      candidateSet.add(s);
    }
  }

  const lastHubHour = new Map();
  if (hub && Array.isArray(hub.names) && Array.isArray(hub.hours)) {
    for (const bucket of hub.hours) {
      if (!bucket || !Number.isFinite(bucket.h) || bucket.h >= at || !Array.isArray(bucket.e)) continue;
      for (const edge of bucket.e) {
        if (!Array.isArray(edge) || edge.length < 3) continue;
        const [fromIdx, toIdx, kind] = edge;
        if (kind === 1) continue; // silent ack is not speaking
        const sender = hub.names[fromIdx];
        const target = hub.names[toIdx];
        if (typeof target === 'string' && serviceLower.has(target.toLowerCase())) continue;
        const fromBoard = boardSeatSet.has(sender);
        if (!fromBoard && !isEligible(sender, false)) continue;
        candidateSet.add(sender);
        const prev = lastHubHour.get(sender) ?? -Infinity;
        if (bucket.h > prev) lastHubHour.set(sender, bucket.h);
      }
    }
  }

  const candidates = [...candidateSet].sort((a, b) => a.localeCompare(b));
  if (!candidates.length) return [];

  const lastEventAt = new Map();
  for (const e of events) {
    if (!e || e.kind === 'heartbeat' || !boardSeatSet.has(e.by)) continue;
    if (!Number.isFinite(e.at) || e.at > at) continue;
    const prev = lastEventAt.get(e.by) ?? -Infinity;
    if (e.at > prev) lastEventAt.set(e.by, e.at);
  }

  const due = [];
  for (const seat of candidates) {
    const sent = libertySent && Object.hasOwn(libertySent, seat) ? libertySent[seat] : null;
    if (sent && sent.day === localDay) continue;
    const queuedAt = sent && Number.isFinite(sent.at) ? sent.at : 0;
    const deliveredAt = deliveredLiberty && Object.hasOwn(deliveredLiberty, seat) && Number.isFinite(deliveredLiberty[seat]) ? deliveredLiberty[seat] : 0;
    const lastLibertyAt = Math.max(queuedAt, deliveredAt);
    const lookbackStart = at - windowMs;
    const cooldownEnd = lastLibertyAt > 0 ? lastLibertyAt + cooldownMs : 0;
    const eventWindowStart = Math.max(lookbackStart, cooldownEnd);
    if (eventWindowStart >= at) continue;

    const evAt = lastEventAt.get(seat);
    const hubH = lastHubHour.get(seat);
    const evOk = evAt !== undefined && evAt >= eventWindowStart;
    // Hub buckets floor timestamps to hour starts [h, h + HOUR): include a bucket overlapping lookbackStart,
    // while strictly requiring bucket.h >= cooldownEnd so post-liberty cooldown speech can never leak through.
    const hubOk = hubH !== undefined && (hubH + HOUR) > lookbackStart && hubH >= cooldownEnd;
    if (evOk || hubOk) {
      due.push(seat);
    }
  }
  return due;
}
