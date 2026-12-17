// Directory watches on Linux, every one of the process on one inotify instance (as libuv's fs.watch, which Node's
// station uses): the kernel lets a user only fs.inotify.max_user_instances of them (128 by default), shared with every
// agent the station runs, and an instance a directory (the memory's skills, each Antigravity CLI turn's state) left
// new turns none. Each watch is an eventfd its caller polls in its own reactor, counted up by whoever reads the
// instance (its thread, or a caller asking what changed) as an event names its watch descriptor (all of them as the
// kernel's queue overflowed); two watches on one directory share its descriptor, removed with the last of them.
#if defined(__linux__)
#include <errno.h>
#include <poll.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/eventfd.h>
#include <sys/inotify.h>
#include <unistd.h>

typedef struct host_dir_watch_entry {
  struct host_dir_watch_entry *next;
  int fd;  // the eventfd its caller polls
  int wd;  // -1 once the kernel let it go (the directory removed)
} host_dir_watch_entry;

// hdw_lock: the instance, the list and every entry's eventfd (closed only under it, so the thread never writes to a
// descriptor already closed and given to something else).
static pthread_mutex_t hdw_lock = PTHREAD_MUTEX_INITIALIZER;
static int hdw_ifd = -1;
static host_dir_watch_entry *hdw_list;

static void hdw_tell(int fd) {
  uint64_t one = 1;
  ssize_t n;
  do { n = write(fd, &one, sizeof one); } while (n < 0 && errno == EINTR);
  // (EAGAIN: its count is at the most and it is readable already)
}

// (under hdw_lock) What the instance holds read and told its watches. As a change is queued on the instance by the
// call that made it, one asked right after it is told it here, never only once the thread came round.
static void hdw_pump(int ifd) {
  char buf[16384] __attribute__((aligned(__alignof__(struct inotify_event))));
  for (;;) {
    ssize_t len = read(ifd, buf, sizeof buf);
    if (len < 0 && errno == EINTR) continue;
    if (len <= 0) return;
    for (ssize_t off = 0; off + (ssize_t)sizeof(struct inotify_event) <= len;) {
      const struct inotify_event *ev = (const struct inotify_event *)(buf + off);
      for (host_dir_watch_entry *e = hdw_list; e; e = e->next) {
        if ((ev->mask & IN_Q_OVERFLOW) || (ev->wd >= 0 && e->wd == ev->wd)) {
          hdw_tell(e->fd);
          if (ev->mask & IN_IGNORED) e->wd = -1;
        }
      }
      off += (ssize_t)(sizeof(struct inotify_event) + ev->len);
    }
  }
}

// The thread waking the watches' pollers as the instance has something.
static void *hdw_run(void *arg) {
  int ifd = (int)(intptr_t)arg;
  for (;;) {
    struct pollfd p = {.fd = ifd, .events = POLLIN};
    if (poll(&p, 1, -1) < 0) {
      if (errno == EINTR) continue;
      break;
    }
    pthread_mutex_lock(&hdw_lock);
    hdw_pump(ifd);
    pthread_mutex_unlock(&hdw_lock);
  }
  return NULL;
}

// (under hdw_lock) The instance, made with the first watch and its thread started then: kept for the process's life,
// as one instance is all it ever takes.
static int hdw_instance(void) {
  if (hdw_ifd >= 0) return hdw_ifd;
  int ifd = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
  if (ifd < 0) return -1;
  pthread_attr_t attr;
  pthread_t th;
  int ok = pthread_attr_init(&attr) == 0;
  if (ok) {
    (void)pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    (void)pthread_attr_setstacksize(&attr, 64 * 1024);
    ok = pthread_create(&th, &attr, hdw_run, (void *)(intptr_t)ifd) == 0;
    pthread_attr_destroy(&attr);
  }
  if (!ok) {
    close(ifd);
    return -1;
  }
  hdw_ifd = ifd;
  return ifd;
}

// A watch of directory `path` for `mask` (added to what other watches of it ask): a descriptor readable once it
// changed, -1 when it cannot be watched (errno says why).
int host_dir_watch(const char *path, uint32_t mask) {
  host_dir_watch_entry *e = (host_dir_watch_entry *)calloc(1, sizeof *e);
  if (!e) return -1;
  e->fd = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
  if (e->fd < 0) {
    free(e);
    return -1;
  }
  pthread_mutex_lock(&hdw_lock);
  int ifd = hdw_instance();
  e->wd = ifd < 0 ? -1 : inotify_add_watch(ifd, path, mask | IN_MASK_ADD);
  if (e->wd < 0) {
    int err = errno;
    pthread_mutex_unlock(&hdw_lock);
    close(e->fd);
    free(e);
    errno = err;
    return -1;
  }
  e->next = hdw_list;
  hdw_list = e;
  int fd = e->fd;
  pthread_mutex_unlock(&hdw_lock);
  return fd;
}

// How many times it was told since this was last asked (0: not changed), what the instance holds read first.
int host_dir_changed(int fd) {
  pthread_mutex_lock(&hdw_lock);
  if (hdw_ifd >= 0) hdw_pump(hdw_ifd);
  pthread_mutex_unlock(&hdw_lock);
  uint64_t n = 0;
  ssize_t r;
  do { r = read(fd, &n, sizeof n); } while (r < 0 && errno == EINTR);
  if (r != (ssize_t)sizeof n) return 0;
  return n > INT32_MAX ? INT32_MAX : (int)n;
}

// The watch let go and its descriptor closed (nothing for one not a watch).
void host_dir_unwatch(int fd) {
  pthread_mutex_lock(&hdw_lock);
  host_dir_watch_entry **p = &hdw_list;
  while (*p && (*p)->fd != fd) p = &(*p)->next;
  host_dir_watch_entry *e = *p;
  if (e) {
    *p = e->next;
    int shared = 0;
    for (host_dir_watch_entry *o = hdw_list; o && e->wd >= 0; o = o->next) shared |= o->wd == e->wd;
    if (e->wd >= 0 && !shared) (void)inotify_rm_watch(hdw_ifd, e->wd);
    close(e->fd);
  }
  pthread_mutex_unlock(&hdw_lock);
  free(e);
}

// For tests: the one instance every watch is on (-1 before the first), and whether a descriptor is an instance.
int host_dir_watch_instance(void) {
  pthread_mutex_lock(&hdw_lock);
  int ifd = hdw_ifd;
  pthread_mutex_unlock(&hdw_lock);
  return ifd;
}

int host_fd_is_inotify(int fd) {
  char path[64], link[64];
  snprintf(path, sizeof path, "/proc/self/fd/%d", fd);
  ssize_t n = readlink(path, link, sizeof link - 1);
  if (n < 0) return -1;
  link[n] = '\0';
  return strcmp(link, "anon_inode:inotify") == 0;
}
#else
// (elsewhere each caller's own watch: macOS a kqueue, Windows ReadDirectoryChangesW, memory_watch.c, runner_socket.c)
int host_dir_watch_instance(void) { return -1; }
int host_fd_is_inotify(int fd) { (void)fd; return 0; }
#endif
