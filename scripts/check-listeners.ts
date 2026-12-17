// No way into a station from outside (the root AGENTS.md): every socket the station, its native parts and the cloud
// listen on is this machine's own, and no tunnel is named there. Each call that opens a listening socket is read with
// its arguments, never matched by a word somewhere on its line:
// - Node's `.listen(…)`: an object's `host` is the literal "127.0.0.1", "::1" or "localhost", or it has `fd`, `path`
//   or `handle` (the launcher's descriptor, a Unix socket); a port's host is the next argument, that literal. No host
//   at all is every interface's, as is "0.0.0.0" or "::", and a host computed (`env.H ?? "127.0.0.1"`) is not known
//   to be this machine's. A first argument that names a Unix socket is a string, a name ending in `path`/`Path`, or
//   says so on its line with `path:`. `.listen(f)` given a function (an arrow, `function`, a name the file declares
//   as one) is an event's, not a socket's. `x.listen(…)` on an object the file makes of a class of these roots that
//   declares its own `listen(` method (`this.#proxy = new PoolEgressProxy(…)`) is that method's, read where it is.
// - `new WebSocketServer({…})`: `noServer: true` or a `server` it shares, else the same host as `.listen`.
// - A UDP socket's `.bind(…)` in a file that imports node:dgram: the same host rule. A LAN discovery that must take
//   replies from the LAN (an mDNS query's unicast answers) says so on that line alone with `local-discovery:`.
// - Rust's `TcpListener::bind`/`UdpSocket::bind` (std, tokio): the address holds a loopback literal ("127.0.0.1…",
//   "[::1]…", "localhost…", `Ipv4Addr::LOCALHOST`, `Ipv6Addr::LOCALHOST`); `#[cfg(test)]` (or `all(test, …)`) mod blocks are tests'..
// - Swift and C `bind(` takes a `sockaddr_un` on its line.
// Tunnel names are matched with whitespace made one space, as words, outside the tests.
//   node scripts/check-listeners.ts          (prints each call that is not this machine's, and fails then)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const ROOTS = ["station/src", "station/native", "cloud/src"];
const LOCAL_HOST = /^(["'`])(127\.0\.0\.1|::1|localhost)\1$/;

export type Hit = { file: string; line: number; why: string };

/// The text with its comments blanked to spaces (strings kept, lines kept where they are).
export function stripComments(text: string, blankStrings = false): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    const n = text[i + 1];
    if (c === "/" && n === "/") {
      while (i < text.length && text[i] !== "\n") { out += " "; i++; }
    } else if (c === "/" && n === "*") {
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) { out += text[i] === "\n" ? "\n" : " "; i++; }
      if (i < text.length) { out += "  "; i += 2; }
    } else if (c === '"' || c === "'" || c === "`") {
      out += c; i++;
      while (i < text.length && text[i] !== c) {
        if (text[i] === "\\") { out += blankStrings ? "  " : text[i]! + (text[i + 1] ?? ""); i += 2; continue; }
        if (c !== "`" && text[i] === "\n") break;
        out += blankStrings && text[i] !== "\n" ? " " : text[i]; i++;
      }
      if (i < text.length && text[i] === c) { out += c; i++; }
    } else { out += c; i++; }
  }
  return out;
}

/// The arguments of the call whose `(` is at `open`, split at their top level, and where its `)` is.
export function callArgs(text: string, open: number): { args: string[]; end: number } | null {
  const args: string[] = [];
  let depth = 0;
  let cur = "";
  let quote = "";
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      cur += c;
      if (c === "\\") { cur += text[++i] ?? ""; continue; }
      if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") { quote = c; cur += c; continue; }
    if (c === "(" || c === "[" || c === "{") { depth++; if (depth === 1 && c === "(") continue; }
    if (c === ")" || c === "]" || c === "}") {
      depth--;
      if (depth === 0) { if (cur.trim() !== "") args.push(cur.trim()); return { args, end: i }; }
    }
    if (c === "," && depth === 1) { args.push(cur.trim()); cur = ""; continue; }
    cur += c;
  }
  return null;
}

const short = (args: string[]) => { const s = args.join(", ").replace(/\s+/g, " "); return s.length > 80 ? `${s.slice(0, 77)}...` : s; };
const lineAt = (text: string, at: number) => text.slice(0, at).split("\n").length;
const rawLine = (raw: string, line: number) => raw.split("\n")[line - 1] ?? "";

/// The value of `key` among an object literal's top-level properties, "" for a shorthand one, undefined without it.
export function prop(obj: string, key: string): string | undefined {
  const inner = callArgs(`(${obj.trim().slice(1, -1)})`, 0)?.args ?? [];
  for (const p of inner) {
    if (p === key) return "";
    const m = new RegExp(`^["']?${key}["']?\\s*:\\s*([\\s\\S]*)$`).exec(p);
    if (m) return m[1]!.trim();
  }
  return undefined;
}

const isFunction = (arg: string, declared: Set<string>) =>
  /^(async\b|function\b)/.test(arg) || /^(\([^()]*\)|[\w$]+)\s*(:\s*[^=]+)?=>/.test(arg) || declared.has(arg);

/// Names the file declares as functions (`function f`, `const f = (…) =>`, `const f = async x =>`).
function functionsOf(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/\bfunction\s+([\w$]+)/g)) out.add(m[1]!);
  for (const m of text.matchAll(/\b(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^()]*\)|[\w$]+)\s*(?::[^=]+)?=>/g)) out.add(m[1]!);
  return out;
}

/// Why an object of listen options is not this machine's own, or null when it is.
function objectHost(obj: string): string | null {
  if (prop(obj, "fd") !== undefined || prop(obj, "path") !== undefined || prop(obj, "handle") !== undefined) return null;
  const host = prop(obj, "host");
  if (host === undefined) return "no host: every interface";
  if (!LOCAL_HOST.test(host)) return `host ${host} is not the literal 127.0.0.1, ::1 or localhost`;
  return null;
}

/// Why a host argument (after a port) is not this machine's own, or null.
function hostArg(host: string | undefined, declared: Set<string>): string | null {
  if (host === undefined || isFunction(host, declared)) return "no host: every interface";
  if (!LOCAL_HOST.test(host)) return `host ${host} is not the literal 127.0.0.1, ::1 or localhost`;
  return null;
}

/// A Unix socket's path as the first argument: a string not all digits, a name ending in path, or said on its line.
const pathArg = (arg: string, line: string) =>
  (/^(["'`])[^"'`]*\1$/.test(arg) && !/^(["'`])\d+\1$/.test(arg)) || /(^|[.\s])([\w$]*[pP]ath)$/.test(arg) || /\/\/\s*path:/.test(line);

const LISTEN_METHOD = /^\s*(?:(?:public|private|protected|async|static)\s+)*listen\s*\(/m;

/// The classes a source declares with a `listen(` method of their own (whose calls inside are read where they are).
export function listenClasses(raw: string): string[] {
  const code = stripComments(raw, true);
  const out: string[] = [];
  for (const m of code.matchAll(/\bclass\s+([\w$]+)[^{]*\{/g)) {
    let depth = 0;
    let end = m.index! + m[0].length - 1;
    for (; end < code.length; end++) {
      if (code[end] === "{") depth++;
      else if (code[end] === "}" && --depth === 0) break;
    }
    if (LISTEN_METHOD.test(code.slice(m.index! + m[0].length, end))) out.push(m[1]!);
  }
  return out;
}

export function scanTs(file: string, raw: string, ownClasses: ReadonlySet<string> = new Set()): Hit[] {
  const text = stripComments(raw);
  const code = stripComments(raw, true); // where calls are: not inside a string
  const hits: Hit[] = [];
  const declared = functionsOf(code);
  const ownListen = LISTEN_METHOD.test(code);
  const ofOwn = new Set<string>(); // names the file gives an object of such a class
  for (const m of code.matchAll(/(?:\.#?|\b)([\w$]+)\s*=\s*new\s+([\w$]+)\s*[(<]/g)) if (ownClasses.has(m[2]!)) ofOwn.add(m[1]!);
  for (const m of code.matchAll(/(\b[\w$]+|\))\s*\.\s*listen\s*\(/g)) {
    const open = m.index! + m[0].length - 1;
    const call = callArgs(text, open);
    if (!call) continue;
    const line = lineAt(text, m.index! + m[0].indexOf("listen"));
    const at = (why: string) => hits.push({ file, line, why: `.listen(${short(call.args)}): ${why}` });
    const [first, second] = call.args;
    if ((m[1] === "this" && ownListen) || ofOwn.has(m[1]!)) continue;
    if (first === undefined) { at("no host: every interface"); continue; }
    if (isFunction(first, declared)) continue;
    if (first.startsWith("{")) { const why = objectHost(first); if (why) at(why); continue; }
    if (call.args.length === 1 && /^[\w$.]+$/.test(first) && !/^\d+$/.test(first) && !/port|opts|options|addr|host|config|listen/i.test(first) && !/[pP]ath$/.test(first)) {
      // `cloud.listen(look)`: a callback the file got from elsewhere (an event's); a port or options are named so.
      continue;
    }
    if (pathArg(first, rawLine(raw, line))) continue;
    const why = hostArg(second, declared);
    if (why) at(why);
  }
  for (const m of code.matchAll(/new\s+(?:[\w$]+\.)?(?:WebSocketServer|Server)\s*\(/g)) {
    if (!/WebSocketServer|WebSocket\.Server|ws\.Server/.test(m[0]) && !/\bWebSocket\s*\.\s*Server\s*\($/.test(text.slice(Math.max(0, m.index! - 2), m.index! + m[0].length))) continue;
    const call = callArgs(text, m.index! + m[0].length - 1);
    if (!call) continue;
    const line = lineAt(text, m.index!);
    const [opts] = call.args;
    if (!opts?.startsWith("{")) { hits.push({ file, line, why: `${m[0].trim()}${opts ?? ""}): options not read: say noServer, server or a local host` }); continue; }
    if (prop(opts, "noServer") === "true" || prop(opts, "server") !== undefined) continue;
    if (prop(opts, "port") === undefined && prop(opts, "host") === undefined) continue;
    const why = objectHost(opts);
    if (why) hits.push({ file, line, why: `WebSocketServer(${opts}): ${why}` });
  }
  if (/from\s+["'](node:)?dgram["']|require\(\s*["'](node:)?dgram["']\s*\)/.test(text)) {
    for (const m of code.matchAll(/(\b[\w$]+|\))\s*\.\s*bind\s*\(/g)) {
      const call = callArgs(text, m.index! + m[0].length - 1);
      if (!call) continue;
      const line = lineAt(text, m.index! + m[0].indexOf("bind"));
      if (/\/\/\s*local-discovery:\s*\S/.test(rawLine(raw, line))) continue;
      const [first, second] = call.args;
      let why: string | null;
      if (first === undefined) why = "no address: every interface";
      else if (first.startsWith("{")) why = prop(first, "fd") !== undefined ? null : (prop(first, "address") === undefined ? "no address: every interface" : LOCAL_HOST.test(prop(first, "address")!) ? null : `address ${prop(first, "address")} is not a loopback literal`);
      else why = hostArg(second, declared);
      if (why) hits.push({ file, line, why: `UDP .bind(${short(call.args)}): ${why} (an outward LAN discovery says local-discovery: on its line)` });
    }
  }
  return hits;
}

/// The Rust text with each `#[cfg(test)] mod … { … }` blanked (lines kept).
export function withoutTestMods(text: string): string {
  let out = text;
  for (const m of text.matchAll(/#\[cfg\((?![^\]]*not\(test)[^\]]*\btest\b[^\]]*\)\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*\{/g)) {
    let depth = 0;
    let end = m.index! + m[0].length - 1;
    for (; end < text.length; end++) {
      if (text[end] === "{") depth++;
      else if (text[end] === "}" && --depth === 0) break;
    }
    out = out.slice(0, m.index!) + text.slice(m.index!, end + 1).replace(/[^\n]/g, " ") + out.slice(end + 1);
  }
  return out;
}

const RUST_LOCAL = /^\(?\s*("(127\.0\.0\.1|\[::1\]|::1|localhost)[":]|(std::net::)?(Ipv4Addr|Ipv6Addr)::LOCALHOST\b|(std::net::)?IpAddr::(V4|V6)\((std::net::)?(Ipv4Addr|Ipv6Addr)::LOCALHOST\))/;

export function scanRust(file: string, raw: string): Hit[] {
  const text = withoutTestMods(stripComments(raw));
  const hits: Hit[] = [];
  for (const m of text.matchAll(/\b(TcpListener|UdpSocket)\s*::\s*bind\s*\(/g)) {
    const call = callArgs(text, m.index! + m[0].length - 1);
    if (!call) continue;
    const [addr] = call.args;
    if (addr !== undefined && RUST_LOCAL.test(addr)) continue;
    hits.push({ file, line: lineAt(text, m.index!), why: `${m[1]}::bind(${short(call.args)}): not a loopback literal` });
  }
  return hits;
}

export function scanOther(file: string, raw: string): Hit[] {
  const text = stripComments(raw);
  const hits: Hit[] = [];
  text.split("\n").forEach((l, i) => {
    if (/(^|[^\w.$])bind\s*\(/.test(l) && !/sockaddr_un/.test(l)) hits.push({ file, line: i + 1, why: "bind( without sockaddr_un on its line" });
  });
  return hits;
}

export function scanFile(file: string, raw: string, ownClasses: ReadonlySet<string> = new Set()): Hit[] {
  if (/\.(ts|tsx|js|mjs|cjs)$/.test(file)) return scanTs(file, raw, ownClasses);
  if (file.endsWith(".rs")) return scanRust(file, raw);
  if (/\.(swift|c|h|m|mm|cc|cpp)$/.test(file)) return scanOther(file, raw);
  return [];
}

/// Tunnels into a station, as words (a file's whitespace made one space first, so a name split across lines is one).
export const TUNNEL = /\b(tailcat|ngrok|cloudflared|localtunnel|trycloudflare|tailscale (funnel|serve)|bore\.pub|bore (local|server)|ekzhang\/bore|serveo|frp[cs]?|fatedier|localhost\.run|pinggy|zrok|tunnelmole|loophole\.cloud|telebit|playit\.gg)\b/i;

const TUNNEL_WORD = /tailcat|ngrok|cloudflared|localtunnel|trycloudflare|tailscale|bore|serveo|frp|fatedier|localhost\.run|pinggy|zrok|tunnelmole|loophole|telebit|playit/i;

export function scanTunnels(file: string, raw: string): Hit[] {
  // One space for each run of whitespace, and of a comment's leaders where a line breaks (`//`, `#`, `*`), each kept
  // character's place in the file beside it.
  if (!TUNNEL_WORD.test(raw)) return [];
  let flat = "";
  const at: number[] = [];
  for (const m of raw.matchAll(/\s*\n\s*(?:(?:\/\/+|#+|\*+)(?=\s))?\s*|\s+|[^\s]/g)) {
    flat += /^\s|^$/.test(m[0]) || m[0].includes("\n") ? " " : m[0];
    at.push(m.index!);
  }
  const hits: Hit[] = [];
  for (const m of flat.matchAll(new RegExp(TUNNEL.source, "gi"))) hits.push({ file, line: lineAt(raw, at[m.index!]!), why: `names a tunnel: ${m[0]}` });
  return hits;
}

const isTest = (f: string) => /(^|\/)tests\//.test(f) || /\.test\./.test(f);

if (import.meta.main) {
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const files = execFileSync("git", ["ls-files", "-z", "--", ...ROOTS], { cwd: root, encoding: "utf8" }).split("\0").filter((f) => f !== "" && !isTest(f));
  const hits: Hit[] = [];
  const sources = files.filter((f) => /\.(ts|tsx|js|mjs|cjs|rs|swift|c|h|m|mm|cc|cpp)$/.test(f)).map((f) => [f, readFileSync(join(root, f), "utf8")] as const);
  const ownClasses = new Set(sources.filter(([f]) => /\.(ts|tsx|js|mjs|cjs)$/.test(f)).flatMap(([, raw]) => listenClasses(raw)));
  for (const [f, raw] of sources) hits.push(...scanFile(f, raw, ownClasses), ...scanTunnels(f, raw));
  for (const h of hits) console.log(`${h.file}:${h.line}: ${h.why}`);
  if (hits.length > 0) {
    console.log("A station listens on this machine only (the root AGENTS.md, No way into a station from outside): bind 127.0.0.1, a Unix socket or the launcher's fd, and name no tunnel.");
    process.exit(1);
  }
}
