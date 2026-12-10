/* gpu-names.test.mjs: ruled GPU names from config (T302, L1-L4).
 * Verifies that one card can never become two queues, non-GPU resources and
 * past holdings stay untouched, and adding a card is strictly a config change. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeApp } from '../src/app.mjs';

const H = { name: 'boss', role: 'human' };
const HOUR = 60 * 60 * 1000;

const RULED_GPUS = [
  { resource: 'fermion-gpu', box: 'fermion', host: null, uuid: 'GPU-11111111-1111-1111-1111-111111111111', card: 'RTX 4090' },
  { resource: 'lepton-gpu', box: 'lepton', host: 'lepton-ssh', uuid: 'GPU-22222222-2222-2222-2222-222222222222', card: 'RTX 4090' },
  { resource: 'threadchip-gpu', box: 'threadchip', host: 'threadchip', uuid: 'GPU-33333333-3333-3333-3333-333333333333', card: 'RTX 3090' },
];

function rig(cfg = {}) {
  const clock = { t: Date.UTC(2030, 0, 1, 12, 0, 0) };
  const app = makeApp(
    {
      ntfy: { url: 'https://ntfy.example', topic: 'top', token: 'tk' },
      chillacks: { url: 'http://hub.example', from: 'board-bot', token: 'ht' },
      publicUrl: 'http://board.example:8150',
      wakeSettleSeconds: 0,
      gpus: RULED_GPUS,
      ...cfg,
    },
    { now: () => clock.t, fetch: async () => ({ ok: true, status: 200 }), log: () => {} },
  );
  app.store.human.signinCode(H.name, clock.t);
  const tok = {};
  for (const [n, r] of [['lead', 'foreman'], ['ann', 'seat'], ['bob', 'seat'], ['boxmon', 'collector']]) {
    tok[n] = app.store.tokens.mint(n, r, clock.t);
  }
  const as = (n) => app.store.tokens.verify(tok[n]);
  return { app, clock, as };
}

const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const refused = (r, wantText) => {
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.code, 'bad_request', JSON.stringify(r.body));
  if (wantText) assert.ok(r.body.message.includes(wantText), `expected "${wantText}" in "${r.body.message}"`);
  return r.body;
};

/* --- L4: 'lepton-gpu' and 'lepton 4090' must NEVER become two queues ---------------------------- */

test('L4: lepton-gpu and "lepton 4090" cannot become two queues', () => {
  const { app, as } = rig();
  // First seat requests the ruled name
  ok(app.api(as('ann'), 'POST', '/api/holdings/requests', {
    resource: 'lepton-gpu', terms: 'finetune run', lengthMinutes: 60,
  }));
  // Second seat tries the unruled name "lepton 4090" -> must be refused, naming "lepton-gpu"
  refused(
    app.api(as('bob'), 'POST', '/api/holdings/requests', {
      resource: 'lepton 4090', terms: 'eval run', lengthMinutes: 30,
    }),
    'lepton-gpu',
  );
  // Only ONE queue exists (lepton-gpu), never two
  const h = ok(app.api(H, 'GET', '/api/holdings'));
  const names = h.queues.map((q) => q.resource);
  assert.deepEqual(names, ['lepton-gpu']);
  assert.equal(h.queues[0].requests.length, 1);
});

/* --- L2: variants on hold_grant, hold_request, box check, queue pause, and reorder -------------- */

test('L2: unruled GPU names are refused with the right name on grant, queue request, check, pause, and reorder', () => {
  const { app, as, clock } = rig();

  // All of these name lepton-gpu and must be refused with "lepton-gpu" in the message
  const leptonVariants = [
    'lepton 4090',
    'Lepton-GPU',
    'lepton gpu',
    'lepton_gpu',
    'lepton rtx 4090',
    'lepton4090',
    'GPU-22222222-2222-2222-2222-222222222222',
    'gpu-22222222-2222-2222-2222-222222222222',
  ];

  for (const bad of leptonVariants) {
    // Queue request
    refused(
      app.api(as('ann'), 'POST', '/api/holdings/requests', { resource: bad, terms: 'work', lengthMinutes: 30 }),
      'lepton-gpu',
    );
    // Direct hold_grant
    refused(
      app.api(as('lead'), 'POST', '/api/holdings', { resource: bad, holder: 'ann', terms: 'work', until: clock.t + HOUR }),
      'lepton-gpu',
    );
    // Collector box check
    refused(
      app.api(as('boxmon'), 'POST', '/api/holdings/check', { resource: bad, pass: true, summary: 'idle' }),
      'lepton-gpu',
    );
    // Queue pause
    refused(
      app.api(as('lead'), 'POST', `/api/holdings/queues/${encodeURIComponent(bad)}/pause`, { paused: true, reason: 'hold' }),
      'lepton-gpu',
    );
    // Queue reorder
    refused(
      app.api(as('lead'), 'POST', `/api/holdings/queues/${encodeURIComponent(bad)}/reorder`, { order: ['R1'], reason: 'sort' }),
      'lepton-gpu',
    );
  }

  // Other two ruled cards are identified accurately too (including "<box|host> card ..." phrases)
  refused(
    app.api(as('ann'), 'POST', '/api/holdings/requests', { resource: 'Fermion 4090', terms: 'work', lengthMinutes: 30 }),
    'fermion-gpu',
  );
  refused(
    app.api(as('ann'), 'POST', '/api/holdings/requests', { resource: 'GPU-11111111-1111-1111-1111-111111111111', terms: 'work', lengthMinutes: 30 }),
    'fermion-gpu',
  );
  for (const [phrase, want] of [
    ['fermion card 0', 'fermion-gpu'],
    ['lepton card', 'lepton-gpu'],
    ['lepton-ssh card 0', 'lepton-gpu'],
    ['threadchip graphics card', 'threadchip-gpu'],
  ]) {
    refused(
      app.api(as('ann'), 'POST', '/api/holdings/requests', { resource: phrase, terms: 'work', lengthMinutes: 30 }),
      want,
    );
    refused(
      app.api(as('lead'), 'POST', '/api/holdings', { resource: phrase, holder: 'ann', terms: 'work', until: clock.t + HOUR }),
      want,
    );
    refused(
      app.api(as('boxmon'), 'POST', '/api/holdings/check', { resource: phrase, pass: true, summary: 'idle' }),
      want,
    );
  }
  refused(
    app.api(as('ann'), 'POST', '/api/holdings/requests', { resource: 'threadchip 3090', terms: 'work', lengthMinutes: 30 }),
    'threadchip-gpu',
  );
  refused(
    app.api(as('ann'), 'POST', '/api/holdings/requests', { resource: 'RTX 3090', terms: 'work', lengthMinutes: 30 }),
    'threadchip-gpu',
  );

  // Ambiguous model (both fermion and lepton have RTX 4090) names both candidates
  const amb = refused(
    app.api(as('ann'), 'POST', '/api/holdings/requests', { resource: 'RTX 4090', terms: 'work', lengthMinutes: 30 }),
    'fermion-gpu',
  );
  assert.ok(amb.message.includes('lepton-gpu'), amb.message);

  // Unknown GPU names and unknown UUIDs are refused and list all ruled names
  for (const unknown of ['other-gpu', 'gpu0', 'GPU-deadbeef-1111-2222-3333-444444444444']) {
    const r = refused(
      app.api(as('ann'), 'POST', '/api/holdings/requests', { resource: unknown, terms: 'work', lengthMinutes: 30 }),
      'fermion-gpu',
    );
    assert.ok(r.message.includes('lepton-gpu') && r.message.includes('threadchip-gpu'), r.message);
  }

  // The three ruled names themselves are accepted everywhere (and paused GPU queue stays paused: A212)
  for (const good of ['fermion-gpu', 'lepton-gpu', 'threadchip-gpu']) {
    ok(app.api(as('lead'), 'POST', `/api/holdings/queues/${encodeURIComponent(good)}/pause`, { paused: true, reason: 'A212 manual grants' }));
    ok(app.api(as('boxmon'), 'POST', '/api/holdings/check', { resource: good, pass: true, summary: '0 MiB used' }));
    const req = ok(app.api(as('ann'), 'POST', '/api/holdings/requests', { resource: good, terms: 'work', lengthMinutes: 30 }));
    assert.equal(req.request.state, 'queued');
    assert.equal(req.queueAction.action, 'paused');
  }
});

/* --- L1: adding a card is a config change (inline, gpusFile, or string shorthand) -------------- */

test('L1: adding a card via config (inline, gpusFile, or string shorthand) works with no code change', () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-gpus-'));
  try {
    // 1. gpusFile with fleet-ops collectors/gpus.json shape + a 4th card
    const file = join(dir, 'gpus.json');
    writeFileSync(file, JSON.stringify({
      thresholdMiB: 2048,
      gpus: [
        ...RULED_GPUS,
        { resource: 'nova-gpu', box: 'nova', host: 'nova', uuid: 'GPU-44444444-4444-4444-4444-444444444444', card: 'RTX 5090' },
      ],
    }));
    const { app, as } = rig({ gpus: undefined, gpusFile: file });
    ok(app.api(as('ann'), 'POST', '/api/holdings/requests', { resource: 'nova-gpu', terms: 'run', lengthMinutes: 30 }));
    refused(
      app.api(as('bob'), 'POST', '/api/holdings/requests', { resource: 'nova 5090', terms: 'run', lengthMinutes: 30 }),
      'nova-gpu',
    );
    refused(
      app.api(as('bob'), 'POST', '/api/holdings/requests', { resource: 'GPU-44444444-4444-4444-4444-444444444444', terms: 'run', lengthMinutes: 30 }),
      'nova-gpu',
    );

    // 2. String shorthand list in config
    const { app: app2, as: as2 } = rig({ gpus: ['fermion-gpu', 'lepton-gpu', 'threadchip-gpu'] });
    ok(app2.api(as2('ann'), 'POST', '/api/holdings/requests', { resource: 'lepton-gpu', terms: 'run', lengthMinutes: 30 }));
    refused(
      app2.api(as2('bob'), 'POST', '/api/holdings/requests', { resource: 'lepton 4090', terms: 'run', lengthMinutes: 30 }),
      'lepton-gpu',
    );
    refused(
      app2.api(as2('bob'), 'POST', '/api/holdings/requests', { resource: 'Lepton-GPU', terms: 'run', lengthMinutes: 30 }),
      'lepton-gpu',
    );

    // 3. Startup rejects malformed config or typo key ("gpu" instead of "gpus")
    assert.throws(() => makeApp({ gpu: ['lepton-gpu'] }), /gpus/);
    assert.throws(() => makeApp({ gpus: 'lepton-gpu' }), /gpus/);
    assert.throws(() => makeApp({ gpus: [{ resource: 'lepton-gpu' }, { resource: 'lepton-gpu' }] }), /duplicate/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* --- L3: non-GPU resources and past holdings are completely untouched --------------------------- */

test('L3: non-GPU resources are accepted as today and past holdings under old names stay intact', () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-past-'));
  try {
    const db = join(dir, 'muster.db');
    const clock = { t: Date.UTC(2030, 0, 1, 12, 0, 0) };

    // Before gpus config existed, an old holding was recorded under "lepton 4090"
    const oldApp = makeApp({ db, wakeSettleSeconds: 0 }, { now: () => clock.t, log: () => {} });
    oldApp.store.human.signinCode(H.name, clock.t);
    const leadTok = oldApp.store.tokens.mint('lead', 'foreman', clock.t);
    const annTok = oldApp.store.tokens.mint('ann', 'seat', clock.t);
    const boxTok = oldApp.store.tokens.mint('boxmon', 'collector', clock.t);
    const oldHold = ok(oldApp.api(oldApp.store.tokens.verify(leadTok), 'POST', '/api/holdings', {
      resource: 'lepton 4090', holder: 'ann', terms: 'legacy run', until: clock.t + HOUR,
    })).holding;
    oldApp.store.close();

    // Restart with gpus config enabled
    const app = makeApp({ db, gpus: RULED_GPUS, wakeSettleSeconds: 0 }, { now: () => clock.t, log: () => {} });
    try {
      const lead = app.store.tokens.verify(leadTok);
      const ann = app.store.tokens.verify(annTok);
      const boxmon = app.store.tokens.verify(boxTok);

      // Past holding is NOT renamed and can still be extended and closed by id
      const view = ok(app.api(H, 'GET', '/api/holdings'));
      const found = view.held.find((x) => x.id === oldHold.id);
      assert.ok(found, 'past holding must survive reload');
      assert.equal(found.resource, 'lepton 4090');
      ok(app.api(lead, 'POST', `/api/holdings/${oldHold.id}/extend`, { until: clock.t + 2 * HOUR, reason: 'finishing' }));
      ok(app.api(ann, 'POST', `/api/holdings/${oldHold.id}/close`, { reading: 'released cleanly' }));
      const afterClose = ok(app.api(H, 'GET', '/api/holdings'));
      assert.equal(afterClose.recent.find((x) => x.id === oldHold.id).resource, 'lepton 4090');

      // New requests for "lepton 4090" are now refused
      refused(
        app.api(ann, 'POST', '/api/holdings/requests', { resource: 'lepton 4090', terms: 'new run', lengthMinutes: 30 }),
        'lepton-gpu',
      );

      // Non-GPU resources (even naming a box, or a bare "sd card") are taken as today
      for (const nonGpu of ['fermion-disk', 'lepton-nvme', 'lepton-cpu', 'threadchip-backup', 'nas-pool', 'staging-db', 'port-8080', 'lepton', 'sd card']) {
        ok(app.api(boxmon, 'POST', '/api/holdings/check', { resource: nonGpu, pass: true, summary: 'free' }));
        const g = ok(app.api(lead, 'POST', '/api/holdings', {
          resource: nonGpu, holder: 'ann', terms: 'non-gpu work', until: clock.t + HOUR,
        }));
        assert.equal(g.holding.resource, nonGpu);
      }
    } finally {
      app.store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
