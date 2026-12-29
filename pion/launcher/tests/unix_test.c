// Run only under scripts/test-unix.sh in a private PID namespace.
#include "../launcher/csrc/unix.c"
#include <assert.h>
static void capture_test(void) {
    char out[65538];
    char *ok[] = {"/bin/sh", "-c", "printf good; exec 1>&-; exit 0", NULL};
    assert(sf_capture(ok, 1000, 0, out, 65536) == 4 && !memcmp(out, "good", 4));
    char *bad[] = {"/bin/sh", "-c", "echo good; exit 1", NULL};
    assert(sf_capture(bad, 1000, 0, out, 65536) == -3);
    char *excess[] = {"/bin/sh", "-c", "printf 123456", NULL};
    assert(sf_capture(excess, 1000, 0, out, 5) == -3);
    char *hung[] = {"/bin/sh", "-c", "exec 1>&-; exec sleep 30", NULL};
    pending[0] = 1;
    assert(sf_capture(hung, 100, 0, out, 65536) == -1);
    pending[0] = 0;
    assert(sf_capture(hung, 100, 0, out, 65536) == -2);
    char *front[] = {"/bin/sh", "-c", "echo ready; exec cat >/dev/null", NULL};
    int id = sf_capture(front, 1000, 1, out, 65536);
    assert(id > 1 && !strcmp(out, "ready\n"));
    sf_end(id, sf_peer());
    assert(waitpid(id, NULL, WNOHANG) == -1 && errno == ECHILD);
}
static void front_args_test(void) {
    const char *path = "./front.sock";
    const char normal[] = "--builder\0mesh\0--socket\0./front.sock";
    const char reversed[] = "--socket\0./front.sock\0--builder\0mesh";
    const char extra[] = "an-older-front\0\0--builder\0mesh\0--extra\0x\0--socket\0./front.sock";
    const char missing[] = "--socket\0./front.sock";
    const char wrong[] = "--builder\0other\0mesh\0--socket\0./front.sock";
    const char duplicate[] = "--socket\0other\0--builder\0mesh\0--socket\0./front.sock";
    const char env[] = "sh\0-c\0script\0--builder\0mesh\0--socket\0./front.sock";
    assert(front_args_match(normal, sizeof normal, -1, path));
    assert(front_args_match(reversed, sizeof reversed, 4, path));
    assert(front_args_match(extra, sizeof extra, 8, path));
    assert(front_args_match(extra, sizeof extra, -1, path));
    assert(!front_args_match(missing, sizeof missing, -1, path));
    assert(!front_args_match(wrong, sizeof wrong, -1, path));
    assert(!front_args_match(normal, sizeof normal, -1, "./other.sock"));
    assert(!front_args_match(duplicate, sizeof duplicate, -1, path));
    assert(!front_args_match("--builder", sizeof "--builder", -1, path));
    assert(!front_args_match(normal, sizeof normal - 1, -1, path));
    assert(!front_args_match(normal, sizeof normal, 0, path));
    assert(!front_args_match(extra, sizeof extra, 7, path));
    assert(!front_args_match(env, sizeof env, 3, path));
    assert(front_args_match(env, sizeof env, 7, path));
}
static void files_test(void) {
    assert(symlink(".", "alias") == 0);
    const char alias[] = "--builder\0mesh\0--socket\0alias/front.sock";
    assert(front_args_match(alias, sizeof alias, 4, "./front.sock"));
    assert(same_socket("alias/front.sock", "./front.sock"));
    assert(!same_socket("alias/other.sock", "./front.sock"));
    assert(unlink("alias") == 0);
    int a = sf_lock("station.lock");
    assert(a > 2 && sf_lock("station.lock") == -2);
    assert(fcntl(a, F_GETFD) & FD_CLOEXEC);
    assert(sf_put("a", "foo", 3) == 0 && sf_put("a", "bar", 3) == 0);
    char buf[4] = {0};
    int in = open("a", O_RDONLY);
    assert(in >= 0 && read(in, buf, 3) == 3 && !strcmp(buf, "bar"));
    close(in);
    assert(sf_save("a", "b", "meta") == 0);
    struct stat st, copy;
    assert(!stat("a", &st) && !stat("b", &copy) && st.st_ino == copy.st_ino);
    assert(sf_stamp("a")[0] && sf_image("b")[0]);
    int fds[] = {a, sf_bind(0), sf_bind(0), open("b", O_RDONLY | O_CLOEXEC)};
    assert(sf_port(fds[1]) > 0 && sf_bind(sf_port(fds[1])) == -2);
    char *missing[] = {"/not/a/real/file", NULL};
    assert(sf_exec(missing, a, fds[1], fds[2], fds[3], -1) == -1);
    for (int i = 0; i < 4; i++) {
        assert(fds[i] > 2 && (fcntl(fds[i], F_GETFD) & FD_CLOEXEC));
        close(fds[i]);
    }
    sigset_t current;
    assert(sigprocmask(SIG_BLOCK, NULL, &current) == 0 && !sigismember(&current, SIGUSR2));
    unlink("station.lock");
    unlink("a");
    unlink("b");
}
static void full_socket_path_test(void) {
    struct sockaddr_un a = {.sun_family = AF_UNIX};
    char path[sizeof a.sun_path + 2];
    memset(path, 's', sizeof path);
    path[sizeof a.sun_path] = 0;
    memcpy(a.sun_path, path, sizeof a.sun_path);
    int server = socket(AF_UNIX, SOCK_STREAM, 0);
    assert(server >= 0 && !bind(server, (struct sockaddr *)&a, sizeof a));
    assert(!listen(server, 1));
    int client = sf_connect(path);
    assert(client >= 0);
    close(client);
    close(server);
    assert(!unlink(path));
    path[sizeof a.sun_path] = 's';
    path[sizeof a.sun_path + 1] = 0;
    assert(sf_connect(path) == -1 && sf_connect("") == -1);
}
static void socket_test(void) {
    int pair[2];
    char buf[10];
    assert(!socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    assert(sf_adopt(pair[0], 1) == 0);
    assert(sf_read(pair[0], buf, sizeof buf) == -1);
    assert(sf_send(pair[1], "data", 4) == 4);
    sf_watch(pair[0], 0);
    assert(!sf_poll(1000) && sf_read(pair[0], buf, sizeof buf) == 4 && !memcmp(buf, "data", 4));
    close(pair[1]);
    assert(sf_read(pair[0], buf, sizeof buf) == 0);
    close(pair[0]);
}
#include <sys/inotify.h>

static void install_env_test(void) {
    int fd = inotify_init1(IN_CLOEXEC);
    assert(fd >= 0 && inotify_add_watch(fd, ".", IN_MOVED_TO) >= 0);
    assert(!setenv("STILLFAIL_ARCHIVE", "old", 1));
    assert(!setenv("STILLFAIL_INSTALLER_HANDED", "1", 1));
    assert(!setenv("STILLFAIL_RELEASE_BUILD", "old", 1));
    assert(!setenv("STILLFAIL_CHANNEL", "beta", 1));
    assert(!setenv("EXPECTED_PATH", getenv("PATH"), 1));
    const char *script = "test \"$PATH\" = \"$EXPECTED_PATH\" && test \"$STILLFAIL_CHANNEL\" = stable && "
                         "test -z \"${STILLFAIL_ARCHIVE+x}${STILLFAIL_INSTALLER_HANDED+x}${STILLFAIL_RELEASE_BUILD+x}\" "
                         "&& echo installed\n";
    assert(!sf_put("install.sh", script, strlen(script)));
    char *overrides[] = {"STILLFAIL_CHANNEL=stable", NULL};
    assert(!sf_install_env("./install.sh", ".", overrides));
    struct pollfd p = {fd, POLLIN, 0};
    while (access("update.exit", F_OK)) {
        int n = poll(&p, 1, 3000);
        if (n < 0 && errno == EINTR)
            continue;
        char events[4096];
        assert(n == 1 && read(fd, events, sizeof events) > 0);
    }
    close(fd);
    char line[16];
    FILE *f = fopen("update.exit", "r");
    assert(f && fgets(line, sizeof line, f) && !strcmp(line, "0\n"));
    fclose(f);
    f = fopen("update.log", "r");
    assert(f && fgets(line, sizeof line, f) && !strcmp(line, "installed\n"));
    fclose(f);
    unlink("update.log");
    unlink("update.exit");
    unlink("install.sh");
}

#ifdef __linux__
static void oom_score_test(void) {
    int v = 999;
    assert(parse_oom_adj("200\n", &v) == 0 && v == 200);
    assert(parse_oom_adj(" 50 \r\n", &v) == 0 && v == 50);
    assert(parse_oom_adj("0", &v) == 0 && v == 0);
    assert(parse_oom_adj("-500\n", &v) == 0 && v == -500);
    assert(parse_oom_adj("1000", &v) == 0 && v == 1000);
    assert(parse_oom_adj("-1000", &v) == 0 && v == -1000);
    assert(parse_oom_adj("", &v) == -1);
    assert(parse_oom_adj("   \n", &v) == -1);
    assert(parse_oom_adj("+200", &v) == -1);
    assert(parse_oom_adj("-", &v) == -1);
    assert(parse_oom_adj("200x", &v) == -1);
    assert(parse_oom_adj("1001", &v) == -1);
    assert(parse_oom_adj("-1001", &v) == -1);
    assert(parse_oom_adj("1234567890123456", &v) == -1);

    int was = -999;
    assert(sf_lower_oom_score_at("./no-such-oom-file", &was) == -1);
    assert(sf_put("oom_bad", "garbage\n", 8) == 0);
    assert(sf_lower_oom_score_at("oom_bad", &was) == -1);
    assert(sf_put("oom_zero", "0\n", 2) == 0);
    assert(chmod("oom_zero", 0444) == 0);
    assert(sf_lower_oom_score_at("oom_zero", &was) == 0 && was == 0);
    assert(sf_put("oom_neg", "-500\n", 5) == 0);
    assert(chmod("oom_neg", 0444) == 0);
    assert(sf_lower_oom_score_at("oom_neg", &was) == -500 && was == -500);
    assert(sf_put("oom_pos", "200\n", 4) == 0);
    assert(sf_lower_oom_score_at("oom_pos", &was) == 0 && was == 200);
    char first = 0;
    int fd = open("oom_pos", O_RDONLY);
    assert(fd >= 0 && read(fd, &first, 1) == 1 && first == '0');
    close(fd);
    assert(sf_put("oom_fifty", "50\n", 3) == 0);
    assert(sf_lower_oom_score_at("oom_fifty", &was) == 0 && was == 50);
    fd = open("oom_fifty", O_RDONLY);
    assert(fd >= 0 && read(fd, &first, 1) == 1 && first == '0');
    close(fd);
    unlink("oom_bad");
    unlink("oom_zero");
    unlink("oom_neg");
    unlink("oom_pos");
    unlink("oom_fifty");

    int live = sf_lower_oom_score();
    assert(live <= 200);
}
#endif

static void stopped_snapshot_test(void) {
    assert(sf_stat_regular_file("stopped_missing")[0] == '\0');
    assert(sf_put("stopped_reg", "old", 3) == 0);
    struct timespec old_times[2] = {{1577836800, 0}, {1577836800, 0}};
    assert(utimensat(AT_FDCWD, "stopped_reg", old_times, AT_SYMLINK_NOFOLLOW) == 0);
    char snap[160];
    snprintf(snap, sizeof snap, "%s", sf_stat_regular_file("stopped_reg"));
    assert(snap[0] != '\0');
    assert(sf_remove_regular_file_if_snapshot("stopped_reg", "") == -1);
    assert(sf_remove_regular_file_if_snapshot("stopped_reg", "0:0:0:0:0:0") == -1);
    assert(access("stopped_reg", F_OK) == 0);

    // In-place truncate/rewrite changes mtime/ctime -> snapshot mismatch keeps file.
    int fd = open("stopped_reg", O_WRONLY | O_TRUNC);
    assert(fd >= 0 && write(fd, "new", 3) == 3 && close(fd) == 0);
    assert(sf_remove_regular_file_if_snapshot("stopped_reg", snap) == -1);
    assert(access("stopped_reg", F_OK) == 0);

    // Matching snapshot deletes the file once; repeat fails.
    snprintf(snap, sizeof snap, "%s", sf_stat_regular_file("stopped_reg"));
    assert(snap[0] != '\0');
    assert(sf_remove_regular_file_if_snapshot("stopped_reg", snap) == 0);
    assert(access("stopped_reg", F_OK) == -1 && errno == ENOENT);
    assert(sf_remove_regular_file_if_snapshot("stopped_reg", snap) == -1);

    // Symlink and directory return empty snapshot and are never removed.
    assert(sf_put("stopped_target", "keep", 4) == 0);
    assert(symlink("stopped_target", "stopped_link") == 0);
    assert(sf_stat_regular_file("stopped_link")[0] == '\0');
    assert(sf_remove_regular_file_if_snapshot("stopped_link", snap) == -1);
    struct stat st;
    assert(lstat("stopped_link", &st) == 0 && S_ISLNK(st.st_mode));
    assert(lstat("stopped_target", &st) == 0 && S_ISREG(st.st_mode));
    assert(mkdir("stopped_dir", 0700) == 0);
    assert(sf_stat_regular_file("stopped_dir")[0] == '\0');
    assert(sf_remove_regular_file_if_snapshot("stopped_dir", snap) == -1);
    assert(lstat("stopped_dir", &st) == 0 && S_ISDIR(st.st_mode));
    unlink("stopped_link");
    unlink("stopped_target");
    rmdir("stopped_dir");
}

int main(void) {
    assert(getppid() == 1 && getpid() > 1);
    assert(sf_init() == 0 && sf_adopt(1, 0) == -1);
    assert(sf_kill(-2, 0) == -1 && sf_kill(0, 1) == -1 && sf_kill(1, 1) == -1);
    front_args_test();
    files_test();
    stopped_snapshot_test();
    full_socket_path_test();
    socket_test();
    capture_test();
    install_env_test();
#ifdef __linux__
    oom_score_test();
#endif
    puts("unix launcher adapter ok");
}
