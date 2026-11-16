/* checks.mjs: the two checks the board can verify by itself, read-only, through a forge's API.
 *
 *   commit  a named commit is on a named branch of a named repository
 *   ci      a named workflow passed on a named commit
 *
 * Nothing here executes anything from a ticket. Only GitHub is spoken today; `repo` is "owner/name".
 * verify() returns {pass: true|false|null, evidence}; null means "not yet, ask again later".
 */
import { readFileSync } from 'node:fs';

const REPO = /^[A-Za-z0-9][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*\/[A-Za-z0-9_][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*$/;
const SHA = /^[0-9a-fA-F]{7,40}$/;
const REF = /^[A-Za-z0-9_.\/-]{1,200}$/;

export function makeVerifier(cfg = {}, { fetch: f = fetch } = {}) {
  const api = (cfg.api || 'https://api.github.com').replace(/\/+$/, '');
  const headers = () => {
    let token = cfg.token || '';
    if (!token && cfg.tokenFile) { try { token = readFileSync(cfg.tokenFile, 'utf8').trim(); } catch { token = ''; } }
    const h = { Accept: 'application/vnd.github+json', 'User-Agent': 'muster' };
    if (token) h.Authorization = 'Bearer ' + token;
    return h;
  };
  const get = async (path) => {
    const res = await f(api + path, { headers: headers(), signal: AbortSignal.timeout(15 * 1000) });
    return { status: res.status, body: res.ok ? await res.json() : null };
  };

  return async function verify(check) {
    if (!check || !REPO.test(check.repo || '') || !SHA.test(check.commit || '')) return { pass: null, evidence: 'check is not well formed' };
    if (check.kind === 'commit') {
      if (!REF.test(check.branch || '') || check.branch.includes('..')) return { pass: null, evidence: 'branch is not well formed' };
      const r = await get(`/repos/${check.repo}/compare/${check.commit}...${encodeURIComponent(check.branch)}`);
      if (r.status === 404) return { pass: null, evidence: `${check.commit} or ${check.branch} not found in ${check.repo} yet` };
      if (!r.body) return { pass: null, evidence: `forge answered ${r.status}` };
      // comparing commit...branch: "ahead" or "identical" means the branch contains the commit
      const on = r.body.status === 'ahead' || r.body.status === 'identical';
      return on ? { pass: true, evidence: `${check.commit} is on ${check.branch} of ${check.repo}` }
        : { pass: null, evidence: `${check.commit} is not on ${check.branch} of ${check.repo} yet (${r.body.status})` };
    }
    if (check.kind === 'ci') {
      const r = await get(`/repos/${check.repo}/actions/runs?head_sha=${check.commit}&per_page=50`);
      if (!r.body) return { pass: null, evidence: `forge answered ${r.status}` };
      const want = String(check.workflow || '').toLowerCase();
      const runs = (r.body.workflow_runs || []).filter((x) => x.head_sha && x.head_sha.toLowerCase().startsWith(check.commit.toLowerCase())
        && (String(x.name || '').toLowerCase() === want || String(x.path || '').toLowerCase().endsWith('/' + want)
          || String(x.path || '').toLowerCase().endsWith('/' + want + '.yml')));
      if (!runs.length) return { pass: null, evidence: `no "${check.workflow}" run for ${check.commit} yet` };
      runs.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      const run = runs[0];
      if (run.status !== 'completed') return { pass: null, evidence: `run ${run.id} is ${run.status}` };
      return run.conclusion === 'success'
        ? { pass: true, evidence: `run ${run.id} of "${check.workflow}" passed on ${check.commit}` }
        : { pass: false, evidence: `run ${run.id} of "${check.workflow}" ended ${run.conclusion} on ${check.commit}` };
    }
    return { pass: null, evidence: 'not a check the board verifies' };
  };
}
