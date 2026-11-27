#!/usr/bin/env python3
"""usage-reduce.py: tokens per seat per day from one box's Claude Code session logs, as numbers only.

Runs on the box whose logs it reads, standard library only, so it can be piped over ssh and installed nowhere:

    python3 -I - --box boxb --skip church < scripts/usage-reduce.py

The collector sends the session ids the lanes record as a first line, __NAMES__ = '<base64 JSON {id: seat}>', ahead
of this script on standard input (a command line is too short for them); --names does the same for a test.

Of each assistant message it keeps only the token counts (input, output, cache read, cache write) and the time.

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
It prints one JSON object of names, dates and numbers, and on any failure exits 1 and prints nothing.
"""
import argparse, base64, json, os, re, sys, time
from datetime import datetime, timezone

DAY = 86400
LANE = re.compile(r'Your lane: \.mind/sessions/([A-Za-z0-9_.-]{1,64})\.md')
SENT = re.compile(r'sent as ([A-Za-z0-9][A-Za-z0-9_.-]{0,63}) ->')
NAME = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$')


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


def reduce(root, days, now, skip, names):
    since = day_start(now) - (days - 1) * DAY
    mains, subs = [], []
    out = {'files': 0, 'bytes': 0, 'repeated': 0, 'unreadable': 0, 'unreadableFiles': 0, 'orphans': 0}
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
    entries = {}  # (message id, request id) -> [label, day, sid, counts]
    loose = []  # messages with no id: [label, day, sid, counts]
    skipped = {}
    label_of = {}

    def count(path, label, sid):
        with open(path, encoding='utf-8', errors='replace') as fh:
            for line in fh:
                if '"usage"' not in line:
                    continue
                try:
                    o = json.loads(line)
                    if o.get('type') != 'assistant':
                        continue
                    msg = o.get('message')
                    u = msg.get('usage') if isinstance(msg, dict) else None
                    ts = o.get('timestamp')
                    if not isinstance(u, dict) or not isinstance(ts, str):
                        continue
                    at = datetime.fromisoformat(ts.replace('Z', '+00:00')).timestamp()
                    if at < since or at > now:
                        continue
                    vals = [int(u.get(k) or 0) for k in ('input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens')]
                    if any(v < 0 or v > 10 ** 12 for v in vals):
                        raise ValueError
                    d = datetime.fromtimestamp(at, timezone.utc).strftime('%Y-%m-%d')
                    key = (msg.get('id'), o.get('requestId'))
                except Exception:
                    out['unreadable'] += 1
                    continue
                if not key[0]:
                    loose.append([label, d, sid, vals])
                elif key in entries:
                    out['repeated'] += 1
                    e = entries[key]
                    e[3] = [max(a, b) for a, b in zip(e[3], vals)]
                else:
                    entries[key] = [label, d, sid, vals]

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
            count(p, named or 'unnamed', sid)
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
            count(p, parent, sid)
        except OSError:
            out['unreadableFiles'] += 1
    labels, sessions = {}, {}
    for label, d, sid, vals in list(entries.values()) + loose:
        row = labels.setdefault(label, {}).setdefault(d, [0, 0, 0, 0, 0])
        for i, v in enumerate(vals):
            row[i] += v
        row[4] += 1
        sessions.setdefault(label, set()).add(sid)
    if len(labels) > 150:
        # the board takes up to 150 names from a box: the smallest by output are counted together
        order = sorted(labels, key=lambda k: -sum(v[1] for v in labels[k].values()))
        more = {}
        for k in order[149:]:
            for d, v in labels.pop(k).items():
                row = more.setdefault(d, [0, 0, 0, 0, 0])
                for i, x in enumerate(v):
                    row[i] += x
            sessions.setdefault('more-names', set()).update(sessions.pop(k, set()))
        labels['more-names'] = more
    return {'since': since * 1000, 'labels': labels, 'sessions': {k: len(v) for k, v in sessions.items()}, 'skipped': skipped, 'named': how, **out}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--box', required=True)
    ap.add_argument('--root', default=os.path.join(os.path.expanduser('~'), '.claude', 'projects'))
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
    if not os.path.isdir(a.root):
        r = {'since': (day_start(now) - (a.days - 1) * DAY) * 1000, 'labels': {}, 'sessions': {}, 'skipped': {}, 'files': 0, 'bytes': 0,
             'repeated': 0, 'unreadable': 0, 'unreadableFiles': 0, 'orphans': 0, 'named': {'lanes': 0, 'entry': 0, 'sends': 0, 'unnamed': 0}, 'noLogs': True}
    else:
        r = reduce(a.root, a.days, now, skip, names)
    r.update({'v': 1, 'box': a.box, 'at': int(now * 1000), 'seconds': round(time.time() - t0, 1)})
    sys.stdout.write(json.dumps(r, separators=(',', ':')) + '\n')


if __name__ == '__main__':
    try:
        main()
    except SystemExit:
        raise
    except BaseException:
        sys.exit(1)  # nothing is printed: an error message could carry a path or a piece of a log
