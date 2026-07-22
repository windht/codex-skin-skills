import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  SkinError,
  buildApplyExpression,
  buildClearExpression,
  imageFileToDataUrl,
  parseCommandArgs,
  validateHexColor,
} from "../scripts/codex-skin.mjs";

class FakeStyleDeclaration {
  constructor() {
    this.properties = new Map();
  }

  setProperty(name, value) {
    this.properties.set(name, value);
  }

  getPropertyValue(name) {
    return this.properties.get(name) || "";
  }

  removeProperty(name) {
    const previous = this.getPropertyValue(name);
    this.properties.delete(name);
    return previous;
  }
}

class FakeElement {
  constructor(tagName, document) {
    this.tagName = tagName.toUpperCase();
    this.document = document;
    this.dataset = {};
    this.attributes = new Map();
    this.style = new FakeStyleDeclaration();
    this.id = "";
    this.textContent = "";
  }

  append(child) {
    this.document.register(child);
  }

  remove() {
    this.document.unregister(this);
  }

  setAttribute(name, value) {
    this.attributes.set(name, value);
  }

  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  querySelector(selector) {
    return selector.includes("app-shell-main-content-viewport") ? this.document.surface : null;
  }
}

class FakeDocument {
  constructor() {
    this.elementsById = new Map();
    this.documentElement = new FakeElement("html", this);
    this.head = new FakeElement("head", this);
    this.surface = new FakeElement("div", this);
  }

  createElement(tagName) {
    return new FakeElement(tagName, this);
  }

  getElementById(id) {
    return this.elementsById.get(id) || null;
  }

  register(element) {
    if (element.id) this.elementsById.set(element.id, element);
  }

  unregister(element) {
    if (element.id && this.elementsById.get(element.id) === element) {
      this.elementsById.delete(element.id);
    }
  }
}

function createBlobRuntime() {
  let nextBlobId = 0;
  const revoked = [];
  return {
    URL: {
      createObjectURL() {
        nextBlobId += 1;
        return `blob:codex-skin-test/${nextBlobId}`;
      },
      revokeObjectURL(url) {
        revoked.push(url);
      },
    },
    Blob: class FakeBlob {
      constructor(parts, options) {
        this.parts = parts;
        this.type = options.type;
      }
    },
    atob(value) {
      return Buffer.from(value, "base64").toString("binary");
    },
    revoked,
  };
}

function evaluateExpression(expression, document, blobRuntime = createBlobRuntime()) {
  return Function(
    "document",
    "getComputedStyle",
    "URL",
    "Blob",
    "atob",
    `"use strict"; return ${expression};`,
  )(
    document,
    (_element, pseudo) => ({
      pointerEvents: "none",
      backgroundImage:
        pseudo === "::before"
          ? document.documentElement.style.getPropertyValue("--codex-skin-image") || "none"
          : "none",
    }),
    blobRuntime.URL,
    blobRuntime.Blob,
    blobRuntime.atob,
  );
}

test("apply replaces its own state idempotently and clear removes only that state", () => {
  const document = new FakeDocument();
  const blobRuntime = createBlobRuntime();
  const colorResult = evaluateExpression(buildApplyExpression({ color: "#0B1020" }), document, blobRuntime);
  assert.equal(colorResult.ok, true);
  assert.equal(colorResult.mode, "color");
  assert.equal(document.getElementById("codex-skin-style").tagName, "STYLE");
  assert.equal(document.documentElement.style.getPropertyValue("--codex-skin-color"), "#0b1020");

  const imageResult = evaluateExpression(
    buildApplyExpression({
      color: "#0b1020",
      imageDataUrl: "data:image/png;base64,AA==",
    }),
    document,
    blobRuntime,
  );
  assert.equal(imageResult.ok, true);
  assert.equal(imageResult.mode, "image");
  assert.equal(document.elementsById.size, 1);
  assert.match(document.documentElement.style.getPropertyValue("--codex-skin-image"), /^url\("blob:/);

  const cleared = evaluateExpression(buildClearExpression(), document, blobRuntime);
  assert.deepEqual(cleared, {
    ok: true,
    removedStyle: true,
    removedRootState: true,
    revokedBlobUrl: true,
  });
  assert.equal(document.getElementById("codex-skin-style"), null);
  assert.equal(document.documentElement.getAttribute("data-codex-skin-active"), null);
  assert.equal(document.documentElement.style.getPropertyValue("--codex-skin-color"), "");

  const clearedAgain = evaluateExpression(buildClearExpression(), document, blobRuntime);
  assert.deepEqual(clearedAgain, {
    ok: true,
    removedStyle: false,
    removedRootState: false,
    revokedBlobUrl: false,
  });
});

test("clear refuses to remove a conflicting marker", () => {
  const document = new FakeDocument();
  const foreignStyle = document.createElement("style");
  foreignStyle.id = "codex-skin-style";
  foreignStyle.dataset.codexSkinOwner = "someone-else";
  document.head.append(foreignStyle);

  const result = evaluateExpression(buildClearExpression(), document);
  assert.equal(result.ok, false);
  assert.equal(document.getElementById("codex-skin-style"), foreignStyle);
});

test("image mode uses a renderer Blob URL and clear revokes it", () => {
  const document = new FakeDocument();
  const blobRuntime = createBlobRuntime();
  const applied = evaluateExpression(
    buildApplyExpression({
      color: "#0b1020",
      imageDataUrl: "data:image/png;base64,AA==",
    }),
    document,
    blobRuntime,
  );

  assert.equal(applied.ok, true);
  assert.equal(document.documentElement.getAttribute("data-codex-skin-blob-url"), "blob:codex-skin-test/1");
  assert.equal(
    document.documentElement.style.getPropertyValue("--codex-skin-image"),
    'url("blob:codex-skin-test/1")',
  );

  evaluateExpression(buildClearExpression(), document, blobRuntime);
  assert.deepEqual(blobRuntime.revoked, ["blob:codex-skin-test/1"]);
});

test("serializes only validated data into generated renderer expressions", () => {
  const expression = buildApplyExpression({
    color: "#0B1020",
    imageDataUrl: "data:image/png;base64,AA==",
  });
  assert.match(expression, /const config = \{/);
  assert.match(expression, /"color":"#0b1020"/);
  assert.match(expression, /"image":"data:image\/png;base64,AA=="/);
  assert.equal(expression.includes('background-image: url("data:image'), false);
  assert.throws(() => buildApplyExpression({ color: "red; background: url(https://example.com)" }), SkinError);
  assert.throws(
    () => buildApplyExpression({ color: "#0b1020", imageDataUrl: "data:text/html;base64,PHNjcmlwdD4=" }),
    SkinError,
  );
});

test("validates command forms and local image files", async () => {
  assert.equal(validateHexColor("#AABBCC"), "#aabbcc");
  assert.throws(() => validateHexColor("rgb(1,2,3)"), SkinError);
  assert.deepEqual(parseCommandArgs(["apply", "--color", "#0b1020", "--port", "9222"]), {
    command: "apply",
    port: 9222,
    color: "#0b1020",
    imagePath: null,
  });
  assert.throws(
    () => parseCommandArgs(["apply", "--color", "#0b1020", "--image", "/tmp/a.png", "--port", "9222"]),
    SkinError,
  );

  const directory = await mkdtemp(path.join(os.tmpdir(), "codex-skin-test-"));
  const image = path.join(directory, "sample.png");
  await writeFile(image, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  try {
    assert.equal(await imageFileToDataUrl(image), "data:image/png;base64,iVBORw==");
    await assert.rejects(() => imageFileToDataUrl("relative.png"), SkinError);
    await assert.rejects(() => imageFileToDataUrl(path.join(directory, "sample.txt")), SkinError);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
