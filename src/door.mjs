/* door.mjs: the HTTPS door (optional).
 *
 * TLS ends in a small service in front of the board, which passes the bytes on unchanged to a socket file that only
 * it can open. What arrives on that socket came through the door; nothing a client writes in a header says so, and
 * nothing a client writes can deny it. The plain http door stays as it is, so it is the way back.
 */
import { X509Certificate } from 'node:crypto';
import { chmodSync, lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { isAbsolute } from 'node:path';

const DAY = 24 * 60 * 60 * 1000;
const KEYS = new Set(['origin', 'socket', 'certFile', 'warnDays', 'httpOrigin']);

const originOf = (v, scheme, what) => {
  let u = null;
  try { u = new URL(v); } catch { /* said below */ }
  if (typeof v !== 'string' || !u || u.protocol !== scheme || u.origin !== v.replace(/\/$/, '')) throw new Error(`httpsDoor.${what}: an address like ${scheme}//board.example, with nothing after it`);
  return u.origin;
};

/* null when there is no door; a setting it cannot use stops the board at start */
export function parseHttpsDoor(cfg = {}) {
  const near = Object.keys(cfg || {}).find((k) => k !== 'httpsDoor' && /^https?[_-]?door$/i.test(k));
  if (near) throw new Error(`httpsDoor: config has "${near}", which the board would ignore; the setting is spelled httpsDoor`);
  const raw = cfg && cfg.httpsDoor;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('httpsDoor: must be an object');
  for (const k of Object.keys(raw)) if (!KEYS.has(k)) throw new Error(`httpsDoor: unknown setting "${k}" (allowed: ${[...KEYS].join(', ')})`);
  const origin = originOf(raw.origin, 'https:', 'origin');
  for (const k of ['socket', 'certFile']) if (raw[k] !== undefined && (typeof raw[k] !== 'string' || !isAbsolute(raw[k]))) throw new Error(`httpsDoor.${k}: a full path`);
  if (!raw.socket) throw new Error('httpsDoor.socket: the full path of the socket the TLS service connects to');
  const warnDays = raw.warnDays === undefined ? 14 : raw.warnDays;
  if (!Number.isFinite(warnDays) || warnDays < 1 || warnDays > 60) throw new Error('httpsDoor.warnDays: a number from 1 to 60');
  // once links point at https, the http door still has to know its own address, or it would refuse every tap made on it
  let httpOrigin = raw.httpOrigin === undefined ? null : originOf(raw.httpOrigin, 'http:', 'httpOrigin');
  if (!httpOrigin && /^http:/i.test(String(cfg.publicUrl || ''))) { try { httpOrigin = new URL(cfg.publicUrl).origin; } catch { /* none */ } }
  if (!httpOrigin && /^https:/i.test(String(cfg.publicUrl || ''))) throw new Error('httpsDoor.httpOrigin: publicUrl is https, so name the http address too; without it the way back would refuse him');
  return { origin, host: new URL(origin).host, socket: raw.socket, certFile: raw.certFile || null, warnDays, httpOrigin };
}

/* how long the certificate has left, from its public half; read again at most once a minute */
export function makeCertView(door, { read = (f) => readFileSync(f) } = {}) {
  let last = null;
  return (at) => {
    if (!door || !door.certFile) return null;
    if (last && at >= last.at && at - last.at < 60_000) return last.view;
    let view;
    try {
      const c = new X509Certificate(read(door.certFile));
      const until = Date.parse(c.validTo);
      const days = Math.floor((until - at) / DAY);
      const problem = !c.checkHost(new URL(door.origin).hostname) ? 'the HTTPS certificate is for another name'
        : until <= at ? 'the HTTPS certificate has ended'
          : days <= door.warnDays ? `the HTTPS certificate ends in ${days} day${days === 1 ? '' : 's'}, and no renewal has come` : null;
      view = { until, days, problem };
    } catch { view = { until: null, days: null, problem: 'the HTTPS certificate cannot be read' }; }
    last = { at, view };
    return view;
  };
}

/* listen on the door's socket: a socket file left by a stopped board is cleared, anything else there is not touched */
export function openDoor(server, path) {
  let there = null;
  try { there = lstatSync(path); } catch (err) { if (err.code !== 'ENOENT') return Promise.reject(err); }
  if (there) {
    if (!there.isSocket()) return Promise.reject(new Error(`${path} is there and is not a socket`));
    try { unlinkSync(path); } catch (err) { return Promise.reject(err); }
  }
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ path }, () => {
      server.off('error', reject);
      try { chmodSync(path, 0o660); resolve(path); } catch (err) { server.close(); reject(err); }
    });
  });
}
