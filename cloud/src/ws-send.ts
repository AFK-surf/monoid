// Guarded WebSocket sends for Durable Object sockets (Station, DirectorySockets, membership):
// skips closed or dropped sockets and treats a closing-socket send error as non-fatal.

export type DroppableAttachment = { dropped?: boolean };

/** True when `ws` is open and its attachment (if any) has not been marked dropped. */
export function isSocketOpen(ws: WebSocket): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  const att = ws.deserializeAttachment() as DroppableAttachment | null;
  return !att?.dropped;
}

/**
 * Sends `frame` on `ws` if open and not dropped.
 * Returns `false` if closed, dropped, or `ws.send()` throws while closing.
 */
export function sendIfOpen(ws: WebSocket, frame: string): boolean {
  if (!isSocketOpen(ws)) return false;
  try {
    ws.send(frame);
    return true;
  } catch {
    return false;
  }
}
