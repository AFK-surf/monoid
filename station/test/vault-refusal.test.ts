import assert from "node:assert/strict";
import { createPrivateKey, sign } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { FIXED_REASONS, safeReason } from "../src/vault/refusal-log.ts";
import { log } from "../src/ops/log.ts";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Entry, admit, entryHash, genesis, signedBytes as lockBytes } from "../../shared/lock.ts";
import type { Request } from "../src/api/request.ts";
import { routes } from "../src/api/routes/vault.ts";
import type { BoxCert } from "../src/vault/crypto.ts";
import { VaultStore } from "../src/vault/store.ts";

test("vault write refusals log only fixed fields", async (t) => {
  const v = JSON.parse(readFileSync(new URL("./fixtures/vault-vectors.json", import.meta.url), "utf8")) as {
    ws: string; signer: { key: string; seed: string }; device: { id: string }; cert: BoxCert;
  };
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(v.signer.seed, "hex")]), format: "der", type: "pkcs8" });
  const body = { owner: "member01private", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: { keys: [] },
    members: [{ sub: "member01private", email: "lin@example.com", role: "owner" }],
    devices: [{ id: v.device.id, sub: "member01private", kind: "app", label: "member01private", sign_key: v.signer.key }], passkeys: [], stations: [], gateways: [] };
  const unsigned = { v: 1, ws: v.ws, seq: 0, prev: null, at: 1000, kind: "genesis", body } as Omit<Entry, "sig">;
  const state = genesis({ ...unsigned, sig: { key: v.signer.key, alg: "Ed25519", sig: sign(null, lockBytes(entryHash(unsigned as Entry)), key).toString("hex") } });
  assert.equal(admit(state, { sub: "member01private", endpoint: v.device.id }, 0).device.id, v.device.id);
  const warn = t.mock.method(log, "warn", () => {});
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const table = routes({ vaults: new VaultStore(db), lock: () => ({ ...state, genesis: "" }) });
  for (const [path, status, code, copy] of [
    ["/vault/boxes", 403, "vault_not_device", false],
    ["/vault/vaults", 400, "vault_invalid", true],
  ] as const) {
    const r: Request = { method: "PUT", path, query: copy ? [["copy", "1"]] : [], headers: {}, lang: "en",
      viewer: { sub: "member01private", device: "device01private", workspace: v.ws, email: "lin@example.com", name: "Lin", role: "owner" },
      body: Buffer.from(JSON.stringify(copy ? { title: "secret-sentinel" } : v.cert)) };
    const reply = await table.find(x => x.method === "PUT" && x.pattern.test(path))!.handle(r, []);
    assert.equal(reply.status, status);
    assert.deepEqual(warn.mock.calls.at(-1)?.arguments, ["vault", "vault request refused", {
      method: "PUT", path, status, code, errorKey: "", copy, personal: true, sub: "member01", device: "device01",
      error: copy ? "a vault, as JSON" : "a device publishes its own box certificate",
    }]);
  }
  assert.equal(warn.mock.callCount(), 2);
});

const pionReasons = (dir: string) => {
  const source = readFileSync(new URL(`../../pion/${dir}/src/vault_safe_reason.pion`, import.meta.url), "utf8");
  return [...source.matchAll(/^    (".*?") (?:\||=>)/gm)].map(m => JSON.parse(m[1]!));
};

test("vault refusal reasons match station-host and normalize safely", () => {
  assert.deepEqual(pionReasons("station-host/host_vault"), [...FIXED_REASONS]);
  const gone = "the box certificate's device is not an app device in the lock";
  assert.equal(safeReason(gone), gone);
  assert.equal(safeReason("member secret-sentinel is not in the lock"), "vault request refused");
});

test("vault refusal reasons match client-core when checked out", (t) => {
  // check-station-pr uses a sparse checkout that includes pion/station-host but not pion/client-core.
  if (!existsSync(new URL("../../pion/client-core/packages/sync/src/vault_safe_reason.pion", import.meta.url))) {
    t.skip("pion/client-core is not in sparse checkout");
    return;
  }
  assert.deepEqual(pionReasons("client-core/packages/sync"), [...FIXED_REASONS]);
});
