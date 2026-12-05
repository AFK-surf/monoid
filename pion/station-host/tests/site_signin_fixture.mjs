import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { on, once } from "node:events";
import { readFile, watch, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { adminCall } from "./e2e/member-door.ts";

const WebSocket = createRequire(new URL("../../../station/package.json", import.meta.url))("ws");

export async function sitePasskeyFixture(data, events, chrome) {
  const host = "signin.fixture.test";
  const publicFile = join(data, "signin-fixture.crt");
  const privateFile = join(data, "signin-fixture.key");
  execFileSync("openssl", ["req", "-new", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=" + host,
    "-addext", "subjectAltName=DNS:" + host, "-keyout", privateFile, "-out", publicFile], { stdio: "ignore" });
  const cert = await readFile(publicFile);
  const spki = createHash("sha256").update(new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" })).digest("base64");
  const wrapper = join(data, "signin-fixture-chrome");
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  await writeFile(wrapper, `#!/bin/sh\nexec ${quote(chrome)} ${quote("--ignore-certificate-errors-spki-list=" + spki)} ${quote("--host-resolver-rules=MAP " + host + " 127.0.0.1")} "$@"\n`, { mode: 0o700 });
  const server = createServer({ cert, key: await readFile(privateFile) }, (req, res) => {
    if (!siteSigninPage(events, req, res)) res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, wrapper, origin: "https://" + host + ":" + server.address().port };
}

export function siteSigninPage(events, req, res) {
  if (req.url === "/site-signin") {
    events.emit("site-page");
    res.writeHead(200, { "content-type": "text/html" }).end(
      '<!doctype html><title>Sign-in fixture</title><form action="/site-signin-submit" method="post">' +
      '<input name="username" autocomplete="username"><input name="password" type="password" autocomplete="current-password">' +
      '<button type="submit">Sign in</button></form>');
    return true;
  }
  if (req.url === "/site-signin-submit") {
    const body = [];
    req.on("data", chunk => body.push(chunk));
    req.on("end", () => {
      const fields = new URLSearchParams(Buffer.concat(body).toString());
      events.emit("site-login", [fields.get("username"), fields.get("password")]);
      res.writeHead(303, { location: "/site-signin-done", "set-cookie": "fixture_session=private-cookie; Path=/; HttpOnly" }).end();
    });
    return true;
  }
  if (req.url === "/site-signin-done") {
    const passkey = req.socket.encrypted ? `<script>
(async () => {
  try {
    const credential = await navigator.credentials.create({ publicKey: {
      rp: { id: location.hostname, name: "Fixture" }, challenge: new Uint8Array(32).fill(5),
      user: { id: new Uint8Array([1,2,3]), name: "fixture@example.com", displayName: "Fixture" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    } });
    await fetch("/site-passkey", { method: "POST", body: credential.id });
  } catch (e) {
    await fetch("/site-passkey", { method: "POST", body: String(e) });
  }
})();
</script>` : "";
    res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Signed in</title>" + passkey);
    return true;
  }
  if (req.url === "/site-passkey") {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      res.writeHead(204).end();
      events.emit("site-passkey", Buffer.concat(chunks).toString());
    });
    return true;
  }
  return false;
}

async function chromeTab(call, page) {
  const browser = await call("browser", { engine: "chrome" });
  const link = /DevTools for this chat: (ws:\/\/[^\s]+)/.exec(browser.content[0].text)?.[1];
  assert.ok(link, browser.content[0].text);
  const conn = new WebSocket(link, { handshakeTimeout: 8000 });
  await once(conn, "open");
  try {
    const replies = on(conn, "message", { signal: AbortSignal.timeout(8000) });
    try {
      conn.send(JSON.stringify({ id: 1, method: "Target.createTarget", params: { url: "about:blank" } }));
      const command = async (id, method, params, sessionId) => {
        if (method) conn.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
        for (;;) {
          const { value: [raw] } = await replies.next();
          const reply = JSON.parse(raw);
          if (reply.id !== id) continue;
          assert.ok(reply.result, JSON.stringify(reply));
          return reply.result;
        }
      };
      const { targetId } = await command(1);
      assert.ok(targetId);
      const { sessionId } = await command(2, "Target.attachToTarget", { targetId, flatten: true });
      await command(3, "Page.enable", {}, sessionId);
      conn.send(JSON.stringify({ id: 4, method: "Page.navigate", params: { url: page }, sessionId }));
      for await (const [raw] of replies) {
        const reply = JSON.parse(raw);
        if (reply.id === 4) assert.ok(reply.result && !reply.result.errorText, JSON.stringify(reply));
        if (reply.method === "Page.loadEventFired" && reply.sessionId === sessionId) return targetId;
      }
    } finally { await replies.return(); }
  } finally { conn.close(); }
}

async function signinState(db, data, session, wanted) {
  const watcher = watch(data, { signal: AbortSignal.timeout(12000) });
  try {
    for (;;) {
      const row = db.prepare("SELECT id,status,body FROM signin_asks WHERE session=? ORDER BY rowid DESC LIMIT 1").get(session);
      if (row?.status === wanted) return row;
      await watcher.next().catch(err => { throw new Error(`Waiting for ${wanted}, last state ${row?.status}`, { cause: err }); });
    }
  } finally { await watcher.return(); }
}

export async function verifySiteSignin({ member, other, origin, page: httpPage, passkeyOrigin, data, events, farview }) {
  for (const engine of farview ? ["chrome", "farview"] : ["chrome"]) {
    const passkeyExpected = engine === "chrome" && !!passkeyOrigin;
    const page = passkeyExpected ? passkeyOrigin : httpPage;
    const opened = await adminCall(member, "POST", "/sessions", { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ runtime: "claude", profile: "local", title: engine + " sign-in fixture" })));
    assert.equal(opened.status, 200, opened.body);
    const { key: session } = JSON.parse(opened.body);
    const thread = await adminCall(member, "POST", "/threads", { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ session, title: "Sign-in fixture" })));
    assert.ok(thread.status >= 200 && thread.status < 300, thread.body);
    const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
    const { token } = db.prepare("SELECT token FROM sessions WHERE key=?").get(session);
    const call = async (name, args) => {
      const raw = await fetch(origin + "/mcp", { method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + token },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
      assert.equal(raw.status, 200);
      return (await raw.json()).result;
    };
    try {
      const sawPage = once(events, "site-page", { signal: AbortSignal.timeout(8000) });
      void sawPage.catch(() => {});
      const tab = engine === "chrome"
        ? await chromeTab(call, page + "/site-signin")
        : /Opened (fv_[a-z0-9_]+) on/.exec((await call("browser", { engine, action: "open", url: page + "/site-signin" })).content[0].text)?.[1];
      assert.ok(tab);
      const request = { site: new URL(page).hostname, tab, reason: "Sign in to the local fixture" };
      await sawPage.catch(err => { throw new Error(`No page load in ${engine} on tab ${tab}`, { cause: err }); });
      const asked = await call("sign_in", request);
      assert.equal(asked.isError ?? false, false, asked.content[0].text);
      assert.match(asked.content[0].text, /Asked lin@example.com to sign in/);
      const row = await signinState(db, data, session, "pending");
      const saved = JSON.parse(row.body);
      assert.equal(saved.tab, tab);
      assert.equal(saved.origin, page);
      const selected = db.prepare("SELECT card FROM entries WHERE thread=? AND ts=?").get(saved.thread, saved.cardTs);
      assert.deepEqual(JSON.parse(selected.card).signin.screen, "browser:" + tab);
      const path = "/browser/sign-ins/" + row.id;
      const action = (conn, verb, args) => adminCall(conn, "POST", path + "/" + verb,
        { "content-type": "application/json" }, Buffer.from(JSON.stringify(args)));
      assert.equal((await action(other, "deny", {})).status, 409);
      assert.equal((await call("sign_in", { site: request.site, stuck: "Use the card", tab })).isError ?? false, false);
      await signinState(db, data, session, "person");
      if (engine === "farview") {
        const rule = await action(member, "fill-for", { site: page, rule: { uri: page, match: 1 }, password: "unused" });
        assert.equal(rule.status, 409, rule.body);
        assert.equal(JSON.parse(rule.body).code, "signin_farview_unsupported");
      }
      const submitted = once(events, "site-login", { signal: AbortSignal.timeout(18000) });
      void submitted.catch(() => {});
      const registered = passkeyExpected ? once(events, "site-passkey", { signal: AbortSignal.timeout(12000) }) : null;
      void registered?.catch(() => {});
      const keep = engine === "chrome";
      const filled = await action(member, engine === "chrome" ? "fill-for" : "fill", {
        username: "fixture", password: "local-only", keep, site: page, rule: { uri: page, match: 1 },
      });
      assert.equal(filled.status, 200, filled.body);
      const [payload] = await submitted.catch(err => {
        const ask = db.prepare("SELECT status, json_extract(body, '$.why') AS why FROM signin_asks WHERE id=?").get(row.id);
        throw new Error(`No form submission in ${engine}, request is ${ask?.status} (${ask?.why})`, { cause: err });
      });
      assert.deepEqual(payload, ["fixture", "local-only"]);
      const credential = registered ? (await registered)[0] : "";
      if (passkeyExpected) assert.match(credential, /^[a-zA-Z0-9_-]{20,}$/);
      const finished = await signinState(db, data, session, "left");
      assert.doesNotMatch(finished.body, /local-only/);
      const done = await call("sign_in", { site: request.site, done: true });
      assert.equal(done.isError ?? false, false, done.content[0].text);
      const closed = await signinState(db, data, session, "done");
      if (keep) {
        const { save: approval } = JSON.parse(closed.body);
        assert.match(approval, /^r_/);
        const pending = db.prepare("SELECT body FROM vault_requests WHERE ws=? AND id=?").get("team", approval);
        assert.doesNotMatch(pending.body, /private-cookie|local-only|privateKey/);
        const approve = conn => adminCall(conn, "POST", "/vault/plain/saves",
          { "content-type": "application/json" }, Buffer.from(JSON.stringify({ request: approval })));
        assert.equal((await approve(other)).status, 409);
        const approved = await approve(member);
        assert.equal(approved.status, 200, approved.body);
        const kept = db.prepare("SELECT body FROM signin_asks WHERE id=?").get(closed.id);
        assert.equal(JSON.parse(kept.body).kept, "granted");
        const items = db.prepare("SELECT json_extract(body,'$.fields') AS fields FROM vault_plain WHERE ws=? AND owner=?").all("team", "lin@example.com");
        const fields = items.map(item => JSON.parse(item.fields)).find(item => item.cookies);
        const state = JSON.parse(fields.cookies);
        const cookies = Array.isArray(state) ? state : state.cookies;
        assert.ok(cookies.some(cookie => cookie.name === "fixture_session" && cookie.value === "private-cookie"));
        if (passkeyExpected) {
          assert.equal(state.passkeys.length, 1);
          assert.equal(state.passkeys[0].rpId, request.site);
          assert.equal(state.passkeys[0].credentialId.replace(/=+$/, "").replaceAll("+", "-").replaceAll("/", "_"), credential);
        }
      }
      const direct = { kind: "browser", name: "Browser save fixture", about: "Local test site", reason: "Keep the current sign-in", hosts: [request.site] };
      const supplied = await call("secret_save", { ...direct, value: "this tool cannot supply cookie data" });
      assert.equal(supplied.isError, true, supplied.content[0].text);
      assert.match(supplied.content[0].text, /read from the browser/);
      const save = await call("secret_save", direct);
      assert.equal(save.isError ?? false, false, `${engine}: ${save.content[0].text}`);
      const approval = /request (r_[A-Z0-9]+)/.exec(save.content[0].text)?.[1];
      assert.ok(approval, save.content[0].text);
      const pending = db.prepare("SELECT body FROM vault_requests WHERE ws='team' AND id=?").get(approval);
      assert.doesNotMatch(pending.body, /private-cookie|local-only|privateKey/);
      assert.equal(JSON.parse(pending.body).save.typed, undefined);
      const denied = await adminCall(other, "POST", "/vault/plain/saves", {}, Buffer.from(JSON.stringify({ request: approval })));
      assert.equal(denied.status, 409, denied.body);
      const approved = await adminCall(member, "POST", "/vault/plain/saves", {}, Buffer.from(JSON.stringify({ request: approval })));
      assert.equal(approved.status, 200, approved.body);
      const kept = db.prepare("SELECT json_extract(body,'$.fields.cookies') AS value FROM vault_plain WHERE ws='team' AND owner=? AND json_extract(body,'$.name')=? ORDER BY rowid DESC LIMIT 1").get("lin@example.com", direct.name);
      const snapshot = JSON.parse(kept.value);
      assert.ok((snapshot.cookies ?? snapshot).some(cookie => cookie.name === "fixture_session" && cookie.value === "private-cookie"));
    } finally { db.close(); }
  }
}
