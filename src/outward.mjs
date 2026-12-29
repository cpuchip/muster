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

function outwardStateOf(t, sharedActive, now, eventsOf) {
  if (!sharedActive) {
    if (Number.isFinite(t.sharedEndedAt) && now - t.sharedEndedAt < NO_LONGER_SHARED_MS) {
      return 'no_longer_shared';
    }
    return null;
  }
  if (t.state === 'queued') return 'planned';
  if (t.state === 'claimed') return 'working';
  if (t.state === 'claimed_done') {
    return t.check && t.check.kind === 'human' ? 'waiting' : 'working';
  }
  if (t.state === 'needs_lead' || t.state === 'needs_foreman' || t.state === 'needs_human' || t.state === 'blocked') {
    return 'waiting';
  }
  if (t.state === 'checked_done') return 'done';
  // Failed or canceled shared tickets show no_longer_shared for one day after the fail/cancel event
  // (never t.updated, so later house notes/attachments/links cannot resurrect a closed ticket).
  const endedAt = closedEventAt(t, eventsOf);
  if (Number.isFinite(endedAt) && now - endedAt < NO_LONGER_SHARED_MS) {
    return 'no_longer_shared';
  }
  return null;
}

function outwardWaitsOf(t, state) {
  if (state === 'done' || state === 'no_longer_shared') return 'nobody';
  if (typeof t.shared_wait === 'string' && WAITS_SET.has(t.shared_wait)) return t.shared_wait;
  if (t.state === 'needs_human') return 'a_person';
  if (t.state === 'claimed_done' && t.check && t.check.kind === 'human') return 'a_person';
  if (t.state === 'blocked' && t.hold && t.hold.kind === 'human') return 'a_person';
  return 'nobody';
}

function outwardQuestionOf(t, state) {
  if (state === 'done' || state === 'no_longer_shared') return null;
  if (typeof t.shared_against !== 'string' || !t.shared_against.trim() || t.shared_against.length > OUTWARD_AGAINST_MAX) {
    return null;
  }
  const openHumanAsk = asksOf(t).find((a) =>
    a && a.to === 'human' && !a.action
    && typeof a.what === 'string' && a.what.trim().length > 0 && a.what.length <= OUTWARD_QUESTION_MAX
    && Array.isArray(a.options) && a.options.length >= 2 && a.options.length <= 4
    && a.options.every((opt) => typeof opt === 'string' && opt.trim().length > 0 && opt.length <= OUTWARD_CHOICE_MAX),
  );
  if (!openHumanAsk) return null;
  return {
    text: String(openHumanAsk.what),
    choices: openHumanAsk.options.map((opt) => String(opt)),
    against: String(t.shared_against),
  };
}

function outwardNotesOf(t, state, eventsOf) {
  if (state === 'no_longer_shared') return [];
  const evs = eventsOf(t.id);
  const shared = [];
  for (const e of evs) {
    if (e.kind !== 'note' || e.audience !== 'shared') continue;
    if (typeof e.text !== 'string' || !e.text.trim() || e.text.length > OUTWARD_NOTE_MAX) continue;
    shared.push({ text: String(e.text) });
  }
  return shared.slice(-OUTWARD_MAX_NOTES);
}

/* Build { v: 1, lines } field-by-field from the ticket store. */
export function buildOutwardPayload(S, eventsOf, sharedProjects, now) {
  const lines = [];
  for (const t of S.tickets.values()) {
    if (typeof t.shared_ref !== 'string' || !OUTWARD_REF_RE.test(t.shared_ref)) continue;
    if (typeof t.shared_title !== 'string' || !t.shared_title.trim() || t.shared_title.length > OUTWARD_TITLE_MAX) continue;
    const projectAllowed = sharedProjects instanceof Set && sharedProjects.has(t.project);
    const sharedActive = t.shared === true && projectAllowed;
    const state = outwardStateOf(t, sharedActive, now, eventsOf);
    if (!state) continue;
    const teamWith = typeof t.shared_with === 'string' && WITH_SET.has(t.shared_with) ? t.shared_with : 'us';
    const waits = outwardWaitsOf(t, state);
    const question = outwardQuestionOf(t, state);
    const notes = outwardNotesOf(t, state, eventsOf);
    lines.push({
      ref: String(t.shared_ref),
      title: String(t.shared_title),
      with: teamWith,
      state,
      waits,
      question,
      notes,
    });
  }
  lines.sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  return {
    v: OUTWARD_VERSION,
    lines: lines.slice(0, OUTWARD_MAX_LINES),
  };
}
