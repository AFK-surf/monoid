import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { platform } from "../src/platform/index.ts";
import { ColdRooms, ownPidsFromProc } from "../src/sessions/cold.ts";
import { Rig } from "./hub-fakes.ts";

test("disposing a session waits until its archive stops writing", async () => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let packs = 0;
  const cold = { isCold: async () => false, restore: () => {}, pack: async () => { packs++; started.resolve(); await release.promise; } };
  const rig = new Rig({ cold });
  let closing: Promise<void> | undefined;
  try {
    rig.store.insertSession({ key: "s", connect: "cl", runtime: "claude", profile: "cc", workspace: rig.dir,
      token: "s", createdAt: 1, lastActiveAt: 1 });
    const actor = rig.hub.actor(rig.store.getSession("s")!);
    void actor.cleanArchive();
    await started.promise;
    void actor.cleanArchive();
    let closed = false;
    closing = actor.dispose().then(() => { closed = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(closed, false, "an active archive must finish before its directory can be removed");
    release.resolve();
    await closing;
    assert.equal(packs, 1, "the archive queued behind it is skipped after the actor closes");
  } finally {
    release.resolve();
    await closing;
    await rig.close();
  }
});

test("hub shutdown finishes archive file work before removing its directory", async () => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), written = Promise.withResolvers<void>();
  let rig!: Rig;
  let began = false;
  const cold = { isCold: async () => false, restore: () => {}, pack: async () => {
    began = true; started.resolve(); await release.promise;
    try { mkdirSync(rig.dir, { recursive: true }); writeFileSync(join(rig.dir, "archive-writing"), "archive"); }
    finally { written.resolve(); }
  } };
  rig = new Rig({ cold });
  let closing: Promise<void> | undefined;
  try {
    rig.store.insertSession({ key: "s", connect: "cl", runtime: "claude", profile: "cc", workspace: rig.dir,
      token: "s", createdAt: 1, lastActiveAt: 1 });
    const actor = rig.hub.actor(rig.store.getSession("s")!);
    void actor.cleanArchive();
    await started.promise;
    let closed = false;
    closing = rig.close().then(() => { closed = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const closedBeforeWrite = closed;
    release.resolve();
    await written.promise;
    await closing;
    assert.equal(closedBeforeWrite, false);
    assert.equal(existsSync(rig.dir), false, "no archive write recreates the directory after shutdown");
  } finally {
    release.resolve();
    if (began) await written.promise;
    if (closing) await closing; else await rig.close();
    rmSync(rig.dir, { recursive: true, force: true });
  }
});

test("an archive that fails while closing does not make disposal fail", async () => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const cold = { isCold: async () => false, restore: () => {}, pack: async () => { started.resolve(); await release.promise; throw new Error("archive failed"); } };
  const rig = new Rig({ cold });
  let closing: Promise<void> | undefined;
  try {
    rig.store.insertSession({ key: "s", connect: "cl", runtime: "claude", profile: "cc", workspace: rig.dir,
      token: "s", createdAt: 1, lastActiveAt: 1 });
    const actor = rig.hub.actor(rig.store.getSession("s")!);
    void actor.cleanArchive();
    await started.promise;
    closing = actor.dispose();
    release.resolve();
    await closing;
  } finally {
    release.resolve();
    await closing;
    await rig.close();
  }
});

test("hub shutdown waits for in-flight background restores before removing its directory", async () => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), written = Promise.withResolvers<void>();
  let rig!: Rig;
  let began = false;
  const cold = {
    isCold: async () => false,
    pack: () => {},
    restore: async () => {
      began = true;
      started.resolve();
      await release.promise;
      try {
        mkdirSync(rig.dir, { recursive: true });
        writeFileSync(join(rig.dir, "restore-writing"), "restore");
      } finally {
        written.resolve();
      }
    },
  };
  rig = new Rig({ cold });
  let closing: Promise<void> | undefined;
  try {
    rig.store.insertSession({
      key: "s", connect: "cl", runtime: "claude", profile: "cc", workspace: rig.dir,
      token: "s", createdAt: 1, lastActiveAt: 1,
    });
    const { archive } = await import("../src/sessions/lifecycle.ts");
    archive(rig.hub, "s", true);
    archive(rig.hub, "s", false);
    await started.promise;
    let closed = false;
    closing = rig.close().then(() => { closed = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const closedBeforeWrite = closed;
    release.resolve();
    await written.promise;
    await closing;
    assert.equal(closedBeforeWrite, false);
    assert.equal(existsSync(rig.dir), false, "no background restore write recreates the directory after shutdown");
  } finally {
    release.resolve();
    if (began) await written.promise;
    if (closing) await closing; else await rig.close();
    rmSync(rig.dir, { recursive: true, force: true });
  }
});

test("ownPidsFromProc filters numeric directories owned by uid and rejects missing procDir", { skip: platform.os === "windows" && "no uid on Windows" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "cold-proc-"));
  const uid = process.getuid!();
  try {
    const valid = process.pid + 100000;
    for (const name of [String(valid), "0", "1", String(process.pid), "self", "abc"]) {
      mkdirSync(join(dir, name));
    }
    writeFileSync(join(dir, "12345"), "not-a-dir");
    symlinkSync(join(dir, "missing"), join(dir, "23456"));
    assert.deepEqual(await ownPidsFromProc(uid, dir), [valid]);
    assert.deepEqual(await ownPidsFromProc(uid + 1, dir), []);
    await assert.rejects(() => ownPidsFromProc(uid, join(dir, "nonexistent")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stopStrays kills a stray in workspace and spares outside processes without spawning ps on Linux", { skip: platform.os !== "linux" && "Linux /proc path" }, async () => {
  const base = mkdtempSync(join(tmpdir(), "cold-strays-"));
  const ws = join(base, "ws");
  const outside = join(base, "outside");
  const bin = join(base, "bin");
  const marker = join(base, "ps-called");
  mkdirSync(ws);
  mkdirSync(outside);
  mkdirSync(bin);
  const fakePs = join(bin, "ps");
  writeFileSync(fakePs, `#!/bin/sh\necho called > "${marker}"\nexit 1\n`);
  chmodSync(fakePs, 0o755);
  const prevPath = process.env.PATH;
  const stray = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: ws, stdio: "ignore" });
  const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: outside, stdio: "ignore" });
  try {
    process.env.PATH = `${bin}:${prevPath ?? ""}`;
    const cold = new ColdRooms(() => ({}) as any);
    const strayExit = once(stray, "exit");
    await (cold as unknown as { stopStrays(key: string, workspace: string): Promise<void> }).stopStrays("s", ws);
    const [code, signal] = await strayExit;
    assert.equal(existsSync(marker), false, "stopStrays must scan /proc directly on Linux without spawning ps");
    assert.ok(signal === "SIGTERM" || code === 0 || code === 143, `unexpected stray exit: code=${code} signal=${signal}`);
    assert.equal(bystander.exitCode, null, "process outside workspace must keep running");
    assert.equal(bystander.signalCode, null, "process outside workspace must not be signalled");
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (stray.pid && stray.exitCode === null && stray.signalCode === null) try { process.kill(stray.pid, "SIGKILL"); } catch {}
    if (bystander.pid && bystander.exitCode === null && bystander.signalCode === null) try { process.kill(bystander.pid, "SIGKILL"); } catch {}
    await Promise.allSettled([
      stray.exitCode === null && stray.signalCode === null ? once(stray, "exit") : Promise.resolve(),
      bystander.exitCode === null && bystander.signalCode === null ? once(bystander, "exit") : Promise.resolve(),
    ]);
    rmSync(base, { recursive: true, force: true });
  }
});
