/* A stand-in for the Hermes core as an app carrying both cores links it (`client/hermes-host/linux_core.c` built
 * `-DSTILLFAIL_CORE_DUAL`: `core_api.h` and its data directory as `hermes_mb_core_*`), linked only by CI's gate of the
 * Linux `STILLFAIL_CORE=dual` program (`pion-ui.yml`'s `pion-app-host-build`): that the UI library, the Pion core, the
 * switch and this leave no symbol unresolved, without Hermes's engine or libsecret on the runner. */
#include <stddef.h>
#include <stdint.h>

typedef void (*hermes_stub_message_fn)(const char *json, size_t len, const uint8_t *bytes, size_t blen, void *ctx);

const char *hermes_mb_core_data_dir(void) { return "/tmp/stillfail-dual-stub"; }

void hermes_mb_core_start(const char *data_dir, const char *cloud_origin, int beta, hermes_stub_message_fn on_message,
                          void *ctx) {
  (void)data_dir, (void)cloud_origin, (void)beta;
  static const char fatal[] = "{\"fatal\":\"a stand-in core\"}";
  if (on_message) on_message(fatal, sizeof fatal - 1, NULL, 0, ctx);
}

void hermes_mb_core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  (void)json, (void)len, (void)bytes, (void)blen;
}

void hermes_mb_core_stop(void) {}
