// Writes pion/client-core/packages/sync/src/plugins_parity_data_test.pion: what the TypeScript core makes of a
// workspace's plugins (`client/core-ts/src/plugin-registry.ts`, `plugins-view.ts`) for the same inputs: the registry's
// one text, its body's hash and head payload, each change a call makes, a head it signed, the pages and plugin pages a
// station's answer makes, and where words are cut. `plugins_parity_test.pion` holds `pion/plugin_registry`'s own answers
// (`parse_registry`, `canonical_json`, `body_sha256`, `registry_head_payload`, `verify_registry`) and the Pion core's
// (`plugins_view.pion`, `plugins_edit`) to them byte for byte. Run after either changes
// (`node pion/client-core/scripts/gen-plugins-parity.mjs`, with `client/core-ts`'s `node_modules`; `--check` says
// whether the data is current).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const check = process.argv.includes("--check");
const core = (f) => path.join(root, "client/core-ts", f);
const reg = await import(core("src/plugin-registry.ts"));
const view = await import(core("src/plugins-view.ts"));
const fx = await import(core("test/plugins-fixture.ts"));
const { ed25519 } = await import(core("node_modules/@noble/curves/ed25519.js"));

const hex = (b) => Buffer.from(b).toString("hex");

// ── Pion literals ──
const lit = (s) => {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (c < 32 || c === 127) out += `\\u{${c.toString(16)}}`;
    else out += ch;
  }
  return `${out}"`;
};
const fns = [];
const table = (name, rows) => {
  const body = rows.map((r) => `    (${r.map(lit).join(", ")}),`).join("\n");
  fns.push(`fn ${name}() -> Array[(${rows[0].map(() => "String").join(", ")})] {\n  [\n${body}\n  ]\n}\n`);
};

// ── registries ──
const SEED = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 255);
const KEY = `ed25519:${hex(ed25519.getPublicKey(SEED))}`;
const odd = 'x"\\\n\r\t\u0001\u001f\u007f é 中文 𠮷';
const registries = [
  ["empty", fx.registryOf([], 0)],
  ["two", fx.registryOf([fx.entryOf(1), fx.entryOf(2, { enabled: false, signed: true })], 7)],
  ["odd", fx.registryOf([fx.entryOf(3, { manifest: odd, grants: [["net.http", [odd]]] }), fx.entryOf(4, { id: "dev.example-b.z9" }), fx.entryOf(5, { id: "dev.example.a" })], 12)],
  ["headed", { ...fx.registryOf([fx.entryOf(6)], 3), head_sig: { key_id: `ed25519:${"c".repeat(64)}`, signer_sub: "sub-other", sig_hex: "d".repeat(128) } }],
];
{
  const rows = [];
  for (const [name, r] of registries) rows.push([name, reg.canonicalJson(r), reg.bodySha256(r), hex(reg.registryHeadPayload(r))]);
  table("plp_registries", rows);
}
{
  // (each change a call makes: its text, or the code it is refused with)
  const rows = [];
  const of = (r, kind, id, enabled) => {
    const out = kind === "setEnabled" ? reg.withEnabled(r, id, enabled) : kind === "uninstall" ? reg.without(r, id) : reg.unsigned(r);
    return out === null ? (r.entries.some((e) => e.id === id) ? "err plugin_stale" : "err plugin_not_found") : reg.canonicalJson(out);
  };
  for (const [name, r] of registries) {
    const id = r.entries[0]?.id ?? "dev.example.none";
    rows.push([name, "setEnabled", id, "false", of(r, "setEnabled", id, false)]);
    rows.push([name, "setEnabled", id, "true", of(r, "setEnabled", id, true)]);
    rows.push([name, "uninstall", id, "false", of(r, "uninstall", id, false)]);
    rows.push([name, "resignHead", "", "false", of(r, "resignHead", "", false)]);
    rows.push([name, "uninstall", "dev.example.gone", "false", of(r, "uninstall", "dev.example.gone", false)]);
  }
  const last = { ...fx.registryOf([fx.entryOf(1)], reg.MAX_EPOCH) };
  rows.push(["last", "setEnabled", "dev.example.p001", "false", of(last, "setEnabled", "dev.example.p001", false)]);
  table("plp_edits", rows.map(([n, k, id, en, out]) => [n === "last" ? reg.canonicalJson(last) : reg.canonicalJson(registries.find((x) => x[0] === n)[1]), k, id, en, out]));
}
{
  // (heads this core signed as an owner's device would, which `verify_registry` must take for that owner alone)
  const rows = [];
  for (const [, r] of registries) {
    const made = reg.withEnabled(r, r.entries[0]?.id ?? "", false) ?? reg.unsigned(r);
    const signed = reg.signedHead(made, KEY, fx.SUB, hex(ed25519.sign(reg.registryHeadPayload(made), SEED)));
    rows.push([reg.canonicalJson(signed), KEY, fx.SUB]);
  }
  table("plp_signed", rows);
}
{
  // (heads: whose each is, as `headSignedBy` says and `verify_registry` must say of the owner named)
  const rows = [];
  const base = fx.registryOf([fx.entryOf(1), fx.entryOf(2)], 5);
  const sign = (r, sub = fx.SUB, seed = SEED) => reg.signedHead(r, KEY, sub, hex(ed25519.sign(reg.registryHeadPayload(r), seed)));
  const cases = [
    base,
    sign(base),
    sign(base, "sub-someone"),
    { ...sign(fx.registryOf([fx.entryOf(1), fx.entryOf(2)], 4)), epoch: 5 },
    sign(base, fx.SUB, Uint8Array.from({ length: 32 }, (_, i) => i)),
  ];
  for (const r of cases) rows.push([reg.canonicalJson(r), KEY, fx.SUB, reg.headSignedBy(r, [{ key_id: KEY, sub: fx.SUB }]) ? "ok" : "err"]);
  table("plp_heads", rows);
}
{
  // (texts no station serves: this core reads none of them)
  const two = reg.canonicalJson(registries[1][1]);
  const entry = (e) => reg.canonicalJson({ ...registries[1][1], entries: [{ ...registries[1][1].entries[0], ...e }] });
  const rows = [
    [JSON.stringify(JSON.parse(two), null, 1)],
    [two.replace('"head_sig":null', '"head_sig":null,"x":1')],
    [two.replace('"schema":1', '"schema":2')],
    [JSON.stringify({ ...JSON.parse(two), entries: JSON.parse(two).entries.reverse() })],
    [entry({ id: "x".repeat(70) })],
    [entry({ id: "Dev.example.a" })],
    [entry({ id: "dev.example-" })],
    [entry({ version: "1.2" })],
    [entry({ version: "01.2.3" })],
    [entry({ installed_by: "" })],
    [entry({ installed_by: "a\u0001" })],
    [entry({ installed_by: "a".repeat(257) })],
    [entry({ approval_sig: { key_id: `ed25519:${"a".repeat(64)}`, signer_sub: "", sig_hex: "b".repeat(128) } })],
  ];
  for (const [t] of rows) if (reg.parseRegistry(t) !== null) throw new Error("a text TS reads");
  table("plp_refused", rows);
}

// ── the topics ──
{
  const rows = [];
  const viewers = [
    { locked: false, canWrite: true, canSign: false },
    { locked: true, canWrite: false, canSign: false },
    { locked: true, canWrite: true, canSign: true },
  ];
  const many = fx.registryOf(Array.from({ length: 70 }, (_, i) => fx.entryOf(i, { enabled: i % 4 !== 0, tier: i % 2 ? "Tier1PureWorkspace" : "Tier2Networked" })), 9);
  const wordy = fx.registryOf([
    fx.entryOf(1, { manifest: fx.manifestOf("a", { name: "名".repeat(21), summary: "s".repeat(280) }) }),
    fx.entryOf(2, { manifest: fx.manifestOf("b", { name: "n".repeat(65), summary: "s".repeat(281) }) }),
    fx.entryOf(3, { manifest: fx.manifestOf("c", { name: "tab\there" }) }),
    fx.entryOf(4, { manifest: "not json" }),
    fx.entryOf(5, { grants: Array.from({ length: 36 }, (_, i) => [i % 3 ? "net.http" : i % 5 ? "ui.view" : "mystery", i < 4 ? Array.from({ length: 20 }, (_, j) => (j === 0 ? "message_card" : `https://h${i}-${j}.example.com/${(j % 4 ? "p" : '"é').repeat(j * 8)}`)) : [`https://h${i}.example.com/`]]) }),
    fx.entryOf(6, { grants: [["secret.raw", ["k", "Label"]], ["kv", ["station", "65536"]], ["tool", ["linear"]], ["k".repeat(70), []]] }),
  ], 4);
  const answers = [
    ["many", fx.answerOf(many, { states: { "dev.example.p003": ["quarantined", "trapped"], "dev.example.p004": ["weird", "?"] }, quarantined: { "dev.example.p003": ["trapped 3 times", 3, 1790000000123] } })],
    ["wordy", fx.answerOf(wordy, { headOk: false, states: { "dev.example.p001": ["needs_reapproval", `the registry ${odd} `.repeat(40)] }, quarantined: { "dev.example.p002": [odd.repeat(30), 2, 5] } })],
  ];
  table("plp_answers", answers.map(([name, a]) => [name, JSON.stringify(a)]));
  for (const [name, a] of answers) {
    const read = view.readOf(a, fx.WS);
    const r = JSON.parse(a.registry);
    for (const [vi, v] of viewers.entries()) {
      for (const page of [0, 1, 2, 7, 4294967295]) rows.push([name, String(vi), "page", String(page), JSON.stringify(view.pluginsValue("st1", read, v, page))]);
      for (const e of [...r.entries.slice(0, 7).map((x) => x.id), "dev.example.none"]) rows.push([name, String(vi), "id", e, JSON.stringify(view.pluginValue("st1", read, v, e))]);
      if (name === "wordy") break;
    }
  }
  table("plp_views", rows);
  // (answers that are none: another workspace's, a registry that is not its text, no registry)
  const none = [fx.answerOf(fx.registryOf([fx.entryOf(1)], 1, "other")), { ...fx.answerOf(fx.registryOf([fx.entryOf(1)])), registry: " " }, { ok: true }];
  for (const a of none) if (view.readOf(a, fx.WS) !== null) throw new Error("an answer TS reads");
  table("plp_unread", none.map((a) => [JSON.stringify(a)]));
}
{
  const rows = [];
  for (const s of ["", "abc", 'a"b\\c', "a\u0001b", "名字é", "a𠮷b", odd]) for (const most of [0, 1, 2, 3, 5, 6, 7, 64]) rows.push([s, String(most), view.cut(s, most)]);
  table("plp_cuts", rows);
}
{
  // (the examples' manifests: each grant's tier as `plugin_proto` says it, which `tierOfGrant` must say too)
  const rows = [];
  for (const ex of fs.readdirSync(path.join(root, "pion/plugin_sdk/examples")).sort()) {
    const f = path.join(root, "pion/plugin_sdk/examples", ex, "manifest.json");
    if (fs.existsSync(f)) rows.push([ex, fs.readFileSync(f, "utf8")]);
  }
  table("plp_manifests", rows);
}

const out = `// Generated by \`node pion/client-core/scripts/gen-plugins-parity.mjs\` from \`client/core-ts/src/plugin-registry.ts\` and
// \`client/core-ts/src/plugins-view.ts\`; never edit.

${fns.join("\n")}`;
const file = path.join(root, "pion/client-core/packages/sync/src/plugins_parity_data_test.pion");
if (check) {
  const now = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (now !== out) {
    console.error(`${path.relative(root, file)} is stale: run node pion/client-core/scripts/gen-plugins-parity.mjs`);
    process.exit(1);
  }
} else {
  fs.writeFileSync(file, out);
}
