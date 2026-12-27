// The shell the host shim is linked with, in this package's own tests: there is none, and none of them asks it
// anything (dedup's calls are the shim's own). Never linked into anything shipped.
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>

typedef void (*sf_complete)(
    void *ctx,
    uint64_t id,
    const uint8_t *json,
    size_t json_len,
    const uint8_t *error,
    size_t error_len,
    const uint8_t *bytes,
    size_t bytes_len,
    uint8_t has_bytes);

void *sf_shell_start(const char *data_dir, sf_complete complete, void *ctx) {
    (void)data_dir; (void)complete; (void)ctx;
    return NULL;
}
void sf_shell_stop(void *shell) { (void)shell; }
void sf_shell_call(const void *shell, uint64_t id, const char *op, const uint8_t *json, size_t json_len,
                   const uint8_t *bytes, size_t bytes_len, uint8_t has_bytes) {
    (void)shell; (void)id; (void)op; (void)json; (void)json_len; (void)bytes; (void)bytes_len; (void)has_bytes;
    abort();
}
uint8_t *sf_shell_call_sync(const void *shell, const char *op, const uint8_t *json, size_t json_len, size_t *out_len) {
    (void)shell; (void)op; (void)json; (void)json_len; (void)out_len;
    abort();
}
void sf_free(uint8_t *ptr, size_t len) { (void)len; free(ptr); }
