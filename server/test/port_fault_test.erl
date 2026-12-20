-module(port_fault_test).
-export([run/1]).

%% Tests Erlang Port fault isolation & recovery:
%% 1. Normal call (ping + sha256 + lock_canonical + sched_validate_policy)
%% 2. Stale/mismatched response frame dropped, real reply delivered
%% 3. Child crash (`fault_crash`) -> honest port_exited, automatic restart, next request OK
%% 4. Truncated frame (`fault_truncated`) -> honest error/restart, next request OK
%% 5. Child hang (`fault_hang`) -> honest outcome_unknown, exact PID kill, restart, next request OK

run(HelperPath) ->
    {ok, Pid} = monoid_port_ffi:start_link(#{exe => HelperPath, allow_faults => true}),
    try
        %% 1. Normal calls
        {ok, #{<<"pong">> := true}} = monoid_port_ffi:call_json(Pid, <<"ping">>, #{}, 3000),
        {ok, #{<<"hex">> := <<"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad">>}} =
            monoid_port_ffi:call_json(Pid, <<"sha256">>, #{<<"data">> => <<"abc">>}, 3000),
        {ok, #{<<"canonical">> := <<"{\"a\":1,\"b\":2}">>}} =
            monoid_port_ffi:call_json(Pid, <<"lock_canonical">>, #{<<"value">> => #{<<"b">> => 2, <<"a">> => 1}}, 3000),
        {ok, _} = monoid_port_ffi:call_json(Pid, <<"sched_validate_policy">>, #{<<"policy">> => #{}}, 3000),

        %% 2. Stale/mismatched frame dropped
        {ok, #{<<"recovered">> := true}} = monoid_port_ffi:call_json(Pid, <<"fault_stale">>, #{}, 3000),
        {ok, Stats1} = monoid_port_ffi:owner_stats(Pid),
        true = maps:get(stale_dropped, Stats1) >= 1,
        Pid1 = maps:get(os_pid, Stats1),

        %% 3. Child crash during in-flight call -> honest outcome_unknown -> restart -> next request succeeds
        {error, outcome_unknown} = monoid_port_ffi:call_json(Pid, <<"fault_crash">>, #{}, 3000),
        {ok, #{<<"pong">> := true}} = monoid_port_ffi:call_json(Pid, <<"ping">>, #{}, 3000),
        {ok, Stats2} = monoid_port_ffi:owner_stats(Pid),
        true = maps:get(restarts, Stats2) >= 1,
        Pid2 = maps:get(os_pid, Stats2),
        true = (is_integer(Pid2) andalso Pid2 > 0 andalso Pid2 =/= Pid1),

        %% 4. Truncated frame during in-flight call -> honest outcome_unknown -> restart -> next request succeeds
        {error, outcome_unknown} = monoid_port_ffi:call_json(Pid, <<"fault_truncated">>, #{}, 1500),
        {ok, #{<<"pong">> := true}} = monoid_port_ffi:call_json(Pid, <<"ping">>, #{}, 3000),

        %% 5. Child hang -> honest outcome_unknown -> exact PID kill -> restart -> next request succeeds
        {error, outcome_unknown} = monoid_port_ffi:call_json(Pid, <<"fault_hang">>, #{}, 300),
        {ok, #{<<"pong">> := true}} = monoid_port_ffi:call_json(Pid, <<"ping">>, #{}, 3000),
        {ok, Stats3} = monoid_port_ffi:owner_stats(Pid),
        true = maps:get(restarts, Stats3) >= 3,

        io:format("PORT_FAULT_OK stale_dropped=~p restarts=~p~n", [maps:get(stale_dropped, Stats3), maps:get(restarts, Stats3)]),
        ok
    after
        monoid_port_ffi:stop(Pid)
    end.
