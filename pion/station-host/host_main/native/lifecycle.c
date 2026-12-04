// OS descriptors handed to the same readiness poller as TCP streams.
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/un.h>
#include <unistd.h>
#ifdef __APPLE__
#include <libproc.h>
#include <pthread.h>
#include <stdatomic.h>
#include <sys/event.h>
#else
#include <sys/inotify.h>
#include <sys/signalfd.h>
#include <sys/syscall.h>
#endif

#ifdef __APPLE__
static _Atomic int g_host_sig_wfd = -1;

static void host_sig_handler(int sig) {
  int saved = errno;
  int wfd = atomic_load_explicit(&g_host_sig_wfd, memory_order_relaxed);
  if (wfd >= 0) {
    unsigned char b = (unsigned char)sig;
    ssize_t r = write(wfd, &b, 1);
    (void)r;
  }
  errno = saved;
}

static int make_nb_socketpair(int sp[2]) {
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
  return 0;
}

typedef struct {
  int kq;
  int wfd;
  int extra_fd;
  int oneshot;
} host_kq_bridge_t;

static void *host_kq_thread(void *arg) {
  host_kq_bridge_t *b = (host_kq_bridge_t *)arg;
  struct kevent evs[8];
  for (;;) {
    int n = kevent(b->kq, NULL, 0, evs, 8, NULL);
    if (n < 0) {
      if (errno == EINTR) continue;
      break;
    }
    int closed = 0, triggered = 0;
    for (int i = 0; i < n; ++i) {
      if (evs[i].filter == EVFILT_READ && (int)evs[i].ident == b->wfd) {
        if (evs[i].flags & (EV_EOF | EV_ERROR)) closed = 1;
      } else {
        triggered = 1;
      }
    }
    if (closed) break;
    if (triggered) {
      unsigned char byte = 1;
      ssize_t r = send(b->wfd, &byte, 1, 0);
      (void)r;
      if (b->oneshot) break;
    }
  }
  if (b->extra_fd >= 0) close(b->extra_fd);
  close(b->wfd);
  close(b->kq);
  free(b);
  return NULL;
}

static int host_start_kq_bridge(int kq, int extra_fd, int oneshot) {
  int sp[2];
  if (make_nb_socketpair(sp) < 0) {
    if (extra_fd >= 0) close(extra_fd);
    close(kq);
    return -1;
  }
  struct kevent ev;
  EV_SET(&ev, (uintptr_t)sp[1], EVFILT_READ, EV_ADD | EV_ENABLE, 0, 0, NULL);
  if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) {
    close(sp[0]); close(sp[1]);
    if (extra_fd >= 0) close(extra_fd);
    close(kq);
    return -1;
  }
  host_kq_bridge_t *b = (host_kq_bridge_t *)malloc(sizeof(*b));
  if (!b) {
    close(sp[0]); close(sp[1]);
    if (extra_fd >= 0) close(extra_fd);
    close(kq);
    return -1;
  }
  b->kq = kq;
  b->wfd = sp[1];
  b->extra_fd = extra_fd;
  b->oneshot = oneshot;
  pthread_attr_t attr;
  pthread_attr_init(&attr);
  pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
  pthread_t th;
  int rc = pthread_create(&th, &attr, host_kq_thread, b);
  pthread_attr_destroy(&attr);
  if (rc != 0) {
    free(b);
    close(sp[0]); close(sp[1]);
    if (extra_fd >= 0) close(extra_fd);
    close(kq);
    return -1;
  }
  return sp[0];
}
#endif

int host_signal_fd(void) {
#ifdef __APPLE__
  int sp[2];
  if (make_nb_socketpair(sp) < 0) return -1;
  int prev = atomic_exchange_explicit(&g_host_sig_wfd, sp[1], memory_order_acq_rel);
  if (prev >= 0) close(prev);
  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = host_sig_handler;
  sigemptyset(&sa.sa_mask);
  sa.sa_flags = SA_RESTART;
  if (sigaction(SIGTERM, &sa, NULL) < 0 || sigaction(SIGINT, &sa, NULL) < 0) {
    if (atomic_compare_exchange_strong(&g_host_sig_wfd, &sp[1], -1)) close(sp[1]);
    close(sp[0]);
    return -1;
  }
  return sp[0];
#else
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGTERM);
  sigaddset(&set, SIGINT);
  if (sigprocmask(SIG_BLOCK, &set, NULL) < 0) return -1;
  return signalfd(-1, &set, SFD_CLOEXEC | SFD_NONBLOCK);
#endif
}

int host_run_lock(const char *path) {
  int fd = open(path, O_DIRECTORY | O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
  if (fd >= 0 && flock(fd, LOCK_EX | LOCK_NB) < 0) { int busy = errno == EWOULDBLOCK; close(fd); return busy ? -2 : -1; }
  return fd;
}

// Which file is at a path (not followed), -1 for none: its inode and when it was made, so a file of the same words a
// successor put there, on an inode this process's freed, is another.
long long host_file_id(const char *path) {
  struct stat st;
  if (lstat(path, &st) != 0) return -1;
#ifdef __APPLE__
  long long made = (long long)st.st_ctimespec.tv_sec * 1000000000LL + st.st_ctimespec.tv_nsec;
#else
  long long made = (long long)st.st_ctim.tv_sec * 1000000000LL + st.st_ctim.tv_nsec;
#endif
  return (long long)(((unsigned long long)st.st_ino * 1000003ULL) ^ (unsigned long long)made) & 0x7fffffffffffffffLL;
}

// Called only after obtaining the run directory lock.
int host_status_listener(const char *path) {
  struct sockaddr_un addr = { .sun_family = AF_UNIX };
  if (strlen(path) >= sizeof(addr.sun_path)) return -1;
  strcpy(addr.sun_path, path);
  struct stat st;
  if (lstat(path, &st) == 0 && (!S_ISSOCK(st.st_mode) || unlink(path) < 0)) return -1;
#ifdef __APPLE__
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0) { close(fd); return -1; }
#else
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return -1;
#endif
  if (bind(fd, (void *)&addr, sizeof(addr)) < 0) { close(fd); return -1; }
  if (chmod(path, 0600) < 0 || listen(fd, 32) < 0) { close(fd); unlink(path); return -1; }
  return fd;
}

int host_is_loop_listener(int fd) {
  struct sockaddr_in addr;
  socklen_t size = sizeof(addr);
  if (getsockname(fd, (void *)&addr, &size) != 0 || addr.sin_family != AF_INET ||
      addr.sin_addr.s_addr != htonl(INADDR_LOOPBACK)) return 0;
#ifdef __APPLE__
  struct socket_fdinfo si;
  return proc_pidfdinfo(getpid(), fd, PROC_PIDFDSOCKETINFO, &si, (int)sizeof(si)) == (int)sizeof(si) &&
         si.psi.soi_kind == SOCKINFO_TCP && si.psi.soi_proto.pri_tcp.tcpsi_state == TSI_S_LISTEN;
#else
  int listening = 0;
  socklen_t len = sizeof(listening);
  return getsockopt(fd, SOL_SOCKET, SO_ACCEPTCONN, &listening, &len) == 0 && listening;
#endif
}

int host_open_fds(void) {
#ifdef __APPLE__
  int cap = proc_pidinfo(getpid(), PROC_PIDLISTFDS, 0, NULL, 0);
  if (cap <= 0) return -1;
  for (int attempt = 0; attempt < 4; ++attempt) {
    if (cap > 64 * 1024 * 1024) return -1;
    int alloc = cap + 16 * (int)sizeof(struct proc_fdinfo);
    void *buf = malloc((size_t)alloc);
    if (!buf) return -1;
    int got = proc_pidinfo(getpid(), PROC_PIDLISTFDS, 0, buf, alloc);
    free(buf);
    if (got <= 0) return -1;
    if (got < alloc) return got / (int)sizeof(struct proc_fdinfo);
    cap = alloc * 2;
  }
  return -1;
#else
  DIR *dir = opendir("/proc/self/fd");
  if (!dir) return -1;
  int n = -1; // Exclude dir itself.
  struct dirent *e;
  while ((e = readdir(dir))) if (e->d_name[0] != '.') ++n;
  closedir(dir);
  return n;
#endif
}

int64_t host_pid_rss(int pid) {
  if (pid <= 0) return 0;
#ifdef __APPLE__
  struct proc_taskinfo ti;
  if (proc_pidinfo(pid, PROC_PIDTASKINFO, 0, &ti, (int)sizeof(ti)) == (int)sizeof(ti)) {
    return (int64_t)ti.pti_resident_size;
  }
  struct rusage_info_v4 ru;
  memset(&ru, 0, sizeof(ru));
  if (proc_pid_rusage(pid, RUSAGE_INFO_V4, (rusage_info_t *)&ru) == 0) {
    return (int64_t)ru.ri_phys_footprint;
  }
  return 0;
#else
  char path[64];
  snprintf(path, sizeof(path), "/proc/%d/statm", pid);
  FILE *f = fopen(path, "r");
  if (!f) return 0;
  long pages = 0;
  int ok = fscanf(f, "%*d %ld", &pages);
  fclose(f);
  return ok == 1 ? (int64_t)pages * sysconf(_SC_PAGESIZE) : 0;
#endif
}

int64_t host_rss_bytes(void) { return host_pid_rss(getpid()); }

// Register before inspecting hub.json or heap.answer so a rename cannot be lost.
int host_watch_dir(const char *path) {
#ifdef __APPLE__
  int dfd = open(path, O_EVTONLY | O_CLOEXEC);
  if (dfd < 0) return -1;
  int kq = kqueue();
  if (kq < 0) { close(dfd); return -1; }
  if (fcntl(kq, F_SETFD, FD_CLOEXEC) < 0) { close(dfd); close(kq); return -1; }
  struct kevent ev;
  unsigned int fflags = NOTE_WRITE | NOTE_EXTEND | NOTE_ATTRIB | NOTE_LINK | NOTE_RENAME | NOTE_DELETE | NOTE_REVOKE;
  EV_SET(&ev, (uintptr_t)dfd, EVFILT_VNODE, EV_ADD | EV_CLEAR, fflags, 0, NULL);
  if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) { close(dfd); close(kq); return -1; }
  return host_start_kq_bridge(kq, dfd, 0);
#else
  int fd = inotify_init1(IN_CLOEXEC | IN_NONBLOCK);
  if (fd < 0) return -1;
  if (inotify_add_watch(fd, path, IN_MOVED_TO | IN_CLOSE_WRITE | IN_DELETE) < 0) {
    close(fd);
    return -1;
  }
  return fd;
#endif
}

void host_clear_watch(int fd) {
  char events[4096];
  while (read(fd, events, sizeof events) > 0) {}
}

int host_owner_fd(int pid) {
  if (pid <= 0) return -1;
#ifdef __APPLE__
  int kq = kqueue();
  if (kq < 0) return -1;
  if (fcntl(kq, F_SETFD, FD_CLOEXEC) < 0) { close(kq); return -1; }
  struct kevent ev;
  EV_SET(&ev, (uintptr_t)pid, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, NULL);
  if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) {
    int gone = errno == ESRCH;
    close(kq);
    if (!gone) return -1;
    int sp[2];
    if (make_nb_socketpair(sp) < 0) return -1;
    unsigned char byte = 1;
    ssize_t r = send(sp[1], &byte, 1, 0);
    (void)r;
    close(sp[1]);
    return sp[0];
  }
  return host_start_kq_bridge(kq, -1, 1);
#else
  return (int)syscall(SYS_pidfd_open, pid, 0);
#endif
}

int host_local_mode(void) { return (int)umask(0077); }

// N1 used this path for an array of local admin events. Node writes a JSON
// object containing viewer-scoped mesh history there. Keep it for Node.
int host_move_admin_history(const char *old, const char *dest) {
  if (access(dest, F_OK) == 0) return 0;
  int fd = open(old, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
  if (fd < 0) return errno == ENOENT ? 0 : -1;
  char first;
  ssize_t n = read(fd, &first, 1);
  close(fd);
  if (n < 0) return -1;
  return n == 1 && first == '[' ? rename(old, dest) : 0;
}

int host_exec_builder(const char *bin, const char *nul_args, int count) {
  if (!bin || !nul_args || count <= 0 || count > 128) return -1;
  char *argv[129];
  const char *p = nul_args;
  for (int i = 0; i < count; ++i) {
    argv[i] = (char *)p;
    p += strlen(p) + 1;
  }
  argv[count] = NULL;
  execv(bin, argv);
  return -1;
}

int host_touch_file(const char *path, int64_t mtime_ms) {
  if (!path || !*path) return -1;
  struct timeval tv[2];
  tv[0].tv_sec = (time_t)(mtime_ms / 1000);
  tv[0].tv_usec = (suseconds_t)((mtime_ms % 1000) * 1000);
  if (tv[0].tv_usec < 0) { tv[0].tv_sec -= 1; tv[0].tv_usec += 1000000; }
  tv[1] = tv[0];
  return utimes(path, tv) == 0 ? 0 : -1;
}

int host_proc_exe_basename(int pid, char *buf, int cap) {
  if (pid <= 0 || !buf || cap <= 1) return -1;
  char target[4096];
  ssize_t n = -1;
#ifdef __APPLE__
  n = (ssize_t)proc_pidpath(pid, target, (uint32_t)sizeof(target));
  if (n <= 0 || n >= (ssize_t)sizeof(target)) return -1;
  target[n] = '\0';
#else
  char proc_path[64];
  snprintf(proc_path, sizeof(proc_path), "/proc/%d/exe", pid);
  n = readlink(proc_path, target, sizeof(target) - 1);
  if (n <= 0) return -1;
  target[n] = '\0';
  static const char deleted_suffix[] = " (deleted)";
  size_t dlen = sizeof(deleted_suffix) - 1;
  if ((size_t)n > dlen && memcmp(target + n - dlen, deleted_suffix, dlen) == 0) {
    n -= (ssize_t)dlen;
    target[n] = '\0';
  }
#endif
  const char *slash = strrchr(target, '/');
  const char *base = slash ? slash + 1 : target;
  size_t blen = strlen(base);
  if (blen == 0 || (int)blen >= cap) return -1;
  memcpy(buf, base, blen);
  buf[blen] = '\0';
  return (int)blen;
}
