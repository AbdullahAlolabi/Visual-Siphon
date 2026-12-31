"""Integrate with the native ComfyUI Cancel and queue-delete endpoints."""
import asyncio
import json
import logging
from collections import OrderedDict

from aiohttp import web
from server import PromptServer

from . import state, sources

INPUT_CLASSES = {"VisualSiphonInput", "VisualSiphonSource"}
# Only recently submitted prompt ids and their session generations are retained.
PROMPTS = OrderedDict()
GENERATIONS = {}


def sessions_in(graph):
    result = {}
    if isinstance(graph, dict):
        for node in graph.values():
            if not isinstance(node, dict) or node.get("class_type") not in INPUT_CLASSES:
                continue
            inputs = node.get("inputs", {})
            session = inputs.get("session_name")
            if isinstance(session, str):
                try:
                    state.safe_id(session)
                    result[session] = inputs.get("action", "Continue")
                except ValueError:
                    pass
    return result


def item_sessions(item):
    return sessions_in(item[2]) if len(item) > 2 else {}


def select_sessions(running, queued, target, clear=False, delete=(), interrupt=False):
    selected = set()
    all_items = list(running) + list(queued)
    if interrupt:
        if target:
            for item in all_items:
                if item[1] == target:
                    selected.update(item_sessions(item))
            # The UI may cancel the preceding prompt just as its continuation starts.
            for session, generation in PROMPTS.get(target, {}).items():
                if GENERATIONS.get(session) == generation and any(
                    session in item_sessions(item) for item in all_items
                ):
                    selected.add(session)
        else:
            for item in running:
                selected.update(item_sessions(item))
            if not running:
                for item in queued:
                    selected.update(s for s, action in item_sessions(item).items() if action == "Continue")
    else:
        for item in queued:
            if clear or item[1] in delete:
                selected.update(item_sessions(item))
    return selected


def persist_stops(sessions):
    for session in sessions:
        try:
            with state.LOCK:
                run = state.load(session)
                if run and state.stop_requested(session):
                    run["status"] = "stopped"
                    state.save(session, run)
                else:
                    run = None
            if run and run.get("source") == "Instagram Profile":
                sources.instagram_cancel(run)
        except Exception:
            logging.exception("Visual Siphon could not finalize a stop for %s", session)


@web.middleware
async def siphon_cancel_middleware(request, handler):
    path = request.path.removeprefix("/api")
    if request.method != "POST" or path not in {"/prompt", "/interrupt", "/queue"}:
        return await handler(request)
    try:
        payload = await request.json()
        if not isinstance(payload, dict):
            payload = {}
    except (ValueError, TypeError):
        payload = {}

    if path == "/prompt":
        sessions = sessions_in(payload.get("prompt"))
        for session, action in sessions.items():
            if action in {"Start", "Resume", "Retry failed"}:
                state.clear_stop(session)
                GENERATIONS[session] = GENERATIONS.get(session, 0) + 1
        response = await handler(request)
        if sessions and response.status == 200:
            try:
                prompt_id = json.loads(response.text).get("prompt_id")
                if prompt_id:
                    PROMPTS[prompt_id] = {s: GENERATIONS.get(s, 0) for s in sessions}
                    while len(PROMPTS) > 2048:
                        PROMPTS.popitem(last=False)
            except (TypeError, ValueError):
                pass
        return response

    queue = PromptServer.instance.prompt_queue
    running, queued = queue.get_current_queue_volatile()
    selected = select_sessions(
        running, queued, payload.get("prompt_id"),
        clear=bool(payload.get("clear")),
        delete=payload.get("delete") or [],
        interrupt=path == "/interrupt",
    )
    for session in selected:
        state.request_stop(session)

    # Native interrupt/queue handling still applies to the actual request.
    response = await handler(request)
    if selected:
        # Purge just this stream's continuations; never clear other jobs.
        while queue.delete_queue_item(lambda item: bool(selected & set(item_sessions(item)))):
            pass
        asyncio.create_task(asyncio.to_thread(persist_stops, selected))
    return response


def install_stop_hooks():
    server = PromptServer.instance
    if not getattr(server, "_visual_siphon_stop_hooks", False):
        server.app.middlewares.append(siphon_cancel_middleware)
        server._visual_siphon_stop_hooks = True
