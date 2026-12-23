// Blocking copies in separate directions. The worker owns both endpoints until
// the reverse copy has joined. Linux builds this same core for loopback tests.
#include <stdint.h>
#include <stdlib.h>
#ifdef _WIN32
#include <mswsock.h>
#include <winsock2.h>
#define PROXY_CAPACITY (128 * 1024)
#include <windows.h>
typedef HANDLE Thread;
#define WORK DWORD WINAPI
#define DONE 0
#define SOCKET_CLOSE closesocket
#define FLAGS 0
static int interrupted(void) { return WSAGetLastError() == WSAEINTR; }
static Thread start(DWORD(WINAPI *entry)(void *), void *arg) { return CreateThread(NULL, 0, entry, arg, 0, NULL); }
static void join_worker(Thread t) {
    WaitForSingleObject(t, INFINITE);
    CloseHandle(t);
}
#else
#include <arpa/inet.h>
#include <errno.h>
#include <netinet/tcp.h>
#include <pthread.h>
#include <unistd.h>
typedef int SOCKET;
typedef pthread_t Thread;
#define WORK void *
#define DONE NULL
#define SOCKET_CLOSE close
#define SD_SEND SHUT_WR
#define SD_BOTH SHUT_RDWR
#define INVALID_SOCKET (-1)
#define FLAGS MSG_NOSIGNAL
static int interrupted(void) { return errno == EINTR; }
static Thread start(void *(*entry)(void *), void *arg) {
    pthread_t t;
    return pthread_create(&t, NULL, entry, arg) ? 0 : t;
}
static void join_worker(Thread t) { pthread_join(t, NULL); }
#endif

typedef struct {
    SOCKET client, node;
    int capacity;
} Stream;

static void pump(SOCKET src, SOCKET dst, int capacity) {
    char *buf = malloc(capacity);
    if (!buf)
        goto failed;
    for (;;) {
        int n = recv(src, buf, capacity, 0);
        if (!n)
            break;
        if (n < 0) {
            if (interrupted())
                continue;
            goto failed;
        }
        for (int off = 0; off < n;) {
            int sent = send(dst, buf + off, n - off, FLAGS);
            if (sent < 0 && interrupted())
                continue;
            if (sent <= 0)
                goto failed;
            off += sent;
        }
    }
    free(buf);
    shutdown(dst, SD_SEND);
    return;
failed:
    free(buf);
    shutdown(src, SD_BOTH);
    shutdown(dst, SD_BOTH);
}
static WORK downstream(void *arg) {
    Stream *s = arg;
    pump(s->node, s->client, s->capacity);
    return DONE;
}
static void forward_pair(SOCKET client, int port, int capacity) {
    struct sockaddr_in dest = {
        .sin_family = AF_INET, .sin_port = htons(port), .sin_addr = {.s_addr = htonl(INADDR_LOOPBACK)}};
    SOCKET node = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (node == INVALID_SOCKET)
        return;
    if (!connect(node, (void *)&dest, sizeof dest)) {
        int yes = 1;
        setsockopt(client, IPPROTO_TCP, TCP_NODELAY, (const char *)&yes, sizeof yes);
        setsockopt(node, IPPROTO_TCP, TCP_NODELAY, (const char *)&yes, sizeof yes);
        Stream stream = {client, node, capacity};
        Thread t = start(downstream, &stream);
        if (t) {
            pump(client, node, capacity);
            join_worker(t);
        }
    }
    SOCKET_CLOSE(node);
}

#ifdef _WIN32
typedef struct {
    SOCKET listener;
    SRWLOCK lock;
    CONDITION_VARIABLE changed;
    int port;
    LONG stopped, carrying;
    HANDLE accepting, idle, stop, accepted;
    LPFN_ACCEPTEX accept_client;
} Entrance;
static Entrance entrances[2];
typedef struct {
    Entrance *owner;
    SOCKET client;
} Call;
static void release_call(Call *call) {
    Entrance *e = call->owner;
    SOCKET_CLOSE(call->client);
    free(call);
    if (!InterlockedDecrement(&e->carrying))
        SetEvent(e->idle);
}
static WORK worker(void *arg) {
    Call *call = arg;
    Entrance *e = call->owner;
    ULONGLONG end = GetTickCount64() + 60000;
    AcquireSRWLockExclusive(&e->lock);
    while (!e->port && !e->stopped) {
        ULONGLONG now = GetTickCount64();
        if (now >= end || !SleepConditionVariableSRW(&e->changed, &e->lock, (DWORD)(end - now), 0))
            break;
    }
    int port = e->port;
    ReleaseSRWLockExclusive(&e->lock);
    if (port)
        forward_pair(call->client, port, PROXY_CAPACITY);
    release_call(call);
    return DONE;
}
// A duplicated listener can already be serving in the successor. Cancel
// only our outstanding accept and reap it before releasing its storage.
static SOCKET next_client(Entrance *e) {
    SOCKET client =
        WSASocketW(AF_INET, SOCK_STREAM, IPPROTO_TCP, NULL, 0, WSA_FLAG_OVERLAPPED | WSA_FLAG_NO_HANDLE_INHERIT);
    if (client == INVALID_SOCKET)
        return INVALID_SOCKET;
    enum { ADDR_LEN = sizeof(struct sockaddr_in) + 16 };
    char addresses[2 * ADDR_LEN];
    DWORD n = 0, flags = 0;
    OVERLAPPED ov = {0};
    ov.hEvent = e->accepted;
    ResetEvent(ov.hEvent);
    if (!e->accept_client(e->listener, client, addresses, 0, ADDR_LEN, ADDR_LEN, &n, &ov)) {
        if (WSAGetLastError() != WSA_IO_PENDING)
            goto failed;
        HANDLE events[] = {ov.hEvent, e->stop};
        if (WaitForMultipleObjects(2, events, FALSE, INFINITE) != WAIT_OBJECT_0)
            CancelIoEx((HANDLE)e->listener, &ov);
        if (!WSAGetOverlappedResult(e->listener, &ov, &n, TRUE, &flags))
            goto failed;
    }
    if (!setsockopt(client, SOL_SOCKET, SO_UPDATE_ACCEPT_CONTEXT, (char *)&e->listener, sizeof e->listener))
        return client;
failed:
    closesocket(client);
    return INVALID_SOCKET;
}
static WORK accept_loop(void *arg) {
    Entrance *e = arg;
    while (!InterlockedCompareExchange(&e->stopped, 0, 0)) {
        SOCKET client = next_client(e);
        if (client == INVALID_SOCKET) {
            if (WaitForSingleObject(e->stop, 10) == WAIT_OBJECT_0)
                break;
            continue;
        }
        Call *call = malloc(sizeof *call);
        if (!call) {
            closesocket(client);
            continue;
        }
        *call = (Call){e, client};
        InterlockedIncrement(&e->carrying);
        Thread t = start(worker, call);
        if (t)
            CloseHandle(t);
        else
            release_call(call);
    }
    return DONE;
}
int sf_open_proxy(int id, SOCKET listener) {
    Entrance *e = &entrances[id];
    e->listener = listener;
    e->idle = CreateEventW(NULL, FALSE, FALSE, NULL);
    e->stop = CreateEventW(NULL, TRUE, FALSE, NULL);
    e->accepted = CreateEventW(NULL, TRUE, FALSE, NULL);
    GUID guid = WSAID_ACCEPTEX;
    DWORD n = 0;
    if (!e->idle || !e->stop || !e->accepted ||
        WSAIoctl(listener, SIO_GET_EXTENSION_FUNCTION_POINTER, &guid, sizeof guid, &e->accept_client,
                 sizeof e->accept_client, &n, NULL, NULL))
        return -1;
    e->accepting = start(accept_loop, e);
    return e->accepting ? 0 : -1;
}
void sf_route(int id, int port) {
    Entrance *e = &entrances[id];
    AcquireSRWLockExclusive(&e->lock);
    e->port = port;
    WakeAllConditionVariable(&e->changed);
    ReleaseSRWLockExclusive(&e->lock);
}
void sf_stop_proxy(void) {
    for (int i = 0; i < 2; i++) {
        Entrance *e = &entrances[i];
        if (!e->accepting)
            continue;
        AcquireSRWLockExclusive(&e->lock);
        InterlockedExchange(&e->stopped, 1);
        WakeAllConditionVariable(&e->changed);
        ReleaseSRWLockExclusive(&e->lock);
        SetEvent(e->stop);
        join_worker(e->accepting);
        closesocket(e->listener);
        CloseHandle(e->stop);
        CloseHandle(e->accepted);
        e->accepting = NULL;
    }
}
void sf_linger(void) {
    ULONGLONG end = GetTickCount64() + 600000;
    for (int i = 0; i < 2; i++) {
        Entrance *e = &entrances[i];
        while (InterlockedCompareExchange(&e->carrying, 0, 0)) {
            ULONGLONG t = GetTickCount64();
            if (t >= end || WaitForSingleObject(e->idle, (DWORD)(end - t)) != WAIT_OBJECT_0)
                return;
        }
    }
}
#endif
