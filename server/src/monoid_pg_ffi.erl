-module(monoid_pg_ffi).
-export([
    connect/5,
    close/1,
    set_owner/2,
    exec_simple/2,
    query/3,
    backend_pid/1,
    server_version_num/1,
    with_tx/2,
    begin_tx/1,
    commit_tx/1,
    rollback_tx/1
]).

%% Pure-Erlang PostgreSQL v3 wire-protocol client.
%% Supports trust (0), cleartext (3), and SCRAM-SHA-256 (10/11/12).
%% Intentionally sets no RLS context; returns SQLSTATE error codes accurately
%% and reports {error, outcome_unknown} if the socket drops during COMMIT.

-record(pg, {
    sock :: gen_tcp:socket(),
    pid = 0 :: integer(),
    ver = 0 :: integer()
}).

connect(HostBin, Port, UserBin, PassBin, DbBin) ->
    Host = binary_to_list(HostBin),
    User = to_bin(UserBin),
    Pass = to_bin(PassBin),
    Db = to_bin(DbBin),
    case resolve_ipv4(Host) of
        {error, Reason} ->
            {error, {connect_failed, fmt_reason(Reason)}};
        {ok, Ip} ->
            case prim_inet:open(tcp, inet, stream) of
                {error, Reason} ->
                    {error, {connect_failed, fmt_reason(Reason)}};
                {ok, Sock} ->
                    ok = prim_inet:setopts(Sock, [{mode, binary}, {active, false}, {packet, raw}, {nodelay, true}]),
                    case prim_inet:connect(Sock, Ip, Port, 5000) of
                        {error, Reason} ->
                            catch prim_inet:close(Sock),
                            {error, {connect_failed, fmt_reason(Reason)}};
                        ok ->
                            Params = [
                                <<"user">>, 0, User, 0,
                                <<"database">>, 0, Db, 0,
                                <<"client_encoding">>, 0, <<"UTF8">>, 0,
                                0
                            ],
                            Payload = iolist_to_binary([<<196608:32/big>>, Params]),
                            Len = byte_size(Payload) + 4,
                            case prim_inet:send(Sock, <<Len:32/big, Payload/binary>>) of
                                {error, Reason} ->
                                    catch prim_inet:close(Sock),
                                    {error, {connect_failed, fmt_reason(Reason)}};
                                ok ->
                                    case auth_loop(Sock, User, Pass, #{}) of
                                        {ok, State} ->
                                            {ok, State#pg{sock = Sock}};
                                        {error, _} = Err ->
                                            catch prim_inet:close(Sock),
                                            Err
                                    end
                            end
                    end
            end
    end.

resolve_ipv4(Host) ->
    case inet:parse_address(Host) of
        {ok, Ip} -> {ok, Ip};
        {error, _} -> inet:getaddr(Host, inet)
    end.

close(#pg{sock = Sock}) ->
    catch prim_inet:send(Sock, <<"X", 4:32/big>>),
    catch prim_inet:close(Sock),
    ok.

%% Transfer port ownership between ephemeral HTTP handler processes and the pool
%% registry actor without performing any DB/socket I/O inside the pool actor.
set_owner(#pg{sock = Sock}, NewOwner) ->
    try
        true = erlang:port_connect(Sock, NewOwner),
        unlink(Sock),
        ok
    catch
        _:_ -> {error, closed}
    end.

backend_pid(#pg{pid = Pid}) ->
    Pid.

server_version_num(#pg{ver = Ver}) ->
    Ver.

begin_tx(Conn) ->
    case exec_simple(Conn, <<"BEGIN">>) of
        {ok, _} -> ok;
        {error, _} = E -> E
    end.

commit_tx(#pg{sock = Sock} = Conn) ->
    case send_simple(Sock, <<"COMMIT">>) of
        {error, Reason} ->
            %% May or may not have reached PostgreSQL cleanly before write failure.
            {error, {outcome_unknown, fmt_reason(Reason)}};
        ok ->
            case drain_simple_tagged(Sock, [], undefined, undefined) of
                {ok, _Rows, <<"COMMIT">>} -> ok;
                {ok, _Rows, OtherTag} ->
                    io:format(standard_error, "monoid_pg_ffi: unexpected COMMIT tag=~p~n", [OtherTag]),
                    {error, {pg_error, <<"25P02">>, <<"unexpected_commit_tag">>}};
                {error, {pg_error, Code, Msg}} ->
                    _ = try rollback_tx(Conn) catch _:_ -> ok end,
                    {error, {pg_error, Code, Msg}};
                {error, {io_error, Reason}} ->
                    %% Socket dropped after COMMIT was sent: outcome is genuinely unknown!
                    {error, {outcome_unknown, Reason}}
            end
    end.

rollback_tx(Conn) ->
    _ = exec_simple(Conn, <<"ROLLBACK">>),
    ok.

with_tx(Conn, Fun) ->
    case begin_tx(Conn) of
        {error, _} = E -> E;
        ok ->
            try Fun(Conn) of
                {ok, Val} ->
                    case commit_tx(Conn) of
                        ok -> {ok, Val};
                        {error, _} = CE -> CE
                    end;
                {error, _} = Err ->
                    rollback_tx(Conn),
                    Err
            catch
                Class:Reason:Stack ->
                    rollback_tx(Conn),
                    io:format(standard_error, "monoid_pg_ffi: tx exception ~p:~p ~p~n", [Class, Reason, Stack]),
                    {error, {internal_exception, <<"internal_error">>}}
            end
    end.

exec_simple(#pg{sock = Sock}, SqlBin) ->
    Sql = to_bin(SqlBin),
    case send_simple(Sock, Sql) of
        {error, Reason} -> {error, {io_error, fmt_reason(Reason)}};
        ok -> drain_simple(Sock, [], undefined)
    end.

send_simple(Sock, Sql) ->
    Len = byte_size(Sql) + 5,
    prim_inet:send(Sock, <<"Q", Len:32/big, Sql/binary, 0>>).

%% Extended query protocol with text parameters ($1, $2, ...).
%% Params elements: null | binary() | integer() | boolean() | list().
query(#pg{sock = Sock}, SqlBin, Params) when is_list(Params) ->
    Sql = to_bin(SqlBin),
    NumParams = length(Params),
    ParseBody = iolist_to_binary([0, Sql, 0, <<0:16/big>>]),
    ParseLen = byte_size(ParseBody) + 4,
    EncodedParams = [encode_param(P) || P <- Params],
    BindBody = iolist_to_binary([
        0, 0,                         %% portal "", stmt ""
        <<0:16/big>>,                 %% all param formats text
        <<NumParams:16/big>>,
        EncodedParams,
        <<0:16/big>>                  %% all result formats text
    ]),
    BindLen = byte_size(BindBody) + 4,
    DescBody = <<"P", 0>>,
    DescLen = byte_size(DescBody) + 4,
    ExecBody = <<0, 0:32/big>>,
    ExecLen = byte_size(ExecBody) + 4,
    Sync = <<"S", 4:32/big>>,
    Packet = [
        <<"P", ParseLen:32/big, ParseBody/binary>>,
        <<"B", BindLen:32/big, BindBody/binary>>,
        <<"D", DescLen:32/big, DescBody/binary>>,
        <<"E", ExecLen:32/big, ExecBody/binary>>,
        Sync
    ],
    case prim_inet:send(Sock, Packet) of
        {error, Reason} -> {error, {io_error, fmt_reason(Reason)}};
        ok -> drain_extended(Sock, [], [], undefined)
    end.

encode_param(null) -> <<-1:32/big-signed>>;
encode_param(undefined) -> <<-1:32/big-signed>>;
encode_param(true) -> <<1:32/big, "t">>;
encode_param(false) -> <<1:32/big, "f">>;
encode_param(N) when is_integer(N) ->
    B = integer_to_binary(N),
    <<(byte_size(B)):32/big, B/binary>>;
encode_param(B) when is_binary(B) ->
    <<(byte_size(B)):32/big, B/binary>>;
encode_param(L) when is_list(L) ->
    B = unicode:characters_to_binary(L),
    <<(byte_size(B)):32/big, B/binary>>.

%% ── Authentication ──────────────────────────────────────────────────────

auth_loop(Sock, User, Pass, Meta) ->
    case recv_msg(Sock) of
        {error, Reason} ->
            {error, {connect_failed, fmt_reason(Reason)}};
        {ok, $R, <<0:32/big>>} ->
            {error, {connect_failed, <<"scram_required_unexpected_auth_ok">>}};
        {ok, $R, <<3:32/big>>} ->
            {error, {connect_failed, <<"cleartext_auth_refused">>}};
        {ok, $R, <<10:32/big, _Mechs/binary>>} ->
            scram_auth(Sock, User, Pass, Meta);
        {ok, $E, Body} ->
            {Code, Msg} = parse_error(Body),
            {error, {pg_error, Code, Msg}};
        {ok, Type, _} ->
            {error, {connect_failed, iolist_to_binary(io_lib:format("unexpected_auth_msg_~c", [Type]))}}
    end.

wait_auth_ok(Sock, Meta) ->
    case recv_msg(Sock) of
        {error, Reason} ->
            {error, {connect_failed, fmt_reason(Reason)}};
        {ok, $R, <<0:32/big>>} ->
            auth_wait_ready(Sock, Meta);
        {ok, $E, Body} ->
            {Code, Msg} = parse_error(Body),
            {error, {pg_error, Code, Msg}};
        {ok, Type, _} ->
            {error, {connect_failed, iolist_to_binary(io_lib:format("unexpected_post_scram_msg_~c", [Type]))}}
    end.

auth_wait_ready(Sock, Meta) ->
    case recv_msg(Sock) of
        {error, Reason} ->
            {error, {connect_failed, fmt_reason(Reason)}};
        {ok, $K, <<Pid:32/big, _Secret:32/big>>} ->
            auth_wait_ready(Sock, Meta#{pid => Pid});
        {ok, $S, Body} ->
            case parse_cstrs(Body) of
                [<<"server_version">>, VerBin | _] ->
                    Ver = parse_server_version(VerBin),
                    auth_wait_ready(Sock, Meta#{ver => Ver});
                _ ->
                    auth_wait_ready(Sock, Meta)
            end;
        {ok, $Z, _Status} ->
            {ok, #pg{
                pid = maps:get(pid, Meta, 0),
                ver = maps:get(ver, Meta, 0)
            }};
        {ok, $E, Body} ->
            {Code, Msg} = parse_error(Body),
            {error, {pg_error, Code, Msg}};
        {ok, _, _} ->
            auth_wait_ready(Sock, Meta)
    end.

scram_auth(Sock, _User, Pass, Meta) ->
    NonceBytes = monoid_sys_ffi:strong_rand_bytes(18),
    ClientNonce = base64:encode(NonceBytes),
    ClientFirstBare = <<"n=,r=", ClientNonce/binary>>,
    ClientFirst = <<"n,,", ClientFirstBare/binary>>,
    Mech = <<"SCRAM-SHA-256", 0>>,
    InitBody = <<Mech/binary, (byte_size(ClientFirst)):32/big, ClientFirst/binary>>,
    ok = prim_inet:send(Sock, <<"p", (byte_size(InitBody) + 4):32/big, InitBody/binary>>),
    case recv_msg(Sock) of
        {ok, $R, <<11:32/big, ServerFirst/binary>>} ->
            KV = parse_scram_kv(ServerFirst),
            ServerNonce = maps:get(<<"r">>, KV),
            CNLen = byte_size(ClientNonce),
            case byte_size(ServerNonce) > CNLen andalso binary:part(ServerNonce, 0, CNLen) =:= ClientNonce of
                false ->
                    {error, {connect_failed, <<"scram_nonce_mismatch">>}};
                true ->
                    Salt = base64:decode(maps:get(<<"s">>, KV)),
                    Iter = binary_to_integer(maps:get(<<"i">>, KV)),
                    SaltedPass = monoid_sys_ffi:pbkdf2_sha256(Pass, Salt, Iter),
                    ClientKey = monoid_sys_ffi:hmac_sha256(SaltedPass, <<"Client Key">>),
                    StoredKey = monoid_sys_ffi:sha256(ClientKey),
                    ChannelBinding = base64:encode(<<"n,,">>),
                    ClientFinalNoProof = <<"c=", ChannelBinding/binary, ",r=", ServerNonce/binary>>,
                    AuthMessage = <<ClientFirstBare/binary, ",", ServerFirst/binary, ",", ClientFinalNoProof/binary>>,
                    ClientSig = monoid_sys_ffi:hmac_sha256(StoredKey, AuthMessage),
                    ClientProof = xor_bins(ClientKey, ClientSig),
                    ClientFinal = <<ClientFinalNoProof/binary, ",p=", (base64:encode(ClientProof))/binary>>,
                    ok = prim_inet:send(Sock, <<"p", (byte_size(ClientFinal) + 4):32/big, ClientFinal/binary>>),
                    case recv_msg(Sock) of
                        {ok, $R, <<12:32/big, ServerFinal/binary>>} ->
                            SFinalKV = parse_scram_kv(ServerFinal),
                            case maps:find(<<"v">>, SFinalKV) of
                                {ok, ServerV} ->
                                    ServerKey = monoid_sys_ffi:hmac_sha256(SaltedPass, <<"Server Key">>),
                                    ExpectedSig = monoid_sys_ffi:hmac_sha256(ServerKey, AuthMessage),
                                    GotSig = try base64:decode(ServerV) catch _:_ -> <<>> end,
                                    case monoid_sys_ffi:ct_equal(GotSig, ExpectedSig) of
                                        true -> wait_auth_ok(Sock, Meta);
                                        false -> {error, {connect_failed, <<"scram_server_signature_mismatch">>}}
                                    end;
                                error ->
                                    {error, {connect_failed, <<"scram_missing_server_signature">>}}
                            end;
                        {ok, $E, Body} ->
                            {Code, Msg} = parse_error(Body),
                            {error, {pg_error, Code, Msg}};
                        {error, Reason} ->
                            {error, {connect_failed, fmt_reason(Reason)}}
                    end
            end;
        {ok, $E, Body} ->
            {Code, Msg} = parse_error(Body),
            {error, {pg_error, Code, Msg}};
        {error, Reason} ->
            {error, {connect_failed, fmt_reason(Reason)}}
    end.

parse_scram_kv(Bin) ->
    Parts = binary:split(Bin, <<",">>, [global]),
    lists:foldl(fun(P, Acc) ->
        case binary:split(P, <<"=">>) of
            [K, V] -> Acc#{K => V};
            _ -> Acc
        end
    end, #{}, Parts).

xor_bins(A, B) ->
    list_to_binary([X bxor Y || {X, Y} <- lists:zip(binary_to_list(A), binary_to_list(B))]).

%% ── Query draining ──────────────────────────────────────────────────────

drain_simple(Sock, Rows, Err) ->
    case drain_simple_tagged(Sock, Rows, Err, undefined) of
        {ok, Out, _Tag} -> {ok, Out};
        {error, _} = E -> E
    end.

drain_simple_tagged(Sock, Rows, Err, Tag) ->
    case recv_msg(Sock) of
        {error, Reason} ->
            {error, {io_error, fmt_reason(Reason)}};
        {ok, $D, Body} ->
            drain_simple_tagged(Sock, [parse_row(Body) | Rows], Err, Tag);
        {ok, $C, Body} ->
            CmdTag = case binary:split(Body, <<0>>) of
                [T | _] -> T;
                _ -> Body
            end,
            drain_simple_tagged(Sock, Rows, Err, CmdTag);
        {ok, $E, Body} ->
            {Code, Msg} = parse_error(Body),
            drain_simple_tagged(Sock, Rows, {pg_error, Code, Msg}, Tag);
        {ok, $Z, _Status} ->
            case Err of
                undefined -> {ok, lists:reverse(Rows), Tag};
                _ -> {error, Err}
            end;
        {ok, _, _} ->
            drain_simple_tagged(Sock, Rows, Err, Tag)
    end.

drain_extended(Sock, Cols, Rows, Err) ->
    case recv_msg(Sock) of
        {error, Reason} ->
            {error, {io_error, fmt_reason(Reason)}};
        {ok, $T, Body} ->
            drain_extended(Sock, parse_row_desc(Body), Rows, Err);
        {ok, $D, Body} ->
            Values = parse_row(Body),
            Row = lists:zip(Cols, Values),
            drain_extended(Sock, Cols, [maps:from_list(Row) | Rows], Err);
        {ok, $E, Body} ->
            {Code, Msg} = parse_error(Body),
            drain_extended(Sock, Cols, Rows, {pg_error, Code, Msg});
        {ok, $Z, _Status} ->
            case Err of
                undefined -> {ok, lists:reverse(Rows)};
                _ -> {error, Err}
            end;
        {ok, _, _} ->
            drain_extended(Sock, Cols, Rows, Err)
    end.

recv_msg(Sock) ->
    case prim_inet:recv(Sock, 5, 10000) of
        {error, Reason} -> {error, Reason};
        {ok, <<Type:8, Len:32/big>>} when Len >= 4 ->
            BodyLen = Len - 4,
            case BodyLen of
                0 -> {ok, Type, <<>>};
                _ ->
                    case prim_inet:recv(Sock, BodyLen, 10000) of
                        {ok, Body} -> {ok, Type, Body};
                        {error, Reason} -> {error, Reason}
                    end
            end;
        {ok, _} ->
            {error, malformed_header}
    end.

parse_row_desc(<<Count:16/big, Rest/binary>>) ->
    parse_cols(Count, Rest, []).

parse_cols(0, _Rest, Acc) ->
    lists:reverse(Acc);
parse_cols(N, Bin, Acc) ->
    [Name, After] = binary:split(Bin, <<0>>),
    <<_TableOid:32, _AttrNum:16, _TypeOid:32, _TypeLen:16, _TypeMod:32, _Fmt:16, Rest/binary>> = After,
    parse_cols(N - 1, Rest, [Name | Acc]).

parse_row(<<Count:16/big, Rest/binary>>) ->
    parse_fields(Count, Rest, []).

parse_fields(0, _Rest, Acc) ->
    lists:reverse(Acc);
parse_fields(N, <<-1:32/big-signed, Rest/binary>>, Acc) ->
    parse_fields(N - 1, Rest, [null | Acc]);
parse_fields(N, <<Len:32/big, Val:Len/binary, Rest/binary>>, Acc) ->
    parse_fields(N - 1, Rest, [Val | Acc]).

parse_error(Bin) ->
    Fields = parse_error_fields(Bin, #{}),
    {maps:get($C, Fields, <<"INTERNAL">>), maps:get($M, Fields, <<"unknown error">>)}.

parse_error_fields(<<0>>, Acc) -> Acc;
parse_error_fields(<<>>, Acc) -> Acc;
parse_error_fields(<<Key:8, Rest/binary>>, Acc) ->
    case binary:split(Rest, <<0>>) of
        [Val, Next] -> parse_error_fields(Next, Acc#{Key => Val});
        _ -> Acc
    end.

parse_cstrs(Bin) ->
    [P || P <- binary:split(Bin, <<0>>, [global]), P =/= <<>>].

parse_server_version(VerBin) ->
    case re:run(VerBin, <<"^([0-9]+)\\.([0-9]+)">>, [{capture, all_but_first, binary}]) of
        {match, [MajB, MinB]} ->
            binary_to_integer(MajB) * 10000 + binary_to_integer(MinB);
        _ ->
            case re:run(VerBin, <<"^([0-9]+)">>, [{capture, all_but_first, binary}]) of
                {match, [MajB]} -> binary_to_integer(MajB) * 10000;
                _ -> 0
            end
    end.

to_bin(B) when is_binary(B) -> B;
to_bin(L) when is_list(L) -> unicode:characters_to_binary(L).

fmt_reason(R) ->
    iolist_to_binary(io_lib:format("~p", [R])).
