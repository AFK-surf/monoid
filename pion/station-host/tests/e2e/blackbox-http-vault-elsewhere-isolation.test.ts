// Black-box parity of station/test/vault-elsewhere.test.ts: the plain library's workspace isolation on one station,
// then a use of the owner's vault (no security mode: her own lock's) run here with its value scrubbed, one asked for
// a station of no roster refused, never run here, and one through the vault's proxy, whose command never holds the value.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/test/support/mesh/endpoint.ts";
import { makeCa, makeLeaf, pem } from "../../../../station/test/support/secret-run/x509.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";
import { grantFor, openSaved, person, personalVault, writePersonChains } from "./personal-vault-helper.mjs";

setupRetireHarness();

/// An HTTPS service at `host` under a CA of the test's, answering `says` and keeping each `Authorization` it is sent.
async function httpsService(ca: ReturnType<typeof makeCa>, host: string, says: string, issuerCn = "vault proxy test ca") {
  const leaf = makeLeaf(ca, issuerCn, host, Date.now());
  const auth: (string | undefined)[] = [];
  let connections = 0;
  let tlsErrors = 0;
  const server = https.createServer({ key: leaf.key.export({ format: "pem", type: "pkcs8" }), cert: pem(leaf.cert) }, (req, res) => {
    auth.push(req.headers.authorization);
    res.writeHead(200, { "content-type": "text/plain", connection: "close" }).end(says);
  });
  server.on("connection", () => { connections++; });
  server.on("tlsClientError", () => { tlsErrors++; });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    auth,
    get connections() { return connections; },
    get tlsErrors() { return tlsErrors; },
    port: (server.address() as AddressInfo).port,
    close: () => { server.closeAllConnections(); server.close(); },
  };
}

test("blackbox HTTP: /vault/plain isolates secrets strictly between w1 and w2 workspaces", { skip, timeout: 90000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "a",
    peers,
    grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const w1 = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const w2 = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w2", eps[1]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(w1.helloReply.ok && w2.helloReply.ok);

    const ask = async (c: typeof w1, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. Save a plain secret in w1 (optimistic concurrency requires version: 0 on create; wrong version returns 409).
    const itemId = "i_01J00000000000000000000009";
    const nowSec = Math.floor(Date.now() / 1000);
    const conflict = await ask(w1, "PUT", "/vault/plain", {
      id: itemId,
      version: 3,
      at: nowSec,
      kind: "token",
      name: "w1-only-secret",
      notes: "",
      fields: { value: "top-secret-w1" },
    });
    assert.equal(conflict.status, 409, conflict.text);
    assert.equal(conflict.json?.code, "vault_conflict");

    const putW1 = await ask(w1, "PUT", "/vault/plain", {
      id: itemId,
      version: 0,
      at: nowSec,
      kind: "token",
      name: "w1-only-secret",
      notes: "",
      fields: { value: "top-secret-w1" },
    });
    assert.equal(putW1.status, 200, putW1.text);

    // 2. w1 sees w1-only-secret in GET /vault/plain and GET /vault/plain/item; w2 sees neither.
    const listW1 = await ask(w1, "GET", "/vault/plain");
    assert.equal(listW1.status, 200, listW1.text);
    assert.ok(listW1.text.includes(itemId), listW1.text);

    const listW2 = await ask(w2, "GET", "/vault/plain");
    assert.equal(listW2.status, 200, listW2.text);
    assert.ok(!listW2.text.includes(itemId), `w2 /vault/plain leaked w1 secret: ${listW2.text}`);

    const itemW2 = await ask(w2, "GET", `/vault/plain/item?id=${encodeURIComponent(itemId)}`);
    assert.equal(itemW2.status, 404, `w2 must get 404 for w1 plain item: ${itemW2.text}`);

    // 3. w2 attempting to overwrite/delete w1's item id does not affect w1's secret.
    await ask(w2, "PUT", "/vault/plain", { id: itemId, version: 1, at: nowSec, deleted: true });
    const listW1After = await ask(w1, "GET", "/vault/plain");
    assert.equal(listW1After.status, 200, listW1After.text);
    assert.ok(listW1After.text.includes(itemId), `w2 delete must not affect w1: ${listW1After.text}`);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }

  // Part 2: secret_use + secret_run executes locally with secret scrubbing and fails closed when remote station is requested.
  {
    const { grantKeys: gk2, signMemberJwt: sign2 } = makeGrantKeysAndSigner();
    const a2 = stationDir({
      language: "en",
      profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    });
    const peers2 = [{ id: a2.id, name: "alpha", ips: [] as string[] }];
    const membership2 = { workspace: "w1", workspace_name: "Home", name: "alpha", peers: peers2, grant_keys: gk2, joined: [] };
    const p2 = await plane(() => ({ ...membership2, workspaces: [] }));
    mkdirSync(join(a2.data, "mesh"), { recursive: true });
    writeFileSync(join(a2.data, "mesh", "cloud.json"), JSON.stringify({ ...membership2, station: a2.id, origin: p2.origin, revocations: [] }));

    // (no security mode: the owner's vault goes by her own lock, her app on the device her door comes through)
    const ownerApp = person("u-o", "w1");
    writePersonChains(a2.data, [ownerApp]);
    const bin = binOf("vault-elsewhere");
    const ca = makeCa(Date.now(), "vault proxy test ca");
    const a = a2;
    const signMemberJwt = sign2;
    let named: Awaited<ReturnType<typeof httpsService>> | null = null;
    let other: Awaited<ReturnType<typeof httpsService>> | null = null;
    let stA: Awaited<ReturnType<typeof launch>> | null = null;
    let epA: Awaited<ReturnType<typeof addon.bind>> | null = null;
    let dbA: DatabaseSync | null = null;
    try {
    named = await httpsService(ca, "localhost", "named-ok");
    other = await httpsService(ca, "127.0.0.1", "other-ok");
    stA = await launch(a2.data, a2.app, { PATH: bin, FAKE_OUT: fresh("out-a"), FAKE_STATION: "alpha", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
    epA = await addon.bind({ secretKey: ownerApp.seed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
    const portA = await given("mesh A listening", () => stA.meshPort(), stA.err);
    await given("A online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, stA.err);
    const mcpA = await given("mcp A", () => readJson(join(a.data, "run", "mcp.json")), stA.err);

    const ownerA = await openAdminConn(epA, a.id, `127.0.0.1:${portA}`, signMemberJwt("w1", epA.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(ownerA.helloReply.ok);

    const askA = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(ownerA.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    const sA = await askA("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Vault Run Scrub" });
    assert.equal(sA.status, 200, sA.text);
    dbA = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    const tokenA = (dbA.prepare("SELECT token FROM sessions WHERE key = ?").get(sA.json.key as string) as { token: string }).token;
    const vault = personalVault(dbA!, ownerApp);
    const waitingA = async (id: string) => ((await askA("GET", "/vault/requests")).json?.requests as any[]).find((x) => x.id === id) ?? assert.fail(`request ${id} not waiting`);
    const callMcp = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(`http://127.0.0.1:${mcpA.port}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokenA}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      const json: any = await res.json();
      return String(json.result?.content?.[0]?.text ?? JSON.stringify(json));
    };

    const saveOut = await callMcp("secret_save", {
      name: "remote-token",
      about: "Token for scrubbed secret_run",
      reason: "Save token for vault run test",
      kind: "token",
      owner: "o@example.com",
      value: "SUPER_SECRET_REMOTE_TOKEN_98765",
    });
    const saveReqId = /\(request (r_[A-Z0-9]+)\)/.exec(saveOut)?.[1];
    assert.ok(saveReqId, `expected save request id: ${saveOut}`);
    const saveReq = await waitingA(saveReqId);
    const item = vault.put({ id: saveReq.item, name: "remote-token", about: "Token for scrubbed secret_run", fields: openSaved(ownerApp, saveReq) });
    assert.equal((await askA("POST", "/vault/saves", { request: saveReqId, vault: vault.id })).status, 200);
    const itemId = item.id;

    // 1. Requesting remote station fails closed rather than running locally.
    const remoteRefused = await callMcp("secret_use", {
      item: itemId, owner: "o@example.com", mode: "env", env: "REMOTE_TOK",
      station: "beta", reason: "run command on peer beta",
    });
    assert.match(remoteRefused, /another station|station/i, remoteRefused);

    // 2. Local secret_use -> POST /vault/plain/grants -> secret_run injects env var and scrubs secret from stdout.
    const useOut = await callMcp("secret_use", {
      item: itemId, owner: "o@example.com", mode: "env", env: "REMOTE_TOK",
      reason: "run local scrubbed command",
    });
    const reqId = /\(request (r_[A-Z0-9]+)\)/.exec(useOut)?.[1];
    assert.ok(reqId, `expected request id from secret_use: ${useOut}`);

    const grant = await askA("POST", "/vault/grants", grantFor(ownerApp, await waitingA(reqId), item, { scope: "once" }));
    assert.equal(grant.status, 200, grant.text);
    const grantId = reqId;

    const runOut = await callMcp("secret_run", {
      grant: grantId,
      env: "REMOTE_TOK",
      command: "printf 'ran_len=%d val=%s\\n' \"${#REMOTE_TOK}\" \"$REMOTE_TOK\"",
    });
    assert.ok(runOut.includes("ran_len=31"), runOut);
    assert.ok(!runOut.includes("SUPER_SECRET_REMOTE_TOKEN_98765"), `secret_run must scrub secret value from output: ${runOut}`);

    // 3. Through the proxy: the command's environment holds a placeholder, never the value; any other host than the
    // grant's gets the placeholder as it was sent, and one that only claims to be the grant's (its certificate no root
    // here signed) gets no request at all—even when the child tries to smuggle a CA via SSL_CERT_FILE / NODE_EXTRA_CA_CERTS.
    const proxied = "sk_proxy_real_31415926535";
    const api = vault.put({ name: "proxied-api", modes: ["proxy"], hosts: ["localhost"], fields: { value: proxied } });
    const proxyUse = await callMcp("secret_use", { item: api.id, owner: "o@example.com", mode: "proxy", hosts: ["localhost"], reason: "call the API through the proxy" });
    const proxyId = /\(request (r_[A-Z0-9]+)\)/.exec(proxyUse)?.[1];
    assert.ok(proxyId, `expected request id from secret_use: ${proxyUse}`);
    const proxyGrant = await askA("POST", "/vault/grants", grantFor(ownerApp, await waitingA(proxyId), api, { scope: "once" }));
    assert.equal(proxyGrant.status, 200, proxyGrant.text);
    const envFile = join(fresh("vault-proxy-env"), "env");
    const smuggledCa = join(fresh("vault-proxy-smuggle"), "ca.pem");
    writeFileSync(smuggledCa, pem(ca.cert));
    const get = (flags: string, url: string) => `curl -sS ${flags} -H "Authorization: Bearer $API_TOKEN" ${url}`;
    const proxyOut = await callMcp("secret_run", {
      grant: proxyId,
      env: "API_TOKEN",
      command: `export -p > '${envFile}'; ${get("", `https://localhost:${named.port}/`)}; SSL_CERT_FILE='${smuggledCa}' NODE_EXTRA_CA_CERTS='${smuggledCa}' ${get("", `https://localhost:${named.port}/`)}; ${get("-k", `https://127.0.0.1:${other.port}/`)}`,
    });
    assert.match(proxyOut, /^exit code 0/, proxyOut);
    assert.ok(proxyOut.includes("CONNECT tunnel failed, response 502") && !proxyOut.includes("named-ok"), proxyOut);
    assert.ok(proxyOut.includes("other-ok"), proxyOut);
    const childEnv = readFileSync(envFile, "utf8");
    const placeholder = `stillfail-secret:${proxyId}`;
    assert.ok(!childEnv.includes(proxied), "the command's environment never holds the value");
    for (const name of ["API_TOKEN", "STILLFAIL_SECRET"]) assert.match(childEnv, new RegExp(`\\b${name}=["']?${placeholder}\\b`), `${name} is the placeholder`);
    assert.ok(named.connections >= 2 && named.tlsErrors >= 2, `proxy must attempt TLS handshake against named host and reject its untrusted cert even when child sets SSL_CERT_FILE/NODE_EXTRA_CA_CERTS (connections=${named.connections}, tlsErrors=${named.tlsErrors})`);
    assert.deepEqual(named.auth, [], "a host only claiming to be the grant's gets nothing");
    assert.deepEqual(other.auth, [`Bearer ${placeholder}`], "any other host gets the placeholder alone");
    } finally {
      dbA?.close();
      await epA?.close();
      await stA?.stop();
      named?.close();
      other?.close();
    }
  }

  // Part 3 & 4: vault proxy trusts station's own SSL_CERT_FILE (else NODE_EXTRA_CA_CERTS) besides Mozilla roots,
  // fails explicitly when that CA file is unreadable or malformed, delivers the real secret to the granted host
  // without exposing it to the child, appends the CA to the child bundle for non-granted passthrough hosts, and
  // still ignores any CA the child tries to smuggle through its own environment.
  {
    const openProxyStation = async (extraEnv: Record<string, string>) => {
      const { grantKeys: gk, signMemberJwt: sign } = makeGrantKeysAndSigner();
      const stDir = stationDir({
        language: "en",
        profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
      });
      const peers = [{ id: stDir.id, name: "alpha", ips: [] as string[] }];
      const membership = { workspace: "w1", workspace_name: "Home", name: "alpha", peers, grant_keys: gk, joined: [] };
      const p = await plane(() => ({ ...membership, workspaces: [] }));
      mkdirSync(join(stDir.data, "mesh"), { recursive: true });
      writeFileSync(join(stDir.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: stDir.id, origin: p.origin, revocations: [] }));
      const ownerApp = person("u-o", "w1");
      writePersonChains(stDir.data, [ownerApp]);
      const st = await launch(stDir.data, stDir.app, {
        PATH: binOf("vault-elsewhere"),
        FAKE_OUT: fresh("out-ca"),
        FAKE_STATION: "alpha",
        STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
        ...extraEnv,
      });
      const ep = await addon.bind({ secretKey: ownerApp.seed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
      let db: DatabaseSync | null = null;
      try {
        const port = await given("mesh ca listening", () => st.meshPort(), st.err);
        await given("ca station online", () => readJson(join(stDir.data, "run", "presence.json"))?.online === true, st.err);
        const mcp = await given("mcp ca", () => readJson(join(stDir.data, "run", "mcp.json")), st.err);
        const owner = await openAdminConn(ep, stDir.id, `127.0.0.1:${port}`, sign("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
        assert.ok(owner.helloReply.ok);
        const ask = async (method: string, path: string, body?: unknown) => {
          const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
          const r = await adminRaw(owner.conn, method, path, {
            "content-type": "application/json",
            "stillfail-lang": "en",
            ...(bytes ? { "content-length": String(bytes.length) } : {}),
          }, bytes);
          const text = r.body.toString("utf8");
          let json: any = null;
          try { json = JSON.parse(text); } catch {}
          return { status: r.status, text, json };
        };
        const s = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Vault Proxy CA" });
        assert.equal(s.status, 200, s.text);
        db = new DatabaseSync(join(stDir.data, "stillfail.db"), { timeout: 5000 });
        const token = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(s.json.key as string) as { token: string }).token;
        const vault = personalVault(db, ownerApp);
        const waiting = async (id: string) => ((await ask("GET", "/vault/requests")).json?.requests as any[]).find((x) => x.id === id) ?? assert.fail(`request ${id} not waiting`);
        const callMcp = async (name: string, args: Record<string, unknown>) => {
          const res = await fetch(`http://127.0.0.1:${mcp.port}/mcp`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
          });
          assert.equal(res.status, 200);
          const json: any = await res.json();
          return String(json.result?.content?.[0]?.text ?? JSON.stringify(json));
        };
        const proxied = "sk_proxy_corp_2718281828";
        const api = vault.put({ name: "corp-api", modes: ["proxy"], hosts: ["localhost"], fields: { value: proxied } });
        const restricted = vault.put({ name: "corp-restricted", modes: ["proxy"], hosts: ["api.example.test"], fields: { value: proxied } });
        const grantProxy = async (item = api, hosts = ["localhost"]) => {
          const use = await callMcp("secret_use", { item: item.id, owner: "o@example.com", mode: "proxy", hosts, reason: "call internal API through proxy" });
          const reqId = /\(request (r_[A-Z0-9]+)\)/.exec(use)?.[1];
          assert.ok(reqId, `expected request id from secret_use: ${use}`);
          const granted = await ask("POST", "/vault/grants", grantFor(ownerApp, await waiting(reqId), item, { scope: "once" }));
          assert.equal(granted.status, 200, granted.text);
          return reqId;
        };
        return {
          proxied,
          restricted,
          callMcp,
          grantProxy,
          close: async () => {
            db?.close();
            await ep.close();
            await st.stop();
          },
        };
      } catch (e) {
        db?.close();
        await ep.close();
        await st.stop();
        throw e;
      }
    };

    const corpCa = makeCa(Date.now(), "vault corp test ca");
    const rogueCa = makeCa(Date.now(), "vault rogue test ca");
    const caDir = fresh("vault-corp-ca");
    const dynamicCaPath = join(caDir, "ssl-cert-file.pem");
    const rogueCaPath = join(caDir, "rogue-ca.pem");
    writeFileSync(rogueCaPath, pem(rogueCa.cert));

    const get = (url: string) => `curl -sS -H "Authorization: Bearer $API_TOKEN" ${url}`;
    let named: Awaited<ReturnType<typeof httpsService>> | null = null;
    let other: Awaited<ReturnType<typeof httpsService>> | null = null;
    let rogue: Awaited<ReturnType<typeof httpsService>> | null = null;
    let stSsl: Awaited<ReturnType<typeof openProxyStation>> | null = null;
    let stNodeExtra: Awaited<ReturnType<typeof openProxyStation>> | null = null;
    try {
      named = await httpsService(corpCa, "localhost", "corp-named-ok", "vault corp test ca");
      other = await httpsService(corpCa, "localhost", "corp-other-ok", "vault corp test ca");
      rogue = await httpsService(rogueCa, "localhost", "rogue-should-not-succeed", "vault rogue test ca");

      // Part 3: station configured with SSL_CERT_FILE pointing to dynamicCaPath (seeded valid so startup presence
      // connects cleanly, then mutated in place to test malformed and unreadable states on live secret_run calls).
      writeFileSync(dynamicCaPath, pem(corpCa.cert));
      stSsl = await openProxyStation({ SSL_CERT_FILE: dynamicCaPath });

      // 3a. Valid company CA in SSL_CERT_FILE: allowed host receives the real secret; child env keeps only the
      // placeholder. A non-allowed host signed by the same company CA (localhost under a grant restricted to
      // api.example.test) passes through opaquely, verifies WITHOUT -k via proxy_bundle, and receives only the placeholder.
      const gValid = await stSsl.grantProxy();
      const envValid = join(fresh("vault-corp-env"), "env");
      const outValid = await stSsl.callMcp("secret_run", {
        grant: gValid,
        env: "API_TOKEN",
        command: `set -e; export -p > '${envValid}'; ${get(`https://localhost:${named.port}/`)}`,
      });
      assert.match(outValid, /^exit code 0/, outValid);
      assert.ok(outValid.includes("corp-named-ok"), outValid);
      assert.ok(!outValid.includes(stSsl.proxied), "secret value must never appear in stdout");
      const validChildEnv = readFileSync(envValid, "utf8");
      const validPlaceholder = `stillfail-secret:${gValid}`;
      assert.ok(!validChildEnv.includes(stSsl.proxied), "child env must never hold the real secret");
      for (const name of ["API_TOKEN", "STILLFAIL_SECRET"]) assert.match(validChildEnv, new RegExp(`\\b${name}=["']?${validPlaceholder}\\b`), `${name} is the placeholder`);
      assert.deepEqual(named.auth, [`Bearer ${stSsl.proxied}`], "allowed host must receive the real secret through proxy");

      const gOther = await stSsl.grantProxy(stSsl.restricted, ["api.example.test"]);
      const outOther = await stSsl.callMcp("secret_run", {
        grant: gOther,
        env: "API_TOKEN",
        command: `set -e; ${get(`https://localhost:${other.port}/`)}`,
      });
      assert.match(outOther, /^exit code 0/, outOther);
      assert.ok(outOther.includes("corp-other-ok"), outOther);
      assert.deepEqual(other.auth, [`Bearer stillfail-secret:${gOther}`], "non-allowed host under same company CA must verify without -k and receive only the placeholder");

      // 3b. Even with station SSL_CERT_FILE set, a host signed by a rogue CA is refused even if child sets SSL_CERT_FILE/NODE_EXTRA_CA_CERTS.
      const gRogue = await stSsl.grantProxy();
      const outRogue = await stSsl.callMcp("secret_run", {
        grant: gRogue,
        env: "API_TOKEN",
        command: `SSL_CERT_FILE='${rogueCaPath}' NODE_EXTRA_CA_CERTS='${rogueCaPath}' ${get(`https://localhost:${rogue.port}/`)}`,
      });
      assert.ok(outRogue.includes("CONNECT tunnel failed, response 502") && !outRogue.includes("rogue-should-not-succeed"), outRogue);
      assert.ok(rogue.connections > 0 && rogue.tlsErrors > 0, `rogue cert must fail upstream TLS (connections=${rogue.connections}, tlsErrors=${rogue.tlsErrors})`);
      assert.deepEqual(rogue.auth, [], "rogue-CA host must never receive the secret");

      const connsAfterValid = named.connections;

      // 3c. Non-PEM CA file fails explicitly before running the command.
      writeFileSync(dynamicCaPath, "not a certificate\n");
      const gNonPem = await stSsl.grantProxy();
      const outNonPem = await stSsl.callMcp("secret_run", { grant: gNonPem, env: "API_TOKEN", command: get(`https://localhost:${named.port}/`) });
      assert.match(outNonPem, /invalid caPem:/, `non-PEM SSL_CERT_FILE must fail explicitly: ${outNonPem}`);
      assert.equal(named.connections, connsAfterValid);
      assert.deepEqual(named.auth, [`Bearer ${stSsl.proxied}`]);

      // 3d. PEM header with corrupt base64/DER fails explicitly via tls_config_with_strict_ca before TCP connect.
      writeFileSync(dynamicCaPath, "-----BEGIN CERTIFICATE-----\nnot-base64!!!\n-----END CERTIFICATE-----\n");
      const gBadDer = await stSsl.grantProxy();
      const outBadDer = await stSsl.callMcp("secret_run", { grant: gBadDer, env: "API_TOKEN", command: get(`https://localhost:${named.port}/`) });
      assert.match(outBadDer, /invalid caPem:/, `corrupt DER SSL_CERT_FILE must fail explicitly: ${outBadDer}`);
      assert.equal(named.connections, connsAfterValid);
      assert.deepEqual(named.auth, [`Bearer ${stSsl.proxied}`]);

      // 3e. Missing/unreadable CA file fails explicitly before running the command (no silent fallback).
      unlinkSync(dynamicCaPath);
      const gMissing = await stSsl.grantProxy();
      const outMissing = await stSsl.callMcp("secret_run", { grant: gMissing, env: "API_TOKEN", command: get(`https://localhost:${named.port}/`) });
      assert.match(outMissing, /cannot be read/i, `missing SSL_CERT_FILE must fail explicitly: ${outMissing}`);
      assert.equal(named.connections, connsAfterValid);
      assert.deepEqual(named.auth, [`Bearer ${stSsl.proxied}`]);

      // Part 4: NODE_EXTRA_CA_CERTS fallback when SSL_CERT_FILE is unset.
      const nodeExtraCaPath = join(caDir, "node-extra-ca.pem");
      writeFileSync(nodeExtraCaPath, pem(corpCa.cert));
      stNodeExtra = await openProxyStation({ NODE_EXTRA_CA_CERTS: nodeExtraCaPath });
      const gExtra = await stNodeExtra.grantProxy();
      const envExtra = join(fresh("vault-extra-env"), "env");
      const outExtra = await stNodeExtra.callMcp("secret_run", {
        grant: gExtra,
        env: "API_TOKEN",
        command: `set -e; export -p > '${envExtra}'; ${get(`https://localhost:${named.port}/`)}`,
      });
      assert.match(outExtra, /^exit code 0/, outExtra);
      assert.ok(outExtra.includes("corp-named-ok"), outExtra);
      assert.ok(!readFileSync(envExtra, "utf8").includes(stNodeExtra.proxied), "child env must never hold the real secret");
      assert.deepEqual(named.auth, [`Bearer ${stSsl.proxied}`, `Bearer ${stNodeExtra.proxied}`], "NODE_EXTRA_CA_CERTS fallback must deliver real secret to allowed host");
    } finally {
      await stNodeExtra?.close();
      await stSsl?.close();
      named?.close();
      other?.close();
      rogue?.close();
    }
  }
});
