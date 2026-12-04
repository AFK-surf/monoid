// Sessions owns the asynchronous event queue. Search uses only synchronous
// builder calls and captures its two index notices on the calling thread.
#define sth_write_stdout host_reader_stdout
#include "../../../station/packages/host_shim/native/station_host.c"
#undef sth_write_stdout

static pthread_mutex_t owners_lock = PTHREAD_MUTEX_INITIALIZER;
static unsigned owners;
static char *shell_directory;
static _Thread_local int notices = -1;

int host_acquire_shell(const char *dir) {
    pthread_mutex_lock(&owners_lock);
    int ok = 0;
    if (!owners) {
        shell_directory = strdup(dir);
        if (shell_directory && sth_start(dir, 0)) ok = 1;
        else { free(shell_directory); shell_directory = NULL; }
    } else {
        ok = strcmp(dir, shell_directory) == 0;
    }
    if (ok) ++owners;
    pthread_mutex_unlock(&owners_lock);
    return ok;
}

void host_release_shell(void) {
    pthread_mutex_lock(&owners_lock);
    if (--owners == 0) {
        sth_stop();
        free(shell_directory);
        shell_directory = NULL;
    }
    pthread_mutex_unlock(&owners_lock);
}

int32_t sth_write_stdout(const uint8_t *data, int64_t len) {
    if (notices < 0) return host_reader_stdout(data, len);
    const char scope[] = "{\"scopePending\":true}\n";
    const char sessions[] = "{\"sessionListPending\":true}\n";
    if (len == sizeof(scope)-1 && !memcmp(data, scope, len)) notices |= 1;
    else if (len == sizeof(sessions)-1 && !memcmp(data, sessions, len)) notices |= 2;
    else return 0;
    return 1;
}

int upkeep_search_open(const char *dir) {
    if (notices >= 0 || !host_acquire_shell(dir)) return 0;
    notices = 0;
    return 1;
}

int upkeep_search_signals(void) {
    int flags = notices;
    notices = 0;
    return flags;
}

void upkeep_search_close(void) {
    notices = -1;
    host_release_shell();
}

// station_cloud's files are read and removed strictly: only a file that is not there is none. Any other failure (no
// permission, a directory, a path through a file, I/O) is told, never taken for a file that is absent.

// The longest a Pion String (an Int) can hold: leave room for NUL / allocator alignment so whatever
// write_private_text wrote reads back whole without overflowing 32-bit length arithmetic.
#define HOST_READ_MOST ((size_t)INT32_MAX - 16)

// The whole of a regular file of at most HOST_READ_MOST bytes (malloc'd, its size in *len), or NULL with *len 0 when
// it is not there and -1 else. O_NONBLOCK keeps a FIFO from holding the open; fstat then refuses it.
char *host_read_regular(const char *path, int64_t *len) {
    *len = -1;
    int fd;
    do fd = open(path, O_RDONLY | O_CLOEXEC | O_NONBLOCK); while (fd < 0 && errno == EINTR);
    if (fd < 0) {
        if (errno == ENOENT) *len = 0;
        return NULL;
    }
    struct stat st;
    size_t cap = 0, n = 0;
    char *buf = NULL;
    if (fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_size >= 0 && (uint64_t)st.st_size <= HOST_READ_MOST) {
        cap = (size_t)st.st_size + 1;
        buf = malloc(cap);
        while (buf) {
            if (n == cap) {
                if (cap > HOST_READ_MOST) { free(buf); buf = NULL; break; }
                size_t grown = cap > (HOST_READ_MOST + 1) / 2 ? HOST_READ_MOST + 1 : cap * 2;
                char *more = realloc(buf, grown);
                if (!more) { free(buf); buf = NULL; break; }
                buf = more;
                cap = grown;
            }
            ssize_t got = read(fd, buf + n, cap - n);
            if (got < 0 && errno == EINTR) continue;
            if (got < 0) { free(buf); buf = NULL; break; }
            if (got == 0 && n > HOST_READ_MOST) { free(buf); buf = NULL; break; }
            if (got == 0) { *len = (int64_t)n; break; }
            n += (size_t)got;
        }
    }
    close(fd);
    return buf;
}

// 1 when `path` is gone (removed now or not there), 0 when it could not be removed.
int host_remove_file(const char *path) {
    return unlink(path) == 0 || errno == ENOENT;
}
