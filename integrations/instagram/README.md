# Visual Siphon — optional Instagram connector (Windows)

This is the separate local integration of the existing Open IGDownload-based
browser/native bridge. Upstream: https://github.com/obsxrver/Open-IGDownload.
It does not share the original installation, queue, browser extension ID,
archives, or native host. No cookies, passwords, browser profiles, download
archives or job state are bundled.

## Local setup

- Node.js 22+ and Windows .NET Framework compiler.
- Open `chrome://extensions` in a browser profile you choose, enable Developer
  mode, then Load unpacked and select this integration's `browser-extension`
  directory. Use a separate profile or disable the other downloader in that
  profile to avoid simultaneous page controls.
- Copy the new extension ID shown by Chrome. From this integration folder,
  run `./setup-native-host.ps1 -ExtensionId NEW_EXTENSION_ID`.
  It registers only `org.visualsiphon.instagram`, never the original host.
- Keep a normal Chrome window open with a valid Instagram session you control.
  Complete login or challenges directly in the browser as needed. Run
  `node cli.cjs readiness`; both browser_connected and roundtrip_verified
  must be true before use.

## ComfyUI

Select **Instagram Profile** in Input Siphon. Enter @username or a profile URL
and choose Batch (1 to 200) or Full Profile (all accessible post photos). This source obtains still photos from
accessible posts via the optional companion, records their verified order,
then hands them to the normal sequential Comfy workflow. It does not collect
reels, stories, comments, or publish anything. If the connection is unavailable,
the node stops with a clear setup error rather than silently switching providers.
Instagram is not included in All Search Sources.

## Validation

`node --test tests/*.test.cjs` for the native companion;
`npm run check` inside browser-extension for browser fixtures.
The native and browser test suites passed locally before live setup.
Live Instagram end-to-end testing is pending activation of this independent
extension. Do not describe this integration as verified or release it as
complete until that test succeeds. The existing original downloader stays intact.
Third-party source distribution terms must be confirmed before public release.
