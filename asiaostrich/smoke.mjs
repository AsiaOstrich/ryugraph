#!/usr/bin/env node
/**
 * Install a tarball the way a consumer would and check that it works and is clean.
 *
 *   1. `npm install <tgz>` into an empty directory — this runs install.js, which
 *      is the step a repack can break (it copies the prebuilt engine into place).
 *   2. require() the package, open an on-disk database, write and read back a row.
 *   3. `npm audit` in that directory: no advisory on tar or cmake-js, and the
 *      installed cmake-js is 8.x.
 *
 * Exit 0 all checks passed, 1 a check failed, 2 a tool failed to run (so
 * "found nothing" and "never looked" cannot look alike).
 *
 * Usage: node asiaostrich/smoke.mjs <path-to-tgz>
 */

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const tgz = process.argv[2] && resolve(process.argv[2]);
if (!tgz) {
  console.error("usage: smoke.mjs <tgz>");
  process.exit(2);
}

const dir = mkdtempSync(join(tmpdir(), "ryugraph-smoke-"));
console.log(`smoke: consumer dir ${dir}`);
// npm >= 11 blocks dependency install scripts not listed in allowScripts, and
// without install.js the engine binary is never put in place. Approve exactly
// this package. npm keys a registry install by real name@version (even under an
// alias) and a tarball install by its `file:` spec, so both keys are written.
const inner = JSON.parse(execFileSync("tar", ["-xOzf", tgz, "package/package.json"], { encoding: "utf8" }));
writeFileSync(
  join(dir, "package.json"),
  JSON.stringify({ name: "smoke", version: "0.0.0", private: true, allowScripts: { [`${inner.name}@${inner.version}`]: true, [`file:${tgz}`]: true } }),
);

try {
  execFileSync("npm", ["install", tgz, "--foreground-scripts", "--no-fund", "--no-audit"], { cwd: dir, stdio: "inherit" });
} catch (e) {
  console.error(`smoke: npm install failed: ${e.message}`);
  process.exit(1);
}

const pkgName = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).dependencies;
const name = Object.keys(pkgName)[0];
console.log(`smoke: installed ${name}@${pkgName[name]}`);

// Query in a child process so the native module is loaded exactly as a consumer loads it.
const probe = `
  const { Database, Connection } = require(${JSON.stringify(name)});
  const db = new Database(${JSON.stringify(join(dir, "smoke.db"))});
  const conn = new Connection(db);
  (async () => {
    await conn.query("CREATE NODE TABLE Item(id INT64, label STRING, PRIMARY KEY(id))");
    await conn.query("CREATE (:Item {id: 1, label: 'repacked'})");
    const r = await conn.query("MATCH (i:Item) RETURN i.id AS id, i.label AS label");
    const rows = await r.getAll();
    console.log("smoke: query rows " + JSON.stringify(rows));
    if (rows.length !== 1 || Number(rows[0].id) !== 1 || rows[0].label !== "repacked") process.exit(1);
    process.exit(0);
  })().catch((e) => { console.error(e); process.exit(1); });
`;
const q = spawnSync(process.execPath, ["-e", probe], { cwd: dir, stdio: "inherit" });
if (q.status !== 0) {
  console.error(`smoke: database round-trip failed (exit ${q.status})`);
  process.exit(1);
}

const audit = spawnSync("npm", ["audit", "--json"], { cwd: dir, encoding: "utf8" });
let report;
try {
  report = JSON.parse(audit.stdout);
} catch {
  console.error(`smoke: npm audit output was not JSON (exit ${audit.status}): ${audit.stderr}`);
  process.exit(2);
}
if (!report.metadata?.vulnerabilities) {
  console.error("smoke: npm audit returned JSON without metadata.vulnerabilities; refusing to treat that as clean");
  process.exit(2);
}
const flagged = Object.keys(report.vulnerabilities ?? {});
console.log(`smoke: npm audit totals ${JSON.stringify(report.metadata.vulnerabilities)}; flagged packages: ${flagged.join(", ") || "(none)"}`);
const bad = flagged.filter((p) => p === "tar" || p === "cmake-js");
if (bad.length) {
  console.error(`smoke: still flagged: ${bad.join(", ")}`);
  process.exit(1);
}

const cmakeJs = JSON.parse(readFileSync(join(dir, "node_modules", "cmake-js", "package.json"), "utf8")).version;
const tar = JSON.parse(readFileSync(join(dir, "node_modules", "tar", "package.json"), "utf8")).version;
console.log(`smoke: installed cmake-js@${cmakeJs}, tar@${tar}`);
if (!cmakeJs.startsWith("8.")) {
  console.error("smoke: cmake-js is not 8.x");
  process.exit(1);
}
// Kept on failure for inspection, removed on success.
rmSync(dir, { recursive: true, force: true });
console.log("smoke: all checks passed");
