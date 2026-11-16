/* server.mjs: HTTP on top of app.mjs.
 *
 * Who is calling: a seat sends its token as `Authorization: Bearer`; the human carries a session cookie he got
 * from a one-time sign-in link. A cookie request that changes anything must be same-origin JSON, so no other
 * site can act with his session. Pages are for the human; seats use /api and /mcp.
 */
import { createServer } from 'node:http';
import { makeApp } from './app.mjs';
import * as views from './views.mjs';
import { handle as mcpHandle } from './mcp.mjs';

const MAX_BODY = 256 * 1024;
const MAX_UPLOAD = 96 * 1024 * 1024; // ten files of 8 MB in base64, with room
const COOKIE = 'muster_session';

function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) { try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* not ours */ } }
  }
  return out;
}

function readBody(req, MAX = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0; let chunks = [];
    // past the limit the rest is read and thrown away, so the caller gets a 413 and not a dropped socket;
    // far past it, the socket is dropped
    req.on('data', (c) => { size += c.length; if (size > MAX) { chunks = null; if (size > 32 * MAX) req.destroy(); } else if (chunks) chunks.push(c); });
    req.on('end', () => (chunks ? resolve(Buffer.concat(chunks).toString('utf8')) : reject(Object.assign(new Error('body too large'), { status: 413 }))));
    req.on('error', reject);
  });
}

export function makeServer(cfg = {}, deps = {}) {
  const app = deps.app || makeApp(cfg, deps);
  const now = deps.now || (() => Date.now());
  const secure = String(cfg.publicUrl || '').startsWith('https:');
  let publicOrigin = null;
  try { publicOrigin = cfg.publicUrl ? new URL(cfg.publicUrl).origin : null; } catch { publicOrigin = null; }

  const send = (res, status, body, headers = {}) => {
    const isText = typeof body === 'string';
    res.writeHead(status, { 'Content-Type': isText ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      ...(isText ? { 'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" } : {}),
      ...headers });
    res.end(isText ? body : JSON.stringify(body));
  };

  function whoIs(req) {
    const auth = String(req.headers.authorization || '');
    if (auth.startsWith('Bearer ')) return { actor: app.store.tokens.verify(auth.slice(7).trim()), via: 'token' };
    const s = cookies(req)[COOKIE];
    if (s) return { actor: app.store.human.verify(s, now()), via: 'cookie' };
    return { actor: null, via: null };
  }

  /* a browser's Origin must be the board's own: the configured public address when there is one, and
   * otherwise exactly the scheme and host this request came to */
  const sameOrigin = (req) => {
    const origin = req.headers.origin;
    if (typeof origin !== 'string' || !origin) return false;
    if (publicOrigin) return origin === publicOrigin;
    return origin === `${secure ? 'https' : 'http'}://${req.headers.host}`;
  };

  async function onRequest(req, res) {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { return send(res, 400, { ok: false, code: 'bad_request', message: 'bad address' }); }
    const path = url.pathname;
    if (path === '/healthz') return send(res, 200, { ok: true });

    if (path === '/signin') {
      // the link only shows a button; the code is spent by the POST the button makes, so a link preview
      // or a server that fetches addresses it sees cannot use it up or sign in with it
      if (req.method === 'GET') return send(res, 200, views.signinConfirm(url.searchParams.get('code') || ''));
      if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'bad_method', message: 'GET or POST' });
      let code = '';
      try { code = new URLSearchParams(await readBody(req)).get('code') || ''; } catch (err) { return send(res, err.status || 400, views.signedOut('That did not arrive whole. Open the link again.')); }
      const got = app.store.human.redeem(code, now());
      if (!got) return send(res, 403, views.signedOut('That link was already used or has expired. Ask for a new one.'));
      const maxAge = Math.floor((got.expires - now()) / 1000);
      return send(res, 303, '', { Location: '/', 'Set-Cookie': `${COOKIE}=${got.session}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}` });
    }

    const { actor, via } = whoIs(req);
    const changing = req.method !== 'GET' && req.method !== 'HEAD';
    let body = {};
    if (changing) {
      if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return send(res, 415, { ok: false, code: 'json_only', message: 'send JSON' });
      if (via === 'cookie' && !sameOrigin(req)) return send(res, 403, { ok: false, code: 'cross_origin', message: 'a signed-in browser may only act from the board\'s own pages' });
      // only the two routes that carry files take a large body
      const big = path === '/api/intake' || /^\/api\/tickets\/[^/]+\/attach$/.test(path);
      try { const raw = await readBody(req, big ? MAX_UPLOAD : MAX_BODY); body = raw ? JSON.parse(raw) : {}; } catch (err) {
        return send(res, err.status || 400, { ok: false, code: 'bad_json', message: err.status ? err.message : 'the body is not JSON' });
      }
      if (body === null || typeof body !== 'object') return send(res, 400, { ok: false, code: 'bad_json', message: 'the body must be a JSON object' });
    }

    if (path === '/mcp') {
      if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'post_only', message: 'POST JSON-RPC here' }, { Allow: 'POST' });
      if (!actor || via !== 'token') return send(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'send a seat token as a Bearer token' } });
      const many = Array.isArray(body);
      if (many && (body.length === 0 || body.length > 50)) return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'a batch holds 1 to 50 requests' } });
      const answers = (many ? body : [body]).map((m) => mcpHandle(app, actor, m)).filter(Boolean);
      if (!answers.length) { res.writeHead(202); return res.end(); }
      return send(res, 200, many ? answers : answers[0]);
    }

    if (path.startsWith('/api/')) {
      if (path === '/api/signout' && req.method === 'POST') {
        if (actor && actor.role === 'human') app.store.human.signOutAll(actor.name);
        return send(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` });
      }
      const r = app.api(actor, req.method, path + url.search, body);
      if (r.bytes !== undefined) {
        // a file is served as itself only if it is a plain image; anything else is a download, never a page
        const img = /^image\/(png|jpeg|gif|webp)$/.test(r.type);
        res.writeHead(200, { 'Content-Type': img ? r.type : 'application/octet-stream', 'Content-Length': r.bytes.length, 'Cache-Control': 'private, max-age=3600',
          'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox",
          'Content-Disposition': `${img ? 'inline' : 'attachment'}; filename="${String(r.name).replace(/[^A-Za-z0-9._ -]/g, '_')}"` });
        return res.end(r.bytes);
      }
      if (r.text !== undefined) { res.writeHead(r.status, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(r.text); }
      return send(res, r.status, r.body);
    }

    // pages: the human's
    if (req.method !== 'GET') return send(res, 405, { ok: false, code: 'get_only', message: 'pages are read with GET' });
    if (!actor || actor.role !== 'human') return send(res, actor ? 403 : 401, views.signedOut(actor ? 'Pages are for the human. Seats use /api and /mcp.' : ''));
    const x = app.exceptions();
    if (path === '/') return send(res, 200, views.home(x, actor));
    if (path === '/new') return send(res, 200, views.intake(app.intakeNames(), actor));
    if (path === '/crew') return send(res, 200, views.crew(x, actor));
    if (path === '/p') return send(res, 200, views.projects(x, actor));
    if (path.startsWith('/p/') || path.startsWith('/s/')) {
      let name = '';
      try { name = decodeURIComponent(path.slice(3)); } catch { name = ''; }
      const v = path.startsWith('/p/') ? app.projectView(name) : app.seatView(name);
      if (!v) return send(res, 404, views.signedOut(path.startsWith('/p/') ? 'No such project.' : 'No such seat.'));
      return send(res, 200, path.startsWith('/p/') ? views.project(v, actor) : views.seat(v, actor));
    }
    if (path === '/grants') return send(res, 200, views.grants([...app.S.grants.values()], now(), actor, [...app.S.projects.values()]));
    if (path === '/tickets') {
      const project = url.searchParams.get('project');
      let list = [...app.S.tickets.values()].map((t) => app.brief(t));
      if (project !== null) list = list.filter((t) => (t.project || '') === project);
      return send(res, 200, views.tickets(list, now(), project === null ? '' : (project || 'no project'), actor));
    }
    if (path.startsWith('/t/')) {
      let id = '';
      try { id = decodeURIComponent(path.slice(3)); } catch { id = ''; }
      const t = app.S.tickets.get(id);
      if (!t) return send(res, 404, views.signedOut('No such ticket.'));
      return send(res, 200, views.ticket(app.card(t), app.store.eventsOf(t.id), now(), actor));
    }
    return send(res, 404, views.signedOut('No such page.'));
  }

  const handler = (req, res) => {
    onRequest(req, res).catch((err) => {
      (deps.log || console.error)('request failed: ' + (err && err.stack || err));
      if (!res.headersSent) send(res, 500, { ok: false, code: 'server', message: 'the board hit an error' });
    });
  };
  const server = createServer(handler);
  const more = []; // one listener per extra address, all serving the same board
  let timer = null;
  const open = (srv, port, host) => new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(port, host, () => { srv.off('error', reject); resolve(srv.address()); }); });
  return {
    app, server,
    /* `bind` is one address or a list of them (say, a mesh address and a LAN address): each named address is
     * listened on and no other, so the board is reachable by more than one road without opening every interface. */
    async listen(port = cfg.port ?? 8150, host = cfg.bind || '127.0.0.1') {
      const hosts = (Array.isArray(host) ? host : [host]).filter((h) => typeof h === 'string' && h);
      if (!hosts.length) throw new Error('bind names no address');
      const first = await open(server, port, hosts[0]);
      const addresses = [first];
      for (const h of hosts.slice(1)) { const s = createServer(handler); more.push(s); addresses.push(await open(s, first.port, h)); }
      timer = setInterval(() => app.tick().catch((e) => (deps.log || console.error)('tick failed: ' + e.message)), (cfg.tickSeconds || 20) * 1000);
      timer.unref();
      return { ...first, addresses };
    },
    close() {
      if (timer) clearInterval(timer);
      const shut = (s) => new Promise((r) => s.close(() => r()));
      return Promise.all([server, ...more].map(shut)).then(() => { app.store.close(); });
    },
  };
}
