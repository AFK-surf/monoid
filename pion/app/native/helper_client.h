// The app's side of still.fail Helper on this Mac (packages/sfskydive_native/native/helper_client_apple.m), for the
// app's 权限 page (packages/stillfail_host/native/stillfail_permissions_apple.m); and who signed this app. None of these waits for the Helper.
#ifndef STILLFAIL_HELPER_CLIENT_H
#define STILLFAIL_HELPER_CLIENT_H
#include <stddef.h>
#include <stdint.h>

// Whether QCC's program is run by the Helper, whose grants it then has: a Mac app signed by its team. A checkout's own
// build runs it itself, on the app's.
int32_t sf_helper_used(void);
// The team this app is signed by, "" where none (a checkout's own build). Written NUL-terminated; its length.
size_t sf_app_team(char *out, size_t cap);
// `{"grants":[{grant, state} × 3]}` as said last, never waited for; asked anew meanwhile, a change posted as `permissions`.
// Written NUL-terminated; its length, 0 where it does not fit.
size_t sf_helper_grants(char *out, size_t cap);
// The Helper's window that asks the person for `grant` ("" all three), the Helper put in its place and started first.
void sf_helper_ask(const char *grant, size_t len);
// What that window says, in the app's language (JSON, as `permissions.show` takes it).
void sf_helper_words(const char *json, size_t len);
#endif
