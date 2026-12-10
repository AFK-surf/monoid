// What the Linux desktop media lane was doing when `scripts/with-timeout.sh` cut it (TERM, KILL 5 s on): output only,
// nothing it waits for changes. A thread samples this process's descendants once a second (with-timeout.sh sends the
// TERM to them before this process, so they are gone or dying by the time it arrives here) and, on TERM, writes to
// stderr the step under way, the last sample and one taken then (each process's pid, state, wchan, command and where
// its stdin, stdout and stderr go, with the tail of a regular file's; what this process has not read yet of their
// pipes), with this process's threads, then dies of TERM.
#if defined(__linux__)
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define LDM_SNAP 24576

static int ldm_pipe[2] = {-1, -1};
static pthread_t ldm_thread;
static int ldm_on = 0;
static pthread_mutex_t ldm_lock = PTHREAD_MUTEX_INITIALIZER;
static char ldm_step_name[128] = "(none)";
static long long ldm_step_at = 0;
static char ldm_last[LDM_SNAP];
static long long ldm_last_at = 0;
static char ldm_now[LDM_SNAP];
static struct sigaction ldm_old_term;

static long long ldm_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000LL + ts.tv_nsec / 1000000;
}

static void ldm_on_term(int sig) {
    (void)sig;
    int e = errno;
    char b = 'T';
    if (write(ldm_pipe[1], &b, 1) < 0) {}
    errno = e;
}

typedef struct { char *buf; size_t len; } LdmOut;

static void ldm_put(LdmOut *o, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
static void ldm_put(LdmOut *o, const char *fmt, ...) {
    if (o->len + 1 >= LDM_SNAP) return;
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(o->buf + o->len, LDM_SNAP - o->len, fmt, ap);
    va_end(ap);
    if (n > 0) o->len = o->len + (size_t)n < LDM_SNAP - 1 ? o->len + (size_t)n : LDM_SNAP - 1;
}

// A small /proc file's text, its NULs and newlines made spaces.
static void ldm_read_small(const char *path, char *out, size_t cap) {
    out[0] = '\0';
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return;
    ssize_t n = read(fd, out, cap - 1);
    close(fd);
    if (n <= 0) return;
    out[n] = '\0';
    for (ssize_t i = 0; i < n; i++) if (out[i] == '\0' || out[i] == '\n') out[i] = ' ';
    while (n > 0 && out[n - 1] == ' ') out[--n] = '\0';
}

static void ldm_fd(LdmOut *o, int pid, int fd) {
    char path[64], link[256], self2[256];
    snprintf(path, sizeof path, "/proc/%d/fd/%d", pid, fd);
    ssize_t n = readlink(path, link, sizeof link - 1);
    if (n < 0) { ldm_put(o, " fd%d=?", fd); return; }
    link[n] = '\0';
    ssize_t m = readlink("/proc/self/fd/2", self2, sizeof self2 - 1);
    if (m >= 0) self2[m] = '\0';
    if (fd > 0 && m >= 0 && strcmp(link, self2) == 0) { ldm_put(o, " fd%d=(this log)", fd); return; }
    ldm_put(o, " fd%d=%s", fd, link);
    struct stat st;
    if (fd == 0 || stat(path, &st) != 0 || !S_ISREG(st.st_mode)) return;
    int f = open(path, O_RDONLY | O_CLOEXEC);
    if (f < 0) return;
    char tail[513];
    off_t from = st.st_size > 512 ? st.st_size - 512 : 0;
    ssize_t t = pread(f, tail, 512, from);
    close(f);
    if (t <= 0) return;
    tail[t] = '\0';
    for (ssize_t i = 0; i < t; i++) if (tail[i] == '\0') tail[i] = ' ';
    ldm_put(o, "\n      fd%d tail: %s", fd, tail);
}

static void ldm_proc(LdmOut *o, int pid, int depth) {
    char path[64], stat_txt[512], cmd[256], wchan[64];
    snprintf(path, sizeof path, "/proc/%d/stat", pid);
    ldm_read_small(path, stat_txt, sizeof stat_txt);
    char state = '?';
    int ppid = 0;
    const char *rp = strrchr(stat_txt, ')');
    if (rp != NULL) sscanf(rp + 1, " %c %d", &state, &ppid);
    snprintf(path, sizeof path, "/proc/%d/cmdline", pid);
    ldm_read_small(path, cmd, sizeof cmd);
    snprintf(path, sizeof path, "/proc/%d/wchan", pid);
    ldm_read_small(path, wchan, sizeof wchan);
    ldm_put(o, "    %*spid %d ppid %d %s state %c wchan %s: %s\n     ", depth * 2, "", pid, ppid,
        kill(pid, 0) == 0 ? "alive" : "gone", state, wchan[0] ? wchan : "-", cmd[0] ? cmd : "(no command)");
    for (int fd = 0; fd <= 2; fd++) ldm_fd(o, pid, fd);
    ldm_put(o, "\n");
    if (depth > 6) return;
    snprintf(path, sizeof path, "/proc/%d/task", pid);
    DIR *d = opendir(path);
    if (d == NULL) return;
    struct dirent *e;
    while ((e = readdir(d)) != NULL) {
        if (e->d_name[0] == '.') continue;
        char kids[512], kpath[96];
        snprintf(kpath, sizeof kpath, "/proc/%d/task/%s/children", pid, e->d_name);
        ldm_read_small(kpath, kids, sizeof kids);
        char *save = NULL;
        for (char *k = strtok_r(kids, " ", &save); k != NULL; k = strtok_r(NULL, " ", &save)) ldm_proc(o, atoi(k), depth + 1);
    }
    closedir(d);
}

// This process's descendants, then its own threads' states.
static void ldm_snapshot(char *buf) {
    LdmOut o = {buf, 0};
    buf[0] = '\0';
    int self = getpid();
    char path[64];
    snprintf(path, sizeof path, "/proc/%d/task", self);
    DIR *d = opendir(path);
    if (d == NULL) { ldm_put(&o, "    (no /proc)\n"); return; }
    struct dirent *e;
    int any = 0;
    while ((e = readdir(d)) != NULL) {
        if (e->d_name[0] == '.') continue;
        char kids[512], kpath[96];
        snprintf(kpath, sizeof kpath, "/proc/%d/task/%s/children", self, e->d_name);
        ldm_read_small(kpath, kids, sizeof kids);
        char *save = NULL;
        for (char *k = strtok_r(kids, " ", &save); k != NULL; k = strtok_r(NULL, " ", &save)) { ldm_proc(&o, atoi(k), 0); any = 1; }
    }
    if (!any) ldm_put(&o, "    no child processes\n");
    rewinddir(d);
    ldm_put(&o, "    threads of this process:");
    while ((e = readdir(d)) != NULL) {
        if (e->d_name[0] == '.') continue;
        char tpath[96], comm[64], tstat[512], wchan[64];
        snprintf(tpath, sizeof tpath, "/proc/%d/task/%s/comm", self, e->d_name);
        ldm_read_small(tpath, comm, sizeof comm);
        snprintf(tpath, sizeof tpath, "/proc/%d/task/%s/stat", self, e->d_name);
        ldm_read_small(tpath, tstat, sizeof tstat);
        snprintf(tpath, sizeof tpath, "/proc/%d/task/%s/wchan", self, e->d_name);
        ldm_read_small(tpath, wchan, sizeof wchan);
        char state = '?';
        const char *rp = strrchr(tstat, ')');
        if (rp != NULL) sscanf(rp + 1, " %c", &state);
        ldm_put(&o, " %s(%s %c %s)", e->d_name, comm, state, wchan[0] ? wchan : "-");
    }
    ldm_put(&o, "\n");
    closedir(d);
}

static void ldm_say(const char *s) {
    size_t n = strlen(s);
    while (n > 0) {
        ssize_t k = write(2, s, n);
        if (k < 0 && errno == EINTR) continue;
        if (k <= 0) return;
        s += k;
        n -= (size_t)k;
    }
}

// At the TERM (the lane is over: taking it from the station changes nothing more), what this process has not read yet
// of the pipes the last sample's children write their stdout and stderr to, from this process's read ends of them.
static void ldm_unread(const char *sample) {
    DIR *d = opendir("/proc/self/fd");
    if (d == NULL) return;
    struct dirent *e;
    while ((e = readdir(d)) != NULL) {
        if (e->d_name[0] == '.') continue;
        char path[96], link[64], info[96], txt[512];
        snprintf(path, sizeof path, "/proc/self/fd/%s", e->d_name);
        ssize_t n = readlink(path, link, sizeof link - 1);
        if (n <= 0) continue;
        link[n] = '\0';
        if (strncmp(link, "pipe:", 5) != 0) continue;
        char want1[80], want2[80];
        snprintf(want1, sizeof want1, "fd1=%s", link);
        snprintf(want2, sizeof want2, "fd2=%s", link);
        const char *which = strstr(sample, want1) ? "stdout" : strstr(sample, want2) ? "stderr" : NULL;
        if (which == NULL) continue;
        snprintf(info, sizeof info, "/proc/self/fdinfo/%s", e->d_name);
        ldm_read_small(info, txt, sizeof txt);
        const char *fl = strstr(txt, "flags:");
        if (fl == NULL || (strtol(fl + 6, NULL, 8) & O_ACCMODE) != O_RDONLY) continue;
        int f = open(path, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
        if (f < 0) continue;
        unsigned char buf[4096];
        ssize_t got = read(f, buf, sizeof buf);
        close(f);
        char out[1400];
        size_t k = 0;
        k += (size_t)snprintf(out, sizeof out, "    unread %s of %s: %zd bytes%s", which, link, got > 0 ? got : 0, got > 0 ? ", last: " : "\n");
        if (got > 0) {
            ssize_t from = got > 256 ? got - 256 : 0;
            for (ssize_t i = from; i < got && k + 6 < sizeof out; i++) {
                unsigned char c = buf[i];
                if (c >= 32 && c < 127 && c != '\\') out[k++] = (char)c;
                else k += (size_t)snprintf(out + k, sizeof out - k, "\\x%02x", c);
            }
            out[k++] = '\n';
            out[k] = '\0';
        }
        ldm_say(out);
    }
    closedir(d);
}

static void *ldm_run(void *arg) {
    (void)arg;
    for (;;) {
        struct pollfd p = {ldm_pipe[0], POLLIN, 0};
        int r = poll(&p, 1, 1000);
        if (r < 0 && errno == EINTR) continue;
        if (r == 0) {
            ldm_snapshot(ldm_now);
            pthread_mutex_lock(&ldm_lock);
            memcpy(ldm_last, ldm_now, LDM_SNAP);
            ldm_last_at = ldm_ms();
            pthread_mutex_unlock(&ldm_lock);
            continue;
        }
        char b = 0;
        if (read(ldm_pipe[0], &b, 1) != 1 || b != 'T') return NULL;
        long long now = ldm_ms();
        char head[384];
        pthread_mutex_lock(&ldm_lock);
        snprintf(head, sizeof head, "[ldm] cut by TERM while in step \"%s\", %lld ms into it; children %lld ms before the TERM:\n",
            ldm_step_name, now - ldm_step_at, ldm_last_at ? now - ldm_last_at : -1LL);
        ldm_say(head);
        ldm_say(ldm_last_at ? ldm_last : "    (not sampled yet)\n");
        ldm_unread(ldm_last);
        pthread_mutex_unlock(&ldm_lock);
        ldm_say("[ldm] at the TERM:\n");
        ldm_snapshot(ldm_now);
        ldm_say(ldm_now);
        signal(SIGTERM, SIG_DFL);
        raise(SIGTERM);
        _exit(143);
    }
}

int hc_ldm_watch(int on) {
    if (on && !ldm_on) {
        if (pipe2(ldm_pipe, O_CLOEXEC) != 0) return -errno;
        struct sigaction sa;
        memset(&sa, 0, sizeof sa);
        sa.sa_handler = ldm_on_term;
        sa.sa_flags = SA_RESTART;
        sigemptyset(&sa.sa_mask);
        if (sigaction(SIGTERM, &sa, &ldm_old_term) != 0) return -errno;
        if (pthread_create(&ldm_thread, NULL, ldm_run, NULL) != 0) { sigaction(SIGTERM, &ldm_old_term, NULL); return -1; }
        ldm_on = 1;
    } else if (!on && ldm_on) {
        sigaction(SIGTERM, &ldm_old_term, NULL);
        char b = 'S';
        if (write(ldm_pipe[1], &b, 1) < 0) {}
        pthread_join(ldm_thread, NULL);
        close(ldm_pipe[0]);
        close(ldm_pipe[1]);
        ldm_on = 0;
    }
    return 0;
}

void hc_ldm_step(const char *name) {
    pthread_mutex_lock(&ldm_lock);
    snprintf(ldm_step_name, sizeof ldm_step_name, "%s", name);
    ldm_step_at = ldm_ms();
    pthread_mutex_unlock(&ldm_lock);
}
#else
int hc_ldm_watch(int on) { (void)on; return 0; }
void hc_ldm_step(const char *name) { (void)name; }
#endif
