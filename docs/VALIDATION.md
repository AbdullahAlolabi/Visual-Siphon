# Validation

- ComfyUI 0.50.0: native registration, per-image queue, file/dimension filtering,
  shared prompts, manual overrides, explicit stop/resume and failed-only retry.
- Google, Bing and Pinterest: actual image acquisition and local Qwen output,
  bounded batches stopped at requested count. Some external image hosts refused
  downloads; failures were logged and valid images continued.
- Instagram: native browser round-trip, one public NASA image downloaded and
  locally edited; full-profile pagination, file verification, video exclusion,
  deduplication and interrupted-session resume verified with a private test whose
  account name and media are intentionally excluded.
- Windows journal-sharing recovery: simulated EPERM regression test and live
  recovery proved prior successful images were not downloaded twice.
- Reddit and combined search remain experimental until separate live validation.
- Native browser setup requires Windows, Node.js 22+ and a user-enabled
  Chromium extension. There are no uploaded credentials or signed sessions.
