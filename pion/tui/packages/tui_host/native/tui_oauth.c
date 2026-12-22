#define _POSIX_C_SOURCE 200809L
#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#endif
#include "tui_oauth.h"
#include "tui_core_host.h"

#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

static int listener = -1;
static int peer = -1;
static int port;
static int64_t deadline;
static bool ready;
static char request[8193];
static size_t used;

static int64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void close_peer(void) {
    if (peer >= 0) close(peer);
    peer = -1;
    deadline = 0;
    ready = false;
    memset(request, 0, used);
    used = 0;
}

void tui_oauth_close(void) {
    close_peer();
    if (listener >= 0) close(listener);
    listener = -1;
    port = 0;
}

int64_t tui_oauth_listen(void) {
    if (listener >= 0) return 0;
    listener = socket(AF_INET, SOCK_STREAM, 0);
    if (listener < 0) return 0;

    struct sockaddr_in addr = {0};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    socklen_t len = sizeof(addr);
    if (tui_fd_prepare(listener) < 0 ||
        bind(listener, (struct sockaddr *)&addr, len) < 0 ||
        listen(listener, 4) < 0 ||
        getsockname(listener, (struct sockaddr *)&addr, &len) < 0) {
        tui_oauth_close();
        return 0;
    }
    port = ntohs(addr.sin_port);
    return port;
}

int64_t tui_oauth_fd(void) {
    if (ready) return -1;
    return peer >= 0 ? peer : listener;
}

int64_t tui_oauth_timeout_ms(void) {
    if (peer < 0 || ready) return -1;
    int64_t left = deadline - now_ms();
    return left > 0 ? left : 0;
}

// The page's words come from the host (tui_oauth_set_words), copied here, said in the TUI's language. Until it
// says, and for any it cannot fit, these English ones: this file holds no other words.
#define WORDS_MAX 384
#define ESCAPED_MAX (WORDS_MAX * 6)
#define BODY_MAX (ESCAPED_MAX + 256)
#define RESPONSE_MAX (BODY_MAX + 512)

enum { DONE, FAILED, INVALID, KINDS };

static const char *const fallback[KINDS] = {
    "Sign-in complete. Return to the terminal.",
    "Sign-in did not finish. Return to the terminal to retry.",
    "Invalid sign-in callback. Return to the terminal.",
};
static char said[KINDS][WORDS_MAX] = {
    "Sign-in complete. Return to the terminal.",
    "Sign-in did not finish. Return to the terminal to retry.",
    "Invalid sign-in callback. Return to the terminal.",
};
static char page_lang[8] = "en";

static const char *const languages[] = {"zh", "zh-TW", "en", "ja", "ko"};

static void copy_words(char *dst, const char *src, int64_t len, const char *otherwise) {
    size_t n = 0;
    if (src && len > 0) {
        const void *nul = memchr(src, 0, len < WORDS_MAX ? (size_t)len : WORDS_MAX);
        n = nul ? (size_t)((const char *)nul - src) : (len < WORDS_MAX ? (size_t)len : WORDS_MAX);
    }
    if (n >= WORDS_MAX) {
        n = WORDS_MAX - 1;
        // cut before a UTF-8 character, not through one
        while (n > 0 && ((unsigned char)src[n] & 0xC0) == 0x80) n--;
    }
    if (n == 0) {
        snprintf(dst, WORDS_MAX, "%s", otherwise);
        return;
    }
    memcpy(dst, src, n);
    dst[n] = '\0';
}

void tui_oauth_set_words(const char *lang, int64_t lang_len,
                         const char *done, int64_t done_len,
                         const char *failed, int64_t failed_len,
                         const char *invalid, int64_t invalid_len) {
    snprintf(page_lang, sizeof(page_lang), "en");
    if (lang && lang_len > 0 && lang_len < (int64_t)sizeof(page_lang)) {
        for (size_t i = 0; i < sizeof(languages) / sizeof(languages[0]); i++) {
            if (strlen(languages[i]) == (size_t)lang_len && memcmp(languages[i], lang, (size_t)lang_len) == 0) {
                snprintf(page_lang, sizeof(page_lang), "%s", languages[i]);
            }
        }
    }
    copy_words(said[DONE], done, done_len, fallback[DONE]);
    copy_words(said[FAILED], failed, failed_len, fallback[FAILED]);
    copy_words(said[INVALID], invalid, invalid_len, fallback[INVALID]);
}

// Text for an HTML element's content: false when it does not fit.
static bool escape_html(char *out, size_t cap, const char *text) {
    size_t used = 0;
    for (; *text; text++) {
        const char *piece;
        char one[2] = {*text, '\0'};
        switch (*text) {
        case '&': piece = "&amp;"; break;
        case '<': piece = "&lt;"; break;
        case '>': piece = "&gt;"; break;
        case '"': piece = "&quot;"; break;
        case '\'': piece = "&#39;"; break;
        default: piece = one;
        }
        size_t n = strlen(piece);
        if (used + n >= cap) return false;
        memcpy(out + used, piece, n);
        used += n;
    }
    out[used] = '\0';
    return true;
}

// The whole response, its length in bytes (snprintf says what it would write, which is no length until it is
// checked against the buffer), or -1 when it does not fit.
static int build_response(char *response, size_t cap, const char *status, const char *lang, const char *words) {
    char escaped[ESCAPED_MAX + 1];
    if (!escape_html(escaped, sizeof(escaped), words)) return -1;
    char body[BODY_MAX];
    int size = snprintf(body, sizeof(body),
        "<!doctype html><html lang=\"%s\"><meta charset=\"utf-8\">"
        "<meta name=\"viewport\" content=\"width=device-width\">"
        "<title>Monoid</title><p>%s</p></html>", lang, escaped);
    if (size < 0 || (size_t)size >= sizeof(body)) return -1;
    int n = snprintf(response, cap,
        "HTTP/1.1 %s\r\nContent-Type: text/html; charset=utf-8\r\n"
        "Content-Length: %d\r\nCache-Control: no-store\r\n"
        "Referrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'\r\n"
        "Connection: close\r\n\r\n%s", status, size, body);
    if (n < 0 || (size_t)n >= cap) return -1;
    return n;
}

static void respond(const char *status, int kind) {
    if (peer < 0) return;
    char response[RESPONSE_MAX];
    int n = build_response(response, sizeof(response), status, page_lang, said[kind]);
    if (n < 0) n = build_response(response, sizeof(response), status, "en", fallback[kind]);
    if (n < 0) {
        close_peer();
        return;
    }
#ifdef MSG_NOSIGNAL
    const int flags = MSG_NOSIGNAL;
#else
    const int flags = 0;
#endif
    size_t sent = 0;
    while (sent < (size_t)n) {
        ssize_t wrote = send(peer, response + sent, (size_t)n - sent, flags);
        if (wrote < 0 && errno == EINTR) continue;
        if (wrote <= 0) break;
        sent += (size_t)wrote;
    }
    close_peer();
}

void tui_oauth_reject(void) {
    respond("400 Bad Request", INVALID);
}

void tui_oauth_finish(int64_t ok) {
    if (ok) {
        respond("200 OK", DONE);
    } else {
        respond("400 Bad Request", FAILED);
    }
    tui_oauth_close();
}

static bool host_matches(const char *headers) {
    char wanted[48];
    snprintf(wanted, sizeof(wanted), "127.0.0.1:%d", port);
    bool found = false;
    while (headers[0] != '\r') {
        const char *end = strstr(headers, "\r\n");
        if (!end) return false;
        if ((size_t)(end - headers) >= 5 && strncasecmp(headers, "Host:", 5) == 0) {
            const char *value = headers + 5;
            while (value < end && (*value == ' ' || *value == '\t')) value++;
            if (found || (size_t)(end - value) != strlen(wanted) ||
                memcmp(value, wanted, (size_t)(end - value)) != 0) return false;
            found = true;
        }
        headers = end + 2;
    }
    return found;
}

static bool accept_peer(void) {
    peer = accept(listener, NULL, NULL);
    if (peer < 0) return false;
    if (tui_fd_prepare(peer) < 0) {
        close_peer();
        return false;
    }
#ifdef SO_NOSIGPIPE
    const int on = 1;
    if (setsockopt(peer, SOL_SOCKET, SO_NOSIGPIPE, &on, sizeof(on)) < 0) {
        close_peer();
        return false;
    }
#endif
    // Bound the time a local client can hold a partial request open.
    deadline = now_ms() + 3000;
    return true;
}

const char *tui_oauth_read(void) {
    if (ready || listener < 0) return NULL;
    if (peer < 0 && !accept_peer()) return NULL;
    if (tui_oauth_timeout_ms() == 0) {
        close_peer();
        return NULL;
    }
    while (used < sizeof(request) - 1) {
        ssize_t n = recv(peer, request + used, sizeof(request) - 1 - used, 0);
        if (n < 0 && errno == EINTR) continue;
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) return NULL;
        if (n <= 0) {
            close_peer();
            return NULL;
        }
        bool nul = memchr(request + used, 0, (size_t)n) != NULL;
        used += (size_t)n;
        request[used] = '\0';
        if (nul) break;
        if (!strstr(request, "\r\n\r\n")) continue;

        const char prefix[] = "GET /oauth/callback?";
        char *end = strstr(request, "\r\n");
        if (strncmp(request, prefix, sizeof(prefix) - 1) != 0 ||
            !host_matches(end + 2)) break;
        char *target = request + 4;
        char *space = strchr(target, ' ');
        if (!space || end - space != 9 ||
            (memcmp(space, " HTTP/1.1", 9) != 0 && memcmp(space, " HTTP/1.0", 9) != 0)) break;
        *space = '\0';
        ready = true;
        return target;
    }
    tui_oauth_reject();
    return NULL;
}
