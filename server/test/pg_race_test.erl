-module(pg_race_test).
-export([run_quick/1, run_full/1]).

%% PostgreSQL 17 integration, composite-FK, audit-rollback, and explicit-barrier
%% concurrency race PBT.
%% Zero `sleep` or `setTimeout`: barriers synchronize strictly via PG row locks
%% observed in `pg_locks` (`granted = false`) on distinct `pg_backend_pid()`.

run_quick(Cfg) ->
    {ok, Ctrl} = connect(Cfg),
    {ok, C2} = connect(Cfg),
    try
        assert_env(Ctrl, C2),
        assert_no_rls(Ctrl),
        assert_composite_fk_rejected(Ctrl),
        io:format("PG_QUICK_OK ver=~p pids=~p,~p~n", [
            monoid_pg_ffi:server_version_num(Ctrl),
            monoid_pg_ffi:backend_pid(Ctrl),
            monoid_pg_ffi:backend_pid(C2)
        ]),
        ok
    after
        monoid_pg_ffi:close(Ctrl),
        monoid_pg_ffi:close(C2)
    end.

run_full(Cfg) ->
    {ok, Ctrl} = connect(Cfg),
    {ok, C2} = connect(Cfg),
    try
        assert_env(Ctrl, C2),
        assert_no_rls(Ctrl),
        assert_composite_fk_rejected(Ctrl),
        assert_audit_fault_rolls_back(Cfg, Ctrl),
        race_last_owner(Cfg, Ctrl),
        race_last_seat(Cfg, Ctrl),
        race_same_version_cas(Cfg, Ctrl),
        race_agent_cas(Cfg, Ctrl),
        race_revoke_vs_issue(Cfg, Ctrl),
        race_credential_limit_vs_revoke(Cfg, Ctrl),
        assert_cross_org_nonblocking(Cfg, Ctrl),
        assert_commit_disconnect_outcome_unknown(Cfg, Ctrl),
        io:format("PG_RACE_FULL_OK ver=~p~n", [monoid_pg_ffi:server_version_num(Ctrl)]),
        ok
    after
        monoid_pg_ffi:close(Ctrl),
        monoid_pg_ffi:close(C2)
    end.

connect(#{host := H, port := P, user := U, pass := Pw, db := D}) ->
    monoid_pg_ffi:connect(H, P, U, Pw, D).

assert_env(C1, C2) ->
    Otp = monoid_sys_ffi:otp_release(),
    true = binary:match(Otp, <<"29">>) =:= {0, 2},
    Ver = monoid_pg_ffi:server_version_num(C1),
    true = (Ver >= 170000 andalso Ver < 180000),
    Pid1 = monoid_pg_ffi:backend_pid(C1),
    Pid2 = monoid_pg_ffi:backend_pid(C2),
    true = (Pid1 > 0 andalso Pid2 > 0 andalso Pid1 =/= Pid2),
    ok.

assert_no_rls(Conn) ->
    {ok, Rows} = monoid_pg_ffi:query(Conn,
        <<"SELECT relname, relrowsecurity FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind = 'r'">>, []),
    true = length(Rows) >= 12,
    lists:foreach(fun(R) ->
        <<"f">> = maps:get(<<"relrowsecurity">>, R)
    end, Rows),
    ok.

mk_user(Conn, Sub, Email) ->
    {ok, true} = monoid_orgs_ffi:ensure_user(Conn, Sub, Email, Sub),
    ok.

mk_org(Conn, OwnerSub, OwnerEmail, MaxSeats) ->
    mk_user(Conn, OwnerSub, OwnerEmail),
    {ok, Org} = monoid_orgs_ffi:admin_create_org(Conn, <<"system">>, #{
        <<"name">> => <<"Race Org">>,
        <<"owner_email">> => OwnerEmail,
        <<"max_seats">> => MaxSeats,
        <<"max_workspaces">> => 10,
        <<"max_stations">> => 10,
        <<"max_rigs">> => 10
    }),
    maps:get(<<"id">>, Org).

assert_composite_fk_rejected(Conn) ->
    Tag = monoid_sys_ffi:new_id(<<"fk_">>),
    OrgA = mk_org(Conn, <<Tag/binary, "_oa">>, <<Tag/binary, "_a@example.com">>, 10),
    OrgB = mk_org(Conn, <<Tag/binary, "_ob">>, <<Tag/binary, "_b@example.com">>, 10),
    Now = monoid_sys_ffi:now_seconds(),
    {ok, TeamB} = monoid_orgs_ffi:create_team(Conn, OrgB, <<Tag/binary, "_ob">>, #{<<"name">> => <<"TeamB">>}, Now),
    {ok, WsB} = monoid_orgs_ffi:create_org_workspace(Conn, OrgB, <<Tag/binary, "_ob">>, #{<<"name">> => <<"WsB">>}, Now),
    {ok, PoolA} = monoid_orgs_ffi:create_pool(Conn, OrgA, <<Tag/binary, "_oa">>, #{<<"name">> => <<"PoolA">>}, Now),
    TeamBId = maps:get(<<"id">>, TeamB),
    WsBId = maps:get(<<"id">>, WsB),
    PoolAId = maps:get(<<"id">>, PoolA),

    %% Cross-tenant team membership FK MUST be rejected with SQLSTATE 23503
    {error, {pg_error, <<"23503">>, _}} = monoid_pg_ffi:query(Conn,
        <<"INSERT INTO org_team_members (org_id, team_id, sub, added_at) VALUES ($1, $2, $3, $4::bigint)">>,
        [OrgA, TeamBId, <<Tag/binary, "_oa">>, Now]),

    %% Cross-tenant pool->workspace FK MUST be rejected with SQLSTATE 23503
    {error, {pg_error, <<"23503">>, _}} = monoid_pg_ffi:query(Conn,
        <<"INSERT INTO org_pool_workspaces (org_id, pool_id, workspace_id, allow_vault_inject, granted_by, created_at)
           VALUES ($1, $2, $3, FALSE, 'test', $4::bigint)">>,
        [OrgA, PoolAId, WsBId, Now]),
    ok.

assert_audit_fault_rolls_back(Cfg, Ctrl) ->
    Tag = monoid_sys_ffi:new_id(<<"aud_">>),
    Owner = <<Tag/binary, "_o">>,
    Org = mk_org(Ctrl, Owner, <<Tag/binary, "@example.com">>, 10),
    Now = monoid_sys_ffi:now_seconds(),
    {ok, _} = monoid_pg_ffi:exec_simple(Ctrl,
        <<"CREATE OR REPLACE FUNCTION fail_injected_audit() RETURNS trigger AS $$
           BEGIN
             IF NEW.target_label = 'FAULT_INJECT_AUDIT' THEN
               RAISE EXCEPTION 'audit_fault_injected';
             END IF;
             RETURN NEW;
           END;
           $$ LANGUAGE plpgsql">>),
    {ok, _} = monoid_pg_ffi:exec_simple(Ctrl,
        <<"DROP TRIGGER IF EXISTS trg_fail_injected_audit ON org_audit">>),
    {ok, _} = monoid_pg_ffi:exec_simple(Ctrl,
        <<"CREATE TRIGGER trg_fail_injected_audit BEFORE INSERT ON org_audit
           FOR EACH ROW EXECUTE FUNCTION fail_injected_audit()">>),
    try
        {ok, C} = connect(Cfg),
        {error, {500, _}} = monoid_orgs_ffi:create_team(C, Org, Owner, #{<<"name">> => <<"FAULT_INJECT_AUDIT">>}, Now),
        monoid_pg_ffi:close(C),
        %% Verify business write rolled back cleanly!
        {ok, []} = monoid_pg_ffi:query(Ctrl,
            <<"SELECT id FROM org_teams WHERE org_id = $1 AND name = 'FAULT_INJECT_AUDIT'">>, [Org]),
        ok
    after
        _ = monoid_pg_ffi:exec_simple(Ctrl, <<"DROP TRIGGER IF EXISTS trg_fail_injected_audit ON org_audit">>),
        _ = monoid_pg_ffi:exec_simple(Ctrl, <<"DROP FUNCTION IF EXISTS fail_injected_audit()">>)
    end.

%% Explicit barrier: Ctrl holds `orgs` row FOR UPDATE until all worker PIDs appear
%% in `pg_locks` with `granted = false`.
wait_until_blocked(Ctrl, TargetPids, 0) ->
    error({barrier_timeout, TargetPids, monoid_pg_ffi:query(Ctrl, <<"SELECT pid, mode, granted FROM pg_locks">>, [])});
wait_until_blocked(Ctrl, TargetPids, Tries) ->
    AllBlocked = lists:all(fun(Pid) ->
        case monoid_pg_ffi:query(Ctrl, <<"SELECT 1 FROM pg_locks WHERE pid = $1::integer AND NOT granted LIMIT 1">>, [Pid]) of
            {ok, [_]} -> true;
            _ -> false
        end
    end, TargetPids),
    case AllBlocked of
        true -> ok;
        false ->
            erlang:yield(),
            wait_until_blocked(Ctrl, TargetPids, Tries - 1)
    end.

run_barrier_race(Cfg, Ctrl, OrgId, FunList) ->
    Parent = self(),
    ok = monoid_pg_ffi:begin_tx(Ctrl),
    {ok, [_]} = monoid_pg_ffi:query(Ctrl, <<"SELECT id FROM orgs WHERE id = $1 FOR UPDATE">>, [OrgId]),
    Workers = lists:map(fun(Fun) ->
        {ok, Conn} = connect(Cfg),
        PgPid = monoid_pg_ffi:backend_pid(Conn),
        Ref = make_ref(),
        spawn_link(fun() ->
            Res = try Fun(Conn)
                  after monoid_pg_ffi:close(Conn)
                  end,
            Parent ! {race_done, Ref, Res}
        end),
        {Ref, PgPid}
    end, FunList),
    PgPids = [P || {_, P} <- Workers],
    %% Verify every worker has a distinct PG backend PID
    true = length(lists:usort(PgPids)) =:= length(PgPids),
    wait_until_blocked(Ctrl, PgPids, 5000),
    ok = monoid_pg_ffi:commit_tx(Ctrl),
    [receive {race_done, Ref, Res} -> Res after 10000 -> error(race_worker_timeout) end || {Ref, _} <- Workers].

race_last_owner(Cfg, Ctrl) ->
    Tag = monoid_sys_ffi:new_id(<<"own_">>),
    O1 = <<Tag/binary, "_o1">>,
    O2 = <<Tag/binary, "_o2">>,
    Org = mk_org(Ctrl, O1, <<Tag/binary, "_1@example.com">>, 10),
    mk_user(Ctrl, O2, <<Tag/binary, "_2@example.com">>),
    Now = monoid_sys_ffi:now_seconds(),
    {ok, _} = monoid_orgs_ffi:add_org_members(Ctrl, Org, O1, #{<<"emails">> => [<<Tag/binary, "_2@example.com">>]}, Now),
    {ok, _} = monoid_orgs_ffi:add_binding(Ctrl, Org, O1, #{<<"principal_type">> => <<"user">>, <<"principal_id">> => O2, <<"role_id">> => <<"owner">>, <<"scope_type">> => <<"org">>}, Now),
    [R1, R2] = run_barrier_race(Cfg, Ctrl, Org, [
        fun(C) -> monoid_orgs_ffi:update_org_member(C, Org, O1, O2, #{<<"status">> => <<"suspended">>}, Now) end,
        fun(C) -> monoid_orgs_ffi:update_org_member(C, Org, O2, O1, #{<<"status">> => <<"suspended">>}, Now) end
    ]),
    OkCnt = length([X || {ok, _} = X <- [R1, R2]]),
    ErrCnt = length([X || {error, {409, <<"last_org_owner">>}} = X <- [R1, R2]]),
    %% Either (1 ok, 1 last_org_owner) or (if first suspended O2 before O2 checked auth: 1 ok, 1 404)
    true = (OkCnt =:= 1),
    true = (ErrCnt =:= 1 orelse length([X || {error, {404, <<"org_not_found">>}} = X <- [R1, R2]]) =:= 1),
    [_] = monoid_iam_ffi:control_holders(Ctrl, Org, Now, <<"owner">>),
    ok.

race_last_seat(Cfg, Ctrl) ->
    Tag = monoid_sys_ffi:new_id(<<"seat_">>),
    O1 = <<Tag/binary, "_o1">>,
    Org = mk_org(Ctrl, O1, <<Tag/binary, "_o1@example.com">>, 2),
    E1 = <<Tag/binary, "_a@example.com">>,
    E2 = <<Tag/binary, "_b@example.com">>,
    Now = monoid_sys_ffi:now_seconds(),
    [R1, R2] = run_barrier_race(Cfg, Ctrl, Org, [
        fun(C) -> monoid_orgs_ffi:add_org_members(C, Org, O1, #{<<"emails">> => [E1]}, Now) end,
        fun(C) -> monoid_orgs_ffi:add_org_members(C, Org, O1, #{<<"emails">> => [E2]}, Now) end
    ]),
    1 = length([X || {ok, _} = X <- [R1, R2]]),
    1 = length([X || {error, {429, <<"org_seats_full">>}} = X <- [R1, R2]]),
    {ok, #{<<"used">> := #{<<"seats">> := 2}}} = monoid_orgs_ffi:get_org(Ctrl, Org, O1, Now),
    ok.

race_same_version_cas(Cfg, Ctrl) ->
    Tag = monoid_sys_ffi:new_id(<<"cas_">>),
    O1 = <<Tag/binary, "_o1">>,
    Org = mk_org(Ctrl, O1, <<Tag/binary, "@example.com">>, 10),
    Now = monoid_sys_ffi:now_seconds(),
    {ok, #{<<"version">> := V}} = monoid_orgs_ffi:get_org(Ctrl, Org, O1, Now),
    [R1, R2] = run_barrier_race(Cfg, Ctrl, Org, [
        fun(C) -> monoid_orgs_ffi:update_org(C, Org, O1, #{<<"name">> => <<"NameA">>, <<"expected_version">> => V}, Now) end,
        fun(C) -> monoid_orgs_ffi:update_org(C, Org, O1, #{<<"name">> => <<"NameB">>, <<"expected_version">> => V}, Now) end
    ]),
    1 = length([X || {ok, _} = X <- [R1, R2]]),
    1 = length([X || {error, {409, <<"version_conflict">>}} = X <- [R1, R2]]),
    {ok, #{<<"version">> := V2}} = monoid_orgs_ffi:get_org(Ctrl, Org, O1, Now),
    true = (V2 =:= V + 1),
    ok.

race_agent_cas(Cfg, Ctrl) ->
    Tag = monoid_sys_ffi:new_id(<<"ag_">>),
    O1 = <<Tag/binary, "_o1">>,
    Org = mk_org(Ctrl, O1, <<Tag/binary, "@example.com">>, 10),
    Now = monoid_sys_ffi:now_seconds(),
    {ok, Ws} = monoid_orgs_ffi:create_org_workspace(Ctrl, Org, O1, #{<<"name">> => <<"W">>, <<"max_stations">> => 1}, Now),
    WsId = maps:get(<<"id">>, Ws),
    StA = <<Tag/binary, "_a">>,
    StB = <<Tag/binary, "_b">>,
    {ok, _} = monoid_orgs_ffi:enroll_org_station(Ctrl, Org, O1, #{<<"station">> => StA, <<"name">> => <<"A">>, <<"mode">> => <<"agent">>}, Now),
    {ok, _} = monoid_orgs_ffi:enroll_org_station(Ctrl, Org, O1, #{<<"station">> => StB, <<"name">> => <<"B">>, <<"mode">> => <<"agent">>}, Now),
    [R1, R2] = run_barrier_race(Cfg, Ctrl, Org, [
        fun(C) -> monoid_orgs_ffi:update_org_station(C, Org, O1, StA, #{<<"workspace">> => WsId, <<"replace">> => null}, Now) end,
        fun(C) -> monoid_orgs_ffi:update_org_station(C, Org, O1, StB, #{<<"workspace">> => WsId, <<"replace">> => null}, Now) end
    ]),
    1 = length([X || {ok, _} = X <- [R1, R2]]),
    1 = length([X || {error, {409, <<"station_changed">>}} = X <- [R1, R2]]),
    ok.

race_revoke_vs_issue(Cfg, Ctrl) ->
    Tag = monoid_sys_ffi:new_id(<<"rv_">>),
    O1 = <<Tag/binary, "_o1">>,
    Adm = <<Tag/binary, "_adm">>,
    Aud = <<Tag/binary, "_aud">>,
    Org = mk_org(Ctrl, O1, <<Tag/binary, "_o@example.com">>, 10),
    mk_user(Ctrl, Adm, <<Tag/binary, "_a@example.com">>),
    mk_user(Ctrl, Aud, <<Tag/binary, "_u@example.com">>),
    Now = monoid_sys_ffi:now_seconds(),
    {ok, _} = monoid_orgs_ffi:add_org_members(Ctrl, Org, O1, #{<<"emails">> => [<<Tag/binary, "_a@example.com">>, <<Tag/binary, "_u@example.com">>]}, Now),
    {ok, BAdm} = monoid_orgs_ffi:add_binding(Ctrl, Org, O1, #{<<"principal_type">> => <<"user">>, <<"principal_id">> => Adm, <<"role_id">> => <<"org_admin">>, <<"scope_type">> => <<"org">>}, Now),
    BAdmId = maps:get(<<"id">>, BAdm),
    [RRev, RIssue] = run_barrier_race(Cfg, Ctrl, Org, [
        fun(C) -> monoid_orgs_ffi:remove_binding(C, Org, O1, BAdmId, null, Now) end,
        fun(C) -> monoid_orgs_ffi:add_binding(C, Org, Adm, #{<<"principal_type">> => <<"user">>, <<"principal_id">> => Aud, <<"role_id">> => <<"auditor">>, <<"scope_type">> => <<"org">>}, Now) end
    ]),
    {ok, _} = RRev,
    case RIssue of
        {ok, _} -> ok;
        {error, {403, <<"forbidden">>}} -> ok
    end,
    ok.

race_credential_limit_vs_revoke(Cfg, Ctrl) ->
    Tag = monoid_sys_ffi:new_id(<<"cl_">>),
    O1 = <<Tag/binary, "_o1">>,
    Mem = <<Tag/binary, "_m">>,
    Org = mk_org(Ctrl, O1, <<Tag/binary, "_o@example.com">>, 10),
    mk_user(Ctrl, Mem, <<Tag/binary, "_m@example.com">>),
    Now = monoid_sys_ffi:now_seconds(),
    {ok, _} = monoid_orgs_ffi:add_org_members(Ctrl, Org, O1, #{<<"emails">> => [<<Tag/binary, "_m@example.com">>]}, Now),
    {ok, Ws} = monoid_orgs_ffi:create_org_workspace(Ctrl, Org, O1, #{<<"name">> => <<"CredWs">>}, Now),
    WsId = maps:get(<<"id">>, Ws),
    {ok, Rule} = monoid_orgs_ffi:add_access(Ctrl, Org, O1, WsId, #{<<"principal_type">> => <<"user">>, <<"principal_id">> => Mem, <<"role">> => <<"admin">>}, Now),
    RuleId = maps:get(<<"id">>, Rule),
    %% Race removing the access rule against checking credential_limit on distinct PG backends.
    [RRev, RCred] = run_barrier_race(Cfg, Ctrl, Org, [
        fun(C) -> monoid_orgs_ffi:remove_access(C, Org, O1, WsId, RuleId, Now) end,
        fun(C) -> monoid_orgs_ffi:credential_limit(C, Org, WsId, Mem) end
    ]),
    {ok, _} = RRev,
    case RCred of
        {ok, null} -> ok;
        {ok, #{<<"role">> := <<"admin">>}} -> ok;
        {error, {403, <<"forbidden">>}} -> ok
    end,
    %% Inject a stale iam member row with no access rules and prove credential_limit
    %% COMMITS its deletion before returning 403 forbidden!
    {ok, _} = monoid_pg_ffi:query(Ctrl,
        <<"INSERT INTO members (org_id, workspace_id, sub, role, source, added_at) VALUES ($1, $2, $3, 'member', 'iam', $4::bigint)">>,
        [Org, WsId, Mem, Now]),
    {error, {403, <<"forbidden">>}} = monoid_orgs_ffi:credential_limit(Ctrl, Org, WsId, Mem),
    {ok, []} = monoid_pg_ffi:query(Ctrl,
        <<"SELECT 1 FROM members WHERE org_id = $1 AND workspace_id = $2 AND sub = $3">>,
        [Org, WsId, Mem]),
    ok.

assert_cross_org_nonblocking(Cfg, Ctrl) ->
    Tag = monoid_sys_ffi:new_id(<<"xo_">>),
    OA = <<Tag/binary, "_oa">>,
    OB = <<Tag/binary, "_ob">>,
    OrgA = mk_org(Ctrl, OA, <<Tag/binary, "_a@example.com">>, 10),
    OrgB = mk_org(Ctrl, OB, <<Tag/binary, "_b@example.com">>, 10),
    Now = monoid_sys_ffi:now_seconds(),
    ok = monoid_pg_ffi:begin_tx(Ctrl),
    {ok, [_]} = monoid_pg_ffi:query(Ctrl, <<"SELECT id FROM orgs WHERE id = $1 FOR UPDATE">>, [OrgA]),
    {ok, C2} = connect(Cfg),
    try
        {ok, #{<<"name">> := <<"UpdatedB">>}} = monoid_orgs_ffi:update_org(C2, OrgB, OB, #{<<"name">> => <<"UpdatedB">>}, Now)
    after
        monoid_pg_ffi:close(C2),
        monoid_pg_ffi:rollback_tx(Ctrl)
    end,
    ok.

assert_commit_disconnect_outcome_unknown(Cfg, Ctrl) ->
    {ok, C} = connect(Cfg),
    Pid = monoid_pg_ffi:backend_pid(C),
    ok = monoid_pg_ffi:begin_tx(C),
    {ok, _} = monoid_pg_ffi:query(C, <<"SELECT 1">>, []),
    %% Terminate backend socket before COMMIT so PG drops TCP right as COMMIT is sent
    {ok, _} = monoid_pg_ffi:query(Ctrl, <<"SELECT pg_terminate_backend($1::integer)">>, [Pid]),
    case monoid_pg_ffi:commit_tx(C) of
        {error, {outcome_unknown, _}} -> ok;
        {error, {pg_error, <<"57P01">>, _}} -> ok
    end,
    monoid_pg_ffi:close(C),
    ok.
