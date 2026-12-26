import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/l4es-image-put.ts", import.meta.url));
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

function writeFixture(dir: string, name: string, manifestOverride?: Record<string, unknown> | null) {
  const bytes = Buffer.from(`erofs-fixture-${name}`);
  const hex = sha256(bytes);
  const file = `l4es/${name}-${hex}.erofs.zst`;
  writeFileSync(join(dir, `${name}-${hex}.erofs.zst`), bytes);
  const manifest = manifestOverride === undefined
    ? { file, sha256: hex, verity: { root_hash: "a".repeat(64), salt: "b".repeat(64), data_blocks: 64 } }
    : manifestOverride;
  writeFileSync(join(dir, `${name}.json`), `${JSON.stringify(manifest)}\n`);
  return { file, hex, bytes };
}

function runCli(args: string[], extraEnv: Record<string, string> = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, CLOUDFLARE_API_TOKEN: "", CLOUDFLARE_ACCOUNT_ID: "", ...extraEnv },
    timeout: 10_000,
  });
}

test("l4es-image-put rejects unknown flags (such as --dryrun) and extra positional arguments with exit 2", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "l4es-put-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFixture(dir, "monoid-station");

  for (const args of [
    ["--dryrun", dir],
    ["--dry-run", "--unknown", dir],
    ["--dry-run", dir, "monoid-station", "extra"],
    ["--dry-run"],
    ["--dry-run", dir, "monoid-other"],
  ]) {
    const res = runCli(args, { CLOUDFLARE_API_TOKEN: "fake-token" });
    assert.equal(res.status, 2, `args ${JSON.stringify(args)}: expected exit 2, got ${res.status} (stderr: ${res.stderr})`);
    assert.match(res.stderr, /usage:|unknown|invalid|extra|not one of/i);
  }
});

test("l4es-image-put rejects manifests with empty/short sha256, non-object JSON, or missing/invalid verity", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "l4es-put-manifest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { file, hex } = writeFixture(dir, "monoid-station");

  const badManifests: { label: string; value: Record<string, unknown> | null }[] = [
    { label: "null JSON", value: null },
    { label: "empty sha256 passing substring check", value: { file, sha256: "", verity: { root_hash: "a".repeat(64), salt: "b".repeat(64), data_blocks: 64 } } },
    { label: "1-char sha256 passing substring check", value: { file, sha256: hex[0], verity: { root_hash: "a".repeat(64), salt: "b".repeat(64), data_blocks: 64 } } },
    { label: "missing verity object", value: { file, sha256: hex } },
    { label: "zero data_blocks in verity", value: { file, sha256: hex, verity: { root_hash: "a".repeat(64), salt: "b".repeat(64), data_blocks: 0 } } },
    { label: "bad root_hash in verity", value: { file, sha256: hex, verity: { root_hash: "short", salt: "b".repeat(64), data_blocks: 64 } } },
  ];

  for (const { label, value } of badManifests) {
    writeFileSync(join(dir, "monoid-station.json"), `${JSON.stringify(value)}\n`);
    const res = runCli(["--dry-run", dir]);
    assert.equal(res.status, 1, `${label}: expected exit 1, got ${res.status} (stdout: ${res.stdout}, stderr: ${res.stderr})`);
    assert.match(res.stderr, /not a manifest/i, `${label}: expected manifest error, got: ${res.stderr}`);
  }

  // Valid manifest passes --dry-run cleanly.
  writeFixture(dir, "monoid-station");
  const ok = runCli(["--dry-run", dir]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /would put .*l4es\/monoid-station\.json/);
});

test("l4es-image-put resolves Cloudflare account with retry/status checks and distinguishes 404 from real head-object errors", async () => {
  const mod = await import("../scripts/l4es-image-put.ts") as {
    resolveAccount: (token: string, fetcher: typeof fetch, sleep: (ms: number) => Promise<void>) => Promise<string>;
    objectExists: (runHead: () => void) => boolean;
  };
  assert.equal(typeof mod.resolveAccount, "function");
  assert.equal(typeof mod.objectExists, "function");

  const noopSleep = async () => {};
  // Retries transient 502 and extracts account ID on 200.
  let calls = 0;
  const retryFetch = (async () => {
    calls++;
    if (calls === 1) return new Response("<html>502 Bad Gateway</html>", { status: 502 });
    return Response.json({ result: [{ id: "acct-123" }] });
  }) as unknown as typeof fetch;
  assert.equal(await mod.resolveAccount("tok", retryFetch, noopSleep), "acct-123");
  assert.equal(calls, 2);

  // Non-OK HTTP status fails clearly instead of crashing in JSON.parse.
  const errFetch = (async () => new Response("<html>Forbidden</html>", { status: 403 })) as unknown as typeof fetch;
  await assert.rejects(() => mod.resolveAccount("tok", errFetch, noopSleep), /\/accounts: HTTP 403/);

  // Empty result list fails clearly instead of returning "".
  const emptyFetch = (async () => Response.json({ result: [] })) as unknown as typeof fetch;
  await assert.rejects(() => mod.resolveAccount("tok", emptyFetch, noopSleep), /no Cloudflare account/);

  // objectExists returns true on success, false on 404/Not Found, and rethrows auth/missing-binary errors.
  assert.equal(mod.objectExists(() => {}), true);
  assert.equal(mod.objectExists(() => {
    const err = new Error("Command failed") as Error & { stderr?: string };
    err.stderr = "An error occurred (404) when calling the HeadObject operation: Not Found";
    throw err;
  }), false);
  assert.throws(() => mod.objectExists(() => {
    const err = new Error("Command failed") as Error & { stderr?: string };
    err.stderr = "An error occurred (403) when calling the HeadObject operation: Forbidden";
    throw err;
  }), /403|Forbidden/);
  assert.throws(() => mod.objectExists(() => {
    const err = new Error("spawnSync aws ENOENT") as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  }), /ENOENT/);
});

test("l4es-image-put fails cleanly when image file bytes do not match manifest sha256", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "l4es-put-hash-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sub = join(dir, "out");
  mkdirSync(sub, { recursive: true });
  const { hex } = writeFixture(sub, "monoid-relay");
  writeFileSync(join(sub, `monoid-relay-${hex}.erofs.zst`), Buffer.from("corrupted-bytes"));

  const res = runCli(["--dry-run", sub, "monoid-relay"]);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /sha256 .* the manifest says/);
});
