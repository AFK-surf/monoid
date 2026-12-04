// The admin CLI's, enrollment's and the update command's requests through the shell (host_native's hn_http): the
// admin CLI and enrollment never follow a redirect; the update command does where station_cli asks, and no
// Authorization goes to another host.
#ifdef __APPLE__
#ifndef _DARWIN_C_SOURCE
#define _DARWIN_C_SOURCE
#endif
#elif !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif
#include "../../host_native/native/net.h"

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// One request; `headers` are "name: value" lines; the body taken whole up to `most` bytes, its header lines into
// `*head` (`*head_len`). NULL when it failed (`*code` 0) or `code` is NULL and the status is not 2xx.
static void *request(const char *method, const char *url, const char *headers, const char *body, int64_t body_len,
                     long timeout_ms, int follow, const char *proxy, const char *ca_pem, const char *connect_to,
                     size_t most, int32_t *len, int32_t *code, char **head, int32_t *head_len) {
  hn_request rq = {
    .method = method, .url = url, .headers = headers, .body = body, .body_len = body_len > 0 ? (size_t)body_len : 0,
    .timeout_ms = timeout_ms, .follow = follow, .proxy = proxy, .ca_pem = ca_pem, .connect_to = connect_to,
    .wake = -1, .most = (int64_t)most,
  };
  hn_response rs;
  int ok = hn_http(&rq, &rs);
  if (code) *code = ok ? (int32_t)rs.status : 0;
  void *out = NULL;
  if (ok && (code || (rs.status >= 200 && rs.status < 300))) {
    out = rs.body;
    rs.body = NULL;
    *len = (int32_t)rs.body_len;
    if (head) { *head = rs.head; *head_len = (int32_t)rs.head_len; rs.head = NULL; }
  }
  hn_response_free(&rs);
  return out;
}

// The admin CLI's and enrollment's requests: JSON, posted where a body is given, 30 s, no redirect, 16 MiB.
void *host_cli_http(const char *url, const char *bearer, const char *body, int32_t *len, int32_t *code) {
  size_t n = strlen(bearer);
  char *headers = malloc(n + sizeof "\nContent-Type: application/json");
  if (!headers) return NULL;
  memcpy(headers, bearer, n);
  strcpy(headers + n, "\nContent-Type: application/json");
  void *p = request(*body ? "POST" : "GET", url, headers, body, (int64_t)strlen(body), 30000L, 0, NULL, NULL, NULL,
                    16 * 1024 * 1024, len, code, NULL, NULL);
  free(headers);
  return p;
}

void *host_admin_http(const char *url, const char *bearer, const char *body, int32_t *len) {
  return host_cli_http(url, bearer, body, len, NULL);
}

// station_cli's requests (the update command): its method, headers, body, timeout, redirects, proxy and CA as it asks;
// a canonical cloud's through its entry (`connect_to`); a delta's body up to `most` bytes.
void *host_cli_fetch(const char *method, const char *url, const char *headers, const char *body, int64_t body_len,
                     int32_t timeout_ms, int32_t follow, const char *proxy, const char *ca_pem, const char *connect_to,
                     int64_t most, int32_t *len, int32_t *code, char **head, int32_t *head_len) {
  if (most <= 0 || most > INT32_MAX) return NULL;
  return request(method, url, headers, body, body_len, timeout_ms, follow, proxy, ca_pem, connect_to, (size_t)most,
                 len, code, head, head_len);
}

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>
#ifdef __linux__
#include <sys/sysinfo.h>
#elif defined(__APPLE__)
#include <mach/mach.h>
#include <sys/sysctl.h>
#endif

int32_t host_cpu_count(void) {
  long n = sysconf(_SC_NPROCESSORS_ONLN);
  return (n > 0) ? (int32_t)n : 1;
}

int64_t host_mem_total(void) {
#ifdef __linux__
  struct sysinfo si;
  if (sysinfo(&si) == 0) return (int64_t)si.totalram * (int64_t)(si.mem_unit ? si.mem_unit : 1);
#elif defined(__APPLE__)
  uint64_t total = 0;
  size_t sz = sizeof(total);
  if (sysctlbyname("hw.memsize", &total, &sz, NULL, 0) == 0) return (int64_t)total;
#endif
  return 0;
}

int64_t host_mem_used(void) {
#ifdef __linux__
  struct sysinfo si;
  if (sysinfo(&si) == 0) {
    int64_t u = (int64_t)(si.mem_unit ? si.mem_unit : 1);
    int64_t mt = (int64_t)si.totalram * u;
    int64_t mf = ((int64_t)si.freeram + (int64_t)si.bufferram) * u;
    return (mt > mf) ? (mt - mf) : 0;
  }
#elif defined(__APPLE__)
  vm_statistics64_data_t vm;
  mach_msg_type_number_t count = HOST_VM_INFO64_COUNT;
  mach_port_t host = mach_host_self();
  kern_return_t kr = host_statistics64(host, HOST_VM_INFO64, (host_info64_t)&vm, &count);
  mach_port_deallocate(mach_task_self(), host);
  if (kr == KERN_SUCCESS) {
    int64_t used_pages = (int64_t)vm.internal_page_count - (int64_t)vm.purgeable_count
                       + (int64_t)vm.wire_count + (int64_t)vm.compressor_page_count;
    if (used_pages < 0) used_pages = 0;
    return used_pages * (int64_t)vm_page_size;
  }
#endif
  return 0;
}

int64_t host_swap_used(void) {
#ifdef __linux__
  struct sysinfo si;
  if (sysinfo(&si) == 0) {
    int64_t u = (int64_t)(si.mem_unit ? si.mem_unit : 1);
    int64_t st = (int64_t)si.totalswap * u;
    int64_t sf = (int64_t)si.freeswap * u;
    return (st > sf) ? (st - sf) : 0;
  }
#elif defined(__APPLE__)
  struct xsw_usage xsw;
  size_t sz = sizeof(xsw);
  if (sysctlbyname("vm.swapusage", &xsw, &sz, NULL, 0) == 0) return (int64_t)xsw.xsu_used;
#endif
  return 0;
}

int64_t host_uptime_sec(void) {
#ifdef __linux__
  struct sysinfo si;
  if (sysinfo(&si) == 0) return (int64_t)si.uptime;
#elif defined(__APPLE__)
  struct timeval bt;
  size_t sz = sizeof(bt);
  int mib[2] = { CTL_KERN, KERN_BOOTTIME };
  if (sysctl(mib, 2, &bt, &sz, NULL, 0) == 0) {
    time_t now = time(NULL);
    return now > bt.tv_sec ? (int64_t)(now - bt.tv_sec) : 0;
  }
#endif
  return 0;
}

int host_fd_set_nonblocking(int fd) {
  int flags = fcntl(fd, F_GETFL, 0);
  if (flags < 0) return -1;
  return fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

static int64_t host_mono_ms(void) {
  struct timespec ts;
  if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
  return (int64_t)ts.tv_sec * 1000 + (int64_t)(ts.tv_nsec / 1000000);
}

// Non-blocking, cancel-aware loopback TCP connect (127.0.0.1:port).
// Returns >=0 connected non-blocking fd, -2 if cancelled, -1 on failure/timeout.
int host_tcp_connect_cancellable(int port, int cancel_fd, int timeout_ms) {
  if (port <= 0 || port > 65535) return -1;
  if (cancel_fd >= 0) {
    struct pollfd cp = { .fd = cancel_fd, .events = POLLIN, .revents = 0 };
    if (poll(&cp, 1, 0) > 0 && (cp.revents & (POLLIN | POLLHUP | POLLERR))) return -2;
  }
#if defined(SOCK_NONBLOCK) && defined(SOCK_CLOEXEC)
  int fd = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
  if (fd < 0) return -1;
#else
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  if (fcntl(fd, F_SETFD, FD_CLOEXEC) != 0 || host_fd_set_nonblocking(fd) != 0) {
    close(fd);
    return -1;
  }
#ifdef SO_NOSIGPIPE
  int yes = 1;
  (void)setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
#endif
#endif
  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_port = htons((uint16_t)port);
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  int rc = connect(fd, (struct sockaddr *)&addr, sizeof(addr));
  if (rc == 0) return fd;
  if (errno != EINPROGRESS) {
    close(fd);
    return -1;
  }
  int64_t deadline = host_mono_ms() + (timeout_ms > 0 ? (int64_t)timeout_ms : 0);
  for (;;) {
    int rem = timeout_ms > 0 ? (int)(deadline - host_mono_ms()) : 0;
    if (timeout_ms > 0 && rem <= 0) {
      close(fd);
      return -1;
    }
    struct pollfd pfs[2];
    pfs[0].fd = fd;
    pfs[0].events = POLLOUT;
    pfs[0].revents = 0;
    int nfds = 1;
    if (cancel_fd >= 0) {
      pfs[1].fd = cancel_fd;
      pfs[1].events = POLLIN;
      pfs[1].revents = 0;
      nfds = 2;
    }
    int pr = poll(pfs, (nfds_t)nfds, rem);
    if (pr < 0) {
      if (errno == EINTR) continue;
      close(fd);
      return -1;
    }
    if (pr == 0) {
      close(fd);
      return -1;
    }
    if (nfds == 2 && (pfs[1].revents & (POLLIN | POLLHUP | POLLERR))) {
      close(fd);
      return -2;
    }
    if (pfs[0].revents & (POLLOUT | POLLERR | POLLHUP)) {
      int err = 0;
      socklen_t len = sizeof(err);
      if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len) != 0 || err != 0) {
        close(fd);
        return -1;
      }
      return fd;
    }
  }
}

// Non-blocking, cancel-aware write. Returns 0 on success, -3 if cancelled, -2 on timeout, -1 on error.
int host_fd_write_cancellable(int fd, const void *buf, int len, int cancel_fd, int timeout_ms) {
#if !defined(MSG_NOSIGNAL) && defined(SO_NOSIGPIPE)
  int yes = 1;
  (void)setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
#endif
  const char *p = (const char *)buf;
  int left = len;
  while (left > 0) {
#ifdef MSG_NOSIGNAL
    ssize_t n = send(fd, p, (size_t)left, MSG_NOSIGNAL | MSG_DONTWAIT);
#else
    ssize_t n = send(fd, p, (size_t)left, MSG_DONTWAIT);
#endif
    if (n > 0) {
      p += n;
      left -= (int)n;
      continue;
    }
    if (n < 0 && errno == EINTR) continue;
    if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
      struct pollfd pfs[2];
      pfs[0].fd = fd;
      pfs[0].events = POLLOUT;
      int nfds = 1;
      if (cancel_fd >= 0) {
        pfs[1].fd = cancel_fd;
        pfs[1].events = POLLIN;
        nfds = 2;
      }
      int pr = poll(pfs, (nfds_t)nfds, timeout_ms);
      if (pr < 0) {
        if (errno == EINTR) continue;
        return -1;
      }
      if (pr == 0) return -2;
      if (nfds == 2 && (pfs[1].revents & (POLLIN | POLLHUP | POLLERR))) return -3;
      if (pfs[0].revents & (POLLERR | POLLHUP | POLLNVAL)) return -1;
      continue;
    }
    return -1;
  }
  return 0;
}

// Non-blocking, cancel-aware read. Returns >0 bytes, 0 EOF, -3 cancelled, -2 timeout, -1 error.
int host_fd_read_cancellable(int fd, void *buf, int cap, int cancel_fd, int timeout_ms) {
  for (;;) {
    struct pollfd pfs[2];
    pfs[0].fd = fd;
    pfs[0].events = POLLIN;
    int nfds = 1;
    if (cancel_fd >= 0) {
      pfs[1].fd = cancel_fd;
      pfs[1].events = POLLIN;
      nfds = 2;
    }
    int pr = poll(pfs, (nfds_t)nfds, timeout_ms);
    if (pr < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (pr == 0) return -2;
    if (nfds == 2 && (pfs[1].revents & (POLLIN | POLLHUP | POLLERR))) return -3;
    ssize_t n = recv(fd, buf, (size_t)cap, MSG_DONTWAIT);
    if (n < 0) {
      if (errno == EINTR) continue;
      if (errno == EAGAIN || errno == EWOULDBLOCK) continue;
      return -1;
    }
    return (int)n;
  }
}

int host_fd_pump(int upstream_fd, int client_fd, int cancel_fd) {
  unsigned char buf[65536];
  for (;;) {
    struct pollfd pfs[3];
    pfs[0].fd = upstream_fd;
    pfs[0].events = POLLIN;
    pfs[1].fd = client_fd;
    pfs[1].events = POLLIN | POLLERR | POLLHUP;
#ifdef POLLRDHUP
    pfs[1].events |= POLLRDHUP;
#endif
    int nfds = 2;
    if (cancel_fd >= 0) {
      pfs[2].fd = cancel_fd;
      pfs[2].events = POLLIN;
      nfds = 3;
    }
    int pr = poll(pfs, (nfds_t)nfds, 1000);
    if (pr < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (nfds == 3 && (pfs[2].revents & (POLLIN | POLLHUP | POLLERR))) return 0;
    if (pfs[1].revents & (POLLERR | POLLHUP
#ifdef POLLRDHUP
      | POLLRDHUP
#endif
    )) return 0;
    if (pfs[1].revents & POLLIN) {
      unsigned char peek;
      ssize_t pn = recv(client_fd, &peek, 1, MSG_PEEK | MSG_DONTWAIT);
      if (pn == 0 || (pn < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)) return 0;
    }
    if (pfs[0].revents & (POLLIN | POLLHUP | POLLERR)) {
      ssize_t n = recv(upstream_fd, buf, sizeof(buf), MSG_DONTWAIT);
      if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) continue;
      if (n <= 0) return n == 0 ? 0 : -1;
      if (host_fd_write_cancellable(client_fd, buf, (int)n, cancel_fd, 5000) < 0) return 0;
    }
  }
}

int host_utimes_ms(const char *path, int64_t ms) {
  struct timespec ts[2];
  ts[0].tv_sec = (time_t)(ms / 1000);
  ts[0].tv_nsec = (long)((ms % 1000) * 1000000);
  ts[1] = ts[0];
  if (utimensat(AT_FDCWD, path, ts, 0) != 0) return -errno;
  return 0;
}

int host_fd_shutdown_write(int fd) {
  return shutdown(fd, SHUT_WR) == 0 ? 0 : -errno;
}

int host_unix_connect_err(const char *path) {
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -errno;
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  size_t len = strlen(path);
  if (len >= sizeof(addr.sun_path)) { close(fd); return -EINVAL; }
  memcpy(addr.sun_path, path, len + 1);
  int rc = connect(fd, (struct sockaddr *)&addr, sizeof(addr));
  int err = rc == 0 ? 0 : -errno;
  close(fd);
  return err;
}

// Non-blocking, cancel-aware TCP connect to any host:port.
// Returns >=0 connected non-blocking fd, -2 if cancelled, -1 on failure/timeout.
int host_tcp_connect_host(const char *host, int port, int cancel_fd, int timeout_ms) {
  if (!host || !*host || port <= 0 || port > 65535) return -1;
  struct addrinfo hints, *res = NULL;
  memset(&hints, 0, sizeof(hints));
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;
  char port_s[16];
  snprintf(port_s, sizeof(port_s), "%d", port);
  if (getaddrinfo(host, port_s, &hints, &res) != 0 || !res) return -1;
  int fd = -1;
  for (struct addrinfo *p = res; p; p = p->ai_next) {
    fd = socket(p->ai_family, p->ai_socktype, p->ai_protocol);
    if (fd < 0) continue;
    fcntl(fd, F_SETFD, FD_CLOEXEC);
    host_fd_set_nonblocking(fd);
    int rc = connect(fd, p->ai_addr, p->ai_addrlen);
    if (rc == 0) { freeaddrinfo(res); return fd; }
    if (errno != EINPROGRESS) { close(fd); fd = -1; continue; }
    int64_t deadline = host_mono_ms() + (timeout_ms > 0 ? (int64_t)timeout_ms : 5000);
    int connected = 0;
    for (;;) {
      int rem = (int)(deadline - host_mono_ms());
      if (rem <= 0) break;
      struct pollfd pfs[2];
      pfs[0].fd = fd; pfs[0].events = POLLOUT; pfs[0].revents = 0;
      int nfds = 1;
      if (cancel_fd >= 0) { pfs[1].fd = cancel_fd; pfs[1].events = POLLIN; pfs[1].revents = 0; nfds = 2; }
      int pr = poll(pfs, (nfds_t)nfds, rem);
      if (pr < 0) { if (errno == EINTR) continue; break; }
      if (pr == 0) break;
      if (nfds == 2 && (pfs[1].revents & (POLLIN | POLLHUP | POLLERR))) {
        close(fd); freeaddrinfo(res); return -2;
      }
      if (pfs[0].revents & (POLLOUT | POLLERR | POLLHUP)) {
        int err = 0; socklen_t len = sizeof(err);
        if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len) == 0 && err == 0) connected = 1;
        break;
      }
    }
    if (connected) { freeaddrinfo(res); return fd; }
    close(fd); fd = -1;
  }
  freeaddrinfo(res);
  return -1;
}

int host_kill_pgid(int pgid, int sig) {
  if (pgid <= 1) return -1;
  return kill(-pgid, sig) == 0 ? 0 : -errno;
}
