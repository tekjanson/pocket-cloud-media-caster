"use strict";

const http = require("http");

const KEY_DEFS = {
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  f: { key: "f", code: "KeyF", keyCode: 70, text: "f" },
  m: { key: "m", code: "KeyM", keyCode: 77, text: "m" },
};

function fetchHttpJson(urlStr, { method = "GET", timeoutMs = 2500 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(urlStr, { method, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        try {
          resolve(JSON.parse(raw));
        } catch (err) {
          reject(new Error(`Invalid JSON from CDP endpoint ${urlStr}: ${err.message}`));
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error(`CDP HTTP timeout (${urlStr})`)));
    req.on("error", reject);
    req.end();
  });
}

/**
 * Zero-dependency Chrome DevTools Protocol client built on Node http + WebSocket.
 */
function createCdpClient(opts = {}) {
  const host = opts.host || process.env.CDP_HOST || "127.0.0.1";
  const port = parseInt(opts.port || process.env.CDP_PORT || "9222", 10) || 9222;
  const httpGetJson = opts.fetchJson || fetchHttpJson;
  const WebSocketImpl = opts.WebSocket || globalThis.WebSocket;

  let ws = null;
  let wsTargetId = null;
  let nextId = 1;
  const pending = new Map();
  const eventListeners = new Map();
  const screencastListeners = new Set();
  let screencastActive = false;

  function on(method, handler) {
    if (!method || typeof handler !== "function") return () => {};
    let set = eventListeners.get(method);
    if (!set) {
      set = new Set();
      eventListeners.set(method, set);
    }
    set.add(handler);
    return () => off(method, handler);
  }

  function off(method, handler) {
    const set = eventListeners.get(method);
    if (!set) return;
    set.delete(handler);
    if (set.size === 0) eventListeners.delete(method);
  }

  function emitEvent(method, params) {
    const set = eventListeners.get(method);
    if (!set || set.size === 0) return;
    for (const fn of Array.from(set)) {
      try {
        fn(params || {});
      } catch {}
    }
  }

  function baseUrl() {
    return `http://${host}:${port}`;
  }

  function closeSocket() {
    if (ws) {
      try { ws.close(); } catch {}
    }
    ws = null;
    wsTargetId = null;
    screencastActive = false;
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("CDP connection closed"));
      pending.delete(id);
    }
  }

  async function listTargets() {
    const targets = await httpGetJson(`${baseUrl()}/json/list`, { timeoutMs: 2500 });
    return Array.isArray(targets) ? targets : [];
  }

  async function isReachable() {
    try {
      const ver = await httpGetJson(`${baseUrl()}/json/version`, { timeoutMs: 1200 });
      return Boolean(ver && ver.Browser);
    } catch {
      return false;
    }
  }

  async function getActivePageTarget() {
    const targets = await listTargets();
    const pages = targets.filter(
      (t) =>
        t &&
        t.type === "page" &&
        t.webSocketDebuggerUrl &&
        !String(t.url || "").startsWith("devtools://") &&
        !String(t.url || "").startsWith("chrome-extension://")
    );
    if (pages.length > 0) return pages[0];
    const created = await httpGetJson(`${baseUrl()}/json/new?about:blank`, { method: "PUT", timeoutMs: 3000 });
    if (!created || !created.webSocketDebuggerUrl) {
      throw new Error("Chrome DevTools did not return a page WebSocket debugger URL");
    }
    return created;
  }

  async function ensureConnected() {
    if (ws && ws.readyState === 1 && wsTargetId) {
      return ws;
    }
    closeSocket();
    if (typeof WebSocketImpl !== "function") {
      throw new Error("Node WebSocket global is unavailable (requires Node 22+)");
    }
    const target = await getActivePageTarget();
    await new Promise((resolve, reject) => {
      const sock = new WebSocketImpl(target.webSocketDebuggerUrl);
      const connTimer = setTimeout(() => {
        try { sock.close(); } catch {}
        reject(new Error("Timed out connecting to Chrome DevTools WebSocket"));
      }, 4000);

      sock.addEventListener("open", () => {
        clearTimeout(connTimer);
        ws = sock;
        wsTargetId = target.id;
        resolve();
      });
      sock.addEventListener("error", (ev) => {
        clearTimeout(connTimer);
        reject(new Error((ev && ev.message) || "CDP WebSocket connection error"));
      });
      sock.addEventListener("close", () => {
        if (ws === sock) closeSocket();
      });
      sock.addEventListener("message", (ev) => {
        let msg;
        try {
          msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data || ""));
        } catch {
          return;
        }
        if (msg && msg.id && pending.has(msg.id)) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          } else {
            entry.resolve(msg.result || {});
          }
        } else if (msg && msg.method) {
          emitEvent(msg.method, msg.params || {});
        }
      });
    });
    return ws;
  }

  async function send(method, params = {}, timeoutMs = 6000) {
    const sock = await ensureConnected();
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP command '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        sock.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  async function evaluate(expression, { awaitPromise = false, userGesture = false, timeoutMs = 5000 } = {}) {
    const res = await send(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise,
        ...(userGesture ? { userGesture: true } : {}),
      },
      timeoutMs
    );
    if (res && res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || "CDP Runtime.evaluate exception");
    }
    return res && res.result ? res.result.value : undefined;
  }

  async function navigate(url) {
    await send("Page.bringToFront", {}, 3000).catch(() => {});
    return send("Page.navigate", { url }, 10000);
  }

  async function captureScreenshot({ quality = 70, format = "jpeg" } = {}) {
    const res = await send("Page.captureScreenshot", { format, quality }, 8000);
    if (!res || !res.data) {
      throw new Error("Empty screenshot from CDP");
    }
    return Buffer.from(res.data, "base64");
  }

  async function dispatchClick(x, y) {
    const px = Math.max(0, Math.round(Number(x) || 0));
    const py = Math.max(0, Math.round(Number(y) || 0));
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: px, y: py, button: "none" });
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: px, y: py, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: px, y: py, button: "left", clickCount: 1 });
    return { x: px, y: py };
  }

  async function dispatchScroll(x, y, deltaY = 360) {
    const px = Math.max(0, Math.round(Number(x) || 640));
    const py = Math.max(0, Math.round(Number(y) || 360));
    await send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: px,
      y: py,
      deltaX: 0,
      deltaY: Number(deltaY) || 0,
    });
    return { x: px, y: py, deltaY: Number(deltaY) || 0 };
  }

  async function dispatchKey(keyName) {
    const def = KEY_DEFS[keyName] || {
      key: String(keyName || ""),
      code: String(keyName || ""),
      keyCode: 0,
      text: String(keyName || "").length === 1 ? String(keyName) : undefined,
    };
    await send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
      ...(def.text ? { text: def.text, unmodifiedText: def.text } : {}),
    });
    await send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
    });
    return { key: def.key };
  }

  async function insertText(text, { submit = false } = {}) {
    const str = String(text == null ? "" : text);
    if (str) {
      await send("Input.insertText", { text: str });
    }
    if (submit) {
      await dispatchKey("Enter");
    }
    return { length: str.length, submitted: Boolean(submit) };
  }

  let screencastBound = false;

  function ensureScreencastHandler() {
    if (screencastBound) return;
    screencastBound = true;
    on("Page.screencastFrame", (params) => {
      if (params && params.sessionId !== undefined) {
        send("Page.screencastFrameAck", { sessionId: params.sessionId }, 3000).catch(() => {});
      }
      if (!params || !params.data || screencastListeners.size === 0) return;
      const buffer = Buffer.from(params.data, "base64");
      const metadata = params.metadata || {};
      for (const listener of Array.from(screencastListeners)) {
        try {
          listener({ buffer, metadata });
        } catch {}
      }
    });
  }

  async function startScreencast(optsArg = {}, onFrame = null) {
    const fn = typeof optsArg === "function" ? optsArg : onFrame;
    const cfg = typeof optsArg === "function" ? {} : optsArg || {};
    if (typeof fn !== "function") {
      throw new Error("startScreencast requires an onFrame callback");
    }
    ensureScreencastHandler();
    screencastListeners.add(fn);

    if (!screencastActive) {
      await send("Page.enable", {}, 4000).catch(() => {});
      await send(
        "Page.startScreencast",
        {
          format: cfg.format || "jpeg",
          quality: cfg.quality || 65,
          maxWidth: cfg.maxWidth || 1280,
          maxHeight: cfg.maxHeight || 720,
          everyNthFrame: cfg.everyNthFrame || 1,
        },
        5000
      );
      screencastActive = true;
    }

    let stopped = false;
    return async function stopListener() {
      if (stopped) return;
      stopped = true;
      screencastListeners.delete(fn);
      if (screencastListeners.size === 0 && screencastActive) {
        screencastActive = false;
        await send("Page.stopScreencast", {}, 3000).catch(() => {});
      }
    };
  }

  async function setUserAgent(userAgent = "") {
    return send("Emulation.setUserAgentOverride", { userAgent: String(userAgent || "") }, 4000);
  }

  return {
    isReachable,
    listTargets,
    getActivePageTarget,
    on,
    off,
    send,
    evaluate,
    navigate,
    captureScreenshot,
    dispatchClick,
    dispatchScroll,
    dispatchKey,
    insertText,
    startScreencast,
    setUserAgent,
    close: closeSocket,
  };
}

module.exports = {
  KEY_DEFS,
  createCdpClient,
};
