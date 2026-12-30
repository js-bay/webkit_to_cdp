import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import {
  CdpClient,
  createV8Shim,
  getWebSocketDebuggerUrl,
  loadSchemaValidator,
  normalizeBaseUrl,
} from "./cdp-client.mjs";
import {
  V8_TEST_ASSERTIONS,
  discoverV8Tests,
  loadSkipManifest,
  parseCliArgs,
  runConformance,
} from "./run-conformance.mjs";
import { CONTRACT_TESTS } from "./contracts.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeServerTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function encodeServerCloseFrame(code = 1000) {
  const buf = Buffer.alloc(4);
  buf[0] = 0x88;
  buf[1] = 2;
  buf.writeUInt16BE(code, 2);
  return buf;
}

/**
 * In-memory mock CDP server speaking HTTP discovery + RFC 6455 WebSocket.
 */
async function startMockCdpServer(faults = {}) {
  let activeSession = null;
  let scriptCounter = 1;
  let bpCounter = 1;
  let objCounter = 1;
  let boundPort = 0;

  const objects = new Map();
  const objectGroups = new Map();
  const objectToGroup = new Map();
  const scripts = new Map();
  const breakpoints = new Map();
  const contextObj = vm.createContext({
    setTimeout,
    clearTimeout,
    Promise,
    Error,
    Object,
    Array,
    Math,
    JSON,
  });

  let debuggerEnabled = false;
  let breakpointsActive = true;
  let pauseOnExceptions = "none";
  let detached = false;
  let resumeWaiter = null;
  let pausedLocals = {};
  let blackboxPauseStep = 0;

  function resetSessionState() {
    debuggerEnabled = false;
    breakpointsActive = true;
    pauseOnExceptions = "none";
    detached = false;
    resumeWaiter = null;
    pausedLocals = {};
    blackboxPauseStep = 0;
    breakpoints.clear();
  }

  function wrapRemoteValue(val, returnByValue, objectGroup) {
    if (val === undefined) return { type: "undefined" };
    if (val === null) return { type: "object", subtype: "null", value: null };
    if (typeof val === "object" || typeof val === "function") {
      if (returnByValue && typeof val === "object") {
        return { type: "object", value: JSON.parse(JSON.stringify(val)) };
      }
      const objectId = `obj-${objCounter++}`;
      objects.set(objectId, val);
      if (typeof objectGroup === "string" && objectGroup.length > 0) {
        let group = objectGroups.get(objectGroup);
        if (!group) {
          group = new Set();
          objectGroups.set(objectGroup, group);
        }
        group.add(objectId);
        objectToGroup.set(objectId, objectGroup);
      }
      return {
        type: typeof val,
        className: Array.isArray(val) ? "Array" : "Object",
        objectId,
        description: String(val),
      };
    }
    if (typeof val === "bigint") {
      return { type: "bigint", unserializableValue: `${val}n`, description: `${val}n` };
    }
    if (typeof val === "number") {
      if (Object.is(val, -0)) return { type: "number", unserializableValue: "-0", description: "-0" };
      if (Number.isNaN(val)) return { type: "number", unserializableValue: "NaN", description: "NaN" };
      if (val === Infinity) return { type: "number", unserializableValue: "Infinity", description: "Infinity" };
      if (val === -Infinity) return { type: "number", unserializableValue: "-Infinity", description: "-Infinity" };
    }
    return { type: typeof val, value: val };
  }

  function extractSourceUrl(expression) {
    const m = String(expression).match(/\/\/#\s*sourceURL=(\S+)/);
    return m ? m[1] : "";
  }

  function makeFrame(url, locals = {}, fnName = "", lineNumber = 0) {
    return {
      callFrameId: "frame-0",
      functionName: fnName,
      location: { scriptId: "1", lineNumber, columnNumber: 0 },
      url,
      scopeChain: [
        { type: "local", object: { type: "object", objectId: "scope-local" } },
        { type: "block", object: { type: "object", objectId: "scope-block" } },
        { type: "script", object: { type: "object", objectId: "scope-script" } },
        { type: "global", object: { type: "object", objectId: "scope-global" } },
      ],
      this: { type: "undefined" },
      __locals: locals,
    };
  }

  function sendJson(socket, payload) {
    if (!socket.destroyed) {
      socket.write(encodeServerTextFrame(JSON.stringify(payload)));
    }
  }

  async function pauseAndWait(socket, reason, callFrames) {
    sendJson(socket, {
      method: "Debugger.paused",
      params: {
        callFrames: callFrames.map(({ __locals, ...rest }) => rest),
        reason,
        hitBreakpoints: [],
      },
    });
    pausedLocals = callFrames[0]?.__locals ?? {};
    await new Promise((resolve) => {
      resumeWaiter = resolve;
    });
    pausedLocals = {};
  }

  async function handleCommand(socket, msg) {
    const { id, method, params = {} } = msg;
    const reply = (result) => sendJson(socket, { id, result });
    const replyErr = (code, message) => sendJson(socket, { id, error: { code, message } });

    if (detached && method !== "Bridge.detach") {
      return replyErr(-32000, "The relay session has been detached");
    }
    if (method === "Bridge.detach") {
      if (params && typeof params === "object" && Object.keys(params).length > 0) {
        return replyErr(-32602, "Bridge.detach does not accept parameters");
      }
      detached = true;
      return reply({});
    }
    if (method === "Runtime.enable") {
      sendJson(socket, {
        method: "Runtime.executionContextCreated",
        params: { context: { id: 1, origin: "", name: "jsc", uniqueId: "jsc-context-1" } },
      });
      return reply({});
    }
    if (method === "Debugger.enable") {
      debuggerEnabled = true;
      return reply({ debuggerId: "mock-bridge" });
    }
    if (method === "Debugger.disable") {
      debuggerEnabled = false;
      breakpoints.clear();
      return reply({});
    }
    if (method === "Debugger.setBreakpointsActive") {
      breakpointsActive = Boolean(params.active);
      return reply({});
    }
    if (method === "Debugger.setBlackboxPatterns") {
      if (!Array.isArray(params.patterns) || !params.patterns.every((p) => typeof p === "string")) {
        return replyErr(-32602, "Expected an array of strings");
      }
      if (params.skipAnonymous === true) return replyErr(-32601, "skipAnonymous is not supported");
      return reply({});
    }
    if (method === "Debugger.setPauseOnExceptions") {
      pauseOnExceptions = params.state || "none";
      return reply({});
    }
    if (method === "Debugger.setBreakpointByUrl") {
      const bpId = `bp-${bpCounter++}`;
      breakpoints.set(bpId, {
        url: params.url || "",
        lineNumber: params.lineNumber ?? 0,
        condition: params.condition || "",
      });
      return reply({ breakpointId: bpId, locations: [] });
    }
    if (method === "Debugger.removeBreakpoint") {
      breakpoints.delete(params.breakpointId);
      return reply({});
    }
    if (method === "Debugger.resume") {
      blackboxPauseStep = 0;
      sendJson(socket, { method: "Debugger.resumed" });
      if (resumeWaiter) {
        const done = resumeWaiter;
        resumeWaiter = null;
        done();
      }
      return reply({});
    }
    if (method === "Debugger.stepOver") {
      if (blackboxPauseStep === 1) {
        blackboxPauseStep = 2;
        const frame = makeFrame("user-app.js", {}, "__bbUser", 2);
        const { __locals, ...rest } = frame;
        sendJson(socket, {
          method: "Debugger.paused",
          params: { callFrames: [rest], reason: "step", hitBreakpoints: [] },
        });
      }
      return reply({});
    }
    if (method === "Debugger.stepInto") {
      if (blackboxPauseStep === 2) {
        blackboxPauseStep = 3;
        const frame = makeFrame("user-app.js", {}, "callback", 2);
        const { __locals, ...rest } = frame;
        sendJson(socket, {
          method: "Debugger.paused",
          params: { callFrames: [rest], reason: "step", hitBreakpoints: [] },
        });
      }
      return reply({});
    }
    if (method === "Debugger.evaluateOnCallFrame") {
      try {
        const val = vm.runInNewContext(params.expression, { ...contextObj, ...pausedLocals });
        return reply({ result: wrapRemoteValue(val, Boolean(params.returnByValue)) });
      } catch (err) {
        return reply({
          result: { type: "object", subtype: "error", description: String(err) },
          exceptionDetails: {
            exceptionId: 1,
            text: "Uncaught",
            lineNumber: 0,
            columnNumber: 0,
            exception: { type: "object", description: String(err) },
          },
        });
      }
    }
    if (method === "Runtime.getProperties") {
      const target = objects.get(params.objectId);
      if (!target) return reply({ result: [] });
      const names = params.ownProperties ? Object.getOwnPropertyNames(target) : Object.keys(target);
      const list = names.map((name) => ({
        name,
        value: wrapRemoteValue(target[name], false),
        writable: true,
        enumerable: true,
        configurable: true,
      }));
      return reply({ result: list });
    }
    if (method === "Runtime.callFunctionOn") {
      if (!objects.has(params.objectId)) {
        return replyErr(-32000, "Could not find object with given id");
      }
      const target = objects.get(params.objectId);
      const fn = vm.runInContext(`(${params.functionDeclaration})`, contextObj);
      const args = (params.arguments || []).map((a) => (a.objectId ? objects.get(a.objectId) : a.value));
      const val = fn.apply(target, args);
      return reply({ result: wrapRemoteValue(val, Boolean(params.returnByValue), params.objectGroup) });
    }
    if (method === "Runtime.releaseObject") {
      if (params.objectId) {
        objects.delete(params.objectId);
        const groupName = objectToGroup.get(params.objectId);
        if (groupName) {
          objectGroups.get(groupName)?.delete(params.objectId);
          objectToGroup.delete(params.objectId);
        }
      }
      return reply({});
    }
    if (method === "Runtime.releaseObjectGroup") {
      if (params.objectGroup && objectGroups.has(params.objectGroup)) {
        for (const oid of objectGroups.get(params.objectGroup)) {
          objects.delete(oid);
          objectToGroup.delete(oid);
        }
        objectGroups.delete(params.objectGroup);
      }
      return reply({});
    }
    if (method === "Runtime.evaluate") {
      const expr = String(params.expression ?? "");
      const url = extractSourceUrl(expr);
      if (url) {
        const scriptId = String(scriptCounter++);
        scripts.set(scriptId, { scriptId, url, source: expr });
        sendJson(socket, {
          method: "Debugger.scriptParsed",
          params: { scriptId, url, startLine: 0, startColumn: 0, endLine: 1, endColumn: 0, executionContextId: 1 },
        });
      }

      // Trigger simulated breakpoint pauses for known contract call expressions.
      if (debuggerEnabled && breakpointsActive) {
        for (const bp of breakpoints.values()) {
          if (bp.url === "conformance-reconnect.js" && /^\s*__confReconnect\(/.test(expr)) {
            await pauseAndWait(socket, "other", [makeFrame(bp.url, {}, "__confReconnect")]);
          } else if (bp.url === "conformance-active.js" && /^\s*__confActive\(/.test(expr)) {
            await pauseAndWait(socket, "other", [makeFrame(bp.url, {}, "__confActive")]);
          } else if (bp.url === "conformance-conditional.js" && /^\s*__confCond\(/.test(expr)) {
            const match = expr.match(/__confCond\(([^)]+)\)/);
            const argVal = match ? Number(match[1]) : NaN;
            const hit = !bp.condition || vm.runInNewContext(bp.condition, { n: argVal });
            if (hit) {
              await pauseAndWait(socket, "other", [makeFrame(bp.url, { n: argVal }, "__confCond")]);
            }
          }
        }
        if (/^\s*__confScopeOuter\(/.test(expr)) {
          await pauseAndWait(socket, "other", [makeFrame("scope.js", {}, "__confScopeInner")]);
        }
        if (/^\s*__bbUser\(/.test(expr)) {
          blackboxPauseStep = 1;
          await pauseAndWait(socket, "other", [makeFrame("user-app.js", {}, "__bbUser", 1)]);
        }
        if (/^\s*foo3\(\)/.test(expr)) {
          await pauseAndWait(socket, "other", [
            makeFrame("", {}, "foo1"),
            makeFrame("source-url.js", {}, "foo2"),
            makeFrame("test.js", {}, "foo3"),
            makeFrame("expr.js", {}, ""),
          ]);
        }
        if (/^\s*f\(\);\s*f\(\);\s*f\(\);/.test(expr) && !faults.skipDebuggerPauses) {
          const count = faults.debuggerPauseCount ?? 6;
          for (let i = 0; i < count; i += 1) {
            await pauseAndWait(socket, "other", [makeFrame("", {}, "f")]);
          }
        }
        if (/^\s*__confCaught\(\)/.test(expr) && !params.silent && pauseOnExceptions === "all") {
          await pauseAndWait(socket, "exception", [makeFrame("", { secret: "caught-ok" }, "__confCaught")]);
        }
        if (
          /^\s*__confUncaught\(\)/.test(expr) &&
          !params.silent &&
          pauseOnExceptions === "all"
        ) {
          await pauseAndWait(socket, "exception", [makeFrame("", { secret: "uncaught-ok" }, "__confUncaught")]);
        }
      }

      try {
        const sanitized = expr.replace(/\bdebugger\s*;/g, "");
        let val = vm.runInContext(sanitized, contextObj);
        if (faults.transformEvalValue) {
          val = faults.transformEvalValue(expr, val);
        }
        return reply({
          executionContextId: 1,
          result: wrapRemoteValue(val, Boolean(params.returnByValue), params.objectGroup),
        });
      } catch (err) {
        return reply({
          executionContextId: 1,
          result: { type: "object", subtype: "error", description: String(err) },
          exceptionDetails: {
            exceptionId: 1,
            text: "Uncaught",
            lineNumber: 0,
            columnNumber: 0,
            exception: { type: "object", description: String(err) },
          },
        });
      }
    }
    return replyErr(-32601, `Method not found: ${method}`);
  }

  const server = http.createServer((req, res) => {
    const targetList = [
      {
        id: "page-1",
        type: "node",
        title: "MockJSC",
        webSocketDebuggerUrl: `ws://127.0.0.1:${boundPort}/devtools/page/1`,
      },
    ];
    res.setHeader("content-type", "application/json");
    if (req.url === "/json" || req.url === "/json/list") {
      res.end(JSON.stringify(targetList));
      return;
    }
    if (req.url === "/json/version") {
      res.end(JSON.stringify({ Browser: "mock-jsc/1.0", "Protocol-Version": "1.3" }));
      return;
    }
    if (req.url === "/json/protocol") {
      res.end(JSON.stringify({ version: { major: "1", minor: "3" }, domains: [{ domain: "Runtime" }, { domain: "Debugger" }] }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });

  server.on("upgrade", (req, socket) => {
    if (activeSession) {
      socket.write("HTTP/1.1 409 Conflict\r\nConnection: close\r\nContent-Length: 19\r\n\r\nClient already open");
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    activeSession = socket;
    resetSessionState();

    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;
        const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
        if (masked) {
          const mask = buf.subarray(offset, offset + 4);
          for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
        }
        buf = buf.subarray(offset + maskLen + len);
        if (opcode === 0x8) {
          try {
            socket.write(encodeServerCloseFrame(1000));
            socket.end();
          } catch {}
          return;
        }
        if (opcode === 0x1) {
          const msg = JSON.parse(payload.toString("utf8"));
          handleCommand(socket, msg).catch(() => {});
        }
      }
    });
    socket.on("close", () => {
      if (activeSession === socket) activeSession = null;
      if (resumeWaiter) {
        const done = resumeWaiter;
        resumeWaiter = null;
        done();
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  boundPort = server.address().port;
  return {
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}`,
    close: () =>
      new Promise((resolve) => {
        if (activeSession) activeSession.destroy();
        server.close(() => resolve());
      }),
  };
}

test("normalizeBaseUrl and parseCliArgs handle flags cleanly", () => {
  assert.equal(normalizeBaseUrl({ port: 9333 }), "http://127.0.0.1:9333");
  assert.equal(normalizeBaseUrl({ url: "http://127.0.0.1:9444/" }), "http://127.0.0.1:9444");
  assert.throws(() => normalizeBaseUrl({ port: 0 }));
  assert.throws(() => normalizeBaseUrl({ url: "ftp://127.0.0.1:9333" }));

  const parsed = parseCliArgs([
    "--port",
    "9333",
    "--validate-schema",
    "--skip",
    "a,b",
    "--suite",
    "contract",
    "--timeout-ms",
    "2000",
  ]);
  assert.equal(parsed.port, 9333);
  assert.equal(parsed.validateSchema, true);
  assert.deepEqual(parsed.cliSkips, ["a", "b"]);
  assert.equal(parsed.suite, "contract");
  assert.equal(parsed.timeoutMs, 2000);
});

test("skips.json and PROVENANCE.json are valid and V8 files match SHA-256 with no intrinsics", () => {
  const skips = loadSkipManifest();
  assert.ok(skips.size >= 1, "skips.json must list at least one entry with a reason");
  for (const [name, reason] of skips.entries()) {
    assert.ok(name.length > 0 && reason.length > 0);
  }

  const provPath = path.join(__dirname, "PROVENANCE.json");
  const prov = JSON.parse(fs.readFileSync(provPath, "utf8"));
  assert.ok(Array.isArray(prov.upstreamSuites) && prov.upstreamSuites.length >= 5);

  const discovered = discoverV8Tests();
  assert.equal(discovered.length, prov.upstreamSuites.length);

  const catalog = new Set([
    ...CONTRACT_TESTS.map((c) => c.name),
    ...discovered.map((v) => v.name),
  ]);
  assert.equal(skips.has("v8/debugger/get-possible-breakpoints.js"), false, "stale skip must be removed");
  for (const name of skips.keys()) {
    assert.ok(catalog.has(name), `stale skip entry in skips.json: ${name}`);
  }

  for (const entry of prov.upstreamSuites) {
    assert.match(entry.commit, /^[0-9a-f]{40}$/, `invalid commit SHA for ${entry.path}`);
    assert.match(entry.url, /^https:\/\/github\.com\/v8\/v8\/blob\//);
    const fullPath = path.join(__dirname, entry.path);
    const bytes = fs.readFileSync(fullPath);
    const digest = crypto.createHash("sha256").update(bytes).digest("hex");
    assert.equal(digest, entry.sha256, `SHA-256 mismatch for ${entry.path}`);
    const text = bytes.toString("utf8");
    assert.match(text, /BSD-style license/, `missing BSD header in ${entry.path}`);
    assert.equal(/%[A-Z][a-zA-Z0-9_]*\(/.test(text), false, `V8 intrinsic found in ${entry.path}`);
    assert.equal(text.includes("ContextGroup"), false, `ContextGroup assumption found in ${entry.path}`);
  }
});

test("all contract tests pass against mock CDP server (native and raw RFC 6455 transport)", async () => {
  const mock = await startMockCdpServer();
  try {
    for (const forceRaw of [false, true]) {
      const summary = await runConformance({
        url: mock.url,
        suite: "contract",
        timeoutMs: 2500,
        forceRaw,
      });
      assert.equal(
        summary.failed,
        0,
        `forceRaw=${forceRaw} failures: ${JSON.stringify(summary.results.filter((r) => r.status === "failed"))}`,
      );
      assert.equal(summary.passed + summary.skipped, summary.total);
      assert.ok(summary.passed >= 12);
    }
  } finally {
    await mock.close();
  }
});

test("V8 shim executes curated upstream V8 tests against mock CDP server", async () => {
  const mock = await startMockCdpServer();
  try {
    const summary = await runConformance({
      url: mock.url,
      suite: "v8",
      timeoutMs: 2500,
      skipsPath: "",
      cliSkips: [
        "v8/debugger/remove-breakpoint-at-breakpoint.js",
        "v8/debugger/set-breakpoint-before-enabling.js",
        "v8/debugger/set-blackbox-patterns.js",
        "v8/runtime/release-object.js",
      ],
    });
    assert.equal(summary.failed, 0, JSON.stringify(summary.results.filter((r) => r.status === "failed")));
    assert.equal(summary.passed, 5);
    assert.equal(summary.skipped, 4);

    const roundTrip = summary.results.find((r) => r.name === "v8/debugger/basic-round-trip.js");
    assert.ok(roundTrip.logs.some((l) => l.includes("evaluate result: 3")));
    assert.ok(roundTrip.logs.some((l) => l.includes("f() result: 2")));

    const breakStmt = summary.results.find((r) => r.name === "v8/debugger/break-on-debugger-stmt.js");
    assert.ok(breakStmt.logs.some((l) => l.includes("final breakEventCount: 6")));

    const callFrameUrl = summary.results.find((r) => r.name === "v8/debugger/call-frame-url.js");
    assert.ok(callFrameUrl.logs.some((l) => l.includes("source-url.js")));

    const emptyStack = summary.results.find((r) => r.name === "v8/runtime/evaluate-empty-stack.js");
    assert.ok(emptyStack.logs.some((l) => l.includes("string") || l.includes("result")));

    // Directly exercise waitForScriptParsed and InspectorTest.addScript helpers.
    const wsUrl = await getWebSocketDebuggerUrl(mock.url);
    const client = await CdpClient.connect(wsUrl);
    const { Protocol, InspectorTest } = createV8Shim(client);
    try {
      await Protocol.Debugger.enable();
      const parsedPromise = Protocol.Debugger.waitForScriptParsed("helper-check.js");
      await InspectorTest.addScript("function __helper() { return 1; }", 0, 0, "helper-check.js");
      const evt = await parsedPromise;
      assert.equal(evt.params.url, "helper-check.js");
    } finally {
      InspectorTest.dispose();
      client.close();
    }
  } finally {
    await mock.close();
  }
});

test("V8 semantic assertions fail when runtime returns wrong value or misses pauses", async () => {
  const wrongValMock = await startMockCdpServer({
    transformEvalValue: (expr, val) => (expr.includes("function f() { return 2 }; 3") ? 999 : val),
  });
  try {
    const summary = await runConformance({
      url: wrongValMock.url,
      suite: "v8",
      filter: "basic-round-trip",
      timeoutMs: 2500,
      skipsPath: "",
    });
    assert.equal(summary.failed, 1);
    assert.match(summary.results[0].error, /evaluate result: 3/);
  } finally {
    await wrongValMock.close();
  }

  const missingPauseMock = await startMockCdpServer({ skipDebuggerPauses: true });
  try {
    const summary = await runConformance({
      url: missingPauseMock.url,
      suite: "v8",
      filter: "break-on-debugger-stmt",
      timeoutMs: 2500,
      skipsPath: "",
    });
    assert.equal(summary.failed, 1);
    assert.match(summary.results[0].error, /final breakEventCount: 6/);
  } finally {
    await missingPauseMock.close();
  }

  // Exercise remaining curated V8 semantic assertion checks directly.
  assert.throws(
    () =>
      V8_TEST_ASSERTIONS["v8/debugger/call-frame-url.js"]({
        pauseCount: 1,
        logs: ['[{ url : "wrong.js" }, { url : "test.js" }, { url : "expr.js" }, { url : "x.js" }]'],
      }),
    /source-url\.js/,
  );
  assert.throws(
    () =>
      V8_TEST_ASSERTIONS["v8/debugger/remove-breakpoint-at-breakpoint.js"]({
        pauseCount: 2,
        logs: ["Source location: test.js:2:0", "call finished without pause"],
      }),
    /Expected exactly 1 Debugger\.paused event/,
  );
  assert.throws(
    () =>
      V8_TEST_ASSERTIONS["v8/debugger/set-breakpoint-before-enabling.js"]({
        pauseCount: 0,
        logs: [
          "setBreakpointByUrl error: undefined",
          'setBreakpoint error: {"code":-32000,"message":"err"}',
          'setBreakpointOnFunctionCall error: {"code":-32000,"message":"err"}',
        ],
      }),
    /Expected JSON error object/,
  );
  assert.throws(
    () =>
      V8_TEST_ASSERTIONS["v8/runtime/evaluate-empty-stack.js"]({
        pauseCount: 0,
        logs: ['{ result : { result : { type : "string", value : "wrong" } } }'],
      }),
    /snape kills dumbledore/,
  );
  const formatUnserializableReply = (type, unserializableValue, extra = "") =>
    `{\n    result : {\n        result : {\n            type : ${JSON.stringify(type)}\n            unserializableValue : ${JSON.stringify(unserializableValue)}\n${extra}        }\n    }\n}`;
  assert.throws(
    () =>
      V8_TEST_ASSERTIONS["v8/runtime/evaluate-unserializable.js"]({
        pauseCount: 0,
        logs: [
          "-0",
          formatUnserializableReply("number", "-0"),
          "NaN",
          formatUnserializableReply("number", "Infinity"),
          "Infinity",
          formatUnserializableReply("number", "NaN"),
          "-Infinity",
          formatUnserializableReply("number", "-Infinity"),
          "1n",
          formatUnserializableReply("bigint", "1n"),
        ],
      }),
    /NaN expected unserializableValue "NaN", got "Infinity"/,
  );
  assert.throws(
    () =>
      V8_TEST_ASSERTIONS["v8/runtime/evaluate-unserializable.js"]({
        pauseCount: 0,
        logs: [
          "-0",
          '{\n    result : {\n        exceptionDetails : {\n            exception : {\n                type : "number"\n                unserializableValue : "-0"\n            }\n        }\n    }\n}',
          "NaN",
          formatUnserializableReply("number", "NaN"),
          "Infinity",
          formatUnserializableReply("number", "Infinity"),
          "-Infinity",
          formatUnserializableReply("number", "-Infinity"),
          "1n",
          formatUnserializableReply("bigint", "1n"),
        ],
      }),
    /unexpectedly set exceptionDetails/,
  );
  assert.throws(
    () =>
      V8_TEST_ASSERTIONS["v8/runtime/evaluate-unserializable.js"]({
        pauseCount: 0,
        logs: [
          "-0",
          formatUnserializableReply("number", "-0", "            value : 0\n"),
          "NaN",
          formatUnserializableReply("number", "NaN"),
          "Infinity",
          formatUnserializableReply("number", "Infinity"),
          "-Infinity",
          formatUnserializableReply("number", "-Infinity"),
          "1n",
          formatUnserializableReply("bigint", "1n"),
        ],
      }),
    /must omit value/,
  );
});

test("schema validator hook fails when missing and rejects invalid frames", async () => {
  const mock = await startMockCdpServer();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cdp-schema-hook-"));
  const passPath = path.join(tmpDir, "pass.mjs");
  const failPath = path.join(tmpDir, "fail.mjs");
  fs.writeFileSync(passPath, "export function validateMessage() { return { valid: true, errors: [] }; }\n");
  fs.writeFileSync(
    failPath,
    "export function validateMessage(msg, dir) { if (dir === 'received' && msg.result) return { valid: false, errors: ['bad mock frame'] }; return { valid: true, errors: [] }; }\n",
  );
  try {
    const missing = await loadSchemaValidator(path.join(tmpDir, "does-not-exist.mjs"));
    assert.equal(missing.available, false);

    await assert.rejects(
      () =>
        runConformance({
          url: mock.url,
          suite: "contract",
          filter: "runtime-call-function-on",
          validateSchema: true,
          schemaValidatorPath: path.join(tmpDir, "does-not-exist.mjs"),
        }),
      /Schema validator required/,
    );

    const passed = await runConformance({
      url: mock.url,
      suite: "contract",
      filter: "runtime-call-function-on",
      validateSchema: true,
      schemaValidatorPath: passPath,
    });
    assert.equal(passed.failed, 0);
    assert.equal(passed.schemaValidated, true);
    assert.equal(passed.schemaErrorCount, 0);

    const failed = await runConformance({
      url: mock.url,
      suite: "contract",
      filter: "runtime-call-function-on",
      validateSchema: true,
      schemaValidatorPath: failPath,
    });
    assert.equal(failed.failed, 1);
    assert.equal(failed.schemaValidated, true);
    assert.ok(failed.schemaErrorCount > 0);
    assert.match(failed.results[0].error, /Schema validation failed/);

    const repoValidator = path.resolve(__dirname, "..", "..", "scripts", "validate-protocol.mjs");
    if (fs.existsSync(repoValidator)) {
      const realValidated = await runConformance({
        url: mock.url,
        suite: "contract",
        filter: "runtime-release-object-lifecycle",
        validateSchema: true,
        schemaValidatorPath: repoValidator,
      });
      assert.equal(realValidated.schemaValidated, true);
      assert.equal(
        realValidated.failed,
        0,
        JSON.stringify(realValidated.results.filter((r) => r.status === "failed")),
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await mock.close();
  }
});

test("runConformance fails cleanly on missing/stale skips.json and zero matched tests", async () => {
  const mock = await startMockCdpServer();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cdp-skips-check-"));
  const stalePath = path.join(tmpDir, "stale-skips.json");
  fs.writeFileSync(
    stalePath,
    JSON.stringify({ skips: [{ name: "v8/does-not-exist.js", reason: "stale" }] }),
  );
  try {
    await assert.rejects(
      () =>
        runConformance({
          url: mock.url,
          skipsPath: path.join(tmpDir, "missing-skips.json"),
        }),
      /Skip manifest not found/,
    );

    await assert.rejects(
      () =>
        runConformance({
          url: mock.url,
          skipsPath: stalePath,
        }),
      /Stale skip entry/,
    );

    await assert.rejects(
      () =>
        runConformance({
          url: mock.url,
          suite: "contract",
          filter: "definitely-no-such-test",
          skipsPath: "",
        }),
      /No conformance tests matched/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await mock.close();
  }
});
