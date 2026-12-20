-module(monoid_ui_ffi).
-export([
    client_feature_keys/0,
    org_default_off_features/0,
    parse_ui_policy/1,
    org_policy_of/1,
    validate_org_ui_patch/2,
    policy_without_team/2,
    policy_without_users/2,
    resolve_ui_config/2,
    names_teams/1
]).

%% 1:1 implementation of workspace UI policy validation, sparse normalization,
%% pruning, and resolution from `cloud/src/directory/types.ts` and `cloud/src/types.ts`.

client_feature_keys() ->
    [
        <<"files">>, <<"machines">>, <<"jobs">>, <<"connects">>,
        <<"sessions">>, <<"prompts">>, <<"settings">>, <<"members">>,
        <<"usage">>, <<"billing">>, <<"audit">>, <<"feedback">>
    ].

org_default_off_features() ->
    [<<"feedback">>, <<"billing">>].

parse_ui_policy(null) -> null;
parse_ui_policy(undefined) -> null;
parse_ui_policy(<<>>) -> null;
parse_ui_policy(JsonBin) when is_binary(JsonBin) ->
    try
        Map = json:decode(JsonBin),
        normalize_policy(Map)
    catch _:_ -> null
    end;
parse_ui_policy(Map) when is_map(Map) ->
    normalize_policy(Map);
parse_ui_policy(_) -> null.

normalize_policy(Map) when is_map(Map) ->
    Out0 = #{},
    Out1 = case maps:get(<<"chats_mine_only">>, Map, undefined) of
        B when is_boolean(B) -> Out0#{<<"chats_mine_only">> => B};
        _ -> Out0
    end,
    Out2 = case maps:get(<<"features">>, Map, undefined) of
        FMap when is_map(FMap) ->
            ValidKeys = client_feature_keys(),
            NormF = maps:fold(fun(K, V, Acc) ->
                case lists:member(K, ValidKeys) of
                    false -> Acc;
                    true ->
                        case normalize_rule(V) of
                            undefined -> Acc;
                            NR -> Acc#{K => NR}
                        end
                end
            end, #{}, FMap),
            case map_size(NormF) > 0 of
                true -> Out1#{<<"features">> => NormF};
                false -> Out1
            end;
        _ -> Out1
    end,
    case map_size(Out2) > 0 of
        true -> Out2;
        false -> null
    end;
normalize_policy(_) -> null.

normalize_rule(<<"all">>) -> <<"all">>;
normalize_rule(<<"off">>) -> <<"off">>;
normalize_rule(<<"managers">>) -> <<"managers">>;
normalize_rule(Map) when is_map(Map) ->
    Teams = dedup_nonempty_strs(maps:get(<<"teams">>, Map, [])),
    Users = dedup_nonempty_strs(maps:get(<<"users">>, Map, [])),
    Mgrs = maps:get(<<"managers">>, Map, false) =:= true,
    case {Teams, Users, Mgrs} of
        {[], [], true} -> <<"managers">>;
        {[], [], false} -> <<"off">>;
        _ ->
            R0 = #{},
            R1 = case Teams of [] -> R0; _ -> R0#{<<"teams">> => Teams} end,
            R2 = case Users of [] -> R1; _ -> R1#{<<"users">> => Users} end,
            case Mgrs of true -> R2#{<<"managers">> => true}; false -> R2 end
    end;
normalize_rule(_) -> undefined.

org_policy_of(null) -> null;
org_policy_of(Policy) when is_map(Policy) ->
    Out0 = case maps:get(<<"chats_mine_only">>, Policy, undefined) of
        false -> #{<<"chats_mine_only">> => false};
        _ -> #{}
    end,
    DefaultOff = org_default_off_features(),
    Out1 = case maps:get(<<"features">>, Policy, undefined) of
        FMap when is_map(FMap) ->
            NormF = maps:fold(fun(K, V, Acc) ->
                IsOff = lists:member(K, DefaultOff),
                case (IsOff andalso V =:= <<"off">>) orelse ((not IsOff) andalso V =:= <<"all">>) of
                    true -> Acc;
                    false -> Acc#{K => V}
                end
            end, #{}, FMap),
            case map_size(NormF) > 0 of
                true -> Out0#{<<"features">> => NormF};
                false -> Out0
            end;
        _ -> Out0
    end,
    case map_size(Out1) > 0 of
        true -> Out1;
        false -> null
    end.

%% Returns {ok, #{next => Policy | null, teams => [TeamId], users => [UserId]}} | {error, invalid_ui_config}
validate_org_ui_patch(null, _Prev) ->
    {ok, #{next => null, teams => [], users => []}};
validate_org_ui_patch(Patch, Prev0) when is_map(Patch) ->
    Prev = case Prev0 of null -> #{}; P -> P end,
    try
        AllowedTop = [<<"chats_mine_only">>, <<"features">>],
        case lists:all(fun(K) -> lists:member(K, AllowedTop) end, maps:keys(Patch)) of
            false -> throw(invalid_ui_config);
            true -> ok
        end,
        Out0 = case maps:find(<<"chats_mine_only">>, Patch) of
            error ->
                case maps:get(<<"chats_mine_only">>, Prev, undefined) of
                    false -> #{<<"chats_mine_only">> => false};
                    _ -> #{}
                end;
            {ok, null} -> #{};
            {ok, true} -> #{};
            {ok, false} -> #{<<"chats_mine_only">> => false};
            {ok, _} -> throw(invalid_ui_config)
        end,
        PrevF = maps:get(<<"features">>, Prev, #{}),
        {NextF, NewTeams, NewUsers} = case maps:find(<<"features">>, Patch) of
            error -> {PrevF, [], []};
            {ok, null} -> {#{}, [], []};
            {ok, FMap} when is_map(FMap) ->
                ValidKeys = client_feature_keys(),
                maps:fold(fun(K, V, {FAcc, TAcc, UAcc}) ->
                    case lists:member(K, ValidKeys) of
                        false -> throw(invalid_ui_config);
                        true ->
                            case V of
                                null -> {maps:remove(K, FAcc), TAcc, UAcc};
                                _ ->
                                    {Rule, Ts, Us} = validate_rule(V),
                                    {FAcc#{K => Rule}, TAcc ++ Ts, UAcc ++ Us}
                            end
                    end
                end, {PrevF, [], []}, FMap);
            {ok, _} -> throw(invalid_ui_config)
        end,
        Out1 = case map_size(NextF) > 0 of
            true -> Out0#{<<"features">> => NextF};
            false -> Out0
        end,
        PrevTeams = all_teams_in(Prev),
        PrevUsers = all_users_in(Prev),
        DiffTeams = [T || T <- lists:usort(NewTeams), not lists:member(T, PrevTeams)],
        DiffUsers = [U || U <- lists:usort(NewUsers), not lists:member(U, PrevUsers)],
        Final = org_policy_of(case map_size(Out1) > 0 of true -> Out1; false -> null end),
        {ok, #{next => Final, teams => DiffTeams, users => DiffUsers}}
    catch
        throw:invalid_ui_config -> {error, invalid_ui_config}
    end;
validate_org_ui_patch(_, _) ->
    {error, invalid_ui_config}.

validate_rule(<<"all">>) -> {<<"all">>, [], []};
validate_rule(<<"off">>) -> {<<"off">>, [], []};
validate_rule(<<"managers">>) -> {<<"managers">>, [], []};
validate_rule(Map) when is_map(Map) ->
    Allowed = [<<"teams">>, <<"users">>, <<"managers">>],
    case lists:all(fun(K) -> lists:member(K, Allowed) end, maps:keys(Map)) of
        false -> throw(invalid_ui_config);
        true -> ok
    end,
    Teams = validate_id_list(maps:get(<<"teams">>, Map, undefined)),
    Users = validate_id_list(maps:get(<<"users">>, Map, undefined)),
    Mgrs = case maps:find(<<"managers">>, Map) of
        error -> false;
        {ok, B} when is_boolean(B) -> B;
        _ -> throw(invalid_ui_config)
    end,
    case {Teams, Users, Mgrs} of
        {[], [], true} -> {<<"managers">>, [], []};
        {[], [], false} -> {<<"off">>, [], []};
        _ ->
            R0 = #{},
            R1 = case Teams of [] -> R0; _ -> R0#{<<"teams">> => Teams} end,
            R2 = case Users of [] -> R1; _ -> R1#{<<"users">> => Users} end,
            R3 = case Mgrs of true -> R2#{<<"managers">> => true}; false -> R2 end,
            {R3, Teams, Users}
    end;
validate_rule(_) ->
    throw(invalid_ui_config).

validate_id_list(undefined) -> [];
validate_id_list(List) when is_list(List) ->
    Valid = lists:all(fun(X) -> is_binary(X) andalso byte_size(X) > 0 andalso byte_size(X) =< 200 end, List),
    case Valid of
        false -> throw(invalid_ui_config);
        true -> lists:usort(List)
    end;
validate_id_list(_) ->
    throw(invalid_ui_config).

%% Returns unchanged | Policy | null
policy_without_team(null, _TeamId) -> unchanged;
policy_without_team(Policy, TeamId) when is_map(Policy) ->
    case maps:get(<<"features">>, Policy, undefined) of
        undefined -> unchanged;
        FMap ->
            {NewF, Changed} = maps:fold(fun(K, V, {Acc, Ch}) ->
                case is_map(V) andalso maps:is_key(<<"teams">>, V) of
                    false -> {Acc#{K => V}, Ch};
                    true ->
                        Ts = maps:get(<<"teams">>, V),
                        case lists:member(TeamId, Ts) of
                            false -> {Acc#{K => V}, Ch};
                            true ->
                                Rest = [T || T <- Ts, T =/= TeamId],
                                V1 = case Rest of
                                    [] -> maps:remove(<<"teams">>, V);
                                    _ -> V#{<<"teams">> => Rest}
                                end,
                                {Acc#{K => normalize_rule(V1)}, true}
                        end
                end
            end, {#{}, false}, FMap),
            case Changed of
                false -> unchanged;
                true -> org_policy_of(Policy#{<<"features">> => NewF})
            end
    end.

policy_without_users(null, _Subs) -> unchanged;
policy_without_users(Policy, Subs) when is_map(Policy) ->
    case maps:get(<<"features">>, Policy, undefined) of
        undefined -> unchanged;
        FMap ->
            {NewF, Changed} = maps:fold(fun(K, V, {Acc, Ch}) ->
                case is_map(V) andalso maps:is_key(<<"users">>, V) of
                    false -> {Acc#{K => V}, Ch};
                    true ->
                        Us = maps:get(<<"users">>, V),
                        Rest = [U || U <- Us, not lists:member(U, Subs)],
                        case length(Rest) =:= length(Us) of
                            true -> {Acc#{K => V}, Ch};
                            false ->
                                V1 = case Rest of
                                    [] -> maps:remove(<<"users">>, V);
                                    _ -> V#{<<"users">> => Rest}
                                end,
                                {Acc#{K => normalize_rule(V1)}, true}
                        end
                end
            end, {#{}, false}, FMap),
            case Changed of
                false -> unchanged;
                true -> org_policy_of(Policy#{<<"features">> => NewF})
            end
    end.

names_teams(null) -> false;
names_teams(Policy) when is_map(Policy) ->
    all_teams_in(Policy) =/= [].

all_teams_in(Policy) ->
    FMap = maps:get(<<"features">>, Policy, #{}),
    lists:usort(lists:flatmap(fun(V) ->
        case is_map(V) of
            true -> maps:get(<<"teams">>, V, []);
            false -> []
        end
    end, maps:values(FMap))).

all_users_in(Policy) ->
    FMap = maps:get(<<"features">>, Policy, #{}),
    lists:usort(lists:flatmap(fun(V) ->
        case is_map(V) of
            true -> maps:get(<<"users">>, V, []);
            false -> []
        end
    end, maps:values(FMap))).

resolve_ui_config(Policy, #{org := IsOrg, manager := IsMgr, sub := Sub, inherited_teams := Inherited}) ->
    DefaultOff = org_default_off_features(),
    FMap = case Policy of
        null -> #{};
        M -> maps:get(<<"features">>, M, #{})
    end,
    Hidden = [K || K <- client_feature_keys(), is_hidden(maps:get(K, FMap, undefined), lists:member(K, DefaultOff), IsMgr, Sub, Inherited)],
    MineOnly = case IsMgr of
        true -> false;
        false ->
            case Policy of
                null -> IsOrg;
                M2 -> maps:get(<<"chats_mine_only">>, M2, IsOrg)
            end
    end,
    #{<<"hidden">> => Hidden, <<"chats_mine_only">> => MineOnly}.

is_hidden(undefined, IsDefaultOff, _IsMgr, _Sub, _Inherited) -> IsDefaultOff;
is_hidden(<<"off">>, _IsDefaultOff, _IsMgr, _Sub, _Inherited) -> true;
is_hidden(<<"all">>, _IsDefaultOff, _IsMgr, _Sub, _Inherited) -> false;
is_hidden(<<"managers">>, _IsDefaultOff, IsMgr, _Sub, _Inherited) -> not IsMgr;
is_hidden(Rule, _IsDefaultOff, IsMgr, Sub, Inherited) when is_map(Rule) ->
    MgrOk = IsMgr andalso maps:get(<<"managers">>, Rule, false) =:= true,
    UserOk = lists:member(Sub, maps:get(<<"users">>, Rule, [])),
    TeamOk = lists:any(fun(T) -> lists:member(T, Inherited) end, maps:get(<<"teams">>, Rule, [])),
    not (MgrOk orelse UserOk orelse TeamOk).

dedup_nonempty_strs(List) when is_list(List) ->
    lists:usort([X || X <- List, is_binary(X), byte_size(X) > 0]);
dedup_nonempty_strs(_) -> [].
