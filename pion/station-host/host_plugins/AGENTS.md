# host_plugins

A workspace's installed plugins on this station: `<data>/workspaces/<ws>/plugins` and the `plugin.*` requests
between its full stations, on `pion/plugin_registry` (the model, the approval checks and the requests' steps).

- The syncing thread is the one writer of the plugins' directory; the serving thread only reads it and hands a
  winning offer to the `SyncBox`, which keeps one copy a workspace and is bounded in workspaces and bytes. A future
  writer (an install a device approves, a trap the runtime records in `local-state.json`) goes through the syncing
  thread too, never beside it.
- A copy is committed only under the safe-mode policy asked again after its modules came; whatever fails after a
  module was written, the modules the registry on disk does not name are removed (and as the station starts).
- A file read here is never trusted for having been written here: the registry is parsed strictly, a module served
  only while it hashes to its name (`BlobCache`, keyed by what `lstat` says), and handed to be loaded only by
  `load_plugin` (`verify_install` on the bytes it just read). A registry that cannot be read is an error, never taken
  for empty, so it is never written over. Nothing is written larger than it may be read back.
- Safe mode's approving keys come from the lock in force here (`policy_of`), never from a request or the cloud; a
  workspace said to be locked whose lock this station cannot read approves nothing.
- `plugin.*` is answered for the request's workspace's full stations alone: the plane keeps rigs and stations of other
  workspaces out (`is_rig_allowed_rpc_method`, `OUTSIDE_METHODS`), and a request flagged as theirs is refused here.
  Methods answering with bytes stay off the hub (`station_mesh::HUB_STREAM_ONLY_METHODS`). Nothing of it goes to
  `cloud/`.
- A failed exchange is tried again with a backoff and said once until it works; never a timer to look for changes.
