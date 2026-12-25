#ifndef PION_CORE_TURN_WATCH_H
#define PION_CORE_TURN_WATCH_H

// What stops a slow turn of the core's thread (Android). `core.held`'s counters say a turn was off the CPU, never what
// it waited for. A second thread looks at one that passes 50 ms: the thread's state and system call in `/proc`, its
// innermost frames (a signal to that thread alone), and the process's busiest other threads meanwhile.
//
// - A turn that ends sooner costs the core two atomic stores and a clock read, and a lock and a signal only where the
//   watcher had parked: it parks on a condition variable once no turn ran for `CTW_PARK_NS`, and wakes for nothing then.
// - The core never waits for the watcher: what is not ready as the turn ends goes unsaid.
// - The signal's handler takes no lock, allocates nothing and resolves no name: it copies registers and walks frame
//   pointers inside the thread's own stack. Names are looked up by the watcher.
// - Said of code: a library's file name, and an exported function or an offset in it. Never a path or an address.

#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

// The most `pion_core_turn_watch_take` writes, its NUL included.
#define CTW_SAID_MAX 512
#define CTW_FRAMES 12
#define CTW_LOOKS 6

// ── Pure parts (every platform's test runs them) ──

typedef struct {
    char comm[16];
    char state;
    uint64_t cpu_ticks;
} ctw_stat_t;

static inline int ctw_letter(char c) { return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z'); }

// Reads `/proc/.../stat` (`pid (comm) S ...`, utime and stime its 14th and 15th fields). The name may itself hold
// spaces and parentheses, so it ends at the last `)`. 0 where it is not of that form.
static inline int ctw_parse_stat(const char *buf, size_t len, ctw_stat_t *out) {
    size_t open = 0, close = len;
    while (open < len && buf[open] != '(') open++;
    while (close > open && buf[close - 1] != ')') close--;
    if (open >= len || close <= open + 1 || close + 2 >= len || buf[close] != ' ') return 0;
    size_t n = close - 1 - (open + 1);
    if (n > sizeof(out->comm) - 1) n = sizeof(out->comm) - 1;
    memcpy(out->comm, buf + open + 1, n);
    out->comm[n] = '\0';
    out->state = buf[close + 1];
    if (!ctw_letter(out->state)) return 0;
    size_t i = close + 2;
    uint64_t ticks = 0;
    for (int field = 4; field <= 15; field++) {
        while (i < len && buf[i] == ' ') i++;
        size_t from = i;
        uint64_t v = 0;
        for (; i < len && buf[i] != ' ' && buf[i] != '\n'; i++) {
            if (field >= 14) {
                if (buf[i] < '0' || buf[i] > '9') return 0;
                v = v * 10 + (uint64_t)(buf[i] - '0');
            }
        }
        if (i == from) return 0;
        ticks += v;
    }
    out->cpu_ticks = ticks;
    return 1;
}

// Appends to `out` (`cap`, kept NUL-terminated) as one piece: all of `s` or none of it.
static inline int ctw_put(char *out, size_t cap, size_t *n, const char *s) {
    size_t k = strlen(s);
    if (*n + k + 1 > cap) return 0;
    memcpy(out + *n, s, k + 1);
    *n += k;
    return 1;
}

// `s` as a word JSON holds without escapes, at most `cap - 1` long: what is not a letter, a digit or one of `._-:@+ `
// becomes `_`.
static inline void ctw_word(char *out, size_t cap, const char *s) {
    size_t i = 0;
    for (; s[i] != '\0' && i + 1 < cap; i++) {
        char c = s[i];
        int ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || strchr("._-:@+ ", c) != NULL;
        out[i] = ok ? c : '_';
    }
    out[i] = '\0';
}

// A frame as said: `<file>:<function>` where the library exports the function it is in, else `<file>+<offset>`; `?`
// where no library holds it (code made as it runs).
static inline void ctw_frame_word(char *out, size_t cap, const char *path, const char *name, uint64_t offset) {
    if (path == NULL || path[0] == '\0') {
        snprintf(out, cap, "?");
        return;
    }
    const char *slash = strrchr(path, '/');
    char file[33], fn[33];
    ctw_word(file, sizeof(file), slash != NULL ? slash + 1 : path);
    if (name != NULL && name[0] != '\0') {
        ctw_word(fn, sizeof(fn), name);
        snprintf(out, cap, "%s:%s", file, fn);
    } else {
        snprintf(out, cap, "%s+%llx", file, (unsigned long long)offset);
    }
}

// Follows frame records (`[fp] = caller's fp`, `[fp + 1] = return address`) from `fp`, reading only inside `[lo, hi)`,
// each further out than the one before. Returns how many return addresses it wrote. Safe in a signal handler.
#if defined(__has_attribute)
#if __has_attribute(no_sanitize)
__attribute__((no_sanitize("address", "undefined")))
#endif
#endif
static inline int ctw_walk(uintptr_t fp, uintptr_t lo, uintptr_t hi, uintptr_t *out, int most) {
    int n = 0;
    while (n < most && fp >= lo && fp < hi && hi - fp >= 2 * sizeof(uintptr_t) && fp % sizeof(uintptr_t) == 0) {
        uintptr_t next = ((const uintptr_t *)fp)[0];
        uintptr_t ret = ((const uintptr_t *)fp)[1];
#if defined(__aarch64__)
        // (a signed return address without its signature; nothing on a CPU that signs none)
        register uintptr_t x30 __asm__("x30") = ret;
        __asm__("hint #7" : "+r"(x30));
        ret = x30;
#endif
        if (ret == 0) break;
        out[n++] = ret;
        if (next <= fp) break;
        fp = next;
    }
    return n;
}

// One look at the turn: when it was taken, how late the watcher itself was, and how the thread stood.
typedef struct {
    int at_ms;
    int late_ms;
    char state;
} ctw_look_t;

typedef struct {
    char comm[16];
    char state;
    int ms;
} ctw_busy_t;

typedef struct {
    ctw_look_t looks[CTW_LOOKS];
    int n;
    // The look that found the thread stopped the longest: how long its signal waited for the thread to run again, what
    // the kernel said it waited in, and its frames. `lag_ms` -1: it never answered.
    int lag_ms;
    long sys; // -1: in no system call (a page fault); -2: unknown, or running
    char wchan[32];
    char frames[CTW_FRAMES][72];
    int frames_n;
    ctw_busy_t busy[2];
    int busy_n;
    int busy_window_ms;
} ctw_report_t;

// `r` as one JSON object under `CTW_SAID_MAX` bytes: frames are left out from the outermost where they do not fit.
static inline size_t ctw_said(const ctw_report_t *r, char *out, size_t cap) {
    char piece[128];
    size_t n = 0;
    if (cap == 0) return 0;
    out[0] = '\0';
    if (r->n <= 0) return 0;
    // (room kept for what closes it)
    size_t room = cap - (cap > 3 ? 3 : 0);
    int late = 0;
    ctw_put(out, room, &n, "{\"at\":[");
    for (int i = 0; i < r->n; i++) {
        snprintf(piece, sizeof(piece), "%s%d", i > 0 ? "," : "", r->looks[i].at_ms);
        ctw_put(out, room, &n, piece);
        if (r->looks[i].late_ms > late) late = r->looks[i].late_ms;
    }
    ctw_put(out, room, &n, "],\"st\":\"");
    for (int i = 0; i < r->n; i++) {
        char st[2] = {ctw_letter(r->looks[i].state) ? r->looks[i].state : '?', '\0'};
        ctw_put(out, room, &n, st);
    }
    snprintf(piece, sizeof(piece), "\",\"late\":%d", late);
    ctw_put(out, room, &n, piece);
    if (r->lag_ms >= 0) {
        snprintf(piece, sizeof(piece), ",\"lag\":%d", r->lag_ms);
        ctw_put(out, room, &n, piece);
    }
    if (r->sys >= -1) {
        snprintf(piece, sizeof(piece), ",\"sys\":%ld", r->sys);
        ctw_put(out, room, &n, piece);
    }
    if (r->wchan[0] != '\0') {
        char w[32];
        ctw_word(w, sizeof(w), r->wchan);
        snprintf(piece, sizeof(piece), ",\"wchan\":\"%s\"", w);
        ctw_put(out, room, &n, piece);
    }
    if (r->busy_n > 0) {
        snprintf(piece, sizeof(piece), ",\"win\":%d,\"top\":[", r->busy_window_ms);
        ctw_put(out, room, &n, piece);
        for (int i = 0; i < r->busy_n; i++) {
            char w[16];
            ctw_word(w, sizeof(w), r->busy[i].comm);
            snprintf(piece, sizeof(piece), "%s[\"%s\",\"%c\",%d]", i > 0 ? "," : "", w,
                     ctw_letter(r->busy[i].state) ? r->busy[i].state : '?', r->busy[i].ms);
            ctw_put(out, room, &n, piece);
        }
        ctw_put(out, room, &n, "]");
    }
    if (r->frames_n > 0 && ctw_put(out, room, &n, ",\"pc\":[")) {
        for (int i = 0; i < r->frames_n; i++) {
            snprintf(piece, sizeof(piece), "%s\"%s\"", i > 0 ? "," : "", r->frames[i]);
            if (!ctw_put(out, room, &n, piece)) break;
        }
        ctw_put(out, cap, &n, "]");
    }
    ctw_put(out, cap, &n, "}");
    return n;
}

#define CTW_MS 1000000LL
// When a turn is looked at, from its start. A turn is told from 100 ms (`HELD_MS`, held.pion), so three looks fall
// before the shortest one told ends.
static const int64_t CTW_AT_NS[CTW_LOOKS] = {50 * CTW_MS, 70 * CTW_MS, 90 * CTW_MS, 150 * CTW_MS, 250 * CTW_MS, 450 * CTW_MS};
// The longest the watcher sleeps while it is up: a turn begun meanwhile is seen before its first look is due.
#define CTW_NAP_NS (50 * CTW_MS)
#define CTW_PARK_NS (250 * CTW_MS)

typedef struct {
    uint64_t seen;    // the `seq` the plan is about
    int64_t quiet_ns; // since when nothing new was seen
    int looks;        // looks due so far of `seen`'s turn
} ctw_plan_t;

typedef enum { CTW_NAP, CTW_LOOK, CTW_PARK } ctw_do_t;

// What the watcher does at `now`: `seq` is odd while a turn runs, `start` its beginning. CTW_NAP: sleep until
// `*until`. CTW_LOOK: look now (`p->looks` counts it, and any other already past: a watcher that was stopped itself
// looks once, not once for each), `*until` when it was due. CTW_PARK: sleep until a turn begins.
static inline ctw_do_t ctw_next(ctw_plan_t *p, uint64_t seq, int64_t start, int64_t now, int64_t *until) {
    if (seq != p->seen) {
        p->seen = seq;
        p->looks = 0;
        p->quiet_ns = now;
    }
    if ((seq & 1) != 0 && p->looks < CTW_LOOKS) {
        p->quiet_ns = now;
        int64_t due = start + CTW_AT_NS[p->looks];
        if (now >= due) {
            *until = due;
            while (p->looks < CTW_LOOKS && now >= start + CTW_AT_NS[p->looks]) p->looks++;
            return CTW_LOOK;
        }
        *until = due - now > CTW_NAP_NS ? now + CTW_NAP_NS : due;
        return CTW_NAP;
    }
    if (now - p->quiet_ns >= CTW_PARK_NS) return CTW_PARK;
    *until = now + CTW_NAP_NS;
    return CTW_NAP;
}

// ── The watcher ──

#if defined(__linux__) && (defined(__ANDROID__) || defined(PION_CORE_TURN_WATCH_TEST))

#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/futex.h>
#include <pthread.h>
#include <signal.h>
#include <stdlib.h>
#include <sys/syscall.h>
#include <time.h>
#include <ucontext.h>
#include <unistd.h>

#include "core_offcpu.h"

#define CTW_THREADS 256
#if !defined(CTW_ANSWER_NS)
#define CTW_ANSWER_NS (10000 * CTW_MS)
#endif

typedef struct {
    int tid;
    int64_t run_us;
} ctw_run_t;

static struct {
    // The core's side: `seq` odd while a turn runs, `start_ns` its beginning, `tid` and its stack the core's thread.
    uint64_t seq;
    int64_t start_ns;
    int tid;
    uintptr_t stack_lo, stack_hi;
    int parked;
    int state; // 0: not begun, 1: running, -1: cannot
    int sig;   // 0: none free, so no frames
    pthread_mutex_t lock;
    pthread_cond_t cond;
    // The handler's: it answers `asked` once, then says so in `answered`. `asked` only grows, so a signal delivered
    // late answers what is asked by then, or nothing. `taking` is held by the one handler writing the shot.
    uint32_t asked, answered;
    int taking;
    uint64_t shot_seq;
    int64_t shot_ns;
    uintptr_t shot[CTW_FRAMES];
    int shot_n;
    // What the watcher made last, and of which turn.
    pthread_mutex_t said_lock;
    uint64_t said_seq;
    size_t said_n;
    char said[CTW_SAID_MAX];
#if defined(PION_CORE_TURN_WATCH_TEST)
    uint32_t slices; // of the parking watcher's wait for an answer
#endif
} g_ctw = {.lock = PTHREAD_MUTEX_INITIALIZER, .cond = PTHREAD_COND_INITIALIZER, .said_lock = PTHREAD_MUTEX_INITIALIZER};

static int64_t ctw_now_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000000LL + ts.tv_nsec;
}

static int ctw_gettid(void) {
#if defined(__ANDROID__)
    return gettid(); // (kept by bionic: no system call)
#else
    return (int)syscall(SYS_gettid);
#endif
}

static void ctw_on_signal(int sig, siginfo_t *info, void *ctx) {
    (void)sig;
    (void)info;
    int kept = errno;
    int self = ctw_gettid();
    if (__atomic_exchange_n(&g_ctw.taking, 1, __ATOMIC_ACQUIRE) != 0) {
        errno = kept;
        return;
    }
    // The stack is this thread's where `tid` names it before and after: `ctw_adopt` takes the name away first, and one
    // of its bounds read here brings that with it.
    int named = __atomic_load_n(&g_ctw.tid, __ATOMIC_ACQUIRE) == self;
    uintptr_t stack_lo = __atomic_load_n(&g_ctw.stack_lo, __ATOMIC_ACQUIRE);
    uintptr_t stack_hi = __atomic_load_n(&g_ctw.stack_hi, __ATOMIC_ACQUIRE);
    uint32_t asked = __atomic_load_n(&g_ctw.asked, __ATOMIC_ACQUIRE);
    if (named && __atomic_load_n(&g_ctw.tid, __ATOMIC_ACQUIRE) == self &&
        asked != __atomic_load_n(&g_ctw.answered, __ATOMIC_RELAXED)) {
        const ucontext_t *uc = (const ucontext_t *)ctx;
        uintptr_t pc = 0, fp = 0, sp = 0, lr = 0;
#if defined(__aarch64__)
        pc = (uintptr_t)uc->uc_mcontext.pc;
        fp = (uintptr_t)uc->uc_mcontext.regs[29];
        lr = (uintptr_t)uc->uc_mcontext.regs[30];
        sp = (uintptr_t)uc->uc_mcontext.sp;
        register uintptr_t x30 __asm__("x30") = lr;
        __asm__("hint #7" : "+r"(x30));
        lr = x30;
#elif defined(__x86_64__)
        pc = (uintptr_t)uc->uc_mcontext.gregs[REG_RIP];
        fp = (uintptr_t)uc->uc_mcontext.gregs[REG_RBP];
        sp = (uintptr_t)uc->uc_mcontext.gregs[REG_RSP];
#else
        (void)uc;
#endif
        int n = 0;
        if (pc != 0) g_ctw.shot[n++] = pc;
        // (a leaf, such as a system call's stub, keeps no frame of its own: its caller is in the link register alone)
        if (lr != 0) g_ctw.shot[n++] = lr;
        uintptr_t lo = sp > stack_lo ? sp : stack_lo;
        int from = n;
        if (sp >= stack_lo && sp < stack_hi) {
            n += ctw_walk(fp, lo, stack_hi, g_ctw.shot + n, CTW_FRAMES - n);
        }
        if (lr != 0 && n > from && g_ctw.shot[from] == lr) {
            for (int i = from; i + 1 < n; i++) g_ctw.shot[i] = g_ctw.shot[i + 1];
            n--;
        }
        g_ctw.shot_n = n;
        g_ctw.shot_seq = __atomic_load_n(&g_ctw.seq, __ATOMIC_RELAXED);
        g_ctw.shot_ns = ctw_now_ns();
        __atomic_store_n(&g_ctw.answered, asked, __ATOMIC_RELEASE);
        (void)syscall(SYS_futex, &g_ctw.answered, FUTEX_WAKE_PRIVATE, 1, NULL, NULL, 0);
    }
    __atomic_store_n(&g_ctw.taking, 0, __ATOMIC_RELEASE);
    errno = kept;
}

// `/proc/self/task/<tid>/<name>`, NUL-terminated; its length, or 0 where it cannot be read.
static size_t ctw_read(int tid, const char *name, char *buf, size_t cap) {
    char path[64];
    snprintf(path, sizeof(path), "/proc/self/task/%d/%s", tid, name);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    ssize_t n;
    do {
        n = read(fd, buf, cap - 1);
    } while (n < 0 && errno == EINTR);
    (void)close(fd);
    if (n <= 0) return 0;
    buf[n] = '\0';
    return (size_t)n;
}

// The CPU time a thread has run, in µs: `schedstat`'s where the kernel keeps it, else `stat`'s ticks (10 ms each).
static int64_t ctw_run_us(int tid) {
    char buf[512];
    if (ctw_read(tid, "schedstat", buf, sizeof(buf)) > 0) {
        unsigned long long ns = strtoull(buf, NULL, 10);
        if (ns > 0) return (int64_t)(ns / 1000ULL);
    }
    ctw_stat_t st;
    size_t n = ctw_read(tid, "stat", buf, sizeof(buf));
    long hz = sysconf(_SC_CLK_TCK);
    if (n == 0 || hz <= 0 || !ctw_parse_stat(buf, n, &st)) return -1;
    return (int64_t)(st.cpu_ticks * 1000000ULL / (uint64_t)hz);
}

typedef struct {
    ctw_report_t r;
    uint64_t seq;
    // The signal on its way: to which thread, as which `asked`, the look it was sent by, and when.
    int waiting;
    int sent_tid;
    uint32_t want_asked;
    int64_t sent_ns;
    char sent_state;
    long sent_sys;
    char sent_wchan[32];
    int best; // how much the frames kept say: 0 none, 1 of a thread running, 2 of one stopped
    ctw_run_t runs[CTW_THREADS];
    int runs_n;
    int64_t runs_ns;
} ctw_watch_t;

// Only the watcher's. Static, so that a look allocates nothing of its own while the process is short of memory.
static ctw_watch_t g_ctw_w;

// The process's other threads: their CPU time as first seen in this turn, then the two that ran most since.
static void ctw_scan(ctw_watch_t *w, int core, int self, int64_t now) {
    DIR *d = opendir("/proc/self/task");
    if (d == NULL) return;
    int first = w->runs_n == 0;
    int top[2] = {0, 0};
    int64_t top_us[2] = {0, 0};
    struct dirent *e;
    while ((e = readdir(d)) != NULL) {
        int tid = atoi(e->d_name);
        if (tid <= 0 || tid == core || tid == self) continue;
        if (first && w->runs_n == CTW_THREADS) break;
        int64_t us = ctw_run_us(tid);
        if (us < 0) continue;
        if (first) {
            w->runs[w->runs_n].tid = tid;
            w->runs[w->runs_n++].run_us = us;
            continue;
        }
        // (one begun since ran all it has in this window)
        for (int i = 0; i < w->runs_n; i++) {
            if (w->runs[i].tid == tid) {
                us -= w->runs[i].run_us;
                break;
            }
        }
        if (us > top_us[0]) {
            top[1] = top[0];
            top_us[1] = top_us[0];
            top[0] = tid;
            top_us[0] = us;
        } else if (us > top_us[1]) {
            top[1] = tid;
            top_us[1] = us;
        }
    }
    (void)closedir(d);
    if (first) {
        w->runs_ns = now;
        return;
    }
    w->r.busy_n = 0;
    w->r.busy_window_ms = (int)((now - w->runs_ns) / CTW_MS);
    for (int i = 0; i < 2; i++) {
        char buf[512];
        ctw_stat_t st;
        size_t n = top[i] > 0 && top_us[i] >= 1000 ? ctw_read(top[i], "stat", buf, sizeof(buf)) : 0;
        if (n == 0 || !ctw_parse_stat(buf, n, &st)) continue;
        ctw_busy_t *b = &w->r.busy[w->r.busy_n++];
        memcpy(b->comm, st.comm, sizeof(b->comm));
        b->state = st.state;
        b->ms = (int)((top_us[i] + 500) / 1000);
    }
}

// The handler's answer, waited for until `until`: its frames are kept where they say more than those before.
static void ctw_collect(ctw_watch_t *w, int64_t until) {
    if (!w->waiting) return;
    for (;;) {
        uint32_t got = __atomic_load_n(&g_ctw.answered, __ATOMIC_ACQUIRE);
        if (got == w->want_asked) break;
        int64_t left = until - ctw_now_ns();
        if (left <= 0) return;
        struct timespec ts = {.tv_sec = (time_t)(left / 1000000000LL), .tv_nsec = (long)(left % 1000000000LL)};
        (void)syscall(SYS_futex, &g_ctw.answered, FUTEX_WAIT_PRIVATE, got, &ts, NULL, 0);
    }
    w->waiting = 0;
    if (g_ctw.shot_seq != w->seq) return;
    int lag = (int)((g_ctw.shot_ns - w->sent_ns) / CTW_MS);
    int worth = w->sent_state == 'R' ? 1 : 2;
    if (worth < w->best || (worth == w->best && lag <= w->r.lag_ms)) return;
    w->best = worth;
    w->r.lag_ms = lag;
    w->r.sys = w->sent_sys;
    memcpy(w->r.wchan, w->sent_wchan, sizeof(w->r.wchan));
    w->r.frames_n = 0;
    for (int i = 0; i < g_ctw.shot_n; i++) {
        // (a return address is of the call's next instruction, which may be another function's)
        uintptr_t at = g_ctw.shot[i] - (i > 0 ? 1 : 0);
        Dl_info di;
        int known = dladdr((void *)at, &di) != 0 && di.dli_fbase != NULL;
        ctw_frame_word(w->r.frames[w->r.frames_n++], sizeof(w->r.frames[0]), known ? di.dli_fname : NULL,
                       known ? di.dli_sname : NULL, known ? at - (uintptr_t)di.dli_fbase : 0);
    }
}

static void ctw_publish(const ctw_watch_t *w) {
    char said[CTW_SAID_MAX];
    size_t n = ctw_said(&w->r, said, sizeof(said));
    pthread_mutex_lock(&g_ctw.said_lock);
    memcpy(g_ctw.said, said, n);
    g_ctw.said_n = n;
    g_ctw.said_seq = w->seq;
    pthread_mutex_unlock(&g_ctw.said_lock);
}

static void ctw_look(ctw_watch_t *w, uint64_t seq, int64_t start, int64_t due, int self) {
    int64_t now = ctw_now_ns();
    int tid = __atomic_load_n(&g_ctw.tid, __ATOMIC_ACQUIRE);
    ctw_collect(w, 0);
    // A thread that ended took its signal with it, and one that came to another turn has run since: what has not
    // answered by now is asked again.
    if (w->waiting && (tid != w->sent_tid || seq != w->seq)) w->waiting = 0;
    if (w->seq != seq) {
        memset(&w->r, 0, sizeof(w->r));
        w->r.lag_ms = -1;
        w->r.sys = -2;
        w->seq = seq;
        w->best = 0;
        w->runs_n = 0;
    }
    char buf[512];
    ctw_stat_t st;
    size_t n = ctw_read(tid, "stat", buf, sizeof(buf));
    if (n == 0 || !ctw_parse_stat(buf, n, &st)) return;
    ctw_look_t *look = &w->r.looks[w->r.n++];
    look->at_ms = (int)((now - start) / CTW_MS);
    look->late_ms = (int)((now - due) / CTW_MS);
    look->state = st.state;
    if (!w->waiting) {
        w->sent_state = st.state;
        w->sent_sys = -2;
        w->sent_wchan[0] = '\0';
        // (both may be refused, or say `0`, on a newer Android: then unsaid)
        if (ctw_read(tid, "syscall", buf, sizeof(buf)) > 0 && ((buf[0] >= '0' && buf[0] <= '9') || buf[0] == '-')) {
            w->sent_sys = strtol(buf, NULL, 10);
        }
        if (ctw_read(tid, "wchan", buf, sizeof(w->sent_wchan)) > 0 && strcmp(buf, "0") != 0) {
            memcpy(w->sent_wchan, buf, sizeof(w->sent_wchan));
        }
        if (w->best < 2) {
            w->r.sys = w->sent_sys;
            memcpy(w->r.wchan, w->sent_wchan, sizeof(w->r.wchan));
        }
        if (g_ctw.sig != 0 && tid > 0 && __atomic_load_n(&g_ctw.seq, __ATOMIC_ACQUIRE) == seq) {
            w->sent_ns = ctw_now_ns();
            w->sent_tid = tid;
            // (never taken back where the signal cannot be sent: one sent before may have answered it already)
            w->want_asked = __atomic_add_fetch(&g_ctw.asked, 1, __ATOMIC_RELEASE);
            if (syscall(SYS_tgkill, getpid(), tid, g_ctw.sig) == 0) w->waiting = 1;
        }
    }
    ctw_scan(w, tid, self, now);
    ctw_publish(w);
}

// The answer of a thread still stopped in the turn it was asked in, waited for asleep, `CTW_ANSWER_NS` at most, and only
// while that turn is the core's: one that ended says nothing of it any more, and another may be slow already. What was
// answered by then is taken all the same.
static void ctw_await(ctw_watch_t *w) {
    int64_t end = ctw_now_ns() + CTW_ANSWER_NS;
    for (;;) {
        int64_t now = ctw_now_ns();
        int over = now >= end || __atomic_load_n(&g_ctw.tid, __ATOMIC_ACQUIRE) != w->sent_tid ||
                   __atomic_load_n(&g_ctw.seq, __ATOMIC_ACQUIRE) != w->seq;
#if defined(PION_CORE_TURN_WATCH_TEST)
        if (!over) (void)__atomic_add_fetch(&g_ctw.slices, 1, __ATOMIC_RELEASE);
#endif
        ctw_collect(w, over ? 0 : end - now > CTW_NAP_NS ? now + CTW_NAP_NS : end);
        if (!w->waiting) {
            ctw_publish(w);
            return;
        }
        if (over) {
            w->waiting = 0;
            return;
        }
    }
}

static void *ctw_main(void *arg) {
    (void)arg;
#if defined(__ANDROID__)
    (void)pthread_setname_np(pthread_self(), "core watch");
#endif
    int self = ctw_gettid();
    ctw_plan_t plan = {0, ctw_now_ns(), 0};
    for (;;) {
        uint64_t seq = __atomic_load_n(&g_ctw.seq, __ATOMIC_SEQ_CST);
        int64_t start = __atomic_load_n(&g_ctw.start_ns, __ATOMIC_ACQUIRE);
        if (seq != __atomic_load_n(&g_ctw.seq, __ATOMIC_SEQ_CST)) continue;
        int64_t until = 0;
        switch (ctw_next(&plan, seq, start, ctw_now_ns(), &until)) {
        case CTW_LOOK:
            ctw_look(&g_ctw_w, seq, start, until, self);
            break;
        case CTW_NAP:
            // (the signal's answer first, told as it comes; the rest of the nap after)
            if (g_ctw_w.waiting) {
                ctw_collect(&g_ctw_w, until);
                if (!g_ctw_w.waiting && g_ctw_w.r.n > 0) ctw_publish(&g_ctw_w);
            }
            {
                struct timespec ts = {.tv_sec = (time_t)(until / 1000000000LL), .tv_nsec = (long)(until % 1000000000LL)};
                (void)clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &ts, NULL);
            }
            break;
        case CTW_PARK:
            // A thread still stopped answers as it runs again, however late.
            if (g_ctw_w.waiting) {
                ctw_await(&g_ctw_w);
                break;
            }
            // `parked` is said before `seq` is read again, and a turn's beginning writes `seq` before it reads
            // `parked`: one of the two sees the other.
            pthread_mutex_lock(&g_ctw.lock);
            __atomic_store_n(&g_ctw.parked, 1, __ATOMIC_SEQ_CST);
            if (__atomic_load_n(&g_ctw.seq, __ATOMIC_SEQ_CST) != seq) __atomic_store_n(&g_ctw.parked, 0, __ATOMIC_SEQ_CST);
            while (__atomic_load_n(&g_ctw.parked, __ATOMIC_SEQ_CST)) pthread_cond_wait(&g_ctw.cond, &g_ctw.lock);
            pthread_mutex_unlock(&g_ctw.lock);
            break;
        }
    }
    return NULL;
}

// A real-time signal nobody handles, taken for the life of the process: one let go of while a signal is on its way
// would end the process. 0 where none is free.
static int ctw_take_signal(void) {
    for (int sig = SIGRTMAX - 1; sig >= SIGRTMIN; sig--) {
        struct sigaction was;
        if (sigaction(sig, NULL, &was) != 0 || (was.sa_flags & SA_SIGINFO) != 0 || was.sa_handler != SIG_DFL) continue;
        struct sigaction act;
        memset(&act, 0, sizeof(act));
        act.sa_sigaction = ctw_on_signal;
        act.sa_flags = SA_SIGINFO | SA_RESTART | SA_ONSTACK;
        (void)sigfillset(&act.sa_mask);
        if (sigaction(sig, &act, NULL) == 0) return sig;
    }
    return 0;
}

// The core's thread as it now is (a core stopped and started again has another), and the watcher at the first turn.
static void ctw_adopt(int tid) {
    uintptr_t lo = 0, hi = 0;
    pthread_attr_t attr;
    if (pthread_getattr_np(pthread_self(), &attr) == 0) {
        void *base = NULL;
        size_t size = 0;
        if (pthread_attr_getstack(&attr, &base, &size) == 0) {
            lo = (uintptr_t)base;
            hi = lo + size;
        }
        (void)pthread_attr_destroy(&attr);
    }
    // (each bound released after the name is gone: a handler that reads a new one finds no name of its own)
    __atomic_store_n(&g_ctw.tid, 0, __ATOMIC_RELEASE);
    __atomic_store_n(&g_ctw.stack_lo, lo, __ATOMIC_RELEASE);
    __atomic_store_n(&g_ctw.stack_hi, hi, __ATOMIC_RELEASE);
    __atomic_store_n(&g_ctw.tid, tid, __ATOMIC_RELEASE);
    if (g_ctw.state != 0) return;
    g_ctw.sig = ctw_take_signal();
    pthread_t t;
    pthread_attr_t small;
    g_ctw.state = -1;
    if (pthread_attr_init(&small) != 0) return;
    (void)pthread_attr_setstacksize(&small, 256 * 1024);
    (void)pthread_attr_setdetachstate(&small, PTHREAD_CREATE_DETACHED);
    if (pthread_create(&t, &small, ctw_main, NULL) == 0) g_ctw.state = 1;
    (void)pthread_attr_destroy(&small);
}

static void ctw_begin(void) {
    int tid = ctw_gettid();
    if (tid != __atomic_load_n(&g_ctw.tid, __ATOMIC_RELAXED)) ctw_adopt(tid);
    if (g_ctw.state != 1) return;
    uint64_t seq = __atomic_load_n(&g_ctw.seq, __ATOMIC_RELAXED);
    __atomic_store_n(&g_ctw.start_ns, ctw_now_ns(), __ATOMIC_RELEASE);
    __atomic_store_n(&g_ctw.seq, (seq | 1) + ((seq & 1) != 0 ? 2 : 0), __ATOMIC_SEQ_CST);
    if (__atomic_load_n(&g_ctw.parked, __ATOMIC_SEQ_CST)) {
        pthread_mutex_lock(&g_ctw.lock);
        __atomic_store_n(&g_ctw.parked, 0, __ATOMIC_SEQ_CST);
        pthread_mutex_unlock(&g_ctw.lock);
        pthread_cond_signal(&g_ctw.cond);
    }
}

static void ctw_end(void) {
    uint64_t seq = __atomic_load_n(&g_ctw.seq, __ATOMIC_RELAXED);
    if ((seq & 1) != 0) __atomic_store_n(&g_ctw.seq, seq + 1, __ATOMIC_SEQ_CST);
}

// What was seen of the turn that ended last, into `out`; its length, 0 where nothing was, or the watcher is writing.
static int64_t ctw_take(char *out, size_t cap) {
    uint64_t seq = __atomic_load_n(&g_ctw.seq, __ATOMIC_RELAXED);
    size_t n = 0;
    if (g_ctw.state != 1 || pthread_mutex_trylock(&g_ctw.said_lock) != 0) return 0;
    if (g_ctw.said_seq + 1 == seq && g_ctw.said_n <= cap) {
        n = g_ctw.said_n;
        memcpy(out, g_ctw.said, n);
        g_ctw.said_n = 0;
    }
    pthread_mutex_unlock(&g_ctw.said_lock);
    return (int64_t)n;
}

#else

static inline void ctw_begin(void) {}
static inline void ctw_end(void) {}
static inline int64_t ctw_take(char *out, size_t cap) {
    (void)out;
    (void)cap;
    return 0;
}

#endif
#endif
