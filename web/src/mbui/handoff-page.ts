// The page shown in place of the app while a link goes to the desktop app, or may (boot-gate.ts): drawn by the page
// itself, nothing of the app fetched. Two ways it stands:
// - `opened`: the link was handed to the desktop app (the person chose so before, or just now): open it there again,
//   go on in the browser (signing in there, where nobody is), or let go of the desktop app for later links.
// - `offer`: nobody is signed in and the link could open in the desktop app: open it there (remembered, as the app's
//   own offer is: link-handoff.ts), or sign in on the web.
// Its look is gpu-page.ts's (web/ui/src/palette.ts's colours written out, light or dark and motion as mbui.html's first
// scripts set the root, the safe area by its vars), its words the catalog's web-boot part (gpu.ts `bootText`).
import interLatin from "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?url";
import { NAME } from "../channel.ts";
import { handoffWords, type HandoffState, langFor, type Lang } from "./gpu.ts";

// (A title or a button in Japanese breaks between phrases, not mid-word: `word-break: auto-phrase`, where the browser
// has it; a lead of several lines fills them.)
// The card's corner is 26; its buttons are 6 in from its edge, so theirs is 20 (a pill 40 tall).
const STYLE = `
@font-face { font-family: "Inter"; src: url("${interLatin}") format("woff2"); font-weight: 100 900; font-display: swap; }
#handoff {
  --ground: #F5F3EF; --card: #FFFFFF; --panel: #F6F5F1; --ink: #24272B; --muted: #565B62; --line: #322D2424;
  --hover: #26211711; --primary: #24272B; --primary-hover: #41464C; --on-primary: #FFFFFF;
  --focus: #DC5929; --shadow: #13161B1A;
  position: fixed; inset: 0; z-index: 2; overflow: auto; display: flex; box-sizing: border-box;
  padding: max(24px, var(--safe-top)) max(16px, var(--safe-right)) max(24px, var(--safe-bottom)) max(16px, var(--safe-left));
  background: var(--ground); color: var(--ink);
  font: 400 14px/20px "Inter", system-ui, -apple-system, "PingFang SC", "Noto Sans CJK SC", "Segoe UI", sans-serif;
  -webkit-font-smoothing: antialiased; text-size-adjust: 100%;
}
:root[data-theme="dark"] #handoff {
  --ground: #1F2023; --card: #26272B; --panel: #2C2D31; --ink: #E9E9EA; --muted: #A8AAAE; --line: #E9E9EA19;
  --hover: #FFFFFF0D; --primary: #ECEDED; --primary-hover: #D3D4D6; --on-primary: #1F2023;
  --focus: #E97342; --shadow: #00000040;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) #handoff {
    --ground: #1F2023; --card: #26272B; --panel: #2C2D31; --ink: #E9E9EA; --muted: #A8AAAE; --line: #E9E9EA19;
    --hover: #FFFFFF0D; --primary: #ECEDED; --primary-hover: #D3D4D6; --on-primary: #1F2023;
    --focus: #E97342; --shadow: #00000040;
  }
}
#handoff *, #handoff *::before { box-sizing: border-box; }
#handoff .card {
  margin: auto; width: 100%; max-width: 400px; padding: 6px; display: flex; flex-direction: column; gap: 6px;
  background: var(--card); border-radius: 26px; box-shadow: 0 0 0 1px var(--line), 0 8px 24px var(--shadow);
}
#handoff .head { padding: 18px 18px 12px; display: flex; flex-direction: column; gap: 12px; }
#handoff .mark { width: 32px; height: 32px; display: block; color: var(--ink); }
#handoff h1 { margin: 0; font-size: 18px; line-height: 26px; font-weight: 600; letter-spacing: -0.01em; text-wrap: balance; word-break: auto-phrase; }
#handoff .lead { margin: 0; color: var(--muted); text-wrap: pretty; }
#handoff .actions { display: flex; flex-direction: column; gap: 6px; }
#handoff button {
  font: inherit; font-weight: 500; cursor: pointer; border: 0; margin: 0; -webkit-tap-highlight-color: transparent;
  width: 100%; min-height: 40px; padding: 10px 20px; border-radius: 999px; text-wrap: balance; word-break: auto-phrase;
  transition: background-color 150ms ease-out, transform 100ms ease-out;
}
#handoff button:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
#handoff button:active { transform: scale(0.97); }
#handoff .primary { color: var(--on-primary); background: var(--primary); }
#handoff .primary:hover { background: var(--primary-hover); }
#handoff .secondary { color: var(--ink); background: var(--panel); box-shadow: inset 0 0 0 1px var(--line); }
#handoff .secondary:hover { background: color-mix(in srgb, var(--ink) 6%, var(--panel)); }
#handoff .quiet { color: var(--muted); background: transparent; }
#handoff .quiet:hover { color: var(--ink); background: var(--hover); }
:root[data-reduced-motion] #handoff button { transition: none; }
:root[data-reduced-motion] #handoff button:active { transform: none; }
`;

/** still.fail's mark in one colour (web/public/mark.svg's shape, its face cut out of it). */
const MARK = `<svg class="mark" viewBox="0 0 32 32" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M7.2 0h17.6A7.2 7.2 0 0 1 32 7.2v17.6a7.2 7.2 0 0 1-7.2 7.2H7.2A7.2 7.2 0 0 1 0 24.8V7.2A7.2 7.2 0 0 1 7.2 0ZM10.37 13.12a2.11 2.11 0 1 0 0 4.22a2.11 2.11 0 1 0 0-4.22ZM21.63 13.12a2.11 2.11 0 1 0 0 4.22a2.11 2.11 0 1 0 0-4.22ZM5.73 21.7a1.245 1.245 0 0 0 0 2.49h2.11a1.245 1.245 0 0 0 0-2.49ZM24.16 21.7a1.245 1.245 0 0 0 0 2.49h2.11a1.245 1.245 0 0 0 0-2.49Z"/></svg>`;

/** What the person can do from the page (start.ts does it). */
export interface HandoffActs {
  /** Open the link in the desktop app (again). */
  open(): void;
  /** Go on in the browser: the app, or the sign-in page where nobody is signed in. */
  web(): void;
  /** Let go of the desktop app for later links, and go on in the browser. */
  stay(): void;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

function lang(): Lang {
  let kept: string | null = null;
  try {
    kept = localStorage.getItem("stillfail.prefs");
  } catch {
    kept = null;
  }
  return langFor(navigator.language || "", kept);
}

/** The page put up, or put to `state` where it is up already; `acts` what its buttons do. In the `offer` state, its
 *  second button is `acts.web` (signing in) and its first `acts.open`. */
export function showHandoff(state: HandoffState, acts: HandoffActs): void {
  const l = lang();
  // (the product this host is, by its channel's name: the test channel's desktop app is the one its scheme opens,
  // link-handoff.ts appScheme)
  const w = handoffWords(state, l, NAME);
  document.documentElement.lang = l === "zh" ? "zh-CN" : l;
  if (!document.getElementById("handoff-style")) {
    const style = el("style");
    style.id = "handoff-style";
    style.textContent = STYLE;
    document.head.append(style);
  }
  let page = document.getElementById("handoff");
  if (!page) {
    page = el("main");
    page.id = "handoff";
    document.body.append(page);
  }
  const card = el("div", "card");
  card.setAttribute("role", "status");
  const head = el("div", "head");
  head.innerHTML = MARK;
  head.append(el("h1", "", w.title), el("p", "lead", w.lead));
  const actions = el("div", "actions");
  const button = (cls: string, text: string, act: () => void) => {
    const b = el("button", cls, text);
    b.type = "button";
    b.onclick = act;
    actions.append(b);
    return b;
  };
  button("primary", w.primary, acts.open);
  button("secondary", w.secondary, acts.web);
  if (w.quiet !== null) button("quiet", w.quiet, acts.stay);
  card.append(head, actions);
  page.replaceChildren(card);
}

/** The page taken away (the app, the sign-in page or the guide comes in its place). */
export function hideHandoff(): void {
  document.getElementById("handoff")?.remove();
}
