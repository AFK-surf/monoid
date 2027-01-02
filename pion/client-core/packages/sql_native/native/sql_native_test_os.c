// Tests only (`[link.test.<os>]`): temporary test-directory cleanup and concurrent test-thread helpers (zero sqlite3 dependency).
#define _POSIX_C_SOURCE 200809L

#include "../../../../station/packages/sqlite_ffi/native/tmpdir_guard_test.c"
#include <errno.h>
#include <pthread.h>
#include <stdint.h>
#include <sys/wait.h>
#include <unistd.h>

extern void pion_enter_mt(void);
extern void pion_sqn_test_helper_entry(void);
extern void pion_sqn_test_crash_child(void);

static pthread_t g_sqn_test_helper_thread;
static int g_sqn_test_helper_live = 0;

static void *sqn_test_helper_trampoline(void *arg) {
    (void)arg;
    pion_sqn_test_helper_entry();
    return NULL;
}

int32_t sqn_test_helper_start(void) {
    pion_enter_mt();
    pthread_attr_t attr;
    if (pthread_attr_init(&attr) != 0) return -1;
    (void)pthread_attr_setstacksize(&attr, 8u * 1024u * 1024u);
    int rc = pthread_create(&g_sqn_test_helper_thread, &attr, sqn_test_helper_trampoline, NULL);
    (void)pthread_attr_destroy(&attr);
    if (rc != 0) return -1;
    g_sqn_test_helper_live = 1;
    return 0;
}

void sqn_test_helper_join(void) {
    if (g_sqn_test_helper_live) {
        g_sqn_test_helper_live = 0;
        (void)pthread_join(g_sqn_test_helper_thread, NULL);
    }
}

int32_t sqn_test_run_crash_child(void) {
    pid_t pid = fork();
    if (pid < 0) return -1;
    if (pid == 0) {
        pion_sqn_test_crash_child();
        _exit(0);
    }
    int status = 0;
    if (waitpid(pid, &status, 0) < 0) return -2;
    return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + (WIFSIGNALED(status) ? WTERMSIG(status) : 0);
}

// One test puts URI punctuation in a subdirectory. Remove the entire rig, including its parent.
void sql_native_test_rm_rf(const char *path) {
    const char *root = getenv("STILLFAIL_PION_TEST_TMP_GUARD");
    if (!root || !*root || !path || strstr(path, "..") || strncmp(path, root, strlen(root))) return;
    const char *suffix = path + strlen(root);
    if (strncmp(suffix, "/sql-native-test-", sizeof "/sql-native-test-" - 1)) return;
    char name[NAME_MAX + 1];
    size_t n = strcspn(suffix + 1, "/");
    if (n > NAME_MAX) return;
    memcpy(name, suffix + 1, n);
    name[n] = 0;
    int fd = open(root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return;
    remove_tree_at(fd, name, 0);
    close(fd);
}

int sql_native_test_gone(const char *path) {
    struct stat st;
    return lstat(path, &st) == -1 && errno == ENOENT;
}

// Two words a statement may give way to (`shell_native::set_waiting`, `with_waiting`), as the test says.
static int64_t g_test_waiting[2];
const int64_t *sql_native_test_waiting_word(int i) { return &g_test_waiting[i & 1]; }
void sql_native_test_set_waiting(int i, int64_t n) { __atomic_store_n(&g_test_waiting[i & 1], n, __ATOMIC_RELEASE); }
// (the shell itself, which these tests link none of, is told the word too)
void bsh_set_waiting(const int64_t *word) { (void)word; }
