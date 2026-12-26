// The SDK reads its direct API token once at startup. Give it a session-bound local
// endpoint backed by the borrower’s memory cache, including after runner handover.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { proxyAgent } from "../ops/agent-env.ts";
import type { DoorRoute } from "../parts.ts";
import type { CopilotLease } from "./copilot.ts";

export function copilotDoorToken(secret: string, profile: string): string {
  return createHmac("sha256", secret).update("copilot-api\0" + profile).digest("hex");
}

export function copilotDoor(
  sessionToken: (key: string, profile: string) => string | undefined,
  borrow: (profile: string, rejected?: string) => Promise<CopilotLease>,
  connect = httpsRequest,
): DoorRoute {
  return {
    prefix: "copilot-api",
    async upgrade(_req, socket) { socket.destroy(); },
    async request(req: IncomingMessage, res: ServerResponse) {
      const route = /^\/copilot-api\/([^/?]+)\/([^/?]+)(\/[^#]*)$/.exec(req.url ?? "");
      // (an origin-relative path only: `//host/…` would name another host to anything joining it to the API origin)
      if (!route || route[3]!.startsWith("//") || (req.method !== "GET" && req.method !== "POST")) { res.writeHead(404).end(); return; }
      let key: string, profile: string;
      try { key = decodeURIComponent(route[1]!); profile = decodeURIComponent(route[2]!); }
      catch { res.writeHead(400).end(); return; }
      const secret = sessionToken(key, profile);
      const bearer = /^Bearer ([a-f0-9]{64})$/i.exec(req.headers.authorization ?? "")?.[1];
      if (!secret || !bearer || !timingSafeEqual(Buffer.from(bearer), Buffer.from(copilotDoorToken(secret, profile)))) {
        res.writeHead(403).end(); return;
      }
      // Retain at most one small request for a single retry after an explicit upstream 401.
      // Large and chunked uploads stay streaming. Their next SDK attempt uses the renewed credential.
      const size = req.headers["content-length"];
      const contentLength = size !== undefined ? Number(size) : NaN;
      let replay: Buffer | undefined;
      if (req.method === "GET") {
        replay = Buffer.alloc(0);
      } else if (Number.isInteger(contentLength) && contentLength >= 0 && contentLength <= 1024 * 1024) {
        try {
          replay = await buffer(req);
        } catch {
          if (!res.destroyed && !res.headersSent) res.writeHead(400).end();
          return;
        }
      }
      const send = async (rejected?: string): Promise<void> => {
        const lease = await borrow(profile, rejected).catch(() => null);
        if (res.destroyed || res.writableEnded) return;
        if (!lease || sessionToken(key, profile) !== secret) {
          if (!res.headersSent) res.writeHead(503).end("Copilot sharing unavailable. Check the host station and its sign-in.");
          return;
        }
        const headers: IncomingHttpHeaders = { ...req.headers, authorization: `Bearer ${lease.token}` };
        for (const name of ["host", "cookie", "connection", "transfer-encoding", "proxy-authorization", "upgrade", "forwarded"]) delete headers[name];
        // A kept body is sent whole: its length is the one sent, whatever the SDK said.
        if (replay !== undefined) headers["content-length"] = String(replay.length);
        let upstream: ReturnType<typeof connect>;
        try {
          upstream = connect(lease.api, { method: req.method, path: route[3], headers, agent: proxyAgent() ?? undefined });
        } catch {
          if (!res.destroyed && !res.headersSent) res.writeHead(502).end("Copilot API unavailable");
          return;
        }
        await new Promise<void>((resolve) => {
          let settled = false;
          // Only the request answering now writes the reply: one given up on for a retry is silent.
          let current = true;
          let gotResponse = false;
          const onReqError = () => {
            if (current) upstream.destroy();
          };
          const abort = () => {
            if (!res.writableEnded) upstream.destroy();
          };
          const finish = () => {
            if (settled) return;
            settled = true;
            res.off("close", abort);
            req.off("error", onReqError);
            resolve();
          };
          res.once("close", abort);
          if (replay === undefined) req.once("error", onReqError);
          upstream.once("close", () => {
            res.off("close", abort);
            req.off("error", onReqError);
            if (current && !gotResponse) finish();
          });
          upstream.on("error", () => {
            if (!current) return;
            if (!res.destroyed) {
              if (!res.headersSent) res.writeHead(502).end("Copilot API unavailable");
              else res.destroy();
            }
            if (!gotResponse) finish();
          });
          upstream.once("response", (answer) => {
            gotResponse = true;
            void (async () => {
              const status = answer.statusCode ?? 502;
              if (status === 401) {
                if (!rejected && replay !== undefined) {
                  current = false;
                  res.off("close", abort);
                  req.off("error", onReqError);
                  answer.resume();
                  upstream.destroy();
                  if (!res.destroyed && !res.writableEnded) {
                    await send(lease.token).catch(() => {
                      if (!res.destroyed) res.destroy();
                    });
                  }
                  finish();
                  return;
                }
                // Discard the refused lease even when the upload cannot be replayed.
                void borrow(profile, lease.token).catch(() => {});
              }
              if (res.destroyed || res.writableEnded || res.headersSent) {
                answer.resume();
                upstream.destroy();
                finish();
                return;
              }
              if (status >= 300 && status < 400) {
                answer.resume();
                res.writeHead(502).end();
                finish();
                return;
              }
              const replyHeaders = { ...answer.headers };
              for (const name of ["set-cookie", "connection", "transfer-encoding", "upgrade"]) delete replyHeaders[name];
              res.writeHead(status, replyHeaders);
              await pipeline(answer, res).catch(() => {
                if (!res.destroyed) res.destroy();
              });
              finish();
            })().catch(() => {
              answer.resume();
              if (!res.destroyed) res.destroy();
              finish();
            });
          });
          if (replay !== undefined) upstream.end(replay);
          else req.pipe(upstream);
        });
      };
      await send();
    },
  };
}
