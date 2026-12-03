// Shared types for AirPlay / Apple TV / HomePod devices attached to a station.
import type { AirPlayProtocol } from "../../../../client/core-ts/src/rig-form.ts";
import { CodedRefusal, type NoticeCode } from "../../ops/notice-code.ts";
export { AIRPLAY_PROTOCOLS, type AirPlayProtocol } from "../../../../client/core-ts/src/rig-form.ts";

export type AirPlayPairingRequirement = "mandatory" | "optional" | "notNeeded" | "unsupported" | "disabled";

export type AirPlayCandidateProtocol = {
  protocol: AirPlayProtocol;
  pairing: AirPlayPairingRequirement;
};

export type AirPlayCandidate = {
  identifier: string;
  name: string;
  address: string;
  model: string;
  os?: string;
  protocols: AirPlayCandidateProtocol[];
  alreadyAdded?: boolean;
};

export type AirPlayControlAction =
  | "status"
  | "power"
  | "remote"
  | "apps"
  | "launch"
  | "playing"
  | "seek"
  | "volume"
  | "keyboard"
  | "play_url"
  | "stream_audio";

export const AIRPLAY_CONTROL_ACTIONS: readonly AirPlayControlAction[] = [
  "status",
  "power",
  "remote",
  "apps",
  "launch",
  "playing",
  "seek",
  "volume",
  "keyboard",
  "play_url",
  "stream_audio",
];

export type AirPlayCredentials = Partial<Record<AirPlayProtocol, string>>;

export type AirPlayEnvStatus = {
  ready: boolean;
  python: string | null;
  pyatvVersion: string | null;
  error?: string;
  /// `error` as a code a client says in its own words.
  errorCode?: NoticeCode;
};

export type AirPlayPairStartResult = {
  pairToken: string;
  protocol: AirPlayProtocol;
  deviceProvidesPin: boolean;
};

export type AirPlayPairFinishResult = {
  credentials: string;
  protocol: AirPlayProtocol;
};

/// Made of words, `opts.errorCode` goes beside them (a generic code, `genericCode`, or none); made of a code, its words in the
/// station's language and `coded` true (a route words it again in the requester's).
export class AirPlayError extends CodedRefusal {
  readonly code: string;
  readonly coded: boolean;

  constructor(code: string, message: string | NoticeCode, opts?: { errorCode?: NoticeCode }) {
    super(message, opts);
    this.name = "AirPlayError";
    this.code = code;
    this.coded = typeof message !== "string";
  }
}

/// The status a device error answers with, by its code (`module.ts` `deviceErrorAnswer`).
export const deviceErrorStatus = (code: string): number =>
  code === "invalid_params" || code === "invalid_pin" || code === "invalid_pair_id" || code === "invalid_pair_token"
    ? 422
    : code === "adb_unauthorized" || code === "auth_failed"
    ? 401
    : code === "device_not_found"
    ? 404
    : code === "pyatv_missing" || code === "adb_missing"
    ? 503
    : 502;

export interface AirPlayAdapter {
  envStatus(): Promise<AirPlayEnvStatus>;
  installEnv(): Promise<{ ok: true; pyatvVersion: string; python: string }>;
  scan(opts?: { timeoutMs?: number; host?: string }): Promise<AirPlayCandidate[]>;
  pairStart(params: { identifier: string; address?: string; protocol: AirPlayProtocol }): Promise<AirPlayPairStartResult>;
  pairFinish(params: { pairToken: string; pin?: string }): Promise<AirPlayPairFinishResult>;
  pairCancel(params: { pairToken: string }): Promise<void>;
  control(params: {
    identifier: string;
    address?: string;
    credentials?: AirPlayCredentials;
    action: AirPlayControlAction;
    args?: Record<string, unknown>;
  }): Promise<unknown>;
  close(): Promise<void>;
}
