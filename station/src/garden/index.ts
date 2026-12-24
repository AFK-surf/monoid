// Workspace-level Monoid Garden consumer on the station: reconciles dynamic `garden` MCP mounts
// (`ManagedMcp.setDynamicServer` / `clearDynamicServer`) and per-workspace `<data>/garden/<hash>.gitconfig`
// include files from `cloud.json` state, and formats the single-line agent prompt hint.
import { createHash } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CloudGarden, CloudState } from "../cloud/state.ts";
import { wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import type { DynamicMcpSpec } from "../tools/managed-mcp.ts";

export type GardenPromptInfo = Pick<CloudGarden, "origin" | "tenant_slug" | "handle">;

export type GardenMcpTarget = {
  setDynamicServer(sourceKey: string, spec: DynamicMcpSpec): Promise<void>;
  clearDynamicServer(sourceKey: string): Promise<void>;
};

const VALID_TOKEN_RE = /^[\x21-\x7e]{1,2048}$/;
const CONTROL_OR_LINEBREAK_RE = /[\x00-\x1f\x7f\r\n]/;

/** Validates and normalizes a Garden origin (`https://` or loopback `http://`, bare origin only, no quotes/brackets/whitespace). */
export function validGardenOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > 512 || /[\s"'[\]\\]/.test(trimmed) || CONTROL_OR_LINEBREAK_RE.test(trimmed)) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  const host = url.hostname;
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return null;
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) return null;
  const normalized = url.origin;
  if (/[\s"'[\]\\]/.test(normalized) || CONTROL_OR_LINEBREAK_RE.test(normalized)) return null;
  return normalized;
}

/** Validates a Garden bearer token: non-empty printable ASCII with no whitespace or line breaks. */
export function validGardenToken(raw: unknown): raw is string {
  return typeof raw === "string" && VALID_TOKEN_RE.test(raw);
}

/** Validates a single-line Garden metadata field (`tenant_slug`, `handle`). */
export function validGardenLabel(raw: unknown): raw is string {
  return typeof raw === "string" && raw.length > 0 && raw.length <= 256 && !CONTROL_OR_LINEBREAK_RE.test(raw);
}

/** Parses and validates a raw Garden binding object; returns null if malformed. */
export function parseCloudGarden(raw: unknown): CloudGarden | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const origin = validGardenOrigin(obj.origin);
  if (origin === null || !validGardenLabel(obj.tenant_slug) || !validGardenLabel(obj.handle) || !validGardenToken(obj.token)) {
    return null;
  }
  const bucket = parseGardenBucket(obj.bucket);
  return { origin, tenant_slug: obj.tenant_slug, handle: obj.handle, token: obj.token, ...(bucket !== null ? { bucket } : {}) };
}

/** The granted Drive bucket; a malformed one is none (chats' files stay here), never a refusal of the binding. */
function parseGardenBucket(raw: unknown): CloudGarden["bucket"] | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { id, prefix } = raw as Record<string, unknown>;
  if (!validGardenLabel(id)) return null;
  if (prefix === undefined) return { id };
  if (typeof prefix !== "string" || prefix === "" || Buffer.byteLength(prefix) > 512 || CONTROL_OR_LINEBREAK_RE.test(prefix)) return null;
  return { id, prefix };
}

/** Directory holding per-workspace Garden gitconfig include files (`<data>/garden`). */
export function gardenDir(data: string): string {
  return join(data, "garden");
}

/** Stable filename (`<sha256(ws).slice(0,32)>.gitconfig`) for a workspace's Garden gitconfig include. */
export function gardenGitconfigName(workspace: string): string {
  const hash = createHash("sha256").update(workspace).digest("hex").slice(0, 32);
  return `${hash}.gitconfig`;
}

/** Absolute path of a workspace's Garden gitconfig include file (`<data>/garden/<hash>.gitconfig`). */
export function gardenGitconfigPath(data: string, workspace: string): string {
  return join(gardenDir(data), gardenGitconfigName(workspace));
}

/** Builds the exact gitconfig include file contents for a validated `(origin, token)` pair, or null if invalid. */
export function gardenGitconfigContent(origin: string, token: string): string | null {
  const cleanOrigin = validGardenOrigin(origin);
  if (cleanOrigin === null || !validGardenToken(token)) return null;
  return `[http "${cleanOrigin}/"]\n\textraheader = Authorization: Bearer ${token}\n`;
}

/** Single-line system prompt hint appended when a session's workspace has a Garden binding. */
export function gardenPromptLine(garden: GardenPromptInfo): string {
  return `Monoid Garden is connected at ${garden.origin} (workspace ${garden.tenant_slug}, agent ${garden.handle}): use the sf-garden MCP tools directly; git and git-lfs are authenticated for ${garden.origin} with this agent's current permissions; fetch ${garden.origin}/SKILL.md when you need full Garden workflows.`;
}

/** Extracts active full-workspace Garden bindings from `CloudState` (ignoring rigs and oneway nodes). */
export function activeGardenBindings(state: CloudState | null): Map<string, CloudGarden> {
  const out = new Map<string, CloudGarden>();
  if (state === null || state.removed_at !== undefined) return out;
  if (
    state.workspace &&
    state.rig === undefined &&
    (state as { access?: string }).access !== "oneway" &&
    state.garden !== undefined
  ) {
    const g = parseCloudGarden(state.garden);
    if (g !== null) out.set(state.workspace, g);
  }
  for (const j of state.joined ?? []) {
    if (
      j.workspace &&
      j.rig === undefined &&
      (j as { access?: string }).access !== "oneway" &&
      j.garden !== undefined
    ) {
      const g = parseCloudGarden(j.garden);
      if (g !== null) out.set(j.workspace, g);
    }
  }
  return out;
}

export type GardenChatSyncTarget = {
  syncBindings(homeWs: string, bindings: ReadonlyMap<string, CloudGarden>, pageBase?: (ws: string) => string): void;
};

/** Reconciles `<data>/garden/*.gitconfig` files and `ManagedMcp` dynamic `garden:<ws>` servers from `CloudState`. */
export class GardenSync {
  readonly #data: string;
  readonly #mcp: GardenMcpTarget | null;
  readonly #chatSync: GardenChatSyncTarget | null;
  readonly #pageBase: (ws: string) => string;
  readonly #applied = new Map<string, string>();
  #chain: Promise<void> = Promise.resolve();

  constructor(data: string, mcp: GardenMcpTarget | null = null, chatSync: GardenChatSyncTarget | null = null, pageBase: (ws: string) => string = () => "") {
    this.#data = data;
    this.#mcp = mcp;
    this.#chatSync = chatSync;
    this.#pageBase = pageBase;
  }

  /** Serialized, idempotent reconciliation called at startup and on every `Cloud` state change. */
  sync(state: CloudState | null): Promise<void> {
    // Forward active bindings synchronously so disconnects abort in-flight HTTP immediately
    // without waiting behind gitconfig I/O or MCP reconnects queued on #chain.
    this.#chatSync?.syncBindings(state?.workspace ?? "", activeGardenBindings(state), this.#pageBase);
    const next = this.#chain.then(() => this.#reconcile(state));
    this.#chain = next.catch(() => {});
    return next;
  }

  async #reconcile(state: CloudState | null): Promise<void> {
    const active = activeGardenBindings(state);
    const dir = gardenDir(this.#data);
    const keepFiles = new Set<string>();

    // 1. Write / update active `.gitconfig` files atomically (0700 dir, 0600 file).
    if (active.size > 0) {
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await chmod(dir, 0o700).catch(() => {});
      } catch (error) {
        log.warn("garden", "could not create garden dir", { dir, error: (error as Error).message });
      }
    }

    for (const [ws, g] of active) {
      const content = gardenGitconfigContent(g.origin, g.token);
      if (content === null) continue;
      const name = gardenGitconfigName(ws);
      keepFiles.add(name);
      const file = join(dir, name);
      try {
        const existing = await readFile(file, "utf8").catch(() => null);
        if (existing !== content) {
          const tmp = `${file}.${process.pid}.${wall.now()}.tmp`;
          await writeFile(tmp, content, { mode: 0o600 });
          await chmod(tmp, 0o600).catch(() => {});
          await rename(tmp, file);
        }
      } catch (error) {
        log.warn("garden", "could not write garden gitconfig", { workspace: ws, error: (error as Error).message });
      }
    }

    // 2. Remove stale/orphaned `.gitconfig` files from `<data>/garden`.
    const entries = await readdir(dir).catch(() => [] as string[]);
    for (const entry of entries) {
      if (entry.endsWith(".gitconfig") && !keepFiles.has(entry)) {
        await rm(join(dir, entry), { force: true }).catch(() => {});
      }
    }

    // 3. Reconcile ManagedMcp dynamic servers (`garden:<ws>`).
    if (this.#mcp !== null) {
      for (const [ws, g] of active) {
        const sig = `${g.origin}\0${g.token}`;
        if (this.#applied.get(ws) === sig) continue;
        const spec: DynamicMcpSpec = {
          name: "garden",
          workspace: ws,
          cfg: {
            type: "http",
            url: `${g.origin}/mcp`,
            headers: { Authorization: `Bearer ${g.token}` },
            enabled: true,
            shared: false,
          },
        };
        await this.#mcp.setDynamicServer(`garden:${ws}`, spec);
        this.#applied.set(ws, sig);
      }

      // Clear previously registered or currently known unbound workspaces (prunes any persisted snapshot).
      const toClear = new Set<string>();
      for (const ws of this.#applied.keys()) {
        if (!active.has(ws)) toClear.add(ws);
      }
      if (state !== null) {
        if (state.workspace && !active.has(state.workspace)) toClear.add(state.workspace);
        for (const j of state.joined ?? []) {
          if (j.workspace && !active.has(j.workspace)) toClear.add(j.workspace);
        }
      }
      for (const ws of toClear) {
        this.#applied.delete(ws);
        await this.#mcp.clearDynamicServer(`garden:${ws}`);
      }
    }
  }
}
