// What cloud/deploy.py builds for each static part (static_build_commands), and cloud/build-static.ts's halves: a
// preview or site deploy builds no web app, so it needs neither the app's page (app-web) nor the browser's iroh.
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
print(json.dumps({p: deploy.static_build_commands([p]) for p in ["preview", "site-beta", "status", "web-beta", "web"]}))
print(json.dumps(deploy.static_build_commands(["web-beta", "preview"])))
`).trim().split("\n");
  const each = JSON.parse(out[0]!) as Record<string, [string, string[]][]>;
  const web = [
    ["cloud-web", ["node", "scripts/native.ts", "iroh-pkg"]],
    ["cloud-web", ["pnpm", "exec", "vp", "build", "--config", "web/vite.config.ts", "--mode", "cloud"]],
    ["cloud-web", ["node", "cloud/build-static.ts", "--pack-web"]],
  ];
  const preview = [["cloud-preview", ["node", "cloud/build-static.ts", "--preview"]]];
  assert.deepEqual(each.preview, preview);
  assert.deepEqual(each["site-beta"], []);
  assert.deepEqual(each.status, []);
  assert.deepEqual(each["web-beta"], web);
  assert.deepEqual(each.web, web);
  assert.deepEqual(JSON.parse(out[1]!), [...web, ...preview]);
});

test("a preview or site deploy runs neither the app's build nor the browser's iroh, and rebrands only its own site", () => {
  python(`${load}
runs, rebranded = [], []
deploy.ROOT = deploy.REPO = Path(directory)
deploy.account_id = lambda: "0" * 32
deploy.beta_ready = lambda _: True
deploy.subprocess.run = lambda command, **kwargs: runs.append(command)
deploy.shutil.which = lambda name: "/usr/bin/pionc"
deploy.read_template = lambda *args: {"name": "test", "vars": {"PUBLIC_ORIGIN": "https://example.test"}, "assets": {}}
deploy.rebrand_static = lambda cloud=None, sites=deploy.STATIC_SITES: rebranded.append(tuple(sites))
deploy.wrangler = lambda *args, **kwargs: None
os.environ["STILLFAIL_BETA"] = "on"
for parts, built, sites in (
    (["preview"], [["node", "cloud/build-static.ts", "--preview"]], ("cloud-preview",)),
    (["site-beta"], [["node", "website/build.mjs", "--site", deploy.beta_zone(), "--out", "dist/site-beta"]], None),
):
    runs.clear(); rebranded.clear()
    sys.argv = ["deploy.py", "--dry-run", *parts]
    deploy.main()
    assert runs == built, (parts, runs)
    assert rebranded == ([sites] if sites else []), (parts, rebranded)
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
