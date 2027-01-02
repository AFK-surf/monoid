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

test("stillfail and monoid drop enterprise org routes and vars while monoid keeps its own api vars and guests", () => {
  const program = String.raw`
import copy, importlib.util, json

spec = importlib.util.spec_from_file_location("deploy", "cloud/deploy.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)
original = deploy.read_template()
monoid = deploy.for_cloud(copy.deepcopy(original), "monoid")
print(json.dumps({
    "original_routes": original["routes"],
    "original_vars": original["vars"],
    "monoid_routes": monoid["routes"],
    "monoid_vars": monoid["vars"],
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
  assert.equal(
    data.monoid_routes.some((r: { pattern: string }) =>
      r.pattern === "org.monoid.build/v1/*" || r.pattern === "org.still.fail/v1/*"
    ),
    false,
  );
  for (const key of ["ORG_ORIGIN", "ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "OAUTH_EXTRA_ORIGINS"]) {
    assert.equal(key in data.original_vars, false, `stillfail must not set ${key}`);
    assert.equal(key in data.monoid_vars, false, `monoid must not set ${key}`);
  }
  assert.equal(data.monoid_vars.RELEASES_UPSTREAM, "https://app.still.fail/releases");
  assert.deepEqual(data.monoid_vars.SHORT_ORIGINS, {
    "https://app.monoid.build": "https://monoid.build",
    "https://app.monoid.zone": "https://monoid.zone",
    "https://app.still.fail": "https://still.fail",
    "https://app.youdid.wtf": "https://youdid.wtf",
  });
  assert.deepEqual(data.monoid_guests, [{ origin: "https://app.still.fail", beta: "https://app.youdid.wtf" }]);
});
