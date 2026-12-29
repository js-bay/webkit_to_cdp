# Protocol Mapping and Limits

## Forwarded domains

- `Runtime`: `enable`, `disable`, `evaluate`, `callFunctionOn`, `getProperties`, `releaseObject`, `releaseObjectGroup`, `discardConsoleEntries`, `getIsolateId`.
- `Debugger`: `enable`, `disable`, `setBreakpointsActive`, `setBreakpointByUrl`, `setBreakpoint`, `removeBreakpoint`, `continueToLocation`, `pause`, `resume`, `stepOver`, `stepInto`, `stepOut`, `setPauseOnExceptions`, `evaluateOnCallFrame`, `getScriptSource`, `getPossibleBreakpoints`, `searchInContent`, `setAsyncCallStackDepth` (translated to `setAsyncStackTraceDepth`, `maxDepth` -> `depth`), `setAsyncStackTraceDepth`, `setInstrumentationBreakpoint`, `setBreakpointOnFunctionCall`.
- `Bridge.detach`: bridge-local command accepting no parameters; sends the relay close notification before replying, marks the session detached, clears pending session state, and stops forwarding late events/replies to that session.

Enable/disable commands for other domains return an empty result so general-purpose CDP frontends can finish their handshake. Unsupported methods return JSON-RPC error `-32601`.

## Translation rules

The bridge bridges concrete mismatches between WebKit Inspector and CDP:

- Adds `debuggerId` (default `"webkit-to-cdp"`) to `Debugger.enable` replies when omitted.
- Populates `url` on paused call frames from recorded `Debugger.scriptParsed` events.
- Maps scope types: `nestedLexical` -> `block`, `globalLexicalEnvironment` -> `script`, and the innermost `closure` -> `local`.
- Rewrites `Runtime.getProperties` reply field `properties` -> `result`.
- Converts `wasThrown` evaluation replies into CDP `exceptionDetails` and attaches `executionContextId: 1` for `Runtime.evaluate`.
- Translates `silent: true` on `Runtime.evaluate`, `Runtime.callFunctionOn`, and `Debugger.evaluateOnCallFrame` to `doNotPauseOnExceptionsAndMuteConsole: true`.
- Rewrites top-level frame `functionName` from `"global code"` to `""`.
- Sends `Debugger.setBreakpointsActive` and `Debugger.setPauseOnDebuggerStatements` after `Debugger.enable`.
- Emits one synthetic `Runtime.executionContextCreated` (`id: 1`, `name: "jsc"`, `uniqueId: "jsc-context-1"`) after `Runtime.enable`, dropping `contextId`/`uniqueContextId` from forwarded requests.
- Replays URL breakpoints set before their matching script arrives, keeping the first client-facing breakpoint id and translating relay aliases in pause/resolution/removal paths.
- Uses a `Debugger.resumed` notification to satisfy the oldest outstanding resume/step/continue request when the relay omits a direct command reply; late duplicate replies are dropped.
- Normalizes step-out pauses returning to the end of the outermost statement to report the calling statement.

## Budgets and timeout behavior

- Aggregate URL breakpoint removal returns an explicit CDP error if the relay does not confirm every instance within `--request-timeout-ms` (default `15000` ms). Timed-out relay request ids are discarded so late replies cannot double-answer; retry requires a confirmed `Debugger.disable` or session disconnect.
- URL breakpoint state and deferred breakpoint events share a 4 MiB estimated retained-state budget. Exceeding it rejects new breakpoints or triggers a recovery `Debugger.resume` (waiting up to 5 seconds for confirmation).
- Script metadata keeps at most 1024 entries and has a separate 4 MiB estimated retained-state budget. Evicted script ids may return `Unknown scriptId` on `Debugger.getScriptSource`.

## Known JSC target fidelity differences

- Stepping out of a JavaScript callback invoked from native code resumes execution instead of pausing in the JS caller.
- `Debugger.pause` arms a pause for the next JavaScript statement; idle native targets do not pause until JS runs again.
- Breakpoints are statement-granular; two locations resolving to the same statement collapse into one.
- Console API calls go to the host console client, not the relay, unless the host forwards them to the Web Inspector console client.
- Block-scoped bindings appear in a separate `block` scope rather than being merged into `local`.
- `Debugger.setBlackboxPatterns` replaces the confirmed set of URL patterns. The bridge sends `Debugger.setShouldBlackboxURL` for each removal and addition with `caseSensitive: true` and `isRegex: true`. An empty list clears the set. The bridge waits for all replies, keeps successful changes, and returns the first error. It accepts up to 256 patterns of 4096 UTF-8 bytes each. Concurrent updates return `-32000`. WebKit has no separate flag for anonymous scripts, so `skipAnonymous: true` returns `-32601`.
- Under `Debugger.setPauseOnExceptions({ state: "uncaught" })`, JSC treats a direct throw from `Runtime.evaluate` as handled by the evaluator (`wasThrown: true`) rather than pausing (use `state: "all"` to pause inside `Runtime.evaluate`).
- `Runtime.evaluate` includes a synthetic `executionContextId: 1` field for compatibility with clients expecting it; this field is not part of CDP 1.3 `Runtime.evaluate.returns` and emits a non-strict warning under schema validation.
- `Debugger.scriptParsed` normalizes `executionContextId` to `1` and fills missing `hash` and `buildId` with `""`. WebKit omits both the script source and its hash. Fetching every source with `Debugger.getScriptSource` would increase relay traffic and memory use. Waiting for those replies could let `Debugger.paused` or `Debugger.breakpointResolved` arrive before `Debugger.scriptParsed`.
- `Runtime.getProperties` (both normal and merged-scope paths) defaults missing descriptor booleans (`enumerable: false`, `configurable: false`).
- `Debugger.setAsyncCallStackDepth` is translated to WebKit's `Debugger.setAsyncStackTraceDepth` (`maxDepth` -> `depth`).
- WebKit `Scope.type: "functionName"` maps to `"closure"`, and WebKit-only `paused.reason` values map to `"EventListener"` (`Listener`), `"instrumentation"` (`FunctionCall`), or `"other"`.
