# MirroWeb Host

Native desktop companion written in Rust with egui.

## Windows build and installation

On Windows 10/11, install Rust stable with the MSVC toolchain and run:

```powershell
cd desktop-agent
cargo test
cargo build --release
```

The executable is `target\\release\\mirroweb-host.exe`. The CI workflow also creates a portable ZIP and an Inno Setup installer (`.exe`) for Windows x64. The installer is per-machine optional and does not require an account or service running in the background.

## Run

Install Rust stable and the platform graphics development dependencies, then:

```sh
cd desktop-agent
cargo run
```

## Implemented

- Native application window for Windows and Linux.
- Editable computer name and persistent settings.
- Secure signaling URL validation (`wss://` only, no embedded credentials).
- On-demand local monitor screenshot preview using XCap.
- The screenshot is captured only after the user presses **Capture screen** and is not uploaded or transmitted.
- Unit tests for signaling URL validation.

## Not connected yet

The signaling service has not been deployed. The host therefore does not issue passcodes or accept remote sessions. The GitHub Pages site remains a minimal passcode field and Redeem button, but redemption is intentionally inactive until the server exists.

Continuous screen streaming, WebRTC, remote input, app launching and file transfer are not enabled. Each capability will require explicit local approval and session-scoped authorization. Arbitrary shell execution is out of scope.
