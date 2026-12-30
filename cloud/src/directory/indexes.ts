import { clock, nowSeconds } from "../auth";
import type { DirectoryDb, DirectoryHost } from "./db";

/** An index's name, its table, and what of it (its columns, its WHERE). */
export type LateIndex = readonly [name: string, table: string, of: string];

/**
 * Rows found by something other than their key, or dropped once old: each along an index, as without one a call walks
 * the rows of every account and workspace there are, and everyone else's calls wait for it
 * (test/directory-scale.test.ts). With each, the statement that goes by it and what keeping it writes.
 *
 * Making an index walks its whole table too, and all of them made as the object starts keep everyone out for as long as
 * they take together. So a Directory with rows from before them is given them once it started, one an alarm
 * (DirectoryIndexes), in this order: those a revocation goes by, then those of the tables expected to be smallest. Until
 * one is there a call finds the same rows without it, only slower. So no statement names one of these (INDEXED BY fails
 * where it is not there yet), and none is UNIQUE (it would let two rows in until then).
 */
export const LATE_INDEXES: readonly LateIndex[] = [
  // stations.ts revoke, those past REVOCATION_DAYS: an entry a revocation, moved as it is made again.
  ["revocations_by_at", "revocations", "(at)"],
  // stations.ts rigsGone, a person's unused rig tokens; workspaces.ts remove, a workspace's all: an entry a token.
  ["enrollments_by_creator", "enrollments", "(workspace, created_by, rig)"],
  // hub.ts #pruneHubKickState, before each page of kicks sent: an entry a kick waiting (put off, it stays), and one a
  // kick given up.
  ["hub_kick_outbox_by_cutoff", "hub_kick_outbox", "(cutoff) WHERE state = 'pending'"],
  ["hub_kick_outbox_failed", "hub_kick_outbox", "(updated_at) WHERE state = 'failed'"],
  // members.ts deleteAccount: an entry an admin key until it is revoked (admin.ts #activeAdminKeys counts those).
  ["admin_keys_by_creator", "admin_keys", "(created_by) WHERE revoked_at IS NULL"],
  // admin.ts noteOperator, those not seen for a week, and #operators, the others: an entry an operator, moved hourly.
  ["operators_by_seen", "operators", "(seen_at, sub)"],
  // l4es.ts retired, the oldest first: an entry a token until L4ES took it back.
  ["l4es_retired_by_at", "l4es_retired", "(at)"],
  // Authorizations begun and never finished, dropped as another begins (l4es.ts, garden.ts), an L4ES one with its
  // workspace too: an entry each, for the minutes it lasts.
  ["l4es_grants_by_expires", "l4es_grants", "(expires_at)"],
  ["l4es_grants_by_workspace", "l4es_grants", "(workspace)"],
  ["garden_grants_by_expires", "garden_grants", "(expires_at)"],
  // l4es.ts sealLegacy and the start's look for one (directory.ts): an entry a token not sealed yet, none once it is.
  ["workspace_l4es_unsealed", "workspace_l4es", "(workspace) WHERE token NOT LIKE 'sealed1:%'"],
  // hub.ts wakeTarget, the requests too old to come again: an entry a wake.
  ["hub_wake_jtis_by_expires", "hub_wake_jtis", "(expires_at)"],
  // members.ts deleteAccount: an entry a request to be let into a lock, and one a report from an account.
  ["lock_requests_by_user", "lock_requests", "(sub)"],
  ["feedback_by_account", "feedback", "(account) WHERE account IS NOT NULL"],
  // workspaces.ts upsertUser, who an account invited: an entry an invitation.
  ["invitations_by_creator", "invitations", "(created_by, expires_at)"],
  // workspaces.ts joinBySignIn and hub.ts, the workspaces with each turned on: an entry for those alone.
  ["workspaces_sign_in_joins", "workspaces", "(sign_in_joins) WHERE sign_in_joins = 1"],
  ["workspaces_hub_enabled", "workspaces", "(hub_enabled) WHERE hub_enabled = 1"],
  // referrals.ts claim, whether an account enrolled a whole station: an entry a station, none for a rig.
  ["station_members_by_enroller", "station_members", "(enrolled_by) WHERE rig IS NULL"],
  // members.ts deleteAccount: an entry a new device (seen again, it stays).
  ["devices_by_user", "devices", "(sub)"],
  // stations.ts dropPush, a browser's subscription with every account: an entry each, none for an app's token.
  ["push_by_endpoint_alone", "push", "(endpoint) WHERE endpoint IS NOT NULL"],
  // l4es.ts platform cloud station quota counts and Hub platform-station lookups.
  ["managed_stations_platform_by_workspace", "managed_stations", "(workspace) WHERE pool = 'platform'"],
  ["managed_stations_platform_by_station", "managed_stations", "(station) WHERE pool = 'platform' AND station IS NOT NULL"],
  ["workspaces_by_creator_cloud", "workspaces", "(created_by) WHERE cloud_stations IS NULL"],
  // l4es.ts timed platform cloud station expiry sweep and alarm scheduling.
  ["workspaces_cloud_expires", "workspaces", "(cloud_stations_expires_at) WHERE cloud_stations_expires_at IS NOT NULL"],
];

/** What calls are given between two, in seconds: from the end of one, however long it took, to the start of the next. */
const BETWEEN_S = 60;
/** How long one begun and not there waits to be begun again, in seconds. */
const AGAIN_S = 86_400;

/** When each was begun, and once it is done when that was, by its name, the last one last (of one second too: a row noted
 * again is a new one): rows of `migrations`, as what an object holds in memory ends with it. And by CALLS_FIRST, when
 * calls were given their time before the next. */
const noted = (db: DirectoryDb) => new Map(db.rows("SELECT name, at FROM migrations WHERE name LIKE 'index:%' ORDER BY at, rowid").map((r) => [(r.name as string).slice("index:".length), r.at as number]));
const note = (db: DirectoryDb, name: string) => db.run("INSERT OR REPLACE INTO migrations (name, at) VALUES (?, ?)", `index:${name}`, nowSeconds());
const CALLS_FIRST = "";

const make = (db: DirectoryDb, [name, table, of]: LateIndex) => db.run(`CREATE INDEX IF NOT EXISTS ${name} ON ${table} ${of}`);

/**
 * The LATE_INDEXES left to make as the Directory starts, in order. One on a table without rows is made here (there is
 * nothing to walk): a new Directory has them all from the start. One begun within AGAIN_S and still not there is left
 * out: making it ended the object, and would again as often as it started. (What ended it may just then have been a
 * deploy, or storage that failed with the begin already in it: nothing here can tell, and all it costs is that this one
 * comes a day later.)
 */
export function indexesLeft(db: DirectoryDb): LateIndex[] {
  const there = new Set(db.rows("SELECT name FROM sqlite_master WHERE type = 'index'").map((r) => r.name as string));
  const missing = LATE_INDEXES.filter(([name]) => !there.has(name));
  if (missing.length === 0) return [];
  const now = nowSeconds();
  const at = noted(db);
  const left: LateIndex[] = [];
  for (const index of missing) {
    const [name, table] = index;
    if (!db.one(`SELECT 1 AS x FROM ${table} LIMIT 1`)) make(db, index);
    else if ((at.get(name) ?? 0) <= now - AGAIN_S) left.push(index);
    else console.warn(`directory: index ${name} begun and not there, tried again a day after`);
  }
  // Calls come first where the making begins, or begins again: the last one ended the object, or was a while ago (code
  // from before them ran since). Not at every start: an object nobody calls is ended between two alarms and started by
  // the next, so that one waiting anew each time would never make any.
  const [last, since] = [...at].at(-1) ?? [CALLS_FIRST, 0];
  if (left.length > 0 && (since <= now - 10 * BETWEEN_S || (last !== CALLS_FIRST && !there.has(last)))) note(db, CALLS_FIRST);
  return left;
}

/**
 * Makes the indexes left as the Directory started, one an alarm and BETWEEN_S apart, and sets no alarm once none is. How
 * far it got is stored (what is there, and `noted`): an object ended goes on from it as it starts again.
 */
export class DirectoryIndexes {
  #db: DirectoryDb;
  #host: DirectoryHost;
  #left: LateIndex[];
  /** How many alarms failed, one after the other. */
  #failures = 0;

  constructor(db: DirectoryDb, host: DirectoryHost, left: LateIndex[]) {
    this.#db = db;
    this.#host = host;
    this.#left = left;
  }

  /** When the next may be begun, in ms: at once where no row says when the last was (another cloud's took their place:
   * admin.ts moveImport). */
  #due(): number {
    return (([...noted(this.#db).values()].at(-1) ?? 0) + BETWEEN_S) * 1000;
  }

  /** The alarm set for the next one, if there is one: for now, where its time has passed. */
  async arm(): Promise<void> {
    if (this.#left.length > 0) await this.#host.scheduleAlarm(Math.max(this.#due(), clock.now()));
  }

  /** The alarm went off, for this or for something else, and did what it does for others: the next made if it is time,
   * and the alarm set again. */
  async alarm(): Promise<void> {
    const [index] = this.#left;
    if (index !== undefined && clock.now() >= this.#due()) await this.#next(index);
    await this.arm();
    this.#failures = 0;
  }

  /**
   * The alarm failed, at what it does for others (then no index is made before that goes well) or at this. It goes off
   * again soon: one set here takes the place of the platform's own retries, so it keeps their pace, 2 s and then twice as
   * long each time, but for no more than a minute and without end. Never throws: what failed is what to tell.
   */
  async failed(): Promise<void> {
    if (this.#left.length === 0) return;
    const wait = Math.min(2 ** ++this.#failures, BETWEEN_S);
    await this.#host.scheduleAlarm(clock.now() + wait * 1000).catch((error) => console.error("directory: alarm for the next index not set", error));
  }

  /** The next one made, or put off. */
  async #next(index: LateIndex): Promise<void> {
    const [name] = index;
    const { storage } = this.#db.ctx;
    try {
      // Stored before it is made: one that takes more than an object may have (CPU, memory, storage) ends the object,
      // which nothing here could catch, and the next start is to know of it (indexesLeft).
      note(this.#db, name);
      await storage.sync();
    } catch (error) {
      console.error(`directory: index ${name} not begun`, error);
      return this.#putOff(name);
    }
    // Not while the Hub has yet to answer: its answer would be read only once the index is made, past the deadline of
    // what it was told or asked, and the revocations still to be told it would wait as long. (Nothing is awaited from
    // here until it is made: the Hub is told nothing more.)
    if (this.#host.hubBusy()) return this.#putOff(name);
    this.#left.shift();
    const from = clock.now();
    try {
      make(this.#db, index);
      // (every answer waits until it is stored: that too is how long it held calls up)
      await storage.sync();
      console.log(JSON.stringify({ kind: "directory_index", name, ms: clock.now() - from, left: this.#left.length }));
    } catch (error) {
      console.error(`directory: index ${name} not made`, error);
    }
    note(this.#db, name);
  }

  /** Not begun after all: it stays the next, once calls had their time. No longer noted, as a start in between would take
   * it for one that ended the object. */
  #putOff(name: string): void {
    this.#db.run("DELETE FROM migrations WHERE name = ?", `index:${name}`);
    note(this.#db, CALLS_FIRST);
  }
}
