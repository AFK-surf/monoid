// Linux: link core_runtime_bridge.c with -ffunction-sections -Wl,--gc-sections,--wrap=getrusage.
#define _GNU_SOURCE
#include <assert.h>
#include <stdint.h>
#include <sys/resource.h>

extern int64_t pion_core_open_sample(int64_t *out);
static int calls;

int __wrap_getrusage(int who, struct rusage *ru) {
    assert(who == RUSAGE_THREAD);
    if (++calls > 1) return -1;
    *ru = (struct rusage){.ru_nvcsw = 17, .ru_nivcsw = 23, .ru_majflt = 31, .ru_inblock = 43};
    return 0;
}

int main(void) {
    int64_t out[5];
    int64_t thread = pion_core_open_sample(out);
    assert(thread != 0 && calls == 1);
    assert(out[1] == 17 && out[2] == 23 && out[3] == 31 && out[4] == 43);
    assert(pion_core_open_sample(out) == thread && calls == 2);
    for (int i = 1; i < 5; i++) assert(out[i] == -1);
    return 0;
}
