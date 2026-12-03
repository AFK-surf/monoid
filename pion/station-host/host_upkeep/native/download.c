// Host adapter. Keep curl and the cancellation wake fd in one wait set
// so cancel also interrupts DNS/connect waits and intervals without body data.
#ifdef __APPLE__
#ifndef _DARWIN_C_SOURCE
#define _DARWIN_C_SOURCE
#endif
#elif !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif
#include <curl/curl.h>
#ifdef __APPLE__
#include <CommonCrypto/CommonDigest.h>
#else
#include <openssl/evp.h>
#endif
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

struct sink {
    FILE *out;
#ifdef __APPLE__
    CC_SHA256_CTX digest;
#else
    EVP_MD_CTX *digest;
#endif
    int64_t bytes, limit;
};

static size_t write_chunk(char *p, size_t size, size_t count, void *userdata) {
    struct sink *s = userdata;
    if (size && count > SIZE_MAX / size) return 0;
    size_t n = size * count;
    if (n > (uint64_t)(s->limit - s->bytes)) return 0;
#ifdef __APPLE__
    size_t off = 0;
    while (off < n) {
        size_t chunk = n - off;
        if (chunk > (size_t)UINT32_MAX) chunk = (size_t)UINT32_MAX;
        CC_SHA256_Update(&s->digest, p + off, (CC_LONG)chunk);
        off += chunk;
    }
    if (fwrite(p, 1, n, s->out) != n) return 0;
#else
    if (EVP_DigestUpdate(s->digest, p, n) != 1 || fwrite(p, 1, n, s->out) != n) return 0;
#endif
    s->bytes += n;
    return n;
}

// The CA a request trusts where the environment names one (SSL_CERT_FILE, else NODE_EXTRA_CA_CERTS), else curl's own.
void upkeep_curl_ca(CURL *c) {
    const char *ca = getenv("SSL_CERT_FILE");
    if (!ca || !*ca) ca = getenv("NODE_EXTRA_CA_CERTS");
    if (ca && *ca) curl_easy_setopt(c, CURLOPT_CAINFO, ca);
}

static int64_t now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (int64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

// The candidate whose connection (its TLS included) came up first sends the request; any other is dropped before a
// byte of it. A redirect the winner follows asks again, and is let through.
struct race { CURL *won; };
struct racer { struct race *race; CURL *self; };

static int prereq(void *p, char *primary_ip, char *local_ip, int primary_port, int local_port) {
    (void)primary_ip; (void)local_ip; (void)primary_port; (void)local_port;
    struct racer *r = p;
    if (!r->race->won) r->race->won = r->self;
    return r->race->won == r->self ? CURL_PREREQFUNC_OK : CURL_PREREQFUNC_ABORT;
}

// Runs `easy`, set up by its caller, to its end (cloud_entry.pion): where `connect_to` names a cloud entry
// (CURLOPT_CONNECT_TO), a twin of it dials the entry `hedge_ms` after it starts or as soon as it fails, both within
// `timeout_ms`, and the first connection up carries the request, once (station/src/cloud/transport.ts `dialCloud`).
// `wake` (-1: none) cancels it. The status is the carrier's; CURLE_OK only when one ended well.
int upkeep_cloud_perform(CURL *easy, const char *connect_to, int wake, long hedge_ms, long timeout_ms, long *status) {
    CURLM *multi = curl_multi_init();
    if (!multi) return CURLE_OUT_OF_MEMORY;
    struct race race = { NULL };
    struct racer direct = { &race, easy }, edge = { &race, NULL };
    struct curl_slist *to = NULL;
    CURL *twin = NULL;
    int result = CURLE_OPERATION_TIMEDOUT, twin_live = 0, easy_live = 1, twin_started = 0;
    CURL *carrier = NULL;
    if (connect_to && connect_to[0]) {
        to = curl_slist_append(NULL, connect_to);
        if (!to || curl_easy_setopt(easy, CURLOPT_PREREQFUNCTION, prereq) != CURLE_OK ||
            curl_easy_setopt(easy, CURLOPT_PREREQDATA, &direct) != CURLE_OK) { result = CURLE_FAILED_INIT; goto out; }
        twin = curl_easy_duphandle(easy);
        edge.self = twin;
        if (!twin || curl_easy_setopt(twin, CURLOPT_CONNECT_TO, to) != CURLE_OK ||
            curl_easy_setopt(twin, CURLOPT_PREREQDATA, &edge) != CURLE_OK) { result = CURLE_FAILED_INIT; goto out; }
    }
    if (curl_multi_add_handle(multi, easy) != CURLM_OK) { result = CURLE_FAILED_INIT; easy_live = 0; goto out; }
    int64_t start = now_ms(), deadline = start + timeout_ms, hedge_at = start + hedge_ms;
    struct curl_waitfd cancel = { .fd = wake, .events = CURL_WAIT_POLLIN };
    for (;;) {
        int running;
        if (curl_multi_perform(multi, &running) != CURLM_OK) { result = CURLE_FAILED_INIT; break; }
        CURLMsg *msg;
        int left;
        while ((msg = curl_multi_info_read(multi, &left))) {
            if (msg->msg != CURLMSG_DONE) continue;
            CURL *h = msg->easy_handle;
            // (the message is the multi's own until the handle is removed: its result read first)
            int done_rc = msg->data.result;
            curl_multi_remove_handle(multi, h);
            if (h == easy) easy_live = 0; else twin_live = 0;
            if (race.won == h || (race.won == NULL && !easy_live && !twin_live && (twin_started || !twin))) {
                result = done_rc;
                carrier = h;
            }
        }
        if (carrier) break;
        // (the direct route failed before the hedge: the entry at once)
        int start_twin = twin && !twin_started && !race.won && (!easy_live || now_ms() >= hedge_at);
        if (start_twin) {
            if (curl_multi_add_handle(multi, twin) != CURLM_OK) { result = CURLE_FAILED_INIT; break; }
            twin_started = twin_live = 1;
            continue;
        }
        // (a winner: the other dropped with its socket now)
        if (race.won && race.won == easy && twin_live) { curl_multi_remove_handle(multi, twin); twin_live = 0; }
        if (race.won && race.won == twin && easy_live) { curl_multi_remove_handle(multi, easy); easy_live = 0; }
        if (!easy_live && !twin_live) break;
        int64_t now = now_ms();
        if (now >= deadline) { result = CURLE_OPERATION_TIMEDOUT; break; }
        int64_t wait = deadline - now;
        if (twin && !twin_started && !race.won && hedge_at - now < wait) wait = hedge_at > now ? hedge_at - now : 0;
        if (curl_multi_poll(multi, wake >= 0 ? &cancel : NULL, wake >= 0 ? 1 : 0, (int)wait, NULL) != CURLM_OK) { result = CURLE_FAILED_INIT; break; }
        if (wake >= 0 && cancel.revents) { result = CURLE_ABORTED_BY_CALLBACK; break; }
    }
out:
    if (easy_live) curl_multi_remove_handle(multi, easy);
    if (twin_live) curl_multi_remove_handle(multi, twin);
    if (status) {
        *status = 0;
        if (carrier) curl_easy_getinfo(carrier, CURLINFO_RESPONSE_CODE, status);
    }
    if (twin) curl_easy_cleanup(twin);
    curl_slist_free_all(to);
    curl_multi_cleanup(multi);
    return result;
}

// dest must be a new file in the actor's private staging directory. `connect_to`: its cloud entry ("": none).
int upkeep_download(const char *url, const char *dest, int64_t limit,
                    const char *sha, const char *connect_to, int wake, int timeout_ms) {
    if (limit < 0 || wake < 0 || timeout_ms <= 0) return 0;
    int fd = open(dest, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600);
    if (fd < 0) return 0;
#ifdef __APPLE__
    struct sink s = { .out = fdopen(fd, "wb"), .limit = limit };
    CC_SHA256_Init(&s.digest);
#else
    struct sink s = { .out = fdopen(fd, "wb"), .digest = EVP_MD_CTX_new(), .limit = limit };
#endif
    CURL *easy = curl_easy_init();
    int ok = 0;
#ifdef __APPLE__
    if (!s.out || !easy) goto finish;
#else
    if (!s.out || !s.digest || !easy ||
        EVP_DigestInit_ex(s.digest, EVP_sha256(), NULL) != 1) goto finish;
#endif
#define OPT(k,v) if (curl_easy_setopt(easy,k,v) != CURLE_OK) goto finish
    OPT(CURLOPT_URL, url);
    OPT(CURLOPT_PROTOCOLS_STR, "https,http");
    OPT(CURLOPT_REDIR_PROTOCOLS_STR, "https,http");
    OPT(CURLOPT_FOLLOWLOCATION, 1L);
    OPT(CURLOPT_MAXREDIRS, 5L);
    OPT(CURLOPT_FAILONERROR, 1L);
    OPT(CURLOPT_NOSIGNAL, 1L);
    OPT(CURLOPT_TIMEOUT_MS, (long)timeout_ms);
    OPT(CURLOPT_USERAGENT, "stillfail-station");
    OPT(CURLOPT_WRITEFUNCTION, write_chunk);
    OPT(CURLOPT_WRITEDATA, &s);
#undef OPT
    upkeep_curl_ca(easy);
    long status = 0;
    ok = upkeep_cloud_perform(easy, connect_to, wake, 1000, timeout_ms, &status) == CURLE_OK &&
         status >= 200 && status < 300;
    if (ok && sha[0]) {
#ifdef __APPLE__
        unsigned char bytes[CC_SHA256_DIGEST_LENGTH];
        char hex[65];
        ok = s.bytes == limit;
        if (ok) {
            CC_SHA256_Final(bytes, &s.digest);
            for (unsigned i = 0; i < CC_SHA256_DIGEST_LENGTH; ++i) snprintf(hex + i * 2, 3, "%02x", bytes[i]);
            ok = strcmp(hex, sha) == 0;
        }
#else
        unsigned char bytes[EVP_MAX_MD_SIZE];
        unsigned int n;
        char hex[65];
        ok = s.bytes == limit && EVP_DigestFinal_ex(s.digest, bytes, &n) == 1 && n == 32;
        if (ok) {
            for (unsigned i = 0; i < n; ++i) snprintf(hex + i * 2, 3, "%02x", bytes[i]);
            ok = strcmp(hex, sha) == 0;
        }
#endif
    }
finish:
    if (easy) curl_easy_cleanup(easy);
#ifndef __APPLE__
    EVP_MD_CTX_free(s.digest);
#endif
    if (s.out) {
        if (fflush(s.out) || (ok && fsync(fd))) ok = 0;
        if (fclose(s.out)) ok = 0;
    } else { close(fd); }
    if (!ok) unlink(dest);
    return ok;
}

char *upkeep_private_dir(const char *parent, int *length) {
    size_t len = strlen(parent) + sizeof "/stillfail-handed.XXXXXX";
    char *dir = malloc(len);
    if (!dir) return NULL;
    snprintf(dir, len, "%s/stillfail-handed.XXXXXX", parent);
    if (!mkdtemp(dir)) { free(dir); return NULL; }
    *length = (int)strlen(dir);
    return dir;
}
