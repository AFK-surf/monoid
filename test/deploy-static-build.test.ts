// What cloud/deploy.py builds for each static part (static_build_commands), and cloud/build-static.ts's halves: an
// admin, preview or site deploy builds no web app, so it needs neither the app's page (app-web) nor the browser's iroh.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const repo = fileURLToPath(new URL("..", import.meta.url));

function python(program: string) {
  const result = spawnSync("python3", ["-c", program], { cwd: repo, encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

const load = String.raw`
import importlib.util, json, os, sys, tempfile
from pathlib import Path
directory = tempfile.mkdtemp(prefix="deploy-static-build-")
os.environ["STILLFAIL_DEPLOY_DIR"] = directory
spec = importlib.util.spec_from_file_location("deploy", "cloud/deploy.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)
`;

test("each static part builds its own site alone", () => {
  const out = python(`${load}
print(json.dumps({p: deploy.static_build_commands([p]) for p in ["admin", "preview", "site-beta", "status", "web-beta", "web"]}))
print(json.dumps(deploy.static_build_commands(["web-beta", "admin", "preview"])))
`).trim().split("\n");
  const each = JSON.parse(out[0]!) as Record<string, [string, string[]][]>;
  const web = [
    ["cloud-web", ["node", "scripts/native.ts", "iroh-pkg"]],
    ["cloud-web", ["pnpm", "exec", "vp", "build", "--config", "web/vite.config.ts", "--mode", "cloud"]],
    ["cloud-web", ["node", "cloud/build-static.ts", "--pack-web"]],
  ];
  const admin = [["cloud-admin", ["pnpm", "exec", "vp", "build", "--config", "web/vite.config.ts", "--mode", "cloud-admin"]]];
  const preview = [["cloud-preview", ["node", "cloud/build-static.ts", "--preview"]]];
  assert.deepEqual(each.admin, admin);
  assert.deepEqual(each.preview, preview);
  assert.deepEqual(each["site-beta"], []);
  assert.deepEqual(each.status, []);
  assert.deepEqual(each["web-beta"], web);
  assert.deepEqual(each.web, web);
  // all three: what package.json's build:cloud does, in its order
  assert.deepEqual(JSON.parse(out[1]!), [...web, ...admin, ...preview]);
});

test("an admin deploy runs neither the app's build nor the browser's iroh, and rebrands only its own site", () => {
  python(`${load}
runs, rebranded = [], []
deploy.ROOT = deploy.REPO = Path(directory)
deploy.account_id = lambda: "0" * 32
deploy.beta_ready = lambda _: True
deploy.subprocess.run = lambda command, **kwargs: runs.append(command)
deploy.shutil.which = lambda name: "/usr/bin/pionc"  # pionc there: still no web-app.sh for the console
deploy.read_template = lambda *args: {"name": "test", "vars": {"PUBLIC_ORIGIN": "https://example.test", "ADMIN_ORIGIN": "https://admin.example.test"}, "assets": {}}
deploy.rebrand_static = lambda cloud=None, sites=deploy.STATIC_SITES: rebranded.append(tuple(sites))
deploy.wrangler = lambda *args, **kwargs: None
os.environ["STILLFAIL_BETA"] = "on"
for parts, built, sites in (
    (["admin"], [["pnpm", "exec", "vp", "build", "--config", "web/vite.config.ts", "--mode", "cloud-admin"]], ("cloud-admin",)),
    (["org"], [["bash", "pion/org-console/scripts/build-web.sh"]], ("cloud-org",)),
    (["preview"], [["node", "cloud/build-static.ts", "--preview"]], ("cloud-preview",)),
    (["site-beta"], [["node", "website/build.mjs", "--site", deploy.beta_zone(), "--out", "dist/site-beta"]], None),
):
    runs.clear(); rebranded.clear()
    sys.argv = ["deploy.py", "--dry-run", *parts]
    deploy.main()
    assert runs == built, (parts, runs)
    assert rebranded == ([sites] if sites else []), (parts, rebranded)
runs.clear(); rebranded.clear()
deploy.shutil.which = lambda _: None
os.environ.pop("PIONC", None)
sys.argv = ["deploy.py", "--dry-run", "org"]
deploy.main()
assert not runs and not rebranded
sys.argv = ["deploy.py", "org"]
try:
    deploy.main()
except SystemExit as error:
    assert "no pionc" in str(error), error
else:
    raise AssertionError("missing compiler and assets")
index = deploy.REPO / "dist/cloud-org/index.html"
index.parent.mkdir(parents=True)
index.touch()
sys.argv = ["deploy.py", "--dry-run", "org"]
deploy.main()
assert not runs and rebranded == [("cloud-org",)]
`);
});

test("build-static --preview writes the preview host without the web app's build; an unknown argument fails", () => {
  const hadWeb = existsSync(join(repo, "dist", "cloud-web"));
  const preview = spawnSync(process.execPath, ["cloud/build-static.ts", "--preview"], { cwd: repo, encoding: "utf8" });
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /preview host: \d+ files in /);
  assert.ok(existsSync(join(repo, "dist", "cloud-preview", "_headers")), "the preview host's files in dist/cloud-preview");
  if (!hadWeb) assert.ok(!existsSync(join(repo, "dist", "cloud-web")), "--preview made no dist/cloud-web");
  const wrong = spawnSync(process.execPath, ["cloud/build-static.ts", "--web"], { cwd: repo, encoding: "utf8" });
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /unknown argument --web/);
});
