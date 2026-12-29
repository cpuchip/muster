/* outward.mjs: contract v1 for linked boards (outward-only shared lines).
 *
 * Builds the outward JSON strictly field-by-field from scratch: never clones a ticket and deletes keys.
 * Carries no ticket numbers, no timestamps, no counters, no writer names, no box or seat names.
 */
import { randomBytes } from 'node:crypto';
import { asksOf } from './state.mjs';

export const OUTWARD_VERSION = 1;
export const OUTWARD_MAX_LINES = 40;
export const OUTWARD_REF_LEN = 16;
export const OUTWARD_REF_RE = /^[a-f0-9]{16}$/;
export const OUTWARD_TITLE_MAX = 120;
export const OUTWARD_AGAINST_MAX = 160;
export const OUTWARD_NOTE_MAX = 500;
export const OUTWARD_MAX_NOTES = 5;
export const OUTWARD_QUESTION_MAX = 200;
export const OUTWARD_CHOICE_MAX = 60;
export const OUTWARD_WITH = ['us', 'them', 'both'];
export const OUTWARD_WAITS = ['nobody', 'a_person', 'the_other_team', 'a_computer'];
export const OUTWARD_STATES = ['planned', 'working', 'waiting', 'done', 'no_longer_shared'];
export const NO_LONGER_SHARED_MS = 24 * 60 * 60 * 1000;
export const GATE_FAILED_NOTE = "a line didn't pass";

const WITH_SET = new Set(OUTWARD_WITH);
const WAITS_SET = new Set(OUTWARD_WAITS);
const STATE_KEEP_RANK = { waiting: 0, working: 1, planned: 2, done: 3, no_longer_shared: 4 };

/* Parse cfg.sharedProjects: empty list by default (= nothing is shared).
 * Throws on misnamed keys or invalid entries so a typo stops the board at start. */
export function parseSharedProjects(cfg = {}) {
  if (!cfg || typeof cfg !== 'object') return new Set();
  const typo = Object.keys(cfg).find((k) => k !== 'sharedProjects' && /^shared[_-]?projects?$/i.test(k));
  if (typo) {
    throw new Error(`sharedProjects: the config has "${typo}", which the board would ignore; the setting is spelled sharedProjects`);
  }
  const raw = cfg.sharedProjects;
  if (raw === undefined || raw === null) return new Set();
  if (!Array.isArray(raw)) throw new Error('sharedProjects must be an array of project names');
  const out = new Set();
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i];
    if (typeof v !== 'string' || !v.trim() || v.length > 60) {
      throw new Error(`sharedProjects[${i}] must be a non-empty project name`);
    }
    out.add(v.trim());
  }
  return out;
}

/* Random 16-character hex reference, created once per shared ticket and never derived from the ticket number. */
export function generateSharedRef(existingRefs = new Set()) {
  for (let i = 0; i < 64; i++) {
    const ref = randomBytes(8).toString('hex');
    if (ref.length === OUTWARD_REF_LEN && !existingRefs.has(ref)) return ref;
  }
  throw new Error('could not generate a unique shared ref');
}

function closedEventAt(t, eventsOf) {
  const evs = eventsOf(t.id);
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i];
    if (e && (e.kind === 'fail' || e.kind === 'cancel') && Number.isFinite(e.at)) {
      return e.at;
    }
  }
  return null;
}

/* Outward question: strictly lead-written fields tied to ONE specific open human ask by id.
 * Never reads house ask wording or choices, and never attaches to any other ask. */
function outwardQuestionOf(t, sharedActive) {
  if (!sharedActive) return null;
  if (t.state === 'checked_done' || t.state === 'failed' || t.state === 'canceled') return null;
  if (typeof t.shared_ask !== 'string' || !t.shared_ask.trim()) return null;
  const openSharedAsk = asksOf(t).find((a) => a && a.id === t.shared_ask && a.to === 'human' && !a.action);
  if (!openSharedAsk) return null;
  if (typeof t.shared_question !== 'string' || !t.shared_question.trim() || t.shared_question.length > OUTWARD_QUESTION_MAX) {
    return null;
  }
  if (!Array.isArray(t.shared_choices) || t.shared_choices.length < 2 || t.shared_choices.length > 4
    || !t.shared_choices.every((opt) => typeof opt === 'string' && opt.trim().length > 0 && opt.length <= OUTWARD_CHOICE_MAX)) {
    return null;
  }
  if (typeof t.shared_against !== 'string' || !t.shared_against.trim() || t.shared_against.length > OUTWARD_AGAINST_MAX) {
    return null;
  }
  return {
    text: String(t.shared_question),
    choices: t.shared_choices.map((opt) => String(opt)),
    against: String(t.shared_against),
  };
}

function outwardStateOf(t, sharedActive, now, eventsOf, hasSharedQuestion) {
  if (!sharedActive) {
    if (Number.isFinite(t.sharedEndedAt) && now - t.sharedEndedAt < NO_LONGER_SHARED_MS) {
      return 'no_longer_shared';
    }
    return null;
  }
  const explicitWait = typeof t.shared_wait === 'string' && WAITS_SET.has(t.shared_wait) && t.shared_wait !== 'nobody';
  if (t.state === 'queued') return 'planned';
  if (t.state === 'claimed') return explicitWait ? 'waiting' : 'working';
  if (t.state === 'claimed_done') {
    return (t.check && t.check.kind === 'human') || explicitWait ? 'waiting' : 'working';
  }
  // An unshared house ask does not flip outward state to waiting; only an explicitly shared ask
  // or an explicit shared_wait set by the lead moves outward state to waiting.
  if (t.state === 'needs_lead' || t.state === 'needs_foreman' || t.state === 'needs_human') {
    return hasSharedQuestion || explicitWait ? 'waiting' : 'working';
  }
  if (t.state === 'blocked') return 'waiting';
  if (t.state === 'checked_done') return 'done';
  // Failed or canceled shared tickets show no_longer_shared for one day after the fail/cancel event
  // (never t.updated, so later house notes/attachments/links cannot resurrect a closed ticket).
  const endedAt = closedEventAt(t, eventsOf);
  if (Number.isFinite(endedAt) && now - endedAt < NO_LONGER_SHARED_MS) {
    return 'no_longer_shared';
  }
  return null;
}

function outwardWaitsOf(t, state, hasSharedQuestion) {
  if (state === 'done' || state === 'no_longer_shared') return 'nobody';
  if (typeof t.shared_wait === 'string' && WAITS_SET.has(t.shared_wait)) return t.shared_wait;
  if (hasSharedQuestion) return 'a_person';
  if (t.state === 'claimed_done' && t.check && t.check.kind === 'human') return 'a_person';
  if (t.state === 'blocked' && t.hold && t.hold.kind === 'human') return 'a_person';
  return 'nobody';
}

function outwardNotesOf(t, state, eventsOf) {
  if (state === 'no_longer_shared') return [];
  const retracted = new Set(Array.isArray(t.shared_retracted_notes) ? t.shared_retracted_notes : []);
  const evs = eventsOf(t.id);
  const shared = [];
  for (const e of evs) {
    if (e.kind !== 'note' || e.audience !== 'shared' || e.call === true) continue;
    if (retracted.has(e.seq)) continue;
    if (typeof e.text !== 'string' || !e.text.trim() || e.text.length > OUTWARD_NOTE_MAX) continue;
    shared.push({ text: String(e.text) });
  }
  return shared.slice(-OUTWARD_MAX_NOTES);
}

/* Build { v: 1, lines } field-by-field from the ticket store.
 * If more than OUTWARD_MAX_LINES exist, drop no_longer_shared and done ones first (never waiting/active),
 * call opts.onOverflow(dropped) to log the drop without ticket names, then sort kept lines by ref. */
export function buildOutwardPayload(S, eventsOf, sharedProjects, now, opts = {}) {
  const lines = [];
  for (const t of S.tickets.values()) {
    if (typeof t.shared_ref !== 'string' || !OUTWARD_REF_RE.test(t.shared_ref)) continue;
    if (typeof t.shared_title !== 'string' || !t.shared_title.trim() || t.shared_title.length > OUTWARD_TITLE_MAX) continue;
    const projectAllowed = sharedProjects instanceof Set && sharedProjects.has(t.project);
    const sharedActive = t.shared === true && projectAllowed;
    const question = outwardQuestionOf(t, sharedActive);
    const state = outwardStateOf(t, sharedActive, now, eventsOf, question !== null);
    if (!state) continue;
    const teamWith = typeof t.shared_with === 'string' && WITH_SET.has(t.shared_with) ? t.shared_with : 'us';
    const waits = outwardWaitsOf(t, state, question !== null);
    const notes = outwardNotesOf(t, state, eventsOf);
    lines.push({
      ref: String(t.shared_ref),
      title: String(t.shared_title),
      with: teamWith,
      state,
      waits,
      question: state === 'done' || state === 'no_longer_shared' ? null : question,
      notes,
    });
  }
  let kept = lines;
  if (lines.length > OUTWARD_MAX_LINES) {
    const dropped = lines.length - OUTWARD_MAX_LINES;
    kept = [...lines]
      .sort((a, b) => (STATE_KEEP_RANK[a.state] ?? 9) - (STATE_KEEP_RANK[b.state] ?? 9)
        || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0))
      .slice(0, OUTWARD_MAX_LINES);
    if (typeof opts.onOverflow === 'function') opts.onOverflow(dropped, lines.length);
  }
  kept.sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  return {
    v: OUTWARD_VERSION,
    lines: kept,
  };
}
