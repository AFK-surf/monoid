// Runs first inside an inline visualization's frame (Viz.tsx). The frame is sandboxed without its page's origin, so
// the two only talk by messages: the frame says how tall its content is, the page says when its theme changes (the
// --e-* tokens viz.css maps), and the frame draws the tooltip of any element with data-tooltip.
//
// The widget's API is window.openai, as Codex's Visualize names it (and window.ember, as widgets written before
// 2026-11-05 call it): widgetState and setWidgetState keep what the widget wants back when it is shown again,
// sendFollowUpMessage puts words in the chat's composer for the person to send — only on their click or key.
(() => {
  const root = document.documentElement;
  // The page is the parent in a message; opened beside the chat it is the top, over the preview's own frame
  // (Preview.tsx), which takes no notice.
  const pages = parent === top ? [parent] : [parent, top];
  const post = (message) => { for (const page of pages) page.postMessage({ vizMessage: true, ...message }, "*"); };

  const given = document.getElementById("viz-state");
  let state = JSON.parse(given?.textContent || "{}").widgetState ?? null;
  given?.remove();
  const api = {
    get widgetState() { return state; },
    setWidgetState(next) {
      const json = JSON.stringify(next ?? null);
      if (json.length > 16 * 1024) return Promise.reject(new Error("widgetState is over 16 KiB"));
      state = JSON.parse(json);
      post({ type: "state", state });
      return Promise.resolve();
    },
    sendFollowUpMessage({ prompt } = {}) {
      if (typeof prompt !== "string" || !prompt.trim()) return Promise.reject(new Error("sendFollowUpMessage needs a prompt"));
      // Only as the person acts: a widget cannot write to the chat by itself.
      if (navigator.userActivation && !navigator.userActivation.isActive) return Promise.reject(new Error("sendFollowUpMessage needs a click or key press"));
      post({ type: "followup", prompt });
      return Promise.resolve();
    },
  };
  Object.defineProperty(window, "ember", { value: api });
  Object.defineProperty(window, "openai", { value: api });

  let last = 0;
  const sendHeight = () => {
    const height = Math.ceil(Math.max(document.body?.scrollHeight ?? 0, document.body?.getBoundingClientRect().height ?? 0));
    if (height !== last) {
      last = height;
      post({ type: "height", height });
    }
  };
  addEventListener("message", (event) => {
    if (!pages.includes(event.source) || !event.data?.vizMessage) return;
    if (event.data.type === "theme") {
      for (const [name, value] of Object.entries(event.data.tokens ?? {})) root.style.setProperty(name, value);
      root.dataset.theme = event.data.scheme;
      root.style.colorScheme = event.data.scheme;
      // A face chosen since the frame was written: its stylesheet too.
      for (const href of event.data.sheets ?? []) {
        if (![...document.querySelectorAll("link[rel=stylesheet]")].some((l) => l.href === href)) document.head.append(Object.assign(document.createElement("link"), { rel: "stylesheet", href }));
      }
      // For charts drawn with resolved colours (a canvas, a chart library): redraw on this (ember-viz:theme as widgets
      // written before 2026-11-05 listen for it).
      for (const name of ["viz:theme", "ember-viz:theme"]) dispatchEvent(new CustomEvent(name, { detail: { scheme: event.data.scheme } }));
    } else if (event.data.type === "leave") {
      hide();
    }
  });

  let tip = null;
  let tipOpen = false;
  const tellTip = (open) => {
    if (tipOpen === open) return;
    tipOpen = open;
    if (parent !== window) post({ type: "tooltip", open });
  };
  const fit = (text) => {
    tip.className = "viz-tooltip";
    tip.style.left = "4px";
    tip.style.top = "4px";
    tip.style.removeProperty?.("--viz-tip-cols");
    tip.style.removeProperty?.("max-height");
    tip.textContent = text;
    const availH = Math.max(0, innerHeight - 8);
    const availW = Math.max(0, innerWidth - 8);
    const capHeight = () => {
      if (availH > 0 && tip.getBoundingClientRect().height > availH + 0.5) {
        tip.className += " is-scrollable";
        tip.style.maxHeight = `${Math.max(24, availH)}px`;
      }
    };
    if (tip.getBoundingClientRect().height <= availH) return;
    const lines = text.split("\n");
    if (lines.length < 2) {
      capHeight();
      return;
    }
    const hasHead = lines.length > 2 && !lines[0].includes(": ");
    const head = hasHead ? lines[0] : null;
    const rows = hasHead ? lines.slice(1) : lines;
    tip.className = "viz-tooltip is-compact";
    const grid = document.createElement("div");
    grid.className = "viz-tooltip-grid";
    rows.forEach((line, i) => {
      if (i > 0) grid.append("\n");
      const item = document.createElement("span");
      item.textContent = line;
      grid.append(item);
    });
    if (head !== null) {
      const title = document.createElement("div");
      title.className = "viz-tooltip-head";
      title.textContent = head;
      tip.replaceChildren(title, "\n", grid);
    } else {
      tip.replaceChildren(grid);
    }
    const maxCols = Math.min(rows.length, 6);
    let bestCols = 1;
    tip.style.setProperty?.("--viz-tip-cols", "1");
    let bestH = tip.getBoundingClientRect().height;
    for (let cols = 2; cols <= maxCols; cols++) {
      tip.style.setProperty?.("--viz-tip-cols", String(cols));
      const rect = tip.getBoundingClientRect();
      if (rect.height <= availH && rect.width <= availW + 0.5) return;
      if (rect.height < bestH && rect.width <= availW + 0.5) {
        bestH = rect.height;
        bestCols = cols;
      }
    }
    tip.style.setProperty?.("--viz-tip-cols", String(bestCols));
    capHeight();
  };
  const place = (target) => {
    const r = target.getBoundingClientRect();
    const t = tip.getBoundingClientRect();
    const maxLeft = Math.max(4, innerWidth - t.width - 4);
    const left = Math.min(Math.max(4, r.left + r.width / 2 - t.width / 2), maxLeft);
    const maxTop = Math.max(4, innerHeight - t.height - 4);
    let top = r.top - t.height - 6;
    if (top < 4) {
      const below = r.bottom + 6;
      top = below <= maxTop ? below : maxTop;
    }
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  };
  const show = (target) => {
    const text = target.getAttribute("data-tooltip");
    if (!text) return hide();
    tip ??= Object.assign(document.createElement("div"), { className: "viz-tooltip", role: "tooltip" });
    document.body.append(tip);
    fit(text);
    place(target);
    tellTip(true);
  };
  const hide = () => {
    tip?.remove();
    tellTip(false);
  };
  addEventListener("pointerover", (e) => {
    if (tip && tip.contains?.(e.target)) return;
    const t = e.target.closest?.("[data-tooltip]");
    t ? show(t) : hide();
  });
  addEventListener("pointermove", (e) => {
    if (tipOpen || e.pointerType === "touch") return;
    const t = e.target.closest?.("[data-tooltip]");
    if (t) show(t);
  });
  addEventListener("pointerdown", (e) => {
    if (tip && tip.contains?.(e.target)) return;
    const t = e.target.closest?.("[data-tooltip]");
    t ? show(t) : hide();
  });
  addEventListener("focusin", (e) => { const t = e.target.closest?.("[data-tooltip]"); t ? show(t) : hide(); });
  addEventListener("focusout", (e) => { if (!e.relatedTarget?.closest?.("[data-tooltip]")) hide(); });
  root.addEventListener("pointerleave", (e) => { if (e?.pointerType !== "touch") hide(); });
  addEventListener("blur", hide);
  addEventListener("scroll", (e) => { if (e?.target !== tip) hide(); }, true);

  addEventListener("DOMContentLoaded", () => {
    sendHeight();
    new ResizeObserver(sendHeight).observe(document.body);
  });
  // Shown only once it is drawn in its own faces (Viz.tsx hides it till then): no empty or unstyled frame flashing first.
  addEventListener("load", () => {
    sendHeight();
    document.fonts.ready.then(() => { sendHeight(); post({ type: "ready" }); });
  });
  addEventListener("error", (e) => post({ type: "error", message: String(e.message ?? e) }));
})();
