# Pi Ironbox

[![CI](https://github.com/thecookiezen/pi-ironbox/actions/workflows/ci.yml/badge.svg)](https://github.com/thecookiezen/pi-ironbox/actions/workflows/ci.yml)

A standalone [Pi](https://github.com/earendil-works/pi) extension that runs `read`, `write`, `edit`, `bash`, `find`, `grep`, `ls`, and user shell commands (`!` / `!!`) inside a local [Gondolin](https://github.com/earendil-works/gondolin) micro-VM.

The host working directory is mounted read-write at `/workspace`. Changes there write through to the host. Additional host directories can be mounted read-only, or exposed through overlays that combine read-only host content with a writable view whose changes stay inside the VM. The VM uses a temporary copy-on-write root disk and is closed on session shutdown or reload.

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

Run `/gondolin` to see VM status, mount paths, overlays, shell, and disk configuration.

## Package structure

```text
pi-ironbox/
├── package.json             # Pi manifest, runtime dependency, build scripts
├── package-lock.json        # Independent dependency lockfile
├── src/
│   ├── index.ts             # Default ExtensionAPI factory
│   ├── mounts.ts            # Global configuration, mount validation, and overlay plans
│   └── overlays.ts          # Guest-side OverlayFS initialization
├── dist/                    # Generated ESM and declarations (not committed)
├── test/
│   ├── mounts.test.ts        # Configuration, mount, and overlay plan tests
│   ├── overlays.test.ts      # Guest initialization commands against a recording VM
│   ├── tools.test.ts         # Tool routing and lifecycle with a fake VM and real providers
│   ├── overlay-mount.test.ts # Real OverlayFS mounts (opt-in, needs root)
│   ├── overlay-scenario.ts    # Shell scenario shared by the suites that see a real merged view
│   ├── vm.test.ts            # Real Gondolin VM end to end (opt-in)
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
- The workspace itself and directories inside it are rejected as extra read-only mounts, including symlink aliases. Guest mount paths that overlap `/workspace` are also rejected, as are paths over the internal overlay storage below `/run/pi-ironbox` and `/var/lib/pi-ironbox`.
- Duplicate normalized paths are mounted once. Symlink entries retain their configured guest path and mount the resolved host directory.
- A missing file, `{}`, or an empty list keeps the original workspace-only behavior. Invalid configuration or unavailable directories prevent VM startup and report an error; mounts are not silently skipped.

Configuration is loaded when the VM starts. Restart Pi or use `/reload` after changing it. Run `/gondolin` to see the active mount list and configuration path. The extra mount paths are also included in the agent's system prompt.

## Overlays: writable views of read-only host directories

Build tools often need a writable directory even when most of its content already exists on the host. An overlay exposes one or more host directories as read-only lower layers and mounts a writable merged view at a guest path. New files, modifications, deletions, and renames affect only a guest-local upper layer on the temporary root disk. Host files are never changed, and the changes disappear when the VM closes, including on `/reload`.

```json
{
  "rootfsSize": "16G",
  "readOnlyPaths": [
    "~/reference-docs"
  ],
  "overlays": [
    {
      "name": "maven-cache",
      "lowerPaths": ["~/.m2/repository"],
      "guestPath": "/root/.m2/repository"
    }
  ]
}
```

With this configuration Maven uses the host repository online: artifacts already present are reused, new downloads and repository metadata land in the guest only, and the sibling `~/.m2/settings.xml` is not exposed. The feature is generic and is not tied to Maven.

- `name` is a unique identifier used in diagnostics and generated internal paths. It must be 1–64 characters of letters, digits, `.`, `-`, or `_`, starting with a letter or digit.
- `lowerPaths` is a non-empty list of existing host directories, specified as absolute paths or paths starting with `~/`. Relative paths and environment-variable expansion are not supported. With several entries the first one takes precedence; a directory listed twice is used once.
- `guestPath` is the absolute guest path of the writable merged view. It is rejected when it is relative, overlaps another overlay, overlaps `/workspace` or a read-only mount, shadows a system location of the guest (for example `/etc`, `/usr`, `/var`, `/run`, `/proc`, or `/` itself), or overlaps the internal storage below `/run/pi-ironbox` and `/var/lib/pi-ironbox`. A target that already exists in the guest must be empty or absent: startup fails otherwise instead of hiding the guest's own files.
- The lower directories are not exposed at their host paths. Use `guestPath` in file tools and shell commands. The guest's `~` is `/root` and unrelated to the host home directory.
- A lower directory may live inside the writable workspace. The overlay then shows those files read-only while `/workspace` remains the way to modify them.

Configuration is loaded when the VM starts. Each lower directory is mounted read-only at an internal guest path, OverlayFS combines them at `guestPath` once the VM has booted, and the VM is reported ready only after every overlay is in place. All file tools and shell commands observe the same merged view. If the guest cannot provide OverlayFS or a mount fails, startup fails with an error naming the overlay and the VM is closed; there is no fallback to read-only or writable host access.

`/gondolin` lists each overlay with its target, host sources, and write behavior, and the agent's system prompt describes the merged paths. Search an overlay with `find` or `grep` by passing its `guestPath`, as for any additional mount.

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

Without `path`, find searches only `/workspace`. Specify an additional mount's or overlay's absolute path to search it; separate mounts need separate find calls. Glob patterns remain relative to the chosen search directory.

Read-only access still exposes directory contents to the agent. Mount only directories you intend to share; avoid mounting credentials or your entire home directory. Configured guest paths can shadow directories in the VM, so avoid paths such as `/etc` and `/usr` unless intentional.

## Security boundaries

This extension routes the seven listed tools and user shell commands; it does **not** sandbox Pi itself, other extensions, custom tools, or the model provider. Pi extensions execute with host permissions. Network access follows Gondolin's defaults; this extension does not add a network allowlist.

Shell operations forward the environment supplied by Pi, except for `TMPDIR`. Do not assume host credentials or environment variables are hidden from guest commands. Writable workspace files can be changed or deleted by the agent. Read-only mounts prevent writes, not disclosure of their contents. Review projects and mounted directories before granting access.

Overlays protect the host from modification, not from disclosure. Everything in a lower directory, including cached private artifacts, becomes readable inside the VM. Overlapping configuration can expose sensitive files independently of an overlay: a read-only mount of `~/.m2` exposes `settings.xml` even when the overlay only covers `~/.m2/repository`, and a lower directory inside the workspace is also reachable through `/workspace`. Overlays, like read-only mounts, can only be configured globally; projects cannot grant themselves additional host access.

## Development

```bash
npm ci --ignore-scripts
npm run check
npm run build
npm test
npm pack --dry-run --ignore-scripts
```

`npm run check` runs Biome and TypeScript. `npm run build` emits unbundled ESM with rewritten relative imports and declarations. `npm test` builds, runs the Vitest suite, and validates the compiled entry and manifest using Pi's actual extension loader.

Two suites are skipped by default because they need privileges or a hypervisor:

- `PI_IRONBOX_MOUNT_TESTS=1` mounts real OverlayFS overlays with the guest initialization commands. It requires a root Linux process that may mount filesystems, for example a Gondolin guest or a privileged container.
- `PI_IRONBOX_TEST_VM=1` boots real Gondolin VMs through the extension and verifies the overlay behavior end to end. It requires QEMU/KVM or libkrun on the host and downloads the guest image on first use.

To test a real VM manually, load the checkout from a disposable project with `pi -e /path/to/pi-ironbox`. Check `/gondolin`, `!pwd`, workspace writes, denied writes on an extra read-only mount, and that a file created through an overlay is gone after `/reload`.

## License and origin

MIT. Copyright notices for Mario Zechner and thecookiezen.com are retained in [LICENSE](LICENSE).

Extracted from the Gondolin example and its tests in [earendil-works/pi](https://github.com/earendil-works/pi/tree/main/packages/coding-agent/examples/extensions/gondolin). This package is maintained independently by thecookiezen and is not an official Earendil extension.
