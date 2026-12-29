# webkit_to_cdp

Bidirectional WebKit Inspector Relay to Chrome DevTools Protocol (CDP) bridge for JavaScriptCore targets, written in pure Zig (`0.17.0`) on top of `cdp_transport`.

It runs outside the inspected process: the target only needs to enable the system JSC remote inspector (for example, `JSGlobalContextSetInspectable`). No debugger code is linked into the host application, and Safari Web Inspector keeps working against the same target.

## Architecture

The package exposes both a standalone CLI (`webkit-to-cdp`) and a reusable Zig library module (`webkit_to_cdp`) with three decoupled layers:

- `plist`: pure binary plist encoder and decoder (zero I/O, zero platform APIs).
- `wir`: WebKit Inspector Relay client and strict target discovery over Unix domain sockets (`RWI_LISTEN_SOCKET`) or TCP forwarders (`tcp://host:port`).
- `cdp`: stateful bidirectional WebKit Inspector <-> CDP translator over pluggable `Relay` and `Frontend` interfaces, backed in production by `cdp_transport`.

No private Apple frameworks or XPC entitlements are linked.

## Platform support

- **iOS Simulator**: supported via the `RWI_LISTEN_SOCKET` reported by `com.apple.webinspectord`.
- **iOS device**: supported through a host forwarder that exposes the lockdown service `com.apple.webinspector` (or `com.apple.webinspector.shim.remote`) on a loopback TCP port, passed via `--socket tcp://host:port`. The inspected app must run in the foreground on an unlocked device.
- **macOS relay**: unavailable through this transport. macOS `webinspectord` publishes only mach XPC endpoints and interrupts third-party clients that lack Apple's private Web Inspector entitlements. Use Safari Web Inspector on macOS.
- **iOS 26.5 Simulator (23F77)**: system JavaScriptCore can terminate with `SIGTRAP` in `Inspector::JSGlobalObjectInspectorController` during context or VM teardown after an inspector frontend connects and detaches.

## CLI usage

```sh
zig build
zig-out/bin/webkit-to-cdp --socket "$RWI_LISTEN_SOCKET"
```

Common flags:

- `--socket <path>`: relay socket path or `tcp://host:port`.
- `--application <name>`: relay application name (defaults to the newest process reporting a JavaScript target).
- `--target <title>`: JavaScript target title (defaults to the first target).
- `--strict-target`: require both `--application` and `--target` and match exactly one JavaScript target.
- `--discover-only`: run strict discovery without registering a frontend; prints `discovery: found|no_target|ambiguous|error|timeout` and exits `0/2/3/4/5`.
- `--discovery-timeout-ms <ms>`: discovery deadline (`1..60000`, default `10000`).
- `--request-timeout-ms <ms>`: aggregate URL breakpoint removal deadline (default `15000`).
- `--port <port>`: loopback CDP port (`0` selects an ephemeral port, default `9229`).
- `--probe`: attach, send `Runtime.enable`, print relay traffic, and exit.
- `--trace`: dump relay frames on stderr.
- `--wir-diagnostics`: log WIR selectors, phases, and elapsed times without payloads.

The bridge prints the discovery endpoint on stdout (for example, `http://127.0.0.1:9229/json/list`). One target and one active CDP client are served per bridge process.

See [docs/protocol-mapping.md](docs/protocol-mapping.md) for the exact command translation rules, budgets, and known JSC fidelity differences.

## Library usage

```zig
const bridge = @import("webkit_to_cdp");
// Pure binary plist codec:
//   bridge.plist
// WebKit Inspector Relay client & discovery:
//   bridge.wir
// Bidirectional WebKit Inspector <-> CDP translator:
//   bridge.cdp.Bridge
```

`build.zig.zon` pins `cdp_transport` to `git+https://github.com/js-bay/cdp_transport.git#v0.1.1`.

## Build and test

```sh
zig build test --summary all
zig build test-fmt
zig build check-tests
```

`zig build test` exercises the binary plist codec, relay UUID/discovery/client paths, and the full CDP translation state machine (breakpoint replay, aggregate URL removal timeouts, state budgets, deferred event ordering, disable races, pause OOM recovery, session lifecycle, and `Bridge.detach`) using a scripted relay and recording frontend.

### Fuzz seed tests

```sh
zig build fuzz --summary all
```

`zig build fuzz` runs the `fuzz ` filtered seed tests inside `src/root.zig`. CI runs this seed pass on `ubuntu-latest`.

### Formal model checking and TLA+/ITF trace replay (`state_tcas`)

`state_tcas` is declared as a lazy dependency in `build.zig.zon` (`git+https://github.com/lbb00/state_tcas.git#v0.3.1`), so normal consumers never fetch it unless `-Dstate-tcas=true` is passed:

```sh
zig build test-state-tcas -Dstate-tcas=true --summary all
```

The harness in [src/state_tcas_bridge_harness.zig](src/state_tcas_bridge_harness.zig) drives the real `cdp.Bridge` with bounded `state_tcas.explore.dfsKeyed` exploration and `state_tcas.tla` declaration locking / ITF trace replay over:

- [formal/webkit_to_cdp_bridge_model.tla](formal/webkit_to_cdp_bridge_model.tla): locked action, state, and bound declarations.
- [formal/webkit_to_cdp_bridge_spec.tla](formal/webkit_to_cdp_bridge_spec.tla): transition specification for single active session, `UrlBreakpoint` replay, timed-out aggregate removal (`cleanup_failed`), confirmed `Debugger.disable`, explicit `Bridge.detach` idempotency, late relay suppression, and socket close.
- [formal/webkit_to_cdp_bridge.cfg](formal/webkit_to_cdp_bridge.cfg): TLC invariant configuration.
- [formal/positive_bridge_lifecycle_trace.json](formal/positive_bridge_lifecycle_trace.json): full positive lifecycle trace covering every modeled action.
- [formal/negative_detached_forward_trace.json](formal/negative_detached_forward_trace.json): negative counterexample trace confirming detached sessions reject normal commands.

Linux CI runs the pure-Zig `state_tcas` exploration, declaration lock, syntax check, and ITF trace replay. It also verifies the SHA-256 checksum of `tla2tools.jar` from `tlaplus/tlaplus` v1.8.0 and runs TLC on `formal/webkit_to_cdp_bridge_spec.tla` with `formal/webkit_to_cdp_bridge.cfg`. The project does not use Lean 4 proofs.

### Live iOS Simulator conformance

[.github/workflows/simulator-conformance.yml](.github/workflows/simulator-conformance.yml) provides a manual (`workflow_dispatch`) and weekly scheduled workflow on `macos-latest` that probes for a booted iOS Simulator exposing `RWI_LISTEN_SOCKET` (or an explicit `rwi_socket` input), launches `webkit-to-cdp` on port `9333` (configurable), and runs:

```sh
node tests/conformance/run-conformance.mjs --port 9333 --validate-schema
```

If no booted Simulator and `RWI_LISTEN_SOCKET` are available on the runner, the workflow skips cleanly and records setup instructions in the job summary.

## License

MIT — see [LICENSE](LICENSE).
