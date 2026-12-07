# host_plugins

A workspace's installed plugins on this station: `<data>/workspaces/<ws>/plugins` and the `plugin.*` requests
between its full stations, on `pion/plugin_registry` (the model, the approval checks and the requests' steps).

- The syncing thread holding a workspace (claimed from the shared `SyncBox`, never two at once) is the one writer of
  its plugins' directory; the serving thread only reads it and hands a winning offer to the box, which keeps one copy
  a workspace and is bounded in workspaces and bytes. Off the mesh (`PlaneInbox::on_mesh`) nothing is asked and
  nothing waited for but the plane's word that the rosters changed or a `Local`: an error said then would be a false
  alarm, and a deadline then would spin. Every other writer (a member's install or quarantine lifted, a trap a tool
  call or a schedule plugin's load records in `local-state.json`) goes through the box, never beside it; a plugin's
  KV lives outside the plugins' directory.
- A member's install is a whole registry their device made and signed: the station signs nothing, takes it only
  through `commit_from` (`policy_of` deciding) at `expectedEpoch + 1` or as the same body signed again, and answers
  409 for anything else that is not a refusal (an epoch moved on meanwhile, a copy as good here), never a silent 200.
- Schedule plugins are loaded through `load_plugin` for each evaluation on its own thread and their memory let go
  after it; no instance is kept or handed to another thread. Every failure is fail-open; only a module failing as it
  loads while still the one installed and ready is a trap (a trap is kept only while its module is installed): what a
  plugin does as it runs on a member's world is said in the answer alone, or any member could quarantine it.
- A member's ask waits in the box without its body or headers, every `Local` counted in its bytes, and reads have a
  bound of their own so they never crowd a write out.
- A copy is committed only once its modules were read back and checked, the safe-mode policy (a pending lock
  approves nothing) and the stations' places asked again right before the write; whatever fails after a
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
- A plugin's tool is listed and called from one reckoning (`load_plugin`, not quarantined, `tool:<name>` granted), and
  every policy check of a call is given the effective manifest (`plugin_registry::effective_manifest`) alone, never
  the manifest the plugin asked with. A call runs off the sessions actor in an instance of its own, let go of as it
  ends whatever happened, holding its own plugin's module alone, within a whole-call deadline and the station's stop
  (its token's wake given to every socket).
- A plugin's request is made to an address checked after resolving, TLS verified for the name; nothing is exempt for
  loopback or tests (they inject `Net`). Its secret is added by the host and nothing echoing one reaches the plugin.
