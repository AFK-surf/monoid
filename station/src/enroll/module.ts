// In-chat station enrollment as a part of the station (parts.ts).
import { Effect, Layer } from "effect";
import type { Route } from "../api/admin.ts";
import { type Answer, type Request, error, genericError, json } from "../api/request.ts";
import { code } from "../ops/notice-code.ts";
import { wall } from "../ops/fibers.ts";
import { Parts, Store } from "../services.ts";
import { Agents } from "../sessions/agents.ts";
import type { Json } from "../store/store.ts";
import { type EnrollGrant, EnrollRequests, Refused, pendingSaid } from "./requests.ts";
import { enrollTools } from "./tool.ts";

const BODY_MAX = 64 * 1024;

export const EnrollLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* Store;
    const { hub, cardOutcomes, cloud } = yield* Agents;
    const parts = yield* Parts;

    const requests = new EnrollRequests({
      db: store.db,
      cardOutcomes,
      hub: hub as any,
      now: () => wall.now(),
    });
    yield* Effect.addFinalizer(() => Effect.promise(() => requests.close()));

    const workspaceOf = (session: string): string => {
      const row = store.getSession(session);
      if (!row) throw new Error("unknown session");
      const ws = row.ws ?? cloud.home();
      if (ws === null) throw new Refused("this station is in no workspace");
      return ws;
    };

    parts.tools(enrollTools({
      ask: async (session, name, mode, reason, person, signal) => {
        if (store.openerOf(session)?.led === true) {
          throw new Refused("this chat is led by another chat, so approval cards here are not shown in people's pending list: ask your leader chat to call station_enroll instead");
        }
        const ws = workspaceOf(session);
        const { request, existing } = await requests.askWithStatus(session, ws, name, mode, reason, person, signal);
        return pendingSaid(request, existing);
      },
      cancel: (session, id) => requests.cancel(session, id),
      run: (session, id, command, cwd, timeout, signal) => {
        const ws = workspaceOf(session);
        return requests.run(session, ws, id, command, cwd, timeout, signal);
      },
    }));

    const parseBody = (r: Request): Json | null => {
      try {
        const parsed = JSON.parse(r.body.toString("utf8") || "{}");
        return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
      } catch {
        return null;
      }
    };

    const strOpt = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);

    const routes: Route[] = [
      {
        method: "GET",
        pattern: /^\/enroll\/requests\/([^/]+)\/check$/,
        handle: async (r, [id]): Promise<Answer> => {
          const res = requests.check(id!, r.viewer.workspace, r.viewer);
          if (!res.ok) return res.code === "station.refused.badRequest" ? genericError(res.status, res.message) : error(res.status, res.message, code(res.code));
          return json(200, JSON.stringify({
            ok: true,
            request: {
              id: res.request.id,
              status: res.request.status,
              mode: res.request.mode,
              name: res.request.name,
            },
          }));
        },
      },
      {
        method: "POST",
        pattern: /^\/enroll\/requests\/([^/]+)\/decide$/,
        handle: async (r, [id]): Promise<Answer> => {
          if (r.body.length > BODY_MAX) return error(413, "too large");
          const op = parseBody(r);
          if (op === null || typeof op.allow !== "boolean") {
            return error(400, "allow (boolean) is required");
          }
          const allow = op.allow;
          let grantName: string | undefined;
          if (allow && op.name !== undefined && op.name !== null) {
            if (typeof op.name !== "string") {
              return error(400, "name must be a string");
            }
            grantName = op.name;
          }
          const grant: EnrollGrant | undefined = allow
            ? {
                ...(grantName !== undefined ? { name: grantName } : {}),
                token: strOpt(op.token),
                expiresAt: strOpt(op.expiresAt),
                command: strOpt(op.command),
                install: strOpt(op.install),
                installWindows: strOpt(op.installWindows),
                installDocker: strOpt(op.installDocker),
                lock: op.lock === true,
              }
            : undefined;
          const res = requests.decide(id!, r.viewer.workspace, r.viewer, allow, grant);
          if (!res.ok) return res.code === "station.refused.badRequest" ? genericError(res.status, res.message) : error(res.status, res.message, code(res.code));
          return json(200, JSON.stringify({
            ok: true,
            request: {
              id: res.request.id,
              status: res.request.status,
              by: res.request.by,
              mode: res.request.mode,
              name: res.request.name,
            },
          }));
        },
      },
    ];

    parts.routes(routes);
  }),
);
