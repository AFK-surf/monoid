// libcurl handles CONNECT authentication, certificate verification and chunked
// response framing. A CLI request never follows a redirect with its bearer.
#include <curl/curl.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

struct response { char *data; size_t used, capacity; };

static size_t append(char *p, size_t size, size_t count, void *opaque) {
  struct response *r = opaque;
  size_t n = size * count;
  if (n > 8 * 1024 * 1024 - r->used) return 0;
  if (r->used + n > r->capacity) {
    size_t cap = (r->used + n) * 2;
    char *grown = realloc(r->data, cap);
    if (!grown) return 0;
    r->data = grown;
    r->capacity = cap;
  }
  if (!n) return 0;
  memcpy(r->data + r->used, p, n);
  r->used += n;
  return n;
}

void *host_cli_http(const char *url, const char *bearer, const char *body, int32_t *len, int32_t *code) {
  struct response r = {0};
  CURL *c = curl_easy_init();
  if (!c) return NULL;
  struct curl_slist *h = NULL;
  if (*bearer && !(h = curl_slist_append(NULL, bearer))) goto done;
  struct curl_slist *headers = curl_slist_append(h, "Content-Type: application/json");
  if (!headers) goto done;
  h = headers;
  curl_easy_setopt(c, CURLOPT_PROTOCOLS_STR, "https,http");
  curl_easy_setopt(c, CURLOPT_URL, url);
  curl_easy_setopt(c, CURLOPT_HTTPHEADER, h);
  curl_easy_setopt(c, CURLOPT_TIMEOUT_MS, 30000L);
  curl_easy_setopt(c, CURLOPT_NOSIGNAL, 1L);
  curl_easy_setopt(c, CURLOPT_WRITEFUNCTION, append);
  curl_easy_setopt(c, CURLOPT_WRITEDATA, &r);
  const char *ca = getenv("SSL_CERT_FILE");
  if (!ca || !*ca) ca = getenv("NODE_EXTRA_CA_CERTS");
  if (ca && *ca) curl_easy_setopt(c, CURLOPT_CAINFO, ca);
  if (*body) curl_easy_setopt(c, CURLOPT_POSTFIELDS, body);
  CURLcode rc = curl_easy_perform(c);
  long status = 0;
  curl_easy_getinfo(c, CURLINFO_RESPONSE_CODE, &status);
  if (code) *code = (int32_t)status;
  if (rc != CURLE_OK || (!code && (status < 200 || status >= 300))) {
    free(r.data); r.data = NULL;
  } else {
    if (!r.used && !r.data) r.data = malloc(1);
    *len = (int32_t)r.used;
  }
done:
  curl_slist_free_all(h);
  curl_easy_cleanup(c);
  return r.data;
}

void *host_admin_http(const char *url, const char *bearer, const char *body, int32_t *len) {
  return host_cli_http(url, bearer, body, len, NULL);
}
