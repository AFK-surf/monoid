// Asymmetric org one-way station control end-to-end test over two real `stillfail-station-host` binaries
// (Station A in `ws_a`, Station B in `ws_b`) connected via real loopback iroh mesh and a fake cloud presence server:
// 1. Cloud pushes `controlled_workspaces` (ws_b/st_b) to A and `inbound_controllers` (st_a/ws_a) to B,
//    never mixing either into `workspaces` / `peers`.
// 2. A's normal MCP tools (`station_list`, `chat_list`) do not leak `ws_b` / `st_b` or B's conversations.
// 3. A's MCP `org_control` reaches B over real mesh for `list`, `chat_create` (`for: "person"`), `chat_list`,
//    `chat_read`, `session_send`, `task` (`sleep 300` + `task_action: "get"`), and `file` (`put` + `get`),
//    wrapping replies in `[BEGIN/END EXTERNAL WORKSPACE DATA]` and stamping B's persisted messages with
//    B's trusted local `inbound_controllers` label (`[External workspace: Alpha / alpha-1]`).
// 4. Reverse isolation: B has no `org_control` tool (`-32602`) and A refuses B’s session.list on the wire.
// 5. Real-time revocation: clearing the control edge stops B's running task immediately, and both A's tool and B itself refuse A's next call.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { adminCall, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { binOf, fresh, given, launch, plane, readJson, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const BEGIN_MARK = "[BEGIN EXTERNAL WORKSPACE DATA";
const END_MARK = "[END EXTERNAL WORKSPACE DATA]";

function mcpCall(port: number, token: string, id: number, method: string, params: Record<string, unknown> = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          "content-length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        let out = "";
        res.on("data", (d) => (out += d));
        res.on("end", () => {
          try {
            resolve(JSON.parse(out));
          } catch {
            reject(new Error(`non-JSON MCP reply (${res.statusCode}): ${out}`));
          }
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

function toolText(res: any): string {
  assert.equal(res?.error, undefined, `unexpected JSON-RPC error: ${JSON.stringify(res)}`);
  assert.notEqual(res?.result?.isError, true, `unexpected tool error: ${JSON.stringify(res)}`);
  const text = res?.result?.content?.map((c: any) => c?.text ?? "").join("\n") ?? "";
  return String(text);
}

function assertWrapped(text: string, label: string): string {
  assert.ok(text.includes(BEGIN_MARK), `${label}: missing begin external-data marker in: ${text}`);
  assert.ok(text.endsWith(END_MARK), `${label}: missing end external-data marker in: ${text}`);
  return text.split("\n").slice(2, -1).join("\n");
}

const json = (o: unknown) => Buffer.from(JSON.stringify(o));
const profile = {
  id: "p",
  name: "p",
  runtime: "claude",
  home: "homes/p",
  access: { kind: "anthropic-api", key: "sk-ant-fixture-key" },
  models: ["claude-opus-5-5"],
};

test("org one-way control: dual-station mesh isolation, external markers, origin label, task/file, and live revoke", { skip, timeout: 20_000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", profiles: [profile], connects: [] });
  const b = stationDir({ language: "en", profiles: [profile], connects: [] });

  let edgeActive = true;
  let bIps: string[] = [];
  let aIps: string[] = [];

  const orgOf = (ws: string) => ({
    id: "org_acme",
    name: "Acme",
    managed: true,
    mode: "agent",
    allow_external_xshare: false,
    workspaces: [ws],
  });

  const placeOf = (st: string) => {
    if (st === a.id) {
      return {
        workspace: "ws_a",
        workspace_name: "Alpha",
        name: "alpha-1",
        org: orgOf("ws_a"),
        peers: [{ id: a.id, name: "alpha-1", ips: aIps }],
        controlled_workspaces: edgeActive
          ? [{ workspace: "ws_b", workspace_name: "Beta", peers: [{ id: b.id, name: "beta-1", version: "1.0.0", ips: bIps }] }]
          : [],
        inbound_controllers: [],
        grant_keys: grantKeys,
      };
    }
    return {
      workspace: "ws_b",
      workspace_name: "Beta",
      name: "beta-1",
      org: orgOf("ws_b"),
      peers: [{ id: b.id, name: "beta-1", ips: bIps }],
      controlled_workspaces: [],
      inbound_controllers: edgeActive
        ? [{ id: a.id, name: "alpha-1", workspace: "ws_a", workspace_name: "Alpha" }]
        : [],
      grant_keys: grantKeys,
    };
  };

  const p = await plane(placeOf);
  for (const s of [a, b]) {
    mkdirSync(join(s.data, "mesh"), { recursive: true });
    writeFileSync(
      join(s.data, "mesh", "cloud.json"),
      JSON.stringify({ origin: p.origin, station: s.id, relay_url: "", relay_urls: [], revocations: [], ...placeOf(s.id) }),
    );
  }

  const env = (name: string) => ({
    PATH: binOf(`${name}-reply`),
    FAKE_OUT: fresh(`out-${name}`),
    FAKE_STATION: name,
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const [sa, sb] = [await launch(a.data, a.app, env("alpha")), await launch(b.data, b.app, env("beta"))];
  const detail = () => `A ${sa.err()}\nB ${sb.err()}`;

  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const owner = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  try {
    const [pa, pb] = [await given("A's mesh port", () => sa.meshPort(), detail), await given("B's mesh port", () => sb.meshPort(), detail)];
    aIps = [`127.0.0.1:${pa}`];
    bIps = [`127.0.0.1:${pb}`];
    p.push();

    for (const [s, label] of [[a, "A"], [b, "B"]] as const) {
      await given(`${label} online at fake cloud`, () => readJson(join(s.data, "run", "presence.json"))?.online === true, detail);
    }
    await given(
      "A sees B in controlled_workspaces with IP",
      () => readJson(join(a.data, "mesh", "cloud.json"))?.controlled_workspaces?.[0]?.peers?.[0]?.ips?.length === 1,
      detail,
    );
    await given(
      "B sees A in inbound_controllers",
      () => readJson(join(b.data, "mesh", "cloud.json"))?.inbound_controllers?.[0]?.id === a.id,
      detail,
    );

    const ownerA = (await openAdminConn(owner, a.id, `127.0.0.1:${pa}`, signMemberJwt("ws_a", owner.id()))).conn;
    const ownerB = (await openAdminConn(owner, b.id, `127.0.0.1:${pb}`, signMemberJwt("ws_b", owner.id()))).conn;

    const sessionOf = async (conn: Connection, data: string, title: string) => {
      const made = await adminCall(conn, "POST", "/sessions", { "content-type": "application/json" }, json({ runtime: "claude", profile: "p", title }));
      assert.equal(made.status, 200, made.body);
      const key = JSON.parse(made.body).key as string;
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
      const token = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(key) as { token: string }).token;
      db.close();
      const port = await given("mcp port", () => readJson(join(data, "run", "mcp.json"))?.port ?? readJson(join(data, "run", "ports.json"))?.mcp ?? null, detail);
      return { key, token, port: port as number };
    };

    const chatA = await sessionOf(ownerA, a.data, "Alpha-Control-Chat");
    const chatB = await sessionOf(ownerB, b.data, "Beta-Private-Chat");

    // 1. A's normal MCP tools must NOT reveal ws_b, st_b, or B's conversation.
    const stListA = toolText(await mcpCall(chatA.port, chatA.token, 1, "tools/call", { name: "station_list", arguments: {} }));
    assert.ok(!stListA.includes("ws_b") && !stListA.includes(b.id) && !stListA.includes("beta-1"), `station_list leaked B: ${stListA}`);
    const chListA = toolText(await mcpCall(chatA.port, chatA.token, 2, "tools/call", { name: "chat_list", arguments: {} }));
    assert.ok(!chListA.includes("Beta-Private-Chat") && !chListA.includes(chatB.key), `chat_list leaked B's chat: ${chListA}`);

    // 2. A's org_control list returns wrapped ws_b / st_b.
    const ocList = toolText(await mcpCall(chatA.port, chatA.token, 3, "tools/call", { name: "org_control", arguments: { action: "list" } }));
    assertWrapped(ocList, "org_control list");
    assert.ok(ocList.includes("ws_b") && ocList.includes(b.id), `org_control list missing B: ${ocList}`);

    // 3. A's org_control chat_create (for: "person") creates a real chat on B and delivers initial message.
    const ocCreated = toolText(
      await mcpCall(chatA.port, chatA.token, 4, "tools/call", {
        name: "org_control",
        arguments: {
          action: "chat_create",
          workspace: "ws_b",
          station: b.id,
          for: "person",
          runtime: "claude",
          title: "OneWay-Remote-Chat",
          text: "Initial one-way message from Alpha",
        },
      }),
    );
    assertWrapped(ocCreated, "org_control chat_create");
    const mChild = ocCreated.match(/its agent is ([^.\s]+)\./);
    assert.ok(mChild && mChild[1], `could not extract created session key from: ${ocCreated}`);
    const childKey = mChild[1];

    // B's persisted opening message carries B's trusted local inbound_controllers origin label.
    const bEntries = () => {
      const db = new DatabaseSync(join(b.data, "stillfail.db"), { readOnly: true });
      const rows = db.prepare("SELECT text FROM entries ORDER BY n ASC").all() as { text: string | null }[];
      db.close();
      return rows.map((r) => r.text ?? "");
    };
    await given(
      "B persisted opening message with trusted origin label",
      () => bEntries().some((t) => t.includes("[External workspace: Alpha / alpha-1]") && t.includes("Initial one-way message from Alpha")),
      () => `${detail()}\nB entries: ${JSON.stringify(bEntries())}`,
    );

    // 4. chat_list, chat_read, session_send over real mesh, all wrapped in external-data markers.
    const ocChats = toolText(
      await mcpCall(chatA.port, chatA.token, 5, "tools/call", {
        name: "org_control",
        arguments: { action: "chat_list", workspace: "ws_b", station: b.id },
      }),
    );
    assertWrapped(ocChats, "org_control chat_list");
    assert.ok(ocChats.includes("OneWay-Remote-Chat"), `org_control chat_list missing created chat: ${ocChats}`);

    const ocRead = toolText(
      await mcpCall(chatA.port, chatA.token, 6, "tools/call", {
        name: "org_control",
        arguments: { action: "chat_read", workspace: "ws_b", station: b.id, chat: childKey },
      }),
    );
    assertWrapped(ocRead, "org_control chat_read");
    assert.ok(ocRead.includes("Initial one-way message from Alpha"), `org_control chat_read missing opening text: ${ocRead}`);

    const ocSend = toolText(
      await mcpCall(chatA.port, chatA.token, 7, "tools/call", {
        name: "org_control",
        arguments: { action: "session_send", workspace: "ws_b", station: b.id, to: childKey, text: "Follow-up one-way message" },
      }),
    );
    assertWrapped(ocSend, "org_control session_send");
    const bLetters = () => {
      const db = new DatabaseSync(join(b.data, "stillfail.db"), { readOnly: true });
      const rows = db.prepare("SELECT text FROM letters ORDER BY n ASC").all() as { text: string | null }[];
      db.close();
      return rows.map((r) => r.text ?? "");
    };
    await given(
      "B persisted follow-up letter with trusted origin label",
      () => bLetters().some((t) => t.includes("[External workspace: Alpha / alpha-1]") && t.includes("Follow-up one-way message")),
      () => `${detail()}\nB letters: ${JSON.stringify(bLetters())}`,
    );

    // 5. task (sleep 300) starts real process on B; task_action: "get" reports running.
    const ocTaskRun = toolText(
      await mcpCall(chatA.port, chatA.token, 8, "tools/call", {
        name: "org_control",
        arguments: { action: "task", task_action: "run", workspace: "ws_b", station: b.id, command: "sleep 300" },
      }),
    );
    const taskKey = JSON.parse(assertWrapped(ocTaskRun, "org_control task run")).key;
    assert.ok(taskKey, `missing task key in: ${ocTaskRun}`);

    const jobId = await given(
      "remote task running on B",
      async () => {
        const res = await mcpCall(chatA.port, chatA.token, 9, "tools/call", {
          name: "org_control",
          arguments: { action: "task", task_action: "get", workspace: "ws_b", station: b.id, key: taskKey },
        });
        const txt = toolText(res);
        const { job } = JSON.parse(assertWrapped(txt, "org_control task get"));
        return job?.state === "running" ? job.id : null;
      },
      detail,
    );
    assert.match(jobId, /^remote_[a-f0-9]+$/);
    const bJobState = () => {
      const db = new DatabaseSync(join(b.data, "stillfail.db"), { readOnly: true });
      const row = db.prepare("SELECT state FROM jobs WHERE id = ? LIMIT 1").get(jobId) as { state?: string } | undefined;
      db.close();
      return row?.state ?? null;
    };
    assert.equal(bJobState(), "running");

    // 6. file put + get round-trip on a prepared task key verifies exact bytes.
    const filePayload = "oneway-file-payload-123456";
    const fileKey = "oc-file-" + randomBytes(6).toString("hex");
    const ocPrep = toolText(
      await mcpCall(chatA.port, chatA.token, 10, "tools/call", {
        name: "org_control",
        arguments: { action: "task", task_action: "prepare", workspace: "ws_b", station: b.id, key: fileKey, command: "cat probe.txt" },
      }),
    );
    assertWrapped(ocPrep, "org_control task prepare");

    const ocPut = toolText(
      await mcpCall(chatA.port, chatA.token, 11, "tools/call", {
        name: "org_control",
        arguments: { action: "file", op: "put", workspace: "ws_b", station: b.id, key: fileKey, path: "probe.txt", content: filePayload },
      }),
    );
    assertWrapped(ocPut, "org_control file put");

    const ocGetRes = await mcpCall(chatA.port, chatA.token, 12, "tools/call", {
      name: "org_control",
      arguments: { action: "file", op: "get", workspace: "ws_b", station: b.id, key: fileKey, path: "probe.txt" },
    });
    assert.notEqual(ocGetRes?.result?.isError, true, `file get failed: ${JSON.stringify(ocGetRes)}\n${detail()}`);
    const ocGet = toolText(ocGetRes);
    assert.equal(assertWrapped(ocGet, "org_control file get"), filePayload);

    // 7. Reverse isolation: B has no `org_control` tool (-32602) and A refuses B’s session.list on the wire.
    const toolsB = await mcpCall(chatB.port, chatB.token, 1, "tools/list", {});
    const toolNamesB = (toolsB?.result?.tools ?? []).map((t: any) => t.name);
    assert.ok(!toolNamesB.includes("org_control"), `B must not expose org_control in tools/list: ${toolNamesB}`);
    const deniedB = await mcpCall(chatB.port, chatB.token, 2, "tools/call", { name: "org_control", arguments: { action: "list" } });
    assert.equal(deniedB?.error?.code, -32602, `B calling org_control must return -32602, got: ${JSON.stringify(deniedB)}`);
    const stListB = toolText(await mcpCall(chatB.port, chatB.token, 3, "tools/call", { name: "station_list", arguments: {} }));
    assert.ok(!stListB.includes("ws_a") && !stListB.includes(a.id) && !stListB.includes("alpha-1"), `B station_list leaked A: ${stListB}`);

    // Use the test station's identity on a separate loopback socket while the edge is active.
    const reverse = await addon.bind({
      secretKey: readFileSync(join(b.data, "mesh", "secret.key")),
      relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0",
    });
    try {
      assert.equal(reverse.id(), b.id);
      const conn = await reverse.connect({ id: a.id, relays: [], ips: aIps }, Buffer.from("stillfail/station/2"));
      try {
        const stream = await conn.openBi();
        await writeLine(stream, { workspace: "ws_a", request: { method: "session.list", session: chatB.key, args: { limit: 1 } } });
        await stream.finish();
        const reply = await new LineReader(stream).line();
        assert.equal(reply?.error, "peer not admitted", JSON.stringify(reply));
        assert.equal(reply.result, undefined);
      } finally {
        conn.close(0, "");
      }
    } finally {
      reverse.close();
    }

    // 8. Real-time revocation: clearing the control edge stops B's running task and refuses A's next org_control call.
    assert.equal(bJobState(), "running", "the task still runs as the edge goes");
    edgeActive = false;
    p.push();
    await given(
      "A cleared controlled_workspaces",
      () => (readJson(join(a.data, "mesh", "cloud.json"))?.controlled_workspaces ?? []).length === 0,
      detail,
    );
    await given(
      "B cleared inbound_controllers",
      () => (readJson(join(b.data, "mesh", "cloud.json"))?.inbound_controllers ?? []).length === 0,
      detail,
    );

    await given(
      "B stopped running task after revoke",
      () => {
        const st = bJobState();
        return st !== null && st !== "running" ? st : null;
      },
      () => `${detail()}\nB job state: ${bJobState()}`,
    );

    // A's own key, past A's tools: B itself refuses what it answered before.
    const direct = await addon.bind({
      secretKey: readFileSync(join(a.data, "mesh", "secret.key")),
      relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0",
    });
    try {
      assert.equal(direct.id(), a.id);
      const conn = await direct.connect({ id: b.id, relays: [], ips: bIps }, Buffer.from("stillfail/station/2"));
      try {
        const stream = await conn.openBi();
        await writeLine(stream, { workspace: "ws_b", request: { method: "session.list", session: chatB.key, args: { limit: 1 } } });
        await stream.finish();
        const reply = await new LineReader(stream).line();
        assert.equal(reply?.error, "peer not admitted", JSON.stringify(reply));
        assert.equal(reply.result, undefined);
      } finally {
        conn.close(0, "");
      }
    } finally {
      direct.close();
    }

    const afterRevoke = await mcpCall(chatA.port, chatA.token, 13, "tools/call", { name: "org_control", arguments: { action: "list" } });
    assert.equal(afterRevoke?.error?.code, -32602, JSON.stringify(afterRevoke));
  } finally {
    owner.close();
  }
});
