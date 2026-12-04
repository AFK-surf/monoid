// Persistent state per WeChat iLink connect, kept in <data>/weixin-state.json:
// - `cursor`: the `get_updates_buf` sync cursor persisted across restarts
// - `contextTokens`: latest `context_token` per `from_user_id` (required verbatim on outbound replies)
// - `threads`: active conversation threadTs per `from_user_id` (defaults to `from_user_id` so `<user>/<user>` works)
import { readFileSync } from "node:fs";
import { PrivateFile } from "../ops/files.ts";
import { log } from "../ops/log.ts";

type ConnectState = {
  cursor?: string;
  contextTokens?: Record<string, string>;
  threads?: Record<string, string>;
};

type Kept = Record<string, ConnectState>;

export class WeixinState {
  readonly path: string;
  private readonly file: PrivateFile;
  private kept: Kept = {};

  constructor(path: string) {
    this.path = path;
    this.file = new PrivateFile(path);
    try {
      const v = JSON.parse(readFileSync(path, "utf8")); // sync: read once, before the station serves
      if (v !== null && typeof v === "object" && !Array.isArray(v)) this.kept = v;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        log.warn("weixin", "weixin state file unreadable; starting empty", { error: (error as Error).message });
      }
    }
  }

  private of(connect: string): Required<ConnectState> {
    const at = (this.kept[connect] ??= {});
    at.cursor ??= "";
    at.contextTokens ??= {};
    at.threads ??= {};
    return at as Required<ConnectState>;
  }

  private save() {
    this.file.write(JSON.stringify(this.kept)).catch((error) => {
      log.warn("weixin", "weixin state not kept", { error: (error as Error).message });
    });
  }

  /// Resolves once all pending writes have completed.
  written(): Promise<void> {
    return this.file.written();
  }

  cursor(connect: string): string {
    return this.kept[connect]?.cursor ?? "";
  }

  setCursor(connect: string, cursor: string) {
    if (cursor === "") return;
    const at = this.of(connect);
    if (at.cursor === cursor) return;
    at.cursor = cursor;
    this.save();
  }

  contextToken(connect: string, userId: string): string | undefined {
    return this.kept[connect]?.contextTokens?.[userId];
  }

  setContextToken(connect: string, userId: string, token: string) {
    if (userId === "" || token === "") return;
    const at = this.of(connect);
    if (at.contextTokens[userId] === token) return;
    at.contextTokens[userId] = token;
    this.save();
  }

  threadOf(connect: string, userId: string): string {
    return this.kept[connect]?.threads?.[userId] ?? userId;
  }

  setThread(connect: string, userId: string, threadTs: string) {
    if (userId === "" || threadTs === "") return;
    const at = this.of(connect);
    if (at.threads[userId] === threadTs) return;
    at.threads[userId] = threadTs;
    this.save();
  }

  /// Drop state when a connect is removed or rebound to a different WeChat bot account.
  drop(connect: string) {
    if (!(connect in this.kept)) return;
    delete this.kept[connect];
    this.save();
  }
}
