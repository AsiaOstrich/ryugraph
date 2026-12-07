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
 *   prebuilt/ryujs-linux-arm64.node                <- the file passed with --arm64 (see below)
 *   package.json                                   <- tools/nodejs_api/package.json + scripts.install
 *   ryu-source/tools/nodejs_api/package.json       <- tools/nodejs_api/package.json
 *   README.md                                      <- this repo's README.md
 *   extensions/<platform>-<arch>/libalgo.ryu_extension  <- ADDED, one per --algo (see below)
 *
 * Why the arm64 binary is replaced: upstream's prebuilt/ryujs-linux-arm64.node is a
 * byte-for-byte copy of its linux-x64 file (an x86-64 ELF; upstream's aarch64 CI
 * job ran on an x86 machine), so it cannot load on arm64. This fork takes the file
 * built natively by .github/workflows/arm64-build.yml on a GitHub arm64 runner.
 * The other four binaries are still compared with upstream's recorded sha256.
 * The arm64 file is checked to be a 64-bit aarch64 ELF that differs from the x64
 * file and from upstream's bogus one -- both on the input and again inside the
 * finished tarball -- and its sha256 and source go to <tarball>.build-info.json.
 *
 * Why the ALGO extension is added: engramgraph's god-nodes, communities and related call
 * page_rank / louvain, which live in ryugraph's ALGO extension; `INSTALL ALGO` downloads it
 * from extension.ryugraph.io, which an intranet cannot reach. The files go in
 * `extensions/<platform>-<arch>/libalgo.ryu_extension` and are loaded by path with
 * `LOAD EXTENSION "<path>"` (dev-platform #501, decision 932). `--algo <platform>=<path>` is
 * repeated once per platform. The set must be exactly the platforms recorded in
 * asiaostrich/algo.json, unless the rest are named in `--algo-omit` (local trial runs only;
 * a release has no omissions). Each file must have the executable format and CPU of its
 * platform, and a recorded sha256 (four platforms; linux-arm64 is built by CI) must match.
 * They are read back out of the finished tarball and compared with the inputs.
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
 * Usage: node asiaostrich/repack.mjs --arm64 <ryujs-linux-arm64.node> --algo <platform>=<file> ... [--algo-omit <platform,...>] [--out <dir>] [--source <text>]
 *   (prints the tarball path last). --source defaults to this GitHub Actions run's URL,
 *   or "local" outside Actions.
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
const ALGO = JSON.parse(readFileSync(join(ROOT, "asiaostrich", "algo.json"), "utf8"));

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
const argOf = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const OUT = resolve(argOf("--out") ?? join(ROOT, "asiaostrich", "dist"));
const ARM64_ARG = argOf("--arm64");
if (!ARM64_ARG) fail(1, "--arm64 <file> is required: upstream's linux-arm64 binary is an x86-64 copy and is never shipped");
const ARM64 = resolve(ARM64_ARG);
const SOURCE =
  argOf("--source") ??
  (process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : "local");
const REPLACED = UPSTREAM.replaced;

// --algo <platform>=<file>, repeated; --algo-omit <platform,...>.
const ALGO_FILES = new Map();
args.forEach((a, k) => {
  if (a !== "--algo") return;
  const m = /^([a-z0-9]+-[a-z0-9]+)=(.+)$/.exec(args[k + 1] ?? "");
  if (!m) fail(1, `--algo expects <platform>=<file>, got "${args[k + 1] ?? ""}"`);
  if (ALGO_FILES.has(m[1])) fail(1, `--algo ${m[1]} given twice`);
  ALGO_FILES.set(m[1], resolve(m[2]));
});
const ALGO_OMIT = (argOf("--algo-omit") ?? "").split(",").filter(Boolean);
for (const p of [...ALGO_FILES.keys(), ...ALGO_OMIT]) {
  if (!(p in ALGO.platforms)) fail(1, `unknown ALGO platform ${p}; asiaostrich/algo.json lists ${Object.keys(ALGO.platforms).join(", ")}`);
}
for (const p of ALGO_OMIT) if (ALGO_FILES.has(p)) fail(1, `${p} is both given with --algo and named in --algo-omit`);
const algoMissing = Object.keys(ALGO.platforms).filter((p) => !ALGO_FILES.has(p) && !ALGO_OMIT.includes(p));
if (algoMissing.length) {
  fail(1, `no --algo file for ${algoMissing.join(", ")}: a tarball must carry the ALGO extension for every platform it ships on (name a platform in --algo-omit only for a trial run)`);
}
if (ALGO_OMIT.length) console.warn(`repack: WARNING: no ALGO extension for ${ALGO_OMIT.join(", ")} (--algo-omit); do not publish this tarball`);
const algoPath = (platform) => join("extensions", platform, "libalgo.ryu_extension");
const ARM64_NAME = "ryujs-linux-arm64.node";
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/** Throws a message unless `buf` is a 64-bit little-endian ELF shared object for aarch64 that is neither forbidden hash. */
function arm64Problem(buf, x64Sha) {
  if (buf.length < 64 || buf.readUInt32BE(0) !== 0x7f454c46) return "not an ELF file";
  if (buf[4] !== 2 || buf[5] !== 1) return "not a 64-bit little-endian ELF";
  const machine = buf.readUInt16LE(18);
  if (machine !== Number(REPLACED[ARM64_NAME].elfMachine)) return `ELF e_machine is 0x${machine.toString(16)}, expected ${REPLACED[ARM64_NAME].elfMachine} (aarch64)`;
  const sha = sha256(buf);
  if (sha === x64Sha) return "is byte-for-byte the linux-x64 file";
  if (sha === REPLACED[ARM64_NAME].upstreamSha256NeverShip) return "is byte-for-byte upstream's bogus linux-arm64 file";
  return null;
}

/**
 * Executable format and CPU each platform's extension must have. `null` when `buf` is one, else why not.
 * (An extension built for the wrong CPU loads nowhere and only fails when a user first runs god-nodes.)
 */
function algoFormatProblem(platform, buf) {
  if (platform.startsWith("linux-")) {
    const machine = { "linux-x64": 0x3e, "linux-arm64": 0xb7 }[platform];
    if (buf.length < 64 || buf.readUInt32BE(0) !== 0x7f454c46 || buf[4] !== 2 || buf[5] !== 1) return "not a 64-bit little-endian ELF";
    return buf.readUInt16LE(18) === machine ? null : `ELF e_machine is 0x${buf.readUInt16LE(18).toString(16)}, expected 0x${machine.toString(16)}`;
  }
  if (platform.startsWith("darwin-")) {
    const cpu = { "darwin-arm64": 0x0100000c, "darwin-x64": 0x01000007 }[platform];
    if (buf.length < 8 || buf.readUInt32LE(0) !== 0xfeedfacf) return "not a 64-bit little-endian Mach-O";
    return buf.readUInt32LE(4) === cpu ? null : `Mach-O cputype is 0x${buf.readUInt32LE(4).toString(16)}, expected 0x${cpu.toString(16)}`;
  }
  if (platform === "win32-x64") {
    if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) return "not a PE file";
    const pe = buf.readUInt32LE(0x3c);
    if (pe + 6 > buf.length || buf.readUInt32LE(pe) !== 0x00004550) return "PE signature missing";
    return buf.readUInt16LE(pe + 4) === 0x8664 ? null : `PE machine is 0x${buf.readUInt16LE(pe + 4).toString(16)}, expected 0x8664 (x64)`;
  }
  return `no format check for ${platform}`;
}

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
const expected = [...Object.keys(UPSTREAM.prebuilt), ...Object.keys(REPLACED)].sort();
if (JSON.stringify(found) !== JSON.stringify(expected)) {
  fail(1, `prebuilt binaries ${found.join(",")} differ from the recorded set ${expected.join(",")}`);
}
for (const f of found) {
  const sha = sha256(readFileSync(join(prebuiltDir, f)));
  // A replaced file must still be upstream's known-bogus one, or the assumption behind replacing it changed.
  const want = f in REPLACED ? REPLACED[f].upstreamSha256NeverShip : UPSTREAM.prebuilt[f];
  if (sha !== want) fail(1, `${f} sha256 ${sha} does not match the recorded ${want}`);
}
const X64_SHA = UPSTREAM.prebuilt[REPLACED[ARM64_NAME].mustDifferFrom];
console.log(`repack: ${Object.keys(UPSTREAM.prebuilt).length} engine binaries match their recorded sha256; upstream's ${ARM64_NAME} is still the recorded x86-64 copy`);

// 2b. The binary that replaces upstream's linux-arm64 file.
const arm64Buf = readFileSync(ARM64);
const problem = arm64Problem(arm64Buf, X64_SHA);
if (problem) fail(1, `${ARM64} ${problem}`);
const ARM64_SHA = sha256(arm64Buf);
console.log(`repack: ${ARM64_NAME} is an aarch64 ELF, sha256 ${ARM64_SHA}, source ${SOURCE}`);

// 2c. The ALGO extension files: right format and CPU for their platform, and the recorded sha256 where there is one.
const algoBufs = new Map();
for (const [platform, file] of ALGO_FILES) {
  const buf = readFileSync(file);
  const bad = algoFormatProblem(platform, buf);
  if (bad) fail(1, `ALGO extension for ${platform} (${file}) ${bad}`);
  const want = ALGO.platforms[platform].sha256;
  if (want && sha256(buf) !== want) fail(1, `ALGO extension for ${platform} sha256 ${sha256(buf)} does not match the recorded ${want}`);
  algoBufs.set(platform, buf);
}
console.log(`repack: ALGO extension for ${[...ALGO_FILES.keys()].join(", ")} has the right format and CPU${ALGO_OMIT.length ? ` (omitted: ${ALGO_OMIT.join(", ")})` : ""}`);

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
copyFileSync(ARM64, join(prebuiltDir, ARM64_NAME)); // overwrites upstream's file, keeping its mode
for (const [platform, file] of ALGO_FILES) {
  mkdirSync(join(pkgDir, dirname(algoPath(platform))), { recursive: true });
  copyFileSync(file, join(pkgDir, algoPath(platform)));
}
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
if (count !== upstreamCount + ALGO_FILES.size) fail(1, `repacked tarball has ${count} files, expected upstream's ${upstreamCount} plus ${ALGO_FILES.size} ALGO extension file(s)`);
console.log(`repack: ${count} files, upstream's ${upstreamCount} plus ${ALGO_FILES.size} ALGO extension file(s)`);

// 6. Read the binaries back out of the finished tarball (not from the inputs): four equal upstream's
//    recorded sha256, and the arm64 one is the file we built and still passes the aarch64 checks.
const checkDir = join(work, "check");
mkdirSync(checkDir);
run("tar", ["-xzf", outTgz, "-C", checkDir, "package/prebuilt", ...(ALGO_FILES.size ? ["package/extensions"] : [])]);
for (const [f, want] of Object.entries(UPSTREAM.prebuilt)) {
  const sha = sha256(readFileSync(join(checkDir, "package", "prebuilt", f)));
  if (sha !== want) fail(1, `packed ${f} sha256 ${sha} does not match the recorded ${want}`);
}
const packedArm64 = readFileSync(join(checkDir, "package", "prebuilt", ARM64_NAME));
const packedProblem = arm64Problem(packedArm64, X64_SHA);
if (packedProblem) fail(1, `packed ${ARM64_NAME} ${packedProblem}`);
if (sha256(packedArm64) !== ARM64_SHA) fail(1, `packed ${ARM64_NAME} is not the file passed with --arm64`);
console.log(`repack: packed tarball holds ${Object.keys(UPSTREAM.prebuilt).length} upstream binaries and our aarch64 ${ARM64_NAME}`);
// The extensions, read back from the finished tarball too: each is the input file and still has its platform's format.
const packedAlgo = {};
for (const [platform, buf] of algoBufs) {
  const packed = readFileSync(join(checkDir, "package", algoPath(platform)));
  const bad = algoFormatProblem(platform, packed);
  if (bad) fail(1, `packed ALGO extension for ${platform} ${bad}`);
  if (sha256(packed) !== sha256(buf)) fail(1, `packed ALGO extension for ${platform} is not the file passed with --algo`);
  packedAlgo[platform] = { sha256: sha256(packed), bytes: packed.length, path: algoPath(platform).replace(/\\/g, "/"), pinned: Boolean(ALGO.platforms[platform].sha256) };
}
console.log(`repack: packed tarball holds the ALGO extension for ${Object.keys(packedAlgo).join(", ") || "(none)"}`);
writeFileSync(
  `${outTgz}.build-info.json`,
  JSON.stringify({ tarball: `asiaostrich-ryugraph-${OURS.version}.tgz`, [ARM64_NAME]: { sha256: ARM64_SHA, bytes: arm64Buf.length, elfMachine: REPLACED[ARM64_NAME].elfMachine, source: SOURCE, builtBy: REPLACED[ARM64_NAME].builtBy }, algo: { extensionVersion: ALGO.extensionVersion, omitted: ALGO_OMIT, files: packedAlgo } }, null, 2) + "\n",
);
// About 400 MB extracted; kept on failure for inspection, removed on success.
rmSync(work, { recursive: true, force: true });
console.log(outTgz);
