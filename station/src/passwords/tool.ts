// Agent MCP tools for the person's password managers (1Password, Bitwarden, or typed in on the card):
// `password_use`, `password_save`, `password_run`, `password_cancel`. Kept separate from the built-in vault tools.
import type { Tool } from "../tools/mcp.ts";
import type { Passwords, SavePasswordFieldParam, SavePasswordGrantParam } from "./passwords.ts";

const text = (args: Record<string, unknown>, key: string): string => (typeof args[key] === "string" ? (args[key] as string) : "");

export const PASSWORD_USE_DESCRIPTION =
  "Request approval via card to use an item from the person's password manager: their device answers it from 1Password, the Bitwarden plugin, or a value typed in once on the card. Give name and/or uri and reason. Non-blocking: you are notified once approved on their device (gives a grant id for password_run).";

export const PASSWORD_SAVE_DESCRIPTION =
  "Request approval via card to save a credential to the person's password manager (e.g. Bitwarden) on their device. Prefer command or path over value; omit all three for them to type on the card. Optional grant requests an immediate password_run grant. Non-blocking.";

export const PASSWORD_RUN_DESCRIPTION =
  "Run a shell command (sh -c, in your workspace) with a password_use or password_save grant. Proxy swaps placeholder (env / STILLFAIL_SECRET) on granted HTTPS hosts only; ssh sets SSH_AUTH_SOCK; env sets the variable; logins set STILLFAIL_USERNAME. Output redacts secret values.";

export const PASSWORD_CANCEL_DESCRIPTION =
  "Withdraw an undecided password_use or password_save request of this chat when no longer needed, closing its card.";

export function passwordTools(passwords: Passwords, workspace: (session: string) => string | null): Tool[] {
  return [
    {
      name: "password_use",
      description: PASSWORD_USE_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Item name to look up in the person's password manager." },
          uri: { type: "string", description: "URL or hostname to match in the password manager." },
          kind: { type: "string", enum: ["token", "login", "ssh_key"], description: "Optional credential kind expected from the matched item." },
          reason: { type: "string", description: "Why you need it, for the person deciding, in their language." },
          command: { type: "string", description: "The exact command you will run with it, shown on the card." },
          mode: { type: "string", enum: ["proxy", "ssh", "env", "file"], description: "Delivery mode; prefer proxy when hosts are known." },
          hosts: { type: "array", items: { type: "string" }, description: "For proxy: allowed HTTPS hosts." },
          env: { type: "string", description: "Optional env var name for the secret or placeholder." },
          timeout: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["idle", "fixed"] },
              seconds: { type: "integer", minimum: 60, maximum: 2592000, multipleOf: 60 },
            },
            required: ["kind", "seconds"],
            additionalProperties: false,
            description: "Requested grant timeout (default idle 1 hour, max 30 days).",
          },
          person: { type: "string", description: "Approver email in this chat. Default: chat starter." },
        },
        required: ["reason"],
        additionalProperties: false,
      },
      run: (key, args) =>
        passwords.ask(key, {
          ...(text(args, "name").trim() ? { name: text(args, "name").trim() } : {}),
          ...(text(args, "uri").trim() ? { uri: text(args, "uri").trim() } : {}),
          ...(text(args, "kind").trim() ? { kind: text(args, "kind").trim() } : {}),
          reason: text(args, "reason"),
          ...(text(args, "command") ? { command: text(args, "command") } : {}),
          ...(text(args, "mode") ? { mode: text(args, "mode") } : {}),
          ...(Array.isArray(args.hosts) ? { hosts: args.hosts.filter((h): h is string => typeof h === "string").map((h) => h.trim().toLowerCase()) } : {}),
          ...(text(args, "env").trim() ? { env: text(args, "env").trim() } : {}),
          ...(args.timeout && typeof args.timeout === "object" ? { timeout: args.timeout as { kind: "idle" | "fixed"; seconds: number } } : {}),
          ...(text(args, "person").trim() ? { person: text(args, "person").trim() } : {}),
        }),
    },
    {
      name: "password_save",
      description: PASSWORD_SAVE_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Item name." },
          kind: { type: "string", enum: ["token", "login", "ssh_key", "note"], description: "Credential kind." },
          reason: { type: "string", description: "Why to save it, in their language." },
          value: { type: "string", description: "Secret value if already held." },
          command: { type: "string", description: "Command printing the secret to stdout." },
          path: { type: "string", description: "Local file path (<=64 KB)." },
          username: { type: "string", description: "Username (login)." },
          uri: { type: "string", description: "URL or host." },
          public_key: { type: "string", description: "SSH public key." },
          notes: { type: "string", description: "Notes (or body for note)." },
          folder: { type: "string", description: "Folder hint." },
          fields: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                value: { type: "string" },
                hidden: { type: "boolean" },
              },
              required: ["name"],
              additionalProperties: false,
            },
            description: "Custom fields.",
          },
          grant: {
            type: "object",
            properties: {
              mode: { type: "string", enum: ["proxy", "ssh", "env", "file"] },
              hosts: { type: "array", items: { type: "string" } },
              env: { type: "string" },
              command: { type: "string" },
              timeout: {
                type: "object",
                properties: {
                  kind: { type: "string", enum: ["idle", "fixed"] },
                  seconds: { type: "integer", minimum: 60, maximum: 2592000, multipleOf: 60 },
                },
                required: ["kind", "seconds"],
                additionalProperties: false,
              },
            },
            additionalProperties: false,
            description: "Immediate grant for password_run.",
          },
          person: { type: "string", description: "Approver email (default: chat starter)." },
        },
        required: ["name", "kind", "reason"],
        additionalProperties: false,
      },
      run: (key, args) => {
        const home = workspace(key);
        if (home === null) throw new Error("unknown session");
        const fields: SavePasswordFieldParam[] | undefined = Array.isArray(args.fields)
          ? (args.fields as SavePasswordFieldParam[])
          : undefined;
        const grant: SavePasswordGrantParam | undefined =
          args.grant && typeof args.grant === "object" ? (args.grant as SavePasswordGrantParam) : undefined;
        return passwords.save(key, {
          name: text(args, "name"),
          kind: text(args, "kind"),
          reason: text(args, "reason"),
          ...(typeof args.value === "string" ? { value: args.value } : {}),
          ...(text(args, "command").trim() ? { command: text(args, "command") } : {}),
          ...(text(args, "path").trim() ? { path: text(args, "path") } : {}),
          ...(text(args, "username").trim() ? { username: text(args, "username") } : {}),
          ...(text(args, "uri").trim() ? { uri: text(args, "uri") } : {}),
          ...(text(args, "public_key").trim() ? { public_key: text(args, "public_key") } : {}),
          ...(typeof args.notes === "string" ? { notes: args.notes } : {}),
          ...(text(args, "folder").trim() ? { folder: text(args, "folder") } : {}),
          ...(fields ? { fields } : {}),
          ...(grant ? { grant } : {}),
          ...(text(args, "person").trim() ? { person: text(args, "person") } : {}),
          workspace: home,
        });
      },
    },
    {
      name: "password_run",
      description: PASSWORD_RUN_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          grant: { type: "string", description: "The grant id (p_…) from password_use or password_save approval." },
          command: { type: "string", description: "Shell command to run (sh -c)." },
          env: { type: "string", description: "Optional env var name for the secret or placeholder." },
          cwd: { type: "string", description: "Working directory inside your workspace (default workspace root)." },
          timeout: { type: "integer", minimum: 1, maximum: 3600, description: "Command timeout in seconds (default 600)." },
        },
        required: ["grant", "command"],
        additionalProperties: false,
      },
      run: (key, args) => {
        const home = workspace(key);
        if (home === null) throw new Error("unknown session");
        return passwords.run(key, {
          grant: text(args, "grant"),
          command: text(args, "command"),
          ...(text(args, "env").trim() ? { env: text(args, "env").trim() } : {}),
          ...(text(args, "cwd").trim() ? { cwd: text(args, "cwd").trim() } : {}),
          ...(typeof args.timeout === "number" ? { timeout: args.timeout } : {}),
          workspace: home,
        });
      },
    },
    {
      name: "password_cancel",
      description: PASSWORD_CANCEL_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          request: { type: "string", description: "The pending request id (p_…) from password_use or password_save." },
        },
        required: ["request"],
        additionalProperties: false,
      },
      run: async (key, args) => passwords.cancel(key, text(args, "request")),
    },
  ];
}
