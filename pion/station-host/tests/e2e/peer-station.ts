// A station of a workspace that a test plays on loopback iroh, for the Pion station to ask and to be asked by. It speaks
// the stations' own wire and nothing else of a station (no lock, rig grant, share or cloud): each request on a stream of
// its own, one JSON line `{workspace, request}` there and one `{result}` or `{error}` back. Requests with bytes after
// their line are not for it (peer-pool-live.test.ts takes one off its stream itself).
import { randomBytes } from "node:crypto";
import type { Connection, Stream } from "../../../../station/test/support/mesh/endpoint.ts";
import { loadMesh } from "../../../../station/test/support/mesh/native.ts";
import { Reader, writeLine } from "../../../../station/test/support/mesh/wire.ts";

/// The transport from before bytes: offered beside `/2`, as a station does, and not spoken here.
export const PEER_ALPN = Buffer.from("stillfail/station/1");
export const PEER_BYTES_ALPN = Buffer.from("stillfail/station/2");
/// What a station that stops closes its connections with.
export const STOPPING = "station stopping";

/// How long a line may be, how long an answer may take, and what a stream no longer wanted is reset with: a station's.
const MAX_LINE = 1024 * 1024;
const ANSWER_MS = 30_000;
const STOPPED = 1;

export type PlayedPeer = { id: string; name: string; ips: string[] };
export type PlayedStation = {
  id: string;
  name: string;
  ips: string[];
  /// The other stations of its workspace, as the test says them: it answers these alone, and finds them by their `ips`.
  peers: PlayedPeer[];
  /// The connections made to it, in the order they came.
  conns: Connection[];
  /// Asks `station` as this one: its result, or its error thrown. One connection a station, dialed again once closed.
  ask(station: string, request: Record<string, unknown>): Promise<any>;
  /// Ends every connection, both ways, with `reason`, then the endpoint.
  close(reason?: string): Promise<void>;
};

export async function playStation(o: {
  name: string;
  workspace: string;
  /// What it answers a request that came on `conn`. Thrown: a refusal in its words. Never settled: never answered.
  answer: (request: any, conn: Connection) => unknown;
  /// What it says of itself besides the least a station says, or how it answers being asked.
  describe?: Record<string, unknown> | ((conn: Connection) => unknown);
}): Promise<PlayedStation> {
  const ep = await loadMesh().bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [PEER_BYTES_ALPN, PEER_ALPN], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const id = ep.id();
  const peers: PlayedPeer[] = [];
  const conns: Connection[] = [];
  const describe = async (conn: Connection) =>
    typeof o.describe === "function" ? o.describe(conn) : { protocol: 1, version: "0.1.99", tasks: false, peerPool: true, ...o.describe };

  const answered = async (stream: Stream, conn: Connection) => {
    let open = true;
    // The caller gave up: its stream is let go of, though its answer never comes.
    stream.stopped().then((code) => { if (open && typeof code === "number") void stream.reset(STOPPED).catch(() => {}); }, () => {});
    let said: { result: unknown } | { error: string };
    try {
      const head = await new Reader(stream, MAX_LINE).line();
      if (head?.workspace !== o.workspace) throw new Error("station is outside this workspace");
      const from = conn.remoteId();
      if (from === id || !peers.some((p) => p.id === from)) throw new Error("peer is not another station in this workspace");
      said = { result: await (head.request?.method === "describe" ? describe(conn) : o.answer(head.request, conn)) };
    } catch (error) {
      said = { error: (error as Error).message };
    }
    open = false;
    await writeLine(stream, said);
    await stream.finish();
  };
  const serve = async (conn: Connection) => {
    if (!conn.alpn().equals(PEER_BYTES_ALPN)) return conn.close(0, "only stillfail/station/2 is spoken here");
    for (let stream = await conn.acceptBi(); stream !== null; stream = await conn.acceptBi()) void answered(stream, conn).catch(() => {});
  };
  void (async () => {
    for (let conn = await ep.accept(); conn !== null; conn = await ep.accept()) {
      conns.push(conn);
      void serve(conn).catch(() => {});
    }
  })().catch(() => {});

  const dialed = new Map<string, Promise<Connection>>();
  /// The connections it made that still stand, held apart from their dials: `close` ends them in one step with what they
  /// are to say, before the endpoint goes. After a wait of any kind the endpoint may end them first, with no reason.
  const out = new Set<Connection>();
  let closedReason: string | null = null;
  const connected = async (station: string): Promise<Connection> => {
    const had = dialed.get(station);
    if (had !== undefined) {
      const conn = await had;
      if (!conn.isClosed()) return conn;
      if (dialed.get(station) !== had) return connected(station);
    }
    // Given up by a deadline of its own: the asks that share it each have theirs.
    const givenUp = new Promise<void>((r) => AbortSignal.timeout(ANSWER_MS).addEventListener("abort", () => r(), { once: true }));
    const dial = ep.connect({ id: station, ips: peers.find((p) => p.id === station)?.ips ?? [] }, PEER_BYTES_ALPN, [], givenUp);
    dialed.set(station, dial);
    dial.then((conn) => {
      if (closedReason !== null) return conn.close(0, closedReason);
      out.add(conn);
      const gone = () => { out.delete(conn); };
      void conn.closed().then(gone, gone);
    }, () => { if (dialed.get(station) === dial) dialed.delete(station); });
    return dial;
  };
  const ask = async (station: string, request: Record<string, unknown>): Promise<any> => {
    let stream: Stream | null = null;
    let done = false;
    const asked = async () => {
      const conn = await connected(station);
      if (done) return;
      const opened = await conn.openBi();
      // Opened after the deadline: nobody waits for it.
      if (done) return void opened.reset(STOPPED).catch(() => {});
      stream = opened;
      await writeLine(opened, { workspace: o.workspace, request: { workspace: o.workspace, ...request } });
      await opened.finish();
      const said = await new Reader(opened, MAX_LINE).line();
      if (said === null) throw new Error("the other station closed the stream without an answer");
      if (said.error !== undefined) throw new Error(said.error);
      if (said.bytes) throw new Error("an answer with bytes is not for a played station");
      return said.result;
    };
    const deadline = AbortSignal.timeout(ANSWER_MS);
    let onAbort = () => {};
    const late = new Promise<never>((_, reject) => {
      onAbort = () => {
        void stream?.reset(STOPPED).catch(() => {});
        reject(new Error(`no answer to ${String(request.method)} in ${ANSWER_MS / 1000} s`));
      };
    });
    deadline.addEventListener("abort", onAbort, { once: true });
    try {
      return await Promise.race([asked(), late]);
    } finally {
      done = true;
      deadline.removeEventListener("abort", onAbort);
    }
  };
  const close = async (reason = "") => {
    closedReason = reason;
    for (const conn of [...conns, ...out]) conn.close(0, reason);
    await ep.close();
  };
  return { id, name: o.name, ips: ep.sockets().filter((x) => x.startsWith("127.0.0.1:")), peers, conns, ask, close };
}
