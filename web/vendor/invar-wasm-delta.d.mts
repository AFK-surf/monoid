// Types of invar-wasm-delta.mjs (invar's web/wasm-delta.mjs, vendored byte for byte) for the TypeScript that imports it.
export declare const MAGIC: string;
export declare const CHUNK_MAX: number;
export declare const DEFAULT_MAX_OUTPUT: number;
export declare const DEFAULT_STALL_TIMEOUT_MS: number;
export interface DeltaHeader {
  files: string[];
  oldSize: number;
  oldSha256: string;
  madeSize: number;
  headerSize: number;
}
export declare function checkDeltaPath(name: string): void;
export declare function targetDigest(value: string): string;
export declare function parseDeltaHeader(delta: Uint8Array): DeltaHeader;
/** Yields each block's deflated bytes and its inflated size; the caller sends back the inflated bytes. */
export declare function decodeBlocks(
  old: Uint8Array,
  delta: Uint8Array,
  header: DeltaHeader,
  maxOutputBytes?: number,
): Generator<{ size: number; bytes: Uint8Array }, Uint8Array, Uint8Array>;
export declare function applyWasmDelta(
  old: Uint8Array,
  delta: Uint8Array,
  options: { expectedSha256: string; maxOutputBytes?: number },
): Promise<Uint8Array>;
export interface WasmProgress {
  loaded: number;
  total: number;
  stage: "delta" | "full";
}
export declare function fetchWasmWithDelta(options: {
  url: string;
  expectedSha256?: string;
  baseBytes?: Uint8Array;
  baseUrl?: string;
  deltaUrl?: string;
  fetchImpl?: typeof fetch;
  cache?: Cache;
  cacheKey?: string;
  stallTimeoutMs?: number;
  maxOutputBytes?: number;
  onProgress?: (progress: WasmProgress) => void;
  signal?: AbortSignal;
}): Promise<{
  bytes: Uint8Array;
  response: Response;
  source: "cache" | "delta" | "full";
  deltaBytes?: number;
}>;
