// Linux host adapter. Keep curl and the cancellation eventfd in one wait set
// so cancel also interrupts DNS/connect waits and intervals without body data.
#include <curl/curl.h>
#include <openssl/evp.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

struct sink {
    FILE *out;
    EVP_MD_CTX *digest;
    int64_t bytes, limit;
};

static size_t write_chunk(char *p, size_t size, size_t count, void *userdata) {
    struct sink *s = userdata;
    if (size && count > SIZE_MAX / size) return 0;
    size_t n = size * count;
    if (n > (uint64_t)(s->limit - s->bytes)) return 0;
    if (EVP_DigestUpdate(s->digest, p, n) != 1 || fwrite(p, 1, n, s->out) != n) return 0;
    s->bytes += n;
    return n;
}

// dest must be a new file in the actor's private staging directory.
int upkeep_download(const char *url, const char *dest, int64_t limit,
                    const char *sha, int wake, int timeout_ms) {
    if (limit < 0 || wake < 0 || timeout_ms <= 0) return 0;
    int fd = open(dest, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600);
    if (fd < 0) return 0;
    struct sink s = { .out = fdopen(fd, "wb"), .digest = EVP_MD_CTX_new(), .limit = limit };
    CURL *easy = curl_easy_init();
    CURLM *multi = curl_multi_init();
    int ok = 0, added = 0;
    if (!s.out || !s.digest || !easy || !multi ||
        EVP_DigestInit_ex(s.digest, EVP_sha256(), NULL) != 1) goto finish;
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
    if (curl_multi_add_handle(multi, easy) != CURLM_OK) goto finish;
    added = 1;
    struct curl_waitfd cancel = { .fd = wake, .events = CURL_WAIT_POLLIN };
    int live;
    while (curl_multi_perform(multi, &live) == CURLM_OK) {
        if (!live) {
            int left;
            CURLMsg *msg = curl_multi_info_read(multi, &left);
            long status = 0;
            curl_easy_getinfo(easy, CURLINFO_RESPONSE_CODE, &status);
            ok = msg && msg->msg == CURLMSG_DONE && msg->data.result == CURLE_OK &&
                 status >= 200 && status < 300;
            break;
        }
        if (curl_multi_poll(multi, &cancel, 1, timeout_ms, NULL) != CURLM_OK || cancel.revents) break;
    }
    if (ok && sha[0]) {
        unsigned char bytes[EVP_MAX_MD_SIZE];
        unsigned int n;
        char hex[65];
        ok = s.bytes == limit && EVP_DigestFinal_ex(s.digest, bytes, &n) == 1 && n == 32;
        if (ok) {
            for (unsigned i = 0; i < n; ++i) snprintf(hex + i * 2, 3, "%02x", bytes[i]);
            ok = strcmp(hex, sha) == 0;
        }
    }
finish:
    if (added) curl_multi_remove_handle(multi, easy);
    if (multi) curl_multi_cleanup(multi);
    if (easy) curl_easy_cleanup(easy);
    EVP_MD_CTX_free(s.digest);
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
