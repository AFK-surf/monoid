// sql_native_os.c's wait for an account's database as it opens, as the run of a window of the app's own is started:
// Invar starts it with INVAR_WINDOW (linux_life.h, mac_app.m, win_life.h). Run by pion-ui.yml beside
// core_secure_posix_test.c:
//   cc -Wall -Wextra -Werror pion/client-core/packages/sql_native/native/sql_native_os_test.c -o t && ./t
#include <stdio.h>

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
  CHECK(sqn_open_wait_ms() == 5000, "the app's window waits as a statement does: %d\n", (int)sqn_open_wait_ms());
  // what Invar gives the run of a window it starts
  setenv("INVAR_WINDOW", "{\"page\":\"chat\"}", 1);
  CHECK(sqn_open_wait_ms() == 0, "a window of its own (INVAR_WINDOW) waits none: %d\n", (int)sqn_open_wait_ms());
  setenv("INVAR_WINDOW", "", 1);
  CHECK(sqn_open_wait_ms() == 5000, "an empty INVAR_WINDOW is none: %d\n", (int)sqn_open_wait_ms());
  unsetenv("INVAR_WINDOW");
  if (failed) return 1;
  puts("sql_native_os_test: ok");
  return 0;
}
