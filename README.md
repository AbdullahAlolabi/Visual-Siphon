![Visual Siphon](banner.png)

# Visual Siphon

**Source → ComfyUI → destination.** Native, editable nodes for sequential image
processing. No separate ComfyUI dashboard. One image at a time, with ordered
sources, native model prompt controls, and exact-content deduplication.

## Live demo — NASA

The Instagram connector acquired one public NASA image, passed it into a local
Qwen image-edit workflow and saved the cinematic result. The demo uses a
single-image batch; no private accounts or media are included.

| Source image | Qwen transformation |
| --- | --- |
| ![NASA input](examples/nasa/nasa-input.png) | ![NASA cinematic output](examples/nasa/nasa-qwen-output.png) |

[Reproduce the NASA demo](examples/nasa/README.md).

## Quick start

1. Place this folder in `ComfyUI/custom_nodes/Visual-Siphon`.
2. Install `requirements.txt` in the same Python environment as ComfyUI.
3. Restart ComfyUI and import `workflows/01-local-folder.json`.
4. Choose a folder or search source, minimum resolution and type,
   and batch count. Write your prompt in the model's native text encoder, not the Input Siphon. Connect your own model between the Input and Output nodes.
5. Keep the Job connection; queue once. Output Siphon schedules the next item. Click native ComfyUI Cancel to stop the entire stream, not just the current image.

## Sources and modes

| Source | Setup | Verified |
|---|---|---|
| Local Folder | None | Natural file order, filtering, retries |
| Google Images | Local SearXNG | Search + local Qwen output |
| Bing Images | Local SearXNG | Search + local Qwen output |
| Pinterest | Gallery-dl on PATH | Original images + local Qwen output |
| Instagram Profile | Optional independent Chrome/native connector on Windows | NASA source-to-Qwen; full-profile photos and resume |
| Reddit | Gallery-dl on PATH | Experimental; access refused in live test |
| All Search Sources | Common keyword across Google, Bing, Pinterest, Reddit | Implemented; combined live verification pending |

Run `python configure_search.py` and `docker compose up -d` for the local
SearXNG instance. No paid search API is required. Install Gallery-dl separately.
For Instagram, follow [the connector setup](integrations/instagram/README.md).
Its browser integration is optional; upstream attribution and license scope are
documented in [THIRD_PARTY_NOTICE.md](THIRD_PARTY_NOTICE.md).

- **Batch:** choose a count.
- **Stream:** set count to zero for available results until stopped or exhausted.
  Search providers may have their own limits; a stream is not guaranteed infinite.
- **Full Profile:** Instagram still images only, until all accessible post pages
  are exhausted. Videos are not downloaded.
- **Resolution:** Any, Full HD, 4K or custom minimum width and height. The output
  resolution is controlled by the image-processing workflow.
- **Output:** local folder and filename prefix. Optionally save accepted
  original bytes to `input_copy_folder`. No automatic web publishing.

## Native workflows

- [Local Folder](workflows/01-local-folder.json): passthrough for any image model.
- [Instagram Full Profile](workflows/02-instagram-full-profile.json): profile
  input and editable destination.
- [NASA example](examples/nasa/README.md): public one-image demonstration.
- [Qwen Image Edit](workflows/05-qwen-image-edit.json), [Qwen Image 2.1](workflows/06-qwen-image-2.1-official.json), [MiniMax H3](workflows/07-minimax-h3-official.json): separate editable model workflows. Official model weights and native prompt controls are preserved; use the relevant local model dependencies.
- [Control](workflows/04-control.json): optional advanced status,
  pause or stop. Retry failed and Resume are Input Siphon actions. Existing v0.1.0 graphs remain supported via the deprecated legacy Input node. New workflows use the image-only Input node.
  No successful item is regenerated on resume.

Tested on **ComfyUI 0.50.0**. Model weights are not bundled; Qwen is an example,
not a dependency. Provider errors are reported rather than silently substituted.
Use only media you are authorized to access and process.

## Repository layout

```
nodes.py / sources.py / state.py    ComfyUI backend
workflows/                         Editable native graph examples
integrations/instagram/             Optional isolated companion
examples/nasa/                     Public demonstration and reproducibility
docs/                              Validation and release notes
```

[Validation notes](docs/VALIDATION.md) · [License scope](THIRD_PARTY_NOTICE.md)
