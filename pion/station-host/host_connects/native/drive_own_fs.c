// What the drive keeps of its own and where it lets things go (host_connects `drive_grants.pion`,
// `drive_transfer_state.pion`, `drive_trash.pion`): owner-only files put in place whole, owner-only folders, and the
// machine's trash (station/src/drive/trash.ts). Apart from connects_drive_fs.c, whose files it uses as they are.
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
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

// Convert Unix seconds (already shifted to local time) to civil Y-M-D H:M:S (Howard Hinnant algorithm).
static void hc_civil_from_sec(int64_t lsec, int *y, int *mo, int *d, int *h, int *mi, int *s) {
  int64_t days = lsec >= 0 ? lsec / 86400LL : (lsec - 86399LL) / 86400LL;
  int64_t rem = lsec - days * 86400LL;
  *h = (int)(rem / 3600LL);
  *mi = (int)((rem % 3600LL) / 60LL);
  *s = (int)(rem % 60LL);
  int64_t z = days + 719468LL;
  int64_t era = (z >= 0 ? z : z - 146096LL) / 146097LL;
  uint64_t doe = (uint64_t)(z - era * 146097LL);
  uint64_t yoe = (doe - doe / 1460ULL + doe / 36524ULL - doe / 146096ULL) / 365ULL;
  int64_t yr = (int64_t)yoe + era * 400LL;
  uint64_t doy = doe - (365ULL * yoe + yoe / 4ULL - yoe / 100ULL);
  uint64_t mp = (5ULL * doy + 2ULL) / 153ULL;
  *d = (int)(doy - (153ULL * mp + 2ULL) / 5ULL + 1ULL);
  *mo = (int)(mp < 10ULL ? mp + 3ULL : mp - 9ULL);
  *y = (int)(yr + (*mo <= 2 ? 1LL : 0LL));
}

static int64_t hc_days_from_civil(int y, int m, int d) {
  int64_t yr = (int64_t)y - (m <= 2 ? 1 : 0);
  int64_t era = (yr >= 0 ? yr : yr - 399) / 400;
  uint64_t yoe = (uint64_t)(yr - era * 400);
  uint64_t doy = (153ULL * (uint64_t)(m > 2 ? m - 3 : m + 9) + 2ULL) / 5ULL + (uint64_t)d - 1ULL;
  uint64_t doe = yoe * 365ULL + yoe / 4ULL - yoe / 100ULL + doy;
  return era * 146097LL + (int64_t)doe - 719468LL;
}

static uint32_t hc_be32(const uint8_t *p) {
  return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | (uint32_t)p[3];
}

static int64_t hc_be64(const uint8_t *p) {
  return (int64_t)(((uint64_t)hc_be32(p) << 32) | (uint64_t)hc_be32(p + 4));
}

static const char *hc_skip_tz_name(const char *p) {
  if (*p == '<') {
    p++;
    while (*p && *p != '>') p++;
    if (*p == '>') p++;
  } else {
    while ((*p >= 'A' && *p <= 'Z') || (*p >= 'a' && *p <= 'z')) p++;
  }
  return p;
}

static const char *hc_parse_hms(const char *p, int *out_sec, int *ok) {
  int sign = 1;
  if (*p == '+') { p++; } else if (*p == '-') { sign = -1; p++; }
  if (*p < '0' || *p > '9') { *ok = 0; return p; }
  int h = 0, m = 0, s = 0;
  while (*p >= '0' && *p <= '9') { h = h * 10 + (*p - '0'); p++; }
  if (*p == ':') { p++; while (*p >= '0' && *p <= '9') { m = m * 10 + (*p - '0'); p++; } }
  if (*p == ':') { p++; while (*p >= '0' && *p <= '9') { s = s * 10 + (*p - '0'); p++; } }
  *out_sec = sign * (h * 3600 + m * 60 + s);
  *ok = 1;
  return p;
}

// Parse POSIX TZ rule (Mm.w.d[/time], Jn[/time], or n[/time]) into local seconds since start of `year`.
static const char *hc_parse_posix_rule(const char *p, int year, int64_t *out_local_sec, int *ok) {
  int is_leap = (year % 4 == 0 && (year % 100 != 0 || year % 400 == 0));
  int64_t jan1 = hc_days_from_civil(year, 1, 1);
  int64_t day_of_year = 0;
  if (*p == 'M') {
    p++;
    int mon = 0, wk = 0, dow = 0;
    while (*p >= '0' && *p <= '9') { mon = mon * 10 + (*p - '0'); p++; }
    if (*p != '.') { *ok = 0; return p; }
    p++;
    while (*p >= '0' && *p <= '9') { wk = wk * 10 + (*p - '0'); p++; }
    if (*p != '.') { *ok = 0; return p; }
    p++;
    while (*p >= '0' && *p <= '9') { dow = dow * 10 + (*p - '0'); p++; }
    if (mon < 1 || mon > 12 || wk < 1 || wk > 5 || dow < 0 || dow > 6) { *ok = 0; return p; }
    static const int mdays[12] = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};
    int dim = mdays[mon - 1] + (mon == 2 && is_leap ? 1 : 0);
    int64_t m1 = hc_days_from_civil(year, mon, 1);
    int m1_dow = (int)((m1 + 4) % 7);
    if (m1_dow < 0) m1_dow += 7;
    int first = 1 + ((dow - m1_dow + 7) % 7);
    int day = first + (wk - 1) * 7;
    if (day > dim) day -= 7;
    day_of_year = hc_days_from_civil(year, mon, day) - jan1;
  } else if (*p == 'J') {
    p++;
    int j = 0;
    while (*p >= '0' && *p <= '9') { j = j * 10 + (*p - '0'); p++; }
    day_of_year = (int64_t)(j - 1) + (is_leap && j >= 60 ? 1 : 0);
  } else if (*p >= '0' && *p <= '9') {
    int n = 0;
    while (*p >= '0' && *p <= '9') { n = n * 10 + (*p - '0'); p++; }
    day_of_year = (int64_t)n;
  } else {
    *ok = 0;
    return p;
  }
  int tod = 7200; // default 02:00:00
  if (*p == '/') {
    p++;
    int tok = 0;
    p = hc_parse_hms(p, &tod, &tok);
    if (!tok) { *ok = 0; return p; }
  }
  *out_local_sec = (jan1 + day_of_year) * 86400LL + (int64_t)tod;
  *ok = 1;
  return p;
}

// Evaluate a POSIX TZ string (e.g. "CST6CDT,M3.2.0,M11.1.0" or "IST-5:30") for UTC `sec`.
static int hc_eval_posix_tz(const char *spec, int64_t sec, int *out_utoff) {
  const char *p = hc_skip_tz_name(spec);
  int std_west = 0, ok = 0;
  p = hc_parse_hms(p, &std_west, &ok);
  if (!ok) return 0;
  int std_off = -std_west; // POSIX sign is west-of-UTC; utoff is east-of-UTC
  if (*p == '\0') { *out_utoff = std_off; return 1; }
  const char *q = hc_skip_tz_name(p);
  if (q == p) { *out_utoff = std_off; return 1; }
  int dst_off = std_off + 3600;
  if (*q != ',' && *q != '\0') {
    int dst_west = 0, dok = 0;
    q = hc_parse_hms(q, &dst_west, &dok);
    if (dok) dst_off = -dst_west;
  }
  if (*q != ',') { *out_utoff = std_off; return 1; }
  q++;
  int y = 0, mo = 0, d = 0, h = 0, mi = 0, s = 0;
  hc_civil_from_sec(sec + (int64_t)std_off, &y, &mo, &d, &h, &mi, &s);
  int64_t start_local = 0, end_local = 0;
  int s_ok = 0, e_ok = 0;
  q = hc_parse_posix_rule(q, y, &start_local, &s_ok);
  if (!s_ok || *q != ',') { *out_utoff = std_off; return 1; }
  q++;
  q = hc_parse_posix_rule(q, y, &end_local, &e_ok);
  if (!e_ok) { *out_utoff = std_off; return 1; }
  int64_t start_utc = start_local - (int64_t)std_off;
  int64_t end_utc = end_local - (int64_t)dst_off;
  int in_dst = (start_utc < end_utc)
    ? (sec >= start_utc && sec < end_utc)
    : (sec >= start_utc || sec < end_utc);
  *out_utoff = in_dst ? dst_off : std_off;
  return 1;
}

// Parse RFC 8536 TZif v2/v3 file for UTC `sec` into civil local time.
static int hc_win_tzif_local(const char *tz, int64_t sec, int *y, int *mo, int *d, int *h, int *mi, int *s) {
  if (!tz || tz[0] == '\0' || tz[0] == '/' || tz[0] == '\\' || strstr(tz, "..") != NULL || strchr(tz, ':') != NULL) return 0;
  const char *roots[3];
  int nroots = 0;
  const char *tzdir = getenv("TZDIR");
  if (tzdir && tzdir[0] != '\0') roots[nroots++] = tzdir;
  roots[nroots++] = "Z:\\usr\\share\\zoneinfo";
  roots[nroots++] = "/usr/share/zoneinfo";
  FILE *f = NULL;
  for (int r = 0; r < nroots && !f; r++) {
    char path[512];
    int n = snprintf(path, sizeof(path), "%s/%s", roots[r], tz);
    if (n > 0 && (size_t)n < sizeof(path)) f = fopen(path, "rb");
  }
  if (!f) return 0;
  if (fseek(f, 0, SEEK_END) != 0) { fclose(f); return 0; }
  long flen = ftell(f);
  if (flen < 44 || flen > 262144) { fclose(f); return 0; }
  rewind(f);
  uint8_t *buf = (uint8_t *)malloc((size_t)flen);
  if (!buf) { fclose(f); return 0; }
  size_t got = fread(buf, 1, (size_t)flen, f);
  fclose(f);
  if ((long)got != flen || memcmp(buf, "TZif", 4) != 0) { free(buf); return 0; }
  int ok = 0;
  int utoff = 0;
  uint8_t ver = buf[4];
  size_t off = 44;
  uint32_t isut1 = hc_be32(buf + 20), isstd1 = hc_be32(buf + 24), leap1 = hc_be32(buf + 28);
  uint32_t time1 = hc_be32(buf + 32), type1 = hc_be32(buf + 36), char1 = hc_be32(buf + 40);
  if (ver >= '2') {
    size_t body1 = (size_t)time1 * 5 + (size_t)type1 * 6 + (size_t)char1 + (size_t)leap1 * 8 + (size_t)isstd1 + (size_t)isut1;
    size_t hdr2 = off + body1;
    if (hdr2 + 44 <= (size_t)flen && memcmp(buf + hdr2, "TZif", 4) == 0) {
      uint32_t isut2 = hc_be32(buf + hdr2 + 20), isstd2 = hc_be32(buf + hdr2 + 24), leap2 = hc_be32(buf + hdr2 + 28);
      uint32_t time2 = hc_be32(buf + hdr2 + 32), type2 = hc_be32(buf + hdr2 + 36), char2 = hc_be32(buf + hdr2 + 40);
      size_t p_trans = hdr2 + 44;
      size_t p_idx = p_trans + (size_t)time2 * 8;
      size_t p_tt = p_idx + (size_t)time2;
      size_t p_foot = p_tt + (size_t)type2 * 6 + (size_t)char2 + (size_t)leap2 * 12 + (size_t)isstd2 + (size_t)isut2;
      if (type2 > 0 && p_foot <= (size_t)flen) {
        int use_footer = (time2 == 0) || (sec >= hc_be64(buf + p_trans + (size_t)(time2 - 1) * 8));
        if (use_footer && p_foot + 2 <= (size_t)flen && buf[p_foot] == '\n') {
          size_t fstart = p_foot + 1, fend = fstart;
          while (fend < (size_t)flen && buf[fend] != '\n') fend++;
          if (fend > fstart && fend - fstart < 128) {
            char footer[128];
            memcpy(footer, buf + fstart, fend - fstart);
            footer[fend - fstart] = '\0';
            ok = hc_eval_posix_tz(footer, sec, &utoff);
          }
        }
        if (!ok) {
          if (time2 == 0 || sec < hc_be64(buf + p_trans)) {
            utoff = (int32_t)hc_be32(buf + p_tt);
            ok = 1;
          } else {
            uint32_t lo = 0, hi = time2;
            while (lo + 1 < hi) {
              uint32_t mid = lo + (hi - lo) / 2;
              if (hc_be64(buf + p_trans + (size_t)mid * 8) <= sec) lo = mid; else hi = mid;
            }
            uint8_t ti = buf[p_idx + lo];
            if (ti < type2) { utoff = (int32_t)hc_be32(buf + p_tt + (size_t)ti * 6); ok = 1; }
          }
        }
      }
    }
  }
  free(buf);
  if (!ok) return 0;
  hc_civil_from_sec(sec + (int64_t)utoff, y, mo, d, h, mi, s);
  return 1;
}

// Primary IANA conversion on Windows 10 1903+ / Windows 11 via system icu.dll (same ICU TZDB as Node/V8).
static int hc_win_icu_local(const char *tz, int64_t ms, int *y, int *mo, int *d, int *h, int *mi, int *s) {
  typedef void *(*fn_ucal_open)(const uint16_t *, int32_t, const char *, int32_t, int32_t *);
  typedef void (*fn_ucal_setMillis)(void *, double, int32_t *);
  typedef int32_t (*fn_ucal_get)(const void *, int32_t, int32_t *);
  typedef void (*fn_ucal_close)(void *);
  static int loaded = 0;
  static fn_ucal_open p_open = NULL;
  static fn_ucal_setMillis p_set = NULL;
  static fn_ucal_get p_get = NULL;
  static fn_ucal_close p_close = NULL;
  if (!loaded) {
    loaded = 1;
    HMODULE mod = LoadLibraryW(L"icu.dll");
    if (mod) {
      p_open = (fn_ucal_open)(void *)GetProcAddress(mod, "ucal_open");
      p_set = (fn_ucal_setMillis)(void *)GetProcAddress(mod, "ucal_setMillis");
      p_get = (fn_ucal_get)(void *)GetProcAddress(mod, "ucal_get");
      p_close = (fn_ucal_close)(void *)GetProcAddress(mod, "ucal_close");
    }
  }
  if (!p_open || !p_set || !p_get || !p_close) return 0;
  uint16_t wtz[128];
  int wlen = MultiByteToWideChar(CP_UTF8, 0, tz, -1, (wchar_t *)wtz, 128);
  if (wlen <= 1) return 0;
  int32_t status = 0;
  void *cal = p_open(wtz, wlen - 1, NULL, 1 /* UCAL_GREGORIAN */, &status);
  if (!cal || status > 0) { if (cal) p_close(cal); return 0; }
  p_set(cal, (double)ms, &status);
  if (status > 0) { p_close(cal); return 0; }
  *y = (int)p_get(cal, 1 /* UCAL_YEAR */, &status);
  *mo = (int)p_get(cal, 2 /* UCAL_MONTH */, &status) + 1;
  *d = (int)p_get(cal, 5 /* UCAL_DATE */, &status);
  *h = (int)p_get(cal, 11 /* UCAL_HOUR_OF_DAY */, &status);
  *mi = (int)p_get(cal, 12 /* UCAL_MINUTE */, &status);
  *s = (int)p_get(cal, 13 /* UCAL_SECOND */, &status);
  p_close(cal);
  return status <= 0;
}

// Local DOS date/time honoring process TZ (Windows 10/11 icu.dll -> TZif v2/v3 -> POSIX TZ) or
// Win32 dynamic OS timezone when TZ is unset, clamped to 1980-01-01 00:00:00 .. 2107-12-31 23:59:58 (zip.ts `dos`).
int64_t hc_zip_dos_time(int64_t ms) {
  const int64_t MIN_DOS = ((int64_t)0x0021 << 16) | 0x0000;
  const int64_t MAX_DOS = ((int64_t)0xFF9F << 16) | 0xBF7D;
  if (ms < 315360000000LL) return MIN_DOS;
  if (ms >= 4355078400000LL) return MAX_DOS;
  int64_t sec_utc = ms / 1000LL;
  uint64_t ticks = 116444736000000000ULL + (uint64_t)sec_utc * 10000000ULL;
  FILETIME ft;
  ft.dwLowDateTime = (DWORD)(ticks & 0xFFFFFFFFULL);
  ft.dwHighDateTime = (DWORD)(ticks >> 32);
  SYSTEMTIME utc_st, loc_st;
  if (!FileTimeToSystemTime(&ft, &utc_st)) return MIN_DOS;

  const char *tz = getenv("TZ");
  if (tz && tz[0] == ':') tz++;
  int year = 0, mon = 0, day = 0, hour = 0, min = 0, sec = 0;
  int resolved = 0;
  if (!tz || tz[0] == '\0') {
    DYNAMIC_TIME_ZONE_INFORMATION dtzi;
    if (GetDynamicTimeZoneInformation(&dtzi) != TIME_ZONE_ID_INVALID &&
        SystemTimeToTzSpecificLocalTimeEx(&dtzi, &utc_st, &loc_st)) {
      year = (int)loc_st.wYear; mon = (int)loc_st.wMonth; day = (int)loc_st.wDay;
      hour = (int)loc_st.wHour; min = (int)loc_st.wMinute; sec = (int)loc_st.wSecond;
      resolved = 1;
    } else if (SystemTimeToTzSpecificLocalTime(NULL, &utc_st, &loc_st)) {
      year = (int)loc_st.wYear; mon = (int)loc_st.wMonth; day = (int)loc_st.wDay;
      hour = (int)loc_st.wHour; min = (int)loc_st.wMinute; sec = (int)loc_st.wSecond;
      resolved = 1;
    }
  } else if (strcmp(tz, "UTC") == 0 || strcmp(tz, "GMT") == 0 || strcmp(tz, "Etc/UTC") == 0 ||
             strcmp(tz, "Etc/GMT") == 0 || strcmp(tz, "Z") == 0) {
    year = (int)utc_st.wYear; mon = (int)utc_st.wMonth; day = (int)utc_st.wDay;
    hour = (int)utc_st.wHour; min = (int)utc_st.wMinute; sec = (int)utc_st.wSecond;
    resolved = 1;
  } else {
    resolved = hc_win_icu_local(tz, ms, &year, &mon, &day, &hour, &min, &sec);
    if (!resolved) resolved = hc_win_tzif_local(tz, sec_utc, &year, &mon, &day, &hour, &min, &sec);
    if (!resolved && strchr(tz, '/') == NULL) {
      int utoff = 0;
      if (hc_eval_posix_tz(tz, sec_utc, &utoff)) {
        hc_civil_from_sec(sec_utc + (int64_t)utoff, &year, &mon, &day, &hour, &min, &sec);
        resolved = 1;
      } else {
        _tzset();
        __time64_t t = (__time64_t)sec_utc;
        struct tm tm;
        if (_localtime64_s(&tm, &t) == 0) {
          year = tm.tm_year + 1900; mon = tm.tm_mon + 1; day = tm.tm_mday;
          hour = tm.tm_hour; min = tm.tm_min; sec = tm.tm_sec;
          resolved = 1;
        }
      }
    }
  }
  if (!resolved) return MIN_DOS;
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
