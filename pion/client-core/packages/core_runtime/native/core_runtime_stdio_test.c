// `core_runtime_stdio.c`'s input framing on a stand-in core: JSON lines, `@B <n> <json>` frames whose bytes (newlines
// and NULs among them) are read whole, and frames that are not ones ending the driver with status 2.
//
//   cc -O1 -Wall -Wextra -Werror -I pion/client-core/packages/core_abi/native
//     pion/client-core/packages/core_runtime/native/core_runtime_stdio_test.c -lpthread
//
// (`scripts/side.sh core-abi` runs it.)
#define main stdio_main
#include "core_runtime_stdio.c"
#undef main

#include <stdarg.h>

uint32_t pion_mt_flag = 0;
void pion_enter_mt(void) { pion_mt_flag = 1; }
void mb_core_attach_pion_runtime(void) {}
void mb_core_start(const char *data_dir, const char *cloud_origin, int beta, mb_core_message_fn on_message, void *ctx) {
    (void)data_dir;
    (void)cloud_origin;
    (void)beta;
    (void)on_message;
    (void)ctx;
}
void mb_core_stop(void) {}

/// What the stand-in core was sent, in order.
static struct {
    char json[256];
    size_t json_len;
    uint8_t bytes[64];
    size_t blen;
    int has_bytes;
} g_sent[8];
static int g_nsent = 0;

void mb_core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
    if (g_nsent >= 8 || len >= sizeof g_sent[0].json || blen > sizeof g_sent[0].bytes) {
        fprintf(stderr, "stdio test: sent more than the stand-in keeps\n");
        exit(1);
    }
    memcpy(g_sent[g_nsent].json, json, len);
    g_sent[g_nsent].json[len] = '\0';
    g_sent[g_nsent].json_len = len;
    if (bytes != NULL) memcpy(g_sent[g_nsent].bytes, bytes, blen);
    g_sent[g_nsent].blen = blen;
    g_sent[g_nsent].has_bytes = bytes != NULL;
    g_nsent++;
}

static int g_failed = 0;

static void expect(int ok, const char *fmt, ...) {
    if (ok) return;
    va_list ap;
    va_start(ap, fmt);
    fprintf(stderr, "FAIL ");
    vfprintf(stderr, fmt, ap);
    fprintf(stderr, "\n");
    va_end(ap);
    g_failed = 1;
}

/// The driver's reading (`run_stream`) of `input` (`len` bytes): its status.
static int run_on(const char *input, size_t len) {
    g_nsent = 0;
    FILE *f = tmpfile();
    if (f == NULL || fwrite(input, 1, len, f) != len || fseek(f, 0, SEEK_SET) != 0) {
        fprintf(stderr, "stdio test: no temporary file\n");
        exit(1);
    }
    int status = run_stream(f);
    fclose(f);
    return status;
}

int main(void) {
    // Lines and a frame between them: its bytes hold a newline, a NUL and what looks like a line of JSON.
    static const char frame[] =
        "{\"id\":1,\"call\":\"a\"}\n"
        "\n"
        "@B 10 {\"id\":2,\"call\":\"composer.add\"}\n"
        "x\n{\"id\":\0y"
        "{\"id\":3,\"call\":\"b\"}\r\n";
    int status = run_on(frame, sizeof frame - 1);
    expect(status == 0, "a well-formed run ends 0, not %d", status);
    expect(g_nsent == 3, "three messages sent, not %d", g_nsent);
    if (g_nsent == 3) {
        expect(strcmp(g_sent[0].json, "{\"id\":1,\"call\":\"a\"}") == 0 && !g_sent[0].has_bytes, "first line as it is, no bytes: %s", g_sent[0].json);
        expect(strcmp(g_sent[1].json, "{\"id\":2,\"call\":\"composer.add\"}") == 0, "the frame's JSON alone: %s", g_sent[1].json);
        expect(g_sent[1].has_bytes && g_sent[1].blen == 10 && memcmp(g_sent[1].bytes, "x\n{\"id\":\0y", 10) == 0, "the frame's 10 bytes whole");
        expect(strcmp(g_sent[2].json, "{\"id\":3,\"call\":\"b\"}") == 0 && !g_sent[2].has_bytes, "the line after the frame: %s", g_sent[2].json);
    }

    // A frame of no bytes: its JSON, nothing beside it.
    static const char empty[] = "@B 0 {\"id\":4}\n{\"id\":5}\n";
    status = run_on(empty, sizeof empty - 1);
    expect(status == 0 && g_nsent == 2 && g_sent[0].has_bytes && g_sent[0].blen == 0 && strcmp(g_sent[1].json, "{\"id\":5}") == 0, "an empty frame (bytes beside it, none of them) then a line (status %d, %d sent)", status, g_nsent);

    // Frames that are not ones: each ends the run with 2, nothing of it (or after it) sent.
    static const char *const bad[] = {
        "@B 5 {\"id\":6}\nabc",              // cut short
        "@B 16777217 {\"id\":7}\n",          // over the most a frame carries
        "@B 99999999999999999999999 {}\n",   // past what a count can be
        "@B x {\"id\":8}\n",                 // no count
        "@B 3{\"id\":9}\nabc",               // no space after the count
        "@B 3 \nabc",                        // no JSON
        "@B -1 {\"id\":10}\n",               // a negative count
    };
    for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
        status = run_on(bad[i], strlen(bad[i]));
        expect(status == 2 && g_nsent == 0, "bad frame %zu: status %d, %d sent", i, status, g_nsent);
    }

    if (g_failed) return 1;
    printf("core_runtime_stdio_test: ok\n");
    return 0;
}
