// mbc's few needs from the system: files read and written whole as bytes (paths as UTF-8 bytes), a directory's
// names, a file removed or renamed, an environment variable, and the process ended with a status.
#if !defined(_WIN32) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE // (memmem)
#endif
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#if defined(_WIN32)
#include <direct.h>
#include <io.h>
#include <windows.h>
#else
#include <dirent.h>
#include <unistd.h>
#include <time.h>
#endif
#if defined(__APPLE__)
#include <CommonCrypto/CommonDigest.h>
#include <sys/clonefile.h>
#elif defined(__x86_64__) || defined(_M_X64)
#include <immintrin.h>
#if defined(_MSC_VER)
#include <intrin.h>
#else
#include <cpuid.h>
#endif
#endif
#include "moonbit.h"

// Bound the cache publication wait without consuming a compiler core.
void mbc_wait_short(void) {
#if defined(_WIN32)
  Sleep(100);
#else
  struct timespec delay = {0, 100000000};
  nanosleep(&delay, NULL);
#endif
}

// a path given as bytes (UTF-8), NUL-terminated; the caller frees it
static char *cpath(moonbit_bytes_t p) {
  int32_t n = Moonbit_array_length(p);
  char *s = malloc((size_t)n + 1);
  memcpy(s, p, (size_t)n);
  s[n] = 0;
  return s;
}

static moonbit_bytes_t bytes_of(const char *s, size_t n) {
  moonbit_bytes_t out = n > 0 ? moonbit_make_bytes_raw((int32_t)n) : moonbit_make_bytes(0, 0);
  if (n > 0) memcpy(out, s, n);
  return out;
}

// the file's bytes; its length -1 (an empty Bytes, `ok` 0) when it cannot be read
int32_t mbc_file_ok;

moonbit_bytes_t mbc_read_file(moonbit_bytes_t path) {
  char *p = cpath(path);
  FILE *f = fopen(p, "rb");
  free(p);
  mbc_file_ok = 0;
  if (!f) return moonbit_make_bytes(0, 0);
  fseek(f, 0, SEEK_END);
  long n = ftell(f);
  fseek(f, 0, SEEK_SET);
  if (n < 0) {
    fclose(f);
    return moonbit_make_bytes(0, 0);
  }
  moonbit_bytes_t out = n > 0 ? moonbit_make_bytes_raw((int32_t)n) : moonbit_make_bytes(0, 0);
  size_t got = n > 0 ? fread(out, 1, (size_t)n, f) : 0;
  fclose(f);
  if ((long)got != n) return moonbit_make_bytes(0, 0);
  mbc_file_ok = 1;
  return out;
}

int32_t mbc_read_ok(void) { return mbc_file_ok; }

// why the last write or rename that failed did (errno, taken before free() or fclose() can change it): what
// `cannot write` says, so a disk full (ENOSPC) or a directory taken away is told by the failure itself
static int mbc_errno;

int32_t mbc_write_file(moonbit_bytes_t path, moonbit_bytes_t data) {
  char *p = cpath(path);
  FILE *f = fopen(p, "wb");
  int e = errno;
  free(p);
  if (!f) {
    mbc_errno = e;
    return 0;
  }
  int32_t n = Moonbit_array_length(data);
  size_t put = fwrite(data, 1, (size_t)n, f);
  e = (int32_t)put == n ? 0 : errno;
  if (fclose(f) != 0 && e == 0) e = errno;
  if ((int32_t)put != n || e != 0) {
    mbc_errno = e != 0 ? e : EIO;
    return 0;
  }
  return 1;
}

// the reason the last failed write or rename gave, as the system words it
moonbit_bytes_t mbc_last_error(void) {
  const char *s = mbc_errno != 0 ? strerror(mbc_errno) : "unknown error";
  return bytes_of(s, strlen(s));
}

int32_t mbc_rename(moonbit_bytes_t from, moonbit_bytes_t to) {
  char *a = cpath(from), *b = cpath(to);
#if defined(_WIN32)
  int r = MoveFileExA(a, b, MOVEFILE_REPLACE_EXISTING) ? 0 : -1;
#else
  int r = rename(a, b);
#endif
  int e = errno;
  free(a);
  free(b);
  if (r != 0) mbc_errno = e;
  return r == 0;
}

int32_t mbc_remove(moonbit_bytes_t path) {
  char *p = cpath(path);
  int r = remove(p);
  free(p);
  return r == 0;
}

int32_t mbc_mkdir(moonbit_bytes_t path) {
  // (and the directories it is in, as os.makedirs)
  char *p = cpath(path);
  for (char *q = p + 1; *q; q++) {
    if (*q == '/' || *q == '\\') {
      char c = *q;
      *q = 0;
#if defined(_WIN32)
      _mkdir(p);
#else
      mkdir(p, 0777);
#endif
      *q = c;
    }
  }
#if defined(_WIN32)
  int r = _mkdir(p);
#else
  int r = mkdir(p, 0777);
#endif
  free(p);
  return r == 0;
}

// the names in a directory (not . and ..), each ended by a NUL, in one Bytes
moonbit_bytes_t mbc_list_dir(moonbit_bytes_t path) {
  char *p = cpath(path);
  size_t cap = 4096, len = 0;
  char *buf = malloc(cap);
#if defined(_WIN32)
  char *pat = malloc(strlen(p) + 3);
  sprintf(pat, "%s\\*", p);
  WIN32_FIND_DATAA fd;
  HANDLE h = FindFirstFileA(pat, &fd);
  free(pat);
  if (h != INVALID_HANDLE_VALUE) {
    do {
      const char *n = fd.cFileName;
#else
  DIR *d = opendir(p);
  struct dirent *e;
  if (d) {
    while ((e = readdir(d))) {
      const char *n = e->d_name;
#endif
      if (strcmp(n, ".") == 0 || strcmp(n, "..") == 0) continue;
      size_t k = strlen(n) + 1;
      while (len + k > cap) buf = realloc(buf, cap *= 2);
      memcpy(buf + len, n, k);
      len += k;
#if defined(_WIN32)
    } while (FindNextFileA(h, &fd));
    FindClose(h);
  }
#else
    }
    closedir(d);
  }
#endif
  free(p);
  moonbit_bytes_t out = bytes_of(buf, len);
  free(buf);
  return out;
}

// an environment variable's value; `set` says whether it was
int32_t mbc_env_set;

moonbit_bytes_t mbc_getenv(moonbit_bytes_t name) {
  char *n = cpath(name);
  const char *v = getenv(n);
  free(n);
  mbc_env_set = v != NULL;
  return v ? bytes_of(v, strlen(v)) : moonbit_make_bytes(0, 0);
}

int32_t mbc_env_was_set(void) { return mbc_env_set; }

int32_t mbc_cpu_count(void) {
#if defined(_WIN32)
  SYSTEM_INFO si;
  GetSystemInfo(&si);
  return (int32_t)si.dwNumberOfProcessors;
#else
  long n = sysconf(_SC_NPROCESSORS_ONLN);
  return n > 0 ? (int32_t)n : 1;
#endif
}

void mbc_write_err(moonbit_bytes_t s) {
  fwrite(s, 1, (size_t)Moonbit_array_length(s), stderr);
  fflush(stderr);
}

void mbc_exit(int32_t code) { exit(code); }

#if !defined(_WIN32)
#include <sys/wait.h>
#endif

int32_t mbc_fork(void) {
#if defined(_WIN32)
  return -1;
#else
  fflush(stdout);
  fflush(stderr);
  return (int32_t)fork();
#endif
}

int32_t mbc_wait_all(void) {
#if defined(_WIN32)
  return 0;
#else
  int st, bad = 0;
  while (wait(&st) > 0) {
    if (!WIFEXITED(st) || WEXITSTATUS(st) != 0) bad = 1;
  }
  return bad;
#endif
}

void mbc_child_exit(int32_t code) {
#if defined(_WIN32)
  exit(code);
#else
  _exit(code);
#endif
}

// ---------------------------------------------------------------- mbc's: processes, files' metadata, locks

#if defined(_WIN32)
#include <sys/utime.h>
#else
#include <fcntl.h>
#include <spawn.h>
#include <sys/file.h>
#include <utime.h>
#include <limits.h>
#if defined(__linux__)
#include <linux/fs.h>
#include <sys/ioctl.h>
#ifndef FICLONE
#define FICLONE _IOW(0x94, 9, int)
#endif
#endif
extern char **environ;
#endif

int32_t mbc_is_windows(void) {
#if defined(_WIN32)
  return 1;
#else
  return 0;
#endif
}

int32_t mbc_is_linux(void) {
#if defined(__linux__)
  return 1;
#else
  return 0;
#endif
}

void mbc_write_out(moonbit_bytes_t s) {
  fwrite(s, 1, (size_t)Moonbit_array_length(s), stdout);
  fflush(stdout);
}

int32_t mbc_setenv(moonbit_bytes_t name, moonbit_bytes_t value) {
  char *n = cpath(name), *v = cpath(value);
#if defined(_WIN32)
  int r = _putenv_s(n, v);
#else
  int r = setenv(n, v, 1);
#endif
  free(n);
  free(v);
  return r == 0;
}

// a file's kind (0 none, 1 file, 2 directory, 3 other), size and mtime in ns, by mbc_stat
static int64_t st_size, st_mtime_ns;

int32_t mbc_stat(moonbit_bytes_t path) {
  char *p = cpath(path);
#if defined(_WIN32)
  struct _stat64 st;
  int r = _stat64(p, &st);
#else
  struct stat st;
  int r = stat(p, &st);
#endif
  free(p);
  if (r != 0) return 0;
  st_size = (int64_t)st.st_size;
#if defined(__APPLE__)
  st_mtime_ns = (int64_t)st.st_mtimespec.tv_sec * 1000000000 + st.st_mtimespec.tv_nsec;
#elif defined(_WIN32)
  st_mtime_ns = (int64_t)st.st_mtime * 1000000000;
#else
  st_mtime_ns = (int64_t)st.st_mtim.tv_sec * 1000000000 + st.st_mtim.tv_nsec;
#endif
  if ((st.st_mode & S_IFMT) == S_IFREG) return 1;
  if ((st.st_mode & S_IFMT) == S_IFDIR) return 2;
  return 3;
}

int64_t mbc_stat_size(void) { return st_size; }
int64_t mbc_stat_mtime(void) { return st_mtime_ns; }

// (a file's or a directory's: Windows' _utime opens what it touches as a file, and a directory then is not touched,
// so MBC_STORE's units taken from it were pruned as unused)
int32_t mbc_touch(moonbit_bytes_t path) {
  char *p = cpath(path);
#if defined(_WIN32)
  int r = -1;
  HANDLE h = CreateFileA(p, FILE_WRITE_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                         OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
  if (h != INVALID_HANDLE_VALUE) {
    FILETIME t;
    GetSystemTimeAsFileTime(&t);
    if (SetFileTime(h, NULL, &t, &t)) r = 0;
    CloseHandle(h);
  }
#else
  int r = utime(p, NULL);
#endif
  free(p);
  return r == 0;
}

#if !defined(_WIN32)
static int mbc_stream_fds(int sfd, int dfd) {
  uint8_t buf[65536];
  for (;;) {
    ssize_t nr = read(sfd, buf, sizeof buf);
    if (nr < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (nr == 0) return 0;
    ssize_t off = 0;
    while (off < nr) {
      ssize_t nw = write(dfd, buf + off, (size_t)(nr - off));
      if (nw < 0) {
        if (errno == EINTR) continue;
        return -1;
      }
      off += nw;
    }
  }
}
#endif

// Copies `from` to `to` using CoW cloning when supported on the same volume (APFS clonefile, Linux FICLONE),
// falling back to 64 KiB streaming copy without loading the whole file into the MoonBit heap.
int32_t mbc_copy_file(moonbit_bytes_t from, moonbit_bytes_t to) {
  char *a = cpath(from), *b = cpath(to);
#if defined(_WIN32)
  struct _stat64 ss, ds;
  if (_stat64(a, &ss) != 0) {
    mbc_errno = errno;
    free(a);
    free(b);
    return 0;
  }
  if ((ss.st_mode & S_IFMT) != S_IFREG) {
    mbc_errno = (ss.st_mode & S_IFMT) == S_IFDIR ? EISDIR : EINVAL;
    free(a);
    free(b);
    return 0;
  }
  if (_stat64(b, &ds) == 0 && (ds.st_mode & S_IFMT) == S_IFDIR) {
    mbc_errno = EISDIR;
    free(a);
    free(b);
    return 0;
  }
  HANDLE ha = CreateFileA(a, 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
                          FILE_ATTRIBUTE_NORMAL, NULL);
  if (ha != INVALID_HANDLE_VALUE) {
    HANDLE hb = CreateFileA(b, 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
                            FILE_ATTRIBUTE_NORMAL, NULL);
    if (hb != INVALID_HANDLE_VALUE) {
      BY_HANDLE_FILE_INFORMATION ia, ib;
      int same = GetFileInformationByHandle(ha, &ia) && GetFileInformationByHandle(hb, &ib) &&
                 ia.dwVolumeSerialNumber == ib.dwVolumeSerialNumber && ia.nFileIndexHigh == ib.nFileIndexHigh &&
                 ia.nFileIndexLow == ib.nFileIndexLow;
      CloseHandle(hb);
      if (same) {
        CloseHandle(ha);
        _utime(b, NULL);
        free(a);
        free(b);
        return 1;
      }
    }
    CloseHandle(ha);
  }
  if (!CopyFileA(a, b, FALSE)) {
    DWORD gle = GetLastError();
    mbc_errno = (gle == ERROR_FILE_NOT_FOUND || gle == ERROR_PATH_NOT_FOUND) ? ENOENT
              : gle == ERROR_ACCESS_DENIED                                   ? EACCES
              : (gle == ERROR_DISK_FULL || gle == ERROR_HANDLE_DISK_FULL)    ? ENOSPC
                                                                             : EIO;
    free(a);
    free(b);
    return 0;
  }
  _utime(b, NULL);
  free(a);
  free(b);
  return 1;
#else
  struct stat ss, ds;
  if (stat(a, &ss) != 0) {
    mbc_errno = errno;
    free(a);
    free(b);
    return 0;
  }
  if (!S_ISREG(ss.st_mode)) {
    mbc_errno = S_ISDIR(ss.st_mode) ? EISDIR : EINVAL;
    free(a);
    free(b);
    return 0;
  }
  int dst_exists = (lstat(b, &ds) == 0);
  if (!dst_exists && errno != ENOENT) {
    mbc_errno = errno;
    free(a);
    free(b);
    return 0;
  }
  if (dst_exists && S_ISDIR(ds.st_mode)) {
    mbc_errno = EISDIR;
    free(a);
    free(b);
    return 0;
  }
  mode_t fmode = (ss.st_mode & 0777) | 0600;

#if defined(__APPLE__)
  if (!dst_exists) {
    if (clonefile(a, b, 0) == 0) {
      (void)utime(b, NULL);
      if ((ss.st_mode & 0600) != 0600) (void)chmod(b, fmode);
      free(a);
      free(b);
      return 1;
    }
    int ce = errno;
    if (ce != EEXIST && ce != EXDEV && ce != ENOTSUP && ce != EOPNOTSUPP && ce != EINVAL && ce != ENOSYS) {
      mbc_errno = ce;
      free(a);
      free(b);
      return 0;
    }
  }
#else
  int sfd = open(a, O_RDONLY | O_CLOEXEC);
  if (sfd < 0) {
    mbc_errno = errno;
    free(a);
    free(b);
    return 0;
  }
  if (!dst_exists) {
    int dfd = open(b, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, fmode);
    if (dfd >= 0) {
      (void)fchmod(dfd, fmode);
      int ok = 0;
#if defined(__linux__)
      if (ioctl(dfd, FICLONE, sfd) == 0) ok = 1;
#endif
      if (!ok && mbc_stream_fds(sfd, dfd) == 0) ok = 1;
      int e = ok ? 0 : errno;
      if (close(dfd) != 0 && e == 0) {
        e = errno;
        ok = 0;
      }
      close(sfd);
      if (!ok) {
        unlink(b);
        mbc_errno = e != 0 ? e : EIO;
      }
      free(a);
      free(b);
      return ok;
    }
    if (errno != EEXIST) {
      int e = errno;
      close(sfd);
      mbc_errno = e;
      free(a);
      free(b);
      return 0;
    }
  }
#endif

  // Destination exists (or raced EEXIST, or macOS clonefile fell back): stage into a sibling temp file and rename
  // atomically so self-copies, symlinks, and interrupted writes never corrupt `to`.
  static uint32_t cow_seq;
  const char *slash = strrchr(b, '/');
  size_t dir_len = slash != NULL ? (size_t)(slash - b) + 1 : 0;
  size_t tmp_cap = dir_len + 64;
  char *tmp = malloc(tmp_cap);
  if (!tmp) {
#if !defined(__APPLE__)
    close(sfd);
#endif
    mbc_errno = ENOMEM;
    free(a);
    free(b);
    return 0;
  }

#if defined(__APPLE__)
  int cloned = 0, fallback = 0;
  for (int attempt = 0; attempt < 16; attempt++) {
    snprintf(tmp, tmp_cap, "%.*s.mbccow.%ld.%u", (int)dir_len, b, (long)getpid(), ++cow_seq);
    if (clonefile(a, tmp, 0) == 0) {
      cloned = 1;
      break;
    }
    int ce = errno;
    if (ce == EEXIST) continue;
    if (ce == EXDEV || ce == ENOTSUP || ce == EOPNOTSUPP || ce == EINVAL || ce == ENOSYS) {
      fallback = 1;
      break;
    }
    mbc_errno = ce;
    free(tmp);
    free(a);
    free(b);
    return 0;
  }
  if (cloned) {
    (void)utime(tmp, NULL);
    if ((ss.st_mode & 0600) != 0600) (void)chmod(tmp, fmode);
    if (rename(tmp, b) != 0) {
      int re = errno;
      unlink(tmp);
      mbc_errno = re;
      free(tmp);
      free(a);
      free(b);
      return 0;
    }
    free(tmp);
    free(a);
    free(b);
    return 1;
  }
  if (!fallback) {
    mbc_errno = EEXIST;
    free(tmp);
    free(a);
    free(b);
    return 0;
  }
  int sfd = open(a, O_RDONLY | O_CLOEXEC);
  if (sfd < 0) {
    mbc_errno = errno;
    free(tmp);
    free(a);
    free(b);
    return 0;
  }
#endif

  int dfd = -1;
  for (int attempt = 0; attempt < 16; attempt++) {
    snprintf(tmp, tmp_cap, "%.*s.mbccow.%ld.%u", (int)dir_len, b, (long)getpid(), ++cow_seq);
    dfd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, fmode);
    if (dfd >= 0) break;
    if (errno != EEXIST) {
      int de = errno;
      close(sfd);
      mbc_errno = de;
      free(tmp);
      free(a);
      free(b);
      return 0;
    }
  }
  if (dfd < 0) {
    close(sfd);
    mbc_errno = EEXIST;
    free(tmp);
    free(a);
    free(b);
    return 0;
  }
  (void)fchmod(dfd, fmode);
  int ok = 0;
#if defined(__linux__)
  if (ioctl(dfd, FICLONE, sfd) == 0) ok = 1;
#endif
  if (!ok && mbc_stream_fds(sfd, dfd) == 0) ok = 1;
  int e = ok ? 0 : errno;
  if (close(dfd) != 0 && e == 0) {
    e = errno;
    ok = 0;
  }
  close(sfd);
  if (!ok) {
    unlink(tmp);
    mbc_errno = e != 0 ? e : EIO;
    free(tmp);
    free(a);
    free(b);
    return 0;
  }
  if (rename(tmp, b) != 0) {
    int re = errno;
    unlink(tmp);
    mbc_errno = re;
    free(tmp);
    free(a);
    free(b);
    return 0;
  }
  free(tmp);
  free(a);
  free(b);
  return 1;
#endif
}

int32_t mbc_rmdir(moonbit_bytes_t path) {
  char *p = cpath(path);
#if defined(_WIN32)
  int r = _rmdir(p);
#else
  int r = rmdir(p);
#endif
  free(p);
  return r == 0;
}

int32_t mbc_symlink(moonbit_bytes_t target, moonbit_bytes_t link) {
#if defined(_WIN32)
  return 0;
#else
  char *t = cpath(target), *l = cpath(link);
  int r = symlink(t, l);
  free(t);
  free(l);
  return r == 0;
#endif
}

int32_t mbc_chmod(moonbit_bytes_t path, int32_t mode) {
#if defined(_WIN32)
  return 1;
#else
  char *p = cpath(path);
  int r = chmod(p, (mode_t)mode);
  free(p);
  return r == 0;
#endif
}

int32_t mbc_executable(moonbit_bytes_t path) {
#if defined(_WIN32)
  return 1;
#else
  char *p = cpath(path);
  int r = access(p, X_OK);
  free(p);
  return r == 0;
#endif
}

moonbit_bytes_t mbc_getcwd(void) {
  char buf[4096];
#if defined(_WIN32)
  if (!_getcwd(buf, sizeof buf)) buf[0] = 0;
#else
  if (!getcwd(buf, sizeof buf)) buf[0] = 0;
#endif
  return bytes_of(buf, strlen(buf));
}

moonbit_bytes_t mbc_realpath(moonbit_bytes_t path) {
  char *p = cpath(path);
#if defined(_WIN32)
  char *r = _fullpath(NULL, p, 0);
#else
  char *r = realpath(p, NULL);
#endif
  free(p);
  if (!r) return moonbit_make_bytes(0, 0);
  moonbit_bytes_t out = bytes_of(r, strlen(r));
  free(r);
  return out;
}

int32_t mbc_getpid(void) {
#if defined(_WIN32)
  return (int32_t)GetCurrentProcessId();
#else
  return (int32_t)getpid();
#endif
}

// an exclusive lock on a file (made if it is not there), the system's to let go when its holder ends however it
// ends (flock): its handle, -1 when another holds it (wait 0) or it cannot be had; Windows: no lock, 0
int32_t mbc_lock(moonbit_bytes_t path, int32_t wait) {
#if defined(_WIN32)
  return 0;
#else
  char *p = cpath(path);
  int fd = open(p, O_WRONLY | O_CREAT | O_APPEND, 0666);
  free(p);
  if (fd < 0) return -1;
  if (flock(fd, LOCK_EX | (wait ? 0 : LOCK_NB)) != 0) {
    close(fd);
    return -1;
  }
  return fd;
#endif
}

void mbc_unlock(int32_t fd) {
#if !defined(_WIN32)
  if (fd > 0) {
    flock(fd, LOCK_UN);
    close(fd);
  }
#endif
}

// processes: started with mbc_spawn (argv as NUL-ended words; on Windows the command line), their output into a
// file (or this one's when out is empty); mbc_wait_any answers the slot of one that ended, mbc_status its exit code.
// A slot is free again only when mbc_release says its end was taken: one that ended while another was waited for is
// not given to the next process (its end was a job's still)
#define MBC_SLOTS 256
#if defined(_WIN32)
static HANDLE slots[MBC_SLOTS];
#else
static pid_t slots[MBC_SLOTS];
#endif
static int32_t slot_used[MBC_SLOTS]; // 0 free, 1 running, 2 ended (its end not yet taken)
static int32_t last_status;

int32_t mbc_spawn(moonbit_bytes_t words, moonbit_bytes_t cmdline, moonbit_bytes_t out) {
  int32_t s = -1;
  for (int32_t i = 0; i < MBC_SLOTS; i++)
    if (!slot_used[i]) {
      s = i;
      break;
    }
  if (s < 0) return -1;
#if defined(_WIN32)
  (void)words;
  char *cl = cpath(cmdline);
  STARTUPINFOA si;
  PROCESS_INFORMATION pi;
  memset(&si, 0, sizeof si);
  si.cb = sizeof si;
  HANDLE f = INVALID_HANDLE_VALUE;
  if (Moonbit_array_length(out) > 0) {
    char *o = cpath(out);
    SECURITY_ATTRIBUTES sa = {sizeof sa, NULL, TRUE};
    f = CreateFileA(o, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    free(o);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    si.hStdOutput = f;
    si.hStdError = f;
  }
  BOOL ok = CreateProcessA(NULL, cl, NULL, NULL, TRUE, 0, NULL, NULL, &si, &pi);
  DWORD error = ok ? 0 : GetLastError();
  free(cl);
  if (f != INVALID_HANDLE_VALUE) CloseHandle(f);
  if (!ok) {
    fprintf(stderr, "mbc: CreateProcess failed (%lu), command length %d\n", (unsigned long)error,
            (int)Moonbit_array_length(cmdline));
    return -1;
  }
  CloseHandle(pi.hThread);
  slots[s] = pi.hProcess;
#else
  (void)cmdline;
  int32_t n = Moonbit_array_length(words);
  int argc = 0;
  for (int32_t i = 0; i < n; i++)
    if (words[i] == 0) argc++;
  char **argv = calloc((size_t)argc + 1, sizeof(char *));
  char *buf = malloc((size_t)n + 1);
  memcpy(buf, words, (size_t)n);
  buf[n] = 0;
  int k = 0;
  for (int32_t i = 0; i < n; i++) {
    if (i == 0 || words[i - 1] == 0) argv[k++] = buf + i;
  }
  argv[argc] = NULL;
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  char *o = NULL;
  if (Moonbit_array_length(out) > 0) {
    o = cpath(out);
    posix_spawn_file_actions_addopen(&fa, 1, o, O_WRONLY | O_CREAT | O_TRUNC, 0666);
    posix_spawn_file_actions_adddup2(&fa, 1, 2);
  }
  pid_t pid;
  int r = posix_spawnp(&pid, argv[0], &fa, NULL, argv, environ);
  posix_spawn_file_actions_destroy(&fa);
  free(o);
  free(argv);
  free(buf);
  if (r != 0) return -1;
  slots[s] = pid;
#endif
  slot_used[s] = 1;
  return s;
}

int32_t mbc_wait_any(void) {
#if defined(_WIN32)
  HANDLE hs[MAXIMUM_WAIT_OBJECTS];
  int32_t ids[MAXIMUM_WAIT_OBJECTS];
  int n = 0;
  for (int32_t i = 0; i < MBC_SLOTS && n < MAXIMUM_WAIT_OBJECTS; i++)
    if (slot_used[i] == 1) {
      hs[n] = slots[i];
      ids[n++] = i;
    }
  if (n == 0) return -1;
  DWORD w = WaitForMultipleObjects((DWORD)n, hs, FALSE, INFINITE);
  if (w >= WAIT_OBJECT_0 + (DWORD)n) return -1;
  int32_t s = ids[w - WAIT_OBJECT_0];
  DWORD code = 1;
  GetExitCodeProcess(slots[s], &code);
  CloseHandle(slots[s]);
  last_status = (int32_t)code;
  slot_used[s] = 2;
  return s;
#else
  for (;;) {
    int st;
    pid_t p = wait(&st);
    if (p < 0) return -1;
    for (int32_t i = 0; i < MBC_SLOTS; i++)
      if (slot_used[i] == 1 && slots[i] == p) {
        slot_used[i] = 2;
        last_status = WIFEXITED(st) ? WEXITSTATUS(st) : 128 + (WIFSIGNALED(st) ? WTERMSIG(st) : 0);
        return i;
      }
  }
#endif
}

int32_t mbc_status(void) { return last_status; }

void mbc_release(int32_t s) {
  if (s >= 0 && s < MBC_SLOTS) slot_used[s] = 0;
}

int32_t mbc_append(moonbit_bytes_t path, moonbit_bytes_t data) {
  char *p = cpath(path);
  FILE *f = fopen(p, "ab");
  free(p);
  if (!f) return 0;
  size_t n = (size_t)Moonbit_array_length(data);
  int ok = fwrite(data, 1, n, f) == n;
  return fclose(f) == 0 && ok;
}

int32_t mbc_chdir(moonbit_bytes_t path) {
  char *p = cpath(path);
#if defined(_WIN32)
  int r = _chdir(p);
#else
  int r = chdir(p);
#endif
  free(p);
  return r == 0;
}
// Bytes searched as libc searches them (find and find_byte in util.mbt: a C text of half a gigabyte, searched many
// times over)
int32_t mbc_find_byte(moonbit_bytes_t t, int32_t from, int32_t end, int32_t c) {
  if (from >= end) return -1;
  const uint8_t *p = memchr(t + from, c, (size_t)(end - from));
  return p == NULL ? -1 : (int32_t)(p - t);
}

int32_t mbc_find(moonbit_bytes_t t, int32_t from, int32_t end, moonbit_bytes_t s) {
  size_t m = (size_t)Moonbit_array_length(s);
  if (m == 0) return from <= end ? from : -1;
  if (from < 0 || end - from < (int32_t)m) return -1;
#if defined(__GLIBC__) || defined(__APPLE__) || defined(__FreeBSD__) || defined(__ANDROID__)
  const uint8_t *p = memmem(t + from, (size_t)(end - from), s, m);
  return p == NULL ? -1 : (int32_t)(p - t);
#else
  const uint8_t *q = t + from, *last = t + end - m;
  while (q <= last) {
    q = memchr(q, s[0], (size_t)(last - q) + 1);
    if (q == NULL) return -1;
    if (memcmp(q, s, m) == 0) return (int32_t)(q - t);
    q++;
  }
  return -1;
#endif
}

// What csplit's scans do to every byte of the C (scan.mbt says what each is; these do it as they do): a byte at a
// time in MoonBit, its view's bounds checked at each, was most of their time.

// FNV-1a of t[s:e] as util.mbt's hash_range has it (Int's wrapping multiply, an arithmetic shift)
int32_t mbc_hash(moonbit_bytes_t t, int32_t s, int32_t e) {
  uint32_t u = 0x811c9dc5u;
  for (int32_t i = s; i < e; i++) u = (u ^ t[i]) * 0x01000193u;
  int32_t h = (int32_t)u;
  return h ^ (h >> 15);
}

static uint8_t ident_tab[256];

static void ident_tab_init(void) {
  if (ident_tab['_']) return;
  for (int c = 'a'; c <= 'z'; c++) ident_tab[c] = 1;
  for (int c = 'A'; c <= 'Z'; c++) ident_tab[c] = 1;
  for (int c = '0'; c <= '9'; c++) ident_tab[c] = 1;
  ident_tab['$'] = 1;
  ident_tab['_'] = 1;
}

// the end of the run of identifier characters ([A-Za-z0-9_$]) in t[i:end]
int32_t mbc_ident_end(moonbit_bytes_t t, int32_t i, int32_t end) {
  ident_tab_init();
  while (i < end && ident_tab[t[i]]) i++;
  return i;
}

// k[ks:ks + n] is t[s:s + n]
int32_t mbc_same(uint8_t *k, int32_t ks, moonbit_bytes_t t, int32_t s, int32_t n) {
  if (n <= 0) return 1;
  return memcmp(k + ks, t + s, (size_t)n) == 0;
}

// len() of the text Python decoded t[s:e] to (util.mbt's clen: the bytes that do not continue a character)
int32_t mbc_clen(moonbit_bytes_t t, int32_t s, int32_t e) {
  int32_t n = 0;
  int32_t i = s;
  while (i + 8 <= e) {
    uint64_t w;
    memcpy(&w, t + i, 8);
    if ((w & 0x8080808080808080ULL) == 0) {
      n += 8;
      i += 8;
      continue;
    }
    for (int k = 0; k < 8; k++) n += (t[i + k] & 0xC0) != 0x80;
    i += 8;
  }
  for (; i < e; i++) n += (t[i] & 0xC0) != 0x80;
  return n;
}

// scan.mbt's line_starts of t, into `all` (empty: only counted): where each line starts (str.splitlines(keepends=True)'s
// line breaks), and the text's end last; how many
int32_t mbc_line_starts(moonbit_bytes_t t, int32_t *all) {
  int32_t *out = Moonbit_array_length(all) > 0 ? all : NULL;
  int32_t n = Moonbit_array_length(t), k = 0, last = 0;
  if (out) out[k] = 0;
  k++;
  int32_t i = 0;
  while (i < n) {
    uint8_t c = t[i];
    int32_t e = -1;
    if (c > 0x1e && c != 0xc2 && c != 0xe2) {
      i++;
      continue;
    }
    if (c == '\n' || c == 0x0b || c == 0x0c || c == 0x1c || c == 0x1d || c == 0x1e) e = i + 1;
    else if (c == '\r') e = i + 1 < n && t[i + 1] == '\n' ? i + 2 : i + 1;
    else if (c == 0xc2 && i + 1 < n && t[i + 1] == 0x85) e = i + 2;
    else if (c == 0xe2 && i + 2 < n && t[i + 1] == 0x80 && (t[i + 2] == 0xa8 || t[i + 2] == 0xa9)) e = i + 3;
    if (e >= 0) {
      if (out) out[k] = e;
      k++;
      last = e;
      i = e;
    } else {
      i++;
    }
  }
  if (last != n) {
    if (out) out[k] = n;
    k++;
  }
  return k;
}

// scan.mbt's lit_end and blank_end on t[0:n]
static int32_t lit_end(const uint8_t *t, int32_t p, int32_t n) {
  uint8_t q = t[p];
  int32_t k = p + 1;
  while (k < n) {
    uint8_t c = t[k];
    if (c == '\\') {
      if (k + 1 < n) {
        k += 2;
        continue;
      }
      return -1;
    }
    if (c == q) return k + 1;
    if (c == '\n') return -1;
    k++;
  }
  return -1;
}

static int32_t eol_of(const uint8_t *t, int32_t p, int32_t n) {
  const uint8_t *e = p < n ? memchr(t + p, '\n', (size_t)(n - p)) : NULL;
  return e == NULL ? n : (int32_t)(e - t);
}

static int32_t blank_end(const uint8_t *t, int32_t p, int32_t n) {
  uint8_t c = t[p];
  if (c == '/' && p + 1 < n && t[p + 1] == '*') {
    int32_t from = p + 2;
    const uint8_t *e = NULL;
    for (const uint8_t *q = t + from; n - (q - t) >= 2;) {
      q = memchr(q, '*', (size_t)(n - (q - t)) - 1);
      if (q == NULL) break;
      if (q[1] == '/') {
        e = q;
        break;
      }
      q++;
    }
    if (e != NULL) return (int32_t)(e - t) + 2;
  }
  if (c == '/' && p + 1 < n && t[p + 1] == '/') return eol_of(t, p, n);
  if (c == '"' || c == '\'') {
    int32_t q = lit_end(t, p, n);
    if (q >= 0) return q;
  }
  if (p == 0 || t[p - 1] == '\n') {
    int32_t q = p;
    while (q < n && (t[q] == ' ' || t[q] == '\t')) q++;
    if (q < n && t[q] == '#') return eol_of(t, q, n);
  }
  return -1;
}

// scan.mbt's blank of tv[start:start + n] into out (n bytes)
void mbc_blank(moonbit_bytes_t tv, int32_t start, int32_t n, uint8_t *out) {
  if (n <= 0) return;
  const uint8_t *t = tv + start;
  int32_t last = 0, p = 0;
  while (p < n) {
    uint8_t c = t[p];
    if (!(c == '/' || c == '"' || c == '\'' || p == 0 || t[p - 1] == '\n')) {
      p++;
      continue;
    }
    int32_t me = blank_end(t, p, n);
    if (me < 0) {
      p++;
      continue;
    }
    memcpy(out + last, t + last, (size_t)(p - last));
    int32_t a = p, z = me;
    if (c == '"' || c == '\'') {
      // (a literal: its quotes kept)
      out[p] = c;
      out[me - 1] = t[me - 1];
      a = p + 1;
      z = me - 1;
    }
    for (int32_t k = a; k < z; k++) out[k] = t[k] == '\n' ? '\n' : ' ';
    last = me;
    p = me;
  }
  memcpy(out + last, t + last, (size_t)(n - last));
}

// SHA-1 in C (hardware-accelerated via CommonCrypto on Apple; unrolled portable C elsewhere) so hashing hundreds of
// megabytes of generated C and object files neither copies the buffer in MoonBit nor runs a byte-at-a-time loop.
#if defined(__APPLE__)
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
typedef CC_SHA1_CTX mbc_sha1_ctx;
static void mbc_sha1_init(mbc_sha1_ctx *c) { CC_SHA1_Init(c); }
static void mbc_sha1_update(mbc_sha1_ctx *c, const uint8_t *p, size_t n) {
  while (n > 0) {
    CC_LONG chunk = n > 0x40000000u ? 0x40000000u : (CC_LONG)n;
    CC_SHA1_Update(c, p, chunk);
    p += chunk;
    n -= (size_t)chunk;
  }
}
static void mbc_sha1_final(mbc_sha1_ctx *c, uint8_t out[20]) { CC_SHA1_Final(out, c); }
#pragma clang diagnostic pop
#else
typedef struct {
  uint32_t h[5];
  uint64_t bits;
  uint8_t buf[64];
  size_t len;
} mbc_sha1_ctx;

static inline uint32_t mbc_rol32(uint32_t v, unsigned n) {
  return (v << n) | (v >> (32u - n));
}

static void mbc_sha1_block_sw(uint32_t h[5], const uint8_t blk[64]) {
  uint32_t w[80];
  for (int i = 0; i < 16; i++) {
    w[i] = ((uint32_t)blk[i * 4] << 24) | ((uint32_t)blk[i * 4 + 1] << 16) |
           ((uint32_t)blk[i * 4 + 2] << 8) | (uint32_t)blk[i * 4 + 3];
  }
  for (int i = 16; i < 80; i++) {
    w[i] = mbc_rol32(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
  }
  uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
  for (int i = 0; i < 20; i++) {
    uint32_t t = mbc_rol32(a, 5) + ((b & c) | ((~b) & d)) + e + 0x5A827999u + w[i];
    e = d; d = c; c = mbc_rol32(b, 30); b = a; a = t;
  }
  for (int i = 20; i < 40; i++) {
    uint32_t t = mbc_rol32(a, 5) + (b ^ c ^ d) + e + 0x6ED9EBA1u + w[i];
    e = d; d = c; c = mbc_rol32(b, 30); b = a; a = t;
  }
  for (int i = 40; i < 60; i++) {
    uint32_t t = mbc_rol32(a, 5) + ((b & c) | (b & d) | (c & d)) + e + 0x8F1BBCDCu + w[i];
    e = d; d = c; c = mbc_rol32(b, 30); b = a; a = t;
  }
  for (int i = 60; i < 80; i++) {
    uint32_t t = mbc_rol32(a, 5) + (b ^ c ^ d) + e + 0xCA62C1D6u + w[i];
    e = d; d = c; c = mbc_rol32(b, 30); b = a; a = t;
  }
  h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e;
}

#if defined(__x86_64__) || defined(_M_X64)
#if defined(_MSC_VER)
#define MBC_SHANI_ATTR
#else
#define MBC_SHANI_ATTR __attribute__((target("sha,sse4.1,ssse3")))
#endif

static int mbc_has_shani(void) {
  static int cached = -1;
  if (cached >= 0) return cached;
#if defined(_MSC_VER)
  int r1[4] = {0}, r7[4] = {0};
  __cpuid(r1, 1);
  __cpuidex(r7, 7, 0);
  cached = ((r1[2] & (1 << 19)) && (r1[2] & (1 << 9)) && (r7[1] & (1 << 29))) ? 1 : 0;
#else
  unsigned int eax = 0, ebx = 0, ecx = 0, edx = 0;
  int ok = 0;
  if (__get_cpuid(1, &eax, &ebx, &ecx, &edx) && (ecx & (1u << 19)) && (ecx & (1u << 9))) {
    if (__get_cpuid_count(7, 0, &eax, &ebx, &ecx, &edx) && (ebx & (1u << 29))) {
      ok = 1;
    }
  }
  cached = ok;
#endif
  return cached;
}

MBC_SHANI_ATTR static void mbc_sha1_blocks_shani(uint32_t h[5], const uint8_t *p, size_t nblocks) {
  const __m128i shuf = _mm_set_epi64x(0x0001020304050607LL, 0x08090a0b0c0d0e0fLL);
  __m128i abcd = _mm_shuffle_epi32(_mm_loadu_si128((const __m128i *)h), 0x1B);
  __m128i e0 = _mm_set_epi32((int)h[4], 0, 0, 0);
  for (size_t b = 0; b < nblocks; b++, p += 64) {
    const __m128i abcd_save = abcd;
    const __m128i e0_save = e0;
    __m128i msg0 = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i *)(p + 0)), shuf);
    __m128i msg1 = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i *)(p + 16)), shuf);
    __m128i msg2 = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i *)(p + 32)), shuf);
    __m128i msg3 = _mm_shuffle_epi8(_mm_loadu_si128((const __m128i *)(p + 48)), shuf);
    __m128i e1;

    e0 = _mm_add_epi32(e0, msg0);
    e1 = abcd;
    abcd = _mm_sha1rnds4_epu32(abcd, e0, 0);

    e1 = _mm_sha1nexte_epu32(e1, msg1);
    e0 = abcd;
    abcd = _mm_sha1rnds4_epu32(abcd, e1, 0);
    msg0 = _mm_sha1msg1_epu32(msg0, msg1);

    e0 = _mm_sha1nexte_epu32(e0, msg2);
    e1 = abcd;
    abcd = _mm_sha1rnds4_epu32(abcd, e0, 0);
    msg1 = _mm_sha1msg1_epu32(msg1, msg2);
    msg0 = _mm_xor_si128(msg0, msg2);

    e1 = _mm_sha1nexte_epu32(e1, msg3);
    e0 = abcd;
    msg0 = _mm_sha1msg2_epu32(msg0, msg3);
    abcd = _mm_sha1rnds4_epu32(abcd, e1, 0);
    msg2 = _mm_sha1msg1_epu32(msg2, msg3);
    msg1 = _mm_xor_si128(msg1, msg3);

    e0 = _mm_sha1nexte_epu32(e0, msg0);
    e1 = abcd;
    msg1 = _mm_sha1msg2_epu32(msg1, msg0);
    abcd = _mm_sha1rnds4_epu32(abcd, e0, 0);
    msg3 = _mm_sha1msg1_epu32(msg3, msg0);
    msg2 = _mm_xor_si128(msg2, msg0);

    e1 = _mm_sha1nexte_epu32(e1, msg1);
    e0 = abcd;
    msg2 = _mm_sha1msg2_epu32(msg2, msg1);
    abcd = _mm_sha1rnds4_epu32(abcd, e1, 1);
    msg0 = _mm_sha1msg1_epu32(msg0, msg1);
    msg3 = _mm_xor_si128(msg3, msg1);

    e0 = _mm_sha1nexte_epu32(e0, msg2);
    e1 = abcd;
    msg3 = _mm_sha1msg2_epu32(msg3, msg2);
    abcd = _mm_sha1rnds4_epu32(abcd, e0, 1);
    msg1 = _mm_sha1msg1_epu32(msg1, msg2);
    msg0 = _mm_xor_si128(msg0, msg2);

    e1 = _mm_sha1nexte_epu32(e1, msg3);
    e0 = abcd;
    msg0 = _mm_sha1msg2_epu32(msg0, msg3);
    abcd = _mm_sha1rnds4_epu32(abcd, e1, 1);
    msg2 = _mm_sha1msg1_epu32(msg2, msg3);
    msg1 = _mm_xor_si128(msg1, msg3);

    e0 = _mm_sha1nexte_epu32(e0, msg0);
    e1 = abcd;
    msg1 = _mm_sha1msg2_epu32(msg1, msg0);
    abcd = _mm_sha1rnds4_epu32(abcd, e0, 1);
    msg3 = _mm_sha1msg1_epu32(msg3, msg0);
    msg2 = _mm_xor_si128(msg2, msg0);

    e1 = _mm_sha1nexte_epu32(e1, msg1);
    e0 = abcd;
    msg2 = _mm_sha1msg2_epu32(msg2, msg1);
    abcd = _mm_sha1rnds4_epu32(abcd, e1, 1);
    msg0 = _mm_sha1msg1_epu32(msg0, msg1);
    msg3 = _mm_xor_si128(msg3, msg1);

    e0 = _mm_sha1nexte_epu32(e0, msg2);
    e1 = abcd;
    msg3 = _mm_sha1msg2_epu32(msg3, msg2);
    abcd = _mm_sha1rnds4_epu32(abcd, e0, 2);
    msg1 = _mm_sha1msg1_epu32(msg1, msg2);
    msg0 = _mm_xor_si128(msg0, msg2);

    e1 = _mm_sha1nexte_epu32(e1, msg3);
    e0 = abcd;
    msg0 = _mm_sha1msg2_epu32(msg0, msg3);
    abcd = _mm_sha1rnds4_epu32(abcd, e1, 2);
    msg2 = _mm_sha1msg1_epu32(msg2, msg3);
    msg1 = _mm_xor_si128(msg1, msg3);

    e0 = _mm_sha1nexte_epu32(e0, msg0);
    e1 = abcd;
    msg1 = _mm_sha1msg2_epu32(msg1, msg0);
    abcd = _mm_sha1rnds4_epu32(abcd, e0, 2);
    msg3 = _mm_sha1msg1_epu32(msg3, msg0);
    msg2 = _mm_xor_si128(msg2, msg0);

    e1 = _mm_sha1nexte_epu32(e1, msg1);
    e0 = abcd;
    msg2 = _mm_sha1msg2_epu32(msg2, msg1);
    abcd = _mm_sha1rnds4_epu32(abcd, e1, 2);
    msg0 = _mm_sha1msg1_epu32(msg0, msg1);
    msg3 = _mm_xor_si128(msg3, msg1);

    e0 = _mm_sha1nexte_epu32(e0, msg2);
    e1 = abcd;
    msg3 = _mm_sha1msg2_epu32(msg3, msg2);
    abcd = _mm_sha1rnds4_epu32(abcd, e0, 2);
    msg1 = _mm_sha1msg1_epu32(msg1, msg2);
    msg0 = _mm_xor_si128(msg0, msg2);

    e1 = _mm_sha1nexte_epu32(e1, msg3);
    e0 = abcd;
    msg0 = _mm_sha1msg2_epu32(msg0, msg3);
    abcd = _mm_sha1rnds4_epu32(abcd, e1, 3);
    msg2 = _mm_sha1msg1_epu32(msg2, msg3);
    msg1 = _mm_xor_si128(msg1, msg3);

    e0 = _mm_sha1nexte_epu32(e0, msg0);
    e1 = abcd;
    msg1 = _mm_sha1msg2_epu32(msg1, msg0);
    abcd = _mm_sha1rnds4_epu32(abcd, e0, 3);
    msg3 = _mm_sha1msg1_epu32(msg3, msg0);
    msg2 = _mm_xor_si128(msg2, msg0);

    e1 = _mm_sha1nexte_epu32(e1, msg1);
    e0 = abcd;
    msg2 = _mm_sha1msg2_epu32(msg2, msg1);
    abcd = _mm_sha1rnds4_epu32(abcd, e1, 3);
    msg3 = _mm_xor_si128(msg3, msg1);

    e0 = _mm_sha1nexte_epu32(e0, msg2);
    e1 = abcd;
    msg3 = _mm_sha1msg2_epu32(msg3, msg2);
    abcd = _mm_sha1rnds4_epu32(abcd, e0, 3);

    e1 = _mm_sha1nexte_epu32(e1, msg3);
    e0 = abcd;
    abcd = _mm_sha1rnds4_epu32(abcd, e1, 3);

    e0 = _mm_sha1nexte_epu32(e0, e0_save);
    abcd = _mm_add_epi32(abcd, abcd_save);
  }
  _mm_storeu_si128((__m128i *)h, _mm_shuffle_epi32(abcd, 0x1B));
  h[4] = (uint32_t)_mm_extract_epi32(e0, 3);
}
#endif

static void mbc_sha1_blocks(uint32_t h[5], const uint8_t *p, size_t nblocks) {
#if defined(__x86_64__) || defined(_M_X64)
  if (mbc_has_shani()) {
    mbc_sha1_blocks_shani(h, p, nblocks);
    return;
  }
#endif
  for (size_t b = 0; b < nblocks; b++, p += 64) {
    mbc_sha1_block_sw(h, p);
  }
}

static void mbc_sha1_init(mbc_sha1_ctx *c) {
  c->h[0] = 0x67452301u;
  c->h[1] = 0xEFCDAB89u;
  c->h[2] = 0x98BADCFEu;
  c->h[3] = 0x10325476u;
  c->h[4] = 0xC3D2E1F0u;
  c->bits = 0;
  c->len = 0;
}

static void mbc_sha1_update(mbc_sha1_ctx *c, const uint8_t *p, size_t n) {
  c->bits += (uint64_t)n * 8u;
  if (c->len > 0) {
    size_t take = 64u - c->len;
    if (take > n) take = n;
    memcpy(c->buf + c->len, p, take);
    c->len += take;
    p += take;
    n -= take;
    if (c->len == 64u) {
      mbc_sha1_blocks(c->h, c->buf, 1);
      c->len = 0;
    }
  }
  size_t nblocks = n / 64u;
  if (nblocks > 0) {
    mbc_sha1_blocks(c->h, p, nblocks);
    p += nblocks * 64u;
    n -= nblocks * 64u;
  }
  if (n > 0) {
    memcpy(c->buf, p, n);
    c->len = n;
  }
}

static void mbc_sha1_final(mbc_sha1_ctx *c, uint8_t out[20]) {
  c->buf[c->len++] = 0x80u;
  if (c->len > 56u) {
    memset(c->buf + c->len, 0, 64u - c->len);
    mbc_sha1_blocks(c->h, c->buf, 1);
    c->len = 0;
  }
  memset(c->buf + c->len, 0, 56u - c->len);
  for (int i = 0; i < 8; i++) {
    c->buf[63 - i] = (uint8_t)(c->bits >> (8 * i));
  }
  mbc_sha1_blocks(c->h, c->buf, 1);
  for (int i = 0; i < 5; i++) {
    out[i * 4]     = (uint8_t)(c->h[i] >> 24);
    out[i * 4 + 1] = (uint8_t)(c->h[i] >> 16);
    out[i * 4 + 2] = (uint8_t)(c->h[i] >> 8);
    out[i * 4 + 3] = (uint8_t)(c->h[i]);
  }
}
#endif

static moonbit_bytes_t mbc_sha1_hex_bytes(const uint8_t digest[20], int32_t hex_len) {
  static const char hex[16] = "0123456789abcdef";
  if (hex_len < 0) hex_len = 0;
  if (hex_len > 40) hex_len = 40;
  moonbit_bytes_t out = moonbit_make_bytes(hex_len, 0);
  for (int32_t i = 0; i < hex_len; i++) {
    uint8_t b = digest[i >> 1];
    out[i] = (uint8_t)hex[(i & 1) ? (b & 0xFu) : (b >> 4)];
  }
  return out;
}

moonbit_bytes_t mbc_sha1(moonbit_bytes_t data, int32_t off, int32_t len, int32_t hex_len) {
  mbc_sha1_ctx ctx;
  mbc_sha1_init(&ctx);
  if (len > 0) mbc_sha1_update(&ctx, data + off, (size_t)len);
  uint8_t digest[20];
  mbc_sha1_final(&ctx, digest);
  return mbc_sha1_hex_bytes(digest, hex_len);
}

moonbit_bytes_t mbc_sha1_pair(moonbit_bytes_t a, int32_t a_off, int32_t a_len,
                              moonbit_bytes_t b, int32_t b_off, int32_t b_len,
                              int32_t hex_len) {
  mbc_sha1_ctx ctx;
  mbc_sha1_init(&ctx);
  if (a_len > 0) mbc_sha1_update(&ctx, a + a_off, (size_t)a_len);
  if (b_len > 0) mbc_sha1_update(&ctx, b + b_off, (size_t)b_len);
  uint8_t digest[20];
  mbc_sha1_final(&ctx, digest);
  return mbc_sha1_hex_bytes(digest, hex_len);
}

moonbit_bytes_t mbc_file_sha1(moonbit_bytes_t path) {
  char *p = cpath(path);
  FILE *f = fopen(p, "rb");
  free(p);
  if (!f) return moonbit_make_bytes(0, 0);
  mbc_sha1_ctx ctx;
  mbc_sha1_init(&ctx);
  uint8_t buf[65536];
  for (;;) {
    size_t got = fread(buf, 1, sizeof buf, f);
    if (got > 0) mbc_sha1_update(&ctx, buf, got);
    if (got < sizeof buf) break;
  }
  int err = ferror(f);
  fclose(f);
  if (err) return moonbit_make_bytes(0, 0);
  uint8_t digest[20];
  mbc_sha1_final(&ctx, digest);
  return mbc_sha1_hex_bytes(digest, 40);
}

static void mbc_parse_include_line(const uint8_t *line, size_t len, uint8_t **out, size_t *out_len, size_t *out_cap) {
  size_t k = 0;
  while (k < len && (line[k] == ' ' || line[k] == '\t')) k++;
  size_t word = 0;
  if (len - k >= 7 && memcmp(line + k, "include", 7) == 0) word = 7;
  else if (len - k >= 6 && memcmp(line + k, "import", 6) == 0) word = 6;
  if (word == 0) return;
  k += word;
  while (k < len && (line[k] == ' ' || line[k] == '\t')) k++;
  if (k >= len || (line[k] != '"' && line[k] != '<')) return;
  int quoted = line[k] == '"';
  uint8_t close = quoted ? '"' : '>';
  const uint8_t *start = line + k + 1;
  const uint8_t *end = memchr(start, close, len - (k + 1));
  if (!end || end == start) return;
  size_t n = (size_t)(end - start);
  size_t need = *out_len + n + 2;
  if (need > *out_cap) {
    size_t cap = *out_cap ? *out_cap : 256;
    while (cap < need) cap *= 2;
    *out = realloc(*out, cap);
    *out_cap = cap;
  }
  (*out)[(*out_len)++] = quoted ? '1' : '0';
  memcpy(*out + *out_len, start, n);
  *out_len += n;
  (*out)[(*out_len)++] = 0;
}

// Stream `path` in 64 KiB chunks to extract `#include` / `#import` targets without loading hundreds of megabytes of
// generated C into the MoonBit heap. Encoded as `<'1'|'0'><name>\0` records.
moonbit_bytes_t mbc_file_includes(moonbit_bytes_t path) {
  char *p = cpath(path);
  FILE *f = fopen(p, "rb");
  free(p);
  if (!f) return moonbit_make_bytes(0, 0);
  uint8_t buf[65536];
  uint8_t line[4096];
  size_t line_len = 0;
  int state = 0; // 0: BOL whitespace, 1: collecting after '#', 2: skipping non-directive line
  uint8_t *out = NULL;
  size_t out_len = 0, out_cap = 0;
  for (;;) {
    size_t got = fread(buf, 1, sizeof buf, f);
    if (got == 0) break;
    const uint8_t *cur = buf;
    const uint8_t *end = buf + got;
    while (cur < end) {
      if (state == 0) {
        uint8_t c = *cur++;
        if (c == ' ' || c == '\t' || c == '\n') continue;
        if (c == '#') {
          state = 1;
          line_len = 0;
        } else {
          state = 2;
        }
      } else if (state == 1) {
        const uint8_t *nl = memchr(cur, '\n', (size_t)(end - cur));
        size_t take = nl ? (size_t)(nl - cur) : (size_t)(end - cur);
        size_t room = sizeof line - line_len;
        size_t copy = take < room ? take : room;
        if (copy > 0) {
          memcpy(line + line_len, cur, copy);
          line_len += copy;
        }
        if (nl) {
          mbc_parse_include_line(line, line_len, &out, &out_len, &out_cap);
          line_len = 0;
          state = 0;
          cur = nl + 1;
        } else {
          cur = end;
        }
      } else {
        const uint8_t *nl = memchr(cur, '\n', (size_t)(end - cur));
        if (nl) {
          state = 0;
          cur = nl + 1;
        } else {
          cur = end;
        }
      }
    }
    if (got < sizeof buf) break;
  }
  int err = ferror(f);
  fclose(f);
  if (err) {
    free(out);
    return moonbit_make_bytes(0, 0);
  }
  if (state == 1) {
    mbc_parse_include_line(line, line_len, &out, &out_len, &out_cap);
  }
  moonbit_bytes_t res = out_len > 0 ? bytes_of((const char *)out, out_len) : moonbit_make_bytes(0, 0);
  free(out);
  return res;
}

// ---------------------------------------------------------------- csplit C accelerators
// Byte-heavy passes over generated C (hundreds of megabytes) run here against flat read-only arrays so neither
// per-byte MoonBit bounds checks nor per-identifier FFI round-trips nor parent-heap RC CoW faults dominate.

static uint8_t start_tab[256];
static uint8_t word_tab[256];
static uint8_t space_tab[256];
static uint8_t digit_tab[256];
static uint8_t item_trig[256];
static uint8_t blank_trig[256];
static uint8_t blank_any_trig[256];
static uint8_t sue_trig[256];
static uint8_t brack_trig[256];
static uint8_t mem_follow_tab[256];
static char ml_strs[4096][10];
static uint8_t ml_lens[4096];
static int32_t ml_hashes[4096];
static int csplit_tabs_ready = 0;

static inline int32_t mbc_hash_raw(const uint8_t *p, int32_t len);

static void csplit_tabs_init(void) {
  if (csplit_tabs_ready) return;
  ident_tab_init();
  for (int c = 'a'; c <= 'z'; c++) { start_tab[c] = 1; word_tab[c] = 1; }
  for (int c = 'A'; c <= 'Z'; c++) { start_tab[c] = 1; word_tab[c] = 1; }
  for (int c = '0'; c <= '9'; c++) { digit_tab[c] = 1; word_tab[c] = 1; }
  start_tab['_'] = 1;
  start_tab['$'] = 1;
  word_tab['_'] = 1;
  for (int c = 0x80; c < 256; c++) word_tab[c] = 1;
  space_tab[' '] = 1;
  for (int c = '\t'; c <= '\r'; c++) space_tab[c] = 1;
  for (int c = 0x1c; c <= 0x1f; c++) space_tab[c] = 1;
  item_trig['{'] = 1;
  item_trig['}'] = 2;
  item_trig['"'] = 3;
  item_trig['\''] = 3;
  item_trig['/'] = 3;
  blank_trig['/'] = 1;
  blank_trig['"'] = 1;
  blank_trig['\''] = 1;
  blank_trig['\n'] = 1;
  blank_any_trig['/'] = 1;
  blank_any_trig['"'] = 1;
  blank_any_trig['\''] = 1;
  blank_any_trig['#'] = 1;
  sue_trig['s'] = 1;
  sue_trig['u'] = 1;
  sue_trig['e'] = 1;
  brack_trig[')'] = 1;
  brack_trig[']'] = 1;
  for (int c = 0; c < 256; c++) mem_follow_tab[c] = space_tab[c];
  mem_follow_tab['-'] = 1;
  mem_follow_tab['.'] = 1;
  mem_follow_tab['['] = 1;
  for (int i = 0; i < 4096; i++) {
    int l = snprintf(ml_strs[i], sizeof ml_strs[i], "_Ml%d", i);
    ml_lens[i] = (uint8_t)l;
    ml_hashes[i] = mbc_hash_raw((const uint8_t *)ml_strs[i], (int32_t)l);
  }
  csplit_tabs_ready = 1;
}

static inline int needs_blank_raw(const uint8_t *t, int32_t n) {
  int32_t i = 0;
  while (i + 4 <= n) {
    if (blank_any_trig[t[i]] | blank_any_trig[t[i + 1]] | blank_any_trig[t[i + 2]] | blank_any_trig[t[i + 3]]) {
      return 1;
    }
    i += 4;
  }
  while (i < n) {
    if (blank_any_trig[t[i]]) return 1;
    i++;
  }
  return 0;
}

int32_t mbc_needs_blank(moonbit_bytes_t tv, int32_t off, int32_t len) {
  csplit_tabs_init();
  return needs_blank_raw(tv + off, len);
}

static inline const uint8_t *mbc_memmem_raw(const uint8_t *hay, size_t hlen, const uint8_t *ndl, size_t nlen) {
  if (nlen == 0) return hay;
  if (hlen < nlen) return NULL;
#if defined(__GLIBC__) || defined(__APPLE__) || defined(__FreeBSD__) || defined(__ANDROID__)
  return (const uint8_t *)memmem(hay, hlen, ndl, nlen);
#else
  const uint8_t *q = hay, *last = hay + hlen - nlen;
  while (q <= last) {
    q = (const uint8_t *)memchr(q, ndl[0], (size_t)(last - q) + 1);
    if (!q) return NULL;
    if (memcmp(q, ndl, nlen) == 0) return q;
    q++;
  }
  return NULL;
#endif
}

static inline int32_t mbc_hash_raw(const uint8_t *p, int32_t len) {
  uint32_t u = 0x811c9dc5u;
  for (int32_t i = 0; i < len; i++) u = (u ^ p[i]) * 0x01000193u;
  int32_t h = (int32_t)u;
  return h ^ (h >> 15);
}

static inline int32_t mbc_lskip_raw(const uint8_t *t, int32_t i, int32_t n) {
  while (i < n && space_tab[t[i]]) i++;
  return i;
}

static inline int32_t mbc_rskip_raw(const uint8_t *t, int32_t j) {
  while (j > 0 && space_tab[t[j - 1]]) j--;
  return j;
}

static inline int mbc_boundary_raw(const uint8_t *t, int32_t i, int32_t n) {
  int a = i > 0 && word_tab[t[i - 1]];
  int b = i < n && word_tab[t[i]];
  return a != b;
}

static inline int mbc_starts_at_raw(const uint8_t *t, int32_t i, int32_t n, const char *s, int32_t slen) {
  return i >= 0 && i + slen <= n && memcmp(t + i, s, (size_t)slen) == 0;
}

// Lexicographical byte comparison matching util.mbt's bcmp.
int32_t mbc_bcmp(moonbit_bytes_t a, int32_t ao, int32_t alen, moonbit_bytes_t b, int32_t bo, int32_t blen) {
  int32_t m = alen < blen ? alen : blen;
  int r = m > 0 ? memcmp(a + ao, b + bo, (size_t)m) : 0;
  if (r != 0) return r < 0 ? -1 : 1;
  return alen - blen;
}

// Stable bottom-up merge sort of indices 0..<n ordered by bytes[key_at[i]..key_at[i+1]].
int32_t *mbc_sort_key_indices(uint8_t *bytes, int32_t *key_at, int32_t n) {
  int32_t *out = n > 0 ? moonbit_make_int32_array_raw(n) : moonbit_make_int32_array(0, 0);
  if (n <= 0) return out;
  int32_t *tmp = (int32_t *)malloc((size_t)n * sizeof(int32_t));
  for (int32_t i = 0; i < n; i++) out[i] = i;
  int32_t *src = out, *dst = tmp;
  for (size_t width = 1; width < (size_t)n; width *= 2) {
    for (size_t lo = 0; lo < (size_t)n; lo += 2 * width) {
      int32_t mid = (int32_t)(lo + width < (size_t)n ? lo + width : (size_t)n);
      int32_t hi = (int32_t)(lo + 2 * width < (size_t)n ? lo + 2 * width : (size_t)n);
      int32_t i = (int32_t)lo, j = mid, k = (int32_t)lo;
      while (k < hi) {
        int take_left;
        if (i >= mid) {
          take_left = 0;
        } else if (j >= hi) {
          take_left = 1;
        } else {
          int32_t ai = src[i], bi = src[j];
          int32_t as = key_at[ai], alen = key_at[ai + 1] - as;
          int32_t bs = key_at[bi], blen = key_at[bi + 1] - bs;
          int32_t m = alen < blen ? alen : blen;
          int r = m > 0 ? memcmp(bytes + as, bytes + bs, (size_t)m) : 0;
          take_left = r != 0 ? (r < 0) : (alen <= blen);
        }
        dst[k++] = take_left ? src[i++] : src[j++];
      }
    }
    int32_t *sw = src; src = dst; dst = sw;
  }
  if (src != out) memcpy(out, src, (size_t)n * sizeof(int32_t));
  free(tmp);
  return out;
}

// Single-pass SWAR line_starts returning a FixedArray[Int] directly.
int32_t *mbc_line_starts_arr(moonbit_bytes_t t) {
  int32_t n = Moonbit_array_length(t);
  size_t cap = (size_t)(n / 32) + 64;
  int32_t *buf = (int32_t *)malloc(cap * sizeof(int32_t));
  size_t k = 0;
  int32_t last = 0;
  buf[k++] = 0;
  int32_t i = 0;
  while (i < n) {
    while (i + 8 <= n) {
      uint64_t w;
      memcpy(&w, t + i, 8);
      if ((w & 0x8080808080808080ULL) == 0 && ((w - 0x2020202020202020ULL) & 0x8080808080808080ULL) == 0) {
        i += 8;
        continue;
      }
      break;
    }
    if (i >= n) break;
    uint8_t c = t[i];
    int32_t e = -1;
    if (c > 0x1e && c != 0xc2 && c != 0xe2) {
      i++;
      continue;
    }
    if (c == '\n' || c == 0x0b || c == 0x0c || c == 0x1c || c == 0x1d || c == 0x1e) e = i + 1;
    else if (c == '\r') e = i + 1 < n && t[i + 1] == '\n' ? i + 2 : i + 1;
    else if (c == 0xc2 && i + 1 < n && t[i + 1] == 0x85) e = i + 2;
    else if (c == 0xe2 && i + 2 < n && t[i + 1] == 0x80 && (t[i + 2] == 0xa8 || t[i + 2] == 0xa9)) e = i + 3;
    if (e >= 0) {
      if (k + 2 > cap) {
        cap *= 2;
        buf = (int32_t *)realloc(buf, cap * sizeof(int32_t));
      }
      buf[k++] = e;
      last = e;
      i = e;
    } else {
      i++;
    }
  }
  if (last != n) {
    if (k + 1 > cap) {
      cap *= 2;
      buf = (int32_t *)realloc(buf, cap * sizeof(int32_t));
    }
    buf[k++] = n;
  }
  int32_t *out = moonbit_make_int32_array_raw((int32_t)k);
  memcpy(out, buf, k * sizeof(int32_t));
  free(buf);
  return out;
}

static inline int32_t lit_end_line_raw(const uint8_t *t, int32_t p, int32_t e) {
  uint8_t q = t[p];
  int32_t k = p + 1;
  while (k < e) {
    uint8_t c = t[k];
    if (c == '\\') {
      if (k + 1 < e && t[k + 1] != '\n') {
        k += 2;
        continue;
      }
      return -1;
    }
    if (c == q) return k + 1;
    k++;
  }
  return -1;
}

// C port of csplit.mbt's items_of.
// Returns 4 ints per item: (kind, start, end, line), or [-err_code, line, a, b] on SplitError.
int32_t *mbc_items_of(moonbit_bytes_t src, int32_t *ls, int32_t lo, int32_t hi, int32_t lnbase) {
  csplit_tabs_init();
  size_t cap = 1024, cnt = 0;
  int32_t *out = (int32_t *)malloc(cap * sizeof(int32_t));
  int32_t buf_start = -1;
  int32_t first = 0;
  int32_t depth = 0;
  int32_t paren = 0;
  int in_comment = 0;
  int32_t head_end = -1;
  int32_t err_code = 0, err_line = 0, err_a = 0, err_b = 0;
  int32_t i = lo;
  while (i < hi) {
    int32_t a = ls[i];
    int32_t e = ls[i + 1];
    int32_t s = a;
    while (s < e && space_tab[src[s]]) s++;
    if (buf_start < 0 && !in_comment) {
      if (s == e) {
        i++;
        continue;
      }
      if (src[s] == '#') {
        int32_t te = e;
        while (i + 1 < hi) {
          int32_t k = te;
          while (k > a && src[k - 1] == '\n') k--;
          if (!(k > a && src[k - 1] == '\\')) break;
          i++;
          te = ls[i + 1];
        }
        if (cnt + 4 > cap) {
          cap *= 2;
          out = (int32_t *)realloc(out, cap * sizeof(int32_t));
        }
        out[cnt++] = 0;
        out[cnt++] = a;
        out[cnt++] = te;
        out[cnt++] = i + 1 - lnbase;
        i++;
        continue;
      }
    }
    if (buf_start < 0) {
      buf_start = a;
      first = i + 1 - lnbase;
      head_end = -1;
    }
    if (s < e && src[s] == '#' && !in_comment) {
      i++;
      continue;
    }
    if (depth > 0 && !in_comment) {
      int plain = 1;
      int32_t opens = 0, closes = 0;
      int32_t k = a;
      while (k + 4 <= e) {
        if ((item_trig[src[k]] | item_trig[src[k + 1]] | item_trig[src[k + 2]] | item_trig[src[k + 3]]) == 0) {
          k += 4;
          continue;
        }
        uint8_t tg = item_trig[src[k++]];
        if (tg == 1) opens++;
        else if (tg == 2) closes++;
        else if (tg == 3) { plain = 0; break; }
      }
      if (plain) {
        while (k < e) {
          uint8_t tg = item_trig[src[k++]];
          if (tg == 1) opens++;
          else if (tg == 2) closes++;
          else if (tg == 3) { plain = 0; break; }
        }
      }
      if (plain && depth - closes > 0) {
        depth += opens - closes;
        i++;
        continue;
      }
    }
    int32_t j = a;
    int32_t ended_kind = -1;
    int32_t ended_pos = 0;
    for (;;) {
      if (in_comment) {
        const uint8_t *endc = mbc_memmem_raw(src + j, (size_t)(e - j), (const uint8_t *)"*/", 2);
        if (!endc) break;
        in_comment = 0;
        j = (int32_t)(endc - src) + 2;
        continue;
      }
      int tk = 0;
      int32_t ts = e, tend = e;
      int top = depth == 0;
      int32_t p = j;
      while (p < e) {
        uint8_t c = src[p];
        if (c == '/') {
          if (p + 1 < e && src[p + 1] == '/') { tk = 1; ts = p; tend = p + 2; break; }
          if (p + 1 < e && src[p + 1] == '*') { tk = 2; ts = p; tend = p + 2; break; }
        } else if (c == '"' || c == '\'') {
          int32_t q = lit_end_line_raw(src, p, e);
          if (q < 0) { tk = 4; ts = p; tend = p + 1; }
          else { tk = 3; ts = p; tend = q; }
          break;
        } else if (c == '{') {
          tk = 5; ts = p; tend = p + 1; break;
        } else if (c == '}') {
          tk = 6; ts = p; tend = p + 1; break;
        } else if (top) {
          if (c == '(' || c == '[') { tk = 7; ts = p; tend = p + 1; break; }
          if (c == ')' || c == ']') { tk = 8; ts = p; tend = p + 1; break; }
          if (c == ';') { tk = 9; ts = p; tend = p + 1; break; }
        }
        p++;
      }
      if (tk == 0) break;
      j = tend;
      if (tk == 1) break;
      if (tk == 2) {
        in_comment = 1;
      } else if (tk == 4) {
        err_code = 1; err_line = i + 1 - lnbase; goto fail;
      } else if (tk == 5) {
        if (depth == 0 && paren == 0 && head_end < 0) head_end = ts;
        depth++;
      } else if (tk == 6) {
        depth--;
        if (depth < 0) { err_code = 2; err_line = i + 1 - lnbase; goto fail; }
        if (depth == 0 && paren == 0 && head_end >= 0) {
          int32_t r = head_end;
          while (r > buf_start && space_tab[src[r - 1]]) r--;
          if (r > buf_start && src[r - 1] == ')') {
            ended_kind = 1;
            ended_pos = ts;
            break;
          }
        }
      } else if (tk == 7) {
        paren++;
      } else if (tk == 8) {
        paren--;
        if (paren < 0) { err_code = 3; err_line = i + 1 - lnbase; err_a = ts; err_b = tend; goto fail; }
      } else if (tk == 9 && depth == 0 && paren == 0) {
        ended_kind = 2;
        ended_pos = ts;
        break;
      }
    }
    if (ended_kind >= 0) {
      int32_t ra = ended_pos + 1;
      while (ra < e && space_tab[src[ra]]) ra++;
      int32_t rz = e;
      while (rz > ra && space_tab[src[rz - 1]]) rz--;
      if (ra < rz && !(rz - ra >= 2 && src[ra] == '/' && src[ra + 1] == '/')) {
        err_code = 4; err_line = i + 1 - lnbase; err_a = ra; err_b = rz; goto fail;
      }
      if (cnt + 4 > cap) {
        cap *= 2;
        out = (int32_t *)realloc(out, cap * sizeof(int32_t));
      }
      out[cnt++] = ended_kind;
      out[cnt++] = buf_start;
      out[cnt++] = e;
      out[cnt++] = first;
      buf_start = -1;
    }
    i++;
  }
  if (buf_start >= 0) {
    int32_t end_hi = ls[hi];
    int32_t ra = buf_start;
    while (ra < end_hi && space_tab[src[ra]]) ra++;
    if (ra < end_hi) { err_code = 5; err_line = first; goto fail; }
  }
  if (in_comment) { err_code = 6; goto fail; }
  {
    int32_t *res = cnt > 0 ? moonbit_make_int32_array_raw((int32_t)cnt) : moonbit_make_int32_array(0, 0);
    if (cnt > 0) memcpy(res, out, cnt * sizeof(int32_t));
    free(out);
    return res;
  }
fail:
  free(out);
  {
    int32_t *res = moonbit_make_int32_array_raw(4);
    res[0] = -err_code;
    res[1] = err_line;
    res[2] = err_a;
    res[3] = err_b;
    return res;
  }
}

static inline int32_t top_eq_raw(const uint8_t *t, int32_t n) {
  int32_t depth = 0, p = 0;
  while (p < n) {
    uint8_t c = t[p];
    if (c == '/' || c == '"' || c == '\'' || p == 0 || t[p - 1] == '\n') {
      int32_t me = blank_end(t, p, n);
      if (me >= 0) { p = me; continue; }
    }
    if (c == '{' || c == '(' || c == '[') depth++;
    else if (c == '}' || c == ')' || c == ']') depth--;
    else if (c == '=' && depth == 0) return p;
    p++;
  }
  return -1;
}

static inline void top_level_raw(const uint8_t *t, int32_t n, uint8_t *out) {
  int32_t depth = 0, p = 0;
  while (p < n) {
    uint8_t c = t[p];
    if (c == '/' || c == '"' || c == '\'' || p == 0 || t[p - 1] == '\n') {
      int32_t me = blank_end(t, p, n);
      if (me >= 0) {
        if (depth != 0) {
          memset(out + p, ' ', (size_t)(me - p));
        } else {
          int32_t a = p, z = me;
          if (c == '"' || c == '\'') {
            out[p] = c;
            out[me - 1] = t[me - 1];
            a = p + 1;
            z = me - 1;
          }
          for (int32_t k = a; k < z; k++) out[k] = t[k] == '\n' ? '\n' : ' ';
        }
        p = me;
        continue;
      }
    }
    if (c == '{' || c == '(' || c == '[') {
      depth++;
      out[p] = depth == 1 ? c : ' ';
    } else if (c == '}' || c == ')' || c == ']') {
      out[p] = depth == 1 ? c : ' ';
      depth--;
    } else {
      out[p] = depth == 0 ? c : ' ';
    }
    p++;
  }
}

static inline int32_t mbc_word_at_raw(const uint8_t *t, int32_t i, int32_t n, const char *w, int32_t wlen) {
  if (mbc_starts_at_raw(t, i, n, w, wlen) && mbc_boundary_raw(t, i + wlen, n)) {
    return i + wlen;
  }
  return -1;
}

static inline void last_ident_raw(const uint8_t *t, int32_t j, int32_t lo, int32_t *out_s, int32_t *out_e) {
  int32_t e = j;
  while (e > lo && space_tab[t[e - 1]]) e--;
  int32_t s = e;
  while (s > lo && ident_tab[t[s - 1]]) s--;
  int32_t k = s;
  while (k < e && !start_tab[t[k]]) k++;
  if (k >= e) { *out_s = -1; *out_e = -1; }
  else { *out_s = k; *out_e = e; }
}

static uint8_t *g_cls_buf = NULL;
static size_t g_cls_cap = 0;

// Zero-allocation C port of csplit.mbt's classify(text).
// Returns [kind, ns, ne, es, ee] relative to start:
//   kind 0: Type
//   kind 1: Proto (name = tv[start+ns : start+ne])
//   kind 2: Data (name = tv[start+ns : start+ne], ext body = tv[start+es : start+ee])
//   kind -1: more than one declarator
//   kind -2: prototype without a name
//   kind -3: global without a name
int32_t *mbc_classify(moonbit_bytes_t tv, int32_t start, int32_t n) {
  csplit_tabs_init();
  const uint8_t *text = tv + start;
  int32_t a = mbc_lskip_raw(text, 0, n);
  int32_t z = mbc_rskip_raw(text, n);
  int32_t tn = z > a ? z - a : 0;
  const uint8_t *t = text + a;
  if (mbc_word_at_raw(t, 0, tn, "typedef", 7) >= 0) {
    int32_t *r = moonbit_make_int32_array_raw(1);
    r[0] = 0;
    return r;
  }
  int32_t eq = top_eq_raw(t, tn);
  int32_t need = eq >= 0 ? eq : tn;
  if ((size_t)need + 1 > g_cls_cap) {
    size_t nc = g_cls_cap ? g_cls_cap * 2 : 4096;
    while (nc < (size_t)need + 1) nc *= 2;
    g_cls_buf = (uint8_t *)realloc(g_cls_buf, nc);
    g_cls_cap = nc;
  }
  const uint8_t *decl = t;
  int32_t decl_len = 0;
  uint8_t *flat_decl = g_cls_buf;
  int32_t fdecl_len = 0;
  if (eq >= 0) {
    decl_len = eq;
    top_level_raw(decl, decl_len, flat_decl);
    fdecl_len = decl_len;
  } else {
    top_level_raw(t, tn, flat_decl);
    // tag_decl_only(flat): (struct|union|enum)\s+IDENT\s*(\{\s*\}\s*)?;$
    int32_t kw_end = -1;
    if (tn > 0 && flat_decl[0] == 's' && mbc_starts_at_raw(flat_decl, 0, tn, "struct", 6)) kw_end = 6;
    else if (tn > 0 && flat_decl[0] == 'u' && mbc_starts_at_raw(flat_decl, 0, tn, "union", 5)) kw_end = 5;
    else if (tn > 0 && flat_decl[0] == 'e' && mbc_starts_at_raw(flat_decl, 0, tn, "enum", 4)) kw_end = 4;
    if (kw_end >= 0) {
      int32_t ti = mbc_lskip_raw(flat_decl, kw_end, tn);
      if (ti > kw_end && ti < tn && start_tab[flat_decl[ti]]) {
        int32_t te = ti;
        while (te < tn && ident_tab[flat_decl[te]]) te++;
        int32_t k = mbc_lskip_raw(flat_decl, te, tn);
        if (k < tn && flat_decl[k] == '{') {
          int32_t k2 = mbc_lskip_raw(flat_decl, k + 1, tn);
          if (k2 < tn && flat_decl[k2] == '}') k = mbc_lskip_raw(flat_decl, k2 + 1, tn);
        }
        if (k < tn && flat_decl[k] == ';' &&
            (k + 1 == tn || (k + 2 == tn && flat_decl[k + 1] == '\n'))) {
          int32_t *r = moonbit_make_int32_array_raw(1);
          r[0] = 0;
          return r;
        }
      }
    }
    decl_len = tn > 0 ? tn - 1 : 0;
    fdecl_len = decl_len;
  }
  if (fdecl_len > 0 && memchr(flat_decl, ',', (size_t)fdecl_len) != NULL) {
    int32_t *r = moonbit_make_int32_array_raw(1);
    r[0] = -1;
    return r;
  }
  if (eq < 0 && fdecl_len > 0) {
    const uint8_t *lp = (const uint8_t *)memchr(flat_decl, '(', (size_t)fdecl_len);
    if (lp != NULL) {
      int32_t fr = mbc_rskip_raw(flat_decl, fdecl_len);
      if (fr > 0 && flat_decl[fr - 1] == ')') {
        int32_t p = (int32_t)(lp - flat_decl);
        int32_t s, e;
        last_ident_raw(decl, p, 0, &s, &e);
        if (s < 0) {
          int32_t *r = moonbit_make_int32_array_raw(1);
          r[0] = -2;
          return r;
        }
        int32_t *r = moonbit_make_int32_array_raw(3);
        r[0] = 1;
        r[1] = a + s;
        r[2] = a + e;
        return r;
      }
    }
  }
  int32_t dlen = mbc_rskip_raw(flat_decl, fdecl_len);
  while (dlen > 0 && flat_decl[dlen - 1] == ']') {
    int32_t k = dlen - 1;
    while (k >= 0 && flat_decl[k] != '[') k--;
    if (k < 0) {
      int32_t *r = moonbit_make_int32_array_raw(1);
      r[0] = -3;
      return r;
    }
    dlen = mbc_rskip_raw(flat_decl, k);
  }
  int32_t s, e;
  last_ident_raw(flat_decl, dlen, 0, &s, &e);
  if (s < 0 || e != dlen) {
    int32_t *r = moonbit_make_int32_array_raw(1);
    r[0] = -3;
    return r;
  }
  int32_t nlen = e - s;
  if ((nlen == 5 && memcmp(flat_decl + s, "const", 5) == 0) ||
      (nlen == 8 && memcmp(flat_decl + s, "volatile", 8) == 0)) {
    int32_t *r = moonbit_make_int32_array_raw(1);
    r[0] = -3;
    return r;
  }
  int32_t dr = mbc_rskip_raw(decl, decl_len);
  int32_t si = mbc_lskip_raw(decl, 0, dr);
  for (;;) {
    int32_t we = mbc_word_at_raw(decl, si, dr, "static", 6);
    if (we < 0) we = mbc_word_at_raw(decl, si, dr, "inline", 6);
    if (we < 0) break;
    si = mbc_lskip_raw(decl, we, dr);
  }
  if (mbc_word_at_raw(decl, si, dr, "extern", 6) >= 0) {
    int32_t *r = moonbit_make_int32_array_raw(3);
    r[0] = 1;
    r[1] = a + s;
    r[2] = a + e;
    return r;
  }
  int32_t *r = moonbit_make_int32_array_raw(5);
  r[0] = 2;
  r[1] = a + s;
  r[2] = a + e;
  r[3] = a + si;
  r[4] = a + dr;
  return r;
}

// Zero-allocation C port of csplit.mbt's func_name on tv[start:start+n].
// Returns [s, e] relative to start, or [-1, -1] (no '(') or [-2, -2] (no name).
int32_t *mbc_func_name_span(moonbit_bytes_t tv, int32_t start, int32_t n) {
  csplit_tabs_init();
  const uint8_t *t = tv + start;
  const uint8_t *brace = n > 0 ? (const uint8_t *)memchr(t, '{', (size_t)n) : NULL;
  int32_t hlen = brace ? (int32_t)(brace - t) : n;
  int32_t depth = 0, p = 0, lparen = -1;
  while (p < hlen) {
    uint8_t c = t[p];
    if (c == '/' || c == '"' || c == '\'' || p == 0 || t[p - 1] == '\n') {
      int32_t me = blank_end(t, p, hlen);
      if (me >= 0) { p = me; continue; }
    }
    if (c == '{' || c == '(' || c == '[') {
      depth++;
      if (depth == 1 && c == '(') { lparen = p; break; }
    } else if (c == '}' || c == ')' || c == ']') {
      depth--;
    }
    p++;
  }
  int32_t *res = moonbit_make_int32_array_raw(2);
  if (lparen < 0) { res[0] = -1; res[1] = -1; return res; }
  int32_t e = lparen;
  while (e > 0 && space_tab[t[e - 1]]) e--;
  int32_t s = e;
  while (s > 0 && ident_tab[t[s - 1]]) s--;
  int32_t k = s;
  while (k < e && !start_tab[t[k]]) k++;
  if (k >= e) { res[0] = -2; res[1] = -2; return res; }
  res[0] = k;
  res[1] = e;
  return res;
}

// Fast open-addressing lookup matching BTab::find_hashed.
static inline int32_t btab_find_raw(
    const int32_t *slots, int32_t slots_len,
    const int32_t *hashes, const int32_t *key_at, const uint8_t *bytes,
    const uint8_t *p, int32_t plen, int32_t h) {
  int32_t mask = slots_len - 1;
  int32_t i = h & mask;
  for (;;) {
    int32_t k = slots[i];
    if (k == 0) return -1;
    int32_t idx = k - 1;
    if (hashes[idx] == h) {
      int32_t ks = key_at[idx];
      int32_t klen = key_at[idx + 1] - ks;
      if (klen == plen && (plen == 0 || memcmp(bytes + ks, p, (size_t)plen) == 0)) {
        return idx;
      }
    }
    i = (i + 1) & mask;
  }
}

int32_t mbc_btab_find(
    int32_t *slots, int32_t *hashes, int32_t *key_at, uint8_t *bytes,
    moonbit_bytes_t t, int32_t off, int32_t len, int32_t h) {
  return btab_find_raw(slots, Moonbit_array_length(slots), hashes, key_at, bytes, t + off, len, h);
}

static uint8_t *g_flt_buf = NULL;
static size_t g_flt_cap = 0;

static inline int has_slash_slash(const uint8_t *p, int32_t len) {
  const uint8_t *cur = p, *end = p + len;
  while (cur + 1 < end) {
    const uint8_t *hit = (const uint8_t *)memchr(cur, '/', (size_t)(end - cur - 1));
    if (!hit) return 0;
    if (hit[1] == '/') return 1;
    cur = hit + 1;
  }
  return 0;
}

// C port of match.mbt's flatten on tv[start:start+n].
moonbit_bytes_t mbc_flatten(moonbit_bytes_t tv, int32_t start, int32_t n) {
  csplit_tabs_init();
  const uint8_t *t = tv + start;
  if ((size_t)n + 1 > g_flt_cap) {
    size_t nc = g_flt_cap ? g_flt_cap * 2 : 4096;
    while (nc < (size_t)n + 1) nc *= 2;
    g_flt_buf = (uint8_t *)realloc(g_flt_buf, nc);
    g_flt_cap = nc;
  }
  uint8_t *tmp = g_flt_buf;
  int32_t w = 0;
  int any = 0, cur_open = 0;
  int32_t p = 0;
  while (p <= n) {
    const uint8_t *nl = p < n ? (const uint8_t *)memchr(t + p, '\n', (size_t)(n - p)) : NULL;
    int32_t e = nl ? (int32_t)(nl - t) : n;
    int32_t a = p;
    while (a < e && space_tab[t[a]]) a++;
    int32_t z = e;
    while (z > a && space_tab[t[z - 1]]) z--;
    p = e + 1;
    if (a == z) continue;
    int directive = t[a] == '#';
    if (!directive && cur_open) {
      tmp[w++] = ' ';
    } else {
      if (any) tmp[w++] = '\n';
      any = 1;
      cur_open = !directive;
    }
    int32_t slen = z - a;
    memcpy(tmp + w, t + a, (size_t)slen);
    w += slen;
    if (!directive) {
      if (t[z - 1] == '\\' || has_slash_slash(t + a, slen)) {
        cur_open = 0;
      }
    }
  }
  tmp[w++] = '\n';
  moonbit_bytes_t res = moonbit_make_bytes_raw(w);
  memcpy(res, tmp, (size_t)w);
  return res;
}

static inline const uint8_t *find_layout_hdr(const uint8_t *p, int32_t len) {
  static const char hdr[] = "Moonbit_make_regular_object_header(";
  if (len < 35) return NULL;
  const uint8_t *cur = p, *last = p + len - 35;
  while (cur <= last) {
    // Search for rare 'j' at offset 23 instead of ubiquitous 'M' (in every _M0... symbol).
    const uint8_t *hit = (const uint8_t *)memchr(cur + 23, 'j', (size_t)(last - cur) + 1);
    if (!hit) return NULL;
    const uint8_t *cand = hit - 23;
    if (cand[0] == 'M' && cand[34] == '(' && memcmp(cand, hdr, 35) == 0) return cand;
    cur = cand + 1;
  }
  return NULL;
}

// C port of match.mbt's layout_matches on tv[start:start+n].
// Returns [d1, d2, match_end, ...] relative to start.
int32_t *mbc_layout_matches(moonbit_bytes_t tv, int32_t start, int32_t n) {
  csplit_tabs_init();
  const uint8_t *t = tv + start;
  static const int32_t wlen = 35;
  static const char cls[] = "MOONBIT_REGULAR_LAYOUT_CLASS_INDEXED";
  static const int32_t clslen = 36;
  int32_t stack_buf[64];
  int32_t *buf = stack_buf;
  size_t cap = 64, cnt = 0;
  int32_t p = 0;
  while (p < n) {
    const uint8_t *hit = find_layout_hdr(t + p, n - p);
    if (!hit) break;
    int32_t s = (int32_t)(hit - t);
    int32_t k = mbc_lskip_raw(t, s + wlen, n);
    if (mbc_starts_at_raw(t, k, n, cls, clslen)) {
      int32_t k2 = mbc_lskip_raw(t, k + clslen, n);
      if (k2 < n && t[k2] == ',') {
        int32_t d1 = mbc_lskip_raw(t, k2 + 1, n);
        int32_t d2 = d1;
        while (d2 < n && digit_tab[t[d2]]) d2++;
        if (d2 > d1) {
          int32_t k4 = mbc_lskip_raw(t, d2, n);
          if (k4 < n && t[k4] == ',') {
            if (cnt + 3 > cap) {
              size_t ncap = cap * 2;
              int32_t *nb = (int32_t *)malloc(ncap * sizeof(int32_t));
              memcpy(nb, buf, cnt * sizeof(int32_t));
              if (buf != stack_buf) free(buf);
              buf = nb;
              cap = ncap;
            }
            buf[cnt++] = d1;
            buf[cnt++] = d2;
            buf[cnt++] = k4 + 1;
            p = k4 + 1;
            continue;
          }
        }
      }
    }
    p = s + 1;
  }
  int32_t *res = cnt > 0 ? moonbit_make_int32_array_raw((int32_t)cnt) : moonbit_make_int32_array(0, 0);
  if (cnt > 0) memcpy(res, buf, cnt * sizeof(int32_t));
  if (buf != stack_buf) free(buf);
  return res;
}

static inline int32_t tag_kw_sue(const uint8_t *t, int32_t i, int32_t n) {
  if (i < 0 || i >= n) return -1;
  int32_t k = -1;
  if (t[i] == 's' && mbc_starts_at_raw(t, i, n, "struct", 6)) k = i + 6;
  else if (t[i] == 'u' && mbc_starts_at_raw(t, i, n, "union", 5)) k = i + 5;
  else if (t[i] == 'e' && mbc_starts_at_raw(t, i, n, "enum", 4)) k = i + 4;
  if (k < 0) return -1;
  int32_t e = mbc_lskip_raw(t, k, n);
  return e > k ? e : -1;
}

static inline int32_t tag_kw_su(const uint8_t *t, int32_t i, int32_t n) {
  if (i < 0 || i >= n) return -1;
  int32_t k = -1;
  if (t[i] == 's' && mbc_starts_at_raw(t, i, n, "struct", 6)) k = i + 6;
  else if (t[i] == 'u' && mbc_starts_at_raw(t, i, n, "union", 5)) k = i + 5;
  if (k < 0) return -1;
  int32_t e = mbc_lskip_raw(t, k, n);
  return e > k ? e : -1;
}

static inline int star_after_raw(const uint8_t *t, int32_t i, int32_t n) {
  int32_t k = mbc_lskip_raw(t, i, n);
  return k < n && t[k] == '*';
}

// C port of match.mbt's tag_findall on tv[start:start+n]: returns [s, e, ...].
int32_t *mbc_tag_findall(moonbit_bytes_t tv, int32_t start, int32_t n) {
  csplit_tabs_init();
  const uint8_t *t = tv + start;
  int32_t stack_buf[64];
  int32_t *buf = stack_buf;
  size_t cap = 64, cnt = 0;
  int32_t p = 0;
  while (p < n) {
    uint8_t c = t[p];
    if ((c == 's' || c == 'u' || c == 'e') && mbc_boundary_raw(t, p, n)) {
      int32_t j = tag_kw_sue(t, p, n);
      if (j >= 0 && j < n && start_tab[t[j]]) {
        int32_t e = j;
        while (e < n && ident_tab[t[e]]) e++;
        if (cnt + 2 > cap) {
          size_t ncap = cap * 2;
          int32_t *nb = (int32_t *)malloc(ncap * sizeof(int32_t));
          memcpy(nb, buf, cnt * sizeof(int32_t));
          if (buf != stack_buf) free(buf);
          buf = nb;
          cap = ncap;
        }
        buf[cnt++] = j;
        buf[cnt++] = e;
        p = e;
        continue;
      }
    }
    p++;
  }
  int32_t *res = cnt > 0 ? moonbit_make_int32_array_raw((int32_t)cnt) : moonbit_make_int32_array(0, 0);
  if (cnt > 0) memcpy(res, buf, cnt * sizeof(int32_t));
  if (buf != stack_buf) free(buf);
  return res;
}

// C port of match.mbt's by_value_all on tv[start:start+n]: returns [s, e, ...].
int32_t *mbc_by_value_all(moonbit_bytes_t tv, int32_t start, int32_t n) {
  csplit_tabs_init();
  const uint8_t *t = tv + start;
  int32_t stack_buf[64];
  int32_t *buf = stack_buf;
  size_t cap = 64, cnt = 0;
  int32_t p = 0;
  while (p < n) {
    uint8_t c = t[p];
    if ((c == 's' || c == 'u' || c == 'e') && mbc_boundary_raw(t, p, n)) {
      int32_t j = tag_kw_sue(t, p, n);
      if (j >= 0 && j < n && start_tab[t[j]]) {
        int32_t e = j;
        while (e < n && ident_tab[t[e]]) e++;
        int32_t l = e;
        int matched = 0;
        while (l > j) {
          if (mbc_boundary_raw(t, l, n) && !star_after_raw(t, l, n)) {
            if (cnt + 2 > cap) {
              size_t ncap = cap * 2;
              int32_t *nb = (int32_t *)malloc(ncap * sizeof(int32_t));
              memcpy(nb, buf, cnt * sizeof(int32_t));
              if (buf != stack_buf) free(buf);
              buf = nb;
              cap = ncap;
            }
            buf[cnt++] = j;
            buf[cnt++] = l;
            p = l;
            matched = 1;
            break;
          }
          l--;
        }
        if (matched) continue;
      }
    }
    p++;
  }
  int32_t *res = cnt > 0 ? moonbit_make_int32_array_raw((int32_t)cnt) : moonbit_make_int32_array(0, 0);
  if (cnt > 0) memcpy(res, buf, cnt * sizeof(int32_t));
  if (buf != stack_buf) free(buf);
  return res;
}

static inline int decl_var_follows(const uint8_t *t, int32_t z, int32_t n) {
  if (z >= n) return 0;
  uint8_t c = t[z];
  return c == ';' || c == ',' || c == ')' || c == '=' || c == '[';
}

static inline int32_t decl_var_at_raw(
    const uint8_t *t, int32_t p, int32_t n,
    int32_t *ns, int32_t *ne, int32_t *ts, int32_t *te, int32_t *stars_out) {
  int32_t j = tag_kw_su(t, p, n);
  if (j >= 0 && j < n && start_tab[t[j]]) {
    int32_t e1 = j;
    while (e1 < n && ident_tab[t[e1]]) e1++;
    int32_t q = mbc_lskip_raw(t, e1, n);
    int32_t r = q;
    while (r < n && t[r] == '*') r++;
    int32_t stars = r - q;
    int32_t r2 = mbc_lskip_raw(t, r, n);
    if (r2 < n && start_tab[t[r2]]) {
      int32_t e2 = r2;
      while (e2 < n && ident_tab[t[e2]]) e2++;
      int32_t z = mbc_lskip_raw(t, e2, n);
      if (decl_var_follows(t, z, n)) {
        *ns = r2; *ne = e2; *ts = j; *te = e1; *stars_out = stars;
        return z;
      }
    }
    int32_t z = mbc_lskip_raw(t, e1, n);
    if (decl_var_follows(t, z, n)) {
      int32_t l = e1 - 1;
      while (l > j && !start_tab[t[l]]) l--;
      if (l > j) {
        *ns = l; *ne = e1; *ts = j; *te = l; *stars_out = 0;
        return z;
      }
    }
  }
  return -1;
}

// C port of match.mbt's decl_vars on tv[start:start+n]: returns [ns, ne, ts, te, stars, ...].
int32_t *mbc_decl_vars(moonbit_bytes_t tv, int32_t start, int32_t n) {
  csplit_tabs_init();
  const uint8_t *t = tv + start;
  int32_t stack_buf[64];
  int32_t *buf = stack_buf;
  size_t cap = 64, cnt = 0;
  int32_t p = 0;
  while (p < n) {
    uint8_t c = t[p];
    if ((c == 's' || c == 'u') && mbc_boundary_raw(t, p, n)) {
      int32_t ns, ne, ts, te, st;
      int32_t r = decl_var_at_raw(t, p, n, &ns, &ne, &ts, &te, &st);
      if (r >= 0) {
        if (cnt + 5 > cap) {
          size_t ncap = cap * 2;
          int32_t *nb = (int32_t *)malloc(ncap * sizeof(int32_t));
          memcpy(nb, buf, cnt * sizeof(int32_t));
          if (buf != stack_buf) free(buf);
          buf = nb;
          cap = ncap;
        }
        buf[cnt++] = ns;
        buf[cnt++] = ne;
        buf[cnt++] = ts;
        buf[cnt++] = te;
        buf[cnt++] = st;
        p = r;
        continue;
      }
    }
    p++;
  }
  int32_t *res = cnt > 0 ? moonbit_make_int32_array_raw((int32_t)cnt) : moonbit_make_int32_array(0, 0);
  if (cnt > 0) memcpy(res, buf, cnt * sizeof(int32_t));
  if (buf != stack_buf) free(buf);
  return res;
}

// ---- Reusable stamp-cleared C byte-string hash set for rename & defined_needed ----

typedef struct {
  uint32_t *slot_stamp;
  int32_t *slot_val; // index into keys
  int32_t slot_cap;  // power of 2
  uint32_t stamp;

  int32_t *hashes;
  int32_t *key_off;
  int32_t *key_len;
  int32_t count;
  int32_t key_cap;

  uint8_t *bytes;
  size_t bytes_len;
  size_t bytes_cap;
} MbcStrSet;

static void strset_reset(MbcStrSet *s, int32_t min_slots) {
  if (s->slot_cap < min_slots) {
    int32_t sc = s->slot_cap ? s->slot_cap : 64;
    while (sc < min_slots) sc *= 2;
    free(s->slot_stamp);
    free(s->slot_val);
    s->slot_stamp = (uint32_t *)calloc((size_t)sc, sizeof(uint32_t));
    s->slot_val = (int32_t *)malloc((size_t)sc * sizeof(int32_t));
    s->slot_cap = sc;
    s->stamp = 1;
  } else {
    s->stamp++;
    if (s->stamp == 0) {
      memset(s->slot_stamp, 0, (size_t)s->slot_cap * sizeof(uint32_t));
      s->stamp = 1;
    }
  }
  if (s->key_cap == 0) {
    s->key_cap = 64;
    s->hashes = (int32_t *)malloc((size_t)s->key_cap * sizeof(int32_t));
    s->key_off = (int32_t *)malloc((size_t)s->key_cap * sizeof(int32_t));
    s->key_len = (int32_t *)malloc((size_t)s->key_cap * sizeof(int32_t));
  }
  if (s->bytes_cap == 0) {
    s->bytes_cap = 1024;
    s->bytes = (uint8_t *)malloc(s->bytes_cap);
  }
  s->count = 0;
  s->bytes_len = 0;
}

static void strset_grow_slots(MbcStrSet *s) {
  int32_t ncap = s->slot_cap * 2;
  uint32_t *nst = (uint32_t *)calloc((size_t)ncap, sizeof(uint32_t));
  int32_t *nval = (int32_t *)malloc((size_t)ncap * sizeof(int32_t));
  uint32_t st = 1;
  int32_t mask = ncap - 1;
  for (int32_t idx = 0; idx < s->count; idx++) {
    int32_t i = s->hashes[idx] & mask;
    while (nst[i] == st) i = (i + 1) & mask;
    nst[i] = st;
    nval[i] = idx;
  }
  free(s->slot_stamp);
  free(s->slot_val);
  s->slot_stamp = nst;
  s->slot_val = nval;
  s->slot_cap = ncap;
  s->stamp = st;
}

// Returns existing index >= 0, or inserts and returns new index (if added_out != NULL, sets *added_out).
static inline int32_t strset_intern(MbcStrSet *s, const uint8_t *p, int32_t len, int32_t h, int *added_out) {
  int32_t mask = s->slot_cap - 1;
  uint32_t st = s->stamp;
  int32_t i = h & mask;
  for (;;) {
    if (s->slot_stamp[i] != st) break;
    int32_t idx = s->slot_val[i];
    if (s->hashes[idx] == h && s->key_len[idx] == len &&
        (len == 0 || memcmp(s->bytes + s->key_off[idx], p, (size_t)len) == 0)) {
      if (added_out) *added_out = 0;
      return idx;
    }
    i = (i + 1) & mask;
  }
  if ((s->count + 1) * 2 > s->slot_cap) {
    strset_grow_slots(s);
    mask = s->slot_cap - 1;
    st = s->stamp;
    i = h & mask;
    while (s->slot_stamp[i] == st) i = (i + 1) & mask;
  }
  if (s->count >= s->key_cap) {
    s->key_cap *= 2;
    s->hashes = (int32_t *)realloc(s->hashes, (size_t)s->key_cap * sizeof(int32_t));
    s->key_off = (int32_t *)realloc(s->key_off, (size_t)s->key_cap * sizeof(int32_t));
    s->key_len = (int32_t *)realloc(s->key_len, (size_t)s->key_cap * sizeof(int32_t));
  }
  if (s->bytes_len + (size_t)len > s->bytes_cap) {
    size_t nc = s->bytes_cap * 2;
    while (nc < s->bytes_len + (size_t)len) nc *= 2;
    s->bytes = (uint8_t *)realloc(s->bytes, nc);
    s->bytes_cap = nc;
  }
  int32_t idx = s->count++;
  int32_t off = (int32_t)s->bytes_len;
  if (len > 0) memcpy(s->bytes + off, p, (size_t)len);
  s->bytes_len += (size_t)len;
  s->hashes[idx] = h;
  s->key_off[idx] = off;
  s->key_len[idx] = len;
  s->slot_stamp[i] = st;
  s->slot_val[i] = idx;
  if (added_out) *added_out = 1;
  return idx;
}

// Pack MbcStrSet as sequential [uint32_t le len, uint32_t le hash, uint8_t bytes[len]] records.
static moonbit_bytes_t strset_pack(const MbcStrSet *s) {
  size_t total = (size_t)s->count * 8 + s->bytes_len;
  if (total == 0) return moonbit_make_bytes(0, 0);
  moonbit_bytes_t out = moonbit_make_bytes_raw((int32_t)total);
  uint8_t *w = out;
  for (int32_t i = 0; i < s->count; i++) {
    uint32_t len = (uint32_t)s->key_len[i];
    uint32_t h = (uint32_t)s->hashes[i];
    w[0] = (uint8_t)(len & 0xffu);
    w[1] = (uint8_t)((len >> 8) & 0xffu);
    w[2] = (uint8_t)((len >> 16) & 0xffu);
    w[3] = (uint8_t)((len >> 24) & 0xffu);
    w[4] = (uint8_t)(h & 0xffu);
    w[5] = (uint8_t)((h >> 8) & 0xffu);
    w[6] = (uint8_t)((h >> 16) & 0xffu);
    w[7] = (uint8_t)((h >> 24) & 0xffu);
    w += 8;
    if (len > 0) { memcpy(w, s->bytes + s->key_off[i], (size_t)len); w += len; }
  }
  return out;
}

// Exact C port of scan.mbt's is_local.
static inline int is_local_raw(const uint8_t *t, int32_t n) {
  if (n <= 0) return 0;
  for (int32_t i = 0; i < n; i++) {
    if (!ident_tab[t[i]]) return 0;
  }
  if (n >= 5 && memcmp(t, "_M0L", 4) == 0 && digit_tab[t[n - 1]]) return 1;
  if ((n >= 7 && (memcmp(t, "moonbit", 7) == 0 || memcmp(t, "Moonbit", 7) == 0 || memcmp(t, "MOONBIT", 7) == 0)) ||
      (n >= 3 && memcmp(t, "_M0", 3) == 0)) {
    return 0;
  }
  if (!(start_tab[t[0]] && t[0] != '$')) return 0;
  int32_t k = n;
  while (k > 0 && digit_tab[t[k - 1]]) k--;
  return k < n && k - 1 >= 1 && t[k - 1] == '_';
}

static inline int32_t skip_comment_lit_raw(const uint8_t *t, int32_t p, int32_t n) {
  uint8_t c = t[p];
  if (c == '/' && p + 1 < n) {
    if (t[p + 1] == '/') return eol_of(t, p, n);
    if (t[p + 1] == '*') {
      const uint8_t *e = mbc_memmem_raw(t + p + 2, (size_t)(n - (p + 2)), (const uint8_t *)"*/", 2);
      return e ? (int32_t)(e - t) + 2 : -1;
    }
    return -1;
  }
  if (c == '"' || c == '\'') return lit_end(t, p, n);
  return -1;
}

static MbcStrSet g_used = {0};
static MbcStrSet g_locals = {0};
static MbcStrSet g_file_ids = {0};
static uint8_t *g_ren_buf = NULL;
static size_t g_ren_cap = 0;

static inline void ren_buf_append(size_t *len, const uint8_t *p, size_t n) {
  if (n == 0) return;
  if (*len + n > g_ren_cap) {
    size_t nc = g_ren_cap ? g_ren_cap * 2 : 4096;
    while (nc < *len + n) nc *= 2;
    g_ren_buf = (uint8_t *)realloc(g_ren_buf, nc);
    g_ren_cap = nc;
  }
  memcpy(g_ren_buf + *len, p, n);
  *len += n;
}

void mbc_used_begin(void) {
  csplit_tabs_init();
  strset_reset(&g_used, 256);
}

moonbit_bytes_t mbc_used_finish(void) {
  return strset_pack(&g_used);
}

void mbc_file_ids_begin(void) {
  csplit_tabs_init();
  strset_reset(&g_file_ids, 524288);
}

void mbc_file_ids_add_bytes(moonbit_bytes_t b, int32_t off, int32_t len, int32_t h) {
  strset_intern(&g_file_ids, b + off, len, h, NULL);
}

moonbit_bytes_t mbc_file_ids_finish(void) {
  return strset_pack(&g_file_ids);
}

// Fast C port of scan.mbt's rename(t, names, local_ok?, plain?, used?).
// mode flags: bit 0 = accumulate into g_used (0 = reset g_used per call), bit 1 = also add used to g_file_ids.
// If plain_slots is empty, runs scan(); else runs scan_body() with plain.
// If ok_slots is non-empty, enables local_ok local renaming.
moonbit_bytes_t mbc_rename_text(
    moonbit_bytes_t tv, int32_t start, int32_t n,
    int32_t *n_slots, int32_t *n_hashes, int32_t *n_key_at, uint8_t *n_bytes,
    int32_t *n_vals, moonbit_bytes_t n_text, int32_t *n_out_at, int32_t *n_out_hash,
    int32_t *ok_slots, int32_t *ok_hashes, int32_t *ok_key_at, uint8_t *ok_bytes,
    int32_t *pl_slots, int32_t *pl_hashes, int32_t *pl_key_at, uint8_t *pl_bytes,
    int32_t mode) {
  csplit_tabs_init();
  int32_t n_slen = Moonbit_array_length(n_slots);
  int32_t ok_slen = Moonbit_array_length(ok_slots);
  int32_t pl_slen = Moonbit_array_length(pl_slots);
  int accum_used = (mode & 1) != 0;
  int add_file_ids = (mode & 2) != 0;
  if (!accum_used) strset_reset(&g_used, 64);
  if (ok_slen > 0) strset_reset(&g_locals, 64);

  const uint8_t *t = tv + start;
  size_t out_len = 0;
  int32_t last = 0;
  int32_t p = 0;

  while (p < n) {
    uint8_t c = t[p];
    if (c == '/' || c == '"' || c == '\'') {
      int32_t e = skip_comment_lit_raw(t, p, n);
      p = e >= 0 ? e : p + 1;
      continue;
    }
    int32_t s = p, e = p, h = 0;
    if (pl_slen == 0) {
      if (start_tab[c]) {
        uint32_t u = 0x811c9dc5u;
        while (e < n && ident_tab[t[e]]) {
          u = (u ^ t[e]) * 0x01000193u;
          e++;
        }
        int32_t hi = (int32_t)u;
        h = hi ^ (hi >> 15);
        p = e;
      } else if (digit_tab[c]) {
        e = p + 1;
        while (e < n && (ident_tab[t[e]] || t[e] == '.') && t[e] != '$') e++;
        p = e;
        continue;
      } else {
        p++;
        continue;
      }
    } else {
      if (ident_tab[c]) {
        uint32_t u = 0x811c9dc5u;
        while (e < n && ident_tab[t[e]]) {
          u = (u ^ t[e]) * 0x01000193u;
          e++;
        }
        if (s > 0 && ident_tab[t[s - 1]]) {
          p = e;
          continue;
        }
        int32_t hi = (int32_t)u;
        h = hi ^ (hi >> 15);
        p = e;
        if (!(c == '_' || (start_tab[c] && e - s >= 2 && digit_tab[t[e - 1]]))) {
          if (btab_find_raw(pl_slots, pl_slen, pl_hashes, pl_key_at, pl_bytes, t + s, e - s, h) < 0) {
            continue;
          }
        }
      } else {
        p++;
        continue;
      }
    }

    int32_t tok_len = e - s;
    int32_t at = n_slen > 0 ? btab_find_raw(n_slots, n_slen, n_hashes, n_key_at, n_bytes, t + s, tok_len, h) : -1;
    if (at >= 0) {
      int32_t vi = n_vals[at];
      int32_t oa = n_out_at[vi];
      int32_t olen = n_out_at[vi + 1] - oa;
      int32_t oh = n_out_hash[vi];
      ren_buf_append(&out_len, t + last, (size_t)(s - last));
      ren_buf_append(&out_len, n_text + oa, (size_t)olen);
      last = e;
      strset_intern(&g_used, n_text + oa, olen, oh, NULL);
      if (add_file_ids) strset_intern(&g_file_ids, n_text + oa, olen, oh, NULL);
      continue;
    }
    if (ok_slen > 0 &&
        is_local_raw(t + s, tok_len) &&
        btab_find_raw(ok_slots, ok_slen, ok_hashes, ok_key_at, ok_bytes, t + s, tok_len, h) < 0) {
      int32_t i = s - 1;
      while (i >= 0 && (t[i] == ' ' || t[i] == '\t')) i--;
      if (!(i >= 0 && (t[i] == '.' || (t[i] == '>' && i > 0 && t[i - 1] == '-')))) {
        int32_t li = strset_intern(&g_locals, t + s, tok_len, h, NULL);
        const uint8_t *lptr;
        int32_t llen, lh;
        char lbuf[24];
        if (li < 4096) {
          lptr = (const uint8_t *)ml_strs[li];
          llen = ml_lens[li];
          lh = ml_hashes[li];
        } else {
          llen = (int32_t)snprintf(lbuf, sizeof lbuf, "_Ml%d", (int)li);
          lptr = (const uint8_t *)lbuf;
          lh = mbc_hash_raw(lptr, llen);
        }
        ren_buf_append(&out_len, t + last, (size_t)(s - last));
        ren_buf_append(&out_len, lptr, (size_t)llen);
        last = e;
        strset_intern(&g_used, lptr, llen, lh, NULL);
        if (add_file_ids) strset_intern(&g_file_ids, lptr, llen, lh, NULL);
        continue;
      }
    }
    strset_intern(&g_used, t + s, tok_len, h, NULL);
    if (add_file_ids) strset_intern(&g_file_ids, t + s, tok_len, h, NULL);
  }

  if (last == 0) {
    // Nothing was renamed: single copy directly into result.
    moonbit_bytes_t res = n > 0 ? moonbit_make_bytes_raw(n) : moonbit_make_bytes(0, 0);
    if (n > 0) memcpy(res, t, (size_t)n);
    return res;
  }
  ren_buf_append(&out_len, t + last, (size_t)(n - last));
  moonbit_bytes_t res = out_len > 0 ? moonbit_make_bytes_raw((int32_t)out_len) : moonbit_make_bytes(0, 0);
  if (out_len > 0) memcpy(res, g_ren_buf, out_len);
  return res;
}

// Map packed [len, hash, bytes...] records through syms BTab (optionally excluding one name) -> FixedArray[Int] sym_ids.
int32_t *mbc_ids_of_packed(
    moonbit_bytes_t packed, int32_t off, int32_t plen,
    moonbit_bytes_t excl, int32_t excl_off, int32_t excl_len,
    int32_t *s_slots, int32_t *s_hashes, int32_t *s_key_at, uint8_t *s_bytes, int32_t *s_vals) {
  int32_t slen = Moonbit_array_length(s_slots);
  int32_t stack_buf[64];
  int32_t *buf = stack_buf;
  size_t cap = 64, cnt = 0;
  const uint8_t *cur = packed + off;
  const uint8_t *end = cur + plen;
  const uint8_t *ex = excl + excl_off;
  while (cur + 8 <= end) {
    int32_t len = (int32_t)((uint32_t)cur[0] | ((uint32_t)cur[1] << 8) | ((uint32_t)cur[2] << 16) | ((uint32_t)cur[3] << 24));
    int32_t h = (int32_t)((uint32_t)cur[4] | ((uint32_t)cur[5] << 8) | ((uint32_t)cur[6] << 16) | ((uint32_t)cur[7] << 24));
    cur += 8;
    if (len < 0 || cur + len > end) break;
    if (slen > 0 && !(excl_len > 0 && len == excl_len && memcmp(cur, ex, (size_t)len) == 0)) {
      int32_t at = btab_find_raw(s_slots, slen, s_hashes, s_key_at, s_bytes, cur, len, h);
      if (at >= 0) {
        if (cnt >= cap) {
          size_t nc = cap * 2;
          int32_t *nb = (int32_t *)malloc(nc * sizeof(int32_t));
          memcpy(nb, buf, cnt * sizeof(int32_t));
          if (buf != stack_buf) free(buf);
          buf = nb;
          cap = nc;
        }
        buf[cnt++] = s_vals[at];
      }
    }
    cur += len;
  }
  int32_t *res = cnt > 0 ? moonbit_make_int32_array_raw((int32_t)cnt) : moonbit_make_int32_array(0, 0);
  if (cnt > 0) memcpy(res, buf, cnt * sizeof(int32_t));
  if (buf != stack_buf) free(buf);
  return res;
}

// Scan blanked moonbit_init statement for is_local identifiers: returns [s, e, ...] relative to start.
int32_t *mbc_scan_locals(moonbit_bytes_t tv, int32_t start, int32_t n) {
  csplit_tabs_init();
  const uint8_t *t = tv + start;
  int32_t stack_buf[64];
  int32_t *buf = stack_buf;
  size_t cap = 64, cnt = 0;
  int32_t p = 0;
  while (p < n) {
    uint8_t c = t[p];
    if (c == '/' || c == '"' || c == '\'') {
      int32_t e = skip_comment_lit_raw(t, p, n);
      p = e >= 0 ? e : p + 1;
    } else if (start_tab[c]) {
      int32_t e = p;
      while (e < n && ident_tab[t[e]]) e++;
      if (is_local_raw(t + p, e - p)) {
        if (cnt + 2 > cap) {
          size_t nc = cap * 2;
          int32_t *nb = (int32_t *)malloc(nc * sizeof(int32_t));
          memcpy(nb, buf, cnt * sizeof(int32_t));
          if (buf != stack_buf) free(buf);
          buf = nb;
          cap = nc;
        }
        buf[cnt++] = p;
        buf[cnt++] = e;
      }
      p = e;
    } else if (digit_tab[c]) {
      int32_t e = p + 1;
      while (e < n && (ident_tab[t[e]] || t[e] == '.') && t[e] != '$') e++;
      p = e;
    } else {
      p++;
    }
  }
  int32_t *res = cnt > 0 ? moonbit_make_int32_array_raw((int32_t)cnt) : moonbit_make_int32_array(0, 0);
  if (cnt > 0) memcpy(res, buf, cnt * sizeof(int32_t));
  if (buf != stack_buf) free(buf);
  return res;
}

// ---- Fast C defined_needed (init.mbt:221-312) ----

typedef struct {
  int32_t type_off;
  int32_t type_len;
  int32_t ptrs;
} MbcLocalVar;

static MbcStrSet g_dn_need = {0};
static MbcStrSet g_dn_lvars = {0};
static MbcLocalVar *g_dn_lvals = NULL;
static int32_t g_dn_lvals_cap = 0;
static uint8_t *g_dn_b = NULL;
static size_t g_dn_b_cap = 0;
static uint8_t *g_dn_rest = NULL;
static size_t g_dn_rest_cap = 0;
static int32_t *g_dn_steps = NULL;
static size_t g_dn_steps_cap = 0;

static void dn_ensure_buf(uint8_t **buf, size_t *cap, size_t need) {
  if (need <= *cap) return;
  size_t nc = *cap ? *cap * 2 : 4096;
  while (nc < need) nc *= 2;
  *buf = (uint8_t *)realloc(*buf, nc);
  *cap = nc;
}

static inline void dn_set_local(const uint8_t *name, int32_t nlen, int32_t toff, int32_t tlen, int32_t ptrs) {
  int32_t h = mbc_hash_raw(name, nlen);
  int32_t idx = strset_intern(&g_dn_lvars, name, nlen, h, NULL);
  if (idx >= g_dn_lvals_cap) {
    int32_t nc = g_dn_lvals_cap ? g_dn_lvals_cap * 2 : 64;
    while (nc <= idx) nc *= 2;
    g_dn_lvals = (MbcLocalVar *)realloc(g_dn_lvals, (size_t)nc * sizeof(MbcLocalVar));
    g_dn_lvals_cap = nc;
  }
  g_dn_lvals[idx].type_off = toff;
  g_dn_lvals[idx].type_len = tlen;
  g_dn_lvals[idx].ptrs = ptrs;
}

static inline int32_t dn_find_local(const uint8_t *name, int32_t nlen, int32_t h) {
  int32_t mask = g_dn_lvars.slot_cap - 1;
  uint32_t st = g_dn_lvars.stamp;
  int32_t i = h & mask;
  for (;;) {
    if (g_dn_lvars.slot_stamp[i] != st) return -1;
    int32_t idx = g_dn_lvars.slot_val[i];
    if (g_dn_lvars.hashes[idx] == h && g_dn_lvars.key_len[idx] == nlen &&
        (nlen == 0 || memcmp(g_dn_lvars.bytes + g_dn_lvars.key_off[idx], name, (size_t)nlen) == 0)) {
      return idx;
    }
    i = (i + 1) & mask;
  }
}

void mbc_dn_begin(void) {
  csplit_tabs_init();
  strset_reset(&g_dn_need, 128);
}

moonbit_bytes_t mbc_dn_finish(void) {
  return strset_pack(&g_dn_need);
}

static inline const uint8_t *find_obj_hdr(const uint8_t *p, int32_t len) {
  static const char hdr[] = "Moonbit_object_header";
  if (len < 21) return NULL;
  const uint8_t *cur = p, *last = p + len - 21;
  while (cur <= last) {
    // Search for rare 'j' at offset 10 instead of ubiquitous 'M'.
    const uint8_t *hit = (const uint8_t *)memchr(cur + 10, 'j', (size_t)(last - cur) + 1);
    if (!hit) return NULL;
    const uint8_t *cand = hit - 10;
    if (cand[0] == 'M' && cand[20] == 'r' && memcmp(cand, hdr, 21) == 0) return cand;
    cur = cand + 1;
  }
  return NULL;
}

static inline void blank_fast_raw(const uint8_t *t, int32_t n, uint8_t *out) {
  int32_t last = 0, p = 0;
  if (n > 0) {
    int32_t me = blank_end(t, 0, n);
    if (me >= 0) {
      int32_t a = 0, z = me;
      uint8_t c = t[0];
      if (c == '"' || c == '\'') {
        out[0] = c;
        out[me - 1] = t[me - 1];
        a = 1;
        z = me - 1;
      }
      for (int32_t k = a; k < z; k++) out[k] = t[k] == '\n' ? '\n' : ' ';
      last = me;
      p = me;
    } else {
      p = 1;
    }
  }
  while (p < n) {
    while (p + 4 <= n && (blank_trig[t[p]] | blank_trig[t[p + 1]] | blank_trig[t[p + 2]] | blank_trig[t[p + 3]]) == 0) {
      p += 4;
    }
    if (p >= n) break;
    uint8_t c = t[p];
    if (!blank_trig[c]) { p++; continue; }
    if (c == '\n') {
      p++;
      if (p < n) {
        int32_t me = blank_end(t, p, n);
        if (me >= 0) {
          memcpy(out + last, t + last, (size_t)(p - last));
          int32_t a = p, z = me;
          uint8_t c2 = t[p];
          if (c2 == '"' || c2 == '\'') {
            out[p] = c2;
            out[me - 1] = t[me - 1];
            a = p + 1;
            z = me - 1;
          }
          for (int32_t k = a; k < z; k++) out[k] = t[k] == '\n' ? '\n' : ' ';
          last = me;
          p = me;
        }
      }
      continue;
    }
    int32_t me = blank_end(t, p, n);
    if (me < 0) { p++; continue; }
    memcpy(out + last, t + last, (size_t)(p - last));
    int32_t a = p, z = me;
    if (c == '"' || c == '\'') {
      out[p] = c;
      out[me - 1] = t[me - 1];
      a = p + 1;
      z = me - 1;
    }
    for (int32_t k = a; k < z; k++) out[k] = t[k] == '\n' ? '\n' : ' ';
    last = me;
    p = me;
  }
  memcpy(out + last, t + last, (size_t)(n - last));
}

// Process one function text tv[start:start+n] for defined_needed.
// Returns 1 if ok, 0 if member_after_bracket triggers None.
int32_t mbc_dn_func(
    moonbit_bytes_t tv, int32_t start, int32_t n,
    // type_pool: BTab of struct/type names
    int32_t *tp_slots, int32_t *tp_hashes, int32_t *tp_key_at, uint8_t *tp_bytes,
    // globals: BTab mapping global var name -> (g_tid[idx], g_ptrs[idx])
    int32_t *g_slots, int32_t *g_hashes, int32_t *g_key_at, uint8_t *g_bytes,
    int32_t *g_tid, int32_t *g_ptrs,
    // fields CSR indexed by tid: f_at[tid]..f_at[tid+1]
    int32_t *f_at, int32_t *f_hash, int32_t *f_noff, int32_t *f_nlen, uint8_t *f_nbytes,
    int32_t *f_tid, int32_t *f_ptrs) {
  csplit_tabs_init();
  if (n <= 0) return 1;
  dn_ensure_buf(&g_dn_b, &g_dn_b_cap, (size_t)n + 1);
  // 1. blank(t) into g_dn_b
  blank_fast_raw(tv + start, n, g_dn_b);
  // 2. drop_header_of in-place on g_dn_b
  int32_t blen = n;
  {
    static const int32_t wlen = 21;
    uint8_t *b = g_dn_b;
    const uint8_t *first_hit = find_obj_hdr(b, blen);
    if (first_hit) {
      int32_t wpos = 0, last = 0, p = (int32_t)(first_hit - b);
      for (;;) {
        const uint8_t *hit = find_obj_hdr(b + p, blen - p);
        if (!hit) break;
        int32_t s = (int32_t)(hit - b);
        int32_t k = mbc_lskip_raw(b, s + wlen, blen);
        int32_t end = -1;
        if (k < blen && b[k] == '(') {
          int32_t q = k + 1;
          while (q < blen && b[q] != '(' && b[q] != ')') q++;
          if (q < blen && b[q] == ')') {
            int32_t r = mbc_lskip_raw(b, q + 1, blen);
            if (mbc_starts_at_raw(b, r, blen, "->", 2)) end = r + 2;
          }
        }
        if (end < 0) { p = s + 1; continue; }
        if (wpos != last) memmove(b + wpos, b + last, (size_t)(s - last));
        wpos += s - last;
        last = end;
        p = end;
      }
      if (last > 0) {
        memmove(b + wpos, b + last, (size_t)(blen - last));
        blen = wpos + (blen - last);
      }
    }
  }

  const uint8_t *b = g_dn_b;
  // 3. cast_accesses(b) -> add casts to g_dn_need, build rest (only copying if a cast matched)
  const uint8_t *rest = b;
  int32_t rlen = blen;
  {
    int32_t rpos = 0, last = 0, p = 0;
    int any_cast = 0;
    while (p < blen) {
      const uint8_t *lp = (const uint8_t *)memchr(b + p, '(', (size_t)(blen - p));
      if (!lp) break;
      int32_t s = (int32_t)(lp - b);
      int32_t k = mbc_lskip_raw(b, s + 1, blen);
      if (k < blen && b[k] == '(') {
        k = mbc_lskip_raw(b, k + 1, blen);
        int32_t j = tag_kw_su(b, k, blen);
        if (j >= 0 && j < blen && start_tab[b[j]]) {
          int32_t e = j;
          while (e < blen && ident_tab[b[e]]) e++;
          k = mbc_lskip_raw(b, e, blen);
          if (k < blen && b[k] == '*') {
            k = mbc_lskip_raw(b, k + 1, blen);
            if (k < blen && b[k] == ')') {
              k = mbc_lskip_raw(b, k + 1, blen);
              if (k < blen && start_tab[b[k]]) {
                int32_t e2 = k;
                while (e2 < blen && ident_tab[b[e2]]) e2++;
                k = mbc_lskip_raw(b, e2, blen);
                if (k < blen && b[k] == ')') {
                  k = mbc_lskip_raw(b, k + 1, blen);
                  if (mbc_starts_at_raw(b, k, blen, "->", 2)) {
                    int32_t end = k + 2;
                    int32_t h = mbc_hash_raw(b + j, e - j);
                    strset_intern(&g_dn_need, b + j, e - j, h, NULL);
                    if (!any_cast) {
                      dn_ensure_buf(&g_dn_rest, &g_dn_rest_cap, (size_t)blen + 1);
                      any_cast = 1;
                    }
                    memcpy(g_dn_rest + rpos, b + last, (size_t)(s - last));
                    rpos += s - last;
                    last = end;
                    p = end;
                    continue;
                  }
                }
              }
            }
          }
        }
      }
      p = s + 1;
    }
    if (any_cast) {
      memcpy(g_dn_rest + rpos, b + last, (size_t)(blen - last));
      rpos += blen - last;
      rest = g_dn_rest;
      rlen = rpos;
    }
  }

  // 4. member_after_bracket(rest)
  {
    int32_t p = 0;
    while (p < rlen) {
      while (p + 4 <= rlen && (brack_trig[rest[p]] | brack_trig[rest[p + 1]] | brack_trig[rest[p + 2]] | brack_trig[rest[p + 3]]) == 0) {
        p += 4;
      }
      if (p >= rlen) break;
      if (brack_trig[rest[p]]) {
        int32_t k = mbc_lskip_raw(rest, p + 1, rlen);
        if (k < rlen && (rest[k] == '.' || (rest[k] == '-' && k + 1 < rlen && rest[k + 1] == '>'))) {
          return 0;
        }
      }
      p++;
    }
  }

  // 5. struct_mentions(b, sizes, by_value, vars)
  strset_reset(&g_dn_lvars, 64);
  {
    int32_t ps = 0, pb = 0, pd = 0, q = 0;
    while (q < blen) {
      uint8_t c = b[q];
      if (!word_tab[c]) { q++; continue; }
      if (c == 's' || c == 'u' || c == 'e') {
        if (c == 's' && q >= ps && mbc_starts_at_raw(b, q, blen, "sizeof", 6)) {
          int32_t r = -1;
          int32_t k = mbc_lskip_raw(b, q + 6, blen);
          if (k < blen && b[k] == '(') {
            int32_t j = tag_kw_su(b, mbc_lskip_raw(b, k + 1, blen), blen);
            if (j >= 0 && j < blen && start_tab[b[j]]) {
              int32_t e = j;
              while (e < blen && ident_tab[b[e]]) e++;
              int32_t rr = mbc_lskip_raw(b, e, blen);
              if (rr < blen && b[rr] == ')') {
                strset_intern(&g_dn_need, b + j, e - j, mbc_hash_raw(b + j, e - j), NULL);
                r = rr + 1;
              }
            }
          }
          ps = r >= 0 ? r : q + 1;
        }
        if (q >= pb) {
          int32_t r = -1;
          int32_t j = tag_kw_sue(b, q, blen);
          if (j >= 0 && j < blen && start_tab[b[j]]) {
            int32_t e = j;
            while (e < blen && ident_tab[b[e]]) e++;
            int32_t l = e;
            while (l > j) {
              if (mbc_boundary_raw(b, l, blen) && !star_after_raw(b, l, blen)) {
                int32_t nlen = l - j;
                if (!(nlen >= 4 && memcmp(b + j, "enum", 4) == 0 && mbc_boundary_raw(b + j, 4, nlen))) {
                  strset_intern(&g_dn_need, b + j, nlen, mbc_hash_raw(b + j, nlen), NULL);
                }
                r = l;
                break;
              }
              l--;
            }
          }
          pb = r >= 0 ? r : q + 1;
        }
        if (c != 'e' && q >= pd) {
          int32_t ns, ne, ts, te, st;
          int32_t r = decl_var_at_raw(b, q, blen, &ns, &ne, &ts, &te, &st);
          if (r >= 0) {
            dn_set_local(b + ns, ne - ns, ts, te - ts, st);
          }
          pd = r >= 0 ? r : q + 1;
        }
      }
      q++;
      while (q < blen && word_tab[b[q]]) q++;
    }
  }

  // 6. member_uses(b, var_f, acc_f)
  int32_t tp_slen = Moonbit_array_length(tp_slots);
  int32_t g_slen = Moonbit_array_length(g_slots);
  int32_t fat_len = Moonbit_array_length(f_at);
  if (g_dn_lvars.count == 0 && g_slen == 0) return 1;
  int32_t pv = 0, pa = 0, q = 0;
  while (q < blen) {
    uint8_t c = b[q];
    if (!ident_tab[c]) { q++; continue; }
    int32_t e = q;
    while (e < blen && ident_tab[b[e]]) e++;
    if (start_tab[c]) {
      // Fast reject: if b[e] is not whitespace, '-', '.', or '[', neither var_use nor access can match!
      if (e >= blen || !mem_follow_tab[b[e]]) {
        q = e;
        continue;
      }
      int32_t k0 = mbc_lskip_raw(b, e, blen);
      int32_t op0 = -1, r0 = -1;
      if (k0 < blen) {
        uint8_t kc = b[k0];
        if (kc == '-' && k0 + 1 < blen && b[k0 + 1] == '>') { op0 = 0; r0 = k0 + 2; }
        else if (kc == '[') { op0 = 1; r0 = k0 + 1; }
        else if (kc == '.') { op0 = 2; r0 = k0 + 1; }
      }
      if (op0 < 0) {
        q = e;
        continue;
      }
      int32_t h_cached = 0, has_h = 0;
      if (q >= pv) {
        h_cached = mbc_hash_raw(b + q, e - q);
        has_h = 1;
        int32_t li = dn_find_local(b + q, e - q, h_cached);
        if (li >= 0) {
          MbcLocalVar lv = g_dn_lvals[li];
          if (lv.ptrs == 0 || (lv.ptrs == 1 && op0 != 2)) {
            strset_intern(&g_dn_need, b + lv.type_off, lv.type_len,
                          mbc_hash_raw(b + lv.type_off, lv.type_len), NULL);
          }
        } else if (g_slen > 0) {
          int32_t gi = btab_find_raw(g_slots, g_slen, g_hashes, g_key_at, g_bytes, b + q, e - q, h_cached);
          if (gi >= 0) {
            int32_t ptrs = g_ptrs[gi];
            if (ptrs == 0 || (ptrs == 1 && op0 != 2)) {
              int32_t tid = g_tid[gi];
              int32_t ts = tp_key_at[tid], tlen = tp_key_at[tid + 1] - ts;
              strset_intern(&g_dn_need, tp_bytes + ts, tlen, tp_hashes[tid], NULL);
            }
          }
        }
        pv = r0;
      }
      if (q >= pa && op0 != 1) {
        size_t scnt = 0;
        int32_t cur = e;
        for (;;) {
          int32_t k = (cur == e) ? k0 : mbc_lskip_raw(b, cur, blen);
          int32_t op = -1, k2 = 0;
          if (mbc_starts_at_raw(b, k, blen, "->", 2)) { op = 0; k2 = k + 2; }
          else if (k < blen && b[k] == '.') { op = 1; k2 = k + 1; }
          else break;
          int32_t k3 = mbc_lskip_raw(b, k2, blen);
          if (!(k3 < blen && start_tab[b[k3]])) break;
          int32_t e3 = k3;
          while (e3 < blen && ident_tab[b[e3]]) e3++;
          if (scnt + 3 > g_dn_steps_cap) {
            size_t nc = g_dn_steps_cap ? g_dn_steps_cap * 2 : 64;
            while (nc < scnt + 3) nc *= 2;
            g_dn_steps = (int32_t *)realloc(g_dn_steps, nc * sizeof(int32_t));
            g_dn_steps_cap = nc;
          }
          g_dn_steps[scnt++] = op;
          g_dn_steps[scnt++] = k3;
          g_dn_steps[scnt++] = e3;
          cur = e3;
        }
        if (scnt > 0) {
          if (!has_h) { h_cached = mbc_hash_raw(b + q, e - q); has_h = 1; }
          const uint8_t *tptr = NULL;
          int32_t tlen = 0, thash = 0, ptrs = 0, tid = -1;
          int32_t li = dn_find_local(b + q, e - q, h_cached);
          if (li >= 0) {
            MbcLocalVar lv = g_dn_lvals[li];
            tptr = b + lv.type_off;
            tlen = lv.type_len;
            thash = mbc_hash_raw(tptr, tlen);
            ptrs = lv.ptrs;
            tid = tp_slen > 0 ? btab_find_raw(tp_slots, tp_slen, tp_hashes, tp_key_at, tp_bytes, tptr, tlen, thash) : -1;
          } else if (g_slen > 0) {
            int32_t gi = btab_find_raw(g_slots, g_slen, g_hashes, g_key_at, g_bytes, b + q, e - q, h_cached);
            if (gi >= 0) {
              tid = g_tid[gi];
              int32_t ts = tp_key_at[tid];
              tptr = tp_bytes + ts;
              tlen = tp_key_at[tid + 1] - ts;
              thash = tp_hashes[tid];
              ptrs = g_ptrs[gi];
            }
          }
          for (size_t si = 0; si < scnt && tptr != NULL; si += 3) {
            int32_t op = g_dn_steps[si];
            int32_t fs = g_dn_steps[si + 1];
            int32_t fe = g_dn_steps[si + 2];
            if ((op == 0) != (ptrs == 1)) break;
            strset_intern(&g_dn_need, tptr, tlen, thash, NULL);
            if (tid < 0 || tid + 1 >= fat_len) { tptr = NULL; break; }
            int32_t fh = mbc_hash_raw(b + fs, fe - fs);
            int32_t flen = fe - fs;
            int found_field = 0;
            for (int32_t fi = f_at[tid]; fi < f_at[tid + 1]; fi++) {
              if (f_hash[fi] == fh && f_nlen[fi] == flen &&
                  (flen == 0 || memcmp(f_nbytes + f_noff[fi], b + fs, (size_t)flen) == 0)) {
                tid = f_tid[fi];
                ptrs = f_ptrs[fi];
                int32_t ts = tp_key_at[tid];
                tptr = tp_bytes + ts;
                tlen = tp_key_at[tid + 1] - ts;
                thash = tp_hashes[tid];
                found_field = 1;
                break;
              }
            }
            if (!found_field) tptr = NULL;
          }
          pa = cur;
        } else {
          pa = e;
        }
      }
    }
    q = e;
  }
  return 1;
}

// Compute rank[0..n-1] for (k_text[k_at[a]..], d_text[d_at[a]..], a) via stable C merge sort.
int32_t *mbc_rank_pairs(moonbit_bytes_t k_text, int32_t *k_at, moonbit_bytes_t d_text, int32_t *d_at, int32_t n) {
  int32_t *rank = n > 0 ? moonbit_make_int32_array_raw(n) : moonbit_make_int32_array(0, 0);
  if (n <= 0) return rank;
  int32_t *order = (int32_t *)malloc((size_t)n * sizeof(int32_t));
  int32_t *tmp = (int32_t *)malloc((size_t)n * sizeof(int32_t));
  for (int32_t i = 0; i < n; i++) order[i] = i;
  int32_t *src = order, *dst = tmp;
  for (size_t width = 1; width < (size_t)n; width *= 2) {
    for (size_t lo = 0; lo < (size_t)n; lo += 2 * width) {
      int32_t mid = (int32_t)(lo + width < (size_t)n ? lo + width : (size_t)n);
      int32_t hi = (int32_t)(lo + 2 * width < (size_t)n ? lo + 2 * width : (size_t)n);
      int32_t i = (int32_t)lo, j = mid, k = (int32_t)lo;
      while (k < hi) {
        int take_left;
        if (i >= mid) {
          take_left = 0;
        } else if (j >= hi) {
          take_left = 1;
        } else {
          int32_t a = src[i], b = src[j];
          int32_t aks = k_at[a], aklen = k_at[a + 1] - aks;
          int32_t bks = k_at[b], bklen = k_at[b + 1] - bks;
          int32_t m = aklen < bklen ? aklen : bklen;
          int r = m > 0 ? memcmp(k_text + aks, k_text + bks, (size_t)m) : 0;
          if (r == 0) r = aklen - bklen;
          if (r == 0) {
            int32_t ads = d_at[a], adlen = d_at[a + 1] - ads;
            int32_t bds = d_at[b], bdlen = d_at[b + 1] - bds;
            int32_t m2 = adlen < bdlen ? adlen : bdlen;
            r = m2 > 0 ? memcmp(d_text + ads, d_text + bds, (size_t)m2) : 0;
            if (r == 0) r = adlen - bdlen;
          }
          take_left = r != 0 ? (r < 0) : (a < b);
        }
        dst[k++] = take_left ? src[i++] : src[j++];
      }
    }
    int32_t *sw = src; src = dst; dst = sw;
  }
  for (int32_t i = 0; i < n; i++) rank[src[i]] = i;
  free(order);
  free(tmp);
  return rank;
}

// Compute rank[0..n-1] for (e_text[e_at[a]..], a) via stable C merge sort.
int32_t *mbc_rank_single(moonbit_bytes_t e_text, int32_t *e_at, int32_t n) {
  int32_t *rank = n > 0 ? moonbit_make_int32_array_raw(n) : moonbit_make_int32_array(0, 0);
  if (n <= 0) return rank;
  int32_t *order = (int32_t *)malloc((size_t)n * sizeof(int32_t));
  int32_t *tmp = (int32_t *)malloc((size_t)n * sizeof(int32_t));
  for (int32_t i = 0; i < n; i++) order[i] = i;
  int32_t *src = order, *dst = tmp;
  for (size_t width = 1; width < (size_t)n; width *= 2) {
    for (size_t lo = 0; lo < (size_t)n; lo += 2 * width) {
      int32_t mid = (int32_t)(lo + width < (size_t)n ? lo + width : (size_t)n);
      int32_t hi = (int32_t)(lo + 2 * width < (size_t)n ? lo + 2 * width : (size_t)n);
      int32_t i = (int32_t)lo, j = mid, k = (int32_t)lo;
      while (k < hi) {
        int take_left;
        if (i >= mid) {
          take_left = 0;
        } else if (j >= hi) {
          take_left = 1;
        } else {
          int32_t a = src[i], b = src[j];
          int32_t as = e_at[a], alen = e_at[a + 1] - as;
          int32_t bs = e_at[b], blen = e_at[b + 1] - bs;
          int32_t m = alen < blen ? alen : blen;
          int r = m > 0 ? memcmp(e_text + as, e_text + bs, (size_t)m) : 0;
          if (r == 0) r = alen - blen;
          take_left = r != 0 ? (r < 0) : (a < b);
        }
        dst[k++] = take_left ? src[i++] : src[j++];
      }
    }
    int32_t *sw = src; src = dst; dst = sw;
  }
  for (int32_t i = 0; i < n; i++) rank[src[i]] = i;
  free(order);
  free(tmp);
  return rank;
}

static inline int has_m0_raw(const uint8_t *t, int32_t n) {
  if (n < 3) return 0;
  const uint8_t *cur = t, *last = t + n - 3;
  while (cur <= last) {
    const uint8_t *hit = (const uint8_t *)memchr(cur + 2, '0', (size_t)(last - cur) + 1);
    if (!hit) return 0;
    const uint8_t *cand = hit - 2;
    if (cand[0] == '_' && cand[1] == 'M') return 1;
    cur = cand + 1;
  }
  return 0;
}

// Fast single-pass scan of a declaration d[0..n] for own _M0 names & fn_type_def without allocating blank(d).
// Returns [fn_s, fn_e, own0_s, own0_e, ...] (fn_s == -1 if not a fn_type_def).
int32_t *mbc_decl_own_scan(moonbit_bytes_t d) {
  csplit_tabs_init();
  int32_t n = Moonbit_array_length(d);
  if (!has_m0_raw(d, n)) return moonbit_make_int32_array(0, 0);
  const uint8_t *b = d;
  if (needs_blank_raw(d, n)) {
    dn_ensure_buf(&g_dn_b, &g_dn_b_cap, (size_t)n + 1);
    blank_fast_raw(d, n, g_dn_b);
    b = g_dn_b;
  }
  int32_t stack_buf[64];
  int32_t *buf = stack_buf;
  size_t cap = 64, cnt = 2;
  buf[0] = -1;
  buf[1] = -1;
  int32_t li = mbc_lskip_raw(d, 0, n);
  if (!(li < n && d[li] == '#')) {
    int32_t p = 0;
    while (p < n) {
      while (p + 4 <= n && (sue_trig[b[p]] | sue_trig[b[p + 1]] | sue_trig[b[p + 2]] | sue_trig[b[p + 3]]) == 0) {
        p += 4;
      }
      if (p >= n) break;
      if (sue_trig[b[p]] && mbc_boundary_raw(b, p, n)) {
        int32_t j = tag_kw_sue(b, p, n);
        if (j >= 0 && j < n && start_tab[b[j]]) {
          int32_t e = j;
          while (e < n && ident_tab[b[e]]) e++;
          if (e - j >= 3 && b[j] == '_' && b[j + 1] == 'M' && b[j + 2] == '0') {
            if (cnt + 2 > cap) {
              size_t nc = cap * 2;
              int32_t *nb = (int32_t *)malloc(nc * sizeof(int32_t));
              memcpy(nb, buf, cnt * sizeof(int32_t));
              if (buf != stack_buf) free(buf);
              buf = nb;
              cap = nc;
            }
            buf[cnt++] = j;
            buf[cnt++] = e;
          }
          p = e;
          continue;
        }
      }
      p++;
    }
    // typedef ... _M0...;
    if (mbc_starts_at_raw(d, li, n, "typedef", 7) && mbc_boundary_raw(d, li + 7, n)) {
      int32_t rk = mbc_rskip_raw(b, n);
      if (rk > 0 && b[rk - 1] == ';') {
        int32_t e = rk - 1;
        while (e > 0 && space_tab[b[e - 1]]) e--;
        int32_t s = e;
        while (s > 0 && ident_tab[b[s - 1]]) s--;
        int32_t k = s;
        while (k < e && !start_tab[b[k]]) k++;
        if (k < e && e - k >= 3 && b[k] == '_' && b[k + 1] == 'M' && b[k + 2] == '0') {
          if (cnt + 2 > cap) {
            size_t nc = cap * 2;
            int32_t *nb = (int32_t *)malloc(nc * sizeof(int32_t));
            memcpy(nb, buf, cnt * sizeof(int32_t));
            if (buf != stack_buf) free(buf);
            buf = nb;
            cap = nc;
          }
          buf[cnt++] = k;
          buf[cnt++] = e;
        }
      }
    }
  }
  // fn_type_def(b): \s*struct\s+(_M0TW[A-Za-z0-9_$]*)\s*\{
  {
    int32_t bi = mbc_lskip_raw(b, 0, n);
    if (mbc_starts_at_raw(b, bi, n, "struct", 6)) {
      int32_t k = mbc_lskip_raw(b, bi + 6, n);
      if (k > bi + 6 && mbc_starts_at_raw(b, k, n, "_M0TW", 5)) {
        int32_t e = k + 5;
        while (e < n && ident_tab[b[e]]) e++;
        int32_t l = mbc_lskip_raw(b, e, n);
        if (l < n && b[l] == '{') {
          buf[0] = k;
          buf[1] = e;
        }
      }
    }
  }
  if (cnt == 2 && buf[0] < 0) {
    if (buf != stack_buf) free(buf);
    return moonbit_make_int32_array(0, 0);
  }
  int32_t *res = moonbit_make_int32_array_raw((int32_t)cnt);
  memcpy(res, buf, cnt * sizeof(int32_t));
  if (buf != stack_buf) free(buf);
  return res;
}

// Fast single-pass scan of extern e.t without memmem or unnecessary blanking:
// returns [nbv, bv0_s, bv0_e, ..., dv0_ns, dv0_ne, dv0_ts, dv0_te, dv0_stars, ...].
int32_t *mbc_extern_scan(moonbit_bytes_t e) {
  csplit_tabs_init();
  int32_t n = Moonbit_array_length(e);
  const uint8_t *b = e;
  if (needs_blank_raw(e, n)) {
    dn_ensure_buf(&g_dn_b, &g_dn_b_cap, (size_t)n + 1);
    blank_fast_raw(e, n, g_dn_b);
    b = g_dn_b;
  }
  int32_t stack_buf[64];
  int32_t *buf = stack_buf;
  size_t cap = 64, cnt = 1;
  buf[0] = 0; // nbv count (pairs)
  // by_value_all (4-byte unrolled sue_trig skip)
  {
    int32_t p = 0;
    while (p < n) {
      while (p + 4 <= n && (sue_trig[b[p]] | sue_trig[b[p + 1]] | sue_trig[b[p + 2]] | sue_trig[b[p + 3]]) == 0) {
        p += 4;
      }
      if (p >= n) break;
      uint8_t c = b[p];
      if (sue_trig[c] && mbc_boundary_raw(b, p, n)) {
        int32_t j = tag_kw_sue(b, p, n);
        if (j >= 0 && j < n && start_tab[b[j]]) {
          int32_t en = j;
          while (en < n && ident_tab[b[en]]) en++;
          int32_t l = en;
          int matched = 0;
          while (l > j) {
            if (mbc_boundary_raw(b, l, n) && !star_after_raw(b, l, n)) {
              if (cnt + 2 > cap) {
                size_t nc = cap * 2;
                int32_t *nb = (int32_t *)malloc(nc * sizeof(int32_t));
                memcpy(nb, buf, cnt * sizeof(int32_t));
                if (buf != stack_buf) free(buf);
                buf = nb;
                cap = nc;
              }
              buf[cnt++] = j;
              buf[cnt++] = l;
              buf[0]++;
              p = l;
              matched = 1;
              break;
            }
            l--;
          }
          if (matched) continue;
        }
      }
      p++;
    }
  }
  // decl_vars (unconditional 4-byte sue_trig scan for exact parity even with `$` in identifiers)
  {
    int32_t p = 0;
    while (p < n) {
      while (p + 4 <= n && (sue_trig[b[p]] | sue_trig[b[p + 1]] | sue_trig[b[p + 2]] | sue_trig[b[p + 3]]) == 0) {
        p += 4;
      }
      if (p >= n) break;
      uint8_t c = b[p];
      if ((c == 's' || c == 'u') && mbc_boundary_raw(b, p, n)) {
        int32_t ns, ne, ts, te, st;
        int32_t r = decl_var_at_raw(b, p, n, &ns, &ne, &ts, &te, &st);
        if (r >= 0) {
          if (cnt + 5 > cap) {
            size_t nc = cap * 2;
            int32_t *nb = (int32_t *)malloc(nc * sizeof(int32_t));
            memcpy(nb, buf, cnt * sizeof(int32_t));
            if (buf != stack_buf) free(buf);
            buf = nb;
            cap = nc;
          }
          buf[cnt++] = ns;
          buf[cnt++] = ne;
          buf[cnt++] = ts;
          buf[cnt++] = te;
          buf[cnt++] = st;
          p = r;
          continue;
        }
      }
      p++;
    }
  }
  if (cnt == 1) {
    if (buf != stack_buf) free(buf);
    return moonbit_make_int32_array(0, 0);
  }
  int32_t *res = moonbit_make_int32_array_raw((int32_t)cnt);
  memcpy(res, buf, cnt * sizeof(int32_t));
  if (buf != stack_buf) free(buf);
  return res;
}

// Fast search for `moonbit_string_literal_<ident>` in tv[start:start+n].
// Returns [s0, e0, s1, e1, ...] relative to start.
int32_t *mbc_find_str_lits(moonbit_bytes_t tv, int32_t start, int32_t n) {
  csplit_tabs_init();
  static const char lit[] = "moonbit_string_literal_";
  if (n < 23) return moonbit_make_int32_array(0, 0);
  const uint8_t *t = tv + start;
  int32_t stack_buf[64];
  int32_t *buf = stack_buf;
  size_t cap = 64, cnt = 0;
  int32_t p = 0;
  while (p + 23 <= n) {
    const uint8_t *cur = t + p;
    const uint8_t *last = t + n - 23;
    const uint8_t *found = NULL;
    while (cur <= last) {
      const uint8_t *hit = (const uint8_t *)memchr(cur + 13, 'g', (size_t)(last - cur) + 1);
      if (!hit) break;
      const uint8_t *cand = hit - 13;
      if (cand[0] == 'm' && cand[22] == '_' && memcmp(cand, lit, 23) == 0) {
        found = cand;
        break;
      }
      cur = cand + 1;
    }
    if (!found) break;
    int32_t s = (int32_t)(found - t);
    int32_t e = s + 23;
    while (e < n && ident_tab[t[e]]) e++;
    if (cnt + 2 > cap) {
      size_t nc = cap * 2;
      int32_t *nb = (int32_t *)malloc(nc * sizeof(int32_t));
      memcpy(nb, buf, cnt * sizeof(int32_t));
      if (buf != stack_buf) free(buf);
      buf = nb;
      cap = nc;
    }
    buf[cnt++] = s;
    buf[cnt++] = e;
    p = e;
  }
  int32_t *res = cnt > 0 ? moonbit_make_int32_array_raw((int32_t)cnt) : moonbit_make_int32_array(0, 0);
  if (cnt > 0) memcpy(res, buf, cnt * sizeof(int32_t));
  if (buf != stack_buf) free(buf);
  return res;
}
