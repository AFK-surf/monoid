import { Effect } from "effect";
import { ulid } from "../accounts.ts";
import type { Inner } from "../core.ts";
import { CoreError } from "../error.ts";
import { t } from "../i18n.ts";
import type { HubConnectOperation } from "../ops.ts";
import { connect as presentConnect } from "../present.ts";
import { qr } from "../qr.ts";
import { SignalMap } from "../reactive.ts";
import { equal, get, isObject } from "../util.ts";
import { StationAddr } from "./addr.ts";
import { listRows, moveToHub, moveToStation } from "./hub-connect-move.ts";
import { HubStationWire, type HubConnectorMethod } from "./hub-wire.ts";

type Summary = Record<string, unknown>;
type Snapshot = { account: string; generation: number; rows: Summary[] };

function workspaceTopic(workspace: string) {
  return { topic: "workspace", workspace } as const;
}

function unavailable(): CoreError {
  return new CoreError("hub_connectors_unavailable", t("core-logic.hubConnect.unavailable"));
}

export class HubConnectors {
  readonly #core: Inner;
  readonly #snapshots = new SignalMap<string, Snapshot>();
  readonly #reading = new Set<string>();
  readonly #reread = new Set<string>();
  readonly #discovered = new Map<string, string>();
  readonly #moving = new Set<string>();

  constructor(core: Inner) {
    this.#core = core;
  }

  #wire(): HubStationWire | null {
    const wire = this.#core.stations.requests.wire;
    return wire instanceof HubStationWire ? wire : null;
  }

  #role(workspace: string): unknown {
    return get(this.#core.data.shared(workspaceTopic(workspace)), "role");
  }

  #account(workspace: string): string | null {
    return this.#core.workspaces.owner(workspace);
  }

  #allowed(workspace: string): boolean {
    return this.#account(workspace) !== null && !this.#core.pendingAuthConfirm.has(workspace) &&
      get(this.#core.data.shared(workspaceTopic(workspace)), "locked") !== true &&
      this.#core.store.isAuthorized(workspaceTopic(workspace));
  }

  #mayManage(workspace: string): boolean {
    const role = this.#role(workspace);
    return role === "owner" || role === "admin";
  }

  #gen(workspace: string): number {
    return this.#core.store.authGen.workspaceAuthGen(workspace);
  }

  shown(workspace: string): { hubConnectorsAvailable: boolean; hubCanManage: boolean; rows: Summary[] } {
    const snapshot = this.#snapshots.get(workspace);
    const available = snapshot !== undefined && snapshot.generation === this.#gen(workspace) &&
      snapshot.account === this.#account(workspace) && this.#allowed(workspace) &&
      this.#wire()?.connectorsAvailable(workspace) === true;
    return available
      ? { hubConnectorsAvailable: true, hubCanManage: this.#mayManage(workspace), rows: snapshot.rows }
      : { hubConnectorsAvailable: false, hubCanManage: false, rows: [] };
  }

  discover(workspace: string): void {
    const wire = this.#wire();
    const config = this.#core.cloudSync.workspaceHub(workspace);
    const account = this.#account(workspace);
    if (wire === null || config === null || config.account !== account || !this.#allowed(workspace)) {
      this.#discovered.delete(workspace);
      this.#snapshots.delete(workspace);
      return;
    }
    const key = JSON.stringify([account, config.url, this.#gen(workspace)]);
    if (this.#discovered.get(workspace) === key) return;
    this.#discovered.set(workspace, key);
    this.#core.runner.fork(Effect.ignore(wire.probeConnectors(workspace, () => this.#discovered.get(workspace) === key)));
  }

  changed(workspace: string, available: boolean): void {
    if (!available || !this.#allowed(workspace)) {
      this.#snapshots.delete(workspace);
      this.#reread.delete(workspace);
      return;
    }
    const wire = this.#wire();
    const account = this.#account(workspace);
    if (wire === null || account === null) return;
    if (this.#reading.has(workspace)) {
      this.#reread.add(workspace);
      return;
    }
    const generation = this.#gen(workspace);
    const current = () => this.#account(workspace) === account && this.#gen(workspace) === generation && this.#allowed(workspace);
    this.#reading.add(workspace);
    this.#core.runner.fork(wire.connector(workspace, "connect.list", {}, current).pipe(
      Effect.tap((frame) => Effect.sync(() => {
        if (!current() || !wire.connectorsAvailable(workspace) || !Array.isArray(get(frame, "connects"))) return;
        const rows = listRows(frame).filter((row) => typeof row.connectId === "string" &&
          (row.kind === "slack" || row.kind === "feishu" || row.kind === "lark"));
        const snapshot = { account, generation, rows };
        if (!equal(this.#snapshots.get(workspace), snapshot)) this.#snapshots.set(workspace, snapshot);
      })),
      Effect.ignore,
      Effect.ensuring(Effect.sync(() => {
        this.#reading.delete(workspace);
        if (this.#reread.delete(workspace)) this.changed(workspace, wire.connectorsAvailable(workspace));
      })),
    ));
  }

  run(op: HubConnectOperation): Effect.Effect<unknown, CoreError> {
    return Effect.suspend(() => {
      const { workspace } = op;
      const wire = this.#wire();
      const account = this.#account(workspace);
      const generation = this.#gen(workspace);
      const current = () => account !== null && this.#account(workspace) === account &&
        this.#gen(workspace) === generation && this.#allowed(workspace) && this.#mayManage(workspace);
      if (wire === null || !current()) return Effect.fail(unavailable());
      const hub = (method: HubConnectorMethod, body: Summary = {}) => wire.connector(workspace, method, body, current);
      const refresh = Effect.sync(() => this.changed(workspace, wire.connectorsAvailable(workspace)));
      if (op.action === "admin") {
        return hub("connect.admin", op.body).pipe(Effect.map((reply) => {
          const result = get(reply, "result");
          if (op.body.action !== "register.start" && op.body.action !== "register.status") return result;
          return isObject(result) && typeof result.url === "string" ? { ...result, qr: qr(result.url) } : result;
        }), Effect.ensuring(refresh));
      }
      if (op.action === "upsert") {
        const connectId = op.id || ulid(this.#core.host);
        let config = op.config;
        if (op.id !== "" && isObject(config.settings)) {
          const previous = this.shown(workspace).rows.find((row) => row.connectId === op.id && row.revision === op.revision);
          if (previous === undefined) {
            return Effect.fail(new CoreError("hub_connector_changed", t("core-logic.hubConnect.changed")));
          }
          config = mergeHubConnectSettings(config, previous);
        }
        return hub("connect.upsert", { connectId, config, expectedRev: op.revision }).pipe(
          Effect.map(() => ({ id: connectId })), Effect.ensuring(refresh),
        );
      }
      if (op.action === "verify" || op.action === "reconnect" || op.action === "delete") {
        return hub(`connect.${op.action}`, {
          connectId: op.id,
          ...(op.action === "delete" ? { expectedRev: op.revision, cleanup: true } : {}),
        }).pipe(Effect.as(null), Effect.ensuring(refresh));
      }
      const target = StationAddr.parse(op.station);
      if (target.workspace !== workspace || !this.#core.store.isAuthorized({ topic: "overview", station: op.station })) {
        return Effect.fail(CoreError.invalid(t("core-logic.hubConnect.invalid")));
      }
      const key = op.action === "toStation" ? `${workspace}/hub/${op.id}` : `${op.station}/${op.id}`;
      if (this.#moving.has(key)) return Effect.fail(new CoreError("hub_migration_pending", t("core-logic.hubConnect.pending")));
      this.#moving.add(key);
      const station = (id: string, stage: string, body: Summary) => this.#core.stations.requests.call(
        target, "POST", `/connects/${encodeURIComponent(id)}/hub/${stage}`, body, { guard: current },
      );
      const work = op.action === "toHub" ? moveToHub(hub, station, op.id) :
        op.action === "toStation" ? moveToStation(hub, station, op.id, op.revision) :
          station(op.id, op.resume, { resume: true }).pipe(Effect.mapError((error) =>
            error.status === 409 && error.message === "Prepare this connector move again"
              ? new CoreError("hub_resume_old_station", t("core-logic.hubConnect.resumeOld"), 409)
              : error));
      return work.pipe(Effect.ensuring(Effect.sync(() => {
        this.#moving.delete(key);
        this.#core.stations.refreshWorkspace(workspace);
        this.changed(workspace, wire.connectorsAvailable(workspace));
      })));
    });
  }
}

// Hub applies a shallow patch at the config level.
export function mergeHubConnectSettings(config: Summary, previous: Summary): Summary {
  if (!isObject(config.settings)) return config;
  const settings = isObject(previous.settings) ? previous.settings : {};
  return { ...config, settings: { ...settings, ...config.settings } };
}

/// Present a public Hub summary, which can omit settings and bindings for members.
export function hubConnectShown(row: Summary): Summary {
  const kind = row.kind === "slack" ? "slack" : "feishu";
  const settings = isObject(row.settings) ? row.settings : {};
  const bind = isObject(row.bind) ? row.bind : {};
  const haveRuntime = typeof bind.runtime === "string" && bind.runtime !== "";
  const team = get(get(settings, "team"), "name");
  const status = typeof row.state === "string" ? row.state : "offline";
  const feishu = {
    appId: "", appSecret: "",
    domain: row.kind === "lark" || settings.domain === "lark" ? "lark" : "feishu",
    threads: settings.threads === true, directThreads: settings.directThreads === true,
  };
  const shown = presentConnect({
    id: row.connectId, kind, name: get(settings, "botName") || team || row.connectId,
    team: typeof team === "string" ? team : null,
    botImage: get(settings, "botImage") ?? null,
    enabled: row.enabled ?? status !== "disabled",
    mode: row.mode ?? "multi-session", requireMention: row.requireMention !== false,
    bind: haveRuntime ? bind : { runtime: "claude" }, slack: { appToken: "", botToken: "" },
    ...(kind === "feishu" ? { feishu } : {}),
    connection: { state: status, lastError: row.lastError ?? null, error: row.lastError ?? null },
    sessions: 0,
  });
  if (!haveRuntime) Object.assign(shown, { runtimeText: "", runText: "" });
  if (row.mode === undefined) Object.assign(shown, { modeText: "", modeShort: "" });
  return shown;
}
