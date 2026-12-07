# Pi Ironbox

[![CI](https://github.com/thecookiezen/pi-ironbox/actions/workflows/ci.yml/badge.svg)](https://github.com/thecookiezen/pi-ironbox/actions/workflows/ci.yml)

A standalone [Pi](https://github.com/earendil-works/pi) extension that runs `read`, `write`, `edit`, `bash`, `find`, `grep`, `ls`, and user shell commands (`!` / `!!`) inside a local [Gondolin](https://github.com/earendil-works/gondolin) micro-VM.

The host working directory is mounted read-write at `/workspace`. Changes there write through to the host. Additional host directories can be mounted read-only, or exposed through overlays that combine read-only host content with a writable view whose changes stay inside the VM. Alpine packages declared in the configuration are built into a prepared guest image once and available in every session. The VM uses a temporary copy-on-write root disk and is closed on session shutdown or reload, unless [`keepVmAlive`](#sharing-one-vm-between-pi-sessions) keeps it up for other Pi sessions in the directory.

## Requirements

- Node.js 24 or newer.
- QEMU installed on the host (for example, `brew install qemu` on macOS or `sudo apt install qemu-system` on Debian/Ubuntu).
- A host supported by Gondolin, typically macOS or Linux. Gondolin handles its guest image/cache; the first VM startup may need network access to obtain the image.
- To [prepare images](#prepared-images-guest-packages) with `provision.packages`: Gondolin's build tools, `lz4` and `e2fsprogs`. Images selected with `image` need nothing beyond QEMU.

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

Run `/gondolin` to see VM status, mount paths, overlays, shell, disk configuration, and the image in use. `/gondolin image rebuild` and `/gondolin image logs` manage a [prepared image](#prepared-images-guest-packages).

## Package structure

```text
pi-ironbox/
├── package.json             # Pi manifest, runtime dependency, build scripts
├── package-lock.json        # Independent dependency lockfile
├── src/
│   ├── index.ts             # Extension factory and its production wiring: Pi's tools, command, and events over the Guest
│   ├── guest.ts             # The Guest's files: path rule, file operations, shell, and search over a VM
│   ├── session.ts           # The Guest's lifecycle: boot, shutdown, rebuild, and what it publishes
│   ├── peers.ts             # Which Pi process boots the VM for a workspace and which joins it: the registry and its election
│   ├── joiner.ts            # A joined VM: the owner's guest over Gondolin's session IPC, and the configured mounts from the host
│   ├── kept.ts              # The VMs a Pi process keeps for its next runtime across /reload
│   ├── mounts.ts            # Global configuration, mount validation, and overlay plans
│   ├── overlays.ts          # Guest-side OverlayFS initialization
│   ├── provisioning.ts      # Image selection and its Gondolin adapter; the prepared image's cache, confirmation, and eviction
│   └── lock.ts              # Cross-process lock over a lock file
├── dist/                    # Generated ESM and declarations (not committed)
├── test/
│   ├── mounts.test.ts        # Configuration, mount, and overlay plan tests
│   ├── overlays.test.ts      # Guest initialization commands against a recording VM
│   ├── tools.test.ts         # Pi wiring: each tool reaches the Guest, command and prompt text, image commands
│   ├── guest.test.ts         # Path rule, file operations, shell, find, and grep over a recording guest
│   ├── guest-fixture.ts      # The recording guest shared by the tool, guest, and session suites
│   ├── session.test.ts       # Boot order, failures, shutdown, and rebuild with fake dependencies
│   ├── kept-vm.test.ts       # keepVmAlive through the extension: boot or join, kept across a replaced runtime, lost with its owner
│   ├── peers.test.ts         # The registry: who boots, who joins, and what a joiner reaches, over real files with Gondolin's IPC faked
│   ├── peers-fixture.ts      # In-memory peers, and Gondolin's session registry and attach IPC as fakes
│   ├── provisioning.test.ts   # Image selection, cache, locking, publishing, confirmation, and eviction with a fake builder
│   ├── image-fixture.ts       # Fake guest images and package databases shared by the suites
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

Build tools often need a writable directory even when most of its content already exists on the host. An overlay exposes one or more host directories as read-only lower layers and mounts a writable merged view at a guest path. New files, modifications, deletions, and renames affect only a guest-local upper layer on the temporary root disk. Host files are never changed, and the changes disappear when the VM closes, including on `/reload` unless [`keepVmAlive`](#sharing-one-vm-between-pi-sessions) keeps the VM up.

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

## Prepared images: guest packages

Packages installed with `apk add` live on the temporary root disk, so they are gone once the VM closes: after a shutdown, or a `/reload` that does not keep it up (`keepVmAlive`). To have them in every session, declare them in `gondolin.json`:

```json
{
  "rootfsSize": "16G",
  "provision": {
    "packages": ["openjdk21", "maven", "git", "build-base"]
  }
}
```

- `packages` holds Alpine package names as listed at <https://pkgs.alpinelinux.org/packages>; both the `main` and `community` repositories are enabled. Version constraints (`git=2.47.1`), repository suffixes (`git@community`), and options are not supported. Order and repetitions do not matter: the set of names identifies the image.
- `image` and `provision` cannot be combined: one selects an existing image, the other builds one.
- As for every setting, only this global file is read. A project cannot declare packages, select an image, or trigger a build.

### What happens at startup

1. The first session that needs the VM builds the image with Gondolin's builder, from Gondolin's default build configuration with the declared packages added to its default package list. The status line shows the build's progress and `/gondolin image logs` its output. Large packages such as a JDK take several minutes.
2. The finished image is verified against the checksums in its manifest and published to the cache in one step.
3. Every session, later ones and `/reload` included, boots the cached image behind the same temporary copy-on-write root disk; `rootfsSize` applies as before. Session writes, including further `apk add`, stay on the temporary disk.
4. Before the VM is reported ready, Ironbox confirms in the booted guest that every declared package is installed. Gondolin's builder only logs a warning for a package it cannot resolve, so a typo fails startup with the package's name, and the incomplete image is removed from the cache.

### The cache

Images live in `~/.cache/pi-ironbox` (`$XDG_CACHE_HOME/pi-ironbox` when that variable is set): one directory per image below `images/`, the build log below `logs/`, and `locks/` and `staging/` while builds run. With `keepVmAlive`, `registry/` holds one entry per shared VM, naming the process that keeps it. An image's key is the SHA-256 of its build inputs: the target architecture, the Gondolin version, and the resolved build configuration. A change to any of them selects a new image and leaves the previous one in place; delete its directory to reclaim the space.

Several Pi sessions can start at once. A lock file per image leaves one build at a time; the other sessions wait for it and reuse its result. A lock left behind by a process that died is taken over. A lock that a live process holds for more than 30 minutes produces an error naming the lock file to remove.

### Selecting an existing image

```json
{
  "rootfsSize": "16G",
  "image": "/absolute/path/to/java-dev-image"
}
```

`image` boots an image you already have instead of Gondolin's default. It is either an absolute directory path (or one starting with `~/`) holding a complete image, such as the output directory of `gondolin build` (`manifest.json`, `vmlinuz-virt`, `initramfs.cpio.lz4`, and `rootfs.ext4`), or a Gondolin image selector: a `name:tag` or build id from Gondolin's local image store, for example the tag given to `gondolin build --tag`. Gondolin downloads a selector that is not in the store yet. Relative paths are rejected, because Gondolin resolves them against the working directory, which would let the project choose the guest system. The image must exist and be complete when the VM starts; nothing is built, and no packages are checked.

### Diagnostics

- `/gondolin` shows the image in use and how the cache was used: built this session, or reused with its build time.
- `/gondolin image rebuild` builds the declared image again, replaces the cached one, and restarts the VM from the rebuilt image once the agent is idle. Without `provision.packages` it explains that there is nothing to rebuild.
- `/gondolin image logs` shows the location and the last lines of the latest build log, also after a failed build or when an image was removed from the cache for lacking a package. The complete log stays at the path it prints.

### Build prerequisites

Gondolin builds the image on the host, not inside the Ironbox VM. It needs:

- Network access to Alpine's package mirrors and to GitHub releases (the libkrunfw kernel and Gondolin's sandbox helper binaries).
- `mke2fs` from e2fsprogs, `cpio`, and `lz4`: `brew install lz4 e2fsprogs` on macOS, `sudo apt install lz4 cpio e2fsprogs` on Debian or Ubuntu.
- No container runtime for the usual case. Ironbox builds for the host's own architecture, which Gondolin does natively on macOS and Linux. Docker or Podman are needed only for cross-architecture builds, OCI base images, and post-build commands, none of which Ironbox configures.

Gondolin keeps downloaded packages in `~/.cache/gondolin/build`, so rebuilds and images with overlapping packages are faster.

### Security and limits

- Only package names go into the build configuration. Ironbox sets no image environment variables, copies no host files, and runs no build scripts, so host credentials and credential-bearing environment variables are never part of an image. Gondolin's builder downloads packages and extracts them into the root filesystem; it executes nothing from them.
- The build runs with your host's permissions and network access, like `gondolin build`, outside the sandbox Ironbox provides for agent commands. Treat package names as a decision about what is downloaded to the host.
- A matching cache key means the same inputs, not the same bytes. Alpine's repositories move and Gondolin refreshes its package index after a day, so two builds of one configuration can differ. A cached image stays exactly as built until it is rebuilt.
- An image selected with `image` is booted as is. It is the guest system, so use images you trust as you trust Gondolin's default.

## Sharing one VM between Pi sessions

Booting a VM takes a few seconds, and a second Pi started in the same directory boots another. With `keepVmAlive`, the Pi processes that work in the same directory with the same configuration share one VM instead:

```json
{
  "keepVmAlive": true
}
```

- The first process that needs the VM boots it and keeps it: the owner. A later process attaches to it over Gondolin's session IPC and uses it without booting, building an image, or preparing anything: a joiner. The status line reports when a process waits for another that is still starting the VM.
- The VM lives as long as its owner. A joiner that quits only detaches from it. When the owner quits or dies, the VM goes with it: calls in flight in joiners fail, and the next command in each joiner boots a VM of its own, which later processes then join.
- `/reload`, `/new`, `/resume`, and `/fork` replace Pi's extension runtime within the same process. The VM is kept across them and taken over by the next runtime, so nothing is booted again. When the configuration or the working directory changed in the meantime, the kept VM is closed and a new one is booted.
- A VM is shared for what it was booted from: the working directory, the read-only mounts, overlays, `rootfsSize`, and the image selection. Processes whose configuration differs keep a VM of their own.
- Processes that start at once race safely: one boots while the others wait for it and join. An owner that crashed leaves its registry entry behind; the next process takes the entry over and boots.

The configured mounts behave as in the owner's VM. Every process serves the workspace, the read-only directories, and the overlay lower layers from the host itself, read-only ones refusing writes as before. Everything else in the guest, such as its system files, `/tmp`, and an overlay's merged view, is reached through shell commands run in the owner's VM, so all processes observe the same guest: a file one of them writes under `/tmp` or an overlay is there for the others.

Because the guest is shared, so is everything in it: files written outside `/workspace`, packages installed with `apk add`, background processes, and the network are common to all joined sessions. `/gondolin` reports that sharing is on. `/gondolin image rebuild` in a joiner boots a VM of its own from the rebuilt image and registers it for later processes; the previous owner keeps its VM until it quits.

The registry that names each owner lives in `registry/` below the cache directory. Entries of processes that died are removed by the next process that starts.

## VM disk and Python builds

The extension uses an **8 GB copy-on-write root disk** by default, rather than the small base image's original capacity. Set `rootfsSize` in `gondolin.json` to change it, for example `"16G"` or `"8192M"`. Values must be positive integer strings, optionally followed by `K`, `M`, `G`, or `T` (powers of 1024); a string without a suffix is a byte count. This is a minimum virtual disk size, not an upfront allocation of that much host storage.

Temporary directories, including `/tmp`, are backed by this disk rather than memory-limited tmpfs mounts. Both agent and user shell commands use `TMPDIR=/tmp`; the host's temporary directory is not forwarded. A shell command can still select a different guest temporary directory with an inline assignment.

The larger disk does not install a compiler automatically. Declare the packages in `provision.packages` to have them in every session, or, for Python packages that compile native extensions, install them for this session inside the VM:

```bash
apk add --no-cache build-base python3-dev
python3 -m venv /workspace/.venv-gondolin
/workspace/.venv-gondolin/bin/python -m pip install --no-cache-dir graphifyy
```

Virtual environment contains Alpine Linux packages; do not reuse your host's `.venv`. The root disk, installed build tools, and disk-backed temporary files are discarded when the VM closes, including on `/reload` unless [`keepVmAlive`](#sharing-one-vm-between-pi-sessions) keeps the VM up. Files under `/workspace`, including `.venv-gondolin`, remain on the host. Install required system packages again after restarting the VM, unless they are declared in `provision.packages`.

`/gondolin` shows the configured root disk size and temporary-directory policy. Restart Pi or use `/reload` for a changed size or for newly declared packages to take effect; the latter builds an image first.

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

With [`keepVmAlive`](#sharing-one-vm-between-pi-sessions), every joined Pi session shares one guest with its owner, so nothing in the guest is private between them, and each session acts with the permissions of the user that started it.

[Preparing images](#prepared-images-guest-packages) and selecting one run outside the guest sandbox. `provision.packages` names packages for Gondolin's builder to download and extract on the host; no host files, environment variables, or scripts go into the image, but the build uses the host's network and tooling. `image` boots a directory or store image you name; it is the guest system, so use images you trust. Both settings are global: a project can neither declare packages nor choose an image, and nothing is built or downloaded unless the global configuration asks for it.

## Development

```bash
npm ci --ignore-scripts
npm run check
npm run build
npm test
npm pack --dry-run --ignore-scripts
```

`npm run check` runs Biome and TypeScript. `npm run build` emits unbundled ESM with rewritten relative imports and declarations. `npm test` builds, runs the Vitest suite, and validates the compiled entry and manifest using Pi's actual extension loader.

Suites that need privileges, a hypervisor, or build tools are skipped by default:

- `PI_IRONBOX_MOUNT_TESTS=1` mounts real OverlayFS overlays with the guest initialization commands. It requires a root Linux process that may mount filesystems, for example a Gondolin guest or a privileged container.
- `PI_IRONBOX_TEST_VM=1` boots real Gondolin VMs through the extension and verifies the overlay behavior and a second Pi process joining a kept VM end to end. It requires QEMU/KVM or libkrun on the host and downloads the guest image on first use.
- `PI_IRONBOX_TEST_IMAGE_BUILD=1`, together with `PI_IRONBOX_TEST_VM=1`, also builds a real image with one small package through the extension: it is reused after a shutdown and its root filesystem is unchanged by session writes. It additionally needs the [build prerequisites](#build-prerequisites).

To test a real VM manually, load the checkout from a disposable project with `pi -e /path/to/pi-ironbox`. Check `/gondolin`, `!pwd`, workspace writes, denied writes on an extra read-only mount, and that a file created through an overlay is gone after `/reload`. With `provision.packages` set, the first start builds an image; check its progress in the status line, `/gondolin image logs`, and that a declared command still works after `/reload` without reinstalling.

## License and origin

MIT. Copyright notices for Mario Zechner and thecookiezen.com are retained in [LICENSE](LICENSE).

Extracted from the Gondolin example and its tests in [earendil-works/pi](https://github.com/earendil-works/pi/tree/main/packages/coding-agent/examples/extensions/gondolin). This package is maintained independently by thecookiezen and is not an official Earendil extension.
