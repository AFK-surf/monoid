// OpenSSL wraps the accepted CONNECT descriptor in place. Pion's reactor waits
// on WANT_READ and WANT_WRITE so a stalled handshake remains cancellable.
#include <arpa/inet.h>
#include <limits.h>
#include <openssl/err.h>
#include <openssl/pem.h>
#include <openssl/rand.h>
#include <openssl/ssl.h>
#include <openssl/x509v3.h>
#include <curl/curl.h>
#include <poll.h>
#include <stdint.h>
#include <stdlib.h>
#include <time.h>

int vault_entropy(unsigned char *out, int len) {
    if (len < 0) return 0;
#ifdef __APPLE__
    if (len > 0) arc4random_buf(out, (size_t)len);
    return 1;
#else
    return RAND_bytes(out, len) == 1;
#endif
}

SSL *vault_tls_server(int fd, const char *cert, const char *key) {
    SSL_CTX *ctx = SSL_CTX_new(TLS_server_method());
    if (!ctx) return NULL;
    BIO *cb = BIO_new_mem_buf(cert, -1), *kb = BIO_new_mem_buf(key, -1);
    X509 *x = cb ? PEM_read_bio_X509(cb, NULL, NULL, NULL) : NULL;
    EVP_PKEY *k = kb ? PEM_read_bio_PrivateKey(kb, NULL, NULL, NULL) : NULL;
    SSL *s = NULL;
    if (x && k && SSL_CTX_set_min_proto_version(ctx, TLS1_2_VERSION) &&
        SSL_CTX_use_certificate(ctx, x) && SSL_CTX_use_PrivateKey(ctx, k) &&
        SSL_CTX_check_private_key(ctx)) s = SSL_new(ctx);
    BIO_free(cb); BIO_free(kb); X509_free(x); EVP_PKEY_free(k); SSL_CTX_free(ctx);
    if (s && !SSL_set_fd(s, fd)) { SSL_free(s); return NULL; }
    if (s) { SSL_set_mode(s, SSL_MODE_ACCEPT_MOVING_WRITE_BUFFER); SSL_set_accept_state(s); }
    return s;
}

SSL *vault_tls_client(int fd, const char *name, const char *ca_file) {
    SSL_CTX *ctx = SSL_CTX_new(TLS_client_method());
    if (!ctx) return NULL;
    SSL_CTX_set_verify(ctx, SSL_VERIFY_PEER, NULL);
    int roots = *ca_file ? SSL_CTX_load_verify_locations(ctx, ca_file, NULL) : SSL_CTX_set_default_verify_paths(ctx);
    SSL *s = roots && SSL_CTX_set_min_proto_version(ctx, TLS1_2_VERSION) ? SSL_new(ctx) : NULL;
    SSL_CTX_free(ctx);
    if (!s) return NULL;
    unsigned char addr[16];
    X509_VERIFY_PARAM *p = SSL_get0_param(s);
    X509_VERIFY_PARAM_set_hostflags(p, X509_CHECK_FLAG_NO_PARTIAL_WILDCARDS);
    int ok = inet_pton(AF_INET, name, addr) || inet_pton(AF_INET6, name, addr)
        ? X509_VERIFY_PARAM_set1_ip_asc(p, name)
        : (SSL_set_tlsext_host_name(s, name) && SSL_set1_host(s, name));
    if (!ok || !SSL_set_fd(s, fd)) { SSL_free(s); return NULL; }
    SSL_set_mode(s, SSL_MODE_ACCEPT_MOVING_WRITE_BUFFER);
    SSL_set_connect_state(s);
    return s;
}

static int result(SSL *s, int n) {
    if (n > 0) return n;
    switch (SSL_get_error(s, n)) {
        case SSL_ERROR_WANT_READ: return -2;
        case SSL_ERROR_WANT_WRITE: return -3;
        case SSL_ERROR_ZERO_RETURN: return 0;
        default: return -1;
    }
}
int vault_handshake(SSL *s) { ERR_clear_error(); return result(s, SSL_do_handshake(s)); }
int vault_tls_read(SSL *s, void *out, int n) { ERR_clear_error(); return result(s, SSL_read(s, out, n)); }
int vault_tls_write(SSL *s, const void *buf, int n) { ERR_clear_error(); return result(s, SSL_write(s, buf, n)); }
void vault_tls_close(SSL *s) { if (s) { SSL_shutdown(s); SSL_free(s); } }

static int64_t monotonic_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (int64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

// Keep the easy handle alive while Pion borrows the socket. Disable both
// environment proxies and redirects so CONNECT always reaches the named peer.
CURL *vault_dial(const char *url, int wake, int ms) {
    if (ms <= 0 || !(curl_version_info(CURLVERSION_NOW)->features & CURL_VERSION_ASYNCHDNS)) return NULL;
    CURL *e = curl_easy_init();
    CURLM *m = curl_multi_init();
    if (!e || !m) goto fail;
    if (curl_easy_setopt(e, CURLOPT_URL, url) || curl_easy_setopt(e, CURLOPT_PROTOCOLS_STR, "http") ||
        curl_easy_setopt(e, CURLOPT_PROXY, "") || curl_easy_setopt(e, CURLOPT_CONNECT_ONLY, 1L) ||
        curl_easy_setopt(e, CURLOPT_NOSIGNAL, 1L) || curl_easy_setopt(e, CURLOPT_TIMEOUT_MS, (long)ms) ||
        curl_multi_add_handle(m, e) != CURLM_OK) goto fail;
    struct curl_waitfd cancel = { .fd = wake, .events = CURL_WAIT_POLLIN };
    int64_t end = monotonic_ms() + ms;
    for (;;) {
        int running;
        if (curl_multi_perform(m, &running) != CURLM_OK) break;
        if (!running) {
            int count;
            CURLMsg *msg = curl_multi_info_read(m, &count);
            if (msg && msg->msg == CURLMSG_DONE && msg->data.result == CURLE_OK) {
                // Removing a connect-only handle closes its socket on some
                // libcurl versions. Keep its multi handle until the copy ends.
                if (curl_easy_setopt(e, CURLOPT_PRIVATE, m) == CURLE_OK) return e;
            }
            break;
        }
        int64_t left = end - monotonic_ms();
        if (left <= 0 || curl_multi_poll(m, &cancel, 1, (int)left, NULL) != CURLM_OK || cancel.revents) break;
    }
    curl_multi_remove_handle(m, e);
fail:
    if (m) curl_multi_cleanup(m);
    if (e) curl_easy_cleanup(e);
    return NULL;
}
int vault_dial_fd(CURL *e) {
    curl_socket_t fd;
    return curl_easy_getinfo(e, CURLINFO_ACTIVESOCKET, &fd) == CURLE_OK ? (int)fd : -1;
}
void vault_dial_close(CURL *e) {
    CURLM *m = NULL;
    curl_easy_getinfo(e, CURLINFO_PRIVATE, &m);
    curl_multi_remove_handle(m, e);
    curl_multi_cleanup(m);
    curl_easy_cleanup(e);
}
