// OS process/socket inspection and bounded file I/O helpers for host_devices.
// On non-Linux platforms, process inspection primitives fail closed (-1).
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <netinet/in.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

int hd_self_pid(void) { return (int)getpid(); }
int hd_self_pgid(void) { return (int)getpgrp(); }

int hd_shutdown_wr(int fd) { return shutdown(fd, SHUT_WR); }

int hd_set_sockbuf(int fd, int bytes) {
  int r1 = setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &bytes, sizeof(bytes));
  int r2 = setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &bytes, sizeof(bytes));
  return (r1 == 0 && r2 == 0) ? 0 : -1;
}

int hd_peer_port(int fd) {
  struct sockaddr_storage ss;
  socklen_t len = sizeof(ss);
  if (getpeername(fd, (struct sockaddr *)&ss, &len) != 0) return -1;
  if (ss.ss_family == AF_INET) {
    struct sockaddr_in *in = (struct sockaddr_in *)&ss;
    return (int)ntohs(in->sin_port);
  }
  if (ss.ss_family == AF_INET6) {
    struct sockaddr_in6 *in6 = (struct sockaddr_in6 *)&ss;
    return (int)ntohs(in6->sin6_port);
  }
  return -1;
}

int hd_tcp_write_nosig(int fd, const void *buf, int len) {
  if (len <= 0) return 0;
  ssize_t n;
  do {
#ifdef MSG_NOSIGNAL
    n = send(fd, buf, (size_t)len, MSG_NOSIGNAL);
#else
    n = write(fd, buf, (size_t)len);
#endif
  } while (n < 0 && errno == EINTR);
  if (n < 0) {
    if (errno == EAGAIN || errno == EWOULDBLOCK) return -2;
    return -1;
  }
  return (int)n;
}

int hd_tcp_read_nb(int fd, void *buf, int cap) {
  if (cap <= 0) return 0;
  ssize_t n;
  do {
    n = recv(fd, buf, (size_t)cap, MSG_DONTWAIT);
  } while (n < 0 && errno == EINTR);
  if (n < 0) {
    if (errno == EAGAIN || errno == EWOULDBLOCK) return -2;
    return -1;
  }
  return (int)n;
}

// Returns 1 if POLLERR or POLLHUP (full hangup/reset) is asserted, 0 otherwise.
// Note: peer shutdown(SHUT_WR) alone triggers POLLIN/POLLRDHUP, NOT POLLHUP/POLLERR.
int hd_poll_write_broken(int fd) {
  struct pollfd p;
  p.fd = fd;
  p.events = POLLOUT;
  p.revents = 0;
  int rc = poll(&p, 1, 0);
  if (rc < 0) return 1;
  if ((p.revents & (POLLERR | POLLHUP | POLLNVAL)) != 0) return 1;
  return 0;
}

int hd_open_ro(const char *path) {
  if (!path) return -1;
  int fd;
  do {
    fd = open(path, O_RDONLY | O_CLOEXEC);
  } while (fd < 0 && errno == EINTR);
  return fd;
}

int hd_read_fd(int fd, void *buf, int cap) {
  if (cap <= 0) return 0;
  ssize_t n;
  do {
    n = read(fd, buf, (size_t)cap);
  } while (n < 0 && errno == EINTR);
  if (n < 0) return -1;
  return (int)n;
}

int hd_close_fd(int fd) {
  if (fd < 0) return 0;
  return close(fd);
}

int64_t hd_file_size(const char *path) {
  if (!path) return -1;
  struct stat st;
  if (stat(path, &st) != 0) return -1;
  if (!S_ISREG(st.st_mode)) return -1;
  return (int64_t)st.st_size;
}

int hd_realpath(const char *path, char *out_buf, int cap) {
  if (!path || !out_buf || cap <= 1) return -1;
  char resolved[PATH_MAX];
  if (!realpath(path, resolved)) return -1;
  size_t n = strlen(resolved);
  if ((int)n >= cap) return -1;
  memcpy(out_buf, resolved, n + 1);
  return (int)n;
}

#ifdef __linux__

static int parse_proc_stat(int pid, int *out_ppid, int *out_pgid) {
  char path[64];
  snprintf(path, sizeof(path), "/proc/%d/stat", pid);
  FILE *f = fopen(path, "r");
  if (!f) return -1;
  char buf[1024];
  size_t n = fread(buf, 1, sizeof(buf) - 1, f);
  fclose(f);
  if (n == 0) return -1;
  buf[n] = '\0';
  char *rparen = strrchr(buf, ')');
  if (!rparen) return -1;
  char state = 0;
  int ppid = -1;
  int pgid = -1;
  if (sscanf(rparen + 2, "%c %d %d", &state, &ppid, &pgid) != 3) return -1;
  if (out_ppid) *out_ppid = ppid;
  if (out_pgid) *out_pgid = pgid;
  return 0;
}

int hd_proc_ppid(int pid) {
  int ppid = -1;
  if (parse_proc_stat(pid, &ppid, NULL) != 0) return -1;
  return ppid;
}

int hd_proc_pgid(int pid) {
  int pgid = -1;
  if (parse_proc_stat(pid, NULL, &pgid) != 0) return -1;
  return pgid;
}

int hd_proc_cwd(int pid, char *out_buf, int cap) {
  if (!out_buf || cap <= 1) return -1;
  char path[64];
  snprintf(path, sizeof(path), "/proc/%d/cwd", pid);
  char linkbuf[PATH_MAX];
  ssize_t n = readlink(path, linkbuf, sizeof(linkbuf) - 1);
  if (n <= 0) return -1;
  linkbuf[n] = '\0';
  return hd_realpath(linkbuf, out_buf, cap);
}

static int collect_inodes_for_port(const char *proc_net_path, int want_port, uint64_t *inodes, int count, int cap) {
  FILE *f = fopen(proc_net_path, "r");
  if (!f) return count;
  char line[512];
  if (!fgets(line, sizeof(line), f)) {
    fclose(f);
    return count;
  }
  while (fgets(line, sizeof(line), f) && count < cap) {
    unsigned int slot = 0;
    char local_addr[128];
    char rem_addr[128];
    unsigned int st = 0;
    unsigned long long inode = 0;
    // Format: sl local_address rem_address st tx_queue:rx_queue tr:tm->when retrnsmt uid timeout inode
    int matched = sscanf(line, " %u: %127s %127s %x %*s %*s %*s %*u %*u %llu", &slot, local_addr, rem_addr, &st, &inode);
    if (matched < 5 || inode == 0) continue;
    char *colon = strrchr(local_addr, ':');
    if (!colon) continue;
    unsigned int port = 0;
    if (sscanf(colon + 1, "%x", &port) != 1) continue;
    if ((int)port != want_port) continue;
    int dup = 0;
    for (int i = 0; i < count; i++) {
      if (inodes[i] == (uint64_t)inode) {
        dup = 1;
        break;
      }
    }
    if (!dup) inodes[count++] = (uint64_t)inode;
  }
  fclose(f);
  return count;
}

static int has_inode(const uint64_t *inodes, int n, uint64_t target) {
  for (int i = 0; i < n; i++) {
    if (inodes[i] == target) return 1;
  }
  return 0;
}

// Returns number of PIDs written to out_pids (>= 0), or -1 on OS probe failure.
int hd_tcp_port_pids(int port, int *out_pids, int cap) {
  if (port <= 0 || port > 65535 || !out_pids || cap <= 0) return -1;
  uint64_t inodes[32];
  int ninodes = 0;
  ninodes = collect_inodes_for_port("/proc/net/tcp", port, inodes, ninodes, 32);
  ninodes = collect_inodes_for_port("/proc/net/tcp6", port, inodes, ninodes, 32);
  if (ninodes == 0) return 0;

  DIR *proc = opendir("/proc");
  if (!proc) return -1;
  int found = 0;
  struct dirent *ent;
  while ((ent = readdir(proc)) != NULL && found < cap) {
    if (!isdigit((unsigned char)ent->d_name[0])) continue;
    int pid = atoi(ent->d_name);
    if (pid <= 0) continue;
    char fd_dir_path[96];
    snprintf(fd_dir_path, sizeof(fd_dir_path), "/proc/%d/fd", pid);
    DIR *fddir = opendir(fd_dir_path);
    if (!fddir) continue;
    int matched = 0;
    struct dirent *fdent;
    while ((fdent = readdir(fddir)) != NULL) {
      if (fdent->d_name[0] == '.') continue;
      char link_path[160];
      snprintf(link_path, sizeof(link_path), "/proc/%d/fd/%s", pid, fdent->d_name);
      char target[128];
      ssize_t n = readlink(link_path, target, sizeof(target) - 1);
      if (n <= 8) continue;
      target[n] = '\0';
      if (strncmp(target, "socket:[", 8) == 0) {
        unsigned long long ino = strtoull(target + 8, NULL, 10);
        if (has_inode(inodes, ninodes, (uint64_t)ino)) {
          matched = 1;
          break;
        }
      }
    }
    closedir(fddir);
    if (matched) out_pids[found++] = pid;
  }
  closedir(proc);
  return found;
}

#else

int hd_proc_ppid(int pid) { (void)pid; return -1; }
int hd_proc_pgid(int pid) { (void)pid; return -1; }
int hd_proc_cwd(int pid, char *out_buf, int cap) { (void)pid; (void)out_buf; (void)cap; return -1; }
int hd_tcp_port_pids(int port, int *out_pids, int cap) { (void)port; (void)out_pids; (void)cap; return -1; }

#endif
