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
  char path[] = "sqn-test-XXXXXX";
  int fd = mkstemp(path);
  if (fd < 0) return 1;
  CHECK(sqn_file_size(path) == 0, "empty file\n");
  CHECK(write(fd, "abc", 3) == 3 && sqn_file_size(path) == 3, "written file\n");
  close(fd);
  CHECK(unlink(path) == 0 && sqn_file_size(path) == -1, "missing file\n");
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
  // given empty (a launcher starting the app's own window), it is given: the old one inherited never stands in for it
  setenv("INVAR_WINDOW", "", 1);
  pion_env_renamed_carry();
  CHECK(getenv("INVAR_WINDOW") && !*getenv("INVAR_WINDOW"), "an empty INVAR_WINDOW kept: %s\n", getenv("INVAR_WINDOW"));
  CHECK(sqn_open_wait_ms() == 5000, "the app's own window, INVAR_WINDOW given empty, waits: %d\n", (int)sqn_open_wait_ms());
  // however many other old names the environment holds before it, the window's is carried
  unsetenv("INVAR_WINDOW");
  unsetenv("MBUI_WINDOW");
  for (int i = 0; i < 100; i++) {
    char k[32];
    snprintf(k, sizeof k, "MBUI_UNUSED_%d", i);
    setenv(k, "a", 1);
  }
  setenv("MBUI_WINDOW", "chat", 1);
  pion_env_renamed_carry();
  CHECK(getenv("INVAR_WINDOW") && !strcmp(getenv("INVAR_WINDOW"), "chat"), "carried past 100 other old names: %s\n", getenv("INVAR_WINDOW") ? getenv("INVAR_WINDOW") : "(unset)");
  CHECK(!getenv("INVAR_UNUSED_0"), "a name the app does not read is not carried\n");
  if (failed) return 1;
  puts("sql_native_os_test: ok");
  return 0;
}
