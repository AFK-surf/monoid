import assert from "node:assert/strict";
import test from "node:test";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import { betaNamed, serveAdmin, serveWeb } from "../src/web.ts";
import selfhostStatic, { type StaticEnv } from "../selfhost/static.ts";
import { PRODUCTS, STILLFAIL } from "../../client/i18n/brand.ts";

// src/web.ts `packed`, read as it answers (test/hosts.test.ts has it in Miniflare, which keeps an answer's encoding to
// itself): the file the build brotlied, sent as it is and said to be brotli.

const env = { PUBLIC_ORIGIN: "https://app.example", BETA_ORIGIN: "https://beta.example" };
const app = "// the app, as app-web built it";
const files = (request: Request): Response => {
  const path = new URL(request.url).pathname;
  if (path === "/mbui/app.js") return new Response(app, { headers: { "content-type": "text/javascript" } });
  if (path === "/mbui/app.js.br") return new Response(brotliCompressSync(app));
  return new Response("<title>still.fail</title>", { headers: { "content-type": "text/html; charset=utf-8" } });
};

test("the app's script goes as its build brotlied it, said to be brotli, to a browser that takes it", async () => {
  for (const origin of [env.PUBLIC_ORIGIN, env.BETA_ORIGIN]) {
    const answer = await serveWeb(new Request(`${origin}/mbui/app.js?b=1`, { headers: { "accept-encoding": "gzip, br" } }), env, files);
    assert.equal(answer.headers.get("content-encoding"), "br", origin);
    assert.match(answer.headers.get("cache-control") ?? "", /no-transform/);
    assert.equal(answer.headers.get("content-type"), "text/javascript", origin);
    assert.equal(answer.headers.get("content-length"), null, origin);
    assert.equal(brotliDecompressSync(Buffer.from(await answer.arrayBuffer())).toString(), app, origin);
    const plain = await serveWeb(new Request(`${origin}/mbui/app.js?b=1`, { headers: { "accept-encoding": "gzip" } }), env, files);
    assert.equal(plain.headers.get("content-encoding"), null, origin);
    assert.doesNotMatch(plain.headers.get("cache-control") ?? "", /no-transform/);
    assert.equal(await plain.text(), app, origin);
  }
});

test("a console's request to add a station lets only a listed console in its form-action, and refuses another", async () => {
  const listed = { ...env, CONNECT_CONSOLES: "https://console.example, https://other.example" };
  const ask = (back: string) => new Request(`${env.PUBLIC_ORIGIN}/connect/station?return=${encodeURIComponent(back)}&state=sc_1&name=m1`);
  const csp = (answer: Response) => answer.headers.get("content-security-policy") ?? "";

  const taken = await serveWeb(ask("https://console.example/connect/station"), listed, files);
  assert.equal(taken.status, 200);
  assert.match(csp(taken), /form-action 'self' https:\/\/console\.example https:\/\/accounts\.google\.com;/);
  // A console asking for a provisioning key (`mode=provision`, web/src/pages/connect.tsx) is let in as the same console.
  const provision = await serveWeb(new Request(`${env.PUBLIC_ORIGIN}/connect/station?return=${encodeURIComponent("https://console.example/connect/station")}&state=sc_2&name=fleet&mode=provision`), listed, files);
  assert.equal(provision.status, 200);
  assert.match(csp(provision), /form-action 'self' https:\/\/console\.example https:\/\/accounts\.google\.com;/);

  for (const back of ["https://evil.example/connect/station", "https://console.example/other", "https://console.example/connect/station?x=1", "nonsense"]) {
    const refused = await serveWeb(ask(back), listed, files);
    assert.equal(refused.status, 302, back);
    assert.equal(refused.headers.get("location"), `${env.PUBLIC_ORIGIN}/connect/station?refused=1`, back);
  }
  // Listing none: every console refused. Any other page keeps the form-action it had.
  assert.equal((await serveWeb(ask("https://console.example/connect/station"), env, files)).status, 302);
  const other = await serveWeb(new Request(`${env.PUBLIC_ORIGIN}/login?return=${encodeURIComponent("https://console.example/connect/station")}`), listed, files);
  assert.doesNotMatch(csp(other), /console\.example/);
  assert.doesNotMatch(csp(await serveWeb(new Request(`${env.PUBLIC_ORIGIN}/connect/station?refused=1`), listed, files)), /console\.example/);
});

test("a Comma for Teams connect page allows only listed origins or ?signed=1, and refuses others", async () => {
  const listed = { ...env, CONNECT_COMMA_ORIGINS: "https://teams.bridge.surf, https://teams-staging.bridge.surf, http://localhost:3000" };
  const ask = (back: string) => new Request(`${env.PUBLIC_ORIGIN}/connect/comma?return=${encodeURIComponent(back)}&name=Acme`);
  const seen: string[] = [];
  const webFiles = (request: Request): Response => {
    seen.push(new URL(request.url).pathname);
    return files(request);
  };

  for (const ok of ["https://teams.bridge.surf", "https://teams-staging.bridge.surf/onboarding/team", "http://localhost:3000/onboarding"]) {
    const answer = await serveWeb(ask(ok), listed, webFiles);
    assert.equal(answer.status, 200, ok);
    assert.equal(answer.headers.get("cross-origin-opener-policy"), null, ok);
  }
  assert.deepEqual(seen, ["/web", "/web", "/web"]);

  // Sign-in landing page (?signed=1 with no return) renders directly without redirect.
  const signed = await serveWeb(new Request(`${env.PUBLIC_ORIGIN}/connect/comma?signed=1`), listed, webFiles);
  assert.equal(signed.status, 200);
  // Already refused (?refused=1 with no return) renders directly without redirect loop.
  const refusedPage = await serveWeb(new Request(`${env.PUBLIC_ORIGIN}/connect/comma?refused=1`), listed, webFiles);
  assert.equal(refusedPage.status, 200);

  // Unlisted, missing, non-HTTPS non-localhost, credentialed, or malformed return redirects to ?refused=1.
  const badUrls = [
    `${env.PUBLIC_ORIGIN}/connect/comma`,
    `${env.PUBLIC_ORIGIN}/connect/comma?signed=1&return=${encodeURIComponent("https://evil.example")}`,
    `${env.PUBLIC_ORIGIN}/connect/comma?return=${encodeURIComponent("https://evil.example")}`,
    `${env.PUBLIC_ORIGIN}/connect/comma?return=${encodeURIComponent("http://teams.bridge.surf")}`,
    `${env.PUBLIC_ORIGIN}/connect/comma?return=${encodeURIComponent("javascript:alert(1)")}`,
    `${env.PUBLIC_ORIGIN}/connect/comma?return=${encodeURIComponent("https://user:pass@teams.bridge.surf")}`,
    `${env.PUBLIC_ORIGIN}/connect/comma?return=not-a-url`,
  ];
  for (const raw of badUrls) {
    const refused = await serveWeb(new Request(raw), listed, files);
    assert.equal(refused.status, 302, raw);
    assert.equal(refused.headers.get("location"), `${env.PUBLIC_ORIGIN}/connect/comma?refused=1`, raw);
  }

  // Even if an insecure http:// non-localhost origin is misconfigured in env, it is refused.
  const insecureEnv = { ...env, CONNECT_COMMA_ORIGINS: "http://teams.bridge.surf" };
  assert.equal((await serveWeb(ask("http://teams.bridge.surf"), insecureEnv, files)).status, 302);
  // Listing none refuses all return requests.
  assert.equal((await serveWeb(ask("https://teams.bridge.surf"), env, files)).status, 302);
});

test("the test channel's pages say its name, for monoid's (app.monoid.zone) as for still.fail's: the word, never a host or an address", () => {
  const monoid = PRODUCTS[0]!.product;
  assert.equal(betaNamed("monoid · the app", monoid), "monoid.zone · the app");
  assert.equal(betaNamed("still.fail · the app", STILLFAIL), "youdid.wtf · the app");
  for (const kept of ["https://app.monoid.build/x", "hi@monoid.build", "app.monoid.zone", "monoid.site.locale", "@monoid/ui"]) assert.equal(betaNamed(kept, monoid), kept);
  for (const kept of ["https://app.still.fail/x", "hi@still.fail", "stillfail"]) assert.equal(betaNamed(kept, STILLFAIL), kept);
});

test("a Brotli GET reads only the packed wasm and keeps the app's headers", async () => {
  for (const origin of [env.PUBLIC_ORIGIN, env.BETA_ORIGIN]) {
    const seen: string[] = [];
    const req = new Request(origin + "/mbui/stillfail_web.wasm?b=abc", { headers: { "accept-encoding": "gzip" } });
    Object.assign(req, { cf: { clientAcceptEncoding: "gzip, BR; q=0.8" } });
    const bytes = Uint8Array.of(0, 97, 115, 109);
    const answer = await serveWeb(req, env, (r) => {
      seen.push(new URL(r.url).pathname);
      return new Response(brotliCompressSync(bytes), { headers: { "content-type": "application/octet-stream", "content-length": "8" } });
    });
    assert.deepEqual(seen, ["/mbui/stillfail_web.wasm.br", "/build.json"]);
    assert.equal(answer.headers.get("content-type"), "application/wasm");
    assert.equal(answer.headers.get("content-encoding"), "br");
    assert.equal(answer.headers.get("content-length"), null);
    assert.match(answer.headers.get("vary") ?? "", /accept-encoding/i);
    assert.match(answer.headers.get("cache-control") ?? "", /immutable/);
    assert.match(answer.headers.get("cache-control") ?? "", /no-transform/);
    assert.equal(answer.headers.get("x-robots-tag"), origin === env.BETA_ORIGIN ? "noindex, nofollow" : null);
    assert.equal(answer.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(brotliDecompressSync(Buffer.from(await answer.arrayBuffer())), Buffer.from(bytes));
  }
});

test("core.wasm and the app's bridge .mjs files serve precompressed Brotli copies with full headers", async () => {
  const cases: [string, string, Uint8Array][] = [
    ["/mbui/host_webgpu.js?b=abc", "text/javascript", new TextEncoder().encode("export const webgpu = 1;")],
    ["/mbui/core.wasm?b=abc", "application/wasm", Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)],
    ["/mbui/stillfail_web.hot.wasm?b=abc&h=" + "1".repeat(64), "application/wasm", Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)],
    ["/mbui/stillfail_web.cold.wasm?b=abc&h=" + "2".repeat(64), "application/wasm", Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)],
    ["/mbui/core.hot.wasm?b=abc&h=" + "1".repeat(64), "application/wasm", Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)],
    ["/mbui/core.cold.wasm?b=abc&h=" + "2".repeat(64), "application/wasm", Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)],
    ["/mbui/stillfail_web.mjs?b=abc", "text/javascript", new TextEncoder().encode("export function bootStillfail() {}")],
    ["/mbui/pion_wasm_rt.mjs?b=abc", "text/javascript", new TextEncoder().encode("export const rt = 1;")],
    ["/mbui/pion_wasm_rt_web.mjs?b=abc", "text/javascript", new TextEncoder().encode("export const webRt = 1;")],
    ["/mbui/pion_host_bridge.mjs?b=abc", "text/javascript", new TextEncoder().encode("export const host = 1;")],
    ["/mbui/pion_mbcore_bridge.mjs?b=abc", "text/javascript", new TextEncoder().encode("export const mbcore = 1;")],
    ["/mbui/pdf_provider.mjs?b=abc", "text/javascript", new TextEncoder().encode("export const pdf = 1;")],
    ["/mbui/words.mjs?b=abc", "text/javascript", new TextEncoder().encode("export const LANGS = [];")],
    ["/mbui/words-zh-TW.txt?b=abc", "text/plain; charset=utf-8", new TextEncoder().encode("k\u{1e}\u{1d}字\u{1e}\u{1d}\u{1d}")],
  ];
  for (const [path, contentType, bytes] of cases) {
    const seen: string[] = [];
    const req = new Request(env.PUBLIC_ORIGIN + path, { headers: { "accept-encoding": "gzip, br" } });
    const answer = await serveWeb(req, env, (r) => {
      seen.push(new URL(r.url).pathname);
      return new Response(brotliCompressSync(bytes), { headers: { "content-type": "application/octet-stream", "content-length": "99" } });
    });
    assert.deepEqual(seen, [new URL(env.PUBLIC_ORIGIN + path).pathname + ".br", "/build.json"], path);
    assert.equal(answer.headers.get("content-type"), contentType, path);
    assert.equal(answer.headers.get("content-encoding"), "br", path);
    assert.equal(answer.headers.get("content-length"), null, path);
    assert.match(answer.headers.get("vary") ?? "", /accept-encoding/i, path);
    assert.match(answer.headers.get("cache-control") ?? "", /immutable/, path);
    assert.match(answer.headers.get("cache-control") ?? "", /no-transform/, path);
    assert.equal(answer.headers.get("x-content-type-options"), "nosniff", path);
    assert.deepEqual(brotliDecompressSync(Buffer.from(await answer.arrayBuffer())), Buffer.from(bytes), path);
  }
});

test("Brotli exclusions, ranges, preconditions and other methods use only the original", async () => {
  const cases: [string, Record<string, string>, string?][] = [
    ["GET", {}, "br;q=0, gzip"], ["GET", {}, ""], ["GET", { "accept-encoding": "gzip, br ; q=0.000" }],
    ["GET", { range: "bytes=0-7" }], ["HEAD", {}], ["POST", {}],
  ];
  for (const field of ["if-none-match", "if-match", "if-range", "if-modified-since", "if-unmodified-since"]) cases.push(["GET", { [field]: "*" }]);
  for (const [method, headers, original] of cases) {
    const request = new Request(env.PUBLIC_ORIGIN + "/mbui/app.js", { method, headers: { "accept-encoding": "br", ...headers } });
    if (original !== undefined) Object.assign(request, { cf: { clientAcceptEncoding: original } });
    const answer = await serveWeb(request, env, (r) => {
      assert.equal(r, request);
      return files(r);
    });
    assert.equal(answer.headers.get("content-encoding"), null);
    assert.match(answer.headers.get("vary") ?? "", /accept-encoding/i);
  }
});

test("a missing, encoded or HTML Brotli copy falls back to the original response", async () => {
  for (const copy of [new Response(null, { status: 404 }), files(new Request(env.PUBLIC_ORIGIN)), new Response("encoded", { headers: { "content-encoding": "gzip" } })]) {
    const paths: string[] = [];
    const request = new Request(env.PUBLIC_ORIGIN + "/mbui/host.js?b=1", { headers: { "accept-encoding": "br" } });
    const answer = await serveWeb(request, env, (r) => {
      const path = new URL(r.url).pathname;
      paths.push(path);
      return path.endsWith(".br") ? copy : new Response("plain", { headers: { "content-type": "text/javascript" } });
    });
    assert.deepEqual(paths, ["/mbui/host.js.br", "/mbui/host.js", "/build.json"]);
    assert.doesNotMatch(answer.headers.get("cache-control") ?? "", /no-transform/);
    assert.equal(answer.headers.get("content-encoding"), null);
    assert.equal(answer.headers.get("content-type"), "text/javascript");
    assert.equal(await answer.text(), "plain");
  }
  // A missing core.wasm.br that falls back to the SPA index.html must never be served as text/html.
  const coreBytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
  for (const origin of [env.PUBLIC_ORIGIN, env.BETA_ORIGIN]) {
    const corePaths: string[] = [];
    const coreAnswer = await serveWeb(
      new Request(origin + "/mbui/core.wasm?b=1", { headers: { "accept-encoding": "br" } }),
      env,
      (r) => {
        const path = new URL(r.url).pathname;
        corePaths.push(path);
        return path.endsWith(".br")
          ? new Response("<!doctype html>", { headers: { "content-type": "text/html; charset=utf-8" } })
          : new Response(coreBytes, { headers: { "content-type": "application/wasm" } });
      },
    );
    assert.deepEqual(corePaths, ["/mbui/core.wasm.br", "/mbui/core.wasm", "/build.json"]);
    assert.equal(coreAnswer.headers.get("content-type"), "application/wasm");
    assert.equal(coreAnswer.headers.get("content-encoding"), null);
    assert.match(coreAnswer.headers.get("vary") ?? "", /accept-encoding/i);
    assert.match(coreAnswer.headers.get("cache-control") ?? "", /immutable/);
    assert.doesNotMatch(coreAnswer.headers.get("cache-control") ?? "", /no-transform/);
    assert.equal(coreAnswer.headers.get("x-robots-tag"), origin === env.BETA_ORIGIN ? "noindex, nofollow" : null);
    assert.deepEqual(new Uint8Array(await coreAnswer.arrayBuffer()), coreBytes);
  }
});

test("only successful versioned app files and hashed Vite assets can stay in the cache", async () => {
  const cache = async (path: string, type: string, status = 200) => {
    const response = await serveWeb(new Request(env.PUBLIC_ORIGIN + path), env, () => new Response("", { status, headers: { "content-type": type } }));
    return response.headers.get("cache-control") ?? "";
  };
  for (const [name, type] of [["core-Dh_7sT-2.js", "text/javascript"], ["inter-B0987aCd.woff2", "font/woff2"], ["sqlite3-BkFhSGt9.wasm", "application/wasm"], ["main-DGw3jgp1.css", "text/css"]]) {
    const path = "/assets/" + name;
    assert.match(await cache(path, type), /immutable/);
    assert.doesNotMatch(await cache(path, type, 404), /immutable/);
    assert.equal(await cache(path, "text/html; charset=utf-8"), "no-store");
  }
  for (const path of ["/assets/main.js", "/assets/a-short.js", "/main-Dh_7sT-2.js", "/assets/a-Dh_7sT-2.json", "/build.json", "/sw.js", "/mbui/app.js", "/mbui/host.js?b="]) {
    assert.doesNotMatch(await cache(path, "text/javascript"), /immutable/, path);
  }
});

test("the core gets the correct MIME type and other assets never probe for a copy", async () => {
  for (const path of ["/assets/worker-Dh_7sT-2.js", "/assets/sqlite3-BkFhSGt9.wasm", "/assets/stillfail_iroh_wasm_bg-BkFhSGt9.wasm"]) {
    const request = new Request(env.PUBLIC_ORIGIN + path, { headers: { "accept-encoding": "br" } });
    Object.assign(request, { cf: { clientAcceptEncoding: null } });
    const answer = await serveWeb(request, env, (r) => {
      assert.equal(new URL(r.url).pathname, path + ".br");
      return new Response(brotliCompressSync(path));
    });
    assert.equal(answer.headers.get("content-type"), path.endsWith(".wasm") ? "application/wasm" : "text/javascript");
    assert.match(answer.headers.get("cache-control") ?? "", /immutable/);
    assert.equal(answer.headers.get("content-encoding"), "br");
    assert.equal(brotliDecompressSync(Buffer.from(await answer.arrayBuffer())).toString(), path);
  }
  for (const path of ["/assets/worker.js", "/assets/worker-Dh_7sT-2.wasm", "/assets/main-Dh_7sT-2.js", "/mbui/pdf-worker.wasm", "/mbui/ghostty-vt.wasm"]) {
    const request = new Request(env.PUBLIC_ORIGIN + path, { headers: { "accept-encoding": "br" } });
    await serveWeb(request, env, (r) => {
      assert.equal(r, request);
      return new Response("plain");
    });
  }
});

test("the console keeps its hashed files for good, its page never, and a hashed file that is gone is a 404 kept nowhere", async () => {
  const origin = "https://admin.example";
  const page = "<!doctype html><title>console</title>";
  // (the console's files as Cloudflare serves them: what is not there falls back to its page, 200)
  const built: Record<string, [string, string]> = {
    "/assets/index-AAAAAAAA.js": ["text/javascript", "// v1"],
    "/assets/index-BGOKHVID.css": ["text/css", "a{}"],
    "/assets/inter-latin-wght-normal-Dx4kXJAl.woff2": ["font/woff2", "font"],
    "/assets/main.js": ["text/javascript", "// unhashed"],
  };
  const consoleFiles = (request: Request): Response => {
    const file = built[new URL(request.url).pathname];
    return file ? new Response(file[1], { headers: { "content-type": file[0] } }) : new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } });
  };
  const ask = (path: string) => serveAdmin(new Request(`${origin}${path}`), consoleFiles);
  for (const path of ["/assets/index-AAAAAAAA.js", "/assets/index-BGOKHVID.css", "/assets/inter-latin-wght-normal-Dx4kXJAl.woff2"]) {
    const answer = await ask(path);
    assert.equal(answer.status, 200, path);
    assert.equal(answer.headers.get("cache-control"), "public, max-age=31536000, immutable", path);
    assert.equal(answer.headers.get("x-content-type-options"), "nosniff", path);
  }
  const gone = await ask("/assets/gone-BBBBBBBB.js");
  assert.equal(gone.status, 404);
  assert.equal(gone.headers.get("cache-control"), "no-store");
  assert.doesNotMatch(await gone.text(), /<title>/);
  for (const path of ["/", "/overview", "/users/u1?q=a"]) {
    const answer = await ask(path);
    assert.equal(answer.status, 200, path);
    assert.equal(answer.headers.get("cache-control"), "no-store", path);
    assert.match(answer.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/, path);
    assert.equal(answer.headers.get("referrer-policy"), "no-referrer", path);
    assert.equal(await answer.text(), page, path);
  }
  assert.doesNotMatch((await ask("/assets/main.js")).headers.get("cache-control") ?? "", /immutable/, "an unhashed file is not kept for good");
  // A build rolled back: the same name is the file again, never the page a browser kept for it meanwhile.
  delete built["/assets/index-AAAAAAAA.js"];
  assert.equal((await ask("/assets/index-AAAAAAAA.js")).status, 404);
  built["/assets/index-AAAAAAAA.js"] = ["text/javascript", "// v1"];
  const back = await ask("/assets/index-AAAAAAAA.js");
  assert.equal([back.status, await back.text()].join(" "), "200 // v1");
});

test("over HTTPS every answer of the app's and the console's hosts says HSTS, a redirect and a Brotli copy too; over HTTP none does", async () => {
  const hsts = (answer: Response) => answer.headers.get("strict-transport-security");
  const listed = { ...env, PUBLIC_ORIGIN_ALIASES: "https://old.example,http://old-plain.example", CONNECT_CONSOLES: "https://console.example" };
  const httpEnv = { PUBLIC_ORIGIN: "http://app.example", PUBLIC_ORIGIN_ALIASES: "http://old-plain.example", CONNECT_CONSOLES: "https://console.example" };
  const refused = (origin: string) => new Request(`${origin}/connect/station?return=${encodeURIComponent("https://evil.example/connect/station")}`);

  const page = await serveWeb(new Request(`${env.PUBLIC_ORIGIN}/`), env, files);
  assert.equal(hsts(page), "max-age=31536000");
  assert.doesNotMatch(hsts(page)!, /includeSubDomains|preload/);
  const packed = await serveWeb(new Request(`${env.PUBLIC_ORIGIN}/mbui/app.js?b=1`, { headers: { "accept-encoding": "br" } }), env, files);
  assert.equal(packed.headers.get("content-encoding"), "br");
  assert.equal(hsts(packed), "max-age=31536000");
  assert.equal(brotliDecompressSync(Buffer.from(await packed.arrayBuffer())).toString(), app);
  const moved = await serveWeb(new Request("https://old.example/chats?x=1"), listed, files);
  assert.equal(moved.status, 302);
  assert.equal(moved.headers.get("location"), `${env.PUBLIC_ORIGIN}/chats?x=1`);
  assert.equal(hsts(moved), "max-age=31536000");
  const no = await serveWeb(refused(env.PUBLIC_ORIGIN), listed, files);
  assert.equal(no.status, 302);
  assert.equal(hsts(no), "max-age=31536000");
  assert.equal(hsts(await serveAdmin(new Request("https://admin.example/"), files)), "max-age=31536000");
  assert.equal(hsts(await serveAdmin(new Request("https://admin.example/assets/gone-12345678.js"), files)), "max-age=31536000");

  assert.equal(hsts(await serveWeb(new Request("http://app.example/"), httpEnv, files)), null);
  assert.equal(hsts(await serveWeb(new Request("http://app.example/mbui/app.js?b=1", { headers: { "accept-encoding": "br" } }), httpEnv, files)), null);
  const movedPlain = await serveWeb(new Request("http://old-plain.example/chats"), httpEnv, files);
  assert.equal(movedPlain.status, 302);
  assert.equal(hsts(movedPlain), null);
  assert.equal(hsts(await serveWeb(refused("http://app.example"), httpEnv, files)), null);
  assert.equal(hsts(await serveAdmin(new Request("http://admin.example/"), files)), null);
  assert.equal(hsts(await serveAdmin(new Request("http://admin.example/assets/gone-12345678.js"), files)), null);
});

test("versioned /mbui/ assets are immutable only when ?b= matches deployed build.json appVersion, and stale ?b= gets no-store", async () => {
  const js = "export const webgpu = 2;";
  const br = brotliCompressSync(js);
  let buildReads = 0;
  const v2Assets = (request: Request): Response => {
    const path = new URL(request.url).pathname;
    if (path === "/build.json") {
      buildReads += 1;
      return new Response(JSON.stringify({ version: "0.1.2", build: 2, revision: "b".repeat(40), appVersion: "v2" }), {
        headers: { "content-type": "application/json" },
      });
    }
    if (path === "/mbui/host_webgpu.js") return new Response(js, { headers: { "content-type": "text/javascript" } });
    if (path === "/mbui/host_webgpu.js.br") return new Response(br);
    return new Response("Not found", { status: 404 });
  };

  for (const origin of [env.PUBLIC_ORIGIN, env.BETA_ORIGIN]) {
    const currentPlain = await serveWeb(new Request(`${origin}/mbui/host_webgpu.js?b=v2`, { headers: { "accept-encoding": "gzip" } }), env, v2Assets);
    assert.equal(currentPlain.status, 200, origin);
    assert.equal(currentPlain.headers.get("cache-control"), "public, max-age=31536000, immutable", origin);
    assert.equal(currentPlain.headers.get("content-encoding"), null, origin);
    assert.equal(await currentPlain.text(), js, origin);

    const currentBr = await serveWeb(new Request(`${origin}/mbui/host_webgpu.js?b=v2`, { headers: { "accept-encoding": "gzip, br" } }), env, v2Assets);
    assert.equal(currentBr.status, 200, origin);
    assert.equal(currentBr.headers.get("cache-control"), "public, max-age=31536000, immutable, no-transform", origin);
    assert.equal(currentBr.headers.get("content-encoding"), "br", origin);
    assert.match(currentBr.headers.get("vary") ?? "", /accept-encoding/i, origin);
    assert.equal(brotliDecompressSync(Buffer.from(await currentBr.arrayBuffer())).toString(), js, origin);

    const stalePlain = await serveWeb(new Request(`${origin}/mbui/host_webgpu.js?b=v1`, { headers: { "accept-encoding": "gzip" } }), env, v2Assets);
    assert.equal(stalePlain.status, 200, origin);
    assert.equal(stalePlain.headers.get("cache-control"), "no-store", origin);
    assert.doesNotMatch(stalePlain.headers.get("cache-control") ?? "", /immutable|max-age=31536000/, origin);
    assert.equal(stalePlain.headers.get("content-encoding"), null, origin);
    assert.equal(await stalePlain.text(), js, origin);

    const staleBr = await serveWeb(new Request(`${origin}/mbui/host_webgpu.js?b=v1`, { headers: { "accept-encoding": "gzip, br" } }), env, v2Assets);
    assert.equal(staleBr.status, 200, origin);
    assert.equal(staleBr.headers.get("cache-control"), "no-store, no-transform", origin);
    assert.doesNotMatch(staleBr.headers.get("cache-control") ?? "", /immutable|max-age=31536000/, origin);
    assert.equal(staleBr.headers.get("content-encoding"), "br", origin);
    assert.match(staleBr.headers.get("vary") ?? "", /accept-encoding/i, origin);
    assert.equal(brotliDecompressSync(Buffer.from(await staleBr.arrayBuffer())).toString(), js, origin);
  }
  assert.equal(buildReads, 1, "build.json is cached per assets fetcher");

  // A separate assets callback with a different appVersion must not share cache with v2Assets.
  const v3Assets = (request: Request): Response => {
    const path = new URL(request.url).pathname;
    if (path === "/build.json") return new Response(JSON.stringify({ appVersion: "v3" }), { headers: { "content-type": "application/json" } });
    return new Response(js, { headers: { "content-type": "text/javascript" } });
  };
  const v2OnV3 = await serveWeb(new Request(`${env.PUBLIC_ORIGIN}/mbui/host_webgpu.js?b=v2`), env, v3Assets);
  assert.equal(v2OnV3.headers.get("cache-control"), "no-store");
  const v3OnV3 = await serveWeb(new Request(`${env.PUBLIC_ORIGIN}/mbui/host_webgpu.js?b=v3`), env, v3Assets);
  assert.equal(v3OnV3.headers.get("cache-control"), "public, max-age=31536000, immutable");
});

test("missing or incomplete build.json falls back to immutable without throwing or leaking streams", async () => {
  const js = "export const webgpu = 1;";
  const makeStream = (onCancel: () => void) => new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode("ignored")); },
    cancel() { onCancel(); },
  });

  // 404 and SPA text/html build.json cancel their body streams and fall back to immutable.
  for (const [status, type] of [[404, "text/plain"], [200, "text/html; charset=utf-8"]] as const) {
    let cancelled = false;
    const answer = await serveWeb(new Request(`${env.PUBLIC_ORIGIN}/mbui/host_webgpu.js?b=v1`), env, (r) => {
      if (new URL(r.url).pathname === "/build.json") {
        return new Response(makeStream(() => { cancelled = true; }), { status, headers: { "content-type": type } });
      }
      return new Response(js, { headers: { "content-type": "text/javascript" } });
    });
    assert.equal(answer.status, 200);
    assert.equal(answer.headers.get("cache-control"), "public, max-age=31536000, immutable");
    assert.equal(cancelled, true, `body stream cancelled for ${status} ${type}`);
  }

  // build.json without appVersion or with invalid JSON falls back to immutable.
  for (const body of [JSON.stringify({ version: "0.1.1", build: 1 }), JSON.stringify({ appVersion: "" }), "not-json"]) {
    const answer = await serveWeb(new Request(`${env.PUBLIC_ORIGIN}/mbui/host_webgpu.js?b=v1`), env, (r) => {
      if (new URL(r.url).pathname === "/build.json") return new Response(body, { headers: { "content-type": "application/json" } });
      return new Response(js, { headers: { "content-type": "text/javascript" } });
    });
    assert.equal(answer.headers.get("cache-control"), "public, max-age=31536000, immutable", body);
  }

  // A transient 500, 408 or 429 on build.json cancels its body, fails closed to no-store, and does not poison the cache.
  for (const transientStatus of [500, 408, 429] as const) {
    let attempt = 0;
    let cancelled = false;
    const flakyAssets = (r: Request): Response => {
      if (new URL(r.url).pathname === "/build.json") {
        attempt += 1;
        if (attempt === 1) return new Response(makeStream(() => { cancelled = true; }), { status: transientStatus });
        return new Response(JSON.stringify({ appVersion: "v2" }), { headers: { "content-type": "application/json" } });
      }
      return new Response(js, { headers: { "content-type": "text/javascript" } });
    };
    const first = await serveWeb(new Request(`${env.PUBLIC_ORIGIN}/mbui/host_webgpu.js?b=v1`), env, flakyAssets);
    assert.equal(first.headers.get("cache-control"), "no-store", `status ${transientStatus}`);
    assert.equal(cancelled, true, `body cancelled for status ${transientStatus}`);
    const second = await serveWeb(new Request(`${env.PUBLIC_ORIGIN}/mbui/host_webgpu.js?b=v1`), env, flakyAssets);
    assert.equal(second.headers.get("cache-control"), "no-store", `status ${transientStatus} retry stale`);
    const third = await serveWeb(new Request(`${env.PUBLIC_ORIGIN}/mbui/host_webgpu.js?b=v2`), env, flakyAssets);
    assert.equal(third.headers.get("cache-control"), "public, max-age=31536000, immutable", `status ${transientStatus} retry current`);
    assert.equal(attempt, 2, `status ${transientStatus} cached after recovery`);
  }

  // A thrown error reading build.json also fails closed to no-store and retries on the next request.
  let throwAttempts = 0;
  const throwingAssets = (r: Request): Response => {
    if (new URL(r.url).pathname === "/build.json") {
      throwAttempts += 1;
      if (throwAttempts === 1) throw new Error("transient io error");
      return new Response(JSON.stringify({ appVersion: "v2" }), { headers: { "content-type": "application/json" } });
    }
    return new Response(js, { headers: { "content-type": "text/javascript" } });
  };
  const failed = await serveWeb(new Request(`${env.PUBLIC_ORIGIN}/mbui/host_webgpu.js?b=v2`), env, throwingAssets);
  assert.equal(failed.headers.get("cache-control"), "no-store");
  const recovered = await serveWeb(new Request(`${env.PUBLIC_ORIGIN}/mbui/host_webgpu.js?b=v2`), env, throwingAssets);
  assert.equal(recovered.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(throwAttempts, 2);

  // Concurrent cold requests do not share an in-flight Promise across IoContexts; settled value is cached afterwards.
  let concurrentReads = 0;
  const resolvers: (() => void)[] = [];
  let bothStarted!: () => void;
  const waitBoth = new Promise<void>((resolve) => { bothStarted = resolve; });
  const concurrentAssets = (r: Request): Response | Promise<Response> => {
    if (new URL(r.url).pathname === "/build.json") {
      concurrentReads += 1;
      return new Promise<Response>((resolve) => {
        resolvers.push(() => resolve(new Response(JSON.stringify({ appVersion: "v2" }), { headers: { "content-type": "application/json" } })));
        if (resolvers.length === 2) bothStarted();
      });
    }
    return new Response(js, { headers: { "content-type": "text/javascript" } });
  };
  const p1 = serveWeb(new Request(`${env.PUBLIC_ORIGIN}/mbui/host_webgpu.js?b=v2`), env, concurrentAssets);
  const p2 = serveWeb(new Request(`${env.PUBLIC_ORIGIN}/mbui/host_webgpu.js?b=v1`), env, concurrentAssets);
  await waitBoth;
  assert.equal(concurrentReads, 2, "each cold request reads build.json in its own context");
  for (const done of resolvers) done();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(r2.headers.get("cache-control"), "no-store");
  const r3 = await serveWeb(new Request(`${env.PUBLIC_ORIGIN}/mbui/host_webgpu.js?b=v2`), env, concurrentAssets);
  assert.equal(r3.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(concurrentReads, 2, "settled appVersion is cached for later requests");
});

test("selfhost static web does not fall back to SPA index.html on transient build.json errors, and keeps 404 compatibility", async () => {
  const js = "export const webgpu = 2;";
  const br = brotliCompressSync(js);
  let buildStatus: 503 | 200 = 503;
  let cancelled503 = 0;
  let headersStatus: 503 | 200 = 503;
  const makeCancelledStream = () => new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode("unavailable")); },
    cancel() { cancelled503 += 1; },
  });
  const staticEnv: StaticEnv = {
    SITE: "web",
    HANDLING: { html: "auto", notFound: "single-page-application" },
    PUBLIC_ORIGIN: env.PUBLIC_ORIGIN,
    FILES: {
      fetch: async (request: Request) => {
        const path = new URL(request.url).pathname;
        if (path === "/_headers") {
          if (headersStatus === 503) return new Response("unavailable", { status: 503 });
          return new Response("/mbui/*\n  x-custom-rule: applied\n");
        }
        if (path === "/build.json") {
          if (buildStatus === 503) return new Response(makeCancelledStream(), { status: 503 });
          return new Response(JSON.stringify({ appVersion: "v2" }), { headers: { "content-type": "application/json" } });
        }
        if (path === "/mbui/host_webgpu.js") return new Response(js);
        if (path === "/mbui/host_webgpu.js.br") return new Response(br);
        if (path === "/index.html") return new Response("<title>still.fail</title>");
        return new Response("Not found", { status: 404 });
      },
    } as unknown as Fetcher,
  };

  // While /build.json returns 503, stale ?b=v1 must fail closed to no-store (never fall back to index.html -> immutable).
  const plain503 = await selfhostStatic.fetch(new Request(`${env.PUBLIC_ORIGIN}/mbui/host_webgpu.js?b=v1`, { headers: { "accept-encoding": "gzip" } }), staticEnv);
  assert.equal(plain503.status, 200);
  assert.equal(plain503.headers.get("cache-control"), "no-store");
  assert.equal(await plain503.text(), js);

  const br503 = await selfhostStatic.fetch(new Request(`${env.PUBLIC_ORIGIN}/mbui/host_webgpu.js?b=v1`, { headers: { "accept-encoding": "gzip, br" } }), staticEnv);
  assert.equal(br503.status, 200);
  assert.equal(br503.headers.get("cache-control"), "no-store, no-transform");
  assert.equal(br503.headers.get("content-encoding"), "br");
  assert.equal(brotliDecompressSync(Buffer.from(await br503.arrayBuffer())).toString(), js);
  assert.equal(cancelled503, 2, "503 build.json response streams are cancelled");

  // Once /build.json and /_headers recover to 200, version checks and _headers rules apply normally.
  buildStatus = 200;
  headersStatus = 200;
  const stalePlain = await selfhostStatic.fetch(new Request(`${env.PUBLIC_ORIGIN}/mbui/host_webgpu.js?b=v1`, { headers: { "accept-encoding": "gzip" } }), staticEnv);
  assert.equal(stalePlain.headers.get("cache-control"), "no-store");
  assert.equal(stalePlain.headers.get("x-custom-rule"), "applied");
  const currentPlain = await selfhostStatic.fetch(new Request(`${env.PUBLIC_ORIGIN}/mbui/host_webgpu.js?b=v2`, { headers: { "accept-encoding": "gzip" } }), staticEnv);
  assert.equal(currentPlain.headers.get("cache-control"), "public, max-age=31536000, immutable");
  const currentBr = await selfhostStatic.fetch(new Request(`${env.PUBLIC_ORIGIN}/mbui/host_webgpu.js?b=v2`, { headers: { "accept-encoding": "gzip, br" } }), staticEnv);
  assert.equal(currentBr.headers.get("cache-control"), "public, max-age=31536000, immutable, no-transform");

  // A genuine 404 on /build.json still keeps backward-compatible immutable behavior.
  const noBuildEnv: StaticEnv = {
    SITE: "web",
    HANDLING: { html: "auto", notFound: "single-page-application" },
    PUBLIC_ORIGIN: env.PUBLIC_ORIGIN,
    FILES: {
      fetch: async (request: Request) => {
        const path = new URL(request.url).pathname;
        if (path === "/mbui/host_webgpu.js") return new Response(js);
        if (path === "/index.html") return new Response("<title>still.fail</title>");
        return new Response("Not found", { status: 404 });
      },
    } as unknown as Fetcher,
  };
  const legacy = await selfhostStatic.fetch(new Request(`${env.PUBLIC_ORIGIN}/mbui/host_webgpu.js?b=v1`), noBuildEnv);
  assert.equal(legacy.status, 200);
  assert.equal(legacy.headers.get("cache-control"), "public, max-age=31536000, immutable");
});

test("the words a push is said in (/push-words/<lang>.json) are answered no-cache, a missing file is a 404 and never the app's page, and an old host does not redirect them", async () => {
  const withWords = (request: Request): Response => {
    const path = new URL(request.url).pathname;
    if (path === "/push-words/en.json") return new Response('{"cloud.notice.block":"Needs you · {text}"}', { headers: { "content-type": "application/json", "cache-control": "public, max-age=0, must-revalidate" } });
    return files(request);
  };
  const aliased = { ...env, PUBLIC_ORIGIN_ALIASES: "https://old.example" };
  for (const origin of [env.PUBLIC_ORIGIN, env.BETA_ORIGIN, "https://old.example"]) {
    const found = await serveWeb(new Request(`${origin}/push-words/en.json`), aliased, withWords);
    assert.equal(found.status, 200, origin);
    assert.equal(found.headers.get("cache-control"), "no-cache", origin);
    assert.match(found.headers.get("content-type") ?? "", /^application\/json/, origin);
    assert.equal((await found.json() as Record<string, string>)["cloud.notice.block"], "Needs you · {text}", origin);
    // (the single-page fallback answers a file that is not there with the app's page: a 404 here, on the test channel
    // too, which never runs the page through its HTMLRewriter)
    const missing = await serveWeb(new Request(`${origin}/push-words/ko.json`), aliased, withWords);
    assert.equal(missing.status, 404, origin);
    assert.equal(missing.headers.get("cache-control"), "no-store", origin);
    assert.equal(missing.headers.get("x-robots-tag"), origin === env.BETA_ORIGIN ? "noindex, nofollow" : null, origin);
    assert.doesNotMatch(await missing.text(), /<title>/, origin);
  }
  // a conditional request for the file there is is answered 304, revalidated again next time, never a 404
  const revalidated = (request: Request): Response => {
    const path = new URL(request.url).pathname;
    if (path === "/push-words/en.json" && request.headers.get("if-none-match") === '"w1"') return new Response(null, { status: 304, headers: { etag: '"w1"', "cache-control": "public, max-age=0, must-revalidate" } });
    if (path === "/push-words/gone.json") return new Response("nope", { status: 404, headers: { "content-type": "text/plain" } });
    return withWords(request);
  };
  for (const origin of [env.PUBLIC_ORIGIN, env.BETA_ORIGIN, "https://old.example"]) {
    const beta = origin === env.BETA_ORIGIN;
    const same = await serveWeb(new Request(`${origin}/push-words/en.json`, { headers: { "if-none-match": '"w1"' } }), aliased, revalidated);
    assert.equal(same.status, 304, origin);
    assert.equal(same.headers.get("cache-control"), "no-cache", origin);
    assert.equal(same.headers.get("etag"), '"w1"', origin);
    assert.equal(same.headers.get("x-robots-tag"), beta ? "noindex, nofollow" : null, origin);
    // (a file that is not there, in a form that needs no page rewriting: a 404 kept nowhere, hidden from search on the test channel)
    const gone = await serveWeb(new Request(`${origin}/push-words/gone.json`), aliased, revalidated);
    assert.equal(gone.status, 404, origin);
    assert.equal(gone.headers.get("cache-control"), "no-store", origin);
    assert.equal(gone.headers.get("x-robots-tag"), beta ? "noindex, nofollow" : null, origin);
  }
  // other pages of an old host still move
  assert.equal((await serveWeb(new Request("https://old.example/chats"), aliased, withWords)).status, 302);
});

test("mixed-case HTML Content-Type keeps no-store, rewritten beta responses drop stale ETag, and HEAD omits bodies", async () => {
  const manifest = '{"name":"still.fail","short_name":"still.fail","start_url":"./"}';
  const html = "<!doctype html><title>still.fail</title>";
  const makeCancelledStream = (text: string, onCancel: () => void) => new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(text)); },
    cancel() { onCancel(); },
  });

  // Mixed-case text/html gets Cache-Control: no-store on both web and admin hosts.
  const mixedHtml = () => new Response(html, { headers: { "content-type": "Text/HTML; charset=utf-8", etag: '"index-v1"' } });
  const webHtml = await serveWeb(new Request(`${env.PUBLIC_ORIGIN}/`), env, mixedHtml);
  assert.equal(webHtml.headers.get("cache-control"), "no-store");
  assert.equal(webHtml.headers.get("etag"), '"index-v1"');
  const adminHtml = await serveAdmin(new Request("https://admin.example/"), mixedHtml);
  assert.equal(adminHtml.headers.get("cache-control"), "no-store");

  // Beta HEAD /robots.txt returns headers with no body; GET still returns the disallow rules.
  const robotsHead = await serveWeb(new Request(`${env.BETA_ORIGIN}/robots.txt`, { method: "HEAD" }), env, files);
  assert.equal(robotsHead.status, 200);
  assert.equal(robotsHead.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(robotsHead.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(await robotsHead.text(), "");
  const robotsGet = await serveWeb(new Request(`${env.BETA_ORIGIN}/robots.txt`), env, files);
  assert.equal(await robotsGet.text(), "User-agent: *\nDisallow: /\n");

  // Beta /site.webmanifest drops stale stable ETag on GET and HEAD, strips concrete If-None-Match so stale clients
  // receive a fresh 200 without ETag while preserving If-None-Match: *, and HEAD cancels body and returns empty.
  let manifestCancelled = 0;
  const manifestAssets = (request: Request): Response => {
    const inm = request.headers.get("if-none-match");
    if (inm !== null && (inm.trim() === "*" || inm.includes('"manifest-v1"'))) {
      return new Response(null, { status: 304, headers: { etag: '"manifest-v1"' } });
    }
    if (request.method === "HEAD") {
      return new Response(makeCancelledStream(manifest, () => { manifestCancelled++; }), {
        headers: { "content-type": "application/manifest+json", "content-length": String(manifest.length), etag: '"manifest-v1"' },
      });
    }
    return new Response(manifest, {
      headers: { "content-type": "application/manifest+json", "content-length": String(manifest.length), etag: '"manifest-v1"' },
    });
  };
  const betaManifest = await serveWeb(new Request(`${env.BETA_ORIGIN}/site.webmanifest`), env, manifestAssets);
  assert.equal(betaManifest.status, 200);
  assert.equal(betaManifest.headers.get("etag"), null);
  assert.equal(betaManifest.headers.get("content-length"), null);
  assert.equal(betaManifest.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(await betaManifest.text(), '{"name":"youdid.wtf","short_name":"youdid.wtf","start_url":"./"}');

  const betaManifestHead = await serveWeb(new Request(`${env.BETA_ORIGIN}/site.webmanifest`, { method: "HEAD" }), env, manifestAssets);
  assert.equal(betaManifestHead.status, 200);
  assert.equal(betaManifestHead.headers.get("etag"), null);
  assert.equal(betaManifestHead.headers.get("content-length"), null);
  assert.equal(betaManifestHead.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(await betaManifestHead.text(), "");
  assert.equal(manifestCancelled, 1);

  const betaManifestRevalGet = await serveWeb(
    new Request(`${env.BETA_ORIGIN}/site.webmanifest`, { headers: { "if-none-match": '"manifest-v1"' } }),
    env,
    manifestAssets,
  );
  assert.equal(betaManifestRevalGet.status, 200);
  assert.equal(betaManifestRevalGet.headers.get("etag"), null);
  assert.equal(betaManifestRevalGet.headers.get("content-length"), null);
  assert.equal(betaManifestRevalGet.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(await betaManifestRevalGet.text(), '{"name":"youdid.wtf","short_name":"youdid.wtf","start_url":"./"}');

  const betaManifestRevalHead = await serveWeb(
    new Request(`${env.BETA_ORIGIN}/site.webmanifest`, { method: "HEAD", headers: { "if-none-match": '"manifest-v1"' } }),
    env,
    manifestAssets,
  );
  assert.equal(betaManifestRevalHead.status, 200);
  assert.equal(betaManifestRevalHead.headers.get("etag"), null);
  assert.equal(betaManifestRevalHead.headers.get("content-length"), null);
  assert.equal(betaManifestRevalHead.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(await betaManifestRevalHead.text(), "");
  assert.equal(manifestCancelled, 2);

  const betaManifestWildcard = await serveWeb(
    new Request(`${env.BETA_ORIGIN}/site.webmanifest`, { headers: { "if-none-match": "*" } }),
    env,
    manifestAssets,
  );
  assert.equal(betaManifestWildcard.status, 304);
  assert.equal(betaManifestWildcard.headers.get("etag"), null);
  assert.equal(betaManifestWildcard.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(await betaManifestWildcard.text(), "");

  const stableManifest = await serveWeb(new Request(`${env.PUBLIC_ORIGIN}/site.webmanifest`), env, manifestAssets);
  assert.equal(stableManifest.headers.get("etag"), '"manifest-v1"');
  assert.equal(await stableManifest.text(), manifest);

  for (const method of ["GET", "HEAD"] as const) {
    const stableManifest304 = await serveWeb(
      new Request(`${env.PUBLIC_ORIGIN}/site.webmanifest`, { method, headers: { "if-none-match": '"manifest-v1"' } }),
      env,
      manifestAssets,
    );
    assert.equal(stableManifest304.status, 304, method);
    assert.equal(stableManifest304.headers.get("etag"), '"manifest-v1"', method);
    assert.equal(await stableManifest304.text(), "", method);
  }

  // Beta HEAD and 304 HTML skip HTMLRewriter, drop stale ETag/content-length, and return no body.
  let htmlCancelled = false;
  const betaHtmlHead = await serveWeb(new Request(`${env.BETA_ORIGIN}/`, { method: "HEAD" }), env, () =>
    new Response(makeCancelledStream(html, () => { htmlCancelled = true; }), {
      headers: { "content-type": "Text/HTML; charset=utf-8", "content-length": String(html.length), etag: '"index-v1"' },
    }),
  );
  assert.equal(betaHtmlHead.status, 200);
  assert.equal(betaHtmlHead.headers.get("cache-control"), "no-store");
  assert.equal(betaHtmlHead.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(betaHtmlHead.headers.get("etag"), null);
  assert.equal(betaHtmlHead.headers.get("content-length"), null);
  assert.equal(await betaHtmlHead.text(), "");
  assert.equal(htmlCancelled, true);

  const betaHtml304 = await serveWeb(new Request(`${env.BETA_ORIGIN}/`), env, () =>
    new Response(null, { status: 304, headers: { "content-type": "Text/HTML; charset=utf-8", etag: '"index-v1"' } }),
  );
  assert.equal(betaHtml304.status, 304);
  assert.equal(betaHtml304.headers.get("cache-control"), "no-store");
  assert.equal(betaHtml304.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(betaHtml304.headers.get("etag"), null);
  assert.equal(await betaHtml304.text(), "");

  // HEAD on synthesized 404 responses (missing push-words and admin /assets/) omits body.
  for (const origin of [env.PUBLIC_ORIGIN, env.BETA_ORIGIN]) {
    const missingWordsHead = await serveWeb(new Request(`${origin}/push-words/ko.json`, { method: "HEAD" }), env, files);
    assert.equal(missingWordsHead.status, 404, origin);
    assert.equal(missingWordsHead.headers.get("cache-control"), "no-store", origin);
    assert.equal(await missingWordsHead.text(), "", origin);
  }
  const missingAdminAssetHead = await serveAdmin(new Request("https://admin.example/assets/gone-BBBBBBBB.js", { method: "HEAD" }), mixedHtml);
  assert.equal(missingAdminAssetHead.status, 404);
  assert.equal(missingAdminAssetHead.headers.get("cache-control"), "no-store");
  assert.equal(await missingAdminAssetHead.text(), "");
});
