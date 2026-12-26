// Lifecycle and wire-framing tests for `src/agents/runner.ts` and `src/agents/process.ts`:
// malformed ready/socket frames, frame size bounds, line-handler rejection resilience, and `ackedOffset` cleanup.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { ackedOffset } from "../src/agents/process.ts";
import { RunnerConnection, type RunnerInfo, startRunner } from "../src/agents/runner.ts";
import { platform } from "../src/platform/index.ts";
import { tempDir } from "./temp-dir.ts";

function sockPath(dir: string, name: string): string {
  return platform.os === "windows" ? `\\\\.\\pipe\\${basename(dir)}-${name}` : join(dir, `${name}.sock`);
}

function fakeInfo(socket: string): RunnerInfo {
  return { id: "wire-test", runner: 0, pid: 0, pgid: 0, startedAt: 0, program: "", args: [], socket };
}

test(
  "startRunner skips malformed or non-ready brace lines and rejects cleanly on corrupt stdout",
  { skip: platform.os === "windows" && "POSIX fake runner script" },
  async (t) => {
    const dir = tempDir(join(tmpdir(), "runner-ready-"));
    const data = join(dir, "data");
    mkdirSync(data, { recursive: true });
    const savedRunner = process.env.STILLFAIL_RUNNER;
    t.after(() => {
      if (savedRunner === undefined) delete process.env.STILLFAIL_RUNNER;
      else process.env.STILLFAIL_RUNNER = savedRunner;
      rmSync(dir, { recursive: true, force: true });
    });

    const makeFakeRunner = (name: string, body: string): string => {
      const script = join(dir, `${name}.mjs`);
      const bin = join(dir, name);
      writeFileSync(script, body);
      writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
      chmodSync(bin, 0o755);
      return bin;
    };

    // (a) Corrupt `{...` line followed by non-zero exit must reject cleanly instead of throwing uncaught SyntaxError.
    process.env.STILLFAIL_RUNNER = makeFakeRunner(
      "corrupt-runner",
      'process.stdout.write("{corrupt-json\\n"); process.exit(1);\n',
    );
    await assert.rejects(
      () => startRunner(data, "bad-1", "/bin/sh", ["-c", "true"], process.env, dir),
      /the runner did not start: \{corrupt-json/,
    );

    // (b) Corrupt `{...` line and non-ready JSON line before a valid ready line must still resolve the ready frame.
    const validReady = JSON.stringify({
      ready: true,
      id: "ok-1",
      runner: 123,
      pid: 456,
      pgid: 456,
      startedAt: 1000,
      program: "/bin/sh",
      args: [],
      socket: join(dir, "fake.sock"),
    });
    process.env.STILLFAIL_RUNNER = makeFakeRunner(
      "noisy-runner",
      `process.stdout.write("{not-json\\n{\\"other\\":1}\\n" + ${JSON.stringify(validReady)} + "\\n"); process.exit(0);\n`,
    );
    const info = await startRunner(data, "ok-1", "/bin/sh", ["-c", "true"], process.env, dir);
    assert.equal(info.id, "ok-1");
    assert.equal(info.runner, 123);

    // (c) Oversized stdout without a ready line must fail cleanly.
    process.env.STILLFAIL_RUNNER = makeFakeRunner(
      "huge-runner",
      'process.stdout.write("x".repeat((1 << 20) + 128), () => process.exit(1));\n',
    );
    await assert.rejects(
      () => startRunner(data, "huge-1", "/bin/sh", ["-c", "true"], process.env, dir),
      /oversized runner ready frame/,
    );
  },
);

test("RunnerConnection closes cleanly on malformed, invalid, or oversized wire frames without crashing", async (t) => {
  const dir = tempDir(join(tmpdir(), "runner-wire-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const cases: { name: string; payload: string }[] = [
    { name: "malformed JSON", payload: "{not-json\n" },
    { name: "null JSON", payload: "null\n" },
    { name: "unknown stream", payload: `${JSON.stringify({ op: "out", stream: "bogus", at: 0, data: Buffer.from("hi\n").toString("base64") })}\n` },
    { name: "invalid offset and data", payload: `${JSON.stringify({ op: "out", stream: "out", at: -1, data: 123 })}\n` },
    { name: "oversized incomplete frame", payload: "a".repeat((1 << 20) + 64) },
  ];

  for (let i = 0; i < cases.length; i++) {
    const tc = cases[i]!;
    const path = sockPath(dir, `bad-${i}`);
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.once("data", () => {
        socket.write(tc.payload);
      });
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    let conn: RunnerConnection | null = null;
    try {
      conn = new RunnerConnection(fakeInfo(path), () => {});
      assert.equal(await conn.opened, true, tc.name);
      await conn.closed;
    } finally {
      void conn?.detach();
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});

test("RunnerConnection survives line handler rejections without unhandledRejection, skips ack on failed line, and still delivers exit", async (t) => {
  const dir = tempDir(join(tmpdir(), "runner-queue-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = sockPath(dir, "queue");

  const acks: { out: number; err: number }[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let carry = "";
    let sent = false;
    socket.on("data", (chunk) => {
      carry += chunk.toString("utf8");
      for (let i = carry.indexOf("\n"); i >= 0; i = carry.indexOf("\n")) {
        const msg = JSON.parse(carry.slice(0, i));
        carry = carry.slice(i + 1);
        if (msg.op === "attach" && !sent) {
          sent = true;
          const out1 = Buffer.from("boom\n").toString("base64");
          const out2 = Buffer.from("after\n").toString("base64");
          socket.write(
            `${JSON.stringify({ op: "out", stream: "out", at: 0, data: out1 })}\n` +
              `${JSON.stringify({ op: "out", stream: "out", at: 5, data: out2 })}\n` +
              `${JSON.stringify({ op: "exit", code: 0, signal: null })}\n`,
          );
        } else if (msg.op === "ack") {
          acks.push({ out: msg.out, err: msg.err });
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  t.after(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const unhandled: unknown[] = [];
  let sawUnhandled!: () => void;
  const unhandledSeen = new Promise<void>((resolve) => {
    sawUnhandled = resolve;
  });
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
    sawUnhandled();
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const seen: string[] = [];
  const conn = new RunnerConnection(fakeInfo(path), async (_stream, text) => {
    if (text === "boom") throw new Error("boom handler failure");
    seen.push(text);
  });
  t.after(() => void conn.detach());

  const outcome = await Promise.race([
    conn.exited.then((exit) => ({ kind: "exited" as const, exit })),
    unhandledSeen.then(() => ({ kind: "unhandled" as const })),
  ]);

  assert.equal(unhandled.length, 0, "line handler rejection must not emit unhandledRejection");
  assert.equal(outcome.kind, "exited", "conn.exited must still resolve after a line handler failure");
  assert.deepEqual(outcome.exit, { code: 0, signal: null });
  assert.deepEqual(seen, ["after"]);
  conn.done();
  await conn.closed;
  assert.deepEqual(acks, [{ out: 11, err: 0 }], "failed line must not be acknowledged, later line must be");
});

test("ackedOffset handles malformed frames, invalid offsets, and oversized frames without crashing or leaking timers", async (t) => {
  const dir = tempDir(join(tmpdir(), "runner-acked-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outFile = join(dir, "out");
  writeFileSync(outFile, "hello");

  const runCase = async (name: string, payload: string, expected: { at: number; keep: number | null }) => {
    const path = sockPath(dir, name);
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.once("data", () => {
        socket.write(payload);
      });
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    let armed = 0;
    let cancelled = 0;
    try {
      const result = await ackedOffset(fakeInfo(path), outFile, {
        after() {
          armed++;
          return () => {
            cancelled++;
          };
        },
      });
      assert.deepEqual(result, expected, name);
      assert.equal(cancelled, armed, `${name}: quiet timer must be cancelled`);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };

  await runCase("corrupt", "{bad-json\n", { at: 5, keep: null });
  await runCase("null-frame", "null\n", { at: 5, keep: null });
  await runCase(
    "bad-out-then-attached",
    `${JSON.stringify({ op: "out", stream: "out" })}\n${JSON.stringify({ op: "attached", out: 12, keep: 4 })}\n`,
    { at: 12, keep: 4 },
  );
  await runCase("oversized", "z".repeat((1 << 20) + 64), { at: 5, keep: null });
});
