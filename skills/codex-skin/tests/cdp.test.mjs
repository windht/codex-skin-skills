import assert from "node:assert/strict";
import test from "node:test";

import {
  CdpConnection,
  CdpError,
  discoverCodexTargets,
  eligibleCodexTargets,
  isCodexAppUrl,
  requireSingleCodexTarget,
  validateCodexTarget,
} from "../scripts/cdp.mjs";

const PORT = 9222;
const TARGET_ID = "A1B2C3D4E5F60718293A4B5C6D7E8F90";

function codexTarget(overrides = {}) {
  return {
    id: TARGET_ID,
    type: "page",
    url: "app://-/index.html",
    webSocketDebuggerUrl: `ws://127.0.0.1:${PORT}/devtools/page/${TARGET_ID}`,
    ...overrides,
  };
}

class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;

  constructor() {
    this.readyState = 0;
    this.listeners = new Map();
    queueMicrotask(() => {
      this.readyState = FakeWebSocket.OPEN;
      this.emit("open");
    });
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener);
  }

  send(payload) {
    const { id } = JSON.parse(payload);
    queueMicrotask(() => {
      this.emit("message", {
        data: JSON.stringify({ id, result: { result: { type: "object", value: { ok: true } } } }),
      });
    });
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
    queueMicrotask(() => this.emit("close"));
  }

  emit(type, event = {}) {
    for (const listener of this.listeners.get(type) || []) listener(event);
  }
}

test("accepts a matching local Codex page target", () => {
  const target = validateCodexTarget(codexTarget(), PORT);
  assert.deepEqual(target, {
    id: TARGET_ID,
    url: "app://-/index.html",
    webSocketDebuggerUrl: `ws://127.0.0.1:${PORT}/devtools/page/${TARGET_ID}`,
  });
});

test("rejects non-Codex and unsafe debugger targets", () => {
  const cases = [
    codexTarget({ type: "browser" }),
    codexTarget({ id: "../not-a-target" }),
    codexTarget({ url: "https://example.com/" }),
    codexTarget({ url: "app://-/index.html?initialRoute=%2Favatar-overlay" }),
    codexTarget({ url: "app://-/index.html?initialRoute=%2Fglobal-dictation" }),
    codexTarget({ webSocketDebuggerUrl: `wss://127.0.0.1:${PORT}/devtools/page/${TARGET_ID}` }),
    codexTarget({ webSocketDebuggerUrl: `ws://192.0.2.1:${PORT}/devtools/page/${TARGET_ID}` }),
    codexTarget({ webSocketDebuggerUrl: `ws://127.0.0.1:9333/devtools/page/${TARGET_ID}` }),
    codexTarget({ webSocketDebuggerUrl: `ws://127.0.0.1:${PORT}/devtools/browser/${TARGET_ID}` }),
    codexTarget({ webSocketDebuggerUrl: `ws://127.0.0.1:${PORT}/devtools/page/${TARGET_ID}?token=x` }),
  ];

  for (const target of cases) {
    assert.throws(() => validateCodexTarget(target, PORT), CdpError);
  }
});

test("recognizes only the Codex renderer app URL", () => {
  assert.equal(isCodexAppUrl("app://-/index.html"), true);
  assert.equal(isCodexAppUrl("app://-/index.html?initialRoute=%2Favatar-overlay"), false);
  assert.equal(isCodexAppUrl("app://-/index.html?initialRoute=%2Fglobal-dictation"), false);
  assert.equal(isCodexAppUrl("app://-/other.html"), false);
  assert.equal(isCodexAppUrl("file:///Applications/ChatGPT.app/index.html"), false);
});

test("filters mixed discovery payloads and rejects ambiguity", async () => {
  const valid = codexTarget();
  const filtered = eligibleCodexTargets([valid, codexTarget({ type: "browser" })], PORT);
  assert.deepEqual(filtered, [validateCodexTarget(valid, PORT)]);
  assert.deepEqual(requireSingleCodexTarget(filtered), validateCodexTarget(valid, PORT));
  assert.throws(() => requireSingleCodexTarget([]), CdpError);
  assert.throws(() => requireSingleCodexTarget([valid, valid]), CdpError);

  let requestedUrl;
  const discovered = await discoverCodexTargets({
    port: PORT,
    fetchImpl: async (url, options) => {
      requestedUrl = url;
      assert.ok(options.signal instanceof AbortSignal);
      return {
        ok: true,
        json: async () => [valid, codexTarget({ webSocketDebuggerUrl: "ws://example.com:9222/nope" })],
      };
    },
  });
  assert.equal(requestedUrl, `http://127.0.0.1:${PORT}/json/list`);
  assert.deepEqual(discovered, [validateCodexTarget(valid, PORT)]);
});

test("closes every WebSocket after a renderer evaluation", async () => {
  const connection = new CdpConnection("ws://127.0.0.1:9222/devtools/page/test", {
    WebSocketImpl: FakeWebSocket,
    timeoutMs: 500,
  });
  await connection.connect();
  assert.deepEqual(await connection.evaluate("({ ok: true })"), { ok: true });
  const socket = connection.socket;
  await connection.close();
  assert.equal(socket.readyState, FakeWebSocket.CLOSED);
  assert.equal(connection.socket, null);
});
