---
name: codex-skin
description: Safely inspect, apply, or clear a one-shot base color or local image background in a Codex Desktop renderer exposed through a deliberately enabled loopback Chrome DevTools Protocol endpoint. Use when Codex needs a temporary renderer skin color/image swap or cleanup, and require explicit approval before quitting, relaunching, or enabling remote debugging for Codex Desktop.
---

# Codex Skin

Use this skill for a small, reversible Codex Desktop skin treatment. Treat it as a local renderer operation, not an official theming API.

## Safety gate

- Treat renderer CDP access as privileged local control.
- Require explicit user approval before quitting, relaunching, or otherwise enabling remote debugging in an already-running Codex app.
- Bind CDP only to `127.0.0.1` with an explicitly chosen port. Never expose the port to a LAN address, tunnel, or proxy.
- Do not start a watcher, server, daemon, browser session, or mutation observer. Each command must finish after one request and close its CDP socket.
- Do not add an arbitrary JavaScript-evaluation option, untrusted selector option, or `file:` URL path. The supplied commands accept only a port, a hex color, or a validated local image.

On the known Mac, Codex is bundled at `/Applications/ChatGPT.app` and its bundled Node runtime is `/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node`. Confirm the actual app/runtime path before using it on another machine.

## Relaunch Codex with loopback CDP

After receiving explicit approval, record the running app PID, request a graceful quit, wait for that PID to exit, then launch the installed bundle with a loopback-only debug port:

```bash
osascript -e 'tell application id "com.openai.codex" to quit'
open -n -a "ChatGPT" --args \
  --remote-debugging-address=127.0.0.1 \
  --remote-debugging-port=9222
```

Run `status --port 9222` after the new renderer finishes loading. Do not pass `--remote-debugging-address=0.0.0.0`, do not reuse a port without checking it, and do not force-kill the app unless the user explicitly requests that escalation. After a temporary live test, run `clear`, quit the debug-launched instance, and relaunch normally unless the user asks to keep the test instance open for review.

## Run a static operation

Set the Node runtime and skill directory, then inspect the intentionally enabled endpoint before making a change:

```bash
NODE=/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node
SKILL_DIR=/absolute/path/to/codex-skin
"$NODE" "$SKILL_DIR/scripts/codex-skin.mjs" status --port 9222
```

Run exactly one of these operations:

```bash
"$NODE" "$SKILL_DIR/scripts/codex-skin.mjs" apply --color '#0b1020' --port 9222
"$NODE" "$SKILL_DIR/scripts/codex-skin.mjs" apply --image /absolute/path/background.png --port 9222
"$NODE" "$SKILL_DIR/scripts/codex-skin.mjs" clear --port 9222
```

Pass a hex color only. Pass an absolute regular file with extension `.avif`, `.gif`, `.jpeg`, `.jpg`, `.png`, or `.webp` for an image. Keep images at or below 10 MiB. The script transfers an approved image as data, creates a short renderer-owned Blob URL for CSS, and revokes that Blob URL on replacement or clear; it never relies on `file:` URLs.

Read the JSON response. An `ok: true` apply result confirms that the namespaced style marker and intended main viewport exist and that both decorative pseudo-layers have `pointer-events: none`. A `clear` result removes only `codex-skin` state and refuses to touch a conflicting marker.

## Scope and follow-up

Limit v1 to the main viewport base color or a tinted, non-interactive image. Do not attempt a full redesign, persistent reload behavior, iframe mode, audio, or interactive overlays.

For a later trusted iframe implementation, retain the same one-shot lifecycle and cleanup guarantees. Require an allowlisted HTTPS source, keep the host non-interactive by default, remove its host/listeners/styles on clear, and validate framing and performance in a live target before promising support.

## Validate changes

Use the bundled Node runtime for syntax and offline tests:

```bash
"$NODE" --check "$SKILL_DIR/scripts/cdp.mjs"
"$NODE" --check "$SKILL_DIR/scripts/codex-skin.mjs"
"$NODE" --test "$SKILL_DIR/tests/cdp.test.mjs" "$SKILL_DIR/tests/skin.test.mjs"
```

Use `status`, apply a single color, inspect the returned verification, and run `clear` after any explicitly approved live test. Verify that the native sidebar and composer still accept input before reporting a live image treatment as complete. Do not leave Codex in debug mode or a CDP socket open unless the user explicitly asks to keep that test setup available.
