/* checks.mjs: the two checks the board can verify by itself, read-only, through a forge's API.
 *
 *   commit  a named commit is on a named branch of a named repository
 *   ci      a named workflow passed on a named commit
 *
 * Nothing here executes anything from a ticket. Only GitHub is spoken today; `repo` is "owner/name".
 * verify() returns {pass: true|false|null, evidence}; null means "not yet, ask again later".
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const REPO = /^[A-Za-z0-9][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*\/[A-Za-z0-9_][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*$/;
const SHA = /^[0-9a-fA-F]{7,40}$/;
const REF = /^[A-Za-z0-9_.\/-]{1,200}$/;
const HOUR = 60 * 60 * 1000;

function headerOf(res, name) {
  if (!res || !res.headers) return null;
  if (typeof res.headers.get === 'function') return res.headers.get(name);
  const k = Object.keys(res.headers).find((x) => x.toLowerCase() === name.toLowerCase());
  return k ? res.headers[k] : null;
}

function resetFrom(res, at) {
  const reset = headerOf(res, 'x-ratelimit-reset');
  if (reset !== null && /^\d+$/.test(String(reset).trim())) {
    const ms = Number(reset) * 1000;
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  const ra = headerOf(res, 'retry-after');
  if (ra !== null) {
    const s = String(ra).trim();
    if (/^\d+$/.test(s)) return at + Number(s) * 1000;
    const d = Date.parse(s);
    if (Number.isFinite(d)) return d;
  }
  return null;
}

export function makeVerifier(cfg = {}, { fetch: f = fetch, now = Date.now } = {}) {
  const api = (cfg.api || 'https://api.github.com').replace(/\/+$/, '');
  const readToken = () => {
    let token = cfg.token || '';
    if (!token && cfg.tokenFile) { try { token = readFileSync(cfg.tokenFile, 'utf8').trim(); } catch { token = ''; } }
    return token;
  };
  const tokenFingerprint = () => {
    const tok = readToken();
    return tok ? createHash('sha256').update(tok, 'utf8').digest('hex').slice(0, 16) : '';
  };
  const get = async (path) => {
    const token = readToken();
    const h = { Accept: 'application/vnd.github+json', 'User-Agent': 'muster' };
    if (token) h.Authorization = 'Bearer ' + token;
    const res = await f(api + path, { headers: h, signal: AbortSignal.timeout(15 * 1000) });
    const at = now();
    const rem = headerOf(res, 'x-ratelimit-remaining');
    const resetMs = resetFrom(res, at);
    const hasRetryAfter = headerOf(res, 'retry-after') !== null;
    const rateLimited403 = res.status === 403 && (rem === '0' || hasRetryAfter || (rem === null && (!token || resetMs !== null)));
    let rateLimitedUntil = null;
    if (res.status === 429 || rateLimited403) {
      rateLimitedUntil = resetMs && resetMs > at ? resetMs : at + HOUR;
    } else if (res.ok && rem === '0' && resetMs && resetMs > at) {
      rateLimitedUntil = resetMs;
    }
    return { status: res.status, body: res.ok ? await res.json() : null, rateLimitedUntil, hasToken: !!token };
  };

  async function verify(check) {
    if (!check || !REPO.test(check.repo || '') || !SHA.test(check.commit || '')) return { pass: null, evidence: 'check is not well formed', status: 0, rateLimitedUntil: null, hasToken: !!readToken() };
    if (check.kind === 'commit') {
      if (!REF.test(check.branch || '') || check.branch.includes('..')) return { pass: null, evidence: 'branch is not well formed', status: 0, rateLimitedUntil: null, hasToken: !!readToken() };
      const r = await get(`/repos/${check.repo}/compare/${check.commit}...${encodeURIComponent(check.branch)}`);
      const meta = { status: r.status, rateLimitedUntil: r.rateLimitedUntil, hasToken: r.hasToken };
      if (r.status === 404) return { ...meta, pass: null, evidence: `${check.commit} or ${check.branch} not found in ${check.repo} yet` };
      if (!r.body) return { ...meta, pass: null, evidence: `forge answered ${r.status}` };
      // comparing commit...branch: "ahead" or "identical" means the branch contains the commit
      const on = r.body.status === 'ahead' || r.body.status === 'identical';
      return on ? { ...meta, pass: true, evidence: `${check.commit} is on ${check.branch} of ${check.repo}` }
        : { ...meta, pass: null, evidence: `${check.commit} is not on ${check.branch} of ${check.repo} yet (${r.body.status})` };
    }
    if (check.kind === 'ci') {
      const r = await get(`/repos/${check.repo}/actions/runs?head_sha=${check.commit}&per_page=50`);
      const meta = { status: r.status, rateLimitedUntil: r.rateLimitedUntil, hasToken: r.hasToken };
      if (!r.body) return { ...meta, pass: null, evidence: `forge answered ${r.status}` };
      const want = String(check.workflow || '').toLowerCase();
      const runs = (r.body.workflow_runs || []).filter((x) => x.head_sha && x.head_sha.toLowerCase().startsWith(check.commit.toLowerCase())
        && (String(x.name || '').toLowerCase() === want || String(x.path || '').toLowerCase().endsWith('/' + want)
          || String(x.path || '').toLowerCase().endsWith('/' + want + '.yml')));
      if (!runs.length) return { ...meta, pass: null, evidence: `no "${check.workflow}" run for ${check.commit} yet` };
      runs.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      const run = runs[0];
      if (run.status !== 'completed') return { ...meta, pass: null, evidence: `run ${run.id} is ${run.status}` };
      return run.conclusion === 'success'
        ? { ...meta, pass: true, evidence: `run ${run.id} of "${check.workflow}" passed on ${check.commit}` }
        : { ...meta, pass: false, evidence: `run ${run.id} of "${check.workflow}" ended ${run.conclusion} on ${check.commit}` };
    }
    return { pass: null, evidence: 'not a check the board verifies', status: 0, rateLimitedUntil: null, hasToken: !!readToken() };
  }
  async function repoStatus(repo) {
    if (!REPO.test(repo || '')) return { status: 0, rateLimitedUntil: null, hasToken: !!readToken() };
    const r = await get(`/repos/${repo}`);
    return { status: r.status, rateLimitedUntil: r.rateLimitedUntil, hasToken: r.hasToken };
  }
  verify.tokenFingerprint = tokenFingerprint;
  verify.repoStatus = repoStatus;
  return verify;
}
