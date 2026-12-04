#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/un.h>
#include <unistd.h>
#ifdef __APPLE__
#include <pthread.h>
#include <sys/event.h>
#else
#include <sys/inotify.h>
#include <sys/syscall.h>
#endif

#ifdef __APPLE__
static int make_nb_socketpair(int sp[2]) {
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, sp) < 0) return -1;
    int yes = 1;
    for (int i = 0; i < 2; ++i) {
        int fl = fcntl(sp[i], F_GETFL, 0);
        if (fcntl(sp[i], F_SETFD, FD_CLOEXEC) < 0 || fl < 0 || fcntl(sp[i], F_SETFL, fl | O_NONBLOCK) < 0) {
            close(sp[0]);
            close(sp[1]);
            return -1;
        }
        (void)setsockopt(sp[i], SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
    }
    return 0;
}

typedef struct {
    int kq;
    int wfd;
    int extra_fd;
    int oneshot;
} kq_bridge_t;

static void *kq_bridge_thread(void *arg) {
    kq_bridge_t *b = (kq_bridge_t *)arg;
    struct kevent evs[8];
    for (;;) {
        int n = kevent(b->kq, NULL, 0, evs, 8, NULL);
        if (n < 0) {
            if (errno == EINTR) continue;
            break;
        }
        int closed = 0, triggered = 0;
        for (int i = 0; i < n; ++i) {
            if (evs[i].filter == EVFILT_READ && (int)evs[i].ident == b->wfd) {
                if (evs[i].flags & (EV_EOF | EV_ERROR)) closed = 1;
            } else {
                triggered = 1;
            }
        }
        if (closed) break;
        if (triggered) {
            unsigned char byte = 1;
            ssize_t r = send(b->wfd, &byte, 1, 0);
            (void)r;
            if (b->oneshot) break;
        }
    }
    if (b->extra_fd >= 0) close(b->extra_fd);
    close(b->wfd);
    close(b->kq);
    free(b);
    return NULL;
}

static int start_kq_bridge(int kq, int extra_fd, int oneshot) {
    int sp[2];
    if (make_nb_socketpair(sp) < 0) {
        if (extra_fd >= 0) close(extra_fd);
        close(kq);
        return -1;
    }
    struct kevent ev;
    EV_SET(&ev, (uintptr_t)sp[1], EVFILT_READ, EV_ADD | EV_ENABLE, 0, 0, NULL);
    if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) {
        close(sp[0]); close(sp[1]);
        if (extra_fd >= 0) close(extra_fd);
        close(kq);
        return -1;
    }
    kq_bridge_t *b = (kq_bridge_t *)malloc(sizeof(*b));
    if (!b) {
        close(sp[0]); close(sp[1]);
        if (extra_fd >= 0) close(extra_fd);
        close(kq);
        return -1;
    }
    b->kq = kq;
    b->wfd = sp[1];
    b->extra_fd = extra_fd;
    b->oneshot = oneshot;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_t th;
    int rc = pthread_create(&th, &attr, kq_bridge_thread, b);
    pthread_attr_destroy(&attr);
    if (rc != 0) {
        free(b);
        close(sp[0]); close(sp[1]);
        if (extra_fd >= 0) close(extra_fd);
        close(kq);
        return -1;
    }
    return sp[0];
}
#endif

/* Only the runner named in the ready message may accept this connection. */
int host_runner_connect(const char *path, int runner) {
    struct sockaddr_un addr = { .sun_family = AF_UNIX };
    if (!path || strlen(path) >= sizeof addr.sun_path) return -1;
    strcpy(addr.sun_path, path);
#ifdef __APPLE__
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    int yes = 1;
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0) { close(fd); return -1; }
    (void)setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
    struct timeval timeout = { .tv_sec = 2 };
    pid_t peer_pid = 0;
    socklen_t pid_len = sizeof peer_pid;
    uid_t peer_uid = (uid_t)-1;
    gid_t peer_gid = (gid_t)-1;
    if (setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof timeout) < 0 ||
        connect(fd, (struct sockaddr *)&addr, sizeof addr) < 0 ||
        getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &peer_pid, &pid_len) < 0 ||
        getpeereid(fd, &peer_uid, &peer_gid) < 0 ||
        (int)peer_pid != runner || peer_uid != geteuid()) {
        close(fd);
        return -1;
    }
#else
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return -1;
    struct timeval timeout = { .tv_sec = 2 };
    struct ucred peer;
    socklen_t len = sizeof peer;
    if (setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof timeout) < 0 ||
        connect(fd, (struct sockaddr *)&addr, sizeof addr) < 0 ||
        getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &len) < 0 ||
        peer.pid != runner || peer.uid != geteuid()) {
        close(fd);
        return -1;
    }
#endif
    return fd;
}

int host_runner_write(int fd, const char *line, long length) {
    while (length > 0) {
#ifdef MSG_NOSIGNAL
        ssize_t n = send(fd, line, length, MSG_NOSIGNAL);
#else
        ssize_t n = send(fd, line, length, 0);
#endif
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return -1;
        line += n;
        length -= n;
    }
    return 0;
}

/* Wait for the authenticated runner to drop its manifest before another
 * runner with the same session ID can be started. The protocol's "done"
 * request is asynchronous while the CLI still has pipes to drain. */
int host_agent_exit_handle(int pid) {
    if (pid <= 0) return -1;
#ifdef __APPLE__
    int kq = kqueue();
    if (kq < 0) return -1;
    if (fcntl(kq, F_SETFD, FD_CLOEXEC) < 0) { close(kq); return -1; }
    struct kevent ev;
    EV_SET(&ev, (uintptr_t)pid, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, NULL);
    if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) {
        int gone = errno == ESRCH;
        close(kq);
        if (!gone) return -1;
        int sp[2];
        if (make_nb_socketpair(sp) < 0) return -1;
        unsigned char byte = 1;
        ssize_t r = send(sp[1], &byte, 1, 0);
        (void)r;
        close(sp[1]);
        return sp[0];
    }
    return start_kq_bridge(kq, -1, 1);
#else
    return syscall(SYS_pidfd_open, pid, 0);
#endif
}

int host_runner_exit_handle(int fd) {
#ifdef __APPLE__
    pid_t peer_pid = 0;
    socklen_t len = sizeof peer_pid;
    if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &peer_pid, &len) < 0 || peer_pid <= 0)
        return -1;
    return host_agent_exit_handle((int)peer_pid);
#else
    struct ucred peer;
    socklen_t len = sizeof peer;
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &len) < 0)
        return -1;
    return host_agent_exit_handle(peer.pid);
#endif
}

void host_runner_wait_exit(int fd) {
    if (fd < 0) return;
    struct pollfd done = { .fd = fd, .events = POLLIN };
    int n;
    do { n = poll(&done, 1, 3000); } while (n < 0 && errno == EINTR);
    close(fd);
}

int host_agy_watch(const char *dir) {
#ifdef __APPLE__
    int dfd = open(dir, O_EVTONLY | O_CLOEXEC);
    if (dfd < 0) return -1;
    int kq = kqueue();
    if (kq < 0) { close(dfd); return -1; }
    if (fcntl(kq, F_SETFD, FD_CLOEXEC) < 0) { close(dfd); close(kq); return -1; }
    struct kevent ev;
    unsigned int fflags = NOTE_WRITE | NOTE_EXTEND | NOTE_ATTRIB | NOTE_LINK | NOTE_RENAME | NOTE_DELETE | NOTE_REVOKE;
    EV_SET(&ev, (uintptr_t)dfd, EVFILT_VNODE, EV_ADD | EV_CLEAR, fflags, 0, NULL);
    if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) {
        close(dfd);
        close(kq);
        return -1;
    }
    return start_kq_bridge(kq, dfd, 0);
#else
    int fd = inotify_init1(IN_CLOEXEC | IN_NONBLOCK);
    if (fd < 0) return -1;
    if (inotify_add_watch(fd, dir, IN_MOVED_TO | IN_CLOSE_WRITE | IN_DELETE_SELF) < 0) {
        close(fd);
        return -1;
    }
    return fd;
#endif
}

int host_agy_changed(int fd) {
    char events[4096];
    int changed = 0;
    while (read(fd, events, sizeof events) > 0) changed = 1;
    return changed;
}

#include <dirent.h>
#include <fcntl.h>
#include <signal.h>
#include <stdlib.h>
#include <sys/wait.h>
#ifdef __APPLE__
#include <spawn.h>
extern char **environ;
#else
static void close_inherited_fds_from_3(void) {
    DIR *d = opendir("/proc/self/fd");
    if (d != NULL) {
        int dfd = dirfd(d);
        struct dirent *ent;
        while ((ent = readdir(d)) != NULL) {
            if (ent->d_name[0] < '0' || ent->d_name[0] > '9') continue;
            char *end = NULL;
            long fd = strtol(ent->d_name, &end, 10);
            if (end && *end == '\0' && fd >= 3 && fd != dfd && fd <= 2147483647L) {
                close((int)fd);
            }
        }
        closedir(d);
        return;
    }
    long maxfd = sysconf(_SC_OPEN_MAX);
    if (maxfd < 0) maxfd = 4096;
    if (maxfd > 65536) maxfd = 65536;
    for (int fd = 3; fd < (int)maxfd; fd++) close(fd);
}
#endif

int host_awake_spawn(int use_systemd) {
#ifdef __APPLE__
    posix_spawn_file_actions_t fa;
    posix_spawnattr_t attr;
    if (posix_spawn_file_actions_init(&fa) != 0) return -1;
    if (posix_spawnattr_init(&attr) != 0) {
        posix_spawn_file_actions_destroy(&fa);
        return -1;
    }
    sigset_t empty;
    sigemptyset(&empty);
    int rc = posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDWR, 0) ||
             posix_spawn_file_actions_addopen(&fa, 1, "/dev/null", O_RDWR, 0) ||
             posix_spawn_file_actions_addopen(&fa, 2, "/dev/null", O_RDWR, 0) ||
             posix_spawnattr_setsigmask(&attr, &empty) ||
             posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSID | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_CLOEXEC_DEFAULT);
    pid_t pid = -1;
    if (rc == 0) {
        if (use_systemd) {
            char *argv[] = { "systemd-inhibit", "--what=idle", "--who=still.fail", "--why=agents", "--mode=block", "sleep", "86400", NULL };
            rc = posix_spawnp(&pid, "systemd-inhibit", &fa, &attr, argv, environ);
        } else {
            char *argv[] = { "caffeinate", "-i", NULL };
            rc = posix_spawnp(&pid, "caffeinate", &fa, &attr, argv, environ);
        }
    }
    posix_spawnattr_destroy(&attr);
    posix_spawn_file_actions_destroy(&fa);
    return rc == 0 ? (int)pid : -1;
#else
    pid_t pid = fork();
    if (pid < 0) return -1;
    if (pid == 0) {
        setsid();
        sigset_t empty;
        sigemptyset(&empty);
        sigprocmask(SIG_SETMASK, &empty, NULL);
        int devnull = open("/dev/null", O_RDWR);
        if (devnull >= 0) {
            dup2(devnull, 0);
            dup2(devnull, 1);
            dup2(devnull, 2);
            if (devnull > 2) close(devnull);
        }
        close_inherited_fds_from_3();
        if (use_systemd) {
            char *argv[] = { "systemd-inhibit", "--what=idle", "--who=still.fail", "--why=agents", "--mode=block", "sleep", "86400", NULL };
            execvp("systemd-inhibit", argv);
        } else {
            char *argv[] = { "caffeinate", "-i", NULL };
            execvp("caffeinate", argv);
        }
        _exit(127);
    }
    return (int)pid;
#endif
}

void host_awake_release(int pid) {
    if (pid <= 0) return;
    kill(-pid, SIGTERM);
    kill(pid, SIGTERM);
    for (int i = 0; i < 40; i++) {
        int st = 0;
        pid_t r = waitpid(pid, &st, WNOHANG);
        if (r == pid || r < 0) return;
        usleep(25000);
    }
    kill(-pid, SIGKILL);
    kill(pid, SIGKILL);
    int st = 0;
    waitpid(pid, &st, 0);
}

#ifdef __APPLE__
#include <libproc.h>
#include <sys/sysctl.h>
#endif

/* What a process of this user's runs as, for taking up an agent a station before left: its environment
 * (`NAME=value\0` each, `what` 0) or its working directory (`what` 1), copied into `buf`. Returns the length, or -1
 * where the system does not say it. Linux reads /proc; macOS asks the kernel (KERN_PROCARGS2, PROC_PIDVNODEPATHINFO). */
int host_proc_said(int pid, int what, char *buf, int cap) {
    if (pid <= 1 || cap <= 0) return -1;
#ifdef __APPLE__
    if (what == 1) {
        struct proc_vnodepathinfo vpi;
        if (proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, &vpi, (int)sizeof vpi) != (int)sizeof vpi) return -1;
        size_t n = strnlen(vpi.pvi_cdir.vip_path, sizeof vpi.pvi_cdir.vip_path);
        if ((int)n > cap) return -1;
        memcpy(buf, vpi.pvi_cdir.vip_path, n);
        return (int)n;
    }
    int mib[3] = { CTL_KERN, KERN_PROCARGS2, pid };
    size_t size = 0;
    if (sysctl(mib, 3, NULL, &size, NULL, 0) < 0 || size < sizeof(int)) return -1;
    char *raw = malloc(size);
    if (raw == NULL) return -1;
    if (sysctl(mib, 3, raw, &size, NULL, 0) < 0 || size < sizeof(int)) { free(raw); return -1; }
    /* argc, the executable's path, padding, argv[argc], then the environment, each NUL-ended */
    int argc;
    memcpy(&argc, raw, sizeof argc);
    size_t at = sizeof argc;
    while (at < size && raw[at] != '\0') at++;
    while (at < size && raw[at] == '\0') at++;
    for (int i = 0; i < argc && at < size; i++) {
        while (at < size && raw[at] != '\0') at++;
        at++;
    }
    /* (the environment after argv, past any padding) */
    while (at < size && raw[at] == '\0') at++;
    int out = 0;
    while (at < size && raw[at] != '\0') {
        size_t n = strnlen(raw + at, size - at);
        if (out + (int)n + 1 > cap) { free(raw); return -1; }
        memcpy(buf + out, raw + at, n);
        out += (int)n;
        buf[out++] = '\0';
        at += n + 1;
    }
    free(raw);
    return out;
#else
    char path[64];
    if (what == 1) {
        snprintf(path, sizeof path, "/proc/%d/cwd", pid);
        ssize_t n = readlink(path, buf, (size_t)cap);
        return n < 0 || n >= cap ? -1 : (int)n;
    }
    snprintf(path, sizeof path, "/proc/%d/environ", pid);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    int out = 0;
    for (;;) {
        if (out >= cap) { close(fd); return -1; }
        ssize_t n = read(fd, buf + out, (size_t)(cap - out));
        if (n < 0) { if (errno == EINTR) continue; close(fd); return -1; }
        if (n == 0) break;
        out += (int)n;
    }
    close(fd);
    return out;
#endif
}
