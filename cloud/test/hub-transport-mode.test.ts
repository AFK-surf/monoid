// Core workspace `transport_mode` guards on personal workspaces.
// Enterprise org `transport_mode` flows are verified in monoid-enterprise.
import test from "node:test";
import assert from "node:assert/strict";
import { harness } from "./harness.ts";
import { json, refused } from "./fixture.ts";

test("admin POST /v1/admin/workspaces/:id/hub rejects hub_only and invalid modes for personal workspaces", async () => {
  const h = await harness();
  try {
    const operator = h.as(await h.login("alice"), "admin");
    const gus = h.as(await h.login("gus"));
    const personalWs = (await json(gus("POST", "/v1/workspaces", { name: "Personal" }))).id as string;

    assert.deepEqual(
      await refused(operator("POST", `/v1/admin/workspaces/${personalWs}/hub`, { enabled: true, transport_mode: "hub_only" })),
      [400, "transport_mode_requires_org"],
    );
    assert.deepEqual(
      await refused(operator("POST", `/v1/admin/workspaces/${personalWs}/hub`, { enabled: true, transport_mode: "direct" })),
      [400, "invalid_transport_mode"],
    );

    await json(operator("POST", "/v1/admin/hub", { url: "https://hub.example.test", mode: "allowlist" }));
    const personalResp = await json(operator("POST", `/v1/admin/workspaces/${personalWs}/hub`, { enabled: true }));
    assert.deepEqual(personalResp, { id: personalWs, hub_enabled: true });
    const gusMeRow = (await json(gus("GET", "/v1/me"))).workspaces.find((w: any) => w.id === personalWs);
    assert.equal(gusMeRow.hub_url, "wss://hub.example.test/v1/hub/ws");
    assert.equal("transport_mode" in gusMeRow, false);
    const adminPersonal = (await json(operator("GET", "/v1/admin/workspaces"))).workspaces.find((w: any) => w.id === personalWs);
    assert.equal("transport_mode" in adminPersonal, false);
  } finally {
    await h.close();
  }
});
