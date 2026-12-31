import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createHash } from 'node:crypto';
import {
  appendFileSync, closeSync, mkdtempSync, mkdirSync, openSync,
  renameSync, rmSync, truncateSync, writeFileSync, writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeServer } from '../src/server.mjs';

const HUMAN = { name: 'owner1', role: 'human' };
const LEAD = { name: 'bob', role: 'foreman' };
const WORKER = { name: 'alice', role: 'seat' };
const REVIEWER = { name: 'cora', role: 'seat' };

// Large enough to outlive loopback socket buffers when the reader pauses mid-response,
// while staying below the 8 MiB theme image cap.
const IMG_SIZE = 6_000_000;
const AUD_SIZE = 6_000_000;
const CSS_SIZE = 200_000;

function mkPng(n, fillByte) {
  const b = Buffer.allocUnsafe(n);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  b.fill(fillByte, 8);
  return b;
}

function mkMp3(n, fillByte) {
  const b = Buffer.allocUnsafe(n);
  b.set([0x49, 0x44, 0x33], 0);
  b.fill(fillByte, 3);
  return b;
}

function mkCss(n, fillChar) {
  const b = Buffer.allocUnsafe(n);
  b.write('/*', 0);
  b.fill(fillChar.charCodeAt(0), 2, n - 2);
  b.write('*/', n - 2);
  return b;
}

function writeInPlace(file, buf) {
  const fd = openSync(file, 'r+');
  try {
    let off = 0;
    while (off < buf.length) {
      off += writeSync(fd, buf, off, buf.length - off, off);
    }
  } finally {
    closeSync(fd);
  }
}

function countByte(buf, val) {
  let n = 0;
  for (let i = 0; i < buf.length; i++) if (buf[i] === val) n++;
  return n;
}

function slowReadKeepAlive(port, path, cookie, { onFirstChunk, extraHeaders = '', timeoutMs = 2000 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    const chunks = [];
    let total = 0;
    let mutated = false;
    let headerEnd = -1;
    let contentLength = -1;
    let statusLine = '';
    let healthzSent = false;
    let closedByPeer = false;
    let closedError = null;
    let timedOut = false;
    const t0 = Date.now();
    let timer = null;

    const finish = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      sock.destroy();
      const all = Buffer.concat(chunks, total);
      const head = headerEnd >= 0 ? all.subarray(0, headerEnd).toString('latin1') : '';
      const rawAfterHeaders = headerEnd >= 0 ? all.subarray(headerEnd) : Buffer.alloc(0);
      const body = contentLength >= 0 ? rawAfterHeaders.subarray(0, contentLength) : rawAfterHeaders;
      const trailing = contentLength >= 0 && rawAfterHeaders.length > contentLength
        ? rawAfterHeaders.subarray(contentLength)
        : Buffer.alloc(0);
      resolve({
        statusLine,
        head,
        contentLength,
        bytesAfterHeaders: rawAfterHeaders.length,
        body,
        trailing,
        closedByPeer,
        closedError,
        timedOut,
        elapsedMs: Date.now() - t0,
      });
    };

    const armTimer = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timedOut = true; finish(); }, timeoutMs);
    };

    sock.on('connect', () => {
      armTimer();
      sock.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: ${cookie}\r\n${extraHeaders}\r\n`);
    });

    sock.on('data', (chunk) => {
      chunks.push(chunk);
      total += chunk.length;
      if (headerEnd < 0) {
        const cur = Buffer.concat(chunks, total);
        const idx = cur.indexOf('\r\n\r\n');
        if (idx >= 0) {
          headerEnd = idx + 4;
          const headStr = cur.subarray(0, idx).toString('latin1');
          statusLine = headStr.split('\r\n')[0];
          const m = /^content-length:\s*(\d+)$/im.exec(headStr);
          if (m) contentLength = Number(m[1]);
        }
      }
      if (!mutated && headerEnd >= 0) {
        mutated = true;
        sock.pause();
        setTimeout(() => {
          try {
            if (onFirstChunk) onFirstChunk();
          } catch (err) {
            if (timer) clearTimeout(timer);
            sock.destroy();
            reject(err);
            return;
          }
          sock.resume();
        }, 120);
        return;
      }
      if (headerEnd >= 0 && contentLength >= 0 && !healthzSent && (total - headerEnd) >= contentLength) {
        healthzSent = true;
        sock.write(`GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
      }
    });

    sock.on('end', () => { closedByPeer = true; finish(); });
    sock.on('error', (err) => { closedError = err.code || err.message; finish(); });
  });
}

async function setupBoardWithAssets() {
  const root = mkdtempSync(join(tmpdir(), 'muster-asset-len-'));
  const themeDir = join(root, 'theme');
  const seatsDir = join(themeDir, 'seats');
  mkdirSync(seatsDir, { recursive: true });

  const portraitFile = join(seatsDir, 'alice.png');
  const backdropFile = join(themeDir, 'backdrop.png');
  const styleFile = join(themeDir, 'style.css');
  writeFileSync(portraitFile, mkPng(IMG_SIZE, 1));
  writeFileSync(backdropFile, mkPng(IMG_SIZE, 1));
  writeFileSync(styleFile, mkCss(CSS_SIZE, 'a'));

  const dbPath = join(root, 'board.db');
  const srv = makeServer({ db: dbPath, theme_dir: themeDir });
  const app = srv.app;
  app.store.tokens.mint(LEAD.name, 'foreman');
  app.store.tokens.mint(WORKER.name, 'seat');
  app.store.tokens.mint(REVIEWER.name, 'seat');
  assert.equal(app.api(HUMAN, 'POST', '/api/projects', { name: 'Ops', lead: LEAD.name }).status, 200);

  const audBuf = mkMp3(AUD_SIZE, 1);
  const audSha = createHash('sha256').update(audBuf).digest('hex');
  const tmpAud = app.store.blobs.tmp();
  writeFileSync(tmpAud, audBuf);
  const audioFile = app.store.blobs.adopt(tmpAud, audSha);

  const opened = app.api(LEAD, 'POST', '/api/tickets', {
    title: 'Daily report',
    why: 'audio streaming check',
    project: 'Ops',
    labels: ['crew-report'],
    worker: WORKER.name,
    reviewer: REVIEWER.name,
    check: { kind: 'review' },
  });
  assert.equal(opened.status, 200);
  const tid = opened.body.ticket.id;
  assert.equal(app.api(WORKER, 'POST', `/api/tickets/${tid}/claim`, {}).status, 200);
  assert.equal(app.attachUpload(WORKER, tid, { name: 'report.mp3', type: 'audio/mpeg', size: AUD_SIZE, sha256: audSha }).status, 200);
  const repJson = JSON.stringify({
    day: '2026-12-28',
    title: 'Daily',
    report: [{ seat: WORKER.name, text: 'All clear.' }],
    audio: { seconds: 60, sha256: audSha },
  });
  const jr = app.api(WORKER, 'POST', `/api/tickets/${tid}/attach`, {
    name: 'report.json',
    type: 'application/json',
    data: Buffer.from(repJson).toString('base64'),
  });
  assert.equal(jr.status, 200);
  const jsonSha = jr.body.ticket.files.at(-1).sha256;
  assert.equal(app.api(WORKER, 'POST', `/api/tickets/${tid}/done`, { evidence: 'attached' }).status, 200);
  assert.equal(app.api(REVIEWER, 'POST', `/api/tickets/${tid}/check-result`, { pass: true, method: 'read', evidence: `ok\ncrew-report-json: ${jsonSha}` }).status, 200);

  const { port } = await srv.listen(0, '127.0.0.1');
  const signin = await fetch(`http://127.0.0.1:${port}/signin`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `code=${encodeURIComponent(app.store.human.signinCode(HUMAN.name))}`,
  });
  assert.equal(signin.status, 303);
  const cookie = /muster_session=[^;]+/.exec(signin.headers.get('set-cookie'))[0];

  return {
    root,
    themeDir,
    portraitFile,
    backdropFile,
    styleFile,
    audioFile,
    audSha,
    tid,
    srv,
    port,
    cookie,
    async cleanup() {
      srv.server?.closeAllConnections?.();
      await srv.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('theme assets send whole buffered bytes with exact Content-Length during slow-read mutations', async (t) => {
  const ctx = await setupBoardWithAssets();
  try {
    for (const [label, path, file] of [
      ['portrait', '/theme/seats/alice', ctx.portraitFile],
      ['backdrop', '/theme/backdrop', ctx.backdropFile],
    ]) {
      await t.test(`${label}: file grew during slow read`, async () => {
        writeFileSync(file, mkPng(IMG_SIZE, 1));
        const r = await slowReadKeepAlive(ctx.port, path, ctx.cookie, {
          onFirstChunk: () => appendFileSync(file, Buffer.alloc(400_000, 2)),
        });
        assert.equal(r.timedOut, false);
        assert.equal(r.statusLine, 'HTTP/1.1 200 OK');
        assert.equal(r.contentLength, IMG_SIZE);
        assert.equal(r.body.length, IMG_SIZE);
        assert.equal(countByte(r.body, 1), IMG_SIZE - 8);
        assert.equal(countByte(r.body, 2), 0);
        assert.match(r.trailing.toString('latin1'), /^HTTP\/1\.1 200 OK\r\n[\s\S]*\{"ok":true\}/);
      });

      await t.test(`${label}: file got shorter during slow read`, async () => {
        writeFileSync(file, mkPng(IMG_SIZE, 1));
        const r = await slowReadKeepAlive(ctx.port, path, ctx.cookie, {
          onFirstChunk: () => truncateSync(file, 1_000_000),
        });
        assert.equal(r.timedOut, false);
        assert.equal(r.contentLength, IMG_SIZE);
        assert.equal(r.body.length, IMG_SIZE);
        assert.equal(countByte(r.body, 1), IMG_SIZE - 8);
        assert.match(r.trailing.toString('latin1'), /^HTTP\/1\.1 200 OK\r\n[\s\S]*\{"ok":true\}/);
      });

      await t.test(`${label}: file overwritten in place during slow read`, async () => {
        writeFileSync(file, mkPng(IMG_SIZE, 1));
        const r = await slowReadKeepAlive(ctx.port, path, ctx.cookie, {
          onFirstChunk: () => writeInPlace(file, mkPng(IMG_SIZE, 2)),
        });
        assert.equal(r.timedOut, false);
        assert.equal(r.contentLength, IMG_SIZE);
        assert.equal(r.body.length, IMG_SIZE);
        assert.equal(countByte(r.body, 1), IMG_SIZE - 8);
        assert.equal(countByte(r.body, 2), 0);
        assert.match(r.trailing.toString('latin1'), /^HTTP\/1\.1 200 OK\r\n[\s\S]*\{"ok":true\}/);
      });

      await t.test(`${label}: file swapped by rename during slow read`, async () => {
        writeFileSync(file, mkPng(IMG_SIZE, 1));
        const r = await slowReadKeepAlive(ctx.port, path, ctx.cookie, {
          onFirstChunk: () => {
            const tmp = join(ctx.root, 'swap.png');
            writeFileSync(tmp, mkPng(2_000_000, 2));
            renameSync(tmp, file);
          },
        });
        assert.equal(r.timedOut, false);
        assert.equal(r.contentLength, IMG_SIZE);
        assert.equal(r.body.length, IMG_SIZE);
        assert.equal(countByte(r.body, 1), IMG_SIZE - 8);
        assert.equal(countByte(r.body, 2), 0);
        assert.match(r.trailing.toString('latin1'), /^HTTP\/1\.1 200 OK\r\n[\s\S]*\{"ok":true\}/);

        const after = await slowReadKeepAlive(ctx.port, path, ctx.cookie);
        assert.equal(after.timedOut, false);
        assert.equal(after.contentLength, 2_000_000);
        assert.equal(countByte(after.body, 2), 2_000_000 - 8);
        assert.match(after.trailing.toString('latin1'), /^HTTP\/1\.1 200 OK\r\n[\s\S]*\{"ok":true\}/);
      });
    }

    await t.test('style.css and theme limits, headers, and refusals stay intact', async () => {
      writeFileSync(ctx.styleFile, mkCss(CSS_SIZE, 'a'));
      const r = await slowReadKeepAlive(ctx.port, '/theme/style.css', ctx.cookie, {
        onFirstChunk: () => appendFileSync(ctx.styleFile, Buffer.alloc(16_000, 'b'.charCodeAt(0))),
      });
      assert.equal(r.timedOut, false);
      assert.equal(r.contentLength, CSS_SIZE);
      assert.equal(r.body.length, CSS_SIZE);
      assert.match(r.head, /^cache-control:\s*private, max-age=300$/im);
      assert.match(r.head, /^x-content-type-options:\s*nosniff$/im);
      assert.match(r.head, /^referrer-policy:\s*no-referrer$/im);
      assert.match(r.head, /^content-security-policy:\s*default-src 'none'; sandbox$/im);
      assert.match(r.trailing.toString('latin1'), /^HTTP\/1\.1 200 OK\r\n[\s\S]*\{"ok":true\}/);

      // Oversized (> 8 MiB image, > 256 KiB css) and empty (0-byte) files are refused with 404
      writeFileSync(ctx.portraitFile, Buffer.alloc(0));
      assert.equal((await fetch(`http://127.0.0.1:${ctx.port}/theme/seats/alice`, { headers: { Cookie: ctx.cookie } })).status, 404);
      writeFileSync(ctx.portraitFile, mkPng(8 * 1024 * 1024 + 1, 1));
      assert.equal((await fetch(`http://127.0.0.1:${ctx.port}/theme/seats/alice`, { headers: { Cookie: ctx.cookie } })).status, 404);
      writeFileSync(ctx.styleFile, Buffer.alloc(0));
      assert.equal((await fetch(`http://127.0.0.1:${ctx.port}/theme/style.css`, { headers: { Cookie: ctx.cookie } })).status, 404);
    });
  } finally {
    await ctx.cleanup();
  }
});

test('streaming report audio and file download routes close at once on short read and stay framed otherwise', async (t) => {
  const ctx = await setupBoardWithAssets();
  try {
    for (const [label, path] of [
      ['report audio', '/reports/2026-12-28/audio'],
      ['ticket file', `/api/tickets/${ctx.tid}/files/${ctx.audSha}`],
    ]) {
      await t.test(`${label}: file got shorter during slow read closes connection at once`, async () => {
        writeFileSync(ctx.audioFile, mkMp3(AUD_SIZE, 1));
        const r = await slowReadKeepAlive(ctx.port, path, ctx.cookie, {
          onFirstChunk: () => truncateSync(ctx.audioFile, 1_000_000),
          timeoutMs: 2500,
        });
        assert.equal(r.timedOut, false);
        assert.ok(r.closedByPeer || r.closedError);
        assert.equal(r.contentLength, AUD_SIZE);
        assert.ok(r.bytesAfterHeaders < AUD_SIZE);
      });

      await t.test(`${label}: range request truncated mid-stream closes connection at once`, async () => {
        writeFileSync(ctx.audioFile, mkMp3(AUD_SIZE, 1));
        const r = await slowReadKeepAlive(ctx.port, path, ctx.cookie, {
          extraHeaders: `Range: bytes=0-${AUD_SIZE - 1}\r\n`,
          onFirstChunk: () => truncateSync(ctx.audioFile, 1_000_000),
          timeoutMs: 2500,
        });
        assert.equal(r.timedOut, false);
        assert.ok(r.closedByPeer || r.closedError);
        assert.equal(r.statusLine, 'HTTP/1.1 206 Partial Content');
        assert.ok(r.bytesAfterHeaders < AUD_SIZE);
      });

      await t.test(`${label}: file grew during slow read stops at promised end`, async () => {
        writeFileSync(ctx.audioFile, mkMp3(AUD_SIZE, 1));
        const r = await slowReadKeepAlive(ctx.port, path, ctx.cookie, {
          onFirstChunk: () => appendFileSync(ctx.audioFile, Buffer.alloc(400_000, 2)),
        });
        assert.equal(r.timedOut, false);
        assert.equal(r.contentLength, AUD_SIZE);
        assert.equal(r.body.length, AUD_SIZE);
        assert.equal(countByte(r.body, 2), 0);
        assert.match(r.trailing.toString('latin1'), /^HTTP\/1\.1 200 OK\r\n[\s\S]*\{"ok":true\}/);
      });

      await t.test(`${label}: file overwritten in place stays framed`, async () => {
        writeFileSync(ctx.audioFile, mkMp3(AUD_SIZE, 1));
        const r = await slowReadKeepAlive(ctx.port, path, ctx.cookie, {
          onFirstChunk: () => writeInPlace(ctx.audioFile, mkMp3(AUD_SIZE, 2)),
        });
        assert.equal(r.timedOut, false);
        assert.equal(r.contentLength, AUD_SIZE);
        assert.equal(r.body.length, AUD_SIZE);
        assert.match(r.trailing.toString('latin1'), /^HTTP\/1\.1 200 OK\r\n[\s\S]*\{"ok":true\}/);
      });

      await t.test(`${label}: file swapped by rename completes cleanly`, async () => {
        writeFileSync(ctx.audioFile, mkMp3(AUD_SIZE, 1));
        const r = await slowReadKeepAlive(ctx.port, path, ctx.cookie, {
          onFirstChunk: () => {
            const tmp = join(ctx.root, 'swap.mp3');
            writeFileSync(tmp, mkMp3(2_000_000, 2));
            renameSync(tmp, ctx.audioFile);
          },
        });
        assert.equal(r.timedOut, false);
        assert.equal(r.contentLength, AUD_SIZE);
        assert.equal(r.body.length, AUD_SIZE);
        assert.equal(countByte(r.body, 1), AUD_SIZE - 3);
        assert.equal(countByte(r.body, 2), 0);
        assert.match(r.trailing.toString('latin1'), /^HTTP\/1\.1 200 OK\r\n[\s\S]*\{"ok":true\}/);
      });
    }
  } finally {
    await ctx.cleanup();
  }
});
