// The Stop hook Antigravity CLI runs when an execution loop terminates (`stillfail-station-pion agy-stop-hook`;
// the station installs it in --gemini-dir/config/hooks.json): writes `{ fullyIdle, at }` per conversationId under
// STILLFAIL_AGY_STATE_DIR so the station knows whether an idle `agy acp` process still has background work running,
// without a subagent's Stop hook overwriting its parent's state. Always answers `{}` so it never blocks stopping.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { NO_STATION, mbStationBinary } from "./mb-harness.ts";
import { givenElsewhere } from "./prereq.ts";
import { agyHookCommand } from "./support/agents/agy-hooks.ts";

const STATION_BIN = mbStationBinary() ?? (process.env.STILLFAIL_STATION_PION || null);
const skip = givenElsewhere(STATION_BIN, NO_STATION);
const AGY_STOP_COMMAND = STATION_BIN ? agyHookCommand(STATION_BIN, "agy-stop-hook") : "";

const root = mkdtempSync(join(tmpdir(), "agy-stop-hook-"));
after(() => rmSync(root, { recursive: true, force: true }));

function runHook(input: unknown, stateDir?: string, arg = "agy-stop-hook") {
  assert.ok(STATION_BIN, NO_STATION);
  const env = { ...process.env };
  if (stateDir === undefined) delete env.STILLFAIL_AGY_STATE_DIR;
  else env.STILLFAIL_AGY_STATE_DIR = stateDir;
  const cmd = arg === "agy-stop-hook" ? AGY_STOP_COMMAND : agyHookCommand(STATION_BIN, arg);
  const shell = process.platform === "win32" ? ["cmd", ["/c", cmd]] as const : ["sh", ["-c", cmd]] as const;
  const ran = spawnSync(shell[0], shell[1], { input: typeof input === "string" ? input : JSON.stringify(input), env });
  return { status: ran.status, out: ran.stdout.toString().trim(), err: ran.stderr.toString() };
}

test("claude-tui.mjs is removed while the 3 hook .mjs shims remain for the 7-day upgrade window", () => {
  const build: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).scripts.build;
  const copied = build.split("&&").map((step) => step.trim().split(/\s+/)).find((words) => words[0] === "cp" && words.at(-1) === "dist/" && words[1] !== "-R") ?? [];
  assert.ok(!copied.includes("assets/agents/claude-tui.mjs"), `assets/agents/claude-tui.mjs must be removed from build: ${copied.join(" ")}`);
  assert.ok(!existsSync(new URL("../assets/agents/claude-tui.mjs", import.meta.url)), "assets/agents/claude-tui.mjs must be deleted");
  for (const rel of [
    "assets/agents/agy-stop-hook.mjs",
    "assets/agents/repo-rules-hook.mjs",
    "assets/agents/subagent-hook.mjs",
  ]) {
    assert.ok(copied.includes(rel), `${rel} must remain in build during the 7-day upgrade compatibility window: ${copied.join(" ")}`);
    assert.ok(existsSync(new URL(`../${rel}`, import.meta.url)), `${rel} must remain present as a 7-day compatibility shim`);
  }
});

test("records fullyIdle per conversationId without letting a subagent overwrite its parent", { skip }, () => {
  const stateDir = join(root, "per-conv");
  const parent = "11111111-1111-4111-8111-111111111111";
  const child = "22222222-2222-4222-8222-222222222222";

  assert.deepEqual(runHook({ conversationId: parent, hookEventName: "Stop", fullyIdle: false, terminationReason: "NO_TOOL_CALL" }, stateDir), { status: 0, out: "{}", err: "" });
  const parentState = JSON.parse(readFileSync(join(stateDir, `${parent}.json`), "utf8"));
  assert.equal(parentState.fullyIdle, false);
  assert.equal(typeof parentState.at, "number");

  // Subagent stopping with fullyIdle: true writes its own file and leaves the parent's holding state intact.
  assert.deepEqual(runHook({ conversationId: child, hookEventName: "Stop", fullyIdle: true, terminationReason: "NO_TOOL_CALL" }, stateDir), { status: 0, out: "{}", err: "" });
  assert.equal(JSON.parse(readFileSync(join(stateDir, `${parent}.json`), "utf8")).fullyIdle, false);
  assert.equal(JSON.parse(readFileSync(join(stateDir, `${child}.json`), "utf8")).fullyIdle, true);

  // Legacy `.mjs` path argument continues to dispatch to the native Stop hook during upgrades.
  assert.deepEqual(runHook({ conversationId: parent, hookEventName: "Stop", fullyIdle: true, terminationReason: "NO_TOOL_CALL" }, stateDir, "/opt/old/agy-stop-hook.mjs"), { status: 0, out: "{}", err: "" });
  assert.equal(JSON.parse(readFileSync(join(stateDir, `${parent}.json`), "utf8")).fullyIdle, true);
});

test("ignores unset STILLFAIL_AGY_STATE_DIR, malformed payloads, non-Stop events, missing fullyIdle, and unsafe ids", { skip }, () => {
  const stateDir = join(root, "ignored");
  assert.deepEqual(runHook({ conversationId: "abc", hookEventName: "Stop", fullyIdle: false }), { status: 0, out: "{}", err: "" });
  for (const input of [
    "",
    "not-json",
    "null",
    { conversationId: "abc", hookEventName: "PostToolUse", fullyIdle: false },
    { conversationId: "abc", hookEventName: "Stop" },
    { conversationId: "abc", hookEventName: "Stop", fullyIdle: "false" },
    { conversationId: "../escape", hookEventName: "Stop", fullyIdle: false },
    { conversationId: "", hookEventName: "Stop", fullyIdle: false },
  ]) {
    assert.deepEqual(runHook(input, stateDir), { status: 0, out: "{}", err: "" }, JSON.stringify(input));
  }
  assert.equal(existsSync(stateDir) ? readdirSync(stateDir).length : 0, 0);
});
