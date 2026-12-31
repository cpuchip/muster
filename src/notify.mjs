/* notify.mjs: the two ways muster reaches out. Both are optional; with neither configured, wakes wait in each
 * seat's inbox and the human looks at the board.
 *
 *   ntfy      pages the human's phone (any ntfy server; the token is read from a file, never stored or logged)
 *   chillacks wakes a seat with a direct message from the board's own hub identity
 */
import { readFileSync } from 'node:fs';

const TIMEOUT_MS = 10 * 1000; // a hub or a phone service that hangs must not hang the board

function secretFrom(file) {
  if (!file) return '';
  try { return readFileSync(file, 'utf8').trim(); } catch { return ''; }
}

/* ntfy headers must be latin-1; anything else is dropped rather than sent mangled. */
const header = (s) => String(s).replace(/[^\x20-\x7e]/g, '?').slice(0, 200);

export function makeNtfy(cfg, { fetch: f = fetch } = {}) {
  if (!cfg || !cfg.url || !cfg.topic) return null;
  return async function page({ title, message, priority = 3, tags = '', click = '' }) {
    const token = cfg.token || secretFrom(cfg.tokenFile);
    const headers = { Title: header(title), Priority: String(priority) };
    if (tags) headers.Tags = header(tags);
    if (click) headers.Click = header(click);
    if (token) headers.Authorization = 'Bearer ' + token;
    const res = await f(cfg.url.replace(/\/+$/, '') + '/' + encodeURIComponent(cfg.topic), { method: 'POST', headers, body: message, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error('ntfy ' + res.status);
    return true;
  };
}

export function makeChillacks(cfg, { fetch: f = fetch } = {}) {
  if (!cfg || !cfg.url || !cfg.from) return null;
  const baseUrl = cfg.url.replace(/\/+$/, '');
  const getToken = () => cfg.token || secretFrom(cfg.tokenFile);
  async function dm(to, text) {
    const token = getToken();
    if (!token) throw Object.assign(new Error('chillacks: no token'), { code: 'no_token' });
    const res = await f(baseUrl + '/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-chillacks-token': token },
      body: JSON.stringify({ from: cfg.from, to, channel: null, text }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw Object.assign(new Error('chillacks ' + res.status), { status: res.status });
    // how many seats the room handed it to: 0 when the seat is away (the room keeps it on record but does not send it
    // later), null when the room does not say
    try {
      const n = JSON.parse(await res.text()).delivered_to;
      return Number.isInteger(n) ? n : null;
    } catch { return null; }
  }
  dm.probe = async () => {
    const token = getToken();
    if (!token) throw Object.assign(new Error('chillacks: no token'), { code: 'no_token' });
    const res = await f(baseUrl + '/roster', {
      method: 'GET',
      headers: { 'x-chillacks-token': token },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw Object.assign(new Error('chillacks ' + res.status), { status: res.status });
    return true;
  };
  return dm;
}
