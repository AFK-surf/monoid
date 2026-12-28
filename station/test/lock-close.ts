import assert from "node:assert/strict";
import type { Connection } from "./support/mesh/native.ts";

type Closing = Pick<Connection, "closed" | "closeReason">;
type Options = { at?: number; limit?: number | null; timeout?: number; now?: () => number };

/// Start both observations at the same instant. A slow POST reply must not move the close timestamp.
export async function expectLockClose(
  conn: Closing,
  what: string,
  trigger?: () => Promise<[number, any]> | void,
  { limit = 5_000, timeout = 10_000, now = () => performance.now(), at = now() }: Options = {},
) {
  let closeMs: number | null = null;
  let postMs: number | null = null;
  let closeReason: ReturnType<NonNullable<Closing["closeReason"]>> = null;
  const detail = () => `${what}: ${JSON.stringify({ closeMs, postMs, closeReason })}`;
  let timer: NodeJS.Timeout | undefined;
  const closing = Promise.race([
    conn.closed().then(() => {
      closeMs = now() - at;
      closeReason = conn.closeReason?.() ?? null;
    }),
    new Promise<never>((_, reject) => {
      // timer: fail if the peer never reports the close.
      timer = setTimeout(() => reject(new Error(`connection still open after ${timeout} ms`)), timeout);
    }),
  ]);
  const send = async () => {
    const post = trigger?.();
    if (!post) return;
    const [status, body] = await post.finally(() => { postMs = now() - at; });
    assert.equal(status, 200, JSON.stringify(body));
    return body;
  };
  try {
    // Observe both rejections even if one side fails before the other settles.
    const [, body] = await Promise.all([closing, send()]);
    assert.deepEqual(closeReason, { kind: "application", reason: "lock_unconfirmed" });
    if (limit !== null) assert.ok(closeMs !== null && closeMs < limit, `expected close before ${limit} ms`);
    return body;
  } catch (cause) {
    throw new Error(detail(), { cause });
  } finally {
    clearTimeout(timer);
  }
}
