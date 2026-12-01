/* Native link hooks for `pion/app/packages/stillfail`.
 * Defaults `core_linked()` to 0 for headless tests; `stillfail_host` calls
 * `pion_stillfail_set_core_linked(1)` once `pion/client-core` is attached.
 */
#include <stdint.h>

static int64_t g_core_linked = 0;

void pion_stillfail_set_core_linked(int64_t linked) {
    g_core_linked = linked != 0 ? 1 : 0;
}

int64_t pion_stillfail_core_linked(void) {
    return g_core_linked;
}

int64_t pion_stillfail_tell(
    const void *what,
    int64_t what_len,
    const void *a,
    int64_t a_len,
    const void *b,
    int64_t b_len,
    int64_t n,
    int64_t m) {
    (void)what;
    (void)what_len;
    (void)a;
    (void)a_len;
    (void)b;
    (void)b_len;
    (void)n;
    (void)m;
    return 0;
}
