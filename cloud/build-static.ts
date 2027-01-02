// Finish the static sites after Vite builds the web app. Write the preview host's files and
// compress the web app's boot files for the static Worker.
//   node cloud/build-static.ts               both: the preview host, then the web app's boot files
//   node cloud/build-static.ts --preview     the preview host alone (dist/cloud-preview; dist/cloud-web not read)
//   node cloud/build-static.ts --pack-web    the web app's boot files alone (no annotate bundle built)
// deploy.py builds only the sites a deploy takes (static_build_commands): a preview deploy builds no web app.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const root = join(import.meta.dirname, "..");
const args = process.argv.slice(2);
const unknown = args.filter((a) => a !== "--preview" && a !== "--pack-web");
if (unknown.length) {
  console.error(`build-static: unknown argument ${unknown.join(" ")} (usage: node cloud/build-static.ts [--preview] [--pack-web])`);
  process.exit(2);
}
const preview = !args.length || args.includes("--preview");
const pack = !args.length || args.includes("--pack-web");

function write(out: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(out, path)), { recursive: true });
    writeFileSync(join(out, path), text);
  }
}

if (preview) {
  const { build } = await import("vite");
  const { previewFiles } = await import("./src/preview.ts");
  const bundled = await build({
    configFile: false, logLevel: "warn",
    build: { write: false, minify: true, lib: { entry: join(root, "web/src/annotate/frame.ts"), formats: ["iife"], name: "stillfailAnnotateBundle" } },
  });
  const annotate = (Array.isArray(bundled) ? bundled[0]! : bundled as { output: { type: string; code?: string }[] }).output.find((o) => o.type === "chunk")!.code!;
  const out = join(root, "dist", "cloud-preview");
  const files = previewFiles(annotate);
  write(out, files);
  console.log(`preview host: ${Object.keys(files).length} files in ${out}`);
}

if (pack) {
  const { packWeb } = await import("./pack-web.ts");
  await packWeb(join(root, "dist", "cloud-web"));
  const dir = join(root, "dist", "cloud-web");
  // A dry run can omit the whole app. The static job must always supply it.
  const release = process.env.STILLFAIL_WEB_SPLIT_BETA !== undefined;
  if (release || existsSync(join(dir, "mbui"))) {
    const { betaSplit, checkWebWasm } = await import("../web/build-assets.ts");
    checkWebWasm(dir, release ? betaSplit() : undefined, release ? process.env.GITHUB_SHA : undefined, (budget) => {
      for (const line of budget.lines) console.log(line);
      for (const warning of budget.warnings) console.log(`::warning::${warning}`);
    });
  }
}
