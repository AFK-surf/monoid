// Match the runner's hashFiles for these fixed roots. Each root contributes in declaration
// order, with a depth-first walk in readdir order. Only files present in this checkout count.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";

const inputs = JSON.parse(readFileSync(new URL("./inputs.json", import.meta.url), "utf8"));

function digest(patterns) {
  const result = createHash("sha256");
  let matched = false;
  function visit(path, locks) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isDirectory()) {
      for (const child of readdirSync(path)) visit(join(path, child), locks);
    } else if (!locks || basename(path) === "pion.lock") {
      // The runner reads file links but does not descend into linked directories.
      if (stat.isSymbolicLink() && statSync(path).isDirectory()) return;
      result.update(createHash("sha256").update(readFileSync(path)).digest());
      matched = true;
    }
  }
  // A recursive lock pattern includes its root's pion.lock exactly once.
  for (const pattern of new Set(patterns)) {
    visit(join(process.cwd(), pattern.replace(/\/\*\*(\/pion\.lock)?$/, "")), pattern.endsWith("/**/pion.lock"));
  }
  return matched ? result.digest("hex") : "";
}

const scope = process.argv[2];
if (!Object.hasOwn(inputs, scope)) throw new Error("Unknown Pion CAS scope");
const { toolchain, sources, locks } = inputs[scope];
console.log([digest([toolchain]), digest(sources), digest(locks)].join(":"));
