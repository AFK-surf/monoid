// Generic Linux Unix-socket spawn RPC client (`SCM_RIGHTS` stdio handoff + control fd lifecycle).
// Connects to a caller-supplied AF_UNIX socket, sends one length-prefixed JSON spawn request with
// fds [0, 1, 2], waits for the spawn reply, holds the control fd open (shutting down the write half
// on SIGTERM/SIGINT/SIGHUP so the daemon tears down the child), and exits with the child's status.

#ifdef __linux__
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#endif

#include <stdint.h>
#include <stdio.h>
#include <string.h>

#ifdef __linux__
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

#define LS_MAX_REQ_BYTES (64 * 1024)
#define LS_MAX_RESP_BYTES (16 * 1024)
#define LS_MAX_ARGS 256
#define LS_MAX_ENV 256

static volatile sig_atomic_t g_ls_sig = 0;

static void ls_on_signal(int sig) {
  g_ls_sig = sig;
}

static int ls_is_stripped_env(const char *entry, size_t key_len) {
  static const char *const k_strip[] = {
    "HTTPS_PROXY", "https_proxy",
    "HTTP_PROXY",  "http_proxy",
    "ALL_PROXY",   "all_proxy",
    "NO_PROXY",    "no_proxy",
    "STILLFAIL_POOL_CGROUP_PATH",
    "STILLFAIL_LAUNCH_SOCKET",
    "STILLFAIL_LAUNCH_KEY",
  };
  for (size_t i = 0; i < sizeof(k_strip) / sizeof(k_strip[0]); i++) {
    if (strlen(k_strip[i]) == key_len && memcmp(entry, k_strip[i], key_len) == 0) {
      return 1;
    }
  }
  return 0;
}

typedef struct {
  char *p;
  size_t len;
  size_t cap;
  int err;
} ls_buf;

static void ls_buf_reserve(ls_buf *b, size_t extra) {
  if (b->err) return;
  if (extra > LS_MAX_REQ_BYTES || b->len + extra > LS_MAX_REQ_BYTES) {
    b->err = 2; // too large
    return;
  }
  size_t need = b->len + extra;
  if (need <= b->cap) return;
  size_t cap = b->cap ? b->cap * 2 : 1024;
  while (cap < need) cap *= 2;
  if (cap > LS_MAX_REQ_BYTES + 1) cap = LS_MAX_REQ_BYTES + 1;
  char *np = (char *)realloc(b->p, cap);
  if (!np) {
    b->err = 1;
    return;
  }
  b->p = np;
  b->cap = cap;
}

static void ls_buf_put(ls_buf *b, const char *s, size_t n) {
  ls_buf_reserve(b, n);
  if (b->err || n == 0) return;
  memcpy(b->p + b->len, s, n);
  b->len += n;
}

static void ls_buf_puts(ls_buf *b, const char *s) {
  ls_buf_put(b, s, strlen(s));
}

static void ls_buf_json_str(ls_buf *b, const char *s, size_t n) {
  static const char hex[] = "0123456789abcdef";
  ls_buf_put(b, "\"", 1);
  for (size_t i = 0; i < n; i++) {
    unsigned char c = (unsigned char)s[i];
    if (c == '"') ls_buf_put(b, "\\\"", 2);
    else if (c == '\\') ls_buf_put(b, "\\\\", 2);
    else if (c == '\b') ls_buf_put(b, "\\b", 2);
    else if (c == '\f') ls_buf_put(b, "\\f", 2);
    else if (c == '\n') ls_buf_put(b, "\\n", 2);
    else if (c == '\r') ls_buf_put(b, "\\r", 2);
    else if (c == '\t') ls_buf_put(b, "\\t", 2);
    else if (c < 0x20) {
      char u[6] = { '\\', 'u', '0', '0', hex[(c >> 4) & 0xf], hex[c & 0xf] };
      ls_buf_put(b, u, 6);
    } else {
      ls_buf_put(b, (const char *)&c, 1);
    }
  }
  ls_buf_put(b, "\"", 1);
}

static int ls_resolve_exe(const char *exe, char *out, size_t out_cap) {
  if (!exe || !*exe) return -1;
  if (strchr(exe, '/') != NULL) {
    if (access(exe, X_OK) != 0) return -1;
    char resolved[PATH_MAX];
    if (realpath(exe, resolved) != NULL) {
      if (strlen(resolved) + 1 > out_cap) return -1;
      strcpy(out, resolved);
      return 0;
    }
    if (exe[0] == '/' && strlen(exe) + 1 <= out_cap) {
      strcpy(out, exe);
      return 0;
    }
    return -1;
  }
  const char *path = getenv("PATH");
  if (!path || !*path) return -1;
  const char *p = path;
  while (*p) {
    const char *colon = strchr(p, ':');
    size_t dlen = colon ? (size_t)(colon - p) : strlen(p);
    char cand[PATH_MAX];
    if (dlen == 0) {
      if (snprintf(cand, sizeof(cand), "./%s", exe) < (int)sizeof(cand)) {
        struct stat st;
        if (stat(cand, &st) == 0 && S_ISREG(st.st_mode) && access(cand, X_OK) == 0) {
          char resolved[PATH_MAX];
          if (realpath(cand, resolved) != NULL && strlen(resolved) + 1 <= out_cap) {
            strcpy(out, resolved);
            return 0;
          }
        }
      }
    } else if (dlen + 1 + strlen(exe) + 1 < sizeof(cand)) {
      memcpy(cand, p, dlen);
      cand[dlen] = '/';
      strcpy(cand + dlen + 1, exe);
      struct stat st;
      if (stat(cand, &st) == 0 && S_ISREG(st.st_mode) && access(cand, X_OK) == 0) {
        char resolved[PATH_MAX];
        if (realpath(cand, resolved) != NULL && strlen(resolved) + 1 <= out_cap) {
          strcpy(out, resolved);
          return 0;
        }
      }
    }
    if (!colon) break;
    p = colon + 1;
  }
  return -1;
}

static int ls_write_all(int fd, const uint8_t *buf, size_t n) {
  size_t off = 0;
  while (off < n) {
    ssize_t rc = send(fd, buf + off, n - off, MSG_NOSIGNAL);
    if (rc < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (rc == 0) return -1;
    off += (size_t)rc;
  }
  return 0;
}

static int ls_read_exact(int fd, uint8_t *buf, size_t n, int allow_eof) {
  size_t off = 0;
  while (off < n) {
    ssize_t rc = recv(fd, buf + off, n - off, 0);
    if (rc < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (rc == 0) {
      return (allow_eof && off == 0) ? 0 : -1;
    }
    off += (size_t)rc;
  }
  return 1;
}

// Minimal strict JSON scanner for top-level object fields (`ok`, `error`, `exit_code`, `signal`).
static void ls_skip_ws(const char **pp, const char *end) {
  while (*pp < end && (**pp == ' ' || **pp == '\t' || **pp == '\r' || **pp == '\n')) (*pp)++;
}

static int ls_skip_string(const char **pp, const char *end) {
  if (*pp >= end || **pp != '"') return -1;
  (*pp)++;
  while (*pp < end) {
    char c = *(*pp)++;
    if (c == '\\') {
      if (*pp >= end) return -1;
      (*pp)++;
    } else if (c == '"') {
      return 0;
    }
  }
  return -1;
}

static int ls_skip_value(const char **pp, const char *end, int depth) {
  if (depth > 16) return -1;
  ls_skip_ws(pp, end);
  if (*pp >= end) return -1;
  char c = **pp;
  if (c == '"') return ls_skip_string(pp, end);
  if (c == '{') {
    (*pp)++;
    ls_skip_ws(pp, end);
    if (*pp < end && **pp == '}') { (*pp)++; return 0; }
    for (;;) {
      ls_skip_ws(pp, end);
      if (ls_skip_string(pp, end) != 0) return -1;
      ls_skip_ws(pp, end);
      if (*pp >= end || **pp != ':') return -1;
      (*pp)++;
      if (ls_skip_value(pp, end, depth + 1) != 0) return -1;
      ls_skip_ws(pp, end);
      if (*pp >= end) return -1;
      if (**pp == '}') { (*pp)++; return 0; }
      if (**pp != ',') return -1;
      (*pp)++;
    }
  }
  if (c == '[') {
    (*pp)++;
    ls_skip_ws(pp, end);
    if (*pp < end && **pp == ']') { (*pp)++; return 0; }
    for (;;) {
      if (ls_skip_value(pp, end, depth + 1) != 0) return -1;
      ls_skip_ws(pp, end);
      if (*pp >= end) return -1;
      if (**pp == ']') { (*pp)++; return 0; }
      if (**pp != ',') return -1;
      (*pp)++;
    }
  }
  while (*pp < end && **pp != ',' && **pp != '}' && **pp != ']' &&
         **pp != ' ' && **pp != '\t' && **pp != '\r' && **pp != '\n') {
    (*pp)++;
  }
  return 0;
}

static int ls_parse_resp_fields(const char *json, size_t len, int *has_ok, int *ok_val,
                                int *has_exit, int *exit_val, int *has_sig, int *sig_val,
                                char *err_out, size_t err_cap) {
  const char *p = json;
  const char *end = json + len;
  *has_ok = 0; *ok_val = 0;
  *has_exit = 0; *exit_val = 0;
  *has_sig = 0; *sig_val = 0;
  if (err_cap > 0) err_out[0] = '\0';
  ls_skip_ws(&p, end);
  if (p >= end || *p != '{') return -1;
  p++;
  ls_skip_ws(&p, end);
  if (p < end && *p == '}') return 0;
  for (;;) {
    ls_skip_ws(&p, end);
    if (p >= end || *p != '"') return -1;
    const char *ks = p + 1;
    if (ls_skip_string(&p, end) != 0) return -1;
    size_t klen = (size_t)((p - 1) - ks);
    ls_skip_ws(&p, end);
    if (p >= end || *p != ':') return -1;
    p++;
    ls_skip_ws(&p, end);
    const char *vs = p;
    if (ls_skip_value(&p, end, 1) != 0) return -1;
    size_t vlen = (size_t)(p - vs);
    if (klen == 2 && memcmp(ks, "ok", 2) == 0) {
      if (vlen == 4 && memcmp(vs, "true", 4) == 0) { *has_ok = 1; *ok_val = 1; }
      else if (vlen == 5 && memcmp(vs, "false", 5) == 0) { *has_ok = 1; *ok_val = 0; }
    } else if (klen == 5 && memcmp(ks, "error", 5) == 0 && vlen >= 2 && vs[0] == '"' && err_cap > 1) {
      size_t copy = vlen - 2;
      if (copy >= err_cap) copy = err_cap - 1;
      memcpy(err_out, vs + 1, copy);
      err_out[copy] = '\0';
    } else if (klen == 9 && memcmp(ks, "exit_code", 9) == 0 && vlen > 0 && vs[0] != 'n') {
      char num[32];
      if (vlen < sizeof(num)) {
        memcpy(num, vs, vlen);
        num[vlen] = '\0';
        char *ep = NULL;
        long v = strtol(num, &ep, 10);
        if (ep == num + vlen) { *has_exit = 1; *exit_val = (int)v; }
      }
    } else if (klen == 6 && memcmp(ks, "signal", 6) == 0 && vlen > 0 && vs[0] != 'n') {
      char num[32];
      if (vlen < sizeof(num)) {
        memcpy(num, vs, vlen);
        num[vlen] = '\0';
        char *ep = NULL;
        long v = strtol(num, &ep, 10);
        if (ep == num + vlen) { *has_sig = 1; *sig_val = (int)v; }
      }
    }
    ls_skip_ws(&p, end);
    if (p >= end) return -1;
    if (*p == '}') return 0;
    if (*p != ',') return -1;
    p++;
  }
}

static int ls_send_req_with_stdio(int sock_fd, const uint8_t *body, size_t body_len) {
  uint8_t header_and_first[4 + 4096];
  header_and_first[0] = (uint8_t)((body_len >> 24) & 0xff);
  header_and_first[1] = (uint8_t)((body_len >> 16) & 0xff);
  header_and_first[2] = (uint8_t)((body_len >> 8) & 0xff);
  header_and_first[3] = (uint8_t)(body_len & 0xff);
  size_t first = body_len < 4096 ? body_len : 4096;
  memcpy(header_and_first + 4, body, first);

  int stdio_fds[3] = { STDIN_FILENO, STDOUT_FILENO, STDERR_FILENO };
  union {
    char buf[CMSG_SPACE(sizeof(stdio_fds))];
    struct cmsghdr align;
  } cmsg_u;
  memset(&cmsg_u, 0, sizeof(cmsg_u));

  struct iovec iov;
  iov.iov_base = header_and_first;
  iov.iov_len = 4 + first;

  struct msghdr hdr;
  memset(&hdr, 0, sizeof(hdr));
  hdr.msg_iov = &iov;
  hdr.msg_iovlen = 1;
  hdr.msg_control = cmsg_u.buf;
  hdr.msg_controllen = sizeof(cmsg_u.buf);

  struct cmsghdr *cmsg = CMSG_FIRSTHDR(&hdr);
  cmsg->cmsg_level = SOL_SOCKET;
  cmsg->cmsg_type = SCM_RIGHTS;
  cmsg->cmsg_len = CMSG_LEN(sizeof(stdio_fds));
  memcpy(CMSG_DATA(cmsg), stdio_fds, sizeof(stdio_fds));

  for (;;) {
    ssize_t rc = sendmsg(sock_fd, &hdr, MSG_NOSIGNAL);
    if (rc < 0 && errno == EINTR) continue;
    if (rc < 0) return -1;
    size_t sent = (size_t)rc;
    if (sent < 4 + first) {
      if (ls_write_all(sock_fd, header_and_first + sent, (4 + first) - sent) != 0) return -1;
    }
    break;
  }
  if (first < body_len) {
    return ls_write_all(sock_fd, body + first, body_len - first);
  }
  return 0;
}

static int ls_read_frame(int sock_fd, char **out, size_t *out_len, int allow_eof) {
  uint8_t lbuf[4];
  int st = ls_read_exact(sock_fd, lbuf, 4, allow_eof);
  if (st <= 0) return st;
  size_t n = ((size_t)lbuf[0] << 24) | ((size_t)lbuf[1] << 16) | ((size_t)lbuf[2] << 8) | (size_t)lbuf[3];
  if (n == 0 || n > LS_MAX_RESP_BYTES) return -1;
  char *buf = (char *)malloc(n + 1);
  if (!buf) return -1;
  if (ls_read_exact(sock_fd, (uint8_t *)buf, n, 0) != 1) {
    free(buf);
    return -1;
  }
  buf[n] = '\0';
  *out = buf;
  *out_len = n;
  return 1;
}

int host_launch_socket_is_socket(const char *path) {
  if (!path || path[0] != '/' || strlen(path) > 107) return 0;
  struct stat st;
  if (stat(path, &st) != 0) return 0;
  return S_ISSOCK(st.st_mode) ? 1 : 0;
}

int host_launch_socket_run(const char *sock_path, const char *profile_id, const char *exe,
                           const uint8_t *args_blob, int32_t args_blob_len,
                           const int32_t *arg_lens, int32_t arg_count) {
  if (!sock_path || sock_path[0] != '/' || strlen(sock_path) < 2 || strlen(sock_path) > 107) {
    fprintf(stderr, "launch-socket: invalid socket path\n");
    return 126;
  }
  if (!profile_id || !*profile_id || strlen(profile_id) > 128) {
    fprintf(stderr, "launch-socket: invalid key\n");
    return 126;
  }
  if (arg_count < 0 || arg_count + 1 > LS_MAX_ARGS || args_blob_len < 0) {
    fprintf(stderr, "launch-socket: invalid argument count\n");
    return 126;
  }

  char exe_path[PATH_MAX];
  if (ls_resolve_exe(exe, exe_path, sizeof(exe_path)) != 0) {
    fprintf(stderr, "launch-socket: executable not found or not executable: %s\n", exe ? exe : "");
    return 126;
  }
  char cwd[PATH_MAX];
  if (!getcwd(cwd, sizeof(cwd))) {
    fprintf(stderr, "launch-socket: getcwd failed: %s\n", strerror(errno));
    return 126;
  }

  ls_buf b;
  memset(&b, 0, sizeof(b));
  ls_buf_puts(&b, "{\"profile_id\":");
  ls_buf_json_str(&b, profile_id, strlen(profile_id));
  ls_buf_puts(&b, ",\"exe_path\":");
  ls_buf_json_str(&b, exe_path, strlen(exe_path));
  ls_buf_puts(&b, ",\"argv\":[");
  ls_buf_json_str(&b, exe, strlen(exe));
  size_t off = 0;
  for (int32_t i = 0; i < arg_count; i++) {
    int32_t alen = arg_lens[i];
    if (alen < 0 || off + (size_t)alen > (size_t)args_blob_len) {
      free(b.p);
      fprintf(stderr, "launch-socket: malformed argument slice\n");
      return 126;
    }
    ls_buf_put(&b, ",", 1);
    ls_buf_json_str(&b, (const char *)(args_blob + off), (size_t)alen);
    off += (size_t)alen;
  }
  ls_buf_puts(&b, "],\"cwd\":");
  ls_buf_json_str(&b, cwd, strlen(cwd));
  ls_buf_puts(&b, ",\"env\":[");
  int env_count = 0;
  if (environ) {
    for (char **ep = environ; *ep != NULL; ep++) {
      const char *eq = strchr(*ep, '=');
      if (!eq || eq == *ep) continue;
      size_t klen = (size_t)(eq - *ep);
      if (ls_is_stripped_env(*ep, klen)) continue;
      if (env_count >= LS_MAX_ENV) {
        free(b.p);
        fprintf(stderr, "launch-socket: environment exceeds %d entries\n", LS_MAX_ENV);
        return 126;
      }
      if (env_count > 0) ls_buf_put(&b, ",", 1);
      ls_buf_put(&b, "[", 1);
      ls_buf_json_str(&b, *ep, klen);
      ls_buf_put(&b, ",", 1);
      ls_buf_json_str(&b, eq + 1, strlen(eq + 1));
      ls_buf_put(&b, "]", 1);
      env_count++;
    }
  }
  ls_buf_puts(&b, "]}");
  if (b.err != 0) {
    free(b.p);
    fprintf(stderr, "launch-socket: request encoding failed or exceeded 64 KiB\n");
    return 126;
  }

  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  size_t sp_len = strlen(sock_path);
  if (sp_len >= sizeof(addr.sun_path)) {
    free(b.p);
    fprintf(stderr, "launch-socket: socket path too long\n");
    return 126;
  }
  memcpy(addr.sun_path, sock_path, sp_len + 1);

  struct sigaction sa_conn, old_term, old_int, old_hup;
  memset(&sa_conn, 0, sizeof(sa_conn));
  sa_conn.sa_handler = ls_on_signal;
  sigemptyset(&sa_conn.sa_mask);
  sa_conn.sa_flags = 0;
  sigaction(SIGTERM, &sa_conn, &old_term);
  sigaction(SIGINT, &sa_conn, &old_int);
  sigaction(SIGHUP, &sa_conn, &old_hup);

  int fd = -1;
  int connect_err = 0;
  for (int attempt = 0; attempt <= 3; attempt++) {
    if (g_ls_sig != 0) {
      sigaction(SIGTERM, &old_term, NULL);
      sigaction(SIGINT, &old_int, NULL);
      sigaction(SIGHUP, &old_hup, NULL);
      free(b.p);
      return 128 + (int)g_ls_sig;
    }
    fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) {
      connect_err = errno;
      sigaction(SIGTERM, &old_term, NULL);
      sigaction(SIGINT, &old_int, NULL);
      sigaction(SIGHUP, &old_hup, NULL);
      free(b.p);
      fprintf(stderr, "launch-socket: socket() failed: %s\n", strerror(connect_err));
      return 126;
    }
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) == 0) {
      connect_err = 0;
      break;
    }
    connect_err = errno;
    close(fd);
    fd = -1;
    if (g_ls_sig != 0) {
      sigaction(SIGTERM, &old_term, NULL);
      sigaction(SIGINT, &old_int, NULL);
      sigaction(SIGHUP, &old_hup, NULL);
      free(b.p);
      return 128 + (int)g_ls_sig;
    }
    if ((connect_err != ENOENT && connect_err != ECONNREFUSED) || attempt == 3) {
      break;
    }
    struct timespec ts = { .tv_sec = 0, .tv_nsec = 100L * 1000L * 1000L };
    while (nanosleep(&ts, &ts) != 0) {
      if (g_ls_sig != 0) {
        sigaction(SIGTERM, &old_term, NULL);
        sigaction(SIGINT, &old_int, NULL);
        sigaction(SIGHUP, &old_hup, NULL);
        free(b.p);
        return 128 + (int)g_ls_sig;
      }
      if (errno != EINTR) break;
    }
  }
  sigaction(SIGTERM, &old_term, NULL);
  sigaction(SIGINT, &old_int, NULL);
  sigaction(SIGHUP, &old_hup, NULL);
  if (fd < 0) {
    free(b.p);
    fprintf(stderr, "launch-socket: connect %s failed: %s\n", sock_path, strerror(connect_err));
    return 126;
  }

  if (ls_send_req_with_stdio(fd, (const uint8_t *)b.p, b.len) != 0) {
    int e = errno;
    close(fd);
    free(b.p);
    fprintf(stderr, "launch-socket: send request failed: %s\n", strerror(e));
    return 126;
  }
  free(b.p);

  char *resp = NULL;
  size_t resp_len = 0;
  if (ls_read_frame(fd, &resp, &resp_len, 0) != 1) {
    close(fd);
    fprintf(stderr, "launch-socket: failed reading spawn response\n");
    return 126;
  }
  int has_ok = 0, ok_val = 0, has_exit = 0, exit_val = 0, has_sig = 0, sig_val = 0;
  char err_msg[512];
  int prc = ls_parse_resp_fields(resp, resp_len, &has_ok, &ok_val, &has_exit, &exit_val,
                                 &has_sig, &sig_val, err_msg, sizeof(err_msg));
  free(resp);
  if (prc != 0 || !has_ok || !ok_val) {
    close(fd);
    fprintf(stderr, "launch-socket: spawn refused: %s\n", err_msg[0] ? err_msg : "invalid response");
    return 126;
  }

  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = ls_on_signal;
  sigemptyset(&sa.sa_mask);
  sa.sa_flags = 0;
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGINT, &sa, NULL);
  sigaction(SIGHUP, &sa, NULL);

  int sent_shutdown = 0;
  for (;;) {
    if (g_ls_sig != 0 && !sent_shutdown) {
      shutdown(fd, SHUT_WR);
      sent_shutdown = 1;
    }
    struct pollfd pfd;
    pfd.fd = fd;
    pfd.events = POLLIN | POLLHUP | POLLERR;
    pfd.revents = 0;
    int pr = poll(&pfd, 1, 250);
    if (pr < 0) {
      if (errno == EINTR) continue;
      close(fd);
      if (g_ls_sig != 0) return 128 + (int)g_ls_sig;
      fprintf(stderr, "launch-socket: control socket disconnected\n");
      return 127;
    }
    if (pr == 0) continue;
    if (pfd.revents & (POLLIN | POLLHUP | POLLERR)) {
      char *ev = NULL;
      size_t ev_len = 0;
      int rst = ls_read_frame(fd, &ev, &ev_len, 1);
      close(fd);
      if (rst == 1) {
        int e_ok = 0, e_ov = 0, e_he = 0, e_ev = 0, e_hs = 0, e_sv = 0;
        char e_msg[128];
        if (ls_parse_resp_fields(ev, ev_len, &e_ok, &e_ov, &e_he, &e_ev, &e_hs, &e_sv, e_msg, sizeof(e_msg)) == 0) {
          free(ev);
          if (e_hs && e_sv > 0) return 128 + (e_sv & 0x7f);
          if (e_he) return e_ev & 0xff;
        } else {
          free(ev);
        }
      }
      if (g_ls_sig != 0) return 128 + (int)g_ls_sig;
      fprintf(stderr, "launch-socket: control socket disconnected\n");
      return 127;
    }
  }
}
#else
int host_launch_socket_is_socket(const char *path) {
  (void)path;
  return 0;
}

int host_launch_socket_run(const char *sock_path, const char *profile_id, const char *exe,
                           const uint8_t *args_blob, int32_t args_blob_len,
                           const int32_t *arg_lens, int32_t arg_count) {
  (void)sock_path; (void)profile_id; (void)exe;
  (void)args_blob; (void)args_blob_len; (void)arg_lens; (void)arg_count;
  fprintf(stderr, "launch-socket is only supported on Linux\n");
  return 126;
}
#endif
