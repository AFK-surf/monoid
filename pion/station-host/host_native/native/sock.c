// Sockets the shell holds (`tcp.*`, `tls.*`, net.h), named by their shell handle, for a thread that waits on each step
// (host_native's ShellSocket, src/net.pion). `wake` (-1: none) and `ms` (0: none) bound every step; a read or an
// accept given up closes its socket, the one way the shell lets go of such a call.
#ifdef __APPLE__
#ifndef _DARWIN_C_SOURCE
#define _DARWIN_C_SOURCE
#endif
#elif !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#include "net.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifndef _WIN32
#include <fcntl.h>
#include <unistd.h>
#endif

static void tell_id(const char *op, int64_t id) {
  char j[40];
  snprintf(j, sizeof j, "{\"id\":%lld}", (long long)id);
  hn_tell(op, j);
}

static int64_t id_answer(hn_call *c) {
  if (!c) return -1;
  int64_t id = -1;
  if (!hn_error(c)) {
    size_t n;
    const char *a = hn_json(c, &n);
    id = hn_int(a, n, "id", -1);
  }
  hn_release(c);
  return id;
}

static int64_t run_id(hn_buf *j, const void *bytes, size_t n, int has, const char *op, int wake, int ms) {
  if (j->oom) { hn_buf_free(j); return -1; }
  int status;
  hn_call *c = hn_run(op, j->p, j->len, bytes, n, has, wake, ms, &status);
  hn_buf_free(j);
  return id_answer(c);
}

// A listener the shell binds on 127.0.0.1 at a free port (`*port`); its handle or -1. Where the shell cannot take a
// descriptor (Windows: `tcp.listen` takes an `fd` on Unix alone) this is how a listener of its own is had.
int64_t host_sock_listen_local(int *port) {
  *port = -1;
  int status;
  hn_call *c = hn_run("tcp.listen", "{\"port\":0}", 10, NULL, 0, 0, -1, 10000, &status);
  if (!c) return -1;
  int64_t id = -1;
  if (!hn_error(c)) {
    size_t n;
    const char *a = hn_json(c, &n);
    id = hn_int(a, n, "id", -1);
    int64_t p = hn_int(a, n, "port", -1);
    if (id >= 0 && (p <= 0 || p > 65535)) {
      tell_id("listen.close", id);
      id = -1;
    } else {
      *port = (int)p;
    }
  }
  hn_release(c);
  return id;
}

#ifdef _WIN32
// The shell takes no descriptor on Windows (a SOCKET is not a Unix fd it can adopt): host_sock_listen_local instead.
int64_t host_sock_listen_fd(int fd) {
  (void)fd;
  return -1;
}
#else
// A listening socket handed to the shell (a duplicate of `fd`, which stays the caller's); its handle or -1. Once the
// call is made the duplicate is the shell's, closed by it whatever comes of the call, never here.
int64_t host_sock_listen_fd(int fd) {
  int mine = fcntl(fd, F_DUPFD_CLOEXEC, 3);
  if (mine < 0) return -1;
  char j[40];
  int n = snprintf(j, sizeof j, "{\"fd\":%d}", mine);
  hn_call *c = hn_start("tcp.listen", j, (size_t)n, NULL, 0, 0);
  if (!c) { close(mine); return -1; }
  if (hn_wait(&c, 1, -1, hn_now_ms() + 10000) != 0) { hn_abandon(c); return -1; }
  return id_answer(c);
}
#endif
int64_t host_sock_accept(int64_t listener, int wake, int ms) {
  char j[40];
  int n = snprintf(j, sizeof j, "{\"id\":%lld}", (long long)listener);
  hn_call *c = hn_start("tcp.accept", j, (size_t)n, NULL, 0, 0);
  if (!c) return -1;
  int rc = hn_wait(&c, 1, wake, ms > 0 ? hn_now_ms() + ms : 0);
  if (rc != 0) {
    // (an accept is ended only by its listener's close)
    tell_id("listen.close", listener);
    hn_abandon(c);
    return -1;
  }
  return id_answer(c);
}

void host_sock_listen_close(int64_t listener) { tell_id("listen.close", listener); }

// A TCP connection to `host`:`port` (no proxy), its handle or -1.
int64_t host_sock_dial(const char *host, int port, int wake, int ms) {
  hn_buf j = { 0 };
  hn_puts(&j, "{\"host\":");
  hn_put_str(&j, host, strlen(host));
  hn_puts(&j, ",\"port\":");
  hn_put_int(&j, port);
  if (ms > 0) { hn_puts(&j, ",\"timeoutMs\":"); hn_put_int(&j, ms); }
  hn_puts(&j, "}");
  return run_id(&j, NULL, 0, 0, "tcp.dial", wake, ms);
}

// A TLS connection to `host`:`port` checked for `name` against Mozilla's roots and `ca_pem` ("": none).
int64_t host_sock_tls_dial(const char *host, int port, const char *name, const char *ca_pem, int wake, int ms) {
  hn_buf j = { 0 };
  hn_puts(&j, "{\"host\":");
  hn_put_str(&j, host, strlen(host));
  hn_puts(&j, ",\"port\":");
  hn_put_int(&j, port);
  hn_puts(&j, ",\"sni\":");
  hn_put_str(&j, name, strlen(name));
  if (ca_pem && *ca_pem) { hn_puts(&j, ",\"caPem\":"); hn_put_str(&j, ca_pem, strlen(ca_pem)); }
  if (ms > 0) { hn_puts(&j, ",\"timeoutMs\":"); hn_put_int(&j, ms); }
  hn_puts(&j, "}");
  return run_id(&j, NULL, 0, 0, "tls.connect", wake, ms);
}

// The server side of TLS on accepted connection `conn` (taken: its handle is gone either way), `pre` the bytes of the
// ClientHello already read; HTTP/1.1 offered by ALPN. The new handle or -1.
int64_t host_sock_tls_accept(int64_t conn, const char *cert, const char *key, const void *pre, int pre_len, int wake,
                             int ms) {
  hn_buf j = { 0 };
  hn_puts(&j, "{\"id\":");
  hn_put_int(&j, conn);
  hn_puts(&j, ",\"certPem\":");
  hn_put_str(&j, cert, strlen(cert));
  hn_puts(&j, ",\"keyPem\":");
  hn_put_str(&j, key, strlen(key));
  hn_puts(&j, ",\"alpn\":[\"http/1.1\"]");
  if (ms > 0) { hn_puts(&j, ",\"timeoutMs\":"); hn_put_int(&j, ms); }
  hn_puts(&j, "}");
  int64_t id = run_id(&j, pre, pre_len > 0 ? (size_t)pre_len : 0, pre_len > 0, "tls.upgrade_server", wake, ms);
  if (id < 0) tell_id("tcp.close", conn);
  return id;
}

// What came next (malloc'd, `*len` bytes; 0 at the end), or NULL with *len -1 when it failed, was given up or timed out.
void *host_sock_read(int64_t h, int wake, int ms, int *len) {
  *len = -1;
  char j[40];
  int n = snprintf(j, sizeof j, "{\"id\":%lld}", (long long)h);
  hn_call *c = hn_start("tcp.read", j, (size_t)n, NULL, 0, 0);
  if (!c) return NULL;
  int rc = hn_wait(&c, 1, wake, ms > 0 ? hn_now_ms() + ms : 0);
  if (rc != 0) {
    tell_id("tcp.close", h);
    hn_abandon(c);
    return NULL;
  }
  void *out = NULL;
  if (!hn_error(c)) {
    size_t bl;
    const uint8_t *b = hn_bytes(c, &bl);
    out = malloc(b ? bl + 1 : 1);
    if (out) {
      if (b && bl) memcpy(out, b, bl);
      *len = b ? (int)bl : 0;
    }
  }
  hn_release(c);
  return out;
}

// 1 when all of `data` was written.
int host_sock_write(int64_t h, const void *data, int len, int wake, int ms) {
  if (len <= 0) return len == 0;
  char j[40];
  int n = snprintf(j, sizeof j, "{\"id\":%lld}", (long long)h);
  int status;
  hn_call *c = hn_run("tcp.write", j, (size_t)n, data, (size_t)len, 1, wake, ms, &status);
  if (!c) { tell_id("tcp.close", h); return 0; }
  int ok = !hn_error(c);
  hn_release(c);
  return ok;
}

// Its writing side ended (a TLS socket's close_notify sent), waited for up to two seconds.
void host_sock_end(int64_t h) {
  char j[40];
  int n = snprintf(j, sizeof j, "{\"id\":%lld}", (long long)h);
  int status;
  hn_release(hn_run("tcp.end", j, (size_t)n, NULL, 0, 0, -1, 2000, &status));
}
void host_sock_close(int64_t h) { tell_id("tcp.close", h); }

// Carries `a` and `b` into each other, each one's end told to the other, until both ended; 1 when both ended well
// before `wake` or `ms`. Neither is closed here.
int host_sock_pipe(int64_t a, int64_t b, int wake, int ms) {
  int64_t ids[2] = { a, b };
  hn_call *reads[2] = { NULL, NULL };
  int open[2] = { 1, 1 }, ok = 1;
  int64_t deadline = ms > 0 ? hn_now_ms() + ms : 0;
  char j[40];
  while (ok && (open[0] || open[1])) {
    for (int i = 0; i < 2; ++i) {
      if (open[i] && !reads[i]) {
        int n = snprintf(j, sizeof j, "{\"id\":%lld}", (long long)ids[i]);
        reads[i] = hn_start("tcp.read", j, (size_t)n, NULL, 0, 0);
        if (!reads[i]) { ok = 0; break; }
      }
    }
    if (!ok) break;
    hn_call *waiting[2];
    int which[2], k = 0;
    for (int i = 0; i < 2; ++i) if (reads[i]) { waiting[k] = reads[i]; which[k++] = i; }
    int rc = hn_wait(waiting, k, wake, deadline);
    if (rc < 0) { ok = 0; break; }
    int i = which[rc];
    hn_call *c = reads[i];
    reads[i] = NULL;
    size_t bl;
    const uint8_t *bytes = hn_error(c) ? NULL : hn_bytes(c, &bl);
    if (hn_error(c)) {
      ok = 0;
    } else if (!bytes) {
      open[i] = 0;
      host_sock_end(ids[1 - i]);
    } else {
      int64_t left = deadline ? deadline - hn_now_ms() : 0;
      if (deadline && left <= 0) ok = 0;
      else ok = host_sock_write(ids[1 - i], bytes, (int)bl, wake, (int)left);
    }
    hn_release(c);
  }
  for (int i = 0; i < 2; ++i) {
    if (reads[i]) {
      host_sock_close(ids[i]);
      hn_abandon(reads[i]);
    }
  }
  return ok;
}
