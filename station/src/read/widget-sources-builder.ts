import type { BackfillOptions } from "./mb-reader.ts";
import { RequestedBuilder } from "./requested-builder.ts";

/// Prepare the old threads whose widget sources are needed by a delivery, by the reader's builder (stillfail-pion,
/// src/widgets; `binary`: the program, a test's own where it gives one).
export class WidgetSourcesBuilder extends RequestedBuilder<number> {
  constructor(path: string, options: BackfillOptions = {}, binary?: string) {
    super(
      options,
      { select: { mode: "widget-sources", options: { binary, config: options.readers, logAt: "readers" } }, args: ["--builder", "widget-sources", "--db", path] },
      "thread",
      "widget source preparation",
    );
  }
}
