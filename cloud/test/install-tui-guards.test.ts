import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TUI_PLATFORMS } from "../../shared/release-signed.ts";
import { tr } from "../src/i18n.ts";
import { tuiInstallScript } from "../src/install-tui.ts";

function buildArchive(dir: string, version: string, scriptBody: string) {
  const tar = join(dir, "monoid-tui.tar.gz");
  writeFileSync(join(dir, "monoid-tui"), scriptBody, { mode: 0o755 });
  execFileSync("tar", ["-czf", tar, "-C", dir, "monoid-tui"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const bytes = readFileSync(tar);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const build = Number(version.split(".")[2]);
  const builds = Object.fromEntries(
    TUI_PLATFORMS.map((p) => [p, { file: `tui/monoid-tui-${version}-${sha256.slice(0, 16)}-${p}.tar.gz`, sha256, size: bytes.length }]),
  );
  const payload = Buffer.from(JSON.stringify({ kind: "monoid-tui-release", version, build, commit: "1".repeat(40), builds }));
  const feedObj = { version, build, commit: "1".repeat(40), release: payload.toString("base64") };
  return { bytes, builds, feedObj, platformFile: builds["linux-x64"]!.file };
}

function makeFakeUname(dir: string): string {
  const fakeBin = join(dir, "fakebin");
  execFileSync("mkdir", ["-p", fakeBin]);
  const uname = join(fakeBin, "uname");
  writeFileSync(uname, "#!/bin/sh\ncase \"$1\" in -s) echo Linux;; -m) echo x86_64;; -sm) echo 'Linux x86_64';; esac\n");
  chmodSync(uname, 0o755);
  return fakeBin;
}

function runScript(script: string, env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", ["-s"], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code: number | null) => resolve({ code: code ?? -1, stdout, stderr }));
    child.stdin.end(script);
  });
}

async function startFeedServer(
  t: test.TestContext,
  handler: (url: string) => { status: number; body: string | Buffer; contentType?: string },
): Promise<{ origin: string; requested: string[] }> {
  const requested: string[] = [];
  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    requested.push(url);
    const ans = handler(url);
    res.writeHead(ans.status, {
      "content-type": ans.contentType ?? "application/octet-stream",
      "content-length": String(Buffer.byteLength(ans.body)),
    });
    res.end(ans.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, requested };
}

test("tuiInstallScript rejects a binary whose --version exits non-zero even after printing the expected version", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "install-tui-guards-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fakeBin = makeFakeUname(dir);
  const installDir = join(dir, "bin");
  execFileSync("mkdir", ["-p", installDir]);
  const existing = join(installDir, "monoid-tui");
  writeFileSync(existing, "#!/bin/sh\n# previous working binary\n", { mode: 0o755 });

  const version = "0.1.70";
  const artifact = buildArchive(dir, version, `#!/bin/sh\nprintf 'monoid-tui ${version}\\n'\nexit 1\n`);
  const { origin } = await startFeedServer(t, (url) => {
    if (url === "/releases/tui/latest.json") return { status: 200, body: JSON.stringify(artifact.feedObj), contentType: "application/json" };
    if (url === `/releases/${artifact.platformFile}`) return { status: 200, body: artifact.bytes };
    return { status: 404, body: "not found" };
  });

  const script = tuiInstallScript(origin, "stable", "en");
  const res = await runScript(script, {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    MONOID_TUI_INSTALL_DIR: installDir,
  });

  assert.notEqual(res.code, 0, "binary crashing after printing version must fail install");
  assert.match(res.stderr, new RegExp(tr("en", "cloud.install.tui.cannotRun").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(readFileSync(existing, "utf8"), "#!/bin/sh\n# previous working binary\n");
  assert.deepEqual(readdirSync(installDir), ["monoid-tui"]);
});

test("tuiInstallScript normalizes trailing slashes in install_dir and matches PATH entries with trailing slashes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "install-tui-guards-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fakeBin = makeFakeUname(dir);
  const installDir = join(dir, "mybin");
  const version = "0.1.71";
  const artifact = buildArchive(dir, version, `#!/bin/sh\n[ "$1" = --version ] && printf 'monoid-tui ${version}\\n'\n`);
  const { origin } = await startFeedServer(t, (url) => {
    if (url === "/releases/tui/latest.json") return { status: 200, body: JSON.stringify(artifact.feedObj), contentType: "application/json" };
    if (url === `/releases/${artifact.platformFile}`) return { status: 200, body: artifact.bytes };
    return { status: 404, body: "not found" };
  });

  const script = tuiInstallScript(origin, "stable", "en");
  const hintPrefix = tr("en", "cloud.install.tui.pathHint", { dir: "__DIR__" }).split("__DIR__")[0]!;

  // 1. Trailing slashes on MONOID_TUI_INSTALL_DIR while PATH has the clean path.
  const res1 = await runScript(script, {
    ...process.env,
    PATH: `${installDir}:${fakeBin}:${process.env.PATH ?? ""}`,
    MONOID_TUI_INSTALL_DIR: `${installDir}//`,
  });
  assert.equal(res1.code, 0, res1.stderr);
  assert.ok(res1.stdout.includes(`${installDir}/monoid-tui`), `expected clean dest path in stdout: ${res1.stdout}`);
  assert.ok(!res1.stdout.includes(`${installDir}//`), `must not emit double slash in stdout: ${res1.stdout}`);
  assert.ok(!res1.stdout.includes(hintPrefix), `must not print pathHint when install_dir is in PATH: ${res1.stdout}`);

  // 2. Clean MONOID_TUI_INSTALL_DIR while PATH entry has a trailing slash.
  const res2 = await runScript(script, {
    ...process.env,
    PATH: `${installDir}/:${fakeBin}:${process.env.PATH ?? ""}`,
    MONOID_TUI_INSTALL_DIR: installDir,
  });
  assert.equal(res2.code, 0, res2.stderr);
  assert.ok(!res2.stdout.includes(hintPrefix), `must match PATH entry with trailing slash: ${res2.stdout}`);
});

test("tuiInstallScript strips multiple trailing slashes from MONOID_TUI_ORIGIN before requesting release URLs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "install-tui-guards-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fakeBin = makeFakeUname(dir);
  const installDir = join(dir, "bin");
  const version = "0.1.72";
  const artifact = buildArchive(dir, version, `#!/bin/sh\n[ "$1" = --version ] && printf 'monoid-tui ${version}\\n'\n`);
  const { origin, requested } = await startFeedServer(t, (url) => {
    if (url === "/releases/tui/latest.json") return { status: 200, body: JSON.stringify(artifact.feedObj), contentType: "application/json" };
    if (url === `/releases/${artifact.platformFile}`) return { status: 200, body: artifact.bytes };
    return { status: 404, body: "not found" };
  });

  const script = tuiInstallScript(origin, "stable", "en");
  const res = await runScript(script, {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    MONOID_TUI_ORIGIN: `${origin}///`,
    MONOID_TUI_INSTALL_DIR: installDir,
  });

  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(requested, ["/releases/tui/latest.json", `/releases/${artifact.platformFile}`]);
});

test("tuiInstallScript accepts an exact 65536-byte feed without trailing newline and rejects 65537 bytes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "install-tui-guards-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fakeBin = makeFakeUname(dir);
  const installDir = join(dir, "bin");
  const version = "0.1.73";
  const artifact = buildArchive(dir, version, `#!/bin/sh\n[ "$1" = --version ] && printf 'monoid-tui ${version}\\n'\n`);

  const base = JSON.stringify({ ...artifact.feedObj, pad: "" });
  const exactFeed = JSON.stringify({ ...artifact.feedObj, pad: "a".repeat(65536 - base.length) });
  assert.equal(Buffer.byteLength(exactFeed), 65536);
  const oversizedFeed = JSON.stringify({ ...artifact.feedObj, pad: "a".repeat(65537 - base.length) });
  assert.equal(Buffer.byteLength(oversizedFeed), 65537);

  let feedBody = exactFeed;
  const { origin } = await startFeedServer(t, (url) => {
    if (url === "/releases/tui/latest.json") return { status: 200, body: feedBody, contentType: "application/json" };
    if (url === `/releases/${artifact.platformFile}`) return { status: 200, body: artifact.bytes };
    return { status: 404, body: "not found" };
  });

  const script = tuiInstallScript(origin, "stable", "en");
  const ok = await runScript(script, {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    MONOID_TUI_INSTALL_DIR: installDir,
  });
  assert.equal(ok.code, 0, ok.stderr);

  feedBody = oversizedFeed;
  const tooBig = await runScript(script, {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    MONOID_TUI_INSTALL_DIR: installDir,
  });
  assert.notEqual(tooBig.code, 0, "65537-byte feed must be rejected");
});
