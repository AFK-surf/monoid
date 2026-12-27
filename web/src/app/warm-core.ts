// The first frame can just be the shell. Let the app draw its first chat list (or an
// open chat) before asking the worker to spend bandwidth on the rest of the core.
export function warmAfterView(warm: () => void) {
  let wanted: number | undefined;
  let visible = false, answered = false, scheduled = false;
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
      if (scheduled || answered) return;
      const m = message as { id?: number; subscribe?: { topic?: string } } | null;
      const topic = m?.subscribe?.topic;
      if ((topic === "chats" || topic === "chat") && typeof m?.id === "number") {
        wanted = m.id;
        clearTimeout(fallback);
      }
    },
    received(id: unknown) {
      if (wanted === undefined || id !== wanted || answered) return;
      answered = true;
      schedule();
    },
    visible() {
      visible = true;
      if (answered) schedule();
      else if (wanted === undefined) fallback = setTimeout(schedule, 3000); // timer: pages without a chat view still warm after first paint
    },
  };
}
