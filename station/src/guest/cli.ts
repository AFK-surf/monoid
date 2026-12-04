// `stillfail guest …` on this machine: the local guest API's switch, port and tokens, written where the running station
// reads them (config.json, `guest-tokens.db`), which it follows without a restart. A token is printed once, as made.
import { ConfigFile } from "../ops/config.ts";
import { checkConfig } from "../accounts/check.ts";
import { wall } from "../ops/fibers.ts";
import { checkGuestApi } from "./config.ts";
import { GUEST_CLI_BUSY_MS, GUEST_WRITES_RUN_AS_USER, GuestTokenDb, guestScopeOf } from "./tokens.ts";
import { readState } from "../cloud/state.ts";
import { guestStatus } from "../api/routes/guest-api.ts";

export const GUEST_USAGE =
  "usage: stillfail guest status | enable [--port N] | disable | token create [--label NAME] [--scope guest|read|workspace] | token list | token revoke <id>\n" +
  "  read: reads the home workspace's chats and starts nothing. guest, workspace: start agents that run as this station's OS user (no OS sandbox); give them only to programs you trust as that user.";

const valueOf = (args: string[], name: string): string | undefined => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
};

/// Runs `stillfail guest <args>` (args after `guest`); its exit code (2: usage).
export async function guestCommand(args: string[], data: string, out: (line: string) => void = console.log, note: (line: string) => void = console.error): Promise<number> {
  const words = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && ["--port", "--label", "--scope", "--data"].includes(args[i - 1]!)));
  const [what, sub, id] = words;
  // (another process writing the tokens is waited for, 5 s at most)
  const tokens = new GuestTokenDb(data, GUEST_CLI_BUSY_MS);
  const config = () => {
    const c = new ConfigFile(data);
    c.check = (raw) => checkConfig(raw, data);
    return c;
  };
  const set = async (edit: Record<string, unknown>) => {
    const c = config();
    const next = { ...(c.raw()?.guestApi ?? {}), ...edit };
    checkGuestApi(next);
    await c.updateSoon((raw) => {
      raw.guestApi = next;
    });
    return c;
  };
  try {
    return await run();
  } finally {
    tokens.close();
  }
  async function run(): Promise<number> {
    switch (what) {
      case "status":
        out(JSON.stringify(await guestStatus(config(), data, tokens), null, 2));
        return 0;
      case "enable": {
        const port = valueOf(args, "--port");
        if (args.includes("--port") && (port === undefined || !/^[0-9]+$/.test(port))) return 2;
        const c = await set({ enabled: true, ...(port !== undefined ? { port: Number(port) } : {}) });
        out(JSON.stringify(await guestStatus(c, data, tokens), null, 2));
        return 0;
      }
      case "disable": {
        const c = await set({ enabled: false });
        out(JSON.stringify(await guestStatus(c, data, tokens), null, 2));
        return 0;
      }
      case "token":
        if (sub === "create") {
          // The home workspace a token is made for: a removed station has none.
          const state = readState(data);
          const home = state !== null && state.removed_at === undefined && state.workspace ? state.workspace : null;
          const made = await tokens.create(valueOf(args, "--label"), valueOf(args, "--scope"), wall.now(), home);
          if (guestScopeOf(made.scope) !== "read") note(GUEST_WRITES_RUN_AS_USER);
          out(JSON.stringify(made, null, 2));
          return 0;
        }
        if (sub === "list") {
          out(JSON.stringify((await guestStatus(config(), data, tokens)).tokens, null, 2));
          return 0;
        }
        if (sub === "revoke" && id !== undefined) {
          if (!(await tokens.revoke(id))) throw new Error(`no guest token ${id}`);
          out(JSON.stringify({ ok: true, revoked: id }));
          return 0;
        }
        return 2;
      default:
        return 2;
    }
  }
}
