// Linux descriptors handed to the same readiness poller as TCP streams.
#define _GNU_SOURCE
#include <fcntl.h>
#include <errno.h>
#include <signal.h>
#include <stddef.h>
#include <string.h>
#include <sys/file.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>
#include <netinet/in.h>
#include <arpa/inet.h>

int host_signal_fd(void) {
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGTERM);
  sigaddset(&set, SIGINT);
  if (sigprocmask(SIG_BLOCK, &set, NULL) < 0) return -1;
  return signalfd(-1, &set, SFD_CLOEXEC | SFD_NONBLOCK);
}

int host_run_lock(const char *path) {
  int fd = open(path, O_DIRECTORY | O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
  if (fd >= 0 && flock(fd, LOCK_EX | LOCK_NB) < 0) { int busy = errno == EWOULDBLOCK; close(fd); return busy ? -2 : -1; }
  return fd;
}

// Called only after obtaining the run directory lock.
int host_status_listener(const char *path) {
  struct sockaddr_un addr = { .sun_family = AF_UNIX };
  if (strlen(path) >= sizeof(addr.sun_path)) return -1;
  strcpy(addr.sun_path, path);
  struct stat st;
  if (lstat(path, &st) == 0 && (!S_ISSOCK(st.st_mode) || unlink(path) < 0)) return -1;
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return -1;
  if (bind(fd, (void *)&addr, sizeof(addr)) < 0) { close(fd); return -1; }
  if (chmod(path, 0600) < 0 || listen(fd, 32) < 0) { close(fd); unlink(path); return -1; }
  return fd;
}

int host_is_loop_listener(int fd) {
  struct sockaddr_in addr;
  socklen_t size = sizeof(addr);
  int listening = 0;
  socklen_t len = sizeof(listening);
  return getsockname(fd, (void *)&addr, &size) == 0 && addr.sin_family == AF_INET &&
         addr.sin_addr.s_addr == htonl(INADDR_LOOPBACK) &&
         getsockopt(fd, SOL_SOCKET, SO_ACCEPTCONN, &listening, &len) == 0 && listening;
}

#include <dirent.h>
#include <stdint.h>
#include <stdio.h>
int host_open_fds(void) {
  DIR *dir = opendir("/proc/self/fd");
  if (!dir) return -1;
  int n = -1; // Exclude dir itself.
  struct dirent *e;
  while ((e = readdir(dir))) if (e->d_name[0] != '.') ++n;
  closedir(dir);
  return n;
}
int64_t host_pid_rss(int pid) {
  if (pid <= 0) return 0;
  char path[64];
  snprintf(path, sizeof(path), "/proc/%d/statm", pid);
  FILE *f = fopen(path, "r");
  if (!f) return 0;
  long pages = 0;
  int ok = fscanf(f, "%*d %ld", &pages);
  fclose(f);
  return ok == 1 ? (int64_t)pages * sysconf(_SC_PAGESIZE) : 0;
}

int64_t host_rss_bytes(void) { return host_pid_rss(getpid()); }

#include <sys/inotify.h>
#include <sys/syscall.h>

// Register before inspecting hub.json or heap.answer so a rename cannot be lost.
int host_watch_dir(const char *path) {
  int fd = inotify_init1(IN_CLOEXEC | IN_NONBLOCK);
  if (fd < 0) return -1;
  if (inotify_add_watch(fd, path, IN_MOVED_TO | IN_CLOSE_WRITE | IN_DELETE) < 0) {
    close(fd);
    return -1;
  }
  return fd;
}
void host_clear_watch(int fd) {
  char events[4096];
  while (read(fd, events, sizeof events) > 0) {}
}
int host_owner_fd(int pid) { return syscall(SYS_pidfd_open, pid, 0); }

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
