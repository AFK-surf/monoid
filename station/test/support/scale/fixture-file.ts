// The scale fixture of a size (fixture.ts) as a database file, made once for what makes it (`MADE_OF`) and kept in
// `SCALE_FIXTURE_DIR` (a CI cache's) or the machine's temp directory: what each scale test copies in as its station's.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ScaleSize, makeScaleStore } from "./fixture.ts";

/// Every file the fixture is made of: what writes it, what opens its store, and the store's own schema.
const MADE_OF = ["./fixture.ts", "../store/fresh.ts", "../../fixtures/node-store.sql"];

let made: string | undefined;
/// The fixture of `size` as a file.
export function fixtureOf(name: string, size: ScaleSize): string {
  if (made === undefined) {
    const h = createHash("sha256");
    for (const f of MADE_OF) h.update(f).update(readFileSync(new URL(f, import.meta.url)));
    made = h.digest("hex");
  }
  const key = createHash("sha256").update(made).update(JSON.stringify(size)).digest("hex").slice(0, 16);
  const cache = process.env.SCALE_FIXTURE_DIR ?? join(tmpdir(), "stillfail-scale-fixture");
  mkdirSync(cache, { recursive: true });
  const file = join(cache, `${name}-${key}.db`);
  if (!existsSync(file)) {
    const making = join(cache, `${name}-${key}.${process.pid}.making`);
    makeScaleStore(making, size);
    renameSync(making, file);
  }
  return file;
}
