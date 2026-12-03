#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#include <pthread.h>
#include <sys/event.h>
#include <sys/resource.h>
#include <util.h>
#else
#include <pty.h>
#include <sys/inotify.h>
#endif
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

// Opens a trusted canonical root directory as a pinned dirfd.
int hc_fs_open_root(const char *abs_path) {
  if (!abs_path || abs_path[0] != '/') return -EINVAL;
  int fd = open(abs_path, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  return fd < 0 ? -errno : fd;
}

int hc_fs_close_root(int root_fd) {
  if (root_fd < 0) return 0;
  return close(root_fd) == 0 ? 0 : -errno;
}

// Returns realpath of an existing directory/file (used for canonical root pinning & overlap check).
char *hc_fs_realpath_raw(const char *path, int32_t *out_len) {
  if (out_len) *out_len = 0;
  if (!path || path[0] == '\0') return NULL;
  char *rp = realpath(path, NULL);
  if (!rp) return NULL;
  if (out_len) *out_len = (int32_t)strlen(rp);
  return rp;
}

// Component-by-component openat(O_NOFOLLOW) traversal starting strictly from a trusted root_fd.
static int hc_open_dir_chain_fd(int root_fd, const char *rel, int open_leaf_dir, int *out_dirfd, char *leaf_out, size_t leaf_cap) {
  if (root_fd < 0 || !rel) return -EINVAL;
  int dirfd = fcntl(root_fd, F_DUPFD_CLOEXEC, 3);
  if (dirfd < 0) return -errno;
  if (rel[0] == '\0') {
    if (open_leaf_dir) {
      *out_dirfd = dirfd;
      if (leaf_out && leaf_cap > 0) leaf_out[0] = '\0';
      return 0;
    }
    close(dirfd);
    return -EINVAL;
  }
  if (rel[0] == '/') {
    close(dirfd);
    return -EACCES;
  }
  const char *p = rel;
  while (*p != '\0') {
    const char *slash = strchr(p, '/');
    size_t seg_len = slash ? (size_t)(slash - p) : strlen(p);
    if (seg_len == 0 || seg_len >= NAME_MAX) {
      close(dirfd);
      return -EINVAL;
    }
    if ((seg_len == 1 && p[0] == '.') || (seg_len == 2 && p[0] == '.' && p[1] == '.')) {
      close(dirfd);
      return -EACCES;
    }
    char seg[NAME_MAX + 1];
    memcpy(seg, p, seg_len);
    seg[seg_len] = '\0';
    if (!slash && !open_leaf_dir) {
      if (!leaf_out || seg_len + 1 > leaf_cap) {
        close(dirfd);
        return -ENAMETOOLONG;
      }
      memcpy(leaf_out, seg, seg_len + 1);
      *out_dirfd = dirfd;
      return 0;
    }
    int next = openat(dirfd, seg, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    close(dirfd);
    if (next < 0) return -errno;
    dirfd = next;
    if (!slash) {
      *out_dirfd = dirfd;
      if (leaf_out && leaf_cap > 0) leaf_out[0] = '\0';
      return 0;
    }
    p = slash + 1;
    if (*p == '\0') {
      close(dirfd);
      return -EINVAL;
    }
  }
  *out_dirfd = dirfd;
  if (leaf_out && leaf_cap > 0) leaf_out[0] = '\0';
  return 0;
}

int hc_fs_stat(int root_fd, const char *rel, int64_t *out_size, int64_t *out_mtime_ms) {
  int dirfd = -1;
  char leaf[NAME_MAX + 1];
  int rc;
  struct stat st;
  if (!rel || rel[0] == '\0') {
    rc = hc_open_dir_chain_fd(root_fd, "", 1, &dirfd, NULL, 0);
    if (rc < 0) return rc;
    if (fstat(dirfd, &st) < 0) {
      int e = -errno;
      close(dirfd);
      return e;
    }
    close(dirfd);
  } else {
    rc = hc_open_dir_chain_fd(root_fd, rel, 0, &dirfd, leaf, sizeof(leaf));
    if (rc < 0) return rc;
    if (fstatat(dirfd, leaf, &st, AT_SYMLINK_NOFOLLOW) < 0) {
      int e = -errno;
      close(dirfd);
      return e;
    }
    close(dirfd);
  }
  if (S_ISLNK(st.st_mode)) return -ELOOP;
  if (out_size) *out_size = S_ISDIR(st.st_mode) ? 0 : (int64_t)st.st_size;
#ifdef __APPLE__
  if (out_mtime_ms) *out_mtime_ms = (int64_t)st.st_mtimespec.tv_sec * 1000LL + (int64_t)(st.st_mtimespec.tv_nsec / 1000000L);
#else
  if (out_mtime_ms) *out_mtime_ms = (int64_t)st.st_mtim.tv_sec * 1000LL + (int64_t)(st.st_mtim.tv_nsec / 1000000L);
#endif
  if (S_ISDIR(st.st_mode)) return 2;
  if (S_ISREG(st.st_mode)) return 1;
  return -EACCES;
}

int hc_fs_mkdir(int root_fd, const char *rel) {
  int dirfd = -1;
  char leaf[NAME_MAX + 1];
  int rc = hc_open_dir_chain_fd(root_fd, rel, 0, &dirfd, leaf, sizeof(leaf));
  if (rc < 0) return rc;
  int r = mkdirat(dirfd, leaf, 0755);
  int e = r < 0 ? -errno : 0;
  close(dirfd);
  return e;
}

int hc_fs_open_dir_under(int root_fd, const char *rel) {
  int dirfd = -1;
  int rc = hc_open_dir_chain_fd(root_fd, rel, 1, &dirfd, NULL, 0);
  if (rc < 0) return rc;
  return dirfd;
}

int hc_fs_unlink(int root_fd, const char *rel, int is_dir) {
  int dirfd = -1;
  char leaf[NAME_MAX + 1];
  int rc = hc_open_dir_chain_fd(root_fd, rel, 0, &dirfd, leaf, sizeof(leaf));
  if (rc < 0) return rc;
  struct stat st;
  if (fstatat(dirfd, leaf, &st, AT_SYMLINK_NOFOLLOW) < 0) {
    int e = -errno;
    close(dirfd);
    return e;
  }
  if (S_ISLNK(st.st_mode)) {
    close(dirfd);
    return -ELOOP;
  }
  int flags = is_dir ? AT_REMOVEDIR : 0;
  int r = unlinkat(dirfd, leaf, flags);
  int e = r < 0 ? -errno : 0;
  close(dirfd);
  return e;
}

char *hc_fs_read_at(int root_fd, const char *rel, int64_t offset, int32_t length, int32_t *out_len, int64_t *out_total) {
  if (out_len) *out_len = 0;
  if (out_total) *out_total = 0;
  if (offset < 0 || length < 0) return NULL;
  int dirfd = -1;
  char leaf[NAME_MAX + 1];
  int rc = hc_open_dir_chain_fd(root_fd, rel, 0, &dirfd, leaf, sizeof(leaf));
  if (rc < 0) return NULL;
  int fd = openat(dirfd, leaf, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
  close(dirfd);
  if (fd < 0) return NULL;
  struct stat st;
  if (fstat(fd, &st) < 0 || !S_ISREG(st.st_mode)) {
    close(fd);
    return NULL;
  }
  if (out_total) *out_total = (int64_t)st.st_size;
  int64_t avail = (int64_t)st.st_size - offset;
  if (avail < 0) avail = 0;
  int32_t want = (int64_t)length < avail ? length : (int32_t)avail;
  char *buf = (char *)malloc((size_t)want + 1);
  if (!buf) {
    close(fd);
    return NULL;
  }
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

int64_t hc_fs_write_at(int root_fd, const char *rel, int64_t offset, const char *data, int32_t len, int create_flag, int truncate_flag) {
  if (offset < 0 || len < 0) return -EINVAL;
  int dirfd = -1;
  char leaf[NAME_MAX + 1];
  int rc = hc_open_dir_chain_fd(root_fd, rel, 0, &dirfd, leaf, sizeof(leaf));
  if (rc < 0) return rc;
  int flags = O_RDWR | O_NOFOLLOW | O_CLOEXEC | (create_flag ? O_CREAT : 0);
  int fd = openat(dirfd, leaf, flags, 0644);
  close(dirfd);
  if (fd < 0) return -errno;
  struct stat st;
  if (fstat(fd, &st) < 0 || !S_ISREG(st.st_mode)) {
    close(fd);
    return -EACCES;
  }
  int32_t written = 0;
  while (written < len) {
    ssize_t n = pwrite(fd, data + written, (size_t)(len - written), (off_t)(offset + written));
    if (n < 0) {
      if (errno == EINTR) continue;
      int e = -errno;
      close(fd);
      return e;
    }
    written += (int32_t)n;
  }
  if (truncate_flag && ftruncate(fd, (off_t)(offset + written)) < 0) {
    int e = -errno;
    close(fd);
    return e;
  }
  if (fstat(fd, &st) < 0) {
    int e = -errno;
    close(fd);
    return e;
  }
  close(fd);
  return (int64_t)st.st_size;
}

char *hc_fs_list(int root_fd, const char *rel, int32_t *out_len) {
  if (out_len) *out_len = 0;
  int dirfd = -1;
  int rc = hc_open_dir_chain_fd(root_fd, rel ? rel : "", 1, &dirfd, NULL, 0);
  if (rc < 0) return NULL;
  DIR *d = fdopendir(dirfd);
  if (!d) {
    close(dirfd);
    return NULL;
  }
  size_t cap = 512, used = 0;
  char *buf = (char *)malloc(cap);
  if (!buf) {
    closedir(d);
    return NULL;
  }
  struct dirent *ent;
  while ((ent = readdir(d)) != NULL) {
    if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
    struct stat st;
    if (fstatat(dirfd, ent->d_name, &st, AT_SYMLINK_NOFOLLOW) < 0) continue;
    if (S_ISLNK(st.st_mode)) continue;
    char kind = S_ISDIR(st.st_mode) ? 'D' : (S_ISREG(st.st_mode) ? 'F' : 0);
    if (!kind) continue;
    char line[NAME_MAX + 64];
    int64_t sz = S_ISDIR(st.st_mode) ? 0 : (int64_t)st.st_size;
    int n = snprintf(line, sizeof(line), "%c\t%lld\t%s\n", kind, (long long)sz, ent->d_name);
    if (n <= 0) continue;
    while (used + (size_t)n + 1 > cap) {
      cap *= 2;
      char *nb = (char *)realloc(buf, cap);
      if (!nb) {
        free(buf);
        closedir(d);
        return NULL;
      }
      buf = nb;
    }
    memcpy(buf + used, line, (size_t)n);
    used += (size_t)n;
  }
  buf[used] = '\0';
  closedir(d);
  if (out_len) *out_len = (int32_t)used;
  return buf;
}

int hc_symlink(const char *target, const char *linkpath) {
  return symlink(target, linkpath) == 0 ? 0 : -errno;
}

int hc_mkdir_p(const char *path) {
  if (!path || path[0] == '\0') return -EINVAL;
  char buf[PATH_MAX];
  size_t len = strlen(path);
  if (len >= sizeof(buf)) return -ENAMETOOLONG;
  memcpy(buf, path, len + 1);
  for (size_t i = 1; i < len; i++) {
    if (buf[i] == '/') {
      buf[i] = '\0';
      if (mkdir(buf, 0755) < 0 && errno != EEXIST) return -errno;
      buf[i] = '/';
    }
  }
  if (mkdir(buf, 0755) < 0 && errno != EEXIST) return -errno;
  return 0;
}

int hc_write_raw(const char *path, const char *data, int32_t len) {
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
  if (fd < 0) return -errno;
  int32_t done = 0;
  while (done < len) {
    ssize_t n = write(fd, data + done, (size_t)(len - done));
    if (n < 0) {
      if (errno == EINTR) continue;
      int e = -errno;
      close(fd);
      return e;
    }
    done += (int32_t)n;
  }
  close(fd);
  return 0;
}

#ifdef __APPLE__
typedef struct hc_watch_node {
  int rfd;
  int wfd;
  int kq;
  int *fds;
  int nfds;
  int cap;
  pthread_mutex_t mu;
  struct hc_watch_node *next;
} hc_watch_node_t;

static pthread_mutex_t g_hc_watch_mu = PTHREAD_MUTEX_INITIALIZER;
static hc_watch_node_t *g_hc_watches = NULL;

static void *hc_watch_thread(void *arg) {
  hc_watch_node_t *w = (hc_watch_node_t *)arg;
  struct kevent evs[16];
  for (;;) {
    int n = kevent(w->kq, NULL, 0, evs, 16, NULL);
    if (n < 0) {
      if (errno == EINTR) continue;
      break;
    }
    int closed = 0, changed = 0;
    for (int i = 0; i < n; ++i) {
      if (evs[i].filter == EVFILT_READ && (int)evs[i].ident == w->wfd) {
        if (evs[i].flags & (EV_EOF | EV_ERROR)) closed = 1;
      } else if (evs[i].filter == EVFILT_VNODE) {
        changed = 1;
      }
    }
    if (closed) break;
    if (changed) {
      unsigned char b = 1;
      ssize_t r = send(w->wfd, &b, 1, 0);
      (void)r;
    }
  }
  pthread_mutex_lock(&g_hc_watch_mu);
  hc_watch_node_t **pp = &g_hc_watches;
  while (*pp) {
    if (*pp == w) { *pp = w->next; break; }
    pp = &(*pp)->next;
  }
  pthread_mutex_unlock(&g_hc_watch_mu);
  pthread_mutex_lock(&w->mu);
  for (int i = 0; i < w->nfds; ++i) close(w->fds[i]);
  free(w->fds);
  pthread_mutex_unlock(&w->mu);
  pthread_mutex_destroy(&w->mu);
  close(w->wfd);
  close(w->kq);
  free(w);
  return NULL;
}

int hc_watch_open(void) {
  int sp[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sp) < 0) return -1;
  int yes = 1;
  for (int i = 0; i < 2; ++i) {
    int fl = fcntl(sp[i], F_GETFL, 0);
    if (fcntl(sp[i], F_SETFD, FD_CLOEXEC) < 0 || fl < 0 || fcntl(sp[i], F_SETFL, fl | O_NONBLOCK) < 0) {
      close(sp[0]); close(sp[1]);
      return -1;
    }
    (void)setsockopt(sp[i], SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
  }
  int kq = kqueue();
  if (kq < 0 || fcntl(kq, F_SETFD, FD_CLOEXEC) < 0) {
    if (kq >= 0) close(kq);
    close(sp[0]); close(sp[1]);
    return -1;
  }
  struct kevent ev;
  EV_SET(&ev, (uintptr_t)sp[1], EVFILT_READ, EV_ADD | EV_ENABLE, 0, 0, NULL);
  if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) {
    close(kq); close(sp[0]); close(sp[1]);
    return -1;
  }
  hc_watch_node_t *w = (hc_watch_node_t *)calloc(1, sizeof(*w));
  if (!w) { close(kq); close(sp[0]); close(sp[1]); return -1; }
  w->rfd = sp[0];
  w->wfd = sp[1];
  w->kq = kq;
  pthread_mutex_init(&w->mu, NULL);
  pthread_mutex_lock(&g_hc_watch_mu);
  w->next = g_hc_watches;
  g_hc_watches = w;
  pthread_mutex_unlock(&g_hc_watch_mu);
  pthread_attr_t attr;
  pthread_attr_init(&attr);
  pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
  pthread_t th;
  int rc = pthread_create(&th, &attr, hc_watch_thread, w);
  pthread_attr_destroy(&attr);
  if (rc != 0) {
    pthread_mutex_lock(&g_hc_watch_mu);
    hc_watch_node_t **pp = &g_hc_watches;
    while (*pp) {
      if (*pp == w) { *pp = w->next; break; }
      pp = &(*pp)->next;
    }
    pthread_mutex_unlock(&g_hc_watch_mu);
    pthread_mutex_destroy(&w->mu);
    close(kq); close(sp[0]); close(sp[1]);
    free(w);
    return -1;
  }
  return sp[0];
}

int hc_watch_add(int ifd, const char *path) {
  int dfd = open(path, O_EVTONLY | O_CLOEXEC);
  if (dfd < 0) return -1;
  pthread_mutex_lock(&g_hc_watch_mu);
  hc_watch_node_t *w = g_hc_watches;
  while (w && w->rfd != ifd) w = w->next;
  if (!w) {
    pthread_mutex_unlock(&g_hc_watch_mu);
    close(dfd);
    return -1;
  }
  pthread_mutex_lock(&w->mu);
  if (w->nfds == w->cap) {
    int ncap = w->cap ? w->cap * 2 : 4;
    int *nf = (int *)realloc(w->fds, (size_t)ncap * sizeof(int));
    if (!nf) {
      pthread_mutex_unlock(&w->mu);
      pthread_mutex_unlock(&g_hc_watch_mu);
      close(dfd);
      return -1;
    }
    w->fds = nf;
    w->cap = ncap;
  }
  struct kevent ev;
  unsigned int fflags = NOTE_WRITE | NOTE_EXTEND | NOTE_ATTRIB | NOTE_LINK | NOTE_RENAME | NOTE_DELETE | NOTE_REVOKE;
  EV_SET(&ev, (uintptr_t)dfd, EVFILT_VNODE, EV_ADD | EV_CLEAR, fflags, 0, NULL);
  if (kevent(w->kq, &ev, 1, NULL, 0, NULL) < 0) {
    pthread_mutex_unlock(&w->mu);
    pthread_mutex_unlock(&g_hc_watch_mu);
    close(dfd);
    return -1;
  }
  w->fds[w->nfds++] = dfd;
  pthread_mutex_unlock(&w->mu);
  pthread_mutex_unlock(&g_hc_watch_mu);
  return dfd;
}
#else
int hc_watch_open(void) {
  return inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
}

int hc_watch_add(int ifd, const char *path) {
  uint32_t mask = IN_CREATE | IN_DELETE | IN_MODIFY | IN_MOVED_FROM | IN_MOVED_TO | IN_ATTRIB | IN_DELETE_SELF | IN_MOVE_SELF;
  return inotify_add_watch(ifd, path, mask);
}
#endif

int hc_watch_drain(int ifd) {
  char buf[4096];
  int total = 0;
  for (;;) {
    ssize_t n = read(ifd, buf, sizeof(buf));
    if (n <= 0) break;
    total += (int)n;
  }
  return total;
}

#ifdef __APPLE__
extern int __getdirentries64(int fd, void *buf, size_t nbytes, off_t *basep);

// Async-signal-safe fail-closed FD closing after fork(): closes all fds >= 3 so descriptors
// opened concurrently before fcntl(FD_CLOEXEC) cannot leak into the PTY shell child.
// Refuses to exec (_exit(127)) if /dev/fd enumeration fails or cannot confirm full cleanup.
static void hc_close_fds_from_3(void) {
  for (int pass = 0; pass < 64; ++pass) {
    int dirfd = open("/dev/fd", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (dirfd < 0) {
      struct rlimit rl;
      if (getrlimit(RLIMIT_NOFILE, &rl) != 0 || rl.rlim_cur == RLIM_INFINITY || rl.rlim_cur > 65536) {
        _exit(127);
      }
      for (int fd = 3; fd < (int)rl.rlim_cur; ++fd) {
        if (close(fd) < 0 && errno != EBADF && errno != EINTR) _exit(127);
      }
      return;
    }
    int to_close[256];
    int count = 0;
    char buf[4096];
    off_t base = 0;
    for (;;) {
      int n = __getdirentries64(dirfd, buf, sizeof(buf), &base);
      if (n < 0) {
        if (errno == EINTR) continue;
        close(dirfd);
        _exit(127);
      }
      if (n == 0) break;
      int off = 0;
      while (off < n) {
        struct dirent *de = (struct dirent *)(buf + off);
        if (de->d_reclen == 0 || off + de->d_reclen > n) {
          close(dirfd);
          _exit(127);
        }
        off += de->d_reclen;
        const char *s = de->d_name;
        if (s[0] < '0' || s[0] > '9') continue;
        int fd = 0;
        int ok = 1;
        for (; *s; ++s) {
          if (*s < '0' || *s > '9' || fd > 100000000) { ok = 0; break; }
          fd = fd * 10 + (*s - '0');
        }
        if (ok && fd >= 3 && fd != dirfd && count < 256) {
          to_close[count++] = fd;
        }
      }
      if (count >= 256) break;
    }
    close(dirfd);
    if (count == 0) return;
    for (int i = 0; i < count; ++i) {
      if (close(to_close[i]) < 0 && errno != EBADF && errno != EINTR) _exit(127);
    }
  }
  _exit(127);
}
#endif

int hc_pty_spawn(const char *cmd, const char *cwd, int cols, int rows, int *out_pid) {
  struct winsize ws;
  memset(&ws, 0, sizeof(ws));
  ws.ws_col = (unsigned short)(cols > 0 ? cols : 80);
  ws.ws_row = (unsigned short)(rows > 0 ? rows : 24);
  int master = -1, slave = -1;
  if (openpty(&master, &slave, NULL, NULL, &ws) < 0) return -errno;
  fcntl(master, F_SETFD, FD_CLOEXEC);
  int flags = fcntl(master, F_GETFL, 0);
  if (flags >= 0) fcntl(master, F_SETFL, flags | O_NONBLOCK);
  pid_t pid = fork();
  if (pid < 0) {
    int e = -errno;
    close(master);
    close(slave);
    return e;
  }
  if (pid == 0) {
    close(master);
    setsid();
    ioctl(slave, TIOCSCTTY, 0);
    dup2(slave, 0);
    dup2(slave, 1);
    dup2(slave, 2);
    if (slave > 2) close(slave);
#ifdef __APPLE__
    hc_close_fds_from_3();
#endif
    if (cwd && cwd[0] != '\0') {
      if (chdir(cwd) != 0) _exit(126);
    }
    const char *sh = "/bin/sh";
    if (cmd && cmd[0] != '\0') {
      execl(sh, "sh", "-c", cmd, (char *)NULL);
    } else {
      execl(sh, "sh", (char *)NULL);
    }
    _exit(127);
  }
  close(slave);
  if (out_pid) *out_pid = (int)pid;
  return master;
}

int hc_pty_resize(int master_fd, int cols, int rows) {
  struct winsize ws;
  memset(&ws, 0, sizeof(ws));
  ws.ws_col = (unsigned short)cols;
  ws.ws_row = (unsigned short)rows;
  return ioctl(master_fd, TIOCSWINSZ, &ws) == 0 ? 0 : -errno;
}

int hc_pty_kill_reap(int pid) {
  if (pid <= 0) return 0;
  kill(-pid, SIGKILL);
  kill(pid, SIGKILL);
  int status = 0;
  if (waitpid(pid, &status, 0) < 0) return -errno;
  return WIFEXITED(status) ? WEXITSTATUS(status) : -1;
}

int hc_pty_poll_exit(int pid, int *out_code) {
  if (pid <= 0) return 0;
  int status = 0;
  pid_t r = waitpid(pid, &status, WNOHANG);
  if (r <= 0) return 0;
  if (out_code) *out_code = WIFEXITED(status) ? WEXITSTATUS(status) : -1;
  return 1;
}

char *hc_fd_read_nb(int fd, int32_t max_len, int32_t *out_len) {
  if (out_len) *out_len = 0;
  if (max_len <= 0) return NULL;
  char *buf = (char *)malloc((size_t)max_len + 1);
  if (!buf) return NULL;
  ssize_t n = read(fd, buf, (size_t)max_len);
  if (n < 0) {
    int e = errno;
    free(buf);
    if (out_len) *out_len = (e == EAGAIN || e == EWOULDBLOCK) ? -11 : -e;
    return NULL;
  }
  buf[n] = '\0';
  if (out_len) *out_len = (int32_t)n;
  return buf;
}

int32_t hc_fd_write_nb(int fd, const char *data, int32_t len) {
  if (len <= 0) return 0;
#ifdef __APPLE__
  // macOS XNU PTYs have a 1024-byte TTYHOG input queue; filling it while an interactive
  // shell toggles ICANON triggers BSD PENDIN re-echo amplification and input drops.
  // Keep queued slave input bounded below 256 bytes using FIONREAD on PTY masters.
  // Return -12 (distinct from EAGAIN -11) so the reactor pauses EV_WRITE instead of spinning.
  struct winsize ws;
  if (ioctl(fd, TIOCGWINSZ, &ws) == 0) {
    int in_q = 0;
    if (ioctl(fd, FIONREAD, &in_q) == 0) {
      int room = 256 - in_q;
      if (room <= 0) return -12;
      if (len > room) len = room;
    }
  }
#endif
  ssize_t n = write(fd, data, (size_t)len);
  if (n < 0) {
    int e = errno;
    return (e == EAGAIN || e == EWOULDBLOCK) ? -11 : -e;
  }
  return (int32_t)n;
}

void hc_ignore_sigpipe(void) {
  signal(SIGPIPE, SIG_IGN);
}

int64_t hc_wall_ms(void) {
  struct timeval tv;
  if (gettimeofday(&tv, NULL) != 0) return 0;
  return (int64_t)tv.tv_sec * 1000LL + (int64_t)(tv.tv_usec / 1000);
}

void hc_sleep_ms(int ms) {
  if (ms <= 0) return;
  struct timespec ts;
  ts.tv_sec = ms / 1000;
  ts.tv_nsec = (long)(ms % 1000) * 1000000L;
  nanosleep(&ts, NULL);
}

int hc_runner_connect(const char *path, int runner_pid) {
  if (!path || path[0] == '\0') return -1;
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  if (strlen(path) >= sizeof(addr.sun_path)) return -1;
  strcpy(addr.sun_path, path);
#ifdef __APPLE__
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  int yes = 1;
  if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0) { close(fd); return -1; }
  (void)setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
  struct timeval tv = { .tv_sec = 2, .tv_usec = 0 };
  (void)setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) { close(fd); return -1; }
  if (runner_pid > 1) {
    pid_t peer_pid = 0;
    socklen_t pid_len = sizeof(peer_pid);
    uid_t peer_uid = (uid_t)-1;
    gid_t peer_gid = (gid_t)-1;
    if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &peer_pid, &pid_len) < 0 ||
        getpeereid(fd, &peer_uid, &peer_gid) < 0 ||
        (int)peer_pid != runner_pid || peer_uid != geteuid()) {
      close(fd);
      return -1;
    }
  }
#else
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return -1;
  struct timeval tv = { .tv_sec = 2, .tv_usec = 0 };
  (void)setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) { close(fd); return -1; }
  if (runner_pid > 1) {
    struct ucred peer;
    socklen_t len = sizeof(peer);
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &len) < 0 ||
        peer.pid != runner_pid || peer.uid != geteuid()) {
      close(fd);
      return -1;
    }
  }
#endif
  int fl = fcntl(fd, F_GETFL, 0);
  if (fl >= 0) (void)fcntl(fd, F_SETFL, fl | O_NONBLOCK);
  return fd;
}

int hc_pid_gone(int pid) {
  if (pid <= 1) return 1;
  if (kill(pid, 0) < 0) return errno == ESRCH ? 1 : 0;
#ifndef __APPLE__
  char p[64];
  snprintf(p, sizeof(p), "/proc/%d/stat", pid);
  FILE *f = fopen(p, "r");
  if (!f) return errno == ENOENT ? 1 : 0;
  char buf[512];
  size_t n = fread(buf, 1, sizeof(buf) - 1, f);
  fclose(f);
  buf[n] = '\0';
  char *rp = strrchr(buf, ')');
  if (rp && rp[1] == ' ' && (rp[2] == 'Z' || rp[2] == 'X')) return 1;
#endif
  return 0;
}

int hc_kill_runner_pg(int pid) {
  if (pid <= 1) return -1;
  int r1 = kill(-pid, SIGKILL);
  int r2 = kill(pid, SIGKILL);
  return (r1 == 0 || r2 == 0) ? 0 : -1;
}

int32_t hc_sock_write_nb(int fd, const char *data, int32_t len) {
  if (fd < 0 || (!data && len > 0)) return -EINVAL;
  if (len <= 0) return 0;
#ifdef MSG_NOSIGNAL
  ssize_t n = send(fd, data, (size_t)len, MSG_NOSIGNAL);
#else
  ssize_t n = send(fd, data, (size_t)len, 0);
#endif
  if (n < 0) {
    int e = errno;
    if (e == EINTR) return -11;
    return (e == EAGAIN || e == EWOULDBLOCK) ? -11 : -e;
  }
  return n == 0 ? -EPIPE : (int32_t)n;
}

int hc_runner_write(int fd, const char *data, int32_t len) {
  if (fd < 0 || (!data && len > 0)) return -1;
  int32_t off = 0;
  while (off < len) {
#ifdef MSG_NOSIGNAL
    ssize_t n = send(fd, data + off, (size_t)(len - off), MSG_NOSIGNAL);
#else
    ssize_t n = send(fd, data + off, (size_t)(len - off), 0);
#endif
    if (n < 0) {
      if (errno == EINTR) continue;
      if (errno == EAGAIN || errno == EWOULDBLOCK) {
        struct pollfd pfd = { .fd = fd, .events = POLLOUT, .revents = 0 };
        int pr = poll(&pfd, 1, 2000);
        if (pr <= 0) return -1;
        continue;
      }
      return -1;
    }
    if (n == 0) return -1;
    off += (int32_t)n;
  }
  return 0;
}

char *hc_exe_dir(int32_t *out_len) {
  if (out_len) *out_len = 0;
  char buf[PATH_MAX];
#ifdef __APPLE__
  uint32_t sz = (uint32_t)sizeof(buf);
  if (_NSGetExecutablePath(buf, &sz) != 0) return NULL;
#else
  ssize_t n = readlink("/proc/self/exe", buf, sizeof(buf) - 1);
  if (n <= 0) return NULL;
  buf[n] = '\0';
#endif
  char *slash = strrchr(buf, '/');
  if (!slash) return NULL;
  size_t dlen = (size_t)(slash - buf);
  if (dlen == 0) dlen = 1;
  char *res = (char *)malloc(dlen + 1);
  if (!res) return NULL;
  memcpy(res, buf, dlen);
  res[dlen] = '\0';
  if (out_len) *out_len = (int32_t)dlen;
  return res;
}
