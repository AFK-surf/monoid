import assert from "node:assert/strict";
import test from "node:test";
import { PageHistory, type Place, type Went } from "../web/src/app/page-history.ts";
import { page, Tab } from "./web-page-history-tab.ts";

class FaultyTab extends Tab {
  syncGo = false;
  failPush = 0;
  failReplace = 0;
  failGo = 0;

  override push(state: unknown, to: string) {
    if (this.failPush > 0) {
      this.failPush--;
      throw new DOMException("pushState rate limited", "SecurityError");
    }
    super.push(state, to);
  }
  override replace(state: unknown, to: string) {
    if (this.failReplace > 0) {
      this.failReplace--;
      throw new DOMException("replaceState rate limited", "SecurityError");
    }
    super.replace(state, to);
  }
  override go(by: number) {
    if (this.failGo > 0) {
      this.failGo--;
      throw new DOMException("history.go refused", "SecurityError");
    }
    if (this.syncGo) {
      this.moves.push(`go ${by}`);
      this.person(by);
      return;
    }
    super.go(by);
  }
}

/// Faithful mirror of Pion's `app_history.pion:204-318` + `web_history.pion:138-245`
/// so browser Back/Forward and in-app Back/Forward are verified end to end.
class AppHistory {
  back: string[] = [];
  now = "";
  forward: string[] = [];
  webPlaceAt = 0;
  webPlacePath = "";
  webPlaceLed = false;
  readonly tab: FaultyTab;
  readonly h: PageHistory;
  readonly went: Went[] = [];

  constructor(tab: FaultyTab) {
    this.tab = tab;
    this.h = new PageHistory(
      tab,
      (w) => {
        this.went.push(w);
        this.#webHistoryWent(w.go, w.link);
      },
      () => (tab.here() === "/" ? "" : `https://app.example${tab.here()}`),
    );
    tab.onpop = () => this.h.popped();
  }

  #note(pushed: boolean): void {
    if (this.webPlaceLed || this.now === "") return;
    const at = this.back.length;
    const path = this.now;
    const by = at - this.webPlaceAt;
    let kind: Place["kind"];
    if (this.webPlacePath === "") kind = "replace";
    else if (pushed && by === 1) kind = "push";
    else if (by !== 0) kind = "go";
    else if (path !== this.webPlacePath) kind = "replace";
    else return;
    this.webPlaceAt = at;
    this.webPlacePath = path;
    this.h.place({ kind, path, by });
  }

  start(path: string): void {
    this.now = path;
    this.#note(false);
  }

  open(path: string): void {
    if (this.webPlaceLed) {
      this.webPlaceLed = false;
      this.now = path;
      this.#note(false);
      return;
    }
    if (this.now !== "" && this.now !== path) {
      this.back.push(this.now);
      this.forward.length = 0;
      this.now = path;
      this.#note(true);
      return;
    }
    this.now = path;
    this.#note(false);
  }

  replace(path: string): void {
    this.now = path;
    this.#note(false);
  }

  appBack(): void {
    assert.ok(this.back.length > 0, "expected an in-app back entry");
    this.forward.push(this.now);
    this.now = this.back.pop()!;
    this.#note(false);
  }

  appForward(): void {
    assert.ok(this.forward.length > 0, "expected an in-app forward entry");
    this.back.push(this.now);
    this.now = this.forward.pop()!;
    this.#note(false);
  }

  #canStep(by: number): boolean {
    return by < 0 ? this.back.length + by >= 0 : this.forward.length - by >= 0;
  }

  #stepBy(by: number): void {
    if (by < 0) {
      const target = this.back.length + by;
      this.forward.push(this.now);
      for (let k = this.back.length - 1; k > target; k--) this.forward.push(this.back[k]!);
      this.now = this.back[target]!;
      this.back.length = target;
    } else if (by > 0) {
      const target = this.forward.length - by;
      this.back.push(this.now);
      for (let k = this.forward.length - 1; k > target; k--) this.back.push(this.forward[k]!);
      this.now = this.forward[target]!;
      this.forward.length = target;
    }
    this.#note(false);
  }

  #webHistoryWent(by: number, link: string): void {
    if (by !== 0 && this.#canStep(by)) {
      this.webPlaceAt += by;
      this.#stepBy(by);
      return;
    }
    this.webPlaceLed = true;
    this.back.length = 0;
    this.forward.length = 0;
    this.webPlaceAt = 0;
    this.webPlacePath = "";
    const path = link === "" ? "/" : new URL(link).pathname;
    this.open(path);
  }
}

test("failed pushState on A -> B -> C keeps browser Back aligned with Pion and browser Forward on B", () => {
  const tab = new FaultyTab("/");
  const app = new AppHistory(tab);
  app.start("/o/ws/st/a");
  app.open("/o/ws/st/b");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b"]);

  // Browser refuses pushState when opening C; Pion has already moved to C with back = [A, B].
  tab.failPush = 1;
  assert.doesNotThrow(() => app.open("/o/ws/st/c"));
  assert.equal(app.now, "/o/ws/st/c");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b"]);
  assert.deepEqual(tab.entries.map((e) => (e.state as { sf: number }).sf), [0, 1]);

  // Browser Back moves tab from B (sf: 1) to A (sf: 0); Pion must land on A (go: -2), NOT B (go: -1).
  tab.person(-1);
  assert.deepEqual(app.went, [{ go: -2, link: "https://app.example/o/ws/st/a" }]);
  assert.equal(app.now, "/o/ws/st/a");
  assert.equal(tab.here(), "/o/ws/st/a");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b"]);

  // Browser Forward moves tab back to B (sf: 1) and lands Pion on B.
  tab.person(1);
  assert.deepEqual(app.went[1], { go: 1, link: "https://app.example/o/ws/st/b" });
  assert.equal(app.now, "/o/ws/st/b");
  assert.equal(tab.here(), "/o/ws/st/b");
});

test("failed pushState on A -> B -> C preserves [A, B] on in-app Back and heals C on in-app Forward", () => {
  const tab = new FaultyTab("/");
  const app = new AppHistory(tab);
  app.start("/o/ws/st/a");
  app.open("/o/ws/st/b");

  tab.failPush = 1;
  app.open("/o/ws/st/c");
  assert.equal(app.now, "/o/ws/st/c");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b"]);

  // In-app Back from C -> B: tab is already on B, so entry A must NOT be overwritten into [B, B].
  app.appBack();
  tab.land();
  assert.equal(app.now, "/o/ws/st/b");
  assert.equal(tab.here(), "/o/ws/st/b");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b"]);
  assert.deepEqual(app.went, []);

  // In-app Back from B -> A moves tab to A cleanly.
  app.appBack();
  tab.land();
  assert.equal(app.now, "/o/ws/st/a");
  assert.equal(tab.here(), "/o/ws/st/a");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b"]);
  assert.deepEqual(app.went, []);

  // In-app Forward A -> B lands on B.
  app.appForward();
  tab.land();
  assert.equal(app.now, "/o/ws/st/b");
  assert.equal(tab.here(), "/o/ws/st/b");

  // In-app Forward B -> C while pushState is still refused keeps [A, B] intact and Browser Back still hits A.
  tab.failPush = 1;
  app.appForward();
  tab.land();
  assert.equal(app.now, "/o/ws/st/c");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b"]);
  app.appBack();
  tab.land();
  assert.equal(app.now, "/o/ws/st/b");

  // Once pushState works again, in-app Forward B -> C heals the missing entry and URL bar.
  app.appForward();
  tab.land();
  assert.equal(app.now, "/o/ws/st/c");
  assert.equal(tab.here(), "/o/ws/st/c");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/c"]);
  assert.deepEqual(tab.entries.map((e) => (e.state as { sf: number }).sf), [0, 1, 2]);
  assert.deepEqual(app.went, []);
});

test("failed pushState in the middle (A -> B -> C(fail) -> D) keeps browser and in-app navigation and branching exact", () => {
  const tab = new FaultyTab("/");
  const app = new AppHistory(tab);
  app.start("/o/ws/st/a");
  app.open("/o/ws/st/b");
  tab.failPush = 1;
  app.open("/o/ws/st/c");
  app.open("/o/ws/st/d");

  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/d"]);
  assert.deepEqual(tab.entries.map((e) => (e.state as { sf: number }).sf), [0, 1, 3]);

  // Browser Back from D jumps over missing C straight to B (go: -2); Browser Forward returns to D (go: 2).
  tab.person(-1);
  assert.equal(app.now, "/o/ws/st/b");
  assert.equal(tab.here(), "/o/ws/st/b");
  tab.person(1);
  assert.equal(app.now, "/o/ws/st/d");
  assert.equal(tab.here(), "/o/ws/st/d");

  // In-app Back D -> C -> B -> A and Forward A -> B -> C -> D never overwrite D or A.
  app.appBack();
  tab.land();
  assert.equal(app.now, "/o/ws/st/c");
  app.replace("/o/ws/st/c-renamed");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/d"]);

  app.appBack();
  tab.land();
  assert.equal(app.now, "/o/ws/st/b");
  assert.equal(tab.here(), "/o/ws/st/b");

  app.appBack();
  tab.land();
  assert.equal(app.now, "/o/ws/st/a");
  assert.equal(tab.here(), "/o/ws/st/a");

  app.appForward();
  tab.land();
  assert.equal(app.now, "/o/ws/st/b");
  assert.equal(tab.here(), "/o/ws/st/b");
  app.appForward();
  tab.land();
  assert.equal(app.now, "/o/ws/st/c-renamed");
  app.appForward();
  tab.land();
  assert.equal(app.now, "/o/ws/st/d");
  assert.equal(tab.here(), "/o/ws/st/d");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/d"]);

  // Branching from unbacked C (in-app Back D -> C, then open E) reuses slot sf: 3 instead of duplicating it.
  app.appBack();
  tab.land();
  app.open("/o/ws/st/e");
  assert.equal(app.now, "/o/ws/st/e");
  assert.equal(tab.here(), "/o/ws/st/e");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/e"]);
  assert.deepEqual(tab.entries.map((e) => (e.state as { sf: number }).sf), [0, 1, 3]);
  tab.person(-1);
  assert.equal(app.now, "/o/ws/st/b");
  assert.equal(tab.here(), "/o/ws/st/b");
});

test("reloaded tab with pre-existing forward entry relocates by link when browser hits a colliding refused push number", () => {
  const tab = new FaultyTab("/o/ws/st/a", { sf: 0 });
  tab.entries.push({ state: { sf: 1 }, url: "/o/ws/st/b" });
  tab.entries.push({ state: { sf: 2 }, url: "/o/ws/st/x" });
  tab.at = 1;
  const app = new AppHistory(tab);
  app.start("/o/ws/st/b");

  // Push C fails on sf: 2 while pre-reload entry X still occupies sf: 2 ahead in browser history.
  tab.failPush = 1;
  app.open("/o/ws/st/c");
  assert.equal(app.now, "/o/ws/st/c");

  // Browser Forward lands on stale X (sf: 2): must relocate by link (go: 0), NOT ignore as by === 0.
  tab.person(1);
  assert.deepEqual(app.went, [{ go: 0, link: "https://app.example/o/ws/st/x" }]);
  assert.equal(app.now, "/o/ws/st/x");
  assert.equal(tab.here(), "/o/ws/st/x");

  // Reloaded tab again: Browser Back after failed push C sends go: -2, which exceeds Pion's [B] and opens A by link.
  const tab2 = new FaultyTab("/o/ws/st/a", { sf: 0 });
  tab2.entries.push({ state: { sf: 1 }, url: "/o/ws/st/b" });
  tab2.at = 1;
  const app2 = new AppHistory(tab2);
  app2.start("/o/ws/st/b");
  tab2.failPush = 1;
  app2.open("/o/ws/st/c");
  tab2.person(-1);
  assert.deepEqual(app2.went, [{ go: -2, link: "https://app.example/o/ws/st/a" }]);
  assert.equal(app2.now, "/o/ws/st/a");
  assert.equal(tab2.here(), "/o/ws/st/a");
});

test("replace after refused pushState does not overwrite B while refused and heals C once pushState recovers", () => {
  const tab = new FaultyTab("/");
  const app = new AppHistory(tab);
  app.start("/o/ws/st/a");
  app.open("/o/ws/st/b");

  tab.failPush = 2;
  app.open("/o/ws/st/new-c");
  // Still rate-limited: replacing new-c with its real session must not clobber B.
  app.replace("/o/ws/st/c-real");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b"]);
  assert.deepEqual(tab.entries.map((e) => (e.state as { sf: number }).sf), [0, 1]);

  // Once pushState recovers, the next replace on C creates C's own entry cleanly.
  app.replace("/o/ws/st/c-final");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/c-final"]);
  assert.deepEqual(tab.entries.map((e) => (e.state as { sf: number }).sf), [0, 1, 2]);
});

test("replaceState or pushState errors during popstate landing or timeout drain do not throw or strand queued places", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tab = new FaultyTab("/");
  const { h, went } = page(tab);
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

  // Timeout drain after an ignored go recovers when the first queued push throws and heals on the next replace.
  h.place({ kind: "go", path: "/o/ws/st/past-end", by: 1 });
  h.place({ kind: "push", path: "/o/ws/st/refused", by: 1 });
  h.place({ kind: "replace", path: "/o/ws/st/d-recovered", by: 0 });
  tab.land();
  tab.failPush = 1;
  assert.doesNotThrow(() => t.mock.timers.tick(1_000));
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/d", "/o/ws/st/d-recovered"]);
  assert.deepEqual(tab.entries.map((e) => (e.state as { sf: number }).sf), [0, 1, 2, 3]);
});

test("synchronous popstate during port.go matches the pending landing without bouncing back or dangling", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tab = new FaultyTab("/");
  tab.syncGo = true;
  const { h, went } = page(tab);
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

test("synchronous throw from port.go cancels its timeout so a staggered navigation is not drained early", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tab = new FaultyTab("/");
  const { h, went } = page(tab);
  h.place({ kind: "replace", path: "/o/ws/st/a", by: 0 });
  h.place({ kind: "push", path: "/o/ws/st/b", by: 1 });
  h.place({ kind: "push", path: "/o/ws/st/c", by: 1 });

  // t = 0ms: first go throws synchronously and must cancel its 1000ms timer.
  tab.failGo = 1;
  assert.doesNotThrow(() => h.place({ kind: "go", path: "/o/ws/st/b", by: -1 }));

  // t = 500ms: a second (in-flight) go starts with a queued push behind it (its own timeout is at t = 1500ms).
  t.mock.timers.tick(500);
  h.place({ kind: "go", path: "/o/ws/st/b", by: -1 });
  h.place({ kind: "push", path: "/o/ws/st/d", by: 1 });

  // t = 1000ms: if the first go's timer was not cleared, it fires here and prematurely drains push(d) onto C.
  t.mock.timers.tick(500);
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/c"], "old timer must not clear the newer landing or drain push(d) early");

  // Landing the second go moves to B and only then drains push(d) over C.
  tab.land();
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/d"]);
  assert.deepEqual(tab.entries.map((e) => (e.state as { sf: number }).sf), [0, 1, 2]);
  assert.deepEqual(went, []);
});
