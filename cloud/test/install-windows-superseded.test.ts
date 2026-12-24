// install-superseded.test.ts's rule on Windows: an installer still downloading when another update took its place.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bundledWindowsInstallScript, windowsInstallScript } from "../src/install-windows.ts";

const powershell = process.env.STILLFAIL_PWSH || (process.platform === "win32" ? "powershell" : undefined);
const skip = !powershell && "no PowerShell";
const run = (file: string, env: Record<string, string>) =>
  new Promise<{ code: number; out: string }>((resolve) =>
    execFile(powershell!, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], { env: { ...process.env, ...env }, timeout: 120_000 }, (e, out, err) =>
      resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, out: out + err })));
const listening = async (on: RequestListener) => {
  const server = createServer(on);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => server.close() };
};

/** A station on release `was`, its update (run "1") downloading release `late`, whose own installer says it ran. `during`
 *  happens as the download is asked for: the order is the test's, no clock's. */
async function updating(during: (data: string) => void, given: Record<string, string> = { STILLFAIL_UPDATE_RUN: "1" }) {
  const dir = mkdtempSync(join(tmpdir(), "install-superseded-"));
  const data = join(dir, "data");
  const at = (...name: string[]) => join(data, ...name);
  for (const d of ["mesh", "run", "app"]) mkdirSync(at(d), { recursive: true });
  writeFileSync(at("mesh", "cloud.json"), "{}");
  writeFileSync(at("app", "VERSION"), "was\n");
  begin(data, "1");
  const release = join(dir, "release", "stillfail", "bin");
  mkdirSync(release, { recursive: true });
  writeFileSync(join(release, "install.en.ps1"), "Set-Content -Path (Join-Path $env:STILLFAIL_DATA 'handed') -Value ('run ' + $env:STILLFAIL_UPDATE_RUN + ' base ' + [bool]$env:STILLFAIL_UPDATE_BASE)\nexit 0\n");
  execFileSync("zip", ["-qr", join(dir, "release.zip"), "stillfail"], { cwd: join(dir, "release") });
  const zip = readFileSync(join(dir, "release.zip"));
  let asked = false;
  const server = await listening((_, res) => {
    if (!asked) during(data);
    asked = true;
    res.end(zip);
  });
  try {
    const script = join(dir, "install.ps1");
    writeFileSync(script, bundledWindowsInstallScript("en"));
    const done = await run(script, {
      STILLFAIL_ORIGIN: server.url, STILLFAIL_DATA: data, STILLFAIL_INSTALL_LANG: "en", PROCESSOR_ARCHITECTURE: "AMD64", USERPROFILE: dir,
      STILLFAIL_RELEASE_SHA256: createHash("sha256").update(zip).digest("hex"), ...given,
    });
    const read = (...name: string[]) => (existsSync(at(...name)) ? readFileSync(at(...name), "utf8").trim() : undefined);
    return { ...done, handed: read("handed"), step: read("run", "update.step"), version: read("app", "VERSION"), locked: existsSync(at("run", "install.lock")) };
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
const begin = (data: string, id: string) => writeFileSync(join(data, "run", "update.started"), JSON.stringify({ at: Number(id), from: "was", bootId: null, to: "late", run: id }));

test("a Windows update's installer stands down for a newer update begun while it was downloading", { skip }, async () => {
  const late = await updating((data) => {
    begin(data, "2");
    writeFileSync(join(data, "run", "update.step"), "drain\n");
  });
  assert.equal(late.handed, undefined, "the late installer handed on to its older release");
  assert.equal(late.code, 0, late.out);
  assert.equal(late.step, "drain", "the newer update's step not written over");
});

test("a Windows update's installer stands down for a release a person installed meanwhile", { skip }, async () => {
  const late = await updating((data) => writeFileSync(join(data, "app", "VERSION"), "newer\n"));
  assert.equal(late.handed, undefined, "the late installer handed on to its older release");
  assert.equal(late.code, 0, late.out);
  assert.equal(late.step, "superseded", "said to the station that follows it");
});

test("a Windows update's installer whose place nothing took goes on, its name handed on only to an installer that reads it", { skip }, async () => {
  const own = await updating(() => {});
  assert.equal(own.code, 0, own.out);
  assert.equal(own.handed, "run 1 base True");
  // One no update started (a person's, an older station's) looks at nothing.
  const person = await updating((data) => { begin(data, "2"); writeFileSync(join(data, "app", "VERSION"), "newer\n"); }, {});
  assert.equal(person.code, 0, person.out);
  assert.equal(person.handed, "run  base False");
});

test("a Windows release's own installer looks again once it has the lock, and lets it go", { skip }, async () => {
  const late = await updating(() => {}, { STILLFAIL_UPDATE_RUN: "1", STILLFAIL_UPDATE_BASE: "of another app", STILLFAIL_INSTALLER_HANDED: "1" });
  assert.equal(late.code, 0, late.out);
  assert.match(late.out, /Another update took the place/);
  assert.equal(late.version, "was");
  assert.equal(late.step, "superseded");
  assert.equal(late.locked, false);
});

test("a Windows download says it goes on while its bytes come, in one stream or several", { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "win-dl-beat-"));
  const body = Buffer.alloc(64 * 1024, 7);
  // Every answer's second half is held until the download has said it goes on.
  let held: (() => void)[] | undefined = [];
  const server = await listening((req, res) => {
    if (req.url === "/beat") {
      for (const go of held ?? []) go();
      held = undefined;
      return void res.end("ok");
    }
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    const [from, to] = m ? [Number(m[1]), m[2] ? Number(m[2]) : body.length - 1] : [0, body.length - 1];
    const part = body.subarray(from, to + 1);
    res.writeHead(m ? 206 : 200, { etag: '"v1"', "content-length": part.length, ...(m ? { "content-range": `bytes ${from}-${to}/${body.length}` } : {}) });
    if (part.length < 2 || !held) return void res.end(part);
    res.write(part.subarray(0, part.length >> 1));
    held.push(() => res.end(part.subarray(part.length >> 1)));
  });
  try {
    const fn = windowsInstallScript("https://ember.test", "stable", "en").match(/^function Download\(.*?^}$/ms)![0];
    const script = join(dir, "run.ps1");
    writeFileSync(script, `\ufeff$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\n${fn}\n$beatMs = 20\n$beat = { Invoke-WebRequest -UseBasicParsing '${server.url}/beat' | Out-Null }\nDownload '${server.url}/x.zip' $env:TEST_OUT\n`);
    for (const jobs of ["1", "4"]) {
      held = [];
      const out = join(dir, `out-${jobs}`);
      const done = await run(script, { TEST_OUT: out, STILLFAIL_DOWNLOAD_PAUSES: "", STILLFAIL_DOWNLOAD_JOBS: jobs, STILLFAIL_DOWNLOAD_MIN_PARALLEL: "16384" });
      assert.equal(done.code, 0, `${jobs}: ${done.out}`);
      assert.equal(held, undefined, `${jobs}: it said so`);
      assert.ok(readFileSync(out).equals(body), jobs);
    }
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
