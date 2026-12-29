import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SCHEMA_VALIDATOR_PATH = path.resolve(
  __dirname,
  "..",
  "..",
  "scripts",
  "validate-protocol.mjs",
);
export const DEFAULT_JS_PROTOCOL_PATH = path.resolve(
  __dirname,
  "..",
  "schema",
  "upstream",
  "js_protocol.json",
);

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/**
 * Normalizes a `--url` or `--port` specification into an HTTP origin URL without trailing slash.
 */
export function normalizeBaseUrl({ port, url } = {}) {
  if (url) {
    const trimmed = String(url).trim().replace(/\/+$/, "");
    if (!/^https?:\/\//.test(trimmed)) {
      throw new Error(`--url must start with http:// or https://, got: ${url}`);
    }
    return trimmed;
  }
  const p = Number(port ?? 9229);
  if (!Number.isInteger(p) || p <= 0 || p > 65535) {
    throw new Error(`--port must be an integer in 1..65535, got: ${port}`);
  }
  return `http://127.0.0.1:${p}`;
}

/**
 * Performs an HTTP GET returning `{ status, headers, body }`.
 */
export async function httpGet(url, timeoutMs = 5000) {
  if (typeof globalThis.fetch === "function") {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await globalThis.fetch(url, { signal: controller.signal });
      const body = await res.text();
      return {
        status: res.status,
        headers: Object.fromEntries(res.headers.entries()),
        body,
      };
    } finally {
      clearTimeout(timer);
    }
  }
  return new Promise((resolve, reject) => {
    const mod = url.startsWith("https:") ? https : http;
    const req = mod.get(url, { timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("timeout", () => req.destroy(new Error(`HTTP GET timeout after ${timeoutMs}ms: ${url}`)));
    req.on("error", reject);
  });
}

export async function fetchDiscoveryJson(baseUrl, endpoint = "/json/list", timeoutMs = 5000) {
  const res = await httpGet(`${baseUrl}${endpoint}`, timeoutMs);
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`GET ${endpoint} returned HTTP ${res.status}: ${res.body.slice(0, 200)}`);
  }
  return { status: res.status, headers: res.headers, data: JSON.parse(res.body) };
}

export async function getWebSocketDebuggerUrl(baseUrl, timeoutMs = 5000) {
  const { data } = await fetchDiscoveryJson(baseUrl, "/json/list", timeoutMs);
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error(`GET ${baseUrl}/json/list returned no debuggable targets`);
  }
  const target = data[0];
  if (!target || typeof target.webSocketDebuggerUrl !== "string" || !target.webSocketDebuggerUrl) {
    throw new Error(`Target entry missing webSocketDebuggerUrl: ${JSON.stringify(target)}`);
  }
  return target.webSocketDebuggerUrl;
}

/**
 * Loads the optional protocol schema validator from `scripts/validate-protocol.mjs`.
 * Never hard-fails when the file is absent.
 */
export async function loadSchemaValidator(validatorPath = DEFAULT_SCHEMA_VALIDATOR_PATH) {
  if (!fs.existsSync(validatorPath)) {
    return {
      available: false,
      path: validatorPath,
      reason: "validator script not present",
      validate: () => ({ ok: true, errors: [] }),
    };
  }
  try {
    const mod = await import(pathToFileURL(validatorPath).href);
    // Support Track A's `createValidator(jsProtocol)` + `validateMessage(validator, "c2s"|"s2c", msg, options)`.
    if (typeof mod.createValidator === "function" && typeof mod.validateMessage === "function") {
      const protoPath = DEFAULT_JS_PROTOCOL_PATH;
      if (!fs.existsSync(protoPath)) {
        return {
          available: false,
          path: validatorPath,
          reason: `protocol schema not found at ${protoPath}`,
          validate: () => ({ ok: true, errors: [] }),
        };
      }
      const jsProtocol = JSON.parse(fs.readFileSync(protoPath, "utf8"));
      const state = mod.createValidator(jsProtocol);
      return {
        available: true,
        path: validatorPath,
        validate: (message, direction, methodHint) => {
          try {
            const dir = direction === "sent" ? "c2s" : direction === "received" ? "s2c" : direction;
            const opts = methodHint ? { method: methodHint } : undefined;
            const res = mod.validateMessage(state, dir, message, opts);
            const errs = Array.isArray(res?.errors) ? res.errors.map(String) : [];
            return { ok: Boolean(res?.valid ?? errs.length === 0), errors: errs };
          } catch (err) {
            return { ok: false, errors: [err instanceof Error ? err.message : String(err)] };
          }
        },
      };
    }
    const fn =
      typeof mod.validateMessage === "function"
        ? mod.validateMessage
        : typeof mod.validateFrame === "function"
          ? mod.validateFrame
          : typeof mod.validate === "function"
            ? mod.validate
            : typeof mod.default === "function"
              ? mod.default
              : null;
    if (!fn) {
      return {
        available: false,
        path: validatorPath,
        reason: "validator module exports no recognized function (validateMessage/validateFrame/validate/default)",
        validate: () => ({ ok: true, errors: [] }),
      };
    }
    return {
      available: true,
      path: validatorPath,
      validate: (message, direction) => {
        try {
          const res = fn(message, direction);
          if (res === true || res === undefined || res === null) {
            return { ok: true, errors: [] };
          }
          if (res === false) {
            return { ok: false, errors: [`schema validation rejected ${direction} frame`] };
          }
          if (Array.isArray(res)) {
            return { ok: res.length === 0, errors: res.map(String) };
          }
          if (typeof res === "object") {
            if ("valid" in res) {
              const errs = Array.isArray(res.errors) ? res.errors.map(String) : res.error ? [String(res.error)] : [];
              return { ok: Boolean(res.valid), errors: errs };
            }
            if ("ok" in res) {
              const errs = Array.isArray(res.errors) ? res.errors.map(String) : res.error ? [String(res.error)] : [];
              return { ok: Boolean(res.ok), errors: errs };
            }
            if (Array.isArray(res.errors)) {
              return { ok: res.errors.length === 0, errors: res.errors.map(String) };
            }
          }
          return { ok: true, errors: [] };
        } catch (err) {
          return { ok: false, errors: [err instanceof Error ? err.message : String(err)] };
        }
      },
    };
  } catch (err) {
    return {
      available: false,
      path: validatorPath,
      reason: `failed to load validator: ${err instanceof Error ? err.message : String(err)}`,
      validate: () => ({ ok: true, errors: [] }),
    };
  }
}

/**
 * Minimal RFC 6455 text-only WebSocket client for Node >= 18 without built-in WebSocket.
 */
export function openRawWebSocket(wsUrl, { timeoutMs = 5000 } = {}) {
  const parsed = new URL(wsUrl);
  const isTls = parsed.protocol === "wss:";
  const mod = isTls ? https : http;
  const key = crypto.randomBytes(16).toString("base64");
  const expectedAccept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");

  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        req.destroy();
        reject(new Error(`WebSocket connect timeout after ${timeoutMs}ms: ${wsUrl}`));
      }
    }, timeoutMs);

    const req = mod.request({
      hostname: parsed.hostname,
      port: parsed.port || (isTls ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
      },
    });

    req.on("error", (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    req.on("response", (res) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const err = new Error(
            `WebSocket upgrade rejected with HTTP ${res.statusCode}: ${Buffer.concat(chunks).toString("utf8").slice(0, 200)}`,
          );
          err.statusCode = res.statusCode;
          reject(err);
        });
      }
    });

    req.on("upgrade", (res, socket, head) => {
      clearTimeout(timer);
      const accept = res.headers["sec-websocket-accept"];
      if (accept !== expectedAccept) {
        socket.destroy();
        if (!settled) {
          settled = true;
          reject(new Error(`Invalid Sec-WebSocket-Accept header: ${accept}`));
        }
        return;
      }

      const listeners = { message: [], close: [], error: [] };
      let buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
      let closed = false;
      let fragmentedChunks = null;

      function emit(name, value) {
        for (const fn of [...listeners[name]]) fn(value);
      }

      function encodeClientFrame(opcode, payloadBuf) {
        const mask = crypto.randomBytes(4);
        const len = payloadBuf.length;
        let header;
        if (len < 126) {
          header = Buffer.alloc(2);
          header[0] = 0x80 | opcode;
          header[1] = 0x80 | len;
        } else if (len < 65536) {
          header = Buffer.alloc(4);
          header[0] = 0x80 | opcode;
          header[1] = 0x80 | 126;
          header.writeUInt16BE(len, 2);
        } else {
          header = Buffer.alloc(10);
          header[0] = 0x80 | opcode;
          header[1] = 0x80 | 127;
          header.writeBigUInt64BE(BigInt(len), 2);
        }
        const masked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i += 1) {
          masked[i] = payloadBuf[i] ^ mask[i & 3];
        }
        return Buffer.concat([header, mask, masked]);
      }

      function finalizeClose(code = 1006, reason = "") {
        if (closed) return;
        closed = true;
        emit("close", { code, reason });
      }

      function drainFrames() {
        while (buffer.length >= 2) {
          const b0 = buffer[0];
          const b1 = buffer[1];
          const fin = (b0 & 0x80) !== 0;
          const opcode = b0 & 0x0f;
          const isMasked = (b1 & 0x80) !== 0;
          let len = b1 & 0x7f;
          let offset = 2;
          if (len === 126) {
            if (buffer.length < 4) return;
            len = buffer.readUInt16BE(2);
            offset = 4;
          } else if (len === 127) {
            if (buffer.length < 10) return;
            const bigLen = buffer.readBigUInt64BE(2);
            if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
              socket.destroy();
              emit("error", new Error("WebSocket frame too large"));
              return;
            }
            len = Number(bigLen);
            offset = 10;
          }
          const maskLen = isMasked ? 4 : 0;
          if (buffer.length < offset + maskLen + len) return;
          let payload = buffer.subarray(offset + maskLen, offset + maskLen + len);
          if (isMasked) {
            const mask = buffer.subarray(offset, offset + 4);
            const unmasked = Buffer.allocUnsafe(len);
            for (let i = 0; i < len; i += 1) unmasked[i] = payload[i] ^ mask[i & 3];
            payload = unmasked;
          } else {
            payload = Buffer.from(payload);
          }
          buffer = buffer.subarray(offset + maskLen + len);

          if (opcode === 0x8) {
            let code = 1005;
            let reason = "";
            if (payload.length >= 2) {
              code = payload.readUInt16BE(0);
              reason = payload.subarray(2).toString("utf8");
            }
            if (!socket.destroyed) {
              try {
                socket.write(encodeClientFrame(0x8, payload.subarray(0, 2)));
              } catch {}
              socket.end();
            }
            finalizeClose(code, reason);
            return;
          }
          if (opcode === 0x9) {
            if (!socket.destroyed) {
              try {
                socket.write(encodeClientFrame(0xa, payload));
              } catch {}
            }
            continue;
          }
          if (opcode === 0xa) continue;

          if (opcode === 0x1 || opcode === 0x2) {
            if (fin) {
              emit("message", payload.toString("utf8"));
            } else {
              fragmentedChunks = [payload];
            }
          } else if (opcode === 0x0 && fragmentedChunks) {
            fragmentedChunks.push(payload);
            if (fin) {
              const joined = Buffer.concat(fragmentedChunks);
              fragmentedChunks = null;
              emit("message", joined.toString("utf8"));
            }
          }
        }
      }

      socket.on("data", (chunk) => {
        buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
        drainFrames();
      });
      socket.on("error", (err) => emit("error", err));
      socket.on("close", () => finalizeClose(1006, ""));

      const transport = {
        send(text) {
          if (closed || socket.destroyed) {
            throw new Error("WebSocket is closed");
          }
          socket.write(encodeClientFrame(0x1, Buffer.from(String(text), "utf8")));
        },
        close(code = 1000, reason = "") {
          if (closed) return;
          const reasonBuf = Buffer.from(String(reason), "utf8");
          const payload = Buffer.alloc(2 + reasonBuf.length);
          payload.writeUInt16BE(code, 0);
          reasonBuf.copy(payload, 2);
          try {
            if (!socket.destroyed) {
              socket.write(encodeClientFrame(0x8, payload));
              socket.end();
            }
          } catch {}
          setTimeout(() => {
            if (!socket.destroyed) socket.destroy();
            finalizeClose(code, reason);
          }, 250).unref?.();
        },
        on(event, fn) {
          listeners[event]?.push(fn);
        },
        get isClosed() {
          return closed;
        },
      };

      if (buffer.length > 0) drainFrames();
      if (!settled) {
        settled = true;
        resolve(transport);
      }
    });

    req.end();
  });
}

function openNativeWebSocket(wsUrl, { timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new globalThis.WebSocket(wsUrl);
    let settled = false;
    let closed = false;
    const listeners = { message: [], close: [], error: [] };

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          ws.close();
        } catch {}
        reject(new Error(`WebSocket connect timeout after ${timeoutMs}ms: ${wsUrl}`));
      }
    }, timeoutMs);

    ws.addEventListener("open", () => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve({
        send(text) {
          if (closed) throw new Error("WebSocket is closed");
          ws.send(String(text));
        },
        close(code = 1000, reason = "") {
          if (closed) return;
          try {
            ws.close(code, reason);
          } catch {}
        },
        on(event, fn) {
          listeners[event]?.push(fn);
        },
        get isClosed() {
          return closed;
        },
      });
    });

    ws.addEventListener("message", (event) => {
      const text = typeof event.data === "string" ? event.data : String(event.data);
      for (const fn of [...listeners.message]) fn(text);
    });

    ws.addEventListener("error", (event) => {
      clearTimeout(timer);
      const rawErr = event?.error;
      const err =
        rawErr instanceof Error && rawErr.message
          ? rawErr
          : new Error(`WebSocket error connecting to ${wsUrl}`);
      if (!settled) {
        settled = true;
        reject(err);
      } else {
        for (const fn of [...listeners.error]) fn(err);
      }
    });

    ws.addEventListener("close", (event) => {
      clearTimeout(timer);
      closed = true;
      if (!settled) {
        settled = true;
        reject(new Error(`WebSocket closed before opening (code=${event.code})`));
      }
      for (const fn of [...listeners.close]) fn({ code: event.code, reason: event.reason || "" });
    });
  });
}

export async function openWebSocket(wsUrl, { timeoutMs = 5000, forceRaw = false } = {}) {
  if (!forceRaw && typeof globalThis.WebSocket === "function") {
    return openNativeWebSocket(wsUrl, { timeoutMs });
  }
  return openRawWebSocket(wsUrl, { timeoutMs });
}

/**
 * Lightweight CDP session client with optional schema validation hook.
 */
export class CdpClient {
  constructor(transport, { validator = null, defaultTimeoutMs = 5000 } = {}) {
    this.transport = transport;
    this.validator = validator;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.nextId = 1;
    this.pending = new Map();
    this.eventHandlers = new Map();
    this.anyEventHandlers = new Set();
    this.schemaErrors = [];
    this.closed = false;
    this.closeWaiters = [];

    this.transport.on("message", (raw) => this._handleMessage(raw));
    this.transport.on("close", (info) => this._handleClose(info));
    this.transport.on("error", (err) => this._handleError(err));
  }

  static async connect(wsUrl, options = {}) {
    const transport = await openWebSocket(wsUrl, {
      timeoutMs: options.connectTimeoutMs ?? options.defaultTimeoutMs ?? 5000,
      forceRaw: options.forceRaw ?? false,
    });
    return new CdpClient(transport, options);
  }

  _recordSchemaCheck(message, direction, methodHint) {
    if (!this.validator || !this.validator.available) return;
    const res = this.validator.validate(message, direction, methodHint);
    if (!res.ok) {
      this.schemaErrors.push({
        direction,
        method: methodHint ?? message?.method ?? null,
        id: message?.id ?? null,
        errors: res.errors,
      });
    }
  }

  _handleMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      this.schemaErrors.push({
        direction: "received",
        method: null,
        id: null,
        errors: [`invalid JSON frame: ${raw.slice(0, 120)}`],
      });
      return;
    }

    if (typeof msg.id === "number" && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this._recordSchemaCheck(msg, "received", entry.method);
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      // V8 Protocol shim resolves with the raw CDP message `{ id, result }` or `{ id, error }`.
      entry.resolve(msg);
      return;
    }

    this._recordSchemaCheck(msg, "received", msg?.method);

    if (typeof msg.method === "string") {
      const handlers = this.eventHandlers.get(msg.method);
      if (handlers) {
        for (const fn of [...handlers]) fn(msg);
      }
      for (const fn of [...this.anyEventHandlers]) fn(msg);
    }
  }

  _handleClose(info) {
    this.closed = true;
    if (this._suppressPendingRejectOnClose) {
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
      }
      this.pending.clear();
    } else {
      const err = new Error(`CDP WebSocket closed (code=${info?.code ?? 1006})`);
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      this.pending.clear();
    }
    for (const waiter of this.closeWaiters.splice(0)) waiter(info);
  }

  _handleError(err) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  sendRaw(method, params, { timeoutMs = this.defaultTimeoutMs, skipRequestSchema = false } = {}) {
    if (this.closed) {
      return Promise.reject(new Error(`Cannot send ${method}: CDP WebSocket is closed`));
    }
    const id = this.nextId++;
    const payload = params === undefined ? { id, method } : { id, method, params };
    if (!skipRequestSchema) this._recordSchemaCheck(payload, "sent", method);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout after ${timeoutMs}ms waiting for ${method} (id=${id})`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.transport.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async send(method, params, options) {
    const reply = await this.sendRaw(method, params, options);
    if (reply.error) {
      const err = new Error(`CDP error ${reply.error.code} in ${method}: ${reply.error.message}`);
      err.cdpError = reply.error;
      err.response = reply;
      throw err;
    }
    return reply.result ?? {};
  }

  on(method, handler) {
    let set = this.eventHandlers.get(method);
    if (!set) {
      set = new Set();
      this.eventHandlers.set(method, set);
    }
    set.add(handler);
    return () => set.delete(handler);
  }

  once(method, { timeoutMs = this.defaultTimeoutMs, predicate = null } = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for event ${method}`));
      }, timeoutMs);
      const off = this.on(method, (msg) => {
        if (predicate && !predicate(msg)) return;
        clearTimeout(timer);
        off();
        resolve(msg);
      });
    });
  }

  waitForClose(timeoutMs = 2000) {
    if (this.closed) return Promise.resolve({ code: 1006, reason: "" });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.closeWaiters.indexOf(onClose);
        if (idx >= 0) this.closeWaiters.splice(idx, 1);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for WebSocket close`));
      }, timeoutMs);
      const onClose = (info) => {
        clearTimeout(timer);
        resolve(info);
      };
      this.closeWaiters.push(onClose);
    });
  }

  close({ quiet = false } = {}) {
    if (quiet) this._suppressPendingRejectOnClose = true;
    if (!this.closed) {
      this.transport.close(1000, "done");
    }
  }

  takeSchemaErrors() {
    const copy = this.schemaErrors.slice();
    this.schemaErrors.length = 0;
    return copy;
  }
}

/**
 * Formats a V8 `InspectorTest.logMessage`-compatible representation with stable key ordering.
 */
function formatLogValue(value, indent = "") {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const items = value.map((item) => `${indent}    ${formatLogValue(item, `${indent}    `)}`);
    return `[\n${items.join("\n")}\n${indent}]`;
  }
  const keys = Object.keys(value);
  if (keys.length === 0) return "{}";
  const lines = keys.map((k) => `${indent}    ${k} : ${formatLogValue(value[k], `${indent}    `)}`);
  return `{\n${lines.join("\n")}\n${indent}}`;
}

/**
 * Creates a V8-style `{ Protocol, InspectorTest }` shim bound to a `CdpClient`.
 */
export function createV8Shim(client, { timeoutMs = 5000, onComplete } = {}) {
  const logs = [];
  let completed = false;
  let scriptCounter = 0;
  const parsedScripts = [];
  const offScriptParsed = client.on("Debugger.scriptParsed", (msg) => {
    parsedScripts.push(msg);
  });

  let completeResolve;
  const completionPromise = new Promise((resolve) => {
    completeResolve = resolve;
  });

  function makeDomainProxy(domain) {
    return new Proxy(
      {},
      {
        get(_target, prop) {
          if (typeof prop !== "string") return undefined;
          if (prop.startsWith("once") && prop.length > 4) {
            const eventName = prop[4].toLowerCase() + prop.slice(5);
            const fullEvent = `${domain}.${eventName}`;
            return (filterOrOpts) => {
              if (typeof filterOrOpts === "function") {
                return client.once(fullEvent, { timeoutMs, predicate: filterOrOpts });
              }
              return client.once(fullEvent, { timeoutMs, ...(filterOrOpts ?? {}) });
            };
          }
          if (prop.startsWith("on") && prop.length > 2) {
            const eventName = prop[2].toLowerCase() + prop.slice(3);
            const fullEvent = `${domain}.${eventName}`;
            return (handler) => client.on(fullEvent, handler);
          }
          if (prop === "waitForScriptParsed" && domain === "Debugger") {
            return (predicateOrUrl, opts = {}) => {
              const predicate =
                typeof predicateOrUrl === "function"
                  ? predicateOrUrl
                  : typeof predicateOrUrl === "string"
                    ? (msg) => msg?.params?.url === predicateOrUrl
                    : () => true;
              const existing = parsedScripts.find(predicate);
              if (existing) return Promise.resolve(existing);
              return client.once("Debugger.scriptParsed", {
                timeoutMs: opts.timeoutMs ?? timeoutMs,
                predicate,
              });
            };
          }
          return (params) => client.sendRaw(`${domain}.${prop}`, params, { timeoutMs });
        },
      },
    );
  }

  const Protocol = new Proxy(
    {},
    {
      get(_target, domain) {
        if (typeof domain !== "string") return undefined;
        return makeDomainProxy(domain);
      },
    },
  );

  const scriptMap = new Map();
  const offScriptMap = client.on("Debugger.scriptParsed", (msg) => {
    const params = msg?.params;
    if (params && typeof params.scriptId === "string") {
      scriptMap.set(params.scriptId, params);
    }
  });

  const InspectorTest = {
    logs,
    log(message) {
      logs.push(typeof message === "string" ? message : String(message));
    },
    logMessage(message) {
      logs.push(formatLogValue(message));
      return message;
    },
    logObject(object) {
      logs.push(formatLogValue(object));
      return object;
    },
    trimErrorMessage(message) {
      if (message && typeof message === "object" && message.error && typeof message.error.message === "string") {
        return {
          ...message,
          error: {
            ...message.error,
            message: message.error.message.trim(),
          },
        };
      }
      return message;
    },
    async addScript(source, lineOffset = 0, columnOffset = 0, url = "") {
      scriptCounter += 1;
      const effectiveUrl = url || `conformance-script-${scriptCounter}.js`;
      const prefix = lineOffset > 0 ? "\n".repeat(lineOffset) : "";
      const colPrefix = columnOffset > 0 ? " ".repeat(columnOffset) : "";
      const wrapped = `${prefix}${colPrefix}${source}\n//# sourceURL=${effectiveUrl}`;
      const reply = await client.sendRaw(
        "Runtime.evaluate",
        { expression: wrapped, returnByValue: false },
        { timeoutMs },
      );
      if (reply.error) {
        throw new Error(`InspectorTest.addScript failed: ${reply.error.message}`);
      }
      if (reply.result?.exceptionDetails) {
        throw new Error(
          `InspectorTest.addScript threw: ${JSON.stringify(reply.result.exceptionDetails)}`,
        );
      }
      return { url: effectiveUrl, result: reply.result };
    },
    addScriptWithUrl(source, url) {
      return InspectorTest.addScript(source, 0, 0, url);
    },
    start(description) {
      if (description) InspectorTest.log(description);
      const contextGroup = {
        addScript(source, lineOffset = 0, columnOffset = 0, url = "") {
          return InspectorTest.addScript(source, lineOffset, columnOffset, url);
        },
        addInlineScript(source, url = "") {
          return InspectorTest.addScript(source, 0, 0, url);
        },
      };
      const session = {
        Protocol,
        setupScriptMap() {
          // scriptParsed events are already tracked continuously for this session.
        },
        async logSourceLocation(location) {
          const meta = location?.scriptId ? scriptMap.get(location.scriptId) : undefined;
          const label = meta?.url || location?.scriptId || "<unknown>";
          const line = typeof location?.lineNumber === "number" ? location.lineNumber : "?";
          const col = typeof location?.columnNumber === "number" ? location.columnNumber : "?";
          InspectorTest.log(`Source location: ${label}:${line}:${col}`);
        },
        reconnect() {
          InspectorTest.log("[shim] session.reconnect() requested");
        },
      };
      return { session, contextGroup, Protocol };
    },
    completeTest() {
      if (!completed) {
        completed = true;
        offScriptParsed();
        offScriptMap();
        if (typeof onComplete === "function") onComplete(logs);
        completeResolve(logs);
      }
    },
    waitForComplete() {
      return completionPromise;
    },
    isCompleted() {
      return completed;
    },
    async runAsyncTestSuite(tests) {
      for (const testFn of tests) {
        InspectorTest.log(`\nRunning test: ${testFn.name || "<anonymous>"}`);
        await testFn();
      }
      InspectorTest.completeTest();
    },
    dispose() {
      offScriptParsed();
      offScriptMap();
    },
    parsedScripts,
  };

  return { Protocol, InspectorTest };
}
