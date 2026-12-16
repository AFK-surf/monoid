#include "../launcher/csrc/win_proxy.c"
#include <assert.h>
#include <string.h>
#include <sys/socket.h>

struct trial {
    int fd, port, size;
};
static WORK carry_trial(void *arg) {
    struct trial *t = arg;
    forward_pair(t->fd, t->port, t->size);
    return DONE;
}
static WORK serve_one(void *arg) {
    struct trial *trial = arg;
    int client = accept(trial->fd, NULL, NULL);
    assert(client >= 0);
    struct trial call = {client, trial->port, trial->size};
    Thread worker = start(carry_trial, &call);
    assert(worker);
    join_worker(worker);
    close(client);
    return DONE;
}
// Start before the timer. Include the backend connection and both copy workers.
static struct trial trial;
static Thread task;
void start_trial(int fd, int port, int size) {
    trial = (struct trial){fd, port, size};
    task = start(serve_one, &trial);
    assert(task);
}
void finish_trial(void) { join_worker(task); }
#ifndef PROXY_BENCH
static WORK test_pump(void *arg) {
    Stream *s = arg;
    pump(s->client, s->node, s->capacity);
    return DONE;
}
int main(void) {
    int a[2], b[2];
    assert(!socketpair(AF_UNIX, SOCK_STREAM, 0, a) && !socketpair(AF_UNIX, SOCK_STREAM, 0, b));
    Stream s = {a[0], b[0], 3};
    Thread up = start(test_pump, &s), down = start(downstream, &s);
    assert(up && down);
    char buf[10];
    assert(write(a[1], "abcdef", 6) == 6 && !shutdown(a[1], SHUT_WR));
    assert(recv(b[1], buf, 10, MSG_WAITALL) == 6 && !memcmp(buf, "abcdef", 6));
    assert(write(b[1], "ok", 2) == 2 && !shutdown(b[1], SHUT_WR));
    assert(recv(a[1], buf, 10, MSG_WAITALL) == 2 && !memcmp(buf, "ok", 2));
    join_worker(up);
    join_worker(down);
    for (int i = 0; i < 2; i++) {
        close(a[i]);
        close(b[i]);
    }
    return 0;
}
#endif
