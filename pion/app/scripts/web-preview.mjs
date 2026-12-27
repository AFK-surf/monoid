#!/usr/bin/env node
// Write the visualization strings used by native previews. Browser previews already
// have the frame's own socket and annotation scripts, so they never need native page.js.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export function previewViz() {
  const source = new URL("../packages/sfbase/src/00_init_order.pion", import.meta.url);
  const lines = readFileSync(source, "utf8").split(/\r?\n/);
  const block = (name) => {
    let i = lines.indexOf(`pub let ${name} : String =`) + 1;
    const body = [];
    while (i && lines[i]?.startsWith("#|")) body.push(lines[i++].slice(2));
    const text = body.join("\n");
    if (!text || text.includes("\u001d")) throw new Error(`Invalid preview string ${name}`);
    return text;
  };
  // A closing tag identifies the file and rejects incomplete responses and HTML fallbacks.
  return [block("viz_css"), block("viz_bridge"), block("viz_components"), block("viz_icons"), "viz"].join("\u001d");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Bind the host to the exact script it can run, even across a deployment.
  const host = readFileSync(new URL("../web/stillfail_web.mjs", import.meta.url), "utf8");
  const marker = '/* web-preview.mjs */ ""';
  if (!host.includes(marker)) throw new Error("Missing preview hash in stillfail_web.mjs");
  const text = previewViz();
  const hash = createHash("sha256").update(text).digest("hex");
  writeFileSync(join(process.argv[2], "preview-viz.txt"), text);
  writeFileSync(process.argv[3], host.replace(marker, JSON.stringify(hash)));
}
