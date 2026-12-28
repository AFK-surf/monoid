#define _POSIX_C_SOURCE 200809L
#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#endif
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <spawn.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

#ifndef MONOID_TUI_VERSION
#define MONOID_TUI_VERSION "0.1.0-dev"
#endif

const char *monoid_tui_version(void) { return MONOID_TUI_VERSION; }

/* The operating system as `client.device` names it in `userAgent`. */
const char *monoid_tui_user_agent(void) {
#ifdef __APPLE__
    return "Macintosh; Mac OS X";
#else
    return "Linux";
#endif
}

/* The locale of the person's messages, by POSIX precedence: LC_ALL, then LC_MESSAGES, then LANG, the first that is
 * set and not empty ("" when none is). The pointer is the environment's own; the caller copies it. */
const char *monoid_tui_locale(void) {
    static const char *const names[] = {"LC_ALL", "LC_MESSAGES", "LANG"};
    for (size_t i = 0; i < sizeof(names) / sizeof(names[0]); i++) {
        const char *value = getenv(names[i]);
        if (value && *value) return value;
    }
    return "";
}

enum { LIMIT = 4 * 1024 * 1024 };
static char *buffer;
static int download_fd = -1;
static char *download_path;

int monoid_tui_wait_core(int fd, int timeout) {
    if (fd < 0) return -1;
    struct pollfd ready = {fd, POLLIN, 0};
    int count = poll(&ready, 1, timeout);
    if (count < 0 && errno == EINTR) return 0;
    return count > 0 && !(ready.revents & POLLIN) ? -1 : count;
}

int monoid_tui_process_id(void) { return (int)getpid(); }
const char *monoid_tui_buffer(void) { return buffer; }
void monoid_tui_free_buffer(void) { free(buffer); buffer = NULL; }

static int bounded_read(int fd, size_t limit) {
    monoid_tui_free_buffer();
    buffer = malloc(limit + 1);
    if (!buffer) return -1;
    size_t n = 0;
    while (n <= limit) {
        ssize_t count = read(fd, buffer + n, limit + 1 - n);
        if (count < 0 && errno == EINTR) continue;
        if (count < 0 || (count == 0 && n > limit)) break;
        if (count == 0) return (int)n;
        n += (size_t)count;
    }
    monoid_tui_free_buffer();
    return -1;
}

int monoid_tui_read_pipe(void) {
    return isatty(STDIN_FILENO) ? 0 : bounded_read(STDIN_FILENO, LIMIT);
}

static int write_all(int fd, const char *data, size_t len) {
    while (len > 0) {
        ssize_t n = write(fd, data, len);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return -1;
        data += n;
        len -= (size_t)n;
    }
    return 0;
}

static int await(pid_t child) {
    int status;
    pid_t result;
    do { result = waitpid(child, &status, 0); } while (result < 0 && errno == EINTR);
    return result == child && WIFEXITED(status) && WEXITSTATUS(status) == 0 ? 0 : -1;
}

static int run_editor(const char *path) {
    const char *editor = getenv("VISUAL");
    if (!editor || !*editor) editor = getenv("EDITOR");
    if (!editor || !*editor) editor = "vi";
    // This command is configured locally. Pass the temporary path as an argument.
    const char suffix[] = " \"$1\"";
    size_t n = strlen(editor);
    char *command = malloc(n + sizeof suffix);
    if (!command) return -1;
    memcpy(command, editor, n);
    memcpy(command + n, suffix, sizeof suffix);
    int tty = open("/dev/tty", O_RDWR | O_CLOEXEC);
    int result = -1;
    posix_spawn_file_actions_t files;
    if (tty >= 0 && posix_spawn_file_actions_init(&files) == 0) {
        int error = 0;
        for (int fd = 0; fd < 3 && error == 0; ++fd)
            error = posix_spawn_file_actions_adddup2(&files, tty, fd);
        char *args[] = {"sh", "-c", command, "monoid-editor", (char *)path, NULL};
        pid_t child;
        if (error == 0 && posix_spawn(&child, "/bin/sh", &files, NULL, args, environ) == 0)
            result = await(child);
        posix_spawn_file_actions_destroy(&files);
    }
    if (tty >= 0) close(tty);
    free(command);
    return result;
}

static int regular_read(const char *path) {
    int fd = open(path, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOFOLLOW);
    if (fd < 0) return -1;
    struct stat st;
    int result = fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_size <= LIMIT ? bounded_read(fd, LIMIT) : -1;
    close(fd);
    return result;
}

int monoid_tui_edit(const char *data, int len) {
    char dir[] = "/tmp/monoid-tui.XXXXXX";
    if (!mkdtemp(dir)) return -1;
    char path[sizeof dir + sizeof "/draft.txt"];
    snprintf(path, sizeof path, "%s/draft.txt", dir);
    int fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    int written = fd >= 0 ? write_all(fd, data, (size_t)len) : -1;
    if (fd >= 0 && close(fd) < 0) written = -1;
    int size = written == 0 && run_editor(path) == 0 ? regular_read(path) : -1;
    unlink(path);
    rmdir(dir);
    return size;
}

int monoid_tui_open_link(const char *text, int len) {
    if (len <= 0 || memchr(text, 0, (size_t)len)) return -1;
    if (getenv("SSH_CONNECTION") || getenv("SSH_TTY") || getenv("SSH_CLIENT")) return -2;
#ifndef __APPLE__
    if (!getenv("DISPLAY") && !getenv("WAYLAND_DISPLAY")) return -1;
    const char *program = "xdg-open";
#else
    const char *program = "open";
#endif
    char *url = strndup(text, (size_t)len);
    if (!url) return -1;
    char *args[] = {"sh", "-c", "\"$1\" \"$2\" </dev/null >/dev/null 2>&1 &", "monoid-browser", (char *)program, url, NULL};
    pid_t child;
    int error = posix_spawn(&child, "/bin/sh", NULL, NULL, args, environ);
    if (error == 0) error = await(child);
    free(url);
    return error;
}

int monoid_tui_iterm(void) {
    const char *name = getenv("TERM_PROGRAM");
    return name && strcmp(name, "iTerm.app") == 0;
}

int monoid_tui_prompt(const char *text, int len) {
    int fd = open("/dev/tty", O_RDWR | O_CLOEXEC);
    if (fd < 0) return -1;
    monoid_tui_free_buffer();
    buffer = malloc(4096);
    int n = -1;
    if (buffer && write_all(fd, text, (size_t)len) == 0) {
        ssize_t count;
        do { count = read(fd, buffer, 4096); } while (count < 0 && errno == EINTR);
        if (count > 0 && buffer[count - 1] == '\n') n = (int)count - 1;
    }
    close(fd);
    return n;
}

int monoid_tui_file_read(const char *text, int len) {
    if (len <= 0 || memchr(text, 0, (size_t)len)) return -1;
    char *path = strndup(text, (size_t)len);
    if (!path) return -1;
    int size = regular_read(path);
    free(path);
    return size;
}

int monoid_tui_file_finish(int fd, int keep) {
    if (fd < 0 || fd != download_fd) return -1;
    int result = close(fd);
    if (!keep || result < 0) unlink(download_path);
    free(download_path);
    download_path = NULL;
    download_fd = -1;
    return result;
}

static void discard_download(void) { monoid_tui_file_finish(download_fd, 0); }

int monoid_tui_file_create(const char *text, int len) {
    static int registered;
    if (download_fd >= 0) return -2;
    if (len <= 0 || memchr(text, 0, (size_t)len)) return -1;
    if (!registered) {
        if (atexit(discard_download) != 0) return -1;
        registered = 1;
    }
    char *path = strndup(text, (size_t)len);
    if (!path) return -1;
    int fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (fd < 0) { free(path); return -1; }
    download_path = path;
    download_fd = fd;
    return fd;
}

int monoid_tui_file_write(int fd, const char *bytes, int len) {
    return fd >= 0 && fd == download_fd ? write_all(fd, bytes, (size_t)len) : -1;
}

static FILE *diagnostics;
static int stderr_saved = -1;

// A Core worker may log while the UI is drawing. Keep terminal ownership
// until the Core has stopped. An explicit stderr redirection still works.
int monoid_tui_capture_diagnostics(void) {
    if (!isatty(STDERR_FILENO)) return 0;
    diagnostics = tmpfile();
    if (!diagnostics) return -1;
    stderr_saved = fcntl(STDERR_FILENO, F_DUPFD_CLOEXEC, 3);
    if (stderr_saved < 0 || dup2(fileno(diagnostics), STDERR_FILENO) < 0) {
        if (stderr_saved >= 0) close(stderr_saved);
        stderr_saved = -1;
        fclose(diagnostics);
        diagnostics = NULL;
        return -1;
    }
    return 0;
}

void monoid_tui_restore_diagnostics(void) {
    if (stderr_saved < 0) return;
    fflush(stderr);
    (void)dup2(stderr_saved, STDERR_FILENO);
    close(stderr_saved);
    stderr_saved = -1;
    if (fseek(diagnostics, 0, SEEK_END) == 0) {
        long n = ftell(diagnostics);
        if (n > 0 && fseek(diagnostics, n > 16384 ? n - 16384 : 0, SEEK_SET) == 0) {
            char chunk[4096];
            size_t read;
            while ((read = fread(chunk, 1, sizeof chunk, diagnostics)) > 0)
                if (write_all(STDERR_FILENO, chunk, read) < 0) break;
        }
    }
    fclose(diagnostics);
    diagnostics = NULL;
}

// Exec shares Core's directory lock. Only access receipts after Core has opened
// the account. The filename is a SHA-256 digest, never user-supplied path text.
static int receipt_dir = -1;
static char receipt_name[65];

int monoid_exec_load(const char *path, int len, const char *digest) {
    if (len <= 0 || memchr(path, 0, (size_t)len)) return -2;
    char *dir = strndup(path, (size_t)len);
    if (!dir) return -2;
    int root = open(dir, O_DIRECTORY | O_RDONLY | O_CLOEXEC);
    free(dir);
    if (root < 0) return -2;
    int created = mkdirat(root, "exec", 0700);
    if ((created && errno != EEXIST) || (!created && fsync(root))) {
        close(root);
        return -2;
    }
    if (receipt_dir >= 0) close(receipt_dir);
    receipt_dir = openat(root, "exec", O_DIRECTORY | O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    close(root);
    if (receipt_dir < 0) return -2;
    memcpy(receipt_name, digest, 64);
    if (strspn(receipt_name, "0123456789abcdef") != 64) return -2;
    int fd = openat(receipt_dir, receipt_name, O_RDONLY | O_NONBLOCK | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0) return errno == ENOENT ? -1 : -2;
    struct stat st;
    int size = fstat(fd, &st) == 0 && S_ISREG(st.st_mode) ? bounded_read(fd, LIMIT) : -1;
    close(fd);
    return size > 0 ? size : -2;
}

int monoid_exec_save(const char *data, int len) {
    if (receipt_dir < 0 || len <= 0 || len > LIMIT) return -1;
    const char *tmp = ".pending";
    if (unlinkat(receipt_dir, tmp, 0) && errno != ENOENT) return -1;
    int fd = openat(receipt_dir, tmp, O_WRONLY | O_CREAT | O_CLOEXEC | O_EXCL, 0600);
    if (fd < 0) return -1;
    int ok = write_all(fd, data, (size_t)len) == 0 && fsync(fd) == 0;
    if (close(fd) || !ok || renameat(receipt_dir, tmp, receipt_dir, receipt_name)) return -1;
    return fsync(receipt_dir);
}

static int interrupts[2];
static short stdout_events;
static void interrupt_exec(int sig) {
    (void)sig;
    int saved = errno;
    ssize_t ignored = write(interrupts[1], "x", 1);
    (void)ignored;
    errno = saved;
}

int monoid_exec_init(void) {
#ifdef __APPLE__
    // Darwin needs POLLHUP to wake a pipe writer when the reader goes away.
    // Requesting it on a regular file or /dev/null can report POLLNVAL.
    struct stat st;
    if (fstat(STDOUT_FILENO, &st)) return -1;
    stdout_events = S_ISFIFO(st.st_mode) ? POLLHUP : 0;
#endif
    if (pipe(interrupts)) return -1;
    for (int i = 0; i < 2; ++i) {
        if (fcntl(interrupts[i], F_SETFD, FD_CLOEXEC) || fcntl(interrupts[i], F_SETFL, O_NONBLOCK)) return -1;
    }
    struct sigaction sa = {0};
    sa.sa_handler = interrupt_exec;
    sigemptyset(&sa.sa_mask);
    if (signal(SIGPIPE, SIG_IGN) == SIG_ERR) return -1;
    return sigaction(SIGINT, &sa, NULL);
}

int monoid_exec_wait(int fd, int timeout) {
    struct pollfd ready[] = {{fd, POLLIN, 0}, {interrupts[0], POLLIN, 0}, {STDOUT_FILENO, stdout_events, 0}};
    int n = poll(ready, 3, timeout);
    if (n < 0 && errno == EINTR) return 0;
    if (n < 0 || ready[2].revents || (ready[0].revents & ~POLLIN)) return -1;
    if (ready[1].revents & POLLIN) {
        char byte;
        if (read(interrupts[0], &byte, 1) == 1) return 1;
    }
    return 0;
}

int monoid_exec_line(const char *line, int len) {
    return write_all(STDOUT_FILENO, line, (size_t)len);
}

// Reject malformed UTF-8 before making a Pion string or reserving a request.
int monoid_exec_prompt(void) {
    int len = monoid_tui_read_pipe();
    const unsigned char *s = (const unsigned char *)buffer;
    for (int i = 0; i < len;) {
        unsigned char lead = s[i++];
        if (lead == 0 || lead > 0xf4 || (lead >= 0x80 && lead < 0xc2)) return -1;
        if (lead < 0x80) continue;
        int trail = lead < 0xe0 ? 1 : lead < 0xf0 ? 2 : 3;
        if (len - i < trail) return -1;
        if ((lead == 0xe0 && s[i] < 0xa0) || (lead == 0xed && s[i] >= 0xa0) ||
            (lead == 0xf0 && s[i] < 0x90) || (lead == 0xf4 && s[i] >= 0x90)) return -1;
        while (trail-- > 0) if ((s[i++] & 0xc0) != 0x80) return -1;
    }
    return len;
}
