import assert from "node:assert/strict";
import test from "node:test";

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(k: string): string | null { return this.map.get(k) ?? null; }
  setItem(k: string, v: string): void { this.map.set(k, v); }
  removeItem(k: string): void { this.map.delete(k); }
}

test("web/src/login/signin.ts asks which account only after a sign-out or when asked, once", async () => {
  const { begin } = await import("../web/src/login/signin.ts");
  const { markSelectAccount } = await import("../web/src/login/select-account.ts");
  const prevSession = (globalThis as Record<string, unknown>).sessionStorage;
  const prevLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  const session = new MemoryStorage();
  const went: string[] = [];
  const at = (search: string) => Object.defineProperty(globalThis, "location", {
    value: { origin: "https://app.example.test", search, assign: (u: string) => { went.push(u); } },
    configurable: true,
  });
  (globalThis as Record<string, unknown>).sessionStorage = session;
  try {
    at("?return_to=%2F");
    await begin("/", "Lin's browser");
    assert.match(went[0]!, /^\/v1\/auth\/google\/start\?/);
    assert.ok(!went[0]!.includes("prompt="), `a first sign-in asks nothing: ${went[0]}`);

    markSelectAccount();
    await begin("/", "Lin's browser");
    assert.equal(new URLSearchParams(went[1]!.split("?")[1]).get("prompt"), "select_account", `after a sign-out it asks which account: ${went[1]}`);
    assert.equal(session.getItem("stillfail.selectAccount"), null, "the mark is taken");
    await begin("/", "Lin's browser");
    assert.ok(!went[2]!.includes("prompt="), `asked once: ${went[2]}`);

    at("?prompt=select_account&return_to=%2F");
    await begin("/", "Lin's browser");
    assert.equal(new URLSearchParams(went[3]!.split("?")[1]).get("prompt"), "select_account", `the page asked for it: ${went[3]}`);
  } finally {
    if (prevSession === undefined) delete (globalThis as Record<string, unknown>).sessionStorage;
    else (globalThis as Record<string, unknown>).sessionStorage = prevSession;
    if (prevLocation) Object.defineProperty(globalThis, "location", prevLocation);
    else delete (globalThis as Record<string, unknown>).location;
  }
});

test("web/src/login/select-account.ts reads whether the core's address asks which account", async () => {
  const { asksSelectAccount } = await import("../web/src/login/select-account.ts");
  assert.equal(asksSelectAccount("https://cloud.example/v1/auth/google/start?state=s&name=n&prompt=select_account"), true);
  assert.equal(asksSelectAccount("https://cloud.example/v1/auth/google/start?state=s&name=n"), false);
  assert.equal(asksSelectAccount(""), false);
});

test("web/src/login/select-account.ts: a console's 切换账号 marks the next sign-in to ask which account; signing in with none does not", async () => {
  const { signInAnother } = await import("../web/src/login/select-account.ts");
  const { signInFrom } = await import("../web/src/login/return-to.ts");
  const prevSession = (globalThis as Record<string, unknown>).sessionStorage;
  const session = new MemoryStorage();
  (globalThis as Record<string, unknown>).sessionStorage = session;
  try {
    const at = { pathname: "/overview", search: "", hash: "" };
    assert.equal(signInFrom(at), "/login?return_to=%2Foverview");
    assert.equal(session.getItem("stillfail.selectAccount"), null, "the console's first sign-in (no account) marks nothing");
    assert.equal(signInAnother(at), "/login?return_to=%2Foverview");
    assert.equal(session.getItem("stillfail.selectAccount"), "1", "switching account marks the next sign-in");
  } finally {
    if (prevSession === undefined) delete (globalThis as Record<string, unknown>).sessionStorage;
    else (globalThis as Record<string, unknown>).sessionStorage = prevSession;
  }
});
