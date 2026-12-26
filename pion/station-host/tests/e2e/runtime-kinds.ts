// The runtimes a core of now says it speaks (its `stillfail-runtimes` header): the station's own list, read from its
// source (pion/station-main's station_drivers `runtime_kinds`, each by its name in `runtime_kind_to_str`).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../../../station-main/packages/station_drivers/src/types.pion", import.meta.url), "utf8");
const bodyOf = (fn: string) => {
  const at = source.indexOf(`pub fn ${fn}(`);
  assert.ok(at >= 0, `types.pion has no ${fn}`);
  // (a checkout may write its lines' ends as Windows does, and the last function may end the file)
  const body = /^.*?\r?\n\}(?:\r?\n|$)/s.exec(source.slice(at));
  assert.ok(body, `types.pion's ${fn} has no end`);
  return body[0];
};
const names = new Map([...bodyOf("runtime_kind_to_str").matchAll(/RuntimeKind::(\w+) => "([^"]+)"/g)].map((m) => [m[1]!, m[2]!]));

export const RUNTIME_KINDS: readonly string[] = [...bodyOf("runtime_kinds").matchAll(/RuntimeKind::(\w+)/g)].map((m) => {
  const name = names.get(m[1]!);
  assert.ok(name !== undefined, `types.pion names no RuntimeKind::${m[1]}`);
  return name;
});
assert.ok(RUNTIME_KINDS.length > 0 && RUNTIME_KINDS.length === names.size, `types.pion lists ${RUNTIME_KINDS.length} runtimes and names ${names.size}`);
