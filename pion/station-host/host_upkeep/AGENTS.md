# host_upkeep

## File search sidecar (Linux & macOS without Spotlight)

- Enabled on Linux (single-fd multi-wd inotify) and on macOS when Spotlight is explicitly disabled (FSEvents root streams over non-blocking `socketpair` + handle-verified traversal with zero TCC prompts). Three-state Spotlight probing enables the sidecar only on `Disabled`, withdraws live reads while keeping the DB on `Unknown`, and withdraws + drains active readers before deleting `files-*` on `Enabled`.
- On macOS, default station data (`data` dir under `$HOME`, dot-prefixed segments, noise dirs, TCC top dirs, and media library bundles) are filtered before queuing in `memory_watch.c` and again in `file_sidecar_darwin_expand_dirty` without climbing to ancestor `$HOME`.
- Files kept open for append since before the sidecar started without emitting `IN_CREATE` or `IN_CLOSE_WRITE` are refreshed on their next close or full reconciliation. Directories that receive create or close-write events are tracked in the bounded 30 s `recent_dirs` sweep (up to 64 directories, dropped after 20 quiet ticks).
- Remote, removable, and FUSE filesystems (detected fail-open via `statfs`) are excluded from the sidecar index and watches; queries touching any remote root fall back to safe traversal (`walk_files` on Linux / `spotlight_fallback` on macOS).
