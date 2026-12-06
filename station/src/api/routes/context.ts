// How the station goes on with a session whose prompt cache is over (config.json `afreshRuntimes`, else `afreshWhenCold`,
// and `afreshAbove`), unless its chat chose otherwise (sessions `afresh`, session.settings): for the runtimes switched
// on, at the estimated USD threshold a message or notice starts it afresh, told to read back what it needs. An unknown
// price does not trigger a positive threshold; zero instead means every expired cache, even when its price is unknown.
// An Antigravity CLI chat's cache is taken to be over an hour after its last call only where it is switched on.
// The overview says the settings to members; owners and admins may PUT any of them to /context/settings. A device from
// before puts `afreshWhenCold` alone: every runtime but Antigravity CLI again, the runtimes kept let go of.
import { type Answer, type Request, error, json } from "../request.ts";
import { AFRESH_RUNTIMES, afreshOn, afreshRuntimesOf, afreshThreshold, DEFAULT_AFRESH_ABOVE } from "../../../../client/core-ts/src/cache-policy.ts";
import type { Route } from "../admin.ts";
import { managesStation } from "../../mesh/credential.ts";
import type { ConfigFile } from "../../ops/config.ts";
import { tr } from "../../ops/i18n.ts";
import { log } from "../../ops/log.ts";

export type ContextDeps = { config: ConfigFile; changed?: () => void };

/// The setting as the overview says it: `afreshRuntimes` those of AFRESH_RUNTIMES switched on, `afreshWhenCold` (what
/// a core from before reads) whether any is.
export const contextView = (raw: unknown): { afreshWhenCold: boolean; afreshAbove: number; afreshRuntimes: string[] } => {
  const settings = raw as { afreshWhenCold?: unknown; afreshAbove?: unknown; afreshRuntimes?: unknown } | null;
  const on = AFRESH_RUNTIMES.filter((r) => afreshOn(r, settings?.afreshWhenCold === true, settings?.afreshRuntimes));
  const kept = afreshRuntimesOf(settings?.afreshRuntimes) !== null;
  return { afreshWhenCold: kept ? on.length > 0 : settings?.afreshWhenCold === true, afreshAbove: afreshThreshold(settings?.afreshAbove), afreshRuntimes: on };
};

export const routes = ({ config, changed }: ContextDeps): Route[] => [
  {
    method: "PUT",
    pattern: /^\/context\/settings$/,
    handle: async (r: Request): Promise<Answer> => {
      if (!managesStation(r.viewer)) return error(403, tr(r.lang, "station.context.managersOnly"));
      let settings: { afreshWhenCold?: unknown; afreshAbove?: unknown; afreshRuntimes?: unknown };
      try {
        const parsed: unknown = JSON.parse(r.body.toString("utf8") || "{}");
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return error(400, "expected an object");
        settings = parsed as typeof settings;
      } catch {
        return error(400, "invalid JSON");
      }
      const { afreshWhenCold: on, afreshAbove: above, afreshRuntimes: runtimes } = settings;
      if (on === undefined && above === undefined && runtimes === undefined) return error(400, "no context setting given");
      if (on !== undefined && typeof on !== "boolean") return error(400, "afreshWhenCold is true or false");
      const listed = runtimes === undefined ? null : afreshRuntimesOf(runtimes);
      if (runtimes !== undefined && (listed === null || listed.some((r) => !AFRESH_RUNTIMES.includes(r)))) return error(400, `afreshRuntimes is a list of ${AFRESH_RUNTIMES.join(", ")}`);
      if (above !== undefined && (typeof above !== "number" || !Number.isFinite(above) || above < 0)) return error(400, "afreshAbove is a nonnegative amount in USD");
      await config.updateSoon((raw) => {
        if (listed !== null) {
          // (kept with `afreshWhenCold` beside it, which an engine from before goes by)
          raw.afreshRuntimes = AFRESH_RUNTIMES.filter((r) => listed.includes(r));
          if (listed.length > 0) raw.afreshWhenCold = true;
          else delete raw.afreshWhenCold;
        } else if (on !== undefined) {
          delete raw.afreshRuntimes;
          if (on) raw.afreshWhenCold = true;
          else delete raw.afreshWhenCold;
        }
        if (above !== undefined) {
          if (above === DEFAULT_AFRESH_ABOVE) delete raw.afreshAbove;
          else raw.afreshAbove = above;
        }
      });
      log.info("context", "going on afresh once a cache is over set", { on, above, runtimes: listed, by: r.viewer.email });
      changed?.();
      return json(200, JSON.stringify(contextView(config.raw())));
    },
  },
];
