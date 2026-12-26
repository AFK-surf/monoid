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

  // In-app Back D -> C -> B -> A and Forward A -> B -> C -> D keep tab.here() aligned and heal C.
  app.appBack();
  tab.land();
  assert.equal(app.now, "/o/ws/st/c");
  assert.equal(tab.here(), "/o/ws/st/c", "paused on missing middle entry C must show C's URL, not D's");
  app.replace("/o/ws/st/c-renamed");
  assert.equal(tab.here(), "/o/ws/st/c-renamed");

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
  assert.equal(tab.here(), "/o/ws/st/c-renamed");
  app.appForward();
  tab.land();
  assert.equal(app.now, "/o/ws/st/d");
  assert.equal(tab.here(), "/o/ws/st/d");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/c-renamed", "/o/ws/st/d"]);
});

test("branching from a missing middle entry truncates forward history so discarded entries cannot be reached", () => {
  // Case 1: A -> B -> C(push rejected) -> D -> E, back twice to C, then open F.
  const tab1 = new FaultyTab("/");
  const app1 = new AppHistory(tab1);
  app1.start("/o/ws/st/a");
  app1.open("/o/ws/st/b");
  tab1.failPush = 1;
  app1.open("/o/ws/st/c");
  app1.open("/o/ws/st/d");
  app1.open("/o/ws/st/e");
  assert.deepEqual(tab1.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/d", "/o/ws/st/e"]);

  app1.appBack();
  tab1.land();
  assert.equal(app1.now, "/o/ws/st/d");
  assert.equal(tab1.here(), "/o/ws/st/d");

  app1.appBack();
  tab1.land();
  assert.equal(app1.now, "/o/ws/st/c");
  assert.equal(tab1.here(), "/o/ws/st/c", "paused on missing middle entry C must show C's URL");

  app1.open("/o/ws/st/f");
  tab1.land();
  assert.equal(app1.now, "/o/ws/st/f");
  assert.equal(tab1.here(), "/o/ws/st/f");
  assert.equal(tab1.at, tab1.entries.length - 1, "browser Forward must be disabled after branching");
  assert.ok(!tab1.urls().includes("/o/ws/st/e"), "discarded forward entry E must be truncated");
  tab1.person(1);
  assert.equal(tab1.here(), "/o/ws/st/f");
  assert.deepEqual(app1.went, []);

  // Case 2: replaceState also throws on D -> C (browser stays parked on D with E ahead), then open F steps back to B before pushing F.
  const tab2 = new FaultyTab("/");
  const app2 = new AppHistory(tab2);
  app2.start("/o/ws/st/a");
  app2.open("/o/ws/st/b");
  tab2.failPush = 1;
  app2.open("/o/ws/st/c");
  app2.open("/o/ws/st/d");
  app2.open("/o/ws/st/e");

  app2.appBack();
  tab2.land();
  tab2.failReplace = 1;
  app2.appBack();
  tab2.land();
  assert.equal(app2.now, "/o/ws/st/c");
  assert.deepEqual(tab2.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/d", "/o/ws/st/e"]);

  app2.open("/o/ws/st/f");
  tab2.land();
  assert.equal(app2.now, "/o/ws/st/f");
  assert.equal(tab2.here(), "/o/ws/st/f");
  assert.deepEqual(tab2.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/f"]);
  assert.deepEqual(tab2.entries.map((e) => (e.state as { sf: number }).sf), [0, 1, 3]);
  assert.equal(tab2.at, tab2.entries.length - 1, "browser Forward must be disabled after step-back push");
  tab2.person(1);
  assert.equal(tab2.here(), "/o/ws/st/f");
  assert.deepEqual(app2.went, []);
  tab2.person(-1);
  assert.equal(app2.now, "/o/ws/st/b");
  assert.equal(tab2.here(), "/o/ws/st/b");
});

test("consecutive in-app backs after a go() throw or timeout stay aligned and do not overwrite B", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  // Case 1: first in-app back C -> B throws synchronously, second in-app back B -> A lands on A with [A, B, C] intact.
  const tab1 = new FaultyTab("/");
  const app1 = new AppHistory(tab1);
  app1.start("/o/ws/st/a");
  app1.open("/o/ws/st/b");
  app1.open("/o/ws/st/c");

  tab1.failGo = 1;
  app1.appBack();
  assert.equal(app1.now, "/o/ws/st/b");

  app1.appBack();
  tab1.land();
  assert.equal(app1.now, "/o/ws/st/a");
  assert.equal(tab1.here(), "/o/ws/st/a");
  assert.deepEqual(tab1.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/c"], "B must not be overwritten into [A, A, C]");
  assert.deepEqual(app1.went, []);

  app1.appForward();
  tab1.land();
  assert.equal(app1.now, "/o/ws/st/b");
  assert.equal(tab1.here(), "/o/ws/st/b");

  // Case 2: first in-app back C -> B produces no popstate (times out), second in-app back B -> A lands on A with [A, B, C] intact.
  const tab2 = new FaultyTab("/");
  const app2 = new AppHistory(tab2);
  app2.start("/o/ws/st/a");
  app2.open("/o/ws/st/b");
  app2.open("/o/ws/st/c");

  const origGo = tab2.go.bind(tab2);
  let dropNextGo = true;
  tab2.go = (by: number) => {
    if (dropNextGo) {
      dropNextGo = false;
      tab2.moves.push(`go ${by}`);
      return;
    }
    origGo(by);
  };
  app2.appBack();
  app2.appBack();
  t.mock.timers.tick(1_000);
  tab2.land();
  assert.equal(app2.now, "/o/ws/st/a");
  assert.equal(tab2.here(), "/o/ws/st/a");
  assert.deepEqual(tab2.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/c"], "timeout on C -> B must not cause B -> A to overwrite B");
  assert.deepEqual(app2.went, []);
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
  const app = new AppHistory(tab);
  app.start("/o/ws/st/a");
  app.open("/o/ws/st/b");
  app.open("/o/ws/st/c");

  // t = 0ms: first back (C -> B) throws synchronously and must cancel its 1000ms timer.
  tab.failGo = 1;
  assert.doesNotThrow(() => app.appBack());
  assert.equal(app.now, "/o/ws/st/b");

  // t = 500ms: second back (B -> A) starts in flight with a queued push(D) behind it (its own timeout is at t = 1500ms).
  t.mock.timers.tick(500);
  app.appBack();
  app.open("/o/ws/st/d");
  const movesBeforeTick = tab.moves.length;

  // t = 1000ms: if the first go's timer was not cleared, it fires here and prematurely drains push(d) before landing on A.
  t.mock.timers.tick(500);
  assert.equal(tab.moves.length, movesBeforeTick, "old timer must not clear the newer landing or trigger queued moves early");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/c"], "old timer must not drain push(d) early");

  // Landing the second go moves to A and only then drains push(d) over [B, C].
  tab.land();
  assert.equal(app.now, "/o/ws/st/d");
  assert.equal(tab.here(), "/o/ws/st/d");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/d"]);
  assert.deepEqual(tab.entries.map((e) => (e.state as { sf: number }).sf), [0, 1]);
  assert.deepEqual(app.went, []);
});

test("browser jump while in-app go is in flight and another is queued relocates by link without overwriting entries", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tab = new FaultyTab("/");
  const app = new AppHistory(tab);
  app.start("/o/ws/st/a");
  app.open("/o/ws/st/b");
  app.open("/o/ws/st/c");
  app.open("/o/ws/st/d");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/c", "/o/ws/st/d"]);

  // First in-app back (D -> C) is ignored by the browser; second (C -> B) queues behind it.
  const origGo = tab.go.bind(tab);
  let dropNextGo = true;
  tab.go = (by: number) => {
    if (dropNextGo) {
      dropNextGo = false;
      tab.moves.push(`go ${by}`);
      return;
    }
    origGo(by);
  };
  app.appBack();
  app.appBack();
  assert.equal(app.now, "/o/ws/st/b");
  assert.equal(tab.here(), "/o/ws/st/d");

  // Before timeout fires, user jumps via the browser history menu straight from D to B.
  tab.person(-2);
  assert.deepEqual(app.went, [{ go: 0, link: "https://app.example/o/ws/st/b" }]);
  assert.equal(app.now, "/o/ws/st/b", "Pion must stay on B rather than stepping back to A");
  assert.equal(tab.here(), "/o/ws/st/b");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/c", "/o/ws/st/d"], "valid history entries must not be overwritten");

  // Old timer was cleared; advancing past the timeout leaves state untouched.
  t.mock.timers.tick(1_000);
  assert.equal(app.now, "/o/ws/st/b");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/c", "/o/ws/st/d"]);
  assert.equal(app.went.length, 1);

  // Subsequent browser Back and Forward keep navigating cleanly by link without overwriting entries.
  tab.person(-1);
  assert.equal(app.now, "/o/ws/st/a");
  assert.equal(tab.here(), "/o/ws/st/a");
  tab.person(2);
  assert.equal(app.now, "/o/ws/st/c");
  assert.equal(tab.here(), "/o/ws/st/c");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/c", "/o/ws/st/d"]);
});

test("branch push after a throwing in-app forward marks the truncated entry missing so the next back lands on C", () => {
  // Case 1: in-app Back from D lands on C (without skipping to B or echoing go: -1 to Pion), then B, then heals D.
  const tab1 = new FaultyTab("/");
  const app1 = new AppHistory(tab1);
  app1.start("/o/ws/st/a");
  app1.open("/o/ws/st/b");
  app1.open("/o/ws/st/c");
  app1.appBack();
  tab1.land();
  assert.equal(app1.now, "/o/ws/st/b");
  assert.equal(tab1.here(), "/o/ws/st/b");

  // In-app forward B -> C throws synchronously (browser stays on B while Pion is on C), then user opens D.
  tab1.failGo = 1;
  app1.appForward();
  assert.equal(app1.now, "/o/ws/st/c");
  assert.equal(tab1.here(), "/o/ws/st/b");

  app1.open("/o/ws/st/d");
  assert.equal(app1.now, "/o/ws/st/d");
  assert.equal(tab1.here(), "/o/ws/st/d");
  assert.deepEqual(tab1.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/d"]);
  assert.deepEqual(tab1.entries.map((e) => (e.state as { sf: number }).sf), [0, 1, 3]);

  // Next in-app back D -> C must stay on C and never echo go: -1 back to Pion.
  app1.appBack();
  tab1.land();
  assert.deepEqual(app1.went, []);
  assert.equal(app1.now, "/o/ws/st/c");
  assert.equal(tab1.here(), "/o/ws/st/c");

  // Back to B, then forward through C to D heals [A, B, C, D].
  app1.appBack();
  tab1.land();
  assert.equal(app1.now, "/o/ws/st/b");
  assert.equal(tab1.here(), "/o/ws/st/b");

  app1.appForward();
  tab1.land();
  assert.equal(app1.now, "/o/ws/st/c");
  assert.equal(tab1.here(), "/o/ws/st/c");

  app1.appForward();
  tab1.land();
  assert.equal(app1.now, "/o/ws/st/d");
  assert.equal(tab1.here(), "/o/ws/st/d");
  assert.deepEqual(tab1.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/c", "/o/ws/st/d"]);
  assert.deepEqual(app1.went, []);

  // Case 2: browser Back directly from D jumps over missing C straight to B (go: -2).
  const tab2 = new FaultyTab("/");
  const app2 = new AppHistory(tab2);
  app2.start("/o/ws/st/a");
  app2.open("/o/ws/st/b");
  app2.open("/o/ws/st/c");
  app2.appBack();
  tab2.land();
  tab2.failGo = 1;
  app2.appForward();
  app2.open("/o/ws/st/d");

  tab2.person(-1);
  assert.deepEqual(app2.went, [{ go: -2, link: "https://app.example/o/ws/st/b" }]);
  assert.equal(app2.now, "/o/ws/st/b");
  assert.equal(tab2.here(), "/o/ws/st/b");
});

test("branching from B while browser is still parked at D computes step delta against pre-branch missing C before pruning", () => {
  const tab = new FaultyTab("/");
  const app = new AppHistory(tab);
  app.start("/o/ws/st/a");
  app.open("/o/ws/st/b");
  tab.failPush = 1;
  app.open("/o/ws/st/c");
  app.open("/o/ws/st/d");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/d"]);
  assert.deepEqual(tab.entries.map((e) => (e.state as { sf: number }).sf), [0, 1, 3]);

  // Back to missing C fails replaceState; back to B throws go (browser stays parked at D).
  tab.failReplace = 1;
  app.appBack();
  tab.failGo = 1;
  app.appBack();
  assert.equal(app.now, "/o/ws/st/b");
  assert.equal(tab.here(), "/o/ws/st/d");

  // Restore all APIs and open F from B: must step go(-1) from D to B (NOT go(-2) to A) and push F.
  app.open("/o/ws/st/f");
  tab.land();
  assert.deepEqual(app.went, [], "branching from B must not emit unexpected popstate relocation");
  assert.equal(app.now, "/o/ws/st/f");
  assert.equal(tab.here(), "/o/ws/st/f");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/f"]);
  assert.deepEqual(tab.entries.map((e) => (e.state as { sf: number }).sf), [0, 1, 2]);
});

test("forwarding to missing tip D while browser is parked at B navigates to predecessor C before pushing D", () => {
  const tab = new FaultyTab("/");
  const app = new AppHistory(tab);
  app.start("/o/ws/st/a");
  app.open("/o/ws/st/b");
  app.open("/o/ws/st/c");
  app.appBack();
  tab.land();
  tab.failGo = 1;
  app.appForward();
  app.open("/o/ws/st/d");
  app.appBack();
  tab.land();
  app.appBack();
  tab.land();
  assert.equal(app.now, "/o/ws/st/b");
  assert.equal(tab.here(), "/o/ws/st/b");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/c"]);

  // Forward B -> C throws once more (browser stays at B while Pion advances to C).
  tab.failGo = 1;
  app.appForward();
  assert.equal(app.now, "/o/ws/st/c");
  assert.equal(tab.here(), "/o/ws/st/b");

  // Restore APIs and forward C -> missing tip D: must navigate B -> C first, then push D.
  app.appForward();
  tab.land();
  assert.deepEqual(app.went, []);
  assert.equal(app.now, "/o/ws/st/d");
  assert.equal(tab.here(), "/o/ws/st/d");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/c", "/o/ws/st/d"]);
  assert.deepEqual(tab.entries.map((e) => (e.state as { sf: number }).sf), [0, 1, 2, 3]);
});
