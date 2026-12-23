// The CLI a desktop app brings, found where no PATH has one (agents/desktop-apps.ts), on made-up machines; run for real
// from a path with spaces.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { BUILDS_MOST, compareVersions, type DesktopDeps, machineDeps, resolveCommandOrDesktop, resolveDesktopCli, VERSIONS_MOST } from "../src/agents/desktop-apps.ts";
import { platform, WINDOWS } from "../src/platform/index.ts";

/// A machine with `files`, each of which runs.
function disk(os: string, files: string[]): DesktopDeps & { asked: string[] } {
  const sep = os === "windows" ? "\\" : "/";
  const asked: string[] = [];
  return {
    os,
    asked,
    list: async (dir) => [...new Set(files.filter((f) => f.startsWith(dir + sep)).map((f) => f.slice(dir.length + 1).split(sep)[0]!))],
    runs: async (path) => { asked.push(path); return files.includes(path); },
  };
}

const HOME = "/Users/lin";
const CODEX = "/Applications/Codex.app/Contents/Resources/codex";
const CLAUDE = `${HOME}/Library/Application Support/Claude/claude-code`;
const CLAUDE_3P = `${HOME}/Library/Application Support/Claude-3p/claude-code`;
const BIN = "claude.app/Contents/MacOS/claude";
const mac = (runtime: "claude" | "codex", files: string[]) => resolveDesktopCli(runtime, { HOME }, disk("macos", files));

test("macOS: Codex.app of the machine, then of the user", async () => {
  assert.equal(await mac("codex", [HOME + CODEX, CODEX]), CODEX);
  assert.equal(await mac("codex", [HOME + CODEX]), HOME + CODEX);
  assert.equal(await mac("codex", ["/Applications/Codex.app/Contents/Info.plist"]), null);
  assert.equal(await mac("codex", [`${HOME}/.codex/sessions/a.jsonl`]), null);
});

test("macOS: Claude Desktop's newest version by number, either layout", async () => {
  const nested = `${CLAUDE}/2.1.12/8f3a/${BIN}`;
  const flat = `${CLAUDE}/2.1.4/claude`;
  assert.equal(await mac("claude", [flat, nested]), nested);
  assert.equal(await mac("claude", [`${CLAUDE}/2.1.4/8f3a/${BIN}`, `${CLAUDE}/2.1.12/claude`]), `${CLAUDE}/2.1.12/claude`);
  assert.equal(await mac("claude", [flat, `${CLAUDE}/.DS_Store`]), flat);
  assert.equal(await mac("claude", [flat, `${CLAUDE}/2.1.12/8f3a/claude.app/Contents/Info.plist`]), flat);
  assert.equal(await mac("claude", [`${CLAUDE}/2.1.12/8f3a/deeper/${BIN}`]), null);
  assert.equal(await mac("claude", [`${HOME}/.claude/projects/p/a.jsonl`]), null);
  assert.equal(await mac("claude", [`${CLAUDE_3P}/2.2.0/8f3a/${BIN}`]), `${CLAUDE_3P}/2.2.0/8f3a/${BIN}`);
  assert.equal(await mac("claude", [`${CLAUDE_3P}/2.2.0/8f3a/${BIN}`, flat]), flat);
});

test("Windows: the places its environment names, in whatever case", async () => {
  const env = { LocalAppData: "C:\\Users\\林 a\\AppData\\Local", APPDATA: "C:\\Users\\林 a\\AppData\\Roaming" };
  const codex = `${env.LocalAppData}\\Programs\\OpenAI\\Codex\\bin\\codex.exe`;
  const claude = `${env.APPDATA}\\Claude\\claude-code`;
  const other = `${env.APPDATA}\\Claude-3p\\claude-code\\3.0.0\\claude.exe`;
  assert.equal(await resolveDesktopCli("codex", env, disk("windows", [codex])), codex);
  assert.equal(await resolveDesktopCli("claude", env, disk("windows", [`${claude}\\2.1.4\\claude.exe`, `${claude}\\2.1.12\\claude.exe`, other])), `${claude}\\2.1.12\\claude.exe`);
  assert.equal(await resolveDesktopCli("claude", env, disk("windows", [other])), other);
  const none = disk("windows", [codex, other]);
  assert.equal(await resolveDesktopCli("codex", {}, none), null);
  assert.equal(await resolveDesktopCli("claude", {}, none), null);
  assert.deepEqual(none.asked, []);
});

test("Linux, and a Mac's environment without a home: nothing looked at", async () => {
  const linux = disk("linux", [CODEX, `${CLAUDE}/2.1.12/claude`]);
  assert.equal(await resolveDesktopCli("codex", { HOME }, linux), null);
  assert.equal(await resolveDesktopCli("claude", { HOME }, linux), null);
  assert.equal(await resolveCommandOrDesktop("claude", { HOME, PATH: "" }, linux), "claude");
  const homeless = disk("macos", [`${CLAUDE}/2.1.12/claude`]);
  assert.equal(await resolveDesktopCli("claude", {}, homeless), null);
  assert.deepEqual([...linux.asked, ...homeless.asked], []);
});

test("the versions and builds looked at are bounded, the newest first", async () => {
  const names = Array.from({ length: 500 }, (_, i) => `2.1.${i}`);
  const asked: string[] = [];
  assert.equal(await resolveDesktopCli("claude", { HOME }, { os: "macos", list: async () => names, runs: async (p) => { asked.push(p); return false; } }), null);
  assert.equal(asked.length, 2 * VERSIONS_MOST * (BUILDS_MOST + 1));
  assert.ok(asked[0]!.startsWith(`${CLAUDE}/2.1.499/2.1.499/`));
  assert.ok(compareVersions("2.1", "2.1.0") < 0 && compareVersions("2.1.007", "2.1.7") === 0 && compareVersions("tmp", "0.1") < 0);
  assert.ok(compareVersions("2.1.99999999999999999999", "2.1.100000000000000000000") < 0);
});

test("a command on PATH wins, one that is a path or another runtime's is left, PATH is not changed", { skip: WINDOWS && "stand-ins are sh scripts" }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "stillfail desktop "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const app = disk("macos", [CODEX]);
  // (no SHELL and a HOME not the user's: no login shell is asked for its PATH)
  const env = { HOME: root, PATH: bin };
  assert.equal(await resolveCommandOrDesktop("codex", env, app), CODEX);
  assert.equal(await resolveCommandOrDesktop("claude", env, app), "claude");
  assert.equal(await resolveCommandOrDesktop("/opt/codex", env, app), "/opt/codex");
  assert.equal(await resolveCommandOrDesktop("agy", env, app), "agy");
  assert.deepEqual(env, { HOME: root, PATH: bin });
  writeFileSync(join(bin, "codex"), "#!/bin/sh\n", { mode: 0o755 });
  app.asked.length = 0;
  assert.equal(await resolveCommandOrDesktop("codex", env, app), "codex");
  assert.deepEqual(app.asked, []);
});

test("a real file: only one with its x bit is taken, and it runs from a path with spaces", { skip: WINDOWS && "POSIX modes" }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "sf desktop "));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "Library/Application Support/Claude/claude-code");
  const [newer, older, folder] = [join(root, "2.1.12/claude"), join(root, "2.1.4/claude"), join(root, "2.1.13/claude")];
  mkdirSync(folder, { recursive: true });
  for (const p of [newer, older]) {
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, '#!/bin/sh\necho "$1 $PATH"\n', { mode: 0o755 });
  }
  chmodSync(newer, 0o644);
  // (this machine's own reading of the disk, as on a Mac)
  const deps = { ...machineDeps, os: "macos" };
  assert.equal(await resolveDesktopCli("claude", { HOME: home }, deps), older);
  chmodSync(newer, 0o755);
  const found = await resolveDesktopCli("claude", { HOME: home }, deps);
  assert.equal(found, newer);
  const r = await platform.runnableSoon(found!, ["auth"], { PATH: "/usr/bin:/bin" });
  assert.deepEqual(r, { file: newer, args: ["auth"] });
  assert.equal((await promisify(execFile)(r.file, r.args, { env: { PATH: "/usr/bin:/bin" } })).stdout, "auth /usr/bin:/bin\n");
});
