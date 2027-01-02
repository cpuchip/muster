/* state.mjs: muster's ticket rules.
 *
 * Pure: no clock, no disk, no network. The server passes `now` (ms since the epoch) and the actor in, appends the
 * events decide() returns to the log, and rebuilds everything on start by replaying the log through apply().
 * Two properties everything else leans on:
 *   - apply() reads nothing but the event, so a replay is the same state on any machine with any settings;
 *   - decide() builds every event from values it has checked (short, well-formed strings; finite numbers), so
 *     nothing a caller sends can sit in the log and break a later reader.
 *
 * Roles: `seat` (a worker; a seat named as a project's lead also steers that project), `foreman` (steers every
 * project, triages asks, decides them only under a grant the human made), `human` (decides anything), `service`
 * (the board's own checker and clock, never a token).
 */
import { firstLine } from './line.mjs';

/* The version of these rules. Every event carries it, and a log written under other rules is refused whole
 * rather than folded into something its writers did not mean. */
export const RULES = 17; // 3: a ticket keeps its files (attach). 4: an asker takes back its own ask (withdraw_approval). 5: holdings (hold_grant, hold_extend, hold_close). 6: a seat's day (day_set). 7: goal tickets (goal on open and set; answers and spent on done). 8: a seat that takes a goal off does not work that ticket until someone who did not take it off sets one (goalLiftedBy). 9: second readers (readers on open and set): a named reader writes notes and attaches files on the ticket, and never passes its check. 10: blind reads, a choice per ticket (blind on open and set; on a blind ticket with readers, until its reads open, a reader's marked read and the reviewer's notes are sealed, neither attaches a file, the reviewer adds no link and gives its verdict only after they open; reads_open, by the human or by the board when every reader and the reviewer has marked a read, the ticket closes, 48 hours pass after done, or no reader is left, opens them for good; making a ticket blind again starts a new round), and a reviewer notes on a closed ticket.
// 11, the board read like an issue tracker (epic T242, 2026-12-04), five additions under one number:
//   T243 epics: epic on open and set; an epic is named E with its number (T stays the id, in every event), an E is read
//     wherever a ticket is named and refused for a ticket that is not an epic; done, and a passing check, are refused on
//     an epic while a child (a ticket whose parent it is) is open; no open child is put under a closed epic.
//   T244 the ask on every card: nothing in the rules (the views name the latest decided ask).
//   T245 several open asks on one ticket: request_approval while others wait (up to LIMITS.openAsks); asks holds them,
//     approval stays the first; promote, answer, decide, withdraw and expire name their ask and check that ask; the
//     ticket waits at the stage nearest the human and its work goes on when the last closes; an ask that expires, or a
//     re-ask taken back, while others are open leaves its hold waiting (heldAfter) until they close.
//   T246 typed links: relates (a list) and duplicates (one ticket) on open and set, named by T or E and kept by T.
//   T247 repo links: repo (owner/name) on open and set.
// 12, wake on time and on events (epic E276, 2026-12-06):
//   notBefore (a UTC epoch-ms time) on open and set: worker is not woken and ticket is not claimable before then,
//     combining with blockedBy; only the lead, the router or the human sets it.
//   gate (true/false) on open and set: a timed gate ticket with notBefore and no worker (and no epic/goal) that the
//     board closes itself (gate_close) at notBefore once any blockers are done, waking tickets blockedBy it.
// 13, preview links on cards and ticket pages (T309, 2026-12-13):
//   preview ([{label, url}], up to LIMITS.previews http/https links) on open and set; replaces the whole list on set
//     and clears on []; the ticket's worker (on open tickets), lead, router or human may set it.
// 14, read-only viewer role and ask ready_for tags (T432, T435, T436, 2026-12-20):
//   T432 viewer: read-only token role in TOKEN_ROLES (GET tickets, one ticket, projects and holdings only; not backed up).
//   T435 ready_for: optional tag (decision | phone | office | quiet | setup | time) on request_approval and promote;
//     omitted when unset so older tickets without ready_for fold identically to rules 13.
//   T436 tag_approval: event kind ({ approval, from, to }) setting ready_for only on any open ask or to-do at any stage.
// 15, human decision effects on asks (T447, 2026-12-21):
//   Optional effects map on request_approval ({ [option]: { check?, reviewer? } }), decided only by the human (never
//   under a grant) and applied atomically in decide_approval (applied) setting check/checkBy and/or reviewer/reviewerBy.
//   Omitted when unset so earlier rules 2..14 records fold identically.
// 16, deferring an ask or to-do ("Not now", T498, 2026-12-23):
//   defer_approval event ({ approval, defer: { until, when, label } } or { approval, clear: true }) puts a human-stage
//   ask or to-do off until a UTC epoch ms time (comes back by itself) or until the asking seat/worker/lead/router/human
//   brings back an own-words deferral (until: null, when: string). Deferred asks never expire while put off and omit
//   a.deferred when unset so earlier rules 2..15 records fold identically.
// 16 (additive, no new event kinds): outward shared lines and per-note audience:
//   shared, shared_ref, shared_title, shared_wait, shared_with, shared_against on open and set (lead/foreman/human only,
//   only for projects listed in config.sharedProjects), plus optional audience ("house" | "shared", default "house") on
//   note events (shared only on a currently shared ticket, 1..500 chars, never by editing an older note). All fields are
//   omitted when unset so earlier records fold identically and rules 16 deploys stay cleanly reversible.
/* the oldest rules whose events this code still folds faithfully; older or newer than the range is refused */
export const OLDEST_RULES = 2;
export const STATES = ['queued', 'claimed', 'needs_lead', 'needs_foreman', 'needs_human', 'blocked', 'claimed_done', 'checked_done', 'failed', 'canceled'];
export const OPEN = new Set(['queued', 'claimed', 'needs_lead', 'needs_foreman', 'needs_human', 'blocked', 'claimed_done']);
export const CLOSED = new Set(['checked_done', 'failed', 'canceled']);
export const WAITING = new Set(['needs_lead', 'needs_foreman', 'needs_human']);
export const CHECK_KINDS = new Set(['commit', 'ci', 'review', 'human']);
export const DEFAULT_LEASE_MS = 60 * 60 * 1000;
export const DEFAULT_TRIAGE_MS = 4 * 60 * 60 * 1000;
export const DEFAULT_LEAD_TRIAGE_MS = 60 * 60 * 1000;
export const RESERVED_NAMES = new Set(['board', 'human', 'service', 'system']);
/* An ask must fit a phone screen. */
// why, note, reason and evidence raised 2026-11-22 on Michael's word (in chat, asked about the why cap: "Raise the ones
// that bite"), measured that day over 81 tickets: 14 notes and 14 evidences within 15% of the old caps (a note of 3,992 of
// 4,000, an evidence of exactly 1,000, a why of 1,999). The asks on his short list (what, askWhy, against, option) stay
// phone-sized: none came close.
export const LIMITS = { title: 200, why: 8000, project: 60, label: 40, labels: 10, note: 16000, sharedNote: 500, sharedTitle: 120, sharedAgainst: 160, url: 500, linkLabel: 100, previews: 4, previewLabel: 40,
  what: 200, askWhy: 600, against: 600, option: 60, options: 4, openAsks: 5, reason: 1000, evidence: 4000, decisionNote: 1000, scope: 300, kind: 40, blockers: 20, file: 8 * 1024 * 1024, files: 20, fileName: 120, readers: 5, deferWhen: 200, deferLabel: 60 };
export const isDeferred = (a, at) => Boolean(a && a.deferred && (a.deferred.until === null || (Number.isFinite(a.deferred.until) && at < a.deferred.until)));
/* what each request reads beyond kind, ticket, seq, lease and quiet. Any other key is a misnamed field, dropped without
 * a word until 2026-11-26 (vllm sent note for evidence on a done, and the ticket closed with no account): done and
 * check_result refuse one, since what it carried is the account of the work; the rest succeed and name it as ignored */
export const READY_FOR = ['decision', 'phone', 'office', 'quiet', 'setup', 'time'];
export const READY_FOR_LABELS = {
  decision: 'A decision',
  phone: 'At your phone',
  office: 'In your office',
  quiet: 'A quiet room',
  setup: 'Setting something up',
  time: 'A block of time',
};

export const FIELDS = { open: ['title', 'why', 'project', 'labels', 'owner', 'worker', 'reviewer', 'readers', 'blind', 'check', 'blockedBy', 'parent', 'goal', 'epic', 'relates', 'duplicates', 'repo', 'notBefore', 'gate', 'preview', 'shared', 'shared_title', 'shared_wait', 'shared_with', 'shared_against'],
  claim: [], heartbeat: ['hours'], note: ['text', 'read', 'about', 'audience', 'call'], reads_open: ['why'], link: ['url', 'label'], set: ['fields'], reassign: ['to'],
  request_approval: ['what', 'why', 'against', 'action', 'options', 'grantKind', 'recommend', 'expiresAt', 'expiresInMinutes', 'ready_for', 'effects'],
  promote: ['approval', 'recommend', 'against', 'ready_for'], tag_approval: ['approval', 'ready_for'], defer_approval: ['approval', 'until', 'when', 'label', 'clear'], answer: ['approval', 'note'], decide_approval: ['approval', 'choice', 'note', 'ends', 'grant'],
  withdraw_approval: ['approval', 'reason'], block: ['reason'], unblock: [], done: ['evidence', 'skipped', 'answers', 'spent'], check_result: ['pass', 'evidence', 'method'],
  overturn: ['approval', 'note'], reopen: ['note'], fail: ['reason'], cancel: ['reason'], gate_close: [],
  hold_grant: ['resource', 'holder', 'terms', 'from', 'until', 'claim', 'request', 'ticket', 'boxCheck'],
  hold_extend: ['holding', 'until', 'terms'], hold_close: ['holding', 'released', 'reading'],
  hold_request: ['resource', 'seat', 'terms', 'lengthMinutes', 'ticket'],
  hold_withdraw: ['request', 'reason'],
  hold_refuse: ['request', 'reason'],
  hold_reorder: ['resource', 'order', 'request', 'toEnd', 'reason'],
  hold_queue_pause: ['resource', 'paused', 'reason', 'failedCheck'],
  day_set: ['date', 'lines', 'journals'] };
const COMMON_FIELDS = ['kind', 'ticket', 'seq', 'lease', 'quiet'];
export const strayFields = (req) => (req && FIELDS[req.kind] ? Object.keys(req).filter((k) => !COMMON_FIELDS.includes(k) && !FIELDS[req.kind].includes(k)) : []);

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PROJECT = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/;
const TICKET = /^T[1-9][0-9]{0,8}$/;
const EPIC = /^E[1-9][0-9]{0,8}$/;
const APPROVAL = /^[AD][1-9][0-9]{0,8}$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*\/[A-Za-z0-9_][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*$/;
const SHA = /^[0-9a-fA-F]{7,40}$/;
const REF = /^[A-Za-z0-9_][A-Za-z0-9_\/-]*(\.[A-Za-z0-9_\/-]+)*$/;
const WORKFLOW = /^[A-Za-z0-9][A-Za-z0-9_. -]{0,99}$/;
const ISO_UTC = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/;
const MIN_NOT_BEFORE_MS = Date.UTC(2000, 0, 1);
const MAX_NOT_BEFORE_MS = Date.UTC(2100, 0, 1);
const SHARED_WAITS = new Set(['nobody', 'a_person', 'the_other_team', 'a_computer']);
const SHARED_WITHS = new Set(['us', 'them', 'both']);
const SHARED_REF_RE = /^[a-f0-9]{16}$/;
const SETTABLE = new Set(['title', 'why', 'project', 'labels', 'owner', 'reviewer', 'readers', 'blind', 'check', 'worker', 'blockedBy', 'parent', 'goal', 'epic', 'relates', 'duplicates', 'repo', 'notBefore', 'gate', 'preview', 'shared', 'shared_title', 'shared_wait', 'shared_with', 'shared_ask', 'shared_question', 'shared_choices', 'shared_against', 'shared_retracted_notes']);

/* An epic is a ticket marked epic: true. It is named E with its own number as well as T (E242 is T242); T stays its
 * id, in the record and in every event, so an E is read where it is given and never written down. ticketRef(S, ref)
 * -> {t} for a T of a ticket that exists or an E of an epic that exists, else {code, error}: an E that names a ticket
 * that is not an epic is refused plainly, as is a name that is neither (Michael, 2026-12-04, T243) */
export function ticketRef(S, ref) {
  if (typeof ref !== 'string') return { code: 'no_ticket', error: 'no ticket named' };
  if (TICKET.test(ref)) { const t = S.tickets.get(ref); return t ? { t } : { code: 'no_ticket', error: `no ticket ${ref}` }; }
  if (EPIC.test(ref)) {
    const t = S.tickets.get('T' + ref.slice(1));
    if (!t) return { code: 'no_ticket', error: `no ticket ${ref}` };
    return t.epic === true ? { t } : { code: 'not_epic', error: `${t.id} is not an epic, so it has no E number; name it ${t.id}`, t };
  }
  return { code: 'no_ticket', error: `no ticket ${short(ref)}` };
}
export const epicName = (t) => (t && t.epic === true ? 'E' + t.id.slice(1) : t ? t.id : '');
/* the tickets whose parent is this one and that are still open */
export const openChildren = (S, t) => [...S.tickets.values()].filter((u) => u.parent === t.id && OPEN.has(u.state)).map((u) => u.id);
/* who may lift a hold: the higher number lifts the lower one's, never the other way */
const RANK = { worker: 0, lead: 1, foreman: 2, human: 3 };
const HOLD_NEEDS = { worker: 0, lead: 1, foreman: 2, human: 3, expired: 3, overturn: 3 };

export const ACTION_OPTIONS = ['Done', 'Not doing this', 'Find another way']; // the third: Michael, 2026-12-02
const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_MAX_HOLD_MS = 12 * HOUR_MS;
export function newStore({ leaseMs = DEFAULT_LEASE_MS, triageMs = DEFAULT_TRIAGE_MS, leadTriageMs = DEFAULT_LEAD_TRIAGE_MS } = {}) {
  return { tickets: new Map(), grants: new Map(), projects: new Map(), holdings: new Map(), holdRequests: new Map(), holdQueues: new Map(), days: new Map(), nextTicket: 1, nextApproval: 1, leaseMs, triageMs, leadTriageMs };
}

const refuse = (code, message) => ({ ok: false, code, message });
const accept = (events) => ({ ok: true, events });
/* onWord(t, humans): will this ticket close on its worker's word, with nobody asked to check it? Only when its
 * check says there is nothing to judge (human, mode ack); the human himself set that check (humans: his names; no
 * seat, lead or router can, and none of them can rewrite the task he marked: see set); its last check
 * did not fail (what he sent back comes back to him); and nobody but its present worker has ever worked on it
 * (work handed on mid-way gets his tap). Never a ticket with a goal: whether its limits held is judged by someone else. */
export const onWord = (t, humans) => !t.goal && !!t.check && t.check.kind === 'human' && t.check.mode === 'ack'
  && (humans || []).includes(t.checkBy) && !(t.lastCheck && t.lastCheck.pass === false) && (t.workedBy || []).every((n) => n === t.worker);
export const validName = (v) => typeof v === 'string' && NAME.test(v) && !RESERVED_NAMES.has(v.toLowerCase());
const short = (v) => (typeof v === 'string' ? v.slice(0, 20) : '?');

/* text(v, max): a well-formed string no longer than max. need=true also refuses an empty one. */
export const CTRL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
export const hasControl = (v) => typeof v === 'string' && CTRL_RE.test(v);
function text(v, max, need = false) {
  return typeof v === 'string' && v.length <= max && v.isWellFormed() && (!need || v.trim().length > 0);
}
const optText = (v, max) => v === undefined || v === null || text(v, max);

/* a forge check may name only the repositories the operator listed ("owner/name" or "owner/*"); none listed, any */
function repoAllowed(repo, list) {
  if (!Array.isArray(list) || list.length === 0) return true;
  const r = repo.toLowerCase();
  return list.some((p) => typeof p === 'string' && (p.endsWith('/*') ? r.startsWith(p.slice(0, -1).toLowerCase()) : p.toLowerCase() === r));
}

/* Ruled GPU names from config (T302): one list matching fleet-ops collectors/gpus.json.
 * Adding a card is strictly a config change; non-GPU resources and past holdings are untouched. */
const GPU_UUID_RE = /\bgpu-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const GPU_WORDS = new Set(['gpu', 'gpus', 'cuda', 'vram', 'rtx', 'gtx', 'nvidia', 'geforce', 'quadro', 'tesla', 'rocm']);
const CARD_WORDS = new Set(['card', 'cards']);
const GPU_MODELS = new Set(['3080', '3090', '4080', '4090', '5080', '5090', 'a100', 'h100', 'h200', 'l40', 'l40s', 'a6000', 'b200']);
const normResource = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const splitWords = (s) => String(s).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const splitParts = (words) => words.flatMap((w) => w.match(/[a-z]+|[0-9]+/g) || []);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function normalizeGpus(raw) {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) throw new Error('gpus: must be an array of GPU resource names or objects');
  const seen = new Set();
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const obj = typeof item === 'string' ? { resource: item } : item;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error(`gpus[${i}]: each entry must be a resource string or an object with "resource"`);
    }
    if (!text(obj.resource, HOLD.resource, true)) {
      throw new Error(`gpus[${i}]: resource must be 1 to ${HOLD.resource} characters`);
    }
    const resource = obj.resource.trim();
    if (seen.has(resource)) throw new Error(`gpus: duplicate GPU resource "${resource}"`);
    seen.add(resource);
    const derivedBox = resource.toLowerCase().endsWith('-gpu') ? resource.slice(0, -4).toLowerCase() : null;
    const box = typeof obj.box === 'string' && obj.box.trim() ? obj.box.trim().toLowerCase() : derivedBox;
    const host = typeof obj.host === 'string' && obj.host.trim() ? obj.host.trim().toLowerCase() : null;
    const uuid = typeof obj.uuid === 'string' && obj.uuid.trim() ? obj.uuid.trim().toLowerCase() : null;
    const card = typeof obj.card === 'string' && obj.card.trim() ? obj.card.trim() : null;
    const aliases = Array.isArray(obj.aliases)
      ? obj.aliases.filter((a) => typeof a === 'string' && a.trim()).map((a) => normResource(a))
      : [];
    const boxNames = new Set([box, host, derivedBox].filter(Boolean));
    const cardWords = card ? splitWords(card) : [];
    const cardParts = splitParts(cardWords);
    const cardTokens = new Set([...cardWords, ...cardParts].filter((t) => t.length >= 3));
    const cardModelTokens = new Set([...cardTokens].filter((t) => !GPU_WORDS.has(t)));
    out.push({
      resource, box, host, uuid, card, aliases,
      norm: normResource(resource),
      boxNames, cardTokens, cardModelTokens,
    });
  }
  return out.length ? out : null;
}

export function checkGpuResource(resource, gpus) {
  if (!Array.isArray(gpus) || gpus.length === 0) return { ok: true };
  if (gpus.some((g) => g.resource === resource)) return { ok: true };

  const low = resource.toLowerCase();
  const norm = normResource(resource);
  const words = splitWords(resource);
  const parts = splitParts(words);
  const listText = gpus.map((g) => g.resource).join(', ');
  const refuseWith = (matches) => {
    const uniq = [...new Map(matches.map((g) => [g.resource, g])).values()];
    if (uniq.length === 1) {
      return { ok: false, message: `"${resource}" is not a ruled GPU name; use "${uniq[0].resource}" (ruled GPU names: ${listText})` };
    }
    if (uniq.length > 1) {
      return { ok: false, message: `"${resource}" is not a ruled GPU name; use one of ${uniq.map((g) => g.resource).join(', ')} (ruled GPU names: ${listText})` };
    }
    return { ok: false, message: `"${resource}" is not a ruled GPU name; ruled GPU names are: ${listText}` };
  };

  // 1. Exact/case/punctuation variant of a ruled resource name, flipped "gpu <box>", or explicit alias
  const byName = gpus.filter((g) =>
    g.norm === norm
    || g.aliases.includes(norm)
    || (words.length === 2 && words.includes('gpu') && [...g.boxNames].some((b) => words.includes(b))),
  );
  if (byName.length) return refuseWith(byName);

  // 2. Card UUID (configured or generic NVIDIA GPU-<uuid>)
  const byUuid = gpus.filter((g) => g.uuid && (low === g.uuid || low.includes(g.uuid)));
  if (byUuid.length) return refuseWith(byUuid);
  if (GPU_UUID_RE.test(resource)) return refuseWith([]);

  // Narrow candidate(s) by box/host name (including hyphenated hosts and glued forms like "lepton4090")
  const matchesBox = (g) => [...g.boxNames].some((b) => {
    const nb = normResource(b);
    if (!nb) return false;
    if (words.includes(nb) || words.some((w) => w.startsWith(nb) && /^\d/.test(w.slice(nb.length)))) return true;
    return nb.includes(' ') && new RegExp(`(?:^| )${escapeRe(nb)}(?: |$|\\d)`).test(norm);
  });
  const matchesCardModel = (g) => [...g.cardModelTokens].some((t) => words.includes(t) || parts.includes(t));

  // 3. GPU keyword, GPU model token, or a configured box/host paired with "card" ("fermion card 0", "lepton card",
  //    "threadchip graphics card"); bare non-box phrases like "sd card" and non-GPU resources pass untouched.
  const configuredCardModels = new Set();
  for (const g of gpus) for (const t of g.cardModelTokens) configuredCardModels.add(t);
  const hasGpuWord = parts.some((t) => GPU_WORDS.has(t));
  const hasModelWord = words.some((t) => GPU_MODELS.has(t) || configuredCardModels.has(t))
    || parts.some((t) => GPU_MODELS.has(t) || configuredCardModels.has(t));
  const boxMatches = gpus.filter(matchesBox);
  const hasBoxCard = boxMatches.length > 0 && parts.some((t) => CARD_WORDS.has(t));
  if (!hasGpuWord && !hasModelWord && !hasBoxCard) return { ok: true };

  let candidates = boxMatches;
  if (candidates.length > 1) {
    const narrowed = candidates.filter(matchesCardModel);
    if (narrowed.length) candidates = narrowed;
  } else if (candidates.length === 0) {
    candidates = gpus.filter(matchesCardModel);
  }
  return refuseWith(candidates);
}

/* cleanCheck: a check rebuilt from checked parts, or a string saying why it is not one. */
function cleanCheck(c, repos) {
  const bad = 'check must be commit, ci, review or human, with its fields';
  if (!c || typeof c !== 'object' || Array.isArray(c) || !CHECK_KINDS.has(c.kind)) return bad;
  if (c.kind === 'commit' || c.kind === 'ci') {
    if (!text(c.repo, 140) || !REPO.test(c.repo) || !text(c.commit, 40) || !SHA.test(c.commit)) return bad;
    if (!repoAllowed(c.repo, repos)) return `${c.repo} is not a repository this board checks`;
    if (c.kind === 'commit') {
      if (!text(c.branch, 200) || !REF.test(c.branch)) return bad;
      return { kind: 'commit', repo: c.repo, branch: c.branch, commit: c.commit };
    }
    if (!text(c.workflow, 100) || !WORKFLOW.test(c.workflow)) return bad;
    return { kind: 'ci', repo: c.repo, workflow: c.workflow, commit: c.commit };
  }
  if (c.kind === 'human') {
    // a human check is either a judgment (is it right?) or says there is nothing to judge (mode ack); whoever sets it
    // may also word its two answers
    const out = { kind: 'human' };
    if (c.mode !== undefined && c.mode !== null && c.mode !== 'judge') { if (c.mode !== 'ack') return 'a human check is a judgment (mode judge) or says there is nothing to judge (mode ack)'; out.mode = 'ack'; }
    for (const k of ['yes', 'no']) {
      if (c[k] === undefined || c[k] === null) continue;
      if (!text(c[k], 40, true)) return 'the words on a check button are 1 to 40 characters';
      out[k] = c[k];
    }
    return out;
  }
  return { kind: c.kind };
}

/* Format a check/reviewer decision effect in plain words for UI cards, /call, advisors, history, and wakes (T447, T528). */
export function effectText(eff) {
  if (!eff || typeof eff !== 'object') return '';
  const hasCheck = Object.hasOwn(eff, 'check') && !!eff.check;
  const hasRev = Object.hasOwn(eff, 'reviewer');
  const parts = [];
  let reviewerHandled = false;
  if (hasCheck) {
    const ck = eff.check;
    if (ck.kind === 'commit') {
      parts.push(`Checked by commit ${String(ck.commit).slice(0, 9)} on ${ck.branch} (${ck.repo})`);
    } else if (ck.kind === 'ci') {
      parts.push(`Checked by CI "${ck.workflow}" on ${String(ck.commit).slice(0, 9)} (${ck.repo})`);
    } else if (ck.kind === 'human') {
      const ack = ck.mode === 'ack';
      const labels = ck.yes || ck.no ? ` [${ck.yes || (ack ? 'Got it' : 'Looks right')} / ${ck.no || (ack ? 'Not what I asked' : 'Send it back')}]` : '';
      parts.push((ack ? 'Nobody will check this work' : 'You will check this work') + labels);
    } else if (ck.kind === 'review') {
      if (hasRev && eff.reviewer) {
        parts.push(`${eff.reviewer} will review this work`);
        reviewerHandled = true;
      } else {
        parts.push('Peer review will check this work');
      }
    } else {
      parts.push(`Checked by ${ck.kind}`);
    }
  }
  if (hasRev && !reviewerHandled) {
    parts.push(eff.reviewer === null ? 'Clears the reviewer' : `Reviewer becomes ${eff.reviewer}`);
  }
  return parts.join('; ');
}

/* Validate per-option check/reviewer effects on request_approval (T447). */
function cleanEffects(raw, options, t, repos) {
  if (raw === undefined || raw === null) return { effects: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'effects must be an object mapping option labels to { check, reviewer }' };
  }
  const keys = Object.keys(raw);
  if (!keys.length) return { error: 'effects must name at least one option' };
  const out = {};
  for (const opt of keys) {
    if (!options.includes(opt)) return { error: `effects key ${short(opt)} must match one of the options` };
    const eff = raw[opt];
    if (!eff || typeof eff !== 'object' || Array.isArray(eff)) {
      return { error: `effects[${short(opt)}] must be an object with check and/or reviewer` };
    }
    const eKeys = Object.keys(eff);
    const badKey = eKeys.find((k) => k !== 'check' && k !== 'reviewer');
    if (badKey) return { error: `effects[${short(opt)}] may set only check and reviewer, not ${short(badKey)}` };
    if (!eKeys.length) return { error: `effects[${short(opt)}] must set check and/or reviewer` };
    const cleaned = {};
    if (Object.hasOwn(eff, 'check')) {
      if (eff.check === null) return { error: `effects[${short(opt)}].check must name a check (commit, ci, review or human)` };
      const ck = cleanCheck(eff.check, repos);
      if (typeof ck === 'string') return { error: ck };
      if (t.gate === true) return { error: 'a gate ticket closes itself at notBefore and cannot carry a check' };
      if (t.goal && !READ_CHECKS.has(ck.kind)) {
        return { error: 'a goal ticket is checked by someone who reads its answers: a review or the human' };
      }
      cleaned.check = ck;
    }
    if (Object.hasOwn(eff, 'reviewer')) {
      if (eff.reviewer === null) {
        cleaned.reviewer = null;
      } else {
        if (!validName(eff.reviewer)) return { error: `effects[${short(opt)}].reviewer must be a seat name or null` };
        if (t.gate === true) return { error: 'a gate ticket has no reviewer' };
        if (t.worker && eff.reviewer === t.worker) {
          return { code: 'reviewer_is_worker', error: "a ticket's reviewer cannot be its worker" };
        }
        if (t.workedBy.includes(eff.reviewer)) {
          return { code: 'reviewer_is_worker', error: `${eff.reviewer} worked ${t.id} and cannot review it` };
        }
        cleaned.reviewer = eff.reviewer;
      }
    }
    Object.defineProperty(out, opt, { value: cleaned, enumerable: true, writable: true, configurable: true });
  }
  return { effects: out };
}

/* A goal: the objective in one sentence, the limits that must still hold when it is reached (the answer to work that
 * reaches the goal by breaking something on the way), what is out of scope, and a budget. The board names the limits
 * L1, L2... and done on the ticket answers each one by that name. A name is never given to other words: when a goal
 * is changed, a limit with the same words keeps its name and a new one gets the next number (issued is the last one
 * given), so a done written against the limits as they stood before cannot be paired with words it never saw. */
export const GOAL = { text: 300, limits: 8, limit: 300, out: 600, answer: 1000, hours: 1000, tokens: 1e9, spentHours: 10000, spentTokens: 1e12 };
/* the checks under which someone reads a goal ticket's answers: a peer's review, or the human */
const READ_CHECKS = new Set(['review', 'human']);
function cleanGoal(g, prev) {
  if (!g || typeof g !== 'object' || Array.isArray(g)) return `a goal is {text, limits, out, budget: {hours, tokens}}`;
  // issued may come back with a goal read from a ticket; the board works it out again, so it is ignored
  const extra = Object.keys(g).filter((k) => !['text', 'limits', 'out', 'budget', 'issued'].includes(k));
  if (extra.length) return `a goal holds text, limits, out and budget, not ${extra.map(short).join(', ')}`;
  if (!text(g.text, GOAL.text, true)) return `a goal is said in 1 to ${GOAL.text} characters`;
  // a limit is its words; one read back from a ticket ({name, text}) is taken by its words too
  const words = Array.isArray(g.limits) ? g.limits.map((x) => (x && typeof x === 'object' && !Array.isArray(x) ? x.text : x)) : null;
  if (!words || words.length < 1 || words.length > GOAL.limits) return `a goal has 1 to ${GOAL.limits} limits: what must still hold when it is reached`;
  if (!words.every((x) => text(x, GOAL.limit, true))) return `each limit is 1 to ${GOAL.limit} characters`;
  if (new Set(words.map((x) => x.trim())).size !== words.length) return 'each limit is a different one';
  if (!optText(g.out, GOAL.out)) return `what is out of scope is at most ${GOAL.out} characters`;
  const b = g.budget;
  if (!b || typeof b !== 'object' || Array.isArray(b) || !(Number.isFinite(b.hours) && b.hours > 0 && b.hours <= GOAL.hours)) return `a goal has a budget: hours, more than 0 and at most ${GOAL.hours}`;
  if (b.tokens !== undefined && b.tokens !== null && !(Number.isInteger(b.tokens) && b.tokens > 0 && b.tokens <= GOAL.tokens)) return 'a budget in tokens is a whole number, or left out';
  const extraB = Object.keys(b).filter((k) => k !== 'hours' && k !== 'tokens');
  if (extraB.length) return `a budget holds hours and tokens, not ${extraB.map(short).join(', ')}`;
  const had = new Map((prev ? prev.limits : []).map((l) => [l.text.trim(), l.name]));
  let issued = prev ? (Number.isInteger(prev.issued) ? prev.issued : prev.limits.length) : 0;
  const limits = words.map((x) => ({ name: had.get(x.trim()) || 'L' + (++issued), text: x }));
  return { text: g.text, limits, issued, out: g.out || '', budget: { hours: b.hours, ...(b.tokens ? { tokens: b.tokens } : {}) } };
}

/* cleanNotBefore: parse a UTC ISO-8601 string (with explicit Z or ±HH:MM offset) or finite epoch-ms integer
 * in [2000-01-01Z, 2100-01-01Z] -> ms integer, null, or an error string. Rejects calendar rollovers like Feb 30. */
export function cleanNotBefore(v) {
  if (v === null) return null;
  if (typeof v === 'number') {
    if (!Number.isInteger(v) || v < MIN_NOT_BEFORE_MS || v > MAX_NOT_BEFORE_MS) {
      return 'notBefore is a UTC ISO time (like 2026-12-07T02:00:00Z), epoch ms, or null';
    }
    return v;
  }
  if (typeof v === 'string') {
    const s = v.trim();
    const m = ISO_UTC.exec(s);
    if (!m) return 'notBefore is a UTC ISO time with Z or offset (like 2026-12-07T02:00:00Z), epoch ms, or null';
    const [, yy, mo, dd, hh, mi, ss = '00'] = m;
    const check = new Date(Date.UTC(Number(yy), Number(mo) - 1, Number(dd), Number(hh), Number(mi), Number(ss)));
    if (check.getUTCFullYear() !== Number(yy) || check.getUTCMonth() + 1 !== Number(mo) || check.getUTCDate() !== Number(dd)
      || check.getUTCHours() !== Number(hh) || check.getUTCMinutes() !== Number(mi) || check.getUTCSeconds() !== Number(ss)) {
      return 'notBefore is not a valid calendar time';
    }
    const ms = Date.parse(s);
    if (!Number.isFinite(ms) || ms < MIN_NOT_BEFORE_MS || ms > MAX_NOT_BEFORE_MS) {
      return 'notBefore is out of range (2000 to 2100 UTC)';
    }
    return ms;
  }
  return 'notBefore is a UTC ISO time (like 2026-12-07T02:00:00Z), epoch ms, or null';
}

/* cleanPreview: up to LIMITS.previews {label, url} entries, http or https only, strictly checked (T309). */
function cleanPreview(v) {
  if (!Array.isArray(v)) return { error: `preview is a list of up to ${LIMITS.previews} {label, url} entries (empty list clears it)` };
  if (v.length > LIMITS.previews) return { error: `preview holds at most ${LIMITS.previews} entries` };
  const out = [];
  for (let i = 0; i < v.length; i++) {
    const item = v[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { error: `preview[${i}] must be an object with label and url` };
    }
    if (typeof item.label !== 'string' || !item.label.isWellFormed()) {
      return { error: `preview[${i}].label must be 1 to ${LIMITS.previewLabel} characters` };
    }
    const label = item.label.trim();
    if (!label || label.length > LIMITS.previewLabel) {
      return { error: `preview[${i}].label must be 1 to ${LIMITS.previewLabel} characters` };
    }
    if (hasControl(item.label)) {
      return { error: `preview[${i}].label must be a single line with no control characters` };
    }
    if (typeof item.url !== 'string' || !item.url.isWellFormed()) {
      return { error: `preview[${i}].url must be an http or https address` };
    }
    const url = item.url.trim();
    if (!url || url.length > LIMITS.url) {
      return { error: `preview[${i}].url must be 1 to ${LIMITS.url} characters` };
    }
    if (!/^https?:\/\/[^\s\x00-\x1f\x7f]+$/.test(url) || hasControl(url)) {
      return { error: `preview[${i}].url must be an http or https address with no spaces` };
    }
    let parsed;
    try { parsed = new URL(url); } catch { return { error: `preview[${i}].url is not a valid http or https URL` }; }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
      return { error: `preview[${i}].url must use http or https` };
    }
    out.push({ label, url });
  }
  return { preview: out };
}

/* cleanFields: the settable fields of a ticket, each checked; returns {fields} or {error}. */
function cleanFields(S, raw, selfId, repos) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'fields must be an object' };
  const out = {};
  for (const k of Object.keys(raw)) {
    const v = raw[k];
    if (!SETTABLE.has(k)) return { error: `${k} cannot be set` };
    if (k === 'title') {
      if (!text(v, LIMITS.title, true)) return { error: `title is 1 to ${LIMITS.title} characters` };
      if (hasControl(v)) return { error: 'title must be a single line with no control characters' };
      out.title = v;
    }
    if (k === 'why') { if (!text(v, LIMITS.why)) return { error: `why is at most ${LIMITS.why} characters` }; out.why = v; }
    if (k === 'project') {
      if (typeof v !== 'string' || !S.projects.has(v)) return { error: `a ticket belongs to a project that exists: ${[...S.projects.keys()].join(', ') || 'none yet; the router or the human creates one'}` };
      out.project = v;
    }
    if (k === 'labels') {
      if (!Array.isArray(v) || v.length > LIMITS.labels || !v.every((x) => text(x, LIMITS.label, true))) return { error: 'labels is a short list of short strings' };
      if (v.some(hasControl)) return { error: 'labels must be single-line strings with no control characters' };
      out.labels = [...v];
    }
    if (k === 'owner' || k === 'worker' || k === 'reviewer') {
      if (v !== null && !(k === 'owner' ? (typeof v === 'string' && NAME.test(v)) : validName(v))) return { error: `${k} is a seat name, or null` };
      out[k] = v;
    }
    if (k === 'readers') {
      // second readers: seats asked for their read of the work, who write on the ticket and never pass its check
      if (v === null) { out.readers = []; continue; }
      if (!Array.isArray(v) || v.length > LIMITS.readers || !v.every((x) => validName(x))) return { error: `readers is a list of up to ${LIMITS.readers} seat names, or null` };
      out.readers = [...new Set(v)];
    }
    if (k === 'blind') {
      // blind reads are chosen per ticket: most work needs no such rigor (Michael, 2026-12-01)
      if (v !== true && v !== false) return { error: 'blind is true or false' };
      out.blind = v;
    }
    if (k === 'check') {
      if (v === null) out.check = null;
      else { const c = cleanCheck(v, repos); if (typeof c === 'string') return { error: c }; out.check = c; }
    }
    if (k === 'blockedBy') {
      if (!Array.isArray(v) || v.length > LIMITS.blockers) return { error: 'blockedBy is a list of ticket ids' };
      const ids = [];
      for (const ref of v) {
        if (typeof ref !== 'string' || !(TICKET.test(ref) || EPIC.test(ref))) return { error: 'blockedBy is a list of ticket ids' };
        const r = ticketRef(S, ref);
        if (r.code === 'not_epic') return { error: r.error };
        if (r.t && r.t.id === selfId) return { error: 'a ticket cannot block itself' };
        if (!r.t) return { error: `no ticket ${ref}` };
        ids.push(r.t.id);
      }
      out.blockedBy = [...new Set(ids)];
    }
    if (k === 'parent') {
      if (v !== null) {
        const r = typeof v === 'string' && (TICKET.test(v) || EPIC.test(v)) ? ticketRef(S, v) : null;
        if (r && r.code === 'not_epic') return { error: r.error };
        if (!r || !r.t || r.t.id === selfId) return { error: 'parent is an existing ticket id, or null' };
        // no open work is put under an epic that is closed: he reopens it first (an epic is never closed over open work)
        const me = S.tickets.get(selfId);
        if (r.t.epic === true && CLOSED.has(r.t.state) && (!me || OPEN.has(me.state))) return { error: `${epicName(r.t)} is ${r.t.state}; reopen it before putting work under it` };
        // no cycle: a ticket is never put under one of its own descendants (two epics under each other are never done).
        // The chain is walked up from the new parent, at most once round the board
        if (me) {
          const chain = [];
          for (let u = r.t, n = 0; u && n <= S.tickets.size; u = u.parent ? S.tickets.get(u.parent) : null, n++) {
            chain.push(epicName(u));
            if (u.id === selfId) return { error: `${epicName(me)} under ${epicName(r.t)} would make a cycle (${[epicName(me), ...chain].join(' under ')}); a ticket is not put under its own child` };
          }
        }
        out.parent = r.t.id;
      } else out.parent = null;
    }
    if (k === 'epic') {
      if (v !== true && v !== false) return { error: 'epic is true or false' };
      out.epic = v;
    }
    // the repository the work is in (T247), named as a forge check names one; commits and pull requests named on the
    // ticket link there. Not limited to the repositories the board checks: naming one asks the forge nothing
    if (k === 'repo') {
      if (v !== null && !(text(v, 140) && REPO.test(v))) return { error: 'repo is owner/name, or null' };
      out.repo = v;
    }
    // typed links to other tickets (T246): relates is a list, read both ways; duplicates names the one this repeats.
    // Each is named by its T or an epic's E, and kept by its T
    if (k === 'relates' || k === 'duplicates') {
      const one = k === 'duplicates';
      if (one && v === null) { out.duplicates = null; continue; }
      const list = one ? [v] : v;
      const what = one ? 'duplicates is a ticket id, or null' : `relates is a list of up to ${LIMITS.blockers} ticket ids`;
      if (!Array.isArray(list) || list.length > LIMITS.blockers) return { error: what };
      const ids = [];
      for (const ref of list) {
        if (typeof ref !== 'string' || !(TICKET.test(ref) || EPIC.test(ref))) return { error: what };
        const r = ticketRef(S, ref);
        if (r.code === 'not_epic') return { error: r.error };
        if (!r.t) return { error: `no ticket ${ref}` };
        if (r.t.id === selfId) return { error: `a ticket ${one ? 'does not duplicate' : 'does not relate to'} itself` };
        ids.push(r.t.id);
      }
      out[k] = one ? ids[0] : [...new Set(ids)];
    }
    if (k === 'goal') {
      if (v === null) out.goal = null;
      else {
        // the names given before, from the goal it has or the one taken off it, so none is given to other words
        const was = S.tickets.get(selfId);
        const prev = !was ? null : was.goal || (Number.isInteger(was.goalIssued) ? { limits: [], issued: was.goalIssued } : null);
        const g = cleanGoal(v, prev);
        if (typeof g === 'string') return { error: g };
        out.goal = g;
      }
    }
    if (k === 'notBefore') {
      const nb = cleanNotBefore(v);
      if (typeof nb === 'string') return { error: nb };
      out.notBefore = nb;
    }
    if (k === 'gate') {
      if (v !== true && v !== false) return { error: 'gate is true or false' };
      out.gate = v;
    }
    if (k === 'preview') {
      const p = cleanPreview(v);
      if (p.error) return { error: p.error };
      out.preview = p.preview;
    }
    if (k === 'shared') {
      if (v !== true && v !== false) return { error: 'shared is true or false' };
      out.shared = v;
    }
    if (k === 'shared_title') {
      if (v === null) { out.shared_title = null; continue; }
      if (!text(v, LIMITS.sharedTitle, true)) return { error: `shared_title is 1 to ${LIMITS.sharedTitle} characters` };
      if (hasControl(v)) return { error: 'shared_title must be a single line with no control characters' };
      out.shared_title = v.trim();
    }
    if (k === 'shared_wait') {
      if (v === null) { out.shared_wait = null; continue; }
      if (typeof v !== 'string' || !SHARED_WAITS.has(v)) return { error: 'shared_wait must be nobody, a_person, the_other_team, a_computer, or null' };
      out.shared_wait = v;
    }
    if (k === 'shared_with') {
      if (v === null) { out.shared_with = null; continue; }
      if (typeof v !== 'string' || !SHARED_WITHS.has(v)) return { error: 'shared_with must be us, them, both, or null' };
      out.shared_with = v;
    }
    if (k === 'shared_ask') {
      if (v === null) { out.shared_ask = null; continue; }
      if (typeof v !== 'string' || !APPROVAL.test(v)) return { error: 'shared_ask must be an ask id (like A1) or null' };
      out.shared_ask = v;
    }
    if (k === 'shared_question') {
      if (v === null) { out.shared_question = null; continue; }
      if (!text(v, LIMITS.what, true)) return { error: `shared_question is 1 to ${LIMITS.what} characters` };
      if (hasControl(v)) return { error: 'shared_question must be a single line with no control characters' };
      out.shared_question = v.trim();
    }
    if (k === 'shared_choices') {
      if (v === null) { out.shared_choices = null; continue; }
      if (!Array.isArray(v) || v.length < 2 || v.length > LIMITS.options) {
        return { error: `shared_choices must be 2 to ${LIMITS.options} choices, or null` };
      }
      const cleaned = [];
      for (const opt of v) {
        if (!text(opt, LIMITS.option, true)) return { error: `each shared_choices entry is 1 to ${LIMITS.option} characters` };
        if (hasControl(opt)) return { error: 'shared_choices entries must be single lines with no control characters' };
        cleaned.push(opt.trim());
      }
      if (new Set(cleaned).size !== cleaned.length) return { error: 'shared_choices entries must be distinct' };
      out.shared_choices = cleaned;
    }
    if (k === 'shared_against') {
      if (v === null) { out.shared_against = null; continue; }
      if (!text(v, LIMITS.sharedAgainst, true)) return { error: `shared_against is 1 to ${LIMITS.sharedAgainst} characters` };
      if (hasControl(v)) return { error: 'shared_against must be a single line with no control characters' };
      out.shared_against = v.trim();
    }
    if (k === 'shared_retracted_notes') {
      if (!Array.isArray(v) || v.length > 500 || !v.every((n) => Number.isInteger(n) && n > 0)) {
        return { error: 'shared_retracted_notes must be an array of positive event seq numbers' };
      }
      out.shared_retracted_notes = [...new Set(v)];
    }
  }
  return { fields: out };
}

/* A seat that took a ticket's goal off: it does not work that ticket, by claim, reassign or being named its worker,
 * until someone who did not take it off sets a goal on it (T157). */
const lifted = (t, name) => !!name && (t.goalLiftedBy || []).includes(name);
/* Why a seat cannot claim a ticket it is otherwise offered: the bars that claim refuses on, for the seat's own list */
export function cannotWork(t, name) {
  return t.reviewer === name || (t.readers || []).includes(name) || (!!t.reviewer && t.reviewerBy === name) || (!!t.goal && t.goalBy === name) || lifted(t, name);
}

/* Several open asks on one ticket (T245). asks holds every open ask in the order they were made, each with its own id,
 * options, stage (to), triage clock (stageAt) and expiry; approval is the first of them, as it was the one before, so
 * an old single-ask history folds to the same ticket. The ticket waits while any is open, at the stage nearest the
 * human of them (so only he closes it while one is with him), and its work goes on when the last one closes. */
export const asksOf = (t) => (!t ? [] : Array.isArray(t.asks) ? t.asks : t.approval ? [t.approval] : []);
export const stageOf = (asks) => (asks.some((a) => a.to === 'human') ? 'needs_human' : asks.some((a) => a.to === 'foreman') ? 'needs_foreman' : 'needs_lead');
/* closing this ask frees the work: it is the last one open, and no hold waits for them all to close */
const freesWork = (t) => asksOf(t).length === 1 && !t.heldAfter;
/* A verb that closes or stops a ticket over open asks takes them with it. None goes silently (the outside reader):
 * each is named in the event with why, recorded on the ticket and told to its asker. keep is the ask the verb itself
 * settles (a decision that ends the ticket), which is recorded as decided, not dropped */
const dropping = (t, keep, reason) => asksOf(t).filter((x) => x.id !== keep).map((x) => ({ approval: x.id, what: x.what, asker: x.by, to: x.to, reason }));
/* what closing a ticket takes with it: its open asks, and, on an epic, the children it leaves open (named, not refused) */
const closingOver = (S, t, keep, reason) => {
  const dropped = dropping(t, keep, reason);
  const leftOpen = t.epic === true ? openChildren(S, t) : [];
  return { ...(dropped.length ? { dropped } : {}), ...(leftOpen.length ? { leftOpen } : {}) };
};

/* A ticket waits on its blockedBy tickets until each is checked_done. */
export function openBlockers(S, t) {
  return (t.blockedBy || []).filter((id) => { const b = S.tickets.get(id); return !b || b.state !== 'checked_done'; });
}
/* ...and can never start while one of them is failed or canceled; that is shown to the human. */
export function deadBlockers(S, t) {
  return (t.blockedBy || []).filter((id) => { const b = S.tickets.get(id); return b && (b.state === 'failed' || b.state === 'canceled'); });
}

/* A queued ticket with notBefore waits until that UTC time arrives. */
export function isWaitingTime(t, now) {
  return !!t && t.state === 'queued' && Number.isFinite(t.notBefore) && now < t.notBefore;
}

/* A claimed ticket is stale when its lease has run out. Stale is a flag, not a state. Held tickets (waiting on
 * someone, blocked, or done and unchecked) carry a lease with no expiry and are never stale. */
export function isStale(t, now) {
  return t.state === 'claimed' && !!t.lease && t.lease.expires !== null && now >= t.lease.expires;
}

/* A queued ticket is idle when it could start (nothing it waits on is open, and its notBefore has passed) and no
 * event has touched it for a day. A gate ticket closes itself on the clock and is never idle. */
export const IDLE_MS = 24 * HOUR_MS;
export function isIdle(S, t, now) {
  return t.state === 'queued' && t.gate !== true && !isWaitingTime(t, now) && openBlockers(S, t).length === 0 && now - idleSince(S, t) >= IDLE_MS;
}
/* The silence is counted from the ticket's own last event, its notBefore time, or the last event on a ticket it
 * waited on, whichever is later: a ticket that woke up an hour ago has not been left alone for a day. */
export function idleSince(S, t) {
  return Math.max(t.updated, Number.isFinite(t.notBefore) ? t.notBefore : 0, ...(t.blockedBy || []).map((id) => { const b = S.tickets.get(id); return b ? b.updated : 0; }));
}

/* the seat that leads a project, or null */
export function leadOf(S, project) {
  const p = S.projects.get(project);
  return p && p.lead ? p.lead : null;
}

const liveGrant = (g, now) => !!g && !g.ended && (g.ends === null || g.ends === undefined || now < g.ends);

/* decide(store, actor, req, now, ctx) -> {ok, events} | {ok:false, code, message}. It never changes the store.
 * ctx.hasForeman says whether a foreman exists to triage; ctx.repos lists the repositories a forge check may name. */
export function decide(S, actor, req, now, ctx = {}) {
  if (!actor || typeof actor.name !== 'string' || !actor.role) return refuse('no_actor', 'every request names its actor and role');
  if (!['seat', 'foreman', 'human', 'service'].includes(actor.role)) return refuse('role', `a ${actor.role} does not work tickets`);
  if (!req || typeof req !== 'object' || typeof req.kind !== 'string') return refuse('bad_request', 'a request is an object with a kind');
  if (!Number.isFinite(now)) return refuse('bad_request', 'no clock');
  const stamp = { v: RULES, by: actor.name, role: actor.role, at: now };
  const steersAll = actor.role === 'foreman' || actor.role === 'human';
  if (req.kind === 'grant_create' || req.kind === 'grant_end') return decideGrant(S, actor, req, now, stamp);
  if (req.kind === 'hold_grant' || req.kind === 'hold_extend' || req.kind === 'hold_close'
    || req.kind === 'hold_request' || req.kind === 'hold_withdraw' || req.kind === 'hold_refuse'
    || req.kind === 'hold_reorder' || req.kind === 'hold_queue_pause') return decideHolding(S, actor, req, now, stamp, ctx);
  if (req.kind === 'day_set') return decideDay(S, actor, req, now, stamp);
  const newLease = (holder, n) => ({ holder, n, expires: now + S.leaseMs });

  if (req.kind === 'project_set') {
    if (!steersAll) return refuse('role', 'the router or the human creates a project and names its lead');
    if (typeof req.name !== 'string' || !PROJECT.test(req.name) || !req.name.isWellFormed()) return refuse('bad_request', 'a project name is 1 to 60 letters, digits, spaces, dots, - and _');
    const lead = req.lead ?? null;
    if (lead !== null && !validName(lead)) return refuse('bad_request', 'a lead is a seat name, or null');
    return accept([{ kind: 'project_set', project: { name: req.name, lead }, ...stamp }]);
  }

  if (req.kind === 'open') {
    if (actor.role === 'service') return refuse('role', 'the board does not open tickets');
    if (req.shared_ask !== undefined || req.shared_question !== undefined || req.shared_choices !== undefined) {
      return refuse('bad_request', 'shared_ask, shared_question, and shared_choices may only be set after a human decision ask is open');
    }
    const { title, why, project, labels, owner, worker, reviewer, readers, blind, check, blockedBy, parent, goal, epic, relates, duplicates, repo, notBefore, gate, preview, shared, shared_title, shared_wait, shared_with, shared_against } = req;
    const raw = { title, why: why ?? '', project, labels: labels ?? [], owner: owner ?? actor.name,
      worker: worker ?? null, reviewer: reviewer ?? null, check: check ?? null, blockedBy: blockedBy ?? [], parent: parent ?? null,
      ...(goal !== undefined && goal !== null ? { goal } : {}), ...(readers !== undefined && readers !== null ? { readers } : {}), ...(blind !== undefined && blind !== null ? { blind } : {}),
      // only a ticket opened as an epic or gate, or with notBefore or preview, carries those marks so earlier records fold unchanged
      ...(epic !== undefined && epic !== null && epic !== false ? { epic } : {}),
      ...(relates !== undefined && relates !== null ? { relates } : {}), ...(duplicates !== undefined && duplicates !== null ? { duplicates } : {}),
      ...(repo !== undefined && repo !== null ? { repo } : {}),
      ...(notBefore !== undefined && notBefore !== null ? { notBefore } : {}),
      ...(gate !== undefined && gate !== null && gate !== false ? { gate } : {}),
      ...(preview !== undefined && preview !== null ? { preview } : {}),
      ...(shared !== undefined && shared !== null ? { shared } : {}),
      ...(shared_title !== undefined && shared_title !== null ? { shared_title } : {}),
      ...(shared_wait !== undefined && shared_wait !== null ? { shared_wait } : {}),
      ...(shared_with !== undefined && shared_with !== null ? { shared_with } : {}),
      ...(shared_against !== undefined && shared_against !== null ? { shared_against } : {}) };
    const id = 'T' + S.nextTicket;
    const c = cleanFields(S, raw, id, ctx.repos);
    if (c.error) return refuse('bad_request', c.error);
    const f = c.fields;
    const steers = steersAll || leadOf(S, f.project) === actor.name;
    const touchesShared = 'shared' in f || 'shared_title' in f || 'shared_wait' in f || 'shared_with' in f || 'shared_against' in f;
    if (touchesShared && !steers) return refuse('role', 'only the project lead, the router or the human sets shared ticket fields');
    if (f.shared === true) {
      const allowed = ctx.sharedProjects instanceof Set ? ctx.sharedProjects.has(f.project) : Array.isArray(ctx.sharedProjects) && ctx.sharedProjects.includes(f.project);
      if (!allowed) return refuse('role', `project ${f.project} is not enabled for sharing in sharedProjects`);
      if (typeof f.shared_title !== 'string' || !f.shared_title.trim()) return refuse('bad_request', `a shared ticket requires shared_title (1 to ${LIMITS.sharedTitle} characters)`);
      const ref = typeof ctx.makeSharedRef === 'function' ? ctx.makeSharedRef() : ctx.sharedRef;
      if (typeof ref !== 'string' || !SHARED_REF_RE.test(ref)) return refuse('bad_request', 'could not assign a 16-character shared ref');
      f.shared_ref = ref;
    }
    if (!steers) {
      // a seat may open a ticket in its own sphere: for itself, with a check the board verifies, or none yet
      if (f.worker !== null && f.worker !== actor.name) return refuse('role', 'a seat opens tickets only for itself; its lead or the router assigns others');
      if (f.reviewer !== null) return refuse('role', 'the lead, the router or the human names a reviewer');
      if (f.readers && f.readers.length) return refuse('role', 'the lead, the router or the human names second readers');
      if (f.blind) return refuse('role', 'the lead, the router or the human makes a ticket\'s reads blind');
      if (f.goal) return refuse('role', 'the lead, the router or the human sets a goal: its limits are a bar someone else sets');
      if (f.notBefore !== undefined) return refuse('role', 'only the lead, the router or the human sets notBefore');
      if (f.gate) return refuse('role', 'only the lead, the router or the human creates a gate ticket');
      if (f.check && f.check.kind !== 'commit' && f.check.kind !== 'ci') return refuse('role', 'a seat may set only a commit or ci check on its own ticket');
      f.worker = actor.name; f.owner = actor.name;
    }
    if (f.gate === true) {
      if (!Number.isFinite(f.notBefore)) return refuse('bad_request', 'a gate ticket requires notBefore (the UTC time when it closes itself)');
      if (f.worker !== null) return refuse('bad_request', 'a gate ticket has no worker: it closes itself at notBefore');
      if (f.epic === true) return refuse('bad_request', 'a gate ticket cannot also be an epic');
      if (f.goal) return refuse('bad_request', 'a gate ticket cannot carry a goal');
      if (f.check !== null) return refuse('bad_request', 'a gate ticket closes itself at notBefore and cannot carry a check');
      if (f.blind === true) return refuse('bad_request', 'a gate ticket cannot use blind reads');
      if (f.reviewer !== null || (f.readers && f.readers.length)) return refuse('bad_request', 'a gate ticket has no reviewer or second readers');
    }
    if (f.reviewer && f.worker && f.reviewer === f.worker) return refuse('reviewer_is_worker', 'a ticket\'s reviewer cannot be its worker');
    if (f.worker && (f.readers || []).includes(f.worker)) return refuse('reader_is_worker', 'a ticket\'s worker cannot also be its second reader');
    if (f.reviewer && f.worker === actor.name && actor.role !== 'human') return refuse('own_reviewer', 'you cannot name the reviewer of a ticket you will work; someone else names it');
    if (f.goal && f.worker === actor.name) return refuse('own_goal', 'you cannot set the goal of a ticket you will work; someone else sets it');
    if (f.goal && f.check && !READ_CHECKS.has(f.check.kind)) return refuse('bad_request', 'a goal ticket is checked by someone who reads its answers: a review or the human');
    return accept([{ kind: 'open', ticket: id, seq: 0, ...stamp, fields: f, selfOpened: f.worker === actor.name && actor.role !== 'human' }]);
  }

  if (typeof req.ticket !== 'string') return refuse('no_ticket', 'no ticket named');
  const found = ticketRef(S, req.ticket);
  if (!found.t || found.code) return refuse(found.code || 'no_ticket', found.error);
  const t = found.t;
  const clock = req.kind === 'approval_expire' || req.kind === 'gate_close' || ((req.kind === 'promote' || req.kind === 'reads_open') && actor.role === 'service');
  if (!clock && req.seq !== t.seq) return refuse('stale_seq', `ticket ${t.id} is at seq ${t.seq}; read it again`);
  const ev = (kind, extra = {}) => ({ kind, ticket: t.id, seq: t.seq, ...stamp, ...extra });
  // an ordinary renewal never shortens a longer hold the worker already asked for
  const keep = (until) => Math.max(until, t.lease && t.lease.holder === actor.name ? t.lease.expires || 0 : 0);
  const lead = leadOf(S, t.project);
  const isLead = actor.role === 'seat' && lead === actor.name;
  const steers = steersAll || isLead;
  const isWorker = t.worker === actor.name && actor.role !== 'human' && actor.role !== 'service';
  const worked = t.workedBy.includes(actor.name) && actor.role !== 'human';
  const rank = actor.role === 'human' ? RANK.human : actor.role === 'foreman' ? RANK.foreman : isLead ? RANK.lead : isWorker ? RANK.worker : -1;
  const leaseOk = () => !!t.lease && req.lease === t.lease.n;
  const fenced = () => refuse('fenced', `that lease was replaced; ${t.id} is at lease ${t.lease ? t.lease.n : 'none'}`);
  const nextLease = (holder) => newLease(holder, (t.lease ? t.lease.n : 0) + 1);
  const held = (h = t.hold) => refuse('held', `${t.id} is held${h === t.hold ? '' : ' once its open asks close'} (${h.kind === 'expired' ? 'an ask expired' : h.kind === 'overturn' ? 'a decision was overturned' : 'by ' + h.by}); ${HOLD_NEEDS[h.kind] === RANK.human ? 'the human lifts it' : 'whoever placed it, or someone above them, lifts it'}`);
  /* the hold that binds the ticket now: the one it stands under, or one waiting for its open asks to close (T245,
   * heldAfter). A waiting hold binds as the hold itself does, so other open asks are no way past it (the second reader) */
  const holdNow = t.state === 'blocked' && t.hold ? t.hold : WAITING.has(t.state) && t.heldAfter ? t.heldAfter : null;
  const pastHold = () => !!holdNow && rank < HOLD_NEEDS[holdNow.kind];

  switch (req.kind) {
    case 'claim': {
      if (actor.role !== 'seat' && actor.role !== 'foreman') return refuse('role', 'seats claim work');
      if (t.gate === true) return refuse('is_gate', `${t.id} is a gate ticket; it closes itself at ${new Date(t.notBefore).toISOString()} and cannot be claimed`);
      if (t.state !== 'queued') return refuse('not_claimable', `${t.id} is ${t.state}${t.worker ? ' with ' + t.worker : ''}; a stale ticket is reassigned by its lead or the router, not taken`);
      if (t.worker && t.worker !== actor.name) return refuse('assigned', `${t.id} is assigned to ${t.worker}`);
      if (isWaitingTime(t, now)) return refuse('not_before', `${t.id} wakes at ${new Date(t.notBefore).toISOString()} and is not claimable before then`);
      const waiting = openBlockers(S, t);
      if (waiting.length) return refuse('blocked_by', `${t.id} waits on ${waiting.join(', ')}`);
      if (t.reviewer === actor.name) return refuse('reviewer_is_worker', `${actor.name} is ${t.id}'s reviewer and cannot also work it`);
      if ((t.readers || []).includes(actor.name)) return refuse('reader_is_worker', `${actor.name} is a second reader of ${t.id} and cannot also work it`);
      if (t.reviewer && t.reviewerBy === actor.name) return refuse('own_reviewer', `you named ${t.id}'s reviewer; someone else names it before you work it`);
      if (t.goal && t.goalBy === actor.name) return refuse('own_goal', `you set ${t.id}'s goal; someone else sets it before you work it`);
      if (lifted(t, actor.name)) return refuse('own_goal', `you took ${t.id}'s goal off; someone who did not take it off sets one before you work it`);
      return accept([ev('claim', { lease: nextLease(actor.name) })]);
    }
    case 'heartbeat': {
      if (t.state !== 'claimed' || !isWorker) return refuse('not_holder', 'only the worker of a claimed ticket renews its lease');
      if (!leaseOk()) return fenced();
      // a long wait (a build, a soak): the worker says how many hours, up to the board's limit
      if (req.hours !== undefined && req.hours !== null) {
        const max = Math.round((ctx.maxHoldMs || DEFAULT_MAX_HOLD_MS) / HOUR_MS);
        if (!Number.isInteger(req.hours) || req.hours < 1 || req.hours > max) return refuse('bad_request', `hours is a whole number from 1 to ${max}`);
        return accept([ev('heartbeat', { expires: now + req.hours * HOUR_MS, hours: req.hours })]);
      }
      return accept([ev('heartbeat', { expires: keep(now + S.leaseMs) })]);
    }
    case 'note':
    case 'link': {
      // a second reader writes notes only, and its read often comes after the check passed, so a closed ticket takes it
      const readerNote = req.kind === 'note' && (t.readers || []).includes(actor.name);
      // the reviewer's word on a closed ticket too: a second read may land after its check (2026-12-01, T214)
      const reviewerNote = req.kind === 'note' && t.reviewer === actor.name && actor.role !== 'human';
      // a maker answering the human's reply on a closed report or episode ticket (T767)
      const reportMakerNote = req.kind === 'note' && actor.role !== 'human' && Array.isArray(ctx.reportMakers) && ctx.reportMakers.includes(actor.name);
      if (!OPEN.has(t.state) && !steers && !readerNote && !reviewerNote && !reportMakerNote) return refuse('closed', `${t.id} is ${t.state}`);
      if (actor.role === 'service') return refuse('role', 'the board does not write notes');
      // the council project is where the leads settle the board's own business: any project's lead writes there
      const council = !!ctx.council && t.project === ctx.council && actor.role === 'seat' && [...S.projects.values()].some((p) => p.lead === actor.name);
      if (!steers && !isWorker && t.reviewer !== actor.name && !readerNote && !council && !reportMakerNote) return refuse('role', req.kind === 'link' && (t.readers || []).includes(actor.name) ? 'a second reader writes notes and attaches files; links are the worker\'s, the reviewer\'s and the steerers\'' : 'only the worker, the reviewer, a second reader, the lead, the router or the human writes on a ticket');
      if (isWorker && t.state === 'claimed' && !leaseOk()) return fenced();
      let extra;
      if (req.kind === 'note') {
        if (!text(req.text, LIMITS.note, true)) return refuse('bad_request', `a note is 1 to ${LIMITS.note} characters`);
        if (req.read !== undefined && req.read !== null && req.read !== true) return refuse('bad_request', 'read is true or left out');
        let audience = 'house';
        if (req.audience !== undefined && req.audience !== null) {
          if (req.audience !== 'house' && req.audience !== 'shared') {
            return refuse('bad_request', 'audience must be house or shared');
          }
          audience = req.audience;
        }
        if (audience === 'shared') {
          const allowed = ctx.sharedProjects instanceof Set ? ctx.sharedProjects.has(t.project) : Array.isArray(ctx.sharedProjects) && ctx.sharedProjects.includes(t.project);
          if (t.shared !== true || !allowed) {
            return refuse('bad_request', 'shared notes are only allowed on a shared ticket');
          }
          if (req.text.length > LIMITS.sharedNote) {
            return refuse('bad_request', `a shared note is 1 to ${LIMITS.sharedNote} characters`);
          }
        }
        let about = null;
        if (req.about !== undefined && req.about !== null) {
          if (typeof req.about !== 'string' || !req.about.length || req.about.length > 20) {
            return refuse('bad_request', `about names this ticket (${epicName(t)}) or an ask on it, or is left out`);
          }
          const isTicket = req.about === t.id || (t.epic === true && req.about === epicName(t));
          const isAsk = APPROVAL.test(req.about) && (
            asksOf(t).some((a) => a.id === req.about)
            || (t.decisions || []).some((d) => d.approval === req.about)
            || (t.withdrawn || []).some((w) => w.approval === req.about)
            || (t.dropped || []).some((d) => d.approval === req.about)
            || (typeof ctx.asksOnTicket === 'function' && ctx.asksOnTicket(t.id).includes(req.about))
          );
          if (!isTicket && !isAsk) {
            return refuse('bad_request', `about must name ${epicName(t)} or an ask on ${t.id}`);
          }
          about = req.about;
        }
        // a piece of a call the human kept: a record of what was said, and marked so that nobody reads it as his answer
        if (req.call !== undefined && req.call !== null && req.call !== true) return refuse('bad_request', 'call is true or left out');
        if (req.call === true && actor.role !== 'human') return refuse('role', 'only the human puts a piece of a call on a ticket');
        const reviewerRead = t.reviewer === actor.name && actor.role !== 'human';
        if (req.read === true && !readerNote && !reviewerRead) return refuse('role', 'only a second reader or the reviewer marks a note as its read');
        // blind reads: while the ticket is open and has readers, what a reader or the reviewer writes is sealed, so no
        // one of them reads another's before writing its own; the board opens them all at once (app.mjs readsOpen)
        // a reader's other notes stay open (a lead who reads may still steer the worker); the reviewer's notes are sealed
        // from the readers only (app.mjs sealedFor): the worker keeps the reviewer's word
        const sealed = t.blind === true && !t.readsOpened && OPEN.has(t.state) && (t.readers || []).length > 0
          && ((readerNote && req.read === true) || (t.reviewer === actor.name && actor.role !== 'human'));
        if (audience === 'shared' && req.call === true) {
          return refuse('bad_request', 'a note from a call stays in house and cannot be shared');
        }
        if (audience === 'shared' && (sealed || req.read === true)) {
          return refuse('bad_request', 'a blind or marked-read note cannot be shared');
        }
        if (req.reportReply !== undefined && req.reportReply !== null && req.reportReply !== true) return refuse('bad_request', 'reportReply is true or left out');
        if (req.reportReply === true && actor.role !== 'human') return refuse('role', 'only the human replies from a report or episode');
        let clientId = null;
        if (req.clientId !== undefined && req.clientId !== null && req.clientId !== '') {
          if (actor.role !== 'human') return refuse('role', 'clientId is for human replies only');
          if (typeof req.clientId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(req.clientId)) {
            return refuse('bad_request', 'clientId must be 1 to 64 letters, digits, _ or -');
          }
          clientId = req.clientId;
        }
        extra = { text: req.text, ...(req.read === true ? { read: true } : {}), ...(sealed ? { sealed: true } : {}), ...(about ? { about } : {}), ...(audience === 'shared' ? { audience: 'shared' } : {}), ...(req.call === true ? { call: true } : {}), ...(req.reportReply === true ? { reportReply: true } : {}), ...(clientId ? { clientId } : {}) };
      } else {
        if (t.blind === true && !t.readsOpened && OPEN.has(t.state) && (t.readers || []).length && t.reviewer === actor.name && actor.role !== 'human') {
          return refuse('blind', `${t.id}'s reads are blind until they open: put your review in a note now, and links after they open`);
        }
        if (!text(req.url, LIMITS.url, true) || !/^https?:\/\/[^\s]+$/.test(req.url)) return refuse('bad_request', 'a link is an http or https address');
        if (!optText(req.label, LIMITS.linkLabel)) return refuse('bad_request', 'a link label is a short string');
        extra = { url: req.url, label: req.label || '' };
      }
      const out = [ev(req.kind, extra)];
      if (isWorker && t.state === 'claimed') out.push({ ...ev('heartbeat', { expires: keep(now + S.leaseMs) }), seq: t.seq + 1 });
      return accept(out);
    }
    case 'attach': {
      // a file put on a ticket: the bytes live beside the log; the event records what they were. A second reader's file
      // may come after the ticket closed, as its note may
      if (!OPEN.has(t.state) && !steers && !(t.readers || []).includes(actor.name)) return refuse('closed', `${t.id} is ${t.state}`);
      if (actor.role === 'service') return refuse('role', 'the board does not attach files');
      if (!steers && !isWorker && t.reviewer !== actor.name && !(t.readers || []).includes(actor.name)) return refuse('role', 'only the worker, the reviewer, a second reader, the lead, the router or the human attaches a file');
      if (t.blind === true && !t.readsOpened && OPEN.has(t.state) && actor.role !== 'human' && ((t.readers || []).includes(actor.name) || t.reviewer === actor.name)) {
        return refuse('blind', `${t.id}'s reads are blind until they open: put your read in a note now, and attach files after they open`);
      }
      const f = req.file;
      if (!f || typeof f !== 'object' || Array.isArray(f) || !text(f.name, LIMITS.fileName, true) || !text(f.type, 80, true) || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(f.type)
        || !Number.isInteger(f.size) || f.size < 1 || typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256)) {
        return refuse('bad_request', 'a file has a name, a type, a size and a sha256');
      }
      const most = ctx.maxFileBytes || LIMITS.file;
      if (f.size > most) return refuse('too_large', `a file is at most ${Math.floor(most / (1024 * 1024))} MB on this board; this one is ${Math.ceil(f.size / (1024 * 1024))} MB`);
      if ((t.files || []).length >= LIMITS.files) return refuse('bad_request', `${t.id} already holds ${LIMITS.files} files`);
      return accept([ev('attach', { file: { sha256: f.sha256, name: f.name, type: f.type.toLowerCase(), size: f.size, by: actor.name, at: now } })]);
    }
    case 'set': {
      // a seat may open a ticket for itself with a commit or ci check (open, above), so the worker of a ticket that has
      // no check yet may add one of those later: the same power, the forge still judges it, and check_result marks it self.
      // A worker may also replace or clear its own ticket's preview links (T309), and no other field.
      const fkeys = req.fields && typeof req.fields === 'object' && !Array.isArray(req.fields) ? Object.keys(req.fields) : [];
      const addsOwn = isWorker && !t.check && fkeys.length === 1 && fkeys[0] === 'check';
      const setsPreview = isWorker && fkeys.length === 1 && fkeys[0] === 'preview';
      const retractsOwn = ctx.viaRetractNoteRoute === true && ctx.retractNoteAuthor === actor.name && fkeys.length === 1 && fkeys[0] === 'shared_retracted_notes';
      if (!steers && !addsOwn && !setsPreview && !retractsOwn) return refuse('role', 'only the lead, the router or the human changes a ticket\'s fields');
      if (setsPreview && !steers && CLOSED.has(t.state)) return refuse('closed', `${t.id} is ${t.state}`);
      const c = cleanFields(S, req.fields, t.id, ctx.repos);
      if (c.error) return refuse('bad_request', c.error);
      const f = c.fields;
      if (Object.keys(f).length === 0) return refuse('bad_request', 'nothing to set');
      if ('shared_retracted_notes' in f) {
        if (ctx.viaRetractNoteRoute !== true) {
          return refuse('bad_request', 'shared_retracted_notes is updated only via POST /api/tickets/:id/note/:seq/house and cannot be set or cleared directly');
        }
        const prevRetracted = Array.isArray(t.shared_retracted_notes) ? t.shared_retracted_notes : [];
        if (!prevRetracted.every((seq) => f.shared_retracted_notes.includes(seq))) {
          return refuse('bad_request', 'shared_retracted_notes is append-only and cannot un-retract a note');
        }
      }
      if (retractsOwn && !steers) return accept([ev('set', { fields: f })]);
      if (setsPreview && !steers) return accept([ev('set', { fields: f })]);
      // someone reads a goal ticket's answers, so a check that reads nothing (a push, a CI run) never stands on one,
      // and neither does a check its worker picked for itself
      const goalNow = 'goal' in f ? f.goal : t.goal;
      const checkNow = 'check' in f ? f.check : t.check;
      if (goalNow && checkNow && !READ_CHECKS.has(checkNow.kind)) return refuse('bad_request', `a goal ticket is checked by someone who reads its answers: a review or the human${'check' in f ? '' : `; ${t.id}'s check is ${checkNow.kind}, so set that with it`}`);
      if (addsOwn && f.check && (f.check.kind === 'commit' || f.check.kind === 'ci')) return accept([ev('set', { fields: f })]);
      if (addsOwn && !steers) return refuse('role', `the worker may add only a commit or ci check to ${t.id}; its lead, the router or the human sets any other`);
      if (('project' in f || 'owner' in f) && !steersAll) return refuse('role', 'the router or the human moves a ticket between projects or owners');
      if ('worker' in f && t.state !== 'queued') return refuse('wrong_state', `${t.id} is ${t.state}; use reassign to move work that has started`);
      if (('notBefore' in f || 'gate' in f) && t.state !== 'queued') return refuse('wrong_state', `${t.id} is ${t.state}; notBefore and gate can only be set on a queued ticket`);
      const gateNow = 'gate' in f ? f.gate === true : t.gate === true;
      const nbNow = 'notBefore' in f ? f.notBefore : t.notBefore;
      const epicNow = 'epic' in f ? f.epic === true : t.epic === true;
      const blindNow = 'blind' in f ? f.blind === true : t.blind === true;
      const workerNow = 'worker' in f ? f.worker : t.worker;
      const reviewerNow = 'reviewer' in f ? f.reviewer : t.reviewer;
      const readersCheck = 'readers' in f ? f.readers : (t.readers || []);
      if (gateNow) {
        if (!Number.isFinite(nbNow)) return refuse('bad_request', 'a gate ticket requires notBefore (the UTC time when it closes itself)');
        if (workerNow !== null) return refuse('bad_request', 'a gate ticket has no worker: it closes itself at notBefore');
        if (epicNow) return refuse('bad_request', 'a gate ticket cannot also be an epic');
        if (goalNow) return refuse('bad_request', 'a gate ticket cannot carry a goal');
        if (checkNow !== null) return refuse('bad_request', 'a gate ticket closes itself at notBefore and cannot carry a check');
        if (blindNow) return refuse('bad_request', 'a gate ticket cannot use blind reads');
        if (reviewerNow !== null || readersCheck.length) return refuse('bad_request', 'a gate ticket has no reviewer or second readers');
      }
      if (('check' in f || 'reviewer' in f || 'goal' in f) && worked) return refuse('own_work', `${actor.name} worked ${t.id}; someone else sets its check, its reviewer and its goal`);
      // the answers were written against the limits as they stand: while the check reads them, and once the ticket is
      // closed, the goal is the record of what the work was held to
      // a ticket that is done is not made an epic over open children: that would be an epic done before its children
      // (any closed state: an epic is never closed before its children), and an epic is not unmade over open children,
      // which would close it around them
      if (f.epic === true && t.epic !== true && (t.state === 'claimed_done' || CLOSED.has(t.state))) {
        const kids = openChildren(S, t);
        if (kids.length) return refuse('open_children', `${t.id} is ${t.state.replace('_', ' ')} and ${kids.join(', ')} under it ${kids.length === 1 ? 'is' : 'are'} still open; an epic is closed only when its children are`);
      }
      if (f.epic === false && t.epic === true) {
        const kids = openChildren(S, t);
        if (kids.length) return refuse('open_children', `${kids.join(', ')} under ${epicName(t)} ${kids.length === 1 ? 'is' : 'are'} still open; move or close ${kids.length === 1 ? 'it' : 'them'} before it stops being an epic`);
      }
      if ('goal' in f && t.state === 'claimed_done') return refuse('wrong_state', `${t.id} is done and waits on its check, which reads the answers to its limits as they stand; send it back first to change its goal`);
      if ('goal' in f && CLOSED.has(t.state)) return refuse('wrong_state', `${t.id} is ${t.state}, and its goal is the record of what it was held to; he reopens it to change that`);
      if ('goal' in f && t.goal && (ctx.humans || []).includes(t.goalBy) && actor.role !== 'human') return refuse('role', `he set ${t.id}'s goal; only he changes it`);
      if ('check' in f && t.check && t.check.kind === 'human' && actor.role !== 'human') return refuse('role', 'only the human takes a ticket out of his own hands');
      const reviewer = 'reviewer' in f ? f.reviewer : t.reviewer;
      const worker = 'worker' in f ? f.worker : t.worker;
      if (reviewer && worker && reviewer === worker) return refuse('reviewer_is_worker', 'a ticket\'s reviewer cannot be its worker');
      if (reviewer && t.workedBy.includes(reviewer)) return refuse('reviewer_is_worker', `${reviewer} worked ${t.id} and cannot review it`);
      const readersNow = 'readers' in f ? f.readers : (t.readers || []);
      if (worker && readersNow.includes(worker)) return refuse('reader_is_worker', `${worker} would work ${t.id} and read it as its second reader; a reader reads work it did not do`);
      const workedReader = 'readers' in f ? f.readers.find((r) => t.workedBy.includes(r)) : null;
      if (workedReader) return refuse('reader_is_worker', `${workedReader} worked ${t.id} and cannot be its second reader`);
      if ('reviewer' in f && f.reviewer && worker === actor.name && actor.role !== 'human') return refuse('own_reviewer', 'you cannot name the reviewer of a ticket assigned to you');
      if ('goal' in f && worker === actor.name && actor.role !== 'human') return refuse('own_goal', `you cannot set, change or take off the goal of ${t.id}, which is yours to work; someone else does`);
      const goalBy = 'goal' in f ? (f.goal ? actor.name : null) : t.goalBy;
      if (goalNow && worker && goalBy === worker) return refuse('own_goal', `${worker} would work ${t.id} against a goal it set; someone else sets the goal of work it does`);
      if ('worker' in f && f.worker && lifted(t, f.worker)) return refuse('own_goal', `${f.worker} took ${t.id}'s goal off; someone who did not take it off sets one before it works it`);
      // he marked THIS task as having nothing to judge, so what the task is stays in his words. A lead or the
      // router moves it, labels it and notes on it; only he rewrites its title or its why
      if (actor.role !== 'human' && ('title' in f || 'why' in f) && t.check && t.check.kind === 'human' && t.check.mode === 'ack' && (ctx.humans || []).includes(t.checkBy)) return refuse('role', `he marked ${t.id} as having nothing to judge, so its title and its why are his: leave a note on it, or ask him`);
      const projNow = 'project' in f ? f.project : t.project;
      const sharedNow = 'shared' in f ? f.shared : t.shared === true;
      const titleNow = 'shared_title' in f ? f.shared_title : t.shared_title;
      const projAllowed = ctx.sharedProjects instanceof Set ? ctx.sharedProjects.has(projNow) : Array.isArray(ctx.sharedProjects) && ctx.sharedProjects.includes(projNow);
      if (sharedNow === true) {
        if (!projAllowed) {
          return refuse('role', 'project' in f && f.project !== t.project
            ? `unshare ${t.id} before moving it to ${projNow}, which is not enabled in sharedProjects`
            : `project ${projNow} is not enabled for sharing in sharedProjects`);
        }
        if (typeof titleNow !== 'string' || !titleNow.trim()) {
          return refuse('bad_request', `a shared ticket requires shared_title (1 to ${LIMITS.sharedTitle} characters)`);
        }
        if (!t.shared_ref) {
          const ref = typeof ctx.makeSharedRef === 'function' ? ctx.makeSharedRef() : ctx.sharedRef;
          if (typeof ref !== 'string' || !SHARED_REF_RE.test(ref)) return refuse('bad_request', 'could not assign a 16-character shared ref');
          f.shared_ref = ref;
        }
      }
      if ('shared_ask' in f) {
        if (f.shared_ask === null) {
          f.shared_question = null;
          f.shared_choices = null;
          f.shared_against = null;
        } else {
          const matchAsk = asksOf(t).find((a) => a && a.id === f.shared_ask && a.to === 'human' && !a.action);
          if (!matchAsk) return refuse('bad_request', `shared_ask ${f.shared_ask} is not an open human decision ask on ${t.id}`);
          if (f.shared_ask !== t.shared_ask) {
            if (typeof f.shared_question !== 'string' || !f.shared_question.trim()
              || !Array.isArray(f.shared_choices) || f.shared_choices.length < 2
              || typeof f.shared_against !== 'string' || !f.shared_against.trim()) {
              return refuse('bad_request', 'setting a new shared_ask requires shared_question, shared_choices, and shared_against in the same call');
            }
          }
        }
      }
      const sharedEnded = t.shared === true && f.shared === false;
      return accept([ev('set', { fields: f, ...(sharedEnded ? { shared_ended_at: now } : {}) })]);
    }
    case 'reassign': {
      // no seat takes a sibling's ticket by itself; its lead, the foreman or the human moves it
      if (!steers) return refuse('role', 'only the lead, the router or the human reassigns a ticket');
      if (t.gate === true) return refuse('is_gate', `${t.id} is a gate ticket and has no worker`);
      if (!['queued', 'claimed', 'blocked'].includes(t.state)) return refuse('wrong_state', `${t.id} is ${t.state}`);
      if (t.state === 'blocked' && t.hold && rank < HOLD_NEEDS[t.hold.kind]) return held(); // a hold is not escaped by moving the ticket
      if (!validName(req.to)) return refuse('bad_request', 'reassign to a seat name');
      if (req.to === t.reviewer) return refuse('reviewer_is_worker', `${req.to} is ${t.id}'s reviewer`);
      if ((t.readers || []).includes(req.to)) return refuse('reader_is_worker', `${req.to} is a second reader of ${t.id}`);
      if (t.goal && req.to === t.goalBy) return refuse('own_goal', `${req.to} set ${t.id}'s goal; someone else works against it`);
      if (lifted(t, req.to)) return refuse('own_goal', `${req.to} took ${t.id}'s goal off; someone who did not take it off sets one before it works it`);
      if (req.to === t.worker && t.state === 'queued') return refuse('bad_request', `${t.id} is already ${req.to}'s`);
      return accept([ev('reassign', { to: req.to, from: t.worker })]);
    }
    case 'request_approval': {
      // from claimed; or while other asks are open on it (T245: a ticket holds several at once, each on its own); or
      // from a ticket blocked by an expired ask, where asking again is the way on. An ask that expired while others
      // were open left the same hold waiting for them to close (heldAfter), and the worker asking again lifts it too
      const waiting = WAITING.has(t.state);
      const reask = isWorker && ((t.state === 'blocked' && !!t.hold && t.hold.kind === 'expired') || (waiting && !!t.heldAfter));
      // a ticket parked waiting on him can become an ask straight from blocked (2026-12-02), by someone who could lift
      // the block anyway: the ask clears it, so a hold above the asker would be escaped (the fresh reader's finding)
      const fromBlock = t.state === 'blocked' && !(t.hold && (['human', 'overturn', 'expired'].includes(t.hold.kind) || rank < HOLD_NEEDS[t.hold.kind]));
      if (t.state !== 'claimed' && !reask && !fromBlock && !waiting) return refuse('wrong_state', `${t.id} is ${t.state}; asks are made from claimed, blocked, or while other asks wait`);
      if (actor.role === 'service') return refuse('role', 'the board does not ask');
      if (!(isWorker || steers)) return refuse('role', 'the worker, the lead, the router or the human asks');
      if (isWorker && !leaseOk()) return fenced();
      if (waiting && asksOf(t).length >= LIMITS.openAsks) return refuse('bad_request', `${t.id} already holds ${LIMITS.openAsks} open asks (${asksOf(t).map((x) => x.id).join(', ')}); one is settled before another is made`);
      if (!text(req.what, LIMITS.what, true)) return refuse('bad_request', `what is asked must fit a phone: 1 to ${LIMITS.what} characters`);
      if (hasControl(req.what)) return refuse('bad_request', 'what is asked must be a single line with no control characters');
      if (!optText(req.why, LIMITS.askWhy) || !optText(req.against, LIMITS.against)) return refuse('bad_request', `why and against are at most ${LIMITS.askWhy} characters each`);
      // "yours to do, not to decide": something only the human can do. Two plain answers unless the asker names them.
      const action = req.action === true;
      if (req.action !== undefined && req.action !== null && typeof req.action !== 'boolean') return refuse('bad_request', 'action is true or left out');
      const o = action && (req.options === undefined || req.options === null) ? [...ACTION_OPTIONS] : req.options;
      if (action && (!Array.isArray(o) || o.length < 2 || o.length > 3 || (req.grantKind ?? null) !== null)) return refuse('bad_request', 'something for the human to do has two or three answers (done, not doing it, find another way) and is never decided under a grant');
      if (!Array.isArray(o) || o.length < 2 || o.length > LIMITS.options || !o.every((x) => text(x, LIMITS.option, true)) || new Set(o).size !== o.length) {
        return refuse('bad_request', `an ask has 2 to ${LIMITS.options} different short options`);
      }
      if (o.some(hasControl)) return refuse('bad_request', 'each option must be a single line with no control characters');
      const recommend = req.recommend ?? null;
      if (recommend !== null && !o.includes(recommend)) return refuse('bad_request', 'the recommendation must be one of the options');
      const grantKind = req.grantKind ?? null;
      if (grantKind !== null && !(text(grantKind, LIMITS.kind, true) && NAME.test(grantKind))) return refuse('bad_request', 'grantKind is a short name');
      const expires = req.expiresAt ?? null;
      if (expires !== null && !(Number.isFinite(expires) && expires >= now + 5 * 60 * 1000)) return refuse('bad_request', 'an ask expires at least five minutes from now, or never');
      const ready_for = req.ready_for === undefined || req.ready_for === null ? null : req.ready_for;
      if (ready_for !== null && (typeof ready_for !== 'string' || !READY_FOR.includes(ready_for))) {
        return refuse('bad_request', `ready_for must be one of: ${READY_FOR.join(' | ')}`);
      }
      let effects = null;
      if (req.effects !== undefined && req.effects !== null) {
        if (action) return refuse('bad_request', 'a to-do does not carry check or reviewer effects');
        if (grantKind !== null) return refuse('bad_request', 'an ask that sets a ticket\'s check or reviewer is decided by the human, never under a grant');
        const ce = cleanEffects(req.effects, o, t, ctx.repos);
        if (ce.error) return refuse(ce.code || 'bad_request', ce.error);
        effects = ce.effects;
        if (isWorker && Object.values(effects).some((eff) => eff.check && eff.check.kind === 'human' && eff.check.mode === 'ack')) {
          return refuse('own_work', 'the ticket\'s worker cannot ask to set a human ack check ("Nobody will check this work"); a lead, the router or the human asks for that');
        }
      }
      // the nearest one who can answer hears it first: the project's lead, then the foreman, then the human
      const to = actor.role === 'human' || actor.role === 'foreman' ? 'human'
        : (lead && lead !== actor.name) ? 'lead' : ctx.hasForeman ? 'foreman' : 'human';
      const against = req.against || '';
      if (to === 'human' && !action && (recommend === null || !against.trim())) {
        return refuse('bad_request', 'an ask that goes to the human carries a recommendation and the strongest reason against it');
      }
      // a to-do is numbered D, an ask A, from the one counter (Michael, 2026-12-02: "We need TD or D for my Todos or
      // Dos"); the id lives in the event, so a replay under older code reads it as written
      return accept([ev('request_approval', { approval: { id: (action ? 'D' : 'A') + S.nextApproval, by: actor.name, what: req.what, why: req.why || '',
        options: [...o], recommend, against, grantKind, expires, to, askedAt: now, stageAt: now, ...(action ? { action: true } : {}), ...(reask ? { reask: true } : {}), ...(ready_for ? { ready_for } : {}), ...(effects ? { effects } : {}) } })]);
    }
    case 'promote': {
      // an ask climbs to the human. Auto-promote still steps one stage at a time (lead to foreman, foreman to human)
      // when a stage sits too long. Manually, the ask's own asker or the ticket's project lead may promote it from
      // the lead or foreman stage straight to the human (T446); the foreman keeps its existing promote behavior. Each
      // ask climbs on its own: the one named, from its own stage, on its own clock (T245)
      const triage = asksOf(t).filter((x) => x.to === 'lead' || x.to === 'foreman');
      if (!WAITING.has(t.state) || !triage.length) return refuse('wrong_state', `${t.id} has no ask waiting to be triaged`);
      const dueAt = (x) => x.stageAt + (x.to === 'lead' ? S.leadTriageMs : S.triageMs);
      if (actor.role === 'service') {
        // the board names the ask it moves; a call that names none moves the first one due
        const a = req.approval === undefined || req.approval === null ? (triage.find((x) => now >= dueAt(x)) || triage[0]) : triage.find((x) => x.id === req.approval);
        if (!a) return refuse('wrong_state', `${short(req.approval)} is not an ask waiting to be triaged on ${t.id}`);
        if (now < dueAt(a)) return refuse('not_due', 'the triager still has time');
        return accept([ev('promote', { approval: a.id, to: a.to === 'lead' && ctx.hasForeman ? 'foreman' : 'human', recommend: a.recommend, against: a.against, auto: true })]);
      }
      if (!(steersAll || actor.role === 'seat')) return refuse('role', 'only the asker, the project lead, the router or the human promotes an ask');
      const a = asksOf(t).find((x) => x.id === req.approval);
      if (!a) return refuse('no_approval', `no open ask ${short(req.approval)} on ${t.id}; its open asks are ${asksOf(t).map((x) => x.id).join(', ')}`);
      const isAsker = actor.role === 'seat' && a.by === actor.name;
      if (!(steersAll || isLead || isAsker)) return refuse('role', 'only the asker, the project lead, the router or the human promotes an ask');
      if (a.to !== 'lead' && a.to !== 'foreman') return refuse('wrong_state', `${a.id} is with the human; he decides it, nobody passes it up`);
      const to = actor.role === 'seat' ? 'human' : (a.to === 'lead' && ctx.hasForeman ? 'foreman' : 'human');
      const recommend = req.recommend ?? a.recommend;
      const against = req.against ?? a.against;
      const ready_for = req.ready_for === undefined || req.ready_for === null ? null : req.ready_for;
      if (ready_for !== null && (typeof ready_for !== 'string' || !READY_FOR.includes(ready_for))) {
        return refuse('bad_request', `ready_for must be one of: ${READY_FOR.join(' | ')}`);
      }
      if (recommend !== null && !a.options.includes(recommend)) return refuse('bad_request', 'the recommendation must be one of the options');
      if (!optText(against, LIMITS.against)) return refuse('bad_request', `against is at most ${LIMITS.against} characters`);
      if (to === 'human' && !a.action && (recommend === null || !text(against, LIMITS.against, true))) {
        return refuse('bad_request', 'an ask goes to the human with a recommendation and the strongest reason against it');
      }
      return accept([ev('promote', { approval: a.id, to, recommend, against: against || '', auto: false, ...(ready_for ? { ready_for } : {}) })]);
    }
    case 'tag_approval': {
      // sets ready_for only, on any open ask or to-do at any stage (lead, foreman, or human; T436)
      const a = WAITING.has(t.state) ? asksOf(t).find((x) => x.id === req.approval) : null;
      if (!a) return refuse('no_approval', `no open ask ${short(req.approval)} on ${t.id}`);
      const allowed = actor.role === 'human' || actor.role === 'foreman' || isLead || (actor.role === 'seat' && a.by === actor.name);
      if (!allowed) return refuse('role', 'only the asker, the project lead, the router or the human tags an open ask');
      if (typeof req.ready_for !== 'string' || !READY_FOR.includes(req.ready_for)) {
        return refuse('bad_request', `ready_for must be one of: ${READY_FOR.join(' | ')}`);
      }
      return accept([ev('tag_approval', { approval: a.id, from: a.ready_for ?? null, to: req.ready_for })]);
    }
    case 'defer_approval': {
      // "Not now" on a question or to-do waiting on the human (T498): puts the card off until a time (comes back by
      // itself) or in his own words (the asking seat brings it back when it fits). Not an answer; lease stays paused.
      const a = WAITING.has(t.state) ? asksOf(t).find((x) => x.id === req.approval) : null;
      if (!a) return refuse('no_approval', `no open ask ${short(req.approval)} on ${t.id}`);
      if (a.to !== 'human') return refuse('wrong_state', `${a.id} is not waiting on the human`);
      if (req.clear !== undefined && typeof req.clear !== 'boolean') return refuse('bad_request', 'clear must be true or false');
      if (req.clear === true) {
        if ((req.until !== undefined && req.until !== null) || (req.when !== undefined && req.when !== null) || (req.label !== undefined && req.label !== null)) {
          return refuse('bad_request', 'clear cannot be combined with a time or words');
        }
        if (!isDeferred(a, now)) return refuse('wrong_state', `${a.id} is already on the human's list`);
        if (a.deferred.until !== null) {
          if (actor.role !== 'human') return refuse('role', 'only the human brings back a timed deferral before its time');
        } else if (!(actor.role === 'human' || actor.role === 'foreman' || isLead || isWorker || a.by === actor.name)) {
          return refuse('role', 'only the asking seat, the worker, the lead, the router or the human brings this card back');
        }
        return accept([ev('defer_approval', { approval: a.id, clear: true })]);
      }
      if (actor.role !== 'human') return refuse('role', 'only the human puts a card off');
      const hasUntil = req.until !== undefined && req.until !== null;
      const hasWhen = typeof req.when === 'string' && req.when.trim().length > 0;
      if (hasUntil && hasWhen) return refuse('bad_request', 'give either a time (until) or your own words (when), not both');
      if (hasUntil) {
        if (typeof req.until !== 'number' || !Number.isFinite(req.until) || req.until <= now || req.until > now + 730 * 24 * HOUR_MS) {
          return refuse('bad_request', 'until must be a future time within two years');
        }
        if (!optText(req.label, LIMITS.deferLabel)) return refuse('bad_request', `label is at most ${LIMITS.deferLabel} characters`);
        const label = typeof req.label === 'string' && req.label.trim() ? req.label.trim() : null;
        return accept([ev('defer_approval', { approval: a.id, defer: { until: Math.round(req.until), when: null, label } })]);
      }
      if (!text(req.when, LIMITS.deferWhen, true)) return refuse('bad_request', `say when to bring it back (1 to ${LIMITS.deferWhen} characters) or pick a time`);
      return accept([ev('defer_approval', { approval: a.id, defer: { until: null, when: req.when.trim(), label: null } })]);
    }
    case 'answer': {
      // "this one is yours to do": execution with a check behind it is act and report, not an ask. Only an ask at the
      // answerer's own stage, named by its id: the lead's at the lead, the router's at the router (T245)
      if (!WAITING.has(t.state) || !asksOf(t).some((x) => x.to === 'lead' || x.to === 'foreman')) return refuse('wrong_state', `${t.id} has no ask waiting to be triaged`);
      if (!(isLead || actor.role === 'foreman')) return refuse('role', 'the lead or the router answers an ask; the human decides it');
      const a = asksOf(t).find((x) => x.id === req.approval);
      if (!a) return refuse('no_approval', `no open ask ${short(req.approval)} on ${t.id}; its open asks are ${asksOf(t).map((x) => x.id).join(', ')}`);
      if (a.to !== 'lead' && a.to !== 'foreman') return refuse('wrong_state', `${a.id} is with the human; he decides it`);
      if (!((isLead && a.to === 'lead') || actor.role === 'foreman')) return refuse('role', 'the lead or the router answers an ask; the human decides it');
      if (a.by === actor.name) return refuse('own_ask', 'the asker never answers its own ask');
      if (!text(req.note, LIMITS.decisionNote, true)) return refuse('bad_request', 'an answer says why, in words');
      const lease = freesWork(t) ? nextLease(t.worker) : undefined;
      return accept([ev('answer', { approval: a.id, note: req.note, ...(lease ? { lease } : {}) })]);
    }
    case 'decide_approval': {
      const a = WAITING.has(t.state) ? asksOf(t).find((x) => x.id === req.approval) : null;
      if (!a) return refuse('no_approval', `no open ask ${short(req.approval)} on ${t.id}`);
      if (typeof req.choice !== 'string' || !a.options.includes(req.choice)) return refuse('bad_choice', `choice must be one of: ${a.options.join(' | ')}`);
      if (!optText(req.note, LIMITS.decisionNote)) return refuse('bad_request', `a note is at most ${LIMITS.decisionNote} characters`);
      const ends = req.ends === true;
      // a decision that ends the ticket closes it, so it is made only by one who could close it as it stands: while
      // another open ask is with him, only he ends it (the second door to a ticket cancel refuses; the outside reader)
      const his = asksOf(t).filter((x) => x.id !== a.id && x.to === 'human');
      if (ends && pastHold()) return held(holdNow); // a hold waiting behind the asks binds an ending as a cancel
      if (ends && actor.role !== 'human' && his.length) return refuse('role', `${his.map((x) => x.id).join(', ')} ${his.length === 1 ? 'is' : 'are'} still with the human; only he ends ${t.id} while it waits on him`);
      // the work goes on when the last open ask closes; while others are open it waits on them, its lease paused
      const lease = ends ? null : freesWork(t) ? nextLease(t.worker) : undefined;
      const closing = ends ? closingOver(S, t, a.id, `${actor.name} decided "${a.what}": "${req.choice}", which ended the ticket`) : {};
      const base = { approval: a.id, choice: req.choice, note: req.note || '', ends, ...(lease !== undefined ? { lease } : {}), ...closing };
      if (actor.role === 'human') {
        const eff = !ends && a.effects && Object.hasOwn(a.effects, req.choice) ? a.effects[req.choice] : null;
        if (eff) {
          if (t.gate === true) return refuse('bad_request', 'a gate ticket cannot carry a check or reviewer');
          if (Object.hasOwn(eff, 'check') && t.goal && !READ_CHECKS.has(eff.check.kind)) {
            return refuse('bad_request', 'a goal ticket is checked by someone who reads its answers: a review or the human');
          }
          if (Object.hasOwn(eff, 'reviewer') && eff.reviewer) {
            if (t.worker && eff.reviewer === t.worker) return refuse('reviewer_is_worker', "a ticket's reviewer cannot be its worker");
            if (t.workedBy.includes(eff.reviewer)) return refuse('reviewer_is_worker', `${eff.reviewer} worked ${t.id} and cannot review it`);
          }
        }
        return accept([ev('decide_approval', { ...base, ...(eff ? { applied: eff } : {}), under: null })]);
      }
      if (a.action) return refuse('role', 'only the human says whether he did it');
      if (a.effects) return refuse('role', 'only the human decides an ask that sets a ticket\'s check or reviewer');
      if (actor.role === 'foreman') {
        const g = typeof req.grant === 'string' ? S.grants.get(req.grant) : null;
        if (!liveGrant(g, now)) return refuse('no_grant', 'the router decides only under a live grant the human created');
        if (!a.grantKind || a.grantKind !== g.kind) return refuse('outside_grant', `grant ${g.id} covers ${g.kind}; this ask is ${a.grantKind || 'unclassed'}`);
        if (a.by === actor.name) return refuse('own_ask', 'the asker never decides its own ask');
        return accept([ev('decide_approval', { ...base, under: g.id })]);
      }
      return refuse('role', 'only the human decides an ask, or the router under a grant');
    }
    case 'withdraw_approval': {
      // The one who asked, and only that one, takes back an ask nobody has answered: the thing asked about is gone or
      // was settled elsewhere. The record keeps the ask and the reason; the work goes on under a fresh lease once no
      // other ask is open. Everyone else has their own verb for an ask in front of them: answer it, pass it up, or decide it.
      const a = WAITING.has(t.state) ? asksOf(t).find((x) => x.id === req.approval) : null;
      if (!a) return refuse('no_approval', `no open ask ${short(req.approval)} on ${t.id}`);
      if (actor.role === 'service' || a.by !== actor.name) return refuse('role', 'only the one who asked takes an ask back; anyone else answers it, passes it up or decides it');
      if (!text(req.reason, LIMITS.reason, true)) return refuse('bad_request', 'say why, in words');
      const base = { approval: a.id, what: a.what, to: a.to, reason: req.reason };
      // An ask made again after one expired stands where a hold stood. Taking it back puts the hold back (at once, or
      // when the other open asks close): otherwise a worker could lift "silence is never a yes" alone, by asking again and withdrawing.
      if (a.reask) return accept([ev('withdraw_approval', { ...base, held: true, blocked: `the ask "${a.what}" was taken back, and the ask before it had expired with no decision; ask again` })]);
      const lease = freesWork(t) ? nextLease(t.worker) : undefined;
      return accept([ev('withdraw_approval', { ...base, ...(lease ? { lease } : {}) })]);
    }
    case 'approval_expire': {
      if (actor.role !== 'service') return refuse('role', 'only the board expires an ask');
      const due = WAITING.has(t.state) ? asksOf(t).filter((x) => x.expires !== null && x.expires !== undefined && now >= x.expires && !isDeferred(x, now)) : [];
      const a = req.approval === undefined || req.approval === null ? due[0] : due.find((x) => x.id === req.approval);
      if (!a) return refuse('not_expired', 'nothing to expire');
      // silence is never leave to go on: the ticket is held until the ask is made again, or the human lifts it. With
      // other asks still open, the hold waits for them to close
      return accept([ev('approval_expire', { approval: a.id, reason: `the ask "${a.what}" expired with no decision; ask again` })]);
    }
    case 'block':
    case 'unblock': {
      if (rank < 0) return refuse('role', 'the worker, the lead, the router or the human blocks or unblocks');
      if (req.kind === 'block') {
        if (t.state !== 'claimed') return refuse('wrong_state', `${t.id} is ${t.state}`);
        if (!text(req.reason, LIMITS.reason, true)) return refuse('bad_request', 'a block needs a reason');
        if (isWorker && !leaseOk()) return fenced();
        const kind = isWorker ? 'worker' : actor.role === 'human' ? 'human' : actor.role === 'foreman' ? 'foreman' : 'lead';
        return accept([ev('block', { reason: req.reason, hold: { kind, by: actor.name } })]);
      }
      if (t.state !== 'blocked') return refuse('wrong_state', `${t.id} is ${t.state}`);
      // a stop binds the one it stops: a worker lifts only its own block
      if (t.hold && rank < HOLD_NEEDS[t.hold.kind]) return held();
      return accept([ev('unblock', { lease: nextLease(t.worker) })]);
    }
    case 'done': {
      if (t.state !== 'claimed' || !isWorker) return refuse('not_holder', 'only the worker of a claimed ticket marks it done');
      if (!leaseOk()) return fenced();
      if (!t.check) return refuse('no_check', `${t.id} has no check; one is set before it can be done`);
      if (t.check.kind === 'review' && !t.reviewer) return refuse('no_reviewer', `${t.id} is checked by review and has no reviewer; its lead or the router names one first`);
      // an epic is done when its children are: one left open is named (T243)
      if (t.epic === true) { const kids = openChildren(S, t); if (kids.length) return refuse('open_children', `${epicName(t)} is an epic and ${kids.join(', ')} under it ${kids.length === 1 ? 'is' : 'are'} still open; it is done when they are closed`); }
      const stray = strayFields(req);
      if (stray.length) return refuse('bad_request', `done reads evidence and skipped (and on a goal ticket answers and spent), so ${stray.join(', ')} would be lost: send what was done as evidence`);
      if (!optText(req.evidence, LIMITS.evidence) || !optText(req.skipped, LIMITS.evidence)) return refuse('bad_request', `evidence and skipped are at most ${LIMITS.evidence} characters`);
      const given = (v) => v !== undefined && v !== null;
      let goalPart = {};
      if (!t.goal && (given(req.answers) || given(req.spent))) return refuse('bad_request', `${t.id} has no goal, so answers and spent have nothing to answer: send what was done as evidence`);
      if (t.goal) {
        // done on a goal ticket answers every limit by its name, with its evidence, and says what it spent. One left
        // unanswered is refused by name: reaching the goal by breaking a limit is the failure the limits are there for
        const names = t.goal.limits.map((l) => l.name);
        const a = req.answers;
        const form = `answers: {${names.map((n) => `"${n}": "..."`).join(', ')}}`;
        if (!a || typeof a !== 'object' || Array.isArray(a)) return refuse('unanswered', `${t.id} has a goal with ${names.length} limit${names.length === 1 ? '' : 's'}; answer each by its name with its evidence, ${form}`);
        const unknown = Object.keys(a).filter((k) => !names.includes(k));
        if (unknown.length) return refuse('bad_request', `${t.id}'s goal has no limit ${unknown.map(short).join(', ')}; its limits are ${names.join(', ')}`);
        for (const n of names) if (given(a[n]) && !(typeof a[n] === 'string' && a[n].length <= GOAL.answer && a[n].isWellFormed())) return refuse('bad_request', `an answer is words, at most ${GOAL.answer} characters, well formed (${n})`);
        const readable = (s) => typeof s === 'string' && /[\p{L}\p{N}]/u.test(s.replace(/\p{Default_Ignorable_Code_Point}/gu, ''));
        const missing = t.goal.limits.filter((l) => !readable(a[l.name]));
        if (missing.length) return refuse('unanswered', `${t.id} is done when every limit is answered with its evidence; ${missing.map((l) => `${l.name} ("${l.text.length > 60 ? l.text.slice(0, 60) + '...' : l.text}")`).join(', ')} ${missing.length === 1 ? 'has' : 'have'} no answer`);
        const s = req.spent;
        if (!s || typeof s !== 'object' || Array.isArray(s) || !(Number.isFinite(s.hours) && s.hours >= 0 && s.hours <= GOAL.spentHours)) return refuse('bad_request', `${t.id} has a budget of ${t.goal.budget.hours} hours; say what was spent, spent: {hours${t.goal.budget.tokens ? ', tokens' : ''}}`);
        if (given(s.tokens) && !(Number.isInteger(s.tokens) && s.tokens >= 0 && s.tokens <= GOAL.spentTokens)) return refuse('bad_request', 'tokens spent is a whole number, or left out where a seat cannot count them');
        const strayS = Object.keys(s).filter((k) => k !== 'hours' && k !== 'tokens');
        if (strayS.length) return refuse('bad_request', `spent holds hours and tokens, not ${strayS.map(short).join(', ')}`);
        // each answer keeps the words of the limit it answered, so a later change to the goal cannot rewrite it
        goalPart = { answers: t.goal.limits.map((l) => ({ name: l.name, limit: l.text, answer: a[l.name] })), spent: { hours: s.hours + 0, ...(given(s.tokens) ? { tokens: s.tokens + 0 } : {}) } }; // + 0 makes a -0 a 0
      }
      // a ticket with nothing to judge closes on its worker's word, in the same act, when he chose that for it
      // (onWord). The record says that nobody checked it (how 'none'); it is listed on his page as finished, with
      // this evidence as its whole account, and he can reopen it. So the line his page will show for it (firstLine)
      // must hold a letter or a digit that can be seen: a struck line, an empty fence, a lone mark or a filler
      // such as U+3164 is no account at all
      const word = onWord(t, ctx.humans);
      if (word && !/[\p{L}\p{N}]/u.test(firstLine(req.evidence || '').replace(/\p{Default_Ignorable_Code_Point}/gu, ''))) return refuse('bad_request', `${t.id} closes on your word, with nobody asked to check it: say what was done, in plain words on the first line of the evidence`);
      return accept([ev('done', { evidence: req.evidence || '', skipped: req.skipped || '', ...goalPart }),
        ...(word ? [{ ...ev('check_result', { pass: true, evidence: '', how: 'none', self: false, lease: null }), seq: t.seq + 1 }] : [])]);
    }
    case 'check_result': {
      if (t.state !== 'claimed_done') return refuse('wrong_state', `${t.id} is ${t.state}; results are for claimed_done`);
      if (!t.check) return refuse('no_check', `${t.id} has no check`);
      if (t.workedBy.includes(actor.name) && actor.role !== 'human') return refuse('own_work', 'no one reports the check on a ticket they worked');
      const k = t.check.kind;
      const allowed = (k === 'review' && actor.name === t.reviewer && actor.role !== 'service' && actor.role !== 'human')
        || ((k === 'commit' || k === 'ci') && actor.role === 'service')
        || (k === 'human' && actor.role === 'human');
      if (!allowed) return refuse('role', `a ${k} check is reported by ${k === 'review' ? 'the assigned reviewer' : k === 'human' ? 'the human' : 'the board'}`);
      // on a blind ticket the reads come first and the verdict after, so no verdict is ever shown to a reader before its
      // own read (rather than hiding a verdict in every list, wake and reply that carries it)
      if (k === 'review' && t.blind === true && !t.readsOpened && (t.readers || []).length) {
        return refuse('blind', `${t.id}'s reads are blind: write your review as a note marked read; your verdict comes once the reads open`);
      }
      const stray = strayFields(req);
      if (stray.length) return refuse('bad_request', `a check result reads pass, evidence and method, so ${stray.join(', ')} would be lost: send what was seen as evidence`);
      if (req.pass !== true && req.pass !== false) return refuse('bad_request', 'pass must be true or false');
      // the second door to a closed epic: a child opened under it while its check waited. Sending it back stays open to all
      if (req.pass && t.epic === true) { const kids = openChildren(S, t); if (kids.length) return refuse('open_children', `${epicName(t)} is an epic and ${kids.join(', ')} under it ${kids.length === 1 ? 'is' : 'are'} still open; it passes when they are closed`); }
      if (!optText(req.evidence, LIMITS.evidence)) return refuse('bad_request', `evidence is at most ${LIMITS.evidence} characters`);
      if (k === 'review' && !(req.evidence || '').trim()) return refuse('bad_request', 'a review says what it saw: evidence is required');
      const hasMethod = req.method !== undefined && req.method !== null;
      let method = null;
      if (k === 'review') {
        if (req.pass === true) {
          if (req.method !== 'ran' && req.method !== 'read') {
            return refuse('bad_request', 'a passing review must say how you checked it: send method "ran" (you ran it) or "read" (you read it only)');
          }
          method = req.method;
        } else if (hasMethod) {
          if (req.method !== 'ran' && req.method !== 'read') {
            return refuse('bad_request', 'method must be "ran" (you ran it) or "read" (you read it only)');
          }
          method = req.method;
        }
      } else if (hasMethod) {
        return refuse('bad_request', 'method is only for peer reviews');
      }
      // a check its own worker chose proves less than one somebody else set; the record says which it was
      const self = !!t.checkBy && t.workedBy.includes(t.checkBy);
      return accept([ev('check_result', { pass: req.pass, evidence: req.evidence || '', how: k === 'review' ? 'peer' : k === 'human' ? 'human' : 'forge', self,
        ...(method ? { method } : {}),
        lease: req.pass ? null : nextLease(t.worker) })]);
    }
    case 'overturn': {
      if (actor.role !== 'human') return refuse('role', 'only the human overturns a decision');
      const d = t.decisions.find((x) => x.approval === req.approval);
      if (!d) return refuse('no_decision', `no decision ${short(req.approval)} on ${t.id}`);
      if (d.overturned) return refuse('already', 'that decision is already overturned');
      if (!optText(req.note, LIMITS.decisionNote)) return refuse('bad_request', `a note is at most ${LIMITS.decisionNote} characters`);
      // work that is still open stops until he says go on; closed work he can reopen
      const stop = OPEN.has(t.state) && t.state !== 'queued';
      const reason = `${actor.name} overturned the decision on "${d.what}"; it waits for the human`;
      // the asks open on it go with the work it stops, each recorded with why
      return accept([ev('overturn', { approval: d.approval, note: req.note || '', stop, reason, ...(stop ? { dropped: dropping(t, null, reason) } : {}) })]);
    }
    case 'reopen': {
      // his discernment overrules any or all of us, a passed check included; and the check that passed is no
      // longer the bar: a reopened ticket is done when he says so
      if (actor.role !== 'human') return refuse('role', 'only the human reopens a closed ticket');
      if (!CLOSED.has(t.state)) return refuse('wrong_state', `${t.id} is ${t.state}, not closed`);
      // no open work under a closed epic, by this door either: the epic is reopened first (as open and set say)
      const up = t.parent ? S.tickets.get(t.parent) : null;
      if (up && up.epic === true && CLOSED.has(up.state)) return refuse('parent_closed', `${epicName(up)} is ${up.state}; reopen it first, then ${t.id} under it`);
      if (!optText(req.note, LIMITS.decisionNote)) return refuse('bad_request', `a note is at most ${LIMITS.decisionNote} characters`);
      return accept([ev('reopen', { note: req.note || '', from: t.state, check: { kind: 'human' } })]);
    }
    case 'fail':
    case 'cancel': {
      if (!steers) return refuse('role', 'only the lead, the router or the human fails or cancels a ticket');
      if (!OPEN.has(t.state)) return refuse('closed', `${t.id} is ${t.state}`);
      if (t.state === 'needs_human' && actor.role !== 'human') return refuse('role', `${t.id} waits on the human; only he closes it while it does`);
      if (pastHold()) return held(holdNow);
      if (!text(req.reason, LIMITS.reason, true)) return refuse('bad_request', 'say why, in words');
      return accept([ev(req.kind, { reason: req.reason, ...closingOver(S, t, null, req.reason) })]);
    }
    case 'reads_open': {
      // he opens the sealed reads himself: they are his to see whenever, and his to show when he wants
      if (actor.role !== 'human' && actor.role !== 'service') return refuse('role', 'only the human opens sealed reads early; they open by themselves when every reader and the reviewer is in, or the ticket closes, or 48 hours after the work was done');
      if (t.blind !== true || t.readsOpened) return refuse('bad_request', `${t.id} has no sealed reads to open`);
      if (req.why !== undefined && !text(req.why, 40, true)) return refuse('bad_request', 'why is a few words');
      return accept([ev('reads_open', req.why ? { why: req.why } : {})]);
    }
    case 'gate_close': {
      if (actor.role !== 'service') return refuse('role', 'only the board closes a gate at its time');
      if (t.gate !== true) return refuse('bad_request', `${t.id} is not a gate ticket`);
      if (t.state !== 'queued') return refuse('wrong_state', `${t.id} is ${t.state}`);
      if (!Number.isFinite(t.notBefore) || now < t.notBefore) return refuse('not_due', `${t.id} does not close until ${new Date(t.notBefore).toISOString()}`);
      const waiting = openBlockers(S, t);
      if (waiting.length) return refuse('blocked_by', `${t.id} still waits on ${waiting.join(', ')}`);
      return accept([ev('gate_close', { atTime: t.notBefore })]);
    }
    default:
      return refuse('bad_kind', 'unknown request kind');
  }
}

function decideGrant(S, actor, req, now, stamp) {
  if (actor.role !== 'human') return refuse('role', 'only the human creates or ends a grant');
  if (req.kind === 'grant_create') {
    if (!text(req.kindName, LIMITS.kind, true) || !NAME.test(req.kindName)) return refuse('bad_request', 'a grant kind is a short name (letters, digits, - and _)');
    if (!text(req.scope, LIMITS.scope, true)) return refuse('bad_request', 'a grant says its scope in words');
    const ends = req.ends ?? null;
    if (ends !== null && !(Number.isFinite(ends) && ends > now)) return refuse('bad_request', 'a grant ends at a time after now, or never');
    return accept([{ kind: 'grant_create', grant: { id: 'G' + (S.grants.size + 1), kind: req.kindName, scope: req.scope, ends }, ...stamp }]);
  }
  const g = typeof req.grant === 'string' ? S.grants.get(req.grant) : null;
  if (!g || g.ended) return refuse('no_grant', 'no live grant by that id');
  return accept([{ kind: 'grant_end', grantId: g.id, ...stamp }]);
}

/* A holding: who holds a shared card or box (a GPU, a box's CPU, a docker window), since when, until when, on what
 * terms, and how it ended. Phase 1b (E276) adds per-resource hold queues: seats request a resource with terms and
 * a length; when the current holding closes and the collector box check passes, the next queued request is granted
 * automatically with no overlap; a failed box check pauses the queue and notifies the foreman; foreman/human can
 * reorder, move to end, refuse, or pause/resume with a reason on the record. */
const HOLD = { resource: 80, terms: 600, reading: 600, reason: 600, maxQueued: 50, maxPerSeat: 3, minMinutes: 1, maxMinutes: 7 * 24 * 60 };
const BACKFILL_MS = 14 * 24 * HOUR_MS;
const HOLD_MIN_MS = 60 * 1000;

/* strict schema for collector check snapshots written into events (boxCheck / failedCheck): data only, bounded */
function cleanBoxCheckSnap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'box check snapshot must be an object' };
  const allowed = new Set(['at', 'by', 'summary', 'metrics']);
  for (const k of Object.keys(raw)) if (!allowed.has(k)) return { error: `unexpected box check field "${short(k)}"` };
  if (!Number.isFinite(raw.at)) return { error: 'box check snapshot requires numeric at' };
  if (!text(raw.by, 64, true)) return { error: 'box check snapshot requires by (1 to 64 characters)' };
  if (!text(raw.summary, 400, true)) return { error: 'box check snapshot requires summary (1 to 400 characters)' };
  if (hasControl(raw.summary)) return { error: 'box check snapshot summary must be a single line with no control characters' };
  const metrics = {};
  if (raw.metrics !== undefined && raw.metrics !== null) {
    if (typeof raw.metrics !== 'object' || Array.isArray(raw.metrics)) return { error: 'box check metrics must be a flat object of numbers or booleans' };
    const keys = Object.keys(raw.metrics);
    if (keys.length > 16) return { error: 'box check metrics has at most 16 entries' };
    for (const k of keys) {
      if (!/^[A-Za-z0-9_.-]{1,40}$/.test(k)) return { error: `bad box check metric name "${short(k)}"` };
      const v = raw.metrics[k];
      if (!((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean')) {
        return { error: `box check metric "${k}" must be a finite number or boolean` };
      }
      metrics[k] = v;
    }
  }
  return { snap: { at: raw.at, by: raw.by.trim(), summary: raw.summary.trim(), metrics } };
}

export function activeHolding(S, resource) {
  for (const h of S.holdings.values()) if (!h.closed && h.resource === resource) return h;
  return null;
}
export function lastClosedHolding(S, resource) {
  let best = null;
  for (const h of S.holdings.values()) {
    if (h.closed && h.resource === resource && (!best || h.closed.verifiedAt > best.closed.verifiedAt)) best = h;
  }
  return best;
}
export function queuedHoldRequests(S, resource) {
  return [...S.holdRequests.values()]
    .filter((r) => r.state === 'queued' && (!resource || r.resource === resource))
    .sort((a, b) => (a.order - b.order) || (a.at - b.at) || a.id.localeCompare(b.id));
}

function decideHolding(S, actor, req, now, stamp, ctx = {}) {
  const steers = actor.role === 'foreman' || actor.role === 'human';
  const at = (v, dflt) => (v === undefined || v === null ? dflt : v);

  if (req.kind === 'hold_request') {
    if (actor.role !== 'seat' && !steers) return refuse('role', 'a seat, the router or the human requests a holding');
    if (!text(req.resource, HOLD.resource, true)) return refuse('bad_request', `a resource is named in 1 to ${HOLD.resource} characters`);
    const resource = req.resource.trim();
    const g = checkGpuResource(resource, ctx.gpus);
    if (!g.ok) return refuse('bad_request', g.message);
    const seat = req.seat === undefined || req.seat === null ? actor.name : req.seat;
    if (!validName(seat)) return refuse('bad_request', 'a requester is a seat name');
    if (actor.role === 'seat' && seat !== actor.name) return refuse('role', 'a seat requests a holding for itself');
    if (!text(req.terms, HOLD.terms, true)) return refuse('bad_request', `a holding request says its terms in 1 to ${HOLD.terms} characters`);
    const mins = req.lengthMinutes;
    if (!Number.isInteger(mins) || mins < HOLD.minMinutes || mins > HOLD.maxMinutes) {
      return refuse('bad_request', `lengthMinutes is a whole number from ${HOLD.minMinutes} to ${HOLD.maxMinutes}`);
    }
    let ticket = null;
    if (req.ticket !== undefined && req.ticket !== null) {
      const ref = ticketRef(S, req.ticket);
      if (ref.code) return refuse('bad_request', ref.error);
      ticket = ref.t.id;
    }
    const existing = queuedHoldRequests(S, resource);
    if (existing.length >= HOLD.maxQueued) return refuse('queue_full', `${resource} already has ${HOLD.maxQueued} queued requests`);
    if (existing.filter((x) => x.seat === seat).length >= HOLD.maxPerSeat) {
      return refuse('seat_queue_limit', `${seat} already has ${HOLD.maxPerSeat} queued requests for ${resource}`);
    }
    const maxOrder = existing.reduce((m, x) => Math.max(m, x.order), 0);
    const id = 'R' + (S.holdRequests.size + 1);
    return accept([{
      kind: 'hold_request',
      request: { id, resource, seat, terms: req.terms, lengthMs: mins * HOLD_MIN_MS, ticket, order: maxOrder + 1 },
      ...stamp,
    }]);
  }

  if (req.kind === 'hold_withdraw') {
    const r = typeof req.request === 'string' ? S.holdRequests.get(req.request) : null;
    if (!r) return refuse('no_request', `no holding request ${short(req.request)}`);
    if (r.state !== 'queued') return refuse('wrong_state', `${r.id} is ${r.state}`);
    if (!steers && !(actor.role === 'seat' && actor.name === r.seat)) return refuse('role', 'only the requester, the router or the human withdraws a holding request');
    if (!optText(req.reason, HOLD.reason)) return refuse('bad_request', `reason is up to ${HOLD.reason} characters`);
    return accept([{ kind: 'hold_withdraw', request: r.id, reason: typeof req.reason === 'string' ? req.reason.trim() : '', ...stamp }]);
  }

  if (req.kind === 'hold_refuse') {
    if (!steers) return refuse('role', 'only the router or the human refuses a holding request');
    const r = typeof req.request === 'string' ? S.holdRequests.get(req.request) : null;
    if (!r) return refuse('no_request', `no holding request ${short(req.request)}`);
    if (r.state !== 'queued') return refuse('wrong_state', `${r.id} is ${r.state}`);
    if (!text(req.reason, HOLD.reason, true)) return refuse('bad_request', `a refusal records a reason (1 to ${HOLD.reason} characters)`);
    return accept([{ kind: 'hold_refuse', request: r.id, reason: req.reason.trim(), ...stamp }]);
  }

  if (req.kind === 'hold_reorder') {
    if (!steers) return refuse('role', 'only the router or the human reorders a holding queue');
    if (!text(req.reason, HOLD.reason, true)) return refuse('bad_request', `a reorder records a reason (1 to ${HOLD.reason} characters)`);
    let resource = typeof req.resource === 'string' ? req.resource.trim() : '';
    let order;
    if (req.toEnd === true) {
      const target = typeof req.request === 'string' ? S.holdRequests.get(req.request) : null;
      if (!target) return refuse('no_request', `no holding request ${short(req.request)}`);
      if (target.state !== 'queued') return refuse('wrong_state', `${target.id} is ${target.state}`);
      resource = target.resource;
      const cur = queuedHoldRequests(S, resource).map((x) => x.id);
      order = [...cur.filter((id) => id !== target.id), target.id];
    } else {
      if (!text(resource, HOLD.resource, true)) return refuse('bad_request', `a resource is named in 1 to ${HOLD.resource} characters`);
      const g = checkGpuResource(resource, ctx.gpus);
      if (!g.ok) return refuse('bad_request', g.message);
      const cur = queuedHoldRequests(S, resource).map((x) => x.id);
      if (!cur.length) return refuse('bad_request', `${resource} has no queued requests to reorder`);
      if (!Array.isArray(req.order) || req.order.length !== cur.length || !req.order.every((x) => typeof x === 'string')) {
        return refuse('bad_request', `order must list every queued request for ${resource} (${cur.join(', ')})`);
      }
      const uniq = new Set(req.order);
      if (uniq.size !== cur.length || !cur.every((id) => uniq.has(id))) {
        return refuse('bad_request', `order must contain the exact queued requests for ${resource} with no duplicates`);
      }
      order = [...req.order];
    }
    return accept([{ kind: 'hold_reorder', resource, order, reason: req.reason.trim(), ...stamp }]);
  }

  if (req.kind === 'hold_queue_pause') {
    if (!steers && actor.role !== 'service') return refuse('role', 'only the router or the human pauses or resumes a holding queue');
    if (!text(req.resource, HOLD.resource, true)) return refuse('bad_request', `a resource is named in 1 to ${HOLD.resource} characters`);
    const resource = req.resource.trim();
    const g = checkGpuResource(resource, ctx.gpus);
    if (!g.ok) return refuse('bad_request', g.message);
    if (typeof req.paused !== 'boolean') return refuse('bad_request', 'paused is true or false');
    if (!text(req.reason, HOLD.reason, true)) return refuse('bad_request', `pausing or resuming a queue records a reason (1 to ${HOLD.reason} characters)`);
    if (actor.role === 'service' && !req.paused) return refuse('role', 'only the router or the human resumes a paused holding queue');
    let failedCheck = null;
    if (req.failedCheck !== undefined && req.failedCheck !== null) {
      const c = cleanBoxCheckSnap(req.failedCheck);
      if (c.error) return refuse('bad_request', c.error);
      failedCheck = c.snap;
    }
    return accept([{
      kind: 'hold_queue_pause',
      resource,
      paused: req.paused,
      reason: req.reason.trim(),
      ...(failedCheck ? { failedCheck } : {}),
      ...stamp,
    }]);
  }

  if (req.kind === 'hold_grant') {
    const auto = actor.role === 'service';
    if (!steers && !auto) return refuse('role', 'the router or the human records who holds what');
    if (!text(req.resource, HOLD.resource, true)) return refuse('bad_request', `a resource is named in 1 to ${HOLD.resource} characters`);
    const resource = req.resource.trim();
    const g = checkGpuResource(resource, ctx.gpus);
    if (!g.ok) return refuse('bad_request', g.message);
    if (!validName(req.holder)) return refuse('bad_request', 'a holder is a seat name');
    if (!text(req.terms, HOLD.terms, true)) return refuse('bad_request', `a holding says its terms in 1 to ${HOLD.terms} characters`);
    const from = at(req.from, now);
    if (!Number.isFinite(from) || from > now || from < now - BACKFILL_MS) return refuse('bad_request', 'from is a time in the last 14 days, or left out for now');
    if (!Number.isFinite(req.until) || req.until <= from) return refuse('bad_request', 'until is a time after from: every holding ends');
    const claim = at(req.claim, null);
    if (claim !== null && !(Number.isInteger(claim) && claim > 0)) return refuse('bad_request', 'claim is the message id of the claim, or left out');
    if (activeHolding(S, resource)) return refuse('resource_busy', `${resource} is already held`);
    let request = null;
    let ticket = null;
    if (req.request !== undefined && req.request !== null) {
      const r = typeof req.request === 'string' ? S.holdRequests.get(req.request) : null;
      if (!r) return refuse('no_request', `no holding request ${short(req.request)}`);
      if (r.state !== 'queued') return refuse('wrong_state', `${r.id} is ${r.state}`);
      if (r.resource !== resource) return refuse('bad_request', `${r.id} is for ${r.resource}, not ${resource}`);
      if (req.holder !== r.seat) return refuse('bad_request', `${r.id} belongs to ${r.seat}, not ${req.holder}`);
      const q = S.holdQueues.get(resource);
      if (q && q.paused) return refuse('queue_paused', `${resource} queue is paused: ${q.reason}`);
      request = r.id;
      ticket = r.ticket || null;
    } else if (auto) {
      return refuse('bad_request', 'an automatic grant must name a queued request');
    }
    if (req.ticket !== undefined && req.ticket !== null) {
      const ref = ticketRef(S, req.ticket);
      if (ref.code) return refuse('bad_request', ref.error);
      ticket = ref.t.id;
    }
    let boxCheck = null;
    if (req.boxCheck !== undefined && req.boxCheck !== null) {
      const c = cleanBoxCheckSnap(req.boxCheck);
      if (c.error) return refuse('bad_request', c.error);
      boxCheck = c.snap;
    }
    return accept([{
      kind: 'hold_grant',
      holding: {
        id: 'H' + (S.holdings.size + 1), resource, holder: req.holder, terms: req.terms, from, until: req.until, claim,
        ...(request ? { request } : {}),
        ...(ticket ? { ticket } : {}),
        ...(boxCheck ? { boxCheck } : {}),
      },
      ...stamp,
    }]);
  }

  const h = typeof req.holding === 'string' ? S.holdings.get(req.holding) : null;
  if (!h) return refuse('no_holding', `no holding ${short(req.holding)}`);
  if (h.closed) return refuse('closed', `${h.id} was closed ${new Date(h.closed.verifiedAt).toISOString()}`);
  if (req.kind === 'hold_extend') {
    if (!steers) return refuse('role', 'only the router or the human extends a holding');
    if (!Number.isFinite(req.until) || req.until <= now || req.until <= h.from) return refuse('bad_request', 'an extension ends after now');
    if (!optText(req.terms, HOLD.terms) || (typeof req.terms === 'string' && !req.terms.trim())) return refuse('bad_request', `new terms are 1 to ${HOLD.terms} characters, or left out to keep them`);
    return accept([{ kind: 'hold_extend', holding: h.id, until: req.until, ...(req.terms ? { terms: req.terms } : {}), ...stamp }]);
  }
  // hold_close: foreman, human, or the holder closing its own holding with its release reading
  if (!steers && !(actor.role === 'seat' && actor.name === h.holder)) {
    return refuse('role', 'only the holder, the router or the human closes a holding');
  }
  const released = at(req.released, now);
  if (!Number.isFinite(released) || released > now || released < h.from) return refuse('bad_request', 'released is when the holder let go, between from and now, or left out for now');
  if (!text(req.reading, HOLD.reading, true)) return refuse('bad_request', 'a close says what was checked: the reading that shows it was released');
  return accept([{ kind: 'hold_close', holding: h.id, released, reading: req.reading, ...stamp }]);
}

/* A seat's day: a few short lines (a bet and how it landed, a choice and why, what it is unsure of, an ask for the
 * human) and that day's journal entries whole, each naming the tickets it worked. Written by the seat about itself, in
 * one call that replaces the day, for today or the 3 days before (UTC). Read by the seat itself and the human only. */
export const DAY_KINDS = ['bet', 'choice', 'unsure', 'ask'];
const DAY = { lines: 12, line: 400, journals: 4, title: 120, journal: 16000, tickets: 12, back: 3 };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const utcDate = (ms) => new Date(ms).toISOString().slice(0, 10);
function decideDay(S, actor, req, now, stamp) {
  if (actor.role !== 'seat' && actor.role !== 'foreman') return refuse('role', 'a seat writes its own day');
  if (typeof req.date !== 'string' || !DATE.test(req.date) || utcDate(Date.parse(req.date + 'T00:00:00Z')) !== req.date) return refuse('bad_request', 'a day is a date, YYYY-MM-DD');
  const today = utcDate(now), first = utcDate(now - DAY.back * 24 * HOUR_MS);
  if (req.date > today || req.date < first) return refuse('bad_request', `a day is written for ${first} to ${today} (UTC)`);
  const lines = req.lines ?? [], journals = req.journals ?? [];
  if (!Array.isArray(lines) || lines.length > DAY.lines) return refuse('bad_request', `lines is a list of at most ${DAY.lines}`);
  if (!Array.isArray(journals) || journals.length > DAY.journals) return refuse('bad_request', `journals is a list of at most ${DAY.journals}`);
  if (!lines.length && !journals.length) return refuse('bad_request', 'a day holds at least one line or one journal entry');
  const L = [];
  for (const l of lines) {
    if (!l || typeof l !== 'object' || !DAY_KINDS.includes(l.kind)) return refuse('bad_request', `each line has a kind (${DAY_KINDS.join(', ')}) and its text`);
    if (!text(l.text, DAY.line, true)) return refuse('bad_request', `a line is 1 to ${DAY.line} characters`);
    L.push({ kind: l.kind, text: l.text });
  }
  const J = [];
  for (const j of journals) {
    if (!j || typeof j !== 'object' || !text(j.title, DAY.title, true) || !text(j.text, DAY.journal, true)) return refuse('bad_request', `a journal entry has a title (1 to ${DAY.title}) and its text (1 to ${DAY.journal} characters)`);
    const tk = j.tickets ?? [];
    if (!Array.isArray(tk) || tk.length > DAY.tickets || !tk.every((x) => typeof x === 'string' && !!ticketRef(S, x).t && !ticketRef(S, x).code)) return refuse('bad_request', `a journal's tickets are up to ${DAY.tickets} ticket ids on this board (an E names an epic)`);
    J.push({ title: j.title, text: j.text, tickets: [...new Set(tk.map((x) => ticketRef(S, x).t.id))] });
  }
  return accept([{ kind: 'day_set', seat: actor.name, date: req.date, lines: L, journals: J, ...stamp }]);
}

/* apply(store, event): fold one event into the store. It reads only the event and the store's tickets, grants
 * and projects, never a setting, so live state and replayed state are the same. */
export function apply(S, e) {
  if (!e || !(e.v >= OLDEST_RULES && e.v <= RULES)) throw new Error(`this log was written under other rules (${e && e.v === undefined ? 'unversioned' : 'rules ' + (e && e.v)}); this muster reads rules ${OLDEST_RULES} to ${RULES}`);
  if (e.kind === 'grant_create') { S.grants.set(e.grant.id, { ...e.grant, ended: false, at: e.at }); return; }
  if (e.kind === 'grant_end') { const g = S.grants.get(e.grantId); if (g) g.ended = true; return; }
  if (e.kind === 'day_set') { S.days.set(e.seat + '/' + e.date, { seat: e.seat, date: e.date, lines: e.lines, journals: e.journals, at: e.at }); return; }
  if (e.kind === 'hold_request') {
    S.holdRequests.set(e.request.id, { ...e.request, state: 'queued', at: e.at, by: e.by, holdingId: null, grantedAt: null, endedAt: null, endedBy: null, endReason: null });
    return;
  }
  if (e.kind === 'hold_withdraw' || e.kind === 'hold_refuse') {
    const r = S.holdRequests.get(e.request);
    if (!r) throw new Error(`apply: no holding request ${e.request}`);
    r.state = e.kind === 'hold_withdraw' ? 'withdrawn' : 'refused';
    r.endedAt = e.at; r.endedBy = e.by; r.endReason = e.reason || '';
    return;
  }
  if (e.kind === 'hold_reorder') {
    e.order.forEach((id, i) => {
      const r = S.holdRequests.get(id);
      if (!r) throw new Error(`apply: no holding request ${id}`);
      r.order = i + 1;
    });
    const prev = S.holdQueues.get(e.resource) || { resource: e.resource, paused: false, reason: null, by: null, at: e.at, failedCheck: null, lastReorder: null };
    S.holdQueues.set(e.resource, { ...prev, lastReorder: { order: [...e.order], reason: e.reason, by: e.by, at: e.at } });
    return;
  }
  if (e.kind === 'hold_queue_pause') {
    const prev = S.holdQueues.get(e.resource) || { resource: e.resource, paused: false, reason: null, by: null, at: e.at, failedCheck: null, lastReorder: null, lastResumedAt: null };
    S.holdQueues.set(e.resource, {
      ...prev,
      paused: e.paused,
      reason: e.reason,
      by: e.by,
      at: e.at,
      failedCheck: e.paused ? (e.failedCheck || prev.failedCheck || null) : null,
      lastResumedAt: e.paused ? (prev.lastResumedAt || null) : e.at,
    });
    return;
  }
  if (e.kind === 'hold_grant') {
    S.holdings.set(e.holding.id, { ...e.holding, by: e.by, at: e.at, extended: [], closed: null });
    if (e.holding.request) {
      const r = S.holdRequests.get(e.holding.request);
      if (r) { r.state = 'granted'; r.holdingId = e.holding.id; r.grantedAt = e.at; }
    }
    return;
  }
  if (e.kind === 'hold_extend') {
    const h = S.holdings.get(e.holding);
    if (!h) throw new Error(`apply: no holding ${e.holding}`);
    h.extended.push({ from: h.until, to: e.until, by: e.by, at: e.at }); h.until = e.until; if (e.terms) h.terms = e.terms;
    return;
  }
  if (e.kind === 'hold_close') {
    const h = S.holdings.get(e.holding);
    if (!h) throw new Error(`apply: no holding ${e.holding}`);
    h.closed = { released: e.released, verifiedAt: e.at, reading: e.reading, by: e.by };
    return;
  }
  if (e.kind === 'project_set') { S.projects.set(e.project.name, { name: e.project.name, lead: e.project.lead, at: e.at, by: e.by }); return; }
  if (e.kind === 'open') {
    S.tickets.set(e.ticket, { id: e.ticket, seq: 1, state: 'queued', ...e.fields, selfOpened: !!e.selfOpened,
      checkBy: e.fields.check ? e.by : null, reviewerBy: e.fields.reviewer ? e.by : null, lease: null, approval: null, asks: undefined, heldAfter: undefined, dropped: undefined, leftOpen: undefined, hold: null,
      lastCheck: null, closedHow: null, closedSelf: false, closedWhy: null, blocked: null, opened: e.at, updated: e.at, decisions: [], workedBy: [], reopened: 0, links: [], doneNote: null, files: [], withdrawn: [],
      // only a ticket opened with a goal carries these, so a record from before goals folds to the state it always did
      ...(e.fields.goal ? { goalBy: e.by } : {}) });
    const n = Number(e.ticket.slice(1));
    if (n >= S.nextTicket) S.nextTicket = n + 1;
    return;
  }
  const t = S.tickets.get(e.ticket);
  if (!t) throw new Error(`apply: no ticket ${e.ticket}`);
  t.seq += 1;
  t.updated = e.at;
  const pause = () => { if (t.lease) t.lease = { ...t.lease, expires: null }; };
  // an ask leaves the open ones (decided, answered, taken back or expired); returns it
  // asks (and heldAfter) hold a value only while one is open, so a ticket with none holds what it held under rules 10,
  // field for field: undefined, which the fingerprint and every read leave out. They are set to undefined, never
  // deleted, and every ticket opens with both: a ticket whose fields come and go is a slow object to the engine, and
  // every read of every ticket on his page paid for it (measured: his page 10 to 14 percent slower with delete)
  const closeAsk = (id) => {
    const all = asksOf(t); const a = all.find((x) => x.id === id) || null; const rest = all.filter((x) => x.id !== id);
    t.asks = rest.length ? rest : undefined;
    t.approval = rest[0] || null; return a;
  };
  // the asks a closing verb takes with it are kept on the ticket, each with who closed it, why and when; an epic closed
  // over open children keeps their names. An event from before carries neither, and folds as it always did
  const dropAsks = () => {
    if (Array.isArray(e.dropped) && e.dropped.length) t.dropped = [...(t.dropped || []), ...e.dropped.map((d) => ({ ...d, by: e.by, at: e.at }))].slice(-30);
    if (Array.isArray(e.leftOpen) && e.leftOpen.length) t.leftOpen = [...e.leftOpen];
    t.asks = undefined; t.approval = null; t.heldAfter = undefined;
  };
  const open = () => asksOf(t).length > 0;
  // after one closes: the others keep the ticket waiting; the last one frees the work, or puts on the hold that waited for it
  const settle = (lease) => {
    if (open()) { t.state = stageOf(t.asks); return; }
    if (t.heldAfter) { t.state = 'blocked'; t.blocked = t.heldAfter.reason; t.hold = { kind: t.heldAfter.kind, by: t.heldAfter.by }; t.heldAfter = undefined; pause(); return; }
    t.state = 'claimed'; t.lease = lease;
  };
  switch (e.kind) {
    case 'claim':
      t.state = 'claimed'; t.worker = e.lease.holder; t.lease = e.lease;
      if (!t.workedBy.includes(t.worker)) t.workedBy.push(t.worker);
      break;
    case 'heartbeat': t.lease = { ...t.lease, expires: e.expires }; break;
    case 'note': break;
    case 'reads_open': t.readsOpened = true; break;
    case 'attach': t.files = [...(t.files || []), e.file].slice(-LIMITS.files); break;
    case 'link': t.links = [...t.links, { url: e.url, label: e.label, by: e.by, at: e.at }].slice(-30); break;
    case 'set': {
      const before = t.goal;
      const wasBlind = t.blind === true;
      const prevRef = t.shared_ref;
      const prevRetracted = Array.isArray(t.shared_retracted_notes) ? t.shared_retracted_notes : null;
      Object.assign(t, e.fields);
      if (prevRef) t.shared_ref = prevRef; // immutable once assigned
      if (prevRetracted || Array.isArray(e.fields?.shared_retracted_notes)) {
        t.shared_retracted_notes = [...new Set([...(prevRetracted || []), ...(Array.isArray(e.fields?.shared_retracted_notes) ? e.fields.shared_retracted_notes : [])])];
      }
      if (e.fields && e.fields.shared === true) delete t.sharedEndedAt;
      if (Number.isFinite(e.shared_ended_at)) t.sharedEndedAt = e.shared_ended_at;
      if (e.fields.blind === true && !wasBlind) t.readsOpened = false; // made blind again: a new round of sealed reads
      if ('check' in e.fields) t.checkBy = e.fields.check ? e.by : null;
      if ('reviewer' in e.fields) t.reviewerBy = e.fields.reviewer ? e.by : null;
      if ('goal' in e.fields) {
        t.goalBy = e.fields.goal ? e.by : null;
        if (!e.fields.goal && before) t.goalIssued = Number.isInteger(before.issued) ? before.issued : before.limits.length;
        // whoever takes a goal off does not work the ticket until someone else sets one, as the setter does not while its
        // goal stands (T157). He works no ticket, so his lifting bars nobody; a lift under rules 7 barred nobody, so it
        // still does not. "Someone else" is someone who did not take it off, so a lifter that sets its own goal, which a
        // second seat then lifts, frees nobody
        const off = t.goalLiftedBy || [];
        if (e.fields.goal) { if (off.length && !off.includes(e.by)) delete t.goalLiftedBy; }
        else if (before && e.role !== 'human' && e.v >= 8 && !off.includes(e.by)) t.goalLiftedBy = [...off, e.by];
      }
      break;
    }
    case 'reassign': t.worker = e.to; t.state = 'queued'; t.lease = t.lease ? { ...t.lease, holder: null, expires: null } : null; t.blocked = null; t.hold = null; break;
    case 'request_approval': {
      // one more open ask (T245); a worker asking again lifts a hold that waited for the others to close, as it lifts one that stands
      t.asks = [...asksOf(t), e.approval]; t.approval = t.asks[0];
      if (e.approval.reask) t.heldAfter = undefined;
      t.state = stageOf(t.asks); t.blocked = null; t.hold = null; pause();
      const n = Number(e.approval.id.slice(1));
      if (n >= S.nextApproval) S.nextApproval = n + 1;
      break;
    }
    case 'promote': {
      // the named ask climbs; an event from before several asks names the only one
      const i = Math.max(0, asksOf(t).findIndex((x) => x.id === e.approval));
      t.asks = asksOf(t).map((x, j) => (j === i ? { ...x, recommend: e.recommend, against: e.against, to: e.to, stageAt: e.at, promotedBy: e.by, auto: !!e.auto, ...(e.ready_for ? { ready_for: e.ready_for } : {}) } : x));
      t.approval = t.asks[0]; t.state = stageOf(t.asks);
      break;
    }
    case 'tag_approval': {
      t.asks = asksOf(t).map((x) => (x.id === e.approval ? { ...x, ready_for: e.to } : x));
      t.approval = t.asks[0];
      break;
    }
    case 'defer_approval': {
      t.asks = asksOf(t).map((x) => {
        if (x.id !== e.approval) return x;
        const nextAsk = { ...x };
        if (e.clear) {
          nextAsk.returnedAt = e.at;
          nextAsk.returnedBy = e.by;
          nextAsk.returnedFrom = (x.deferred && (x.deferred.when || x.deferred.label)) || null;
          delete nextAsk.deferred;
        } else {
          delete nextAsk.returnedAt;
          delete nextAsk.returnedBy;
          delete nextAsk.returnedFrom;
          nextAsk.deferred = { ...e.defer, by: e.by, at: e.at };
          if (nextAsk.expires !== null && nextAsk.expires !== undefined) nextAsk.expires = null;
        }
        return nextAsk;
      });
      t.approval = t.asks[0];
      break;
    }
    case 'answer': {
      const a = closeAsk(e.approval);
      t.decisions.push({ approval: e.approval, what: a ? a.what : '', choice: null, answered: true, note: e.note, by: e.by, under: null, at: e.at });
      settle(e.lease);
      break;
    }
    case 'decide_approval': {
      const a = closeAsk(e.approval);
      t.decisions.push({ approval: e.approval, what: a ? a.what : '', choice: e.choice, note: e.note || '', by: e.by, byHuman: e.role === 'human', under: e.under, at: e.at, ...(e.applied ? { applied: e.applied } : {}) });
      if (e.applied && !e.ends) {
        if (Object.hasOwn(e.applied, 'check')) { t.check = e.applied.check; t.checkBy = e.applied.check ? e.by : null; }
        if (Object.hasOwn(e.applied, 'reviewer')) { t.reviewer = e.applied.reviewer; t.reviewerBy = e.applied.reviewer ? e.by : null; }
      }
      if (e.ends) { t.state = 'canceled'; t.lease = null; dropAsks(); } else settle(e.lease);
      break;
    }
    case 'approval_expire':
      closeAsk(e.approval);
      // with other asks open the hold waits for them to close; with none it stands now, as it always did
      if (open()) { t.heldAfter = { kind: 'expired', by: e.by, reason: e.reason }; t.state = stageOf(t.asks); }
      else { t.heldAfter = undefined; t.state = 'blocked'; t.blocked = e.reason; t.hold = { kind: 'expired', by: e.by }; pause(); }
      break;
    case 'withdraw_approval':
      t.withdrawn = [...(t.withdrawn || []), { approval: e.approval, what: e.what, reason: e.reason, by: e.by, at: e.at }].slice(-30);
      closeAsk(e.approval);
      if (e.held && open()) { t.heldAfter = { kind: 'expired', by: e.by, reason: e.blocked }; t.state = stageOf(t.asks); }
      else if (e.held) { t.heldAfter = undefined; t.state = 'blocked'; t.blocked = e.blocked; t.hold = { kind: 'expired', by: e.by }; pause(); }
      else settle(e.lease);
      break;
    case 'block': t.state = 'blocked'; t.blocked = e.reason; t.hold = e.hold; pause(); break;
    case 'unblock': t.state = 'claimed'; t.blocked = null; t.hold = null; t.lease = e.lease; break;
    case 'done': t.state = 'claimed_done'; t.doneNote = { evidence: e.evidence, skipped: e.skipped, by: e.by, at: e.at, ...(e.answers ? { answers: e.answers, spent: e.spent } : {}) }; pause(); break;
    case 'check_result':
      t.lastCheck = { pass: e.pass, by: e.by, evidence: e.evidence, how: e.how, self: !!e.self, at: e.at, ...(e.method ? { method: e.method } : {}) };
      if (e.pass) { t.state = 'checked_done'; t.lease = null; t.closedHow = e.how; t.closedSelf = !!e.self; } else { t.state = 'claimed'; t.lease = e.lease; }
      break;
    case 'overturn': {
      const d = t.decisions.find((x) => x.approval === e.approval);
      if (d) { d.overturned = true; d.overturnNote = e.note; }
      // the work stops until he says go on; open asks go with it, as the one open ask always did
      if (e.stop) { t.state = 'blocked'; t.blocked = e.reason; t.hold = { kind: 'overturn', by: e.by }; dropAsks(); pause(); }
      break;
    }
    case 'reopen':
      t.state = 'queued'; t.lease = null; t.closedHow = null; t.closedSelf = false; t.closedWhy = null; t.blocked = null; t.hold = null; dropAsks();
      t.check = e.check; t.checkBy = e.by; t.reopened += 1; t.leftOpen = undefined;
      if (t.gate === true) { t.gate = false; t.notBefore = null; }
      break;
    case 'gate_close':
      t.state = 'checked_done'; t.lease = null; t.closedHow = 'gate'; t.closedSelf = false;
      break;
    case 'fail': t.state = 'failed'; t.lease = null; t.closedWhy = e.reason; dropAsks(); t.blocked = null; t.hold = null; break;
    case 'cancel': t.state = 'canceled'; t.lease = null; t.closedWhy = e.reason; dropAsks(); t.blocked = null; t.hold = null; break;
    default: throw new Error(`apply: unknown event ${e.kind}`);
  }
}

/* replay(events, opts) -> store */
export function replay(events, opts = {}) {
  const S = newStore(opts);
  for (const e of events) apply(S, e);
  return S;
}

/* submit(store, actor, req, now, ctx) -> decide, then apply what it returns. For tests and small tools. */
export function submit(S, actor, req, now, ctx = {}) {
  const r = decide(S, actor, req, now, ctx);
  if (r.ok) for (const e of r.events) apply(S, e);
  return r;
}
