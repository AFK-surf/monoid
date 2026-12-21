-module(monoid_orgs_ffi).
-export([
    admin_create_org/3,
    admin_list_orgs/1,
    admin_get_org/2,
    admin_update_org/3,
    orgs_of/3,
    get_org/4,
    update_org/5,
    org_teams/4,
    create_team/5,
    update_team/6,
    delete_team/5,
    set_team_member/7,
    org_roles/4,
    create_role/5,
    update_role/6,
    delete_role/5,
    org_bindings/4,
    add_binding/5,
    remove_binding/6,
    remove_binding_org/5,
    org_workspaces/4,
    create_org_workspace/5,
    update_org_workspace/6,
    delete_org_workspace/5,
    access_rules/5,
    add_access/6,
    remove_access/6,
    org_members/4,
    add_org_members/5,
    update_org_member/6,
    offboard_member/6,
    org_pools/4,
    create_pool/5,
    update_pool/6,
    delete_pool/5,
    bind_pool/7,
    org_stations/4,
    create_org_enrollment/5,
    enroll_org_station/5,
    update_org_station/6,
    remove_org_station/5,
    audit_list/5,
    audit_export/6,
    sweep_expired_bindings/2,
    credential_limit/4,
    ensure_user/4,
    verify_org_reader/4
]).

%% 1:1 PostgreSQL 17 implementation of `cloud/src/directory/orgs.ts`.
%% Invariants:
%% - No RLS anywhere. Every query is scoped explicitly by `org_id`.
%% - Every mutating transaction locks `orgs` row (`SELECT ... FOR UPDATE`) BEFORE
%%   authorization, quota, CAS, or last-owner checks so concurrent ops on the same
%%   org serialize cleanly while different orgs never block each other.
%% - Business writes and `org_audit` rows commit in the SAME PG transaction.
%% - Missing and cross-tenant unauthorized both return 404.
%% - Honest errors: commit IO drop -> 504 outcome_unknown; PG connect/busy -> 503.

-define(POLICY_MODES, [<<"deny">>, <<"by_workspace">>, <<"allow">>]).

%% ── Error / TX Helpers ──────────────────────────────────────────────────

fail(Status, Code) ->
    throw({api_err, Status, Code}).

run_tx(Conn, Fun) ->
    case monoid_pg_ffi:with_tx(Conn, Fun) of
        {ok, Val} -> {ok, Val};
        {error, {api_err, Status, Code}} -> {error, {Status, Code}};
        {error, {outcome_unknown, _}} -> {error, {504, <<"outcome_unknown">>}};
        {error, {connect_failed, _}} -> {error, {503, <<"service_unavailable">>}};
        {error, {io_error, _}} -> {error, {503, <<"service_unavailable">>}};
        {error, {pg_error, <<"23505">>, _}} -> {error, {409, <<"conflict">>}};
        {error, {pg_error, <<"23503">>, _}} -> {error, {404, <<"not_found">>}};
        {error, {pg_error, <<"40001">>, _}} -> {error, {409, <<"conflict">>}};
        {error, {pg_error, <<"55P03">>, _}} -> {error, {503, <<"service_unavailable">>}};
        {error, {pg_error, Code, Msg}} ->
            io:format(standard_error, "monoid_orgs_ffi: tx pg_error ~s: ~s~n", [Code, Msg]),
            {error, {500, <<"internal_error">>}};
        {error, {internal_exception, Reason}} ->
            io:format(standard_error, "monoid_orgs_ffi: tx internal_exception ~p~n", [Reason]),
            {error, {500, <<"internal_error">>}}
    end.

tx_wrap(Conn, Fun) ->
    run_tx(Conn, fun(C) ->
        try {ok, Fun(C)}
        catch throw:{api_err, Status, Code} -> {error, {api_err, Status, Code}}
        end
    end).

read_wrap(Fun) ->
    try {ok, Fun()}
    catch
        throw:{api_err, Status, Code} -> {error, {Status, Code}};
        error:{badmatch, {error, {io_error, _}}} -> {error, {503, <<"service_unavailable">>}};
        error:{badmatch, {error, {connect_failed, _}}} -> {error, {503, <<"service_unavailable">>}};
        Class:Reason:Stack ->
            io:format(standard_error, "monoid_orgs_ffi: read exception ~p:~p ~p~n", [Class, Reason, Stack]),
            {error, {500, <<"internal_error">>}}
    end.

q(Conn, Sql, Params) ->
    case monoid_pg_ffi:query(Conn, Sql, Params) of
        {ok, Rows} -> Rows;
        {error, {outcome_unknown, _}} -> fail(504, <<"outcome_unknown">>);
        {error, {io_error, _}} -> fail(503, <<"service_unavailable">>);
        {error, {pg_error, <<"23505">>, _}} -> fail(409, <<"conflict">>);
        {error, {pg_error, <<"23503">>, _}} -> fail(404, <<"not_found">>);
        {error, {pg_error, Code, Msg}} ->
            io:format(standard_error, "monoid_orgs_ffi: query pg_error ~s: ~s~n", [Code, Msg]),
            fail(500, <<"internal_error">>)
    end.

q_one(Conn, Sql, Params) ->
    case q(Conn, Sql, Params) of
        [Row | _] -> Row;
        [] -> null
    end.

%% ── Small Value Decoders ────────────────────────────────────────────────

bool_val(<<"t">>) -> true;
bool_val(<<"true">>) -> true;
bool_val(true) -> true;
bool_val(_) -> false.

nullable_bool(null) -> null;
nullable_bool(V) -> bool_val(V).

int_val(null) -> null;
int_val(N) when is_integer(N) -> N;
int_val(B) when is_binary(B) -> binary_to_integer(B).

as_flag(true) -> true;
as_flag(false) -> false;
as_flag(_) -> fail(400, <<"invalid_request">>).

as_nullable_flag(null) -> null;
as_nullable_flag(V) -> as_flag(V).

clean_name(V) when is_binary(V) ->
    Collapsed = re:replace(string:trim(V), <<"\\s+">>, <<" ">>, [global, {return, binary}]),
    case byte_size(Collapsed) > 0 andalso string:length(Collapsed) =< 80 of
        true -> Collapsed;
        false -> fail(400, <<"invalid_name">>)
    end;
clean_name(_) -> fail(400, <<"invalid_name">>).

whole_pos(V) when is_integer(V), V >= 1 -> V;
whole_pos(_) -> fail(400, <<"invalid_limits">>).

policy_of(V) ->
    case lists:member(V, ?POLICY_MODES) of
        true -> V;
        false -> fail(400, <<"invalid_policy">>)
    end.

principal_type(<<"user">>) -> <<"user">>;
principal_type(<<"team">>) -> <<"team">>;
principal_type(_) -> fail(400, <<"invalid_request">>).

id_of(V) when is_binary(V), byte_size(V) > 0, byte_size(V) =< 200 -> V;
id_of(_) -> fail(400, <<"invalid_request">>).

reason_of(undefined) -> <<>>;
reason_of(null) -> <<>>;
reason_of(V) when is_binary(V) -> string:trim(V);
reason_of(_) -> fail(400, <<"invalid_request">>).

emails_of(List) when is_list(List) ->
    Norm = lists:usort([string:lowercase(string:trim(E)) || E <- List, is_binary(E), byte_size(string:trim(E)) > 0]),
    Valid = Norm =/= [] andalso lists:all(fun(E) ->
        re:run(E, <<"^[^\\s@]{1,64}@[^\\s@]{1,190}$">>) =/= nomatch
    end, Norm),
    case Valid of
        true -> Norm;
        false -> fail(400, <<"invalid_email">>)
    end;
emails_of(_) -> fail(400, <<"invalid_email">>).

perms_of(List) when is_list(List), length(List) > 0 ->
    Valid = monoid_iam_ffi:org_perms(),
    case lists:all(fun(P) -> is_binary(P) andalso lists:member(P, Valid) end, List) of
        false -> fail(400, <<"invalid_permissions">>);
        true -> [P || P <- Valid, lists:member(P, List)]
    end;
perms_of(_) -> fail(400, <<"invalid_permissions">>).

scope_kinds_of(undefined, Perms) ->
    Kinds = [K || K <- [<<"org">>, <<"team">>],
        lists:all(fun(P) -> lists:member(K, monoid_iam_ffi:perm_scopes(P)) end, Perms)],
    case Kinds of [] -> fail(400, <<"invalid_scope">>); _ -> Kinds end;
scope_kinds_of(List, Perms) when is_list(List), length(List) > 0 ->
    Valid = lists:all(fun(K) -> K =:= <<"org">> orelse K =:= <<"team">> end, List),
    case Valid of
        false -> fail(400, <<"invalid_scope">>);
        true ->
            Kinds = [K || K <- [<<"org">>, <<"team">>], lists:member(K, List)],
            Bad = lists:any(fun(K) ->
                lists:any(fun(P) -> not lists:member(K, monoid_iam_ffi:perm_scopes(P)) end, Perms)
            end, Kinds),
            case Bad of true -> fail(400, <<"invalid_scope">>); false -> Kinds end
    end;
scope_kinds_of(_, _) -> fail(400, <<"invalid_scope">>).

enc_json(T) -> iolist_to_binary(json:encode(T)).
dec_json(B) when is_binary(B) -> json:decode(B);
dec_json(L) -> L.

%% ── Locking, Auth, & Core Queries ───────────────────────────────────────

lock_org(Conn, OrgId) ->
    case q_one(Conn, <<"SELECT * FROM orgs WHERE id = $1 FOR UPDATE">>, [OrgId]) of
        null -> fail(404, <<"org_not_found">>);
        Row -> Row
    end.

get_org_row(Conn, OrgId) ->
    case q_one(Conn, <<"SELECT * FROM orgs WHERE id = $1">>, [OrgId]) of
        null -> fail(404, <<"org_not_found">>);
        Row -> Row
    end.

org_writable(OrgRow) ->
    case maps:get(<<"status">>, OrgRow) of
        <<"active">> -> ok;
        _ -> fail(403, <<"org_suspended">>)
    end.

ctl_of(Conn, OrgId, Sub, Now) ->
    case monoid_iam_ffi:control_of(Conn, OrgId, Sub, Now) of
        {error, _} -> fail(503, <<"service_unavailable">>);
        null -> fail(404, <<"org_not_found">>);
        Ctl -> Ctl
    end.

reader(Conn, OrgId, Sub, Now) ->
    _ = get_org_row(Conn, OrgId),
    Ctl = ctl_of(Conn, OrgId, Sub, Now),
    case maps:get(any, Ctl) of
        true -> Ctl;
        false -> fail(403, <<"forbidden">>)
    end.

writer(Conn, OrgId, Sub, Now) ->
    OrgRow = lock_org(Conn, OrgId),
    Ctl = ctl_of(Conn, OrgId, Sub, Now),
    case maps:get(any, Ctl) of
        false -> fail(403, <<"forbidden">>);
        true ->
            org_writable(OrgRow),
            {Ctl, OrgRow}
    end.

verify_org_reader(Conn, OrgId, Sub, Now) ->
    read_wrap(fun() ->
        _ = reader(Conn, OrgId, Sub, Now),
        true
    end).

need(Ctl, Perm, Path) ->
    case monoid_iam_ffi:can(Ctl, Perm, Path) of
        true -> ok;
        false -> fail(403, <<"forbidden">>)
    end.

get_team(Conn, OrgId, TeamId) ->
    Id = id_of(TeamId),
    case q_one(Conn, <<"SELECT * FROM org_teams WHERE org_id = $1 AND id = $2">>, [OrgId, Id]) of
        null -> fail(404, <<"team_not_found">>);
        Row -> Row
    end.

get_ws(Conn, OrgId, WsId) ->
    Id = id_of(WsId),
    Sql = <<"SELECT w.*, t.path AS team_path FROM workspaces w
             LEFT JOIN org_teams t ON t.org_id = w.org_id AND t.id = w.team_id
             WHERE w.org_id = $1 AND w.id = $2">>,
    case q_one(Conn, Sql, [OrgId, Id]) of
        null -> fail(404, <<"workspace_not_found">>);
        Row -> Row
    end.

get_pool(Conn, OrgId, PoolId) ->
    Id = id_of(PoolId),
    Sql = <<"SELECT p.*, t.path AS team_path FROM org_pools p
             LEFT JOIN org_teams t ON t.org_id = p.org_id AND t.id = p.team_id
             WHERE p.org_id = $1 AND p.id = $2">>,
    case q_one(Conn, Sql, [OrgId, Id]) of
        null -> fail(404, <<"pool_not_found">>);
        Row -> Row
    end.

mine_of(Conn, Sub) ->
    case q_one(Conn, <<"SELECT email_lower FROM users WHERE sub = $1">>, [Sub]) of
        null -> [Sub];
        Row ->
            Email = maps:get(<<"email_lower">>, Row),
            Rows = q(Conn, <<"SELECT sub FROM users WHERE email_lower = $1">>, [Email]),
            lists:usort([Sub | [maps:get(<<"sub">>, R) || R <- Rows]])
    end.

org_seats(Conn, OrgId, Plus) ->
    PlusLower = [string:lowercase(E) || E <- Plus],
    Sql = <<"SELECT COUNT(*)::integer AS n FROM (
               SELECT u.email_lower AS e FROM org_members om JOIN users u ON u.sub = om.sub WHERE om.org_id = $1 AND om.status = 'active'
               UNION SELECT email FROM org_invited WHERE org_id = $1
               UNION SELECT u.email_lower FROM members m JOIN users u ON u.sub = m.sub WHERE m.org_id = $1
               UNION SELECT lower(x) FROM jsonb_array_elements_text($2::jsonb) AS x
             ) s">>,
    int_val(maps:get(<<"n">>, q_one(Conn, Sql, [OrgId, enc_json(PlusLower)]))).

org_station_count(Conn, OrgId) ->
    Sql = <<"SELECT COUNT(*)::integer AS n FROM (
               SELECT station AS id FROM org_stations WHERE org_id = $1
               UNION SELECT m.station FROM station_members m WHERE m.org_id = $1 AND m.rig IS NULL
             ) s">>,
    int_val(maps:get(<<"n">>, q_one(Conn, Sql, [OrgId]))).

org_rig_count(Conn, OrgId) ->
    Sql = <<"SELECT COUNT(*)::integer AS n FROM station_members WHERE org_id = $1 AND rig = 1 AND access IS DISTINCT FROM 'oneway'">>,
    int_val(maps:get(<<"n">>, q_one(Conn, Sql, [OrgId]))).

keep_an_owner(Conn, OrgId, Now) ->
    case monoid_iam_ffi:control_holders(Conn, OrgId, Now, <<"owner">>) of
        [] -> fail(409, <<"last_org_owner">>);
        _ -> ok
    end.

audit_write(Conn, OrgId, ActorSub, Action, TargetKind, TargetId, TargetLabel, DetailMap, Now) ->
    Email = case q_one(Conn, <<"SELECT email_lower FROM users WHERE sub = $1">>, [ActorSub]) of
        null -> <<>>;
        R -> maps:get(<<"email_lower">>, R)
    end,
    Id = monoid_sys_ffi:new_id(<<"aud_">>),
    Label = case byte_size(TargetLabel) > 200 of true -> binary:part(TargetLabel, 0, 200); false -> TargetLabel end,
    _ = q(Conn,
        <<"INSERT INTO org_audit (org_id, id, created_at, actor_sub, actor_email, action, target_kind, target_id, target_label, detail)
           VALUES ($1, $2, $3::bigint, $4, $5, $6, $7, $8, $9, $10)">>,
        [OrgId, Id, Now, ActorSub, Email, Action, TargetKind, TargetId, Label, enc_json(DetailMap)]),
    ok.

ensure_user(Conn, Sub, Email, Name) ->
    read_wrap(fun() ->
        Lower = string:lowercase(string:trim(Email)),
        Now = monoid_sys_ffi:now_seconds(),
        _ = q(Conn,
            <<"INSERT INTO users (sub, email, email_lower, name, created_at)
               VALUES ($1, $2, $3, $4, $5::bigint)
               ON CONFLICT (sub) DO UPDATE SET email = excluded.email, email_lower = excluded.email_lower, name = excluded.name">>,
            [Sub, Email, Lower, Name, Now]),
        true
    end).

%% ── Authorization Helpers (`#mayBind`, `#guardInherit`, `#guardSelf`) ────

resolve_scope(Conn, OrgId, OrgRow, <<"org">>, Id) ->
    case (Id =:= undefined orelse Id =:= null orelse Id =:= OrgId) of
        true -> #{type => <<"org">>, id => OrgId, path => null, label => maps:get(<<"name">>, OrgRow)};
        false -> fail(400, <<"invalid_scope">>)
    end;
resolve_scope(Conn, OrgId, _OrgRow, <<"team">>, Id) ->
    T = get_team(Conn, OrgId, Id),
    #{type => <<"team">>, id => maps:get(<<"id">>, T), path => maps:get(<<"path">>, T), label => maps:get(<<"name">>, T)};
resolve_scope(Conn, OrgId, _OrgRow, <<"workspace">>, Id) ->
    W = get_ws(Conn, OrgId, Id),
    #{type => <<"workspace">>, id => maps:get(<<"id">>, W), path => maps:get(<<"team_path">>, W, null), label => maps:get(<<"name">>, W)};
resolve_scope(_, _, _, _, _) ->
    fail(400, <<"invalid_scope">>).

scope_of_kept(Conn, OrgId, OrgRow, B) ->
    try resolve_scope(Conn, OrgId, OrgRow, maps:get(<<"scope_type">>, B), maps:get(<<"scope_id">>, B))
    catch throw:{api_err, 404, _} ->
        #{type => maps:get(<<"scope_type">>, B), id => maps:get(<<"scope_id">>, B), path => null, label => maps:get(<<"scope_id">>, B)}
    end.

role_of_kept(Conn, OrgId, B) ->
    RoleId = maps:get(<<"role_id">>, B),
    case monoid_iam_ffi:role_of(Conn, OrgId, RoleId) of
        null -> #{id => RoleId, name => RoleId, description => <<>>, kind => <<"control">>,
                  scopes => [maps:get(<<"scope_type">>, B)], permissions => [], builtin => false};
        R -> R
    end.

grant_label(Role, Scope) ->
    Name = case maps:get(name, Role, <<>>) of
        N when is_binary(N), N =/= <<>> -> N;
        _ -> maps:get(id, Role)
    end,
    case {maps:get(type, Scope), maps:get(label, Scope, <<>>)} of
        {<<"team">>, Label} when is_binary(Label), Label =/= <<>> ->
            <<Name/binary, " (", Label/binary, ")">>;
        _ ->
            Name
    end.

may_bind(Ctl, Role, Scope, PrincipalType, Expires) ->
    RoleId = maps:get(id, Role),
    ScopeType = maps:get(type, Scope),
    ScopePath = maps:get(path, Scope),
    case RoleId =:= <<"owner">> of
        true ->
            case PrincipalType =:= <<"user">> andalso ScopeType =:= <<"org">> andalso (Expires =:= undefined orelse Expires =:= null) of
                false -> fail(400, <<"invalid_role">>);
                true -> ok
            end,
            case maps:get(owner, Ctl) of true -> ok; false -> fail(403, <<"forbidden">>) end;
        false ->
            case lists:member(ScopeType, maps:get(scopes, Role)) of
                false -> fail(400, <<"invalid_scope">>);
                true -> ok
            end,
            Kind = maps:get(kind, Role),
            Perms = maps:get(permissions, Role),
            case Kind =:= <<"control">> andalso lists:any(fun(P) -> not lists:member(ScopeType, monoid_iam_ffi:perm_scopes(P)) end, Perms) of
                true -> fail(400, <<"invalid_scope">>);
                false -> ok
            end,
            Required = case Kind of
                <<"workspace">> -> [<<"workspaces.manage">>];
                _ -> [<<"bindings.manage">> | Perms]
            end,
            lists:foreach(fun(P) -> need(Ctl, P, ScopePath) end, Required),
            case Expires of
                undefined -> ok;
                _ ->
                    Cap = lists:foldl(fun(P, Acc) ->
                        case monoid_iam_ffi:max_expiry(Ctl, P, ScopePath) of
                            infinity -> Acc;
                            undefined -> Acc;
                            N when Acc =:= null -> N;
                            N -> min(Acc, N)
                        end
                    end, null, Required),
                    case Cap =/= null andalso (Expires =:= null orelse Expires > Cap) of
                        true -> fail(400, <<"invalid_expires">>);
                        false -> ok
                    end
            end
    end.

guard_inherit(_Conn, _Ctl, _OrgRow, [], _Gain, _Now) -> ok;
guard_inherit(Conn, Ctl, OrgRow, TeamIds, Gain, Now) ->
    OrgId = maps:get(org, Ctl),
    Sql = <<"SELECT role_id, scope_type, scope_id, principal_type, expires_at
             FROM org_role_bindings
             WHERE org_id = $1 AND scope_type IN ('org', 'team') AND principal_type = 'team'
               AND principal_id IN (SELECT jsonb_array_elements_text($2::jsonb))
               AND (expires_at IS NULL OR expires_at > $3::bigint)">>,
    Rows = q(Conn, Sql, [OrgId, enc_json(TeamIds), Now]),
    lists:foreach(fun(B) ->
        Exp = case Gain of true -> int_val(maps:get(<<"expires_at">>, B)); false -> undefined end,
        may_bind(Ctl, role_of_kept(Conn, OrgId, B), scope_of_kept(Conn, OrgId, OrgRow, B), <<"team">>, Exp)
    end, Rows).

latest_exp([]) -> none;
latest_exp(Rules) ->
    case lists:any(fun(R) -> maps:get(<<"expires_at">>, R) =:= null end, Rules) of
        true -> infinity;
        false -> lists:max([maps:get(<<"expires_at">>, R) || R <- Rules])
    end.

exp_longer(none, _) -> false;
exp_longer(_, infinity) -> false;
exp_longer(_, none) -> true;
exp_longer(infinity, _) -> true;
exp_longer(A, B) -> A > B.

beyond([], _Cap) -> false;
beyond(_Ends, undefined) -> true;
beyond(_Ends, infinity) -> false;
beyond(Ends, Cap) ->
    lists:any(fun(E) -> E =:= null orelse E > Cap end, Ends).

capture_stays(Conn, OrgId, Workspaces, Mine, Now) ->
    lists:foldl(fun(WsId, Acc) ->
        PerSub = lists:foldl(fun(Sub, SAcc) ->
            Rules = monoid_iam_ffi:access_of(Conn, OrgId, WsId, Sub, Now),
            AdminRules = [R || R <- Rules, maps:get(<<"role">>, R) =:= <<"admin">>],
            SAcc#{Sub => #{admin => latest_exp(AdminRules), any => latest_exp(Rules)}}
        end, #{}, lists:usort(Mine)),
        Acc#{WsId => PerSub}
    end, #{}, lists:usort(Workspaces)).

guard_self(Conn, Ctl, Mine, BeforeMap, Now) ->
    OrgId = maps:get(org, Ctl),
    maps:fold(fun(WsId, WasBySub, Acc) ->
        Giving = lists:flatmap(fun(Sub) ->
            Was = maps:get(Sub, WasBySub, #{admin => none, any => none}),
            AfterAll = monoid_iam_ffi:access_of(Conn, OrgId, WsId, Sub, Now),
            AfterAdmin = [R || R <- AfterAll, maps:get(<<"role">>, R) =:= <<"admin">>],
            G1 = case exp_longer(latest_exp(AfterAdmin), maps:get(admin, Was)) of true -> AfterAdmin; false -> [] end,
            G2 = case exp_longer(latest_exp(AfterAll), maps:get(any, Was)) of true -> AfterAll; false -> [] end,
            G1 ++ G2
        end, lists:usort(Mine)),
        case Giving of
            [] -> Acc;
            _ ->
                WsPath = maps:get(<<"team_path">>, get_ws(Conn, OrgId, WsId), null),
                case monoid_iam_ffi:can(Ctl, <<"workspaces.manage">>, WsPath) of
                    false -> fail(403, <<"forbidden">>);
                    true ->
                        Ends = [maps:get(<<"expires_at">>, R) || R <- Giving],
                        Cap = monoid_iam_ffi:max_expiry(Ctl, <<"workspaces.manage">>, WsPath),
                        case beyond(Ends, Cap) of
                            true -> fail(403, <<"forbidden">>);
                            false -> [WsId | Acc]
                        end
                end
        end
    end, [], BeforeMap).

%% ── Projection (`#project`) ─────────────────────────────────────────────

project_ws(Conn, OrgId, WsId, Now) ->
    Want = monoid_iam_ffi:iam_targets(Conn, OrgId, WsId, Now),
    HaveRows = q(Conn, <<"SELECT sub, role, source FROM members WHERE org_id = $1 AND workspace_id = $2">>, [OrgId, WsId]),
    Have = lists:foldl(fun(R, Acc) ->
        Acc#{maps:get(<<"sub">>, R) => {maps:get(<<"role">>, R), maps:get(<<"source">>, R)}}
    end, #{}, HaveRows),
    maps:foreach(fun(Sub, Role) ->
        case maps:get(Sub, Have, undefined) of
            undefined ->
                _ = q(Conn, <<"INSERT INTO members (org_id, workspace_id, sub, role, source, added_at) VALUES ($1, $2, $3, $4, 'iam', $5::bigint)">>,
                    [OrgId, WsId, Sub, Role, Now]);
            {Role, <<"iam">>} -> ok;
            {OldRole, _} ->
                _ = q(Conn, <<"UPDATE members SET role = $1, source = 'iam' WHERE org_id = $2 AND workspace_id = $3 AND sub = $4">>,
                    [Role, OrgId, WsId, Sub]),
                case OldRole =/= Role andalso (OldRole =:= <<"owner">> orelse Role =:= <<"member">>) of
                    true -> record_revocation(Conn, OrgId, WsId, Sub, Now);
                    false -> ok
                end
        end
    end, Want),
    maps:foreach(fun(Sub, {_Role, Source}) ->
        case Source =:= <<"iam">> andalso not maps:is_key(Sub, Want) of
            true ->
                _ = q(Conn, <<"DELETE FROM members WHERE org_id = $1 AND workspace_id = $2 AND sub = $3">>, [OrgId, WsId, Sub]),
                record_revocation(Conn, OrgId, WsId, Sub, Now);
            false -> ok
        end
    end, Have),
    ok.

project_all(Conn, OrgId, Workspaces, Now) ->
    lists:foreach(fun(Ws) -> project_ws(Conn, OrgId, Ws, Now) end, lists:usort(Workspaces)).

record_revocation(Conn, OrgId, WsId, Sub, Now) ->
    _ = q(Conn,
        <<"INSERT INTO org_revocations (org_id, workspace_id, sub, cutoff) VALUES ($1, $2, $3, $4::bigint)
           ON CONFLICT (org_id, workspace_id, sub) DO UPDATE SET cutoff = GREATEST(org_revocations.cutoff, excluded.cutoff)">>,
        [OrgId, WsId, Sub, Now]),
    ok.

drop_guests(Conn, OrgId, OnlyWs, Now) ->
    {WsSql, Params} = case OnlyWs of
        null -> {<<>>, [OrgId]};
        W -> {<<" AND w.id = $2">>, [OrgId, W]}
    end,
    Sql = iolist_to_binary([
        <<"SELECT m.workspace_id, m.sub FROM members m
           JOIN workspaces w ON w.org_id = m.org_id AND w.id = m.workspace_id
           JOIN orgs o ON o.id = w.org_id
           WHERE m.org_id = $1 AND m.source = 'guest'">>,
        WsSql,
        <<" AND NOT (o.guests_policy = 'allow' OR (o.guests_policy = 'by_workspace' AND w.allow_guests_override IS TRUE))">>
    ]),
    Rows = q(Conn, Sql, Params),
    ByWs = lists:foldl(fun(R, Acc) ->
        WId = maps:get(<<"workspace_id">>, R),
        S = maps:get(<<"sub">>, R),
        Acc#{WId => [S | maps:get(WId, Acc, [])]}
    end, #{}, Rows),
    maps:foreach(fun(WsId, Subs) ->
        _ = q(Conn,
            <<"DELETE FROM members WHERE org_id = $1 AND workspace_id = $2 AND sub IN (SELECT jsonb_array_elements_text($3::jsonb))">>,
            [OrgId, WsId, enc_json(Subs)]),
        lists:foreach(fun(S) -> record_revocation(Conn, OrgId, WsId, S, Now) end, Subs),
        unname_users(Conn, OrgId, WsId, Subs)
    end, ByWs),
    ok.

drop_others(Conn, OrgId, TargetSub, Now) ->
    Rows = q(Conn, <<"SELECT workspace_id FROM members WHERE org_id = $1 AND sub = $2 AND source <> 'iam'">>, [OrgId, TargetSub]),
    lists:foreach(fun(R) ->
        WsId = maps:get(<<"workspace_id">>, R),
        _ = q(Conn, <<"DELETE FROM members WHERE org_id = $1 AND workspace_id = $2 AND sub = $3">>, [OrgId, WsId, TargetSub]),
        record_revocation(Conn, OrgId, WsId, TargetSub, Now)
    end, Rows),
    [maps:get(<<"workspace_id">>, R) || R <- Rows].

unname_users(Conn, OrgId, WsId, Subs) ->
    case q_one(Conn, <<"SELECT ui_config FROM workspaces WHERE org_id = $1 AND id = $2 AND ui_config IS NOT NULL">>, [OrgId, WsId]) of
        null -> false;
        Row ->
            Policy = monoid_ui_ffi:parse_ui_policy(maps:get(<<"ui_config">>, Row)),
            case monoid_ui_ffi:policy_without_users(Policy, Subs) of
                unchanged -> false;
                null ->
                    _ = q(Conn, <<"UPDATE workspaces SET ui_config = NULL WHERE org_id = $1 AND id = $2">>, [OrgId, WsId]),
                    true;
                Next ->
                    _ = q(Conn, <<"UPDATE workspaces SET ui_config = $1 WHERE org_id = $2 AND id = $3">>, [enc_json(Next), OrgId, WsId]),
                    true
            end
    end.

%% ── Views ───────────────────────────────────────────────────────────────

org_view(Conn, Row, Ctl) ->
    Id = maps:get(<<"id">>, Row),
    WsCount = int_val(maps:get(<<"n">>, q_one(Conn, <<"SELECT COUNT(*)::integer AS n FROM workspaces WHERE org_id = $1">>, [Id]))),
    Base = #{
        <<"id">> => Id,
        <<"name">> => maps:get(<<"name">>, Row),
        <<"status">> => maps:get(<<"status">>, Row),
        <<"version">> => int_val(maps:get(<<"version">>, Row)),
        <<"max">> => #{
            <<"seats">> => int_val(maps:get(<<"max_seats">>, Row)),
            <<"workspaces">> => int_val(maps:get(<<"max_workspaces">>, Row)),
            <<"stations">> => int_val(maps:get(<<"max_stations">>, Row)),
            <<"rigs">> => int_val(maps:get(<<"max_rigs">>, Row))
        },
        <<"used">> => #{
            <<"seats">> => org_seats(Conn, Id, []),
            <<"workspaces">> => WsCount,
            <<"stations">> => org_station_count(Conn, Id),
            <<"rigs">> => org_rig_count(Conn, Id)
        },
        <<"allow_member_create_ws">> => bool_val(maps:get(<<"allow_member_create_ws">>, Row)),
        <<"allow_byod_station">> => bool_val(maps:get(<<"allow_byod_station">>, Row)),
        <<"guests_policy">> => maps:get(<<"guests_policy">>, Row),
        <<"xshare_policy">> => maps:get(<<"xshare_policy">>, Row),
        <<"created_by">> => maps:get(<<"created_by">>, Row),
        <<"created_at">> => int_val(maps:get(<<"created_at">>, Row))
    },
    case Ctl of
        undefined -> Base;
        _ -> Base#{<<"roles">> => maps:get(roles, Ctl), <<"my_permissions">> => monoid_iam_ffi:permissions_of(Ctl)}
    end.

%% ── Operator Admin Endpoints ────────────────────────────────────────────

admin_create_org(Conn, By, Input) ->
    tx_wrap(Conn, fun(C) ->
        Name = clean_name(maps:get(<<"name">>, Input, undefined)),
        [OwnerEmail] = emails_of([maps:get(<<"owner_email">>, Input, undefined)]),
        MaxSeats = whole_pos(maps:get(<<"max_seats">>, Input, undefined)),
        MaxWs = whole_pos(maps:get(<<"max_workspaces">>, Input, undefined)),
        MaxSt = whole_pos(maps:get(<<"max_stations">>, Input, undefined)),
        MaxRigs = whole_pos(maps:get(<<"max_rigs">>, Input, undefined)),
        Id = case maps:get(<<"id">>, Input, undefined) of
            Custom when is_binary(Custom), byte_size(Custom) > 0 ->
                case binary:match(Custom, <<"org_">>) of
                    {0, 4} -> Custom;
                    _ -> <<"org_", Custom/binary>>
                end;
            _ -> monoid_sys_ffi:new_id(<<"org_">>)
        end,
        Now = maps:get(<<"_now">>, Input, monoid_sys_ffi:now_seconds()),
        _ = q(C, <<"INSERT INTO orgs (id, name, status, max_seats, max_workspaces, max_stations, max_rigs, created_by, created_at)
                    VALUES ($1, $2, 'active', $3::integer, $4::integer, $5::integer, $6::integer, $7, $8::bigint)">>,
            [Id, Name, MaxSeats, MaxWs, MaxSt, MaxRigs, By, Now]),
        Accounts = q(C, <<"SELECT sub FROM users WHERE email_lower = $1">>, [OwnerEmail]),
        case Accounts of
            [] ->
                _ = q(C, <<"INSERT INTO org_invited (org_id, email, initial_role_id, added_by, added_at) VALUES ($1, $2, 'owner', $3, $4::bigint)">>,
                    [Id, OwnerEmail, By, Now]);
            _ ->
                lists:foreach(fun(A) ->
                    Sub = maps:get(<<"sub">>, A),
                    _ = q(C, <<"INSERT INTO org_members (org_id, sub, status, added_by, added_at) VALUES ($1, $2, 'active', $3, $4::bigint)">>,
                        [Id, Sub, By, Now]),
                    Bid = monoid_sys_ffi:new_id(<<"b_">>),
                    _ = q(C, <<"INSERT INTO org_role_bindings (org_id, id, principal_type, principal_id, role_id, scope_type, scope_id, granted_by, created_at)
                                VALUES ($1, $2, 'user', $3, 'owner', 'org', $1, $4, $5::bigint)">>,
                        [Id, Bid, Sub, By, Now])
                end, Accounts)
        end,
        audit_write(C, Id, By, <<"org.create">>, <<"org">>, Id, Name, #{<<"owner_email">> => OwnerEmail}, Now),
        org_view(C, get_org_row(C, Id), undefined)
    end).

admin_list_orgs(Conn) ->
    read_wrap(fun() ->
        Rows = q(Conn, <<"SELECT * FROM orgs ORDER BY created_at DESC, id DESC">>, []),
        [org_view(Conn, R, undefined) || R <- Rows]
    end).

admin_get_org(Conn, OrgId) ->
    read_wrap(fun() ->
        Row = get_org_row(Conn, OrgId),
        Owners1 = q(Conn,
            <<"SELECT g.principal_id AS sub, COALESCE(u.email, '') AS email
               FROM org_role_bindings g LEFT JOIN users u ON u.sub = g.principal_id
               WHERE g.org_id = $1 AND g.role_id = 'owner' AND g.principal_type = 'user'
               ORDER BY g.created_at, g.id">>, [OrgId]),
        Owners2 = q(Conn,
            <<"SELECT NULL::text AS sub, email FROM org_invited WHERE org_id = $1 AND initial_role_id = 'owner' ORDER BY added_at">>, [OrgId]),
        Base = org_view(Conn, Row, undefined),
        Base#{<<"owners">> => Owners1 ++ Owners2}
    end).

admin_update_org(Conn, OrgId, Input) ->
    tx_wrap(Conn, fun(C) ->
        Row = lock_org(C, OrgId),
        check_version(maps:get(<<"expected_version">>, Input, undefined), int_val(maps:get(<<"version">>, Row))),
        Name = case maps:find(<<"name">>, Input) of error -> maps:get(<<"name">>, Row); {ok, V} -> clean_name(V) end,
        Status = case maps:find(<<"status">>, Input) of
            error -> maps:get(<<"status">>, Row);
            {ok, <<"active">>} -> <<"active">>;
            {ok, <<"suspended">>} -> <<"suspended">>;
            {ok, _} -> fail(400, <<"invalid_status">>)
        end,
        MaxSeats = case maps:find(<<"max_seats">>, Input) of error -> int_val(maps:get(<<"max_seats">>, Row)); {ok, MS} -> whole_pos(MS) end,
        MaxWs = case maps:find(<<"max_workspaces">>, Input) of error -> int_val(maps:get(<<"max_workspaces">>, Row)); {ok, MW} -> whole_pos(MW) end,
        MaxSt = case maps:find(<<"max_stations">>, Input) of error -> int_val(maps:get(<<"max_stations">>, Row)); {ok, MST} -> whole_pos(MST) end,
        MaxRigs = case maps:find(<<"max_rigs">>, Input) of error -> int_val(maps:get(<<"max_rigs">>, Row)); {ok, MR} -> whole_pos(MR) end,
        _ = q(C, <<"UPDATE orgs SET name = $1, status = $2, max_seats = $3::integer, max_workspaces = $4::integer,
                    max_stations = $5::integer, max_rigs = $6::integer, version = version + 1 WHERE id = $7">>,
            [Name, Status, MaxSeats, MaxWs, MaxSt, MaxRigs, OrgId]),
        Now = maps:get(<<"_now">>, Input, monoid_sys_ffi:now_seconds()),
        Action = case Status of <<"suspended">> -> <<"org.suspend">>; <<"active">> -> <<"org.resume">> end,
        case maps:get(<<"status">>, Row) =/= Status of
            true -> audit_write(C, OrgId, <<"system">>, Action, <<"org">>, OrgId, Name, #{}, Now);
            false -> ok
        end,
        org_view(C, get_org_row(C, OrgId), undefined)
    end).

check_version(undefined, _Cur) -> ok;
check_version(null, _Cur) -> ok;
check_version(Exp, Cur) when is_integer(Exp), Exp =:= Cur -> ok;
check_version(_, _) -> fail(409, <<"version_conflict">>).

%% ── Org Summary & Settings ──────────────────────────────────────────────

orgs_of(Conn, Sub, Now) ->
    read_wrap(fun() ->
        Rows = q(Conn,
            <<"SELECT o.id, o.name, o.status FROM org_members om JOIN orgs o ON o.id = om.org_id
               WHERE om.sub = $1 AND om.status = 'active' ORDER BY o.created_at">>, [Sub]),
        [begin
            Id = maps:get(<<"id">>, R),
            Roles = case monoid_iam_ffi:control_of(Conn, Id, Sub, Now) of
                {error, _} -> fail(503, <<"service_unavailable">>);
                null -> [];
                C -> maps:get(roles, C)
            end,
            #{<<"id">> => Id, <<"name">> => maps:get(<<"name">>, R), <<"status">> => maps:get(<<"status">>, R), <<"roles">> => Roles}
        end || R <- Rows]
    end).

get_org(Conn, OrgId, Sub, Now) ->
    read_wrap(fun() ->
        Row = get_org_row(Conn, OrgId),
        Ctl = ctl_of(Conn, OrgId, Sub, Now),
        case maps:get(any, Ctl) of
            true -> org_view(Conn, Row, Ctl);
            false -> #{
                <<"id">> => OrgId,
                <<"name">> => maps:get(<<"name">>, Row),
                <<"status">> => maps:get(<<"status">>, Row),
                <<"roles">> => [],
                <<"allow_member_create_ws">> => bool_val(maps:get(<<"allow_member_create_ws">>, Row)),
                <<"my_permissions">> => monoid_iam_ffi:permissions_of(Ctl)
            }
        end
    end).

update_org(Conn, OrgId, Sub, Input, Now) ->
    tx_wrap(Conn, fun(C) ->
        {Ctl, Row} = writer(C, OrgId, Sub, Now),
        need(Ctl, <<"org.settings.write">>, null),
        check_version(maps:get(<<"expected_version">>, Input, undefined), int_val(maps:get(<<"version">>, Row))),
        Name = case maps:find(<<"name">>, Input) of error -> maps:get(<<"name">>, Row); {ok, V} -> clean_name(V) end,
        AllowCreate = case maps:find(<<"allow_member_create_ws">>, Input) of error -> bool_val(maps:get(<<"allow_member_create_ws">>, Row)); {ok, V1} -> as_flag(V1) end,
        AllowByod = case maps:find(<<"allow_byod_station">>, Input) of error -> bool_val(maps:get(<<"allow_byod_station">>, Row)); {ok, V2} -> as_flag(V2) end,
        GuestsPol = case maps:find(<<"guests_policy">>, Input) of error -> maps:get(<<"guests_policy">>, Row); {ok, V3} -> policy_of(V3) end,
        XsharePol = case maps:find(<<"xshare_policy">>, Input) of error -> maps:get(<<"xshare_policy">>, Row); {ok, V4} -> policy_of(V4) end,
        Changed = maps:is_key(<<"name">>, Input) orelse maps:is_key(<<"allow_member_create_ws">>, Input)
            orelse maps:is_key(<<"allow_byod_station">>, Input) orelse maps:is_key(<<"guests_policy">>, Input)
            orelse maps:is_key(<<"xshare_policy">>, Input),
        case Changed of false -> fail(400, <<"invalid_request">>); true -> ok end,
        _ = q(C, <<"UPDATE orgs SET name = $1, allow_member_create_ws = $2, allow_byod_station = $3,
                    guests_policy = $4, xshare_policy = $5, version = version + 1 WHERE id = $6">>,
            [Name, AllowCreate, AllowByod, GuestsPol, XsharePol, OrgId]),
        case maps:is_key(<<"guests_policy">>, Input) of
            true -> drop_guests(C, OrgId, null, Now);
            false -> ok
        end,
        audit_write(C, OrgId, Sub, <<"org.update">>, <<"org">>, OrgId, Name,
            #{<<"name">> => Name, <<"guests_policy">> => GuestsPol, <<"xshare_policy">> => XsharePol}, Now),
        org_view(C, get_org_row(C, OrgId), Ctl)
    end).

%% ── Teams ───────────────────────────────────────────────────────────────

team_views(Conn, OrgId, Now) ->
    Rows = q(Conn,
        <<"SELECT t.id, t.parent_id, t.path, t.depth, t.name, t.manager_sub, t.created_at,
                  (SELECT COUNT(*)::integer FROM org_team_members tm WHERE tm.org_id = t.org_id AND tm.team_id = t.id) AS members,
                  (SELECT COUNT(DISTINCT b.id)::integer FROM org_role_bindings b
                   WHERE b.org_id = t.org_id AND (b.expires_at IS NULL OR b.expires_at > $2::bigint)
                     AND ((b.principal_type = 'team' AND b.principal_id = t.id) OR (b.scope_type = 'team' AND b.scope_id = t.id))) AS bindings
           FROM org_teams t WHERE t.org_id = $1 ORDER BY t.path">>, [OrgId, Now]),
    [#{
        <<"id">> => maps:get(<<"id">>, R),
        <<"parent_id">> => maps:get(<<"parent_id">>, R, null),
        <<"path">> => maps:get(<<"path">>, R),
        <<"depth">> => int_val(maps:get(<<"depth">>, R)),
        <<"name">> => maps:get(<<"name">>, R),
        <<"manager_sub">> => maps:get(<<"manager_sub">>, R, null),
        <<"created_at">> => int_val(maps:get(<<"created_at">>, R)),
        <<"members">> => int_val(maps:get(<<"members">>, R)),
        <<"bindings">> => int_val(maps:get(<<"bindings">>, R))
    } || R <- Rows].

org_teams(Conn, OrgId, Sub, Now) ->
    read_wrap(fun() ->
        _ = reader(Conn, OrgId, Sub, Now),
        team_views(Conn, OrgId, Now)
    end).

create_team(Conn, OrgId, Sub, Input, Now) ->
    tx_wrap(Conn, fun(C) ->
        {Ctl, _} = writer(C, OrgId, Sub, Now),
        Name = clean_name(maps:get(<<"name">>, Input, undefined)),
        Parent = case maps:get(<<"parent_id">>, Input, null) of
            null -> null;
            Pid -> get_team(C, OrgId, Pid)
        end,
        ParentPath = case Parent of null -> null; P -> maps:get(<<"path">>, P) end,
        need(Ctl, <<"people.manage">>, ParentPath),
        Depth = case Parent of null -> 0; P2 -> int_val(maps:get(<<"depth">>, P2)) + 1 end,
        case Depth > monoid_iam_ffi:max_team_depth() of true -> fail(400, <<"team_depth_exceeded">>); false -> ok end,
        Manager = case maps:get(<<"manager_sub">>, Input, null) of
            null -> null;
            MS ->
                case q_one(C, <<"SELECT sub FROM org_members WHERE org_id = $1 AND sub = $2">>, [OrgId, id_of(MS)]) of
                    null -> fail(404, <<"member_not_found">>);
                    MR -> maps:get(<<"sub">>, MR)
                end
        end,
        TeamId = monoid_sys_ffi:new_id(<<"t_">>),
        BasePath = case ParentPath of null -> <<"/">>; BP -> BP end,
        Path = <<BasePath/binary, TeamId/binary, "/">>,
        ParentId = case Parent of null -> null; P3 -> maps:get(<<"id">>, P3) end,
        _ = q(C, <<"INSERT INTO org_teams (org_id, id, parent_id, path, depth, name, manager_sub, created_at)
                    VALUES ($1, $2, $3, $4, $5::integer, $6, $7, $8::bigint)">>,
            [OrgId, TeamId, ParentId, Path, Depth, Name, Manager, Now]),
        audit_write(C, OrgId, Sub, <<"org.team.create">>, <<"team">>, TeamId, Name, #{<<"parent_id">> => ParentId}, Now),
        [View] = [V || V <- team_views(C, OrgId, Now), maps:get(<<"id">>, V) =:= TeamId],
        View
    end).

update_team(Conn, OrgId, Sub, TeamId, Input, Now) ->
    tx_wrap(Conn, fun(C) ->
        {Ctl, OrgRow} = writer(C, OrgId, Sub, Now),
        T = get_team(C, OrgId, TeamId),
        OldPath = maps:get(<<"path">>, T),
        OldParentId = maps:get(<<"parent_id">>, T, null),
        need(Ctl, <<"people.manage">>, OldPath),
        Name = case maps:find(<<"name">>, Input) of error -> maps:get(<<"name">>, T); {ok, NV} -> clean_name(NV) end,
        Manager = case maps:find(<<"manager_sub">>, Input) of
            error -> maps:get(<<"manager_sub">>, T, null);
            {ok, null} -> null;
            {ok, MS} ->
                case q_one(C, <<"SELECT sub FROM org_members WHERE org_id = $1 AND sub = $2">>, [OrgId, id_of(MS)]) of
                    null -> fail(404, <<"member_not_found">>);
                    MR -> maps:get(<<"sub">>, MR)
                end
        end,
        Moving = maps:is_key(<<"parent_id">>, Input) andalso maps:get(<<"parent_id">>, Input) =/= OldParentId,
        case (not maps:is_key(<<"name">>, Input)) andalso (not maps:is_key(<<"manager_sub">>, Input)) andalso (not Moving) of
            true -> fail(400, <<"invalid_request">>);
            false -> ok
        end,
        _ = q(C, <<"UPDATE org_teams SET name = $1, manager_sub = $2 WHERE org_id = $3 AND id = $4">>,
            [Name, Manager, OrgId, TeamId]),
        case Moving of
            false ->
                audit_write(C, OrgId, Sub, <<"org.team.update">>, <<"team">>, TeamId, Name, #{<<"name">> => Name}, Now);
            true ->
                NewParent = case maps:get(<<"parent_id">>, Input) of null -> null; NP -> get_team(C, OrgId, NP) end,
                OldParent = case OldParentId of null -> null; OP -> get_team(C, OrgId, OP) end,
                OldPPath = case OldParent of null -> null; OP2 -> maps:get(<<"path">>, OP2) end,
                NewPPath = case NewParent of null -> null; NP2 -> maps:get(<<"path">>, NP2) end,
                need(Ctl, <<"people.manage">>, OldPPath),
                need(Ctl, <<"people.manage">>, NewPPath),
                case NewPPath =/= null andalso byte_size(NewPPath) >= byte_size(OldPath)
                    andalso binary:part(NewPPath, 0, byte_size(OldPath)) =:= OldPath of
                    true -> fail(409, <<"team_cycle">>);
                    false -> ok
                end,
                NewDepth = case NewParent of null -> 0; NP3 -> int_val(maps:get(<<"depth">>, NP3)) + 1 end,
                DeepRow = q_one(C, <<"SELECT MAX(depth)::integer AS d FROM org_teams WHERE org_id = $1 AND path >= $2 AND path < $3">>,
                    [OrgId, OldPath, monoid_iam_ffi:path_end(OldPath)]),
                Deepest = int_val(maps:get(<<"d">>, DeepRow)),
                OldDepth = int_val(maps:get(<<"depth">>, T)),
                case Deepest - OldDepth + NewDepth > monoid_iam_ffi:max_team_depth() of
                    true -> fail(400, <<"team_depth_exceeded">>);
                    false -> ok
                end,
                HoldsRow = q_one(C,
                    <<"SELECT EXISTS (SELECT 1 FROM workspaces w JOIN org_teams s ON s.org_id = w.org_id AND s.id = w.team_id
                                     WHERE w.org_id = $1 AND s.path >= $2 AND s.path < $3) AS ws,
                              EXISTS (SELECT 1 FROM org_pools p JOIN org_teams s ON s.org_id = p.org_id AND s.id = p.team_id
                                     WHERE p.org_id = $1 AND s.path >= $2 AND s.path < $3) AS pools">>,
                    [OrgId, OldPath, monoid_iam_ffi:path_end(OldPath)]),
                case bool_val(maps:get(<<"ws">>, HoldsRow)) of
                    true -> need(Ctl, <<"workspaces.manage">>, OldPPath), need(Ctl, <<"workspaces.manage">>, NewPPath);
                    false -> ok
                end,
                case bool_val(maps:get(<<"pools">>, HoldsRow)) of
                    true -> need(Ctl, <<"infra.manage">>, OldPPath), need(Ctl, <<"infra.manage">>, NewPPath);
                    false -> ok
                end,
                BeforeLine = [maps:get(<<"id">>, A) || A <- monoid_iam_ffi:lineage(C, OrgId, OldPath), maps:get(<<"id">>, A) =/= TeamId],
                AfterLine = case NewPPath of null -> []; _ -> [maps:get(<<"id">>, A) || A <- monoid_iam_ffi:lineage(C, OrgId, NewPPath)] end,
                Gained = [X || X <- AfterLine, not lists:member(X, BeforeLine)],
                Lost = [X || X <- BeforeLine, not lists:member(X, AfterLine)],
                guard_inherit(C, Ctl, OrgRow, Gained, true, Now),
                guard_inherit(C, Ctl, OrgRow, Lost, false, Now),
                Mine = mine_of(C, Sub),
                Touched = monoid_iam_ffi:workspaces_naming(C, OrgId, Gained ++ Lost, [], null),
                BeforeStays = capture_stays(C, OrgId, Touched, Mine, Now),
                NewParentId = case NewParent of null -> null; NP4 -> maps:get(<<"id">>, NP4) end,
                NewPrefix = case NewPPath of null -> <<"/">>; NP5 -> NP5 end,
                NewPath = <<NewPrefix/binary, TeamId/binary, "/">>,
                Delta = NewDepth - OldDepth,
                _ = q(C, <<"UPDATE org_teams SET parent_id = $1 WHERE org_id = $2 AND id = $3">>, [NewParentId, OrgId, TeamId]),
                _ = q(C, <<"UPDATE org_teams SET path = $1 || substring(path, $2::integer), depth = depth + $3::integer
                            WHERE org_id = $4 AND path >= $5 AND path < $6">>,
                    [NewPath, byte_size(OldPath) + 1, Delta, OrgId, OldPath, monoid_iam_ffi:path_end(OldPath)]),
                _ = guard_self(C, Ctl, Mine, BeforeStays, Now),
                project_all(C, OrgId, Touched, Now),
                case Lost =/= [] of true -> keep_an_owner(C, OrgId, Now); false -> ok end,
                audit_write(C, OrgId, Sub, <<"org.team.move">>, <<"team">>, TeamId, Name,
                    #{<<"parent_id">> => NewParentId, <<"was">> => OldParentId}, Now)
        end,
        [View] = [V || V <- team_views(C, OrgId, Now), maps:get(<<"id">>, V) =:= TeamId],
        View
    end).

delete_team(Conn, OrgId, Sub, TeamId, Now) ->
    tx_wrap(Conn, fun(C) ->
        {Ctl, OrgRow} = writer(C, OrgId, Sub, Now),
        T = get_team(C, OrgId, TeamId),
        ParentPath = case maps:get(<<"parent_id">>, T, null) of
            null -> null;
            PId -> maps:get(<<"path">>, get_team(C, OrgId, PId))
        end,
        need(Ctl, <<"people.manage">>, ParentPath),
        case q_one(C, <<"SELECT 1 AS x FROM org_teams WHERE org_id = $1 AND parent_id = $2">>, [OrgId, TeamId]) of
            null -> ok;
            _ -> fail(409, <<"team_has_children">>)
        end,
        Line = [maps:get(<<"id">>, A) || A <- monoid_iam_ffi:lineage(C, OrgId, maps:get(<<"path">>, T))],
        guard_inherit(C, Ctl, OrgRow, Line, false, Now),
        ScopedBindings = q(C, <<"SELECT role_id, scope_type, scope_id, principal_type FROM org_role_bindings
                                 WHERE org_id = $1 AND scope_type = 'team' AND scope_id = $2">>, [OrgId, TeamId]),
        lists:foreach(fun(B) ->
            may_bind(Ctl, role_of_kept(C, OrgId, B), scope_of_kept(C, OrgId, OrgRow, B), maps:get(<<"principal_type">>, B), undefined)
        end, ScopedBindings),
        Holds = q_one(C, <<"SELECT EXISTS (SELECT 1 FROM workspaces WHERE org_id = $1 AND team_id = $2) AS ws,
                                   EXISTS (SELECT 1 FROM org_pools WHERE org_id = $1 AND team_id = $2) AS pools">>, [OrgId, TeamId]),
        case bool_val(maps:get(<<"ws">>, Holds)) of true -> need(Ctl, <<"workspaces.manage">>, null); false -> ok end,
        case bool_val(maps:get(<<"pools">>, Holds)) of true -> need(Ctl, <<"infra.manage">>, null); false -> ok end,
        Touched = monoid_iam_ffi:workspaces_naming(C, OrgId, Line, [], null),
        %% Remove deleted team from workspace UI configs
        WsConfigs = q(C, <<"SELECT id, ui_config FROM workspaces WHERE org_id = $1 AND ui_config IS NOT NULL">>, [OrgId]),
        lists:foreach(fun(WR) ->
            Policy = monoid_ui_ffi:parse_ui_policy(maps:get(<<"ui_config">>, WR)),
            case monoid_ui_ffi:policy_without_team(Policy, TeamId) of
                unchanged -> ok;
                null -> _ = q(C, <<"UPDATE workspaces SET ui_config = NULL WHERE org_id = $1 AND id = $2">>, [OrgId, maps:get(<<"id">>, WR)]);
                Next -> _ = q(C, <<"UPDATE workspaces SET ui_config = $1 WHERE org_id = $2 AND id = $3">>, [enc_json(Next), OrgId, maps:get(<<"id">>, WR)])
            end
        end, WsConfigs),
        _ = q(C, <<"DELETE FROM org_team_members WHERE org_id = $1 AND team_id = $2">>, [OrgId, TeamId]),
        _ = q(C, <<"DELETE FROM org_role_bindings WHERE org_id = $1 AND ((principal_type = 'team' AND principal_id = $2) OR (scope_type = 'team' AND scope_id = $2))">>, [OrgId, TeamId]),
        _ = q(C, <<"UPDATE workspaces SET team_id = NULL WHERE org_id = $1 AND team_id = $2">>, [OrgId, TeamId]),
        _ = q(C, <<"UPDATE org_pools SET team_id = NULL WHERE org_id = $1 AND team_id = $2">>, [OrgId, TeamId]),
        _ = q(C, <<"DELETE FROM org_teams WHERE org_id = $1 AND id = $2">>, [OrgId, TeamId]),
        keep_an_owner(C, OrgId, Now),
        project_all(C, OrgId, Touched, Now),
        audit_write(C, OrgId, Sub, <<"org.team.delete">>, <<"team">>, TeamId, maps:get(<<"name">>, T), #{}, Now),
        #{<<"deleted">> => true}
    end).

set_team_member(Conn, OrgId, Sub, TeamId, TargetSub, On, Now) ->
    tx_wrap(Conn, fun(C) ->
        {Ctl, OrgRow} = writer(C, OrgId, Sub, Now),
        T = get_team(C, OrgId, TeamId),
        case q_one(C, <<"SELECT 1 AS x FROM org_members WHERE org_id = $1 AND sub = $2">>, [OrgId, TargetSub]) of
            null -> fail(404, <<"member_not_found">>);
            _ -> ok
        end,
        need(Ctl, <<"people.manage">>, maps:get(<<"path">>, T)),
        Line = [maps:get(<<"id">>, A) || A <- monoid_iam_ffi:lineage(C, OrgId, maps:get(<<"path">>, T))],
        guard_inherit(C, Ctl, OrgRow, Line, On, Now),
        Mine = mine_of(C, Sub),
        Touched = monoid_iam_ffi:workspaces_naming(C, OrgId, Line, [], null),
        BeforeStays = case On of true -> capture_stays(C, OrgId, Touched, Mine, Now); false -> undefined end,
        case On of
            true ->
                _ = q(C, <<"INSERT INTO org_team_members (org_id, team_id, sub, added_at) VALUES ($1, $2, $3, $4::bigint) ON CONFLICT DO NOTHING">>,
                    [OrgId, TeamId, TargetSub, Now]),
                _ = guard_self(C, Ctl, Mine, BeforeStays, Now);
            false ->
                _ = q(C, <<"DELETE FROM org_team_members WHERE org_id = $1 AND team_id = $2 AND sub = $3">>, [OrgId, TeamId, TargetSub]),
                keep_an_owner(C, OrgId, Now)
        end,
        project_all(C, OrgId, Touched, Now),
        Action = case On of true -> <<"org.team.member_add">>; false -> <<"org.team.member_remove">> end,
        audit_write(C, OrgId, Sub, Action, <<"team">>, TeamId, maps:get(<<"name">>, T), #{<<"sub">> => TargetSub}, Now),
        [View] = [V || V <- team_views(C, OrgId, Now), maps:get(<<"id">>, V) =:= TeamId],
        View
    end).

%% ── Roles ───────────────────────────────────────────────────────────────

role_view(Role, Row) ->
    #{
        <<"id">> => maps:get(id, Role),
        <<"name">> => maps:get(name, Role),
        <<"description">> => maps:get(description, Role),
        <<"kind">> => maps:get(kind, Role),
        <<"builtin">> => maps:get(builtin, Role),
        <<"scope_kinds">> => maps:get(scopes, Role),
        <<"permissions">> => maps:get(permissions, Role),
        <<"created_by">> => case Row of null -> null; R -> maps:get(<<"created_by">>, R, null) end,
        <<"created_at">> => case Row of null -> null; R2 -> int_val(maps:get(<<"created_at">>, R2, null)) end
    }.

list_roles_internal(Conn, OrgId) ->
    Builtins = [role_view(R, null) || R <- maps:values(monoid_iam_ffi:builtin_roles())],
    OwnRows = q(Conn, <<"SELECT * FROM org_roles WHERE org_id = $1 ORDER BY created_at, id">>, [OrgId]),
    Own = [begin
        R = monoid_iam_ffi:role_of(Conn, OrgId, maps:get(<<"id">>, Row)),
        role_view(R, Row)
    end || Row <- OwnRows],
    Builtins ++ Own.

org_roles(Conn, OrgId, Sub, Now) ->
    read_wrap(fun() ->
        _ = reader(Conn, OrgId, Sub, Now),
        list_roles_internal(Conn, OrgId)
    end).

create_role(Conn, OrgId, Sub, Input, Now) ->
    tx_wrap(Conn, fun(C) ->
        {Ctl, _} = writer(C, OrgId, Sub, Now),
        need(Ctl, <<"roles.manage">>, null),
        Name = clean_name(maps:get(<<"name">>, Input, undefined)),
        Desc = case maps:get(<<"description">>, Input, <<>>) of B when is_binary(B) -> string:trim(B); _ -> fail(400, <<"invalid_request">>) end,
        Perms = perms_of(maps:get(<<"permissions">>, Input, undefined)),
        Scopes = scope_kinds_of(maps:get(<<"scope_kinds">>, Input, undefined), Perms),
        lists:foreach(fun(P) -> need(Ctl, P, null) end, Perms),
        case q_one(C, <<"SELECT 1 AS x FROM org_roles WHERE org_id = $1 AND name = $2">>, [OrgId, Name]) of
            null -> ok;
            _ -> fail(409, <<"name_taken">>)
        end,
        RoleId = monoid_sys_ffi:new_id(<<"r_">>),
        _ = q(C, <<"INSERT INTO org_roles (org_id, id, name, description, scope_kinds_json, permissions_json, created_by, created_at)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8::bigint)">>,
            [OrgId, RoleId, Name, Desc, enc_json(Scopes), enc_json(Perms), Sub, Now]),
        audit_write(C, OrgId, Sub, <<"org.role.create">>, <<"role">>, RoleId, Name, #{<<"permissions">> => Perms, <<"scope_kinds">> => Scopes}, Now),
        [V] = [X || X <- list_roles_internal(C, OrgId), maps:get(<<"id">>, X) =:= RoleId],
        V
    end).

update_role(Conn, OrgId, Sub, RoleId, Input, Now) ->
    tx_wrap(Conn, fun(C) ->
        {Ctl, OrgRow} = writer(C, OrgId, Sub, Now),
        case maps:is_key(RoleId, monoid_iam_ffi:builtin_roles()) of true -> fail(400, <<"builtin_role">>); false -> ok end,
        need(Ctl, <<"roles.manage">>, null),
        Row = case q_one(C, <<"SELECT * FROM org_roles WHERE org_id = $1 AND id = $2">>, [OrgId, RoleId]) of
            null -> fail(404, <<"role_not_found">>);
            R -> R
        end,
        Was = monoid_iam_ffi:role_of(C, OrgId, RoleId),
        Name = case maps:find(<<"name">>, Input) of error -> maps:get(name, Was); {ok, NV} -> clean_name(NV) end,
        Desc = case maps:find(<<"description">>, Input) of
            error -> maps:get(description, Was);
            {ok, DV} when is_binary(DV) -> string:trim(DV);
            _ -> fail(400, <<"invalid_request">>)
        end,
        Perms = case maps:find(<<"permissions">>, Input) of error -> maps:get(permissions, Was); {ok, PV} -> perms_of(PV) end,
        Scopes = case {maps:find(<<"scope_kinds">>, Input), maps:find(<<"permissions">>, Input)} of
            {error, error} -> maps:get(scopes, Was);
            {error, _} -> scope_kinds_of(maps:get(scopes, Was), Perms);
            {{ok, SV}, _} -> scope_kinds_of(SV, Perms)
        end,
        Added = [P || P <- Perms, not lists:member(P, maps:get(permissions, Was))],
        Removed = [P || P <- maps:get(permissions, Was), not lists:member(P, Perms)],
        Rescoped = lists:sort(Scopes) =/= lists:sort(maps:get(scopes, Was)),
        case Added =/= [] orelse Removed =/= [] orelse Rescoped of
            true ->
                lists:foreach(fun(P) -> need(Ctl, P, null) end, Added ++ Removed),
                After = Was#{permissions => Perms, scopes => Scopes},
                Bound = q(C, <<"SELECT role_id, scope_type, scope_id, principal_type, expires_at FROM org_role_bindings WHERE org_id = $1 AND role_id = $2">>, [OrgId, RoleId]),
                lists:foreach(fun(B) ->
                    case lists:member(maps:get(<<"scope_type">>, B), Scopes) of false -> fail(409, <<"role_in_use">>); true -> ok end,
                    Exp = case Added =/= [] of true -> int_val(maps:get(<<"expires_at">>, B)); false -> undefined end,
                    may_bind(Ctl, After, scope_of_kept(C, OrgId, OrgRow, B), maps:get(<<"principal_type">>, B), Exp)
                end, Bound);
            false -> ok
        end,
        case maps:is_key(<<"name">>, Input) andalso q_one(C, <<"SELECT 1 AS x FROM org_roles WHERE org_id = $1 AND name = $2 AND id <> $3">>, [OrgId, Name, RoleId]) =/= null of
            true -> fail(409, <<"name_taken">>);
            false -> ok
        end,
        _ = q(C, <<"UPDATE org_roles SET name = $1, description = $2, permissions_json = $3, scope_kinds_json = $4 WHERE org_id = $5 AND id = $6">>,
            [Name, Desc, enc_json(Perms), enc_json(Scopes), OrgId, RoleId]),
        audit_write(C, OrgId, Sub, <<"org.role.update">>, <<"role">>, RoleId, Name, #{<<"added">> => Added, <<"removed">> => Removed}, Now),
        [V] = [X || X <- list_roles_internal(C, OrgId), maps:get(<<"id">>, X) =:= RoleId],
        V
    end).

delete_role(Conn, OrgId, Sub, RoleId, Now) ->
    tx_wrap(Conn, fun(C) ->
        {Ctl, _} = writer(C, OrgId, Sub, Now),
        case maps:is_key(RoleId, monoid_iam_ffi:builtin_roles()) of true -> fail(400, <<"builtin_role">>); false -> ok end,
        need(Ctl, <<"roles.manage">>, null),
        Row = case q_one(C, <<"SELECT name FROM org_roles WHERE org_id = $1 AND id = $2">>, [OrgId, RoleId]) of
            null -> fail(404, <<"role_not_found">>);
            R -> R
        end,
        case q_one(C, <<"SELECT 1 AS x FROM org_role_bindings WHERE org_id = $1 AND role_id = $2 LIMIT 1">>, [OrgId, RoleId]) of
            null -> ok;
            _ -> fail(409, <<"role_in_use">>)
        end,
        _ = q(C, <<"DELETE FROM org_roles WHERE org_id = $1 AND id = $2">>, [OrgId, RoleId]),
        audit_write(C, OrgId, Sub, <<"org.role.delete">>, <<"role">>, RoleId, maps:get(<<"name">>, Row), #{}, Now),
        #{<<"deleted">> => true}
    end).

%% ── Bindings & Workspace Access Rules ───────────────────────────────────

binding_view(R) ->
    #{
        <<"id">> => maps:get(<<"id">>, R),
        <<"principal_type">> => maps:get(<<"principal_type">>, R),
        <<"principal_id">> => maps:get(<<"principal_id">>, R),
        <<"role_id">> => maps:get(<<"role_id">>, R),
        <<"scope_type">> => maps:get(<<"scope_type">>, R),
        <<"scope_id">> => maps:get(<<"scope_id">>, R),
        <<"granted_by">> => maps:get(<<"granted_by">>, R),
        <<"reason">> => maps:get(<<"reason">>, R, <<>>),
        <<"created_at">> => int_val(maps:get(<<"created_at">>, R)),
        <<"expires_at">> => int_val(maps:get(<<"expires_at">>, R, null))
    }.

org_bindings(Conn, OrgId, Sub, Now) ->
    read_wrap(fun() ->
        Ctl = reader(Conn, OrgId, Sub, Now),
        Auditor = monoid_iam_ffi:can(Ctl, <<"audit.read">>, null),
        Rows = q(Conn,
            <<"SELECT b.*, wt.path AS ws_path FROM org_role_bindings b
               LEFT JOIN workspaces w ON b.scope_type = 'workspace' AND w.org_id = b.org_id AND w.id = b.scope_id
               LEFT JOIN org_teams wt ON wt.org_id = w.org_id AND wt.id = w.team_id
               WHERE b.org_id = $1 AND (b.expires_at IS NULL OR b.expires_at > $2::bigint)
               ORDER BY b.created_at, b.id">>, [OrgId, Now]),
        [binding_view(B) || B <- Rows,
            maps:get(<<"scope_type">>, B) =/= <<"workspace">>
            orelse Auditor
            orelse monoid_iam_ffi:can(Ctl, <<"workspaces.manage">>, maps:get(<<"ws_path">>, B, null))]
    end).

add_binding(Conn, OrgId, Sub, Input, Now) ->
    tx_wrap(Conn, fun(C) ->
        {Ctl, OrgRow} = writer(C, OrgId, Sub, Now),
        PType = principal_type(maps:get(<<"principal_type">>, Input, undefined)),
        PId = case PType of
            <<"team">> -> maps:get(<<"id">>, get_team(C, OrgId, maps:get(<<"principal_id">>, Input, undefined)));
            <<"user">> ->
                Cand = id_of(maps:get(<<"principal_id">>, Input, undefined)),
                case q_one(C, <<"SELECT status FROM org_members WHERE org_id = $1 AND sub = $2">>, [OrgId, Cand]) of
                    null -> fail(404, <<"member_not_found">>);
                    MR ->
                        case maps:get(<<"status">>, MR) of
                            <<"active">> -> Cand;
                            _ -> fail(400, <<"invalid_status">>)
                        end
                end
        end,
        RoleId = case maps:get(<<"role_id">>, Input, undefined) of B when is_binary(B) -> B; _ -> fail(400, <<"invalid_role">>) end,
        Role = case monoid_iam_ffi:role_of(C, OrgId, RoleId) of null -> fail(400, <<"invalid_role">>); R -> R end,
        DefaultScope = case maps:get(kind, Role) of <<"workspace">> -> <<"workspace">>; _ -> <<"org">> end,
        ScopeType = maps:get(<<"scope_type">>, Input, DefaultScope),
        Scope = resolve_scope(C, OrgId, OrgRow, ScopeType, maps:get(<<"scope_id">>, Input, undefined)),
        Expires = case maps:get(<<"expires_at">>, Input, null) of
            null -> null;
            E when is_integer(E), E > Now -> E;
            _ -> fail(400, <<"invalid_expires">>)
        end,
        Reason = reason_of(maps:get(<<"reason">>, Input, <<>>)),
        may_bind(Ctl, Role, Scope, PType, Expires),
        Mine = mine_of(C, Sub),
        IsWs = maps:get(kind, Role) =:= <<"workspace">>,
        BeforeStays = case IsWs of true -> capture_stays(C, OrgId, [maps:get(id, Scope)], Mine, Now); false -> undefined end,
        NewId = monoid_sys_ffi:new_id(<<"b_">>),
        _ = q(C,
            <<"INSERT INTO org_role_bindings (org_id, id, principal_type, principal_id, role_id, scope_type, scope_id, granted_by, reason, created_at, expires_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::bigint, $11::bigint)
               ON CONFLICT (org_id, principal_type, principal_id, role_id, scope_type, scope_id)
               DO UPDATE SET granted_by = excluded.granted_by, reason = excluded.reason, expires_at = excluded.expires_at">>,
            [OrgId, NewId, PType, PId, RoleId, maps:get(type, Scope), maps:get(id, Scope), Sub, Reason, Now, Expires]),
        Kept = q_one(C,
            <<"SELECT * FROM org_role_bindings
               WHERE org_id = $1 AND principal_type = $2 AND principal_id = $3 AND role_id = $4 AND scope_type = $5 AND scope_id = $6">>,
            [OrgId, PType, PId, RoleId, maps:get(type, Scope), maps:get(id, Scope)]),
        Bid = maps:get(<<"id">>, Kept),
        Detail = #{<<"binding">> => Bid, <<"principal_type">> => PType, <<"principal_id">> => PId,
                   <<"role_id">> => RoleId, <<"scope_type">> => maps:get(type, Scope), <<"scope_id">> => maps:get(id, Scope),
                   <<"expires_at">> => Expires},
        case IsWs of
            true ->
                _ = guard_self(C, Ctl, Mine, BeforeStays, Now),
                project_ws(C, OrgId, maps:get(id, Scope), Now),
                SelfIntervene = PType =:= <<"user">> andalso lists:member(PId, Mine) andalso Expires =/= null andalso Reason =/= <<>>,
                Act = case SelfIntervene of true -> <<"access.intervene">>; false -> <<"access.grant">> end,
                audit_write(C, OrgId, Sub, Act, <<"workspace">>, maps:get(id, Scope), maps:get(label, Scope), Detail, Now);
            false ->
                audit_write(C, OrgId, Sub, <<"org.grant.add">>, <<"grant">>, Bid,
                    grant_label(Role, Scope), Detail, Now)
        end,
        binding_view(Kept)
    end).

remove_binding_org(Conn, OrgId, Sub, BindingId, Now) ->
    remove_binding(Conn, OrgId, Sub, BindingId, null, Now).

remove_binding(Conn, OrgId, Sub, BindingId, OnlyWs, Now) ->
    tx_wrap(Conn, fun(C) ->
        {Ctl, OrgRow} = writer(C, OrgId, Sub, Now),
        case OnlyWs of null -> ok; W -> _ = get_ws(C, OrgId, W) end,
        B = q_one(C, <<"SELECT * FROM org_role_bindings WHERE org_id = $1 AND id = $2">>, [OrgId, BindingId]),
        case B of
            null -> fail(404, case OnlyWs of null -> <<"binding_not_found">>; _ -> <<"access_not_found">> end);
            _ ->
                case OnlyWs =/= null andalso (maps:get(<<"scope_type">>, B) =/= <<"workspace">> orelse maps:get(<<"scope_id">>, B) =/= OnlyWs) of
                    true -> fail(404, <<"access_not_found">>);
                    false -> ok
                end
        end,
        Scope = scope_of_kept(C, OrgId, OrgRow, B),
        Role = role_of_kept(C, OrgId, B),
        may_bind(Ctl, Role, Scope, maps:get(<<"principal_type">>, B), undefined),
        _ = q(C, <<"DELETE FROM org_role_bindings WHERE org_id = $1 AND id = $2">>, [OrgId, BindingId]),
        case maps:get(<<"scope_type">>, B) of
            <<"workspace">> ->
                WsId = maps:get(<<"scope_id">>, B),
                project_ws(C, OrgId, WsId, Now),
                audit_write(C, OrgId, Sub, <<"access.revoke">>, <<"workspace">>, WsId, maps:get(label, Scope), #{<<"binding">> => BindingId}, Now);
            _ ->
                keep_an_owner(C, OrgId, Now),
                audit_write(C, OrgId, Sub, <<"org.grant.remove">>, <<"grant">>, BindingId, grant_label(Role, Scope), #{<<"binding">> => BindingId}, Now)
        end,
        #{<<"deleted">> => true}
    end).

access_rules(Conn, OrgId, Sub, WsId, Now) ->
    read_wrap(fun() ->
        Ctl = reader(Conn, OrgId, Sub, Now),
        W = get_ws(Conn, OrgId, WsId),
        case monoid_iam_ffi:can(Ctl, <<"audit.read">>, null) of
            true -> ok;
            false -> need(Ctl, <<"workspaces.manage">>, maps:get(<<"team_path">>, W, null))
        end,
        Rows = q(Conn,
            <<"SELECT * FROM org_role_bindings
               WHERE org_id = $1 AND scope_type = 'workspace' AND scope_id = $2
                 AND (expires_at IS NULL OR expires_at > $3::bigint)
               ORDER BY created_at, id">>, [OrgId, WsId, Now]),
        [rule_view(R) || R <- Rows]
    end).

rule_view(R) ->
    Role = case maps:get(<<"role_id">>, R) of <<"ws_admin">> -> <<"admin">>; _ -> <<"member">> end,
    #{
        <<"id">> => maps:get(<<"id">>, R),
        <<"workspace">> => maps:get(<<"scope_id">>, R),
        <<"principal_type">> => maps:get(<<"principal_type">>, R),
        <<"principal_id">> => maps:get(<<"principal_id">>, R),
        <<"role">> => Role,
        <<"granted_by">> => maps:get(<<"granted_by">>, R),
        <<"reason">> => maps:get(<<"reason">>, R, <<>>),
        <<"created_at">> => int_val(maps:get(<<"created_at">>, R)),
        <<"expires_at">> => int_val(maps:get(<<"expires_at">>, R, null))
    }.

add_access(Conn, OrgId, Sub, WsId, Input, Now) ->
    RoleId = case maps:get(<<"role">>, Input, undefined) of
        <<"admin">> -> <<"ws_admin">>;
        <<"member">> -> <<"ws_member">>;
        _ -> invalid
    end,
    case RoleId of
        invalid -> {error, {400, <<"invalid_role">>}};
        _ ->
            case add_binding(Conn, OrgId, Sub, Input#{<<"role_id">> => RoleId, <<"scope_type">> => <<"workspace">>, <<"scope_id">> => WsId}, Now) of
                {ok, B} -> {ok, rule_view(B)};
                Err -> Err
            end
    end.

remove_access(Conn, OrgId, Sub, WsId, RuleId, Now) ->
    remove_binding(Conn, OrgId, Sub, RuleId, WsId, Now).

%% ── Members ─────────────────────────────────────────────────────────────

member_view_one(Conn, OrgId, TargetSub, Now) ->
    Row = q_one(Conn,
        <<"SELECT om.sub, COALESCE(u.email, '') AS email, COALESCE(u.name, '') AS name,
                  om.status, om.added_by, om.added_at,
                  (SELECT COUNT(*)::integer FROM org_role_bindings b
                   WHERE b.org_id = om.org_id AND b.principal_type = 'user' AND b.principal_id = om.sub
                     AND (b.expires_at IS NULL OR b.expires_at > $3::bigint)) AS direct_bindings
           FROM org_members om LEFT JOIN users u ON u.sub = om.sub
           WHERE om.org_id = $1 AND om.sub = $2">>, [OrgId, TargetSub, Now]),
    Teams = [maps:get(<<"team_id">>, R) || R <- q(Conn,
        <<"SELECT team_id FROM org_team_members WHERE org_id = $1 AND sub = $2 ORDER BY team_id">>, [OrgId, TargetSub])],
    Ws = [#{<<"id">> => maps:get(<<"id">>, R), <<"role">> => maps:get(<<"role">>, R)} || R <- q(Conn,
        <<"SELECT w.id, m.role FROM members m JOIN workspaces w ON w.org_id = m.org_id AND w.id = m.workspace_id
           WHERE m.org_id = $1 AND m.sub = $2 AND m.source = 'iam' ORDER BY w.created_at, w.id">>, [OrgId, TargetSub])],
    #{
        <<"sub">> => maps:get(<<"sub">>, Row),
        <<"email">> => maps:get(<<"email">>, Row),
        <<"name">> => maps:get(<<"name">>, Row),
        <<"status">> => maps:get(<<"status">>, Row),
        <<"added_by">> => maps:get(<<"added_by">>, Row),
        <<"added_at">> => int_val(maps:get(<<"added_at">>, Row)),
        <<"teams">> => Teams,
        <<"workspaces">> => Ws,
        <<"direct_bindings">> => int_val(maps:get(<<"direct_bindings">>, Row))
    }.

org_members(Conn, OrgId, Sub, Now) ->
    read_wrap(fun() ->
        _ = reader(Conn, OrgId, Sub, Now),
        Rows = q(Conn, <<"SELECT sub FROM org_members WHERE org_id = $1 ORDER BY added_at, sub">>, [OrgId]),
        Members = [member_view_one(Conn, OrgId, maps:get(<<"sub">>, R), Now) || R <- Rows],
        InvRows = q(Conn, <<"SELECT email, initial_teams_json, initial_role_id, added_by, added_at FROM org_invited WHERE org_id = $1 ORDER BY added_at, email">>, [OrgId]),
        Pending = [#{
            <<"sub">> => null,
            <<"email">> => maps:get(<<"email">>, IR),
            <<"name">> => <<>>,
            <<"status">> => <<"pending">>,
            <<"added_by">> => maps:get(<<"added_by">>, IR),
            <<"added_at">> => int_val(maps:get(<<"added_at">>, IR)),
            <<"teams">> => dec_json(maps:get(<<"initial_teams_json">>, IR)),
            <<"workspaces">> => [],
            <<"direct_bindings">> => 0
        } || IR <- InvRows],
        Members ++ Pending
    end).

may_handle(Conn, Ctl, OrgRow, TargetSub, Giving, Now) ->
    OrgId = maps:get(org, Ctl),
    need(Ctl, <<"people.manage">>, null),
    Sql = <<"SELECT b.role_id, b.scope_type, b.scope_id, b.principal_type, b.expires_at
             FROM org_role_bindings b
             WHERE b.org_id = $1 AND b.scope_type IN ('org', 'team')
               AND (b.expires_at IS NULL OR b.expires_at > $2::bigint)
               AND ((b.principal_type = 'user' AND b.principal_id = $3)
                 OR (b.principal_type = 'team' AND EXISTS (
                      SELECT 1 FROM org_teams g
                      JOIN org_teams t ON t.org_id = g.org_id AND t.path >= g.path
                        AND t.path < substring(g.path, 1, char_length(g.path) - 1) || '0'
                      JOIN org_team_members tm ON tm.org_id = g.org_id AND tm.team_id = t.id AND tm.sub = $3
                      WHERE g.org_id = b.org_id AND g.id = b.principal_id)))">>,
    Held = q(Conn, Sql, [OrgId, Now, TargetSub]),
    case lists:any(fun(B) -> maps:get(<<"role_id">>, B) =:= <<"owner">> end, Held) andalso not maps:get(owner, Ctl) of
        true -> fail(403, <<"forbidden">>);
        false -> ok
    end,
    lists:foreach(fun(B) ->
        Exp = case Giving of true -> int_val(maps:get(<<"expires_at">>, B)); false -> undefined end,
        may_bind(Ctl, role_of_kept(Conn, OrgId, B), scope_of_kept(Conn, OrgId, OrgRow, B), maps:get(<<"principal_type">>, B), Exp)
    end, Held).

add_org_members(Conn, OrgId, Sub, Input, Now) ->
    tx_wrap(Conn, fun(C) ->
        {Ctl, OrgRow} = writer(C, OrgId, Sub, Now),
        Emails = emails_of(maps:get(<<"emails">>, Input, undefined)),
        TeamIdsRaw = case maps:get(<<"teams">>, Input, []) of
            L when is_list(L) -> L;
            _ -> fail(400, <<"invalid_request">>)
        end,
        Teams = [get_team(C, OrgId, T) || T <- TeamIdsRaw],
        case Teams of [] -> need(Ctl, <<"people.manage">>, null); _ -> ok end,
        Line = lists:usort(lists:flatmap(fun(T) ->
            need(Ctl, <<"people.manage">>, maps:get(<<"path">>, T)),
            [maps:get(<<"id">>, A) || A <- monoid_iam_ffi:lineage(C, OrgId, maps:get(<<"path">>, T))]
        end, Teams)),
        guard_inherit(C, Ctl, OrgRow, Line, true, Now),
        case org_seats(C, OrgId, Emails) > int_val(maps:get(<<"max_seats">>, OrgRow)) of
            true -> fail(429, <<"org_seats_full">>);
            false -> ok
        end,
        TeamIds = lists:usort([maps:get(<<"id">>, T) || T <- Teams]),
        Mine = mine_of(C, Sub),
        Touched = monoid_iam_ffi:workspaces_naming(C, OrgId, Line, [], null),
        BeforeStays = capture_stays(C, OrgId, Touched, Mine, Now),
        {Joined, Invited, Already, Suspended} = lists:foldl(fun(Email, {J, I, A, S}) ->
            Accs = q(C, <<"SELECT sub FROM users WHERE email_lower = $1">>, [Email]),
            case Accs of
                [] ->
                    _ = q(C,
                        <<"INSERT INTO org_invited (org_id, email, initial_teams_json, added_by, added_at)
                           VALUES ($1, $2, $3, $4, $5::bigint)
                           ON CONFLICT (org_id, email) DO UPDATE SET initial_teams_json = excluded.initial_teams_json">>,
                        [OrgId, Email, enc_json(TeamIds), Sub, Now]),
                    {J, [Email | I], A, S};
                _ ->
                    {Fresh, Active} = lists:foldl(fun(AR, {Fr, Ac}) ->
                        ASub = maps:get(<<"sub">>, AR),
                        case q_one(C, <<"SELECT status FROM org_members WHERE org_id = $1 AND sub = $2">>, [OrgId, ASub]) of
                            #{<<"status">> := <<"suspended">>} -> {Fr, Ac};
                            null ->
                                _ = q(C, <<"INSERT INTO org_members (org_id, sub, status, added_by, added_at) VALUES ($1, $2, 'active', $3, $4::bigint)">>,
                                    [OrgId, ASub, Sub, Now]),
                                lists:foreach(fun(TId) ->
                                    _ = q(C, <<"INSERT INTO org_team_members (org_id, team_id, sub, added_at) VALUES ($1, $2, $3, $4::bigint) ON CONFLICT DO NOTHING">>,
                                        [OrgId, TId, ASub, Now])
                                end, TeamIds),
                                {true, true};
                            _ ->
                                lists:foreach(fun(TId) ->
                                    _ = q(C, <<"INSERT INTO org_team_members (org_id, team_id, sub, added_at) VALUES ($1, $2, $3, $4::bigint) ON CONFLICT DO NOTHING">>,
                                        [OrgId, TId, ASub, Now])
                                end, TeamIds),
                                {Fr, true}
                        end
                    end, {false, false}, Accs),
                    case {Active, Fresh} of
                        {false, _} -> {J, I, A, [Email | S]};
                        {true, true} -> {[Email | J], I, A, S};
                        {true, false} -> {J, I, [Email | A], S}
                    end
            end
        end, {[], [], [], []}, Emails),
        _ = guard_self(C, Ctl, Mine, BeforeStays, Now),
        project_all(C, OrgId, Touched, Now),
        audit_write(C, OrgId, Sub, <<"org.member.add">>, <<"org">>, OrgId, maps:get(<<"name">>, OrgRow),
            #{<<"emails">> => Emails, <<"teams">> => TeamIds}, Now),
        #{
            <<"joined">> => lists:reverse(Joined),
            <<"invited">> => lists:reverse(Invited),
            <<"already">> => lists:reverse(Already),
            <<"suspended">> => lists:reverse(Suspended)
        }
    end).

update_org_member(Conn, OrgId, Sub, TargetSub, Input, Now) ->
    tx_wrap(Conn, fun(C) ->
        {Ctl, OrgRow} = writer(C, OrgId, Sub, Now),
        CurRow = case q_one(C, <<"SELECT status FROM org_members WHERE org_id = $1 AND sub = $2">>, [OrgId, TargetSub]) of
            null -> fail(404, <<"member_not_found">>);
            R -> R
        end,
        NewStatus = case maps:get(<<"status">>, Input, undefined) of
            <<"active">> -> <<"active">>;
            <<"suspended">> -> <<"suspended">>;
            _ -> fail(400, <<"invalid_status">>)
        end,
        may_handle(C, Ctl, OrgRow, TargetSub, NewStatus =:= <<"active">>, Now),
        Touched = monoid_iam_ffi:workspaces_naming(C, OrgId, [], [TargetSub], null),
        TeamRows = q(C, <<"SELECT team_id FROM org_team_members WHERE org_id = $1 AND sub = $2">>, [OrgId, TargetSub]),
        TeamIds = [maps:get(<<"team_id">>, TR) || TR <- TeamRows],
        Touched2 = lists:usort(Touched ++ monoid_iam_ffi:workspaces_naming(C, OrgId, TeamIds, [], null)),
        Mine = mine_of(C, Sub),
        BeforeStays = case NewStatus of <<"active">> -> capture_stays(C, OrgId, Touched2, Mine, Now); _ -> undefined end,
        _ = q(C, <<"UPDATE org_members SET status = $1 WHERE org_id = $2 AND sub = $3">>, [NewStatus, OrgId, TargetSub]),
        case NewStatus of
            <<"suspended">> ->
                keep_an_owner(C, OrgId, Now),
                _ = drop_others(C, OrgId, TargetSub, Now);
            <<"active">> ->
                case maps:get(<<"status">>, CurRow) =:= <<"suspended">> andalso org_seats(C, OrgId, []) > int_val(maps:get(<<"max_seats">>, OrgRow)) of
                    true -> fail(429, <<"org_seats_full">>);
                    false -> ok
                end,
                _ = guard_self(C, Ctl, Mine, BeforeStays, Now)
        end,
        project_all(C, OrgId, Touched2, Now),
        audit_write(C, OrgId, Sub, <<"org.member.update">>, <<"member">>, TargetSub, TargetSub,
            #{<<"status">> => NewStatus, <<"was">> => maps:get(<<"status">>, CurRow)}, Now),
        member_view_one(C, OrgId, TargetSub, Now)
    end).

offboard_member(Conn, OrgId, Sub, TargetSub, Mode, Now) ->
    tx_wrap(Conn, fun(C) ->
        {Ctl, OrgRow} = writer(C, OrgId, Sub, Now),
        How = case Mode of
            undefined -> <<"remove">>;
            null -> <<"remove">>;
            <<"remove">> -> <<"remove">>;
            <<"suspend">> -> <<"suspend">>;
            _ -> fail(400, <<"invalid_mode">>)
        end,
        case q_one(C, <<"SELECT 1 AS x FROM org_members WHERE org_id = $1 AND sub = $2">>, [OrgId, TargetSub]) of
            null -> fail(404, <<"member_not_found">>);
            _ -> ok
        end,
        may_handle(C, Ctl, OrgRow, TargetSub, false, Now),
        TeamIds = [maps:get(<<"team_id">>, R) || R <- q(C, <<"SELECT team_id FROM org_team_members WHERE org_id = $1 AND sub = $2">>, [OrgId, TargetSub])],
        AllWs = [maps:get(<<"id">>, R) || R <- q(C, <<"SELECT id FROM workspaces WHERE org_id = $1">>, [OrgId])],
        _ = q(C, <<"DELETE FROM org_team_members WHERE org_id = $1 AND sub = $2">>, [OrgId, TargetSub]),
        _ = q(C, <<"DELETE FROM org_role_bindings WHERE org_id = $1 AND principal_type = 'user' AND principal_id = $2">>, [OrgId, TargetSub]),
        case How of
            <<"remove">> ->
                _ = q(C, <<"DELETE FROM org_members WHERE org_id = $1 AND sub = $2">>, [OrgId, TargetSub]),
                lists:foreach(fun(WsId) -> unname_users(C, OrgId, WsId, [TargetSub]) end, AllWs);
            <<"suspend">> ->
                _ = q(C, <<"UPDATE org_members SET status = 'suspended' WHERE org_id = $1 AND sub = $2">>, [OrgId, TargetSub])
        end,
        keep_an_owner(C, OrgId, Now),
        project_all(C, OrgId, AllWs, Now),
        _ = drop_others(C, OrgId, TargetSub, Now),
        audit_write(C, OrgId, Sub, <<"org.member.offboard">>, <<"member">>, TargetSub, TargetSub,
            #{<<"mode">> => How, <<"teams_removed">> => length(TeamIds)}, Now),
        #{<<"sub">> => TargetSub, <<"mode">> => How}
    end).

%% ── Workspaces ──────────────────────────────────────────────────────────

ws_views(Conn, OrgId, OnlyWs) ->
    {PickSql, Params} = case OnlyWs of null -> {<<>>, [OrgId]}; W -> {<<" AND w.id = $2">>, [OrgId, W]} end,
    Sql = iolist_to_binary([
        <<"SELECT w.*,
                  (SELECT COUNT(*)::integer FROM members m WHERE m.org_id = w.org_id AND m.workspace_id = w.id AND m.source = 'iam') AS members,
                  (SELECT COUNT(*)::integer FROM members m WHERE m.org_id = w.org_id AND m.workspace_id = w.id AND m.source <> 'iam') AS guests,
                  (SELECT COUNT(*)::integer FROM station_members s WHERE s.org_id = w.org_id AND s.workspace_id = w.id AND s.rig IS NULL) AS stations,
                  (SELECT COUNT(*)::integer FROM station_members s WHERE s.org_id = w.org_id AND s.workspace_id = w.id AND s.rig = 1 AND s.access IS DISTINCT FROM 'oneway') AS rigs
           FROM workspaces w WHERE w.org_id = $1">>, PickSql, <<" ORDER BY w.created_at, w.id">>
    ]),
    Rows = q(Conn, Sql, Params),
    [begin
        WsId = maps:get(<<"id">>, W),
        Pools = [#{<<"id">> => maps:get(<<"pool_id">>, P), <<"allow_vault_inject">> => bool_val(maps:get(<<"allow_vault_inject">>, P))}
            || P <- q(Conn, <<"SELECT pool_id, allow_vault_inject FROM org_pool_workspaces WHERE org_id = $1 AND workspace_id = $2 ORDER BY created_at, pool_id">>, [OrgId, WsId])],
        #{
            <<"id">> => WsId,
            <<"name">> => maps:get(<<"name">>, W),
            <<"team_id">> => maps:get(<<"team_id">>, W, null),
            <<"members">> => int_val(maps:get(<<"members">>, W)),
            <<"guests">> => int_val(maps:get(<<"guests">>, W)),
            <<"stations">> => int_val(maps:get(<<"stations">>, W)),
            <<"rigs">> => int_val(maps:get(<<"rigs">>, W)),
            <<"max_stations">> => int_val(maps:get(<<"max_stations">>, W)),
            <<"version">> => int_val(maps:get(<<"version">>, W)),
            <<"allow_guests_override">> => nullable_bool(maps:get(<<"allow_guests_override">>, W, null)),
            <<"allow_external_xshare_override">> => nullable_bool(maps:get(<<"allow_external_xshare_override">>, W, null)),
            <<"agent_station">> => primary_agent(Conn, OrgId, WsId),
            <<"pools">> => Pools,
            <<"ui_config">> => monoid_ui_ffi:org_policy_of(monoid_ui_ffi:parse_ui_policy(maps:get(<<"ui_config">>, W, null))),
            <<"created_at">> => int_val(maps:get(<<"created_at">>, W))
        }
    end || W <- Rows].

org_workspaces(Conn, OrgId, Sub, Now) ->
    read_wrap(fun() ->
        _ = reader(Conn, OrgId, Sub, Now),
        ws_views(Conn, OrgId, null)
    end).

create_org_workspace(Conn, OrgId, Sub, Input, Now) ->
    tx_wrap(Conn, fun(C) ->
        OrgRow = lock_org(C, OrgId),
        Ctl = ctl_of(C, OrgId, Sub, Now),
        org_writable(OrgRow),
        Team = case maps:get(<<"team_id">>, Input, null) of null -> null; T -> get_team(C, OrgId, T) end,
        TeamPath = case Team of null -> null; T2 -> maps:get(<<"path">>, T2) end,
        IsMgr = monoid_iam_ffi:can(Ctl, <<"workspaces.manage">>, TeamPath),
        case (not IsMgr) andalso (not bool_val(maps:get(<<"allow_member_create_ws">>, OrgRow)) orelse Team =/= null) of
            true -> fail(403, <<"forbidden">>);
            false -> ok
        end,
        Name = clean_name(maps:get(<<"name">>, Input, undefined)),
        MaxSt = case maps:get(<<"max_stations">>, Input, undefined) of undefined -> 5; MS -> whole_pos(MS) end,
        CurCount = int_val(maps:get(<<"n">>, q_one(C, <<"SELECT COUNT(*)::integer AS n FROM workspaces WHERE org_id = $1">>, [OrgId]))),
        case CurCount >= int_val(maps:get(<<"max_workspaces">>, OrgRow)) of
            true -> fail(429, <<"org_workspaces_full">>);
            false -> ok
        end,
        WsId = monoid_sys_ffi:new_id(<<"ws_">>),
        TeamId = case Team of null -> null; T3 -> maps:get(<<"id">>, T3) end,
        _ = q(C, <<"INSERT INTO workspaces (org_id, id, name, team_id, max_stations, created_by, created_at)
                    VALUES ($1, $2, $3, $4, $5::integer, $6, $7::bigint)">>,
            [OrgId, WsId, Name, TeamId, MaxSt, Sub, Now]),
        case IsMgr of
            false ->
                Bid = monoid_sys_ffi:new_id(<<"b_">>),
                _ = q(C, <<"INSERT INTO org_role_bindings (org_id, id, principal_type, principal_id, role_id, scope_type, scope_id, granted_by, reason, created_at)
                            VALUES ($1, $2, 'user', $3, 'ws_admin', 'workspace', $4, $3, 'created', $5::bigint)">>,
                    [OrgId, Bid, Sub, WsId, Now]),
                project_ws(C, OrgId, WsId, Now);
            true -> ok
        end,
        audit_write(C, OrgId, Sub, <<"org.workspace.create">>, <<"workspace">>, WsId, Name, #{<<"team_id">> => TeamId}, Now),
        [V] = ws_views(C, OrgId, WsId),
        V
    end).

update_org_workspace(Conn, OrgId, Sub, WsId, Input, Now) ->
    tx_wrap(Conn, fun(C) ->
        {Ctl, OrgRow} = writer(C, OrgId, Sub, Now),
        W = get_ws(C, OrgId, WsId),
        need(Ctl, <<"workspaces.manage">>, maps:get(<<"team_path">>, W, null)),
        check_version(maps:get(<<"expected_version">>, Input, undefined), int_val(maps:get(<<"version">>, W))),
        Name = case maps:find(<<"name">>, Input) of error -> maps:get(<<"name">>, W); {ok, NV} -> clean_name(NV) end,
        TeamId = case maps:find(<<"team_id">>, Input) of
            error -> maps:get(<<"team_id">>, W, null);
            {ok, null} ->
                need(Ctl, <<"workspaces.manage">>, null),
                null;
            {ok, TId} ->
                T = get_team(C, OrgId, TId),
                need(Ctl, <<"workspaces.manage">>, maps:get(<<"path">>, T)),
                maps:get(<<"id">>, T)
        end,
        GuestsOv = case maps:find(<<"allow_guests_override">>, Input) of
            error -> nullable_bool(maps:get(<<"allow_guests_override">>, W, null));
            {ok, GV} -> as_nullable_flag(GV)
        end,
        XshareOv = case maps:find(<<"allow_external_xshare_override">>, Input) of
            error -> nullable_bool(maps:get(<<"allow_external_xshare_override">>, W, null));
            {ok, XV} -> as_nullable_flag(XV)
        end,
        case GuestsOv =:= true andalso maps:get(<<"guests_policy">>, OrgRow) =/= <<"by_workspace">> of
            true -> fail(409, <<"org_policy_locked">>);
            false -> ok
        end,
        case XshareOv =:= true andalso maps:get(<<"xshare_policy">>, OrgRow) =/= <<"by_workspace">> of
            true -> fail(409, <<"org_policy_locked">>);
            false -> ok
        end,
        UiJson = case maps:find(<<"ui_config">>, Input) of
            error -> maps:get(<<"ui_config">>, W, null);
            {ok, Patch} ->
                Prev = monoid_ui_ffi:org_policy_of(monoid_ui_ffi:parse_ui_policy(maps:get(<<"ui_config">>, W, null))),
                case monoid_ui_ffi:validate_org_ui_patch(Patch, Prev) of
                    {error, _} -> fail(400, <<"invalid_ui_config">>);
                    {ok, #{next := Next, teams := NewTs, users := NewUs}} ->
                        lists:foreach(fun(T0) -> _ = get_team(C, OrgId, T0) end, NewTs),
                        lists:foreach(fun(U0) ->
                            case q_one(C, <<"SELECT 1 AS x FROM org_members WHERE org_id = $1 AND sub = $2
                                             UNION SELECT 1 FROM members WHERE org_id = $1 AND workspace_id = $3 AND sub = $2">>,
                                [OrgId, U0, WsId]) of
                                null -> fail(404, <<"member_not_found">>);
                                _ -> ok
                            end
                        end, NewUs),
                        case Next of null -> null; _ -> enc_json(Next) end
                end
        end,
        _ = q(C, <<"UPDATE workspaces SET name = $1, team_id = $2, allow_guests_override = $3,
                    allow_external_xshare_override = $4, ui_config = $5, version = version + 1
                    WHERE org_id = $6 AND id = $7">>,
            [Name, TeamId, GuestsOv, XshareOv, UiJson, OrgId, WsId]),
        case maps:is_key(<<"allow_guests_override">>, Input) of
            true -> drop_guests(C, OrgId, WsId, Now);
            false -> ok
        end,
        audit_write(C, OrgId, Sub, <<"org.workspace.update">>, <<"workspace">>, WsId, Name, #{<<"team_id">> => TeamId}, Now),
        [V] = ws_views(C, OrgId, WsId),
        V
    end).

delete_org_workspace(Conn, OrgId, Sub, WsId, Now) ->
    tx_wrap(Conn, fun(C) ->
        {Ctl, _} = writer(C, OrgId, Sub, Now),
        W = get_ws(C, OrgId, WsId),
        need(Ctl, <<"workspaces.manage">>, maps:get(<<"team_path">>, W, null)),
        _ = q(C, <<"DELETE FROM org_role_bindings WHERE org_id = $1 AND scope_type = 'workspace' AND scope_id = $2">>, [OrgId, WsId]),
        _ = q(C, <<"DELETE FROM org_pool_workspaces WHERE org_id = $1 AND workspace_id = $2">>, [OrgId, WsId]),
        _ = q(C, <<"UPDATE org_stations SET workspace_id = NULL WHERE org_id = $1 AND workspace_id = $2">>, [OrgId, WsId]),
        _ = q(C, <<"DELETE FROM workspaces WHERE org_id = $1 AND id = $2">>, [OrgId, WsId]),
        audit_write(C, OrgId, Sub, <<"org.workspace.delete">>, <<"workspace">>, WsId, maps:get(<<"name">>, W), #{}, Now),
        #{<<"deleted">> => true}
    end).

%% ── Pools ───────────────────────────────────────────────────────────────

pool_views(Conn, OrgId, OnlyPool) ->
    {PickSql, Params} = case OnlyPool of null -> {<<>>, [OrgId]}; P -> {<<" AND id = $2">>, [OrgId, P]} end,
    Rows = q(Conn, iolist_to_binary([<<"SELECT * FROM org_pools WHERE org_id = $1">>, PickSql, <<" ORDER BY created_at, id">>]), Params),
    [begin
        PId = maps:get(<<"id">>, P),
        Stations = [maps:get(<<"station">>, S) || S <- q(Conn,
            <<"SELECT station FROM org_stations WHERE org_id = $1 AND mode = 'compute' AND pool_id = $2 ORDER BY enrolled_at, station">>, [OrgId, PId])],
        Bound = [#{
            <<"workspace">> => maps:get(<<"workspace_id">>, BW),
            <<"allow_vault_inject">> => bool_val(maps:get(<<"allow_vault_inject">>, BW)),
            <<"granted_by">> => maps:get(<<"granted_by">>, BW),
            <<"created_at">> => int_val(maps:get(<<"created_at">>, BW))
        } || BW <- q(Conn,
            <<"SELECT workspace_id, allow_vault_inject, granted_by, created_at FROM org_pool_workspaces
               WHERE org_id = $1 AND pool_id = $2 ORDER BY created_at, workspace_id">>, [OrgId, PId])],
        #{
            <<"id">> => PId,
            <<"name">> => maps:get(<<"name">>, P),
            <<"description">> => maps:get(<<"description">>, P, <<>>),
            <<"team_id">> => maps:get(<<"team_id">>, P, null),
            <<"isolation_mode">> => maps:get(<<"isolation_mode">>, P),
            <<"created_at">> => int_val(maps:get(<<"created_at">>, P)),
            <<"stations">> => Stations,
            <<"workspaces">> => Bound
        }
    end || P <- Rows].

org_pools(Conn, OrgId, Sub, Now) ->
    read_wrap(fun() ->
        _ = reader(Conn, OrgId, Sub, Now),
        pool_views(Conn, OrgId, null)
    end).

create_pool(Conn, OrgId, Sub, Input, Now) ->
    tx_wrap(Conn, fun(C) ->
        {Ctl, _} = writer(C, OrgId, Sub, Now),
        Name = clean_name(maps:get(<<"name">>, Input, undefined)),
        Team = case maps:get(<<"team_id">>, Input, null) of null -> null; T -> get_team(C, OrgId, T) end,
        need(Ctl, <<"infra.manage">>, case Team of null -> null; T2 -> maps:get(<<"path">>, T2) end),
        Iso = case maps:get(<<"isolation_mode">>, Input, <<"shared_os">>) of
            <<"sandboxed">> -> <<"sandboxed">>;
            <<"shared_os">> -> <<"shared_os">>;
            _ -> fail(400, <<"invalid_request">>)
        end,
        Desc = case maps:get(<<"description">>, Input, <<>>) of B when is_binary(B) -> string:trim(B); _ -> fail(400, <<"invalid_request">>) end,
        case q_one(C, <<"SELECT 1 AS x FROM org_pools WHERE org_id = $1 AND name = $2">>, [OrgId, Name]) of
            null -> ok;
            _ -> fail(409, <<"name_taken">>)
        end,
        PId = monoid_sys_ffi:new_id(<<"p_">>),
        TId = case Team of null -> null; T3 -> maps:get(<<"id">>, T3) end,
        _ = q(C, <<"INSERT INTO org_pools (org_id, id, name, description, team_id, isolation_mode, created_at)
                    VALUES ($1, $2, $3, $4, $5, $6, $7::bigint)">>,
            [OrgId, PId, Name, Desc, TId, Iso, Now]),
        audit_write(C, OrgId, Sub, <<"org.pool.create">>, <<"pool">>, PId, Name, #{<<"team_id">> => TId, <<"isolation_mode">> => Iso}, Now),
        [V] = pool_views(C, OrgId, PId),
        V
    end).

update_pool(Conn, OrgId, Sub, PoolId, Input, Now) ->
    tx_wrap(Conn, fun(C) ->
        {Ctl, _} = writer(C, OrgId, Sub, Now),
        P = get_pool(C, OrgId, PoolId),
        need(Ctl, <<"infra.manage">>, maps:get(<<"team_path">>, P, null)),
        Name = case maps:find(<<"name">>, Input) of error -> maps:get(<<"name">>, P); {ok, NV} -> clean_name(NV) end,
        Iso = case maps:find(<<"isolation_mode">>, Input) of
            error -> maps:get(<<"isolation_mode">>, P);
            {ok, <<"sandboxed">>} -> <<"sandboxed">>;
            {ok, <<"shared_os">>} -> <<"shared_os">>;
            _ -> fail(400, <<"invalid_request">>)
        end,
        case Iso =:= <<"shared_os">> andalso q_one(C, <<"SELECT 1 AS x FROM org_pool_workspaces WHERE org_id = $1 AND pool_id = $2 AND allow_vault_inject = TRUE">>, [OrgId, PoolId]) =/= null of
            true -> fail(409, <<"shared_pool_no_vault">>);
            false -> ok
        end,
        _ = q(C, <<"UPDATE org_pools SET name = $1, isolation_mode = $2 WHERE org_id = $3 AND id = $4">>,
            [Name, Iso, OrgId, PoolId]),
        audit_write(C, OrgId, Sub, <<"org.pool.update">>, <<"pool">>, PoolId, Name, #{<<"isolation_mode">> => Iso}, Now),
        [PoolView] = pool_views(C, OrgId, PoolId),
        PoolView
    end).

delete_pool(Conn, OrgId, Sub, PoolId, Now) ->
    tx_wrap(Conn, fun(C) ->
        {Ctl, _} = writer(C, OrgId, Sub, Now),
        P = get_pool(C, OrgId, PoolId),
        need(Ctl, <<"infra.manage">>, maps:get(<<"team_path">>, P, null)),
        case q_one(C, <<"SELECT 1 AS x FROM org_stations WHERE org_id = $1 AND pool_id = $2">>, [OrgId, PoolId]) of
            null -> ok;
            _ -> fail(409, <<"pool_has_stations">>)
        end,
        _ = q(C, <<"DELETE FROM org_pool_workspaces WHERE org_id = $1 AND pool_id = $2">>, [OrgId, PoolId]),
        _ = q(C, <<"DELETE FROM org_pools WHERE org_id = $1 AND id = $2">>, [OrgId, PoolId]),
        audit_write(C, OrgId, Sub, <<"org.pool.delete">>, <<"pool">>, PoolId, maps:get(<<"name">>, P), #{}, Now),
        #{<<"deleted">> => true}
    end).

sync_oneway(Conn, OrgId, Now) ->
    _ = q(Conn, <<"DELETE FROM station_members WHERE org_id = $1 AND access = 'oneway'
                   AND NOT EXISTS (
                     SELECT 1 FROM org_pool_workspaces pw
                     JOIN org_stations os ON os.org_id = pw.org_id AND os.pool_id = pw.pool_id AND os.mode = 'compute'
                     WHERE pw.org_id = station_members.org_id AND pw.workspace_id = station_members.workspace_id AND os.station = station_members.station
                   )">>, [OrgId]),
    _ = q(Conn, <<"INSERT INTO station_members (org_id, workspace_id, station, name, rig, access, enrolled_at, enrolled_by)
                   SELECT pw.org_id, pw.workspace_id, os.station, os.name, 1, 'oneway', $2::bigint, 'org:' || pw.org_id
                   FROM org_pool_workspaces pw
                   JOIN org_stations os ON os.org_id = pw.org_id AND os.pool_id = pw.pool_id AND os.mode = 'compute'
                   WHERE pw.org_id = $1
                   ON CONFLICT (org_id, workspace_id, station) DO UPDATE SET rig = 1, access = 'oneway'">>, [OrgId, Now]),
    ok.

bind_pool(Conn, OrgId, Sub, PoolId, WsId, Input, Now) ->
    tx_wrap(Conn, fun(C) ->
        {Ctl, _} = writer(C, OrgId, Sub, Now),
        P = get_pool(C, OrgId, PoolId),
        W = get_ws(C, OrgId, WsId),
        need(Ctl, <<"infra.manage">>, maps:get(<<"team_path">>, P, null)),
        need(Ctl, <<"workspaces.manage">>, maps:get(<<"team_path">>, W, null)),
        case Input of
            null ->
                case q_one(C, <<"SELECT 1 AS x FROM org_pool_workspaces WHERE org_id = $1 AND pool_id = $2 AND workspace_id = $3">>, [OrgId, PoolId, WsId]) of
                    null -> fail(404, <<"binding_not_found">>);
                    _ -> ok
                end,
                _ = q(C, <<"DELETE FROM org_pool_workspaces WHERE org_id = $1 AND pool_id = $2 AND workspace_id = $3">>, [OrgId, PoolId, WsId]),
                sync_oneway(C, OrgId, Now),
                audit_write(C, OrgId, Sub, <<"org.pool.unbind">>, <<"pool">>, PoolId, maps:get(<<"name">>, P), #{<<"workspace">> => WsId}, Now);
            _ ->
                Vault = case maps:get(<<"allow_vault_inject">>, Input, false) of V -> as_flag(V) end,
                case Vault andalso maps:get(<<"isolation_mode">>, P) =/= <<"sandboxed">> of
                    true -> fail(409, <<"shared_pool_no_vault">>);
                    false -> ok
                end,
                _ = q(C, <<"INSERT INTO org_pool_workspaces (org_id, pool_id, workspace_id, allow_vault_inject, granted_by, created_at)
                            VALUES ($1, $2, $3, $4, $5, $6::bigint)
                            ON CONFLICT (org_id, pool_id, workspace_id) DO UPDATE SET allow_vault_inject = excluded.allow_vault_inject, granted_by = excluded.granted_by">>,
                    [OrgId, PoolId, WsId, Vault, Sub, Now]),
                sync_oneway(C, OrgId, Now),
                audit_write(C, OrgId, Sub, <<"org.pool.bind">>, <<"pool">>, PoolId, maps:get(<<"name">>, P),
                    #{<<"workspace">> => WsId, <<"allow_vault_inject">> => Vault}, Now)
        end,
        [PoolView] = pool_views(C, OrgId, PoolId),
        PoolView
    end).

%% ── Stations & Agent CAS ────────────────────────────────────────────────

primary_agent(Conn, OrgId, WsId) ->
    Chosen = case q_one(Conn, <<"SELECT agent_station FROM workspaces WHERE org_id = $1 AND id = $2">>, [OrgId, WsId]) of
        null -> null;
        R -> maps:get(<<"agent_station">>, R, null)
    end,
    case Chosen =/= null andalso q_one(Conn,
        <<"SELECT 1 AS x FROM org_stations WHERE org_id = $1 AND workspace_id = $2 AND mode = 'agent' AND station = $3">>,
        [OrgId, WsId, Chosen]) =/= null of
        true -> Chosen;
        false ->
            case q_one(Conn,
                <<"SELECT station FROM org_stations WHERE org_id = $1 AND workspace_id = $2 AND mode = 'agent' ORDER BY enrolled_at, station LIMIT 1">>,
                [OrgId, WsId]) of
                null -> null;
                R2 -> maps:get(<<"station">>, R2)
            end
    end.

station_views(Conn, OrgId, OnlySt) ->
    {PickSql, Params} = case OnlySt of null -> {<<>>, [OrgId]}; S -> {<<" AND station = $2">>, [OrgId, S]} end,
    Rows = q(Conn, iolist_to_binary([<<"SELECT * FROM org_stations WHERE org_id = $1">>, PickSql, <<" ORDER BY enrolled_at, station">>]), Params),
    [#{
        <<"id">> => maps:get(<<"station">>, R),
        <<"name">> => maps:get(<<"name">>, R),
        <<"mode">> => maps:get(<<"mode">>, R),
        <<"workspace_id">> => maps:get(<<"workspace_id">>, R, null),
        <<"pool_id">> => maps:get(<<"pool_id">>, R, null),
        <<"enrolled_at">> => int_val(maps:get(<<"enrolled_at">>, R)),
        <<"enrolled_by">> => maps:get(<<"enrolled_by">>, R)
    } || R <- Rows].

may_place(Conn, Ctl, OrgId, WsId, PoolId) ->
    if
        PoolId =/= null -> need(Ctl, <<"infra.manage">>, maps:get(<<"team_path">>, get_pool(Conn, OrgId, PoolId), null));
        WsId =/= null -> need(Ctl, <<"workspaces.manage">>, maps:get(<<"team_path">>, get_ws(Conn, OrgId, WsId), null));
        true ->
            case monoid_iam_ffi:can(Ctl, <<"infra.manage">>, null) orelse monoid_iam_ffi:can(Ctl, <<"workspaces.manage">>, null) of
                true -> ok;
                false -> fail(403, <<"forbidden">>)
            end
    end.

org_stations(Conn, OrgId, Sub, Now) ->
    read_wrap(fun() ->
        _ = reader(Conn, OrgId, Sub, Now),
        station_views(Conn, OrgId, null)
    end).

%% Issues a station enrollment token matching `cloud/src/directory/orgs.ts`
%% (`createOrgEnrollment`): writes the `org.station.enrollment` audit record
%% without prematurely inserting into `org_stations` or consuming quota.
%% Phase 1 placeholder: only aligns the token-only response/audit contract;
%% does NOT yet persist to `org_provision_keys` (redemption lands in Phase 2).
create_org_enrollment(Conn, OrgId, Sub, Input, Now) ->
    tx_wrap(Conn, fun(C) ->
        {Ctl, _OrgRow} = writer(C, OrgId, Sub, Now),
        Name = clean_name(maps:get(<<"name">>, Input, undefined)),
        Mode = case maps:get(<<"mode">>, Input, <<"agent">>) of
            <<"agent">> -> <<"agent">>;
            <<"compute">> -> <<"compute">>;
            _ -> fail(400, <<"invalid_mode">>)
        end,
        {WsId, PoolId} = case Mode of
            <<"compute">> ->
                {null, maps:get(<<"id">>, get_pool(C, OrgId, maps:get(<<"pool">>, Input, undefined)))};
            <<"agent">> ->
                case maps:get(<<"workspace">>, Input, null) of
                    undefined -> {null, null};
                    null -> {null, null};
                    W0 -> {maps:get(<<"id">>, get_ws(C, OrgId, W0)), null}
                end
        end,
        may_place(C, Ctl, OrgId, WsId, PoolId),
        Token = <<"sfot_", (monoid_sys_ffi:random_b64url(24))/binary>>,
        ExpiresAt = Now + 86400,
        audit_write(C, OrgId, Sub, <<"org.station.enrollment">>, <<"org">>, OrgId, Name,
            #{<<"mode">> => Mode, <<"workspace">> => WsId, <<"pool">> => PoolId}, Now),
        #{
            <<"name">> => Name,
            <<"mode">> => Mode,
            <<"workspace">> => WsId,
            <<"pool">> => PoolId,
            <<"token">> => Token,
            <<"expires_at">> => ExpiresAt
        }
    end).

enroll_org_station(Conn, OrgId, Sub, Input, Now) ->
    tx_wrap(Conn, fun(C) ->
        {Ctl, OrgRow} = writer(C, OrgId, Sub, Now),
        Name = clean_name(maps:get(<<"name">>, Input, undefined)),
        StationId = case maps:get(<<"station">>, Input, undefined) of
            undefined -> monoid_sys_ffi:new_id(<<"st_">>);
            S -> id_of(S)
        end,
        Mode = case maps:get(<<"mode">>, Input, <<"agent">>) of
            <<"agent">> -> <<"agent">>;
            <<"compute">> -> <<"compute">>;
            _ -> fail(400, <<"invalid_mode">>)
        end,
        {WsId, PoolId} = case Mode of
            <<"compute">> ->
                {null, maps:get(<<"id">>, get_pool(C, OrgId, maps:get(<<"pool">>, Input, undefined)))};
            <<"agent">> ->
                case maps:get(<<"workspace">>, Input, null) of
                    null -> {null, null};
                    W0 -> {maps:get(<<"id">>, get_ws(C, OrgId, W0)), null}
                end
        end,
        may_place(C, Ctl, OrgId, WsId, PoolId),
        Existing = q_one(C, <<"SELECT org_id FROM org_stations WHERE station = $1">>, [StationId]),
        case Existing =/= null andalso maps:get(<<"org_id">>, Existing) =/= OrgId of
            true -> fail(403, <<"org_station_boundary">>);
            false -> ok
        end,
        case Existing =:= null andalso org_station_count(C, OrgId) >= int_val(maps:get(<<"max_stations">>, OrgRow)) of
            true -> fail(429, <<"too_many_stations">>);
            false -> ok
        end,
        case WsId =/= null of
            true ->
                WsCap = int_val(maps:get(<<"max_stations">>, get_ws(C, OrgId, WsId))),
                WsCnt = int_val(maps:get(<<"n">>, q_one(C, <<"SELECT COUNT(*)::integer AS n FROM station_members WHERE org_id = $1 AND workspace_id = $2 AND rig IS NULL AND station <> $3">>, [OrgId, WsId, StationId]))),
                case WsCnt >= WsCap of true -> fail(429, <<"too_many_stations">>); false -> ok end;
            false -> ok
        end,
        _ = q(C, <<"UPDATE workspaces SET agent_station = NULL WHERE org_id = $1 AND agent_station = $2 AND id IS DISTINCT FROM $3">>, [OrgId, StationId, WsId]),
        _ = q(C, <<"DELETE FROM station_members WHERE org_id = $1 AND station = $2">>, [OrgId, StationId]),
        _ = q(C, <<"INSERT INTO org_stations (org_id, station, name, mode, workspace_id, pool_id, enrolled_at, enrolled_by)
                    VALUES ($1, $2, $3, $4, $5, $6, $7::bigint, $8)
                    ON CONFLICT (org_id, station) DO UPDATE SET name = excluded.name, mode = excluded.mode, workspace_id = excluded.workspace_id, pool_id = excluded.pool_id, enrolled_at = excluded.enrolled_at, enrolled_by = excluded.enrolled_by">>,
            [OrgId, StationId, Name, Mode, WsId, PoolId, Now, Sub]),
        case Mode of
            <<"compute">> -> sync_oneway(C, OrgId, Now);
            <<"agent">> when WsId =/= null ->
                _ = q(C, <<"INSERT INTO station_members (org_id, workspace_id, station, name, rig, access, enrolled_at, enrolled_by)
                            VALUES ($1, $2, $3, $4, NULL, NULL, $5::bigint, $6)">>,
                    [OrgId, WsId, StationId, Name, Now, <<"org:", OrgId/binary>>]);
            _ -> ok
        end,
        audit_write(C, OrgId, Sub, <<"org.station.enrollment">>, <<"station">>, StationId, Name, #{<<"mode">> => Mode, <<"workspace">> => WsId, <<"pool">> => PoolId}, Now),
        [V] = station_views(C, OrgId, StationId),
        V
    end).

update_org_station(Conn, OrgId, Sub, StationId, Input, Now) ->
    tx_wrap(Conn, fun(C) ->
        {Ctl, _} = writer(C, OrgId, Sub, Now),
        S = case q_one(C, <<"SELECT * FROM org_stations WHERE org_id = $1 AND station = $2">>, [OrgId, StationId]) of
            null -> fail(404, <<"station_not_found">>);
            Row -> Row
        end,
        Mode = maps:get(<<"mode">>, S),
        OldWs = maps:get(<<"workspace_id">>, S, null),
        OldPool = maps:get(<<"pool_id">>, S, null),
        may_place(C, Ctl, OrgId, OldWs, case Mode of <<"compute">> -> OldPool; _ -> null end),
        Name = case maps:find(<<"name">>, Input) of error -> maps:get(<<"name">>, S); {ok, NV} -> clean_name(NV) end,
        case maps:is_key(<<"workspace">>, Input) andalso Mode =/= <<"agent">> of
            true -> fail(409, <<"compute_station_pool_managed">>);
            false -> ok
        end,
        case maps:is_key(<<"pool">>, Input) andalso Mode =/= <<"compute">> of
            true -> fail(400, <<"invalid_request">>);
            false -> ok
        end,
        WsSet = maps:is_key(<<"workspace">>, Input),
        TargetWs = case maps:find(<<"workspace">>, Input) of
            error -> OldWs;
            {ok, null} -> null;
            {ok, W0} -> id_of(W0)
        end,
        case WsSet of true -> may_place(C, Ctl, OrgId, TargetWs, null); false -> ok end,
        TargetPool = case maps:find(<<"pool">>, Input) of
            error -> OldPool;
            {ok, P0} ->
                PR = get_pool(C, OrgId, P0),
                may_place(C, Ctl, OrgId, null, maps:get(<<"id">>, PR)),
                maps:get(<<"id">>, PR)
        end,
        HasReplace = maps:is_key(<<"replace">>, Input),
        Replace = maps:get(<<"replace">>, Input, undefined),
        case HasReplace andalso (not WsSet orelse TargetWs =:= null) of
            true -> fail(400, <<"invalid_request">>);
            false -> ok
        end,
        Swapped = case HasReplace of
            false -> null;
            true ->
                case maps:get(<<"workspace_id">>, S, null) of
                    NowAt when NowAt =/= null, NowAt =/= TargetWs -> fail(409, <<"station_changed">>);
                    _ -> ok
                end,
                case primary_agent(C, OrgId, TargetWs) =:= Replace of
                    true -> ok;
                    false -> fail(409, <<"station_changed">>)
                end,
                case Replace =/= null andalso Replace =/= StationId of
                    true -> Replace;
                    false -> null
                end
        end,
        case WsSet andalso TargetWs =/= null andalso TargetWs =/= OldWs of
            true ->
                WsCap = int_val(maps:get(<<"max_stations">>, get_ws(C, OrgId, TargetWs))),
                CurSt = int_val(maps:get(<<"n">>, q_one(C, <<"SELECT COUNT(*)::integer AS n FROM station_members WHERE org_id = $1 AND workspace_id = $2 AND rig IS NULL">>, [OrgId, TargetWs]))),
                Decr = case Swapped =/= null of true -> 1; false -> 0 end,
                case CurSt - Decr >= WsCap of
                    true -> fail(429, <<"too_many_stations">>);
                    false -> ok
                end;
            false -> ok
        end,
        case Swapped =/= null of
            true ->
                _ = q(C, <<"DELETE FROM station_members WHERE org_id = $1 AND workspace_id = $2 AND station = $3">>, [OrgId, TargetWs, Swapped]),
                _ = q(C, <<"UPDATE org_stations SET workspace_id = NULL WHERE org_id = $1 AND station = $2">>, [OrgId, Swapped]),
                _ = q(C, <<"UPDATE workspaces SET agent_station = NULL WHERE org_id = $1 AND id = $2 AND agent_station = $3">>, [OrgId, TargetWs, Swapped]);
            false -> ok
        end,
        _ = q(C, <<"UPDATE org_stations SET name = $1, workspace_id = $2, pool_id = $3 WHERE org_id = $4 AND station = $5">>,
            [Name, TargetWs, TargetPool, OrgId, StationId]),
        _ = q(C, <<"UPDATE station_members SET name = $1 WHERE org_id = $2 AND station = $3">>, [Name, OrgId, StationId]),
        case WsSet andalso TargetWs =/= OldWs of
            true ->
                case OldWs =/= null of
                    true -> _ = q(C, <<"DELETE FROM station_members WHERE org_id = $1 AND workspace_id = $2 AND station = $3">>, [OrgId, OldWs, StationId]);
                    false -> ok
                end,
                _ = q(C, <<"UPDATE workspaces SET agent_station = NULL WHERE org_id = $1 AND agent_station = $2">>, [OrgId, StationId]),
                case TargetWs =/= null of
                    true ->
                        _ = q(C, <<"INSERT INTO station_members (org_id, workspace_id, station, name, rig, access, enrolled_at, enrolled_by)
                                    VALUES ($1, $2, $3, $4, NULL, NULL, $5::bigint, $6)
                                    ON CONFLICT (org_id, workspace_id, station) DO UPDATE SET rig = NULL, access = NULL">>,
                            [OrgId, TargetWs, StationId, Name, Now, <<"org:", OrgId/binary>>]);
                    false -> ok
                end;
            false -> ok
        end,
        case HasReplace andalso TargetWs =/= null of
            true -> _ = q(C, <<"UPDATE workspaces SET agent_station = $1 WHERE org_id = $2 AND id = $3">>, [StationId, OrgId, TargetWs]);
            false -> ok
        end,
        case Mode =:= <<"compute">> andalso TargetPool =/= OldPool of
            true -> sync_oneway(C, OrgId, Now);
            false -> ok
        end,
        audit_write(C, OrgId, Sub, <<"org.station.update">>, <<"station">>, StationId, Name,
            #{<<"workspace">> => TargetWs, <<"pool">> => TargetPool}, Now),
        [V] = station_views(C, OrgId, StationId),
        V
    end).

remove_org_station(Conn, OrgId, Sub, StationId, Now) ->
    tx_wrap(Conn, fun(C) ->
        {Ctl, _} = writer(C, OrgId, Sub, Now),
        S = case q_one(C, <<"SELECT * FROM org_stations WHERE org_id = $1 AND station = $2">>, [OrgId, StationId]) of
            null -> fail(404, <<"station_not_found">>);
            Row -> Row
        end,
        may_place(C, Ctl, OrgId, maps:get(<<"workspace_id">>, S, null),
            case maps:get(<<"mode">>, S) of <<"compute">> -> maps:get(<<"pool_id">>, S, null); _ -> null end),
        _ = q(C, <<"DELETE FROM station_members WHERE org_id = $1 AND station = $2">>, [OrgId, StationId]),
        _ = q(C, <<"UPDATE workspaces SET agent_station = NULL WHERE org_id = $1 AND agent_station = $2">>, [OrgId, StationId]),
        _ = q(C, <<"DELETE FROM org_stations WHERE org_id = $1 AND station = $2">>, [OrgId, StationId]),
        audit_write(C, OrgId, Sub, <<"org.station.remove">>, <<"station">>, StationId, maps:get(<<"name">>, S), #{}, Now),
        #{<<"deleted">> => true}
    end).

%% ── Audit ───────────────────────────────────────────────────────────────

audit_list(Conn, OrgId, Sub, QueryMap, Now) ->
    read_wrap(fun() ->
        Ctl = reader(Conn, OrgId, Sub, Now),
        need(Ctl, <<"audit.read">>, null),
        case monoid_audit_ffi:list_events(Conn, OrgId, QueryMap) of
            {ok, Res} -> Res;
            {error, invalid_cursor} -> fail(400, <<"invalid_cursor">>);
            {error, _} -> fail(503, <<"service_unavailable">>)
        end
    end).

audit_export(Conn, OrgId, Sub, QueryMap, Format, Now) ->
    read_wrap(fun() ->
        Ctl = reader(Conn, OrgId, Sub, Now),
        need(Ctl, <<"audit.read">>, null),
        case monoid_audit_ffi:export_events(Conn, OrgId, QueryMap, Format) of
            {ok, Res} -> Res;
            {error, invalid_cursor} -> fail(400, <<"invalid_cursor">>);
            {error, _} -> fail(503, <<"service_unavailable">>)
        end
    end).

%% ── Expiry & Credentials ────────────────────────────────────────────────

sweep_expired_bindings(Conn, Now) ->
    %% One transaction per Org so sweeping Org A never holds Org B's row lock.
    case monoid_pg_ffi:query(Conn,
        <<"SELECT DISTINCT org_id FROM org_role_bindings WHERE expires_at IS NOT NULL AND expires_at <= $1::bigint ORDER BY org_id">>, [Now]) of
        {error, {io_error, _}} -> {error, {503, <<"service_unavailable">>}};
        {error, {outcome_unknown, _}} -> {error, {504, <<"outcome_unknown">>}};
        {error, _} -> {error, {500, <<"internal_error">>}};
        {ok, Orgs} ->
            SweepRes = lists:foldl(fun(ORow, Acc) ->
                case Acc of
                    {error, _} = E -> E;
                    ok ->
                        OId = maps:get(<<"org_id">>, ORow),
                        case sweep_one_org(Conn, OId, Now) of
                            {ok, ok} -> ok;
                            {error, _} = E2 -> E2
                        end
                end
            end, ok, Orgs),
            case SweepRes of
                {error, _} = E3 -> E3;
                ok ->
                    read_wrap(fun() ->
                        NextRow = q_one(Conn, <<"SELECT MIN(expires_at) AS at FROM org_role_bindings WHERE expires_at IS NOT NULL">>, []),
                        int_val(maps:get(<<"at">>, NextRow, null))
                    end)
            end
    end.

sweep_one_org(Conn, OId, Now) ->
    tx_wrap(Conn, fun(C) ->
        OrgRow = lock_org(C, OId),
        Ended = q(C, <<"SELECT * FROM org_role_bindings WHERE org_id = $1 AND expires_at IS NOT NULL AND expires_at <= $2::bigint ORDER BY expires_at, id">>, [OId, Now]),
        lists:foreach(fun(B) ->
            _ = q(C, <<"DELETE FROM org_role_bindings WHERE org_id = $1 AND id = $2">>, [OId, maps:get(<<"id">>, B)]),
            case maps:get(<<"scope_type">>, B) of
                <<"workspace">> ->
                    audit_write(C, OId, <<"system">>, <<"access.expired">>, <<"workspace">>, maps:get(<<"scope_id">>, B), maps:get(<<"scope_id">>, B),
                        #{<<"binding">> => maps:get(<<"id">>, B)}, Now);
                _ ->
                    Label = grant_label(role_of_kept(C, OId, B), scope_of_kept(C, OId, OrgRow, B)),
                    audit_write(C, OId, <<"system">>, <<"binding.expired">>, <<"grant">>, maps:get(<<"id">>, B), Label,
                        #{<<"binding">> => maps:get(<<"id">>, B)}, Now)
            end
        end, Ended),
        WsList = lists:usort([maps:get(<<"scope_id">>, B) || B <- Ended, maps:get(<<"scope_type">>, B) =:= <<"workspace">>]),
        project_all(C, OId, WsList, Now),
        ok
    end).

credential_limit(Conn, OrgId, WsId, Sub) ->
    %% Project revocations in a committed transaction BEFORE returning 403 so
    %% stale `members` rows are actually deleted instead of rolled back!
    Res = tx_wrap(Conn, fun(C) ->
        _ = lock_org(C, OrgId),
        Now = monoid_sys_ffi:now_seconds(),
        Row = q_one(C, <<"SELECT role FROM members WHERE org_id = $1 AND workspace_id = $2 AND sub = $3 AND source = 'iam'">>, [OrgId, WsId, Sub]),
        case Row of
            null -> {allow, null};
            _ ->
                Rules = monoid_iam_ffi:access_of(C, OrgId, WsId, Sub, Now),
                Role = case lists:any(fun(R) -> maps:get(<<"role">>, R) =:= <<"admin">> end, Rules) of true -> <<"admin">>; false -> <<"member">> end,
                case Rules =:= [] orelse Role =/= maps:get(<<"role">>, Row) of
                    true -> project_ws(C, OrgId, WsId, Now);
                    false -> ok
                end,
                case Rules =:= [] of
                    true -> {deny, 403, <<"forbidden">>};
                    false ->
                        Giving = [R || R <- Rules, Role =:= <<"member">> orelse maps:get(<<"role">>, R) =:= <<"admin">>],
                        case lists:any(fun(R) -> maps:get(<<"expires_at">>, R) =:= null end, Giving) of
                            true -> {allow, #{<<"role">> => Role}};
                            false -> {allow, #{<<"role">> => Role, <<"expires_at">> => lists:max([maps:get(<<"expires_at">>, R) || R <- Giving])}}
                        end
                end
        end
    end),
    case Res of
        {ok, {allow, Val}} -> {ok, Val};
        {ok, {deny, Status, Code}} -> {error, {Status, Code}};
        {error, _} = E -> E
    end.
