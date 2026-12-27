// The static build and the static Worker must agree on which URLs have a Brotli copy.
const APP = /^\/mbui\/(?:(?:app|host|host_webgpu)\.js|(?:stillfail_web|core)\.wasm|(?:stillfail_web|pion_wasm_rt|pion_wasm_rt_web|pion_host_bridge|pion_mbcore_bridge|pdf_provider|words)\.mjs|words-(?:zh|zh-TW|en|ja|ko)\.txt)$/;
const CORE = /^\/assets\/(?:worker-[\w-]{8}\.js|(?:sqlite3|stillfail_iroh_wasm_bg)-[\w-]{8}\.wasm)$/;
export const hasBrotliCopy = (path: string): boolean => APP.test(path) || CORE.test(path);

// Only these files use the hash in the core's manifest as ?b= instead of the package version.
export const isSpeechModule = (name: string): boolean => /^monoid\.stt\.(?:dashscope|gemini|grok)\.wasm$/.test(name);
