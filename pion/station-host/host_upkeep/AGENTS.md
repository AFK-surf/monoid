# host_upkeep

## Linux file search sidecar

- Files kept open for append since before the sidecar started without emitting `IN_CREATE` or `IN_CLOSE_WRITE` are refreshed on their next close or full reconciliation. Directories that receive create or close-write events are tracked in the bounded 30 s `recent_dirs` sweep (up to 64 directories, dropped after 20 quiet ticks).
- Remote and FUSE filesystems (detected fail-open via `statfs`) are excluded from the sidecar index and watches; queries touching any remote root fall back to `walk_files`.
