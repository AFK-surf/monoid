# Monoid Station on L4ES

A serverless station is a station Monoid runs for a workspace in the L4ES workspace its owner or admin connected
(Workspace Settings › L4ES Compute, cloud `src/l4es.ts`). **New serverless station** adds this directory's system image
to that L4ES workspace as its custom image `monoid-station` (L4ES DESIGN §27; replaced when a newer one is published),
then creates a sandbox of it with a persistent volume of its own mounted at `/var/lib/stillfail` and the station's
one-time enrollment as its first boot's secret `STILLFAIL_ENROLL_TOKEN`; deleting it deletes the sandbox and the
volume. Nobody builds an image, makes a volume or pastes a token.

This directory is the image's one source: Monoid builds and publishes it, L4ES only runs it.

- `monoid-station.service` and `monoid-station-start`: start after L4ES's `sbx-persist` mounts the volume, install the
  station from the cloud named by `STILLFAIL_ORIGIN` (the cloud passes its own origin in the sandbox's env, which the
  unit reads from `/etc/sbx/env`) on first boot, enroll from the secret file, and reuse the persisted identity on every
  later boot. The guest lives only while the station runs or is about to start again: when the unit ends for good (exit
  42, the station went to sleep, which Hub wakes through the cloud; 2, no station to start: uninstalled, or no identity
  on the volume and no enrollment secret; or five starts in ten minutes that did not stay up) the guest powers off. A
  first boot that never enrolled cannot be woken after that: delete the station and make it again. A stop of the unit
  by systemd is the guest powering off: L4ES stops the sandbox, or drains or reinstalls its node. L4ES's `sbx-node`
  destroys a guest that has not powered off in 30 s. The unit gives the station 7 s to stop (`TimeoutStopSec=7`),
  which leaves the cleanup its 5 s and the unmount its 18 s. After 7 s systemd kills the launcher and no other; the
  cleanup ends the station's own process. A station that needs longer may not write what its next start takes up, and
  that start then goes on as after a crash. The limit does not apply to a station that ends by itself: sleep, or the
  installer's restart on a new release.
- `monoid-station-cleanup.service` and `monoid-station-cleanup`: end what the station left running, before the guest
  unmounts the volume. The station's unit stops only the station (`KillMode=process`), so a restart on a new release
  keeps the jobs and agents' runners it started. They are still there when the guest powers off, and one with a file
  open or its working directory on the volume keeps the volume busy. L4ES then kills JuiceFS before its last
  checkpoint and its lease release: the writes since the last checkpoint can be lost, and the next wake waits until
  the old lease runs out (75 s from wake to running in a 2026-12 test, against 4 s). systemd stops the cleanup unit
  only as the guest powers off, after the station and before the unmount, whatever ended the station. Its script sends
  SIGTERM, then SIGKILL after 2 s to what is left, and ends within about 3 s. A restart of the station does not stop
  the cleanup unit. The script ends only the processes in the station unit's cgroup. A process started outside it (a
  login over SSH, a `systemd-run --scope`) that stays on the volume still keeps the volume busy.
- `mk-image.sh` (its shared steps in `scripts/l4es-image.sh`, which still.fail's relay and TCP entry images in `cloud/l4es/` use too): L4ES's standard x86_64 image, pinned by its published sha256 (systemd, OpenSSH, sudo, curl, fuse3 and
  the pinned juicefs volumes need), with the overlay above, repacked as EROFS with a dm-verity tree and compressed.
  Raise the pin in `scripts/l4es-image.sh` to take a newer base. `.github/workflows/monoid-station-image.yml` runs it on main when this
  directory changes and puts the result in the releases bucket (`scripts/l4es-image-put.ts`): the image under its
  content address, then `l4es/monoid-station.json`, which the cloud reads as a station is made.

A **macOS** serverless station (the `system: "macos"` of a create) runs L4ES's own `macos-27-gui` image instead: a
workspace cannot add a macOS image of its own, as its golden disk is L4ES's operator's. Nothing of this directory is in
it. The cloud gives the sandbox a boot command (`SBX_XNU_BOOT_COMMAND`, cloud `src/l4es.ts` `macosBootCommand`), which
macOS runs at each boot as `monoid-station-start` runs on Linux, and as `station/docker/entrypoint.sh` restarts a station
after an update. Exit 42 ends the command with 0, which powers the sandbox off (`SBX_XNU_BOOT_POWEROFF=1`). The
installer gets the enrollment in a 0600 file (`STILLFAIL_ENROLL_TOKEN_FILE`), not as an argument. An install that
fails is tried again after 10 s, five tries in all. Then the sandbox powers off; each wake tries five times more.
After `stillfail uninstall` the command installs nothing and ends with 0: the
sandbox powers off, and each wake powers it off again, so delete the station to make a new one. The
station's data is on its volume, as a Linux station's: L4ES shares the volume into macOS over NFS at `/workspace`,
and the data is in `/workspace/stillfail`. Its desktop is not started at boot (`SBX_XNU_DESKTOP=on-demand`): the station
starts it as someone opens its screen. On NFS, macOS SQLite does not use WAL and runs in its rollback journal, so
each commit waits on the NFS server (about 46 ms each in a 2026-12 test). The data stays safe. A macOS station needs an
L4ES ARM node release that has the boot command (l4h-sandbox#104) and the fixed JuiceFS (l4h-sandbox#142), and an ARM
node that is ready when it wakes: L4ES answers 409 for a macOS sandbox when no node has its golden disk ready.

What the station itself owns stays in the station's code: it advertises the `SBX_WORKSPACE_ID` and `SBX_SANDBOX_ID`
that L4ES writes to `/etc/sbx/env` as its wake handle over its outbound Hub connection (`STILLFAIL_HUB_WAKE_HANDLE` or
`STILLFAIL_HUB_WAKE_HANDLE_FILE` override it), and the cloud wakes the sandbox its serverless-station record names.
