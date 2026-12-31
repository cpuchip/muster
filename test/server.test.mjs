import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeServer } from '../src/server.mjs';
import { request } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { verifyBackup, restoreBackup } from '../src/backup.mjs';
import { openStore } from '../src/store.mjs';
import { RULES } from '../src/state.mjs';

const PUBLIC = 'http://board.example';
const ASK = { what: 'go?', options: ['Yes', 'No'], recommend: 'Yes', against: 'it is <b>late</b>' };

async function boot(cfg = { publicUrl: PUBLIC }) {
  const logs = [];
  const s = makeServer(cfg, { log: (m) => logs.push(m) });
  const a = await s.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${a.port}`;
  const tok = { lead: s.app.store.tokens.mint('lead', 'foreman'), ann: s.app.store.tokens.mint('ann', 'seat') };
  assert.equal(s.app.api({ name: 'boss', role: 'human' }, 'POST', '/api/projects', { name: 'alpha' }).status, 200);
  const call = (path, { method = 'GET', token, cookie, body, origin, type = 'application/json' } = {}) => fetch(base + path, {
    method, redirect: 'manual',
    headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(cookie ? { Cookie: cookie } : {}),
      ...(origin ? { Origin: origin } : {}), ...(body !== undefined ? { 'Content-Type': type } : {}) },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  const form = (code) => call('/signin', { method: 'POST', body: 'code=' + encodeURIComponent(code), type: 'application/x-www-form-urlencoded' });
  const signIn = async () => {
    const code = s.app.store.human.signinCode('boss');
    const r = await form(code);
    assert.equal(r.status, 303);
    return { code, cookie: r.headers.get('set-cookie').split(';')[0], raw: r.headers.get('set-cookie') };
  };
  return { s, base, tok, call, form, signIn, logs };
}

test('http: tokens, the sign-in link, same-origin writes, and pages only for the human', async () => {
  const { s, base, tok, call, form, signIn, logs } = await boot();
  try {
    const health = await call('/healthz');
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true }); // nothing about the board to someone who is not signed in
    assert.equal((await call('/api/me')).status, 401);
    assert.equal((await call('/api/me', { token: 'mst_nope' })).status, 401);
    assert.equal((await (await call('/api/me', { token: tok.ann })).json()).name, 'ann');

    // writes are JSON only
    assert.equal((await call('/api/tickets', { method: 'POST', token: tok.lead, body: 'title=x', type: 'application/x-www-form-urlencoded' })).status, 415);
    assert.equal((await call('/api/tickets', { method: 'POST', token: tok.lead, body: '{nope' })).status, 400);
    assert.equal((await call('/api/tickets', { method: 'POST', token: tok.lead, body: { title: 'x'.repeat(300000) } })).status, 413);
    assert.equal((await call('/api/tickets', { method: 'POST', token: tok.lead, body: { title: { toString: 1 } } })).status, 400);
    assert.equal((await call('/api/tickets', { method: 'POST', token: tok.lead, body: '[1]' })).status, 400);
    const opened = await (await call('/api/tickets', { method: 'POST', token: tok.lead, body: { title: 'first <script>alert(1)</script>', project: 'alpha', worker: 'ann', check: { kind: 'human' } } })).json();
    assert.equal(opened.ticket.id, 'T1');
    assert.equal((await call('/api/tickets/T1/claim', { method: 'POST', token: tok.ann, body: {} })).status, 200);
    assert.equal((await call('/api/tickets/T1/ask', { method: 'POST', token: tok.lead, body: ASK })).status, 200);

    // pages: not for the signed-out, not for a seat token
    assert.equal((await call('/')).status, 401);
    assert.equal((await call('/', { token: tok.ann })).status, 403);

    // the one-time link: opening it spends nothing (a link preview cannot burn it); pressing its button does
    const code = s.app.store.human.signinCode('boss');
    for (let i = 0; i < 2; i++) {
      const page = await call('/signin?code=' + code);
      assert.equal(page.status, 200);
      assert.equal(page.headers.get('set-cookie'), null);
      assert.match(await page.text(), /<form method="post" action="\/signin">/);
    }
    assert.equal((await call('/signin?code=%22%3E%3Cscript%3Ex%3C/script%3E')).status, 200);
    assert.ok(!(await (await call('/signin?code=%22%3E%3Cscript%3Ex%3C/script%3E')).text()).includes('<script>x'));
    const first = await form(code);
    assert.equal(first.status, 303);
    assert.equal((await form(code)).status, 403); // once only
    assert.equal((await form('once_nope')).status, 403);
    const { cookie, raw } = await signIn();
    assert.match(raw, /HttpOnly/); assert.match(raw, /SameSite=Strict/);
    const home = await call('/', { cookie });
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.match(html, /1 thing waits on you/);
    assert.match(html, /go\?/);
    assert.match(html, /Against "Yes":<\/span> it is &lt;b&gt;late&lt;\/b&gt;/); // the case against, on the card, escaped
    // the short list card: the recommended option first and tagged, and real links to the ticket, its project and the seat
    assert.match(html, /<button type="button" data-pick="Yes" data-label="Yes" class="rec"><span class="tag">RECOMMENDED<\/span>Yes<\/button><button type="button" data-pick="No" data-label="No">No<\/button>/);
    assert.match(html, /<a href="\/p\/alpha">alpha<\/a><a href="\/s\/lead">lead<\/a>/);
    assert.match(html, /<a href="\/t\/T1">Ticket T1: 3 events<\/a>/);
    assert.match(html, /Done when: you say it is right/);
    assert.match(html, /<a href="\/" class="on" aria-current="page">Short list<\/a>/);
    // the same ask can be decided from its ticket page, and he can say something there without deciding
    const askPage = await (await call('/t/T1', { cookie })).text();
    assert.match(askPage, /data-kind="approval" data-approval="A1" data-path="\/api\/tickets\/T1\/decide"/);
    assert.match(askPage, /<form class="card" data-post="\/api\/tickets\/T1\/note"/);
    assert.match(askPage, /Say to ann about T1 \(this decides nothing\)/);
    assert.equal((await call('/api/tickets/T1/note', { method: 'POST', cookie, body: { text: 'mind the <b>edge</b> case' }, origin: PUBLIC })).status, 200);
    const said = (await (await call('/api/inbox', { token: tok.ann })).json()).items.filter((i) => i.kind === 'said');
    assert.equal(said.length, 1);
    assert.match(said[0].text, /boss says, on the ticket \(not a decision; nothing on it changed\): "mind the <b>edge<\/b> case"/);
    assert.equal(s.app.S.tickets.get('T1').state, 'needs_human'); // saying is not deciding
    // every project and seat has a page of its own
    for (const p of ['/p', '/p/alpha', '/s/ann', '/s/lead']) assert.equal((await call(p, { cookie })).status, 200, p);
    for (const p of ['/p/nope', '/s/nobody', '/p/%', '/s/%E0%A4%A']) assert.equal((await call(p, { cookie })).status, 404, p);
    const projectPage = await (await call('/p/alpha', { cookie })).text();
    assert.match(projectPage, /<h2>Yours<\/h2>/); assert.match(projectPage, /data-post="\/api\/tickets" data-check="1"/);
    assert.match(await (await call('/s/ann', { cookie })).text(), /<h2>What it holds<\/h2>/);
    assert.ok(!html.includes('<script>alert(1)</script>')); // ticket text is escaped
    assert.match(home.headers.get('content-security-policy'), /default-src 'none'/);
    for (const p of ['/tickets', '/tickets?project=alpha', '/crew', '/grants', '/t/T1']) assert.equal((await call(p, { cookie })).status, 200, p);
    const setup = await (await call('/grants', { cookie })).text();
    assert.match(setup, /<form data-post="\/api\/projects"/); assert.match(setup, /<b>alpha<\/b>/); assert.match(setup, /no lead: asks go to the router/);
    // the routing role is called the router wherever a page speaks; the records underneath keep the old word
    for (const p of ['/', '/new', '/crew', '/p', '/p/alpha', '/s/ann', '/s/lead', '/tickets', '/grants', '/t/T1']) assert.doesNotMatch(await (await call(p, { cookie })).text(), /the foreman/i, p);
    // a text box grows as he writes and has no corner to drag (his word on T38): no grip, no kept size, no pointer handlers
    for (const p of ['/', '/new', '/t/T1']) {
      const page = await (await call(p, { cookie })).text();
      assert.doesNotMatch(page, /grip|dataset\.sized|data-sized|pointerdown|class="ta"|className='ta'/, p);
      assert.match(page, /document\.addEventListener\('input',\(ev\)=>\{if\(ev\.target\.tagName==='TEXTAREA'\)grow\(ev\.target\)\}\)/, p);
      assert.match(page, /textarea\{resize:vertical;min-height:48px\}/, p);
    }
    assert.match(html, /Last write by a seat: just now\. Your last decision here: just now\./); // the board says when it was last used
    assert.match(await (await call('/t/T1', { cookie })).text(), /first &lt;script&gt;/);
    assert.equal((await call('/t/T99', { cookie })).status, 404);
    assert.equal((await call('/t/%', { cookie })).status, 404); // a bad address is a 404, not a fault
    assert.equal((await call('/t/%E0%A4%A', { cookie })).status, 404);
    assert.equal((await call('/', { cookie: 'muster_session=%E0%A4%A' })).status, 401);

    // a signed-in browser may only act from the board's own address, whatever Host the request names
    const decide = { approval: 'A1', choice: 'Yes', note: 'ok' };
    assert.equal((await call('/api/tickets/T1/decide', { method: 'POST', cookie, body: decide })).status, 403); // no Origin
    assert.equal((await call('/api/tickets/T1/decide', { method: 'POST', cookie, body: decide, origin: 'http://evil.example' })).status, 403);
    assert.equal((await call('/api/tickets/T1/decide', { method: 'POST', cookie, body: decide, origin: base })).status, 403); // matches Host, not the board
    assert.equal((await call('/api/tickets/T1/decide', { method: 'POST', token: tok.ann, body: decide })).status, 403); // a seat cannot
    assert.equal((await call('/api/tickets/T1/decide', { method: 'POST', cookie, body: decide, origin: PUBLIC })).status, 200);
    assert.equal(s.app.S.tickets.get('T1').state, 'claimed');
    assert.equal(s.app.S.tickets.get('T1').decisions[0].by, 'boss');
    assert.match(await (await call('/', { cookie })).text(), /You chose: <b>Yes<\/b> on "go\?" · note "ok" · no room is set up, so it waits in ann's inbox/); // a decision leaves a trace

    // a closed ticket shows who checked it and offers him the way back
    assert.equal((await call('/api/tickets/T1/link', { method: 'POST', token: tok.ann, body: { url: 'https://example.com/pr/7?a=1&b=2', label: 'the <PR>' } })).status, 200);
    assert.equal((await call('/api/tickets/T1/done', { method: 'POST', token: tok.ann, body: { evidence: 'ran the <suite>', skipped: 'the slow test' } })).status, 200);
    const checkHome = await (await call('/', { cookie })).text(); // his check card shows what the worker said and skipped, and the link
    assert.match(checkHome, /data-kind="check" data-path="\/api\/tickets\/T1\/check-result"/);
    assert.match(checkHome, /ann says:<\/span> ran the &lt;suite&gt;/); assert.match(checkHome, /Skipped:<\/span> the slow test/);
    assert.match(checkHome, /<a href="https:\/\/example.com\/pr\/7\?a=1&amp;b=2" rel="noreferrer noopener">the &lt;PR&gt;<\/a>/);
    assert.ok(!/class="rec"/.test(checkHome)); // nobody recommended anything on a check
    assert.match(checkHome, /data-pick="pass" data-label="Looks right">Looks right<\/button><button type="button" data-pick="fail" data-label="Send it back">Send it back</);
    // the same card as an acknowledgement, and with words its opener chose
    assert.equal((await call('/api/tickets/T1/set', { method: 'POST', cookie, body: { fields: { check: { kind: 'human', mode: 'ack' } } }, origin: PUBLIC })).status, 200);
    const ackHome = await (await call('/', { cookie })).text();
    assert.match(ackHome, /For you to see\. It closes when you have\./); assert.match(ackHome, /data-label="Got it">Got it</); assert.match(ackHome, /data-label="Not what I asked">/);
    assert.equal((await call('/api/tickets/T1/set', { method: 'POST', cookie, body: { fields: { check: { kind: 'human', yes: 'Ship <it>', no: 'Hold' } } }, origin: PUBLIC })).status, 200);
    assert.match(await (await call('/', { cookie })).text(), /data-label="Ship &lt;it&gt;">Ship &lt;it&gt;<\/button><button type="button" data-pick="fail" data-label="Hold">Hold</);
    assert.equal((await call('/api/tickets/T1/check-result', { method: 'POST', cookie, body: { pass: true }, origin: PUBLIC })).status, 200);
    const closed = await (await call('/t/T1', { cookie })).text();
    assert.match(closed, /checked by you/);
    assert.match(closed, /data-kind="reopen"/);
    assert.equal((await call('/api/tickets/T1/reopen', { method: 'POST', cookie, body: { note: 'not yet' }, origin: PUBLIC })).status, 200);
    assert.equal(s.app.S.tickets.get('T1').state, 'queued');

    // a hold he places shows as his, with the one way to lift it
    assert.equal((await call('/api/tickets/T1/claim', { method: 'POST', token: tok.ann, body: {} })).status, 200);
    assert.equal((await call('/api/tickets/T1/block', { method: 'POST', cookie, body: { reason: 'wait for the <i>audit</i>' }, origin: PUBLIC })).status, 200);
    assert.equal((await call('/api/tickets/T1/unblock', { method: 'POST', token: tok.ann, body: {} })).status, 403);
    assert.equal((await call('/api/tickets/T1/unblock', { method: 'POST', token: tok.lead, body: {} })).status, 403);
    const heldPage = await (await call('/t/T1', { cookie })).text();
    assert.match(heldPage, /<dt>Held<\/dt><dd>held by boss: wait for the &lt;i&gt;audit&lt;\/i&gt;<\/dd>/);
    assert.match(heldPage, /data-kind="unblock" data-path="\/api\/tickets\/T1\/unblock"/);
    assert.match(await (await call('/', { cookie })).text(), /held by boss/);
    assert.equal((await call('/api/tickets/T1/unblock', { method: 'POST', cookie, body: {}, origin: PUBLIC })).status, 200);

    // sign out ends the session
    assert.equal((await call('/api/signout', { method: 'POST', cookie, body: {}, origin: PUBLIC })).status, 200);
    assert.equal((await call('/', { cookie })).status, 401);
    assert.deepEqual(logs.filter((m) => /request failed/.test(m)), []); // nothing above was a fault
  } finally { await s.close(); }
});

test('http: with no public address configured, a browser acts only from the address it reached', async () => {
  const { s, base, tok, call, signIn } = await boot({});
  try {
    assert.equal((await call('/api/tickets', { method: 'POST', token: tok.lead, body: { title: 'x' } })).status, 400); // no project, no ticket
    assert.equal((await call('/api/tickets', { method: 'POST', token: tok.lead, body: { title: 'x', project: 'alpha' } })).status, 200);
    const { cookie } = await signIn();
    assert.equal((await call('/api/tickets/T1/cancel', { method: 'POST', cookie, body: { reason: 'r' }, origin: 'http://evil.example' })).status, 403);
    assert.equal((await call('/api/tickets/T1/cancel', { method: 'POST', cookie, body: { reason: 'r' }, origin: base })).status, 200);
  } finally { await s.close(); }
});

test('mcp: initialize, list tools, call them as the token\'s seat; no token, no tools; junk is answered, never a fault', async () => {
  const { s, tok, call, signIn, logs } = await boot();
  try {
    const rpc = async (token, msg) => { const r = await call('/mcp', { method: 'POST', token, body: msg }); return { status: r.status, body: r.status === 200 ? await r.json() : null }; };
    assert.equal((await rpc(null, { jsonrpc: '2.0', id: 1, method: 'initialize' })).status, 401);
    const cookie = (await signIn()).cookie; // the human's browser session is not a way into the agents' tools
    assert.equal((await call('/mcp', { method: 'POST', cookie, origin: PUBLIC, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).status, 401);
    const init = await rpc(tok.ann, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
    assert.equal(init.body.result.serverInfo.name, 'muster');
    assert.equal(init.body.result.protocolVersion, '2025-03-26');
    assert.match(init.body.result.instructions, /you never report your own \(a ticket he marked as having nothing to judge closes on your word\)/);
    assert.equal((await rpc(tok.ann, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    const list = await rpc(tok.ann, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    for (const name of ['muster_claim', 'muster_ask', 'muster_promote', 'muster_answer', 'muster_reassign', 'muster_project']) assert.ok(list.body.result.tools.some((t) => t.name === name), name);
    const said = (name) => list.body.result.tools.find((t) => t.name === name).description;
    assert.match(said('muster_done'), /a ticket he himself marked as having nothing to judge \(human, mode ack, set by him; not back from a failed check; worked by you alone\) closes on your word, so the first line of its evidence must say what was done/);
    assert.match(said('muster_open'), /Only he can mark a ticket as having nothing to judge at all/);
    assert.match(said('muster_set'), /A ticket he marked as having nothing to judge keeps his title and his why: only he changes those, so tidy it with a note instead\./);
    assert.match(said('muster_reassign'),/closes on its worker's word only if no other seat ever claimed it: move it before anyone claims, or it will wait for his tap/);
    const callTool = async (token, name, args) => {
      const r = await rpc(token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args } });
      return { isError: r.body.result.isError, data: JSON.parse(r.body.result.content[0].text) };
    };
    assert.equal((await callTool(tok.ann, 'muster_open', { title: 'x', worker: 'lead' })).isError, true); // a seat opens only for itself
    assert.equal((await callTool(tok.lead, 'muster_open', { title: 'ship', worker: 'ann', check: { kind: 'human' } })).isError, true); // no project
    assert.equal((await callTool(tok.ann, 'muster_project', { name: 'beta' })).isError, true); // not a seat's to make
    assert.equal((await callTool(tok.lead, 'muster_project', { name: 'beta', lead: 'ann' })).data.project.lead, 'ann');
    assert.deepEqual((await callTool(tok.ann, 'muster_me', {})).data.leads, ['beta']);
    assert.equal((await callTool(tok.lead, 'muster_open', { title: 'ship', project: 'alpha', worker: 'ann', check: { kind: 'human' } })).data.ticket.id, 'T1');
    assert.deepEqual((await callTool(tok.ann, 'muster_me', {})).data.claimable.map((t) => t.id), ['T1']);
    assert.equal((await callTool(tok.ann, 'muster_claim', { id: 'T1' })).data.ticket.state, 'claimed');
    const asked = await callTool(tok.ann, 'muster_ask', { id: 'T1', what: 'go?', options: ['y', 'n'], expiresInMinutes: 30 });
    assert.equal(asked.data.ticket.state, 'needs_foreman');
    assert.ok(asked.data.ticket.approval.expires > Date.now());
    assert.equal((await callTool(tok.lead, 'muster_decide', { id: 'T1', approval: 'A1', choice: 'y', grant: 'G1' })).isError, true); // no grant
    const other = s.app.store.tokens.mint('other', 'seat');
    assert.equal((await callTool(other, 'muster_promote', { id: 'T1', approval: 'A1', recommend: 'y', against: 'x' })).isError, true); // not asker or lead
    assert.equal((await callTool(tok.ann, 'muster_promote', { id: 'T1', approval: 'A1', recommend: 'y' })).isError, true); // missing against
    assert.equal((await callTool(tok.lead, 'muster_promote', { id: 'T1', recommend: 'y', against: 'it is late' })).data.code, 'no_approval'); // it names the ask
    assert.equal((await callTool(tok.lead, 'muster_promote', { id: 'T1', approval: 'A1', recommend: 'y', against: 'it is late' })).data.ticket.state, 'needs_human');
    assert.equal((await callTool(tok.ann, 'muster_claim', { id: { a: 1 } })).isError, true);
    assert.equal((await rpc(tok.ann, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'nope' } })).body.error.code, -32602);
    assert.equal((await rpc(tok.ann, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: { a: 1 }, arguments: [1] } })).body.error.code, -32602);
    assert.equal((await rpc(tok.ann, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: 7 })).body.error.code, -32602);
    const batch = await call('/mcp', { method: 'POST', token: tok.ann, body: [{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }] });
    assert.equal((await batch.json()).length, 2);
    const junk = await call('/mcp', { method: 'POST', token: tok.ann, body: '[null, 7, "x", {"jsonrpc":"2.0","id":{"a":1},"method":"ping"}]' });
    assert.equal(junk.status, 200);
    const answers = await junk.json();
    assert.deepEqual(answers.slice(0, 3).map((a) => a.error.code), [-32600, -32600, -32600]);
    assert.equal(answers[3].id, null);
    assert.equal((await call('/mcp', { method: 'POST', token: tok.ann, body: '[]' })).status, 400);
    assert.deepEqual(logs.filter((m) => /request failed/.test(m)), []);
  } finally { await s.close(); }
});

test('http: the board can listen on more than one named address, and only on those', async () => {
  const s = makeServer({ bind: ['127.0.0.1', '127.0.0.2'] }, { log: () => {} });
  const a = await s.listen(0);
  try {
    assert.deepEqual(a.addresses.map((x) => x.address), ['127.0.0.1', '127.0.0.2']);
    assert.equal(a.addresses[0].port, a.addresses[1].port);
    for (const h of ['127.0.0.1', '127.0.0.2']) assert.deepEqual(await (await fetch(`http://${h}:${a.port}/healthz`)).json(), { ok: true });
    await assert.rejects(fetch(`http://127.0.0.3:${a.port}/healthz`)); // an address that was not named does not answer
    const tok = s.app.store.tokens.mint('lead', 'foreman');
    assert.equal((await fetch(`http://127.0.0.2:${a.port}/api/me`, { headers: { Authorization: 'Bearer ' + tok } })).status, 200); // one board behind both
    assert.equal((await fetch(`http://127.0.0.1:${a.port}/api/me`, { headers: { Authorization: 'Bearer ' + tok } })).status, 200);
  } finally { await s.close(); }
  await assert.rejects(makeServer({ bind: [] }, { log: () => {} }).listen(0), /names no address/);
});

test('http: the New page, a file handed in from the browser, and how a file is served back', async () => {
  const { s, tok, call, signIn, logs } = await boot();
  try {
    const { cookie } = await signIn();
    assert.equal((await call('/new')).status, 401);
    const page = await (await call('/new', { cookie })).text();
    assert.match(page, /<form class="card" data-intake>/); assert.match(page, /<input id="i-files" type="file" name="files" multiple/);
    assert.match(page, /<select id="i-to" name="to"><option value="">Nobody named<\/option><optgroup label="Box not on record"><option value="ann">ann<\/option><option value="lead">lead<\/option><\/optgroup><\/select>/);
    assert.match(page, /<select id="i-project" name="project"><option value="">Where its receiver works, or Intake<\/option><option value="alpha">alpha<\/option><\/select>/);
    assert.match(page, /<label class="hush"><input type="checkbox" id="hush"> No wake-up: do not wake the seat for this<\/label>/);
    assert.match(page, /<a href="\/new" class="on" aria-current="page">New<\/a>/);
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const html = Buffer.from('<script>alert(1)</script>');
    const big = Buffer.alloc(400 * 1024, 7); // larger than an ordinary request may be
    const body = { text: 'Three files <b>for ann</b>', to: 'ann', files: [{ name: 'one.png', type: 'image/png', data: png.toString('base64') },
      { name: 'evil".html', type: 'text/html', data: html.toString('base64') }, { name: 'big.bin', data: big.toString('base64') }] };
    assert.equal((await call('/api/intake', { method: 'POST', cookie, body })).status, 403); // no Origin: not from the board's own page
    assert.equal((await call('/api/intake', { method: 'POST', token: tok.ann, body })).status, 403); // a seat does not use intake
    const r = await call('/api/intake', { method: 'POST', cookie, origin: PUBLIC, body });
    assert.equal(r.status, 200);
    const t = (await r.json()).ticket;
    assert.deepEqual([t.worker, t.files.length, t.project], ['ann', 3, 'Intake']);
    assert.equal((await call('/api/tickets', { method: 'POST', token: tok.lead, body: { title: 'x', project: 'alpha', why: 'y'.repeat(300000) } })).status, 413); // the large body is for files only
    const tp = await (await call('/t/' + t.id, { cookie })).text();
    assert.match(tp, new RegExp(`<img src="/api/tickets/${t.id}/files/${t.files[0].sha256}" alt="one\\.png"`));
    assert.match(tp, /evil&quot;\.html<\/a>/); assert.match(tp, /Three files &lt;b&gt;for ann&lt;\/b&gt;/);
    assert.match((await call('/', { cookie })).headers.get('content-security-policy'), /img-src 'self'/);
    // a picture is served as a picture; anything else as a download that cannot run, whatever it claims to be
    const img = await call(`/api/tickets/${t.id}/files/${t.files[0].sha256}`, { cookie });
    assert.equal(img.headers.get('content-type'), 'image/png'); assert.ok(Buffer.from(await img.arrayBuffer()).equals(png));
    const bad = await call(`/api/tickets/${t.id}/files/${t.files[1].sha256}`, { cookie });
    assert.equal(bad.headers.get('content-type'), 'application/octet-stream');
    assert.equal(bad.headers.get('content-disposition'), 'attachment; filename="evil_.html"');
    assert.match(bad.headers.get('content-security-policy'), /sandbox/); assert.equal(bad.headers.get('x-content-type-options'), 'nosniff');
    // the seat it was for fetches the same bytes with its token; a seat with no token gets nothing
    const mine = await call(`/api/tickets/${t.id}/files/${t.files[2].sha256}`, { token: tok.ann });
    assert.ok(Buffer.from(await mine.arrayBuffer()).equals(big));
    assert.equal((await call(`/api/tickets/${t.id}/files/${t.files[2].sha256}`)).status, 401);
    assert.deepEqual(logs.filter((m) => /request failed/.test(m)), []);
  } finally { await s.close(); }
});

test('http: a follow-up from a card decides nothing, reaches the seat, and the exchange shows on the card', async () => {
  const { s, tok, call, signIn } = await boot();
  try {
    const { cookie } = await signIn();
    const H = { name: 'boss', role: 'human' };
    const mk = async (title) => (await (await call('/api/tickets', { method: 'POST', token: tok.lead, body: { title, project: 'alpha', check: { kind: 'human' } } })).json()).ticket;
    // a decision, a to-do and a check, each on his page
    const a = await mk('a decision'); const b = await mk('a to-do'); const c = await mk('a check');
    for (const t of [a, b, c]) assert.equal((await call(`/api/tickets/${t.id}/claim`, { method: 'POST', token: tok.lead, body: {} })).status, 200);
    assert.equal((await call(`/api/tickets/${a.id}/ask`, { method: 'POST', token: tok.lead, body: ASK })).status, 200);
    assert.equal((await call(`/api/tickets/${b.id}/ask`, { method: 'POST', token: tok.lead, body: { action: true, what: 'Watch both cuts' } })).status, 200);
    assert.equal((await call(`/api/tickets/${c.id}/done`, { method: 'POST', token: tok.lead, body: { evidence: 'built it' } })).status, 200);
    let home = await (await call('/', { cookie })).text();
    for (const t of [a, b, c]) assert.match(home, new RegExp(`data-follow="/api/tickets/${t.id}/note">Send this as a follow-up, without answering`));
    assert.doesNotMatch(home, /class="talk"/); // nothing said yet
    // he follows up on the decision card: the same route a note takes, from his own page only
    assert.equal((await call(`/api/tickets/${a.id}/note`, { method: 'POST', cookie, body: { text: 'Which <b>site</b> do you mean?' } })).status, 403);
    const r = await call(`/api/tickets/${a.id}/note`, { method: 'POST', cookie, origin: PUBLIC, body: { text: 'Which <b>site</b> do you mean?' } });
    assert.equal(r.status, 200);
    const after = (await r.json()).ticket;
    assert.equal(after.state, 'needs_human'); assert.equal(after.approval.what, ASK.what); assert.equal(after.decisions.length, 0); // nothing decided, the ask still open
    // the seat is told in his words, and replies with a note while the ticket waits on him
    assert.ok(s.app.store.inbox.pending('lead').some((m) => /boss says/.test(m.text) && /Which <b>site<\/b> do you mean\?/.test(m.text) && /not a decision/.test(m.text)));
    assert.equal((await call(`/api/tickets/${a.id}/note`, { method: 'POST', token: tok.lead, body: { text: 'The public one, cpuchip.net.' } })).status, 200);
    home = await (await call('/', { cookie })).text();
    assert.match(home, /<div class="talk" aria-label="Said on this card"><p><span class="small muted">You · [^<]*:<\/span> Which &lt;b&gt;site&lt;\/b&gt; do you mean\?<\/p><p><span class="small muted">lead · [^<]*:<\/span> The public one, cpuchip\.net\.<\/p><\/div>/);
    assert.equal((home.match(/class="talk"/g) || []).length, 1); // only on the card it was said on
    // the card he followed up on keeps its place: saying something does not send it to the back of the list
    const first = s.app.exceptions().waiting.map((t) => t.id);
    assert.equal(s.app.api(H, 'POST', `/api/tickets/${first[0]}/note`, { text: 'one more thing' }).status, 200);
    assert.deepEqual(s.app.exceptions().waiting.map((t) => t.id), first);
    // a note from before the ask is not part of the exchange; the ticket page shows the same exchange
    const d = await mk('older talk');
    await call(`/api/tickets/${d.id}/claim`, { method: 'POST', token: tok.lead, body: {} });
    await call(`/api/tickets/${d.id}/note`, { method: 'POST', token: tok.lead, body: { text: 'progress before asking' } });
    await call(`/api/tickets/${d.id}/ask`, { method: 'POST', token: tok.lead, body: { action: true, what: 'Record it' } });
    assert.deepEqual(s.app.exceptions().todo.find((t) => t.id === d.id).talk, []);
    assert.match(await (await call('/t/' + a.id, { cookie })).text(), /<div class="talk" aria-label="Said on this card">/);
    // he can still answer afterwards, and the card is gone
    assert.equal(s.app.api(H, 'POST', `/api/tickets/${a.id}/decide`, { approval: after.approval.id, choice: 'Yes' }).status, 200);
    assert.doesNotMatch(await (await call('/', { cookie })).text(), new RegExp(`data-follow="/api/tickets/${a.id}/note"`));
  } finally { await s.close(); }
});

test('http: a seat uploads a deliverable of real size; it is streamed to disk, served in pieces, shown on the card, limited, and backed up', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-up-'));
  const live = join(dir, 'live');
  const { s, base, tok, call, signIn } = await boot({ publicUrl: PUBLIC, maxFileMb: 1, maxFilesGb: 0.0015, backupDir: join(dir, 'bk'), filesDir: live });
  try {
    const { cookie } = await signIn();
    const cat = s.app.store.tokens.mint('cat', 'seat'); const drill = s.app.store.tokens.mint('drill', 'reporter');
    const t = (await (await call('/api/tickets', { method: 'POST', token: tok.lead, body: { title: 'the cut', project: 'alpha', worker: 'ann', check: { kind: 'human' } } })).json()).ticket;
    assert.equal((await call(`/api/tickets/${t.id}/claim`, { method: 'POST', token: tok.ann, body: {} })).status, 200);
    const clip = Buffer.alloc(700 * 1024); for (let i = 0; i < clip.length; i++) clip[i] = (i * 31 + 7) & 255;
    const sha = createHash('sha256').update(clip).digest('hex');
    const raw = (path, buf, headers) => fetch(base + path, { method: 'POST', headers, body: buf });
    const up = `/api/tickets/${t.id}/upload?name=${encodeURIComponent('final cut.mp4')}`;
    // who may not: nobody, a reporter, a seat that does not work the ticket, a browser from another page; and nothing is kept
    assert.equal((await raw(up, clip, { 'Content-Type': 'video/mp4' })).status, 401);
    assert.equal((await raw(up, clip, { Authorization: 'Bearer ' + drill, 'Content-Type': 'video/mp4' })).status, 403);
    const no = await raw(up, clip, { Authorization: 'Bearer ' + cat, 'Content-Type': 'video/mp4' });
    assert.equal(no.status, 403); assert.equal((await no.json()).code, 'role');
    assert.equal((await raw(up, clip, { Cookie: cookie, 'Content-Type': 'video/mp4' })).status, 403);
    assert.equal((await raw(`/api/tickets/T999/upload?name=x`, clip, { Authorization: 'Bearer ' + tok.ann, 'Content-Type': 'video/mp4' })).status, 404);
    assert.equal(existsSync(live) ? readdirSync(live).length : 0, 0);
    // larger than the board allows: refused before it is read, with the sizes said
    const big = await raw(up, Buffer.alloc(1024 * 1024 + 1, 1), { Authorization: 'Bearer ' + tok.ann, 'Content-Type': 'video/mp4' });
    assert.equal(big.status, 413); assert.match((await big.json()).message, /at most 1 MB on this board; this one is 2 MB/);
    // the worker sends it: one request, the raw bytes
    const r = await raw(up, clip, { Authorization: 'Bearer ' + tok.ann, 'Content-Type': 'video/mp4' });
    assert.equal(r.status, 200);
    const got = await r.json();
    assert.deepEqual(got.file, { name: 'final cut.mp4', type: 'video/mp4', size: clip.length, sha256: sha });
    assert.deepEqual(got.ticket.files.map((f) => [f.name, f.type, f.size, f.sha256, f.by]), [['final cut.mp4', 'video/mp4', clip.length, sha, 'ann']]);
    assert.deepEqual(readdirSync(live), [sha]); // on disk under its hash, nothing left over
    assert.ok(readFileSync(join(live, sha)).equals(clip));
    assert.equal(s.app.store.db.prepare('SELECT count(*) c FROM blobs').get().c, 0); // not in the database
    // all files together have a limit too
    const full = await raw(up, Buffer.alloc(900 * 1024, 2), { Authorization: 'Bearer ' + tok.ann, 'Content-Type': 'video/mp4' });
    assert.equal(full.status, 507); assert.equal((await full.json()).code, 'disk_full');
    // an upload that breaks off leaves nothing behind
    await new Promise((resolve) => {
      const q = request(base + up, { method: 'POST', headers: { Authorization: 'Bearer ' + tok.ann, 'Content-Type': 'video/mp4', 'Content-Length': 5000 } });
      q.on('error', () => {}); q.write(Buffer.alloc(1000, 3)); setTimeout(() => { q.destroy(); setTimeout(resolve, 150); }, 80);
    });
    assert.deepEqual(readdirSync(live), [sha]);
    assert.equal(s.app.S.tickets.get(t.id).files.length, 1);
    // served whole, as a video a browser will play in place
    const f = `/api/tickets/${t.id}/files/${sha}`;
    const whole = await call(f, { cookie });
    assert.deepEqual([whole.status, whole.headers.get('content-type'), whole.headers.get('accept-ranges'), whole.headers.get('content-length')], [200, 'video/mp4', 'bytes', String(clip.length)]);
    assert.match(whole.headers.get('content-disposition'), /^inline; filename="final cut\.mp4"$/);
    assert.ok(Buffer.from(await whole.arrayBuffer()).equals(clip));
    // asked for as a download: the same bytes and type, offered to keep; a piece of it still works
    const keep = await call(f + '?download=1', { cookie });
    assert.deepEqual([keep.status, keep.headers.get('content-type'), keep.headers.get('content-length')], [200, 'video/mp4', String(clip.length)]);
    assert.match(keep.headers.get('content-disposition'), /^attachment; filename="final cut\.mp4"$/);
    assert.ok(Buffer.from(await keep.arrayBuffer()).equals(clip));
    const keepPiece = await fetch(base + f + '?download=1', { headers: { Cookie: cookie, Range: 'bytes=10-19' } });
    assert.equal(keepPiece.status, 206); assert.ok(Buffer.from(await keepPiece.arrayBuffer()).equals(clip.subarray(10, 20)));
    assert.match((await call(f + '?download=0', { cookie })).headers.get('content-disposition'), /^inline/);
    // and in pieces, which is how a phone seeks
    const piece = async (range) => { const x = await fetch(base + f, { headers: { Cookie: cookie, Range: range } }); return { status: x.status, cr: x.headers.get('content-range'), body: Buffer.from(await x.arrayBuffer()) }; };
    let pc = await piece('bytes=100-199');
    assert.deepEqual([pc.status, pc.cr], [206, `bytes 100-199/${clip.length}`]); assert.ok(pc.body.equals(clip.subarray(100, 200)));
    pc = await piece('bytes=-50'); assert.equal(pc.status, 206); assert.ok(pc.body.equals(clip.subarray(clip.length - 50)));
    pc = await piece(`bytes=${clip.length - 100}-`); assert.equal(pc.cr, `bytes ${clip.length - 100}-${clip.length - 1}/${clip.length}`); assert.equal(pc.body.length, 100);
    pc = await piece('bytes=0-99999999'); assert.equal(pc.status, 206); assert.equal(pc.body.length, clip.length);
    for (const badRange of ['bytes=99999999-', 'bytes=abc', 'bytes=-', 'bytes=5-2']) { pc = await piece(badRange); assert.deepEqual([pc.status, pc.cr], [416, `bytes */${clip.length}`], badRange); }
    // a small file sent the older way sits in the database and is served in pieces just the same
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const small = (await (await call(`/api/tickets/${t.id}/attach`, { method: 'POST', token: tok.ann, body: { name: 'shot.png', type: 'image/png', data: png.toString('base64') } })).json()).ticket.files[1];
    const sp = await fetch(`${base}/api/tickets/${t.id}/files/${small.sha256}`, { headers: { Cookie: cookie, Range: 'bytes=1-3' } });
    assert.equal(sp.status, 206); assert.ok(Buffer.from(await sp.arrayBuffer()).equals(png.subarray(1, 4)));
    // what claims to be a page is only ever a download, from a browser on the board's own page
    const page = await raw(`/api/tickets/${t.id}/upload?name=evil.html`, Buffer.from('<script>alert(1)</script>'), { Cookie: cookie, Origin: PUBLIC, 'Content-Type': 'text/html' });
    assert.equal(page.status, 200);
    const ev = await call(`/api/tickets/${t.id}/files/${(await page.json()).file.sha256}`, { cookie });
    assert.equal(ev.headers.get('content-type'), 'application/octet-stream'); assert.match(ev.headers.get('content-disposition'), /^attachment/); assert.match(ev.headers.get('content-security-policy'), /sandbox/);
    // the worker says it is done: his card for it plays the video and shows the picture, and the page allows media from the board only
    assert.equal((await call(`/api/tickets/${t.id}/done`, { method: 'POST', token: tok.ann, body: { evidence: 'the final cut is attached' } })).status, 200);
    const home = await call('/', { cookie });
    assert.match(home.headers.get('content-security-policy'), /media-src 'self'/);
    const html = await home.text();
    assert.match(html, new RegExp(`<div class="files shown" aria-label="Files on this card"><span class="lab">\\d+ files?[^<]*</span><figure class="media"><video controls playsinline preload="metadata" src="/api/tickets/${t.id}/files/${sha}" aria-label="final cut\\.mp4"></video>`));
    assert.match(html, new RegExp(`<img src="/api/tickets/${t.id}/files/${small.sha256}" alt="shot\\.png"`));
    assert.match(html, new RegExp(`<span class="name">final cut\\.mp4</span> · 700 KB · from ann · <a class="tap" href="/api/tickets/${t.id}/files/${sha}\\?download=1" download>Download</a>`));
    assert.match(html, new RegExp(`<a class="tap" href="/api/tickets/${t.id}/files/${small.sha256}\\?download=1" download>Download</a>`));
    assert.match(await (await call('/t/' + t.id, { cookie })).text(), new RegExp(`<video controls playsinline preload="metadata" src="/api/tickets/${t.id}/files/${sha}"`));
    // the nightly copy holds it; a verify reads it from disk a piece at a time; a rotted copy is caught; a restore brings it back
    assert.equal(s.app.writeBackup().ok, true);
    const kept = join(dir, 'bk', 'files');
    assert.ok(readFileSync(join(kept, sha)).equals(clip));
    const text = readFileSync(join(dir, 'bk', readdirSync(join(dir, 'bk')).find((x) => x.endsWith('.jsonl'))), 'utf8');
    const read = (h) => (existsSync(join(kept, h)) ? { path: join(kept, h) } : null);
    const v = verifyBackup(text, { files: read });
    assert.equal(v.ok, true, v.reason); assert.deepEqual(v.files, { referenced: 3, bytes: clip.length + png.length + 25, checked: true });
    const fresh = openStore(':memory:');
    assert.equal(restoreBackup(text, fresh, { files: read }).ok, true);
    assert.equal(fresh.blobs.where(sha).size, clip.length); assert.ok(fresh.blobs.get(sha).equals(clip));
    writeFileSync(join(kept, sha), 'rotted');
    assert.match(verifyBackup(text, { files: read }).reason, /1 do not match their hash: final cut\.mp4/);
    assert.equal(s.app.writeBackup().ok, true); // the next nightly copy heals it
    assert.ok(readFileSync(join(kept, sha)).equals(clip));
    // the second machine pulls it with its reporter token
    const pulled = await call(`/api/backup/files/${sha}`, { token: drill });
    assert.equal(pulled.status, 200); assert.ok(Buffer.from(await pulled.arrayBuffer()).equals(clip));
    // the board says how much its files take
    const x = s.app.exceptions();
    assert.deepEqual([x.files.count, x.files.bytes, x.files.most], [3, clip.length + png.length + 25, 1024 * 1024]);
    // a file the seat named for a reader, with no ending, is kept under a name a phone can open
    const named = (await (await raw(`/api/tickets/${t.id}/upload?name=${encodeURIComponent('take A (v10)')}`, Buffer.from('not really a film'), { Authorization: 'Bearer ' + tok.ann, 'Content-Type': 'video/mp4' })).json()).file;
    assert.equal((await call(`/api/tickets/${t.id}/files/${named.sha256}?download=1`, { cookie })).headers.get('content-disposition'), 'attachment; filename="take A _v10_.mp4"');
  } finally { await s.close(); }
});

test('http: a page is told when the board changes; written text keeps its layout; a quiet note is marked', async () => {
  const { s, base, tok, call, signIn } = await boot();
  try {
    const { cookie } = await signIn();
    assert.equal((await call('/events')).status, 401);
    assert.equal((await call('/events', { token: tok.ann })).status, 403);
    const home = await (await call('/', { cookie })).text();
    const n0 = Number(/<main data-n="(\d+)">/.exec(home)[1]);
    assert.equal(n0, s.app.store.eventCount());
    const ac = new AbortController();
    const r = await fetch(base + '/events', { headers: { Cookie: cookie }, signal: ac.signal });
    assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /^text\/event-stream/);
    const reader = r.body.getReader(); const dec = new TextDecoder();
    const next = async () => dec.decode((await reader.read()).value);
    assert.equal(await next(), `retry: 3000\ndata: ${n0}\n\n`);
    const t = (await (await call('/api/tickets', { method: 'POST', token: tok.lead, body: { title: 'layout', project: 'alpha', worker: 'ann', check: { kind: 'human' } } })).json()).ticket;
    assert.equal(await next(), `data: ${n0 + 1}\n\n`); // the open line hears of the write
    ac.abort();
    assert.equal((await call(`/api/tickets/${t.id}/claim`, { method: 'POST', token: tok.ann, body: {} })).status, 200);
    assert.equal((await call(`/api/tickets/${t.id}/done`, { method: 'POST', token: tok.ann, body: { evidence: 'Two things:\n\n- the **first**\n* the `second` <i>\nand a last line' } })).status, 200);
    const page = await (await call('/', { cookie })).text();
    assert.match(page, /says:<\/span> Two things:<br><br>• the <b>first<\/b><br>• the <code>second<\/code> &lt;i&gt;<br>and a last line<\/p>/);
    assert.match(page, new RegExp(`<main data-n="${n0 + 3}">`));
    const tp = await (await call('/t/' + t.id, { cookie })).text();
    assert.match(tp, /<label class="hush"><input type="checkbox" id="hush"> No wake-up: do not wake any seat for what I do on this page<\/label>/);
    // a quiet note from him, sent the way the page sends it with the box ticked
    assert.equal((await call(`/api/tickets/${t.id}/note`, { method: 'POST', cookie, origin: PUBLIC, body: { text: 'only for\nthe record', quiet: true } })).status, 200);
    assert.match(await (await call('/t/' + t.id, { cookie })).text(), /you · quiet: no one was told<\/span><br>only for<br>the record<\/li>/);
    assert.equal(s.app.store.inbox.pending('ann').filter((i) => i.kind === 'said').length, 0);
  } finally { await s.close(); }
});

test('http: five things that came today show whole on his page, the newest first, and the rest wait folded under one line', async () => {
  const { s, tok, call, signIn } = await boot();
  try {
    const { cookie } = await signIn();
    for (let i = 1; i <= 7; i++) {
      const t = (await (await call('/api/tickets', { method: 'POST', token: tok.lead, body: { title: 'job ' + i, project: 'alpha', worker: 'lead' } })).json()).ticket;
      assert.equal((await call(`/api/tickets/${t.id}/claim`, { method: 'POST', token: tok.lead, body: {} })).status, 200);
      assert.equal((await call(`/api/tickets/${t.id}/ask`, { method: 'POST', token: tok.lead, body: { action: true, what: 'do thing ' + i } })).status, 200);
    }
    const page = await (await call('/', { cookie })).text();
    assert.match(page, /<h2>New today \(7\)<\/h2>/);
    const [whole, folded] = page.split('<details class="more" data-k="new-more"><summary>2 more from today</summary>');
    assert.ok(folded !== undefined, 'the fold is there');
    assert.deepEqual([7, 6, 5, 4, 3, 2, 1].map((i) => whole.includes('<h3>do thing ' + i + '</h3>')), [true, true, true, true, true, false, false]);
    assert.deepEqual([1, 2].map((i) => folded.includes('<h3>do thing ' + i + '</h3>')), [true, true]);
  } finally { await s.close(); }
});

test('http: every card has a No wake-up box and a way to add a file; a file added quietly wakes nobody', async () => {
  const { s, base, tok, call, signIn } = await boot();
  try {
    const { cookie } = await signIn();
    const t = (await (await call('/api/tickets', { method: 'POST', token: tok.lead, body: { title: 'a card', project: 'alpha', worker: 'ann', check: { kind: 'human' } } })).json()).ticket;
    assert.equal((await call(`/api/tickets/${t.id}/claim`, { method: 'POST', token: tok.ann, body: {} })).status, 200);
    assert.equal((await call(`/api/tickets/${t.id}/done`, { method: 'POST', token: tok.ann, body: { evidence: 'see it' } })).status, 200);
    const home = await (await call('/', { cookie })).text();
    assert.match(home, new RegExp(`<button type="button" class="quiet follow" data-attach="/api/tickets/${t.id}/upload">Add a picture or file</button><label class="hush"><input type="checkbox" class="hushbox"> No wake-up: do not wake ann for this</label>`));
    assert.doesNotMatch(home, /id="hush"/); // the short list has a box on each card, not one for the page
    const tp = await (await call('/t/' + t.id, { cookie })).text();
    assert.match(tp, new RegExp(`<div class="opts"><button type="button" class="quiet follow" data-attach="/api/tickets/${t.id}/upload">Add a picture or file</button></div>`));
    assert.equal((tp.match(/id="hush"/g) || []).length, 1);
    // a page with something to do on it carries the box; a page that only lists does not
    assert.match(await (await call('/grants', { cookie })).text(), /<main data-n="\d+"><label class="hush"><input type="checkbox" id="hush"> No wake-up: do not wake any seat for what I do on this page<\/label>/);
    assert.doesNotMatch(await (await call('/crew', { cookie })).text(), /id="hush"/);
    // he adds a file from the card the way the page does: the raw file, from the board's own page
    const before = s.app.store.inbox.pending('ann').length;
    const up = (name, q) => fetch(`${base}/api/tickets/${t.id}/upload?name=${encodeURIComponent(name)}${q}`, { method: 'POST', headers: { Cookie: cookie, Origin: PUBLIC, 'Content-Type': 'image/png' }, body: Buffer.from('89504e470d0a1a0a' + name.length.toString(16).padStart(2, '0'), 'hex') });
    assert.equal((await up('quiet.png', '&quiet=1')).status, 200);
    assert.equal(s.app.store.inbox.pending('ann').length, before); // quietly: the seat is not told
    assert.equal(s.app.store.eventsOf(t.id).at(-1).quiet, true);
    assert.equal((await up('aloud.png', '')).status, 200);
    assert.equal(s.app.store.inbox.pending('ann').length, before + 1); // aloud: the seat is told where to fetch it
    assert.equal(s.app.store.eventsOf(t.id).at(-1).quiet, undefined);
    assert.deepEqual(s.app.S.tickets.get(t.id).files.map((f) => [f.name, f.by]), [['quiet.png', 'boss'], ['aloud.png', 'boss']]);
  } finally { await s.close(); }
});

test('http: the Tickets page narrows by words, status, project and seat, with or without script', async () => {
  const { s, tok, call, signIn } = await boot();
  try {
    const { cookie } = await signIn();
    assert.equal(s.app.api({ name: 'boss', role: 'human' }, 'POST', '/api/projects', { name: 'beta' }).status, 200);
    const open = async (title, project, worker, check) => (await (await call('/api/tickets', { method: 'POST', token: tok.lead, body: { title, project, worker, ...(check ? { check } : {}) } })).json()).ticket.id;
    const pump = await open('fix the pump', 'alpha', 'ann', { kind: 'human' }); // done by ann: waits on him
    const gate = await open('paint the gate', 'alpha', 'ann'); // queued
    const manual = await open('Pump manual <draft>', 'beta', 'lead'); // being worked on by lead
    const fence = await open('old fence', 'beta', 'ann'); // canceled
    assert.equal((await call(`/api/tickets/${pump}/claim`, { method: 'POST', token: tok.ann, body: {} })).status, 200);
    assert.equal((await call(`/api/tickets/${pump}/done`, { method: 'POST', token: tok.ann, body: { evidence: 'it runs' } })).status, 200);
    assert.equal((await call(`/api/tickets/${manual}/claim`, { method: 'POST', token: tok.lead, body: {} })).status, 200);
    assert.equal((await call(`/api/tickets/${fence}/cancel`, { method: 'POST', token: tok.lead, body: { reason: 'the fence is gone' } })).status, 200);
    const page = async (q) => (await call('/tickets' + q, { cookie })).text();
    const ids = (html) => [...html.matchAll(/<li><span class="t"><a href="\/t\/(T\d+)">/g)].map((m) => m[1]).sort();
    const all = await page('');
    assert.deepEqual(ids(all), [pump, gate, manual, fence].sort());
    assert.match(all, /<h1>Tickets<\/h1>/);
    assert.match(all, /<p class="small muted count">4 tickets<\/p>/);
    // the form works without script: a plain GET with a button, and it is not a thing that wakes a seat
    assert.match(all, /<form method="get" action="\/tickets" class="card filters" data-auto>/);
    assert.match(all, /<button type="submit" class="go">Show<\/button>/);
    assert.doesNotMatch(all, /id="hush"/);
    assert.match(all, /<select id="f-p" name="project"><option value="">Any project<\/option><option value="alpha">alpha<\/option><option value="beta">beta<\/option><\/select>/);
    assert.match(all, /<select id="f-w" name="seat"><option value="">Any seat<\/option><option value="ann">ann<\/option><option value="lead">lead<\/option><\/select>/);
    // words: in the title, any case; or a ticket's number
    assert.deepEqual(ids(await page('?q=PUMP')), [pump, manual].sort());
    assert.deepEqual(ids(await page('?q=' + gate.toLowerCase())), [gate]);
    assert.deepEqual(ids(await page('?q=no+such+words')), []);
    assert.match(await page('?q=no+such+words'), /<p class="small muted count">0 of 4 tickets\. <a class="tap" href="\/tickets">Clear filters<\/a><\/p><p class="muted">Nothing matches\.<\/p>/);
    // status
    assert.deepEqual(ids(await page('?s=you')), [pump]);
    assert.deepEqual(ids(await page('?s=queued')), [gate]);
    assert.deepEqual(ids(await page('?s=work')), [manual]);
    assert.deepEqual(ids(await page('?s=check')), [pump]);
    assert.deepEqual(ids(await page('?s=closed')), [fence]);
    assert.deepEqual(ids(await page('?s=open')), [pump, gate, manual].sort());
    assert.deepEqual(ids(await page('?s=stuck')), []);
    assert.deepEqual(ids(await page('?s=not-a-status')), [pump, gate, manual, fence].sort()); // an unknown value narrows nothing
    // project and seat, and all of them together
    assert.deepEqual(ids(await page('?project=beta')), [manual, fence].sort());
    assert.deepEqual(ids(await page('?project=alpha')), [pump, gate].sort());
    assert.deepEqual(ids(await page('?project=')), [pump, gate, manual, fence].sort()); // the form sends an empty project for "any"
    assert.deepEqual(ids(await page('?seat=lead')), [manual]);
    assert.deepEqual(ids(await page('?q=pump&s=open&project=alpha&seat=ann')), [pump]);
    // the page remembers what he chose, and what he typed comes back escaped
    const kept = await page('?q=' + encodeURIComponent('<pump> "x"') + '&s=open&project=alpha&seat=ann');
    assert.match(kept, /<input id="f-q" type="text" name="q" value="&lt;pump&gt; &quot;x&quot;" maxlength="80"/);
    assert.match(kept, /<option value="open" selected>Open<\/option>/);
    assert.match(kept, /<option value="alpha" selected>alpha<\/option>/);
    assert.match(kept, /<option value="ann" selected>ann<\/option>/);
    assert.doesNotMatch(kept, /<pump>/);
    // a choice in a list sends the form by itself when script runs
    assert.match(all, /form\[data-auto\]/);
  } finally { await s.close(); }
});

test('http: a seat takes back its own ask; the one who had it is told, his card leaves his page, the ticket says so', async () => {
  const { s, base, tok, call, signIn } = await boot();
  try {
    const { cookie } = await signIn();
    const bob = s.app.store.tokens.mint('bob', 'seat');
    const rpc = async (token, name, args) => { const r = await (await fetch(base + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).json(); return { isError: r.result.isError, data: JSON.parse(r.result.content[0].text) }; };
    const t = (await (await call('/api/tickets', { method: 'POST', token: tok.lead, body: { title: 'upload the cut', project: 'alpha', worker: 'ann', check: { kind: 'human' } } })).json()).ticket;
    assert.equal((await call(`/api/tickets/${t.id}/claim`, { method: 'POST', token: tok.ann, body: {} })).status, 200);
    const back = (token, body) => call(`/api/tickets/${t.id}/withdraw`, { method: 'POST', token, body });
    // an ask still with the router: taken back over the API
    const a1 = (await (await call(`/api/tickets/${t.id}/ask`, { method: 'POST', token: tok.ann, body: { what: 'may I upload <b>it</b>?', options: ['Yes', 'No'] } })).json()).ticket.approval.id;
    assert.ok(s.app.store.inbox.pending('lead').some((m) => m.kind === 'triage'));
    assert.equal((await back(bob, { approval: a1, reason: 'not mine' })).status, 403); // another seat
    assert.equal((await back(tok.lead, { approval: a1, reason: 'I will sort it' })).status, 403); // the one it is with answers or passes it up
    assert.equal((await (await back(tok.ann, { approval: a1 })).json()).code, 'bad_request'); // it says why
    const done = await (await back(tok.ann, { approval: a1, reason: 'he already said yes to bob' })).json();
    assert.equal(done.ticket.state, 'claimed'); assert.equal(done.ticket.approval, null);
    assert.ok(s.app.store.inbox.pending('lead').some((m) => m.kind === 'withdrawn' && /ann took back the ask "may I upload <b>it<\/b>\?" \(ask A1\): "he already said yes to bob"\. It is off your list\./.test(m.text)));
    assert.equal(s.app.store.inbox.pending('ann').filter((m) => m.kind === 'withdrawn').length, 0); // the asker is not told what it just did
    // an ask that reached him: on his page, then gone, with no decision recorded
    const a2 = (await rpc(tok.ann, 'muster_ask', { id: t.id, what: 'publish it?', options: ['Yes', 'No'] })).data.ticket.approval.id;
    assert.equal((await rpc(tok.lead, 'muster_promote', { id: t.id, approval: a2, recommend: 'Yes', against: 'it cannot be unpublished' })).data.ticket.state, 'needs_human');
    assert.match(await (await call('/', { cookie })).text(), /<h3>publish it\?<\/h3>/);
    assert.equal((await rpc(tok.lead, 'muster_withdraw', { id: t.id, approval: a2, reason: 'I passed it up' })).data.code, 'role');
    const gone = await rpc(tok.ann, 'muster_withdraw', { id: t.id, approval: a2, reason: 'the page was taken down' });
    assert.ok(!gone.isError, JSON.stringify(gone.data)); assert.equal(gone.data.ticket.state, 'claimed');
    const home = await (await call('/', { cookie })).text();
    assert.doesNotMatch(home, /publish it\?/);
    assert.match(home, /Nothing waits on you/);
    assert.equal(s.app.S.tickets.get(t.id).decisions.length, 0);
    assert.deepEqual(s.app.S.tickets.get(t.id).withdrawn.map((w) => [w.approval, w.by, w.reason]), [[a1, 'ann', 'he already said yes to bob'], [a2, 'ann', 'the page was taken down']]);
    // the ticket's page keeps both asks and both reasons, escaped
    const page = await (await call('/t/' + t.id, { cookie })).text();
    assert.match(page, /took back its ask <a class="ref" href="\/t\/T1#A1">A1<\/a> \(may I upload &lt;b&gt;it&lt;\/b&gt;\?\): he already said yes to bob/);
    assert.match(page, /took back its ask <a class="ref" href="\/t\/T1#A2">A2<\/a> \(publish it\?\): the page was taken down/);
    // the work goes on: ann reports, and the count of asks taken back is in the numbers
    assert.equal((await call(`/api/tickets/${t.id}/done`, { method: 'POST', token: tok.ann, body: { evidence: 'uploaded' } })).status, 200);
    assert.equal(s.app.api({ name: 'boss', role: 'human' }, 'GET', '/api/stats?days=1').body.asks.takenBack, 2);
    // a backup that holds an ask taken back verifies, and says which rules wrote it
    const bk = s.app.api({ name: 'boss', role: 'human' }, 'GET', '/api/backup').text;
    assert.match(bk.split('\n')[0], new RegExp(`"rules":${RULES}`));
    const v = verifyBackup(bk);
    assert.equal(v.ok, true, v.reason);
    assert.equal((bk.match(/"kind":"withdraw_approval"/g) || []).length, 2);
    const fresh = openStore(':memory:');
    assert.equal(restoreBackup(bk, fresh).ok, true);
    assert.deepEqual(fresh.S.tickets.get(t.id).withdrawn, s.app.S.tickets.get(t.id).withdrawn);
  } finally { await s.close(); }
});

test('http: a card shows its ticket and ask numbers, a ticket or ask named in a note is a link to it, and a seat\'s files stand out', async () => {
  const { s, base, tok, call, signIn } = await boot();
  try {
    const { cookie } = await signIn();
    const post = (path, token, body) => call(path, { method: 'POST', token, body });
    const t = (await (await post('/api/tickets', tok.lead, { title: 'time the film', project: 'alpha', worker: 'ann', check: { kind: 'human' } })).json()).ticket;
    assert.equal((await post(`/api/tickets/${t.id}/claim`, tok.ann, {})).status, 200);
    // the seat puts a plain text file on the card, then asks
    const up = await fetch(`${base}/api/tickets/${t.id}/upload?name=${encodeURIComponent('reading copy.txt')}`, { method: 'POST', headers: { Authorization: 'Bearer ' + tok.ann, 'Content-Type': 'text/plain' }, body: 'Why does that star wink?\n' });
    assert.equal(up.status, 200);
    const sha = createHash('sha256').update('Why does that star wink?\n').digest('hex');
    const a = (await (await post(`/api/tickets/${t.id}/ask`, tok.ann, { what: 'use the long cut?', options: ['Yes', 'No'] })).json()).ticket.approval.id;
    assert.equal((await post(`/api/tickets/${t.id}/promote`, tok.lead, { approval: a, recommend: 'Yes', against: 'it runs nine minutes' })).status, 200);
    // a second ticket whose note names the first, its ask, and things that only look like names
    const u = (await (await post('/api/tickets', tok.lead, { title: 'the poster', project: 'alpha', worker: 'ann' })).json()).ticket;
    assert.equal((await post(`/api/tickets/${u.id}/claim`, tok.ann, {})).status, 200);
    const said = `See ${t.id} and ${a}; **${a}** again. Not T99 or A99, nor \`${t.id}\` in code, nor /t/${t.id}, nor B${t.id} or ${t.id}x or ${a}-2.`;
    assert.equal((await post(`/api/tickets/${u.id}/note`, tok.ann, { text: said })).status, 200);

    // his page: the card says which ticket and which ask it is, and can be landed on by the ask's number
    const home = await (await call('/', { cookie })).text();
    assert.match(home, new RegExp(`<article class="card yours" id="${a}" data-card data-kind="approval" data-approval="${a}"`));
    assert.match(home, new RegExp(`<a class="num" href="/t/${t.id}" aria-label="Ticket ${t.id}, ask ${a}">${t.id} · ask ${a}</a>`));
    // the seat's file is in a marked box that names who put it there, a button to open it on the board, and it comes before the case against
    const box = `<div class="files shown" aria-label="Files on this card"><span class="lab">1 file from ann</span><div class="file"><a class="open" href="/t/${t.id}/files/${sha}?back=${encodeURIComponent('/#' + a)}" data-file-view="1"><b>reading copy.txt</b><span class="small muted">text/plain · 25 B · from ann</span></a><a class="tap" href="/api/tickets/${t.id}/files/${sha}?download=1" download>Download</a></div></div>`;
    assert.ok(home.includes(box), 'the file box is on the card');
    assert.ok(home.indexOf(box) > home.indexOf('<h3>use the long cut?</h3>') && home.indexOf(box) < home.indexOf('<div class="against">'), 'the file sits under what is asked and above the case against');

    // the note: real names are links, an ask's link goes to its ticket at the ask; look-alikes stay text
    const page2 = await (await call('/t/' + u.id, { cookie })).text();
    const T = `<a class="ref" href="/t/${t.id}">${t.id}</a>`; const A = `<a class="ref" href="/t/${t.id}#${a}">${a}</a>`;
    assert.ok(page2.includes(`See ${T} and ${A}; <b>${A}</b> again. Not T99 or A99, nor <code>${t.id}</code> in code, nor /t/${t.id}, nor B${t.id} or ${t.id}x or ${a}-2.`), page2.slice(page2.indexOf('See '), page2.indexOf('See ') + 400));

    // the first ticket's page while the ask is open: the ask's card is where its number lands, and only there
    const open = await (await call('/t/' + t.id, { cookie })).text();
    assert.equal(open.split(`id="${a}"`).length - 1, 1);
    assert.match(open, new RegExp(`<article class="card yours" id="${a}"`));
    assert.match(open, new RegExp(`<p class="meta"><span class="num">${t.id}</span>.*<a href="#files">1 file</a></p>`));
    assert.match(open, new RegExp(`<section class="stack" id="files"><h2>Files \\(1\\)</h2><div class="files"><span class="lab">1 file from ann</span><div class="file">`));
    assert.ok(open.indexOf('id="files"') < open.indexOf('<dl class="kv">'), 'the files come before the facts');
    assert.match(open, new RegExp(`<br>attached <a class="ref" href="/t/${t.id}/files/${sha}\\?back=${encodeURIComponent(`/t/${t.id}#files`).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}" data-file-view="1">reading copy\\.txt</a> \\(25 B\\)</li>`));
    assert.match(open, new RegExp(`<br>asked the router \\(ask ${A.replace(/[/#]/g, '\\$&')}\\): use the long cut\\?</li>`));
    assert.match(open, new RegExp(`<br>took ask ${A.replace(/[/#]/g, '\\$&')} to you, recommending &quot;Yes&quot;</li>`));

    // he decides: the number now lands on the line where it was asked, and the decision names the ask
    assert.equal((await call(`/api/tickets/${t.id}/decide`, { method: 'POST', cookie, origin: PUBLIC, body: { approval: a, choice: 'Yes' } })).status, 200);
    const after = await (await call('/t/' + t.id, { cookie })).text();
    assert.equal(after.split(`id="${a}"`).length - 1, 1);
    assert.match(after, new RegExp(`<li id="${a}"><span class="small muted">`));
    assert.match(after, new RegExp(`<br>decided ask ${A.replace(/[/#]/g, '\\$&')}: Yes</li>`));

    // the list of tickets says which ones carry files
    const list = await (await call('/tickets', { cookie })).text();
    assert.match(list, new RegExp(`time the film</span>\\s*<span class="small muted">.* · 1 file</span>`));
    assert.doesNotMatch(list, new RegExp(`the poster</span>\\s*<span class="small muted">[^\\n]* file`));

    // an unknown ask or ticket is no page of its own and no link; the API says what it carries
    assert.equal((await (await call('/api/tickets/' + t.id, { token: tok.ann })).json()).ticket.fileCount, 1);
    assert.equal(s.app.refHref('A99'), null); assert.equal(s.app.refHref('T99'), null);
    assert.equal(s.app.refHref(a), `/t/${t.id}#${a}`); assert.equal(s.app.refHref(t.id), `/t/${t.id}`);
  } finally { await s.close(); }
});

test('samesite bounce: cross-site GET page retries once on this board without weakening Strict cookie (T475)', async () => {
  const { s, base, tok, call, form, signIn } = await boot();
  const rawGet = (rawPath, headers = {}) => new Promise((resolve, reject) => {
    const u = new URL(base);
    const req = request({ hostname: u.hostname, port: u.port, path: rawPath, method: 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
  try {
    const t = (await (await call('/api/tickets', { method: 'POST', token: tok.lead, body: { title: 'bridge target', project: 'alpha' } })).json()).ticket;
    const { cookie, raw } = await signIn();
    // 1. Cookie stays HttpOnly + SameSite=Strict
    assert.match(raw, /HttpOnly/);
    assert.match(raw, /SameSite=Strict/);

    // 2. Unauthenticated GET page bounces once to the same relative path with _r=1 and keeps location.hash
    const rHome = await call('/');
    assert.equal(rHome.status, 401);
    const homeHtml = await rHome.text();
    assert.match(homeHtml, /location\.replace\(u\.href\)/);
    assert.ok(homeHtml.includes('new URL("/?_r=1"+location.hash,location.origin)'));
    assert.ok(homeHtml.includes('<noscript><meta http-equiv="refresh" content="0;url=/?_r=1"></noscript>'));

    const rTicket = await call(`/t/${t.id}?tab=notes`);
    assert.equal(rTicket.status, 401);
    const ticketHtml = await rTicket.text();
    assert.ok(ticketHtml.includes(`"/t/${t.id}?tab=notes&_r=1"`));
    assert.ok(ticketHtml.includes(`content="0;url=/t/${t.id}?tab=notes&amp;_r=1"`));

    // 3. Once only: _r already present stops the loop when truly signed out
    for (const p of ['/?_r=1', `/t/${t.id}?tab=notes&_r=1`, '/?_r=0', '/?_r=']) {
      const r = await call(p);
      assert.equal(r.status, 401, p);
      const html = await r.text();
      assert.doesNotMatch(html, /location\.replace|http-equiv="refresh"/i, p);
    }

    // 4. Signed-in arrival on bounced URL strips _r cleanly via 303; direct address-bar GET stays 200
    const bounced = await call(`/t/${t.id}?tab=notes&_r=1`, { cookie });
    assert.equal(bounced.status, 303);
    assert.equal(bounced.headers.get('location'), `/t/${t.id}?tab=notes`);
    const bouncedHome = await call('/?_r=1', { cookie });
    assert.equal(bouncedHome.status, 303);
    assert.equal(bouncedHome.headers.get('location'), '/');
    const direct = await call(`/t/${t.id}`, { cookie });
    assert.equal(direct.status, 200);
    assert.match(await direct.text(), /bridge target/);

    // 5. Same path on this board only: protocol-relative, dot-segment, backslash, and script-breakout payloads cannot redirect off-board or inject script
    for (const bad of ['//evil.com/phish', '///evil.com/phish', '/\\evil.com/phish', '/.//evil.com/x', '/a/..//evil.com/x']) {
      const r = await rawGet(bad);
      assert.equal(r.status, 401, bad);
      assert.doesNotMatch(r.text, /location\.replace|http-equiv="refresh"|evil\.com/i, bad);
    }
    for (const badSignedIn of ['/.//evil.com/x?_r=1', '/a/..//evil.com/x?_r=1', '/%2e//evil.com?_r=1']) {
      const r = await rawGet(badSignedIn, { Cookie: cookie });
      assert.equal(r.status, 404, badSignedIn);
      assert.equal(r.headers.location, undefined, badSignedIn);
    }
    const xss = await call('/t/T1?x=%3C/script%3E%3Cscript%3Ealert(1)%3C/script%3E');
    assert.equal(xss.status, 401);
    const xssHtml = await xss.text();
    assert.ok(!xssHtml.includes('</script><script>alert(1)'), 'no script breakout');
    assert.ok(xssHtml.includes('u.origin===location.origin'), 'client-side same-origin guard');

    // 6. No change for /api, /signin, /events, any POST, seat tokens, or expired/bad session cookies
    const api = await call('/api/me');
    assert.equal(api.status, 401);
    assert.equal(api.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.doesNotMatch(await api.text(), /location\.replace|http-equiv="refresh"/i);

    const signinGet = await call('/signin?code=test');
    assert.equal(signinGet.status, 200);
    assert.doesNotMatch(await signinGet.text(), /location\.replace|http-equiv="refresh"/i);

    const signinPost = await form('once_bad');
    assert.equal(signinPost.status, 403);
    assert.doesNotMatch(await signinPost.text(), /location\.replace|http-equiv="refresh"/i);

    const ev = await call('/events');
    assert.equal(ev.status, 401);
    assert.doesNotMatch(await ev.text(), /location\.replace|http-equiv="refresh"/i);

    const postPage = await call(`/t/${t.id}`, { method: 'POST', body: {} });
    assert.equal(postPage.status, 405);
    assert.doesNotMatch(await postPage.text(), /location\.replace|http-equiv="refresh"/i);

    const seatPage = await call('/', { token: tok.ann });
    assert.equal(seatPage.status, 403);
    assert.doesNotMatch(await seatPage.text(), /<script|http-equiv="refresh"/i);

    const badCookie = await call('/', { cookie: 'muster_session=expired-token' });
    assert.equal(badCookie.status, 401);
    assert.doesNotMatch(await badCookie.text(), /location\.replace|http-equiv="refresh"/i);
  } finally { await s.close(); }
});

test('T497 http: an open page hears when the card on top changes, and its script opens the folds around a linked card', async () => {
  const { s, tok, call, signIn } = await boot();
  try {
    const { cookie } = await signIn();
    const t = (await (await call('/api/tickets', { method: 'POST', token: tok.lead, body: { title: 'a job', project: 'alpha', worker: 'lead' } })).json()).ticket;
    assert.equal((await call(`/api/tickets/${t.id}/claim`, { method: 'POST', token: tok.lead, body: {} })).status, 200);
    const id = (await (await call(`/api/tickets/${t.id}/ask`, { method: 'POST', token: tok.lead, body: { action: true, what: 'plug it in' } })).json()).ticket.approval.id;
    const read = async () => { const page = await (await call('/', { cookie })).text(); return { page, n: Number(/<main data-n="(\d+)">/.exec(page)[1]) }; };
    const before = await read(); assert.doesNotMatch(before.page, /id="next"/);
    assert.equal((await call('/api/next', { method: 'POST', token: tok.ann, body: { approval: id } })).status, 403);
    assert.equal((await call('/api/next', { method: 'POST', body: { approval: id } })).status, 401);
    assert.equal((await read()).n, before.n);
    assert.equal((await call('/api/next', { method: 'POST', token: tok.lead, body: { approval: id } })).status, 200);
    const after = await read(); assert.match(after.page, /id="next"/); assert.equal(after.n, before.n + 1, 'the page mark moves, so an open page draws itself again');

    // the opener, run as the page runs it, on a card inside two folds
    const src = after.page.match(/function toHash\(\)\{[\s\S]*?addEventListener\('hashchange',toHash\);toHash\(\);/)[0];
    const fold = (parentElement) => ({ tagName: 'DETAILS', open: false, parentElement });
    const outer = fold(null); const inner = fold({ tagName: 'DIV', parentElement: outer }); let scrolled = 0; const heard = [];
    const el = { parentElement: inner, scrollIntoView: () => { scrolled += 1; } };
    new Function('document', 'location', 'addEventListener', src)({ getElementById: (x) => (x === 'D12' ? el : null) }, { hash: '#D12' }, (n, f) => heard.push([n, f]));
    assert.deepEqual([inner.open, outer.open, scrolled, heard[0][0]], [true, true, 1, 'hashchange']);
  } finally { await s.close(); }
});
