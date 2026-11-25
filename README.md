# Pi Ironbox

[![CI](https://github.com/thecookiezen/pi-ironbox/actions/workflows/ci.yml/badge.svg)](https://github.com/thecookiezen/pi-ironbox/actions/workflows/ci.yml)

A standalone [Pi](https://github.com/earendil-works/pi) extension that runs `read`, `write`, `edit`, `bash`, `find`, `grep`, `ls`, and user shell commands (`!` / `!!`) inside a local [Gondolin](https://github.com/earendil-works/gondolin) micro-VM.

The host working directory is mounted read-write at `/workspace`. Changes there write through to the host. Additional host directories can be mounted read-only. The VM uses a temporary copy-on-write root disk and is closed on session shutdown or reload.

## Requirements

- Node.js 24 or newer.
- QEMU installed on the host (for example, `brew install qemu` on macOS or `sudo apt install qemu-system` on Debian/Ubuntu).
- A host supported by Gondolin, typically macOS or Linux. Gondolin handles its guest image/cache; the first VM startup may need network access to obtain the image.

## Installation

Install directly from GitHub:

```bash
pi install git:github.com/thecookiezen/pi-ironbox
```

For reproducible installs, pin a Git tag, for example `git:github.com/thecookiezen/pi-ironbox@v0.1.0`.

To use a local checkout:

```bash
cd /path/to/pi-ironbox
npm ci --ignore-scripts
npm run build

cd /path/to/project
pi -e /path/to/pi-ironbox
```

Persist the local installation with `pi install /path/to/pi-ironbox`. Use `pi install --local <source>` for a project-specific installation. Remove or disable the old Gondolin example extension first: loading both registers the same tools and command twice.

Run `/gondolin` to see VM status, mount paths, shell, and disk configuration.

## Package structure

```text
pi-ironbox/
├── package.json             # Pi manifest, runtime dependency, build scripts
├── package-lock.json        # Independent dependency lockfile
├── src/
│   ├── index.ts             # Default ExtensionAPI factory
│   └── mounts.ts            # Global configuration and mount validation
├── dist/                    # Generated ESM and declarations (not committed)
├── test/
│   ├── mounts.test.ts        # Configuration and provider tests
│   ├── tools.test.ts         # Tool routing with a fake VM and real providers
│   └── package.test.mjs      # Compiled export and real Pi loader tests
├── tsconfig.json
├── tsconfig.build.json
├── vitest.config.ts
├── biome.json
├── .github/workflows/ci.yml
├── README.md
└── LICENSE
```

Pi loads `src/index.ts` through the `pi.extensions` manifest. Keeping this entry as TypeScript makes Git installs work without a build hook: Pi installs runtime dependencies but does not run package lifecycle scripts or install development dependencies. The separate build emits `dist/index.js` and declarations; the package's standard ESM export points there. npm releases include both source and built files.

Gondolin is the runtime dependency. Pi is a peer dependency and an exact-version development dependency for building and testing.

## Additional read-only directories

Create `~/.pi/agent/gondolin.json`:

```json
{
  "rootfsSize": "8G",
  "readOnlyPaths": [
    "~/reference-docs",
    "/opt/shared-library"
  ]
}
```

If `PI_CODING_AGENT_DIR` is set, put `gondolin.json` in that directory instead. This is an extension-specific configuration file. Only global configuration is read; projects cannot grant themselves access to additional host directories.

- Entries must be existing directories, specified as absolute paths or paths starting with `~/`. Relative paths and environment-variable expansion are not supported.
- Each directory is mounted at the same absolute path in the guest. For example, `~/reference-docs` becomes `/Users/yourname/reference-docs` on macOS. Use the expanded absolute path in file tools and shell commands; the guest's `~` is not the host's home directory.
- All extra mounts are read-only, including access through shell commands. The project at `/workspace` remains read-write.
- Parent directories of the current host workspace are allowed. For example, mounting `/Users/yourname/tools` read-only while working in `/Users/yourname/tools/pi` exposes the project read-only at its original absolute path and read-write at `/workspace`. File tools preserve paths on the read-only mount; use relative paths or `/workspace/...` to modify the project. User shell commands (`!` and `!!`) still start in writable `/workspace`.
- The workspace itself and directories inside it are rejected as extra read-only mounts, including symlink aliases. Guest mount paths that overlap `/workspace` are also rejected.
- Duplicate normalized paths are mounted once. Symlink entries retain their configured guest path and mount the resolved host directory.
- A missing file, `{}`, or an empty list keeps the original workspace-only behavior. Invalid configuration or unavailable directories prevent VM startup and report an error; mounts are not silently skipped.

Configuration is loaded when the VM starts. Restart Pi or use `/reload` after changing it. Run `/gondolin` to see the active mount list and configuration path. The extra mount paths are also included in the agent's system prompt.

## VM disk and Python builds

The extension uses an **8 GB copy-on-write root disk** by default, rather than the small base image's original capacity. Set `rootfsSize` in `gondolin.json` to change it, for example `"16G"` or `"8192M"`. Values must be positive integer strings, optionally followed by `K`, `M`, `G`, or `T` (powers of 1024); a string without a suffix is a byte count. This is a minimum virtual disk size, not an upfront allocation of that much host storage.

Temporary directories, including `/tmp`, are backed by this disk rather than memory-limited tmpfs mounts. Both agent and user shell commands use `TMPDIR=/tmp`; the host's temporary directory is not forwarded. A shell command can still select a different guest temporary directory with an inline assignment.

The larger disk does not install a compiler automatically. For Python packages that compile native extensions, run inside the VM:

```bash
apk add --no-cache build-base python3-dev
python3 -m venv /workspace/.venv-gondolin
/workspace/.venv-gondolin/bin/python -m pip install --no-cache-dir graphifyy
```

Virtual environment contains Alpine Linux packages; do not reuse your host's `.venv`. The root disk, installed build tools, and disk-backed temporary files are discarded when the VM closes, including on `/reload`. Files under `/workspace`, including `.venv-gondolin`, remain on the host. Install required system packages again after restarting the VM.

`/gondolin` shows the configured root disk size and temporary-directory policy. Restart Pi or use `/reload` for a changed size to take effect.

## Find results

Gondolin's `find` returns absolute guest paths, so results can be passed directly to `read` without reconstructing the search root:

```text
find({ "pattern": "*.ts" })
→ /workspace/src/app.ts

find({ "pattern": "*.md", "path": "/opt/shared-library" })
→ /opt/shared-library/docs/API.md

read({ "path": "/opt/shared-library/docs/API.md" })
```

Without `path`, find searches only `/workspace`. Specify an additional mount's absolute path to search it; separate mounts need separate find calls. Glob patterns remain relative to the chosen search directory.

Read-only access still exposes directory contents to the agent. Mount only directories you intend to share; avoid mounting credentials or your entire home directory. Configured guest paths can shadow directories in the VM, so avoid paths such as `/etc` and `/usr` unless intentional.

## Security boundaries

This extension routes the seven listed tools and user shell commands; it does **not** sandbox Pi itself, other extensions, custom tools, or the model provider. Pi extensions execute with host permissions. Network access follows Gondolin's defaults; this extension does not add a network allowlist.

Shell operations forward the environment supplied by Pi, except for `TMPDIR`. Do not assume host credentials or environment variables are hidden from guest commands. Writable workspace files can be changed or deleted by the agent. Read-only mounts prevent writes, not disclosure of their contents. Review projects and mounted directories before granting access.

## Development

```bash
npm ci --ignore-scripts
npm run check
npm run build
npm test
npm pack --dry-run --ignore-scripts
```

`npm run check` runs Biome and TypeScript. `npm run build` emits unbundled ESM with rewritten relative imports and declarations. `npm test` builds, runs the Vitest suite, and validates the compiled entry and manifest using Pi's actual extension loader.

To test a real VM manually, load the checkout from a disposable project with `pi -e /path/to/pi-ironbox`. Check `/gondolin`, `!pwd`, workspace writes, and denied writes on an extra read-only mount.

## License and origin

MIT. Copyright notices for Mario Zechner and thecookiezen.com are retained in [LICENSE](LICENSE).

Extracted from the Gondolin example and its tests in [earendil-works/pi](https://github.com/earendil-works/pi/tree/main/packages/coding-agent/examples/extensions/gondolin). This package is maintained independently by thecookiezen and is not an official Earendil extension.
