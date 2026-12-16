import assert from "node:assert/strict";
import test from "node:test";
import { AppIcon, appIconAtLoad, type Page } from "../web/src/app/app-icon.ts";

/** A tab's `rel="icon"` link as app.html has it: its attributes alone. */
function link(href: string, type: string, sizes = "") {
  const a = new Map<string, string>([["rel", "icon"], ["href", href], ["type", type]]);
  if (sizes) a.set("sizes", sizes);
  return {
    getAttribute: (n: string) => a.get(n) ?? null,
    setAttribute: (n: string, v: string) => void a.set(n, v),
    removeAttribute: (n: string) => void a.delete(n),
    attrs: a,
  } as unknown as HTMLLinkElement & { attrs: Map<string, string> };
}

/** A tab on `host`: its two icons, the browser's storage shared with the tabs given it (`store`), what it posts. */
function tab(host: string, store: { v: string | null; refuse?: boolean }) {
  const links = [link("/favicon-32.png", "image/png", "32x32"), link("/favicon.svg", "image/svg+xml")];
  const posts: unknown[] = [];
  const page: Page = {
    host,
    get: () => store.v,
    set: (id) => {
      if (store.refuse) throw new Error("QuotaExceededError");
      store.v = id === "" ? null : id;
    },
    links: () => links,
  };
  const icon = new AppIcon((channel, json) => posts.push([channel, JSON.parse(json)]), page);
  appIconAtLoad(icon);
  return { icon, links, posts };
}

const hrefs = (t: ReturnType<typeof tab>) => t.links.map((l) => l.getAttribute("href"));

test("monoid's hosts alone are offered icons; still.fail's tab is left as it is", () => {
  const store = { v: null };
  const sf = tab("app.still.fail", store);
  assert.equal(sf.icon.state(), "");
  sf.icon.set("05");
  assert.deepEqual(sf.posts, [["app_icon", { current: "", error: "unknown" }]]);
  assert.deepEqual(hrefs(sf), ["/favicon-32.png", "/favicon.svg"]);
  assert.equal(store.v, null);
  const m = tab("app.monoid.build", store);
  const s = JSON.parse(m.icon.state());
  assert.equal(s.way, "tab");
  assert.equal(s.face, "stable");
  assert.equal(s.current, "");
  assert.ok(s.icons.includes("01") && s.icons.includes("10"));
  assert.equal(JSON.parse(tab("app.monoid.zone", store).icon.state()).face, "beta");
});

test("a change shows on both icon links and back, the home screen's untouched", () => {
  const t = tab("app.monoid.build", { v: null });
  t.icon.set("07");
  assert.deepEqual(hrefs(t), ["/app-icons/07.png", "/app-icons/07.png"]);
  assert.deepEqual(t.links.map((l) => l.getAttribute("type")), ["image/png", "image/png"]);
  assert.deepEqual(t.posts.at(-1), ["app_icon", { current: "07" }]);
  t.icon.set("");
  assert.deepEqual(hrefs(t), ["/favicon-32.png", "/favicon.svg"]);
  assert.deepEqual(t.links.map((l) => l.getAttribute("type")), ["image/png", "image/svg+xml"]);
  assert.deepEqual(t.links.map((l) => l.getAttribute("sizes")), ["32x32", null]);
  assert.equal(JSON.parse(t.icon.state()).current, "");
});

test("two tabs: a change in one leaves the other showing and saying its own; a tab opened later takes the last", () => {
  const store = { v: null as string | null };
  const a = tab("app.monoid.build", store);
  const b = tab("app.monoid.build", store);
  a.icon.set("07");
  assert.equal(JSON.parse(a.icon.state()).current, "07");
  assert.equal(JSON.parse(b.icon.state()).current, "");
  assert.deepEqual(hrefs(b), ["/favicon-32.png", "/favicon.svg"]);
  // (the other tab picks the same: taken, not dropped as already shown)
  b.icon.set("07");
  assert.deepEqual(hrefs(b), ["/app-icons/07.png", "/app-icons/07.png"]);
  const c = tab("app.monoid.build", store);
  assert.equal(JSON.parse(c.icon.state()).current, "07");
  assert.deepEqual(hrefs(c), ["/app-icons/07.png", "/app-icons/07.png"]);
});

test("refused: storage that will not keep it, or an id not one of them, leaves the tab as it was", () => {
  const store = { v: "03" as string | null, refuse: true };
  const t = tab("app.monoid.build", store);
  assert.deepEqual(hrefs(t), ["/app-icons/03.png", "/app-icons/03.png"]);
  t.icon.set("05");
  assert.deepEqual(t.posts.at(-1), ["app_icon", { current: "03", error: "storage" }]);
  assert.deepEqual(hrefs(t), ["/app-icons/03.png", "/app-icons/03.png"]);
  store.refuse = false;
  t.icon.set("99");
  assert.deepEqual(t.posts.at(-1), ["app_icon", { current: "03", error: "unknown" }]);
  assert.equal(t.icon.tell("speech.start", ""), false);
  assert.equal(t.icon.tell("appIcon.set", ""), true);
  assert.deepEqual(hrefs(t), ["/favicon-32.png", "/favicon.svg"]);
  // (a kept id this build no longer has: the default)
  assert.equal(JSON.parse(tab("app.monoid.build", { v: "zz" }).icon.state()).current, "");
});
