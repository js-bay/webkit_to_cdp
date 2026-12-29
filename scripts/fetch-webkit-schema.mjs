#!/usr/bin/env node
/**
 * Fetches pinned WebKit JavaScriptCore inspector protocol JSON schemas into the
 * gitignored cache directory and verifies their exact SHA-256 digests against
 * tests/schema/upstream/PROVENANCE.json.
 *
 * Usage:
 *   node scripts/fetch-webkit-schema.mjs [--force] [--verify-only]
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
export const UPSTREAM_DIR = path.join(REPO_ROOT, "tests", "schema", "upstream");
export const PROVENANCE_PATH = path.join(UPSTREAM_DIR, "PROVENANCE.json");
export const WEBKIT_CACHE_DIR = path.join(UPSTREAM_DIR, ".cache", "webkit");

function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function loadWebKitSource(provenancePath = PROVENANCE_PATH) {
  const provenance = JSON.parse(fs.readFileSync(provenancePath, "utf8"));
  const source = (provenance.sources || []).find((s) => s.name === "WebKit/WebKit");
  if (!source || !Array.isArray(source.files) || source.files.length === 0) {
    throw new Error(`PROVENANCE.json missing WebKit/WebKit file entries: ${provenancePath}`);
  }
  return source;
}

export async function fetchWebKitSchemas({
  provenancePath = PROVENANCE_PATH,
  cacheDir = WEBKIT_CACHE_DIR,
  force = false,
  verifyOnly = false,
  fetchImpl = globalThis.fetch,
} = {}) {
  const source = loadWebKitSource(provenancePath);
  const results = [];

  if (!verifyOnly) {
    fs.mkdirSync(cacheDir, { recursive: true });
  }

  for (const file of source.files) {
    const fileName = path.basename(file.repoPath);
    const destPath = path.join(cacheDir, fileName);

    if (fs.existsSync(destPath)) {
      const existing = fs.readFileSync(destPath);
      const actualHash = sha256Hex(existing);
      if (actualHash === file.sha256 && !force) {
        results.push({ fileName, status: "cached", path: destPath, sha256: actualHash });
        continue;
      }
      if (verifyOnly) {
        throw new Error(
          `SHA-256 mismatch for cached ${fileName}: expected ${file.sha256}, got ${actualHash}`,
        );
      }
    } else if (verifyOnly) {
      throw new Error(
        `Missing cached WebKit schema ${destPath}. Run: node scripts/fetch-webkit-schema.mjs`,
      );
    }

    if (typeof fetchImpl !== "function") {
      throw new Error("globalThis.fetch is unavailable; requires Node.js >= 18");
    }

    const res = await fetchImpl(file.url);
    if (!res.ok) {
      throw new Error(`Failed to fetch ${file.url}: HTTP ${res.status}`);
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    const actualHash = sha256Hex(bytes);
    if (actualHash !== file.sha256) {
      throw new Error(
        `SHA-256 mismatch for downloaded ${fileName}: expected ${file.sha256}, got ${actualHash}`,
      );
    }

    const tmpPath = path.join(cacheDir, `.${fileName}.${process.pid}.tmp`);
    try {
      fs.writeFileSync(tmpPath, bytes);
      fs.renameSync(tmpPath, destPath);
    } catch (err) {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
      throw err;
    }
    results.push({ fileName, status: "downloaded", path: destPath, sha256: actualHash });
  }

  return { commitSha: source.commitSha, cacheDir, results };
}

async function main(argv) {
  let force = false;
  let verifyOnly = false;
  for (const arg of argv) {
    if (arg === "--force") force = true;
    else if (arg === "--verify-only") verifyOnly = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/fetch-webkit-schema.mjs [--force] [--verify-only]");
      return 0;
    } else {
      console.error(`Unknown option: ${arg}`);
      return 2;
    }
  }

  const outcome = await fetchWebKitSchemas({ force, verifyOnly });
  for (const r of outcome.results) {
    console.log(`[${r.status}] ${r.fileName} (sha256:${r.sha256.slice(0, 12)}...)`);
  }
  console.log(
    `Verified ${outcome.results.length} WebKit schema files @ ${outcome.commitSha} in ${path.relative(REPO_ROOT, outcome.cacheDir)}`,
  );
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
