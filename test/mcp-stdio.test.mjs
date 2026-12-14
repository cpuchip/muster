import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BRIDGE = fileURLToPath(new URL('../scripts/mcp-stdio.mjs', import.meta.url));

/* a fake board: answers a request whose Bearer token is right, 202 for a notification, 401 otherwise */
function fakeBoard(good) {
  const seen = [];
  const srv = createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      seen.push(req.headers.authorization || '');
      if (req.headers.authorization !== 'Bearer ' + good) { res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'bad token' } })); }
      const m = JSON.parse(b);
      if (m.id === undefined) { res.writeHead(202); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { echo: m.method } }));
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, seen, url: `http://127.0.0.1:${srv.address().port}` })));
}

function talk(env, lines) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [BRIDGE], { env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT || '', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', () => resolve({ out: out.split('\n').filter(Boolean).map((l) => JSON.parse(l)), err }));
    p.stdin.end(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  });
}

test('the stdio bridge: the seat\'s own token from its own file, answers in order, nothing for a notification, and a seat with no token never borrows one', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mcp-stdio-'));
  mkdirSync(join(home, '.muster'));
  writeFileSync(join(home, '.muster', 'agy-a-token'), 'TOKEN-A\n');
  writeFileSync(join(home, '.muster', 'agy-b-token'), 'TOKEN-B\n');
  const { srv, seen, url } = await fakeBoard('TOKEN-A');
  try {
    const env = { MUSTER_URL: url, HOME: home, USERPROFILE: home };
    const msgs = [{ jsonrpc: '2.0', id: 1, method: 'initialize' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }];
    const a = await talk({ ...env, CHILLACKS_AGENT: 'agy-a' }, msgs);
    assert.deepEqual(a.out, [{ jsonrpc: '2.0', id: 1, result: { echo: 'initialize' } }, { jsonrpc: '2.0', id: 2, result: { echo: 'tools/list' } }]);
    assert.ok(seen.every((h) => h === 'Bearer TOKEN-A'), 'every request carried agy-a\'s own token');
    assert.ok(!a.err.includes('TOKEN'), 'the token is never printed');
    // a seat with no token file: an error for each request, and nothing sent to the board
    const before = seen.length;
    const c = await talk({ ...env, CHILLACKS_AGENT: 'agy-c' }, msgs);
    assert.deepEqual(c.out.map((m) => [m.id, m.error && m.error.message]), [[1, 'no board token for agy-c on this box'], [2, 'no board token for agy-c on this box']]);
    assert.equal(seen.length, before, 'nothing reached the board');
    // MUSTER_SEAT wins over CHILLACKS_AGENT; a wrong token is the board's 401, passed through
    const b = await talk({ ...env, CHILLACKS_AGENT: 'agy-a', MUSTER_SEAT: 'agy-b' }, [msgs[0]]);
    assert.equal(seen.at(-1), 'Bearer TOKEN-B');
    assert.equal(b.out[0].error.message, 'bad token');
    // no seat at all
    const n = await talk({ ...env }, [msgs[0]]);
    assert.match(n.out[0].error.message, /no seat/);
  } finally { srv.close(); }
});

test('the stdio bridge: the board address from MUSTER_URL, else ~/.muster/url, else an error with nothing sent', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mcp-stdio-'));
  mkdirSync(join(home, '.muster'));
  writeFileSync(join(home, '.muster', 'agy-a-token'), 'TOKEN-A\n');
  const { srv, seen, url } = await fakeBoard('TOKEN-A');
  try {
    const env = { HOME: home, USERPROFILE: home, CHILLACKS_AGENT: 'agy-a' };
    const msg = [{ jsonrpc: '2.0', id: 1, method: 'initialize' }];
    // neither: an error, and the board never hears of it
    const none = await talk(env, msg);
    assert.match(none.out[0].error.message, /no board address/);
    assert.equal(seen.length, 0);
    // the file alone
    writeFileSync(join(home, '.muster', 'url'), url + '/\n');
    const file = await talk(env, msg);
    assert.deepEqual(file.out, [{ jsonrpc: '2.0', id: 1, result: { echo: 'initialize' } }]);
    assert.equal(seen.length, 1);
    // MUSTER_URL wins over the file
    writeFileSync(join(home, '.muster', 'url'), 'http://127.0.0.1:9/\n');
    const both = await talk({ ...env, MUSTER_URL: url }, msg);
    assert.deepEqual(both.out, [{ jsonrpc: '2.0', id: 1, result: { echo: 'initialize' } }]);
    assert.equal(seen.length, 2);
  } finally { srv.close(); }
});
