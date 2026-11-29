import assert from "node:assert/strict";
import { test } from "node:test";
import { FEATURES, experimentalItemsOf, featuresOf } from "../src/features.ts";
import { BOOKMARKS, changed, tabsOf } from "../src/chat-tabs.ts";
import { request } from "../src/ops.ts";
import { TOPIC_POLICY } from "../src/topic-policy.ts";

test("bookmarks feature is experimental and default OFF across channels", () => {
  assert.equal(FEATURES.bookmarks.stage, "experimental");
  assert.equal(featuresOf({}, false).bookmarks, false);
  assert.equal(featuresOf({}, true).bookmarks, false);
  assert.equal(featuresOf({ experimental: { bookmarks: true } }, false).bookmarks, true);
  assert.equal(featuresOf({ experimental: { bookmarks: true } }, true).bookmarks, true);
  const items = experimentalItemsOf({}, false);
  const bm = items.find((i) => i.id === "bookmarks");
  assert.ok(bm);
  assert.equal(bm.enabled, false);
});

test("bookmarks chat side-panel tab is recognized by tabsOf and changed", () => {
  assert.equal(BOOKMARKS, "bookmarks");
  const agents = [{ session: { key: "s-c1" } }];
  const res = changed(null, agents, false, "s-c1", { action: "open", tab: BOOKMARKS, auto: false });
  assert.ok(res);
  assert.deepEqual(res.tabs, [BOOKMARKS]);
  assert.equal(res.active, BOOKMARKS);
  const view = tabsOf(res, agents, false, "s-c1");
  assert.deepEqual(view.open, [BOOKMARKS]);
  assert.equal(view.shown, BOOKMARKS);
});

test("bookmark ops build expected HTTP routes and bookmarks refresh effect", () => {
  const createReq = request("bookmark.create", {
    station: "ws1/st1",
    thread: 7,
    anchorSeq: 11,
    anchorTs: "ts11",
    quote: "hello",
    title: "topic",
    comment: "@bob check",
    mentions: ["bob@example.com"],
  });
  assert.ok(createReq);
  assert.equal(createReq.method, "POST");
  assert.equal(createReq.path, "/threads/7/bookmarks");
  assert.deepEqual(createReq.effect, { kind: "bookmarks", thread: 7 });

  const commentReq = request("bookmark.comment", {
    station: "ws1/st1",
    thread: 7,
    bookmarkId: "bm-1",
    text: "looks good",
    mentions: [],
  });
  assert.ok(commentReq);
  assert.equal(commentReq.method, "POST");
  assert.equal(commentReq.path, "/threads/7/bookmarks/bm-1/comments");
  assert.deepEqual(commentReq.effect, { kind: "bookmarks", thread: 7 });

  const resolveReq = request("bookmark.resolve", {
    station: "ws1/st1",
    thread: 7,
    bookmarkId: "bm-1",
    resolved: true,
  });
  assert.ok(resolveReq);
  assert.equal(resolveReq.method, "POST");
  assert.equal(resolveReq.path, "/threads/7/bookmarks/bm-1/resolve");
  assert.deepEqual(resolveReq.effect, { kind: "bookmarks", thread: 7 });

  const readReq = request("bookmark.read", {
    station: "ws1/st1",
    thread: 7,
    bookmarkId: "bm-1",
  });
  assert.ok(readReq);
  assert.equal(readReq.method, "POST");
  assert.equal(readReq.path, "/threads/7/bookmarks/bm-1/read");
  assert.deepEqual(readReq.effect, { kind: "bookmarks", thread: 7 });

  const delReq = request("bookmark.delete", {
    station: "ws1/st1",
    thread: 7,
    bookmarkId: "bm-1",
  });
  assert.ok(delReq);
  assert.equal(delReq.method, "DELETE");
  assert.equal(delReq.path, "/threads/7/bookmarks/bm-1");
  assert.deepEqual(delReq.effect, { kind: "bookmarks", thread: 7 });
});

test("bookmark topics are registered in TOPIC_POLICY", () => {
  assert.ok(TOPIC_POLICY.chatBookmarks);
  assert.ok(TOPIC_POLICY.workspaceBookmarks);
});
