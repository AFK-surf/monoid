-module(monoid_http_ffi).
-export([start/3, stop/1, port_of/1]).

%% Minimal concurrent HTTP/1.1 server over gen_tcp (no external Hex deps).
%% Handler(MethodBin, PathBin, QueryBin, HeadersMap, BodyBin) ->
%%   {StatusInt, RespHeadersList, RespBodyBin}.

start(HostBin, Port, Handler) ->
    HostStr = binary_to_list(HostBin),
    {ok, Ip} = inet:parse_address(HostStr),
    case prim_inet:open(tcp, inet, stream) of
        {error, Reason} ->
            {error, Reason};
        {ok, LSock} ->
            ok = prim_inet:setopts(LSock, [{mode, binary}, {active, false}, {packet, raw}, {reuseaddr, true}]),
            case prim_inet:bind(LSock, Ip, Port) of
                {error, Reason} ->
                    catch prim_inet:close(LSock),
                    {error, Reason};
                {ok, ActualPort} ->
                    case prim_inet:listen(LSock, 128) of
                        {error, Reason} ->
                            catch prim_inet:close(LSock),
                            {error, Reason};
                        ok ->
                            Pid = spawn(fun() -> accept_loop(LSock, Handler) end),
                            {ok, {LSock, Pid, ActualPort}}
                    end
            end
    end.

stop({LSock, Pid, _Port}) ->
    exit(Pid, shutdown),
    catch prim_inet:close(LSock),
    ok.

port_of({_LSock, _Pid, Port}) ->
    Port.

accept_loop(LSock, Handler) ->
    case prim_inet:accept(LSock) of
        {ok, Sock} ->
            _ = prim_inet:setopts(Sock, [{mode, binary}, {active, false}, {packet, raw}]),
            spawn(fun() -> handle_conn(Sock, Handler) end),
            accept_loop(LSock, Handler);
        {error, closed} ->
            ok;
        {error, Reason} when Reason =:= emfile; Reason =:= enfile ->
            %% Back off briefly on descriptor exhaustion instead of spinning a CPU core.
            receive after 50 -> ok end,
            accept_loop(LSock, Handler);
        {error, _} ->
            accept_loop(LSock, Handler)
    end.

handle_conn(Sock, Handler) ->
    try
        case read_request(Sock, <<>>) of
            {ok, Method, Path, Query, Headers, Body} ->
                {Status, ExtraHeaders, RespBody} =
                    try Handler(Method, Path, Query, Headers, Body)
                    catch
                        Class:Reason:Stack ->
                            io:format(standard_error, "monoid_http_ffi: handler exception ~p:~p ~p~n", [Class, Reason, Stack]),
                            {500, [{<<"content-type">>, <<"application/json">>}], <<"{\"error\":\"internal_error\"}">>}
                    end,
                send_response(Sock, Status, ExtraHeaders, RespBody);
            {error, too_large} ->
                send_response(Sock, 413, [{<<"content-type">>, <<"application/json">>}], <<"{\"error\":\"payload_too_large\"}">>);
            {error, bad_request} ->
                send_response(Sock, 400, [{<<"content-type">>, <<"application/json">>}], <<"{\"error\":\"invalid_request\"}">>);
            {error, closed} ->
                ok
        end
    after
        catch prim_inet:close(Sock)
    end.

read_request(Sock, Buf) ->
    case binary:match(Buf, <<"\r\n\r\n">>) of
        nomatch when byte_size(Buf) > 65536 ->
            {error, too_large};
        nomatch ->
            case prim_inet:recv(Sock, 0, 10000) of
                {ok, Chunk} -> read_request(Sock, <<Buf/binary, Chunk/binary>>);
                {error, _} -> {error, closed}
            end;
        {Pos, 4} ->
            Head = binary:part(Buf, 0, Pos),
            Rest = binary:part(Buf, Pos + 4, byte_size(Buf) - Pos - 4),
            case binary:split(Head, <<"\r\n">>, [global]) of
                [ReqLine | HeaderLines] ->
                    case binary:split(ReqLine, <<" ">>, [global]) of
                        [Method, Target | _] ->
                            Headers = parse_headers(HeaderLines, #{}),
                            {Path, Query} = split_target(Target),
                            ContentLen = case maps:get(<<"content-length">>, Headers, undefined) of
                                undefined -> 0;
                                CL ->
                                    case catch binary_to_integer(string:trim(CL)) of
                                        N when is_integer(N), N >= 0 -> N;
                                        _ -> -1
                                    end
                            end,
                            if
                                ContentLen < 0 ->
                                    {error, bad_request};
                                ContentLen > 16777216 ->
                                    {error, too_large};
                                true ->
                                    case read_body(Sock, Rest, ContentLen) of
                                        {ok, Body} -> {ok, Method, Path, Query, Headers, Body};
                                        {error, _} = E -> E
                                    end
                            end;
                        _ ->
                            {error, bad_request}
                    end;
                _ ->
                    {error, bad_request}
            end
    end.

read_body(_Sock, Buf, Need) when byte_size(Buf) >= Need ->
    {ok, binary:part(Buf, 0, Need)};
read_body(Sock, Buf, Need) ->
    case prim_inet:recv(Sock, 0, 10000) of
        {ok, Chunk} -> read_body(Sock, <<Buf/binary, Chunk/binary>>, Need);
        {error, _} -> {error, closed}
    end.

parse_headers([], Acc) -> Acc;
parse_headers([Line | Rest], Acc) ->
    case binary:split(Line, <<":">>) of
        [K, V] ->
            Key = string:lowercase(string:trim(K)),
            Val = string:trim(V),
            parse_headers(Rest, Acc#{Key => Val});
        _ ->
            parse_headers(Rest, Acc)
    end.

split_target(Target) ->
    case binary:split(Target, <<"?">>) of
        [Path, Query] -> {Path, Query};
        [Path] -> {Path, <<>>}
    end.

send_response(Sock, Status, ExtraHeaders, Body) ->
    BodyBin = iolist_to_binary(Body),
    Reason = status_reason(Status),
    HasCT = lists:any(fun({K, _}) -> string:lowercase(K) =:= <<"content-type">> end, ExtraHeaders),
    BaseHeaders = [
        {<<"content-length">>, integer_to_binary(byte_size(BodyBin))},
        {<<"connection">>, <<"close">>}
        | case HasCT of true -> []; false -> [{<<"content-type">>, <<"application/json">>}] end
    ],
    HeaderLines = [[K, <<": ">>, V, <<"\r\n">>] || {K, V} <- ExtraHeaders ++ BaseHeaders],
    Resp = [
        <<"HTTP/1.1 ">>, integer_to_binary(Status), <<" ">>, Reason, <<"\r\n">>,
        HeaderLines,
        <<"\r\n">>,
        BodyBin
    ],
    prim_inet:send(Sock, Resp).

status_reason(200) -> <<"OK">>;
status_reason(201) -> <<"Created">>;
status_reason(202) -> <<"Accepted">>;
status_reason(204) -> <<"No Content">>;
status_reason(400) -> <<"Bad Request">>;
status_reason(401) -> <<"Unauthorized">>;
status_reason(403) -> <<"Forbidden">>;
status_reason(404) -> <<"Not Found">>;
status_reason(409) -> <<"Conflict">>;
status_reason(413) -> <<"Payload Too Large">>;
status_reason(429) -> <<"Too Many Requests">>;
status_reason(500) -> <<"Internal Server Error">>;
status_reason(503) -> <<"Service Unavailable">>;
status_reason(504) -> <<"Gateway Timeout">>;
status_reason(_) -> <<"Error">>.
