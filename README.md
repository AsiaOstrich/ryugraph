# @asiaostrich/ryugraph — security repack of ryugraph 25.9.1

> **This is not upstream.** Upstream is [predictable-labs/ryugraph](https://github.com/predictable-labs/ryugraph)
> (npm [`ryugraph`](https://www.npmjs.com/package/ryugraph)). Everything below the line is upstream's README, unchanged.

**Why this exists.** `ryugraph@25.9.1` depends on `cmake-js ^7.3.0`. Every 7.x release of cmake-js
depends on `tar ^6`, and installing `ryugraph` therefore installs `tar@6.2.1`, which `npm audit` reports
as critical (cmake-js itself as high). The fix is cmake-js 8, which depends on `tar ^7.5.6`, but `^7.3.0`
cannot reach it and npm `overrides` do not travel with a published package, so a project that depends on
`ryugraph` cannot fix this for its own users. [EngramGraph](https://github.com/AsiaOstrich/EngramGraph)
publishes this package so it can.

Reported upstream in [predictable-labs/ryugraph#49](https://github.com/predictable-labs/ryugraph/issues/49); the fix is offered back as [predictable-labs/ryugraph#51](https://github.com/predictable-labs/ryugraph/pull/51). This package is meant to go away once upstream ships cmake-js 8.

**Since `25.9.1-asiaostrich.2`: a consumer install has no tar at all.** In December 2026 new advisories
put every tar below 8.0.2 in range, and cmake-js 8.0.0 still depends on `tar ^7.5.6`. tar 8 cannot be
forced under it: tar 8's `extract()` without a file returns a Promise, and cmake-js's downloader pipes a
gunzip stream into it, so the build would break. Since cmake-js is only used to build from source (see
below), it is now a `devDependency`: a consumer's npm never installs it, and so never installs tar.
When `install.js` builds from source it runs `npm install` in `ryu-source/tools/nodejs_api`, which
installs dev dependencies there, with `overrides` pinning tar to `^7.5.24` (the latest 7.x; it still
falls in the `<8.0.0` advisory ranges). Known gap: a consumer who installs with `--omit=dev` on a
platform without a prebuilt engine passes that setting to the nested `npm install`, which then has no
cmake-js and the from-source build fails.

**What differs from `ryugraph@25.9.1`.** The published tarball is upstream's own `ryugraph-25.9.1.tgz`
(sha512 checked against the registry) with three files replaced, and nothing rebuilt:

| File in the tarball | Change |
|---|---|
| `package.json` | `name` `@asiaostrich/ryugraph`; `version` `25.9.1-asiaostrich.3`; `cmake-js` `^7.3.0` → `^8.0.0` and moved to `devDependencies`; `overrides` `tar` `^7.5.24`; `engines.node` `^20.17.0 \|\| >=22.9.0` (cmake-js 8's own requirement); `repository`, `homepage`, `description`, `publishConfig` |
| `ryu-source/tools/nodejs_api/package.json` | the same, without the `install` script (this is the file `install.js` runs `npm install` in when it builds from source) |
| `README.md` | this section added |
| `extensions/<platform>-<arch>/libalgo.ryu_extension` | **added**, five files: ryugraph's ALGO extension (see below) |

Four of the five engine binaries are upstream's, byte for byte. `asiaostrich/upstream.json` records their sha256 and
`asiaostrich/repack.mjs` refuses to produce a tarball if any of them, or the upstream tarball itself, differs:

| Binary | sha256 |
|---|---|
| `prebuilt/ryujs-darwin-arm64.node` | `624df4b8cb0f23af661f0245ffe67d21c77e145da767e033be172dce9f3c6138` |
| `prebuilt/ryujs-darwin-x64.node` | `4af06c9822ad6b7f32ee78c4b5bee9a8f428c39484527dd4e6bd2432563e1ab5` |
| `prebuilt/ryujs-linux-x64.node` | `d03950c6029709d1ccf92f8dc0107d0dcef47a5d5728d74caa7a1989c3b87767` |
| `prebuilt/ryujs-win32-x64.node` | `58448df63d4dc7ab23002ae98429ce7e9dde2c7c3f4ca9939888c75887ca026e` |

**`prebuilt/ryujs-linux-arm64.node` is not upstream's.** In upstream's release it is a byte-for-byte copy
of the linux-x64 file (an x86-64 ELF; upstream's aarch64 CI job ran on an x86 machine), so it cannot load
on arm64. `.github/workflows/arm64-build.yml` compiles the engine natively on GitHub's `ubuntu-24.04-arm`
runner, and `repack.mjs --arm64 <file>` puts that file in the tarball after checking it is a 64-bit aarch64
ELF that differs from both the x64 file and upstream's. Its sha256 is not pinned (it is produced in the same
workflow run that publishes); `repack.mjs` writes its sha256 and the workflow run URL to
`<tarball>.build-info.json`. A local build for checking is `asiaostrich/build-linux-arm64.sh` (Docker).

**The ALGO extension is inside the tarball (from `25.9.1-asiaostrich.4`).** ryugraph's `page_rank` and `louvain` live in
its ALGO extension, which `INSTALL ALGO` downloads from `extension.ryugraph.io` on first use; an intranet cannot reach
that host. The tarball now carries the file for each platform at
`extensions/<platform>-<arch>/libalgo.ryu_extension` (`<platform>-<arch>` is `process.platform`-`process.arch`:
`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `win32-x64`). Load it by path, nothing is downloaded:

```js
await conn.query(`LOAD EXTENSION "${pkgDir}/extensions/${process.platform}-${process.arch}/libalgo.ryu_extension"`);
```

Use forward slashes (a backslash path is a parser error on Windows). `asiaostrich/algo.json` records where each file
comes from. Four are the files already published as `@asiaostrich/engramgraph-algo-<platform>@25.9.0`
(`asiaostrich/fetch-algo.mjs` refuses a tarball or file whose hash differs from the record); `win32-x64` stays on that
file because a current MSVC cannot compile the extension (dev-platform #513). `linux-arm64` was never published, so
`arm64-build.yml` compiles it on the arm64 runner. `repack.mjs --algo <platform>=<file>` adds each file after checking
its executable format and CPU, refuses a tarball that lacks one of the five (`--algo-omit` exists for local trial runs
only), and reads them back out of the finished tarball. `asiaostrich/smoke.mjs` fails when the file for the machine it
runs on is missing, then loads it by path and checks that `page_rank` ranks the hub of a small graph first (and that it
did not work before the load).

**Where cmake-js is actually used.** Only when `install.js` builds from source: when
`npm_config_build_from_source` is set, or when there is no `prebuilt/ryujs-<platform>-<arch>.node` for the
machine (for example win32-arm64). On the five platforms above, installation copies the prebuilt binary
and never runs cmake-js. cmake-js 8 keeps the `print-cmakejs-include`/`-lib`/`-src` commands that
`tools/nodejs_api/CMakeLists.txt` calls, unchanged from 7.4.0; that from-source path has been checked by
reading the CLI, not by a full build.

**Using it.** Depend on the exact version. `25.9.1-asiaostrich.1` is a semver prerelease, so it sorts
*below* `25.9.1` and a range such as `^25.9.0` will not select it. To keep `require("ryugraph")` and
`node_modules/ryugraph` working, use an npm alias:

```json
"dependencies": { "ryugraph": "npm:@asiaostrich/ryugraph@25.9.1-asiaostrich.1" }
```

**When this goes away.** As soon as upstream publishes a `ryugraph` whose dependency range excludes
vulnerable cmake-js/tar, dependents should return to `ryugraph` and this package will be deprecated.
Nothing here is meant to diverge from upstream; the branch `asiaostrich/v25.9.1` sits on upstream commit
`88c4cc4`, the commit whose `tools/nodejs_api/package.json` matches the published 25.9.1 tarball.

### Releasing

npm does not let OIDC trusted publishing create a package's first version
([npm/cli#8544](https://github.com/npm/cli/issues/8544)), so the first version is published by hand
and every later one by `.github/workflows/publish.yml`.

**First version (`25.9.1-asiaostrich.1`), by hand, once:**

1. `git checkout asiaostrich/v25.9.1`
2. Build the arm64 engine (`asiaostrich/build-linux-arm64.sh ./ryujs-linux-arm64.node`, Docker) and run
   `node asiaostrich/repack.mjs --arm64 ./ryujs-linux-arm64.node` (prints the tarball path; refuses if upstream's tarball or a binary differs)
3. `node asiaostrich/smoke.mjs asiaostrich/dist/asiaostrich-ryugraph-25.9.1-asiaostrich.1.tgz` (must end with `all checks passed`)
4. `npm login` as the `asiaostrich` account (2FA)
5. `npm publish asiaostrich/dist/asiaostrich-ryugraph-25.9.1-asiaostrich.1.tgz --access public --tag latest`

This version has **no npm provenance**; the sha256 table above is how it can be checked against upstream.

**Trial run, publishes nothing:** run the `Build and verify @asiaostrich/ryugraph (native linux-arm64)`
workflow by hand (Actions tab, or `gh workflow run arm64-build.yml --ref asiaostrich/v25.9.1`). It builds
on arm64, repacks, smoke-tests on x64 and arm64, and uploads the tarball as an artifact.

**Later versions, from a GitHub Release:**

1. Bump `version` in `tools/nodejs_api/package.json` (for example `25.9.1-asiaostrich.2`) and commit.
2. Configure the trusted publisher, right before releasing — npm expires a configuration that no
   publish uses within 2 days ([docs](https://docs.npmjs.com/trusted-publishers)):
   `npx npm@latest trust github @asiaostrich/ryugraph --repository AsiaOstrich/ryugraph --file publish.yml --allow-publish`
3. Create a GitHub Release with tag `v<version>` **targeting the `asiaostrich/v25.9.1` branch**. This
   repository's default branch is upstream's `main`, which has no copy of `publish.yml`; a Release
   created from `main` runs nothing. `publish.yml` calls `arm64-build.yml` (build, repack, smoke on x64
   and arm64) and publishes the tarball that run produced.

---

# RyuGraph
RyuGraph, a fork of Kuzu, is an embedded graph database built for query speed and scalability. RyuGraph is optimized for handling complex analytical workloads 
on very large databases and provides a set of retrieval features, such as a full text search and vector indices. Our core feature set includes:

- Flexible Property Graph Data Model and Cypher query language
- Embeddable, serverless integration into applications
- Native full text search and vector index
- Columnar disk-based storage
- Columnar sparse row-based (CSR) adjacency list/join indices
- Vectorized and factorized query processor
- Novel and very fast join algorithms
- Multi-core query parallelism
- Serializable ACID transactions
- Wasm (WebAssembly) bindings for fast, secure execution in the browser

RyuGraph is a fork of [Kuzu](https://github.com/kuzudb/kuzu), which was originally developed by Kuzu Inc. Following Kuzu's archival in October 2025, RyuGraph continues the development and evolution of this embedded graph database technology. RyuGraph is maintained by Predictable Labs, Inc. and is available under a permissible license, ensuring the continued advancement of this innovative graph database solution.

## Docs and Blog

To learn more about RyuGraph, see our [Documentation](https://ryugraph.io/docs) and [Blog](https://ryugraph.io/blog) page.

## Getting Started

Refer to our [Getting Started](https://ryugraph.io/docs/get-started/) page for your first example.

## Extensions
RyuGraph has an extension framework that users can dynamically load the functionality you need at runtime.
We've developed a list of [official extensions](https://ryugraph.io/docs/extensions/#available-extensions) that you can use to extend RyuGraph's functionality.

RyuGraph requires you to install the extension before loading and using it.
Note that RyuGraph no longer provides the official extension server, where you can directly install any official extensions.

If you've upgraded to the latest version v0.11.3, RyuGraph has pre-installed four commonly used extensions (`algo`, `fts`, `json`, `vector`) for you.
You do not need to manually INSTALL these extensions.

For RyuGraph versions before v0.11.3, or to install extensions that haven't been pre-installed, you have to set up a local extension server.
The instructions of setting up a local extension server can be found below.

### Host your own extension server

The extension server is based on NGINX and is hosted on [GitHub Container Registry](https://ghcr.io/predictable-labs/extension-repo). You can pull the Docker image and run it in your environment:

```bash
docker pull ghcr.io/predictable-labs/extension-repo:latest
docker run -d -p 8080:80 ghcr.io/predictable-labs/extension-repo:latest
```

In this example, the extension server will be available at `http://localhost:8080`. You can then install extensions from your server by appending the `FROM` clause to the `INSTALL` command:

```cypher
INSTALL <EXTENSION_NAME> FROM 'http://localhost:8080/';
```

## Build from Source

You can build from source using the instructions provided in the [developer guide](https://ryugraph.io/docs/developer-guide).

## License
RyuGraph is licensed under the [MIT License](LICENSE).
