// AirDrop's pure parts, shared by the macOS bridge (`packages/stillfail_host/native/stillfail_airdrop_mac.m`) and its
// test (`airdrop_receive_test.c`, any POSIX C compiler): what the bundled `opendropkit` (AFK-surf/OpenDropKit, run as
// a child, its NDJSON on stdout) says is read a line at a time with a bound; what is written back to its stdin is
// built here from words checked first (a request's id is a UUID's characters alone, nothing else goes in the line);
// what it says it saved is taken only from inside the folder it was told to save in (no `..`, no link out of it); a
// device's name is cut to what AirDrop shows; a receiver that went away is started again later each time it fails.
#ifndef SF_AIRDROP_RECEIVE_H
#define SF_AIRDROP_RECEIVE_H
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#ifndef PATH_MAX
#define PATH_MAX 4096
#endif

// The longest line `opendropkit` is taken at (an approval's list of files, its links): a longer one is dropped whole,
// never kept growing.
#define SF_AIRDROP_LINE_MOST (1024 * 1024)
// A device's name as AirDrop shows it, in UTF-8 bytes at most.
#define SF_AIRDROP_NAME_MOST 63
// A request's id, as `opendropkit` gives it (a UUID: 36), with room.
#define SF_AIRDROP_ID_MOST 64

// What is read of a child's stdout, kept until a whole line is there.
typedef struct {
  char *buf;
  size_t len;
  size_t cap;
  int dropping;  // past SF_AIRDROP_LINE_MOST: what comes is let go of up to the next newline
} sf_airdrop_lines;

static void sf_airdrop_lines_free(sf_airdrop_lines *l) {
  free(l->buf);
  l->buf = NULL;
  l->len = l->cap = 0;
  l->dropping = 0;
}

// `n` bytes read put after what was kept; each whole line (its newline taken off, a `\r` before it too, empty lines
// skipped) handed to `line` with `ctx` in the order it came. A line longer than SF_AIRDROP_LINE_MOST is dropped.
// 0, or -1 where no memory was had (what was kept let go of).
static int sf_airdrop_lines_feed(sf_airdrop_lines *l, const char *data, size_t n, void (*line)(void *ctx, const char *s, size_t len),
                                 void *ctx) {
  size_t i = 0;
  while (i < n) {
    const char *nl = memchr(data + i, '\n', n - i);
    size_t take = nl ? (size_t)(nl - (data + i)) : n - i;
    if (l->dropping) {
      if (nl) l->dropping = 0;
    } else if (l->len + take > SF_AIRDROP_LINE_MOST) {
      l->len = 0;
      l->dropping = nl ? 0 : 1;
    } else {
      if (l->len + take + 1 > l->cap) {
        size_t cap = l->cap ? l->cap : 256;
        while (cap < l->len + take + 1) cap *= 2;
        char *b = realloc(l->buf, cap);
        if (!b) {
          sf_airdrop_lines_free(l);
          return -1;
        }
        l->buf = b;
        l->cap = cap;
      }
      memcpy(l->buf + l->len, data + i, take);
      l->len += take;
      if (nl) {
        size_t len = l->len;
        if (len > 0 && l->buf[len - 1] == '\r') len--;
        l->buf[len] = 0;
        if (len > 0) line(ctx, l->buf, len);
        l->len = 0;
      }
    }
    i += take + (nl ? 1 : 0);
  }
  return 0;
}

// Whether `id` is a request's id `opendropkit` could have given: 1 to SF_AIRDROP_ID_MOST of [0-9A-Za-z-].
static int sf_airdrop_id_ok(const char *id) {
  if (!id) return 0;
  size_t n = strlen(id);
  if (n == 0 || n > SF_AIRDROP_ID_MOST) return 0;
  for (size_t i = 0; i < n; i++) {
    char c = id[i];
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '-')) return 0;
  }
  return 1;
}

// The line written to `opendropkit receive`'s stdin answering request `id` (`approval_response`), in `out` (`cap`
// bytes), its newline included. Its length, or 0 where `id` is not one (nothing written then).
static size_t sf_airdrop_answer_line(char *out, size_t cap, const char *id, int accept) {
  if (!sf_airdrop_id_ok(id) || !out) return 0;
  int n = snprintf(out, cap, "{\"type\":\"approval_response\",\"requestId\":\"%s\",\"accept\":%s}\n", id, accept ? "true" : "false");
  if (n <= 0 || (size_t)n >= cap) return 0;
  return (size_t)n;
}

// Where `path` (as `opendropkit` says it saved something) really is, in `out` (PATH_MAX), when that is inside the
// folder `root` (its real path, as realpath gives it) and it is a file (1) or a folder (2) that is no link: 0 for
// anything else (not there, a link, the folder itself, outside it, neither a file nor a folder).
static int sf_airdrop_saved_in(const char *root, const char *path, char *out) {
  if (!root || !path || !*root || !*path || !out) return 0;
  struct stat st;
  // (the name it gave, not where a link of that name leads)
  if (lstat(path, &st) != 0 || S_ISLNK(st.st_mode)) return 0;
  char real[PATH_MAX];
  if (!realpath(path, real)) return 0;
  size_t rn = strlen(root);
  // (root "/" would take everything: never a folder to save in)
  if (rn < 2 || strncmp(real, root, rn) != 0 || real[rn] != '/' || real[rn + 1] == 0) return 0;
  if (stat(real, &st) != 0) return 0;
  int kind = S_ISREG(st.st_mode) ? 1 : S_ISDIR(st.st_mode) ? 2 : 0;
  if (kind) memcpy(out, real, strlen(real) + 1);
  return kind;
}

// `name` (UTF-8) as a device's name: its white space at either end let go, a control character made a space, cut to
// SF_AIRDROP_NAME_MOST bytes at a character's start; in `out` (SF_AIRDROP_NAME_MOST + 1). Its length (0: none left).
static size_t sf_airdrop_name(const char *name, char *out) {
  size_t o = 0;
  if (!out) return 0;
  out[0] = 0;
  if (!name) return 0;
  const unsigned char *s = (const unsigned char *)name;
  while (*s == ' ' || *s == '\t' || *s == '\n' || *s == '\r') s++;
  for (; *s; s++) {
    unsigned char c = *s < 0x20 || *s == 0x7f ? ' ' : *s;
    if (o >= SF_AIRDROP_NAME_MOST) break;
    out[o++] = (char)c;
  }
  // (a character cut short at the end let go of: back to the start of the last one)
  if (o == SF_AIRDROP_NAME_MOST && (s[0] & 0xC0) == 0x80) {
    while (o > 0 && ((unsigned char)out[o - 1] & 0xC0) == 0x80) o--;
    if (o > 0 && ((unsigned char)out[o - 1] & 0xC0) == 0xC0) o--;
  }
  while (o > 0 && (out[o - 1] == ' ')) o--;
  out[o] = 0;
  return o;
}

// How long to wait before starting a receiver again that stopped by itself `fails` times in a row: 1 s, doubling,
// a minute at most.
static unsigned sf_airdrop_again_ms(unsigned fails) {
  if (fails == 0) return 0;
  unsigned ms = 1000;
  for (unsigned i = 1; i < fails && ms < 60000; i++) ms *= 2;
  return ms > 60000 ? 60000 : ms;
}

#endif
