import assert from "node:assert/strict";
import test from "node:test";
import { reportsMoved, webReports } from "../web/src/app/reports.ts";

test("the web keeps an existing opt-out and drops the previous account identifier", () => {
  const saved = new Map([["stillfail:reporting", "0"], ["stillfail:reports_account", "old"]]);
  const storage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => { saved.set(key, value); },
    removeItem: (key: string) => { saved.delete(key); },
  };
  const { tell } = webReports(storage);
  assert.equal(tell("reporting", "", "", 0), 0);
  assert.equal(saved.has("stillfail:reports_account"), false);
  tell("set_reporting", "", "", 1);
  assert.equal(tell("reporting", "", "", 0), 1);
  assert.equal(saved.has("stillfail:reporting"), false);
  const reloaded = webReports(storage);
  assert.equal(reloaded.tell("reporting", "", "", 0), 1);
  reloaded.tell("set_reporting", "", "", 0);
  assert.equal(saved.get("stillfail:reporting"), "0");
  assert.equal(webReports(storage).tell("reporting", "", "", 0), 0);
});

test("the web uses core preferences and shared bar timing without browser storage", () => {
  for (const storage of [null, { getItem() { throw Error(); }, setItem() { throw Error(); }, removeItem() { throw Error(); } }]) {
    const { tell } = webReports(storage);
    assert.equal(tell("hello", "", "", 0), 1);
    assert.equal(tell("bar_switch_ready", "", "", 0), 1);
    assert.equal(tell("reporting", "", "", 0), 1);
    tell("set_reporting", "", "", 0);
    assert.equal(tell("reporting", "", "", 0), 0);
    assert.equal(tell("signed_in", "account", "", 0), 0);
  }
});

test("a choice made in one tab is the other tabs' too, and they are told of it", () => {
  const shared = memory();
  shared.setItem("stillfail:reporting", "0");
  const [one, two] = [webReports(shared), webReports(shared)];
  one.tell("set_reporting", "", "", 1);
  assert.equal(two.tell("reporting", "", "", 0), 1);
  two.tell("set_reporting", "", "", 0);
  assert.equal(one.tell("reporting", "", "", 0), 0);
  let told = 0;
  for (const key of ["stillfail:reporting", null, "stillfail:comma_look"]) reportsMoved({ key }, () => { told++; });
  assert.equal(told, 2);
});

test("an opt-out that could not be written down holds in its tab", () => {
  const full = { ...memory(), setItem() { throw Error(); } };
  const { tell } = webReports(full);
  tell("set_reporting", "", "", 0);
  assert.equal(tell("reporting", "", "", 0), 0);
  tell("set_reporting", "", "", 1);
  assert.equal(tell("reporting", "", "", 0), 1);
});

function memory() {
  const kept = new Map<string, string>();
  return {
    kept,
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
    removeItem: (k: string) => void kept.delete(k),
  };
}

test("Comma's look is on until the prefs turn it off, and only its off is kept for the next load", () => {
  const s = memory();
  const r = webReports(s);
  assert.equal(r.tell("comma_look", "", "", 0), 1);
  r.tell("set_comma_look", "", "", 0);
  assert.equal(s.kept.get("stillfail:comma_look"), "0");
  assert.equal(webReports(s).tell("comma_look", "", "", 0), 0);
  r.tell("set_comma_look", "", "", 1);
  assert.equal(s.kept.has("stillfail:comma_look"), false);
  assert.equal(webReports(s).tell("comma_look", "", "", 0), 1);
  // what an older load kept of it on reads on
  s.kept.set("stillfail:comma_look", "1");
  assert.equal(webReports(s).tell("comma_look", "", "", 0), 1);
  // no storage: on
  assert.equal(webReports(null).tell("comma_look", "", "", 0), 1);
});
