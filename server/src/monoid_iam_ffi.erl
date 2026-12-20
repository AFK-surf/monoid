-module(monoid_iam_ffi).
-export([
    max_team_depth/0,
    org_perms/0,
    perm_scopes/1,
    builtin_roles/0,
    role_of/3,
    control_of/4,
    can/3,
    max_expiry/3,
    permissions_of/1,
    iam_targets/4,
    access_of/5,
    workspaces_naming/5,
    path_end/1,
    lineage/3,
    control_holders/4
]).

%% 1:1 PostgreSQL 17 implementation of `cloud/src/directory/org-iam.ts`.
%% Operates strictly inside an explicit org_id scope passed from verified OrgScope.

max_team_depth() -> 10.

org_perms() ->
    [
        <<"org.settings.write">>,
        <<"audit.read">>,
        <<"roles.manage">>,
        <<"bindings.manage">>,
        <<"people.manage">>,
        <<"workspaces.manage">>,
        <<"infra.manage">>
    ].

perm_scopes(<<"org.settings.write">>) -> [<<"org">>];
perm_scopes(<<"audit.read">>) -> [<<"org">>];
perm_scopes(<<"roles.manage">>) -> [<<"org">>];
perm_scopes(<<"bindings.manage">>) -> [<<"org">>, <<"team">>];
perm_scopes(<<"people.manage">>) -> [<<"org">>, <<"team">>];
perm_scopes(<<"workspaces.manage">>) -> [<<"org">>, <<"team">>];
perm_scopes(<<"infra.manage">>) -> [<<"org">>, <<"team">>];
perm_scopes(_) -> [].

builtin_roles() ->
    #{
        <<"owner">> => #{
            id => <<"owner">>, name => <<"Owner">>,
            description => <<"Everything in the org, and its owners alone give or take an owner's role">>,
            kind => <<"control">>, scopes => [<<"org">>], permissions => org_perms(), builtin => true
        },
        <<"org_admin">> => #{
            id => <<"org_admin">>, name => <<"Org admin">>,
            description => <<"Runs the org, but its guardrails and its owners">>,
            kind => <<"control">>, scopes => [<<"org">>],
            permissions => [<<"audit.read">>, <<"roles.manage">>, <<"bindings.manage">>, <<"people.manage">>, <<"workspaces.manage">>, <<"infra.manage">>],
            builtin => true
        },
        <<"people_admin">> => #{
            id => <<"people_admin">>, name => <<"People admin">>,
            description => <<"Teams, joiners and leavers">>,
            kind => <<"control">>, scopes => [<<"org">>, <<"team">>], permissions => [<<"people.manage">>], builtin => true
        },
        <<"infra_admin">> => #{
            id => <<"infra_admin">>, name => <<"Infrastructure admin">>,
            description => <<"Compute pools and their nodes">>,
            kind => <<"control">>, scopes => [<<"org">>, <<"team">>], permissions => [<<"infra.manage">>], builtin => true
        },
        <<"team_admin">> => #{
            id => <<"team_admin">>, name => <<"Team admin">>,
            description => <<"A team's subtree: its people, workspaces, pools and who helps run it">>,
            kind => <<"control">>, scopes => [<<"team">>],
            permissions => [<<"bindings.manage">>, <<"people.manage">>, <<"workspaces.manage">>, <<"infra.manage">>],
            builtin => true
        },
        <<"auditor">> => #{
            id => <<"auditor">>, name => <<"Auditor">>,
            description => <<"Reads the audit log and who has access where">>,
            kind => <<"control">>, scopes => [<<"org">>], permissions => [<<"audit.read">>], builtin => true
        },
        <<"ws_admin">> => #{
            id => <<"ws_admin">>, name => <<"Workspace admin">>,
            description => <<"Into one workspace as its admin">>,
            kind => <<"workspace">>, scopes => [<<"workspace">>], permissions => [], builtin => true
        },
        <<"ws_member">> => #{
            id => <<"ws_member">>, name => <<"Workspace member">>,
            description => <<"Into one workspace as a member">>,
            kind => <<"workspace">>, scopes => [<<"workspace">>], permissions => [], builtin => true
        }
    }.

role_of(Conn, OrgId, RoleId) ->
    Builtins = builtin_roles(),
    case maps:get(RoleId, Builtins, undefined) of
        undefined ->
            case monoid_pg_ffi:query(Conn,
                <<"SELECT id, name, description, scope_kinds_json, permissions_json FROM org_roles WHERE org_id = $1 AND id = $2">>,
                [OrgId, RoleId]) of
                {ok, [Row]} -> custom_role(Row);
                _ -> null
            end;
        R -> R
    end.

custom_role(Row) ->
    try
        ValidPerms = org_perms(),
        Perms = [P || P <- json:decode(maps:get(<<"permissions_json">>, Row)), lists:member(P, ValidPerms)],
        Scopes = [S || S <- json:decode(maps:get(<<"scope_kinds_json">>, Row)), (S =:= <<"org">> orelse S =:= <<"team">>)],
        #{
            id => maps:get(<<"id">>, Row),
            name => maps:get(<<"name">>, Row),
            description => maps:get(<<"description">>, Row, <<>>),
            kind => <<"control">>,
            scopes => Scopes,
            permissions => Perms,
            builtin => false
        }
    catch _:_ -> null
    end.

path_end(Path) ->
    Prefix = binary:part(Path, 0, byte_size(Path) - 1),
    <<Prefix/binary, "0">>.

covers(Grant, Path) ->
    case maps:get(scope, Grant) of
        <<"org">> -> true;
        _ ->
            GPath = maps:get(path, Grant),
            is_binary(Path) andalso is_binary(GPath) andalso
                byte_size(Path) >= byte_size(GPath) andalso
                binary:part(Path, 0, byte_size(GPath)) =:= GPath
    end.

can(null, _Perm, _Path) -> false;
can(Ctl, Perm, Path) ->
    lists:any(fun(G) ->
        lists:member(Perm, maps:get(perms, G)) andalso covers(G, Path)
    end, maps:get(grants, Ctl)).

%% Returns infinity | integer() | undefined.
max_expiry(null, _Perm, _Path) -> undefined;
max_expiry(Ctl, Perm, Path) ->
    lists:foldl(fun(G, Acc) ->
        case lists:member(Perm, maps:get(perms, G)) andalso covers(G, Path) of
            false -> Acc;
            true ->
                case maps:get(expires, G) of
                    null -> infinity;
                    E when Acc =:= infinity -> infinity;
                    E when Acc =:= undefined -> E;
                    E -> max(Acc, E)
                end
        end
    end, undefined, maps:get(grants, Ctl)).

perms_at(null, _Scope) -> [];
perms_at(Role, Scope) ->
    [P || P <- maps:get(permissions, Role), lists:member(Scope, perm_scopes(P))].

legacy_role(null) -> null;
legacy_role(Role) ->
    case maps:get(kind, Role) of
        <<"control">> ->
            Id = maps:get(id, Role),
            Perms = maps:get(permissions, Role),
            if
                Id =:= <<"owner">> -> <<"owner">>;
                true ->
                    case lists:any(fun(P) -> P =/= <<"audit.read">> end, Perms) of
                        true -> <<"admin">>;
                        false ->
                            case lists:member(<<"audit.read">>, Perms) of
                                true -> <<"auditor">>;
                                false -> null
                            end
                    end
            end;
        _ -> null
    end.

control_of(Conn, OrgId, Sub, Now) ->
    Sql = <<"SELECT b.id, b.role_id, b.scope_type, b.scope_id, s.path, b.expires_at,
                    r.id AS custom_id, r.name, r.description, r.permissions_json, r.scope_kinds_json
             FROM org_members om
             LEFT JOIN org_role_bindings b
               ON b.org_id = om.org_id
              AND b.scope_type IN ('org', 'team')
              AND (b.expires_at IS NULL OR b.expires_at > $1::bigint)
              AND ((b.principal_type = 'user' AND b.principal_id = om.sub)
                OR (b.principal_type = 'team' AND EXISTS (
                     SELECT 1 FROM org_teams g
                     JOIN org_teams t ON t.org_id = g.org_id
                       AND t.path >= g.path
                       AND t.path < substring(g.path, 1, char_length(g.path) - 1) || '0'
                     JOIN org_team_members tm ON tm.org_id = g.org_id AND tm.team_id = t.id AND tm.sub = om.sub
                     WHERE g.org_id = b.org_id AND g.id = b.principal_id)))
             LEFT JOIN org_teams s ON b.scope_type = 'team' AND s.org_id = b.org_id AND s.id = b.scope_id
             LEFT JOIN org_roles r ON r.org_id = b.org_id AND r.id = b.role_id
             WHERE om.org_id = $2 AND om.sub = $3 AND om.status = 'active'">>,
    case monoid_pg_ffi:query(Conn, Sql, [Now, OrgId, Sub]) of
        {error, Err} -> {error, Err};
        {ok, []} -> null;
        {ok, Rows} ->
            Builtins = builtin_roles(),
            {Grants, LegacySet} = lists:foldl(fun(R, {GAcc, LAcc}) ->
                case maps:get(<<"id">>, R, null) of
                    null -> {GAcc, LAcc};
                    Bid ->
                        RoleId = maps:get(<<"role_id">>, R),
                        Role = case maps:get(RoleId, Builtins, undefined) of
                            undefined ->
                                case maps:get(<<"custom_id">>, R, null) of
                                    null -> null;
                                    _ -> custom_role(R#{<<"id">> => RoleId})
                                end;
                            B -> B
                        end,
                        Scope = maps:get(<<"scope_type">>, R),
                        Path = maps:get(<<"path">>, R, null),
                        if
                            Role =:= null -> {GAcc, LAcc};
                            Scope =:= <<"team">>, not is_binary(Path) -> {GAcc, LAcc};
                            true ->
                                case maps:get(kind, Role) of
                                    <<"control">> ->
                                        Exp = case maps:get(<<"expires_at">>, R, null) of
                                            null -> null;
                                            EB -> binary_to_integer(EB)
                                        end,
                                        G = #{
                                            id => Bid,
                                            role => RoleId,
                                            perms => perms_at(Role, Scope),
                                            scope => Scope,
                                            scope_id => maps:get(<<"scope_id">>, R),
                                            path => case Scope of <<"team">> -> Path; _ -> null end,
                                            expires => Exp
                                        },
                                        L = legacy_role(Role),
                                        NewL = case L of null -> LAcc; _ -> LAcc#{L => true} end,
                                        {[G | GAcc], NewL};
                                    _ -> {GAcc, LAcc}
                                end
                        end
                end
            end, {[], #{}}, Rows),
            SortedGrants = lists:reverse(Grants),
            Roles = [RName || RName <- [<<"owner">>, <<"admin">>, <<"auditor">>], maps:is_key(RName, LegacySet)],
            #{
                sub => Sub,
                org => OrgId,
                owner => lists:any(fun(G) -> maps:get(role, G) =:= <<"owner">> end, SortedGrants),
                any => SortedGrants =/= [],
                grants => SortedGrants,
                roles => Roles
            }
    end.

permissions_of(Ctl) ->
    Grants = maps:get(grants, Ctl),
    {OrgSet, TeamSets, Paths} = lists:foldl(fun(G, {OS, TS, PM}) ->
        Perms = maps:get(perms, G),
        case maps:get(scope, G) of
            <<"org">> ->
                OS1 = lists:foldl(fun(P, A) -> A#{P => true} end, OS, Perms),
                {OS1, TS, PM};
            _ ->
                TId = maps:get(scope_id, G),
                Prev = maps:get(TId, TS, #{}),
                Next = lists:foldl(fun(P, A) -> A#{P => true} end, Prev, Perms),
                {OS, TS#{TId => Next}, PM#{TId => maps:get(path, G)}}
        end
    end, {#{}, #{}, #{}}, Grants),
    Ordered = fun(S) -> [P || P <- org_perms(), maps:is_key(P, S)] end,
    Ends = fun(S, Path) ->
        lists:foldl(fun(P, Acc) ->
            case max_expiry(Ctl, P, Path) of
                N when is_integer(N) -> Acc#{P => N};
                _ -> Acc
            end
        end, #{}, Ordered(S))
    end,
    OrgList = Ordered(OrgSet),
    TeamsMap = maps:map(fun(_K, S) -> Ordered(S) end, TeamSets),
    OrgEnds = Ends(OrgSet, null),
    TeamEnds = maps:filter(fun(_K, E) -> map_size(E) > 0 end,
        maps:map(fun(K, S) -> Ends(S, maps:get(K, Paths, null)) end, TeamSets)),
    Base = #{<<"owner">> => maps:get(owner, Ctl), <<"org">> => OrgList, <<"teams">> => TeamsMap},
    case map_size(OrgEnds) > 0 orelse map_size(TeamEnds) > 0 of
        true -> Base#{<<"expiries">> => #{<<"org">> => OrgEnds, <<"teams">> => TeamEnds}};
        false -> Base
    end.

control_holders(Conn, OrgId, Now, RoleFilter) ->
    {RoleSql, Params} = case RoleFilter of
        null -> {<<>>, [OrgId, Now]};
        R -> {<<" AND c.role_id = $3">>, [OrgId, Now, R]}
    end,
    Sql = iolist_to_binary([
        <<"SELECT om.sub FROM org_members om
             WHERE om.org_id = $1 AND om.status = 'active' AND EXISTS (
               SELECT 1 FROM org_role_bindings c
               WHERE c.org_id = om.org_id
                 AND c.scope_type IN ('org', 'team')
                 AND (c.expires_at IS NULL OR c.expires_at > $2::bigint)">>,
        RoleSql,
        <<" AND ((c.principal_type = 'user' AND c.principal_id = om.sub)
                   OR (c.principal_type = 'team' AND EXISTS (
                        SELECT 1 FROM org_teams g
                        JOIN org_teams t ON t.org_id = g.org_id
                          AND t.path >= g.path
                          AND t.path < substring(g.path, 1, char_length(g.path) - 1) || '0'
                        JOIN org_team_members tm ON tm.org_id = g.org_id AND tm.team_id = t.id AND tm.sub = om.sub
                        WHERE g.org_id = c.org_id AND g.id = c.principal_id))))">>
    ]),
    {ok, Rows} = monoid_pg_ffi:query(Conn, Sql, Params),
    [maps:get(<<"sub">>, Row) || Row <- Rows].

lineage(Conn, OrgId, Path) ->
    Sql = <<"SELECT id, path, name FROM org_teams
             WHERE org_id = $1 AND substring($2::text, 1, char_length(path)) = path
             ORDER BY depth">>,
    {ok, Rows} = monoid_pg_ffi:query(Conn, Sql, [OrgId, Path]),
    Rows.

iam_targets(Conn, OrgId, WsId, Now) ->
    Sql = <<"SELECT x.sub, MAX(CASE WHEN x.role_id = 'ws_admin' THEN 1 ELSE 0 END) AS is_admin FROM (
               SELECT a.principal_id AS sub, a.role_id
               FROM org_role_bindings a
               WHERE a.org_id = $1 AND a.scope_type = 'workspace' AND a.scope_id = $2
                 AND a.role_id IN ('ws_admin', 'ws_member')
                 AND a.principal_type = 'user'
                 AND (a.expires_at IS NULL OR a.expires_at > $3::bigint)
               UNION ALL
               SELECT tm.sub, a.role_id
               FROM org_role_bindings a
               JOIN org_teams g ON g.org_id = a.org_id AND g.id = a.principal_id
               JOIN org_teams t ON t.org_id = a.org_id
                 AND t.path >= g.path
                 AND t.path < substring(g.path, 1, char_length(g.path) - 1) || '0'
               JOIN org_team_members tm ON tm.org_id = a.org_id AND tm.team_id = t.id
               WHERE a.org_id = $1 AND a.scope_type = 'workspace' AND a.scope_id = $2
                 AND a.role_id IN ('ws_admin', 'ws_member')
                 AND a.principal_type = 'team'
                 AND (a.expires_at IS NULL OR a.expires_at > $3::bigint)
             ) x
             JOIN org_members om ON om.org_id = $1 AND om.sub = x.sub AND om.status = 'active'
             GROUP BY x.sub">>,
    {ok, Rows} = monoid_pg_ffi:query(Conn, Sql, [OrgId, WsId, Now]),
    lists:foldl(fun(R, Acc) ->
        Role = case maps:get(<<"is_admin">>, R) of
            <<"1">> -> <<"admin">>;
            _ -> <<"member">>
        end,
        Acc#{maps:get(<<"sub">>, R) => Role}
    end, #{}, Rows).

access_of(Conn, OrgId, WsId, Sub, Now) ->
    Sql = <<"SELECT CASE a.role_id WHEN 'ws_admin' THEN 'admin' ELSE 'member' END AS role,
                    a.expires_at, a.reason
             FROM org_role_bindings a
             WHERE a.org_id = $1 AND a.scope_type = 'workspace' AND a.scope_id = $2
               AND a.role_id IN ('ws_admin', 'ws_member')
               AND (a.expires_at IS NULL OR a.expires_at > $3::bigint)
               AND ((a.principal_type = 'user' AND a.principal_id = $4)
                 OR (a.principal_type = 'team' AND EXISTS (
                      SELECT 1 FROM org_teams g
                      JOIN org_teams t ON t.org_id = g.org_id
                        AND t.path >= g.path
                        AND t.path < substring(g.path, 1, char_length(g.path) - 1) || '0'
                      JOIN org_team_members tm ON tm.org_id = g.org_id AND tm.team_id = t.id AND tm.sub = $4
                      WHERE g.org_id = a.org_id AND g.id = a.principal_id)))
               AND EXISTS (SELECT 1 FROM org_members om WHERE om.org_id = a.org_id AND om.sub = $4 AND om.status = 'active')">>,
    {ok, Rows} = monoid_pg_ffi:query(Conn, Sql, [OrgId, WsId, Now, Sub]),
    [#{
        <<"role">> => maps:get(<<"role">>, R),
        <<"expires_at">> => case maps:get(<<"expires_at">>, R) of null -> null; B -> binary_to_integer(B) end,
        <<"reason">> => maps:get(<<"reason">>, R, <<>>)
    } || R <- Rows].

workspaces_naming(Conn, OrgId, Teams, Subs, At) ->
    TeamsJson = iolist_to_binary(json:encode(Teams)),
    SubsJson = iolist_to_binary(json:encode(Subs)),
    {TimeSql, Params} = case At of
        null -> {<<>>, [OrgId, TeamsJson, SubsJson]};
        T -> {<<" AND (b.expires_at IS NULL OR b.expires_at > $4::bigint)">>, [OrgId, TeamsJson, SubsJson, T]}
    end,
    Sql = <<"SELECT DISTINCT b.scope_id AS workspace FROM org_role_bindings b
             WHERE b.org_id = $1 AND b.scope_type = 'workspace'
               AND b.role_id IN ('ws_admin', 'ws_member')
               AND ((b.principal_type = 'team' AND b.principal_id IN (SELECT jsonb_array_elements_text($2::jsonb)))
                 OR (b.principal_type = 'user' AND b.principal_id IN (SELECT jsonb_array_elements_text($3::jsonb))))",
             TimeSql/binary>>,
    {ok, Rows} = monoid_pg_ffi:query(Conn, Sql, Params),
    [maps:get(<<"workspace">>, R) || R <- Rows].
