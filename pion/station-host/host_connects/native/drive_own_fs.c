// What the drive keeps of its own and where it lets things go (host_connects `drive_grants.pion`,
// `drive_transfer_state.pion`, `drive_trash.pion`): owner-only files put in place whole, owner-only folders, and the
// machine's trash (station/src/drive/trash.ts). Apart from connects_drive_fs.c, whose files it uses as they are.
#ifdef _WIN32
#include <errno.h>
#include <stdint.h>
#include <stdlib.h>
#include <time.h>

int hc_path_write_atomic(const char *path, const char *data, int32_t len);
int hc_mkdir_p(const char *path);

// What the drive keeps of its own (its grant key, its transfers): put in place whole (the directory's own DACL).
int hc_path_write_private(const char *path, const char *data, int32_t len) { return hc_path_write_atomic(path, data, len); }
// Folders, as many as the path lacks (the directory's own DACL: what its parent gives).
int hc_mkdir_private(const char *path) { return hc_mkdir_p(path); }

// The trash (drive/trash.ts) takes nothing on Windows: none of these is asked there.
long long hc_path_dev(const char *path) { (void)path; return -ENOSYS; }
int hc_path_create_excl(const char *path, const char *data, int32_t len) { (void)path; (void)data; (void)len; return -ENOSYS; }
long long hc_uid(void) { return -1; }
int hc_trash_kind(void) { return 0; }
char *hc_trash_date(long long ms) { (void)ms; return NULL; }

int64_t hc_zip_dos_time(int64_t ms) {
  const int64_t MIN_DOS = ((int64_t)0x0021 << 16) | 0x0000;
  const int64_t MAX_DOS = ((int64_t)0xFF9F << 16) | 0xBF7D;
  if (ms < 315360000000LL) return MIN_DOS;
  if (ms >= 4355078400000LL) return MAX_DOS;
  __time64_t t = (__time64_t)(ms / 1000LL);
  struct tm tm;
  if (_localtime64_s(&tm, &t) != 0) return MIN_DOS;
  int year = tm.tm_year + 1900;
  if (year < 1980) return MIN_DOS;
  if (year > 2107) return MAX_DOS;
  int sec = tm.tm_sec;
  if (sec < 0) sec = 0;
  if (sec > 59) sec = 59;
  uint32_t dos_time = ((uint32_t)tm.tm_hour << 11) | ((uint32_t)tm.tm_min << 5) | (uint32_t)(sec / 2);
  uint32_t dos_date = ((uint32_t)(year - 1980) << 9) | ((uint32_t)(tm.tm_mon + 1) << 5) | (uint32_t)tm.tm_mday;
  return ((int64_t)dos_date << 16) | (int64_t)dos_time;
}
#else
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

char *hc_random_hex(int32_t nbytes, int32_t *out_len);

static int write_all(int fd, const char *data, int32_t len) {
  int32_t done = 0;
  while (done < len) {
    ssize_t w = write(fd, data + done, (size_t)(len - done));
    if (w < 0) {
      if (errno == EINTR) continue;
      return -errno;
    }
    done += (int32_t)w;
  }
  return 0;
}

// What the drive keeps of its own (its grant key, its transfers): owner-only (0600), put in place whole.
int hc_path_write_private(const char *path, const char *data, int32_t len) {
  if (!path || len < 0) return -EINVAL;
  char *nonce = hc_random_hex(12, NULL);
  if (!nonce) return -EIO;
  char tmp[PATH_MAX];
  int n = snprintf(tmp, sizeof(tmp), "%s.tmp.%s", path, nonce);
  free(nonce);
  if (n <= 0 || (size_t)n >= sizeof(tmp)) return -ENAMETOOLONG;
  int fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
  if (fd < 0) return -errno;
  int rc = write_all(fd, data, len);
  if (rc == 0) (void)fsync(fd);
  close(fd);
  if (rc == 0 && rename(tmp, path) < 0) rc = -errno;
  if (rc != 0) unlink(tmp);
  return rc;
}

// The device a path is on, or -errno.
long long hc_path_dev(const char *path) {
  struct stat st;
  if (!path) return -EINVAL;
  if (stat(path, &st) != 0) return -errno;
  return (long long)st.st_dev;
}

// A new file made only where none is (`O_EXCL`), owner-only, with `data` in it: 0, or -errno (-EEXIST: one is there).
int hc_path_create_excl(const char *path, const char *data, int32_t len) {
  if (!path || len < 0) return -EINVAL;
  int fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
  if (fd < 0) return -errno;
  int rc = write_all(fd, data, len);
  close(fd);
  return rc;
}

long long hc_uid(void) { return (long long)getuid(); }

// Owner-only (0700) folders, as many as the path lacks.
int hc_mkdir_private(const char *path) {
  if (!path || path[0] == '\0') return -EINVAL;
  char buf[PATH_MAX];
  size_t len = strlen(path);
  if (len >= sizeof(buf)) return -ENAMETOOLONG;
  memcpy(buf, path, len + 1);
  for (size_t i = 1; i < len; i++) {
    if (buf[i] != '/') continue;
    buf[i] = '\0';
    if (mkdir(buf, 0700) < 0 && errno != EEXIST) return -errno;
    buf[i] = '/';
  }
  if (mkdir(buf, 0700) < 0 && errno != EEXIST) return -errno;
  return 0;
}

// The trash the machine's file browser deletes to (platform `trash`): 1 Finder's, 2 the freedesktop one.
int hc_trash_kind(void) {
#ifdef __APPLE__
  return 1;
#else
  return 2;
#endif
}

// When, in local time, as a `.trashinfo` says it (`YYYY-MM-DDTHH:MM:SS`).
char *hc_trash_date(long long ms) {
  time_t t = (time_t)(ms / 1000);
  struct tm tm;
  if (!localtime_r(&t, &tm)) return NULL;
  char *out = malloc(32);
  if (!out) return NULL;
  snprintf(out, 32, "%04d-%02d-%02dT%02d:%02d:%02d", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec);
  return out;
}

// Local DOS date/time packed as (dos_date << 16) | dos_time, clamped to 1980-01-01..2107-12-31 23:59:58 (zip.ts `dos`).
int64_t hc_zip_dos_time(int64_t ms) {
  const int64_t MIN_DOS = ((int64_t)0x0021 << 16) | 0x0000;
  const int64_t MAX_DOS = ((int64_t)0xFF9F << 16) | 0xBF7D;
  if (ms < 315360000000LL) return MIN_DOS;
  if (ms >= 4355078400000LL) return MAX_DOS;
  time_t t = (time_t)(ms / 1000LL);
  struct tm tm;
  if (!localtime_r(&t, &tm)) return MIN_DOS;
  int year = tm.tm_year + 1900;
  if (year < 1980) return MIN_DOS;
  if (year > 2107) return MAX_DOS;
  int sec = tm.tm_sec;
  if (sec < 0) sec = 0;
  if (sec > 59) sec = 59;
  uint32_t dos_time = ((uint32_t)tm.tm_hour << 11) | ((uint32_t)tm.tm_min << 5) | (uint32_t)(sec / 2);
  uint32_t dos_date = ((uint32_t)(year - 1980) << 9) | ((uint32_t)(tm.tm_mon + 1) << 5) | (uint32_t)tm.tm_mday;
  return ((int64_t)dos_date << 16) | (int64_t)dos_time;
}
#endif
