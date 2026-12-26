// The page shown in place of the app while a link goes to the desktop app, or may (boot-gate.ts): drawn by the page
// itself, nothing of the app fetched. Two ways it stands:
// - `opened`: the link was handed to the desktop app (the person chose so before, or just now): open it there again,
//   go on in the browser (signing in there, where nobody is), or let go of the desktop app for later links.
// - `offer`: nobody is signed in and the link could open in the desktop app: open it there (remembered, as the app's
//   own offer is: link-handoff.ts), or sign in on the web.
// - a monoid.link chat's link (`showJoin`): what it is, the desktop app to open it in, and where that is had; on a phone,
//   the link to copy.
// Its look is still.fail's stand-alone pages' (web/ui/src/standPage.tsx, cloud/src/page.ts: the illustration on the
// bare paper ground, centred title and lead, compact pill buttons in a row, quiet link under them), its colours from
// web/ui/src/palette.ts, light or dark and motion as app.html's first scripts set the root, the safe area by its vars,
// its words the catalog's web-boot part (gpu.ts `bootText`).
import interLatin from "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?url";
import { NAME, PRODUCT } from "../channel.ts";
import { copied } from "./copied.ts";
import { type JoinPlan, planJoin } from "./link-handoff.ts";
import { handoffWords, joinWords, type HandoffState, langFor, type Lang } from "./gpu.ts";

// (A title or a button in Japanese breaks between phrases, not mid-word: `word-break: auto-phrase`, where the browser
// has it; in Korean, at its spaces. A lead whose words break the line themselves is not balanced: only one whose lines are
// each short enough does.)
const STYLE = `
@font-face { font-family: "Inter"; src: url("${interLatin}") format("woff2"); font-weight: 100 900; font-display: swap; }
#handoff {
  --ground: #F5F3EF; --ink: #24272B; --muted: #565B62; --btn: #FFFFFF; --line-strong: #C1C4C9;
  --hover: #26211711; --primary: #24272B; --primary-hover: #41464C; --on-primary: #FFFFFF;
  --focus: #DC5929; --illus-ink: #24272B; --illus-line: #8A8C90; --illus-panel: #FFFFFF;
  position: fixed; inset: 0; z-index: 2; overflow: auto; overscroll-behavior: contain; display: flex; flex-direction: column;
  align-items: center; box-sizing: border-box; text-align: center;
  padding: max(32px, var(--safe-top)) max(24px, var(--safe-right)) max(48px, var(--safe-bottom)) max(24px, var(--safe-left));
  background: var(--ground); color: var(--ink);
  font: 400 14px/20px "Inter", system-ui, -apple-system, "PingFang SC", "Noto Sans CJK SC", "Segoe UI", sans-serif;
  -webkit-font-smoothing: antialiased; text-size-adjust: 100%;
}
:root[data-theme="dark"] #handoff {
  --ground: #1F2023; --ink: #E9E9EA; --muted: #A8AAAE; --btn: #26272B; --line-strong: #3D3F44;
  --hover: #FFFFFF0D; --primary: #ECEDED; --primary-hover: #D3D4D6; --on-primary: #1F2023;
  --focus: #E97342; --illus-ink: #E4E4E7; --illus-line: #8E9096; --illus-panel: #26282C;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) #handoff {
    --ground: #1F2023; --ink: #E9E9EA; --muted: #A8AAAE; --btn: #26272B; --line-strong: #3D3F44;
    --hover: #FFFFFF0D; --primary: #ECEDED; --primary-hover: #D3D4D6; --on-primary: #1F2023;
    --focus: #E97342; --illus-ink: #E4E4E7; --illus-line: #8E9096; --illus-panel: #26282C;
  }
}
#handoff *, #handoff *::before { box-sizing: border-box; }
#handoff .body {
  margin: auto 0; flex-shrink: 0; width: 100%; max-width: 420px; display: flex; flex-direction: column; align-items: center;
}
#handoff .illus { display: block; width: min(260px, 72vw); height: auto; }
#handoff h1 {
  margin: 8px 0 0; font-size: 20px; line-height: 28px; font-weight: 600; letter-spacing: -0.015em;
  text-wrap: balance; word-break: auto-phrase;
}
#handoff .lead {
  margin: 8px 0 0; max-width: 30em; font-size: 14px; line-height: 22px; color: var(--muted); text-wrap: balance;
  white-space: pre-line;
}
#handoff:lang(ko) * { word-break: keep-all; }
#handoff .actions {
  display: flex; flex-wrap: wrap; justify-content: center; gap: 10px; margin-top: 24px;
}
#handoff button {
  display: inline-flex; align-items: center; justify-content: center; margin: 0; border-radius: 999px;
  font: inherit; font-weight: 500; cursor: pointer; -webkit-tap-highlight-color: transparent;
  min-height: 38px; padding: 8px 20px; text-wrap: balance; word-break: auto-phrase;
  transition: background-color 150ms ease-out, border-color 150ms ease-out, color 150ms ease-out, transform 100ms ease-out;
}
#handoff button:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
#handoff button:active { transform: scale(0.97); }
#handoff .primary { border: 1px solid var(--primary); color: var(--on-primary); background: var(--primary); }
#handoff .primary:hover { background: var(--primary-hover); border-color: var(--primary-hover); }
#handoff .secondary { border: 1px solid var(--line-strong); color: var(--ink); background: var(--btn); }
#handoff .secondary:hover { background: color-mix(in srgb, var(--ink) 5%, var(--btn)); }
#handoff .foot { margin-top: 12px; display: flex; justify-content: center; }
#handoff .quiet {
  border: 0; min-height: 32px; padding: 6px 14px; font-size: 13px; line-height: 18px; font-weight: 400;
  color: var(--muted); background: transparent;
}
#handoff .quiet:hover { color: var(--ink); background: var(--hover); }
:root[data-reduced-motion] #handoff button { transition: none; }
:root[data-reduced-motion] #handoff button:active { transform: none; }
`;

/** still.fail's stand-alone page illustration (web/public/illus-sign-in.svg), reading #handoff's theme vars so an
 *  explicit `data-theme` light or dark setting styles it too. */
const ILLUS = `<svg class="illus" viewBox="0 0 360 200" width="260" height="144" aria-hidden="true"><path d="M78 112C108 112 108 61 138 61" fill="none" stroke="#E5704A" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="108" cy="86.5" r="3.5" fill="#E5704A"/><path d="M222 61C262 61 284 78 284 118" fill="none" stroke="#E5704A" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="268" cy="74.5" r="3.5" fill="#E5704A"/><path d="M78 142C138 142 194 136 254 136" fill="none" stroke="#E5704A" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="166" cy="139" r="3.5" fill="#E5704A"/><rect x="46" y="96" width="32" height="60" rx="7" fill="var(--illus-panel)" stroke="var(--illus-ink)" stroke-width="1.5"/><path d="M58 103H66" fill="none" stroke="var(--illus-ink)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M53 118H66M53 127H70" fill="none" stroke="var(--illus-line)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M59 138H71" fill="none" stroke="var(--illus-ink)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><rect x="138" y="34" width="84" height="54" rx="6" fill="var(--illus-panel)" stroke="var(--illus-ink)" stroke-width="1.5"/><path d="M150 49H182M150 60H200" fill="none" stroke="var(--illus-line)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M168 73H210" fill="none" stroke="var(--illus-ink)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><rect x="129" y="88" width="102" height="6" rx="3" fill="var(--illus-panel)" stroke="var(--illus-ink)" stroke-width="1.5"/><g><rect x="254" y="118" width="60" height="36" rx="8" fill="var(--illus-panel)" stroke="var(--illus-ink)" stroke-width="1.5"/><circle cx="277" cy="134" r="2.4" fill="var(--illus-ink)"/><circle cx="291" cy="134" r="2.4" fill="var(--illus-ink)"/><rect x="270.6" y="139" width="5" height="2.6" rx="1.3" fill="#F6BC9F"/><rect x="292.2" y="139" width="5" height="2.6" rx="1.3" fill="#F6BC9F"/><circle cx="306" cy="126" r="2.2" fill="#E5704A"/></g></svg>`;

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
  let browserLang = "";
  try {
    browserLang = typeof navigator === "object" ? navigator.language || "" : "";
  } catch {
    browserLang = "";
  }
  return langFor(browserLang, kept);
}

let renderGen = 0;
const copyTimers = new Set<number>();

function clearCopyTimers(): void {
  for (const id of copyTimers) clearTimeout(id);
  copyTimers.clear();
}

/** The page put up, or put to `state` where it is up already; `acts` what its buttons do. In the `offer` state, its
 *  second button is `acts.web` (signing in) and its first `acts.open`. */
export function showHandoff(state: HandoffState, acts: HandoffActs): void {
  const l = lang();
  // (the product this host is, by its channel's name: the test channel's desktop app is the one its scheme opens,
  // link-handoff.ts appScheme)
  const w = handoffWords(state, l, NAME);
  stand(l, w.title, w.lead, [{ words: w.primary, act: acts.open }, { words: w.secondary, act: acts.web }], w.quiet === null ? null : { words: w.quiet, act: acts.stay });
}

/** The page of a monoid.link chat's link: on a computer, opening it in the desktop app and where to have that; on a
 *  phone, that a computer opens it, and the link to copy there. */
export function showJoin(plan: JoinPlan): void {
  const l = lang();
  const w = joinWords(l, PRODUCT.id === "monoid" ? "Monoid" : PRODUCT.name);
  const { openUrl, downloadUrl, copyUrl } = plan;
  const buttons: Button[] = [];
  // Another chat link in this tab can change just the fragment, without loading the page again.
  // Read the link when pressed, including after Back or Forward.
  const current = () => planJoin(location, navigator.userAgent, navigator.maxTouchPoints);
  if (openUrl !== null) buttons.push({
    words: w.open,
    act: () => {
      const url = current()?.openUrl;
      if (url) location.assign(url);
    },
  });
  // (in a tab of its own: this page stays, to come back to once the app is there)
  if (downloadUrl !== null) buttons.push({ words: w.download, act: () => void window.open(downloadUrl, "_blank", "noopener") });
  let myRender = 0;
  if (copyUrl !== null) {
    let back: number | null = null;
    let copyGen = 0;
    buttons.push({
      words: w.copy,
      act: async (b) => {
        const url = current()?.copyUrl;
        if (!url) return;
        const myCopy = ++copyGen;
        let ok = false;
        try {
          ok = await copied(url);
        } catch {
          ok = false;
        }
        if (renderGen !== myRender || copyGen !== myCopy) return;
        b.textContent = ok ? w.copied : w.notCopied;
        if (back !== null) {
          clearTimeout(back);
          copyTimers.delete(back);
        }
        const timer = window.setTimeout(() => {
          copyTimers.delete(timer);
          if (back === timer) back = null;
          if (renderGen === myRender && copyGen === myCopy) b.textContent = w.copy;
        }, 1600); // (the words back once they were seen)
        back = timer;
        copyTimers.add(timer);
      },
    });
  }
  myRender = stand(l, w.title, openUrl === null ? w.onComputer : w.lead, buttons, null);
}

interface Button {
  readonly words: string;
  readonly act: (button: HTMLButtonElement) => void;
}

/** The page put up with these words and buttons, the first the one most want. */
function stand(l: Lang, title: string, lead: string, buttons: readonly Button[], quiet: Button | null): number {
  const myRender = ++renderGen;
  clearCopyTimers();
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
  const body = el("div", "body");
  body.setAttribute("role", "status");
  body.innerHTML = ILLUS;
  body.append(el("h1", "", title), el("p", "lead", lead));
  const actions = el("div", "actions");
  const button = (into: HTMLElement, cls: string, text: string, act: (button: HTMLButtonElement) => void) => {
    const b = el("button", cls, text);
    b.type = "button";
    b.setAttribute("aria-live", "polite");
    b.onclick = () => act(b);
    into.append(b);
    return b;
  };
  buttons.forEach((b, i) => button(actions, i === 0 ? "primary" : "secondary", b.words, b.act));
  if (buttons.length > 0) body.append(actions);
  if (quiet !== null) {
    const foot = el("div", "foot");
    button(foot, "quiet", quiet.words, quiet.act);
    body.append(foot);
  }
  page.replaceChildren(body);
  return myRender;
}

/** The page taken away (the app, the sign-in page or the guide comes in its place). */
export function hideHandoff(): void {
  renderGen++;
  clearCopyTimers();
  document.getElementById("handoff")?.remove();
  document.getElementById("handoff-style")?.remove();
}
