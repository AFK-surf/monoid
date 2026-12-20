// Pick a TCP or UDP port for a test to hand to another process. If we close a listener on port 0,
// the kernel can give its port to another suite before the child binds. Use ports below the default
// ephemeral ranges (Linux 32768–60999, macOS/BSD/Windows 49152–65535). Start at a random offset
// to spread parallel processes out. Remember each port separately for TCP and UDP in this process.

import { randomInt } from "node:crypto";
import { createSocket } from "node:dgram";
import { connect, createServer } from "node:net";

const LOW = 18_000;
const HIGH = 30_000;
const given = new Set<number>();
const givenUdp = new Set<number>();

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

function probeUdp(port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = createSocket("udp4");
    socket.once("error", (error) => socket.close(() => reject(error)));
    socket.bind({ port, address: host, exclusive: true }, () => {
      const bound = socket.address().port;
      socket.close(() => resolve(bound));
    });
  });
}

async function bindableUdp(port: number, host: string): Promise<boolean> {
  try {
    await probeUdp(port, host);
    return true;
  } catch {
    return false;
  }
}

export async function freeUdpPort(host = "127.0.0.1"): Promise<number> {
  const span = HIGH - LOW;
  const start = randomInt(span);
  for (let i = 0; i < span; i++) {
    const port = LOW + ((start + i) % span);
    if (givenUdp.has(port)) continue;
    // A wildcard listener can receive loopback traffic even if a loopback bind succeeds.
    if (host === "127.0.0.1" && !(await bindableUdp(port, "0.0.0.0"))) continue;
    if (!(await bindableUdp(port, host)) || givenUdp.has(port)) continue;
    givenUdp.add(port);
    return port;
  }
  const port = await probeUdp(0, host);
  givenUdp.add(port);
  return port;
}
