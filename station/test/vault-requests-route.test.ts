// What the vault's decision routes (api/routes/vault-requests.ts) and the sign-in card's (api/routes/signins.ts) answer
// when a decision is refused: its code in `errorCode` (the client takes "the request ended" and "not yours" by it), its
// words in the requester's language when a person causes it, a protocol's cause in English beside the generic code.
import assert from "node:assert/strict";
import { test } from "node:test";
import { routes as requestRoutes } from "../src/api/routes/vault-requests.ts";
import { routes as signInRoutes } from "../src/api/routes/signins.ts";
import type { Request } from "../src/api/request.ts";
import { code, genericCode, render } from "../src/ops/notice-code.ts";
import { cause, keyed, requestIs } from "../src/vault/why.ts";
import type { Why } from "../src/vault/why.ts";

const ask = (path: string, lang: "en" | "zh" = "en"): Request =>
  ({ method: "POST", path, query: [], headers: {}, body: Buffer.from("{}"), viewer: { workspace: "ws", email: "a@x.com", sub: "a" }, lang }) as never;

const answer = async (routes: ReturnType<typeof requestRoutes>, path: string, lang: "en" | "zh" = "en") => {
  const route = routes.find((x) => x.method === "POST" && x.pattern.test(path))!;
  const a = await route.handle(ask(path, lang), []);
  return { status: a.status, body: JSON.parse(String(a.body)) };
};

const withWhy = (why: Why | null) => {
  const fn = () => why;
  const secrets = {
    grantWhy: fn, denyWhy: fn, savedWhy: fn, describedWhy: fn, removedWhy: fn, browsedWhy: fn,
    grantPlainWhy: fn, denyPlainWhy: fn, describedPlainWhy: () => why!, removedPlainWhy: () => why!, savedPlainWhy: () => why!,
  };
  return requestRoutes({ secrets: secrets as never, plain: {} as never, lock: () => ({}) as never });
};

test("a decision on a request that ended is answered with that request's code", async () => {
  for (const status of ["granted", "denied", "expired", "withdrawn"]) {
    const routes = withWhy(requestIs(status));
    for (const path of ["/vault/grants", "/vault/denials", "/vault/saves", "/vault/plain/grants", "/vault/plain/denials", "/vault/plain/saves", "/vault/plain/described", "/vault/plain/removed"]) {
      const { status: http, body } = await answer(routes, path);
      assert.equal(http, 409, path);
      // (the English an older core matches, `/^the request is (granted|...)/`: ops/notice-code.ts `OLD_CORE_ENGLISH`)
      assert.deepEqual(body, { error: `the request is ${status}`, code: "vault_refused", errorCode: { key: `station.refused.request.${status}` } }, path);
    }
  }
});

test("a request that is not there is answered with the gone code, its words the English an older core matches", async () => {
  const gone = keyed("station.refused.request.gone");
  const { body } = await answer(withWhy(gone), "/vault/grants", "zh");
  assert.deepEqual(body.errorCode, { key: "station.refused.request.gone" });
  // (`/^no such .*request\b/` in a core from before codes; a new one says the code in its own language)
  assert.equal(body.error, "no such request");
  // (the body's members in the order Pion sends them: the words, their code, the route's own)
  assert.deepEqual(Object.keys(body), ["error", "errorCode", "code"]);
});

test("a protocol's refusal keeps its English beside the generic code of the status", async () => {
  const { status, body } = await answer(withWhy(cause("the grant is not for this request")), "/vault/grants", "zh");
  assert.equal(status, 409);
  assert.deepEqual(body, { error: "the grant is not for this request", code: "vault_refused", errorCode: genericCode(409) });
});

test("the sign-in card's refusals carry their code, the Farview one the code the app takes", async () => {
  const signIns = (why: Why | null) => ({ fillWhy: () => why, selfWhy: () => why, denyWhy: () => why }) as never;
  const post = async (why: Why | null, path: string, lang: "en" | "zh" = "en") => {
    const route = signInRoutes(signIns(why)).find((x) => x.pattern.test(path))!;
    const a = await route.handle(ask(path, lang), []);
    return { status: a.status, body: JSON.parse(String(a.body)) };
  };
  assert.deepEqual(await post(null, "/browser/sign-ins/g1/deny"), { status: 200, body: { ok: true } });
  const gone = await post(keyed("station.refused.signin.gone"), "/browser/sign-ins/g1/deny", "zh");
  assert.equal(gone.status, 409);
  assert.deepEqual(gone.body, { error: render(code("station.refused.signin.gone"), "zh"), code: "signin_refused", errorCode: { key: "station.refused.signin.gone" } });
  const farview = await post(keyed("station.refused.signin.farviewUnsupported"), "/browser/sign-ins/g1/fill", "zh");
  assert.equal(farview.body.code, "signin_farview_unsupported");
  assert.deepEqual(farview.body.errorCode, { key: "station.refused.signin.farviewUnsupported" });
  const bad = await post(null, "/browser/sign-ins/g1/fill-for");
  assert.equal(bad.status, 409);
  assert.deepEqual(bad.body, { error: "give site and rule: {uri, match: 0 or 1}", code: "signin_refused", errorCode: genericCode(409) });
});
