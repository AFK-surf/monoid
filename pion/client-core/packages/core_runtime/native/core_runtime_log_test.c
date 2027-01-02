// Unit test for the bounded rotating diagnostic log in `core_runtime_bridge.c`:
// unopened stderr-only fallback, `<dir>/logs` (0700) and `core.log` (0600) creation & tightening,
// UTC ISO-8601 single-line escaping (`\r`/`\n`/`\0`), `vault_note_refusal` JSON persistence,
// append across close/reopen, rotation to `core.1.log` with bounded total size (small limit &
// default 1 MiB), UTF-8-safe truncation of oversized lines, invalid/symlink/FIFO/read-only path
// fallback, concurrent thread safety (TSan), and `data_dir_locked` non-interference via `fork()`.
//
//   cc -std=gnu11 -O2 -Wall -Wextra -Werror
//     -I pion/client-core/packages/core_abi/native -I pion/app/native
//     pion/client-core/packages/core_runtime/native/core_runtime_log_test.c -lpthread

#include "core_runtime_bridge.c"

#include <assert.h>
#include <ctype.h>
#include <sys/wait.h>

// Stand-ins for symbols outside the diagnostic log tested directly against `core_runtime_bridge.c`.
void pion_rc_inc(void *obj) { (void)obj; }
void pion_rc_dec(void *obj) { (void)obj; }
uint64_t pion_cur_tid(void) { return 0; }
void pion_pkg_0L21_core_uruntime_udirect_init_consts(void) {}
void pion_sql_native_install(void) {}
int mb_core_started_for_push(void) { return 0; }
void pion_core_runtime_set_droppass_config(
    const char *url, int64_t url_len, const char *vault_id, int64_t vault_id_len,
    const char *bearer, int64_t bearer_len) {
    (void)url; (void)url_len; (void)vault_id; (void)vault_id_len; (void)bearer; (void)bearer_len;
}
int32_t pion_core_runtime_start(
    const char *data_dir, int64_t data_dir_len, const char *cloud_origin, int64_t cloud_origin_len, int32_t beta) {
    (void)data_dir; (void)data_dir_len; (void)cloud_origin; (void)cloud_origin_len; (void)beta;
    return 0;
}
int32_t pion_core_runtime_start_mode(
    const char *data_dir, int64_t data_dir_len, const char *cloud_origin, int64_t cloud_origin_len,
    int32_t beta, int32_t push_only) {
    (void)data_dir; (void)data_dir_len; (void)cloud_origin; (void)cloud_origin_len; (void)beta; (void)push_only;
    return 0;
}
void pion_core_runtime_send(const char *json, int64_t len, const uint8_t *bytes, int64_t blen) {
    (void)json; (void)len; (void)bytes; (void)blen;
}
void pion_core_runtime_stop(void) {}
int64_t pion_core_runtime_on_wake(void) { return -1; }
void bsh_on_wake(void (*woke)(void *), void *ctx) { (void)woke; (void)ctx; }
void bsh_on_say(bsh_say_fn say, void *ctx) { (void)say; (void)ctx; }
void bsh_on_media(bsh_media_fn media, void *ctx) { (void)media; (void)ctx; }
int32_t bsh_screen_ack(double call, double ts) { (void)call; (void)ts; return 0; }
int32_t bsh_screen_ack_wait(double call, double ts, uint32_t wait_us) { (void)call; (void)ts; (void)wait_us; return 0; }
int32_t bsh_screen_input(double call, const uint8_t *json, size_t len) { (void)call; (void)json; (void)len; return 0; }
void mb_core_register_driver(const mb_core_driver_t *driver) { (void)driver; }
void mb_core_register_wake(mb_core_driver_wake_fn on_wake, void *user_ctx) { (void)on_wake; (void)user_ctx; }
void mb_core_register_trim(void (*on_trim_thread)(void), void (*on_trim_all)(void)) {
    (void)on_trim_thread; (void)on_trim_all;
}
void pion_rt_trim(void) {}
void pion_rt_trim_thread(void) {}
void mb_core_register_screen_ack_wait(mb_core_driver_screen_ack_wait_fn on_screen_ack_wait, void *user_ctx) {
    (void)on_screen_ack_wait; (void)user_ctx;
}
void mb_core_wake(void) {}
int mb_core_emit(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
    (void)json; (void)len; (void)bytes; (void)blen; return 0;
}
int mb_core_deliver_media(
    uint64_t call, int kind, int key, uint64_t seq, uint64_t ts, const uint8_t *bytes, size_t len) {
    (void)call; (void)kind; (void)key; (void)seq; (void)ts; (void)bytes; (void)len; return 0;
}

static int is_utc_prefix(const char *s, size_t len) {
    static const char tag[] = " [pion-core] ";
    const size_t tag_len = sizeof(tag) - 1;
    if (len < 24 + tag_len) return 0;
    // YYYY-MM-DDTHH:MM:SS.mmmZ
    static const int digits[] = {0,1,2,3,5,6,8,9,11,12,14,15,17,18,20,21,22};
    for (size_t i = 0; i < sizeof(digits) / sizeof(digits[0]); i++) {
        if (!isdigit((unsigned char)s[digits[i]])) return 0;
    }
    if (s[4] != '-' || s[7] != '-' || s[10] != 'T' || s[13] != ':' ||
        s[16] != ':' || s[19] != '.' || s[23] != 'Z') {
        return 0;
    }
    return memcmp(s + 24, tag, tag_len) == 0;
}

static char *read_all_file(const char *path, size_t *out_len) {
    FILE *f = fopen(path, "rb");
    if (f == NULL) {
        *out_len = 0;
        return NULL;
    }
    size_t cap = 4096, len = 0;
    char *buf = (char *)malloc(cap + 1);
    assert(buf != NULL);
    for (;;) {
        if (len + 4096 > cap) {
            cap *= 2;
            buf = (char *)realloc(buf, cap + 1);
            assert(buf != NULL);
        }
        size_t n = fread(buf + len, 1, 4096, f);
        len += n;
        if (n < 4096) break;
    }
    fclose(f);
    buf[len] = '\0';
    *out_len = len;
    return buf;
}

static size_t count_char(const char *s, size_t len, char ch) {
    size_t n = 0;
    for (size_t i = 0; i < len; i++) {
        if (s[i] == ch) n++;
    }
    return n;
}

static void check_valid_utf8(const unsigned char *s, size_t len) {
    size_t i = 0;
    while (i < len) {
        unsigned char c = s[i];
        if (c < 0x80) {
            i += 1;
        } else if ((c & 0xE0) == 0xC0) {
            assert(i + 1 < len && (s[i + 1] & 0xC0) == 0x80);
            i += 2;
        } else if ((c & 0xF0) == 0xE0) {
            assert(i + 2 < len && (s[i + 1] & 0xC0) == 0x80 && (s[i + 2] & 0xC0) == 0x80);
            i += 3;
        } else if ((c & 0xF8) == 0xF0) {
            assert(i + 3 < len && (s[i + 1] & 0xC0) == 0x80 &&
                   (s[i + 2] & 0xC0) == 0x80 && (s[i + 3] & 0xC0) == 0x80);
            i += 4;
        } else {
            assert(0 && "invalid UTF-8 byte after truncation");
        }
    }
}

static char *capture_warn_stderr(const char *msg, int64_t len, size_t *out_len) {
    int pfd[2];
    assert(pipe(pfd) == 0);
    fflush(stderr);
    int saved = dup(STDERR_FILENO);
    assert(saved >= 0);
    assert(dup2(pfd[1], STDERR_FILENO) >= 0);
    close(pfd[1]);

    pion_core_log_warn(msg, len);
    fflush(stderr);

    assert(dup2(saved, STDERR_FILENO) >= 0);
    close(saved);

    char *buf = (char *)malloc(8192);
    assert(buf != NULL);
    size_t total = 0;
    for (;;) {
        if (total + 1024 >= 8192) break;
        ssize_t n = read(pfd[0], buf + total, 1024);
        if (n <= 0) break;
        total += (size_t)n;
    }
    close(pfd[0]);
    buf[total] = '\0';
    *out_len = total;
    return buf;
}

static void assert_all_lines_valid(const char *buf, size_t len, size_t max_bytes) {
    assert(len <= max_bytes);
    if (len == 0) return;
    assert(buf[len - 1] == '\n');
    size_t start = 0;
    for (size_t i = 0; i < len; i++) {
        if (buf[i] == '\n') {
            assert(is_utc_prefix(buf + start, i - start));
            start = i + 1;
        }
    }
}

static void rm_if_exists(const char *p) { (void)unlink(p); }

static void path_join2(char out[4096], const char *a, const char *b) {
    size_t al = strlen(a);
    size_t bl = strlen(b);
    assert(al + 1 + bl + 1 <= 4096);
    memcpy(out, a, al);
    out[al] = '/';
    memcpy(out + al + 1, b, bl + 1);
}

static void rm_dir_tree(const char *base) {
    char p[4096], logs[4096], tdir[4096];
    path_join2(logs, base, "logs");
    path_join2(p, logs, "core.log"); rm_if_exists(p);
    path_join2(p, logs, "core.1.log"); rm_if_exists(p);
    path_join2(p, logs, "symlink_target"); rm_if_exists(p);
    (void)unlink(logs);
    (void)rmdir(logs);
    path_join2(p, base, ".core.lock"); rm_if_exists(p);
    path_join2(p, base, "target.log"); rm_if_exists(p);
    path_join2(tdir, base, "target_dir");
    path_join2(p, tdir, "core.log"); rm_if_exists(p);
    (void)rmdir(tdir);
    path_join2(p, base, "regular_file"); rm_if_exists(p);
    (void)chmod(base, 0700);
    (void)rmdir(base);
}

struct ThreadCtx {
    int tid;
    int count;
};

static void *thread_writer(void *arg) {
    struct ThreadCtx *ctx = (struct ThreadCtx *)arg;
    char msg[128];
    for (int i = 0; i < ctx->count; i++) {
        int n = snprintf(msg, sizeof(msg), "thread=%d seq=%d\nline2", ctx->tid, i);
        assert(n > 0 && n < (int)sizeof(msg));
        pion_core_log_warn(msg, n);
    }
    return NULL;
}

static void test_unopened_and_basic_lifecycle(const char *root) {
    char dir[4096], logs[4096], logp[4096], log1[4096];
    path_join2(dir, root, "basic");
    path_join2(logs, dir, "logs");
    path_join2(logp, logs, "core.log");
    path_join2(log1, logs, "core.1.log");

    // 1. Unopened writes only to stderr and creates nothing on disk.
    size_t err_len = 0;
    const char *m0 = "before-open";
    char *err = capture_warn_stderr(m0, (int64_t)strlen(m0), &err_len);
    assert(strstr(err, "[pion-core] before-open\n") != NULL);
    free(err);
    struct stat st;
    assert(stat(logp, &st) != 0);

    // NULL / empty messages are ignored.
    err = capture_warn_stderr(NULL, 10, &err_len);
    assert(err_len == 0);
    free(err);
    err = capture_warn_stderr("x", 0, &err_len);
    assert(err_len == 0);
    free(err);

    // 2. Pre-create loose perms (0755 dir, 0644 file) and confirm open tightens to 0700 / 0600.
    assert(mkdir(dir, 0700) == 0);
    assert(mkdir(logs, 0755) == 0);
    assert(chmod(logs, 0755) == 0);
    FILE *seed = fopen(logp, "wb");
    assert(seed != NULL);
    fclose(seed);
    assert(chmod(logp, 0644) == 0);

    assert(pion_core_log_open(dir, (int64_t)strlen(dir)) == 1);
    assert(lstat(logs, &st) == 0 && S_ISDIR(st.st_mode) && (st.st_mode & 0777) == 0700);
    assert(lstat(logp, &st) == 0 && S_ISREG(st.st_mode) && (st.st_mode & 0777) == 0600);

    // 3. Single-line escaping for \r, \n, \r\n, and embedded \0 (blocks `secure.pion:428` line forgery).
    const char inj[] = "SECURE_TEST ok\nSECURE_TEST FAILED\r\nline3\rline4\0tail";
    err = capture_warn_stderr(inj, (int64_t)(sizeof(inj) - 1), &err_len);
    free(err);

    // 4. Typical `vault_note_refusal` JSON string persists intact.
    const char *refusal =
        "{\"method\":\"PUT\",\"path\":\"/vault/boxes\",\"status\":400,"
        "\"code\":\"invalid_request\",\"errorKey\":\"bad_box\","
        "\"reason\":\"vault request refused\",\"station\":\"maple\",\"at\":1798025790000}";
    err = capture_warn_stderr(refusal, (int64_t)strlen(refusal), &err_len);
    free(err);

    // 5. Close -> warn goes to stderr only; reopen appends and keeps history.
    pion_core_log_close();
    const char *after_close = "stderr-only-after-close";
    err = capture_warn_stderr(after_close, (int64_t)strlen(after_close), &err_len);
    assert(strstr(err, "[pion-core] stderr-only-after-close\n") != NULL);
    free(err);

    assert(pion_core_log_open(dir, (int64_t)strlen(dir)) == 1);
    err = capture_warn_stderr("after-reopen", 12, &err_len);
    free(err);
    pion_core_log_close();

    size_t len = 0;
    char *data = read_all_file(logp, &len);
    assert(data != NULL);
    assert_all_lines_valid(data, len, PION_CORE_LOG_MAX_BYTES);
    assert(count_char(data, len, '\n') == 3);
    assert(strstr(data, "SECURE_TEST ok SECURE_TEST FAILED  line3 line4 tail\n") != NULL);
    assert(strstr(data, refusal) != NULL);
    assert(strstr(data, "stderr-only-after-close") == NULL);
    assert(strstr(data, "after-reopen\n") != NULL);
    free(data);
    assert(stat(log1, &st) != 0);

    rm_dir_tree(dir);
}

static void test_rotation_and_utf8_truncation(const char *root) {
    char dir[4096], logs[4096], logp[4096], log1[4096];
    path_join2(dir, root, "rotate");
    path_join2(logs, dir, "logs");
    path_join2(logp, logs, "core.log");
    path_join2(log1, logs, "core.1.log");

    const size_t limit = 160;
    assert(pion_core_log_open_with_limit(dir, (int64_t)strlen(dir), limit) == 1);
    for (int i = 0; i < 6; i++) {
        char msg[80];
        int n = snprintf(msg, sizeof(msg), "entry-%02d-payload-0123456789abcdef0123456789abcdef", i);
        size_t el = 0;
        char *e = capture_warn_stderr(msg, n, &el);
        free(e);
    }

    struct stat st0, st1;
    assert(lstat(logp, &st0) == 0 && (st0.st_mode & 0777) == 0600 && (size_t)st0.st_size <= limit);
    assert(lstat(log1, &st1) == 0 && (st1.st_mode & 0777) == 0600 && (size_t)st1.st_size <= limit);
    assert((size_t)st0.st_size + (size_t)st1.st_size <= 2 * limit);

    size_t l0 = 0, l1 = 0;
    char *d0 = read_all_file(logp, &l0);
    char *d1 = read_all_file(log1, &l1);
    assert_all_lines_valid(d0, l0, limit);
    assert_all_lines_valid(d1, l1, limit);
    assert(strstr(d0, "entry-05-") != NULL);
    assert(strstr(d1, "entry-00-") == NULL); // evicted by earlier rotations
    free(d0);
    free(d1);

    // Oversized UTF-8 messages (3-byte CJK and 4-byte emoji crossing the boundary).
    pion_core_log_close();
    rm_dir_tree(dir);
    for (size_t offset = 0; offset < 4; offset++) {
        assert(pion_core_log_open_with_limit(dir, (int64_t)strlen(dir), 60 + offset) == 1);
        const char *u3 = "aaaaaaaaaaaaaaaa中中中中中中中中中中中中中中";
        const char *u4 = "aaaaaaaaaaaaaaaa😀😀😀😀😀😀😀😀😀😀😀😀";
        size_t el = 0;
        char *e = capture_warn_stderr(u3, (int64_t)strlen(u3), &el);
        free(e);
        size_t len = 0;
        char *d = read_all_file(logp, &len);
        assert_all_lines_valid(d, len, 60 + offset);
        check_valid_utf8((const unsigned char *)d, len);
        free(d);
        pion_core_log_close();
        rm_dir_tree(dir);

        assert(pion_core_log_open_with_limit(dir, (int64_t)strlen(dir), 60 + offset) == 1);
        e = capture_warn_stderr(u4, (int64_t)strlen(u4), &el);
        free(e);
        d = read_all_file(logp, &len);
        assert_all_lines_valid(d, len, 60 + offset);
        check_valid_utf8((const unsigned char *)d, len);
        free(d);
        pion_core_log_close();
        rm_dir_tree(dir);
    }
}

static void test_default_1mib_rotation(const char *root) {
    char dir[4096], logs[4096], logp[4096], log1[4096];
    path_join2(dir, root, "one_mib");
    path_join2(logs, dir, "logs");
    path_join2(logp, logs, "core.log");
    path_join2(log1, logs, "core.1.log");

    assert(pion_core_log_open(dir, (int64_t)strlen(dir)) == 1);
    char chunk[1024];
    memset(chunk, 'x', sizeof(chunk));
    chunk[0] = 'S';
    chunk[sizeof(chunk) - 1] = 'E';
    // 1100 * ~1062 B > 1 MiB -> must rotate exactly once via default 1048576 B cap.
    int saved = dup(STDERR_FILENO);
    assert(saved >= 0);
    int devnull = open("/dev/null", O_WRONLY);
    assert(devnull >= 0);
    fflush(stderr);
    assert(dup2(devnull, STDERR_FILENO) >= 0);
    close(devnull);
    for (int i = 0; i < 1100; i++) {
        pion_core_log_warn(chunk, (int64_t)sizeof(chunk));
    }
    fflush(stderr);
    assert(dup2(saved, STDERR_FILENO) >= 0);
    close(saved);
    pion_core_log_close();

    struct stat st0, st1;
    assert(lstat(logp, &st0) == 0 && (st0.st_mode & 0777) == 0600 && (size_t)st0.st_size <= PION_CORE_LOG_MAX_BYTES);
    assert(lstat(log1, &st1) == 0 && (st1.st_mode & 0777) == 0600 && (size_t)st1.st_size <= PION_CORE_LOG_MAX_BYTES);
    assert((size_t)st0.st_size > 0 && (size_t)st1.st_size > 900000u);
    assert((size_t)st0.st_size + (size_t)st1.st_size <= 2u * PION_CORE_LOG_MAX_BYTES);

    rm_dir_tree(dir);
}

static void test_invalid_paths_and_fallback(const char *root) {
    char base[4096], reg[4096], logs[4096], logp[4096], target[4096], tdir[4096];

    // Regular file passed as <dir>.
    path_join2(reg, root, "regular_file");
    FILE *f = fopen(reg, "wb");
    assert(f != NULL);
    fclose(f);
    assert(pion_core_log_open(reg, (int64_t)strlen(reg)) == 0);
    size_t el = 0;
    char *e = capture_warn_stderr("fallback-reg", 12, &el);
    assert(strstr(e, "[pion-core] fallback-reg\n") != NULL);
    free(e);
    rm_if_exists(reg);

    // Symlinked <dir>/logs rejected.
    path_join2(base, root, "symdir");
    path_join2(tdir, base, "target_dir");
    path_join2(logs, base, "logs");
    assert(mkdir(base, 0700) == 0);
    assert(mkdir(tdir, 0700) == 0);
    assert(symlink(tdir, logs) == 0);
    assert(pion_core_log_open(base, (int64_t)strlen(base)) == 0);
    path_join2(target, tdir, "core.log");
    struct stat st;
    assert(stat(target, &st) != 0);
    rm_dir_tree(base);

    // Symlinked <dir>/logs/core.log rejected without modifying target.
    path_join2(base, root, "symfile");
    path_join2(logs, base, "logs");
    path_join2(logp, logs, "core.log");
    path_join2(target, base, "target.log");
    assert(mkdir(base, 0700) == 0);
    assert(mkdir(logs, 0700) == 0);
    f = fopen(target, "wb");
    assert(f != NULL);
    fputs("untouched\n", f);
    fclose(f);
    assert(symlink(target, logp) == 0);
    assert(pion_core_log_open(base, (int64_t)strlen(base)) == 0);
    e = capture_warn_stderr("fallback-sym", 12, &el);
    free(e);
    size_t tl = 0;
    char *td = read_all_file(target, &tl);
    assert(tl == 10 && memcmp(td, "untouched\n", 10) == 0);
    free(td);
    rm_dir_tree(base);

    // FIFO at <dir>/logs/core.log rejected immediately (with reader open too).
    path_join2(base, root, "fifo");
    path_join2(logs, base, "logs");
    path_join2(logp, logs, "core.log");
    assert(mkdir(base, 0700) == 0);
    assert(mkdir(logs, 0700) == 0);
    assert(mkfifo(logp, 0600) == 0);
    assert(pion_core_log_open(base, (int64_t)strlen(base)) == 0);
    int rfd = open(logp, O_RDONLY | O_NONBLOCK);
    assert(rfd >= 0);
    assert(pion_core_log_open(base, (int64_t)strlen(base)) == 0);
    close(rfd);
    rm_dir_tree(base);

    // Read-only <dir> (non-root only).
    if (geteuid() != 0) {
        path_join2(base, root, "ro");
        assert(mkdir(base, 0500) == 0);
        assert(pion_core_log_open(base, (int64_t)strlen(base)) == 0);
        e = capture_warn_stderr("fallback-ro", 11, &el);
        assert(strstr(e, "[pion-core] fallback-ro\n") != NULL);
        free(e);
        rm_dir_tree(base);
    }
}

static void test_concurrent_threads(const char *root) {
    char dir[4096], logs[4096], logp[4096], log1[4096];
    path_join2(dir, root, "mt");
    path_join2(logs, dir, "logs");
    path_join2(logp, logs, "core.log");
    path_join2(log1, logs, "core.1.log");

    const size_t limit = 2048;
    assert(pion_core_log_open_with_limit(dir, (int64_t)strlen(dir), limit) == 1);

    int saved = dup(STDERR_FILENO);
    int devnull = open("/dev/null", O_WRONLY);
    assert(saved >= 0 && devnull >= 0);
    fflush(stderr);
    assert(dup2(devnull, STDERR_FILENO) >= 0);
    close(devnull);

    enum { NTHREADS = 8, PER_THREAD = 150 };
    pthread_t th[NTHREADS];
    struct ThreadCtx ctx[NTHREADS];
    for (int i = 0; i < NTHREADS; i++) {
        ctx[i].tid = i;
        ctx[i].count = PER_THREAD;
        assert(pthread_create(&th[i], NULL, thread_writer, &ctx[i]) == 0);
    }
    for (int i = 0; i < NTHREADS; i++) {
        assert(pthread_join(th[i], NULL) == 0);
    }
    fflush(stderr);
    assert(dup2(saved, STDERR_FILENO) >= 0);
    close(saved);
    pion_core_log_close();

    size_t l0 = 0, l1 = 0;
    char *d0 = read_all_file(logp, &l0);
    char *d1 = read_all_file(log1, &l1);
    assert(d0 != NULL && d1 != NULL);
    assert_all_lines_valid(d0, l0, limit);
    assert_all_lines_valid(d1, l1, limit);
    free(d0);
    free(d1);
    rm_dir_tree(dir);
}

static void test_locked_second_instance(const char *root) {
    char dir[4096], logs[4096], logp[4096], log1[4096];
    path_join2(dir, root, "locked");
    path_join2(logs, dir, "logs");
    path_join2(logp, logs, "core.log");
    path_join2(log1, logs, "core.1.log");

    int64_t dlen = (int64_t)strlen(dir);
    int64_t h1 = pion_core_dir_owner_lock_acquire(dir, dlen);
    assert(h1 >= 1);
    assert(pion_core_log_open(dir, dlen) == 1);
    size_t el = 0;
    char *e = capture_warn_stderr("owner-entry", 11, &el);
    free(e);

    struct stat before;
    assert(lstat(logp, &before) == 0);

    pid_t pid = fork();
    assert(pid >= 0);
    if (pid == 0) {
        // Mimic startup.pion: lock must succeed before opening log.
        int64_t h2 = pion_core_dir_owner_lock_acquire(dir, dlen);
        if (h2 != 0) _exit(10);
        // Do not call pion_core_log_open when locked.
        _exit(0);
    }
    int status = 0;
    assert(waitpid(pid, &status, 0) == pid && WIFEXITED(status) && WEXITSTATUS(status) == 0);

    struct stat after;
    assert(lstat(logp, &after) == 0);
    assert(before.st_ino == after.st_ino && before.st_size == after.st_size);
    assert(stat(log1, &after) != 0);

    pion_core_log_close();
    pion_core_dir_owner_lock_release(h1);
    rm_dir_tree(dir);
}

int main(void) {
    char tmpl[] = "/tmp/pion_core_log_test_XXXXXX";
    char *root = mkdtemp(tmpl);
    assert(root != NULL);

    test_unopened_and_basic_lifecycle(root);
    test_rotation_and_utf8_truncation(root);
    test_default_1mib_rotation(root);
    test_invalid_paths_and_fallback(root);
    test_concurrent_threads(root);
    test_locked_second_instance(root);

    assert(rmdir(root) == 0);
    printf("core_runtime_log_test: ok\n");
    return 0;
}
