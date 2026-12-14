#!/usr/bin/env node
/* mcp-stdio.mjs: the board's MCP for a harness that runs MCP servers as local processes (agy, Codex), so the seat's
 * token stays in its own file and never goes into the harness's config.
 *
 * Reads JSON-RPC messages, one per line, on standard input; posts each to <MUSTER_URL>/mcp with the seat's token as a
 * Bearer token; writes each answer as one line on standard output. A notification gets no answer.
 *
 *   MUSTER_URL         the board (default: the first line of ~/.muster/url; with neither, every request is an error)
 *   MUSTER_SEAT        the seat (default CHILLACKS_AGENT, which the chillacks bridges set for every seat process)
 *   MUSTER_TOKEN_FILE  the token (default ~/.muster/<seat>-token)
 *
 * Several seats may share one harness config under one login (agy-lepton and agy-starhold on lepton), so the token is
 * chosen by the seat the process runs as. A seat with no token file gets an error on every request, never another
 * seat's token. Nothing here prints the token.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

let base = process.env.MUSTER_URL || '';
if (!base) { try { base = readFileSync(join(homedir(), '.muster', 'url'), 'utf8').split('\n')[0].trim(); } catch { base = ''; } }
const URL_ = base.replace(/\/+$/, '') + '/mcp';
const SEAT = process.env.MUSTER_SEAT || process.env.CHILLACKS_AGENT || '';
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
let token = '', problem = '';
if (!/^https?:\/\//.test(base)) problem = 'no board address: set MUSTER_URL or write it in ~/.muster/url';
else if (!NAME.test(SEAT)) problem = 'no seat: set MUSTER_SEAT or CHILLACKS_AGENT';
else {
  const file = process.env.MUSTER_TOKEN_FILE || join(homedir(), '.muster', `${SEAT}-token`);
  try { token = readFileSync(file, 'utf8').trim(); } catch { token = ''; }
  if (!token) problem = `no board token for ${SEAT} on this box`;
}

const out = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const fail = (id, message) => out({ jsonrpc: '2.0', id: id ?? null, error: { code: -32001, message } });

async function one(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { return fail(null, 'not JSON'); }
  const id = msg && typeof msg === 'object' && !Array.isArray(msg) ? msg.id : undefined;
  if (problem) return id === undefined ? undefined : fail(id, problem);
  try {
    const res = await fetch(URL_, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: line, signal: AbortSignal.timeout(30000) });
    if (res.status === 202) return undefined; // a notification
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch { return id === undefined ? undefined : fail(id, `the board answered ${res.status} with no JSON`); }
    out(body);
  } catch (e) {
    if (id !== undefined) fail(id, `the board did not answer (${e.name})`);
  }
}

// answers go out in the order the requests came in
let chain = Promise.resolve();
createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  chain = chain.then(() => one(line));
});
