#define _POSIX_C_SOURCE 200809L
#include <assert.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int monoid_tui_file_create(const char *path, int length);
int monoid_tui_file_write(int fd, const char *bytes, int length);
int monoid_tui_file_finish(int fd, int keep);

int main(void) {
    char path[] = "/tmp/monoid-tui-download.XXXXXX";
    int seed = mkstemp(path);
    assert(seed >= 0);
    assert(close(seed) == 0);
    int n = (int)strlen(path);
    assert(monoid_tui_file_create(path, n) == -1);
    assert(unlink(path) == 0);

    int active = monoid_tui_file_create(path, n);
    assert(active >= 0);
    assert(monoid_tui_file_create(path, n) == -2);
    assert(monoid_tui_file_write(active, "part", 4) == 0);
    assert(monoid_tui_file_finish(active, 0) == 0);
    assert(access(path, F_OK) != 0);

    int next = monoid_tui_file_create(path, n);
    assert(next >= 0);
    assert(monoid_tui_file_finish(next, 1) == 0);
    assert(access(path, F_OK) == 0);
    assert(unlink(path) == 0);
    return 0;
}
