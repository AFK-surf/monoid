// Thin removable C ABI bridge implementing all 6 functions of `host/core_api.h`
// for `pion/client-core`.
//
// Threading & lifecycle invariants:
// - `mb_core_send` copies JSON + optional bytes onto the queue and returns immediately (never blocks UI). The queue is
//   first in, first out, but for one rule (`queue_locked`): a chat subscription can take its preceding `chat.window`
//   with it when it goes before the other topics'
//   subscriptions queued last before it (a page's bars and lists, sent with it as the workspace mounts) and the calls
//   whose writes no chat reads (`inbox.keep`, a `prefs.set` of `CORE_PREFS_UI_KEYS` alone), each passed over at most
//   `CORE_SUB_BYPASS_CAP` times, and never before anything else (any other call, an unsubscribe, bytes, one of the
//   same id, what this bridge cannot read for certain).
// - The dedicated core worker thread drains the queue and invokes the registered driver with the mutex unlocked.
// - `on_message` is NEVER invoked while holding the internal mutex (safe against re-entrant `mb_core_send`).
// - `mb_core_stop` signals shutdown, joins the core worker thread, waits for any in-flight `mb_core_emit`,
//   and clears callbacks; NO `on_message` callback can fire after `mb_core_stop` returns. Concurrent
//   `mb_core_stop` calls join once: later callers wait for the first to finish. Calling it from the
//   core worker (inside a driver callback) aborts. `mb_core_start` during
//   a stop waits for it to finish and then starts.
// - The worker sleeps only when nothing is due: no queued message, no pending `mb_core_wake`, and no
//   timer deadline reached. It is woken by `mb_core_send`, `mb_core_wake`, its timer deadline, or
//   `mb_core_stop`, and never polls.
// - Each time it is about to sleep after work it gives memory back (`mb_core_register_trim`), never between two
//   queued messages.

#ifdef _MSC_VER
#include "win_pthread.h" // pion/base/packages/shell/native: no <pthread.h> or clock_gettime in the MSVC runtime
#else
#include <pthread.h>
#endif
#if defined(__ANDROID__)
#include <sys/resource.h>
#include <unistd.h>
#elif defined(__APPLE__)
#include <pthread/qos.h>
#include <TargetConditionals.h>
#endif
#include <stddef.h>
#include <stdio.h>
#include <time.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#ifndef PION_CORE_TEST_HOST
#include "core_api.h"
#endif

// ── Internal driver slot API (for Pion core or C test harness) ──

typedef void (*mb_core_driver_start_fn)(
    const char *data_dir,
    const char *cloud_origin,
    int beta,
    void *user_ctx);

typedef void (*mb_core_driver_send_fn)(
    const char *json,
    size_t len,
    const uint8_t *bytes,
    size_t blen,
    void *user_ctx);

typedef void (*mb_core_driver_stop_fn)(void *user_ctx);

typedef int (*mb_core_driver_screen_ack_fn)(double call, double ts, void *user_ctx);
typedef int (*mb_core_driver_screen_ack_wait_fn)(
    double call,
    double ts,
    uint32_t wait_us,
    void *user_ctx);

typedef int (*mb_core_driver_screen_input_fn)(
    double call,
    const uint8_t *json,
    size_t len,
    void *user_ctx);

typedef struct mb_core_driver {
    mb_core_driver_start_fn on_start;
    mb_core_driver_send_fn on_send;
    mb_core_driver_stop_fn on_stop;
    mb_core_driver_screen_ack_fn on_screen_ack;
    mb_core_driver_screen_input_fn on_screen_input;
    void *user_ctx;
} mb_core_driver_t;

void mb_core_register_driver(const mb_core_driver_t *driver);

// ── Native wake slot (separate from `mb_core_driver_t`, whose 6-field layout older bridges declare) ──
//
// `on_wake` runs on the core worker thread with the internal mutex unlocked, so it may call
// `mb_core_emit`, `mb_core_send` and `mb_core_wake`. It runs:
// - once right after `on_start`, so the driver can arm its first timer;
// - after any `mb_core_wake()` call made since the previous `on_wake` began (calls made while it
//   runs are never lost: the pending flag is cleared before it is invoked);
// - once the queue drains after `on_send` handled messages (one call per burst), since `on_send`
//   may have scheduled new timers;
// - when registered while the core runs;
// - when the delay it last returned has elapsed.
// The app's queued messages go first: a due timer or a pending `mb_core_wake()` (or registration, or the
// first call) waits behind them, but for at most `CORE_MSG_FIRST_CAP` messages in a row, and at most one
// `on_wake` runs before the next queued message, so a burst of background work (`on_wake` returning 0)
// never holds a page's message, and neither a message flood nor a wake storm starves the other.
// The after-`on_send` call waits for the queue to drain, coalescing a burst into one call, but at most
// `CORE_SEND_BURST_CAP` messages: then it takes its turn too, so timers `on_send` schedules during an
// endless flood still get registered.
// `mb_core_register_wake` replaces the slot; called from any thread but the core worker, it returns
// only after an `on_wake` already running has returned, so the old `user_ctx` can then be freed.
// A delay returned by an `on_wake` that was replaced meanwhile is dropped.
// Its return value is a RELATIVE delay in milliseconds from when it returns (no shared clock base):
// - `< 0`: no timer; sleep until the next message, `mb_core_wake()` or `mb_core_stop()`;
// - `0`: run `on_wake` again right away (after the queued messages, `CORE_MSG_FIRST_CAP` at most);
// - `> 0`: run `on_wake` again after that many milliseconds (measured on a monotonic clock) unless
//   something wakes it earlier; each `on_wake` return replaces the previous deadline.
typedef int64_t (*mb_core_driver_wake_fn)(void *user_ctx);

void mb_core_register_wake(mb_core_driver_wake_fn on_wake, void *user_ctx);

// ── Memory trim slot ──
//
// The core's worker thread keeps freed memory in caches of its own (the Pion runtime's per-thread slab lists), which
// only that thread gives back: a trim the UI thread makes reaches it only as it trims itself. So each time the worker
// is about to sleep after work (an `on_send` or `on_wake` since it last slept), with the queue empty and no wake
// pending, it calls one of these with the internal mutex unlocked, then looks at the queue again before sleeping:
// - `on_trim_all` (`pion_rt_trim`: every cache, the process's included) when there was work since the last one and
//   `mb_core_set_trim_interval_ms` (30 s by default) has passed since it last ran; with work left untrimmed, the
//   worker wakes for it once that interval is up;
// - else `on_trim_thread` (`pion_rt_trim_thread`: this thread's caches, one atomic read when nothing asked for a trim).
// Either may be NULL; `mb_core_register_trim(NULL, NULL)` stops them. Neither runs between queued messages, so a burst
// costs nothing more. They take no context: a function replaced while it runs only returns.
typedef void (*mb_core_trim_fn)(void);

void mb_core_register_trim(mb_core_trim_fn on_trim_thread, mb_core_trim_fn on_trim_all);
void mb_core_set_trim_interval_ms(int64_t interval_ms);
void mb_core_register_screen_ack_wait(
    mb_core_driver_screen_ack_wait_fn on_screen_ack_wait,
    void *user_ctx);
void mb_core_wake(void);
int mb_core_emit(const char *json, size_t len, const uint8_t *bytes, size_t blen);
int mb_core_deliver_media(
    uint64_t call,
    int kind,
    int key,
    uint64_t seq,
    uint64_t ts,
    const uint8_t *bytes,
    size_t len);

// ── Internal queue & state ──

typedef struct core_msg_node {
    struct core_msg_node *next;
    char *json;
    size_t len;
    uint8_t *bytes;
    size_t blen;
    // bytes came beside it, none of them included (`bytes` NULL when none): passed on as bytes, never as none
    int has_bytes;
    // when `mb_core_send` queued it (`uptime_now_ns`): how long it waited is told to the driver (`mb_core_taken_wait_ms`)
    int64_t queued_ns;
    // what it is to the queue's order (`classify_core_msg`, `queue_locked`)
    uint8_t prio;
    // how many chat subscriptions went before it (an other topic's subscription), at most `CORE_SUB_BYPASS_CAP`
    uint8_t bypass_count;
    // its `id`, and the `from` a keyed subscription names (an id), where it says them
    int has_id;
    int has_from;
    int64_t msg_id;
    int64_t from_id;
} core_msg_node_t;

// ── Where a message stands in the queue ──
//
// Opening a chat sends its `chat` subscription with the page's other ones (`chats`, `stations`, `longJobs`, …) as the
// workspace's pages mount: in arrival order, the chat's first view waited for all of them. A chat's subscription goes
// before the other subscriptions queued last before it (and the calls read as one, `CORE_MSG_PRIO_OTHER_SUB`).
// Only an adjacent `chat.window` can move with it. Messages the bridge cannot read for certain stay in place.
#define CORE_MSG_PRIO_BARRIER 0
#define CORE_MSG_PRIO_OTHER_SUB 1
#define CORE_MSG_PRIO_CHAT_SUB 2
#define CORE_MSG_PRIO_CHAT_WINDOW 3
// Times one subscription is passed over, so a stream of chats opened never holds the others for ever.
#define CORE_SUB_BYPASS_CAP 4
// Nesting a message's JSON may have for this bridge to read it (deeper: it keeps its place).
#define CORE_SCAN_DEPTH_MOST 32

// The calls a chat's subscription may go before, as an other topic's subscription: what they write is read by no
// `chat` topic (`core_runtime`'s `dispatch.pion` `prefs_follower_needed`: a chat follows only `chatTabs`,
// `stationUpdatesDismissed` and the language of the prefs), so the chat's first view is the same before or after.
// `inbox.keep` keeps a workspace's inbox record alone; `prefs.set` only where every key it sets is one of these, the
// page's chrome and looks (its `fill` a bool beside one at least). Any other key, one not known yet, one spelt with an
// escape or said twice: it keeps its place.
static const char *const CORE_PREFS_UI_KEYS[] = {
    "barsBy", "sidebars", "listFilter", "listScope", "onlyMine", "onlyWatching", "jobsSeen", "trouble", "remoteTabs",
    "boardViews", "boardGroups", "boardShowEmpty", "driveViews", "driveFavorites", "driveFavoritesHidden", "reader",
    "terminalZoom", "cpuDial", "shareLook", "workspaceWindows", "workspacePinned", "workspaceOrder", "loneWindows",
    "dropFiles", "monoidHintDismissed", "christmasRecapSeen", "appearance", "fonts", "typography", "badge",
    "badgeKinds", "screenQuality", "screenFps", "screenBitrate", "screenTouch", "screenKeepCtrl", "screenKeyMap",
    "screenHoldMenu", "screenChroma444", "screenGamepadMouse", "classic",
};
#define CORE_PREFS_UI_KEY_COUNT (sizeof(CORE_PREFS_UI_KEYS) / sizeof(CORE_PREFS_UI_KEYS[0]))
// (each key's bit in a `uint64_t` says it was seen: a key said twice keeps its place)
typedef char core_prefs_ui_keys_fit[CORE_PREFS_UI_KEY_COUNT <= 64 ? 1 : -1];

// The call a message names, as the queue reads it.
#define CORE_CALL_INBOX_KEEP 1
#define CORE_CALL_PREFS_SET 2
#define CORE_CALL_CHAT_WINDOW 3

typedef struct core_scan {
    const char *p;
    const char *end;
} core_scan_t;

static void scan_ws(core_scan_t *s) {
    while (s->p < s->end && (*s->p == ' ' || *s->p == '\t' || *s->p == '\n' || *s->p == '\r')) {
        s->p++;
    }
}

static int scan_hex(char c) {
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

// A string at `s->p` (its opening quote): its raw contents in `*out`/`*out_len`, `*escaped` set where it holds an
// escape (never compared then). 0 where it is not a whole JSON string.
static int scan_string(core_scan_t *s, const char **out, size_t *out_len, int *escaped) {
    if (s->p >= s->end || *s->p != '"') {
        return 0;
    }
    s->p++;
    const char *from = s->p;
    *escaped = 0;
    while (s->p < s->end) {
        unsigned char c = (unsigned char)*s->p;
        if (c == '"') {
            *out = from;
            *out_len = (size_t)(s->p - from);
            s->p++;
            return 1;
        }
        if (c < 0x20) {
            return 0;
        }
        if (c == '\\') {
            *escaped = 1;
            s->p++;
            if (s->p >= s->end) {
                return 0;
            }
            char e = *s->p;
            if (e == 'u') {
                if (s->end - s->p < 5) {
                    return 0;
                }
                for (int i = 1; i <= 4; i++) {
                    if (!scan_hex(s->p[i])) {
                        return 0;
                    }
                }
                s->p += 4;
            } else if (e != '"' && e != '\\' && e != '/' && e != 'b' && e != 'f' && e != 'n' && e != 'r' && e != 't') {
                return 0;
            }
        }
        s->p++;
    }
    return 0;
}

// A whole JSON number at `s->p`: an integer alone (no fraction or exponent) in `*out`, `*is_int` 0 for any other.
static int scan_number(core_scan_t *s, int *is_int, int64_t *out) {
    int neg = 0;
    if (s->p < s->end && *s->p == '-') {
        neg = 1;
        s->p++;
    }
    if (s->p >= s->end || *s->p < '0' || *s->p > '9') {
        return 0;
    }
    int overflow = 0;
    uint64_t v = 0;
    if (*s->p == '0') {
        s->p++;
    } else {
        while (s->p < s->end && *s->p >= '0' && *s->p <= '9') {
            uint64_t d = (uint64_t)(*s->p - '0');
            if (v > (UINT64_C(9223372036854775807) - d) / 10) {
                overflow = 1;
            } else {
                v = v * 10 + d;
            }
            s->p++;
        }
    }
    int integral = 1;
    if (s->p < s->end && *s->p == '.') {
        integral = 0;
        s->p++;
        if (s->p >= s->end || *s->p < '0' || *s->p > '9') {
            return 0;
        }
        while (s->p < s->end && *s->p >= '0' && *s->p <= '9') {
            s->p++;
        }
    }
    if (s->p < s->end && (*s->p == 'e' || *s->p == 'E')) {
        integral = 0;
        s->p++;
        if (s->p < s->end && (*s->p == '+' || *s->p == '-')) {
            s->p++;
        }
        if (s->p >= s->end || *s->p < '0' || *s->p > '9') {
            return 0;
        }
        while (s->p < s->end && *s->p >= '0' && *s->p <= '9') {
            s->p++;
        }
    }
    *is_int = integral && !overflow;
    *out = neg ? -(int64_t)v : (int64_t)v;
    return 1;
}

static int scan_word(core_scan_t *s, const char *w) {
    size_t n = strlen(w);
    if ((size_t)(s->end - s->p) < n || memcmp(s->p, w, n) != 0) {
        return 0;
    }
    s->p += n;
    return 1;
}

static int scan_value(core_scan_t *s, int depth);

// An object or array at `s->p`, skipped whole.
static int scan_container(core_scan_t *s, int depth) {
    if (depth >= CORE_SCAN_DEPTH_MOST) {
        return 0;
    }
    char open = *s->p;
    char close = open == '{' ? '}' : ']';
    s->p++;
    scan_ws(s);
    if (s->p < s->end && *s->p == close) {
        s->p++;
        return 1;
    }
    for (;;) {
        if (open == '{') {
            const char *k;
            size_t kn;
            int esc;
            if (!scan_string(s, &k, &kn, &esc)) {
                return 0;
            }
            scan_ws(s);
            if (s->p >= s->end || *s->p != ':') {
                return 0;
            }
            s->p++;
            scan_ws(s);
        }
        if (!scan_value(s, depth + 1)) {
            return 0;
        }
        scan_ws(s);
        if (s->p >= s->end) {
            return 0;
        }
        if (*s->p == ',') {
            s->p++;
            scan_ws(s);
            continue;
        }
        if (*s->p == close) {
            s->p++;
            return 1;
        }
        return 0;
    }
}

// Any JSON value at `s->p`, skipped whole.
static int scan_value(core_scan_t *s, int depth) {
    if (s->p >= s->end) {
        return 0;
    }
    char c = *s->p;
    if (c == '{' || c == '[') {
        return scan_container(s, depth);
    }
    if (c == '"') {
        const char *v;
        size_t vn;
        int esc;
        return scan_string(s, &v, &vn, &esc);
    }
    if (c == '-' || (c >= '0' && c <= '9')) {
        int is_int;
        int64_t n;
        return scan_number(s, &is_int, &n);
    }
    return scan_word(s, "true") || scan_word(s, "false") || scan_word(s, "null");
}

static int key_is(const char *k, size_t kn, const char *w) {
    size_t n = strlen(w);
    return kn == n && memcmp(k, w, n) == 0;
}

// The `topic` a `subscribe` object at `s->p` names: `CORE_MSG_PRIO_CHAT_SUB` for "chat", `CORE_MSG_PRIO_OTHER_SUB`
// for any other, `CORE_MSG_PRIO_BARRIER` where it names none for certain.
static uint8_t scan_subscribe(core_scan_t *s) {
    if (s->p >= s->end || *s->p != '{') {
        return CORE_MSG_PRIO_BARRIER;
    }
    s->p++;
    scan_ws(s);
    uint8_t prio = CORE_MSG_PRIO_BARRIER;
    int seen_topic = 0;
    if (s->p < s->end && *s->p == '}') {
        s->p++;
        return CORE_MSG_PRIO_BARRIER;
    }
    for (;;) {
        const char *k;
        size_t kn;
        int esc;
        if (!scan_string(s, &k, &kn, &esc) || esc) {
            return CORE_MSG_PRIO_BARRIER;
        }
        scan_ws(s);
        if (s->p >= s->end || *s->p != ':') {
            return CORE_MSG_PRIO_BARRIER;
        }
        s->p++;
        scan_ws(s);
        if (key_is(k, kn, "topic")) {
            const char *v;
            size_t vn;
            int vesc;
            if (seen_topic || !scan_string(s, &v, &vn, &vesc) || vesc || vn == 0) {
                return CORE_MSG_PRIO_BARRIER;
            }
            seen_topic = 1;
            prio = key_is(v, vn, "chat") ? CORE_MSG_PRIO_CHAT_SUB : CORE_MSG_PRIO_OTHER_SUB;
        } else if (!scan_value(s, 2)) {
            return CORE_MSG_PRIO_BARRIER;
        }
        scan_ws(s);
        if (s->p >= s->end) {
            return CORE_MSG_PRIO_BARRIER;
        }
        if (*s->p == ',') {
            s->p++;
            scan_ws(s);
            continue;
        }
        if (*s->p == '}') {
            s->p++;
            return prio;
        }
        return CORE_MSG_PRIO_BARRIER;
    }
}

// The `params` of a `prefs.set` at `s->p`, skipped whole: 0 where it is no whole JSON value; else 1, `*ui_only` set
// where it is an object of `CORE_PREFS_UI_KEYS` alone (one at least, each said once and spelt with no escape) and a
// `fill` said once as a bool.
static int scan_prefs_params(core_scan_t *s, int *ui_only) {
    *ui_only = 0;
    if (s->p >= s->end || *s->p != '{') {
        return scan_value(s, 1);
    }
    s->p++;
    scan_ws(s);
    int ok = 1;
    int seen_fill = 0;
    uint64_t seen = 0;
    if (s->p < s->end && *s->p == '}') {
        s->p++;
        return 1;
    }
    for (;;) {
        const char *k;
        size_t kn;
        int esc;
        if (!scan_string(s, &k, &kn, &esc)) {
            return 0;
        }
        scan_ws(s);
        if (s->p >= s->end || *s->p != ':') {
            return 0;
        }
        s->p++;
        scan_ws(s);
        const char *v = s->p;
        if (!scan_value(s, 2)) {
            return 0;
        }
        if (esc) {
            ok = 0;
        } else if (key_is(k, kn, "fill")) {
            size_t vn = (size_t)(s->p - v);
            int is_bool = (vn == 4 && memcmp(v, "true", 4) == 0) || (vn == 5 && memcmp(v, "false", 5) == 0);
            if (seen_fill || !is_bool) {
                ok = 0;
            }
            seen_fill = 1;
        } else {
            size_t at = 0;
            while (at < CORE_PREFS_UI_KEY_COUNT && !key_is(k, kn, CORE_PREFS_UI_KEYS[at])) {
                at++;
            }
            if (at == CORE_PREFS_UI_KEY_COUNT || (seen & (UINT64_C(1) << at)) != 0) {
                ok = 0;
            } else {
                seen |= UINT64_C(1) << at;
            }
        }
        scan_ws(s);
        if (s->p >= s->end) {
            return 0;
        }
        if (*s->p == ',') {
            s->p++;
            scan_ws(s);
            continue;
        }
        if (*s->p == '}') {
            s->p++;
            *ui_only = ok && seen != 0;
            return 1;
        }
        return 0;
    }
}

// What a message is to the queue's order, read without allocating: a subscription (a chat's, or another topic's) only
// where its whole JSON is one object read for certain with an integer `id`, a `subscribe` naming its `topic` and no
// `call`, `unsubscribe` or `cancel`, no key said twice or spelt with an escape, and no bytes beside it; a call no chat
// reads the writes of (`CORE_CALL_INBOX_KEEP`, `CORE_CALL_PREFS_SET` of `scan_prefs_params`'s UI keys alone) as an other
// topic's subscription, read as strictly, with no `subscribe` or `from`. A `chat.window` with object params can
// move only with the next chat subscription. All other calls are barriers.
// `*out_from` is a keyed subscription's `from` where it says one.
static uint8_t classify_core_msg(
    const char *json,
    size_t len,
    int has_bytes,
    int *out_has_id,
    int64_t *out_id,
    int *out_has_from,
    int64_t *out_from) {
    *out_has_id = 0;
    *out_id = 0;
    *out_has_from = 0;
    *out_from = 0;
    if (has_bytes || json == NULL || len == 0) {
        return CORE_MSG_PRIO_BARRIER;
    }
    core_scan_t s = {json, json + len};
    scan_ws(&s);
    if (s.p >= s.end || *s.p != '{') {
        return CORE_MSG_PRIO_BARRIER;
    }
    s.p++;
    scan_ws(&s);
    int seen_id = 0;
    int seen_from = 0;
    int seen_sub = 0;
    int call = 0;
    int seen_params = 0;
    int params_object = 0;
    int params_ui = 0;
    int64_t id = 0;
    int64_t from = 0;
    uint8_t prio = CORE_MSG_PRIO_BARRIER;
    if (s.p < s.end && *s.p == '}') {
        return CORE_MSG_PRIO_BARRIER;
    }
    for (;;) {
        const char *k;
        size_t kn;
        int esc;
        if (!scan_string(&s, &k, &kn, &esc) || esc) {
            return CORE_MSG_PRIO_BARRIER;
        }
        scan_ws(&s);
        if (s.p >= s.end || *s.p != ':') {
            return CORE_MSG_PRIO_BARRIER;
        }
        s.p++;
        scan_ws(&s);
        if (key_is(k, kn, "unsubscribe") || key_is(k, kn, "cancel")) {
            return CORE_MSG_PRIO_BARRIER;
        }
        if (key_is(k, kn, "call")) {
            const char *v;
            size_t vn;
            int vesc;
            if (call != 0 || !scan_string(&s, &v, &vn, &vesc) || vesc) {
                return CORE_MSG_PRIO_BARRIER;
            }
            if (key_is(v, vn, "inbox.keep")) {
                call = CORE_CALL_INBOX_KEEP;
            } else if (key_is(v, vn, "prefs.set")) {
                call = CORE_CALL_PREFS_SET;
            } else if (key_is(v, vn, "chat.window")) {
                call = CORE_CALL_CHAT_WINDOW;
            } else {
                return CORE_MSG_PRIO_BARRIER;
            }
        } else if (key_is(k, kn, "params")) {
            params_object = s.p < s.end && *s.p == '{';
            if (seen_params || !scan_prefs_params(&s, &params_ui)) {
                return CORE_MSG_PRIO_BARRIER;
            }
            seen_params = 1;
        } else if (key_is(k, kn, "id") || key_is(k, kn, "from")) {
            int is_from = key_is(k, kn, "from");
            int is_int = 0;
            int64_t n = 0;
            if ((is_from ? seen_from : seen_id) || s.p >= s.end || !(*s.p == '-' || (*s.p >= '0' && *s.p <= '9')) ||
                !scan_number(&s, &is_int, &n) || !is_int || n < 0) {
                return CORE_MSG_PRIO_BARRIER;
            }
            if (is_from) {
                seen_from = 1;
                from = n;
            } else {
                seen_id = 1;
                id = n;
            }
        } else if (key_is(k, kn, "subscribe")) {
            if (seen_sub) {
                return CORE_MSG_PRIO_BARRIER;
            }
            seen_sub = 1;
            prio = scan_subscribe(&s);
            if (prio == CORE_MSG_PRIO_BARRIER) {
                return CORE_MSG_PRIO_BARRIER;
            }
        } else if (!scan_value(&s, 1)) {
            return CORE_MSG_PRIO_BARRIER;
        }
        scan_ws(&s);
        if (s.p >= s.end) {
            return CORE_MSG_PRIO_BARRIER;
        }
        if (*s.p == ',') {
            s.p++;
            scan_ws(&s);
            continue;
        }
        if (*s.p == '}') {
            s.p++;
            break;
        }
        return CORE_MSG_PRIO_BARRIER;
    }
    scan_ws(&s);
    if (s.p != s.end || !seen_id) {
        return CORE_MSG_PRIO_BARRIER;
    }
    if (call != 0) {
        if (seen_sub || seen_from || (call == CORE_CALL_PREFS_SET && !(seen_params && params_ui))) {
            return CORE_MSG_PRIO_BARRIER;
        }
        if (call == CORE_CALL_CHAT_WINDOW && (!seen_params || !params_object)) {
            return CORE_MSG_PRIO_BARRIER;
        }
        prio = call == CORE_CALL_CHAT_WINDOW ? CORE_MSG_PRIO_CHAT_WINDOW : CORE_MSG_PRIO_OTHER_SUB;
    } else if (!seen_sub) {
        return CORE_MSG_PRIO_BARRIER;
    }
    *out_has_id = 1;
    *out_id = id;
    *out_has_from = seen_from;
    *out_from = from;
    return prio;
}

// Whether `node` (a chat subscription or its window) may go before `cur`, a queued subscription passed over fewer
// than `CORE_SUB_BYPASS_CAP` times, naming none of its ids.
static int may_pass(const core_msg_node_t *cur, const core_msg_node_t *node) {
    if (cur->prio != CORE_MSG_PRIO_OTHER_SUB || cur->bypass_count >= CORE_SUB_BYPASS_CAP) {
        return 0;
    }
    if (cur->msg_id == node->msg_id || (node->has_from && cur->msg_id == node->from_id) ||
        (cur->has_from && cur->from_id == node->msg_id)) {
        return 0;
    }
    return 1;
}

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
// Initialized by `ensure_cond_init` (on a monotonic clock where `pthread_cond_timedwait` allows it).
static pthread_cond_t g_cond;
static pthread_once_t g_cond_once = PTHREAD_ONCE_INIT;
static pthread_cond_t g_ready_cond = PTHREAD_COND_INITIALIZER;
static pthread_cond_t g_emit_done = PTHREAD_COND_INITIALIZER;
static pthread_cond_t g_stopped_cond = PTHREAD_COND_INITIALIZER;
static pthread_cond_t g_wake_done = PTHREAD_COND_INITIALIZER;

static int g_started = 0;
static int g_ready = 0;
static int g_stopping = 0;
static int g_in_flight_emits = 0;
// Counts finished stops, so a concurrent `mb_core_stop` waits for the stop it saw, not a later one.
static uint64_t g_stops_done = 0;
static pthread_t g_worker;

#if defined(__APPLE__) && (TARGET_OS_IPHONE || defined(CORE_WATCH_TEST))
// Writers own g_lock. Odd means work is outstanding. Only worker progress
// changes an odd ticket: more messages behind a stuck one must not reset it.
// Hosts without a watchdog (e.g. standalone drivers) need no extra linkage.
static void (*g_watch_start)(void);
static uint64_t g_ticket;
// g_ready lets the caller return before on_start runs. Migrations in
// on_start are neither an idle point for a join nor an interactive turn.
static int g_watch_ready;

// A process-lifetime callback, installed before start. It only schedules a
// probe and must never wait for the worker or call back into the core.
void mb_core_register_watch(void (*start)(void)) {
    pthread_mutex_lock(&g_lock);
    g_watch_start = start;
    pthread_mutex_unlock(&g_lock);
}

uint64_t mb_core_watch_ticket(void) {
    return __atomic_load_n(&g_ticket, __ATOMIC_ACQUIRE);
}

static void watch_work(int progress) {
    if (!g_watch_ready) return;
    uint64_t ticket = mb_core_watch_ticket();
    if (!(ticket & 1)) {
        __atomic_store_n(&g_ticket, ticket + 1, __ATOMIC_RELEASE);
        if (g_watch_start) g_watch_start();
    } else if (progress) {
        __atomic_store_n(&g_ticket, ticket + 2, __ATOMIC_RELEASE);
    }
}

static void watch_idle(void) {
    uint64_t ticket = mb_core_watch_ticket();
    if (ticket & 1) __atomic_store_n(&g_ticket, ticket + 1, __ATOMIC_RELEASE);
}

int mb_core_watch_nudge(uint64_t ticket) {
    if (pthread_mutex_trylock(&g_lock) != 0) return 0;
    int pending = (ticket & 1) && ticket == mb_core_watch_ticket() && g_started && !g_stopping;
    if (pending) pthread_cond_broadcast(&g_cond);
    pthread_mutex_unlock(&g_lock);
    return pending;
}
static void watch_ready(int ready) {
    g_watch_ready = ready;
    if (!ready) watch_idle();
}
#else
#define watch_ready(ready) ((void)0)
#define watch_work(progress) ((void)0)
#define watch_idle() ((void)0)
#endif

static char *g_data_dir = NULL;
static char *g_cloud_origin = NULL;
static int g_beta = 0;
static int g_push_only;

// The driver reads this during on_start. stop joins the worker before the next start.
int mb_core_started_for_push(void) {
    pthread_mutex_lock(&g_lock);
    int push_only = g_push_only;
    pthread_mutex_unlock(&g_lock);
    return push_only;
}
static mb_core_message_fn g_on_message = NULL;
static void *g_msg_ctx = NULL;

static core_msg_node_t *g_head = NULL;
static core_msg_node_t *g_tail = NULL;

static mb_core_driver_t g_driver = {NULL, NULL, NULL, NULL, NULL, NULL};
static mb_core_driver_screen_ack_wait_fn g_screen_ack_wait = NULL;
static void *g_screen_ack_wait_ctx = NULL;
static mb_core_media_fn g_media_fn = NULL;

static mb_core_driver_wake_fn g_wake_fn = NULL;
static void *g_wake_ctx = NULL;
// Set by `mb_core_wake`, registration and start: runs `on_wake` in turn with queued messages.
static int g_wake_pending = 0;
// Set after `on_send`: runs `on_wake` once the queue has drained.
static int g_sent_wake_pending = 0;
static int g_has_deadline = 0;
static int64_t g_deadline_ns = 0;
static int g_in_flight_wake = 0;
// Messages queued and not yet taken, read without the lock by `mb_core_queued` (`on_wake` yields to them).
static volatile int64_t g_queued = 0;
// Of those, the chats being opened (`CORE_MSG_PRIO_CHAT_SUB`), read the same way by `mb_core_open_waiting`.
static volatile int64_t g_open_waiting = 0;
// How long the message `on_send` runs now waited in the queue (ms), set by the worker before each `on_send`.
static int64_t g_taken_wait_ms = 0;

static mb_core_trim_fn g_trim_thread_fn = NULL;
static mb_core_trim_fn g_trim_all_fn = NULL;
// Least time between two `on_trim_all` calls.
#define CORE_TRIM_ALL_INTERVAL_MS ((int64_t)30000)
static int64_t g_trim_interval_ns = CORE_TRIM_ALL_INTERVAL_MS * 1000000LL;

static void init_cond_once(void) {
    pthread_condattr_t attr;
    if (pthread_condattr_init(&attr) != 0) {
        abort();
    }
#if !defined(__APPLE__)
    // Deadlines are on `CLOCK_MONOTONIC`, so wall-clock changes never stretch a timed wait.
    if (pthread_condattr_setclock(&attr, CLOCK_MONOTONIC) != 0) {
        abort();
    }
#endif
    if (pthread_cond_init(&g_cond, &attr) != 0) {
        abort();
    }
    (void)pthread_condattr_destroy(&attr);
}

static void ensure_cond_init(void) {
    (void)pthread_once(&g_cond_once, init_cond_once);
}

// Messages handled before an after-`on_send` `on_wake` runs even though the queue is not empty.
#define CORE_SEND_BURST_CAP 16

// Queued messages handled in a row before a due timer or pending wake takes its turn: the page's messages
// go first, and a timer still runs once this many have.
#define CORE_MSG_FIRST_CAP 8

// Delays beyond this (about 100 years) are clamped so deadline arithmetic never overflows.
#define CORE_WAKE_DELAY_MOST_MS ((int64_t)3155760000000LL)

static int64_t mono_now_ns(void) {
    struct timespec ts;
    (void)clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec;
}

// Awake-only monotonic clock in nanoseconds for queue-wait attribution (`queued_ms`), aligned with
// `pion_core_mono_us()` and `core_steps.pion`. Condition-variable deadlines remain on `mono_now_ns()`.
static int64_t uptime_now_ns(void) {
    struct timespec ts;
#if defined(__APPLE__) && defined(CLOCK_UPTIME_RAW)
    if (clock_gettime(CLOCK_UPTIME_RAW, &ts) != 0) {
        return 0;
    }
#else
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
        return 0;
    }
#endif
    return (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec;
}

// Waits on `g_cond` (holding `g_lock`) until the monotonic `deadline_ns`, `now_ns` being earlier.
// Callers re-check every condition afterwards, so spurious wakeups only cause one more loop round.
static void timed_wait_locked(int64_t deadline_ns, int64_t now_ns) {
    struct timespec ts;
#if defined(__APPLE__)
    int64_t rem_ns = deadline_ns - now_ns;
    ts.tv_sec = (time_t)(rem_ns / 1000000000LL);
    ts.tv_nsec = (long)(rem_ns % 1000000000LL);
    (void)pthread_cond_timedwait_relative_np(&g_cond, &g_lock, &ts);
#else
    (void)now_ns;
    ts.tv_sec = (time_t)(deadline_ns / 1000000000LL);
    ts.tv_nsec = (long)(deadline_ns % 1000000000LL);
    (void)pthread_cond_timedwait(&g_cond, &g_lock, &ts);
#endif
}

// Records the delay `on_wake` returned (see the contract above). Holds `g_lock`.
static void arm_wake_locked(int64_t delay_ms) {
    if (delay_ms < 0) {
        g_has_deadline = 0;
        return;
    }
    if (delay_ms > CORE_WAKE_DELAY_MOST_MS) {
        delay_ms = CORE_WAKE_DELAY_MOST_MS;
    }
    g_has_deadline = 1;
    g_deadline_ns = mono_now_ns() + delay_ms * 1000000LL;
}

static char *dup_cstr(const char *s) {
    if (s == NULL) {
        return NULL;
    }
    size_t n = strlen(s);
    char *out = (char *)malloc(n + 1);
    if (out == NULL) {
        abort();
    }
    memcpy(out, s, n + 1);
    return out;
}

static void free_msg_node(core_msg_node_t *node) {
    if (node == NULL) {
        return;
    }
    free(node->json);
    free(node->bytes);
    free(node);
}

static void drain_queue_locked(void) {
    core_msg_node_t *cur = g_head;
    g_head = NULL;
    g_tail = NULL;
    __atomic_store_n(&g_queued, 0, __ATOMIC_RELEASE);
    __atomic_store_n(&g_open_waiting, 0, __ATOMIC_RELEASE);
    g_taken_wait_ms = 0;
    while (cur != NULL) {
        core_msg_node_t *next = cur->next;
        free_msg_node(cur);
        cur = next;
    }
}

void mb_core_register_driver(const mb_core_driver_t *driver) {
    pthread_mutex_lock(&g_lock);
    if (driver != NULL) {
        g_driver = *driver;
    } else {
        memset(&g_driver, 0, sizeof(g_driver));
        g_screen_ack_wait = NULL;
        g_screen_ack_wait_ctx = NULL;
    }
    pthread_mutex_unlock(&g_lock);
}

void mb_core_register_wake(mb_core_driver_wake_fn on_wake, void *user_ctx) {
    ensure_cond_init();
    pthread_mutex_lock(&g_lock);
    g_wake_fn = on_wake;
    g_wake_ctx = on_wake != NULL ? user_ctx : NULL;
    if (on_wake != NULL) {
        // A driver attached to a running core gets its first `on_wake` to arm timers.
        if (g_started && !g_stopping) {
            watch_work(0);
            g_wake_pending = 1;
        }
    } else {
        g_wake_pending = 0;
        g_sent_wake_pending = 0;
        g_has_deadline = 0;
    }
    pthread_cond_signal(&g_cond);
    // `g_worker` is valid whenever an `on_wake` is in flight. The worker itself never waits for its
    // own callout (it may re-register from inside `on_wake` or `on_send`).
    while (g_in_flight_wake && !pthread_equal(pthread_self(), g_worker)) {
        pthread_cond_wait(&g_wake_done, &g_lock);
    }
    pthread_mutex_unlock(&g_lock);
}

void mb_core_register_trim(mb_core_trim_fn on_trim_thread, mb_core_trim_fn on_trim_all) {
    ensure_cond_init();
    pthread_mutex_lock(&g_lock);
    g_trim_thread_fn = on_trim_thread;
    g_trim_all_fn = on_trim_all;
    // a sleeping worker works out again what it waits for
    if (g_started && !g_stopping) {
        pthread_cond_signal(&g_cond);
    }
    pthread_mutex_unlock(&g_lock);
}

void mb_core_set_trim_interval_ms(int64_t interval_ms) {
    if (interval_ms < 0) {
        interval_ms = 0;
    }
    if (interval_ms > CORE_WAKE_DELAY_MOST_MS) {
        interval_ms = CORE_WAKE_DELAY_MOST_MS;
    }
    ensure_cond_init();
    pthread_mutex_lock(&g_lock);
    g_trim_interval_ns = interval_ms * 1000000LL;
    // a sleeping worker works out again when its whole trim is due
    if (g_started && !g_stopping) {
        pthread_cond_signal(&g_cond);
    }
    pthread_mutex_unlock(&g_lock);
}

void mb_core_wake(void) {
    ensure_cond_init();
    pthread_mutex_lock(&g_lock);
    if (g_started && !g_stopping) {
        watch_work(0);
        g_wake_pending = 1;
        pthread_cond_signal(&g_cond);
    }
    pthread_mutex_unlock(&g_lock);
}

int mb_core_emit(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
    if (json == NULL && len > 0) {
        return 0;
    }
    pthread_mutex_lock(&g_lock);
    if (!g_started || g_stopping || g_on_message == NULL) {
        pthread_mutex_unlock(&g_lock);
        return 0;
    }
    mb_core_message_fn cb = g_on_message;
    void *ctx = g_msg_ctx;
    g_in_flight_emits += 1;
    pthread_mutex_unlock(&g_lock);

    cb(json, len, bytes, blen, ctx);

    pthread_mutex_lock(&g_lock);
    g_in_flight_emits -= 1;
    if (g_in_flight_emits == 0) {
        pthread_cond_broadcast(&g_emit_done);
    }
    pthread_mutex_unlock(&g_lock);
    return 1;
}

int mb_core_deliver_media(
    uint64_t call,
    int kind,
    int key,
    uint64_t seq,
    uint64_t ts,
    const uint8_t *bytes,
    size_t len) {
    pthread_mutex_lock(&g_lock);
    mb_core_media_fn fn = g_media_fn;
    pthread_mutex_unlock(&g_lock);
    if (fn == NULL) {
        return 0;
    }
    return fn(call, kind, key, seq, ts, bytes, len);
}

// The core's thread as the TypeScript core's hosts put theirs (`client/hermes-host/android_core.c` `engine_thread`,
// `apple_core.mm`): named, and ahead of the app's own background threads, behind the two the frame is drawn by. What
// the screen waits for (a chat's first view, a bar's list) is answered here; left at the default, a phone's scheduler
// keeps it on its slow cores while the app is in front.
static void core_worker_rank(void) {
#if defined(__ANDROID__)
    pthread_setname_np(pthread_self(), "stillfail-core");
    (void)setpriority(PRIO_PROCESS, (id_t)gettid(), -4); // THREAD_PRIORITY_DISPLAY
#elif defined(__APPLE__)
    pthread_setname_np("still.fail core");
    (void)pthread_set_qos_class_self_np(QOS_CLASS_USER_INITIATED, 0);
#endif
}

static void *core_worker_main(void *arg) {
    (void)arg;
    core_worker_rank();
    pthread_mutex_lock(&g_lock);
    char *dir = dup_cstr(g_data_dir);
    char *origin = dup_cstr(g_cloud_origin);
    int beta = g_beta;
    mb_core_driver_t drv = g_driver;
    g_ready = 1;
    pthread_cond_broadcast(&g_ready_cond);
    pthread_mutex_unlock(&g_lock);

    if (dir == NULL || dir[0] == '\0') {
        static const char fatal_msg[] = "{\"fatal\":\"missing data_dir\"}";
        (void)mb_core_emit(fatal_msg, sizeof(fatal_msg) - 1, NULL, 0);
    } else if (drv.on_start != NULL) {
        drv.on_start(dir, origin != NULL ? origin : "", beta, drv.user_ctx);
    }

    pthread_mutex_lock(&g_lock);
    watch_ready(!g_stopping);
    // First `on_wake` right after `on_start` lets the driver arm its timers.
    g_wake_pending = 1;
    // Messages handled since the last `on_wake`.
    int sent_since_wake = 0;
    // Work (`on_start`, `on_send`, `on_wake`) since the last `on_trim_all`, and since the worker last trimmed before
    // sleeping.
    int did_work_since_trim = 1;
    int idle_trimmed = 0;
    int64_t last_full_trim_ns = 0;
    for (;;) {
        if (g_stopping) {
            break;
        }
        int64_t now = 0;
        int timer_due = 0;
        if (g_has_deadline) {
            now = mono_now_ns();
            timer_due = now >= g_deadline_ns;
        }
        int wake_due = timer_due || g_wake_pending ||
                       (g_sent_wake_pending && sent_since_wake >= CORE_SEND_BURST_CAP);
        // Queued messages first; a due timer or pending wake after `CORE_MSG_FIRST_CAP` of them in a row.
        if (g_head != NULL && (!wake_due || sent_since_wake < CORE_MSG_FIRST_CAP)) {
            sent_since_wake += 1;
            core_msg_node_t *node = g_head;
            g_head = node->next;
            if (g_head == NULL) {
                g_tail = NULL;
            }
            __atomic_sub_fetch(&g_queued, 1, __ATOMIC_RELEASE);
            if (node->prio == CORE_MSG_PRIO_CHAT_SUB) {
                __atomic_sub_fetch(&g_open_waiting, 1, __ATOMIC_RELEASE);
            }
            int64_t taken_ns = uptime_now_ns();
            int64_t wait_ns = (taken_ns > 0 && node->queued_ns > 0) ? (taken_ns - node->queued_ns) : 0;
            g_taken_wait_ms = wait_ns > 0 ? wait_ns / 1000000 : 0;
            watch_work(1);
            mb_core_driver_t cur_drv = g_driver;
            pthread_mutex_unlock(&g_lock);

            if (cur_drv.on_send != NULL) {
                static const uint8_t no_bytes = 0;
                const uint8_t *beside = node->has_bytes ? (node->bytes != NULL ? node->bytes : &no_bytes) : NULL;
                cur_drv.on_send(node->json, node->len, beside, node->blen, cur_drv.user_ctx);
            } else {
                static const char no_drv[] = "{\"fatal\":\"core driver not attached\"}";
                (void)mb_core_emit(no_drv, sizeof(no_drv) - 1, NULL, 0);
            }
            free_msg_node(node);
            // (what the message waited is its own: anything run after it, a wake or a routed delivery, says none)
            g_taken_wait_ms = 0;
            pthread_mutex_lock(&g_lock);
            did_work_since_trim = 1;
            idle_trimmed = 0;
            // `on_send` may have scheduled timers: ask `on_wake` for the new deadline once the queue
            // is drained (the queue is checked first, so a burst coalesces into one call).
            if (g_wake_fn != NULL) {
                g_sent_wake_pending = 1;
            }
            continue;
        }
        if (wake_due || g_sent_wake_pending) {
            sent_since_wake = 0;
            // Clear before calling out so a `mb_core_wake()` made while `on_wake` runs is kept.
            g_wake_pending = 0;
            g_sent_wake_pending = 0;
            g_has_deadline = 0;
            mb_core_driver_wake_fn wake_fn = g_wake_fn;
            void *wake_ctx = g_wake_ctx;
            if (wake_fn == NULL) {
                continue;
            }
            watch_work(1);
            g_in_flight_wake = 1;
            pthread_mutex_unlock(&g_lock);
            int64_t delay_ms = wake_fn(wake_ctx);
            pthread_mutex_lock(&g_lock);
            did_work_since_trim = 1;
            idle_trimmed = 0;
            g_in_flight_wake = 0;
            pthread_cond_broadcast(&g_wake_done);
            // A slot replaced or cleared meanwhile must not get the old callback's deadline.
            if (g_wake_fn == wake_fn && g_wake_ctx == wake_ctx && !g_stopping) {
                arm_wake_locked(delay_ms);
            }
            continue;
        }
        // Nothing to do: give memory back before sleeping (see `mb_core_register_trim`), then look again, so a
        // message or wake that came meanwhile is taken before any sleep.
        mb_core_trim_fn trim_all = g_trim_all_fn;
        mb_core_trim_fn trim_thread = g_trim_thread_fn;
        int full_waits = did_work_since_trim && trim_all != NULL;
        int64_t full_at = last_full_trim_ns + g_trim_interval_ns;
        if (full_waits || (!idle_trimmed && trim_thread != NULL)) {
            if (now == 0) {
                now = mono_now_ns();
            }
            int full_due = full_waits && (last_full_trim_ns == 0 || now >= full_at);
            if (full_due || !idle_trimmed) {
                mb_core_trim_fn trim = full_due ? trim_all : trim_thread;
                if (full_due) {
                    did_work_since_trim = 0;
                }
                idle_trimmed = 1;
                if (trim != NULL) {
                    watch_work(1);
                    pthread_mutex_unlock(&g_lock);
                    trim();
                    pthread_mutex_lock(&g_lock);
                    if (full_due) {
                        last_full_trim_ns = mono_now_ns();
                    }
                }
                continue;
            }
        }
        watch_idle();
        if (full_waits && (!g_has_deadline || full_at < g_deadline_ns)) {
            // Work left untrimmed: wake for `on_trim_all` once its interval is up (`now` read just above).
            timed_wait_locked(full_at, now);
        } else if (g_has_deadline) {
            timed_wait_locked(g_deadline_ns, now);
        } else {
            pthread_cond_wait(&g_cond, &g_lock);
        }
    }
    pthread_mutex_unlock(&g_lock);

    pthread_mutex_lock(&g_lock);
    mb_core_driver_t stop_drv = g_driver;
    pthread_mutex_unlock(&g_lock);
    if (stop_drv.on_stop != NULL) {
        stop_drv.on_stop(stop_drv.user_ctx);
    }

    free(dir);
    free(origin);
    return NULL;
}

// ── Public `host/core_api.h` 6-function C ABI ──

static void core_start(int push_only, const char *dir, const char *origin, int beta,
                       mb_core_message_fn on_message, void *ctx);

void mb_core_start(const char *dir, const char *origin, int beta, mb_core_message_fn on_message, void *ctx) {
    core_start(0, dir, origin, beta, on_message, ctx);
}

void mb_core_start_push_only(const char *dir, const char *origin, int beta, mb_core_message_fn on_message, void *ctx) {
    core_start(1, dir, origin, beta, on_message, ctx);
}

static void core_start(
    int push_only,
    const char *data_dir,
    const char *cloud_origin,
    int beta,
    mb_core_message_fn on_message,
    void *ctx) {
    ensure_cond_init();
    pthread_mutex_lock(&g_lock);
    // A stop under way finishes first; then this start goes ahead unless another start won.
    while (g_stopping) {
        pthread_cond_wait(&g_stopped_cond, &g_lock);
    }
    if (g_started) {
        pthread_mutex_unlock(&g_lock);
        return;
    }
    g_data_dir = dup_cstr(data_dir);
    g_cloud_origin = dup_cstr(cloud_origin);
    g_beta = beta;
    g_push_only = push_only;
    g_wake_pending = 0;
    g_sent_wake_pending = 0;
    g_has_deadline = 0;
    g_on_message = on_message;
    g_msg_ctx = ctx;
    g_stopping = 0;
    g_ready = 0;
    g_started = 1;

    if (pthread_create(&g_worker, NULL, core_worker_main, NULL) != 0) {
        g_started = 0;
        free(g_data_dir);
        free(g_cloud_origin);
        g_data_dir = NULL;
        g_cloud_origin = NULL;
        g_on_message = NULL;
        g_msg_ctx = NULL;
        pthread_mutex_unlock(&g_lock);
        if (on_message != NULL) {
            static const char err[] = "{\"fatal\":\"failed to start core thread\"}";
            on_message(err, sizeof(err) - 1, NULL, 0, ctx);
        }
        return;
    }

    while (!g_ready) {
        pthread_cond_wait(&g_ready_cond, &g_lock);
    }
    pthread_mutex_unlock(&g_lock);
}

// How many messages wait in the queue now: read by the driver's `on_wake` on the worker, with no lock, to give way to
// them between its own steps (`pion/client-core/packages/core_runtime/src/drain.pion`), so a burst of background work
// (a wake's answers, a stream's catch-up) never holds back what the app just asked.
int64_t mb_core_queued(void) {
    return __atomic_load_n(&g_queued, __ATOMIC_ACQUIRE);
}

// Where `g_queued` is, for the shell (`shell_native::set_waiting`): a statement the core runs under a budget that gives
// way does, while the app's messages wait.
const int64_t *mb_core_queued_word(void) {
    return (const int64_t *)&g_queued;
}

// How many of the messages waiting open a chat (its `subscribe`), read as `mb_core_queued` is: a chat list being made
// gives way to them part way through, and to nothing else (a word typed or sent never stops one).
int64_t mb_core_open_waiting(void) {
    return __atomic_load_n(&g_open_waiting, __ATOMIC_ACQUIRE);
}

// Where `g_open_waiting` is, for that list's statements (`shell_native::with_waiting`).
const int64_t *mb_core_open_waiting_word(void) {
    return (const int64_t *)&g_open_waiting;
}

// How long (ms) the message `on_send` runs now waited in the queue before the worker took it: read on the worker
// within `on_send` (a chat's opening tells it, `queued_ms`).
int64_t mb_core_taken_wait_ms(void) {
    return g_taken_wait_ms;
}

// Under `g_lock`, a window stays at the tail until a chat subscription arrives next. Move the pair, window first,
// only past messages both can pass. Each chat open counts once against each message it passes.
static void queue_locked(core_msg_node_t *node) {
    node->next = NULL;
    core_msg_node_t *anchor = NULL;
    if (node->prio == CORE_MSG_PRIO_CHAT_SUB) {
        core_msg_node_t *win = NULL;
        core_msg_node_t *prev_win = NULL;
        if (g_tail != NULL && g_tail->prio == CORE_MSG_PRIO_CHAT_WINDOW && g_tail->msg_id != node->msg_id &&
            (!node->has_from || g_tail->msg_id != node->from_id)) {
            win = g_tail;
        }
        for (core_msg_node_t *cur = g_head; cur != win; cur = cur->next) {
            prev_win = cur;
            if (!may_pass(cur, node) || (win != NULL && !may_pass(cur, win))) {
                anchor = cur;
            }
        }
        core_msg_node_t *first = anchor != NULL ? anchor->next : g_head;
        if (first != win) {
            core_msg_node_t *lead = node;
            if (win != NULL) {
                prev_win->next = NULL;
                g_tail = prev_win;
                win->next = node;
                lead = win;
            }
            for (core_msg_node_t *cur = first; cur != NULL; cur = cur->next) {
                cur->bypass_count += 1;
            }
            node->next = first;
            if (anchor != NULL) {
                anchor->next = lead;
            } else {
                g_head = lead;
            }
            return;
        }
    }
    if (g_tail != NULL) {
        g_tail->next = node;
    } else {
        g_head = node;
    }
    g_tail = node;
}

void mb_core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
    if (json == NULL && len > 0) {
        return;
    }
    core_msg_node_t *node = (core_msg_node_t *)calloc(1, sizeof(*node));
    if (node == NULL) {
        abort();
    }
    node->len = len;
    if (len > 0) {
        node->json = (char *)malloc(len + 1);
        if (node->json == NULL) {
            abort();
        }
        memcpy(node->json, json, len);
        node->json[len] = '\0';
    } else {
        node->json = dup_cstr("");
    }
    node->has_bytes = bytes != NULL;
    // (read before the lock: the app's thread pays for it, never the core's)
    node->prio = classify_core_msg(node->json, len, node->has_bytes, &node->has_id, &node->msg_id, &node->has_from, &node->from_id);
    if (bytes != NULL && blen > 0) {
        node->bytes = (uint8_t *)malloc(blen);
        if (node->bytes == NULL) {
            abort();
        }
        memcpy(node->bytes, bytes, blen);
        node->blen = blen;
    }

    ensure_cond_init();
    pthread_mutex_lock(&g_lock);
    if (!g_started || g_stopping) {
        pthread_mutex_unlock(&g_lock);
        free_msg_node(node);
        return;
    }
    node->queued_ns = uptime_now_ns();
    queue_locked(node);
    watch_work(0);
    __atomic_add_fetch(&g_queued, 1, __ATOMIC_RELEASE);
    if (node->prio == CORE_MSG_PRIO_CHAT_SUB) {
        __atomic_add_fetch(&g_open_waiting, 1, __ATOMIC_RELEASE);
    }
    pthread_cond_signal(&g_cond);
    pthread_mutex_unlock(&g_lock);
}

static void stop_locked(void) {
    if (!g_started) {
        pthread_mutex_unlock(&g_lock);
        return;
    }
    if (pthread_equal(pthread_self(), g_worker)) {
        // Joining itself would leave a zombie worker and a core that looks stopped but is not.
        pthread_mutex_unlock(&g_lock);
        fprintf(stderr, "mb_core_stop: cannot be called from core worker thread\n");
        abort();
    }
    if (g_stopping) {
        // Another thread owns this stop (and the join): wait for it to finish.
        uint64_t seen = g_stops_done;
        while (g_stops_done == seen) {
            pthread_cond_wait(&g_stopped_cond, &g_lock);
        }
        pthread_mutex_unlock(&g_lock);
        return;
    }
    g_stopping = 1;
    watch_ready(0);
    pthread_cond_broadcast(&g_cond);
    pthread_t tid = g_worker;
    pthread_mutex_unlock(&g_lock);

    (void)pthread_join(tid, NULL);

    pthread_mutex_lock(&g_lock);
    while (g_in_flight_emits > 0) {
        pthread_cond_wait(&g_emit_done, &g_lock);
    }
    drain_queue_locked();
    free(g_data_dir);
    free(g_cloud_origin);
    g_data_dir = NULL;
    g_cloud_origin = NULL;
    g_on_message = NULL;
    g_msg_ctx = NULL;
    g_beta = 0;
    g_wake_pending = 0;
    g_sent_wake_pending = 0;
    g_has_deadline = 0;
    g_ready = 0;
    g_stopping = 0;
    g_started = 0;
    g_stops_done += 1;
    pthread_cond_broadcast(&g_stopped_cond);
    pthread_mutex_unlock(&g_lock);
}

void mb_core_stop(void) {
    ensure_cond_init();
    pthread_mutex_lock(&g_lock);
    stop_locked();
}

#if defined(__APPLE__) && (TARGET_OS_IPHONE || defined(CORE_WATCH_TEST))
// A timed-out push must not join a stuck worker. Claim the stop under the
// same mutex that starts the next callback, or leave it for the idle probe.
int mb_core_stop_if_idle(void) {
    if (pthread_mutex_trylock(&g_lock) != 0) return 0;
    if (!g_watch_ready || (mb_core_watch_ticket() & 1)) {
        pthread_mutex_unlock(&g_lock);
        return 0;
    }
    stop_locked();
    return 1;
}
#endif

int mb_core_screen_ack(double call, double ts) {
    pthread_mutex_lock(&g_lock);
    mb_core_driver_screen_ack_fn fn = g_driver.on_screen_ack;
    void *ctx = g_driver.user_ctx;
    pthread_mutex_unlock(&g_lock);
    if (fn == NULL) {
        return 0;
    }
    return fn(call, ts, ctx);
}

void mb_core_register_screen_ack_wait(
    mb_core_driver_screen_ack_wait_fn on_screen_ack_wait,
    void *user_ctx) {
    pthread_mutex_lock(&g_lock);
    g_screen_ack_wait = on_screen_ack_wait;
    g_screen_ack_wait_ctx = on_screen_ack_wait != NULL ? user_ctx : NULL;
    pthread_mutex_unlock(&g_lock);
}

int mb_core_screen_ack_wait(double call, double ts, uint32_t wait_us) {
    pthread_mutex_lock(&g_lock);
    mb_core_driver_screen_ack_wait_fn wait_fn = g_screen_ack_wait;
    void *wait_ctx = g_screen_ack_wait_ctx;
    mb_core_driver_screen_ack_fn fallback_fn = g_driver.on_screen_ack;
    void *fallback_ctx = g_driver.user_ctx;
    pthread_mutex_unlock(&g_lock);
    if (wait_fn != NULL) {
        return wait_fn(call, ts, wait_us, wait_ctx);
    }
    if (fallback_fn != NULL) {
        return fallback_fn(call, ts, fallback_ctx);
    }
    return 0;
}

int mb_core_screen_input(double call, const uint8_t *json, size_t len) {
    pthread_mutex_lock(&g_lock);
    mb_core_driver_screen_input_fn fn = g_driver.on_screen_input;
    void *ctx = g_driver.user_ctx;
    pthread_mutex_unlock(&g_lock);
    if (fn == NULL) {
        return 0;
    }
    return fn(call, json, len, ctx);
}

void mb_core_route_media(mb_core_media_fn take) {
    pthread_mutex_lock(&g_lock);
    g_media_fn = take;
    pthread_mutex_unlock(&g_lock);
}
