// Who belongs where: users, workspaces, memberships, invitations and
// stations, in one SQLite-backed object so every change is a single
// transaction. Callers have already verified the account's access token;
// methods here check what that account may do in a workspace.
import { DurableObject } from "cloudflare:workers";
import { nowSeconds, type EmailProof, type Identity } from "./auth";
import { normalizeClassicPrefs, serializeClassicPrefs } from "./classic";
import type { Env } from "./env";
import { setCloud, type Lang } from "./i18n.ts";
import { MeshRelayEvents } from "./mesh-relay-events";
import type { MeshRelay } from "./mesh-relay-registry";
import type { Shows } from "./noticeText";
import type { MovedApp } from "./pushProduct.ts";
import { activityPushes, dropActivity, saveActivity, type LiveChange, type LivePush, type LiveRegistration } from "./liveActivity";
import type { QuarantineChange, RelayListed, RelayQuarantineRow, RelayTokenInput } from "./relay-registry";
import type { Listed, Relays, relays } from "./relays";
import { CLASSIC_SWITCH_IDS, type AccountEvent, type ClassicPrefs, type ClassicSwitchId, type DeviceView, type InviteCodeView, type LockHead, type LockRequestView, type MeView, type PendingInvitation, type ProvisionKeyView, type Role, type StationEvent, type WorkspaceSummary, type WorkspaceView } from "./types";
import { DirectoryDb, type DirectoryHost } from "./directory/db";
import { DirectoryIndexes } from "./directory/indexes";
import { DirectoryLocks, type LockRequestNotify, type MovedReturn } from "./directory/locks";
import { DirectoryMembers } from "./directory/members";
import { DirectoryRelays } from "./directory/relays";
import { initSchema, migrateFreePlan, migrateStationCapFloor, migrateStationMembers } from "./directory/schema";
import { DirectorySockets } from "./directory/sockets";
import { DirectoryStations } from "./directory/stations";
import { MOVE_COLUMNS, MOVE_DROPPED_COLUMNS, MOVE_SKIPPED, MOVE_TABLES, fail, sockets, type AddedMail, type Delivery, type OutboxKind, type PushDevice, type PushOrder, type PushRegistration, type Row } from "./directory/types";
import { DirectoryWorkspaces } from "./directory/workspaces";

export {
  ADDED_MAIL_EVERY_SEC, CLOSE, DirectoryError, ENROLLMENT_TTL_SEC, EVENTS_PROTOCOLS, INVITATION_TTL_SEC,
  LIMITS_MAX, LOCK_REQUEST_TTL_SEC, PING_SEC, PLANS, ROLES, SILENT_MS, sockets,
  type AddedMail, type Delivery, type Plan, type PushDevice, type PushRegistration, type Role,
} from "./directory/types";

export class CoreDirectory extends DurableObject<Env> {
  /** Workspaces whose kept chain was checked while this object lives (directory/locks.ts). */
  protected readonly lockSeen = new Set<string>();

  #db: DirectoryDb;
  #meshEvents = new MeshRelayEvents();
  #locks: DirectoryLocks;
  #relays: DirectoryRelays;
  #stations: DirectoryStations;
  #sockets: DirectorySockets;
  #workspaces: DirectoryWorkspaces;
  #members: DirectoryMembers;
  #indexes: DirectoryIndexes;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    setCloud(env.PUBLIC_ORIGIN);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.#db = new DirectoryDb(ctx, env);
    const host: DirectoryHost = {
      tell: (subs, ...events) => this.#sockets.tell(subs, ...events),
      tellEphemeral: (subs, ...events) => this.#sockets.tellEphemeral(subs, ...events),
      tellAll: (event, station, how) => this.tellAll(event, station, how),
      tellStations: (event) => this.tellStations(event),
      sendPrimaryAccount: (sub, event) => this.#sockets.sendPrimaryAccount(sub, event),
      deliver: (kind, key, body, how) => this.#sockets.deliver(kind, key, body, how),
      delivered: () => this.#sockets.delivered(),
      deliveredFor: (targets) => this.#sockets.deliveredFor(targets),
      send: (kind, key, body) => this.send(kind, key, body),
      opened: (kind, key) => this.#sockets.opened(kind, key),
      presence: (station) => this.#sockets.presence(station),
      sendState: (station, urgent, capsChanged) => this.#sockets.sendState(station, urgent, capsChanged),
      disconnect: (station) => this.#sockets.disconnect(station),
      frame: (station) => this.#sockets.frame(station),
      said: (station, message, send) => this.#sockets.said(station, message, send),
      authorizePersonLockAsks: (station, raw) => this.#sockets.authorizePersonLockAsks(station, raw),
      wakePersonLocks: (stations, subs) => this.#sockets.wakePersonLocks(stations, subs),
      betaTold: (sub) => { this.#sockets.deliver("account", sub, { beta: true }); },
      setBeta: (sub, on) => {
        this.#db.run("UPDATE users SET beta = ? WHERE sub = ?", on ? 1 : null, sub);
        this.#sockets.deliver("account", sub, { beta: on });
        return { sub, beta: on };
      },
      setMayCreate: (sub, on) => {
        this.#db.run("UPDATE users SET admitted = ? WHERE sub = ?", on ? "granted" : "free", sub);
        return { sub, may_create: on };
      },
      inviteCodes: () => [],
      changed: (workspace, list, also, only, stations, membershipsChanged) => this.#workspaces.changed(workspace, list, also, only, stations, membershipsChanged),
      notifyStationPeers: (workspace, skip) => this.#workspaces.notifyStationPeers(workspace, skip),
      view: (sub, id, kept, includeMemberships) => this.#workspaces.view(sub, id, kept, includeMemberships),
      removeWorkspace: (id) => this.#workspaces.remove(id),
      standard: (sub) => this.#workspaces.standard(sub),
      accountCaps: (sub, admin) => this.#workspaces.accountCaps(sub, admin),
      memberCap: (workspace) => this.#workspaces.memberCap(workspace),
      stationCap: (workspace) => this.#workspaces.stationCap(workspace),
      rigCap: (workspace) => this.#workspaces.rigCap(workspace),
      workspaceCaps: (workspace) => this.#workspaces.workspaceCaps(workspace),
      seats: (workspace, invited) => this.#workspaces.seats(workspace, invited),
      addEmails: (by, workspace, role, wanted) => this.#members.addEmails(by, workspace, role, wanted),
      addEmailsTx: (by, workspace, role, wanted) => this.#members.addEmailsTx(by, workspace, role, wanted),
      notifyEmailsAdded: (workspace, role, joined, joinedSubs) => this.#members.notifyEmailsAdded(workspace, role, joined, joinedSubs),
      toMail: (by, workspace, joined, added, already, reportsSent) => this.#members.toMail(by, workspace, joined, added, already, reportsSent),
      forgetMailRetry: (workspace, email) => this.#members.forgetMailRetry(workspace, email),
      enrollment: (sub, workspace, name, rig, alone, skipStationCap) => {
        this.#assertWorkspaceNotDeletingSoloOwner(workspace);
        return this.#stations.enrollment(sub, workspace, name, rig, alone, skipStationCap);
      },
      left: (station, home) => this.#stations.left(station, home),
      rigsGone: (workspace, sub) => this.#stations.rigsGone(workspace, sub),
      isStation: (station) => this.isStation(station),
      rigRevokeAuthorize: (sender, workspace, rig, sub) => this.#stations.rigRevokeAuthorize(sender, workspace, rig, sub),
      revoke: (workspace, kind, id, opts) => this.#stations.revoke(workspace, kind, id, opts),
      scheduleAlarm: (atMs) => this.#sockets.scheduleAlarm(atMs),
      meshRelays: () => this.meshRelays(),
      lockHead: (workspace) => this.#locks.lockHead(workspace),
      locked: (workspace) => this.#locks.locked(workspace),
      moved: (workspace) => this.#locks.moved(workspace),
      lockAllowsStation: (workspace, station) => this.#locks.lockAllowsStation(workspace, station),
      lockMembers: (workspace) => this.#locks.lockMembers(workspace),
      lockStations: (workspace) => this.#locks.lockStations(workspace),
      lockRequestCount: (workspace, sub, role) => this.#locks.lockRequestCount(workspace, sub, role),
      lockTurnedOff: (workspace, genesis, after) => this.#locks.lockTurnedOff(workspace, genesis, after),
      lockAfter: (workspace, after) => this.#locks.lockAfter(workspace, after),
      movedReturn: (workspace, genesis) => this.#locks.movedReturn(workspace, genesis),
      appendLockInternal: (workspace, raw) => this.#locks.appendLockInternal(workspace, raw),
      stationSeesSub: (station, sub, workspace) => this.#locks.stationSeesSub(station, sub, workspace),
      resetDevicesSeen: (of) => this.#locks.resetDevicesSeen(of),
      resetRelays: () => this.#relays.resetRelays(),
      resetLocks: () => this.#locks.resetLocks(),
      flushDevices: (force) => this.#locks.flushDevices(force),
      scheduleExpiry: (at) => this.#sockets.activityExpiry(at * 1000),
    };
    this.#locks = new DirectoryLocks(this.#db, host, this.lockSeen);
    this.#relays = new DirectoryRelays(this.#db, host, this.#meshEvents);
    this.#stations = new DirectoryStations(this.#db, host);
    this.#sockets = new DirectorySockets(this.#db, host, this.#meshEvents);
    this.#workspaces = new DirectoryWorkspaces(this.#db, host);
    this.#members = new DirectoryMembers(this.#db, host);

    const left = initSchema(this.#db, { freePlan: () => this.migrateFreePlan(), stationMembers: () => this.migrateStationMembers(), stationCapFloor: () => this.migrateStationCapFloor() });
    this.#indexes = new DirectoryIndexes(this.#db, host, left);
    if (left.length > 0) void ctx.blockConcurrencyWhile(() => this.#indexes.arm());
    if (sockets.where(env) === "objects") this.handOff();
    if (this.#db.one("SELECT 1 AS x FROM outbox LIMIT 1")) {
      void ctx.blockConcurrencyWhile(() => this.#sockets.arm());
    }
  }

  // ── protected hooks (used by migrations & tests) ────────────────────────

  protected handOff(): void {
    this.#sockets.handOff();
  }

  protected migrateStationMembers(): void {
    migrateStationMembers(this.#db);
  }

  protected migrateFreePlan(): void {
    migrateFreePlan(this.#db);
  }

  protected migrateStationCapFloor(): void {
    migrateStationCapFloor(this.#db);
  }

  /** One delivery to an object (a test makes it fail). */
  protected send(kind: OutboxKind, key: string, body: Delivery): Promise<{ live: boolean }> {
    return kind === "account" ? this.env.ACCOUNTS.getByName(key).deliver(key, body) : this.env.STATIONS.getByName(key).deliver(key, body);
  }

  /** Every delivery under way has got there or failed (the tests' barrier, instead of waiting a while). */
  protected settled(): Promise<void> {
    return this.#sockets.settled();
  }

  /** How many devices `recordDevice` holds unwritten (DirectoryLocks.flushDevices). */
  protected pendingDevicesCount(): number {
    return this.#locks.pendingDevicesCount();
  }

  /** The devices `recordDevice` holds written (at once unless `force` is false: then as the cron's minute does). */
  protected flushDevices(force = true): void {
    this.#locks.flushDevices(force);
  }

  /**
   * Drops station sockets silent at `now`; says whether any station is still connected. The org bindings ended by the
   * Directory's own clock are taken out first, the alarm set for the next to end (directory/orgs.ts
   * `sweepExpiredBindings`).
   */
  protected sweep(now: number): boolean {
    return this.#sockets.sweep(now);
  }

  // ── notifications, sockets, and presence ────────────────────────────────

  seen(sub: string): number {
    return this.#sockets.seen(sub);
  }

  closed(sub: string, gen: number): void {
    this.#sockets.closed(sub, gen);
  }

  tellAll(event: AccountEvent, station: StationEvent | null, how: { ephemeral?: boolean } = {}): void {
    this.#sockets.tellAll(event, station, how);
  }

  tellStations(event: StationEvent): void {
    this.#sockets.tellStations(event);
  }

  modelsMade(etag: string): Promise<void> {
    return this.#sockets.modelsMade(etag);
  }

  fetch(request: Request): Promise<Response> {
    return this.#sockets.fetch(request);
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    return this.#sockets.webSocketMessage(ws, message);
  }

  webSocketClose(ws: WebSocket, code: number): Promise<void> {
    return this.#sockets.webSocketClose(ws, code);
  }

  webSocketError(ws: WebSocket): Promise<void> {
    return this.#sockets.webSocketError(ws);
  }

  async alarm(): Promise<void> {
    try {
      await this.#sockets.alarm((now) => this.sweep(now));
      // (after what waits to be delivered: an index holds everything up while it is made)
      await this.#indexes.alarm();
    } catch (error) {
      await this.#indexes.failed();
      throw error;
    }
  }

  // ── accounts and workspaces ─────────────────────────────────────────────

  accountFor(sub: string, email: string): { sub: string; name: string; picture: string } | null {
    return this.#workspaces.accountFor(sub, email);
  }

  identityProfile(sub: string): { blocked: boolean; name: string; picture: string; instanceId?: string } | null {
    return this.#workspaces.identityProfile(sub);
  }

  userInstanceId(sub: string): string | null {
    return this.#workspaces.userInstanceId(sub);
  }

  ensureIdentityUser(identity: Identity, opts: { matchEmail: boolean }): { sub: string; name: string; picture: string; blocked: boolean } {
    return this.#workspaces.ensureIdentityUser(identity, opts);
  }

  federatedAccount(issuer: string, externalSub: string, email: string, fallback: string) {
    return this.#workspaces.federatedAccount(issuer, externalSub, email, fallback);
  }

  appleAccount(appleSub: string, email: string): { status: "linked" | "conflict"; account: { sub: string; email: string; name: string; picture: string } } | { status: "new" } {
    return this.#workspaces.appleAccount(appleSub, email);
  }

  linkApple(appleSub: string, userSub: string, email: string, refreshToken: string | null): void {
    this.#workspaces.linkApple(appleSub, userSub, email, refreshToken);
  }

  upsertUser(identity: Identity, proof?: EmailProof, expectedInstanceId?: string, onlyOrg?: string): { created: boolean; instanceId: string } {
    return this.#workspaces.upsertUser(identity, proof, expectedInstanceId, onlyOrg);
  }

  setOwnPicture(sub: string, picture: unknown): { picture: string } {
    return this.#workspaces.setOwnPicture(sub, picture);
  }

  openToSignIn(workspace: string, open: boolean): void {
    this.#workspaces.openToSignIn(workspace, open);
  }

  joinBySignIn(email: string, role: Role | null = null): Promise<void> {
    return this.#workspaces.joinBySignIn(email, role);
  }

  me(sub: string): { user: MeView | null; workspaces: WorkspaceSummary[]; classic_rev: number } & ReturnType<typeof relays> {
    return this.#workspaces.me(sub);
  }

  createWorkspace(sub: string, name: string, admin: boolean, code: unknown): WorkspaceView {
    return this.#workspaces.createWorkspace(sub, name, admin, code);
  }

  workspace(sub: string, id: string): WorkspaceView {
    return this.#workspaces.workspace(sub, id);
  }

  setRelays(sub: string, id: string, input: unknown): WorkspaceView {
    return this.#workspaces.setRelays(sub, id, input);
  }

  setWay(sub: string, id: string, way: unknown, on: unknown): WorkspaceView {
    return this.#workspaces.setWay(sub, id, way, on);
  }

  manages(sub: string, id: string, station?: string): void {
    this.#workspaces.manages(sub, id, station);
  }

  updateWorkspace(sub: string, id: string, input: { name?: unknown; emoji?: unknown; icon?: unknown }): WorkspaceView {
    return this.#workspaces.updateWorkspace(sub, id, input);
  }

  deleteWorkspace(sub: string, id: string): Promise<void> {
    return this.#workspaces.deleteWorkspace(sub, id);
  }

  // ── members, invitations, and roles ─────────────────────────────────────

  addMembers(sub: string, workspace: string, role: Role, emails: unknown, reportsSent = false, seen?: unknown): { joined: string[]; added: string[]; already: string[]; view: WorkspaceView; mail: AddedMail } {
    return this.#members.addMembers(sub, workspace, role, emails, reportsSent, seen);
  }

  mailFailed(workspace: string, emails: string[], sent: string[] = []): void {
    this.#members.mailFailed(workspace, emails, sent);
  }

  removeAdded(sub: string, workspace: string, email: string): WorkspaceView {
    return this.#members.removeAdded(sub, workspace, email);
  }

  invite(sub: string, workspace: string, role: Role, email: string | null, seen?: unknown): Promise<{ token: string; id: string; expires_at: number }> {
    return this.#members.invite(sub, workspace, role, email, seen);
  }

  previewInvitation(token: string, viewerEmail?: string): Promise<{ workspace: string; name: string; role: Role; inviter: string; email: string | null }> {
    return this.#members.previewInvitation(token, viewerEmail);
  }

  acceptInvitation(sub: string, email: string, token: string): Promise<WorkspaceView> {
    return this.#members.acceptInvitation(sub, email, token);
  }

  invitationsFor(email: string): PendingInvitation[] {
    return this.#members.invitationsFor(email);
  }

  acceptById(sub: string, email: string, id: string): Promise<WorkspaceView> {
    return this.#members.acceptById(sub, email, id);
  }

  declineById(email: string, id: string): void {
    this.#members.declineById(email, id);
  }

  revokeInvitation(sub: string, workspace: string, id: string): void {
    this.#members.revokeInvitation(sub, workspace, id);
  }

  setRole(sub: string, workspace: string, target: string, role: Role): Promise<WorkspaceView> {
    return this.#members.setRole(sub, workspace, target, role);
  }

  removeMember(sub: string, workspace: string, target: string): Promise<void> {
    return this.#members.removeMember(sub, workspace, target);
  }

  #assertWorkspaceNotDeletingSoloOwner(workspace: string): void {
    const members = this.#db.rows(
      "SELECT u.deleting_at FROM members m LEFT JOIN users u ON u.sub = m.sub WHERE m.workspace = ?",
      workspace,
    );
    if (members.length === 1 && members[0]!.deleting_at !== null && members[0]!.deleting_at !== undefined) {
      fail(409, "account_deleting");
    }
  }

  checkDeleteAccount(sub: string): { ok: true } {
    this.#members.checkDeleteAccount(sub);
    return { ok: true };
  }

  beginDeleteAccount(sub: string, token: string, expectedInstanceId?: string): { alreadyDeleted: boolean; wasDeleting: boolean } {
    return this.#members.beginDeleteAccount(sub, token, expectedInstanceId);
  }

  renewDeleteAccount(sub: string, token: string): { ok: true } {
    return this.#members.renewDeleteAccount(sub, token);
  }

  releaseDeleteAccount(sub: string, token: string, keepDeletingLock: boolean): { ok: true } {
    return this.#members.releaseDeleteAccount(sub, token, keepDeletingLock);
  }

  deleteAccount(sub: string, token?: string): Promise<{ appleTokens: string[] }> {
    return this.#members.deleteAccount(sub, token);
  }

  // ── workspace locks ─────────────────────────────────────────────────────

  lock(sub: string, workspace: string, after: number): { head: LockHead | null; entries: unknown[]; movedReturn?: MovedReturn } {
    return this.#locks.lock(sub, workspace, after);
  }

  appendLock(
    sub: string,
    workspace: string,
    entries: unknown,
    replaceMoved?: unknown,
  ): Promise<{ head: LockHead | null } | { refused: string; status: number; head: LockHead | null; entries: any[] }> {
    return this.#locks.appendLock(sub, workspace, entries, replaceMoved);
  }

  personalLockChanged(sub: string, head: LockHead | null, notifyAccount = true): void {
    this.#locks.personalLockChanged(sub, head, notifyAccount);
  }

  userClassicChanged(sub: string, classic: ClassicPrefs, rev: number, notifyPrimary = false): void {
    const normalized = normalizeClassicPrefs(classic);
    const serialized = serializeClassicPrefs(normalized);
    if (Number.isInteger(rev) && rev > 0) {
      const row = this.#db.one("SELECT classic_rev FROM users WHERE sub = ?", sub);
      if (row && (row.classic_rev === null || (row.classic_rev as number) < rev)) {
        this.#db.run("UPDATE users SET classic = ?, classic_rev = ? WHERE sub = ?", serialized, rev, sub);
      }
    }
    if (notifyPrimary) {
      this.#sockets.sendPrimaryAccount(sub, { type: "classic", classic: normalized, rev });
    }
  }

  clearLock(
    sub: string,
    workspace: string,
    genesis?: string,
    head?: string,
    resets?: unknown,
  ): Promise<{ ok: true } | { refused: string; status: number; head: LockHead | null; entries: any[] }> {
    return this.#locks.clearLock(sub, workspace, genesis, head, resets);
  }

  recordDevice(sub: string, workspace: string, device: string, said: { base?: string; kind?: string; label?: string }): ReturnType<typeof relays> {
    return this.#locks.recordDevice(sub, workspace, device, said);
  }

  /** A device's ask for a credential, in one call (the one object every ask waits its turn on: two calls of it were each
   * ask's, its queue 5 s long when a device's endpoints asked together, 2026-11-23): the asker's role, refusing one who
   * is not a member before anything is kept, then the device kept as recordDevice keeps it and the relays it is told.
   * `issued_at`: when the credential is issued, whenever the Worker signs it (stations.ts `credentialIssuedAt`).
   * `account`: the asker's email and name as they are now, which the credential names (its access token may be from
   * before they changed). */
  isBeta(sub: string): boolean {
    return Boolean(this.#db.one("SELECT beta FROM users WHERE sub = ?", sub)?.beta);
  }

  setBeta(sub: string, on: boolean): { sub: string; beta: boolean } {
    this.#db.run("UPDATE users SET beta = ? WHERE sub = ?", on ? 1 : null, sub);
    this.#sockets.deliver("account", sub, { beta: on }, { always: true });
    this.#sockets.tell([sub], { type: "workspaces" });
    return { sub, beta: on };
  }

  setBlocked(sub: string, on: boolean): void {
    this.#db.run("UPDATE users SET blocked = ? WHERE sub = ?", on ? 1 : null, sub);
    if (on) void this.#stations.revokeSessions(sub, null);
  }

  credentialDevice(sub: string, workspace: string, device: string, said: { base?: string; kind?: string; label?: string }): { role: Role; issued_at: number; account?: { email: string; name: string } } & ReturnType<typeof relays> {
    const role = this.#stations.memberRole(sub, workspace);
    const issued_at = this.#stations.credentialIssuedAt(sub, workspace);
    const user = this.#db.one("SELECT email, name FROM users WHERE sub = ?", sub);
    return {
      role,
      issued_at,
      ...(user ? { account: { email: String(user.email), name: String(user.name) } } : {}),
      ...this.#locks.recordDevice(sub, workspace, device, said),
    };
  }

  devices(sub: string, workspace: string): { devices: DeviceView[] } {
    return this.#locks.devices(sub, workspace);
  }

  requestLock(sub: string, workspace: string, input: Record<string, unknown>): Promise<LockRequestView> {
    return this.#locks.requestLock(sub, workspace, input);
  }

  lockRequestNotify(sub: string, workspace: string, base: string): { notify?: LockRequestNotify; cooled?: true } {
    return this.#locks.lockRequestNotify(sub, workspace, base);
  }

  readyLockRequest(sub: string, workspace: string, base: string): { notify?: LockRequestNotify; cooled?: true; off?: true } {
    return this.#locks.readyLockRequest(sub, workspace, base);
  }

  lockRequests(sub: string, workspace: string): Promise<{ requests: LockRequestView[] }> {
    return this.#locks.lockRequests(sub, workspace);
  }

  dropLockRequest(sub: string, workspace: string, base: string): void {
    this.#locks.dropLockRequest(sub, workspace, base);
  }

  // ── stations, revocations, and push ─────────────────────────────────────

  mayEnroll(sub: string, workspace: string, rig: boolean): void {
    this.#stations.mayEnroll(sub, workspace, rig);
  }
  createEnrollment(sub: string, workspace: string, name: string, alone = false, station: string | null = null): Promise<{ token: string; expires_at: number }> {
    return this.#stations.createEnrollment(sub, workspace, name, alone, station);
  }

  createRigEnrollment(sub: string, workspace: string, name: string): Promise<{ token: string; expires_at: number }> {
    return this.#stations.createRigEnrollment(sub, workspace, name);
  }

  provisionKeys(sub: string, workspace: string, revealWorkspace = false): ProvisionKeyView[] {
    return this.#stations.provisionKeys(sub, workspace, revealWorkspace);
  }

  createProvisionKey(sub: string, workspace: string, name: unknown, days?: unknown, revealWorkspace = false): Promise<ProvisionKeyView & { key: string }> {
    return this.#stations.createProvisionKey(sub, workspace, name, days, revealWorkspace);
  }

  revokeProvisionKey(sub: string, workspace: string, keyId: unknown, revealWorkspace = false): { id: string; name: string; prefix: string; revoked: boolean } {
    return this.#stations.revokeProvisionKey(sub, workspace, keyId, revealWorkspace);
  }

  verifyProvisionKey(keyHash: string): { key_id: string; name: string; prefix: string; workspace: string; workspace_name: string; expires_at: number | null } | null {
    return this.#stations.verifyProvisionKey(keyHash);
  }

  createProvisionedEnrollment(keyHash: string, name: unknown): Promise<{ workspace: string; token: string; expires_at: number } | null> {
    return this.#stations.createProvisionedEnrollment(keyHash, name);
  }

  enroll(token: string, station: string, version: string | null, join = false, locks = false, rig = false, caps = ""): Promise<{ workspace: string; workspace_name: string; name: string; home: string; alone?: true; rig?: { owner: string; owner_email: string; owner_name: string } }> {
    return this.#stations.enroll(token, station, version, join, locks, rig, caps);
  }

  updateStation(sub: string, workspace: string, station: string, input: { name?: unknown; emoji?: unknown; icon?: unknown }): WorkspaceView {
    return this.#stations.updateStation(sub, workspace, station, input);
  }

  setStationMode(sub: string, workspace: string, station: string, mode: unknown): Promise<WorkspaceView> {
    return this.#stations.setStationMode(sub, workspace, station, mode);
  }

  removeStation(sub: string, workspace: string, station: string): Promise<WorkspaceView> {
    return this.#stations.removeStation(sub, workspace, station);
  }

  isStation(station: string): boolean {
    return this.#stations.isStation(station);
  }

  isStationOnline(station: string): boolean {
    return this.#sockets.presence(station).length > 0;
  }

  stationConnected(station: string, version: string | null, caps = ""): { frame: string | null; gen: number } {
    return this.#stations.stationConnected(station, version, caps);
  }

  stationScheduleEpoch(station: string, gen: number): number | null {
    return this.#db.stationScheduleEpoch(station, gen);
  }

  stationState(station: string): string | null {
    return this.#stations.stationState(station);
  }

  stationLeft(station: string, gen: number): void {
    this.#stations.stationLeft(station, gen);
  }

  stationSaid(station: string, message: string): Promise<string[]> {
    return this.#stations.stationSaid(station, message);
  }

  stationPersonLockAsks(station: string, message: string) {
    return this.#stations.stationPersonLockAsks(station, message);
  }

  memberRole(sub: string, workspace: string): Role {
    return this.#stations.memberRole(sub, workspace);
  }

  revokeSessions(sub: string, sids: string[] | null): Promise<void> {
    return this.#stations.revokeSessions(sub, sids);
  }

  async registerActivity(sub: string, sid: string, registration: LiveRegistration): Promise<boolean> {
    if (!saveActivity(this.#db, sub, sid, registration)) return false;
    await this.#sockets.activityExpiry(registration.expires);
    return true;
  }

  advanceActivities(station: string, workspace: string, changes: LiveChange[], now: number): LivePush[] {
    return activityPushes(this.#db, station, workspace, changes, now);
  }

  dropActivity(token: string): void {
    // A delayed 410 for the old token cannot remove a rotation.
    dropActivity(this.#db, token);
  }

  registerPush(sub: string, sid: string, device: PushDevice, lang: Lang = "zh", shows: Shows | null = null, product: string | null = null, order: PushOrder | null = null): void {
    this.#stations.registerPush(sub, sid, device, lang, shows, product, order);
  }

  pushLanguage(sub: string, sid: string, kind: PushDevice["kind"], address: string, change?: { id: string; ticket: string; from: string; lang: Lang }) {
    return this.#stations.pushLanguage(sub, sid, kind, address, change);
  }

  unregisterPush(sub: string, device: { endpoint: string } | { token: string }, order: PushOrder | null = null): void {
    this.#stations.unregisterPush(sub, device, order);
  }

  pushApps(took: { id: string; token: string; app: string; kind?: "fcm" | "apns"; sandbox?: boolean }[]): void {
    this.#stations.pushApps(took);
  }

  dropPush(devices: PushDevice[]): void {
    this.#stations.dropPush(devices);
  }

  pushTargets(station: string, emails: string[], wanted: string | null = null, includeManagers = false, dueGen?: number): { workspace: string; stationName?: string; devices: Record<string, PushRegistration[]>; managers?: PushRegistration[]; moved?: MovedApp[]; normalDevices?: Record<string, PushRegistration[]>; normalManagers?: PushRegistration[] } | null {
    return this.#stations.pushTargets(station, emails, wanted, includeManagers, dueGen);
  }

  // ── relays ──────────────────────────────────────────────────────────────

  meshRelays(): MeshRelay[] {
    return this.#relays.meshRelays();
  }

  meshRelayRegister(body: unknown, signature: unknown, enroll: boolean): Promise<MeshRelay> {
    return this.#relays.meshRelayRegister(body, signature, enroll);
  }

  meshRelayRemove(node: unknown): void {
    this.#relays.meshRelayRemove(node);
  }

  relaysNow(): Relays {
    return this.#relays.relaysNow();
  }

  relayList(): { own: string; relays: RelayListed[]; tokens: { name: string; url: string | null; target: string | null; expires_at: number }[] } {
    return this.#relays.relayList();
  }

  relayTokenRevoke(id: unknown): { revoked: true } {
    return this.#relays.relayTokenRevoke(id);
  }

  relayPut(by: string, input: RelayTokenInput): Listed {
    return this.#relays.relayPut(by, input);
  }

  relayRemove(url: unknown): void {
    this.#relays.relayRemove(url);
  }

  relayToken(by: string, input: RelayTokenInput): Promise<{ token: string; name: string; url: string | null; expires_at: number }> {
    return this.#relays.relayToken(by, input);
  }

  relayEnrolled(token: unknown, said: unknown): Promise<{ url: string; name: string; secret: string }> {
    return this.#relays.relayEnrolled(token, said);
  }

  relayHeard(secretHash: string | null, named: string, from: string | null, nowUrl?: string | null): { kind: "ok"; url: string } | { kind: "move"; fromUrl: string; toUrl: string; checkedSeq: number } {
    return this.#relays.relayHeard(secretHash, named, from, nowUrl);
  }

  async relayCommitMove(secretHash: string, fromUrl: string, toUrl: string, from: string | null, lastSampled: number | null, checkedSeq: number): Promise<{ url: string; moved: boolean }> {
    return this.#relays.relayCommitMove(secretHash, fromUrl, toUrl, from, lastSampled, checkedSeq);
  }

  relayQuarantineState(): { own: string; relays: RelayQuarantineRow[] } {
    return this.#relays.relayQuarantineState();
  }

  relaySetQuarantined(changes: QuarantineChange[]): QuarantineChange[] {
    return this.#relays.relaySetQuarantined(changes);
  }

  // ── cloud migration (move.ts) ───────────────────────────────────────────

  moveExport(): Record<string, Row[]> {
    this.#locks.flushDevices(true);
    const present = new Set(this.#db.rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite_%'").map((r) => r.name as string));
    const out: Record<string, Row[]> = {};
    for (const table of Object.keys(MOVE_COLUMNS)) {
      if (!present.has(table) || MOVE_SKIPPED.has(table)) continue;
      const cols = MOVE_COLUMNS[table]!.map((c) => `"${c}"`).join(", ");
      out[table] = this.#db.rows(`SELECT ${cols} FROM "${table}"`);
    }
    return out;
  }

  async moveImport(tables: Record<string, Row[]>): Promise<Record<string, number>> {
    const here = new Set(this.#db.rows("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => r.name as string));
    // Pre-validate every table, column, and row projection before any DELETE/INSERT so retired non-empty data
    // and empty row projections fail closed without touching existing target rows.
    const prepared: Array<{ table: string; rows: Array<{ names: string[]; values: SqlStorageValue[] }> }> = [];
    const counts: Record<string, number> = {};
    for (const [table, rows] of Object.entries(tables)) {
      if (!/^[a-z0-9_]+$/.test(table)) throw new Error(`move: invalid table ${table}`);
      if (!MOVE_TABLES.has(table) || !here.has(table)) {
        if (rows.length > 0) throw new Error(`move: refusing non-empty retired or skipped table ${table} (${rows.length} rows)`);
        counts[table] = 0;
        continue;
      }
      const allowed = new Set(MOVE_COLUMNS[table]!);
      const dropped = MOVE_DROPPED_COLUMNS[table];
      const cleanRows: Array<{ names: string[]; values: SqlStorageValue[] }> = [];
      for (const row of rows) {
        const names: string[] = [];
        const values: SqlStorageValue[] = [];
        for (const [name, value] of Object.entries(row)) {
          if (allowed.has(name)) {
            names.push(name);
            values.push(value as SqlStorageValue);
          } else if (dropped?.has(name)) {
            continue;
          } else if (value === null || value === undefined) {
            continue;
          } else {
            throw new Error(`move: refusing non-null unknown column ${table}.${name}`);
          }
        }
        if (names.length === 0) throw new Error(`move: refusing empty row projection for ${table}`);
        cleanRows.push({ names, values });
      }
      prepared.push({ table, rows: cleanRows });
    }
    this.#db.ctx.storage.transactionSync(() => {
      // Refuse wiping any target table that still holds non-null data in a legacy column outside the public allowlist.
      for (const { table } of prepared) {
        const allowed = new Set(MOVE_COLUMNS[table]!);
        const dropped = MOVE_DROPPED_COLUMNS[table];
        for (const col of this.#db.rows(`PRAGMA table_info("${table}")`)) {
          const name = col.name as string;
          if (allowed.has(name) || dropped?.has(name)) continue;
          if (this.#db.one(`SELECT 1 AS hit FROM "${table}" WHERE "${name}" IS NOT NULL LIMIT 1`)) {
            throw new Error(`move: refusing to clear target table ${table} with non-null legacy column ${name}`);
          }
        }
      }
      // Clear every target table before inserting any rows so ON DELETE triggers
      // (e.g. station_caps_delete, activity_push_left) cannot wipe freshly inserted child rows.
      for (const { table } of prepared) {
        this.#db.run(`DELETE FROM "${table}"`);
      }
      for (const { table, rows } of prepared) {
        for (const { names, values } of rows) {
          this.#db.run(`INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`, ...values);
        }
      }
      for (const { table, rows } of prepared) {
        const actual = this.#db.one(`SELECT COUNT(*) AS n FROM "${table}"`)?.n;
        const count = typeof actual === "number" ? actual : 0;
        if (count !== rows.length) throw new Error(`move: count mismatch for ${table} (expected ${rows.length}, got ${count})`);
        counts[table] = count;
      }
    });
    this.#locks.resetDevicesSeen();
    this.#relays.resetRelays();
    this.#locks.resetLocks();
    const nextActivity = this.#db.one("SELECT MIN(expires) AS at FROM activity_push")?.at;
    if (typeof nextActivity === "number") await this.#sockets.scheduleAlarm(nextActivity);
    return counts;
  }

  moveAccounts(): string[] {
    return this.#db.rows("SELECT sub FROM users ORDER BY sub").map((r) => r.sub as string);
  }

  /** Read-only authorization for `rig_revoke.put`: `sender` is a full station in `workspace` and `rig` is a rig of `sub` in `workspace`. */
  rigRevokeAuthorize(sender: string, workspace: string, rig: string, sub: string): boolean {
    return this.#stations.rigRevokeAuthorize(sender, workspace, rig, sub);
  }
}

export class Directory extends CoreDirectory {}

