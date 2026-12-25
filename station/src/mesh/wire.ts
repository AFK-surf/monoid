// A request taken off a mesh protocol's stream: a JSON head line, then its body until the stream finishes. The framing
// it is read by is station/test/support/mesh/wire.ts, given on here. Who may open a stream and what a request is
// answered are not here (door.ts is given them; the station's own are mesh/serve.ts's): scripts/mesh-base.ts keeps this
// file from importing them.
import { wall } from "../ops/fibers.ts";
import { Reader } from "../../test/support/mesh/wire.ts";
import type { Stream } from "../../test/support/mesh/endpoint.ts";

export * from "../../test/support/mesh/wire.ts";

/// One request as its stream was taken: its head line, the reader that read it (what came with the line still in its
/// `carry`), the stream, and when the stream was accepted (the machine's time, and the process's own clock at it).
export type Asked = { head: any; reader: Reader; stream: Stream; accepted: { wall: number; at: bigint } };

/// One request stream's head read, and `answer` called with it in that same turn (what answers it starts then, and
/// sees to its own failing: nothing here waits for it). A stream that ends with nothing asked is finished.
export async function request(raw: Stream, answer: (asked: Asked) => void) {
  const accepted = { wall: wall.now(), at: process.hrtime.bigint() };
  const reader = new Reader(raw);
  const head = await reader.line();
  if (head === null) {
    await raw.finish().catch(() => {});
    return;
  }
  answer({ head, reader, stream: raw, accepted });
}
