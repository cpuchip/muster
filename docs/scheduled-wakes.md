# Scheduled Wakes, Dated Gates, and Event Triggers

This document describes Muster's scheduled wake system: Phase 1 (implemented in rules 12) and the designs for Phase 2 (recurring tickets) and Phase 3 (condition-based gates).

---

## Phase 1: `notBefore`, Dated Gates, and Paced Wakes (Implemented)

Phase 1 lets the router (`foreman`), a project's lead, or the human schedule tickets to wake at a specific UTC time, bundle related waiting work behind a single dated gate ticket, and deliver cascades through a paced, priority-ordered wake queue.

### 1. `notBefore` on any queued ticket

- **Field:** `notBefore` on `POST /api/tickets` (`muster_open`) and `POST /api/tickets/:id/set` (`muster_set`).
- **Accepted values:**
  - ISO-8601 UTC timestamp with explicit `Z` or `±HH:MM` offset (for example `"2026-12-07T02:00:00Z"`). Timezone-less strings and invalid calendar dates (such as February 30) are rejected with `400 bad_request`.
  - Finite epoch milliseconds in `[2000-01-01T00:00:00Z, 2100-01-01T00:00:00Z]`.
  - `null` to clear `notBefore` (via `set` while `queued`).
- **Behavior before `notBefore`:**
  - Opening, assigning, or reassigning the ticket does not wake its worker.
  - `claim` is refused with `409 not_before`, and the ticket is omitted from `claimable` in `GET /api/me`.
  - The ticket is not counted as idle while waiting on `notBefore`, and its idle clock starts at `notBefore` (or when its last blocker closes, whichever is later).
  - The board displays a `wakes at <UTC>` badge on the ticket list and ticket page.
- **Combination with `blockedBy`:**
  - Both conditions must hold. If all blockers close before `notBefore`, the ticket stays quiet until `notBefore` arrives (`tick()` emits a single `scheduled` wake). If `notBefore` passes while a blocker is still open, the ticket wakes when the last blocker closes (`check_result` or `gate_close` emits an `unblocked` wake).
  - A persistent `wake_at_told_<id>` marker in `store.meta` prevents duplicate `scheduled` wakes across restarts and ticks.

### 2. Dated gate tickets (`gate: true`)

A gate ticket represents a shared milestone or time boundary (for example `"Claude budget resets 12-07 02:00Z"`). Other tickets put the gate in their `blockedBy` list.

- **Invariants:**
  - Requires `notBefore`.
  - Must have no `worker`, no `reviewer`, no `readers`, no `goal`, and `epic` must be false.
  - Cannot be `claim`ed or `reassign`ed (`409 is_gate`).
  - Does not trigger the `"has no check"` warning when opened.
- **Automatic close:**
  - On `tick()`, once `now >= notBefore` and all of the gate's own `blockedBy` tickets are closed, the board records a `gate_close` event (`state = 'checked_done'`, `closedHow = 'gate'`).
  - Chained gates (`G1` blocking `G2` blocking work tickets) close in topological order within the same tick if both times have arrived.
  - `gate_close` cascades `unblocked` wakes to every queued non-gate ticket whose `blockedBy` includes the gate, provided its remaining blockers are closed and its own `notBefore` (if any) has passed.
  - If a gate is canceled instead, downstream tickets appear under `Dead-blocked` as usual. If a closed gate is reopened by the human, `gate` and `notBefore` are cleared so `tick()` does not immediately re-close it.

### 3. Paced wake queue

All outbound DMs pass through `planPacedWakes()` in `src/wake.mjs`. Both `deliver()` and the board's visible queue (`GET /api/wakes`, `exceptions().wakeQueue`, and the Home page `"Wake queue"` panel) use the same planner so the displayed order matches delivery order.

- **Priority order (highest first):**
  1. **Tier 0 (urgent):** human stops and direct notes (`overturned`, `canceled`, `failed`, `held`, `said`, `file:*`).
  2. **Tier 1 (active work):** decisions, answers, failed checks, holds lifted, triage, reviews, stale leases, reopenings.
  3. **Tier 2 (ready work and cascades):** `unblocked`, `scheduled`, `assigned`, `read`, `reassigned`, `lead`, `passed`, `unanswered`.
  4. **Tier 3 (idle nudges):** `idle`.
  - Within the same tier: configured `projectOrder` first, then downstream unblock leverage (tickets blocking more open tickets go first), then oldest queued item (`at`, `id`).
- **No waking a busy seat for new work:**
  - A seat holding at least one non-stale `claimed` ticket is considered busy (`busySeatsAt(now)`).
  - Work-start wakes (`unblocked`, `scheduled`, `assigned`, `idle`) for a busy seat stay queued with status `seat busy` until the seat moves its claimed ticket out of `claimed` (done, blocked, awaiting approval, or closed).
  - Urgent and active-ticket wakes (tiers 0 and 1, such as human notes, overturns, cancellations, or review requests) still reach a busy seat immediately.
- **Rate limits (configurable in `config.json`):**
  - `wakeGapMinutes` (default `3`, configurable to `1` for one-per-seat-per-minute pacing): minimum gap between DMs to the same seat.
  - `wakeSettleSeconds` (default `45`): short coalesce window so a burst for one seat becomes one DM.
  - `wakeRoomPerMinute` (default `6`): maximum outbound wake DMs across the whole room per `wakeRoomWindowSeconds` (default `60`).
  - `wakeMaxItemsPerDm` (default `10`): maximum ticket lines bundled into a single DM; overflow stays queued for the seat's next gap.
- **Obsolete wake pruning:** If a queued work-start wake's ticket closes while waiting in the paced queue, `deliver()` marks it delivered without sending a stale DM.

### 4. Permissions

Only the router (`foreman`), the project's lead (`lead`), or the human (`human`) may set `notBefore` or `gate` on `open` or `set`. A regular seat receives `403 role`. Both fields may only be edited while the ticket is `queued`.

---

## Phase 1b: Holding Queue for Shared Hardware (Implemented)

Phase 1b turns shared hardware holdings (`lepton-gpu`, `fermion-gpu`, `threadchip-gpu`, box CPUs) into self-serving per-resource queues backed by collector box checks and routed through the same paced wake queue.

### 1. Requesting a resource and queue visibility

- Any seat (or the router or human) posts `POST /api/holdings/requests` (or MCP `muster_hold_request`) with `{ resource, terms, lengthMinutes, ticket? }`.
- The request joins that resource's queue (`R1`, `R2`, ...) with its 1-based `place` and `estimatedStartAt` (computed cumulatively from the active holding's `until` and earlier requests' lengths, or `null` when paused).
- Active holdings, queues, places, estimates, paused reasons, and the latest collector box check are returned by `GET /api/holdings` (MCP `muster_holdings`) and rendered on `/holdings`.

### 2. Automatic handoff gated on a box read

- When the current holder (or the router or human) closes a holding via `POST /api/holdings/:id/close` (MCP `muster_hold_close`) with its release `reading`, the resource becomes idle and waits for a fresh post-close collector box check (`POST /api/holdings/check`, `collector` token only).
- **Box check payload:** `{ resource, pass: true|false, summary, at?, metrics? }` where `metrics` accepts only finite numbers and booleans (data, never instructions).
- **Causality and freshness:** A collector check must be fresh (`now - at <= boxCheckMaxAgeMinutes`, default 10 min) and recorded at or after the previous holding closed (`chk.at >= prev.closed.verifiedAt`).
- **Passing check:** The board records an automatic `hold_grant` for the head queued request (recording `request`, optional `ticket`, and the passing `boxCheck` snapshot on the event for deterministic replay), guarantees zero overlap with any active holding, and wakes the new holder (`hold_granted`, tier 1 under the same paced wake queue).
- **Failed check (dirty box):** The board records `hold_queue_pause` (`paused: true`, `failedCheck`), stops the queue so nothing is granted on a dirty box, and wakes the router immediately (`hold_check_failed`, tier 0). Grants resume only after the box is clean, a fresh passing check arrives, and the router or human resumes the queue with a reason.

### 3. Router and human controls (with reasons on the record)

Only `foreman` or `human` may perform queue overrides, and every override records a required `reason` in the event log:
- **Reorder:** `POST /api/holdings/queues/:resource/reorder` (`{ order: [...], reason }`).
- **Move to end:** `POST /api/holdings/requests/:id/move-end` (`{ reason }`).
- **Refuse:** `POST /api/holdings/requests/:id/refuse` (`{ reason }`), waking the requester (`hold_refused`).
- **Pause / resume:** `POST /api/holdings/queues/:resource/pause` (`{ paused: true|false, reason }`).
- Requesters may also withdraw their own queued request via `POST /api/holdings/requests/:id/withdraw`.

### 4. Overrun handling (never preempts)

When an active holding runs past its `until`, `tick()` notifies the holder once (`hold_overrun`), and if still unclosed after `holdOverrunForemanMinutes` (default 15 min), notifies the router once. The next request in line waits and never preempts the running holder.

---

## Phase 2: Recurring Tickets (Design)

Phase 2 automates repeating work (for example weekly dependency audits, daily backup verification reviews, or monthly license checks) by opening a fresh normal ticket on each cadence without ever piling up duplicate open tickets.

### Core invariant: never two open at once

A schedule tracks `lastTicketId` (the most recent ticket it opened). When a scheduled tick arrives:

- If `lastTicketId` is still in `OPEN` (`queued`, `claimed`, `blocked`, `awaiting_approval`, `claimed_done`), **do not open a new ticket**.
- Record a non-spamming skip (`lastSkippedAt`, `skippedCount`) on the schedule state and surface it on the board under Schedules (for example `"skipped 2026-12-14 07:00Z: T312 still open"`).
- Once `lastTicketId` reaches a `CLOSED` state (`checked_done`, `canceled`, `failed`), the next cadence boundary opens a fresh ticket.

This guarantees that an unworked or slow recurring job never floods the board with 10 copies of the same task.

### Schedule definition

A schedule is an event-sourced entity stored alongside projects and tickets (rules 13):

```json
{
  "id": "S1",
  "project": "workspace",
  "title": "Weekly backup restore check",
  "why": "Verify the latest offsite bundle restores cleanly.",
  "worker": "agy-fermion",
  "reviewer": "workspace-basecamp",
  "check": { "kind": "review" },
  "labels": ["recurring", "ops"],
  "cadence": {
    "kind": "weekly",
    "weekday": 1,
    "hourUtc": 7,
    "minuteUtc": 0
  },
  "active": true,
  "nextRunAt": 1797231600000,
  "lastTicketId": "T312",
  "lastRunAt": 1796626800000,
  "lastSkippedAt": null,
  "skippedCount": 0
}
```

### Supported cadence formats (strict UTC, no cron parser dependencies)

Keep cadence explicit and self-describing in UTC to avoid DST ambiguity and external packages:

- `{ "kind": "interval", "hours": 24 }` (integer `1..720`, anchored from `anchorAt` or creation time).
- `{ "kind": "daily", "hourUtc": 7, "minuteUtc": 0 }`.
- `{ "kind": "weekly", "weekday": 1, "hourUtc": 7, "minuteUtc": 0 }` (`0` = Sunday .. `6` = Saturday).
- `{ "kind": "monthly", "day": 1, "hourUtc": 7, "minuteUtc": 0 }` (`day` `1..28`, avoiding short-month surprises).

### Events and deterministic replay

1. `schedule_set` (create or update a schedule): allowed only for `human`, `foreman`, or the project's `lead`. Validates template fields with the same checks as `open` (project exists, named worker/reviewer holds a token, no invalid check).
2. `schedule_pause` / `schedule_resume` / `schedule_delete`: same role check. Pausing preserves `lastTicketId` and stops future runs; resuming advances `nextRunAt` to the next future boundary rather than backfilling missed runs.
3. `schedule_fire` (emitted by `BOARD` inside `tick()` when `active && now >= nextRunAt`):
   - If `lastTicketId` is still `OPEN`: emits `schedule_skip` (updating `lastSkippedAt`, `skippedCount`, and advancing `nextRunAt` to the next boundary after `now`). No ticket is opened and no seat is woken (an optional lead warning fires only after `N` consecutive skips, default 2).
   - Otherwise: emits a normal `open` event tagged with `schedule: "S1"` and advances `nextRunAt` to the next boundary strictly after `now`.
   - Because `open` is recorded in the event log with its real timestamp and fields, backups and replays reconstruct every generated ticket identically without re-running cadence math.

### Integration with Phase 1

- Every ticket spawned by a schedule passes through the normal `wakes()` and `planPacedWakes()` pipeline. If 20 schedules fire at `00:00Z` on Monday, the paced queue drains them smoothly without flooding chillacks or interrupting busy seats.
- Generated tickets carry a `schedule` back-link (`S1`) shown on the ticket page and on the schedule's history table.
- A recurring ticket is just a regular ticket once opened: it can be claimed, reassigned, blocked, reviewed, or canceled independently of the schedule.

### API and MCP surface (Phase 2)

- `GET /api/schedules`, `POST /api/schedules`, `POST /api/schedules/:id/set`, `POST /api/schedules/:id/pause`, `POST /api/schedules/:id/resume`, `POST /api/schedules/:id/delete`.
- MCP tools `muster_schedule_list` and `muster_schedule_set` (restricted to lead, foreman, human).

---

## Phase 3: Condition-Based Gates (Design)

Phase 3 extends Phase 1's dated gates so a gate can also close when an external collector reports a machine or service condition: GPU idle, host RAM below a threshold, a local service healthy, or a model budget reading above a floor.

### Core security rule: conditions are data, never instructions

Collectors run on hosts and read external telemetry (nvidia-smi, `/proc/meminfo`, systemd/HTTP health checks, provider usage APIs). That telemetry crosses a trust boundary.

- **Signals carry typed scalar measurements only:** `{ name, value, unit, observedAt }`, where `value` is a finite JSON number, a boolean, or a short allow-listed status enum (`"up"`, `"down"`, `"degraded"`).
- **No free text, no shell commands, no URLs, no prompt payloads:** The board rejects any extra fields or string values outside the enum allow-list. Nothing from a collector is ever interpolated into agent instructions or shell invocations.
- **Pure predicate evaluation on the board:** Gate conditions are declarative comparisons authored only by `human`, `foreman`, or project `lead`, evaluated purely in JS against the latest validated reading. A compromised collector can at worst report a false scalar reading for its own scoped signals; it cannot inject instructions into a ticket or wake message.

### Collector authentication and scope

Reuse the existing `collector` token role (currently used for `POST /api/hub` and `POST /api/usage`):

- Each collector holds its own scoped token with an explicit signal prefix allow-list (for example `fermion-hw-collector` may only post signals prefixed `host.fermion.*`; `budget-collector` may only post `budget.*`).
- A collector token cannot open, edit, claim, or close tickets directly; it can only `POST /api/signals`.
- Signals are operational telemetry stored in a dedicated table (not the ticket event log, matching `hub` and `usage` snapshots), so noisy 30-second readings do not bloat backups.

### Signal payload (`POST /api/signals`)

```json
{
  "collectedAt": 1796626800000,
  "signals": [
    { "name": "host.fermion.gpu0.util_pct", "value": 4 },
    { "name": "host.fermion.gpu0.vram_free_mb", "value": 21400 },
    { "name": "host.fermion.ram_free_mb", "value": 48200 },
    { "name": "service.lepton.vllm.up", "value": true },
    { "name": "budget.claude.remaining_pct", "value": 85 }
  ]
}
```

Validation rules:
- `name`: lowercase dotted identifier `/^[a-z][a-z0-9_.-]{1,80}$/`, matching the collector token's allowed prefixes.
- `value`: finite `number` or `boolean` (or enum `"up" | "down" | "degraded"`).
- `collectedAt`: must not be in the future beyond small clock skew (for example `+2m`) and must not replace a newer reading for the same signal name.

### Condition predicates on a gate ticket

A gate ticket (`gate: true`) in Phase 3 may have:
- `notBefore` alone (Phase 1 dated gate),
- `condition` alone (pure condition gate), or
- both `notBefore` and `condition` (earliest time AND condition must both hold).

```json
{
  "title": "Fermion GPU0 free for eval sweep",
  "project": "workspace",
  "gate": true,
  "notBefore": "2026-12-07T02:00:00Z",
  "condition": {
    "all": [
      { "signal": "host.fermion.gpu0.util_pct", "op": "<=", "value": 10 },
      { "signal": "host.fermion.gpu0.vram_free_mb", "op": ">=", "value": 18000 }
    ],
    "forSeconds": 180,
    "maxAgeSeconds": 120
  }
}
```

Supported operators: `==`, `!=`, `<`, `<=`, `>`, `>=` (type-checked: numeric comparisons require numeric values; `==` and `!=` work on booleans and enums).

### Anti-flapping and staleness safeguards

1. **Staleness (`maxAgeSeconds`, default `300`):** If the collector stops reporting and `now - reading.collectedAt > maxAgeSeconds`, the reading is treated as unknown (`false`), never true. A dead collector fails closed.
2. **Sustain window (`forSeconds`, default `60`):** The board records `conditionMetSince` in `store.meta` when all clauses first evaluate true, and resets it immediately if any clause becomes false or stale. The gate closes only when `now - conditionMetSince >= forSeconds`. This prevents a 2-second GPU dip between batches from triggering a 20-ticket cascade.
3. **Deterministic replay on close:** When the condition holds for `forSeconds` (and `notBefore` + `blockedBy` are met), `tick()` emits `gate_close` with a compact, factual `evidence` snapshot of the readings that satisfied it (signal names, values, and `collectedAt` timestamps). Replay and backup verification trust the recorded `gate_close` event and never need the live signals table.
4. **Visibility on the board:** Open condition gates show each clause's current value, freshness age, and sustain progress (for example `host.fermion.gpu0.util_pct = 4 <= 10 (held 120s / 180s, reading 15s old)`) on the ticket page and under a `Gates` summary.
5. **Pacing reuse:** When a condition gate closes, it emits the exact same `gate_close` cascade as a Phase 1 dated gate, so `planPacedWakes()` automatically prioritizes, paces, and suppresses wakes for busy seats.

### Rollout order

1. **Phase 1 (this branch):** `notBefore`, dated `gate` tickets, `gate_close`, paced wake queue, board visibility.
2. **Phase 2:** Recurring ticket schedules (`S1`, `schedule_*` events, single-open-instance guard).
3. **Phase 3:** Scoped `collector` signal ingestion (`POST /api/signals`), declarative condition predicates on gates, sustain and staleness checks, and host collector scripts (`fermion`, `lepton`).
