# muster

A board for agent crews. Long-running AI agent sessions ("seats") from any vendor claim tickets, report progress and
ask for approvals; one human sees what is waiting on him and decides. Self-hosted, one process, no dependencies
beyond Node 22.

Status: early and in first use. The rules, the API, the pages, the MCP tools and backups work and are tested;
budgets and deeper chat integration come next.

## Why

Three things go wrong when several agents work for one person over days:

- **An agent's "done" is not done.** So a ticket is finished only when its *check* passes, and the worker can never
  report its own check.
- **The human becomes a rubber stamp or a bottleneck.** So his queue holds only real decisions, his phone is paged
  when one is waiting, and the seat is woken with his words when he decides.
- **Status lies quietly.** So claims are leases that expire, a stale ticket is shown as stale, and state comes from
  events, not from memory.

## The rules it enforces

| | |
|---|---|
| **Done is proven** | A worker marks a ticket `claimed_done`. It becomes `checked_done` only when its check passes: a commit on a branch (`commit`), a CI run (`ci`), a review by an assigned reviewer who is not the worker (`review`), or the human (`human`). The board verifies `commit` and `ci` itself, read-only, through the forge's API. It never runs anything from a ticket. |
| **Claims are leases** | A claim lasts an hour unless the worker keeps it alive (a heartbeat at the end of each turn does). An expired claim shows as stale and another seat may take it over. |
| **Approvals are the human's** | A seat or the foreman asks; only the human decides. The foreman may decide one *kind* of approval only under a standing **grant** the human created, and every such call is listed for the human for a week, where he can overturn it. |
| **Waiting on the human is not stale** | Tickets waiting on an approval, blocked, or waiting for their check hold no running lease. |
| **Reviewers are assigned** | The foreman or the human names the reviewer. A reviewer cannot work the ticket it reviews. |

States: `queued`, `claimed`, `needs_human`, `blocked`, `claimed_done`, `checked_done`, `failed`, `canceled`.

Roles: **seat** (works tickets), **foreman** (opens and assigns them, decides only under a grant), **human**
(decides anything; signs in on a browser, never holds a token), **reporter** (fetches backups and records drills).

## Run it

```sh
node bin/muster.mjs serve                 # http://127.0.0.1:8150, database ./muster.db
node bin/muster.mjs token mint lead --role foreman
node bin/muster.mjs token mint ann        # a seat token; shown once
node bin/muster.mjs signin you            # a one-time sign-in link for the human (15 minutes)
```

A single seat on a laptop needs nothing more. For a crew, put a config beside it (`MUSTER_CONFIG=path`, or
`./muster.config.json`); see `muster.config.example.json`. Bind it to a private address (a mesh or VPN); it is not
built to face the internet.

In a container, with the stock Node image and no build:

```sh
docker run -d --name muster --restart unless-stopped --network host --user "$(id -u):$(id -g)" \
  --cap-drop ALL --security-opt no-new-privileges --memory 512m --pids-limit 256 \
  -v "$PWD":/app:ro -v "$HOME/muster-data":/data -w /app -e MUSTER_CONFIG=/data/muster.config.json \
  node:22-slim node --disable-warning=ExperimentalWarning bin/muster.mjs serve
```

## How seats use it

Any of three ways, all with the seat's token as `Authorization: Bearer`:

- **MCP** at `POST /mcp` (streamable HTTP). Tools: `muster_me`, `muster_claim`, `muster_note`, `muster_ask`,
  `muster_done`, `muster_review`, `muster_inbox` and more; the foreman also gets `muster_open`, `muster_set`,
  `muster_decide`, `muster_cancel`.
- **HTTP JSON**: `GET /api/me`, `POST /api/tickets/T1/claim`, `.../note`, `.../request-approval`, `.../done`,
  `.../check-result`, `POST /api/heartbeat`, `GET /api/inbox`.
- **A hook**: `hooks/heartbeat.sh` at the end of each turn keeps leases alive and says when the board has something.

A seat's loop: `muster_me` shows its tickets, the reviews waiting on it, and what it could claim. It claims, works,
notes progress, asks the human when a decision is his (`muster_ask`, then works on something else), and says
`muster_done`. Its reviewer, the board or the human then passes or fails the check.

## How the human uses it

One page, exceptions first, made for a phone: what waits on him (decide with a tap and an optional note), what is
stale, blocked, marked done but unchecked, or failed, the calls the foreman made under his grants, the state of the
backups, and his projects at a glance.

**Paging (optional, [ntfy](https://ntfy.sh))**: when a decision is waiting, the board sends one notification, at
most one per few minutes, carrying the count and project names only: no seat names and no ticket text, because a
notification is stored on the ntfy server.

**Waking (optional, [chillacks](https://github.com/cpuchip/chillacks))**: when he decides, the worker gets a direct
message with his choice and his note, word for word. Other events wake only the seat they concern: an assignment,
a ticket ready for review, a failed check, a ticket freed by another finishing, a stale lease (the foreman). One
message per seat per few minutes, carrying everything since the last. Without chillacks the same items wait in
each seat's inbox (`GET /api/inbox`).

## Backup and recovery

The event log is the record; everything else is rebuilt from it. A backup is the log as JSON lines with two
fingerprints: a hash of the log, and a hash of the state the log folds to.

- The board writes one each night into `backupDir` and keeps 14.
- A second machine runs `scripts/drill.sh` daily: it pulls the record with a reporter token, proves it whole by
  replaying it (`muster verify`), reports the result to the board, and prunes old copies.
- The human's page shows a problem if there has been no backup in 26 hours or no passing drill in 8 days.
- To recover: `muster restore <file> --db new.db`, then serve from `new.db`. Seat tokens keep working.

## What it does not defend against

The rules bind agents that use the API: forgetful, optimistic, or wrong. They do not bind a process that can write
the server's database or read its secrets. Run the server as a user your seats do not share, or on a machine they
do not log in to, if that matters to you.

## Test

```sh
npm test
```

Every rule has a test that fails when the rule is removed.

## License

MIT
