// Zero-Hermes native engine adapter binding `pion/app/packages/core` (`pion_core_bridge.h`)
// directly to `pion/client-core/packages/core_runtime` (`apps/mbui/src/host/core_api.h`).
//
// Platform hosts (macOS, iOS, Android, Linux, Windows) call `pion_mbc_attach_pion_core(...)`
// once at startup before `core::start(...)`, passing their platform `data_dir`, `post`
// (`invar/packages/host` `mb_post`), `post_drop` (`mb_post_drop`), and optional `web_auth` /
// `auth_scheme` hooks.
#pragma once

#include "core_api.h"
#include "pion_core_bridge.h"

#ifdef __cplusplus
extern "C" {
#endif

extern void mb_core_attach_pion_runtime(void);

static pion_mbc_engine g_pion_core_runtime_engine;

static inline void pion_mbc_attach_pion_core(
    const char *(*data_dir_fn)(void),
    void (*post_fn)(const char *channel, const char *json, size_t len, const uint8_t *bytes, size_t blen),
    void (*post_drop_fn)(const char *channel),
    void (*web_auth_fn)(const char *url, const char *scheme, pion_mbc_auth_done_fn done, void *ctx),
    const char *(*auth_scheme_fn)(void)) {
    mb_core_attach_pion_runtime();
    g_pion_core_runtime_engine.start = mb_core_start;
    g_pion_core_runtime_engine.send = mb_core_send;
    g_pion_core_runtime_engine.stop = mb_core_stop;
    g_pion_core_runtime_engine.data_dir = data_dir_fn;
    g_pion_core_runtime_engine.web_auth = web_auth_fn;
    g_pion_core_runtime_engine.post = post_fn;
    g_pion_core_runtime_engine.post_drop = post_drop_fn;
    g_pion_core_runtime_engine.screen_ack = mb_core_screen_ack;
    g_pion_core_runtime_engine.auth_scheme = auth_scheme_fn;
    g_pion_core_runtime_engine.screen_input = mb_core_screen_input;
    pion_mbc_use(&g_pion_core_runtime_engine);
}

#ifdef __cplusplus
}
#endif
