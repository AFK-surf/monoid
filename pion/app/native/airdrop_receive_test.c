// airdrop_receive.h's unit test: NDJSON lines read with their bound, the approval line written only for a request's
// id, saved paths taken only from inside the receiving folder (no `..`, no link), device names cut at a character,
// and the receiver's restart delays.
//   cc -std=c11 -Wall -Wextra -Werror -fsanitize=address,undefined -Ipion/app/native pion/app/native/airdrop_receive_test.c
#define _DEFAULT_SOURCE
#include "airdrop_receive.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int bad = 0;

static void check(int cond, const char *what) {
  if (!cond) {
    fprintf(stderr, "airdrop_receive_test: FAILED: %s\n", what);
    bad++;
  }
}

typedef struct {
  char got[8][128];
  int n;
} said;

static void heard(void *ctx, const char *s, size_t len) {
  said *w = ctx;
  if (w->n < 8 && len < sizeof w->got[0]) {
    memcpy(w->got[w->n], s, len);
    w->got[w->n][len] = 0;
    check(strlen(s) == len, "a line is NUL-terminated at its length");
  }
  w->n++;
}

static void lines_test(void) {
  sf_airdrop_lines l = {0};
  said w = {0};
  // a line in pieces, two in one read, \r\n, an empty line skipped
  sf_airdrop_lines_feed(&l, "{\"type\":\"lis", 12, heard, &w);
  check(w.n == 0, "no line before its newline");
  const char *more = "tening\"}\n{\"a\":1}\r\n\n{\"b\"";
  sf_airdrop_lines_feed(&l, more, strlen(more), heard, &w);
  check(w.n == 2, "two whole lines");
  check(strcmp(w.got[0], "{\"type\":\"listening\"}") == 0, "first line put together");
  check(strcmp(w.got[1], "{\"a\":1}") == 0, "\\r taken off");
  sf_airdrop_lines_feed(&l, ":2}\n", 4, heard, &w);
  check(w.n == 3 && strcmp(w.got[2], "{\"b\":2}") == 0, "the rest kept for the next read");
  // a line past the bound dropped whole, the next one read
  size_t big = SF_AIRDROP_LINE_MOST + 10;
  char *huge = malloc(big);
  memset(huge, 'x', big);
  sf_airdrop_lines_feed(&l, huge, big, heard, &w);
  sf_airdrop_lines_feed(&l, huge, 100, heard, &w);
  check(l.len == 0, "nothing kept of a line too long");
  sf_airdrop_lines_feed(&l, "tail\n{\"c\":3}\n", 13, heard, &w);
  check(w.n == 4 && strcmp(w.got[3], "{\"c\":3}") == 0, "the line after one too long read");
  free(huge);
  sf_airdrop_lines_free(&l);
}

static void answer_test(void) {
  char out[256];
  size_t n = sf_airdrop_answer_line(out, sizeof out, "0F8FAD5B-D9CB-469F-A165-70867728950E", 1);
  check(n > 0 && strcmp(out, "{\"type\":\"approval_response\",\"requestId\":\"0F8FAD5B-D9CB-469F-A165-70867728950E\",\"accept\":true}\n") == 0,
        "accept line");
  check(n == strlen(out), "its length");
  n = sf_airdrop_answer_line(out, sizeof out, "abc-1", 0);
  check(n > 0 && strstr(out, "\"accept\":false}\n") != NULL, "decline line");
  check(sf_airdrop_answer_line(out, sizeof out, "a\",\"accept\":true,\"x\":\"", 0) == 0, "an id with a quote refused");
  check(sf_airdrop_answer_line(out, sizeof out, "a\nb", 1) == 0, "an id with a newline refused");
  check(sf_airdrop_answer_line(out, sizeof out, "", 1) == 0, "an empty id refused");
  check(sf_airdrop_answer_line(out, 10, "abc", 1) == 0, "no room: nothing");
}

static void saved_test(void) {
  char tmpl[] = "/tmp/airdrop-test-XXXXXX";
  char *base = mkdtemp(tmpl);
  check(base != NULL, "temp dir");
  if (!base) return;
  char root_real[PATH_MAX], p[PATH_MAX], q[PATH_MAX], out[PATH_MAX];
  snprintf(p, sizeof p, "%s/inbox", base);
  mkdir(p, 0700);
  check(realpath(p, root_real) != NULL, "root real");
  snprintf(p, sizeof p, "%s/inbox/a.jpg", base);
  FILE *f = fopen(p, "w");
  fputs("x", f);
  fclose(f);
  check(sf_airdrop_saved_in(root_real, p, out) == 1, "a file inside");
  check(strncmp(out, root_real, strlen(root_real)) == 0, "its real path");
  snprintf(p, sizeof p, "%s/inbox/dir", base);
  mkdir(p, 0700);
  check(sf_airdrop_saved_in(root_real, p, out) == 2, "a folder inside");
  check(sf_airdrop_saved_in(root_real, root_real, out) == 0, "the folder itself refused");
  snprintf(p, sizeof p, "%s/secret", base);
  f = fopen(p, "w");
  fputs("s", f);
  fclose(f);
  check(sf_airdrop_saved_in(root_real, p, out) == 0, "a file outside refused");
  snprintf(q, sizeof q, "%s/inbox/../secret", base);
  check(sf_airdrop_saved_in(root_real, q, out) == 0, "`..` out refused");
  snprintf(q, sizeof q, "%s/inbox/link", base);
  check(symlink(p, q) == 0, "link made");
  check(sf_airdrop_saved_in(root_real, q, out) == 0, "a link refused");
  snprintf(q, sizeof q, "%s/inbox/dirlink", base);
  snprintf(p, sizeof p, "%s", base);
  check(symlink(p, q) == 0, "folder link made");
  snprintf(q, sizeof q, "%s/inbox/dirlink/secret", base);
  check(sf_airdrop_saved_in(root_real, q, out) == 0, "through a link out refused");
  snprintf(q, sizeof q, "%s/inbox-other", base);
  mkdir(q, 0700);
  snprintf(q, sizeof q, "%s/inbox-other/x", base);
  f = fopen(q, "w");
  fputs("y", f);
  fclose(f);
  check(sf_airdrop_saved_in(root_real, q, out) == 0, "a folder named like it beside it refused");
  check(sf_airdrop_saved_in(root_real, "/nowhere/at/all", out) == 0, "not there refused");
  check(sf_airdrop_saved_in("/", "/etc/hosts", out) == 0, "root / refused");
  char cmd[PATH_MAX + 16];
  snprintf(cmd, sizeof cmd, "rm -rf '%s'", base);
  check(system(cmd) == 0, "cleaned");
}

static void name_test(void) {
  char out[SF_AIRDROP_NAME_MOST + 1];
  check(sf_airdrop_name("  Zanwei's MacBook \n", out) == strlen("Zanwei's MacBook") && strcmp(out, "Zanwei's MacBook") == 0, "trimmed");
  check(sf_airdrop_name("a\tb\x01" "c", out) == 5 && strcmp(out, "a b c") == 0, "control characters made spaces");
  check(sf_airdrop_name("   ", out) == 0 && out[0] == 0, "nothing left");
  check(sf_airdrop_name(NULL, out) == 0, "none");
  // 21 three-byte characters are 63 bytes; a 22nd is cut whole
  char cjk[200] = "";
  for (int i = 0; i < 22; i++) strcat(cjk, "\xe6\x88\x91");
  check(sf_airdrop_name(cjk, out) == 63, "63 bytes of whole characters");
  // 'a' then 21 three-byte ones: 64 bytes, the last cut whole at 61
  char mixed[200] = "a";
  for (int i = 0; i < 21; i++) strcat(mixed, "\xe6\x88\x91");
  size_t n = sf_airdrop_name(mixed, out);
  check(n == 61, "a character cut short let go of");
  check(((unsigned char)out[n - 1] & 0xC0) == 0x80 && ((unsigned char)out[n - 3] & 0xE0) == 0xE0, "ends on a whole character");
}

static void again_test(void) {
  check(sf_airdrop_again_ms(0) == 0, "no failure: at once");
  check(sf_airdrop_again_ms(1) == 1000, "1 s");
  check(sf_airdrop_again_ms(2) == 2000, "2 s");
  check(sf_airdrop_again_ms(4) == 8000, "8 s");
  check(sf_airdrop_again_ms(7) == 60000, "a minute at most");
  check(sf_airdrop_again_ms(1000) == 60000, "never past a minute");
}

int main(void) {
  lines_test();
  answer_test();
  saved_test();
  name_test();
  again_test();
  if (bad) return 1;
  printf("airdrop_receive_test: ok\n");
  return 0;
}
