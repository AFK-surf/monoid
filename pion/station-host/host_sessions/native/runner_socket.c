#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stddef.h>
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
