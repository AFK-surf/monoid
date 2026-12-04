// WeChat (ClawBot / iLink) connects through the admin API:
// - POST /weixin/registrations: start a QR scan flow (new connect or re-bind of an existing connect)
// - POST /weixin/registrations/:id/verify: submit a phone PIN verification code when `state === "verify"`
// - DELETE /weixin/registrations/:id: cancel a pending registration
// - POST /weixin/connects: finalize a confirmed registration (idempotent with autoSave)
// - weixinEntry: config merge for PUT /connects/:id (keeps existing token when omitted)
import { type Answer, type Request, error, percentDecode } from "../request.ts";
import type { Route } from "../admin.ts";
import { log } from "../../ops/log.ts";
import { tr } from "../../ops/i18n.ts";
import type { WeixinParts } from "../../weixin/index.ts";
import type { WeixinRegistration } from "../../weixin/register.ts";
import { DEFAULT_BASE_URL, DEFAULT_CDN_BASE_URL, normalizeBaseUrl } from "../../weixin/client.ts";
import type { EntryEdit } from "../../connects/connections.ts";
import { type ConnectEditDeps, Refused, connectEdits, connectSlug, field, get, idOf, input, isObject, ok, str, type Input } from "./connects.ts";

type Json = any;

export type WeixinRoutesDeps = Omit<ConnectEditDeps, "entry"> & { weixin: WeixinParts };

/// A WeChat connect's part of its config entry (`weixin`): keeps stored secret fields when omitted.
export const weixinEntry: EntryEdit = (given, had) => {
  if (!isObject(given) && had === null) return null;
  const w: Json = { ...(had ?? {}) };
  for (const key of ["token", "botId", "userId", "routeTag", "botName", "registration"]) {
    const [, value] = field(given, key);
    if (value !== null) w[key] = value;
  }
  const baseUrl = str(get(given, "baseUrl"));
  if (baseUrl !== undefined && baseUrl.trim() !== "") w.baseUrl = normalizeBaseUrl(baseUrl, DEFAULT_BASE_URL);
  const cdnBaseUrl = str(get(given, "cdnBaseUrl"));
  if (cdnBaseUrl !== undefined && cdnBaseUrl.trim() !== "") w.cdnBaseUrl = normalizeBaseUrl(cdnBaseUrl, DEFAULT_CDN_BASE_URL);
  return w;
};

export const weixinRoutes = (deps: WeixinRoutesDeps): Route[] => {
  const { weixin } = deps;
  const { putConnect, save, raw, connectsRaw, mine, ofViewer } = connectEdits({
    ...deps,
    entry: (kind) => (kind === "weixin" ? weixinEntry : undefined),
  });
  const answer = (f: (r: Request, args: string[]) => Promise<Answer> | Answer) => async (r: Request, args: string[]) => {
    try {
      return await f(r, args);
    } catch (e) {
      if (e instanceof Refused) return error(e.status, e.message);
      log.error("admin", "admin request failed", { path: r.path, error: (e as Error).message });
      return error(500, (e as Error).message);
    }
  };

  /// Save confirmed QR credentials as either a new connect or a re-bind on an existing connect.
  const saveConfirmed = async (r: Request, i: Input, made: WeixinRegistration): Promise<{ id: string; overview: unknown }> => {
    const registration = made.id;
    const rebindId = made.context?.rebindConnectId ?? str(get(i.weixin, "rebindConnectId")) ?? null;
    if (rebindId !== null && rebindId !== "") {
      if (made.confirmed === null) throw new Refused(400, tr(r.lang, "station.weixin.notRegistered"));
      const id = mine(r, rebindId);
      const existing = connectsRaw(raw()).find((c: Json) => c?.id === id && c?.kind === "weixin");
      if (!existing) throw new Refused(404, `unknown connect ${id}`);
      const prevBotId = typeof existing?.weixin?.botId === "string" ? existing.weixin.botId : "";
      if (prevBotId !== "" && prevBotId !== made.confirmed.botId) {
        weixin.weixinState.drop(id);
      }
      const overview = await save(r, `weixin rebind of ${id}`, (doc) => {
        for (const c of connectsRaw(doc).filter((c: Json) => c?.id === id)) {
          c.weixin = {
            ...(isObject(c.weixin) ? c.weixin : {}),
            token: made.confirmed!.botToken,
            botId: made.confirmed!.botId,
            baseUrl: made.confirmed!.baseUrl,
            ...(made.confirmed!.userId !== "" ? { userId: made.confirmed!.userId } : {}),
            registration,
          };
        }
      });
      return { id, overview };
    }

    const saved = () =>
      connectsRaw(raw()).find((c: Json) => c?.kind === "weixin" && c?.weixin?.registration === registration && ofViewer(r, c));
    const existing = saved();
    if (existing !== undefined) return { id: existing.id, overview: null };
    if (made.confirmed === null) throw new Refused(400, tr(r.lang, "station.weixin.notRegistered"));

    const botName = str(get(i.weixin, "botName"))?.trim() || null;
    const taken = new Set(connectsRaw(raw()).map((c: Json) => c?.id));
    const base = connectSlug(botName || made.confirmed.botId || "weixin", "weixin");
    let id = base;
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;

    const fields: Json = {
      token: made.confirmed.botToken,
      botId: made.confirmed.botId,
      baseUrl: made.confirmed.baseUrl,
      cdnBaseUrl: DEFAULT_CDN_BASE_URL,
      ...(made.confirmed.userId !== "" ? { userId: made.confirmed.userId } : {}),
      ...(made.routeTag ? { routeTag: made.routeTag } : {}),
      ...(botName ? { botName } : {}),
      registration,
    };
    try {
      return { id, overview: await putConnect(r, id, { ...i, kind: "weixin", weixin: fields }) };
    } catch (e) {
      const committed = saved();
      if (committed !== undefined) return { id: committed.id, overview: null };
      throw e;
    }
  };

  weixin.registrations.start(async (made) => {
    const context = made.context!;
    const r: Request = {
      method: "POST",
      path: "/weixin/connects",
      query: [],
      headers: {},
      body: Buffer.alloc(0),
      viewer: context.viewer,
      lang: context.lang,
    };
    return (await saveConfirmed(r, context.input, made)).id;
  });

  return [
    {
      method: "POST",
      pattern: /^\/weixin\/registrations$/,
      handle: answer(async (r) => {
        const i = input(r);
        const rebindConnectId = str(i.rebindConnectId)?.trim() || null;
        if (rebindConnectId !== null) {
          const id = mine(r, rebindConnectId);
          const existing = connectsRaw(raw()).find((c: Json) => c?.id === id && c?.kind === "weixin");
          if (!existing) throw new Refused(404, `unknown connect ${id}`);
        }
        const { sub, email, name: viewerName, role, workspace, device, home } = r.viewer;
        const viewer = { sub, email, name: viewerName, role, workspace, device, ...(home === undefined ? {} : { home }) };
        const botName = str(i.botName)?.trim() || null;
        const context = isObject(i.bind) || rebindConnectId !== null
          ? {
              viewer,
              lang: r.lang,
              rebindConnectId,
              input: {
                ...(isObject(i.bind) ? { bind: i.bind } : {}),
                ...(i.mode !== undefined ? { mode: i.mode } : {}),
                ...(i.requireMention !== undefined ? { requireMention: i.requireMention } : {}),
                weixin: { ...(botName ? { botName } : {}), ...(rebindConnectId ? { rebindConnectId } : {}) },
              },
            }
          : null;
        let made;
        try {
          made = await weixin.registrations.begin(idOf(r.viewer), {
            baseUrl: str(i.baseUrl),
            routeTag: str(i.routeTag),
            context,
            workspace,
          });
        } catch (e) {
          throw new Refused(502, tr(r.lang, "station.weixin.registerFailed", { error: (e as Error).message }));
        }
        return ok({ id: made.id, url: made.url, expiresAt: made.expiresAt, overview: await deps.overview(r.viewer, r.lang) });
      }),
    },
    {
      method: "POST",
      pattern: /^\/*weixin\/+registrations\/+([^/]+)\/+verify\/*$/,
      handle: answer(async (r, [rawId]) => {
        const i = input(r);
        const code = (str(i.code) ?? "").trim();
        if (code === "") throw new Refused(400, tr(r.lang, "station.weixin.verifyCodeRequired"));
        const updated = await weixin.registrations.submitVerifyCode(percentDecode(rawId!), idOf(r.viewer), r.viewer.workspace, code);
        if (updated === null) throw new Refused(404, tr(r.lang, "station.weixin.notRegistered"));
        return ok({ id: updated.id, state: updated.state, overview: await deps.overview(r.viewer, r.lang) });
      }),
    },
    {
      method: "DELETE",
      pattern: /^\/*weixin\/+registrations\/+([^/]+)\/*$/,
      handle: answer(async (r, [rawId]) => {
        if (!(await weixin.registrations.cancel(percentDecode(rawId!), idOf(r.viewer), r.viewer.workspace))) {
          throw new Refused(404, tr(r.lang, "station.weixin.notRegistered"));
        }
        return ok(await deps.overview(r.viewer, r.lang));
      }),
    },
    {
      method: "POST",
      pattern: /^\/weixin\/connects$/,
      handle: answer(async (r) => {
        const i = input(r);
        const registration = str(get(i.weixin, "registration"));
        if (registration === undefined) throw new Refused(400, tr(r.lang, "station.weixin.notRegistered"));
        const id = await weixin.registrations.complete(registration, idOf(r.viewer), r.viewer.workspace, async (made) =>
          (await saveConfirmed(r, i, made)).id,
        );
        if (id === null) throw new Refused(400, tr(r.lang, "station.weixin.notRegistered"));
        return ok({ id, overview: await deps.overview(r.viewer, r.lang) });
      }),
    },
  ];
};
