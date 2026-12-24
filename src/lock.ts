// Something only one process can have at a time: the recorder's place, or the name of a copy.
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { userInfo } from 'node:os';

/** Takes `what` for this process and answers how to let go of it; null when it is taken, by this
 *  process or another. It is the name of a socket that has no file (Linux only): the kernel gives
 *  a name to one process, and frees it when that ends, however it ends. */
export function hold(what: string): Promise<(() => void) | null> {
  const name = `\0rewind-${userInfo().uid}-${createHash('sha256').update(what).digest('hex')}`;
  return new Promise((ok, no) => {
    const server = createServer((s) => s.destroy());
    server.once('error', (e: NodeJS.ErrnoException) => { if (e.code === 'EADDRINUSE') ok(null); else no(e); });
    server.listen(name, () => ok(() => { server.close(); }));
    server.unref(); // does not keep rewind running
  });
}
