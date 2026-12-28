#if !defined(_WIN32) && !defined(__APPLE__) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 199309L
#endif
#include <stdint.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#elif defined(__APPLE__)
#include <mach/mach_time.h>
#else
#include <time.h>
#endif

// Independent capture-clock reference for host_connects unit tests (not linked into production).
int64_t hc_test_capture_clock_us(void) {
#ifdef _WIN32
  LARGE_INTEGER freq, qpc;
  if (!QueryPerformanceFrequency(&freq) || freq.QuadPart <= 0 ||
      !QueryPerformanceCounter(&qpc) || qpc.QuadPart < 0) {
    return 0;
  }
  return (qpc.QuadPart / freq.QuadPart) * 1000000LL +
         ((qpc.QuadPart % freq.QuadPart) * 1000000LL) / freq.QuadPart;
#elif defined(__APPLE__)
  mach_timebase_info_data_t tb;
  if (mach_timebase_info(&tb) != KERN_SUCCESS || tb.denom == 0) return 0;
  uint64_t t = mach_absolute_time();
  uint64_t ns = (t / tb.denom) * tb.numer + ((t % tb.denom) * tb.numer) / tb.denom;
  return (int64_t)(ns / 1000ULL);
#else
  struct timespec ts;
  if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
  return (int64_t)ts.tv_sec * 1000000LL + (int64_t)(ts.tv_nsec / 1000L);
#endif
}
