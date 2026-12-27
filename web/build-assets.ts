import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { brotliDecompressSync } from "node:zlib";

const WASM_ASSETS = new Set(["stillfail_web.wasm", "stillfail_web.hot.wasm", "stillfail_web.cold.wasm", "core.wasm", "core.hot.wasm", "core.cold.wasm"]);

// Only the still.fail static job passes the mode it used to prepare the app. Other builds keep both originals.
export function betaSplit(mode = process.env.STILLFAIL_WEB_SPLIT_BETA): boolean {
  if (mode === undefined) return false;
  if ((mode !== "on" && mode !== "off") || readFileSync(new URL("./src/core/wasm-split-beta", import.meta.url), "utf8") !== mode + "\n") {
    throw new Error("The web build must match wasm-split-beta");
  }
  return mode === "on";
}

export type AppPackage = { version: string; imports: Record<string, string>; wasmHashes: Record<string, string>; wasmSizes: Record<string, number>; coreWordHashes: Record<string, string> };

/** Name the whole app by its files. A dry run can build the page without the app. */
export function appPackage(dir: string): AppPackage | undefined {
  if (!existsSync(dir)) return undefined;
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile() && !file.name.endsWith(".br"))
    .map((file) => relative(dir, join(file.parentPath, file.name)).split(sep).join("/"))
    .sort();
  if (!files.length) return undefined;
  const hash = createHash("sha256");
  const wasmHashes: Record<string, string> = {};
  const coreWordHashes: Record<string, string> = {};
  const wasmSizes: Record<string, number> = {};
  for (const name of files) {
    const bytes = readFileSync(join(dir, name));
    // A path cannot contain NUL. The byte count marks the next path even for binary files.
    hash.update(name).update("\0").update(String(bytes.length)).update("\0").update(bytes);
    if (/^core-words-[a-zA-Z-]+\.txt$/.test(name)) {
      coreWordHashes[name] = createHash("sha256").update(bytes).digest("hex");
    }
    if (WASM_ASSETS.has(name)) {
      wasmHashes[name] = createHash("sha256").update(bytes).digest("hex");
      wasmSizes[name] = bytes.length;
    }
  }
  for (const name of ["core", "stillfail_web"]) {
    const hot = name + ".hot.wasm", cold = name + ".cold.wasm";
    if ((hot in wasmSizes || cold in wasmSizes) && !(wasmSizes[hot] && wasmSizes[cold] && wasmSizes[name + ".wasm"])) {
      throw new Error(`A split ${name} needs both parts and the original ${name}.wasm`);
    }
  }
  const version = hash.digest("hex").slice(0, 32);
  // Relative imports do not inherit the query of the module that imports them.
  const imports: Record<string, string> = {};
  for (const name of files) {
    if (!name.endsWith(".mjs")) continue;
    const path = "/mbui/" + name.split("/").map(encodeURIComponent).join("/");
    imports[path] = path + "?b=" + version;
  }
  return { version, imports, wasmHashes, wasmSizes, coreWordHashes };
}

/** Serialize build.json for the web app, carrying the /mbui/ package version when present. */
export function buildJson(build: string, revision: string | null, app?: Pick<AppPackage, "version" | "wasmHashes">, beta = false): string {
  const appVersion = app?.version ? { appVersion: app.version } : {};
  const wasmHashes = app?.wasmHashes && Object.keys(app.wasmHashes).length > 0 ? { wasmHashes: app.wasmHashes } : {};
  const split = beta ? { wasmSplit: "beta" } : {};
  return `${JSON.stringify({ version: build, build: Number(build.split(".")[2]), revision, ...appVersion, ...wasmHashes, ...split })}\n`;
}

/** Check the files that the Worker will serve against the manifest Vite wrote before compression. */
export function checkWebWasm(dir: string, beta: boolean, revision?: string): void {
  const mbui = join(dir, "mbui");
  const app = appPackage(mbui);
  const build = JSON.parse(readFileSync(join(dir, "build.json"), "utf8"));
  if (!app || build.appVersion !== app.version || (revision && build.revision !== revision) ||
      build.wasmSplit !== (beta ? "beta" : undefined)) {
    throw new Error("Web package, revision or split mode differs from build.json");
  }
  const expected = beta ? WASM_ASSETS : new Set(["core.wasm", "stillfail_web.wasm"]);
  if (Object.keys(build.wasmHashes ?? {}).length !== expected.size) throw new Error("Unexpected Wasm hashes in build.json");
  for (const name of WASM_ASSETS) {
    const br = join(mbui, name + ".br");
    if (!expected.has(name)) {
      if (name in app.wasmHashes || existsSync(br)) throw new Error(`Unexpected ${name} or its Brotli copy`);
      continue;
    }
    const hash = app.wasmHashes[name];
    if (!app.wasmSizes[name] || !hash || build.wasmHashes[name] !== hash) throw new Error(`Missing or mismatched ${name}`);
    const bytes = brotliDecompressSync(readFileSync(br), { maxOutputLength: app.wasmSizes[name] });
    if (createHash("sha256").update(bytes).digest("hex") !== hash) throw new Error(`Mismatched ${name}.br`);
  }
}
