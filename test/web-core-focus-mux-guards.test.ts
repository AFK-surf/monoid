import assert from "node:assert/strict";
import { test } from "node:test";
import { FocusWindowMux } from "../web/src/core/pion-focus-mux.ts";

function focusWindow(msg: Record<string, unknown>): unknown {
  return (msg.params as Record<string, unknown> | undefined)?.window;
}

test("FocusWindowMux leaves out-of-u32 window values untouched without registering windows", () => {
  const mux = new FocusWindowMux();

  for (const badWin of [-1, -100, 0x1_0000_0000, Number.MAX_SAFE_INTEGER, Number.NaN, 1.5]) {
    const openMsg = { id: 1, call: "client.focus", params: { window: badWin, visible: true } };
    assert.strictEqual(mux.rewrite(1, openMsg), openMsg);
    const closeMsg = { id: 2, call: "client.focus", params: { window: badWin, closed: true } };
    assert.strictEqual(mux.rewrite(1, closeMsg), closeMsg);
  }
  assert.deepEqual(mux.release(1), []);

  // Boundary u32 values (0 and 0xffffffff) remain valid and allocate cleanly starting from 1.
  const maxWin = mux.rewrite(1, { id: 3, call: "client.focus", params: { window: 0xffffffff, visible: true } });
  const zeroWin = mux.rewrite(1, { id: 4, call: "client.focus", params: { window: 0, visible: true } });
  assert.equal(focusWindow(maxWin), 1);
  assert.equal(focusWindow(zeroWin), 2);
  assert.deepEqual(mux.release(1).sort((a, b) => a - b), [1, 2]);
});

test("FocusWindowMux leaves non-boolean closed untouched without leaking ghost windows or clobbering active ones", () => {
  const mux = new FocusWindowMux();

  for (const badClosed of ["true", 1, 0, {}, []]) {
    const msg = { id: 1, call: "client.focus", params: { window: 5, closed: badClosed } };
    assert.strictEqual(mux.rewrite(1, msg), msg);
  }
  assert.deepEqual(mux.release(1), []);

  // Valid closed values (false, null) still register/update windows, and a later invalid closed preserves them.
  const opened = mux.rewrite(1, { id: 2, call: "client.focus", params: { window: 5, closed: false } });
  assert.equal(focusWindow(opened), 1);
  const updated = mux.rewrite(1, { id: 3, call: "client.focus", params: { window: 5, closed: null, focused: true } });
  assert.equal(focusWindow(updated), 1);

  const invalid = { id: 4, call: "client.focus", params: { window: 5, closed: "yes" } };
  assert.strictEqual(mux.rewrite(1, invalid), invalid);
  assert.deepEqual(mux.release(1), [1]);
});

test("FocusWindowMux reads only own window and closed properties on params", () => {
  const mux = new FocusWindowMux();
  const params = Object.create({ window: 7, closed: true }) as Record<string, unknown>;
  params.visible = true;

  const rewritten = mux.rewrite(1, { id: 1, call: "client.focus", params });
  assert.equal(focusWindow(rewritten), 1);
  // Must have registered local window 0 (not closed inherited window 7).
  const second = mux.rewrite(1, { id: 2, call: "client.focus", params: { window: 0, focused: true } });
  assert.equal(focusWindow(second), 1);
  assert.deepEqual(mux.release(1), [1]);
});

test("FocusWindowMux clear resets both client mappings and window ID allocation", () => {
  const mux = new FocusWindowMux();
  assert.equal(focusWindow(mux.rewrite(1, { id: 1, call: "client.focus", params: { visible: true } })), 1);
  assert.equal(focusWindow(mux.rewrite(2, { id: 2, call: "client.focus", params: { visible: true } })), 2);

  mux.clear();
  assert.deepEqual(mux.release(1), []);
  assert.deepEqual(mux.release(2), []);
  assert.equal(focusWindow(mux.rewrite(1, { id: 3, call: "client.focus", params: { visible: true } })), 1);
});
