// An account's WAL given back to its database on a thread of its own (`sql_native.pion` says where it is used), so a
// commit on the core's thread never copies frames home nor syncs the database file for them: SQLite's own checkpoint
// after a commit (`wal_autocheckpoint`) does both inside that commit.
//
// The core's connection (`unix-excl` on Unix, or `win32` beside an exclusive `<path>-lock` file on Windows;
// `locking_mode = NORMAL`, `wal_autocheckpoint = 0`) carries `on_commit` as its
// WAL hook, which only notes the WAL's frames and a commit count in the database's slot and, past `THRESHOLD_FRAMES`
// not given back yet, wakes the one worker thread (started at the first such wake). The worker checkpoints PASSIVE on
// a connection of its own to the same file and VFS, opened and closed by this file alone, never the core's (its
// handles are NO_MUTEX); it holds no Pion value. A checkpoint is taken as whole only where SQLite gave back every frame
// (`rc` 0, `log` >= 0, `done == log`) and no commit came while it ran.
//
// While the worker can run, only it checkpoints the database: a commit never checkpoints beside it (two checkpoints of
// one WAL only make each other busy). Past `HIGH_WATER_FRAMES` a commit wakes it at once and, where it is giving frames
// back unhindered (not waiting out a reader), waits briefly for the round under way (`SQN_HW_WAIT_FG_NS` in front,
// `SQN_HW_WAIT_BG_NS` in back; at most one capped wait per worker round so small commits do not stack delays); past
// `HARD_WATER_FRAMES` a commit blocks until the round ends to bound disk growth. Where the worker cannot run (its thread or connection not made, `FAIL_MOST` failures in a row, a
// database not in WAL mode), the hook does what SQLite's own would, PASSIVE past `FALLBACK_FRAMES`, on the core's
// thread. A reader holding frames back holds back every checkpoint, so no PASSIVE bounds the WAL then.
//
// `pause` (before a TRUNCATE, FULL or RESTART checkpoint of the core's) and `detach` (before the core's connection
// closes, its hook let go of first) wait for a checkpoint under way and close the worker's connection, so nothing of
// this file holds the database while the core's checkpoints, closes or removes it, and no late wake reaches a
// database of the same name made again. On MSVC-ABI Windows builds (`_MSC_VER`), POSIX threads and `CLOCK_MONOTONIC` come
// from `pion/base/packages/shell/native/win_pthread.h`.

#if !defined(_WIN32) && !defined(_POSIX_C_SOURCE) && !defined(__APPLE__)
#define _POSIX_C_SOURCE 200809L // clock_gettime, pthread_condattr_setclock under -std=c11
#endif

#include <stdint.h>

int64_t sqn_wal_attach(int64_t db_h, const char *uri, int32_t is_uri);
int32_t sqn_wal_detach(int64_t h);
int32_t sqn_wal_pause(int64_t h);
int32_t sqn_wal_resume(int64_t h, int32_t whole);
int32_t sqn_wal_kick(int64_t h, int32_t *out_frames, int32_t *out_done);
void sqn_wal_set_fg(int64_t h, int32_t fg);
int32_t sqn_wal_owed_frames(int64_t h);
int32_t sqn_wal_settle(int64_t h, int32_t retries);
int32_t sqn_wal_stats(int64_t h, int64_t *out);
int32_t sqn_wal_threads(void);
void sqn_wal_shutdown(void);
void sqn_wal_test_fail(int32_t what);
void sqn_wal_test_hold(int32_t on);
int32_t sqn_wal_supported(void);

#include <errno.h>
#ifdef _MSC_VER
#include "win_pthread.h"
#else
#include <pthread.h>
#include <time.h>
#endif
#include <stdlib.h>
#include <string.h>

typedef struct sqlite3 sqlite3;
// (the bundled SQLite `libstillfail_shell` exports, as `station_sqlite.c` under `-DSTQ_USE_SF_SQLITE3`)
extern int sf_sqlite3_open_v2(const char *filename, sqlite3 **db, int flags, const char *vfs);
extern int sf_sqlite3_close_v2(sqlite3 *db);
extern int sf_sqlite3_exec(sqlite3 *db, const char *sql, int (*cb)(void *, int, char **, char **), void *arg, char **errmsg);
extern int sf_sqlite3_wal_checkpoint_v2(sqlite3 *db, const char *zDb, int eMode, int *pnLog, int *pnCkpt);
extern int32_t stq_wal_hook_set(int64_t db, int (*cb)(void *, sqlite3 *, const char *, int), void *arg);

#define SQN_OPEN_READWRITE 0x2
#define SQN_OPEN_URI 0x40
#define SQN_OPEN_NOMUTEX 0x8000
#define SQN_CKPT_PASSIVE 0
#define SQN_SQLITE_BUSY 5
#define SQN_SQLITE_LOCKED 6

// The frames not given back yet (the WAL's past what the last checkpoint gave back, or all of them once it began
// again) past which a commit wakes the worker (4 KiB pages: about 8 MiB). Counted so, not by the WAL's frames alone:
// woken by every commit past a count the WAL keeps while the worker runs, it would hold the WAL's index often enough
// that a writer seldom finds it free to begin the WAL again. Measured against 1000 (`sql_native_wal_worker_test.c
// --bench`): see the change that set it.
#ifndef SQN_THRESHOLD_FRAMES
#define SQN_THRESHOLD_FRAMES 2000
#endif
// What SQLite's own checkpoint after commits waited for (the core's `wal_autocheckpoint = 4000` before).
#define SQN_FALLBACK_FRAMES 4000
// The WAL's frames (about 48 MiB) past which a commit wakes the worker at once and waits briefly for the round under
// way (`SQN_HW_WAIT_FG_NS` in front, `SQN_HW_WAIT_BG_NS` in back) so a foreground turn does not block on a full
// checkpoint; past `SQN_HARD_WATER_FRAMES` (about 189 MiB) a commit blocks until the round ends to bound disk growth.
#define SQN_HIGH_WATER_FRAMES 12000
#define SQN_HARD_WATER_FRAMES 48000
#define SQN_HW_WAIT_FG_NS (8LL * 1000000LL)
#define SQN_HW_WAIT_BG_NS (50LL * 1000000LL)
// Failures of the worker's in a row (an error, not a reader or writer in its way) after which the hook takes over.
#define SQN_FAIL_MOST 3
// The wait after a checkpoint a reader or a checkpoint of the core's held back, doubled each time to its most.
#define SQN_BACKOFF_FIRST_MS 50
#define SQN_BACKOFF_MOST_MS 2000
#define SQN_SLOTS 64u

typedef struct sqn_slot {
    // (under g_lock, but the atomics the hook reads or writes without it)
    uint32_t gen; // (atomic)
    int32_t used;
    char *uri;
    int32_t is_uri;
    sqlite3 *wdb; // the worker's own connection (opened by the worker, taken under g_lock while not `busy`)
    int32_t frames; // the WAL's frames at the last commit (atomic)
    int64_t commits; // commits so far (atomic)
    int64_t whole_at; // the commit count a whole checkpoint covered (-1: none yet, the WAL as it opened unknown) (atomic)
    int32_t done; // the frames the last checkpoint gave back (atomic)
    // The WAL begun again as often as the hook saw it (its frames not grown: a commit writes at least one), its frames
    // at the last commit (the hook's alone), and what a checkpoint gave back of which WAL: `wal_gen` << 32 | frames,
    // 0 for nothing known (every frame then owed: a WAL begun again by a commit larger than all it held is not seen).
    uint32_t wal_gen; // (atomic)
    int32_t last_frames;
    uint64_t home; // (atomic)
    int32_t pending;
    int32_t busy;
    int32_t paused; // (a count, atomic)
    int32_t detaching;
    int32_t fallback; // (atomic)
    int32_t fg; // 1 when a foreground UI is visible (default 1), 0 when hidden/background (atomic)
    int32_t failures;
    int32_t backoff_ms;
    int64_t retry_at_ns;
    int64_t hw_capped_run; // worker `runs` value that already hit a timed high-water cap (-1: none yet)
    int64_t runs, wholes, partials, busies, hook_ckpts, hw_waits, hw_wait_us; // (hook_ckpts, hw_waits, hw_wait_us atomic)
} sqn_slot_t;

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_work; // the worker waits on it (on the monotonic clock where it can: `init_conds`)
static pthread_cond_t g_done; // a pause, detach, settle or high water waits on it (initialized by `init_conds`)
static pthread_once_t g_once = PTHREAD_ONCE_INIT;
static int g_work_monotonic = 0;
static int g_done_monotonic = 0;
static sqn_slot_t g_slots[SQN_SLOTS];
static uint32_t g_used = 0;
static uint32_t g_next = 0; // the slot the worker looks at first (each in turn)
static pthread_t g_thread;
static int g_thread_up = 0; // 1 running, 0 none, -1 could not be made (the hook takes over everywhere)
static int g_stop = 0;
static int g_stopping = 0; // a shutdown joining the thread
static int32_t g_threads_made = 0;
// (a test's: 1 the thread is not made, 2 the worker's connection does not open, 3 every checkpoint fails)
static int32_t g_test_fail = 0;
// (a test's: the worker holds at the points set in `g_test_hold` (bit 1 before a checkpoint, 2 after it before what
// it gave back is noted, 3 before its connection is closed for good; 4 a commit's hook before it looks at the
// worker) till let go of, `g_held` the point last held at)
static int g_test_hold = 0, g_held = 0;

#define SQN_LOAD(p) __atomic_load_n(&(p), __ATOMIC_ACQUIRE)
#define SQN_STORE(p, v) __atomic_store_n(&(p), (v), __ATOMIC_RELEASE)

static void init_cond(pthread_cond_t *c, int *mono) {
#if defined(__APPLE__)
    pthread_cond_init(c, NULL);
    *mono = 0;
#else
    pthread_condattr_t a;
    if (pthread_condattr_init(&a) == 0) {
        if (pthread_condattr_setclock(&a, CLOCK_MONOTONIC) == 0 && pthread_cond_init(c, &a) == 0) {
            *mono = 1;
        } else {
            pthread_cond_init(c, NULL);
            *mono = 0;
        }
        pthread_condattr_destroy(&a);
    } else {
        pthread_cond_init(c, NULL);
        *mono = 0;
    }
#endif
}

static void init_conds(void) {
    init_cond(&g_work, &g_work_monotonic);
    init_cond(&g_done, &g_done_monotonic);
}

// (a test's; g_lock held)
static void test_hold_at(int point) {
    if (!(g_test_hold & (1 << point))) return;
    g_held = point;
    pthread_cond_broadcast(&g_done);
    while (g_test_hold & (1 << point)) pthread_cond_wait(&g_done, &g_lock);
    if (g_held == point) g_held = 0;
}

static int64_t now_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000000 + (int64_t)ts.tv_nsec;
}

static struct timespec deadline_after(int mono, int64_t now_mono_ns, int64_t delta_ns) {
    int64_t d = delta_ns > 0 ? delta_ns : 0;
    int64_t at;
    struct timespec ts;
    if (mono) {
        at = now_mono_ns + d;
    } else {
        clock_gettime(CLOCK_REALTIME, &ts);
        at = (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec + d;
    }
    ts.tv_sec = (time_t)(at / 1000000000LL);
    ts.tv_nsec = (long)(at % 1000000000LL);
    return ts;
}

static uint64_t home_of(uint32_t wal_gen, int32_t done) {
    return ((uint64_t)wal_gen << 32) | (uint64_t)(uint32_t)done;
}

static sqn_slot_t *slot_of(int64_t h) {
    if (h <= 0) return NULL;
    uint64_t u = (uint64_t)h;
    uint32_t idx = (uint32_t)(u & 0xFFu), gen = (uint32_t)(u >> 8);
    if (idx == 0 || idx > SQN_SLOTS) return NULL;
    sqn_slot_t *s = &g_slots[idx - 1];
    return SQN_LOAD(s->gen) == gen ? s : NULL;
}

// The worker's connection taken from `s` (g_lock held, `s` not `busy`), for its caller to close once it lets go.
static sqlite3 *take_wdb(sqn_slot_t *s) {
    sqlite3 *w = s->wdb;
    s->wdb = NULL;
    return w;
}

static void close_db(sqlite3 *w) {
    if (w != NULL) (void)sf_sqlite3_close_v2(w);
}

static void *work(void *arg);

// The thread started where none runs (g_lock held): 0 running, -1 it could not be.
static int ensure_thread(void) {
    while (g_stopping) pthread_cond_wait(&g_done, &g_lock);
    if (g_thread_up == 1) return 0;
    if (g_thread_up == -1) return -1;
    g_stop = 0;
    if (SQN_LOAD(g_test_fail) == 1 || pthread_create(&g_thread, NULL, work, NULL) != 0) {
        g_thread_up = -1;
        return -1;
    }
    g_thread_up = 1;
    g_threads_made += 1;
    return 0;
}

// A round asked for `s` (g_lock held, the thread running): at once, or after a backoff under way (a reader holding
// frames back is waited out, never asked again at each commit).
static void queue(sqn_slot_t *s) {
    s->pending = 1;
    pthread_cond_signal(&g_work);
}

// A round asked for `s` at once, any backoff dropped (a kick, the high water, a resume).
static void wake_now(sqn_slot_t *s) {
    s->pending = 1;
    s->retry_at_ns = 0;
    pthread_cond_signal(&g_work);
}

// The hook's own PASSIVE on the core's connection (what SQLite's own does: its result is not the commit's), what it
// gave back noted as the worker's is.
static void commit_checkpoint(sqn_slot_t *s, sqlite3 *db, const char *name) {
    int log = -1, done = -1;
    int rc = sf_sqlite3_wal_checkpoint_v2(db, name, SQN_CKPT_PASSIVE, &log, &done);
    __atomic_add_fetch(&s->hook_ckpts, 1, __ATOMIC_RELAXED);
    if (rc == 0 && done >= 0) {
        SQN_STORE(s->done, done);
        SQN_STORE(s->home, home_of(SQN_LOAD(s->wal_gen), done));
    }
}

// SQLite's WAL hook on the core's connection, on its thread, after each commit (its own checkpoint replaced): the
// commit's transaction has let go of the database by now, so the worker's PASSIVE (busy waiting for no one) can run.
static int on_commit(void *arg, sqlite3 *db, const char *name, int frames) {
    sqn_slot_t *s = slot_of((int64_t)(uintptr_t)arg);
    if (s == NULL || name == NULL || strcmp(name, "main") != 0) return 0;
    SQN_STORE(s->frames, (int32_t)frames);
    int64_t commit = __atomic_add_fetch(&s->commits, 1, __ATOMIC_ACQ_REL);
    if (frames <= s->last_frames) SQN_STORE(s->wal_gen, SQN_LOAD(s->wal_gen) + 1u);
    s->last_frames = frames;
    if (SQN_LOAD(s->fallback)) {
        if (frames >= SQN_FALLBACK_FRAMES) commit_checkpoint(s, db, name);
        return 0;
    }
    // (a checkpoint of the core's under way: it gives these frames back)
    if (SQN_LOAD(s->paused) > 0) return 0;
    uint64_t home = SQN_LOAD(s->home);
    int32_t back = home != 0 && (uint32_t)(home >> 32) == SQN_LOAD(s->wal_gen) ? (int32_t)(uint32_t)home : 0;
    int32_t owed = frames > back ? frames - back : 0;
    int high = frames >= SQN_HIGH_WATER_FRAMES;
    int hard_high = frames >= SQN_HARD_WATER_FRAMES;
    if (!high && owed < SQN_THRESHOLD_FRAMES) return 0;
    pthread_mutex_lock(&g_lock);
    test_hold_at(4);
    int up = s->detaching ? 0 : ensure_thread();
    if (up == 0 && !s->detaching) {
        if (high && s->backoff_ms == 0) {
            // a round of this database's begun after this commit waited for (one under way began before it, or may
            // have: the one after it, then), unless a reader comes to hold it back; bounded between HIGH_WATER and
            // HARD_WATER (and capped at most once per worker round) so foreground turns do not stack stalls
            if (!hard_high && s->hw_capped_run == s->runs) {
                wake_now(s);
            } else {
                int64_t r0 = s->runs + (s->busy ? 1 : 0);
                wake_now(s);
                __atomic_add_fetch(&s->hw_waits, 1, __ATOMIC_RELAXED);
                int64_t wait_t0 = now_ns();
                int64_t cap_ns = SQN_LOAD(s->fg) != 0 ? SQN_HW_WAIT_FG_NS : SQN_HW_WAIT_BG_NS;
                struct timespec until = deadline_after(g_done_monotonic, wait_t0, cap_ns);
                while (s->runs <= r0 && SQN_LOAD(s->whole_at) < commit && (s->busy || s->pending) && !s->detaching &&
                       !SQN_LOAD(s->fallback) && s->backoff_ms == 0 && SQN_LOAD(s->paused) == 0 && g_thread_up == 1) {
                    if (hard_high) {
                        pthread_cond_wait(&g_done, &g_lock);
                    } else if (pthread_cond_timedwait(&g_done, &g_lock, &until) != 0) {
                        s->hw_capped_run = s->runs;
                        break;
                    }
                }
                int64_t waited_ns = now_ns() - wait_t0;
                if (waited_ns > 0) __atomic_add_fetch(&s->hw_wait_us, waited_ns / 1000LL, __ATOMIC_RELAXED);
            }
        } else {
            queue(s);
        }
    }
    pthread_mutex_unlock(&g_lock);
    if (up != 0) {
        SQN_STORE(s->fallback, 1);
        if (frames >= SQN_FALLBACK_FRAMES) commit_checkpoint(s, db, name);
    }
    return 0;
}

static int runnable_later(const sqn_slot_t *s) {
    return s->used && s->pending && !s->busy && !s->detaching && SQN_LOAD(s->paused) == 0 && !SQN_LOAD(s->fallback);
}

static void back_off(sqn_slot_t *s) {
    s->backoff_ms = s->backoff_ms == 0 ? SQN_BACKOFF_FIRST_MS : (s->backoff_ms * 2 > SQN_BACKOFF_MOST_MS ? SQN_BACKOFF_MOST_MS : s->backoff_ms * 2);
    s->retry_at_ns = now_ns() + (int64_t)s->backoff_ms * 1000000;
    s->pending = 1;
}

static void *work(void *arg) {
    (void)arg;
    pthread_mutex_lock(&g_lock);
    while (!g_stop) {
        int64_t now = now_ns();
        sqn_slot_t *s = NULL;
        int64_t soonest = -1;
        for (uint32_t k = 0; k < SQN_SLOTS; k++) {
            uint32_t i = (g_next + k) % SQN_SLOTS;
            sqn_slot_t *c = &g_slots[i];
            if (!runnable_later(c)) continue;
            if (c->retry_at_ns <= now) {
                s = c;
                g_next = (i + 1) % SQN_SLOTS;
                break;
            }
            if (soonest < 0 || c->retry_at_ns < soonest) soonest = c->retry_at_ns;
        }
        if (s == NULL) {
            if (soonest < 0) {
                pthread_cond_wait(&g_work, &g_lock);
            } else {
                // (a backoff's wait, a deadline: woken sooner by a commit)
                struct timespec ts;
                int64_t at;
                if (g_work_monotonic) {
                    at = soonest;
                } else {
                    clock_gettime(CLOCK_REALTIME, &ts);
                    at = (int64_t)ts.tv_sec * 1000000000 + ts.tv_nsec + (soonest > now ? soonest - now : 0);
                }
                ts.tv_sec = (time_t)(at / 1000000000);
                ts.tv_nsec = (long)(at % 1000000000);
                (void)pthread_cond_timedwait(&g_work, &g_lock, &ts);
            }
            continue;
        }
        s->pending = 0;
        s->busy = 1;
        int64_t commits = SQN_LOAD(s->commits);
        uint32_t wal_gen = SQN_LOAD(s->wal_gen);
        test_hold_at(1);
        sqlite3 *w = s->wdb;
        const char *uri = s->uri;
        int is_uri = s->is_uri;
        pthread_mutex_unlock(&g_lock);

        int rc = 0, log = -1, done = -1, opened = 1;
        if (w == NULL) {
            int open_flags = SQN_OPEN_READWRITE | SQN_OPEN_NOMUTEX | (is_uri ? SQN_OPEN_URI : 0);
            int orc = SQN_LOAD(g_test_fail) == 2 ? 14 : sf_sqlite3_open_v2(uri, &w, open_flags, NULL);
            if (orc == 0) {
                orc = sf_sqlite3_exec(w, "PRAGMA busy_timeout = 0; PRAGMA synchronous = NORMAL; PRAGMA journal_size_limit = 33554432;",
                                      NULL, NULL, NULL);
            }
            if (orc != 0) {
                close_db(w);
                w = NULL;
                opened = 0;
                rc = orc;
            }
        }
        if (opened) {
            rc = SQN_LOAD(g_test_fail) == 3 ? 10 : sf_sqlite3_wal_checkpoint_v2(w, "main", SQN_CKPT_PASSIVE, &log, &done);
        }

        sqlite3 *dead = NULL;
        pthread_mutex_lock(&g_lock);
        test_hold_at(2);
        s->wdb = w;
        s->runs += 1;
        if (!opened) {
            SQN_STORE(s->fallback, 1);
            s->pending = 0;
        } else if (rc == 0 && log < 0 && done < 0) {
            // not in WAL mode: nothing to give back, now or after (SQLite's own answer once the hook takes over)
            dead = take_wdb(s);
        } else if (rc == 0 && log >= 0 && done == log) {
            SQN_STORE(s->done, done);
            s->failures = 0;
            s->backoff_ms = 0;
            s->retry_at_ns = 0;
            s->wholes += 1;
            // every frame home: the next commit owes all it has, whether a commit meanwhile began the WAL again or not
            SQN_STORE(s->home, 0);
            if (SQN_LOAD(s->commits) == commits) {
                // (a kick or commit that came meanwhile asked for nothing more)
                SQN_STORE(s->whole_at, commits);
                s->pending = 0;
            } else if (SQN_LOAD(s->frames) >= SQN_THRESHOLD_FRAMES) {
                // (commits meanwhile, owing as much as a wake: another round now, whatever they asked)
                s->pending = 1;
            }
        } else if (rc == 0 || rc == SQN_SQLITE_BUSY || rc == SQN_SQLITE_LOCKED) {
            // a reader holding frames back, or a checkpoint of the core's under way: again after a wait (or a commit)
            if (rc == 0) {
                s->partials += 1;
                if (done >= 0) {
                    SQN_STORE(s->done, done);
                    if (SQN_LOAD(s->wal_gen) == wal_gen) SQN_STORE(s->home, home_of(wal_gen, done));
                }
            } else {
                s->busies += 1;
            }
            back_off(s);
        } else {
            s->failures += 1;
            if (s->failures >= SQN_FAIL_MOST) {
                dead = take_wdb(s);
            } else {
                back_off(s);
            }
        }
        if (dead != NULL) {
            // (the worker's connection closed with the slot still `busy`: no pause, detach or settle goes past it
            // till the file is let go of)
            test_hold_at(3);
            pthread_mutex_unlock(&g_lock);
            close_db(dead);
            pthread_mutex_lock(&g_lock);
            SQN_STORE(s->fallback, 1);
            s->pending = 0;
        }
        s->busy = 0;
        pthread_cond_broadcast(&g_done);
    }
    pthread_mutex_unlock(&g_lock);
    return NULL;
}

int32_t sqn_wal_supported(void) { return 1; }

// Database `db_h` (the core's connection, its `wal_autocheckpoint` 0 already) checkpointed here from now: its slot's
// handle (> 0, its WAL hook set), or -1 where no slot or hook is to be had (nothing changed). `is_uri` selects
// `SQLITE_OPEN_URI` explicitly (1 for `unix-excl` URIs on Unix, 0 for raw UTF-8 paths on Windows `win32`).
int64_t sqn_wal_attach(int64_t db_h, const char *uri, int32_t is_uri) {
    if (uri == NULL) return -1;
    pthread_once(&g_once, init_conds);
    size_t n = strlen(uri);
    char *copy = malloc(n + 1);
    if (copy == NULL) return -1;
    memcpy(copy, uri, n + 1);
    pthread_mutex_lock(&g_lock);
    sqn_slot_t *s = NULL;
    uint32_t idx = 0;
    for (uint32_t i = 0; i < SQN_SLOTS; i++) {
        if (!g_slots[i].used) {
            s = &g_slots[i];
            idx = i;
            break;
        }
    }
    if (s == NULL) {
        pthread_mutex_unlock(&g_lock);
        free(copy);
        return -1;
    }
    uint32_t gen = (SQN_LOAD(s->gen) + 1u) & 0xFFFFFFu;
    if (gen == 0) gen = 1;
    memset(s, 0, sizeof(*s));
    s->uri = copy;
    s->is_uri = is_uri != 0;
    SQN_STORE(s->whole_at, -1);
    SQN_STORE(s->fg, 1);
    s->hw_capped_run = -1;
    s->used = 1;
    SQN_STORE(s->gen, gen);
    g_used += 1;
    int64_t h = (int64_t)(((uint64_t)gen << 8) | (uint64_t)(idx + 1u));
    pthread_mutex_unlock(&g_lock);
    if (stq_wal_hook_set(db_h, on_commit, (void *)(uintptr_t)(uint64_t)h) != 0) {
        (void)sqn_wal_detach(h);
        return -1;
    }
    return h;
}

// Slot `h` let go of (its connection's hook already let go of): a checkpoint under way waited for, the worker's
// connection closed. 0, or -1 for a handle not held.
int32_t sqn_wal_detach(int64_t h) {
    pthread_mutex_lock(&g_lock);
    sqn_slot_t *s = slot_of(h);
    if (s == NULL || !s->used) {
        pthread_mutex_unlock(&g_lock);
        return -1;
    }
    s->detaching = 1;
    s->pending = 0;
    pthread_cond_broadcast(&g_done); // (a high water's wait let go of)
    while (s->busy) pthread_cond_wait(&g_done, &g_lock);
    sqlite3 *w = take_wdb(s);
    free(s->uri);
    s->uri = NULL;
    s->used = 0;
    SQN_STORE(s->gen, (SQN_LOAD(s->gen) + 1u) & 0xFFFFFFu);
    g_used -= 1;
    pthread_mutex_unlock(&g_lock);
    close_db(w);
    return 0;
}

// No checkpoint of the worker's on `h` till `resume`: one under way waited for, its connection closed (the core's
// TRUNCATE, FULL or RESTART then has the database alone). Pauses nest.
int32_t sqn_wal_pause(int64_t h) {
    pthread_mutex_lock(&g_lock);
    sqn_slot_t *s = slot_of(h);
    if (s == NULL || !s->used) {
        pthread_mutex_unlock(&g_lock);
        return -1;
    }
    __atomic_add_fetch(&s->paused, 1, __ATOMIC_ACQ_REL);
    while (s->busy) pthread_cond_wait(&g_done, &g_lock);
    sqlite3 *w = take_wdb(s);
    pthread_mutex_unlock(&g_lock);
    close_db(w);
    return 0;
}

// A pause ended; `whole` where the core's own checkpoint gave every frame back (nothing then owed). The last one wakes
// the worker for what came meanwhile.
int32_t sqn_wal_resume(int64_t h, int32_t whole) {
    pthread_mutex_lock(&g_lock);
    sqn_slot_t *s = slot_of(h);
    if (s == NULL || !s->used || SQN_LOAD(s->paused) <= 0) {
        pthread_mutex_unlock(&g_lock);
        return -1;
    }
    if (whole) {
        // (the core's connection runs the checkpoint and the commits alike: none came while it ran)
        SQN_STORE(s->whole_at, SQN_LOAD(s->commits));
        SQN_STORE(s->home, 0);
        s->pending = 0;
        s->backoff_ms = 0;
        s->retry_at_ns = 0;
        s->hw_capped_run = -1;
    }
    if (__atomic_sub_fetch(&s->paused, 1, __ATOMIC_ACQ_REL) == 0 && !SQN_LOAD(s->fallback) && !s->detaching &&
        SQN_LOAD(s->whole_at) != SQN_LOAD(s->commits) && SQN_LOAD(s->frames) >= SQN_THRESHOLD_FRAMES) {
        if (ensure_thread() == 0) {
            wake_now(s);
        } else {
            SQN_STORE(s->fallback, 1);
        }
    }
    pthread_mutex_unlock(&g_lock);
    return 0;
}

// The core asking for its WAL to be given back (its quiet checkpoint): 1 every commit is home already (a PASSIVE of
// its own costs nothing now), 0 the worker is at it (`out_frames`, `out_done` as SQLite last said them: busy, as SQLite
// says of a checkpoint another connection runs), -1 the worker cannot (the core checkpoints itself).
int32_t sqn_wal_kick(int64_t h, int32_t *out_frames, int32_t *out_done) {
    pthread_mutex_lock(&g_lock);
    sqn_slot_t *s = slot_of(h);
    int32_t r;
    if (s == NULL || !s->used || SQN_LOAD(s->fallback) || SQN_LOAD(s->paused) > 0 || s->detaching) {
        r = -1;
    } else if (SQN_LOAD(s->whole_at) == SQN_LOAD(s->commits)) {
        r = 1;
    } else if (ensure_thread() != 0) {
        SQN_STORE(s->fallback, 1);
        r = -1;
    } else {
        // (one under way too: it may have begun before the last commit, so another runs after it)
        wake_now(s);
        r = 0;
    }
    if (out_frames != NULL) *out_frames = s != NULL ? SQN_LOAD(s->frames) : -1;
    if (out_done != NULL) *out_done = s != NULL ? SQN_LOAD(s->done) : -1;
    pthread_mutex_unlock(&g_lock);
    return r;
}

// Marks slot `h` as serving a foreground UI (`fg != 0`, shorter high-water wait) or background (`fg == 0`).
void sqn_wal_set_fg(int64_t h, int32_t fg) {
    sqn_slot_t *s = slot_of(h);
    if (s == NULL) return;
    SQN_STORE(s->fg, fg != 0 ? 1 : 0);
}

// Lock-free estimate of WAL frames not yet checkpointed home; returns -1 for invalid, paused, or fallback slots.
int32_t sqn_wal_owed_frames(int64_t h) {
    sqn_slot_t *s = slot_of(h);
    if (s == NULL || SQN_LOAD(s->fallback) || SQN_LOAD(s->paused) > 0) return -1;
    int64_t commits = SQN_LOAD(s->commits);
    if (SQN_LOAD(s->whole_at) == commits) return 0;
    int32_t frames = SQN_LOAD(s->frames);
    uint32_t wal_gen = SQN_LOAD(s->wal_gen);
    uint64_t home = SQN_LOAD(s->home);
    if (SQN_LOAD(s->whole_at) == commits) return 0;
    int32_t back = home != 0 && (uint32_t)(home >> 32) == wal_gen ? (int32_t)(uint32_t)home : 0;
    return frames > back ? frames - back : 0;
}

// (a test's) Waits for the worker to be done with `h` for now: none under way, nothing pending to run at once (with
// `retries`, nothing pending at all: its backoff's waits too). Its whole state then: 1 whole, 0 not, -1 the worker
// cannot.
int32_t sqn_wal_settle(int64_t h, int32_t retries) {
    pthread_mutex_lock(&g_lock);
    sqn_slot_t *s = slot_of(h);
    if (s == NULL || !s->used) {
        pthread_mutex_unlock(&g_lock);
        return -1;
    }
    while (!SQN_LOAD(s->fallback) && g_thread_up == 1 && SQN_LOAD(s->paused) == 0 &&
           (s->busy || (s->pending && (retries || s->retry_at_ns <= now_ns())))) {
        pthread_cond_wait(&g_done, &g_lock);
    }
    int32_t r = SQN_LOAD(s->fallback) ? -1 : (SQN_LOAD(s->whole_at) == SQN_LOAD(s->commits) ? 1 : 0);
    pthread_mutex_unlock(&g_lock);
    return r;
}

// (a test's) out[0..13]: frames, commits, whole at, done, runs, wholes, hook checkpoints, fallen back, partials,
// busies, high-water waits, the WAL begun again (as the hook saw it), high-water wait microseconds.
int32_t sqn_wal_stats(int64_t h, int64_t *out) {
    pthread_mutex_lock(&g_lock);
    sqn_slot_t *s = slot_of(h);
    if (s == NULL || !s->used || out == NULL) {
        pthread_mutex_unlock(&g_lock);
        return -1;
    }
    out[0] = SQN_LOAD(s->frames);
    out[1] = SQN_LOAD(s->commits);
    out[2] = SQN_LOAD(s->whole_at);
    out[3] = SQN_LOAD(s->done);
    out[4] = s->runs;
    out[5] = s->wholes;
    out[6] = SQN_LOAD(s->hook_ckpts);
    out[7] = SQN_LOAD(s->fallback);
    out[8] = s->partials;
    out[9] = s->busies;
    out[10] = SQN_LOAD(s->hw_waits);
    out[11] = SQN_LOAD(s->wal_gen);
    out[12] = SQN_LOAD(s->hw_wait_us);
    pthread_mutex_unlock(&g_lock);
    return 0;
}

// (a test's) Threads made so far: none till the first commit past the threshold.
int32_t sqn_wal_threads(void) {
    pthread_mutex_lock(&g_lock);
    int32_t n = g_threads_made;
    pthread_mutex_unlock(&g_lock);
    return n;
}

// The worker stopped and joined where no database is attached (every connection closed: the shell stopping); the next
// commit past the threshold starts it again (one made meanwhile waits for the join: `ensure_thread`).
void sqn_wal_shutdown(void) {
    pthread_once(&g_once, init_conds);
    pthread_mutex_lock(&g_lock);
    if (g_stopping || g_thread_up != 1 || g_used != 0) {
        if (!g_stopping && g_thread_up == -1 && g_used == 0) g_thread_up = 0;
        pthread_mutex_unlock(&g_lock);
        return;
    }
    g_stop = 1;
    g_stopping = 1;
    pthread_cond_broadcast(&g_work);
    pthread_t t = g_thread;
    pthread_mutex_unlock(&g_lock);
    pthread_join(t, NULL);
    pthread_mutex_lock(&g_lock);
    g_thread_up = 0;
    g_stop = 0;
    g_stopping = 0;
    pthread_cond_broadcast(&g_done);
    pthread_mutex_unlock(&g_lock);
}

// (a test's) `point` 1-9: held there from now (`test_hold_at`); 101-109: point `point - 100` let go of; < 0: waits
// till something holds at -`point`; 0: every point let go of.
void sqn_wal_test_hold(int32_t point) {
    pthread_once(&g_once, init_conds);
    pthread_mutex_lock(&g_lock);
    if (point < 0) {
        while (g_held != -point) pthread_cond_wait(&g_done, &g_lock);
    } else {
        if (point == 0) g_test_hold = 0;
        else if (point > 100) g_test_hold &= ~(1 << (point - 100));
        else g_test_hold |= 1 << point;
        pthread_cond_broadcast(&g_done);
    }
    pthread_mutex_unlock(&g_lock);
}

// (a test's) 0 none; 1 the thread is not made, 2 the worker's connection does not open, 3 its checkpoints fail.
void sqn_wal_test_fail(int32_t what) {
    pthread_mutex_lock(&g_lock);
    SQN_STORE(g_test_fail, what);
    if (what == 0 && g_thread_up == -1 && g_used == 0) g_thread_up = 0;
    pthread_mutex_unlock(&g_lock);
}
