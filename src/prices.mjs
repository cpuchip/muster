/* prices.mjs: what the API would charge for the tokens a seat used, at the published list prices.
 *
 * Dollars per million tokens: input, 5-minute cache write, 1-hour cache write, cache read, output. Copied from
 * https://platform.claude.com/docs/en/about-claude/pricing (SOURCE) on the day in READ (2026-12-24); a change there
 * is a change here, by hand, with the date. Opus 5.6 ($4/$5/$8/$0.20/$20, fast mode 2x at $8/$40, US-only 1.1x) and
 * Sonnet 5.6 ($2/$2.50/$4/$0.10/$10, US-only 1.1x, no fast mode listed) were read from that page on 2026-12-24.
 * A model this table does not know is never guessed at: its tokens are counted and the page names it as not priced.
 */
export const SOURCE = 'platform.claude.com/docs/en/about-claude/pricing';
export const READ = '2026-12-24';
export const WEB_SEARCH = 0.01; // dollars per search
const T = (input, w5, w1, read, output) => ({ input, w5, w1, read, output });
const LIST = {
  'claude-fable-5-2': T(8, 10, 16, 0.20, 40),
  'claude-mythos-5-2': T(8, 10, 16, 0.20, 40),
  'claude-fable-5-1': T(10, 12.5, 20, 0.25, 50),
  'claude-mythos-5-1': T(10, 12.5, 20, 0.25, 50),
  'claude-fable-5': T(10, 12.5, 20, 1, 50),
  'claude-mythos-5': T(10, 12.5, 20, 1, 50),
  'claude-opus-5-6': T(4, 5, 8, 0.20, 20),
  'claude-opus-5-5': T(4, 5, 8, 0.20, 20),
  'claude-opus-5': T(5, 6.25, 10, 0.50, 25),
  'claude-opus-4-8': T(5, 6.25, 10, 0.50, 25),
  'claude-opus-4-7': T(5, 6.25, 10, 0.50, 25),
  'claude-opus-4-6': T(5, 6.25, 10, 0.50, 25),
  'claude-opus-4-5': T(5, 6.25, 10, 0.50, 25),
  'claude-sonnet-5-6': T(2, 2.5, 4, 0.10, 10),
  'claude-sonnet-5-5': T(2, 2.5, 4, 0.10, 10),
  'claude-sonnet-5': T(2, 2.5, 4, 0.20, 10),
  'claude-sonnet-4-6': T(3, 3.75, 6, 0.30, 15),
  'claude-sonnet-4-5': T(3, 3.75, 6, 0.30, 15),
  'claude-haiku-4-5': T(1, 1.25, 2, 0.10, 5),
  'claude-opus-4-1': T(15, 18.75, 30, 1.50, 75),
  'claude-opus-4': T(15, 18.75, 30, 1.50, 75),
  'claude-sonnet-4': T(3, 3.75, 6, 0.30, 15),
};
export const LONG_PROMPT = 100000; // a prompt longer than this pays the dearer prices on a model in LONG
// Haiku 5.5 is priced by the request's prompt length: over 100,000 tokens, every count of that request is dearer
const LONG = { 'claude-haiku-5-5': [T(0.10, 0.125, 0.20, 0.01, 0.50), T(0.50, 0.625, 1, 0.05, 2.50)] };
// fast mode doubles every count on the models that have it; US-only inference is 1.1 times on 4.6 and later
const FAST = new Set(['claude-fable-5-2', 'claude-mythos-5-2', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8']);
const NO_US = new Set(['claude-opus-4-5', 'claude-sonnet-4-5', 'claude-haiku-4-5', 'claude-opus-4-1', 'claude-opus-4', 'claude-sonnet-4']);

/* models run on flat-plan harnesses (Codex and agy), counted in tokens and never in the Claude dollars */
const PLAN_MODEL = /^(?:gpt-|o[134](?:$|[-.])|codex(?:$|[-.])|chatgpt-|gemini-|gem-|agy(?:$|[-.])|antigravity-|model-placeholder-)/;
export const isPlanModel = (key) => PLAN_MODEL.test(String(key).split('+')[0]);

/* what a plan's tokens would cost at list price: an estimate, never added to the Claude dollars. Google's standard paid
 * tier, copied from GOOGLE_SOURCE on the day in GOOGLE_READ; output includes thinking, as agy's own count does. Google
 * lists no charge for writing its implicit cache and none of these models costs more for a long prompt, so a write, which
 * agy does not log, would count as input. A Claude model run through agy is priced from the list above. */
export const GOOGLE_SOURCE = 'ai.google.dev/gemini-api/docs/pricing';
export const GOOGLE_READ = '2026-12-24';
const G = (input, read, output) => T(input, input, input, read, output);
const GOOGLE = {
  'gemini-4-neon': G(3, 0.15, 15),
  'gemini-4-hydrogen': G(1.5, 0.075, 7.5),
  'gemini-helium': G(1.5, 0.075, 7.5),
};
/* agy adds how hard the model thinks to its name (gemini-4-neon-high, gemini-4-hydrogen-tiered-high) */
export const planName = (key) => String(key).replace(/(?:-tiered)?-(?:minimal|low|medium|high|xhigh|max)$/, '');
export function planDollars(key, v) {
  const name = planName(key);
  const r = Object.hasOwn(GOOGLE, name) ? GOOGLE[name] : rates(name);
  return r ? (v[0] * r.input + v[1] * r.output + v[2] * r.read + v[3] * r.w5 + v[4] * r.w1) / 1e6 : null;
}

/* a model name as the logs give it, to the name the list uses: a date suffix dropped (claude-haiku-4-5-20251001) */
export const listName = (model) => String(model).replace(/-\d{8}$/, '');

/* the rates for one price key (model, and +fast, +us, +long as the request ran), or null when the list has no price */
export function rates(key) {
  const [model, ...flags] = String(key).split('+');
  const m = listName(model);
  const long = flags.includes('long');
  let r = LONG[m] ? LONG[m][long ? 1 : 0] : LIST[m];
  if (!r) return null;
  let x = 1;
  if (flags.includes('fast')) { if (!FAST.has(m)) return null; x *= 2; }
  if (flags.includes('us')) { if (NO_US.has(m)) return null; x *= 1.1; }
  if (flags.some((f) => !['fast', 'us', 'long'].includes(f))) return null;
  return { input: r.input * x, w5: r.w5 * x, w1: r.w1 * x, read: r.read * x, output: r.output * x };
}

/* dollars for counts [input, output, cache read, 5-minute write, 1-hour write, messages, web searches] at a key's
 * rates, or null when it has none */
export function dollars(key, v) {
  const r = rates(key);
  if (!r) return null;
  return (v[0] * r.input + v[1] * r.output + v[2] * r.read + v[3] * r.w5 + v[4] * r.w1) / 1e6 + v[6] * WEB_SEARCH;
}

/* a compaction's estimate: the size it records (the context it summarized), at its price key's input price. The reducer
 * gives each compaction its own key (the model before it, run as that message ran, +long for that one compaction past
 * the long-prompt size where the list prices by length), so sizes summed under one key are each priced right. The log
 * has no usage for the call itself, so this is an estimate, and the page says so. */
export function compactDollars(key, size) {
  const r = rates(key);
  return r ? size * r.input / 1e6 : null;
}
