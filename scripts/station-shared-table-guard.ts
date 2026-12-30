// The sessions actor owns shared writes (pion/station-host/AGENTS.md). Check literal SQL,
// including #| lines, without trying to evaluate SQL assembled at runtime.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const HOST = "pion/station-host/";
const WRITE = /\b(?:insert(?:\s+or\s+\w+)?(?:\s+into)?|replace(?:\s+into)?|update(?:\s+or\s+\w+)?|delete\s+from)\s+(entries|deliveries|letter_deliveries|threads|thread_sessions|sessions|turns|jobs|job_runs|chats)\b/gi;

// A quote, comment or raw line consumes its own braces.
// Unlike the Pion lexer in lex.ts, this check also ignores nested block comments.
function productionSQL(source: string): string {
  const tokens = /\/\/[^\n]*|\/\*|#\|[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\\n])'|\w+|\S/g;
  const comments = /\/\*|\*\//g;
  const strings: string[] = [];
  let depth = 0;
  let header: "test" | "name" | "params" | undefined;
  let parenDepth = 0;
  for (let m; (m = tokens.exec(source)); ) {
    const token = m[0];
    if (token.startsWith("//")) continue;
    if (token === "/*") {
      comments.lastIndex = tokens.lastIndex;
      let nested = 1;
      while (nested) {
        const mark = comments.exec(source);
        if (!mark) return strings.join("\n");
        nested += mark[0] === "/*" ? 1 : -1;
      }
      tokens.lastIndex = comments.lastIndex;
      continue;
    }
    if (depth) {
      if (token === "{") depth++;
      if (token === "}") depth--;
      continue;
    }
    if (header === "params") {
      if (token === "(") parenDepth++;
      if (token === ")") parenDepth--;
      if (parenDepth === 0) header = "name";
      continue;
    }
    if (token === "test") {
      header = "test";
      continue;
    }
    if (header === "test" && token.startsWith('"')) {
      header = "name";
      continue;
    }
    if (header === "name" && token === "(") {
      header = "params";
      parenDepth = 1;
      continue;
    }
    if (header === "name" && token === "{") {
      depth = 1;
      header = undefined;
      continue;
    }
    header = undefined;
    if (token.startsWith('"')) strings.push(token.slice(1, -1).replace(/\\n/g, "\n").replace(/\\[rt]/g, " "));
    else if (token.startsWith("#|")) strings.push(token.slice(2));
    else if (token !== "+") strings.push(";");
  }
  return strings.join("\n");
}

type Pair = readonly [path: string, table: string];
const ALLOWLIST: Pair[] = [
  // The phone outbox posts approval cards and replays their outcomes.
  [HOST + "host_devices/src/phone_card_outbox.pion", "entries"],
  // A repeated phone request posts a fresh card in the original thread.
  [HOST + "host_devices/src/phone_lifecycle.pion", "entries"],
  // Rig approval restores the session's membership in its home chat.
  [HOST + "host_devices/src/rig_card_home.pion", "thread_sessions"],
  // Rig approval posts the card to that home chat.
  [HOST + "host_devices/src/rig_card_home.pion", "entries"],
  // The device store seeds job ownership for device integration tests.
  [HOST + "host_devices/src/store.pion", "jobs"],
  // The receiver queues transferred letters for local delivery.
  [HOST + "host_upkeep/src/handover_in.pion", "letter_deliveries"],
  // The receiver makes arriving sessions visible in the target workspace.
  [HOST + "host_upkeep/src/handover_in.pion", "sessions"],
  // The sender marks sessions as handed over.
  [HOST + "host_upkeep/src/handover_handed.pion", "sessions"],
  // The sender marks transferred messages as delivered.
  [HOST + "host_upkeep/src/handover_out.pion", "deliveries"],
  // The sender marks only the letters included in the transfer.
  [HOST + "host_upkeep/src/handover_out.pion", "letter_deliveries"],
  // The upkeep actor journals delivered rows on its own connection.
  [HOST + "host_upkeep/src/handed.pion", "deliveries"],
  // The upkeep actor journals delivered letters on its own connection.
  [HOST + "host_upkeep/src/handed.pion", "letter_deliveries"],
  // The sessions actor restores the conversation's members together.
  [HOST + "host_upkeep/src/unarchive_session.pion", "sessions"],
  // The same transaction shows the conversation's home thread.
  [HOST + "host_upkeep/src/unarchive_session.pion", "threads"],
];

export function findViolations(files: Iterable<readonly [path: string, source: string]>, allowed: readonly Pair[] = ALLOWLIST): string[] {
  const stale = new Set(allowed.map(([path, table]) => path + ":" + table));
  const seen = new Set<string>();
  const errors: string[] = [];
  for (const [path, source] of files) {
    const sql = productionSQL(source).replace(/'(?:''|[^'\n])*'|--[^\n]*|\/\*[\s\S]*?\*\//g, " ");
    for (const match of sql.matchAll(WRITE)) {
      const key = path + ":" + match[1]!.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (!stale.delete(key)) errors.push(key + " — route this write through host_sessions");
    }
  }
  for (const key of stale) errors.push(key + " — remove this stale ALLOWLIST entry");
  return errors;
}

export function scanRepository() {
  const files = execFileSync("git", ["ls-files", "-z", "--", HOST + "*.pion"], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter((path) => path && !path.startsWith(HOST + "host_sessions/") && !path.endsWith("_test.pion") && !path.includes("/tests/"));
  const violations = findViolations(files.map((path) => [path, readFileSync(resolve(ROOT, path), "utf8")] as const));
  return { count: files.length, violations };
}

if (import.meta.main) {
  const { count, violations } = scanRepository();
  console.log("Station shared tables:", count, "files checked,", ALLOWLIST.length, "reviewed file/table pairs");
  for (const error of violations) console.error(error);
  if (violations.length) process.exitCode = 1;
}
