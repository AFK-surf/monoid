// The skills every station carries (station/assets/skills): each one's head is YAML every runtime reads alike.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("every built-in station skill has valid YAML frontmatter (no unquoted ': ' mapping ambiguities)", async () => {
  const dir = fileURLToPath(new URL("../assets/skills/", import.meta.url));
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
  assert.ok(files.length > 0);
  for (const file of files) {
    const text = await readFile(join(dir, file), "utf8");
    const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
    assert.ok(m !== null, `${file} must start with YAML frontmatter`);
    const said = new Map<string, string>();
    for (const rawLine of m[1]!.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === "" || line.startsWith("#")) continue;
      const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
      assert.ok(kv !== null, `${file} frontmatter line is not key: value: ${line}`);
      const val = kv[2]!.trim();
      const quoted = (val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"));
      said.set(kv[1]!, quoted ? val.slice(1, -1) : val);
      if (!quoted) {
        assert.equal(val.includes(": "), false, `${file} frontmatter ${kv[1]} contains unquoted ": " (invalid YAML mapping): ${line}`);
        assert.equal(val.includes(" #"), false, `${file} frontmatter ${kv[1]} contains unquoted " #" comment: ${line}`);
      }
    }
    assert.equal(said.get("name"), file.slice(0, -3), `${file} name must match filename`);
    assert.ok((said.get("description") ?? "").length > 10, `${file} must have a non-empty description`);
  }
});
