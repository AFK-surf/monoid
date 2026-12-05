// What is the station's own on this machine, never reached through what it lends its members or its control plane
// (the device tools, the drive, a search of the machine's files): its data directory (its key, cloud.json, the profiles'
// homes under it), its config, and what its parts add as they are made (the agents: the profiles' homes elsewhere, the
// machine's runtime logins).
export class Own {
  readonly data: string;
  readonly config: string;
  readonly #more: (() => string[])[] = [];

  constructor(data: string, config: string) {
    this.data = data;
    this.config = config;
  }

  /// What a part keeps that is the station's own too, asked anew each time (a profile may be added meanwhile).
  add(more: () => string[]): void {
    this.#more.push(more);
  }

  /// What the parts add, without the data directory and the config.
  more(): string[] {
    return this.#more.flatMap((more) => more());
  }

  paths(): string[] {
    return [this.data, this.config, ...this.more()];
  }
}

/// The loopback ports this station's own permanent servers listen on (the agents' door, the loopback port; behind a
/// launcher's entrance, its ports too): never reached by other stations' programs (mesh/peer-http.ts), as the door
/// would carry them on further and the rest is the station's own.
export const ownPorts = new Set<number>();

/// Ephemeral per-owner loopback port reservations (e.g., per-process `agy` upstream proxies), kept separate from
/// permanent `ownPorts` so one session can never release a permanent port or another session's reservation.
const ephemeralOwners = new Map<string, number>();
const ephemeralCounts = new Map<number, number>();

export function reserveOwnPort(owner: string, port: number): void {
  if (owner === "" || !Number.isInteger(port) || port < 1 || port > 65535) return;
  const prev = ephemeralOwners.get(owner);
  if (prev === port) return;
  if (prev !== undefined) releaseOwnPort(owner);
  ephemeralOwners.set(owner, port);
  ephemeralCounts.set(port, (ephemeralCounts.get(port) ?? 0) + 1);
}

export function releaseOwnPort(owner: string): void {
  const port = ephemeralOwners.get(owner);
  if (port === undefined) return;
  ephemeralOwners.delete(owner);
  const next = (ephemeralCounts.get(port) ?? 1) - 1;
  if (next <= 0) ephemeralCounts.delete(port);
  else ephemeralCounts.set(port, next);
}

export function isOwnPort(port: number): boolean {
  return ownPorts.has(port) || (ephemeralCounts.get(port) ?? 0) > 0;
}
