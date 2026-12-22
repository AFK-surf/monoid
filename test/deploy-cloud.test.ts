import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

test("the monoid API keeps the repository that signs release notifications", () => {
  const program = String.raw`
import importlib.util, json

spec = importlib.util.spec_from_file_location("deploy", "cloud/deploy.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)
original = deploy.read_template()
monoid = deploy.for_cloud(original, "monoid")
print(json.dumps({"original": original["vars"], "monoid": monoid["vars"]}))
`;
  const result = spawnSync("python3", ["-c", program], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, STILLFAIL_CLOUD: "" },
    encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const { original, monoid } = JSON.parse(result.stdout);
  assert.equal(monoid.PUBLIC_ORIGIN, "https://app.monoid.build");
  assert.equal(monoid.BETA_ORIGIN, "https://app.monoid.zone");
  assert.equal(monoid.STATUS_REPO_ID, original.STATUS_REPO_ID);
});

test("stillfail drops org.still.fail while monoid keeps one org.monoid.build route and drops guest org", () => {
  const program = String.raw`
import copy, importlib.util, json

spec = importlib.util.spec_from_file_location("deploy", "cloud/deploy.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)
original = deploy.read_template()
monoid = deploy.for_cloud(copy.deepcopy(original), "monoid")
with_legacy = copy.deepcopy(original)
with_legacy["routes"].append({"pattern": "org.still.fail/v1/*", "zone_name": "still.fail"})
monoid_from_legacy = deploy.for_cloud(with_legacy, "monoid")
print(json.dumps({
    "original_routes": original["routes"],
    "original_vars": original["vars"],
    "monoid_routes": monoid["routes"],
    "monoid_vars": monoid["vars"],
    "monoid_from_legacy_routes": monoid_from_legacy["routes"],
    "monoid_guests": deploy.CLOUDS["monoid"]["guests"],
}))
`;
  const result = spawnSync("python3", ["-c", program], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, STILLFAIL_CLOUD: "" },
    encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(
    data.original_routes.some((r: { pattern: string }) => r.pattern === "org.still.fail/v1/*"),
    false,
  );
  assert.equal("ORG_ORIGIN" in data.original_vars, false);
  const expectedRoute = { pattern: "org.monoid.build/v1/*", zone_name: "monoid.build" };
  assert.deepEqual(
    data.monoid_routes.filter((r: { pattern: string }) => r.pattern === expectedRoute.pattern),
    [expectedRoute],
  );
  assert.deepEqual(
    data.monoid_from_legacy_routes.filter((r: { pattern: string }) => r.pattern === expectedRoute.pattern),
    [expectedRoute],
  );
  assert.equal(data.monoid_vars.ORG_ORIGIN, "https://org.monoid.build");
  assert.deepEqual(data.monoid_guests, [{ origin: "https://app.still.fail", beta: "https://app.youdid.wtf" }]);
});
