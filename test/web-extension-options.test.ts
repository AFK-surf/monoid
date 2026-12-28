import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../apps/extension/options.js", import.meta.url), "utf8");
const home = "https://app.still.fail";
const other = "http://127.0.0.1:8877";

function options(request = async () => true) {
  const read = Promise.withResolvers<{ origin: string }>();
  const writing = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let firstWrite = true;
  let stored = other;
  let submit!: (event: Event) => Promise<void>;
  const origin = Object.assign(new EventTarget(), { value: "" });
  const said = { dataset: { i18n: "optionsHint" } as Record<string, string>, textContent: "" };
  const form = { addEventListener(_type: string, listener: typeof submit) { submit = listener; } };
  const document = {
    getElementById: (id: "origin" | "said" | "form") => ({ origin, said, form })[id],
    querySelectorAll: () => [said],
  };
  const sync = {
    get: () => read.promise,
    async set(value: { origin: string }) {
      if (firstWrite) {
        firstWrite = false;
        writing.resolve();
        await finish.promise;
      }
      stored = value.origin;
    },
  };
  const chrome = { storage: { sync }, i18n: { getMessage: (key: string) => key }, permissions: { request } };
  runInNewContext(source, { chrome, document, URL });
  return {
    origin, said, writing: writing.promise, finish: finish.resolve, fail: finish.reject, stored: () => stored,
    async load() { read.resolve({ origin: other }); await read.promise; },
    edit(value: string) { origin.value = value; origin.dispatchEvent(new Event("input")); },
    save: () => submit(new Event("submit")),
  };
}

test("opening extension options does not overwrite an address typed before storage answers", async () => {
  const page = options();
  page.edit("https://next.example");
  await page.load();
  assert.equal(page.origin.value, "https://next.example");
});

test("a late address read does not undo a reset submitted on opening extension options", async () => {
  const page = options();
  page.finish();
  await page.save();
  await page.load();
  assert.equal(page.stored(), home);
  assert.equal(page.origin.value, home);
});

test("clearing the extension address during a save leaves it empty for the next save to restore the default", async () => {
  const page = options();
  await page.load();
  assert.equal(page.origin.value, other);
  page.edit("https://next.example/path");
  const saved = page.save();
  await page.writing;
  page.edit("");
  page.finish();
  await saved;
  assert.equal(page.stored(), "https://next.example");
  assert.equal(page.origin.value, "");
  assert.equal(page.said.textContent, "optionsHint");
  await page.save();
  assert.equal(page.origin.value, home);
  assert.equal(page.stored(), home);
  assert.equal(page.said.textContent, "optionsSaved");
});

test("editing the extension address clears the previous save or validation result", async () => {
  const page = options();
  await page.load();
  page.finish();
  await page.save();
  assert.equal(page.said.textContent, "optionsSaved");
  page.edit("ftp://example.org/");
  assert.equal(page.said.textContent, "optionsHint");
  await page.save();
  assert.equal(page.said.textContent, "optionsInvalid");
  page.edit(home);
  assert.equal(page.said.textContent, "optionsHint");
  assert.equal(page.said.dataset.error, undefined);
  assert.equal(page.stored(), other);
});

for (const [action, input, expected] of [
  ["a reset", "", home],
  ["a second save with tab access denied", "https://b.example/path", "https://b.example"],
] as const) {
  test(`a late reply to the first request cannot overwrite ${action}`, async () => {
    const first = Promise.withResolvers<boolean>();
    let requests = 0;
    const page = options(() => ++requests === 1 ? first.promise : Promise.resolve(false));
    await page.load();
    page.finish();
    page.edit("https://a.example/path");
    const older = page.save();
    assert.equal(requests, 1);
    page.edit(input);
    const newer = page.save();
    assert.equal(requests, input ? 2 : 1);
    await newer;
    assert.equal(page.stored(), expected);
    first.resolve(false);
    await older;
    assert.equal(page.stored(), expected);
    assert.equal(page.origin.value, expected);
    assert.equal(page.said.textContent, "optionsSaved");
  });
}

for (const [action, input, feedback] of [
  ["an unsaved edit", "https://b.example/path", "optionsHint"],
  ["an invalid submission", "ftp://bad.example/", "optionsInvalid"],
] as const) {
  test(`${action} does not cancel the last valid extension address`, async () => {
    const first = Promise.withResolvers<boolean>();
    const page = options(() => first.promise);
    await page.load();
    page.finish();
    page.edit("https://a.example/path");
    const saved = page.save();
    page.edit(input);
    if (feedback === "optionsInvalid") await page.save();
    first.resolve(false);
    await saved;
    assert.equal(page.stored(), "https://a.example");
    assert.equal(page.origin.value, input);
    assert.equal(page.said.textContent, feedback);
  });
}

test("a reset waits for an extension address write already in progress", async () => {
  const page = options();
  await page.load();
  page.edit("https://a.example/path");
  const older = page.save();
  await page.writing;
  page.edit("");
  const reset = page.save();
  // Let the reset run before the first write completes in the next turn.
  setImmediate(page.finish);
  await Promise.all([older, reset]);
  assert.equal(page.stored(), home);
  assert.equal(page.origin.value, home);
  assert.equal(page.said.textContent, "optionsSaved");
});

test("a failed extension address write does not block the next save", async () => {
  const page = options();
  await page.load();
  const older = page.save();
  await page.writing;
  page.fail(new Error("storage unavailable"));
  await assert.rejects(older, /storage unavailable/);
  page.edit("");
  await page.save();
  assert.equal(page.stored(), home);
  assert.equal(page.said.textContent, "optionsSaved");
});
