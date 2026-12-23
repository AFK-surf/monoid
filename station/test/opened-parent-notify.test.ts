import assert from "node:assert/strict";
import { test } from "node:test";
import { digest } from "./reference/digest.ts";
import { ARCHIVE_SESSION_SQL, Store, UNARCHIVE_SESSION_SQL, type StoreChange } from "../src/store/store.ts";

function recordChanges(store: Store): { changes: StoreChange[]; stop: () => void } {
  const changes: StoreChange[] = [];
  const stop = store.subscribe((c) => changes.push(c));
  return { changes, stop };
}

function hasSessionChange(changes: StoreChange[], key: string): boolean {
  return changes.some((c) => c.type === "session" && c.key === key);
}

function openedDigestOf(store: Store, parent: string): string {
  const rows = store.openedBy(parent);
  return digest(
    rows.map((o) => {
      const s = o.childStation === ""
        ? (store.db.prepare("SELECT title, archived_at FROM sessions WHERE key = ?").get(o.child) as { title: string | null; archived_at: number | null } | undefined)
        : undefined;
      return {
        station: o.childStation,
        session: o.child,
        title: o.title ?? s?.title ?? null,
        state: o.state,
        led: o.led,
        archived: s?.archived_at != null,
      };
    }),
  );
}

test("insertOpened notifies local parent session alongside chatMark", () => {
  const store = Store.open(":memory:");
  try {
    store.insertSession({ key: "parent", connect: "chat", scope: "thread", runtime: "claude", profile: "cc", workspace: "/w", token: "tp", createdAt: 1000, lastActiveAt: 1000 });
    store.insertSession({ key: "child", connect: "chat", scope: "thread", runtime: "claude", profile: "cc", workspace: "/w", token: "tc", createdAt: 1000, lastActiveAt: 1000 });
    const rec = recordChanges(store);
    const before = openedDigestOf(store, "parent");
    store.insertOpened({
      childStation: "",
      child: "child",
      parentStation: "",
      parent: "parent",
      key: "k1",
      title: null,
      link: null,
      led: false,
    });
    rec.stop();
    const after = openedDigestOf(store, "parent");
    assert.notEqual(after, before);
    assert.ok(rec.changes.some((c) => c.type === "chatMark" && c.session === "parent" && c.opened?.child === "child"));
    assert.ok(hasSessionChange(rec.changes, "parent"), "local parent session change must be emitted");

    const remoteRec = recordChanges(store);
    store.insertOpened({
      childStation: "st-remote",
      child: "child-remote",
      parentStation: "st-other",
      parent: "remote-parent",
      key: "k-remote",
      title: null,
      link: null,
      led: false,
    });
    remoteRec.stop();
    assert.ok(!hasSessionChange(remoteRec.changes, "remote-parent"), "remote parent must not emit local session change");
  } finally {
    store.close();
  }
});

test("setTitle and nameOpenedChat notify untitled local parent only", () => {
  const store = Store.open(":memory:");
  try {
    store.insertSession({ key: "parent", connect: "chat", scope: "thread", runtime: "claude", profile: "cc", workspace: "/w", token: "tp", createdAt: 1000, lastActiveAt: 1000 });
    store.insertSession({ key: "child-untitled", connect: "chat", scope: "thread", runtime: "claude", profile: "cc", workspace: "/w", token: "tu", createdAt: 1000, lastActiveAt: 1000 });
    store.insertSession({ key: "child-titled", connect: "chat", scope: "thread", runtime: "claude", profile: "cc", workspace: "/w", token: "tt", createdAt: 1000, lastActiveAt: 1000 });
    const thUntitled = store.openThread("ember", "CHAT", "child-untitled", null, null).id;
    const thTitled = store.openThread("ember", "CHAT", "child-titled", null, null).id;
    store.insertOpened({ childStation: "", child: "child-untitled", parentStation: "", parent: "parent", key: "ku", title: null, link: null, led: false });
    store.insertOpened({ childStation: "", child: "child-titled", parentStation: "", parent: "parent", key: "kt", title: "Fixed Title", link: null, led: false });

    const beforeSet = openedDigestOf(store, "parent");
    const rec1 = recordChanges(store);
    store.setTitle("child-untitled", "Renamed One");
    rec1.stop();
    assert.ok(hasSessionChange(rec1.changes, "parent"), "setTitle on untitled opened child notifies parent");
    assert.notEqual(openedDigestOf(store, "parent"), beforeSet);

    const beforeNamed = openedDigestOf(store, "parent");
    const rec2 = recordChanges(store);
    store.nameOpenedChat("child-untitled", thUntitled, "Renamed Two");
    rec2.stop();
    assert.ok(hasSessionChange(rec2.changes, "parent"), "nameOpenedChat on untitled opened child notifies parent");
    assert.notEqual(openedDigestOf(store, "parent"), beforeNamed);

    const beforeTitled = openedDigestOf(store, "parent");
    const rec3 = recordChanges(store);
    store.setTitle("child-titled", "Ignored Title");
    store.nameOpenedChat("child-titled", thTitled, "Ignored Auto");
    rec3.stop();
    assert.ok(!hasSessionChange(rec3.changes, "parent"), "titled opened child must not emit parent session change");
    assert.equal(openedDigestOf(store, "parent"), beforeTitled);
  } finally {
    store.close();
  }
});

test("archiving and unarchiving a non-led child keeps leaders led-only and notifies local parent", () => {
  const store = Store.open(":memory:");
  try {
    store.insertSession({ key: "parent", connect: "chat", scope: "thread", runtime: "claude", profile: "cc", workspace: "/w", token: "tp", createdAt: 1000, lastActiveAt: 1000 });
    store.insertSession({ key: "child-nonled", connect: "chat", scope: "thread", runtime: "claude", profile: "cc", workspace: "/w", token: "tn", createdAt: 1000, lastActiveAt: 1000 });
    store.insertSession({ key: "child-null", connect: "chat", scope: "thread", runtime: "claude", profile: "cc", workspace: "/w", token: "tu", createdAt: 1000, lastActiveAt: 1000 });
    store.insertOpened({ childStation: "", child: "child-nonled", parentStation: "", parent: "parent", key: "knl", title: null, link: null, led: false });
    store.insertOpened({ childStation: "", child: "child-null", parentStation: "", parent: "parent", key: "knu", title: null, link: null, led: null });

    const beforeArch = openedDigestOf(store, "parent");
    const recArch = recordChanges(store);
    store.setArchived("child-nonled", true, "manual");
    recArch.stop();
    assert.ok(hasSessionChange(recArch.changes, "parent"), "archiving non-led child notifies parent");
    assert.notEqual(openedDigestOf(store, "parent"), beforeArch);

    const beforeUnarch = openedDigestOf(store, "parent");
    const recUnarch = recordChanges(store);
    store.setArchived("child-nonled", false, "manual");
    recUnarch.stop();
    assert.ok(hasSessionChange(recUnarch.changes, "parent"), "unarchiving non-led child notifies parent");
    assert.notEqual(openedDigestOf(store, "parent"), beforeUnarch);

    const archRow = store.db.prepare(ARCHIVE_SESSION_SQL).get(1234, "manual", "child-null") as { leaders: string; opened_parents: string };
    assert.deepEqual(JSON.parse(archRow.leaders), [], "leaders remains led = 1 only");
    assert.deepEqual(JSON.parse(archRow.opened_parents), ["parent"], "opened_parents includes non-led local parent");

    const unarchRow = store.db.prepare(UNARCHIVE_SESSION_SQL).get(2345, "child-null") as { leaders: string; opened_parents: string };
    assert.deepEqual(JSON.parse(unarchRow.leaders), [], "unarchive leaders remains led = 1 only");
    assert.deepEqual(JSON.parse(unarchRow.opened_parents), ["parent"], "unarchive opened_parents includes non-led local parent");
  } finally {
    store.close();
  }
});
