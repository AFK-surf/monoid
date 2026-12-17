// Second half of the pre-quarters usage page parity matrix (`en` + `remoteFrom`) (see mb-reader-usage-page-fixture.ts).
import { test } from "node:test";
import { pionBinary } from "../src/read/mb-reader.ts";
import { compareUsagePage } from "./mb-reader-usage-page-fixture.ts";
import { readerSkip } from "./prereq.ts";

const skip = readerSkip(pionBinary(), "the reader is not built here");
test("the reader reads the usage page as the worker does, of a store whose calls before the quarters are taken in (en, remoteFrom)", { skip }, () => compareUsagePage(false, "b"));
