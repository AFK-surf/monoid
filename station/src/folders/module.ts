// In-chat personal folder organization proposals as a part of the station (parts.ts).
import { Effect, Layer } from "effect";
import type { Route } from "../api/admin.ts";
import { type Answer, type Request, error, genericError, json } from "../api/request.ts";
import { wall } from "../ops/fibers.ts";
import { code } from "../ops/notice-code.ts";
import { Parts, Store } from "../services.ts";
import { Agents } from "../sessions/agents.ts";
import type { Json } from "../store/store.ts";
import { FolderOrganizeProposals, type FolderProposalStats, Refused, pendingSaid } from "./proposals.ts";
import { folderOrganizeTools } from "./tool.ts";

const BODY_MAX = 64 * 1024;

export const FoldersOrganizeLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* Store;
    const { hub, cardOutcomes, cloud } = yield* Agents;
    const parts = yield* Parts;

    const proposals = new FolderOrganizeProposals({
      db: store.db,
      cardOutcomes,
      hub: hub as any,
      selfId: () => cloud.state?.station ?? "",
      homeWs: () => cloud.home(),
      now: () => wall.now(),
    });
    yield* Effect.addFinalizer(() => Effect.promise(() => proposals.close()));

    const workspaceOf = (session: string): string => {
      const row = store.getSession(session);
      if (!row) throw new Error("unknown session");
      const ws = row.ws ?? cloud.home();
      if (ws === null) throw new Refused("this station is in no workspace");
      return ws;
    };

    parts.tools(folderOrganizeTools({
      list: (session) => {
        const ws = workspaceOf(session);
        return proposals.list(session, ws);
      },
      propose: async (session, args, signal) => {
        if (store.openerOf(session)?.led === true) {
          throw new Refused("this chat is led by another chat, so approval cards here are not shown in people's pending list: ask your leader chat to call folders_organize instead");
        }
        const ws = workspaceOf(session);
        const { proposal, existing } = await proposals.proposeWithStatus(session, ws, args, signal);
        return pendingSaid(proposal, existing);
      },
      cancel: (session, id) => proposals.cancel(session, id),
    }));

    const parseBody = (r: Request): Json | null => {
      try {
        const parsed = JSON.parse(r.body.toString("utf8") || "{}");
        return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
      } catch {
        return null;
      }
    };

    const nonNegInt = (v: unknown): number | undefined =>
      typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;

    const routes: Route[] = [
      {
        method: "GET",
        pattern: /^\/folders\/proposals\/([^/]+)\/check$/,
        handle: async (r, [id]): Promise<Answer> => {
          const res = proposals.check(id!, r.viewer.workspace, r.viewer);
          if (!res.ok) return res.code === "station.refused.badRequest" ? genericError(res.status, res.message) : error(res.status, res.message, code(res.code));
          return json(200, JSON.stringify({
            ok: true,
            proposal: {
              id: res.proposal.id,
              status: res.proposal.status,
              reason: res.proposal.reason,
              person: res.proposal.person,
              plan: res.proposal.plan,
            },
          }));
        },
      },
      {
        method: "POST",
        pattern: /^\/folders\/proposals\/([^/]+)\/decide$/,
        handle: async (r, [id]): Promise<Answer> => {
          if (r.body.length > BODY_MAX) return error(413, "too large");
          const op = parseBody(r);
          if (op === null || typeof op.allow !== "boolean") {
            return error(400, "allow (boolean) is required");
          }
          const stats: FolderProposalStats = op.allow
            ? {
                created: nonNegInt(op.created),
                updated: nonNegInt(op.updated),
                deleted: nonNegInt(op.deleted),
                applied: nonNegInt(op.applied),
                skipped: nonNegInt(op.skipped),
                failed: nonNegInt(op.failed),
              }
            : {};
          const res = proposals.decide(id!, r.viewer.workspace, r.viewer, op.allow, stats);
          if (!res.ok) return res.code === "station.refused.badRequest" ? genericError(res.status, res.message) : error(res.status, res.message, code(res.code));
          return json(200, JSON.stringify({
            ok: true,
            proposal: {
              id: res.proposal.id,
              status: res.proposal.status,
              by: res.proposal.by,
            },
          }));
        },
      },
    ];

    parts.routes(routes);
  }),
);
