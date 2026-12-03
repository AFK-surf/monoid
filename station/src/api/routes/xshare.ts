// Chats shared with other workspaces, from the pages: sharing a chat of this station (its starter
// or a workspace manager), and saying this workspace takes chats from a station of another (any member).
import { type Request, type Answer, codedError, refusedAnswer, json, segment, Refused, refuse, genericRefusal, input, thrownAnswer } from "../request.ts";
import type { Route } from "../admin.ts";
import type { Store } from "../../store/store.ts";
import type { ChatShares, Target } from "../../xshare/index.ts";




const str = (v: unknown) => (typeof v === "string" ? v : "");

export const routes = ({ xshare, store }: { xshare?: ChatShares; store?: Store }): Route[] => {
  const answer = async (r: Request, f: (x: ChatShares, s: Store) => Promise<unknown>): Promise<Answer> => {
    if (xshare === undefined || store === undefined) return codedError(r.lang, 503, "station.refused.station.starting");
    try {
      return json(200, JSON.stringify(await f(xshare, store)));
    } catch (e) {
      if (e instanceof Refused) return refusedAnswer(e);
      return thrownAnswer(e, 400);
    }
  };
  return [
    {
      // Which other workspaces a chat is shared with (by its session key: what its link names); `to: []` stops.
      method: "PUT",
      pattern: /^\/*sessions\/+([^/]+)\/+xshare(?:\/.*)?$/,
      handle: (r, [k]) =>
        answer(r, async (x, s) => {
          const key = segment(k!);
          // The chat shared: the one the page names (a core from before names none: the one chat that goes by the
          // key, where only one does). A share keeps it; one kept for another chat of the key must be stopped first,
          // so a page never carries another chat's workspaces into a share of its own.
          const chats = s.getSession(key) === null ? [] : s.shareCandidates(key);
          const kept = s.shareThread(key);
          const i = input(r);
          const stopping = Array.isArray(i.to) && i.to.length === 0;
          // (stopping goes even where no chat goes by the key any more: a workspace owner or admin may)
          if (chats.length === 0 && !(stopping && s.chatShare(key) !== null)) throw refuse(r.lang, 404, "station.refused.xshare.noChat");
          const named = typeof i.thread === "number" ? chats.find((c) => c.id === i.thread) ?? null : chats.length === 1 ? chats[0]! : null;
          const home = stopping ? (kept ?? named ?? chats[0] ?? null) : named;
          if (home === null && stopping) {
            if (r.viewer.role !== "owner" && r.viewer.role !== "admin") throw refuse(r.lang, 403, "station.refused.xshare.stopManagersOnly");
            return { xshare: await x.share(key, [], false, r.viewer.email) };
          }
          if (home === null) {
            throw refuse(r.lang, 409, typeof i.thread === "number" ? "station.refused.xshare.notItself" : "station.refused.xshare.updateApp");
          }
          // (a share lapsed for every workspace blocks nothing: it is shared no longer)
          if (!stopping && (kept === null || kept.id !== home.id) && s.chatShare(key) !== null) {
            throw refuse(r.lang, 409, "station.refused.xshare.otherShared");
          }
          const viewer = r.viewer;
          if (home.createdBy !== viewer.email && viewer.role !== "owner" && viewer.role !== "admin") {
            throw refuse(r.lang, 403, "station.refused.share.starterOnly");
          }
          // One workspace more (`add`, as a referred chat is shared with the workspace written in): with whom else and
          // whether to write as the station keeps this chat's share, never as the page saw it.
          if (i.add !== null && typeof i.add === "object" && !Array.isArray(i.add)) {
            const t = i.add as any;
            return { xshare: await x.add(key, { workspace: str(t.workspace), name: str(t.name), stations: t.stations }, viewer.email, home.id) };
          }
          if (!Array.isArray(i.to)) throw genericRefusal(400, "to: [{workspace, name, stations: [{id, name}]}]");
          const to: Target[] = i.to.map((t: any) => ({ workspace: str(t?.workspace), name: str(t?.name), stations: t?.stations }));
          return { xshare: await x.share(key, to, i.write === true, viewer.email, home.id) };
        }),
    },
    {
      // This workspace takes chats from that station of another workspace (said on one of its stations by a member).
      method: "PUT",
      pattern: /^\/*xshare\/+hosts(?:\/.*)?$/,
      handle: (r) =>
        answer(r, async (x) => {
          const i = input(r);
          await x.trust(str(i.workspace), str(i.name), str(i.station), str(i.stationName), r.viewer.home === false ? r.viewer.workspace : undefined);
          return { ok: true };
        }),
    },
  ];
};
