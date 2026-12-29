// Standalone C11 unit test, Linux kernel verification, thread-exit fd leak check,
// and microbenchmark for `core_offcpu.h`.
// Build & run:
//   cc -std=c11 -O2 -Wall -Wextra -Werror -fsanitize=address,undefined -I<native> <native>/core_runtime_offcpu_test.c -lpthread -o offcpu_test && ./offcpu_test

#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif

#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#if defined(__linux__)
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <time.h>
#include <unistd.h>
#endif

#include "core_offcpu.h"

static int64_t parse_lit(const char *s) {
    return pion_core_parse_schedstat_wait_us(s, strlen(s));
}

static void test_parser(void) {
    // Valid cases.
    assert(parse_lit("1000 2500 3\n") == 2);
    assert(parse_lit("1000 2999 3\n") == 2);
    assert(parse_lit("1000 999 1\n") == 0);
    assert(parse_lit("5000 0 1\n") == 0);
    assert(parse_lit(" \t 10   4000\t7 \r\n") == 4);
    assert(parse_lit("1 2000 3") == 2);
    assert(parse_lit("18446744073709551615 18446744073709551000 1\n") == 18446744073709551LL);
    assert(parse_lit("0 1000 18446744073709551615\n") == 1);

    // Non-NUL-terminated slice (trailing garbage past len must be ignored).
    const char raw[] = "42 7500 9XXXX";
    assert(pion_core_parse_schedstat_wait_us(raw, 9) == 7);

    // Anti-fake-zero: pcount == 0 must return -1.
    assert(parse_lit("0 0 0\n") == -1);
    assert(parse_lit("12345 0 0\n") == -1);
    assert(parse_lit("12345 6789 0\n") == -1);

    // Malformed / boundary / overflow inputs must return -1.
    assert(pion_core_parse_schedstat_wait_us(NULL, 0) == -1);
    assert(pion_core_parse_schedstat_wait_us(NULL, 10) == -1);
    assert(parse_lit("") == -1);
    assert(parse_lit("   \t\n") == -1);
    assert(parse_lit("123\n") == -1);
    assert(parse_lit("123 456\n") == -1);
    assert(parse_lit("-1 2000 3\n") == -1);
    assert(parse_lit("1 -2000 3\n") == -1);
    assert(parse_lit("1 2000 -3\n") == -1);
    assert(parse_lit("+1 2000 3\n") == -1);
    assert(parse_lit("1 2a 3\n") == -1);
    assert(parse_lit("a 2 3\n") == -1);
    assert(parse_lit("1 2 3x\n") == -1);
    assert(parse_lit("1 2 3 4\n") == -1);
    assert(parse_lit("1 2 3 extra\n") == -1);
    assert(parse_lit("\n1 2000 3\n") == -1);
    assert(parse_lit("1\n2000 3\n") == -1);
    assert(parse_lit("18446744073709551616 0 1\n") == -1);
    assert(parse_lit("0 18446744073709551616 1\n") == -1);
    assert(parse_lit("0 0 18446744073709551616\n") == -1);

    // Embedded NUL before len must return -1.
    const char with_nul[] = "1 2000 3\0 4";
    assert(pion_core_parse_schedstat_wait_us(with_nul, sizeof(with_nul) - 1) == -1);

    printf("parser: OK\n");
}

static void test_asleep_diff(void) {
    assert(pion_core_offcpu_diff_us((struct timespec){10, 123456}, (struct timespec){10, 123456}) == 0);
    assert(pion_core_offcpu_diff_us((struct timespec){5, 100}, (struct timespec){5, 900}) == 0);
    assert(pion_core_offcpu_diff_us((struct timespec){5, 100}, (struct timespec){5, 1100}) == 1);
    // Cross-second borrow.
    assert(pion_core_offcpu_diff_us((struct timespec){10, 500000}, (struct timespec){11, 499000}) == 999999);
    assert(pion_core_offcpu_diff_us((struct timespec){10, 999999999}, (struct timespec){11, 0}) == 0);
    assert(pion_core_offcpu_diff_us((struct timespec){10, 800000000}, (struct timespec){12, 300000000}) == 1500000);
    // Negative rollback clamped to 0 (same second and across second boundary).
    assert(pion_core_offcpu_diff_us((struct timespec){10, 5000}, (struct timespec){10, 4000}) == 0);
    assert(pion_core_offcpu_diff_us((struct timespec){10, 0}, (struct timespec){9, 999999999}) == 0);
    // Large sleep delta (24h + 123.456 ms).
    assert(pion_core_offcpu_diff_us((struct timespec){10, 0}, (struct timespec){86410, 123456000}) == 86400123456LL);
    printf("asleep_diff: OK\n");
}

#if defined(__linux__)
static int count_open_fds(void) {
    DIR *d = opendir("/proc/self/fd");
    assert(d != NULL);
    int n = 0;
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL) {
        if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) {
            continue;
        }
        n++;
    }
    assert(closedir(d) == 0);
    return n;
}

static int64_t read_proc_schedstat_direct(int *out_pcount_nonzero) {
    int fd = open("/proc/thread-self/schedstat", O_RDONLY | O_CLOEXEC);
    assert(fd >= 0);
    char buf[128];
    ssize_t n = pread(fd, buf, sizeof(buf) - 1, 0);
    assert(close(fd) == 0);
    assert(n > 0);
    buf[n] = '\0';
    unsigned long long r = 0, w = 0, p = 0;
    assert(sscanf(buf, "%llu %llu %llu", &r, &w, &p) == 3);
    *out_pcount_nonzero = (p > 0ULL) ? 1 : 0;
    return pion_core_parse_schedstat_wait_us(buf, (size_t)n);
}

static uint64_t mono_ns(void) {
    struct timespec ts;
    assert(clock_gettime(CLOCK_MONOTONIC, &ts) == 0);
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

static void *worker_touch_schedstat(void *arg) {
    int64_t *out = (int64_t *)arg;
    int64_t v1 = pion_core_offcpu_sched_wait_us_raw();
    int64_t v2 = pion_core_offcpu_sched_wait_us_raw();
    if (v1 >= 0) {
        assert(v2 >= v1);
    }
    *out = v2;
    return NULL;
}

// Runs until this thread's own CPU clock has moved 2 ms, and says by how much it did.
static void *worker_burn_cpu(void *arg) {
    struct timespec from, now;
    assert(clock_gettime(CLOCK_THREAD_CPUTIME_ID, &from) == 0);
    int64_t us;
    do {
        assert(clock_gettime(CLOCK_THREAD_CPUTIME_ID, &now) == 0);
        us = (int64_t)(now.tv_sec - from.tv_sec) * 1000000LL + (now.tv_nsec - from.tv_nsec) / 1000L;
    } while (us < 2000);
    *(int64_t *)arg = us;
    return NULL;
}

static void test_linux_runtime(void) {
    // 1. Page faults test: mmap anonymous pages and touch each page.
    int64_t f0 = pion_core_offcpu_faults_raw();
    assert(f0 >= 0);
    long page_sz = sysconf(_SC_PAGESIZE);
    assert(page_sz > 0);
    size_t len = (size_t)page_sz * 512u;
    void *mem = mmap(NULL, len, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    assert(mem != MAP_FAILED);
    volatile unsigned char *p = (volatile unsigned char *)mem;
    for (size_t off = 0; off < len; off += (size_t)page_sz) {
        p[off] = (unsigned char)(off & 0xFFu);
    }
    int64_t f1 = pion_core_offcpu_faults_raw();
    assert(munmap(mem, len) == 0);
    assert(f1 >= 0);
    uint64_t mask = 0x7FFFFFFFULL;
    uint64_t min_delta = (((uint64_t)f1 >> 31) - ((uint64_t)f0 >> 31)) & mask;
    uint64_t maj_delta = (((uint64_t)f1 & mask) - ((uint64_t)f0 & mask)) & mask;
    assert(min_delta > 0ULL);
    printf("faults: OK (minflt_delta=%llu, majflt_delta=%llu)\n",
           (unsigned long long)min_delta, (unsigned long long)maj_delta);

    // 2. Nice value matches getpriority(PRIO_PROCESS, 0).
    errno = 0;
    int expected_nice = getpriority(PRIO_PROCESS, 0);
    assert(!(expected_nice == -1 && errno != 0));
    int32_t got_nice = pion_core_offcpu_nice_raw();
    assert(got_nice >= -20 && got_nice <= 19);
    assert(got_nice == expected_nice);
    printf("nice: OK (nice=%d)\n", (int)got_nice);

    // 3. Thread-exit fd reclamation test (warm main thread first so main's cached fd
    //    is present in both snapshots; 8 worker threads must leave 0 extra open fds).
    int pcount_nz = 0;
    int64_t direct0 = read_proc_schedstat_direct(&pcount_nz);
    int64_t s0 = pion_core_offcpu_sched_wait_us_raw();
    if (!pcount_nz) {
        assert(direct0 == -1);
        assert(s0 == -1);
    } else {
        assert(direct0 >= 0);
        assert(s0 >= direct0);
        int64_t s1 = pion_core_offcpu_sched_wait_us_raw();
        assert(s1 >= s0);
    }

    int fds_before = count_open_fds();
    pthread_t threads[8];
    int64_t results[8];
    for (int i = 0; i < 8; i++) {
        results[i] = -2;
        assert(pthread_create(&threads[i], NULL, worker_touch_schedstat, &results[i]) == 0);
    }
    for (int i = 0; i < 8; i++) {
        assert(pthread_join(threads[i], NULL) == 0);
        assert(results[i] >= -1);
    }
    int fds_after = count_open_fds();
    assert(fds_after == fds_before);
    printf("schedstat_fd_reclaim: OK (threads=8, fds_before=%d, fds_after=%d, pcount_nz=%d, s0=%lld)\n",
           fds_before, fds_after, pcount_nz, (long long)s0);

    // 4. The process's CPU time takes in another thread's; the machine's suspended time is known and never negative.
    int64_t c0 = pion_core_offcpu_process_cpu_us_raw();
    assert(c0 >= 0);
    int64_t burnt = 0;
    pthread_t burner;
    assert(pthread_create(&burner, NULL, worker_burn_cpu, &burnt) == 0);
    assert(pthread_join(burner, NULL) == 0);
    int64_t c1 = pion_core_offcpu_process_cpu_us_raw();
    assert(burnt > 0 && c1 - c0 >= burnt - 1);
    assert(pion_core_offcpu_asleep_us_raw() >= 0);
    printf("process_cpu: OK\nasleep: OK\n");

    // 5. Microbenchmark: 10,000 calls, printed only (a time depends on the machine).
    const int iters = 10000;
    volatile int64_t sink = 0;
    uint64_t t0 = mono_ns();
    for (int i = 0; i < iters; i++) {
        sink += pion_core_offcpu_sched_wait_us_raw();
    }
    uint64_t t1 = mono_ns();
    double sched_us = (double)(t1 - t0) / (double)iters / 1000.0;

    uint64_t tf0 = mono_ns();
    for (int i = 0; i < iters; i++) {
        sink += pion_core_offcpu_faults_raw();
    }
    uint64_t tf1 = mono_ns();
    double faults_us = (double)(tf1 - tf0) / (double)iters / 1000.0;

    uint64_t tn0 = mono_ns();
    for (int i = 0; i < iters; i++) {
        sink += pion_core_offcpu_nice_raw();
    }
    uint64_t tn1 = mono_ns();
    double nice_us = (double)(tn1 - tn0) / (double)iters / 1000.0;

    uint64_t tc0 = mono_ns();
    for (int i = 0; i < iters; i++) {
        sink += pion_core_offcpu_process_cpu_us_raw();
    }
    uint64_t tc1 = mono_ns();
    double process_us = (double)(tc1 - tc0) / (double)iters / 1000.0;

    uint64_t ta0 = mono_ns();
    for (int i = 0; i < iters; i++) {
        sink += pion_core_offcpu_asleep_us_raw();
    }
    uint64_t ta1 = mono_ns();
    double asleep_us = (double)(ta1 - ta0) / (double)iters / 1000.0;
    (void)sink;

    printf("bench: OK (iters=%d, sched_wait=%.3f us/call, faults=%.3f us/call, nice=%.3f us/call, "
           "process_cpu=%.3f us/call, asleep=%.3f us/call)\n",
           iters, sched_us, faults_us, nice_us, process_us, asleep_us);
}
#endif

#if defined(__APPLE__)
static void test_apple_runtime(void) {
    assert(pion_core_offcpu_faults_raw() == -1);
    assert(pion_core_offcpu_sched_wait_us_raw() == -1);
    assert(pion_core_offcpu_nice_raw() == PION_CORE_NICE_UNKNOWN);
    int64_t cpu_us = pion_core_offcpu_process_cpu_us_raw();
    assert(cpu_us >= 0);
#if defined(CLOCK_UPTIME_RAW) && defined(CLOCK_MONOTONIC_RAW)
    int64_t a0 = pion_core_offcpu_asleep_us_raw();
    assert(a0 >= 0);
    printf("apple_runtime: OK (asleep_us=%lld, process_cpu_us=%lld)\n",
           (long long)a0, (long long)cpu_us);
#else
    assert(pion_core_offcpu_asleep_us_raw() == -1);
    printf("apple_runtime: OK (asleep_unavailable, process_cpu_us=%lld)\n", (long long)cpu_us);
#endif
}
#endif

int main(void) {
    test_parser();
    test_asleep_diff();
#if defined(__linux__)
    test_linux_runtime();
#elif defined(__APPLE__)
    test_apple_runtime();
#else
    assert(pion_core_offcpu_faults_raw() == -1);
    assert(pion_core_offcpu_sched_wait_us_raw() == -1);
    assert(pion_core_offcpu_nice_raw() == PION_CORE_NICE_UNKNOWN);
    assert(pion_core_offcpu_asleep_us_raw() == -1);
    printf("non_linux_stubs: OK\n");
#endif
    printf("core_runtime_offcpu_test: ALL OK\n");
    return 0;
}
