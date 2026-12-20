#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define PH_MAX_FRAME_LEN (16u * 1024u * 1024u)

static int g_allow_faults = 0;

/* Minimal framing shim for Erlang Port `{packet, 4}` over stdin/stdout. */
void ph_init_args(int argc, char **argv) {
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--allow-test-faults") == 0) {
      g_allow_faults = 1;
    }
  }
}

int ph_allow_test_faults(void) {
  if (g_allow_faults) return 1;
  const char *env = getenv("MONOID_PION_HELPER_ALLOW_FAULTS");
  return (env != NULL && strcmp(env, "1") == 0) ? 1 : 0;
}

static int read_exact(int fd, uint8_t *buf, size_t n, int *is_eof_at_start) {
  size_t off = 0;
  while (off < n) {
    ssize_t got = read(fd, buf + off, n - off);
    if (got == 0) {
      if (off == 0 && is_eof_at_start != NULL) *is_eof_at_start = 1;
      return -1;
    }
    if (got < 0) {
      if (errno == EINTR) continue;
      return -2;
    }
    off += (size_t)got;
  }
  return 0;
}

static int write_exact(int fd, const uint8_t *buf, size_t n) {
  size_t off = 0;
  while (off < n) {
    ssize_t put = write(fd, buf + off, n - off);
    if (put < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (put == 0) return -1;
    off += (size_t)put;
  }
  return 0;
}

static int64_t g_last_len = 0;

/* Returns heap buffer (caller frees via ph_free) and stores length in g_last_len.
 * g_last_len == -1 => clean EOF before header.
 * g_last_len == -2 => protocol / IO error (truncated frame or oversize). */
void *ph_read_frame(void) {
  uint8_t hdr[4];
  int eof = 0;
  int rc = read_exact(STDIN_FILENO, hdr, 4, &eof);
  if (rc != 0) {
    g_last_len = eof ? -1 : -2;
    return NULL;
  }
  uint32_t len = ((uint32_t)hdr[0] << 24) | ((uint32_t)hdr[1] << 16) |
                 ((uint32_t)hdr[2] << 8) | (uint32_t)hdr[3];
  if (len == 0 || len > PH_MAX_FRAME_LEN) {
    g_last_len = -2;
    return NULL;
  }
  uint8_t *buf = (uint8_t *)malloc((size_t)len);
  if (buf == NULL) {
    g_last_len = -2;
    return NULL;
  }
  rc = read_exact(STDIN_FILENO, buf, (size_t)len, NULL);
  if (rc != 0) {
    free(buf);
    g_last_len = -2;
    return NULL;
  }
  g_last_len = (int64_t)len;
  return buf;
}

int64_t ph_last_len(void) {
  return g_last_len;
}

int ph_write_frame(const void *data, int64_t len) {
  if (len < 0 || (uint64_t)len > PH_MAX_FRAME_LEN) return -1;
  uint32_t ulen = (uint32_t)len;
  uint8_t hdr[4] = {
    (uint8_t)((ulen >> 24) & 0xFFu),
    (uint8_t)((ulen >> 16) & 0xFFu),
    (uint8_t)((ulen >> 8) & 0xFFu),
    (uint8_t)(ulen & 0xFFu),
  };
  if (write_exact(STDOUT_FILENO, hdr, 4) != 0) return -1;
  if (len > 0 && write_exact(STDOUT_FILENO, (const uint8_t *)data, (size_t)len) != 0) return -1;
  return 0;
}

int ph_write_frame_cstr(const char *data) {
  if (data == NULL) return -1;
  return ph_write_frame(data, (int64_t)strlen(data));
}

void ph_free(void *ptr) {
  free(ptr);
}

void ph_exit(int code) {
  _exit(code);
}

void ph_hang(void) {
  for (;;) {
    pause();
  }
}

void ph_write_truncated(void) {
  uint8_t bad[9] = {0, 0, 0, 100, '{', '"', 'i', 'd', '"'};
  (void)write_exact(STDOUT_FILENO, bad, sizeof(bad));
  _exit(0);
}
