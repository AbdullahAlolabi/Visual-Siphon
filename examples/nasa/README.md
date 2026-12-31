# NASA source demo

Public profile: https://www.instagram.com/nasa/

A live one-image acquisition from the public profile with the independent
Visual Siphon Instagram connector passed on ComfyUI 0.50.0. The image was
fed to a local Qwen image-edit workflow and the cinematic result was saved.
One original, one output, zero failed downloads. No private-profile examples
or account archives are included.

Import `workflows/03-nasa-source-demo.json` for the one-image source test.
To reproduce the creative edit, connect the Image output to your
locally installed image-edit model and write the instruction in its native text encoder. Connect its decoded output to Output Siphon.
The supplied workflow is a model-independent passthrough, not a bundled model.
The demonstration includes the metadata-cleaned local original and edited result:

![NASA input](nasa-input.png)

![Qwen output](nasa-qwen-output.png)
