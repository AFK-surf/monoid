// Where the workspace's scheduler puts a new chat made by automatic assignment: `POST /scheduling/place` on a station
// of the workspace that is up, never decided by the core itself (pion/sched is the station's alone:
// pion/station-host scheduling_place.pion). The page asks `newChat.place` as its first words are sent, before anything
// of them goes anywhere, and sends its files, the chat and its first words to the one station it answers; the chat
// is made there with what was picked on the station shown. A station from before it (404, 405, 501) and a policy
// `off` or `shadow` leave the chat where it was to be made. Anything else but a policy's station that is up (a
// refusal, a station not up or task-only, an answer that is not one, a station failing, the workspace's permissions
// changed meanwhile) places nothing: nothing is made, never the policy got round. `newChat.create` of a key never
// placed asks once itself and makes the chat only where it was to be made (choose-calls.ts).
// The page asks it ahead too (`ahead`), as its first words or files are put in: what that ask answers stands for the
// ask as they are sent where nothing it was asked with changed, so sending waits on no station. Only an answer that
// costs the station nothing stands so (`asked`): a station from before (404, 405, 501) till its link comes up again;
// a scheduler's (`off`, `shadow`) for `ASKED_FOR_MS`, under the hold an `enforce` placement keeps
// (`scheduling_observe.pion` `CHAT_HOLD_MS`); a station saying the policy is in force is never asked ahead.
// (to go with the new chat's remaking: its chat addressed by its key, its station settled after it is sent)
// pion/client-core cc_choose_place.pion is 1:1 with it.
import { Effect } from "effect";
import type { Choose, PlaceAsked, PlaceGot, Placement } from "./choose.ts";
import type { Inner } from "./core.ts";
import { CoreError } from "./error.ts";
import { t } from "./i18n.ts";
import { StationAddr } from "./station/addr.ts";
import { get as getU, isObject } from "./util.ts";
import { ofAddress } from "./workspace.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const get = (v: unknown, k: string): J => getU(v, k);
const text = (v: J): string | null => (typeof v === "string" && v !== "" ? v : null);

/// What a station from before `/scheduling/place` answers it.
const BEFORE = [404, 405, 501];
/// How long a scheduler's answer to an ask ahead stands for the same ask: under the hold its placement keeps.
export const ASKED_FOR_MS = 10_000;
/// What was picked on the station shown that the chat takes where the scheduler puts it.
const CARRIED = ["runtime", "model", "effort", "fast", "speed", "tui", "context"];

/// Where a new chat of scope `scope` by key `key` goes, shown on `station` ("": no station up was shown): the station it
/// is to be made on and its name. Not automatic assignment: `station` as it is, nothing asked.
/// `ahead`: asked as the page's first words or files are put in, before they are sent: nothing asked of a station that
/// says the policy is in force, and null answered.
export function placeNew(inner: Inner, choose: Choose, scope: string, station: string, key: string, oName: string, ahead = false): Effect.Effect<{ station: string; name: string | null } | null, CoreError> {
  return Effect.suspend(() => {
    if (oName !== "new" || !choose.autoMode(scope)) {
      if (ahead) return Effect.succeed(null);
      if (station === "") return Effect.fail(CoreError.invalid(t("core-logic.choose.error.auto_empty")));
      return Effect.succeed({ station, name: null });
    }
    if (ahead) return Effect.as(Effect.ignore(decide(inner, choose, scope, station, key, oName, true)), null);
    return Effect.map(decide(inner, choose, scope, station, key, oName), (p) => {
      choose.place(key, p);
      return { station: p.station, name: nameOf(choose, scope, p.station) };
    });
  });
}

/// `newChat.create` of a key `newChat.place` did not place (an older page, a direct call): asked once, made only where
/// it was to be made, as placed there (undefined: not automatic assignment, nothing asked).
export function placeHere(inner: Inner, choose: Choose, station: string, key: string, oName: string): Effect.Effect<Placement | undefined, CoreError> {
  return Effect.suspend(() => {
    const scope = ofAddress(station);
    if (oName !== "new" || !choose.autoMode(scope)) return Effect.succeed(undefined);
    return Effect.flatMap(decide(inner, choose, scope, station, key, oName), (p): Effect.Effect<Placement | undefined, CoreError> =>
      p.station === station
        ? Effect.succeed(p)
        : Effect.fail(CoreError.invalid(t("core-logic.choose.error.place_elsewhere", { name: nameOf(choose, scope, p.station) ?? p.station }))));
  });
}

function nameOf(choose: Choose, scope: string, station: string): string | null {
  const s = choose.upIn(scope, station.slice(station.lastIndexOf("/") + 1));
  return typeof s?.name === "string" && s.name !== "" ? s.name : null;
}

/// Its station's link come up again: what a station from before answered of it asked again (`asked`).
export function placeStationBack(choose: Choose, station: string): void {
  for (const [key, a] of choose.placeAsked) if (a.at === station && a.got !== null) choose.placeAsked.delete(key);
}

/// `/scheduling/place` asked of `at` with `request` for the new chat of key `key`: the answer of the ask by that key
/// with all the same (`ask`) where one stands (`ASKED_FOR_MS`, `placeStationBack`), joined where one goes, else asked
/// now (`asked`). An answer that is neither a station from before's nor a scheduler's stands for none.
function askedOf(inner: Inner, choose: Choose, key: string, at: string, ask: string, request: J): Effect.Effect<PlaceGot> {
  return Effect.suspend(() => {
    const was = key === "" ? undefined : choose.placeAsked.get(key);
    if (was !== undefined && was.ask === ask) {
      if (was.got === null) return Effect.callback<PlaceGot>((resume) => void was.waiting.push((got) => resume(Effect.succeed(got))));
      if ("e" in was.got || inner.host.nowMs() - was.heard < ASKED_FOR_MS) return Effect.succeed(was.got);
    }
    const a: PlaceAsked = { ask, at, got: null, heard: 0, waiting: [] };
    if (key !== "") choose.placeAsked.set(key, a);
    const call = Effect.flatMap(
      Effect.try({ try: () => inner.stations.link(at)?.addr ?? StationAddr.parse(at), catch: (e) => (e instanceof CoreError ? e : CoreError.invalid(t("core-logic.choose.error.place_failed", { error: String(e) }))) }),
      (addr) => inner.stations.requests.call(addr, "POST", "/scheduling/place", { request }, { quiet: true }),
    );
    return Effect.map(Effect.match(call, { onFailure: (e): PlaceGot => ({ e }), onSuccess: (answer): PlaceGot => ({ answer }) }), (got) => {
      // (kept where it costs the station nothing to answer it so again: a station from before's, till its link comes up
      // again, kept as its failure; a scheduler's for ASKED_FOR_MS)
      const stands = "e" in got ? got.e.status !== undefined && BEFORE.includes(got.e.status) : true;
      if (choose.placeAsked.get(key) === a) {
        if (stands) Object.assign(a, { got, heard: inner.host.nowMs() });
        else choose.placeAsked.delete(key);
      }
      for (const w of a.waiting.splice(0)) w(got);
      return got;
    });
  });
}

function decide(inner: Inner, choose: Choose, scope: string, station: string, key: string, oName: string, ahead = false): Effect.Effect<Placement, CoreError> {
  return Effect.suspend(() => {
    // (asked of the station shown where it says the policy is in force, else of one up that says so, else of the one
    // shown, else of any up; what is picked read as on the station shown)
    const shownId = station === "" ? null : station.slice(station.lastIndexOf("/") + 1);
    const shown = shownId !== null ? choose.upIn(scope, shownId) : undefined;
    const asked = (shown !== undefined && choose.enforcing(shown) ? shown : undefined) ?? choose.upIn(scope, null, true) ?? shown ?? choose.upIn(scope, null);
    if (asked === undefined) return Effect.fail(CoreError.invalid(t("core-logic.choose.error.auto_empty")));
    // (never asked ahead of a station saying the policy is in force: its placement holds room for a chat not sent)
    if (ahead && choose.enforcing(asked)) return Effect.fail(CoreError.invalid(t("core-logic.choose.error.auto_empty")));
    const at: string = asked.station;
    const preview = choose.preview(typeof shown?.station === "string" ? shown.station : at, oName);
    const picked = choose.pickedNow(scope);
    const sticky = choose.autoRecent(scope);
    const preset = text(get(preview, "preset")) ?? text(get(get(preview, "presetCopy"), "id"));
    const request: J = { kind: "chat", workspace: scope, ...(key !== "" ? { key } : {}) };
    for (const f of ["runtime", "model", "effort"]) if (text(get(preview, f)) !== null) request[f] = preview[f];
    if (preset !== null) request.presetId = preset;
    if (sticky !== undefined) request.stickyStation = sticky;
    const gen = inner.store.authGen.workspaceAuthGen(scope);
    const failed = (error: string) => CoreError.invalid(t("core-logic.choose.error.place_failed", { error }));
    // (all the ask is made of: the request, the station asked, the one shown, the permissions it is asked under)
    const ask = JSON.stringify([at, station, gen, request]);
    return Effect.flatMap(
      askedOf(inner, choose, key, at, ask, request),
      (got): Effect.Effect<Placement, CoreError> => {
        // (what it was asked under gone meanwhile: its answer dropped, nothing made)
        if (inner.store.authGen.workspaceAuthGen(scope) !== gen) return Effect.fail(new CoreError("auth_stale", t("core-misc.auth.stale")));
        // (where it was to be made, the allowlist checked there as before: choose.ts `assertCreateStation`)
        const before: Effect.Effect<Placement, CoreError> = station !== ""
          ? Effect.succeed({ station, policy: false, gen })
          : Effect.fail(CoreError.invalid(t("core-logic.choose.error.auto_empty")));
        if ("e" in got) return got.e.status !== undefined && BEFORE.includes(got.e.status) ? before : Effect.fail(failed(got.e.message));
        const answer = got.answer;
        const mode = get(answer, "mode");
        if (!isObject(answer) || get(answer, "ok") !== true || (mode !== "off" && mode !== "shadow" && mode !== "enforce")) {
          return Effect.fail(failed(t("core-logic.choose.error.place_unread")));
        }
        if (mode !== "enforce") return before;
        const decision = get(answer, "decision");
        const selected = get(decision, "selected");
        const target = text(get(selected, "targetId"));
        if (get(decision, "action") !== "admit_now" || target === null) {
          const why = text(get(decision, "why")) ?? text(get(decision, "action")) ?? "";
          return Effect.fail(CoreError.invalid(t("core-logic.choose.error.place_refused", { why })));
        }
        const up = choose.upIn(scope, target);
        if (up === undefined) return Effect.fail(CoreError.invalid(t("core-logic.choose.error.place_unavailable", { name: target })));
        const there: string = up.station;
        // (as picked when it was asked, wherever it goes: what is picked meanwhile changes nothing of this chat)
        const carry: J = { picked };
        for (const f of CARRIED) if (get(preview, f) !== undefined && get(preview, f) !== null) carry[f] = preview[f];
        // (the account the policy chose, where it is the station's own; else the station picks by the same policy)
        const account = text(get(selected, "accountId"));
        if (account !== null && choose.hasProfile(there, account)) carry.profile = account;
        // (the tier it went on to, which that station, seeing no other's accounts, cannot judge itself)
        const tier = text(get(selected, "tier"));
        if (tier !== null) carry.placedTier = tier;
        return Effect.succeed({ station: there, policy: true, gen, carry });
      },
    );
  });
}
