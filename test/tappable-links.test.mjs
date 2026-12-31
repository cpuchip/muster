import test from 'node:test';
import assert from 'node:assert/strict';
import { makeServer } from '../src/server.mjs';
import * as views from '../src/views.mjs';
import { CLIENT_LINKIFY_JS, isSafeHttpUrl, linkifyPlainText } from '../src/links.mjs';
import { LOUNGE_JS } from '../src/lounge.mjs';
import { SHIP_JS } from '../src/ship.mjs';
import { CALL_JS } from '../src/call.mjs';

const HUMAN = { name: 'owner', role: 'human' };
const FOREMAN = { name: 'lead', role: 'foreman' };
const WORKER = { name: 'ann', role: 'seat' };
const REVIEWER = { name: 'bob', role: 'seat' };

async function signInHuman(baseUrl, srv, now, { station = false } = {}) {
  const code = srv.app.store.human.signinCode(HUMAN.name, now(), undefined, { station });
  const r = await fetch(`${baseUrl}/signin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `code=${encodeURIComponent(code)}`,
    redirect: 'manual',
  });
  assert.equal(r.status, 303);
  const m = /muster_session=([^;]+)/.exec(r.headers.get('set-cookie') || '');
  assert.ok(m, 'expected session cookie');
  return `muster_session=${m[1]}`;
}

function setupBoard(extraCfg = {}) {
  let clock = 1_760_000_000_000;
  const now = () => { clock += 1000; return clock; };
  const srv = makeServer({ db: ':memory:', ...extraCfg }, { now });
  const app = srv.app;
  app.store.tokens.mint(FOREMAN.name, 'foreman');
  app.store.tokens.mint(WORKER.name, 'seat');
  app.store.tokens.mint(REVIEWER.name, 'seat');
  assert.equal(app.api(HUMAN, 'POST', '/api/projects', { name: 'Ops', lead: FOREMAN.name }).status, 200);
  return { srv, app, now };
}

test('T604/T717 rich() & linkifyPlainText(): plain http(s) links, verbatim label, trailing punctuation/brackets, code spans, no double-link, safe schemes only', () => {
  views.setRefs((id) => (id === 'T604' || id === 'T1' || id === 'A1' ? `/t/${id}` : null));
  views.setForge('https://forge.example');

  try {
    // 1. Plain https and http links open in a new tab with rel="noopener noreferrer" and verbatim text
    assert.equal(
      views.rich('Listen at https://suno.com/song/abc-123 and http://example.org:8080/x?a=1&b=2'),
      'Listen at <a class="url" href="https://suno.com/song/abc-123" target="_blank" rel="noopener noreferrer">https://suno.com/song/abc-123</a> and <a class="url" href="http://example.org:8080/x?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">http://example.org:8080/x?a=1&amp;b=2</a>'
    );
    assert.equal(
      linkifyPlainText('See https://suno.com/song/abc-123 and `https://code.example/skip`'),
      'See <a class="url" href="https://suno.com/song/abc-123" target="_blank" rel="noopener noreferrer">https://suno.com/song/abc-123</a> and `https://code.example/skip`'
    );

    // 2. Trailing punctuation and unmatched brackets stay outside; balanced parens stay inside
    assert.equal(
      views.rich('See (https://en.wikipedia.org/wiki/C_(programming_language)).'),
      'See (<a class="url" href="https://en.wikipedia.org/wiki/C_(programming_language)" target="_blank" rel="noopener noreferrer">https://en.wikipedia.org/wiki/C_(programming_language)</a>).'
    );
    assert.equal(
      views.rich('Source: [https://example.org/doc?p=1], {https://example.org/two}!;'),
      'Source: [<a class="url" href="https://example.org/doc?p=1" target="_blank" rel="noopener noreferrer">https://example.org/doc?p=1</a>], {<a class="url" href="https://example.org/two" target="_blank" rel="noopener noreferrer">https://example.org/two</a>}!;'
    );

    // 3. Markdown [label](url) NEVER hides the destination behind another name
    const md = views.rich('Read [click here](https://example.org/real) now.');
    assert.equal(
      md,
      'Read [click here](<a class="url" href="https://example.org/real" target="_blank" rel="noopener noreferrer">https://example.org/real</a>) now.'
    );
    assert.doesNotMatch(md, />click here<\/a>/);

    // 4. Only http and https; unsafe schemes, credentials, and bare prefixes stay plain text
    for (const bad of [
      'javascript:alert(1)',
      'data:text/html,hello',
      'file:///etc/passwd',
      'ftp://example.org/pub',
      'mailto:user@example.org',
      'javascript:https://evil.example',
      'http://user:pass@example.org/secret',
      'https://',
      'http://.',
      'foohttps://example.org/glued',
      // Round 2 (hmi): bidi/invisible/format chars, homograph/IDN, percent/numeric/hex/backslash hosts stay plain text
      'https://evil.example/\u202Egpj.exe',
      'https://\u202Eexample.org/x',
      'https://exam\u200Bple.org/',
      'https://ex\u00ADample.org/',
      'https://\u0430pple.com/',
      'https://%65vil.example/',
      'http://2130706433/',
      'http://0x7f.1/',
      'https://example\u3002org/',
      'https://evil.example\\@good.example/',
      'https://m\u00FCnchen.example/',
    ]) {
      const out = views.rich(bad);
      assert.doesNotMatch(out, /<a\b/, `must not link ${bad}: got ${out}`);
      const plain = linkifyPlainText(bad);
      assert.doesNotMatch(plain, /<a\b/, `linkifyPlainText must not link ${bad}: got ${plain}`);
    }

    // 4b. Closing quotes, guillemets, ellipsis, and single * when paired with a leading *
    for (const [sample, expectedHref] of [
      ['\u201chttps://example.org/a\u201d', 'https://example.org/a'],
      ['\u2018https://example.org/a\u2019', 'https://example.org/a'],
      ['\u00bbhttps://example.org/a\u00ab', 'https://example.org/a'],
      ['\u00abhttps://example.org/a\u00bb', 'https://example.org/a'],
      ['https://example.org/a\u2026', 'https://example.org/a'],
      ['*https://example.org/a*', 'https://example.org/a'],
      ['https://example.org/a*', 'https://example.org/a*'],
      ['https://[::1]:80/x', 'https://[::1]:80/x'],
      ['http://198.51.100.7:8150/t/T1', 'http://198.51.100.7:8150/t/T1'],
    ]) {
      const out = views.rich(sample);
      assert.ok(out.includes(`href="${expectedHref}"`), `${sample}: expected href="${expectedHref}", got ${out}`);
      const plain = linkifyPlainText(sample);
      assert.ok(plain.includes(`href="${expectedHref}"`), `plain ${sample}: expected href="${expectedHref}", got ${plain}`);
    }

    // 4c. Linear time on 16k closing brackets and 16k bold-stars + URLs on one line
    for (const [label, sample] of [
      ['16k closing brackets', 'https://a.b/' + ')'.repeat(16000)],
      ['16k stars + urls', '** https://a.b '.repeat(1100)],
    ]) {
      const t0 = performance.now();
      views.rich(sample);
      linkifyPlainText(sample);
      const ms = performance.now() - t0;
      assert.ok(ms < 100, `${label}: expected < 100 ms, took ${ms.toFixed(1)} ms`);
    }

    // 5. Code spans stay as they are
    const code = views.rich('Run `curl https://example.org/api` then open https://example.org/ui.');
    assert.equal(
      code,
      'Run <code>curl https://example.org/api</code> then open <a class="url" href="https://example.org/ui" target="_blank" rel="noopener noreferrer">https://example.org/ui</a>.'
    );

    // 6. Bold wrapping and URLs containing **
    assert.equal(
      views.rich('**see https://example.org/bold** and **after `x` https://example.org/two**'),
      '<b>see <a class="url" href="https://example.org/bold" target="_blank" rel="noopener noreferrer">https://example.org/bold</a></b> and <b>after <code>x</code> <a class="url" href="https://example.org/two" target="_blank" rel="noopener noreferrer">https://example.org/two</a></b>'
    );
    const starUrl = views.rich('https://example.org/a**b**c');
    assert.equal(
      starUrl,
      '<a class="url" href="https://example.org/a**b**c" target="_blank" rel="noopener noreferrer">https://example.org/a**b**c</a>'
    );

    // 7. No double-linking of ticket/ask/commit/PR refs inside a URL
    const nested = views.rich(
      'Board http://board.example:8150/api/tickets/T604 and https://forge.example/org/repo/commit/deadbeef123 and https://example.org/#12 plus T604 outside.',
      'org/repo'
    );
    assert.equal((nested.match(/<a /g) || []).length, 4, `expected 3 url links + 1 ref link, got: ${nested}`);
    assert.doesNotMatch(nested, /<a [^>]*><a /);
    assert.match(nested, /href="http:\/\/board\.example:8150\/api\/tickets\/T604"[^>]*>http:\/\/board\.example:8150\/api\/tickets\/T604<\/a>/);
    assert.match(nested, /plus <a class="ref" href="\/t\/T604">T604<\/a> outside\./);

    // 8. Station mode ({ links: false }) keeps URLs as plain text
    assert.equal(
      views.rich('Listen at https://suno.com/song/abc-123 and see T604.', 'org/repo', { links: false }),
      'Listen at https://suno.com/song/abc-123 and see <a class="ref" href="/t/T604">T604</a>.'
    );
    assert.equal(
      linkifyPlainText('Listen at https://suno.com/song/abc-123', { links: false }),
      'Listen at https://suno.com/song/abc-123'
    );

    // 9. Client script snippets parse cleanly as valid JS
    assert.doesNotThrow(() => new Function(CLIENT_LINKIFY_JS));
    assert.doesNotThrow(() => new Function(LOUNGE_JS));
    assert.doesNotThrow(() => new Function(SHIP_JS));
    assert.doesNotThrow(() => new Function(CALL_JS));
    assert.equal(isSafeHttpUrl('https://suno.com/song/76831fb4-4959-432d-bbb8-abf60ef578e7'), true);
    assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
  } finally {
    views.setRefs(null);
    views.setForge(null);
  }
});

test('T604/T717 splitPreview: Show all never cuts an http(s) URL in two, including >800-char URLs and real A576 4-link sample', () => {
  views.setRefs((id) => (id === 'T604' || id === 'T599' || id === 'T651' ? `/t/${id}` : null));
  try {
    const cases = [
      ['url across 400', 'word '.repeat(78) + 'https://example.org/path/to/very-long-song-link-1234567890?a=1&b=2 and more text'],
      ['url in parens across 400', 'word '.repeat(78) + '(https://en.wikipedia.org/wiki/Long_Article_(disambiguation)). trailing'],
      ['url in bold across 400', 'word '.repeat(77) + '**check https://example.org/bold-url-across-boundary** and after'],
      ['900-char url at index 0', 'https://example.org/' + 'a'.repeat(880) + ' trailing words after'],
    ];
    for (const [label, raw] of cases) {
      const p = views.splitPreview(raw, 400);
      assert.ok(p.head.length > 0 && p.rest.length > 0, `${label}: expected split`);
      const sepHtml = p.sep.replace(/\n/g, '<br>');
      assert.equal(
        views.rich(p.head) + sepHtml + views.rich(p.rest),
        views.rich(raw),
        `${label}: rich(head) + sep + rich(rest) must equal rich(raw)`
      );
      const countAnchors = (h) => (h.match(/<a class="url"/g) || []).length;
      assert.equal(countAnchors(views.rich(p.head)) + countAnchors(views.rich(p.rest)), 1, `${label}: URL must stay whole in one side`);
    }

    // Real A576 sample (4 suno.com links folded at 300 chars behind "Show all")
    const a576Why = [
      'Each pick starts a film. Nobody here can hear them before a download.',
      'Neutrinos: 3:52 https://suno.com/song/76831fb4-4959-432d-bbb8-abf60ef578e7',
      'and 3:54 https://suno.com/song/c04aede7-dcb6-4e05-a76c-894519da9d28',
      'Why things glow: 3:37 https://suno.com/song/22c8c8c3-d389-4a56-8663-b003445083c3',
      'and 3:39 https://suno.com/song/9bf8c03a-a4a1-463f-a8fc-da6a2a527519 (piano; the 2:58 was too quick for you, this has the same words and more time)',
      'More versions are on T599 and T651.',
    ].join('\n');
    const sp = views.splitPreview(a576Why, 300);
    assert.ok(sp.rest.length > 0, 'A576 why folds behind Show all at 300 chars');
    assert.equal(
      views.rich(sp.head) + sp.sep.replace(/\n/g, '<br>') + views.rich(sp.rest),
      views.rich(a576Why),
      'A576 splitPreview preserves exact rich() output without cutting any suno.com URL'
    );
    const fullHrefs = [...views.rich(a576Why).matchAll(/href="(https:\/\/suno\.com\/song\/[^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(fullHrefs, [
      'https://suno.com/song/76831fb4-4959-432d-bbb8-abf60ef578e7',
      'https://suno.com/song/c04aede7-dcb6-4e05-a76c-894519da9d28',
      'https://suno.com/song/22c8c8c3-d389-4a56-8663-b003445083c3',
      'https://suno.com/song/9bf8c03a-a4a1-463f-a8fc-da6a2a527519',
    ]);

    // Round 2 (hmi): a single >400-char URL running to the end (alone, with '.', in brackets, or in bold) must stay whole, never cut at 400
    const longUrl = 'https://example.org/' + 'a'.repeat(480);
    for (const [label, raw] of [
      ['alone >400', longUrl],
      ['alone >400 with full stop', longUrl + '.'],
      ['alone >400 in brackets', '(' + longUrl + ')'],
      ['alone >400 in bold', '**' + longUrl + '**'],
      ['words before >400', 'Here it is: ' + longUrl],
      ['line before >400', 'Here:\n' + longUrl],
    ]) {
      const p = views.splitPreview(raw, 400);
      if (p.rest) {
        assert.equal(
          views.rich(p.head) + p.sep.replace(/\n/g, '<br>') + views.rich(p.rest),
          views.rich(raw),
          `${label}: split must preserve exact rich() output`
        );
      } else {
        assert.equal(p.head, raw, `${label}: unsplit head must be whole text`);
      }
      const headHrefs = [...views.rich(p.head).matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
      for (const h of headHrefs) assert.equal(h, longUrl, `${label}: head must never link to a truncated URL`);
    }

    // Long URL followed by " - " must not turn rest's "- " into a bogus bullet
    const dashAfter = 'https://example.org/' + 'a'.repeat(420) + ' - https://example.org/next';
    const pd = views.splitPreview(dashAfter, 400);
    assert.equal(views.rich(pd.head) + pd.sep.replace(/\n/g, '<br>') + views.rich(pd.rest), views.rich(dashAfter));
  } finally {
    views.setRefs(null);
  }
});

test('T604/T717 http: owner sees tappable links across /, /t/:id, /advisors/:id, /reports, /reports?view=lounge; shared station stays link-free', async () => {
  const { srv, app, now } = setupBoard();
  const addr = await srv.listen(0, '127.0.0.1');
  try {
    const base = `http://127.0.0.1:${addr.port}`;
    const ownerCookie = await signInHuman(base, srv, now, { station: false });
    const stationCookie = await signInHuman(base, srv, now, { station: true });

    // Ticket 1: Ask with URL in question (what), folded 4-link suno.com why (A576 sample), against, and note
    assert.equal(app.api(FOREMAN, 'POST', '/api/tickets', {
      title: 'Song links card',
      why: 'Source at https://example.org/ticket-why_(1).',
      project: 'Ops',
      worker: WORKER.name,
    }).status, 200);
    assert.equal(app.api(WORKER, 'POST', '/api/tickets/T1/claim', {}).status, 200);
    const a576Why = [
      'Each pick starts a film. Nobody here can hear them before a download.',
      'Neutrinos: 3:52 https://suno.com/song/76831fb4-4959-432d-bbb8-abf60ef578e7',
      'and 3:54 https://suno.com/song/c04aede7-dcb6-4e05-a76c-894519da9d28',
      'Why things glow: 3:37 https://suno.com/song/22c8c8c3-d389-4a56-8663-b003445083c3',
      'and 3:39 https://suno.com/song/9bf8c03a-a4a1-463f-a8fc-da6a2a527519 (piano)',
      'Code `https://code.example/ignore` and javascript:alert(1).',
    ].join('\n');
    assert.equal(app.api(WORKER, 'POST', '/api/tickets/T1/ask', {
      what: 'Pick a song draft from https://suno.com/playlist/p1',
      why: a576Why,
      options: ['Keep', 'Retry'],
      recommend: 'Keep',
      against: 'Alternative at http://example.org/against.',
    }).status, 200);
    const pr = app.api(FOREMAN, 'POST', '/api/tickets/T1/promote', { approval: 'A1', to: 'human' });
    assert.equal(pr.status, 200);
    if (pr.body.ticket.state !== 'needs_human') {
      assert.equal(app.api(FOREMAN, 'POST', '/api/tickets/T1/promote', { approval: 'A1', to: 'human' }).status, 200);
    }

    const longNote = 'Opening note with https://suno.com/song/note-1. ' + 'word '.repeat(72)
      + 'boundary https://example.org/tickets/T1/boundary-link-abcdef and tail.';
    assert.equal(app.api(WORKER, 'POST', '/api/tickets/T1/note', { text: longNote, about: 'A1' }).status, 200);

    // Ticket 2: Decided ask with link in decision note + done evidence with link
    assert.equal(app.api(FOREMAN, 'POST', '/api/tickets', {
      title: 'Evidence and decision note links',
      why: 'Check https://example.org/t2-why.',
      project: 'Ops',
      worker: WORKER.name,
      check: { kind: 'human' },
    }).status, 200);
    assert.equal(app.api(WORKER, 'POST', '/api/tickets/T2/claim', {}).status, 200);
    assert.equal(app.api(WORKER, 'POST', '/api/tickets/T2/ask', {
      what: 'Decide on https://example.org/t2-ask',
      why: 'Reason https://example.org/t2-reason',
      options: ['Go', 'Wait'],
      recommend: 'Go',
    }).status, 200);
    assert.equal(app.api(FOREMAN, 'POST', '/api/tickets/T2/promote', { approval: 'A2', to: 'human' }).status, 200);
    assert.equal(app.api(HUMAN, 'POST', '/api/tickets/T2/decide', {
      approval: 'A2',
      choice: 'Go',
      note: 'Approved per https://example.org/decision-note.',
    }).status, 200);
    assert.equal(app.api(WORKER, 'POST', '/api/tickets/T2/done', {
      evidence: 'Verified at https://example.org/evidence-1.',
      skipped: 'Skipped https://example.org/skipped-1.',
    }).status, 200);

    // Ticket 3: Daily report with links in short, report, work, free
    assert.equal(app.api(FOREMAN, 'POST', '/api/tickets', {
      title: 'Daily report 2026-12-30',
      project: 'Ops',
      worker: WORKER.name,
      reviewer: REVIEWER.name,
      labels: ['crew-report'],
      check: { kind: 'review' },
    }).status, 200);
    assert.equal(app.api(WORKER, 'POST', '/api/tickets/T3/claim', {}).status, 200);
    const reportJson = JSON.stringify({
      day: '2026-12-30',
      title: 'Evening wrap',
      short: { text: 'Summary link https://example.org/report-short.' },
      report: [
        { seat: WORKER.name, text: 'Listen at https://suno.com/song/report-line and javascript:alert(1).' },
      ],
      work: [
        { seat: WORKER.name, text: 'Work note https://example.org/report-work.', tickets: ['T1'] },
      ],
      free: [
        { seat: WORKER.name, text: 'Free note https://example.org/report-free.' },
      ],
    });
    const rAttach = app.api(WORKER, 'POST', '/api/tickets/T3/attach', {
      name: 'report-2026-12-30.json',
      type: 'application/json',
      data: Buffer.from(reportJson).toString('base64'),
    });
    assert.equal(rAttach.status, 200);
    const reportSha = rAttach.body.ticket.files.at(-1).sha256;
    assert.equal(app.api(WORKER, 'POST', '/api/tickets/T3/done', { evidence: 'Report ready' }).status, 200);
    assert.equal(app.api(REVIEWER, 'POST', '/api/tickets/T3/check-result', {
      pass: true,
      evidence: `Checked\ncrew-report-json: ${reportSha}`,
    }).status, 200);

    // 1. Owner view on / (question, folded+unfolded A576 4 suno links, against, note, decision note, check evidence/skipped)
    const ownerHome = await (await fetch(`${base}/`, { headers: { Cookie: ownerCookie } })).text();
    assert.match(ownerHome, /<h3>Pick a song draft from <a class="url" href="https:\/\/suno\.com\/playlist\/p1" target="_blank" rel="noopener noreferrer">https:\/\/suno\.com\/playlist\/p1<\/a><\/h3>/);
    for (const songUrl of [
      'https://suno.com/song/76831fb4-4959-432d-bbb8-abf60ef578e7',
      'https://suno.com/song/c04aede7-dcb6-4e05-a76c-894519da9d28',
      'https://suno.com/song/22c8c8c3-d389-4a56-8663-b003445083c3',
      'https://suno.com/song/9bf8c03a-a4a1-463f-a8fc-da6a2a527519',
    ]) {
      assert.ok(ownerHome.includes(`href="${songUrl}" target="_blank" rel="noopener noreferrer">${songUrl}</a>`), `home missing ${songUrl}`);
    }
    assert.match(ownerHome, /<code>https:\/\/code\.example\/ignore<\/code>/);
    assert.doesNotMatch(ownerHome, /href="javascript:/i);
    assert.match(ownerHome, /<a class="url" href="http:\/\/example\.org\/against" target="_blank" rel="noopener noreferrer">http:\/\/example\.org\/against<\/a>\./);
    assert.match(ownerHome, /<a class="url" href="https:\/\/suno\.com\/song\/note-1" target="_blank" rel="noopener noreferrer">https:\/\/suno\.com\/song\/note-1<\/a>\./);
    assert.match(ownerHome, /<a class="url" href="https:\/\/example\.org\/tickets\/T1\/boundary-link-abcdef" target="_blank" rel="noopener noreferrer">https:\/\/example\.org\/tickets\/T1\/boundary-link-abcdef<\/a>/);
    assert.match(ownerHome, /<a class="url" href="https:\/\/example\.org\/decision-note" target="_blank" rel="noopener noreferrer">https:\/\/example\.org\/decision-note<\/a>\./);
    assert.match(ownerHome, /<a class="url" href="https:\/\/example\.org\/evidence-1" target="_blank" rel="noopener noreferrer">https:\/\/example\.org\/evidence-1<\/a>\./);
    assert.match(ownerHome, /<a class="url" href="https:\/\/example\.org\/skipped-1" target="_blank" rel="noopener noreferrer">https:\/\/example\.org\/skipped-1<\/a>\./);

    // 2. Owner view on /t/T1 and /t/T2
    const ownerTicket1 = await (await fetch(`${base}/t/T1`, { headers: { Cookie: ownerCookie } })).text();
    assert.match(ownerTicket1, /<a class="url" href="https:\/\/example\.org\/ticket-why_\(1\)" target="_blank" rel="noopener noreferrer">https:\/\/example\.org\/ticket-why_\(1\)<\/a>\./);
    const ownerTicket2 = await (await fetch(`${base}/t/T2`, { headers: { Cookie: ownerCookie } })).text();
    assert.match(ownerTicket2, /<a class="url" href="https:\/\/example\.org\/decision-note" target="_blank" rel="noopener noreferrer">https:\/\/example\.org\/decision-note<\/a>\./);
    assert.match(ownerTicket2, /<a class="url" href="https:\/\/example\.org\/evidence-1" target="_blank" rel="noopener noreferrer">https:\/\/example\.org\/evidence-1<\/a>\./);

    // 3. Owner view on /advisors/A1 and /advisors/A2 (decided)
    const ownerAdv1 = await (await fetch(`${base}/advisors/A1`, { headers: { Cookie: ownerCookie } })).text();
    assert.match(ownerAdv1, /<p class="q-text">Pick a song draft from <a class="url" href="https:\/\/suno\.com\/playlist\/p1" target="_blank" rel="noopener noreferrer">https:\/\/suno\.com\/playlist\/p1<\/a><\/p>/);
    assert.ok(ownerAdv1.includes('href="https://suno.com/song/9bf8c03a-a4a1-463f-a8fc-da6a2a527519" target="_blank" rel="noopener noreferrer"'));
    assert.ok(ownerAdv1.includes('href="http://example.org/against" target="_blank" rel="noopener noreferrer"'));
    assert.doesNotMatch(ownerAdv1, /href="javascript:/i);
    const ownerAdv2 = await (await fetch(`${base}/advisors/A2`, { headers: { Cookie: ownerCookie } })).text();
    assert.ok(ownerAdv2.includes('href="https://example.org/decision-note" target="_blank" rel="noopener noreferrer"'));

    // 4. Owner view on /reports and /reports?view=lounge
    const ownerReports = await (await fetch(`${base}/reports`, { headers: { Cookie: ownerCookie } })).text();
    for (const u of [
      'https://example.org/report-short',
      'https://suno.com/song/report-line',
      'https://example.org/report-work',
      'https://example.org/report-free',
    ]) {
      assert.ok(ownerReports.includes(`href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`), `/reports missing ${u}`);
    }
    assert.doesNotMatch(ownerReports, /href="javascript:/i);

    const ownerLounge = await (await fetch(`${base}/reports?view=lounge`, { headers: { Cookie: ownerCookie } })).text();
    assert.ok(ownerLounge.includes('href="https://suno.com/song/report-line" target="_blank" rel="noopener noreferrer"'));
    assert.ok(ownerLounge.includes('"isStation":false'));
    assert.doesNotMatch(ownerLounge, /href="javascript:/i);

    // 5. Shared station view across /, /t/T1, /advisors/A1, /reports, /reports?view=lounge: ZERO tappable inline URLs
    for (const p of ['/', '/t/T1', '/advisors/A1', '/reports', '/reports?view=lounge']) {
      const html = await (await fetch(`${base}${p}`, { headers: { Cookie: stationCookie } })).text();
      assert.doesNotMatch(html, /class="url"/, `station ${p} must have zero a.url links`);
      assert.doesNotMatch(html, /target="_blank"/, `station ${p} must have zero target="_blank" links`);
    }
    const stationHome = await (await fetch(`${base}/`, { headers: { Cookie: stationCookie } })).text();
    assert.ok(stationHome.includes('Pick a song draft from https://suno.com/playlist/p1'));
    assert.ok(stationHome.includes('Alternative at http://example.org/against.'));
    assert.ok(stationHome.includes('Opening note with https://suno.com/song/note-1.'));
  } finally {
    await srv.close();
  }
});
