#define _GNU_SOURCE
#include <arpa/inet.h>
#include <curl/curl.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <openssl/evp.h>
#include <openssl/rand.h>
#include <openssl/sha.h>
#include <openssl/ssl.h>
#include <openssl/x509v3.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <unistd.h>

typedef struct {
  char *data;
  size_t len;
  size_t cap;
  size_t max_len;
} hc_buf_t;

static size_t hc_write_cb(char *ptr, size_t size, size_t nmemb, void *userdata) {
  hc_buf_t *b = (hc_buf_t *)userdata;
  size_t n = size * nmemb;
  if (n == 0) return 0;
  if (b->len + n > b->max_len) return 0;
  if (b->len + n + 1 > b->cap) {
    size_t ncap = b->cap == 0 ? 4096 : b->cap * 2;
    while (ncap < b->len + n + 1) ncap *= 2;
    if (ncap > b->max_len + 1) ncap = b->max_len + 1;
    char *p = (char *)realloc(b->data, ncap);
    if (!p) return 0;
    b->data = p;
    b->cap = ncap;
  }
  memcpy(b->data + b->len, ptr, n);
  b->len += n;
  b->data[b->len] = '\0';
  return n;
}

typedef struct {
  char *etag;
  size_t etag_cap;
} hc_hdr_capture_t;

static size_t hc_header_cb(char *buffer, size_t size, size_t nitems, void *userdata) {
  size_t n = size * nitems;
  hc_hdr_capture_t *cap = (hc_hdr_capture_t *)userdata;
  if (cap && cap->etag && cap->etag_cap > 1 && n > 5) {
    if (strncasecmp(buffer, "etag:", 5) == 0) {
      const char *p = buffer + 5;
      const char *end = buffer + n;
      while (p < end && (*p == ' ' || *p == '\t')) p++;
      while (end > p && (end[-1] == '\r' || end[-1] == '\n' || end[-1] == ' ' || end[-1] == '\t')) end--;
      size_t vlen = (size_t)(end - p);
      if (vlen >= cap->etag_cap) vlen = cap->etag_cap - 1;
      memcpy(cap->etag, p, vlen);
      cap->etag[vlen] = '\0';
    }
  }
  return n;
}

static void hc_apply_tls_env(CURL *c) {
  const char *ca = getenv("SSL_CERT_FILE");
  if (!ca || !ca[0]) ca = getenv("NODE_EXTRA_CA_CERTS");
  if (ca && ca[0]) curl_easy_setopt(c, CURLOPT_CAINFO, ca);
}

static int hc_fd_signalled(int fd) {
  if (fd < 0) return 0;
  struct pollfd pfd = { fd, POLLIN, 0 };
  return poll(&pfd, 1, 0) > 0 && (pfd.revents & (POLLIN | POLLERR | POLLHUP | POLLNVAL));
}

static CURLcode hc_perform_cancellable(CURL *c, int32_t cancel_fd) {
  if (cancel_fd < 0) return curl_easy_perform(c);
  if (hc_fd_signalled(cancel_fd)) return CURLE_ABORTED_BY_CALLBACK;
  CURLM *m = curl_multi_init();
  if (!m) return CURLE_OUT_OF_MEMORY;
  if (curl_multi_add_handle(m, c) != CURLM_OK) { curl_multi_cleanup(m); return CURLE_FAILED_INIT; }
  CURLcode rc = CURLE_FAILED_INIT;
  int running = 0;
  for (;;) {
    if (hc_fd_signalled(cancel_fd)) { rc = CURLE_ABORTED_BY_CALLBACK; break; }
    if (curl_multi_perform(m, &running) != CURLM_OK) break;
    if (running == 0) {
      int msgs = 0;
      for (CURLMsg *msg; (msg = curl_multi_info_read(m, &msgs)) != NULL; )
        if (msg->msg == CURLMSG_DONE && msg->easy_handle == c) rc = msg->data.result;
      break;
    }
    struct curl_waitfd extra = { (curl_socket_t)cancel_fd, CURL_WAIT_POLLIN, 0 };
    if (curl_multi_poll(m, &extra, 1, 100, NULL) != CURLM_OK) break;
  }
  curl_multi_remove_handle(m, c);
  curl_multi_cleanup(m);
  return rc;
}

// Generic HTTP/TLS request via libcurl. Never follows redirects (prevents SSRF / token leak).
// Returns malloc'd body (caller frees) or NULL on transport error or cancellation.
char *hc_http_request(
  const char *method,
  const char *url,
  const char *headers_nl,
  const char *body,
  int32_t body_len,
  int32_t timeout_ms,
  int32_t cancel_fd,
  int32_t *out_status,
  int32_t *out_len,
  char *out_etag,
  int32_t out_etag_cap
) {
  if (out_status) *out_status = 0;
  if (out_len) *out_len = 0;
  if (out_etag && out_etag_cap > 0) out_etag[0] = '\0';
  if (!url || !url[0] || hc_fd_signalled(cancel_fd)) return NULL;

  CURL *c = curl_easy_init();
  if (!c) return NULL;

  struct curl_slist *hdrs = NULL;
  if (headers_nl && headers_nl[0]) {
    const char *p = headers_nl;
    while (*p) {
      const char *nl = strchr(p, '\n');
      size_t l = nl ? (size_t)(nl - p) : strlen(p);
      while (l > 0 && p[l - 1] == '\r') l--;
      if (l > 0) {
        char *line = (char *)malloc(l + 1);
        if (line) {
          memcpy(line, p, l);
          line[l] = '\0';
          hdrs = curl_slist_append(hdrs, line);
          free(line);
        }
      }
      if (!nl) break;
      p = nl + 1;
    }
  }

  hc_buf_t resp = { NULL, 0, 0, 16 * 1024 * 1024 };
  hc_hdr_capture_t hcap = { out_etag, out_etag_cap > 0 ? (size_t)out_etag_cap : 0 };

  curl_easy_setopt(c, CURLOPT_URL, url);
  if (method && method[0]) {
    if (strcmp(method, "GET") == 0) {
      curl_easy_setopt(c, CURLOPT_HTTPGET, 1L);
    } else if (strcmp(method, "POST") == 0) {
      curl_easy_setopt(c, CURLOPT_POST, 1L);
    } else {
      curl_easy_setopt(c, CURLOPT_CUSTOMREQUEST, method);
    }
  }
  if (hdrs) curl_easy_setopt(c, CURLOPT_HTTPHEADER, hdrs);
  if (body && body_len > 0) {
    curl_easy_setopt(c, CURLOPT_POSTFIELDS, body);
    curl_easy_setopt(c, CURLOPT_POSTFIELDSIZE, (long)body_len);
  } else if (method && (strcmp(method, "POST") == 0 || strcmp(method, "PUT") == 0 || strcmp(method, "PATCH") == 0)) {
    curl_easy_setopt(c, CURLOPT_POSTFIELDS, "");
    curl_easy_setopt(c, CURLOPT_POSTFIELDSIZE, 0L);
  }
  curl_easy_setopt(c, CURLOPT_WRITEFUNCTION, hc_write_cb);
  curl_easy_setopt(c, CURLOPT_WRITEDATA, &resp);
  curl_easy_setopt(c, CURLOPT_HEADERFUNCTION, hc_header_cb);
  curl_easy_setopt(c, CURLOPT_HEADERDATA, &hcap);
  curl_easy_setopt(c, CURLOPT_NOSIGNAL, 1L);
  curl_easy_setopt(c, CURLOPT_FOLLOWLOCATION, 0L);
  curl_easy_setopt(c, CURLOPT_CONNECTTIMEOUT_MS, (long)(timeout_ms > 0 ? timeout_ms : 15000));
  curl_easy_setopt(c, CURLOPT_TIMEOUT_MS, (long)(timeout_ms > 0 ? timeout_ms : 30000));
  hc_apply_tls_env(c);

  CURLcode rc = hc_perform_cancellable(c, cancel_fd);
  long code = 0;
  if (rc == CURLE_OK) {
    curl_easy_getinfo(c, CURLINFO_RESPONSE_CODE, &code);
  }
  if (hdrs) curl_slist_free_all(hdrs);
  curl_easy_cleanup(c);

  if (rc != CURLE_OK) {
    free(resp.data);
    return NULL;
  }
  if (out_status) *out_status = (int32_t)code;
  if (!resp.data) {
    resp.data = (char *)malloc(1);
    if (resp.data) resp.data[0] = '\0';
    resp.len = 0;
  }
  if (out_len) *out_len = (int32_t)resp.len;
  return resp.data;
}

// Multipart file upload (used for Feishu /open-apis/im/v1/files).
char *hc_http_multipart_upload(
  const char *url,
  const char *auth_header,
  const char *file_type,
  const char *file_name,
  const char *file_path,
  int32_t timeout_ms,
  int32_t *out_status,
  int32_t *out_len
) {
  if (out_status) *out_status = 0;
  if (out_len) *out_len = 0;
  if (!url || !file_path) return NULL;

  CURL *c = curl_easy_init();
  if (!c) return NULL;
  struct curl_slist *hdrs = NULL;
  if (auth_header && auth_header[0]) {
    hdrs = curl_slist_append(hdrs, auth_header);
  }

  curl_mime *mime = curl_mime_init(c);
  curl_mimepart *p1 = curl_mime_addpart(mime);
  curl_mime_name(p1, "file_type");
  curl_mime_data(p1, file_type ? file_type : "stream", CURL_ZERO_TERMINATED);

  curl_mimepart *p2 = curl_mime_addpart(mime);
  curl_mime_name(p2, "file_name");
  curl_mime_data(p2, file_name ? file_name : "file", CURL_ZERO_TERMINATED);

  curl_mimepart *p3 = curl_mime_addpart(mime);
  curl_mime_name(p3, "file");
  curl_mime_filedata(p3, file_path);
  if (file_name && file_name[0]) curl_mime_filename(p3, file_name);

  hc_buf_t resp = { NULL, 0, 0, 4 * 1024 * 1024 };
  curl_easy_setopt(c, CURLOPT_URL, url);
  curl_easy_setopt(c, CURLOPT_MIMEPOST, mime);
  if (hdrs) curl_easy_setopt(c, CURLOPT_HTTPHEADER, hdrs);
  curl_easy_setopt(c, CURLOPT_WRITEFUNCTION, hc_write_cb);
  curl_easy_setopt(c, CURLOPT_WRITEDATA, &resp);
  curl_easy_setopt(c, CURLOPT_NOSIGNAL, 1L);
  curl_easy_setopt(c, CURLOPT_FOLLOWLOCATION, 0L);
  curl_easy_setopt(c, CURLOPT_TIMEOUT_MS, (long)(timeout_ms > 0 ? timeout_ms : 30000));
  hc_apply_tls_env(c);

  CURLcode rc = curl_easy_perform(c);
  long code = 0;
  if (rc == CURLE_OK) curl_easy_getinfo(c, CURLINFO_RESPONSE_CODE, &code);
  curl_mime_free(mime);
  if (hdrs) curl_slist_free_all(hdrs);
  curl_easy_cleanup(c);

  if (rc != CURLE_OK) {
    free(resp.data);
    return NULL;
  }
  if (out_status) *out_status = (int32_t)code;
  if (!resp.data) {
    resp.data = (char *)malloc(1);
    if (resp.data) resp.data[0] = '\0';
    resp.len = 0;
  }
  if (out_len) *out_len = (int32_t)resp.len;
  return resp.data;
}

// ── Minimal RFC 6455 WebSocket Client (ws:// and wss://) ──

typedef struct {
  int fd;
  SSL_CTX *ctx;
  SSL *ssl;
  unsigned char *rbuf;
  size_t rlen;
  size_t rpos;
  size_t rcap;
} hc_ws_t;

static int hc_ws_raw_write(hc_ws_t *ws, const unsigned char *buf, size_t len) {
  size_t off = 0;
  while (off < len) {
#ifdef MSG_NOSIGNAL
    int flags = MSG_NOSIGNAL;
#else
    int flags = 0;
#endif
    ssize_t w = ws->ssl ? (ssize_t)SSL_write(ws->ssl, buf + off, (int)(len - off))
                        : send(ws->fd, buf + off, len - off, flags);
    if (w <= 0) {
      if (!ws->ssl && errno == EINTR) continue;
      return -1;
    }
    off += (size_t)w;
  }
  return 0;
}

static int hc_ws_wait_read(hc_ws_t *ws, int cancel_fd, int timeout_ms) {
  if (ws->rpos < ws->rlen) return 1;
  if (ws->ssl && SSL_pending(ws->ssl) > 0) return 1;
  struct pollfd pfds[2];
  int nfds = 1;
  pfds[0].fd = ws->fd;
  pfds[0].events = POLLIN;
  pfds[0].revents = 0;
  if (cancel_fd >= 0) {
    pfds[1].fd = cancel_fd;
    pfds[1].events = POLLIN;
    pfds[1].revents = 0;
    nfds = 2;
  }
  int rc = poll(pfds, (nfds_t)nfds, timeout_ms);
  if (rc < 0) return errno == EINTR ? 0 : -1;
  if (rc == 0) return 0;
  if (cancel_fd >= 0 && (pfds[1].revents & (POLLIN | POLLHUP | POLLERR))) return -2;
  if (pfds[0].revents & (POLLERR | POLLNVAL)) return -1;
  return 1;
}

static int hc_ws_fill(hc_ws_t *ws, int cancel_fd, int timeout_ms) {
  if (ws->rpos < ws->rlen) return 1;
  ws->rpos = 0;
  ws->rlen = 0;
  int ready = hc_ws_wait_read(ws, cancel_fd, timeout_ms);
  if (ready <= 0) return ready;
  if (ws->rcap < 16384) {
    unsigned char *nb = (unsigned char *)realloc(ws->rbuf, 16384);
    if (!nb) return -1;
    ws->rbuf = nb;
    ws->rcap = 16384;
  }
  ssize_t r = ws->ssl ? (ssize_t)SSL_read(ws->ssl, ws->rbuf, (int)ws->rcap)
                      : recv(ws->fd, ws->rbuf, ws->rcap, 0);
  if (r <= 0) return -1;
  ws->rlen = (size_t)r;
  return 1;
}

static int64_t hc_now_ms(void) {
  struct timespec ts;
  if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
  return (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000L);
}

static int hc_ws_read_exact(hc_ws_t *ws, unsigned char *dst, size_t n, int cancel_fd, int64_t deadline_ms) {
  size_t got = 0;
  while (got < n) {
    if (ws->rpos < ws->rlen) {
      size_t avail = ws->rlen - ws->rpos;
      size_t take = avail < (n - got) ? avail : (n - got);
      memcpy(dst + got, ws->rbuf + ws->rpos, take);
      ws->rpos += take;
      got += take;
      continue;
    }
    int rem = 0;
    if (deadline_ms > 0) {
      int64_t left = deadline_ms - hc_now_ms();
      if (left <= 0) return got == 0 ? 0 : -1;
      rem = left > 60000 ? 60000 : (int)left;
    }
    int rc = hc_ws_fill(ws, cancel_fd, rem);
    if (rc == 0) {
      if (got == 0) return 0;
      if (deadline_ms > 0 && hc_now_ms() >= deadline_ms) return -1;
      continue;
    }
    if (rc < 0) return rc;
  }
  return 1;
}

static int hc_is_loopback_host(const char *host) {
  if (!host) return 0;
  if (strcmp(host, "127.0.0.1") == 0 || strcasecmp(host, "localhost") == 0 ||
      strcmp(host, "::1") == 0 || strcmp(host, "[::1]") == 0) {
    return 1;
  }
  return 0;
}

static int hc_ws_verify_handshake(const char *resp, size_t resp_len, const char *key_b64) {
  // 1. Strict HTTP/1.1 101 status line on first line only.
  const char *eol = strstr(resp, "\r\n");
  if (!eol) return 0;
  size_t slen = (size_t)(eol - resp);
  if (slen < 12 || strncmp(resp, "HTTP/1.1 101", 12) != 0) return 0;
  if (slen > 12 && resp[12] != ' ') return 0;

  // 2. Compute expected RFC 6455 Sec-WebSocket-Accept = base64(SHA1(key + GUID)).
  static const char guid[] = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
  char concat[128];
  int clen = snprintf(concat, sizeof(concat), "%s%s", key_b64, guid);
  if (clen <= 0 || clen >= (int)sizeof(concat)) return 0;
  unsigned char digest[SHA_DIGEST_LENGTH];
  SHA1((const unsigned char *)concat, (size_t)clen, digest);
  unsigned char expected[64];
  int elen = EVP_EncodeBlock(expected, digest, SHA_DIGEST_LENGTH);
  expected[elen] = '\0';

  // 3. Scan headers line by line for Upgrade: websocket, Connection: Upgrade, Sec-WebSocket-Accept.
  int has_upgrade = 0;
  int has_conn = 0;
  int has_accept = 0;
  const char *p = eol + 2;
  const char *end = resp + resp_len;
  while (p < end) {
    const char *nl = strstr(p, "\r\n");
    if (!nl || nl == p) break;
    size_t llen = (size_t)(nl - p);
    const char *colon = memchr(p, ':', llen);
    if (colon) {
      size_t klen = (size_t)(colon - p);
      const char *v = colon + 1;
      const char *vend = nl;
      while (v < vend && (*v == ' ' || *v == '\t')) v++;
      while (vend > v && (vend[-1] == ' ' || vend[-1] == '\t')) vend--;
      size_t vlen = (size_t)(vend - v);
      if (klen == 7 && strncasecmp(p, "upgrade", 7) == 0 && vlen == 9 && strncasecmp(v, "websocket", 9) == 0) {
        has_upgrade = 1;
      } else if (klen == 10 && strncasecmp(p, "connection", 10) == 0) {
        // Connection header may be a comma-separated token list containing "Upgrade".
        char tmp[128];
        size_t copy = vlen < sizeof(tmp) - 1 ? vlen : sizeof(tmp) - 1;
        memcpy(tmp, v, copy);
        tmp[copy] = '\0';
        for (size_t i = 0; i < copy; i++) {
          if (tmp[i] >= 'A' && tmp[i] <= 'Z') tmp[i] = (char)(tmp[i] - 'A' + 'a');
        }
        if (strstr(tmp, "upgrade") != NULL) has_conn = 1;
      } else if (klen == 20 && strncasecmp(p, "sec-websocket-accept", 20) == 0) {
        if (vlen == (size_t)elen && memcmp(v, expected, vlen) == 0) has_accept = 1;
      }
    }
    p = nl + 2;
  }
  return has_upgrade && has_conn && has_accept;
}

int64_t hc_ws_connect_ex(
  const char *url,
  const char *headers_nl,
  int32_t timeout_ms,
  int32_t *out_status,
  char *out_err,
  int32_t out_err_cap
) {
  if (out_status) *out_status = 0;
  if (out_err && out_err_cap > 0) out_err[0] = '\0';
  if (!url) return 0;
  int use_tls = 0;
  const char *p = NULL;
  if (strncmp(url, "wss://", 6) == 0) {
    use_tls = 1;
    p = url + 6;
  } else if (strncmp(url, "ws://", 5) == 0) {
    use_tls = 0;
    p = url + 5;
  } else {
    return 0;
  }

  const char *slash = strchr(p, '/');
  const char *path = slash ? slash : "/";
  size_t auth_len = slash ? (size_t)(slash - p) : strlen(p);
  if (auth_len == 0 || auth_len > 512) return 0;
  char auth[520];
  memcpy(auth, p, auth_len);
  auth[auth_len] = '\0';

  char host[520];
  char port_str[16];
  char *colon = strrchr(auth, ':');
  if (colon && !(auth[0] == '[' && strchr(auth, ']') > colon)) {
    size_t hlen = (size_t)(colon - auth);
    if (hlen == 0 || hlen >= sizeof(host)) return 0;
    memcpy(host, auth, hlen);
    host[hlen] = '\0';
    snprintf(port_str, sizeof(port_str), "%s", colon + 1);
  } else {
    snprintf(host, sizeof(host), "%s", auth);
    snprintf(port_str, sizeof(port_str), "%s", use_tls ? "443" : "80");
  }
  // Refuse plaintext ws:// unless targeting explicit loopback test addresses.
  if (!use_tls && !hc_is_loopback_host(host)) {
    return 0;
  }
  // Strip IPv6 brackets for getaddrinfo / X509_VERIFY_PARAM.
  char bare_host[520];
  size_t hl = strlen(host);
  if (hl >= 2 && host[0] == '[' && host[hl - 1] == ']') {
    memcpy(bare_host, host + 1, hl - 2);
    bare_host[hl - 2] = '\0';
  } else {
    snprintf(bare_host, sizeof(bare_host), "%s", host);
  }

  struct addrinfo hints;
  memset(&hints, 0, sizeof(hints));
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;
  struct addrinfo *res = NULL;
  if (getaddrinfo(bare_host, port_str, &hints, &res) != 0 || !res) return 0;

  int fd = -1;
  for (struct addrinfo *ai = res; ai; ai = ai->ai_next) {
    int s = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
    if (s < 0) continue;
    fcntl(s, F_SETFD, FD_CLOEXEC);
#ifdef SO_NOSIGPIPE
    int one = 1;
    setsockopt(s, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one));
#endif
    struct timeval tv;
    int tms = timeout_ms > 0 ? timeout_ms : 15000;
    tv.tv_sec = tms / 1000;
    tv.tv_usec = (tms % 1000) * 1000;
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    if (connect(s, ai->ai_addr, ai->ai_addrlen) == 0) {
      fd = s;
      break;
    }
    close(s);
  }
  freeaddrinfo(res);
  if (fd < 0) return 0;

  hc_ws_t *ws = (hc_ws_t *)calloc(1, sizeof(hc_ws_t));
  if (!ws) {
    close(fd);
    return 0;
  }
  ws->fd = fd;

  if (use_tls) {
    ws->ctx = SSL_CTX_new(TLS_client_method());
    if (!ws->ctx) goto fail;
    SSL_CTX_set_verify(ws->ctx, SSL_VERIFY_PEER, NULL);
    if (!SSL_CTX_set_min_proto_version(ws->ctx, TLS1_2_VERSION)) goto fail;
    const char *ca = getenv("SSL_CERT_FILE");
    if (!ca || !ca[0]) ca = getenv("NODE_EXTRA_CA_CERTS");
    int roots_ok = (ca && ca[0])
      ? SSL_CTX_load_verify_locations(ws->ctx, ca, NULL)
      : SSL_CTX_set_default_verify_paths(ws->ctx);
    if (!roots_ok) goto fail;
    ws->ssl = SSL_new(ws->ctx);
    if (!ws->ssl) goto fail;
    unsigned char ip_buf[16];
    X509_VERIFY_PARAM *vp = SSL_get0_param(ws->ssl);
    X509_VERIFY_PARAM_set_hostflags(vp, X509_CHECK_FLAG_NO_PARTIAL_WILDCARDS);
    int host_ok = (inet_pton(AF_INET, bare_host, ip_buf) == 1 || inet_pton(AF_INET6, bare_host, ip_buf) == 1)
      ? (X509_VERIFY_PARAM_set1_ip_asc(vp, bare_host) == 1)
      : (SSL_set_tlsext_host_name(ws->ssl, bare_host) == 1 && X509_VERIFY_PARAM_set1_host(vp, bare_host, 0) == 1);
    if (!host_ok || !SSL_set_fd(ws->ssl, fd) || SSL_connect(ws->ssl) != 1 || SSL_get_verify_result(ws->ssl) != X509_V_OK) goto fail;
  }

  unsigned char rand16[16];
  if (RAND_bytes(rand16, sizeof(rand16)) != 1) goto fail;
  unsigned char key_b64[32];
  int klen = EVP_EncodeBlock(key_b64, rand16, 16);
  key_b64[klen] = '\0';

  char req[4096];
  int rlen = snprintf(
    req,
    sizeof(req),
    "GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n",
    path,
    auth,
    (const char *)key_b64
  );
  if (rlen <= 0 || rlen >= (int)sizeof(req) - 4) goto fail;
  if (headers_nl && headers_nl[0]) {
    const char *hp = headers_nl;
    while (*hp) {
      const char *nl = strchr(hp, '\n');
      size_t ll = nl ? (size_t)(nl - hp) : strlen(hp);
      if (ll > 0) {
        if (memchr(hp, '\r', ll) || rlen + (int)ll + 2 >= (int)sizeof(req) - 4) goto fail;
        memcpy(req + rlen, hp, ll);
        rlen += (int)ll;
        req[rlen++] = '\r';
        req[rlen++] = '\n';
      }
      if (!nl) break;
      hp = nl + 1;
    }
  }
  req[rlen++] = '\r';
  req[rlen++] = '\n';
  if (hc_ws_raw_write(ws, (const unsigned char *)req, (size_t)rlen) != 0) goto fail;

  // Read HTTP 101 response headers and preserve any leftover bytes in ws->rbuf.
  unsigned char hbuf[8192];
  size_t hlen = 0;
  char *end_hdr = NULL;
  while (hlen < sizeof(hbuf) - 1) {
    ssize_t r = ws->ssl ? (ssize_t)SSL_read(ws->ssl, hbuf + hlen, (int)(sizeof(hbuf) - 1 - hlen))
                        : recv(ws->fd, hbuf + hlen, sizeof(hbuf) - 1 - hlen, 0);
    if (r <= 0) break;
    hlen += (size_t)r;
    hbuf[hlen] = '\0';
    end_hdr = strstr((char *)hbuf, "\r\n\r\n");
    if (end_hdr) break;
  }
  size_t hdr_bytes = end_hdr ? (size_t)(end_hdr - (char *)hbuf) + 4 : 0;
  if (!end_hdr || !hc_ws_verify_handshake((const char *)hbuf, hdr_bytes, (const char *)key_b64)) {
    if (end_hdr) {
      int st = 0;
      const char *sp = strchr((const char *)hbuf, ' ');
      if (sp) st = atoi(sp + 1);
      if (out_status) *out_status = st;
      if (out_err && out_err_cap > 1) {
        size_t blen = hlen - hdr_bytes;
        if (blen == 0 && hlen < sizeof(hbuf) - 1) {
          struct timeval stv = { 0, 200000 };
          setsockopt(ws->fd, SOL_SOCKET, SO_RCVTIMEO, &stv, sizeof(stv));
          ssize_t r2 = ws->ssl ? (ssize_t)SSL_read(ws->ssl, hbuf + hlen, (int)(sizeof(hbuf) - 1 - hlen))
                               : recv(ws->fd, hbuf + hlen, sizeof(hbuf) - 1 - hlen, 0);
          if (r2 > 0) { hlen += (size_t)r2; hbuf[hlen] = '\0'; blen = hlen - hdr_bytes; }
        }
        size_t copy = blen < (size_t)(out_err_cap - 1) ? blen : (size_t)(out_err_cap - 1);
        if (copy > 0) {
          memcpy(out_err, hbuf + hdr_bytes, copy);
          out_err[copy] = '\0';
        }
      }
    }
    goto fail;
  }
  size_t extra = hlen - hdr_bytes;
  if (extra > 0) {
    ws->rbuf = (unsigned char *)malloc(extra > 16384 ? extra : 16384);
    if (ws->rbuf) {
      memcpy(ws->rbuf, hbuf + hdr_bytes, extra);
      ws->rlen = extra;
      ws->rpos = 0;
      ws->rcap = extra > 16384 ? extra : 16384;
    }
  }
  return (int64_t)(uintptr_t)ws;
fail:
  if (ws->ssl) SSL_free(ws->ssl);
  if (ws->ctx) SSL_CTX_free(ws->ctx);
  close(fd);
  free(ws);
  return 0;
}

int64_t hc_ws_connect(const char *url, int32_t timeout_ms) {
  return hc_ws_connect_ex(url, NULL, timeout_ms, NULL, NULL, 0);
}

int32_t hc_ws_write_frame(int64_t handle, int32_t opcode, const char *data, int32_t len) {
  hc_ws_t *ws = (hc_ws_t *)(uintptr_t)handle;
  if (!ws || len < 0) return -1;
  unsigned char hdr[14];
  size_t hlen = 0;
  hdr[hlen++] = (unsigned char)(0x80 | (opcode & 0x0f));
  uint64_t ulen = (uint64_t)len;
  if (ulen < 126) {
    hdr[hlen++] = (unsigned char)(0x80 | ulen);
  } else if (ulen <= 65535) {
    hdr[hlen++] = 0x80 | 126;
    hdr[hlen++] = (unsigned char)((ulen >> 8) & 0xff);
    hdr[hlen++] = (unsigned char)(ulen & 0xff);
  } else {
    hdr[hlen++] = 0x80 | 127;
    for (int i = 7; i >= 0; i--) hdr[hlen++] = (unsigned char)((ulen >> (i * 8)) & 0xff);
  }
  unsigned char mask[4];
  if (RAND_bytes(mask, 4) != 1) {
    mask[0] = 0x12; mask[1] = 0x34; mask[2] = 0x56; mask[3] = 0x78;
  }
  memcpy(hdr + hlen, mask, 4);
  hlen += 4;

  unsigned char *frame = (unsigned char *)malloc(hlen + (size_t)len);
  if (!frame) return -1;
  memcpy(frame, hdr, hlen);
  for (int32_t i = 0; i < len; i++) {
    frame[hlen + (size_t)i] = ((unsigned char)data[i]) ^ mask[i & 3];
  }
  int rc = hc_ws_raw_write(ws, frame, hlen + (size_t)len);
  free(frame);
  return rc;
}

// Reads one complete WS message (handling fragmentation & auto-pong on Ping).
// out_opcode: 1=text, 2=binary, 8=close, -1=timeout, -2=closed/error/cancelled.
char *hc_ws_read_frame(
  int64_t handle,
  int32_t cancel_fd,
  int32_t timeout_ms,
  int32_t *out_opcode,
  int32_t *out_len
) {
  if (out_opcode) *out_opcode = -2;
  if (out_len) *out_len = 0;
  hc_ws_t *ws = (hc_ws_t *)(uintptr_t)handle;
  if (!ws) return NULL;

  unsigned char *acc = NULL;
  size_t acc_len = 0;
  int msg_opcode = 0;

  int64_t total_deadline = timeout_ms > 0 ? hc_now_ms() + (int64_t)timeout_ms : 0;
  for (;;) {
    unsigned char h2[2];
    int rc = hc_ws_read_exact(ws, h2, 2, cancel_fd, total_deadline);
    if (rc <= 0) {
      free(acc);
      if (out_opcode) *out_opcode = rc == 0 ? -1 : -2;
      return NULL;
    }
    int64_t body_deadline = total_deadline > 0 ? total_deadline : hc_now_ms() + 5000;
    if (body_deadline < hc_now_ms() + 5000) body_deadline = hc_now_ms() + 5000;
    int fin = (h2[0] & 0x80) != 0, op = h2[0] & 0x0f, masked = (h2[1] & 0x80) != 0;
    uint64_t plen = (uint64_t)(h2[1] & 0x7f);
    if (plen == 126) {
      unsigned char ext[2];
      if (hc_ws_read_exact(ws, ext, 2, cancel_fd, body_deadline) <= 0) { free(acc); return NULL; }
      plen = ((uint64_t)ext[0] << 8) | (uint64_t)ext[1];
    } else if (plen == 127) {
      unsigned char ext[8];
      if (hc_ws_read_exact(ws, ext, 8, cancel_fd, body_deadline) <= 0) { free(acc); return NULL; }
      plen = 0;
      for (int i = 0; i < 8; i++) plen = (plen << 8) | (uint64_t)ext[i];
    }
    if (plen > 4 * 1024 * 1024) { free(acc); return NULL; }
    unsigned char mask[4] = { 0, 0, 0, 0 };
    if (masked && hc_ws_read_exact(ws, mask, 4, cancel_fd, body_deadline) <= 0) { free(acc); return NULL; }
    unsigned char *payload = (unsigned char *)malloc((size_t)plen + 1);
    if (!payload) { free(acc); return NULL; }
    if (plen > 0 && hc_ws_read_exact(ws, payload, (size_t)plen, cancel_fd, body_deadline) <= 0) {
      free(payload); free(acc); return NULL;
    }
    if (masked) { for (uint64_t i = 0; i < plen; i++) payload[i] ^= mask[i & 3]; }
    payload[plen] = '\0';

    if (op == 9) { hc_ws_write_frame(handle, 10, (const char *)payload, (int32_t)plen); free(payload); continue; }
    if (op == 10) { free(payload); continue; }
    if (op == 8) { free(payload); free(acc); if (out_opcode) *out_opcode = 8; return NULL; }
    if (op != 0) msg_opcode = op;
    if (acc_len + plen > 4 * 1024 * 1024) { free(payload); free(acc); return NULL; }
    unsigned char *nacc = (unsigned char *)realloc(acc, acc_len + (size_t)plen + 1);
    if (!nacc) { free(payload); free(acc); return NULL; }
    acc = nacc;
    if (plen > 0) memcpy(acc + acc_len, payload, (size_t)plen);
    acc_len += (size_t)plen;
    acc[acc_len] = '\0';
    free(payload);
    if (fin) {
      if (out_opcode) *out_opcode = msg_opcode;
      if (out_len) *out_len = (int32_t)acc_len;
      return (char *)acc;
    }
  }
}

void hc_ws_close(int64_t handle) {
  hc_ws_t *ws = (hc_ws_t *)(uintptr_t)handle;
  if (!ws) return;
  if (ws->ssl) {
    SSL_shutdown(ws->ssl);
    SSL_free(ws->ssl);
  }
  if (ws->ctx) SSL_CTX_free(ws->ctx);
  if (ws->fd >= 0) close(ws->fd);
  free(ws->rbuf);
  free(ws);
}
