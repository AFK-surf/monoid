# monoid.link Worker Deployment

Standalone manual deployment kit for the `monoid-link-server` Cloudflare Worker on `link.monoid.build`, isolated from the Monoid Cloud templates in `cloud/wrangler*.jsonc`.

## Security Model

1. **Two-job isolation (`.github/workflows/deploy-link.yml`)**:
   - `build` runs outside `environment: production` (no access to `MONOID_CLOUDFLARE_API_TOKEN`), checks out `AFK-surf/monoid-link` with a read-only deploy key (`MONOID_LINK_DEPLOY_KEY`), enforces that `commit_sha` is already an ancestor of `origin/main`, runs `pnpm install --frozen-lockfile && pnpm run check && pnpm run build:bundle` in `workers/server/`, verifies the bundle allowlist, encrypts the tarred bundle with `MONOID_LINK_BUNDLE_KEY` (`bundle_crypto.py`), and uploads only the ciphertext file.
   - `deploy` runs inside `environment: production` with `concurrency: monoid-link-production`, installs the pinned `wrangler` from `cloud/`, downloads and decrypts the ciphertext into a fresh `$RUNNER_TEMP` directory, re-verifies the allowlist, and runs `cloud/monoid-link/deploy.py` (including for `dry_run`). It never executes any script from `monoid-link`.
2. **Repository-owned config + strict allowlist (`deploy.py`)**:
   - Validates `manifest.json`, rejects symlinks/path traversal/extra files (including `wrangler.*` and `package.json`), verifies SHA-256 and byte counts, and stages verified files into a fresh temporary directory.
   - Asserts exact equality (keys, values, and JSON types) for the Worker name, route (`link.monoid.build`, `custom_domain: true`), 5 DO bindings, `monoid-link-v1` SQLite migration, `CLI_ASSETS` binding, 2 `ratelimits` bindings, and 8 `vars` (no `build` key).
3. **Dynamic collision scan**:
   - Scans `cloud/wrangler*.jsonc` and `cloud/deploy.py` (plus a static floor) and rejects any overlap with existing Monoid Cloud Worker names or hostnames.
4. **Pre/post checks**:
   - Confirms `https://app.monoid.build/healthz` (200) and `https://app.monoid.build/.well-known/stillfail-grant-keys` (200, identical SHA-256 before and after deploy).
   - Confirms `https://link.monoid.build/healthz` (200 `{"ok":true}`), `POST https://link.monoid.build/api/v1/auth/register` (403 `password_auth_disabled`), and `GET https://link.monoid.build/` (404 JSON).

## Required GitHub Secrets

- **`MONOID_LINK_DEPLOY_KEY`** (repository-level secret on `AFK-surf/monoid`, **not** inside `environment: production`): read-only SSH deploy key for `AFK-surf/monoid-link`.
- **`MONOID_LINK_BUNDLE_KEY`** (repository-level secret on `AFK-surf/monoid`, **not** inside `environment: production`): symmetric passphrase used by `cloud/monoid-link/bundle_crypto.py` only in the encrypt and decrypt steps so Actions artifacts never carry plaintext code.
- **`MONOID_CLOUDFLARE_API_TOKEN`** (existing `production` environment secret on `AFK-surf/monoid`): kept in place, never copied elsewhere.

## Bundle Contract (`workers/server/dist-bundle/`)

Allowed files only:
- `manifest.json` (JSON object with `files`: either an array of `{"path", "sha256", "bytes"|"size"}` or a map of `path -> {"sha256", "bytes"|"size"}`)
- `dist/index.js` (pre-bundled ESM Worker exporting `UserDO`, `ChannelDO`, `DirectoryDO`, `WsConnDO`, `RelayRoomDO`, and default fetch handler)
- Optional `cli-assets/cli/<64-char-lowercase-hex>/<safe-filename>`

## Deploy

Dry run (no Cloudflare credentials used):

```bash
gh workflow run deploy-link.yml --ref main -f commit_sha=<40-char-sha> -f dry_run=true
```

Production deploy:

```bash
gh workflow run deploy-link.yml --ref main -f commit_sha=<40-char-sha>
```

Local dry-run verification:

```bash
python3 cloud/monoid-link/deploy.py --bundle-dir <path-to-dist-bundle> --dry-run
```

## Rollback & Durable Object Migration Rules

1. **Standard code rollback (no new DO migration tag or incompatible schema change)**:
   - Re-dispatch `deploy-link.yml` on `main` with the previous verified `main` `commit_sha`:
     ```bash
     gh workflow run deploy-link.yml --ref main -f commit_sha=<previous-40-char-sha>
     ```
   - Never export or copy `MONOID_CLOUDFLARE_API_TOKEN` out of GitHub Actions for local CLI commands.
2. **Incompatible SQLite schema change or new DO `migrations` tag**:
   - **Do NOT roll back to older code.** Older code does not know the new migration tag or schema columns; Wrangler will refuse deployment or risk corrupting state.
   - Roll forward with a forward-compatible fix commit on `main`.
   - If data corruption occurred, follow the Durable Objects Point-in-Time Recovery (PITR) bookmark restore procedure with lock/audit review before reopening traffic.
3. **Migration immutability**:
   - All 5 DO classes (`UserDO`, `ChannelDO`, `DirectoryDO`, `WsConnDO`, `RelayRoomDO`) are created with `new_sqlite_classes` in `monoid-link-v1` because Cloudflare does not allow changing storage backends after creation.
   - **Never modify an existing migration tag.** Only append new migration tags.
