// handover_local.h checked (cc -std=c11 -I../../../native handover_local_test.c): whose app is beside whose, and that what
// is written reads back as it was.
#include <assert.h>

#include "handover_local.h"
#include "mini_json.h"

static void same(const char *a, const char *b) { assert(a && b && !strcmp(a, b)); }

int main(void) {
  same(sf_handover_beside("fail.still.desktop"), "build.monoid.desktop");
  same(sf_handover_beside("build.monoid.desktop"), "fail.still.desktop");
  same(sf_handover_beside("fail.still.desktop.beta"), "build.monoid.desktop.beta");
  same(sf_handover_beside("build.monoid.desktop.beta"), "fail.still.desktop.beta");
  const char *none[] = {"", "fail.still.mbui", "fail.still.helper", "fail.still.desktop.bet", "build.monoid.desktop.beta2", NULL};
  for (size_t i = 0; none[i]; i++) assert(!sf_handover_beside(none[i]) && !sf_handover_gives(none[i]));
  assert(!sf_handover_beside(NULL) && !sf_handover_gives(NULL));
  assert(sf_handover_gives("fail.still.desktop") && sf_handover_gives("fail.still.desktop.beta"));
  assert(!sf_handover_gives("build.monoid.desktop") && !sf_handover_gives("build.monoid.desktop.beta"));

  // (a request is JSON in JSON; what stands in it cannot add a field of its own)
  const char *odd = "{\"a\":\"x\\\"\"}\n\t\x01 \xe8\x81\x8a\",\"event\":\"done";
  const char *kv[] = {"event", "request", "key", "7", "request", odd, NULL};
  char out[256];
  size_t n = sf_handover_object(out, sizeof out, kv);
  assert(n == strlen(out) && !strchr(out, '\n'));
  const char *p = out;
  jv v = {0};
  assert(jparse(&p, &v, 0) && !*p && v.n == 3);
  same(jtext(&v, "event"), "request");
  same(jtext(&v, "key"), "7");
  same(jtext(&v, "request"), odd);
  jv_free(&v);

  const char *empty[] = {NULL};
  assert(sf_handover_object(out, sizeof out, empty) == 2);
  same(out, "{}");
  // (never a cut line)
  for (size_t cap = 0; cap <= n; cap++) assert(sf_handover_object(out, cap, kv) == 0);
  assert(sf_handover_object(out, n + 1, kv) == n);
  puts("handover_local_test: ok");
  return 0;
}
