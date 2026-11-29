// Station-side human-friendly adapter for `secret_once` cards.
// Parses `fetch_command` to derive a display icon, source name, and item label
// so client apps render clear, human-friendly approval cards without any vendor-specific logic.

export interface OnceDisplay {
  /// MBUI Lucide icon name: "shield-check" (password manager), "key" (keychain/manual), "terminal" (custom command).
  icon: "shield-check" | "key" | "terminal";
  /// Human-friendly source name (e.g. "1Password", "Bitwarden", "pass", "gopass", "KeePassXC", "keychain", or "").
  source: string;
  /// Human-friendly secret/item label extracted from `fetch_command` (or "").
  item: string;
}

/// Minimal POSIX-like shell tokenizer for display extraction (handles single/double quotes and backslash escapes).
function splitShellArgs(cmd: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inTok = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && i + 1 < cmd.length) cur += cmd[++i];
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inTok = true;
      continue;
    }
    if (ch === "\\" && i + 1 < cmd.length) {
      cur += cmd[++i];
      inTok = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inTok) {
        out.push(cur);
        cur = "";
        inTok = false;
      }
      continue;
    }
    if (ch === "|" || ch === ";" || ch === "&") {
      if (inTok) out.push(cur);
      break;
    }
    cur += ch;
    inTok = true;
  }
  if (inTok) out.push(cur);
  return out;
}

function baseName(p: string): string {
  const idx = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return idx >= 0 ? p.slice(idx + 1) : p;
}

function skipEnvPrefix(tokens: string[]): string[] {
  let i = 0;
  if (tokens[i] === "env") i++;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++;
  return tokens.slice(i);
}

function formatOpUri(uri: string): string {
  if (!uri.startsWith("op://")) return uri;
  const parts = uri.slice(5).split("/").filter((s) => s.length > 0);
  // op://Vault/Item/field -> "Item / field"; op://Vault/Item -> "Item"
  if (parts.length >= 3) return `${parts[1]} / ${parts.slice(2).join(" / ")}`;
  if (parts.length === 2) return parts[1];
  return parts[0] ?? "";
}

function firstPositional(args: string[], flagsWithVal: Set<string>): string {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") return args[i + 1] ?? "";
    if (a.startsWith("-")) {
      if (flagsWithVal.has(a)) i++;
      continue;
    }
    return a;
  }
  return "";
}

function flagValue(args: string[], flags: Set<string>): string {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (flags.has(a) && i + 1 < args.length) return args[i + 1];
    for (const f of flags) {
      if (a.startsWith(`${f}=`)) return a.slice(f.length + 1);
    }
  }
  return "";
}

export function describeOnceSource(fetchCommand?: string): OnceDisplay {
  const raw = (fetchCommand ?? "").trim();
  if (!raw) return { icon: "key", source: "", item: "" };
  const tokens = skipEnvPrefix(splitShellArgs(raw));
  if (tokens.length === 0) return { icon: "terminal", source: "", item: "" };
  const bin = baseName(tokens[0]).toLowerCase();
  const rest = tokens.slice(1);

  if (bin === "op" || bin === "op.exe") {
    const sub = rest[0]?.toLowerCase() ?? "";
    if (sub === "read") {
      const target = firstPositional(rest.slice(1), new Set(["-o", "--out-file", "--account", "--session", "--config"]));
      return { icon: "shield-check", source: "1Password", item: formatOpUri(target) };
    }
    if (sub === "item" && rest[1]?.toLowerCase() === "get") {
      const target = firstPositional(rest.slice(2), new Set(["--vault", "--fields", "--format", "--account", "--session"]));
      return { icon: "shield-check", source: "1Password", item: target };
    }
    return { icon: "shield-check", source: "1Password", item: "" };
  }

  if (bin === "bw" || bin === "bw.exe") {
    const sub = rest[0]?.toLowerCase() ?? "";
    if (sub === "get" && rest.length >= 3) {
      const target = firstPositional(rest.slice(2), new Set(["--session", "--itemid", "--organizationid"]));
      return { icon: "shield-check", source: "Bitwarden", item: target };
    }
    return { icon: "shield-check", source: "Bitwarden", item: "" };
  }

  if (bin === "pass") {
    const args = rest[0]?.toLowerCase() === "show" ? rest.slice(1) : rest;
    const target = firstPositional(args, new Set(["-c", "--clip", "-q", "--qrcode"]));
    return { icon: "shield-check", source: "pass", item: target };
  }

  if (bin === "gopass") {
    const args = rest[0]?.toLowerCase() === "show" ? rest.slice(1) : rest;
    const target = firstPositional(args, new Set(["-f", "--force"]));
    return { icon: "shield-check", source: "gopass", item: target };
  }

  if (bin === "security") {
    const sub = rest[0]?.toLowerCase() ?? "";
    if (sub === "find-generic-password" || sub === "find-internet-password") {
      const svc = flagValue(rest.slice(1), new Set(["-s", "-l", "-a"]));
      return { icon: "key", source: "keychain", item: svc };
    }
    return { icon: "key", source: "keychain", item: "" };
  }

  if (bin === "keepassxc-cli") {
    const sub = rest[0]?.toLowerCase() ?? "";
    if (sub === "show") {
      const pos: string[] = [];
      const fval = new Set(["-k", "--key-file", "-a", "--attributes"]);
      for (let i = 1; i < rest.length; i++) {
        if (rest[i].startsWith("-")) {
          if (fval.has(rest[i])) i++;
          continue;
        }
        pos.push(rest[i]);
      }
      return { icon: "shield-check", source: "KeePassXC", item: pos[1] ?? pos[0] ?? "" };
    }
    return { icon: "shield-check", source: "KeePassXC", item: "" };
  }

  return { icon: "terminal", source: "", item: "" };
}
