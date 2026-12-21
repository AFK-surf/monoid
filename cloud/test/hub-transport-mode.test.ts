// F4a: enterprise org workspace `transport_mode` ("hybrid" | "hub_only") producer contract.
// Verifies `/v1/me`, `WorkspaceView`, `OrgWorkspaceView`, `AdminWorkspace`, `/v1/events` diffs,
// audit logs, and invariant guards across org PATCH/POST and admin `/hub`.
import test from "node:test";
import assert from "node:assert/strict";
import type { AccountEvent } from "../src/types";
import { harness } from "./harness.ts";
import { json, orgSetUp, refused } from "./org-fixture.ts";

type Harness = Awaited<ReturnType<typeof harness>>;

async function listenEvents(h: Harness, accessToken: string) {
  const response = await h.fetch("/v1/events", {
    headers: {
      upgrade: "websocket",
      "sec-websocket-protocol": `stillfail-events, stillfail-token.${accessToken}`,
    },
  });
  assert.equal(response.status, 101);
  const ws = response.webSocket!;
  ws.accept();
  const events: AccountEvent[] = [];
  ws.addEventListener("message", (event) => {
    if (event.data === "pong") return;
    const parsed = JSON.parse(event.data as string) as AccountEvent;
    if (parsed.type === "admin") return;
    events.push(parsed);
  });
  return {
    ws,
    async drain(): Promise<AccountEvent[]> {
      await h.settled();
      await h.heard(ws);
      return events.splice(0);
    },
  };
}

test("org PATCH transport_mode updates /v1/me, WorkspaceView, OrgWorkspaceView, AdminWorkspace, audit, and WS diffs", async () => {
  const h = await harness();
  try {
    const { org, operator, olga, aud, sub } = await orgSetUp(h);
    const olgaTokens = await h.login("olga");
    const events = await listenEvents(h, olgaTokens.access_token);

    // Create an org workspace and grant olga membership so she sees it in /v1/me and receives WS diffs.
    const created = await json(olga("POST", `/v1/orgs/${org}/workspaces`, { name: "Ent Alpha" }));
    const ws = created.id as string;
    assert.equal(created.hub_enabled, false);
    assert.equal(created.transport_mode, "hybrid");
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.olga, role: "admin" }));

    // Before Hub is configured, cannot set hub_only even when passing hub_enabled: true.
    assert.deepEqual(
      await refused(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { hub_enabled: true, transport_mode: "hub_only" })),
      [409, "transport_mode_requires_hub"],
    );

    // Configure global Hub in allowlist mode.
    await json(operator("POST", "/v1/admin/hub", { url: "https://hub.example.test", mode: "allowlist" }));
    await events.drain();

    // Still refused while this workspace does not have hub_enabled.
    assert.deepEqual(
      await refused(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { transport_mode: "hub_only" })),
      [409, "transport_mode_requires_hub"],
    );

    // Invalid transport_mode values rejected with 400 invalid_transport_mode.
    for (const bad of ["mesh", "", "HUB_ONLY", 123, true, {}]) {
      assert.deepEqual(
        await refused(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { hub_enabled: true, transport_mode: bad })),
        [400, "invalid_transport_mode"],
      );
    }

    // Enable Hub and switch to hub_only via PATCH /v1/orgs/:org/workspaces/:ws.
    const patched = await json(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { hub_enabled: true, transport_mode: "hub_only" }));
    assert.equal(patched.hub_enabled, true);
    assert.equal(patched.transport_mode, "hub_only");

    // Verify WS notifications carry transport_mode in both `workspaces` entry and `workspace` diff.
    const upEvents = await events.drain();
    assert.ok(upEvents.some((e) => e.type === "workspaces" && !("entry" in e)), "expected plain LIST event");
    const upEntry = upEvents.find((e) => e.type === "workspaces" && "entry" in e && e.entry?.id === ws) as Extract<AccountEvent, { type: "workspaces" }> | undefined;
    assert.equal(upEntry?.entry?.transport_mode, "hub_only");
    const upDiff = upEvents.find((e) => e.type === "workspace" && e.id === ws && "set" in e) as Extract<AccountEvent, { type: "workspace" }> | undefined;
    assert.equal((upDiff?.set as Record<string, unknown> | undefined)?.transport_mode, "hub_only");

    // Verify /v1/me shape matches hub_config.pion:158-194 (`org.id` non-empty + `hub_url` + `transport_mode: "hub_only"`).
    const me = await json(olga("GET", "/v1/me"));
    const meRow = me.workspaces.find((w: any) => w.id === ws);
    assert.ok(meRow);
    assert.equal(meRow.org?.id, org);
    assert.equal(meRow.hub_url, "wss://hub.example.test/v1/hub/ws");
    assert.equal(meRow.transport_mode, "hub_only");

    // Verify WorkspaceView matches.
    const view = await json(olga("GET", `/v1/workspaces/${ws}`));
    assert.equal(view.transport_mode, "hub_only");

    // Verify OrgWorkspaceView list and AdminWorkspace list report hub_only.
    const orgList = await json(olga("GET", `/v1/orgs/${org}/workspaces`));
    assert.equal(orgList.workspaces.find((w: any) => w.id === ws)?.transport_mode, "hub_only");
    const adminList = await json(operator("GET", "/v1/admin/workspaces"));
    assert.equal(adminList.workspaces.find((w: any) => w.id === ws)?.transport_mode, "hub_only");

    // Cannot disable hub_enabled while transport_mode is still hub_only.
    assert.deepEqual(
      await refused(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { hub_enabled: false })),
      [409, "transport_mode_requires_hub"],
    );

    // Turning global Hub off omits both hub_url and transport_mode in /v1/me & WorkspaceView (persisted mode stays hub_only).
    await json(operator("POST", "/v1/admin/hub", { mode: "off" }));
    await events.drain();
    const meOff = await json(olga("GET", "/v1/me"));
    const meOffRow = meOff.workspaces.find((w: any) => w.id === ws);
    assert.equal(meOffRow.hub_url, undefined);
    assert.equal("transport_mode" in meOffRow, false);
    const viewOff = await json(olga("GET", `/v1/workspaces/${ws}`));
    assert.equal("transport_mode" in viewOff, false);
    await json(operator("POST", "/v1/admin/hub", { mode: "allowlist" }));
    await events.drain();

    // Downgrade to "hybrid" -> /v1/me and WorkspaceView omit transport_mode; WS diff unsets transport_mode.
    const downHybrid = await json(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { transport_mode: "hybrid" }));
    assert.equal(downHybrid.transport_mode, "hybrid");
    const downEvents = await events.drain();
    const downDiff = downEvents.find((e) => e.type === "workspace" && e.id === ws && "unset" in e) as Extract<AccountEvent, { type: "workspace" }> | undefined;
    assert.ok(downDiff?.unset?.includes("transport_mode"), "expected unset transport_mode diff");
    const downEntry = downEvents.find((e) => e.type === "workspaces" && "entry" in e && e.entry?.id === ws) as Extract<AccountEvent, { type: "workspaces" }> | undefined;
    assert.equal(downEntry?.entry !== undefined && "transport_mode" in downEntry.entry, false);
    const meHybrid = await json(olga("GET", "/v1/me"));
    const meHybridRow = meHybrid.workspaces.find((w: any) => w.id === ws);
    assert.equal(meHybridRow.hub_url, "wss://hub.example.test/v1/hub/ws");
    assert.equal("transport_mode" in meHybridRow, false);
    assert.equal((await json(olga("GET", `/v1/workspaces/${ws}`))).transport_mode, undefined);
    assert.equal("transport_mode" in (await json(olga("GET", `/v1/workspaces/${ws}`))), false);

    // Re-enable hub_only then downgrade via null -> same behavior.
    await json(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { transport_mode: "hub_only" }));
    await events.drain();
    const downNull = await json(olga("PATCH", `/v1/orgs/${org}/workspaces/${ws}`, { transport_mode: null }));
    assert.equal(downNull.transport_mode, "hybrid");
    const meNullRow = (await json(olga("GET", "/v1/me"))).workspaces.find((w: any) => w.id === ws);
    assert.equal("transport_mode" in meNullRow, false);

    // Verify org audit log recorded transport_mode transitions.
    await h.settled();
    const audit = await json(aud("GET", `/v1/orgs/${org}/audit?limit=50`));
    const updates = (audit.events as any[]).filter((e) => e.action === "org.workspace.update" && e.target_id === ws);
    const modes = updates.map((e) => (JSON.parse(e.detail) as Record<string, unknown>).transport_mode).filter((v) => v !== undefined);
    assert.deepEqual(modes, ["hybrid", "hub_only", "hybrid", "hub_only"]);
  } finally {
    await h.close();
  }
});

test("org POST createOrgWorkspace validates transport_mode under allowlist and mode=all", async () => {
  const h = await harness();
  try {
    const { org, operator, olga, sub } = await orgSetUp(h);

    // Invalid mode refused on create.
    assert.deepEqual(
      await refused(olga("POST", `/v1/orgs/${org}/workspaces`, { name: "Bad", transport_mode: "p2p" })),
      [400, "invalid_transport_mode"],
    );

    // Hub not configured -> 409 transport_mode_requires_hub.
    assert.deepEqual(
      await refused(olga("POST", `/v1/orgs/${org}/workspaces`, { name: "No Hub", hub_enabled: true, transport_mode: "hub_only" })),
      [409, "transport_mode_requires_hub"],
    );

    // Configure Hub in allowlist mode.
    await json(operator("POST", "/v1/admin/hub", { url: "https://hub.example.test", mode: "allowlist" }));

    // allowlist without hub_enabled -> 409 transport_mode_requires_hub.
    assert.deepEqual(
      await refused(olga("POST", `/v1/orgs/${org}/workspaces`, { name: "No Flag", transport_mode: "hub_only" })),
      [409, "transport_mode_requires_hub"],
    );

    // allowlist with hub_enabled: true -> 200 hub_only.
    const wsAllow = await json(olga("POST", `/v1/orgs/${org}/workspaces`, { name: "Allow HubOnly", hub_enabled: true, transport_mode: "hub_only" }));
    assert.equal(wsAllow.hub_enabled, true);
    assert.equal(wsAllow.transport_mode, "hub_only");
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${wsAllow.id}/access`, { principal_type: "user", principal_id: sub.olga, role: "admin" }));
    const meAllow = (await json(olga("GET", "/v1/me"))).workspaces.find((w: any) => w.id === wsAllow.id);
    assert.equal(meAllow.transport_mode, "hub_only");

    // Switch global Hub to mode="all" -> creating without hub_enabled is allowed as hub_only.
    await json(operator("POST", "/v1/admin/hub", { mode: "all" }));
    const wsAll = await json(olga("POST", `/v1/orgs/${org}/workspaces`, { name: "All HubOnly", transport_mode: "hub_only" }));
    assert.equal(wsAll.hub_enabled, false);
    assert.equal(wsAll.transport_mode, "hub_only");
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${wsAll.id}/access`, { principal_type: "user", principal_id: sub.olga, role: "admin" }));
    const meAll = (await json(olga("GET", "/v1/me"))).workspaces.find((w: any) => w.id === wsAll.id);
    assert.equal(meAll.hub_url, "wss://hub.example.test/v1/hub/ws");
    assert.equal(meAll.transport_mode, "hub_only");
  } finally {
    await h.close();
  }
});

test("admin POST /v1/admin/workspaces/:id/hub enforces org-only hub_only, Hub invariant, and notifies members", async () => {
  const h = await harness();
  try {
    const { org, operator, olga, gus, sub } = await orgSetUp(h);
    const olgaTokens = await h.login("olga");
    const events = await listenEvents(h, olgaTokens.access_token);

    // Personal workspace created by gus (no org).
    const personalWs = (await json(gus("POST", "/v1/workspaces", { name: "Personal" }))).id as string;
    // Org workspace with olga as member.
    const orgWs = (await json(olga("POST", `/v1/orgs/${org}/workspaces`, { name: "Ent Beta" }))).id as string;
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${orgWs}/access`, { principal_type: "user", principal_id: sub.olga, role: "admin" }));
    await events.drain();

    // Personal workspace rejects hub_only with 400 transport_mode_requires_org (even before Hub is configured).
    assert.deepEqual(
      await refused(operator("POST", `/v1/admin/workspaces/${personalWs}/hub`, { enabled: true, transport_mode: "hub_only" })),
      [400, "transport_mode_requires_org"],
    );

    // Org workspace rejects invalid transport_mode and unconfigured Hub.
    assert.deepEqual(
      await refused(operator("POST", `/v1/admin/workspaces/${orgWs}/hub`, { enabled: true, transport_mode: "direct" })),
      [400, "invalid_transport_mode"],
    );
    assert.deepEqual(
      await refused(operator("POST", `/v1/admin/workspaces/${orgWs}/hub`, { enabled: true, transport_mode: "hub_only" })),
      [409, "transport_mode_requires_hub"],
    );

    // Configure global Hub in allowlist mode.
    await json(operator("POST", "/v1/admin/hub", { url: "https://hub.example.test", mode: "allowlist" }));
    await events.drain();

    // Personal workspace with Hub enabled omits transport_mode everywhere.
    const personalResp = await json(operator("POST", `/v1/admin/workspaces/${personalWs}/hub`, { enabled: true }));
    assert.deepEqual(personalResp, { id: personalWs, hub_enabled: true });
    const gusMeRow = (await json(gus("GET", "/v1/me"))).workspaces.find((w: any) => w.id === personalWs);
    assert.equal(gusMeRow.hub_url, "wss://hub.example.test/v1/hub/ws");
    assert.equal("transport_mode" in gusMeRow, false);
    const adminPersonal = (await json(operator("GET", "/v1/admin/workspaces"))).workspaces.find((w: any) => w.id === personalWs);
    assert.equal("transport_mode" in adminPersonal, false);

    // Org workspace set to hub_only via admin /hub endpoint.
    const orgOn = await json(operator("POST", `/v1/admin/workspaces/${orgWs}/hub`, { enabled: true, transport_mode: "hub_only" }));
    assert.deepEqual(orgOn, { id: orgWs, hub_enabled: true, transport_mode: "hub_only" });
    const onEvents = await events.drain();
    assert.ok(onEvents.some((e) => e.type === "workspace" && e.id === orgWs && "set" in e && (e.set as Record<string, unknown>).transport_mode === "hub_only"));
    const olgaMeOn = (await json(olga("GET", "/v1/me"))).workspaces.find((w: any) => w.id === orgWs);
    assert.equal(olgaMeOn.org?.id, org);
    assert.equal(olgaMeOn.hub_url, "wss://hub.example.test/v1/hub/ws");
    assert.equal(olgaMeOn.transport_mode, "hub_only");

    // Admin cannot disable Hub while still hub_only.
    assert.deepEqual(
      await refused(operator("POST", `/v1/admin/workspaces/${orgWs}/hub`, { enabled: false })),
      [409, "transport_mode_requires_hub"],
    );

    // Admin can downgrade to hybrid and disable Hub in one call.
    const orgOff = await json(operator("POST", `/v1/admin/workspaces/${orgWs}/hub`, { enabled: false, transport_mode: "hybrid" }));
    assert.deepEqual(orgOff, { id: orgWs, hub_enabled: false, transport_mode: "hybrid" });
    const offEvents = await events.drain();
    assert.ok(offEvents.some((e) => e.type === "workspace" && e.id === orgWs && "unset" in e && e.unset?.includes("transport_mode")));
    const olgaMeOff = (await json(olga("GET", "/v1/me"))).workspaces.find((w: any) => w.id === orgWs);
    assert.equal(olgaMeOff.hub_url, undefined);
    assert.equal("transport_mode" in olgaMeOff, false);
    const adminOrgOff = (await json(operator("GET", "/v1/admin/workspaces"))).workspaces.find((w: any) => w.id === orgWs);
    assert.equal(adminOrgOff.transport_mode, "hybrid");
  } finally {
    await h.close();
  }
});

test("non-manager member with allow_member_create_ws cannot set hub_enabled or transport_mode on create", async () => {
  const h = await harness();
  try {
    const { org, operator, olga, mia } = await orgSetUp(h);
    await json(operator("POST", "/v1/admin/hub", { url: "https://hub.example.test", mode: "allowlist" }));
    await json(olga("PATCH", `/v1/orgs/${org}`, { allow_member_create_ws: true }));

    assert.deepEqual(
      await refused(mia("POST", `/v1/orgs/${org}/workspaces`, { name: "Self Hub", hub_enabled: true })),
      [403, "forbidden"],
    );
    assert.deepEqual(
      await refused(mia("POST", `/v1/orgs/${org}/workspaces`, { name: "Self Mode", transport_mode: "hub_only" })),
      [403, "forbidden"],
    );
    assert.deepEqual(
      await refused(mia("POST", `/v1/orgs/${org}/workspaces`, { name: "Self Both", hub_enabled: true, transport_mode: "hub_only" })),
      [403, "forbidden"],
    );
    // Even invalid values must be rejected with 403 forbidden before field validation.
    assert.deepEqual(
      await refused(mia("POST", `/v1/orgs/${org}/workspaces`, { name: "Self Bad", transport_mode: "bogus" })),
      [403, "forbidden"],
    );

    const res = await mia("POST", `/v1/orgs/${org}/workspaces`, { name: "Mia Default" });
    assert.equal(res.status, 200);
    const created = (await res.json()) as { hub_enabled: boolean; transport_mode?: string };
    assert.equal(created.hub_enabled, false);
    assert.equal(created.transport_mode, "hybrid");
  } finally {
    await h.close();
  }
});
