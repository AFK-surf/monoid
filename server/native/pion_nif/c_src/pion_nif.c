#include <erl_nif.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void pion_enter_mt(void);
extern int64_t pion_nif_sha256_hex(void);
extern int64_t pion_nif_canonical_json(void);
extern int64_t pion_nif_validate_policy(void);

/* Thread-local staging buffers isolate every scheduler thread call;
 * no Pion RC value crosses the NIF boundary or threads. */
static _Thread_local const unsigned char *g_in_ptr = NULL;
static _Thread_local size_t g_in_len = 0;
static _Thread_local unsigned char *g_out_ptr = NULL;
static _Thread_local size_t g_out_cap = 0;

int64_t pnif_in_len(void) {
  return (int64_t)g_in_len;
}

int pnif_in_byte(int64_t idx) {
  if (g_in_ptr == NULL || idx < 0 || (size_t)idx >= g_in_len) return 0;
  return (int)g_in_ptr[idx];
}

int64_t pnif_write_out(const char *src, int64_t src_len) {
  if (g_out_ptr == NULL || src == NULL || src_len < 0) return -1;
  if ((size_t)src_len > g_out_cap) return -2;
  if (src_len > 0) memcpy(g_out_ptr, src, (size_t)src_len);
  return src_len;
}

static int nif_load(ErlNifEnv *env, void **priv_data, ERL_NIF_TERM load_info) {
  (void)env;
  (void)priv_data;
  (void)load_info;
  /* Enable multi-threaded RC safety before any scheduler thread enters Pion code. */
  pion_enter_mt();
  return 0;
}

static ERL_NIF_TERM call_buf_nif(
    ErlNifEnv *env,
    ERL_NIF_TERM term,
    int64_t (*fn)(void)) {
  ErlNifBinary in_bin;
  if (!enif_inspect_iolist_as_binary(env, term, &in_bin)) {
    return enif_make_badarg(env);
  }
  size_t cap = in_bin.size < 4096 ? 4096 : (in_bin.size * 4 + 256);
  unsigned char *buf = (unsigned char *)malloc(cap);
  if (buf == NULL) {
    return enif_make_tuple2(env, enif_make_atom(env, "error"), enif_make_atom(env, "oom"));
  }
  g_in_ptr = in_bin.data;
  g_in_len = in_bin.size;
  g_out_ptr = buf;
  g_out_cap = cap;
  int64_t got = fn();
  g_in_ptr = NULL;
  g_in_len = 0;
  g_out_ptr = NULL;
  g_out_cap = 0;
  if (got < 0) {
    free(buf);
    const char *why = got == -2 ? "buffer_too_small" : "invalid_input";
    return enif_make_tuple2(env, enif_make_atom(env, "error"), enif_make_atom(env, why));
  }
  ERL_NIF_TERM out_term;
  unsigned char *dst = enif_make_new_binary(env, (size_t)got, &out_term);
  if (got > 0) memcpy(dst, buf, (size_t)got);
  free(buf);
  return enif_make_tuple2(env, enif_make_atom(env, "ok"), out_term);
}

static ERL_NIF_TERM sha256_hex_nif(ErlNifEnv *env, int argc, const ERL_NIF_TERM argv[]) {
  (void)argc;
  return call_buf_nif(env, argv[0], pion_nif_sha256_hex);
}

static ERL_NIF_TERM canonical_json_nif(ErlNifEnv *env, int argc, const ERL_NIF_TERM argv[]) {
  (void)argc;
  return call_buf_nif(env, argv[0], pion_nif_canonical_json);
}

static ERL_NIF_TERM validate_policy_nif(ErlNifEnv *env, int argc, const ERL_NIF_TERM argv[]) {
  (void)argc;
  return call_buf_nif(env, argv[0], pion_nif_validate_policy);
}

static ErlNifFunc nif_funcs[] = {
  {"sha256_hex", 1, sha256_hex_nif, ERL_NIF_DIRTY_JOB_CPU_BOUND},
  {"canonical_json", 1, canonical_json_nif, ERL_NIF_DIRTY_JOB_CPU_BOUND},
  {"validate_policy", 1, validate_policy_nif, ERL_NIF_DIRTY_JOB_CPU_BOUND},
};

ERL_NIF_INIT(pion_nif_poc, nif_funcs, nif_load, NULL, NULL, NULL)
