"""Small durable job journal; never stores image tensors or credentials."""
import json
import re
import threading
import time
from pathlib import Path
import folder_paths

LOCK = threading.RLock()


def safe_id(value):
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,60}", value):
        raise ValueError("Session name must contain 1-60 letters, digits, _ or -.")
    return value


def journal_path(session):
    root = Path(folder_paths.get_user_directory()) / "visual_siphon"
    root.mkdir(exist_ok=True, parents=True)
    return root / (safe_id(session) + ".json")


def load(session):
    p = journal_path(session)
    if not p.exists():
        return None
    return json.loads(p.read_text(encoding="utf-8"))


def save(session, data):
    p = journal_path(session)
    data["updated_at"] = time.time()
    temp = p.with_suffix(".tmp")
    temp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    for attempt in range(12):
        try:
            temp.replace(p)
            break
        except PermissionError:
            if attempt == 11:
                raise
            time.sleep(min(0.02 * (attempt + 1), 0.2))

# Cancellation signal is separate from LOCK so the native Cancel request is
# never blocked by a slow search or a browser acquisition.
_STOP_LOCK = threading.Lock()
_STOP_REQUESTS = set()


def request_stop(session):
    with _STOP_LOCK:
        _STOP_REQUESTS.add(safe_id(session))


def clear_stop(session):
    with _STOP_LOCK:
        _STOP_REQUESTS.discard(session)


def stop_requested(session):
    with _STOP_LOCK:
        return session in _STOP_REQUESTS
