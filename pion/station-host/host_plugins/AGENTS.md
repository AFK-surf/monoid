# host_plugins

A workspace's installed plugins on this station: `<data>/workspaces/<ws>/plugins` and the `plugin.*` requests
between its full stations, on `pion/plugin_registry` (the model, the approval check and the requests' steps).

- The syncing thread is the one writer of the plugins' directory; the serving thread only reads it and hands a
  winning offer over. A future writer (an install a member approves, a trap the runtime records) goes through the
  syncing thread too, never beside it.
- A file read here is never trusted for having been written here: the registry is parsed strictly, a module hashed
  each time it is read, and a module is handed to be loaded only by `load_plugin` (`verify_install` on the bytes it
  just read). A registry that cannot be read is an error, never taken for empty, so it is never written over.
- Safe mode's approving keys come from the lock in force here (`policy_of`), never from a request or the cloud; a lock
  this station cannot read approves nothing.
- `plugin.*` is answered for the request's workspace's full stations alone: the plane keeps rigs and stations of other
  workspaces out (`is_rig_allowed_rpc_method`, `OUTSIDE_METHODS`), and a request flagged as theirs is refused here.
  Nothing of it goes to `cloud/`.
