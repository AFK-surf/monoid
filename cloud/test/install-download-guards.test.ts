import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installScript } from "../src/install.ts";

function extractDownloadBlock(): string {
  const script = installScript("https://app.still.fail", "beta", "en");
  const start = script.indexOf("dl_size()");
  const end = script.indexOf("\nsha256_of()");
  assert.ok(start > 0 && end > start, "download block must exist in install.sh");
  return script.slice(start, end);
}

const sha256Of = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

function makePayload(size: number, seed: number): Buffer {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buf[i] = (i * 31 + seed) & 0xff;
  return buf;
}

function runRunner(runner: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile("sh", [runner, ...args], { env, timeout: 30_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
      resolve({ code, out: stdout + stderr });
    });
  });
}

test("dl_chunk treats HTTP 416 as a representation change and restarts parallel download onto a smaller release", async (t) => {
  const dlBlock = extractDownloadBlock();
  const payloadV1 = makePayload(32_768, 1);
  const payloadV2 = makePayload(20_480, 9);
  let active = payloadV1;
  let etag = '"etag-v1"';
  let flipped = false;

  const server = createServer((req, res) => {
    const range = req.headers.range;
    const ifRange = req.headers["if-range"];
    const base = { etag, "accept-ranges": "bytes" };
    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      assert.ok(m, `unexpected range header: ${range}`);
      const start = Number(m[1]);
      // Serve chunks 0..2 from v1, then flip to smaller v2 so ONLY chunk 3 hits HTTP 416.
      if (ifRange === '"etag-v1"' && start < 24_576) {
        const end = m[2] ? Math.min(Number(m[2]), payloadV1.length - 1) : payloadV1.length - 1;
        const slice = payloadV1.subarray(start, end + 1);
        res.writeHead(206, {
          etag: '"etag-v1"',
          "accept-ranges": "bytes",
          "content-range": `bytes ${start}-${end}/${payloadV1.length}`,
          "content-length": String(slice.length),
        });
        res.end(slice);
        return;
      }
      if (!flipped && start >= 24_576) {
        flipped = true;
        active = payloadV2;
        etag = '"etag-v2"';
        res.writeHead(416, { "content-range": `bytes */${active.length}` });
        res.end();
        return;
      }
      if (ifRange && ifRange !== etag) {
        if (start >= active.length) {
          res.writeHead(416, { "content-range": `bytes */${active.length}` });
          res.end();
          return;
        }
        res.writeHead(200, { ...base, "content-length": String(active.length) });
        res.end(active);
        return;
      }
      const end = m[2] ? Math.min(Number(m[2]), active.length - 1) : active.length - 1;
      if (start >= active.length || start > end) {
        res.writeHead(416, { "content-range": `bytes */${active.length}` });
        res.end();
        return;
      }
      const slice = active.subarray(start, end + 1);
      res.writeHead(206, {
        ...base,
        "content-range": `bytes ${start}-${end}/${active.length}`,
        "content-length": String(slice.length),
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, { ...base, "content-length": String(active.length) });
    res.end(active);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/releases/station.tar.gz`;

  const dir = mkdtempSync(join(tmpdir(), "dl-guard-416-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runner = join(dir, "run.sh");
  writeFileSync(runner, `#!/bin/sh\nset -eu\ntmp="${dir}/tmp"\nmkdir -p "$tmp"\n${dlBlock}\ndownload "$1" "$2" -fsSL\n`, { mode: 0o755 });

  const out = join(dir, "out.bin");
  const res = await runRunner(runner, [url, out], {
    ...process.env,
    STILLFAIL_DOWNLOAD_PAUSES: "0 0 0",
    STILLFAIL_DOWNLOAD_JOBS: "4",
    STILLFAIL_DOWNLOAD_MIN_PARALLEL: "16384",
  });
  assert.equal(res.code, 0, res.out);
  assert.equal(flipped, true);
  assert.equal(sha256Of(readFileSync(out)), sha256Of(payloadV2));
});

test("dl_single refuses truncated or empty 206 resumes when total size is known", async (t) => {
  const dlBlock = extractDownloadBlock();
  const payload = makePayload(16_384, 3);
  const etag = '"etag-single"';
  let mode: "truncate_once" | "empty_206" = "truncate_once";
  let truncatedOnce = false;

  const server = createServer((req, res) => {
    const range = req.headers.range;
    const base = { etag, "accept-ranges": "bytes" };
    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      assert.ok(m, `unexpected range header: ${range}`);
      const start = Number(m[1]);
      if (m[2] === "0" && start === 0) {
        res.writeHead(206, { ...base, "content-range": `bytes 0-0/${payload.length}`, "content-length": "1" });
        res.end(payload.subarray(0, 1));
        return;
      }
      if (mode === "empty_206") {
        // Clean EOF with 0 bytes on HTTP 206: curl exits 0 even though no bytes were delivered.
        res.writeHead(206, { ...base, "content-range": `bytes ${start}-${start}/${payload.length}`, "content-length": "0" });
        res.end();
        return;
      }
      if (!truncatedOnce) {
        truncatedOnce = true;
        // Deliver only 4,096 bytes with a matching Content-Length so curl exits 0 short of total.
        const slice = payload.subarray(start, start + 4096);
        res.writeHead(206, {
          ...base,
          "content-range": `bytes ${start}-${start + slice.length - 1}/${payload.length}`,
          "content-length": String(slice.length),
        });
        res.end(slice);
        return;
      }
      const slice = payload.subarray(start);
      res.writeHead(206, {
        ...base,
        "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
        "content-length": String(slice.length),
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, { ...base, "content-length": String(payload.length) });
    res.end(payload);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/releases/small.tar.gz`;

  const dir = mkdtempSync(join(tmpdir(), "dl-guard-single-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runner = join(dir, "run.sh");
  writeFileSync(runner, `#!/bin/sh\nset -eu\ntmp="${dir}/tmp"\nmkdir -p "$tmp"\n${dlBlock}\ndownload "$1" "$2" -fsSL\n`, { mode: 0o755 });

  // 1. Short clean-EOF 206 must continue resuming until full 16,384 bytes arrive.
  const out1 = join(dir, "out1.bin");
  const r1 = await runRunner(runner, [url, out1], {
    ...process.env,
    STILLFAIL_DOWNLOAD_PAUSES: "0 0 0",
    STILLFAIL_DOWNLOAD_JOBS: "4",
    STILLFAIL_DOWNLOAD_MIN_PARALLEL: "999999",
  });
  assert.equal(r1.code, 0, r1.out);
  assert.equal(readFileSync(out1).length, payload.length);
  assert.equal(sha256Of(readFileSync(out1)), sha256Of(payload));

  // 2. Repeated 0-byte clean-EOF 206 responses must fail non-zero and remove the partial output file.
  mode = "empty_206";
  const out2 = join(dir, "out2.bin");
  const r2 = await runRunner(runner, [url, out2], {
    ...process.env,
    STILLFAIL_DOWNLOAD_PAUSES: "0 0",
    STILLFAIL_DOWNLOAD_JOBS: "4",
    STILLFAIL_DOWNLOAD_MIN_PARALLEL: "999999",
  });
  assert.notEqual(r2.code, 0, "stalled empty 206 download must fail non-zero");
  assert.equal(existsSync(out2), false, "failed download must not leave partial output behind");
});

test("dl_chunk writes a non-zero failure code to rc.<idx> when retries exhaust with curl exit 0 on empty 206", async (t) => {
  const dlBlock = extractDownloadBlock();
  const server = createServer((_req, res) => {
    res.writeHead(206, { etag: '"etag-empty"', "content-range": "bytes 0-0/1024", "content-length": "0" });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/releases/empty.bin`;

  const dir = mkdtempSync(join(tmpdir(), "dl-guard-chunk-rc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pdir = join(dir, "parts");
  const runner = join(dir, "run.sh");
  writeFileSync(
    runner,
    `#!/bin/sh\nset -eu\ntmp="${dir}/tmp"\nmkdir -p "$tmp" "${pdir}"\n${dlBlock}\nset +e\ndl_chunk "$1" '"etag-empty"' 0 1023 "${pdir}" 0 "0 0"\necho "exit:$?"\n`,
    { mode: 0o755 },
  );

  const res = await runRunner(runner, [url], { ...process.env });
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /exit:1/);
  const rc = readFileSync(join(pdir, "rc.0"), "utf8").trim();
  assert.notEqual(rc, "0", "exhausted dl_chunk must never write 0 into rc.<idx>");
  assert.equal(rc, "18");
});

test("download() probe falls back to full fetch on non-0-0 Content-Range or non-1-byte 206 probe body", async (t) => {
  const dlBlock = extractDownloadBlock();
  const payload = makePayload(16_384, 7);
  const oneByte = Buffer.from([0x5a]);
  let mode: "oversized_probe" | "empty_one_byte_probe" = "oversized_probe";

  const server = createServer((req, res) => {
    const range = req.headers.range;
    if (mode === "oversized_probe") {
      if (range === "bytes=0-0") {
        // Broken proxy sends full file with 206 and Content-Range 0-16383/16384 on a 0-0 probe.
        res.writeHead(206, {
          etag: '"etag-bad-probe"',
          "content-range": `bytes 0-${payload.length - 1}/${payload.length}`,
          "content-length": String(payload.length),
        });
        res.end(payload);
        return;
      }
      res.writeHead(200, { etag: '"etag-bad-probe"', "content-length": String(payload.length) });
      res.end(payload);
      return;
    }
    // empty_one_byte_probe: 0-0 probe says total 1 but sends 0 bytes; plain GET returns the 1 byte.
    if (range === "bytes=0-0") {
      res.writeHead(206, { etag: '"etag-one"', "content-range": "bytes 0-0/1", "content-length": "0" });
      res.end();
      return;
    }
    res.writeHead(200, { etag: '"etag-one"', "content-length": "1" });
    res.end(oneByte);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/releases/probe.bin`;

  const dir = mkdtempSync(join(tmpdir(), "dl-guard-probe-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runner = join(dir, "run.sh");
  writeFileSync(runner, `#!/bin/sh\nset -eu\ntmp="${dir}/tmp"\nmkdir -p "$tmp"\n${dlBlock}\ndownload "$1" "$2" -fsSL\n`, { mode: 0o755 });

  // 1. Oversized 206 probe with Content-Range 0-16383/16384 must fall back cleanly instead of failing part.0.
  const out1 = join(dir, "out1.bin");
  const r1 = await runRunner(runner, [url, out1], {
    ...process.env,
    STILLFAIL_DOWNLOAD_PAUSES: "0 0 0",
    STILLFAIL_DOWNLOAD_JOBS: "4",
    STILLFAIL_DOWNLOAD_MIN_PARALLEL: "4096",
  });
  assert.equal(r1.code, 0, r1.out);
  assert.equal(sha256Of(readFileSync(out1)), sha256Of(payload));

  // 2. Empty 0-byte body on a bytes 0-0/1 probe must NOT return success with an empty file.
  mode = "empty_one_byte_probe";
  const out2 = join(dir, "out2.bin");
  const r2 = await runRunner(runner, [url, out2], {
    ...process.env,
    STILLFAIL_DOWNLOAD_PAUSES: "0 0 0",
    STILLFAIL_DOWNLOAD_JOBS: "4",
    STILLFAIL_DOWNLOAD_MIN_PARALLEL: "4096",
  });
  assert.equal(r2.code, 0, r2.out);
  assert.deepEqual(readFileSync(out2), oneByte);
});
