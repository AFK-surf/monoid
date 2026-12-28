#define _POSIX_C_SOURCE 200809L
#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#endif
#include "../native/tui_core_host.h"
#include "../native/tui_oauth.h"
#include "core_api.h"

#include <arpa/inet.h>
#include <netinet/in.h>
#include <assert.h>
#include <poll.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

extern int64_t pion_mbc_start(const void *, int64_t, const void *, int64_t, int64_t);
static mb_core_message_fn publish;
static void *publish_ctx;
static bool attached;
static bool mt;
static int stops;

void pion_enter_mt(void) { mt = true; }
void mb_core_attach_pion_runtime(void) {
    assert(mt);
    attached = true;
}

void mb_core_start(const char *dir, const char *origin, int beta, mb_core_message_fn on_message, void *ctx) {
    assert(strcmp(dir, "/example/tui") == 0);
    assert(strcmp(origin, "https://example.com") == 0);
    assert(beta == 0);
#ifndef STILLFAIL_CORE_TS
    assert(attached && mt);
#else
    assert(!attached && !mt);
#endif
    publish = on_message;
    publish_ctx = ctx;
}

void mb_core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
    publish(json, len, bytes, blen, publish_ctx);
}

void mb_core_stop(void) { stops++; }
int mb_core_screen_ack(double call, double ts) { return call == ts; }
int mb_core_screen_ack_wait(double call, double ts, uint32_t wait_us) { (void)wait_us; return call == ts; }
int mb_core_screen_input(double call, const uint8_t *json, size_t len) { return call == (double)len && json != NULL; }

enum { PRODUCERS = 4, EACH = 8192 };

static void *produce(void *arg) {
    const int producer = *(int *)arg;
    for (int i = 0; i < EACH; i++) {
        int data[2] = {producer, i};
        uint8_t bytes[] = {0x00, (uint8_t)i, 0xFE};
        publish((const char *)data, sizeof(data), bytes, sizeof(bytes), publish_ctx);
        memset(data, 0xAB, sizeof(data));
        memset(bytes, 0xCD, sizeof(bytes));
    }
    return NULL;
}

static void queue_test(void) {
    assert(tui_core_host_init("/example/tui", 12));
    assert(!tui_core_host_init("/elsewhere", 10));
    const char origin[] = "https://example.com";
    assert(pion_mbc_start(NULL, 0, origin, sizeof(origin) - 1, 0));
    struct pollfd p = {.fd = (int)tui_core_host_wake_fd(), .events = POLLIN};
    assert(poll(&p, 1, 0) == 0);

    pthread_t threads[PRODUCERS];
    int ids[PRODUCERS];
    for (int i = 0; i < PRODUCERS; i++) {
        ids[i] = i;
        assert(pthread_create(&threads[i], NULL, produce, &ids[i]) == 0);
    }
    int seen[PRODUCERS] = {0};
    for (int i = 0; i < PRODUCERS * EACH; i++) {
        assert(poll(&p, 1, 2000) == 1 && (p.revents & POLLIN));
        TuiCoreMessage *msg = tui_core_host_drain();
        assert(msg && tui_core_message_json_len(msg) == (int64_t)sizeof(int[2]));
        int data[2];
        memcpy(data, tui_core_message_json(msg), sizeof(data));
        assert(data[0] >= 0 && data[0] < PRODUCERS);
        assert(data[1] == seen[data[0]]++);
        assert(tui_core_message_bytes_len(msg) == 3);
        const uint8_t *bytes = tui_core_message_bytes(msg);
        assert(bytes && bytes[0] == 0x00 && bytes[1] == (uint8_t)data[1] && bytes[2] == 0xFE);
        tui_core_message_free(msg);
    }
    for (int i = 0; i < PRODUCERS; i++) assert(pthread_join(threads[i], NULL) == 0);
    assert(tui_core_host_drain() == NULL && poll(&p, 1, 0) == 0);
    publish("{}", 2, NULL, 0, publish_ctx);
    publish("{}", 2, (const uint8_t *)"", 0, publish_ctx);
    TuiCoreMessage *msg = tui_core_host_drain();
    assert(msg && tui_core_message_bytes(msg) == NULL);
    tui_core_message_free(msg);
    msg = tui_core_host_drain();
    assert(msg && tui_core_message_bytes(msg) != NULL && tui_core_message_bytes_len(msg) == 0);
    tui_core_message_free(msg);
    publish("{}", 2, NULL, 0, publish_ctx);
    tui_core_host_shutdown();
    assert(stops == 1 && tui_core_host_drain() == NULL && tui_core_host_wake_fd() == -1);
    tui_core_host_shutdown();
    assert(stops == 1);
    printf("wake pipe retained FIFO and copied %d messages from %d workers\n", PRODUCERS * EACH, PRODUCERS);
}

static void directory_test(void) {
    assert(setenv("HOME", "/example/home", 1) == 0);
    assert(setenv("XDG_DATA_HOME", "/example/data/", 1) == 0);
    assert(setenv("MONOID_TUI_DATA", "/example/own", 1) == 0);
    assert(tui_core_host_init(NULL, 0));
    assert(strcmp(tui_core_host_data_dir(), "/example/own") == 0);
    tui_core_host_shutdown();
    assert(unsetenv("MONOID_TUI_DATA") == 0);
    assert(tui_core_host_init(NULL, 0));
    assert(strcmp(tui_core_host_data_dir(), "/example/data/fail.still.tui/core") == 0);
    tui_core_host_shutdown();
    assert(setenv("XDG_DATA_HOME", "relative", 1) == 0);
    assert(tui_core_host_init(NULL, 0));
    assert(strcmp(tui_core_host_data_dir(), "/example/home/.local/share/fail.still.tui/core") == 0);
    tui_core_host_shutdown();
    assert(unsetenv("HOME") == 0);
    assert(!tui_core_host_init(NULL, 0));
    assert(!tui_core_host_init("a\0b", 3));
    assert(tui_core_host_data_dir() == NULL);
    puts("data directory override, XDG and HOME precedence passed");
}

static int connect_loopback(int port) {
    const int fd = socket(AF_INET, SOCK_STREAM, 0);
    assert(fd >= 0);
    const struct sockaddr_in addr = {
        .sin_family = AF_INET, .sin_port = htons((uint16_t)port), .sin_addr.s_addr = htonl(INADDR_LOOPBACK),
    };
    assert(connect(fd, (const struct sockaddr *)&addr, sizeof(addr)) == 0);
    return fd;
}

static void http_words(int fd, const char *words) {
    size_t n = strlen(words);
    assert(send(fd, words, n, 0) == (ssize_t)n);
    struct pollfd p = {.fd = (int)tui_oauth_fd(), .events = POLLIN};
    assert(poll(&p, 1, 2000) == 1 && (p.revents & POLLIN));
}

// Reads until a request, or until the peer is gone (the fd is the listener's again): what a send put on the socket
// reaches the accepted one after the poll that said so, so a read that finds nothing waits for the peer's data.
static const char *read_request(int listener) {
    for (;;) {
        const char *request = tui_oauth_read();
        if (request) return request;
        struct pollfd p = {.fd = (int)tui_oauth_fd(), .events = POLLIN};
        if (p.fd == listener) return NULL;
        assert(poll(&p, 1, 2000) == 1 && (p.revents & POLLIN));
    }
}

static char page[8192];

// Reads the whole response into `page`, which the callback page keeps within its own buffers (about 4 KB).
static void read_http(int fd) {
    size_t len = 0;
    ssize_t got;
    while ((got = read(fd, page + len, sizeof(page) - len - 1)) > 0) len += (size_t)got;
    assert(got == 0 && len < sizeof(page) - 1);
    page[len] = '\0';
    close(fd);
}

static void check_http(int fd, const char *status, const char *body) {
    read_http(fd);
    assert(strstr(page, status) && strstr(page, body) && strstr(page, "Cache-Control: no-store"));
}

// The page body of the last response, and whether Content-Length says exactly its bytes.
static const char *page_body(void) {
    const char *body = strstr(page, "\r\n\r\n");
    assert(body);
    body += 4;
    const char *length = strstr(page, "Content-Length: ");
    assert(length && length < body);
    assert(strtoul(length + strlen("Content-Length: "), NULL, 10) == strlen(body));
    return body;
}

static bool is_ascii(const char *text) {
    for (; *text; text++) if ((unsigned char)*text >= 0x80) return false;
    return true;
}

// A sign-in callback from a browser, answered as finished (`ok`) or not: the page read back into `page`.
static void callback_page(int ok) {
    const int port = (int)tui_oauth_listen();
    assert(port > 0);
    const int listener = (int)tui_oauth_fd();
    const int fd = connect_loopback(port);
    char request[128];
    snprintf(request, sizeof(request), "GET /oauth/callback?code=a&state=s HTTP/1.1\r\nHost: 127.0.0.1:%d\r\n\r\n", port);
    http_words(fd, request);
    assert(read_request(listener) != NULL);
    tui_oauth_finish(ok);
    read_http(fd);
}

#define WORDS(s) (s), (int64_t)strlen(s)

static void words_test(void) {
    // (ja: the words reach the page, the page says its language, and Content-Length is the body's bytes)
    const char *done_ja = "サインインが完了しました。ターミナルに戻ってください。";
    tui_oauth_set_words(WORDS("ja"), WORDS(done_ja), WORDS("失敗"), WORDS("無効"));
    callback_page(1);
    assert(strstr(page, "200 OK") && strstr(page_body(), "<html lang=\"ja\">") && strstr(page_body(), done_ja));
    callback_page(0);
    assert(strstr(page, "400 Bad Request") && strstr(page_body(), "失敗"));
    assert(strstr(page_body(), "width=device-width") && strstr(page, "default-src 'none'"));

    // (a language outside the five is English, and the words are text, never markup)
    tui_oauth_set_words(WORDS("x<y"), WORDS("<b>&\"'"), WORDS("f"), WORDS("i"));
    callback_page(1);
    assert(strstr(page_body(), "<html lang=\"en\">"));
    assert(strstr(page_body(), "<p>&lt;b&gt;&amp;&quot;&#39;</p>") && !strstr(page_body(), "<b>"));
    tui_oauth_set_words(WORDS("zh-TW"), WORDS("好"), WORDS("f"), WORDS("i"));
    callback_page(1);
    assert(strstr(page_body(), "<html lang=\"zh-TW\">"));

    // (4 KB of 3-byte characters, and 4 KB of characters that escape to 6 bytes each: cut at a character, nothing past the buffers)
    char *wide = malloc(4201);
    char *marks = malloc(4097);
    assert(wide && marks);
    for (int i = 0; i < 1400; i++) memcpy(wide + 3 * i, "完", 3);
    wide[4200] = '\0';
    memset(marks, '<', 4096);
    marks[4096] = '\0';
    tui_oauth_set_words(WORDS("ko"), wide, 4200, marks, 4096, wide, 4200);
    callback_page(1);
    const char *start = strstr(page_body(), "<p>") + 3;
    const char *end = strstr(start, "</p>");
    assert(end && (end - start) % 3 == 0 && (end - start) == 127 * 3);
    callback_page(0);
    assert(strstr(page, "&lt;&lt;&lt;"));
    assert(strlen(page_body()) < 4096);
    free(wide);
    free(marks);

    // (words that are empty are English; NULL is the same)
    tui_oauth_set_words(NULL, 0, NULL, 0, "", 0, WORDS("ok"));
    callback_page(0);
    assert(strstr(page_body(), "Sign-in did not finish. Return to the terminal to retry."));
    assert(strstr(page_body(), "<html lang=\"en\">"));
    puts("callback page words: language, escaping, byte length and truncation passed");
}

static void oauth_test(void) {
    const int port = (int)tui_oauth_listen();
    const int listener = (int)tui_oauth_fd();
    assert(port > 0 && listener >= 0 && tui_oauth_timeout_ms() == -1);
    int fd = connect_loopback(port);
    http_words(fd, "GET /oauth/callback?code=a&state=s HTTP/1.1\r\nHost: example.com\r\n\r\n");
    assert(read_request(listener) == NULL && tui_oauth_fd() == listener);
    check_http(fd, "400 Bad Request", "Invalid sign-in callback");
    assert(strstr(page_body(), "<html lang=\"en\">") && is_ascii(page));

    fd = connect_loopback(port);
    http_words(fd, "GET /oauth/callback?code=a%2Bb&state=s HTTP/1.1\r\n");
    assert(tui_oauth_read() == NULL && tui_oauth_fd() != listener && tui_oauth_timeout_ms() > 0);
    char host[64];
    snprintf(host, sizeof(host), "Host: 127.0.0.1:%d\r\n\r\n", port);
    http_words(fd, host);
    const char *request = read_request(listener);
    assert(request && strcmp(request, "/oauth/callback?code=a%2Bb&state=s") == 0);
    assert(tui_oauth_fd() == -1);
    tui_oauth_finish(1);
    check_http(fd, "200 OK", "Sign-in complete. Return to the terminal.");
    assert(is_ascii(page) && strstr(page_body(), "<html lang=\"en\">"));
    assert(tui_oauth_fd() == -1 && tui_oauth_timeout_ms() == -1);
    puts("loopback HTTP rejected the wrong Host and completed the split request once");
}

int main(void) {
    queue_test();
    directory_test();
    oauth_test();
    words_test();
    return 0;
}
