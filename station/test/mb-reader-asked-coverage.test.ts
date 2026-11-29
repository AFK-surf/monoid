// Bidirectional contract coverage gate for `host <-> --sessions` (W2-B0):
// 1. Statically scans production Pion sources in `pion/station/packages/{reader_sessions,sessions_*}/src/*.pion`
//    for every outbound RPC/tell/frame and inbound post/call op.
// 2. Asserts 100% bidirectional set equality against the frozen machine-readable whitelist
//    `pion/station/docs/sessions-host-ops.json` (any missing or unregistered op fails immediately).
// 3. Verifies every whitelisted outbound op has a real handling path in the Node host
//    (`mb-actor.ts`, `mb-agents.ts`, `jobs.ts`, `remote.ts`, `live.ts`, `actor.ts`, `agents/`, `store/`).
// 4. Runs negative self-tests proving the scanner rejects unregistered ops, stale whitelist entries,
//    and dropped host handlers.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const station = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = resolve(station, "..");
const pionStationPkgs = join(repoRoot, "pion", "station", "packages");
const opsJsonPath = join(repoRoot, "pion", "station", "docs", "sessions-host-ops.json");

type Sources = Record<string, string>;

type OpsManifest = {
  schemaVersion: number;
  protocol: string;
  sourcePackages: string[];
  outbound: {
    envelopes: {
      actors: string[];
      agents: string[];
    };
    actor: {
      store: string[];
      storeLocalSqlite: string[];
      deps: string[];
      agent: string[];
      node: string[];
      words: string[];
      tell: string[];
    };
    jobs: { node: string[]; store: string[]; tell: string[] };
    live: { node: string[]; tell: string[] };
    remote: { node: string[]; store: string[]; tell: string[] };
  };
  inbound: {
    posts: { actors: string[]; agents: string[] };
    calls: { actor: string[]; jobs: string[]; live: string[]; remote: string[] };
  };
};

const read = (p: string) => readFileSync(p, "utf8");

const walk = (dir: string, keep: (p: string) => boolean): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p, keep) : keep(p) ? [p] : [];
  });

const tsSources = (dir: string) =>
  walk(dir, (p) => p.endsWith(".ts") && !p.endsWith(".test.ts")).map(read).join("\n");

function sortedUnique(items: Iterable<string>): string[] {
  return [...new Set(items)].sort();
}

function diffSets(label: string, actual: Iterable<string>, expected: Iterable<string>): string[] {
  const a = new Set(actual);
  const e = new Set(expected);
  const errors: string[] = [];
  for (const item of sortedUnique(a)) {
    if (!e.has(item)) errors.push(`${label}: unregistered op in source "${item}" (add to sessions-host-ops.json and sessions-host-contract.md)`);
  }
  for (const item of sortedUnique(e)) {
    if (!a.has(item)) errors.push(`${label}: stale op in sessions-host-ops.json "${item}" (no longer emitted/handled in Pion source)`);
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

function loadHostSources(): Sources {
  return {
    "src/sessions/mb-actor.ts": read(join(station, "src", "sessions", "mb-actor.ts")),
    "src/sessions/actor.ts": read(join(station, "src", "sessions", "actor.ts")),
    "src/agents/mb-agents.ts": read(join(station, "src", "agents", "mb-agents.ts")),
    "src/agents": tsSources(join(station, "src", "agents")),
    "src/store": tsSources(join(station, "src", "store")),
    "src/jobs/jobs.ts": read(join(station, "src", "jobs", "jobs.ts")),
    "src/sessions/live.ts": read(join(station, "src", "sessions", "live.ts")),
    "src/jobs/remote.ts": read(join(station, "src", "jobs", "remote.ts")),
  };
}

function collectAll(sources: Sources, re: RegExp, filter?: (file: string) => boolean): Set<string> {
  const out = new Set<string>();
  for (const [name, text] of Object.entries(sources)) {
    if (filter && !filter(name)) continue;
    for (const m of text.matchAll(re)) out.add(m[1]!);
  }
  return out;
}

function extractMethodChecks(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b(?:else\s+)?if\s+method\s*==\s*"([^"]+)"/g)) {
    out.add(m[1]!);
  }
  return out;
}

function scanPionOps(pion: Sources) {
  const actorStore = collectAll(pion, /\bstore(?:_direct)?_k\(\s*[^,]+,\s*"([^"]+)"/g);
  const actorStoreLocal = collectAll(
    pion,
    /^\s*if f == "([^"]+)" \{/gm,
    (f) => f === "sessions_actors/actor_store.pion",
  );
  const actorDeps = collectAll(pion, /\bdeps_k\(\s*[^,]+,\s*"([^"]+)"/g);
  const actorAgent = collectAll(pion, /\bagent_do_k\(\s*[^,]+,\s*[^,]+,\s*"([^"]+)"/g);

  // Actor direct RPCs: 2-arg `rpc_k`/`rpc_direct_k`, 3-arg `rpc_k`, plus `rpc_open_k` ("node.open").
  const actorNode = new Set<string>();
  for (const text of Object.values(pion)) {
    for (const m of text.matchAll(/\brpc_k\(\s*[^,]+,\s*[^,]+,\s*"([^"]+)"\s*,/g)) {
      const f = m[1]!;
      if (f === "t" || f.startsWith("node.")) actorNode.add(f);
      else if (f.startsWith("agent.")) actorAgent.add(f.slice("agent.".length));
    }
    for (const m of text.matchAll(/\brpc(?:_direct)?_k\(\s*[^,]+,\s*"([^"]+)"\s*,(?!\s*")/g)) {
      const f = m[1]!;
      if (f === "t" || f.startsWith("node.")) actorNode.add(f);
      else if (f.startsWith("agent.")) actorAgent.add(f.slice("agent.".length));
    }
    for (const m of text.matchAll(/\("fn",\s*sessions_core::jstr\("(node\.[^"]+)"\)\)/g)) {
      actorNode.add(m[1]!);
    }
  }

  // Actor `node.words` sub-keys via `words_k`, `failed_words_k`, and direct `"node.words"` calls.
  const actorWords = new Set<string>();
  for (const [name, text] of Object.entries(pion)) {
    if (!name.startsWith("sessions_actors/")) continue;
    for (const m of text.matchAll(/\bwords_k\(\s*[^,]+,\s*"([^"]+)"/g)) actorWords.add(m[1]!);
    for (const m of text.matchAll(/\bfailed_words_k\(\s*[^,]+,\s*"([^"]+)"/g)) actorWords.add(m[1]!);
    for (const m of text.matchAll(/"node\.words"[\s\S]{0,120}?jstr\("([^"]+)"\)/g)) actorWords.add(m[1]!);
  }

  // Tells grouped by target key (`jobs_key`, `live_key`, `remote_key`, else session actor).
  const actorTell = new Set<string>();
  const jobsTell = new Set<string>();
  const liveTell = new Set<string>();
  const remoteTell = new Set<string>();
  const routeTell = (keyExpr: string, verb: string) => {
    if (keyExpr === "jobs_key") jobsTell.add(verb);
    else if (keyExpr === "live_key") liveTell.add(verb);
    else if (keyExpr === "remote_key") remoteTell.add(verb);
    else actorTell.add(verb);
  };
  for (const [name, text] of Object.entries(pion)) {
    for (const m of text.matchAll(/\btell\(\s*[^,]+,\s*([^,]+),\s*"([^"]+)"\s*,/g)) {
      routeTell(m[1]!.trim(), m[2]!);
    }
    for (const m of text.matchAll(/\btell\(\s*([^,]+),\s*"([^"]+)"\s*,(?!\s*")/g)) {
      routeTell(m[1]!.trim(), m[2]!);
    }
    // `tell_trace` emits `("tell", sessions_core::jstr("trace"))` directly.
    if (/\("tell",\s*sessions_core::jstr\("trace"\)\)/.test(text)) {
      if (name.startsWith("sessions_remote/")) remoteTell.add("trace");
      else if (name.startsWith("sessions_actors/")) actorTell.add("trace");
    }
  }

  const jobsNode = collectAll(pion, /\bjnode_k\(\s*"([^"]+)"/g);
  const jobsStore = collectAll(pion, /\bjstore_k\(\s*"([^"]+)"/g);
  const liveNode = collectAll(pion, /\blnode_k\(\s*"([^"]+)"/g);
  const remoteNode = collectAll(pion, /\brnode_k\(\s*"([^"]+)"/g);
  const remoteStore = collectAll(pion, /\brstore_k\(\s*"([^"]+)"/g);

  // Inbound Actors-routed post keys from `sessions_core::actors_line`.
  const hubGen = pion["sessions_core/hub_gen.pion"]!;
  const actorsLineStart = hubGen.indexOf("pub fn actors_line");
  assert.ok(actorsLineStart >= 0, "sessions_core/hub_gen.pion missing actors_line");
  const actorsLineEnd = hubGen.indexOf("\n}", actorsLineStart);
  const actorsLineBody = hubGen.slice(actorsLineStart, actorsLineEnd);
  const inboundActorsPosts = new Set(
    [...actorsLineBody.matchAll(/line\.starts_with\("\{\\"([^\\"]+)\\":/g)].map((m) => m[1]!),
  );

  // Inbound Agents-routed post keys from `sessions_agents/agents.pion` `Agents::told`.
  const agentsSrc = pion["sessions_agents/agents.pion"]!;
  const toldStart = agentsSrc.indexOf("pub fn Agents::told");
  assert.ok(toldStart >= 0, "sessions_agents/agents.pion missing Agents::told");
  const toldEnd = agentsSrc.indexOf("\n// ── Detached batch", toldStart);
  const toldBody = agentsSrc.slice(toldStart, toldEnd > toldStart ? toldEnd : toldStart + 12000);
  const inboundAgentsPosts = new Set<string>();
  for (const m of toldBody.matchAll(/jval_num\(\s*said\s*,\s*"(wall|codexReplay|codexReplayed|attach|freeze|ownReplay)"\)/g)) {
    inboundAgentsPosts.add(m[1]!);
  }
  const opsMatch = /let ops : Array\[String\] = \[([\s\S]*?)\]/.exec(toldBody);
  assert.ok(opsMatch, "Agents::told missing ops array");
  for (const m of opsMatch[1]!.matchAll(/"([^"]+)"/g)) {
    inboundAgentsPosts.add(m[1]!);
  }

  // Inbound `call` methods per subsystem.
  const actorCalls = extractMethodChecks(pion["sessions_actors/actor_run_lifecycle.pion"]!);
  const jobsCalls = extractMethodChecks(pion["sessions_jobs_live/jobs.pion"]!);
  const liveCalls = extractMethodChecks(pion["sessions_jobs_live/live.pion"]!);
  const remoteCalls = extractMethodChecks(pion["sessions_remote/remote.pion"]!);

  return {
    outbound: {
      actor: {
        store: actorStore,
        storeLocalSqlite: actorStoreLocal,
        deps: actorDeps,
        agent: actorAgent,
        node: actorNode,
        words: actorWords,
        tell: actorTell,
      },
      jobs: { node: jobsNode, store: jobsStore, tell: jobsTell },
      live: { node: liveNode, tell: liveTell },
      remote: { node: remoteNode, store: remoteStore, tell: remoteTell },
    },
    inbound: {
      posts: { actors: inboundActorsPosts, agents: inboundAgentsPosts },
      calls: { actor: actorCalls, jobs: jobsCalls, live: liveCalls, remote: remoteCalls },
    },
  };
}

function checkWhitelistAgainstPion(manifest: OpsManifest, pion: Sources): string[] {
  const scanned = scanPionOps(pion);
  return [
    ...diffSets("outbound.actor.store", scanned.outbound.actor.store, manifest.outbound.actor.store),
    ...diffSets("outbound.actor.storeLocalSqlite", scanned.outbound.actor.storeLocalSqlite, manifest.outbound.actor.storeLocalSqlite),
    ...diffSets("outbound.actor.deps", scanned.outbound.actor.deps, manifest.outbound.actor.deps),
    ...diffSets("outbound.actor.agent", scanned.outbound.actor.agent, manifest.outbound.actor.agent),
    ...diffSets("outbound.actor.node", scanned.outbound.actor.node, manifest.outbound.actor.node),
    ...diffSets("outbound.actor.words", scanned.outbound.actor.words, manifest.outbound.actor.words),
    ...diffSets("outbound.actor.tell", scanned.outbound.actor.tell, manifest.outbound.actor.tell),
    ...diffSets("outbound.jobs.node", scanned.outbound.jobs.node, manifest.outbound.jobs.node),
    ...diffSets("outbound.jobs.store", scanned.outbound.jobs.store, manifest.outbound.jobs.store),
    ...diffSets("outbound.jobs.tell", scanned.outbound.jobs.tell, manifest.outbound.jobs.tell),
    ...diffSets("outbound.live.node", scanned.outbound.live.node, manifest.outbound.live.node),
    ...diffSets("outbound.live.tell", scanned.outbound.live.tell, manifest.outbound.live.tell),
    ...diffSets("outbound.remote.node", scanned.outbound.remote.node, manifest.outbound.remote.node),
    ...diffSets("outbound.remote.store", scanned.outbound.remote.store, manifest.outbound.remote.store),
    ...diffSets("outbound.remote.tell", scanned.outbound.remote.tell, manifest.outbound.remote.tell),
    ...diffSets("inbound.posts.actors", scanned.inbound.posts.actors, manifest.inbound.posts.actors),
    ...diffSets("inbound.posts.agents", scanned.inbound.posts.agents, manifest.inbound.posts.agents),
    ...diffSets("inbound.calls.actor", scanned.inbound.calls.actor, manifest.inbound.calls.actor),
    ...diffSets("inbound.calls.jobs", scanned.inbound.calls.jobs, manifest.inbound.calls.jobs),
    ...diffSets("inbound.calls.live", scanned.inbound.calls.live, manifest.inbound.calls.live),
    ...diffSets("inbound.calls.remote", scanned.inbound.calls.remote, manifest.inbound.calls.remote),
  ];
}

function methodBody(text: string, header: string): string {
  const start = text.indexOf(header);
  assert.ok(start >= 0, `no ${header}`);
  const end = text.indexOf("\n  }\n", start);
  assert.ok(end > start, `no end of ${header}`);
  return text.slice(start, end + 4);
}

function casesAt(snippet: string, indent: number): Set<string> {
  return new Set([...snippet.matchAll(new RegExp(`^ {${indent}}case "([^"]+)":`, "gm"))].map((m) => m[1]!));
}

function allInlineCases(snippet: string): Set<string> {
  return new Set([...snippet.matchAll(/\bcase "([^"]+)":/g)].map((m) => m[1]!));
}

function compared(snippet: string): Set<string> {
  return new Set([...snippet.matchAll(/\bf === "([^"]+)"/g)].map((m) => m[1]!));
}

const storeHas = (storeText: string, name: string) =>
  new RegExp(`^\\s+(?:async\\s+)?${name}\\s*[(<]`, "m").test(storeText);

function sessionMethods(agents: string): Set<string> {
  const out = new Set<string>();
  const bodies = [
    ...agents.matchAll(
      /^export interface AgentSession \{\n[\s\S]*?\n\}\n|^(?:export )?(?:abstract )?class \w*Session\b(?:<[^\n]*?>)?(?: extends [^\n{]*?)?(?: implements [^\n{]*?)? \{\n[\s\S]*?\n\}\n/gm,
    ),
  ].map((m) => m[0]);
  for (const b of bodies) {
    for (const m of b.matchAll(
      /^ {2}(?:(?:public|protected|private|override|abstract|async|static)\s+)*([A-Za-z_]\w*)\??\s*[(<]/gm,
    )) {
      if (m[1] !== "constructor") out.add(m[1]!);
    }
  }
  return out;
}

function checkWhitelistAgainstHost(manifest: OpsManifest, host: Sources): string[] {
  const wrong: string[] = [];
  const mbActor = host["src/sessions/mb-actor.ts"]!;
  const actorTs = host["src/sessions/actor.ts"]!;
  const mbAgents = host["src/agents/mb-agents.ts"]!;

  const asked = methodBody(mbActor, "  async asked(f: string");
  const agentStart = asked.indexOf('    if (part === "agent") {');
  const agentEnd = asked.indexOf("\n    }\n", agentStart);
  const agentCases = casesAt(asked.slice(agentStart, agentEnd), 8);
  const nodeBlock = asked.slice(agentEnd);
  const nodeCases = casesAt(nodeBlock, 6);
  const tAnswered = /^ {4}if \(f === "t"\) return /m.test(nodeBlock);
  const toldCases = casesAt(methodBody(mbActor, "  told(f: string, args: Json[]) {"), 6);
  const wordsCases = allInlineCases(methodBody(mbActor, "  #words(name: string, args: Json[])"));

  const depsStart = actorTs.indexOf("export type SessionDeps =");
  const depsText = `${actorTs.slice(depsStart)}\n${mbActor}`;
  const methods = sessionMethods(host["src/agents"]!);
  const storeText = `${mbActor}\n${actorTs}\n${host["src/store"]}`;

  // 1. Actor outbound channels
  for (const op of manifest.outbound.actor.store) {
    if (!new RegExp(`\\b${op}\\??\\s*\\(`).test(storeText)) {
      wrong.push(`host missing actor store.${op}`);
    }
  }
  for (const op of manifest.outbound.actor.deps) {
    if (!new RegExp(`\\b${op}\\??\\s*[(:]`).test(depsText)) {
      wrong.push(`host missing actor deps.${op}`);
    }
  }
  for (const op of manifest.outbound.actor.agent) {
    if (!agentCases.has(op) && !methods.has(op)) {
      wrong.push(`host missing actor agent.${op}`);
    }
  }
  for (const op of manifest.outbound.actor.node) {
    if (op === "t") {
      if (!tAnswered) wrong.push(`host mb-actor.ts asked() missing "t"`);
    } else if (op.startsWith("node.")) {
      const name = op.slice("node.".length);
      if (!nodeCases.has(name)) wrong.push(`host mb-actor.ts asked() missing ${op}`);
    } else {
      wrong.push(`unexpected actor node op "${op}"`);
    }
  }
  for (const w of manifest.outbound.actor.words) {
    if (!wordsCases.has(w)) wrong.push(`host mb-actor.ts #words() missing "${w}"`);
  }
  for (const t of manifest.outbound.actor.tell) {
    if (!toldCases.has(t)) wrong.push(`host mb-actor.ts told() missing "${t}"`);
  }

  // 2. Agents stdout frames
  const saidMethod = methodBody(mbAgents, "  #said(said: Json) {");
  for (const frame of manifest.outbound.envelopes.agents) {
    if (!new RegExp(`\\bsaid\\??\\.${frame}\\b`).test(saidMethod)) {
      wrong.push(`host mb-agents.ts #said() missing agent frame "${frame}"`);
    }
  }

  // 3. Pseudo-actors (#jobs, #live, #remote)
  const pseudos = [
    {
      name: "jobs",
      ts: "src/jobs/jobs.ts",
      askedHeader: "  private async asked(f: string",
      toldHeader: "  private told(f: string",
      prefix: "node.",
      nodeOps: manifest.outbound.jobs.node,
      storeOps: manifest.outbound.jobs.store,
      tellOps: manifest.outbound.jobs.tell,
    },
    {
      name: "live",
      ts: "src/sessions/live.ts",
      askedHeader: "  async #asked(f: string",
      toldHeader: "  #tellOf(f: string",
      prefix: "",
      nodeOps: manifest.outbound.live.node,
      storeOps: [] as string[],
      tellOps: manifest.outbound.live.tell,
    },
    {
      name: "remote",
      ts: "src/jobs/remote.ts",
      askedHeader: "  private async asked(f: string",
      toldHeader: "  private told(f: string",
      prefix: "node.",
      nodeOps: manifest.outbound.remote.node,
      storeOps: manifest.outbound.remote.store,
      tellOps: manifest.outbound.remote.tell,
    },
  ] as const;

  for (const p of pseudos) {
    const src = host[p.ts]!;
    const pAsked = methodBody(src, p.askedHeader);
    const pTold = methodBody(src, p.toldHeader);
    const askedNames = new Set([...casesAt(pAsked, 6), ...compared(pAsked)]);
    const toldNames = new Set([...casesAt(pTold, 6), ...compared(pTold)]);
    for (const op of p.nodeOps) {
      if (!askedNames.has(p.prefix + op)) {
        wrong.push(`host ${p.ts} asked() missing "${p.prefix}${op}"`);
      }
    }
    for (const op of p.storeOps) {
      if (!storeHas(host["src/store"]!, op)) {
        wrong.push(`host station/src/store/ missing ${p.name} store.${op}`);
      }
    }
    for (const op of p.tellOps) {
      if (!toldNames.has(op)) {
        wrong.push(`host ${p.ts} told() missing "${op}"`);
      }
    }
  }

  return wrong;
}

test("sessions-host-ops.json has 100% bidirectional set parity with Pion --sessions sources", () => {
  const manifest = loadManifest();
  const pion = loadPionSources(manifest.sourcePackages);
  const errors = checkWhitelistAgainstPion(manifest, pion);
  assert.deepEqual(errors, [], errors.join("\n"));

  // Guard exact frozen cardinalities so silent regex regressions cannot shrink the scan.
  const totalOutboundOps =
    manifest.outbound.actor.store.length +
    manifest.outbound.actor.deps.length +
    manifest.outbound.actor.agent.length +
    manifest.outbound.actor.node.length +
    manifest.outbound.actor.tell.length +
    manifest.outbound.jobs.node.length +
    manifest.outbound.jobs.store.length +
    manifest.outbound.jobs.tell.length +
    manifest.outbound.live.node.length +
    manifest.outbound.live.tell.length +
    manifest.outbound.remote.node.length +
    manifest.outbound.remote.store.length +
    manifest.outbound.remote.tell.length;
  assert.equal(totalOutboundOps, 175);
  assert.equal(manifest.outbound.actor.words.length, 25);
  assert.equal(manifest.inbound.posts.actors.length, 10);
  assert.equal(manifest.inbound.posts.agents.length, 24);
  assert.equal(manifest.inbound.calls.actor.length, 38);
  assert.equal(manifest.inbound.calls.jobs.length, 11);
  assert.equal(manifest.inbound.calls.live.length, 13);
  assert.equal(manifest.inbound.calls.remote.length, 17);
});

test("every op in sessions-host-ops.json has a real handling path in the Node host", () => {
  const manifest = loadManifest();
  const host = loadHostSources();
  const errors = checkWhitelistAgainstHost(manifest, host);
  assert.deepEqual(errors, [], errors.join("\n"));
});

test("negative: bidirectional scanner catches unregistered Pion ops and stale whitelist entries", () => {
  const manifest = loadManifest();
  const pion = loadPionSources(manifest.sourcePackages);

  // 1. Unregistered reflection op added in Pion source must fail.
  const withExtraOp: Sources = {
    ...pion,
    "sessions_actors/actor_run_turn.pion":
      `${pion["sessions_actors/actor_run_turn.pion"]!}\nself.deps_k(a, "unregisteredReflectionOp", [], k)\n`,
    "sessions_jobs_live/jobs.pion":
      `${pion["sessions_jobs_live/jobs.pion"]!}\nself.jnode_k("unregisteredJobOp", [], k)\n`,
  };
  const extraErrors = checkWhitelistAgainstPion(manifest, withExtraOp);
  assert.ok(extraErrors.some((e) => e.includes("unregisteredReflectionOp")), extraErrors.join("\n"));
  assert.ok(extraErrors.some((e) => e.includes("unregisteredJobOp")), extraErrors.join("\n"));

  // 2. Stale entry in manifest not emitted by Pion source must fail.
  const staleManifest: OpsManifest = {
    ...manifest,
    outbound: {
      ...manifest.outbound,
      remote: {
        ...manifest.outbound.remote,
        node: [...manifest.outbound.remote.node, "staleRemovedRemoteOp"],
      },
    },
  };
  const staleErrors = checkWhitelistAgainstPion(staleManifest, pion);
  assert.ok(staleErrors.some((e) => e.includes("staleRemovedRemoteOp")), staleErrors.join("\n"));
});

test("negative: host coverage check catches removed Node host handler cases", () => {
  const manifest = loadManifest();
  const host = loadHostSources();
  const brokenHost: Sources = {
    ...host,
    "src/sessions/mb-actor.ts": host["src/sessions/mb-actor.ts"]!.replace(
      'case "stateWrite": {',
      'case "removedStateWrite": {',
    ),
    "src/jobs/remote.ts": host["src/jobs/remote.ts"]!.replace(
      'case "node.bringBack":',
      'case "node.removedBringBack":',
    ),
  };
  const errors = checkWhitelistAgainstHost(manifest, brokenHost);
  assert.ok(errors.some((e) => e.includes("node.stateWrite")), errors.join("\n"));
  assert.ok(errors.some((e) => e.includes("node.bringBack")), errors.join("\n"));
});
