#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import {
  CdpClient,
  DEFAULT_SCHEMA_VALIDATOR_PATH,
  createV8Shim,
  getWebSocketDebuggerUrl,
  loadSchemaValidator,
  normalizeBaseUrl,
} from "./cdp-client.mjs";
import { CONTRACT_TESTS } from "./contracts.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SKIPS_PATH = path.join(__dirname, "skips.json");
export const DEFAULT_PROVENANCE_PATH = path.join(__dirname, "PROVENANCE.json");

function extractJsonErrorAfterPrefix(logs, prefix) {
  const joined = logs.join("\n");
  const idx = joined.indexOf(prefix);
  if (idx === -1) {
    throw new Error(`Missing expected log prefix: ${JSON.stringify(prefix)}`);
  }
  const rest = joined.slice(idx + prefix.length).trimStart();
  if (!rest.startsWith("{")) {
    throw new Error(
      `Expected JSON error object after ${JSON.stringify(prefix)}, got: ${rest.slice(0, 80)}`,
    );
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < rest.length; i += 1) {
    const ch = rest[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return JSON.parse(rest.slice(0, i + 1));
      }
    }
  }
  throw new Error(`Unterminated JSON error object after ${JSON.stringify(prefix)}`);
}

export const V8_TEST_ASSERTIONS = {
  "v8/debugger/basic-round-trip.js": ({ logs }) => {
    assert.ok(
      logs.includes("evaluate result: 3"),
      `Expected "evaluate result: 3", got logs: ${JSON.stringify(logs)}`,
    );
    assert.ok(
      logs.includes("f() result: 2"),
      `Expected "f() result: 2", got logs: ${JSON.stringify(logs)}`,
    );
  },
  "v8/debugger/break-on-debugger-stmt.js": ({ logs, pauseCount }) => {
    assert.ok(
      logs.includes("initial breakEventCount: 0"),
      `Expected "initial breakEventCount: 0", got logs: ${JSON.stringify(logs)}`,
    );
    assert.ok(
      logs.includes("final breakEventCount: 6"),
      `Expected "final breakEventCount: 6", got logs: ${JSON.stringify(logs)}`,
    );
    assert.equal(pauseCount, 6, `Expected 6 Debugger.paused events, got ${pauseCount}`);
  },
  "v8/debugger/call-frame-url.js": ({ logs, pauseCount }) => {
    assert.ok(pauseCount >= 1, `Expected at least 1 Debugger.paused event, got ${pauseCount}`);
    const joined = logs.join("\n");
    const urls = [...joined.matchAll(/url\s*:\s*"([^"]*)"/g)].map((m) => m[1]);
    assert.ok(urls.length >= 4, `Expected >= 4 call frame URLs, got ${JSON.stringify(urls)}`);
    const sourceUrlIdx = urls.indexOf("source-url.js");
    const testJsIdx = urls.indexOf("test.js");
    const exprJsIdx = urls.indexOf("expr.js");
    assert.ok(sourceUrlIdx >= 1, `Expected source-url.js below foo1 frame, got ${JSON.stringify(urls)}`);
    assert.ok(testJsIdx > sourceUrlIdx, `Expected test.js after source-url.js, got ${JSON.stringify(urls)}`);
    assert.ok(exprJsIdx > testJsIdx, `Expected expr.js after test.js, got ${JSON.stringify(urls)}`);
  },
  "v8/debugger/remove-breakpoint-at-breakpoint.js": ({ logs, pauseCount }) => {
    assert.ok(
      logs.some((l) => /^Source location: test\.js:\d+:\d+$/.test(l)),
      `Expected paused Source location in test.js, got logs: ${JSON.stringify(logs)}`,
    );
    assert.ok(
      logs.includes("call finished without pause"),
      `Expected "call finished without pause", got logs: ${JSON.stringify(logs)}`,
    );
    assert.equal(pauseCount, 1, `Expected exactly 1 Debugger.paused event, got ${pauseCount}`);
  },
  "v8/debugger/set-breakpoint-before-enabling.js": ({ logs }) => {
    for (const prefix of [
      "setBreakpointByUrl error:",
      "setBreakpoint error:",
      "setBreakpointOnFunctionCall error:",
    ]) {
      const errObj = extractJsonErrorAfterPrefix(logs, prefix);
      assert.equal(
        Number.isInteger(errObj.code),
        true,
        `${prefix} expected integer code, got ${JSON.stringify(errObj)}`,
      );
      assert.ok(
        typeof errObj.message === "string" && errObj.message.length > 0,
        `${prefix} expected non-empty error message, got ${JSON.stringify(errObj)}`,
      );
    }
  },
  "v8/runtime/evaluate-empty-stack.js": ({ logs }) => {
    const joined = logs.join("\n");
    assert.match(joined, /type\s*:\s*"string"/, `Expected string result type, got: ${joined}`);
    assert.match(
      joined,
      /value\s*:\s*"snape kills dumbledore"/,
      `Expected computed string "snape kills dumbledore", got: ${joined}`,
    );
    assert.equal(
      joined.includes("exceptionDetails"),
      false,
      `Expected no exceptionDetails, got: ${joined}`,
    );
  },
  "v8/runtime/evaluate-unserializable.js": ({ logs }) => {
    const parseFormattedObject = (text) => {
      const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
      assert.equal(lines[0], "{", `Expected formatted object start, got: ${text}`);
      const root = {};
      const stack = [root];
      for (let i = 1; i < lines.length; i += 1) {
        const line = lines[i];
        if (line === "}") {
          stack.pop();
          continue;
        }
        const match = /^([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(line);
        assert.ok(match, `Unexpected formatted log line ${JSON.stringify(line)} in:\n${text}`);
        const [, key, rawVal] = match;
        const target = stack[stack.length - 1];
        if (rawVal === "{") {
          const child = {};
          target[key] = child;
          stack.push(child);
        } else if (rawVal === "{}") {
          target[key] = {};
        } else if (rawVal === "[]") {
          target[key] = [];
        } else {
          target[key] = JSON.parse(rawVal);
        }
      }
      assert.equal(stack.length, 0, `Unterminated formatted object:\n${text}`);
      return root;
    };

    const expected = [
      ["-0", "number"],
      ["NaN", "number"],
      ["Infinity", "number"],
      ["-Infinity", "number"],
      ["1n", "bigint"],
    ];
    for (const [expr, expectedType] of expected) {
      const idx = logs.indexOf(expr);
      assert.notEqual(idx, -1, `Missing expression log ${JSON.stringify(expr)}`);
      assert.ok(idx + 1 < logs.length, `Missing reply log after ${JSON.stringify(expr)}`);
      const reply = parseFormattedObject(logs[idx + 1]);
      assert.equal(reply.error, undefined, `${expr} returned error: ${logs[idx + 1]}`);
      assert.equal(
        reply.result?.exceptionDetails,
        undefined,
        `${expr} unexpectedly set exceptionDetails: ${logs[idx + 1]}`,
      );
      const remote = reply.result?.result;
      assert.ok(remote && typeof remote === "object", `${expr} missing result.result: ${logs[idx + 1]}`);
      assert.equal(remote.type, expectedType, `${expr} expected type ${expectedType}, got ${remote.type}`);
      assert.equal(
        remote.unserializableValue,
        expr,
        `${expr} expected unserializableValue ${JSON.stringify(expr)}, got ${JSON.stringify(remote.unserializableValue)}`,
      );
      assert.equal(
        Object.hasOwn(remote, "value"),
        false,
        `${expr} must omit value when unserializableValue is set: ${logs[idx + 1]}`,
      );
    }
  },
};

export function loadSkipManifest(skipsPath = DEFAULT_SKIPS_PATH) {
  if (!skipsPath) {
    return new Map();
  }
  if (!fs.existsSync(skipsPath)) {
    throw new Error(`Skip manifest not found: ${skipsPath}`);
  }
  const parsed = JSON.parse(fs.readFileSync(skipsPath, "utf8"));
  let entries;
  if (Array.isArray(parsed)) {
    entries = parsed;
  } else if (parsed && typeof parsed === "object" && Array.isArray(parsed.skips)) {
    entries = parsed.skips;
  } else {
    throw new Error(`Invalid skip manifest format in ${skipsPath}: expected array or { skips: [...] }`);
  }
  const map = new Map();
  for (const item of entries) {
    if (typeof item === "string" && item.trim().length > 0) {
      map.set(item.trim(), "listed in skip manifest");
    } else if (item && typeof item === "object" && typeof item.name === "string" && item.name.trim().length > 0) {
      const reason = typeof item.reason === "string" ? item.reason : "listed in skip manifest";
      map.set(item.name.trim(), reason);
    } else {
      throw new Error(`Invalid skip entry in ${skipsPath}: ${JSON.stringify(item)}`);
    }
  }
  return map;
}

export function discoverV8Tests(rootDir = __dirname) {
  const provPath = path.join(rootDir, "PROVENANCE.json");
  if (fs.existsSync(provPath)) {
    const prov = JSON.parse(fs.readFileSync(provPath, "utf8"));
    return (prov.upstreamSuites ?? [])
      .filter((entry) => fs.existsSync(path.join(rootDir, entry.path)))
      .map((entry) => ({
        name: entry.path,
        filePath: path.join(rootDir, entry.path),
        commit: entry.commit,
        url: entry.url,
      }));
  }
  return [];
}

function validateSkipManifest(manifestSkips, fullCatalogNames, skipsPath) {
  const stale = [];
  for (const name of manifestSkips.keys()) {
    if (!fullCatalogNames.has(name)) {
      stale.push(name);
    }
  }
  if (stale.length > 0) {
    throw new Error(
      `Stale skip entry/entries in ${skipsPath} not matching any known test: ${stale.join(", ")}`,
    );
  }
}

async function runSingleV8Test(testDef, ctx) {
  const source = fs.readFileSync(testDef.filePath, "utf8");
  const wsUrl = await getWebSocketDebuggerUrl(ctx.baseUrl, ctx.timeoutMs);
  const client = await CdpClient.connect(wsUrl, {
    validator: ctx.validator,
    defaultTimeoutMs: ctx.timeoutMs,
    forceRaw: ctx.forceRaw ?? false,
  });
  let pauseCount = 0;
  const offPaused = client.on("Debugger.paused", () => {
    pauseCount += 1;
  });
  const { Protocol, InspectorTest } = createV8Shim(client, { timeoutMs: ctx.timeoutMs });
  try {
    const sandbox = {
      Protocol,
      InspectorTest,
      console,
      setTimeout,
      clearTimeout,
      Promise,
      JSON,
      Object,
      Array,
      Map,
      Set,
      Error,
      RegExp,
      Number,
      String,
      Boolean,
      Math,
    };
    const script = new vm.Script(source, { filename: testDef.filePath });
    script.runInNewContext(sandbox);

    let timer;
    await Promise.race([
      InspectorTest.waitForComplete(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out after ${ctx.timeoutMs}ms waiting for InspectorTest.completeTest()`));
        }, ctx.timeoutMs);
      }),
    ]).finally(() => clearTimeout(timer));

    const outcome = {
      logs: InspectorTest.logs.slice(),
      pauseCount,
      schemaErrors: client.takeSchemaErrors(),
    };
    if (outcome.schemaErrors.length > 0) {
      ctx.recordSchemaErrors(outcome.schemaErrors);
    }

    const assertion = V8_TEST_ASSERTIONS[testDef.name];
    if (assertion) {
      assertion(outcome);
    }
    return outcome;
  } finally {
    offPaused();
    InspectorTest.dispose();
    client.close({ quiet: true });
    await client.waitForClose(500).catch(() => {});
  }
}

export function parseCliArgs(argv) {
  const opts = {
    port: 9229,
    url: undefined,
    validateSchema: false,
    schemaValidatorPath: DEFAULT_SCHEMA_VALIDATOR_PATH,
    skipsPath: DEFAULT_SKIPS_PATH,
    cliSkips: [],
    suite: "all",
    filter: "",
    timeoutMs: 5000,
    json: false,
    list: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === "--port") opts.port = Number(next());
    else if (arg === "--url") opts.url = next();
    else if (arg === "--validate-schema") opts.validateSchema = true;
    else if (arg === "--validator") opts.schemaValidatorPath = path.resolve(next());
    else if (arg === "--skips") opts.skipsPath = path.resolve(next());
    else if (arg === "--no-skips") opts.skipsPath = "";
    else if (arg === "--skip") {
      for (const s of next().split(",")) {
        const trimmed = s.trim();
        if (trimmed) opts.cliSkips.push(trimmed);
      }
    } else if (arg === "--suite") opts.suite = next();
    else if (arg === "--filter") opts.filter = next();
    else if (arg === "--timeout-ms") opts.timeoutMs = Number(next());
    else if (arg === "--json") opts.json = true;
    else if (arg === "--list") opts.list = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

export async function runConformance(opts = {}) {
  const baseUrl = normalizeBaseUrl({ port: opts.port, url: opts.url });
  const timeoutMs = Number(opts.timeoutMs ?? 5000);
  const suite = opts.suite ?? "all";
  const filter = opts.filter ?? "";
  const skipsPath = opts.skipsPath === undefined ? DEFAULT_SKIPS_PATH : opts.skipsPath;
  const manifestSkips = loadSkipManifest(skipsPath);

  const rootDir = opts.rootDir ?? __dirname;
  const allContractTests = CONTRACT_TESTS.map((t) => ({ kind: "contract", name: t.name, run: t.run }));
  const allV8Tests = discoverV8Tests(rootDir).map((t) => ({ kind: "v8", name: t.name, def: t }));
  const fullCatalogNames = new Set([
    ...allContractTests.map((t) => t.name),
    ...allV8Tests.map((t) => t.name),
  ]);
  validateSkipManifest(manifestSkips, fullCatalogNames, skipsPath);

  const skips = new Map(manifestSkips);
  for (const name of opts.cliSkips ?? []) {
    skips.set(name, "skipped via --skip flag");
  }

  let validator = {
    available: false,
    path: opts.schemaValidatorPath ?? DEFAULT_SCHEMA_VALIDATOR_PATH,
    reason: "schema validation disabled",
    validate: () => ({ ok: true, errors: [] }),
  };
  if (opts.validateSchema) {
    validator = await loadSchemaValidator(validator.path);
    if (!validator.available) {
      throw new Error(
        `Schema validator required (--validate-schema) but failed to load from ${validator.path}: ${validator.reason}`,
      );
    }
  }

  const tests = [];
  if (suite === "all" || suite === "contract") {
    tests.push(...allContractTests);
  }
  if (suite === "all" || suite === "v8") {
    tests.push(...allV8Tests);
  }

  const selected = filter ? tests.filter((t) => t.name.includes(filter)) : tests;
  if (selected.length === 0) {
    throw new Error(`No conformance tests matched (suite=${suite}, filter=${JSON.stringify(filter)})`);
  }

  const results = [];
  const allSchemaErrors = [];

  for (const test of selected) {
    if (skips.has(test.name)) {
      results.push({
        name: test.name,
        kind: test.kind,
        status: "skipped",
        reason: skips.get(test.name),
        durationMs: 0,
      });
      continue;
    }

    const started = Date.now();
    const testSchemaErrors = [];
    const ctx = {
      baseUrl,
      timeoutMs,
      validator,
      forceRaw: opts.forceRaw ?? false,
      recordSchemaErrors(errs) {
        testSchemaErrors.push(...errs);
        allSchemaErrors.push(...errs.map((e) => ({ test: test.name, ...e })));
      },
    };
    try {
      let logs = [];
      if (test.kind === "contract") {
        await test.run(ctx);
      } else {
        const outcome = await runSingleV8Test(test.def, ctx);
        logs = outcome.logs;
      }
      if (testSchemaErrors.length > 0) {
        results.push({
          name: test.name,
          kind: test.kind,
          status: "failed",
          error: `Schema validation failed (${testSchemaErrors.length} error(s)): ${testSchemaErrors[0].errors.join("; ")}`,
          schemaErrors: testSchemaErrors,
          logs,
          durationMs: Date.now() - started,
        });
      } else {
        results.push({
          name: test.name,
          kind: test.kind,
          status: "passed",
          logs,
          durationMs: Date.now() - started,
        });
      }
    } catch (err) {
      results.push({
        name: test.name,
        kind: test.kind,
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
        schemaErrors: testSchemaErrors,
        durationMs: Date.now() - started,
      });
    }
  }

  const passed = results.filter((r) => r.status === "passed").length;
  const failed = results.filter((r) => r.status === "failed").length;
  const skipped = results.filter((r) => r.status === "skipped").length;
  const ran = passed + failed;

  const summary = {
    baseUrl,
    suite,
    total: results.length,
    ran,
    passed,
    failed,
    skipped,
    schemaValidated: Boolean(validator.available),
    schemaErrorCount: allSchemaErrors.length,
    results,
  };
  return summary;
}

function printUsage() {
  console.log(`Usage: node tests/conformance/run-conformance.mjs [options]

Options:
  --port <port>          Loopback CDP port (default: 9229)
  --url <http://...>     Full HTTP discovery origin URL (overrides --port)
  --validate-schema      Require scripts/validate-protocol.mjs and validate all frames
  --validator <path>     Custom schema validator module path
  --skips <path>         Path to skip manifest JSON (default: tests/conformance/skips.json)
  --no-skips             Ignore skips.json
  --skip <name[,name]>   Skip named test(s) (repeatable)
  --suite <all|contract|v8>  Select suite (default: all)
  --filter <substr>      Run only tests whose name contains substring
  --timeout-ms <ms>      Per-command / per-test timeout (default: 5000)
  --json                 Print machine-readable JSON summary
  --list                 List discovered tests and exit
`);
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }
  if (opts.list) {
    const manifestSkips = loadSkipManifest(opts.skipsPath);
    const v8Tests = discoverV8Tests();
    const fullCatalogNames = new Set([
      ...CONTRACT_TESTS.map((c) => c.name),
      ...v8Tests.map((v) => v.name),
    ]);
    validateSkipManifest(manifestSkips, fullCatalogNames, opts.skipsPath);
    for (const c of CONTRACT_TESTS) {
      console.log(`contract  ${c.name}${manifestSkips.has(c.name) ? ` [skip: ${manifestSkips.get(c.name)}]` : ""}`);
    }
    for (const v of v8Tests) {
      console.log(`v8        ${v.name}${manifestSkips.has(v.name) ? ` [skip: ${manifestSkips.get(v.name)}]` : ""}`);
    }
    return;
  }

  const summary = await runConformance(opts);
  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    for (const r of summary.results) {
      const badge = r.status === "passed" ? "PASS" : r.status === "skipped" ? "SKIP" : "FAIL";
      const detail =
        r.status === "skipped" ? ` (${r.reason})` : r.status === "failed" ? ` — ${r.error}` : "";
      console.log(`[${badge}] ${r.name} (${r.durationMs}ms)${detail}`);
    }
    console.log(
      `\nSummary: ${summary.passed} passed, ${summary.failed} failed, ${summary.skipped} skipped (total ${summary.total}, ran ${summary.ran}, schema=${summary.schemaValidated ? "on" : "off"})`,
    );
  }
  if (summary.ran === 0) {
    console.error(`Error: 0 tests executed (matched ${summary.total}, all skipped)`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = summary.failed > 0 ? 1 : 0;
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  });
}
