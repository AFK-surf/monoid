#!/usr/bin/env python3
"""Thin in-process ACP bridge for Mistral Vibe mid-turn steer (`_monoid/steer`)."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import inspect
import sys
from typing import Any

STEER_METHOD = "monoid/steer"
STEERED_NOTIFICATION = "monoid/steered"
ERR_NO_ACTIVE_TURN = -32002


@dataclass
class _PromptState:
    prompt_task: asyncio.Task[Any] | None
    ready: asyncio.Event = field(default_factory=asyncio.Event)
    turn_id: str | None = None
    closed: bool = False
    prev_input_entry_id: str | None = None
    steer_entries: list[str] = field(default_factory=list)
    requested_ids: set[str] = field(default_factory=set)
    notified: set[str] = field(default_factory=set)
    in_flight: set[asyncio.Task[Any]] = field(default_factory=set)


def _active_turn_id(app_server: Any) -> str | None:
    turn_id = getattr(app_server, "active_turn_id", None)
    if isinstance(turn_id, str) and turn_id:
        return turn_id
    active_fn = getattr(app_server, "_active_public_turn_id", None)
    fallback = active_fn() if callable(active_fn) else None
    return fallback if isinstance(fallback, str) and fallback else None


def _supports_inject_steer(session_cls: Any) -> bool:
    fn = getattr(session_cls, "inject_user_context", None)
    if not callable(fn):
        return False
    try:
        params = inspect.signature(fn).parameters
    except (TypeError, ValueError):
        return False
    return "client_message_id" in params and "require_active_turn" in params


def install_bridge() -> bool:
    try:
        from acp import RequestError
        from vibe.acp import agent as acp_agent
        from vibe.app_server import events as app_events
        from vibe.app_server.protocol import AppServerResponseError
        from vibe.app_server.session import AppServerSession
    except Exception:
        return False

    base_cls = getattr(acp_agent, "VibeAcpAgent", None)
    if base_cls is None or not _supports_inject_steer(AppServerSession):
        return False
    for required in ("prompt", "cancel", "ext_method", "_forward_event", "_client_descriptor"):
        if not callable(getattr(base_cls, required, None)):
            return False

    if getattr(base_cls, "_monoid_vibe_bridge_installed", False):
        return True

    turn_started_cls = app_events.TurnStarted
    turn_completed_cls = app_events.TurnCompleted
    history_added_cls = app_events.HistoryEntryAdded
    turn_steered_cls = getattr(app_events, "TurnSteered", None)

    class _MonoidVibeAcpAgent(base_cls):  # type: ignore[valid-type,misc]
        _monoid_vibe_bridge_installed = True

        def __init__(self, *args: Any, **kwargs: Any) -> None:
            super().__init__(*args, **kwargs)
            self._monoid_prompts: dict[str, _PromptState] = {}

        def _client_descriptor(self) -> Any:
            desc = super()._client_descriptor()
            caps = getattr(desc, "capabilities", None)
            if caps is None or not hasattr(caps, "turn_steered"):
                return desc
            if hasattr(caps, "model_copy") and hasattr(desc, "model_copy"):
                return desc.model_copy(
                    update={"capabilities": caps.model_copy(update={"turn_steered": True})}
                )
            setattr(caps, "turn_steered", True)
            return desc

        async def prompt(self, session_id: str, prompt: Any, **kwargs: Any) -> Any:
            if session_id in self._monoid_prompts:
                return await super().prompt(session_id, prompt, **kwargs)
            state = _PromptState(prompt_task=asyncio.current_task())
            self._monoid_prompts[session_id] = state
            try:
                return await super().prompt(session_id, prompt, **kwargs)
            finally:
                state.closed = True
                state.ready.set()
                pending = [t for t in state.in_flight if t is not asyncio.current_task()]
                if pending:
                    await asyncio.gather(*pending, return_exceptions=True)
                session = self.sessions.get(session_id)
                if session is not None and state.turn_id is not None:
                    await self._flush_final_steered(session, state)
                if self._monoid_prompts.get(session_id) is state:
                    del self._monoid_prompts[session_id]

        async def cancel(self, session_id: str, **kwargs: Any) -> Any:
            state = self._monoid_prompts.get(session_id)
            if state is not None:
                state.closed = True
                state.ready.set()
            return await super().cancel(session_id, **kwargs)

        async def close_session(self, session_id: str, **kwargs: Any) -> Any:
            state = self._monoid_prompts.get(session_id)
            if state is not None:
                state.closed = True
                state.ready.set()
            super_close = getattr(super(), "close_session", None)
            if callable(super_close):
                return await super_close(session_id, **kwargs)
            return None

        async def _forward_event(
            self,
            session: Any,
            event: Any,
            *,
            omit_user_message_id: str | None = None,
        ) -> None:
            state = self._monoid_prompts.get(session.id)
            if (
                state is not None
                and not state.closed
                and asyncio.current_task() is state.prompt_task
            ):
                if state.turn_id is None:
                    self._bind_turn_if_started(session, state, event)

                if isinstance(event, history_added_cls):
                    self._record_steer_entry(state, getattr(event, "entry", None))

                if turn_steered_cls is not None and isinstance(event, turn_steered_cls):
                    if getattr(event, "session_id", None) == session.id and (
                        state.turn_id is None
                        or getattr(event, "turn_id", None) == state.turn_id
                    ):
                        delivery_id = getattr(event, "message_entry_id", None) or getattr(
                            event, "delivery_id", None
                        )
                        if isinstance(delivery_id, str) and delivery_id:
                            await self._emit_steered(session, state, delivery_id)
                    return

                if (
                    isinstance(event, (turn_started_cls, turn_completed_cls))
                    and state.turn_id is not None
                ):
                    turn = getattr(event, "turn", None)
                    if getattr(turn, "id", None) == state.turn_id:
                        await self._advance_input_entry(
                            session, state, getattr(turn, "input_entry_id", None)
                        )

            await super()._forward_event(
                session, event, omit_user_message_id=omit_user_message_id
            )

        def _bind_turn_if_started(self, session: Any, state: _PromptState, event: Any) -> None:
            if isinstance(event, turn_started_cls):
                turn = getattr(event, "turn", None)
                turn_id = getattr(turn, "id", None)
                if isinstance(turn_id, str) and turn_id:
                    state.turn_id = turn_id
                    state.prev_input_entry_id = getattr(turn, "input_entry_id", None)
                    state.ready.set()
                    return
            turn_id = _active_turn_id(session.app_server)
            if turn_id is not None:
                state.turn_id = turn_id
                state.ready.set()

        def _record_steer_entry(self, state: _PromptState, entry: Any) -> None:
            if (
                entry is None
                or getattr(entry, "role", None) != "user"
                or getattr(entry, "source", None) != "turn_steer"
            ):
                return
            entry_id = getattr(entry, "id", None)
            entry_turn_id = getattr(entry, "turn_id", None)
            if not isinstance(entry_id, str) or not entry_id:
                return
            if state.turn_id is not None and entry_turn_id != state.turn_id:
                return
            if entry_id not in state.steer_entries:
                state.steer_entries.append(entry_id)

        async def _advance_input_entry(
            self, session: Any, state: _PromptState, new_input_id: Any
        ) -> None:
            if not isinstance(new_input_id, str) or not new_input_id:
                return
            if new_input_id == state.prev_input_entry_id:
                return
            if new_input_id in state.steer_entries:
                end_idx = state.steer_entries.index(new_input_id)
                start_idx = (
                    state.steer_entries.index(state.prev_input_entry_id) + 1
                    if state.prev_input_entry_id in state.steer_entries
                    else 0
                )
                for delivery_id in state.steer_entries[start_idx : end_idx + 1]:
                    await self._emit_steered(session, state, delivery_id)
            elif new_input_id in state.requested_ids:
                await self._emit_steered(session, state, new_input_id)
            state.prev_input_entry_id = new_input_id

        async def _flush_final_steered(self, session: Any, state: _PromptState) -> None:
            turns = getattr(getattr(session.app_server, "state", None), "turns", None) or ()
            for turn in reversed(turns):
                if getattr(turn, "id", None) == state.turn_id:
                    await self._advance_input_entry(
                        session, state, getattr(turn, "input_entry_id", None)
                    )
                    break

        async def _emit_steered(
            self, session: Any, state: _PromptState, delivery_id: str
        ) -> None:
            if delivery_id not in state.requested_ids or delivery_id in state.notified:
                return
            state.notified.add(delivery_id)
            client = getattr(self, "client", None)
            if client is None:
                return
            await client.ext_notification(
                STEERED_NOTIFICATION,
                {"sessionId": session.id, "deliveryId": delivery_id},
            )

        async def ext_method(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
            if method != STEER_METHOD:
                return await super().ext_method(method, params)
            if not isinstance(params, dict):
                raise RequestError.invalid_params({"details": "params must be an object"})
            session_id = params.get("sessionId")
            text = params.get("text")
            delivery_id = params.get("deliveryId")
            if (
                not isinstance(session_id, str)
                or not session_id
                or not isinstance(text, str)
                or not text
                or not isinstance(delivery_id, str)
                or not delivery_id
            ):
                raise RequestError.invalid_params(
                    {"details": "sessionId, text, and deliveryId must be non-empty strings"}
                )

            session = self.sessions.get(session_id)
            state = self._monoid_prompts.get(session_id)
            if session is None or getattr(session, "closing", False) or state is None or state.closed:
                raise RequestError(ERR_NO_ACTIVE_TURN, "No active turn for session")

            task = asyncio.current_task()
            if task is not None:
                state.in_flight.add(task)
            try:
                if not state.ready.is_set():
                    await state.ready.wait()
                if (
                    state.closed
                    or state.turn_id is None
                    or getattr(session, "closing", False)
                    or getattr(session, "prompt_cancelled", False)
                ):
                    raise RequestError(ERR_NO_ACTIVE_TURN, "No active turn for session")

                active_id = _active_turn_id(session.app_server)
                if active_id is not None and active_id != state.turn_id:
                    raise RequestError(ERR_NO_ACTIVE_TURN, "No active turn for session")

                state.requested_ids.add(delivery_id)
                try:
                    await session.app_server.inject_user_context(
                        text,
                        client_message_id=delivery_id,
                        require_active_turn=True,
                    )
                except AppServerResponseError as exc:
                    state.requested_ids.discard(delivery_id)
                    raise RequestError(ERR_NO_ACTIVE_TURN, str(exc)) from exc
                return {
                    "accepted": True,
                    "deliveryId": delivery_id,
                    "turnId": state.turn_id,
                }
            finally:
                if task is not None:
                    state.in_flight.discard(task)

    acp_agent.VibeAcpAgent = _MonoidVibeAcpAgent
    return True


def main() -> None:
    if not install_bridge():
        print("WARN Vibe steering bridge is unavailable. New messages will wait for the next turn.", file=sys.stderr)
    from vibe.acp.entrypoint import main as vibe_acp_main

    vibe_acp_main()


if __name__ == "__main__":
    main()
