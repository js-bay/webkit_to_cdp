# Third-Party Notices

This repository includes or references the following third-party protocol schemas and test suites.

## Redistributed in this repository

### ChromeDevTools/devtools-protocol

- **License:** BSD-3-Clause
- **Pinned commit:** `95a78c6e647ef8d6710009e148bc172927e5f676`
- **Included file:** `tests/schema/upstream/js_protocol.json`
- **Full license text:** `tests/schema/upstream/LICENSE.devtools-protocol`
- **Provenance:** `tests/schema/upstream/PROVENANCE.json`

### V8 (`v8/v8`)

- **License:** BSD-3-Clause
- **Pinned commit:** `49b56c37929648d82c9aae8819646c1eb019bbaa`
- **Included files:** Curated inspector tests under `tests/conformance/v8/`
- **Full license text:** `tests/conformance/v8/LICENSE`
- **Provenance:** `tests/conformance/PROVENANCE.json`

## Not redistributed in this repository

### WebKit Inspector Protocol schemas (`WebKit/WebKit`)

- **License:** LGPL-2.0 (`Source/JavaScriptCore/COPYING.LIB`)
- **Pinned commit:** `47df3ba571b270326685e79296d6c56334bd2f72`
- **Status:** NOT redistributed in this repository. The four JavaScriptCore inspector protocol JSON files (`Runtime.json`, `Debugger.json`, `Console.json`, `Inspector.json`) are fetched on demand into gitignored `tests/schema/upstream/.cache/webkit/` and verified against their pinned SHA-256 digests in `tests/schema/upstream/PROVENANCE.json`.
- **Fetch command:**

  ```sh
  node scripts/fetch-webkit-schema.mjs
  ```

## Clean-room design references

The behavioral contract tests in `tests/conformance/contracts.mjs` are clean-room implementations informed by inspector test designs from the following MIT-licensed projects (no verbatim code copied); see `tests/conformance/PROVENANCE.json` for details:

- `nodejs/node` (MIT)
- `oven-sh/bun` (MIT)
