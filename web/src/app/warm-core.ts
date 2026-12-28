import { linkedChat } from "./link-handoff.ts";

type Chat = { station?: string; session?: string; end?: boolean };
type Link = { opens?: string; workspace?: string; station?: string; chat?: string; session?: string; service?: string; history?: string };

function afterPaint(warm: () => void) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (typeof requestIdleCallback === "function") requestIdleCallback(warm, { timeout: 1500 });
    else setTimeout(warm, 0); // timer: yield to the browser when it has no idle callback
  }));
}

// Take the initial link before the app starts rewriting the address as it navigates.
export function warmAfterView(
  warm: () => void,
  where: Pick<Location, "pathname" | "search">,
  deferIfBusy?: (retry: () => void) => boolean | undefined,
) {
  let target = linkedChat(where);
  let listId: number | undefined, accountsId: number | undefined, parseId: number | undefined, chatId: number | undefined;
  let answered = false, signedOut = false, parsed = false;
  let visible = false, ready = false, scheduled = false;
  let fallback: ReturnType<typeof setTimeout> | undefined;

  function matches(chat?: Chat) {
    return target && chat?.station === target.station && chat.session === target.session;
  }

  function check() {
    if (!visible || scheduled) return;
    if (ready || (!target && answered)) {
      scheduled = true;
      clearTimeout(fallback);
      afterPaint(warm);
    } else if (target ? chatId === undefined && (parsed || signedOut) : listId === undefined) {
      // A parsed link may never mount a reader (e.g. no workspace access). Cancel even
      // during the two frames if the chat subscribes while the browser is busy.
      if (fallback !== undefined) return;
      const timer = setTimeout(() => afterPaint(() => {
        if (scheduled || fallback !== timer) return;
        fallback = undefined;
        // The browser can be idle while JSPI has suspended the very frame opening
        // the link. Give the reader a chance to subscribe after that frame returns.
        if (target && deferIfBusy?.(check)) return;
        scheduled = true;
        warm();
      }), 3000); // timer: pages without a chat view still warm after first paint
      fallback = timer;
    } else {
      clearTimeout(fallback);
      fallback = undefined;
    }
  }

  return {
    sent(message: unknown) {
      if (scheduled || ready) return;
      const m = message as {
        id?: number; subscribe?: Chat & { topic?: string };
        call?: string; params?: { chat?: Chat; left?: Chat };
      } | null;
      if (target && m?.call === "client.focus") {
        // The drawn list reports "end" even away from the bottom. A handoff omits it.
        // Once the link opened, leaving it or drawing a different chat also suffices.
        const { chat, left } = m.params ?? {};
        const opened = parsed || chatId !== undefined;
        if ((opened && matches(left)) || (chat?.station && chat.session && typeof chat.end === "boolean" && (opened || matches(chat)))) {
          ready = true;
          check();
        }
        return;
      }
      if (typeof m?.id !== "number") return;
      const sub = m.subscribe;
      if (sub?.topic === "chats" || (!target && sub?.topic === "chat")) listId = m.id;
      else if (!target) return;
      else if (sub?.topic === "accounts") accountsId = m.id;
      else if (m.call === "link.parse" && !parsed) parseId = m.id;
      else if (sub?.topic === "chat" && matches(sub)) chatId = m.id;
      else return;
      check();
    },
    received(message: unknown) {
      if (scheduled || ready) return;
      const m = message as { id?: number; ok?: Link | null; value?: unknown; error?: unknown } | null;
      if (typeof m?.id !== "number") return;
      if (m.id === listId) answered = true;
      else if (m.id === accountsId && Array.isArray(m.value)) signedOut = m.value.length === 0;
      else if (m.id === parseId && ("ok" in m || m.error)) {
        // The core follows a moved session or a station replacement.
        parsed = true;
        parseId = undefined;
        const link = m.error ? null : m.ok;
        const session = link?.opens === "chat" ? link.chat : link?.opens === "item" && !link.service ? link.session : null;
        const next = link?.workspace && link.station && !link.history && session
          ? { station: link.workspace + "/" + link.station, session } : null;
        if (!next || !matches(next)) chatId = undefined;
        target = next;
      } else if (m.id === chatId) {
        // A hidden tab may draw without reporting focus. Its animation frames resume on return.
        ready = !!m.error || ("value" in m && globalThis.document?.visibilityState === "hidden");
      } else return;
      check();
    },
    visible() {
      visible = true;
      check();
    },
  };
}
