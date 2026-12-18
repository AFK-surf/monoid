import { existsSync, readdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { brotliQ11Cached, pruneBrotliCache } from "../shared/brotli-cache.ts";
import { hasBrotliCopy } from "./src/web-assets.ts";

/** Compress the boot files in parallel after Vite writes the core and copies the app. */
export async function packWeb(dir: string): Promise<void> {
  const paths = ["mbui", "assets"].flatMap((folder) => {
    const root = join(dir, folder);
    if (!existsSync(root)) return [];
    return readdirSync(root).filter((name) => hasBrotliCopy(`/${folder}/${name}`)).map((name) => join(root, name));
  });
  await Promise.all(paths.map(async (path) => {
    const bytes = await readFile(path);
    const packed = await brotliQ11Cached(bytes);
    await writeFile(path + ".br", packed);
  }));
  pruneBrotliCache();
}
