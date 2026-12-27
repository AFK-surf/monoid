// A session's workspace put away as the station does it once a chat is archived: `workspace.tar.zst` in its room (the
// directory the workspace is in), made by the reader program (`--builder packed`, its `workspace.pack`), with an empty
// workspace left in place; and the room's own lock (`archive.lock`), which whoever packs or restores holds.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { type Endpoints, loadAddon } from "../../../../station/test/support/mesh/endpoint.ts";

/// The room of a session's workspace.
export function roomOf(workspace: string): string {
  assert.equal(basename(workspace), "workspace", `a session's own workspace: ${workspace}`);
  return dirname(workspace);
}

export const workspaceArchive = (room: string) => join(room, "workspace.tar.zst");

/// `f` run with the room's lock held: the same lock on the same file as the station's.
export async function withLock<T>(room: string, f: () => T | Promise<T>): Promise<T> {
  const addon = loadAddon<Endpoints & { fileLock(path: string): Promise<{ release(): void }> }>([process.env.STILLFAIL_MESH_NATIVE]);
  const lock = await addon.fileLock(join(room, "archive.lock"));
  try {
    return await f();
  } finally {
    lock.release();
  }
}

/// One ask of the reader program, which ends once its input does.
async function packed(ask: Record<string, unknown>): Promise<void> {
  const reader = process.env.STILLFAIL_PION_READER;
  assert.ok(reader, "the station's reader is given (STILLFAIL_PION_READER)");
  const child = spawn(reader, ["--builder", "packed", "--shell-dir", tmpdir()], { stdio: ["pipe", "pipe", "pipe"] });
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  const said: string[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => said.push(line));
  const ended = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  child.stdin.end(`${JSON.stringify({ ...ask, id: 1 })}\n`);
  const code = await ended;
  const why = `${ask.op}: ${JSON.stringify(said)} (exit ${code}) ${err}`;
  const answers = said.map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return assert.fail(`the reader said what is no JSON: ${why}`);
    }
  });
  const answer = answers.find((m) => m?.id === 1);
  assert.ok(answer !== undefined && answer.error === undefined, why);
}

/// The room's workspace put away. The caller holds the room's lock.
export async function packWorkspace(room: string): Promise<void> {
  const workspace = join(room, "workspace");
  const archive = workspaceArchive(room);
  assert.equal(existsSync(archive), false, "not packed before");
  // (no git worktree is in it: none to name)
  writeFileSync(join(room, "workspace-locks.json"), "[]");
  await packed({ op: "workspace.pack", dir: workspace, out: `${archive}.writing` });
  renameSync(`${archive}.writing`, archive);
  const retiring = join(room, "workspace.retiring");
  renameSync(workspace, retiring);
  mkdirSync(workspace);
  rmSync(retiring, { recursive: true });
}
