// Chats shared with other workspaces, from the pages: sharing a chat of this station (its starter
// or a workspace manager), and saying this workspace takes chats from a station of another (any member).
import { type Request, type Answer, error, json, segment, Refused, input } from "../request.ts";
import type { Route } from "../admin.ts";
import type { Store } from "../../store/store.ts";
import type { ChatShares, Target } from "../../xshare/index.ts";




const str = (v: unknown) => (typeof v === "string" ? v : "");

export const routes = ({ xshare, store }: { xshare?: ChatShares; store?: Store }): Route[] => {
  const answer = async (f: (x: ChatShares, s: Store) => Promise<unknown>): Promise<Answer> => {
    if (xshare === undefined || store === undefined) return error(503, "station starting");
    try {
      return json(200, JSON.stringify(await f(xshare, store)));
    } catch (e) {
      if (e instanceof Refused) return error(e.status, e.message);
      return error(400, (e as Error).message);
    }
  };
  return [
    {
      // Which other workspaces a chat is shared with (by its session key: what its link names); `to: []` stops.
      method: "PUT",
      pattern: /^\/*sessions\/+([^/]+)\/+xshare(?:\/.*)?$/,
      handle: (r, [k]) =>
        answer(async (x, s) => {
          const key = segment(k!);
          // The one chat a share by this key gives (the earliest that goes by it): that chat alone is shared, never the
          // other conversations its agent takes part in.
          const chats = s.getSession(key) === null ? [] : s.shareCandidates(key);
          const home = chats[0];
          if (home === undefined) throw new Refused(404, `no chat goes by ${key} on this station: share the chat from its own page`);
          const viewer = r.viewer;
          if (home.createdBy !== viewer.email && viewer.role !== "owner" && viewer.role !== "admin") {
            throw new Refused(403, "only the chat's starter or a workspace owner or admin may share it");
          }
          const i = input(r);
          // The conversation the page shares, refused where the key gives another. A core from before names none:
          // taken only where no other chat goes by the key, so it never shares one it did not mean (stopping a share
          // always goes).
          const stopping = Array.isArray(i.to) && i.to.length === 0;
          if (!stopping && (typeof i.thread === "number" ? i.thread !== home.id : chats.length > 1)) {
            throw new Refused(409, typeof i.thread === "number"
              ? "this conversation cannot be shared by itself: its first agent has an earlier chat, which a share would give instead; share that chat, or start a chat for this work and share it"
              : "this chat's agent goes by more than one conversation: update the app to share it");
          }
          if (!Array.isArray(i.to)) throw new Refused(400, "to: [{workspace, name, stations: [{id, name}]}]");
          const to: Target[] = i.to.map((t: any) => ({ workspace: str(t?.workspace), name: str(t?.name), stations: t?.stations }));
          return { xshare: await x.share(key, to, i.write === true, viewer.email, home.id) };
        }),
    },
    {
      // This workspace takes chats from that station of another workspace (said on one of its stations by a member).
      method: "PUT",
      pattern: /^\/*xshare\/+hosts(?:\/.*)?$/,
      handle: (r) =>
        answer(async (x) => {
          const i = input(r);
          await x.trust(str(i.workspace), str(i.name), str(i.station), str(i.stationName), r.viewer.home === false ? r.viewer.workspace : undefined);
          return { ok: true };
        }),
    },
  ];
};
