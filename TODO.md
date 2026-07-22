# Codex Skin TODO

## Visual iframe and local HTML backgrounds

- [ ] Add a trusted `apply --iframe <https-url>` mode for a non-interactive visual background behind native Codex content.
- [ ] Add an explicitly user-approved local HTML visual mode. Treat local HTML as active code: require an absolute path, load it through a renderer-owned Blob URL rather than `file:`, and never silently load or execute arbitrary local content.
- [ ] Keep iframe and local-HTML hosts behind native content with a fixed layout, controlled z-index, and `pointer-events: none` by default.
- [ ] Restrict initial remote sources to HTTPS and an allowlist or user-owned origin. Report framing failures caused by `X-Frame-Options`, CSP `frame-ancestors`, or Codex CSP instead of claiming universal iframe support.
- [ ] Remove the iframe/local-HTML host, Blob URLs, styles, listeners, and any future observers on replacement or `clear`.
- [ ] Require separate explicit approval before enabling interaction, audio, microphone, camera, screen capture, clipboard, downloads, navigation, or other iframe permissions.
- [ ] Add a performance control and live checks for GPU, responsiveness, click-through behavior, and reload cleanup before calling the mode supported.
