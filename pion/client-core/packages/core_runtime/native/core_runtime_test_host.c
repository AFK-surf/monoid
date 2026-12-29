// The host `core_runtime`'s own tests link (`pion.toml` `[link.test]`, never a build's): what the native bridge
// (`core_runtime_bridge.c`, `core_pion.c`, `core_secure_*`) answers in an app, kept in memory instead, so a
// `RuntimeSession` runs whole in the test process (`src/runtime_integration_test.pion`):
// - `mb_core_emit`: every frame kept, one a line, for the test to look for (`pion_rt_test_emitted_count`), the bytes
//   beside one after it as `\tb=<hex>` (what the app's `call_bytes` gets);
// - `<dir>/accounts`: one in-memory file (`pion_rt_test_accounts_*` to set and read it);
// - `secure.*`: one value kept (`pion_rt_test_secure_keep`), every other get answered `{"none":true}`, each set `{}`,
//   answered on the next `pion_core_secure_take` as `core_secure.h` frames them (or, asked for, every value kept as
//   an app's: `pion_rt_test_secure_store`);
// - the clock: `pion_rt_test_set_now_ms`;
// - `kept.read`: the file read as it is on the disk; `picked.*`: one file held in memory (`pion_rt_test_picked_put`),
//   its reads and releases counted; `listen.*`: listeners in memory, on only once `pion_rt_test_listen_on` says so
//   (none listening: `canRelay` false), a request put to one by `pion_rt_test_listen_request` and what it was answered
//   read back by `pion_rt_test_listen_answered`.

#include "core_former_file.h"
#include "core_worker_slot.h"
#include "core_runtime_test_queue.h"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

// ── multi-threaded mode ──

extern void pion_enter_mt(void);

// The runtime's switch to multi-threaded mode, for tests that enter it as an app's host does
// (`worker_root_ownership_test.pion`): Pion code may not bind `pion_enter_mt` itself.
void core_runtime_test_enter_mt(void) {
    pion_enter_mt();
}

// ── frames the core emitted ──

static char *g_emitted = NULL;
static size_t g_emitted_len = 0;

static void put_bytes(char **buf, size_t *len, const char *p, size_t n) {
    char *next = (char *)realloc(*buf, *len + n + 1);
    if (next == NULL) {
        abort();
    }
    memcpy(next + *len, p, n);
    *len += n;
    next[*len] = '\0';
    *buf = next;
}

int32_t mb_core_emit(const char *json, int64_t len, const uint8_t *bytes, int64_t blen) {
    measure_reply(json, len);
    if (len > 0) {
        put_bytes(&g_emitted, &g_emitted_len, json, (size_t)len);
    }
    if (bytes != NULL && blen > 0) {
        static const char digits[] = "0123456789abcdef";
        put_bytes(&g_emitted, &g_emitted_len, "\tb=", 3);
        for (int64_t i = 0; i < blen; i++) {
            char two[2] = {digits[bytes[i] >> 4], digits[bytes[i] & 15]};
            put_bytes(&g_emitted, &g_emitted_len, two, 2);
        }
    }
    put_bytes(&g_emitted, &g_emitted_len, "\n", 1);
    return 1;
}

// How many times `needle` was emitted since the last clear.
int32_t pion_rt_test_emitted_count(const char *needle, int64_t len) {
    if (g_emitted == NULL || len <= 0) {
        return 0;
    }
    int32_t n = 0;
    const char *at = g_emitted;
    const char *end = g_emitted + g_emitted_len;
    while (at + len <= end) {
        if (memcmp(at, needle, (size_t)len) == 0) {
            n++;
            at += len;
        } else {
            at++;
        }
    }
    return n;
}

// Every frame emitted since the last clear, one a line.
const char *pion_rt_test_emitted_data(void) {
    return g_emitted != NULL ? g_emitted : "";
}

int64_t pion_rt_test_emitted_len(void) {
    return (int64_t)g_emitted_len;
}

void pion_rt_test_emitted_clear(void) {
    free(g_emitted);
    g_emitted = NULL;
    g_emitted_len = 0;
}

// ── the clock and the log ──

static int64_t g_now_ms = 1796000000000LL;

void pion_rt_test_set_now_ms(int64_t ms) {
    g_now_ms = ms;
}

int32_t pion_core_perf_on(void) {
    return 0;
}

void pion_core_perf_note(const char *line, int64_t len) {
    (void)line;
    (void)len;
}

int64_t pion_core_wall_now_ms(void) {
    return g_now_ms;
}

// The monotonic clock the core times its own work by: moved by the test (`pion_rt_test_set_mono_us`), else still.
static int64_t g_mono_us = 0;

// A replay times the thread by the CPU time it took (`pion_rt_test_set_mono_real`), so what other processes of a busy
// machine take meanwhile is not counted; every other test sets the clock. POSIX only (`CLOCK_THREAD_CPUTIME_ID`): the
// core_runtime tests run on Linux and macOS, and a Windows build of them would read `GetThreadTimes` here.
static int g_mono_real = 0;

// How far each read of the clock moves it (`pion_rt_test_set_mono_step`): work that reads it as it goes is timed as
// taking that long a read, so a test holds a slice to what it made, never to the machine's speed.
static int64_t g_mono_step = 0;

// Extra microseconds elapsed while suspended (`pion_rt_test_set_sleep_us`), added only to `pion_core_continuous_us()`
// so tests can advance the continuous clock past `pion_core_mono_us()` to simulate device sleep. Zero by default so
// existing tests that only move `g_mono_us` keep both clocks aligned.
static int64_t g_sleep_us = 0;

int64_t pion_core_mono_us(void) {
    if (g_mono_real) {
        struct timespec ts;
        clock_gettime(CLOCK_THREAD_CPUTIME_ID, &ts);
        return (int64_t)ts.tv_sec * 1000000 + ts.tv_nsec / 1000;
    }
    int64_t now = g_mono_us;
    g_mono_us += g_mono_step;
    return now;
}

int64_t pion_core_continuous_us(void) {
    if (g_mono_real) {
        struct timespec ts;
        clock_gettime(CLOCK_THREAD_CPUTIME_ID, &ts);
        return (int64_t)ts.tv_sec * 1000000 + ts.tv_nsec / 1000 + g_sleep_us;
    }
    return g_mono_us + g_sleep_us;
}

void pion_rt_test_set_sleep_us(int64_t us) {
    g_sleep_us = us;
}

void pion_rt_test_set_mono_step(int64_t us) {
    g_mono_step = us;
}

void pion_rt_test_set_mono_real(int32_t on) {
    g_mono_real = on ? 1 : 0;
}

void pion_rt_test_set_mono_us(int64_t us) {
    g_mono_us = us;
}

// The core thread's CPU time, as the test says (`pion_rt_test_set_cpu_us`), else still.
static int64_t g_cpu_us = 0;

int64_t pion_core_thread_cpu_us(void) {
    return g_cpu_us;
}

void pion_rt_test_set_cpu_us(int64_t us) {
    g_cpu_us = us;
}

// The core thread's context switches (`nv << 31 | niv`), as the test says (`pion_rt_test_set_csw`), else unknown.
static int64_t g_csw = -1;

int64_t pion_core_thread_csw(void) {
    return g_csw;
}

void pion_rt_test_set_csw(int64_t packed) {
    g_csw = packed;
}

// The core thread's minor and major page faults (`minflt << 31 | majflt`), as the test says, else unknown.
static int64_t g_faults = -1;

int64_t pion_core_thread_faults(void) {
    return g_faults;
}

void pion_rt_test_set_faults(int64_t packed) {
    g_faults = packed;
}

// The core thread's cumulative run-queue wait time in microseconds, as the test says, else unknown.
static int64_t g_sched_wait_us = -1;

static int64_t open_samples = -1;

void pion_rt_test_open_samples(int64_t n) { open_samples = n; }
int64_t pion_rt_test_open_count(void) { return open_samples; }

int64_t pion_core_open_sample(int64_t *out) {
    if (open_samples < 0) return 0;
    int64_t n = ++open_samples;
    out[0] = n * 600;
    out[1] = n;
    out[2] = n * 2;
    out[3] = n == 3 ? -1 : n;
    out[4] = n >= 4 ? 16384 : 0;
    return 42;
}

int64_t pion_core_thread_sched_wait_us(void) {
    return g_sched_wait_us;
}

void pion_rt_test_set_sched_wait_us(int64_t us) {
    g_sched_wait_us = us;
}

// The core thread's POSIX nice value (-20..19), as the test says, else 1000 (unknown).
static int32_t g_nice = 1000;

int32_t pion_core_thread_nice(void) {
    return g_nice;
}

void pion_rt_test_set_nice(int32_t nice) {
    g_nice = nice;
}

// The process's CPU time and how long the machine was suspended, as the test says, else unknown; and how often the
// two were read.
static int64_t g_process_cpu_us = -1;
static int64_t g_asleep_us = -1;
static int64_t g_process_reads = 0;

int64_t pion_core_process_cpu_us(void) {
    g_process_reads++;
    return g_process_cpu_us;
}

int64_t pion_core_asleep_us(void) {
    g_process_reads++;
    return g_asleep_us;
}

void pion_rt_test_set_process(int64_t cpu_us, int64_t asleep_us) {
    g_process_cpu_us = cpu_us;
    g_asleep_us = asleep_us;
}

int64_t pion_rt_test_process_reads(void) {
    return g_process_reads;
}

// What was seen of a slow turn (`core_turn_watch.h`), as the test says, else nothing; the turns begun and ended, and
// how often it was asked.
static char g_turn_seen[512];
static int64_t g_turn_seen_n = 0;
static int64_t g_turns_begun = 0;
static int64_t g_turns_ended = 0;
static int64_t g_turn_seen_asked = 0;

void pion_core_turn_begin(void) {
    g_turns_begun++;
}

void pion_core_turn_end(void) {
    g_turns_ended++;
}

int64_t pion_core_turn_seen(char *out, int64_t cap) {
    g_turn_seen_asked++;
    int64_t n = g_turn_seen_n <= cap ? g_turn_seen_n : 0;
    memcpy(out, g_turn_seen, (size_t)n);
    return n;
}

void pion_rt_test_set_turn_seen(const char *said, int64_t n) {
    g_turn_seen_n = n > 0 && n <= (int64_t)sizeof(g_turn_seen) ? n : 0;
    if (g_turn_seen_n > 0) memcpy(g_turn_seen, said, (size_t)g_turn_seen_n);
}

// `which`: 0 the turns begun, 1 those ended, 2 how often what was seen was asked.
int64_t pion_rt_test_turns(int32_t which) {
    return which == 0 ? g_turns_begun : which == 1 ? g_turns_ended : g_turn_seen_asked;
}

// The app's messages waiting on the core thread (`core_pion.c` `mb_core_queued`), as the test says; and how long the
// one being handled waited (`mb_core_taken_wait_ms`).
void pion_rt_test_set_queued(int64_t n, int64_t taken_wait_ms) {
    __atomic_store_n(&g_queued, n, __ATOMIC_RELEASE);
    g_taken_wait_ms = taken_wait_ms;
}

// How many of them open a chat (`mb_core_open_waiting`), as the test says: counted among those queued.
void pion_rt_test_set_open_waiting(int64_t n) {
    __atomic_store_n(&g_open_waiting, n, __ATOMIC_RELEASE);
}

// A chat comes to be opened at the `look`th time it is asked whether one is (0: as `pion_rt_test_set_open_waiting`
// left it): part way through what asks.
static int64_t g_open_at_look = 0;
void pion_rt_test_set_open_at_look(int64_t look) { g_open_at_look = look; }
int64_t mb_core_open_waiting(void) {
    if (g_open_at_look > 0 && --g_open_at_look == 0) {
        pion_rt_test_set_queued(1, 0);
        pion_rt_test_set_open_waiting(1);
    }
    return queue_open_waiting();
}

// What a replay measured, on stderr (`runtime_step_replay_test.pion`).
void pion_rt_test_say(const char *text, int64_t len) {
    fwrite(text, 1, (size_t)len, stderr);
    fputc('\n', stderr);
}

// The budget a step of the core's thread is held to in a replay, in microseconds (`CORE_STEP_BUDGET_MS`); 0 none.
int64_t pion_rt_test_step_budget_us(void) {
    const char *ms = getenv("CORE_STEP_BUDGET_MS");
    if (ms == NULL || *ms == '\0') return 0;
    return (int64_t)(strtod(ms, NULL) * 1000.0);
}

static int32_t g_dscp_supported = 1;

int32_t pion_core_dscp_supported(void) {
    return g_dscp_supported;
}

void pion_rt_test_set_dscp_supported(int32_t on) {
    g_dscp_supported = on ? 1 : 0;
}

int32_t pion_core_utc_offset_min(int64_t ms) {
    (void)ms;
    return 0;
}

static int32_t g_warns = 0;
static int32_t g_log_opens = 0;
static int32_t g_log_closes = 0;
static int32_t g_log_seq = 0;
static int32_t g_lock_acquire_seq = 0;
static int32_t g_log_open_seq = 0;
static int32_t g_log_close_seq = 0;
static int32_t g_lock_release_seq = 0;
static int32_t g_lock_busy = 0;
static char *g_last_warn = NULL;
static size_t g_last_warn_len = 0;

int32_t pion_core_log_open(const char *dir, int64_t len) {
    (void)dir;
    (void)len;
    g_log_opens++;
    g_log_open_seq = ++g_log_seq;
    return 1;
}

void pion_core_log_close(void) {
    g_log_closes++;
    g_log_close_seq = ++g_log_seq;
}

void pion_core_log_warn(const char *msg, int64_t len) {
    free(g_last_warn);
    g_last_warn = NULL;
    g_last_warn_len = 0;
    if (msg != NULL && len > 0) {
        put_bytes(&g_last_warn, &g_last_warn_len, msg, (size_t)len);
    }
    g_warns++;
}

int32_t pion_rt_test_warns(void) {
    return g_warns;
}

void pion_rt_test_log_reset(void) {
    g_warns = 0;
    g_log_opens = 0;
    g_log_closes = 0;
    g_log_seq = 0;
    g_lock_acquire_seq = 0;
    g_log_open_seq = 0;
    g_log_close_seq = 0;
    g_lock_release_seq = 0;
    g_lock_busy = 0;
    free(g_last_warn);
    g_last_warn = NULL;
    g_last_warn_len = 0;
}

void pion_rt_test_set_lock_busy(int32_t busy) {
    g_lock_busy = busy ? 1 : 0;
}

int32_t pion_rt_test_log_opens(void) { return g_log_opens; }
int32_t pion_rt_test_log_closes(void) { return g_log_closes; }
int32_t pion_rt_test_lock_acquire_seq(void) { return g_lock_acquire_seq; }
int32_t pion_rt_test_log_open_seq(void) { return g_log_open_seq; }
int32_t pion_rt_test_log_close_seq(void) { return g_log_close_seq; }
int32_t pion_rt_test_lock_release_seq(void) { return g_lock_release_seq; }
const char *pion_rt_test_last_warn_data(void) { return g_last_warn != NULL ? g_last_warn : ""; }
int64_t pion_rt_test_last_warn_len(void) { return (int64_t)g_last_warn_len; }

// ── `<dir>/.core.lock` and `<dir>/accounts` ──

static int64_t g_lock_next = 0;

int64_t pion_core_dir_owner_lock_acquire(const char *dir, int64_t dir_len) {
    (void)dir;
    (void)dir_len;
    g_lock_acquire_seq = ++g_log_seq;
    if (g_lock_busy) {
        return 0;
    }
    return ++g_lock_next;
}

static void accounts_test_async_clear(void);

void pion_core_dir_owner_lock_release(int64_t handle) {
    (void)handle;
    accounts_test_async_clear();
    g_lock_release_seq = ++g_log_seq;
}

static char *g_accounts = NULL;
static size_t g_accounts_len = 0;
static int g_accounts_there = 0;
static int32_t g_accounts_writes = 0;
static int32_t g_accounts_write_rc = 0;

void pion_rt_test_accounts_write_rc(int32_t rc) {
    g_accounts_write_rc = rc;
}

void pion_rt_test_accounts_set(const char *p, int64_t len) {
    free(g_accounts);
    g_accounts = NULL;
    g_accounts_len = 0;
    g_accounts_there = 1;
    put_bytes(&g_accounts, &g_accounts_len, p, (size_t)len);
}

int32_t pion_rt_test_accounts_writes(void) {
    return g_accounts_writes;
}

int32_t pion_core_accounts_read(const char *dir, int64_t dir_len) {
    (void)dir;
    (void)dir_len;
    return g_accounts_there ? 1 : 0;
}

const char *pion_core_accounts_data(void) {
    return g_accounts != NULL ? g_accounts : "";
}

int64_t pion_core_accounts_len(void) {
    return (int64_t)g_accounts_len;
}

int32_t pion_core_accounts_write_atomic(const char *dir, int64_t dir_len, const uint8_t *bytes, int64_t len) {
    (void)dir;
    (void)dir_len;
    if (g_accounts_write_rc == -1) {
        return -1;
    }
    pion_rt_test_accounts_set((const char *)bytes, len);
    g_accounts_writes++;
    return g_accounts_write_rc;
}

int32_t pion_core_accounts_remove_atomic(const char *dir, int64_t dir_len) {
    (void)dir;
    (void)dir_len;
    free(g_accounts);
    g_accounts = NULL;
    g_accounts_len = 0;
    g_accounts_there = 0;
    g_accounts_writes++;
    return 0;
}

int32_t pion_core_accounts_sync_dir(const char *dir, int64_t dir_len) {
    (void)dir;
    (void)dir_len;
    return 0;
}

typedef struct test_accts_op {
    int64_t id;
    int is_read;
    int flag;
    char *bytes;
    int64_t len;
    struct test_accts_op *next;
} test_accts_op_t;

static int32_t g_accounts_async_enabled = 0;
static int32_t g_accounts_async_fail_dir_sync = 0;
static test_accts_op_t *g_accounts_async_head = NULL;
static test_accts_op_t *g_accounts_async_tail = NULL;

static void accounts_test_async_clear(void) {
    test_accts_op_t *cur = g_accounts_async_head;
    g_accounts_async_head = NULL;
    g_accounts_async_tail = NULL;
    while (cur != NULL) {
        test_accts_op_t *next = cur->next;
        free(cur->bytes);
        free(cur);
        cur = next;
    }
}

void pion_rt_test_accounts_async(int32_t enable) {
    accounts_test_async_clear();
    g_accounts_async_enabled = enable != 0 ? 1 : 0;
    if (!g_accounts_async_enabled) {
        g_accounts_async_fail_dir_sync = 0;
    }
}

void pion_rt_test_accounts_async_fail_dir_sync(int32_t enable) {
    g_accounts_async_fail_dir_sync = enable != 0 ? 1 : 0;
}

int32_t pion_core_accounts_async_write(
    int64_t id,
    const char *dir,
    int64_t dir_len,
    const uint8_t *bytes,
    int64_t len,
    int32_t remove_if_empty) {
    (void)dir;
    (void)dir_len;
    if (!g_accounts_async_enabled || id <= 0) {
        return 0;
    }
    test_accts_op_t *op = (test_accts_op_t *)calloc(1, sizeof(*op));
    if (op == NULL) abort();
    op->id = id;
    op->is_read = 0;
    op->flag = remove_if_empty;
    op->len = len;
    if (len > 0 && bytes != NULL) {
        op->bytes = (char *)malloc((size_t)len);
        if (op->bytes == NULL) abort();
        memcpy(op->bytes, bytes, (size_t)len);
    }
    if (g_accounts_async_tail != NULL) g_accounts_async_tail->next = op;
    else g_accounts_async_head = op;
    g_accounts_async_tail = op;
    return 1;
}

int32_t pion_core_accounts_async_read(int64_t id, const char *dir, int64_t dir_len, int32_t sync_dir_first) {
    (void)dir;
    (void)dir_len;
    if (!g_accounts_async_enabled || id <= 0) {
        return 0;
    }
    test_accts_op_t *op = (test_accts_op_t *)calloc(1, sizeof(*op));
    if (op == NULL) abort();
    op->id = id;
    op->is_read = 1;
    op->flag = sync_dir_first;
    if (g_accounts_async_tail != NULL) g_accounts_async_tail->next = op;
    else g_accounts_async_head = op;
    g_accounts_async_tail = op;
    return 1;
}

int32_t pion_core_accounts_async_take(int64_t *out_id, int32_t *out_rc) {
    test_accts_op_t *op = g_accounts_async_head;
    if (op == NULL) {
        return 0;
    }
    g_accounts_async_head = op->next;
    if (g_accounts_async_head == NULL) {
        g_accounts_async_tail = NULL;
    }
    *out_id = op->id;
    if (op->is_read) {
        if (op->flag != 0 && g_accounts_async_fail_dir_sync) {
            *out_rc = -2;
        } else {
            *out_rc = g_accounts_there ? 1 : 0;
        }
    } else {
        pion_rt_test_accounts_set(op->bytes != NULL ? op->bytes : "", op->len);
        g_accounts_writes++;
        *out_rc = g_accounts_async_fail_dir_sync ? -2 : 0;
    }
    free(op->bytes);
    free(op);
    return 1;
}

void pion_core_accounts_async_wait_idle(void) {}

// ── `secure.*`: one value kept ──

typedef struct secure_answer {
    uint8_t *frame;
    int64_t len;
    struct secure_answer *next;
} secure_answer_t;

static secure_answer_t *g_secure_head = NULL;
static secure_answer_t *g_secure_tail = NULL;
static int32_t g_secure_gets = 0;

static char g_secure_key[64];
static uint8_t g_secure_value[64];
static int64_t g_secure_value_len = -1;

// As an app's store, between `pion_rt_test_secure_store(1)` and `(0)`, both beginning with none: every value set is
// kept till it is deleted; one kept under `past:<key>` is what `secure.past` finds of `key`.
typedef struct secure_kept {
    char key[64];
    uint8_t value[128];
    int64_t len;
} secure_kept_t;

static secure_kept_t g_secure_store[16];
static int32_t g_secure_storing = 0;

static secure_kept_t *secure_kept_at(const char *prefix, const char *key, int64_t key_len, int32_t make) {
    char name[64];
    size_t pn = strlen(prefix);
    if (key_len <= 0 || pn + (size_t)key_len >= sizeof(name)) {
        abort();
    }
    memcpy(name, prefix, pn);
    memcpy(name + pn, key, (size_t)key_len);
    name[pn + (size_t)key_len] = '\0';
    secure_kept_t *room = NULL;
    for (size_t i = 0; i < sizeof(g_secure_store) / sizeof(g_secure_store[0]); i++) {
        secure_kept_t *k = &g_secure_store[i];
        if (k->key[0] == '\0') {
            room = room != NULL ? room : k;
        } else if (strcmp(k->key, name) == 0) {
            return k;
        }
    }
    if (!make) {
        return NULL;
    }
    if (room == NULL) {
        abort();
    }
    memcpy(room->key, name, sizeof(name));
    return room;
}

static void secure_store_put(const char *key, int64_t key_len, const uint8_t *value, int64_t len) {
    if (len < 0 || len > (int64_t)sizeof(g_secure_store[0].value)) {
        abort();
    }
    secure_kept_t *k = secure_kept_at("", key, key_len, 1);
    memcpy(k->value, value, (size_t)len);
    k->len = len;
}

void pion_rt_test_secure_store(int32_t on) {
    memset(g_secure_store, 0, sizeof(g_secure_store));
    g_secure_storing = on;
}

/// Whether the store keeps exactly `value` under `key`.
int32_t pion_rt_test_secure_stored(const char *key, int64_t key_len, const uint8_t *value, int64_t len) {
    const secure_kept_t *k = secure_kept_at("", key, key_len, 0);
    return k != NULL && k->len == len && memcmp(k->value, value, (size_t)len) == 0;
}

void pion_rt_test_secure_keep(const char *key, int64_t key_len, const uint8_t *value, int64_t len) {
    if (g_secure_storing) {
        secure_store_put(key, key_len, value, len);
        return;
    }
    if (key_len <= 0 || key_len >= (int64_t)sizeof(g_secure_key) || len < 0 || len > (int64_t)sizeof(g_secure_value)) {
        abort();
    }
    memcpy(g_secure_key, key, (size_t)key_len);
    g_secure_key[key_len] = '\0';
    memcpy(g_secure_value, value, (size_t)len);
    g_secure_value_len = len;
}

// `id` (8 bytes, little-endian), `kind` (0 JSON, 1 JSON and bytes), the text's length (4, little-endian), the text,
// the bytes.
static void secure_answer_bytes(int64_t id, const char *text, const uint8_t *bytes, int64_t blen) {
    size_t tn = strlen(text);
    secure_answer_t *a = (secure_answer_t *)calloc(1, sizeof(secure_answer_t));
    if (a == NULL) {
        abort();
    }
    a->len = (int64_t)(13 + tn) + (blen > 0 ? blen : 0);
    a->frame = (uint8_t *)malloc((size_t)a->len);
    if (a->frame == NULL) {
        abort();
    }
    for (int i = 0; i < 8; i++) {
        a->frame[i] = (uint8_t)(((uint64_t)id >> (8 * i)) & 0xff);
    }
    a->frame[8] = bytes != NULL ? 1 : 0;
    for (int i = 0; i < 4; i++) {
        a->frame[9 + i] = (uint8_t)(((uint32_t)tn >> (8 * i)) & 0xff);
    }
    memcpy(a->frame + 13, text, tn);
    if (blen > 0) {
        memcpy(a->frame + 13 + tn, bytes, (size_t)blen);
    }
    if (g_secure_tail != NULL) {
        g_secure_tail->next = a;
    } else {
        g_secure_head = a;
    }
    g_secure_tail = a;
}

static void secure_answer(int64_t id, const char *text) {
    secure_answer_bytes(id, text, NULL, 0);
}

int32_t pion_rt_test_secure_gets(void) {
    return g_secure_gets;
}

int32_t pion_core_secure_open(const char *dir, int64_t dir_len) {
    (void)dir;
    (void)dir_len;
    return 1;
}

void pion_core_secure_close(void) {}

void pion_core_secure_get(int64_t id, const char *key, int64_t key_len, int32_t user, const char *reason, int64_t reason_len) {
    (void)user;
    (void)reason;
    (void)reason_len;
    g_secure_gets++;
    if (g_secure_storing) {
        const secure_kept_t *k = secure_kept_at("", key, key_len, 0);
        if (k != NULL) {
            secure_answer_bytes(id, "{}", k->value, k->len);
        } else {
            secure_answer(id, "{\"none\":true}");
        }
        return;
    }
    if (g_secure_value_len >= 0 && key_len == (int64_t)strlen(g_secure_key) && memcmp(key, g_secure_key, (size_t)key_len) == 0) {
        secure_answer_bytes(id, "{}", g_secure_value, g_secure_value_len);
    } else {
        secure_answer(id, "{\"none\":true}");
    }
}

void pion_core_secure_get_many(int64_t id, const char *keys, int64_t keys_len, int32_t user, const char *reason, int64_t reason_len) {
    (void)keys;
    (void)keys_len;
    (void)user;
    (void)reason;
    (void)reason_len;
    secure_answer(id, "{\"sizes\":[]}");
}

void pion_core_secure_set(int64_t id, const char *key, int64_t key_len, int32_t user, const uint8_t *bytes, int64_t bytes_len) {
    (void)user;
    if (g_secure_storing) {
        secure_store_put(key, key_len, bytes, bytes_len);
    }
    secure_answer(id, "{}");
}

void pion_core_secure_delete(int64_t id, const char *key, int64_t key_len) {
    secure_kept_t *k = g_secure_storing ? secure_kept_at("", key, key_len, 0) : NULL;
    if (k != NULL) {
        memset(k, 0, sizeof(*k));
    }
    secure_answer(id, "{}");
}

void pion_core_secure_past(int64_t id, const char *key, int64_t key_len) {
    if (g_secure_storing) {
        const secure_kept_t *k = secure_kept_at("past:", key, key_len, 0);
        char text[40];
        snprintf(text, sizeof(text), k != NULL ? "{\"sizes\":[%d]}" : "{\"sizes\":[]}", k != NULL ? (int)k->len : 0);
        secure_answer_bytes(id, text, k != NULL ? k->value : NULL, k != NULL ? k->len : 0);
        return;
    }
    secure_answer(id, "{}");
}

void pion_core_secure_ask(int64_t id, const char *reason, int64_t reason_len) {
    (void)reason;
    (void)reason_len;
    secure_answer(id, "{}");
}

void pion_core_secure_ask_strict(int64_t id, const char *reason, int64_t reason_len) {
    pion_core_secure_ask(id, reason, reason_len);
}

void pion_core_secure_strict_can(int64_t id) {
    secure_answer(id, "{}");
}

uint8_t *pion_core_secure_take(int64_t *out_len) {
    secure_answer_t *a = g_secure_head;
    if (a == NULL) {
        *out_len = 0;
        return NULL;
    }
    g_secure_head = a->next;
    if (g_secure_head == NULL) {
        g_secure_tail = NULL;
    }
    uint8_t *frame = a->frame;
    *out_len = a->len;
    free(a);
    return frame;
}

void pion_core_secure_free(uint8_t *p, int64_t len) {
    (void)len;
    free(p);
}

int32_t pion_core_secure_test_asked(void) {
    return 0;
}

// `secure/v2` in memory between `pion_rt_test_secure_v2(1)` and `(0)`, both beginning with no file and no KEK: files by
// path, one KEK in a keychain that `pion_rt_test_secure_v2_locked` locks. Off, as the stubs of a host without it.
typedef struct v2_file {
    char path[128];
    uint8_t value[1024];
    int64_t len;
} v2_file_t;

static v2_file_t g_v2_files[32];
static int32_t g_v2_on = 0;
static int32_t g_v2_locked = 0;
static uint8_t g_v2_kek[64];
static int64_t g_v2_kek_len = -1;

void pion_rt_test_secure_v2(int32_t on) {
    memset(g_v2_files, 0, sizeof(g_v2_files));
    g_v2_on = on;
    g_v2_locked = 0;
    g_v2_kek_len = -1;
}

void pion_rt_test_secure_v2_locked(int32_t locked) {
    g_v2_locked = locked;
}

static v2_file_t *v2_file_at(const char *path, int64_t path_len, int32_t make) {
    if (path_len <= 0 || path_len >= (int64_t)sizeof(g_v2_files[0].path)) {
        abort();
    }
    v2_file_t *room = NULL;
    for (size_t i = 0; i < sizeof(g_v2_files) / sizeof(g_v2_files[0]); i++) {
        v2_file_t *f = &g_v2_files[i];
        if (f->path[0] == '\0') {
            room = room != NULL ? room : f;
        } else if (strlen(f->path) == (size_t)path_len && memcmp(f->path, path, (size_t)path_len) == 0) {
            return f;
        }
    }
    if (!make) {
        return NULL;
    }
    if (room == NULL) {
        abort();
    }
    memcpy(room->path, path, (size_t)path_len);
    room->path[path_len] = '\0';
    return room;
}

static void *v2_copy(const void *from, int64_t len) {
    void *p = malloc(len > 0 ? (size_t)len : 1);
    if (p == NULL) {
        abort();
    }
    memcpy(p, from, (size_t)len);
    return p;
}

int32_t pion_core_secure_v2_mode(void) {
    return g_v2_on ? 1 : 0;
}

void *pion_core_secure_check_user(int64_t *out_len) {
    if (out_len != NULL) {
        *out_len = 0;
    }
    return NULL;
}

void pion_core_secure_legacy_allow(int32_t allow) {
    (void)allow;
}

void pion_core_secure_legacy_dir(const char *dir, int64_t dir_len) {
    (void)dir;
    (void)dir_len;
}

void *pion_core_secure_kek_backend(int64_t *out_len) {
    if (g_v2_on) {
        *out_len = 8;
        return v2_copy("keychain", 8);
    }
    if (out_len != NULL) {
        *out_len = 0;
    }
    return NULL;
}

int32_t pion_core_secure_kek_get(
    const char *install_id, int64_t id_len,
    const char *backend, int64_t backend_len,
    uint8_t *out, int64_t out_cap, int64_t *out_len) {
    if (g_v2_on) {
        *out_len = 0;
        if (g_v2_locked) {
            return -2;
        }
        if (g_v2_kek_len < 0) {
            return 0;
        }
        if (g_v2_kek_len > out_cap) {
            abort();
        }
        memcpy(out, g_v2_kek, (size_t)g_v2_kek_len);
        *out_len = g_v2_kek_len;
        return 1;
    }
    (void)install_id;
    (void)id_len;
    (void)backend;
    (void)backend_len;
    (void)out;
    (void)out_cap;
    if (out_len != NULL) {
        *out_len = 0;
    }
    return -1;
}

int32_t pion_core_secure_kek_set(
    const char *install_id, int64_t id_len,
    const char *backend, int64_t backend_len,
    const uint8_t *bytes, int64_t len) {
    if (g_v2_on) {
        if (g_v2_locked) {
            return -2;
        }
        if (len < 0 || len > (int64_t)sizeof(g_v2_kek)) {
            abort();
        }
        memcpy(g_v2_kek, bytes, (size_t)len);
        g_v2_kek_len = len;
        return 0;
    }
    (void)install_id;
    (void)id_len;
    (void)backend;
    (void)backend_len;
    (void)bytes;
    (void)len;
    return -1;
}

void *pion_core_secure_v2_canon(const char *path, int64_t path_len, int64_t *out_len) {
    if (g_v2_on) {
        *out_len = path_len;
        return v2_copy(path, path_len);
    }
    (void)path;
    (void)path_len;
    if (out_len != NULL) {
        *out_len = -1;
    }
    return NULL;
}

void *pion_core_secure_v2_read(const char *path, int64_t path_len, int64_t *out_status_or_len) {
    if (g_v2_on) {
        const v2_file_t *f = v2_file_at(path, path_len, 0);
        *out_status_or_len = f != NULL ? f->len : -1;
        return f != NULL ? v2_copy(f->value, f->len) : NULL;
    }
    (void)path;
    (void)path_len;
    if (out_status_or_len != NULL) {
        *out_status_or_len = -1;
    }
    return NULL;
}

int32_t pion_core_secure_v2_write(const char *path, int64_t path_len, const uint8_t *bytes, int64_t len) {
    if (g_v2_on) {
        if (len < 0 || len > (int64_t)sizeof(g_v2_files[0].value)) {
            abort();
        }
        v2_file_t *f = v2_file_at(path, path_len, 1);
        memcpy(f->value, bytes, (size_t)len);
        f->len = len;
        return 0;
    }
    (void)path;
    (void)path_len;
    (void)bytes;
    (void)len;
    return -1;
}

int32_t pion_core_secure_v2_remove(const char *path, int64_t path_len) {
    if (g_v2_on) {
        v2_file_t *f = v2_file_at(path, path_len, 0);
        if (f != NULL) {
            memset(f, 0, sizeof(*f));
        }
        return 0;
    }
    (void)path;
    (void)path_len;
    return -1;
}

int32_t pion_core_secure_v2_dir_nonempty(const char *path, int64_t path_len) {
    (void)path;
    (void)path_len;
    return 0;
}

int32_t pion_core_secure_v2_same_file(const char *a, int64_t a_len, const char *b, int64_t b_len) {
    (void)a;
    (void)a_len;
    (void)b;
    (void)b_len;
    return 0;
}

int32_t pion_core_secure_v2_secure_scan(const char *dir, int64_t dir_len) {
    (void)dir;
    (void)dir_len;
    return 0;
}

// ── `kept.read`, `picked.*`, `listen.*` (core_app_calls.h's calls) ──

void pion_core_kept_stage(int64_t id, const char *json, int64_t json_len, const uint8_t *bytes, int64_t len) {
    static const char query[] = "{\"name\":\"phone-test.txt\",\"offset\":-1}";
    static const char append[] = "{\"name\":\"phone-test.txt\",\"offset\":2}";
    if (json_len == sizeof(query) - 1 && !memcmp(json, query, sizeof(query) - 1) && len == 0) {
        secure_answer(id, "{\"path\":\"/staged/phone-test.txt\",\"size\":2}");
    } else if (json_len == sizeof(append) - 1 && !memcmp(json, append, sizeof(append) - 1) &&
               len == 3 && !memcmp(bytes, "end", 3)) {
        secure_answer(id, "{\"path\":\"/staged/phone-test.txt\",\"size\":5}");
    } else {
        secure_answer(id, "stage unavailable");
        g_secure_tail->frame[8] = 2;
    }
}

void pion_core_kept_read(int64_t id, const char *at, int64_t at_len, int64_t start, int64_t end) {
    if (at == NULL || at_len <= 0 || start < 0 || end < start) {
        secure_answer_bytes(id, "kept.read: at, start and end", NULL, 0);
        g_secure_tail->frame[8] = 2;
        return;
    }
    char path[1024];
    if (at_len >= (int64_t)sizeof(path)) {
        secure_answer(id, "{\"none\":true}");
        return;
    }
    memcpy(path, at, (size_t)at_len);
    path[at_len] = '\0';
    FILE *f = fopen(path, "rb");
    if (f == NULL || fseek(f, (long)start, SEEK_SET) != 0) {
        if (f != NULL) {
            fclose(f);
        }
        secure_answer(id, "{\"none\":true}");
        return;
    }
    size_t want = (size_t)(end - start);
    uint8_t *buf = (uint8_t *)malloc(want ? want : 1);
    if (buf == NULL) {
        abort();
    }
    size_t got = fread(buf, 1, want, f);
    fclose(f);
    secure_answer_bytes(id, "{}", buf, (int64_t)got);
    free(buf);
}

static uint8_t *g_picked = NULL;
static int64_t g_picked_len = 0;
static int32_t g_picked_file = -1;
static int32_t g_picked_reads = 0;
static int32_t g_picked_released = 0;

void pion_rt_test_picked_put(int32_t file, const uint8_t *bytes, int64_t len) {
    free(g_picked);
    g_picked = (uint8_t *)malloc(len > 0 ? (size_t)len : 1);
    if (g_picked == NULL) {
        abort();
    }
    if (len > 0) {
        memcpy(g_picked, bytes, (size_t)len);
    }
    g_picked_len = len;
    g_picked_file = file;
    g_picked_reads = 0;
    g_picked_released = 0;
}

int32_t pion_rt_test_picked_reads(void) {
    return g_picked_reads;
}

int32_t pion_rt_test_picked_released(void) {
    return g_picked_released;
}

static void app_error(int64_t id, const char *why) {
    secure_answer_bytes(id, why, NULL, 0);
    g_secure_tail->frame[8] = 2;
}

void pion_core_picked_read(int64_t id, int32_t file, int64_t start, int64_t end) {
    g_picked_reads++;
    if (file != g_picked_file || start < 0 || end < start || end > g_picked_len) {
        app_error(id, "picked.read: not readable");
        return;
    }
    static const uint8_t none = 0;
    secure_answer_bytes(id, "{}", end > start ? g_picked + start : &none, end - start);
}

void pion_core_picked_hash(int64_t id, int32_t file) {
    (void)file;
    app_error(id, "picked.hash: not readable");
}

void pion_core_picked_release(int64_t id, int32_t file) {
    if (file == g_picked_file) {
        g_picked_released++;
    }
    secure_answer(id, "{}");
}

static int32_t g_listen_on = 0;
static int32_t g_listen_lids = 0;
static int32_t g_listen_open_count = 0;
static int32_t g_listen_refuse_port = -1;
// each listener: whether it is open, a listen.next waiting (its id, 0 none) and a request kept for one
static int32_t g_listen_open[16];
static int64_t g_listen_waiting[16];
static char *g_listen_kept[16];
static char *g_listen_answered = NULL;

void pion_rt_test_listen_on(int32_t on, int32_t refuse_port) {
    g_listen_on = on;
    g_listen_refuse_port = refuse_port;
}

int32_t pion_rt_test_listen_count(void) {
    return g_listen_open_count;
}

int32_t pion_core_listen_can(void) {
    return g_listen_on;
}

void pion_core_listen_open(int64_t id, const char *host, int64_t host_len, int32_t port) {
    (void)host;
    (void)host_len;
    if (!g_listen_on) {
        app_error(id, "unsupported");
        return;
    }
    if (port == g_listen_refuse_port || g_listen_lids >= 15) {
        app_error(id, "Address already in use");
        return;
    }
    int32_t lid = ++g_listen_lids;
    g_listen_open[lid] = 1;
    g_listen_open_count++;
    char json[64];
    snprintf(json, sizeof json, "{\"id\":%d,\"port\":%d}", lid, port);
    secure_answer(id, json);
}

// Request `json` (its body none) put to listener `lid`: to its listen.next waiting, else kept for the next.
void pion_rt_test_listen_request(int32_t lid, const char *json, int64_t len) {
    if (lid <= 0 || lid >= 16 || !g_listen_open[lid]) {
        return;
    }
    char *j = (char *)malloc((size_t)len + 1);
    if (j == NULL) {
        abort();
    }
    memcpy(j, json, (size_t)len);
    j[len] = '\0';
    if (g_listen_waiting[lid] != 0) {
        static const uint8_t none = 0;
        secure_answer_bytes(g_listen_waiting[lid], j, &none, 0);
        g_listen_waiting[lid] = 0;
        free(j);
        return;
    }
    free(g_listen_kept[lid]);
    g_listen_kept[lid] = j;
}

void pion_core_listen_next(int64_t id, int32_t lid) {
    if (lid <= 0 || lid >= 16 || !g_listen_open[lid]) {
        secure_answer(id, "{\"end\":true}");
        return;
    }
    if (g_listen_kept[lid] != NULL) {
        static const uint8_t none = 0;
        secure_answer_bytes(id, g_listen_kept[lid], &none, 0);
        free(g_listen_kept[lid]);
        g_listen_kept[lid] = NULL;
        return;
    }
    g_listen_waiting[lid] = id;
}

void pion_core_listen_respond(int64_t id, int32_t lid, int64_t request, int32_t status, const char *heads, int64_t heads_len,
                              const uint8_t *body, int64_t body_len) {
    // "<lid> <request> <status>|<name>=<value>;…|<body>"
    size_t cap = 96 + (size_t)(heads_len > 0 ? heads_len : 0) + (size_t)(body_len > 0 ? body_len : 0);
    char *out = (char *)malloc(cap);
    if (out == NULL) {
        abort();
    }
    int at = snprintf(out, cap, "%d %lld %d|", lid, (long long)request, status);
    for (int64_t i = 0; i < heads_len; i++) {
        char c = heads[i];
        out[at++] = c == '\0' ? ';' : c;
    }
    out[at++] = '|';
    for (int64_t i = 0; i < body_len; i++) {
        out[at++] = (char)body[i];
    }
    out[at] = '\0';
    free(g_listen_answered);
    g_listen_answered = out;
    secure_answer(id, "{}");
}

// What the last request was answered (see pion_core_listen_respond), "" none; its length in `*len`.
const char *pion_rt_test_listen_answered(int64_t *len) {
    *len = g_listen_answered != NULL ? (int64_t)strlen(g_listen_answered) : 0;
    return g_listen_answered != NULL ? g_listen_answered : "";
}

void pion_core_listen_close(int64_t id, int32_t lid) {
    if (lid > 0 && lid < 16 && g_listen_open[lid]) {
        g_listen_open[lid] = 0;
        g_listen_open_count--;
        if (g_listen_waiting[lid] != 0) {
            secure_answer(g_listen_waiting[lid], "{\"end\":true}");
            g_listen_waiting[lid] = 0;
        }
    }
    secure_answer(id, "{}");
}

void pion_core_listen_close_all(void) {}

// A file written whole at `path` (for `kept.read`'s tests); 1 once written.
int32_t pion_rt_test_file_put(const char *path, int64_t path_len, const uint8_t *bytes, int64_t len) {
    char p[1024];
    if (path_len <= 0 || path_len >= (int64_t)sizeof(p)) {
        return 0;
    }
    memcpy(p, path, (size_t)path_len);
    p[path_len] = '\0';
    FILE *f = fopen(p, "wb");
    if (f == NULL) {
        return 0;
    }
    size_t n = len > 0 ? fwrite(bytes, 1, (size_t)len, f) : 0;
    fclose(f);
    return n == (size_t)(len > 0 ? len : 0) ? 1 : 0;
}

int32_t pion_rt_test_file_gone(const char *path, int64_t path_len) {
    char p[1024];
    if (path_len <= 0 || path_len >= (int64_t)sizeof(p)) {
        return 0;
    }
    memcpy(p, path, (size_t)path_len);
    p[path_len] = '\0';
    return remove(p) == 0 ? 1 : 0;
}

int32_t pion_core_e2e_device_mode(void) { return 0; }
int32_t pion_core_e2e_handover_auto(void) { return 0; }
int32_t pion_core_e2e_handover_by_tests(void) { return 0; }
int32_t pion_core_e2e_trace_requests(void) { return 0; }
int32_t pion_core_e2e_use_mesh(void) { return 0; }
int32_t pion_core_e2e_hub_timeout_ms(int32_t which) {
    (void)which;
    return 0;
}
int32_t pion_core_e2e_trace_export_ms(void) { return 0; }
void pion_core_e2e_emit_trace_line(const char *line, int64_t len) {
    (void)line;
    (void)len;
}

void *pion_core_collate_names(const char *ask, int64_t ask_len, int64_t *out_len) {
  (void)ask;
  (void)ask_len;
  *out_len = 0;
  return NULL;
}
