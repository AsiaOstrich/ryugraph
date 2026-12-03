#!/usr/bin/env node
/**
 * Build the @asiaostrich/ryugraph tarball by repacking upstream's published
 * ryugraph tarball. Nothing is compiled.
 *
 * Why a repack and not `npm pack` in this repo: upstream's npm package carries
 * the engine binaries inside it (`prebuilt/ryujs-<platform>-<arch>.node`) and a
 * full copy of the source tree (`ryu-source/`). Neither exists in git — upstream
 * CI builds the binaries on five platforms and `tools/nodejs_api/package.js`
 * assembles the tarball. This fork does not rebuild the engine, so the only
 * honest way to ship upstream's exact binaries is to take upstream's exact
 * tarball and change the files that carry the vulnerable dependency range.
 *
 * What changes, and nothing else:
 *   package.json                                   <- tools/nodejs_api/package.json + scripts.install
 *   ryu-source/tools/nodejs_api/package.json       <- tools/nodejs_api/package.json
 *   README.md                                      <- this repo's README.md
 *
 * Both package.json files are replaced because they both declare cmake-js:
 * the top-level one is what a consumer's npm resolves; the nested one is what
 * install.js runs `npm install` in when it has to build from source.
 *
 * Refuses (exit 1) when the downloaded tarball's sha512 or any engine binary's
 * sha256 differs from asiaostrich/upstream.json, or when this repo's
 * package.json differs from upstream's in any field not listed in
 * INTENDED_CHANGES. Exit 2 means a tool it shells out to failed.
 *
 * Usage: node asiaostrich/repack.mjs [--out <dir>]   (prints the tarball path last)
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const UPSTREAM = JSON.parse(readFileSync(join(ROOT, "asiaostrich", "upstream.json"), "utf8"));
const OURS_PATH = join(ROOT, "tools", "nodejs_api", "package.json");
const OURS = JSON.parse(readFileSync(OURS_PATH, "utf8"));

/** Top-level fields this fork is allowed to change. Anything else differing is a mistake. */
const INTENDED_CHANGES = ["name", "version", "description", "homepage", "repository", "engines", "publishConfig", "overrides"];
/** Dependencies this fork is allowed to change. */
const INTENDED_DEPENDENCY_CHANGES = ["cmake-js"];

function fail(code, msg) {
  console.error(`repack: ${msg}`);
  process.exit(code);
}

function run(cmd, args, opts = {}) {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...opts });
  } catch (e) {
    fail(2, `${cmd} ${args.join(" ")} failed: ${e.message}`);
  }
}

function withoutIntended(pkg) {
  const copy = JSON.parse(JSON.stringify(pkg));
  for (const k of INTENDED_CHANGES) delete copy[k];
  for (const d of INTENDED_DEPENDENCY_CHANGES) {
    delete copy.dependencies?.[d];
    delete copy.devDependencies?.[d];
  }
  return JSON.stringify(copy);
}

const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const OUT = resolve(outIdx >= 0 ? args[outIdx + 1] : join(ROOT, "asiaostrich", "dist"));
mkdirSync(OUT, { recursive: true });

const work = mkdtempSync(join(tmpdir(), "ryugraph-repack-"));
console.log(`repack: work dir ${work}`);

// 1. Fetch upstream's tarball and check it is byte-for-byte the one recorded.
run("npm", ["pack", `${UPSTREAM.name}@${UPSTREAM.version}`, "--pack-destination", work, "--silent"]);
const upstreamTgz = join(work, `${UPSTREAM.name}-${UPSTREAM.version}.tgz`);
const digest = "sha512-" + createHash("sha512").update(readFileSync(upstreamTgz)).digest("base64");
if (digest !== UPSTREAM.integrity) {
  fail(1, `upstream tarball integrity ${digest} does not match the recorded ${UPSTREAM.integrity}`);
}
console.log(`repack: upstream ${UPSTREAM.name}@${UPSTREAM.version} integrity matches`);

// 2. Extract and check every engine binary is the recorded one (and none are extra or missing).
run("tar", ["-xzf", upstreamTgz, "-C", work]);
const pkgDir = join(work, "package");
const prebuiltDir = join(pkgDir, "prebuilt");
const found = readdirSync(prebuiltDir).filter((f) => f.endsWith(".node")).sort();
const expected = Object.keys(UPSTREAM.prebuilt).sort();
if (JSON.stringify(found) !== JSON.stringify(expected)) {
  fail(1, `prebuilt binaries ${found.join(",")} differ from the recorded set ${expected.join(",")}`);
}
for (const f of found) {
  const sha = createHash("sha256").update(readFileSync(join(prebuiltDir, f))).digest("hex");
  if (sha !== UPSTREAM.prebuilt[f]) fail(1, `${f} sha256 ${sha} does not match the recorded ${UPSTREAM.prebuilt[f]}`);
}
console.log(`repack: ${found.length} engine binaries match their recorded sha256`);

// 3. Check this repo's package.json differs from upstream's only where intended.
const nestedPath = join(pkgDir, "ryu-source", "tools", "nodejs_api", "package.json");
const upstreamNested = JSON.parse(readFileSync(nestedPath, "utf8"));
const upstreamTop = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
if (withoutIntended(upstreamNested) !== withoutIntended(OURS)) {
  fail(1, `${OURS_PATH} differs from upstream's package.json in a field outside INTENDED_CHANGES`);
}
const upstreamTopAsNested = { ...upstreamTop, scripts: { ...upstreamTop.scripts } };
delete upstreamTopAsNested.scripts.install;
if (JSON.stringify(upstreamTopAsNested) !== JSON.stringify(upstreamNested)) {
  fail(1, "upstream's top-level package.json is not its nested one plus scripts.install; the overlay assumption no longer holds");
}

// 4. Overlay. The top-level file gets the install script exactly as upstream's package.js adds it.
const top = { ...OURS, scripts: { ...OURS.scripts, install: upstreamTop.scripts.install } };
writeFileSync(join(pkgDir, "package.json"), JSON.stringify(top, null, 2) + "\n");
writeFileSync(nestedPath, JSON.stringify(OURS, null, 2) + "\n");
copyFileSync(join(ROOT, "README.md"), join(pkgDir, "README.md"));

// 5. Pack the directory the same way upstream does (plain tar, not `npm pack`,
//    which would apply ryu-source's .gitignore files and drop sources upstream ships).
const outTgz = join(OUT, `asiaostrich-ryugraph-${OURS.version}.tgz`);
run("tar", ["-czf", outTgz, "package"], { cwd: work, env: { ...process.env, COPYFILE_DISABLE: "1" } });
const files = (tgz) => run("tar", ["-tzf", tgz]).split("\n").filter((e) => e && !e.endsWith("/")).length;
const count = files(outTgz);
const upstreamCount = files(upstreamTgz);
if (count !== upstreamCount) fail(1, `repacked tarball has ${count} files, upstream has ${upstreamCount}`);
console.log(`repack: ${count} files, same as upstream`);
// About 400 MB extracted; kept on failure for inspection, removed on success.
rmSync(work, { recursive: true, force: true });
console.log(outTgz);
