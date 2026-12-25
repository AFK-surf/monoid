// The connects module (move/AGENTS.md): an item is one connect of this station's (`<id>@<origin>`, as the workspace
// knows it). One of a routed kind (Slack, Feishu) moves by connects/workspace.ts `move` once the chats that came through
// it are there: until then each of its threads is routed to where its chat is. One that is not routed (Comma, a
// single-session connect) runs its chats where it runs: they need it (chats.ts), so it goes first, stopping them here,
// and each goes on there as it moves; back, they come first, arriving stopped, then it.
import { stationLang, tr } from "../ops/i18n.ts";
import { type Item, type ItemState, type Module, type PlanReads, notAnswered, unanswered } from "./module.ts";

type Json = any;

export type ConnectsDeps = {
  /// This station's connects of `ws`: id, name, kind, mode, and any bound account profile IDs.
  own: (ws: string) => { id: string; name: string; kind: string; mode: string; boundProfiles?: string[] }[];
  /// Optional fallback lookup for bound account profile IDs of connect `id`.
  boundProfiles?: (id: string) => string[];
  /// Whether `accountsModule.plan` already probed `move.accounts` for `(ws, to, reads)`.
  accountsProbed?: (ws: string, to: string, reads?: PlanReads) => boolean;
  /// Whether target station `to` answered `consoleOnly: true` for `(ws, to, reads)`.
  consoleOnly?: (ws: string, to: string, reads?: PlanReads) => boolean;
  /// Peer probe error from `accountsModule.plan` for `(ws, to, reads)`.
  accountsProbeError?: (ws: string, to: string, reads?: PlanReads) => unknown | null;
  /// The chat items whose sessions came through connect `id` here (at most a plan's).
  chatsOf: (id: string) => Promise<string[]>;
  /// How connect `id` goes, and the session keys that came through it here.
  kindOf?: (id: string) => { kind: string; mode: string } | null;
  keysOf?: (id: string) => Promise<string[]>;
  /// Where connect `id` (as this station names it) runs now (null: here or not known).
  runsOn: (id: string) => string | null;
  /// Moved to `to`; `awaiting`: its chats still here (a connect that is not routed), whose messages are kept there
  /// until each comes.
  move: (id: string, to: string, awaiting: string[]) => Promise<void>;
  ask: (station: string, request: Json) => Promise<Json>;
  here: () => string;
};

/// A connect's item id: as the workspace knows it.
export const connectItemId = (id: string, here: string) => (id.includes("@") ? id : `${id}@${here}`);
const itemOf = connectItemId;
const localOf = (item: string, here: string) => (item.endsWith(`@${here}`) ? item.slice(0, -here.length - 1) : item);

export function connectsModule(d: ConnectsDeps): Module {
  const moved = new Map<string, string>();
  /// The station the plan was made for: a connect is there only where it runs on that one (one moved to a third
  /// station is neither here nor there for this move).
  let target = "";
  let lastWs = "";
  return {
    id: "connects",
    needs: ["chats"],
    async plan(ws, to, reads) {
      target = to;
      lastWs = ws;
      const here = d.here();
      const items: Item[] = [];
      let probeTarget: Promise<{ consoleOnly: boolean; failed: unknown | null }> | null = null;
      const targetBindingStatus = (): Promise<{ consoleOnly: boolean; failed: unknown | null }> => {
        if (probeTarget !== null) return probeTarget;
        if (d.accountsProbed?.(ws, to, reads) === true) {
          probeTarget = Promise.resolve({
            consoleOnly: d.consoleOnly?.(ws, to, reads) === true,
            failed: d.accountsProbeError?.(ws, to, reads) ?? null,
          });
          return probeTarget;
        }
        probeTarget = d
          .ask(to, { method: "move.accounts", ...(ws !== "" ? { workspace: ws } : {}), accounts: {}, machines: {} })
          .then(
            (ans) => ({ consoleOnly: ans?.consoleOnly === true, failed: null }),
            (e) => ({ consoleOnly: false, failed: notAnswered("move.accounts", to, e) }),
          );
        return probeTarget;
      };
      for (const c of d.own(ws)) {
        // (a routed one goes once its chats are there; one that is not runs its chats where it runs: they need it,
        // and are stopped here as it goes)
        const routed = (c.kind === "slack" || c.kind === "feishu") && c.mode !== "single-session";
        const bound = c.boundProfiles !== undefined ? c.boundProfiles : (d.boundProfiles?.(c.id) ?? []);
        let cannot: string | undefined;
        let again = false;
        if (to !== "" && bound.length > 0) {
          const status = await targetBindingStatus();
          if (status.failed !== null) {
            cannot = unanswered(status.failed);
            again = true;
          } else if (status.consoleOnly) {
            cannot = tr(stationLang(), "station.refused.profile.consoleManaged");
          }
        }
        items.push({
          module: "connects",
          id: itemOf(c.id, here),
          label: c.name,
          needs: routed ? (await d.chatsOf(c.id)).map((id) => ({ module: "chats", id })) : [],
          ...(cannot !== undefined ? { cannot } : {}),
          ...(again ? { again: true } : {}),
        });
      }
      return items;
    },
    async skipReason(item, skip) {
      const local = localOf(item.id, d.here());
      const entry = d.own(lastWs).find((c) => c.id === local);
      if (skip.has("accounts")) {
        const bound = entry?.boundProfiles !== undefined ? entry.boundProfiles : (d.boundProfiles?.(local) ?? []);
        if (bound.length > 0) return tr(stationLang(), "station.move.why.accountsSkipped");
      }
      if (skip.has("chats")) {
        const kind = d.kindOf?.(local) ?? (entry ? { kind: entry.kind, mode: entry.mode } : null);
        const routed = kind === null || ((kind.kind === "slack" || kind.kind === "feishu") && kind.mode !== "single-session");
        if (!routed && ((await d.keysOf?.(local)) ?? []).length > 0) {
          return tr(stationLang(), "station.move.why.moduleSkipped", { need: tr(stationLang(), "station.move.module.chats") });
        }
      }
      return null;
    },
    async move(item, to) {
      const local = localOf(item.id, d.here());
      // (a connect that is not routed: its chats here are still to come, and what it says meanwhile waits for them)
      const kind = d.kindOf?.(local) ?? null;
      const routed = kind === null || ((kind.kind === "slack" || kind.kind === "feishu") && kind.mode !== "single-session");
      await d.move(local, to, routed ? [] : ((await d.keysOf?.(local)) ?? []));
      moved.set(item.id, to);
    },
    async back(item, from) {
      await d.ask(from, { method: "move.back", module: "connects", id: item.id, to: d.here() });
      moved.delete(item.id);
    },
    state(item): ItemState {
      const on = moved.get(item.id) ?? d.runsOn(localOf(item.id, d.here()));
      return { state: on !== null && on !== d.here() && (target === "" || on === target) ? "there" : "here" };
    },
  };
}
