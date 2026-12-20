-module(monoid_unit_checks).
-export([run_all/0, handler_mutation_check/2]).

run_all() ->
    %% UI policy sparse normalization, idempotency, pruning & resolution
    Patch = #{<<"chats_mine_only">> => true, <<"features">> => #{<<"files">> => #{<<"teams">> => [<<"a">>, <<"a">>], <<"users">> => [<<"u">>, <<"u">>], <<"managers">> => true}}},
    {ok, #{next := Next}} = monoid_ui_ffi:validate_org_ui_patch(Patch, null),
    false = maps:is_key(<<"chats_mine_only">>, Next),
    #{<<"features">> := #{<<"files">> := #{<<"teams">> := [<<"a">>], <<"users">> := [<<"u">>], <<"managers">> := true}}} = Next,
    {ok, #{next := Next, teams := [], users := []}} = monoid_ui_ffi:validate_org_ui_patch(Patch, Next),
    Pruned1 = monoid_ui_ffi:policy_without_team(Next, <<"a">>),
    Pruned2 = monoid_ui_ffi:policy_without_users(Pruned1, [<<"u">>]),
    #{<<"features">> := #{<<"files">> := <<"managers">>}} = Pruned2,
    {error, invalid_ui_config} = monoid_ui_ffi:validate_org_ui_patch(#{<<"unknown">> => true}, null),
    %% Resolution
    R1 = monoid_ui_ffi:resolve_ui_config(Next, #{org => true, manager => false, sub => <<"u">>, inherited_teams => []}),
    false = lists:member(<<"files">>, maps:get(<<"hidden">>, R1)),
    true = maps:get(<<"chats_mine_only">>, R1),
    R2 = monoid_ui_ffi:resolve_ui_config(Next, #{org => true, manager => false, sub => <<"other">>, inherited_teams => []}),
    true = lists:member(<<"files">>, maps:get(<<"hidden">>, R2)),

    %% Audit CSV formula-injection escaping & RFC 4180 CRLF quoting
    Rows = [
        #{
            <<"id">> => <<"E1">>,
            <<"created_at">> => 100,
            <<"actor_sub">> => <<"u1">>,
            <<"actor_email">> => <<"lin@example.com">>,
            <<"action">> => <<"org.update">>,
            <<"target_kind">> => <<"org">>,
            <<"target_id">> => <<"org_1">>,
            <<"target_label">> => <<"=cmd,\"q\"\r\nline">>,
            <<"detail">> => <<"{\"a\":1}">>
        },
        #{
            <<"id">> => <<"E2">>,
            <<"created_at">> => 101,
            <<"actor_sub">> => <<"u2">>,
            <<"actor_email">> => <<"alice@example.com">>,
            <<"action">> => <<"org.update">>,
            <<"target_kind">> => <<"org">>,
            <<"target_id">> => <<"org_1">>,
            <<"target_label">> => <<"   +evil">>,
            <<"detail">> => <<"{}">>
        }
    ],
    Csv = monoid_audit_ffi:format_csv(Rows),
    true = binary:match(Csv, <<"\"'=cmd,\"\"q\"\"\r\nline\"">>) =/= nomatch,
    true = binary:match(Csv, <<"'   +evil">>) =/= nomatch,
    Jsonl = monoid_audit_ffi:format_jsonl(Rows),
    [L1, L2] = [L || L <- binary:split(Jsonl, <<"\n">>, [global]), L =/= <<>>],
    <<"E1">> = maps:get(<<"id">>, json:decode(L1)),
    <<"E2">> = maps:get(<<"id">>, json:decode(L2)),

    %% Honest route mutation via external module check
    Ops = monoid_server@ops:all_ops(),
    true = length(Ops) >= 46,
    check_openapi_contracts(),
    true.

check_openapi_contracts() ->
    Doc = json:decode(monoid_server_app:openapi_json()),
    Paths = maps:get(<<"paths">>, Doc),

    %% (a) Every {param} placeholder in every OpenAPI path has a required in:"path" parameter in order,
    %%     and paths without placeholders have no path parameters.
    maps:foreach(fun(OAPath, MethodsMap) ->
        Expected = extract_braced_params(OAPath),
        maps:foreach(fun(_Method, OpObj) ->
            Params = maps:get(<<"parameters">>, OpObj, []),
            case Expected of
                [] ->
                    [] = Params;
                _ ->
                    true = is_list(Params),
                    true = length(Params) =:= length(Expected),
                    ActualNames = lists:map(fun(P) ->
                        <<"path">> = maps:get(<<"in">>, P),
                        true = maps:get(<<"required">>, P),
                        #{<<"type">> := <<"string">>} = maps:get(<<"schema">>, P),
                        maps:get(<<"name">>, P)
                    end, Params),
                    Expected = ActualNames
            end
        end, MethodsMap)
    end, Paths),

    %% (b) Exactly 8 creation routes declare 201 and all other 40 declare 200;
    %%     enforce_success_status fails closed on any 2xx mismatch.
    Status201 = lists:sort(maps:fold(fun(OAPath, MethodsMap, Acc) ->
        maps:fold(fun(M, OpObj, Acc2) ->
            Responses = maps:get(<<"responses">>, OpObj),
            case maps:keys(Responses) of
                [<<"201">>] -> [{string:uppercase(M), OAPath} | Acc2];
                [<<"200">>] -> Acc2
            end
        end, Acc, MethodsMap)
    end, [], Paths)),
    Expected201 = lists:sort([
        {<<"POST">>, <<"/v1/admin/orgs">>},
        {<<"POST">>, <<"/v1/orgs/{org}/bindings">>},
        {<<"POST">>, <<"/v1/orgs/{org}/pools">>},
        {<<"POST">>, <<"/v1/orgs/{org}/roles">>},
        {<<"POST">>, <<"/v1/orgs/{org}/stations/enrollments">>},
        {<<"POST">>, <<"/v1/orgs/{org}/teams">>},
        {<<"POST">>, <<"/v1/orgs/{org}/workspaces">>},
        {<<"POST">>, <<"/v1/orgs/{org}/workspaces/{ws}/access">>}
    ]),
    Expected201 = Status201,
    {201, [], <<"ok">>} = monoid_server_app:enforce_success_status(<<"t">>, 201, {201, [], <<"ok">>}),
    {200, [], <<"ok">>} = monoid_server_app:enforce_success_status(<<"t">>, 200, {200, [], <<"ok">>}),
    {500, _, _} = monoid_server_app:enforce_success_status(<<"t">>, 201, {200, [], <<"drift">>}),
    {500, _, _} = monoid_server_app:enforce_success_status(<<"t">>, 200, {201, [], <<"drift">>}),
    {404, [], <<"nf">>} = monoid_server_app:enforce_success_status(<<"t">>, 201, {404, [], <<"nf">>}),

    %% (c) /healthz summary truthfully describes process liveness only (no DB/Port claim).
    HealthzGet = maps:get(<<"get">>, maps:get(<<"/healthz">>, Paths)),
    HealthzSummary = maps:get(<<"summary">>, HealthzGet),
    <<"Process liveness check">> = HealthzSummary,
    nomatch = binary:match(HealthzSummary, <<"DB">>),
    nomatch = binary:match(HealthzSummary, <<"Port">>),
    MetaDoc = json:decode(monoid_server_app:ops_json()),
    [HealthzMeta] = [O || O <- maps:get(<<"ops">>, MetaDoc), maps:get(<<"id">>, O) =:= <<"healthz">>],
    <<"Process liveness check">> = maps:get(<<"summary">>, HealthzMeta),
    ok.

extract_braced_params(OAPath) ->
    lists:filtermap(fun(Seg) ->
        case Seg of
            <<"{", Rest/binary>> when byte_size(Rest) >= 2 ->
                case binary:last(Rest) of
                    $} -> {true, binary:part(Rest, 0, byte_size(Rest) - 1)};
                    _ -> false
                end;
            _ -> false
        end
    end, binary:split(OAPath, <<"/">>, [global])).

%% Proves `actual_route_keys/0` is non-tautological: removing ANY single mounted
%% handler from `monoid_server_app:dispatch_handlers/0` turns 3-way consistency RED,
%% and mutating any handler's auth_mode or success_status also turns it RED.
handler_mutation_check(Specs, OpenApiKeys) ->
    Handlers = monoid_server_app:dispatch_handlers(),
    true = length(Handlers) =:= length(Specs),
    {ok, _} = monoid_server@ops:check_consistency(monoid_server_app:actual_route_keys(Handlers), Specs, OpenApiKeys),
    lists:foreach(fun(Target) ->
        Reduced = lists:delete(Target, Handlers),
        {error, <<"actual_ops_mismatch">>} =
            monoid_server@ops:check_consistency(monoid_server_app:actual_route_keys(Reduced), Specs, OpenApiKeys)
    end, Handlers),
    [{OpId, M, Pat, Auth, Perm, Scope, Status, Fun} | Rest] = Handlers,
    TamperedAuth = [{OpId, M, Pat, <<"tampered">>, Perm, Scope, Status, Fun} | Rest],
    {error, <<"actual_ops_mismatch">>} =
        monoid_server@ops:check_consistency(monoid_server_app:actual_route_keys(TamperedAuth), Specs, OpenApiKeys),
    TamperedStatus = [{OpId, M, Pat, Auth, Perm, Scope, case Status of 200 -> 201; _ -> 200 end, Fun} | Rest],
    {error, <<"actual_ops_mismatch">>} =
        monoid_server@ops:check_consistency(monoid_server_app:actual_route_keys(TamperedStatus), Specs, OpenApiKeys),
    %% Also confirm unmounted op returns 404 when dispatched directly
    {404, _, _} = monoid_server_app:handle_http(undefined, <<"GET">>, <<"/__definitely_unmounted__">>, <<>>, #{}, <<>>),
    %% Confirm missing embedded helper fails explicitly (no relative "pion_helper" fallback)
    PrevHelper = os:getenv("MONOID_PION_HELPER"),
    try
        true = os:unsetenv("MONOID_PION_HELPER"),
        {error, embedded_helper_missing} = monoid_port_ffi:start_link(#{})
    after
        case PrevHelper of false -> ok; _ -> os:putenv("MONOID_PION_HELPER", PrevHelper) end
    end,
    %% Confirm make_private_tmpdir creates 0700 dirs, retries on eexist, and cleanup_extracted removes them
    ProbeBase = filename:join(os:getenv("TMPDIR", "/tmp"), "monoid_port_mode_probe_" ++ integer_to_list(erlang:unique_integer([positive]))),
    ok = prim_file:make_dir(ProbeBase),
    Colliding = filename:join(ProbeBase, "monoid_pion_collide"),
    ok = prim_file:make_dir(Colliding),
    Counter = atomics:new(1, []),
    Gen = fun() ->
        case atomics:add_get(Counter, 1, 1) of
            1 -> "monoid_pion_collide";
            _ -> "monoid_pion_fresh"
        end
    end,
    try
        D = monoid_port_ffi:make_private_tmpdir_with(ProbeBase, 4, Gen),
        true = D =/= Colliding,
        true = lists:prefix(ProbeBase, D),
        2 = atomics:get(Counter, 1),
        {ok, FI} = file:read_file_info(D),
        %% file_info record element 8 is `mode`
        Mode = element(8, FI) band 8#777,
        8#700 = Mode,
        DummyHelper = filename:join(D, "pion_helper"),
        ok = prim_file:write_file(DummyHelper, <<"x">>),
        ok = monoid_port_ffi:cleanup_extracted(D),
        false = filelib:is_dir(D),
        ok = prim_file:del_dir(Colliding)
    after
        _ = prim_file:del_dir(Colliding),
        _ = prim_file:del_dir(ProbeBase)
    end,
    %% Confirm MONOID_INSECURE_TEST_AUTH refuses non-loopback binds
    Refused = try
        monoid_server_app:start(#{host => <<"0.0.0.0">>, port => 0, pg => #{}, insecure_test_auth => true}),
        false
    catch
        error:{insecure_test_auth_non_loopback, <<"0.0.0.0">>} -> true
    end,
    true = Refused,
    true.
