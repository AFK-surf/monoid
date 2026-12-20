# Working on `server/` (for agents)

Gleam + OTP 29 / `beamc` enterprise Org control-plane core with PostgreSQL 17 (SCRAM-SHA-256) and Erlang Port interop to real compiled `pion/rules` (via `station_rules_bridge`) and `pion/sched/packages/sched_core`.

## Rules

- Disable PostgreSQL RLS on every table (`relrowsecurity = false`). Enforce tenant isolation with opaque `Actor` / `OrgScope` / `WorkspaceScope` (constructible only inside `src/monoid_server/auth.gleam`), the typed repository boundary `src/monoid_server/org_repo.gleam`, and composite `(org_id, ...)` primary and foreign keys.
- Require SCRAM-SHA-256 authentication on PostgreSQL 17 (`--auth-host=scram-sha-256`, no `trust`, refusing cleartext and unauthenticated `AuthenticationOk`), verifying the server `v=` signature with constant-time equality. Standalone `beamc` links `native/crypto_nif/` (static OpenSSL `libcrypto.a`) so `application_controller` / OTP `crypto` does not need to boot.
- Note on station enrollment (`POST /v1/orgs/:org/stations/enrollments`): Phase 1 placeholder aligning TS Directory's token-only response and `org.station.enrollment` audit contract; it does not yet write `org_provision_keys`, and redemption lands in Phase 2.
- Restrict `MONOID_INSECURE_TEST_AUTH=1` strictly to loopback binds (`127.0.0.1`, `::1`, `localhost`) with a stderr warning; reject non-loopback binds immediately.
- Serialize every org mutation by locking the org row (`SELECT ... FROM orgs WHERE id = $1 FOR UPDATE`) before permission checks, quota checks, CAS checks, and last-owner checks. Commit business writes and `org_audit` rows in the same database transaction.
- Map missing resources and cross-tenant unauthorized access to `404`. Return honest errors: unaccepted overload/unavailable is `503` with `Retry-After`, sent-but-unknown commit/port crash/truncated frame/timeout is `504` `outcome_unknown`, and internal invariants are `500` with sanitized `internal_error` JSON (details logged only to stderr).
- Keep BEAM actors (Port owner, PG pool registry) free of database or object-storage I/O.
- Define routes, auth metadata, and OpenAPI entries solely in `src/monoid_server/ops.gleam`. Keep `{actual routes, ops, OpenAPI}` equal with zero duplicates, enforced uniformly from `AuthMode` inside `monoid_server_app:dispatch/8`.
- Run `pion/rules` and `pion/sched` through the Erlang Port (`{packet, 4}`, `spawn_executable`, `exit_status`) in production. Keep `native/pion_nif/` isolated as a PoC built cleanly via `bash server/native/pion_nif/build.sh` outside Org request handling.
- Keep CI jobs under 3 minutes with zero timing assertions, zero blind `sleep`/`setTimeout` loops (use ready-OR-target-PID-dead loops for process startup), zero skipped cases, and zero arbitrary business hard caps.
- Use fictional emails such as `lin@example.com` / `alice@example.com` in code, tests, fixtures, and comments.

## Verify

- `bash server/check.sh quick`
- `bash server/check.sh full`
