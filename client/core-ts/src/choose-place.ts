// Where the workspace's scheduler puts a new chat made by automatic assignment: `POST /scheduling/place` on the
// station it is about to be made on, asked once as `newChat.create` makes it (choose-calls.ts), never by the core
// deciding for itself (pion/sched is the station's alone: pion/station-host scheduling_place.pion). A station from
// before it (404, 405, 501) and a policy `off` or `shadow` leave the chat where it was to be made. Under `enforce` the
// chat is made only where the policy put it: elsewhere it is not made here (the page has bound its files and first
// words to the station it showed), the policy's station becomes the pick (choose.ts `placeOn`) and the person is told
// to send again; refused, or the station failing to answer, nothing is made (never the policy got round).
// pion/client-core cc_choose_place.pion is 1:1 with it.
import { Effect } from "effect";
import type { Choose } from "./choose.ts";
import type { Inner } from "./core.ts";
import { CoreError } from "./error.ts";
import { t } from "./i18n.ts";
import { StationAddr } from "./station/addr.ts";
import { get as getU } from "./util.ts";
import { ofAddress } from "./workspace.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const get = (v: unknown, k: string): J => getU(v, k);

/// What a station from before `/scheduling/place` answers it.
const BEFORE = [404, 405, 501];

/// Asks the scheduler where a new chat on `station` made with `ask` goes: succeeds where it is to be made there,
/// fails (nothing to be made) otherwise.
export function placeNew(inner: Inner, choose: Choose, station: string, oName: string, ask: J): Effect.Effect<void, CoreError> {
  return Effect.suspend(() => {
    const request = choose.placeAsk(station, oName, ask);
    if (request === null) return Effect.void;
    const asked = Effect.flatMap(
      Effect.try({ try: () => inner.stations.link(station)?.addr ?? StationAddr.parse(station), catch: (e) => (e instanceof CoreError ? e : CoreError.invalid(String(e))) }),
      (addr) => inner.stations.requests.call(addr, "POST", "/scheduling/place", { request }, { quiet: true }),
    );
    return Effect.flatMap(
      Effect.catch(asked, (e) =>
        e.status !== undefined && BEFORE.includes(e.status)
          ? Effect.succeed(null)
          : Effect.fail(CoreError.invalid(t("core-logic.choose.error.place_failed", { error: e.message })))),
      (answer) => Effect.suspend(() => placed(choose, station, answer)),
    );
  });
}

function placed(choose: Choose, station: string, answer: J): Effect.Effect<void, CoreError> {
  if (answer === null || get(answer, "mode") !== "enforce") return Effect.void;
  const decision = get(answer, "decision");
  const target = get(get(decision, "selected"), "targetId");
  if (typeof target !== "string" || target === "") {
    const why = get(decision, "why");
    return Effect.fail(CoreError.invalid(t("core-logic.choose.error.place_refused", { why: typeof why === "string" && why !== "" ? why : String(get(decision, "action") ?? "") })));
  }
  if (target === station.slice(station.lastIndexOf("/") + 1)) return Effect.void;
  const name = choose.placeOn(ofAddress(station), target);
  return Effect.fail(CoreError.invalid(name !== undefined
    ? t("core-logic.choose.error.place_moved", { name })
    : t("core-logic.choose.error.place_unavailable", { name: target })));
}
