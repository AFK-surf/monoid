// The narrow watches of the agents' home's directories the memory follows (memory_watch.pion, share/memory.ts
// `memoryFollowed`): a descriptor (a socket on Windows) readable once a name in the directory is made, removed, renamed
// or written.
#if defined(__linux__)
#include <stdint.h>
#include <sys/inotify.h>

// On the process's one inotify instance (host_runtime dir_watch.c), never one a directory.
extern int host_dir_watch(const char *path, uint32_t mask);
extern int host_dir_changed(int fd);
extern void host_dir_unwatch(int fd);

int hu_memory_watch(const char *path) {
  return host_dir_watch(path, IN_CREATE | IN_DELETE | IN_MOVED_TO | IN_MOVED_FROM | IN_CLOSE_WRITE | IN_ATTRIB | IN_DELETE_SELF | IN_MOVE_SELF);
}

int hu_memory_clear(int fd) { return host_dir_changed(fd); }

void hu_memory_unwatch(int fd) { host_dir_unwatch(fd); }
#elif defined(__APPLE__)
#include <fcntl.h>
#include <pthread.h>
#include <sys/event.h>
#include <unistd.h>

// A kqueue of its own watching the directory: the kqueue's descriptor is readable while an event waits in it. The
// directory's descriptor is kept by the kqueue's, to be closed with it.
#define HU_WATCH_MOST 4096
static int hu_dir_of[HU_WATCH_MOST];
static pthread_mutex_t hu_lock = PTHREAD_MUTEX_INITIALIZER;

int hu_memory_watch(const char *path) {
  int dfd = open(path, O_EVTONLY | O_CLOEXEC);
  if (dfd < 0) return -1;
  int kq = kqueue();
  if (kq < 0 || kq >= HU_WATCH_MOST) { if (kq >= 0) close(kq); close(dfd); return -1; }
  fcntl(kq, F_SETFD, FD_CLOEXEC);
  struct kevent ev;
  EV_SET(&ev, (uintptr_t)dfd, EVFILT_VNODE, EV_ADD | EV_CLEAR, NOTE_WRITE | NOTE_EXTEND | NOTE_ATTRIB | NOTE_LINK | NOTE_RENAME | NOTE_DELETE | NOTE_REVOKE, 0, NULL);
  if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) { close(dfd); close(kq); return -1; }
  pthread_mutex_lock(&hu_lock);
  hu_dir_of[kq] = dfd + 1;
  pthread_mutex_unlock(&hu_lock);
  return kq;
}

int hu_memory_clear(int fd) {
  struct kevent out[16];
  struct timespec zero = {0, 0};
  int total = 0;
  int n;
  while ((n = kevent(fd, NULL, 0, out, 16, &zero)) > 0) { total += n; }
  return total;
}

void hu_memory_unwatch(int fd) {
  if (fd < 0 || fd >= HU_WATCH_MOST) return;
  pthread_mutex_lock(&hu_lock);
  int dfd = hu_dir_of[fd] - 1;
  hu_dir_of[fd] = 0;
  pthread_mutex_unlock(&hu_lock);
  if (dfd >= 0) close(dfd);
  close(fd);
}
#elif defined(_WIN32)
// Windows (as libuv's fs.watch, which Node's station uses here): each directory's handle read by ReadDirectoryChangesW,
// all of them on one completion port whose one thread (started with the first watch, ended with the last) takes each
// read's end, writes a byte to that watch's socket pair and reads again. The poller waits on Winsock sockets alone,
// never a HANDLE (host_runtime's AGENTS.md), so what hu_memory_watch gives is the pair's other end. The directory is
// opened sharing read, write and delete, so it can still be written, removed or renamed; a read ending in error (the
// directory removed, its volume gone) closes the handle at once, so a removal is not held up waiting for it to be let
// go, and ends the pair: the poller's end reads end of file and hu_memory_clear says -1 (the watch to be made again).
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <windows.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern int host_socketpair(int *out_a, int *out_b, int nonblock);

typedef struct hu_watch {
  struct hu_watch *next;
  int rd, wr;           // the poller's end, the thread's
  HANDLE dir;
  HANDLE idle;          // set while closing once no read is left outstanding
  OVERLAPPED io;
  int reading, closing;
  DWORD buf[1024];      // (the names changed are not read: any change is told)
} hu_watch;

// hu_life: making and letting go of watches, the port and its thread; hu_lock (taken inside it, and by the thread):
// the list and each watch's reading and closing.
static SRWLOCK hu_life = SRWLOCK_INIT;
static SRWLOCK hu_lock = SRWLOCK_INIT;
static hu_watch *hu_watches;
static int hu_count;
static HANDLE hu_port, hu_thread;

static SOCKET hu_sock(int fd) { return (SOCKET)(uintptr_t)(unsigned)fd; }

static const DWORD HU_FILTER = FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME | FILE_NOTIFY_CHANGE_ATTRIBUTES |
                               FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_LAST_WRITE | FILE_NOTIFY_CHANGE_CREATION;

// (under hu_lock)
static int hu_read(hu_watch *w) {
  memset(&w->io, 0, sizeof w->io);
  w->reading = ReadDirectoryChangesW(w->dir, w->buf, (DWORD)sizeof w->buf, FALSE, HU_FILTER, NULL, &w->io, NULL) ? 1 : 0;
  return w->reading;
}

// (under hu_lock) The directory no longer told: its handle let go, the poller's end reading end of file.
static void hu_end(hu_watch *w) {
  if (w->dir != INVALID_HANDLE_VALUE) CloseHandle(w->dir);
  w->dir = INVALID_HANDLE_VALUE;
  shutdown(hu_sock(w->wr), SD_SEND);
}

static DWORD WINAPI hu_run(LPVOID arg) {
  (void)arg;
  for (;;) {
    DWORD n = 0;
    ULONG_PTR key = 0;
    OVERLAPPED *o = NULL;
    BOOL ok = GetQueuedCompletionStatus(hu_port, &n, &key, &o, INFINITE);
    if (!o) break;  // the last watch let go (or the port gone)
    DWORD err = ok ? 0 : GetLastError();
    hu_watch *w = (hu_watch *)key;
    AcquireSRWLockExclusive(&hu_lock);
    w->reading = 0;
    if (w->closing) {
      SetEvent(w->idle);
    } else if (ok || err == ERROR_NOTIFY_ENUM_DIR) {  // (0 bytes: more changed than the buffer held, told all the same)
      char b = 1;
      (void)send(hu_sock(w->wr), &b, 1, 0);  // (a full pair is readable already)
      if (!hu_read(w)) hu_end(w);
    } else {
      hu_end(w);
    }
    ReleaseSRWLockExclusive(&hu_lock);
  }
  return 0;
}

// (under hu_life) The port's thread ended with the last watch.
static void hu_stop_port(void) {
  if (hu_count > 0 || !hu_port) return;
  if (hu_thread) {
    PostQueuedCompletionStatus(hu_port, 0, 0, NULL);
    WaitForSingleObject(hu_thread, INFINITE);
    CloseHandle(hu_thread);
    hu_thread = NULL;
  }
  CloseHandle(hu_port);
  hu_port = NULL;
}

static void hu_free(hu_watch *w) {
  if (w->dir != INVALID_HANDLE_VALUE) CloseHandle(w->dir);
  if (w->idle) CloseHandle(w->idle);
  if (w->rd >= 0) closesocket(hu_sock(w->rd));
  if (w->wr >= 0) closesocket(hu_sock(w->wr));
  free(w);
}

// The path in UTF-16 (a user's name in Chinese stays itself), its slashes Windows' own, one past MAX_PATH taken whole
// (`\\?\`). NULL when not UTF-8.
static wchar_t *hu_wide(const char *path) {
  int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, NULL, 0);
  if (n <= 0) return NULL;
  wchar_t *w = (wchar_t *)malloc(((size_t)n + 8) * sizeof(wchar_t));
  if (!w) return NULL;
  wchar_t *at = w;
  int drive = ((path[0] | 0x20) >= 'a' && (path[0] | 0x20) <= 'z' && path[1] == ':' && (path[2] == '/' || path[2] == '\\'));
  int unc = ((path[0] == '/' || path[0] == '\\') && (path[1] == '/' || path[1] == '\\') && path[2] != '?' && path[2] != '.');
  if (n >= MAX_PATH - 12 && (drive || unc)) {
    memcpy(at, unc ? L"\\\\?\\UNC" : L"\\\\?\\", (unc ? 7 : 4) * sizeof(wchar_t));
    at += unc ? 7 : 4;
  }
  wchar_t *from = at;
  if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, unc && at != w ? path + 1 : path, -1, at, n) <= 0) {
    free(w);
    return NULL;
  }
  for (wchar_t *p = from; *p; ++p) if (*p == L'/') *p = L'\\';
  return w;
}

int hu_memory_watch(const char *path) {
  wchar_t *wide = hu_wide(path);
  if (!wide) return -1;
  HANDLE dir = CreateFileW(wide, FILE_LIST_DIRECTORY, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                           OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED, NULL);
  free(wide);
  if (dir == INVALID_HANDLE_VALUE) return -1;
  BY_HANDLE_FILE_INFORMATION info;
  hu_watch *w = NULL;
  if (!GetFileInformationByHandle(dir, &info) || !(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ||
      !(w = (hu_watch *)calloc(1, sizeof *w))) {
    CloseHandle(dir);
    return -1;
  }
  w->dir = dir;
  w->rd = w->wr = -1;
  w->idle = CreateEventW(NULL, TRUE, FALSE, NULL);
  if (!w->idle || host_socketpair(&w->rd, &w->wr, 1) != 0) {
    hu_free(w);
    return -1;
  }
  int fd = -1;
  AcquireSRWLockExclusive(&hu_life);
  if (!hu_port) hu_port = CreateIoCompletionPort(INVALID_HANDLE_VALUE, NULL, 0, 1);
  if (hu_port && !hu_thread) hu_thread = CreateThread(NULL, 64 * 1024, hu_run, NULL, STACK_SIZE_PARAM_IS_A_RESERVATION, NULL);
  if (hu_port && hu_thread && CreateIoCompletionPort(dir, hu_port, (ULONG_PTR)w, 0) == hu_port) {
    // The first read is made before the caller lists the directory, so nothing changed after the listing is missed.
    AcquireSRWLockExclusive(&hu_lock);
    if (hu_read(w)) {
      w->next = hu_watches;
      hu_watches = w;
      hu_count++;
      fd = w->rd;
    }
    ReleaseSRWLockExclusive(&hu_lock);
  }
  if (fd < 0) {
    hu_free(w);  // (no read outstanding on it)
    hu_stop_port();
  }
  ReleaseSRWLockExclusive(&hu_life);
  return fd;
}

// What was told since (bytes), or -1 once the watch ended (the directory gone: let it go and make it again).
int hu_memory_clear(int fd) {
  char b[256];
  int total = 0;
  for (;;) {
    int n = recv(hu_sock(fd), b, (int)sizeof b, 0);
    if (n > 0) { total += n; continue; }
    if (n == 0) return -1;
    return WSAGetLastError() == WSAEWOULDBLOCK ? total : -1;
  }
}

void hu_memory_unwatch(int fd) {
  AcquireSRWLockExclusive(&hu_life);
  AcquireSRWLockExclusive(&hu_lock);
  hu_watch **p = &hu_watches;
  while (*p && (*p)->rd != fd) p = &(*p)->next;
  hu_watch *w = *p;
  int reading = 0;
  if (w) {
    *p = w->next;
    w->closing = 1;
    reading = w->reading;
    if (reading) CancelIoEx(w->dir, &w->io);
  }
  ReleaseSRWLockExclusive(&hu_lock);
  if (w) {
    // The read's end comes through the port (cancelled or done), its OVERLAPPED in use until then.
    if (reading) WaitForSingleObject(w->idle, INFINITE);
    hu_free(w);
    hu_count--;
    hu_stop_port();
  }
  ReleaseSRWLockExclusive(&hu_life);
}
#else
int hu_memory_watch(const char *path) { (void)path; return -1; }
int hu_memory_clear(int fd) { (void)fd; return 0; }
void hu_memory_unwatch(int fd) { (void)fd; }
#endif

// Single-fd multi-wd Linux inotify instance dedicated to the file search sidecar worker.
// Multiplexes up to min(45056, max_user_watches / 4) directories on one fd.
#if defined(__linux__)
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/eventfd.h>
#include <sys/vfs.h>
#include <unistd.h>

int hu_file_watch_open(void) {
  return inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
}

int hu_file_watch_max_watches(void) {
  int limit = 8192;
  FILE *fp = fopen("/proc/sys/fs/inotify/max_user_watches", "r");
  if (fp) {
    long v = -1;
    if (fscanf(fp, "%ld", &v) == 1 && v >= 0) {
      limit = v > 10000000L ? 10000000 : (int)v;
    }
    fclose(fp);
  }
  if (limit == 0) return 0;
  int budget = limit / 4;
  // Cap below the 64k->128k Map resize boundary (45,875) to stay within +8 MiB steady-state RSS vs 8,192
  // (measured with single-path watches without multi-alias shared wds).
  if (budget > 45056) budget = 45056;
  if (budget < 1) budget = 1;
  return budget;
}

int hu_file_watch_add(int fd, const char *path) {
  if (fd < 0 || !path || !path[0]) return -EINVAL;
  uint32_t mask = IN_CREATE | IN_DELETE | IN_MOVED_TO | IN_MOVED_FROM | IN_CLOSE_WRITE | IN_ATTRIB | IN_DELETE_SELF | IN_MOVE_SELF;
  int wd = inotify_add_watch(fd, path, mask);
  if (wd < 0) return -(errno ? errno : EIO);
  return wd;
}
int hu_file_watch_add_root(int fd, const char *path, int is_data) { (void)is_data; return hu_file_watch_add(fd, path); }
int hu_file_watch_drain_paths(int fd, int *w, int *f, int m, char *p, int c, int *ov) {
  (void)fd; (void)w; (void)f; (void)m; (void)p; (void)c; if (ov) *ov = 0; return 0;
}

void hu_file_watch_rm(int fd, int wd) {
  if (fd < 0 || wd < 0) return;
  (void)inotify_rm_watch(fd, wd);
}

// `out_flags[i]`: 1 = dirty event, 2 = IN_IGNORED (watch removed; clean mapping only).
// Stops before read() when fewer than 512 slots remain so events stay queued in the kernel.
int hu_file_watch_drain(int fd, int *out_wds, int *out_flags, int max_wds, int *out_overflow, int data_wd) {
  if (out_overflow) *out_overflow = 0;
  if (fd < 0) return -1;
  char buf[8192] __attribute__((aligned(8)));
  int count = 0;
  while (max_wds - count >= 512) {
    ssize_t n = read(fd, buf, sizeof(buf));
    if (n < 0) {
      if (errno == EINTR) continue;
      if (errno == EAGAIN || errno == EWOULDBLOCK) break;
      return -1;
    }
    if (n == 0) break;
    ssize_t off = 0;
    while (off + (ssize_t)sizeof(struct inotify_event) <= n) {
      const struct inotify_event *ev = (const struct inotify_event *)(buf + off);
      int is_q_ov = (ev->mask & IN_Q_OVERFLOW) != 0;
      if (is_q_ov && out_overflow) *out_overflow = 1;
      if (ev->wd >= 0 && out_wds && out_flags && count < max_wds) {
        if (ev->mask & IN_IGNORED) {
          out_wds[count] = ev->wd;
          out_flags[count] = 2;
          count++;
        } else {
          int emit = 1;
          if (data_wd >= 0 && ev->wd == data_wd && !is_q_ov && !(ev->mask & (IN_DELETE_SELF | IN_MOVE_SELF))) {
            emit = (ev->len > 0 && strcmp(ev->name, "config.json") == 0);
          }
          if (emit && !(count > 0 && out_wds[count - 1] == ev->wd && out_flags[count - 1] == 1)) {
            out_wds[count] = ev->wd;
            out_flags[count] = 1;
            count++;
          }
        }
      }
      off += (ssize_t)sizeof(struct inotify_event) + (ssize_t)ev->len;
    }
  }
  return count;
}

void hu_file_watch_close(int fd) {
  if (fd >= 0) close(fd);
}

int hu_file_watch_wake_open(void) {
  return eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
}

void hu_file_watch_wake_signal(int fd) {
  if (fd < 0) return;
  uint64_t one = 1;
  ssize_t _n = write(fd, &one, sizeof(one));
  (void)_n;
}

void hu_file_watch_wake_drain(int fd) {
  if (fd < 0) return;
  uint64_t buf = 0;
  while (read(fd, &buf, sizeof(buf)) == (ssize_t)sizeof(buf)) {}
}

// Fail-open check for remote or FUSE filesystems where inotify misses external mutations.
int hu_path_is_remote_fs(const char *path) {
  if (!path || !path[0]) return 0;
  struct statfs st;
  if (statfs(path, &st) != 0) return 0;
  unsigned long t = (unsigned long)st.f_type;
  return t == 0x6969UL ||      // NFS
         t == 0x517BUL ||      // SMB
         t == 0xFF534D42UL ||  // CIFS
         t == 0xFE534D42UL ||  // SMB2
         t == 0x65735546UL ||  // FUSE (sshfs, virtiofs, etc.)
         t == 0x01021997UL ||  // 9P
         t == 0x00C36400UL ||  // Ceph
         t == 0x5346414FUL ||  // AFS
         t == 0x47504653UL ||  // GPFS
         t == 0x0BD00BD0UL ||  // Lustre
         t == 0x19830326UL ||  // BeeGFS
         t == 0x786F4256UL ||  // vboxsf
         t == 0x564CUL ||      // NCP
         t == 0xBACBACBCUL;    // vmhgfs
}
#elif defined(__APPLE__)
#include <CoreServices/CoreServices.h>
#include <dirent.h>
#include <errno.h>
#include <limits.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/socket.h>
#include <sys/stat.h>

extern int host_socketpair(int *out_a, int *out_b, int nonblock);

#define HU_MAC_MAX_WAKES 16
#define HU_MAC_MAX_STREAMS 64
#define HU_MAC_Q_CAP 4096
#define HU_MAC_Q_BYTES (2 * 1024 * 1024)

typedef struct { int wd, flag; char *rel; size_t len; } hu_mac_ev;
struct hu_mac_hub;
typedef struct {
  struct hu_mac_hub *hub; int wd, is_data, is_home, state; // 0=init, 1=scheduled, 2=started
  _Atomic int closing; char *dir; size_t dir_len; FSEventStreamRef stream; dispatch_queue_t q;
} hu_mac_stream;
typedef struct hu_mac_hub {
  int rd, wr, closing, overflow, next_wd, data_wd; size_t q_head, q_count, q_bytes, data_dir_len;
  char *data_dir, *data_dir_real; pthread_mutex_t mu; hu_mac_stream *streams[HU_MAC_MAX_STREAMS]; hu_mac_ev q[HU_MAC_Q_CAP];
} hu_mac_hub;
static pthread_mutex_t hu_mac_mu = PTHREAD_MUTEX_INITIALIZER;
static hu_mac_hub *hu_mac_g_hub;
static int hu_mac_wakes[HU_MAC_MAX_WAKES][2]; // {rd+1, wr+1}

static void hu_mac_noop(void *ctx) { (void)ctx; }
static void hu_mac_stream_free(hu_mac_stream *s) {
  if (!s) return;
  atomic_store_explicit(&s->closing, 1, memory_order_release);
  if (s->stream) { if (s->state >= 2) FSEventStreamStop(s->stream); if (s->state >= 1) FSEventStreamInvalidate(s->stream); FSEventStreamRelease(s->stream); }
  if (s->q) { dispatch_sync_f(s->q, NULL, hu_mac_noop); dispatch_release(s->q); }
  free(s->dir); free(s);
}
static void hu_mac_send(int wr) { char b = 1; ssize_t n; if (wr >= 0) do { n = send(wr, &b, 1, 0); } while (n < 0 && errno == EINTR); }
static void hu_mac_drain(int rd) { char buf[256]; ssize_t n; if (rd >= 0) while ((n = recv(rd, buf, sizeof(buf), 0)) > 0 || (n < 0 && errno == EINTR)) {} }
// Lock order: hu_mac_mu -> h->mu. Caller unlocks h->mu.
static hu_mac_hub *hu_mac_lock_hub(int fd) {
  pthread_mutex_lock(&hu_mac_mu);
  hu_mac_hub *h = (hu_mac_g_hub && hu_mac_g_hub->rd == fd) ? hu_mac_g_hub : NULL;
  if (h) pthread_mutex_lock(&h->mu);
  pthread_mutex_unlock(&hu_mac_mu);
  return h;
}
static int hu_mac_is_firmlink(const char *t) {
  static const char *const fm[] = { "/Users", "/Applications", "/Library", "/opt", "/private", "/usr/local", "/cores" };
  for (size_t i = 0; i < 7; i++) { size_t l = strlen(fm[i]); if (!strncmp(t, fm[i], l) && (!t[l] || t[l] == '/')) return 1; }
  return 0;
}
static int hu_mac_eq_ci(const char *s, size_t n, const char *lit) {
  size_t l = strlen(lit); if (n != l) return 0;
  for (size_t i = 0; i < n; i++) if ((s[i] >= 'A' && s[i] <= 'Z' ? s[i] + 32 : s[i]) != lit[i]) return 0;
  return 1;
}
static int hu_mac_ends_ci(const char *s, size_t n, const char *sfx) {
  size_t l = strlen(sfx); if (n < l) return 0;
  return hu_mac_eq_ci(s + n - l, l, sfx);
}
static int hu_mac_is_go_cache(const char *p) {
  static const char *const ks[] = { "/go/pkg/mod", "/go/pkg/sumdb" };
  for (size_t i = 0; i < 2; i++) for (const char *m = strstr(p, ks[i]); m; m = strstr(m + 1, ks[i]))
    if (!m[strlen(ks[i])] || m[strlen(ks[i])] == '/') return 1;
  return 0;
}
static int hu_mac_skip_rel(const char *rel, size_t rlen, int is_home, int must_scan) {
  static const char *const noise[] = { "node_modules", "venv", "site-packages", "dist-packages", "__pycache__", "target", "Pods", "DerivedData", "dist", "build", "Library", "AppData" };
  static const char *const tcc[] = { "documents", "desktop", "downloads", "movies", "library" };
  static const char *const bundles[] = { ".photoslibrary", ".photolibrary", ".migratedphotolibrary", ".musiclibrary", ".tvlibrary", ".aplibrary" };
  for (size_t off = 0, end; off < rlen; off = end + 1) {
    for (end = off; end < rlen && rel[end] != '/'; end++) {}
    size_t slen = end - off; const char *seg = rel + off;
    if (!slen || seg[0] == '.') return 1;
    if (is_home && !off) for (size_t i = 0; i < sizeof(tcc) / sizeof(tcc[0]); i++) if (hu_mac_eq_ci(seg, slen, tcc[i])) return 1;
    for (size_t i = 0; i < sizeof(bundles) / sizeof(bundles[0]); i++) if (hu_mac_ends_ci(seg, slen, bundles[i])) return 1;
    if (end < rlen && slen >= 4 && !memcmp(seg + slen - 4, ".app", 4)) return 1;
    if (end < rlen || must_scan)
      for (size_t i = 0; i < sizeof(noise) / sizeof(noise[0]); i++) { size_t nl = strlen(noise[i]); if (slen == nl && !memcmp(seg, noise[i], nl)) return 1; }
  }
  return 0;
}
static int hu_mac_push_ev(hu_mac_hub *h, int wd, int flag, const char *rel, size_t rlen) {
  if (h->closing) return 0;
  if (h->q_count > 0) {
    hu_mac_ev *p = &h->q[(h->q_head + h->q_count - 1) % HU_MAC_Q_CAP];
    if (p->wd == wd && p->flag == flag && p->len == rlen && (!rlen || !memcmp(p->rel, rel, rlen))) return 0;
  }
  if (h->q_count >= HU_MAC_Q_CAP || rlen >= HU_MAC_Q_BYTES || h->q_bytes > HU_MAC_Q_BYTES - (rlen + 1)) { h->overflow = 1; return 1; }
  char *dup = rlen ? (char *)malloc(rlen + 1) : NULL; if (rlen && !dup) { h->overflow = 1; return 1; }
  if (rlen) { memcpy(dup, rel, rlen); dup[rlen] = '\0'; }
  h->q[(h->q_head + h->q_count++) % HU_MAC_Q_CAP] = (hu_mac_ev){ wd, flag, dup, rlen }; h->q_bytes += rlen + 1; return 1;
}
static void hu_mac_cb(ConstFSEventStreamRef ref, void *info, size_t num, void *epaths, const FSEventStreamEventFlags fl[], const FSEventStreamEventId ids[]) {
  (void)ref; (void)ids;
  hu_mac_stream *s = (hu_mac_stream *)info;
  if (!s || atomic_load_explicit(&s->closing, memory_order_acquire)) return;
  hu_mac_hub *h = s->hub;
  const char **paths = (const char **)epaths;
  int sig = 0;
  pthread_mutex_lock(&h->mu);
  for (size_t i = 0; i < num && !h->closing; i++) {
    FSEventStreamEventFlags f = fl[i];
    if (f & (kFSEventStreamEventFlagUserDropped | kFSEventStreamEventFlagKernelDropped)) {
      if (s->is_data) sig |= hu_mac_push_ev(h, s->wd, 1, "config.json", 11);
      else { h->overflow = 1; sig = 1; }
      continue;
    }
    if (f & kFSEventStreamEventFlagRootChanged) { sig |= hu_mac_push_ev(h, s->wd, 4, "", 0); continue; }
    int must_scan = (f & kFSEventStreamEventFlagMustScanSubDirs) != 0;
    if (must_scan && s->is_data) { sig |= hu_mac_push_ev(h, s->wd, 1, "config.json", 11); continue; }
    const char *p = paths[i]; if (!p) continue;
    const char *pn = (!strncmp(p, "/System/Volumes/Data/", 21) && hu_mac_is_firmlink(p + 20)) ? p + 20 : p;
    if (!s->is_data && h->data_dir_len > 0 && !strncmp(pn, h->data_dir, h->data_dir_len) && (!pn[h->data_dir_len] || pn[h->data_dir_len] == '/')) continue;
    const char *rel = (s->dir_len == 1 && s->dir[0] == '/') ? (pn[0] == '/' ? pn + 1 : NULL)
                    : !strncmp(p, s->dir, s->dir_len) ? (p[s->dir_len] == '/' ? p + s->dir_len + 1 : (!p[s->dir_len] ? "" : NULL)) : NULL;
    if (!rel) {
      const char *dn = (!strncmp(s->dir, "/System/Volumes/Data/", 21) && hu_mac_is_firmlink(s->dir + 20)) ? s->dir + 20 : s->dir;
      size_t dnl = (dn == s->dir) ? s->dir_len : strlen(dn);
      if (pn != p || dn != s->dir)
        rel = !strncmp(pn, dn, dnl) ? (pn[dnl] == '/' ? pn + dnl + 1 : (!pn[dnl] ? "" : NULL)) : NULL;
    }
    if (!rel) continue;
    size_t rlen = strlen(rel); while (rlen > 0 && rel[rlen - 1] == '/') rlen--;
    if (s->is_data) {
      if (rlen == 11 && !memcmp(rel, "config.json", 11)) sig |= hu_mac_push_ev(h, s->wd, 1, rel, rlen);
      continue;
    }
    if (rlen > 0 && (hu_mac_is_go_cache(pn) || hu_mac_skip_rel(rel, rlen, s->is_home, must_scan))) continue;
    if (must_scan) {
      if (rlen == 0) { h->overflow = 1; sig = 1; } else sig |= hu_mac_push_ev(h, s->wd, 8, rel, rlen);
      continue;
    }
    sig |= hu_mac_push_ev(h, s->wd, 1, rel, rlen);
  }
  if (sig && !h->closing && h->wr >= 0) hu_mac_send(h->wr);
  pthread_mutex_unlock(&h->mu);
}
int hu_file_watch_open(void) {
  int rd = -1, wr = -1;
  if (host_socketpair(&rd, &wr, 1) != 0) return -1;
  hu_mac_hub *h = (hu_mac_hub *)calloc(1, sizeof(*h));
  if (!h) { close(rd); close(wr); return -1; }
  h->rd = rd; h->wr = wr; h->next_wd = 1; pthread_mutex_init(&h->mu, NULL);
  pthread_mutex_lock(&hu_mac_mu);
  int ok = (hu_mac_g_hub == NULL); if (ok) hu_mac_g_hub = h;
  pthread_mutex_unlock(&hu_mac_mu);
  if (!ok) { pthread_mutex_destroy(&h->mu); close(rd); close(wr); free(h); return -1; }
  return rd;
}
int hu_file_watch_max_watches(void) { return HU_MAC_MAX_STREAMS; }
int hu_file_watch_add_root(int fd, const char *path, int is_data) {
  struct stat st; char resolved[PATH_MAX];
  if (fd < 0 || !path || !path[0]) return -EINVAL;
  if (stat(path, &st) != 0) return -(errno ? errno : EIO);
  if (!S_ISDIR(st.st_mode)) return -ENOTDIR;
  if (!realpath(path, resolved)) return -(errno ? errno : EIO);
  size_t len = strlen(resolved); while (len > 1 && resolved[len - 1] == '/') len--;
  hu_mac_stream *s = (hu_mac_stream *)calloc(1, sizeof(*s));
  if (!s || !(s->dir = (char *)malloc(len + 1))) { free(s); return -ENOMEM; }
  s->is_data = (is_data == 1); s->is_home = (is_data == 2); s->dir_len = len; memcpy(s->dir, resolved, len); s->dir[len] = '\0';
  char *dd = NULL, *ddr = NULL, *excl_dd = NULL; size_t ddl = 0;
  if (s->is_data) {
    const char *dp = (!strncmp(resolved, "/System/Volumes/Data/", 21) && hu_mac_is_firmlink(resolved + 20)) ? resolved + 20 : resolved;
    ddl = strlen(dp); while (ddl > 1 && dp[ddl - 1] == '/') ddl--;
    if ((dd = (char *)malloc(ddl + 1))) { memcpy(dd, dp, ddl); dd[ddl] = '\0'; }
    ddr = strdup(s->dir);
  }
  hu_mac_hub *h = hu_mac_lock_hub(fd); if (!h) { free(dd); free(ddr); free(s->dir); free(s); return -EBADF; }
  int slot = -1; if (!h->closing) for (int i = 0; i < HU_MAC_MAX_STREAMS; i++) if (!h->streams[i]) { slot = i; break; }
  if (slot >= 0) {
    s->hub = h; s->wd = h->next_wd++; h->streams[slot] = s;
    if (s->is_home && s->dir_len > 1) {
      const char *src = (h->data_dir_real && !strncmp(h->data_dir_real, s->dir, s->dir_len) && h->data_dir_real[s->dir_len] == '/') ? h->data_dir_real
                      : (h->data_dir && !strncmp(h->data_dir, s->dir, s->dir_len) && h->data_dir[s->dir_len] == '/') ? h->data_dir : NULL;
      if (src) excl_dd = strdup(src);
    }
  }
  pthread_mutex_unlock(&h->mu); if (slot < 0) { free(dd); free(ddr); free(excl_dd); free(s->dir); free(s); return -ENOSPC; }
  CFStringRef cf = CFStringCreateWithCString(NULL, s->dir, kCFStringEncodingUTF8);
  CFArrayRef arr = cf ? CFArrayCreate(NULL, (const void **)&cf, 1, &kCFTypeArrayCallBacks) : NULL;
  if (cf) CFRelease(cf);
  FSEventStreamContext ctx = {0}; ctx.info = s;
  if (arr) {
    s->stream = FSEventStreamCreate(NULL, hu_mac_cb, &ctx, arr, kFSEventStreamEventIdSinceNow, 0.02,
                                    kFSEventStreamCreateFlagFileEvents | kFSEventStreamCreateFlagNoDefer | kFSEventStreamCreateFlagWatchRoot);
    CFRelease(arr);
  }
  if (s->stream && s->is_home) {
    CFStringRef ex[2]; CFIndex exn = 0;
    if (s->dir_len > 1 && s->dir_len + 9 <= PATH_MAX) {
      char lib[PATH_MAX]; memcpy(lib, s->dir, s->dir_len); memcpy(lib + s->dir_len, "/Library", 9);
      CFStringRef l = CFStringCreateWithCString(NULL, lib, kCFStringEncodingUTF8);
      if (l) ex[exn++] = l;
    }
    if (excl_dd) { CFStringRef d = CFStringCreateWithCString(NULL, excl_dd, kCFStringEncodingUTF8); if (d) ex[exn++] = d; }
    if (exn > 0) {
      CFArrayRef ea = CFArrayCreate(NULL, (const void **)ex, exn, &kCFTypeArrayCallBacks);
      if (ea) { (void)FSEventStreamSetExclusionPaths(s->stream, ea); CFRelease(ea); }
      for (CFIndex i = 0; i < exn; i++) CFRelease(ex[i]);
    }
  }
  free(excl_dd);
  s->q = s->stream ? dispatch_queue_create("fail.still.sidecar.fsevents", DISPATCH_QUEUE_SERIAL) : NULL;
  if (!s->stream || !s->q) goto fail;
  FSEventStreamSetDispatchQueue(s->stream, s->q); s->state = 1;
  if (!FSEventStreamStart(s->stream)) goto fail;
  s->state = 2;
  if (dd && (h = hu_mac_lock_hub(fd))) {
    if (h->streams[slot] == s) { free(h->data_dir); h->data_dir = dd; h->data_dir_len = ddl; free(h->data_dir_real); h->data_dir_real = ddr; h->data_wd = s->wd; dd = ddr = NULL; }
    pthread_mutex_unlock(&h->mu);
  }
  free(dd); free(ddr);
  return s->wd;
fail:
  if ((h = hu_mac_lock_hub(fd))) { if (h->streams[slot] == s) h->streams[slot] = NULL; pthread_mutex_unlock(&h->mu); }
  free(dd); free(ddr); hu_mac_stream_free(s); return -EIO;
}
int hu_file_watch_add(int fd, const char *path) { return hu_file_watch_add_root(fd, path, 0); }
void hu_file_watch_rm(int fd, int wd) {
  hu_mac_hub *h = hu_mac_lock_hub(fd); if (!h) return;
  hu_mac_stream *drop = NULL;
  for (int i = 0; i < HU_MAC_MAX_STREAMS; i++) if (h->streams[i] && h->streams[i]->wd == wd) { drop = h->streams[i]; h->streams[i] = NULL; break; }
  if (drop && h->data_wd == wd) { free(h->data_dir); free(h->data_dir_real); h->data_dir = h->data_dir_real = NULL; h->data_dir_len = 0; h->data_wd = 0; }
  pthread_mutex_unlock(&h->mu); hu_mac_stream_free(drop);
}
int hu_file_watch_drain_paths(int fd, int *out_wds, int *out_flags, int max_wds, char *out_paths, int paths_cap, int *out_overflow) {
  if (out_overflow) *out_overflow = 0;
  hu_mac_hub *h = hu_mac_lock_hub(fd); if (!h) return -1;
  int count = 0, used = 0;
  while (h->q_count > 0 && count < max_wds) {
    hu_mac_ev *ev = &h->q[h->q_head];
    int need = (out_paths && paths_cap > 0) ? (int)ev->len + 1 : 0;
    if (need > paths_cap) h->overflow = 1;
    else if (need > 0 && used + need > paths_cap) break;
    else {
      if (out_wds) out_wds[count] = ev->wd;
      if (out_flags) out_flags[count] = ev->flag;
      if (need > 0) { if (ev->len) memcpy(out_paths + used, ev->rel, ev->len); out_paths[used + ev->len] = '\0'; used += need; }
      count++;
    }
    h->q_bytes -= ev->len + 1; free(ev->rel); ev->rel = NULL; ev->len = 0;
    h->q_head = (h->q_head + 1) % HU_MAC_Q_CAP; h->q_count--;
  }
  if (h->overflow && out_overflow) { *out_overflow = 1; h->overflow = 0; }
  hu_mac_drain(h->rd);
  if ((h->q_count > 0 || h->overflow) && !h->closing && h->wr >= 0) hu_mac_send(h->wr);
  pthread_mutex_unlock(&h->mu); return count;
}
int hu_file_watch_drain(int fd, int *w, int *f, int m, int *ov, int d) { (void)d; return hu_file_watch_drain_paths(fd, w, f, m, NULL, 0, ov); }
void hu_file_watch_close(int fd) {
  if (fd < 0) return;
  pthread_mutex_lock(&hu_mac_mu);
  for (int i = 0; i < HU_MAC_MAX_WAKES; i++) if (hu_mac_wakes[i][0] == fd + 1) {
    int wr = hu_mac_wakes[i][1] - 1; hu_mac_wakes[i][0] = hu_mac_wakes[i][1] = 0;
    pthread_mutex_unlock(&hu_mac_mu); close(fd); if (wr >= 0) close(wr); return;
  }
  hu_mac_hub *h = (hu_mac_g_hub && hu_mac_g_hub->rd == fd) ? hu_mac_g_hub : NULL;
  if (h) hu_mac_g_hub = NULL;
  pthread_mutex_unlock(&hu_mac_mu);
  if (!h) { close(fd); return; }
  hu_mac_stream *drop[HU_MAC_MAX_STREAMS]; pthread_mutex_lock(&h->mu);
  int wr = h->wr; h->wr = -1; h->closing = 1; memcpy(drop, h->streams, sizeof(drop)); memset(h->streams, 0, sizeof(h->streams));
  pthread_mutex_unlock(&h->mu);
  for (int i = 0; i < HU_MAC_MAX_STREAMS; i++) hu_mac_stream_free(drop[i]);
  for (size_t i = 0; i < h->q_count; i++) free(h->q[(h->q_head + i) % HU_MAC_Q_CAP].rel);
  free(h->data_dir); free(h->data_dir_real); pthread_mutex_destroy(&h->mu); close(fd); if (wr >= 0) close(wr); free(h);
}
int hu_file_watch_wake_open(void) {
  int rd = -1, wr = -1, slot = -1;
  if (host_socketpair(&rd, &wr, 1) != 0) return -1;
  pthread_mutex_lock(&hu_mac_mu);
  for (int i = 0; i < HU_MAC_MAX_WAKES; i++) if (!hu_mac_wakes[i][0]) { hu_mac_wakes[i][0] = rd + 1; hu_mac_wakes[i][1] = wr + 1; slot = i; break; }
  pthread_mutex_unlock(&hu_mac_mu);
  if (slot < 0) { close(rd); close(wr); return -1; }
  return rd;
}
void hu_file_watch_wake_signal(int fd) {
  if (fd < 0) return;
  pthread_mutex_lock(&hu_mac_mu);
  for (int i = 0; i < HU_MAC_MAX_WAKES; i++) if (hu_mac_wakes[i][0] == fd + 1) { hu_mac_send(hu_mac_wakes[i][1] - 1); break; }
  pthread_mutex_unlock(&hu_mac_mu);
}
void hu_file_watch_wake_drain(int fd) { hu_mac_drain(fd); }
int hu_path_is_remote_fs(const char *path) {
  struct statfs st;
  if (!path || !path[0] || statfs(path, &st) != 0) return 0;
  if (!(st.f_flags & MNT_LOCAL) || (st.f_flags & MNT_REMOVABLE) || !strncmp(st.f_mntonname, "/Volumes/", 9)) return 1;
  static const char *const bad[] = { "nfs", "smbfs", "afpfs", "webdav", "cifs", "ftp", "autofs", "devfs", "lifs", "macfuse", "osxfuse", "fusefs", "fskit", "ntfs", "exfat", "msdos", "cd9660", "udf" };
  for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); i++) if (!strcmp(st.f_fstypename, bad[i])) return 1;
  return 0;
}
#else
int hu_file_watch_open(void) { return -1; }
int hu_file_watch_max_watches(void) { return 0; }
int hu_file_watch_add(int fd, const char *path) { (void)fd; (void)path; return -1; }
int hu_file_watch_add_root(int fd, const char *path, int is_data) { (void)fd; (void)path; (void)is_data; return -1; }
void hu_file_watch_rm(int fd, int wd) { (void)fd; (void)wd; }
int hu_file_watch_drain(int fd, int *w, int *f, int m, int *ov, int d) { (void)fd; (void)w; (void)f; (void)m; (void)d; if (ov) *ov = 0; return 0; }
int hu_file_watch_drain_paths(int fd, int *w, int *f, int m, char *p, int c, int *ov) { (void)fd; (void)w; (void)f; (void)m; (void)p; (void)c; if (ov) *ov = 0; return 0; }
void hu_file_watch_close(int fd) { (void)fd; }
int hu_file_watch_wake_open(void) { return -1; }
void hu_file_watch_wake_signal(int fd) { (void)fd; }
void hu_file_watch_wake_drain(int fd) { (void)fd; }
int hu_path_is_remote_fs(const char *path) { (void)path; return 0; }
#endif

#if defined(__linux__) || defined(__APPLE__)
int hu_probe_dir_err(const char *path) {
  if (!path || !path[0]) return -EINVAL;
  DIR *dp = opendir(path); if (dp) { closedir(dp); return 0; } return -(errno ? errno : EIO);
}
int hu_probe_file_read_err(const char *dir, const char *name) {
  if (!dir || !name || !name[0]) return -EINVAL;
  int dfd = open(dir, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW); if (dfd < 0) return -(errno ? errno : EIO);
  int fd = openat(dfd, name, O_RDONLY | O_CLOEXEC | O_NOFOLLOW); int err = fd < 0 ? -(errno ? errno : EIO) : 0;
  if (fd >= 0) close(fd); close(dfd); return err;
}
#else
int hu_probe_dir_err(const char *path) { (void)path; return 0; }
int hu_probe_file_read_err(const char *dir, const char *name) { (void)dir; (void)name; return 0; }
#endif
