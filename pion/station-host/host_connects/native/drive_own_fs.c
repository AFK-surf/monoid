// What the drive keeps of its own and where it lets things go (host_connects `drive_grants.pion`,
// `drive_transfer_state.pion`, `drive_trash.pion`): owner-only files put in place whole, owner-only folders, and the
// machine's trash (station/src/drive/trash.ts). Apart from connects_drive_fs.c, whose files it uses as they are.
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <errno.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <windows.h>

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

// Map common IANA TZ names to Win32 TIME_ZONE_INFORMATION so process TZ works on Windows/Wine
// without UCRT's 3-letter TZ parser mangling names like "America/Chicago" into "Ame"+0+"ric".
static int hc_win_tzi_for_iana(const char *tz, TIME_ZONE_INFORMATION *tzi) {
  memset(tzi, 0, sizeof(*tzi));
  if (strcmp(tz, "UTC") == 0 || strcmp(tz, "GMT") == 0 || strcmp(tz, "Etc/UTC") == 0 ||
      strcmp(tz, "Etc/GMT") == 0 || strcmp(tz, "Z") == 0) {
    tzi->Bias = 0;
    return 1;
  }
  if (strcmp(tz, "Asia/Shanghai") == 0 || strcmp(tz, "Asia/Chongqing") == 0 ||
      strcmp(tz, "Asia/Harbin") == 0 || strcmp(tz, "Asia/Urumqi") == 0 ||
      strcmp(tz, "Asia/Hong_Kong") == 0 || strcmp(tz, "Asia/Taipei") == 0 ||
      strcmp(tz, "Asia/Singapore") == 0 || strcmp(tz, "PRC") == 0) {
    tzi->Bias = -480;
    return 1;
  }
  if (strcmp(tz, "Asia/Tokyo") == 0 || strcmp(tz, "Asia/Seoul") == 0) {
    tzi->Bias = -540;
    return 1;
  }
  // US DST (2007+ rule): 2nd Sunday of March 02:00 -> 1st Sunday of November 02:00.
  int us_bias = 0;
  if (strcmp(tz, "America/New_York") == 0) us_bias = 300;
  else if (strcmp(tz, "America/Chicago") == 0) us_bias = 360;
  else if (strcmp(tz, "America/Denver") == 0) us_bias = 420;
  else if (strcmp(tz, "America/Los_Angeles") == 0) us_bias = 480;
  if (us_bias != 0) {
    tzi->Bias = us_bias;
    tzi->StandardDate.wMonth = 11;
    tzi->StandardDate.wDay = 1;
    tzi->StandardDate.wHour = 2;
    tzi->DaylightDate.wMonth = 3;
    tzi->DaylightDate.wDay = 2;
    tzi->DaylightDate.wHour = 2;
    tzi->DaylightBias = -60;
    return 1;
  }
  return 0;
}

// Local DOS date/time honoring process TZ (IANA / UTC / POSIX) or OS timezone when TZ is unset,
// clamped to 1980-01-01 00:00:00 .. 2107-12-31 23:59:58 in 2-second steps (zip.ts `dos`).
int64_t hc_zip_dos_time(int64_t ms) {
  const int64_t MIN_DOS = ((int64_t)0x0021 << 16) | 0x0000;
  const int64_t MAX_DOS = ((int64_t)0xFF9F << 16) | 0xBF7D;
  if (ms < 315360000000LL) return MIN_DOS;
  if (ms >= 4355078400000LL) return MAX_DOS;
  uint64_t ticks = 116444736000000000ULL + (uint64_t)(ms / 1000LL) * 10000000ULL;
  FILETIME ft;
  ft.dwLowDateTime = (DWORD)(ticks & 0xFFFFFFFFULL);
  ft.dwHighDateTime = (DWORD)(ticks >> 32);
  SYSTEMTIME utc_st, loc_st;
  if (!FileTimeToSystemTime(&ft, &utc_st)) return MIN_DOS;

  const char *tz = getenv("TZ");
  int year, mon, day, hour, min, sec;
  if (!tz || tz[0] == '\0') {
    if (!SystemTimeToTzSpecificLocalTime(NULL, &utc_st, &loc_st)) return MIN_DOS;
    year = (int)loc_st.wYear; mon = (int)loc_st.wMonth; day = (int)loc_st.wDay;
    hour = (int)loc_st.wHour; min = (int)loc_st.wMinute; sec = (int)loc_st.wSecond;
  } else {
    TIME_ZONE_INFORMATION tzi;
    if (hc_win_tzi_for_iana(tz, &tzi)) {
      if (!SystemTimeToTzSpecificLocalTime(&tzi, &utc_st, &loc_st)) return MIN_DOS;
      year = (int)loc_st.wYear; mon = (int)loc_st.wMonth; day = (int)loc_st.wDay;
      hour = (int)loc_st.wHour; min = (int)loc_st.wMinute; sec = (int)loc_st.wSecond;
    } else {
      _tzset();
      __time64_t t = (__time64_t)(ms / 1000LL);
      struct tm tm;
      if (_localtime64_s(&tm, &t) != 0) return MIN_DOS;
      year = tm.tm_year + 1900; mon = tm.tm_mon + 1; day = tm.tm_mday;
      hour = tm.tm_hour; min = tm.tm_min; sec = tm.tm_sec;
    }
  }
  if (year < 1980) return MIN_DOS;
  if (year > 2107) return MAX_DOS;
  if (sec < 0) sec = 0;
  if (sec > 59) sec = 59;
  uint32_t dos_time = ((uint32_t)hour << 11) | ((uint32_t)min << 5) | (uint32_t)(sec / 2);
  uint32_t dos_date = ((uint32_t)(year - 1980) << 9) | ((uint32_t)mon << 5) | (uint32_t)day;
  return ((int64_t)dos_date << 16) | (int64_t)dos_time;
}

int hc_set_tz(const char *tz) {
  int rc = _putenv_s("TZ", (tz && tz[0] != '\0') ? tz : "");
  _tzset();
  return rc;
}

int hc_path_set_mtime_ms(const char *path, int64_t ms) {
  if (!path || ms < 0) return -EINVAL;
  int wlen = MultiByteToWideChar(CP_UTF8, 0, path, -1, NULL, 0);
  if (wlen <= 0) return -EINVAL;
  wchar_t *wpath = (wchar_t *)malloc((size_t)wlen * sizeof(wchar_t));
  if (!wpath) return -ENOMEM;
  MultiByteToWideChar(CP_UTF8, 0, path, -1, wpath, wlen);
  HANDLE h = CreateFileW(wpath, FILE_WRITE_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
  free(wpath);
  if (h == INVALID_HANDLE_VALUE) return -EIO;
  uint64_t ticks = 116444736000000000ULL + (uint64_t)ms * 10000ULL;
  FILETIME ft;
  ft.dwLowDateTime = (DWORD)(ticks & 0xFFFFFFFFULL);
  ft.dwHighDateTime = (DWORD)(ticks >> 32);
  int rc = SetFileTime(h, NULL, &ft, &ft) ? 0 : -EIO;
  CloseHandle(h);
  return rc;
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

int hc_set_tz(const char *tz) {
  int rc = (tz && tz[0] != '\0') ? setenv("TZ", tz, 1) : unsetenv("TZ");
  tzset();
  return rc;
}

int hc_path_set_mtime_ms(const char *path, int64_t ms) {
  if (!path) return -EINVAL;
  int64_t sec = ms >= 0 ? ms / 1000LL : (ms - 999LL) / 1000LL;
  int64_t rem = ms - sec * 1000LL;
  struct timespec ts[2];
  ts[0].tv_sec = (time_t)sec;
  ts[0].tv_nsec = (long)(rem * 1000000LL);
  ts[1] = ts[0];
  return utimensat(AT_FDCWD, path, ts, AT_SYMLINK_NOFOLLOW) == 0 ? 0 : -errno;
}
#endif
