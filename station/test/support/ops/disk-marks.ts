// The marks of free space a station goes by when its disk is low: where it begins to hold back, and where it goes on.
/// The low mark's most: under it (or a tenth of the disk, where that is less) what can go goes.
export const DISK_LOW_BYTES = 20 * 1024 ** 3;

/// The low mark of a disk of `total` bytes: a disk of less than 200 GiB is low under a tenth of it, not under 20 GiB,
/// which on a small disk would be low (archived workspaces emptied early) all the time.
export const diskLow = (total: number): number => Math.min(DISK_LOW_BYTES, total / 10);

/// The free space a station held back goes on at.
export const diskLowResume = (total: number): number => diskLow(total) + Math.min(5 * 2 ** 30, diskLow(total) / 2);
