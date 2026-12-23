#!/usr/bin/env python3
"""Unit tests for `station/assets/agents/vibe-bridge.py`."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import importlib.util
import json
from pathlib import Path
import sys
import types
import unittest
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
BRIDGE_PATH = REPO_ROOT / "station/assets/agents/vibe-bridge.py"
PACKAGE_JSON_PATH = REPO_ROOT / "station/package.json"

spec = importlib.util.spec_from_file_location("vibe_bridge_test_mod", BRIDGE_PATH)
assert spec is not None and spec.loader is not None
bridge = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = bridge
spec.loader.exec_module(bridge)


class FakeRequestError(Exception):
    def __init__(self, code: int, message: str, data: dict | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.data = data

    @classmethod
    def invalid_params(cls, data: dict | None = None) -> "FakeRequestError":
        assert data is None or isinstance(data, dict)
        return cls(-32602, "Invalid params", data)


class FakeAppServerError(Exception):
    pass


@dataclass
class FakeTurn:
    id: str
    input_entry_id: str | None = None


@dataclass
class FakeTurnStarted:
    turn: FakeTurn


@dataclass
class FakeTurnCompleted:
    turn: FakeTurn


@dataclass
class FakeMessageEntry:
    id: str
    role: str = "user"
    source: str = "turn_steer"
    turn_id: str | None = None


@dataclass
class FakeHistoryEntryAdded:
    entry: FakeMessageEntry


@dataclass
class FakeTurnSteered:
    session_id: str
    turn_id: str
    message_entry_id: str | None = None
    delivery_id: str | None = None


@dataclass
class FakeCaps:
    callback_kinds: list[str] = field(default_factory=lambda: ["approval"])
    turn_steered: bool = False

    def model_copy(self, *, update: dict) -> "FakeCaps":
        return FakeCaps(**{**self.__dict__, **update})


@dataclass
class FakeDescriptor:
    capabilities: object
    entrypoint: str = "acp"

    def model_copy(self, *, update: dict) -> "FakeDescriptor":
        return FakeDescriptor(**{**self.__dict__, **update})


class FakeClient:
    def __init__(self) -> None:
        self.notifications: list[tuple[str, dict]] = []

    async def ext_notification(self, method: str, params: dict) -> None:
        self.notifications.append((method, params))


class FakeAppServerSession:
    def __init__(self) -> None:
        self.active_turn_id: str | None = None
        self.state = types.SimpleNamespace(turns=[])
        self.inject_calls: list[dict] = []
        self.inject_hook = None

    async def inject_user_context(
        self,
        content: str,
        *,
        client_message_id: str | None = None,
        require_active_turn: bool = False,
    ) -> list:
        self.inject_calls.append(
            {
                "content": content,
                "client_message_id": client_message_id,
                "require_active_turn": require_active_turn,
            }
        )
        if self.inject_hook is not None:
            return await self.inject_hook(content, client_message_id, require_active_turn)
        if not require_active_turn or self.active_turn_id is None:
            raise FakeAppServerError("No active turn")
        return []


class FakeAcpSession:
    def __init__(self, session_id: str) -> None:
        self.id = session_id
        self.closing = False
        self.prompt_cancelled = False
        self.app_server = FakeAppServerSession()


class FakeBaseAgent:
    def __init__(self) -> None:
        self.client = FakeClient()
        self.sessions: dict[str, FakeAcpSession] = {}
        self.prompt_runner = None
        self.super_ext_calls: list[tuple[str, dict]] = []

    def _client_descriptor(self) -> FakeDescriptor:
        return FakeDescriptor(capabilities=FakeCaps())

    async def prompt(self, session_id: str, prompt: list, **kwargs) -> dict:
        assert self.prompt_runner is not None
        return await self.prompt_runner(self, self.sessions[session_id], prompt)

    async def cancel(self, session_id: str, **kwargs) -> None:
        if (session := self.sessions.get(session_id)) is not None:
            session.prompt_cancelled = True

    async def close_session(self, session_id: str, **kwargs) -> None:
        if (session := self.sessions.get(session_id)) is not None:
            session.closing = True

    async def _forward_event(self, session, event, *, omit_user_message_id=None) -> None:
        pass

    async def ext_method(self, method: str, params: dict) -> dict:
        self.super_ext_calls.append((method, params))
        return {"delegated": method}


def install_fake_agent(*, include_turn_steered: bool = True, session_cls=FakeAppServerSession):
    fake_acp = types.ModuleType("acp")
    fake_acp.RequestError = FakeRequestError
    fake_agent_mod = types.ModuleType("vibe.acp.agent")
    fake_agent_mod.VibeAcpAgent = FakeBaseAgent
    fake_events = types.ModuleType("vibe.app_server.events")
    fake_events.TurnStarted = FakeTurnStarted
    fake_events.TurnCompleted = FakeTurnCompleted
    fake_events.HistoryEntryAdded = FakeHistoryEntryAdded
    if include_turn_steered:
        fake_events.TurnSteered = FakeTurnSteered
    fake_protocol = types.ModuleType("vibe.app_server.protocol")
    fake_protocol.AppServerResponseError = FakeAppServerError
    fake_session = types.ModuleType("vibe.app_server.session")
    fake_session.AppServerSession = session_cls
    modules = {
        "acp": fake_acp,
        "vibe": types.ModuleType("vibe"),
        "vibe.acp": types.ModuleType("vibe.acp"),
        "vibe.acp.agent": fake_agent_mod,
        "vibe.app_server": types.ModuleType("vibe.app_server"),
        "vibe.app_server.events": fake_events,
        "vibe.app_server.protocol": fake_protocol,
        "vibe.app_server.session": fake_session,
    }
    with mock.patch.dict(sys.modules, modules):
        ok = bridge.install_bridge()
    return ok, fake_agent_mod.VibeAcpAgent


class VibeBridgeTests(unittest.IsolatedAsyncioTestCase):
    def test_descriptor_and_incompatible_api_fallback(self) -> None:
        ok, agent_cls = install_fake_agent()
        self.assertTrue(ok)
        desc = agent_cls()._client_descriptor()
        self.assertEqual(desc.entrypoint, "acp")
        self.assertEqual(desc.capabilities.callback_kinds, ["approval"])
        self.assertTrue(desc.capabilities.turn_steered)

        class IncompatibleSession:
            async def inject_user_context(self, content: str) -> list:
                return []

        ok2, cls2 = install_fake_agent(session_cls=IncompatibleSession)
        self.assertFalse(ok2)
        self.assertIs(cls2, FakeBaseAgent)

    async def test_validation_idle_and_concurrent_prompt_isolation(self) -> None:
        _, agent_cls = install_fake_agent()
        agent = agent_cls()
        sess = FakeAcpSession("s1")
        agent.sessions["s1"] = sess

        self.assertEqual(await agent.ext_method("other/x", {}), {"delegated": "other/x"})
        with self.assertRaises(FakeRequestError) as bad:
            await agent.ext_method("monoid/steer", {"sessionId": "s1", "text": "", "deliveryId": "vibe:1"})
        self.assertEqual(bad.exception.code, -32602)
        self.assertIsInstance(bad.exception.data, dict)

        with self.assertRaises(FakeRequestError) as idle:
            await agent.ext_method("monoid/steer", {"sessionId": "s1", "text": "hi", "deliveryId": "vibe:idle"})
        self.assertEqual(idle.exception.code, bridge.ERR_NO_ACTIVE_TURN)

        # Concurrent 2nd prompt must NOT clobber 1st prompt's state
        first_ready = asyncio.Event()
        release_first = asyncio.Event()
        calls = 0

        async def runner(ag, session, _prompt):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise RuntimeError("TurnAlreadyRunningError")
            session.app_server.active_turn_id = "turn-1"
            await ag._forward_event(session, FakeTurnStarted(FakeTurn("turn-1", "in-0")))
            first_ready.set()
            await release_first.wait()
            return {"stopReason": "end_turn"}

        agent.prompt_runner = runner
        p1 = asyncio.create_task(agent.prompt("s1", []))
        await first_ready.wait()
        with self.assertRaisesRegex(RuntimeError, "TurnAlreadyRunningError"):
            await agent.prompt("s1", [])
        res = await agent.ext_method("monoid/steer", {"sessionId": "s1", "text": "still-alive", "deliveryId": "vibe:ok"})
        self.assertEqual(res, {"accepted": True, "deliveryId": "vibe:ok", "turnId": "turn-1"})
        release_first.set()
        await p1

    async def test_early_arrival_unsolicited_isolation_and_inflight_drain(self) -> None:
        _, agent_cls = install_fake_agent()
        agent = agent_cls()
        sess = FakeAcpSession("s1")
        agent.sessions["s1"] = sess

        prompt_entered = asyncio.Event()
        allow_turn_start = asyncio.Event()
        inject_started = asyncio.Event()
        release_inject = asyncio.Event()
        order: list[str] = []

        async def inject_hook(_content, _did, _req):
            inject_started.set()
            await release_inject.wait()
            order.append("steer_done")
            return []

        sess.app_server.inject_hook = inject_hook

        async def runner(ag, session, _prompt):
            prompt_entered.set()
            await allow_turn_start.wait()
            # Unsolicited event from another task must NOT mark ready
            await asyncio.create_task(
                ag._forward_event(session, FakeTurnStarted(FakeTurn("turn-unsolicited", "u0")))
            )
            self.assertFalse(ag._monoid_prompts["s1"].ready.is_set())

            session.app_server.active_turn_id = "turn-1"
            await ag._forward_event(session, FakeTurnStarted(FakeTurn("turn-1", "in-0")))
            await inject_started.wait()
            return {"stopReason": "end_turn"}

        agent.prompt_runner = runner
        prompt_task = asyncio.create_task(agent.prompt("s1", []))
        await prompt_entered.wait()
        steer_task = asyncio.create_task(
            agent.ext_method("monoid/steer", {"sessionId": "s1", "text": "早到", "deliveryId": "vibe:early"})
        )
        allow_turn_start.set()
        await inject_started.wait()
        self.assertFalse(prompt_task.done())
        release_inject.set()
        res = await steer_task
        await prompt_task
        order.append("prompt_done")
        self.assertEqual(res, {"accepted": True, "deliveryId": "vibe:early", "turnId": "turn-1"})
        self.assertEqual(order, ["steer_done", "prompt_done"])

    async def test_native_turn_steered_both_orders_and_rejection_filtering(self) -> None:
        _, agent_cls = install_fake_agent(include_turn_steered=True)
        agent = agent_cls()
        sess = FakeAcpSession("s1")
        agent.sessions["s1"] = sess
        turn_ready = asyncio.Event()
        emit_after = asyncio.Event()
        finish = asyncio.Event()
        order: list[str] = []

        async def inject_hook(_content, did, _req):
            if did == "vibe:rej":
                raise FakeAppServerError("CONFLICT")
            if did == "vibe:before":
                state = agent._monoid_prompts["s1"]
                saved = state.prompt_task
                state.prompt_task = asyncio.current_task()
                try:
                    await agent._forward_event(sess, FakeTurnSteered("s1", "turn-1", "vibe:before"))
                finally:
                    state.prompt_task = saved
                order.append("notified_before_resp")
            return []

        sess.app_server.inject_hook = inject_hook

        async def runner(ag, session, _prompt):
            session.app_server.active_turn_id = "turn-1"
            await ag._forward_event(session, FakeTurnStarted(FakeTurn("turn-1", "in-0")))
            turn_ready.set()
            await emit_after.wait()
            for ev in (
                FakeTurnSteered("other-sess", "turn-1", "vibe:after"),
                FakeTurnSteered("s1", "turn-other", "vibe:after"),
                FakeTurnSteered("s1", "turn-1", "vibe:rej"),
                FakeTurnSteered("s1", "turn-1", "vibe:after"),
                FakeTurnSteered("s1", "turn-1", "vibe:after"),
            ):
                await ag._forward_event(session, ev)
            await finish.wait()
            return {"stopReason": "end_turn"}

        agent.prompt_runner = runner
        prompt_task = asyncio.create_task(agent.prompt("s1", []))
        await turn_ready.wait()

        with self.assertRaises(FakeRequestError) as rej:
            await agent.ext_method("monoid/steer", {"sessionId": "s1", "text": "x", "deliveryId": "vibe:rej"})
        self.assertEqual(rej.exception.code, bridge.ERR_NO_ACTIVE_TURN)

        r1 = await agent.ext_method("monoid/steer", {"sessionId": "s1", "text": "1", "deliveryId": "vibe:before"})
        order.append("resp_1")
        self.assertTrue(r1["accepted"])
        self.assertEqual(order, ["notified_before_resp", "resp_1"])

        r2 = await agent.ext_method("monoid/steer", {"sessionId": "s1", "text": "2", "deliveryId": "vibe:after"})
        self.assertTrue(r2["accepted"])
        emit_after.set()
        finish.set()
        await prompt_task

        self.assertEqual(
            agent.client.notifications,
            [
                ("monoid/steered", {"sessionId": "s1", "deliveryId": "vibe:before"}),
                ("monoid/steered", {"sessionId": "s1", "deliveryId": "vibe:after"}),
            ],
        )

    async def test_session_api_path_coalesced_turn_started_and_final_state_turns(self) -> None:
        _, agent_cls = install_fake_agent(include_turn_steered=False)
        agent = agent_cls()
        sess = FakeAcpSession("s1")
        agent.sessions["s1"] = sess
        turn_ready = asyncio.Event()
        steers_sent = asyncio.Event()

        async def runner(ag, session, _prompt):
            session.app_server.active_turn_id = "turn-1"
            await ag._forward_event(session, FakeTurnStarted(FakeTurn("turn-1", "in-0")))
            turn_ready.set()
            await steers_sent.wait()
            for did in ("vibe:1", "vibe:2"):
                await ag._forward_event(
                    session, FakeHistoryEntryAdded(FakeMessageEntry(did, "user", "turn_steer", "turn-1"))
                )
            self.assertEqual(ag.client.notifications, [])
            await ag._forward_event(session, FakeTurnStarted(FakeTurn("turn-1", "vibe:2")))
            self.assertEqual([p["deliveryId"] for _, p in ag.client.notifications], ["vibe:1", "vibe:2"])

            await ag._forward_event(
                session, FakeHistoryEntryAdded(FakeMessageEntry("vibe:3", "user", "turn_steer", "turn-1"))
            )
            session.app_server.state.turns = [FakeTurn("turn-0", "vibe:stale"), FakeTurn("turn-1", "vibe:3")]
            return {"stopReason": "end_turn"}

        agent.prompt_runner = runner
        prompt_task = asyncio.create_task(agent.prompt("s1", []))
        await turn_ready.wait()
        for did, txt in (("vibe:1", "中文一"), ("vibe:2", "中文二"), ("vibe:3", "中文三")):
            r = await agent.ext_method("monoid/steer", {"sessionId": "s1", "text": txt, "deliveryId": did})
            self.assertTrue(r["accepted"])
        steers_sent.set()
        await prompt_task

        self.assertEqual(
            agent.client.notifications,
            [
                ("monoid/steered", {"sessionId": "s1", "deliveryId": "vibe:1"}),
                ("monoid/steered", {"sessionId": "s1", "deliveryId": "vibe:2"}),
                ("monoid/steered", {"sessionId": "s1", "deliveryId": "vibe:3"}),
            ],
        )

    def test_package_json_bundles_vibe_bridge(self) -> None:
        pkg = json.loads(PACKAGE_JSON_PATH.read_text(encoding="utf-8"))
        self.assertIn("assets/agents/vibe-bridge.py", pkg["scripts"]["build"])


if __name__ == "__main__":
    unittest.main()
