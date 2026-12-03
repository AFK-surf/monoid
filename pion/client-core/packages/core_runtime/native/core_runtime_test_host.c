// The host `core_runtime`'s own tests link (`pion.toml` `[link.test]`, never a build's): what the native bridge
// (`core_runtime_bridge.c`, `core_pion.c`, `core_secure_*`) answers in an app, kept in memory instead, so a
// `RuntimeSession` runs whole in the test process (`src/runtime_integration_test.pion`):
// - `mb_core_emit`: every frame kept, one a line, for the test to look for (`pion_rt_test_emitted_count`), the bytes
//   beside one after it as `\tb=<hex>` (what the app's `call_bytes` gets);
// - `<dir>/accounts`: one in-memory file (`pion_rt_test_accounts_*` to set and read it);
// - `secure.*`: one value kept (`pion_rt_test_secure_keep`), every other get answered `{"none":true}`, each set `{}`,
//   answered on the next `pion_core_secure_take` as `core_secure.h` frames them;
// - the clock: `pion_rt_test_set_now_ms`.

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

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

int64_t pion_core_wall_now_ms(void) {
    return g_now_ms;
}

int32_t pion_core_utc_offset_min(int64_t ms) {
    (void)ms;
    return 0;
}

static int32_t g_warns = 0;

void pion_core_log_warn(const char *msg, int64_t len) {
    (void)msg;
    (void)len;
    g_warns++;
}

int32_t pion_rt_test_warns(void) {
    return g_warns;
}

// ── `<dir>/.core.lock` and `<dir>/accounts` ──

static int64_t g_lock_next = 0;

int64_t pion_core_dir_owner_lock_acquire(const char *dir, int64_t dir_len) {
    (void)dir;
    (void)dir_len;
    return ++g_lock_next;
}

void pion_core_dir_owner_lock_release(int64_t handle) {
    (void)handle;
}

static char *g_accounts = NULL;
static size_t g_accounts_len = 0;
static int g_accounts_there = 0;
static int32_t g_accounts_writes = 0;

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
    pion_rt_test_accounts_set((const char *)bytes, len);
    g_accounts_writes++;
    return 0;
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

void pion_rt_test_secure_keep(const char *key, int64_t key_len, const uint8_t *value, int64_t len) {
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
    (void)key;
    (void)key_len;
    (void)user;
    (void)bytes;
    (void)bytes_len;
    secure_answer(id, "{}");
}

void pion_core_secure_delete(int64_t id, const char *key, int64_t key_len) {
    (void)key;
    (void)key_len;
    secure_answer(id, "{}");
}

void pion_core_secure_past(int64_t id, const char *key, int64_t key_len) {
    (void)key;
    (void)key_len;
    secure_answer(id, "{}");
}

void pion_core_secure_ask(int64_t id, const char *reason, int64_t reason_len) {
    (void)reason;
    (void)reason_len;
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
