// The codes the mesh's own routes and the move routes send beside their refusals (`errorCode`, plan §8.2): a refusal a
// person causes in the asker's language with its key's code; a protocol's in its English with the generic code of its
// status; a refusal a part throws (ways, a station's mark, a person's lock) by the code it carries.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyState } from "../src/cloud/presence.ts";
import { Cloud, writeState } from "../src/cloud/state.ts";
import type { Admitted } from "../src/mesh/credential.ts";
import { PersonFull, atOdds } from "../src/mesh/person-chains.ts";
import { lockPartRoute, stationMarksRoute, waysRoute } from "../src/mesh/serve.ts";
import { tr } from "../src/ops/i18n.ts";
import { errorCodeOf, validCode } from "../src/ops/notice-code.ts";
import type { Request } from "../src/api/request.ts";
import { moveRoutes } from "../src/move/routes.ts";
import type { Scheduler } from "../src/move/scheduler.ts";

const WS = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const OURS = ["https://app.still.fail"];
const A = "a".repeat(64);

function station() {
  const data = mkdtempSync(join(tmpdir(), "mesh-codes-"));
  writeState(data, { origin: "https://app.still.fail", station: A, workspace: WS, workspace_name: "Team", name: "s", relay_url: OURS[0]!, relay_urls: OURS, grant_keys: { keys: [] }, peers: [], revocations: [] });
  const cloud = new Cloud(data, false);
  applyState(cloud, JSON.stringify({ type: "state", workspace: WS, workspace_name: "Team", name: "s", origin: "https://app.still.fail", relay_url: OURS[0], relay_urls: OURS, peers: [{ id: A, name: "a" }], revocations: [] }));
  return cloud;
}

const viewer = (role = "member"): Admitted["viewer"] => ({ sub: "ana", email: "ana@x", name: "Ana", role, workspace: WS, device: "d" });
const body = (v: unknown) => Buffer.from(JSON.stringify(v));
const said = (r: [number, unknown]) => r[1] as { error: string; errorCode: unknown };

test("ways: a read-only member and a relay refused are said in the asker's language with their codes; a malformed body is a protocol's", () => {
  const cloud = station();
  const readOnly = said(waysRoute(cloud, "POST", body({ relays: [] }), viewer("viewer"), "ja"));
  assert.deepEqual(readOnly.errorCode, { key: "station.refused.readOnly" });
  assert.equal(readOnly.error, tr("ja", "station.refused.readOnly"));
  const [status, bad] = waysRoute(cloud, "POST", body({ relays: ["ftp://x.test"] }), viewer(), "en") as [number, { error: string; errorCode: unknown }];
  assert.equal(status, 400);
  assert.deepEqual(bad.errorCode, { key: "station.refused.relay.badUrl" });
  assert.equal(bad.error, tr("en", "station.refused.relay.badUrl"));
  const tooMany = said(waysRoute(cloud, "POST", body({ relays: ["https://1.test", "https://2.test", "https://3.test", "https://4.test", "https://5.test"] }), viewer(), "zh"));
  assert.deepEqual(tooMany.errorCode, { key: "station.refused.relay.tooMany", args: { limit: 4 } });
  const [jsonStatus, malformed] = waysRoute(cloud, "POST", Buffer.from("{"), viewer(), "zh") as [number, { error: string; errorCode: unknown }];
  assert.equal(jsonStatus, 400);
  assert.deepEqual(malformed, { error: "invalid JSON", errorCode: { key: "station.refused.badRequest", args: { status: 400 } } });
  const [notAllowed, method] = waysRoute(cloud, "PUT", Buffer.alloc(0), viewer(), "zh") as [number, { errorCode: unknown }];
  assert.equal(notAllowed, 405);
  assert.deepEqual(method.errorCode, { key: "station.refused.badRequest", args: { status: 405 } });
});

test("a station's mark: changed only by its managers, each part refused by its own code", () => {
  const cloud = station();
  const member = said(stationMarksRoute(cloud, "PUT", body({ name: "x" }), viewer("member"), true, "ko"));
  assert.deepEqual(member.errorCode, { key: "station.refused.workspace.managersOnly" });
  assert.equal(member.error, tr("ko", "station.refused.workspace.managersOnly"));
  for (const [bad, key] of [[{ name: "" }, "station.refused.mark.badName"], [{ emoji: "ab" }, "station.refused.mark.badEmoji"], [{ icon: "nope" }, "station.refused.mark.badIcon"]] as const) {
    const [status, r] = stationMarksRoute(cloud, "PUT", body(bad), viewer("admin"), true, "zh-TW") as [number, { error: string; errorCode: unknown }];
    assert.equal(status, 400, JSON.stringify(bad));
    assert.deepEqual(r.errorCode, { key }, JSON.stringify(bad));
    assert.equal(r.error, tr("zh-TW", key));
  }
});

test("a person's lock: its refusals carry their codes, kept in their English for the stations and logs that read them", () => {
  assert.deepEqual(errorCodeOf(atOdds()), { key: "station.refused.lock.atOdds" });
  assert.match(atOdds().message, /at odds/);
  assert.deepEqual(errorCodeOf(new PersonFull("ana")), { key: "station.refused.lock.personFull" });
  assert.match(new PersonFull("ana").message, /lock reset --person/);
  const cloud = station();
  const [status, r] = lockPartRoute(cloud, "nothing", "GET", Buffer.alloc(0), viewer(), "en") as [number, { error: string; errorCode: unknown }];
  assert.equal(status, 404);
  assert.deepEqual(r.errorCode, { key: "station.refused.noRoute", args: { method: "GET", path: "/lock/nothing" } });
  assert.ok(validCode(r.errorCode));
});

test("the move routes: who may move and what was asked are refused by the move's own keys; a refusal the turn makes goes with its code", async () => {
  const refusal = { text: "关闭", code: { key: "station.move.offThere", args: { station: "B" } } };
  const routes = moveRoutes({
    scheduler: { busy: () => false } as unknown as Scheduler,
    order: () => [],
    home: () => WS,
    station: (_ws, v) => (v === "B" ? { id: "b", tasks: false } : null),
    here: () => "a",
    rig: () => false,
    refusal: async () => refusal,
  });
  const move = routes.find((r) => r.method === "POST" && r.pattern.test("/move"))!;
  const ask = (role: string, b: unknown): Request => ({ method: "POST", path: "/move", query: [], headers: {}, body: body(b), viewer: { ...viewer(role) } as Request["viewer"], lang: "ja" });
  const answerOf = async (r: Request) => {
    const a = await move.handle(r, [] as unknown as RegExpExecArray);
    return { status: a.status, said: JSON.parse((a.body as Buffer).toString()) };
  };
  const member = await answerOf(ask("member", { to: "B", module: "chats", item: "x" }));
  assert.equal(member.status, 403);
  assert.deepEqual(member.said, { error: tr("ja", "station.move.managersOnly"), errorCode: { key: "station.move.managersOnly" } });
  const nowhere = await answerOf(ask("owner", { to: "Z", module: "chats", item: "x" }));
  assert.deepEqual(nowhere.said.errorCode, { key: "station.move.noStation", args: { station: "Z" } });
  const off = await answerOf(ask("owner", { to: "B", module: "chats", item: "x" }));
  assert.equal(off.status, 409);
  assert.deepEqual(off.said, { error: "关闭", errorCode: refusal.code });
});
