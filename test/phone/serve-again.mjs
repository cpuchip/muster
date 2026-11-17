/* rp_serve_again.mjs: serve a throwaway board that rp_serve.mjs already made, with the code of another tree.
 * It creates nothing: same database, same sessions, same tokens. For checking what an open page does when the
 * board's code changes under it. argv: the muster repo to run, the existing work dir. */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [repo, work] = process.argv.slice(2);
const { makeServer } = await import(pathToFileURL(join(repo, 'src/server.mjs')).href);
const s = makeServer({ db: join(work, 'board.db'), publicUrl: 'http://127.0.0.1:18153', backupDir: join(work, 'bk'), backupHourUtc: 0, maxFileMb: 512, maxFilesGb: 2, tickSeconds: 3600 });
await s.listen(18153, '127.0.0.1');
console.log('serving ' + work + ' with the code in ' + repo);
