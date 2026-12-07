#!/usr/bin/env node
/**
 * Fetch the four ALGO extension files that were already published to npm as
 * @asiaostrich/engramgraph-algo-<platform>@<extensionVersion>, check them against the
 * hashes recorded in asiaostrich/algo.json, and lay them out as
 * <out>/<platform>/libalgo.ryu_extension -- ready for repack.mjs's --algo flags.
 *
 * linux-arm64 is not on npm and is not fetched here; arm64-build.yml compiles it.
 * Refuses (exit 1) when a tarball's sha512 or the inner file's sha256 differs from the record.
 * Exit 2 means a tool it shells out to failed.
 *
 * Usage: node asiaostrich/fetch-algo.mjs --out <dir>
 *   prints one `<platform>=<path>` line per file, last.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ALGO = JSON.parse(readFileSync(join(ROOT, "asiaostrich", "algo.json"), "utf8"));

function fail(code, msg) {
  console.error(`fetch-algo: ${msg}`);
  process.exit(code);
}

const args = process.argv.slice(2);
const i = args.indexOf("--out");
if (i < 0 || !args[i + 1]) fail(1, "--out <dir> is required");
const OUT = resolve(args[i + 1]);

const work = mkdtempSync(join(tmpdir(), "ryugraph-fetch-algo-"));
const lines = [];
for (const [platform, rec] of Object.entries(ALGO.platforms)) {
  if (!rec.npmPackage) continue; // built, not fetched
  const spec = `${rec.npmPackage}@${ALGO.extensionVersion}`;
  let name;
  try {
    name = execFileSync("npm", ["pack", spec, "--pack-destination", work, "--silent"], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
  } catch (e) {
    fail(2, `npm pack ${spec} failed: ${e.message}`);
  }
  const tgz = join(work, name);
  const integrity = "sha512-" + createHash("sha512").update(readFileSync(tgz)).digest("base64");
  if (integrity !== rec.npmIntegrity) fail(1, `${spec} integrity ${integrity} does not match the recorded ${rec.npmIntegrity}`);
  const dir = join(work, platform);
  mkdirSync(dir);
  try {
    execFileSync("tar", ["-xzf", tgz, "-C", dir, "package/libalgo.ryu_extension"]);
  } catch (e) {
    fail(2, `tar -xzf ${tgz} failed: ${e.message}`);
  }
  const file = join(dir, "package", "libalgo.ryu_extension");
  const sha = createHash("sha256").update(readFileSync(file)).digest("hex");
  if (sha !== rec.sha256) fail(1, `${spec} libalgo.ryu_extension sha256 ${sha} does not match the recorded ${rec.sha256}`);
  mkdirSync(join(OUT, platform), { recursive: true });
  copyFileSync(file, join(OUT, platform, "libalgo.ryu_extension"));
  console.log(`fetch-algo: ${spec} integrity and file sha256 match`);
  lines.push(`${platform}=${join(OUT, platform, "libalgo.ryu_extension")}`);
}
rmSync(work, { recursive: true, force: true });
console.log(lines.join("\n"));
