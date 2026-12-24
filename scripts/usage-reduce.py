#!/usr/bin/env python3
"""usage-reduce.py: tokens per seat per day from one box's Claude Code session logs, as numbers only.

Runs on the box whose logs it reads, standard library only, so it can be piped over ssh and installed nowhere:

    python3 -I - --box boxb --skip church < scripts/usage-reduce.py

The collector sends the session ids the lanes record as a first line, __NAMES__ = '<base64 JSON {id: seat}>', ahead
of this script on standard input (a command line is too short for them); --names does the same for a test.

Of each assistant message it keeps only the token counts (input, output, cache read, cache write) and the time, and
for its price the model the API names, the cache writes split by how long they are kept, the web searches, and whether
it ran fast, in the US only, or with a prompt over 100,000 tokens. Of the harness's own entries it counts two: the one
that ends each turn, and each compaction with the size it records. A model name is kept only if it has a model's shape.

Naming a session, in this order:
1. The session ids the lanes record (the collector reads them from the lanes and their history). A session named
   this way as a seat in --skip is never opened. Any other session's own SessionStart entry is still read, and if
   it names a seat in --skip, the skip wins and nothing of it is counted.
2. The SessionStart hook's own entry in the log (an attachment whose hookEvent is SessionStart) that says which lane
   the session claimed. Only that entry is read for it, never the text of a message.
3. For a seat that keeps no lane, the name the hub answered the session's own chillacks sends with ("sent as <name>
   ->"), read only from the results of chillacks_send calls.
4. Else the session is unnamed.
A session found to be a seat in --skip by 2 or 3 is not read past that entry, and nothing of it is counted. When
more than 150 names have numbers, the smallest are counted together as more-names.

A subagent's log counts toward the session that started it; one whose session is not known is not read. A message
logged more than once (once per block, or copied into a resumed session) is counted once, by its message id and
request id, taking the largest of each count among its copies, under the session it was first seen in (logs are
read oldest first). A line that cannot be read is counted as unreadable and skipped; nothing from it is printed.

Codex and agy seats are read too, from ~/.codex/sessions and every ~/.gemini/antigravity-cli*/brain (see others()): token
counts, the model, and turns, nothing else. They run on flat plans, so the page keeps them apart from the Claude dollars.
It prints one JSON object of names, model names, dates and numbers, and on any failure exits 1 and prints nothing.
"""
import argparse, base64, json, os, re, sys, time
from datetime import datetime, timezone

DAY = 86400
LANE = re.compile(r'Your lane: \.mind/sessions/([A-Za-z0-9_.-]{1,64})\.md')
SENT = re.compile(r'sent as ([A-Za-z0-9][A-Za-z0-9_.-]{0,63}) ->')
NAME = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$')
MODEL = re.compile(r'^[a-z0-9][a-z0-9._-]{0,63}$')
LONG = 100000  # a prompt longer than this is priced higher on some models


def model_of(m):
    """the model a message names, without a context-size suffix such as [1m]; anything else is other-model"""
    m = m.split('[', 1)[0] if isinstance(m, str) else ''
    return m if MODEL.match(m) else 'other-model'


LONG_PRICED = ('claude-haiku-5-5',)  # the models priced by prompt length (the published list, 2026-11-27)


def price_key(model, fast, us, vals):
    # vals: input, output, cache read, 5-minute write, 1-hour write; +long only where the list prices by prompt length,
    # so the other models keep one key each and the board's eight a day go to real models
    long = model.startswith(LONG_PRICED) and vals[0] + vals[2] + vals[3] + vals[4] > LONG
    return model + ('+fast' if fast else '') + ('+us' if us else '') + ('+long' if long else '')


def split_writes(vals, pv):
    """the price counts made to agree with the message's own: in, out and read are its counts, and its cache writes are
    split so the two kinds add up to its total (an inconsistent or missing split, or two copies of a message logged
    differently, would not)"""
    total = vals[3]
    w1 = min(max(pv[4], 0), total)
    return [vals[0], vals[1], vals[2], total - w1, w1, pv[5], pv[6]]


def day_start(t):
    d = datetime.fromtimestamp(t, timezone.utc)
    return int(datetime(d.year, d.month, d.day, tzinfo=timezone.utc).timestamp())


def texts(v):
    # the strings in a tool result's or an attachment's content
    if isinstance(v, str):
        yield v
    elif isinstance(v, list):
        for x in v:
            if isinstance(x, str):
                yield x
            elif isinstance(x, dict) and isinstance(x.get('text'), str):
                yield x['text']


def hook_name(o):
    # the lane a SessionStart hook's own output says the session claimed
    a = o.get('attachment') if o.get('type') == 'attachment' else None
    if not isinstance(a, dict) or a.get('hookEvent') != 'SessionStart':
        return None
    for t in list(texts(a.get('stdout'))) + list(texts(a.get('content'))):
        m = LANE.search(t)
        if m:
            return m.group(1)
    return None


def name_of(path, skip, want_sends=True):
    """the seat a log names, read only as far as the naming entry; (name, how) or (None, None)"""
    sends, sent = set(), {}
    with open(path, encoding='utf-8', errors='replace') as fh:
        for line in fh:
            try:
                if 'SessionStart' in line and 'Your lane' in line:
                    n = hook_name(json.loads(line))
                    if n:
                        return n, 'lane'
                if want_sends and 'chillacks_send' in line and '"tool_use"' in line:
                    o = json.loads(line)
                    for c in ((o.get('message') or {}).get('content') or []):
                        if isinstance(c, dict) and c.get('type') == 'tool_use' and str(c.get('name', '')).endswith('chillacks_send'):
                            sends.add(c.get('id'))
                if sends and 'sent as' in line and '"tool_result"' in line:
                    o = json.loads(line)
                    for c in ((o.get('message') or {}).get('content') or []):
                        if isinstance(c, dict) and c.get('type') == 'tool_result' and c.get('tool_use_id') in sends:
                            for t in texts(c.get('content')):
                                m = SENT.match(t.strip())
                                if m:
                                    n = m.group(1)
                                    if n in skip:
                                        return n, 'sent'
                                    sent[n] = sent.get(n, 0) + 1
            except Exception:
                continue
    if sent:
        return max(sorted(sent), key=lambda k: sent[k]), 'sent'
    return None, None


UUID = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
THREAD = re.compile(r'\bthread ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b')
STATE_FILE = re.compile(r'^(?:agy|codex)-([A-Za-z0-9][A-Za-z0-9_.-]{0,63})\.json$')
SEAT_LOG = re.compile(r'^(codex-[A-Za-z0-9_-]{1,58})-bridge\.log$')
AGY_STORE = re.compile(r'^antigravity-cli(?:-([A-Za-z0-9][A-Za-z0-9_.-]{0,63}))?$')  # agy's own folder, or a seat's, named for it
BRIDGE_LOG = re.compile(r'^bridge-([A-Za-z0-9][A-Za-z0-9_-]{0,58})\.log(?:\.[a-z]{1,8})?$')  # codex-bridge's, named for its seat


def bridge_names(stewards):
    """{session id: seat} from the chillacks bridges on this box, under <stewards>/<dir>/logs/: an agy bridge's state file
    (agy-<seat>.json, its conversation), a Codex bridge's (codex-<seat>.json, its thread), and a Codex bridge's log, of
    which only the words "thread <uuid>" are read"""
    found = {}
    if not stewards or not os.path.isdir(stewards):
        return found
    shared = os.path.join(stewards, 'logs')  # on the Linux boxes run-bridge.sh sends each bridge's log to <seat>-bridge.log here
    if os.path.isdir(shared):
        for f in sorted(os.listdir(shared)):
            m = SEAT_LOG.match(f)
            if not m:
                continue
            try:
                with open(os.path.join(shared, f), encoding='utf-8', errors='replace') as fh:
                    for line in fh:
                        if 'thread ' in line:
                            for t in THREAD.findall(line):
                                found.setdefault(t, m.group(1))
            except Exception:
                continue
    for d in sorted(os.listdir(stewards)):
        logs = os.path.join(stewards, d, 'logs')
        if not os.path.isdir(logs):
            continue
        for f in sorted(os.listdir(logs)):
            p = os.path.join(logs, f)
            try:
                m = STATE_FILE.match(f)
                if m and NAME.match(m.group(1)):
                    with open(p, encoding='utf-8') as fh:
                        s = json.load(fh)
                    sid = s.get('conversation') or s.get('thread') if isinstance(s, dict) else None
                    if isinstance(sid, str) and UUID.match(sid):
                        found[sid] = m.group(1)
                    continue
                m = BRIDGE_LOG.match(f)
                if m:
                    with open(p, encoding='utf-8', errors='replace') as fh:
                        for line in fh:
                            if 'thread ' in line:
                                for t in THREAD.findall(line):
                                    found.setdefault(t, m.group(1))
            except Exception:
                continue
    return found


def agy_stores(home):
    """[(brain folder, seat or None)] under agy's home: the shared antigravity-cli, and one antigravity-cli-<seat> for
    each seat that keeps a chat store of its own"""
    found = []
    if os.path.isdir(home):
        for f in sorted(os.listdir(home)):
            m = AGY_STORE.match(f)
            brain = os.path.join(home, f, 'brain')
            if m and os.path.isdir(brain):
                found.append((brain, m.group(1)))
    return found


def others(roots, since, now, names, skip, skipped, fam):
    """Codex and agy sessions on this box, as rows shaped like the Claude messages and turn marks. Of a Codex session it
    reads its id, the model each turn ran, the running token totals and each finished turn; of an agy conversation, each
    response's token counts and model and each input it was given. A session is named by the lanes' ids, then by the
    bridges (bridge_names), else it is codex-unnamed or agy-unnamed; an agy conversation in a seat's own store is named by
    that store first. A skipped seat wins over any other name. Nothing else in either log is kept."""
    codex_root, stores, stewards = roots
    by_bridge = bridge_names(stewards)
    rows, marks = [], {}

    def day(ts):
        if not isinstance(ts, str):
            return None
        at = datetime.fromisoformat(ts.replace('Z', '+00:00')).timestamp()
        return None if at < since or at > now else datetime.fromtimestamp(at, timezone.utc).strftime('%Y-%m-%d')

    def label(family, sid):
        n = names.get(sid) or by_bridge.get(sid) or family + '-unnamed'
        return n if NAME.match(n) else family + '-unnamed'

    if codex_root and os.path.isdir(codex_root):
        files = []
        for dirpath, _dirs, fs in os.walk(codex_root):
            for f in fs:
                if f.startswith('rollout-') and f.endswith('.jsonl'):
                    p = os.path.join(dirpath, f)
                    try:
                        if os.path.getmtime(p) >= since:
                            files.append((f, p))  # the name starts with the session's start time, so they sort in order
                    except OSError:
                        fam['codexUnreadable'] += 1
        best, done = {}, set()  # a session's largest totals so far; its finished turns
        for f, p in sorted(files):
            sid, lab, model = None, None, 'other-model'
            try:
                with open(p, encoding='utf-8', errors='replace') as fh:
                    fam['codex'] += 1
                    for line in fh:
                        if not ('"session_meta"' in line or '"turn_context"' in line or '"token_count"' in line or '"task_complete"' in line):
                            continue
                        try:
                            o = json.loads(line)
                            pl = o.get('payload') if isinstance(o.get('payload'), dict) else {}
                            t = o.get('type')
                            if t == 'session_meta':
                                if sid is None and isinstance(pl.get('id'), str) and UUID.match(pl['id']):
                                    sid, lab = pl['id'], label('codex', pl['id'])
                                    if lab in skip:
                                        skipped[lab] = skipped.get(lab, 0) + 1
                                        break
                                continue
                            if sid is None:
                                continue
                            if t == 'turn_context':
                                model = model_of(pl.get('model'))
                            elif pl.get('type') == 'token_count' and isinstance(pl.get('info'), dict):
                                tot = pl['info'].get('total_token_usage')
                                if not isinstance(tot, dict):
                                    continue
                                vec = [int(tot.get(k) or 0) for k in ('input_tokens', 'cached_input_tokens', 'output_tokens', 'cache_write_input_tokens')]
                                if any(v < 0 or v > 10 ** 12 for v in vec):
                                    raise ValueError
                                prev = best.get(sid, [0, 0, 0, 0])
                                delta = [max(0, a - b) for a, b in zip(vec, prev)]
                                best[sid] = [max(a, b) for a, b in zip(vec, prev)]  # a resumed copy repeats old totals: they add nothing
                                d = day(o.get('timestamp'))
                                if not d or not any(delta):
                                    continue
                                inp = max(0, delta[0] - delta[1] - delta[3])  # Codex's input count includes its cached part
                                vals = [inp, delta[2], delta[1], delta[3]]
                                rows.append([lab, d, sid, vals, model, False, False, [inp, delta[2], delta[1], delta[3], 0, 1, 0]])
                            elif pl.get('type') == 'task_complete':
                                tid, d = pl.get('turn_id'), day(o.get('timestamp'))
                                if isinstance(tid, str) and d and (sid, tid) not in done:
                                    done.add((sid, tid))
                                    marks['codex:%s:%s' % (sid, tid)] = ('turn', lab, d, 0)
                        except Exception:
                            fam['codexUnreadable'] += 1
            except OSError:
                fam['codexUnreadable'] += 1
    # a conversation can be in two stores: a seat's store may start as a copy of the shared one. Its copies are read as one
    # conversation, and an entry counts once however many copies hold it. The same step with another time or other counts
    # is a second call (agy numbers its steps again after a rewind), so it counts too
    convs = {}  # conversation id -> [its transcripts], and the seats whose own stores hold it
    owners = {}
    for brain, seat in stores or []:
        for conv in sorted(os.listdir(brain)) if os.path.isdir(brain) else []:
            p = os.path.join(brain, conv, '.system_generated', 'logs', 'transcript.jsonl')
            if not UUID.match(conv) or not os.path.isfile(p):
                continue
            try:
                mt = os.path.getmtime(p)
            except OSError:
                fam['agyUnreadable'] += 1
                continue
            convs.setdefault(conv, []).append((mt, p))
            if seat:
                owners.setdefault(conv, []).append((mt, seat))
    for conv in sorted(convs):
        files = [p for mt, p in sorted(convs[conv]) if mt >= since]
        if not files:
            continue
        seats = [s for _mt, s in sorted(owners.get(conv, []))]
        by_id = label('agy', conv)
        lab = next((s for s in seats + [by_id] if s in skip), seats[-1] if seats else by_id)  # the store written last
        if lab in skip:
            skipped[lab] = skipped.get(lab, 0) + 1
            continue
        fam['agy'] += 1
        seen = set()
        for p in files:
            try:
                with open(p, encoding='utf-8', errors='replace') as fh:
                    for line in fh:
                        if not ('"PLANNER_RESPONSE"' in line or '"USER_INPUT"' in line):
                            continue
                        try:
                            o = json.loads(line)
                            t, idx, ts = o.get('type'), o.get('step_index'), o.get('created_at')
                            if t not in ('PLANNER_RESPONSE', 'USER_INPUT') or not isinstance(idx, int):
                                continue
                            vals = [int(o.get(k) or 0) for k in ('input_tokens', 'output_tokens', 'cache_read_tokens')] + [0]
                            if (t, idx, ts, *vals) in seen:
                                continue
                            seen.add((t, idx, ts, *vals))
                            d = day(ts)
                            if not d:
                                continue
                            if t == 'USER_INPUT':
                                marks['agy:%s:%d:%s' % (conv, idx, ts)] = ('turn', lab, d, 0)
                                continue
                            if any(v < 0 or v > 10 ** 12 for v in vals):
                                raise ValueError
                            # agy's input count leaves out its cache reads, as Claude's does
                            rows.append([lab, d, conv, vals, model_of(o.get('model')), False, False, vals + [0, 1, 0]])
                        except Exception:
                            fam['agyUnreadable'] += 1
            except OSError:
                fam['agyUnreadable'] += 1
    return rows, marks


def reduce(root, days, now, skip, names, other_roots=None):
    since = day_start(now) - (days - 1) * DAY
    mains, subs = [], []
    out = {'files': 0, 'bytes': 0, 'repeated': 0, 'unreadable': 0, 'unreadableFiles': 0, 'orphans': 0, 'unplaced': 0}
    how = {'lanes': 0, 'entry': 0, 'sends': 0, 'unnamed': 0}
    for dirpath, _dirs, files in os.walk(root):
        for f in files:
            if not f.endswith('.jsonl'):
                continue
            p = os.path.join(dirpath, f)
            try:
                mt = os.path.getmtime(p)
            except OSError:
                out['unreadableFiles'] += 1
                continue
            if mt < since:
                continue  # nothing was written to it inside the window
            parts = os.path.relpath(p, root).split(os.sep)
            if len(parts) == 2:
                mains.append((mt, p, parts[1][:-6]))
            elif len(parts) >= 4 and 'subagents' in parts[2:]:
                subs.append((mt, p, parts[1], parts[0]))  # <project>/<session>/subagents/...: the session that started it
    entries = {}  # (message id, request id) -> [label, day, sid, counts, model, fast, us, price counts]
    loose = []  # messages with no id, the same shape
    marks = {}  # the harness's own entries by uuid: ('turn' or a compaction's model, label, day, size)
    skipped = {}
    label_of = {}

    def when(o):
        ts = o.get('timestamp')
        if not isinstance(ts, str):
            return None
        at = datetime.fromisoformat(ts.replace('Z', '+00:00')).timestamp()
        return None if at < since or at > now else datetime.fromtimestamp(at, timezone.utc).strftime('%Y-%m-%d')

    def count(path, label, sid, main):
        # the model of the last message before a compaction is the one compacted, and the compaction is taken to run as that
        # message ran (fast, US-only); each compaction gets its own price key, so a long-prompt price is chosen for it alone
        last_model, last_fast, last_us = 'other-model', False, False
        with open(path, encoding='utf-8', errors='replace') as fh:
            for line in fh:
                usage = '"usage"' in line
                if not usage and not (main and ('"turn_duration"' in line or '"compact_boundary"' in line)):
                    continue
                try:
                    o = json.loads(line)
                    t = o.get('type')
                    if t == 'system' and main and o.get('subtype') in ('turn_duration', 'compact_boundary'):
                        # written by the harness, never by a message: a message quoting these words is a user or assistant line
                        uid, d = o.get('uuid'), when(o)
                        if not isinstance(uid, str) or not d:
                            continue
                        if o['subtype'] == 'turn_duration':
                            marks.setdefault(uid, ('turn', label, d, 0))
                        else:
                            size = (o.get('compactMetadata') or {}).get('preTokens')
                            size = int(size) if isinstance(size, int) and 0 <= size <= 10 ** 9 else 0
                            marks.setdefault(uid, ('compact:' + price_key(last_model, last_fast, last_us, [size, 0, 0, 0, 0]), label, d, size))
                        continue
                    if t != 'assistant':
                        continue
                    msg = o.get('message')
                    u = msg.get('usage') if isinstance(msg, dict) else None
                    if not isinstance(u, dict):
                        continue
                    model = model_of(msg.get('model'))
                    if msg.get('model') == '<synthetic>':
                        continue  # written by the harness in place of a reply; no call was made
                    last_model, last_fast, last_us = model, u.get('speed') == 'fast', u.get('inference_geo') == 'us'
                    d = when(o)
                    if not d:
                        continue
                    vals = [int(u.get(k) or 0) for k in ('input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens')]
                    cc = u.get('cache_creation') if isinstance(u.get('cache_creation'), dict) else {}
                    w5, w1 = cc.get('ephemeral_5m_input_tokens'), cc.get('ephemeral_1h_input_tokens')
                    if w5 is None and w1 is None:
                        w5, w1 = vals[3], 0  # no split logged: the API's default, five minutes
                    web = (u.get('server_tool_use') or {}).get('web_search_requests') if isinstance(u.get('server_tool_use'), dict) else 0
                    pv = [vals[0], vals[1], vals[2], int(w5 or 0), int(w1 or 0), 1, int(web or 0)]
                    if any(v < 0 or v > 10 ** 12 for v in vals + pv):
                        raise ValueError
                    key = (msg.get('id'), o.get('requestId'))
                    row = [label, d, sid, vals, model, u.get('speed') == 'fast', u.get('inference_geo') == 'us', pv]
                except Exception:
                    out['unreadable'] += 1
                    continue
                if not key[0]:
                    loose.append(row)
                elif key in entries:
                    out['repeated'] += 1
                    e = entries[key]
                    e[3] = [max(a, b) for a, b in zip(e[3], vals)]
                    e[7] = [max(a, b) for a, b in zip(e[7], pv)]
                else:
                    entries[key] = row

    for mt, p, sid in sorted(mains):
        mapped = names.get(sid)
        if mapped in skip:
            skipped[mapped] = skipped.get(mapped, 0) + 1
            label_of[sid] = mapped
            continue  # named a skipped seat by the lanes' ids: never opened
        try:
            own, by = name_of(p, skip, want_sends=mapped is None)  # read only as far as the naming entry
            if own in skip:
                skipped[own] = skipped.get(own, 0) + 1
                label_of[sid] = own
                continue  # its own entry names a skipped seat: that wins over any lane's id
            named = mapped or own
            how['lanes' if mapped else {'lane': 'entry', 'sent': 'sends'}.get(by, 'unnamed')] += 1
            label_of[sid] = named or 'unnamed'
            out['files'] += 1
            out['bytes'] += os.path.getsize(p)
            count(p, named or 'unnamed', sid, True)
        except OSError:
            out['unreadableFiles'] += 1
    for mt, p, sid, proj in sorted(subs):
        # what was decided for the session that started it, skip included; for a session whose own log was not read
        # in the window, that log's own entry is read first, and a skip it names wins over any lane's id
        if sid not in label_of:
            mapped = names.get(sid)
            own = None
            if mapped not in skip:
                main = os.path.join(root, proj, sid + '.jsonl')
                try:
                    if os.path.isfile(main):
                        own, _ = name_of(main, skip, want_sends=False)
                except OSError:
                    own = None
            label_of[sid] = mapped if mapped in skip else own if own in skip else mapped or own  # None: not known
        parent = label_of[sid]
        if parent is None:
            out['orphans'] += 1
            continue  # the session that started it is not known, so it is not read
        if parent in skip:
            continue
        try:
            out['files'] += 1
            out['bytes'] += os.path.getsize(p)
            count(p, parent, sid, False)
        except OSError:
            out['unreadableFiles'] += 1
    fam = {'codex': 0, 'agy': 0, 'codexUnreadable': 0, 'agyUnreadable': 0}
    if other_roots:
        rows, more_marks = others(other_roots, since, now, names, skip, skipped, fam)
        loose.extend(rows)
        for k, v in more_marks.items():
            marks.setdefault(k, v)
    labels, sessions, priced, turns, compacts = {}, {}, {}, {}, {}

    def put(table, label, d, key, v):
        row = table.setdefault(label, {}).setdefault(d, {}).setdefault(key, [0] * len(v))
        for i, x in enumerate(v):
            row[i] += x

    for label, d, sid, vals, model, fast, us, pv in list(entries.values()) + loose:
        row = labels.setdefault(label, {}).setdefault(d, [0, 0, 0, 0, 0])
        for i, v in enumerate(vals):
            row[i] += v
        row[4] += 1
        pv = split_writes(vals, pv)
        put(priced, label, d, price_key(model, fast, us, pv), pv)
        sessions.setdefault(label, set()).add(sid)
    for kind, label, d, size in marks.values():
        if label not in labels:
            out['unplaced'] += 1  # a seat with no message of its own in the window: counted here, named on the page
            continue
        if kind == 'turn':
            turns.setdefault(label, {})[d] = turns.get(label, {}).get(d, 0) + 1
        else:
            put(compacts, label, d, kind.split(':', 1)[1], [1, size])

    def fold(table, most, size_of):
        # the board takes up to `most` keys per seat and day: past that the smallest are counted together as
        # other-model, which the board names and never prices
        for days in table.values():
            for keyed in days.values():
                if len(keyed) > most:
                    order = sorted((k for k in keyed if k != 'other-model'), key=lambda k: (-size_of(keyed[k]), k))
                    rest = [keyed.pop(k) for k in order[most - 1:]] + ([keyed.pop('other-model')] if 'other-model' in keyed else [])
                    keyed['other-model'] = [sum(col) for col in zip(*rest)]

    if len(labels) > 150:
        # the board takes up to 150 names from a box: the smallest by output are counted together
        order = sorted(labels, key=lambda k: -sum(v[1] for v in labels[k].values()))
        more, more_turns = {}, {}
        for k in order[149:]:
            for d, v in labels.pop(k).items():
                row = more.setdefault(d, [0, 0, 0, 0, 0])
                for i, x in enumerate(v):
                    row[i] += x
            for table in (priced, compacts):
                for d, keyed in table.pop(k, {}).items():
                    for key, v in keyed.items():
                        put(table, 'more-names', d, key, v)
            for d, n in turns.pop(k, {}).items():
                more_turns[d] = more_turns.get(d, 0) + n
            sessions.setdefault('more-names', set()).update(sessions.pop(k, set()))
        labels['more-names'] = more
        if more_turns:
            turns['more-names'] = more_turns
    fold(priced, 8, lambda v: v[1] + v[2])
    fold(compacts, 4, lambda v: v[1])
    return {'since': since * 1000, 'labels': labels, 'priced': priced, 'turns': turns, 'compacts': compacts,
            'sessions': {k: len(v) for k, v in sessions.items()}, 'skipped': skipped, 'named': how, 'families': fam, **out}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--box', required=True)
    ap.add_argument('--root', default=None, help='the Claude Code logs; default ~/.claude/projects')
    # Codex and agy are read from their own homes only when --root is left at its default, so a test that points --root
    # at a folder of its own never reads the machine's real logs; each takes "none" to leave that family out
    ap.add_argument('--codex-root', default=None, help='Codex session logs; default ~/.codex/sessions')
    ap.add_argument('--agy-home', default=None, help='where agy keeps its stores, antigravity-cli and antigravity-cli-<seat>; default ~/.gemini')
    ap.add_argument('--agy-root', default=None, help='one folder of agy conversations, read in place of every store')
    ap.add_argument('--stewards', default=None, help='where the chillacks bridges keep their state; default ~/.stewards')
    ap.add_argument('--days', type=int, default=15, help='today and the whole days before it')
    ap.add_argument('--skip', default='church', help='seats whose logs are not read, comma separated; none for nobody')
    ap.add_argument('--names', default='', help='base64 of a JSON object {session id: seat}, from the lanes')
    ap.add_argument('--now', type=float, default=None, help='for tests: the time to count to, in seconds')
    a = ap.parse_args()
    if not NAME.match(a.box):
        sys.exit(2)
    skip = set() if a.skip == 'none' else {s for s in a.skip.split(',') if s}
    if not skip and a.skip != 'none':
        sys.exit(2)  # an empty skip list is a mistake, not a choice: say none to read every seat
    raw = a.names or globals().get('__NAMES__', '')
    names = json.loads(base64.b64decode(raw).decode('utf-8')) if raw else {}
    names = {str(k): v for k, v in names.items() if isinstance(v, str) and NAME.match(v)}
    now = a.now if a.now is not None else time.time()
    t0 = time.time()
    home = os.path.expanduser('~')
    real = a.root is None
    root = os.path.join(home, '.claude', 'projects') if real else a.root

    def pick(given, default):
        if given == 'none':
            return None
        return given if given is not None else (default if real else None)

    agy_home = pick(a.agy_home, os.path.join(home, '.gemini'))
    stores = [] if 'none' in (a.agy_root, a.agy_home) else [(a.agy_root, None)] if a.agy_root else agy_stores(agy_home) if agy_home else []
    other = (pick(a.codex_root, os.path.join(home, '.codex', 'sessions')),
             stores,
             pick(a.stewards, os.path.join(home, '.stewards')))
    other = other if (other[0] or other[1]) else None
    if not os.path.isdir(root) and not other:
        r = {'since': (day_start(now) - (a.days - 1) * DAY) * 1000, 'labels': {}, 'priced': {}, 'turns': {}, 'compacts': {}, 'sessions': {}, 'skipped': {}, 'files': 0, 'bytes': 0,
             'repeated': 0, 'unreadable': 0, 'unreadableFiles': 0, 'orphans': 0, 'named': {'lanes': 0, 'entry': 0, 'sends': 0, 'unnamed': 0}, 'noLogs': True}
    else:
        r = reduce(root, a.days, now, skip, names, other)
    r.update({'v': 2, 'box': a.box, 'at': int(now * 1000), 'seconds': round(time.time() - t0, 1)})
    sys.stdout.write(json.dumps(r, separators=(',', ':')) + '\n')


if __name__ == '__main__':
    try:
        main()
    except SystemExit:
        raise
    except BaseException:
        sys.exit(1)  # nothing is printed: an error message could carry a path or a piece of a log
