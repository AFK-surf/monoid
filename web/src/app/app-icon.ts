// The app's icon in a browser: the page's half of sfbase's app_icon_choice.pion, asked by name through the app's own
// calls (`appIcon.state`, `appIcon.set <id>`: core.ts's appCalls) and saying what it made of a change on the
// `app_icon` channel as a native host does. Offered on monoid's hosts alone (client/i18n/brand.ts): what changes is this
// tab's icon only (`way: "tab"`), both of app.html's `rel="icon"` links (the PNG and the SVG) pointed at the icon's
// 64 px PNG (web/public/app-icons, pion/app/scripts/app-icons.py's) and back to what they were for the default; the
// home screen's icon (`apple-touch-icon`, the manifest's) is never touched. Kept in this browser's storage alone: a
// tab reads it once as it loads and puts it on (`appIconAtLoad`, before the app is drawn), and from then on says what
// it shows itself, changed only by its own `set`, so a change in one tab leaves the others as they are (the words say
// this tab's icon alone) and a tab opened or loaded again later takes the last one chosen.
import { productOf } from "../../../client/i18n/brand.ts";
import { APP_ICON_IDS } from "./app-icon-ids.ts";
const KEY = "monoid.appIcon";

type Post = (channel: string, json: string) => void;

/// The links an icon is put on, each with what it said before (put back for the default).
type Kept = { link: HTMLLinkElement; href: string; type: string; sizes: string };

/// What a page's storage and links are, as this module reads and writes them (a test's own).
export type Page = {
  host: string;
  get(): string | null;
  set(id: string): void;
  links(): HTMLLinkElement[];
};

const browserPage = (): Page => ({
  host: location.hostname,
  get: () => {
    try {
      return localStorage.getItem(KEY);
    } catch {
      return null;
    }
  },
  set: (id) => {
    if (id === "") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, id);
  },
  links: () => Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="icon"]')),
});

export class AppIcon {
  private kept: Kept[] | null = null;
  /// What this tab shows ("" the default): what was kept as it loaded, then what its own changes made it.
  private shown: string;

  private readonly post: Post;
  private readonly page: Page;

  constructor(post: Post, page: Page = browserPage()) {
    this.post = post;
    this.page = page;
    const id = this.page.get() ?? "";
    this.shown = APP_ICON_IDS.includes(id) ? id : "";
  }

  /// Whether this host offers icons: monoid's alone.
  offered(): boolean {
    return productOf(this.page.host).id === "monoid";
  }

  /// The icon this tab shows ("" the default).
  current(): string {
    return this.shown;
  }

  /// `appIcon.state`: what the app is offered ("" none).
  state(): string {
    if (!this.offered()) return "";
    const face = this.page.host === "monoid.zone" || this.page.host.endsWith(".monoid.zone") ? "beta" : "stable";
    return JSON.stringify({ icons: APP_ICON_IDS, current: this.current(), way: "tab", face });
  }

  /// The tab's links pointed at `id`'s icon, or back at what they were ("").
  show(id: string): void {
    if (this.kept === null) {
      this.kept = this.page.links().map((link) => ({
        link,
        href: link.getAttribute("href") ?? "",
        type: link.getAttribute("type") ?? "",
        sizes: link.getAttribute("sizes") ?? "",
      }));
    }
    for (const k of this.kept) {
      const put = (name: string, value: string) => (value === "" ? k.link.removeAttribute(name) : k.link.setAttribute(name, value));
      if (id === "") {
        put("type", k.type);
        put("sizes", k.sizes);
        put("href", k.href);
      } else {
        put("type", "image/png");
        put("sizes", "64x64");
        put("href", `/app-icons/${id}.png`);
      }
    }
  }

  /// `appIcon.set <id>`: kept and shown, then said; refused (kept as it was) where it is not one or cannot be kept.
  set(id: string): void {
    const before = this.current();
    if (!this.offered() || (id !== "" && !APP_ICON_IDS.includes(id))) {
      this.post("app_icon", JSON.stringify({ current: before, error: "unknown" }));
      return;
    }
    try {
      this.page.set(id);
    } catch {
      this.post("app_icon", JSON.stringify({ current: before, error: "storage" }));
      return;
    }
    this.shown = id;
    this.show(id);
    this.post("app_icon", JSON.stringify({ current: id }));
  }

  /// The app's own call `name` taken here (`appIcon.set`), or not.
  tell(name: string, arg: string): boolean {
    if (name !== "appIcon.set") return false;
    this.set(arg);
    return true;
  }
}

/// The icon kept put on as the page loads, on monoid's hosts.
export function appIconAtLoad(icon: AppIcon): void {
  if (icon.offered() && icon.current() !== "") icon.show(icon.current());
}
