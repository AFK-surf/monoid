#include <erl_nif.h>
#include <openssl/crypto.h>
#include <openssl/evp.h>
#include <openssl/hmac.h>
#include <openssl/rand.h>
#include <stdint.h>
#include <stdlib.h>

/* Minimal static OpenSSL-backed NIF for standalone `beamc` executables where
 * OTP's `crypto` application_controller is intentionally not booted.
 * Exposes sha256/1, hmac_sha256/2, pbkdf2_sha256/3, strong_rand_bytes/1,
 * and constant-time equal/2 (CRYPTO_memcmp). */

static ERL_NIF_TERM make_err(ErlNifEnv *env, const char *atom) {
  return enif_make_tuple2(env, enif_make_atom(env, "error"), enif_make_atom(env, atom));
}

static ERL_NIF_TERM sha256_nif(ErlNifEnv *env, int argc, const ERL_NIF_TERM argv[]) {
  (void)argc;
  ErlNifBinary in;
  if (!enif_inspect_iolist_as_binary(env, argv[0], &in)) return enif_make_badarg(env);
  ERL_NIF_TERM out;
  unsigned char *dst = enif_make_new_binary(env, 32, &out);
  unsigned int out_len = 0;
  if (EVP_Digest(in.data, in.size, dst, &out_len, EVP_sha256(), NULL) != 1 || out_len != 32) {
    return make_err(env, "crypto_failed");
  }
  return out;
}

static ERL_NIF_TERM hmac_sha256_nif(ErlNifEnv *env, int argc, const ERL_NIF_TERM argv[]) {
  (void)argc;
  ErlNifBinary key, msg;
  if (!enif_inspect_iolist_as_binary(env, argv[0], &key)) return enif_make_badarg(env);
  if (!enif_inspect_iolist_as_binary(env, argv[1], &msg)) return enif_make_badarg(env);
  ERL_NIF_TERM out;
  unsigned char *dst = enif_make_new_binary(env, 32, &out);
  unsigned int out_len = 0;
  if (HMAC(EVP_sha256(), key.data, (int)key.size, msg.data, msg.size, dst, &out_len) == NULL || out_len != 32) {
    return make_err(env, "crypto_failed");
  }
  return out;
}

static ERL_NIF_TERM pbkdf2_sha256_nif(ErlNifEnv *env, int argc, const ERL_NIF_TERM argv[]) {
  (void)argc;
  ErlNifBinary pass, salt;
  int iter = 0;
  if (!enif_inspect_iolist_as_binary(env, argv[0], &pass)) return enif_make_badarg(env);
  if (!enif_inspect_iolist_as_binary(env, argv[1], &salt)) return enif_make_badarg(env);
  if (!enif_get_int(env, argv[2], &iter) || iter <= 0) return enif_make_badarg(env);
  ERL_NIF_TERM out;
  unsigned char *dst = enif_make_new_binary(env, 32, &out);
  if (PKCS5_PBKDF2_HMAC((const char *)pass.data, (int)pass.size,
                        salt.data, (int)salt.size,
                        iter, EVP_sha256(), 32, dst) != 1) {
    return make_err(env, "crypto_failed");
  }
  return out;
}

static ERL_NIF_TERM strong_rand_bytes_nif(ErlNifEnv *env, int argc, const ERL_NIF_TERM argv[]) {
  (void)argc;
  int n = 0;
  if (!enif_get_int(env, argv[0], &n) || n < 0 || n > 1048576) return enif_make_badarg(env);
  ERL_NIF_TERM out;
  unsigned char *dst = enif_make_new_binary(env, (size_t)n, &out);
  if (n > 0 && RAND_bytes(dst, n) != 1) {
    return make_err(env, "rand_failed");
  }
  return out;
}

static ERL_NIF_TERM equal_nif(ErlNifEnv *env, int argc, const ERL_NIF_TERM argv[]) {
  (void)argc;
  ErlNifBinary a, b;
  if (!enif_inspect_iolist_as_binary(env, argv[0], &a)) return enif_make_badarg(env);
  if (!enif_inspect_iolist_as_binary(env, argv[1], &b)) return enif_make_badarg(env);
  if (a.size != b.size) return enif_make_atom(env, "false");
  return enif_make_atom(env, CRYPTO_memcmp(a.data, b.data, a.size) == 0 ? "true" : "false");
}

static ErlNifFunc nif_funcs[] = {
  {"sha256", 1, sha256_nif, 0},
  {"hmac_sha256", 2, hmac_sha256_nif, 0},
  {"pbkdf2_sha256", 3, pbkdf2_sha256_nif, 0},
  {"strong_rand_bytes", 1, strong_rand_bytes_nif, 0},
  {"equal", 2, equal_nif, 0},
};

ERL_NIF_INIT(monoid_crypto_nif, nif_funcs, NULL, NULL, NULL, NULL)
