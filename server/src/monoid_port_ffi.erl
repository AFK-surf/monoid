-module(monoid_port_ffi).
-include_lib("kernel/include/file.hrl").
-export([
    start_link/1,
    stop/1,
    call/3,
    call_json/4,
    resolve_helper_path/0,
    make_private_tmpdir/2,
    make_private_tmpdir_with/3,
    cleanup_extracted/1,
    owner_stats/1
]).

%% Supervised Erlang Port owner actor for `pion_helper`.
%% - Zero DB / S3 I/O inside this actor.
%% - Speaks `{packet, 4}`, `binary`, `exit_status`, `spawn_executable`.
%% - Correlates every request with a monotonically increasing ID and discards
%%   stale mismatched frames without leaking them to another caller.
%% - On child crash, truncated frame, or call timeout (kills exact child OS PID),
%%   answers honestly (`port_exited` / `outcome_unknown`) and restarts cleanly
%%   for the next request.
%% - Supports beamc single-binary execution by reading embedded `priv/pion_helper`
%%   bytes and safely extracting them to a private 0700 temp directory.

-record(state, {
    exe :: string(),
    env :: list(),
    port = undefined :: port() | undefined,
    os_pid = undefined :: integer() | undefined,
    next_id = 1 :: pos_integer(),
    pending = undefined :: {integer(), reference(), {pid(), reference()}} | undefined,
    stale_dropped = 0 :: non_neg_integer(),
    restarts = 0 :: non_neg_integer(),
    extracted_dir = undefined :: string() | undefined
}).

start_link(Opts) when is_map(Opts) ->
    {Resolved, ExtractedDir} = case maps:get(exe, Opts, undefined) of
        undefined ->
            case resolve_helper_path_with_dir() of
                {error, Reason} -> {{error, Reason}, undefined};
                Ok -> Ok
            end;
        E when is_binary(E) -> {binary_to_list(E), undefined};
        E when is_list(E) -> {E, undefined}
    end,
    case Resolved of
        {error, Err} -> {error, Err};
        Exe ->
            AllowFaults = maps:get(allow_faults, Opts, false),
            Env = case AllowFaults of
                true -> [{"MONOID_PION_HELPER_ALLOW_FAULTS", "1"}];
                false -> []
            end,
            Parent = self(),
            Ref = make_ref(),
            Pid = spawn_link(fun() ->
                Init = #state{exe = Exe, env = Env, extracted_dir = ExtractedDir},
                case ensure_port(Init) of
                    {ok, S} ->
                        Parent ! {Ref, ok},
                        loop(S);
                    {error, StartErr} ->
                        cleanup_extracted(ExtractedDir),
                        Parent ! {Ref, {error, StartErr}}
                end
            end),
            receive
                {Ref, ok} -> {ok, Pid};
                {Ref, {error, StartErr}} -> {error, StartErr}
            after 5000 ->
                {error, start_timeout}
            end
    end.

stop(Pid) when is_pid(Pid) ->
    Ref = make_ref(),
    Pid ! {stop, self(), Ref},
    receive
        {Ref, ok} -> ok
    after 2000 ->
        ok
    end.

owner_stats(Pid) when is_pid(Pid) ->
    Ref = make_ref(),
    Pid ! {stats, self(), Ref},
    receive
        {Ref, Stats} -> {ok, Stats}
    after 2000 ->
        {error, timeout}
    end.

call_json(Pid, OpBin, PayloadMap, TimeoutMs) ->
    call(Pid, maps:merge(#{<<"op">> => OpBin}, PayloadMap), TimeoutMs).

call(Pid, ReqMap, TimeoutMs) when is_pid(Pid), is_map(ReqMap), is_integer(TimeoutMs) ->
    Ref = make_ref(),
    Pid ! {call, ReqMap, TimeoutMs, self(), Ref},
    receive
        {Ref, Reply} -> Reply
    after TimeoutMs + 2000 ->
        {error, outcome_unknown}
    end.

resolve_helper_path() ->
    case resolve_helper_path_with_dir() of
        {error, Reason} -> {error, Reason};
        {Path, _Dir} -> Path
    end.

resolve_helper_path_with_dir() ->
    case os:getenv("MONOID_PION_HELPER") of
        false -> extract_embedded_helper();
        "" -> extract_embedded_helper();
        EnvPath ->
            case filelib:is_file(EnvPath) of
                true -> {EnvPath, undefined};
                false -> {error, {helper_not_found, EnvPath}}
            end
    end.

extract_embedded_helper() ->
    Candidates = [
        case code:priv_dir(monoid_server) of
            {error, _} -> "/__beamrt__/lib/monoid_server/priv/pion_helper";
            Priv when is_list(Priv) -> filename:join(Priv, "pion_helper")
        end,
        "/__beamrt__/lib/monoid_server/priv/pion_helper"
    ],
    case find_readable(Candidates) of
        {ok, Bytes} ->
            BaseTmp = case os:getenv("TMPDIR") of
                false -> "/tmp";
                "" -> "/tmp";
                T -> T
            end,
            Dir = make_private_tmpdir(BaseTmp, 16),
            Target = filename:join(Dir, "pion_helper"),
            ok = prim_file:write_file(Target, Bytes),
            ok = prim_file:write_file_info(Target, #file_info{mode = 8#700}),
            {Target, Dir};
        error ->
            {error, embedded_helper_missing}
    end.

make_private_tmpdir(BaseTmp, Retries) ->
    make_private_tmpdir_with(BaseTmp, Retries, fun() ->
        Tag = erlang:phash2({node(), self(), erlang:system_time(nanosecond), erlang:unique_integer([positive])}, 16#ffffffff),
        RandHex = lists:flatten(io_lib:format("~8.16.0b_~b", [Tag, erlang:unique_integer([positive])])),
        "monoid_pion_" ++ RandHex
    end).

make_private_tmpdir_with(_BaseTmp, 0, _GenFun) ->
    erlang:error(tmpdir_exhausted);
make_private_tmpdir_with(BaseTmp, Retries, GenFun) ->
    Dir = filename:join(BaseTmp, GenFun()),
    case prim_file:make_dir(Dir) of
        ok ->
            ok = prim_file:write_file_info(Dir, #file_info{mode = 8#700}),
            Dir;
        {error, eexist} ->
            make_private_tmpdir_with(BaseTmp, Retries - 1, GenFun);
        {error, Reason} ->
            erlang:error({tmpdir_failed, Reason})
    end.

find_readable([]) -> error;
find_readable([Path | Rest]) ->
    case prim_file:read_file(Path) of
        {ok, Bytes} when byte_size(Bytes) > 0 -> {ok, Bytes};
        _ -> find_readable(Rest)
    end.

cleanup_extracted(undefined) -> ok;
cleanup_extracted(Dir) ->
    Target = filename:join(Dir, "pion_helper"),
    _ = catch prim_file:delete(Target),
    _ = catch prim_file:del_dir(Dir),
    ok.

ensure_port(#state{port = Port} = S) when is_port(Port) ->
    {ok, S};
ensure_port(#state{exe = Exe, env = Env} = S) ->
    PortOpts = [
        binary,
        {packet, 4},
        exit_status,
        use_stdio,
        {env, Env}
    ],
    try erlang:open_port({spawn_executable, Exe}, PortOpts) of
        Port ->
            OsPid = case erlang:port_info(Port, os_pid) of
                {os_pid, P} -> P;
                _ -> undefined
            end,
            {ok, S#state{port = Port, os_pid = OsPid}}
    catch
        _:Reason ->
            {error, {spawn_failed, Reason}}
    end.

kill_and_close(#state{port = undefined} = S) ->
    S#state{os_pid = undefined};
kill_and_close(#state{port = Port} = S) ->
    %% Re-query live OS PID right before killing rather than trusting cached state.
    LivePid = case (try erlang:port_info(Port, os_pid) catch _:_ -> undefined end) of
        {os_pid, P} -> P;
        _ -> undefined
    end,
    if
        is_integer(LivePid), LivePid > 0 ->
            %% Exact child OS PID only; never kill <= 0, never pkill/killall.
            _ = try os:cmd("kill -9 " ++ integer_to_list(LivePid) ++ " 2>/dev/null || true") catch _:_ -> ok end;
        true ->
            ok
    end,
    _ = try erlang:port_close(Port) catch _:_ -> ok end,
    flush_port(Port),
    S#state{port = undefined, os_pid = undefined}.

flush_port(Port) ->
    receive
        {Port, _} -> flush_port(Port)
    after 0 ->
        ok
    end.

loop(S) ->
    receive
        {stats, From, Ref} ->
            From ! {Ref, #{
                stale_dropped => S#state.stale_dropped,
                restarts => S#state.restarts,
                port_alive => is_port(S#state.port),
                os_pid => S#state.os_pid
            }},
            loop(S);
        {stop, From, Ref} ->
            S1 = kill_and_close(S),
            cleanup_extracted(S1#state.extracted_dir),
            From ! {Ref, ok};
        {call, ReqMap, TimeoutMs, CallerPid, CallerRef} ->
            case S#state.pending of
                undefined ->
                    case ensure_port(S) of
                        {error, Reason} ->
                            CallerPid ! {CallerRef, {error, {service_unavailable, Reason}}},
                            loop(S);
                        {ok, S1} ->
                            Id = S1#state.next_id,
                            IdBin = integer_to_binary(Id),
                            Body = iolist_to_binary(json:encode(ReqMap#{<<"id">> => IdBin})),
                            case (catch erlang:port_command(S1#state.port, Body)) of
                                true ->
                                    Tref = erlang:send_after(TimeoutMs, self(), {req_timeout, Id}),
                                    loop(S1#state{
                                        next_id = Id + 1,
                                        pending = {Id, Tref, {CallerPid, CallerRef}}
                                    });
                                _ ->
                                    S2 = kill_and_close(S1),
                                    CallerPid ! {CallerRef, {error, port_closed}},
                                    loop(S2#state{restarts = S2#state.restarts + 1})
                            end
                    end;
                _Busy ->
                    %% Honest unaccepted overload signal (mapped to 503 Retry-After).
                    CallerPid ! {CallerRef, {error, service_unavailable}},
                    loop(S)
            end;
        {Port, {data, Frame}} when Port =:= S#state.port ->
            handle_frame(S, Frame);
        {Port, {exit_status, _Status}} when Port =:= S#state.port ->
            %% An in-flight request whose child exited after send has an unknown outcome.
            S1 = fail_pending(S, {error, outcome_unknown}),
            loop(S1#state{port = undefined, os_pid = undefined, restarts = S1#state.restarts + 1});
        {req_timeout, Id} ->
            case S#state.pending of
                {Id, _Tref, {CallerPid, CallerRef}} ->
                    S1 = kill_and_close(S),
                    CallerPid ! {CallerRef, {error, outcome_unknown}},
                    loop(S1#state{pending = undefined, restarts = S1#state.restarts + 1});
                _ ->
                    loop(S)
            end;
        _Other ->
            loop(S)
    end.

handle_frame(S, Frame) ->
    case (catch json:decode(Frame)) of
        #{<<"id">> := RespId} = Decoded ->
            case S#state.pending of
                {ExpectedId, Tref, {CallerPid, CallerRef}} ->
                    ExpectedBin = integer_to_binary(ExpectedId),
                    case RespId =:= ExpectedBin of
                        true ->
                            _ = erlang:cancel_timer(Tref),
                            Reply = case maps:get(<<"ok">>, Decoded, false) of
                                true -> {ok, maps:get(<<"result">>, Decoded, #{})};
                                false -> {error, {helper_error, maps:get(<<"error">>, Decoded, <<"unknown">>)}}
                            end,
                            CallerPid ! {CallerRef, Reply},
                            loop(S#state{pending = undefined});
                        false ->
                            %% Stale or mismatched correlation ID: drop and keep waiting for ours!
                            loop(S#state{stale_dropped = S#state.stale_dropped + 1})
                    end;
                undefined ->
                    loop(S#state{stale_dropped = S#state.stale_dropped + 1})
            end;
        _BadJson ->
            %% Truncated/corrupted frame during an in-flight call -> honest outcome_unknown.
            S1 = fail_pending(S, {error, outcome_unknown}),
            S2 = kill_and_close(S1),
            loop(S2#state{restarts = S2#state.restarts + 1})
    end.

fail_pending(#state{pending = undefined} = S, _Reply) ->
    S;
fail_pending(#state{pending = {_Id, Tref, {CallerPid, CallerRef}}} = S, Reply) ->
    _ = erlang:cancel_timer(Tref),
    CallerPid ! {CallerRef, Reply},
    S#state{pending = undefined}.
