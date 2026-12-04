/* Native host glue for the pure-Pion still.fail UI (`stillfail_host`, and `stillfail_host_ts` with `-DSTILLFAIL_CORE_TS`).
 *
 * Bridges:
 *   - `pion_enter_mt()` on the main thread BEFORE `mb_core_start()` spawns the
 *     Pion core's worker thread (only when `!defined(STILLFAIL_CORE_TS)`: under
 *     `STILLFAIL_CORE_TS` the core runs in Hermes/C++ and only calls pure-C
 *     `mb_post`, so only the UI thread executes Pion code; leaving `pion_mt_flag`
 *     at 0 keeps inline RC and inline slab alloc/free fast paths enabled).
 *   - `pion/app/packages/core` (`pion_core_engine.h`) -> the core `apps/mbui/src/host/core_api.h` names:
 *       - default (`STILLFAIL_CORE=pion`, zero Hermes): `pion/client-core`
 *         (`core_runtime` + `core_pion.c` + `shell_pion.c` + Rust `libstillfail_shell`), `pion_mbc_attach_pion_core`;
 *       - `STILLFAIL_CORE_TS` (`STILLFAIL_CORE=ts`): whatever core the app links against `core_api.h` alone
 *         (`client/core-ts` in Hermes: `apps/mbui/src/host/{apple_core.mm,linux_core.c,win_core.c,android_core.c}`),
 *         `pion_mbc_attach_core_api`, bound as `apps/mbui/src/sfcore/{apple,linux,win,android}_engine.c` bind it
 *         (that core's own data directory, and its screen calls except on Linux, whose core has none).
 *   - `invar/packages/host` (`mb_post`, `mb_post_drop`, and routed media/auth hooks).
 *   - `host_tell` reports: `stillfail_reports_{apple.m,win.c,android.c}` (Linux has none, as `apps/mbui`).
 */
#if !defined(_WIN32) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#else
#include <sys/stat.h>
#include <unistd.h>
#endif

#ifdef __APPLE__
#include <TargetConditionals.h>
#endif

#include "pion_core_engine.h"

#if !defined(STILLFAIL_CORE_TS)
/* Exported by `libpionrt.a` (`runtime/pion_rt.h`). */
extern void pion_enter_mt(void);
#endif

/* Exported by `pion/app/packages/stillfail/native/pion_stillfail_stub.c`. */
typedef int64_t (*pion_stillfail_tell_fn)(
    const void *what,
    int64_t what_len,
    const void *a,
    int64_t a_len,
    const void *b,
    int64_t b_len,
    int64_t n,
    int64_t m);
extern void pion_stillfail_set_core_linked(int64_t linked);
extern void pion_stillfail_set_tell_fn(pion_stillfail_tell_fn fn);

#if defined(__linux__) && !defined(__ANDROID__)
extern void mb_host_update_mark_ready(void);
static int64_t pion_sf_linux_tell(
    const void *what,
    int64_t what_len,
    const void *a,
    int64_t a_len,
    const void *b,
    int64_t b_len,
    int64_t n,
    int64_t m) {
    (void)a; (void)a_len; (void)b; (void)b_len; (void)n; (void)m;
    if (what && what_len == 10 && memcmp(what, "boot_ready", 10) == 0) {
        mb_host_update_mark_ready();
        return 1;
    }
    return 0;
}
#endif

/* Exported by `invar/packages/host` (`native/post_api.h`). */
extern void mb_post(
    const char *channel,
    const char *json,
    size_t len,
    const uint8_t *bytes,
    size_t blen);
extern void mb_post_drop(const char *channel);

#if defined(__APPLE__) || defined(_WIN32) || defined(__ANDROID__)
extern int mb_stream_route_take(
    uint64_t route,
    int kind,
    int key,
    uint64_t seq,
    uint64_t ts,
    const uint8_t *bytes,
    size_t len);
extern void mb_stream_route_acks(int (*ack)(double route, double ts));
extern void mb_stream_route_acks_wait(int (*ack)(double route, double ts, uint32_t wait_us));
#endif
/* `stillfail_station_win.c` / `stillfail_station_linux.c` (pure-UTF-8 `local_station` / `local_station_act`). */
#if defined(_WIN32)
extern void stillfail_host_station_win_init(void);
#endif
#if defined(__linux__) && !defined(__ANDROID__)
extern void stillfail_host_station_linux_init(void);
#endif

#if defined(STILLFAIL_CORE_TS) && !defined(__APPLE__)
/* The `core_api.h` core's own place for its files (`linux_core.c` / `win_core.c` / `android_core.c`: the
 * `engine->data_dir` of `apps/mbui/src/core/core_client.h`), so a person's data is where `apps/mbui` kept it. */
extern const char *mb_core_data_dir(void);
#endif

#if defined(_WIN32)
/* `stillfail_reports_win.c` (pure-UTF-8 `host_tell`). */
extern int64_t pion_sf_win_tell(
    const void *what,
    int64_t what_len,
    const void *a,
    int64_t a_len,
    const void *b,
    int64_t b_len,
    int64_t n,
    int64_t m);
#elif defined(__ANDROID__)
/* `stillfail_reports_android.c` (pure-UTF-8 `host_tell`). */
extern int64_t pion_sf_android_tell(
    const void *what,
    int64_t what_len,
    const void *a,
    int64_t a_len,
    const void *b,
    int64_t b_len,
    int64_t n,
    int64_t m);
#endif

#if defined(__APPLE__)
extern const char *stillfail_host_apple_data_dir(void);
extern void stillfail_host_apple_init_env(void);
#if !TARGET_OS_IPHONE
/* `stillfail_station_apple.m` (pure-UTF-8 `local_station` / `local_station_act`). */
extern void stillfail_host_station_apple_init(void);
#endif
/* `stillfail_reports_apple.m` (pure-UTF-8 `host_tell`). */
extern int64_t pion_sf_apple_tell(
    const void *what,
    int64_t what_len,
    const void *a,
    int64_t a_len,
    const void *b,
    int64_t b_len,
    int64_t n,
    int64_t m);
#if TARGET_OS_IPHONE
extern void stillfail_host_apple_web_auth(
    const char *url,
    const char *scheme,
    pion_mbc_auth_done_fn done,
    void *ctx);
#endif
#elif defined(__ANDROID__)
extern void mb_host_web_auth(
    const char *url,
    const char *scheme,
    pion_mbc_auth_done_fn done,
    void *ctx);
extern const char *mb_host_app_scheme(void);
#if !defined(STILLFAIL_CORE_TS)
/* `stillfail_host_android.c`: binds CoreHost for Keystore + shell DNS and resolves CoreHost.dataDir(). */
extern void stillfail_host_android_init(void);
extern const char *stillfail_host_android_data_dir(void);
#endif
#endif

#if !defined(__APPLE__) && !defined(_WIN32) && !defined(__ANDROID__) && !defined(STILLFAIL_CORE_TS)
#include "../../../../client-core/packages/core_runtime/native/core_data_dir.h"

static void host_mkdir_p(const char *path) {
    if (!path || !*path) {
        return;
    }
    size_t len = strlen(path);
    char *buf = (char *)malloc(len + 1);
    if (!buf) {
        return;
    }
    memcpy(buf, path, len + 1);
    for (char *p = buf + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            (void)mkdir(buf, 0700);
            *p = '/';
        }
    }
    (void)mkdir(buf, 0700);
    free(buf);
}

/* Linux and other POSIX desktops: where `apps/mbui/src/host/linux_core.c` keeps the TypeScript core's files
 * (`$MBUI_CORE_DATA`, else `<user data dir>/fail.still.mbui/core`: `core_data_dir.h`), so this core opens the accounts,
 * databases and keyring items the app kept. */
static const char *host_posix_data_dir(void) {
    static char *cached = NULL;
    if (cached != NULL) {
        return cached;
    }
    char buf[4096];
    if (pion_core_posix_data_dir(buf, sizeof(buf)) != 0 && buf[0] == '\0') {
        return NULL;
    }
    host_mkdir_p(buf);
    size_t n = strlen(buf);
    cached = (char *)malloc(n + 1);
    if (cached != NULL) {
        memcpy(cached, buf, n + 1);
    }
    return cached;
}

#endif

#if !defined(__APPLE__) && !defined(_WIN32) && !defined(__ANDROID__)
static void host_posix_init_env(void) {
    const char *l = getenv("LC_ALL");
    if (!l || !*l) {
        l = getenv("LC_MESSAGES");
    }
    if (!l || !*l) {
        l = getenv("LANG");
    }
    if (l && *l && strcmp(l, "C") != 0 && strcmp(l, "POSIX") != 0) {
        char tag[32];
        size_t n = 0;
        for (; l[n] && l[n] != '.' && l[n] != '@' && n + 1 < sizeof(tag); n++) {
            tag[n] = (l[n] == '_') ? '-' : l[n];
        }
        tag[n] = '\0';
        if (n > 0) {
            (void)setenv("MBUI_LOCALE", tag, 0);
        }
    }
    char host[256];
    if (gethostname(host, sizeof(host)) == 0) {
        host[sizeof(host) - 1] = '\0';
        if (host[0] != '\0') {
            (void)setenv("MBUI_DEVICE_NAME", host, 0);
        }
    }
}
#endif

#if defined(_WIN32) && !defined(STILLFAIL_CORE_TS)
static const char *host_win_data_dir(void) {
    static char *cached = NULL;
    if (cached != NULL) {
        return cached;
    }
    const char *env = getenv("MBUI_CORE_DATA");
    char buf[4096];
    if (env && *env) {
        snprintf(buf, sizeof(buf), "%s", env);
    } else {
        const char *local = getenv("LOCALAPPDATA");
        if (local && *local) {
            snprintf(buf, sizeof(buf), "%s\\stillfail\\core", local);
        } else {
            snprintf(buf, sizeof(buf), "stillfail-core");
        }
    }
    size_t n = strlen(buf);
    cached = (char *)malloc(n + 1);
    if (cached != NULL) {
        memcpy(cached, buf, n + 1);
    }
    return cached;
}
#endif

#if defined(_WIN32)
static void host_win_init_env(void) {
    WCHAR name[256];
    DWORD n = 256;
    if (!_wgetenv(L"MBUI_DEVICE_NAME") &&
        GetComputerNameExW(ComputerNamePhysicalDnsHostname, name, &n) && n > 0) {
        (void)_wputenv_s(L"MBUI_DEVICE_NAME", name);
    }
}
#endif

static const char *stillfail_host_data_dir(void) {
#if defined(__APPLE__)
    return stillfail_host_apple_data_dir();
#elif defined(STILLFAIL_CORE_TS)
    return mb_core_data_dir();
#elif defined(__ANDROID__)
    return stillfail_host_android_data_dir();
#elif defined(_WIN32)
    return host_win_data_dir();
#else
    return host_posix_data_dir();
#endif
}

#if defined(__GNUC__) || defined(__clang__)
/* Run before `main()` (single-threaded, before any `pion_pkg_*_init_consts()` or `host::install()`):
 * populate default `MBUI_LOCALE` / `MBUI_DEVICE_NAME` / `MBUI_DEVICE_MODEL` with zero `setenv` race.
 * Startup `MBUI_READONLY` / `MBUI_CALL_LOG` / `MBUI_CORE_DUMP` reads are handled natively by
 * `invar/packages/hostapi` (`startup_default_host()` -> `mbt_compat::mbt_get_env`). */
__attribute__((constructor)) static void stillfail_host_pre_init(void) {
#if defined(__APPLE__)
    stillfail_host_apple_init_env();
#elif defined(_WIN32)
    host_win_init_env();
#elif !defined(__ANDROID__)
    host_posix_init_env();
#endif
}
#endif

void pion_stillfail_host_attach(void) {
#if !defined(STILLFAIL_CORE_TS)
    /* Must run on main thread before `mb_core_start()` spawns the Pion core's worker thread.
     * Under `STILLFAIL_CORE_TS` the Hermes core never executes Pion code (its worker only calls
     * pure-C `mb_post`, and any future Pion `spawn` calls `pion_enter_mt()` automatically), so
     * staying single-threaded preserves inline RC and slab fast paths. */
    pion_enter_mt();
#endif

#if !defined(__GNUC__) && !defined(__clang__)
    /* Plain MSVC lacks `__attribute__((constructor))`: fallback init before starting the core thread. */
#if defined(_WIN32)
    host_win_init_env();
#endif
#endif

#if defined(__APPLE__) && TARGET_OS_IPHONE
#define SF_HOST_WEB_AUTH stillfail_host_apple_web_auth
#define SF_HOST_AUTH_SCHEME NULL
#elif defined(__ANDROID__)
#define SF_HOST_WEB_AUTH mb_host_web_auth
#define SF_HOST_AUTH_SCHEME mb_host_app_scheme
#else
#define SF_HOST_WEB_AUTH NULL
#define SF_HOST_AUTH_SCHEME NULL
#endif
#if !defined(STILLFAIL_CORE_TS)
#if defined(__ANDROID__)
    /* Bind `dev.mbui.CoreHost` on the UI/GL thread before `mb_core_start()` spawns the core worker:
     * runs `CoreHost.<clinit>`, registers Keystore access (`pion_core_secure_android_use`), and
     * initializes `libstillfail_shell.so`'s Android DNS resolver with the Application Context. */
    stillfail_host_android_init();
#endif
    pion_mbc_attach_pion_core(stillfail_host_data_dir, mb_post, mb_post_drop, SF_HOST_WEB_AUTH, SF_HOST_AUTH_SCHEME);
#elif defined(__APPLE__) || defined(_WIN32) || defined(__ANDROID__)
    pion_mbc_attach_core_api(
        stillfail_host_data_dir,
        mb_post,
        mb_post_drop,
        SF_HOST_WEB_AUTH,
        SF_HOST_AUTH_SCHEME,
        mb_core_screen_ack,
        mb_core_screen_input);
#else
    /* Linux's `core_api.h` core (`linux_core.c`) has no screen calls: the app asks the core (`linux_engine.c`). */
    pion_mbc_attach_core_api(stillfail_host_data_dir, mb_post, mb_post_drop, NULL, NULL, NULL, NULL);
#endif
#undef SF_HOST_WEB_AUTH
#undef SF_HOST_AUTH_SCHEME

    pion_stillfail_set_core_linked(1);

#if defined(__APPLE__)
    pion_stillfail_set_tell_fn(pion_sf_apple_tell);
#if !TARGET_OS_IPHONE
    stillfail_host_station_apple_init();
#endif
#elif defined(__linux__) && !defined(__ANDROID__)
    pion_stillfail_set_tell_fn(pion_sf_linux_tell);
    stillfail_host_station_linux_init();
#elif defined(_WIN32)
    pion_stillfail_set_tell_fn(pion_sf_win_tell);
    stillfail_host_station_win_init();
#elif defined(__ANDROID__)
    pion_stillfail_set_tell_fn(pion_sf_android_tell);
#endif

#if defined(__APPLE__) || defined(_WIN32) || defined(__ANDROID__)
    mb_core_route_media(mb_stream_route_take);
    mb_stream_route_acks(mb_core_screen_ack);
    mb_stream_route_acks_wait(mb_core_screen_ack_wait);
#endif
}
