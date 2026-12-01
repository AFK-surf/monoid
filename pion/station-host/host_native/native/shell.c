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
