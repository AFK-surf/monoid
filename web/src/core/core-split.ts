import type { JSPI } from "./pion-host.ts";

export class CoreWasmError extends Error {}
export class CoreDownloadError extends CoreWasmError {}

// Binaryen 134 names each placeholder after its slot in the primary's table. The cold
// module imports the original memory and table and fills those slots on instantiation.
export async function instantiateSplitCore(
  module: WebAssembly.Module, imports: WebAssembly.Imports, js: JSPI, loadCold: () => Promise<WebAssembly.Module>,
) {
  const deferred: WebAssembly.ModuleImports = Object.create(null);
  let flight: Promise<void> | undefined;
  const install = () => flight ??= loadCold().then(async cold => {
    await WebAssembly.instantiate(cold, { primary: instance.exports });
  }).catch(cause => {
    if (cause instanceof CoreDownloadError) {
      flight = undefined;
      throw cause;
    }
    throw new CoreWasmError("Could not link the cold core", { cause });
  });
  // Idle prefetch must leave the hot core usable. A real call awaits install() itself:
  // it retries a dropped connection or sees the same rejection for a bad module.
  const warm = () => install().catch(() => undefined);
  for (const entry of WebAssembly.Module.imports(module)) {
    if (entry.module === "pion_rt") continue;
    if (entry.kind !== "function" || entry.module !== "deferred.deferred" || !/^(0|[1-9]\d*)$/.test(entry.name)) {
      throw new CoreWasmError("Unexpected split core import");
    }
    const slot = Number(entry.name);
    deferred[entry.name] = new js.Suspending(async (...args: unknown[]) => {
      const table = instance.exports.__indirect_function_table as WebAssembly.Table;
      const stub = table.get(slot);
      await install();
      const target = table.get(slot);
      if (typeof target !== "function" || target === stub) throw new CoreWasmError("Missing cold core function");
      // Resume just this call. Earlier code in the suspended entry can already have written data.
      return js.promising(target)(...args);
    });
  }
  const instance = await WebAssembly.instantiate(module, { ...imports, "deferred.deferred": deferred })
    .catch(cause => { throw new CoreWasmError("Could not link the hot core", { cause }); });
  return { instance, warm };
}
