import type { JSPI } from "./pion-host.ts";

type Failure = "network" | "http" | "digest" | "compile" | "link" | "slot";
type Stage = "hot.demand" | "cold.idle" | "cold.demand";
export type SplitReport = (code: `${Stage}.${Failure}`) => void;

export class CoreWasmError extends Error {
  readonly kind: Failure;
  constructor(message: string, kind: Failure = "link") {
    super(message);
    this.kind = kind;
  }

  report(to: SplitReport | undefined, stage: Stage) {
    // Never pass the browser error, a URL or a table index to the page.
    try { to?.(`${stage}.${this.kind}`); } catch { /* Reporting cannot change recovery. */ }
    return this;
  }
}
export class CoreDownloadError extends CoreWasmError {}

// Binaryen 134 names each placeholder after its slot in the primary's table. The cold
// module imports the original memory and table and fills those slots on instantiation.
export async function instantiateSplitWasm(
  module: WebAssembly.Module, imports: WebAssembly.Imports, js: JSPI, loadCold: () => Promise<WebAssembly.Module>,
  report?: SplitReport,
) {
  let installed = false;
  const deferred: WebAssembly.ModuleImports = Object.create(null);
  let flight: Promise<void> | undefined;
  let demanded = false, badSlot = false;
  let idleFailure: CoreWasmError | undefined;
  function install(demand: boolean) {
    if (demand && !demanded) {
      demanded = true;
      // A rejected prefetch now stops a real call. No second download is needed.
      idleFailure?.report(report, "cold.demand");
    }
    return flight ??= link().catch(cause => {
      const error = cause instanceof CoreWasmError ? cause : new CoreWasmError("Could not link the cold module");
      // Report once for all callers. A real call that joined a pending prefetch takes priority.
      error.report(report, demanded ? "cold.demand" : "cold.idle");
      if (error instanceof CoreDownloadError) {
        flight = undefined;
        demanded = false;
      } else if (!demanded) idleFailure = error;
      throw error;
    });
  }
  async function link() {
    const cold = await loadCold();
    await WebAssembly.instantiate(cold, { primary: instance.exports });
    installed = true;
  }
  // Idle prefetch must leave the hot module usable. A real call awaits install() itself:
  // it retries a dropped connection or sees the same rejection for a bad module.
  const warm = () => install(false).catch(() => undefined);
  function missingSlot(): never {
    const error = new CoreWasmError("Missing cold Wasm function", "slot");
    if (!badSlot) error.report(report, "cold.demand");
    badSlot = true;
    throw error;
  }
  for (const entry of WebAssembly.Module.imports(module)) {
    if (entry.module === "pion_rt") continue;
    if (entry.kind !== "function" || entry.module !== "deferred.deferred" || !/^(0|[1-9]\d*)$/.test(entry.name)) {
      throw new CoreWasmError("Unexpected split Wasm import", "slot").report(report, "hot.demand");
    }
    const slot = Number(entry.name);
    deferred[entry.name] = new js.Suspending(async (...args: unknown[]) => {
      const table = instance.exports.__indirect_function_table as WebAssembly.Table;
      if (!(table instanceof WebAssembly.Table) || slot >= table.length) missingSlot();
      const stub = table.get(slot);
      await install(true);
      const target = table.get(slot);
      if (typeof target !== "function" || target === stub) missingSlot();
      // Resume just this call. Earlier code in the suspended entry can already have written data.
      return js.promising(target)(...args);
    });
  }
  const instance = await WebAssembly.instantiate(module, { ...imports, "deferred.deferred": deferred })
    .catch(() => { throw new CoreWasmError("Could not link the hot module").report(report, "hot.demand"); });
  return { instance, warm, installed: () => installed };
}
