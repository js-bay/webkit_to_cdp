# Repository Guidelines

- Keep this package independent of any specific JavaScript host runtime or private Apple frameworks.
- Preserve the clean three-layer boundary: `plist` (pure codec), `wir` (WebKit Inspector Relay client and discovery), and `cdp` (bidirectional protocol translator over pluggable `Relay` and `Frontend` interfaces).
- Reuse `cdp_transport` and its `wake_loop` module instance rather than vendoring duplicate copies or adding competing event-loop dependencies.
- Format all Zig sources and manifests with `zig fmt` and verify `zig build test-fmt` and `zig build test --summary all` before committing.
- Keep `TMPDIR`, `ZIG_GLOBAL_CACHE_DIR`, and `--cache-dir` on an external disk when building locally.
