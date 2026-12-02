// OpenSSL wraps the accepted CONNECT descriptor in place. Pion's reactor waits
// on WANT_READ and WANT_WRITE so a stalled handshake remains cancellable.
#include <arpa/inet.h>
#include <limits.h>
#include <openssl/bn.h>
#include <openssl/core_names.h>
#include <openssl/err.h>
#include <openssl/evp.h>
#include <openssl/pem.h>
#include <openssl/rand.h>
#include <openssl/ssl.h>
#include <openssl/x509v3.h>
#include <curl/curl.h>
#include <poll.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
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

static int vault_alpn_select(SSL *ssl, const unsigned char **out, unsigned char *outlen,
                             const unsigned char *in, unsigned int inlen, void *arg) {
    (void)ssl; (void)arg;
    static const unsigned char http11[] = { 8, 'h','t','t','p','/','1','.','1' };
    if (SSL_select_next_proto((unsigned char **)out, outlen, http11, sizeof(http11), in, inlen) == OPENSSL_NPN_NEGOTIATED) {
        return SSL_TLSEXT_ERR_OK;
    }
    return SSL_TLSEXT_ERR_NOACK;
}

SSL *vault_tls_server(int fd, const char *cert, const char *key) {
    SSL_CTX *ctx = SSL_CTX_new(TLS_server_method());
    if (!ctx) return NULL;
    BIO *cb = BIO_new_mem_buf(cert, -1), *kb = BIO_new_mem_buf(key, -1);
    X509 *x = cb ? PEM_read_bio_X509(cb, NULL, NULL, NULL) : NULL;
    EVP_PKEY *k = kb ? PEM_read_bio_PrivateKey(kb, NULL, NULL, NULL) : NULL;
    SSL *s = NULL;
    if (x && k && SSL_CTX_set_min_proto_version(ctx, TLS1_2_VERSION) &&
        SSL_CTX_set_ciphersuites(ctx, "TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256") &&
        SSL_CTX_set1_groups_list(ctx, "X25519:P-256") &&
        SSL_CTX_use_certificate(ctx, x) && SSL_CTX_use_PrivateKey(ctx, k) &&
        SSL_CTX_check_private_key(ctx)) {
        SSL_CTX_set_options(ctx, SSL_OP_CIPHER_SERVER_PREFERENCE);
        SSL_CTX_set_alpn_select_cb(ctx, vault_alpn_select, NULL);
        s = SSL_new(ctx);
    }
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

// ── SSH Agent PEM key loader & signer (Ed25519 + RSA SHA-1/256/512) ──

static void write_u32be(unsigned char *p, uint32_t v) {
    p[0] = (unsigned char)((v >> 24) & 0xff);
    p[1] = (unsigned char)((v >> 16) & 0xff);
    p[2] = (unsigned char)((v >> 8) & 0xff);
    p[3] = (unsigned char)(v & 0xff);
}

static unsigned char *bn_to_mpint(const BIGNUM *bn, size_t *out_len) {
    int n = BN_num_bytes(bn);
    if (n <= 0) {
        *out_len = 0;
        return malloc(1);
    }
    unsigned char *tmp = malloc((size_t)n + 1);
    if (!tmp) return NULL;
    BN_bn2bin(bn, tmp + 1);
    if (tmp[1] & 0x80) {
        tmp[0] = 0;
        *out_len = (size_t)n + 1;
        return tmp;
    }
    memmove(tmp, tmp + 1, (size_t)n);
    *out_len = (size_t)n;
    return tmp;
}

EVP_PKEY *vault_ssh_load_pem(const char *pem) {
    BIO *b = BIO_new_mem_buf(pem, -1);
    if (!b) return NULL;
    EVP_PKEY *k = PEM_read_bio_PrivateKey(b, NULL, NULL, NULL);
    BIO_free(b);
    if (!k) return NULL;
    int id = EVP_PKEY_get_base_id(k);
    if (id != EVP_PKEY_ED25519 && id != EVP_PKEY_RSA) {
        EVP_PKEY_free(k);
        return NULL;
    }
    return k;
}

void vault_ssh_free(EVP_PKEY *k) { if (k) EVP_PKEY_free(k); }

// Returns 1 for ssh-ed25519, 2 for ssh-rsa, 0 otherwise.
int vault_ssh_kind(EVP_PKEY *k) {
    if (!k) return 0;
    int id = EVP_PKEY_get_base_id(k);
    if (id == EVP_PKEY_ED25519) return 1;
    if (id == EVP_PKEY_RSA) return 2;
    return 0;
}

unsigned char *vault_ssh_pub_blob(EVP_PKEY *k, int32_t *out_len) {
    if (!k || !out_len) return NULL;
    int id = EVP_PKEY_get_base_id(k);
    if (id == EVP_PKEY_ED25519) {
        unsigned char raw[32];
        size_t rlen = sizeof(raw);
        if (EVP_PKEY_get_raw_public_key(k, raw, &rlen) != 1 || rlen != 32) return NULL;
        const char *kt = "ssh-ed25519";
        size_t ktlen = strlen(kt);
        size_t tot = 4 + ktlen + 4 + rlen;
        unsigned char *out = malloc(tot);
        if (!out) return NULL;
        write_u32be(out, (uint32_t)ktlen);
        memcpy(out + 4, kt, ktlen);
        write_u32be(out + 4 + ktlen, (uint32_t)rlen);
        memcpy(out + 8 + ktlen, raw, rlen);
        *out_len = (int32_t)tot;
        return out;
    }
    if (id == EVP_PKEY_RSA) {
        BIGNUM *e = NULL, *n = NULL;
        if (EVP_PKEY_get_bn_param(k, OSSL_PKEY_PARAM_RSA_E, &e) != 1 ||
            EVP_PKEY_get_bn_param(k, OSSL_PKEY_PARAM_RSA_N, &n) != 1) {
            BN_free(e); BN_free(n); return NULL;
        }
        size_t elen = 0, nlen = 0;
        unsigned char *eb = bn_to_mpint(e, &elen);
        unsigned char *nb = bn_to_mpint(n, &nlen);
        BN_free(e); BN_free(n);
        if (!eb || !nb) { free(eb); free(nb); return NULL; }
        const char *kt = "ssh-rsa";
        size_t ktlen = strlen(kt);
        size_t tot = 4 + ktlen + 4 + elen + 4 + nlen;
        unsigned char *out = malloc(tot);
        if (!out) { free(eb); free(nb); return NULL; }
        size_t off = 0;
        write_u32be(out + off, (uint32_t)ktlen); off += 4;
        memcpy(out + off, kt, ktlen); off += ktlen;
        write_u32be(out + off, (uint32_t)elen); off += 4;
        memcpy(out + off, eb, elen); off += elen;
        write_u32be(out + off, (uint32_t)nlen); off += 4;
        memcpy(out + off, nb, nlen); off += nlen;
        free(eb); free(nb);
        *out_len = (int32_t)tot;
        return out;
    }
    return NULL;
}

// Signs `data` according to SSH agent flags (0=default/sha1, 2=rsa-sha2-256, 4=rsa-sha2-512).
// Returns SSH wire signature blob (string algo || string sig_bytes).
unsigned char *vault_ssh_sign(EVP_PKEY *k, const unsigned char *data, int32_t data_len, int32_t flags, int32_t *out_len) {
    if (!k || !out_len || data_len < 0) return NULL;
    int id = EVP_PKEY_get_base_id(k);
    const EVP_MD *md = NULL;
    const char *algo = NULL;
    if (id == EVP_PKEY_ED25519) {
        algo = "ssh-ed25519";
        md = NULL;
    } else if (id == EVP_PKEY_RSA) {
        if (flags & 4) { algo = "rsa-sha2-512"; md = EVP_sha512(); }
        else if (flags & 2) { algo = "rsa-sha2-256"; md = EVP_sha256(); }
        else { algo = "ssh-rsa"; md = EVP_sha1(); }
    } else {
        return NULL;
    }
    EVP_MD_CTX *ctx = EVP_MD_CTX_new();
    if (!ctx) return NULL;
    size_t siglen = 0;
    unsigned char *sig = NULL;
    if (EVP_DigestSignInit(ctx, NULL, md, NULL, k) == 1 &&
        EVP_DigestSign(ctx, NULL, &siglen, data, (size_t)data_len) == 1 && siglen > 0) {
        sig = malloc(siglen);
        if (sig && EVP_DigestSign(ctx, sig, &siglen, data, (size_t)data_len) != 1) {
            free(sig); sig = NULL;
        }
    }
    EVP_MD_CTX_free(ctx);
    if (!sig) return NULL;
    size_t alen = strlen(algo);
    size_t tot = 4 + alen + 4 + siglen;
    unsigned char *out = malloc(tot);
    if (!out) { free(sig); return NULL; }
    write_u32be(out, (uint32_t)alen);
    memcpy(out + 4, algo, alen);
    write_u32be(out + 4 + alen, (uint32_t)siglen);
    memcpy(out + 8 + alen, sig, siglen);
    free(sig);
    *out_len = (int32_t)tot;
    return out;
}

char *vault_test_generate_rsa_pem(int32_t *out_len) {
    if (out_len) *out_len = 0;
    EVP_PKEY *pkey = EVP_RSA_gen(2048);
    if (!pkey) return NULL;
    BIO *bio = BIO_new(BIO_s_mem());
    if (!bio) { EVP_PKEY_free(pkey); return NULL; }
    if (PEM_write_bio_PrivateKey_traditional(bio, pkey, NULL, NULL, 0, NULL, NULL) != 1) {
        BIO_free(bio); EVP_PKEY_free(pkey); return NULL;
    }
    EVP_PKEY_free(pkey);
    BUF_MEM *mem = NULL;
    BIO_get_mem_ptr(bio, &mem);
    if (!mem || !mem->data || mem->length == 0) { BIO_free(bio); return NULL; }
    char *res = malloc(mem->length + 1);
    if (res) {
        memcpy(res, mem->data, mem->length);
        res[mem->length] = '\0';
        if (out_len) *out_len = (int32_t)mem->length;
    }
    BIO_free(bio);
    return res;
}
