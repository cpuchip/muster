/* rp_serve.mjs: a throwaway board on 127.0.0.1:18153 with a database on disk, for the real-path check of
 * deliverables. argv: the muster repo, a work dir. Writes ann-token and lead-token into the work dir (600),
 * opens one ticket claimed by ann, and prints the ticket id and a one-time sign-in link. */
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [repo, work] = process.argv.slice(2);
mkdirSync(work, { recursive: true });
const { makeServer } = await import(pathToFileURL(join(repo, 'src/server.mjs')).href);
const s = makeServer({ db: join(work, 'board.db'), publicUrl: 'http://127.0.0.1:18153', backupDir: join(work, 'bk'), backupHourUtc: 0, maxFileMb: 512, maxFilesGb: 2, tickSeconds: 3600 });
await s.listen(18153, '127.0.0.1');
const app = s.app;
const H = { name: 'michael', role: 'human' };
for (const [n, r] of [['lead', 'foreman'], ['ann', 'seat']]) writeFileSync(join(work, n + '-token'), app.store.tokens.mint(n, r) + '\n', { mode: 0o600 });
app.api(H, 'POST', '/api/projects', { name: 'Films', lead: null });
const lead = { name: 'lead', role: 'foreman' };
const t = app.api(lead, 'POST', '/api/tickets', { title: 'The second film, final cut', project: 'Films', worker: 'ann', check: { kind: 'human' } }).body.ticket;
app.api({ name: 'ann', role: 'seat' }, 'POST', `/api/tickets/${t.id}/claim`, {});
console.log('ticket ' + t.id);
console.log('http://127.0.0.1:18153/signin?code=' + app.store.human.signinCode('michael'));
