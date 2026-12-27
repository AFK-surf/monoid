import { linkedChat } from "./link-handoff.ts";

// Take the initial link before the app starts rewriting the address as it navigates.
export function warmAfterView(warm: () => void, where: Pick<Location, "pathname" | "search">) {
  const target = linkedChat(where);
  let wanted: number | undefined;
  let visible = false, ready = false, scheduled = false;
  let fallback: ReturnType<typeof setTimeout> | undefined;

  function schedule() {
    if (!visible || scheduled) return;
    scheduled = true;
    clearTimeout(fallback);
    // The app consumes a reply on its next frame. Give that frame a chance to paint.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (typeof requestIdleCallback === "function") requestIdleCallback(warm, { timeout: 1500 });
      else setTimeout(warm, 0); // timer: yield to the browser when it has no idle callback
    }));
  }

  return {
    sent(message: unknown) {
      if (scheduled || ready) return;
      const m = message as {
        id?: number; subscribe?: { topic?: string };
        call?: string; params?: { chat?: { station?: string; session?: string; end?: boolean } };
      } | null;
      if (target) {
        // The sidebar can answer before the chat even subscribes. chat_read_node sends
        // "end" (true or false) once the drawn list reports its sight. A handoff omits it.
        const chat = m?.params?.chat;
        if (m?.call === "client.focus" && chat?.station === target.station &&
            chat.session === target.session && typeof chat.end === "boolean") {
          ready = true;
          schedule();
        }
        return;
      }
      const topic = m?.subscribe?.topic;
      if ((topic === "chats" || topic === "chat") && typeof m?.id === "number") {
        wanted = m.id;
        clearTimeout(fallback);
      }
    },
    received(id: unknown) {
      if (wanted === undefined || id !== wanted || ready) return;
      ready = true;
      schedule();
    },
    visible() {
      visible = true;
      if (ready) schedule();
      else if (!target && wanted === undefined) fallback = setTimeout(schedule, 3000); // timer: pages without a chat view still warm after first paint
    },
  };
}
