// Shared atomic 0600 file and path helpers for `secure/v2` (`core_secure_apple.m`, `core_secure_posix.c`,
// `core_secure_win.c`). Never linked into Android/E2E/Wasm stubs, which define `pion_core_secure_v2_mode() == 0`.
#ifndef STILLFAIL_CORE_SECURE_V2_FS_H
#define STILLFAIL_CORE_SECURE_V2_FS_H

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#ifndef CORE_SECURE_V2_MAX_BYTES
#define CORE_SECURE_V2_MAX_BYTES (16u * 1024u * 1024u)
#endif

static inline int cs_v2_valid_install_id(const char *p, int64_t n) {
  if (!p || n != 32) return 0;
  for (int64_t i = 0; i < 32; i++) {
    unsigned char c = (unsigned char)p[i];
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return 0;
  }
  return 1;
}

#ifdef _WIN32
#include <shlobj.h>
#include <windows.h>

static inline WCHAR *cs_v2_wide(const char *p, int64_t len) {
  if (!p || len <= 0) return NULL;
  char *s = (char *)malloc((size_t)len + 1);
  if (!s) abort();
  memcpy(s, p, (size_t)len);
  s[len] = 0;
  int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, NULL, 0);
  WCHAR *w = NULL;
  if (n > 0) {
    w = (WCHAR *)malloc((size_t)n * sizeof(WCHAR));
    if (!w) abort();
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, w, n);
  }
  free(s);
  return w;
}

static inline void *cs_v2_canon_impl(const char *path, int64_t path_len, int64_t *out_len) {
  if (out_len) *out_len = -1;
  WCHAR *w = cs_v2_wide(path, path_len);
  if (!w) return NULL;
  DWORD need = GetFullPathNameW(w, 0, NULL, NULL);
  if (need == 0) {
    free(w);
    return NULL;
  }
  WCHAR *full = (WCHAR *)malloc(((size_t)need + 2) * sizeof(WCHAR));
  if (!full) abort();
  DWORD got = GetFullPathNameW(w, need + 1, full, NULL);
  free(w);
  if (got == 0 || got > need) {
    free(full);
    return NULL;
  }
  size_t wn = wcslen(full);
  while (wn > 3 && (full[wn - 1] == L'\\' || full[wn - 1] == L'/')) full[--wn] = 0;
  int u8n = WideCharToMultiByte(CP_UTF8, 0, full, (int)wn, NULL, 0, NULL, NULL);
  if (u8n <= 0) {
    free(full);
    return NULL;
  }
  char *out = (char *)malloc((size_t)u8n + 1);
  if (!out) abort();
  WideCharToMultiByte(CP_UTF8, 0, full, (int)wn, out, u8n, NULL, NULL);
  out[u8n] = 0;
  free(full);
  if (out_len) *out_len = (int64_t)u8n;
  return out;
}

static inline void *cs_v2_read_impl(const char *path, int64_t path_len, int64_t *out_status_or_len) {
  if (out_status_or_len) *out_status_or_len = -2;
  WCHAR *w = cs_v2_wide(path, path_len);
  if (!w) return NULL;
  HANDLE f = CreateFileW(w, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
  free(w);
  if (f == INVALID_HANDLE_VALUE) {
    DWORD e = GetLastError();
    if (out_status_or_len) *out_status_or_len = (e == ERROR_FILE_NOT_FOUND || e == ERROR_PATH_NOT_FOUND) ? -1 : -2;
    return NULL;
  }
  BY_HANDLE_FILE_INFORMATION info;
  if (!GetFileInformationByHandle(f, &info) ||
      (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) != 0) {
    CloseHandle(f);
    return NULL;
  }
  LARGE_INTEGER sz;
  if (!GetFileSizeEx(f, &sz) || sz.QuadPart < 0 || (uint64_t)sz.QuadPart > CORE_SECURE_V2_MAX_BYTES) {
    CloseHandle(f);
    return NULL;
  }
  size_t n = (size_t)sz.QuadPart;
  uint8_t *buf = (uint8_t *)malloc(n ? n : 1);
  if (!buf) abort();
  DWORD got = 0;
  BOOL ok = n == 0 || (ReadFile(f, buf, (DWORD)n, &got, NULL) && got == (DWORD)n);
  CloseHandle(f);
  if (!ok) {
    memset(buf, 0, n);
    free(buf);
    return NULL;
  }
  if (out_status_or_len) *out_status_or_len = (int64_t)n;
  return buf;
}

static inline int32_t cs_v2_write_impl(const char *path, int64_t path_len, const uint8_t *bytes, int64_t len) {
  if (len < 0 || (uint64_t)len > CORE_SECURE_V2_MAX_BYTES) return -1;
  if (len > 0 && !bytes) return -1;
  WCHAR *w = cs_v2_wide(path, path_len);
  if (!w) return -1;
  WCHAR *parent = _wcsdup(w);
  if (!parent) abort();
  WCHAR *cut = NULL;
  for (WCHAR *c = parent; *c; c++)
    if (*c == L'\\' || *c == L'/') cut = c;
  if (cut && cut > parent) {
    *cut = 0;
    SHCreateDirectoryExW(NULL, parent, NULL);
  }
  free(parent);
  size_t wn = wcslen(w);
  WCHAR *tmp = (WCHAR *)malloc((wn + 5) * sizeof(WCHAR));
  if (!tmp) abort();
  memcpy(tmp, w, wn * sizeof(WCHAR));
  wcscpy(tmp + wn, L".new");
  HANDLE f = CreateFileW(tmp, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
  BOOL ok = f != INVALID_HANDLE_VALUE;
  if (ok && len > 0) {
    DWORD put = 0;
    ok = WriteFile(f, bytes, (DWORD)len, &put, NULL) && put == (DWORD)len;
  }
  if (f != INVALID_HANDLE_VALUE) {
    if (ok && !FlushFileBuffers(f)) ok = FALSE;
    CloseHandle(f);
  }
  if (ok && !MoveFileExW(tmp, w, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) ok = FALSE;
  if (!ok) DeleteFileW(tmp);
  free(tmp);
  free(w);
  return ok ? 0 : -1;
}

static inline int32_t cs_v2_remove_impl(const char *path, int64_t path_len) {
  WCHAR *w = cs_v2_wide(path, path_len);
  if (!w) return -1;
  BOOL ok = DeleteFileW(w);
  DWORD e = ok ? 0 : GetLastError();
  free(w);
  if (ok || e == ERROR_FILE_NOT_FOUND || e == ERROR_PATH_NOT_FOUND) return 0;
  return -1;
}

static inline int32_t cs_v2_dir_nonempty_impl(const char *path, int64_t path_len) {
  WCHAR *w = cs_v2_wide(path, path_len);
  if (!w) return -1;
  size_t wn = wcslen(w);
  WCHAR *pat = (WCHAR *)malloc((wn + 3) * sizeof(WCHAR));
  if (!pat) abort();
  memcpy(pat, w, wn * sizeof(WCHAR));
  wcscpy(pat + wn, L"\\*");
  free(w);
  WIN32_FIND_DATAW fd;
  HANDLE h = FindFirstFileW(pat, &fd);
  free(pat);
  if (h == INVALID_HANDLE_VALUE) {
    DWORD e = GetLastError();
    return (e == ERROR_FILE_NOT_FOUND || e == ERROR_PATH_NOT_FOUND) ? 0 : -1;
  }
  int32_t nonempty = 0;
  do {
    if (wcscmp(fd.cFileName, L".") != 0 && wcscmp(fd.cFileName, L"..") != 0) {
      nonempty = 1;
      break;
    }
  } while (FindNextFileW(h, &fd));
  FindClose(h);
  return nonempty;
}

static inline int32_t cs_v2_same_file_impl(const char *a, int64_t a_len, const char *b, int64_t b_len) {
  WCHAR *wa = cs_v2_wide(a, a_len);
  WCHAR *wb = cs_v2_wide(b, b_len);
  if (!wa || !wb) {
    free(wa);
    free(wb);
    return -1;
  }
  HANDLE ha = CreateFileW(wa, 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
                          FILE_FLAG_BACKUP_SEMANTICS, NULL);
  DWORD ea = ha == INVALID_HANDLE_VALUE ? GetLastError() : 0;
  HANDLE hb = CreateFileW(wb, 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
                          FILE_FLAG_BACKUP_SEMANTICS, NULL);
  DWORD eb = hb == INVALID_HANDLE_VALUE ? GetLastError() : 0;
  free(wa);
  free(wb);
  if (ha == INVALID_HANDLE_VALUE || hb == INVALID_HANDLE_VALUE) {
    if (ha != INVALID_HANDLE_VALUE) CloseHandle(ha);
    if (hb != INVALID_HANDLE_VALUE) CloseHandle(hb);
    int miss_a = (ha == INVALID_HANDLE_VALUE) && (ea == ERROR_FILE_NOT_FOUND || ea == ERROR_PATH_NOT_FOUND);
    int miss_b = (hb == INVALID_HANDLE_VALUE) && (eb == ERROR_FILE_NOT_FOUND || eb == ERROR_PATH_NOT_FOUND);
    return (miss_a || miss_b) ? 0 : -1;
  }
  BY_HANDLE_FILE_INFORMATION ia, ib;
  BOOL oka = GetFileInformationByHandle(ha, &ia);
  BOOL okb = GetFileInformationByHandle(hb, &ib);
  CloseHandle(ha);
  CloseHandle(hb);
  if (!oka || !okb) return -1;
  return (ia.dwVolumeSerialNumber == ib.dwVolumeSerialNumber &&
          ia.nFileIndexHigh == ib.nFileIndexHigh &&
          ia.nFileIndexLow == ib.nFileIndexLow) ? 1 : 0;
}

// Scan `<dir>\secure` (and `<dir>\secure\v2` if present):
// Bit 1: any real legacy entry in `<dir>\secure` (excludes `.`, `..`, `v2`, `.no-legacy`, `.no-legacy.new`).
// Bit 2: any `.kr` marker in `<dir>\secure`.
// Bit 4: `.no-legacy.new` residue in `<dir>\secure`.
// Bit 8: any real entry in `<dir>\secure\v2` other than `install.new`.
// Bit 16: `install.new` residue in `<dir>\secure\v2`.
// Returns -1 on directory error.
static inline int32_t cs_v2_secure_scan_impl(const char *dir, int64_t dir_len) {
  WCHAR *w = cs_v2_wide(dir, dir_len);
  if (!w) return -1;
  size_t wn = wcslen(w);
  WCHAR *pat = (WCHAR *)malloc((wn + 14) * sizeof(WCHAR));
  if (!pat) abort();
  memcpy(pat, w, wn * sizeof(WCHAR));
  wcscpy(pat + wn, L"\\secure\\*");
  WIN32_FIND_DATAW fd;
  HANDLE h = FindFirstFileW(pat, &fd);
  int32_t flags = 0;
  if (h == INVALID_HANDLE_VALUE) {
    DWORD e = GetLastError();
    if (e != ERROR_FILE_NOT_FOUND && e != ERROR_PATH_NOT_FOUND) {
      free(pat);
      free(w);
      return -1;
    }
  } else {
    do {
      const WCHAR *name = fd.cFileName;
      if (wcscmp(name, L".") == 0 || wcscmp(name, L"..") == 0 ||
          _wcsicmp(name, L"v2") == 0 || _wcsicmp(name, L".no-legacy") == 0) {
        continue;
      }
      if (_wcsicmp(name, L".no-legacy.new") == 0) {
        flags |= 4;
        continue;
      }
      flags |= 1;
      size_t nl = wcslen(name);
      if (nl >= 3 && _wcsicmp(name + nl - 3, L".kr") == 0) flags |= 2;
    } while (FindNextFileW(h, &fd));
    DWORD e = GetLastError();
    FindClose(h);
    if (e != ERROR_NO_MORE_FILES) {
      free(pat);
      free(w);
      return -1;
    }
  }
  memcpy(pat, w, wn * sizeof(WCHAR));
  wcscpy(pat + wn, L"\\secure\\v2\\*");
  free(w);
  h = FindFirstFileW(pat, &fd);
  free(pat);
  if (h == INVALID_HANDLE_VALUE) {
    DWORD e = GetLastError();
    return (e == ERROR_FILE_NOT_FOUND || e == ERROR_PATH_NOT_FOUND) ? flags : -1;
  }
  do {
    const WCHAR *name = fd.cFileName;
    if (wcscmp(name, L".") == 0 || wcscmp(name, L"..") == 0) continue;
    if (_wcsicmp(name, L"install.new") == 0) {
      flags |= 16;
      continue;
    }
    flags |= 8;
  } while (FindNextFileW(h, &fd));
  DWORD e = GetLastError();
  FindClose(h);
  if (e != ERROR_NO_MORE_FILES) return -1;
  return flags;
}

#else

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>

#ifndef CORE_SECURE_FSYNC
#define CORE_SECURE_FSYNC(fd) fsync(fd)
#endif

static inline int cs_v2_sync_dir(const char *path) {
  int fd = open(path, O_RDONLY | O_CLOEXEC
#ifdef O_DIRECTORY
                          | O_DIRECTORY
#endif
  );
  if (fd < 0) return errno;
  int e = CORE_SECURE_FSYNC(fd) != 0 ? errno : 0;
  if (close(fd) != 0 && !e) e = errno;
  return e;
}

static inline char *cs_v2_parent_of(const char *path) {
  const char *cut = strrchr(path, '/');
  if (!cut || cut == path) {
    char *p = strdup(cut ? "/" : ".");
    if (!p) abort();
    return p;
  }
  size_t n = (size_t)(cut - path);
  char *p = (char *)malloc(n + 1);
  if (!p) abort();
  memcpy(p, path, n);
  p[n] = 0;
  return p;
}

static inline int cs_v2_mkdirs_0700(const char *dir) {
  char *p = strdup(dir);
  if (!p) abort();
  for (char *s = p + 1; *s; s++) {
    if (*s != '/') continue;
    *s = 0;
    if (mkdir(p, 0700) == 0) {
      char *par = cs_v2_parent_of(p);
      int pe = cs_v2_sync_dir(par);
      free(par);
      if (pe != 0) {
        free(p);
        errno = pe;
        return -1;
      }
    } else if (errno != EEXIST) {
      int e = errno;
      free(p);
      errno = e;
      return -1;
    }
    *s = '/';
  }
  if (mkdir(p, 0700) == 0) {
    char *par = cs_v2_parent_of(p);
    int pe = cs_v2_sync_dir(par);
    free(par);
    if (pe != 0) {
      free(p);
      errno = pe;
      return -1;
    }
  } else if (errno != EEXIST) {
    int e = errno;
    free(p);
    errno = e;
    return -1;
  }
  free(p);
  return 0;
}

static inline char *cs_v2_dup(const char *p, int64_t len) {
  if (!p || len <= 0) return NULL;
  for (int64_t i = 0; i < len; i++)
    if (p[i] == 0) return NULL;
  char *s = (char *)malloc((size_t)len + 1);
  if (!s) abort();
  memcpy(s, p, (size_t)len);
  s[len] = 0;
  return s;
}

static inline void *cs_v2_canon_impl(const char *path, int64_t path_len, int64_t *out_len) {
  if (out_len) *out_len = -1;
  char *p = cs_v2_dup(path, path_len);
  if (!p) return NULL;
  char *r = realpath(p, NULL);
  free(p);
  if (!r) return NULL;
  if (out_len) *out_len = (int64_t)strlen(r);
  return r;
}

static inline void *cs_v2_read_impl(const char *path, int64_t path_len, int64_t *out_status_or_len) {
  if (out_status_or_len) *out_status_or_len = -2;
  char *p = cs_v2_dup(path, path_len);
  if (!p) return NULL;
  int fd = open(p, O_RDONLY | O_CLOEXEC
#ifdef O_NOFOLLOW
                       | O_NOFOLLOW
#endif
  );
  free(p);
  if (fd < 0) {
    if (out_status_or_len) *out_status_or_len = (errno == ENOENT || errno == ENOTDIR) ? -1 : -2;
    return NULL;
  }
  struct stat st;
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_size < 0 || (uint64_t)st.st_size > CORE_SECURE_V2_MAX_BYTES) {
    close(fd);
    return NULL;
  }
  size_t cap = st.st_size > 0 ? (size_t)st.st_size : 1;
  uint8_t *buf = (uint8_t *)malloc(cap);
  if (!buf) abort();
  size_t n = 0;
  for (;;) {
    if (n == cap) {
      if (cap >= CORE_SECURE_V2_MAX_BYTES) {
        uint8_t extra = 0;
        ssize_t er;
        do er = read(fd, &extra, 1);
        while (er < 0 && errno == EINTR);
        if (er == 0) break;
        volatile uint8_t *w = buf;
        for (size_t i = 0; i < n; i++) w[i] = 0;
        free(buf);
        close(fd);
        return NULL;
      }
      size_t next_cap = cap * 2;
      if (next_cap > CORE_SECURE_V2_MAX_BYTES) next_cap = CORE_SECURE_V2_MAX_BYTES;
      uint8_t *grown = (uint8_t *)malloc(next_cap);
      if (!grown) abort();
      if (n) memcpy(grown, buf, n);
      volatile uint8_t *w = buf;
      for (size_t i = 0; i < n; i++) w[i] = 0;
      free(buf);
      buf = grown;
      cap = next_cap;
    }
    ssize_t r = read(fd, buf + n, cap - n);
    if (r < 0 && errno == EINTR) continue;
    if (r < 0) {
      volatile uint8_t *w = buf;
      for (size_t i = 0; i < n; i++) w[i] = 0;
      free(buf);
      close(fd);
      return NULL;
    }
    if (r == 0) break;
    n += (size_t)r;
  }
  close(fd);
  if (out_status_or_len) *out_status_or_len = (int64_t)n;
  return buf;
}

static inline int32_t cs_v2_write_impl(const char *path, int64_t path_len, const uint8_t *bytes, int64_t len) {
  if (len < 0 || (uint64_t)len > CORE_SECURE_V2_MAX_BYTES) return -1;
  if (len > 0 && !bytes) return -1;
  char *p = cs_v2_dup(path, path_len);
  if (!p) return -1;
  char *parent = cs_v2_parent_of(p);
  if (cs_v2_mkdirs_0700(parent) != 0) {
    free(parent);
    free(p);
    return -1;
  }
  size_t pn = strlen(p);
  char *tmp = (char *)malloc(pn + 5);
  if (!tmp) abort();
  memcpy(tmp, p, pn);
  memcpy(tmp + pn, ".new", 5);
  int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC
#ifdef O_NOFOLLOW
                         | O_NOFOLLOW
#endif
                ,
                0600);
  int saved = fd < 0 ? errno : 0;
  if (fd >= 0) {
    struct stat st;
    if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) saved = EINVAL;
    else if (fchmod(fd, 0600) != 0) saved = errno;
  }
  size_t total = (size_t)len;
  for (size_t put = 0; !saved && put < total;) {
    ssize_t w = write(fd, bytes + put, total - put);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) saved = w < 0 ? errno : EIO;
    else put += (size_t)w;
  }
  if (fd >= 0) {
    if (!saved && CORE_SECURE_FSYNC(fd) != 0) saved = errno;
    if (close(fd) != 0 && !saved) saved = errno;
  }
  if (!saved && rename(tmp, p) != 0) saved = errno;
  if (!saved) saved = cs_v2_sync_dir(parent);
  if (saved) (void)unlink(tmp);
  free(tmp);
  free(parent);
  free(p);
  return saved == 0 ? 0 : -1;
}

static inline int32_t cs_v2_remove_impl(const char *path, int64_t path_len) {
  char *p = cs_v2_dup(path, path_len);
  if (!p) return -1;
  if (unlink(p) != 0 && errno != ENOENT) {
    free(p);
    return -1;
  }
  char *parent = cs_v2_parent_of(p);
  int e = cs_v2_sync_dir(parent);
  free(parent);
  free(p);
  return (e == 0 || e == ENOENT) ? 0 : -1;
}

static inline int32_t cs_v2_dir_nonempty_impl(const char *path, int64_t path_len) {
  char *p = cs_v2_dup(path, path_len);
  if (!p) return -1;
  DIR *d = opendir(p);
  free(p);
  if (!d) return (errno == ENOENT || errno == ENOTDIR) ? 0 : -1;
  int32_t nonempty = 0;
  errno = 0;
  for (;;) {
    struct dirent *ent = readdir(d);
    if (!ent) {
      if (errno != 0) nonempty = -1;
      break;
    }
    if (strcmp(ent->d_name, ".") != 0 && strcmp(ent->d_name, "..") != 0) {
      nonempty = 1;
      break;
    }
  }
  closedir(d);
  return nonempty;
}

static inline int32_t cs_v2_same_file_impl(const char *a, int64_t a_len, const char *b, int64_t b_len) {
  char *pa = cs_v2_dup(a, a_len);
  char *pb = cs_v2_dup(b, b_len);
  if (!pa || !pb) {
    free(pa);
    free(pb);
    return -1;
  }
  struct stat sa, sb;
  int ra = stat(pa, &sa);
  int ea = ra != 0 ? errno : 0;
  int rb = stat(pb, &sb);
  int eb = rb != 0 ? errno : 0;
  free(pa);
  free(pb);
  if (ra != 0 || rb != 0) {
    int miss_a = (ra != 0) && (ea == ENOENT || ea == ENOTDIR);
    int miss_b = (rb != 0) && (eb == ENOENT || eb == ENOTDIR);
    return (miss_a || miss_b) ? 0 : -1;
  }
  return (sa.st_dev == sb.st_dev && sa.st_ino == sb.st_ino) ? 1 : 0;
}

// Scan `<dir>/secure` (and `<dir>/secure/v2` if present):
// Bit 1: any real legacy entry in `<dir>/secure` (excludes `.`, `..`, `v2`, `.no-legacy`, `.no-legacy.new`).
// Bit 2: any `.kr` marker in `<dir>/secure`.
// Bit 4: `.no-legacy.new` residue in `<dir>/secure`.
// Bit 8: any real entry in `<dir>/secure/v2` other than `install.new`.
// Bit 16: `install.new` residue in `<dir>/secure/v2`.
// Returns -1 on directory error.
static inline int32_t cs_v2_secure_scan_impl(const char *dir, int64_t dir_len) {
  char *p = cs_v2_dup(dir, dir_len);
  if (!p) return -1;
  size_t pn = strlen(p);
  char *sdir = (char *)malloc(pn + 11);
  if (!sdir) abort();
  memcpy(sdir, p, pn);
  memcpy(sdir + pn, "/secure", 8);
  int32_t flags = 0;
  DIR *d = opendir(sdir);
  if (!d) {
    if (errno != ENOENT && errno != ENOTDIR) {
      free(sdir);
      free(p);
      return -1;
    }
  } else {
    errno = 0;
    for (;;) {
      struct dirent *ent = readdir(d);
      if (!ent) {
        if (errno != 0) flags = -1;
        break;
      }
      const char *name = ent->d_name;
      if (strcmp(name, ".") == 0 || strcmp(name, "..") == 0 ||
          strcmp(name, "v2") == 0 || strcmp(name, ".no-legacy") == 0) {
        continue;
      }
      if (strcmp(name, ".no-legacy.new") == 0) {
        flags |= 4;
        continue;
      }
      flags |= 1;
      size_t nl = strlen(name);
      if (nl >= 3 && strcmp(name + nl - 3, ".kr") == 0) flags |= 2;
    }
    closedir(d);
    if (flags < 0) {
      free(sdir);
      free(p);
      return -1;
    }
  }
  memcpy(sdir, p, pn);
  memcpy(sdir + pn, "/secure/v2", 11);
  free(p);
  d = opendir(sdir);
  free(sdir);
  if (!d) return (errno == ENOENT || errno == ENOTDIR) ? flags : -1;
  errno = 0;
  for (;;) {
    struct dirent *ent = readdir(d);
    if (!ent) {
      if (errno != 0) flags = -1;
      break;
    }
    const char *name = ent->d_name;
    if (strcmp(name, ".") == 0 || strcmp(name, "..") == 0) continue;
    if (strcmp(name, "install.new") == 0) {
      flags |= 16;
      continue;
    }
    flags |= 8;
  }
  closedir(d);
  return flags;
}

#endif

static inline char *cs_v2_kek_file_path(const char *data_dir) {
  static const char suffix[] = "/secure/v2/kek.file";
  size_t n = strlen(data_dir);
  char *p = (char *)malloc(n + sizeof(suffix));
  if (!p) abort();
  memcpy(p, data_dir, n);
  memcpy(p + n, suffix, sizeof(suffix));
  return p;
}

#endif
