// A loopback port nothing listens on, for a test to hand to another process (a job's server, a forward, a bridge).
//
// Never `listen(0)` then `close()`: that port comes from the kernel's ephemeral pool, which every concurrent
// `listen(0)` and outbound connection of the parallel suites draws from, so between the close and the other process's
// bind it is often given to someone else (a job's `python3 -m http.server` then fails to bind while a readiness probe
// connects to the stranger). Ports here come from below every kernel's ephemeral range (Linux 32768–60999,
// macOS/BSD/Windows 49152–65535), which nothing allocates on its own; a random start spreads the processes of one run
// apart, and the ports this process gave out are not given again.

import { randomInt } from "node:crypto";
import { connect, createServer } from "node:net";

const LOW = 18_000;
const HIGH = 30_000;
const given = new Set<number>();

/// Whether something already answers on `host:port`.
function answered(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("error", () => resolve(false));
  });
}

/// Whether `host:port` can be bound here now (released at once).
function bindable(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true)));
  });
}

export async function freePort(host = "127.0.0.1"): Promise<number> {
  const span = HIGH - LOW;
  const start = randomInt(span);
  for (let i = 0; i < span; i++) {
    const port = LOW + ((start + i) % span);
    if (given.has(port)) continue;
    // (connect first: on macOS a wildcard listener does not stop a bind on the loopback address)
    if (!(await answered(port, host)) && (await bindable(port, host))) {
      given.add(port);
      return port;
    }
  }
  // Every port of the range taken: the kernel's choice, as before.
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise((resolve) => server.close(resolve));
  given.add(port);
  return port;
}
