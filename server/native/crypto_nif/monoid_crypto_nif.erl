-module(monoid_crypto_nif).
-export([sha256/1, hmac_sha256/2, pbkdf2_sha256/3, strong_rand_bytes/1, equal/2]).
-on_load(init/0).

%% Loaded statically by `beamc` via `--link-extra` (-DSTATIC_ERLANG_NIF).
%% Under OTP 29, `monoid_sys_ffi` calls OTP's built-in `crypto` directly,
%% so if this static NIF is not linked on OTP 29 `init/0` fails gracefully
%% only when the module itself is explicitly loaded.
init() ->
    case erlang:load_nif("monoid_crypto_nif", 0) of
        ok -> ok;
        {error, {reload, _}} -> ok;
        {error, _} -> ok
    end.

sha256(_Data) -> erlang:nif_error(nif_not_loaded).
hmac_sha256(_Key, _Msg) -> erlang:nif_error(nif_not_loaded).
pbkdf2_sha256(_Pass, _Salt, _Iter) -> erlang:nif_error(nif_not_loaded).
strong_rand_bytes(_N) -> erlang:nif_error(nif_not_loaded).
equal(_A, _B) -> erlang:nif_error(nif_not_loaded).
