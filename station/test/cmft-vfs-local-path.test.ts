import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CMFT_VFS_MAX_RESULT_BYTES,
  CMFT_VFS_MAX_WRITE_BYTES,
  augmentCmftVfsTool,
  callCmftVfsTool,
} from "../src/comma/cmft-vfs.ts";
import { CmftConnectRuntime } from "../src/comma/cmft.ts";
import { Store } from "../src/store/store.ts";
import { RemoteMcpClient } from "../src/tools/managed-mcp-client.ts";
import type { ToolReply } from "../src/tools/mcp.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function firstText(reply: ToolReply): string {
  const item = reply.content.find((c): c is { type: "text"; text: string } => c.type === "text");
  return item ? item.text : "";
}

test("augmentCmftVfsTool adds local_path to cft_vfs_write and cft_vfs_read and leaves other tools unchanged", () => {
  const writeAug = augmentCmftVfsTool("cft_vfs_write", "Write a VFS file.", {
    type: "object",
    properties: {
      path: { type: "string" },
      content: { type: "string" },
      encoding: { type: "string" },
    },
    required: ["path", "content"],
  });
  assert.match(writeAug.description, /local_path/);
  const writeSchema = writeAug.inputSchema as Record<string, unknown>;
  const writeProps = writeSchema.properties as Record<string, unknown>;
  assert.ok(writeProps.local_path && typeof writeProps.local_path === "object");
  assert.deepEqual(writeSchema.required, ["path"]);

  const readAug = augmentCmftVfsTool("cft_vfs_read", "Read a VFS file.", {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  });
  assert.match(readAug.description, /local_path/);
  const readSchema = readAug.inputSchema as Record<string, unknown>;
  const readProps = readSchema.properties as Record<string, unknown>;
  assert.ok(readProps.local_path && typeof readProps.local_path === "object");
  assert.deepEqual(readSchema.required, ["path"]);

  const otherSchema = { type: "object", properties: { op: { type: "string" } }, required: ["op"] };
  const otherAug = augmentCmftVfsTool("cft_tool_call", "Call CFT", otherSchema);
  assert.equal(otherAug.description, "Call CFT");
  assert.deepEqual(otherAug.inputSchema, otherSchema);
});

test("callCmftVfsTool cft_vfs_write uploads relative and absolute local_path as base64 and strips local_path", async () => {
  const ws = makeTempDir("cmft-vfs-write-");
  try {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x42]);
    mkdirSync(join(ws, "shots"), { recursive: true });
    const absPath = join(ws, "shots", "ui.png");
    writeFileSync(absPath, pngBytes);

    const calls: Array<{ name: string; args: Record<string, unknown>; maxResultBytes?: number }> = [];
    const invoke = async (name: string, args: Record<string, unknown>, maxResultBytes?: number): Promise<ToolReply> => {
      calls.push({ name, args, maxResultBytes });
      return {
        content: [{ type: "text", text: JSON.stringify({ path: args.path, size: pngBytes.length, mime: "image/png" }) }],
      };
    };

    const relReply = await callCmftVfsTool("cft_vfs_write", { path: "/out/ui.png", local_path: "shots/ui.png" }, ws, invoke);
    assert.ok(!relReply.isError);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.name, "cft_vfs_write");
    assert.equal(calls[0]!.args.path, "/out/ui.png");
    assert.equal(calls[0]!.args.encoding, "base64");
    assert.equal(calls[0]!.args.content, pngBytes.toString("base64"));
    assert.equal("local_path" in calls[0]!.args, false);

    const absReply = await callCmftVfsTool("cft_vfs_write", { path: "/out/ui-abs.png", local_path: absPath }, ws, invoke);
    assert.ok(!absReply.isError);
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.args.content, pngBytes.toString("base64"));

    // Passthrough when local_path is omitted
    const passReply = await callCmftVfsTool("cft_vfs_write", { path: "/out/note.txt", content: "hello", encoding: "text" }, ws, invoke);
    assert.ok(!passReply.isError);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[2]!.args, { path: "/out/note.txt", content: "hello", encoding: "text" });
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("callCmftVfsTool cft_vfs_write validates errors before calling upstream", async () => {
  const ws = makeTempDir("cmft-vfs-write-err-");
  try {
    const dirPath = join(ws, "subdir");
    mkdirSync(dirPath);
    const bigPath = join(ws, "too-big.bin");
    writeFileSync(bigPath, Buffer.alloc(CMFT_VFS_MAX_WRITE_BYTES + 1, 0x61));

    let invoked = 0;
    const invoke = async (): Promise<ToolReply> => {
      invoked += 1;
      return { content: [{ type: "text", text: "ok" }] };
    };

    const both = await callCmftVfsTool("cft_vfs_write", { path: "/a", local_path: "x", content: "y" }, ws, invoke);
    assert.equal(both.isError, true);
    assert.match(firstText(both), /not both/);

    const missing = await callCmftVfsTool("cft_vfs_write", { path: "/a", local_path: "nope.png" }, ws, invoke);
    assert.equal(missing.isError, true);
    assert.match(firstText(missing), /not found/);

    const isDir = await callCmftVfsTool("cft_vfs_write", { path: "/a", local_path: dirPath }, ws, invoke);
    assert.equal(isDir.isError, true);
    assert.match(firstText(isDir), /not a regular file/);

    const tooBig = await callCmftVfsTool("cft_vfs_write", { path: "/a", local_path: bigPath }, ws, invoke);
    assert.equal(tooBig.isError, true);
    assert.match(firstText(tooBig), /8 MiB/);

    const nonStr = await callCmftVfsTool("cft_vfs_write", { path: "/a", local_path: 123 as unknown as string }, ws, invoke);
    assert.equal(nonStr.isError, true);
    assert.match(firstText(nonStr), /non-empty string/);

    const nul = await callCmftVfsTool("cft_vfs_write", { path: "/a", local_path: "a\0b" }, ws, invoke);
    assert.equal(nul.isError, true);
    assert.match(firstText(nul), /NUL/);

    assert.equal(invoked, 0, "validation failures must never call upstream");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("callCmftVfsTool cft_vfs_read saves binary (>256 KiB) and text files to local_path and handles errors", async () => {
  const ws = makeTempDir("cmft-vfs-read-");
  try {
    const bigBin = Buffer.alloc(350 * 1024);
    for (let i = 0; i < bigBin.length; i++) bigBin[i] = i & 0xff;
    let seenMaxBytes: number | undefined;
    let seenArgs: Record<string, unknown> | undefined;

    const invokeBig = async (_name: string, args: Record<string, unknown>, maxResultBytes?: number): Promise<ToolReply> => {
      seenArgs = args;
      seenMaxBytes = maxResultBytes;
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              path: "/vfs/big.png",
              mime: "image/png",
              size: bigBin.length,
              encoding: "base64",
              content: bigBin.toString("base64"),
              file_ref: { id: "fil_123" },
            }),
          },
        ],
      };
    };

    const reply = await callCmftVfsTool(
      "cft_vfs_read",
      { path: "/vfs/big.png", local_path: "nested/dir/big.png" },
      ws,
      invokeBig,
    );
    assert.ok(!reply.isError);
    assert.equal(seenMaxBytes, CMFT_VFS_MAX_RESULT_BYTES);
    assert.equal("local_path" in (seenArgs ?? {}), false);
    const meta = JSON.parse(firstText(reply)) as Record<string, unknown>;
    assert.equal(meta.saved, true);
    assert.equal(meta.path, "/vfs/big.png");
    assert.equal(meta.size, bigBin.length);
    assert.equal(meta.mime, "image/png");
    assert.deepEqual(meta.file_ref, { id: "fil_123" });
    assert.equal("content" in meta, false);
    const savedBytes = readFileSync(join(ws, "nested/dir/big.png"));
    assert.deepEqual(savedBytes, bigBin);

    // Text encoding
    const textReply = await callCmftVfsTool("cft_vfs_read", { path: "/vfs/readme.txt", local_path: "readme.txt" }, ws, async () => ({
      content: [{ type: "text", text: JSON.stringify({ path: "/vfs/readme.txt", mime: "text/plain", encoding: "text", content: "hello world" }) }],
    }));
    assert.ok(!textReply.isError);
    assert.equal(readFileSync(join(ws, "readme.txt"), "utf8"), "hello world");

    // Existing directory rejected before upstream call
    mkdirSync(join(ws, "existing-dir"));
    let dirCalled = 0;
    const dirReply = await callCmftVfsTool("cft_vfs_read", { path: "/vfs/a", local_path: "existing-dir" }, ws, async () => {
      dirCalled += 1;
      return { content: [{ type: "text", text: "{}" }] };
    });
    assert.equal(dirReply.isError, true);
    assert.match(firstText(dirReply), /directory/);
    assert.equal(dirCalled, 0);

    // Upstream error does not create file
    const errReply = await callCmftVfsTool("cft_vfs_read", { path: "/vfs/missing", local_path: "should-not-exist.bin" }, ws, async () => ({
      content: [{ type: "text", text: "not found" }],
      isError: true,
    }));
    assert.equal(errReply.isError, true);
    assert.equal(firstText(errReply), "not found");

    // Invalid base64 rejected
    const badB64 = await callCmftVfsTool("cft_vfs_read", { path: "/vfs/bad", local_path: "bad.bin" }, ws, async () => ({
      content: [{ type: "text", text: JSON.stringify({ path: "/vfs/bad", encoding: "base64", content: "!!!not-base64!!!" }) }],
    }));
    assert.equal(badB64.isError, true);
    assert.match(firstText(badB64), /invalid base64/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("CmftConnectRuntime + RemoteMcpClient round-trips >256 KiB binary via cft_vfs_write and cft_vfs_read local_path", async () => {
  const dir = makeTempDir("cmft-vfs-e2e-");
  const vfs = new Map<string, Buffer>();
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id?: unknown;
        method?: string;
        params?: Record<string, unknown>;
      };
      if (body.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }));
        return;
      }
      if (body.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "cft_vfs_write",
                  description: "Write file into VFS.",
                  inputSchema: {
                    type: "object",
                    properties: { path: { type: "string" }, content: { type: "string" }, encoding: { type: "string" } },
                    required: ["path", "content"],
                  },
                },
                {
                  name: "cft_vfs_read",
                  description: "Read file from VFS.",
                  inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
                },
              ],
            },
          }),
        );
        return;
      }
      if (body.method === "tools/call") {
        const toolName = String(body.params?.name ?? "");
        const args = (body.params?.arguments ?? {}) as Record<string, unknown>;
        if (toolName === "cft_vfs_write") {
          const p = String(args.path ?? "");
          const bytes = Buffer.from(String(args.content ?? ""), args.encoding === "base64" ? "base64" : "utf8");
          vfs.set(p, bytes);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                content: [{ type: "text", text: JSON.stringify({ path: p, size: bytes.length, mime: "image/png" }) }],
              },
            }),
          );
          return;
        }
        if (toolName === "cft_vfs_read") {
          const p = String(args.path ?? "");
          const bytes = vfs.get(p);
          res.writeHead(200, { "content-type": "application/json" });
          if (!bytes) {
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: { isError: true, content: [{ type: "text", text: "not found" }] },
              }),
            );
            return;
          }
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      path: p,
                      mime: "image/png",
                      size: bytes.length,
                      encoding: "base64",
                      content: bytes.toString("base64"),
                    }),
                  },
                ],
              },
            }),
          );
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;
  const store = Store.open(join(dir, "stillfail.db"));
  const fakeHub: any = {
    config: () => ({
      connects: [{ id: "comma-e2e", kind: "comma", enabled: true, bind: { runtime: "claude", model: "claude-opus-5-5", profiles: ["A"] } }],
      profiles: [{ id: "A", enabled: true, runtimes: ["claude"], models: ["claude-opus-5-5"], named: [] }],
    }),
    workspaces: () => ["ws-e2e"],
    projectsOn: () => [],
    deliver: () => {},
    unarchiveSession: () => {},
    notifySessionChanged: async () => {},
    live: { addHeldListener: () => () => {}, flushUsage: async () => {} },
  };
  const rt = new CmftConnectRuntime({
    hub: fakeHub,
    store,
    dataDir: dir,
    sendNotification: () => true,
    connectServerUrl: () => origin,
    makeClient: (name, cfg) => new RemoteMcpClient(name, cfg),
  });

  try {
    const dispatched = await rt.dispatch("comma-e2e", origin, "ws-e2e", {
      id: "msg_1",
      thread_key: "cmft:router:proj-e2e",
      text: "upload screenshot",
      outbound_mode: "mcp_only",
      context_rev: 1,
      system_instructions: "Router",
      session_mcp: {
        cft: { type: "http", url: `${origin}/mcp`, auth: "bearer", token: "tok" },
      },
    });
    const chatKey = dispatched.chat_key;
    const snap = await rt.resolveSessionToolsFor(chatKey);
    const writeTool = snap.tools.find((t) => t.name === "cft__cft_vfs_write");
    const readTool = snap.tools.find((t) => t.name === "cft__cft_vfs_read");
    assert.ok(writeTool && readTool);
    assert.match(writeTool.description, /local_path/);
    assert.match(readTool.description, /local_path/);

    // Verify `/mcp/x/<mount>` metadata (`mcpServer`/`mcpTool`) carries the augmented `local_path` schema too.
    const writeByMount = snap.tools.find((t) => t.mcpServer === "cft" && t.mcpTool === "cft_vfs_write");
    const readByMount = snap.tools.find((t) => t.mcpServer === "cft" && t.mcpTool === "cft_vfs_read");
    assert.ok(writeByMount && readByMount);
    assert.equal(writeByMount, writeTool);
    assert.equal(readByMount, readTool);
    const writeMountSchema = writeByMount.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
    const readMountSchema = readByMount.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
    assert.ok(writeMountSchema.properties?.local_path && typeof writeMountSchema.properties.local_path === "object");
    assert.deepEqual(writeMountSchema.required, ["path"]);
    assert.ok(readMountSchema.properties?.local_path && typeof readMountSchema.properties.local_path === "object");
    assert.deepEqual(readMountSchema.required, ["path"]);

    const ws = store.getSession(chatKey)!.workspace!;
    const payload = Buffer.alloc(320 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;
    writeFileSync(join(ws, "render.png"), payload);

    const wRes = await writeTool.content!(chatKey, { path: "/shots/render.png", local_path: "render.png" });
    assert.ok(!wRes.isError, firstText(wRes));
    assert.deepEqual(vfs.get("/shots/render.png"), payload);

    const rRes = await readTool.content!(chatKey, { path: "/shots/render.png", local_path: "downloaded/copy.png" });
    assert.ok(!rRes.isError, firstText(rRes));
    const rMeta = JSON.parse(firstText(rRes)) as Record<string, unknown>;
    assert.equal(rMeta.saved, true);
    assert.equal(rMeta.size, payload.length);
    assert.deepEqual(readFileSync(join(ws, "downloaded/copy.png")), payload);
  } finally {
    await rt.close();
    store.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
