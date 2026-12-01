// OS process/socket inspection, 4-tuple loopback lookup, and bounded file I/O for host_devices.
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

int hd_local_port(int fd) {
  struct sockaddr_storage ss;
  socklen_t len = sizeof(ss);
  if (getsockname(fd, (struct sockaddr *)&ss, &len) != 0) return -1;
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

// Fills `out_buf` with `nbytes * 2` lowercase hex characters from `/dev/urandom`.
// Returns hex length on success, -1 on error.
int hd_random_hex(int nbytes, char *out_buf, int cap) {
  if (nbytes <= 0 || !out_buf || cap < nbytes * 2 + 1) return -1;
  int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
  if (fd < 0) return -1;
  unsigned char raw[64];
  if (nbytes > (int)sizeof(raw)) nbytes = (int)sizeof(raw);
  int got = 0;
  while (got < nbytes) {
    ssize_t n = read(fd, raw + got, (size_t)(nbytes - got));
    if (n <= 0) {
      if (n < 0 && errno == EINTR) continue;
      close(fd);
      return -1;
    }
    got += (int)n;
  }
  close(fd);
  static const char hex[] = "0123456789abcdef";
  for (int i = 0; i < nbytes; i++) {
    out_buf[i * 2] = hex[(raw[i] >> 4) & 0xf];
    out_buf[i * 2 + 1] = hex[raw[i] & 0xf];
  }
  out_buf[nbytes * 2] = '\0';
  return nbytes * 2;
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

static int is_loopback_hex(const char *addr_hex, int is_v6) {
  if (!is_v6) {
    // 127.0.0.1 in little-endian /proc/net/tcp is "0100007F" (big-endian: "7F000001")
    return strcasecmp(addr_hex, "0100007F") == 0 || strcasecmp(addr_hex, "7F000001") == 0;
  }
  // ::1 or ::ffff:127.0.0.1
  return strcasecmp(addr_hex, "00000000000000000000000001000000") == 0 ||
         strcasecmp(addr_hex, "00000000000000000000000000000001") == 0 ||
         strcasecmp(addr_hex, "0000000000000000FFFF00000100007F") == 0;
}

// Matches exact loopback 4-tuple for the client end of an accepted connection:
// client_local == loopback:client_peer_port AND client_remote == loopback:server_local_port.
static int collect_inodes_for_conn(
    const char *proc_net_path,
    int is_v6,
    int server_local_port,
    int client_peer_port,
    uint64_t *inodes,
    int count,
    int cap) {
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
    int matched = sscanf(line, " %u: %127s %127s %x %*s %*s %*s %*u %*u %llu", &slot, local_addr, rem_addr, &st, &inode);
    if (matched < 5 || inode == 0) continue;
    char *lcolon = strrchr(local_addr, ':');
    char *rcolon = strrchr(rem_addr, ':');
    if (!lcolon || !rcolon) continue;
    *lcolon = '\0';
    *rcolon = '\0';
    unsigned int lport = 0;
    unsigned int rport = 0;
    if (sscanf(lcolon + 1, "%x", &lport) != 1) continue;
    if (sscanf(rcolon + 1, "%x", &rport) != 1) continue;
    if ((int)lport != client_peer_port) continue;
    if (server_local_port > 0) {
      if ((int)rport != server_local_port) continue;
      if (!is_loopback_hex(local_addr, is_v6) || !is_loopback_hex(rem_addr, is_v6)) continue;
    }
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

// Returns number of PIDs holding the client socket of loopback 4-tuple (server_local_port, client_peer_port),
// or -1 on OS probe failure.
int hd_tcp_conn_pids(int server_local_port, int client_peer_port, int *out_pids, int cap) {
  if (client_peer_port <= 0 || client_peer_port > 65535 || !out_pids || cap <= 0) return -1;
  if (server_local_port < 0 || server_local_port > 65535) return -1;
  uint64_t inodes[32];
  int ninodes = 0;
  ninodes = collect_inodes_for_conn("/proc/net/tcp", 0, server_local_port, client_peer_port, inodes, ninodes, 32);
  ninodes = collect_inodes_for_conn("/proc/net/tcp6", 1, server_local_port, client_peer_port, inodes, ninodes, 32);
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
int hd_tcp_conn_pids(int server_local_port, int client_peer_port, int *out_pids, int cap) {
  (void)server_local_port;
  (void)client_peer_port;
  (void)out_pids;
  (void)cap;
  return -1;
}

#endif
