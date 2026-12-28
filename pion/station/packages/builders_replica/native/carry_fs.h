#ifndef PION_STATION_CARRY_FS_H
#define PION_STATION_CARRY_FS_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Cross-platform C11 filesystem shim matching `station/mb/src/replica/carry.c`.
int32_t sfc_open(const char *path, int32_t append);
int32_t sfc_mkdir_excl(const char *path);
int32_t sfc_open_excl(const char *path, int32_t mode);
int32_t sfc_write(int32_t fd, const uint8_t *data, int64_t byte_len);
int32_t sfc_fsync(int32_t fd);
int32_t sfc_close(int32_t fd);
int32_t sfc_utimes(const char *path, double secs);
int32_t sfc_nlink(const char *path);
int32_t sfc_link(const char *from, const char *to);
int32_t sfc_denied(const char *path, int32_t dir);
int32_t sfc_missing(const char *path, int32_t follow);
int32_t sfc_dir_missing(const char *path);
int32_t sfc_dir_readable(const char *path);
int32_t sfc_is_file(const char *path);
int32_t sfc_file_stamp(const char *path, uint8_t *out_buf, int32_t cap);
int32_t sfc_file_fnv64(const char *path, uint64_t *out_hash);
int32_t sfc_publish_excl(const char *from, const char *to);
// On success, write dev, ino, mode, mtime and ctime (seconds and nanoseconds), then current seconds.
// Return 0 without modifying out for links, non-directories, errors and Windows.
int32_t sfc_dir_stamp(const char *path, int64_t *out);

// `lstat` as the shell's `fs.lstat` says it: 1 file, 2 dir, 3 link, 4 other; `out` takes the size, the whole `st_mode`
// and the mtime in ms (`sec * 1e3 + nsec / 1e6`). When it does not stat: 0 when nothing is there (`ENOENT`, `ENOTDIR`),
// -1 when that cannot be told (`EACCES` on a directory above it, an I/O error). -2 where the shell must answer (Windows).
int32_t sfc_lstat(const char *path, double *out);
// Same result with mtime rounded down to whole milliseconds before conversion to double.
int32_t sfc_lstat_floor(const char *path, double *out);
// A directory's entries as the shell's `fs.readdir` with `types` says them, unsorted: a buffer (free with `sfc_free`)
// of `*out_len` bytes holding, for each, its kind ('f' file, 'd' dir, 'l' link, 'o' other), name and a NUL. NULL with
// `*out_len` -1 when it cannot be read (the shell says null), -2 where the shell must answer (Windows, a name not UTF-8).
uint8_t *sfc_listing(const char *path, int64_t *out_len);
// `sfc_listing` with each regular file's `sfc_lstat_floor` where one call can say it (Linux readdir + fstatat by name, macOS
// getattrlistbulk): for each entry its kind ('f', 'd', 'l', 'o'), 1 when a regular file's size, whole mode and mtime
// in ms follow as three native doubles (24 bytes) else 0 (its lstat tells why), its name's byte length (u32
// little-endian) and name. NULL with `*out_len` -1 when it cannot be read, -2 where the caller lists another way
// (Windows, a name not UTF-8, a listing past INT32_MAX bytes).
uint8_t *sfc_listing_stat(const char *path, int64_t *out_len);
// `path` opened to read as the regular file it is, a link at its last component never followed (O_NOFOLLOW, then
// fstat): its fd (close with `sfc_close`), `out` taking its size, whole mode and mtime in ms as `sfc_lstat_floor` says them.
// -1 when it is no regular file there (a link, a directory, a FIFO, nothing, unreadable), -2 where the caller reads
// another way (Windows).
int32_t sfc_open_read_reg(const char *path, double *out);
// Up to `len` bytes of `fd` from `offset` into `buf`: how many (fewer only at its end), -1 on an error.
int64_t sfc_pread(int32_t fd, uint8_t *buf, int64_t len, int64_t offset);
// Byte offset of the first allocated data byte at or after `offset` within `fd` (`SEEK_DATA`), or its current size
// when `[offset, EOF)` is all hole (`ENXIO`, `offset < st_size`). Returns -2 where the caller must fall back to
// `sfc_pread` (Windows, no `SEEK_DATA`, APFS `UF_COMPRESSED`, unsupported file system/fd, `offset >= st_size`, error).
int64_t sfc_next_data(int32_t fd, int64_t offset);
// `data` written whole to a new file of `mode & 0777` (as given, as `fs.put` makes it) beside `path` (O_EXCL, no link
// followed, a name no other writer takes: pid, a counter and the time), plain `fsync`ed (never F_FULLFSYNC:
// `sfc_sync_dir` is the one barrier for a batch), closed and renamed onto `path`: 0. -1 on any failure, the new file removed; -2 where the
// caller writes another way (Windows).
int32_t sfc_write_atomic_fsync(const char *path, const uint8_t *data, int64_t byte_len, int32_t mode);
// The directory `dir` synced, its entries (the renames `sfc_write_atomic_fsync` made) with it: F_FULLFSYNC on macOS
// (fsync only where the file system has none), which flushes the drive's cache for every file synced before too; fsync
// elsewhere. 0; 0 too where the file system has no directory sync or is read-only (as the shell's `fs.rename`
// `syncDir`); -1 where it cannot be opened or a sync fails (EIO, ENOSPC); -2 where the caller syncs another way
// (Windows).
int32_t sfc_sync_dir(const char *dir);
void sfc_free(void *p);

#ifdef __cplusplus
}
#endif

#endif // PION_STATION_CARRY_FS_H
