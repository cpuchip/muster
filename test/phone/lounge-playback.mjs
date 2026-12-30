/* Real-browser playback check for Observation Lounge (/reports?view=lounge).
 * Runs against a throwaway in-memory board with a synthetic 15-second silent MP3
 * (pure MPEG-1 Layer III frames, zero private audio) and checks:
 *   1. Playing across 3 contiguous speakers (0..4, 4..8, 8..14) under every pause
 *      setting: 0s (straight through), 3s, 5s, and manual.
 *   2. Tapping speaker 3 and pressing Play stays on speaker 3.
 *   3. Reloading when lounge.js arrives 1.5s after audio metadata restores place.
 *   4. External seek (notification/headset) updates the active speaker.
 *   5. Live asks refresh after answering elsewhere and show "asked by <name>".
 *   6. Text-only day ("No recording yet.") has zero CSP/console errors and full-width Next.
 *
 * Usage: node test/phone/lounge-playback.mjs
 * Requires Playwright (playwright or playwright-core) resolvable by Node.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { makeServer } from '../../src/server.mjs';

function makeSilentMp3(seconds = 15) {
  // Valid MPEG-1 Layer III, 128 kbps, 44100 Hz, mono, non-padded frame (417 bytes, 26.122 ms)
  const frame = Buffer.alloc(417, 0);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x90;
  frame[3] = 0xc4;
  const count = Math.ceil((seconds * 1000) / 26.122449);
  return Buffer.concat(Array.from({ length: count }, () => frame));
}

async function loadPlaywright() {
  const req = createRequire(import.meta.url);
  const paths = (process.env.NODE_PATH || '').split(delimiter).filter(Boolean);
  for (const mod of ['playwright', 'playwright-core']) {
    try { return await import(mod); } catch {}
    for (const p of paths) {
      try { return req(join(p, mod)); } catch {}
      try { return req(req.resolve(mod, { paths: [p] })); } catch {}
    }
    try { return req(mod); } catch {}
  }
  throw new Error('Install playwright or playwright-core (or set NODE_PATH) to run test/phone/lounge-playback.mjs');
}

const pw = await loadPlaywright();
const themeDir = mkdtempSync(join(tmpdir(), 'muster-lounge-pw-'));
mkdirSync(join(themeDir, 'seats'), { recursive: true });

const HUMAN = { name: 'owner', role: 'human' };
const FOREMAN = { name: 'lead', role: 'foreman' };
const ALPHA = { name: 'alpha', role: 'seat' };
const BRAVO = { name: 'bravo', role: 'seat' };
const CHECKER = { name: 'checker', role: 'seat' };

let clock = 1_700_000_000_000;
const now = () => { clock += 1000; return clock; };
const srv = makeServer({ db: ':memory:', theme_dir: themeDir }, { now });
const app = srv.app;
app.store.tokens.mint('lead', 'foreman');
app.store.tokens.mint('alpha', 'seat');
app.store.tokens.mint('bravo', 'seat');
app.store.tokens.mint('gamma', 'seat');
app.store.tokens.mint('checker', 'seat');
assert.equal(app.api(HUMAN, 'POST', '/api/projects', { name: 'Ops', lead: 'lead' }).status, 200);

// Ask by lead on bravo's ticket -> should show under bravo with "asked by lead"
const tAsk = app.api(FOREMAN, 'POST', '/api/tickets', {
  title: 'Tune sensors', why: 'live ask test', project: 'Ops', worker: 'bravo',
}).body.ticket;
app.api(BRAVO, 'POST', `/api/tickets/${tAsk.id}/claim`, {});
const aRes = app.api(FOREMAN, 'POST', `/api/tickets/${tAsk.id}/ask`, {
  what: 'Approve sensor calibration?', why: 'live test', options: ['Yes', 'No'], ready_for: 'decision', recommend: 'Yes', against: 'Later',
});
assert.equal(aRes.status, 200);
const askId = aRes.body.ticket.asks.at(-1).id;
if (aRes.body.ticket.asks.find((a) => a.id === askId)?.to !== 'human') {
  app.api(FOREMAN, 'POST', `/api/tickets/${tAsk.id}/promote`, { approval: askId, recommend: 'Yes', against: 'Later' });
}

// 3-speaker voice report with exact contiguous boundaries (0..4, 4..8, 8..14)
const repT = app.api(FOREMAN, 'POST', '/api/tickets', {
  title: 'Voice report', why: 'voice', project: 'Ops', labels: ['crew-report'], worker: 'alpha', reviewer: 'checker', check: { kind: 'review' },
}).body.ticket;
app.api(ALPHA, 'POST', `/api/tickets/${repT.id}/claim`, {});
const att = app.api(ALPHA, 'POST', `/api/tickets/${repT.id}/attach`, {
  name: 'report.mp3', type: 'audio/mpeg', data: makeSilentMp3(15).toString('base64'),
});
const audioSha = att.body.ticket.files.at(-1).sha256;
const repJson = {
  day: '2026-12-26',
  title: 'Three Speakers',
  report: [
    { seat: 'alpha', text: 'Speaker one alpha.' },
    { seat: 'bravo', text: 'Speaker two bravo.' },
    { seat: 'gamma', text: 'Speaker three gamma.' },
  ],
  audio: {
    seconds: 15,
    sha256: audioSha,
    chapters: [
      { seat: 'alpha', start: 0, end: 4 },
      { seat: 'bravo', start: 4, end: 8 },
      { seat: 'gamma', start: 8, end: 14 },
    ],
  },
};
const jRes = app.api(ALPHA, 'POST', `/api/tickets/${repT.id}/attach`, {
  name: 'report.json', type: 'application/json', data: Buffer.from(JSON.stringify(repJson)).toString('base64'),
});
const jSha = jRes.body.ticket.files.at(-1).sha256;
app.api(ALPHA, 'POST', `/api/tickets/${repT.id}/done`, { evidence: 'attached' });
app.api(CHECKER, 'POST', `/api/tickets/${repT.id}/check-result`, { pass: true, evidence: `crew-report-json: ${jSha}` });

// Newer text-only day (2026-12-29)
const repT2 = app.api(FOREMAN, 'POST', '/api/tickets', {
  title: 'Text report', why: 'text', project: 'Ops', labels: ['crew-report'], worker: 'alpha', reviewer: 'checker', check: { kind: 'review' },
}).body.ticket;
app.api(ALPHA, 'POST', `/api/tickets/${repT2.id}/claim`, {});
const jRes2 = app.api(ALPHA, 'POST', `/api/tickets/${repT2.id}/attach`, {
  name: 'report.json',
  type: 'application/json',
  data: Buffer.from(JSON.stringify({
    day: '2026-12-29',
    title: 'Newer Text Only',
    report: [{ seat: 'alpha', text: 'Text line.' }, { seat: 'bravo', text: 'Second text line.' }],
  })).toString('base64'),
});
const jSha2 = jRes2.body.ticket.files.at(-1).sha256;
app.api(ALPHA, 'POST', `/api/tickets/${repT2.id}/done`, { evidence: 'attached' });
app.api(CHECKER, 'POST', `/api/tickets/${repT2.id}/check-result`, { pass: true, evidence: `crew-report-json: ${jSha2}` });

const addr = await srv.listen(0, '127.0.0.1');
const baseUrl = `http://127.0.0.1:${addr.port}`;
const code = app.store.human.signinCode(HUMAN.name);
const signRes = await fetch(`${baseUrl}/signin`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: `code=${encodeURIComponent(code)}`,
  redirect: 'manual',
});
const cookieVal = /muster_session=([^;]+)/.exec(signRes.headers.get('set-cookie') || '')?.[1];
assert.ok(cookieVal, 'human session cookie');

const browser = await pw.chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
try {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 601 }, hasTouch: true, isMobile: true });
  await ctx.addCookies([{ name: 'muster_session', value: cookieVal, domain: '127.0.0.1', path: '/' }]);
  const page = await ctx.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error' && !String(m.location()?.url || '').endsWith('/favicon.ico')) consoleErrors.push(m.text());
  });

  await page.goto(`${baseUrl}/reports?view=lounge`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.getElementById('lounge-audio').readyState >= 1, null, { timeout: 5000 });
  assert.match(await page.locator('.lg-newer').innerText(), /Newer, to read:/);

  for (const mode of ['0', '3', '5', 'manual']) {
    await page.evaluate((m) => {
      const a = document.getElementById('lounge-audio');
      a.pause();
      a.muted = true;
      const sel = document.getElementById('lounge-wait');
      sel.value = m;
      sel.dispatchEvent(new Event('change'));
      document.querySelector('#lounge-chapters .lg-chip[data-idx="0"]').click();
      a.currentTime = 3.2;
    }, mode);
    await page.evaluate(() => document.getElementById('lounge-audio').play());

    if (mode === '0') {
      await page.waitForFunction(() => document.getElementById('lounge-seat-name').textContent === 'bravo', null, { timeout: 4000 });
      await page.evaluate(() => { document.getElementById('lounge-audio').currentTime = 7.3; });
      await page.waitForFunction(() => document.getElementById('lounge-seat-name').textContent === 'gamma', null, { timeout: 4000 });
    } else if (mode === 'manual') {
      await page.waitForFunction(() => !document.getElementById('lounge-banner').hidden, null, { timeout: 4000 });
      assert.equal(await page.evaluate(() => document.getElementById('lounge-audio').paused), true);
      await page.locator('#lounge-banner-next').click();
      await page.waitForTimeout(600);
      assert.equal(await page.locator('#lounge-seat-name').textContent(), 'bravo');
      assert.equal(await page.evaluate(() => document.getElementById('lounge-audio').paused), false);
      await page.evaluate(() => { document.getElementById('lounge-audio').currentTime = 7.3; });
      await page.waitForFunction(() => !document.getElementById('lounge-banner').hidden, null, { timeout: 4000 });
      await page.locator('#lounge-banner-next').click();
      await page.waitForTimeout(600);
      assert.equal(await page.locator('#lounge-seat-name').textContent(), 'gamma');
    } else {
      const waitSec = Number(mode);
      await page.waitForFunction(() => !document.getElementById('lounge-banner').hidden, null, { timeout: 4000 });
      assert.equal(await page.evaluate(() => document.getElementById('lounge-audio').paused), true);
      await page.waitForFunction(
        () => document.getElementById('lounge-seat-name').textContent === 'bravo' && !document.getElementById('lounge-audio').paused,
        null,
        { timeout: (waitSec + 3) * 1000 },
      );
      await page.waitForTimeout(800);
      assert.equal(await page.locator('#lounge-seat-name').textContent(), 'bravo');
      await page.evaluate(() => { document.getElementById('lounge-audio').currentTime = 7.3; });
      await page.waitForFunction(() => !document.getElementById('lounge-banner').hidden, null, { timeout: 4000 });
      await page.waitForFunction(
        () => document.getElementById('lounge-seat-name').textContent === 'gamma' && !document.getElementById('lounge-audio').paused,
        null,
        { timeout: (waitSec + 3) * 1000 },
      );
      await page.waitForTimeout(600);
      assert.equal(await page.locator('#lounge-seat-name').textContent(), 'gamma');
    }
    await page.evaluate(() => document.getElementById('lounge-audio').pause());
    console.log(`PASS pause=${mode}: alpha -> bravo -> gamma`);
  }

  // Tap speaker 3 and press Play
  await page.locator('#lounge-chapters .lg-chip').nth(2).click();
  await page.locator('#lounge-play').click();
  await page.waitForTimeout(1200);
  assert.equal(await page.locator('#lounge-seat-name').textContent(), 'gamma');
  await page.locator('#lounge-play').click();
  console.log('PASS tap speaker 3 + Play');

  // Reload with lounge.js delayed 1.5s
  await page.evaluate(() => {
    const a = document.getElementById('lounge-audio');
    a.currentTime = 6.2;
    a.dispatchEvent(new Event('pause'));
  });
  await page.route('**/lounge.js', async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  });
  await page.reload({ waitUntil: 'networkidle' });
  const tRestored = await page.evaluate(() => document.getElementById('lounge-audio').currentTime);
  const seatRestored = await page.locator('#lounge-seat-name').textContent();
  await page.unroute('**/lounge.js');
  assert.ok(tRestored >= 5.8 && tRestored <= 6.8 && seatRestored === 'bravo', `got t=${tRestored} seat=${seatRestored}`);
  console.log(`PASS delayed reload restore (t=${tRestored.toFixed(2)}, seat=${seatRestored})`);

  // External seek updates speaker
  await page.locator('#lounge-chapters .lg-chip').nth(0).click();
  await page.evaluate(() => {
    const a = document.getElementById('lounge-audio');
    a.currentTime = 10.5;
    a.dispatchEvent(new Event('seeked'));
  });
  await page.waitForTimeout(200);
  assert.equal(await page.locator('#lounge-seat-name').textContent(), 'gamma');
  console.log('PASS external seek -> gamma');

  // Live asks refresh + "asked by lead"
  await page.locator('#lounge-chapters .lg-chip').nth(1).click();
  await page.waitForTimeout(300);
  const askText = await page.locator('#lounge-asks').innerText();
  assert.match(askText, /Approve sensor calibration\?/);
  assert.match(askText, /asked by lead/);
  const dec = await fetch(`${baseUrl}/api/tickets/${tAsk.id}/decide`, {
    method: 'POST',
    headers: { Cookie: `muster_session=${cookieVal}`, Origin: baseUrl, 'Content-Type': 'application/json' },
    body: JSON.stringify({ approval: askId, choice: 'Yes' }),
  });
  assert.equal(dec.status, 200);
  await page.locator('#lounge-chapters .lg-chip').nth(0).click();
  await page.locator('#lounge-chapters .lg-chip').nth(1).click();
  await page.waitForTimeout(300);
  assert.doesNotMatch(await page.locator('#lounge-asks').innerText(), /Approve sensor calibration\?/);
  console.log('PASS live asks + asked-by attribution');

  // Text-only day ("No recording yet.") + full-width Next speaker + 0 CSP errors
  await page.goto(`${baseUrl}/reports/2026-12-29?view=lounge`, { waitUntil: 'networkidle' });
  const nextBox = await page.locator('#lounge-next').boundingBox();
  assert.ok(nextBox && nextBox.width > 200, `Next speaker too narrow: ${nextBox?.width}`);
  assert.match(await page.locator('.lg-notice').innerText(), /No recording yet/);
  console.log(`PASS text-only day (Next width=${nextBox.width.toFixed(1)}px)`);

  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
  console.log('ALL REAL-BROWSER LOUNGE CHECKS PASSED');
} finally {
  await browser.close();
  await srv.close();
  rmSync(themeDir, { recursive: true, force: true });
}
