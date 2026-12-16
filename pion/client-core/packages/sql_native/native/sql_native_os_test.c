// sql_native_os.c's wait for an account's database as it opens, as the run of a window of the app's own is started:
// Invar starts it with INVAR_WINDOW (linux_life.h, mac_app.m, win_life.h), a launcher from before with the old name,
// which the host carries over as it starts (env_renamed.h). Run by pion-ui.yml beside core_secure_posix_test.c:
//   cc -Wall -Wextra -Werror pion/client-core/packages/sql_native/native/sql_native_os_test.c -o t && ./t
#include <stdio.h>

#include "../../core_runtime/native/env_renamed.h"
#include "sql_native_os.c"

static int failed;
#define CHECK(c, ...)                                                                                                  \
  do {                                                                                                                 \
    if (!(c)) {                                                                                                        \
      failed = 1;                                                                                                      \
      fprintf(stderr, "sql_native_os_test: " __VA_ARGS__);                                                             \
    }                                                                                                                  \
  } while (0)

int main(void) {
  unsetenv("INVAR_WINDOW");
  unsetenv("MBUI_WINDOW");
  CHECK(sqn_open_wait_ms() == 5000, "the app's window waits as a statement does: %d\n", (int)sqn_open_wait_ms());
  // what Invar gives the run of a window it starts
  setenv("INVAR_WINDOW", "{\"page\":\"chat\"}", 1);
  CHECK(sqn_open_wait_ms() == 0, "a window of its own (INVAR_WINDOW) waits none: %d\n", (int)sqn_open_wait_ms());
  setenv("INVAR_WINDOW", "", 1);
  CHECK(sqn_open_wait_ms() == 5000, "an empty INVAR_WINDOW is none: %d\n", (int)sqn_open_wait_ms());
  unsetenv("INVAR_WINDOW");
  // a launcher from before: the old name, carried as the host starts
  setenv("MBUI_WINDOW", "{\"page\":\"chat\"}", 1);
  pion_env_renamed_carry();
  CHECK(getenv("INVAR_WINDOW") && !strcmp(getenv("INVAR_WINDOW"), "{\"page\":\"chat\"}"), "the old name carried\n");
  CHECK(sqn_open_wait_ms() == 0, "a window of its own (old name) waits none: %d\n", (int)sqn_open_wait_ms());
  // a new one given is kept
  setenv("INVAR_WINDOW", "new", 1);
  pion_env_renamed_carry();
  CHECK(!strcmp(getenv("INVAR_WINDOW"), "new"), "the new name kept over the old\n");
  if (failed) return 1;
  puts("sql_native_os_test: ok");
  return 0;
}
