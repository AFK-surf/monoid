// A station's words that come with their code (`errorCode`, a topic's `<field>Code`: plan §8.2) are said in this
// device's language: a link's refusal of its first line, and the station words a topic carries. Without a valid code,
// the station's words as they came (a station from before codes).
import assert from "node:assert/strict";
import { test } from "node:test";
import { setCurrent, t } from "../src/i18n.ts";
import { moveShown } from "../src/move.ts";
import { wordsOf } from "../src/notice-code.ts";
import { LockStation, LockUnconfirmed, credentialRefused, refusedForLock } from "../src/station/mesh-wire.ts";
import { shown } from "../src/views/transfers.ts";

const readOnly = { key: "station.refused.readOnly" };

test("a link's refusal said by its code is in this device's language, the station's text its cause", () => {
  setCurrent("en");
  // (a credential's refusal is none the lock names, so the mesh asks for a fresh credential: `credentialRefused` words it)
  assert.equal(refusedForLock({ error: "read-only", errorCode: readOnly }, "read-only"), null);
  const e = credentialRefused({ error: "read-only", errorCode: readOnly }, "read-only");
  assert.equal(e.code, "credential_refused");
  assert.equal(e.message, t("core-logic.mesh.credential_refused_why", { reason: t("station.refused.readOnly") }));
  assert.deepEqual([e.coded, e.cause], [readOnly, "read-only"]);
  const locked = refusedForLock({ error: "x", code: "lock_unconfirmed", lock: null, errorCode: readOnly }, "x")!;
  assert.ok(locked instanceof LockUnconfirmed && locked.message.includes(t("station.refused.readOnly")));
  const station = refusedForLock({ error: "x", code: "lock_station", why: "else", errorCode: readOnly }, "x")!;
  assert.ok(station instanceof LockStation && station.message.includes(t("station.refused.readOnly")));
  // (no code, or one not valid: as before codes, the credential's the mesh says)
  assert.equal(refusedForLock({ error: "x" }, "x"), null);
  assert.equal(refusedForLock({ error: "x", errorCode: { key: "station.refused.nope" } }, "x"), null);
  const old = refusedForLock({ error: "x", code: "lock_unconfirmed", lock: null }, "x")!;
  assert.equal(old.coded, undefined);
});

test("a topic's station words are said from their code where it is valid", () => {
  setCurrent("zh");
  assert.equal(wordsOf("words", readOnly), t("station.refused.readOnly"));
  assert.equal(wordsOf("words", { key: "station.refused.nope" }), "words");
  assert.equal(wordsOf(undefined, undefined), null);
  const move = moveShown(
    {
      modules: [{ id: "chats", total: 3, items: [
        { id: "a", label: "A", cannot: "busy", cannotCode: readOnly },
        { id: "b", label: "B", state: "failed", error: "broke", errorCode: readOnly },
        { id: "c", label: "C" },
      ] }],
      last: { refused: [{ item: "chats c", why: "no", whyCode: readOnly }] },
    },
    { to: "s2", toName: "two", module: "chats", targets: [], canMove: true },
  );
  const notes = move.modules.find((m: any) => m.id === "chats").items.map((x: any) => x.note);
  assert.deepEqual(notes, [t("station.refused.readOnly"), t("station.refused.readOnly"), t("station.refused.readOnly")]);
  const transfer = shown({ id: 1, state: "failed", error: "disk full", errorCode: readOnly, from: {}, to: {} }, "ws/st", new Map());
  assert.equal(transfer.statusText, t("core-logic.transfer.failed", { error: t("station.refused.readOnly") }));
});
