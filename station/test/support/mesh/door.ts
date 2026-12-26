// The door of a server a test runs of a mesh protocol whose connections are let in by their first line, as the station
// is: the first bidirectional stream is the control stream, one JSON line each way at a time (the hello and its answer,
// then any later line and its answer), and every other stream is one request, a JSON head line and then its body. Who
// is let in, what the lines say and what a request is answered are given to it (`Admit`).
import type { Connection, Stream } from "./endpoint.ts";
import { Reader, writeLine } from "./wire.ts";

/// One request as its stream was taken: its head line, the reader that read it (its body still to be read), the stream.
export type Asked = { head: any; reader: Reader; stream: Stream };

/// A connection let in: the line its hello is answered, what a later line is, and what answers a request.
export type In = { line: unknown; renew(line: any): unknown; answer(asked: Asked): Promise<void> };

/// Who is let in, asked of the control stream's first line; one refused is told the line and served nothing, its
/// connection closed with the code and reason.
export type Admit = (hello: any, conn: Connection) => In | { refused: { line: unknown; code: number; reason: string } };

/// Serves one connection until it ends. A refused one is closed as soon as the other end has all of the line that says
/// why (what a stream was given stays there to be read after its connection is closed), or by the other end before.
export async function door(conn: Connection, admit: Admit): Promise<void> {
  const first = await conn.acceptBi();
  if (!first) return;
  const control = new Reader(first);
  const hello = await control.line();
  if (hello === null) return conn.close(0, "no hello");
  const said = admit(hello, conn);
  if ("refused" in said) {
    const { line, code, reason } = said.refused;
    const told = writeLine(first, line).then(() => first.finish()).then(() => first.stopped());
    await Promise.race([told.catch(() => {}), conn.closed().catch(() => {})]);
    return conn.close(code, reason);
  }
  await writeLine(first, said.line);
  const renewals = async () => {
    for (let line = await control.line(); line !== null; line = await control.line()) await writeLine(first, said.renew(line));
    await first.finish();
  };
  // (A stream that fails goes with its connection, or is given up by the other end: either way only it is over.)
  void renewals().catch(() => {});
  for (let stream = await conn.acceptBi(); stream; stream = await conn.acceptBi()) void request(stream, said).catch(() => {});
}

async function request(stream: Stream, said: In): Promise<void> {
  try {
    const reader = new Reader(stream);
    const head = await reader.line();
    if (head === null) await stream.finish();
    else await said.answer({ head, reader, stream });
  } catch (error) {
    await stream.reset(0);
    throw error;
  }
}
