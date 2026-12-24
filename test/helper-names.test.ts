// The Mac station's Helper is built once for each product, under the name the station looks for and its words say.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { PRODUCTS, STILLFAIL } from "../client/i18n/brand.ts";
import { HELPER_APPS } from "../scripts/native.ts";

test("a Helper for each product, by its name", () => {
  assert.deepEqual(HELPER_APPS, [STILLFAIL, ...PRODUCTS.map((p) => p.product)].map((p) => `${p.name} Helper.app`));
});

test("the Helper's Info.plist says still.fail only as the product's name, never in its identifier", () => {
  const plist = readFileSync(join(import.meta.dirname, "../station/native/helper/Info.plist"), "utf8");
  const other = plist.replaceAll("still.fail", "monoid");
  assert.match(other, /<string>fail\.still\.helper<\/string>/);
  assert.match(other, /<key>CFBundleName<\/key>\s*<string>monoid Helper<\/string>/);
  assert.match(other, /<key>CFBundleDisplayName<\/key>\s*<string>monoid Helper<\/string>/);
});
