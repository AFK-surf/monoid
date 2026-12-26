import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { ownRelay, parseRelays, relayName, relayUrl, waysOf, type Relays } from "../src/relays.ts";

test("relayUrl rejects empty query or fragment delimiters, control chars, bare userinfo, and missing //", () => {
  for (const bad of [
    "https://relay.example?",
    "https://relay.example#",
    "https://relay.example?#",
    "https://relay.example/relay?",
    "https://relay.example/relay#",
    "https://rel\tay.example",
    "https://rel\nay.example",
    "https://rel\ray.example",
    "https://relay.example/a\nb",
    "https://@relay.example",
    "https://:@relay.example",
    "https://:@relay.example/path",
    "https:relay.example",
    "http://relay.example",
  ]) {
    assert.equal(relayUrl(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }

  // Valid URLs stay accepted and canonicalized, including @ in path segments and http when insecure.
  assert.equal(relayUrl(" https://RELAY.EXAMPLE:443/ "), "https://relay.example");
  assert.equal(relayUrl("https://relay.example/v1/@team/"), "https://relay.example/v1/@team");
  assert.equal(relayUrl("https://[2001:db8::1]:8443/"), "https://[2001:db8::1]:8443");
  assert.equal(relayUrl("http://127.0.0.1:8787/", true), "http://127.0.0.1:8787");
  assert.equal(relayUrl("http://127.0.0.1:8787?", true), null);
});

test("relayName falls back without throwing on malformed or hostless URLs", () => {
  const r: Relays = {
    own: "https://app.still.fail",
    listed: [{ url: "https://sh.example", name: "Shanghai", target: null }],
  };
  assert.equal(relayName(r, "https://sh.example/"), "Shanghai");
  assert.equal(relayName(r, "https://other.example:8443"), "other.example:8443");
  assert.equal(relayName(r, "not-a-url"), "not-a-url");
  assert.equal(relayName(r, ""), "");
  assert.equal(relayName(r, "mailto:ops@example.com"), "mailto:ops@example.com");
});

test("ownRelay trims RELAY_URL and falls back to PUBLIC_ORIGIN when blank", () => {
  assert.equal(ownRelay({ PUBLIC_ORIGIN: "https://still.fail", RELAY_URL: "   " }), "https://still.fail");
  assert.equal(ownRelay({ PUBLIC_ORIGIN: "https://still.fail", RELAY_URL: " https://relay.still.fail " }), "https://relay.still.fail");
  assert.equal(ownRelay({ PUBLIC_ORIGIN: " https://still.fail " }), "https://still.fail");
});

test("parseRelays skips blank entries alongside non-strings", () => {
  assert.deepEqual(parseRelays(JSON.stringify(["https://a.example", "", "   ", 42, null, "lan"])), ["https://a.example", "lan"]);
});

test("waysOf omits custom relays that overlap active or quarantined official relays and deduplicates own", () => {
  const r: Relays = {
    own: "https://app.still.fail",
    listed: [
      { url: "https://sh.example", name: "Shanghai", target: null },
      { url: "https://dead.example", name: "Dead", target: null, quarantined: true },
    ],
  };

  // Promoted official relay, quarantined official relay, duplicate custom spellings, and blank entries.
  const ways = waysOf(
    r,
    [
      "https://SH.EXAMPLE/",
      "https://dead.example",
      "https://custom.example",
      "https://custom.example/",
      "   ",
    ],
    ["ours"],
  );

  const relaysOnly = ways.filter((w) => w.kind === "relay");
  assert.deepEqual(relaysOnly, [
    { id: "https://app.still.fail", kind: "relay", on: false },
    { id: "https://sh.example", kind: "relay", name: "Shanghai", on: false },
    { id: "https://custom.example", kind: "relay", own: true, on: true },
  ]);

  // Without another custom relay, disabling `ours` leaves zero relays on even when `own` still lists promoted/quarantined URLs.
  const noneCustom = waysOf(r, ["https://sh.example", "https://dead.example"], ["ours"]);
  assert.equal(noneCustom.some((w) => w.kind === "relay" && w.on), false);
});

test("promoting a workspace custom relay to official does not duplicate ways or bypass last_relay", async (t) => {
  const h = await harness();
  t.after(async () => {
    await h.close();
  });
  const admin = (path: string, body: unknown) =>
    h.fetch(path, {
      method: "POST",
      headers: { authorization: `Bearer ${h.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const alice = h.as(await h.login("alice"));
  const w = ((await (await alice("POST", "/v1/workspaces", { name: "PromotedRelay" })).json()) as { id: string }).id;

  // Invalid relay URL shapes must be rejected at admin registration.
  for (const bad of ["https://bad.example?", "https://bad.example#", "https://bad\t.example", "https://:@bad.example"]) {
    assert.equal((await admin("/v1/admin/relays/put", { url: bad, name: "Bad" })).status, 400, bad);
  }

  const promoted = "https://promoted.relay.example";
  assert.equal((await alice("PUT", `/v1/workspaces/${w}/relays`, { relays: [promoted] })).status, 200);
  assert.equal((await admin("/v1/admin/relays/put", { url: promoted, name: "Shanghai" })).status, 200);

  // Workspace view must show the promoted relay once as official, never duplicated as custom.
  const view = (await (await alice("GET", `/v1/workspaces/${w}`)).json()) as {
    ways: Array<{ id: string; kind: string; name?: string; own?: boolean; on: boolean }>;
  };
  const matches = view.ways.filter((x) => x.id === promoted);
  assert.equal(matches.length, 1);
  assert.equal(matches[0]?.own, undefined);
  assert.equal(matches[0]?.name, "Shanghai");

  // Disabling all official relays must fail 409 last_relay because no independent custom relay remains.
  const disableOurs = await alice("PUT", `/v1/workspaces/${w}/ways`, { way: "ours", on: false });
  assert.equal(disableOurs.status, 409);
  assert.deepEqual(await disableOurs.json(), { error: "last_relay" });

  // Even when the promoted official relay is quarantined, it must not reappear as own: true or bypass last_relay.
  const dir = await h.object("DIRECTORY", "primary");
  await dir.relaySetQuarantined([{ url: promoted, quarantined_at: h.now() }]);
  const viewQ = (await (await alice("GET", `/v1/workspaces/${w}`)).json()) as {
    ways: Array<{ id: string; kind: string; own?: boolean; on: boolean }>;
  };
  assert.equal(viewQ.ways.some((x) => x.id === promoted), false);
  const disableOursQ = await alice("PUT", `/v1/workspaces/${w}/ways`, { way: "ours", on: false });
  assert.equal(disableOursQ.status, 409);
  assert.deepEqual(await disableOursQ.json(), { error: "last_relay" });
});
