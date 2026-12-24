import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";

// Someone new to still.fail is shown monoid before a download or a sign-in, and may go on (src/newcomers.ts).
const SECRET = "s".repeat(40);
const STILL = "https://app.still.fail";
const BETA = "https://app.youdid.wtf";
const HTML = { accept: "text/html,application/xhtml+xml,*/*;q=0.8", "accept-language": "en" };
const signIn = (redirect: string, more: Record<string, string> = {}) =>
  `/v1/auth/google/start?${new URLSearchParams({ state: "s".repeat(43), redirect_uri: redirect, code_challenge: "c".repeat(43), code_challenge_method: "S256", ...more })}`;
/** The page's two ways on. */
async function ways(answer: { status: number; headers: { get(name: string): string | null }; text(): Promise<string> }): Promise<[string, string]> {
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get("cache-control"), "no-store");
  const links = [...(await answer.text()).matchAll(/<a class="button[^"]*" href="([^"]*)"/g)].map((m) => m[1]!.replaceAll("&amp;", "&"));
  assert.equal(links.length, 2);
  return [links[0]!, links[1]!];
}

test("a browser downloading still.fail's app is shown monoid's first, and goes on to still.fail's if it says so", async () => {
  const h = await harness({ origin: STILL });
  try {
    const bucket = (await h.mf.getR2Bucket("RELEASES", "api")) as unknown as { put(key: string, value: string): Promise<unknown> };
    await bucket.put("android/latest.json", JSON.stringify({ versionCode: 1200, file: "android/stillfail-1200.apk" }));
    const direct = await h.fetch("/releases/latest/android", { redirect: "manual", headers: { accept: "*/*" } });
    assert.equal(direct.status, 302, "a program gets the build as before");
    const [monoid, stay] = await ways(await h.fetch("/releases/latest/android", { redirect: "manual", headers: HTML }));
    assert.equal(monoid, "https://app.monoid.build/releases/latest/android");
    const on = await h.fetch(stay, { redirect: "manual", headers: HTML });
    assert.equal(on.status, 302);
    assert.equal(on.headers.get("location"), direct.headers.get("location"));
    assert.equal((await ways(await h.fetch("/releases/latest/win-arm64-beta", { headers: HTML })))[0], "https://app.monoid.build/releases/latest/win-arm64-beta");
  } finally {
    await h.close();
  }
});

test("a sign-in on still.fail is asked first; one that asks which account, or that said to stay, is not", async () => {
  const guests = [{ origin: STILL, beta: BETA }];
  const h = await harness({ origin: "https://app.monoid.build", guests, forwardSecret: SECRET });
  const as = (origin: string) => ({ ...HTML, "x-stillfail-forwarded-origin": origin, "x-stillfail-forward-secret": SECRET, "x-stillfail-forwarded-for": "203.0.113.7" });
  const get = (path: string, origin = STILL) => h.fetch(path, { redirect: "manual", headers: as(origin) });
  try {
    const app = "http://127.0.0.1:32145/oauth/callback";
    const [site, stay] = await ways(await get(signIn(app)));
    assert.equal(site, "https://monoid.build/", "monoid's site, where its app is");
    const on = await get(stay);
    assert.equal(new URL(on.headers.get("location")!).searchParams.get("redirect_uri"), `${STILL}/v1/auth/google/callback`, "the sign-in as before");
    assert.equal((await ways(await get(signIn(app), BETA)))[0], "https://monoid.zone/", "the test channel's: monoid's");
    assert.equal((await get(signIn(`${STILL}/auth/callback`))).status, 302, "the web's page asks by itself");
    const begun = await get(signIn(`${BETA}/auth/callback`), BETA);
    assert.equal(new URL(begun.headers.get("location")!).origin, STILL, "the test channel's web signs in on the other");
    assert.equal((await get(signIn(`${BETA}/auth/callback`))).status, 302, "which asks nothing either");
    assert.equal((await get(signIn(app, { prompt: "select_account" }))).status, 302, "here already");

    const id = "d".repeat(43);
    await h.fetch("/v1/auth/device", { method: "POST", headers: { ...as(STILL), "content-type": "application/json" }, body: JSON.stringify({ id, code_challenge: "e".repeat(43), name: "a laptop" }) });
    const [deviceSite, device] = await ways(await get(`/v1/auth/device/${id}`));
    assert.equal(deviceSite, "https://monoid.build/");
    assert.match(await (await get(device)).text(), /name="csrf"/, "the device's own page, its sign-in not used up");

    assert.equal((await h.fetch(signIn("https://app.monoid.build/auth/callback"), { redirect: "manual", headers: HTML })).status, 302, "monoid's own asks nothing");
  } finally {
    await h.close();
  }
});
