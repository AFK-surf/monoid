/* What a test driver's run allocated from a moment on (`pion_prof_reset`, linked when built `--profile=alloc`),
 * and a no-op stub when built without profiling. */
__attribute__((weak)) void pion_prof_reset(void) {}
