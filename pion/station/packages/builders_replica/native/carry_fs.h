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

#ifdef __cplusplus
}
#endif

#endif // PION_STATION_CARRY_FS_H
