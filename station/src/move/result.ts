// A chat can move itself before its station_move call finishes. The source keeps the
// original turn ID. Once the destination has resumed that turn's wait (even by
// timeout), a late result must not wake the chat a second time.
import { Refused, type PeerBus } from "../mesh/bus.ts";
import { log } from "../ops/log.ts";
import type { Hub } from "../sessions/hub.ts";
import type { Store } from "../store/store.ts";

export function moveResults(bus: PeerBus, store: Store, hub: Hub, member: (peer: string, ws: string) => boolean) {
  const delivering = new Set<string>();
  bus.on("move.result", async (peer, request, ws) => {
    const { session, turn, text } = request;
    if (!ws || request.workspace !== ws || !member(peer, ws) || typeof session !== "string" ||
        typeof turn !== "string" || typeof text !== "string" || !text || !hub.inWorkspace(session, ws)) {
      throw new Refused("move.result: invalid workspace or session");
    }
    const row = store.getSession(session);
    if (row && !delivering.has(turn) && store.latestTurn(session)?.id === turn && store.untoldMovedNote(session) !== null) {
      delivering.add(turn);
      try {
        await hub.actor(row).notify(text);
      } finally {
        delivering.delete(turn);
      }
    }
    return { ok: true };
  });

  return async (session: string, text: string) => {
    const to = store.handedTo(session);
    if (to === null) return hub.notify(session, text);
    const workspace = to.ws ?? hub.wsOf(null);
    const turn = store.latestTurn(session)?.id;
    if (!workspace || !turn) return;
    try {
      await bus.ask(to.station, { method: "move.result", workspace, session, turn, text });
    } catch (error) {
      // The destination also restores the wait. Never start a turn on the old copy.
      log.warn("move", "could not deliver the move result to the chat's new station", { session, error: (error as Error).message });
    }
  };
}
