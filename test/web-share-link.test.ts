import assert from "node:assert/strict";
import test from "node:test";
import { linkSaid, sharedOf } from "../web/src/mbui/share.ts";

const q = (p: Record<string, string>) => `?${new URLSearchParams(p)}`;

test("a page's link is kept after selected words that name a longer link", () => {
  const s = sharedOf(q({ url: "https://example.org/a", text: "see https://example.org/abc", title: "A" }));
  assert.equal(s?.source, "see https://example.org/abc\nhttps://example.org/a");
});

test("a link the words already say whole is said once", () => {
  for (const text of ["https://example.org/a", "read https://example.org/a.", "(https://example.org/a)", "看这里https://example.org/a。", "https://example.org/abc https://example.org/a"]) {
    assert.equal(sharedOf(q({ url: "https://example.org/a", text }))?.source, text, text);
  }
});

test("a shared link in square brackets is said once", () => {
  const url = "https://example.org/a";
  for (const text of ["[https://example.org/a]", "Notes [https://example.org/a].", "看这里[https://example.org/a]。"]) {
    assert.equal(sharedOf(q({ url, text }))?.source, text);
  }
});

test("a longer link, a path or a query after it is not the link said", () => {
  for (const text of ["https://example.org/abc", "https://example.org/a/b", "https://example.org/a?q=1", "https://example.org/a#x", "https://example.org/a-b"]) {
    assert.equal(linkSaid(text, "https://example.org/a"), false, text);
  }
  assert.equal(linkSaid("anything", "https://example.org/a"), false);
});

test("a link inside another (an archive's, a redirect's) is not the link said; one after a bracket, a quote or words is", () => {
  const url = "https://example.org/a";
  for (const text of [
    "https://web.archive.org/web/2026/https://example.org/a",
    "https://proxy.example/?next=https://example.org/a",
    "https://proxy.example/?next=[https://example.org/a]",
  ]) {
    assert.equal(linkSaid(text, url), false, text);
    assert.equal(sharedOf(q({ url, text }))?.source, `${text}\n${url}`);
  }
  for (const text of ["(https://example.org/a)", "\"https://example.org/a\"", "'https://example.org/a'", "看这里https://example.org/a", "see https://example.org/a"]) {
    assert.equal(linkSaid(text, url), true, text);
  }
});

test("no link: never said", () => {
  assert.equal(linkSaid("anything", ""), false);
  assert.equal(linkSaid("", ""), false);
});
