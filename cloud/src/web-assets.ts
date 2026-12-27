// The static build and the static Worker must agree on which URLs have a Brotli copy.
const APP = /^\/mbui\/(?:(?:app|host|host_webgpu)\.js|(?:stillfail_web|core)\.wasm|(?:stillfail_web|pion_wasm_rt|pion_wasm_rt_web|pion_host_bridge|pion_mbcore_bridge|pdf_provider|words)\.mjs|(?:(?:core-)?words-(?:zh|zh-TW|en|ja|ko)|preview-viz)\.txt)$/;
const CORE = /^\/assets\/(?:worker-[\w-]{8}\.js|(?:sqlite3|stillfail_iroh_wasm_bg)-[\w-]{8}\.wasm)$/;
export const hasBrotliCopy = (path: string): boolean =>
  APP.test(path) || CORE.test(path) || path === "/mbui/core.hot.wasm" || path === "/mbui/core.cold.wasm";
