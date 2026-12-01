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

int hd_pread_fd(int fd, void *buf, int cap, int64_t offset) {
  if (cap <= 0 || offset < 0) return 0;
  ssize_t n;
  do {
    n = pread(fd, buf, (size_t)cap, (off_t)offset);
  } while (n < 0 && errno == EINTR);
  if (n < 0) return -1;
  return (int)n;
}

int hd_mkdir_p(const char *dir) {
  if (!dir || dir[0] == '\0') return -1;
  char tmp[PATH_MAX];
  size_t len = strlen(dir);
  if (len >= sizeof(tmp)) return -1;
  memcpy(tmp, dir, len + 1);
  for (size_t i = 1; i < len; i++) {
    if (tmp[i] == '/') {
      tmp[i] = '\0';
      if (mkdir(tmp, 0755) != 0 && errno != EEXIST) return -1;
      tmp[i] = '/';
    }
  }
  if (mkdir(tmp, 0755) != 0 && errno != EEXIST) return -1;
  return 0;
}

int hd_copy_file_atomic(const char *src_path, const char *dst_path) {
  if (!src_path || !dst_path) return -1;
  char part_path[PATH_MAX];
  if (snprintf(part_path, sizeof(part_path), "%s.part", dst_path) >= (int)sizeof(part_path)) return -1;
  int in_fd = open(src_path, O_RDONLY | O_CLOEXEC);
  if (in_fd < 0) return -1;
  int out_fd = open(part_path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
  if (out_fd < 0) {
    close(in_fd);
    return -1;
  }
  unsigned char buf[16384];
  int ok = 1;
  for (;;) {
    ssize_t n = read(in_fd, buf, sizeof(buf));
    if (n < 0) {
      if (errno == EINTR) continue;
      ok = 0;
      break;
    }
    if (n == 0) break;
    ssize_t off = 0;
    while (off < n) {
      ssize_t w = write(out_fd, buf + off, (size_t)(n - off));
      if (w < 0) {
        if (errno == EINTR) continue;
        ok = 0;
        break;
      }
      off += w;
    }
    if (!ok) break;
  }
  close(in_fd);
  if (close(out_fd) != 0) ok = 0;
  if (!ok) {
    unlink(part_path);
    return -1;
  }
  if (rename(part_path, dst_path) != 0) {
    unlink(part_path);
    return -1;
  }
  return 0;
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

// Matches exact 4-tuple for the client end of an accepted connection in /proc/net/tcp or /proc/net/tcp6:
// client_local == want_client_local AND client_remote == want_client_rem.
static int collect_inodes_exact(
    const char *proc_net_path,
    const char *want_client_local,
    const char *want_client_rem,
    uint64_t *inodes,
    int count,
    int cap) {
  FILE *f = fopen(proc_net_path, "r");
  if (!f) return -1;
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
    if (strcasecmp(local_addr, want_client_local) != 0) continue;
    if (strcasecmp(rem_addr, want_client_rem) != 0) continue;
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

static int pids_for_inodes(const uint64_t *inodes, int ninodes, int *out_pids, int cap) {
  if (ninodes <= 0) return 0;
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

// Inspects the accepted socket's exact address family and full local/peer addresses via
// getsockname/getpeername, scans ONLY the matching /proc/net/tcp or /proc/net/tcp6 table,
// and returns PIDs holding the peer socket inode, or -1 on OS probe failure.
int hd_tcp_fd_pids(int accepted_fd, int *out_pids, int cap) {
  if (accepted_fd < 0 || !out_pids || cap <= 0) return -1;
  struct sockaddr_storage local_sa;
  struct sockaddr_storage peer_sa;
  socklen_t local_len = sizeof(local_sa);
  socklen_t peer_len = sizeof(peer_sa);
  if (getsockname(accepted_fd, (struct sockaddr *)&local_sa, &local_len) != 0) return -1;
  if (getpeername(accepted_fd, (struct sockaddr *)&peer_sa, &peer_len) != 0) return -1;
  if (local_sa.ss_family != peer_sa.ss_family) return -1;

  char want_client_local[64];
  char want_client_rem[64];
  const char *table_path = NULL;

  if (local_sa.ss_family == AF_INET) {
    const struct sockaddr_in *l4 = (const struct sockaddr_in *)&local_sa;
    const struct sockaddr_in *p4 = (const struct sockaddr_in *)&peer_sa;
    uint32_t laddr = l4->sin_addr.s_addr;
    uint32_t paddr = p4->sin_addr.s_addr;
    snprintf(want_client_local, sizeof(want_client_local), "%08X:%04X", paddr, (unsigned int)ntohs(p4->sin_port));
    snprintf(want_client_rem, sizeof(want_client_rem), "%08X:%04X", laddr, (unsigned int)ntohs(l4->sin_port));
    table_path = "/proc/net/tcp";
  } else if (local_sa.ss_family == AF_INET6) {
    const struct sockaddr_in6 *l6 = (const struct sockaddr_in6 *)&local_sa;
    const struct sockaddr_in6 *p6 = (const struct sockaddr_in6 *)&peer_sa;
    uint32_t lw[4];
    uint32_t pw[4];
    memcpy(lw, l6->sin6_addr.s6_addr, 16);
    memcpy(pw, p6->sin6_addr.s6_addr, 16);
    snprintf(
        want_client_local,
        sizeof(want_client_local),
        "%08X%08X%08X%08X:%04X",
        pw[0], pw[1], pw[2], pw[3],
        (unsigned int)ntohs(p6->sin6_port));
    snprintf(
        want_client_rem,
        sizeof(want_client_rem),
        "%08X%08X%08X%08X:%04X",
        lw[0], lw[1], lw[2], lw[3],
        (unsigned int)ntohs(l6->sin6_port));
    table_path = "/proc/net/tcp6";
  } else {
    return -1;
  }

  uint64_t inodes[32];
  int ninodes = collect_inodes_exact(table_path, want_client_local, want_client_rem, inodes, 0, 32);
  if (ninodes < 0) return -1;
  return pids_for_inodes(inodes, ninodes, out_pids, cap);
}

#else

int hd_proc_ppid(int pid) { (void)pid; return -1; }
int hd_proc_pgid(int pid) { (void)pid; return -1; }
int hd_proc_cwd(int pid, char *out_buf, int cap) { (void)pid; (void)out_buf; (void)cap; return -1; }
int hd_tcp_fd_pids(int accepted_fd, int *out_pids, int cap) {
  (void)accepted_fd;
  (void)out_pids;
  (void)cap;
  return -1;
}

#endif
