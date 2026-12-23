import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { orgAccountsRpcHandler } from "../src/accounts/org-rpc.ts";
import { Cloud, cloudOrgOf, readState, writeState } from "../src/cloud/state.ts";
import type { Admin } from "../src/api/admin.ts";

function makeCloud(dir: string, org: Record<string, unknown> | undefined) {
  writeState(dir, {
    origin: "https://app.example.test",
    station: "a".repeat(64),
    workspace: "01JZ8F3A000000000000000001",
    workspace_name: "Client",
    name: "acme-agent-client",
    relay_url: "https://relay.example.test",
    relay_urls: ["https://relay.example.test"],
    grant_keys: { keys: [] },
    peers: [],
    revocations: [],
    ...(org ? { org: cloudOrgOf(org)! } : {}),
  });
  return new Cloud(dir, false);
}

test("cloud.json round-trips org metadata and drops unmanaged org values", () => {
  const dir = mkdtempSync(join(tmpdir(), "org-rpc-cloud-"));
  try {
    const c = makeCloud(dir, {
      id: "org_1",
      name: "Acme Robotics",
      managed: true,
      mode: "agent",
      allow_external_xshare: false,
      workspaces: ["ws1"],
    });
    const reread = readState(dir);
    assert.deepEqual(reread?.org, {
      id: "org_1",
      name: "Acme Robotics",
      managed: true,
      mode: "agent",
      allow_external_xshare: false,
      workspaces: ["ws1"],
    });
    assert.equal(c.state?.org?.mode, "agent");
    assert.equal(cloudOrgOf({ id: "org_1", managed: false, mode: "agent" }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("orgAccountsRpcHandler enforces org/agent gate, allowlist, safe IDs, patch filtering, and overview projection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "org-rpc-handler-"));
  try {
    const calls: { method: string; path: string; body: unknown; viewer: unknown }[] = [];
    const fakeAdmin = {
      async handle(req: { method: string; path: string; body: Buffer; viewer: unknown }) {
        const body = req.body.length > 0 ? JSON.parse(req.body.toString("utf8")) : undefined;
        calls.push({ method: req.method, path: req.path, body, viewer: req.viewer });
        if (req.method === "GET" && req.path === "/overview") {
          return {
            status: 200,
            headers: {},
            body: Buffer.from(JSON.stringify({
              profiles: [{
                id: "cc1",
                runtime: "claude",
                claudeArtifacts: true,
                env: [{ key: "FOO", value: "bar" }],
                home: "homes/cc1",
                loginCommand: "claude auth login",
                usedBy: ["conn_1"],
              }],
              logins: [{ id: "lg1", state: "waiting" }],
              machineLogins: [],
              chats: [{ id: "secret-chat" }],
              sessions: [{ id: "secret-session" }],
            })),
          };
        }
        return {
          status: 200,
          headers: {},
          body: Buffer.from(JSON.stringify({
            id: "cc1",
            profiles: [{ id: "cc1", runtime: "claude", claudeArtifacts: false }],
            logins: [],
            chats: [{ id: "secret-chat" }],
          })),
        };
      },
    } as unknown as Admin;

    // Standalone station refused
    const standalone = makeCloud(dir, undefined);
    assert.deepEqual(
      await orgAccountsRpcHandler(() => fakeAdmin, standalone)({ method: "accounts.list" }),
      { status: 403, body: { error: "org_managed_agent_only" } },
    );

    // Compute station refused
    const compute = makeCloud(dir, { id: "org_1", name: "Acme", managed: true, mode: "compute" });
    assert.deepEqual(
      await orgAccountsRpcHandler(() => fakeAdmin, compute)({ method: "accounts.list" }),
      { status: 403, body: { error: "org_managed_agent_only" } },
    );

    // Agent station allowed
    const agent = makeCloud(dir, { id: "org_1", name: "Acme", managed: true, mode: "agent" });
    const handle = orgAccountsRpcHandler(() => fakeAdmin, agent, { isConsoleOnly: () => true });

    const listed = await handle({ method: "accounts.list", actor: { email: "lin@example.com", sub: "lin" } });
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body, {
      profiles: [{ id: "cc1", runtime: "claude", claudeArtifacts: true }],
      logins: [{ id: "lg1", state: "waiting" }],
      machineLogins: [],
      consoleOnly: true,
    });
    assert.equal((calls[0]!.viewer as { role: string; home: boolean; email: string }).role, "owner");
    assert.equal((calls[0]!.viewer as { role: string; home: boolean; email: string }).home, true);
    assert.equal((calls[0]!.viewer as { role: string; home: boolean; email: string }).email, "lin@example.com");

    // Unknown method refused
    assert.deepEqual(await handle({ method: "GET /secrets" }), { status: 400, body: { error: "unknown_rpc_method" } });

    // Path traversal ID refused
    assert.deepEqual(await handle({ method: "accounts.delete", params: { profile: "../config" } }), {
      status: 400,
      body: { error: "invalid_profile_id" },
    });

    // accounts.update filters out non-allowlisted keys (env, access, withheld)
    const updated = await handle({
      method: "accounts.update",
      params: {
        profile: "cc1",
        body: {
          claudeArtifacts: false,
          enabled: true,
          env: { ANTHROPIC_API_KEY: "stolen" },
          access: { kind: "env" },
          withheld: ["ws2"],
        },
      },
    });
    assert.equal(updated.status, 200);
    assert.deepEqual(calls[1]!.body, { claudeArtifacts: false, enabled: true });
    assert.deepEqual(updated.body, {
      id: "cc1",
      profiles: [{ id: "cc1", runtime: "claude", claudeArtifacts: false }],
      logins: [],
      consoleOnly: true,
    });

    // Only disallowed keys -> 400
    assert.deepEqual(
      await handle({ method: "accounts.update", params: { profile: "cc1", body: { env: { A: "1" } } } }),
      { status: 400, body: { error: "invalid_request" } },
    );

    // Check passes byPerson: true
    await handle({ method: "accounts.check", params: { profile: "cc1", recheck: true } });
    assert.equal(calls[2]!.path, "/profiles/cc1/check");
    assert.deepEqual(calls[2]!.body, { byPerson: true, recheck: true });

    // Read-only actor hides pending logins and refuses mutations + login.status
    const roList = await handle({ method: "accounts.list", actor: { email: "aud@example.com", sub: "aud", readOnly: true } });
    assert.equal(roList.status, 200);
    assert.deepEqual((roList.body as { logins: unknown[] }).logins, []);
    assert.equal((calls[3]!.viewer as { role: string }).role, "viewer");
    assert.deepEqual(await handle({ method: "accounts.login.status", params: { profile: "cc1" }, actor: { readOnly: true } }), {
      status: 403,
      body: { error: "forbidden" },
    });
    assert.deepEqual(await handle({ method: "accounts.update", params: { profile: "cc1", body: { enabled: false } }, actor: { readOnly: true } }), {
      status: 403,
      body: { error: "forbidden" },
    });

    // accounts.create rejects flat apiKey without nested access object
    assert.deepEqual(await handle({ method: "accounts.create", params: { body: { runtime: "claude", apiKey: "flat" } } }), {
      status: 400,
      body: { error: "access_required" },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
