# MLmail Preview for Windows

A Rust and GPUI prototype of the three-pane MLmail app. Try the folders, message search, unread filter, and reading pane. You can also move sample messages between folders and toggle their read status. The sample mailbox resets when you quit.

Press **Ctrl+F** to search the current folder, **Esc** to return to the message list, and **Up** or **Down** to open a message from the list.

## Run

Use Rust stable with the Windows MSVC toolchain and the Visual C++ build tools.

```powershell
cargo run --release --locked --manifest-path native/Cargo.toml
```

The preview uses sample mail and has no account setup, live IMAP/SMTP, or auto-updater. It does not read or write the installed MLmail app's profile.

## Test

```powershell
cargo test --locked --manifest-path native/Cargo.toml
```

The headless GPUI tests exercise keyboard search, unread filtering, folder actions, and the empty mailbox at the minimum window size.

## Measure

Pass the path to the original unpacked Electron 1.2.0 executable. The script opens each release build once to warm up, then measures an empty mailbox in both apps. It reports the median time to a titled main window, total private working set after a short idle, process count, and unpacked disk footprint. Use a separate unpacked Electron build because the benchmark closes both apps between runs.

```powershell
cargo build --release --locked --manifest-path native/Cargo.toml
pwsh -NoProfile -File native/benchmark.ps1 -ElectronExe 'C:\path\to\win-unpacked\Mail.exe'
```

The benchmark isolates the Electron profile and suppresses DNS for that session. It measures shell startup and idle memory, with mail sync and network performance outside its scope.

Pass `-PreviousNativeExe` to include an earlier Rust build in the same run, and `-PreviousNativeTitle` if its window title differs from the default (builds from before the MLmail rename use the default). The launch order rotates on each pass.

To see where a launch spends its time, set `MLMAIL_STARTUP_TRACE` to a file path. Each launch appends `<unix microseconds> <step>` lines for `main`, `run` (GPUI has its window system and Direct3D device), `window` and `first frame`.

### Startup

Most of the wait before the window appears is Windows setup inside GPUI, done one step after another: DirectWrite's system font collection (about 85 ms), OLE and the platform window, then the Direct3D device. Creating the first Direct3D device in a process loads and starts the graphics driver, about 170 ms on the RTX 5070 below, and nothing can be drawn until it's done.

The preview creates a throwaway device on a background thread as soon as it starts (`src/prewarm.rs`), so the driver loads while GPUI sets up DirectWrite and the rest. GPUI's own device then takes about 25 ms. The throwaway device is released as soon as GPUI has its own; it leaves about 1 MiB behind. The window is also titled when it's created, not just after it's shown.

Warming up DirectWrite the same way, and delay-loading the system DLLs the exe imports, made no measurable difference, so neither is done.

### Windows preview results

Medians from 11 runs per build on an Intel Core i7-11700K PC with an NVIDIA GeForce RTX 5070. All three builds ran in the same session with an empty mailbox after one warm-up launch.

| Metric | Electron 1.2.0 | Rust preview before driver warm-up | Rust preview with driver warm-up |
| --- | ---: | ---: | ---: |
| Time to a titled window | 302 ms | 331 ms | 259 ms |
| Idle private working set | 120.2 MiB | 15.3 MiB | 16.1 MiB |
| Processes | 4 | 1 | 1 |
| Unpacked app files | 364.7 MiB | 23.6 MiB | 23.7 MiB |

Launch times vary between sessions on the same PC: an earlier session measured 575 ms for Electron 1.2.0 and 635 ms for the Rust preview. Compare builds within one run, not across runs.

The preview uses GPUI Kit 0.10.0, whose Windows backend keeps the Direct3D device created during adapter selection. [Upstream GPUI change](https://github.com/zed-industries/zed/pull/49001)
