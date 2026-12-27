// Use the same package and SHA-256 on the page, in the worker and in Cache Storage.
declare const __APP_VERSION__: string;
declare const __APP_WASM_HASHES__: Record<string, string> | undefined;

export function appWasmHash(name: string): string | null {
  if (typeof __APP_WASM_HASHES__ !== "object" || __APP_WASM_HASHES__ === null) return null;
  const hash = __APP_WASM_HASHES__[name];
  return typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash) ? hash : null;
}

export function appFile(name: string, version = __APP_VERSION__): string {
  const hash = appWasmHash(name);
  return `/mbui/${name}?b=${version}` + (hash ? `&h=${hash}` : "");
}

export function coreWasmName(jspi: boolean): "core.hot.wasm" | "core.wasm" {
  return jspi && appWasmHash("core.hot.wasm") && appWasmHash("core.cold.wasm") ? "core.hot.wasm" : "core.wasm";
}

export function appWasmName(jspi: boolean): "stillfail_web.hot.wasm" | "stillfail_web.wasm" {
  return jspi && appWasmHash("stillfail_web.hot.wasm") && appWasmHash("stillfail_web.cold.wasm")
    ? "stillfail_web.hot.wasm" : "stillfail_web.wasm";
}
