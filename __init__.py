from .nodes import InputSiphon, SourceInputSiphon, OutputSiphon, SiphonControl

NODE_CLASS_MAPPINGS = {
    "VisualSiphonInput": InputSiphon,
    "VisualSiphonSource": SourceInputSiphon,
    "VisualSiphonOutput": OutputSiphon,
    "VisualSiphonControl": SiphonControl,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "VisualSiphonInput": "Visual Siphon - Legacy Input",
    "VisualSiphonSource": "Visual Siphon - Input",
    "VisualSiphonOutput": "Visual Siphon - Output",
    "VisualSiphonControl": "Visual Siphon - Control",
}
__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS"]
from .stop_hooks import install_stop_hooks
install_stop_hooks()
