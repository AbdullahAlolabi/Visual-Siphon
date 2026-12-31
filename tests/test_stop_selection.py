import importlib.util
import pathlib
import sys
import types
import unittest

# Test the decision logic without initializing a Comfy server or touching its queue.
PACKAGE = "visual_siphon_stop_test"
root = pathlib.Path(__file__).resolve().parents[1]
pkg = types.ModuleType(PACKAGE)
pkg.__path__ = [str(root)]
sys.modules[PACKAGE] = pkg
state = types.ModuleType(PACKAGE + ".state")
def safe_id(value):
    if not isinstance(value, str) or not value:
        raise ValueError("invalid session")
    return value
state.safe_id = safe_id
sys.modules[state.__name__] = state
sys.modules[PACKAGE + ".sources"] = types.ModuleType(PACKAGE + ".sources")
server = types.ModuleType("server")
server.PromptServer = type("PromptServer", (), {})
sys.modules.setdefault("server", server)
spec = importlib.util.spec_from_file_location(PACKAGE + ".stop_hooks", root / "stop_hooks.py")
hooks = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = hooks
spec.loader.exec_module(hooks)


def queued(prompt_id, session=None, action="Continue"):
    graph = {"1": {"class_type": "VisualSiphonSource", "inputs": {
        "session_name": session, "action": action}}} if session else {"1": {"class_type": "ImageScale"}}
    return (0, prompt_id, graph, {}, [])


class StopSelectionTests(unittest.TestCase):
    def setUp(self):
        hooks.PROMPTS.clear()
        hooks.GENERATIONS.clear()

    def test_native_target_only(self):
        self.assertEqual(hooks.select_sessions([queued("a", "s")], [queued("b","other")],
                                               "a", interrupt=True), {"s"})

    def test_following_prompt_same_run(self):
        hooks.PROMPTS["previous"] = {"s": 2}
        hooks.GENERATIONS["s"] = 2
        self.assertEqual(hooks.select_sessions([queued("next", "s")], [],
                                               "previous", interrupt=True), {"s"})

    def test_old_generation_does_not_stop_new_run(self):
        hooks.PROMPTS["old"] = {"s": 1}
        hooks.GENERATIONS["s"] = 2
        self.assertEqual(hooks.select_sessions([queued("new", "s")], [],
                                               "old", interrupt=True), set())

    def test_unrelated_interrupt_does_not_stop_siphon(self):
        self.assertEqual(hooks.select_sessions([queued("regular")], [queued("next","s")],
                                               "regular", interrupt=True), set())

    def test_delete_queued_continuation(self):
        self.assertEqual(hooks.select_sessions([], [queued("a","s"),queued("b","other")],
                                               None, delete=["a"]), {"s"})

    def test_gap_between_jobs(self):
        self.assertEqual(hooks.select_sessions([], [queued("next","s")],
                                               None, interrupt=True), {"s"})


if __name__ == "__main__":
    unittest.main()
