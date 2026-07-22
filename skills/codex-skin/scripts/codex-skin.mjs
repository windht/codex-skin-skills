#!/usr/bin/env node

import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CdpError,
  assertCdpPort,
  discoverCodexTargets,
  evaluateOnTarget,
  requireSingleCodexTarget,
} from "./cdp.mjs";

const STYLE_ID = "codex-skin-style";
const OWNER = "codex-skin-v1";
const ROOT_MARKER = "data-codex-skin-active";
const BLOB_URL_MARKER = "data-codex-skin-blob-url";
const SURFACE_SELECTOR = ':root[data-codex-window-type="electron"] .app-shell-main-content-viewport';
const COLOR_VARIABLE = "--codex-skin-color";
const IMAGE_VARIABLE = "--codex-skin-image";
const MAIN_BACKGROUND_VARIABLE = "--codex-skin-main-background";
const DECORATION_OPACITY_VARIABLE = "--codex-skin-decoration-opacity";
const OVERLAY_OPACITY_VARIABLE = "--codex-skin-overlay-opacity";
const DEFAULT_IMAGE_TINT = "#0b1020";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const IMAGE_TYPES = new Map([
  [".avif", "image/avif"],
  [".gif", "image/gif"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
]);

const IMAGE_DATA_URL_PATTERN = /^data:image\/(?:avif|gif|jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const HEX_COLOR_PATTERN = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

const SKIN_CSS = `
:root[data-codex-skin-active="codex-skin-v1"],
:root[data-codex-skin-active="codex-skin-v1"] body {
  background-color: var(--codex-skin-color) !important;
}

:root[data-codex-skin-active="codex-skin-v1"] .app-shell-main-content-viewport {
  position: relative !important;
  isolation: isolate !important;
  background-color: var(--codex-skin-main-background, var(--codex-skin-color)) !important;
}

:root[data-codex-skin-active="codex-skin-v1"] .app-shell-main-content-viewport::before,
:root[data-codex-skin-active="codex-skin-v1"] .app-shell-main-content-viewport::after {
  content: "";
  position: absolute;
  inset: 0;
  pointer-events: none !important;
}

:root[data-codex-skin-active="codex-skin-v1"] .app-shell-main-content-viewport::before {
  z-index: -2;
  background-color: var(--codex-skin-color);
  background-image: var(--codex-skin-image, none);
  background-position: center;
  background-repeat: no-repeat;
  background-size: cover;
  opacity: var(--codex-skin-decoration-opacity, 0);
}

:root[data-codex-skin-active="codex-skin-v1"] .app-shell-main-content-viewport::after {
  z-index: -1;
  background: rgba(5, 8, 15, 0.58);
  opacity: var(--codex-skin-overlay-opacity, 0);
}
`.trim();

export class SkinError extends Error {
  constructor(message) {
    super(message);
    this.name = "SkinError";
  }
}

export function validateHexColor(value) {
  if (typeof value !== "string" || !HEX_COLOR_PATTERN.test(value)) {
    throw new SkinError("Color must be a CSS hex value such as #0b1020.");
  }
  return value.toLowerCase();
}

function validateImageDataUrl(value) {
  if (typeof value !== "string" || !IMAGE_DATA_URL_PATTERN.test(value)) {
    throw new SkinError("Image data must be a supported base64 image data URL.");
  }
  return value;
}

export async function imageFileToDataUrl(imagePath) {
  if (typeof imagePath !== "string" || !path.isAbsolute(imagePath)) {
    throw new SkinError("Background image path must be an absolute local path.");
  }

  const extension = path.extname(imagePath).toLowerCase();
  const mediaType = IMAGE_TYPES.get(extension);
  if (!mediaType) {
    throw new SkinError(`Unsupported image type: ${extension || "no extension"}.`);
  }

  let metadata;
  try {
    metadata = await stat(imagePath);
  } catch {
    throw new SkinError(`Unable to read background image: ${imagePath}`);
  }
  if (!metadata.isFile()) {
    throw new SkinError("Background image must be a regular file.");
  }
  if (metadata.size > MAX_IMAGE_BYTES) {
    throw new SkinError(
      `Background image exceeds the ${Math.floor(MAX_IMAGE_BYTES / 1024 / 1024)} MiB limit.`,
    );
  }

  const contents = await readFile(imagePath);
  return `data:${mediaType};base64,${contents.toString("base64")}`;
}

function expressionConfig({ color, imageDataUrl = null }) {
  const safeColor = validateHexColor(color);
  const image = imageDataUrl === null ? null : validateImageDataUrl(imageDataUrl);
  const imageMode = Boolean(image);
  return {
    styleId: STYLE_ID,
    owner: OWNER,
    rootMarker: ROOT_MARKER,
    blobUrlMarker: BLOB_URL_MARKER,
    surfaceSelector: SURFACE_SELECTOR,
    colorVariable: COLOR_VARIABLE,
    imageVariable: IMAGE_VARIABLE,
    mainBackgroundVariable: MAIN_BACKGROUND_VARIABLE,
    decorationOpacityVariable: DECORATION_OPACITY_VARIABLE,
    overlayOpacityVariable: OVERLAY_OPACITY_VARIABLE,
    color: safeColor,
    image,
    mainBackground: imageMode ? "transparent" : safeColor,
    decorationOpacity: imageMode ? "0.42" : "0",
    overlayOpacity: imageMode ? "1" : "0",
    mode: imageMode ? "image" : "color",
    css: SKIN_CSS,
  };
}

/** Build a fixed renderer operation. User input is present only inside JSON data. */
export function buildApplyExpression(input) {
  const config = expressionConfig(input);
  return `(() => {
  const config = ${JSON.stringify(config)};
  const root = document.documentElement;
  const surface = root.querySelector(config.surfaceSelector);
  if (!surface) {
    return { ok: false, error: "Codex main viewport was not found." };
  }

  const existing = document.getElementById(config.styleId);
  if (
    existing &&
    (existing.tagName !== "STYLE" || existing.dataset.codexSkinOwner !== config.owner)
  ) {
    return { ok: false, error: "Refusing to replace an unowned style marker." };
  }
  const existingRootMarker = root.getAttribute(config.rootMarker);
  if (existingRootMarker && existingRootMarker !== config.owner) {
    return { ok: false, error: "Refusing to replace an unowned root marker." };
  }

  let blobUrl = null;
  if (config.image) {
    try {
      const separator = config.image.indexOf(",");
      const mediaTypeEnd = config.image.indexOf(";", 5);
      const binary = atob(config.image.slice(separator + 1));
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
      }
      blobUrl = URL.createObjectURL(
        new Blob([bytes], { type: config.image.slice(5, mediaTypeEnd) }),
      );
    } catch {
      return { ok: false, error: "Unable to create a renderer Blob URL for the image." };
    }
  }

  const previousBlobUrl =
    existingRootMarker === config.owner ? root.getAttribute(config.blobUrlMarker) : null;
  let style;
  try {
    style = existing || document.createElement("style");
    if (!existing) {
      style.id = config.styleId;
      style.dataset.codexSkinOwner = config.owner;
      (document.head || document.documentElement).append(style);
    }
    style.textContent = config.css;
    root.setAttribute(config.rootMarker, config.owner);
    root.style.setProperty(config.colorVariable, config.color);
    root.style.setProperty(config.imageVariable, blobUrl ? 'url("' + blobUrl + '")' : "none");
    root.style.setProperty(config.mainBackgroundVariable, config.mainBackground);
    root.style.setProperty(config.decorationOpacityVariable, config.decorationOpacity);
    root.style.setProperty(config.overlayOpacityVariable, config.overlayOpacity);
    if (blobUrl) root.setAttribute(config.blobUrlMarker, blobUrl);
    else root.removeAttribute(config.blobUrlMarker);
  } catch {
    if (blobUrl) URL.revokeObjectURL(blobUrl);
    return { ok: false, error: "Unable to install the Codex Skin style state." };
  }
  if (previousBlobUrl && previousBlobUrl !== blobUrl && previousBlobUrl.startsWith("blob:")) {
    URL.revokeObjectURL(previousBlobUrl);
  }

  const before = getComputedStyle(surface, "::before");
  const after = getComputedStyle(surface, "::after");
  const marker = document.getElementById(config.styleId) === style;
  const surfacePresent = Boolean(root.querySelector(config.surfaceSelector));
  const decorativeLayersClickable = before.pointerEvents !== "none" || after.pointerEvents !== "none";
  const imageApplied =
    !config.image ||
    (root.getAttribute(config.blobUrlMarker) === blobUrl &&
      root.style.getPropertyValue(config.imageVariable).includes(blobUrl) &&
      before.backgroundImage !== "none");
  return {
    ok:
      marker &&
      surfacePresent &&
      root.getAttribute(config.rootMarker) === config.owner &&
      !decorativeLayersClickable &&
      imageApplied,
    mode: config.mode,
    marker,
    surfacePresent,
    imageApplied,
    beforePointerEvents: before.pointerEvents,
    afterPointerEvents: after.pointerEvents,
  };
})()`;
}

export function buildClearExpression() {
  const config = {
    styleId: STYLE_ID,
    owner: OWNER,
    rootMarker: ROOT_MARKER,
    blobUrlMarker: BLOB_URL_MARKER,
    properties: [
      COLOR_VARIABLE,
      IMAGE_VARIABLE,
      MAIN_BACKGROUND_VARIABLE,
      DECORATION_OPACITY_VARIABLE,
      OVERLAY_OPACITY_VARIABLE,
    ],
  };
  return `(() => {
  const config = ${JSON.stringify(config)};
  const root = document.documentElement;
  const existing = document.getElementById(config.styleId);
  if (
    existing &&
    (existing.tagName !== "STYLE" || existing.dataset.codexSkinOwner !== config.owner)
  ) {
    return { ok: false, error: "Refusing to remove an unowned style marker." };
  }

  const ownedRoot = root.getAttribute(config.rootMarker) === config.owner;
  const blobUrl = ownedRoot ? root.getAttribute(config.blobUrlMarker) : null;
  if (existing) existing.remove();
  if (ownedRoot) {
    root.removeAttribute(config.rootMarker);
    root.removeAttribute(config.blobUrlMarker);
    for (const property of config.properties) root.style.removeProperty(property);
    if (blobUrl && blobUrl.startsWith("blob:")) URL.revokeObjectURL(blobUrl);
  }

  return {
    ok: !document.getElementById(config.styleId) && root.getAttribute(config.rootMarker) !== config.owner,
    removedStyle: Boolean(existing),
    removedRootState: ownedRoot,
    revokedBlobUrl: Boolean(blobUrl && blobUrl.startsWith("blob:")),
  };
})()`;
}

export function buildStatusExpression() {
  const config = {
    styleId: STYLE_ID,
    owner: OWNER,
    rootMarker: ROOT_MARKER,
    blobUrlMarker: BLOB_URL_MARKER,
    surfaceSelector: SURFACE_SELECTOR,
    imageVariable: IMAGE_VARIABLE,
  };
  return `(() => {
  const config = ${JSON.stringify(config)};
  const root = document.documentElement;
  const surface = root.querySelector(config.surfaceSelector);
  const style = document.getElementById(config.styleId);
  const styleOwned = Boolean(
    style && style.tagName === "STYLE" && style.dataset.codexSkinOwner === config.owner,
  );
  const markerConflict = Boolean(style && !styleOwned);
  const before = surface ? getComputedStyle(surface, "::before") : null;
  const after = surface ? getComputedStyle(surface, "::after") : null;
  const blobUrl = root.getAttribute(config.blobUrlMarker);
  const imageApplied =
    !blobUrl ||
    (root.style.getPropertyValue(config.imageVariable).includes(blobUrl) &&
      before?.backgroundImage !== "none");
  return {
    ok: Boolean(surface) && !markerConflict && imageApplied,
    surfacePresent: Boolean(surface),
    styleOwned,
    rootOwned: root.getAttribute(config.rootMarker) === config.owner,
    markerConflict,
    imageApplied,
    beforeBackgroundImage: before ? before.backgroundImage : null,
    beforePointerEvents: before ? before.pointerEvents : null,
    afterPointerEvents: after ? after.pointerEvents : null,
  };
})()`;
}

export function parseCommandArgs(argv) {
  const [command, ...tokens] = argv;
  if (!command || command === "--help" || command === "-h") {
    return { command: "help" };
  }
  if (!["status", "apply", "clear"].includes(command)) {
    throw new SkinError("Command must be one of: status, apply, clear.");
  }

  const options = {};
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!["--port", "--color", "--image"].includes(token)) {
      throw new SkinError(`Unknown option: ${token}`);
    }
    if (Object.hasOwn(options, token)) {
      throw new SkinError(`Option may be supplied only once: ${token}`);
    }
    const value = tokens[index + 1];
    if (!value || value.startsWith("--")) {
      throw new SkinError(`Missing value for ${token}.`);
    }
    options[token] = value;
    index += 1;
  }

  if (!Object.hasOwn(options, "--port") || !/^\d+$/.test(options["--port"])) {
    throw new SkinError("Pass a numeric --port for the loopback CDP endpoint.");
  }
  const port = assertCdpPort(options["--port"]);

  if (command === "apply") {
    const hasColor = Object.hasOwn(options, "--color");
    const hasImage = Object.hasOwn(options, "--image");
    if (hasColor === hasImage) {
      throw new SkinError("Apply exactly one of --color or --image.");
    }
    return {
      command,
      port,
      color: hasColor ? options["--color"] : null,
      imagePath: hasImage ? options["--image"] : null,
    };
  }

  if (Object.hasOwn(options, "--color") || Object.hasOwn(options, "--image")) {
    throw new SkinError(`${command} accepts only --port.`);
  }
  return { command, port };
}

function assertRendererResult(operation, result) {
  if (!result || result.ok !== true) {
    const detail = result?.error ? `: ${result.error}` : ".";
    throw new SkinError(`Codex renderer ${operation} check failed${detail}`);
  }
  return result;
}

export async function runCommand(parsed, dependencies = {}) {
  if (parsed.command === "help") return { command: "help" };

  const targets = await discoverCodexTargets({
    port: parsed.port,
    fetchImpl: dependencies.fetchImpl,
    timeoutMs: dependencies.discoveryTimeoutMs,
  });
  const target = requireSingleCodexTarget(targets);

  let expression;
  if (parsed.command === "apply") {
    if (parsed.color) {
      expression = buildApplyExpression({ color: parsed.color });
    } else {
      const imageDataUrl = await imageFileToDataUrl(parsed.imagePath);
      expression = buildApplyExpression({ color: DEFAULT_IMAGE_TINT, imageDataUrl });
    }
  } else if (parsed.command === "clear") {
    expression = buildClearExpression();
  } else {
    expression = buildStatusExpression();
  }

  const renderer = assertRendererResult(
    parsed.command,
    await evaluateOnTarget(target, expression, dependencies.connectionOptions),
  );
  return {
    command: parsed.command,
    port: parsed.port,
    target: { id: target.id, url: target.url },
    renderer,
  };
}

export const HELP_TEXT = `Codex Skin - one-shot Codex Desktop renderer backgrounds

Usage:
  codex-skin.mjs status --port <port>
  codex-skin.mjs apply --color <#rrggbb> --port <port>
  codex-skin.mjs apply --image </absolute/path/background.png> --port <port>
  codex-skin.mjs clear --port <port>

The endpoint must be a deliberately enabled loopback CDP port. This tool has no eval command.`;

export async function main(argv = process.argv.slice(2)) {
  const parsed = parseCommandArgs(argv);
  if (parsed.command === "help") {
    process.stdout.write(`${HELP_TEXT}\n`);
    return;
  }
  const result = await runCommand(parsed);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    const prefix = error instanceof CdpError || error instanceof SkinError ? "Codex Skin" : "Codex Skin unexpected error";
    process.stderr.write(`${prefix}: ${message}\n`);
    process.exitCode = 1;
  });
}
