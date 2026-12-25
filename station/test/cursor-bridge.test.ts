// The station's Cursor program alone (assets/agents/cursor-bridge.mjs) on the fake SDK (test/fake/cursor-sdk), over what
// the SDK keeps between two processes of one agent: a run left under way by a process killed, one another process has,
// a process told to end during a turn, and the session's directory spelled another way.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const bridge = join(here, "..", "assets", "agents", "cursor-bridge.mjs");
const data = realpathSync(mkdtempSync(join(tmpdir(), "cursor-bridge-")));
const children: ChildProcess[] = [];
after(async () => {
  for (const p of children) {
    if (p.exitCode !== null || p.signalCode !== null) continue;
    const gone = once(p, "exit");
    p.kill("SIGKILL");
    await gone;
  }
  rmSync(data, { recursive: true, force: true });
});

let n = 0;
/// A session's places: its directory, what the SDK keeps, and what the fake was asked.
function place() {
  const root = join(data, `s${++n}`);
  const cwd = join(root, "work");
  mkdirSync(cwd, { recursive: true });
  const sessions = join(root, "sessions");
  const dump = join(root, "dump");
  const dumped = () => readFileSync(dump, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { root, cwd, sessions, dump, dumped, runs: () => dumped().filter((l) => l.run !== undefined) };
}
type Place = ReturnType<typeof place>;

/// A bridge process: `ask` its answer to a request, `said` the first line it says that `is` holds of, gone or to come.
function bridgeOn(at: Place, o: { flags?: string[] } = {}) {
  const child = spawn(process.execPath, [...(o.flags ?? []), bridge], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, CURSOR_API_KEY: "k", FAKE_DUMP: at.dump, STILLFAIL_CURSOR_SDK: join(here, "fake", "cursor-sdk"), STILLFAIL_CURSOR_HOME: join(at.sessions, "home"), STILLFAIL_MCP_TOKEN: "t" },
  });
  children.push(child);
  let err = "";
  child.stderr!.on("data", (d) => (err += d));
  const closed = once(child, "close");
  const lines: any[] = [];
  const waiting = new Set<() => void>();
  let over = false;
  const look = () => {
    for (const w of [...waiting]) w();
  };
  const reader = createInterface({ input: child.stdout! });
  reader.on("line", (l) => {
    lines.push(JSON.parse(l));
    look();
  });
  reader.on("close", () => {
    over = true;
    look();
  });
  const said = (is: (m: any) => boolean) =>
    new Promise<any>((resolve, reject) => {
      const w = () => {
        const m = lines.find(is);
        if (m === undefined && !over) return;
        waiting.delete(w);
        if (m !== undefined) resolve(m);
        else reject(new Error("the bridge ended without saying it"));
      };
      waiting.add(w);
      w();
    });
  let asked = 0;
  const ask = (op: string, more: object = {}) => {
    const id = `${op}:${++asked}`;
    child.stdin!.write(`${JSON.stringify({ id, op, ...more })}\n`);
    return said((m) => m.id === id);
  };
  const open = (more: object = {}) => ask("open", { cwd: at.cwd, mcpUrl: "http://127.0.0.1:1/mcp", rules: at.root, sessions: at.sessions, ...more });
  const text = (t: string) => said((m) => m.message?.type === "assistant" && m.message.message.content[0].text === t);
  const exited = once(child, "exit") as Promise<[number | null, string | null]>;
  /// What it said on stderr of its lock, once it is gone.
  const lockWords = async () => {
    await closed;
    return err.split("\n").filter((l) => l.startsWith("cursor-bridge:"));
  };
  return { child, lines, ask, open, said, text, exited, lockWords, end: () => said((m) => m.ev === "end") };
}

/// A turn under way (`prompt`) in a session of its own, its first words said.
async function working(at: Place, prompt = "hold", o: Parameters<typeof bridgeOn>[1] = {}) {
  const b = bridgeOn(at, o);
  const { session } = await b.open();
  await b.ask("prompt", { text: prompt });
  await b.text("ing");
  return { b, session };
}

describe("the Cursor program between two processes of one agent", { concurrency: true }, () => {
  test("a run left by a process killed: the next one's prompt takes its place, given once, after what was said before", async () => {
    const at = place();
    const { b, session } = await working(at);
    b.child.kill("SIGKILL");
    await b.exited;
    const next = bridgeOn(at);
    assert.equal((await next.open({ resume: session })).session, session);
    assert.equal((await next.ask("prompt", { text: "say:back", model: "m[a=b]" })).error, undefined);
    assert.equal((await next.end()).status, "finished");
    assert.deepEqual(at.runs(), [{ run: "hold", after: [] }, { run: "say:back", after: ["hold"] }]);
    const last = at.dumped().filter((l) => l.send === "say:back").at(-1);
    assert.deepEqual(last, { send: "say:back", model: { id: "m", params: [{ id: "a", value: "b" }] }, local: { force: true } });
    const prompts = readFileSync(join(at.sessions, `${session}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.type === "user").map((l) => l.text);
    assert.deepEqual(prompts, ["hold", "say:back"], "the transcript has it once");
  });

  test("a run another process has is left alone: the prompt is refused, and that turn goes on to its end", async () => {
    const at = place();
    const { b, session } = await working(at);
    const other = bridgeOn(at);
    await other.open({ resume: session });
    assert.match((await other.ask("prompt", { text: "say:mine" })).error, /already has active run/);
    assert.ok(!at.dumped().some((l) => l.local?.force === true), "never put aside");
    assert.equal((await b.ask("steer", { text: "go on" })).delivered, true);
    assert.equal((await b.end()).status, "finished");
    // That process gone, the other has the agent.
    b.child.stdin!.end();
    await b.exited;
    assert.equal((await other.ask("prompt", { text: "say:mine" })).error, undefined);
    assert.equal((await other.end()).status, "finished");
    other.child.stdin!.end();
    assert.deepEqual(await other.lockWords(), [], "a lock another process has is nothing to tell of");
  });

  test("with no lock to take (a Node with no SQLite), a run left is never replaced, and why is said once", async () => {
    const at = place();
    const { b, session } = await working(at, "hold", { flags: ["--no-experimental-sqlite"] });
    b.child.kill("SIGKILL");
    await b.exited;
    const next = bridgeOn(at, { flags: ["--no-experimental-sqlite"] });
    await next.open({ resume: session });
    for (let i = 0; i < 2; i++) assert.match((await next.ask("prompt", { text: "say:back" })).error, /already has active run/);
    assert.ok(!at.dumped().some((l) => l.local?.force === true), "never put aside");
    next.child.stdin!.end();
    const words = await next.lockWords();
    assert.equal(words.length, 1, words.join("\n"));
    assert.match(words[0]!, /no lock on the session.*node:sqlite/);
  });

  for (const how of ["its stdin closed", "SIGTERM"] as const) {
    test(`told to end during a turn (${how}): the run is cancelled in the SDK's store, what it said kept, no end of the turn said or kept`, { skip: how === "SIGTERM" && process.platform === "win32" ? "no SIGTERM to a process on Windows" : false }, async () => {
      const at = place();
      const { b, session } = await working(at);
      if (how === "SIGTERM") b.child.kill("SIGTERM");
      else b.child.stdin!.end();
      assert.deepEqual(await b.exited, [how === "SIGTERM" ? 143 : 0, null]);
      assert.ok(!b.lines.some((m) => m.ev === "end"), "a turn cut is not one a person stopped");
      const kept = readFileSync(join(at.sessions, `${session}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.deepEqual(kept.map((l) => [l.type, l.text]), [["session", undefined], ["user", "hold"], ["assistant", "waiting"]]);
      const next = bridgeOn(at);
      await next.open({ resume: session });
      assert.equal((await next.ask("prompt", { text: "say:back" })).error, undefined);
      assert.equal((await next.end()).status, "finished");
      assert.ok(!at.dumped().some((l) => l.local?.force === true), "nothing was left to put aside");
    });
  }

  test("a cancel that never answers does not keep the process", async () => {
    const at = place();
    const { b } = await working(at, "deaf");
    b.child.stdin!.end();
    assert.deepEqual(await b.exited, [0, null]);
  });

  test("a session is opened again where its directory is spelled another way, never as another directory", async () => {
    const at = place();
    const link = join(at.root, "link");
    symlinkSync(at.cwd, link, "junction");
    const first = bridgeOn(at);
    const { session } = await first.open({ cwd: link });
    await first.ask("prompt", { text: "say:one" });
    await first.end();
    first.child.stdin!.end();
    await first.exited;
    const next = bridgeOn(at);
    assert.equal((await next.open({ cwd: at.cwd, resume: session })).session, session);
    assert.equal(at.dumped().at(-1).options.local.cwd, link);
    const elsewhere = join(at.root, "elsewhere");
    mkdirSync(elsewhere);
    const moved = bridgeOn(at);
    assert.match((await moved.open({ cwd: elsewhere, resume: session })).error, /not found/);
  });
});
