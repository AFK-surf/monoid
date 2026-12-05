#define _GNU_SOURCE
#include <stdint.h>

#if defined(__linux__) || defined(__APPLE__)
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#if defined(__APPLE__)
#include <libproc.h>
#include <sys/event.h>
#else
#include <sys/syscall.h>
#endif

static int same_file(const char *actual, const char *expected) {
    struct stat a, b;
    return stat(actual, &a) == 0 && stat(expected, &b) == 0 &&
        a.st_dev == b.st_dev && a.st_ino == b.st_ino;
}

// The Node launcher detaches its host and sets its working directory to the
// tab directory. Match both that directory and the installed executable before
// signaling anything. A stale or forged host.json alone grants no authority.
static int is_farview(pid_t pid, const char *cwd, const char *exe) {
    if (getsid(pid) != pid) return 0;
#if defined(__APPLE__)
    struct proc_vnodepathinfo paths;
    char binary[PROC_PIDPATHINFO_MAXSIZE];
    if (proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, &paths, (int)sizeof paths) != (int)sizeof paths ||
        proc_pidpath(pid, binary, (uint32_t)sizeof binary) <= 0) return 0;
    return same_file(paths.pvi_cdir.vip_path, cwd) && same_file(binary, exe);
#else
    char path[64];
    snprintf(path, sizeof path, "/proc/%d/cwd", pid);
    if (!same_file(path, cwd)) return 0;
    snprintf(path, sizeof path, "/proc/%d/exe", pid);
    return same_file(path, exe);
#endif
}

// Returns zero for a terminated process or a record that no longer names a
// matching host. A verified host that cannot be stopped leaves its files intact.
int32_t hc_end_inherited_farview(int32_t pid, const char *cwd, const char *exe) {
    if (pid <= 1 || !is_farview(pid, cwd, exe)) return 0;
#if defined(__APPLE__)
    int fd = kqueue();
    if (fd < 0) return -1;
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0) { close(fd); return -1; }
    struct kevent ev;
    EV_SET(&ev, (uintptr_t)pid, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, NULL);
    if (kevent(fd, &ev, 1, NULL, 0, NULL) < 0) {
        int result = errno == ESRCH ? 0 : -1;
        close(fd);
        return result;
    }
#else
    int fd = (int)syscall(SYS_pidfd_open, pid, 0);
    if (fd < 0) return errno == ESRCH ? 0 : -1;
#endif
    int result = -1;
    const int signals[] = { SIGTERM, SIGKILL };
    for (unsigned i = 0; i < sizeof signals / sizeof signals[0]; ++i) {
        if (!is_farview(pid, cwd, exe)) { result = 0; break; }
#if defined(__APPLE__)
        const struct timespec no_wait = { 0, 0 };
        int gone = kevent(fd, NULL, 0, &ev, 1, &no_wait);
        if (gone != 0) { result = gone > 0 ? 0 : -1; break; }
        if (kill(pid, signals[i]) < 0) { result = errno == ESRCH ? 0 : -1; break; }
        const struct timespec budget = { 1, 0 };
        int ready = kevent(fd, NULL, 0, &ev, 1, &budget);
#else
        if (syscall(SYS_pidfd_send_signal, fd, signals[i], NULL, 0) < 0) {
            result = errno == ESRCH ? 0 : -1;
            break;
        }
        struct pollfd exit_event = { .fd = fd, .events = POLLIN };
        int ready = poll(&exit_event, 1, 1000);
#endif
        if (ready > 0) { result = 0; break; }
        if (ready < 0 && errno != EINTR) break;
    }
    close(fd);
    return result;
}
#else
int32_t hc_end_inherited_farview(int32_t pid, const char *cwd, const char *exe) {
    (void)pid;
    (void)cwd;
    (void)exe;
    return 0;
}
#endif
