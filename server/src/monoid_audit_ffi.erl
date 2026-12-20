-module(monoid_audit_ffi).
-export([list_events/3, export_events/4, format_csv/1, format_jsonl/1]).

%% 1:1 PostgreSQL 17 implementation of `cloud/src/org-audit-store.ts`.
%% Matches filtering, operator action exclusion, tied `(created_at, id)` cursor
%% pagination, RFC 4180 CSV with formula-injection escaping, and JSONL exports.

-define(COLUMNS, [<<"id">>, <<"created_at">>, <<"actor_sub">>, <<"actor_email">>, <<"action">>, <<"target_kind">>, <<"target_id">>, <<"target_label">>, <<"detail">>]).
-define(DEFAULT_PAGE, 50).
-define(MAX_PAGE, 200).
-define(DEFAULT_EXPORT, 10000).

list_events(Conn, OrgId, QueryMap) ->
    RawLimit = maps:get(<<"limit">>, QueryMap, ?DEFAULT_PAGE),
    Limit = max(1, min(?MAX_PAGE, to_int(RawLimit, ?DEFAULT_PAGE))),
    case read_rows(Conn, OrgId, QueryMap, Limit + 1) of
        {error, _} = E -> E;
        {ok, Rows} ->
            {Events, Next} = case length(Rows) > Limit of
                true ->
                    Taken = lists:sublist(Rows, Limit),
                    Last = lists:last(Taken),
                    Cursor = iolist_to_binary([integer_to_binary(maps:get(<<"created_at">>, Last)), <<".">>, maps:get(<<"id">>, Last)]),
                    {Taken, Cursor};
                false ->
                    {Rows, null}
            end,
            {ok, #{<<"events">> => Events, <<"next_cursor">> => Next}}
    end.

export_events(Conn, OrgId, QueryMap, Format) ->
    RawMost = maps:get(<<"limit">>, QueryMap, ?DEFAULT_EXPORT),
    Limit = max(1, to_int(RawMost, ?DEFAULT_EXPORT)),
    case read_rows(Conn, OrgId, QueryMap, Limit + 1) of
        {error, _} = E -> E;
        {ok, Rows} ->
            {Taken, Truncated, Next} = case length(Rows) > Limit of
                true ->
                    Sub = lists:sublist(Rows, Limit),
                    Last = lists:last(Sub),
                    Cursor = iolist_to_binary([integer_to_binary(maps:get(<<"created_at">>, Last)), <<".">>, maps:get(<<"id">>, Last)]),
                    {Sub, true, Cursor};
                false ->
                    {Rows, false, null}
            end,
            Body = case Format of
                <<"csv">> -> format_csv(Taken);
                _ -> format_jsonl(Taken)
            end,
            {ok, #{<<"body">> => Body, <<"truncated">> => Truncated, <<"next_cursor">> => Next}}
    end.

format_jsonl([]) -> <<>>;
format_jsonl(Rows) ->
    iolist_to_binary([[json:encode(R), <<"\n">>] || R <- Rows]).

format_csv(Rows) ->
    Header = lists:join(<<",">>, ?COLUMNS),
    Lines = [lists:join(<<",">>, [csv_cell(maps:get(C, R)) || C <- ?COLUMNS]) || R <- Rows],
    iolist_to_binary([[Header, <<"\r\n">>], [[L, <<"\r\n">>] || L <- Lines]]).

csv_cell(Val) when is_integer(Val) ->
    integer_to_binary(Val);
csv_cell(Val) when is_binary(Val) ->
    Trimmed = trim_leading_spaces(Val),
    Escaped0 = case Trimmed of
        <<C, _/binary>> when C =:= $=; C =:= $+; C =:= $-; C =:= $@; C =:= $\t; C =:= $\r; C =:= $\n ->
            <<"'", Val/binary>>;
        _ ->
            Val
    end,
    NeedsQuote = binary:match(Escaped0, [<<",">>, <<"\"">>, <<"\r">>, <<"\n">>]) =/= nomatch,
    case NeedsQuote of
        true ->
            Q = binary:replace(Escaped0, <<"\"">>, <<"\"\"">>, [global]),
            <<"\"", Q/binary, "\"">>;
        false ->
            Escaped0
    end;
csv_cell(Val) ->
    csv_cell(iolist_to_binary(io_lib:format("~p", [Val]))).

trim_leading_spaces(<<" ", Rest/binary>>) -> trim_leading_spaces(Rest);
trim_leading_spaces(Bin) -> Bin.

read_rows(Conn, OrgId, Q, Limit) ->
    W0 = [
        <<"org_id = $1">>,
        <<"action NOT IN ('org.create', 'org.suspend', 'org.resume')">>
    ],
    P0 = [OrgId],
    Step1 = case maps:get(<<"cursor">>, Q, null) of
        null -> {ok, W0, P0};
        <<>> -> {ok, W0, P0};
        Cursor when is_binary(Cursor) ->
            case re:run(Cursor, <<"^([0-9]+)\\.([0-9A-Za-z_-]{1,64})$">>, [{capture, all_but_first, binary}]) of
                {match, [TsB, IdB]} ->
                    Ts = binary_to_integer(TsB),
                    I1 = integer_to_binary(length(P0) + 1),
                    I2 = integer_to_binary(length(P0) + 2),
                    Clause = iolist_to_binary([<<"(created_at < $">>, I1, <<"::bigint OR (created_at = $">>, I1, <<"::bigint AND id < $">>, I2, <<"))">>]),
                    {ok, W0 ++ [Clause], P0 ++ [Ts, IdB]};
                nomatch ->
                    {error, invalid_cursor}
            end
    end,
    case Step1 of
        {error, _} = E -> E;
        {ok, W1, P1} ->
            {W2, P2} = add_eq(<<"action">>, maps:get(<<"action">>, Q, null), W1, P1),
            {W3, P3} = case maps:get(<<"actor">>, Q, null) of
                null -> {W2, P2};
                <<>> -> {W2, P2};
                Actor when is_binary(Actor) ->
                    I = integer_to_binary(length(P2) + 1),
                    J = integer_to_binary(length(P2) + 2),
                    C = iolist_to_binary([<<"(actor_sub = $">>, I, <<" OR actor_email = $">>, J, <<")">>]),
                    {W2 ++ [C], P2 ++ [Actor, string:lowercase(Actor)]}
            end,
            {W4, P4} = add_eq(<<"target_id">>, maps:get(<<"target">>, Q, null), W3, P3),
            {W5, P5} = add_cmp(<<"created_at >=">>, maps:get(<<"from">>, Q, null), W4, P4),
            {W6, P6} = add_cmp(<<"created_at <=">>, maps:get(<<"to">>, Q, null), W5, P5),
            LimitIdx = integer_to_binary(length(P6) + 1),
            WhereSql = iolist_to_binary(lists:join(<<" AND ">>, W6)),
            Sql = iolist_to_binary([
                <<"SELECT id, created_at, actor_sub, actor_email, action, target_kind, target_id, target_label, detail FROM org_audit WHERE ">>,
                WhereSql,
                <<" ORDER BY created_at DESC, id DESC LIMIT $">>, LimitIdx, <<"::integer">>
            ]),
            case monoid_pg_ffi:query(Conn, Sql, P6 ++ [Limit]) of
                {ok, RawRows} ->
                    Rows = [R#{<<"created_at">> => binary_to_integer(maps:get(<<"created_at">>, R))} || R <- RawRows],
                    {ok, Rows};
                {error, _} = E2 -> E2
            end
    end.

add_eq(_Col, null, W, P) -> {W, P};
add_eq(_Col, <<>>, W, P) -> {W, P};
add_eq(Col, Val, W, P) when is_binary(Val) ->
    I = integer_to_binary(length(P) + 1),
    {W ++ [iolist_to_binary([Col, <<" = $">>, I])], P ++ [Val]}.

add_cmp(_Expr, null, W, P) -> {W, P};
add_cmp(Expr, Val, W, P) when is_integer(Val) ->
    I = integer_to_binary(length(P) + 1),
    {W ++ [iolist_to_binary([Expr, <<" $">>, I, <<"::bigint">>])], P ++ [Val]};
add_cmp(_Expr, _, W, P) -> {W, P}.

to_int(N, _Def) when is_integer(N) -> N;
to_int(B, Def) when is_binary(B) ->
    case re:run(B, <<"^[0-9]{1,12}$">>) of
        {match, _} -> binary_to_integer(B);
        nomatch -> Def
    end;
to_int(_, Def) -> Def.
