// http.c over a stand-in for net.c's calls whose shell always gets to a deadline first: a call told `timeoutMs` ends
// with the shell's own words, one told none stays out until its caller's wait ends it. The real shell and the caller
// race at one deadline, so only a stand-in takes the same side every time.
#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#else
#define _GNU_SOURCE
#endif
#define hn_start td_start
#define hn_wait td_wait
#define hn_cancel td_cancel
#define hn_release td_release
#define hn_abandon td_abandon
#define hn_error td_error
#define hn_json td_json
#define hn_bytes td_bytes
#define hn_tell td_tell
#define hn_http td_http
#define hn_response_free td_response_free
#define hn_http_bytes td_http_bytes
#define hn_http_bytes_via td_http_bytes_via
#define hn_write_all_fd td_write_all_fd
#define hn_http_stream_to_fd td_http_stream_to_fd
#define hn_http_full td_http_full
#define hn_http_full_via td_http_full_via
#define hn_http_full_err td_http_full_err
#define hn_http_full_via_err td_http_full_via_err
#define hn_http_stream_open td_http_stream_open
#define hn_http_stream_open_via td_http_stream_open_via
#define hn_http_stream_read td_http_stream_read
#define hn_http_stream_close td_http_stream_close
#define host_env_proxy td_env_proxy

#include "net.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

struct hn_call { int out; const char *error; };

static int stall_head, cancelled, abandoned, closed;

hn_call *td_start(const char *op, const char *json, size_t len, const void *b, size_t bl, int has) {
  (void)len; (void)b; (void)bl; (void)has;
  hn_call *c = calloc(1, sizeof *c);
  if (!c) return NULL;
  int head = strcmp(op, "stream.open") == 0;
  if (head && !stall_head) return c;
  if (strstr(json, "\"timeoutMs\":")) c->error = head ? "no answer within 200 ms" : "nothing more came within 200 ms";
  else c->out = 1;
  return c;
}
int td_wait(hn_call *const *cs, int n, int wake, int64_t deadline_ms) {
  (void)n; (void)wake;
  if (!cs[0]->out) return 0;
  return deadline_ms > 0 ? HN_TIMEOUT : HN_FAILED;
}
void td_cancel(hn_call *c) { (void)c; ++cancelled; }
void td_release(hn_call *c) { free(c); }
void td_abandon(hn_call *c) { ++abandoned; free(c); }
const char *td_error(const hn_call *c) { return c->error; }
const char *td_json(const hn_call *c, size_t *len) {
  (void)c;
  static const char j[] = "{\"id\":7,\"status\":200,\"headers\":[]}";
  *len = sizeof j - 1;
  return j;
}
const uint8_t *td_bytes(const hn_call *c, size_t *len) { (void)c; *len = 0; return NULL; }
void td_tell(const char *op, const char *json) { (void)json; closed += strcmp(op, "stream.close") == 0; }

#include "http.c"

// What a caller hears of 200 ms gone by in `which` (0: an answer's head, 1: its body, 2: a stream's head, 3: a
// stream's next piece): "<words>|<calls cancelled>|<calls abandoned>|<streams closed>|<the piece's kind>".
void hn_http_deadline_said(int32_t which, char *out, int32_t cap);
void hn_http_deadline_said(int32_t which, char *out, int32_t cap) {
  stall_head = which == 0 || which == 2;
  cancelled = abandoned = closed = 0;
  char err[256] = "";
  int32_t status = 0, a = 0, b = 0, kind = 0;
  if (which < 2) {
    free(hn_http_full_err("GET", "http://127.0.0.1:9/", "", NULL, 0, -1, 200, 1024, &status, &a, &b, err, sizeof err));
  } else if (which == 2) {
    (void)hn_http_stream_open("GET", "http://127.0.0.1:9/", "", -1, 200, &status, err, sizeof err);
  } else {
    free(hn_http_stream_read(7, -1, 200, &kind, &a, err, sizeof err));
  }
  snprintf(out, (size_t)cap, "%s|%d|%d|%d|%d", err, cancelled, abandoned, closed, (int)kind);
}
