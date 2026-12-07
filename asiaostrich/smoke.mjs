#!/usr/bin/env node
/**
 * Install a tarball the way a consumer would and check that it works and is clean.
 *
 *   1. `npm install <tgz>` into an empty directory — this runs install.js, which
 *      is the step a repack can break (it copies the prebuilt engine into place).
 *      On Linux it also checks that the installed ryujs.node is an ELF for the machine running
 *      this (0x3e on x64, 0xb7 on arm64), so on an arm64 machine an x86-64 copy named arm64 fails.
 *   2. require() the package, open an on-disk database, write and read back a row.
 *   2b. The ALGO extension this package ships (dev-platform #501): `extensions/<platform>-<arch>/libalgo.ryu_extension`
 *      must be there for the machine running this -- missing is a failure, never a skip --
 *      and loading it BY PATH (`LOAD EXTENSION "<file>"`, never INSTALL, so nothing is downloaded)
 *      must make page_rank work: control arm without the load fails, then the hub of a
 *      small graph comes out with the highest rank. This is what engramgraph's
 *      god-nodes / communities / related do.
 *   3. `npm audit` in that directory: no advisory on tar or cmake-js, and
 *      neither tar nor cmake-js is installed for a consumer at all (cmake-js is
 *      only needed to build from source, so it is a dev dependency).
 *   4. The build-from-source path: `npm install --ignore-scripts` in the
 *      package's own ryu-source/tools/nodejs_api (where install.js runs
 *      `npm install` when there is no prebuilt engine) resolves cmake-js 8.x
 *      and tar >= 7.5.24 (tar 8 changed extract() to return a Promise, which
 *      cmake-js 8.0.0's downloader cannot pipe into), and the tar that cmake-js loads extracts a gzipped
 *      tarball the way cmake-js's downloader does (tar.extract on a stream).
 *
 * Exit 0 all checks passed, 1 a check failed, 2 a tool failed to run (so
 * "found nothing" and "never looked" cannot look alike).
 *
 * Usage: node asiaostrich/smoke.mjs <path-to-tgz>
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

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

if (process.platform === "linux") {
  const want = { x64: 0x3e, arm64: 0xb7 }[process.arch];
  const node = readFileSync(join(dir, "node_modules", name, "ryujs.node"));
  if (want === undefined || node.readUInt32BE(0) !== 0x7f454c46 || node.readUInt16LE(18) !== want) {
    console.error(`smoke: installed ryujs.node is not an ELF for ${process.arch} (e_machine 0x${node.readUInt16LE(18).toString(16)})`);
    process.exit(1);
  }
  console.log(`smoke: installed ryujs.node is an ELF for ${process.arch}`);
}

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

// 2b. The ALGO extension shipped inside the package, loaded by path.
const algoKey = `${process.platform}-${process.arch}`;
const algoFile = join(dir, "node_modules", name, "extensions", algoKey, "libalgo.ryu_extension").replace(/\\/g, "/");
if (!existsSync(algoFile)) {
  console.error(`smoke: the package has no ALGO extension for ${algoKey} (expected ${algoFile})`);
  process.exit(1);
}
const algoProbe = `
  const { Database, Connection } = require(${JSON.stringify(name)});
  const file = ${JSON.stringify(algoFile)};
  async function open(tag) {
    const conn = new Connection(new Database(${JSON.stringify(join(dir, "algo-"))} + tag + ".db"));
    await conn.query("CREATE NODE TABLE N(id STRING, PRIMARY KEY(id))");
    await conn.query("CREATE REL TABLE E(FROM N TO N)");
    for (const id of ["hub", "a", "b", "c"]) await conn.query("CREATE (:N {id: '" + id + "'})");
    for (const id of ["a", "b", "c"]) await conn.query("MATCH (x:N {id: '" + id + "'}), (h:N {id: 'hub'}) CREATE (x)-[:E]->(h)");
    await conn.query("MATCH (h:N {id: 'hub'}), (x:N {id: 'a'}) CREATE (h)-[:E]->(x)");
    return conn;
  }
  const rank = async (conn) => {
    await conn.query("CALL project_graph('pg', ['N'], ['E'])");
    return (await (await conn.query("CALL page_rank('pg') RETURN node.id AS id, rank ORDER BY rank DESC")).getAll());
  };
  (async () => {
    // Control: with no extension loaded page_rank must not exist, or a pass below proves nothing
    // (the function could be built in, or picked up from ~/.ryu).
    let controlFailed = false;
    try { await rank(await open("control")); } catch (e) { controlFailed = true; console.log("smoke: control arm failed as required: " + String(e.message).split("\\n")[0]); }
    if (!controlFailed) { console.error("smoke: page_rank worked without loading the extension"); process.exit(1); }
    const conn = await open("experiment");
    await conn.query('LOAD EXTENSION "' + file + '"');
    const rows = await rank(conn);
    console.log("smoke: page_rank rows " + JSON.stringify(rows.map((r) => [r.id, Number(Number(r.rank).toFixed(4))])));
    if (rows.length !== 4 || rows[0].id !== "hub" || !(Number(rows[0].rank) > Number(rows[1].rank))) { console.error("smoke: hub is not the top-ranked node"); process.exit(1); }
    process.exit(0);
  })().catch((e) => { console.error(e); process.exit(1); });
`;
const ax = spawnSync(process.execPath, ["-e", algoProbe], { cwd: dir, stdio: "inherit" });
if (ax.status !== 0) {
  console.error(`smoke: ALGO extension check failed for ${algoKey} (exit ${ax.status})`);
  process.exit(1);
}
console.log(`smoke: ALGO extension for ${algoKey} loads by path and page_rank ranks the hub first`);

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

for (const p of ["cmake-js", "tar"]) {
  if (existsSync(join(dir, "node_modules", p))) {
    console.error(`smoke: ${p} is installed for a consumer; it should only be a build-from-source dev dependency`);
    process.exit(1);
  }
}
console.log("smoke: consumer install has neither cmake-js nor tar");

// 4. Build-from-source path, without compiling: install the nested package's
//    dependencies as install.js would, then use cmake-js's own tar.
const src = join(dir, "src");
mkdirSync(src);
execFileSync("tar", ["-xzf", tgz, "-C", src]);
const nested = join(src, "package", "ryu-source", "tools", "nodejs_api");
try {
  execFileSync("npm", ["install", "--ignore-scripts", "--no-fund", "--no-audit"], { cwd: nested, stdio: "inherit" });
} catch (e) {
  console.error(`smoke: npm install in ${nested} failed: ${e.message}`);
  process.exit(2);
}
const ver = (p) => JSON.parse(readFileSync(join(p, "package.json"), "utf8")).version;
const cmakeDir = join(nested, "node_modules", "cmake-js");
const cmakeJs = ver(cmakeDir);
// The tar cmake-js's downloader.js would load: resolve "tar" from there and walk up to its package root.
let tarPkg = dirname(createRequire(join(cmakeDir, "lib", "downloader.js")).resolve("tar"));
while (!(existsSync(join(tarPkg, "package.json")) && JSON.parse(readFileSync(join(tarPkg, "package.json"), "utf8")).name === "tar")) {
  const up = dirname(tarPkg);
  if (up === tarPkg) { console.error("smoke: could not find the tar package cmake-js loads"); process.exit(2); }
  tarPkg = up;
}
const tarVer = ver(tarPkg);
console.log(`smoke: build-from-source resolves cmake-js@${cmakeJs}, and cmake-js loads tar@${tarVer}`);
const [maj, min, pat] = tarVer.split(".").map(Number);
if (!cmakeJs.startsWith("8.")) {
  console.error("smoke: build-from-source cmake-js is not 8.x");
  process.exit(1);
}
if (maj !== 7 || min < 5 || (min === 5 && pat < 24)) {
  console.error("smoke: build-from-source tar is not 7.x at 7.5.24 or later");
  process.exit(1);
}
const fixture = join(dir, "fixture");
mkdirSync(join(fixture, "node-headers", "include"), { recursive: true });
writeFileSync(join(fixture, "node-headers", "include", "node.h"), "/* fixture */\n");
const fixtureTgz = join(dir, "fixture.tgz");
execFileSync("tar", ["-czf", fixtureTgz, "-C", fixture, "node-headers"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
const out = join(dir, "extracted");
mkdirSync(out);
const extractProbe = `
  const fs = require("fs");
  const zlib = require("zlib");
  const tar = require(${JSON.stringify(tarPkg)});
  fs.createReadStream(${JSON.stringify(fixtureTgz)}).pipe(zlib.createGunzip()).pipe(tar.extract({ cwd: ${JSON.stringify(out)}, strip: 1 }))
    .on("finish", () => process.exit(fs.existsSync(require("path").join(${JSON.stringify(out)}, "include", "node.h")) ? 0 : 3))
    .on("error", (e) => { console.error(e); process.exit(1); });
`;
const x = spawnSync(process.execPath, ["-e", extractProbe], { stdio: "inherit" });
if (x.status !== 0) {
  console.error(`smoke: cmake-js's tar could not extract a tarball the way its downloader does (exit ${x.status})`);
  process.exit(1);
}
console.log("smoke: cmake-js's tar extracts a gzipped tarball");
// Kept on failure for inspection, removed on success.
rmSync(dir, { recursive: true, force: true });
console.log("smoke: all checks passed");
