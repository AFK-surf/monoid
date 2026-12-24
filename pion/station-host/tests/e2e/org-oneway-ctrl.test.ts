// Asymmetric org one-way station control end-to-end test over two real `stillfail-station-host` binaries
// (Station A in `ws_a`, Station B in `ws_b`) connected via real loopback iroh mesh and a fake cloud presence server:
// 1. Cloud pushes `controlled_workspaces` (ws_b/st_b) to A and `inbound_controllers` (st_a/ws_a) to B,
//    never mixing either into `workspaces` / `peers`.
// 2. A's normal MCP tools (`station_list`, `chat_list`) do not leak `ws_b` / `st_b` or B's conversations.
// 3. A's MCP `org_control` reaches B over real mesh for `list`, `chat_create` (`for: "person"`), `chat_list`,
//    `chat_read`, `session_send` (with an attachment), `task` (`sleep 300` + `task_action: "get"`), `file` (`put` + `get`,
//    text and a file of A's chat) and `forward`,
//    wrapping replies in `[BEGIN/END EXTERNAL WORKSPACE DATA]` and stamping B's persisted messages with
//    B's trusted local `inbound_controllers` label (`[External workspace: Alpha / alpha-1]`).
// 4. Reverse isolation: B has no `org_control` tool (`-32602`) and A refuses B’s session.list and forwards on the wire.
// 5. Real-time revocation: clearing the control edge stops B's running task immediately, and both A's tool and B itself refuse A's next call.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { LineReader, writeLine } from "./member-door.ts";
import { given, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";
import { assertWrapped, mcpCall, oneWayStations, toolText } from "./org-oneway-harness.ts";

setupRetireHarness();

test("org one-way control: dual-station mesh isolation, external markers, origin label, task/file, and live revoke", { skip, timeout: 20_000 }, async () => {
  const { a, b, detail, addon, owner, ownerA, ownerB, sessionOf, roomOf, grant, aIps, bIps } = await oneWayStations();
  const held = new Set<Socket>();
  const echo = createServer((s) => { held.add(s); s.on("error", () => {}); s.pipe(s); });

  try {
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

    // 7. A file of A's chat: put to a task there and brought back whole, and sent with a message, which names it.
    const control = async (id: number, args: Record<string, unknown>) =>
      assertWrapped(toolText(await mcpCall(chatA.port, chatA.token, id, "tools/call", { name: "org_control", arguments: { workspace: "ws_b", station: b.id, ...args } })), `org_control ${args.action}`);
    const roomA = roomOf(a.data, chatA.key);
    // (over a piece of file.get's, and no text)
    const bytes = randomBytes(1_500_000);
    writeFileSync(join(roomA, "sent.bin"), bytes);
    await control(20, { action: "file", op: "put", key: fileKey, path: "sent.bin", local: "sent.bin" });
    await control(21, { action: "file", op: "get", key: fileKey, path: "sent.bin", local: "back.bin" });
    assert.ok(readFileSync(join(roomA, "back.bin")).equals(bytes), "the file came back as it was sent");
    await control(22, { action: "session_send", to: childKey, text: "Look at the attachment", files: ["sent.bin"] });
    await given("B keeps the attachment's message", () => bLetters().some((t) => t.includes("Look at the attachment")), detail);
    // (the task's own copy is one, the attachment B took the other)
    const copies = readdirSync(b.data, { recursive: true, encoding: "utf8" }).filter((p) => p.endsWith("sent.bin"));
    assert.equal(copies.length, 2, `B keeps the task's file and the attachment: ${copies}`);
    for (const p of copies) assert.ok(readFileSync(join(b.data, p)).equals(bytes), `${p} is the bytes A sent`);

    // 8. A port of B's at A, which carries both ways; a session link naming an entry is read as it says.
    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", () => r()));
    const echoPort = (echo.address() as AddressInfo).port;
    const first = JSON.parse(await control(29, { action: "forward", port: echoPort }));
    assert.match(await control(30, { action: "forward", close: Number(first.local.split(":")[1]) }), /^Closed: /);
    assert.equal(toolText(await mcpCall(chatA.port, chatA.token, 31, "tools/call", { name: "org_control", arguments: { action: "forward" } })), "No forwarded ports.");
    const forwarded = JSON.parse(await control(23, { action: "forward", port: echoPort }));
    const at = /^127\.0\.0\.1:(\d+)$/.exec(forwarded.local)?.[1];
    assert.ok(at, JSON.stringify(forwarded));
    const line = connect(Number(at), "127.0.0.1");
    held.add(line);
    let heard = "", lineEnded = false;
    line.on("data", (d) => (heard += d)).on("close", () => (lineEnded = true)).on("error", () => {});
    line.write("over the forward");
    await given("B's port answers at A", () => heard === "over the forward", detail);
    assert.deepEqual(JSON.parse(await control(24, { action: "devices" })), { devices: [] });
    const plain = await mcpCall(chatA.port, chatA.token, 25, "tools/call", { name: "peer_forward", arguments: { station: b.id, port: echoPort } });
    assert.equal(plain?.result?.isError, true, `an ordinary forward reaches B: ${JSON.stringify(plain)}`);
    // The chat's ordinary list does not name it, nor its close touch it; org_control's own do, saying whose it is.
    const ordinary = await mcpCall(chatA.port, chatA.token, 26, "tools/call", { name: "peer_forward", arguments: {} });
    assert.equal(toolText(ordinary), "No forwarded ports.");
    const untouched = await mcpCall(chatA.port, chatA.token, 27, "tools/call", { name: "peer_forward", arguments: { close: Number(at) } });
    assert.equal(untouched?.result?.isError, true, JSON.stringify(untouched));
    const mine = JSON.parse(await control(28, { action: "forward" }));
    assert.deepEqual([mine.local, mine.workspace, mine.station_id, mine.station_state], [forwarded.local, "ws_b", b.id, "online"]);

    // 9. Reverse isolation: B has no `org_control` tool (-32602) and A refuses B’s session.list on the wire.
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
      // Nor a port of A's, in either workspace's name.
      for (const workspace of ["ws_a", "ws_b"]) {
        const status = await (async () => {
          const http = await reverse.connect({ id: a.id, relays: [], ips: aIps }, Buffer.from("stillfail/http/1"));
          try {
            const stream = await http.openBi();
            await writeLine(stream, { workspace, port: echoPort, tcp: true });
            return (await new LineReader(stream).line())?.status;
          } finally {
            http.close(0, "");
          }
        })().catch(() => "closed");
        assert.ok(status === "closed" || status === 403, `A served B a port: ${status}`);
      }
    } finally {
      reverse.close();
    }

    // 10. Real-time revocation: clearing the control edge stops B's running task, cuts the open forward and refuses A's next org_control call.
    assert.equal(bJobState(), "running", "the task still runs as the edge goes");
    await grant(false);
    await given(
      "B stopped running task after revoke",
      () => {
        const st = bJobState();
        return st !== null && st !== "running" ? st : null;
      },
      () => `${detail()}\nB job state: ${bJobState()}`,
    );

    await given("the open forward is cut after revoke", () => lineEnded, detail);
    const refused = await new Promise<string>((r) => {
      const late = connect(Number(at), "127.0.0.1");
      late.on("connect", () => (late.destroy(), r("connected"))).on("error", (e: NodeJS.ErrnoException) => r(String(e.code)));
    });
    assert.equal(refused, "ECONNREFUSED", "its port at A is closed too");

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
    for (const s of held) s.destroy();
    echo.close();
    owner.close();
  }
});
