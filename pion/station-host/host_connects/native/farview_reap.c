#define _GNU_SOURCE
#include <stdint.h>

#if defined(__linux__) || defined(__APPLE__)
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#if defined(__APPLE__)
#include <libproc.h>
#include <mach/vm_prot.h>
#include <sys/event.h>
#include <sys/proc.h>
#else
#include <sys/syscall.h>
#endif

enum { HOST_UNCERTAIN = -1, HOST_GONE = 0, HOST_VERIFIED = 1 };

// station_sys owns the wait and holds the PID until its handle is closed.
int32_t hc_farview_child_exited(int32_t pid, int32_t block) {
    siginfo_t info = {0};
    int rc;
    do { rc = waitid(P_PID, (id_t)pid, &info, WEXITED | WNOWAIT | (block ? 0 : WNOHANG)); }
    while (rc < 0 && errno == EINTR);
    return rc < 0 || info.si_pid != 0;
}

int32_t hc_farview_child_is_zombie(int32_t pid, int32_t block) {
    siginfo_t info = {0};
    int rc;
    do { rc = waitid(P_PID, (id_t)pid, &info, WEXITED | WNOWAIT | (block ? 0 : WNOHANG)); }
    while (rc < 0 && errno == EINTR);
    return rc == 0 && info.si_pid == (pid_t)pid;
}

static int same_inode(const struct stat *a, const struct stat *b) {
    return a->st_dev == b->st_dev && a->st_ino == b->st_ino;
}

#if defined(__APPLE__)
static int same_vnode(const struct vinfo_stat *actual, const struct stat *expected) {
    return actual->vst_dev == (uint32_t)expected->st_dev && actual->vst_ino == expected->st_ino;
}

// proc_pidpath can name a replacement file. Confirm the vnode of the running
// executable's text mappings before trusting the current installation.
static int maps_executable(pid_t pid, const struct stat *exe) {
    uint64_t address = 0;
    for (unsigned i = 0; i < 1024; ++i) {
        struct proc_regionwithpathinfo region;
        if (proc_pidinfo(pid, PROC_PIDREGIONPATHINFO, address, &region, sizeof region) != (int)sizeof region) break;
        if ((region.prp_prinfo.pri_protection & VM_PROT_EXECUTE) && same_vnode(&region.prp_vip.vip_vi.vi_stat, exe)) return 1;
        uint64_t next = region.prp_prinfo.pri_address + region.prp_prinfo.pri_size;
        if (next <= address) break;
        address = next;
    }
    return 0;
}

static int is_exited_or_zombie(pid_t pid) {
    if (kill(pid, 0) < 0) return errno == ESRCH;
    struct proc_bsdinfo bsd;
    int rc = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &bsd, sizeof bsd);
    if (rc <= 0) return errno == ESRCH || (kill(pid, 0) < 0 && errno == ESRCH);
    return rc == (int)sizeof bsd &&
           (bsd.pbi_status == SZOMB || (bsd.pbi_flags & PROC_FLAG_INEXIT) != 0);
}

static int wait_kqueue_exit(int fd, pid_t pid, int timeout_ms) {
    struct timespec start, now;
    if (clock_gettime(CLOCK_MONOTONIC, &start) < 0) {
        struct kevent ev;
        const struct timespec budget = { timeout_ms / 1000, (timeout_ms % 1000) * 1000000L };
        int ready = kevent(fd, NULL, 0, &ev, 1, &budget);
        if (ready <= 0 && is_exited_or_zombie(pid)) return 1;
        return ready;
    }
    int64_t deadline_ns = (int64_t)start.tv_sec * 1000000000LL + start.tv_nsec + (int64_t)timeout_ms * 1000000LL;
    for (;;) {
        if (is_exited_or_zombie(pid)) return 1;
        if (clock_gettime(CLOCK_MONOTONIC, &now) < 0) return -1;
        int64_t rem_ns = deadline_ns - ((int64_t)now.tv_sec * 1000000000LL + now.tv_nsec);
        if (rem_ns <= 0) return is_exited_or_zombie(pid) ? 1 : 0;
        struct timespec budget = { (time_t)(rem_ns / 1000000000LL), (long)(rem_ns % 1000000000LL) };
        struct kevent ev;
        int ready = kevent(fd, NULL, 0, &ev, 1, &budget);
        if (ready > 0) return 1;
        if (ready == 0) return is_exited_or_zombie(pid) ? 1 : 0;
        if (errno != EINTR) return is_exited_or_zombie(pid) ? 1 : -1;
    }
}
#endif

#if !defined(__APPLE__)
static int is_exited_or_zombie(pid_t pid) {
    if (pid <= 1) return 1;
    if (kill(pid, 0) < 0) return errno == ESRCH;
    char path[64], stat_buf[4096];
    snprintf(path, sizeof path, "/proc/%d/stat", (int)pid);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return errno == ENOENT || errno == ESRCH;
    ssize_t n = read(fd, stat_buf, sizeof stat_buf - 1);
    close(fd);
    if (n <= 0) return 0;
    stat_buf[n] = '\0';
    char *rp = strrchr(stat_buf, ')');
    if (rp && rp[1] == ' ' && rp[2] != '\0') {
        return rp[2] == 'Z' || rp[2] == 'X' || rp[2] == 'x';
    }
    return 0;
}
#endif

// Non-reaping OS process-exit helpers shared by Chrome and Farview liveness checks.
int32_t hc_proc_exited(int32_t pid) {
    if (pid <= 1) return 1;
    return is_exited_or_zombie((pid_t)pid) ? 1 : 0;
}

// Returns >= 0 watch fd, -2 if pid already exited/zombie, or -1 if unavailable.
int32_t hc_proc_exit_open(int32_t pid) {
    if (pid <= 1) return -2;
    if (is_exited_or_zombie((pid_t)pid)) return -2;
#if defined(__APPLE__)
    int fd = kqueue();
    if (fd < 0) return -1;
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0) { close(fd); return -1; }
    struct kevent ev;
    EV_SET(&ev, (uintptr_t)pid, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, NULL);
    if (kevent(fd, &ev, 1, NULL, 0, NULL) < 0) {
        int rc = (errno == ESRCH || is_exited_or_zombie((pid_t)pid)) ? -2 : -1;
        close(fd);
        return rc;
    }
    if (is_exited_or_zombie((pid_t)pid)) { close(fd); return -2; }
    return fd;
#else
    int fd = (int)syscall(SYS_pidfd_open, pid, 0);
    if (fd < 0) return errno == ESRCH ? -2 : -1;
    if (is_exited_or_zombie((pid_t)pid)) { close(fd); return -2; }
    return fd;
#endif
}

// Waits for process exit on watch_fd or wake_fd readability up to timeout_ms (< 0 = wait forever).
// Returns 1 if process exited, 0 if woken or timed out, -1 on error.
int32_t hc_proc_exit_wait(int32_t watch_fd, int32_t wake_fd, int32_t timeout_ms) {
    if (watch_fd < 0) return -1;
#if defined(__APPLE__)
    if (wake_fd >= 0) {
        struct kevent wev;
        EV_SET(&wev, (uintptr_t)wake_fd, EVFILT_READ, EV_ADD, 0, 0, NULL);
        if (kevent(watch_fd, &wev, 1, NULL, 0, NULL) < 0 && errno != EEXIST) return -1;
    }
    int64_t deadline_ns = -1;
    if (timeout_ms >= 0) {
        struct timespec start;
        if (clock_gettime(CLOCK_MONOTONIC, &start) == 0) {
            deadline_ns = (int64_t)start.tv_sec * 1000000000LL + start.tv_nsec + (int64_t)timeout_ms * 1000000LL;
        }
    }
    for (;;) {
        struct timespec budget;
        struct timespec *tp = NULL;
        if (timeout_ms == 0) {
            budget.tv_sec = 0;
            budget.tv_nsec = 0;
            tp = &budget;
        } else if (deadline_ns >= 0) {
            struct timespec now;
            if (clock_gettime(CLOCK_MONOTONIC, &now) < 0) return -1;
            int64_t rem_ns = deadline_ns - ((int64_t)now.tv_sec * 1000000000LL + now.tv_nsec);
            if (rem_ns <= 0) return 0;
            budget.tv_sec = (time_t)(rem_ns / 1000000000LL);
            budget.tv_nsec = (long)(rem_ns % 1000000000LL);
            tp = &budget;
        }
        struct kevent evs[2];
        int n = kevent(watch_fd, NULL, 0, evs, 2, tp);
        if (n > 0) {
            for (int i = 0; i < n; ++i) {
                if (evs[i].filter == EVFILT_PROC) return 1;
            }
            return 0;
        }
        if (n == 0) return 0;
        if (errno != EINTR) return -1;
    }
#else
    struct pollfd pfds[2];
    pfds[0].fd = watch_fd;
    pfds[0].events = POLLIN;
    pfds[0].revents = 0;
    nfds_t nfds = 1;
    if (wake_fd >= 0) {
        pfds[1].fd = wake_fd;
        pfds[1].events = POLLIN;
        pfds[1].revents = 0;
        nfds = 2;
    }
    int64_t deadline_ms = -1;
    if (timeout_ms >= 0) {
        struct timespec start;
        if (clock_gettime(CLOCK_MONOTONIC, &start) == 0) {
            deadline_ms = (int64_t)start.tv_sec * 1000LL + start.tv_nsec / 1000000LL + (int64_t)timeout_ms;
        }
    }
    for (;;) {
        int rem = timeout_ms;
        if (deadline_ms >= 0) {
            struct timespec now;
            if (clock_gettime(CLOCK_MONOTONIC, &now) < 0) return -1;
            int64_t left = deadline_ms - ((int64_t)now.tv_sec * 1000LL + now.tv_nsec / 1000000LL);
            if (left <= 0) return 0;
            rem = left > 2147483647LL ? 2147483647 : (int)left;
        }
        int pr = poll(pfds, nfds, rem);
        if (pr > 0) {
            if (pfds[0].revents & (POLLIN | POLLHUP | POLLERR)) return 1;
            return 0;
        }
        if (pr == 0) return 0;
        if (errno != EINTR) return -1;
    }
#endif
}

void hc_proc_exit_close(int32_t watch_fd) {
    if (watch_fd >= 0) close(watch_fd);
}

// HOST_GONE allows the caller to remove a stale record. A running process in
// the tab directory remains an obstacle until its executable is verified.
int32_t hc_farview_host_state(int32_t pid, const char *cwd, const char *exe) {
    if (pid <= 1) return HOST_GONE;
    if (kill(pid, 0) < 0) return errno == ESRCH ? HOST_GONE : HOST_UNCERTAIN;
#if defined(__APPLE__)
    if (is_exited_or_zombie((pid_t)pid)) return HOST_GONE;
#endif
    struct stat directory, expected, actual;
    if (stat(cwd, &directory) < 0) return HOST_UNCERTAIN;
#if defined(__APPLE__)
    struct proc_vnodepathinfo paths;
    char binary[PROC_PIDPATHINFO_MAXSIZE];
    if (proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, &paths, sizeof paths) != (int)sizeof paths) {
        return is_exited_or_zombie((pid_t)pid) ? HOST_GONE : HOST_UNCERTAIN;
    }
    if (!same_vnode(&paths.pvi_cdir.vip_vi.vi_stat, &directory)) return HOST_GONE;
    // Node starts a new session. Pion starts a new process group in its own session.
    if (getpgid(pid) != pid || stat(exe, &expected) < 0 || proc_pidpath(pid, binary, sizeof binary) <= 0 ||
        stat(binary, &actual) < 0 || !same_inode(&actual, &expected) || !maps_executable(pid, &expected)) {
        return is_exited_or_zombie((pid_t)pid) ? HOST_GONE : HOST_UNCERTAIN;
    }
#else
    char path[64];
    snprintf(path, sizeof path, "/proc/%d/cwd", pid);
    if (stat(path, &actual) < 0) return errno == ENOENT || errno == ESRCH ? HOST_GONE : HOST_UNCERTAIN;
    if (!same_inode(&actual, &directory)) return HOST_GONE;
    snprintf(path, sizeof path, "/proc/%d/exe", pid);
    if (getpgid(pid) != pid || stat(exe, &expected) < 0 || stat(path, &actual) < 0 || !same_inode(&actual, &expected)) return HOST_UNCERTAIN;
#endif
    return HOST_VERIFIED;
}

extern int host_proc_said(int pid, int what, char *buf, int cap);

// Read only the Farview window ID after the caller has verified the host.
int32_t hc_farview_window_id(int32_t pid, char *id, int32_t cap) {
    const int env_cap = 1024 * 1024;
    char *env = malloc(env_cap);
    if (env == NULL) return 0;
    int size = host_proc_said(pid, 0, env, env_cap);
    int length = 0;
    static const char key[] = "FV_TAB_ID=";
    for (int at = 0; at < size;) {
        const char *entry = env + at;
        const char *end = memchr(entry, '\0', size - at);
        if (end == NULL) break;
        int value_length = (int)(end - entry) - (int)(sizeof key - 1);
        if (value_length > 0 && value_length <= cap && memcmp(entry, key, sizeof key - 1) == 0) {
            memcpy(id, entry + sizeof key - 1, value_length);
            length = value_length;
            break;
        }
        at = (int)(end - env) + 1;
    }
    free(env);
    return length;
}

int32_t hc_end_inherited_farview(int32_t pid, const char *cwd, const char *exe) {
    int state = hc_farview_host_state(pid, cwd, exe);
    if (state != HOST_VERIFIED) return state;
#if defined(__APPLE__)
    int fd = kqueue();
    if (fd < 0) return -1;
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0) { close(fd); return -1; }
    struct kevent ev;
    EV_SET(&ev, (uintptr_t)pid, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, NULL);
    if (kevent(fd, &ev, 1, NULL, 0, NULL) < 0) {
        int result = (errno == ESRCH || is_exited_or_zombie((pid_t)pid)) ? 0 : -1;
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
        state = hc_farview_host_state(pid, cwd, exe);
        if (state != HOST_VERIFIED) { result = state; break; }
#if defined(__APPLE__)
        const struct timespec no_wait = { 0, 0 };
        int gone;
        do { gone = kevent(fd, NULL, 0, &ev, 1, &no_wait); }
        while (gone < 0 && errno == EINTR);
        if (gone > 0) { result = 0; break; }
        if (gone < 0) { close(fd); return -1; }
        if (kill(pid, signals[i]) < 0) { result = errno == ESRCH ? 0 : -1; break; }
        int ready = wait_kqueue_exit(fd, (pid_t)pid, 1000);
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
#if defined(__APPLE__)
    if (result < 0 && is_exited_or_zombie((pid_t)pid)) result = 0;
#endif
    close(fd);
    return result;
}
#else
int32_t hc_proc_exited(int32_t pid) {
    (void)pid;
    return 0;
}

int32_t hc_proc_exit_open(int32_t pid) {
    (void)pid;
    return -1;
}

int32_t hc_proc_exit_wait(int32_t watch_fd, int32_t wake_fd, int32_t timeout_ms) {
    (void)watch_fd;
    (void)wake_fd;
    (void)timeout_ms;
    return -1;
}

void hc_proc_exit_close(int32_t watch_fd) {
    (void)watch_fd;
}

int32_t hc_farview_child_exited(int32_t pid, int32_t block) {
    (void)pid;
    (void)block;
    return 1;
}

int32_t hc_farview_child_is_zombie(int32_t pid, int32_t block) {
    (void)pid;
    (void)block;
    return 0;
}

int32_t hc_farview_window_id(int32_t pid, char *id, int32_t cap) {
    (void)pid;
    (void)id;
    (void)cap;
    return 0;
}

int32_t hc_farview_host_state(int32_t pid, const char *cwd, const char *exe) {
    (void)pid;
    (void)cwd;
    (void)exe;
    return 0;
}

int32_t hc_end_inherited_farview(int32_t pid, const char *cwd, const char *exe) {
    (void)pid;
    (void)cwd;
    (void)exe;
    return 0;
}
#endif
