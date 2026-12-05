// Exports of agy-upstream-proxy.mjs used by unit and loopback integration tests.
import type http from "node:http";
import type https from "node:https";

export const UPSTREAM_ORIGIN: string;
export const AGY_PROXY_RESET_FILE: string;
export const AGY_PROXY_PORT_FILE: string;
export const AGY_PROXY_CA_FILE: string;
export const AGY_PROXY_LEVELS: readonly { readonly firstByteMs: number; readonly chunkIdleMs: number }[];

export function generateProxyHostname(): string;
export function goNetDnsMode(godebug: unknown): "auto" | "go" | "cgo";
export function resolvesStrictlyToLoopback(hostname: string, env?: Record<string, string | undefined>, platform?: NodeJS.Platform): Promise<boolean>;
export function generateLoopbackTlsIdentity(hostname?: string, nowMs?: number): { host: string; certPem: string; keyPem: string };
export function isStreamingRequest(method: string, rest: string): boolean;
export function isAllowedLocalHost(hostHeader: unknown, port: number, expectedHost?: string): boolean;
export function parseProxyPath(rawPath: string, expectedToken: string): string | null;
export function filterHopByHopHeaders(rawHeaders: readonly string[], extraDrop?: readonly string[]): Record<string, string | string[]>;
export function writeProxyResetSignal(stateDir: string, payload: { seq: number; event: "reset" | "retry"; level: number; at: number }): boolean;
export function writeProxyPortFile(stateDir: string, port: number): boolean;
export function writeProxyCertFile(stateDir: string, certPem: string): boolean;

export class AgyStreamBackoff {
  constructor(options?: { levels?: readonly { firstByteMs: number; chunkIdleMs: number }[] });
  readonly resets: number;
  budget(): { level: number; firstByteMs: number | null; chunkIdleMs: number | null };
  onRequestStart(): { level: number; firstByteMs: number | null; chunkIdleMs: number | null; notifyRetryLevel: number | null };
  recordReset(at: number): { level: number; shouldNotify: boolean };
  recordComplete(startedAt: number, statusCode: number): void;
}

export function createAgyProxyServer(options?: {
  upstreamOrigin?: string;
  host?: string;
  token?: string;
  stateDir?: string;
  levels?: readonly { firstByteMs: number; chunkIdleMs: number }[];
  now?: () => number;
  agent?: http.Agent | https.Agent;
  tls?: { host?: string; certPem: string; keyPem: string };
}): Promise<{
  server: https.Server;
  host: string;
  port: number;
  token: string;
  baseUrl: string;
  certPem: string;
  backoff: AgyStreamBackoff;
  close(): Promise<void>;
}>;
