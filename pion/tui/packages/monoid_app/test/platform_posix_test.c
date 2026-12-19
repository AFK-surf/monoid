#define _POSIX_C_SOURCE 200809L
#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#endif
#include <assert.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <stdio.h>
#include <sys/stat.h>
#include <sys/wait.h>

int monoid_tui_file_create(const char *path, int length);
int monoid_tui_file_write(int fd, const char *bytes, int length);
int monoid_tui_file_finish(int fd, int keep);
int monoid_tui_open_link(const char *text, int length);
const char *monoid_tui_locale(void);
const char *monoid_tui_user_agent(void);

int monoid_exec_load(const char *dir, int len, const char *digest);
int monoid_exec_save(const char *data, int len);
const char *monoid_tui_buffer(void);
void monoid_tui_free_buffer(void);
int monoid_exec_prompt(void);
int monoid_exec_init(void);
int monoid_exec_wait(int fd, int timeout);

// Exec installs signal handlers and inspects stdout once per process.
static void wait_test(int use_pipe) {
    pid_t pid = fork();
    assert(pid >= 0);
    if (pid == 0) {
        int output[2], wake[2];
        assert(pipe(wake) == 0);
        if (use_pipe) {
            assert(pipe(output) == 0);
            assert(dup2(output[1], STDOUT_FILENO) == STDOUT_FILENO);
            close(output[1]);
        } else {
            FILE *file = tmpfile();
            assert(file);
            assert(dup2(fileno(file), STDOUT_FILENO) == STDOUT_FILENO);
            fclose(file);
        }
        assert(monoid_exec_init() == 0);
        assert(monoid_exec_wait(wake[0], 0) == 0);
        if (use_pipe) {
            close(output[0]);
            assert(monoid_exec_wait(wake[0], 0) == -1);
        }
        _exit(0);
    }
    int status;
    assert(waitpid(pid, &status, 0) == pid);
    assert(WIFEXITED(status) && WEXITSTATUS(status) == 0);
}

static void receipt_test(void) {
    char root[] = "/tmp/monoid-tui-exec.XXXXXX";
    assert(mkdtemp(root));
    int len = (int)strlen(root);
    const char *hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    assert(monoid_exec_load(root, len, hash) == -1);
    assert(monoid_exec_save("pending", 7) == 0);
    assert(monoid_exec_save("done", 4) == 0);
    assert(monoid_exec_load(root, len, hash) == 4);
    assert(memcmp(monoid_tui_buffer(), "done", 4) == 0);
    monoid_tui_free_buffer();
    char file[256];
    snprintf(file, sizeof file, "%s/exec/%s", root, hash);
    struct stat info;
    assert(stat(file, &info) == 0 && (info.st_mode & 077) == 0);
    assert(unlink(file) == 0);
    assert(symlink("/dev/null", file) == 0);
    assert(monoid_exec_load(root, len, hash) == -2);
    assert(unlink(file) == 0);
    snprintf(file, sizeof file, "%s/exec", root);
    assert(rmdir(file) == 0 && rmdir(root) == 0);
}

static void prompt_test(const char *input, int expected) {
    int fds[2];
    assert(pipe(fds) == 0);
    assert(write(fds[1], input, strlen(input)) == (ssize_t)strlen(input));
    close(fds[1]);
    assert(dup2(fds[0], STDIN_FILENO) == STDIN_FILENO);
    close(fds[0]);
    assert(monoid_exec_prompt() == expected);
    monoid_tui_free_buffer();
}

static void locale_test(void) {
    assert(strcmp(monoid_tui_user_agent(), "Linux") == 0 || strcmp(monoid_tui_user_agent(), "Macintosh; Mac OS X") == 0);
    assert(unsetenv("LC_ALL") == 0 && unsetenv("LC_MESSAGES") == 0 && unsetenv("LANG") == 0);
    assert(strcmp(monoid_tui_locale(), "") == 0);
    assert(setenv("LANG", "en_US.UTF-8", 1) == 0);
    assert(strcmp(monoid_tui_locale(), "en_US.UTF-8") == 0);
    assert(setenv("LC_MESSAGES", "ja_JP.UTF-8", 1) == 0);
    assert(strcmp(monoid_tui_locale(), "ja_JP.UTF-8") == 0);
    assert(setenv("LC_ALL", "zh_TW.UTF-8", 1) == 0);
    assert(strcmp(monoid_tui_locale(), "zh_TW.UTF-8") == 0);
    // an empty value is as good as none: the next one is read
    assert(setenv("LC_ALL", "", 1) == 0);
    assert(strcmp(monoid_tui_locale(), "ja_JP.UTF-8") == 0);
    assert(setenv("LC_MESSAGES", "", 1) == 0);
    assert(strcmp(monoid_tui_locale(), "en_US.UTF-8") == 0);
    assert(setenv("LANG", "", 1) == 0);
    assert(strcmp(monoid_tui_locale(), "") == 0);
    assert(unsetenv("LC_ALL") == 0 && unsetenv("LC_MESSAGES") == 0 && unsetenv("LANG") == 0);
}

int main(void) {
    locale_test();
    wait_test(0);
    wait_test(1);
    receipt_test();
    prompt_test("你好", 6);
    prompt_test("\xe0\x80\x80", -1);
    prompt_test("\xed\xa0\x80", -1);
    prompt_test("\xf4\x90\x80\x80", -1);
    prompt_test("\xc2", -1);
    assert(setenv("SSH_CONNECTION", "10.0.0.1 50000 10.0.0.2 22", 1) == 0);
    assert(setenv("DISPLAY", ":0", 1) == 0);
    const char *url = "https://example.com/auth";
    assert(monoid_tui_open_link(url, (int)strlen(url)) == -2);
    assert(unsetenv("SSH_CONNECTION") == 0);
    assert(unsetenv("SSH_TTY") == 0);
    assert(unsetenv("SSH_CLIENT") == 0);
    assert(unsetenv("DISPLAY") == 0);
    assert(unsetenv("WAYLAND_DISPLAY") == 0);
#ifndef __APPLE__
    assert(monoid_tui_open_link(url, (int)strlen(url)) == -1);
#endif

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
