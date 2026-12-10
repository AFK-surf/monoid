// Writes pion/client-core/packages/sync/src/boot_pack_parity_test.pion: the TypeScript core's answers
// (client/core-ts/src/core/boot.ts `bootSelect`, `bootDecode`, `bootEncode`, `bootRank`) for packs and what pages hold,
// kept in the test so `pionc test` holds `boot_pack.pion` to them: which entries are kept and in what order, the bounds
// (an entry's bytes, all of them together), and what a start refuses. Run after either changes
// (`node pion/client-core/scripts/gen-boot-pack-parity.mjs`; `--check` says whether the test is current).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const check = process.argv.includes("--check");
const { bootSelect, bootDecode, bootEncode, bootRank, bootShapes } = await import(path.join(root, "client/core-ts/src/core/boot.ts"));
const { parseTopic } = await import(path.join(root, "client/core-ts/src/protocol.ts"));

// What a page holds: its topic as asked, its value, and `pad` letters `x` put on it last (`text`), so an entry over the
// bounds is said in a few bytes here.
const made = (h) => (h.pad === undefined ? h.value : { ...h.value, text: "x".repeat(h.pad) });
const row = (id, t) => ({ id, title: t, unread: false });
const selects = [
  // rank order, then as given; a sensitive or unknown topic as given is ranked last; unicode counted in UTF-8
  [
    { raw: { topic: "stations", scope: "w" }, value: [{ id: "s1", name: "站一" }] },
    { raw: { topic: "chats", scope: "w", mine: false, watching: true }, value: [row("a", "看着 🍀")] },
    { raw: { topic: "chats", scope: "w", mine: false }, value: [row("b", "B"), row("c", "C")] },
    { raw: { topic: "prefs" }, value: { workspace: "w", lang: "zh" } },
    { raw: { topic: "workspaces" }, value: { memberships: [{ id: "w", name: "工作区" }] } },
    { raw: { topic: "changelog" }, value: { items: [] } },
  ],
  // an entry over BOOT_ENTRY_MOST left out, those after it kept
  [
    { raw: { topic: "chats", scope: "w", mine: false }, value: { rows: [] }, pad: 32768 },
    { raw: { topic: "prefs" }, value: { workspace: "w" } },
    { raw: { topic: "longJobs", scope: "w" }, value: { jobs: [] } },
  ],
  // all of them over BOOT_MOST: the first that would pass it left out, a smaller one after it kept
  [
    { raw: { topic: "workspaces" }, value: { a: 1 }, pad: 30000 },
    { raw: { topic: "chats", scope: "w", mine: false }, value: { b: 1 }, pad: 30000 },
    { raw: { topic: "chats", scope: "w", mine: true }, value: { c: 1 }, pad: 30000 },
    { raw: { topic: "stations", scope: "w" }, value: { d: 1 }, pad: 30000 },
    { raw: { topic: "workspace", workspace: "w" }, value: { e: 1 }, pad: 30000 },
    { raw: { topic: "stationUpdates", scope: "w" }, value: { f: 1 }, pad: 30000 },
    { raw: { topic: "hub", scope: "w" }, value: { g: 1 } },
  ],
  // sanitized as kept values are
  [{ raw: { topic: "profiles", scope: "w" }, value: { items: [{ id: 1, login: "a@x" }], manages: true, rev: 2 } }],
];
const selectOut = selects.map((held) => {
  const got = bootSelect(held.map((h) => ({ raw: h.raw, topic: parseTopic(h.raw), ok: made(h) })));
  return [held, got.map((e) => JSON.stringify(e)), held.map((h) => bootRank(h.raw))];
});

const enc = (o) => JSON.stringify(o);
const good = { f: 1, shapes: "0123abcd0123abcd", at: 1796892708559, subs: ["s2", "s1"], workspace: "w", owner: "s1", entries: [
  { topic: { topic: "prefs" }, value: { workspace: "w" } },
  { topic: { topic: "chats", scope: "w", mine: false }, value: [row("a", "A")] },
  { topic: { topic: "lock", workspace: "w" }, value: { locked: true } },
  { topic: { topic: "chats", scope: "w", mine: false, q: "x" }, value: [] },
] };
const NOW = good.at + 60000;
const decodes = [
  [null, "0123abcd0123abcd", ["s1", "s2"]],
  ["{not json", "0123abcd0123abcd", ["s1", "s2"]],
  [enc([1]), "0123abcd0123abcd", ["s1", "s2"]],
  [enc({ ...good, f: 2 }), "0123abcd0123abcd", ["s1", "s2"]],
  [enc({ ...good, f: undefined }), "0123abcd0123abcd", ["s1", "s2"]],
  [enc({ ...good, owner: 3 }), "0123abcd0123abcd", ["s1", "s2"]],
  [enc({ ...good, entries: "x" }), "0123abcd0123abcd", ["s1", "s2"]],
  [enc(good), "fedc0123fedc0123", ["s1", "s2"]],
  [enc(good), "0123abcd0123abcd", ["s1"]],
  [enc(good), "0123abcd0123abcd", ["s1", "s3"]],
  [enc({ ...good, owner: "s9" }), "0123abcd0123abcd", ["s1", "s2"]],
  [enc({ ...good, subs: ["s1", 2] }), "0123abcd0123abcd", ["s1", "s2"]],
  [enc({ ...good, entries: [{ topic: "chats", value: 1 }] }), "0123abcd0123abcd", ["s1", "s2"]],
  [enc({ ...good, entries: [{ topic: { topic: "prefs" } }] }), "0123abcd0123abcd", ["s1", "s2"]],
  [enc(good), "0123abcd0123abcd", ["s2", "s1"]],
  [enc({ ...good, at: "later" }), "0123abcd0123abcd", ["s1", "s2"]],
];
const decodeOut = [...decodes.map((d) => [...d, NOW]), [enc(good), "0123abcd0123abcd", ["s1", "s2"], good.at + 7 * 24 * 3600 * 1000 + 1], [enc(good), "0123abcd0123abcd", ["s1", "s2"], good.at - 7 * 24 * 3600 * 1000 - 1]].map(([text, shapes, subs, now]) => {
  const r = bootDecode(text === null ? null : new TextEncoder().encode(text), shapes, subs, now);
  return [{ text, shapes, subs, now }, "pack" in r ? { pack: bootEncode(r.pack) } : { refused: r.refused }];
});

const lit = (s) => '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n") + '"';
const pion = `// The TypeScript core's answers (\`client/core-ts/src/core/boot.ts\` \`bootSelect\`, \`bootRank\`, \`bootDecode\`,
// \`bootEncode\`) on the same packs and the same things held. Written by
// \`node pion/client-core/scripts/gen-boot-pack-parity.mjs\`; never edit it.

import "base_codec"
import "protocol"

fn bpp_parse(s : String) -> base_codec::Json {
  match base_codec::json_parse(s) {
    base_codec::JsonParseResult::Ok(j) => j
    base_codec::JsonParseResult::Err(e) => panic("bad JSON: " + e)
  }
}

fn bpp_str(j : base_codec::Json, key : String) -> String {
  match base_codec::json_get(j, key) {
    Some(base_codec::Json::Str(s)) => s
    _ => panic("no " + key)
  }
}

/// A page's value as the generator made it: \`pad\` letters \`x\` put on it last as \`text\`.
fn bpp_made(h : base_codec::Json) -> base_codec::Json {
  let value = match base_codec::json_get(h, "value") {
    Some(v) => v
    None => panic("no value")
  }
  match (base_codec::json_get(h, "pad"), value) {
    (Some(base_codec::Json::Num(n, _)), base_codec::Json::Obj(fs)) => {
      let sb = StringBuilder::new()
      for _ in 0..<n.to_int() {
        sb.write_string("x")
      }
      let out : Array[(String, base_codec::Json)] = []
      for f in fs {
        out.push(f)
      }
      out.push(("text", base_codec::json_str(sb.to_string())))
      base_codec::json_obj(out)
    }
    _ => value
  }
}

let BOOT_SELECT_PARITY : Array[(String, Array[String], Array[Int])] = [
${selectOut.map(([held, got, ranks]) => `  (${lit(JSON.stringify(held))}, [${got.map(lit).join(", ")}], [${ranks.join(", ")}]),`).join("\n")}
]

let BOOT_DECODE_PARITY : Array[(String, String)] = [
${decodeOut.map(([i, o]) => `  (${lit(JSON.stringify(i))}, ${lit(JSON.stringify(o))}),`).join("\n")}
]

test "boot_select keeps what bootSelect keeps, in its order, within its bounds; boot_rank ranks as bootRank" {
  for v in BOOT_SELECT_PARITY {
    let held : Array[BootHeld] = []
    let ranks : Array[Int] = []
    match bpp_parse(v.0) {
      base_codec::Json::Arr(hs) => {
        for h in hs {
        let raw = match base_codec::json_get(h, "raw") {
          Some(r) => r
          None => panic("no raw")
        }
        let topic = match protocol::parse_topic(raw) {
          Some(t) => t
          None => panic("no topic: " + base_codec::json_stringify(raw))
        }
        held.push(BootHeld::{ raw, topic, ok: bpp_made(h) })
        ranks.push(boot_rank(raw))
        }
      }
      _ => panic("no held")
    }
    let got = boot_select(held)
    if got.length() != v.1.length() {
      panic(v.0.slice(0, 200) + ": " + got.length().to_string() + " entries where boot.ts keeps " + v.1.length().to_string())
    }
    for i in 0..<got.length() {
      let g = base_codec::json_stringify(base_codec::json_obj([("topic", got[i].topic), ("value", got[i].value)]))
      if g != v.1[i] {
        panic("entry " + i.to_string() + ": " + g.slice(0, 200) + " where boot.ts keeps " + v.1[i].slice(0, 200))
      }
    }
    for i in 0..<ranks.length() {
      if ranks[i] != v.2[i] {
        panic("rank " + i.to_string() + " of " + v.0.slice(0, 200))
      }
    }
  }
}

test "boot_decode refuses what bootDecode refuses, and keeps what it keeps" {
  for v in BOOT_DECODE_PARITY {
    let i = bpp_parse(v.0)
    let want = bpp_parse(v.1)
    let kept = match base_codec::json_get(i, "text") {
      Some(base_codec::Json::Str(t)) =>
      match base_codec::json_parse(t) {
        base_codec::JsonParseResult::Ok(j) => Some(j)
        base_codec::JsonParseResult::Err(_) => Some(base_codec::json_null())
      }
      _ => None
    }
    let subs : Array[String] = []
    match base_codec::json_get(i, "subs") {
      Some(base_codec::Json::Arr(ss)) => {
        for s in ss {
          match s {
            base_codec::Json::Str(x) => subs.push(x)
            _ => ()
          }
        }
      }
      _ => ()
    }
    let now_ms = match base_codec::json_get(i, "now") {
      Some(base_codec::Json::Num(n, _)) => n.to_int64()
      _ => panic("no now")
    }
    let got = match boot_decode(kept, bpp_str(i, "shapes"), subs, now_ms) {
      BootRead::Pack(p) => base_codec::json_obj([("pack", base_codec::json_str(boot_encode(p)))])
      BootRead::Refused(why) => base_codec::json_obj([("refused", base_codec::json_str(why))])
    }
    if base_codec::json_stringify(got) != base_codec::json_stringify(want) {
      panic(v.0 + ": " + base_codec::json_stringify(got) + " where boot.ts says " + v.1)
    }
  }
}
`;
// The digest of the topics' params and the values' shapes a pack is written under (`boot.ts` `bootShapes`): the Pion
// core's is this, made from the same schema.
const shapesPion = `// \`client/core-ts/src/core/boot.ts\` \`bootShapes\`: the digest of the topics' params and the values' shapes a boot
// pack is written under. Written by \`node pion/client-core/scripts/gen-boot-pack-parity.mjs\`; never edit it.

/// \`boot.ts\` \`bootShapes()\`.
pub let BOOT_SHAPES : String = ${lit(bootShapes())}
`;
let stale = false;
for (const [rel, text] of [["pion/client-core/packages/sync/src/boot_pack_parity_test.pion", pion], ["pion/client-core/packages/sync/src/boot_shapes_gen.pion", shapesPion]]) {
  const file = path.join(root, rel);
  if (check) {
    const have = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    if (have !== text) {
      console.error(`${rel} is not what boot.ts says: run node pion/client-core/scripts/gen-boot-pack-parity.mjs`);
      stale = true;
    }
  } else fs.writeFileSync(file, text);
}
if (stale) process.exit(1);
