const DEFAULT_DISCOVERY_TIMEOUT_MS = 1_500;
const DEFAULT_CALL_TIMEOUT_MS = 5_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "::1"]);
const TARGET_ID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

export class CdpError extends Error {
  constructor(message) {
    super(message);
    this.name = "CdpError";
  }
}

export function assertCdpPort(value) {
  const port = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new CdpError("CDP port must be an integer from 1 through 65535.");
  }
  return port;
}

export function isCodexAppUrl(value) {
  if (typeof value !== "string") return false;

  try {
    const url = new URL(value);
    if (url.protocol !== "app:" || url.hostname !== "-" || url.pathname !== "/index.html") {
      return false;
    }

    // Codex utility windows (for example, dictation and avatar overlays) share
    // the app shell URL. Limit injection to the primary window, which has no
    // initialRoute query parameter.
    return !url.searchParams.has("initialRoute");
  } catch {
    return false;
  }
}

/**
 * Validate a target before any WebSocket connection is opened. This keeps CDP
 * discovery local and makes the page endpoint match the advertised target id.
 */
export function validateCodexTarget(target, requestedPort) {
  const port = assertCdpPort(requestedPort);
  if (!target || typeof target !== "object") {
    throw new CdpError("CDP target must be an object.");
  }
  if (target.type !== "page") {
    throw new CdpError("CDP target is not a page target.");
  }
  if (typeof target.id !== "string" || !TARGET_ID_PATTERN.test(target.id)) {
    throw new CdpError("CDP target has an invalid id.");
  }
  if (!isCodexAppUrl(target.url)) {
    throw new CdpError("CDP target is not a Codex renderer page.");
  }
  if (typeof target.webSocketDebuggerUrl !== "string") {
    throw new CdpError("CDP target has no debugger WebSocket URL.");
  }

  let debuggerUrl;
  try {
    debuggerUrl = new URL(target.webSocketDebuggerUrl);
  } catch {
    throw new CdpError("CDP target has an invalid debugger WebSocket URL.");
  }

  const expectedPath = `/devtools/page/${target.id}`;
  if (
    debuggerUrl.protocol !== "ws:" ||
    !LOOPBACK_HOSTS.has(debuggerUrl.hostname.toLowerCase()) ||
    Number(debuggerUrl.port) !== port ||
    debuggerUrl.pathname !== expectedPath ||
    debuggerUrl.search ||
    debuggerUrl.hash ||
    debuggerUrl.username ||
    debuggerUrl.password
  ) {
    throw new CdpError("CDP target debugger URL does not match the requested loopback endpoint.");
  }

  return {
    id: target.id,
    url: target.url,
    webSocketDebuggerUrl: debuggerUrl.href,
  };
}

export function eligibleCodexTargets(payload, requestedPort) {
  if (!Array.isArray(payload)) {
    throw new CdpError("CDP target discovery returned a non-array payload.");
  }

  return payload.flatMap((target) => {
    try {
      return [validateCodexTarget(target, requestedPort)];
    } catch {
      return [];
    }
  });
}

export async function discoverCodexTargets({
  port,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_DISCOVERY_TIMEOUT_MS,
} = {}) {
  const safePort = assertCdpPort(port);
  if (typeof fetchImpl !== "function") {
    throw new CdpError("This Node.js runtime does not provide fetch for CDP discovery.");
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) {
    throw new CdpError("CDP discovery timeout must be an integer from 100 through 30000 ms.");
  }

  let response;
  try {
    response = await fetchImpl(`http://127.0.0.1:${safePort}/json/list`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new CdpError(`Unable to reach the local CDP endpoint: ${reason}`);
  }

  if (!response?.ok) {
    throw new CdpError(`CDP target discovery failed with HTTP ${response?.status ?? "unknown"}.`);
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new CdpError("CDP target discovery returned invalid JSON.");
  }

  return eligibleCodexTargets(payload, safePort);
}

export function requireSingleCodexTarget(targets) {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new CdpError(
      "No eligible Codex renderer target was found. Launch Codex with a loopback remote-debugging port first.",
    );
  }
  if (targets.length > 1) {
    throw new CdpError(
      "Multiple eligible Codex renderer targets were found. Close the extra Codex window and retry.",
    );
  }
  return targets[0];
}

function socketState(socket, fallback) {
  return typeof socket?.constructor?.[fallback] === "number" ? socket.constructor[fallback] : undefined;
}

function waitForSocketOpen(socket, timeoutMs) {
  const openState = socketState(socket, "OPEN") ?? 1;
  if (socket.readyState === openState) return Promise.resolve();

  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => finish(reject, new CdpError("Timed out opening the CDP WebSocket.")), timeoutMs);
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
      callback(value);
    };
    const onOpen = () => finish(resolve);
    const onError = () => finish(reject, new CdpError("Unable to open the CDP WebSocket."));
    const onClose = () => finish(reject, new CdpError("CDP WebSocket closed before opening."));

    socket.addEventListener("open", onOpen, { once: true });
    socket.addEventListener("error", onError, { once: true });
    socket.addEventListener("close", onClose, { once: true });
  });
}

function waitForSocketClose(socket, timeoutMs) {
  const closedState = socketState(socket, "CLOSED") ?? 3;
  if (socket.readyState === closedState) return Promise.resolve();

  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeEventListener("close", finish);
      socket.removeEventListener("error", finish);
      resolve();
    };

    timer = setTimeout(finish, timeoutMs);
    socket.addEventListener("close", finish, { once: true });
    socket.addEventListener("error", finish, { once: true });
  });
}

export class CdpConnection {
  constructor(url, { WebSocketImpl = globalThis.WebSocket, timeoutMs = DEFAULT_CALL_TIMEOUT_MS } = {}) {
    if (typeof WebSocketImpl !== "function") {
      throw new CdpError("This Node.js runtime does not provide a native WebSocket implementation.");
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) {
      throw new CdpError("CDP call timeout must be an integer from 100 through 30000 ms.");
    }

    this.url = url;
    this.WebSocketImpl = WebSocketImpl;
    this.timeoutMs = timeoutMs;
    this.socket = null;
    this.nextId = 1;
    this.pending = new Map();
    this.messageListener = (event) => this.handleMessage(event);
    this.closeListener = () => this.rejectPending(new CdpError("CDP WebSocket closed."));
  }

  async connect() {
    if (this.socket) {
      throw new CdpError("CDP connection has already been opened.");
    }

    const socket = new this.WebSocketImpl(this.url);
    this.socket = socket;
    socket.addEventListener("message", this.messageListener);
    socket.addEventListener("close", this.closeListener);

    try {
      await waitForSocketOpen(socket, this.timeoutMs);
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async call(method, params = {}) {
    const socket = this.socket;
    const openState = socketState(socket, "OPEN") ?? 1;
    if (!socket || socket.readyState !== openState) {
      throw new CdpError("CDP WebSocket is not open.");
    }

    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CdpError(`CDP call timed out: ${method}`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });

      try {
        socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new CdpError(String(error)));
      }
    });
  }

  async evaluate(expression) {
    const response = await this.call("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: false,
      includeCommandLineAPI: false,
      silent: true,
    });

    if (response?.exceptionDetails) {
      const description = response.exceptionDetails.text || "Renderer evaluation failed.";
      throw new CdpError(description);
    }
    if (!response?.result || !("value" in response.result)) {
      throw new CdpError("Renderer evaluation did not return a serializable value.");
    }
    return response.result.value;
  }

  async close() {
    const socket = this.socket;
    if (!socket) return;

    this.socket = null;
    this.rejectPending(new CdpError("CDP connection closed."));
    const closed = waitForSocketClose(socket, Math.min(this.timeoutMs, 1_000));
    try {
      socket.close();
    } catch {
      // Treat a failed close call as closed locally; the bounded waiter still releases listeners.
    }
    await closed;
    socket.removeEventListener("message", this.messageListener);
    socket.removeEventListener("close", this.closeListener);
  }

  handleMessage(event) {
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (!Number.isInteger(message?.id)) return;

    const pending = this.pending.get(message.id);
    if (!pending) return;

    clearTimeout(pending.timer);
    this.pending.delete(message.id);
    if (message.error) {
      pending.reject(new CdpError(message.error.message || "CDP protocol error."));
    } else {
      pending.resolve(message.result);
    }
  }

  rejectPending(error) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.pending.clear();
  }
}

export async function evaluateOnTarget(target, expression, options = {}) {
  const connection = new CdpConnection(target.webSocketDebuggerUrl, options);
  try {
    await connection.connect();
    return await connection.evaluate(expression);
  } finally {
    await connection.close();
  }
}
