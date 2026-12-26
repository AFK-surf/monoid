// Control channel framing, flag parsing, and handler isolation tests for src/ops/launcher.ts.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { type Server, type Socket, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { launcher } from "../src/ops/launcher.ts";
import { log } from "../src/ops/log.ts";

const yieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

async function flushTurns(predicate: () => boolean, limit = 500): Promise<void> {
  for (let i = 0; i < limit && !predicate(); i++) {
    await yieldTurn();
  }
  assert.equal(predicate(), true, "condition did not become true");
}

async function openPipe(dir: string, name: string): Promise<{
  path: string;
  lines: unknown[];
  connected: Promise<Socket>;
  close: () => Promise<void>;
}> {
  const path = join(dir, name);
  const lines: unknown[] = [];
  let peer: Socket | null = null;
  let server!: Server;
  const connected = new Promise<Socket>((resolve) => {
    server = createServer((socket) => {
      peer = socket;
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        for (let at = buf.indexOf("\n"); at >= 0; at = buf.indexOf("\n")) {
          const line = buf.slice(0, at);
          buf = buf.slice(at + 1);
          if (line !== "") lines.push(JSON.parse(line));
        }
      });
      resolve(socket);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve());
  });
  return {
    path,
    lines,
    connected,
    close: async () => {
      peer?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function restoreSignalListeners(signals: readonly NodeJS.Signals[]) {
  const before = new Map(signals.map((sig) => [sig, process.listeners(sig)]));
  return () => {
    for (const sig of signals) {
      const kept = new Set(before.get(sig) ?? []);
      for (const listener of process.listeners(sig)) {
        if (!kept.has(listener)) process.off(sig, listener as (...args: unknown[]) => void);
      }
    }
  };
}

const ALL_SIGNALS: readonly NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP", "SIGUSR1", "SIGUSR2"];

test("multi-byte UTF-8 carried payloads survive chunk boundaries without corruption", async () => {
  const dir = mkdtempSync(join(tmpdir(), "launcher-utf8-"));
  const restore = restoreSignalListeners(ALL_SIGNALS);
  const pipe = await openPipe(dir, "utf8.sock");
  try {
    const control = launcher(["run", "--launcher-pipe", pipe.path, "--launcher-carries"]);
    const peer = await pipe.connected;
    const received: Record<string, unknown>[] = [];
    control.carried((what) => received.push(what));
    let hups = 0;
    control.on("hup", () => {
      hups++;
    });

    const payload = Buffer.from(`${JSON.stringify({ op: "carried", carried: { title: "测试🚀完成" } })}\n`, "utf8");
    const splitAt = payload.indexOf(Buffer.from("测", "utf8")) + 1;
    assert.ok(splitAt > 1 && splitAt < payload.length);
    // Prefix with a hup frame and wait for it so chunk 1 is deterministically read before chunk 2 is sent.
    peer.write(Buffer.concat([Buffer.from(`${JSON.stringify({ op: "hup" })}\n`, "utf8"), payload.subarray(0, splitAt)]));
    await flushTurns(() => hups === 1);
    peer.write(payload.subarray(splitAt));

    await flushTurns(() => received.length === 1);
    assert.deepEqual(received, [{ title: "测试🚀完成" }]);
  } finally {
    await pipe.close();
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CRLF empty flush lines and CRLF-framed ops parse without unreadable-line warnings", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "launcher-crlf-"));
  const restore = restoreSignalListeners(ALL_SIGNALS);
  const warns: string[] = [];
  t.mock.method(log, "warn", (_at: string, message: string) => {
    warns.push(message);
  });
  const pipe = await openPipe(dir, "crlf.sock");
  try {
    const control = launcher(["run", "--launcher-pipe", pipe.path]);
    const peer = await pipe.connected;
    let hups = 0;
    control.on("hup", () => {
      hups++;
    });

    peer.write(`\r\n${JSON.stringify({ op: "hup" })}\r\n`);
    await flushTurns(() => hups === 1);
    assert.deepEqual(warns, [], "empty CRLF flush line must not warn as unreadable");
  } finally {
    await pipe.close();
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a throwing handler does not block later handlers on incoming ops or channel close", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "launcher-isolate-"));
  const restore = restoreSignalListeners(ALL_SIGNALS);
  const warns: string[] = [];
  t.mock.method(log, "warn", (_at: string, message: string) => {
    warns.push(message);
  });
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown) => {
    uncaught.push(err);
  };
  process.on("uncaughtException", onUncaught);
  const pipe = await openPipe(dir, "isolate.sock");
  try {
    const control = launcher(["run", "--launcher-pipe", pipe.path]);
    const peer = await pipe.connected;
    const hupRan: string[] = [];
    const stopRan: string[] = [];
    control.on("hup", () => {
      hupRan.push("first");
      throw new Error("hup handler failed");
    });
    control.on("hup", () => {
      hupRan.push("second");
    });
    control.on("stop", () => {
      stopRan.push("first");
      throw new Error("stop handler failed");
    });
    control.on("stop", () => {
      stopRan.push("second");
    });

    peer.write(`${JSON.stringify({ op: "hup" })}\n`);
    await flushTurns(() => hupRan.length >= 1);
    await yieldTurn();
    assert.deepEqual(hupRan, ["first", "second"], "second hup handler must still run");
    assert.ok(
      !warns.includes("unreadable line from the launcher"),
      "handler error must not be logged as unreadable JSON",
    );

    peer.destroy();
    await flushTurns(() => stopRan.length >= 1);
    await yieldTurn();
    assert.deepEqual(uncaught, [], "throwing stop handler on close must not escape uncaught");
    assert.deepEqual(stopRan, ["first", "second"], "second stop handler must still run on channel close");
  } finally {
    process.off("uncaughtException", onUncaught);
    await pipe.close();
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid --launcher-fds and out-of-range --launcher-ports are rejected (Pion parity)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "launcher-flags-"));
  const restore = restoreSignalListeners(ALL_SIGNALS);
  const pipe = await openPipe(dir, "flags.sock");
  try {
    for (const badFds of ["-1,-2,-3", ",,", "0,1,2", "3,3,5", "3,4,abc"]) {
      const standalone = launcher(["run", "--launcher-fds", badFds]);
      assert.equal(standalone.managed, false, `invalid --launcher-fds "${badFds}" must not enter managed mode`);
      restore();
    }
    for (const badPorts of ["70000,80000", "1,65536", ",2", "1e2,2", "0,80"]) {
      const p = await openPipe(dir, `port-${badPorts.replace(/[^a-z0-9]/gi, "_")}.sock`);
      try {
        const control = launcher(["run", "--launcher-pipe", p.path, "--launcher-ports", badPorts]);
        await p.connected;
        assert.equal(control.ports, undefined, `invalid --launcher-ports "${badPorts}" must be rejected`);
      } finally {
        await p.close();
        restore();
      }
    }
    const valid = launcher(["run", "--launcher-pipe", pipe.path, "--launcher-ports", "4760,4761"]);
    await pipe.connected;
    assert.deepEqual(valid.ports, { mcp: 4760, admin: 4761 });
  } finally {
    await pipe.close();
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("non-object carried payloads normalize to {} and throwing carried(f) still clears queued state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "launcher-carried-"));
  const restore = restoreSignalListeners(ALL_SIGNALS);
  const pipe = await openPipe(dir, "carried.sock");
  try {
    const control = launcher(["run", "--launcher-pipe", pipe.path, "--launcher-carries"]);
    const peer = await pipe.connected;

    // 1) Valid JSON primitive ("null") must not disrupt subsequent lines; array carried normalizes to {}.
    let hups = 0;
    control.on("hup", () => {
      hups++;
    });
    peer.write(`null\n${JSON.stringify({ op: "carried", carried: [1, 2] })}\n${JSON.stringify({ op: "hup" })}\n`);
    await flushTurns(() => hups === 1);

    const firstReceived: Record<string, unknown>[] = [];
    assert.throws(() => {
      control.carried((what) => {
        firstReceived.push(what);
        throw new Error("taker failed");
      });
    }, /taker failed/);
    assert.deepEqual(firstReceived, [{}], "non-object carried value must normalize to {}");

    // 2) After throwing taker, queued carried state must be cleared and not replayed.
    const secondReceived: Record<string, unknown>[] = [];
    control.carried((what) => secondReceived.push(what));
    assert.deepEqual(secondReceived, [], "queued carried state must be cleared even when first taker throws");
  } finally {
    await pipe.close();
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("non-serializable carry payload degrades cleanly without throwing or breaking later sends", async () => {
  const dir = mkdtempSync(join(tmpdir(), "launcher-say-"));
  const restore = restoreSignalListeners(ALL_SIGNALS);
  const pipe = await openPipe(dir, "say.sock");
  try {
    const control = launcher(["run", "--launcher-pipe", pipe.path, "--launcher-carries"]);
    await pipe.connected;
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    assert.doesNotThrow(() => control.carry(circular));
    control.ready("1.2.3");
    await flushTurns(() => pipe.lines.length === 1);
    assert.deepEqual(pipe.lines, [{ ready: true, version: "1.2.3" }]);
  } finally {
    await pipe.close();
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
});
