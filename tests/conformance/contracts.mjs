import assert from "node:assert/strict";
import {
  CdpClient,
  fetchDiscoveryJson,
  getWebSocketDebuggerUrl,
  openWebSocket,
} from "./cdp-client.mjs";

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withSession(ctx, fn) {
  const wsUrl = await getWebSocketDebuggerUrl(ctx.baseUrl, ctx.timeoutMs);
  const client = await CdpClient.connect(wsUrl, {
    validator: ctx.validator,
    defaultTimeoutMs: ctx.timeoutMs,
    forceRaw: ctx.forceRaw ?? false,
  });
  try {
    return await fn(client, wsUrl);
  } finally {
    client.close();
    const schemaErrors = client.takeSchemaErrors();
    if (schemaErrors.length > 0) {
      ctx.recordSchemaErrors(schemaErrors);
    }
    await client.waitForClose(500).catch(() => {});
  }
}

async function waitNoPause(client, action, settleMs = 150) {
  let pausedEvent = null;
  const off = client.on("Debugger.paused", (msg) => {
    pausedEvent = msg;
  });
  try {
    const result = await action();
    await delay(settleMs);
    return { result, pausedEvent };
  } finally {
    off();
  }
}

async function waitForEvalPause(client, expression, timeoutMs, extraParams = {}) {
  const pausedPromise = client.once("Debugger.paused", { timeoutMs });
  const evalPromise = client.sendRaw("Runtime.evaluate", { expression, ...extraParams }, { timeoutMs });
  try {
    const paused = await pausedPromise;
    return { paused, evalPromise };
  } catch (err) {
    evalPromise.catch(() => {});
    throw err;
  }
}

export const CONTRACT_TESTS = [
  {
    name: "contract/discovery-endpoints",
    description: "Verify /json, /json/list, /json/version, and /json/protocol discovery endpoints",
    async run(ctx) {
      for (const endpoint of ["/json", "/json/list"]) {
        const { data } = await fetchDiscoveryJson(ctx.baseUrl, endpoint, ctx.timeoutMs);
        assert.ok(Array.isArray(data), `${endpoint} must return a JSON array`);
        assert.ok(data.length >= 1, `${endpoint} must expose at least one target`);
        const target = data[0];
        for (const field of ["id", "type", "title", "webSocketDebuggerUrl"]) {
          assert.equal(typeof target[field], "string", `${endpoint}[0].${field} must be a string`);
          assert.ok(target[field].length > 0, `${endpoint}[0].${field} must be non-empty`);
        }
        assert.match(
          target.webSocketDebuggerUrl,
          /^wss?:\/\//,
          `${endpoint}[0].webSocketDebuggerUrl must be a ws:// or wss:// URL`,
        );
      }

      const version = await fetchDiscoveryJson(ctx.baseUrl, "/json/version", ctx.timeoutMs);
      assert.equal(typeof version.data, "object", "/json/version must return a JSON object");
      assert.ok(version.data !== null, "/json/version must not be null");
      assert.ok(
        typeof version.data["Protocol-Version"] === "string" ||
          typeof version.data.Browser === "string",
        "/json/version must report Browser or Protocol-Version",
      );

      const protocol = await fetchDiscoveryJson(ctx.baseUrl, "/json/protocol", ctx.timeoutMs);
      assert.equal(typeof protocol.data, "object", "/json/protocol must return a JSON object");
      assert.ok(protocol.data !== null, "/json/protocol must not be null");
      assert.ok(Array.isArray(protocol.data.domains), "/json/protocol must include a domains array");
    },
  },
  {
    name: "contract/single-client-rejected",
    description: "Reject a second concurrent WebSocket client while keeping the first active",
    async run(ctx) {
      await withSession(ctx, async (first, wsUrl) => {
        const enable = await first.send("Runtime.enable");
        assert.equal(typeof enable, "object");

        let rejected = false;
        let secondTransport = null;
        try {
          secondTransport = await openWebSocket(wsUrl, {
            timeoutMs: Math.min(ctx.timeoutMs, 1500),
            forceRaw: ctx.forceRaw ?? false,
          });
          // Some transports accept the TCP upgrade then immediately close the duplicate session.
          const closed = await new Promise((resolve) => {
            const timer = setTimeout(() => resolve(false), 500);
            secondTransport.on("close", () => {
              clearTimeout(timer);
              resolve(true);
            });
          });
          rejected = closed;
        } catch {
          rejected = true;
        } finally {
          secondTransport?.close();
        }
        assert.equal(rejected, true, "second concurrent WebSocket client must be rejected or closed");

        const check = await first.send("Runtime.evaluate", { expression: "1 + 1", returnByValue: true });
        assert.equal(check.result?.value, 2, "first client must remain usable after rejecting duplicate");
      });
    },
  },
  {
    name: "contract/reconnect-fresh-breakpoint",
    description: "Clean disconnect and reconnect allows registering and hitting a fresh breakpoint",
    async run(ctx) {
      const url = "conformance-reconnect.js";
      await withSession(ctx, async (client) => {
        await client.send("Runtime.enable");
        await client.send("Debugger.enable");
        await client.send("Runtime.evaluate", {
          expression: `function __confReconnect(x) {\n  const y = x + 1;\n  return y;\n}\n//# sourceURL=${url}`,
        });
        const bp = await client.send("Debugger.setBreakpointByUrl", { url, lineNumber: 1 });
        assert.equal(typeof bp.breakpointId, "string");
      });

      await withSession(ctx, async (client) => {
        await client.send("Runtime.enable");
        await client.send("Debugger.enable");
        const bp = await client.send("Debugger.setBreakpointByUrl", { url, lineNumber: 1 });
        assert.equal(typeof bp.breakpointId, "string");
        const { paused, evalPromise } = await waitForEvalPause(
          client,
          "__confReconnect(41)",
          ctx.timeoutMs,
          { returnByValue: true },
        );
        assert.ok(paused?.params?.callFrames?.length >= 1, "reconnected session must pause at fresh breakpoint");
        await client.send("Debugger.resume");
        const evalReply = await evalPromise;
        assert.equal(evalReply.result?.result?.value, 42);
        await client.send("Debugger.removeBreakpoint", { breakpointId: bp.breakpointId });
      });
    },
  },
  {
    name: "contract/runtime-evaluate-exception-silent",
    description: "Runtime.evaluate reports exceptionDetails and silent: true prevents pausing on throw",
    async run(ctx) {
      await withSession(ctx, async (client) => {
        await client.send("Runtime.enable");
        await client.send("Debugger.enable");

        const thrown = await client.send("Runtime.evaluate", {
          expression: "throw new Error('boom-conformance')",
          silent: true,
        });
        assert.ok(thrown.exceptionDetails, "thrown Runtime.evaluate must return exceptionDetails");
        assert.equal(typeof thrown.exceptionDetails.exceptionId, "number");
        assert.equal(typeof thrown.exceptionDetails.text, "string");

        await client.send("Debugger.setPauseOnExceptions", { state: "all" });
        try {
          const { result, pausedEvent } = await waitNoPause(client, () =>
            client.send("Runtime.evaluate", {
              expression: "throw new Error('silent-throw')",
              silent: true,
            }),
          );
          assert.ok(result.exceptionDetails, "silent throwing evaluation must still report exceptionDetails");
          assert.equal(pausedEvent, null, "silent: true must not trigger Debugger.paused");
        } finally {
          await client.send("Debugger.setPauseOnExceptions", { state: "none" });
        }
      });
    },
  },
  {
    name: "contract/runtime-call-function-on",
    description: "Runtime.callFunctionOn supports returnByValue: true and arguments",
    async run(ctx) {
      await withSession(ctx, async (client) => {
        await client.send("Runtime.enable");
        const obj = await client.send("Runtime.evaluate", {
          expression: "({ base: 10 })",
          returnByValue: false,
        });
        assert.equal(typeof obj.result?.objectId, "string", "object evaluation must return objectId");
        const called = await client.send("Runtime.callFunctionOn", {
          objectId: obj.result.objectId,
          functionDeclaration: "function(a, b) { return { sum: this.base + a + b }; }",
          arguments: [{ value: 5 }, { value: 27 }],
          returnByValue: true,
        });
        assert.deepEqual(called.result?.value, { sum: 42 });
      });
    },
  },
  {
    name: "contract/runtime-get-properties-shape",
    description: "Runtime.getProperties returns CDP result array (not legacy properties field)",
    async run(ctx) {
      await withSession(ctx, async (client) => {
        await client.send("Runtime.enable");
        const obj = await client.send("Runtime.evaluate", {
          expression: "({ alpha: 1, beta: 'two' })",
          returnByValue: false,
        });
        assert.equal(typeof obj.result?.objectId, "string");
        const props = await client.send("Runtime.getProperties", {
          objectId: obj.result.objectId,
          ownProperties: true,
        });
        assert.ok(Array.isArray(props.result), "Runtime.getProperties must return result as an array");
        assert.equal(
          props.properties,
          undefined,
          "Runtime.getProperties must rewrite legacy properties field to result",
        );
        const names = new Set(props.result.map((p) => p.name));
        assert.ok(names.has("alpha"), "result must include own property alpha");
        assert.ok(names.has("beta"), "result must include own property beta");
      });
    },
  },
  {
    name: "contract/breakpoint-by-url-condition",
    description: "Debugger.setBreakpointByUrl condition pauses when true and skips when false",
    async run(ctx) {
      const url = "conformance-conditional.js";
      await withSession(ctx, async (client) => {
        await client.send("Runtime.enable");
        await client.send("Debugger.enable");
        await client.send("Runtime.evaluate", {
          expression: `function __confCond(n) {\n  const out = n * 2;\n  return out;\n}\n//# sourceURL=${url}`,
        });
        const bp = await client.send("Debugger.setBreakpointByUrl", {
          url,
          lineNumber: 1,
          condition: "n === 7",
        });
        assert.equal(typeof bp.breakpointId, "string");

        const miss = await waitNoPause(client, () =>
          client.send("Runtime.evaluate", { expression: "__confCond(3)", returnByValue: true }),
        );
        assert.equal(miss.pausedEvent, null, "false condition must not pause");
        assert.equal(miss.result.result?.value, 6);

        const { paused, evalPromise } = await waitForEvalPause(
          client,
          "__confCond(7)",
          ctx.timeoutMs,
          { returnByValue: true },
        );
        assert.ok(paused?.params?.callFrames?.length >= 1, "true condition must pause");
        await client.send("Debugger.resume");
        const hit = await evalPromise;
        assert.equal(hit.result?.result?.value, 14);
        await client.send("Debugger.removeBreakpoint", { breakpointId: bp.breakpointId });
      });
    },
  },
  {
    name: "contract/pause-on-exceptions-and-eval-frame",
    description: "Debugger.setPauseOnExceptions (all/uncaught/none) plus evaluateOnCallFrame",
    async run(ctx) {
      await withSession(ctx, async (client) => {
        await client.send("Runtime.enable");
        await client.send("Debugger.enable");
        await client.send("Runtime.evaluate", {
          expression: `
            function __confCaught() {
              const secret = 'caught-ok';
              try { throw new Error('c'); } catch (e) { return secret; }
            }
            function __confUncaught() {
              const secret = 'uncaught-ok';
              throw new Error('u:' + secret);
            }
          `,
        });

        await client.send("Debugger.setPauseOnExceptions", { state: "all" });
        const caughtAll = await waitForEvalPause(client, "__confCaught()", ctx.timeoutMs, {
          returnByValue: true,
        });
        const frameId = caughtAll.paused.params.callFrames[0].callFrameId;
        const inspected = await client.send("Debugger.evaluateOnCallFrame", {
          callFrameId: frameId,
          expression: "secret",
          returnByValue: true,
        });
        assert.equal(inspected.result?.value, "caught-ok");
        await client.send("Debugger.resume");
        await caughtAll.evalPromise;

        await client.send("Debugger.setPauseOnExceptions", { state: "uncaught" });
        const caughtSkipped = await waitNoPause(client, () =>
          client.send("Runtime.evaluate", { expression: "__confCaught()", returnByValue: true }),
        );
        assert.equal(caughtSkipped.pausedEvent, null, "state=uncaught must skip caught exception");

        const uncaughtResult = await waitNoPause(client, () =>
          client.send("Runtime.evaluate", { expression: "__confUncaught()" }),
        );
        // JSC treats a direct throw out of Runtime.evaluate as handled by the evaluator (wasThrown: true)
        // rather than pausing under state="uncaught"; verify exceptionDetails is still populated.
        assert.ok(uncaughtResult.result.exceptionDetails, "uncaught exception must populate exceptionDetails");

        await client.send("Debugger.setPauseOnExceptions", { state: "none" });
        const uncaughtSkipped = await waitNoPause(client, () =>
          client.send("Runtime.evaluate", { expression: "__confUncaught()" }),
        );
        assert.equal(uncaughtSkipped.pausedEvent, null, "state=none must not pause on exception");
        assert.ok(uncaughtSkipped.result.exceptionDetails, "uncaught exception must still populate exceptionDetails");
      });
    },
  },
  {
    name: "contract/blackbox-and-breakpoints-active",
    description: "Debugger.setBlackboxPatterns and Debugger.setBreakpointsActive(false -> true)",
    async run(ctx) {
      const url = "conformance-active.js";
      await withSession(ctx, async (client) => {
        await client.send("Runtime.enable");
        await client.send("Debugger.enable");
        const bbEmpty = await client.send("Debugger.setBlackboxPatterns", { patterns: [] });
        assert.equal(typeof bbEmpty, "object");
        const bbNonEmpty = await client.send("Debugger.setBlackboxPatterns", {
          patterns: ["vendor\\.js$"],
        });
        assert.deepEqual(bbNonEmpty, {});
        const anonymous = await client.sendRaw("Debugger.setBlackboxPatterns", {
          patterns: [], skipAnonymous: true,
        });
        assert.equal(anonymous.error?.code, -32601);
        assert.deepEqual(await client.send("Debugger.setBlackboxPatterns", { patterns: [] }), {});

        await client.send("Runtime.evaluate", {
          expression: `function __confActive() {\n  return 99;\n}\n//# sourceURL=${url}`,
        });
        const bp = await client.send("Debugger.setBreakpointByUrl", { url, lineNumber: 1 });

        await client.send("Debugger.setBreakpointsActive", { active: false });
        const disabled = await waitNoPause(client, () =>
          client.send("Runtime.evaluate", { expression: "__confActive()", returnByValue: true }),
        );
        assert.equal(disabled.pausedEvent, null, "deactivated breakpoints must not pause");
        assert.equal(disabled.result.result?.value, 99);

        await client.send("Debugger.setBreakpointsActive", { active: true });
        const { paused, evalPromise } = await waitForEvalPause(
          client,
          "__confActive()",
          ctx.timeoutMs,
          { returnByValue: true },
        );
        assert.ok(paused.params.callFrames.length >= 1, "reactivated breakpoints must pause");
        await client.send("Debugger.resume");
        await evalPromise;

        await client.send("Debugger.removeBreakpoint", { breakpointId: bp.breakpointId });
      });
    },
  },
  {
    name: "contract/blackbox-patterns-pause",
    description: "Verify blackboxed script frame handling during Debugger.stepInto",
    async run(ctx) {
      await withSession(ctx, async (client) => {
        await client.send("Runtime.enable");
        await client.send("Debugger.enable");
        await client.send("Debugger.setBlackboxPatterns", { patterns: ["blackboxed-lib\\.js$"] });
        await client.send("Runtime.evaluate", {
          expression: "function __bbLib(fn) { return fn(); }\n//# sourceURL=blackboxed-lib.js",
        });
        await client.send("Runtime.evaluate", {
          expression: "function __bbUser() {\n  debugger;\n  return __bbLib(() => 7);\n}\n//# sourceURL=user-app.js",
        });
        const { paused, evalPromise } = await waitForEvalPause(client, "__bbUser()", ctx.timeoutMs);
        assert.equal(paused.params.callFrames[0].url, "user-app.js");
        const nextPause = client.once("Debugger.paused", { timeoutMs: ctx.timeoutMs });
        await client.send("Debugger.stepOver");
        const callSite = await nextPause;
        assert.equal(callSite.params.callFrames[0].location.lineNumber, 2);
        const stepped = client.once("Debugger.paused", { timeoutMs: ctx.timeoutMs });
        await client.send("Debugger.stepInto");
        assert.equal((await stepped).params.callFrames[0].url, "user-app.js");
        await client.send("Debugger.resume");
        await evalPromise;
      });
    },
  },
  {
    name: "contract/scope-chain-mapping",
    description: "Scope types map to CDP vocabulary (local/block/script/global) with no raw relay names",
    async run(ctx) {
      await withSession(ctx, async (client) => {
        await client.send("Runtime.enable");
        await client.send("Debugger.enable");
        await client.send("Runtime.evaluate", {
          expression: `
            const __scriptLex = 'script';
            function __confScopeOuter(outerArg) {
              const captured = outerArg + 1;
              return function __confScopeInner() {
                let blockVar = captured;
                {
                  let nestedVar = blockVar + 1;
                  debugger;
                  return nestedVar + __scriptLex.length;
                }
              };
            }
          `,
        });
        const { paused, evalPromise } = await waitForEvalPause(
          client,
          "__confScopeOuter(10)()",
          ctx.timeoutMs,
        );
        const scopes = paused.params.callFrames[0].scopeChain;
        assert.ok(Array.isArray(scopes) && scopes.length > 0, "callFrame must include scopeChain");
        const types = scopes.map((s) => s.type);
        assert.ok(!types.includes("nestedLexical"), `raw nestedLexical leaked: ${types.join(",")}`);
        assert.ok(
          !types.includes("globalLexicalEnvironment"),
          `raw globalLexicalEnvironment leaked: ${types.join(",")}`,
        );
        assert.ok(types.includes("local"), `expected local scope, got: ${types.join(",")}`);
        assert.ok(types.includes("block"), `expected block scope, got: ${types.join(",")}`);
        assert.ok(types.includes("script"), `expected script scope, got: ${types.join(",")}`);
        await client.send("Debugger.resume");
        await evalPromise;
      });
    },
  },
  {
    name: "contract/runtime-release-object-lifecycle",
    description: "Runtime.releaseObject and Runtime.releaseObjectGroup isolate and release handles with valid params",
    async run(ctx) {
      await withSession(ctx, async (client) => {
        await client.send("Runtime.enable");

        const objA = await client.send("Runtime.evaluate", {
          expression: "({ tag: 'obj-a' })",
          returnByValue: false,
        });
        const objB = await client.send("Runtime.evaluate", {
          expression: "({ tag: 'obj-b' })",
          returnByValue: false,
        });
        const idA = objA.result?.objectId;
        const idB = objB.result?.objectId;
        assert.equal(typeof idA, "string", "first object must return objectId");
        assert.equal(typeof idB, "string", "second object must return objectId");
        assert.notEqual(idA, idB, "distinct objects must have distinct objectIds");

        const beforeA = await client.send("Runtime.callFunctionOn", {
          objectId: idA,
          functionDeclaration: "function() { return this.tag; }",
          returnByValue: true,
        });
        const beforeB = await client.send("Runtime.callFunctionOn", {
          objectId: idB,
          functionDeclaration: "function() { return this.tag; }",
          returnByValue: true,
        });
        assert.equal(beforeA.result?.value, "obj-a");
        assert.equal(beforeB.result?.value, "obj-b");

        await client.send("Runtime.releaseObject", { objectId: idA });
        const afterReleaseA = await client.sendRaw("Runtime.callFunctionOn", {
          objectId: idA,
          functionDeclaration: "function() { return this.tag; }",
          returnByValue: true,
        });
        assert.ok(afterReleaseA.error, "released objectId must fail subsequent callFunctionOn");

        const stillLiveB = await client.send("Runtime.callFunctionOn", {
          objectId: idB,
          functionDeclaration: "function() { return this.tag; }",
          returnByValue: true,
        });
        assert.equal(stillLiveB.result?.value, "obj-b", "unreleased objectId must remain accessible");

        await client.send("Runtime.releaseObject", { objectId: idB });
        const afterReleaseB = await client.sendRaw("Runtime.callFunctionOn", {
          objectId: idB,
          functionDeclaration: "function() { return this.tag; }",
          returnByValue: true,
        });
        assert.ok(afterReleaseB.error, "second released objectId must fail subsequent callFunctionOn");

        // Verify objectGroup release isolation.
        const grpA = await client.send("Runtime.evaluate", {
          expression: "({ tag: 'grp-a' })",
          objectGroup: "conf-group-a",
          returnByValue: false,
        });
        const grpB = await client.send("Runtime.evaluate", {
          expression: "({ tag: 'grp-b' })",
          objectGroup: "conf-group-b",
          returnByValue: false,
        });
        const gidA = grpA.result?.objectId;
        const gidB = grpB.result?.objectId;
        assert.equal(typeof gidA, "string", "grouped object A must return objectId");
        assert.equal(typeof gidB, "string", "grouped object B must return objectId");

        await client.send("Runtime.releaseObjectGroup", { objectGroup: "conf-group-a" });
        const afterGrpA = await client.sendRaw("Runtime.callFunctionOn", {
          objectId: gidA,
          functionDeclaration: "function() { return this.tag; }",
          returnByValue: true,
        });
        assert.ok(afterGrpA.error, "object in released group must fail subsequent callFunctionOn");

        const stillLiveGrpB = await client.send("Runtime.callFunctionOn", {
          objectId: gidB,
          functionDeclaration: "function() { return this.tag; }",
          returnByValue: true,
        });
        assert.equal(
          stillLiveGrpB.result?.value,
          "grp-b",
          "object in other group must remain accessible after releasing conf-group-a",
        );

        await client.send("Runtime.releaseObjectGroup", { objectGroup: "conf-group-b" });
        const afterGrpB = await client.sendRaw("Runtime.callFunctionOn", {
          objectId: gidB,
          functionDeclaration: "function() { return this.tag; }",
          returnByValue: true,
        });
        assert.ok(afterGrpB.error, "object in released conf-group-b must fail subsequent callFunctionOn");
      });
    },
  },
  {
    name: "contract/bridge-detach",
    description: "Bridge.detach rejects non-empty params, accepts empty params, and blocks post-detach commands",
    async run(ctx) {
      await withSession(ctx, async (client) => {
        await client.send("Runtime.enable");

        const bad = await client.sendRaw("Bridge.detach", { unexpected: true }, { skipRequestSchema: true });
        assert.ok(bad.error, "Bridge.detach with non-empty params must return an error");
        assert.equal(bad.error.code, -32602, "Bridge.detach invalid params must return -32602");

        const ok = await client.sendRaw("Bridge.detach", {});
        assert.equal(ok.error, undefined, "Bridge.detach with empty params must succeed");
        assert.deepEqual(ok.result, {});

        const after = await client.sendRaw("Runtime.evaluate", { expression: "1 + 1" });
        assert.ok(after.error, "commands after Bridge.detach must be rejected");
      });
    },
  },
];
