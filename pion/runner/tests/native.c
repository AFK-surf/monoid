#include "../packages/stillfail_runner/native/runner.h"
#include "../../station/packages/host_shim/native/job_memory_fence.h"
#include <assert.h>

int vt_capture(void);
uint8_t *vt_data(void);
static void check_screen(const char *text, const char *want, const char *absent) {
  assert(vt_start(20, 4) == 0);
  vt_write((const uint8_t *)text, strlen(text));
  int n = vt_capture();
  assert(n > 0);
  uint8_t *copy = malloc(n + 1);
  assert(copy);
  memcpy(copy, vt_data(), n);
  copy[n] = 0;
  assert(strstr((char *)copy, want));
  if (absent)
    assert(!strstr((char *)copy, absent));
  vt_drop();
  assert(vt_start(20, 4) == 0);
  vt_write(copy, n);
  assert(vt_capture() == n);
  assert(!memcmp(copy, vt_data(), n));
  assert(!vt_resize(30, 6));
  assert(vt_capture() > 0);
  free(copy);
  vt_drop();
  vt_drop();
}
int main(void) {
  assert(vt_capture() < 0);
  assert(vt_start(0, 1) < 0);
  check_screen("one\r\n\033[31mtwo\033[0m", "two", NULL);
  check_screen("shell\r\n\033[?1049h\033[HFULL", "FULL", "shell");
  const uint64_t gib = 1ULL << 30;
  assert(sf_job_memory_limit(0, "1") == 0);
  assert(sf_job_memory_limit(gib, NULL) == gib / 2);
  assert(sf_job_memory_limit(16 * gib, "?") == 12 * gib);
  assert(sf_job_memory_limit(16 * gib, "0") == 0);
  assert(sf_job_memory_limit(16 * gib, "268435456") == 268435456);
  assert(sf_job_memory_limit(16 * gib, "18446744073709551615") == 15 * gib);
  assert(sf_job_memory_limit(16 * gib, "18446744073709551616") == 12 * gib);
  return 0;
}
