#ifndef PION_CORE_OFFCPU_H
#define PION_CORE_OFFCPU_H

#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif

#include <limits.h>
#include <stddef.h>
#include <stdint.h>
#include <time.h>

#if defined(__linux__)
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <sys/resource.h>
#include <sys/syscall.h>
#include <unistd.h>
#endif

#define PION_CORE_NICE_UNKNOWN 1000

// Parses Linux `/proc/.../schedstat` (`run_ns wait_ns pcount`, whitespace-separated
// unsigned 64-bit decimal integers; no NUL terminator required).
// Returns `-1` on malformed input, overflow, or `pcount == 0` (disabled/unknown:
// Linux >= 4.6 can keep the file readable with `wait_ns == 0` and `pcount == 0`
// when `kernel.sched_schedstats == 0`).
// Otherwise returns `wait_ns / 1000`, clamped to `INT64_MAX`.
static inline int64_t pion_core_parse_schedstat_wait_us(const char *buf, size_t len) {
    if (buf == NULL || len == 0) {
        return -1;
    }
    size_t i = 0;
    while (i < len && (buf[i] == ' ' || buf[i] == '\t')) {
        i++;
    }
    uint64_t vals[3] = {0ULL, 0ULL, 0ULL};
    for (int field = 0; field < 3; field++) {
        uint64_t v = 0ULL;
        size_t digits = 0;
        while (i < len && buf[i] >= '0' && buf[i] <= '9') {
            uint64_t d = (uint64_t)(buf[i] - '0');
            if (v > (UINT64_MAX - d) / 10ULL) {
                return -1;
            }
            v = v * 10ULL + d;
            digits++;
            i++;
        }
        if (digits == 0) {
            return -1;
        }
        vals[field] = v;
        if (field < 2) {
            size_t ws = 0;
            while (i < len && (buf[i] == ' ' || buf[i] == '\t')) {
                ws++;
                i++;
            }
            if (ws == 0) {
                return -1;
            }
        }
    }
    while (i < len && (buf[i] == ' ' || buf[i] == '\t' || buf[i] == '\r' || buf[i] == '\n')) {
        i++;
    }
    if (i != len) {
        return -1;
    }
    if (vals[2] == 0ULL) {
        return -1;
    }
    uint64_t wait_us = vals[1] / 1000ULL;
    if (wait_us > (uint64_t)INT64_MAX) {
        return INT64_MAX;
    }
    return (int64_t)wait_us;
}

// Calling thread's minor and major page faults, packed as
// `(minflt & 0x7FFFFFFF) << 31 | (majflt & 0x7FFFFFFF)`; `-1` where unavailable.
static inline int64_t pion_core_offcpu_faults_raw(void) {
#if defined(__linux__) && defined(RUSAGE_THREAD)
    struct rusage ru;
    if (getrusage(RUSAGE_THREAD, &ru) != 0) {
        return -1;
    }
    return (int64_t)((((uint64_t)ru.ru_minflt & 0x7FFFFFFFULL) << 31) |
                     ((uint64_t)ru.ru_majflt & 0x7FFFFFFFULL));
#else
    return -1;
#endif
}

#if defined(__linux__)
// Per-thread cached schedstat fd encoding:
//   0 / NULL  = uninitialized
//   1         = permanent open-failure sentinel
//   fd + 2    = open read-only fd closed on thread exit
static pthread_once_t g_pion_core_schedstat_once = PTHREAD_ONCE_INIT;
static pthread_key_t g_pion_core_schedstat_key;
static int g_pion_core_schedstat_key_ok = 0;

static void pion_core_schedstat_close_fd(void *ptr) {
    intptr_t v = (intptr_t)ptr;
    if (v >= 2) {
        (void)close((int)(v - 2));
    }
}

static void pion_core_schedstat_init_key(void) {
    if (pthread_key_create(&g_pion_core_schedstat_key, pion_core_schedstat_close_fd) == 0) {
        g_pion_core_schedstat_key_ok = 1;
    }
}
#endif

// Calling thread's cumulative run-queue wait time in microseconds from Linux
// `/proc/thread-self/schedstat` (fallback `/proc/self/task/<tid>/schedstat`);
// `-1` where unavailable or disabled.
static inline int64_t pion_core_offcpu_sched_wait_us_raw(void) {
#if defined(__linux__)
    if (pthread_once(&g_pion_core_schedstat_once, pion_core_schedstat_init_key) != 0 ||
        !g_pion_core_schedstat_key_ok) {
        return -1;
    }
    int fd = -1;
    intptr_t cached = (intptr_t)pthread_getspecific(g_pion_core_schedstat_key);
    if (cached == 1) {
        return -1;
    }
    if (cached >= 2) {
        fd = (int)(cached - 2);
    } else {
        fd = open("/proc/thread-self/schedstat", O_RDONLY | O_CLOEXEC);
        if (fd < 0) {
            char path[64];
            int plen = snprintf(path, sizeof(path), "/proc/self/task/%ld/schedstat",
                                (long)syscall(SYS_gettid));
            if (plen > 0 && (size_t)plen < sizeof(path)) {
                fd = open(path, O_RDONLY | O_CLOEXEC);
            }
        }
        if (fd < 0) {
            (void)pthread_setspecific(g_pion_core_schedstat_key, (void *)(intptr_t)1);
            return -1;
        }
        if (pthread_setspecific(g_pion_core_schedstat_key, (void *)((intptr_t)fd + 2)) != 0) {
            (void)close(fd);
            return -1;
        }
    }
    char buf[128];
    ssize_t n = -1;
    for (int tries = 0; tries < 3; tries++) {
        n = pread(fd, buf, sizeof(buf) - 1, 0);
        if (n >= 0 || errno != EINTR) {
            break;
        }
    }
    if (n <= 0) {
        return -1;
    }
    return pion_core_parse_schedstat_wait_us(buf, (size_t)n);
#else
    return -1;
#endif
}

// Calling thread's POSIX nice value (`-20..19`); `PION_CORE_NICE_UNKNOWN` (`1000`)
// where unavailable.
static inline int32_t pion_core_offcpu_nice_raw(void) {
#if defined(__linux__)
    errno = 0;
    int p = getpriority(PRIO_PROCESS, 0);
    if ((p == -1 && errno != 0) || p < -20 || p > 19) {
        return PION_CORE_NICE_UNKNOWN;
    }
    return (int32_t)p;
#else
    return PION_CORE_NICE_UNKNOWN;
#endif
}

// CPU time of all the process's threads in microseconds; `-1` where unavailable.
static inline int64_t pion_core_offcpu_process_cpu_us_raw(void) {
#if !defined(_WIN32) && defined(CLOCK_PROCESS_CPUTIME_ID)
    struct timespec ts;
    if (clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &ts) == 0) {
        return (int64_t)ts.tv_sec * 1000000LL + (int64_t)(ts.tv_nsec / 1000L);
    }
#endif
    return -1;
}

// Returns `(to - from)` in microseconds with explicit cross-second borrow on signed 64-bit
// components, clamping negative differences (for example preemption between two clock reads) to `0`.
static inline int64_t pion_core_offcpu_diff_us(struct timespec from, struct timespec to) {
    int64_t sec = (int64_t)to.tv_sec - (int64_t)from.tv_sec;
    int64_t nsec = (int64_t)to.tv_nsec - (int64_t)from.tv_nsec;
    if (nsec < 0) {
        sec -= 1;
        nsec += 1000000000LL;
    }
    if (sec < 0) {
        return 0;
    }
    return sec * 1000000LL + nsec / 1000LL;
}

// How long the machine has been suspended since it started, in microseconds; `-1` where unavailable.
// Linux: `CLOCK_BOOTTIME` advances while suspended and `CLOCK_MONOTONIC` pauses.
// Apple: `CLOCK_MONOTONIC_RAW` advances while suspended and `CLOCK_UPTIME_RAW` pauses; both share the
// same raw mach timebase (never subtract NTP-adjusted `CLOCK_MONOTONIC` from `CLOCK_UPTIME_RAW`).
static inline int64_t pion_core_offcpu_asleep_us_raw(void) {
#if defined(__linux__) && defined(CLOCK_BOOTTIME)
    struct timespec mono, boot;
    if (clock_gettime(CLOCK_MONOTONIC, &mono) == 0 && clock_gettime(CLOCK_BOOTTIME, &boot) == 0) {
        return pion_core_offcpu_diff_us(mono, boot);
    }
#elif defined(__APPLE__) && defined(CLOCK_UPTIME_RAW) && defined(CLOCK_MONOTONIC_RAW)
    struct timespec uptime, mono_raw;
    if (clock_gettime(CLOCK_UPTIME_RAW, &uptime) == 0 &&
        clock_gettime(CLOCK_MONOTONIC_RAW, &mono_raw) == 0) {
        return pion_core_offcpu_diff_us(uptime, mono_raw);
    }
#endif
    return -1;
}

#endif
