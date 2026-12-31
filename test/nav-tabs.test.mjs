import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { makeApp } from '../src/app.mjs';
import * as views from '../src/views.mjs';

const OWNER = { name: 'owner', role: 'human', ownScreen: true, isStation: false };
const STATION = { name: 'station', role: 'human', ownScreen: false, isStation: true };

function withAllNav(fn) {
  views.setCallEnabled(true);
  views.setCollectionNav({ label: 'Library' });
  views.setNavLinks([
    { label: 'Ship', url: 'https://example.invalid/ship' },
    { label: 'Chat', url: 'https://example.invalid/chat' },
  ]);
  try { return fn(); } finally {
    views.setCallEnabled(false);
    views.setCollectionNav(null);
    views.setNavLinks([]);
  }
}

function extractInlineScript(html) {
  const m = html.match(/<script>([\s\S]*?)<\/script><\/body>/);
  assert.ok(m, 'expected inline script in layout');
  return m[1];
}

test('T720: primary nav has Short list, New, Reports, Crew, Call; More holds Projects first and overflow links', () => {
  withAllNav(() => {
    const app = makeApp({ now: () => 1798700000000 });
    const html = views.home(app.exceptions(), OWNER);
    const navMatch = html.match(/<nav aria-label="Pages">([\s\S]*?)<\/nav>/);
    assert.ok(navMatch, 'nav present');
    const nav = navMatch[1];
    const [primaryPart, morePart] = nav.split('<details class="nav-more">');
    assert.ok(morePart, 'native <details class="nav-more"> present');

    const primaryLabels = [...primaryPart.matchAll(/<a [^>]*>([^<]+)<\/a>/g)].map((m) => m[1]);
    assert.deepEqual(primaryLabels, ['Short list', 'New', 'Reports', 'Crew', 'Call']);
    assert.match(primaryPart, /href="\/" class="on" aria-current="page">Short list</);

    const summaryMatch = morePart.match(/<summary([^>]*)>([^<]+)<\/summary>/);
    assert.ok(summaryMatch, 'summary present');
    assert.equal(summaryMatch[2], 'More');
    assert.doesNotMatch(summaryMatch[1], /class="on"/);

    const moreLabels = [...morePart.matchAll(/<a [^>]*>([^<]+)<\/a>/g)].map((m) => m[1]);
    assert.deepEqual(moreLabels, ['Projects', 'Tickets', 'Holdings', 'Hub', 'Canvas', 'Tokens', 'Setup', 'Library', 'Ship', 'Chat']);
  });
});

test('T720: active page inside More replaces "More" with that page name and keeps aria-current', () => {
  withAllNav(() => {
    const app = makeApp({ now: () => 1798700000000 });
    const html = views.holdings(app.holdingsView(1798700000000), OWNER);
    const nav = html.match(/<nav aria-label="Pages">([\s\S]*?)<\/nav>/)[1];
    const morePart = nav.split('<details class="nav-more">')[1];
    assert.match(morePart, /<summary class="on">Holdings<\/summary>/);
    assert.doesNotMatch(morePart, /More:\s*Holdings/);
    assert.match(morePart, /href="\/holdings" class="on" aria-current="page">Holdings</);
  });
});

test('T720: shared station hides New, Tokens, Setup, Collection, and external links from primary and More', () => {
  withAllNav(() => {
    const app = makeApp({ now: () => 1798700000000 });
    const html = views.home(app.exceptions({ forStation: true }), STATION);
    const nav = html.match(/<nav aria-label="Pages">([\s\S]*?)<\/nav>/)[1];
    const [primaryPart, morePart] = nav.split('<details class="nav-more">');
    const primaryLabels = [...primaryPart.matchAll(/<a [^>]*>([^<]+)<\/a>/g)].map((m) => m[1]);
    assert.deepEqual(primaryLabels, ['Short list', 'Reports', 'Crew', 'Call']);
    const moreLabels = [...morePart.matchAll(/<a [^>]*>([^<]+)<\/a>/g)].map((m) => m[1]);
    assert.deepEqual(moreLabels, ['Projects', 'Tickets', 'Holdings', 'Hub', 'Canvas']);
    assert.doesNotMatch(nav, /example\.invalid/);
  });
});

test('T720: stripStationNav removes disallowed links inside More and removes an empty More', () => {
  const app = makeApp({ now: () => 1798700000000 });
  const html = views.home(app.exceptions(), OWNER);
  const src = extractInlineScript(html);

  // Build a minimal DOM where More contains ONLY station-disallowed links,
  // plus a second More that still has one allowed link (/p).
  const makeLink = (attrs) => {
    const el = { tag: 'A', attrs, removed: false, remove() { el.removed = true; } };
    return el;
  };
  const makeDetails = (links) => {
    const d = {
      tag: 'DETAILS',
      links,
      removed: false,
      removeAttribute() {},
      querySelector(sel) {
        if (sel === 'a') return d.links.find((a) => !a.removed) || null;
        return null;
      },
      remove() { d.removed = true; },
    };
    return d;
  };

  const onlyDisallowed = [
    makeLink({ href: '/usage' }),
    makeLink({ href: '/grants' }),
    makeLink({ href: '/collection' }),
    makeLink({ href: 'https://example.invalid/ship', rel: 'noreferrer noopener' }),
  ];
  const emptyMore = makeDetails(onlyDisallowed);

  const mixedLinks = [
    makeLink({ href: '/p' }),
    makeLink({ href: '/usage' }),
  ];
  const keptMore = makeDetails(mixedLinks);

  const newLink = makeLink({ href: '/new' });
  const allLinks = [newLink, ...onlyDisallowed, ...mixedLinks];
  const allDetails = [emptyMore, keptMore];

  const matchesLinkSel = (a, sel) => {
    if (sel.includes('a[rel]') && a.attrs.rel) return true;
    for (const path of ['/new', '/collection', '/usage', '/grants']) {
      if (sel.includes(`a[href="${path}"]`) && a.attrs.href === path) return true;
    }
    return false;
  };

  // Run stripStationNav by invoking it directly from the extracted inline script.
  const m = src.match(/const stripStationNav=\(\)=>\{[\s\S]*?\};/);
  assert.ok(m, 'stripStationNav definition found');
  const ctx = vm.createContext({
    clearStoredDrafts: () => {},
    document: {
      querySelectorAll(sel) {
        if (sel === 'header.top nav details.nav-more') return allDetails.filter((d) => !d.removed);
        return allLinks.filter((a) => !a.removed && matchesLinkSel(a, sel));
      },
    },
  });
  vm.runInContext(`${m[0]} stripStationNav();`, ctx);

  assert.equal(newLink.removed, true, '/new removed');
  assert.equal(onlyDisallowed.every((a) => a.removed), true, 'all disallowed links inside More removed');
  assert.equal(emptyMore.removed, true, 'empty More <details> removed when no links remain');
  assert.equal(keptMore.removed, false, 'non-empty More <details> stays when /p remains');
  assert.equal(mixedLinks[0].removed, false, '/p stays');
  assert.equal(mixedLinks[1].removed, true, '/usage removed from kept More');
});

test('T720: stripStationNav closes open More and resets summary when active disallowed page is stripped', () => {
  const app = makeApp({ now: () => 1798700000000 });
  const html = views.home(app.exceptions(), OWNER);
  const src = extractInlineScript(html);

  const makeLink = (attrs) => {
    const el = { tag: 'A', attrs, removed: false, remove() { el.removed = true; } };
    return el;
  };
  const activeClasses = new Set(['on']);
  const summary = {
    textContent: 'Library',
    classList: {
      remove(c) { activeClasses.delete(c); },
      contains(c) { return activeClasses.has(c); },
    },
  };
  const links = [
    makeLink({ href: '/p' }),
    makeLink({ href: '/collection', on: true }),
  ];
  const details = {
    open: true,
    removed: false,
    removeAttribute(attr) { if (attr === 'open') details.open = false; },
    querySelector(sel) {
      if (sel === 'a') return links.find((a) => !a.removed) || null;
      if (sel === 'a.on') return links.find((a) => !a.removed && a.attrs.on) || null;
      if (sel === 'summary') return summary;
      return null;
    },
    remove() { details.removed = true; },
  };

  const m = src.match(/const stripStationNav=\(\)=>\{[\s\S]*?\};/);
  assert.ok(m, 'stripStationNav definition found');
  const ctx = vm.createContext({
    clearStoredDrafts: () => {},
    document: {
      querySelectorAll(sel) {
        if (sel === 'header.top nav details.nav-more') return details.removed ? [] : [details];
        return links.filter((a) => !a.removed && sel.includes(`a[href="${a.attrs.href}"]`));
      },
    },
  });
  vm.runInContext(`${m[0]} stripStationNav();`, ctx);

  assert.equal(links[1].removed, true, '/collection link removed');
  assert.equal(details.removed, false, 'More stays because /p remains');
  assert.equal(details.open, false, 'open More closes on station downgrade');
  assert.equal(summary.textContent, 'More', 'private collection label cleared back to More');
  assert.equal(summary.classList.contains('on'), false, 'active class removed from summary');
});
