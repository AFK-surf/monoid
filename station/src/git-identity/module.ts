// Per-member Git commit identity as a part of the station (parts.ts):
// exposes the `git_identity` MCP tool for agents and `/git-identities` admin API routes for clients,
// refreshing live sessions when a member's binding changes.
import { Effect, Layer } from "effect";
import type { Route } from "../api/admin.ts";
import { error, input, ok, param, type Answer, type Request } from "../api/request.ts";
import { managesStation, readOnly } from "../mesh/credential.ts";
import {
  deleteGitIdentity,
  listGitIdentities,
  memberGitStatus,
  normalizeMemberEmail,
  resolveSessionGitIdentity,
  setGitIdentity,
} from "../ops/git-identity.ts";
import { Agents } from "../sessions/agents.ts";
import { Parts, Paths } from "../services.ts";
import type { Tool } from "../tools/mcp.ts";

export type GitIdentityDeps = {
  data: string;
  sessionMember: (session: string) => string | null;
  onChanged: (email: string) => void;
};

export const GIT_IDENTITY = {
  name: "git_identity",
  description:
    "Manage per-member Git commit user.name/user.email on this station (status/set/clear). For GitHub pushes, sign in one dedicated bot/machine GitHub account on the station instead of personal tokens.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["status", "set", "clear"], description: "Default: status." },
      email: { type: "string", description: "Member email (default: chat starter)." },
      all: { type: "boolean", description: "status: list all." },
      gitName: { type: "string", description: "set: user.name." },
      gitEmail: { type: "string", description: "set: user.email." },
    },
    additionalProperties: false,
  },
};

export function gitIdentityTools(deps: GitIdentityDeps): Tool[] {
  const targetEmail = (session: string, raw: unknown): string => {
    if (typeof raw === "string" && raw.trim() !== "") {
      const normalized = normalizeMemberEmail(raw);
      if (normalized === null) throw new Error(`invalid email: ${raw}`);
      return normalized;
    }
    const resolved = deps.sessionMember(session);
    if (resolved === null) {
      throw new Error("this chat is not owned by a workspace member email; pass email explicitly");
    }
    return resolved;
  };

  return [
    {
      ...GIT_IDENTITY,
      run: async (session: string, args: Record<string, unknown>) => {
        const action = typeof args.action === "string" ? args.action : "status";
        if (action === "status") {
          if (args.all === true) {
            return JSON.stringify({ members: await listGitIdentities(deps.data) }, null, 2);
          }
          const email = targetEmail(session, args.email);
          const status = await memberGitStatus(deps.data, email);
          const active = await resolveSessionGitIdentity(deps.data, email);
          return JSON.stringify(
            {
              ...status,
              active: active !== null,
              note:
                active === null
                  ? "No per-member Git commit identity configured yet; sessions fall back to the station's default git config. Use git_identity {action: \"set\", gitName, gitEmail} to set this member's commit author."
                  : "Active: sessions and local jobs for this member automatically inject their Git user.name/user.email via GIT_CONFIG_*.",
            },
            null,
            2,
          );
        }
        if (action === "set") {
          const email = targetEmail(session, args.email);
          const saved = await setGitIdentity(deps.data, {
            email,
            ...(typeof args.gitName === "string" ? { gitName: args.gitName } : {}),
            ...(typeof args.gitEmail === "string" ? { gitEmail: args.gitEmail } : {}),
          });
          deps.onChanged(email);
          return JSON.stringify({ updated: await memberGitStatus(deps.data, saved.email, saved) }, null, 2);
        }
        if (action === "clear") {
          const email = targetEmail(session, args.email);
          const removed = await deleteGitIdentity(deps.data, email);
          if (removed) deps.onChanged(email);
          return JSON.stringify({ email, removed }, null, 2);
        }
        throw new Error(`unknown action: ${action}`);
      },
    },
  ];
}

export function gitIdentityRoutes(data: string, onChanged: (email: string) => void): Route[] {
  const resolveTarget = (r: Request, given: unknown): string | Answer => {
    if (readOnly(r.viewer)) return error(403, "read-only");
    const viewerEmail = normalizeMemberEmail(r.viewer.email);
    const requested = typeof given === "string" && given.trim() !== "" ? normalizeMemberEmail(given) : viewerEmail;
    if (requested === null) return error(400, "invalid member email");
    if (requested !== viewerEmail && !managesStation(r.viewer)) return error(403, "only a station admin may change another member's Git identity");
    return requested;
  };

  return [
    {
      method: "GET",
      pattern: /^\/git-identities\/*$/,
      handle: async (r) => {
        const viewerEmail = normalizeMemberEmail(r.viewer.email);
        return ok({
          members: await listGitIdentities(data),
          ...(viewerEmail ? { me: await memberGitStatus(data, viewerEmail) } : {}),
        });
      },
    },
    {
      method: "PUT",
      pattern: /^\/git-identities\/*$/,
      handle: async (r) => {
        const body = input(r);
        const target = resolveTarget(r, body.email);
        if (typeof target !== "string") return target;
        try {
          const saved = await setGitIdentity(data, {
            email: target,
            ...(body.gitName !== undefined ? { gitName: typeof body.gitName === "string" ? body.gitName : null } : {}),
            ...(body.gitEmail !== undefined ? { gitEmail: typeof body.gitEmail === "string" ? body.gitEmail : null } : {}),
          });
          onChanged(target);
          return ok({ member: await memberGitStatus(data, target, saved) });
        } catch (e) {
          return error(400, (e as Error).message);
        }
      },
    },
    {
      method: "DELETE",
      pattern: /^\/git-identities\/*$/,
      handle: async (r) => {
        const target = resolveTarget(r, param(r, "email"));
        if (typeof target !== "string") return target;
        const removed = await deleteGitIdentity(data, target);
        if (removed) onChanged(target);
        return ok({ email: target, removed });
      },
    },
  ];
}

export const GitIdentityLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const { data } = yield* Paths;
    const parts = yield* Parts;
    const { hub } = yield* Agents;
    const onChanged = (email: string) => hub.refreshMemberGitIdentity(email);
    parts.routes(gitIdentityRoutes(data, onChanged));
    parts.tools(
      gitIdentityTools({
        data,
        sessionMember: (session) => hub.memberEmailOf(session),
        onChanged,
      }),
    );
  }),
);
