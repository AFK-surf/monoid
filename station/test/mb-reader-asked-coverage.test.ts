// What a station's `#jobs`, `#live` and `#remote` programs ask of their host, and are asked by it:
// 1. Statically scans production Pion sources in `pion/station/packages/{reader_sessions,sessions_*}/src/*.pion`
//    for every outbound RPC/tell/envelope and inbound post/call op, resolving local-variable string-literal
//    branches and failing closed on any unresolved non-literal op argument.
// 2. Asserts 100% bidirectional set equality against the frozen machine-readable whitelist
//    `station/test/sessions-host-ops.json` (any missing or unregistered op fails immediately).
// 3. Runs negative self-tests proving the scanner rejects unregistered ops, unresolved non-literal ops and
//    stale whitelist entries.
// It reads sources alone, with nothing installed: scripts/check.sh runs it on a pull request with the static guards.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const station = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = resolve(station, "..");
const pionStationPkgs = join(repoRoot, "pion", "station", "packages");
const opsJsonPath = join(station, "test", "sessions-host-ops.json");

type Sources = Record<string, string>;

type OpsManifest = {
  schemaVersion: number;
  protocol: string;
  sourcePackages: string[];
  outbound: {
    envelopes: string[];
    jobs: { node: string[]; store: string[]; tell: string[] };
    live: { node: string[]; tell: string[] };
    remote: { node: string[]; store: string[]; tell: string[] };
  };
  inbound: {
    posts: string[];
    calls: { jobs: string[]; live: string[]; remote: string[] };
  };
};

const read = (p: string) => readFileSync(p, "utf8");

function sortedUnique(items: Iterable<string>): string[] {
  return [...new Set(items)].sort();
}

function diffSets(label: string, actual: Iterable<string>, expected: Iterable<string>): string[] {
  const a = new Set(actual);
  const e = new Set(expected);
  const errors: string[] = [];
  for (const item of sortedUnique(a)) {
    if (!e.has(item)) errors.push(`${label}: unregistered op in source "${item}" (add to station/test/sessions-host-ops.json)`);
  }
  for (const item of sortedUnique(e)) {
    if (!a.has(item)) errors.push(`${label}: stale op in station/test/sessions-host-ops.json "${item}" (no longer emitted/handled in Pion source)`);
  }
  return errors;
}

function loadManifest(): OpsManifest {
  assert.ok(existsSync(opsJsonPath), `missing whitelist JSON: ${opsJsonPath}`);
  return JSON.parse(read(opsJsonPath)) as OpsManifest;
}

function loadPionSources(pkgs: readonly string[]): Sources {
  const out: Sources = {};
  for (const pkg of pkgs) {
    const srcDir = join(pionStationPkgs, pkg, "src");
    assert.ok(existsSync(srcDir), `missing Pion package src dir: ${srcDir}`);
    const files = readdirSync(srcDir)
      .filter((n) => n.endsWith(".pion") && !n.endsWith("_test.pion"))
      .sort();
    assert.ok(files.length > 0, `Pion package ${pkg} has no production src/*.pion`);
    for (const f of files) {
      out[`${pkg}/${f}`] = read(join(srcDir, f));
    }
  }
  return out;
}

/// Strip single-line `//` comments while preserving line count and string literals.
function stripLineComments(text: string): string {
  let out = "";
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inStr) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      if (i < text.length) out += "\n";
      continue;
    }
    out += ch;
  }
  return out;
}

/// Parse top-level comma-separated arguments starting at `openParenIdx` (`(`).
function parseCallArgs(text: string, openParenIdx: number): string[] {
  const args: string[] = [];
  let depth = 0;
  let inStr = false;
  let escaped = false;
  let start = openParenIdx + 1;
  for (let i = openParenIdx; i < text.length; i++) {
    const ch = text[i]!;
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) {
        const tail = text.slice(start, i).trim();
        if (tail.length > 0) args.push(tail);
        return args;
      }
    } else if (ch === "," && depth === 1) {
      args.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  return args;
}

/// Find every call `<fnName>(...)` in `cleanText`, skipping function declarations (`fn ...`).
function findCalls(cleanText: string, fnName: string): Array<{ index: number; line: number; args: string[] }> {
  const out: Array<{ index: number; line: number; args: string[] }> = [];
  const re = new RegExp(`(?<![A-Za-z0-9_:])${fnName}\\s*\\(`, "g");
  for (const m of cleanText.matchAll(re)) {
    const idx = m.index!;
    const lineStart = cleanText.lastIndexOf("\n", idx) + 1;
    const prefix = cleanText.slice(lineStart, idx);
    if (/\bfn\s+(?:[A-Za-z0-9_]+::)?$/.test(prefix)) continue;
    const openParen = idx + m[0].length - 1;
    const line = cleanText.slice(0, idx).split("\n").length;
    out.push({ index: idx, line, args: parseCallArgs(cleanText, openParen) });
  }
  return out;
}

/// Resolve an op argument expression to one or more string literals:
/// - direct string literal `"foo"` -> `["foo"]`
/// - local identifier `words_key` -> parses the nearest preceding `let <ident> = if ... { "A" } else { "B" }`
///   and verifies every branch yields a string literal.
/// Returns `null` if the expression cannot be statically resolved (caller fails closed).
function resolveStringOpExpr(cleanText: string, callIndex: number, expr: string): string[] | null {
  const trimmed = expr.trim();
  const lit = /^"([^"\\]+)"$/.exec(trimmed);
  if (lit) return [lit[1]!];

  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) return null;

  // Search backward for `let <trimmed> = ...` before this call site.
  const before = cleanText.slice(0, callIndex);
  const letRe = new RegExp(`\\blet\\s+${trimmed}\\s*=\\s*`, "g");
  let lastMatch: RegExpExecArray | null = null;
  for (const m of before.matchAll(letRe)) lastMatch = m;
  if (!lastMatch) return null;

  const rhsStart = lastMatch.index! + lastMatch[0].length;
  const rhsText = before.slice(rhsStart);
  const direct = /^"([^"\\]+)"/.exec(rhsText.trimStart());
  if (direct) return [direct[1]!];

  // Parse `if ... { "A" } else if ... { "B" } else { "C" }` block sequence.
  if (!rhsText.trimStart().startsWith("if ")) return null;
  let pos = rhsText.indexOf("if ");
  const values: string[] = [];
  let sawElse = false;
  while (pos < rhsText.length) {
    const openBrace = rhsText.indexOf("{", pos);
    if (openBrace < 0) return null;
    let depth = 0;
    let closeBrace = -1;
    for (let i = openBrace; i < rhsText.length; i++) {
      if (rhsText[i] === "{") depth++;
      else if (rhsText[i] === "}") {
        depth--;
        if (depth === 0) {
          closeBrace = i;
          break;
        }
      }
    }
    if (closeBrace < 0) return null;
    const body = rhsText.slice(openBrace + 1, closeBrace).trim();
    const branchLit = /^"([^"\\]+)"$/.exec(body);
    if (!branchLit) return null;
    values.push(branchLit[1]!);

    const rest = rhsText.slice(closeBrace + 1);
    const nextElseIf = /^\s*else\s+if\b/.exec(rest);
    if (nextElseIf) {
      pos = closeBrace + 1 + nextElseIf[0].length;
      continue;
    }
    const nextElse = /^\s*else\b/.exec(rest);
    if (nextElse) {
      sawElse = true;
      pos = closeBrace + 1 + nextElse[0].length;
      continue;
    }
    break;
  }
  return sawElse && values.length > 0 ? values : null;
}

/// The one call of `rpc_k` each program makes for all of its asks, with the name it was given.
const FORWARDING_RPCS = new Set([
  'sessions_jobs_live/jobs.pion:"store." + f',
  'sessions_jobs_live/jobs.pion:"node." + f',
  "sessions_jobs_live/live.pion:f",
  'sessions_remote/dirsync_port.pion:"node." + f',
  'sessions_remote/remote.pion:"node." + f',
  'sessions_remote/remote.pion:"store." + f',
]);

/// What is said by a name for it: `HubGen::say_node` for its counters', and a failure's answer.
const FORWARDING_SAYS = new Set([
  "sessions_core/hub_gen.pion:fields",
  "reader_sessions/reader_sessions.pion:returned_error(id, e)",
]);

/// What a message of the host's holds beside the word that says what it is.
const POST_FIELDS = new Set(["now", "actor", "method", "args"]);

function extractMethodChecks(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b(?:else\s+)?if\s+method\s*==\s*"([^"]+)"/g)) {
    out.add(m[1]!);
  }
  return out;
}

function scanPionOps(pion: Sources) {
  const unresolved: string[] = [];
  const cleanByFile: Sources = {};
  for (const [name, text] of Object.entries(pion)) {
    cleanByFile[name] = stripLineComments(text);
  }

  const envelopes = new Set<string>();
  const jobsNode = new Set<string>();
  const jobsStore = new Set<string>();
  const jobsTell = new Set<string>();
  const liveNode = new Set<string>();
  const liveTell = new Set<string>();
  const remoteNode = new Set<string>();
  const remoteStore = new Set<string>();
  const remoteTell = new Set<string>();

  const collect = (file: string, clean: string, fnName: string, argIdx: number, target: Set<string>) => {
    for (const call of findCalls(clean, fnName)) {
      const expr = call.args[argIdx];
      const resolved = expr === undefined ? null : resolveStringOpExpr(clean, call.index, expr);
      if (resolved === null) {
        unresolved.push(`${file}:${call.line} unresolved non-literal op in ${fnName}: ${expr}`);
      } else {
        for (const op of resolved) target.add(op);
      }
    }
  };

  for (const [file, clean] of Object.entries(cleanByFile)) {
    collect(file, clean, "jnode_k", 0, jobsNode);
    collect(file, clean, "jstore_k", 0, jobsStore);
    collect(file, clean, "lnode_k", 0, liveNode);
    collect(file, clean, "rnode_k", 0, remoteNode);
    collect(file, clean, "rstore_k", 0, remoteStore);

    // HubGen::rpc_k(host, key, f, args, k): only by the asks above.
    for (const call of findCalls(clean, "rpc_k")) {
      if (!FORWARDING_RPCS.has(`${file}:${call.args[2]}`)) unresolved.push(`${file}:${call.line} unexpected rpc_k op: ${call.args[2]}`);
    }

    // say_node([("<what it is>", …), …]), or of such a list by its name
    for (const call of findCalls(clean, "say_node")) {
      const said = call.args[0] ?? "";
      const named = /^\w+$/.test(said) ? clean.slice(0, call.index).lastIndexOf(`let ${said} : `) : -1;
      const list = named < 0 ? said : clean.slice(clean.indexOf("= ", named) + 2);
      const first = /^\[\s*\(\s*"([^"]+)"/.exec(list);
      if (first) envelopes.add(first[1]!);
      else if (!FORWARDING_SAYS.has(`${file}:${said}`)) unresolved.push(`${file}:${call.line} unresolved message in say_node: ${said}`);
    }

    for (const call of findCalls(clean, "tell")) {
      const [keyExpr = "", verbExpr = ""] = call.args;
      const target = keyExpr === "jobs_key" ? jobsTell : keyExpr === "live_key" ? liveTell : keyExpr === "remote_key" ? remoteTell : null;
      const resolved = resolveStringOpExpr(clean, call.index, verbExpr);
      if (target === null || resolved === null) {
        unresolved.push(`${file}:${call.line} unresolved non-literal tell: ${keyExpr}, ${verbExpr}`);
        continue;
      }
      for (const verb of resolved) target.add(verb);
    }

    // Actual `tell_trace(...)` call sites (not just definitions).
    if (findCalls(clean, "tell_trace").length > 0) remoteTell.add("trace");
  }

  // What `SessionsApp::heard_json` looks for in a message of the host's.
  const app = cleanByFile["reader_sessions/reader_sessions.pion"]!;
  const heardStart = app.indexOf("pub fn SessionsApp::heard_json");
  assert.ok(heardStart >= 0, "reader_sessions/reader_sessions.pion missing SessionsApp::heard_json");
  const heard = app.slice(heardStart, app.indexOf("\n}", heardStart));
  const posts = [...heard.matchAll(/\bjget\(\s*said\s*,\s*"([^"]+)"\)/g)].map((m) => m[1]!).filter((k) => !POST_FIELDS.has(k));

  return {
    unresolved,
    outbound: {
      envelopes,
      jobs: { node: jobsNode, store: jobsStore, tell: jobsTell },
      live: { node: liveNode, tell: liveTell },
      remote: { node: remoteNode, store: remoteStore, tell: remoteTell },
    },
    inbound: {
      posts,
      calls: {
        jobs: extractMethodChecks(cleanByFile["sessions_jobs_live/jobs.pion"]!),
        live: extractMethodChecks(cleanByFile["sessions_jobs_live/live.pion"]!),
        remote: extractMethodChecks(cleanByFile["sessions_remote/remote.pion"]!),
      },
    },
  };
}

function checkWhitelistAgainstPion(manifest: OpsManifest, pion: Sources): string[] {
  const scanned = scanPionOps(pion);
  return [
    ...scanned.unresolved,
    ...diffSets("outbound.envelopes", scanned.outbound.envelopes, manifest.outbound.envelopes),
    ...diffSets("outbound.jobs.node", scanned.outbound.jobs.node, manifest.outbound.jobs.node),
    ...diffSets("outbound.jobs.store", scanned.outbound.jobs.store, manifest.outbound.jobs.store),
    ...diffSets("outbound.jobs.tell", scanned.outbound.jobs.tell, manifest.outbound.jobs.tell),
    ...diffSets("outbound.live.node", scanned.outbound.live.node, manifest.outbound.live.node),
    ...diffSets("outbound.live.tell", scanned.outbound.live.tell, manifest.outbound.live.tell),
    ...diffSets("outbound.remote.node", scanned.outbound.remote.node, manifest.outbound.remote.node),
    ...diffSets("outbound.remote.store", scanned.outbound.remote.store, manifest.outbound.remote.store),
    ...diffSets("outbound.remote.tell", scanned.outbound.remote.tell, manifest.outbound.remote.tell),
    ...diffSets("inbound.posts", scanned.inbound.posts, manifest.inbound.posts),
    ...diffSets("inbound.calls.jobs", scanned.inbound.calls.jobs, manifest.inbound.calls.jobs),
    ...diffSets("inbound.calls.live", scanned.inbound.calls.live, manifest.inbound.calls.live),
    ...diffSets("inbound.calls.remote", scanned.inbound.calls.remote, manifest.inbound.calls.remote),
  ];
}

test("sessions-host-ops.json has 100% bidirectional set parity with the sources of the station's programs", () => {
  const manifest = loadManifest();
  const errors = checkWhitelistAgainstPion(manifest, loadPionSources(manifest.sourcePackages));
  assert.deepEqual(errors, [], errors.join("\n"));
});

test("negative: bidirectional scanner catches unregistered ops, unresolved non-literal ops, and stale whitelist entries", () => {
  const manifest = loadManifest();
  const pion = loadPionSources(manifest.sourcePackages);
  const withMore = (file: string, more: string): string[] =>
    checkWhitelistAgainstPion(manifest, { ...pion, [file]: `${pion[file]!}\n${more}\n` });
  const saysOf = (errors: string[], ...words: string[]) =>
    assert.ok(errors.some((e) => words.every((w) => e.includes(w))), `${words.join(", ")} not in:\n${errors.join("\n")}`);

  // 1. An op added in the sources that no list has.
  saysOf(withMore("sessions_jobs_live/jobs.pion", 'self.jnode_k("unregisteredJobOp", [], k)'), "unregistered", "unregisteredJobOp");
  saysOf(withMore("sessions_remote/remote_target.pion", 'self.tell(remote_key, "unregisteredTell", [])'), "unregistered", "unregisteredTell");
  saysOf(withMore("sessions_jobs_live/live.pion", 'if method == "unregisteredCall" { }'), "unregistered", "unregisteredCall");
  saysOf(withMore("sessions_core/hub_gen.pion", 'counters.say_node([("unregisteredFrame", jint(1))])'), "unregistered", "unregisteredFrame");

  // 2. One whose name is not to be read, or asked past the program's own way.
  saysOf(withMore("sessions_remote/remote_source.pion", "self.rnode_k(dynamicUnknownKey, [], k)"), "unresolved non-literal op", "dynamicUnknownKey");
  saysOf(withMore("sessions_remote/remote.pion", 'self.gen.rpc_k(self.host, remote_key, "node.ask", [], k)'), "unexpected rpc_k op", "node.ask");

  // 3. One in the list that the sources no longer have.
  const { remote } = manifest.outbound;
  const stale: OpsManifest = {
    ...manifest,
    outbound: { ...manifest.outbound, remote: { ...remote, node: [...remote.node, "staleRemovedRemoteOp"] } },
  };
  saysOf(checkWhitelistAgainstPion(stale, pion), "stale", "staleRemovedRemoteOp");
});
