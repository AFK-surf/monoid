-module(monoid_sys_ffi).
-export([
    now_seconds/0,
    otp_release/0,
    get_env/2,
    new_id/1,
    sha256/1,
    sha256_hex/1,
    hmac_sha256/2,
    pbkdf2_sha256/3,
    strong_rand_bytes/1,
    ct_equal/2,
    random_b64url/1,
    json_encode/1,
    json_decode/1
]).

now_seconds() ->
    erlang:system_time(second).

otp_release() ->
    list_to_binary(erlang:system_info(otp_release)).

get_env(KeyBin, DefaultBin) ->
    case os:getenv(binary_to_list(KeyBin)) of
        false -> DefaultBin;
        "" -> DefaultBin;
        Val -> list_to_binary(Val)
    end.

%% Use OS CSPRNG bytes via crypto/OpenSSL for unpredictable identifiers.
new_id(PrefixBin) ->
    Ts = erlang:system_time(millisecond),
    Hex = hex_encode(strong_rand_bytes(12)),
    <<PrefixBin/binary, (integer_to_binary(Ts))/binary, "_", Hex/binary>>.

%% On OTP 29, application_controller is running so OTP's built-in `crypto`
%% is used directly. On standalone `beamc` (no application_controller),
%% `monoid_crypto_nif` is statically linked via `--link-extra` (OpenSSL libcrypto.a).
use_otp_crypto() ->
    whereis(application_controller) =/= undefined.

sha256(Bin) ->
    case use_otp_crypto() of
        true -> crypto:hash(sha256, Bin);
        false -> monoid_crypto_nif:sha256(Bin)
    end.

hmac_sha256(Key, Msg) ->
    case use_otp_crypto() of
        true -> crypto:mac(hmac, sha256, Key, Msg);
        false -> monoid_crypto_nif:hmac_sha256(Key, Msg)
    end.

pbkdf2_sha256(Pass, Salt, Iter) ->
    case use_otp_crypto() of
        true -> crypto:pbkdf2_hmac(sha256, Pass, Salt, Iter, 32);
        false -> monoid_crypto_nif:pbkdf2_sha256(Pass, Salt, Iter)
    end.

strong_rand_bytes(N) ->
    case use_otp_crypto() of
        true -> crypto:strong_rand_bytes(N);
        false -> monoid_crypto_nif:strong_rand_bytes(N)
    end.

ct_equal(A, B) when is_binary(A), is_binary(B) ->
    case byte_size(A) =:= byte_size(B) of
        false -> false;
        true ->
            case use_otp_crypto() of
                true -> crypto:hash_equals(A, B);
                false -> monoid_crypto_nif:equal(A, B)
            end
    end.

sha256_hex(Bin) ->
    hex_encode(sha256(Bin)).

hex_encode(Bin) ->
    iolist_to_binary([io_lib:format("~2.16.0b", [B]) || <<B>> <= Bin]).

random_b64url(NBytes) ->
    Raw = strong_rand_bytes(NBytes),
    B64 = base64:encode(Raw),
    NoPad = binary:replace(B64, <<"=">>, <<>>, [global]),
    S1 = binary:replace(NoPad, <<"+">>, <<"-">>, [global]),
    binary:replace(S1, <<"/">>, <<"_">>, [global]).

json_encode(Term) ->
    iolist_to_binary(json:encode(Term)).

json_decode(Bin) ->
    try {ok, json:decode(Bin)}
    catch _:_ -> {error, invalid_json}
    end.
