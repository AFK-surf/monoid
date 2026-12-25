// Second half of the usage page parity matrix (`en` + `remoteFrom`) for a store with contexts kept (see mb-reader-usage-page-fixture.ts).
import { test } from "node:test";
import { pionBinary } from "../src/read/mb-reader.ts";
import { compareUsagePage } from "./mb-reader-usage-page-fixture.ts";
import { readerSkip } from "./prereq.ts";

const skip = readerSkip(pionBinary(), "the reader is not built here");
test("the reader reads the usage page as the worker does, its contexts kept (en, remoteFrom)", { skip }, () => compareUsagePage(true, "b"));
