# still.fail Station on L4ES

A serverless station is a station still.fail runs for a workspace in the L4ES workspace its owner or admin connected
(Workspace Settings › L4ES Compute, cloud `src/l4es.ts`): **New serverless station** creates an L4ES sandbox of the
operator image `stillfail-station`, with a persistent volume of its own mounted at `/var/lib/stillfail` and the
station's one-time enrollment as its first boot's secret `STILLFAIL_ENROLL_TOKEN`; deleting it deletes the sandbox and
the volume. Nobody builds an image, makes a volume or pastes a token.

The image and its Station overlay (the systemd unit and its start script) belong to L4ES and live in
[AFK-surf/l4h-sandbox](https://github.com/AFK-surf/l4h-sandbox) beside its other operator images (`image/sandbox/`).
The overlay starts after L4ES mounts the volume, installs the station from the cloud named by `STILLFAIL_ORIGIN` on
first boot (the cloud passes its own origin in the sandbox's `env`), enrolls from the secret file, and reuses the
persisted identity on every later boot.

What the station itself owns stays here, in the station's code: it advertises the `SBX_WORKSPACE_ID` and
`SBX_SANDBOX_ID` that L4ES writes to `/etc/sbx/env` as its wake handle over its outbound Hub connection
(`STILLFAIL_HUB_WAKE_HANDLE` or `STILLFAIL_HUB_WAKE_HANDLE_FILE` override it, both `<org_id>:<sandbox_id>`), and a sleep
exit (42) stops its service and powers the guest off. Hub's wake reaches the cloud, which wakes the sandbox its
serverless-station record names with the workspace's L4ES token.
