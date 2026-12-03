// std/proc owns its pipes internally. Upkeep needs one OS wait on stdout,
// process exit, and CancelToken, including children that close stdout early.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#ifdef __APPLE__
#include <sys/event.h>
#else
#include <sys/syscall.h>
#endif
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;
static int64_t mono_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static int make_cloexec_pipe(int pipes[2]) {
#ifdef __APPLE__
    if (pipe(pipes) != 0) return -1;
    if (fcntl(pipes[0], F_SETFD, FD_CLOEXEC) < 0 || fcntl(pipes[1], F_SETFD, FD_CLOEXEC) < 0) {
        close(pipes[0]);
        close(pipes[1]);
        return -1;
    }
    return 0;
#else
    return pipe2(pipes, O_CLOEXEC);
#endif
}

// Returns >= 0 fd pollable for process exit, -2 if already exited (ESRCH), -1 on error.
static int open_exit_watch(pid_t pid) {
#ifdef __APPLE__
    int kq = kqueue();
    if (kq < 0) return -1;
    if (fcntl(kq, F_SETFD, FD_CLOEXEC) < 0) { close(kq); return -1; }
    struct kevent ev;
    EV_SET(&ev, (uintptr_t)pid, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, NULL);
    if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) {
        int gone = errno == ESRCH;
        close(kq);
        return gone ? -2 : -1;
    }
    return kq;
#else
    int fd = (int)syscall(SYS_pidfd_open, pid, 0);
    return fd < 0 && errno == ESRCH ? -2 : fd;
#endif
}

// argv entries are NUL-terminated inside a length-delimited buffer.
char *upkeep_command(const char *packed, int len, int argc, int cancel,
                     int timeout, int *size) {
    if (argc < 1 || len < argc || cancel < 0) return NULL;
    char **argv = calloc((size_t)argc + 1, sizeof(*argv));
    char *out = NULL;
    if (!argv) return NULL;
    int pos = 0;
    for (int i = 0; i < argc; ++i) {
        if (pos >= len) goto done;
        argv[i] = (char *)packed + pos;
        const char *end = memchr(argv[i], 0, (size_t)(len-pos));
        if (!end) goto done;
        pos = (int)(end - packed) + 1;
    }
    if (pos != len) goto done;
    struct pollfd check = { cancel, POLLIN, 0 };
    if (poll(&check, 1, 0) != 0) goto done;
    int pipes[2];
    if (make_cloexec_pipe(pipes) != 0) goto done;
    posix_spawn_file_actions_t fa;
    posix_spawnattr_t attr;
    if (posix_spawn_file_actions_init(&fa)) goto pipes_done;
    if (posix_spawnattr_init(&attr)) goto fa_done;
    pid_t pid;
    // A session of its own, as Node's `detached: true`: an interactive shell (`zsh -i`) under a station started
    // from a terminal would otherwise take that terminal's foreground and stop on SIGTTOU/SIGTTIN until killed.
    // Its process group is its pid either way, so kill(-pid) still ends all it started.
#ifdef POSIX_SPAWN_SETSID
    short spawn_flags = POSIX_SPAWN_SETSID;
#else
    short spawn_flags = POSIX_SPAWN_SETPGROUP;
#endif
#ifdef __APPLE__
    spawn_flags |= POSIX_SPAWN_CLOEXEC_DEFAULT;
#endif
    if (posix_spawn_file_actions_adddup2(&fa, pipes[1], 1) ||
        posix_spawn_file_actions_addopen(&fa, 2, "/dev/null", O_WRONLY, 0) ||
        posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDONLY, 0) ||
        posix_spawnattr_setflags(&attr, spawn_flags) ||
#ifndef POSIX_SPAWN_SETSID
        posix_spawnattr_setpgroup(&attr, 0) ||
#endif
        posix_spawnp(&pid, argv[0], &fa, &attr, argv, environ)) goto attr_done;
    close(pipes[1]); pipes[1] = -1;
    int exitfd = open_exit_watch(pid);
    if (exitfd == -1) goto reap;
    struct pollfd fds[] = {{pipes[0], POLLIN, 0}, {exitfd >= 0 ? exitfd : -1, POLLIN, 0}, {cancel, POLLIN, 0}};
    int used = 0, cap = 4096, status = 0;
    char *buffer = malloc(cap);
    const int64_t until = mono_ms() + timeout;
    while (buffer) {
        int64_t left = until - mono_ms();
        if (left <= 0) break;
        int n = poll(fds, 3, (int)left);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0 || fds[2].revents) break;
        if (fds[0].revents) {
            char chunk[8192];
            ssize_t got = read(pipes[0], chunk, sizeof chunk);
            if (got < 0 && errno == EINTR) continue;
            if (got < 0 || got > (8<<20)-used) break;
            if (got == 0) { fds[0].fd = -1; }
            else {
                if (used+got > cap) {
                    while (used+got > cap) cap *= 2;
                    char *grown = realloc(buffer,cap);
                    if (!grown) break;
                    buffer = grown;
                }
                memcpy(buffer+used,chunk,(size_t)got); used += (int)got;
            }
        }
        if (fds[1].revents) fds[1].fd = -1;
        if (fds[0].fd < 0 && fds[1].fd < 0) {
            pid_t r;
            do { r = waitpid(pid,&status,0); } while (r < 0 && errno == EINTR);
            if (r == pid && WIFEXITED(status) && WEXITSTATUS(status) == 0) {
                out = buffer; buffer = NULL; *size = used;
            }
            pid = -1;
            break;
        }
    }
    free(buffer);
    if (exitfd >= 0) close(exitfd);
reap:
    if (pid > 0) {
        kill(-pid,SIGKILL);
        while (waitpid(pid,NULL,0) < 0 && errno == EINTR) {}
    }
attr_done:
    posix_spawnattr_destroy(&attr);
fa_done:
    posix_spawn_file_actions_destroy(&fa);
pipes_done:
    close(pipes[0]); if (pipes[1] >= 0) close(pipes[1]);
done:
    free(argv);
    return out;
}
