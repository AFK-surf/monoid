#include <stdint.h>

// The synchronous shell pump reads a monotonic clock for its bounded wait.
int64_t bsh_now(void) {
    static int64_t tick;
    return ++tick;
}
