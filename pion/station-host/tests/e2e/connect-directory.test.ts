// The workspace's connect directory between two Pion hosts (host_upkeep connect_directory.pion, host_sessions
// connect_claims.pion; station/src/connects/directory.ts): alpha runs a connect; beta, which runs none, answers its
// overview at once as it starts and has alpha's connect in its `connectDirectory` from alpha itself, by the fence it runs
// off its actor's thread all the same. Under scripts/native.ts run (mesh runner), as copies-handoff.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setupRetireHarness, skip, given, pair, http, stationDir, plane, cloudJson, binOf, fresh, launch } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("a station with no connect of its own serves its overview at once and has the workspace's connects from the others", { skip, timeout: 120_000 }, async () => {
  // (alpha's connect turned off: nothing dials Slack, it is claimed all the same)
  const withConnect = { language: "en", connects: [{ id: "cl", kind: "slack", enabled: false, name: "Mock Bot", slack: { botToken: "xoxb-mock", appToken: "xapp-mock" }, bind: { runtime: "claude" } }] };
  const without = { language: "en", connects: [] };
  const { a, stations } = await pair(["alpha", "beta"], [withConnect, without]);
  const [alpha, beta] = stations;
  const both = () => `alpha: ${alpha.err()}\nbeta: ${beta.err()}`;
  // (beta's overview answered at once, never "the station is starting" while it fences)
  const first = await http(beta.door, "/admin-api/overview");
  assert.equal(first.status, 200, first.text);
  const shown = await given("alpha's connect in beta's directory", async () => {
    const o = await http(beta.door, "/admin-api/overview");
    const c = (o.json?.connectDirectory ?? []).find((x: any) => x?.id === "cl" && x?.origin === a.id);
    return c === undefined ? null : c;
  }, both, 60_000);
  assert.deepEqual([shown.holder, shown.local, shown.kind, shown.name], [a.id, `cl@${a.id}`, "slack", "Mock Bot"]);
  assert.ok(!JSON.stringify(shown).includes("xoxb-mock") && !JSON.stringify(shown).includes("xapp-mock"), "no secret in it");
});

test("converges the connect directory after both stations miss their 2.5s fence window", { skip, timeout: 120_000 }, async () => {
  const withConnect = { language: "en", connects: [{ id: "cl", kind: "slack", enabled: false, name: "Late Bot", slack: { botToken: "xoxb-late", appToken: "xapp-late" }, bind: { runtime: "claude" } }] };
  const without = { language: "en", connects: [] };
  const [a, b] = [stationDir(withConnect), stationDir(without)];
  const peers: [{ id: string; name: string; ips: string[] }, { id: string; name: string; ips: string[] }] = [
    { id: a.id, name: "alpha", ips: [] },
    { id: b.id, name: "beta", ips: [] },
  ];
  const p = await plane((station) => ({ workspace: "w1", workspace_name: "团队", name: station === a.id ? "alpha" : "beta", peers }));
  cloudJson(a.data, { origin: p.origin, id: a.id, name: "alpha", peers });
  cloudJson(b.data, { origin: p.origin, id: b.id, name: "beta", peers });
  const out = fresh("out");

  // Start both stations without advertising peer IPs so both startup fences deterministically fail
  // ("No addressing information available") and expire past FENCE_MS (2.5s).
  const [alpha, beta] = await Promise.all([
    launch(a.data, a.app, { PATH: binOf("alpha-reply"), FAKE_OUT: out, FAKE_STATION: "alpha", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" }),
    launch(b.data, b.app, { PATH: binOf("beta-reply"), FAKE_OUT: out, FAKE_STATION: "beta", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" }),
  ]);
  const [alphaPort, betaPort] = await Promise.all([
    given("alpha mesh listening", () => alpha.meshPort(), alpha.err),
    given("beta mesh listening", () => beta.meshPort(), beta.err),
  ]);
  await new Promise((r) => setTimeout(r, 3_200));
  const before = await http(beta.door, "/admin-api/overview");
  assert.equal(before.status, 200, before.text);
  assert.equal((before.json?.connectDirectory ?? []).length, 0, "beta has no directory while peer addresses are missing");

  // Now advertise peer addresses after both 2.5s fences are done; beta must converge rapidly via roster/heard/backoff.
  peers[0].ips = [`127.0.0.1:${alphaPort}`];
  peers[1].ips = [`127.0.0.1:${betaPort}`];
  p.push();
  const both = () => `alpha: ${alpha.err()}\nbeta: ${beta.err()}`;
  const shown = await given("alpha's connect in beta's directory after missed fence", async () => {
    const o = await http(beta.door, "/admin-api/overview");
    const c = (o.json?.connectDirectory ?? []).find((x: any) => x?.id === "cl" && x?.origin === a.id);
    return c === undefined ? null : c;
  }, both, 15_000);
  assert.deepEqual([shown.holder, shown.local, shown.kind, shown.name], [a.id, `cl@${a.id}`, "slack", "Late Bot"]);
  assert.ok(!JSON.stringify(shown).includes("xoxb-late") && !JSON.stringify(shown).includes("xapp-late"), "no secret in it");
});
