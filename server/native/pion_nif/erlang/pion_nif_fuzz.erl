-module(pion_nif_fuzz).
-export([main/1, run_fuzz/1]).

%% Concurrent seeded fuzz harness for the isolated Pion NIF PoC.
%% Exercises deterministic PRNG inputs, invalid UTF-8 sequences, truncated JSON,
%% and oversized (>64 KiB) payloads across 8 concurrent scheduler workers.

main(Args) ->
    SoPath = case Args of
        [P] -> P;
        _ -> "pion_nif_poc"
    end,
    ok = run_fuzz(SoPath),
    erlang:display(<<"NIF_FUZZ_OK workers=8 iters=250 total=2000">>),
    halt(0).

run_fuzz(SoPath) ->
    ok = pion_nif_poc:init(SoPath),
    %% Fixed sanity vectors
    {ok, <<"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad">>} =
        pion_nif_poc:sha256_hex(<<"abc">>),
    {ok, <<"{\"a\":1,\"b\":2}">>} =
        pion_nif_poc:canonical_json(<<"{\"b\":2,\"a\":1}">>),
    {error, invalid_input} =
        pion_nif_poc:canonical_json(<<"{broken">>),
    {ok, PolOut} =
        pion_nif_poc:validate_policy(<<"{\"version\":1,\"rules\":[]}">>),
    true = binary:match(PolOut, <<"\"ok\":true">>) =/= nomatch,

    %% Explicit edge cases: invalid UTF-8, empty binary, oversized (>64 KiB)
    InvalidUtf8 = <<16#ff, 16#fe, 16#c0, 16#af, "{bad">>,
    _ = safe_canon(InvalidUtf8),
    {ok, Utf8Sha} = pion_nif_poc:sha256_hex(InvalidUtf8),
    64 = byte_size(Utf8Sha),
    {error, invalid_input} = pion_nif_poc:canonical_json(<<>>),
    BigVal = binary:copy(<<"x">>, 70000),
    BigJson = <<"{\"k\":\"", BigVal/binary, "\"}">>,
    {ok, BigOut} = pion_nif_poc:canonical_json(BigJson),
    true = byte_size(BigOut) > 70000,
    {ok, BigSha} = pion_nif_poc:sha256_hex(BigVal),
    64 = byte_size(BigSha),

    Parent = self(),
    Workers = 8,
    Iters = 250,
    Pids = [spawn_link(fun() ->
        worker(W, Iters),
        Parent ! {done, self()}
    end) || W <- lists:seq(1, Workers)],
    [receive {done, Pid} -> ok end || Pid <- Pids],
    ok.

safe_canon(Bin) ->
    case pion_nif_poc:canonical_json(Bin) of
        {ok, Out} when is_binary(Out) -> ok;
        {error, invalid_input} -> ok;
        {error, buffer_too_small} -> ok
    end.

worker(W, Iters) ->
    Seed0 = rand:seed_s(exsplus, {2026, W, 17}),
    worker_loop(W, Iters, Seed0).

worker_loop(_W, 0, _Seed) ->
    ok;
worker_loop(W, I, Seed0) ->
    {Pick, Seed1} = rand:uniform_s(6, Seed0),
    {Len, Seed2} = rand:uniform_s(128, Seed1),
    {RawBytes, Seed3} = rand_bytes(Len, Seed2, []),
    case Pick of
        1 ->
            %% Valid structured JSON with randomized numeric/string fields
            Tag = integer_to_binary(W * 10000 + I),
            Input = <<"{\"z\":", Tag/binary, ",\"a\":\"v", Tag/binary, "\"}">>,
            ExpectedCanon = <<"{\"a\":\"v", Tag/binary, "\",\"z\":", Tag/binary, "}">>,
            {ok, ExpectedCanon} = pion_nif_poc:canonical_json(Input),
            {ok, Hex} = pion_nif_poc:sha256_hex(Input),
            64 = byte_size(Hex);
        2 ->
            %% Random bytes (often invalid UTF-8)
            ok = safe_canon(RawBytes),
            {ok, Hex} = pion_nif_poc:sha256_hex(RawBytes),
            64 = byte_size(Hex);
        3 ->
            %% Truncated JSON
            {error, invalid_input} = pion_nif_poc:canonical_json(<<"{\"a\":[1,2,">>);
        4 ->
            %% Policy validator on valid & invalid inputs
            {ok, P} = pion_nif_poc:validate_policy(<<"{\"version\":1,\"rules\":[]}">>),
            true = binary:match(P, <<"\"ok\":true">>) =/= nomatch;
        5 ->
            %% Invalid UTF-8 inside JSON string
            ok = safe_canon(<<"{\"u\":\"", 16#ff, 16#fe, "\"}">>),
            _ = pion_nif_poc:validate_policy(RawBytes);
        6 ->
            %% Oversized slice check
            Pad = binary:copy(<<"a">>, 2048 + Len),
            {ok, Hex} = pion_nif_poc:sha256_hex(Pad),
            64 = byte_size(Hex),
            ok = safe_canon(<<"{\"p\":\"", Pad/binary, "\"}">>)
    end,
    worker_loop(W, I - 1, Seed3).

rand_bytes(0, Seed, Acc) ->
    {list_to_binary(Acc), Seed};
rand_bytes(N, Seed0, Acc) ->
    {B, Seed1} = rand:uniform_s(256, Seed0),
    rand_bytes(N - 1, Seed1, [B - 1 | Acc]).
