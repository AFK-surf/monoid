// The local guest API from the pages (guest/server.ts): GET says whether it is on, where it listens and its tokens (no
// hash, no token) to any member; turning it on or off, its port, making and revoking tokens are for the workspace's
// owners and admins. A token made here is answered once and never again.
import { readFile } from "node:fs/promises";
import { type Answer, type Request, error, json } from "../request.ts";
import type { Route } from "../admin.ts";
import { managesStation } from "../../mesh/credential.ts";
import type { ConfigFile } from "../../ops/config.ts";
import { wall } from "../../ops/fibers.ts";
import { checkGuestApi, guestApiOf } from "../../guest/config.ts";
import { guestRunFile } from "../../guest/server.ts";
import { GUEST_SCOPES, GuestTokenDb, GuestTokensBusy, guestView } from "../../guest/tokens.ts";

export type GuestRoutesDeps = { config: ConfigFile; data: string; changed?: () => void };

const manages = (r: Request) => managesStation(r.viewer);
const MANAGERS_ONLY = "only the workspace's owners and admins change the local guest API";
/// The guest API serves the station's home workspace: members of a workspace it only joined neither read nor change it.
const homeOnly = (r: Request) => r.viewer.home === false;
const HOME_ONLY = "the local guest API is this station's home workspace's: ask there";

/// Where it listens now, as the running station said it (`run/guest.json`); null: it does not.
async function listening(data: string): Promise<{ port: number; url: string } | null> {
  try {
    const at = JSON.parse(await readFile(guestRunFile(data), "utf8"));
    return typeof at?.port === "number" && typeof at?.url === "string" ? { port: at.port, url: at.url } : null;
  } catch {
    return null;
  }
}

function body(r: Request): Record<string, unknown> {
  const v = JSON.parse(r.body.toString("utf8") || "{}");
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("the body must be a JSON object");
  return v;
}

export const guestStatus = async (config: ConfigFile, data: string, tokens: GuestTokenDb) => ({
  ...guestApiOf(config.raw()),
  listening: await listening(data),
  scopes: GUEST_SCOPES,
  // (tokens not read are said so, never shown as none: busy a 503, anything else a 500)
  tokens: (await tokens.tokens()).map(guestView),
});

/// Another process writing the tokens now: a 503 to ask again.
const refused = (e: unknown, status = 400) => error(e instanceof GuestTokensBusy ? 503 : status, (e as Error).message);

export const routes = ({ config, data, changed }: GuestRoutesDeps): Route[] => {
  // (the tokens' own connection: the station's loop waits on no other process's write)
  const tokens = new GuestTokenDb(data, 0);
  return [
  {
    method: "GET",
    pattern: /^\/guest-api$/,
    handle: async (r: Request) => {
      if (homeOnly(r)) return error(403, HOME_ONLY);
      try {
        return json(200, JSON.stringify(await guestStatus(config, data, tokens)));
      } catch (e) {
        return refused(e, 500);
      }
    },
  },
  {
    method: "PUT",
    pattern: /^\/guest-api$/,
    handle: async (r: Request): Promise<Answer> => {
      if (homeOnly(r)) return error(403, HOME_ONLY);
      if (!manages(r)) return error(403, MANAGERS_ONLY);
      let i: Record<string, unknown>;
      try {
        i = body(r);
        for (const k of Object.keys(i)) if (k !== "enabled" && k !== "port") throw new Error(`${k}: the guest API takes enabled and port only`);
        const now = (config.raw()?.guestApi ?? {}) as Record<string, unknown>;
        const next = { ...now, ...("enabled" in i ? { enabled: i.enabled } : {}), ...("port" in i ? { port: i.port } : {}) };
        checkGuestApi(next);
        await config.updateSoon((raw) => {
          raw.guestApi = next;
        });
      } catch (e) {
        return error(400, (e as Error).message);
      }
      changed?.();
      try {
        return json(200, JSON.stringify(await guestStatus(config, data, tokens)));
      } catch (e) {
        return refused(e, 500);
      }
    },
  },
  {
    method: "POST",
    pattern: /^\/guest-api\/tokens$/,
    handle: async (r: Request): Promise<Answer> => {
      if (homeOnly(r)) return error(403, HOME_ONLY);
      if (!manages(r)) return error(403, MANAGERS_ONLY);
      try {
        const i = body(r);
        if (!r.viewer.workspace) return error(409, "this station is in no workspace yet: enroll it before making guest tokens");
        return json(201, JSON.stringify(await tokens.create(i.label, i.scope, wall.now(), r.viewer.workspace || null)));
      } catch (e) {
        return refused(e);
      }
    },
  },
  {
    method: "DELETE",
    pattern: /^\/guest-api\/tokens\/(g_[0-9a-f]{8})$/,
    handle: async (r: Request, [id]): Promise<Answer> => {
      if (homeOnly(r)) return error(403, HOME_ONLY);
      if (!manages(r)) return error(403, MANAGERS_ONLY);
      try {
        return (await tokens.revoke(id!)) ? json(200, JSON.stringify({ ok: true })) : error(404, `no guest token ${id}`);
      } catch (e) {
        return refused(e, 500);
      }
    },
  },
  ];
};
