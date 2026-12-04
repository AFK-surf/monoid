#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static int64_t hc_stat_mtime_ms(const struct stat *st) {
#ifdef __APPLE__
  return (int64_t)st->st_mtimespec.tv_sec * 1000LL + (int64_t)(st->st_mtimespec.tv_nsec / 1000000L);
#else
  return (int64_t)st->st_mtim.tv_sec * 1000LL + (int64_t)(st->st_mtim.tv_nsec / 1000000L);
#endif
}

int hc_path_stat(const char *path, int follow, int64_t *out_size, int64_t *out_mtime_ms) {
  if (!path || path[0] == '\0') return -EINVAL;
  struct stat st;
  int rc = follow ? stat(path, &st) : lstat(path, &st);
  if (rc < 0) return -errno;
  if (out_size) *out_size = S_ISDIR(st.st_mode) ? 0 : (int64_t)st.st_size;
  if (out_mtime_ms) *out_mtime_ms = hc_stat_mtime_ms(&st);
  if (S_ISLNK(st.st_mode)) return 3;
  if (S_ISDIR(st.st_mode)) return 2;
  return 1;
}

// A folder's names, each ended by a NUL (a name may hold any other byte, a line break too).
char *hc_path_read_dir(const char *path, int32_t *out_len) {
  if (out_len) *out_len = 0;
  if (!path || path[0] == '\0') return NULL;
  DIR *d = opendir(path);
  if (!d) return NULL;
  size_t cap = 512, used = 0;
  char *buf = (char *)malloc(cap);
  if (!buf) { closedir(d); return NULL; }
  struct dirent *ent;
  while ((ent = readdir(d)) != NULL) {
    if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
    size_t n = strlen(ent->d_name);
    while (used + n + 2 > cap) {
      cap *= 2;
      char *nb = (char *)realloc(buf, cap);
      if (!nb) { free(buf); closedir(d); return NULL; }
      buf = nb;
    }
    memcpy(buf + used, ent->d_name, n);
    used += n;
    buf[used++] = '\0';
  }
  closedir(d);
  buf[used] = '\0';
  if (out_len) *out_len = (int32_t)used;
  return buf;
}

char *hc_path_read_range(const char *path, int64_t offset, int64_t length, int32_t *out_len, int64_t *out_total, int64_t *out_mtime_ms) {
  if (out_len) *out_len = 0;
  if (out_total) *out_total = 0;
  if (out_mtime_ms) *out_mtime_ms = 0;
  if (!path || offset < 0) return NULL;
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return NULL;
  struct stat st;
  if (fstat(fd, &st) < 0 || S_ISDIR(st.st_mode)) { close(fd); return NULL; }
  if (out_total) *out_total = (int64_t)st.st_size;
  if (out_mtime_ms) *out_mtime_ms = hc_stat_mtime_ms(&st);
  int64_t avail = (int64_t)st.st_size - offset;
  if (avail < 0) avail = 0;
  int64_t want64 = (length < 0 || length > avail) ? avail : length;
  if (want64 > 64 * 1024 * 1024) want64 = 64 * 1024 * 1024;
  int32_t want = (int32_t)want64;
  char *buf = (char *)malloc((size_t)want + 1);
  if (!buf) { close(fd); return NULL; }
  int32_t got = 0;
  while (got < want) {
    ssize_t n = pread(fd, buf + got, (size_t)(want - got), (off_t)(offset + got));
    if (n <= 0) {
      if (n < 0 && errno == EINTR) continue;
      break;
    }
    got += (int32_t)n;
  }
  buf[got] = '\0';
  close(fd);
  if (out_len) *out_len = got;
  return buf;
}

int hc_path_write_at(const char *path, int64_t offset, const char *data, int32_t len, int create_flag, int64_t *out_size) {
  if (!path || offset < 0 || len < 0) return -EINVAL;
  int flags = O_RDWR | O_NOFOLLOW | O_CLOEXEC | (create_flag == 2 ? (O_CREAT | O_EXCL) : (create_flag ? O_CREAT : 0));
  mode_t mode = (create_flag == 2) ? 0600 : 0644;
  int fd = open(path, flags, mode);
  if (fd < 0) return (errno == ELOOP) ? -1001 : -errno;
  struct stat st;
  if (fstat(fd, &st) < 0 || !S_ISREG(st.st_mode)) {
    close(fd);
    return -1001;
  }
  int32_t done = 0;
  while (done < len) {
    ssize_t n = pwrite(fd, data + done, (size_t)(len - done), (off_t)(offset + done));
    if (n < 0) {
      if (errno == EINTR) continue;
      int e = -errno;
      close(fd);
      return e;
    }
    done += (int32_t)n;
  }
  if (fstat(fd, &st) == 0 && out_size) *out_size = (int64_t)st.st_size;
  close(fd);
  return 0;
}

int hc_path_write_atomic(const char *path, const char *data, int32_t len) {
  if (!path || len < 0) return -EINVAL;
  char tmp[PATH_MAX];
  int n = snprintf(tmp, sizeof(tmp), "%s.tmp.%ld.%d", path, (long)getpid(), rand());
  if (n <= 0 || (size_t)n >= sizeof(tmp)) return -ENAMETOOLONG;
  int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
  if (fd < 0) return -errno;
  int32_t done = 0;
  while (done < len) {
    ssize_t w = write(fd, data + done, (size_t)(len - done));
    if (w < 0) {
      if (errno == EINTR) continue;
      int e = -errno;
      close(fd);
      unlink(tmp);
      return e;
    }
    done += (int32_t)w;
  }
  (void)fsync(fd);
  close(fd);
  if (rename(tmp, path) < 0) {
    int e = -errno;
    unlink(tmp);
    return e;
  }
  return 0;
}

int hc_path_rename(const char *src, const char *dst) {
  return (src && dst && rename(src, dst) == 0) ? 0 : -errno;
}

int hc_path_unlink(const char *path) {
  return (path && unlink(path) == 0) ? 0 : -errno;
}

// 1 when `path` (not followed) is a folder of this user's alone: no link, owned by the effective user, nothing for
// group or others. The temporary files are everyone's.
int hc_path_private_dir(const char *path) {
  struct stat st;
  if (!path || lstat(path, &st) != 0) return 0;
  return S_ISDIR(st.st_mode) && st.st_uid == geteuid() && (st.st_mode & 077) == 0;
}

long long hc_euid(void) { return (long long)geteuid(); }

int hc_path_mkdir(const char *path, int mode) {
  return (path && mkdir(path, (mode_t)mode) == 0) ? 0 : -errno;
}

int hc_path_rmdir(const char *path) {
  return (path && rmdir(path) == 0) ? 0 : -errno;
}

int hc_path_sync(const char *path) {
  if (!path) return -EINVAL;
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return -errno;
  int r = fsync(fd);
  close(fd);
  return r == 0 ? 0 : -errno;
}

char *hc_random_hex(int32_t nbytes, int32_t *out_len) {
  if (out_len) *out_len = 0;
  if (nbytes <= 0 || nbytes > 64) return NULL;
  unsigned char raw[64];
  int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
  if (fd < 0) return NULL;
  int32_t got = 0;
  while (got < nbytes) {
    ssize_t n = read(fd, raw + got, (size_t)(nbytes - got));
    if (n <= 0) { close(fd); return NULL; }
    got += (int32_t)n;
  }
  close(fd);
  static const char hex[] = "0123456789abcdef";
  char *out = (char *)malloc((size_t)(nbytes * 2) + 1);
  if (!out) return NULL;
  for (int32_t i = 0; i < nbytes; i++) {
    out[i * 2] = hex[(raw[i] >> 4) & 15];
    out[i * 2 + 1] = hex[raw[i] & 15];
  }
  out[nbytes * 2] = '\0';
  if (out_len) *out_len = nbytes * 2;
  return out;
}
