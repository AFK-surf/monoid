// A workspace's L4ES compute against a stand-in L4ES: connecting it by OAuth 2.0 (RFC 8414 metadata, authorization
// code with PKCE S256, RFC 7009 revocation), serverless stations made and deleted there, and Hub's wakes forwarded.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { macosBootCommand } from "../src/l4es.ts";
import { harness, L4ES_CLIENT, type OutboundRequest } from "./harness.ts";
import { hubIdentityPayload, makeHubIdentityKey, signHubServiceJwt } from "./hub-identity-fixture.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
const L4ES = "https://l4es.afk.surf";
const ACCESS = "sbx_app_example_access";
type Answer = Awaited<ReturnType<Harness["fetch"]>>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

async function enrollStation(h: Harness, token: string) {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const signature = hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(`stillfail-station-enroll-v1:${h.origin}:${token}:${id}`)));
  return h.fetch("/v1/stations/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, station: id, signature, version: "0.5.0" }) })
    .then(async (r) => ({ status: r.status, id, sign: async (text: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(text))) }));
}

/** Whether `authorization` is this cloud's client by client_secret_basic (RFC 6749 §2.3.1: id and secret each
 * form-urlencoded, then base64 of `id:secret`), as L4ES reads it. */
function basic(authorization: string | undefined): boolean {
  if (!authorization?.startsWith("Basic ")) return false;
  const [id = "", secret = ""] = atob(authorization.slice(6)).split(":");
  const decode = (v: string) => decodeURIComponent(v.replace(/\+/g, " "));
  return decode(id) === L4ES_CLIENT.id && decode(secret) === L4ES_CLIENT.secret;
}

type Call = { method: string; path: string; auth?: string; body: string };

/** A stand-in L4ES: its OAuth endpoints, sandboxes and volumes, and wakes; each call kept, answers settable. */
function fakeL4es() {
  const calls: Call[] = [];
  const state = {
    /** The code the token endpoint takes, and the PKCE challenge it was issued for (what the authorize URL said). */
    code: "", challenge: "",
    tokenError: null as string | null,
    /** L4ES no longer taking this cloud's client (its secret rotated there): `challenge`, 401 with `WWW-Authenticate:
     * Basic` (RFC 6749 §5.2); `body`, 400 `invalid_client` alone. */
    clientRefused: null as "challenge" | "body" | null,
    /** The token the token endpoint grants now, and the one the API takes. */
    access: ACCESS,
    /** What L4ES answers a sandbox's or a volume's delete with. */
    deleted: 204,
    /** The volume deletes L4ES refuses with 409 before it takes one: the sandbox's node not yet done ending it (L4ES
     * answers the sandbox's delete at once and ends a placed one afterwards). */
    volumeBusy: 0,
    /** Whether the token's member is still in the L4ES workspace (else its volumes are not listed to it either: 404). */
    member: true,
    create: { status: 201, body: JSON.stringify({ id: 34, name: "x", state: "pending" }) },
    /** The workspace's custom images (L4ES §27), as its images API keeps them. */
    images: [] as { name: string; sha256: string }[],
    /** Another create adds the same image just before this one's POST: answered 409, the name taken. */
    raced: false,
    wake: { status: 202, body: '{"status":"retry","code":"starting","retry_after_ms":1000}' },
    /** What L4ES answers a sandbox's read with (by its name). */
    sandbox: { status: 404, body: '{"error":"There is no sandbox named x."}' },
    /** What L4ES answers a sandbox's stop with, when not that it stops. */
    stop: undefined as { status: number; body: string } | undefined,
    /** What L4ES answers a volume's read with (by its name). */
    volume: { status: 404, body: '{"error":"There is no volume named x."}' },
  };
  const respond = (request: OutboundRequest) => {
    const url = new URL(request.url);
    const body = new TextDecoder().decode(request.body);
    calls.push({ method: request.method, path: url.pathname + url.search, auth: request.headers.authorization, body });
    const json = (status: number, value: unknown) => ({ status, body: JSON.stringify(value), headers: { "content-type": "application/json" } });
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json(200, { issuer: L4ES, authorization_endpoint: L4ES + "/oauth/authorize", token_endpoint: L4ES + "/oauth/token", revocation_endpoint: L4ES + "/oauth/revoke", response_types_supported: ["code"], code_challenge_methods_supported: ["S256"] });
    }
    const refusedClient = () =>
      state.clientRefused === "challenge" ? { ...json(401, { error: "invalid_client" }), headers: { "content-type": "application/json", "www-authenticate": 'Basic realm="l4es"' } } : json(400, { error: "invalid_client" });
    if ((url.pathname === "/oauth/token" || url.pathname === "/oauth/revoke") && state.clientRefused) return refusedClient();
    if (url.pathname === "/oauth/token") {
      const form = new URLSearchParams(body);
      const verified = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") === state.challenge;
      // (a confidential client authenticates by client_secret_basic: RFC 6749 §2.3.1, each part form-encoded first)
      if (!basic(request.headers.authorization)) return json(400, { error: "invalid_client" });
      if (state.tokenError || form.get("grant_type") !== "authorization_code" || form.get("code") !== state.code || !verified) {
        return json(400, { error: state.tokenError ?? "invalid_grant" });
      }
      return json(200, { access_token: state.access, token_type: "Bearer", scope: "wake sandboxes images", workspace_id: 21, workspace_name: "Example Compute" });
    }
    if (url.pathname === "/oauth/revoke") return basic(request.headers.authorization) ? { status: 200 } : json(400, { error: "invalid_client" });
    if (request.headers.authorization !== `Bearer ${state.access}`) return { status: 401, headers: { "www-authenticate": 'Bearer error="invalid_token"' } };
    if (url.pathname === "/api/workspaces/21/images") {
      if (request.method === "GET") return json(200, { default: "standard", standard: {}, max: 5, images: state.images });
      const added = JSON.parse(body) as { name: string; sha256: string };
      state.images.push({ name: added.name, sha256: added.sha256 });
      return state.raced ? json(409, { error: "An image named monoid-station exists." }) : json(201, added);
    }
    if (request.method === "DELETE" && url.pathname.startsWith("/api/workspaces/21/images/")) {
      const name = url.pathname.split("/").at(-1);
      state.images = state.images.filter((i) => i.name !== name);
      return { status: 204 };
    }
    if (request.method === "POST" && url.pathname === "/api/workspaces/21/sandboxes") return { ...state.create, headers: { "content-type": "application/json" } };
    if (request.method === "DELETE" && state.member && url.pathname.startsWith("/api/workspaces/21/volumes/") && state.volumeBusy > 0) {
      state.volumeBusy--;
      return json(409, { error: "The volume is attached to an active sandbox." });
    }
    if (request.method === "DELETE") return state.member ? { status: state.deleted } : json(404, { error: "You are not a member of a workspace named 21." });
    if (request.method === "GET" && url.pathname === "/api/workspaces/21/volumes") return state.member ? json(200, { volumes: [] }) : json(404, { error: "You are not a member of a workspace named 21." });
    if (request.method === "GET" && url.pathname.startsWith("/api/workspaces/21/volumes/")) return { ...state.volume, headers: { "content-type": "application/json" } };
    if (request.method === "GET" && url.pathname.startsWith("/api/workspaces/21/sandboxes/")) return { ...state.sandbox, headers: { "content-type": "application/json" } };
    if (request.method === "POST" && /^\/api\/workspaces\/21\/sandboxes\/[^/]+\/stop$/.test(url.pathname)) return state.stop ? { ...state.stop, headers: { "content-type": "application/json" } } : json(200, { ok: true });
    if (url.pathname === "/v1/wake") return { ...state.wake, headers: { "content-type": "application/json" } };
    return json(404, { error: "not found" });
  };
  return { calls, state, respond };
}

function wakeAnswer(l4es: ReturnType<typeof fakeL4es>, status: number, body: unknown) {
  l4es.state.wake = { status, body: JSON.stringify(body) };
}

/** An owner's workspace with Hub configured (a managed station needs Hub to wake it). */
async function setUp(h: Harness) {
  const owner = h.as(await h.login("alice"));
  const admin = h.as(await h.login("alice"), "admin");
  const member = h.as(await h.login("bob"));
  const ws = (await (await owner("POST", "/v1/workspaces", { name: "Example" })).json() as { id: string }).id;
  assert.equal((await owner("POST", `/v1/workspaces/${ws}/members`, { emails: ["bob@example.test"], role: "member" })).status, 200);
  return { owner, admin, member, ws, root: `/v1/workspaces/${ws}` };
}

/**
 * Begins an authorization as `owner`, comes back to the callback with what L4ES would put on it, and, given a code,
 * finishes it as the page's core does: as `finisher` (the owner unless said), with their own credentials.
 */
async function authorize(h: Harness, owner: ReturnType<Harness["as"]>, root: string, l4es: ReturnType<typeof fakeL4es>, back: (state: string) => Record<string, string>, finisher = owner) {
  const begun = await owner("POST", root + "/l4es/connect");
  assert.equal(begun.status, 200);
  const at = new URL((await begun.json() as { authorize_url: string }).authorize_url);
  l4es.state.challenge = at.searchParams.get("code_challenge")!;
  const state = at.searchParams.get("state")!;
  const r = await h.fetch(`/v1/l4es/callback?${new URLSearchParams(back(state))}`, { redirect: "manual" });
  assert.equal(r.status, 302);
  const location = new URL(r.headers.get("location")!);
  const code = location.searchParams.get("code");
  const finished = code ? await finisher("POST", root + "/l4es/finish", { code, state: location.searchParams.get("state") }) : null;
  return { at, state, location, finished };
}

test("Connecting L4ES runs OAuth with PKCE and keeps the granted token as the binding", async (t) => {
  const l4es = fakeL4es();
  const h = await harness({ l4es: { respond: l4es.respond } });
  t.after(() => h.close());
  const { owner, member, ws, root } = await setUp(h);
  assert.equal((await member("POST", root + "/l4es/connect")).status, 403);

  // The person denies: the page says so, and the state is used up.
  const denied = await authorize(h, owner, root, l4es, (state) => ({ error: "access_denied", state }));
  assert.equal(denied.at.origin + denied.at.pathname, L4ES + "/oauth/authorize");
  assert.deepEqual(Object.fromEntries([...denied.at.searchParams].filter(([k]) => !["state", "code_challenge"].includes(k))), {
    response_type: "code", client_id: L4ES_CLIENT.id, redirect_uri: h.origin + "/v1/l4es/callback", scope: "wake sandboxes images", code_challenge_method: "S256",
  });
  assert.equal(denied.location.href, `${h.origin}/l4es/connected?workspace=${ws}&state=${denied.state}&error=l4es_denied`);
  const unknown = await h.fetch(`/v1/l4es/callback?code=x&state=nobody`, { redirect: "manual" });
  assert.equal(unknown.headers.get("location"), `${h.origin}/l4es/connected?error=l4es_expired`);

  // A code L4ES refuses (wrong PKCE verifier stands for any invalid_grant); its state is used up.
  l4es.state.code = "the-code";
  const refused = await authorize(h, owner, root, l4es, (state) => ({ code: "other-code", state }));
  assert.equal(refused.location.href, `${h.origin}/l4es/connected?workspace=${ws}&state=${refused.state}&code=other-code`);
  assert.equal(refused.finished!.status, 502);
  assert.equal((await refused.finished!.json() as { error: string }).error, "l4es_refused");
  const again = await owner("POST", root + "/l4es/finish", { code: "the-code", state: refused.state });
  assert.equal((await again.json() as { error: string }).error, "l4es_expired");
  assert.deepEqual(await (await owner("GET", root + "/l4es")).json(), { l4es: null });

  // A code finishes only with the credentials of the one who began (RFC 9700 §4.7): anyone else's leave it as it was.
  const tokens = l4es.calls.filter((c) => c.path === "/oauth/token").length;
  const hijacked = await authorize(h, owner, root, l4es, (state) => ({ code: "the-code", state, iss: L4ES }), member);
  assert.equal(hijacked.location.searchParams.get("iss"), L4ES);
  assert.equal(hijacked.finished!.status, 403);
  assert.equal(l4es.calls.filter((c) => c.path === "/oauth/token").length, tokens);
  const connected = await owner("POST", root + "/l4es/finish", { code: "the-code", state: hijacked.state, iss: L4ES });
  const summary = { url: L4ES, org_id: 21, org_name: "Example Compute", token_prefix: ACCESS.slice(0, 12), updated_at: h.now() };
  assert.deepEqual(await connected.json(), { l4es: summary });
  assert.deepEqual(await (await owner("GET", root + "/l4es")).json(), { l4es: summary });
  assert.deepEqual((await (await owner("GET", root)).json() as { l4es: unknown }).l4es, summary);
  assert.ok(!("l4es" in (await (await member("GET", root)).json() as object)));
  const exchange = l4es.calls.filter((c) => c.path === "/oauth/token").at(-1)!;
  assert.equal(new URLSearchParams(exchange.body).get("redirect_uri"), h.origin + "/v1/l4es/callback");

  // Every way a binding goes gives its token back (RFC 7009): connecting again, disconnecting, deleting the workspace.
  const revoked = () => l4es.calls.filter((c) => c.path === "/oauth/revoke").map((c) => Object.fromEntries(new URLSearchParams(c.body)));
  l4es.state.access = "sbx_app_second_access";
  await authorize(h, owner, root, l4es, (state) => ({ code: "the-code", state }));
  assert.equal((await (await owner("GET", root + "/l4es")).json() as { l4es: { token_prefix: string } }).l4es.token_prefix, "sbx_app_seco");
  assert.deepEqual(revoked().map((r) => r.token), [ACCESS]);
  assert.ok(l4es.calls.filter((c) => c.path === "/oauth/revoke" || c.path === "/oauth/token").every((c) => basic(c.auth)));
  assert.equal((await member("DELETE", root + "/l4es")).status, 403);
  assert.deepEqual(await (await owner("DELETE", root + "/l4es")).json(), { l4es: null });
  assert.deepEqual(revoked().map((r) => r.token), [ACCESS, "sbx_app_second_access"]);
  l4es.state.access = "sbx_app_third_access";
  await authorize(h, owner, root, l4es, (state) => ({ code: "the-code", state }));
  assert.equal((await owner("DELETE", root)).status, 200);
  assert.deepEqual(revoked().map((r) => r.token), [ACCESS, "sbx_app_second_access", "sbx_app_third_access"]);
});

test("A serverless station is made at L4ES with its enrollment, deleted there, and woken by its record", async (t) => {
  const l4es = fakeL4es();
  const hubKey = makeHubIdentityKey();
  const hub = { keys: [hubKey], down: false };
  const h = await harness({
    l4es: { respond: l4es.respond },
    hubIdentity: () => (hub.down ? { status: 503, body: "{}" } : { status: 200, body: hubIdentityPayload(hub.keys) }),
  });
  t.after(() => h.close());
  const { owner, admin, member, ws, root } = await setUp(h);
  const make = (size?: string) => owner("POST", root + "/serverless-stations", size ? { size } : {});
  const refusal = async (r: Answer, status: number, error: string) => {
    assert.equal(r.status, status);
    assert.equal((await r.json() as { error: string }).error, error);
  };

  await refusal(await make(), 503, "station_image_unavailable");
  // The station image as monoid-station-image.yml publishes it.
  const image = { file: `l4es/monoid-station-${"a".repeat(64)}.erofs.zst`, sha256: "a".repeat(64), verity: { root_hash: "b".repeat(64), salt: "c".repeat(64), data_blocks: 289100 } };
  const bucket = (await h.mf.getR2Bucket("RELEASES", "api")) as unknown as { put(key: string, value: string): Promise<unknown> };
  await bucket.put("l4es/monoid-station.json", JSON.stringify(image));
  await refusal(await make(), 409, "l4es_not_connected");
  l4es.state.code = "the-code";
  await authorize(h, owner, root, l4es, (state) => ({ code: "the-code", state }));
  await refusal(await make(), 404, "hub_not_configured");
  assert.equal((await admin("POST", "/v1/admin/hub", { mode: "allowlist", url: "wss://hub.example.test/" })).status, 200);
  assert.equal((await member("POST", root + "/serverless-stations", {})).status, 403);
  await refusal(await make("huge"), 400, "invalid_request");

  // A workspace with no room for another image is told so before anything is made.
  l4es.state.images = ["a", "b", "c", "d", "e"].map((name) => ({ name, sha256: "0".repeat(64) }));
  await refusal(await make(), 409, "l4es_images_full");
  // Two creates at once: the one whose image POST finds it taken looks again, and goes on when it is this image.
  l4es.state.images = [];
  l4es.state.raced = true;
  const raced = await make();
  assert.equal(raced.status, 200);
  l4es.state.raced = false;
  assert.equal((await owner("DELETE", `${root}/serverless-stations/${(await raced.json() as { managed: { id: string } }).managed.id}`)).status, 200);
  // An older station image is replaced (a soft delete there), the rest left alone.
  l4es.state.images = [{ name: "mine", sha256: "0".repeat(64) }, { name: "monoid-station", sha256: "9".repeat(64) }];
  // L4ES no longer takes the token: nothing is left behind, and the person is told to connect again.
  l4es.state.create = { status: 401, body: '{"error":"invalid_token"}' };
  await refusal(await make(), 409, "l4es_unreachable");
  const posted = () => l4es.calls.filter((c) => c.method === "POST" && c.path === "/api/workspaces/21/sandboxes").at(-1)!;
  const lost = JSON.parse(posted().body) as { name: string; secrets: { STILLFAIL_ENROLL_TOKEN: string } };
  assert.equal((await enrollStation(h, lost.secrets.STILLFAIL_ENROLL_TOKEN)).status, 404);
  // Not known what came of it (a 5xx stands for any): the record stays failed, nothing deleted at L4ES yet.
  l4es.state.create = { status: 500, body: '{"error":"database timeout"}' };
  const deletes = () => l4es.calls.filter((c) => c.method === "DELETE").length;
  const before = deletes();
  await refusal(await make(), 502, "l4es_refused");
  assert.equal(deletes(), before);
  const kept = (await (await owner("GET", root)).json() as { managed: { id: string; failed?: true; station?: string }[] }).managed;
  assert.equal(kept.length, 1);
  assert.equal(kept[0]!.failed, true);
  const name = (JSON.parse(posted().body) as { name: string }).name;
  // Deleted by its managers: by name at L4ES then. Refused there, the record stays.
  l4es.state.deleted = 500;
  await refusal(await owner("DELETE", `${root}/serverless-stations/${kept[0]!.id}`), 502, "l4es_refused");
  // A 404 is gone while the workspace still lists its volumes to the token.
  l4es.state.deleted = 404;
  assert.equal((await owner("DELETE", `${root}/serverless-stations/${kept[0]!.id}`)).status, 200);
  assert.deepEqual(l4es.calls.slice(-4).map((c) => `${c.method} ${c.path}`), [`DELETE /api/workspaces/21/sandboxes/${name}?force=1`, "GET /api/workspaces/21/volumes", `DELETE /api/workspaces/21/volumes/${name}`, "GET /api/workspaces/21/volumes"]);
  l4es.state.deleted = 204;
  // The member gone from the L4ES workspace: L4ES unreachable for it; removing it from Monoid alone is the way out.
  await refusal(await make(), 502, "l4es_refused");
  const stuck = (await (await owner("GET", root)).json() as { managed: { id: string }[] }).managed[0]!;
  l4es.state.member = false;
  await refusal(await owner("DELETE", `${root}/serverless-stations/${stuck.id}`), 409, "l4es_unreachable");
  assert.equal((await owner("DELETE", `${root}/serverless-stations/${stuck.id}?force=1`)).status, 200);
  l4es.state.member = true;
  assert.ok(!("managed" in (await (await owner("GET", root)).json() as object)));

  l4es.state.create = { status: 201, body: JSON.stringify({ id: 34, name: "x", state: "pending" }) };
  const made = await make("large");
  assert.equal(made.status, 200);
  const { managed } = await made.json() as { managed: { id: string; name: string } };
  assert.deepEqual(managed, { id: managed.id, provider: "l4es", name: managed.name, size: "large", created_at: h.now() });
  const create = l4es.calls.at(-1)!;
  assert.deepEqual(l4es.state.images, [{ name: "mine", sha256: "0".repeat(64) }, { name: "monoid-station", sha256: image.sha256 }]);
  const addedImage = l4es.calls.filter((c) => c.method === "POST" && c.path === "/api/workspaces/21/images").at(-1)!;
  assert.deepEqual(JSON.parse(addedImage.body), { name: "monoid-station", url: `${h.origin}/releases/${image.file}`, sha256: image.sha256, verity: image.verity });
  const imageCalls = l4es.calls.filter((c) => c.path.startsWith("/api/workspaces/21/images")).length;
  assert.equal(create.auth, `Bearer ${ACCESS}`);
  assert.equal(create.path, "/api/workspaces/21/sandboxes");
  const sent = JSON.parse(create.body) as { secrets: { STILLFAIL_ENROLL_TOKEN: string } };
  const enrollToken = sent.secrets.STILLFAIL_ENROLL_TOKEN;
  assert.deepEqual(sent, {
    name: `monoid-${managed.id}`, image: "monoid-station", volume: `monoid-${managed.id}`, volume_mount: "/var/lib/stillfail", size: "large",
    semi_persistent: true, keep: true, start: true, env: { STILLFAIL_ORIGIN: h.origin },
    secrets: { STILLFAIL_ENROLL_TOKEN: enrollToken }, required_secrets: [], metadata: { monoid_workspace: ws },
  });
  const workspaces = await (await admin("GET", "/v1/admin/workspaces")).json() as { workspaces: { id: string; hub_enabled: boolean }[] };
  assert.equal(workspaces.workspaces.find((w) => w.id === ws)?.hub_enabled, true);

  // A second station finds the image there and adds nothing.
  const second = await make();
  assert.equal(second.status, 200);
  assert.deepEqual(l4es.calls.filter((c) => c.path.startsWith("/api/workspaces/21/images")).map((c) => c.method).slice(imageCalls), ["GET"]);
  assert.equal((await owner("DELETE", `${root}/serverless-stations/${(await second.json() as { managed: { id: string } }).managed.id}`)).status, 200);
  // The machine enrolls with the minted enrollment: the record names its station, for every member.
  const station = await enrollStation(h, enrollToken);
  assert.equal(station.status, 200);
  const view = await (await member("GET", root)).json() as { managed: { station?: string }[]; stations: { id: string }[] };
  assert.equal(view.managed[0]!.station, station.id);
  assert.ok(view.stations.some((s) => s.id === station.id));
  await refusal(await owner("DELETE", root + "/l4es"), 409, "l4es_in_use");
  // A workspace with serverless stations is not deleted by its owner until they are; only the operator's delete goes past them.
  await refusal(await owner("DELETE", root), 409, "l4es_in_use");

  // Hub wakes it through its record; a station still.fail does not run there is not woken.
  const wake = (stationId: string, key = hubKey, overrides: Partial<Parameters<typeof signHubServiceJwt>[1]> = {}, attempt = 1) => {
    const body = JSON.stringify({ workspace: ws, station: stationId, target: "99:99", attempt, maxAttempts: 3 });
    const credential = signHubServiceJwt(key, { aud: h.origin, htm: "POST", htu: "/v1/hub/wake", body, now: h.now(), ...overrides });
    return h.fetch("/v1/hub/wake", { method: "POST", headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" }, body });
  };
  const failure = async (r: Answer, status: number, code: string) => {
    assert.equal(r.status, status);
    assert.equal((await r.json() as { code: string }).code, code);
  };
  const woken = await wake(station.id);
  assert.equal(woken.status, 202);
  assert.deepEqual(await woken.json(), { status: "retry", code: "starting", retry_after_ms: 1000 });
  assert.deepEqual(l4es.calls.at(-1), { method: "POST", path: "/v1/wake", auth: `Bearer ${ACCESS}`, body: '{"sandbox_id":34,"wait_ms":5000}' });
  // The machine enrolled but the create reply never arrived. Only the matching sandbox can supply its id.
  await (await h.object("DIRECTORY", "primary")).sqlRun("UPDATE managed_stations SET external_id = NULL WHERE id = ?", managed.id);
  const sandbox = { name: `monoid-${managed.id}`, metadata: { monoid_workspace: ws }, id: 35 };
  for (const bad of [{ id: 0 }, { name: "other" }, { metadata: { monoid_workspace: "other" } }]) {
    l4es.state.sandbox = { status: 200, body: JSON.stringify({ ...sandbox, ...bad }) };
    await failure(await wake(station.id), 502, "upstream_error");
    assert.equal(l4es.calls.at(-1)!.method, "GET");
  }
  l4es.state.sandbox = { status: 200, body: JSON.stringify(sandbox) };
  const beforeRecovery = l4es.calls.length;
  await failure(await wake(station.id), 202, "starting");
  await failure(await wake(station.id), 202, "starting");
  assert.deepEqual(l4es.calls.slice(beforeRecovery).map((c) => [c.path, c.body]), [
    [`/api/workspaces/21/sandboxes/${sandbox.name}`, ""],
    ["/v1/wake", '{"sandbox_id":35,"wait_ms":5000}'],
    ["/v1/wake", '{"sandbox_id":35,"wait_ms":5000}'],
  ]);
  const plain = await enrollStation(h, (await (await owner("POST", root + "/enrollments", { name: "Desk" })).json() as { token: string }).token);
  await failure(await wake(plain.id), 404, "station_not_managed");
  await failure(await wake("a".repeat(64)), 403, "station_not_member");
  // Hub's credential: bound to its route, used once, from a key Hub publishes.
  await failure(await wake(station.id, hubKey, { htu: "/v1/hub/load" }), 401, "unauthorized");
  await failure(await wake(station.id, hubKey, { jti: "wake-once" }), 202, "starting");
  await failure(await wake(station.id, hubKey, { jti: "wake-once" }), 401, "unauthorized");
  await failure(await wake(station.id, makeHubIdentityKey()), 401, "unauthorized");
  wakeAnswer(l4es, 402, { status: "failed", code: "billing_required" });
  await failure(await wake(station.id), 402, "billing_required");
  wakeAnswer(l4es, 200, { status: "started", padding: "x".repeat(16384) });
  await failure(await wake(station.id), 502, "upstream_error");
  // Hub's last attempt finds the sandbox up (or still starting) and its station not connected: why, as L4ES keeps it,
  // in one line with neither the token nor the target; before the last attempt nothing more is asked.
  const sandboxRead = `/api/workspaces/21/sandboxes/monoid-${managed.id}`;
  l4es.state.sandbox = { status: 200, body: JSON.stringify({ id: 34, name: `monoid-${managed.id}`, state: "running", lifecycle_revision: 7, data_status: "retained", failure: "guest init exited 1", env: { padding: "x".repeat(20000) },
    last_stop_diagnostics: ["boot ok", "dialing 99:99", `token ${ACCESS}`, "stillfail: hub connect refused", "station exited 42"] }) };
  wakeAnswer(l4es, 200, { status: "running" });
  const early = l4es.calls.length;
  const notLast = await wake(station.id, hubKey, {}, 2);
  assert.equal(notLast.status, 200);
  assert.deepEqual(await notLast.json(), { status: "running" });
  assert.equal(l4es.calls.slice(early).some((c) => c.path.startsWith(sandboxRead)), false);
  // (its volume last saved as the wake began or before; `last_sync_at` moves with a lease renewal and says nothing)
  const saved = (secondsAgo: number, epoch = 7) => {
    const at = (seconds: number) => new Date((h.now() - seconds) * 1000).toISOString();
    l4es.state.volume = { status: 200, body: JSON.stringify({ current_epoch: 7, last_sync_at: at(5), latest_checkpoint: { epoch, created_at: at(secondsAgo) } }) };
  };
  saved(1300);
  const stopped = (from: number) => l4es.calls.slice(from).some((c) => c.path.endsWith("/stop"));
  const lastTry = await wake(station.id, hubKey, {}, 3);
  assert.equal(lastTry.status, 409);
  assert.deepEqual(await lastTry.json(), { status: "failed", code: "station_not_connecting", error: "L4ES sandbox state running (rev 7, data retained); failure: guest init exited 1; last stop: boot ok | stillfail: hub connect refused | station exited 42" });
  // A sandbox that ran through the whole wake with no station, and saved nothing, is stopped after the read that says
  // why: a wake does nothing to one that runs, and the next one starts it anew.
  assert.deepEqual(l4es.calls.at(-1), { method: "POST", path: `${sandboxRead}/stop`, auth: `Bearer ${ACCESS}`, body: "" });
  // One that saved since works, though neither Hub nor this cloud reaches it: an agent's turn in it goes on. Nor is one
  // stopped of which L4ES does not say when it saved, or whose last save is of an earlier run of its sandbox.
  for (const unsure of [() => saved(500), () => saved(7200, 6), () => { l4es.state.volume = { status: 503, body: "{}" }; }, () => { l4es.state.volume = { status: 200, body: '{"latest_checkpoint":null}' }; }]) {
    unsure();
    const from = l4es.calls.length;
    await failure(await wake(station.id, hubKey, {}, 3), 409, "station_not_connecting");
    assert.equal(stopped(from), false);
  }
  saved(1300);
  // One L4ES does not stop (someone is connected to it) is said so all the same.
  l4es.state.stop = { status: 409, body: JSON.stringify({ error: "sessions open" }) };
  await failure(await wake(station.id, hubKey, {}, 3), 409, "station_not_connecting");
  l4es.state.stop = undefined;
  // One whose station is connected here works, and only Hub does not reach it: said so, and left running.
  const ts = h.now();
  const connected = await h.fetch("/v1/stations/connect", { headers: {
    upgrade: "websocket", "x-stillfail-station": station.id, "x-stillfail-ts": String(ts), "x-stillfail-version": "0.5.0",
    "x-stillfail-signature": await station.sign(`stillfail-station-connect-v1:${h.origin}:${station.id}:${ts}`),
  } });
  assert.equal(connected.status, 101);
  connected.webSocket!.accept();
  const whileConnected = l4es.calls.length;
  await failure(await wake(station.id, hubKey, {}, 3), 409, "station_not_connecting");
  assert.equal(stopped(whileConnected), false);
  connected.webSocket!.close(1000);
  const long = "y".repeat(400);
  l4es.state.sandbox = { status: 200, body: JSON.stringify({ state: "starting", failure: null, last_stop_diagnostics: [long, long, long, "z"] }) };
  wakeAnswer(l4es, 202, { status: "waking" });
  const timedOut = await wake(station.id, hubKey, {}, 3);
  assert.equal(timedOut.status, 409);
  // (a sandbox still starting is not stopped: L4ES ends that start itself)
  assert.deepEqual(l4es.calls.at(-1), { method: "GET", path: sandboxRead, auth: `Bearer ${ACCESS}`, body: "" });
  const said = await timedOut.json() as { code: string; error: string };
  assert.equal(said.code, "wake_timeout");
  assert.equal(said.error, `L4ES sandbox state starting; last stop: ${long} | ${long} | z`);
  // L4ES does not say (the read refused): the wake's own answer, as before.
  l4es.state.sandbox = { status: 404, body: '{"error":"There is no sandbox named x."}' };
  const unsaid = await wake(station.id, hubKey, {}, 3);
  assert.equal(unsaid.status, 202);
  assert.deepEqual(await unsaid.json(), { status: "waking" });
  // Hub's key rotated while its keys cannot be read: a retry (never a refusal), until they can.
  const later = async (seconds: number) => (await (await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds }) })).json() as { now: number }).now;
  const rotated = makeHubIdentityKey();
  wakeAnswer(l4es, 202, { status: "retry", code: "starting", retry_after_ms: 1000 });
  Object.assign(hub, { keys: [rotated], down: true });
  await failure(await wake(station.id, rotated, { now: await later(11) }), 503, "hub_identity_unavailable");
  await failure(await wake(station.id, rotated, { now: await later(2) }), 503, "hub_identity_unavailable");
  hub.down = false;
  const now = await later(11);
  await failure(await wake(station.id, rotated, { now }), 202, "starting");
  await failure(await wake(station.id, hubKey, { now }), 401, "unauthorized");
  // Hub off: no station of the workspace is woken.
  assert.equal((await admin("POST", "/v1/admin/hub", { mode: "off" })).status, 200);
  await failure(await wake(station.id, rotated, { now }), 403, "station_not_member");
  assert.equal((await admin("POST", "/v1/admin/hub", { mode: "allowlist" })).status, 200);

  // Deleted: its sandbox and volume at L4ES, then the station out of the workspace and the record gone.
  assert.equal((await member("DELETE", `${root}/serverless-stations/${managed.id}`)).status, 403);
  assert.equal((await owner("DELETE", `${root}/serverless-stations/${managed.id}`)).status, 200);
  assert.deepEqual(l4es.calls.slice(-2).map((c) => `${c.method} ${c.path} ${c.auth}`), [
    `DELETE /api/workspaces/21/sandboxes/monoid-${managed.id}?force=1 Bearer ${ACCESS}`,
    `DELETE /api/workspaces/21/volumes/monoid-${managed.id} Bearer ${ACCESS}`,
  ]);
  const after = await (await owner("GET", root)).json() as { stations: { id: string }[] };
  assert.ok(!("managed" in after));
  assert.ok(!after.stations.some((s) => s.id === station.id));
  await refusal(await owner("DELETE", `${root}/serverless-stations/${managed.id}`), 404, "managed_not_found");
  // The operator's delete goes past serverless stations, as no owner's way does.
  assert.equal((await make()).status, 200);
  await refusal(await owner("DELETE", root + "/l4es"), 409, "l4es_in_use");
  await refusal(await owner("DELETE", root), 409, "l4es_in_use");
  assert.equal((await admin("POST", `/v1/admin/workspaces/${ws}/delete`)).status, 200);
});

test("A client L4ES no longer takes is said to be this cloud's to mend, and the tokens it could not give back stay retired", async (t) => {
  const l4es = fakeL4es();
  const h = await harness({ l4es: { respond: l4es.respond } });
  t.after(() => h.close());
  const { owner, root } = await setUp(h);
  l4es.state.code = "the-code";
  await authorize(h, owner, root, l4es, (state) => ({ code: "the-code", state }));

  // The token endpoint refuses the client (its 401 with a Basic challenge): misconfigured, not unavailable or refused.
  l4es.state.clientRefused = "challenge";
  const refused = await authorize(h, owner, root, l4es, (state) => ({ code: "the-code", state }));
  assert.equal(refused.finished!.status, 503);
  assert.equal((await refused.finished!.json() as { error: string }).error, "l4es_misconfigured");

  // Disconnecting while revocation refuses the client (400 invalid_client): the binding goes, its token stays retired.
  l4es.state.clientRefused = "body";
  assert.deepEqual(await (await owner("DELETE", root + "/l4es")).json(), { l4es: null });
  const revoked = () => l4es.calls.filter((c) => c.path === "/oauth/revoke").map((c) => new URLSearchParams(c.body).get("token"));
  assert.deepEqual(revoked(), [ACCESS]);

  // Once the client is taken again, the next revocation round gives that token back.
  l4es.state.clientRefused = null;
  l4es.state.access = "sbx_app_second_access";
  await authorize(h, owner, root, l4es, (state) => ({ code: "the-code", state }));
  assert.deepEqual(revoked(), [ACCESS, ACCESS]);
});

test("A cloud given no client at L4ES says so as a manager connects, asking L4ES nothing", async (t) => {
  const l4es = fakeL4es();
  const h = await harness({ l4es: { client: null, respond: l4es.respond } });
  t.after(() => h.close());
  const { owner, root } = await setUp(h);
  for (const [path, body] of [["/l4es/connect", undefined], ["/l4es/finish", { code: "c", state: "s" }]] as const) {
    const r = await owner("POST", root + path, body);
    assert.equal(r.status, 503);
    assert.equal((await r.json() as { error: string }).error, "l4es_not_configured");
  }
  assert.deepEqual(l4es.calls, []);
});

test("A macOS serverless station runs L4ES's macOS image, its data on its own volume, and starts the station at boot", async (t) => {
  const l4es = fakeL4es();
  const h = await harness({ l4es: { respond: l4es.respond } });
  t.after(() => h.close());
  const { owner, admin, root } = await setUp(h);
  l4es.state.code = "the-code";
  await authorize(h, owner, root, l4es, (state) => ({ code: "the-code", state }));
  assert.equal((await admin("POST", "/v1/admin/hub", { mode: "allowlist", url: "wss://hub.example.test/" })).status, 200);
  const make = (body: object) => owner("POST", root + "/serverless-stations", body);
  assert.equal((await make({ system: "windows" })).status, 400);

  // No Monoid image is published, and none is asked for: the image is L4ES's own.
  const made = await make({ system: "macos" });
  assert.equal(made.status, 200);
  const { managed } = await made.json() as { managed: { id: string; name: string } };
  assert.deepEqual(managed, { id: managed.id, provider: "l4es", name: managed.name, size: "standard", system: "macos", created_at: h.now() });
  assert.ok(!l4es.calls.some((c) => c.path.startsWith("/api/workspaces/21/images")));
  const sent = JSON.parse(l4es.calls.at(-1)!.body) as { env: Record<string, string>; secrets: { STILLFAIL_ENROLL_TOKEN: string } };
  assert.deepEqual(sent, {
    name: `monoid-${managed.id}`, volume: `monoid-${managed.id}`, image: "macos-27-tui", semi_persistent: true, keep: true, start: true,
    env: { STILLFAIL_ORIGIN: h.origin, SBX_XNU_BOOT_COMMAND: macosBootCommand(), SBX_XNU_BOOT_POWEROFF: "1" },
    secrets: { STILLFAIL_ENROLL_TOKEN: sent.secrets.STILLFAIL_ENROLL_TOKEN }, required_secrets: [], metadata: { monoid_workspace: (await (await owner("GET", root)).json() as { id: string }).id },
  });
  // L4ES refuses an env value with a ' , a backslash or a line break.
  assert.doesNotMatch(sent.env.SBX_XNU_BOOT_COMMAND!, /['\\\r\n]/);
  // The station's data is on that volume, which L4ES shares into macOS at /workspace.
  assert.match(sent.env.SBX_XNU_BOOT_COMMAND!, /STILLFAIL_DATA=\/workspace\//);
  const view = await (await owner("GET", root)).json() as { managed: { system?: string }[] };
  assert.equal(view.managed[0]!.system, "macos");
  const before = l4es.calls.length;
  assert.equal((await owner("DELETE", `${root}/serverless-stations/${managed.id}`)).status, 200);
  // Deleting it deletes its volume at L4ES with its sandbox.
  assert.deepEqual(l4es.calls.slice(before).filter((c) => c.method === "DELETE").map((c) => c.path), [
    `/api/workspaces/21/sandboxes/monoid-${managed.id}?force=1`, `/api/workspaces/21/volumes/monoid-${managed.id}`,
  ]);
});

/** An owner's workspace connected to L4ES, Hub configured, and a macOS serverless station made there and enrolled. */
async function madeStation(h: Harness, l4es: ReturnType<typeof fakeL4es>) {
  const { owner, admin, root } = await setUp(h);
  l4es.state.code = "the-code";
  await authorize(h, owner, root, l4es, (state) => ({ code: "the-code", state }));
  assert.equal((await admin("POST", "/v1/admin/hub", { mode: "allowlist", url: "wss://hub.example.test/" })).status, 200);
  const made = await owner("POST", root + "/serverless-stations", { system: "macos" });
  assert.equal(made.status, 200);
  const { managed } = await made.json() as { managed: { id: string } };
  const sent = JSON.parse(l4es.calls.filter((c) => c.method === "POST" && c.path === "/api/workspaces/21/sandboxes").at(-1)!.body) as { secrets: { STILLFAIL_ENROLL_TOKEN: string } };
  const station = await enrollStation(h, sent.secrets.STILLFAIL_ENROLL_TOKEN);
  assert.equal(station.status, 200);
  const view = async () => await (await owner("GET", root)).json() as { managed?: { id: string }[]; stations: { id: string }[] };
  assert.ok((await view()).stations.some((s) => s.id === station.id));
  return { owner, root, managed, station, view };
}

test("One delete removes a serverless station while L4ES still ends its sandbox", async (t) => {
  const l4es = fakeL4es();
  const h = await harness({ l4es: { respond: l4es.respond } });
  t.after(() => h.close());
  const { owner, root, managed, station, view } = await madeStation(h, l4es);
  // The sandbox's delete answered at once; its volume refused twice while the node ends the sandbox.
  l4es.state.volumeBusy = 2;
  const before = l4es.calls.length;
  assert.equal((await owner("DELETE", `${root}/serverless-stations/${managed.id}`)).status, 200);
  const volume = `DELETE /api/workspaces/21/volumes/monoid-${managed.id}`;
  assert.deepEqual(l4es.calls.slice(before).map((c) => `${c.method} ${c.path}`), [`DELETE /api/workspaces/21/sandboxes/monoid-${managed.id}?force=1`, volume, volume, volume]);
  const after = await view();
  assert.ok(!after.stations.some((s) => s.id === station.id));
  assert.ok(!("managed" in after));
});

test("A serverless station's volume still busy past the wait keeps the station, for the person to delete again", async (t) => {
  const l4es = fakeL4es();
  const h = await harness({ l4es: { respond: l4es.respond }, l4esVolumeWaitMs: 1_500 });
  t.after(() => h.close());
  const { owner, root, managed, station, view } = await madeStation(h, l4es);
  l4es.state.volumeBusy = 100;
  const before = l4es.calls.length;
  const refused = await owner("DELETE", `${root}/serverless-stations/${managed.id}`);
  assert.equal(refused.status, 502);
  assert.equal((await refused.json() as { error: string }).error, "l4es_unavailable");
  // Waited 500 ms, then 1 s: three tries of the volume, then no more.
  assert.equal(l4es.calls.slice(before).filter((c) => c.path === `/api/workspaces/21/volumes/monoid-${managed.id}`).length, 3);
  assert.ok((await view()).stations.some((s) => s.id === station.id));
  // L4ES done: the next delete removes it.
  l4es.state.volumeBusy = 0;
  assert.equal((await owner("DELETE", `${root}/serverless-stations/${managed.id}`)).status, 200);
  assert.ok(!(await view()).stations.some((s) => s.id === station.id));
});

/** The cron's minute, as Cloudflare runs it (a minute that only does what every minute does). */
async function cronMinute(h: Harness) {
  const api = (await h.mf.getWorker("api")) as unknown as { scheduled(options: { cron: string; scheduledTime: Date }): Promise<{ outcome: string }> };
  assert.equal((await api.scheduled({ cron: "* * * * *", scheduledTime: new Date("2026-01-01T00:01:00Z") })).outcome, "ok");
}

/** A macOS serverless station made and not joined yet: what its workspace lists of it, and its enrollment. */
async function startingStation(h: Harness, l4es: ReturnType<typeof fakeL4es>) {
  const { owner, admin, root } = await setUp(h);
  assert.equal((await admin("POST", "/v1/admin/hub", { mode: "allowlist", url: "wss://hub.example.test/" })).status, 200);
  l4es.state.code = "the-code";
  await authorize(h, owner, root, l4es, (state) => ({ code: "the-code", state }));
  const make = async () => {
    const r = await owner("POST", root + "/serverless-stations", { system: "macos" });
    assert.equal(r.status, 200);
    const token = (JSON.parse(l4es.calls.at(-1)!.body) as { secrets: { STILLFAIL_ENROLL_TOKEN: string } }).secrets.STILLFAIL_ENROLL_TOKEN;
    return { id: (await r.json() as { managed: { id: string } }).managed.id, token };
  };
  const listed = async () => {
    const r = await owner("GET", root);
    assert.equal(r.status, 200);
    return (await r.json() as { managed?: { id: string; station?: string; failed?: true; failed_code?: string; failed_why?: string }[] }).managed ?? [];
  };
  const sandbox = (value: object) => {
    l4es.state.sandbox = { status: 200, body: JSON.stringify(value) };
  };
  const reads = () => l4es.calls.filter((c) => c.method === "GET" && c.path.startsWith("/api/workspaces/21/sandboxes/")).length;
  // (the records made `seconds` earlier rather than the clock put forward, which would sign the owner out)
  const later = async (seconds: number) => (await h.object("DIRECTORY", "primary")).sqlRun("UPDATE managed_stations SET created_at = created_at - ?", seconds);
  return { owner, root, make, listed, sandbox, reads, later };
}

test("A serverless station whose sandbox L4ES gave up on before it joined is failed, with why, and can be deleted", async (t) => {
  const l4es = fakeL4es();
  const h = await harness({ l4es: { respond: l4es.respond } });
  t.after(() => h.close());
  const { owner, root, make, listed, sandbox, reads, later } = await startingStation(h, l4es);
  const { id, token } = await make();

  // L4ES still looks for a machine (it does for 20 minutes), then boots it: the station is starting.
  for (const state of ["pending", "scheduled", "running"]) {
    sandbox({ state, failure: null, last_stop_diagnostics: [] });
    await later(360);
    await cronMinute(h);
    assert.deepEqual((await listed()).map((m) => [m.failed, m.failed_why]), [[undefined, undefined]], state);
  }
  // One read of it a minute, and L4ES not answering says nothing of it.
  assert.equal(reads(), 3);
  l4es.state.sandbox = { status: 500, body: "{}" };
  await cronMinute(h);
  assert.equal((await listed())[0]!.failed, undefined);

  sandbox({ state: "stopped", lifecycle_revision: 1, failure: "no capacity", last_stop_diagnostics: [] });
  await cronMinute(h);
  assert.deepEqual((await listed()).map((m) => [m.failed, m.failed_code, m.failed_why]), [[true, "ended", "L4ES sandbox state stopped (rev 1); failure: no capacity"]]);
  // Settled: L4ES is asked no more, its enrollment is no one's, and its manager deletes it there and here.
  const before = reads();
  await cronMinute(h);
  assert.equal(reads(), before);
  assert.equal((await enrollStation(h, token)).status, 404);
  assert.equal((await owner("DELETE", `${root}/serverless-stations/${id}`)).status, 200);
  assert.deepEqual(l4es.calls.slice(-2).map((c) => `${c.method} ${c.path}`), [`DELETE /api/workspaces/21/sandboxes/monoid-${id}?force=1`, `DELETE /api/workspaces/21/volumes/monoid-${id}`]);
  assert.deepEqual(await listed(), []);
});

test("A serverless station that joined is not failed as its sandbox sleeps", async (t) => {
  const l4es = fakeL4es();
  const h = await harness({ l4es: { respond: l4es.respond } });
  t.after(() => h.close());
  const { make, listed, sandbox, reads, later } = await startingStation(h, l4es);
  const station = await enrollStation(h, (await make()).token);
  assert.equal(station.status, 200);
  sandbox({ state: "stopped", failure: null, last_stop_diagnostics: [] });
  await later(2 * 60 * 60);
  await cronMinute(h);
  assert.deepEqual((await listed()).map((m) => [m.station, m.failed]), [[station.id, undefined]]);
  assert.equal(reads(), 0);
});

test("A serverless station whose sandbox is gone from L4ES, or that did not join while its enrollment lasted, is failed", async (t) => {
  const l4es = fakeL4es();
  const h = await harness({ l4es: { respond: l4es.respond } });
  t.after(() => h.close());
  const { make, listed, sandbox, later } = await startingStation(h, l4es);
  await make();
  // L4ES answers 404 also where the token's member left its workspace: that says nothing of the sandbox.
  l4es.state.member = false;
  await cronMinute(h);
  assert.equal((await listed())[0]!.failed, undefined);
  l4es.state.member = true;
  await cronMinute(h);
  assert.deepEqual((await listed()).map((m) => [m.failed_code, m.failed_why]), [["gone", undefined]]);

  const { id } = await make();
  const second = async () => (await listed()).find((m) => m.id === id)!;
  sandbox({ state: "running", failure: null, last_stop_diagnostics: [] });
  await later(59 * 60);
  await cronMinute(h);
  assert.equal((await second()).failed, undefined);
  await later(60);
  await cronMinute(h);
  assert.equal((await second()).failed, true);
  assert.equal((await second()).failed_code, "late");
  // Its sandbox still runs and can bring no station any more: stopped once, unforced, its volume left to the delete.
  const ends = () => l4es.calls.filter((c) => c.method === "DELETE" || c.path.endsWith("/stop") || c.path.includes("/stop?")).map((c) => `${c.method} ${c.path}`);
  assert.deepEqual(ends(), [`POST /api/workspaces/21/sandboxes/monoid-${id}/stop`]);
  await cronMinute(h);
  assert.equal(ends().length, 1);
  assert.equal((await second()).failed_why, "L4ES sandbox state running");
});

test("The cron's minute reads at most 16 starting serverless stations at L4ES, the rest the next minute", async (t) => {
  const l4es = fakeL4es();
  const h = await harness({ l4es: { respond: l4es.respond } });
  t.after(() => h.close());
  const { make, sandbox, later } = await startingStation(h, l4es);
  await make();
  // 20 of them in all, as if made the same way.
  await (await h.object("DIRECTORY", "primary")).sqlRun(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 19)
    INSERT INTO managed_stations (id, workspace, provider, name, size, external_id, created_by, created_at)
    SELECT 'copy' || i, workspace, provider, name, size, external_id, created_by, created_at FROM managed_stations, n`);
  sandbox({ state: "pending", failure: null, last_stop_diagnostics: [] });
  const minute = async () => {
    const before = l4es.calls.length;
    await cronMinute(h);
    return l4es.calls.slice(before).filter((c) => c.path.startsWith("/api/workspaces/21/sandboxes/")).map((c) => c.path);
  };
  const first = await minute();
  assert.equal(first.length, 16);
  await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds: 60 }) });
  const second = await minute();
  assert.equal(second.length, 16);
  assert.equal(new Set([...first, ...second]).size, 20);
  // An hour on, all are settled within two minutes: nothing is read for ever.
  await later(60 * 60);
  await minute();
  await minute();
  assert.deepEqual(await minute(), []);
});

test("A macOS station's boot command enrolls once, starts the station, and ends with 0 only at its sleep", () => {
  const dir = mkdtempSync(join(tmpdir(), "macos-boot-"));
  const data = join(dir, "data");
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  const tmp = join(dir, "tmp");
  mkdirSync(bin);
  mkdirSync(tmp);
  const log = join(dir, "log");
  const failOnce = join(dir, "fail-once");
  // A stand-in curl that hands out a stand-in installer: it notes its arguments and the enrollment it was given in a
  // file (with the file's mode), and the file's path; fails while $FAIL_ONCE is there (and takes it away), or always
  // with $FAIL_ALWAYS; joins when given an enrollment, and puts a station there that notes it started and the PATH it
  // has, and ends with $STATION_EXIT.
  writeFileSync(join(bin, "curl"), `#!/bin/sh
while [ "$1" != -o ]; do shift; done
cat > "$2" <<'SH'
f="\${STILLFAIL_ENROLL_TOKEN_FILE:-}"
tok=
if [ -n "$f" ]; then tok="$(cat "$f") $(ls -l "$f" | cut -c1-10)"; echo "$f" >> "$LOG.files"; fi
echo "install [$*] [$tok]" >> "$LOG"
[ -n "\${FAIL_ALWAYS:-}" ] && exit 1
[ -f "$FAIL_ONCE" ] && { rm "$FAIL_ONCE"; exit 2; }
mkdir -p "$STILLFAIL_DATA/app/bin" "$STILLFAIL_DATA/mesh"
[ -n "$tok" ] && echo "{}" > "$STILLFAIL_DATA/mesh/cloud.json"
rm -f "$STILLFAIL_DATA/uninstalled"
printf '#!/bin/sh\\necho "start $STILLFAIL_HUB_MODE \${STILLFAIL_ENROLL_TOKEN:-}" >> "$LOG"\\necho "$PATH" > "$LOG.path"\\nexit $STATION_EXIT\\n' > "$STILLFAIL_DATA/app/bin/stillfail"
chmod +x "$STILLFAIL_DATA/app/bin/stillfail"
SH
`);
  // A stand-in sleep, so that a wait before another try takes no time and is noted.
  writeFileSync(join(bin, "sleep"), '#!/bin/sh\necho "sleep $*" >> "$LOG"\n');
  for (const name of ["curl", "sleep"]) chmodSync(join(bin, name), 0o755);
  const boot = (env: Record<string, string>, at = data) => spawnSync("sh", ["-c", macosBootCommand(at)], {
    // (this machine's env left out: a STILLFAIL_* of its own would change what the command does)
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, TMPDIR: tmp, LOG: log, FAIL_ONCE: failOnce, STILLFAIL_ORIGIN: "https://cloud.example.test", STATION_EXIT: "42", ...env } as unknown as NodeJS.ProcessEnv,
  }).status;
  const said = () => existsSync(log) ? readFileSync(log, "utf8").replace(/\n$/, "").split("\n") : [];
  const files = () => existsSync(`${log}.files`) ? readFileSync(`${log}.files`, "utf8").replace(/\n$/, "").split("\n") : [];
  try {
    // Not joined and no enrollment: nothing is installed, and the command ends with 2.
    assert.equal(boot({}), 2);
    assert.deepEqual(said(), []);
    // The first boot installs with the enrollment, given in a file only its owner reads, never as an argument (which
    // `ps` shows anyone). An install that fails is tried again after 10 s, with the same enrollment. The station is
    // started without it; sleep ends the command with 0.
    writeFileSync(failOnce, "");
    assert.equal(boot({ STILLFAIL_ENROLL_TOKEN: "enroll-1" }), 0);
    assert.deepEqual(said(), ["install [] [enroll-1 -rw-------]", "sleep 10", "install [] [enroll-1 -rw-------]", "start serverless "]);
    // Each file is taken away after its try, and none was on the volume.
    assert.equal(files().length, 2);
    for (const f of files()) {
      assert.ok(!existsSync(f), `${f} left behind`);
      assert.ok(!f.startsWith(data), `${f} on the volume`);
    }
    // The station finds the agents in the home's ~/.local/bin and in Homebrew's directory, before L4ES's own PATH.
    assert.equal(readFileSync(`${log}.path`, "utf8"), `${home}/.local/bin:/opt/homebrew/bin:${bin}:/usr/bin:/bin\n`);
    // A later boot (the secret gone) starts what is there.
    rmSync(log);
    assert.equal(boot({}), 0);
    assert.deepEqual(said(), ["start serverless "]);
    // Joined, but its release gone: installed again without an enrollment, even with one in the env.
    rmSync(join(data, "app"), { recursive: true });
    rmSync(log);
    assert.equal(boot({ STILLFAIL_ENROLL_TOKEN: "enroll-2" }), 0);
    assert.deepEqual(said(), ["install [] []", "start serverless "]);
    // Uninstalled (`stillfail uninstall`: the release gone, the mark left): not installed again, and the command
    // ends with 0, which powers the sandbox off.
    rmSync(join(data, "app"), { recursive: true });
    writeFileSync(join(data, "uninstalled"), "");
    rmSync(log);
    assert.equal(boot({}), 0);
    assert.deepEqual(said(), []);
    assert.ok(existsSync(join(data, "uninstalled")));
    // An install that never goes through (an enrollment the cloud refused) is tried five times in all, then the
    // command ends with 0, which powers the sandbox off: no try after it, and no station started.
    rmSync(log, { force: true });
    assert.equal(boot({ STILLFAIL_ENROLL_TOKEN: "refused", FAIL_ALWAYS: "1" }, join(dir, "other")), 0);
    const tried = "install [] [refused -rw-------]";
    assert.deepEqual(said(), [tried, "sleep 10", tried, "sleep 10", tried, "sleep 10", tried, "sleep 10", tried]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L4ES calls reject JSON redirects, accept empty JSON 204/401 replies, and reject corrupt image manifests cleanly", async (t) => {
  const l4es = fakeL4es();
  const hubKey = makeHubIdentityKey();
  let deleteHeaders: Record<string, string> | undefined;
  let deleteStatus: number | undefined;
  let wakeRedirect = false;
  const h = await harness({
    l4es: {
      respond: (request) => {
        const url = new URL(request.url);
        if (wakeRedirect && url.pathname === "/v1/wake") {
          return {
            status: 302,
            headers: { "content-type": "application/json", location: "https://other.example/v1/wake" },
            body: JSON.stringify({ status: "retry", code: "starting" }),
          };
        }
        if (request.method === "DELETE" && deleteStatus !== undefined && url.pathname.startsWith("/api/workspaces/21/")) {
          return { status: deleteStatus, headers: deleteHeaders };
        }
        return l4es.respond(request);
      },
    },
    hubIdentity: () => ({ status: 200, body: hubIdentityPayload([hubKey]) }),
  });
  t.after(() => h.close());
  const { owner, admin, ws, root } = await setUp(h);
  assert.equal((await admin("POST", "/v1/admin/hub", { mode: "allowlist", url: "wss://hub.example.test/" })).status, 200);
  l4es.state.code = "the-code";
  await authorize(h, owner, root, l4es, (state) => ({ code: "the-code", state }));

  // Corrupt, null, non-object, or oversized image manifests answer 503 instead of crashing with HTTP 500.
  const bucket = (await h.mf.getR2Bucket("RELEASES", "api")) as unknown as { put(key: string, value: string): Promise<unknown> };
  for (const badManifest of ["{broken", "null", "[]", JSON.stringify({ pad: "x".repeat(20_000) })]) {
    await bucket.put("l4es/monoid-station.json", badManifest);
    const res = await owner("POST", root + "/serverless-stations", {});
    assert.equal(res.status, 503, badManifest.slice(0, 32));
    assert.deepEqual(await res.json(), { error: "station_image_unavailable" });
  }

  // Create and enroll a macOS serverless station to exercise wake redirects and JSON 204/401 deletes.
  const madeRes = await owner("POST", root + "/serverless-stations", { system: "macos" });
  assert.equal(madeRes.status, 200);
  const { managed } = (await madeRes.json()) as { managed: { id: string } };
  const enrollToken = (JSON.parse(l4es.calls.at(-1)!.body) as { secrets: { STILLFAIL_ENROLL_TOKEN: string } }).secrets.STILLFAIL_ENROLL_TOKEN;
  const station = await enrollStation(h, enrollToken);
  assert.equal(station.status, 200);

  // A 3xx redirect carrying application/json must never be forwarded by /v1/hub/wake.
  wakeRedirect = true;
  const wakeBody = JSON.stringify({ workspace: ws, station: station.id, target: "1:1", attempt: 1, maxAttempts: 3 });
  const wakeJwt = signHubServiceJwt(hubKey, { aud: h.origin, htm: "POST", htu: "/v1/hub/wake", body: wakeBody, now: h.now() });
  const wakeRes = await h.fetch("/v1/hub/wake", {
    method: "POST",
    headers: { authorization: `Bearer ${wakeJwt}`, "content-type": "application/json" },
    body: wakeBody,
  });
  assert.equal(wakeRes.status, 502);
  assert.deepEqual(await wakeRes.json(), { status: "retry", code: "upstream_error", retry_after_ms: 10_000 });
  wakeRedirect = false;

  // An empty 401 with content-type: application/json must map to 409 l4es_unreachable, not 502 l4es_unavailable.
  deleteStatus = 401;
  deleteHeaders = { "content-type": "application/json" };
  const unauthRes = await owner("DELETE", `${root}/serverless-stations/${managed.id}`);
  assert.equal(unauthRes.status, 409);
  assert.deepEqual(await unauthRes.json(), { error: "l4es_unreachable" });

  // A 204 No Content carrying content-type: application/json must succeed instead of failing JSON.parse("").
  deleteStatus = 204;
  deleteHeaders = { "content-type": "application/json" };
  const okRes = await owner("DELETE", `${root}/serverless-stations/${managed.id}`);
  assert.equal(okRes.status, 200);
});

test("L4ES admission gates ordinary personal workspaces while protecting admin-created, allowlisted, and existing bound workspaces", async (t) => {
  const l4es = fakeL4es();
  const h = await harness({ l4es: { respond: l4es.respond } });
  t.after(() => h.close());
  const aliceTokens = await h.login("alice");
  const admin = h.as(aliceTokens, "admin");
  const alice = h.as(aliceTokens);
  const bobTokens = await h.login("bob");
  const bob = h.as(bobTokens);
  const carolTokens = await h.login("carol");
  const carol = h.as(carolTokens);

  assert.equal((await admin("POST", "/v1/admin/hub", { mode: "allowlist", url: "wss://hub.example.test/" })).status, 200);
  const image = { file: `l4es/monoid-station-${"a".repeat(64)}.erofs.zst`, sha256: "a".repeat(64), verity: { root_hash: "b".repeat(64), salt: "c".repeat(64), data_blocks: 289100 } };
  const bucket = (await h.mf.getR2Bucket("RELEASES", "api")) as unknown as { put(key: string, value: string): Promise<unknown> };
  await bucket.put("l4es/monoid-station.json", JSON.stringify(image));

  // Platform admin's workspace defaults to l4es_allowed: true.
  const adminWs = ((await (await alice("POST", "/v1/workspaces", { name: "Admin WS" })).json()) as { id: string }).id;
  assert.equal(((await (await alice("GET", `/v1/workspaces/${adminWs}`)).json()) as { l4es_allowed?: true }).l4es_allowed, true);

  // Ordinary personal workspace (bob, non-admin) has no l4es_allowed and is rejected with 403 l4es_not_enabled without unlocking Hub.
  const bobWs = ((await (await bob("POST", "/v1/workspaces", { name: "Bob Personal" })).json()) as { id: string }).id;
  assert.equal((await bob("POST", `/v1/workspaces/${bobWs}/members`, { emails: ["carol@example.test"], role: "member" })).status, 200);
  const bobRoot = `/v1/workspaces/${bobWs}`;
  assert.equal("l4es_allowed" in ((await (await bob("GET", bobRoot)).json()) as object), false);
  for (const [path, body] of [
    ["/l4es/connect", undefined],
    ["/serverless-stations", { size: "standard" }],
  ] as const) {
    const r = await bob("POST", bobRoot + path, body);
    assert.equal(r.status, 403, path);
    assert.deepEqual(await r.json(), { error: "l4es_not_enabled" }, path);
  }
  const adminWsBefore = (((await (await admin("GET", "/v1/admin/workspaces")).json()) as { workspaces: Array<{ id: string; hub_enabled: boolean; l4es_enabled: boolean }> }).workspaces).find((w) => w.id === bobWs)!;
  assert.equal(adminWsBefore.hub_enabled, false);
  assert.equal(adminWsBefore.l4es_enabled, false);

  // Admin rejects non-boolean body on /l4es.
  assert.equal((await admin("POST", `/v1/admin/workspaces/${bobWs}/l4es`, { enabled: "yes" })).status, 400);

  // Admin enables allowlist -> manager immediately sees l4es_allowed: true, member never does.
  const enableRes = await admin("POST", `/v1/admin/workspaces/${bobWs}/l4es`, { enabled: true });
  assert.equal(enableRes.status, 200);
  assert.deepEqual(await enableRes.json(), { id: bobWs, l4es_enabled: true });
  assert.equal(((await (await bob("GET", bobRoot)).json()) as { l4es_allowed?: true }).l4es_allowed, true);
  assert.equal("l4es_allowed" in ((await (await carol("GET", bobRoot)).json()) as object), false);
  const adminWsOn = (((await (await admin("GET", "/v1/admin/workspaces")).json()) as { workspaces: Array<{ id: string; l4es_enabled: boolean }> }).workspaces).find((w) => w.id === bobWs)!;
  assert.equal(adminWsOn.l4es_enabled, true);

  // Revoking allowlist mid-OAuth blocks /l4es/finish with 403 l4es_not_enabled.
  l4es.state.code = "the-code";
  const midBegun = await bob("POST", bobRoot + "/l4es/connect");
  assert.equal(midBegun.status, 200);
  const midState = new URL((await midBegun.json() as { authorize_url: string }).authorize_url).searchParams.get("state")!;
  assert.equal((await admin("POST", `/v1/admin/workspaces/${bobWs}/l4es`, { enabled: false })).status, 200);
  const midFinish = await bob("POST", bobRoot + "/l4es/finish", { code: "the-code", state: midState });
  assert.equal(midFinish.status, 403);
  assert.deepEqual(await midFinish.json(), { error: "l4es_not_enabled" });
  assert.equal((await admin("POST", `/v1/admin/workspaces/${bobWs}/l4es`, { enabled: true })).status, 200);

  // Connect and create a serverless station while allowlisted.
  await authorize(h, bob, bobRoot, l4es, (state) => ({ code: "the-code", state }));
  const madeRes = await bob("POST", bobRoot + "/serverless-stations", { size: "standard" });
  assert.equal(madeRes.status, 200);
  const { managed } = (await madeRes.json()) as { managed: { id: string } };

  // Turn allowlist off: existing binding + managed station keep l4es_allowed: true and management/delete/disconnect still work.
  assert.equal((await admin("POST", `/v1/admin/workspaces/${bobWs}/l4es`, { enabled: false })).status, 200);
  assert.equal(((await (await bob("GET", bobRoot)).json()) as { l4es_allowed?: true }).l4es_allowed, true);
  assert.equal((await bob("DELETE", `${bobRoot}/serverless-stations/${managed.id}`)).status, 200);
  // Still bound to workspace_l4es -> still allowed.
  assert.equal(((await (await bob("GET", bobRoot)).json()) as { l4es_allowed?: true }).l4es_allowed, true);
  assert.equal((await bob("DELETE", bobRoot + "/l4es")).status, 200);
  // Once completely disconnected and with no managed stations -> l4es_allowed disappears and new connects are rejected again.
  assert.equal("l4es_allowed" in ((await (await bob("GET", bobRoot)).json()) as object), false);
  const afterDisconnect = await bob("POST", bobRoot + "/l4es/connect");
  assert.equal(afterDisconnect.status, 403);
  assert.deepEqual(await afterDisconnect.json(), { error: "l4es_not_enabled" });

  // Setting enterprise dual limits enables l4es_allowed live; resetting them disables it again.
  assert.equal((await admin("POST", `/v1/admin/workspaces/${bobWs}/limits`, { members: 12, stations: 6 })).status, 200);
  assert.equal(((await (await bob("GET", bobRoot)).json()) as { l4es_allowed?: true }).l4es_allowed, true);
  assert.equal((await bob("POST", bobRoot + "/l4es/connect")).status, 200);
  assert.equal((await admin("POST", `/v1/admin/workspaces/${bobWs}/limits`, { reset: true })).status, 200);
  assert.equal("l4es_allowed" in ((await (await bob("GET", bobRoot)).json()) as object), false);
  const afterReset = await bob("POST", bobRoot + "/l4es/connect");
  assert.equal(afterReset.status, 403);
  assert.deepEqual(await afterReset.json(), { error: "l4es_not_enabled" });
});

test("deleting the last managed record in mode=all pushes live Hub removal to online member and station", async (t) => {
  const l4es = fakeL4es();
  const h = await harness({ l4es: { respond: l4es.respond } });
  t.after(() => h.close());
  const aliceTokens = await h.login("alice");
  const admin = h.as(aliceTokens, "admin");
  const bobTokens = await h.login("bob");
  const bob = h.as(bobTokens);
  const hubUrl = "wss://hub.example.test/v1/hub/ws";
  assert.equal((await admin("POST", "/v1/admin/hub", { url: "https://hub.example.test", mode: "all" })).status, 200);

  // Publish the station image so serverless-stations POST proceeds to L4ES.
  const image = { file: `l4es/monoid-station-${"a".repeat(64)}.erofs.zst`, sha256: "a".repeat(64), verity: { root_hash: "b".repeat(64), salt: "c".repeat(64), data_blocks: 289100 } };
  const bucket = (await h.mf.getR2Bucket("RELEASES", "api")) as unknown as { put(key: string, value: string): Promise<unknown> };
  await bucket.put("l4es/monoid-station.json", JSON.stringify(image));

  // Ordinary personal workspace (no enterprise limits, bob is not a platform admin).
  const bobWs = ((await (await bob("POST", "/v1/workspaces", { name: "Bob Live Push" })).json()) as { id: string }).id;
  const bobRoot = `/v1/workspaces/${bobWs}`;
  assert.equal((await admin("POST", `/v1/admin/workspaces/${bobWs}/l4es`, { enabled: true })).status, 200);

  // Enroll an ordinary full BYOD station.
  const enr = (await (await bob("POST", `${bobRoot}/enrollments`, { name: "byod-st" })).json()) as { token: string };
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const stId = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (msg: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(msg)));
  const enrollSig = await sign(`stillfail-station-enroll-v1:${h.origin}:${enr.token}:${stId}`);
  assert.equal((await h.fetch("/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: enr.token, station: stId, signature: enrollSig, version: "0.5.0" }),
  })).status, 200);

  // Bind L4ES and leave one failed (unenrolled) managed_stations record.
  l4es.state.code = "the-code";
  await authorize(h, bob, bobRoot, l4es, (state) => ({ code: "the-code", state }));
  l4es.state.create = { status: 500, body: '{"error":"database timeout"}' };
  assert.equal((await bob("POST", `${bobRoot}/serverless-stations`, { size: "standard" })).status, 502);
  const kept = ((await (await bob("GET", bobRoot)).json()) as { managed: { id: string; failed?: true }[] }).managed;
  assert.equal(kept.length, 1);
  assert.equal(kept[0]!.failed, true);

  // Clear explicit hub_enabled so Hub eligibility rests solely on the managed_stations row.
  const dir = await h.object("DIRECTORY", "primary");
  await dir.sqlRun("UPDATE workspaces SET hub_enabled = NULL WHERE id = ?", bobWs);

  // Connect online full station WS and online member event stream WS.
  const ts = h.now();
  const stRes = await h.fetch("/v1/stations/connect", {
    headers: {
      upgrade: "websocket",
      "x-stillfail-station": stId,
      "x-stillfail-ts": String(ts),
      "x-stillfail-signature": await sign(`stillfail-station-connect-v1:${h.origin}:${stId}:${ts}`),
      "x-stillfail-version": "0.5.0",
    },
  });
  assert.equal(stRes.status, 101);
  const stationWs = stRes.webSocket!;
  const stateFrames: Array<{ type?: string; hub?: { url: string; workspaces: string[] } }> = [];
  stationWs.addEventListener("message", (ev) => {
    try {
      const msg = JSON.parse(String(ev.data));
      if (msg.type === "state") stateFrames.push(msg);
    } catch {}
  });
  stationWs.accept();
  t.after(() => stationWs.close());

  const evRes = await h.fetch("/v1/events", {
    headers: {
      upgrade: "websocket",
      "sec-websocket-protocol": `stillfail-events, stillfail-token.${bobTokens.access_token}`,
    },
  });
  assert.equal(evRes.status, 101);
  const bobWsSocket = evRes.webSocket!;
  const bobEvents: Array<{ type?: string }> = [];
  bobWsSocket.addEventListener("message", (ev) => {
    try {
      const msg = JSON.parse(String(ev.data));
      bobEvents.push(msg);
    } catch {}
  });
  bobWsSocket.accept();
  t.after(() => bobWsSocket.close());

  await h.settled();
  await h.heard(stationWs);
  await h.heard(bobWsSocket);
  assert.deepEqual(stateFrames.at(-1)?.hub?.workspaces, [bobWs]);
  const meBefore = (await (await bob("GET", "/v1/me")).json()) as { workspaces: Array<{ id: string; hub_url?: string }> };
  assert.equal(meBefore.workspaces.find((w) => w.id === bobWs)?.hub_url, hubUrl);

  // Deleting the last managed_stations row via the real DELETE endpoint drops Hub and pushes both sockets live.
  const stateCountBefore = stateFrames.length;
  const wsEventsBefore = bobEvents.filter((e) => e.type === "workspaces").length;
  assert.equal((await bob("DELETE", `${bobRoot}/serverless-stations/${kept[0]!.id}`)).status, 200);
  await h.settled();
  await h.heard(stationWs);
  await h.heard(bobWsSocket);

  const newStates = stateFrames.slice(stateCountBefore);
  assert.ok(newStates.length >= 1, "online station must receive a new state frame");
  assert.equal(newStates.at(-1)?.hub, undefined, "new state frame must drop Hub routing for the workspace");
  const wsEventsAfter = bobEvents.filter((e) => e.type === "workspaces").length;
  assert.ok(wsEventsAfter > wsEventsBefore, "online member must receive a workspaces list push");
  const meAfter = (await (await bob("GET", "/v1/me")).json()) as { workspaces: Array<{ id: string; hub_url?: string }> };
  assert.equal(meAfter.workspaces.find((w) => w.id === bobWs)?.hub_url, undefined);
});
