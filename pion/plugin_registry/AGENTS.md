# Working in `pion/plugin_registry` (for agents)

Standalone pure-Pion workspace for a workspace's installed plugins: the registry model and its canonical text, the
owner approval (safe mode's Ed25519 signature) and the check before a module loads, and the four mesh requests
stations keep their registries level with. Clients and stations both link it; it does no I/O.

## Boundaries

- Reuse `pion/station/TOOLCHAIN` and `pion/station/scripts/ensure-pionc.sh`; never pin a second toolchain.
- Depend only on `pion/plugin_sdk/packages/plugin_proto`, `pion/base/packages/base_codec` and `pion-packages`'
  `crypto`. Manifest parsing, tiers, permissions, module audit and JSON limits are `plugin_proto`'s: call them,
  never copy a rule here. No platform, file, clock or network code: hosts bring their own (`host_plugins`).
- Nothing about plugins goes to `cloud/`: registries and modules travel between stations over the mesh only.

## Rules

- A registry has one text. `parse_registry` takes only `canonical_json`'s output, so a hash is of the bytes on disk
  and on the wire; never add a field without a schema bump, and never accept a second spelling.
- Copies settle by `(epoch, sha256)` alone; a lower epoch is a rollback and refused. Never decide by a clock.
- The signed payload is `install_payload`'s NUL-separated fields under `INSTALL_TAG` (as `host_mesh`'s
  `lock_crypto.pion` tags lock entries). Every field in it must stay NUL-free by construction; a new field in the
  approval is a new tag version.
- Safe mode (`SafeModePolicy::Locked`) takes the keys of the owners' devices the workspace lock holds now, from the
  host. An offered copy is checked with `verify_entry` before any module is asked for, a pulled module whole with
  `verify_blob_for` before it is kept, and the copy committed only by `commit_offer`; a host loads a module only
  after `verify_install` on the bytes it read.
- Every hash on the wire is checked as 64 lowercase hex before it names anything.

## Tests

- `debug_assert` is stripped by `pionc test --release`: tests assert with `ck`, which panics.
- `scripts/ci.sh` (what `.github/workflows/pion-plugin-registry.yml` runs) also runs `registry_e2e` on the real
  `sched_vn_affinity` example built by the pinned toolchain; its committed manifest must keep matching the build.
