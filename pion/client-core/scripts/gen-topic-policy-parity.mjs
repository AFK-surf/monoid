// Writes pion/client-core/packages/protocol/src/topic_policy_parity_test.pion: the TypeScript core's answers
// (`topic-policy.ts` `evaluateTopicPolicy`, `isKnownTopic`; `auth-gen.ts` `topicScopeOf`) for every topic and the params
// they read, kept in the test so `pionc test` checks `topic_policy.pion` against them. Run after either changes
// (`node pion/client-core/scripts/gen-topic-policy-parity.mjs`; `--check` says whether the test is current).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const check = process.argv.includes("--check");
const { evaluateTopicPolicy, isKnownTopic, TOPIC_NAMES } = await import(path.join(root, "client/core-ts/src/topic-policy.ts"));
const { topicScopeOf } = await import(path.join(root, "client/core-ts/src/auth-gen.ts"));
const variants = [
  {}, { workspace: "w1" }, { scope: "w2" }, { station: "w3/st" }, { station: "st" }, { station: "/st" }, { station: "" },
  { workspace: "", scope: "s" }, { workspace: "w", scope: "s", station: "x/y" }, { account: "acc" }, { account: 7 },
  { workspace: "w", vault: "v" }, { workspace: 5, vault: true }, { q: "x" }, { q: null }, { q: "" }, { query: "x" },
  { query: "" }, { query: 5 }, { scope: "w", q: "x", limit: 40 },
];
const byParam = [
  ["stationMove", [{ to: "" }, { to: "s2" }, { to: 3 }, { to: "", q: "x" }, { to: "", query: "" }]],
  ["stationPart", ["machineLogins", "logins", "archiving", "automaticDecisions", "profiles", "updates", "copies", "other"].map((part) => ({ part }))],
  ["stationPart", [{ part: "profiles", q: 1 }, { part: "machineLogins", q: "x" }, { part: 3 }]],
];
const cases = [];
for (const name of [...TOPIC_NAMES, "noSuchTopic"]) for (const p of variants) cases.push([name, p]);
for (const [name, ps] of byParam) for (const p of ps) cases.push([name, p]);
const scopeWords = (s) => [s.kind, s.account ?? s.workspace ?? "", s.vault ?? ""].join("|");
const out = cases.map(([name, params]) => {
  const topic = { topic: name, ...params };
  const e = evaluateTopicPolicy(name, topic);
  return [
    { name, params },
    { known: isKnownTopic(name), r: e.retention, s: e.sensitive, l: e.lasting, k: e.keep, kb: e.keepBeforeViews, sk: e.showKept, scope: scopeWords(topicScopeOf(topic)) },
  ];
});
const lit = (s) => '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n") + '"';
const pion = `// The TypeScript core's answers to the same topics (\`client/core-ts/src/topic-policy.ts\` \`evaluateTopicPolicy\`,
// \`isKnownTopic\`; \`client/core-ts/src/auth-gen.ts\` \`topicScopeOf\`), as it gave them: every topic of \`protocol.ts\`
// \`TOPICS\` and one it does not name, each with the params they read. Written by
// \`node pion/client-core/scripts/gen-topic-policy-parity.mjs\`; never edit it.

import "base_codec"

fn tpp_must(ok : Bool, what : String) -> Unit {
  if !ok {
    panic(what)
  }
}

fn tpp_parse(s : String) -> base_codec::Json {
  match base_codec::json_parse(s) {
    base_codec::JsonParseResult::Ok(j) => j
    base_codec::JsonParseResult::Err(e) => panic("bad JSON: " + e)
  }
}

fn tpp_scope_words(s : TopicScope) -> String {
  match s {
    TopicScope::Device => "device||"
    TopicScope::Global => "global||"
    TopicScope::Account(a) => "account|" + a + "|"
    TopicScope::Workspace(w) => "workspace|" + w + "|"
    TopicScope::VaultWorkspace(w) => "vaultWorkspace|" + w + "|"
    TopicScope::Vault(w, v) => "vault|" + w + "|" + v
  }
}

let TOPIC_POLICY_PARITY : Array[(String, String)] = [
${out.map(([i, o]) => `  (${lit(JSON.stringify(i))}, ${lit(JSON.stringify(o))}),`).join("\n")}
]

test "evaluate_topic_policy and topic_scope_of say what topic-policy.ts and auth-gen.ts say, on every topic" {
  for v in TOPIC_POLICY_PARITY {
    let i = tpp_parse(v.0)
    let want = tpp_parse(v.1)
    let name = match base_codec::json_get(i, "name") {
      Some(base_codec::Json::Str(n)) => n
      _ => panic("no name: " + v.0)
    }
    let params = match base_codec::json_get(i, "params") {
      Some(base_codec::Json::Obj(fs)) => fs
      _ => []
    }
    let t = Topic::{ name: name, params: params }
    let p = evaluate_topic_policy(t)
    let got = base_codec::json_obj([
      ("known", base_codec::json_bool(is_known_topic(name))),
      ("r", base_codec::json_str(p.retention)),
      ("s", base_codec::json_bool(p.sensitive)),
      ("l", base_codec::json_bool(p.lasting)),
      ("k", base_codec::json_int(p.keep)),
      ("kb", base_codec::json_int(p.keep_before_views)),
      ("sk", base_codec::json_bool(p.show_kept)),
      ("scope", base_codec::json_str(tpp_scope_words(topic_scope_of(t)))),
    ])
    tpp_must(json_equal(got, want), v.0 + ": " + base_codec::json_stringify(got) + " where topic-policy.ts says " + v.1)
    // (\`is_sensitive_topic\`, which the router and the sync read, says the same as the policy)
    if is_known_topic(name) {
      tpp_must(is_sensitive_topic(t) == p.sensitive, v.0 + ": is_sensitive_topic says otherwise")
    }
  }
}
`;
const file = path.join(root, "pion/client-core/packages/protocol/src/topic_policy_parity_test.pion");
if (check) {
  const have = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (have !== pion) {
    console.error(`${path.relative(root, file)} is not what topic-policy.ts and auth-gen.ts say: run node pion/client-core/scripts/gen-topic-policy-parity.mjs`);
    process.exit(1);
  }
} else fs.writeFileSync(file, pion);
