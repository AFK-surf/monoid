// libcurl handles CONNECT authentication, certificate verification and chunked
// response framing. A CLI request never follows a redirect with its bearer.
#include <curl/curl.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

struct response { char *data; size_t used, capacity; };

static size_t append(char *p, size_t size, size_t count, void *opaque) {
  struct response *r = opaque;
  size_t n = size * count;
  if (n > 8 * 1024 * 1024 - r->used) return 0;
  if (r->used + n > r->capacity) {
    size_t cap = (r->used + n) * 2;
    char *grown = realloc(r->data, cap);
    if (!grown) return 0;
    r->data = grown;
    r->capacity = cap;
  }
  if (!n) return 0;
  memcpy(r->data + r->used, p, n);
  r->used += n;
  return n;
}

void *host_cli_http(const char *url, const char *bearer, const char *body, int32_t *len, int32_t *code) {
  struct response r = {0};
  CURL *c = curl_easy_init();
  if (!c) return NULL;
  struct curl_slist *h = NULL;
  if (*bearer && !(h = curl_slist_append(NULL, bearer))) goto done;
  struct curl_slist *headers = curl_slist_append(h, "Content-Type: application/json");
  if (!headers) goto done;
  h = headers;
  curl_easy_setopt(c, CURLOPT_PROTOCOLS_STR, "https,http");
  curl_easy_setopt(c, CURLOPT_URL, url);
  curl_easy_setopt(c, CURLOPT_HTTPHEADER, h);
  curl_easy_setopt(c, CURLOPT_TIMEOUT_MS, 30000L);
  curl_easy_setopt(c, CURLOPT_NOSIGNAL, 1L);
  curl_easy_setopt(c, CURLOPT_WRITEFUNCTION, append);
  curl_easy_setopt(c, CURLOPT_WRITEDATA, &r);
  const char *ca = getenv("SSL_CERT_FILE");
  if (!ca || !*ca) ca = getenv("NODE_EXTRA_CA_CERTS");
  if (ca && *ca) curl_easy_setopt(c, CURLOPT_CAINFO, ca);
  if (*body) curl_easy_setopt(c, CURLOPT_POSTFIELDS, body);
  CURLcode rc = curl_easy_perform(c);
  long status = 0;
  curl_easy_getinfo(c, CURLINFO_RESPONSE_CODE, &status);
  if (code) *code = (int32_t)status;
  if (rc != CURLE_OK || (!code && (status < 200 || status >= 300))) {
    free(r.data); r.data = NULL;
  } else {
    if (!r.used && !r.data) r.data = malloc(1);
    *len = (int32_t)r.used;
  }
done:
  curl_slist_free_all(h);
  curl_easy_cleanup(c);
  return r.data;
}

void *host_admin_http(const char *url, const char *bearer, const char *body, int32_t *len) {
  return host_cli_http(url, bearer, body, len, NULL);
}

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>
#ifdef __linux__
#include <sys/sysinfo.h>
#endif

int32_t host_cpu_count(void) {
  long n = sysconf(_SC_NPROCESSORS_ONLN);
  return (n > 0) ? (int32_t)n : 1;
}

int64_t host_mem_total(void) {
#ifdef __linux__
  struct sysinfo si;
  if (sysinfo(&si) == 0) return (int64_t)si.totalram * (int64_t)(si.mem_unit ? si.mem_unit : 1);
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
#endif
  return 0;
}

int64_t host_uptime_sec(void) {
#ifdef __linux__
  struct sysinfo si;
  if (sysinfo(&si) == 0) return (int64_t)si.uptime;
#endif
  return 0;
}

int host_fd_set_blocking(int fd) {
  int flags = fcntl(fd, F_GETFL, 0);
  if (flags < 0) return -1;
  return fcntl(fd, F_SETFL, flags & ~O_NONBLOCK);
}

int host_fd_write_all(int fd, const void *buf, int len) {
  const char *p = (const char *)buf;
  int left = len;
  while (left > 0) {
    ssize_t n = send(fd, p, (size_t)left, MSG_NOSIGNAL);
    if (n < 0) {
      if (errno == EINTR) continue;
      if (errno == EAGAIN || errno == EWOULDBLOCK) {
        struct pollfd pf = { .fd = fd, .events = POLLOUT };
        if (poll(&pf, 1, 5000) <= 0) return -1;
        continue;
      }
      return -1;
    }
    if (n == 0) return -1;
    p += n;
    left -= (int)n;
  }
  return 0;
}

int host_fd_read_exact(int fd, void *buf, int cap, int timeout_ms) {
  struct pollfd pf = { .fd = fd, .events = POLLIN };
  int pr = poll(&pf, 1, timeout_ms);
  if (pr <= 0) return pr == 0 ? -2 : -1;
  ssize_t n = recv(fd, buf, (size_t)cap, 0);
  if (n < 0) return (errno == EINTR) ? -2 : -1;
  return (int)n;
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
      ssize_t n = recv(upstream_fd, buf, sizeof(buf), 0);
      if (n <= 0) return n == 0 ? 0 : -1;
      if (host_fd_write_all(client_fd, buf, (int)n) < 0) return 0;
    }
  }
}
