-module(monoid_server_app).
-export([
    start_from_env/0,
    start/1,
    stop/1,
    port_of/1,
    ops_json/0,
    openapi_json/0,
    dispatch_handlers/0,
    actual_route_keys/0,
    actual_route_keys/1,
    openapi_route_keys/0,
    enforce_success_status/3,
    main/1,
    handle_http/6
]).

%% Monoid enterprise Org control-plane HTTP runtime.
%% - All routes dispatch strictly through `monoid_server@ops:match_route/2`.
%% - `/__meta/ops` and `/openapi.json` are projected mechanically from `all_ops()`.
%% - Auth and expected `success_status` are enforced uniformly from `OpSpec`
%%   inside `dispatch/9` BEFORE/AFTER any handler executes.
%% - Every `org_scope` request mints an opaque `Actor` + `OrgScope` (and
%%   `WorkspaceScope` for workspace-scoped routes) via `monoid_server@auth` and
%%   calls typed `monoid_server@org_repo` functions.
%% - Production Pion interop runs over the supervised Erlang Port (`monoid_port_ffi`).
%% - PG pool actor only tracks idle handles (zero DB/socket I/O inside the actor).

-record(srv, {
    http :: term(),
    port_pid :: pid(),
    pg_cfg :: map(),
    pool_pid :: pid(),
    insecure_test_auth :: boolean()
}).

main(_Args) ->
    _ = start_from_env(),
    receive
        stop -> ok
    end.

start_from_env() ->
    Host = monoid_sys_ffi:get_env(<<"MONOID_HTTP_HOST">>, <<"127.0.0.1">>),
    Port = binary_to_integer(monoid_sys_ffi:get_env(<<"MONOID_HTTP_PORT">>, <<"8788">>)),
    PgHost = monoid_sys_ffi:get_env(<<"PGHOST">>, <<"127.0.0.1">>),
    PgPort = binary_to_integer(monoid_sys_ffi:get_env(<<"PGPORT">>, <<"5432">>)),
    PgUser = monoid_sys_ffi:get_env(<<"PGUSER">>, <<"postgres">>),
    PgPass = monoid_sys_ffi:get_env(<<"PGPASSWORD">>, <<"">>),
    PgDb = monoid_sys_ffi:get_env(<<"PGDATABASE">>, <<"monoid">>),
    InsecureTestAuth = monoid_sys_ffi:get_env(<<"MONOID_INSECURE_TEST_AUTH">>, <<"0">>) =:= <<"1">>,
    AllowFaults = monoid_sys_ffi:get_env(<<"MONOID_PION_HELPER_ALLOW_FAULTS">>, <<"0">>) =:= <<"1">>,
    {ok, Srv} = start(#{
        host => Host,
        port => Port,
        pg => #{host => PgHost, port => PgPort, user => PgUser, pass => PgPass, db => PgDb},
        insecure_test_auth => InsecureTestAuth,
        allow_faults => AllowFaults
    }),
    ActualPort = port_of(Srv),
    erlang:display({monoid_server_listening, ActualPort}),
    Srv.

is_loopback(<<"127.0.0.1">>) -> true;
is_loopback(<<"::1">>) -> true;
is_loopback(<<"localhost">>) -> true;
is_loopback(_) -> false.

start(Cfg) ->
    Host = maps:get(host, Cfg, <<"127.0.0.1">>),
    Port = maps:get(port, Cfg, 0),
    PgCfg = maps:get(pg, Cfg),
    InsecureTestAuth = maps:get(insecure_test_auth, Cfg, false),
    AllowFaults = maps:get(allow_faults, Cfg, false),
    case InsecureTestAuth of
        true ->
            case is_loopback(Host) of
                false ->
                    erlang:error({insecure_test_auth_non_loopback, Host});
                true ->
                    io:format(standard_error,
                        "WARNING: MONOID_INSECURE_TEST_AUTH=1 enabled on loopback ~s (TEST ONLY)~n",
                        [Host])
            end;
        false ->
            ok
    end,
    PortOpts = case maps:get(helper_exe, Cfg, undefined) of
        undefined -> #{allow_faults => AllowFaults};
        Exe -> #{exe => Exe, allow_faults => AllowFaults}
    end,
    case monoid_port_ffi:start_link(PortOpts) of
        {error, Reason} ->
            {error, {port_start_failed, Reason}};
        {ok, PortPid} ->
            PoolPid = spawn_link(fun() -> pg_pool_loop([]) end),
            Srv0 = #srv{port_pid = PortPid, pg_cfg = PgCfg, pool_pid = PoolPid, insecure_test_auth = InsecureTestAuth},
            Handler = fun(M, P, Q, H, B) -> handle_http(Srv0, M, P, Q, H, B) end,
            case monoid_http_ffi:start(Host, Port, Handler) of
                {ok, Http} ->
                    {ok, Srv0#srv{http = Http}};
                {error, Reason} ->
                    monoid_port_ffi:stop(PortPid),
                    PoolPid ! stop,
                    {error, Reason}
            end
    end.

stop(#srv{http = Http, port_pid = PortPid, pool_pid = PoolPid}) ->
    monoid_http_ffi:stop(Http),
    monoid_port_ffi:stop(PortPid),
    PoolPid ! {stop_and_drain, self()},
    receive
        {pool_stopped, Free} ->
            lists:foreach(fun(C) -> safe_close(C) end, Free),
            ok
    after 2000 ->
        ok
    end,
    ok.

safe_close(Conn) ->
    try monoid_pg_ffi:close(Conn) catch _:_ -> ok end.

port_of(#srv{http = Http}) ->
    monoid_http_ffi:port_of(Http).

%% Pure in-memory PG connection pool registry (strictly zero DB/socket I/O inside this actor).
pg_pool_loop(Free) ->
    receive
        {take, From, Ref} ->
            {Dead, Result, Rest} = take_live(Free, From, []),
            lists:foreach(fun(D) -> async_close(D) end, Dead),
            From ! {Ref, Result},
            pg_pool_loop(Rest);
        {put, C} ->
            case length(Free) < 16 of
                true -> pg_pool_loop([C | Free]);
                false ->
                    async_close(C),
                    pg_pool_loop(Free)
            end;
        {stop_and_drain, From} ->
            Live = lists:filter(fun(C) ->
                case monoid_pg_ffi:set_owner(C, From) of
                    ok -> true;
                    {error, _} -> false
                end
            end, Free),
            From ! {pool_stopped, Live};
        stop ->
            lists:foreach(fun(C) -> async_close(C) end, Free)
    end.

async_close(Conn) ->
    spawn(fun() -> safe_close(Conn) end),
    ok.

take_live([], _From, DeadAcc) ->
    {DeadAcc, empty, []};
take_live([C | Rest], From, DeadAcc) ->
    case monoid_pg_ffi:set_owner(C, From) of
        ok -> {DeadAcc, {ok, C}, Rest};
        {error, _} -> take_live(Rest, From, [C | DeadAcc])
    end.

with_pg(#srv{pg_cfg = PgCfg, pool_pid = PoolPid}, Fun) ->
    Ref = make_ref(),
    PoolPid ! {take, self(), Ref},
    ConnRes = receive
        {Ref, {ok, Existing}} -> {ok, Existing};
        {Ref, empty} ->
            monoid_pg_ffi:connect(
                maps:get(host, PgCfg),
                maps:get(port, PgCfg),
                maps:get(user, PgCfg),
                maps:get(pass, PgCfg),
                maps:get(db, PgCfg)
            )
    after 2000 ->
        {error, pool_timeout}
    end,
    case ConnRes of
        {error, Reason} ->
            io:format(standard_error, "monoid_server_app: PG connect/pool failed: ~p~n", [Reason]),
            {error, {503, <<"service_unavailable">>}};
        {ok, Conn} ->
            try Fun(Conn) of
                {error, {api_error, 503, _, _, _}} = E -> safe_close(Conn), E;
                {error, {api_error, 504, _, _, _}} = E -> safe_close(Conn), E;
                {error, {api_error, 500, _, _, _}} = E -> safe_close(Conn), E;
                {error, {503, _}} = E -> safe_close(Conn), E;
                {error, {504, _}} = E -> safe_close(Conn), E;
                {error, {500, _}} = E -> safe_close(Conn), E;
                Res ->
                    case monoid_pg_ffi:set_owner(Conn, PoolPid) of
                        ok -> PoolPid ! {put, Conn};
                        {error, _} -> safe_close(Conn)
                    end,
                    Res
            catch
                Class:Reason:Stack ->
                    safe_close(Conn),
                    io:format(standard_error, "monoid_server_app: PG handler exception ~p:~p ~p~n", [Class, Reason, Stack]),
                    {error, {500, <<"internal_error">>}}
            end
    end.

%% ── Mechanical Projection from `monoid_server@ops:all_ops()` ────────────

ops_list() ->
    monoid_server@ops:all_ops().

spec_fields({op_spec, Id, Method, Pattern, AuthMode, Perm, ScopeKind, Summary, SuccessStatus}) ->
    {Id, Method, Pattern, AuthMode, Perm, ScopeKind, Summary, SuccessStatus}.

ops_json() ->
    Items = [begin
        {Id, Method, Pattern, AuthMode, Perm, ScopeKind, Summary, SuccessStatus} = spec_fields(S),
        #{
            <<"id">> => Id,
            <<"method">> => Method,
            <<"pattern">> => Pattern,
            <<"auth_mode">> => AuthMode,
            <<"permission">> => Perm,
            <<"scope_kind">> => ScopeKind,
            <<"summary">> => Summary,
            <<"success_status">> => SuccessStatus,
            <<"path_params">> => monoid_server@ops:path_params(Pattern)
        }
    end || S <- ops_list()],
    iolist_to_binary(json:encode(#{<<"ops">> => Items})).

openapi_json() ->
    Paths = lists:foldl(fun(S, Acc) ->
        {Id, Method, Pattern, AuthMode, Perm, ScopeKind, Summary, SuccessStatus} = spec_fields(S),
        OA = monoid_server@ops:openapi_path(Pattern),
        LowerM = string:lowercase(Method),
        Prev = maps:get(OA, Acc, #{}),
        StatusBin = integer_to_binary(SuccessStatus),
        Desc = case SuccessStatus of
            201 -> <<"Created">>;
            _ -> <<"OK">>
        end,
        OpObj0 = #{
            <<"operationId">> => Id,
            <<"summary">> => Summary,
            <<"x-monoid-auth-mode">> => AuthMode,
            <<"x-monoid-permission">> => Perm,
            <<"x-monoid-scope-kind">> => ScopeKind,
            <<"responses">> => #{StatusBin => #{<<"description">> => Desc}}
        },
        OpObj = case monoid_server@ops:path_params(Pattern) of
            [] -> OpObj0;
            ParamNames ->
                ParamObjs = [#{
                    <<"name">> => PName,
                    <<"in">> => <<"path">>,
                    <<"required">> => true,
                    <<"schema">> => #{<<"type">> => <<"string">>}
                } || PName <- ParamNames],
                OpObj0#{<<"parameters">> => ParamObjs}
        end,
        Acc#{OA => Prev#{LowerM => OpObj}}
    end, #{}, ops_list()),
    Doc = #{
        <<"openapi">> => <<"3.1.0">>,
        <<"info">> => #{<<"title">> => <<"Monoid Org Control Plane">>, <<"version">> => <<"1.0.0">>},
        <<"paths">> => Paths
    },
    iolist_to_binary(json:encode(Doc)).

%% Mounted HTTP handler table — REAL dispatch table invoked by `dispatch/9`.
%% Auth and `success_status` are enforced uniformly in `dispatch/9`:
%%   public    -> Fun(Srv, Params, Query, Body, Now)
%%   operator  -> Fun(Srv, OperatorSub, Params, Query, Body, Now)
%%   account   -> Fun(Srv, Actor, Params, Query, Body, Now)
%%   org_scope -> Fun(Srv, OrgScope, Params, Query, Body, Now)
dispatch_handlers() ->
    [
        {<<"healthz">>, <<"GET">>, <<"/healthz">>, <<"public">>, <<"none">>, <<"none">>, 200,
            fun(_Srv, _P, _Q, _B, _N) ->
                json_resp(200, #{<<"ok">> => true, <<"otp_release">> => monoid_sys_ffi:otp_release()})
            end},
        {<<"openapi">>, <<"GET">>, <<"/openapi.json">>, <<"public">>, <<"none">>, <<"none">>, 200,
            fun(_Srv, _P, _Q, _B, _N) ->
                {200, [{<<"content-type">>, <<"application/json">>}], openapi_json()}
            end},
        {<<"meta_ops">>, <<"GET">>, <<"/__meta/ops">>, <<"public">>, <<"none">>, <<"none">>, 200,
            fun(_Srv, _P, _Q, _B, _N) ->
                {200, [{<<"content-type">>, <<"application/json">>}], ops_json()}
            end},

        %% Operator routes
        {<<"admin_orgs_list">>, <<"GET">>, <<"/v1/admin/orgs">>, <<"operator">>, <<"operator">>, <<"global">>, 200,
            fun(Srv, _Op, _P, _Q, _B, _N) ->
                reply_list(<<"orgs">>, with_pg(Srv, fun(C) -> monoid_orgs_ffi:admin_list_orgs(C) end))
            end},
        {<<"admin_orgs_create">>, <<"POST">>, <<"/v1/admin/orgs">>, <<"operator">>, <<"operator">>, <<"global">>, 201,
            fun(Srv, Op, _P, _Q, Body, Now) ->
                with_json(Body, fun(Input) ->
                    reply_res(201, with_pg(Srv, fun(C) -> monoid_orgs_ffi:admin_create_org(C, Op, Input#{<<"_now">> => Now}) end))
                end)
            end},
        {<<"admin_orgs_get">>, <<"GET">>, <<"/v1/admin/orgs/:org">>, <<"operator">>, <<"operator">>, <<"org">>, 200,
            fun(Srv, _Op, Params, _Q, _B, _N) ->
                reply_res(with_pg(Srv, fun(C) -> monoid_orgs_ffi:admin_get_org(C, maps:get(<<"org">>, Params)) end))
            end},
        {<<"admin_orgs_update">>, <<"PATCH">>, <<"/v1/admin/orgs/:org">>, <<"operator">>, <<"operator">>, <<"org">>, 200,
            fun(Srv, _Op, Params, _Q, Body, Now) ->
                with_json(Body, fun(Input) ->
                    reply_res(with_pg(Srv, fun(C) -> monoid_orgs_ffi:admin_update_org(C, maps:get(<<"org">>, Params), Input#{<<"_now">> => Now}) end))
                end)
            end},

        %% Account routes
        {<<"orgs_list">>, <<"GET">>, <<"/v1/orgs">>, <<"account">>, <<"none">>, <<"global">>, 200,
            fun(Srv, Actor, _P, _Q, _B, Now) ->
                Sub = monoid_server@auth:actor_id(Actor),
                reply_list(<<"orgs">>, with_pg(Srv, fun(C) -> monoid_orgs_ffi:orgs_of(C, Sub, Now) end))
            end},

        %% Org-scoped routes (typed `monoid_server@org_repo` taking opaque `OrgScope` / `WorkspaceScope`)
        {<<"org_get">>, <<"GET">>, <<"/v1/orgs/:org">>, <<"org_scope">>, <<"org.read">>, <<"org">>, 200,
            fun(Srv, OrgScope, _P, _Q, _B, Now) ->
                reply_res(with_pg(Srv, fun(C) -> monoid_server@org_repo:get_org(OrgScope, C, Now) end))
            end},
        {<<"org_update">>, <<"PATCH">>, <<"/v1/orgs/:org">>, <<"org_scope">>, <<"org.settings.write">>, <<"org">>, 200,
            fun(Srv, OrgScope, _P, _Q, Body, Now) ->
                with_json(Body, fun(In) -> reply_res(with_pg(Srv, fun(C) -> monoid_server@org_repo:update_org(OrgScope, C, In, Now) end)) end)
            end},
        {<<"teams_list">>, <<"GET">>, <<"/v1/orgs/:org/teams">>, <<"org_scope">>, <<"org.read">>, <<"org">>, 200,
            fun(Srv, OrgScope, _P, _Q, _B, Now) ->
                reply_list(<<"teams">>, with_pg(Srv, fun(C) -> monoid_server@org_repo:org_teams(OrgScope, C, Now) end))
            end},
        {<<"teams_create">>, <<"POST">>, <<"/v1/orgs/:org/teams">>, <<"org_scope">>, <<"people.manage">>, <<"team">>, 201,
            fun(Srv, OrgScope, _P, _Q, Body, Now) ->
                with_json(Body, fun(In) -> reply_res(201, with_pg(Srv, fun(C) -> monoid_server@org_repo:create_team(OrgScope, C, In, Now) end)) end)
            end},
        {<<"teams_update">>, <<"PATCH">>, <<"/v1/orgs/:org/teams/:team">>, <<"org_scope">>, <<"people.manage">>, <<"team">>, 200,
            fun(Srv, OrgScope, Params, _Q, Body, Now) ->
                with_json(Body, fun(In) -> reply_res(with_pg(Srv, fun(C) -> monoid_server@org_repo:update_team(OrgScope, C, maps:get(<<"team">>, Params), In, Now) end)) end)
            end},
        {<<"teams_delete">>, <<"DELETE">>, <<"/v1/orgs/:org/teams/:team">>, <<"org_scope">>, <<"people.manage">>, <<"team">>, 200,
            fun(Srv, OrgScope, Params, _Q, _B, Now) ->
                reply_res(with_pg(Srv, fun(C) -> monoid_server@org_repo:delete_team(OrgScope, C, maps:get(<<"team">>, Params), Now) end))
            end},
        {<<"team_member_add">>, <<"PUT">>, <<"/v1/orgs/:org/teams/:team/members/:sub">>, <<"org_scope">>, <<"people.manage">>, <<"team">>, 200,
            fun(Srv, OrgScope, Params, _Q, _B, Now) ->
                reply_res(with_pg(Srv, fun(C) -> monoid_server@org_repo:set_team_member(OrgScope, C, maps:get(<<"team">>, Params), maps:get(<<"sub">>, Params), true, Now) end))
            end},
        {<<"team_member_remove">>, <<"DELETE">>, <<"/v1/orgs/:org/teams/:team/members/:sub">>, <<"org_scope">>, <<"people.manage">>, <<"team">>, 200,
            fun(Srv, OrgScope, Params, _Q, _B, Now) ->
                reply_res(with_pg(Srv, fun(C) -> monoid_server@org_repo:set_team_member(OrgScope, C, maps:get(<<"team">>, Params), maps:get(<<"sub">>, Params), false, Now) end))
            end},
        {<<"roles_list">>, <<"GET">>, <<"/v1/orgs/:org/roles">>, <<"org_scope">>, <<"org.read">>, <<"org">>, 200,
            fun(Srv, OrgScope, _P, _Q, _B, Now) ->
                reply_list(<<"roles">>, with_pg(Srv, fun(C) -> monoid_server@org_repo:org_roles(OrgScope, C, Now) end))
            end},
        {<<"roles_create">>, <<"POST">>, <<"/v1/orgs/:org/roles">>, <<"org_scope">>, <<"roles.manage">>, <<"org">>, 201,
            fun(Srv, OrgScope, _P, _Q, Body, Now) ->
                with_json(Body, fun(In) -> reply_res(201, with_pg(Srv, fun(C) -> monoid_server@org_repo:create_role(OrgScope, C, In, Now) end)) end)
            end},
        {<<"roles_update">>, <<"PATCH">>, <<"/v1/orgs/:org/roles/:role">>, <<"org_scope">>, <<"roles.manage">>, <<"org">>, 200,
            fun(Srv, OrgScope, Params, _Q, Body, Now) ->
                with_json(Body, fun(In) -> reply_res(with_pg(Srv, fun(C) -> monoid_server@org_repo:update_role(OrgScope, C, maps:get(<<"role">>, Params), In, Now) end)) end)
            end},
        {<<"roles_delete">>, <<"DELETE">>, <<"/v1/orgs/:org/roles/:role">>, <<"org_scope">>, <<"roles.manage">>, <<"org">>, 200,
            fun(Srv, OrgScope, Params, _Q, _B, Now) ->
                reply_res(with_pg(Srv, fun(C) -> monoid_server@org_repo:delete_role(OrgScope, C, maps:get(<<"role">>, Params), Now) end))
            end},
        {<<"bindings_list">>, <<"GET">>, <<"/v1/orgs/:org/bindings">>, <<"org_scope">>, <<"org.read">>, <<"org">>, 200,
            fun(Srv, OrgScope, _P, _Q, _B, Now) ->
                reply_list(<<"bindings">>, with_pg(Srv, fun(C) -> monoid_server@org_repo:org_bindings(OrgScope, C, Now) end))
            end},
        {<<"bindings_create">>, <<"POST">>, <<"/v1/orgs/:org/bindings">>, <<"org_scope">>, <<"bindings.manage">>, <<"org">>, 201,
            fun(Srv, OrgScope, _P, _Q, Body, Now) ->
                with_json(Body, fun(In) -> reply_res(201, with_pg(Srv, fun(C) -> monoid_server@org_repo:add_binding(OrgScope, C, In, Now) end)) end)
            end},
        {<<"bindings_delete">>, <<"DELETE">>, <<"/v1/orgs/:org/bindings/:binding">>, <<"org_scope">>, <<"bindings.manage">>, <<"org">>, 200,
            fun(Srv, OrgScope, Params, _Q, _B, Now) ->
                reply_res(with_pg(Srv, fun(C) -> monoid_server@org_repo:remove_binding(OrgScope, C, maps:get(<<"binding">>, Params), Now) end))
            end},
        {<<"workspaces_list">>, <<"GET">>, <<"/v1/orgs/:org/workspaces">>, <<"org_scope">>, <<"org.read">>, <<"org">>, 200,
            fun(Srv, OrgScope, _P, _Q, _B, Now) ->
                reply_list(<<"workspaces">>, with_pg(Srv, fun(C) -> monoid_server@org_repo:org_workspaces(OrgScope, C, Now) end))
            end},
        {<<"workspaces_create">>, <<"POST">>, <<"/v1/orgs/:org/workspaces">>, <<"org_scope">>, <<"workspaces.manage">>, <<"team">>, 201,
            fun(Srv, OrgScope, _P, _Q, Body, Now) ->
                with_json(Body, fun(In) -> reply_res(201, with_pg(Srv, fun(C) -> monoid_server@org_repo:create_workspace(OrgScope, C, In, Now) end)) end)
            end},
        {<<"workspaces_update">>, <<"PATCH">>, <<"/v1/orgs/:org/workspaces/:ws">>, <<"org_scope">>, <<"workspaces.manage">>, <<"workspace">>, 200,
            ws_fn(fun(Srv, WsScope, _P, _Q, Body, Now) ->
                with_json(Body, fun(In) -> reply_res(with_pg(Srv, fun(C) -> monoid_server@org_repo:update_workspace(WsScope, C, In, Now) end)) end)
            end)},
        {<<"workspaces_delete">>, <<"DELETE">>, <<"/v1/orgs/:org/workspaces/:ws">>, <<"org_scope">>, <<"workspaces.manage">>, <<"workspace">>, 200,
            ws_fn(fun(Srv, WsScope, _P, _Q, _B, Now) ->
                reply_res(with_pg(Srv, fun(C) -> monoid_server@org_repo:delete_workspace(WsScope, C, Now) end))
            end)},
        {<<"ws_access_list">>, <<"GET">>, <<"/v1/orgs/:org/workspaces/:ws/access">>, <<"org_scope">>, <<"org.read">>, <<"workspace">>, 200,
            ws_fn(fun(Srv, WsScope, _P, _Q, _B, Now) ->
                reply_list(<<"rules">>, with_pg(Srv, fun(C) -> monoid_server@org_repo:access_rules(WsScope, C, Now) end))
            end)},
        {<<"ws_access_add">>, <<"POST">>, <<"/v1/orgs/:org/workspaces/:ws/access">>, <<"org_scope">>, <<"workspaces.manage">>, <<"workspace">>, 201,
            ws_fn(fun(Srv, WsScope, _P, _Q, Body, Now) ->
                with_json(Body, fun(In) -> reply_res(201, with_pg(Srv, fun(C) -> monoid_server@org_repo:add_access(WsScope, C, In, Now) end)) end)
            end)},
        {<<"ws_access_remove">>, <<"DELETE">>, <<"/v1/orgs/:org/workspaces/:ws/access/:rule">>, <<"org_scope">>, <<"workspaces.manage">>, <<"workspace">>, 200,
            ws_fn(fun(Srv, WsScope, Params, _Q, _B, Now) ->
                reply_res(with_pg(Srv, fun(C) -> monoid_server@org_repo:remove_access(WsScope, C, maps:get(<<"rule">>, Params), Now) end))
            end)},
        {<<"members_list">>, <<"GET">>, <<"/v1/orgs/:org/members">>, <<"org_scope">>, <<"org.read">>, <<"org">>, 200,
            fun(Srv, OrgScope, _P, _Q, _B, Now) ->
                reply_list(<<"members">>, with_pg(Srv, fun(C) -> monoid_server@org_repo:org_members(OrgScope, C, Now) end))
            end},
        {<<"members_add">>, <<"POST">>, <<"/v1/orgs/:org/members">>, <<"org_scope">>, <<"people.manage">>, <<"org">>, 200,
            fun(Srv, OrgScope, _P, _Q, Body, Now) ->
                with_json(Body, fun(In) -> reply_res(with_pg(Srv, fun(C) -> monoid_server@org_repo:add_org_members(OrgScope, C, In, Now) end)) end)
            end},
        {<<"members_update">>, <<"PATCH">>, <<"/v1/orgs/:org/members/:sub">>, <<"org_scope">>, <<"people.manage">>, <<"org">>, 200,
            fun(Srv, OrgScope, Params, _Q, Body, Now) ->
                with_json(Body, fun(In) -> reply_res(with_pg(Srv, fun(C) -> monoid_server@org_repo:update_org_member(OrgScope, C, maps:get(<<"sub">>, Params), In, Now) end)) end)
            end},
        {<<"members_offboard">>, <<"POST">>, <<"/v1/orgs/:org/members/:sub/offboard">>, <<"org_scope">>, <<"people.manage">>, <<"org">>, 200,
            fun(Srv, OrgScope, Params, _Q, Body, Now) ->
                with_json(Body, fun(In) -> reply_res(with_pg(Srv, fun(C) -> monoid_server@org_repo:offboard_member(OrgScope, C, maps:get(<<"sub">>, Params), maps:get(<<"mode">>, In, <<"remove">>), Now) end)) end)
            end},
        {<<"pools_list">>, <<"GET">>, <<"/v1/orgs/:org/pools">>, <<"org_scope">>, <<"org.read">>, <<"org">>, 200,
            fun(Srv, OrgScope, _P, _Q, _B, Now) ->
                reply_list(<<"pools">>, with_pg(Srv, fun(C) -> monoid_server@org_repo:org_pools(OrgScope, C, Now) end))
            end},
        {<<"pools_create">>, <<"POST">>, <<"/v1/orgs/:org/pools">>, <<"org_scope">>, <<"infra.manage">>, <<"team">>, 201,
            fun(Srv, OrgScope, _P, _Q, Body, Now) ->
                with_json(Body, fun(In) -> reply_res(201, with_pg(Srv, fun(C) -> monoid_server@org_repo:create_pool(OrgScope, C, In, Now) end)) end)
            end},
        {<<"pools_update">>, <<"PATCH">>, <<"/v1/orgs/:org/pools/:pool">>, <<"org_scope">>, <<"infra.manage">>, <<"pool">>, 200,
            fun(Srv, OrgScope, Params, _Q, Body, Now) ->
                with_json(Body, fun(In) -> reply_res(with_pg(Srv, fun(C) -> monoid_server@org_repo:update_pool(OrgScope, C, maps:get(<<"pool">>, Params), In, Now) end)) end)
            end},
        {<<"pools_delete">>, <<"DELETE">>, <<"/v1/orgs/:org/pools/:pool">>, <<"org_scope">>, <<"infra.manage">>, <<"pool">>, 200,
            fun(Srv, OrgScope, Params, _Q, _B, Now) ->
                reply_res(with_pg(Srv, fun(C) -> monoid_server@org_repo:delete_pool(OrgScope, C, maps:get(<<"pool">>, Params), Now) end))
            end},
        {<<"pool_ws_bind">>, <<"PUT">>, <<"/v1/orgs/:org/pools/:pool/workspaces/:ws">>, <<"org_scope">>, <<"infra.manage">>, <<"pool">>, 200,
            ws_fn(fun(Srv, WsScope, Params, _Q, Body, Now) ->
                with_json(Body, fun(In) -> reply_res(with_pg(Srv, fun(C) -> monoid_server@org_repo:bind_pool(WsScope, C, maps:get(<<"pool">>, Params), In, Now) end)) end)
            end)},
        {<<"pool_ws_unbind">>, <<"DELETE">>, <<"/v1/orgs/:org/pools/:pool/workspaces/:ws">>, <<"org_scope">>, <<"infra.manage">>, <<"pool">>, 200,
            ws_fn(fun(Srv, WsScope, Params, _Q, _B, Now) ->
                reply_res(with_pg(Srv, fun(C) -> monoid_server@org_repo:bind_pool(WsScope, C, maps:get(<<"pool">>, Params), null, Now) end))
            end)},
        {<<"stations_list">>, <<"GET">>, <<"/v1/orgs/:org/stations">>, <<"org_scope">>, <<"org.read">>, <<"org">>, 200,
            fun(Srv, OrgScope, _P, _Q, _B, Now) ->
                reply_list(<<"stations">>, with_pg(Srv, fun(C) -> monoid_server@org_repo:org_stations(OrgScope, C, Now) end))
            end},
        {<<"stations_enroll">>, <<"POST">>, <<"/v1/orgs/:org/stations/enrollments">>, <<"org_scope">>, <<"infra.manage">>, <<"org">>, 201,
            fun(Srv, OrgScope, _P, _Q, Body, Now) ->
                with_json(Body, fun(In) -> reply_res(201, with_pg(Srv, fun(C) -> monoid_server@org_repo:create_enrollment(OrgScope, C, In, Now) end)) end)
            end},
        {<<"stations_update">>, <<"PATCH">>, <<"/v1/orgs/:org/stations/:station">>, <<"org_scope">>, <<"infra.manage">>, <<"org">>, 200,
            fun(Srv, OrgScope, Params, _Q, Body, Now) ->
                with_json(Body, fun(In) -> reply_res(with_pg(Srv, fun(C) -> monoid_server@org_repo:update_station(OrgScope, C, maps:get(<<"station">>, Params), In, Now) end)) end)
            end},
        {<<"stations_delete">>, <<"DELETE">>, <<"/v1/orgs/:org/stations/:station">>, <<"org_scope">>, <<"infra.manage">>, <<"org">>, 200,
            fun(Srv, OrgScope, Params, _Q, _B, Now) ->
                reply_res(with_pg(Srv, fun(C) -> monoid_server@org_repo:remove_station(OrgScope, C, maps:get(<<"station">>, Params), Now) end))
            end},
        {<<"audit_list">>, <<"GET">>, <<"/v1/orgs/:org/audit">>, <<"org_scope">>, <<"audit.read">>, <<"org">>, 200,
            fun(Srv, OrgScope, _P, Query, _B, Now) ->
                reply_res(with_pg(Srv, fun(C) -> monoid_server@org_repo:audit_list(OrgScope, C, audit_query(Query), Now) end))
            end},
        {<<"audit_export">>, <<"GET">>, <<"/v1/orgs/:org/audit/export">>, <<"org_scope">>, <<"audit.read">>, <<"org">>, 200,
            fun(Srv, OrgScope, _P, Query, _B, Now) ->
                Format = case maps:get(<<"format">>, Query, <<"jsonl">>) of
                    <<"csv">> -> <<"csv">>;
                    _ -> <<"jsonl">>
                end,
                case with_pg(Srv, fun(C) -> monoid_server@org_repo:audit_export(OrgScope, C, audit_query(Query), Format, Now) end) of
                    {ok, #{<<"body">> := ExportBody, <<"truncated">> := Trunc, <<"next_cursor">> := Next}} ->
                        CT = case Format of <<"csv">> -> <<"text/csv; charset=utf-8">>; _ -> <<"application/x-ndjson; charset=utf-8">> end,
                        H0 = [{<<"content-type">>, CT}, {<<"x-truncated">>, case Trunc of true -> <<"true">>; false -> <<"false">> end}],
                        H1 = case Next of null -> H0; _ -> [{<<"x-next-cursor">>, Next} | H0] end,
                        {200, H1, ExportBody};
                    {error, Err} ->
                        err_resp(Err)
                end
            end},
        {<<"pion_verify">>, <<"POST">>, <<"/v1/orgs/:org/pion/verify">>, <<"org_scope">>, <<"org.read">>, <<"org">>, 200,
            fun(Srv, OrgScope, _P, _Q, Body, Now) ->
                with_json(Body, fun(In) ->
                    case with_pg(Srv, fun(C) -> monoid_server@org_repo:verify_org_reader(OrgScope, C, Now) end) of
                        {error, Err} -> err_resp(Err);
                        {ok, true} ->
                            Op = maps:get(<<"op">>, In, <<"lock_canonical">>),
                            call_pion(Srv, Op, In)
                    end
                end)
            end},
        {<<"pion_sched">>, <<"POST">>, <<"/v1/orgs/:org/pion/sched">>, <<"org_scope">>, <<"org.read">>, <<"org">>, 200,
            fun(Srv, OrgScope, _P, _Q, Body, Now) ->
                with_json(Body, fun(In) ->
                    case with_pg(Srv, fun(C) -> monoid_server@org_repo:verify_org_reader(OrgScope, C, Now) end) of
                        {error, Err} -> err_resp(Err);
                        {ok, true} ->
                            Op = maps:get(<<"op">>, In, <<"sched_validate_policy">>),
                            call_pion(Srv, Op, In)
                    end
                end)
            end}
    ].

ws_fn(Inner) ->
    fun(Srv, OrgScope, Params, Query, Body, Now) ->
        RawWs = maps:get(<<"ws">>, Params, <<>>),
        case monoid_server@auth:enter_workspace(OrgScope, RawWs) of
            {error, _} -> json_resp(404, #{<<"error">> => <<"workspace_not_found">>});
            {ok, WsScope} -> Inner(Srv, WsScope, Params, Query, Body, Now)
        end
    end.

actual_route_keys() ->
    actual_route_keys(dispatch_handlers()).

actual_route_keys(Handlers) ->
    [iolist_to_binary([
        Method, <<" ">>, Pattern,
        <<"|">>, AuthMode,
        <<"|">>, Perm,
        <<"|">>, ScopeKind,
        <<"|">>, integer_to_binary(SuccessStatus)
    ]) || {_OpId, Method, Pattern, AuthMode, Perm, ScopeKind, SuccessStatus, _Fun} <- Handlers].

openapi_route_keys() ->
    Doc = json:decode(openapi_json()),
    Paths = maps:get(<<"paths">>, Doc),
    maps:fold(fun(OAPath, MethodsMap, Acc) ->
        Pat = openapi_to_colon(OAPath),
        maps:fold(fun(LowerM, OpObj, Acc2) ->
            Responses = maps:get(<<"responses">>, OpObj),
            StatusKeys = [K || K <- maps:keys(Responses), is_2xx_key(K)],
            StatusKey = case StatusKeys of
                [Single] -> Single;
                _ -> erlang:error({invalid_openapi_responses, OAPath, LowerM, StatusKeys})
            end,
            Key = iolist_to_binary([
                string:uppercase(LowerM), <<" ">>, Pat,
                <<"|">>, maps:get(<<"x-monoid-auth-mode">>, OpObj),
                <<"|">>, maps:get(<<"x-monoid-permission">>, OpObj),
                <<"|">>, maps:get(<<"x-monoid-scope-kind">>, OpObj),
                <<"|">>, StatusKey
            ]),
            [Key | Acc2]
        end, Acc, MethodsMap)
    end, [], Paths).

is_2xx_key(<<"2", _D1, _D2>>) -> true;
is_2xx_key(_) -> false.

openapi_to_colon(Path) ->
    Segs = binary:split(Path, <<"/">>, [global]),
    Mapped = lists:map(fun(S) ->
        case S of
            <<"{", Rest/binary>> when byte_size(Rest) >= 2 ->
                case binary:last(Rest) of
                    $} -> <<":", (binary:part(Rest, 0, byte_size(Rest) - 1))/binary>>;
                    _ -> S
                end;
            _ -> S
        end
    end, Segs),
    iolist_to_binary(lists:join(<<"/">>, Mapped)).

%% ── HTTP Dispatch (uniform AuthMode enforcement) ────────────────────────

handle_http(Srv, Method, Path, QueryBin, Headers, BodyBin) ->
    case monoid_server@ops:match_route(Method, Path) of
        none ->
            json_resp(404, #{<<"error">> => <<"not_found">>});
        {some, {matched_op, Spec, ParamList}} ->
            {OpId, _M, _Pat, AuthMode, _Perm, _ScopeKind, _Sum, SuccessStatus} = spec_fields(Spec),
            Params = maps:from_list(ParamList),
            Query = parse_query(QueryBin),
            Now = resolve_now(Srv, Headers),
            dispatch(Srv, OpId, AuthMode, SuccessStatus, Params, Query, Headers, BodyBin, Now)
    end.

dispatch(Srv, OpId, AuthMode, SuccessStatus, Params, Query, Headers, Body, Now) ->
    case find_handler(dispatch_handlers(), OpId, AuthMode, SuccessStatus) of
        none ->
            json_resp(404, #{<<"error">> => <<"not_found">>});
        {ok, HandlerFun} ->
            Resp = case AuthMode of
                <<"public">> ->
                    HandlerFun(Srv, Params, Query, Body, Now);
                <<"operator">> ->
                    case auth_operator(Srv, Headers) of
                        {error, Err} -> err_resp(Err);
                        {ok, OpSub} -> HandlerFun(Srv, OpSub, Params, Query, Body, Now)
                    end;
                <<"account">> ->
                    case auth_actor(Srv, Headers) of
                        {error, Err} -> err_resp(Err);
                        {ok, Actor} -> HandlerFun(Srv, Actor, Params, Query, Body, Now)
                    end;
                <<"org_scope">> ->
                    case auth_actor(Srv, Headers) of
                        {error, Err} -> err_resp(Err);
                        {ok, Actor} ->
                            RawOrg = maps:get(<<"org">>, Params, <<>>),
                            case monoid_server@auth:enter_org(Actor, RawOrg) of
                                {error, _} ->
                                    json_resp(404, #{<<"error">> => <<"org_not_found">>});
                                {ok, OrgScope} ->
                                    HandlerFun(Srv, OrgScope, Params, Query, Body, Now)
                            end
                    end;
                _Unknown ->
                    err_resp({500, <<"internal_error">>})
            end,
            enforce_success_status(OpId, SuccessStatus, Resp)
    end.

find_handler([], _OpId, _AuthMode, _SuccessStatus) ->
    none;
find_handler([{OpId, _M, _Pat, AuthMode, _Perm, _Scope, SuccessStatus, Fun} | _Rest], OpId, AuthMode, SuccessStatus) ->
    {ok, Fun};
find_handler([_ | Rest], OpId, AuthMode, SuccessStatus) ->
    find_handler(Rest, OpId, AuthMode, SuccessStatus).

enforce_success_status(OpId, ExpectedStatus, {ActualStatus, _Headers, _Body} = Resp)
  when is_integer(ActualStatus), ActualStatus >= 200, ActualStatus < 300 ->
    case ActualStatus =:= ExpectedStatus of
        true -> Resp;
        false ->
            io:format(standard_error,
                "monoid_server_app: status drift on ~s: expected ~B, got ~B~n",
                [OpId, ExpectedStatus, ActualStatus]),
            err_resp({500, <<"internal_error">>})
    end;
enforce_success_status(_OpId, _ExpectedStatus, Resp) ->
    Resp.

call_pion(#srv{port_pid = PortPid}, Op, In) ->
    Allowed = [<<"ping">>, <<"sha256">>, <<"lock_canonical">>, <<"sched_validate_policy">>],
    case lists:member(Op, Allowed) of
        false -> json_resp(400, #{<<"error">> => <<"invalid_pion_op">>});
        true ->
            case monoid_port_ffi:call_json(PortPid, Op, maps:remove(<<"op">>, In), 3000) of
                {ok, Result} -> json_resp(200, #{<<"ok">> => true, <<"result">> => Result});
                {error, outcome_unknown} -> err_resp({504, <<"outcome_unknown">>});
                {error, service_unavailable} -> err_resp({503, <<"service_unavailable">>});
                {error, {service_unavailable, _}} -> err_resp({503, <<"service_unavailable">>});
                {error, {helper_error, Code}} -> json_resp(400, #{<<"error">> => Code});
                {error, Reason} ->
                    io:format(standard_error, "monoid_server_app: pion port error: ~p~n", [Reason]),
                    err_resp({500, <<"internal_error">>})
            end
    end.

%% ── Auth, Query & Encoding Helpers ──────────────────────────────────────

auth_actor(#srv{insecure_test_auth = true}, Headers) ->
    case maps:get(<<"x-monoid-actor">>, Headers, undefined) of
        undefined -> {error, {401, <<"unauthorized">>}};
        <<>> -> {error, {401, <<"unauthorized">>}};
        Sub ->
            case monoid_server@auth:authenticated_actor(Sub) of
                {ok, Actor} -> {ok, Actor};
                {error, _} -> {error, {401, <<"unauthorized">>}}
            end
    end;
auth_actor(_Srv, _Headers) ->
    {error, {401, <<"unauthorized">>}}.

auth_operator(#srv{insecure_test_auth = true}, Headers) ->
    case maps:get(<<"x-monoid-operator">>, Headers, undefined) of
        undefined -> {error, {401, <<"unauthorized">>}};
        <<>> -> {error, {401, <<"unauthorized">>}};
        Sub -> {ok, Sub}
    end;
auth_operator(_Srv, _Headers) ->
    {error, {401, <<"unauthorized">>}}.

resolve_now(#srv{insecure_test_auth = true}, Headers) ->
    case maps:get(<<"x-monoid-now">>, Headers, undefined) of
        undefined -> monoid_sys_ffi:now_seconds();
        B ->
            try binary_to_integer(B) of
                N when is_integer(N), N > 0 -> N;
                _ -> monoid_sys_ffi:now_seconds()
            catch _:_ ->
                monoid_sys_ffi:now_seconds()
            end
    end;
resolve_now(_Srv, _Headers) ->
    monoid_sys_ffi:now_seconds().

%% Matches `cloud/src/org-api.ts:25,32-33`: strictly `^\d{1,12}$` -> integer;
%% invalid values are dropped/ignored rather than coerced or failing.
audit_query(Query) ->
    Base = maps:without([<<"limit">>, <<"from">>, <<"to">>], Query),
    lists:foldl(fun(K, Acc) ->
        case maps:find(K, Query) of
            error -> Acc;
            {ok, V} when is_binary(V) ->
                case re:run(V, <<"^[0-9]{1,12}$">>) of
                    {match, _} -> Acc#{K => binary_to_integer(V)};
                    nomatch -> Acc
                end;
            {ok, N} when is_integer(N), N >= 0 -> Acc#{K => N};
            _ -> Acc
        end
    end, Base, [<<"limit">>, <<"from">>, <<"to">>]).

with_json(<<>>, Fun) -> Fun(#{});
with_json(Body, Fun) ->
    case monoid_sys_ffi:json_decode(Body) of
        {ok, Map} when is_map(Map) -> Fun(Map);
        _ -> json_resp(400, #{<<"error">> => <<"invalid_json">>})
    end.

reply_list(Key, {ok, List}) when is_list(List) -> json_resp(200, #{Key => List});
reply_list(_Key, {error, Err}) -> err_resp(Err).

reply_res(Res) -> reply_res(200, Res).
reply_res(Status, {ok, Val}) -> json_resp(Status, Val);
reply_res(_Status, {error, Err}) -> err_resp(Err).

err_resp({api_error, Status, Code, _Msg, RetryAfter}) ->
    case Status of
        503 ->
            RA = case RetryAfter > 0 of true -> RetryAfter; false -> 1 end,
            {503, [{<<"content-type">>, <<"application/json">>}, {<<"retry-after">>, integer_to_binary(RA)}],
                iolist_to_binary(json:encode(#{<<"error">> => Code}))};
        504 ->
            json_resp(504, #{<<"error">> => <<"outcome_unknown">>});
        500 ->
            json_resp(500, #{<<"error">> => <<"internal_error">>});
        _ ->
            json_resp(Status, #{<<"error">> => Code})
    end;
err_resp({503, Code}) ->
    {503, [{<<"content-type">>, <<"application/json">>}, {<<"retry-after">>, <<"1">>}],
        iolist_to_binary(json:encode(#{<<"error">> => Code}))};
err_resp({504, _}) ->
    json_resp(504, #{<<"error">> => <<"outcome_unknown">>});
err_resp({500, _}) ->
    json_resp(500, #{<<"error">> => <<"internal_error">>});
err_resp({Status, Code}) ->
    json_resp(Status, #{<<"error">> => Code}).

json_resp(Status, Term) ->
    {Status, [{<<"content-type">>, <<"application/json">>}], iolist_to_binary(json:encode(Term))}.

parse_query(<<>>) -> #{};
parse_query(Q) ->
    Parts = binary:split(Q, <<"&">>, [global]),
    lists:foldl(fun(P, Acc) ->
        case binary:split(P, <<"=">>) of
            [K, V] -> Acc#{pct_decode(K) => pct_decode(V)};
            [K] when K =/= <<>> -> Acc#{pct_decode(K) => <<>>};
            _ -> Acc
        end
    end, #{}, Parts).

pct_decode(Bin) ->
    Replaced = binary:replace(Bin, <<"+">>, <<" ">>, [global]),
    pct_loop(Replaced, <<>>).

pct_loop(<<>>, Acc) -> Acc;
pct_loop(<<$%, H1, H2, Rest/binary>>, Acc) ->
    try
        B = list_to_integer([H1, H2], 16),
        pct_loop(Rest, <<Acc/binary, B:8>>)
    catch _:_ ->
        pct_loop(Rest, <<Acc/binary, $%, H1, H2>>)
    end;
pct_loop(<<C, Rest/binary>>, Acc) ->
    pct_loop(Rest, <<Acc/binary, C>>).
