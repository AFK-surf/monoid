// The `plugin.*` calls' params (views/plugins.ts runs them), apart so the calls' table reads them without the views.
import { CoreError } from "./error.ts";
import { t } from "./i18n.ts";
import { get } from "./util.ts";

/// A `plugin.<name>` call, its params read (`parsePlugin`).
export type PluginCall =
  | { kind: "setEnabled"; workspace: string; station: string; id: string; enabled: boolean; expectedEpoch: number }
  | { kind: "uninstall"; workspace: string; station: string; id: string; expectedEpoch: number }
  | { kind: "resignHead"; workspace: string; station: string; expectedEpoch: number }
  | { kind: "clearQuarantine"; workspace: string; station: string; id: string };

export const PLUGIN_CALLS = ["setEnabled", "uninstall", "resignHead", "clearQuarantine"];

export const missing = (field: string) => CoreError.invalid(t("core-misc.params.missing", { field }));

/// A `plugin.<name>` call's params; null where `name` is no such call. Throws what is missing or wrong.
export function parsePlugin(name: string, params: unknown): PluginCall | null {
  if (!name.startsWith("plugin.") || !PLUGIN_CALLS.includes(name.slice(7))) return null;
  const text = (field: string) => {
    const v = get(params, field);
    if (typeof v !== "string" || v === "") throw missing(field);
    return v;
  };
  const epoch = () => {
    const v = get(params, "expectedEpoch");
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw missing("expectedEpoch");
    return v;
  };
  const workspace = text("workspace");
  const station = text("station");
  if (station.includes("/")) throw missing("station");
  switch (name.slice(7)) {
    case "setEnabled": {
      const id = text("id");
      const enabled = get(params, "enabled");
      if (typeof enabled !== "boolean") throw missing("enabled");
      return { kind: "setEnabled", workspace, station, id, enabled, expectedEpoch: epoch() };
    }
    case "uninstall": {
      const id = text("id");
      return { kind: "uninstall", workspace, station, id, expectedEpoch: epoch() };
    }
    case "resignHead":
      return { kind: "resignHead", workspace, station, expectedEpoch: epoch() };
    default:
      return { kind: "clearQuarantine", workspace, station, id: text("id") };
  }
}
