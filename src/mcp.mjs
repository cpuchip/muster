/* mcp.mjs: the board as MCP tools, so any agent that speaks MCP can use it. Stateless JSON-RPC over one HTTP
 * POST (the streamable HTTP transport without streaming). Every tool is a thin call into app.api() as the caller. */

const str = { type: 'string' };
const tool = (name, description, properties = {}, required = []) => ({ name, description, inputSchema: { type: 'object', properties, required } });

export const TOOLS = [
  tool('muster_me', 'Your tickets, the reviews waiting on you, and the tickets you could claim.'),
  tool('muster_ticket', 'One ticket with its whole event log.', { id: str }, ['id']),
  tool('muster_list', 'List tickets, optionally by state, project or worker; open=true for unfinished ones only.', { state: str, project: str, worker: str, open: { type: 'boolean' } }),
  tool('muster_claim', 'Claim a queued ticket (or take over a stale one). Starts your lease.', { id: str }, ['id']),
  tool('muster_heartbeat', 'Renew the lease on every ticket you hold. Call it at the end of a turn.', { vendor: str, box: str }),
  tool('muster_note', 'Add a progress note to a ticket you work or review.', { id: str, text: str }, ['id', 'text']),
  tool('muster_link', 'Attach a link (a commit, a PR, a page) to a ticket.', { id: str, url: str, label: str }, ['id', 'url']),
  tool('muster_ask', 'Ask the human to decide something on your ticket. It waits, without going stale, until decided.',
    { id: str, what: str, why: str, options: { type: 'array', items: str }, recommend: str, grantKind: str, expiresInMinutes: { type: 'number' } }, ['id', 'what', 'options']),
  tool('muster_block', 'Mark your ticket blocked, with the reason.', { id: str, reason: str }, ['id', 'reason']),
  tool('muster_unblock', 'Unblock your ticket.', { id: str }, ['id']),
  tool('muster_done', 'Say your ticket is done. It is finished only when its check passes; you cannot report that yourself.', { id: str, evidence: str }, ['id']),
  tool('muster_review', 'As the assigned reviewer, report whether a ticket passes, with evidence.', { id: str, pass: { type: 'boolean' }, evidence: str }, ['id', 'pass']),
  tool('muster_inbox', 'What the board has for you since you last acknowledged.'),
  tool('muster_inbox_ack', 'Acknowledge inbox items up to an id.', { upTo: { type: 'number' } }, ['upTo']),
  tool('muster_open', 'Foreman: open a ticket. check is {kind: commit|ci|review|human, ...}.',
    { title: str, why: str, project: str, worker: str, reviewer: str, check: { type: 'object' }, blockedBy: { type: 'array', items: str }, labels: { type: 'array', items: str } }, ['title']),
  tool('muster_set', 'Foreman: change a ticket\'s fields (worker, reviewer, check, title, why, project, labels, blockedBy).', { id: str, fields: { type: 'object' } }, ['id', 'fields']),
  tool('muster_decide', 'Foreman: decide an approval, only under a live grant of its kind. The human sees every such call.', { id: str, approval: str, choice: str, grant: str, note: str }, ['id', 'approval', 'choice', 'grant']),
  tool('muster_cancel', 'Foreman: cancel a ticket, with the reason.', { id: str, reason: str }, ['id']),
];

function call(app, actor, name, a = {}) {
  const P = (verb, body = {}) => app.api(actor, 'POST', `/api/tickets/${encodeURIComponent(a.id)}/${verb}`, body);
  switch (name) {
    case 'muster_me': return app.api(actor, 'GET', '/api/me');
    case 'muster_ticket': return app.api(actor, 'GET', `/api/tickets/${encodeURIComponent(a.id)}`);
    case 'muster_list': {
      const q = new URLSearchParams();
      for (const k of ['state', 'project', 'worker']) if (a[k]) q.set(k, a[k]);
      if (a.open) q.set('open', '1');
      return app.api(actor, 'GET', '/api/tickets?' + q.toString());
    }
    case 'muster_claim': return P('claim');
    case 'muster_heartbeat': return app.api(actor, 'POST', '/api/heartbeat', { vendor: a.vendor, box: a.box });
    case 'muster_note': return P('note', { text: a.text });
    case 'muster_link': return P('link', { url: a.url, label: a.label });
    case 'muster_ask': return P('request-approval', { what: a.what, why: a.why, options: a.options, recommend: a.recommend, grantKind: a.grantKind, expiresInMinutes: a.expiresInMinutes });
    case 'muster_block': return P('block', { reason: a.reason });
    case 'muster_unblock': return P('unblock');
    case 'muster_done': return P('done', { evidence: a.evidence });
    case 'muster_review': return P('check-result', { pass: a.pass, evidence: a.evidence });
    case 'muster_inbox': return app.api(actor, 'GET', '/api/inbox');
    case 'muster_inbox_ack': return app.api(actor, 'POST', '/api/inbox/ack', { upTo: a.upTo });
    case 'muster_open': return app.api(actor, 'POST', '/api/tickets', a);
    case 'muster_set': return P('set', { fields: a.fields });
    case 'muster_decide': return P('decide', { approval: a.approval, choice: a.choice, grant: a.grant, note: a.note });
    case 'muster_cancel': return P('cancel', { reason: a.reason });
    default: return null;
  }
}

/* handle(app, actor, message) -> a JSON-RPC response object, or null for a notification. */
export function handle(app, actor, msg) {
  const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id: msg.id ?? null, error: { code, message } });
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'not a JSON-RPC 2.0 request');
  if (msg.id === undefined) return null; // notifications (initialized, cancelled) need no answer
  switch (msg.method) {
    case 'initialize':
      return reply({ protocolVersion: (msg.params && msg.params.protocolVersion) || '2025-06-18', capabilities: { tools: {} },
        serverInfo: { name: 'muster', version: '0.1.0' },
        instructions: 'A board for agent crews. Start with muster_me. A ticket is finished only when its check passes; you never report your own. To ask the human, use muster_ask and keep working on something else.' });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: TOOLS });
    case 'tools/call': {
      const name = msg.params && msg.params.name;
      const r = call(app, actor, name, (msg.params && msg.params.arguments) || {});
      if (!r) return fail(-32602, `no tool ${name}`);
      return reply({ content: [{ type: 'text', text: JSON.stringify(r.body) }], isError: r.status !== 200 });
    }
    default: return fail(-32601, `no method ${msg.method}`);
  }
}
