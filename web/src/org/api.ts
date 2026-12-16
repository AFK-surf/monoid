import { accessToken, sessionOfSub } from "../admin/auth.ts";
import { t } from "../i18n.ts";

export function client(sub: string, session: string) {
  return async function call<T = unknown>(
    path: string,
    method = "GET",
    body?: unknown,
  ): Promise<T> {
    const current = () => {
      if (sessionOfSub(sub) !== session) throw new Error(t("web-login.reload"));
    };
    current();
    const send = (token: string) => {
      current();
      return fetch("/v1/orgs" + path, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    };
    const token = await accessToken(sub);
    let response = await send(token);
    if (response.status === 401) {
      current();
      response = await send(await accessToken(sub, token));
    }
    current();
    if (!response.ok) {
      const code = (await response.json().catch(() => null))?.error ?? response.status;
      throw new Error(
        code === "locked_workspace_must_unlock_first"
          ? t("org.ui.unlock")
          : `${t("org.ui.failed")} (${code})`,
      );
    }
    if (path.includes("/audit/export?")) return (await response.blob()) as T;
    return (await response.json()) as T;
  };
}

export function follow(
  sub: string,
  received: (event?: { type: string; id?: string; org?: string; lists?: string[] }) => void,
) {
  // The server answers ping with pong. Only a failed connection schedules another open.
  let reconnect = false,
    stopped = false,
    socket: WebSocket | undefined,
    delay = 1000,
    retry: number,
    ping: number,
    idle: number;
  const again = () => {
    if (stopped) return;
    reconnect = true;
    retry = window.setTimeout(() => void open(), delay);
    delay = Math.min(delay * 2, 60000);
  };
  async function open() {
    try {
      const token = await accessToken(sub);
      if (stopped) return;
      const ws = (socket = new WebSocket(location.origin.replace(/^http/, "ws") + "/v1/events", [
        "stillfail-events",
        `stillfail-token.${token}`,
      ]));

      const alive = () => {
        clearTimeout(idle);
        idle = window.setTimeout(() => ws.close(), 60000);
      };
      const beat = () => {
        ping = window.setTimeout(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send("ping");
            beat();
          }
        }, 25000);
      };
      ws.onopen = () => {
        delay = 1000;
        alive();
        beat();
        if (reconnect) received();
      };
      ws.onmessage = (e) => {
        alive();
        if (e.data === "pong") return;
        try {
          const event = JSON.parse(e.data);
          if (event?.type === "org" && Array.isArray(event.lists)) received(event);
        } catch {
          /* other frames */
        }
      };
      ws.onclose = () => {
        clearTimeout(ping);
        clearTimeout(idle);
        again();
      };
    } catch {
      again();
    }
  }
  void open();
  return () => {
    stopped = true;
    clearTimeout(retry);
    clearTimeout(ping);
    clearTimeout(idle);
    socket?.close();
  };
}
