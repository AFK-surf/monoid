import type http from "node:http";
import type { LookupFunction } from "node:net";

export declare const MONITORED_TARGET: string;
export declare const AGY_PROXY_RESET_FILE: string;
export declare const AGY_STALL_WATCHDOG_MS: number;
export declare const AGY_PROXY_WATCHDOG_MARGIN_MS: number;
export declare const AGY_PROXY_MAX_STALL_MS: number;
export declare const AGY_PROXY_JITTER_RATIO: number;
export declare const AGY_PROXY_LEVELS: readonly Readonly<{ stallMs: number }>[];
export declare const AGY_PROXY_VERIFIED_VERSIONS: readonly string[];

export declare function jitterTimeoutMs(baseMs: number, jitterRatio?: number, random?: () => number, maxMs?: number): number | null;
export declare function parseAgyVersion(raw: string): string | null;
export declare function isVerifiedAgyVersion(raw: string): boolean;
export declare function probeAgyVersion(command: string, env?: NodeJS.ProcessEnv, timeoutMs?: number): Promise<boolean>;
export declare function hasCustomUpstreamProxyEnv(env: Record<string, string | undefined>): boolean;
export declare function verifyProxyAuth(header: string | undefined, expected: string): boolean;
export declare function stripIpv6Brackets(host: string): string;
export declare function parseConnectTarget(rawTarget: string | undefined): { host: string; port: number; canonical: string } | null;
export declare function parseCliArgs(argv: readonly string[]): { verified: boolean; command: string; args: string[] } | null;
export declare function scrubDiagnosticEnv(env: Record<string, string | undefined>): Record<string, string>;

export declare class AgyStreamBackoff {
  constructor(options?: {
    levels?: readonly { stallMs: number }[];
    jitterRatio?: number;
    random?: () => number;
    maxStallMs?: number;
  });
  readonly resets: number;
  currentBudget(): { level: number; stallMs: number | null };
  recordReset(nowMs: number): { level: number; shouldNotify: boolean };
  noteRetryStart(): number;
  recordSuccess(startedAtMs: number): boolean;
}

export declare function writeProxySignal(stateDir: string, payload: Record<string, unknown>): boolean;

export type AgyConnectProxyHandle = {
  server: http.Server;
  port: number;
  authUser: string;
  authPass: string;
  proxyUrl: string;
  backoff: AgyStreamBackoff;
  close(): Promise<void>;
};

export declare function createAgyConnectProxy(options?: {
  monitoredTargets?: Iterable<string>;
  stateDir?: string;
  levels?: readonly { stallMs: number }[];
  jitterRatio?: number;
  random?: () => number;
  maxStallMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  dialTimeoutMs?: number;
  headersTimeoutMs?: number;
  requestTimeoutMs?: number;
  maxConnections?: number;
  maxPendingConnections?: number;
  minSuccessFlights?: number;
  minSuccessClientBytes?: number;
  minSuccessUpstreamBytes?: number;
  lookup?: LookupFunction;
  authUser?: string;
  authPass?: string;
  onSignal?: (payload: { seq: number; event: string; level: number; at: number }) => void;
}): Promise<AgyConnectProxyHandle>;
