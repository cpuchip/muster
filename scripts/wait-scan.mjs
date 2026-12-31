#!/usr/bin/env node
/* wait-scan.mjs: read-only per-box scanner for unmerged local branches/worktrees (>= 7 days) and
 * open cards on retired boards. Posts sanitized wait items to muster POST /api/wait-items.
 *
 * Uses git cherry and git merge-tree content comparison (never raw commit hashes alone) so work
 * already landed on upstream under another commit hash stays silent.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const DAY = 24 * 60 * 60 * 1000;
const CTRL_RE = /[\u0000-\u001f\u007f]/g;
const clean = (s, max = 160) => String(s || '').replace(CTRL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

function git(cwd, args, { allowFail = false } = {}) {
  try {
    return {
      ok: true,
      out: execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 }).trim(),
    };
  } catch (err) {
    if (allowFail) return { ok: false, out: String(err.stdout || '').trim(), err: String(err.stderr || err.message || '').trim() };
    throw err;
  }
}

function defaultUpstream(repoPath, explicit) {
  if (explicit) return explicit;
  const sym = git(repoPath, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { allowFail: true });
  if (sym.ok && sym.out) return sym.out;
  for (const cand of ['origin/main', 'origin/master']) {
    if (git(repoPath, ['rev-parse', '--verify', '--quiet', cand], { allowFail: true }).ok) return cand;
  }
  return null;
}

/* hasUnmergedContent(repoPath, upstream, ref): true only if ref carries tree/patch content not already
 * on upstream. Handles commits cherry-picked or squashed onto upstream under different commit hashes. */
export function hasUnmergedContent(repoPath, upstream, ref) {
  // Fast check: if ref is already an ancestor of upstream, nothing is unmerged
  if (git(repoPath, ['merge-base', '--is-ancestor', ref, upstream], { allowFail: true }).ok) return false;
  // Patch-ID check: git cherry marks commits whose exact patch is already in upstream with '-'
  const cherry = git(repoPath, ['cherry', upstream, ref], { allowFail: true });
  if (cherry.ok) {
    const plusLines = cherry.out.split(/\r?\n/).filter((l) => l.startsWith('+ '));
    if (plusLines.length === 0) return false;
  }
  // Tree equivalence check (catches squashed / plumbing commits already landed on upstream)
  const upTree = git(repoPath, ['rev-parse', `${upstream}^{tree}`], { allowFail: true });
  const refTree = git(repoPath, ['rev-parse', `${ref}^{tree}`], { allowFail: true });
  if (upTree.ok && refTree.ok && upTree.out === refTree.out) return false;
  const merged = git(repoPath, ['merge-tree', '--write-tree', upstream, ref], { allowFail: true });
  if (merged.ok && upTree.ok && merged.out.split(/\r?\n/)[0].trim() === upTree.out) return false;
  return true;
}

export function scanGitRepo({ path: repoPath, name, lead = null, upstream: explicitUpstream = null, fetch = true, minDays = 7, now = Date.now() }) {
  const repoName = clean(name || basename(repoPath), 64);
  const items = [];
  if (!existsSync(repoPath)) {
    items.push({ kind: 'scan_warning', repo: repoName, lead, key: `scan_warn:${repoName}:missing`, label: 'repo path not found' });
    return items;
  }
  if (fetch) {
    const fr = git(repoPath, ['fetch', '--quiet'], { allowFail: true });
    if (!fr.ok) {
      items.push({
        kind: 'scan_warning',
        repo: repoName,
        lead,
        key: `scan_warn:${repoName}:fetch`,
        label: 'git fetch failed; skipped stale branch check',
      });
      return items;
    }
  }
  const upstream = defaultUpstream(repoPath, explicitUpstream);
  if (!upstream) {
    items.push({
      kind: 'scan_warning',
      repo: repoName,
      lead,
      key: `scan_warn:${repoName}:upstream`,
      label: 'no origin/main or origin/master upstream ref found',
    });
    return items;
  }

  const refs = git(repoPath, ['for-each-ref', '--format=%(refname:short)\t%(committerdate:unix)\t%(upstream:short)', 'refs/heads'], { allowFail: true });
  if (!refs.ok) return items;
  for (const line of refs.out.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [branch, unixStr, tracked] = line.split('\t');
    if (!branch) continue;
    if (tracked && git(repoPath, ['rev-parse', '--verify', '--quiet', tracked], { allowFail: true }).ok) {
      // Branch tracks a remote ref; skip if it is pushed to that remote ref
      if (git(repoPath, ['merge-base', '--is-ancestor', branch, tracked], { allowFail: true }).ok) continue;
    }
    const commitMs = Number(unixStr) * 1000;
    if (!Number.isFinite(commitMs)) continue;
    const days = Math.floor((now - commitMs) / DAY);
    if (days < minDays) continue;
    if (!hasUnmergedContent(repoPath, upstream, branch)) continue;
    items.push({
      kind: 'branch',
      repo: repoName,
      lead,
      days,
      key: `branch:${repoName}:${clean(branch, 64)}`,
      label: `unmerged local branch ${clean(branch, 80)}`,
    });
  }
  return items;
}

export function scanRetiredBoards({ dir, defaultLead = null, now = Date.now() }) {
  const items = [];
  if (!dir || !existsSync(dir)) return items;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const cardsFile = join(dir, ent.name, 'cards.json');
    if (!existsSync(cardsFile)) continue;
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(cardsFile, 'utf8'));
    } catch {
      items.push({
        kind: 'scan_warning',
        repo: clean(ent.name, 64),
        lead: defaultLead,
        key: `scan_warn:retired:${clean(ent.name, 40)}:cards`,
        label: 'unreadable cards.json on retired board',
      });
      continue;
    }
    let cards;
    if (Array.isArray(parsed)) {
      cards = parsed;
    } else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.cards)) {
      cards = parsed.cards;
    } else {
      items.push({
        kind: 'scan_warning',
        repo: clean(ent.name, 64),
        lead: defaultLead,
        key: `scan_warn:retired:${clean(ent.name, 40)}:cards`,
        label: 'unreadable cards.json on retired board',
      });
      continue;
    }
    for (const c of cards) {
      if (!c || typeof c !== 'object' || c.pick !== null) continue;
      const id = clean(c.id || c.title || 'card', 40);
      const title = clean(c.title || c.what || id, 100);
      const lead = typeof c.frm === 'string' && c.frm.trim() ? clean(c.frm, 64) : defaultLead;
      const atMs = c.at ? Date.parse(c.at) : NaN;
      const days = Number.isFinite(atMs) && now > atMs ? Math.floor((now - atMs) / DAY) : null;
      items.push({
        kind: 'retired_board',
        repo: clean(ent.name, 64),
        lead,
        ...(days !== null ? { days } : {}),
        key: `retired:${clean(ent.name, 40)}:${id}`,
        label: `open card on retired board: ${title}`,
      });
    }
  }
  return items;
}

export function runWaitScan(cfg, { now = Date.now() } = {}) {
  const items = [];
  for (const r of cfg.repos || []) {
    items.push(...scanGitRepo({ ...r, fetch: cfg.fetch !== false, minDays: cfg.minDays ?? 7, now }));
  }
  for (const b of cfg.retiredBoards || []) {
    items.push(...scanRetiredBoards({ ...b, now }));
  }
  let out = items;
  if (items.length > 100) {
    out = items.slice(0, 99);
    out.push({
      kind: 'scan_warning',
      repo: null,
      lead: cfg.defaultLead ? clean(cfg.defaultLead, 64) : null,
      key: 'scan_warn:truncated',
      label: `wait-scan truncated at 100 items (${items.length} found; ${items.length - 99} omitted)`,
    });
  }
  return { box: clean(cfg.box, 64), items: out };
}

async function main() {
  const args = process.argv.slice(2);
  const cfgIdx = args.indexOf('--config');
  const dryRun = args.includes('--dry-run');
  if (cfgIdx < 0 || !args[cfgIdx + 1]) {
    console.error('usage: node scripts/wait-scan.mjs --config <path.json> [--dry-run]');
    process.exit(2);
  }
  const cfg = JSON.parse(readFileSync(args[cfgIdx + 1], 'utf8'));
  const payload = runWaitScan(cfg);
  if (dryRun) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  const token = cfg.token || (cfg.tokenFile ? readFileSync(cfg.tokenFile, 'utf8').trim() : '');
  if (!cfg.boardUrl || !token) throw new Error('boardUrl and token/tokenFile are required unless --dry-run');
  const res = await fetch(cfg.boardUrl.replace(/\/+$/, '') + '/api/wait-items', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`POST /api/wait-items failed: ${res.status} ${await res.text()}`);
  console.log(await res.text());
}

if (import.meta.url === `file://${process.argv[1]}` || (process.argv[1] && import.meta.url.endsWith('/' + basename(process.argv[1])))) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
