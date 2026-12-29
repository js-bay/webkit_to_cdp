import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  createValidator,
  validateMessage,
  analyzeMapping,
  loadWebKitDomains,
  compareMappingToBaseline,
  normalizeReportForBaseline,
  WEBKIT_CACHE_DIR,
} from "../../scripts/validate-protocol.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const UPSTREAM_DIR = path.join(__dirname, "upstream");

const jsProtocol = JSON.parse(
  fs.readFileSync(path.join(UPSTREAM_DIR, "js_protocol.json"), "utf8"),
);

test("valid CDP commands, responses, and events pass schema validation", () => {
  const v = createValidator(jsProtocol);

  // Runtime.enable
  assert.deepEqual(
    validateMessage(v, "c2s", { id: 1, method: "Runtime.enable" }).errors,
    [],
  );
  assert.equal(
    validateMessage(v, "s2c", { id: 1, result: {} }).valid,
    true,
  );

  // Runtime.executionContextCreated
  const ctxEvent = validateMessage(v, "s2c", {
    method: "Runtime.executionContextCreated",
    params: {
      context: {
        id: 1,
        origin: "",
        name: "jsc",
        uniqueId: "ctx-1",
      },
    },
  });
  assert.equal(ctxEvent.valid, true, ctxEvent.errors.join("; "));

  // Runtime.evaluate
  assert.equal(
    validateMessage(v, "c2s", {
      id: 2,
      method: "Runtime.evaluate",
      params: { expression: "1 + 2", returnByValue: true, silent: true },
    }).valid,
    true,
  );
  const evalResp = validateMessage(v, "s2c", {
    id: 2,
    result: {
      result: { type: "number", value: 3, description: "3" },
    },
  });
  assert.equal(evalResp.valid, true, evalResp.errors.join("; "));

  // Debugger.enable
  assert.equal(
    validateMessage(v, "c2s", { id: 3, method: "Debugger.enable" }).valid,
    true,
  );
  const dbgEnableResp = validateMessage(v, "s2c", {
    id: 3,
    result: { debuggerId: "webkit-to-cdp" },
  });
  assert.equal(dbgEnableResp.valid, true, dbgEnableResp.errors.join("; "));

  // Debugger.paused
  const pausedEvent = validateMessage(v, "s2c", {
    method: "Debugger.paused",
    params: {
      reason: "other",
      callFrames: [
        {
          callFrameId: "frame-1",
          functionName: "tick",
          location: { scriptId: "7", lineNumber: 3, columnNumber: 2 },
          url: "file:///app.js",
          scopeChain: [
            {
              type: "local",
              object: { type: "object", objectId: "local-1" },
            },
            {
              type: "block",
              object: { type: "object", objectId: "block-1" },
            },
          ],
          this: { type: "undefined" },
        },
      ],
      hitBreakpoints: [],
    },
  });
  assert.equal(pausedEvent.valid, true, pausedEvent.errors.join("; "));

  // Runtime.getProperties
  assert.equal(
    validateMessage(v, "c2s", {
      id: 4,
      method: "Runtime.getProperties",
      params: { objectId: "local-1", ownProperties: true },
    }).valid,
    true,
  );
  const getPropsResp = validateMessage(v, "s2c", {
    id: 4,
    result: {
      result: [
        {
          name: "x",
          value: { type: "number", value: 42 },
          configurable: true,
          enumerable: true,
        },
      ],
    },
  });
  assert.equal(getPropsResp.valid, true, getPropsResp.errors.join("; "));
});

test("Bridge.detach enforces empty params/result and allows JSON-RPC error responses", () => {
  const v = createValidator(jsProtocol);
  const req = validateMessage(v, "c2s", { id: 9, method: "Bridge.detach" });
  assert.equal(req.valid, true);
  assert.equal(req.ignored, true);
  const resp = validateMessage(v, "s2c", { id: 9, result: {} });
  assert.equal(resp.valid, true);
  assert.equal(resp.ignored, true);

  // Explicit empty params object is valid.
  const emptyParams = validateMessage(v, "c2s", { id: 10, method: "Bridge.detach", params: {} });
  assert.equal(emptyParams.valid, true);
  assert.equal(emptyParams.ignored, true);

  // Error response to Bridge.detach (e.g. rejecting invalid params) is allowed.
  const errResp = validateMessage(v, "s2c", {
    id: 10,
    error: { code: -32602, message: "Bridge.detach does not accept parameters" },
  });
  assert.equal(errResp.valid, true);
  assert.equal(errResp.ignored, true);
  assert.equal(errResp.kind, "error");

  // Non-empty params must be rejected.
  const badParams = validateMessage(v, "c2s", {
    id: 11,
    method: "Bridge.detach",
    params: { unexpected: true },
  });
  assert.equal(badParams.valid, false);
  assert.match(badParams.errors.join("\n"), /does not accept parameters/);

  // Non-object params must be rejected.
  const badParamType = validateMessage(v, "c2s", {
    id: 12,
    method: "Bridge.detach",
    params: "invalid",
  });
  assert.equal(badParamType.valid, false);
  assert.match(badParamType.errors.join("\n"), /expects omitted or empty object/);

  // Non-empty result must be rejected.
  validateMessage(v, "c2s", { id: 13, method: "Bridge.detach" });
  const badResult = validateMessage(v, "s2c", { id: 13, result: { detached: true } });
  assert.equal(badResult.valid, false);
  assert.match(badResult.errors.join("\n"), /must return empty object/);

  // Both result and error on Bridge.detach response must be rejected.
  validateMessage(v, "c2s", { id: 14, method: "Bridge.detach" });
  const bothResp = validateMessage(v, "s2c", {
    id: 14,
    result: {},
    error: { code: -1, message: "conflict" },
  });
  assert.equal(bothResp.valid, false);
  assert.match(bothResp.errors.join("\n"), /both result and error/);
});

test("JSON-RPC responses with both result+error or neither are rejected", () => {
  const v = createValidator(jsProtocol);

  validateMessage(v, "c2s", { id: 30, method: "Runtime.enable" });
  const both = validateMessage(v, "s2c", {
    id: 30,
    result: {},
    error: { code: -32000, message: "should not coexist with result" },
  });
  assert.equal(both.valid, false);
  assert.match(both.errors.join("\n"), /both result and error/);

  validateMessage(v, "c2s", { id: 31, method: "Runtime.enable" });
  const neither = validateMessage(v, "s2c", { id: 31 });
  assert.equal(neither.valid, false);
  assert.match(neither.errors.join("\n"), /either result or error/);
});

test("invalid CDP messages are rejected with specific errors", () => {
  const v = createValidator(jsProtocol);

  // Missing required expression
  const missingExpr = validateMessage(v, "c2s", {
    id: 10,
    method: "Runtime.evaluate",
    params: { returnByValue: true },
  });
  assert.equal(missingExpr.valid, false);
  assert.match(missingExpr.errors.join("\n"), /params\.expression.*required/);

  // Wrong executionContextId type (string instead of integer)
  const badCtxId = validateMessage(v, "c2s", {
    id: 11,
    method: "Runtime.evaluate",
    params: { expression: "1", contextId: "1" },
  });
  assert.equal(badCtxId.valid, false);
  assert.match(badCtxId.errors.join("\n"), /params\.contextId.*integer/);

  // Invalid scope type enum (WebKit nestedLexical not valid in CDP)
  const badScope = validateMessage(v, "s2c", {
    method: "Debugger.paused",
    params: {
      reason: "other",
      callFrames: [
        {
          callFrameId: "f1",
          functionName: "fn",
          location: { scriptId: "1", lineNumber: 0 },
          url: "",
          scopeChain: [
            {
              type: "nestedLexical",
              object: { type: "object", objectId: "obj-1" },
            },
          ],
          this: { type: "undefined" },
        },
      ],
    },
  });
  assert.equal(badScope.valid, false);
  assert.match(badScope.errors.join("\n"), /scopeChain\[0\]\.type.*nestedLexical/);

  // Debugger.enable response missing required debuggerId
  validateMessage(v, "c2s", { id: 12, method: "Debugger.enable" });
  const badDbgEnable = validateMessage(v, "s2c", { id: 12, result: {} });
  assert.equal(badDbgEnable.valid, false);
  assert.match(badDbgEnable.errors.join("\n"), /result\.debuggerId.*required/);
});

test("unexpected extra fields surface as warnings and fail under strict mode", () => {
  const v = createValidator(jsProtocol);
  validateMessage(v, "c2s", { id: 20, method: "Runtime.evaluate", params: { expression: "1" } });
  const res = validateMessage(v, "s2c", {
    id: 20,
    result: {
      result: { type: "number", value: 1 },
      executionContextId: 1,
    },
  });
  assert.equal(res.valid, true);
  assert.match(res.warnings.join("\n"), /result\.executionContextId/);

  const strictRes = validateMessage(
    v,
    "s2c",
    {
      id: 20,
      result: {
        result: { type: "number", value: 1 },
        executionContextId: 1,
      },
    },
    { method: "Runtime.evaluate", strict: true },
  );
  assert.equal(strictRes.valid, false);
});

test("--check-mapping runs cleanly and surfaces real schema drift against src/cdp_protocol.zig", () => {
  const output = execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, "scripts", "validate-protocol.mjs"), "--check-mapping"],
    { encoding: "utf8" },
  );
  assert.match(output, /Dual Protocol Mapping Report/);
  assert.match(output, /doNotPauseOnExceptionsAndMuteConsole/);
  assert.match(output, /nestedLexical/);
  assert.match(output, /properties/);
  assert.match(output, /wasThrown/);

  const report = analyzeMapping(
    jsProtocol,
    loadWebKitDomains(WEBKIT_CACHE_DIR),
    fs.readFileSync(path.join(REPO_ROOT, "src", "cdp_protocol.zig"), "utf8"),
    fs.readFileSync(path.join(REPO_ROOT, "src", "cdp_delivery.zig"), "utf8"),
  );
  assert.ok(report.relayCoverage.cdpOnly.includes("Runtime.getIsolateId"));
  assert.ok(report.scopeTypeDiff.webkitOnly.includes("nestedLexical"));
  assert.ok(report.scopeTypeDiff.webkitOnly.includes("globalLexicalEnvironment"));
  assert.ok(report.scopeTypeDiff.webkitOnly.includes("functionName"));
  assert.ok(report.returnDrifts["Runtime.getProperties"].webkitOnly.includes("properties"));
  assert.ok(report.returnDrifts["Runtime.evaluate"].webkitOnly.includes("wasThrown"));
  assert.equal(report.rewrites.silentToDoNotPause, true);
  assert.equal(report.rewrites.conditionToOptions, true);
  assert.equal(report.rewrites.propertiesToResult, true);
  assert.equal(report.rewrites.wasThrownToExceptionDetails, true);
});

test("--strict-mapping matches pinned baseline and flags newly introduced drift", () => {
  const output = execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, "scripts", "validate-protocol.mjs"), "--strict-mapping"],
    { encoding: "utf8" },
  );
  assert.match(output, /Strict mapping check PASSED/);

  const report = analyzeMapping(
    jsProtocol,
    loadWebKitDomains(WEBKIT_CACHE_DIR),
    fs.readFileSync(path.join(REPO_ROOT, "src", "cdp_protocol.zig"), "utf8"),
    fs.readFileSync(path.join(REPO_ROOT, "src", "cdp_delivery.zig"), "utf8"),
  );
  const baseline = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "tests", "schema", "mapping-baseline.json"), "utf8"),
  );
  assert.equal(compareMappingToBaseline(report, baseline).ok, true);

  const drifted = normalizeReportForBaseline(report);
  drifted.relayCoverage.cdpOnly.push("Runtime.newlyDriftedCommand");
  const diffResult = compareMappingToBaseline(drifted, baseline);
  assert.equal(diffResult.ok, false);
  assert.match(diffResult.diffs.join("\n"), /Runtime\.newlyDriftedCommand/);
});

test("loadWebKitDomains fails with actionable message when cache is missing", () => {
  const missingDir = path.join(REPO_ROOT, "tests", "schema", "upstream", ".missing-cache-check");
  assert.throws(
    () => loadWebKitDomains(missingDir),
    /fetch-webkit-schema\.mjs/,
  );
});

test("fetch-webkit-schema.mjs --verify-only validates cached WebKit SHA-256 digests", () => {
  const output = execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, "scripts", "fetch-webkit-schema.mjs"), "--verify-only"],
    { encoding: "utf8" },
  );
  assert.match(output, /Verified 4 WebKit schema files/);
});
