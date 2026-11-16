import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeServer } from '../src/server.mjs';

async function boot() {
  const s = makeServer({ publicUrl: 'http://board.example' }, { log: () => {} });
  const a = await s.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${a.port}`;
  const tok = { lead: s.app.store.tokens.mint('lead', 'foreman'), ann: s.app.store.tokens.mint('ann', 'seat') };
  const call = (path, { method = 'GET', token, cookie, body, origin, type = 'application/json' } = {}) => fetch(base + path, {
    method, redirect: 'manual',
    headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(cookie ? { Cookie: cookie } : {}),
      ...(origin ? { Origin: origin } : {}), ...(body !== undefined ? { 'Content-Type': type } : {}) },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  const signIn = async () => {
    const code = s.app.store.human.signinCode('boss');
    const r = await call('/signin?code=' + code);
    assert.equal(r.status, 303);
    return { code, cookie: r.headers.get('set-cookie').split(';')[0], raw: r.headers.get('set-cookie') };
  };
  return { s, base, tok, call, signIn };
}

test('http: tokens, the sign-in cookie, same-origin writes, and pages only for the human', async () => {
  const { s, base, tok, call, signIn } = await boot();
  try {
    assert.equal((await call('/healthz')).status, 200);
    assert.equal((await call('/api/me')).status, 401);
    assert.equal((await call('/api/me', { token: 'mst_nope' })).status, 401);
    assert.equal((await (await call('/api/me', { token: tok.ann })).json()).name, 'ann');

    // writes are JSON only
    assert.equal((await call('/api/tickets', { method: 'POST', token: tok.lead, body: 'title=x', type: 'application/x-www-form-urlencoded' })).status, 415);
    assert.equal((await call('/api/tickets', { method: 'POST', token: tok.lead, body: '{nope' })).status, 400);
    assert.equal((await call('/api/tickets', { method: 'POST', token: tok.lead, body: { title: 'x'.repeat(300000) } })).status, 413);
    const opened = await (await call('/api/tickets', { method: 'POST', token: tok.lead, body: { title: 'first <script>alert(1)</script>', project: 'alpha', worker: 'ann', check: { kind: 'human' } } })).json();
    assert.equal(opened.ticket.id, 'T1');
    assert.equal((await call('/api/tickets/T1/claim', { method: 'POST', token: tok.ann, body: {} })).status, 200);
    assert.equal((await call('/api/tickets/T1/request-approval', { method: 'POST', token: tok.ann, body: { what: 'go?', options: ['Yes', 'No'], recommend: 'Yes' } })).status, 200);

    // pages: not for the signed-out, not for a seat token
    assert.equal((await call('/')).status, 401);
    assert.equal((await call('/', { token: tok.ann })).status, 403);

    // the one-time link
    const { code, cookie, raw } = await signIn();
    assert.match(raw, /HttpOnly/); assert.match(raw, /SameSite=Strict/);
    assert.equal((await call('/signin?code=' + code)).status, 403); // once only
    const home = await call('/', { cookie });
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.match(html, /1 thing waits on you/);
    assert.match(html, /go\?/);
    assert.ok(!html.includes('<script>alert(1)</script>')); // ticket text is escaped
    assert.match(home.headers.get('content-security-policy'), /default-src 'none'/);
    for (const p of ['/tickets', '/tickets?project=alpha', '/crew', '/grants', '/t/T1']) assert.equal((await call(p, { cookie })).status, 200, p);
    assert.match(await (await call('/t/T1', { cookie })).text(), /first &lt;script&gt;/);
    assert.equal((await call('/t/T99', { cookie })).status, 404);

    // a signed-in browser may only act from the board's own origin
    const decide = { approval: 'A1', choice: 'Yes', note: 'ok' };
    assert.equal((await call('/api/tickets/T1/decide', { method: 'POST', cookie, body: decide })).status, 403); // no Origin
    assert.equal((await call('/api/tickets/T1/decide', { method: 'POST', cookie, body: decide, origin: 'http://evil.example' })).status, 403);
    assert.equal((await call('/api/tickets/T1/decide', { method: 'POST', token: tok.ann, body: decide })).status, 403); // a seat cannot
    assert.equal((await call('/api/tickets/T1/decide', { method: 'POST', cookie, body: decide, origin: base })).status, 200);
    assert.equal(s.app.S.tickets.get('T1').state, 'claimed');
    assert.equal(s.app.S.tickets.get('T1').decisions[0].by, 'boss');

    // sign out ends the session
    assert.equal((await call('/api/signout', { method: 'POST', cookie, body: {}, origin: base })).status, 200);
    assert.equal((await call('/', { cookie })).status, 401);
  } finally { await s.close(); }
});

test('mcp: initialize, list tools, call them as the token\'s seat; no token, no tools', async () => {
  const { s, tok, call } = await boot();
  try {
    const rpc = async (token, msg) => { const r = await call('/mcp', { method: 'POST', token, body: msg }); return { status: r.status, body: r.status === 200 ? await r.json() : null }; };
    assert.equal((await rpc(null, { jsonrpc: '2.0', id: 1, method: 'initialize' })).status, 401);
    const init = await rpc(tok.ann, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
    assert.equal(init.body.result.serverInfo.name, 'muster');
    assert.equal(init.body.result.protocolVersion, '2025-03-26');
    assert.equal((await rpc(tok.ann, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    const list = await rpc(tok.ann, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.ok(list.body.result.tools.some((t) => t.name === 'muster_claim'));
    const callTool = async (token, name, args) => {
      const r = await rpc(token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args } });
      return { isError: r.body.result.isError, data: JSON.parse(r.body.result.content[0].text) };
    };
    assert.equal((await callTool(tok.ann, 'muster_open', { title: 'x' })).isError, true); // a seat cannot open
    assert.equal((await callTool(tok.lead, 'muster_open', { title: 'ship', worker: 'ann', check: { kind: 'human' } })).data.ticket.id, 'T1');
    assert.deepEqual((await callTool(tok.ann, 'muster_me', {})).data.claimable.map((t) => t.id), ['T1']);
    assert.equal((await callTool(tok.ann, 'muster_claim', { id: 'T1' })).data.ticket.state, 'claimed');
    const asked = await callTool(tok.ann, 'muster_ask', { id: 'T1', what: 'go?', options: ['y', 'n'], expiresInMinutes: 30 });
    assert.equal(asked.data.ticket.state, 'needs_human');
    assert.ok(asked.data.ticket.approval.expires > Date.now());
    assert.equal((await callTool(tok.lead, 'muster_decide', { id: 'T1', approval: 'A1', choice: 'y', grant: 'G1' })).isError, true); // no grant
    assert.equal((await rpc(tok.ann, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'nope' } })).body.error.code, -32602);
    const batch = await call('/mcp', { method: 'POST', token: tok.ann, body: [{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }] });
    assert.equal((await batch.json()).length, 2);
  } finally { await s.close(); }
});
