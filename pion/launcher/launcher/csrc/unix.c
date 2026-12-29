// Single owner: the launcher thread. Signal handlers only set flags and wake poll.
#define _GNU_SOURCE
#define _DARWIN_C_SOURCE
#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#ifdef __APPLE__
#include <libproc.h>
#include <mach-o/dyld.h>
#include <sys/sysctl.h>
#define st_mtim st_mtimespec
#define st_ctim st_ctimespec
#endif

int sf_apple(void) {
#ifdef __APPLE__
    return 1;
#else
    return 0;
#endif
}

#ifdef __linux__
static int is_ascii_ws(char c) { return c == ' ' || c == '\t' || c == '\r' || c == '\n'; }

static int parse_oom_adj(const char *buf, int *out) {
    const char *p = buf;
    while (is_ascii_ws(*p))
        p++;
    int neg = 0;
    if (*p == '-') {
        neg = 1;
        p++;
    }
    int digits = 0;
    long long n = 0;
    while (*p >= '0' && *p <= '9') {
        digits++;
        if (digits > 15)
            return -1;
        n = n * 10 + (*p - '0');
        p++;
    }
    if (digits == 0 || n > 1000)
        return -1;
    while (is_ascii_ws(*p))
        p++;
    if (*p != '\0')
        return -1;
    *out = neg ? -(int)n : (int)n;
    return 0;
}

static int write_oom_adj(const char *path, int val) {
    char text[16];
    int len = snprintf(text, sizeof text, "%d", val);
    if (len <= 0 || len >= (int)sizeof text)
        return -1;
    int fd = open(path, O_WRONLY | O_CLOEXEC);
    if (fd < 0)
        return -1;
    int sent = 0;
    while (sent < len) {
        ssize_t k = write(fd, text + sent, (size_t)(len - sent));
        if (k < 0 && errno == EINTR)
            continue;
        if (k <= 0)
            break;
        sent += (int)k;
    }
    int err = close(fd);
    return (sent == len && err == 0) ? 0 : -1;
}

// Lower oom_score_adj from >0 to 0, else 100 (unprivileged user-manager floor), matching job_fence.pion lower_oom_score.
// Never raises negative values; fails open silently. Returns the resulting score, or -1 if unreadable/invalid.
static int sf_lower_oom_score_at(const char *path, int *was_out) {
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0)
        return -1;
    char buf[32];
    ssize_t n;
    for (;;) {
        n = read(fd, buf, sizeof(buf) - 1);
        if (n < 0 && errno == EINTR)
            continue;
        break;
    }
    close(fd);
    if (n <= 0)
        return -1;
    buf[n] = '\0';
    int now = 0;
    if (parse_oom_adj(buf, &now) != 0)
        return -1;
    if (was_out)
        *was_out = now;
    if (now <= 0)
        return now;
    static const int targets[2] = {0, 100};
    for (int i = 0; i < 2; i++) {
        int to = targets[i];
        if (to >= now)
            continue;
        if (write_oom_adj(path, to) == 0)
            return to;
    }
    return now;
}
#endif

void sf_log(const char *level, const char *msg);

int sf_lower_oom_score(void) {
#ifdef __linux__
    int was = 0;
    int now = sf_lower_oom_score_at("/proc/self/oom_score_adj", &was);
    if (now >= 0 && was > 0 && now < was) {
        char msg[96];
        snprintf(msg, sizeof msg, "oom_score_adj lowered from %d to %d", was, now);
        sf_log("INFO", msg);
    }
    return now;
#else
    return 0;
#endif
}

int64_t sf_now(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1000LL + t.tv_nsec / 1000000;
}

int64_t sf_uptime_ms(void) {
    struct timespec t;
#ifdef __APPLE__
    clock_gettime(CLOCK_UPTIME_RAW, &t);
#else
    clock_gettime(CLOCK_MONOTONIC, &t);
#endif
    return t.tv_sec * 1000LL + t.tv_nsec / 1000000;
}
static int cloak(int fd) { return fcntl(fd, F_SETFD, FD_CLOEXEC); }
static int nb(int fd) { return fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK); }
static int wakefd[2] = {-1, -1};
static const int signals[] = {SIGTERM, SIGINT, SIGHUP, SIGUSR1, SIGUSR2, SIGCHLD};
static volatile sig_atomic_t pending[6];
static sigset_t mask;
static void caught(int sig) {
    int saved = errno;
    for (int i = 0; i < 6; i++)
        if (sig == signals[i])
            pending[i] = 1;
    ssize_t n = write(wakefd[1], "!", 1);
    (void)n;
    errno = saved;
}
static void drain(void) {
    char buf[256];
    while (read(wakefd[0], buf, sizeof buf) > 0) {
    }
}
int sf_signal(void) {
    for (int i = 0; i < 6; i++)
        if (pending[i]) {
            pending[i] = 0;
            return i + 1;
        }
    return 0;
}
int sf_init(void) {
    for (int i = 0; i < 10; i++)
        if (fcntl(i, F_GETFD) < 0 && open("/dev/null", i < 3 ? O_RDWR : O_RDWR | O_CLOEXEC) != i)
            return -1;
    struct rlimit lim;
    if (!getrlimit(RLIMIT_NOFILE, &lim) && lim.rlim_cur < 65536) {
        lim.rlim_cur = lim.rlim_max < 65536 ? lim.rlim_max : 65536;
        setrlimit(RLIMIT_NOFILE, &lim);
    }
    if (pipe(wakefd) || cloak(wakefd[0]) || cloak(wakefd[1]) || nb(wakefd[0]) || nb(wakefd[1]))
        return -1;
    sigemptyset(&mask);
    for (int i = 0; i < 6; i++)
        sigaddset(&mask, signals[i]);
    struct sigaction sa = {.sa_handler = caught, .sa_flags = SA_NOCLDSTOP | SA_RESTART, .sa_mask = mask};
    for (int i = 0; i < 6; i++)
        if (sigaction(signals[i], &sa, NULL))
            return -1;
    signal(SIGPIPE, SIG_IGN);
    return sigprocmask(SIG_UNBLOCK, &mask, NULL);
}
static void child(void) {
    for (int i = 0; i < 6; i++)
        signal(signals[i], SIG_DFL);
    signal(SIGPIPE, SIG_DFL);
    if (setpgid(0, 0))
        _exit(126);
    int fd = open("/dev/null", O_RDWR);
    if (fd < 0 || dup2(fd, 0) < 0)
        _exit(126);
    close(fd);
}
int sf_lock(const char *path) {
    int fd = open(path, O_RDWR | O_CREAT | O_CLOEXEC, 0666);
    if (fd < 0)
        return -1;
    if (!flock(fd, LOCK_EX | LOCK_NB))
        return fd;
    int held = errno == EWOULDBLOCK;
    close(fd);
    return held ? -2 : -1;
}
int sf_bind(int port) {
    int fd = socket(AF_INET, SOCK_STREAM, 0), one = 1;
    if (fd < 0)
        return -1;
    struct sockaddr_in a = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK), .sin_port = htons(port)};
    if (cloak(fd) || setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one) || bind(fd, (void *)&a, sizeof a) ||
        listen(fd, 128)) {
        int taken = errno == EADDRINUSE;
        close(fd);
        return taken ? -2 : -1;
    }
    return fd;
}
int sf_port(int fd) {
    struct sockaddr_in a;
    socklen_t n = sizeof a;
    return getsockname(fd, (void *)&a, &n) ? -1 : ntohs(a.sin_port);
}
int sf_put(const char *path, const char *s, int n) {
    char tmp[PATH_MAX];
    if (snprintf(tmp, sizeof tmp, "%s.tmp-%d", path, getpid()) >= (int)sizeof tmp)
        return -1;
    unlink(tmp);
    int fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (fd < 0)
        return -1;
    while (n > 0) {
        ssize_t k = write(fd, s, n);
        if (k < 0 && errno == EINTR)
            continue;
        if (k <= 0)
            break;
        n -= k;
        s += k;
    }
    if (close(fd) || n || rename(tmp, path)) {
        unlink(tmp);
        return -1;
    }
    return 0;
}
const char *sf_stat_regular_file(const char *path) {
    static char buf[160];
    struct stat st;
    if (!path || lstat(path, &st) != 0 || !S_ISREG(st.st_mode))
        return "";
    snprintf(buf, sizeof buf, "%llu:%llu:%lld:%ld:%lld:%ld",
             (unsigned long long)st.st_dev, (unsigned long long)st.st_ino,
             (long long)st.st_mtim.tv_sec, (long)st.st_mtim.tv_nsec,
             (long long)st.st_ctim.tv_sec, (long)st.st_ctim.tv_nsec);
    return buf;
}
int sf_remove_regular_file_if_snapshot(const char *path, const char *expected) {
    if (!path || !expected || !expected[0])
        return -1;
    const char *cur = sf_stat_regular_file(path);
    if (!cur[0] || strcmp(cur, expected) != 0)
        return -1;
    return unlink(path) == 0 ? 0 : -1;
}
const char *sf_stamp(const char *p) {
    static char buf[256];
    struct stat s;
    if (stat(p, &s) || !S_ISREG(s.st_mode))
        return "";
    snprintf(buf, sizeof buf, "%lld:%lld.%ld:%llu/%lld.%ld:%u", (long long)s.st_size, (long long)s.st_mtim.tv_sec,
             (long)s.st_mtim.tv_nsec, (unsigned long long)s.st_ino, (long long)s.st_ctim.tv_sec,
             (long)s.st_ctim.tv_nsec, (unsigned)s.st_mode);
    return buf;
}
int sf_save(const char *source, const char *target, const char *meta) {
    char tmp[PATH_MAX];
    struct stat a, b;
    if (stat(source, &a) || snprintf(tmp, sizeof tmp, "%s.tmp-%d", target, getpid()) >= (int)sizeof tmp)
        return -1;
    unlink(tmp);
    if (linkat(AT_FDCWD, source, AT_FDCWD, tmp, AT_SYMLINK_FOLLOW)) {
        int in = open(source, O_RDONLY | O_CLOEXEC);
        if (in < 0)
            return -1;
        int out = open(tmp, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0755);
        if (out < 0) {
            close(in);
            return -1;
        }
        char buf[32768];
        ssize_t n;
        for (;;) {
            n = read(in, buf, sizeof buf);
            if (n < 0 && errno == EINTR)
                continue;
            if (n <= 0)
                break;
            ssize_t sent = 0;
            while (sent < n) {
                ssize_t k = write(out, buf + sent, n - sent);
                if (k < 0 && errno == EINTR)
                    continue;
                if (k <= 0)
                    break;
                sent += k;
            }
            if (sent != n)
                break;
        }
        close(in);
        int bad = fchmod(out, 0755);
        if (close(out) || bad || n)
            goto fail;
    }
    if (stat(source, &b) || a.st_dev != b.st_dev || a.st_ino != b.st_ino || a.st_size != b.st_size ||
        a.st_mtim.tv_sec != b.st_mtim.tv_sec || a.st_mtim.tv_nsec != b.st_mtim.tv_nsec)
        goto fail;
    if (unlink(meta) && errno != ENOENT)
        goto fail;
    if (!rename(tmp, target))
        return 0;
fail:
    unlink(tmp);
    return -1;
}
int sf_kill(int pid, int group) {
    if (pid <= 1)
        return -1;
    if (group && getpgid(pid) == pid && pid > 1)
        return kill(-pid, SIGKILL);
    return pid > 1 ? kill(pid, SIGKILL) : -1;
}
static int peer;
int sf_peer(void) { return peer; }
// posix_spawn avoids copying the launcher's page tables and doing allocation in
// a fork child. The file actions always read above the entire ABI fd range.
#include <spawn.h>
extern char **environ;
int sf_spawn(char **argv, int mcp, int admin, const char *front) {
    int sv[2], from[3] = {-1, -1, -1};
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv))
        return -1;
    pid_t pid = -1;
    char **env = NULL;
    char front_env[PATH_MAX + 32];
    posix_spawnattr_t attr;
    posix_spawn_file_actions_t actions;
    if (cloak(sv[0]) || cloak(sv[1]) || nb(sv[0]) || posix_spawnattr_init(&attr))
        goto done;
    if (posix_spawn_file_actions_init(&actions))
        goto attr_done;
    sigset_t defaults = mask;
    sigaddset(&defaults, SIGPIPE);
    if (posix_spawnattr_setsigdefault(&attr, &defaults) || posix_spawnattr_setpgroup(&attr, 0) ||
        posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_SETSIGDEF) ||
        posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0))
        goto cleanup;
    int source[] = {mcp, admin, sv[1]};
    for (int i = 0; i < 3; i++) {
        int fd = source[i];
        if (fd < 10)
            fd = from[i] = fcntl(fd, F_DUPFD_CLOEXEC, 10);
        if (fd < 10 || posix_spawn_file_actions_adddup2(&actions, fd, i + 3))
            goto cleanup;
    }
    size_t n = 0;
    while (environ[n])
        n++;
    env = calloc(n + 3, sizeof(char *));
    if (!env)
        goto cleanup;
    size_t k = 0;
    for (size_t i = 0; i < n; i++) {
        if (!strncmp(environ[i], "STILLFAIL_MESH_FRONT=", sizeof("STILLFAIL_MESH_FRONT=") - 1))
            continue;
#ifdef __APPLE__
        if (!strncmp(environ[i], "MallocSpaceEfficient=", sizeof("MallocSpaceEfficient=") - 1))
            continue;
#endif
        env[k++] = environ[i];
    }
#ifdef __APPLE__
    env[k++] = "MallocSpaceEfficient=1";
#endif
    if (*front) {
        if (snprintf(front_env, sizeof front_env, "STILLFAIL_MESH_FRONT=%s", front) >= (int)sizeof front_env)
            goto cleanup;
        env[k++] = front_env;
    }
    if (posix_spawnp(&pid, argv[0], &actions, &attr, argv, env))
        pid = -1;
cleanup:
    free(env);
    for (int i = 0; i < 3; i++)
        if (from[i] >= 0)
            close(from[i]);
    posix_spawn_file_actions_destroy(&actions);
attr_done:
    posix_spawnattr_destroy(&attr);
done:
    close(sv[1]);
    if (pid < 0)
        close(sv[0]);
    else
        peer = sv[0];
    return pid;
}
int sf_wait(int pid) {
    int status;
    if (pid <= 1)
        return -1;
    pid_t r = waitpid(pid, &status, WNOHANG);
    if (r <= 0)
        return r < 0 && errno == ECHILD ? 0 : -1;
    return WIFEXITED(status) ? WEXITSTATUS(status) : 256 + WTERMSIG(status);
}
static struct pollfd fds[12];
static int count;
void sf_watch(int fd, int writing) {
    if (fd >= 0 && count < 11)
        fds[count++] = (struct pollfd){fd, POLLIN | (writing ? POLLOUT : 0), 0};
}
int sf_poll(int timeout) {
    sf_watch(wakefd[0], 0);
    int n = count;
    count = 0;
    for (int i = 0; i < 6; i++)
        if (pending[i])
            timeout = 0;
    int r = poll(fds, n, timeout);
    int failed = r < 0 && errno != EINTR;
    drain();
    return failed ? -1 : 0;
}
int sf_read(int fd, char *p, int n) {
    ssize_t r = read(fd, p, n);
    if (r < 0 && (errno == EAGAIN || errno == EINTR))
        return -1;
    return r < 0 ? 0 : (int)r;
}
int sf_send(int fd, const char *p, int n) {
    ssize_t r = write(fd, p, n);
    if (r < 0 && (errno == EAGAIN || errno == EINTR))
        return 0;
    return r < 0 ? n : (int)r;
}
// Capture a probe or a front's listening line. SIGCHLD covers exit after stdout closes.
// Waits are on the uptime, so that a Mac asleep times out nothing (poll counts no sleep either).
static int wait_for(int pid, int64_t end) {
    for (;;) {
        int status = sf_wait(pid);
        if (status >= 0)
            return status;
        int64_t left = end - sf_uptime_ms();
        if (left <= 0)
            return -1;
        struct pollfd p = {wakefd[0], POLLIN, 0};
        if (poll(&p, 1, (int)left) < 0 && errno != EINTR)
            return -1;
        drain();
    }
}
static int begin_capture(char **argv, int front, int op[2], int ip[2]) {
    if (pipe(op))
        return -1;
    if (front && pipe(ip)) {
        close(op[0]);
        close(op[1]);
        return -1;
    }
    pid_t pid = fork();
    if (!pid) {
        child();
        close(op[0]);
        if (dup2(op[1], 1) < 0)
            _exit(126);
        close(op[1]);
        if (front) {
            close(ip[1]);
            if (dup2(ip[0], 0) < 0)
                _exit(126);
            close(ip[0]);
            char threads[32];
            long n = sysconf(_SC_NPROCESSORS_ONLN);
            snprintf(threads, sizeof threads, "%ld", n > 0 ? n : 2);
            setenv("STILLFAIL_SHELL_THREADS", threads, 1);
#ifdef __linux__
            const char *arenas = getenv("MALLOC_ARENA_MAX");
            if (!arenas || !*arenas)
                setenv("MALLOC_ARENA_MAX", "2", 1);
#endif
        } else if (dup2(0, 2) < 0)
            _exit(126);
        execvp(argv[0], argv);
        _exit(127);
    }
    close(op[1]);
    if (front)
        close(ip[0]);
    if (pid <= 1 || nb(op[0]) || cloak(op[0])) {
        if (pid > 1) {
            sf_kill(pid, 1);
            wait_for(pid, sf_uptime_ms() + 1000);
        }
        if (ip[1] >= 0)
            close(ip[1]);
        close(op[0]);
        return -1;
    }
    return pid;
}
int sf_begin_version(char *path) {
    char *args[] = {path, "--version", NULL};
    int op[2], ip[2] = {-1, -1};
    int pid = begin_capture(args, 0, op, ip);
    if (pid > 1)
        peer = op[0];
    return pid;
}
int sf_capture(char **argv, int timeout, int front, char *out, int limit) {
    int op[2], ip[2] = {-1, -1};
    int64_t end = sf_uptime_ms() + timeout;
    if (pending[0] || pending[1])
        return -1;
    int pid = begin_capture(argv, front, op, ip);
    if (pid <= 1)
        return -1;
    int result = -1, len = 0;
    for (;;) {
        if (pending[0] || pending[1])
            break;
        int64_t left = end - sf_uptime_ms();
        if (left <= 0) {
            result = -2;
            break;
        }
        struct pollfd f[] = {{op[0], POLLIN, 0}, {wakefd[0], POLLIN, 0}};
        if (poll(f, 2, (int)left) < 0) {
            if (errno == EINTR)
                continue;
            break;
        }
        if (f[1].revents)
            drain();
        if (pending[0] || pending[1])
            break;
        if (!f[0].revents)
            continue;
        int n = sf_read(op[0], out + len, limit + 1 - len);
        if (n < 0)
            continue;
        if (n == 0) {
            if (front)
                break;
            int status = wait_for(pid, end);
            if (status < 0) {
                result = -2;
                break;
            }
            pid = -1;
            result = status == 0 ? len : status == 127 ? -1 : -3;
            break;
        }
        len += n;
        if (len > limit) {
            result = -3;
            break;
        }
        if (front && memchr(out, '\n', len)) {
            if (cloak(ip[1]))
                break;
            peer = ip[1];
            ip[1] = -1;
            out[len] = 0;
            result = pid;
            pid = -1;
            break;
        }
    }
    if (pid > 1) {
        sf_kill(pid, 1);
        wait_for(pid, sf_uptime_ms() + 1000);
    }
    if (ip[1] >= 0)
        close(ip[1]);
    close(op[0]);
    return result;
}
void sf_end(int pid, int input) {
    if (input > 2)
        close(input);
    if (pid > 1 && wait_for(pid, sf_uptime_ms() + 1000) < 0) {
        fprintf(stderr, "front %d did not end with its stdin\n", pid);
        sf_kill(pid, 0);
        wait_for(pid, sf_uptime_ms() + 1000);
    }
}
int sf_connect(const char *path) {
    struct sockaddr_un a;
    size_t len = strlen(path);
    if (len == 0 || len > sizeof a.sun_path)
        return -1;
    memset(&a, 0, sizeof a);
    a.sun_family = AF_UNIX;
    // A full-width pathname has no room for a trailing NUL.
    memcpy(a.sun_path, path, len);
    socklen_t slen = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + len + (len < sizeof a.sun_path ? 1 : 0));
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0)
        return -1;
    if (nb(fd) || cloak(fd) || connect(fd, (struct sockaddr *)&a, slen)) {
        close(fd);
        return -1;
    }
    return fd;
}
const char *sf_exe(void) {
    static char path[PATH_MAX];
#ifdef __APPLE__
    uint32_t n = sizeof path;
    if (_NSGetExecutablePath(path, &n))
        return "";
#else
    ssize_t n = readlink("/proc/self/exe", path, sizeof(path) - 1);
    if (n < 0)
        return "";
    path[n] = 0;
#endif
    return path;
}
const char *sf_uuid(void) {
#ifdef __APPLE__
    const struct mach_header_64 *h = (const void *)_dyld_get_image_header(0);
    if (h && h->magic == MH_MAGIC_64) {
        const unsigned char *p = (const void *)(h + 1);
        size_t left = h->sizeofcmds;
        for (uint32_t i = 0; i < h->ncmds && left >= sizeof(struct load_command); i++) {
            const struct load_command *lc = (const void *)p;
            if (lc->cmdsize < sizeof *lc || lc->cmdsize > left)
                break;
            if (lc->cmd == LC_UUID && lc->cmdsize >= sizeof(struct uuid_command)) {
                static char uuid[33];
                const struct uuid_command *u = (const void *)p;
                for (int j = 0; j < 16; j++)
                    snprintf(uuid + 2 * j, 3, "%02x", u->uuid[j]);
                return uuid;
            }
            left -= lc->cmdsize;
            p += lc->cmdsize;
        }
    }
#endif
    return "";
}
const char *sf_image(const char *file) {
    static char id[128];
    struct stat s;
    char buf[32768];
    ssize_t n;
    int fd = open(file, O_RDONLY | O_CLOEXEC);
    if (fd < 0)
        return "";
    if (fstat(fd, &s) || !S_ISREG(s.st_mode)) {
        close(fd);
        return "";
    }
    // This fingerprint only compares images on this host. Hash whole words
    // on the cold path, preserving the length and tail of the final block.
    uint64_t hash = (uint64_t)s.st_size;
    for (;;) {
        n = read(fd, buf, sizeof buf);
        if (n < 0 && errno == EINTR)
            continue;
        if (n <= 0)
            break;
        ssize_t i = 0;
        for (; i + 8 <= n; i += 8) {
            uint64_t word;
            memcpy(&word, buf + i, sizeof word);
            hash = (hash ^ word) * 0x9e3779b185ebca87ULL;
        }
        for (; i < n; i++)
            hash = hash * 1099511628211ULL ^ (unsigned char)buf[i];
    }
    close(fd);
    if (n < 0)
        return "";
    snprintf(id, sizeof id, "%llu:%llu:%llu", (unsigned long long)s.st_dev, (unsigned long long)s.st_ino,
             (unsigned long long)hash);
    return id;
}
int sf_is_child(int pid) {
    if (pid <= 1)
        return 0;
    siginfo_t info = {0};
    return waitid(P_PID, (id_t)pid, &info, WEXITED | WNOHANG | WNOWAIT) == 0;
}
int sf_adopt(int fd, int control) {
    struct stat st;
    if (fstat(fd, &st) || S_ISCHR(st.st_mode))
        return -1;
    return fd <= 2 || fd == wakefd[0] || fd == wakefd[1] || cloak(fd) || (control && nb(fd)) ? -1 : 0;
}
int sf_exec(char **args, int lock, int mcp, int admin, int control, int input) {
    if (lock < 0) {
        signal(SIGPIPE, SIG_DFL);
        return execvp(args[0], args);
    }
    int list[] = {lock, mcp, admin, control, input}, i = 0;
    if (sigprocmask(SIG_BLOCK, &mask, NULL))
        return -1;
    for (; i < 5 && list[i] > 2; i++)
        if (fcntl(list[i], F_SETFD, 0))
            break;
    if (i == (input > 2 ? 5 : 4))
        execv(args[0], args);
    while (i > 0)
        cloak(list[--i]);
    sigprocmask(SIG_UNBLOCK, &mask, NULL);
    return -1;
}
// The socket may have disappeared. Resolve only its parent (notably /var on macOS).
static int socket_name(const char *name, char *out) {
    char dir[PATH_MAX], resolved[PATH_MAX];
    const char *slash = strrchr(name, '/');
    if (!slash || slash - name >= PATH_MAX)
        return 0;
    size_t n = slash == name ? 1 : (size_t)(slash - name);
    memcpy(dir, name, n);
    dir[n] = 0;
    return realpath(dir, resolved) && snprintf(out, PATH_MAX, "%s%s", resolved, slash) < PATH_MAX;
}
static int same_socket(const char *a, const char *b) {
    char x[PATH_MAX], y[PATH_MAX];
    return !strcmp(a, b) || (socket_name(a, x) && socket_name(b, y) && !strcmp(x, y));
}
// Match fronts_of in the Rust launcher. Linux supplies only argv. On macOS envp follows argc arguments.
static int front_args_match(const char *p, size_t len, int argc, const char *socket_path) {
    const char *end = p + len, *prev = NULL;
    int mesh = 0, socket_found = 0;
    while (p < end && argc != 0) {
        const char *next = memchr(p, 0, end - p);
        if (!next)
            break;
        if (prev && !strcmp(prev, "--builder") && !strcmp(p, "mesh"))
            mesh = 1;
        if (!socket_found && prev && !strcmp(prev, "--socket")) {
            if (!same_socket(p, socket_path))
                return 0;
            socket_found = 1;
        }
        if (mesh && socket_found)
            return 1;
        prev = p;
        p = next + 1;
        if (argc > 0)
            argc--;
    }
    return 0;
}
static void check_front(int pid, int keep, const char *socket_path, char *buf, size_t size) {
    if (pid <= 1 || pid == keep || pid == getpid())
        return;
    int argc = -1;
    char *p = buf, *end;
#ifdef __APPLE__
    struct proc_bsdinfo info;
    if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof info) != (int)sizeof info || info.pbi_uid != getuid())
        return;
    int mib[] = {CTL_KERN, KERN_PROCARGS2, pid};
    if (sysctl(mib, 3, buf, &size, NULL, 0) || size <= sizeof(int))
        return;
    end = buf + size;
    memcpy(&argc, p, sizeof argc);
    if (argc <= 0)
        return;
    p += sizeof argc;
    while (p < end && *p)
        p++;
    while (p < end && !*p)
        p++;
#else
    char path[64];
    struct stat st;
    snprintf(path, sizeof path, "/proc/%d/cmdline", pid);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0)
        return;
    ssize_t n = fstat(fd, &st) || st.st_uid != getuid() ? -1 : read(fd, buf, size);
    close(fd);
    if (n <= 0)
        return;
    end = p + n;
#endif
    if (!front_args_match(p, end - p, argc, socket_path))
        return;
    fprintf(stderr, "front left from before (pid %d)\n", pid);
    if (pid <= 1 || kill(pid, SIGKILL))
        return;
    int64_t end_at = sf_uptime_ms() + 2000;
    while (pid > 1 && sf_uptime_ms() < end_at) {
        if (waitpid(pid, NULL, WNOHANG) == pid || (pid > 1 && kill(pid, 0) < 0 && errno == ESRCH))
            break;
        // An orphan need not be our child, so SIGCHLD alone cannot wake us.
        int left = (int)(end_at - sf_uptime_ms());
        if (left <= 0 || pending[0] || pending[1])
            break;
        poll(NULL, 0, left < 20 ? left : 20);
    }
}
#ifdef __APPLE__
static void clean_user_fronts(const char *path, int keep, char *buf, size_t size) {
    uid_t uid = getuid();
    int bytes = proc_listpids(PROC_UID_ONLY, uid, NULL, 0);
    const int limit = 4 * 1024 * 1024;
    const int slack = 64 * sizeof(pid_t);
    if (bytes <= 0 || bytes > limit - slack)
        return;
    bytes += slack;
    // Processes can start between the size query and the scan. Retry a full buffer before acting on any PID.
    for (int attempt = 0; attempt < 3; attempt++) {
        pid_t *ids = malloc(bytes);
        if (!ids)
            return;
        int got = proc_listpids(PROC_UID_ONLY, uid, ids, bytes);
        if (got <= 0 || got > bytes) {
            free(ids);
            return;
        }
        if (got == bytes && attempt < 2 && bytes <= limit / 2) {
            free(ids);
            bytes *= 2;
            continue;
        }
        for (int i = 0; i < got / (int)sizeof(pid_t); i++)
            check_front(ids[i], keep, path, buf, size);
        free(ids);
        return;
    }
}
#endif
void sf_clean(const char *path, int keep) {
#ifdef __APPLE__
    int mib[] = {CTL_KERN, KERN_ARGMAX};
    int argmax;
    size_t len = sizeof argmax;
    if (sysctl(mib, 2, &argmax, &len, NULL, 0) || len != sizeof argmax || argmax <= 0)
        argmax = 65536;
    if (argmax > 4 * 1024 * 1024)
        argmax = 4 * 1024 * 1024;
    char *buf = malloc(argmax);
    if (buf) {
        clean_user_fronts(path, keep, buf, argmax);
        free(buf);
    }
#else
    DIR *d = opendir("/proc");
    if (!d)
        return;
    char buf[65536];
    struct dirent *e;
    while ((e = readdir(d)))
        if (e->d_name[0] >= '1' && e->d_name[0] <= '9')
            check_front(atoi(e->d_name), keep, path, buf, sizeof buf);
    closedir(d);
#endif
}
int sf_count(const char *path) {
    DIR *d = opendir(path);
    if (!d)
        return -1;
    int n = 0;
    while (readdir(d))
        n++;
    closedir(d);
    return n - 2;
}
void sf_log(const char *level, const char *msg) {
    struct timespec t;
    clock_gettime(CLOCK_REALTIME, &t);
    struct tm utc;
    gmtime_r(&t.tv_sec, &utc);
    char stamp[32];
    strftime(stamp, sizeof stamp, "%Y-%m-%dT%H:%M:%S", &utc);
    fprintf(stderr, "%s.%03ldZ %5s stillfail-station: %s\n", stamp, t.tv_nsec / 1000000, level, msg);
    fflush(stderr);
}
static pid_t start_install(const char *script, const char *dir, char **env) {
    pid_t pid = fork();
    if (!pid) {
        child();
        dup2(0, 1);
        dup2(0, 2);
        execle("/bin/sh", "sh", "-c",
               "( sh \"$1\"; s=$?; printf '%s\\n' \"$s\" > \"$2/update.exit.writing.$$\" && mv -f -- "
               "\"$2/update.exit.writing.$$\" \"$2/update.exit\" ) > \"$2/update.log\" 2>&1 < /dev/null &",
               "sh", script, dir, (char *)NULL, env);
        _exit(127);
    }
    return pid;
}

int sf_install(const char *script, const char *dir, char **env) {
    pid_t pid = start_install(script, dir, env);
    return pid > 1 ? wait_for(pid, sf_uptime_ms() + 3000) : -1;
}

const char *sf_front_stamp(const char *path) {
    static char key[PATH_MAX + 160];
    struct stat st;
    if (access(path, X_OK) || stat(path, &st) || !S_ISREG(st.st_mode))
        return "";
    snprintf(key, sizeof key, "%s:%llu:%llu:%lld:%ld:%lld:%u", path, (unsigned long long)st.st_dev,
             (unsigned long long)st.st_ino, (long long)st.st_mtim.tv_sec, (long)st.st_mtim.tv_nsec,
             (long long)st.st_size, (unsigned)st.st_mode);
    return key;
}
#ifdef __linux__
#ifdef SF_SPARSE_MAPS
#include <sys/mman.h>
// The runtime reserves sparse anonymous slabs. A THP fault on a 2 MiB
// mapping otherwise commits the whole page for a few KiB of live objects.
// Only allocations in the embedded runtime are wrapped, never its children.
void *sf_mmap(void *addr, size_t len, int prot, int flags, int fd, off_t off) {
    void *p = mmap(addr, len, prot, flags, fd, off);
    if (p != MAP_FAILED && (flags & MAP_ANONYMOUS) && len >= 2097152)
        madvise(p, len, MADV_NOHUGEPAGE);
    return p;
}
#endif
#endif

const char *sf_platform(void) {
#ifdef __APPLE__
    return "darwin-arm64";
#elif defined(__aarch64__)
    return "linux-arm64";
#else
    return "linux-x64";
#endif
}

static int replaced(const char *entry, char **overrides) {
    size_t n = strcspn(entry, "=");
    if (entry[n] != '=')
        return 0;
    n++;
    if (!strncmp(entry, "STILLFAIL_ARCHIVE=", n) || !strncmp(entry, "STILLFAIL_INSTALLER_HANDED=", n) ||
        !strncmp(entry, "STILLFAIL_RELEASE_BUILD=", n))
        return 1;
    for (size_t i = 0; overrides[i]; i++)
        if (!strncmp(entry, overrides[i], n))
            return 1;
    return 0;
}

// IPC installs already supply the complete environment. Only launcher-initiated
// installs need to overlay the verified plan on the service environment.
int sf_install_env(const char *script, const char *dir, char **overrides) {
    size_t n = 0, m = 0, k = 0;
    while (environ[n])
        n++;
    while (overrides[m])
        m++;
    char **env = calloc(n + m + 1, sizeof *env);
    if (!env)
        return -1;
    for (size_t i = 0; i < n; i++)
        if (!replaced(environ[i], overrides))
            env[k++] = environ[i];
    for (size_t i = 0; i < m; i++)
        env[k++] = overrides[i];
    pid_t pid = start_install(script, dir, env);
    free(env);
    return pid > 1 ? wait_for(pid, sf_uptime_ms() + 3000) : -1;
}
