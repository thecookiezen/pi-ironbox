# Pi Ironbox

Pi Ironbox is a Pi extension that runs the agent's tools and shell commands inside a Gondolin micro-VM.

## Language

**Session**:
The Ironbox side of one Pi session. It owns the lifecycle of the **Guest** — booting, shutting down, and rebuilding it — and offers at most one running Guest at a time.
_Avoid_: VM lifecycle, session manager, sandbox lifecycle

**Guest**:
A Gondolin VM that Ironbox has prepared: its **Workspace**, **read-only mounts**, **overlays**, and shell are in place and its **image** has been confirmed. Tools and shell commands only ever run in a Guest, through its file operations, shell, and search — never in a half-prepared VM.
_Avoid_: VM, sandbox, container

**Workspace**:
The host working directory, mounted read-write at `/workspace` in the **Guest**. It is the only writable route to the project.
_Avoid_: project directory, cwd, the mount

**Read-only mount**:
A host directory declared in `gondolin.json` and exposed at the same path in the **Guest**, readable by the agent but never writable.
_Avoid_: extra mount, additional directory, bind mount

**Overlay**:
A writable merged view of one or more host directories inside the **Guest**. Changes land in its **upper layer** and vanish when the Guest stops; host files never change.
_Avoid_: shadow, copy-on-write view, writable mount

**Lower layer**:
A host directory that supplies the read-only content of an **Overlay**. With several lower layers, the first one wins.
_Avoid_: source directory, backing directory

**Upper layer**:
The temporary, guest-local layer that receives every change made through an **Overlay**.
_Avoid_: scratch layer, diff, write layer

**Image**:
The guest operating system a **Guest** boots: Gondolin's default image, an image selected by path or selector, or a **Prepared image**.
_Avoid_: rootfs, disk, root disk (that is the temporary copy-on-write disk a Guest writes to)

**Prepared image**:
An **Image** built once from Gondolin's default image plus the Alpine packages declared in `gondolin.json`, kept in the cache, and booted behind a disposable root disk in every **Session**.
_Avoid_: provisioned image, custom image, built image

**Confirmation**:
The check, before a **Guest** is published, that the booted **Prepared image** has every declared package. An image that fails it is removed from the cache and never booted again.
_Avoid_: verification, package check, post-boot check

**Rebuild**:
Building the **Prepared image** again regardless of the cache, replacing the cached one, and booting a new **Guest** from it. Requests for the Guest wait until a rebuild has ended.
_Avoid_: refresh, force build, re-provision

**Guest path**:
A path inside the **Guest**. The host **Workspace** appears as `/workspace`; **read-only mounts** and **overlays** keep their configured paths.
_Avoid_: VM path, sandbox path

**Host path**:
A path on the host running Pi, as opposed to a **Guest path**.
_Avoid_: local path, real path

**Kept VM**:
A Gondolin VM that outlives the **Session** that booted it, so that other Pi sessions in the same **Workspace** and later runtimes of the same process use it instead of booting one. Only `keepVmAlive` asks for it.
_Avoid_: shared VM, persistent VM, daemon

**Owner**:
The Pi process that booted a **Kept VM** and keeps it running. The VM ends when the owner quits.
_Avoid_: host, server, primary

**Joiner**:
A Pi process that runs its **Guest** in a **Kept VM** the **Owner** keeps, instead of booting one. It detaches from the VM without ending it.
_Avoid_: client, attacher, secondary, follower
