import assert from "node:assert/strict";
import test from "node:test";
import { PageHistory, type HistoryPort, type Went } from "../web/src/app/page-history.ts";

class FaultyTab implements HistoryPort {
  entries: { state: unknown; url: string }[];
  at = 0;
  moves: string[] = [];
  #pending: number[] = [];
  onpop: () => void = () => {};
  syncGo = false;
  failPush = 0;
  failReplace = 0;
  failGo = 0;

  constructor(url: string, state: unknown = null) {
    this.entries = [{ state, url }];
  }
  state() { return this.entries[this.at]!.state; }
  here() { return this.entries[this.at]!.url; }
  push(state: unknown, to: string) {
    if (this.failPush > 0) {
      this.failPush--;
      throw new DOMException("pushState rate limited", "SecurityError");
    }
    this.entries.length = this.at + 1;
    this.entries.push({ state, url: to });
    this.at += 1;
    this.moves.push(`push ${to}`);
  }
  replace(state: unknown, to: string) {
    if (this.failReplace > 0) {
      this.failReplace--;
      throw new DOMException("replaceState rate limited", "SecurityError");
    }
    this.entries[this.at] = { state, url: to };
    this.moves.push(`replace ${to}`);
  }
  go(by: number) {
    if (this.failGo > 0) {
      this.failGo--;
      throw new DOMException("history.go refused", "SecurityError");
    }
    this.moves.push(`go ${by}`);
    if (this.syncGo) {
      this.person(by);
      return;
    }
    this.#pending.push(by);
  }
  land() {
    while (this.#pending.length > 0) this.person(this.#pending.shift()!);
  }
  person(by: number) {
    const to = this.at + by;
    if (to < 0 || to >= this.entries.length) return;
    this.at = to;
    this.onpop();
  }
  urls() { return this.entries.map((e) => e.url); }
}

function wire(tab: FaultyTab) {
  const went: Went[] = [];
  const h = new PageHistory(tab, (w) => went.push(w), () => (tab.here() === "/" ? "" : `https://app.example${tab.here()}`));
  tab.onpop = () => h.popped();
  return { h, went };
}

test("rate-limited pushState error keeps entry numbering aligned for subsequent replace and browser Back", () => {
  const tab = new FaultyTab("/");
  const { h, went } = wire(tab);
  h.place({ kind: "replace", path: "/o/ws/st/a", by: 0 });
  h.place({ kind: "push", path: "/o/ws/st/b", by: 1 });
  assert.deepEqual(tab.entries.map((e) => (e.state as { sf: number }).sf), [0, 1]);

  // Browser refuses pushState (e.g. Safari 100 calls / 30s rate limit).
  tab.failPush = 1;
  assert.doesNotThrow(() => h.place({ kind: "push", path: "/o/ws/st/c", by: 1 }));
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b"]);
  assert.deepEqual(tab.entries.map((e) => (e.state as { sf: number }).sf), [0, 1]);

  // Later replace must keep sf: 1 on the current entry, not stamp a skipped sf: 2.
  h.place({ kind: "replace", path: "/o/ws/st/b2", by: 0 });
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b2"]);
  assert.deepEqual(tab.entries.map((e) => (e.state as { sf: number }).sf), [0, 1]);

  // Browser Back must report go: -1 (not off-by-one go: -2).
  tab.person(-1);
  assert.deepEqual(went, [{ go: -1, link: "https://app.example/o/ws/st/a" }]);
});

test("replaceState or pushState errors during popstate landing or timeout drain do not throw or strand queued places", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tab = new FaultyTab("/");
  const { h, went } = wire(tab);
  h.place({ kind: "replace", path: "/o/ws/st/a", by: 0 });
  h.place({ kind: "push", path: "/o/ws/st/b", by: 1 });
  h.place({ kind: "push", path: "/o/ws/st/c", by: 1 });

  // Landing a go hits a transient replaceState SecurityError while a push is queued behind it.
  h.place({ kind: "go", path: "/o/ws/st/b-updated", by: -1 });
  h.place({ kind: "push", path: "/o/ws/st/d", by: 1 });
  tab.failReplace = 1;
  assert.doesNotThrow(() => tab.land());
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/d"]);
  assert.deepEqual(tab.entries.map((e) => (e.state as { sf: number }).sf), [0, 1, 2]);
  assert.deepEqual(went, []);

  // Timeout drain after an ignored go recovers when the first queued push throws and still applies the next replace.
  h.place({ kind: "go", path: "/o/ws/st/past-end", by: 1 });
  h.place({ kind: "push", path: "/o/ws/st/refused", by: 1 });
  h.place({ kind: "replace", path: "/o/ws/st/d-recovered", by: 0 });
  tab.land();
  tab.failPush = 1;
  assert.doesNotThrow(() => t.mock.timers.tick(1_000));
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/d-recovered"]);
  assert.deepEqual(tab.entries.map((e) => (e.state as { sf: number }).sf), [0, 1, 2]);
});

test("synchronous popstate during port.go matches the pending landing without bouncing back or dangling", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tab = new FaultyTab("/");
  tab.syncGo = true;
  const { h, went } = wire(tab);
  h.place({ kind: "replace", path: "/o/ws/st/a", by: 0 });
  h.place({ kind: "push", path: "/o/ws/st/b", by: 1 });
  h.place({ kind: "push", path: "/o/ws/st/c", by: 1 });

  h.place({ kind: "go", path: "/o/ws/st/b-sync", by: -1 });
  h.place({ kind: "push", path: "/o/ws/st/d", by: 1 });

  assert.deepEqual(went, [], "synchronous landing must not echo back to the app as a user navigation");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b-sync", "/o/ws/st/d"]);
  assert.deepEqual(tab.entries.map((e) => (e.state as { sf: number }).sf), [0, 1, 2]);
  t.mock.timers.tick(1_000);
  assert.deepEqual(went, []);
});

test("synchronous throw from port.go clears pending landing and timer so later updates apply immediately", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tab = new FaultyTab("/");
  const { h, went } = wire(tab);
  h.place({ kind: "replace", path: "/o/ws/st/a", by: 0 });
  h.place({ kind: "push", path: "/o/ws/st/b", by: 1 });

  tab.failGo = 1;
  assert.doesNotThrow(() => h.place({ kind: "go", path: "/o/ws/st/a", by: -1 }));
  // Because the failed go cleared #landing immediately, replace runs at once without waiting 1000ms.
  h.place({ kind: "replace", path: "/o/ws/st/b-now", by: 0 });
  assert.equal(tab.here(), "/o/ws/st/b-now");
  assert.deepEqual(tab.entries.map((e) => (e.state as { sf: number }).sf), [0, 1]);
  t.mock.timers.tick(1_000);
  assert.deepEqual(went, []);
});
