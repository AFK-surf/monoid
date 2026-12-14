// The wide screen's rail as clients draw it (prefs `railView`): which places,
// in what order, as each workspace keeps them, what is left out by kind, their words. Self-contained (only i18n.ts):
// the web's demo builds its prefs with it, typechecked as the web is.
import { current, tr, type Lang } from "./i18n.ts";

/// Every place the rail can show, in the order its settings list them: the chats' lists (each the sidebar's list it
/// shows, `listFilter`'s word), 待处理 (a panel), the pages.
export const RAIL_PLACES = ["chats", "mine", "watching", "hidden", "archive", "attention", "files", "remote", "stations", "profiles", "connects", "usage"];
/// What it shows when none was chosen.
export const RAIL_DEFAULT = ["attention", "chats", "files", "remote", "stations", "profiles", "connects", "usage"];
const RAIL_LISTS: Record<string, string> = { chats: "all", mine: "mine", watching: "watching", hidden: "hidden", archive: "archive" };
/// Each place's words, as the rail's tip and its settings say them (the web's own keys; Station and Profile are names).
const RAIL_WORDS: Record<string, string> = {
  chats: "web-main.rail.chats", mine: "web-main.filter.chats.mine", watching: "web-main.filter.watching", hidden: "web-main.filter.hidden", archive: "web-main.filter.archived",
  attention: "web-main.attention.entry", files: "web-pages.drive.title", remote: "web-main.rail.remote",
  connects: "web-pages.settings.nav.connects", usage: "web-pages.settings.nav.usage",
};
const RAIL_NAMES: Record<string, string> = { stations: "Station", profiles: "Profile" };
/// What can be put in it, by kind, as the panel that adds them groups them: pages of their own, the chats' lists, 待处理.
const RAIL_KINDS: [string, string[]][] = [
  ["places", ["files", "remote", "stations", "profiles", "connects", "usage"]],
  ["lists", ["chats", "mine", "watching", "hidden", "archive"]],
  ["attention", ["attention"]],
];

export const CUSTOM_BOARD_PREFIX = "custom:";

export type CustomBoard = {
  id: string;
  title: string;
  icon: string;
  kind: "service" | "file";
  station: string;
  job?: string;
  jobName?: string;
  root?: string;
  path?: string;
};

export type RailOf = { items: string[]; hidden: string[]; changed: boolean };
export type RailPlace = { id: string; label: string; kind: string; list?: string };
export type RailView = { places: RailPlace[]; groups: { kind: string; label: string; places: string[] }[]; default: string[]; all: RailOf; by: Record<string, RailOf> };

function customIdsOf(boards: unknown): string[] {
  if (!Array.isArray(boards)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of boards) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const id = (item as Record<string, unknown>).id;
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    seen.add(id);
    out.push(CUSTOM_BOARD_PREFIX + id);
  }
  return out;
}

/// A rail as kept (`rail`, or a workspace's in `rails`): the places this build knows (plus valid `custom:<id>` boards
/// for this workspace), each once, in their order; none kept, the default followed by any custom boards. With it the
/// built-in places left out (in the settings' order) and whether it is other than the default.
export function railOf(kept: unknown, customIds?: readonly string[]): RailOf {
  const allowed = customIds && customIds.length > 0 ? new Set(customIds) : null;
  let items: string[];
  if (Array.isArray(kept)) {
    items = [...new Set(kept.filter((k): k is string => typeof k === "string" && (RAIL_PLACES.includes(k) || (allowed !== null && allowed.has(k)))))];
  } else {
    items = customIds && customIds.length > 0 ? [...RAIL_DEFAULT, ...customIds] : [...RAIL_DEFAULT];
  }
  return { items, hidden: RAIL_PLACES.filter((p) => !items.includes(p)), changed: items.join() !== RAIL_DEFAULT.join() };
}

function place(id: string, lang: Lang): RailPlace {
  const kind = RAIL_KINDS.find(([, ids]) => ids.includes(id))?.[0] ?? "places";
  const words = RAIL_WORDS[id];
  const label = RAIL_NAMES[id] ?? (words !== undefined ? tr(lang, words) : id);
  const list = RAIL_LISTS[id];
  return list !== undefined ? { id, label, kind, list } : { id, label, kind };
}

/// The rail as a client draws it, from the prefs kept (`rail`, `rails`, `customBoards`): every place, its words and
/// kind; the kinds the panel groups them by; the default; the rail of a workspace with none of its own and each one's
/// own. Said in `lang` (the core's own language unless told).
export function railView(prefs: { rail?: unknown; rails?: unknown; customBoards?: unknown }, lang: Lang = current()): RailView {
  const rails = prefs.rails !== null && typeof prefs.rails === "object" && !Array.isArray(prefs.rails) ? (prefs.rails as Record<string, unknown>) : null;
  const boards = prefs.customBoards !== null && typeof prefs.customBoards === "object" && !Array.isArray(prefs.customBoards) ? (prefs.customBoards as Record<string, unknown>) : null;
  const by: Record<string, RailOf> = {};
  const workspaces = new Set<string>([...(rails ? Object.keys(rails) : []), ...(boards ? Object.keys(boards) : [])]);
  for (const ws of workspaces) {
    const customIds = customIdsOf(boards?.[ws]);
    if (rails && ws in rails) {
      by[ws] = railOf(rails[ws], customIds);
    } else if (customIds.length > 0) {
      const base = railOf(prefs.rail);
      const items = [...base.items, ...customIds.filter((id) => !base.items.includes(id))];
      by[ws] = { items, hidden: RAIL_PLACES.filter((p) => !items.includes(p)), changed: items.join() !== RAIL_DEFAULT.join() };
    }
  }
  return {
    places: RAIL_PLACES.map((id) => place(id, lang)),
    groups: RAIL_KINDS.map(([kind, places]) => ({ kind, label: tr(lang, `web-main.rail.kind.${kind}`), places: [...places] })),
    default: [...RAIL_DEFAULT],
    all: railOf(prefs.rail),
    by,
  };
}
