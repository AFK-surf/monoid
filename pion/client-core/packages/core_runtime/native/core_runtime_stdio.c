// Minimal stdio JSONL host driver for `apps/mbui/src/host/core_api.h` linking
// real Pion `packages/core_runtime` + real Rust `libstillfail_shell`.
// Used by `pion/client-core/test/sfreplay-core-traces.test.mjs` to replay real
// `apps/mbui/e2e/traces/*.trace` flows through the compiled native engine, and by the end-to-end runs' devices
// (`e2e/pion-core-driver.ts`).
//
//   core_runtime_stdio [--mt | --st] <data_dir> <cloud_origin>
//
// Each line read is a message of the protocol's JSON, given to `mb_core_send` with no bytes. A line
// `@B <n> <json>` is one with bytes beside it: the `<n>` bytes that follow its newline, read whole (at most
// `STDIO_MAX_BYTES`), are the call's (a file's part going up, `composer.add`'s files). A frame cut short, too long or
// not of that form ends the driver with status 2, saying why on stderr: what follows it could not be read as lines.
//
// `--mt` (or `PION_CORE_MT=1`) puts the Pion runtime in its multi-threaded mode before anything of the core is made,
// as the Android app's host does (`pion/app/packages/stillfail_host/native/stillfail_host_android.c`): atomic
// reference counts and the shared slab, what the shipped core runs on. `--st` (or `PION_CORE_MT=0`, or neither) keeps
// it single-threaded; a flag says over the environment, the last flag over the ones before. The mode the runtime is
// in once started is said on stderr (`core_runtime_stdio: runtime MT|ST`, read from the runtime's own flag), so a
// caller can check it got the one it asked for.
//
// `PION_DIRECT_SQLITE=1` answers the core's SQLite in the process, as the apps do (`sql_native`'s
// `pion_sql_native_install`, where the program was built with it and compiled `-DPION_SQL_NATIVE_LINKED`:
// `core-perf-bench.mjs`; elsewhere the program refuses it); unset or `0` asks the Rust shell for every statement. Which one runs is said on stderr too (`core_runtime_stdio: sqlite direct|shell`).

// (getline under -std=c11 as well)
#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif
#include <errno.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "core_api.h"

extern void mb_core_attach_pion_runtime(void);
extern void pion_enter_mt(void);
extern uint32_t pion_mt_flag;
#ifdef PION_SQL_NATIVE_LINKED
extern void pion_sql_native_install(void);
#endif

static pthread_mutex_t g_out_mu = PTHREAD_MUTEX_INITIALIZER;

/// The most bytes one `@B` frame may carry beside its JSON.
#define STDIO_MAX_BYTES ((unsigned long long)16 * 1024 * 1024)

/// A `@B <n> <json>` line (`line`, `len` bytes, its newline taken off) and the `<n>` bytes after it on `in`, given to
/// `mb_core_send`. 0 once sent; -1, said on stderr, where the frame is not one.
static int send_bytes_frame(const char *line, size_t len, FILE *in) {
    const char *p = line + 3;
    const char *end = line + len;
    if (p >= end || *p < '0' || *p > '9') {
        fprintf(stderr, "core_runtime_stdio: @B frame without a byte count\n");
        return -1;
    }
    errno = 0;
    char *after = NULL;
    unsigned long long n = strtoull(p, &after, 10);
    if (errno != 0 || after == NULL || after >= end || *after != ' ' || n > STDIO_MAX_BYTES) {
        fprintf(stderr, "core_runtime_stdio: @B frame's byte count is not a number up to %llu\n", STDIO_MAX_BYTES);
        return -1;
    }
    const char *json = after + 1;
    size_t json_len = (size_t)(end - json);
    if (json_len == 0 || json[0] != '{') {
        fprintf(stderr, "core_runtime_stdio: @B frame without its JSON\n");
        return -1;
    }
    uint8_t *buf = NULL;
    if (n > 0) {
        buf = (uint8_t *)malloc((size_t)n);
        if (buf == NULL) {
            fprintf(stderr, "core_runtime_stdio: @B frame of %llu bytes: out of memory\n", n);
            return -1;
        }
        size_t got = 0;
        while (got < (size_t)n) {
            size_t r = fread(buf + got, 1, (size_t)n - got, in);
            if (r == 0) {
                fprintf(stderr, "core_runtime_stdio: @B frame cut short: %zu of %llu bytes\n", got, n);
                free(buf);
                return -1;
            }
            got += r;
        }
    }
    // (bytes beside the call even where there are none: a file of 0 bytes is one, `core_runtime.pion` `send_now`)
    static const uint8_t empty = 0;
    mb_core_send(json, json_len, buf != NULL ? buf : &empty, (size_t)n);
    free(buf);
    return 0;
}

/// What `in` says, a message a line or an `@B` frame, given to the core until it ends: 0, or 2 where a frame was not
/// one.
static int run_stream(FILE *in) {
    char *line = NULL;
    size_t cap = 0;
    ssize_t nread;
    int status = 0;
    while ((nread = getline(&line, &cap, in)) >= 0) {
        while (nread > 0 && (line[nread - 1] == '\n' || line[nread - 1] == '\r')) {
            nread--;
        }
        if (nread == 0) {
            continue;
        }
        line[nread] = '\0';
        if (nread >= 3 && line[0] == '@' && line[1] == 'B' && line[2] == ' ') {
            if (send_bytes_frame(line, (size_t)nread, in) != 0) {
                status = 2;
                break;
            }
            continue;
        }
        mb_core_send(line, (size_t)nread, NULL, 0);
    }
    free(line);
    return status;
}

static void on_host_message(
    const char *json,
    size_t len,
    const uint8_t *bytes,
    size_t blen,
    void *ctx) {
    (void)bytes;
    (void)blen;
    (void)ctx;
    pthread_mutex_lock(&g_out_mu);
    fwrite(json, 1, len, stdout);
    fputc('\n', stdout);
    fflush(stdout);
    pthread_mutex_unlock(&g_out_mu);
}

int main(int argc, char **argv) {
    const char *pos[2] = {NULL, NULL};
    int npos = 0;
    const char *mt_env = getenv("PION_CORE_MT");
    int mt = mt_env != NULL && strcmp(mt_env, "1") == 0;
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--mt") == 0) {
            mt = 1;
        } else if (strcmp(argv[i], "--st") == 0) {
            mt = 0;
        } else if (npos < 2) {
            pos[npos++] = argv[i];
        } else {
            npos = 3;
        }
    }
    if (npos != 2) {
        fprintf(stderr, "usage: %s [--mt | --st] <data_dir> <cloud_origin>\n", argv[0]);
        return 2;
    }
    if (mt) {
        /* (before any object is made, as the Android host enters it) */
        pion_enter_mt();
    }
    fprintf(stderr, "core_runtime_stdio: runtime %s\n", pion_mt_flag ? "MT" : "ST");
    const char *direct_env = getenv("PION_DIRECT_SQLITE");
    if (direct_env != NULL && strcmp(direct_env, "1") == 0) {
#ifdef PION_SQL_NATIVE_LINKED
        pion_sql_native_install();
#else
        fprintf(stderr, "%s: PION_DIRECT_SQLITE=1, but this program was built without sql_native\n", argv[0]);
        return 2;
#endif
    }
    fprintf(stderr, "core_runtime_stdio: sqlite %s\n", direct_env != NULL && strcmp(direct_env, "1") == 0 ? "direct" : "shell");
    mb_core_attach_pion_runtime();
    int beta = 1;
    const char *beta_env = getenv("STILLFAIL_E2E_BETA");
    if (beta_env != NULL && beta_env[0] != '\0') {
        beta = (beta_env[0] == '1') ? 1 : 0;
    }
    mb_core_start(pos[0], pos[1], beta, on_host_message, NULL);

    int status = run_stream(stdin);
    mb_core_stop();
    return status;
}
