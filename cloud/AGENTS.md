# Public cloud (minimal open-source user system & relay)

- **Boundary**: This repository (`AFK-surf/monoid/cloud/`) retains only the minimal open-source, self-hosted user system
  and basic relay. All commercial, hosted, enterprise, admin, and production-telemetry services live exclusively in the
  private repository `AFK-surf/monoid-enterprise`.
  - **Kept in `cloud/`**:
    - Accounts & auth: email OTP, Google, Apple, AFK OIDC, sessions/tokens/logout/delete (`auth.ts`, `login.ts`,
      `google.ts`, `apple.ts`, `afk.ts`, `password.ts`, `grants.ts`, `mail.ts`, `account.ts`, `pictures.ts`,
      `page.ts`, `hsts.ts`, `privacy.ts`).
    - Workspaces, members & invitations: `src/directory/{workspaces,members,types,db,schema,indexes,sockets,outbox,caps}.ts`
      (caps trimmed to open-source self-hosted bounds: `free`/`standard`/`beta`/`admin` with `{workspaces,members,stations,rigs}`).
    - Station enrollment, online presence, member credentials & account move: `src/directory/stations.ts`, `src/station.ts`,
      `src/station-caps.ts`, `src/station-due.ts`, `src/pairing.ts`, `src/rig-revoke.ts`, `src/move.ts`, `src/membership.ts`, `src/guests.ts`, `src/ws-send.ts`.
    - Workspace & personal locks: `src/directory/locks.ts`, `src/lock.ts`, `src/personal-lock.ts`, `src/classic.ts`.
    - Push notifications (basic Web Push / APNs / FCM / Live Activities, minus `push-sampling.ts` & tracing):
      `src/push.ts`, `src/apns.ts`, `src/fcm.ts`, `src/webpush.ts`, `src/pushCode.ts`, `src/pushProduct.ts`, `src/liveActivity.ts`, `src/noticeText.ts`.
    - Basic relay, installers, releases & self-host runtime: `cloud/relay/` (`limits.ts`, `relay-metrics.ts`, `relay.ts`,
      `relay-worker.ts`), `src/relay-registry.ts`, `src/mesh-relay-registry.ts`, `src/mesh-relay-events.ts`, `src/directory/relays.ts`,
      `src/relays.ts`, `src/install.ts`, `src/install-windows.ts`, `src/install-tui.ts`, `src/releases.ts`, `src/release-names.ts`, `src/web.ts`,
      `src/web-assets.ts`, `src/api.ts`, `src/directory.ts`, `src/index.ts`, `src/env.ts`, `src/types.ts`, `src/i18n.ts`, `src/icons.ts`, `src/illus.ts`,
      `src/limits.ts`, `src/etag.ts`, `src/compat.ts`, `src/here.ts`, `src/status.ts`, `src/experimental.ts`, `src/changelog.ts`, `src/models.ts`,
      `src/probes.ts`, `src/preview.ts`, `src/previewSocket.ts`, `src/tui-feed-verify.ts`, `cloud/selfhost/`, `cloud/deploy.py`.
  - **Moved exclusively to `AFK-surf/monoid-enterprise`** (removed from this repo):
    - Billing & growth (stripe.ts, directory/billing.ts, directory/referrals.ts).
    - Managed/cloud stations & L4ES (l4es.ts, directory/l4es.ts, sealed.ts — Apple refresh JWE helper inlined into `src/apple.ts`).
    - Encrypted replica broker (replica.ts, directory/replica.ts).
    - Monoid Hub scheduling & load (directory/hub.ts, hub-identity.ts, hub-load*.ts).
    - Monoid Garden integration (garden.ts, directory/garden.ts).
    - Enterprise orgs & org SSO (enterprise.ts, org-oidc.ts).
    - Admin console & feedback (admin*.ts, directory/admin*.ts, web/src/admin/, feedback.ts, directory/feedback.ts).
    - Production telemetry, client metrics, relay load & tracing (client-metrics*.ts, relay-load*.ts, tracing.ts, push-sampling.ts).
- **Direct import contract with `AFK-surf/monoid-enterprise`**:
  - `monoid-enterprise` imports `cloud/src/install.ts`, `cloud/src/install-windows.ts`, `cloud/src/install-tui.ts`,
    `cloud/src/i18n.ts`, `cloud/src/release-names.ts`, `cloud/relay/limits.ts`, `cloud/relay/relay-metrics.ts`,
    `cloud/relay/relay.ts`, and `cloud/relay/relay-worker.ts` directly.
  - It also imports these unchanged: `cloud/src/{classic,env,etag,experimental,here,html.d,lock,page,personal-lock,preview,previewSocket,privacy,probes,pushCode,pushProduct,relay-registry,relays,station-caps,station-due,types,wasm.d,webpush,ws-send}.ts`,
    and it can drop its copies of `cloud/src/{afk,apns,auth,compat,fcm,google,guests,hsts,icons,liveActivity,mail,mesh-relay-events,mesh-relay-registry,models,noticeText,pairing,pictures,releases,rig-revoke,tui-feed-verify,web,web-assets}.ts`
    and `cloud/src/directory/{indexes,locks,outbox,relays}.ts` to import them too.
  - Keep `L4ES_IMAGE_MANIFEST` exported from `cloud/src/install.ts` and `relayTokenOf` exported from
    `cloud/relay/relay-worker.ts`. Update `monoid-enterprise` callers before renaming either symbol or changing their paths.
  - Its `Env` replaces `DIRECTORY` with a Directory of its own, and its Directory db and host are its own types. Functions
    it calls take `EnvBase` (`src/env.ts`), a `Pick<Env, …>`, or a narrowed db/host type (`DirectorySql`, `LocksDb`/`LocksHost`,
    `RelaysDb`/`RelaysHost`, `IndexesHost`), never `Env`, `DirectoryDb` or `DirectoryHost` as a whole. Downstream
    behaviour plugs in through optional host members (`beforeLockChange`, `excludedCapStations`, `relaysChanged`, `holdIndexes`),
    `indexesLeft`'s index list, `addWebRedirectPath` and `Pairing`'s protected `log`. Keep those names and signatures
    generic and stable, and never name downstream products in them.
- **Production deploys**:
  - Hosted `app.monoid.build` / `app.still.fail` API and Admin deploy exclusively via `.github/deploy-enterprise.sh`
    (which bridges into `AFK-surf/monoid-enterprise` with `L4ES_PLATFORM_JSON`, `REPLICA_R2_JSON`, `AFK_OIDC_PRIMARY`, etc.).
  - `.github/deploy.sh` refuses CI deploys of `api` and `admin` and deploys only public static sites, relay, and release tools.
  - `cloud/deploy.py` deploys only open-source/local parts (no `admin`, `stripe`, `l4es`, `replica`, `telemetry`, or `feedback`); `cloud/selfhost/` runs the minimal open-source user system on workerd from the wrangler files.
- **Relay safety**:
  - Deploy the relay separately (deploys drop active connections). Preserve `Relay` and `RelayBudget` class names,
    namespaces, migrations, routes, and bindings, and keep token validation compatible with `src/grants.ts`.
  - Before manually deploying the relay, run `upstream-drift.yml` in `AFK-surf/monoid-enterprise`.
- **Architecture notes**:
  - `src/directory.ts` (one SQLite Durable Object, `primary`) holds core membership transactions. Per-account `/v1/events`
    sockets live on `src/account.ts`; per-station presence sockets live on `src/station.ts`.
  - Personal locks (`src/personal-lock.ts`, `/v1/me/personal-lock`) and workspace locks (`src/lock.ts`,
    `/v1/workspaces/:id/lock`) are verified by `pion/rules` Wasm (`shared/lock.ts`) using linear CAS.
  - Keep Wasm instantiation and RNG calls out of module evaluation.
  - `src/pairing.ts` logs stage only; never log pairing code suffixes.
  - `src/directory.ts` uses an explicit ordered `MOVE_COLUMNS` allowlist (and `MOVE_TABLES`) for `moveExport`/`moveImport`; historical columns (`users.first_station_at`, `users.email_lower`, `workspaces.lock_strict`, `workspaces.latest_seen`) are dropped on import, empty retired/skipped tables (including digit names) are skipped with `counts[table] = 0` without clearing target data, while non-empty retired/skipped tables, non-null unknown columns, empty row projections, or target tables holding non-null legacy columns outside `MOVE_COLUMNS`/`MOVE_DROPPED_COLUMNS` fail closed before any writes. `moveImport` clears all target tables before inserting any rows so `ON DELETE` triggers cannot wipe freshly inserted child rows, then verifies `COUNT(*)` per table inside the transaction.
  - `src/index.ts` exports zero-binding, zero-logic compatibility shells `TelemetryLimiter` and `RelayLoad` solely to prevent Cloudflare error `10064` during in-place upgrades from older public Workers (unbound in `wrangler.jsonc`, no `deleted_classes`).
  - Configure `AFK_OIDC_*` only for the trusted first-party AFK issuer; bind by issuer and subject in `federated_identities`.
- **Checks** (from `cloud/`):
  - `pnpm install --frozen-lockfile && pnpm run types && pnpm exec tsgo --noEmit -p tsconfig.json && pnpm test`
  - Run one test file with `pnpm exec tsx --test test/<file>.test.ts`.
  - Keep `scripts/check.sh`, `scripts/plan.sh`, and `.github/workflows/contributions-cloud.yml` aligned with kept test inputs.
