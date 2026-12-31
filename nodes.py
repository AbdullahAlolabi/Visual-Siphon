"""Native ComfyUI nodes; one image per native prompt execution."""
import copy
import re
import uuid
from pathlib import Path
from urllib.parse import urlsplit

import numpy as np
import requests
import torch
from PIL import Image
import folder_paths
import comfy.model_management
from comfy.cli_args import args

from . import sources, state

CATEGORY = "Visual Siphon"
INPUT_CLASS = "VisualSiphonInput"
INPUT_CLASSES = {"VisualSiphonInput", "VisualSiphonSource"}
OUTPUT_CLASS = "VisualSiphonOutput"


def interrupted():
    raise comfy.model_management.InterruptProcessingException()


def parse_prompts(text):
    import json
    if not text.strip():
        return {}
    value = json.loads(text)
    if not isinstance(value, dict) or not all(isinstance(k, str) and isinstance(v, str) for k,v in value.items()):
        raise ValueError("Individual prompts must be a JSON object: filename -> prompt.")
    return value


def new_run(source, query, endpoint, max_images, min_width, min_height, image_format, shared_prompt, individual):
    if not query.strip():
        raise ValueError("Enter a folder path or search keyword.")
    initial = sources.local_items(query) if source == "Local Folder" else []
    return {
        "id": uuid.uuid4().hex[:12], "status": "running", "source": source,
        "query": query, "endpoint": endpoint, "max_images": max_images,
        "min_width": min_width, "min_height": min_height, "format": image_format,
        "prompt": shared_prompt, "individual": individual, "page": 1,
        "exhausted": source == "Local Folder", "retry_only": False,
        "items": [{**item, "status": "pending"} for item in initial],
    }


SEARCH_PROVIDERS = ("Google Images", "Bing Images", "Pinterest", "Reddit")


def fetch_page(provider, run, page):
    if provider == "Google Images":
        return sources.google_page(run["query"], page, run["endpoint"])
    if provider == "Bing Images":
        return sources.bing_page(run["query"], page, run["endpoint"])
    if provider in ("Pinterest", "Reddit"):
        key = {"Pinterest": "pinterest", "Reddit": "reddit"}[provider]
        return sources.gallery_page(run["query"], page, provider=key)
    raise ValueError("Unknown web provider.")


def append_page(run):
    if run["exhausted"]:
        return
    page = run["page"]
    if page > 50 and run["source"] != "Instagram Profile":
        run["exhausted"] = True
        return
    known = {item["ref"] for item in run["items"]}
    if run["source"] == "Instagram Profile":
        while True:
            def check_stop():
                if state.stop_requested(run.get("session_name")):
                    interrupted()
                comfy.model_management.throw_exception_if_processing_interrupted()
            values = sources.instagram_page(run, check_stop)
            if not values or any(item["ref"] not in known for item in values):
                break
    elif run["source"] == "All Search Sources":
        disabled = run.setdefault("source_unavailable", {})
        batches = []
        for provider in SEARCH_PROVIDERS:
            if provider in disabled:
                continue
            try:
                values = fetch_page(provider, run, page)
                if not values:
                    disabled[provider] = "No further results"
                else:
                    batches.append(values)
            except Exception as exc:
                disabled[provider] = str(exc)[:500]
        # Interleave the ranked lists without disturbing each provider's order.
        values = [rows[i] for i in range(max(map(len, batches), default=0))
                  for rows in batches if i < len(rows)]
        if not values and all(p in disabled for p in SEARCH_PROVIDERS):
            run["exhausted"] = True
    else:
        values = fetch_page(run["source"], run, page)
    unique = []
    for item in values:
        if item["ref"] not in known:
            known.add(item["ref"])
            unique.append({**item, "status": "pending"})
    run["page"] += 1
    run["items"].extend(unique)
    if not unique:
        run["exhausted"] = True


def completed_count(run):
    return sum(x["status"] == "complete" for x in run["items"])


def has_more(run):
    if run["status"] != "running":
        return False
    if run["max_images"] and completed_count(run) >= run["max_images"]:
        return False
    pending = any(x["status"] == "pending" for x in run["items"])
    return pending or (not run["retry_only"] and not run["exhausted"])


class InputSiphon:
    CATEGORY = CATEGORY + "/Legacy"
    DEPRECATED = True
    FUNCTION = "next_image"
    RETURN_TYPES = ("IMAGE", "STRING", "STRING", "SIPHON_JOB")
    RETURN_NAMES = ("image", "prompt", "source", "job")
    DESCRIPTION = "Loads one ordered image per execution. Connect job to Output Siphon for automatic continuation. No custom UI."

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "source": (["Local Folder", "Google Images", "Pinterest", "Bing Images", "Reddit", "Instagram Profile", "All Search Sources"],),
                "folder_or_search": ("STRING", {"default": ""}),
                "resolution": (["Any", "Full HD", "4K", "Custom"],),
                "min_width": ("INT", {"default": 0, "min": 0, "max": 10000}),
                "min_height": ("INT", {"default": 0, "min": 0, "max": 10000}),
                "image_format": (["All", "PNG", "JPEG", "WEBP", "BMP", "TIFF", "GIF"],),
                "shared_prompt": ("STRING", {"default": "", "multiline": True}),
                "individual_prompts": ("STRING", {"default": "{}", "multiline": True}),
                "mode": (["Batch", "Stream", "Full Profile"],),
                "max_images": ("INT", {"default": 50, "min": 0, "max": 100000}),
                "session_name": ("STRING", {"default": "visual-siphon"}),
                "action": (["Start", "Resume", "Retry failed", "Continue"],),
                "searxng_url": ("STRING", {"default": "http://127.0.0.1:8891"}),
                "step": ("INT", {"default": 0, "min": 0, "max": 2147483647}),
            },
            "optional": {"input_copy_folder": ("STRING", {"default": ""})},
            "hidden": {"unique_id": "UNIQUE_ID"},
        }

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        return float("nan")

    def next_image(self, source, folder_or_search, resolution, min_width, min_height,
                   image_format, shared_prompt, individual_prompts, mode, max_images,
                   session_name, action, searxng_url, step, unique_id=None, input_copy_folder=""):
        state.safe_id(session_name)
        if resolution == "Full HD":
            min_width, min_height = 1920, 1080
        elif resolution == "4K":
            min_width, min_height = 3840, 2160
        elif resolution == "Any":
            min_width, min_height = 0, 0
        if mode == "Full Profile":
            if source != "Instagram Profile":
                raise ValueError("Full Profile is only available for Instagram.")
            max_images = 0
        if source == "Instagram Profile" and not 0 <= max_images <= 200:
            raise ValueError("Instagram Profile requires 1–200 images, or Full Profile.")
        if mode == "Batch" and source != "Local Folder" and max_images == 0:
            raise ValueError("A web batch requires an explicit positive image limit. Use Stream for no fixed limit.")
        with state.LOCK:
            run = state.load(session_name)
            if action == "Start":
                if run and run["status"] == "running":
                    raise RuntimeError("This session is already running. Use Resume, Retry failed or Control Stop.")
                run = new_run(source, folder_or_search, searxng_url, max_images, min_width,
                              min_height, image_format, shared_prompt, parse_prompts(individual_prompts))
                run["input_copy_folder"] = input_copy_folder
            elif run is None:
                raise ValueError("This session does not exist. Select Start.")
            elif action == "Resume":
                run["status"] = "running"
                run["retry_only"] = False
                if run["source"] == "Instagram Profile":
                    run.pop("instagram_job_id", None)
                    run["instagram_offset"] = 0
                    run["exhausted"] = False
                for item in run["items"]:
                    if item["status"] == "working":
                        item["status"] = "pending"
            elif action == "Retry failed":
                run["status"] = "running"
                run["retry_only"] = True
                for item in run["items"]:
                    if item["status"] in {"working", "failed"}:
                        item["status"] = "pending"
                        item["retry"] = True
                    elif item["status"] == "pending":
                        item["status"] = "deferred"
            if action == "Resume":
                for item in run["items"]:
                    if item["status"] == "deferred":
                        item["status"] = "pending"
            run["session_name"] = session_name
            if run["status"] != "running" or state.stop_requested(session_name):
                interrupted()
            state.save(session_name, run)

        while True:
            if state.stop_requested(session_name):
                interrupted()
            comfy.model_management.throw_exception_if_processing_interrupted()
            with state.LOCK:
                run = state.load(session_name)
                if run["status"] != "running":
                    interrupted()
                if not has_more(run):
                    run["status"] = "complete_with_failures" if any(x["status"] == "failed" for x in run["items"]) else "complete"
                    for item in run["items"]:
                        if item["status"] == "deferred":
                            item["status"] = "pending"
                    state.save(session_name, run)
                    interrupted()
                entry = next(((i,x) for i,x in enumerate(run["items"])
                              if x["status"] == "pending"), None)
                if entry is None:
                    try:
                        append_page(run)
                    except Exception:
                        run["status"] = "stopped" if state.stop_requested(session_name) else "paused"
                        state.save(session_name, run)
                        raise
                    state.save(session_name, run)
                    continue
                index, item = entry
                item["status"] = "working"
                state.save(session_name, run)

            try:
                image, digest, raw, actual_format = sources.read_image(item, run["min_width"], run["min_height"], run["format"], return_raw=True)
            except (ValueError, FileNotFoundError) as exc:
                with state.LOCK:
                    run = state.load(session_name)
                    run["items"][index].update(status="skipped", error=str(exc)[:500])
                    state.save(session_name, run)
                continue
            except Exception as exc:
                with state.LOCK:
                    run = state.load(session_name)
                    run["items"][index].update(status="failed", error=str(exc)[:500])
                    state.save(session_name, run)
                continue
            with state.LOCK:
                run = state.load(session_name)
                if run["status"] != "running":
                    interrupted()
                if any(x.get("sha256") == digest and x["status"] == "complete"
                       for x in run["items"]):
                    run["items"][index].update(status="skipped", error="Duplicate content")
                    state.save(session_name, run)
                    continue
                run["items"][index]["sha256"] = digest
                state.save(session_name, run)
            ref = item["ref"]
            filename = Path(urlsplit(ref).path if item["source"] not in ("local", "instagram-local") else ref).name
            prompt = run["individual"].get(filename, run["individual"].get(str(index+1), run["prompt"]))
            with state.LOCK:
                current = state.load(session_name)
                current["items"][index]["prompt"] = prompt
                state.save(session_name, current)
            if run.get("input_copy_folder"):
                folder = Path(run["input_copy_folder"]).expanduser()
                folder.mkdir(parents=True, exist_ok=True)
                ext = {"JPEG": "jpg", "TIFF": "tif"}.get(actual_format, actual_format.lower())
                target = folder / f"input_{run['id']}_{index+1:06d}.{ext}"
                if not target.exists():
                    with target.open("xb") as file:
                        file.write(raw)
                with state.LOCK:
                    current = state.load(session_name)
                    current["items"][index]["input_copy"] = str(target.resolve())
                    state.save(session_name, current)
            tensor = torch.from_numpy(np.array(image, dtype=np.float32) / 255.0).unsqueeze(0)
            job = {"session": session_name, "run": run["id"], "index": index,
                   "node": str(unique_id), "step": step}
            return (tensor, prompt, ref, job)


class SourceInputSiphon(InputSiphon):
    """Default native image source. Prompts stay in the model's text encoder."""
    CATEGORY = CATEGORY
    DEPRECATED = False
    RETURN_TYPES = ("IMAGE", "STRING", "SIPHON_JOB")
    RETURN_NAMES = ("image", "source", "job")
    DESCRIPTION = "Streams one image per execution. Write prompts in the model's native text encoder. Use ComfyUI Cancel to stop the stream."

    @classmethod
    def INPUT_TYPES(cls):
        inputs = super().INPUT_TYPES()
        inputs["required"].pop("shared_prompt")
        inputs["required"].pop("individual_prompts")
        return inputs

    def next_image(self, **kwargs):
        image, _, source, job = super().next_image(shared_prompt="", individual_prompts="{}", **kwargs)
        return image, source, job


class OutputSiphon:
    CATEGORY = CATEGORY
    FUNCTION = "save_output"
    OUTPUT_NODE = True
    RETURN_TYPES = ()
    DESCRIPTION = "Saves one item's result and schedules the next native ComfyUI prompt; never publishes online."

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "images": ("IMAGE",),
                "job": ("SIPHON_JOB",),
                "output_folder": ("STRING", {"default": ""}),
                "filename_prefix": ("STRING", {"default": "siphon"}),
                "auto_continue": ("BOOLEAN", {"default": True}),
            },
            "hidden": {"prompt": "PROMPT", "extra_pnginfo": "EXTRA_PNGINFO"},
        }

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        return float("nan")

    def save_output(self, images, job, output_folder, filename_prefix, auto_continue,
                    prompt=None, extra_pnginfo=None):
        session, index = job["session"], job["index"]
        with state.LOCK:
            run = state.load(session)
            if run is None or run["id"] != job["run"]:
                raise RuntimeError("Job belongs to a different stream.")
            item = run["items"][index]
            if item["status"] != "working":
                raise RuntimeError("Item has already been saved or is not active.")
        folder = Path(output_folder).expanduser() if output_folder.strip() else (
            Path(folder_paths.get_output_directory()) / "VisualSiphon")
        folder.mkdir(parents=True, exist_ok=True)
        prefix = re.sub(r"[^a-zA-Z0-9_-]+", "_", filename_prefix).strip("_") or "siphon"
        paths = []
        for sequence, tensor in enumerate(images):
            name = f"{prefix}_{job['run']}_{index+1:06d}_{sequence+1:02d}.png"
            path = folder / name
            if path.exists():
                name = path.stem + "_" + uuid.uuid4().hex[:6] + ".png"
                path = folder / name
            rgb = (tensor.detach().cpu().numpy().clip(0,1)*255.0).round().astype(np.uint8)
            Image.fromarray(rgb).save(path, format="PNG")
            paths.append(str(path.resolve()))
        with state.LOCK:
            run = state.load(session)
            run["items"][index].update(status="complete", outputs=paths)
            if state.stop_requested(session):
                run["status"] = "stopped"
            more = has_more(run)
            if not more:
                run["status"] = ("complete_with_failures" if any(x["status"] == "failed" for x in run["items"]) else "complete") if run["status"] == "running" else run["status"]
            elif not auto_continue:
                run["status"] = "paused"
                if run["source"] == "Instagram Profile":
                    sources.instagram_cancel(run)
            state.save(session, run)

        if more and auto_continue and not state.stop_requested(session):
            if not isinstance(prompt, dict):
                raise RuntimeError("No API prompt available for continuation.")
            graph = {key: {'class_type': node['class_type'], 'inputs': copy.deepcopy(node['inputs'])}
                     for key, node in prompt.items() if isinstance(node, dict) and 'class_type' in node}
            node = graph.get(job["node"])
            if not node or node.get("class_type") not in INPUT_CLASSES:
                raise RuntimeError("Cannot locate the connected Input Siphon.")
            if sum(n.get("class_type") in INPUT_CLASSES for n in graph.values()) != 1 or sum(n.get("class_type") == OUTPUT_CLASS for n in graph.values()) != 1:
                raise RuntimeError("Automatic continuation requires exactly one Input and one Output Siphon.")
            node["inputs"]["action"] = "Continue"
            node["inputs"]["step"] = job["step"] + 1
            url = f"http://127.0.0.1:{args.port}/prompt"
            try:
                response = requests.post(url, json={"prompt": graph}, timeout=(3, 10))
                response.raise_for_status()
                next_id = response.json()["prompt_id"]
            except Exception:
                with state.LOCK:
                    run = state.load(session)
                    run["status"] = "stopped" if state.stop_requested(session) else "paused"
                    state.save(session, run)
                raise
            with state.LOCK:
                run = state.load(session)
                run["next_prompt_id"] = next_id
                state.save(session, run)
        message = f"Saved {len(paths)} file(s). Total completed: {completed_count(run)}. Status: {run['status']}"
        print("[Visual Siphon]", message, flush=True)
        return {"ui": {"text": [message, *paths]}}


class SiphonControl:
    CATEGORY = CATEGORY
    FUNCTION = "control"
    OUTPUT_NODE = True
    RETURN_TYPES = ()
    DESCRIPTION = "Use in a separate native workflow to pause or stop a session, or read its status."

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "session_name": ("STRING", {"default": "visual-siphon"}),
            "command": (["Status", "Pause", "Stop"],),
        }}

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        return float("nan")

    def control(self, session_name, command):
        with state.LOCK:
            run = state.load(session_name)
            if run is None:
                return {"ui": {"text": ["No session found."]}}
            if command != "Status":
                if command == "Stop":
                    state.request_stop(session_name)
                run["status"] = "paused" if command == "Pause" else "stopped"
                if run["source"] == "Instagram Profile":
                    sources.instagram_cancel(run)
                state.save(session_name, run)
            count = {}
            for entry in run["items"]:
                count[entry["status"]] = count.get(entry["status"], 0) + 1
            message = f"{session_name}: {run['status']} {count}"
            print("[Visual Siphon]", message, flush=True)
        return {"ui": {"text": [message]}}