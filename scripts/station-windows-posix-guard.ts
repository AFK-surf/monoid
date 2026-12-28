import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const HOST = "pion/station-host/";

const KEYS = new Set([
  "HOME", "USERPROFILE", "SystemRoot", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "PATHEXT", "COMSPEC",
  "PROGRAMFILES", "STILLFAIL_SCREEN_SVC", "STILLFAIL_SITE_SKILLS", "STILLFAIL_FARVIEW", "STILLFAIL_FARVIEW_DIR", "ADB_VENDOR_KEYS",
]);

// Keep only the string literals needed by the checks. A quoted fragment of Pion is never code.
function literal(token: string): string {
  if (KEYS.has(token.slice(1, -1))) return '"KEY"';
  if (/^"\/tmp(?:\/|")/.test(token)) return '"/tmp"';
  return token === '"/"' || token === '":"' ? token : '""';
}

// A quote, comment or raw line consumes its own braces.
// Unlike the Pion lexer in lex.ts, this check also ignores nested block comments.
function productionCode(source: string): string {
  const tokens = /\/\/[^\n]*|\/\*|#\|[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\\n])'|\w+|\S/g;
  const comments = /\/\*|\*\//g;
  const code: string[] = [];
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
        if (!mark) return code.join(" ");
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
    code.push(token.startsWith('"') ? literal(token) : token.startsWith("#|") ? '""' : token);
  }
  return code.join(" ");
}

// productionCode separates tokens with one space, including across comments and line breaks.
const rules = {
  env: /\benv_get \( w , "KEY" \)/,
  absolute: /\bif (\w+(?: \. \w+)*) \. starts_with \( "\/" \) \{ \1 \} else\b/,
  path: /\b(?:path|path_env|path_val) \. split \( ":" \)/,
  tmp: /"\/tmp"/,
};
type Rule = keyof typeof rules;
type Pair = readonly [path: string, rule: Rule];
const ALLOWLIST: Pair[] = [
  // Linux desktop, Unix trash and Apple simulator homes.
  [HOST + "host_connects/src/desktop_linux_session.pion", "env"],
  [HOST + "host_connects/src/drive_trash.pion", "env"],
  [HOST + "host_connects/src/simulator_screens.pion", "env"],
  // Existing ADB and terminal home lookups.
  [HOST + "host_devices/src/phone_adb_proto.pion", "env"],
  [HOST + "host_connects/src/terminal_view.pion", "env"],
  // POSIX place resolution and URL path normalization in parse_and_normalize_url.
  [HOST + "host_connects/src/places.pion", "absolute"],
  [HOST + "host_connects/src/channels.pion", "absolute"],
  // Parse file:// authority and path before handling Windows drives.
  [HOST + "host_sessions/src/local_links.pion", "absolute"],
  // Merge HTTP URL paths for SSE endpoints.
  [HOST + "host_upkeep/src/mcp_sse.pion", "absolute"],
  // Unix tool and runtime searches.
  [HOST + "host_connects/src/linux_screen_tools.pion", "path"],
  [HOST + "host_connects/src/pool_x11_browser.pion", "path"],
  [HOST + "host_devices/src/phone_adb_auth.pion", "path"],
  [HOST + "host_main/src/updates_runtimes.pion", "path"],
  [HOST + "host_main/src/updates_side_install.pion", "path"],
  [HOST + "host_upkeep/src/machine_logins.pion", "path"],
  [HOST + "host_upkeep/src/own_node_path.pion", "path"],
  // POSIX temporary directories and Linux X11 sockets.
  [HOST + "host_connects/src/drive_zip.pion", "tmp"],
  [HOST + "host_connects/src/pool_x11_browser.pion", "tmp"],
  [HOST + "host_connects/src/simulator_apps.pion", "tmp"],
  [HOST + "host_connects/src/terminals.pion", "tmp"],
  // Download staging, legacy archive cleanup and release fallbacks.
  [HOST + "host_main/src/updates_downloads.pion", "tmp"],
  [HOST + "host_main/src/updates_own_node.pion", "tmp"],
  [HOST + "host_upkeep/src/archive_left.pion", "tmp"],
  [HOST + "host_upkeep/src/releases.pion", "tmp"],
  // Unix known-root classifier, SSH ControlMaster short-path fallback, and sandbox guest cwd.
  [HOST + "host_sessions/src/colab_sandbox_cli.pion", "tmp"],
  [HOST + "host_sessions/src/local_links.pion", "tmp"],
  [HOST + "host_sessions/src/sandbox_bridge_tx.pion", "tmp"],
];

function productionFile(path: string): boolean {
  return path.startsWith(HOST) && /\/src\/[^/]+\.pion$/.test(path) && !path.endsWith("_test.pion") && !path.includes("/tests/");
}

// (check-base leaves the tests' C files out of its checkout: .github/workflows/pipeline.yml)
export function productionNativeFile(path: string): boolean {
  return path.startsWith(HOST) && /\.[ch]$/.test(path) && !/_test\.[ch]$/.test(path) && !path.includes("/tests/") && !path.includes("/integration/");
}

export function findViolations(files: Iterable<readonly [path: string, source: string]>, allowed: readonly Pair[] = ALLOWLIST): string[] {
  const stale = new Set(allowed.map(([path, rule]) => path + ":" + rule));
  const errors: string[] = [];
  for (const [path, source] of files) {
    if (!productionFile(path)) continue;
    const code = productionCode(source);
    for (const [rule, pattern] of Object.entries(rules)) {
      if (!pattern.test(code)) continue;
      const key = path + ":" + rule;
      if (!stale.delete(key)) errors.push(key + " — use station_sys for platform paths and environment reads");
    }
  }
  for (const key of stale) errors.push(key + " — remove this stale ALLOWLIST entry");
  return errors;
}

// Pion reads what a C function returns by its own declaration. On Windows `long` has 32 bits, so a `long` -1 declared
// as Int64 is read as 4294967295 there and as -1 everywhere else.
export function findLongNatives(files: Iterable<readonly [path: string, source: string]>): string[] {
  const errors: string[] = [];
  for (const [path, source] of files) {
    const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (comment) => comment.replace(/[^\n]/g, " "));
    for (const m of code.matchAll(/^(?!static\b|typedef\b)([A-Za-z_][\w \t*]*?\b(\w+)\s*\([^()]*\))\s*[{;]/gm)) {
      if (!/\blong\b/.test(m[1]!.replace(/\blong\s+long\b/g, ""))) continue;
      errors.push(`${path}:${code.slice(0, m.index).split("\n").length}: ${m[2]} — use int64_t, long has 32 bits on Windows`);
    }
  }
  return errors;
}

function tracked(...patterns: string[]): string[] {
  return execFileSync("git", ["ls-files", "-z", "--", ...patterns], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
}

export function scanRepository() {
  const read = (path: string) => [path, readFileSync(resolve(ROOT, path), "utf8")] as const;
  const files = tracked(HOST + "*.pion").filter(productionFile);
  const natives = tracked(HOST + "*.c", HOST + "*.h").filter(productionNativeFile);
  const violations = [...findViolations(files.map(read)), ...findLongNatives(natives.map(read))];
  return { count: files.length, violations };
}

if (import.meta.main) {
  const { count, violations } = scanRepository();
  console.log("Station Windows paths:", count, "files checked,", ALLOWLIST.length, "reviewed file/rule pairs");
  for (const error of violations) console.error(error);
  if (violations.length) process.exitCode = 1;
}
