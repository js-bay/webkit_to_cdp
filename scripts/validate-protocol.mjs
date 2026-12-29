#!/usr/bin/env node
/**
 * Dual CDP + WebKit Inspector Protocol schema validator and mapping checker.
 * Zero external dependencies; requires Node.js >= 18.
 *
 * Usage:
 *   node scripts/validate-protocol.mjs --check-mapping [--strict-mapping]
 *   node scripts/validate-protocol.mjs --strict-mapping
 *   node scripts/validate-protocol.mjs --validate-trace <path-to.jsonl> [--strict]
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const UPSTREAM_DIR = path.join(REPO_ROOT, "tests", "schema", "upstream");
export const WEBKIT_CACHE_DIR = path.join(UPSTREAM_DIR, ".cache", "webkit");
export const DEFAULT_MAPPING_BASELINE_PATH = path.join(
  REPO_ROOT,
  "tests",
  "schema",
  "mapping-baseline.json",
);
const CDP_PROTOCOL_ZIG = path.join(REPO_ROOT, "src", "cdp_protocol.zig");
const CDP_DELIVERY_ZIG = path.join(REPO_ROOT, "src", "cdp_delivery.zig");

const BRIDGE_LOCAL_COMMANDS = new Set(["Bridge.detach"]);
const WEBKIT_SCHEMA_FILES = ["Runtime.json", "Debugger.json", "Console.json", "Inspector.json"];

/**
 * Index a CDP js_protocol.json document into fast lookup maps.
 */
export function createValidator(jsProtocol) {
  if (!jsProtocol || !Array.isArray(jsProtocol.domains)) {
    throw new Error("Invalid CDP protocol schema: missing domains array");
  }

  const types = new Map();
  const commands = new Map();
  const events = new Map();
  const domains = new Map();

  for (const domainDef of jsProtocol.domains) {
    const dName = domainDef.domain;
    domains.set(dName, domainDef);
    for (const t of domainDef.types || []) {
      types.set(`${dName}.${t.id}`, { ...t, _domain: dName });
    }
    for (const c of domainDef.commands || []) {
      commands.set(`${dName}.${c.name}`, { ...c, _domain: dName });
    }
    for (const e of domainDef.events || []) {
      events.set(`${dName}.${e.name}`, { ...e, _domain: dName });
    }
  }

  return {
    version: jsProtocol.version || null,
    domains,
    types,
    commands,
    events,
    pending: new Map(),
    reset() {
      this.pending.clear();
    },
  };
}

function resolveRef(validator, domain, ref) {
  if (!ref) return null;
  if (ref.includes(".")) return validator.types.get(ref) || null;
  return validator.types.get(`${domain}.${ref}`) || null;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pendingKey(msg) {
  const sid = typeof msg.sessionId === "string" ? msg.sessionId : "";
  return `${sid}\0${String(msg.id)}`;
}

function validateValueAgainstSchema(
  validator,
  domain,
  schema,
  value,
  fieldPath,
  errors,
  warnings,
) {
  if (schema.$ref) {
    const target = resolveRef(validator, domain, schema.$ref);
    if (!target) {
      errors.push(`${fieldPath}: unresolved $ref "${schema.$ref}"`);
      return;
    }
    validateValueAgainstSchema(
      validator,
      target._domain,
      target,
      value,
      fieldPath,
      errors,
      warnings,
    );
    return;
  }

  const expectedType = schema.type;
  if (!expectedType || expectedType === "any") {
    return;
  }

  if (expectedType === "boolean") {
    if (typeof value !== "boolean") {
      errors.push(`${fieldPath}: expected boolean, got ${describeType(value)}`);
    }
    return;
  }

  if (expectedType === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) {
      errors.push(`${fieldPath}: expected integer, got ${describeType(value)}`);
    }
    return;
  }

  if (expectedType === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      errors.push(`${fieldPath}: expected number, got ${describeType(value)}`);
    }
    return;
  }

  if (expectedType === "string") {
    if (typeof value !== "string") {
      errors.push(`${fieldPath}: expected string, got ${describeType(value)}`);
      return;
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
      errors.push(
        `${fieldPath}: invalid enum value ${JSON.stringify(value)}; allowed: ${schema.enum.join(", ")}`,
      );
    }
    return;
  }

  if (expectedType === "array") {
    if (!Array.isArray(value)) {
      errors.push(`${fieldPath}: expected array, got ${describeType(value)}`);
      return;
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i += 1) {
        validateValueAgainstSchema(
          validator,
          domain,
          schema.items,
          value[i],
          `${fieldPath}[${i}]`,
          errors,
          warnings,
        );
      }
    }
    return;
  }

  if (expectedType === "object") {
    if (!isPlainObject(value)) {
      errors.push(`${fieldPath}: expected object, got ${describeType(value)}`);
      return;
    }
    if (Array.isArray(schema.properties)) {
      validateObjectFields(
        validator,
        domain,
        schema.properties,
        value,
        fieldPath,
        errors,
        warnings,
      );
    }
    return;
  }

  errors.push(`${fieldPath}: unsupported schema type "${expectedType}"`);
}

function validateObjectFields(
  validator,
  domain,
  fieldDefs,
  obj,
  basePath,
  errors,
  warnings,
) {
  const known = new Set();
  for (const field of fieldDefs) {
    known.add(field.name);
    const hasProp = Object.prototype.hasOwnProperty.call(obj, field.name);
    const fieldPath = basePath ? `${basePath}.${field.name}` : field.name;
    if (!hasProp || obj[field.name] === undefined) {
      if (!field.optional) {
        errors.push(`${fieldPath}: required field missing`);
      }
      continue;
    }
    validateValueAgainstSchema(
      validator,
      domain,
      field,
      obj[field.name],
      fieldPath,
      errors,
      warnings,
    );
  }

  for (const key of Object.keys(obj)) {
    if (!known.has(key)) {
      const fieldPath = basePath ? `${basePath}.${key}` : key;
      warnings.push(`${fieldPath}: unexpected field not in CDP schema`);
    }
  }
}

function describeType(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number" && Number.isInteger(value)) return `integer(${value})`;
  if (typeof value === "number") return `number(${value})`;
  if (typeof value === "string") return `string(${JSON.stringify(value)})`;
  return typeof value;
}

/**
 * Validate a single CDP message against js_protocol.json.
 *
 * @param {ReturnType<typeof createValidator>} validator
 * @param {"c2s" | "s2c"} direction
 * @param {object} msg
 * @param {string | { method?: string, strict?: boolean }} [options]
 */
export function validateMessage(validator, direction, msg, options = {}) {
  const methodHint = typeof options === "string" ? options : options?.method ?? null;
  const strict = typeof options === "object" && options !== null ? Boolean(options.strict) : false;

  const errors = [];
  const warnings = [];

  if (direction !== "c2s" && direction !== "s2c") {
    return {
      valid: false,
      ignored: false,
      kind: "invalid",
      method: null,
      errors: [`direction: expected "c2s" or "s2c", got ${JSON.stringify(direction)}`],
      warnings,
    };
  }

  if (!isPlainObject(msg)) {
    return {
      valid: false,
      ignored: false,
      kind: "invalid",
      method: null,
      errors: [`message: expected JSON object, got ${describeType(msg)}`],
      warnings,
    };
  }

  if (direction === "c2s") {
    if (typeof msg.method !== "string") {
      errors.push("method: required string field missing");
      return { valid: false, ignored: false, kind: "command", method: null, errors, warnings };
    }
    if (!Object.prototype.hasOwnProperty.call(msg, "id") || !Number.isInteger(msg.id)) {
      errors.push("id: required integer field missing for command");
    }

    const method = msg.method;
    if (Object.prototype.hasOwnProperty.call(msg, "id") && Number.isInteger(msg.id)) {
      validator.pending.set(pendingKey(msg), method);
    }

    if (BRIDGE_LOCAL_COMMANDS.has(method)) {
      if (msg.params !== undefined) {
        if (!isPlainObject(msg.params)) {
          errors.push(`params: ${method} expects omitted or empty object {}, got ${describeType(msg.params)}`);
        } else {
          const keys = Object.keys(msg.params);
          if (keys.length > 0) {
            errors.push(`params: ${method} does not accept parameters (unexpected: ${keys.join(", ")})`);
          }
        }
      }
      return { valid: errors.length === 0, ignored: true, kind: "ignored", method, errors, warnings };
    }

    const cmd = validator.commands.get(method);
    if (!cmd) {
      errors.push(`method: unknown CDP command "${method}"`);
      return { valid: false, ignored: false, kind: "command", method, errors, warnings };
    }

    const params = msg.params === undefined ? {} : msg.params;
    if (!isPlainObject(params)) {
      errors.push(`params: expected object, got ${describeType(params)}`);
    } else {
      validateObjectFields(
        validator,
        cmd._domain,
        cmd.parameters || [],
        params,
        "params",
        errors,
        warnings,
      );
    }

    return {
      valid: errors.length === 0 && (!strict || warnings.length === 0),
      ignored: false,
      kind: "command",
      method,
      errors,
      warnings,
    };
  }

  // s2c: event, error response, or command result response.
  if (typeof msg.method === "string") {
    const method = msg.method;
    if (BRIDGE_LOCAL_COMMANDS.has(method)) {
      return { valid: true, ignored: true, kind: "ignored", method, errors, warnings };
    }
    const evt = validator.events.get(method);
    if (!evt) {
      errors.push(`method: unknown CDP event "${method}"`);
      return { valid: false, ignored: false, kind: "event", method, errors, warnings };
    }
    const params = msg.params === undefined ? {} : msg.params;
    if (!isPlainObject(params)) {
      errors.push(`params: expected object, got ${describeType(params)}`);
    } else {
      validateObjectFields(
        validator,
        evt._domain,
        evt.parameters || [],
        params,
        "params",
        errors,
        warnings,
      );
    }
    return {
      valid: errors.length === 0 && (!strict || warnings.length === 0),
      ignored: false,
      kind: "event",
      method,
      errors,
      warnings,
    };
  }

  // Response message.
  const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && Number.isInteger(msg.id);
  if (!hasId) {
    errors.push("id: response message missing integer id");
  }

  let method = methodHint;
  if (hasId) {
    const key = pendingKey(msg);
    if (validator.pending.has(key)) {
      const tracked = validator.pending.get(key);
      validator.pending.delete(key);
      if (!method) method = tracked;
    }
  }

  const hasError = Object.prototype.hasOwnProperty.call(msg, "error");
  const hasResult = Object.prototype.hasOwnProperty.call(msg, "result");
  if (hasError && hasResult) {
    errors.push("response: must not contain both result and error fields");
    return { valid: false, ignored: false, kind: "response", method, errors, warnings };
  }
  if (!hasError && !hasResult) {
    errors.push("response: expected either result or error field");
    return { valid: false, ignored: false, kind: "response", method, errors, warnings };
  }

  if (method && BRIDGE_LOCAL_COMMANDS.has(method)) {
    if (hasError) {
      if (!isPlainObject(msg.error)) {
        errors.push(`error: expected object, got ${describeType(msg.error)}`);
      } else {
        if (!Number.isInteger(msg.error.code)) {
          errors.push(`error.code: expected integer, got ${describeType(msg.error.code)}`);
        }
        if (typeof msg.error.message !== "string") {
          errors.push(`error.message: expected string, got ${describeType(msg.error.message)}`);
        }
      }
      return { valid: errors.length === 0, ignored: true, kind: "error", method, errors, warnings };
    }
    if (!isPlainObject(msg.result)) {
      errors.push(`result: ${method} expects empty object {}, got ${describeType(msg.result)}`);
    } else {
      const keys = Object.keys(msg.result);
      if (keys.length > 0) {
        errors.push(`result: ${method} must return empty object {} (unexpected: ${keys.join(", ")})`);
      }
    }
    return { valid: errors.length === 0, ignored: true, kind: "ignored", method, errors, warnings };
  }

  if (hasError) {
    if (!isPlainObject(msg.error)) {
      errors.push(`error: expected object, got ${describeType(msg.error)}`);
    } else {
      if (!Number.isInteger(msg.error.code)) {
        errors.push(`error.code: expected integer, got ${describeType(msg.error.code)}`);
      }
      if (typeof msg.error.message !== "string") {
        errors.push(`error.message: expected string, got ${describeType(msg.error.message)}`);
      }
    }
    return {
      valid: errors.length === 0 && (!strict || warnings.length === 0),
      ignored: false,
      kind: "error",
      method,
      errors,
      warnings,
    };
  }

  if (!isPlainObject(msg.result)) {
    errors.push(`result: expected object, got ${describeType(msg.result)}`);
    return { valid: false, ignored: false, kind: "response", method, errors, warnings };
  }

  if (!method) {
    warnings.push(`id=${msg.id}: no matching c2s command or method hint; skipped result schema check`);
    return {
      valid: errors.length === 0 && (!strict || warnings.length === 0),
      ignored: false,
      kind: "response",
      method: null,
      errors,
      warnings,
    };
  }

  const cmd = validator.commands.get(method);
  if (!cmd) {
    errors.push(`method: unknown CDP command "${method}" for response`);
    return { valid: false, ignored: false, kind: "response", method, errors, warnings };
  }

  validateObjectFields(
    validator,
    cmd._domain,
    cmd.returns || [],
    msg.result,
    "result",
    errors,
    warnings,
  );

  return {
    valid: errors.length === 0 && (!strict || warnings.length === 0),
    ignored: false,
    kind: "response",
    method,
    errors,
    warnings,
  };
}

function loadJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

export function loadWebKitDomains(cacheDir = WEBKIT_CACHE_DIR) {
  const missing = [];
  for (const fileName of WEBKIT_SCHEMA_FILES) {
    if (!fs.existsSync(path.join(cacheDir, fileName))) {
      missing.push(fileName);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `Missing cached WebKit schema file(s) in ${cacheDir}: ${missing.join(", ")}. Run: node scripts/fetch-webkit-schema.mjs`,
    );
  }
  const domains = new Map();
  for (const fileName of WEBKIT_SCHEMA_FILES) {
    const def = loadJson(path.join(cacheDir, fileName));
    domains.set(def.domain, def);
  }
  return domains;
}

function indexWebKit(domains) {
  const commands = new Map();
  const events = new Map();
  const types = new Map();
  for (const [dName, d] of domains.entries()) {
    for (const t of d.types || []) types.set(`${dName}.${t.id}`, { ...t, _domain: dName });
    for (const c of d.commands || []) commands.set(`${dName}.${c.name}`, { ...c, _domain: dName });
    for (const e of d.events || []) events.set(`${dName}.${e.name}`, { ...e, _domain: dName });
  }
  return { commands, events, types };
}

function parseZigStringArray(source, declPattern) {
  const match = source.match(declPattern);
  if (!match) return [];
  const body = match[1];
  const items = [];
  const re = /"([^"]+)"/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    items.push(m[1]);
  }
  return items;
}

function parseCdpProtocolZig(source) {
  const relayMethods = parseZigStringArray(
    source,
    /const\s+methods\s*=\s*\[_\]\[\]const\s+u8\s*\{([\s\S]*?)\};/,
  );
  const paramKeyLists = {
    "Runtime.evaluate": parseZigStringArray(
      source,
      /const\s+evaluate_keys\s*=\s*\[_\]\[\]const\s+u8\s*\{([\s\S]*?)\};/,
    ),
    "Runtime.callFunctionOn": parseZigStringArray(
      source,
      /const\s+call_function_keys\s*=\s*\[_\]\[\]const\s+u8\s*\{([\s\S]*?)\};/,
    ),
    "Runtime.getProperties": parseZigStringArray(
      source,
      /const\s+get_properties_keys\s*=\s*\[_\]\[\]const\s+u8\s*\{([\s\S]*?)\};/,
    ),
    "Debugger.evaluateOnCallFrame": parseZigStringArray(
      source,
      /const\s+evaluate_on_call_frame_keys\s*=\s*\[_\]\[\]const\s+u8\s*\{([\s\S]*?)\};/,
    ),
  };

  const rewrites = {
    silentToDoNotPause:
      source.includes('source.get("silent")') &&
      source.includes('"doNotPauseOnExceptionsAndMuteConsole"'),
    conditionToOptions:
      source.includes('source.get("condition")') &&
      source.includes('filtered.put(allocator, "options"'),
    stripsContextId: source.includes('swapRemove("contextId")'),
    stripsUniqueContextId: source.includes('swapRemove("uniqueContextId")'),
    injectsDebuggerId: source.includes('result.put(allocator, "debuggerId"'),
    injectsExecutionContextId: source.includes('result.put(allocator, "executionContextId"'),
    wasThrownToExceptionDetails:
      source.includes('result.get("wasThrown")') &&
      source.includes('result.put(allocator, "exceptionDetails"'),
    propertiesToResult:
      source.includes('result.get("properties")') &&
      source.includes('result.put(allocator, "result"'),
  };

  return { relayMethods, paramKeyLists, rewrites };
}

function parseScopeMappingsFromDelivery(source) {
  const mapped = {};
  if (source.includes('"nestedLexical"') && source.includes('"block"')) {
    mapped.nestedLexical = "block";
  }
  if (source.includes('"globalLexicalEnvironment"') && source.includes('"script"')) {
    mapped.globalLexicalEnvironment = "script";
  }
  if (source.includes('const is_closure = std.mem.eql(u8, scope_type.string, "closure")') && source.includes('"local"')) {
    mapped.closure = "local (first closure only)";
  }
  return mapped;
}

function diffSets(a, b) {
  const setA = new Set(a);
  const setB = new Set(b);
  return {
    both: [...setA].filter((x) => setB.has(x)),
    onlyA: [...setA].filter((x) => !setB.has(x)),
    onlyB: [...setB].filter((x) => !setA.has(x)),
  };
}

function paramNames(cmd) {
  return (cmd?.parameters || []).map((p) => p.name);
}

function returnNames(cmd) {
  return (cmd?.returns || []).map((r) => r.name);
}

export function analyzeMapping(jsProtocol, webkitDomains, zigSource, deliverySource = "") {
  const cdp = createValidator(jsProtocol);
  const wk = indexWebKit(webkitDomains);
  const parsed = parseCdpProtocolZig(zigSource);
  const scopeMappings = deliverySource ? parseScopeMappingsFromDelivery(deliverySource) : {};

  const relayCoverage = {
    both: [],
    cdpOnly: [],
    webkitOnly: [],
    neither: [],
  };

  for (const method of parsed.relayMethods) {
    const inCdp = cdp.commands.has(method);
    const inWk = wk.commands.has(method);
    if (inCdp && inWk) relayCoverage.both.push(method);
    else if (inCdp && !inWk) relayCoverage.cdpOnly.push(method);
    else if (!inCdp && inWk) relayCoverage.webkitOnly.push(method);
    else relayCoverage.neither.push(method);
  }

  const parameterDrifts = {};
  for (const [method, keys] of Object.entries(parsed.paramKeyLists)) {
    const cdpParams = new Set(paramNames(cdp.commands.get(method)));
    const wkParams = new Set(paramNames(wk.commands.get(method)));
    const missingInCdp = keys.filter((k) => !cdpParams.has(k));
    const missingInWebKit = keys.filter((k) => !wkParams.has(k));
    const cdpOnlyAccepted = [...cdpParams].filter((k) => !keys.includes(k) && !wkParams.has(k));
    const wkOnlyNotInCdp = [...wkParams].filter((k) => !cdpParams.has(k));
    const requiredCdpMissing = (cdp.commands.get(method)?.parameters || [])
      .filter((p) => !p.optional && !keys.includes(p.name))
      .map((p) => p.name);
    const requiredWkMissing = (wk.commands.get(method)?.parameters || [])
      .filter((p) => !p.optional && !keys.includes(p.name))
      .map((p) => p.name);

    parameterDrifts[method] = {
      keys,
      missingInCdp,
      missingInWebKit,
      cdpParamsNotInKeysOrWebKit: cdpOnlyAccepted,
      webkitParamsNotInCdp: wkOnlyNotInCdp,
      requiredCdpMissingFromKeys: requiredCdpMissing,
      requiredWebKitMissingFromKeys: requiredWkMissing,
    };
  }

  const returnDrifts = {};
  for (const method of [
    "Debugger.enable",
    "Runtime.evaluate",
    "Runtime.callFunctionOn",
    "Runtime.getProperties",
    "Debugger.evaluateOnCallFrame",
  ]) {
    const cdpRet = returnNames(cdp.commands.get(method));
    const wkRet = returnNames(wk.commands.get(method));
    const d = diffSets(cdpRet, wkRet);
    returnDrifts[method] = {
      cdpReturns: cdpRet,
      webkitReturns: wkRet,
      cdpOnly: d.onlyA,
      webkitOnly: d.onlyB,
    };
  }

  const breakpointConditionDrift = {};
  for (const method of [
    "Debugger.setBreakpointByUrl",
    "Debugger.setBreakpoint",
    "Debugger.continueToLocation",
  ]) {
    const cdpParams = paramNames(cdp.commands.get(method));
    const wkParams = paramNames(wk.commands.get(method));
    breakpointConditionDrift[method] = {
      cdpHasCondition: cdpParams.includes("condition"),
      webkitHasCondition: wkParams.includes("condition"),
      webkitHasOptions: wkParams.includes("options"),
    };
  }

  const cdpScopeEnum =
    cdp.types.get("Debugger.Scope")?.properties?.find((p) => p.name === "type")?.enum || [];
  const wkScopeEnum =
    wk.types.get("Debugger.Scope")?.properties?.find((p) => p.name === "type")?.enum || [];
  const scopeDiff = diffSets(cdpScopeEnum, wkScopeEnum);

  const cdpPauseReasonEnum =
    cdp.events.get("Debugger.paused")?.parameters?.find((p) => p.name === "reason")?.enum || [];
  const wkPauseReasonEnum =
    wk.events.get("Debugger.paused")?.parameters?.find((p) => p.name === "reason")?.enum || [];
  const pauseReasonDiff = diffSets(cdpPauseReasonEnum, wkPauseReasonEnum);

  const cdpCallFrameProps = (cdp.types.get("Debugger.CallFrame")?.properties || []).map((p) => p.name);
  const wkCallFrameProps = (wk.types.get("Debugger.CallFrame")?.properties || []).map((p) => p.name);
  const callFrameDiff = diffSets(cdpCallFrameProps, wkCallFrameProps);

  const unmappedWebKitScopeTypes = scopeDiff.onlyB.filter((t) => !(t in scopeMappings));

  return {
    cdpVersion: jsProtocol.version,
    relayCount: parsed.relayMethods.length,
    relayCoverage,
    parameterDrifts,
    returnDrifts,
    breakpointConditionDrift,
    rewrites: parsed.rewrites,
    scopeTypeDiff: {
      cdpEnum: cdpScopeEnum,
      webkitEnum: wkScopeEnum,
      cdpOnly: scopeDiff.onlyA,
      webkitOnly: scopeDiff.onlyB,
      bridgeMappings: scopeMappings,
      unmappedWebKitOnly: unmappedWebKitScopeTypes,
    },
    pauseReasonDiff: {
      cdpOnly: pauseReasonDiff.onlyA,
      webkitOnly: pauseReasonDiff.onlyB,
    },
    callFrameDiff: {
      cdpOnly: callFrameDiff.onlyA,
      webkitOnly: callFrameDiff.onlyB,
    },
    executionContextEvent: {
      inCdp: cdp.events.has("Runtime.executionContextCreated"),
      inWebKit: wk.events.has("Runtime.executionContextCreated"),
    },
  };
}

function formatMappingReport(report) {
  const lines = [];
  lines.push(`=== Dual Protocol Mapping Report (CDP ${report.cdpVersion.major}.${report.cdpVersion.minor} vs WebKit JSC) ===`);
  lines.push("");
  lines.push(`Relay commands in src/cdp_protocol.zig (${report.relayCount} total):`);
  lines.push(`  Supported by BOTH (${report.relayCoverage.both.length}): ${report.relayCoverage.both.join(", ") || "(none)"}`);
  lines.push(`  CDP-only (${report.relayCoverage.cdpOnly.length}): ${report.relayCoverage.cdpOnly.join(", ") || "(none)"}`);
  lines.push(`  WebKit-only (${report.relayCoverage.webkitOnly.length}): ${report.relayCoverage.webkitOnly.join(", ") || "(none)"}`);
  lines.push(`  In NEITHER (${report.relayCoverage.neither.length}): ${report.relayCoverage.neither.join(", ") || "(none)"}`);

  lines.push("");
  lines.push("Parameter allowlists in src/cdp_protocol.zig:");
  for (const [method, drift] of Object.entries(report.parameterDrifts)) {
    lines.push(`  ${method}:`);
    lines.push(`    accepted keys (${drift.keys.length}): ${drift.keys.join(", ")}`);
    if (drift.missingInCdp.length) {
      lines.push(`    [CDP missing] ${drift.missingInCdp.join(", ")}`);
    }
    if (drift.missingInWebKit.length) {
      lines.push(`    [WebKit missing] ${drift.missingInWebKit.join(", ")}`);
    }
    if (drift.cdpParamsNotInKeysOrWebKit.length) {
      lines.push(`    [CDP params dropped/translated] ${drift.cdpParamsNotInKeysOrWebKit.join(", ")}`);
    }
    if (drift.webkitParamsNotInCdp.length) {
      lines.push(`    [WebKit-only params] ${drift.webkitParamsNotInCdp.join(", ")}`);
    }
    if (drift.requiredCdpMissingFromKeys.length) {
      lines.push(`    [REQUIRED in CDP missing from keys] ${drift.requiredCdpMissingFromKeys.join(", ")}`);
    }
    if (drift.requiredWebKitMissingFromKeys.length) {
      lines.push(`    [REQUIRED in WebKit missing from keys] ${drift.requiredWebKitMissingFromKeys.join(", ")}`);
    }
  }

  lines.push("");
  lines.push("Breakpoint condition parameter diffs:");
  for (const [method, d] of Object.entries(report.breakpointConditionDrift)) {
    lines.push(
      `  ${method}: CDP condition=${d.cdpHasCondition}, WebKit condition=${d.webkitHasCondition}, WebKit options=${d.webkitHasOptions}`,
    );
  }
  lines.push(`  Bridge rewrites condition -> options.condition: ${report.rewrites.conditionToOptions}`);
  lines.push(`  Bridge rewrites silent -> doNotPauseOnExceptionsAndMuteConsole: ${report.rewrites.silentToDoNotPause}`);
  lines.push(`  Bridge strips contextId/uniqueContextId: ${report.rewrites.stripsContextId}/${report.rewrites.stripsUniqueContextId}`);

  lines.push("");
  lines.push("Return field diffs (WebKit -> CDP):");
  for (const [method, d] of Object.entries(report.returnDrifts)) {
    lines.push(`  ${method}:`);
    lines.push(`    CDP returns:    ${d.cdpReturns.join(", ") || "(none)"}`);
    lines.push(`    WebKit returns: ${d.webkitReturns.join(", ") || "(none)"}`);
    if (d.cdpOnly.length) lines.push(`    [CDP-only]    ${d.cdpOnly.join(", ")}`);
    if (d.webkitOnly.length) lines.push(`    [WebKit-only] ${d.webkitOnly.join(", ")}`);
  }
  lines.push(`  Bridge injects debuggerId: ${report.rewrites.injectsDebuggerId}`);
  lines.push(`  Bridge injects executionContextId on Runtime.evaluate (NOT in CDP schema): ${report.rewrites.injectsExecutionContextId}`);
  lines.push(`  Bridge rewrites wasThrown -> exceptionDetails: ${report.rewrites.wasThrownToExceptionDetails}`);
  lines.push(`  Bridge rewrites properties -> result: ${report.rewrites.propertiesToResult}`);

  lines.push("");
  lines.push("Debugger.Scope.type enum diff:");
  lines.push(`  CDP-only:    ${report.scopeTypeDiff.cdpOnly.join(", ") || "(none)"}`);
  lines.push(`  WebKit-only: ${report.scopeTypeDiff.webkitOnly.join(", ") || "(none)"}`);
  lines.push(`  Bridge mappings (src/cdp_delivery.zig): ${JSON.stringify(report.scopeTypeDiff.bridgeMappings)}`);
  lines.push(`  Unmapped WebKit-only scope types: ${report.scopeTypeDiff.unmappedWebKitOnly.join(", ") || "(none)"}`);

  lines.push("");
  lines.push("Debugger.paused.reason enum diff:");
  lines.push(`  CDP-only:    ${report.pauseReasonDiff.cdpOnly.join(", ") || "(none)"}`);
  lines.push(`  WebKit-only: ${report.pauseReasonDiff.webkitOnly.join(", ") || "(none)"}`);

  lines.push("");
  lines.push("Debugger.CallFrame property diff:");
  lines.push(`  CDP-only:    ${report.callFrameDiff.cdpOnly.join(", ") || "(none)"}`);
  lines.push(`  WebKit-only: ${report.callFrameDiff.webkitOnly.join(", ") || "(none)"}`);

  lines.push("");
  lines.push(`Runtime.executionContextCreated event: CDP=${report.executionContextEvent.inCdp}, WebKit=${report.executionContextEvent.inWebKit}`);

  return lines.join("\n");
}

function parseTraceLine(line, lineNo) {
  const entry = JSON.parse(line);
  const rawDir = entry.dir || entry.direction;
  if (rawDir === "c2s" || rawDir === "s2c") {
    const payload = entry.msg ?? entry.message ?? entry.payload ?? entry.data;
    if (payload === undefined) {
      throw new Error(`line ${lineNo}: trace entry has direction "${rawDir}" but no msg/message/payload/data field`);
    }
    return { direction: rawDir, msg: payload, methodHint: entry.method ?? null };
  }
  // Fallback for raw CDP message lines.
  if (typeof entry.method === "string" && Number.isInteger(entry.id)) {
    return { direction: "c2s", msg: entry, methodHint: null };
  }
  return { direction: "s2c", msg: entry, methodHint: null };
}

function sortedStrings(values) {
  return [...values].sort();
}

export function normalizeReportForBaseline(report) {
  const parameterDrifts = {};
  for (const method of Object.keys(report.parameterDrifts).sort()) {
    const d = report.parameterDrifts[method];
    parameterDrifts[method] = {
      keys: sortedStrings(d.keys),
      missingInCdp: sortedStrings(d.missingInCdp),
      missingInWebKit: sortedStrings(d.missingInWebKit),
      cdpParamsNotInKeysOrWebKit: sortedStrings(d.cdpParamsNotInKeysOrWebKit),
      webkitParamsNotInCdp: sortedStrings(d.webkitParamsNotInCdp),
      requiredCdpMissingFromKeys: sortedStrings(d.requiredCdpMissingFromKeys),
      requiredWebKitMissingFromKeys: sortedStrings(d.requiredWebKitMissingFromKeys),
    };
  }

  const returnDrifts = {};
  for (const method of Object.keys(report.returnDrifts).sort()) {
    const d = report.returnDrifts[method];
    returnDrifts[method] = {
      cdpReturns: sortedStrings(d.cdpReturns),
      webkitReturns: sortedStrings(d.webkitReturns),
      cdpOnly: sortedStrings(d.cdpOnly),
      webkitOnly: sortedStrings(d.webkitOnly),
    };
  }

  const breakpointConditionDrift = {};
  for (const method of Object.keys(report.breakpointConditionDrift).sort()) {
    breakpointConditionDrift[method] = { ...report.breakpointConditionDrift[method] };
  }

  const bridgeMappings = {};
  for (const key of Object.keys(report.scopeTypeDiff.bridgeMappings).sort()) {
    bridgeMappings[key] = report.scopeTypeDiff.bridgeMappings[key];
  }

  return {
    cdpVersion: report.cdpVersion,
    relayCount: report.relayCount,
    relayCoverage: {
      both: sortedStrings(report.relayCoverage.both),
      cdpOnly: sortedStrings(report.relayCoverage.cdpOnly),
      webkitOnly: sortedStrings(report.relayCoverage.webkitOnly),
      neither: sortedStrings(report.relayCoverage.neither),
    },
    parameterDrifts,
    returnDrifts,
    breakpointConditionDrift,
    rewrites: { ...report.rewrites },
    scopeTypeDiff: {
      cdpOnly: sortedStrings(report.scopeTypeDiff.cdpOnly),
      webkitOnly: sortedStrings(report.scopeTypeDiff.webkitOnly),
      bridgeMappings,
      unmappedWebKitOnly: sortedStrings(report.scopeTypeDiff.unmappedWebKitOnly),
    },
    pauseReasonDiff: {
      cdpOnly: sortedStrings(report.pauseReasonDiff.cdpOnly),
      webkitOnly: sortedStrings(report.pauseReasonDiff.webkitOnly),
    },
    callFrameDiff: {
      cdpOnly: sortedStrings(report.callFrameDiff.cdpOnly),
      webkitOnly: sortedStrings(report.callFrameDiff.webkitOnly),
    },
    executionContextEvent: { ...report.executionContextEvent },
  };
}

function diffBaselineValues(expected, actual, keyPath, diffs) {
  if (Array.isArray(expected) && Array.isArray(actual)) {
    const expSet = new Set(expected);
    const actSet = new Set(actual);
    const added = [...actSet].filter((x) => !expSet.has(x));
    const removed = [...expSet].filter((x) => !actSet.has(x));
    if (added.length > 0) diffs.push(`${keyPath}: unexpected addition(s): ${added.join(", ")}`);
    if (removed.length > 0) diffs.push(`${keyPath}: removed from baseline: ${removed.join(", ")}`);
    return;
  }
  if (isPlainObject(expected) && isPlainObject(actual)) {
    const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
    for (const k of [...keys].sort()) {
      const nextPath = keyPath ? `${keyPath}.${k}` : k;
      if (!Object.prototype.hasOwnProperty.call(expected, k)) {
        diffs.push(`${nextPath}: unexpected key (value: ${JSON.stringify(actual[k])})`);
      } else if (!Object.prototype.hasOwnProperty.call(actual, k)) {
        diffs.push(`${nextPath}: missing key expected by baseline`);
      } else {
        diffBaselineValues(expected[k], actual[k], nextPath, diffs);
      }
    }
    return;
  }
  if (expected !== actual) {
    diffs.push(`${keyPath}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

export function compareMappingToBaseline(report, baseline) {
  const actual = normalizeReportForBaseline(report);
  const expected = {};
  for (const key of Object.keys(actual)) {
    if (Object.prototype.hasOwnProperty.call(baseline, key)) {
      expected[key] = baseline[key];
    }
  }
  const diffs = [];
  diffBaselineValues(expected, actual, "", diffs);
  return { ok: diffs.length === 0, diffs };
}

function runValidateTrace(traceFile, { strict = false } = {}) {
  const jsProtocol = loadJson(path.join(UPSTREAM_DIR, "js_protocol.json"));
  const validator = createValidator(jsProtocol);
  const content = fs.readFileSync(traceFile, "utf8");
  const lines = content.split(/\r?\n/);

  let total = 0;
  let ignored = 0;
  let errorCount = 0;
  let warningCount = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    total += 1;
    let parsed;
    try {
      parsed = parseTraceLine(trimmed, i + 1);
    } catch (err) {
      errorCount += 1;
      console.error(`[line ${i + 1}] PARSE ERROR: ${err.message}`);
      continue;
    }

    const res = validateMessage(validator, parsed.direction, parsed.msg, {
      method: parsed.methodHint,
      strict,
    });
    if (res.ignored && res.valid) {
      ignored += 1;
      continue;
    }
    if (res.warnings.length > 0) {
      warningCount += res.warnings.length;
      for (const w of res.warnings) {
        console.warn(`[line ${i + 1}] WARN (${parsed.direction} ${res.method || "?"}): ${w}`);
      }
    }
    if (!res.valid) {
      errorCount += res.errors.length || 1;
      for (const e of res.errors) {
        console.error(`[line ${i + 1}] ERROR (${parsed.direction} ${res.method || "?"}): ${e}`);
      }
    }
  }

  console.log(
    `Trace validation summary: ${total} messages, ${ignored} ignored (bridge-local), ${errorCount} errors, ${warningCount} warnings`,
  );
  return errorCount === 0 ? 0 : 1;
}

function main(argv) {
  const checkMapping = argv.includes("--check-mapping");
  const strictMapping = argv.includes("--strict-mapping");
  if (checkMapping || strictMapping) {
    let report;
    try {
      const jsProtocol = loadJson(path.join(UPSTREAM_DIR, "js_protocol.json"));
      const webkitDomains = loadWebKitDomains(WEBKIT_CACHE_DIR);
      const zigSource = fs.readFileSync(CDP_PROTOCOL_ZIG, "utf8");
      const deliverySource = fs.existsSync(CDP_DELIVERY_ZIG)
        ? fs.readFileSync(CDP_DELIVERY_ZIG, "utf8")
        : "";
      report = analyzeMapping(jsProtocol, webkitDomains, zigSource, deliverySource);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return 1;
    }

    if (checkMapping) {
      console.log(formatMappingReport(report));
    }

    if (strictMapping) {
      if (!fs.existsSync(DEFAULT_MAPPING_BASELINE_PATH)) {
        console.error(`Missing mapping baseline file: ${DEFAULT_MAPPING_BASELINE_PATH}`);
        return 1;
      }
      const baseline = loadJson(DEFAULT_MAPPING_BASELINE_PATH);
      const check = compareMappingToBaseline(report, baseline);
      if (!check.ok) {
        console.error(
          `Strict mapping check FAILED (${check.diffs.length} drift difference(s) vs ${path.relative(REPO_ROOT, DEFAULT_MAPPING_BASELINE_PATH)}):`,
        );
        for (const d of check.diffs) {
          console.error(`  - ${d}`);
        }
        return 1;
      }
      console.log(
        `Strict mapping check PASSED (matches ${path.relative(REPO_ROOT, DEFAULT_MAPPING_BASELINE_PATH)})`,
      );
    }
    return 0;
  }

  const traceIdx = argv.indexOf("--validate-trace");
  if (traceIdx !== -1) {
    const traceFile = argv[traceIdx + 1];
    if (!traceFile) {
      console.error("Error: --validate-trace requires a JSONL file path");
      return 2;
    }
    const strict = argv.includes("--strict");
    return runValidateTrace(path.resolve(traceFile), { strict });
  }

  console.error("Usage:");
  console.error("  node scripts/validate-protocol.mjs --check-mapping [--strict-mapping]");
  console.error("  node scripts/validate-protocol.mjs --strict-mapping");
  console.error("  node scripts/validate-protocol.mjs --validate-trace <jsonl-file> [--strict]");
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
