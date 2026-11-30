// External Antigravity libraries are read-only, including when a writer still has a WAL open.
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { agyConversations } from "../src/agents/agy.ts";
import { agyMachineRoot } from "../src/read/machine.ts";
import { MbReader, mbReaderBinary, type Answer } from "../src/read/mb-reader.ts";
import { withAgyMachineFiles } from "../src/sessions/agy-machine.ts";
import { Store } from "../src/store/store.ts";

const id = "aaaaaaaa-0000-4000-8000-000000000001";
const input = [
  { type: "USER_INPUT", content: "<USER_REQUEST>old question</USER_REQUEST>\nprivate metadata", created_at: "2026-10-01T00:00:00Z" },
  { type: "TOOL_RESULT", content: "private tool output" },
  { type: "PLANNER_RESPONSE", content: "old answer", thinking: "private reasoning" },
];

function library(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agy-machine-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gemini = join(root, "gemini");
  const product = join(gemini, "antigravity");
  const source = join(product, "conversations", id + ".db");
  const log = join(product, "brain", id, ".system_generated", "logs", "transcript.jsonl");
  mkdirSync(dirname(log), { recursive: true });
  mkdirSync(dirname(source), { recursive: true });
  writeFileSync(log, input.map(m => JSON.stringify(m)).join("\n") + "\n");
  const db = new DatabaseSync(source);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE trajectory_meta(cascade_id TEXT, trajectory_id TEXT)");
  db.prepare("INSERT INTO trajectory_meta VALUES (?, ?)").run(id, id);
  return { root, gemini, source, log, db };
}

test("only an owner in the home workspace can request the external Antigravity library", () => {
  assert.ok(agyMachineRoot({ role: "owner", home: true }).agyRoot);
  for (const viewer of [{ role: "owner", home: false }, { role: "owner" }, { role: "admin", home: true }, { role: "member", home: true }])
    assert.deepEqual(agyMachineRoot(viewer), {});
});

test("import includes live WAL state, filters chat history and preserves occupied files", async t => {
  const { root, source, log, db } = library(t);
  const home = join(root, "profile");
  const native = join(agyConversations(home), id + ".db");
  const words = join(home, "agy", "sessions", id + ".jsonl");
  const sources = [source, source + "-wal", log];
  const before = sources.map(path => readFileSync(path));
  try {
    await assert.rejects(withAgyMachineFiles(id, source, home, async () => { throw Error("store failed"); }, () => false), /store failed/);
    assert.equal(existsSync(native), false);
    assert.equal(existsSync(words), false);
    let registered = false;
    await withAgyMachineFiles(id, source, home, async path => {
      const copied = new DatabaseSync(native, { readOnly: true });
      try { assert.equal(copied.prepare("SELECT cascade_id FROM trajectory_meta").get()?.cascade_id, id); }
      finally { copied.close(); }
      assert.equal(path, words);
      assert.deepEqual(readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line)),
        [{ type: "user", text: "old question", time: Date.parse(input[0]!.created_at!) }, { type: "assistant", text: "old answer" }]);
      registered = true;
    }, () => registered);
    writeFileSync(words, "continued in this profile");
    const keep = readFileSync(native);
    await assert.rejects(withAgyMachineFiles(id, source, home, async () => assert.fail("already using this ID"), () => false), /already (?:has|using)/);
    assert.deepEqual(readFileSync(native), keep);
    assert.equal(readFileSync(words, "utf8"), "continued in this profile");
    assert.deepEqual(sources.map(path => readFileSync(path)), before);
  } finally { db.close(); }
});

test("station build bundles the snapshot helper", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(pkg.scripts.build, /assets\/agents\/agy-machine-snapshot\.mjs/);
});

test("in-progress Antigravity journal refuses import cleanly without leaking local paths", async t => {
  const { root, source, db } = library(t);
  db.close();
  writeFileSync(source + "-journal", "active");
  const home = join(root, "profile");
  await assert.rejects(
    withAgyMachineFiles(id, source, home, async () => assert.fail("should not commit"), () => false),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message, "Antigravity is updating this conversation. Finish the turn and import it again.");
      assert.doesNotMatch(err.message, /Command failed|agy-machine-snapshot/);
      return true;
    },
  );
  assert.equal(existsSync(join(agyConversations(home), ".machine-import-" + id)), false);
});

const binary = mbReaderBinary();
test("the native picker lists Claude Code, Codex and paired Antigravity conversations together for an authorized root", { skip: !binary }, async t => {
  const { root, gemini, source, db } = library(t);
  db.close();
  const store = Store.open(join(root, "stillfail.db"), join(root, "archive"));
  const reader = new MbReader(binary!, root);
  const roots = { claude: join(root, "claude"), codex: join(root, "codex") };
  const claudeId = "11111111-0000-4000-8000-000000000010";
  const codexId = "22222222-0000-4000-8000-000000000020";
  mkdirSync(join(roots.claude, "proj"), { recursive: true });
  writeFileSync(join(roots.claude, "proj", claudeId + ".jsonl"), JSON.stringify({ type: "user", cwd: root, message: { content: "claude task" } }) + "\n");
  mkdirSync(join(roots.codex, "2026", "10", "01"), { recursive: true });
  writeFileSync(join(roots.codex, "2026", "10", "01", `rollout-2026-10-01T00-00-00-${codexId}.jsonl`), [
    { type: "session_meta", payload: { id: codexId, cwd: root } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "codex task" }] } },
  ].map(r => JSON.stringify(r)).join("\n") + "\n");
  let next = 0;
  const read = async (op: string, args: object) => {
    const result = once(reader, "message");
    reader.postMessage({ id: ++next, op, args: { ...args, roots }, lang: "en", names: [], processes: [], clientKeys: [] });
    const [answer] = await result as [Answer];
    if (answer.error) throw Object.assign(new Error(answer.error), { status: answer.status });
    return JSON.parse(answer.body?.toString() ?? answer.text!);
  };
  const all = async (args: object) => (await read("machineSessions", args)).sessions as { runtime: string; id: string; path?: string }[];
  try {
    await once(reader, "message"); // ready
    const missing = "bbbbbbbb-0000-4000-8000-000000000002";
    writeFileSync(join(dirname(source), missing + ".db"), "no transcript");
    if (process.platform !== "win32") symlinkSync(source, join(dirname(source), "cccccccc-0000-4000-8000-000000000003.db"));
    // Without agyRoot, Claude Code and Codex still appear while external Antigravity sessions stay hidden.
    const withoutAgy = await all({});
    assert.deepEqual(withoutAgy.map(s => s.runtime).sort(), ["claude", "codex"]);
    // With agyRoot, all three runtimes appear together without leaking disk paths.
    const withAgy = await all({ agyRoot: gemini });
    assert.deepEqual(withAgy.map(s => s.runtime).sort(), ["agy", "claude", "codex"]);
    const agyRows = withAgy.filter(s => s.runtime === "agy");
    assert.deepEqual(agyRows.map(s => s.id), [id]);
    assert.equal(agyRows[0]!.path, undefined);
    const args = { runtime: "agy", id, lang: "en" };
    await assert.rejects(read("machineSession", args), { status: 404 });
    const preview = await read("machineSession", { ...args, agyRoot: gemini });
    assert.deepEqual(preview.said.map((m: { text: string }) => m.text), ["old question", "old answer"]);
    assert.equal(preview.total, 2);
    await assert.rejects(read("machineSession", { ...args, id: "../" + id, agyRoot: gemini }), { status: 404 });
  } finally { await reader.terminate(); store.close(); }
});
