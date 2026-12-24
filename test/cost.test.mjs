import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeApp } from '../src/app.mjs';
import { makeServer } from '../src/server.mjs';
import * as views from '../src/views.mjs';
import { checkBox, usageView, DAY, MAX_POST } from '../src/usage.mjs';
import { dollars, compactDollars, rates, planDollars } from '../src/prices.mjs';

const PY = process.platform === 'win32' ? 'python' : 'python3';
const REDUCER = fileURLToPath(new URL('../scripts/usage-reduce.py', import.meta.url));
const COLLECTOR = fileURLToPath(new URL('../scripts/usage-collector.mjs', import.meta.url));
const NOW = Date.UTC(2030, 0, 20, 15, 0, 0);
const midnight = (t) => Math.floor(t / DAY) * DAY;
const D = (offset) => new Date(midnight(NOW) - offset * DAY).toISOString().slice(0, 10);
const at = (offsetDays, hour = 10) => new Date(Math.min(midnight(NOW) + hour * 3600000, NOW - 60000) - offsetDays * DAY).toISOString();
const near = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} is not ${b}`);
const lane = (seat) => JSON.stringify({ type: 'attachment', attachment: { type: 'hook_additional_context', hookEvent: 'SessionStart', content: [`SessionStart hook additional context: Your lane: .mind/sessions/${seat}.md (claimed)`] } });

test('prices: the published list, fast, US-only and long prompts, web searches, a dated model name, and nothing guessed', () => {
  // Opus 5.6 and Sonnet 5.6 (platform.claude.com/docs/en/about-claude/pricing, read 2026-12-24)
  near(dollars('claude-opus-5-6', [50000, 15000, 0, 0, 0, 1, 0]), 0.50, 'Opus 5.6 worked example');
  near(dollars('claude-opus-5-6', [10000, 15000, 40000, 0, 0, 1, 0]), 0.348, 'Opus 5.6 worked example with cache');
  near(dollars('claude-opus-5-6', [0, 0, 0, 1e6, 1e6, 1, 0]), 13, 'Opus 5.6 cache writes: $5 5-minute and $8 1-hour');
  near(dollars('claude-opus-5-6+fast', [1e6, 1e6, 0, 0, 0, 1, 0]), 48, 'Opus 5.6 fast mode doubles input ($8) and output ($40)');
  near(dollars('claude-opus-5-6+us', [1e6, 0, 0, 0, 0, 1, 0]), 4.4, 'Opus 5.6 US-only is 1.1 times');
  near(dollars('claude-opus-5-6+fast+us', [1e6, 0, 0, 0, 0, 1, 0]), 8.8, 'Opus 5.6 fast and US-only stack');
  near(dollars('claude-opus-5-6+long', [1e6, 0, 0, 0, 0, 1, 0]), 4, 'no long-prompt tier on Opus 5.6');
  near(dollars('claude-opus-5-6-20261201', [1e6, 1e6, 0, 0, 0, 1, 0]), 24, 'Opus 5.6 dated suffix');
  near(compactDollars('claude-opus-5-6', 500000), 2, 'Opus 5.6 compaction at $4 a million');
  near(compactDollars('claude-opus-5-6+fast', 500000), 4, 'Opus 5.6 fast compaction at $8 a million');
  near(dollars('claude-sonnet-5-6', [1e6, 1e6, 0, 0, 0, 1, 0]), 12, 'Sonnet 5.6 $2 input and $10 output');
  near(dollars('claude-sonnet-5-6', [0, 0, 1e6, 1e6, 1e6, 1, 0]), 6.6, 'Sonnet 5.6 cache: $0.10 read, $2.50 5m write, $4 1h write');
  near(dollars('claude-sonnet-5-6+us', [1e6, 0, 0, 0, 0, 1, 0]), 2.2, 'Sonnet 5.6 US-only is 1.1 times');
  near(dollars('claude-sonnet-5-6-20261201', [1e6, 1e6, 0, 0, 0, 1, 0]), 12, 'Sonnet 5.6 dated suffix');
  near(compactDollars('claude-sonnet-5-6', 500000), 1, 'Sonnet 5.6 compaction at $2 a million');
  assert.equal(dollars('claude-sonnet-5-6+fast', [1, 1, 1, 1, 1, 1, 1]), null, 'no fast mode listed for Sonnet 5.6');
  // the pricing page's own worked example for Opus 5.5: 50,000 in and 15,000 out is $0.50; with 40,000 of the input read from cache, $0.348
  near(dollars('claude-opus-5-5', [50000, 15000, 0, 0, 0, 1, 0]), 0.50, 'worked example');
  near(dollars('claude-opus-5-5', [10000, 15000, 40000, 0, 0, 1, 0]), 0.348, 'worked example with cache');
  near(dollars('claude-opus-5-5', [0, 0, 0, 1e6, 1e6, 1, 0]), 13, 'a million 5-minute writes at $5 and a million 1-hour at $8');
  near(dollars('claude-opus-5-5+fast', [1e6, 1e6, 0, 0, 0, 1, 0]), 48, 'fast doubles input and output');
  near(dollars('claude-opus-5-5+us', [1e6, 0, 0, 0, 0, 1, 0]), 4.4, 'US-only is 1.1 times');
  near(dollars('claude-opus-5-5+fast+us', [1e6, 0, 0, 0, 0, 1, 0]), 8.8, 'and they stack');
  near(dollars('claude-haiku-5-5', [1e6, 0, 0, 0, 0, 1, 0]), 0.10, 'Haiku 5.5 short prompt');
  near(dollars('claude-haiku-5-5+long', [1e6, 0, 0, 0, 0, 1, 0]), 0.50, 'Haiku 5.5 prompt over 100,000');
  near(dollars('claude-opus-5-5+long', [1e6, 0, 0, 0, 0, 1, 0]), 4, 'no long-prompt price on Opus 5.5');
  near(dollars('claude-haiku-4-5-20251001', [1e6, 1e6, 0, 0, 0, 1, 0]), 6, 'a date suffix is the same model');
  near(dollars('claude-opus-5-5', [0, 0, 0, 0, 0, 1, 3]), 0.03, 'web searches at $10 a thousand');
  for (const k of ['claude-new-9', 'other-model', 'claude-sonnet-5-5+fast', 'claude-haiku-4-5+us', 'claude-opus-5-5+weird']) assert.equal(dollars(k, [1, 1, 1, 1, 1, 1, 1]), null, k);
  near(compactDollars('claude-opus-5-5', 500000), 2, 'a compaction of 500,000 tokens at $4 a million');
  near(compactDollars('claude-haiku-5-5+long', 500000), 0.25, 'a Haiku 5.5 compaction the reducer marked long, at the long-prompt price');
  near(compactDollars('claude-haiku-5-5', 120000), 0.012, 'two of 60,000 under one short key: each was short, so the sum is priced short');
  near(compactDollars('claude-opus-5-5+fast', 500000), 4, 'a compaction in a fast session at the fast price');
  assert.equal(compactDollars('claude-new-9', 500000), null);
  assert.equal(compactDollars('other-model', 500000), null);
  near(dollars('claude-opus-4-1-20250805', [1e6, 1e6, 0, 0, 0, 1, 0]), 90, 'Opus 4.1 at $15 and $75');
  assert.equal(dollars('claude-opus-4-1+us', [1, 1, 1, 1, 1, 1, 1]), null, 'no US-only inference before 4.6');
  assert.equal(rates('claude-fable-5-1').read, 0.25);
  // Claude Code's own counter in two real sessions' logs (per-model totals it wrote, 2026-11-27): the same counts at this list give its dollars to the cent
  near(Math.round(100 * dollars('claude-opus-5-5', [874, 403671, 46460967, 1745082, 0, 1, 0])) / 100, 26.09, 'counter 26.0945');
  near(Math.round(100 * dollars('claude-opus-5-5', [23740, 293567, 79465055, 3078, 1223418, 1, 0])) / 100, 31.66, 'counter 31.662');
});

/* a box's logs for the price counts: models, the cache split, fast, US-only, long prompts, web searches, turns and compactions */
const usage = (over = {}) => ({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...over });
const msg = (id, ts, model, u) => JSON.stringify({ type: 'assistant', requestId: 'r' + id, timestamp: ts, message: { id, model, usage: u, content: [{ type: 'text', text: 'SECRET-WORDS' }] } });
const sys = (uuid, ts, subtype, extra = {}) => JSON.stringify({ type: 'system', subtype, uuid, timestamp: ts, isMeta: true, ...extra });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cost-logs-'));
  const proj = join(root, 'C--work');
  for (const d of ['sessP/subagents', 'sessC/subagents']) mkdirSync(join(proj, d), { recursive: true });
  const put = (rel, lines) => { writeFileSync(join(proj, rel), lines.join('\n') + '\n'); utimesSync(join(proj, rel), (NOW - 60000) / 1000, (NOW - 60000) / 1000); };
  const p1 = msg('p1', at(1), 'claude-opus-5-5', usage({ input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 300,
    cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 }, server_tool_use: { web_search_requests: 2 }, speed: 'standard', inference_geo: 'global' }));
  put('sessP.jsonl', [lane('pat'), p1, p1,
    msg('p2', at(1), 'claude-opus-5-5', usage({ output_tokens: 50, speed: 'fast' })),
    msg('p3', at(1), 'claude-opus-5-5', usage({ output_tokens: 20, inference_geo: 'us' })),
    msg('p4', at(1), 'claude-opus-5-5', usage({ input_tokens: 90000, cache_read_input_tokens: 20000, output_tokens: 1 })),
    // Haiku 5.5 is priced by prompt length: exactly 100,000 is the short price, one more is the long one
    msg('h1', at(1), 'claude-haiku-5-5', usage({ input_tokens: 100000, output_tokens: 1 })),
    msg('h2', at(1), 'claude-haiku-5-5', usage({ input_tokens: 100001, output_tokens: 1 })),
    // a split that does not add up, and two copies of one message logged differently: the price counts still agree with the message
    msg('w1', at(1), 'claude-sonnet-5-5', usage({ output_tokens: 1, cache_creation_input_tokens: 300, cache_creation: { ephemeral_1h_input_tokens: 0 } })),
    msg('w2', at(0, 9), 'claude-sonnet-5-5', usage({ output_tokens: 1, cache_creation_input_tokens: 300 })),
    msg('w2', at(0, 9), 'claude-sonnet-5-5', usage({ output_tokens: 1, cache_creation_input_tokens: 300, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 300 } })),
    msg('p5', at(1), '<synthetic>', usage({})),
    msg('p7', at(0, 9), 'Evil Model; drop', usage({ output_tokens: 3 })),
    msg('p6', at(0, 9), 'claude-opus-5-5[1m]', usage({ output_tokens: 7, cache_creation_input_tokens: 40 })),
    sys('t1', at(1), 'turn_duration', { durationMs: 1 }), sys('t2', at(0, 9), 'turn_duration'), sys('t1', at(1), 'turn_duration'),
    sys('t0', at(20), 'turn_duration'),
    JSON.stringify({ type: 'user', timestamp: at(1), uuid: 'u1', message: { role: 'user', content: 'pasted: {"type":"system","subtype":"turn_duration","uuid":"t9"} and "compact_boundary"' } }),
    // the same words as structure inside a message, unescaped on the line: still a message, never the harness's own entry
    JSON.stringify({ type: 'user', timestamp: at(1), uuid: 'u2', message: { role: 'user', content: [{ type: 'system', subtype: 'turn_duration', uuid: 't8', timestamp: at(1) }, { type: 'system', subtype: 'compact_boundary', uuid: 'c8', timestamp: at(1), compactMetadata: { preTokens: 7 } }] } }),
    // an entry of another kind that carries the subtype at its top: only the harness's system entry counts
    JSON.stringify({ type: 'user', subtype: 'turn_duration', uuid: 't7', timestamp: at(1), message: { role: 'user', content: 'x' } }),
    JSON.stringify({ type: 'attachment', subtype: 'compact_boundary', uuid: 'c7', timestamp: at(1), compactMetadata: { preTokens: 9 } }),
    // the model just before a compaction is the one compacted, though most of the log is another
    msg('pf', at(1), 'claude-fable-5-2', usage({ output_tokens: 2 })),
    sys('c1', at(1), 'compact_boundary', { compactMetadata: { trigger: 'auto', preTokens: 500000 } }),
    sys('c2', at(0, 9), 'compact_boundary', { compactMetadata: { preTokens: 'lots' } })]);
  put('sessP/subagents/agent-1.jsonl', [msg('s1', at(1), 'claude-haiku-4-5-20251001', usage({ output_tokens: 5 })), sys('t5', at(1), 'turn_duration')]);
  // church: never read, so none of its turns, compactions or models count
  put('sessC.jsonl', [lane('church'), msg('c1m', at(1), 'claude-opus-5-5', usage({ output_tokens: 999 })), sys('tc', at(1), 'turn_duration'), sys('cc', at(1), 'compact_boundary', { compactMetadata: { preTokens: 9 } })]);
  // ten models in one day: eight keys go to the board, the smallest together as other-model
  put('sessM.jsonl', [lane('many'), ...Array.from({ length: 10 }, (_, i) => msg('mm' + i, at(1), `model-${i}`, usage({ output_tokens: 100 + i })))]);
  // a compaction before any message in its log: no model to give it
  put('sessN.jsonl', [lane('nell'), sys('cn', at(1), 'compact_boundary', { compactMetadata: { preTokens: 1000 } }), msg('n1', at(1), 'claude-opus-5-5', usage({ output_tokens: 1 }))]);
  // Haiku 5.5 compactions each priced by their own size; a compaction in a fast session runs fast; a turn just after
  // midnight on a day with no message of its own
  put('sessH.jsonl', [lane('hal'), msg('hh1', at(1), 'claude-haiku-5-5', usage({ output_tokens: 1 })),
    sys('ch1', at(1), 'compact_boundary', { compactMetadata: { preTokens: 60000 } }), sys('ch2', at(1), 'compact_boundary', { compactMetadata: { preTokens: 60000 } }),
    sys('ch3', at(1), 'compact_boundary', { compactMetadata: { preTokens: 150000 } }),
    msg('hf1', at(1), 'claude-opus-5-5', usage({ output_tokens: 1, speed: 'fast' })), sys('cf1', at(1), 'compact_boundary', { compactMetadata: { preTokens: 1000 } }),
    sys('th1', new Date(midnight(NOW) + 20000).toISOString(), 'turn_duration')]);
  // a seat whose only entry in the window is a turn: nothing to stand beside, counted as unplaced
  put('sessU.jsonl', [lane('ula'), sys('tu1', at(1), 'turn_duration')]);
  // five compacted models in one day: four go to the board, the smallest together as other-model
  put('sessV.jsonl', [lane('vic'), ...['claude-opus-5-5', 'claude-opus-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-sonnet-5'].flatMap((m, i) =>
    [msg('v' + i, at(1), m, usage({ output_tokens: 1 })), sys('cv' + i, at(1), 'compact_boundary', { compactMetadata: { preTokens: 1000 * (i + 1) } })])]);
  return root;
}
const reduce = (root) => JSON.parse(execFileSync(PY, ['-I', REDUCER, '--box', 'test', '--root', root, '--now', String(NOW / 1000)], { encoding: 'utf8' }));

test('the reducer\'s price counts: per model and how it ran, each message once, turns and compactions from the harness\'s own entries only, church never', () => {
  const root = fixture();
  const raw = execFileSync(PY, ['-I', REDUCER, '--box', 'test', '--root', root, '--now', String(NOW / 1000)], { encoding: 'utf8' });
  assert.doesNotMatch(raw, /SECRET|pasted|Evil|drop/);
  const r = JSON.parse(raw);
  assert.equal(r.v, 2);
  assert.deepEqual(r.priced.pat[D(1)], {
    'claude-opus-5-5': [90010, 101, 21000, 100, 200, 2, 2],
    'claude-opus-5-5+fast': [0, 50, 0, 0, 0, 1, 0],
    'claude-opus-5-5+us': [0, 20, 0, 0, 0, 1, 0],
    'claude-haiku-5-5': [100000, 1, 0, 0, 0, 1, 0],
    'claude-haiku-5-5+long': [100001, 1, 0, 0, 0, 1, 0],
    'claude-sonnet-5-5': [0, 1, 0, 300, 0, 1, 0],
    'claude-fable-5-2': [0, 2, 0, 0, 0, 1, 0],
    'claude-haiku-4-5-20251001': [0, 5, 0, 0, 0, 1, 0],
  }, 'p1 once with its split and searches, p4 beside it (only Haiku 5.5 is priced by prompt length); p2 fast, p3 US-only; h1 at exactly 100,000 short, h2 long; w1\'s writes all five-minute, adding up; the subagent\'s message with its session; the stand-in reply not at all');
  assert.deepEqual(r.priced.pat[D(0)], { 'claude-opus-5-5': [0, 7, 0, 40, 0, 1, 0], 'other-model': [0, 3, 0, 0, 0, 1, 0], 'claude-sonnet-5-5': [0, 1, 0, 0, 300, 1, 0] },
    'a [1m] suffix is the same model; no split logged is five minutes; a name not shaped like a model is other-model; w2\'s two copies, one with no split and one all one-hour, still add up');
  assert.deepEqual(r.labels.pat[D(1)], [290011, 181, 21000, 600, 9], 'the day\'s counts are the same messages');
  assert.deepEqual(r.turns.pat, { [D(1)]: 1, [D(0)]: 1 }, 't1 once though logged twice, t2; not the old one, not the subagent\'s, not the pasted words or structure');
  assert.deepEqual(r.compacts.pat, { [D(1)]: { 'claude-fable-5-2': [1, 500000] }, [D(0)]: { 'claude-fable-5-2': [1, 0] } }, 'each with its recorded size and the model just before it; a size that is not a number is 0; never the structure inside a message');
  assert.deepEqual(r.compacts.nell, { [D(1)]: { 'other-model': [1, 1000] } }, 'a compaction before any message has no model');
  assert.deepEqual(r.compacts.hal, { [D(1)]: { 'claude-haiku-5-5': [2, 120000], 'claude-haiku-5-5+long': [1, 150000], 'claude-opus-5-5+fast': [1, 1000] } },
    'each Haiku compaction keyed by its own size, so two short ones stay short together; the one after a fast message is fast');
  assert.deepEqual(r.turns.hal, { [D(0)]: 1 }, 'a turn just after midnight counts on its own day, though hal sent nothing that day');
  assert.equal(r.labels.ula, undefined);
  assert.equal(r.unplaced, 1, 'ula\'s turn has no message of its seat to stand beside');
  assert.deepEqual(r.compacts.vic[D(1)], { 'claude-sonnet-5': [1, 5000], 'claude-sonnet-5-5': [1, 4000], 'claude-fable-5-2': [1, 3000], 'other-model': [2, 3000] },
    'five compacted models: four keys go to the board, the three largest and the other two together as other-model');
  for (const t of ['priced', 'turns', 'compacts', 'labels']) assert.equal(r[t].church, undefined, t);
  assert.deepEqual(Object.keys(r.priced.many[D(1)]).sort(), ['model-3', 'model-4', 'model-5', 'model-6', 'model-7', 'model-8', 'model-9', 'other-model']);
  assert.deepEqual(r.priced.many[D(1)]['other-model'], [0, 303, 0, 0, 0, 3, 0], 'models 0, 1 and 2 together');
  const c = checkBox({ ...r, at: NOW }, NOW);
  assert.equal(c.ok, true, c.message);
});

const v2 = (over = {}) => ({ v: 2, box: 'boxa', at: NOW, since: Date.UTC(2030, 0, 20) - 14 * DAY, files: 1, bytes: 1, repeated: 0, unreadable: 0, seconds: 1,
  skipped: {}, sessions: { ann: 1 }, labels: { ann: { [D(1)]: [1e6, 1e6, 0, 0, 2] } },
  priced: { ann: { [D(1)]: { 'claude-opus-5-5': [1e6, 0, 0, 0, 0, 1, 0], 'claude-sonnet-5-5': [0, 1e6, 0, 0, 0, 1, 0] } } }, turns: { ann: { [D(1)]: 4 } }, compacts: {}, ...over });

test('a box in the second shape is checked whole: its price keys add up to its counts, and every table stands beside a day of counts', () => {
  const ok = checkBox({ ...v2(), teams: [{ team: 'abacus', lead: 'ann', members: ['ann', 'bob'] }] }, NOW);
  assert.equal(ok.ok, true, ok.message);
  assert.deepEqual(ok.box.teams, [{ team: 'abacus', lead: 'ann', members: ['ann', 'bob'] }]);
  const bad = (over, says) => { const r = checkBox(v2(over), NOW); assert.equal(r.ok, false, JSON.stringify(over)); assert.match(r.message, says); };
  bad({ v: 3 }, /v: 1 or v: 2/);
  bad({ priced: undefined }, /priced is by seat, then day/);
  bad({ priced: { ann: { [D(1)]: { 'claude-opus-5-5': [1e6, 1e6, 0, 0, 0, 1, 0] } } } }, /do not add up/);
  bad({ priced: { ann: { [D(1)]: { 'Claude Opus': [1e6, 1e6, 0, 0, 0, 2, 0] } } } }, /a price key is a model name/);
  bad({ priced: { ann: { [D(1)]: { 'claude-opus-5-5+cheap': [1e6, 1e6, 0, 0, 0, 2, 0] } } } }, /a price key is a model name/);
  bad({ priced: { ann: { [D(1)]: { 'claude-opus-5-5': [1e6, 1e6, 0, 0, 0, 2] } } } }, /web searches/);
  bad({ priced: { ann: { [D(1)]: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`m${i}`, [0, 0, 0, 0, 0, 1, 0]])) } } }, /1 to 8 price keys/);
  bad({ priced: { ann: {} } }, /has counts and no price keys/);
  bad({ priced: { ann: { [D(1)]: { 'claude-opus-5-5': [1e6, 1e6, 0, 0, 0, 2, 0] } }, bob: { [D(1)]: { m: [0, 0, 0, 0, 0, 1, 0] } } } }, /bob is not a seat in labels/);
  bad({ turns: { ann: { [D(20)]: 1 } } }, /has no counts in labels/);
  assert.equal(checkBox(v2({ turns: { ann: { [D(2)]: 1 } } }), NOW).ok, true, 'a turn may end on a day with no message of its own');
  bad({ priced: { ann: { [D(1)]: { 'claude-opus-5-5+us+us': [1e6, 0, 0, 0, 0, 1, 0], 'claude-sonnet-5-5': [0, 1e6, 0, 0, 0, 1, 0] } } } }, /a price key is a model name/);
  bad({ priced: { ann: { [D(1)]: { 'claude-opus-5-5+long+fast': [1e6, 0, 0, 0, 0, 1, 0], 'claude-sonnet-5-5': [0, 1e6, 0, 0, 0, 1, 0] } } } }, /a price key is a model name/);
  bad({ priced: { ann: { [D(1)]: { 'claude-opus-5-5': [1e6, 0, 0, 0, 0, 1, 101], 'claude-sonnet-5-5': [0, 1e6, 0, 0, 0, 1, 0] } } } }, /at most 100 searches a message/);
  bad({ unplaced: -1 }, /unplaced is a count/);
  bad({ turns: { ann: { [D(1)]: 0 } } }, /a count of turns/);
  bad({ compacts: { ann: { [D(1)]: { 'claude-opus-5-5': [0, 5] } } } }, /compactions, the size/);
  bad({ teams: [{ team: 'a b', lead: 'ann', members: [] }] }, /teams is up to 50/);
  bad({ teams: [{ team: 'abacus', lead: 'ann', members: ['<x>'] }] }, /teams is up to 50/);
  const never = checkBox({ ...v2(), teams: [{ team: 'abacus', lead: 'ann', members: ['church'] }] }, NOW, ['church']);
  assert.match(never.message, /church is never counted on this board/, 'a never-counted name does not travel in a team either');
});

test('the cost view: dollars per seat, per day and per turn, compactions apart, models without a price named, an old box named, and projects by their seats', () => {
  const a = checkBox(v2({ labels: { ann: { [D(1)]: [1e6, 1e6, 0, 0, 2], [D(9)]: [0, 1e6, 0, 0, 1] }, bob: { [D(1)]: [0, 1e6, 0, 0, 1] }, 'worker-run': { [D(0)]: [0, 1e6, 0, 0, 1] } },
    priced: { ann: { [D(1)]: { 'claude-opus-5-5': [1e6, 0, 0, 0, 0, 1, 0], 'claude-sonnet-5-5': [0, 1e6, 0, 0, 0, 1, 0] }, [D(9)]: { 'claude-new-9': [0, 1e6, 0, 0, 0, 1, 0] } },
      bob: { [D(1)]: { 'claude-opus-5-5': [0, 1e6, 0, 0, 0, 1, 0] } }, 'worker-run': { [D(0)]: { 'claude-haiku-4-5': [0, 1e6, 0, 0, 0, 1, 0] } } },
    turns: { ann: { [D(1)]: 4 }, bob: { [D(1)]: 2 } }, compacts: { ann: { [D(1)]: { 'claude-opus-5-5': [2, 250000] } } },
    teams: [{ team: 'abacus', lead: 'ann', members: ['ann'] }] }), NOW).box;
  const old = checkBox({ ...v2({ box: 'boxb', labels: { cat: { [D(1)]: [0, 5, 0, 0, 1] } } }), v: 1 }, NOW).box;
  assert.ok(a && old);
  const projectOf = (name, teams) => (teams.some((t) => t.members.includes(name)) ? { name: 'Abacus', how: 'team' } : name === 'bob' ? { name: 'Starhold', how: 'tickets' } : null);
  const v = usageView([a, old], ['ann', 'bob', 'cat'], NOW, undefined, projectOf);
  const ann = v.seats.find((r) => r.name === 'ann');
  const i1 = v.dates.indexOf(D(1));
  near(ann.cost.split[i1][0], 14, 'ann on D1: $4 of Opus input and $10 of Sonnet output');
  near(ann.cost.split[i1][1], 1, 'two compactions of 250,000 tokens recorded, at $4 a million');
  near(ann.cost.total, 15, 'the new model on D9 is not priced');
  assert.deepEqual(ann.unpriced, { 'claude-new-9': 1 });
  assert.deepEqual(v.unpriced, { 'claude-new-9': 1 });
  near(ann.cost.perTurn, 15 / 4, 'per turn');
  near(v.seats.find((r) => r.name === 'bob').cost.total, 20);
  const cat = v.seats.find((r) => r.name === 'cat');
  assert.deepEqual([cat.cost.total, cat.cost.perTurn, cat.oldShape], [0, null, ['boxb']], 'an old box\'s tokens count, its dollars do not');
  assert.deepEqual(v.oldShape, ['boxb']);
  // the house: every name, seats and others, every day
  v.dates.forEach((d, i) => near(v.house.cost.days[i], [...v.seats, ...v.others].reduce((s, r) => s + r.cost.days[i], 0), d));
  near(v.house.cost.total, 15 + 20 + 5, 'ann, bob and the worker run\'s $5 of Haiku 4.5 output');
  assert.equal(v.house.cost.nTurns, 6);
  // projects: ann by her team, bob by his tickets, cat in none
  assert.deepEqual(v.projects.map((p) => [p.name, p.seats, p.how]), [['Starhold', ['bob'], { bob: 'tickets' }], ['Abacus', ['ann'], { ann: 'team' }]]);
  near(v.projects.find((p) => p.name === 'Abacus').cost.compactions, 1, 'a project keeps its compactions apart');
  assert.deepEqual(v.noProject, ['cat']);
});

const H = { name: 'boss', role: 'human' };
test('through the board: a seat\'s project is its team\'s, else where it holds most tickets, and the page shows the dollars with what they are and are not', () => {
  const app = makeApp({ publicUrl: 'http://board.example:8150' }, { now: () => NOW + 60000, fetch: async () => { throw new Error('no'); }, log: () => {} });
  const tok = (n, r) => app.store.tokens.verify(app.store.tokens.mint(n, r, NOW));
  const lead = tok('lead', 'foreman');
  const c = tok('counter', 'collector');
  for (const n of ['ann', 'bob', 'dee', 'eve']) tok(n, 'seat');
  for (const [name, l] of [['Abacus', 'ann'], ['Starhold', 'dee'], ['Docs', 'dee'], ['Zeta', 'eve']]) assert.equal(app.act(lead, { kind: 'project_set', name, lead: l }).ok, true, name);
  const open = (project, worker) => { const r = app.api(lead, 'POST', '/api/tickets', { title: 't ' + project, why: 'w', project, worker, check: { kind: 'human' } }); assert.equal(r.status, 200, JSON.stringify(r.body)); };
  open('Starhold', 'bob'); open('Starhold', 'bob'); open('Abacus', 'bob'); open('Docs', 'dee'); open('Starhold', 'dee'); open('Docs', 'eve'); open('Zeta', 'eve');
  const box = v2({ labels: { ann: { [D(1)]: [1e6, 1e6, 0, 0, 2] }, bob: { [D(1)]: [0, 1e6, 0, 0, 1] }, dee: { [D(1)]: [0, 1e6, 0, 0, 1] }, eve: { [D(1)]: [0, 1, 0, 0, 1] }, quill: { [D(9)]: [0, 1, 0, 0, 1] } },
    priced: { ann: { [D(1)]: { 'claude-opus-5-5': [1e6, 0, 0, 0, 0, 1, 0], 'claude-sonnet-5-5': [0, 1e6, 0, 0, 0, 1, 0] } }, bob: { [D(1)]: { 'claude-opus-5-5': [0, 1e6, 0, 0, 0, 1, 0] } }, dee: { [D(1)]: { 'claude-opus-5-5': [0, 1e6, 0, 0, 0, 1, 0] } }, eve: { [D(1)]: { 'claude-new-9': [0, 1, 0, 0, 0, 1, 0] } }, quill: { [D(9)]: { 'claude-new-9': [0, 1, 0, 0, 0, 1, 0] } } },
    turns: { ann: { [D(1)]: 4 } }, compacts: { ann: { [D(1)]: { 'claude-opus-5-5': [1, 100000] } } }, teams: [{ team: 'abacus', lead: 'zed', members: ['ann', 'bob', 'quill'] }] });
  const r = app.api(c, 'POST', '/api/usage', { boxes: [box] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const v = app.usageOf();
  assert.deepEqual(v.projects.map((p) => [p.name, p.seats]).sort(), [['Abacus', ['ann', 'bob', 'quill']], ['Docs', ['dee']], ['Zeta', ['eve']]],
    'bob by his team though most of his tickets are Starhold\'s; quill by the team though the board does not know it as a seat; dee leads Docs and Starhold, one ticket each, so the tie goes by name; eve has one in Docs and one in Zeta, which she leads');
  assert.equal(v.others.some((r) => r.name === 'quill'), true, 'quill stays among the other names on the tokens list');
  const page = views.usage(v, H);
  assert.match(page, /<h2>Cost at API prices<\/h2>/);
  assert.match(page, /\$54\.40 \(not all priced\) in the 7 whole days to 01-19\. 01-20 so far: \$0\.00\. Over the 15 days, \$3\.60 a turn across 4 turns, counting only the names whose logs mark their turns \(not bob, dee\)\./,
    '$14.40 ann (with a $0.40 compaction) over her 4 turns; bob\'s and dee\'s $20 each have no turns to spread over; eve\'s claude-new-9 marks the week not all priced');
  assert.match(page, /platform\.claude\.com\/docs\/en\/about-claude\/pricing, read 2026-12-24/);
  assert.match(page, /Compactions, \$0\.40 of the 15 days, are an estimate/);
  assert.match(page, /<b>Abacus<\/b> <span class="muted">ann, bob, quill<\/span>/);
  assert.match(page, /<b>Docs<\/b> <span class="muted">dee\*<\/span>/);
  assert.match(page, /Not priced: claude-new-9 \(2 messages\)\. The list has no price for these, so they are left out of the dollars; their tokens are counted below\./);
  assert.doesNotMatch(page, /without what a price needs|Compactions not estimated/);
  // a compaction with no model to price it at is named, never dropped in silence
  const box2 = { ...box, at: NOW + 1000, compacts: { ann: { [D(1)]: { 'claude-opus-5-5': [1, 100000], 'other-model': [2, 5000] } } } };
  assert.equal(app.api(c, 'POST', '/api/usage', { boxes: [box2] }).status, 200);
  assert.match(views.usage(app.usageOf(), H), /Compactions not estimated, with no model the list prices to estimate them at: other-model, a compaction with no message before it in its log, or past four models on a seat&#39;s day \(2 compactions\)\./);
  // the route stays a collector's only
  assert.equal(app.api(lead, 'POST', '/api/usage', { boxes: [box] }).status, 403);
});

test('a box at every limit the board checks still fits the size the board takes on this route', () => {
  const since = Date.UTC(2030, 0, 20) - 15 * DAY;
  const days = Array.from({ length: 16 }, (_, i) => new Date(since + i * DAY).toISOString().slice(0, 10));
  const name = (s, n) => (s + 'x'.repeat(64)).slice(0, n);
  // the largest counts the board takes: each day's counts at 1e13, split over eight keys of 13-digit numbers
  const labels = {}, priced = {}, turns = {}, compacts = {};
  for (let s = 0; s < 150; s += 1) {
    const L = name(`seat${s}-`, 64);
    labels[L] = {}; priced[L] = {}; turns[L] = {}; compacts[L] = {};
    for (const d of days) {
      labels[L][d] = [1e13, 1e13, 1e13, 1e13, 8];
      priced[L][d] = Object.fromEntries(Array.from({ length: 8 }, (_, k) => [name(`m${k}-`, 64) + '+fast+us+long', [1.25e12, 1.25e12, 1.25e12, 6.25e11, 6.25e11, 1, 100]]));
      turns[L][d] = 9999999;
      compacts[L][d] = Object.fromEntries(Array.from({ length: 4 }, (_, k) => [name(`c${k}-`, 64) + '+fast+us+long', [999999, 1e13]]));
    }
  }
  const teams = Array.from({ length: 50 }, (_, t) => ({ team: name(`team${t}-`, 40), lead: name('lead-', 64), members: Array.from({ length: 100 }, (_, m) => name(`member${m}-`, 64)) }));
  const box = { v: 2, box: name('box', 40), at: NOW, since, files: 1e15, bytes: 1e15, repeated: 1e15, unreadable: 1e15, unreadableFiles: 1e15, orphans: 1e15, unplaced: 1e15, seconds: 99999,
    named: { lanes: 1e9, entry: 1e9, sends: 1e9, unnamed: 1e9 }, skipped: {}, sessions: Object.fromEntries(Object.keys(labels).map((L) => [L, 1e9])), labels, priced, turns, compacts, teams };
  const c = checkBox(box, NOW);
  assert.equal(c.ok, true, c.message);
  const bytes = Buffer.byteLength(JSON.stringify({ boxes: [box] }));
  assert.ok(bytes < MAX_POST, `${bytes} bytes against ${MAX_POST}`);
});

test('http: a collector may post a box past the usual body size on the token counts route; anyone else gets the usual limit', async () => {
  const s = makeServer({ publicUrl: 'http://board.example' }, { log: () => {} });
  const a = await s.listen(0, '127.0.0.1');
  try {
    const counter = s.app.store.tokens.mint('counter', 'collector');
    const ann = s.app.store.tokens.mint('ann', 'seat');
    const box = { ...v2({ at: Date.now(), since: midnight(Date.now()) - 14 * DAY, labels: { ann: { [new Date().toISOString().slice(0, 10)]: [1, 1, 0, 0, 1] } },
      priced: { ann: { [new Date().toISOString().slice(0, 10)]: { 'claude-opus-5-5': [1, 1, 0, 0, 0, 1, 0] } } }, turns: {}, compacts: {} }), pad: 'x'.repeat(400 * 1024) };
    const post = (t) => fetch(`http://127.0.0.1:${a.port}/api/usage`, { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify({ boxes: [box] }) });
    const r = await post(counter);
    assert.equal(r.status, 200, JSON.stringify(await r.json()));
    assert.equal((await post(ann)).status, 413);
    // up to the route's own limit and no further, for the collector too
    box.pad = 'x'.repeat(MAX_POST - 64 * 1024);
    assert.equal((await post(counter)).status, 200, 'just under the limit');
    box.pad = 'x'.repeat(MAX_POST + 1024);
    assert.equal((await post(counter)).status, 413, 'just over it');
  } finally { await s.close(); }
});

test('the collector sends the house\'s teams with its own box, from their lines only', () => {
  const root = fixture();
  const teams = join(mkdtempSync(join(tmpdir(), 'cost-teams-')), 'teams.md');
  writeFileSync(teams, '# Teams\n\nKept by someone, with words that never leave.\n- abacus (lead abacus): abacus, soroban, <bad>, church, casim\n- not a team line\n- quiet (lead church): church\n');
  const out = join(mkdtempSync(join(tmpdir(), 'cost-out-')), 'post.json');
  const env = { ...process.env, USAGE_LOCAL: 'testbox', USAGE_PYTHON: PY, USAGE_ROOT: root, USAGE_REMOTES: '', USAGE_SKIP: 'church', USAGE_TEAMS: teams };
  execFileSync(process.execPath, [COLLECTOR, '--out', out], { env, encoding: 'utf8' });
  const text = readFileSync(out, 'utf8');
  assert.doesNotMatch(text, /Kept by|never leave|not a team/);
  assert.deepEqual(JSON.parse(text)[0].boxes[0].teams, [{ team: 'abacus', lead: 'abacus', members: ['abacus', 'soroban', 'casim'] }, { team: 'quiet', lead: null, members: [] }],
    'a skipped seat travels in no team, as a member or as a lead');
  let code = 0;
  try { execFileSync(process.execPath, [COLLECTOR, '--dry-run'], { env: { ...env, USAGE_TEAMS: join(root, 'nope.md') }, stdio: 'pipe' }); } catch (e) { code = e.status; }
  assert.equal(code, 2, 'a teams file that is not there is refused');
});

test('a codex or agy seat: its turns are shown and its models named as plan, not priced instead of $0, without diluting cost per turn or flagging days', () => {
  const box = checkBox(v2({
    sessions: { ann: 1, 'codex-a': 1, 'agy-a': 1, 'agy-b': 1, 'plan-c': 1 },
    labels: {
      ann: { [D(1)]: [1e6, 1e6, 0, 0, 2] },
      'codex-a': { [D(1)]: [5000, 300, 90000, 0, 7] },
      'agy-a': { [D(1)]: [600, 70, 4000, 0, 3] },
      'agy-b': { [D(1)]: [500, 50, 1000, 0, 2] },
      'plan-c': { [D(1)]: [800, 90, 2000, 0, 2] },
    },
    priced: {
      ann: { [D(1)]: { 'claude-opus-5-6': [1e6, 0, 0, 0, 0, 1, 0], 'claude-sonnet-5-6': [0, 1e6, 0, 0, 0, 1, 0] } },
      'codex-a': { [D(1)]: { 'gpt-x': [5000, 300, 90000, 0, 0, 7, 0] } },
      'agy-a': { [D(1)]: { 'gem-y': [600, 70, 4000, 0, 0, 3, 0] } },
      'agy-b': { [D(1)]: { 'claude-opus-5-5-medium': [500, 50, 1000, 0, 0, 2, 0] } },
      'plan-c': { [D(1)]: { 'gpt-5.4': [800, 90, 2000, 0, 0, 2, 0] } },
    },
    turns: { ann: { [D(1)]: 4 }, 'codex-a': { [D(1)]: 6 }, 'agy-a': { [D(1)]: 2 }, 'agy-b': { [D(1)]: 1 }, 'plan-c': { [D(1)]: 1 } },
    teams: [{ team: 'planproj', lead: 'agy-a', members: ['agy-a', 'codex-a'] }],
  }), NOW);
  assert.equal(box.ok, true, box.message);
  const projectOf = (name, teams) => (teams.some((t) => t.members.includes(name)) ? { name: 'PlanProj', how: 'team' } : null);
  const v = usageView([box.box], ['ann', 'codex-a', 'agy-a', 'agy-b', 'plan-c'], NOW, undefined, projectOf);
  const ann = v.seats.find((r) => r.name === 'ann'), cx = v.seats.find((r) => r.name === 'codex-a'), ag = v.seats.find((r) => r.name === 'agy-a'), agb = v.seats.find((r) => r.name === 'agy-b'), pc = v.seats.find((r) => r.name === 'plan-c');
  near(ann.cost.total, 14, 'Opus 5.6 $4 input + Sonnet 5.6 $10 output');
  assert.equal(cx.cost.total, 0);
  assert.equal(cx.plan, true);
  assert.equal(ag.plan, true);
  assert.equal(agb.plan, true, 'an agy seat running a harness-named Claude model stays on its plan');
  assert.equal(pc.plan, true, 'a Codex seat with a non-codex name is still recognized by its gpt-* model');
  assert.deepEqual(v.unpriced, {}, 'flat-plan Codex and agy models do not trigger the missing-price warning');
  assert.equal(v.house.cost.unpricedTotal, 0, 'flat-plan models do not flag days as not all priced');
  assert.equal(v.house.cost.nTurns, 4, 'the turns the cost per turn is over are the priced seat\'s');
  near(v.house.cost.perTurn, ann.cost.total / 4, 'cost per turn');
  const page = views.usage(v, null);
  assert.doesNotMatch(page, /not all priced/);
  assert.doesNotMatch(page, /Not priced:/);
  assert.match(page, /codex-a<\/b> <span class="small muted">boxa · 7 messages · 6 turns · gpt-x, plan, not priced/);
  assert.match(page, /agy-a<\/b> <span class="small muted">boxa · 3 messages · 2 turns · gem-y, plan, not priced/);
  assert.match(page, /agy-b<\/b> <span class="small muted">boxa · 2 messages · 1 turn · claude-opus-5-5-medium, plan, under \$0\.01 at list price</);
  assert.match(page, /plan-c<\/b> <span class="small muted">boxa · 2 messages · 1 turn · gpt-5\.4, plan, not priced/);
  assert.match(page, /ann<\/b> <span class="small muted">boxa · 2 messages · 4 turns</);
  const seatsTable = (page.split('<h3>Seats</h3>')[1] || '').split('</section>')[0];
  assert.ok(seatsTable.includes('ann'), 'the cost table has the priced seat');
  for (const s of ['codex-a', 'agy-a', 'agy-b', 'plan-c']) {
    const row = seatsTable.match(new RegExp(`<tr[^>]*><td[^>]*><b>${s}<\\/b>.*?<\\/tr>`))?.[0] || '';
    assert.match(row, s === 'agy-b' ? /plan, estimated below/ : /plan, not priced/, `${s} says it is on a plan in the Seats cost table`);
    assert.doesNotMatch(row, /\$0/, `${s} never reads as $0`);
  }
  const projTable = (page.split('<h3>Projects</h3>')[1] || '').split('<h3>Seats</h3>')[0];
  const planProjRow = projTable.match(/<tr[^>]*><td[^>]*><b>PlanProj<\/b>.*?<\/tr>/)?.[0] || '';
  assert.match(planProjRow, /plan, not priced/, 'a project with only flat-plan seats says plan, not priced');
  assert.doesNotMatch(planProjRow, /\$0/, 'a flat-plan project never reads as $0');
});

test('plan estimate: agy models at list price, apart from the Claude dollars, and a model with no price named and not guessed', () => {
  // ai.google.dev/gemini-api/docs/pricing, standard paid tier, read 2026-12-24
  near(planDollars('gemini-4-neon-high', [1e6, 1e6, 1e6, 0, 0, 1, 0]), 18.15, 'Neon $3 in, $15 out, $0.15 cached');
  near(planDollars('gemini-4-neon-medium', [1e6, 0, 0, 0, 0, 1, 0]), 3, 'the effort in the name changes no price');
  near(planDollars('gemini-4-hydrogen-tiered-high', [1e6, 1e6, 1e6, 0, 0, 1, 0]), 9.075, 'Hydrogen $1.50, $7.50, $0.075');
  near(planDollars('gemini-helium-low', [1e6, 1e6, 1e6, 0, 0, 1, 0]), 9.075, 'Helium $1.50, $7.50, $0.075');
  near(planDollars('claude-opus-5-5-medium', [1e6, 1e6, 1e6, 0, 0, 1, 0]), 24.2, 'a Claude model run through agy, from the Claude list');
  for (const k of ['gpt-5.4', 'gemini-9-new-high', 'other-model', 'constructor']) assert.equal(planDollars(k, [1e6, 0, 0, 0, 0, 1, 0]), null, `${k} is not guessed`);
  const box = checkBox(v2({
    sessions: { ann: 1, 'agy-a': 1, 'codex-a': 1 },
    labels: { ann: { [D(1)]: [1e6, 0, 0, 0, 1] }, 'agy-a': { [D(1)]: [2e6, 1e6, 1e7, 0, 3], [D(0)]: [1e6, 0, 0, 0, 1] }, 'codex-a': { [D(1)]: [5000, 300, 0, 0, 7] } },
    priced: {
      ann: { [D(1)]: { 'claude-opus-5-6': [1e6, 0, 0, 0, 0, 1, 0] } },
      'agy-a': { [D(1)]: { 'gemini-4-neon-high': [1e6, 1e6, 1e7, 0, 0, 2, 0], 'gemini-9-new-high': [1e6, 0, 0, 0, 0, 1, 0] }, [D(0)]: { 'claude-opus-5-5-medium': [1e6, 0, 0, 0, 0, 1, 0] } },
      'codex-a': { [D(1)]: { 'gpt-x': [5000, 300, 0, 0, 0, 7, 0] } },
    },
    turns: { ann: { [D(1)]: 1 }, 'agy-a': { [D(1)]: 2 } },
  }), NOW);
  assert.equal(box.ok, true, box.message);
  const v = usageView([box.box], ['ann', 'agy-a', 'codex-a'], NOW);
  near(v.house.plan.total, 23.5, 'Neon 3 + 15 + 1.50, and Opus 5.5 at 4');
  near(v.house.cost.total, 4, 'the Claude dollars hold only the Claude seat');
  assert.equal(v.seats.find((r) => r.name === 'agy-a').cost.total, 0);
  assert.deepEqual(v.house.plan.unpriced, { 'gemini-9-new-high': 1, 'gpt-x': 7 });
  const page = views.usage(v, null);
  const [cost, plan] = [page.split('<h2>Cost at API prices</h2>')[1].split('</section>')[0], (page.split('<h2>Plan seats at list price, an estimate</h2>')[1] || '').split('</section>')[0]];
  assert.doesNotMatch(cost, /23\.50|27\.50/, 'the estimate is not in the Claude section');
  assert.match(plan, /About \$19\.50 in the 7 whole days to 01-19; about \$23\.50 in these 15 days\. 01-20 so far: about \$4\.00\./);
  assert.match(plan, /not in the estimate: gemini-9-new-high \(1 message\), gpt-x \(7 messages\)/);
  assert.match(plan, /<b>agy-a<\/b> <span class="muted">claude-opus-5-5, gemini-4-neon, gemini-9-new<\/span>.*?>\$23\.50 <span class="muted">\(not all estimated\)/);
  assert.doesNotMatch(plan, /<b>(?:ann|codex-a)<\/b>/, 'only seats with an estimate');
  assert.match(page, /plan, about \$23\.50 at list price \(not all estimated\)/, 'the seat\'s own row says it too');
});

test('a day with an unpriced model says not all priced instead of showing only a low figure', () => {
  // D(1) has $1.00 of Haiku 4.5 alongside unpriced claude-new-9; D(2) has only priced Opus 5.6; D(3) has only unpriced claude-new-9; D(0) today has $0.50 Haiku + unpriced claude-new-9
  const box = checkBox(v2({
    sessions: { ann: 1, eve: 1 },
    labels: {
      ann: { [D(2)]: [1e6, 0, 0, 0, 1], [D(1)]: [1e6, 0, 0, 0, 1], [D(0)]: [5e5, 0, 0, 0, 1] },
      eve: { [D(3)]: [0, 1e6, 0, 0, 1], [D(1)]: [0, 1e6, 0, 0, 1], [D(0)]: [0, 1e6, 0, 0, 1] },
    },
    priced: {
      ann: {
        [D(2)]: { 'claude-opus-5-6': [1e6, 0, 0, 0, 0, 1, 0] },
        [D(1)]: { 'claude-haiku-4-5': [1e6, 0, 0, 0, 0, 1, 0] },
        [D(0)]: { 'claude-haiku-4-5': [5e5, 0, 0, 0, 0, 1, 0] },
      },
      eve: {
        [D(3)]: { 'claude-new-9': [0, 1e6, 0, 0, 0, 1, 0] },
        [D(1)]: { 'claude-new-9': [0, 1e6, 0, 0, 0, 1, 0] },
        [D(0)]: { 'claude-new-9': [0, 1e6, 0, 0, 0, 1, 0] },
      },
    },
    turns: { ann: { [D(2)]: 2 }, eve: { [D(1)]: 3 } },
  }), NOW);
  assert.equal(box.ok, true, box.message);
  const v = usageView([box.box], ['ann', 'eve'], NOW);
  const page = views.usage(v, null);
  const eachDay = (page.split('<summary>Each day</summary>')[1] || '').split('</details>')[0];
  const rowOf = (md) => eachDay.match(new RegExp(`<tr[^>]*><td[^>]*>${md}(?: so far)?<\\/td>.*?<\\/tr>`))?.[0] || '';
  assert.match(rowOf(D(0).slice(5)), /not all priced/, 'today with unpriced messages says not all priced');
  assert.match(rowOf(D(1).slice(5)), /not all priced/, 'D(1) with $1 Haiku plus unpriced model says not all priced');
  assert.match(rowOf(D(3).slice(5)), /not all priced/, 'D(3) with only unpriced messages says not all priced');
  assert.doesNotMatch(rowOf(D(3).slice(5)), /\$0/, 'D(3) with only unpriced messages does not read as $0.00');
  assert.doesNotMatch(rowOf(D(2).slice(5)), /not all priced/, 'D(2) with all models priced is not flagged');
  assert.match(rowOf(D(2).slice(5)), /\$4\.00/, 'D(2) shows its Opus 5.6 price');
  assert.match(page, /01-20 so far: \$0\.50 \(not all priced\)\./, 'today so far warns that not all messages are priced');
  const seatsTable = (page.split('<h3>Seats</h3>')[1] || '').split('</section>')[0];
  const eveRow = seatsTable.match(/<tr[^>]*><td[^>]*><b>eve<\/b>.*?<\/tr>/)?.[0] || '';
  assert.match(eveRow, /not all priced/, 'an unpriced Claude seat says not all priced');
  assert.doesNotMatch(eveRow, /plan, not priced/, 'an unpriced Claude seat is not mislabeled as plan');
  assert.doesNotMatch(eveRow, /\$0/, 'an unpriced Claude seat with turns never reads as $0.00 per turn');
});
