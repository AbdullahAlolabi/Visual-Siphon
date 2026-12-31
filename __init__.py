from .nodes import InputSiphon, OutputSiphon, SiphonControl

NODE_CLASS_MAPPINGS = {
    "VisualSiphonInput": InputSiphon,
    "VisualSiphonOutput": OutputSiphon,
    "VisualSiphonControl": SiphonControl,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "VisualSiphonInput": "Visual Siphon - Input",
    "VisualSiphonOutput": "Visual Siphon - Output",
    "VisualSiphonControl": "Visual Siphon - Control",
}
__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS"]
