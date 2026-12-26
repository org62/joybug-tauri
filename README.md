<div align="center">

<img src="src-tauri/icons/128x128.png" alt="Joybug" width="120" />

# Joybug

**A modern Windows debugger for x64 and ARM64, with a UI that's a pleasure to work in.**

![Platform](https://img.shields.io/badge/platform-Windows-0078D4)
![Architecture](https://img.shields.io/badge/arch-x64%20%7C%20ARM64-6E4AFF)
![Rust](https://img.shields.io/badge/backend-Rust-CE422B)
![Tauri](https://img.shields.io/badge/shell-Tauri%20v2-24C8DB)
![React](https://img.shields.io/badge/UI-React%2018-61DAFB)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/ui-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/ui-light.png">
  <img alt="Joybug paused at the loader breakpoint in cmd.exe — modules, disassembly with quick emulation, registers and call stack" src="docs/images/ui-dark.png">
</picture>

---

## Why Joybug

**A UI you can arrange.** Dockable, tiled panels you drag where you want them — and that stay there, per session. A `Ctrl+K` command palette that reaches every panel and every debug action. Both **WinDbg and x64dbg keybinding presets** ship side by side, fully rebindable, so you don't have to relearn anything. Light and dark themes, UI zoom, and drag-and-drop an EXE onto the window to start debugging it. Under the hood it's a native Rust binary rendering through the OS WebView, so it stays light.

**ARM64 Windows feels at home.** ARM64 gets the same attention as x64 throughout — the disassembler, the register views (NEON `V0`–`V31` alongside x64's XMM), hardware breakpoints and watchpoints, the emulator, and the PE parser. CI builds and runs the E2E suite on both ARM64 and x64 Windows runners, so the two stay in step.

**Analysis built in.** CPU emulation, module-wide code coverage, inline-hook detection, and Cheat Engine-style memory scanning are all dock tabs, ready when you want them — and anything you'd rather not run on your own machine can be detonated inside a disposable Windows Sandbox with ETW tracing on. Joybug borrows liberally from the tools it admires; see [Prior art & inspiration](#prior-art--inspiration).

---

## Features

### Analysis

- **Pseudocode** — a built-in decompiler ([Kuna](https://github.com/Noelo-Lab/kuna), a Rust port of Ghidra's, linked into the exe). The function you are stopped in — or any instruction you click — as C-like text, named from the loaded symbols, with the current line marked and every line tied to its instructions: click through to the disassembly, set a breakpoint from the gutter. Works on a file with no process too, in the image viewer.
- **Emulation** — Unicorn-backed forward emulation of the *live* process state. A footer under the disassembly answers "where does this land, which syscall does it hit, which module does it transition to" without letting the target run. Five modes: basic, instruction trace, basic block, stop on module transition, and stop on first syscall.
  Emulation runs the original instructions under Joybug's software breakpoints without disarming them. An `INT3` in the program itself stops emulation at that instruction.
  **Stop emulation** in the live session header cancels the current pause’s probe and discards its queued probes. It does not resume or terminate the target, or change your probe settings. The badge says **Stopping emulation** while a native call returns or the worker cleans up. Automatic probes may run again on the next stop, even at the same instruction.
- **Image Patches** — continuously diffs every loaded module's executable sections against its on-disk PE. Inline hooks, EDR/AV detours, packers, and self-modifying code get highlighted right in the disassembly and listed in their own panel, with one-click restore of the original bytes. Because it diffs against the on-disk image rather than tracking your own edits, it surfaces changes you didn't make as well as ones you did.
- **Code Explorer** — a module-wide execution map. Arms coverage breakpoints across every function in a module and shows live hit counts, first-execution ordering, and which threads hit what — a workflow that usually means reaching for DynamoRIO, Pin, or Lighthouse, available here as a tab.
  Setup is tied to the selected module load. If it unloads and another image takes its place, coverage is not armed on the replacement, even at the same address. In a non-invasive **Open** session without a confirmed load identity, attach the debugger before starting coverage.
- **Access Trace** — Cheat Engine's "find out what accesses this address," brought into a debugger. A silent hardware watchpoint accumulates every distinct accessing instruction — with symbol, disassembly, hit count and thread — while the target keeps running. On x64, where the CPU traps *after* the access, Joybug back-steps to attribute the real accessing instruction.
- **Scanning** — the Cheat Engine workflow, natively: an iterative value scanner (11 compare types including Unknown Initial Value and float tolerance), a multi-level pointer-path scanner with filter and rescan, and bookmarks whose frozen values the debug server keeps rewriting while the target runs. Plus a string scanner over selectable scopes (one module / all modules / readable / writable / executable / private / mapped / custom range) and byte-pattern search.
- **Bookmarks → Add Expression** — watch `Shape* hello_c!g_shape` as an expandable object or `(Shape* hello_c!g_shape)->origin.y` as a field. The address after `*` is the object itself, not a pointer slot. Live address inputs accept the same expressions: Go uses a field's value, so a pointer field leads to its pointee. Prefix the expression with `&` to go to the field's storage instead. Use `.` for inline fields, `->` for pointers, and `[10]` or `[0xA]` for fixed arrays. Indices default to decimal; addresses default to hex.
  **Export…** saves the target's entire bookmark list as JSON. **Import…** adds missing IDs without replacing existing bookmarks, even while stopped. Imported freezes start off. Module offsets and symbols follow the destination target; literal addresses stay fixed. Custom types are not bundled.

### Debugging

- **Stepping** — Go, Step Into / Over / Out, plus source-level Step Over Line and Step Into Line. At a Windows loader breakpoint or a program’s own `INT3`, **Go (Pass Exception)** lets the target handle the exception. Ordinary **Go** still handles it in the debugger. Passing an unhandled exception can terminate the target; Joybug’s own breakpoints and synthetic entry stops are not passable.
- **Exception rules** — add rules in Settings → Events and Exceptions. New rules default to Pass on first chance and Stop on second chance. Choose first-chance Stop to break on the initial notification.
- **Disassembly context** — the debugger and image viewer open at the requested instruction, with nearby code on both sides where available. Colored arrows beside the mnemonics connect relative jumps to loaded destinations; an up or down chevron means the destination instruction isn’t loaded. Hover either endpoint or the arrow itself to highlight one route and dim the others. Click the arrow to follow it, or click it on its destination row to return to its source. At a shared destination, hover the particular stem you want. Clicking the operand still follows the jump. Wheel over the listing, toolbar, or column headings to browse farther.
- **Disassembly Graph** — open it from **Windows** in a debug session or image viewer. Click an instruction in either pane to select it in both; this does not change the instruction pointer. In both views the execution arrow marks the resume PC; the event details retain the address that caused the stop. Branch labels distinguish taken, fallthrough, and conditional resume after an x86 breakpoint. Click a route to reveal its other end, drag empty space to pan, or Ctrl+wheel to zoom at the pointer. The floating overview pans live as you drag; move it by its grip or resize it from the top-left or bottom-right corner. The graph reflects live memory or applied image edits. Without unwind bounds it shows only reachable blocks from the requested address and marks the result partial.
- **Disassembly Help** — open it from **Windows** or right-click an instruction in the debugger or image viewer. Click a row to see what it does and how its bytes encode it. Type a mnemonic and choose x86, x64 or ARM64 to browse reference forms offline, even without a running process or an open file. **Follow disassembly** returns to the listing.
- **Following x64 indirect calls and jumps** — click a RIP-relative operand to follow the pointer stored in the live process. Back returns to the branch instruction. If the pointer is unavailable or null, the operand opens the slot in Memory instead. In the standalone PE reader it opens the slot in Hex; the file does not contain the loader’s resolved address.
- **Breakpoints** — software, single-shot, hardware (Execute / Write / ReadWrite, 1/2/4/8 bytes), and source-line, with naming, grouping, bulk enable/disable, and persistence across restarts.
  Use **Breakpoints → Add module breakpoint** to save a software breakpoint before launch or before its module loads. Enter the filename with extension (or the full target path if the name is ambiguous), then an exact symbol name or a hexadecimal RVA. If an enabled symbol cannot bind when its module loads, Joybug pauses on that real loader event and shows why. You can load matching debug symbols or continue; symbol arrival can arm the breakpoint but never resumes the target. Non-invasive sessions save the request without arming it.
- **Memory** — a hex editor you can open several of at once, with byte/word/dword/qword/float/pointer views, in-place writes, copy-as-hex/text/dump, and a region map with **semantic annotations** (module, section, TEB, PEB, heap, stack, `KUSER_SHARED_DATA`) instead of a wall of undifferentiated VADs.
- **Registers & stacks** — inline register editing, XMM / NEON / debug-register views, pointer dereference chains, and a scrollable, symbolized Call Stack for any thread.
- **Threads** — compact rows with expandable Windows thread names (legacy notifications and modern descriptions), Entry, TEB, sampled instruction pointer, queried suspend count (including debug freezes), priority, wait reason, Last Error, precise CPU times, creation time, and cycles. Windows listings never suspend or resume threads. Filter by name, ID, Entry/symbol, or main/current/event role without switching context; bulk actions affect only visible selected threads.
- **Symbols & types** — symbol-server integration with a configurable cache path, `_NT_SYMBOL_PATH` fallback, and an offline mode for air-gapped work. In **Modules**, right-click a module → **Load PDB from file…**. **Load** checks the GUID and age. If they differ or the module has no debug directory, **Force load… → Load anyway** skips that check. Wrong symbols can point to wrong addresses. Joybug remembers successful overrides for this target until you **Unload symbols**. See **Logs** for failures.
  The PDB source-line view warns when the on-disk source doesn't match the build. The live struct overlay supports PDB types, a `KUSER_SHARED_DATA` shortcut, and **user-defined types you paste in as C**. The TEB and PEB shortcuts pair each Windows address with its matching native or WOW64 ntdll layout; custom types still take precedence in ordinary name lookups.
  **Types → Custom Types → Import Header…** imports structs, unions and enums together, even with the process stopped. Use a standalone UTF-8 C11 header (up to 8 MiB) with 64-bit Windows layout. Only `<stddef.h>` and `<stdint.h>` are built in; packed layouts and bitfields aren't supported. Review matching names before replacing them across all sessions. An error leaves all saved types unchanged.
- **Patching** — an inline Keystone assembler (type `mov eax, 1` at an instruction), with NOP padding, undo, and grouped enable/disable.

### Sessions & targets

- **Launch, attach by PID, or open non-invasively** — a non-invasive session uses only `OpenProcess`: no `DebugActiveProcess`, so the usual debugger checks come up clean and detaching can't kill the target. Browse memory, modules, strings, and scans — then **promote it to a full attach in place** when you want breakpoints. Restart the target, or detach and leave it running.
- **Session activity** — beside the session status, finite work that lasts at least 300 ms shows its name, elapsed wall time (`m:ss`), and a count when several jobs of that kind overlap. Closing a panel does not hide work that is still running. An armed watchpoint or coverage session is not itself a job. These badges work with telemetry off.
- **Most panels keep working while the target runs.** An out-of-band connection pool means memory reads, module lists, symbol status, bookmark values, scans, and coverage all update live — you don't have to break in first.
- **PEB normalization** — a settings toggle restores the PEB fields Windows leaves in their "debugger attached" state (`BeingDebugged`, process-heap flags) so the target runs like a normally launched process. Not evasion: it removes the debug-heap's per-allocation slowdown, and stops code that reads `IsDebuggerPresent` (crash reporters, exception handlers that fire an `int3` on detection) from taking its debugger-only path — so a bug reproduces as it would with no debugger attached.
- **Remote debugging by design** — point a session at a debug server on another machine and every panel behaves exactly as it does locally. A local session takes the same path over loopback, so there is no separate "remote mode" to fall behind the rest of the app.
- **Docker and WSL 2 launches** — in **Create Process**, select Docker or WSL, choose the existing target, and enter a command installed in that Linux environment. Working directories and source paths are guest paths. Joybug stages a matching Linux helper for the run; it doesn't upload a host program, create a container, or shut down a distro. These sessions debug only the child they launch: no attach, arbitrary PID selection, raw memory/register writes, or ETW.
  Before `fork`, `vfork`, a process-creating `clone`, or an ambiguous `clone3`, Joybug removes its breakpoints, detaches and reports why. The program and its children continue normally. This can also end a session at `pthread_create` on a libc using `clone3`; unambiguous native thread creation stays debuggable.

### Sandboxed detonation & tracing

- **Run or debug inside a real Windows Sandbox.** Joybug provisions a disposable VM, shares the target in, and either attaches the full debugger to it over TCP — same panels, same stepping, the target's window visible on the sandbox desktop — or just launches it and watches. Your machine is untouched, and the VM is torn down with the session.
- **Visible launch outcomes.** Missing-DLL and other known Windows loader failures show their hexadecimal status, symbolic name, and explanation in the session and an error notification, before VM teardown. Run-only transport and collector launch errors are reported too, rather than silently becoming “Stopped.” Ordinary nonzero application returns remain exits, not presumed startup failures; their codes are logged.
  Finalized loader failures retain their error message while releasing per-run state and deactivating persisted breakpoints and patches.
- **ETW tracing of the whole process tree.** Process, file, registry and network activity, selectable per individual operation rather than by coarse category, with optional callstacks that symbolize to `module!func+0x…`. Tracing follows the tree transitively and outlives its root, so a dropper that spawns a successor and exits immediately is followed to the end of the chain instead of being truncated at its first process.
- **Cross-process access.** Opt in to the *Sensitive APIs* group and every `OpenProcess` / `OpenThread` is logged with its decoded access mask — `VM_OPERATION|VM_READ|VM_WRITE` against *another* process is the signature of injection or credential theft. (The reads and writes themselves aren't in ETW: those live in a provider only a signed anti-malware process may consume.)
- **Tracing without a VM.** The same collector attaches to a local debuggee, or runs standalone with no debugger at all, as a lightweight Procmon.

### Hex Editor

Open or drop a regular file, including files larger than 4 GiB. **Go** takes a hexadecimal file offset. Edits stay staged when you switch pages. Close a file in the image viewer before opening it here.

**Save** overwrites only the edited ranges in place. Don't resize the file in another program while saving. A save isn't atomic: if it fails, some bytes may already be on disk. Retry to write the remaining edits.

In the editor, image viewer, or live Memory view, right-click a byte and choose **Mark selection start**. Jump or scroll to another byte and choose **Mark selection end**. Both endpoints count, in either order. Escape clears the mark. Copy accepts up to 1 MiB, including the full rows used by **Copy Dump**.

### Standalone image viewer

Inspect PE and ELF files without running them. The title-bar switcher lists live debug sessions and open files together. It distinguishes same-named files by full path and restores each file's view when you switch. Open files and unsaved changes survive route changes, not app restarts.

Hex edits stay staged until **Apply** or **Save**. Apply changes the in-memory image; Save writes it to the original. The viewer toolbar's **Save As…** writes a copy without marking the original as saved. **Close file** offers Save, Discard, and Cancel for a modified file. Use **Windows** at the right end of the toolbar to manage viewer panes.

PE header fields can also be edited by name. Use **Symbols → Load PDB from file…** to load matching symbols into an open PE, or **Find symbols automatically** to discover symbols. A rejected PDB leaves any installed symbols intact. PE32 (x86) and PE32+ (x64 and ARM64) are supported.

---

## Getting started

### Download

Grab the latest build from the [Releases page](https://github.com/org62/joybug-tauri/releases), or use the permalinks:

| Host | Download |
| --- | --- |
| x64 | [`Joybug-UI-x64.exe`](https://github.com/org62/joybug-tauri/releases/latest/download/Joybug-UI-x64.exe) |
| ARM64 | [`Joybug-UI-aarch64.exe`](https://github.com/org62/joybug-tauri/releases/latest/download/Joybug-UI-aarch64.exe) |

Each has a `.sha256` sidecar next to it. It's a single portable `.exe` — no installer, nothing to uninstall. It updates itself in place: the update dialog downloads the new build, checks it against the `.sha256`, and swaps it in. Requires the WebView2 runtime, which ships with Windows 11.

Download the build that matches **your machine's** architecture — see [Scope & limits](#scope--limits).

### Build from source

```bash
git clone --recurse-submodules https://github.com/org62/joybug-tauri
cd joybug-tauri
npm install
npm run tauri dev      # or: npm run tauri build
```

**Prerequisites.** The debugger core links Capstone, Keystone, Unicorn, and Lua natively, so the build needs more than Rust and Node:

- Windows, a Rust MSVC toolchain, and Node.js.
- Visual Studio with **both** the MSVC and the **LLVM/Clang** components.
- **`LIBCLANG_PATH` must point at the libclang matching your host architecture** — the core's `build.rs` panics outright without it, and an ARM64 libclang on an x64 host fails with "invalid DLL".
- Build from an MSVC developer shell (`Launch-VsDevShell.ps1 -Arch amd64 -HostArch amd64 -SkipAutomaticLocation` for x64, `-Arch arm64` for ARM64, or `vcvars64.bat`). This also exposes Visual Studio's bundled Ninja on `PATH`; without it Unicorn fails with `CMAKE_MAKE_PROGRAM is not set`.
- **On ARM64:** Keystone's bundled CMakeLists requires CMake < 4, which modern Visual Studio no longer ships. Install one alongside (`pip install cmake==3.31.6`), put it first on `PATH`, and set `CMAKE_GENERATOR=Ninja`.
- Joybug core includes the pinned Unicorn source and its bulk memory-release fix. The pelite fork and upstream Kuna decompiler are still pulled from GitHub on a cold build.

The decompiler uses **unmodified upstream Kuna**, pinned by revision in `external/joybug-core/Cargo.toml`; no local Kuna checkout or Cargo patch overrides are needed. When updating that revision, run `cargo run --example update_kuna_specs` from `external/joybug-core` to regenerate the embedded processor specifications.

**Including Docker / WSL 2 in a source build.** The x64 Windows release embeds a Linux helper; there is no extra download at launch or after self-update. Source builds without it still support the usual desktop modes. To enable managed guests in an x64 Windows or Linux desktop build:

1. On **native x86-64 Ubuntu 22.04**, use the same parent checkout and pinned core as the desktop (`git submodule update --init --recursive`). Install stable Rust, `build-essential cmake pkg-config clang libclang-dev python3-dev`, and Docker with access to a local Linux engine.
2. From the repository root run `bash scripts/package-linux-guest.sh /tmp/joybug-payload`. This builds `jlua` with Cargo's locked dependencies, strips it, checks its ELF interpreter and shared-library dependencies, and runs it as an ordinary user in a clean Ubuntu 22.04 container. Build on this baseline, not a newer distro that might require a newer glibc.
3. Copy **both** `jlua.gz` and `jlua.sha256` from the output directory to the desktop build machine. Set `JOYBUG_LINUX_GUEST_PAYLOAD` to the absolute path of `jlua.gz` (PowerShell: `$env:JOYBUG_LINUX_GUEST_PAYLOAD = 'C:\payload\jlua.gz'`; Linux: `export JOYBUG_LINUX_GUEST_PAYLOAD=/path/to/jlua.gz`). Then run the normal desktop build. The build checks the gzip stream and the SHA-256 of the *uncompressed* ELF before embedding it. Don't substitute a helper from another revision.

At runtime Docker needs an existing, running **native Linux x86-64** container on a local Linux engine; WSL needs an installed x86-64 **WSL 2** distro on x64 Windows. The guest needs glibc compatible with Ubuntu 22.04, `/bin/sh`, core utilities including `sha256sum`, an executable writable `/tmp`, and permission for its configured user to trace its own child. No compiler, GUI libraries, published port, or privileged mode is required. Alpine/musl and scratch images aren't supported.
Managed launches require Linux 5.3 or newer for syscall-entry inspection and process handles. Joybug does not change the guest's tracing policy if it denies a launch.

### Keeping joybug-core current

Keep `external/joybug-core` on the latest upstream `main`. Before starting development or a new build, run:

```bash
git -C external/joybug-core switch main
git -C external/joybug-core pull --ff-only origin main
```

These commands keep the checkout attached to `main` and refuse to merge diverged local commits. The submodule's update branch is also `main` (configured in `.gitmodules`), but `git submodule update --remote --checkout` leaves a detached HEAD. Git still records a specific commit, so a normal clone or `git submodule update --init` restores that recorded revision rather than fetching the latest. Commit the updated `external/joybug-core` gitlink with the parent changes after verifying compatibility.

---

## Scope & limits

Joybug is early-stage and deliberately narrow. What that means concretely:

- **Release downloads are for Windows.** Linux also builds from source; managed Linux guest debugging requires an x64 desktop and a matching x86-64 guest, as described above.
- **x64, ARM64 and 32-bit x86 (WOW64) debuggees.** A 64-bit build debugs a 32-bit (WOW64) target through its 32-bit register file — registers, stepping, breakpoints, call stack, symbols, hex, emulation, hardware breakpoints, patches, pointer scanning and PEB hiding all work on it. For a **native 64-bit** target **the host architecture must still match** (the core writes breakpoints and single-steps natively, so an ARM64 build does not correctly debug an emulated x64 target, or vice versa); a WOW64 x86 target is fine on either host.
- **No ARM64EC support.**
- **Sandbox mode needs Windows 11 24H2** (build 26100+) with the *Windows Sandbox* optional feature installed, and Windows permits only one sandbox per user at a time.
- **Tracing on the host needs admin.** Kernel ETW providers require elevation, so host tracing prompts for it. Tracing inside the sandbox does not — that guest is already privileged.
- Ships as a bare `.exe` — there is no installer or MSI.
- Expect rough edges.

---

## Privacy

Joybug makes no network requests about you. The two it does make are the update check against
GitHub Releases (Settings → General) and symbol downloads for the modules you debug.

There is an **opt-in** performance telemetry, off by default, for the case where the UI is slow
on your machine and we cannot reproduce it. It is in Settings → Diagnostics:

- **Send anonymous performance data** sends to the collector address you enter there. There is
  no built-in address: nothing leaves your machine until you turn the switch on *and* set one.
- **Record performance data to a local file** writes the same measurements to a file
  instead (or as well), so you can inspect them or share the file yourself.
  On normal exit Joybug drains the recording to `telemetry/<run>.ndjson` in its data
  directory before quitting. An unavailable collector does not cancel the local write.
- **Include hot-thread stacks in local recordings** adds private diagnostic records to that
  file only. Neither the stacks nor the executable fingerprint are sent to the collector.

What it contains: how long the debugger's own operations took (timings, counts, sizes), the app
version, OS, CPU architecture and core count. System modules are named (`ntdll.dll`); every
other module — including the program you are debugging — appears as a random-looking code that
changes on every run. The collector receives no paths, addresses, symbol names, command lines,
registers or memory contents.

To compare live emulation limits, enable recording, run the same target from the same starting
state and in the same mode with each limit, then summarize the recording. Under **live emulation
runs**, compare setup, the latest execution checkpoint, and cleanup for each numbered invocation.
Only trace mode enforces the requested instruction limit. Its row count is not a count of
retired guest instructions. Compare whole page-load time with time inside native mapping
calls, and match the run's `th` to sampled native CPU. Engine cleanup is separate from the
enclosing server request (which may still be formatting the result). A missing completion
is not proof of a hang. `TerminateProcess` intervals share the time axis but are not
attributed to individual runs. No guest code, disassembly or instruction addresses are
stored in emulator telemetry, locally or at the collector.

To diagnose CPU use after **Stop**, leave Joybug open for at least two sampling intervals
  (about five seconds), then close it and run `--telemetry-summarize` on the recording. On
  Windows and Linux the report ranks native Joybug threads by measured CPU time, including
  a section for whole intervals after the last recorded `TerminateProcess` reply. Peak usage
  is relative to one core. Known roles and span thread numbers help identify work; unknown
  threads have run-local numbers only. Neither WebView child processes nor the debuggee are
  sampled. Threads that start and exit between samples can be missed.

With local stacks enabled, each full two-second window above 80% of one core triggers up to
three stack samples from each of the two hottest qualifying threads. The local file contains
Joybug executable-relative offsets only; frames outside Joybug are marked external. A thread
may exit or cool down before capture. On Windows ARM64 the report shows the sampled instruction
and saved ancestors, which can skip intervening callers. Linux perf permissions and missing
unwind information can prevent or truncate a trace; a missing frame doesn't rule out a function.
Use the **same executable that made the recording** with `--telemetry-summarize`. For a Windows
release, unpack its matching `Joybug-UI-<arch>-symbols.zip` beside the executable first.
Without matching symbols the report retains offsets, not guessed function names.

The same page has two diagnostic switches, *Disassemble without symbols* and *Naive
disassembly*, which trade detail for speed so you can see for yourself whether symbols or
function analysis are what slows a listing down.

To receive the data yourself, the app doubles as the collector:

```
Joybug-UI-x64.exe --telemetry-collect 127.0.0.1:4318 --out reports
Joybug-UI-x64.exe --telemetry-summarize reports --out summary.txt
```

---

## Architecture

```
React + TypeScript UI  ──Tauri IPC──▶  Rust backend (src-tauri)
                                              │
                      length-prefixed bincode debug protocol
                 ┌─────────────────────────────┴───────────────────────┐
                 TCP: local, remote, Windows Sandbox          Docker / WSL CLI stdio
                 Windows debug APIs or Linux ptrace            private Unix socket → Linux ptrace
```

The frontend is a Tauri client: it `invoke()`s Rust command handlers, which forward typed commands into a debug session loop and emit events back. Panels listen for those events and re-render.

[`external/joybug-core`](https://github.com/org62/joybug-core) implements the debugger for all session types. Local sessions use an embedded server on an ephemeral loopback port. Remote sessions connect to an explicitly configured server. Managed Linux sessions use separate connections to one per-run server, so a pending Continue doesn't block inspection or Pause.
Rebuild remote debug servers and packaged guest helpers from the same joybug-core revision as the UI. The wire protocol includes run-specific emulation tickets and symbol activity; an older peer is not compatible.

Windows Sandbox stages **the running Windows executable** and starts its headless role. Docker and WSL use the same staging pattern but need a **Linux ELF**: the desktop embeds the matched helper, verifies it during staging, and starts it under the guest's configured user. No guest TCP port or permanent service is needed.

The core also ships **`jlua`**, a Lua REPL exposing the full debugger API, plus `sbx` and `etw` globals that drive the sandbox and the tracer from a script. It's a core binary today, not yet surfaced in the GUI.

---

## Tech stack

Tauri v2 · Rust · React 18 · TypeScript · Vite · Tailwind CSS v4 · shadcn/ui · rc-dock · WebdriverIO

---

## Development

```bash
npm run tauri dev      # Vite dev server + Tauri
npm run lint           # ESLint, including the UI layout guardrails
npm run test:e2e:build # Build the debug binary used by the E2E suite
npm run test:e2e       # WebdriverIO suite against the app's real webview
```

The Linux guest helper builds on a hosted Ubuntu 22.04 x64 runner so its glibc baseline does not depend on the desktop build machines. Desktop builds and E2E use self-hosted Windows ARM64/X64 and Linux X64 runners. The Linux desktop job requires Ubuntu/Debian with passwordless `sudo apt-get`; when its runner is offline, that job queues.

See [`CLAUDE.md`](CLAUDE.md) for architecture notes and project conventions.

---

## Prior art & inspiration

Very little here is a new idea. Joybug mostly gathers workflows that already exist into one place, on a modern UI, with ARM64 along for the ride — the ideas themselves are borrowed, gratefully:

- **[x64dbg](https://x64dbg.com)** — the benchmark for an approachable Windows user-mode debugger. Its keyboard layout ships as a built-in preset, and its patch manager, inline assembler, and general panel vocabulary shaped the equivalents here.
- **[Cheat Engine](https://cheatengine.org)** — the source of the whole scanning workflow: iterative first/next scans with unknown-initial-value, multi-level pointer scanning, value freezing, and "find out what accesses this address." Memory Scanner, Pointer Scan, Bookmarks, and Access Trace are all descendants.
- **[WinDbg](https://learn.microsoft.com/windows-hardware/drivers/debugger/)** — the default keybinding preset, and the model for symbol-server handling and type/struct inspection.
- **[Lighthouse](https://github.com/gaasedelen/lighthouse)** and **[Tenet](https://github.com/gaasedelen/tenet)** — the coverage-visualization idea behind Code Explorer, and the trace format Joybug's emulator exports.

And the engines doing the actual heavy lifting: **[Capstone](https://www.capstone-engine.org)** (disassembly), **[Keystone](https://www.keystone-engine.org)** (assembly), and **[Unicorn](https://www.unicorn-engine.org)** (emulation).

---

## License

**TBD.** No license has been chosen yet; all rights reserved for now.
