import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { createServer as createTcp } from "node:net";
import { createServer } from "node:https";
import type { TLSSocket } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const script = fileURLToPath(new URL("../scripts/native-handoff.mjs", import.meta.url));
const scriptUrl = pathToFileURL(script).href;
let inprocCase = 0;

registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith(`${scriptUrl}?inproc=`)) {
      const loaded = nextLoad(url, context);
      const raw = loaded.source;
      const text = typeof raw === "string"
        ? raw
        : raw === undefined
          ? ""
          : ArrayBuffer.isView(raw)
            ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8")
            : Buffer.from(raw).toString("utf8");
      assert.ok(text.includes("async function put("), "native-handoff.mjs must define async function put()");
      return { ...loaded, source: `${text}\nexport { put as __testPut };\n`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

async function runHandoffInProcess(
  op: "put" | "get",
  args: [string, string],
  env: Record<string, string>,
  fetcher: typeof globalThis.fetch,
): Promise<{ status: number; stdout: string; stderr: string }> {
  const prevEnv = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(env)) {
    prevEnv.set(k, process.env[k]);
    process.env[k] = v;
  }
  const prevFetch = globalThis.fetch;
  const prevLog = console.log;
  const prevErr = process.stderr.write;
  let stdout = "", stderr = "";
  const capErr = ((chunk: string | Uint8Array, encOrCb?: BufferEncoding | ((err?: Error | null) => void), cb?: (err?: Error | null) => void) => {
    const enc = typeof encOrCb === "string" ? encOrCb : "utf8";
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString(enc);
    const done = typeof encOrCb === "function" ? encOrCb : cb;
    if (done) done(null);
    return true;
  }) as typeof process.stderr.write;
  // Capture console.log without wrapping process.stdout.write: node:test writes its IPC stream there.
  console.log = (...parts: unknown[]) => { stdout += `${parts.map(String).join(" ")}\n`; };
  process.stderr.write = capErr;
  globalThis.fetch = fetcher;
  try {
    const mod = await import(`${scriptUrl}?inproc=${++inprocCase}`) as {
      __testPut: (dir: string, manifest: string) => Promise<void>;
      restore: (dir: string, sha: string) => Promise<void>;
    };
    if (op === "put") await mod.__testPut(args[0], args[1]);
    else await mod.restore(args[0], args[1]);
    return { status: 0, stdout, stderr };
  } catch (e) {
    stderr += `${(e as Error).message}\n`;
    return { status: 1, stdout, stderr };
  } finally {
    globalThis.fetch = prevFetch;
    console.log = prevLog;
    process.stderr.write = prevErr;
    for (const [k, v] of prevEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** One persistent Node child trusting `cert`; each call imports a fresh `?case=` module so preferredRoutes stays isolated. */
function startCertWorker(cert: string) {
  const workerCode = `
    import https from "node:https";
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const base = ${JSON.stringify(scriptUrl)};
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    const origFetch = globalThis.fetch;
    const origDns = process.env.STILLFAIL_DIRECT_DNS;
    process.on("message", async (msg) => {
      https.globalAgent.destroy();
      let stdout = "", stderr = "";
      const cap = (append) => (chunk, encOrCb, cb) => {
        const enc = typeof encOrCb === "string" ? encOrCb : "utf8";
        append(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString(enc));
        const done = typeof encOrCb === "function" ? encOrCb : cb;
        if (done) done(null);
        return true;
      };
      const fakeConsole = { ...console, log: (...parts) => { stdout += parts.map(String).join(" ") + "\\n"; } };
      process.stdout.write = cap((s) => { stdout += s; });
      process.stderr.write = cap((s) => { stderr += s; });
      globalThis.fetch = origFetch;
      process.env.STILLFAIL_DIRECT_DNS = msg.dns;
      try {
        const { fetchHandoff } = await import(base + "?case=" + msg.id);
        await new AsyncFunction("fetchHandoff", "console", msg.code)(fetchHandoff, fakeConsole);
        process.send({ id: msg.id, ok: true, stdout, stderr });
      } catch (e) {
        process.send({ id: msg.id, ok: false, stdout, stderr, error: String(e?.stack ?? e) });
      } finally {
        https.globalAgent.destroy();
        globalThis.fetch = origFetch;
        if (origDns === undefined) delete process.env.STILLFAIL_DIRECT_DNS;
        else process.env.STILLFAIL_DIRECT_DNS = origDns;
        process.stdout.write = origOut;
        process.stderr.write = origErr;
      }
    });
  `;
  const proc = spawn(process.execPath, ["--input-type=module", "-e", workerCode], {
    env: { ...process.env, NODE_EXTRA_CA_CERTS: cert, STILLFAIL_DIRECT_DNS: "" },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let workerStderr = "";
  proc.stderr!.on("data", (chunk) => { workerStderr += chunk; });
  let seq = 0;
  let queue: Promise<void> = Promise.resolve();
  const run = (code: string, env: Record<string, string>) => {
    const id = ++seq;
    const next = queue.then(() => new Promise<{ out: unknown; stderr: string }>((resolve, reject) => {
      const onMsg = (msg: { id: number; ok: boolean; stdout: string; stderr: string; error?: string }) => {
        if (msg.id !== id) return;
        cleanup();
        if (!msg.ok) reject(new assert.AssertionError({ message: msg.error || msg.stderr || workerStderr }));
        else resolve({ out: JSON.parse(msg.stdout), stderr: msg.stderr });
      };
      const onExit = (status: number | null) => {
        cleanup();
        reject(new assert.AssertionError({ message: `cert worker exited (${status}): ${workerStderr}` }));
      };
      const cleanup = () => { proc.off("message", onMsg); proc.off("exit", onExit); };
      proc.on("message", onMsg);
      proc.once("exit", onExit);
      proc.send({ id, code, dns: env.STILLFAIL_DIRECT_DNS ?? "" });
    }));
    queue = next.then(() => {}, () => {});
    return next;
  };
  const close = () => new Promise<void>((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
    proc.once("exit", () => resolve());
    if (proc.connected) proc.disconnect();
    proc.kill();
  });
  return { run, close };
}

test("the handoff reaches the releases Worker at CI's DNS addresses in turn, then by the usual route", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-handoff-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = join(dir, "key.pem"), cert = join(dir, "cert.pem");
  const made = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
    "-days", "1", "-subj", "/CN=app.still.fail", "-addext", "subjectAltName=DNS:app.still.fail"], { encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);

  // The Worker: a PUT's body is answered back, a GET has bytes of every value, /redirect points elsewhere.
  const archive = Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 31 + 7) % 256));
  const requests: { method: string | undefined; url: string | undefined; host: string | undefined; authorization: string | undefined; servername: string | false | null; length: number }[] = [];
  const https = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      requests.push({ method: req.method, url: req.url, host: req.headers.host, authorization: req.headers.authorization,
        servername: (req.socket as TLSSocket).servername, length: body.length });
      if (req.url === "/redirect") res.writeHead(302, { location: "https://elsewhere.example/" }).end();
      else if (req.method === "PUT") res.writeHead(200, { "content-type": "application/octet-stream" }).end(body);
      else res.end(archive);
    });
  });
  // In front of it, on one port: the first `refuse` connections are cut before TLS, as a route that is down.
  let refuse = 0, connections = 0;
  const front = createTcp((socket) => {
    connections++;
    if (refuse > 0) { refuse--; socket.destroy(); return; }
    https.emit("connection", socket);
  });
  front.listen(0, "127.0.0.1");
  await once(front, "listening");
  t.after(() => front.close());
  const port = (front.address() as { port: number }).port;

  // CI's DNS server: every query answered with `answers`, each an A record.
  let answers = ["127.0.0.1", "127.0.0.1"], silent = false;
  const queries: string[] = [];
  const dns = createSocket("udp4");
  dns.on("message", (msg, peer) => {
    if (silent) return;
    const labels: string[] = [];
    for (let at = 12; msg[at];) {
      const size = msg[at]!;
      labels.push(msg.subarray(at + 1, at + 1 + size).toString());
      at += size + 1;
    }
    queries.push(labels.join("."));
    const header = Buffer.from(msg.subarray(0, 12));
    header.writeUInt16BE(0x8180, 2); header.writeUInt16BE(answers.length, 6); header.writeUInt16BE(0, 8); header.writeUInt16BE(0, 10);
    const records = answers.map((ip) => Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 30, 0, 4, ...ip.split(".").map(Number)]));
    dns.send(Buffer.concat([header, msg.subarray(12), ...records]), peer.port, peer.address);
  });
  dns.bind(0, "127.0.0.1");
  await once(dns, "listening");
  t.after(() => dns.close());
  const env = { NODE_EXTRA_CA_CERTS: cert, STILLFAIL_DIRECT_DNS: `127.0.0.1:${dns.address().port}` };
  const worker = `https://app.still.fail:${port}`;
  const certWorker = startCertWorker(cert);
  t.after(() => certWorker.close());
  const child = (code: string, callEnv: Record<string, string>) => certWorker.run(code, callEnv);
  // Any request that reaches the machine's own routing says so instead.
  const usual = `const usual = []; globalThis.fetch = async (at, init) => { usual.push([String(at), init?.redirect ?? null]); return new Response("usual route"); };`;

  await t.test("a PUT and a GET go directly, with the Worker's Host and TLS name and every byte", async () => {
    const { out } = await child(`${usual}
      const body = Buffer.from(${JSON.stringify(archive.toString("base64"))}, "base64");
      const put = await fetchHandoff("${worker}/releases/ci-natives", { method: "PUT", headers: { authorization: "Bearer token" }, body, redirect: "error" });
      const echoed = Buffer.from(await put.arrayBuffer());
      const get = await fetchHandoff("${worker}/releases/ci-natives/key?x=1", { redirect: "error" });
      const got = Buffer.from(await get.arrayBuffer());
      console.log(JSON.stringify({ put: put.status, echoed: echoed.toString("base64"), get: get.status, got: got.toString("base64"), usual }));`, env);
    assert.deepEqual(out, { put: 200, echoed: archive.toString("base64"), get: 200, got: archive.toString("base64"), usual: [] });
    assert.deepEqual(requests.splice(0), [
      { method: "PUT", url: "/releases/ci-natives", host: `app.still.fail:${port}`, authorization: "Bearer token", servername: "app.still.fail", length: archive.length },
      { method: "GET", url: "/releases/ci-natives/key?x=1", host: `app.still.fail:${port}`, authorization: undefined, servername: "app.still.fail", length: 0 },
    ]);
    assert.ok(queries.length > 0 && queries.every((query) => query === "app.still.fail"));
  });

  await t.test("a route that is down is said and the next address taken", async () => {
    refuse = 1; connections = 0;
    const { out, stderr } = await child(`${usual}
      const get = await fetchHandoff("${worker}/releases/ci-natives/key", { redirect: "error" });
      console.log(JSON.stringify({ status: get.status, length: (await get.arrayBuffer()).byteLength, usual }));`, env);
    assert.deepEqual(out, { status: 200, length: archive.length, usual: [] });
    assert.equal(connections, 2);
    assert.match(stderr, /native-handoff: GET \/releases\/ci-natives\/key at 127\.0\.0\.1 failed \(.+\); trying the next route/);
    assert.equal(requests.splice(0).length, 1);
  });

  await t.test("with both addresses down, the usual route is remembered for later requests and falls back to direct if it fails", async () => {
    refuse = 2; connections = 0;
    const { out, stderr } = await child(`
      const usual = [];
      let failUsual = false;
      globalThis.fetch = async (at, init) => {
        usual.push([String(at), init?.redirect ?? null]);
        if (failUsual) throw new Error("proxy down");
        return new Response("usual route");
      };
      const first = await fetchHandoff("${worker}/releases/ci-natives/key1", { redirect: "error" });
      const t1 = await first.text();
      const second = await fetchHandoff("${worker}/releases/ci-natives/key2", { redirect: "error" });
      const t2 = await second.text();
      failUsual = true;
      const third = await fetchHandoff("${worker}/releases/ci-natives/key3", { redirect: "error" });
      const len3 = (await third.arrayBuffer()).byteLength;
      console.log(JSON.stringify({ t1, t2, len3, usual }));`, env);
    assert.deepEqual(out, {
      t1: "usual route",
      t2: "usual route",
      len3: archive.length,
      usual: [
        [`${worker}/releases/ci-natives/key1`, "error"],
        [`${worker}/releases/ci-natives/key2`, "error"],
        [`${worker}/releases/ci-natives/key3`, "error"],
      ],
    });
    // Request 1 tried both direct connections (2 refused); request 2 skipped direct completely (0); request 3 fell back to direct (1).
    assert.equal(connections, 3);
    assert.equal(stderr.match(/trying the next route/g)?.length, 2);
    assert.match(stderr, /by the usual route failed \(proxy down\); trying direct routes/);
    assert.equal(requests.splice(0).length, 1);
  });

  await t.test("a DNS server that cannot be used leaves it to the usual route", async () => {
    const { out, stderr } = await child(`${usual}
      const get = await fetchHandoff("${worker}/releases/ci-natives/key", { redirect: "error" });
      console.log(JSON.stringify({ text: await get.text(), usual }));`, { ...env, STILLFAIL_DIRECT_DNS: "invalid" });
    assert.deepEqual(out, { text: "usual route", usual: [[`${worker}/releases/ci-natives/key`, "error"]] });
    assert.match(stderr, /resolving app\.still\.fail at invalid failed .*; by the usual route/);
  });

  await t.test("a DNS server that never answers is given up on, the lookup cancelled, and the usual route taken", async () => {
    silent = true;
    try {
      const { out, stderr } = await child(`${usual}
        const get = await fetchHandoff("${worker}/releases/ci-natives/key", { redirect: "error" }, { dnsMs: 150 });
        console.log(JSON.stringify({ text: await get.text(), usual }));`, env);
      assert.deepEqual(out, { text: "usual route", usual: [[`${worker}/releases/ci-natives/key`, "error"]] });
      assert.match(stderr, /resolving app\.still\.fail at 127\.0\.0\.1:\d+ failed \(no answer from 127\.0\.0\.1:\d+ in 150 ms\); by the usual route/);
      assert.doesNotMatch(stderr, /Unhandled|ECANCELLED/);
    } finally { silent = false; }
  });

  await t.test("a redirect is refused, neither followed nor tried by another route", async () => {
    refuse = 0; connections = 0;
    const { out } = await child(`${usual}
      const error = await fetchHandoff("${worker}/redirect", { redirect: "error" }).then(() => null, (e) => e.message);
      console.log(JSON.stringify({ error, usual }));`, env);
    assert.deepEqual(out, { error: "HTTP 302: redirected to https://elsewhere.example/", usual: [] });
    assert.equal(connections, 1);
    assert.deepEqual(requests.splice(0).map((r) => r.url), ["/redirect"]);
  });

  await t.test("GitHub's OIDC endpoint and any other host keep the machine's routing", async () => {
    const before = queries.length;
    const { out } = await child(`${usual}
      const oidc = await fetchHandoff("https://token.actions.githubusercontent.com/token?audience=x", { headers: { authorization: "Bearer t" } });
      const plain = await fetchHandoff("http://app.still.fail:${port}/releases/ci-natives/key");
      console.log(JSON.stringify({ texts: [await oidc.text(), await plain.text()], usual }));`, env);
    assert.deepEqual(out, { texts: ["usual route", "usual route"], usual: [
      ["https://token.actions.githubusercontent.com/token?audience=x", null], [`http://app.still.fail:${port}/releases/ci-natives/key`, null]] });
    assert.equal(queries.length, before);
  });
});

test("the handoff runs copied out alone, as next-mac-cache.yml runs it, and imports without running", () => {
  const dir = mkdtempSync(join(tmpdir(), "native-handoff-alone-"));
  try {
    const copy = join(dir, "native-handoff.mjs");
    copyFileSync(script, copy);
    mkdirSync(join(dir, "natives"));
    const env = { ...process.env, STILLFAIL_DIRECT_DNS: "", STILLFAIL_NATIVE_CACHE: "" };
    // No manifest in the directory: nothing to fetch, and every import it has resolved.
    const get = spawnSync(process.execPath, [copy, "get", join(dir, "natives"), "a".repeat(40)], { encoding: "utf8", env });
    assert.equal(get.status, 0, get.stderr);
    const usage = spawnSync(process.execPath, [copy], { encoding: "utf8", env });
    assert.notEqual(usage.status, 0);
    assert.match(usage.stderr, /Usage: native-handoff\.mjs put DIR MANIFEST \| get DIR COMMIT/);
    // (an argument after -e is process.argv[1]: no such file is not this one)
    const imported = spawnSync(process.execPath, ["--input-type=module", "-e",
      `const m = await import(${JSON.stringify(pathToFileURL(copy).href)}); console.log(typeof m.fetchHandoff);`, "not-a-file"], { encoding: "utf8", env });
    assert.equal(imported.status, 0, imported.stderr);
    assert.equal(imported.stdout.trim(), "function");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the native handoff posts metadata and sends the archive directly to the signed R2 object", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-handoff-r2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const natives = join(dir, "natives");
  mkdirSync(natives);
  const name = `reader-darwin-arm64-${"0".repeat(24)}.tar.gz`;
  writeFileSync(join(natives, name), "part");
  const sha = "a".repeat(40);
  const receipt = `1700000000-${sha}/4c2b3e5d-e7a3-4c28-b7f1-fa96b9305844`;
  const url = `https://${"b".repeat(32)}.r2.cloudflarestorage.com/stillfail-releases/staged/ci-natives/${receipt}?X-Amz-Signature=private-signature`;
  const makeMock = (scenario: string): typeof globalThis.fetch => {
    let asked = false;
    return async (at, init = {}) => {
      const target = new URL(String(at));
      const headers = (init.headers ?? {}) as Record<string, string>;
      if (target.origin === "https://oidc.example") {
        const audience = asked ? "https://app.still.fail" : "https://app.monoid.build";
        assert.equal(target.searchParams.get("audience"), audience);
        return Response.json({ value: audience });
      }
      if (scenario === "restore-monoid" || scenario === "restore-stillfail" || scenario === "restore-corrupted") {
        const host = scenario === "restore-stillfail" ? "app.still.fail" : "app.monoid.build";
        assert.equal(target.href, "https://" + host + "/releases/ci-natives/" + receipt);
        assert.equal(headers.authorization, undefined);
        return new Response(scenario === "restore-corrupted" ? "other bytes" : "part");
      }
      if (target.origin === "https://app.monoid.build") {
        assert.equal(init.method, "POST");
        assert.equal(headers.authorization, "Bearer https://app.monoid.build");
        asked = true;
        assert.deepEqual(JSON.parse(String(init.body)), { length: 4 });
        if (scenario === "old") return new Response(null, { status: 404 });
        const upload = scenario === "invalid" ? "https://elsewhere.example/?X-Amz-Signature=private-signature" : url;
        return Response.json({ receipt, upload });
      }
      if (target.origin === "https://app.still.fail") {
        assert.equal(headers.authorization, "Bearer https://app.still.fail");
        assert.equal(scenario, "old");
        assert.ok(asked);
        assert.equal(init.method, "PUT");
        assert.equal(String(init.body), "part");
        return Response.json({ receipt });
      }
      assert.ok(asked);
      assert.equal(target.href, url);
      assert.equal(init.method, "PUT");
      assert.deepEqual(headers, { "content-length": "4", "if-none-match": "*" });
      assert.equal(String(init.body), "part");
      if (scenario === "denied") return new Response("private-signature", { status: 403 });
      return new Response(null, { status: scenario === "already-written" ? 412 : 200 });
    };
  };
  const env = { GITHUB_SHA: sha, STILLFAIL_NATIVE_DIRECT_R2: "1", STILLFAIL_DIRECT_DNS: "", STILLFAIL_NATIVE_CACHE: "",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example/token", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "identity-token" };
  for (const scenario of ["direct", "already-written", "old", "denied", "invalid"]) {
    const manifest = join(dir, scenario + ".json");
    const run = await runHandoffInProcess("put", [natives, manifest], env, makeMock(scenario));
    if (scenario === "denied" || scenario === "invalid") {
      assert.equal(run.status, 1, run.stderr);
      assert.match(run.stderr, scenario === "denied" ? /R2 upload returned HTTP 403/ : /Invalid R2 upload URL/);
      assert.doesNotMatch(run.stderr, /private-signature/);
      assert.throws(() => readFileSync(manifest), { code: "ENOENT" });
    } else {
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(JSON.parse(readFileSync(manifest, "utf8"))[0].chunks, [scenario === "old" ? receipt : "monoid/" + receipt]);
      assert.match(run.stdout, scenario === "old" ? /Staged in R2/ : /Staged directly in R2/);
      assert.doesNotMatch(readFileSync(manifest, "utf8"), /private-signature/);
    }
  }
  for (const [source, scenario] of [["direct", "restore-monoid"], ["old", "restore-stillfail"], ["direct", "restore-corrupted"]] as const) {
    const destination = join(dir, scenario);
    mkdirSync(destination);
    copyFileSync(join(dir, source + ".json"), join(destination, "natives-mac.r2.json"));
    const run = await runHandoffInProcess("get", [destination, sha], env, makeMock(scenario));
    if (scenario === "restore-corrupted") {
      assert.equal(run.status, 1, run.stderr);
      assert.match(run.stderr, /Native archive failed SHA-256 verification/);
      assert.throws(() => readFileSync(join(destination, name)), { code: "ENOENT" });
    } else {
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stdout, /Verified from R2/);
      assert.equal(readFileSync(join(destination, name), "utf8"), "part");
    }
  }
});

test("four native PUTs keep receipt order, isolate a late 401 refresh, and publish only complete archives", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-put-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const natives = join(dir, "natives");
  mkdirSync(natives);
  const chunk = 4 * 1024 * 1024;
  const bytes = Buffer.concat([0, 1, 2, 3].map(i => Buffer.alloc(i === 3 ? 17 : chunk, i)));
  const name = `station-pion-linux-x64-${"0".repeat(24)}.tar.gz`;
  writeFileSync(join(natives, name), bytes);
  const sha = "a".repeat(40);
  const prefix = `1700000000-${sha}/`;
  const makeMock = (scenario: string): typeof globalThis.fetch => {
    const key = (i: number) => prefix + String(i).padStart(36, "0");
    const fourth = Promise.withResolvers<void>();
    const refreshing = Promise.withResolvers<void>();
    const onOrigin = Promise.withResolvers<void>();
    let signed = 0, tokens = 0, attempts = 0;
    return async (at, init = {}) => {
      const url = new URL(String(at));
      const headers = (init.headers ?? {}) as Record<string, string>;
      if (url.hostname === "oidc.example") {
        const direct = url.searchParams.get("audience") === "https://app.monoid.build";
        if (!direct) return Response.json({ value: "origin" });
        if (++tokens === 1) return Response.json({ value: "direct" });
        refreshing.resolve();
        await onOrigin.promise;
        return Response.json({ value: "late-direct" });
      }
      if (url.hostname === "app.monoid.build") {
        assert.equal(headers.authorization, "Bearer direct");
        const i = signed++;
        if (scenario === "fallback") {
          if (i < 2) return new Response(null, { status: 401 });
          await refreshing.promise;
          return new Response(null, { status: 404 });
        }
        const receipt = key(i);
        return Response.json({ receipt, upload: `https://${"b".repeat(32)}.r2.cloudflarestorage.com/stillfail-releases/staged/ci-natives/` + receipt + "?X-Amz-Signature=test" });
      }
      assert.equal(init.method, "PUT");
      const i = (init.body as Uint8Array)[0]!;
      if (url.hostname === "app.still.fail") {
        assert.equal(headers.authorization, "Bearer origin");
        onOrigin.resolve();
        return Response.json({ receipt: key(i) });
      }
      assert.ok(url.pathname.endsWith(key(i)));
      if (i === 0 || scenario === "denied" && i === 1) await fourth.promise;
      if (i === 3) fourth.resolve();
      if (i === 1 && scenario === "denied") return new Response(null, { status: 403 });
      if (i === 1 && scenario === "retry" && ++attempts === 1) return new Response(null, { status: 429 });
      return new Response(null);
    };
  };
  for (const scenario of ["ordered", "fallback", "denied", "retry"]) {
    const manifest = join(dir, scenario + ".json");
    const run = await runHandoffInProcess("put", [natives, manifest], {
      GITHUB_SHA: sha, STILLFAIL_NATIVE_DIRECT_R2: "1", STILLFAIL_DIRECT_DNS: "",
      STILLFAIL_NATIVE_PUT_CONCURRENCY: "4",
      ...(scenario === "retry" ? { HTTPS_PROXY: "http://proxy.invalid:3128" } : {}),
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example/token", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "identity-token",
    }, makeMock(scenario));
    if (scenario === "denied") {
      assert.equal(run.status, 1, run.stderr);
      assert.match(run.stderr, /R2 upload returned HTTP 403/);
      assert.throws(() => readFileSync(manifest), { code: "ENOENT" });
      continue;
    }
    assert.equal(run.status, 0, run.stderr);
    if (scenario === "retry") assert.match(run.stderr, /attempt 1 failed \(HTTP 429\)/);
    const route = scenario === "fallback" ? "" : "monoid/";
    const chunks = [0, 1, 2, 3].map(i => route + prefix + String(i).padStart(36, "0"));
    assert.deepEqual(JSON.parse(readFileSync(manifest, "utf8")), [{ name, chunks, sha256: createHash("sha256").update(bytes).digest("hex") }]);
  }
});

test("restore filters by --targets, downloads chunks concurrently in order, and recovers fast from stalled GETs", async (t) => {
  const { createHash } = await import("node:crypto");
  const { archiveTarget, resolveTargets, restore } = await import(pathToFileURL(script).href);

  assert.equal(archiveTarget(`station-pion-linux-x64-${"0".repeat(24)}.tar.gz`), "linux-x64");
  assert.equal(archiveTarget(`reader-darwin-arm64-${"1".repeat(24)}.tar.gz`), "darwin-arm64");
  assert.equal(archiveTarget(`shell-ios-sim-arm64-${"2".repeat(24)}.tar.gz`), "ios-sim-arm64");
  assert.equal(archiveTarget(`iroh-wasm-wasm32-${"3".repeat(24)}.tar.gz`), "wasm32");
  assert.equal(archiveTarget(`custom-blob-${"4".repeat(24)}.tar.gz`), null);
  assert.deepEqual([...resolveTargets("host", "linux-x64")!], ["linux-x64", "wasm32"]);
  assert.equal(resolveTargets("all", "linux-x64"), null);
  assert.equal(resolveTargets(undefined, "linux-x64"), null);

  const dir = mkdtempSync(join(tmpdir(), "native-handoff-restore-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sha = "c".repeat(40);
  const mkReceipt = (n: number) => `1700000000-${sha}/00000000-0000-4000-8000-00000000000${n}`;
  const linuxName = `station-pion-linux-x64-${"a".repeat(24)}.tar.gz`;
  const macName = `reader-darwin-arm64-${"b".repeat(24)}.tar.gz`;
  const wasmName = `iroh-wasm-wasm32-${"c".repeat(24)}.tar.gz`;
  const unknownName = `mystery-tool-${"d".repeat(24)}.tar.gz`;
  const chunks = ["chunk-0-", "chunk-1-", "chunk-2-", "chunk-3-"];
  const linuxPayload = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  const linuxSha = createHash("sha256").update(linuxPayload).digest("hex");
  const wasmSha = createHash("sha256").update("wasm-bytes").digest("hex");
  const unknownSha = createHash("sha256").update("unknown-bytes").digest("hex");
  const macSha = createHash("sha256").update("mac-bytes").digest("hex");

  writeFileSync(join(dir, "natives-linux-x64-other.r2.json"), JSON.stringify([
    { name: linuxName, sha256: linuxSha, chunks: [0, 1, 2, 3].map((i) => mkReceipt(i)) },
  ]));
  writeFileSync(join(dir, "natives-mac-reader.r2.json"), JSON.stringify([
    { name: macName, sha256: macSha, chunks: [mkReceipt(4)] },
  ]));
  writeFileSync(join(dir, "natives-wasm32.r2.json"), JSON.stringify([
    { name: wasmName, sha256: wasmSha, chunks: [mkReceipt(5)] },
  ]));
  const shellName = `shell-station-linux-x64-${"e".repeat(24)}.tar.gz`;
  const meshName = `mesh-linux-x64-${"f".repeat(24)}.tar.gz`;
  const readerName = `reader-linux-x64-${"1".repeat(24)}.tar.gz`;
  const ignoredName = `launcher-linux-x64-${"2".repeat(24)}.tar.gz`;
  const shellSha = createHash("sha256").update("shell-bytes").digest("hex");
  const meshSha = createHash("sha256").update("mesh-bytes").digest("hex");
  const readerSha = createHash("sha256").update("reader-bytes").digest("hex");
  const ignoredSha = createHash("sha256").update("ignored-bytes").digest("hex");
  writeFileSync(join(dir, "natives-linux-x64-shell.r2.json"), JSON.stringify([
    { name: shellName, sha256: shellSha, chunks: [mkReceipt(7)] },
  ]));
  writeFileSync(join(dir, "natives-linux-x64-mesh.r2.json"), JSON.stringify([
    { name: meshName, sha256: meshSha, chunks: [mkReceipt(8)] },
  ]));
  writeFileSync(join(dir, "natives-linux-x64-readers.r2.json"), JSON.stringify([
    { name: readerName, sha256: readerSha, chunks: [mkReceipt(9)] },
  ]));
  writeFileSync(join(dir, "natives-linux-x64-unknown.r2.json"), JSON.stringify([
    { name: ignoredName, sha256: ignoredSha, chunks: [mkReceipt(10)] },
  ]));
  writeFileSync(join(dir, "natives.r2.json"), JSON.stringify([
    { name: unknownName, sha256: unknownSha, chunks: [mkReceipt(6)] },
    { name: linuxName, sha256: linuxSha, chunks: [0, 1, 2, 3].map((i) => mkReceipt(i)) },
  ]));

  const prevFetch = globalThis.fetch;
  const prevDns = process.env.STILLFAIL_DIRECT_DNS;
  const prevCache = process.env.STILLFAIL_NATIVE_CACHE;
  process.env.STILLFAIL_DIRECT_DNS = "";
  process.env.STILLFAIL_NATIVE_CACHE = "";
  t.after(() => {
    globalThis.fetch = prevFetch;
    if (prevDns === undefined) delete process.env.STILLFAIL_DIRECT_DNS;
    else process.env.STILLFAIL_DIRECT_DNS = prevDns;
    if (prevCache === undefined) delete process.env.STILLFAIL_NATIVE_CACHE;
    else process.env.STILLFAIL_NATIVE_CACHE = prevCache;
  });

  // Prove chunks 0..3 are fetched concurrently (barrier waits for all 4 before releasing chunk 0 last),
  // chunk 2 stalls past the short GET timeout on attempt 1 and succeeds on attempt 2, and macName is never fetched.
  const requested: string[] = [];
  let inFlight = 0;
  let peakInFlight = 0;
  let chunk2Attempts = 0;
  const waiting: (() => void)[] = [];
  globalThis.fetch = (async (at: string | URL, init?: RequestInit) => {
    const path = new URL(String(at)).pathname;
    requested.push(path);
    if (path.endsWith("000000000004")) throw new Error("darwin archive should have been filtered out");
    if (path.endsWith("000000000005")) return new Response("wasm-bytes");
    if (path.endsWith("000000000006")) return new Response("unknown-bytes");
    if (path.endsWith("000000000007")) return new Response("shell-bytes");
    if (path.endsWith("000000000008")) return new Response("mesh-bytes");
    if (path.endsWith("000000000009")) return new Response("reader-bytes");
    if (path.endsWith("000000000010")) throw new Error("unrecognized slot manifest should be ignored");
    const idx = Number(path.slice(-1));
    if (idx === 2 && ++chunk2Attempts === 1) {
      // Stall until aborted by the per-attempt GET timeout signal.
      return await new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      });
    }
    inFlight++;
    peakInFlight = Math.max(peakInFlight, inFlight);
    if (idx === 0) {
      // Hold chunk 0 until at least one sibling chunk arrives, proving parallel execution and out-of-order reassembly.
      await new Promise<void>((resolve) => {
        if (peakInFlight >= 2) resolve();
        else waiting.push(resolve);
      });
    } else {
      while (waiting.length) waiting.pop()!();
    }
    inFlight--;
    return new Response(chunks[idx]);
  }) as typeof fetch;

  await restore(dir, sha, { targets: "host", host: "linux-x64", concurrency: 4, getTimeoutsMs: [40, 200, 200, 200], backoffMs: () => 1, fetcher: globalThis.fetch });
  assert.ok(peakInFlight >= 2, `expected concurrent chunk downloads, peak=${peakInFlight}`);
  assert.equal(chunk2Attempts, 2, "chunk 2 should have timed out once and recovered on attempt 2");
  assert.equal(readFileSync(join(dir, linuxName), "utf8"), linuxPayload.toString("utf8"));
  assert.equal(readFileSync(join(dir, wasmName), "utf8"), "wasm-bytes");
  assert.equal(readFileSync(join(dir, unknownName), "utf8"), "unknown-bytes");
  assert.equal(readFileSync(join(dir, shellName), "utf8"), "shell-bytes");
  assert.equal(readFileSync(join(dir, meshName), "utf8"), "mesh-bytes");
  assert.equal(readFileSync(join(dir, readerName), "utf8"), "reader-bytes");
  assert.throws(() => readFileSync(join(dir, ignoredName)), { code: "ENOENT" });
  assert.throws(() => readFileSync(join(dir, macName)), { code: "ENOENT" });
  // Duplicate linuxName entry in natives.r2.json must not be downloaded a second time (5 requests for linux incl. 1 retry + wasm + unknown + shell + mesh + reader = 10).
  assert.equal(requested.length, 10);

  // Sibling chunks are aborted immediately on fatal error (no waiting for other chunks' retries).
  const failDir = mkdtempSync(join(tmpdir(), "native-handoff-abort-"));
  t.after(() => rmSync(failDir, { recursive: true, force: true }));
  writeFileSync(join(failDir, "natives.r2.json"), JSON.stringify([
    { name: linuxName, sha256: linuxSha, chunks: [mkReceipt(0), mkReceipt(1)] },
  ]));
  let siblingAbortReason: unknown = null;
  globalThis.fetch = (async (at: string | URL, init?: RequestInit) => {
    const path = new URL(String(at)).pathname;
    if (path.endsWith("000000000000")) return new Response("missing", { status: 404 });
    return await new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => { siblingAbortReason = init.signal!.reason; reject(init.signal!.reason); }, { once: true });
    });
  }) as typeof fetch;
  await assert.rejects(
    () => restore(failDir, sha, { targets: "all", concurrency: 2, getTimeoutsMs: [10_000], backoffMs: () => 1 }),
    /HTTP 404/,
  );
  assert.match(String(siblingAbortReason), /HTTP 404/, "sibling chunk fetch should abort with the 404 error, not TimeoutError");

  // CLI --targets flag works end-to-end and rejects unknown flags.
  const cliDir = mkdtempSync(join(tmpdir(), "native-handoff-cli-"));
  t.after(() => rmSync(cliDir, { recursive: true, force: true }));
  writeFileSync(join(cliDir, "natives.r2.json"), JSON.stringify([
    { name: macName, sha256: macSha, chunks: [mkReceipt(4)] },
    { name: wasmName, sha256: wasmSha, chunks: [mkReceipt(5)] },
  ]));
  const cliMock = `
    globalThis.fetch = async (at) => {
      const p = new URL(String(at)).pathname;
      if (p.endsWith("000000000005")) return new Response("wasm-bytes");
      throw new Error("unexpected fetch " + p);
    };`;
  const cliOk = spawnSync(
    process.execPath,
    ["--import", "data:text/javascript," + encodeURIComponent(cliMock), script, "get", cliDir, sha, "--targets", "wasm32"],
    { encoding: "utf8", env: { ...process.env, STILLFAIL_DIRECT_DNS: "", STILLFAIL_NATIVE_CACHE: "" }, timeout: 10_000 },
  );
  assert.equal(cliOk.status, 0, cliOk.stderr);
  assert.equal(readFileSync(join(cliDir, wasmName), "utf8"), "wasm-bytes");
  assert.throws(() => readFileSync(join(cliDir, macName)), { code: "ENOENT" });

  const cliBad = spawnSync(process.execPath, [script, "get", dir, sha, "--bogus"], { encoding: "utf8" });
  assert.equal(cliBad.status, 1);
  assert.match(cliBad.stderr, /Usage: native-handoff\.mjs/);
});

test("restore takes Windows on ARM64's slot manifests and every target's rescue slot", async (t) => {
  const { createHash } = await import("node:crypto");
  const { restore } = await import(pathToFileURL(script).href);
  const dir = mkdtempSync(join(tmpdir(), "native-handoff-arm64-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sha = "d".repeat(40);
  const mkReceipt = (n: number) => `1700000000-${sha}/00000000-0000-4000-8000-00000000000${n}`;
  const archives: [manifest: string, name: string, bytes: string][] = [
    ["natives-win32-arm64-shell.r2.json", `shell-station-win32-arm64-${"a".repeat(24)}.tar.gz`, "shell-bytes"],
    ["natives-win32-arm64-mesh.r2.json", `mesh-win32-arm64-${"b".repeat(24)}.tar.gz`, "mesh-bytes"],
    ["natives-win32-arm64-rescue.r2.json", `rescue-win32-arm64-${"c".repeat(24)}.tar.gz`, "rescue-bytes"],
    ["natives-win32-arm64-other.r2.json", `runner-win32-arm64-${"d".repeat(24)}.tar.gz`, "runner-bytes"],
    ["natives-win32-arm64-readers.r2.json", `pion-reader-win32-arm64-${"e".repeat(24)}.tar.gz`, "reader-bytes"],
    ["natives-win32-arm64.r2.json", `launcher-win32-arm64-${"f".repeat(24)}.tar.gz`, "launcher-bytes"],
  ];
  const served = new Map<string, string>();
  archives.forEach(([manifest, name, bytes], i) => {
    served.set(`00000000000${i}`, bytes);
    writeFileSync(join(dir, manifest), JSON.stringify([{ name, sha256: createHash("sha256").update(bytes).digest("hex"), chunks: [mkReceipt(i)] }]));
  });
  const prevFetch = globalThis.fetch;
  const prevDns = process.env.STILLFAIL_DIRECT_DNS;
  const prevCache = process.env.STILLFAIL_NATIVE_CACHE;
  process.env.STILLFAIL_DIRECT_DNS = "";
  process.env.STILLFAIL_NATIVE_CACHE = "";
  t.after(() => {
    globalThis.fetch = prevFetch;
    if (prevDns === undefined) delete process.env.STILLFAIL_DIRECT_DNS;
    else process.env.STILLFAIL_DIRECT_DNS = prevDns;
    if (prevCache === undefined) delete process.env.STILLFAIL_NATIVE_CACHE;
    else process.env.STILLFAIL_NATIVE_CACHE = prevCache;
  });
  globalThis.fetch = (async (at: string | URL) => {
    const path = new URL(String(at)).pathname;
    const bytes = served.get(path.slice(-12));
    return bytes === undefined ? new Response("missing", { status: 404 }) : new Response(bytes);
  }) as typeof fetch;
  await restore(dir, sha, { targets: "win32-arm64", concurrency: 2 });
  for (const [, name, bytes] of archives) assert.equal(readFileSync(join(dir, name), "utf8"), bytes, name);
});

test("restore escalates direct routeMs across retries when STILLFAIL_DIRECT_DNS is set", async (t) => {
  const prevDns = process.env.STILLFAIL_DIRECT_DNS;
  const prevCache = process.env.STILLFAIL_NATIVE_CACHE;
  process.env.STILLFAIL_DIRECT_DNS = "223.5.5.5";
  process.env.STILLFAIL_NATIVE_CACHE = "";
  t.after(() => {
    if (prevDns === undefined) delete process.env.STILLFAIL_DIRECT_DNS;
    else process.env.STILLFAIL_DIRECT_DNS = prevDns;
    if (prevCache === undefined) delete process.env.STILLFAIL_NATIVE_CACHE;
    else process.env.STILLFAIL_NATIVE_CACHE = prevCache;
  });

  const dir = mkdtempSync(join(tmpdir(), "native-handoff-direct-escalate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sha = "c".repeat(40);
  const payload = Buffer.from("direct-route-escalate-payload");
  const name = `reader-linux-x64-${"3".repeat(24)}.tar.gz`;
  const { createHash } = await import("node:crypto");
  const { restore } = await import(pathToFileURL(script).href);
  const digest = createHash("sha256").update(payload).digest("hex");
  const receipt = `1700000000-${sha}/4c2b3e5d-e7a3-4c28-b7f1-000000000099`;
  writeFileSync(join(dir, "natives.r2.json"), JSON.stringify([{ name, sha256: digest, chunks: [receipt] }]));

  const seenRouteMs: (number | undefined)[] = [];
  await restore(dir, sha, {
    targets: "host",
    host: "linux-x64",
    getTimeoutsMs: [120, 240, 360],
    backoffMs: () => 1,
    fetcher: async (_at: string | URL, _init?: RequestInit, opts?: { routeMs?: number }) => {
      seenRouteMs.push(opts?.routeMs);
      if (seenRouteMs.length === 1) {
        const err = new DOMException("The operation was aborted due to timeout", "TimeoutError");
        throw err;
      }
      return new Response(payload);
    },
  });

  assert.deepEqual(seenRouteMs, [120, 240]);
  assert.equal(readFileSync(join(dir, name), "utf8"), payload.toString("utf8"));
});

test("restore skips archives already in STILLFAIL_NATIVE_CACHE, excludes parts, and gives direct GETs a 60s route deadline", async (t) => {
  const { createHash } = await import("node:crypto");
  const { existsSync } = await import("node:fs");
  const { archiveMeta, restore } = await import(pathToFileURL(script).href);

  assert.deepEqual(archiveMeta(`station-pion-linux-x64-${"a".repeat(24)}.tar.gz`), {
    part: "station-pion",
    target: "linux-x64",
    key: "a".repeat(24),
  });
  assert.deepEqual(archiveMeta(`shell-ios-sim-arm64-${"b".repeat(24)}.tar.gz`), {
    part: "shell",
    target: "ios-sim-arm64",
    key: "b".repeat(24),
  });
  assert.equal(archiveMeta(`linux-x64-${"c".repeat(24)}.tar.gz`), null);
  assert.equal(archiveMeta(`custom-blob-${"d".repeat(24)}.tar.gz`), null);

  const dir = mkdtempSync(join(tmpdir(), "native-handoff-cache-"));
  const cacheDir = join(dir, "cache");
  const inbox = join(dir, "inbox");
  mkdirSync(inbox);
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const sha = "d".repeat(40);
  const mkReceipt = (n: number) => `1700000000-${sha}/00000000-0000-4000-8000-00000000001${n}`;
  const cachedKey = "1".repeat(24);
  const partialKey = "2".repeat(24);
  const stationKey = "3".repeat(24);
  const cachedName = `reader-linux-x64-${cachedKey}.tar.gz`;
  const partialName = `pion-reader-linux-x64-${partialKey}.tar.gz`;
  const stationName = `station-pion-linux-x64-${stationKey}.tar.gz`;

  // Populate a complete cache entry (with manifest.json) and an incomplete directory (without manifest.json).
  mkdirSync(join(cacheDir, "reader", `linux-x64-${cachedKey}`), { recursive: true });
  writeFileSync(join(cacheDir, "reader", `linux-x64-${cachedKey}`, "manifest.json"), "{}\n");
  mkdirSync(join(cacheDir, "pion-reader", `linux-x64-${partialKey}`), { recursive: true });

  const partialBytes = Buffer.from("pion-reader-bytes");
  const partialSha = createHash("sha256").update(partialBytes).digest("hex");
  const dummySha = createHash("sha256").update("unused").digest("hex");
  writeFileSync(join(inbox, "natives.r2.json"), JSON.stringify([
    { name: cachedName, sha256: dummySha, chunks: [mkReceipt(0)] },
    { name: partialName, sha256: partialSha, chunks: [mkReceipt(1)] },
  ]));
  writeFileSync(join(inbox, "natives-linux-x64-readers.r2.json"), JSON.stringify([
    { name: stationName, sha256: dummySha, chunks: [mkReceipt(2)] },
  ]));

  const prevDns = process.env.STILLFAIL_DIRECT_DNS;
  const prevCache = process.env.STILLFAIL_NATIVE_CACHE;
  process.env.STILLFAIL_DIRECT_DNS = "223.5.5.5";
  process.env.STILLFAIL_NATIVE_CACHE = "";
  t.after(() => {
    if (prevDns === undefined) delete process.env.STILLFAIL_DIRECT_DNS;
    else process.env.STILLFAIL_DIRECT_DNS = prevDns;
    if (prevCache === undefined) delete process.env.STILLFAIL_NATIVE_CACHE;
    else process.env.STILLFAIL_NATIVE_CACHE = prevCache;
  });

  const fetched: { path: string; routeMs: number | undefined }[] = [];
  await restore(inbox, sha, {
    targets: "host",
    host: "linux-x64",
    excludeParts: "station-pion",
    cacheDir,
    backoffMs: () => 1,
    fetcher: async (at: string | URL, _init?: RequestInit, opts?: { routeMs?: number }) => {
      const path = new URL(String(at)).pathname;
      fetched.push({ path, routeMs: opts?.routeMs });
      if (path.endsWith("000000000010")) throw new Error("cached archive should not be fetched");
      if (path.endsWith("000000000012")) throw new Error("excluded station-pion should not be fetched");
      if (fetched.length <= 2) {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      return new Response(partialBytes);
    },
  });

  // Default direct GET deadlines are [60_000, 60_000, 90_000] so healthy slow streams are not aborted at 20s/30s.
  assert.deepEqual(fetched.map((f) => f.routeMs), [60_000, 60_000, 90_000]);
  assert.equal(readFileSync(join(inbox, partialName), "utf8"), "pion-reader-bytes");
  assert.throws(() => readFileSync(join(inbox, cachedName)), { code: "ENOENT" });
  assert.throws(() => readFileSync(join(inbox, stationName)), { code: "ENOENT" });
  assert.equal(existsSync(join(cacheDir, ".access", "reader", `linux-x64-${cachedKey}`)), true);

  // CLI --exclude-parts flag works end-to-end (including comma-separated lists), and a locked cache entry is not skipped.
  const lockedKey = "4".repeat(24);
  const lockedName = `mesh-linux-x64-${lockedKey}.tar.gz`;
  const lockedBytes = Buffer.from("mesh-bytes");
  const lockedSha = createHash("sha256").update(lockedBytes).digest("hex");
  mkdirSync(join(cacheDir, "mesh", `linux-x64-${lockedKey}`), { recursive: true });
  writeFileSync(join(cacheDir, "mesh", `linux-x64-${lockedKey}`, "manifest.json"), "{}\n");
  mkdirSync(join(cacheDir, "mesh", `linux-x64-${lockedKey}.lock`), { recursive: true });
  // A directory named manifest.json is not a valid file and must also not be treated as a cache hit.
  const dirManifestKey = "5".repeat(24);
  const dirManifestName = `runner-linux-x64-${dirManifestKey}.tar.gz`;
  const dirManifestBytes = Buffer.from("runner-bytes");
  const dirManifestSha = createHash("sha256").update(dirManifestBytes).digest("hex");
  mkdirSync(join(cacheDir, "runner", `linux-x64-${dirManifestKey}`, "manifest.json"), { recursive: true });

  const raceInbox = join(dir, "race-inbox");
  mkdirSync(raceInbox);
  writeFileSync(join(raceInbox, "natives.r2.json"), JSON.stringify([
    { name: lockedName, sha256: lockedSha, chunks: [mkReceipt(3)] },
    { name: dirManifestName, sha256: dirManifestSha, chunks: [mkReceipt(4)] },
  ]));
  const racePaths: string[] = [];
  await restore(raceInbox, sha, {
    targets: "host",
    host: "linux-x64",
    cacheDir,
    backoffMs: () => 1,
    fetcher: async (at: string | URL) => {
      const p = new URL(String(at)).pathname;
      racePaths.push(p);
      if (p.endsWith("000000000013")) return new Response(lockedBytes);
      if (p.endsWith("000000000014")) return new Response(dirManifestBytes);
      throw new Error("unexpected " + p);
    },
  });
  assert.equal(racePaths.length, 2);
  assert.equal(readFileSync(join(raceInbox, lockedName), "utf8"), "mesh-bytes");
  assert.equal(readFileSync(join(raceInbox, dirManifestName), "utf8"), "runner-bytes");

  const cliInbox = join(dir, "cli-inbox");
  mkdirSync(cliInbox);
  writeFileSync(join(cliInbox, "natives-linux-x64-readers.r2.json"), JSON.stringify([
    { name: stationName, sha256: dummySha, chunks: [mkReceipt(2)] },
    { name: lockedName, sha256: lockedSha, chunks: [mkReceipt(3)] },
  ]));
  const cliMock = `globalThis.fetch = async (at) => { throw new Error("unexpected fetch " + at); };`;
  const cliRes = spawnSync(
    process.execPath,
    ["--import", "data:text/javascript," + encodeURIComponent(cliMock), script, "get", cliInbox, sha, "--targets", "all", "--exclude-parts", "station-pion, mesh"],
    { encoding: "utf8", env: { ...process.env, STILLFAIL_DIRECT_DNS: "", STILLFAIL_NATIVE_CACHE: "" }, timeout: 10_000 },
  );
  assert.equal(cliRes.status, 0, cliRes.stderr);
  assert.throws(() => readFileSync(join(cliInbox, stationName)), { code: "ENOENT" });
  assert.throws(() => readFileSync(join(cliInbox, lockedName)), { code: "ENOENT" });
});

test("uploadToR2 retries transient 5xx/429/network failures (including 412 after commit) within deadline without retrying 4xx/redirects or leaking signatures", async (t) => {
  const { createServer: createHttp } = await import("node:http");
  const { uploadToR2 } = await import(pathToFileURL(script).href);
  const prevDns = process.env.STILLFAIL_DIRECT_DNS;
  const prevFetch = globalThis.fetch;
  const prevStderrWrite = process.stderr.write.bind(process.stderr);
  let stderr = "";
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  process.env.STILLFAIL_DIRECT_DNS = "";
  t.after(() => {
    process.stderr.write = prevStderrWrite;
    globalThis.fetch = prevFetch;
    if (prevDns === undefined) delete process.env.STILLFAIL_DIRECT_DNS;
    else process.env.STILLFAIL_DIRECT_DNS = prevDns;
  });

  const sha = "e".repeat(40);
  const receipt = `1700000000-${sha}/4c2b3e5d-e7a3-4c28-b7f1-fa96b9305844`;
  const url = `https://${"b".repeat(32)}.r2.cloudflarestorage.com/stillfail-releases/staged/ci-natives/${receipt}?X-Amz-Signature=private-signature`;
  const body = Buffer.from("part");

  // 1. Transient HTTP 503 then 200 succeeds on attempt 2.
  let calls = 0;
  await uploadToR2(url, receipt, body, {
    backoffMs: () => 1,
    fetcher: async () => new Response("private-signature", { status: ++calls === 1 ? 503 : 200 }),
  });
  assert.equal(calls, 2);

  // 2. Network error then HTTP 412 (preceding attempt committed) succeeds on attempt 2.
  calls = 0;
  await uploadToR2(url, receipt, body, {
    backoffMs: () => 1,
    fetcher: async () => {
      if (++calls === 1) throw new Error("socket closed for private-signature");
      return new Response(null, { status: 412 });
    },
  });
  assert.equal(calls, 2);

  // 3. HTTP 429 then 502 then 200 succeeds on attempt 3.
  calls = 0;
  const statuses = [429, 502, 200];
  await uploadToR2(url, receipt, body, {
    backoffMs: () => 1,
    fetcher: async () => new Response(null, { status: statuses[calls++] ?? 200 }),
  });
  assert.equal(calls, 3);

  // 4. Persistent HTTP 503 exhausts all 3 attempts and never leaks signature.
  calls = 0;
  await assert.rejects(
    () => uploadToR2(url, receipt, body, {
      backoffMs: () => 1,
      fetcher: async () => {
        calls++;
        return new Response("private-signature", { status: 503 });
      },
    }),
    (err: Error) => {
      assert.equal(err.message, "R2 upload returned HTTP 503");
      assert.doesNotMatch(err.message, /private-signature/);
      return true;
    },
  );
  assert.equal(calls, 3);

  // 5. Non-retryable HTTP 403 fails immediately on attempt 1 without retry or signature leak.
  calls = 0;
  await assert.rejects(
    () => uploadToR2(url, receipt, body, {
      backoffMs: () => 1,
      fetcher: async () => {
        calls++;
        return new Response("private-signature", { status: 403 });
      },
    }),
    (err: Error) => {
      assert.equal(err.message, "R2 upload returned HTTP 403");
      assert.doesNotMatch(err.message, /private-signature/);
      return true;
    },
  );
  assert.equal(calls, 1);

  // 6. Both direct-request redirect errors and native fetch redirect: "error" fail immediately without retry.
  calls = 0;
  await assert.rejects(
    () => uploadToR2(url, receipt, body, {
      backoffMs: () => 1,
      fetcher: async () => {
        calls++;
        throw Object.assign(new Error("HTTP 302: redirected private-signature"), { status: 302, redirect: true });
      },
    }),
    (err: Error) => {
      assert.equal(err.message, "The direct R2 upload did not respond");
      assert.doesNotMatch(err.message, /private-signature/);
      return true;
    },
  );
  assert.equal(calls, 1);

  const redirectServer = createHttp((_req, res) => res.writeHead(302, { location: "https://elsewhere.example/" }).end());
  redirectServer.listen(0, "127.0.0.1");
  await once(redirectServer, "listening");
  t.after(() => redirectServer.close());
  const redirectPort = (redirectServer.address() as { port: number }).port;
  calls = 0;
  await assert.rejects(
    () => uploadToR2(url, receipt, body, {
      backoffMs: () => 1,
      fetcher: async (_at: string | URL, init?: RequestInit) => {
        calls++;
        return prevFetch(`http://127.0.0.1:${redirectPort}/`, { method: "PUT", body, redirect: init?.redirect ?? "error" });
      },
    }),
    /The direct R2 upload did not respond/,
  );
  assert.equal(calls, 1);

  // 7. Under STILLFAIL_DIRECT_DNS, outer AbortSignal is preserved, routeMs stays bounded (<= 15 s), and deadlineMs caps retries before presigned URL expiry.
  process.env.STILLFAIL_DIRECT_DNS = "223.5.5.5";
  const seen: { hasSignal: boolean; routeMs: number | undefined; usualMs: number | undefined }[] = [];
  await uploadToR2(url, receipt, body, {
    timeoutsMs: [35_000, 35_000],
    backoffMs: () => 1,
    fetcher: async (_at: string | URL, init?: RequestInit, opts?: { routeMs?: number; usualMs?: number }) => {
      seen.push({ hasSignal: init?.signal !== undefined, routeMs: opts?.routeMs, usualMs: opts?.usualMs });
      return new Response(null, { status: seen.length === 1 ? 503 : 200 });
    },
  });
  assert.deepEqual(seen, [
    { hasSignal: true, routeMs: 15_000, usualMs: 35_000 },
    { hasSignal: true, routeMs: 15_000, usualMs: 35_000 },
  ]);

  let fakeNow = 0;
  calls = 0;
  await assert.rejects(
    () => uploadToR2(url, receipt, body, {
      timeoutsMs: [35_000, 35_000, 35_000],
      deadlineMs: 95_000,
      backoffMs: () => 1000,
      now: () => fakeNow,
      fetcher: async () => {
        calls++;
        fakeNow += 94_500;
        return new Response(null, { status: 503 });
      },
    }),
    /R2 upload returned HTTP 503/,
  );
  assert.equal(calls, 1, "must not start a retry once remaining budget would cross the presigned URL deadline");

  // 8. Real fetchHandoff route cache: 403 preserves preferredRoutes, while retryable 429 invalidates it before retrying.
  process.env.STILLFAIL_DIRECT_DNS = "invalid";
  const prevHttpsProxy = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = "http://proxy.invalid:3128";
  t.after(() => {
    if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prevHttpsProxy;
  });
  let nextStatuses = [200, 403, 200, 429, 200];
  let fetchCalls = 0;
  globalThis.fetch = (async () => new Response("private-signature", { status: nextStatuses[fetchCalls++] ?? 200 })) as typeof fetch;
  const dnsFails = () => stderr.match(/resolving .* at invalid failed/g)?.length ?? 0;

  stderr = "";
  await uploadToR2(url, receipt, body, { backoffMs: () => 1 });
  assert.equal(dnsFails(), 1, "first upload populates preferredRoutes via usual fallback");
  await assert.rejects(() => uploadToR2(url, receipt, body, { backoffMs: () => 1 }), /R2 upload returned HTTP 403/);
  assert.equal(dnsFails(), 1, "403 uses cached preferredRoutes and does not retry");
  await uploadToR2(url, receipt, body, { backoffMs: () => 1 });
  assert.equal(dnsFails(), 1, "403 left preferredRoutes intact");
  await uploadToR2(url, receipt, body, { backoffMs: () => 1 });
  assert.equal(dnsFails(), 2, "429 invalidated preferredRoutes so retry re-probed direct routes");
  assert.equal(fetchCalls, 5);
  assert.doesNotMatch(stderr, /private-signature/);
});

test("defaultNativeCache matches scripts/native.ts defaults and restore reuses the OS default cache when STILLFAIL_NATIVE_CACHE is unset", async (t) => {
  const { createHash } = await import("node:crypto");
  const { existsSync } = await import("node:fs");
  const { defaultNativeCache } = await import(pathToFileURL(script).href);

  assert.equal(defaultNativeCache("darwin", {}, "/Users/ci"), join("/Users/ci", "Library/Caches/stillfail-native"));
  assert.equal(defaultNativeCache("linux", {}, "/home/ci"), join("/home/ci", ".cache", "stillfail-native"));
  assert.equal(defaultNativeCache("linux", { XDG_CACHE_HOME: "/xdg" }, "/home/ci"), join("/xdg", "stillfail-native"));
  assert.equal(defaultNativeCache("linux", { XDG_CACHE_HOME: "" }, "/home/ci"), join("/home/ci", ".cache", "stillfail-native"));
  assert.equal(defaultNativeCache("win32", {}, "/Users/ci"), join("/Users/ci", "AppData/Local", "stillfail-native"));
  assert.equal(defaultNativeCache("win32", { LOCALAPPDATA: "/local" }, "/Users/ci"), join("/local", "stillfail-native"));
  assert.equal(defaultNativeCache("darwin", { STILLFAIL_NATIVE_CACHE: "/custom" }, "/Users/ci"), "/custom");
  assert.equal(defaultNativeCache("darwin", { STILLFAIL_NATIVE_CACHE: "" }, "/Users/ci"), "");

  // End-to-end CLI check: with STILLFAIL_NATIVE_CACHE unset, `restore` finds an already-cached archive in the OS
  // default cache under HOME/XDG_CACHE_HOME and skips fetching it from R2.
  const dir = mkdtempSync(join(tmpdir(), "native-handoff-default-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fakeHome = join(dir, "home");
  const inbox = join(dir, "inbox");
  mkdirSync(fakeHome);
  mkdirSync(inbox);
  const sha = "f".repeat(40);
  const key = "9".repeat(24);
  const name = `shell-apple-station-darwin-arm64-${key}.tar.gz`;
  const receipt = `1700000000-${sha}/00000000-0000-4000-8000-000000000021`;
  const cacheDir = defaultNativeCache(process.platform, {}, fakeHome);
  mkdirSync(join(cacheDir, "shell-apple-station", `darwin-arm64-${key}`), { recursive: true });
  writeFileSync(join(cacheDir, "shell-apple-station", `darwin-arm64-${key}`, "manifest.json"), "{}\n");
  writeFileSync(join(inbox, "natives-mac-shell-station.r2.json"), JSON.stringify([
    { name, sha256: createHash("sha256").update("unused").digest("hex"), chunks: [receipt] },
  ]));

  const env: NodeJS.ProcessEnv = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, STILLFAIL_DIRECT_DNS: "" };
  delete env.STILLFAIL_NATIVE_CACHE;
  delete env.XDG_CACHE_HOME;
  delete env.LOCALAPPDATA;
  const cliMock = `globalThis.fetch = async (at) => { throw new Error("unexpected R2 fetch " + at); };`;
  const run = spawnSync(
    process.execPath,
    ["--import", "data:text/javascript," + encodeURIComponent(cliMock), script, "get", inbox, sha, "--targets", "darwin-arm64"],
    { encoding: "utf8", env, timeout: 10_000 },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Already in native cache: shell-apple-station-darwin-arm64-/);
  assert.equal(existsSync(join(cacheDir, ".access", "shell-apple-station", `darwin-arm64-${key}`)), true);
  assert.throws(() => readFileSync(join(inbox, name)), { code: "ENOENT" });
});

test("restore recovers promptly when a stalled fetch or body read ignores its AbortSignal", async (t) => {
  const { createHash } = await import("node:crypto");
  const { restore } = await import(pathToFileURL(script).href);
  const dir = mkdtempSync(join(tmpdir(), "native-handoff-ignore-abort-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sha = "a".repeat(40);
  const name = `app-realsize-${"1".repeat(24)}.tar.gz`;
  const chunk0 = Buffer.from("chunk-zero-payload");
  const chunk1 = Buffer.from("chunk-one-payload");
  const full = Buffer.concat([chunk0, chunk1]);
  const digest = createHash("sha256").update(full).digest("hex");
  const r0 = `1700000000-${sha}/00000000-0000-4000-8000-000000000101`;
  const r1 = `1700000000-${sha}/00000000-0000-4000-8000-000000000102`;
  writeFileSync(join(dir, "natives.r2.json"), JSON.stringify([{ name, sha256: digest, chunks: [r0, r1] }]));

  const calls = new Map<string, number>();
  await restore(dir, sha, {
    cacheDir: "",
    getTimeoutsMs: [40, 200],
    backoffMs: () => 5,
    fetcher: async (at: string) => {
      const n = (calls.get(at) ?? 0) + 1;
      calls.set(at, n);
      if (at.endsWith(r0) && n === 1) {
        // Simulate a wedged fetch() that completely ignores init.signal.
        return await new Promise<Response>(() => {});
      }
      if (at.endsWith(r1) && n === 1) {
        // Simulate headers arriving promptly while arrayBuffer() stalls and ignores signal.
        return { ok: true, status: 200, arrayBuffer: () => new Promise<ArrayBuffer>(() => {}) } as unknown as Response;
      }
      const bytes = at.endsWith(r0) ? chunk0 : chunk1;
      return new Response(bytes, { status: 200 });
    },
  });
  assert.equal(calls.get(`https://app.still.fail/releases/ci-natives/${r0}`), 2);
  assert.equal(calls.get(`https://app.still.fail/releases/ci-natives/${r1}`), 2);
  assert.deepEqual(readFileSync(join(dir, name)), full);

  // CLI exit check: a ref'd handle left behind by a retried fetch cannot pin the CLI open after restore finishes.
  const cliDir = mkdtempSync(join(tmpdir(), "native-handoff-cli-exit-"));
  t.after(() => rmSync(cliDir, { recursive: true, force: true }));
  writeFileSync(join(cliDir, "natives.r2.json"), JSON.stringify([{ name, sha256: digest, chunks: [r0, r1] }]));
  const cliMock = `
    setInterval(() => {}, 60_000);
    globalThis.fetch = async (at) => new Response(Buffer.from(String(at).endsWith(${JSON.stringify(r0)}) ? "chunk-zero-payload" : "chunk-one-payload"), { status: 200 });
  `;
  const run = spawnSync(
    process.execPath,
    ["--import", "data:text/javascript," + encodeURIComponent(cliMock), script, "get", cliDir, sha],
    { encoding: "utf8", env: { ...process.env, STILLFAIL_DIRECT_DNS: "", STILLFAIL_NATIVE_CACHE: "" }, timeout: 5_000 },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Verified from R2: app-realsize-/);
  assert.deepEqual(readFileSync(join(cliDir, name)), full);
});

test("restore cuts stalled non-direct body reads at idleMs while allowing steady slow streams", async (t) => {
  const { restore } = await import(pathToFileURL(script).href);
  const dir = mkdtempSync(join(tmpdir(), "native-handoff-idle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sha = "b".repeat(40);
  const name = `app-idle-${"2".repeat(24)}.tar.gz`;
  const parts = [Buffer.from("part-a-"), Buffer.from("part-b-"), Buffer.from("part-c-"), Buffer.from("part-d")];
  const full = Buffer.concat(parts);
  const digest = createHash("sha256").update(full).digest("hex");
  const r0 = `1700000000-${sha}/00000000-0000-4000-8000-000000000201`;
  writeFileSync(join(dir, "natives.r2.json"), JSON.stringify([{ name, sha256: digest, chunks: [r0] }]));

  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  let cancelled = false;
  let done = false;
  let slowController: ReadableStreamDefaultController<Uint8Array> | null = null;
  let resolveAttempt1!: () => void;
  let resolveAttempt2!: () => void;
  let resolveCancelled!: () => void;
  const attempt1Started = new Promise<void>((r) => { resolveAttempt1 = r; });
  const attempt2Started = new Promise<void>((r) => { resolveAttempt2 = r; });
  const attempt1Cancelled = new Promise<void>((r) => { resolveCancelled = r; });
  const pending = restore(dir, sha, {
    cacheDir: "",
    idleMs: 60,
    getTimeoutsMs: [5_000, 5_000],
    backoffMs: () => 5,
    fetcher: async () => {
      attempts++;
      if (attempts === 1) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(parts[0]!);
            // Never enqueue again and never close: must fail on idleMs, not timeoutMs.
          },
          cancel() {
            cancelled = true;
            resolveCancelled();
          },
        });
        setImmediate(() => resolveAttempt1());
        return new Response(stream, { status: 200 });
      }
      // Healthy slow stream driven by the fake clock (chunks at 25, 50, 75, 100 ms > 60 ms idleMs).
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          slowController = controller;
        },
      });
      setImmediate(() => resolveAttempt2());
      return new Response(stream, { status: 200 });
    },
  }).finally(() => { done = true; });

  await attempt1Started;
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(attempts, 1);
  assert.equal(done, false);
  // Advance to 60 ms: stalled attempt 1 must cancel on idleMs (far below 5,000 ms timeoutMs).
  t.mock.timers.tick(60);
  await attempt1Cancelled;
  assert.equal(cancelled, true);
  // Advance past 5 ms backoff to trigger attempt 2.
  await new Promise<void>((r) => setImmediate(r));
  t.mock.timers.tick(5);
  await attempt2Started;
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(attempts, 2);
  assert.ok(slowController);
  // Emit four chunks spaced 25 ms apart (100 ms total > 60 ms idleMs) without tripping idle timeout.
  for (const part of parts) {
    t.mock.timers.tick(25);
    await new Promise<void>((r) => setImmediate(r));
    (slowController as ReadableStreamDefaultController<Uint8Array>).enqueue(part);
    await new Promise<void>((r) => setImmediate(r));
  }
  (slowController as ReadableStreamDefaultController<Uint8Array>).close();
  await pending;
  assert.equal(attempts, 2);
  assert.deepEqual(readFileSync(join(dir, name)), full);
});

test("restore enforces overall deadlineMs across retries and archives and caps direct usualMs", async (t) => {
  const { restore } = await import(pathToFileURL(script).href);
  const dir = mkdtempSync(join(tmpdir(), "native-handoff-deadline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sha = "d".repeat(40);
  const payload = Buffer.from("deadline-payload");
  const digest = createHash("sha256").update(payload).digest("hex");
  const name1 = `app-one-${"3".repeat(24)}.tar.gz`;
  const name2 = `app-two-${"4".repeat(24)}.tar.gz`;
  const r1 = `1700000000-${sha}/00000000-0000-4000-8000-000000000301`;
  const r2 = `1700000000-${sha}/00000000-0000-4000-8000-000000000302`;
  writeFileSync(join(dir, "natives.r2.json"), JSON.stringify([
    { name: name1, sha256: digest, chunks: [r1] },
    { name: name2, sha256: digest, chunks: [r2] },
  ]));

  // 1. Backoff longer than remaining deadline stops immediately without retrying or starting archive 2.
  const seen: string[] = [];
  const t0 = Date.now();
  await assert.rejects(
    restore(dir, sha, {
      cacheDir: "",
      idleMs: 50,
      deadlineMs: 120,
      getTimeoutsMs: [5_000, 5_000],
      backoffMs: () => 5_000,
      fetcher: async (at: string) => {
        seen.push(at);
        const stream = new ReadableStream<Uint8Array>({ start() {} });
        return new Response(stream, { status: 200 });
      },
    }),
    /no bytes moved in 50 ms/,
  );
  assert.ok(Date.now() - t0 < 1_000);
  assert.deepEqual(seen, [`https://app.still.fail/releases/ci-natives/${r1}`]);

  // 2. When archive 1 consumes the whole budget, archive 2 fails immediately with the deadline error.
  let fakeNow = 1_000;
  const seen2: string[] = [];
  await assert.rejects(
    restore(dir, sha, {
      cacheDir: "",
      deadlineMs: 100,
      now: () => fakeNow,
      getTimeoutsMs: [5_000],
      fetcher: async (at: string) => {
        seen2.push(at);
        fakeNow += 150;
        return new Response(payload, { status: 200 });
      },
    }),
    /Native restore deadline exceeded/,
  );
  assert.deepEqual(seen2, [`https://app.still.fail/releases/ci-natives/${r1}`]);

  // 3. Direct GET caps usualMs to the attempt timeout instead of leaving usualMs at 120 s.
  const prevDns = process.env.STILLFAIL_DIRECT_DNS;
  process.env.STILLFAIL_DIRECT_DNS = "1.1.1.1";
  t.after(() => {
    if (prevDns === undefined) delete process.env.STILLFAIL_DIRECT_DNS;
    else process.env.STILLFAIL_DIRECT_DNS = prevDns;
  });
  const dir3 = mkdtempSync(join(tmpdir(), "native-handoff-direct-usual-"));
  t.after(() => rmSync(dir3, { recursive: true, force: true }));
  writeFileSync(join(dir3, "natives.r2.json"), JSON.stringify([{ name: name1, sha256: digest, chunks: [r1] }]));
  const seenOpts: Array<{ routeMs?: number; usualMs?: number; idleMs?: number } | undefined> = [];
  await restore(dir3, sha, {
    cacheDir: "",
    deadlineMs: 10_000,
    idleMs: 8_000,
    getTimeoutsMs: [5_000],
    fetcher: async (_at: string, _init?: RequestInit, opts?: { routeMs?: number; usualMs?: number; idleMs?: number }) => {
      seenOpts.push(opts);
      return new Response(payload, { status: 200 });
    },
  });
  assert.deepEqual(seenOpts, [{ routeMs: 5_000, usualMs: 5_000, idleMs: 5_000 }]);
});

test("restore resumes stalled downloads with Range + If-Range and handles protocol edge cases deterministically", async (t) => {
  const { restore } = await import(pathToFileURL(script).href);
  const sha = "e".repeat(40);
  const name = `app-resume-${"5".repeat(24)}.tar.gz`;
  const payload = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");
  const digest = createHash("sha256").update(payload).digest("hex");
  const r0 = `1700000000-${sha}/00000000-0000-4000-8000-000000000501`;
  const etag = '"strong-etag-v1"';

  const makeDir = (label: string) => {
    const d = mkdtempSync(join(tmpdir(), `native-handoff-${label}-`));
    t.after(() => rmSync(d, { recursive: true, force: true }));
    writeFileSync(join(d, "natives.r2.json"), JSON.stringify([{ name, sha256: digest, chunks: [r0] }]));
    return d;
  };
  const captureStderr = async (fn: () => Promise<void>) => {
    const prev = process.stderr.write;
    let out = "";
    process.stderr.write = ((chunk: string | Uint8Array, encOrCb?: BufferEncoding | ((e?: Error | null) => void), cb?: (e?: Error | null) => void) => {
      out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString(typeof encOrCb === "string" ? encOrCb : "utf8");
      const done = typeof encOrCb === "function" ? encOrCb : cb;
      if (done) done(null);
      return true;
    }) as typeof process.stderr.write;
    try {
      await fn();
      return out;
    } finally {
      process.stderr.write = prev;
    }
  };
  const reqHeader = (init: RequestInit | undefined, key: string) =>
    init?.headers ? new Headers(init.headers).get(key) : null;

  // (a) Mid-body stall resumes with Range + If-Range 206 and verifies full SHA-256.
  {
    const dir = makeDir("resume-ok");
    const seen: Array<{ range: string | null; ifRange: string | null }> = [];
    let attempt = 0;
    const logs = await captureStderr(() =>
      restore(dir, sha, {
        cacheDir: "",
        idleMs: 30,
        getTimeoutsMs: [5_000, 5_000],
        backoffMs: () => 1,
        fetcher: async (_url: string, init?: RequestInit) => {
          attempt++;
          seen.push({ range: reqHeader(init, "range"), ifRange: reqHeader(init, "if-range") });
          if (attempt === 1) {
            const stream = new ReadableStream<Uint8Array>({
              start(c) {
                c.enqueue(payload.subarray(0, 12));
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { "accept-ranges": "bytes", etag, "content-length": String(payload.length), "cf-ray": "ray-stall-1" },
            });
          }
          return new Response(payload.subarray(12), {
            status: 206,
            headers: {
              "accept-ranges": "bytes",
              etag,
              "content-range": `bytes 12-${payload.length - 1}/${payload.length}`,
              "content-length": String(payload.length - 12),
            },
          });
        },
      }),
    );
    assert.deepEqual(seen, [
      { range: null, ifRange: null },
      { range: "bytes=12-", ifRange: etag },
    ]);
    assert.deepEqual(readFileSync(join(dir, name)), payload);
    assert.match(logs, /no bytes moved in 30 ms \[phase=body status=200 bytes=12\/36 cf-ray=ray-stall-1\]/);
  }

  // (a2) Weak ETag must NOT send Range / If-Range.
  {
    const dir = makeDir("resume-weak");
    const seen: Array<{ range: string | null; ifRange: string | null }> = [];
    let attempt = 0;
    await restore(dir, sha, {
      cacheDir: "",
      idleMs: 30,
      getTimeoutsMs: [5_000, 5_000],
      backoffMs: () => 1,
      fetcher: async (_url: string, init?: RequestInit) => {
        attempt++;
        seen.push({ range: reqHeader(init, "range"), ifRange: reqHeader(init, "if-range") });
        if (attempt === 1) {
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(payload.subarray(0, 10));
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "accept-ranges": "bytes", etag: `W/${etag}`, "content-length": String(payload.length) },
          });
        }
        return new Response(payload, { status: 200, headers: { "content-length": String(payload.length) } });
      },
    });
    assert.deepEqual(seen, [
      { range: null, ifRange: null },
      { range: null, ifRange: null },
    ]);
    assert.deepEqual(readFileSync(join(dir, name)), payload);
  }

  // (b) 206 with mismatched content-range resets state and retries plain GET.
  {
    const dir = makeDir("resume-bad-206");
    const seen: Array<string | null> = [];
    let attempt = 0;
    await restore(dir, sha, {
      cacheDir: "",
      getTimeoutsMs: [5_000, 5_000, 5_000],
      backoffMs: () => 1,
      fetcher: async (_url: string, init?: RequestInit) => {
        attempt++;
        seen.push(reqHeader(init, "range"));
        if (attempt === 1) {
          return new Response(payload.subarray(0, 10), {
            status: 200,
            headers: { "accept-ranges": "bytes", etag, "content-length": String(payload.length) },
          });
        }
        if (attempt === 2) {
          return new Response(payload.subarray(5), {
            status: 206,
            headers: { etag, "content-range": `bytes 5-${payload.length - 1}/${payload.length}` },
          });
        }
        return new Response(payload, { status: 200, headers: { "content-length": String(payload.length) } });
      },
    });
    assert.deepEqual(seen, [null, "bytes=10-", null]);
    assert.deepEqual(readFileSync(join(dir, name)), payload);
  }

  // (c) Resumed request receiving 200 resets and reads whole body cleanly.
  {
    const dir = makeDir("resume-200-reset");
    const seen: Array<string | null> = [];
    let attempt = 0;
    await restore(dir, sha, {
      cacheDir: "",
      getTimeoutsMs: [5_000, 5_000],
      backoffMs: () => 1,
      fetcher: async (_url: string, init?: RequestInit) => {
        attempt++;
        seen.push(reqHeader(init, "range"));
        if (attempt === 1) {
          return new Response(payload.subarray(0, 15), {
            status: 200,
            headers: { "accept-ranges": "bytes", etag, "content-length": String(payload.length) },
          });
        }
        return new Response(payload, { status: 200, headers: { "content-length": String(payload.length) } });
      },
    });
    assert.deepEqual(seen, [null, "bytes=15-"]);
    assert.deepEqual(readFileSync(join(dir, name)), payload);
  }

  // (d) Resumed request receiving 416 resets and retries plain GET instead of aborting.
  {
    const dir = makeDir("resume-416-reset");
    const seen: Array<string | null> = [];
    let attempt = 0;
    await restore(dir, sha, {
      cacheDir: "",
      getTimeoutsMs: [5_000, 5_000, 5_000],
      backoffMs: () => 1,
      fetcher: async (_url: string, init?: RequestInit) => {
        attempt++;
        seen.push(reqHeader(init, "range"));
        if (attempt === 1) {
          return new Response(payload.subarray(0, 10), {
            status: 200,
            headers: { "accept-ranges": "bytes", etag, "content-length": String(payload.length) },
          });
        }
        if (attempt === 2) {
          return new Response("", { status: 416, headers: { "content-range": `bytes */${payload.length}` } });
        }
        return new Response(payload, { status: 200, headers: { "content-length": String(payload.length) } });
      },
    });
    assert.deepEqual(seen, [null, "bytes=10-", null]);
    assert.deepEqual(readFileSync(join(dir, name)), payload);
  }

  // (e) received === 0 retries plain GET without Range or If-Range.
  {
    const dir = makeDir("resume-zero-recv");
    const seen: Array<{ range: string | null; ifRange: string | null }> = [];
    let attempt = 0;
    await restore(dir, sha, {
      cacheDir: "",
      getTimeoutsMs: [5_000, 5_000],
      backoffMs: () => 1,
      fetcher: async (_url: string, init?: RequestInit) => {
        attempt++;
        seen.push({ range: reqHeader(init, "range"), ifRange: reqHeader(init, "if-range") });
        if (attempt === 1) return new Response("busy", { status: 503, headers: { "cf-ray": "ray-503" } });
        return new Response(payload, { status: 200, headers: { "content-length": String(payload.length) } });
      },
    });
    assert.deepEqual(seen, [
      { range: null, ifRange: null },
      { range: null, ifRange: null },
    ]);
    assert.deepEqual(readFileSync(join(dir, name)), payload);
  }

  // (f) Truncated response (clean EOF with received < content-length) triggers resume.
  {
    const dir = makeDir("resume-truncated");
    const seen: Array<{ range: string | null; ifRange: string | null }> = [];
    let attempt = 0;
    const logs = await captureStderr(() =>
      restore(dir, sha, {
        cacheDir: "",
        getTimeoutsMs: [5_000, 5_000],
        backoffMs: () => 1,
        fetcher: async (_url: string, init?: RequestInit) => {
          attempt++;
          seen.push({ range: reqHeader(init, "range"), ifRange: reqHeader(init, "if-range") });
          if (attempt === 1) {
            return new Response(payload.subarray(0, 20), {
              status: 200,
              headers: { "accept-ranges": "bytes", etag, "content-length": String(payload.length) },
            });
          }
          return new Response(payload.subarray(20), {
            status: 206,
            headers: {
              etag,
              "content-range": `bytes 20-${payload.length - 1}/${payload.length}`,
              "content-length": String(payload.length - 20),
            },
          });
        },
      }),
    );
    assert.deepEqual(seen, [
      { range: null, ifRange: null },
      { range: "bytes=20-", ifRange: etag },
    ]);
    assert.deepEqual(readFileSync(join(dir, name)), payload);
    assert.match(logs, /truncated body \[phase=body status=200 bytes=20\/36\]/);
  }

  // (g) Retry and final failure logs include phase/status/bytes/cf-ray and never leak query parameters.
  {
    const dir = makeDir("diag-redact");
    let capturedErr: Error | null = null;
    const logs = await captureStderr(async () => {
      try {
        await restore(dir, sha, {
          cacheDir: "",
          getTimeoutsMs: [5_000, 5_000],
          backoffMs: () => 1,
          fetcher: async () => {
            throw new Error("socket reset calling https://app.monoid.build/releases/ci-natives/x?token=SECRET_TOK");
          },
        });
      } catch (e) {
        capturedErr = e as Error;
      }
    });
    const finalErr: Error = capturedErr!;
    assert.ok(finalErr instanceof Error);
    assert.match(logs, /attempt 1 failed .*\[phase=headers status=\? bytes=0\/\?\]/);
    assert.match(finalErr.message, /\[phase=headers status=\? bytes=0\/\?\]/);
    assert.ok(!logs.includes("SECRET_TOK"));
    assert.ok(!finalErr.message.includes("SECRET_TOK"));
    assert.ok(!logs.includes("?token="));
    assert.ok(!finalErr.message.includes("?token="));
  }

  // (h) Deterministic jitter backoff via policy.random injection (and backoffMs override takes precedence).
  for (const [randVal, expected] of [
    [0, ["0.5 s", "1 s"]],
    [0.5, ["0.75 s", "1.5 s"]],
    [1, ["1 s", "2 s"]],
  ] as const) {
    const dir = makeDir(`jitter-${randVal}`);
    const d1 = Math.round(1000 * (0.5 + randVal * 0.5));
    const d2 = Math.round(2000 * (0.5 + randVal * 0.5));
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let attempts = 0;
    let resolveLog1!: () => void;
    let resolveLog2!: () => void;
    const log1Seen = new Promise<void>((r) => { resolveLog1 = r; });
    const log2Seen = new Promise<void>((r) => { resolveLog2 = r; });
    let logs = "";
    const prevErr = process.stderr.write;
    process.stderr.write = ((chunk: string | Uint8Array, encOrCb?: BufferEncoding | ((e?: Error | null) => void), cb?: (e?: Error | null) => void) => {
      const s = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString(typeof encOrCb === "string" ? encOrCb : "utf8");
      logs += s;
      if (s.includes("attempt 1 failed")) resolveLog1();
      if (s.includes("attempt 2 failed")) resolveLog2();
      const done = typeof encOrCb === "function" ? encOrCb : cb;
      if (done) done(null);
      return true;
    }) as typeof process.stderr.write;
    try {
      const done = restore(dir, sha, {
        cacheDir: "",
        getTimeoutsMs: [5_000, 5_000, 5_000],
        random: () => randVal,
        fetcher: async () => {
          attempts++;
          if (attempts <= 2) return new Response("err", { status: 503, headers: { "cf-ray": `r-${attempts}` } });
          return new Response(payload, { status: 200, headers: { "content-length": String(payload.length) } });
        },
      });
      await log1Seen;
      await new Promise<void>((r) => setImmediate(r));
      t.mock.timers.tick(d1 - 1);
      await new Promise<void>((r) => setImmediate(r));
      assert.equal(attempts, 1, `retry 1 must wait full ${d1} ms`);
      t.mock.timers.tick(1);
      await log2Seen;
      await new Promise<void>((r) => setImmediate(r));
      t.mock.timers.tick(d2 - 1);
      await new Promise<void>((r) => setImmediate(r));
      assert.equal(attempts, 2, `retry 2 must wait full ${d2} ms`);
      t.mock.timers.tick(1);
      await done;
    } finally {
      process.stderr.write = prevErr;
      t.mock.timers.reset();
    }
    assert.ok(logs.includes(`attempt 1 failed (HTTP 503: err [phase=headers status=503 bytes=0/? cf-ray=r-1]); again in ${expected[0]}`), logs);
    assert.ok(logs.includes(`attempt 2 failed (HTTP 503: err [phase=headers status=503 bytes=0/? cf-ray=r-2]); again in ${expected[1]}`), logs);
    assert.deepEqual(readFileSync(join(dir, name)), payload);
  }

  // (h2) Explicit policy.backoffMs overrides policy.random.
  {
    const dir = makeDir("jitter-override");
    let attempts = 0;
    const logs = await captureStderr(() =>
      restore(dir, sha, {
        cacheDir: "",
        getTimeoutsMs: [5_000, 5_000],
        random: () => 1,
        backoffMs: () => 1,
        fetcher: async () => {
          attempts++;
          if (attempts === 1) return new Response("err", { status: 503 });
          return new Response(payload, { status: 200, headers: { "content-length": String(payload.length) } });
        },
      }),
    );
    assert.ok(logs.includes("again in 0.001 s"), logs);
    assert.deepEqual(readFileSync(join(dir, name)), payload);
  }
});

test("fresh retries open distinct TCP sockets with Connection: close, resume 206, refuse 3xx, and honor proxy env", async (t) => {
  const { createServer: createHttp } = await import("node:http");
  const { fetchHandoff, restore } = await import(pathToFileURL(script).href);
  const sha = "f".repeat(40);
  const name = `app-fresh-${"6".repeat(24)}.tar.gz`;
  const payload = Buffer.from("fresh-socket-retry-payload-0123456789abcdef");
  const digest = createHash("sha256").update(payload).digest("hex");
  const r0 = `1700000000-${sha}/00000000-0000-4000-8000-000000000601`;
  const etag = '"fresh-etag-v1"';

  const makeDir = (label: string) => {
    const d = mkdtempSync(join(tmpdir(), `native-handoff-fresh-${label}-`));
    t.after(() => rmSync(d, { recursive: true, force: true }));
    writeFileSync(join(d, "natives.r2.json"), JSON.stringify([{ name, sha256: digest, chunks: [r0] }]));
    return d;
  };
  const clearProxyAndDns = () => {
    const saved: Record<string, string | undefined> = {};
    for (const key of ["STILLFAIL_DIRECT_DNS", "HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    return () => {
      for (const [key, val] of Object.entries(saved)) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
    };
  };
  const restoreEnv = clearProxyAndDns();
  t.after(restoreEnv);

  // (a) Attempt 1 stalls mid-body via fetch(); attempt 2 and attempt 3 use distinct fresh TCP sockets
  //     with Connection: close, Accept-Encoding: identity, and Range/If-Range 206 resume.
  {
    const dir = makeDir("resume-sockets");
    const seen: Array<{
      remotePort: number | undefined;
      connection: string | undefined;
      acceptEncoding: string | undefined;
      range: string | undefined;
      ifRange: string | string[] | undefined;
    }> = [];
    const srv = createHttp((req, res) => {
      seen.push({
        remotePort: req.socket.remotePort,
        connection: req.headers.connection,
        acceptEncoding: req.headers["accept-encoding"],
        range: req.headers.range,
        ifRange: req.headers["if-range"],
      });
      if (seen.length === 1) {
        req.on("close", () => res.destroy());
        res.writeHead(200, {
          "accept-ranges": "bytes",
          etag,
          "content-length": String(payload.length),
          "cf-ray": "ray-fresh-1",
          connection: "keep-alive",
        });
        res.write(payload.subarray(0, 10));
        return;
      }
      if (seen.length === 2) {
        req.on("close", () => res.destroy());
        res.writeHead(206, {
          "accept-ranges": "bytes",
          etag,
          "content-range": `bytes 10-${payload.length - 1}/${payload.length}`,
          "content-length": String(payload.length - 10),
          "cf-ray": "ray-fresh-2",
          connection: "keep-alive",
        });
        res.write(payload.subarray(10, 22));
        return;
      }
      res.writeHead(206, {
        "accept-ranges": "bytes",
        etag,
        "content-range": `bytes 22-${payload.length - 1}/${payload.length}`,
        "content-length": String(payload.length - 22),
        "cf-ray": "ray-fresh-3",
      });
      res.end(payload.subarray(22));
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    t.after(() => srv.close());
    const port = (srv.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    const prevErr = process.stderr.write;
    let logs = "";
    process.stderr.write = ((chunk: string | Uint8Array, encOrCb?: BufferEncoding | ((e?: Error | null) => void), cb?: (e?: Error | null) => void) => {
      logs += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString(typeof encOrCb === "string" ? encOrCb : "utf8");
      const done = typeof encOrCb === "function" ? encOrCb : cb;
      if (done) done(null);
      return true;
    }) as typeof process.stderr.write;
    try {
      await restore(dir, sha, {
        cacheDir: "",
        idleMs: 60,
        getTimeoutsMs: [5_000, 5_000, 5_000],
        backoffMs: () => 1,
        fetcher: (at: string, init?: RequestInit, opts?: Record<string, unknown>) =>
          fetchHandoff(String(at).replace("https://app.still.fail", base), init, opts),
      });
    } finally {
      process.stderr.write = prevErr;
    }
    assert.equal(seen.length, 3);
    assert.ok(seen[0]!.remotePort && seen[1]!.remotePort && seen[2]!.remotePort);
    assert.notEqual(seen[1]!.remotePort, seen[0]!.remotePort, "attempt 2 must open a new TCP socket");
    assert.notEqual(seen[2]!.remotePort, seen[1]!.remotePort, "attempt 3 must open a new TCP socket");
    assert.equal(seen[1]!.connection, "close");
    assert.equal(seen[2]!.connection, "close");
    assert.equal(seen[1]!.acceptEncoding, "identity");
    assert.equal(seen[2]!.acceptEncoding, "identity");
    assert.equal(seen[0]!.range, undefined);
    assert.equal(seen[1]!.range, "bytes=10-");
    assert.equal(seen[1]!.ifRange, etag);
    assert.equal(seen[2]!.range, "bytes=22-");
    assert.equal(seen[2]!.ifRange, etag);
    assert.deepEqual(readFileSync(join(dir, name)), payload);
    assert.match(logs, /phase=body status=200 bytes=10\/43 cf-ray=ray-fresh-1/);
    assert.match(logs, /phase=body status=206 bytes=22\/43 cf-ray=ray-fresh-2/);
  }

  // (b) Fresh retry socket refuses 3xx redirects without following or retrying.
  {
    const dir = makeDir("fresh-redirect");
    let hits = 0;
    let followed = false;
    const srv = createHttp((req, res) => {
      if (req.url === "/elsewhere") {
        followed = true;
        res.writeHead(200).end(payload);
        return;
      }
      hits++;
      if (hits === 1) {
        res.writeHead(503).end("retry");
        return;
      }
      res.writeHead(302, { location: "/elsewhere" }).end();
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    t.after(() => srv.close());
    const port = (srv.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    await assert.rejects(
      () => restore(dir, sha, {
        cacheDir: "",
        getTimeoutsMs: [5_000, 5_000, 5_000],
        backoffMs: () => 1,
        fetcher: (at: string, init?: RequestInit, opts?: Record<string, unknown>) =>
          fetchHandoff(String(at).replace("https://app.still.fail", base), init, opts),
      }),
      /HTTP 302: redirected to \/elsewhere/,
    );
    assert.equal(hits, 2);
    assert.equal(followed, false);
  }

  // (c) Direct TLS retry (STILLFAIL_DIRECT_DNS) also opens a distinct socket with Connection: close and Accept-Encoding: identity.
  {
    const certDir = mkdtempSync(join(tmpdir(), "native-handoff-fresh-tls-"));
    t.after(() => rmSync(certDir, { recursive: true, force: true }));
    const key = join(certDir, "key.pem"), cert = join(certDir, "cert.pem");
    const made = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
      "-days", "1", "-subj", "/CN=app.still.fail", "-addext", "subjectAltName=DNS:app.still.fail"], { encoding: "utf8" });
    assert.equal(made.status, 0, made.stderr);
    const seen: Array<{ remotePort: number | undefined; connection: string | undefined; acceptEncoding: string | undefined }> = [];
    const srv = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
      seen.push({
        remotePort: req.socket.remotePort,
        connection: req.headers.connection,
        acceptEncoding: req.headers["accept-encoding"],
      });
      if (seen.length === 1) {
        res.writeHead(503, { connection: "keep-alive" }).end("busy");
        return;
      }
      res.writeHead(200, { "content-length": String(payload.length) }).end(payload);
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    t.after(() => srv.close());
    const port = (srv.address() as { port: number }).port;
    const dns = createSocket("udp4");
    dns.on("message", (msg, peer) => {
      const header = Buffer.from(msg.subarray(0, 12));
      header.writeUInt16BE(0x8180, 2); header.writeUInt16BE(1, 6); header.writeUInt16BE(0, 8); header.writeUInt16BE(0, 10);
      const record = Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 30, 0, 4, 127, 0, 0, 1]);
      dns.send(Buffer.concat([header, msg.subarray(12), record]), peer.port, peer.address);
    });
    dns.bind(0, "127.0.0.1");
    await once(dns, "listening");
    t.after(() => dns.close());
    const certWorker = startCertWorker(cert);
    t.after(() => certWorker.close());
    const { out } = await certWorker.run(`
      const r1 = await fetchHandoff("https://app.still.fail:${port}/releases/ci-natives/x", { redirect: "error" });
      await r1.text();
      const r2 = await fetchHandoff("https://app.still.fail:${port}/releases/ci-natives/x", { redirect: "error" }, { fresh: true });
      const body = await r2.text();
      console.log(JSON.stringify({ s1: r1.status, s2: r2.status, len: body.length }));
    `, { STILLFAIL_DIRECT_DNS: `127.0.0.1:${dns.address().port}` });
    assert.deepEqual(out, { s1: 503, s2: 200, len: payload.length });
    assert.equal(seen.length, 2);
    assert.ok(seen[0]!.remotePort && seen[1]!.remotePort);
    assert.notEqual(seen[1]!.remotePort, seen[0]!.remotePort, "direct retry must open a fresh TLS socket");
    assert.equal(seen[1]!.connection, "close");
    assert.equal(seen[1]!.acceptEncoding, "identity");
  }

  // (d) Proxy env falls back to fetch() even when fresh is true, keeping redirect: "error".
  {
    const prevFetch = globalThis.fetch;
    const prevProxy = process.env.HTTP_PROXY;
    const seen: Array<{ url: string; redirect: string | undefined }> = [];
    process.env.HTTP_PROXY = "http://proxy.invalid:3128";
    globalThis.fetch = (async (at: string | URL, init?: RequestInit) => {
      seen.push({ url: String(at), redirect: init?.redirect });
      return new Response("via-proxy", { status: 200 });
    }) as typeof fetch;
    try {
      const res = await fetchHandoff("http://example.invalid/asset", {}, { fresh: true });
      assert.equal(await res.text(), "via-proxy");
    } finally {
      globalThis.fetch = prevFetch;
      if (prevProxy === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = prevProxy;
    }
    assert.deepEqual(seen, [{ url: "http://example.invalid/asset", redirect: "error" }]);
  }
});
