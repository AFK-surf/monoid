-module(dual_runtime_test).
-export([main/1, run/0]).

%% Runs identical compiled `.beam` logic on OTP 29 and `beamc` and emits a
%% deterministic vector line so callers assert byte-for-byte equality.

main(_Args) ->
    run(),
    halt(0).

run() ->
    %% 1. Opaque scope checks
    {ok, Actor} = monoid_server@auth:authenticated_actor(<<"u1">>),
    {ok, Scope} = monoid_server@auth:enter_org(Actor, <<"org_vec">>),
    OrgId = monoid_server@auth:org_id(Scope),
    {error, <<"org_not_found">>} = monoid_server@auth:enter_org(Actor, <<"bad">>),

    %% 2. Single-source-of-truth ops & route matching
    Ops = monoid_server@ops:all_ops(),
    OpCount = length(Ops),
    {some, {matched_op, {op_spec, MatchId, _, _, _, _, _, _, _}, _}} =
        monoid_server@ops:match_route(<<"GET">>, <<"/v1/orgs/org_vec/teams">>),

    %% 3. IAM perm scopes & path_end
    PathEnd = monoid_iam_ffi:path_end(<<"/t1/t2/">>),
    Perms = monoid_iam_ffi:org_perms(),
    PermCount = length(Perms),

    %% 4. Pion helper over Erlang Port (real compiled pion/rules + sched_core)
    {ok, PortPid} = monoid_port_ffi:start_link(#{}),
    {ok, #{<<"hex">> := Sha}} = monoid_port_ffi:call_json(PortPid, <<"sha256">>, #{<<"data">> => <<"abc">>}, 3000),
    {ok, #{<<"canonical">> := Canon}} = monoid_port_ffi:call_json(PortPid, <<"lock_canonical">>, #{<<"value">> => #{<<"b">> => 2, <<"a">> => 1}}, 3000),
    {ok, SchedRes} = monoid_port_ffi:call_json(PortPid, <<"sched_validate_policy">>, #{<<"policy">> => #{}}, 3000),
    SchedOk = maps:get(<<"valid">>, SchedRes, maps:get(<<"ok">>, SchedRes, true)),
    ok = monoid_port_ffi:stop(PortPid),

    Vec = iolist_to_binary([
        <<"VECTOR org=">>, OrgId,
        <<" ops=">>, integer_to_binary(OpCount),
        <<" match=">>, MatchId,
        <<" path_end=">>, PathEnd,
        <<" perms=">>, integer_to_binary(PermCount),
        <<" sha=">>, Sha,
        <<" canon=">>, Canon,
        <<" sched=">>, case SchedOk of true -> <<"true">>; _ -> <<"false">> end
    ]),
    erlang:display(Vec),
    Vec.
