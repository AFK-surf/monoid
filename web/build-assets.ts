import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants } from "node:zlib";
import { hasBrotliCopy } from "../cloud/src/web-assets.ts";

/** Name the whole app by its files. A dry run can build the page without the app. */
export function appPackage(dir: string): { version: string; imports: Record<string, string> } | undefined {
  if (!existsSync(dir)) return undefined;
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile() && !file.name.endsWith(".br"))
    .map((file) => relative(dir, join(file.parentPath, file.name)).split(sep).join("/"))
    .sort();
  if (!files.length) return undefined;
  const hash = createHash("sha256");
  for (const name of files) {
    const bytes = readFileSync(join(dir, name));
    // A path cannot contain NUL. The byte count marks the next path even for binary files.
    hash.update(name).update("\0").update(String(bytes.length)).update("\0").update(bytes);
  }
  const version = hash.digest("hex").slice(0, 32);
  // Relative imports do not inherit the query of the module that imports them.
  const imports: Record<string, string> = {};
  for (const name of files) {
    if (!name.endsWith(".mjs")) continue;
    const path = "/mbui/" + name.split("/").map(encodeURIComponent).join("/");
    imports[path] = path + "?b=" + version;
  }
  return { version, imports };
}

const compress = promisify(brotliCompress);

/** Compress the boot files in parallel after Vite writes the core and copies the app. */
export async function packWeb(dir: string): Promise<void> {
  const paths = ["mbui", "assets"].flatMap((folder) => {
    const root = join(dir, folder);
    if (!existsSync(root)) return [];
    return readdirSync(root).filter((name) => hasBrotliCopy(`/${folder}/${name}`)).map((name) => join(root, name));
  });
  await Promise.all(paths.map(async (path) => {
    const bytes = await readFile(path);
    const packed = await compress(bytes, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: 10,
        [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
      },
    });
    await writeFile(path + ".br", packed);
  }));
}
